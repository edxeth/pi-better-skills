import { type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
	contentText,
	cwdPathExists,
	homePath,
	normalizeSkillText,
	resultConfirmsFullSkillBody,
	skillDocument,
	type SkillCatalog,
	type SkillDocument,
	type SkillRecord,
	substitutePiPathVars,
	withoutComments,
} from "./skill-catalog";
import { skillContextBlock } from "./skill-delivery";
import { outputViews, showsFileLine, skillLoadEvidence } from "./skill-load-evidence";
import { createDeliveredBodyMatcher } from "./skill-residency";

/**
 * First-load completeness. Models often load a SKILL.md with a line range
 * (for example offset=1, limit=200) and may never read the rest, so rules at
 * the end of the file never enter context. The first load of each SKILL.md in
 * a session therefore delivers the whole file: a `read` loses its line range
 * and its result becomes the complete file, even past pi's 2000-line/50KB cap;
 * any other tool whose output shows part of the file gets the complete body
 * appended, whatever the tool is called and however it names the file. Every later load is
 * left native, so the agent can page through a skill it is editing.
 *
 * A complete body already delivered into the conversation is the first load
 * too: a /skill: prompt, a [skill] row, a skill API delivery, or a reference
 * or glob skill inside a tool result. A read after it is a later load.
 *
 * "Session" means the active branch since its latest compaction: compaction
 * starts over, and tree navigation or resume rebuilds from the branch.
 */

const PARTIAL_SKILL_READS_ENV = "PI_BETTER_SKILLS_PARTIAL_SKILL_READS";
const OPT_OUT_OFF_VALUES = new Set(["", "0", "false", "no", "off"]);
/** Same shape insertSkillContext recognizes. */
const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const SKILL_DIR_VAR = /\$\{PI_SKILL_DIR\}|\$PI_SKILL_DIR\b/;
/** The note index.ts appends to a read the guard redirected into a skill folder; group 1 is the absolute path read. */
const REDIRECT_NOTE = /^\[pi-better-skills: ".*" is not in the workspace; this is (.+)\]$/gm;

/** Default-on; PI_BETTER_SKILLS_PARTIAL_SKILL_READS=1 restores pi's native partial reads. */
function fullFirstSkillReadEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const value = env[PARTIAL_SKILL_READS_ENV];
	return value === undefined || OPT_OUT_OFF_VALUES.has(value.toLowerCase());
}

type ToolCallEvent = { toolName: string; toolCallId: string; input: Record<string, unknown> };
type ToolResultEvent = ToolCallEvent & { content: Array<{ type: string; text?: string }>; details?: unknown; isError: boolean };
type Block = ToolResultEvent["content"][number];
/** Replacement content, plus replacement details when the old ones would misdescribe it. */
type Completion = { content: Block[]; details?: Record<string, unknown> };
/**
 * A first load may need completing; a later load names its skill so delivery
 * leaves the result exactly as the tool returned it. `firstLoads` lists the
 * skills this result loaded for the first time (a script can print several).
 * `wholeLoads` lists the first loads whose whole body the result holds (as
 * returned, or once completed here) and that no other body shown whole could
 * explain; each gets its references (index.ts), also in a call that names
 * several SKILL.md files. `escaped` lists the skills the output shows only
 * inside escaped strings (JSON): delivery must leave those blocks as they are.
 */
type LoadOutcome = {
	completion?: Completion;
	laterLoad?: SkillRecord;
	firstLoads?: SkillRecord[];
	wholeLoads?: SkillRecord[];
	escaped?: SkillRecord[];
	/** The skill whose complete body `completion` appends as plain text: escaped or not, it is the skill in use. */
	completed?: SkillRecord;
};

/** What loadedSkill found in one result (see there). */
type SkillLoad = { skill?: SkillRecord; complete: boolean; completeSkills: SkillRecord[]; escaped: SkillRecord[] };
type LoadEvidence = NonNullable<ReturnType<typeof skillLoadEvidence>>;
/** One candidate skill the output shows enough of to weigh (loadedSkill). */
type ShownSkill = {
	skill: SkillRecord;
	evidence: LoadEvidence;
	/** The output holds the whole body, as evidence lines or as plain text. */
	complete: boolean;
	/** The run can name this skill: the call names it, or the tier-B rule holds. */
	counts: boolean;
};

/** Tier B: only the whole body (with a strong run or the frontmatter), or a long run from the file's start, names a skill the call does not name. */
function meetsTierB(evidence: LoadEvidence | undefined): boolean {
	if (evidence === undefined) return false;
	return (evidence.complete && (evidence.strong || evidence.withFrontmatter)) || evidence.head;
}

/** A whole body shorter than a strong run is a load only when the call names this skill or the output shows its frontmatter. */
function weighable(evidence: LoadEvidence, named: boolean): boolean {
	return evidence.strong || named || evidence.withFrontmatter;
}

/** The counted run with the most lines (the first one on equal length), unless a run of another skill is as long. */
function singleBestRun(shown: readonly ShownSkill[]): ShownSkill | undefined {
	let best: ShownSkill | undefined;
	for (const entry of shown) if (entry.counts && (!best || entry.evidence.lines > best.evidence.lines)) best = entry;
	if (!best) return undefined;
	const lines = best.evidence.lines;
	const winner = best.skill;
	return shown.some(({ skill, evidence }) => skill !== winner && evidence.lines === lines) ? undefined : best;
}

/** A call another tool made (a codemode script), as it ran or as pi recorded it on the result. */
type NestedCall = { toolName: string; input: Record<string, unknown> };

/**
 * The calls pi recorded on a stored tool result (`nestedCalls`, pi 0.99+;
 * none on older results). pi drops arguments over its size limits and marks
 * the record `complete: false`; such a record cannot show every SKILL.md the
 * calls named, so `complete` is false then.
 */
function recordedNestedCalls(result: ToolResultMessage): { calls: NestedCall[]; complete: boolean } {
	const record = (result as { nestedCalls?: { calls?: Array<{ name?: unknown; arguments?: unknown }>; complete?: unknown } }).nestedCalls;
	if (!record || !Array.isArray(record.calls)) return { calls: [], complete: true };
	const calls = record.calls.flatMap((call) =>
		typeof call.name === "string" && call.arguments !== null && typeof call.arguments === "object"
			? [{ toolName: call.name, input: call.arguments as Record<string, unknown> }]
			: [],
	);
	return { calls, complete: record.complete !== false && calls.length === record.calls.length };
}

/**
 * pi's read renderer warns "Truncated: showing N of M lines" from
 * `details.truncation`. The completed result is the whole file, so the record
 * is dropped; other details stay. Pi applies any replacement details that
 * are not undefined, so an empty object clears the record too.
 */
function detailsWithoutTruncation(details: unknown): Record<string, unknown> | undefined {
	if (!details || typeof details !== "object" || !("truncation" in details)) return undefined;
	const { truncation: _dropped, ...rest } = details as Record<string, unknown>;
	return rest;
}

/**
 * One line telling the model what the appended copy is and when to read the
 * file itself. It appears once per skill per session, so it stays short.
 */
function firstLoadNote(bodyLine: number | undefined): string {
	const frontmatter = bodyLine === undefined ? "" : `; frontmatter omitted, body line 1 = file line ${bodyLine}`;
	return `First load: complete body${frontmatter}. Read the file only for exact contents, e.g. to edit this skill.`;
}

type BranchMessage = Extract<SessionEntry, { type: "message" }>["message"];
type ToolResultMessage = Extract<BranchMessage, { role: "toolResult" }>;

/** Remember each tool call's input by call id, so its result can be read together with it. */
function rememberToolCalls(calls: Map<string, Record<string, unknown>>, content: Extract<BranchMessage, { role: "assistant" }>["content"]): void {
	for (const block of content) {
		if (block.type === "toolCall") calls.set(block.id, block.arguments);
	}
}

/** Index of the first branch entry after the branch's latest compaction (0 when it has none). */
function epochStart(branch: readonly SessionEntry[]): number {
	return branch.map((entry) => entry.type).lastIndexOf("compaction") + 1;
}

/** The messages after the branch's latest compaction (all of them when it has none). */
function messagesSinceCompaction(branch: readonly SessionEntry[]): BranchMessage[] {
	return branch.slice(epochStart(branch)).flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
}

/**
 * The model-visible text of an entry that can carry a delivered skill body:
 * a prompt, an extension message ([skill] rows, API deliveries), or a
 * successful tool result (references, glob skills, completed loads).
 */
function deliveryCarrierText(entry: SessionEntry): string | undefined {
	if (entry.type === "custom_message") return contentText(entry.content);
	if (entry.type !== "message") return undefined;
	const { message } = entry;
	if (message.role === "user") return contentText(message.content);
	if (message.role === "toolResult" && !message.isError) return contentText(message.content);
	return undefined;
}

/**
 * Every tool result on the branch after its latest compaction, in order, with
 * the input of the call that produced it ({} when that call is not on the branch).
 */
function* toolResultsSinceCompaction(branch: readonly SessionEntry[]): Generator<{ result: ToolResultMessage; input: Record<string, unknown> }> {
	const calls = new Map<string, Record<string, unknown>>();
	for (const message of messagesSinceCompaction(branch)) {
		if (message.role === "assistant") rememberToolCalls(calls, message.content);
		else if (message.role === "toolResult") yield { result: message, input: calls.get(message.toolCallId) ?? {} };
	}
}

export function createSkillFirstRead(catalog: SkillCatalog) {
	/**
	 * SKILL.md files (by real path) loaded on this branch since its latest
	 * compaction, by a tool or by a delivered complete body. Like a first read,
	 * a delivery counts for the rest of the session, even after the file changes.
	 */
	let loaded = new Set<string>();
	/** The last branch entry already scanned for delivered bodies; later entries are scanned on demand. */
	let deliveryTail: string | undefined;
	/** Delivered-body matcher for the catalog's current skill map. */
	let matcher: { skills: SkillCatalog["skills"]; match: ReturnType<typeof createDeliveredBodyMatcher> } | undefined;
	/** First reads whose result has not arrived yet, by tool call id. */
	let inFlight = new Map<string, SkillRecord>();
	/** Reads that kept their range only because another first read of the file was in flight, by tool call id. */
	let waiting = new Map<string, SkillRecord>();
	/**
	 * Keys each result of this turn added to `loaded`, by tool call id. A later
	 * extension can still replace the result before it persists, so at turn
	 * end (`settle`) each key stays only if the persisted result still holds
	 * the text this extension delivered (`delivered`).
	 */
	let unconfirmed = new Map<string, Set<string>>();
	/** The normalized text this extension's tool_result handler left on each result in `unconfirmed`, by tool call id. */
	let delivered = new Map<string, string>();
	/**
	 * The catalog gained or lost skills since `loaded` was last derived from the
	 * branch. History names loads by catalog skill, and extension skills join
	 * pi's loaded set only after discovery (after session_start and every
	 * resources_discover handler), so history built earlier can miss them.
	 */
	let stale = false;

	const keyOf = (skill: SkillRecord) => catalog.realPathOf(skill.filePath);
	const seen = (key: string) => loaded.has(key) || [...inFlight.values()].some((skill) => keyOf(skill) === key);

	/**
	 * The SKILL.md a read names. `$PI_WORKSPACE`/`${PI_WORKSPACE}` and `~` resolve here, so stored
	 * arguments (pi persists them before the guard's substitution) name the same file; a
	 * `$PI_SKILL_DIR` path depends on the skill active at the time and names none.
	 */
	function readTarget(input: Record<string, unknown>, cwd: string): SkillRecord | undefined {
		if (typeof input.path !== "string") return undefined;
		const path = homePath(substitutePiPathVars(input.path, cwd));
		if (SKILL_DIR_VAR.test(path)) return undefined;
		return catalog.findSkillForPath(resolve(cwd, path));
	}

	/**
	 * The SKILL.md a stored read was redirected to: the absolute path in the last note index.ts
	 * appended. Pi persists the original relative path, which can name another file by now.
	 */
	function redirectTarget(text: string): { skill?: SkillRecord } | undefined {
		const path = [...text.matchAll(REDIRECT_NOTE)].at(-1)?.[1];
		return path === undefined ? undefined : { skill: catalog.findSkillForPath(path) };
	}

	/**
	 * A stored read whose path cannot name its file again: a `$PI_SKILL_DIR` path, or a relative
	 * path absent from the workspace (the guard redirected it, and its note is gone).
	 */
	function unresolvablePath(input: Record<string, unknown>, cwd: string): boolean {
		if (typeof input.path !== "string") return false;
		if (SKILL_DIR_VAR.test(input.path)) return true;
		const path = homePath(substitutePiPathVars(input.path, cwd));
		return !isAbsolute(path) && !cwdPathExists(cwd, path);
	}

	/**
	 * The result as this extension delivers a completed first read of the file: the file's
	 * frontmatter, then this skill's generated <skill_context>, and the file's last line. Dynamic
	 * placeholder output between them can differ from the file, so line runs alone can miss it.
	 */
	function showsDeliveredFirstRead(skill: SkillRecord, doc: SkillDocument, text: string, cwd: string): boolean {
		const frontmatter = FRONTMATTER.exec(doc.raw)?.[0];
		const context = skillContextBlock(skill, cwd);
		const head = frontmatter ? frontmatter + "\n" + context : context + "\n\n";
		if (!text.startsWith(head)) return false;
		const last = doc.raw
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean)
			.at(-1);
		return last === undefined || text.split("\n").some((line) => line.trim() === last);
	}

	/**
	 * For a stored read whose path names no file (unresolvablePath): the one skill its content
	 * identifies by the tier-B rule (the whole body, or a long run from the file's start), or as a
	 * completed first read of that skill. None when several skills qualify.
	 */
	function readTargetFromContent(text: string, cwd: string): SkillRecord | undefined {
		const views = outputViews(text);
		const found = new Map<string, SkillRecord>();
		for (const skill of catalog.skills.values()) {
			const doc = skillDocument(skill.filePath);
			if (doc && (meetsTierB(skillLoadEvidence(doc, views)) || showsDeliveredFirstRead(skill, doc, text, cwd))) found.set(keyOf(skill), skill);
		}
		return found.size === 1 ? [...found.values()][0] : undefined;
	}

	/**
	 * Keys of the skills whose complete body this entry delivered to the model.
	 * The body is compared with the file as it is now: a delivery the file no
	 * longer matches when it is first scanned does not count.
	 */
	function deliveredKeys(entry: SessionEntry): string[] {
		const text = deliveryCarrierText(entry);
		if (!text) return [];
		if (matcher?.skills !== catalog.skills) matcher = { skills: catalog.skills, match: createDeliveredBodyMatcher(catalog.skills.values()) };
		return matcher.match(normalizeSkillText(text)).map(keyOf);
	}

	/**
	 * Count bodies delivered since the last scan. Runs before every top-level
	 * tool call (`observeDeliveries`), so a delivery is checked against the
	 * file before any tool can change it, and again before deciding whether a
	 * load is the first. The prompt that delivers a /skill: body is stored after
	 * before_agent_start, the last hook before the run's first tool call.
	 */
	function syncDeliveries(ctx: ExtensionContext): void {
		const branch = ctx.sessionManager.getBranch();
		const start = epochStart(branch);
		let from = start;
		for (let index = branch.length - 1; index >= start; index--) {
			if (branch[index]!.id === deliveryTail) {
				from = index + 1;
				break;
			}
		}
		for (const entry of branch.slice(from)) for (const key of deliveredKeys(entry)) loaded.add(key);
		deliveryTail = branch.at(-1)?.id;
	}

	/** Every string in a tool input, however deep it sits. */
	function stringsIn(value: unknown, found: string[] = []): string[] {
		if (typeof value === "string") found.push(value);
		else if (Array.isArray(value)) for (const item of value) stringsIn(item, found);
		else if (value && typeof value === "object") for (const item of Object.values(value)) stringsIn(item, found);
		return found;
	}

	/**
	 * The SKILL.md a successful result loaded, and whether the result already
	 * holds all of it. A live `read` of the file counts while its output shows a
	 * line of the file, even a ranged one. A `persisted` read (the history
	 * rebuild) names its file by its redirect note, else by its stored path, else
	 * (a path that names no file now) by its content (readTargetFromContent); it
	 * counts when its output shares a line with the file that holds a letter or
	 * a digit, so a result another extension cut to `---` is no load. Any other tool counts when its output shows a run of
	 * consecutive file lines (skill-load-evidence.ts), so a grep hit or a stat
	 * that names the file is not a load. Candidates are the catalog plus a
	 * SKILL.md the input names, which covers files outside the catalog.
	 *
	 * Two tiers of evidence, per skill. Tier A, the call (or a call its script
	 * made) names this skill: its SKILL.md path, or its folder in any path
	 * form: any strong run or the whole body counts. Tier B, the call does not
	 * name it (the text SKILL.md, another skill's path, or a path in a comment
	 * do not name it): only the whole body, or a long run that starts at the
	 * file's own start (its first line or the body's first line), counts. A
	 * skill's template copied into another file shares lines from the middle
	 * of the skill, never its start. The longest run that counts wins; a run
	 * of another skill as long as it (identical text in two skills) names no skill.
	 */
	function loadedSkill(
		toolName: string,
		input: Record<string, unknown>,
		text: string,
		cwd: string,
		related: readonly Record<string, unknown>[] = [],
		persisted = false,
	): SkillLoad | undefined {
		if (toolName === "read") return readLoad(input, text, cwd, persisted);
		if (toolName === "edit" || toolName === "write") return undefined;

		const inputs = [input ?? {}, ...related];
		const { candidates, namedKeys } = candidateSkills(inputs, cwd);
		const namesSkill = callNamesSkill(inputs, namedKeys, cwd);
		const views = outputViews(text);
		// Every skill the output shows, counted or not: an equal run of another skill is a tie.
		const shown = [...candidates.values()].flatMap((skill) => shownSkill(skill, views, text, namesSkill(skill)) ?? []);
		// A script can print several SKILL.md files: each one shown whole is a load of its own.
		const completeSkills = unambiguous(
			shown.filter((entry) => entry.complete).map(({ skill, evidence }) => ({ skill, withFrontmatter: evidence.withFrontmatter })),
		);
		// Skills the output shows only inside escaped strings: delivery must not edit those blocks.
		// Plainness rests on the printed lines, not on a whitespace-normalized match, which a
		// one-line body inside a JSON string also passes.
		const escaped = shown.filter((entry) => !entry.evidence.plain).map((entry) => entry.skill);
		const best = singleBestRun(shown);
		if (best) return { skill: best.skill, complete: best.complete, completeSkills, escaped };
		// A tie names no single skill, but every skill shown whole is still a load.
		return completeSkills.length > 0 ? { complete: false, completeSkills, escaped } : undefined;
	}

	/** loadedSkill for a `read`: the file it names (see there), while its output shows a line of that file. */
	function readLoad(input: Record<string, unknown>, text: string, cwd: string, persisted: boolean): SkillLoad | undefined {
		const skill = readSkill(input, text, cwd, persisted);
		if (!skill) return undefined;
		const doc = skillDocument(skill.filePath);
		if (doc && !showsFileLine(doc, outputViews(text), persisted)) return undefined;
		return { skill, complete: false, completeSkills: [], escaped: [] };
	}

	/** The SKILL.md a read names: a persisted read by its redirect note, else by its path, else (a path that names no file now) by its content. */
	function readSkill(input: Record<string, unknown>, text: string, cwd: string, persisted: boolean): SkillRecord | undefined {
		const redirect = persisted ? redirectTarget(text) : undefined;
		if (redirect) return redirect.skill;
		const skill = readTarget(input, cwd);
		if (skill || !persisted || !unresolvablePath(input, cwd)) return skill;
		return readTargetFromContent(text, cwd);
	}

	/** The skills a call input names through a SKILL.md path in any top-level string. */
	function commandSkills(input: Record<string, unknown>, cwd: string): SkillRecord[] {
		return Object.values(input ?? {}).flatMap((value) => (typeof value === "string" ? catalog.findSkillsReferencedByCommand(value, cwd) : []));
	}

	/**
	 * The catalog plus every SKILL.md the inputs name, and the keys of the named ones.
	 * Calls a codemode script made can name a SKILL.md the script's own input does not.
	 */
	function candidateSkills(inputs: readonly Record<string, unknown>[], cwd: string): { candidates: Map<string, SkillRecord>; namedKeys: Set<string> } {
		// By real path: a SKILL.md named through a symlinked folder is the catalog's skill, not a second candidate.
		const candidates = new Map<string, SkillRecord>();
		for (const skill of catalog.skills.values()) candidates.set(keyOf(skill), skill);
		const namedKeys = new Set<string>();
		for (const named of inputs.flatMap((input) => commandSkills(input, cwd))) {
			const key = keyOf(named);
			namedKeys.add(key);
			if (!candidates.has(key)) candidates.set(key, named);
		}
		return { candidates, namedKeys };
	}

	/**
	 * A call names a skill when an input names its SKILL.md, or its folder in any path form (a glob, a computed
	 * file name, a shell variable), absolute or relative to the workspace.
	 */
	function callNamesSkill(inputs: readonly Record<string, unknown>[], namedKeys: ReadonlySet<string>, cwd: string): (skill: SkillRecord) => boolean {
		// Every input string, at any depth, of the call or of a call its script made, without its comments.
		const inputStrings = stringsIn(inputs).map(withoutComments);
		const folderForms = (skill: SkillRecord) => {
			const inWorkspace = relative(cwd, skill.baseDir);
			return inWorkspace && !inWorkspace.startsWith("..") && !isAbsolute(inWorkspace) ? [skill.baseDir, inWorkspace] : [skill.baseDir];
		};
		return (skill) =>
			namedKeys.has(keyOf(skill)) || folderForms(skill).some((folder) => inputStrings.some((value) => value.includes(folder + "/") || value.endsWith(folder)));
	}

	/** What the output shows of one candidate skill, or none when it shows too little to weigh. */
	function shownSkill(skill: SkillRecord, views: ReturnType<typeof outputViews>, text: string, named: boolean): ShownSkill | undefined {
		const doc = skillDocument(skill.filePath);
		const evidence = doc ? skillLoadEvidence(doc, views) : undefined;
		if (!doc || !evidence) return undefined;
		if (!weighable(evidence, named)) return undefined;
		const complete = evidence.complete || resultConfirmsFullSkillBody(text, doc.body);
		// Tier B: a few lines of common Markdown, or a template the skill holds, match many files.
		return { skill, evidence, complete, counts: named || complete || evidence.head };
	}

	/**
	 * Whether a call names more than one SKILL.md, counting the calls its
	 * codemode script made. A result of such a call gets nothing added
	 * (index.ts). The decision rests on what the call names, never on what its
	 * output happens to show, which shared lines, ties, and partial prints blur.
	 */
	function namesSeveralSkills(toolName: string, input: Record<string, unknown>, nested: readonly NestedCall[], cwd: string): boolean {
		const named = new Set([{ toolName, input }, ...nested].flatMap((call) => skillsNamedBy(call, cwd)).map(keyOf));
		return named.size > 1;
	}

	/** The SKILL.md files one call names: a read by its path, an edit or write none, any other tool by the paths in its input. */
	function skillsNamedBy(call: NestedCall, cwd: string): SkillRecord[] {
		if (call.toolName === "edit" || call.toolName === "write") return [];
		if (call.toolName !== "read") return commandSkills(call.input, cwd);
		const skill = readTarget(call.input ?? {}, cwd);
		return skill ? [skill] : [];
	}

	/**
	 * The body, not the file: loading a skill to use it needs the
	 * instructions, as skill injectors deliver them. It rides in the same
	 * <skill name location> tag as pi's own skill blocks, which names the file
	 * even when the tool call did not, and lets residency see the body. The
	 * block carries its own directory context: a tool whose input never names
	 * the file is invisible to delivery.
	 */
	function completeBodyBlock(skill: SkillRecord, doc: SkillDocument, cwd: string): string {
		const frontmatter = FRONTMATTER.exec(doc.raw);
		// 1-based file line of the body's first line, so line-based edits made
		// from this copy can be mapped back to the file. Counted from the
		// frontmatter's end: the parsed body has LF line ends, a CRLF file does not.
		const afterFrontmatter = frontmatter ? doc.raw.slice(frontmatter[0].length) : "";
		const leadingBlank = afterFrontmatter.length - afterFrontmatter.trimStart().length;
		const bodyLine = doc.raw.slice(0, (frontmatter?.[0].length ?? 0) + leadingBlank).split("\n").length;
		return [
			`<skill name="${skill.name}" location="${skill.filePath}">`,
			firstLoadNote(frontmatter ? bodyLine : undefined),
			"",
			skillContextBlock(skill, cwd),
			"",
			doc.body,
			"</skill>",
		].join("\n");
	}

	function readRaw(skill: SkillRecord): string | undefined {
		try {
			return readFileSync(skill.filePath, "utf-8");
		} catch {
			return undefined;
		}
	}

	/**
	 * SKILL.md files (by real path) loaded on the active branch, counting only
	 * entries after its latest compaction: tool loads and delivered bodies. The
	 * scan also moves the delivery scan to the branch's end.
	 */
	function loadedOnBranch(ctx: ExtensionContext): Set<string> {
		const branch = ctx.sessionManager.getBranch();
		const found = new Set<string>();
		for (const { result, input } of toolResultsSinceCompaction(branch)) for (const key of keysLoadedBy(result, input, ctx.cwd)) found.add(key);
		for (const entry of branch.slice(epochStart(branch))) for (const key of deliveredKeys(entry)) found.add(key);
		deliveryTail = branch.at(-1)?.id;
		return found;
	}

	/** Keys of the skills one persisted tool result loaded, by the rules of the live decision. */
	function keysLoadedBy(result: ToolResultMessage, input: Record<string, unknown>, cwd: string): string[] {
		if (result.isError) return [];
		const nested = recordedNestedCalls(result);
		const load = loadedSkill(
			result.toolName,
			input,
			contentText(result.content),
			cwd,
			nested.calls.map((call) => call.input),
			true,
		);
		if (!load) return [];
		// As live: a call that names several SKILL.md files loaded only the skills it showed whole.
		// A record that lost call arguments may hide a name, so it counts the same way.
		const severalNamed = !nested.complete || namesSeveralSkills(result.toolName, input, nested.calls, cwd);
		const keys = load.completeSkills.map(keyOf);
		if (load.skill && (load.complete || !severalNamed)) keys.push(keyOf(load.skill));
		return keys;
	}

	/** Count a load of this result, and remember it until the persisted result confirms it. */
	function markLoaded(toolCallId: string, key: string): void {
		if (loaded.has(key)) return;
		loaded.add(key);
		const keys = unconfirmed.get(toolCallId);
		if (keys) keys.add(key);
		else unconfirmed.set(toolCallId, new Set([key]));
	}

	/**
	 * Remember the text this extension's tool_result handler left on a result
	 * that added a load (its returned content, or the event's content).
	 */
	function noteDelivered(toolCallId: string, content: ToolResultEvent["content"]): void {
		if (unconfirmed.has(toolCallId)) delivered.set(toolCallId, normalizeSkillText(contentText(content)));
	}

	/**
	 * Results are persisted by turn end. A load stays only if its persisted
	 * result is no error and still holds the text this extension delivered
	 * (another extension may add text before or after it): a later extension
	 * can have replaced it (a redaction), and then the next load is the first
	 * again. Only the results of this turn that added a load are checked.
	 */
	function confirmLoads(ctx: ExtensionContext): void {
		if (unconfirmed.size === 0) return;
		const pending = unconfirmed;
		const texts = delivered;
		unconfirmed = new Map();
		delivered = new Map();
		const kept = confirmedResults(ctx, pending, texts);
		for (const [toolCallId, keys] of pending) {
			if (!kept.has(toolCallId)) for (const key of keys) loaded.delete(key);
		}
	}

	/** Ids of the pending results whose persisted copy is no error and still holds the delivered text. */
	function confirmedResults(ctx: ExtensionContext, pending: ReadonlyMap<string, unknown>, texts: ReadonlyMap<string, string>): Set<string> {
		const kept = new Set<string>();
		for (const { result } of toolResultsSinceCompaction(ctx.sessionManager.getBranch())) {
			const text = texts.get(result.toolCallId);
			if (!pending.has(result.toolCallId) || result.isError || text === undefined) continue;
			if (normalizeSkillText(contentText(result.content)).includes(text)) kept.add(result.toolCallId);
		}
		return kept;
	}

	/** Reset for a new session, compaction, or tree navigation: history comes from the branch alone and pending first reads are dropped. */
	function rebuild(ctx: ExtensionContext): void {
		inFlight = new Map();
		waiting = new Map();
		unconfirmed = new Map();
		delivered = new Map();
		loaded = loadedOnBranch(ctx);
		stale = false;
	}

	/** The catalog's membership changed: the next `refreshIfStale` re-reads the branch. */
	function invalidate(): void {
		stale = true;
	}

	/**
	 * Catalog-driven refresh: after the catalog changed, loads of skills it can
	 * now name count. Keeps pending first reads and this run's loads that are
	 * not persisted yet: the session itself did not change, only what the
	 * catalog can name. Does nothing while history is current.
	 */
	function refreshIfStale(ctx: ExtensionContext): void {
		if (!stale) return;
		loaded = new Set([...loaded, ...loadedOnBranch(ctx)]);
		stale = false;
	}

	/** A first `read` of a SKILL.md loses its line range; pi's cap is lifted in `completeResult`. */
	function prepareRead(event: ToolCallEvent, ctx: ExtensionContext): void {
		if (event.toolName !== "read" || !fullFirstSkillReadEnabled()) return;
		const skill = readTarget(event.input, ctx.cwd);
		if (!skill) return;
		syncDeliveries(ctx);
		if (loaded.has(keyOf(skill))) return;
		if (seen(keyOf(skill))) {
			waiting.set(event.toolCallId, skill);
			return;
		}
		inFlight.set(event.toolCallId, skill);
		delete event.input.offset;
		delete event.input.limit;
	}

	/**
	 * Record the load. A first load that is not complete yet gets a
	 * completion; a later load is reported so it stays native. Failed results
	 * never count. `related` holds the calls a codemode script made, which can
	 * name the file the script printed. `severalNamed` (namesSeveralSkills):
	 * the result gets nothing added, so a skill it shows only in part is not
	 * loaded and a later read still completes it.
	 */
	function completeResult(event: ToolResultEvent, ctx: ExtensionContext, related: readonly NestedCall[] = [], severalNamed = false): LoadOutcome {
		const reserved = inFlight.get(event.toolCallId);
		const waited = waiting.get(event.toolCallId);
		inFlight.delete(event.toolCallId);
		waiting.delete(event.toolCallId);
		if (event.isError) return {};

		const firstRead = reserved ?? firstWaitedRead(waited, ctx);
		if (firstRead) return completeFirstRead(event, firstRead);

		const load = loadedSkill(
			event.toolName,
			event.input,
			contentText(event.content),
			ctx.cwd,
			related.map((call) => call.input),
		);
		return load ? loadOutcome(event, ctx, load, severalNamed) : {};
	}

	/** A read that kept its range because another first read was in flight is the first load once that read failed. */
	function firstWaitedRead(waited: SkillRecord | undefined, ctx: ExtensionContext): SkillRecord | undefined {
		if (!waited) return undefined;
		syncDeliveries(ctx);
		return seen(keyOf(waited)) ? undefined : waited;
	}

	/** A first `read` of a SKILL.md: counted, and its text replaced by the whole file unless it already is the file. */
	function completeFirstRead(event: ToolResultEvent, firstRead: SkillRecord): LoadOutcome {
		markLoaded(event.toolCallId, keyOf(firstRead));
		const firstLoads = [firstRead];
		const raw = readRaw(firstRead);
		if (raw === undefined || contentText(event.content) === raw) return { firstLoads };
		// Keep non-text blocks; the whole file replaces pi's (possibly capped) text.
		return {
			completion: {
				content: [{ type: "text", text: raw }, ...event.content.filter((block) => block.type !== "text")],
				details: detailsWithoutTruncation(event.details),
			},
			firstLoads,
		};
	}

	/** The outcome of a result loadedSkill found loads in (completeResult). */
	function loadOutcome(event: ToolResultEvent, ctx: ExtensionContext, load: SkillLoad, severalNamed: boolean): LoadOutcome {
		const { skill, complete, escaped } = load;
		const shownWhole = new Set(load.completeSkills.map(keyOf));
		syncDeliveries(ctx);
		// A parallel first read still in flight makes this one a later load, but not a load that counts:
		// that read can still fail.
		const first = skill !== undefined && !seen(keyOf(skill));
		const firstLoads = markFirstLoads(event.toolCallId, load, first && (complete || !severalNamed));
		const wholeLoads = firstLoads.filter((loadedNow) => shownWhole.has(keyOf(loadedNow)));
		const outcome = { firstLoads, wholeLoads, escaped };
		if (!skill) return outcome;
		if (!first) return { ...outcome, laterLoad: skill };
		if (severalNamed || complete) return outcome;
		return withCompleteBody(event, ctx.cwd, skill, outcome);
	}

	/** Count the result's first loads: its skill when `countsSkill`, then each skill it shows whole that is not loaded yet. */
	function markFirstLoads(toolCallId: string, load: SkillLoad, countsSkill: boolean): SkillRecord[] {
		const firstLoads: SkillRecord[] = [];
		if (load.skill && countsSkill) {
			firstLoads.push(load.skill);
			markLoaded(toolCallId, keyOf(load.skill));
		}
		for (const shown of load.completeSkills) {
			if (seen(keyOf(shown))) continue;
			markLoaded(toolCallId, keyOf(shown));
			firstLoads.push(shown);
		}
		return firstLoads;
	}

	/** A partial first load by a tool other than `read` gets the skill's complete body appended. */
	function withCompleteBody(
		event: ToolResultEvent,
		cwd: string,
		skill: SkillRecord,
		outcome: { firstLoads: SkillRecord[]; wholeLoads: SkillRecord[]; escaped: SkillRecord[] },
	): LoadOutcome {
		if (event.toolName === "read" || !fullFirstSkillReadEnabled()) return outcome;
		const doc = skillDocument(skill.filePath);
		if (!doc) return outcome;
		const { wholeLoads } = outcome;
		return {
			...outcome,
			completion: { content: [...event.content, { type: "text", text: completeBodyBlock(skill, doc, cwd) }] },
			wholeLoads: wholeLoads.some((loadedNow) => keyOf(loadedNow) === keyOf(skill)) ? wholeLoads : [...wholeLoads, skill],
			completed: skill,
		};
	}

	/**
	 * The skills shown whole that the output identifies: a skill whose whole
	 * file, frontmatter included, the output shows names itself; any other
	 * body equal to, or contained in, the body of another skill shown whole
	 * may be only part of that other skill, so it counts as no load at all.
	 */
	function unambiguous(shown: ReadonlyArray<{ skill: SkillRecord; withFrontmatter: boolean }>): SkillRecord[] {
		const bodies = shown.map((entry) => ({ ...entry, body: skillDocument(entry.skill.filePath)?.normalizedBody ?? "" }));
		return bodies
			.filter(
				({ skill, body, withFrontmatter }) =>
					withFrontmatter || (body !== "" && !bodies.some((other) => keyOf(other.skill) !== keyOf(skill) && other.body.includes(body))),
			)
			.map(({ skill }) => skill);
	}

	/** Whether the session has loaded this skill: by a tool, by a delivered body, or by a first read still in flight. */
	function isLoaded(skill: SkillRecord): boolean {
		return seen(keyOf(skill));
	}

	/**
	 * Turn or run end. Calls that were blocked before running never produce a
	 * result: drop them. With the session context, keep only the loads this
	 * turn's persisted results still show (`confirmLoads`).
	 */
	function settle(ctx?: ExtensionContext): void {
		inFlight = new Map();
		waiting = new Map();
		if (ctx) confirmLoads(ctx);
	}

	function clear(): void {
		loaded = new Set();
		inFlight = new Map();
		waiting = new Map();
		unconfirmed = new Map();
		delivered = new Map();
		deliveryTail = undefined;
	}

	return {
		rebuild,
		invalidate,
		refreshIfStale,
		observeDeliveries: syncDeliveries,
		prepareRead,
		completeResult,
		noteDelivered,
		namesSeveralSkills,
		isLoaded,
		settle,
		clear,
	};
}
