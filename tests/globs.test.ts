import { afterAll, beforeAll, describe, it, expect } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasAutoInjectableGlobs, hasGlobs, matchesGlobs, skillDocument, type SkillRecord } from "../src/skill-catalog";

/**
 * Glob matching and frontmatter glob extraction. Extraction goes through
 * skillDocument (pi's YAML parser), so a brace-expansion glob such as
 * the ts-and-tsx pattern stays one pattern instead of splitting on the
 * comma inside the braces.
 */

function skill(name: string, globs?: string[], disableModelInvocation?: boolean): SkillRecord {
	return { name, filePath: "/skills/" + name + "/SKILL.md", baseDir: "/skills/" + name, globs, disableModelInvocation };
}

describe("matchesGlobs", () => {
	const ws = "/work/space";

	it("matches paths against configured globs", () => {
		expect(matchesGlobs(join(ws, "src/Button.tsx"), ["**/*.tsx"], ws)).toBe(true);
		expect(matchesGlobs(join(ws, "src/Button.vue"), ["**/*.tsx"], ws)).toBe(false);
	});

	it("matches basename patterns and dotfiles", () => {
		expect(matchesGlobs(join(ws, "any/dir/Dockerfile"), ["Dockerfile"], ws)).toBe(true);
		expect(matchesGlobs(join(ws, "dir/.env"), ["**/.env"], ws)).toBe(true);
	});

	it("returns false for an empty glob list", () => {
		expect(matchesGlobs(join(ws, "src/a.ts"), [], ws)).toBe(false);
	});

	// README "Supported glob patterns": every row, with its documented example path under the workspace.
	const README_ROWS: Array<[pattern: string, examples: string[]]> = [
		["*.tsx", ["src/Button.tsx"]],
		["**/*.tsx", ["src/components/Button.tsx"]],
		["src/**/*.ts", ["src/utils/parse.ts"]],
		["Dockerfile", ["project/Dockerfile"]],
		["*.{ts,tsx}", ["src/utils.ts", "src/Button.tsx"]],
		["**/*.css", ["src/styles.css"]],
		["**/*.test.ts", ["src/Button.test.ts"]],
		["docs/**", ["docs/api/overview.md"]],
		["**/fixtures/**", ["tests/fixtures/data.json"]],
	];
	for (const [pattern, examples] of README_ROWS) {
		it(`README row ${pattern} matches its example ${examples.join(", ")}`, () => {
			for (const example of examples) expect(matchesGlobs(join(ws, example), [pattern], ws)).toBe(true);
		});
	}

	// README rule: a pattern with a slash matches the path relative to the workspace.
	it("anchors a pattern with a slash at the workspace directory", () => {
		expect(matchesGlobs(join(ws, "lib/src/utils/parse.ts"), ["src/**/*.ts"], ws)).toBe(false);
		expect(matchesGlobs(join(ws, "lib/docs/a.md"), ["docs/**"], ws)).toBe(false);
		expect(matchesGlobs("/elsewhere/src/utils/parse.ts", ["src/**/*.ts"], ws)).toBe(false);
		expect(matchesGlobs(join(ws, "src/utils/parse.js"), ["src/**/*.ts"], ws)).toBe(false);
	});

	// README rule: a pattern that starts with **/ matches at any depth, also outside the workspace.
	it("matches a leading **/ pattern at any depth, also for files outside the workspace", () => {
		expect(matchesGlobs("/elsewhere/tests/fixtures/data.json", ["**/fixtures/**"], ws)).toBe(true);
		expect(matchesGlobs("/elsewhere/src/Button.tsx", ["**/*.tsx"], ws)).toBe(true);
		expect(matchesGlobs(join(ws, "tests/data.json"), ["**/fixtures/**"], ws)).toBe(false);
	});

	// README rule: a pattern without a slash matches the file name in any directory, inside or outside the workspace.
	it("matches a pattern without a slash against the file name anywhere", () => {
		expect(matchesGlobs("/elsewhere/deep/Dockerfile", ["Dockerfile"], ws)).toBe(true);
		expect(matchesGlobs("/elsewhere/deep/Dockerfile.dev", ["Dockerfile"], ws)).toBe(false);
	});

	it("resolves a relative path against the workspace", () => {
		expect(matchesGlobs("src/utils/parse.ts", ["src/**/*.ts"], ws)).toBe(true);
	});
});

describe("hasGlobs / hasAutoInjectableGlobs", () => {
	it("requires a non-empty glob list", () => {
		expect(hasGlobs(skill("a"))).toBe(false);
		expect(hasGlobs(skill("a", undefined))).toBe(false);
		expect(hasGlobs(skill("a", ["**/*.ts"]))).toBe(true);
	});

	it("auto-injection requires globs and model invocation allowed", () => {
		expect(hasAutoInjectableGlobs(skill("a", ["**/*.ts"], true))).toBe(false);
		expect(hasAutoInjectableGlobs(skill("a", ["**/*.ts"], false))).toBe(true);
		expect(hasAutoInjectableGlobs(skill("a", undefined, false))).toBe(false);
	});
});

describe("skillDocument glob extraction", () => {
	it("keeps a brace-expansion glob as one pattern instead of splitting on the comma", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-better-skills-globs-"));
		try {
			const skillPath = join(dir, "brace", "SKILL.md");
			mkdirSync(join(dir, "brace"), { recursive: true });
			writeFileSync(
				skillPath,
				["---", "name: brace", "description: Brace globs", 'globs: ["**/*.{ts,tsx}"]', "---", "", "Body.", ""].join("\n"),
			);
			const doc = skillDocument(skillPath);
			expect(doc?.globs).toEqual(["**/*.{ts,tsx}"]);
			expect(matchesGlobs(join(dir, "src/components/Button.tsx"), doc?.globs ?? [], dir)).toBe(true);
			expect(matchesGlobs(join(dir, "src/components/Button.vue"), doc?.globs ?? [], dir)).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("reads list-form, quoted single, and disable-model-invocation frontmatter", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-better-skills-globs-"));
		try {
			const listPath = join(dir, "list", "SKILL.md");
			const singlePath = join(dir, "single", "SKILL.md");
			mkdirSync(join(dir, "list"), { recursive: true });
			mkdirSync(join(dir, "single"), { recursive: true });
			writeFileSync(
				listPath,
				["---", "name: list", "description: List globs", "globs:", '  - "**/*.tsx"', '  - "src/**"', "---", "", "Body.", ""].join("\n"),
			);
			writeFileSync(
				singlePath,
				["---", "name: single", "description: Single glob", "globs: \"*.ts\"", "disable-model-invocation: true", "---", "", "Body.", ""].join("\n"),
			);
			expect(skillDocument(listPath)?.globs).toEqual(["**/*.tsx", "src/**"]);
			const single = skillDocument(singlePath);
			expect(single?.globs).toEqual(["*.ts"]);
			expect(single?.disableModelInvocation).toBe(true);
			expect(hasAutoInjectableGlobs({ ...skill("single"), globs: single?.globs, disableModelInvocation: single?.disableModelInvocation })).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("yields no globs when frontmatter is missing or invalid YAML", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pi-better-skills-globs-"));
		try {
			const nonePath = join(dir, "none", "SKILL.md");
			const invalidPath = join(dir, "invalid", "SKILL.md");
			mkdirSync(join(dir, "none"), { recursive: true });
			mkdirSync(join(dir, "invalid"), { recursive: true });
			writeFileSync(nonePath, ["---", "name: none", "description: No globs", "---", "", "Body.", ""].join("\n"));
			writeFileSync(invalidPath, ["---", "name: invalid", "description: Invalid", "globs: *.ts", "---", "", "Body.", ""].join("\n"));
			expect(skillDocument(nonePath)?.globs).toBeUndefined();
			expect(skillDocument(invalidPath)).toBeUndefined();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("skillDocument frontmatter normalization", () => {
	let root: string;
	let count = 0;
	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "pi-better-skills-frontmatter-"));
	});
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** A fresh SKILL.md holding exactly these frontmatter lines (one file per call, so the mtime cache never serves another test's parse). */
	function parse(frontmatter: string[]) {
		const dir = join(root, "skill-" + ++count);
		mkdirSync(dir, { recursive: true });
		const path = join(dir, "SKILL.md");
		writeFileSync(path, ["---", ...frontmatter, "---", "", "Body.", ""].join("\n"));
		const doc = skillDocument(path);
		// A parse failure would make every "absent" assertion below pass for the wrong reason.
		expect(doc).toBeDefined();
		return doc!;
	}

	// SkillDocument.globs is string[] and hasGlobs() means "non-empty globs configured": entries that are
	// not patterns never become globs, and a skill left with none has no globs at all.
	it("keeps only non-empty string patterns of a glob list, including one-character patterns", () => {
		expect(parse(["name: a", 'globs: ["", 5, ["nested"], "*", "**/*.x"]']).globs).toEqual(["*", "**/*.x"]);
	});

	it("has no globs when no list entry is a usable pattern", () => {
		for (const globs of ['globs: [""]', "globs: [5, true]", "globs: []"]) {
			expect(parse(["name: a", globs]).globs).toBeUndefined();
		}
	});

	it("reads a one-character string glob and ignores an empty one", () => {
		expect(parse(["name: a", 'globs: "*"']).globs).toEqual(["*"]);
		expect(parse(["name: a", 'globs: ""']).globs).toBeUndefined();
	});

	// README "Model and thinking overrides": both fields are optional; omitting one leaves it unchanged.
	it("treats blank text fields as absent and trims the rest", () => {
		const blank = parse(['model: "   "', 'thinking: " "', 'name: "  "', 'description: "\t"']);
		expect(blank.model).toBeUndefined();
		expect(blank.thinking).toBeUndefined();
		expect(blank.name).toBeUndefined();
		expect(blank.description).toBeUndefined();

		const padded = parse(['model: "  zai/glm-5.3  "', 'thinking: " low "']);
		expect(padded.model).toBe("zai/glm-5.3");
		expect(padded.thinking).toBe("low");
	});
});
