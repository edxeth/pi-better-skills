import { statSync } from "node:fs";
import { homedir } from "node:os";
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
 * otherwise the position is unknown (`undefined`), and callers must not
 * judge a relative path there. A `cd`, `pushd`, or `popd` whose target
 * cannot be resolved statically or is not a directory when the guard runs
 * moves a successful run to the unknown cwd: the command may create the
 * directory first (`git clone ... repo; cd repo`). `~`, `$HOME`, and
 * `${HOME}` at the start of an unquoted or double-quoted target, and a bare
 * `cd`, resolve to the home directory. A `cd` after command text that sets
 * HOME or CDPATH, or a CDPATH-searched target while CDPATH is set, is unknown. Redirections (`2>&1`, `>&2`, `<&3`,
 * `&>file`, `&>>file`, `>|file`) are not list or pipeline operators. Subshells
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

type BaseRange = { start: number; base: string | undefined };
type SubshellContext = { atCommandStart: boolean; tick: boolean };
/** Possible chain states: cwd -> bitmask of reachable outcomes (1 = success, 2 = failure). */
type ChainStates = Map<string, number>;
/**
 * A parsed `cd`/`pushd`/`popd` command: its argument (home already
 * expanded), whether it ran bare, and whether its target is unknown
 * statically (expansions, globs, `-`, options, `popd`).
 */
type CdEffect = { arg: string; bare: boolean; dynamic: boolean } | undefined;
type PendingHeredoc = { delimiter: string; stripTabs: boolean };

const SUCCESS = 1;
const FAILURE = 2;
const WORD_STOP = /[\s\n;|&()<>"'`\\]/;
const SEPARATOR = /[\n;|&)`]/;
const UNRESOLVABLE_ARG = /[$`*?<>~]/;
/**
 * The directory `~` and `$HOME` expand to: `$HOME` as the shell sees it,
 * like Node's os.homedir() (Bun's os.homedir() ignores later HOME changes).
 */
const homeDirectory = (): string => process.env.HOME || homedir();
/** The cwd of a state whose directory is not known statically. */
const UNKNOWN = "\0unknown";
const DELIMITER_STOP = /[\s;|&()<>`]/;
/**
 * Command text that assigns, exports, or unsets HOME or CDPATH (also through `env`): a later
 * `cd` resolves with values the guard cannot know. A plain check, not shell evaluation.
 */
const SETS_DIR_VARS = /(?:^|[^\w$])(?:HOME|CDPATH)\+?=|\b(?:export|unset|readonly|declare|typeset|local)\b[^\n;&|]*\b(?:HOME|CDPATH)\b/;
const MAX_TRACKED_CWDS = 5;

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * End of the redirection operator at `i` (`>`, `>>`, `>&`, `>|`, `<`,
 * `<&`, `<>`; heredocs and here-strings are handled by the callers).
 */
function redirectionEnd(command: string, i: number): number {
	const next = command[i + 1];
	if (command[i] === ">") return next === ">" || next === "&" || next === "|" ? i + 2 : i + 1;
	return next === "&" || next === ">" ? i + 2 : i + 1;
}

/**
 * Resolve `cd <dir>` segments of `command` against `cwd`.
 *
 * @returns A lookup returning the effective base directory for any offset of
 * `command` — the proven cwd where one is established, `undefined` where no
 * single cwd is proven; offsets at or before a `cd` argument keep the
 * earlier base.
 */
export function commandBaseLookup(command: string, cwd: string): (offset: number) => string | undefined {
	const ranges: BaseRange[] = [{ start: 0, base: cwd }];
	let lastPushedBase: string | undefined = cwd;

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
		const base = view ?? undefined;
		if (base !== lastPushedBase) {
			ranges.push({ start, base });
			lastPushedBase = base;
		}
	};

	// The proven base for a command about to be scanned: certain only when
	// exactly one cwd executes it.
	const execView = (): string | null =>
		scope.overflowed || scope.exec.length !== 1 || scope.exec[0] === UNKNOWN ? null : scope.exec[0];
	// The proven base for unconditional text after a settle: certain only
	// when all surviving states share one cwd.
	const settledView = (): string | null => {
		if (scope.overflowed || scope.states.size !== 1) return null;
		const only = [...scope.states.keys()][0];
		return only === UNKNOWN ? null : only;
	};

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
		if (cd && !piped) {
			for (const base of scope.exec) {
				const target = cd.dynamic || (!isAbsolute(cd.arg) && base === UNKNOWN)
					? undefined
					: isAbsolute(cd.arg) ? cd.arg : resolve(base, cd.arg);
				if (target === undefined || !isDirectory(target)) {
					// A target that is unknown or missing now may exist when the
					// command runs: success lands in an unknown cwd, failure stays.
					add(base, cd.bare ? FAILURE : SUCCESS | FAILURE);
					add(UNKNOWN, cd.bare ? SUCCESS : SUCCESS | FAILURE);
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
		// An unproven enclosing cwd is unknown inside the subshell too.
		const inner = execView() ?? UNKNOWN;
		scope = {
			states: new Map(),
			exec: [inner],
			listStart: new Map([[inner, SUCCESS | FAILURE]]),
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
			if (command[i + 1] === ">") {
				// `&>file` and `&>>file` redirect; the target scans as a word.
				i += command[i + 2] === ">" ? 3 : 2;
				continue;
			}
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

		const dirCommand = atCommandStart ? /^(cd|pushd|popd)(?=$|[\s;|&()<>`"'])/.exec(command.slice(i, i + 6))?.[1] : undefined;
		if (dirCommand) {
			pushRange(i, execView());
			let j = i + dirCommand.length;
			while (j < length && /[ \t]/.test(command[j])) j++;
			// No argument: `cd` goes home, `pushd` swaps the stack, `popd` pops it.
			let effect: CdEffect = { arg: homeDirectory(), bare: true, dynamic: dirCommand !== "cd" };
			if (j < length && !SEPARATOR.test(command[j]) && command[j] !== "#") {
				let arg = "";
				// Expansions and globs outside single quotes make the target unknown.
				let dynamic = dirCommand === "popd";
				// Reads double-quoted text from just after its opening quote.
				const readDoubleQuoted = () => {
					while (j < length && command[j] !== '"') {
						if (command[j] === "\\") j++;
						if (command[j] === "$" || command[j] === "`") dynamic = true;
						arg += command[j] ?? "";
						j++;
					}
					j++;
				};
				// A leading ~, $HOME, or ${HOME} (unquoted or double-quoted) is the home directory.
				const home = /^(?:~|"?\$HOME|"?\$\{HOME\})(?=$|[\/\s;|&)`"])/.exec(command.slice(j));
				if (home) {
					arg = homeDirectory();
					j += home[0].length;
					if (home[0].startsWith('"')) readDoubleQuoted();
				}
				while (j < length && !SEPARATOR.test(command[j]) && !/[ \t]/.test(command[j])) {
					const c = command[j];
					if (c === "'") {
						j++;
						while (j < length && command[j] !== "'") {
							arg += command[j];
							j++;
						}
						j++;
						continue;
					}
					if (c === '"') {
						j++;
						readDoubleQuoted();
						continue;
					}
					if (c === "\\") {
						arg += command[j + 1] ?? "";
						j += 2;
						continue;
					}
					if (c === "$" && (command[j + 1] === "(" || command[j + 1] === "{")) {
						// A substitution: leave it to the main scan so its scope balances.
						dynamic = true;
						break;
					}
					if (UNRESOLVABLE_ARG.test(c)) dynamic = true;
					arg += c;
					j++;
				}
				if (arg === "" || arg.startsWith("-")) dynamic = true;
				// Bare `cd <arg>` only: trailing words or redirections
				// can fail the command before the cd runs.
				let k = j;
				while (k < length && /[ \t]/.test(command[k])) k++;
				const bare = k >= length || /[\n;|&)`#]/.test(command[k]);
				// An inherited CDPATH applies to a relative target that does not start with ./ or ../.
				if (process.env.CDPATH && !isAbsolute(arg) && !/^\.\.?(?:\/|$)/.test(arg)) dynamic = true;
				effect = { arg, bare, dynamic };
			}
			// HOME or CDPATH changed earlier in this command: the shell's cd target is unknown.
			if (SETS_DIR_VARS.test(command.slice(0, i))) effect = { ...effect, dynamic: true };
			scope.pipelineCd = effect;
			atCommandStart = false;
			scope.awaitingOperand = false;
			i = Math.max(j, i + dirCommand.length);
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
		// A heredoc operator directly after a word is handled at the loop top.
		if (i < length && (command[i] === "<" || command[i] === ">") && !command.startsWith("<<", i)) {
			i = redirectionEnd(command, i);
		}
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
 * One complete shell word of a command, with its rewrite eligibility and
 * whether it sits in a read or execute position (see `readOrExecWords`).
 *
 * `eligible` is true only for a fully plain, unquoted word: no quoted piece
 * (including ANSI-C `$'...'` and locale `$"..."`) and no backslash escape in
 * the word or any enclosing word, and no substitution structure in the word
 * itself. Words are tracked as a tree across nested frames, so a quoted
 * suffix discovered after a substitution (`$(cat x)'') retroactively makes
 * the substitution's inner words ineligible too, while the substitution
 * itself never suppresses them.
 */
export type PlainSpan = { start: number; end: number; eligible: boolean; position: boolean };

/** What a redirection operator makes of the next word. */
type Redirect = "in" | "out" | "data";

type Word = {
	start: number;
	boundary: boolean; // began where a new word may start
	quoted: boolean; // contains a quoted or escaped piece
	sub: boolean; // contains a substitution or parameter expansion
	parent: Word | null;
	cmd: number; // the simple command this word belongs to
	redirect: Redirect | null; // the target of this redirection operator
	fd: boolean; // the file descriptor number before a redirection (`2>`)
};

type SpanFrameKind = "root" | "group" | "tick";
type QuoteFrameKind = "dq" | "loc" | "ansi" | "sq" | "param";
type SpanFrame = {
	kind: SpanFrameKind;
	word: Word | null; // word in progress in this frame
	parentWord: Word | null; // enclosing word this frame's words nest under
	afterSeparator: boolean; // a new word may start at the cursor
	heredocs: PendingHeredoc[];
	cmd: number; // the simple command being scanned in this frame
	pendingRedirect: Redirect | null; // a redirection operator awaiting its target word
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
	return scanShellWords(command).spans;
}

/**
 * The command without its shell comments: a `#` where a new word may start
 * (outside quotes and heredoc bodies, also right after `;`) through the line end.
 */
export function withoutShellComments(command: string): string {
	const { comments } = scanShellWords(command);
	let result = "";
	let cursor = 0;
	for (const { start, end } of comments) {
		result += command.slice(cursor, start);
		cursor = end;
	}
	return result + command.slice(cursor);
}

function scanShellWords(command: string): { spans: PlainSpan[]; comments: Array<{ start: number; end: number }> } {
	const comments: Array<{ start: number; end: number }> = [];
	const words: Array<{ start: number; end: number; word: Word }> = [];
	let commands = 0;
	const frames: Frame[] = [{
		kind: "root",
		word: null,
		parentWord: null,
		afterSeparator: true,
		heredocs: [],
		cmd: ++commands,
		pendingRedirect: null,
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
		const word: Word = {
			start: at, boundary: f.afterSeparator, quoted: false, sub: false, parent: f.parentWord,
			cmd: f.cmd, redirect: f.pendingRedirect, fd: false,
		};
		f.pendingRedirect = null;
		f.word = word;
	};

	// A list or pipeline operator ends the simple command.
	const endCommand = (f: SpanFrame) => {
		f.cmd = ++commands;
		f.pendingRedirect = null;
	};

	// A redirection operator at the cursor: a word directly before it that
	// is all digits names a file descriptor, not an argument.
	const redirect = (f: SpanFrame, kind: Redirect) => {
		if (f.word && !f.word.quoted && !f.word.sub && /^\d+$/.test(command.slice(f.word.start, i))) f.word.fd = true;
		endWord(f, i);
		f.pendingRedirect = kind;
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
				frames.push({ kind: "group", word: null, parentWord: f.word ?? f.parentWord, afterSeparator: true, heredocs: [], cmd: ++commands, pendingRedirect: null });
				i += 2;
				continue;
			}
			if (ch === "$" && command[i + 1] === "{") {
				frames.push({ kind: "param", word: f.word, parentWord: f.parentWord });
				i += 2;
				continue;
			}
			if (ch === "`") {
				frames.push({ kind: "tick", word: null, parentWord: f.word ?? f.parentWord, afterSeparator: true, heredocs: [], cmd: ++commands, pendingRedirect: null });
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
				frames.push({ kind: "group", word: null, parentWord: f.word ?? f.parentWord, afterSeparator: true, heredocs: [], cmd: ++commands, pendingRedirect: null });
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
				else frames.push({ kind: "group", word: null, parentWord: sf.word, afterSeparator: true, heredocs: [], cmd: ++commands, pendingRedirect: null });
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
			frames.push({ kind: "tick", word: null, parentWord: sf.word, afterSeparator: true, heredocs: [], cmd: ++commands, pendingRedirect: null });
			sf.afterSeparator = false;
			i++;
			continue;
		}
		if (ch === "(") {
			endWord(sf, i);
			frames.push({ kind: "group", word: null, parentWord: sf.parentWord, afterSeparator: true, heredocs: [], cmd: ++commands, pendingRedirect: null });
			sf.afterSeparator = false;
			i++;
			continue;
		}
		// A comment starts only where a new word may start; `x\ #` stays a word.
		if (ch === "#" && sf.word === null && sf.afterSeparator) {
			const end = command.indexOf("\n", i);
			comments.push({ start: i, end: end === -1 ? length : end });
			i = end === -1 ? length : end;
			continue;
		}
		if (ch === "\n") {
			endWord(sf, i);
			endCommand(sf);
			i++;
			if (sf.heredocs.length > 0) consumeHeredocBodies(sf);
			sf.afterSeparator = true;
			continue;
		}
		if (ch === "<") {
			if (command[i + 1] === "<" && command[i + 2] === "<") {
				// A here-string is a word: skip the operator and let the
				// operand scan as ordinary word text (data, not a file).
				redirect(sf, "data");
				i += 3;
				sf.afterSeparator = true;
				continue;
			}
			endWord(sf, i);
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
			// `<file` reads; `<&n` and `<>file` are not plain reads.
			redirect(sf, command[i + 1] === "&" || command[i + 1] === ">" ? "out" : "in");
			i = redirectionEnd(command, i);
			sf.afterSeparator = true;
			continue;
		}
		if (ch === ">" || (ch === "&" && command[i + 1] === ">")) {
			// `>`, `>>`, `>&`, `>|`, `&>`, `&>>`: the target is written.
			redirect(sf, "out");
			i = ch === "&" ? i + (command[i + 2] === ">" ? 3 : 2) : redirectionEnd(command, i);
			sf.afterSeparator = true;
			continue;
		}
		if (ch === ";" || ch === "&" || ch === "|") {
			endWord(sf, i);
			endCommand(sf);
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
	const positions = readOrExecWords(command, words);
	return { spans: words.map(({ start, end, word }) => ({ start, end, eligible: eligibleOf(word), position: positions.has(word) })), comments };
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/** Reserved words that start a compound command: the next word is a command word. */
const RESERVED = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);
/** Programs whose arguments name files they read or run (PATTERN_READERS and INTERPRETERS have their own rules). */
const READERS = new Set([
	"cat", "head", "tail", "less", "more", "bat", "nl", "wc", "file", "stat", "ls", "diff", "cmp", "source", ".",
]);
/**
 * Readers whose first positional argument is a pattern or program (data), unless an option
 * gave it (`pattern`). `values`: options that take a separate value (data unless in `files`);
 * `files`: options whose value is a file the program reads; `pairs`: options that take two
 * values; `dataAfter`: options after which every positional is data (jq --args).
 */
type PatternReader = { pattern: string[]; values: string[]; files: string[]; pairs?: string[]; dataAfter?: string[] };
const GREP: PatternReader = {
	pattern: ["-e", "-f", "--regexp", "--file"],
	values: ["-e", "-f", "-m", "-A", "-B", "-C", "-d", "-D", "--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--label"],
	files: ["-f", "--file"],
};
const PATTERN_READERS: Record<string, PatternReader> = {
	grep: GREP,
	egrep: GREP,
	fgrep: GREP,
	rg: {
		...GREP,
		values: [...GREP.values, "-g", "-t", "-T", "-j", "-M", "-r", "--glob", "--iglob", "--type", "--type-not", "--threads", "--max-columns", "--replace", "--type-add"],
	},
	sed: { pattern: ["-e", "-f", "--expression", "--file"], values: ["-e", "-f", "-l", "--expression", "--file", "--line-length"], files: ["-f", "--file"] },
	awk: { pattern: ["-f", "--file"], values: ["-f", "-v", "-F", "--file", "--assign", "--field-separator"], files: ["-f", "--file"] },
	jq: {
		pattern: ["-f", "--from-file"],
		values: ["-f", "-L", "--from-file", "--indent"],
		files: ["-f", "--from-file"],
		pairs: ["--arg", "--argjson", "--slurpfile", "--rawfile"],
		dataAfter: ["--args", "--jsonargs"],
	},
	yq: { pattern: ["--from-file"], values: ["-I", "-p", "-o", "--indent", "--input-format", "--output-format", "--from-file"], files: ["--from-file"] },
};
/**
 * Interpreters: only the script operand (the first positional) is an execute position; the
 * script's arguments are data. `program`: options that supply the program (or an in-place
 * edit, or stdin) instead of a script, after which nothing in the command is a position;
 * `values`: options that take a separate value; `script`: options whose value is the script;
 * `subcommands`: a leading positional after which the next positional is the script; `noScript`:
 * leading positionals that run no script file.
 */
type Interpreter = { program: string[]; values: string[]; script?: string[]; subcommands?: string[]; noScript?: string[] };
const SHELL: Interpreter = { program: ["-c", "-s"], values: ["-o", "-O", "+o", "+O"] };
const INTERPRETERS: Record<string, Interpreter> = {
	bash: SHELL,
	sh: SHELL,
	zsh: SHELL,
	python: { program: ["-c", "-m"], values: ["-W", "-X", "-c", "-m"] },
	python3: { program: ["-c", "-m"], values: ["-W", "-X", "-c", "-m"] },
	node: { program: ["-e", "-p", "--eval", "--print"], values: ["-r", "--require", "--import", "--loader", "-C", "--conditions", "--env-file"] },
	bun: { program: ["-e", "-p", "--eval", "--print"], values: ["-r", "--preload", "--cwd", "--env-file", "--config", "-c"], subcommands: ["run"], noScript: ["x", "test", "install", "add", "remove", "build", "eval"] },
	deno: { program: ["--eval"], values: ["--config", "-c", "--import-map", "-L", "--log-level"], subcommands: ["run"], noScript: ["eval", "repl", "test", "fmt", "lint", "task", "install", "compile"] },
	ruby: { program: ["-e", "-n", "-p", "-i"], values: ["-I", "-r", "-C", "-E", "-e"] },
	perl: { program: ["-e", "-E", "-n", "-p", "-i"], values: ["-I", "-M", "-m", "-e", "-E"] },
	php: { program: ["-r", "-B", "-R", "-F", "-E"], values: ["-c", "-d", "-z", "-r", "-B", "-R", "-F", "-E", "-f"], script: ["-f"] },
};
/** Builtins that only print or test their arguments: they create no file, so their arguments are not created paths. */
const PRINTERS = new Set(["echo", "printf", "test", "[", ":", "true", "false"]);
/** Options whose value names an output: never a position, in either form (`--output=PATH`, `-o PATH`). */
const OUTPUT_OPTIONS = new Set(["o", "out", "output", "outfile", "output-file", "log", "log-file", "save", "write", "dest", "destination", "target"]);

/** A short option cluster (`-ne`, `-C3`): each flag, and the attached value of a value-taking one. */
function shortCluster(word: string, values: readonly string[]): { flags: string[]; valueOption?: string; attached: boolean } {
	const flags: string[] = [];
	for (let index = 1; index < word.length; index++) {
		const flag = "-" + word[index];
		flags.push(flag);
		if (values.includes(flag)) return { flags, valueOption: flag, attached: index + 1 < word.length };
	}
	return { flags, attached: false };
}

/**
 * Positions among the arguments of a pattern reader: the first positional is the pattern
 * unless an option gave one; file-valued option values and the remaining positionals are files.
 */
function patternReaderPositions(spec: PatternReader, args: ReadonlyArray<{ text: string; word: Word }>, positions: Set<Word>): void {
	let patternGiven = false;
	let optionsEnded = false;
	let dataOnly = false;
	const files: Word[] = [];
	const operands: Word[] = [];
	for (let index = 0; index < args.length; index++) {
		const { text, word } = args[index]!;
		if (!optionsEnded && text === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && text.startsWith("-") && text.length > 1) {
			let option: string;
			let attached: boolean;
			if (text.startsWith("--")) {
				option = text.split("=")[0]!;
				attached = text.includes("=");
			} else {
				const cluster = shortCluster(text, spec.values);
				if (cluster.flags.some((flag) => spec.pattern.includes(flag))) patternGiven = true;
				option = cluster.valueOption ?? "";
				attached = cluster.attached;
			}
			if (spec.pattern.includes(option)) patternGiven = true;
			if (spec.dataAfter?.includes(option)) dataOnly = true;
			if (spec.pairs?.includes(option)) {
				index += 2;
				continue;
			}
			if (!spec.values.includes(option)) continue;
			if (attached) {
				// `--file=x` keeps its word; an attached short value (`-fx`) is no plain path token.
				if (spec.files.includes(option) && text.startsWith("--")) files.push(word);
				continue;
			}
			const value = args[index + 1];
			if (value && spec.files.includes(option)) files.push(value.word);
			index++;
			continue;
		}
		operands.push(word);
		if (dataOnly && operands.length > 1) operands.pop();
	}
	for (const word of files) positions.add(word);
	for (const word of patternGiven ? operands : operands.slice(1)) positions.add(word);
}

/**
 * Positions among the arguments of an interpreter: its script operand only. A program given
 * by an option (or an in-place edit) leaves the command without positions.
 */
function interpreterPositions(spec: Interpreter, args: ReadonlyArray<{ text: string; word: Word }>, positions: Set<Word>): void {
	let subcommandSeen = false;
	for (let index = 0; index < args.length; index++) {
		const { text, word } = args[index]!;
		if (text === "--") {
			const next = args[index + 1];
			if (next) positions.add(next.word);
			return;
		}
		if ((text.startsWith("-") || text.startsWith("+")) && text.length > 1) {
			let option: string;
			let attached: boolean;
			let programGiven: boolean;
			if (text.startsWith("--")) {
				option = text.split("=")[0]!;
				attached = text.includes("=");
				programGiven = spec.program.includes(option);
			} else {
				const cluster = shortCluster(text, spec.values);
				programGiven = cluster.flags.some((flag) => spec.program.includes(flag)) || spec.program.includes(text.slice(0, 2));
				option = cluster.valueOption ?? "";
				attached = cluster.attached;
			}
			if (programGiven) return;
			if (!spec.values.includes(option)) continue;
			if (!attached) {
				const value = args[index + 1];
				if (value && spec.script?.includes(option)) positions.add(value.word);
				if (spec.script?.includes(option)) return;
				index++;
			}
			continue;
		}
		if (!subcommandSeen && spec.noScript?.includes(text)) return;
		if (!subcommandSeen && spec.subcommands?.includes(text)) {
			subcommandSeen = true;
			continue;
		}
		positions.add(word);
		return;
	}
}

/** Whether an option word names an output (OUTPUT_OPTIONS), and whether its value is attached (`--output=x`). */
function outputOption(text: string): { attached: boolean } | undefined {
	if (!text.startsWith("-") || text.length < 2) return undefined;
	const name = text.replace(/^--?/, "").split("=")[0]!;
	return OUTPUT_OPTIONS.has(name) ? { attached: text.includes("=") } : undefined;
}
/** Programs that read every argument except the last (the destination). */
const COPIERS = new Set(["cp", "install", "rsync"]);
/**
 * Wrappers that run the command after them: options that take a separate
 * value, options that change the directory or skip the run (stop), leading
 * positional operands (`timeout`'s duration), and `NAME=value` words.
 */
type Wrapper = { values?: string[]; stop?: string[]; positional?: number; assignments?: boolean };
const WRAPPERS: Record<string, Wrapper> = {
	sudo: { values: ["-u", "-g", "-p", "-C", "-h", "-r", "-t", "-T", "-U"], stop: ["-i", "-s", "-D", "--login", "--shell", "--chdir"] },
	env: { values: ["-u", "--unset"], stop: ["-C", "--chdir", "-S", "--split-string"], assignments: true },
	time: {},
	nice: { values: ["-n"] },
	nohup: {},
	command: { stop: ["-v", "-V"] },
	exec: { values: ["-a"] },
	timeout: { values: ["-s", "-k", "--signal", "--kill-after"], positional: 1 },
	xargs: { values: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a"] },
};

/**
 * The words in a read or execute position: a simple command's command word
 * (after leading assignments, reserved words, and the WRAPPERS), every
 * argument of a READERS program, the file operands of a PATTERN_READERS
 * program (none for an in-place edit), the script operand of an INTERPRETERS
 * program, every argument but the last of a COPIERS program, and `<file`
 * targets. Output redirection targets, here-string operands, the values of
 * output options (OUTPUT_OPTIONS), and the arguments of any other program
 * are not positions. A path the command creates before it reads it (an
 * output redirection target, an argument of another program, a copy's
 * destination, earlier in the text) is not a position at the later read.
 *
 * A simple command is the word run between list, pipeline, and newline
 * operators, `(`/`)`, and substitution bounds; reserved words other than
 * RESERVED (`for`, `case`, `function`, `[[`) are not understood, so the
 * words after them are never positions.
 */
function readOrExecWords(command: string, words: Array<{ start: number; end: number; word: Word }>): Set<Word> {
	const positions = new Set<Word>();
	// Words that may create the file they name, with their offsets (extra C).
	const created: Array<{ text: string; start: number }> = [];
	const byCommand = new Map<number, Array<{ text: string; word: Word; start: number }>>();
	for (const { start, end, word } of words) {
		if (word.redirect === "in") positions.add(word);
		if (word.redirect === "out") created.push({ text: command.slice(start, end), start });
		if (word.redirect !== null || word.fd) continue;
		const argv = byCommand.get(word.cmd) ?? [];
		argv.push({ text: command.slice(start, end), word, start });
		byCommand.set(word.cmd, argv);
	}
	for (const argv of byCommand.values()) {
		// Words are recorded when they end: nested words can come first.
		argv.sort((a, b) => a.start - b.start);
		let k = 0;
		while (k < argv.length && ASSIGNMENT.test(argv[k].text)) k++;
		let stopped = false;
		while (k < argv.length && !stopped) {
			const name = argv[k].text;
			if (RESERVED.has(name)) {
				k++;
				continue;
			}
			const wrapper = WRAPPERS[name];
			if (!wrapper) break;
			k++;
			let positional = wrapper.positional ?? 0;
			while (k < argv.length) {
				const word = argv[k].text;
				if (wrapper.assignments && ASSIGNMENT.test(word)) k++;
				else if (word.startsWith("-") && word.length > 1) {
					const option = word.split("=")[0];
					if (wrapper.stop?.includes(option)) {
						stopped = true;
						break;
					}
					k += wrapper.values?.includes(word) ? 2 : 1;
				} else if (positional > 0) {
					positional--;
					k++;
				} else break;
			}
		}
		if (stopped || k >= argv.length) continue;
		positions.add(argv[k].word);
		const program = argv[k].text.slice(argv[k].text.lastIndexOf("/") + 1);
		// Output option values are never positions (extra B).
		const args: typeof argv = [];
		for (let index = k + 1; index < argv.length; index++) {
			const output = outputOption(argv[index]!.text);
			if (output) {
				if (!output.attached) index++;
				continue;
			}
			args.push(argv[index]!);
		}
		const pattern = PATTERN_READERS[program];
		const interpreter = INTERPRETERS[program];
		if (pattern) {
			const inPlace = (program === "sed" && args.some(({ text }) => /^-[A-Za-z]*i/.test(text) || text.startsWith("--in-place"))) ||
				(program === "awk" && args.some(({ text }, index) => /^-i(?:inplace)?$/.test(text) && (text === "-iinplace" || args[index + 1]?.text === "inplace")));
			if (!inPlace) patternReaderPositions(pattern, args, positions);
		} else if (interpreter) {
			interpreterPositions(interpreter, args, positions);
		} else if (READERS.has(program)) {
			for (const arg of args) positions.add(arg.word);
		} else if (COPIERS.has(program)) {
			for (const arg of args.slice(0, -1)) positions.add(arg.word);
			const destination = args.at(-1);
			if (destination) created.push(destination);
		} else if (!PRINTERS.has(program)) {
			for (const arg of argv.slice(k + 1)) created.push(arg);
		}
	}
	// Extra C: a later occurrence of a path the command may have created is not rewritten.
	const pathOf = (text: string) => text.slice(text.lastIndexOf("=") + 1).replace(/^\.\//, "");
	for (const { start, end, word } of words) {
		if (!positions.has(word)) continue;
		const path = pathOf(command.slice(start, end));
		if (created.some((earlier) => earlier.start < start && pathOf(earlier.text) === path)) positions.delete(word);
	}
	return positions;
}

/**
 * Whether a rewrite token occupying `[start, end)` may be rewritten: it must
 * cover one complete eligible word in a read or execute position, or its suffix after `=` (the sibling
 * rewrite pass supports assignment and option values). A token that
 * is another fragment of a longer word — a quoted prefix or suffix, an escape, a
 * substitution, a line continuation — belongs to partly structured data and
 * must pass through unrevised.
 */
export function isRewritableToken(command: string, spans: PlainSpan[], start: number, end: number): boolean {
	return spans.some((span) => span.eligible && span.position && span.end === end &&
		(span.start === start || (span.start < start && command[start - 1] === "=")));
}
