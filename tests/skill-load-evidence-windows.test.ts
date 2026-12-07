import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skillDocument, type SkillDocument } from "../src/skill-catalog";
import { outputViews, skillLoadEvidence } from "../src/skill-load-evidence";

/**
 * Tier B evidence (src/skill-load-evidence.ts, README "Skills load whole the
 * first time"): for a call that does not name the skill, output shows the
 * skill only when it holds the whole body, or a run of at least six lines and
 * 200 characters that starts at the file's first line or at the body's first
 * line. The repository has no property-based testing library, and adding one
 * is the user's decision, so this test enumerates every window of consecutive
 * file lines, plain and numbered (`cat -n` and single-space prefixes), against
 * an independent model of that rule.
 */

const FRONTMATTER = ["---", "name: windows", "description: every window of this file is printed once", "---"];
const BODY = Array.from({ length: 12 }, (_, index) => (index === 0 ? "# Windows guide" : `Rule ${index}: keep window number ${index} of the windows guide.`));
const FILE = [...FRONTMATTER, ...BODY];
const BODY_START = FRONTMATTER.length;
const LAST = FILE.length - 1;

let dir: string;
let doc: SkillDocument;
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), "pbs-evidence-windows-"));
	const path = join(dir, "SKILL.md");
	writeFileSync(path, [...FRONTMATTER, "", ...BODY, ""].join("\n"));
	doc = skillDocument(path)!;
});
afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

const numberings: Record<string, (line: string, index: number) => string> = {
	plain: (line) => line,
	"cat -n": (line, index) => `${String(index + 1).padStart(6)}\t${line}`,
	"single space": (line, index) => `${index + 1} ${line}`,
};

type WindowEvidence = { head: boolean; complete: boolean };

/** Every window of consecutive file lines, as inclusive [from, to] line indexes. */
function* fileWindows(): Generator<[number, number]> {
	for (let from = 0; from <= LAST; from++) {
		for (let to = from; to <= LAST; to++) yield [from, to];
	}
}

/** The independent model of the rule for the window of file lines from..to. */
function modelEvidence(from: number, to: number): WindowEvidence {
	const window = FILE.slice(from, to + 1);
	const chars = window.reduce((sum, line) => sum + line.length, 0);
	return {
		head: (from === 0 || from === BODY_START) && window.length >= 6 && chars >= 200,
		complete: to === LAST && from <= BODY_START,
	};
}

/** What skillLoadEvidence reports for the window of file lines from..to, printed with `number`. */
function reportedEvidence(from: number, to: number, number: (line: string, index: number) => string): WindowEvidence {
	const window = FILE.slice(from, to + 1);
	const evidence = skillLoadEvidence(doc, outputViews(window.map((line, index) => number(line, from + index)).join("\n")));
	return { head: evidence?.head ?? false, complete: evidence?.complete ?? false };
}

describe("tier B evidence over every window of a skill file", () => {
	it("calls a window the file's start exactly when the model does, and whole exactly when it covers the body", () => {
		let checked = 0;
		for (const [numbering, number] of Object.entries(numberings)) {
			for (const [from, to] of fileWindows()) {
				const expected = modelEvidence(from, to);
				const actual = reportedEvidence(from, to, number);
				if (actual.head !== expected.head || actual.complete !== expected.complete) {
					throw new Error(`${numbering} window ${from}..${to}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
				}
				checked++;
			}
		}
		expect(checked).toBe(3 * ((FILE.length * (FILE.length + 1)) / 2));
	});
});
