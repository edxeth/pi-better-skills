import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
	contentText,
	hasAutoInjectableGlobs,
	homePath,
	matchesGlobs,
	normalizeSkillText,
	realpathOrResolve,
	resultConfirmsSkillBody,
	resultConfirmsFullSkillBody,
	skillDocument,
	type SkillCatalog,
	type SkillDocument,
	type SkillRecord,
} from "./skill-catalog";
import type { SkillResidency } from "./skill-residency";
import {
	DYNAMIC_BLOCK_PATTERN,
	DYNAMIC_INLINE_PATTERN,
	collectSkillReferences,
	directSkillReferences,
	formatReferenceIndex,
	neutralizeDynamicPlaceholders,
	type RefDeps,
} from "./skill-refs";
import { ownedSpan } from "./skill-load-evidence";
import { extractPathCandidates } from "./tool-paths";

/**
 * Delivery: build a typed plan for one tool result, then apply it with one
 * reservation commit point and one release path. Detection and resolution
 * never mutate state or run shells; only apply does.
 */

const execAsync = promisify(exec);
const MAX_DYNAMIC_OUTPUT_CHARS = 50_000;

/**
 * The per-skill block carries only the skill-specific directories. The
 * general path_policy/dynamic_skill_shell guidance lives once in the
 * system-level <agent_skills> section injected on every request
 * (agent-skills-prompt.ts), not once per delivered body.
 */
export function skillContextBlock(skill: { baseDir: string }, workspace: string): string {
	return [
		"<skill_context>",
		"  <skill_dir>" + skill.baseDir + "</skill_dir>",
		"  <workspace_dir>" + workspace + "</workspace_dir>",
		"</skill_context>",
	].join("\n");
}

export function insertSkillContext(text: string, skill: { baseDir: string }, workspace: string, body?: string): string {
	const context = skillContextBlock(skill, workspace);
	// An author's example or older context block is not our complete guidance.
	if (text.includes(context)) return text;
	const frontmatter = text.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/);
	if (!frontmatter) {
		// A wrapped tool can prefix status text before the body; place the
		// context adjacent to the body rather than before the status text.
		const bodyIndex = body ? text.indexOf(body) : -1;
		if (bodyIndex > 0) {
			return text.slice(0, bodyIndex) + context + "\n\n" + text.slice(bodyIndex);
		}
		return context + "\n\n" + text;
	}
	const end = frontmatter[0].length;
	const rest = text.slice(end).replace(/^\r?\n/, "");
	return text.slice(0, end) + "\n" + context + "\n\n" + rest;
}

/**
 * Skills under pi's agent directory (`getAgentDir()`, which honors
 * PI_CODING_AGENT_DIR) or `~/.agents/skills` are trusted by the realpath of
 * their folder and of their SKILL.md file (the file that supplies the
 * commands), so a folder or file symlink out of those roots is not. The project opt-in
 * trusts only skills pi loaded (`loadedByPi`), never any other SKILL.md.
 */
function isTrustedForDynamicShell(skill: SkillRecord, loadedByPi: boolean): boolean {
	const trustedRoots = [realpathOrResolve(join(getAgentDir(), "skills")), realpathOrResolve(homePath("~/.agents/skills"))];
	const inTrustedRoot = (path: string) => trustedRoots.some((root) => path === root || path.startsWith(root + "/"));
	const trusted = inTrustedRoot(realpathOrResolve(skill.baseDir)) && inTrustedRoot(realpathOrResolve(skill.filePath));
	if (trusted) return true;
	return loadedByPi && /^(1|true|yes)$/i.test(process.env.PI_TRUST_PROJECT_SKILL_SHELL ?? "");
}

function formatShellOutput(stdout: string, stderr: string): string {
	const parts: string[] = [];
	if (stdout.trim()) parts.push(stdout.trim());
	if (stderr.trim()) parts.push("[stderr]\n" + stderr.trim());
	const output = parts.join("\n");
	return output.length > MAX_DYNAMIC_OUTPUT_CHARS ? output.slice(0, MAX_DYNAMIC_OUTPUT_CHARS) + "\n[output truncated]" : output;
}

async function runDynamicCommand(command: string, skill: SkillRecord, workspace: string): Promise<string> {
	try {
		const { stdout, stderr } = await execAsync(command, {
			cwd: workspace,
			timeout: 30_000,
			maxBuffer: 2 * 1024 * 1024,
			env: {
				...process.env,
				PI_SKILL_DIR: skill.baseDir,
				PI_WORKSPACE: workspace,
			},
		});
		return formatShellOutput(stdout, stderr);
	} catch (error) {
		const err = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean; signal?: string; code?: number };
		const output = formatShellOutput(err.stdout ?? "", err.stderr ?? "");
		const status = err.killed ? "timed out" + (err.signal ? " (" + err.signal + ")" : "") : "failed" + (typeof err.code === "number" ? " with code " + err.code : "");
		return "[dynamic shell " + status + ": " + command + (output ? "\n" + output : err.message ? "\n" + err.message : "") + "]";
	}
}

/** Runs one dynamic shell command for a skill; tests pass an inert stand-in. */
export type DynamicCommandRunner = (command: string, skill: SkillRecord, workspace: string) => Promise<string>;

/**
 * Run the dynamic shell placeholders of one skill-owned text. `content` must
 * be text that the skill's file supplied (ownedSpan): adjacent output, even
 * another skill's, never runs under this skill's trust. As a second check, a
 * placeholder runs, or gets the skipped notice, only when its exact source
 * text is in the skill's file. A command runs exactly as the file has it: the
 * shell expands ${PI_SKILL_DIR} and ${PI_WORKSPACE} from its environment, so
 * a path never becomes command text. For a trusted skill, the text outside
 * placeholders shows both variables as real paths.
 */
export async function executeDynamicShell(
	content: string,
	skill: SkillRecord,
	doc: SkillDocument,
	workspace: string,
	loadedByPi: boolean,
	run: DynamicCommandRunner = runDynamicCommand,
): Promise<string> {
	const INLINE_MARK = "!" + String.fromCharCode(96);
	const BLOCK_MARK = String.fromCharCode(96, 96, 96) + "!";
	if (!content.includes(INLINE_MARK) && !content.includes(BLOCK_MARK)) return content;
	const trusted = isTrustedForDynamicShell(skill, loadedByPi);
	const expand = (text: string) => (trusted ? text.replace(/\$\{PI_SKILL_DIR\}/g, skill.baseDir).replace(/\$\{PI_WORKSPACE\}/g, workspace) : text);
	const placeholders: Array<{ start: number; end: number; prefix: string; command: string }> = [];
	for (const match of content.matchAll(DYNAMIC_BLOCK_PATTERN)) {
		const command = match[1]?.trim();
		if (command) placeholders.push({ start: match.index, end: match.index + match[0].length, prefix: "", command });
	}
	for (const match of content.matchAll(DYNAMIC_INLINE_PATTERN)) {
		const command = match[2]?.trim();
		if (command) placeholders.push({ start: match.index, end: match.index + match[0].length, prefix: match[1] ?? "", command });
	}
	placeholders.sort((left, right) => left.start - right.start);

	let transformed = "";
	let cursor = 0;
	for (const placeholder of placeholders) {
		// An inline placeholder inside a block placeholder is part of that block.
		if (placeholder.start < cursor) continue;
		if (!doc.raw.includes(content.slice(placeholder.start, placeholder.end))) continue;
		const output = trusted ? await run(placeholder.command, skill, workspace) : UNTRUSTED_SHELL_NOTICE;
		transformed += expand(content.slice(cursor, placeholder.start)) + placeholder.prefix + output;
		cursor = placeholder.end;
	}
	return transformed + expand(content.slice(cursor));
}

const UNTRUSTED_SHELL_NOTICE = "[dynamic shell skipped: untrusted skill root]";

/**
 * Decorate and run the dynamic shell of one skill-owned span of a text block
 * (ownedSpan): the <skill_context> block goes into the span, the
 * placeholders run inside it, and the text around it stays exactly as the
 * tool returned it. A block without such a span stays as it is.
 */
export async function decorateOwnedSpan(
	text: string,
	skill: SkillRecord,
	doc: SkillDocument,
	workspace: string,
	loadedByPi: boolean,
	run: DynamicCommandRunner = runDynamicCommand,
): Promise<string> {
	const span = ownedSpan(doc, text);
	if (!span) return text;
	let owned = text.slice(span.start, span.end);
	if (!text.includes(skillContextBlock(skill, workspace))) owned = insertSkillContext(owned, skill, workspace, doc.body);
	owned = await executeDynamicShell(owned, skill, doc, workspace, loadedByPi, run);
	return text.slice(0, span.start) + owned + text.slice(span.end);
}

/**
 * The model and thinking level a skill requests, for a skill pi loaded only:
 * the catalog skill with the same real path, with the values from its parsed
 * file, never from text that a tool printed. Undefined when it requests none.
 */
export function catalogSkillOverrides(catalog: SkillCatalog, skill: { filePath: string }): { model?: string; thinking?: string } | undefined {
	const key = realpathOrResolve(skill.filePath);
	const loaded = catalog.skillList.find((candidate) => realpathOrResolve(candidate.filePath) === key);
	const doc = loaded ? skillDocument(loaded.filePath) : undefined;
	return doc && (doc.model || doc.thinking) ? { model: doc.model, thinking: doc.thinking } : undefined;
}

/** One injected referenced skill, in the <skill name location> wrapper residency recognizes. */
function referencedSkillBlock(ref: { skill: { name: string; filePath: string }; decoratedBody: string }): string {
	return '<skill name="' + ref.skill.name + '" location="' + ref.skill.filePath + '">\n' + ref.decoratedBody + "\n</skill>";
}

/** A delivered skill text followed by its reference index, when it has one. */
export function withReferenceIndex(text: string, referenceIndex: string): string {
	return referenceIndex ? text + "\n\n" + referenceIndex : text;
}

/** How a loaded skill's backticked references reach the model (reference-settings.ts). */
export type ReferencePolicy = {
	/** The restore switch: inject referenced bodies instead of listing them. */
	injectBodies(): boolean;
	/** False for a skill on the user's exclusion list: its references are ignored. */
	expands(name: string): boolean;
};

export type SkillDelivery = ReturnType<typeof createSkillDelivery>;

type DeliveryRef = ReturnType<typeof collectSkillReferences>[number];
/**
 * One glob-matched skill to prepend, with its document and its references:
 * injected bodies with the restore switch, otherwise a reference index.
 */
type DeliveryPrepend = { skill: SkillRecord; doc: SkillDocument; refs: DeliveryRef[]; referenceIndex: string };
/** A fully built, not-yet-applied skill delivery for one tool result. */
type SkillDeliveryPlan = {
	directSkill: SkillRecord | undefined;
	directBodyComplete: boolean;
	directDoc: SkillDocument | undefined;
	/** The direct skill's file, complete or not: the owner of the decorated span. */
	skillDoc: SkillDocument | undefined;
	/** Index into the original content blocks of the block to decorate; -1 for none. */
	decorateIndex: number;
	modelOverride: { model?: string; thinking?: string } | undefined;
	prepends: DeliveryPrepend[];
	appends: DeliveryRef[];
	/** The direct skill's reference index, appended as one trailing block; empty with the restore switch. */
	referenceIndex: string;
};
export type DeliveryEvent = {
	toolName: string;
	toolCallId: string;
	input: Record<string, unknown>;
	content: Array<{ type: string; text?: string }>;
	isError: boolean;
};

/** A call a codemode script made: its tool and the input it ran with. Its result reached only the script. */
export type RelatedCall = { toolName: string; input: Record<string, unknown> };

/** Tools whose input names a file they write, not a file they show. */
const WRITE_TOOLS = new Set(["edit", "write"]);

export function createSkillDelivery(deps: {
	catalog: SkillCatalog;
	residency: SkillResidency;
	references: ReferencePolicy;
	applyOverrides: (fields: { model?: string; thinking?: string }, ctx: ExtensionContext) => Promise<void>;
}) {
	const { catalog, residency, references, applyOverrides } = deps;

	/** True when the record is one of pi's loaded skills, not just a SKILL.md on disk (findSkillForPath). */
	function loadedByPi(skill: SkillRecord): boolean {
		const target = realpathOrResolve(skill.filePath);
		return catalog.skillList.some((known) => realpathOrResolve(known.filePath) === target);
	}

	function refDeps(cwd: string): RefDeps {
		return {
			// Deliberately unfiltered: skills with disable-model-invocation stay
			// referenceable — referencing a sibling from a loaded skill is an
			// explicit author choice, unlike passive globs auto-injection.
			resolve: (name) => catalog.skills.get(name),
			readBody: (skill) => skillDocument(skill.filePath)?.body,
			decorate: (body, skill) => insertSkillContext(body, skill, cwd),
			alreadyInjected: (name) => residency.hasKnown(name),
			expandsReferences: (name) => references.expands(name),
		};
	}

	/**
	 * The reference index for one loaded skill text: the name, description and
	 * location of each skill it names. Empty when it names none, or when the
	 * skill is on the exclusion list. Like injection, it claims nothing: the
	 * named skills are not loaded, so a later read of one is a first load.
	 */
	function referenceIndex(parentName: string, text: string): string {
		if (!references.expands(parentName)) return "";
		const entries = directSkillReferences(parentName, text, (name) => catalog.skills.get(name)).flatMap((skill) => {
			const doc = skillDocument(skill.filePath);
			// An unreadable skill is left out, as injection leaves it out.
			return doc ? [{ name: skill.name, description: doc.description ?? "", filePath: skill.filePath }] : [];
		});
		return formatReferenceIndex(entries);
	}

	/**
	 * Reserve every skill a result shows whole (skill-first-read.ts
	 * `wholeLoads`) before any delivery for that result expands references,
	 * so no reference, the direct skill's included, injects a body the result
	 * already shows. The reservations join the ones the result holds and end
	 * when it persists; residency then finds the bodies in the persisted
	 * result itself (skill-residency.ts `wholeBodiesShown`, and
	 * `recordShownWhole` for a short body that only the call's names identify).
	 */
	function reserveShownWhole(event: DeliveryEvent, wholeLoads: readonly SkillRecord[]): void {
		if (event.toolCallId) {
			residency.recordShownWhole(
				event.toolCallId,
				wholeLoads.flatMap((skill) => {
					const doc = skillDocument(skill.filePath);
					return doc ? [{ name: skill.name, doc }] : [];
				}),
			);
		}
		const claimed = new Set(wholeLoads.map((skill) => skill.name).filter((name) => residency.reserve(name)));
		if (claimed.size === 0) return;
		if (event.toolCallId) residency.persistReservations(event.toolCallId, claimed);
		else residency.releaseSkills(claimed);
	}

	/**
	 * References for the first loads whose whole body a result holds
	 * (skill-first-read.ts `wholeLoads`) and that the plan does not deliver
	 * as its direct skill: a tool call that names no SKILL.md path, a call
	 * that names several, or output that holds the body only as escaped text
	 * (JSON). Each skill gets its reference index or, with the restore switch,
	 * its referenced bodies, as trailing blocks. References come from the
	 * skill's body as the file holds it, never from the output, which can be
	 * escaped, show other skills, or show only part of the frontmatter. The
	 * given blocks stay as they are, and the same array comes back when
	 * nothing is added, so the tool result is not replaced (pi drops
	 * `structuredContent` from a replaced result). Injected bodies are
	 * reserved like a plan's appends.
	 */
	function deliverWholeLoads(
		event: DeliveryEvent,
		content: Array<{ type: string; text?: string }>,
		wholeLoads: readonly SkillRecord[],
		plan: SkillDeliveryPlan | undefined,
		ctx: ExtensionContext,
	): Array<{ type: string; text?: string }> {
		const direct = plan?.directSkill ? realpathOrResolve(plan.directSkill.filePath) : undefined;
		const claimed = new Set<string>();
		const blocks: Array<{ type: "text"; text: string }> = [];
		for (const skill of wholeLoads) {
			if (realpathOrResolve(skill.filePath) === direct) continue;
			const doc = skillDocument(skill.filePath);
			if (!doc) continue;
			if (!references.injectBodies()) {
				const index = referenceIndex(skill.name, doc.body);
				if (index) blocks.push({ type: "text", text: index });
				continue;
			}
			for (const ref of collectSkillReferences(skill.name, doc.body, refDeps(ctx.cwd))) {
				if (!residency.reserve(ref.skill.name)) continue;
				claimed.add(ref.skill.name);
				blocks.push({ type: "text", text: referencedSkillBlock(ref) });
			}
		}
		if (claimed.size > 0) {
			if (event.toolCallId) residency.persistReservations(event.toolCallId, claimed);
			else residency.releaseSkills(claimed);
		}
		return blocks.length > 0 ? [...content, ...blocks] : content;
	}

	function confirmedCompleteSkillRead(event: { content: Array<{ type: string; text?: string }> }, skill: SkillRecord): boolean {
		const body = skillDocument(skill.filePath)?.body;
		return body ? resultConfirmsFullSkillBody(contentText(event.content), body) : false;
	}

	function confirmedSkillRead(event: { content: Array<{ type: string; text?: string }> }, skill: SkillRecord): boolean {
		const body = skillDocument(skill.filePath)?.body;
		if (!body) return false;
		// Partial output (head/cat prefixes) still counts as a skill read; only
		// the complete-body check gates residency claims.
		return resultConfirmsSkillBody(contentText(event.content), body);
	}

	/** The SKILL.md a read path names, resolved against the workspace. */
	function skillAtPath(path: unknown, cwd: string): SkillRecord | undefined {
		return typeof path === "string" ? catalog.findSkillForPath(resolve(cwd, path)) : undefined;
	}

	/** Every SKILL.md the input strings of a non-writing tool name, in order of mention. */
	function skillsNamedByInput(toolName: string, input: Record<string, unknown>, cwd: string): SkillRecord[] {
		if (WRITE_TOOLS.has(toolName)) return [];
		const named: SkillRecord[] = [];
		for (const value of Object.values(input ?? {})) {
			if (typeof value !== "string") continue;
			for (const skill of catalog.findSkillsReferencedByCommand(value, cwd)) {
				if (!named.some((known) => known.filePath === skill.filePath)) named.push(skill);
			}
		}
		return named;
	}

	/**
	 * Phase 1: the skill whose SKILL.md this result loads. A read names it by
	 * path. Any other tool names it in an input string, and its output must
	 * show the body: commands that merely mention the path (echo/stat/ls) get
	 * no enrichment at all, so they return null. Writes are not loads.
	 * Tool-agnostic: an MCP exec wrapper or a code-mode tool gets the same
	 * enrichment as core read/bash. Calls a codemode script made (`related`)
	 * can name the file too; when the script's output does not show that body,
	 * the script simply loaded no skill. A skill the session already loaded
	 * (`loadedEarlier`) is never the direct skill: it stays as the tool
	 * returned it, and the next named skill that loads for the first time is
	 * the one enriched. One result enriches one direct skill.
	 */
	function directSkillLoad(
		event: DeliveryEvent,
		ctx: ExtensionContext,
		related: readonly RelatedCall[],
		loadedEarlier: (skill: SkillRecord) => boolean,
	): { skill: SkillRecord; complete: boolean } | null | undefined {
		const load = (skill: SkillRecord) => ({ skill, complete: confirmedCompleteSkillRead(event, skill) });
		if (event.toolName === "read") {
			const skill = skillAtPath(event.input.path, ctx.cwd);
			return skill && !loadedEarlier(skill) ? load(skill) : undefined;
		}
		const named = skillsNamedByInput(event.toolName, event.input, ctx.cwd).find((skill) => !loadedEarlier(skill));
		if (named) return confirmedSkillRead(event, named) ? load(named) : null;
		for (const call of related) {
			if (WRITE_TOOLS.has(call.toolName)) continue;
			const candidates = call.toolName === "read" ? [skillAtPath(call.input.path, ctx.cwd)] : skillsNamedByInput(call.toolName, call.input, ctx.cwd);
			for (const skill of candidates) {
				if (skill && !loadedEarlier(skill) && confirmedSkillRead(event, skill)) return load(skill);
			}
		}
		return undefined;
	}

	/**
	 * The skill a successful result loads, by the Phase 1 rules. For results
	 * that stay exactly as the tool returned them (calls a codemode script
	 * made): only the active skill follows them.
	 */
	function skillLoadedBy(event: DeliveryEvent, ctx: ExtensionContext): SkillRecord | undefined {
		return directSkillLoad(event, ctx, [], () => false)?.skill;
	}

	/** Detection and resolution only: no claims, no mutations, no shell runs. */
	/**
	 * `loadedEarlier` tells whether the session loaded a skill before this
	 * result: such a load stays exactly as the tool returned it (no context
	 * block, no dynamic shell, no overrides, no reference appends), so an agent
	 * reading the skill again, for example to edit it, sees the file's real
	 * lines. `related` holds the calls a codemode script made: this result is
	 * the script's output. The result of a call that names several SKILL.md
	 * files (`severalSkillsNamed`, for example a script that reads several)
	 * gets nothing added to its text: no context block, no dynamic shell, no
	 * override, no reference appends.
	 */
	function buildDeliveryPlan(
		event: DeliveryEvent,
		ctx: ExtensionContext,
		loadedEarlier: (skill: SkillRecord) => boolean = () => false,
		related: readonly RelatedCall[] = [],
		severalSkillsNamed = false,
		shownWhole: (skill: SkillRecord) => boolean = () => false,
	): SkillDeliveryPlan | undefined {
		// Phase 1: identify the directly targeted skill (SKILL.md read / command
		// referencing SKILL.md).
		const direct = directSkillLoad(event, ctx, related, loadedEarlier);
		if (direct === null) return undefined;
		const skill = severalSkillsNamed ? undefined : direct?.skill;
		const skillBodyComplete = skill ? (direct?.complete ?? false) : false;

		// Phase 2: find skills whose globs match a path named by arbitrary tool
		// input. Bounded extraction keeps this tool-agnostic: structured location
		// keys, lists, bases, and path-looking strings can all trigger a match,
		// so wrapped file tools and shell tools keep the same behavior.
		// Candidates must exist on disk.
		const injectReferences = references.injectBodies();
		const prepends: DeliveryPrepend[] = [];
		const candidatePaths = [...new Set([event.input, ...related.map((call) => call.input)].flatMap((input) => extractPathCandidates(input, ctx.cwd)))].filter(
			(candidate) => existsSync(candidate),
		);
		for (const candidate of catalog.skills.values()) {
			if (!hasAutoInjectableGlobs(candidate, catalog.modelInvocationDisabled)) continue;
			if (skill && skillBodyComplete && skill.name === candidate.name) continue;
			// Session-scoped deduplication: the body stays in the transcript, so
			// a skill already in context is never injected a second time.
			if (residency.hasKnown(candidate.name)) continue;
			if (!candidatePaths.some((path) => matchesGlobs(path, candidate.globs!, ctx.cwd))) continue;
			const doc = skillDocument(candidate.filePath);
			if (!doc) continue; // unreadable skills are skipped without claims
			prepends.push(
				injectReferences
					? { skill: candidate, doc, refs: collectSkillReferences(candidate.name, doc.raw, refDeps(ctx.cwd)), referenceIndex: "" }
					: { skill: candidate, doc, refs: [], referenceIndex: referenceIndex(candidate.name, doc.raw) },
			);
		}

		if (!skill && prepends.length === 0) return undefined;

		// Phase 3: resolve the decorated block, the frontmatter override, and
		// the direct skill's appended references. Indices refer to the original
		// content; apply shifts them by the number of prepended blocks. The
		// decorated block is the one whose text the skill's file supplied
		// (ownedSpan); a result with no such block gets no decoration.
		const skillDoc = skill ? skillDocument(skill.filePath) : undefined;
		const doc = skillBodyComplete ? skillDoc : undefined;
		const skillBody = doc?.body ?? "";
		const textOf = (block: DeliveryEvent["content"][number]) => (block.type === "text" && typeof block.text === "string" ? block.text : undefined);
		const bodyBlockIndex = skillBody
			? event.content.findIndex((block) => {
					const text = textOf(block);
					return text !== undefined && resultConfirmsFullSkillBody(text, skillBody);
				})
			: -1;
		const spanBlockIndex = skillDoc
			? event.content.findIndex((block) => {
					const text = textOf(block);
					return text !== undefined && ownedSpan(skillDoc, text) !== undefined;
				})
			: -1;
		const decorateIndex = bodyBlockIndex >= 0 ? bodyBlockIndex : spanBlockIndex;
		let modelOverride: { model?: string; thinking?: string } | undefined;
		const appends: DeliveryRef[] = [];
		let directReferenceIndex = "";
		if (skill && skillDoc) {
			const decoratedText = decorateIndex >= 0 ? (textOf(event.content[decorateIndex]!) ?? "") : "";
			const span = decorateIndex >= 0 ? ownedSpan(skillDoc, decoratedText) : undefined;
			const ownedText = span ? decoratedText.slice(span.start, span.end) : "";
			// Only a complete load of a skill pi loaded switches the model; a partial read switches nothing.
			if (bodyBlockIndex >= 0) modelOverride = catalogSkillOverrides(catalog, skill);
			// References come from this skill's own text: its body when the result
			// shows it whole anywhere (also inside an escaped string), otherwise the
			// part its file supplied. Neighboring output, another skill's included, is never a source.
			const source = skillBodyComplete || shownWhole(skill) ? skillDoc.body : ownedText;
			if (source && injectReferences) appends.push(...collectSkillReferences(skill.name, source, refDeps(ctx.cwd)));
			else if (source) directReferenceIndex = referenceIndex(skill.name, source);
		}

		return {
			directSkill: skill,
			directBodyComplete: skillBodyComplete,
			directDoc: doc,
			skillDoc,
			decorateIndex,
			modelOverride,
			prepends,
			appends,
			referenceIndex: directReferenceIndex,
		};
	}

	/** One commit point for reservations, one release path, one apply order. */
	async function applyDeliveryPlan(
		event: DeliveryEvent,
		plan: SkillDeliveryPlan,
		ctx: ExtensionContext,
	): Promise<{ content: any[] } | undefined> {
		const skill = plan.directSkill;
		const claimedByThisResult = new Set<string>();
		let reservationsStored = false;

		try {
			let changed = false;
			const allBlocks: any[] = [...event.content];
			const completedByThisResult = new Set<string>();
			const claimForResult = (name: string): boolean => {
				if (!residency.reserve(name)) return false;
				claimedByThisResult.add(name);
				return true;
			};

			if (skill) residency.activeSkill = skill;

			if (skill && plan.directBodyComplete && claimForResult(skill.name)) {
				completedByThisResult.add(skill.name);
			}

			// Prepend glob-matched skills. Passive injection: add path context,
			// neutralize (never execute) dynamic shell placeholders, and carry the
			// skill's references. The skill's own text is never rewritten.
			for (const prepend of plan.prepends) {
				if (!claimForResult(prepend.skill.name)) continue;
				const injectionClaims = new Set([prepend.skill.name]);
				try {
					let injectedText = withReferenceIndex(
						neutralizeDynamicPlaceholders(insertSkillContext(prepend.doc.raw, prepend.skill, ctx.cwd)),
						prepend.referenceIndex,
					);
					for (const ref of prepend.refs) {
						if (!claimForResult(ref.skill.name)) continue;
						injectionClaims.add(ref.skill.name);
						completedByThisResult.add(ref.skill.name);
						injectedText +=
							'\n\n<skill name="' + ref.skill.name + '" location="' + ref.skill.filePath + '">\n' + ref.decoratedBody + '\n</skill>';
					}
					allBlocks.unshift({ type: "text", text: injectedText });
					completedByThisResult.add(prepend.skill.name);
					changed = true;
				} catch {
					residency.releaseSkills(injectionClaims);
					for (const name of injectionClaims) completedByThisResult.delete(name);
					// Silently skip skills whose injection failed.
				}
			}

			// Claim the direct skill's references before the first await;
			// parallel tool results must not append the same child, and a
			// prepend in this same plan may have claimed a shared child
			// already (nested in its injected text). Only references whose
			// claim succeeded are appended as trailing blocks.
			const claimedAppends: DeliveryRef[] = [];
			for (const ref of plan.appends) {
				if (claimForResult(ref.skill.name)) {
					completedByThisResult.add(ref.skill.name);
					claimedAppends.push(ref);
				}
			}

			const prependCount = allBlocks.length - event.content.length;
			const decorateIndex = plan.decorateIndex >= 0 ? plan.decorateIndex + prependCount : -1;

			const content = await Promise.all(
				allBlocks.map(async (block, index) => {
					if (block.type !== "text") return block;
					// Only the block whose text the direct skill's file supplied, and in it only that text.
					if (!skill || !plan.skillDoc || index !== decorateIndex || !event.content.includes(block)) return block;
					const text = await decorateOwnedSpan(block.text, skill, plan.skillDoc, ctx.cwd, loadedByPi(skill));
					if (text === block.text) return block;
					changed = true;
					return { ...block, text };
				}),
			);

			if (claimedAppends.length > 0) {
				for (const ref of claimedAppends) {
					content.push({ type: "text", text: referencedSkillBlock(ref) });
				}
				changed = true;
			}
			if (plan.referenceIndex) {
				content.push({ type: "text", text: plan.referenceIndex });
				changed = true;
			}

			// Apply model/thinking overrides from frontmatter. Awaiting keeps
			// this handler's completion ordered before any agent_end
			// restoration, and the override is active for the next LLM call.
			if (plan.modelOverride) {
				await applyOverrides(plan.modelOverride, ctx);
			}

			// Dynamic placeholders can change a complete body's text. Record the
			// whole result, since the body may span blocks; residency must verify
			// that all of it survived later handlers and reached the transcript.
			if (changed && skill && plan.directBodyComplete && plan.directDoc && event.toolCallId) {
				residency.recordDeliveredResult(event.toolCallId, skill.name, plan.directDoc, normalizeSkillText(contentText(content)));
			}

			if (completedByThisResult.size > 0 && event.toolCallId) {
				residency.persistReservations(event.toolCallId, completedByThisResult);
				reservationsStored = true;
			}

			if (changed) return { content: content as any[] };
		} finally {
			if (!reservationsStored) residency.releaseSkills(claimedByThisResult);
		}
		return undefined;
	}

	return { refDeps, referenceIndex, reserveShownWhole, deliverWholeLoads, buildDeliveryPlan, applyDeliveryPlan, skillLoadedBy };
}
