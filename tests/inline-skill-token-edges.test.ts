import { describe, expect, it } from "bun:test";
import { extractInlineSkillDisplays, type InlineSkillRef } from "../src/index";

/**
 * Where a `/skill:name` token ends, and where it is only text. The name
 * pattern allows dots, dashes and underscores, so sentence punctuation right
 * after a name is part of the token: when the whole token names no skill, the
 * trailing `.`, `-` and `_` characters are tried off and stay in the text.
 * A token inside a fenced code block or an inline code span is literal text.
 */

function ref(name: string): InlineSkillRef {
	return { name, filePath: `/skills/${name}/SKILL.md`, baseDir: `/skills/${name}` };
}

function extract(text: string, skills: string[] = ["alpha", "beta", "v1.2"]) {
	return extractInlineSkillDisplays(
		text,
		(name) => (skills.includes(name) ? ref(name) : undefined),
		(skill) => `# ${skill.name}`,
		undefined,
		{ includeLeading: true },
	);
}

describe("inline skill token: trailing punctuation", () => {
	it("invokes a skill named at the end of a sentence and keeps the period", () => {
		const result = extract("Use /skill:alpha.");
		expect(result?.skills.map((skill) => skill.name)).toEqual(["alpha"]);
		expect(result?.text).toBe("Use alpha.");
	});

	it("keeps several trailing dots, dashes and underscores in the text", () => {
		const result = extract("Try /skill:alpha... or /skill:beta-_");
		expect(result?.skills.map((skill) => skill.name)).toEqual(["alpha", "beta"]);
		expect(result?.text).toBe("Try alpha... or beta-_");
	});

	it("prefers the full token when it names a skill, also with a dot inside the name", () => {
		const result = extract("Use /skill:v1.2 now, then /skill:v1.2.");
		expect(result?.skills.map((skill) => skill.name)).toEqual(["v1.2", "v1.2"]);
		expect(result?.text).toBe("Use v1.2 now, then v1.2.");
	});

	it("leaves an unknown name verbatim even after trimming", () => {
		expect(extract("Use /skill:gamma.")).toBeUndefined();
	});

	// Unchanged behavior: a comma already ends the token, and a URL path is not an invocation.
	it("keeps a following comma and ignores a /skill: path inside a URL", () => {
		const comma = extract("Use /skill:alpha, then stop.");
		expect(comma?.skills.map((skill) => skill.name)).toEqual(["alpha"]);
		expect(comma?.text).toBe("Use alpha, then stop.");
		expect(extract("See https://example.com/skill:alpha for details.")).toBeUndefined();
	});
});

describe("inline skill token: code is literal text", () => {
	it("does not expand or rewrite a token inside a fenced code block", () => {
		expect(extract("Example:\n```\n/skill:alpha\n```")).toBeUndefined();
		expect(extract("Example:\n~~~md\nrun /skill:alpha here\n~~~\n")).toBeUndefined();
	});

	it("does not expand or rewrite a token inside inline backticks", () => {
		expect(extract("Type `/skill:alpha` to load it.")).toBeUndefined();
		expect(extract("Type ``run /skill:alpha now`` to load it.")).toBeUndefined();
	});

	it("still expands a token outside the code, and leaves the code exactly as written", () => {
		const text = "Use /skill:beta. Example:\n```\n/skill:alpha\n```\nand `/skill:alpha` inline.";
		const result = extract(text);
		expect(result?.skills.map((skill) => skill.name)).toEqual(["beta"]);
		expect(result?.text).toBe("Use beta. Example:\n```\n/skill:alpha\n```\nand `/skill:alpha` inline.");
	});

	it("treats an unclosed fence as code to the end of the text", () => {
		expect(extract("Example:\n```\n/skill:alpha")).toBeUndefined();
	});

	it("treats a lone backtick as text, so a token after it still works", () => {
		const result = extract("It's a ` mark, then /skill:alpha");
		expect(result?.skills.map((skill) => skill.name)).toEqual(["alpha"]);
	});
});
