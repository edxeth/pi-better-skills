/**
 * Backticked skill references inside a SKILL.md body, e.g. `` `/grilling` `` or
 * `` `/skill:grilling` ``. By default a loaded skill gets a reference index:
 * one facts-only list (name, description, location) of the skills it names,
 * so the agent opens only the ones its task needs. With the restore switch
 * (reference-settings.ts), referenced bodies are injected instead
 * (transitively, cycle-safe). Both modes include skills that set
 * `disable-model-invocation: true`, since naming a sibling from a loaded skill
 * is an explicit author choice. Body text is never rewritten.
 */

export const SKILL_REF_PATTERN = /`\/(?:skill:)?([A-Za-z0-9][A-Za-z0-9._-]*)`/g;
export const DYNAMIC_BLOCK_PATTERN = /```!\s*\n?([\s\S]*?)\n?```/g;
export const DYNAMIC_INLINE_PATTERN = /(^|\s)!`([^`]+)`/gm;

export type SkillRefRecord = {
	name: string;
	filePath: string;
	baseDir: string;
};

export type ExpandedSkillRef = {
	skill: SkillRefRecord;
	/** Referenced skill body (frontmatter stripped, placeholders neutralized, decorated). */
	decoratedBody: string;
};

export type RefDeps = {
	resolve(name: string): SkillRefRecord | undefined;
	/** Stripped frontmatter body, or undefined when unreadable. */
	readBody(skill: SkillRefRecord): string | undefined;
	decorate(body: string, skill: SkillRefRecord): string;
	/** True when the skill's full body is already in context (session dedup). */
	alreadyInjected(name: string): boolean;
	/** False for a skill on the user's exclusion list: its references are ignored. Default: true. */
	expandsReferences?(name: string): boolean;
};

/** One reference index entry: what pi's own skill list shows for a skill. */
export type ReferenceIndexEntry = { name: string; description: string; filePath: string };

const REFERENCE_INDEX_INTRO = "This skill names these skills. Their text is not loaded.";

const NEUTRALIZED = "[dynamic shell skipped: passive reference injection]";

/**
 * Referenced skill bodies are injected passively: their dynamic shell
 * placeholders are never executed, so neutralize the syntax to keep the
 * system-prompt promise that loaded content already contains command output.
 */
export function neutralizeDynamicPlaceholders(content: string): string {
	return content.replace(DYNAMIC_BLOCK_PATTERN, NEUTRALIZED).replace(DYNAMIC_INLINE_PATTERN, `$1${NEUTRALIZED}`);
}

/** True when the body contains at least one reference resolving to a known skill. */
export function hasResolvableReference(body: string, resolve: (name: string) => unknown): boolean {
	for (const match of body.matchAll(SKILL_REF_PATTERN)) {
		if (resolve(match[1] ?? "")) return true;
	}
	return false;
}

/**
 * The skills a body names with backticked references: resolvable, distinct,
 * in first-mention order, never the root itself. Direct references only: the
 * index never follows a referenced skill into its own body.
 */
export function directSkillReferences<T extends { name: string }>(
	rootName: string,
	body: string,
	resolve: (name: string) => T | undefined,
): T[] {
	const refs: T[] = [];
	const seen = new Set<string>([rootName]);
	for (const match of body.matchAll(SKILL_REF_PATTERN)) {
		const skill = resolve(match[1] ?? "");
		if (!skill || seen.has(skill.name)) continue;
		seen.add(skill.name);
		refs.push(skill);
	}
	return refs;
}

function escapeXml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/**
 * The reference index text: facts only, in the `<skill>` element shape of
 * pi's own skill list, with no instruction beyond what the facts say. Empty
 * when nothing resolved.
 */
export function formatReferenceIndex(entries: ReadonlyArray<ReferenceIndexEntry>): string {
	if (entries.length === 0) return "";
	const lines = ["<referenced_skills>", REFERENCE_INDEX_INTRO];
	for (const entry of entries) {
		lines.push(
			"  <skill>",
			`    <name>${escapeXml(entry.name)}</name>`,
			`    <description>${escapeXml(entry.description)}</description>`,
			`    <location>${escapeXml(entry.filePath)}</location>`,
			"  </skill>",
		);
	}
	lines.push("</referenced_skills>");
	return lines.join("\n");
}

/**
 * Collect backticked skill references inside a skill body for injection.
 *
 * Expansion is transitive (references of references) and cycle-safe via a
 * visited set. Skills already injected this session produce no new block
 * (their own references were injected alongside them originally). Unknown or
 * unreadable references inject nothing and stay in the body exactly as the
 * author wrote them.
 *
 * Refs are collected pre-order: a skill is listed before its own references,
 * so direct dependencies land closest to the referencing body.
 */
export function collectSkillReferences(rootName: string, body: string, deps: RefDeps): ExpandedSkillRef[] {
	const refs: ExpandedSkillRef[] = [];
	if (deps.expandsReferences?.(rootName) === false) return refs;
	const visited = new Set<string>([rootName]);

	const visit = (text: string): void => {
		for (const match of text.matchAll(SKILL_REF_PATTERN)) {
			const skill = deps.resolve(match[1] ?? "");
			if (!skill) continue; // unknown reference: leave token verbatim
			const refBody = deps.readBody(skill);
			if (refBody === undefined) continue; // unreadable: leave token verbatim
			if (visited.has(skill.name)) continue;
			visited.add(skill.name);
			if (deps.alreadyInjected(skill.name)) continue; // body already in context

			const entry: ExpandedSkillRef = { skill, decoratedBody: "" };
			refs.push(entry);
			// An excluded skill still injects when another skill names it; only its own references are ignored.
			if (deps.expandsReferences?.(skill.name) !== false) visit(refBody);
			entry.decoratedBody = deps.decorate(neutralizeDynamicPlaceholders(refBody), skill);
		}
	};

	visit(body);
	return refs;
}
