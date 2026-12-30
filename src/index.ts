import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { getAgentDir, SkillInvocationMessageComponent } from "@earendil-works/pi-coding-agent";
import { Container, Spacer } from "@earendil-works/pi-tui";
import { isAbsolute } from "node:path";
import { registerAgentSkillsPayloadReassertion, registerAgentSkillsPrompt } from "./agent-skills-prompt";
import { commandBaseLookup, isRewritableToken, plainWordSpans } from "./command-bases";
import { registerPiDocsRequestStrip } from "./pi-docs";
import { readReferenceSettings, referenceInjectionEnabled, settingsFilePath, type ReferenceSettings, type SettingsProblem } from "./reference-settings";
import { createSkillCatalog, cwdPathExists, realpathOrResolve, skillDocument, substitutePiPathVars, type SkillRecord } from "./skill-catalog";
import { createSkillResidency } from "./skill-residency";
import {
	catalogSkillOverrides,
	createSkillDelivery,
	insertSkillContext,
	withReferenceIndex,
	type DeliveryEvent,
	type ReferencePolicy,
	type RelatedCall,
} from "./skill-delivery";
import { createSkillFirstRead } from "./skill-first-read";
import { collectSkillReferences, hasResolvableReference, neutralizeDynamicPlaceholders, type RefDeps } from "./skill-refs";
import { setupSkillAutocomplete } from "./skill-autocomplete";
import { registerSkillApi, type SkillDeliveryOutcome } from "./skill-events";

export { cliSkillPaths, cliSkillsOnly, resultConfirmsSkillBody } from "./skill-catalog";

// Pi's ModelThinkingLevel values (pi-ai MODEL_THINKING_LEVELS). Pi clamps a
// level the current model lacks to the nearest one it supports.
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

// ---------------------------------------------------------------------------
// Multi-skill invocation
// ---------------------------------------------------------------------------
// pi core only expands a *single* leading `/skill:<name>` per message
// (`AgentSession._expandSkillCommand`). For messages that mention multiple
// resolvable skills, the extension handles the whole prompt: it appends visible
// `[skill]` custom messages first, then sends the cleaned user prompt. That
// keeps TUI ordering and LLM context ordering aligned without touching pi core.

export type InlineSkillRef = {
	name: string;
	filePath: string;
	baseDir: string;
};

export type InlineSkillDisplay = InlineSkillRef & {
	content: string;
	block: string;
};

type InlineSkillBatchDetails = {
	skills: InlineSkillDisplay[];
};

const INLINE_SKILL_TOKEN = /\/skill:([A-Za-z0-9._-]+)/g;

function formatInlineSkillDisplay(skill: InlineSkillRef, inner: string): InlineSkillDisplay {
	const content = `References are relative to ${skill.baseDir}.\n\n${inner}`;
	return {
		...skill,
		content,
		block: `<skill name="${skill.name}" location="${skill.filePath}">\n${content}\n</skill>`,
	};
}

function renderInlineSkillDisplay(skill: SkillRow, expanded: boolean): SkillInvocationMessageComponent {
	const component = new SkillInvocationMessageComponent({
		name: skill.name,
		location: skill.filePath,
		content: skill.content,
		// The component renders the skill block only; pi renders the user message
		// separately, so the block carries no user message of its own.
		userMessage: undefined,
	});
	component.setExpanded(expanded);
	return component;
}

function renderInlineSkillBatch(message: { details?: unknown }, options: { expanded: boolean }) {
	const details = message.details as InlineSkillBatchDetails | undefined;
	return renderSkillRows(details?.skills, options.expanded);
}

/** One [skill] row per skill, like Pi's own row for a leading skill block. */
function renderSkillRows(skills: SkillRow[] | undefined, expanded: boolean) {
	if (!skills?.length) return undefined;
	if (skills.length === 1) return renderInlineSkillDisplay(skills[0], expanded);

	const container = new Container();
	skills.forEach((skill, index) => {
		if (index > 0) container.addChild(new Spacer(1));
		container.addChild(renderInlineSkillDisplay(skill, expanded));
	});
	return container;
}

/** What a [skill] row shows. */
type SkillRow = Pick<InlineSkillDisplay, "name" | "filePath" | "content">;

// ---------------------------------------------------------------------------
// Split prompts: several skills in a prompt sent while the agent runs
// ---------------------------------------------------------------------------
// Such a prompt carries every skill block in its own text, so the skills and
// the prompt stay one queued message (planInlineSkillDelivery). Pi's TUI shows
// only the first leading block as a [skill] row and the rest as raw text. A
// split prompt therefore starts with one newline: Pi then draws no row itself.
// When Pi delivers the prompt, the extension stores one display-only entry
// with a row per block, and the message shows only the prompt text. The model
// gets the same text as an unsplit prompt, after that newline.

const SPLIT_PROMPT_PREFIX = "\n";
/** The display-only entry that holds a split prompt's rows. Entries never reach the model. */
const SKILL_ROWS_ENTRY = "skill-rows";
const LEADING_SKILL_BLOCK = /^<skill name="([^"]+)" location="([^"]+)">\n([\s\S]*?)\n<\/skill>(?:\n\n|$)/;

/**
 * The skill blocks and the prompt text of a split prompt: a text that starts
 * with the prefix followed by two or more blocks. Undefined for any other text.
 */
export function parseSplitPrompt(text: string): { skills: SkillRow[]; prompt: string } | undefined {
	if (!text.startsWith(SPLIT_PROMPT_PREFIX + "<skill name=")) return undefined;
	let rest = text.slice(SPLIT_PROMPT_PREFIX.length);
	const skills: SkillRow[] = [];
	for (let match = rest.match(LEADING_SKILL_BLOCK); match; match = rest.match(LEADING_SKILL_BLOCK)) {
		skills.push({ name: match[1]!, filePath: match[2]!, content: match[3]! });
		rest = rest.slice(match[0].length);
	}
	return skills.length > 1 ? { skills, prompt: rest } : undefined;
}

/**
 * True when the split text parses back to exactly these skills, in order, and
 * this prompt. A skill body can hold its own "</skill>" line (for example in
 * an example block), which would end a block early.
 */
function splitsLosslessly(text: string, skills: InlineSkillDisplay[], prompt: string): boolean {
	const parsed = parseSplitPrompt(text);
	return (
		parsed !== undefined &&
		parsed.prompt === prompt &&
		parsed.skills.length === skills.length &&
		parsed.skills.every((row, index) => row.name === skills[index]!.name && row.filePath === skills[index]!.filePath && row.content === skills[index]!.content)
	);
}

/** What a user message shows: a split prompt shows only its prompt text, since its rows are an entry. */
export function splitPromptDisplay(markdown: string): string {
	return parseSplitPrompt(markdown)?.prompt ?? markdown;
}

function inlineSkillMessage(skills: InlineSkillDisplay[]): {
	customType: "skill";
	content: string;
	display: true;
	details: InlineSkillBatchDetails;
} {
	return {
		customType: "skill",
		content: inlineSkillsIntoText("", skills),
		display: true,
		details: { skills },
	};
}

/**
 * Combine extracted skill blocks with the cleaned user text into a single string.
 * Used for steer/followUp delivery: the steering queue defaults to
 * "one-at-a-time", so separate skill messages would each drain in their own turn
 * and the skill body would be invoked before the user's text ever arrives. Keeping
 * them in one queued entry makes the skill and the instruction travel together.
 */
export function inlineSkillsIntoText(text: string, skills: InlineSkillDisplay[]): string {
	const blocks = skills.map((skill) => skill.block).join("\n\n");
	if (!blocks) return text;
	return text ? `${blocks}\n\n${text}` : blocks;
}

/**
 * Decide how extracted skills are delivered alongside the cleaned user text.
 *
 * Idle: skills ride as separate custom messages (rendered as collapsible
 * `[skill]` rows) that land in the same turn as the user prompt.
 *
 * Streaming: steer/followUp queues drain one entry at a time by default, so a
 * separate skill message would be delivered alone in its own turn and invoked
 * before the user's queued text arrives. Inline the blocks into the single
 * transformed text instead (no `[skill]` row, but skill + instruction stay
 * together). This is the seam the streaming regression turns on.
 * With two or more blocks this concatenated shape is what it costs: core's
 * parser renders only the first block as a skill row, the rest as user text.
 * Accepted because splitting the message would reintroduce the regression.
 *
 * Exception: if the cleaned prompt still starts with a slash-command (e.g. a
 * leading prompt-template `/tmpl ...`), it must stay at position 0 so pi core's
 * prompt-template expansion (which requires `text.startsWith("/")` and replaces
 * the whole message) still fires. Prepending skill XML would bury it. In that
 * rare template+skill combo we fall back to separate skill messages: the
 * template keeps expanding, and the skills may split across one-at-a-time drains
 * as they did before this fix.
 *
 * An empty prompt (a bare leading `/skill:name` invocation whose declaration was
 * stripped) sends the earlier skills as `[skill]` rows and carries the last
 * block as the user text itself: the message is never empty, and core's
 * `parseSkillBlock` only parses one leading `<skill>` block per user message,
 * so a single concatenated multi-block message would render the rest as raw
 * XML user text.
 */
export function planInlineSkillDelivery(
	result: { text: string; skills: InlineSkillDisplay[] },
	streaming: boolean,
): { text: string; messages: InlineSkillDisplay[] } {
	if (!result.text.startsWith("/") && streaming) {
		return { text: inlineSkillsIntoText(result.text, result.skills), messages: [] };
	}
	if (!result.text.trim() && result.skills.length > 0) {
		const [last] = result.skills.slice(-1);
		return { text: last.block, messages: result.skills.slice(0, -1) };
	}
	return { text: result.text, messages: result.skills };
}

/**
 * Return whether a prompt uses pi core's single-leading-skill grammar.
 *
 * @param text - The original user prompt.
 * @param skills - The resolvable skills extracted from the prompt.
 * @returns `true` only for core's exact single-leading-skill grammar.
 */
export function isOrdinarySingleLeadingSkillCommand(text: string, skills: InlineSkillDisplay[]): boolean {
	if (skills.length !== 1) return false;
	const token = `/skill:${skills[0].name}`;
	// Mirror core's `_expandSkillCommand` grammar exactly: it only expands text
	// that literally starts with the token and ends there or continues with a
	// space. Leading whitespace or any other prefix makes core pass the message
	// through verbatim, so the extension must own those itself instead of
	// deferring and letting the declaration reach the model.
	return text === token || (text.startsWith(token) && text[token.length] === " ");
}

/**
 * Collect backticked skill references for a batch of inline skill displays.
 * Referenced skills are appended as their own displays, so they render as
 * separate `[skill]` rows and travel with the same delivery plan as parents.
 * Parent bodies are never rewritten; injection is purely additive.
 *
 * `injected` records every skill whose body enters context this session so the
 * same reference is never injected twice (cleared when compaction may have
 * summarized the earlier bodies away).
 */
export function commitRefExpansion(batch: InlineSkillDisplay[], deps: RefDeps, injected: Set<string>): InlineSkillDisplay[] {
	const out = [...batch];
	for (const display of batch) {
		const refs = collectSkillReferences(display.name, display.content, {
			...deps,
			// Also skip skills already staged in this batch (e.g. a parent referencing
			// another parent) so they are not duplicated as reference rows.
			alreadyInjected: (name) => injected.has(name) || out.some((staged) => staged.name === name),
		});
		injected.add(display.name);
		for (const ref of refs) {
			out.push(formatInlineSkillDisplay(ref.skill, ref.decoratedBody));
			injected.add(ref.skill.name);
		}
	}
	return out;
}

type InlineSkillMatch = {
	match: RegExpMatchArray;
	start: number;
};

type InlineSkillReplacement = {
	start: number;
	end: number;
	name: string;
};

type ResolvedInlineSkillMatch = {
	display: InlineSkillDisplay;
	replacement: InlineSkillReplacement;
};

/**
 * The spans of fenced code blocks (``` or ~~~ fences; an unclosed fence runs
 * to the end) and of inline code spans (a run of backticks up to the next run
 * of the same length). A `/skill:` token inside them is literal text.
 */
function codeSpans(text: string): Array<[number, number]> {
	const fences = fencedBlockSpans(text);
	return [...fences, ...inlineCodeSpans(text, fences)];
}

type OpenFence = { char: string; length: number; start: number };

/** A closing fence repeats the opening character at least as often and holds nothing else. */
function closesFence(line: string, marker: string | undefined, open: OpenFence): boolean {
	return marker !== undefined && marker[0] === open.char && marker.length >= open.length && line.trim() === marker;
}

/** The spans of fenced code blocks; an unclosed fence runs to the end. */
function fencedBlockSpans(text: string): Array<[number, number]> {
	const fences: Array<[number, number]> = [];
	let open: OpenFence | undefined;
	let offset = 0;
	for (const line of text.split("\n")) {
		const end = offset + line.length;
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
		if (!open) {
			if (marker) open = { char: marker[0]!, length: marker.length, start: offset };
		} else if (closesFence(line, marker, open)) {
			fences.push([open.start, end]);
			open = undefined;
		}
		offset = end + 1;
	}
	if (open) fences.push([open.start, text.length]);
	return fences;
}

/** The inline code spans outside the fences: a run of backticks up to the next run of the same length. */
function inlineCodeSpans(text: string, fences: Array<[number, number]>): Array<[number, number]> {
	const spans: Array<[number, number]> = [];
	const runs = [...text.matchAll(/`+/g)].filter((run) => !fences.some(([start, end]) => run.index! >= start && run.index! < end));
	// Each run's index among the runs of its length; cursors only move forward, so this stays linear.
	const byLength = new Map<number, number[]>();
	runs.forEach((run, j) => {
		const same = byLength.get(run[0].length);
		if (same) same.push(j);
		else byLength.set(run[0].length, [j]);
	});
	const cursors = new Map<number, number>();
	for (let i = 0; i < runs.length; i++) {
		const length = runs[i]![0].length;
		const same = byLength.get(length)!;
		let cursor = cursors.get(length) ?? 0;
		while (cursor < same.length && same[cursor]! <= i) cursor++;
		cursors.set(length, cursor);
		if (cursor >= same.length) continue; // a lone backtick run is text
		const close = same[cursor]!;
		spans.push([runs[i]!.index!, runs[close]!.index! + length]);
		i = close;
	}
	return spans;
}

function findInlineSkillMatches(text: string): InlineSkillMatch[] {
	const code = codeSpans(text);
	return [...text.matchAll(INLINE_SKILL_TOKEN)]
		.map((match) => ({ match, start: match.index ?? 0 }))
		.filter(({ start }) => start === 0 || /\s/.test(text[start - 1] ?? ""))
		.filter(({ start }) => !code.some(([from, to]) => start >= from && start < to));
}

/**
 * The skill a token names, and the name's length in the token: the whole name,
 * or else the name without trailing `.`, `-` and `_` characters, which then
 * stay in the text (`Use /skill:alpha.` ends a sentence).
 */
function resolveTokenName(name: string, resolve: (name: string) => InlineSkillRef | undefined): { skill: InlineSkillRef; length: number } | undefined {
	const whole = resolve(name);
	if (whole) return { skill: whole, length: name.length };
	const trimmed = name.replace(/[._-]+$/, "");
	const skill = trimmed && trimmed !== name ? resolve(trimmed) : undefined;
	return skill ? { skill, length: trimmed.length } : undefined;
}

/**
 * Strip the skill tokens that open the message: with only whitespace before and
 * between them they declare skills, as pi core's leading `/skill:name` does, and
 * are no words of the sentence. Every other token keeps its bare name. A token
 * whose removal would put a non-skill `/` first keeps its name, so the text
 * cannot turn into a slash command or template. `runStart` is where the run
 * begins: after a leading token that pi core expands itself.
 */
function hideOpeningSkillTokens(text: string, replacements: InlineSkillReplacement[], runStart: number): InlineSkillReplacement[] {
	let cursor = runStart;
	let opening = true;
	return replacements.map((replacement) => {
		opening = opening && text.slice(cursor, replacement.start).trim() === "";
		cursor = replacement.end;
		const after = text.slice(replacement.end);
		const rest = after.trimStart();
		const exposesSlash = rest.startsWith("/") && !rest.startsWith("/skill:");
		// A stripped token takes the whitespace after it along, so no gap is left where it stood.
		return opening && !exposesSlash ? { ...replacement, end: replacement.end + after.length - rest.length, name: "" } : replacement;
	});
}

/** Where the opening run of skill tokens begins: after a leading token left for pi core. */
function openingRunStart(matches: InlineSkillMatch[], resolve: (name: string) => InlineSkillRef | undefined, includeLeading: boolean | undefined): number {
	const [first] = matches;
	if (includeLeading || first?.start !== 0) return 0;
	const named = resolveTokenName(first.match[1]!, resolve);
	return named ? "/skill:".length + named.length : 0;
}

function resolveInlineSkillMatch(
	candidate: InlineSkillMatch,
	resolve: (name: string) => InlineSkillRef | undefined,
	readBody: (skill: InlineSkillRef) => string,
	decorate: ((body: string, skill: InlineSkillRef) => string) | undefined,
	includeLeading: boolean | undefined,
): ResolvedInlineSkillMatch | undefined {
	const { match, start } = candidate;
	if (start === 0 && !includeLeading) return undefined; // leading skill -> pi core expands ordinary single-skill prompts
	const named = resolveTokenName(match[1]!, resolve);
	if (!named) return undefined; // unknown skill: leave token verbatim
	const { skill } = named;

	let body: string;
	try {
		body = readBody(skill);
	} catch {
		return undefined; // unreadable SKILL.md: leave token verbatim
	}

	const inner = decorate ? decorate(body, skill) : body;
	return {
		display: formatInlineSkillDisplay(skill, inner),
		replacement: { start, end: start + "/skill:".length + named.length, name: skill.name },
	};
}

function replaceInlineSkillTokens(text: string, replacements: InlineSkillReplacement[]): string {
	replacements.sort((a, b) => a.start - b.start);
	let out = "";
	let cursor = 0;
	for (const { start, end, name } of replacements) {
		out += text.slice(cursor, start) + name;
		cursor = end;
	}
	return out + text.slice(cursor);
}

/**
 * Replace resolvable `/skill:<name>` tokens in user text and return the
 * referenced skills as separate skill-display records. The tokens that open the
 * message are stripped entirely, as pi core's own `/skill:name args` expansion
 * strips one (the skill rides in its own block, never in the sent text); every other token
 * becomes the bare skill `name`, keeping the user's sentence readable (no gap)
 * while the skill body is rendered as its own `[skill]` row above the prompt.
 * Removing the `/skill:` sigil also stops pi core from double-expanding a
 * leading token, since the text no longer starts with it.
 *
 * By default the leading token is skipped so pi core can keep handling ordinary
 * single-skill commands. Pass `includeLeading: true` when the extension owns the
 * whole multi-skill prompt. Unknown or unreadable skills are left verbatim so
 * core/pi can report them.
 *
 * `decorate`, if provided, wraps the skill body (e.g. with `<skill_context>`);
 * it receives the body and must return the inner content of the `<skill>` block.
 */
export function extractInlineSkillDisplays(
	text: string,
	resolve: (name: string) => InlineSkillRef | undefined,
	readBody: (skill: InlineSkillRef) => string,
	decorate?: (body: string, skill: InlineSkillRef) => string,
	options?: { includeLeading?: boolean },
): { text: string; skills: InlineSkillDisplay[] } | undefined {
	if (!text.includes("/skill:")) return undefined;

	const matches = findInlineSkillMatches(text);
	if (matches.length === 0) return undefined;

	const resolved = matches.flatMap((candidate) => {
		const result = resolveInlineSkillMatch(candidate, resolve, readBody, decorate, options?.includeLeading);
		return result ? [result] : [];
	});
	if (resolved.length === 0) return undefined;

	const replacements = hideOpeningSkillTokens(
		text,
		resolved.map(({ replacement }) => replacement),
		openingRunStart(matches, resolve, options?.includeLeading),
	);
	return {
		text: replaceInlineSkillTokens(text, replacements).trim(),
		skills: resolved.map(({ display }) => display),
	};
}

function shellQuote(path: string): string {
	return `'${path.replace(/'/g, `'"'"'`)}'`;
}

function maybeQuote(path: string, original: string): string {
	// If the original occurrence was already inside quotes, avoid adding nested quotes.
	return /\s/.test(path) && !/^["']/.test(original) ? shellQuote(path) : path;
}

function notifyWarning(ctx: ExtensionContext, message: string): void {
	if (ctx.hasUI) ctx.ui.notify(message, "warning");
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

const PI_SKILL_DIR_REF = /\$\{PI_SKILL_DIR\}|\$PI_SKILL_DIR\b/;
const PI_PATH_VAR_REF = /\$\{PI_WORKSPACE\}|\$PI_WORKSPACE\b|\$\{PI_SKILL_DIR\}|\$PI_SKILL_DIR\b/;

/** One skill-relative token of a command and its replacement. */
type CommandEdit = { end: number; text: string; path: string; dir: string };

/** The text with each edited token replaced, in text order. */
function applyCommandEdits(text: string, edits: Map<number, CommandEdit>): string {
	let rewritten = "";
	let cursor = 0;
	for (const start of [...edits.keys()].sort((a, b) => a - b)) {
		const edit = edits.get(start)!;
		rewritten += text.slice(cursor, start) + edit.text;
		cursor = edit.end;
	}
	return rewritten + text.slice(cursor);
}

export default function skillRelativePaths(pi: ExtensionAPI) {
	// Catalog, residency, and delivery instances. The catalog change hook
	// invalidates residency's reconciliation fast path; it is late-bound so
	// both instances can be created here.
	const catalog = createSkillCatalog({
		onCatalogChange: () => {
			residency.invalidate();
			firstRead.invalidate();
		},
	});
	const residency = createSkillResidency(catalog);
	// Reference settings: read from pi's agent directory at each session start.
	let referenceSettings: ReferenceSettings = { exclude: new Set(), problems: [] };
	let referenceSettingsPath = "";
	let excludedNamesChecked = false;
	const references: ReferencePolicy = {
		injectBodies: () => referenceInjectionEnabled(),
		expands: (name) => !referenceSettings.exclude.has(name),
	};
	const delivery = createSkillDelivery({ catalog, residency, references, applyOverrides: applySkillOverrides });
	const firstRead = createSkillFirstRead(catalog);
	let sessionInitialized = false;
	let apiContext: ExtensionContext | undefined;
	// API deliveries requested while Pi streams wait for turn_end, after the
	// turn's sibling tool results have persisted (see deliverRequestedSkills).
	let pendingApiSkills: InlineSkillDisplay[] = [];
	// Set by this extension's turn_end flush; cleared at the next agent_start or
	// turn_start. Pi emits every agent_end after a turn_end with no turn_start
	// between (agent-loop.js), so a running-agent request while this is set comes
	// from a later turn_end handler or from agent_end: too late for this turn.
	let turnFlushed = false;
	// The calls each running codemode script made, by the script's tool call id.
	// Their results reach only the script and stay exactly as the tools returned
	// them; completion and delivery act on the script's own result, which these
	// inputs help attribute (a path built at run time is named only here).
	let nestedCalls = new Map<string, RelatedCall[]>();

	function rememberNestedCall(parentToolCallId: string, toolName: string, input: Record<string, unknown>): void {
		const calls = nestedCalls.get(parentToolCallId);
		const call = { toolName, input: { ...input } };
		if (calls) calls.push(call);
		else nestedCalls.set(parentToolCallId, [call]);
	}

	function takeNestedCalls(toolCallId: string): RelatedCall[] {
		const calls = nestedCalls.get(toolCallId) ?? [];
		nestedCalls.delete(toolCallId);
		return calls;
	}

	/**
	 * Sync the catalog (a no-op when nothing changed), then fold in loads of
	 * skills it just gained. Runs at the run start and at every tool call and
	 * result, before that tool runs. Pending first reads survive. Tool events
	 * (`toolEvent`) take membership from pi but reuse the skill files' last
	 * frontmatter check within one turn (see FILE_CHECK_REUSE_MS).
	 */
	function refreshFirstReadIfStale(ctx: ExtensionContext, toolEvent = false): void {
		if (toolEvent) catalog.syncFromPiCached();
		else catalog.syncFromPi();
		firstRead.refreshIfStale(ctx);
	}

	/**
	 * Public API delivery. Idle: Pi appends the message at once and starts no
	 * turn. Streaming: the batch waits for turn_end, so a parallel sibling tool
	 * that returns the same SKILL.md cannot add a second body behind a queued one.
	 * Unsupported timing (no session, or after this turn's flush) gets `unknown`.
	 */
	function deliverRequestedSkills(names: string[]): SkillDeliveryOutcome[] {
		const ctx = apiContext;
		if (!ctx || (turnFlushed && !ctx.isIdle())) return names.map((name) => ({ name, status: "unknown" }));
		catalog.syncFromPi();
		residency.reconcile(ctx);
		const staged = residency.stagedNames;
		const direct: InlineSkillDisplay[] = [];
		const injectReferences = references.injectBodies();
		const outcomes = names.map((name) => stageRequestedSkill(name, { staged, direct, injectReferences, cwd: ctx.cwd }));
		if (direct.length === 0) return outcomes;
		const batch = injectReferences ? commitRefExpansion(direct, delivery.refDeps(ctx.cwd), staged) : direct;
		for (const skill of batch) residency.reserveQueued(skill.name);
		if (ctx.isIdle()) {
			pi.sendMessage(inlineSkillMessage(batch));
			// Idle, Pi appends the entry before sendMessage returns. Reconcile now so the
			// stored body releases the queued reservation before any tree navigation.
			residency.reconcile(ctx);
		} else pendingApiSkills.push(...batch);
		return outcomes;
	}

	/** One requested skill's outcome. A skill not yet in context is staged and its display joins `direct`. */
	function stageRequestedSkill(
		name: string,
		request: { staged: Set<string>; direct: InlineSkillDisplay[]; injectReferences: boolean; cwd: string },
	): SkillDeliveryOutcome {
		const skill = catalog.skills.get(name);
		const doc = skill && skillDocument(skill.filePath);
		if (!skill || !doc) return { name, status: "unknown" };
		if (request.staged.has(name)) return { name, status: "already-resident" };
		request.staged.add(name);
		// Same decoration as an inline /skill: invocation: passive placeholders,
		// <skill_context>, and the reference index unless the restore switch is set.
		const body = neutralizeDynamicPlaceholders(doc.body);
		const referenceIndex = request.injectReferences ? "" : delivery.referenceIndex(skill.name, body);
		request.direct.push(formatInlineSkillDisplay(skill, withReferenceIndex(insertSkillContext(body, skill, request.cwd), referenceIndex)));
		return { name, status: "delivered" };
	}

	/** Send streaming API deliveries that no persisted result has supplied meanwhile. */
	function flushPendingApiSkills(): void {
		turnFlushed = true;
		const skills = pendingApiSkills.filter((skill) => residency.isQueued(skill.name));
		pendingApiSkills = [];
		if (skills.length > 0) pi.sendMessage(inlineSkillMessage(skills), { triggerTurn: false });
	}

	/** Settings problems show in the UI (interactive and RPC clients), or on stderr without one, as in print mode. */
	function reportSettingsProblem(ctx: ExtensionContext, problem: SettingsProblem): void {
		const message = "pi-better-skills: " + problem.message;
		if (ctx.hasUI) ctx.ui.notify(message, problem.level);
		else console.error(message);
	}

	function loadReferenceSettings(ctx: ExtensionContext): void {
		referenceSettingsPath = settingsFilePath(getAgentDir());
		referenceSettings = readReferenceSettings(referenceSettingsPath);
		excludedNamesChecked = false;
		for (const problem of referenceSettings.problems) reportSettingsProblem(ctx, problem);
	}

	/**
	 * Once per session, at the first run: extension skills join pi's loaded set
	 * only after session_start, so an earlier check would flag them.
	 */
	function warnUnknownExcludedSkills(ctx: ExtensionContext): void {
		if (excludedNamesChecked) return;
		excludedNamesChecked = true;
		const unknown = [...referenceSettings.exclude].filter((name) => !catalog.skills.has(name));
		if (unknown.length === 0) return;
		reportSettingsProblem(ctx, {
			level: "warning",
			message: referenceSettingsPath + ': "references.exclude" names skills that are not loaded: ' + unknown.join(", "),
		});
	}

	registerSkillApi(
		pi,
		() => {
			catalog.syncFromPi();
			return catalog.skillList;
		},
		deliverRequestedSkills,
	);

	// ---------------------------------------------------------------------------
	// Model/thinking override state
	// ---------------------------------------------------------------------------
	// Tracks temporary model/thinking switches from SKILL.md frontmatter, each
	// field on its own: the value before this extension's first change in the
	// run, and the value it set last. agent_end restores a field only when this
	// extension changed it and it still holds that value, so a choice the user
	// made during the run stays. Overrides and the restore run one at a time in
	// call order (overrideChain): parallel tool results cannot capture a
	// temporary model as the original, and agent_end waits for them.

	type ModelRef = { provider: string; id: string };
	let modelChange: { original: ModelRef | undefined; applied: ModelRef } | undefined;
	let thinkingChange: { original: string; applied: string } | undefined;
	let overrideChain: Promise<void> = Promise.resolve();

	function serializeOverrides(step: () => Promise<void>): Promise<void> {
		const next = overrideChain.then(step);
		overrideChain = next.catch(() => {});
		return next;
	}

	const modelRef = (model: { provider: string; id: string } | undefined): ModelRef | undefined =>
		model ? { provider: model.provider as string, id: model.id } : undefined;
	const sameModel = (left: ModelRef | undefined, right: ModelRef | undefined) =>
		left !== undefined && right !== undefined && left.provider === right.provider && left.id === right.id;

	/**
	 * Record a thinking level this extension caused: set directly, or moved by its model switch.
	 * The extension owns the level only while it equals the value it last caused (`before` is
	 * the level just before this step). A level that differs is the user's: a later model switch
	 * that leaves it alone does not claim it, and one that moves it restores the user's level.
	 */
	function noteThinking(before: string, setDirectly: boolean): void {
		const now = pi.getThinkingLevel();
		const owned = thinkingChange !== undefined && thinkingChange.applied === before;
		if (!setDirectly && now === before) {
			if (!owned) thinkingChange = undefined;
			return;
		}
		thinkingChange = { original: owned ? thinkingChange!.original : before, applied: now };
	}

	/** The model switched to, or undefined when the switch was skipped or failed. */
	async function applyModelOverride(modelStr: string, ctx: ExtensionContext): Promise<ModelRef | undefined> {
		if (!modelStr.includes("/")) return undefined;
		const model = overrideTarget(modelStr, ctx);
		if (!model) return undefined;

		let switched: boolean;
		try {
			switched = await pi.setModel(model as any);
		} catch (error) {
			// Pi's setModel throws when the provider's auth check fails: skipped like missing auth.
			notifyWarning(ctx, `Skill wants model ${modelStr} but the switch failed: ${errorMessage(error)}`);
			return undefined;
		}
		return switched ? modelRef(model) : undefined;
	}

	/** The model a skill names, or undefined after a warning when it is unknown, lacks auth, or cannot hold the context. */
	function overrideTarget(modelStr: string, ctx: ExtensionContext) {
		const slashIndex = modelStr.indexOf("/");
		const provider = modelStr.slice(0, slashIndex);
		const modelId = modelStr.slice(slashIndex + 1);
		const model = ctx.modelRegistry.find(provider, modelId);

		if (!model) {
			notifyWarning(ctx, `Skill references unknown model: ${modelStr}`);
			return undefined;
		}

		if (!ctx.modelRegistry.hasConfiguredAuth(model)) {
			notifyWarning(ctx, `Skill wants model ${modelStr} but auth is not configured`);
			return undefined;
		}

		// Context window safety: skip if current usage exceeds the target model's window
		const currentModel = ctx.model;
		const usage = ctx.getContextUsage();
		if (currentModel && usage?.tokens != null && usage.tokens > model.contextWindow) {
			notifyWarning(ctx, `Skill wants model ${modelStr} but context (${usage.tokens} tokens) exceeds its window (${model.contextWindow}). Skipping.`);
			return undefined;
		}
		return model;
	}

	/**
	 * Apply one skill's model and thinking level, after every earlier override
	 * or restore finished. Only skills pi loaded get here (catalogSkillOverrides).
	 */
	function applySkillOverrides(fields: { model?: string; thinking?: string }, ctx: ExtensionContext): Promise<void> {
		const modelStr = fields.model;
		const thinkingStr = fields.thinking;
		if (!modelStr && !thinkingStr) return Promise.resolve();
		return serializeOverrides(async () => {
			if (modelStr) {
				const before = modelRef(ctx.model);
				const thinkingBefore = pi.getThinkingLevel();
				const applied = await applyModelOverride(modelStr, ctx);
				if (applied) {
					modelChange = { original: modelChange ? modelChange.original : before, applied };
					// Pi applies the new model's default thinking level on a switch.
					noteThinking(thinkingBefore, false);
				}
			}

			if (thinkingStr) {
				if (VALID_THINKING.has(thinkingStr)) {
					const before = pi.getThinkingLevel();
					pi.setThinkingLevel(thinkingStr as any);
					noteThinking(before, true);
				} else notifyWarning(ctx, `Skill references invalid thinking level: ${thinkingStr}`);
			}
		});
	}

	// Skills a /skill: prompt invokes apply their overrides when the prompt
	// that carries them starts its run: an idle prompt at its run's
	// before_agent_start, a queued prompt when Pi delivers it (message_start),
	// matched by the text Pi delivers. Referenced skills are not invoked.
	type PromptInvocation = { skills: SkillRecord[]; active: SkillRecord | undefined };
	let idleInvocation: PromptInvocation | undefined;
	let queuedInvocations: Array<PromptInvocation & { role: "user" | "custom"; text: string }> = [];

	/** Apply invoked skills' overrides in prompt order, as sequential reads stack. */
	async function applyInvokedOverrides(skills: readonly SkillRecord[], ctx: ExtensionContext): Promise<void> {
		for (const skill of skills) {
			const fields = catalogSkillOverrides(catalog, skill);
			if (fields) await applySkillOverrides(fields, ctx);
		}
	}

	/** The run's single restore point (agent_end): only fields this extension changed and nobody changed since. */
	function restoreOriginalState(ctx: ExtensionContext): Promise<void> {
		return serializeOverrides(async () => {
			const model = modelChange;
			const thinking = thinkingChange;
			modelChange = undefined;
			thinkingChange = undefined;
			if (!model && !thinking) return;
			const thinkingNow = pi.getThinkingLevel();
			if (model?.original && sameModel(modelRef(ctx.model), model.applied)) await restoreModel(model.original, ctx);
			if (thinking && thinkingNow === thinking.applied) pi.setThinkingLevel(thinking.original as any);
			// A model restore applies that model's default level; keep the level the user chose.
			else if (pi.getThinkingLevel() !== thinkingNow) pi.setThinkingLevel(thinkingNow as any);
		});
	}

	/** Switch back to the model the run started with, when the registry still has it. */
	async function restoreModel(original: ModelRef, ctx: ExtensionContext): Promise<void> {
		const model = ctx.modelRegistry.find(original.provider, original.id);
		if (!model) return;
		try {
			await pi.setModel(model as any);
		} catch (error) {
			notifyWarning(ctx, `Could not restore model ${original.provider}/${original.id}: ${errorMessage(error)}`);
		}
	}

	/** A command under rewrite: its text, where each token runs, and the edits so far by token start offset. */
	type CommandRewrite = {
		text: string;
		baseAt: (offset: number) => string | undefined;
		tokenAllowed: (start: number, end: number) => boolean;
		edits: Map<number, CommandEdit>;
	};

	/**
	 * The command with skill-relative tokens resolved, and the first token that
	 * is missing in the directory where it would run.
	 */
	function rewriteCommand(command: string, cwd: string): { command: string; missing?: { path: string; dir: string } } {
		const substituted = substitutePiPathVars(command, cwd, residency.activeSkill);
		// Quoted or partly quoted shell words, command substitutions inside double
		// quotes, comments, and heredoc bodies are data, not path invocations:
		// only plain unquoted tokens in a read or execute position of a command
		// line the guard understands as a whole are rewritten (src/command-bases.ts).
		const spans = plainWordSpans(substituted);
		// Both passes read the same text; each edit replaces one token, by its start offset.
		const rewrite: CommandRewrite = {
			text: substituted,
			// A `cd <dir> && ...` prefix already resolves its relative tokens: judge
			// them against the directory the command itself enters, not the session
			// cwd, so correct commands are not blocked. Where that directory is
			// unknown, the token runs as written (src/command-bases.ts).
			baseAt: commandBaseLookup(substituted, cwd),
			tokenAllowed: (start, end) => isRewritableToken(substituted, spans, start, end),
			edits: new Map(),
		};
		resolveSiblingSkillTokens(rewrite);
		resolveActiveSkillTokens(rewrite);

		// A program run by path, or an interpreter's script, may write what the line names:
		// only a skill script that is itself rewritten is understood. Otherwise the line runs as written.
		if (spans.some((span) => span.script && rewrite.edits.get(span.start)?.end !== span.end)) return { command: substituted };

		// The Map keeps insertion order: the first edit is the first token recorded.
		const first = rewrite.edits.values().next().value;
		return { command: applyCommandEdits(substituted, rewrite.edits), missing: first && { path: first.path, dir: first.dir } };
	}

	/** The directory a token runs in, when the token may be rewritten and its path is missing there. */
	function missingTokenDir(rewrite: CommandRewrite, start: number, end: number, relPath: string): string | undefined {
		if (!rewrite.tokenAllowed(start, end)) return undefined;
		const base = rewrite.baseAt(start);
		if (base === undefined || cwdPathExists(base, relPath)) return undefined;
		return base;
	}

	// Fix sibling-skill references commonly used by composite skills, e.g.
	// ../exa/scripts/exa.sh from deep-research.
	function resolveSiblingSkillTokens(rewrite: CommandRewrite): void {
		for (const match of rewrite.text.matchAll(/(^|[\s"'(=;|&])\.\.\/([a-z0-9-]+)\/([^\s"'`;|&<>)]*)/g)) {
			const [token, prefix, skillName, rest] = match as unknown as [string, string, string, string];
			const start = match.index + prefix.length;
			const end = match.index + token.length;
			const originalRelPath = `../${skillName}/${rest}`;
			const dir = missingTokenDir(rewrite, start, end, originalRelPath);
			if (dir === undefined) continue;
			const skill = catalog.skills.get(skillName);
			if (!skill) continue;
			const candidate = catalog.resolveRelativeResource(rest, skill);
			if (candidate) rewrite.edits.set(start, { end, text: maybeQuote(candidate, token), path: originalRelPath, dir });
		}
	}

	// Resolve missing workspace paths against the active skill root.
	// Existing workspace paths win collisions, and bare commands
	// like git/bun/rg are untouched because they contain no slash.
	function resolveActiveSkillTokens(rewrite: CommandRewrite): void {
		const relativePathRegex = /(^|[\s"'(=;|&])((?:\.\/)?[^\s"'`;|&<>)]*\/[^\s"'`;|&<>)]*)/g;
		for (const match of rewrite.text.matchAll(relativePathRegex)) {
			const [token, prefix, relPath] = match as unknown as [string, string, string];
			const start = match.index + prefix.length;
			const end = match.index + token.length;
			if (rewrite.edits.has(start)) continue;
			const dir = missingTokenDir(rewrite, start, end, relPath);
			if (dir === undefined) continue;
			const resolved = resolveForActiveSkill(relPath);
			if (resolved) rewrite.edits.set(start, { end, text: maybeQuote(resolved, token), path: relPath, dir });
		}
	}

	/** A missing relative path inside the active skill, or inside any skill while none is active. */
	function resolveForActiveSkill(relPath: string): string | undefined {
		return catalog.resolveRelativeResource(relPath, residency.activeSkill) ?? (residency.activeSkill ? undefined : catalog.resolveRelativeResource(relPath));
	}

	// ---------------------------------------------------------------------------
	// Event handlers
	// ---------------------------------------------------------------------------

	pi.registerMessageRenderer("skill", renderInlineSkillBatch as any);
	// Pi versions without entry renderers or Markdown transformers keep the
	// unsplit layout for prompts sent while the agent runs.
	const splitPrompts = typeof pi.registerEntryRenderer === "function" && typeof pi.registerMarkdownTransformer === "function";
	if (splitPrompts) {
		pi.registerEntryRenderer(SKILL_ROWS_ENTRY, (entry, options) =>
			renderSkillRows((entry.data as { skills?: SkillRow[] } | undefined)?.skills, options.expanded),
		);
		pi.registerMarkdownTransformer((markdown, context) => (context.messageType === "user" ? splitPromptDisplay(markdown) : markdown));
	}

	// Pi draws a delivered prompt right after these handlers. A split prompt gets
	// its rows first, stored only now that Pi delivers it: a prompt taken back
	// out of the queue (Alt+Up) leaves no rows.
	// A queued /skill: prompt starts here too: its skill becomes active and its
	// overrides apply, before the request that carries it.
	pi.on("message_start", async (event, ctx) => {
		const role = event.message.role;
		if (role !== "user" && role !== "custom") return;
		const content = (event.message as { content: string | Array<{ type: string; text?: string }> }).content;
		const text = typeof content === "string" ? content : content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
		if (splitPrompts && role === "user") {
			const split = parseSplitPrompt(text);
			if (split) pi.appendEntry(SKILL_ROWS_ENTRY, { skills: split.skills });
		}
		// Pi can append image hints to a queued prompt's text.
		const index = queuedInvocations.findIndex((entry) => entry.role === role && (text === entry.text || text.startsWith(entry.text + "\n\n")));
		if (index < 0) return;
		const [invocation] = queuedInvocations.splice(index, 1);
		residency.activeSkill = invocation!.active;
		await applyInvokedOverrides(invocation!.skills, ctx);
	});

	pi.on("session_start", async (_event, ctx) => {
		sessionInitialized = true;
		idleInvocation = undefined;
		queuedInvocations = [];
		loadReferenceSettings(ctx);
		catalog.connect(() => pi.getCommands());
		apiContext = ctx;
		pendingApiSkills = [];
		nestedCalls = new Map();
		residency.clear();
		catalog.syncFromPi();
		residency.reconcile(ctx);
		firstRead.rebuild(ctx);
		// Ghost text renders from the cache; the popup request refreshes it.
		if (ctx.hasUI) setupSkillAutocomplete(ctx, () => catalog.skillList, catalog.syncFromPi);
	});

	pi.on("session_compact", async (_event, ctx) => {
		// Rebuild from the active branch: retained recent messages may still contain
		// a body, while summarized messages no longer do.
		catalog.syncFromPi();
		residency.reconcile(ctx, true);
		// Compaction starts a new session for first-load completeness.
		firstRead.rebuild(ctx);
	});

	pi.on("session_tree", async (_event, ctx) => {
		// Tree navigation can move away from a tool result that supplied a body.
		catalog.syncFromPi();
		residency.reconcile(ctx, true);
		firstRead.rebuild(ctx);
	});

	pi.on("session_shutdown", async () => {
		sessionInitialized = false;
		idleInvocation = undefined;
		queuedInvocations = [];
		catalog.disconnect();
		apiContext = undefined;
		pendingApiSkills = [];
		nestedCalls = new Map();
		residency.clear();
		firstRead.clear();
	});

	pi.on("agent_start", async () => {
		turnFlushed = false;
		catalog.expireFileChecks();
	});

	pi.on("turn_start", async () => {
		turnFlushed = false;
		catalog.expireFileChecks();
	});

	pi.on("turn_end", async (_event, ctx) => {
		if (!sessionInitialized) return;
		residency.reconcile(ctx);
		// Extension turn_end handlers run before Pi's own turn_end processing,
		// which appends messages sent with triggerTurn: false. The message then
		// persists in this turn even when the run ends or is aborted here.
		// A supported request (tool execute, streaming response) always precedes
		// this flush, so nothing stays pending at agent_end.
		flushPendingApiSkills();
		residency.releaseAll();
		firstRead.settle(ctx);
		// Every script of this turn has returned its result by now.
		nestedCalls = new Map();
		redirectedReads.clear();
	});

	// Multi-skill prompts are handled entirely by the extension so both the TUI
	// and the LLM see: skill rows first, cleaned user prompt second. Ordinary
	// single leading `/skill:name` commands retain core's single-block layout,
	// but include the same saved guidance as tool reads. A skill's reference
	// index rides inside its own block; with the restore switch, referenced
	// skills use the shared delivery plan so parents and children travel together.
	pi.on("input", async (event, ctx) => {
		// Only the prompt this input starts may apply an idle invocation.
		idleInvocation = undefined;
		// Extension-sent text is expanded too: commands such as /swarm and loop runners relay the
		// user's own prompt through pi.sendUserMessage(), where Pi itself expands no skills.
		// The first message can name a skill that only an extension's resources_discover added.
		// Residency must see extension skills too before references are expanded against it.
		catalog.syncFromPi();
		residency.reconcile(ctx);
		const injectReferences = references.injectBodies();
		const result = extractPromptSkills(event.text, ctx.cwd, injectReferences);
		if (!result) return;
		const streaming = Boolean(event.streamingBehavior);
		const invocation = startPromptInvocation(result.skills, streaming);
		const queueUserText = (text: string) => {
			if (streaming) queuedInvocations.push({ role: "user", text, ...invocation });
			return text;
		};
		if (keepsCoreLayout(event.text, result.skills, injectReferences)) {
			return { action: "transform" as const, text: queueUserText(inlineSkillsIntoText(result.text, result.skills)) };
		}

		// This local set prevents duplicate references within the transformed
		// prompt without claiming that the prompt was actually delivered.
		const batch = injectReferences ? commitRefExpansion(result.skills, delivery.refDeps(ctx.cwd), residency.stagedNames) : result.skills;

		const plan = planInlineSkillDelivery({ text: result.text, skills: batch }, streaming);
		const { messages } = plan;
		const text = promptTextToSend(plan, batch, result.text, streaming);
		sendSkillMessages(messages, invocation, event.streamingBehavior);

		return { action: "transform" as const, text: messages.length === 0 ? queueUserText(text) : text };
	});

	/** The resolvable `/skill:` tokens of a prompt, with bodies decorated as on a SKILL.md read. */
	function extractPromptSkills(text: string, cwd: string, injectReferences: boolean): { text: string; skills: InlineSkillDisplay[] } | undefined {
		return extractInlineSkillDisplays(
			text,
			(name) => catalog.skills.get(name),
			(skill) => {
				// Throw on unreadable/invalid-YAML skills: the extractor leaves
				// such tokens verbatim instead of injecting an empty block.
				const body = skillDocument(skill.filePath)?.body;
				if (body === undefined) throw new Error("unreadable skill body");
				// Commands load instructions without executing skill-authored shell code.
				return neutralizeDynamicPlaceholders(body);
			},
			// Wrap the body with the same <skill_context> block the extension injects
			// when a SKILL.md is read, so relative-path resolution applies to these
			// multi-skill invocations too (core's own leading-skill block lacks it).
			// The reference index follows the body inside the same block.
			(body, skill) => withReferenceIndex(insertSkillContext(body, skill, cwd), injectReferences ? "" : delivery.referenceIndex(skill.name, body)),
			{ includeLeading: true },
		);
	}

	/**
	 * The skills a prompt invokes. The one skill a prompt invokes is the skill in use: $PI_SKILL_DIR and
	 * skill-relative paths resolve against it, as after a read of its
	 * SKILL.md. A prompt that invokes several skills leaves none in use, so
	 * an earlier skill's directory cannot stand in for the ones now invoked.
	 * A queued prompt changes it only when Pi delivers it (message_start).
	 */
	function startPromptInvocation(displays: InlineSkillDisplay[], streaming: boolean): PromptInvocation {
		const invoked = displays.flatMap((display) => {
			const skill = catalog.skills.get(display.name);
			return skill ? [skill] : [];
		});
		const active = displays.length === 1 ? catalog.skills.get(displays[0]!.name) : undefined;
		if (!streaming) {
			residency.activeSkill = active;
			idleInvocation = { skills: invoked, active };
			// Idle, Pi has no queued prompt left: earlier entries were taken back (Alt+Up).
			queuedInvocations = [];
		}
		return { skills: invoked, active };
	}

	/** An ordinary single leading `/skill:` command keeps core's layout, unless it injects referenced bodies. */
	function keepsCoreLayout(text: string, displays: InlineSkillDisplay[], injectReferences: boolean): boolean {
		if (!isOrdinarySingleLeadingSkillCommand(text, displays)) return false;
		// Keep core's layout without letting its expansion bypass the guidance.
		// Only injected referenced bodies need rows of their own.
		const parent = displays[0];
		const injectsBodies = injectReferences && references.expands(parent.name) && hasResolvableReference(parent.content, (name) => catalog.skills.get(name));
		return !injectsBodies;
	}

	/**
	 * Several blocks inline in a prompt sent while the agent runs: split it,
	 * unless the split would not parse back losslessly; then Pi's own display stays.
	 */
	function promptTextToSend(plan: { text: string; messages: InlineSkillDisplay[] }, batch: InlineSkillDisplay[], prompt: string, streaming: boolean): string {
		const splitText = SPLIT_PROMPT_PREFIX + plan.text;
		const split = splitPrompts && streaming && plan.messages.length === 0 && batch.length > 1 && splitsLosslessly(splitText, batch, prompt);
		return split ? splitText : plan.text;
	}

	/** Send the skills a prompt delivers as their own `[skill]` messages. */
	function sendSkillMessages(messages: InlineSkillDisplay[], invocation: PromptInvocation, streamingBehavior: "steer" | "followUp" | undefined): void {
		const options = streamingBehavior ? { deliverAs: streamingBehavior } : undefined;
		for (const skill of messages) {
			const message = inlineSkillMessage([skill]);
			// Separately queued skills (a prompt that starts with a template) start at their own delivery.
			if (streamingBehavior) {
				const skills = invocation.skills.filter((candidate) => candidate.name === skill.name);
				queuedInvocations.push({ role: "custom", text: message.content, skills, active: invocation.active });
			}
			pi.sendMessage(message, options);
		}
	}

	const discoverPiDocsSkill = registerPiDocsRequestStrip(pi);
	// General skill guidance rides in the system prompt of every request; the
	// per-skill blocks stay dirs-only (skill-delivery.ts skillContextBlock).
	registerAgentSkillsPrompt(pi);
	// Forced prompts replace the request head after context_with_system; this
	// re-asserts the guidance on the final payload when the forced text was
	// built from pi's own prompt (agent-skills-prompt.ts reassertAgentSkillsSection).
	registerAgentSkillsPayloadReassertion(pi);
	pi.on("resources_discover", async (_event, ctx) => {
		// Skills returned here (including pi-docs) become visible only after every
		// handler returns; the next use point syncs the catalog.
		return discoverPiDocsSkill(ctx.getSystemPrompt());
	});

	// pi builds systemPromptOptions.skills from the same loaded set getCommands()
	// projects, so syncing the catalog replaces merging that list.
	pi.on("before_agent_start", async (event, ctx) => {
		// Glob auto-injection reads this run's effective Manual flags at use time.
		catalog.observeRun(event.systemPromptOptions);
		refreshFirstReadIfStale(ctx);
		if (sessionInitialized) residency.reconcile(ctx);
		warnUnknownExcludedSkills(ctx);
		// An idle /skill: prompt's run: its skills' overrides apply before the first request.
		const invocation = idleInvocation;
		idleInvocation = undefined;
		if (invocation) await applyInvokedOverrides(invocation.skills, ctx);
	});

	pi.on("tool_call", async (event, ctx) => {
		// A run can span discovery (startup turns), and pi before 1.3.0 skipped
		// before_agent_start for idle-triggered turns: catch up before this tool runs.
		refreshFirstReadIfStale(ctx, true);
		// Pi sets parentToolCallId on calls another tool made (a codemode script).
		const parentToolCallId = event.parentToolCallId;
		// Check delivered skill bodies against their files before this tool can change one:
		// a delivery the agent then edits stays the first load. Outside the session
		// (before session_start, after shutdown) pi's ctx must not be read.
		if (parentToolCallId === undefined && sessionInitialized) firstRead.observeDeliveries(ctx);
		const decision = guardToolCall(event, ctx, parentToolCallId === undefined);
		if (!decision?.block && parentToolCallId !== undefined) rememberNestedCall(parentToolCallId, event.toolName, event.input as Record<string, unknown>);
		return decision;
	});

	// Top-level reads the guard redirected into a skill folder, by tool call id,
	// until their result arrives or the turn ends.
	const redirectedReads = new Map<string, { original: string; resolved: string }>();

	/**
	 * Path guards for one tool call. Input corrections apply to every call; only
	 * a top-level read can be a first load, because only its result reaches the model.
	 */
	function guardToolCall(event: ToolCallEvent, ctx: ExtensionContext, topLevel: boolean): ToolCallEventResult | undefined {
		const input = event.input as Record<string, unknown>;
		if (event.toolName === "bash" && typeof input.command === "string") return guardBashCommand(input.command, ctx);
		if (event.toolName === "read" && typeof input.path === "string") return guardRead(event, input, input.path, ctx, topLevel);
		return undefined;
	}

	/** The block for a PI_SKILL_DIR use while no skill is active. */
	function unknownSkillDirBlock(text: string): ToolCallEventResult | undefined {
		if (!PI_SKILL_DIR_REF.test(text) || residency.activeSkill) return undefined;
		return {
			block: true,
			reason: "Blocked PI_SKILL_DIR use because no active skill is known yet. Read the relevant SKILL.md first, or use an absolute skill path.",
		};
	}

	function guardBashCommand(original: string, ctx: ExtensionContext): ToolCallEventResult | undefined {
		process.env.PI_WORKSPACE = ctx.cwd;
		if (residency.activeSkill) process.env.PI_SKILL_DIR = residency.activeSkill.baseDir;
		else delete process.env.PI_SKILL_DIR;
		const blocked = unknownSkillDirBlock(original);
		if (blocked) return blocked;

		// Let the shell expand explicit PI_* variables from process.env. This avoids
		// an unnecessary block/retry for commands like $PI_WORKSPACE/scripts/build.sh.
		if (PI_PATH_VAR_REF.test(original)) return undefined;

		const { command: rewritten, missing } = rewriteCommand(original, ctx.cwd);
		if (rewritten === original) return undefined;
		// Name the missing path, so a model that meant the workspace can tell.
		const where = missing ? ` ("${missing.path}" does not exist in ${missing.dir}.)` : "";
		return {
			block: true,
			reason: `Blocked unresolved skill-relative resource path. Retry with the resolved command: ${rewritten}${where}`,
		};
	}

	function guardRead(
		event: ToolCallEvent,
		input: Record<string, unknown>,
		path: string,
		ctx: ExtensionContext,
		topLevel: boolean,
	): ToolCallEventResult | undefined {
		const blocked = unknownSkillDirBlock(path);
		if (blocked) return blocked;
		if (PI_PATH_VAR_REF.test(path)) {
			// The form the system prompt recommends: substitute and let the read run.
			input.path = substitutePiPathVars(path, ctx.cwd, residency.activeSkill);
		} else if (!isAbsolute(path) && !cwdPathExists(ctx.cwd, path)) {
			const resolved = resolveForActiveSkill(path);
			if (resolved) {
				input.path = resolved;
				// Only a top-level result reaches the model; tool_result adds the note.
				if (topLevel) redirectedReads.set(event.toolCallId, { original: path, resolved });
			}
		}
		if (topLevel) firstRead.prepareRead(event as Parameters<typeof firstRead.prepareRead>[0], ctx);
		return undefined;
	}

	pi.on("tool_result", async (event, ctx) => {
		if (event.parentToolCallId !== undefined) {
			// A call a codemode script made. The script receives this result as a
			// program value (a structured value when the tool declares one), so it
			// stays exactly as the tool returned it; changing its content would make
			// pi drop that value. Only the script's own result reaches the model, and
			// completion and delivery act there. A skill read still makes that skill
			// active, so the script's later commands can use $PI_SKILL_DIR.
			if (!event.isError) noteNestedSkillLoad(event, ctx);
			return;
		}
		const related = takeNestedCalls(event.toolCallId);
		const redirected = redirectedReads.get(event.toolCallId);
		redirectedReads.delete(event.toolCallId);
		// Discovery can complete while the tool ran: result handling must see the skills pi has now.
		refreshFirstReadIfStale(ctx, true);
		if (sessionInitialized) residency.reconcile(ctx);
		if (event.isError) {
			residency.releaseToolCall(event.toolCallId);
			firstRead.completeResult(event as unknown as DeliveryEvent, ctx);
			return;
		}
		if (ownsSkillLoading(event)) return;
		const result = await deliverToolResult(event, ctx, related);
		// A read the guard redirected into a skill folder says so, after all other handling.
		const final = redirected ? withRedirectNote(result, event.content, redirected) : result;
		// The turn-end check keeps this result's loads only while the persisted result holds this text.
		firstRead.noteDelivered(event.toolCallId, final?.content ?? event.content);
		return final;
	});

	/** v1 explicit ownership: the producing tool owns raw reads and skill loading (see docs/first-load.md). */
	function ownsSkillLoading(event: ToolResultEvent): boolean {
		const owner = (event as { details?: { piBetterSkills?: { version?: unknown; handling?: unknown } } }).details?.piBetterSkills;
		return owner?.version === 1 && owner.handling === "explicit";
	}

	function noteNestedSkillLoad(event: ToolResultEvent, ctx: ExtensionContext): void {
		const skill = delivery.skillLoadedBy(event as unknown as DeliveryEvent, ctx);
		if (skill) residency.activeSkill = skill;
	}

	/** The history rebuild takes the skill from this note (skill-first-read.ts redirectTarget). */
	function withRedirectNote(
		result: Awaited<ReturnType<typeof deliverToolResult>>,
		original: ToolResultEvent["content"],
		redirected: { original: string; resolved: string },
	) {
		const note = {
			type: "text" as const,
			text: `[pi-better-skills: "${redirected.original}" is not in the workspace; this is ${redirected.resolved}]`,
		};
		return { ...result, content: [...(result?.content ?? original), note] };
	}

	/** Completion and delivery for a successful top-level result; undefined when the result stays as it is. */
	async function deliverToolResult(event: ToolResultEvent, ctx: ExtensionContext, related: RelatedCall[]) {
		// A call that names several SKILL.md files (a script that reads several) gets nothing added.
		const severalNamed = firstRead.namesSeveralSkills(event.toolName, event.input as Record<string, unknown>, related, ctx.cwd);
		const { completed, wholeLoads, notDirect } = completeFirstLoad(event, ctx, related, severalNamed);
		const toolEvent = { ...event, content: completed?.content ?? event.content } as unknown as DeliveryEvent;
		// Skills this result shows whole are in context before any of its references expand.
		delivery.reserveShownWhole(toolEvent, wholeLoads);
		const wholeKeys = new Set(wholeLoads.map((skill) => realpathOrResolve(skill.filePath)));
		const plan = delivery.buildDeliveryPlan(toolEvent, ctx, notDirect, related, severalNamed, (skill) => wholeKeys.has(realpathOrResolve(skill.filePath)));
		const delivered = plan ? await delivery.applyDeliveryPlan(toolEvent, plan, ctx) : undefined;
		// Every other skill shown whole, for example inside a JSON string, still gets its references.
		const base = delivered?.content ?? toolEvent.content;
		const content: any[] = delivery.deliverWholeLoads(toolEvent, base, wholeLoads, plan, ctx);
		if (completed) return { content, details: completed.details };
		return content === base ? delivered : { content };
	}

	/**
	 * A first SKILL.md load becomes complete before delivery decorates it. Returns the
	 * completion, the skills the result shows whole, and which skills are not its direct skill.
	 */
	function completeFirstLoad(event: ToolResultEvent, ctx: ExtensionContext, related: RelatedCall[], severalNamed: boolean) {
		const {
			completion: completed,
			laterLoad,
			firstLoads = [],
			wholeLoads = [],
			escaped = [],
			completed: completedSkill,
		} = firstRead.completeResult(event as unknown as DeliveryEvent, ctx, related, severalNamed);
		// A later load stays native, but it still names the skill in use.
		if (laterLoad) residency.activeSkill = laterLoad;
		return { completed, wholeLoads, notDirect: notDirectFilter(firstLoads, escaped, completedSkill) };
	}

	function notDirectFilter(firstLoads: SkillRecord[], escaped: SkillRecord[], completedSkill: SkillRecord | undefined): (skill: SkillRecord) => boolean {
		// Only a skill this result loads for the first time gets delivery's additions.
		const firstLoadKeys = new Set(firstLoads.map((skill) => realpathOrResolve(skill.filePath)));
		// A skill shown only inside an escaped string is never the plan's direct skill: decorating
		// or running dynamic shell in its block would corrupt the string.
		// A completed load is the exception: its appended plain body is skill-owned text, so it gets the
		// placeholder output, the model/thinking switch and the active skill, while the escaped block stays exact.
		const completedKey = completedSkill ? realpathOrResolve(completedSkill.filePath) : undefined;
		const escapedKeys = new Set(escaped.map((skill) => realpathOrResolve(skill.filePath)).filter((key) => key !== completedKey));
		return (skill) => {
			const key = realpathOrResolve(skill.filePath);
			return escapedKeys.has(key) || (!firstLoadKeys.has(key) && firstRead.isLoaded(skill));
		};
	}

	// Restore original model/thinking when the agent finishes processing a user request.
	// Sequential skill reads within one agent loop keep the override active until
	// this single restoration point; overrides always complete before the next
	// tool_result handler returns, so nothing can switch models after this.
	pi.on("agent_end", async (_event, ctx) => {
		if (sessionInitialized) residency.reconcile(ctx);
		residency.releaseAll();
		firstRead.settle(sessionInitialized ? ctx : undefined);
		await restoreOriginalState(ctx);
	});
}
