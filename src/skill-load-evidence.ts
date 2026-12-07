import type { SkillDocument } from "./skill-catalog";

/**
 * Tool-agnostic evidence that a tool result shows part of a SKILL.md. Tools
 * differ in how they name files (plain paths, notebook code, computed paths)
 * and in which part of long output they keep (head, a window, or only the
 * tail). Output content is the one signal every tool shares, so evidence is
 * a run of consecutive file lines found in the output, wherever it starts.
 *
 * Lines are compared trimmed; blank lines are skipped on both sides. A leading
 * line-number prefix (cat -n, nl, grep -n with its `12-text` context lines, numbered read tools, `12 text`)
 * is also tolerated: such a line matches as printed or without its prefix,
 * so a file line that itself starts with a number still matches as printed.
 * Output that serializes text as escaped string literals (JSON, nested JSON,
 * single-quoted reprs) is also matched after decoding. Hash-
 * anchored or otherwise reformatted lines are not recognized.
 */

/** A run shorter than this is too weak to call a load (a grep hit, a quoted rule). */
const MIN_RUN_LINES = 3;
/** Runs of short structural lines (---, ```, }) are not evidence. */
const MIN_RUN_CHARS = 40;
/**
 * The longer run that a call needs when it does not name this skill and so rests on its output alone: three lines of
 * common Markdown (a heading, a table header and its separator) appear in many files that are not this skill.
 */
const UNNAMED_MIN_RUN_LINES = 6;
const UNNAMED_MIN_RUN_CHARS = 200;
/** `12:text`, `12\ttext`, `12 text`, `12|text`, `12→text`, and grep's context form `12-text`. */
const LINE_NUMBER_PREFIX = /^\d+[\t:|→\s-]\s*/;
/** A bare number: a numbered blank line (cat -n) or a real line holding only a number. */
const BARE_NUMBER = /^\d+$/;

type LineIndex = { lines: string[]; positions: Map<string, number[]>; bodyStart: number };
/**
 * `head`: a run long enough for a call that does not name this skill (six
 * lines, 200 characters) starts at the file's first non-blank line or at the
 * body's first non-blank line: the output shows the file's own start.
 * `strong`: the run is long enough to call a load at all; a complete body
 * shorter than that is evidence only for a call that names this skill's file.
 * `plain`: the output as printed, not only a decoded escaped string, shows a
 * strong run or the whole body.
 * `withFrontmatter`: one run covers the whole file, frontmatter included, so
 * the output names the skill by its own `name:` line.
 */
type LoadEvidence = { lines: number; complete: boolean; head: boolean; strong: boolean; plain: boolean; withFrontmatter: boolean };

const indexCache = new WeakMap<SkillDocument, LineIndex>();

function nonBlankLines(text: string): string[] {
	return text
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

/** Cached per parsed document, which skillDocument re-creates when the file changes. */
function lineIndex(doc: SkillDocument): LineIndex {
	const cached = indexCache.get(doc);
	if (cached) return cached;
	const lines = nonBlankLines(doc.raw);
	const positions = new Map<string, number[]>();
	lines.forEach((line, index) => {
		const list = positions.get(line);
		if (list) list.push(index);
		else positions.set(line, [index]);
	});
	// The body is the file's suffix after the frontmatter.
	const index = { lines, positions, bodyStart: lines.length - nonBlankLines(doc.body).length };
	indexCache.set(doc, index);
	return index;
}

function outputLineKeys(line: string): string[] {
	const trimmed = line.trim();
	if (!trimmed) return [];
	const unnumbered = trimmed.replace(LINE_NUMBER_PREFIX, "");
	return unnumbered && unnumbered !== trimmed ? [trimmed, unnumbered] : [trimmed];
}

/** `start`: the file line the run starts on; `from`: where its first output line sits, in the unit the caller passes. */
type Run = { length: number; chars: number; start: number; from: number };

/** Output lines as match keys; blank lines dropped. Split once, then test every skill. */
type OutputLines = string[][];

function outputLines(text: string): OutputLines {
	return text
		.split("\n")
		.map(outputLineKeys)
		.filter((keys) => keys.length > 0);
}

/** One decode per nesting level: JSON inside a JSON string needs two. */
const MAX_DECODE_DEPTH = 2;
const SIMPLE_ESCAPES: Record<string, string> = { n: "\n", r: "\r", t: "\t", b: "\b", f: "\f", "0": "\0" };

function unescapeLiteral(body: string): string {
	return body.replace(/\\(u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|.)/g, (_match, code: string) => {
		if (code.length > 1) return String.fromCharCode(parseInt(code.slice(1), 16));
		return SIMPLE_ESCAPES[code] ?? code;
	});
}

/**
 * Contents of every double- or single-quoted literal that holds at least one
 * escape (the outer literal of double-encoded JSON holds only \\n and \").
 * A literal ends at its closing quote or, unterminated, at the line end.
 * Linear: an unterminated quote kind cannot close later on the same line,
 * so that kind is skipped until the next line (a regex here backtracks).
 */
function decodeLiterals(text: string): string | undefined {
	const decoded: string[] = [];
	// Per quote kind: false while it can still open a literal on this line.
	const skipped = new Map([
		['"', false],
		["'", false],
	]);
	let i = 0;
	while (i < text.length) {
		const char = text[i]!;
		if (char === "\n") {
			for (const quote of skipped.keys()) skipped.set(quote, false);
			i++;
			continue;
		}
		if (skipped.get(char) !== false) {
			i++;
			continue;
		}
		const literal = scanLiteral(text, i);
		if (!literal.closed) {
			skipped.set(char, true);
			i++;
			continue;
		}
		if (literal.escaped) decoded.push(unescapeLiteral(text.slice(i + 1, literal.end)));
		i = literal.end + 1;
	}
	return decoded.length > 0 ? decoded.join("\n") : undefined;
}

/**
 * The literal whose quote sits at `open`: `end` is its closing quote when
 * `closed`, else the line or text end; `escaped`: it holds a backslash escape.
 */
function scanLiteral(text: string, open: number): { end: number; closed: boolean; escaped: boolean } {
	const quote = text[open];
	let j = open + 1;
	let escaped = false;
	while (j < text.length && text[j] !== quote && text[j] !== "\n") {
		if (text[j] === "\\") {
			escaped = true;
			j++;
		}
		j++;
	}
	return { end: j, closed: j < text.length && text[j] === quote, escaped };
}

/**
 * The output as match views: the text as printed, then the decoded contents
 * of escaped string literals, once per nesting level. Each view is matched on
 * its own, so a run never joins raw and decoded lines.
 */
export function outputViews(text: string): OutputLines[] {
	const views = [outputLines(text)];
	let current = text;
	for (let depth = 0; depth < MAX_DECODE_DEPTH && current.includes("\\"); depth++) {
		const decoded = decodeLiterals(current);
		if (decoded === undefined) break;
		views.push(outputLines(decoded));
		current = decoded;
	}
	return views;
}

const isStrong = (run: Run | undefined): run is Run => run !== undefined && run.length >= MIN_RUN_LINES && run.chars >= MIN_RUN_CHARS;
const isLong = (run: Run): boolean => run.length >= UNNAMED_MIN_RUN_LINES && run.chars >= UNNAMED_MIN_RUN_CHARS;
/** More lines wins; of two runs with as many lines, the one with more characters (so a run that meets the character threshold). */
const longer = (run: Run, than: Run | undefined): boolean => !than || run.length > than.length || (run.length === than.length && run.chars > than.chars);

/**
 * The longest run of consecutive file lines in any output view, and whether
 * one run covers the whole body through the file's last line. Undefined when
 * the longest run is too weak to count as a load and covers no whole body.
 */
export function skillLoadEvidence(doc: SkillDocument, views: OutputLines[]): LoadEvidence | undefined {
	let best: Run | undefined;
	let complete = false;
	let plain = false;
	let withFrontmatter = false;
	let head = false;
	for (const [index, view] of views.entries()) {
		const found = longestRun(lineIndex(doc), view);
		if (found.best && longer(found.best, best)) best = found.best;
		complete ||= found.complete;
		withFrontmatter ||= found.withFrontmatter;
		head ||= found.head;
		if (index === 0) plain = found.complete || isStrong(found.best);
	}
	const strong = isStrong(best);
	if (!best || (!strong && !complete)) return undefined;
	return { lines: best.length, complete, head, strong, plain, withFrontmatter };
}

/** Whether any output view shows at least one non-blank line of the file; `worded`: one that holds a letter or a digit. */
export function showsFileLine(doc: SkillDocument, views: OutputLines[], worded = false): boolean {
	const { positions } = lineIndex(doc);
	return views.some((view) => view.some((keys) => keys.some((key) => positions.has(key) && (!worded || /[\p{L}\p{N}]/u.test(key)))));
}

/**
 * The character range of one text that this skill's file supplied, or
 * undefined when none can be told apart from the text around it: the whole
 * file or its body as one exact substring, or else the longest strong run of
 * whole lines that equal consecutive file lines (blank lines inside the run
 * included). Text outside the range is someone else's output.
 */
export function ownedSpan(doc: SkillDocument, text: string): { start: number; end: number } | undefined {
	for (const exact of [doc.raw.trim(), doc.body.trim()]) {
		const at = exact ? text.indexOf(exact) : -1;
		if (at >= 0) return { start: at, end: at + exact.length };
	}
	const index = lineIndex(doc);
	let previous = new Map<number, Run>();
	let best: (Run & { to: number }) | undefined;
	let offset = 0;
	for (const line of text.split("\n")) {
		const lineStart = offset;
		offset += line.length + 1;
		const keys = outputLineKeys(line);
		if (keys.length === 0) continue;
		const current = extendRuns(index, keys, previous, lineStart);
		for (const run of current.values()) if (longer(run, best)) best = { ...run, to: lineStart + line.length };
		previous = current;
	}
	return isStrong(best) ? { start: best.from, end: best.to } : undefined;
}

/**
 * The runs that end on one output line, by the file position of that line:
 * each file line that equals one of its keys extends the run that ended on
 * the file line before it in `previous`, or starts a run at `from`.
 */
function extendRuns(index: LineIndex, keys: string[], previous: Map<number, Run>, from: number): Map<number, Run> {
	const current = new Map<number, Run>();
	for (const key of keys) {
		for (const position of index.positions.get(key) ?? []) {
			if (current.has(position)) continue;
			const before = previous.get(position - 1);
			const chars = index.lines[position]!.length;
			current.set(
				position,
				before
					? { length: before.length + 1, chars: before.chars + chars, start: before.start, from: before.from }
					: { length: 1, chars, start: position, from },
			);
		}
	}
	return current;
}

type RunSummary = { best: Run | undefined; complete: boolean; withFrontmatter: boolean; head: boolean };

/** Whether a run starts at the file's or the body's first line and is long enough to rest on output alone. */
const showsFileStart = (index: LineIndex, run: Run): boolean => (run.start === 0 || run.start === index.bodyStart) && isLong(run);

/** Fold one run that ends on file line `position` into the summary. */
function recordRun(summary: RunSummary, index: LineIndex, position: number, run: Run): void {
	if (longer(run, summary.best)) summary.best = run;
	if (showsFileStart(index, run)) summary.head = true;
	if (position !== index.lines.length - 1) return;
	if (run.start <= index.bodyStart) summary.complete = true;
	if (run.start === 0 && index.bodyStart > 0) summary.withFrontmatter = true;
}

function longestRun(index: LineIndex, output: OutputLines): RunSummary {
	const summary: RunSummary = { best: undefined, complete: false, withFrontmatter: false, head: false };
	let previous = new Map<number, Run>();
	for (const [line, keys] of output.entries()) {
		const current = extendRuns(index, keys, previous, line);
		for (const [position, run] of current) recordRun(summary, index, position, run);
		// A bare number may be a numbered blank line (cat -n), which must not
		// break a run, or a real file line, which may extend one: keep both.
		if (BARE_NUMBER.test(keys[0]!)) {
			for (const [position, run] of previous) if (!current.has(position)) current.set(position, run);
		}
		previous = current;
	}
	return summary;
}
