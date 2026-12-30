import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createEventBus, SessionManager, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { loadSkillCommands } from "./support/skill-commands";

/**
 * Path guard contract (docs/reference/bash-path-correction.md): the bash guard
 * blocks and suggests a skill path only on strong evidence: a regular skill
 * file, no dot segment, a read or execute position, and a proven directory.
 * When in doubt the command runs. Reads with $PI_SKILL_DIR / $PI_WORKSPACE run
 * with the variables substituted, and a read redirected into a skill folder
 * says so in its result.
 *
 * Driven through the real extension's tool_call and tool_result handlers.
 */

type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;
type Block = { type: "text"; text: string };

const SKILL = `---
name: fixture
description: Path guard fixture
---

Run scripts/run.sh. Read references/guide.md.
`;

const PREFIX = "Blocked unresolved skill-relative resource path. Retry with the resolved command: ";

let home: string;
let root: string;
let skillDir: string;
let skillPath: string;
let emit: (event: string, payload: unknown) => Promise<unknown>;
let previous: { agentDir?: string; home?: string };
let nextId = 0;

/** A path inside the fixture skill. */
const S = (path: string) => join(skillDir, path);

function writeFile(path: string, content: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

beforeAll(async () => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "pbs-path-guard-home-")));
	root = realpathSync(mkdtempSync(join(tmpdir(), "pbs-path-guard-ws-")));
	const agentDir = join(home, ".pi", "agent");
	skillDir = join(agentDir, "skills", "fixture");
	skillPath = join(skillDir, "SKILL.md");
	writeFile(skillPath, SKILL);
	for (const [path, content] of [
		["scripts/run.sh", "#!/bin/sh\necho SKILL_OK\n"],
		["scripts/tool.py", "print('ok')\n"],
		["references/guide.md", "REFERENCE_OK\n"],
		["examples/a.txt", "example\n"],
		["tests/t.test.ts", "test\n"],
		["docs/adr/0001.md", "adr\n"],
		[".git/config", "[core]\n"],
		[".pi/settings.json", "{}\n"],
	])
		writeFile(S(path), content);
	chmodSync(S("scripts/run.sh"), 0o755);
	mkdirSync(join(root, ".git"));
	writeFile(join(root, "notes.md"), "WORKSPACE_NOTES\n");
	mkdirSync(join(home, "elsewhere"));

	previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = home;

	const commands: SlashCommandInfo[] = await loadSkillCommands(root);
	const handlers = new Map<string, Handler[]>();
	const ctx = {
		cwd: root,
		isProjectTrusted: () => true,
		hasUI: false,
		sessionManager: SessionManager.inMemory(root),
		model: { provider: "zai", id: "glm-5.3-flash" },
		modelRegistry: { find: () => undefined, hasConfiguredAuth: () => true },
		getContextUsage: () => ({ tokens: 100 }),
		getSystemPrompt: () => "",
		isIdle: () => true,
	};
	const pi = {
		events: createEventBus(),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerMessageRenderer: () => {},
		sendMessage: () => {},
		setModel: async () => true,
		getThinkingLevel: () => "off",
		setThinkingLevel: () => {},
		getCommands: () => commands,
	};
	emit = async (event, payload) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = (await handler(payload, ctx)) ?? result;
		return result;
	};
	const extension = (await import("../src/index")).default as (pi: unknown) => void;
	extension(pi);
	await emit("session_start", {});
});

afterAll(() => {
	if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
	if (previous.home === undefined) delete process.env.HOME;
	else process.env.HOME = previous.home;
	rmSync(root, { recursive: true, force: true });
	rmSync(home, { recursive: true, force: true });
});

async function call(toolName: string, input: Record<string, unknown>, parentToolCallId?: string) {
	const toolCallId = `guard-${++nextId}`;
	const event = { type: "tool_call", toolName, toolCallId, input, ...(parentToolCallId ? { parentToolCallId } : {}) };
	// SAFETY: the extension's tool_call handler returns Pi's block result or undefined.
	const decision = (await emit("tool_call", event)) as { block?: boolean; reason?: string } | undefined;
	return { toolCallId, decision, input };
}

async function decide(command: string): Promise<{ blocked: boolean; reason?: string }> {
	const { decision } = await call("bash", { command });
	return decision?.block ? { blocked: true, reason: decision.reason } : { blocked: false };
}

async function result(
	toolCallId: string,
	toolName: string,
	input: Record<string, unknown>,
	content: Block[],
	extra: { isError?: boolean; parentToolCallId?: string } = {},
) {
	// SAFETY: the extension's tool_result handler returns a partial result or undefined.
	return (await emit("tool_result", {
		type: "tool_result",
		toolCallId,
		toolName,
		input,
		content,
		isError: extra.isError ?? false,
		...(extra.parentToolCallId ? { parentToolCallId: extra.parentToolCallId } : {}),
	})) as { content?: Block[]; details?: unknown } | undefined;
}

// Items 1-5: commands that were correct, or whose evidence is weak, must run.
describe("bash guard lets correct or doubtful commands run", () => {
	const skillRel = ".pi/agent/skills/fixture";
	it.each([
		// 1. cd into the home directory resolves like an absolute path.
		["tilde cd into the skill", `cd ~/${skillRel} && scripts/run.sh`],
		["bare tilde cd, then relative cd", `cd ~ && cd ${skillRel} && scripts/run.sh`],
		["$HOME cd", `cd $HOME/${skillRel} && scripts/run.sh`],
		["${HOME} cd", `cd \${HOME}/${skillRel} && scripts/run.sh`],
		["double-quoted $HOME cd", `cd "$HOME/${skillRel}" && scripts/run.sh`],
		// 2. & inside redirections is not a background operator.
		["2>&1 before a later use", "cd SKILL && scripts/run.sh 2>&1 | head -3; scripts/run.sh"],
		[">&2 before a later use", "cd SKILL && scripts/run.sh >&2; scripts/run.sh"],
		["&> before a later use", "cd SKILL && scripts/run.sh &>/dev/null; scripts/run.sh"],
		["&>> before a later use", "cd SKILL && scripts/run.sh &>>/dev/null; scripts/run.sh"],
		["<&0 before a later use", "cd SKILL && scripts/run.sh <&0; scripts/run.sh"],
		// 3. A directory the guard cannot prove means no block.
		["cd into a directory the command creates", "git clone --depth 1 https://example.invalid/r repo; cd repo && cat references/guide.md"],
		["cd into a variable", 'cd "$DIR" && cat references/guide.md'],
		["cd into a missing directory", "cd missing && cat references/guide.md"],
		["pushd", "pushd somewhere && cat references/guide.md"],
		["popd", "popd && cat references/guide.md"],
		["cd -", "cd - && cat references/guide.md"],
		["tilde-user cd", "cd ~nobody && cat references/guide.md"],
		["single-quoted $HOME stays literal", `cd '$HOME' && cat references/guide.md`],
		// 4. Only regular files without dot segments are skill resources.
		["directory argument", "ls tests/"],
		["directory without slash suffix", "ls docs/adr"],
		["directory to rm", "rm -rf examples/"],
		["dot segment", "cat .git/config"],
		["dot-slash dot segment", "cat ./.git/config"],
		["nested dot segment", "cat .pi/settings.json"],
		["sibling directory", "ls ../fixture/tests"],
		["sibling dot segment", "cat ../fixture/.git/config"],
		// 5. Only read or execute positions.
		["write after mkdir", "mkdir -p scripts && printf x > scripts/run.sh"],
		["append redirection", "echo x >> examples/a.txt"],
		["stderr redirection", "cat notes.md 2> references/guide.md"],
		["&> redirection target", "echo x &> scripts/run.sh"],
		[">& redirection target", "echo x >& scripts/run.sh"],
		[">| redirection target", "echo x >| scripts/run.sh"],
		["rm of a file", "rm -f examples/a.txt"],
		["git add", "git add scripts/run.sh"],
		["find prune", "find . -path ./tests/t.test.ts -prune -o -type f -print"],
		["sed -i", "sed -i s/a/b/ scripts/run.sh"],
		["sed --in-place", "sed --in-place=.bak s/a/b/ scripts/run.sh"],
		["perl -pi", "perl -pi -e s/a/b/ scripts/run.sh"],
		["cp destination", "cp notes.md examples/a.txt"],
		["tee", "echo x | tee references/guide.md"],
		["touch", "touch scripts/run.sh"],
		["chmod", "chmod +x scripts/run.sh"],
		["mv", "mv scripts/run.sh x"],
		["echo argument", "echo references/guide.md"],
		["unknown command argument", "mytool references/guide.md"],
		["here-string operand", "cat <<< references/guide.md"],
		["sibling assignment", "X=../fixture/references/guide.md"],
		["sibling option value of printf", "printf '%s' --path=../fixture/references/guide.md"],
		// Review F5: HOME or CDPATH set by the command makes the cd target unknown.
		["cd home after HOME=", "HOME=/tmp; cd ~ && cat references/guide.md"],
		["cd after CDPATH=", "CDPATH=/tmp; cd .git && cat references/guide.md"],
		// Review F4: a reader's pattern operand is data, not a file.
		["grep pattern operand", "grep references/guide.md notes.md"],
		["rg pattern operand", "rg -n references/guide.md notes.md"],
		["sed script operand", "sed references/guide.md notes.md"],
		["grep pattern after a value option", "grep -m 1 references/guide.md notes.md"],
		// Extra A: an interpreter's arguments after the script, or any program given by an option.
		["ruby in-place one-liner", "ruby -pi -e 's/a/b/' references/guide.md"],
		["python module run", "python3 -m black scripts/tool.py"],
		["python -c", "python3 -c 'import sys' scripts/tool.py"],
		["perl one-liner", "perl -ne print references/guide.md"],
		["node eval", "node -e 'console.log(1)' scripts/run.sh"],
		["awk in place", "awk -i inplace '{print}' references/guide.md"],
		// Extra B: output option values.
		["output option value", "diff --output=references/guide.md notes.md notes.md"],
		["separate output option value", "cat --output references/guide.md notes.md"],
		// Extra C: a path the command creates before it reads it.
		["create then read with a redirection", "echo hi > references/guide.md; cat references/guide.md"],
		["touch then read", "touch scripts/run.sh; cat scripts/run.sh"],
		["copy then run", "cp notes.md scripts/run.sh && sh ./scripts/run.sh"],
		// Closure F9/F4: an option outside the tool's table, or an in-place form, rewrites nothing.
		["awk --include=inplace", "awk --include=inplace '{print}' references/guide.md"],
		["awk -i inplace with a program", "awk -i inplace '{gsub(/a/,\"b\");print}' references/guide.md"],
		["sed -i on a reference", "sed -i s/a/b/ references/guide.md"],
		["sed --in-place=.bak on a reference", "sed --in-place=.bak s/a/b/ references/guide.md"],
		["grep --exclude with a separate value", "grep --exclude '*.bak' references/guide.md notes.md"],
		["grep with an unknown option", "grep --color=always -n TODO references/guide.md"],
		["ruby -pi on a reference", "ruby -pi -e 1 references/guide.md"],
		["cp with an unknown option", "cp --remove-destination references/guide.md x"],
		// Closure F5: any write or mention of HOME makes a home-relative cd unknown.
		["cd home after read HOME", "read HOME <<< /tmp; cd ~ && cat references/guide.md"],
		["cd home after declare HOME", "declare HOME=/tmp; cd && cat references/guide.md"],
		// Whole-line rule: an unknown command word anywhere leaves every token as written.
		["a substitution run as the command", "$(cat references/guide.md)"],
		["xargs running a skill script", "ls | xargs -n 1 scripts/run.sh"],
		["a read before a later create", "cat references/guide.md; touch references/guide.md"],
		// A test alone asks whether the workspace has the path (release gate G3).
		["a test of a workspace path", "[ -f references/guide.md ] && echo yes || echo no"],
	])("lets %s run", async (_name, command) => {
		expect(await decide(command.replaceAll("SKILL", skillDir))).toEqual({ blocked: false });
	});

	// Release gate class 1: a reader's output feeds a mutator; class 2: awk writes to or runs
	// commands on its input; class 3: arguments after a sourced script are data. A suggestion
	// must never make the command change the skill folder.
	it.each([
		["ls into xargs rm", "ls references/guide.md | xargs rm"],
		["rm of an ls substitution", "rm $(ls scripts/run.sh)"],
		["chmod of an ls substitution", "chmod 000 $(ls scripts/run.sh)"],
		["redirection to an ls substitution", "echo x > $(ls references/guide.md)"],
		["grep -l into xargs rm", "grep -l alpha references/guide.md | xargs rm"],
		["stat -c %n into xargs rm", "stat -c %n references/guide.md | xargs rm -f"],
		["wc -l into a mutator", "rm $(wc -l references/guide.md | cut -d' ' -f2)"],
		["redirection to a variable", "F=$(ls references/guide.md); echo x > $F"],
		["cp onto an ls substitution", "cp notes.md $(ls references/guide.md)"],
		["sort -o onto a variable", "F=$(ls references/guide.md); sort -o $F notes.md"],
		["skill script fed an ls substitution", "scripts/run.sh --wipe $(ls references/guide.md)"],
		["interpreter script fed an ls substitution", "bash scripts/run.sh --wipe $(ls references/guide.md)"],
		["workspace script fed by a reader", "ls references/guide.md | ./wipe.sh"],
		["awk printing to FILENAME", "awk '{print > FILENAME}' references/guide.md"],
		["awk system on ARGV", "awk 'BEGIN{system(\"rm \" ARGV[1])}' references/guide.md"],
		["awk with a program file", "awk -f prog.awk references/guide.md"],
	])("never suggests a command that changes the skill folder: %s", async (_name, command) => {
		expect(await decide(command.replaceAll("SKILL", skillDir))).toEqual({ blocked: false });
	});
});

// Item 5 and 6: read or execute positions still block with the same corrected command,
// and the reason names the path missing in the workspace.
describe("bash guard still blocks strong evidence", () => {
	const blocked = (command: string, token: string, dir: string) => ({ blocked: true, reason: `${PREFIX}${command} ("${token}" does not exist in ${dir}.)` });

	it.each([
		["command word with argument", "scripts/run.sh arg", "scripts/run.sh"],
		["dot-slash command word", "./scripts/run.sh", "./scripts/run.sh"],
		["timeout wrapper", "timeout 60 scripts/run.sh x", "scripts/run.sh"],
		["timeout options", "timeout -s KILL 60 scripts/run.sh", "scripts/run.sh"],
		["interpreter", "python3 scripts/tool.py", "scripts/tool.py"],
		["cat", "cat references/guide.md", "references/guide.md"],
		["sed -n", "sed -n 1,5p references/guide.md", "references/guide.md"],
		["bash in a pipeline", "bash scripts/run.sh | head", "scripts/run.sh"],
		["assignment prefix", "X=1 scripts/run.sh", "scripts/run.sh"],
		["command substitution under a known command", "printf '%s' $(cat references/guide.md)", "references/guide.md"],
		["sudo", "sudo scripts/run.sh", "scripts/run.sh"],
		["env with assignments", "env A=1 B=2 scripts/run.sh", "scripts/run.sh"],
		["nice -n", "nice -n 5 scripts/run.sh", "scripts/run.sh"],
		["cp source", "cp references/guide.md out.md", "references/guide.md"],
		["input redirection", "wc -l < references/guide.md", "references/guide.md"],
		["after then", "if true; then scripts/run.sh; fi", "scripts/run.sh"],
		["reader after 2>&1", "cat references/guide.md 2>&1 | head", "references/guide.md"],
		["sibling reference", "cat ../fixture/references/guide.md", "../fixture/references/guide.md"],
		// Review F4: the file operand of a pattern reader still blocks.
		["grep -n file operand", "grep -n TODO references/guide.md", "references/guide.md"],
		["rg -e file operand", "rg -e TODO references/guide.md", "references/guide.md"],
		["grep pattern file", "grep -f references/guide.md notes.md", "references/guide.md"],
		// The main pass never rewrote an inline option value; the sibling pass still does.
		["grep --file sibling value", "grep --file=../fixture/references/guide.md notes.md", "../fixture/references/guide.md"],
		// Extra A: the script operand still blocks; its arguments stay as written.
		["interpreter with script arguments", "python3 scripts/tool.py out/report.md", "scripts/tool.py"],
		// Whole-line rule: known filters, plain output redirections, and test operands keep the block.
		["skill script into head with 2>&1", "scripts/run.sh a 2>&1 | head -3", "scripts/run.sh"],
		["skill script to a workspace file", "scripts/run.sh x > out.txt", "scripts/run.sh"],
		["skill script through filters", "scripts/run.sh q | sort | uniq | cut -c1-80 | head", "scripts/run.sh"],
		["bash -euo pipefail", "bash -euo pipefail scripts/run.sh", "scripts/run.sh"],
		["bash -n", "bash -n scripts/run.sh", "scripts/run.sh"],
		// Release gate class 3: only the sourced script is rewritten; its arguments are data.
		["source with arguments", "source scripts/run.sh --wipe references/guide.md", "scripts/run.sh"],
		[". with arguments", ". scripts/run.sh --wipe references/guide.md", "scripts/run.sh"],
		// Closure round: the must-block examples kept by the option tables.
		["head -n", "head -n 5 references/guide.md", "references/guide.md"],
		["cp to a dot-slash destination", "cp references/guide.md ./out.md", "references/guide.md"],
	])("blocks %s", async (_name, command, token) => {
		const resolved = token.startsWith("../fixture/") ? S(token.slice("../fixture/".length)) : S(token.replace(/^\.\//, ""));
		const expected = command.replace(token, resolved);
		expect(await decide(command)).toEqual(blocked(expected, token, root));
	});

	it("rewrites both occurrences of a tested and then run skill script", async () => {
		const run = S("scripts/run.sh");
		expect(await decide("if [ -f scripts/run.sh ]; then scripts/run.sh; fi")).toEqual(blocked(`if [ -f ${run} ]; then ${run}; fi`, "scripts/run.sh", root));
	});

	it("blocks a skill script after a proven cd elsewhere", async () => {
		const elsewhere = join(home, "elsewhere");
		expect(await decide("cd ~/elsewhere && scripts/run.sh")).toEqual(blocked(`cd ~/elsewhere && ${S("scripts/run.sh")}`, "scripts/run.sh", elsewhere));
	});

	it("blocks after a proven cd and names that directory", async () => {
		const elsewhere = join(home, "elsewhere");
		expect(await decide("cd ~/elsewhere && cat references/guide.md")).toEqual(
			blocked(`cd ~/elsewhere && cat ${S("references/guide.md")}`, "references/guide.md", elsewhere),
		);
	});

	// With several rewritten tokens in one command, the block names the first of them in the command, with its own directory.
	it("names the first rewritten token of the command in the block", async () => {
		const elsewhere = join(home, "elsewhere");
		expect(await decide("cat references/guide.md examples/a.txt")).toEqual(
			blocked(`cat ${S("references/guide.md")} ${S("examples/a.txt")}`, "references/guide.md", root),
		);
		expect(await decide("cat notes.md examples/a.txt; cd ~/elsewhere && cat references/guide.md")).toEqual(
			blocked(`cat notes.md ${S("examples/a.txt")}; cd ~/elsewhere && cat ${S("references/guide.md")}`, "examples/a.txt", root),
		);
		expect(await decide("cd ~/elsewhere && cat references/guide.md examples/a.txt")).toEqual(
			blocked(`cd ~/elsewhere && cat ${S("references/guide.md")} ${S("examples/a.txt")}`, "references/guide.md", elsewhere),
		);
	});
});

// Item 7: with no active skill, $PI_SKILL_DIR keeps its block (runs before any activation).
it("still blocks a $PI_SKILL_DIR read while no skill is active", async () => {
	const read = await call("read", { path: "$PI_SKILL_DIR/references/guide.md" });
	expect(read.decision).toEqual({
		block: true,
		reason: "Blocked PI_SKILL_DIR use because no active skill is known yet. Read the relevant SKILL.md first, or use an absolute skill path.",
	});
});

// Items 7 and 8: read redirection.
describe("read guard", () => {
	beforeAll(async () => {
		// Make the fixture skill the active one: a first read of its SKILL.md.
		const first = await call("read", { path: skillPath });
		await result(first.toolCallId, "read", first.input, [{ type: "text", text: readFileSync(skillPath, "utf8") }]);
	});

	it("substitutes $PI_SKILL_DIR and $PI_WORKSPACE in place and lets the read run", async () => {
		const skillRead = await call("read", { path: "$PI_SKILL_DIR/references/guide.md" });
		expect(skillRead.decision).toBeUndefined();
		expect(skillRead.input.path).toBe(S("references/guide.md"));
		const workspaceRead = await call("read", { path: "${PI_WORKSPACE}/notes.md" });
		expect(workspaceRead.decision).toBeUndefined();
		expect(workspaceRead.input.path).toBe(join(root, "notes.md"));
		// A substitution is not a redirection: no note.
		expect(await result(skillRead.toolCallId, "read", skillRead.input, [{ type: "text", text: "REFERENCE_OK\n" }])).toBeUndefined();
	});

	it("keeps directories and dot segments out of the read redirection", async () => {
		for (const path of ["tests", "docs/adr", ".git/config", "./.git/config"]) {
			const read = await call("read", { path });
			expect(read.input.path).toBe(path);
		}
	});

	it("appends a note to a top-level read redirected into the skill folder", async () => {
		const read = await call("read", { path: "references/guide.md" });
		expect(read.input.path).toBe(S("references/guide.md"));
		const output = await result(read.toolCallId, "read", read.input, [{ type: "text", text: "REFERENCE_OK\n" }]);
		expect(output?.content).toEqual([
			{ type: "text", text: "REFERENCE_OK\n" },
			{ type: "text", text: `[pi-better-skills: "references/guide.md" is not in the workspace; this is ${S("references/guide.md")}]` },
		]);
		expect(output && "details" in output).toBe(false);
	});

	it("leaves nested and failed redirected reads exact", async () => {
		const nested = await call("read", { path: "references/guide.md" }, "parent-1");
		expect(nested.input.path).toBe(S("references/guide.md"));
		expect(await result(nested.toolCallId, "read", nested.input, [{ type: "text", text: "REFERENCE_OK\n" }], { parentToolCallId: "parent-1" })).toBeUndefined();
		const failed = await call("read", { path: "references/guide.md" });
		expect(await result(failed.toolCallId, "read", failed.input, [{ type: "text", text: "EACCES" }], { isError: true })).toBeUndefined();
	});
});
