import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";

/**
 * Effective working directory for each offset of a shell command, driven by
 * `cd <dir>` segments. The command rewriter uses this so an already-correct
 * command such as `cd <skill_dir> && scripts/exa.sh` is not mistaken for a
 * workspace-relative reference and blocked.
 *
 * The scan is static, bounded, and conservative. Each AND-OR chain tracks
 * the set of possible `(cwd, outcome)` states: joins select which states
 * execute the next command, a bare `cd` moves each executing state to its
 * own resolution of the target (relative targets resolve per state), and any
 * other command leaves cwds with unknown outcomes. A position gets an
 * inferred base only when every state reaching it agrees on one cwd;
 * otherwise the position maps to the session cwd, so callers fall back to
 * the exact pre-existing behavior. Subshells
 * (`(...)`, `$(...)`, backticks) save the complete enclosing state —
 * including command position and pending heredocs — and start an independent
 * one that inherits uncertainty rather than inventing a cwd. Quotes,
 * escapes, and comments hide their content; a newline (or comment) directly
 * after `&&`/`||` is a continuation, not a list boundary. Heredoc bodies are
 * data: the operator line keeps scanning (delimiters are quote-aware words
 * bounded by operators), and each scope consumes its own pending bodies at
 * the newline that ends its command line. `<<<` here-strings are not
 * heredocs. State tracking that overflows its cap turns the whole scope
 * unproven rather than inventing certainty.
 *
 * Residual, accepted: a bare `cd <dir>` whose target exists and is a
 * directory is assumed to succeed; only permission or filesystem races
 * between the stat and the run defeat it.
 */

type BaseRange = { start: number; base: string };
type SubshellContext = { atCommandStart: boolean; tick: boolean };
/** Possible chain states: cwd -> bitmask of reachable outcomes (1 = success, 2 = failure). */
type ChainStates = Map<string, number>;
/** A parsed `cd` command: its argument, and whether it ran bare. */
type CdEffect = { arg: string; bare: boolean } | undefined;
type PendingHeredoc = { delimiter: string; stripTabs: boolean };

const SUCCESS = 1;
const FAILURE = 2;
const WORD_STOP = /[\s\n;|&()<>"'`\\]/;
const SEPARATOR = /[\n;|&)`]/;
const UNRESOLVABLE_ARG = /[$`*?<>~]/;
const DELIMITER_STOP = /[\s;|&()<>`]/;
const MAX_TRACKED_CWDS = 5;

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Resolve `cd <dir>` segments of `command` against `cwd`.
 *
 * @returns A lookup returning the effective base directory for any offset of
 * `command` — the proven cwd where one is established, the session `cwd`
 * where no single cwd is proven (legacy behavior); offsets at or before a
 * `cd` argument keep the earlier base.
 */
export function commandBaseLookup(command: string, cwd: string): (offset: number) => string {
	const ranges: BaseRange[] = [{ start: 0, base: cwd }];
	let lastPushedBase: string | null = cwd;

	// One Scope per subshell nesting level; the top level starts with `cwd`.
	// `states` carries only join-skipped states (empty at chain start);
	// `exec` lists the cwds that execute the command being scanned;
	// `listStart` snapshots states for foreground restoration at `&`;
	// `awaitingOperand` keeps a chain open across continuation newlines and
	// comments; `overflowed` marks tracking as exhausted (everything unproven);
	// `heredocs` are the bodies pending on this scope's current command line.
	type Scope = {
		states: ChainStates;
		exec: string[];
		listStart: ChainStates;
		awaitingOperand: boolean;
		overflowed: boolean;
		pipelinePiped: boolean;
		pipelineCd: CdEffect;
		pipelineConst: number | undefined;
		heredocs: PendingHeredoc[];
	};
	const scopes: Scope[] = [];
	let scope: Scope = {
		states: new Map(),
		exec: [cwd],
		listStart: new Map([[cwd, SUCCESS | FAILURE]]),
		awaitingOperand: false,
		overflowed: false,
		pipelinePiped: false,
		pipelineCd: undefined,
		pipelineConst: undefined,
		heredocs: [],
	};
	const subshells: SubshellContext[] = [];
	let atCommandStart = true;
	const length = command.length;
	let i = 0;

	const pushRange = (start: number, view: string | null) => {
		const base = view ?? cwd;
		if (base !== lastPushedBase) {
			ranges.push({ start, base });
			lastPushedBase = base;
		}
	};

	// The proven base for a command about to be scanned: certain only when
	// exactly one cwd executes it.
	const execView = (): string | null =>
		scope.overflowed || scope.exec.length !== 1 ? null : scope.exec[0];
	// The proven base for unconditional text after a settle: certain only
	// when all surviving states share one cwd.
	const settledView = (): string | null =>
		scope.overflowed || scope.states.size !== 1 ? null : [...scope.states.keys()][0];

	const capStates = () => {
		if (scope.states.size > MAX_TRACKED_CWDS) scope.overflowed = true;
	};

	// Apply the just-completed command to its executing states and merge the
	// join-skipped states already carried in `scope.states`. Command-local
	// effect state clears even when nothing executes (dead branch).
	const finalizeCommand = () => {
		const cd = scope.pipelineCd;
		const piped = scope.pipelinePiped;
		const constant = scope.pipelineConst;
		scope.pipelineCd = undefined;
		scope.pipelinePiped = false;
		scope.pipelineConst = undefined;
		if (scope.exec.length === 0 || scope.overflowed) return;
		const merged: ChainStates = new Map(scope.states);
		const add = (base: string, outcomes: number) => {
			merged.set(base, (merged.get(base) ?? 0) | outcomes);
		};
		if (cd && !piped && !UNRESOLVABLE_ARG.test(cd.arg) && cd.arg !== "-" && cd.arg !== "") {
			for (const base of scope.exec) {
				const target = isAbsolute(cd.arg) ? cd.arg : resolve(base, cd.arg);
				if (!isDirectory(target)) {
					// A cd that cannot run fails and leaves the cwd unchanged.
					add(base, cd.bare ? FAILURE : SUCCESS | FAILURE);
					continue;
				}
				if (cd.bare) add(target, SUCCESS);
				else {
					// Redirections or extra words may fail it first: both cwds stay.
					add(base, SUCCESS | FAILURE);
					add(target, SUCCESS | FAILURE);
				}
			}
		} else if (constant !== undefined && !piped) {
			// The constant builtins `true`, `:`, and `false` pin the outcome.
			for (const base of scope.exec) add(base, constant);
		} else {
			for (const base of scope.exec) add(base, SUCCESS | FAILURE);
		}
		scope.states = merged;
		capStates();
	};

	/** Select the states that execute the next command after a logical join. */
	const joinChain = (branch: number) => {
		finalizeCommand();
		const executing: string[] = [];
		const carried: ChainStates = new Map();
		for (const [base, outcomes] of scope.states) {
			if (outcomes & branch) executing.push(base);
			const rest = outcomes & ~branch;
			if (rest) carried.set(base, rest);
		}
		scope.states = carried;
		scope.exec = executing;
		scope.awaitingOperand = true;
	};

	// Settle the end of a `;`/newline list (or restore the foreground after
	// a background `&`): unconditional text follows.
	const settleListBoundary = (start: number, restore: ChainStates | undefined) => {
		finalizeCommand();
		if (restore) scope.states = new Map(restore);
		const view = settledView();
		scope.listStart = new Map(scope.states);
		scope.exec = [...scope.states.keys()];
		scope.states = new Map();
		scope.awaitingOperand = false;
		pushRange(start, view);
	};

	// Consume the bodies of this scope's pending heredocs, starting at the
	// current position (just past the newline that ends the header line).
	const consumeHeredocBodies = () => {
		for (const heredoc of scope.heredocs) {
			while (i < length) {
				let lineEnd = command.indexOf("\n", i);
				if (lineEnd === -1) lineEnd = length;
				const line = heredoc.stripTabs
					? command.slice(i, lineEnd).replace(/^\t+/, "")
					: command.slice(i, lineEnd);
				i = lineEnd + 1;
				if (line === heredoc.delimiter) break;
			}
		}
		scope.heredocs = [];
	};

	const openScope = (tick: boolean) => {
		subshells.push({ atCommandStart, tick });
		scopes.push(scope);
		const inner = execView();
		scope = {
			states: new Map(),
			exec: inner === null ? [] : [inner],
			listStart: inner === null ? new Map() : new Map([[inner, SUCCESS | FAILURE]]),
			awaitingOperand: false,
			overflowed: false,
			pipelinePiped: false,
			pipelineCd: undefined,
			pipelineConst: undefined,
			heredocs: [],
		};
	};

	const closeScope = () => {
		const marker = subshells.pop();
		const outer = scopes.pop();
		if (outer) {
			// Heredocs pending on the closing scope still start at the next
			// physical newline, which belongs to the enclosing scope.
			if (scope.heredocs.length > 0) {
				outer.heredocs.push(...scope.heredocs.splice(0, 4 - outer.heredocs.length));
			}
			scope = outer;
			if (marker) atCommandStart = marker.atCommandStart;
			// Publish the enclosing command's view immediately: no later word
			// may be relied on to repair the range.
			pushRange(i + 1, execView());
		}
	};

	while (i < length) {
		const ch = command[i];

		// Quoted regions hide separators. A quote that starts a command still
		// publishes that command's view and consumes a pending join operand.
		if (ch === "'" || ch === '"') {
			if (atCommandStart) {
				pushRange(i, execView());
				atCommandStart = false;
				scope.awaitingOperand = false;
			}
			if (ch === "'") {
				const end = command.indexOf("'", i + 1);
				i = end === -1 ? length : end + 1;
			} else {
				i++;
				while (i < length && command[i] !== '"') {
					if (command[i] === "\\") i++;
					i++;
				}
				i++;
			}
			continue;
		}
		if (ch === "\\") {
			i += 2;
			continue;
		}
		if (ch === "#" && (i === 0 || /[\s\n;|&()]/.test(command[i - 1]))) {
			// A comment after a logical operator is a continuation.
			if (!scope.awaitingOperand) settleListBoundary(i, undefined);
			const end = command.indexOf("\n", i);
			i = end === -1 ? length : end;
			continue;
		}

		if (ch === "$" && command[i + 1] === "(") {
			openScope(false);
			i += 2;
			atCommandStart = true;
			continue;
		}
		if (ch === "(") {
			openScope(false);
			i++;
			atCommandStart = true;
			continue;
		}
		if (ch === "`") {
			if (subshells[subshells.length - 1]?.tick) {
				closeScope();
				i++;
				continue;
			}
			openScope(true);
			i++;
			atCommandStart = true;
			continue;
		}
		if (ch === ")") {
			// Unbalanced inside a backtick region: treat as a stray character.
			if (!subshells[subshells.length - 1]?.tick) closeScope();
			i++;
			continue;
		}

		if (ch === "\n") {
			i++;
			// A pending heredoc body starts at the next physical newline, even
			// when the logical chain still awaits its operand; that data line
			// is not a command.
			if (scope.heredocs.length > 0) {
				if (!scope.awaitingOperand) settleListBoundary(i, undefined);
				consumeHeredocBodies();
			} else if (!scope.awaitingOperand) {
				settleListBoundary(i, undefined);
			}
			atCommandStart = true;
			continue;
		}
		if (ch === ";") {
			i++;
			settleListBoundary(i, undefined);
			atCommandStart = true;
			continue;
		}
		if (ch === "&") {
			if (command[i + 1] === "&") {
				i += 2;
				joinChain(SUCCESS);
			} else {
				// An asynchronous list runs in a subshell: the foreground
				// keeps the states the list started with.
				i++;
				settleListBoundary(i, scope.listStart);
			}
			atCommandStart = true;
			continue;
		}
		if (ch === "|") {
			if (command[i + 1] === "|") {
				i += 2;
				joinChain(FAILURE);
			} else {
				// Pipeline stages run in subshells; a cd anywhere in the
				// pipeline cannot leak to following commands, and only the last
				// stage's outcome is observable. `|&` is one pipeline operator.
				i += command[i + 1] === "&" ? 2 : 1;
				scope.pipelinePiped = true;
				scope.pipelineCd = undefined;
				scope.pipelineConst = undefined;
			}
			atCommandStart = true;
			continue;
		}

		// A here-string is a word, not a heredoc: keep scanning normally.
		if (ch === "<" && command[i + 1] === "<" && command[i + 2] === "<") {
			i += 3;
			continue;
		}
		// Heredoc: remember the delimiter as a quote-aware word bounded by
		// operators, keep scanning the header line (it can carry joins and
		// more commands), and skip the body at the boundary newline.
		if (ch === "<" && command[i + 1] === "<") {
			i += 2;
			const stripTabs = command[i] === "-";
			if (stripTabs) i++;
			while (i < length && /[ \t]/.test(command[i])) i++;
			let delimiter = "";
			while (i < length) {
				const c = command[i];
				if (c === "'" || c === '"') {
						i++;
					while (i < length && command[i] !== c) {
							delimiter += command[i];
							i++;
						}
						i++;
						continue;
					}
				if (c === "\\") {
					delimiter += command[i + 1] ?? "";
					i += 2;
					continue;
					}
				if (DELIMITER_STOP.test(c) || /\s/.test(c)) break;
				delimiter += c;
				i++;
			}
			if (scope.heredocs.length < 4) scope.heredocs.push({ delimiter, stripTabs });
			continue;
		}

		if (/\s/.test(ch)) {
			i++;
			continue;
		}

		if (
			atCommandStart &&
			command.startsWith("cd", i) &&
			(command[i + 2] === undefined || /[\s\n;|&()<>`"']/.test(command[i + 2]))
		) {
			pushRange(i, execView());
			let j = i + 2;
			while (j < length && /[ \t]/.test(command[j])) j++;
			if (j < length && !SEPARATOR.test(command[j])) {
				let arg = "";
				while (j < length && !SEPARATOR.test(command[j]) && !/[ \t]/.test(command[j])) {
					const c = command[j];
					if (c === "'" || c === '"') {
						j++;
						while (j < length && command[j] !== c) {
							arg += command[j];
							j++;
						}
						j++;
						continue;
					}
					if (c === "\\") {
						arg += command[j + 1] ?? "";
						j += 2;
						continue;
					}
					arg += c;
					j++;
				}
				if (arg !== "") {
					// Bare `cd <arg>` only: trailing words or redirections
					// can fail the command before the cd runs.
					let k = j;
					while (k < length && /[ \t]/.test(command[k])) k++;
					const bare = k >= length || /[\n;|&)`#]/.test(command[k]);
					scope.pipelineCd = { arg, bare };
				}
			}
			atCommandStart = false;
			scope.awaitingOperand = false;
			i = Math.max(j, i + 2);
			continue;
		}

		// Plain word (or redirection target), then a single stray
		// redirection character if it stopped the word.
		const wasCommandStart = atCommandStart;
		if (wasCommandStart) {
			pushRange(i, execView());
			atCommandStart = false;
			scope.awaitingOperand = false;
		}
		const wordStart = i;
		while (i < length && !WORD_STOP.test(command[i])) i++;
		if (wasCommandStart) {
			const word = command.slice(wordStart, i);
			// Pin a constant only for a complete literal builtin word followed
			// by a boundary, whose remaining command text cannot fail it
			// (no redirections, quotes, or expansions before the separator).
			const bounded = i >= length || /[\s\n;|&)`]/.test(command[i]);
			if (bounded && (word === "true" || word === ":" || word === "false")) {
				let j = i;
				while (j < length && !/[\n;|&)`]/.test(command[j])) j++;
				const tail = command.slice(i, j);
				if (!/[<>"'`$\\]/.test(tail)) {
						scope.pipelineConst = word === "false" ? FAILURE : SUCCESS;
					}
			}
		}
		if (i < length && (command[i] === "<" || command[i] === ">")) i++;
	}

	return (offset: number) => {
		let low = 0;
		let high = ranges.length - 1;
		while (low < high) {
			const mid = (low + high + 1) >> 1;
			if (ranges[mid].start <= offset) low = mid;
			else high = mid - 1;
		}
		return ranges[low].base;
	};
}

/**
 * One complete shell word of a command, with its rewrite eligibility.
 *
 * `eligible` is true only for a fully plain, unquoted word: no quoted piece
 * (including ANSI-C `$'...'` and locale `$"..."`) and no backslash escape in
 * the word or any enclosing word, and no substitution structure in the word
 * itself. Words are tracked as a tree across nested frames, so a quoted
 * suffix discovered after a substitution (`$(cat x)'') retroactively makes
 * the substitution's inner words ineligible too, while the substitution
 * itself never suppresses them.
 */
export type PlainSpan = { start: number; end: number; eligible: boolean };

type Word = {
	start: number;
	boundary: boolean; // began where a new word may start
	quoted: boolean; // contains a quoted or escaped piece
	sub: boolean; // contains a substitution or parameter expansion
	parent: Word | null;
};

type SpanFrameKind = "root" | "group" | "tick";
type QuoteFrameKind = "dq" | "loc" | "ansi" | "sq" | "param";
type SpanFrame = {
	kind: SpanFrameKind;
	word: Word | null; // word in progress in this frame
	parentWord: Word | null; // enclosing word this frame's words nest under
	afterSeparator: boolean; // a new word may start at the cursor
	heredocs: PendingHeredoc[];
};
type QuoteFrame = {
	kind: QuoteFrameKind;
	word: Word | null;
	parentWord: Word | null;
};
type Frame = SpanFrame | QuoteFrame;

const isSpanFrame = (frame: Frame): frame is SpanFrame =>
	frame.kind === "root" || frame.kind === "group" || frame.kind === "tick";

/**
 * Classify every complete shell word in `command` for the command rewriter.
 *
 * The scan walks a frame stack. Command-text frames (root, `(...)`/`$(...)`
 * groups, backtick regions) own words: a word starts at a boundary and ends
 * at whitespace, an operator, or the frame's close. Quote frames
 * (single, double, locale, ANSI-C, `${...}` parameter expansion) are data
 * inside the enclosing word: they quote it and find their own true ends,
 * including nested substitutions and quotes, so the enclosing scan resumes
 * at the real boundary. Words nest as a tree across frames: quoting or
 * escaping anywhere in a word (or an enclosing word, whenever discovered)
 * makes the whole word and everything nested under it ineligible, while a
 * substitution alone never does — `$(cat references/guide.md)` still
 * corrects its inner operand, and `$(cat references/guide.md)''` stays
 * untouched. Heredoc bodies and comments are data; a `#` starts a comment
 * only where a new word may start, so `x\ #` stays a word.
 * Backslash-newline is a line continuation: zero-width, it preserves word
 * and boundary state.
 *
 * Like commandBaseLookup, this is a bounded static scan sharing its lexical
 * conventions, not a complete shell lexer: other expansions (`$var`, globs,
 * `~`) are ordinary word content, and degenerate input (unterminated quotes,
 * stray closers) marks at most its own remainder.
 */
export function plainWordSpans(command: string): PlainSpan[] {
	const words: Array<{ start: number; end: number; word: Word }> = [];
	const frames: Frame[] = [{
		kind: "root",
		word: null,
		parentWord: null,
		afterSeparator: true,
		heredocs: [],
	}];
	const length = command.length;
	let i = 0;

	const frame = (): Frame => frames[frames.length - 1];
	// SAFETY: Called only after all quote-frame branches have continued the loop.
	const spanFrame = (): SpanFrame => frame() as SpanFrame;

	// A word is rewritable only when nothing in it or around it quoted or
	// escaped the text, and it carries no substitution structure itself.
	const eligibleOf = (word: Word): boolean => {
		if (word.sub) return false;
		for (let w: Word | null = word; w; w = w.parent) if (w.quoted) return false;
		return word.boundary;
	};

	const markQuoted = (word: Word) => {
		word.quoted = true;
	};

	const endWord = (f: SpanFrame, end: number) => {
		if (f.word) {
			words.push({ start: f.word.start, end, word: f.word });
			f.word = null;
		}
	};

	const startWord = (f: SpanFrame, at: number) => {
		const word: Word = { start: at, boundary: f.afterSeparator, quoted: false, sub: false, parent: f.parentWord };
		f.word = word;
	};

	// Consume this frame's pending heredoc bodies from the cursor (just past
	// the newline that ends the header line) to each delimiter line.
	const consumeHeredocBodies = (f: SpanFrame) => {
		for (const heredoc of f.heredocs) {
			while (i < length) {
				let lineEnd = command.indexOf("\n", i);
				if (lineEnd === -1) lineEnd = length;
				const line = heredoc.stripTabs
					? command.slice(i, lineEnd).replace(/^\t+/, "")
					: command.slice(i, lineEnd);
				i = lineEnd + 1;
				if (line === heredoc.delimiter) break;
			}
		}
		f.heredocs = [];
	};

	while (i < length) {
		const f = frame();
		const ch = command[i];

		if (f.kind === "sq") {
			if (ch === "'") frames.pop();
			i++;
			continue;
		}
		if (f.kind === "ansi") {
			// Backslash escapes stay inside ANSI-C text, so \' does not close it.
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === "'") frames.pop();
			i++;
			continue;
		}
		if (f.kind === "dq" || f.kind === "loc") {
			if (ch === "\\") {
				i += 2;
				continue;
			}
			if (ch === '"') {
				frames.pop();
				i++;
				continue;
			}
			if (ch === "$" && command[i + 1] === "(") {
				frames.push({ kind: "group", word: null, parentWord: f.word ?? f.parentWord, afterSeparator: true, heredocs: [] });
				i += 2;
				continue;
			}
			if (ch === "$" && command[i + 1] === "{") {
				frames.push({ kind: "param", word: f.word, parentWord: f.parentWord });
				i += 2;
				continue;
			}
			if (ch === "`") {
				frames.push({ kind: "tick", word: null, parentWord: f.word ?? f.parentWord, afterSeparator: true, heredocs: [] });
				i++;
				continue;
			}
			i++;
			continue;
		}
		if (f.kind === "param") {
			if (ch === "}") {
				frames.pop();
				i++;
				continue;
			}
			if (ch === "'") {
				if (f.word) markQuoted(f.word);
				frames.push({ kind: "sq", word: f.word, parentWord: f.parentWord });
				i++;
				continue;
			}
			if (ch === '"') {
				if (f.word) markQuoted(f.word);
				frames.push({ kind: "dq", word: f.word, parentWord: f.parentWord });
				i++;
				continue;
			}
			if (ch === "$" && command[i + 1] === "(") {
				frames.push({ kind: "group", word: null, parentWord: f.word ?? f.parentWord, afterSeparator: true, heredocs: [] });
				i += 2;
				continue;
			}
			if (ch === "$" && command[i + 1] === "{") {
				frames.push({ kind: "param", word: f.word, parentWord: f.parentWord });
				i += 2;
				continue;
			}
			if (ch === "\\") {
				i += 2;
				continue;
			}
			i++;
			continue;
		}

		// Command text: root, group, or backtick region.
		const sf = spanFrame();
		if (f.kind === "tick") {
			if (ch === "`") {
				endWord(sf, i);
				frames.pop();
				i++;
				continue;
			}
			if (ch === ")") {
				// Unbalanced inside a backtick region: it breaks the word like
				// an operator, but closes nothing and never starts a new word.
				endWord(sf, i);
				sf.afterSeparator = false;
				i++;
				continue;
			}
		} else if (ch === ")") {
			endWord(sf, i);
			if (f.kind === "group") {
				frames.pop();
				// Heredocs pending here still start at the enclosing command
				// frame's next newline.
				const pending = sf.heredocs;
				if (pending.length > 0) {
					sf.heredocs = [];
					for (let k = frames.length - 1; k >= 0; k--) {
						const outer = frames[k];
						if (isSpanFrame(outer)) {
							const room = Math.max(0, 4 - outer.heredocs.length);
							outer.heredocs.push(...pending.splice(0, room));
							if (pending.length === 0) break;
						}
					}
				}
				if (isSpanFrame(frame())) spanFrame().afterSeparator = false;
			} else {
				// An unbalanced closer is word-breaking but pops nothing.
				sf.afterSeparator = false;
			}
			i++;
			continue;
		}

		if (ch === "'" || ch === '"') {
			if (sf.word === null) startWord(sf, i);
			markQuoted(sf.word);
			frames.push({ kind: ch === "'" ? "sq" : "dq", word: sf.word, parentWord: sf.parentWord });
			i++;
			continue;
		}
		if (ch === "$") {
			const next = command[i + 1];
			if (next === "'" || next === '"') {
				if (sf.word === null) startWord(sf, i);
				markQuoted(sf.word);
				frames.push({ kind: next === "'" ? "ansi" : "loc", word: sf.word, parentWord: sf.parentWord });
				i += 2;
				continue;
			}
			if (next === "{" || next === "(") {
				// A substitution or parameter expansion is structure, not
				// quoting: the enclosing word stays open around it and its
				// contents inherit only actual quoting. The word itself is
				// not plain anymore, so no token can rewrite around the
				// region.
				if (sf.word === null) startWord(sf, i);
				sf.word.sub = true;
				if (next === "{") frames.push({ kind: "param", word: sf.word, parentWord: sf.parentWord });
				else frames.push({ kind: "group", word: null, parentWord: sf.word, afterSeparator: true, heredocs: [] });
				sf.afterSeparator = false;
				i += 2;
				continue;
			}
			if (sf.word === null) startWord(sf, i);
			i++;
			continue;
		}
		if (ch === "`") {
			// Like a substitution: structure inside the word, not a quote.
			if (sf.word === null) startWord(sf, i);
			sf.word.sub = true;
			frames.push({ kind: "tick", word: null, parentWord: sf.word, afterSeparator: true, heredocs: [] });
			sf.afterSeparator = false;
			i++;
			continue;
		}
		if (ch === "(") {
			endWord(sf, i);
			frames.push({ kind: "group", word: null, parentWord: sf.parentWord, afterSeparator: true, heredocs: [] });
			sf.afterSeparator = false;
			i++;
			continue;
		}
		// A comment starts only where a new word may start; `x\ #` stays a word.
		if (ch === "#" && sf.word === null && sf.afterSeparator) {
			const end = command.indexOf("\n", i);
			i = end === -1 ? length : end;
			continue;
		}
		if (ch === "\n") {
			endWord(sf, i);
			i++;
			if (sf.heredocs.length > 0) consumeHeredocBodies(sf);
			sf.afterSeparator = true;
			continue;
		}
		if (ch === "<") {
			endWord(sf, i);
			if (command[i + 1] === "<" && command[i + 2] === "<") {
				// A here-string is a word: skip the operator and let the
				// operand scan as ordinary word text.
				i += 3;
				sf.afterSeparator = true;
				continue;
			}
			if (command[i + 1] === "<") {
				// Heredoc: remember the delimiter as a quote-aware word bounded
				// by operators; the body is data consumed at the boundary
				// newline. The header line keeps scanning (it can carry joins
				// and more commands).
				i += 2;
				const stripTabs = command[i] === "-";
				if (stripTabs) i++;
				while (i < length && /[ \t]/.test(command[i])) i++;
				let delimiter = "";
				while (i < length) {
					const c = command[i];
					if (c === "'" || c === '"') {
						i++;
						while (i < length && command[i] !== c) {
							delimiter += command[i];
							i++;
						}
						i++;
						continue;
					}
					if (c === "\\") {
						delimiter += command[i + 1] ?? "";
						i += 2;
						continue;
					}
					if (DELIMITER_STOP.test(c) || /\s/.test(c)) break;
					delimiter += c;
					i++;
				}
				if (sf.heredocs.length < 4) sf.heredocs.push({ delimiter, stripTabs });
				sf.afterSeparator = true;
				continue;
			}
			i++;
			sf.afterSeparator = true;
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|" || ch === ">") {
			endWord(sf, i);
			i += command[i + 1] === ch || (ch === "|" && command[i + 1] === "&") ? 2 : 1;
			sf.afterSeparator = true;
			continue;
		}
		if (/\s/.test(ch)) {
			endWord(sf, i);
			i++;
			sf.afterSeparator = true;
			continue;
		}
		if (ch === "\\") {
			if (command[i + 1] === "\n") {
				// Line continuation: bash removes the pair before word
				// splitting, so word and boundary state carry across it.
				i += 2;
				continue;
			}
			if (sf.word === null) startWord(sf, i);
			markQuoted(sf.word);
			i += 2;
			continue;
		}

		// Plain word content.
		if (sf.word === null) startWord(sf, i);
		i++;
	}
	// Emit the words still open at end of input, innermost first.
	for (let k = frames.length - 1; k >= 0; k--) {
		const f = frames[k];
		if (isSpanFrame(f)) endWord(f, length);
	}
	// Decide only after every enclosing word is complete: a late quote suffix
	// must also protect words inside an earlier substitution.
	return words.map(({ start, end, word }) => ({ start, end, eligible: eligibleOf(word) }));
}

/**
 * Whether a rewrite token occupying `[start, end)` may be rewritten: it must
 * cover one complete eligible word or its suffix after `=` (the sibling
 * rewrite pass supports assignment and option values). A token that
 * is another fragment of a longer word — a quoted prefix or suffix, an escape, a
 * substitution, a line continuation — belongs to partly structured data and
 * must pass through unrevised.
 */
export function isRewritableToken(command: string, spans: PlainSpan[], start: number, end: number): boolean {
	return spans.some((span) => span.eligible && span.end === end &&
		(span.start === start || (span.start < start && command[start - 1] === "=")));
}
