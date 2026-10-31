import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directSkillReferences, formatReferenceIndex } from "../src/skill-refs";
import {
	INJECT_REFERENCES_ENV,
	readReferenceSettings,
	referenceInjectionEnabled,
	settingsFilePath,
} from "../src/reference-settings";

/**
 * Reference index: a loaded skill's backticked references become one
 * facts-only list in pi's own <skill> shape (README "Composing skills with
 * inline references"). The user's settings file can exclude skills, and an
 * environment switch restores full injection.
 */

describe("directSkillReferences", () => {
	const known = new Map(["grilling", "prototype", "parent"].map((name) => [name, { name }]));
	const resolve = (name: string) => known.get(name);

	it("lists each resolvable reference once, in first-mention order, in both token forms", () => {
		const refs = directSkillReferences("parent", "Use \`/prototype\`, then \`/skill:grilling\`, then \`/prototype\` again.", resolve);
		expect(refs.map((skill) => skill.name)).toEqual(["prototype", "grilling"]);
	});

	it("skips the skill itself, unknown names, paths, commands and unquoted mentions", () => {
		const text = "See \`/parent\`, \`/typo\`, \`/usr/bin/env\`, \`git status\`, and /grilling without backticks.";
		expect(directSkillReferences("parent", text, resolve)).toEqual([]);
	});
});

describe("formatReferenceIndex", () => {
	it("lists name, description and location in pi's skill shape under one sentence", () => {
		const text = formatReferenceIndex([
			{ name: "grilling", description: "Grill the user.", filePath: "/skills/grilling/SKILL.md" },
			{ name: "triage", description: "Triage issues.", filePath: "/skills/triage/SKILL.md" },
		]);
		expect(text).toBe(
			[
				"<referenced_skills>",
				"This skill names these skills. Their text is not loaded.",
				"  <skill>",
				"    <name>grilling</name>",
				"    <description>Grill the user.</description>",
				"    <location>/skills/grilling/SKILL.md</location>",
				"  </skill>",
				"  <skill>",
				"    <name>triage</name>",
				"    <description>Triage issues.</description>",
				"    <location>/skills/triage/SKILL.md</location>",
				"  </skill>",
				"</referenced_skills>",
			].join("\n"),
		);
	});

	it("escapes XML in every field", () => {
		const text = formatReferenceIndex([{ name: "a&b", description: "Use <x> & \"y\" 'z'", filePath: "/s/a&b/SKILL.md" }]);
		expect(text).toContain("<name>a&amp;b</name>");
		expect(text).toContain("<description>Use &lt;x&gt; &amp; &quot;y&quot; &apos;z&apos;</description>");
		expect(text).toContain("<location>/s/a&amp;b/SKILL.md</location>");
	});

	it("is empty when nothing resolved", () => {
		expect(formatReferenceIndex([])).toBe("");
	});
});

describe("referenceInjectionEnabled", () => {
	it("restores full injection only for a true value", () => {
		for (const value of [undefined, "", "0", "false", "no", "off", "OFF"]) {
			expect({ value, enabled: referenceInjectionEnabled({ [INJECT_REFERENCES_ENV]: value }) }).toEqual({ value, enabled: false });
		}
		for (const value of ["1", "true", "yes"]) {
			expect({ value, enabled: referenceInjectionEnabled({ [INJECT_REFERENCES_ENV]: value }) }).toEqual({ value, enabled: true });
		}
	});
});

describe("readReferenceSettings", () => {
	let root = "";
	const file = (name: string, text: string) => {
		const path = join(root, name);
		writeFileSync(path, text);
		return path;
	};

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "pbs-settings-"));
	});
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("lives in pi's agent directory", () => {
		expect(settingsFilePath("/agent")).toBe("/agent/pi-better-skills.json");
	});

	it("treats a missing file as no settings", () => {
		expect(readReferenceSettings(join(root, "missing.json"))).toEqual({ exclude: new Set(), problems: [] });
	});

	it("reads the exclusion list", () => {
		const path = file("valid.json", JSON.stringify({ references: { exclude: ["ask-matt", "router"] } }));
		expect(readReferenceSettings(path)).toEqual({ exclude: new Set(["ask-matt", "router"]), problems: [] });
	});

	it("accepts an object without references or without exclude", () => {
		expect(readReferenceSettings(file("empty.json", "{}"))).toEqual({ exclude: new Set(), problems: [] });
		expect(readReferenceSettings(file("no-exclude.json", '{ "references": {} }'))).toEqual({ exclude: new Set(), problems: [] });
	});

	it("reports invalid JSON as an error that names the file", () => {
		const path = file("broken.json", '{ "references": ');
		const settings = readReferenceSettings(path);
		expect(settings.exclude).toEqual(new Set());
		expect(settings.problems).toHaveLength(1);
		expect(settings.problems[0]?.level).toBe("error");
		expect(settings.problems[0]?.message).toStartWith(path + " is not valid JSON: ");
	});

	it("reports an unreadable file as an error that names it", () => {
		const path = join(root, "a-directory.json");
		mkdirSync(path);
		const settings = readReferenceSettings(path);
		expect(settings.exclude).toEqual(new Set());
		expect(settings.problems.map((problem) => problem.level)).toEqual(["error"]);
		expect(settings.problems[0]?.message).toStartWith("cannot read " + path + ": ");
	});

	it("reports wrong types as errors that name the bad value and applies no exclusions", () => {
		const cases: Array<[string, string]> = [
			['["ask-matt"]', 'must contain a JSON object, got ["ask-matt"]'],
			['{ "references": ["ask-matt"] }', '"references" must be an object, got ["ask-matt"]'],
			['{ "references": { "exclude": "ask-matt" } }', '"references.exclude" must be an array of skill names, got "ask-matt"'],
			['{ "references": { "exclude": ["ask-matt", 3] } }', '"references.exclude" must be an array of skill names, got ["ask-matt",3]'],
			['{ "references": { "exclude": [""] } }', '"references.exclude" must be an array of skill names, got [""]'],
		];
		cases.forEach(([text, problem], index) => {
			const path = file("wrong-" + index + ".json", text);
			expect(readReferenceSettings(path)).toEqual({ exclude: new Set(), problems: [{ level: "error", message: path + ": " + problem }] });
		});
	});

	it("warns about unknown keys and still applies a valid exclusion list", () => {
		const path = file("typo.json", JSON.stringify({ refs: {}, references: { exclude: ["ask-matt"], excludes: ["other"] } }));
		expect(readReferenceSettings(path)).toEqual({
			exclude: new Set(["ask-matt"]),
			problems: [
				{ level: "warning", message: path + ': unknown key "refs"' },
				{ level: "warning", message: path + ': unknown key "references.excludes"' },
			],
		});
	});
});
