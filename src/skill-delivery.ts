import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { parseFrontmatter, type ExtensionContext } from "@earendil-works/pi-coding-agent";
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

function isTrustedForDynamicShell(skill: SkillRecord): boolean {
	const base = realpathOrResolve(skill.baseDir);
	const trustedRoots = [realpathOrResolve(homePath("~/.pi/agent/skills")), realpathOrResolve(homePath("~/.agents/skills"))];
	const trusted = trustedRoots.some((root) => base === root || base.startsWith(root + "/"));
	if (trusted) return true;
	return /^(1|true|yes)$/i.test(process.env.PI_TRUST_PROJECT_SKILL_SHELL ?? "");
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

async function executeDynamicShell(content: string, skill: SkillRecord, workspace: string): Promise<string> {
	const INLINE_MARK = "!" + String.fromCharCode(96);
	const BLOCK_MARK = String.fromCharCode(96, 96, 96) + "!";
	if (!content.includes(INLINE_MARK) && !content.includes(BLOCK_MARK)) return content;
	if (!isTrustedForDynamicShell(skill)) {
		return content.replace(DYNAMIC_BLOCK_PATTERN, "[dynamic shell skipped: untrusted skill root]").replace(DYNAMIC_INLINE_PATTERN, "$1[dynamic shell skipped: untrusted skill root]");
	}

	let transformed = content.replace(/\$\{PI_SKILL_DIR\}/g, skill.baseDir).replace(/\$\{PI_WORKSPACE\}/g, workspace);
	const replacements: Array<{ match: string; replacement: string }> = [];

	for (const match of transformed.matchAll(DYNAMIC_BLOCK_PATTERN)) {
		const command = match[1]?.trim();
		if (!command) continue;
		replacements.push({ match: match[0], replacement: await runDynamicCommand(command, skill, workspace) });
	}
	for (const match of transformed.matchAll(DYNAMIC_INLINE_PATTERN)) {
		const command = match[2]?.trim();
		if (!command) continue;
		replacements.push({ match: match[0], replacement: (match[1] ?? "") + (await runDynamicCommand(command, skill, workspace)) });
	}

	for (const { match, replacement } of replacements) {
		transformed = transformed.replace(match, () => replacement);
	}
	return transformed;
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
	/** Index into the original content blocks of the block to decorate. */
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
	 * The reference index for a first load that only content attribution found
	 * (skill-first-read.ts `attributedLoad`): a tool whose input, and the
	 * inputs of the calls its codemode script made, name no SKILL.md path, or
	 * whose output is escaped text. Empty with the restore switch, which keeps
	 * injection to the loads that delivery attributes, and when the plan's own
	 * direct skill is that skill, since the plan carries its index.
	 */
	function attributedReferenceIndex(attributedLoad: SkillRecord | undefined, plan: SkillDeliveryPlan | undefined): string {
		if (!attributedLoad || references.injectBodies()) return "";
		const direct = plan?.directSkill;
		if (direct && realpathOrResolve(direct.filePath) === realpathOrResolve(attributedLoad.filePath)) return "";
		const doc = skillDocument(attributedLoad.filePath);
		return doc ? referenceIndex(attributedLoad.name, doc.raw) : "";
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
			if (!candidatePaths.some((path) => matchesGlobs(path, candidate.globs!))) continue;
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
		// content; apply shifts them by the number of prepended blocks.
		const doc = skill && skillBodyComplete ? skillDocument(skill.filePath) : undefined;
		const skillBody = doc?.body ?? "";
		const bodyBlockIndex = skillBody
			? event.content.findIndex(
					(block) =>
						block.type === "text" && typeof block.text === "string" && resultConfirmsFullSkillBody(block.text, skillBody),
				)
			: -1;
		const decorateIndex = bodyBlockIndex >= 0 ? bodyBlockIndex : event.content.findIndex((block) => block.type === "text");
		let modelOverride: { model?: string; thinking?: string } | undefined;
		const appends: DeliveryRef[] = [];
		let directReferenceIndex = "";
		if (skill && decorateIndex >= 0) {
			const decorated = event.content[decorateIndex];
			if (bodyBlockIndex >= 0) {
				modelOverride = doc && (doc.model || doc.thinking) ? { model: doc.model, thinking: doc.thinking } : undefined;
			} else {
				// Partial reads keep the previous behavior: read the decorated
				// block's own frontmatter, never the whole file.
				const text = typeof decorated?.text === "string" ? decorated.text : "";
				try {
					const fm = parseFrontmatter<Record<string, unknown>>(text).frontmatter;
					const model = typeof fm.model === "string" ? fm.model.trim() : undefined;
					const thinking = typeof fm.thinking === "string" ? fm.thinking.trim() : undefined;
					modelOverride = model || thinking ? { model, thinking } : undefined;
				} catch {
					modelOverride = undefined;
				}
			}
			// Collect references from every original text block, not just the
			// decorated one: wrapped tools can split a body across blocks.
			const resultText = contentText(event.content);
			if (injectReferences) appends.push(...collectSkillReferences(skill.name, resultText, refDeps(ctx.cwd)));
			else directReferenceIndex = referenceIndex(skill.name, resultText);
		}

		return {
			directSkill: skill,
			directBodyComplete: skillBodyComplete,
			directDoc: doc,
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
					// Only process blocks from the original result, not injected skill blocks.
					if (!skill || !event.content.includes(block)) return block;
					let text = block.text;
					if (index === decorateIndex) {
						text = insertSkillContext(text, skill, ctx.cwd, plan.directDoc?.body);
					}
					text = await executeDynamicShell(text, skill, ctx.cwd);
					if (text !== block.text) changed = true;
					return { ...block, text };
				}),
			);

			if (claimedAppends.length > 0) {
				for (const ref of claimedAppends) {
					content.push({
						type: "text",
						text: '<skill name="' + ref.skill.name + '" location="' + ref.skill.filePath + '">\n' + ref.decoratedBody + '\n</skill>',
					});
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

	return { refDeps, referenceIndex, attributedReferenceIndex, buildDeliveryPlan, applyDeliveryPlan, skillLoadedBy };
}
