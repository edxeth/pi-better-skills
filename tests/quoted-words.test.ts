import { describe, expect, it } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createEventBus, SessionManager, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { loadSkillCommands } from "./support/skill-commands";

/**
 * Quoted-literal contract for the bash guard (rewriteCommand in src/index.ts):
 * a shell word that is quoted or partly quoted is conservatively opaque
 * and must pass through byte-identical — including command
 * substitutions inside double quotes, heredoc bodies, and comments. Only
 * plain unquoted tokens are rewritten and blocked. cd-aware behavior and
 * unquoted-substitution rewriting are pinned unchanged.
 *
 * The tool_call seam drives the real extension guard directly: one event in,
 * a block decision (with the suggested rewrite) or a pass out.
 */

type Handler = (event: unknown, ctx: unknown) => unknown | Promise<unknown>;

const SKILL = `---
name: fixture
description: Quoted-literal guard fixture
---

Fixture skill body.
`;

const REFERENCE = "REFERENCE_OK\n";

function makeFakePi(cwd: string, commands: SlashCommandInfo[]) {
	const handlers = new Map<string, Handler[]>();
	const sessionManager = SessionManager.inMemory(cwd);
	const ctx = {
		cwd,
		isProjectTrusted: () => true,
		hasUI: false,
		sessionManager,
		model: { provider: "zai", id: "glm-5.3-flash" },
		modelRegistry: { find: () => undefined, hasConfiguredAuth: () => true },
		getContextUsage: () => ({ tokens: 100 }),
		getSystemPrompt: () => "",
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
	const emit = async (event: string, payload: unknown) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = await handler(payload, ctx);
		return result;
	};
	return { pi, emit };
}

async function setup(rootPrefix = "pi-better-skills-quoted-words-") {
	const root = realpathSync(mkdtempSync(join(tmpdir(), rootPrefix)));
	const skillDir = join(root, ".pi/skills/fixture");
	const skillPath = join(skillDir, "SKILL.md");
	mkdirSync(dirname(skillPath), { recursive: true });
	mkdirSync(join(skillDir, "references"), { recursive: true });
	mkdirSync(join(skillDir, "scripts"), { recursive: true });
	writeFileSync(skillPath, SKILL);
	writeFileSync(join(skillDir, "references/guide.md"), REFERENCE);
	const script = join(skillDir, "scripts/run.sh");
	writeFileSync(script, "#!/bin/sh\necho SKILL_OK\n");
	chmodSync(script, 0o755);

	const agentDir = mkdtempSync(join(tmpdir(), "pi-better-skills-agentdir-"));
	const homeDir = mkdtempSync(join(tmpdir(), "pi-better-skills-home-"));
	const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = homeDir;

	const extension = (await import("../src/index")).default;
	const { pi, emit } = makeFakePi(root, await loadSkillCommands(root));
	// SAFETY: This registration fake implements the methods exercised by these
	// lifecycle events; the real-session contract is covered in skill-guidance.test.ts.
	(extension as (pi: unknown) => void)(pi);
	await emit("session_start", {});

	let nextId = 0;
	const decide = async (command: string): Promise<{ blocked: boolean; reason?: string }> => {
		// SAFETY: The real extension's tool_call handlers return Pi's block result
		// or undefined; the event recorder erases only their static return types.
		const decision = (await emit("tool_call", {
			type: "tool_call",
			toolName: "bash",
			toolCallId: `call-${++nextId}`,
			input: { command },
		})) as { block?: boolean; reason?: string } | undefined;
		return decision?.block ? { blocked: true, reason: decision.reason } : { blocked: false };
	};

	return {
		root,
		skillDir,
		decide,
		cleanup: () => {
			if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
			if (previous.home === undefined) delete process.env.HOME;
			else process.env.HOME = previous.home;
			rmSync(root, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(homeDir, { recursive: true, force: true });
		},
	};
}

describe("quoted and partly quoted shell words pass through untouched", () => {
	it.each([
		["single-quoted literal", `printf '%s' 'sed -n 1p references/guide.md'`],
		["double-quoted literal", `echo "run references/guide.md now"`],
		["escaped quote inside double quotes", `echo "a \\"b\\" references/guide.md"`],
		["concatenated quoted and unquoted pieces", `echo 'pre'references/guide.md`],
		["token after a closing quote", `echo "x"references/guide.md`],
		["fully quoted path word", `cat "references/guide.md"`],
		["command substitution inside double quotes", `echo "$(cat references/guide.md)"`],
		["backtick substitution inside double quotes", `echo "\`cat references/guide.md\`"`],
		["token inside a comment", `echo ok # see references/guide.md`],
		["apostrophe inside a comment", `echo ok # don't && cat references/guide.md`],
		["heredoc body", `cat <<'EOF'\nreferences/guide.md\nEOF`],
		["heredoc body with an apostrophe", `cat <<'EOF'\ndon't cat references/guide.md\nEOF`],
		["quoted sibling-skill reference", `echo 'use ../fixture/references/guide.md'`],
		["plain prefix with a quoted suffix", `printf '%s' references/'guide.md'`],
		["plain token with an empty quoted suffix", `printf '%s' references/guide.md''`],
		["sibling reference with an empty quoted suffix", `printf '%s' ../fixture/references/guide.md''`],
		["quoted piece before an assignment-style token", `printf '%s' 'p'=../fixture/references/guide.md`],
		["ANSI-C quoted literal", `printf '%s' $'it\\'s references/guide.md'`],
		["nested double quotes inside a substitution", `printf '%s' "$(printf '%s' "say references/guide.md")"`],
		["nested quotes inside a parameter expansion", "unset GUARD_UNSET; printf '%s' \"\${GUARD_UNSET:-\"say references/guide.md\"}\""],
		["quoted substitution in a parameter default", "unset GUARD_UNSET; printf '%s' ${GUARD_UNSET:-\"$(printf '%s' references/guide.md)\"}"],
		["quoted parameter piece before a substitution", "printf '%s' ${GUARD_UNSET:-'prefix'}$(printf '%s' references/guide.md)"],
		["partly quoted word containing a substitution", `printf '%s' ''$(printf '%s' references/guide.md)`],
		["substitution with an empty quoted suffix", `printf '%s' $(printf '%s' references/guide.md)''`],
		["substitution with a double-quoted suffix", `printf '%s' $(printf '%s' references/guide.md)""`],
		["backtick region with an empty quoted suffix", `printf '%s' \`printf '%s' references/guide.md\`''`],
		["word continued over an escaped newline", "printf '%s' references/\\\nguide.md"],
		// The token class swallows `=` (one token `X=references/guide.md`), so
		// assignment values never resolve and were never blocked: pin that.
		["assignment-style word", "X=references/guide.md"],
		// Plain tokens outside a read or execute position (README: the guard
		// blocks only strong evidence; tests/path-guard.test.ts covers the rule).
		["unquoted sibling assignment", "X=../fixture/references/guide.md"],
		["unquoted sibling option value of printf", "printf '%s' --path=../fixture/references/guide.md"],
		["here-string operand (data, not a file)", "cat <<< references/guide.md"],
		// A cd into a missing directory leaves the directory unknown.
		["token after a cd into a missing directory", "cd missing-dir && cat references/guide.md"],
	])("keeps %s unblocked and byte-identical", async (_name, command) => {
		const project = await setup();
		try {
			expect(await project.decide(command)).toEqual({ blocked: false });
		} finally {
			project.cleanup();
		}
	});
});

describe("plain unquoted tokens still resolve and block", () => {
	it.each([
		["bare token", "cat references/guide.md", `cat ${join("/SKILLDIR", "references/guide.md")}`],
		[
			"token beside a quoted word",
			`echo "ready" && cat references/guide.md`,
			`echo "ready" && cat ${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"token inside an unquoted command substitution",
			"echo $(cat references/guide.md)",
			`echo $(cat ${join("/SKILLDIR", "references/guide.md")})`,
		],
		[
			"token inside unquoted backticks",
			"echo `cat references/guide.md`",
			`echo \`cat ${join("/SKILLDIR", "references/guide.md")}\``,
		],
		["sibling-skill reference", "cat ../fixture/references/guide.md", `cat ${join("/SKILLDIR", "references/guide.md")}`],
		["unquoted sibling option value of a reader", "grep --file=../fixture/references/guide.md x", `grep --file=${join("/SKILLDIR", "references/guide.md")} x`],
		[
			"token after a heredoc body",
			"cat <<'EOF'\nreferences/guide.md\nEOF\ncat references/guide.md",
			`cat <<'EOF'\nreferences/guide.md\nEOF\ncat ${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"token on the line after a comment",
			"echo ok # don't block\ncat references/guide.md",
			`echo ok # don't block\ncat ${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"sibling rewrite shifts offsets before the general pass",
			`cat ../fixture/references/guide.md "$(cat references/guide.md)"`,
			`cat ${join("/SKILLDIR", "references/guide.md")} "$(cat references/guide.md)"`,
		],
		[
			"plain token after an ANSI-C quoted word",
			`printf '%s' $'it\\'s'; cat references/guide.md`,
			`printf '%s' $'it\\'s'; cat ${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"plain token after a quote leak inside a substitution",
			`printf "%s" "$(printf '%s' '"')"; cat references/guide.md`,
			`printf "%s" "$(printf '%s' '"')"; cat ${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"line-continued bare token",
			"cat \\\nreferences/guide.md",
			`cat \\\n${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"line-continued sibling token",
			"cat \\\n../fixture/references/guide.md",
			`cat \\\n${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"escaped-space hash is word content, later token still corrected",
			`printf '%s' x\\ # data; cat references/guide.md`,
			`printf '%s' x\\ # data; cat ${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"independent bare token after a suffixed substitution",
			`printf '%s' $(printf '%s' references/guide.md)''; cat references/guide.md`,
			`printf '%s' $(printf '%s' references/guide.md)''; cat ${join("/SKILLDIR", "references/guide.md")}`,
		],
		[
			"independent bare token after a quoted parameter substitution",
			"printf '%s' ${GUARD_UNSET:-\"$(printf '%s' references/guide.md)\"}; cat references/guide.md",
			`printf '%s' \${GUARD_UNSET:-"$(printf '%s' references/guide.md)"}; cat ${join("/SKILLDIR", "references/guide.md")}`,
		],
	])("blocks %s with the resolved suggestion", async (_name, command, suggestion) => {
		const project = await setup();
		try {
			const substitute = (text: string) =>
				text
					.replaceAll(join("/SKILLDIR", ""), join(project.skillDir, ""))
					.replaceAll(join("/ROOT", ""), project.root);
			const resolved = substitute(suggestion);
			// The reason names the first path missing in the workspace.
			const missing = command.includes("../fixture/") ? "../fixture/references/guide.md" : "references/guide.md";
			expect(await project.decide(substitute(command))).toEqual({
				blocked: true,
				reason: `Blocked unresolved skill-relative resource path. Retry with the resolved command: ${resolved} ("${missing}" does not exist in ${project.root}.)`,
			});
		} finally {
			project.cleanup();
		}
	});

	it("shell-quotes a resolved path that holds whitespace and an apostrophe", async () => {
		const project = await setup("pi-better-skills it's spaced-");
		try {
			const quoted = `'${join(project.skillDir, "references/guide.md").replaceAll("'", `'"'"'`)}'`;
			expect(await project.decide("cat references/guide.md")).toEqual({
				blocked: true,
				reason: `Blocked unresolved skill-relative resource path. Retry with the resolved command: cat ${quoted} ("references/guide.md" does not exist in ${project.root}.)`,
			});
		} finally {
			project.cleanup();
		}
	});

	it("keeps a command that cds into the skill root unblocked", async () => {
		const project = await setup();
		try {
			expect(await project.decide(`cd ${project.skillDir} && cat references/guide.md`)).toEqual({ blocked: false });
		} finally {
			project.cleanup();
		}
	});
});
