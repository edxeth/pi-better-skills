import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillDocument, type SkillDocument, type SkillRecord } from "../src/skill-catalog";
import { decorateOwnedSpan, type DynamicCommandRunner } from "../src/skill-delivery";
import { withEnv } from "./support/env";

/**
 * Dynamic shell placeholders run only inside the text a skill's own file
 * supplied (ownedSpan), with that skill's trust. Output beside it, another
 * skill's or a tool's, is never run, decorated, or marked. The runner here is
 * an inert recorder: no test starts a shell.
 */

let root: string;
let skill: SkillRecord;
let doc: SkillDocument;
const RAW = [
	"---",
	"name: span-skill",
	"description: Skill with its own placeholder",
	"---",
	"",
	"# Span skill",
	"First distinct instruction of the span skill.",
	"Own value: !`echo OWN-SENTINEL` (inline).",
	"Second distinct instruction of the span skill.",
	"Last distinct instruction of the span skill.",
	"",
].join("\n");

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "dynamic-shell-span-"));
	const dir = join(root, "span-skill");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "SKILL.md"), RAW);
	skill = { name: "span-skill", filePath: join(dir, "SKILL.md"), baseDir: dir } as SkillRecord;
	doc = skillDocument(skill.filePath)!;
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function recorder(): { run: DynamicCommandRunner; commands: string[] } {
	const commands: string[] = [];
	return { commands, run: async (command) => (commands.push(command), "RECORDED") };
}

const trusted = <T>(run: () => Promise<T>) => withEnv("PI_TRUST_PROJECT_SKILL_SHELL", "1", run);

describe("dynamic shell scoped to the skill's own text", () => {
	it("runs the skill's own placeholder and leaves placeholders before and after its text untouched", async () => {
		await trusted(async () => {
			const before = "Neighbor says !`echo ADJACENT-SENTINEL` here.\n";
			const after = "\nTrailing !`echo OWN-SENTINEL` copied by another tool.";
			const { run, commands } = recorder();
			const out = await decorateOwnedSpan(before + RAW.trim() + after, skill, doc, root, true, run);
			expect(commands).toEqual(["echo OWN-SENTINEL"]);
			expect(out.startsWith(before)).toBe(true);
			expect(out.endsWith(after)).toBe(true);
			expect(out).toContain("Own value: RECORDED (inline).");
			expect(out).toContain("<skill_context>");
		});
	});

	it("runs a placeholder inside a partial read's owned lines only", async () => {
		await trusted(async () => {
			const partial = RAW.split("\n").slice(5, 9).join("\n");
			const text = "STATUS !`echo STATUS-SENTINEL`\n" + partial + "\nunrelated !`echo TAIL-SENTINEL`";
			const { run, commands } = recorder();
			const out = await decorateOwnedSpan(text, skill, doc, root, true, run);
			expect(commands).toEqual(["echo OWN-SENTINEL"]);
			expect(out).toContain("STATUS !`echo STATUS-SENTINEL`");
			expect(out).toContain("unrelated !`echo TAIL-SENTINEL`");
		});
	});

	it("does not run a placeholder on a line the skill's file does not hold, between its own lines", async () => {
		await trusted(async () => {
			const tampered = RAW.trim().replace("Second distinct instruction of the span skill.", "Second distinct !`echo FOREIGN-SENTINEL` instruction.");
			const { run, commands } = recorder();
			const out = await decorateOwnedSpan(tampered, skill, doc, root, true, run);
			expect(commands).toEqual(["echo OWN-SENTINEL"]);
			expect(out).toContain("!`echo FOREIGN-SENTINEL`");
		});
	});

	it("leaves text that no run of the skill's lines supplied exactly as it is", async () => {
		await trusted(async () => {
			const text = "Own value: !`echo OWN-SENTINEL` (inline).\nother output";
			const { run, commands } = recorder();
			expect(await decorateOwnedSpan(text, skill, doc, root, true, run)).toBe(text);
			expect(commands).toEqual([]);
		});
	});
});
