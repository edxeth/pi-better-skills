import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withEnv } from "./support/env";
import { deliverOneToolResult } from "./support/tool-result";

/**
 * README "Trust and safety" and "For dynamic skill content": which skills run
 * dynamic shell placeholders on their first read, and how the commands see
 * PI_SKILL_DIR and PI_WORKSPACE. Placeholders here run real, inert commands
 * (echo, arithmetic) through the registered tool_result handler.
 */

const SKIPPED = "[dynamic shell skipped: untrusted skill root]";

function dynSkill(name: string, marker: string, extra: string[] = []): string {
	return [
		"---",
		"name: " + name,
		"description: Dynamic shell trust fixture " + name,
		"---",
		"",
		"# " + name,
		"Value: !`echo " + marker + "-$((6*7))-z9`",
		...extra,
		"",
	].join("\n");
}

let base: string;
let agentDir: string;
let project: string;
let weird: string;

function write(path: string, content: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

beforeAll(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "pbs-dyn-trust-")));
	agentDir = join(base, "agent");
	write(join(agentDir, "skills", "global-dyn", "SKILL.md"), dynSkill("global-dyn", "GLOBAL"));
	// A skill directory inside the trusted root that is a symlink to a folder outside it.
	write(join(base, "outside", "linked-dyn", "SKILL.md"), dynSkill("linked-dyn", "LINKED"));
	symlinkSync(join(base, "outside", "linked-dyn"), join(agentDir, "skills", "linked-dyn"));
	// A real skill folder inside the trusted root whose SKILL.md is a symlink to a file outside it.
	write(join(base, "outside", "file-linked.md"), dynSkill("file-linked-dyn", "FILELINKED"));
	mkdirSync(join(agentDir, "skills", "file-linked-dyn"), { recursive: true });
	symlinkSync(join(base, "outside", "file-linked.md"), join(agentDir, "skills", "file-linked-dyn", "SKILL.md"));

	project = join(base, "project");
	mkdirSync(join(project, ".git"), { recursive: true });
	write(join(project, ".pi", "skills", "proj-dyn", "SKILL.md"), dynSkill("proj-dyn", "PROJ"));
	// A SKILL.md that pi never loads as a skill.
	write(join(project, "notes", "SKILL.md"), dynSkill("notes", "NOTES"));

	// A workspace whose directory name holds shell syntax.
	weird = join(base, "ws;touch pwned-z9;#");
	mkdirSync(join(weird, ".git"), { recursive: true });
	write(
		join(weird, ".pi", "skills", "weird-dyn", "SKILL.md"),
		dynSkill("weird-dyn", "WEIRD", ["Workspace: !`echo ws=${PI_WORKSPACE}`", "Scripts live in ${PI_SKILL_DIR}/scripts."]),
	);
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

function readSkill(root: string, path: string): Promise<string> {
	return deliverOneToolResult(root, "read", { path }, readFileSync(path, "utf-8"));
}

const inAgentDir = <T>(run: () => Promise<T>) => withEnv("PI_CODING_AGENT_DIR", agentDir, run);
const projectShellTrusted = <T>(run: () => Promise<T>) => withEnv("PI_TRUST_PROJECT_SKILL_SHELL", "1", run);

describe("dynamic shell trust", () => {
	// The trusted global root is pi's agent directory + /skills, which honors PI_CODING_AGENT_DIR.
	it("runs placeholders of a skill under PI_CODING_AGENT_DIR/skills without the opt-in", async () => {
		const text = await inAgentDir(() => readSkill(project, join(agentDir, "skills", "global-dyn", "SKILL.md")));
		expect(text).toContain("Value: GLOBAL-42-z9");
		expect(text).not.toContain(SKIPPED);
	});

	// Trust is not widened: the realpath of a symlinked skill leaves the trusted root.
	it("skips placeholders of a skill symlinked into the trusted root from outside it", async () => {
		const text = await inAgentDir(() => readSkill(project, join(agentDir, "skills", "linked-dyn", "SKILL.md")));
		expect(text).toContain("Value: " + SKIPPED);
		expect(text).not.toContain("LINKED-42-z9");
	});

	// F1: trust follows the real path of the SKILL.md file too: a file link out of the trusted root is untrusted.
	it("skips placeholders of a SKILL.md file symlinked into a trusted skill folder from outside it", async () => {
		const text = await inAgentDir(() => readSkill(project, join(agentDir, "skills", "file-linked-dyn", "SKILL.md")));
		expect(text).toContain("Value: " + SKIPPED);
		expect(text).not.toContain("FILELINKED-42-z9");
	});

	// PI_TRUST_PROJECT_SKILL_SHELL=1 trusts the project skills pi loaded.
	it("runs placeholders of a loaded project skill with the opt-in", async () => {
		const text = await inAgentDir(() => projectShellTrusted(() => readSkill(project, join(project, ".pi", "skills", "proj-dyn", "SKILL.md"))));
		expect(text).toContain("Value: PROJ-42-z9");
	});

	// PI_TRUST_PROJECT_SKILL_SHELL=1 does not trust a SKILL.md that pi never loaded as a skill.
	it("skips placeholders of a SKILL.md outside pi's loaded skills even with the opt-in", async () => {
		const text = await inAgentDir(() => projectShellTrusted(() => readSkill(project, join(project, "notes", "SKILL.md"))));
		expect(text).toContain("<skill_context>");
		expect(text).toContain("Value: " + SKIPPED);
		expect(text).not.toContain("NOTES-42-z9");
	});

	// The shell expands ${PI_WORKSPACE} from the environment: a directory name never adds shell syntax.
	it("passes a workspace path with shell syntax to the command as data, not as command text", async () => {
		const skillDir = join(weird, ".pi", "skills", "weird-dyn");
		const text = await inAgentDir(() => projectShellTrusted(() => readSkill(weird, join(skillDir, "SKILL.md"))));
		expect(text).toContain("Value: WEIRD-42-z9");
		expect(text).toContain("Workspace: ws=" + weird + "\n");
		expect(existsSync(join(weird, "pwned-z9"))).toBe(false);
		// Text outside placeholders still shows the real path.
		expect(text).toContain("Scripts live in " + skillDir + "/scripts.");
	});
});
