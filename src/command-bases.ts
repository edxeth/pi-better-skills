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
 * `cd`, resolve to the home directory. A home-relative or relative `cd` after
 * command text that names HOME or CDPATH (other than `$HOME`/`${HOME}`), or a
 * CDPATH-searched target while CDPATH is set, is unknown. Redirections (`2>&1`, `>&2`, `<&3`,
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
 * The word HOME or CDPATH other than the expansions `$HOME`/`${HOME}` (`HOME=`, `read HOME`,
 * `export`, `unset`, `declare`, ...): the command may change them, so a later home-relative or
 * relative `cd` resolves with values the guard cannot know. A plain check, not shell evaluation.
 */
const MENTIONS_DIR_VARS = /(?<![\w$])(?<!\$\{)(?:HOME|CDPATH)(?!\w)/;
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
	const execView = (): string | null => (scope.overflowed || scope.exec.length !== 1 || scope.exec[0] === UNKNOWN ? null : scope.exec[0]);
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
				const target = cd.dynamic || (!isAbsolute(cd.arg) && base === UNKNOWN) ? undefined : isAbsolute(cd.arg) ? cd.arg : resolve(base, cd.arg);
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
				const line = heredoc.stripTabs ? command.slice(i, lineEnd).replace(/^\t+/, "") : command.slice(i, lineEnd);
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
			let homeRelative = true;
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
				const home = /^(?:~|"?\$HOME|"?\$\{HOME\})(?=$|[/\s;|&)`"])/.exec(command.slice(j));
				homeRelative = Boolean(home);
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
			// HOME or CDPATH named earlier in this command: a home-relative or relative target is unknown.
			if ((homeRelative || !isAbsolute(effect.arg)) && MENTIONS_DIR_VARS.test(command.slice(0, i))) effect = { ...effect, dynamic: true };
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
 * One complete shell word of a command, with its rewrite eligibility,
 * whether it sits in a read or execute position, and whether it is a script
 * word that must itself be rewritten before any token of the command line
 * may be (see `readOrExecWords`). In a command line the guard does not
 * understand as a whole, no word is a position.
 *
 * `eligible` is true only for a fully plain, unquoted word: no quoted piece
 * (including ANSI-C `$'...'` and locale `$"..."`) and no backslash escape in
 * the word or any enclosing word, and no substitution structure in the word
 * itself. Words are tracked as a tree across nested frames, so a quoted
 * suffix discovered after a substitution (`$(cat x)'') retroactively makes
 * the substitution's inner words ineligible too, while the substitution
 * itself never suppresses them.
 */
type PlainSpan = { start: number; end: number; eligible: boolean; position: boolean; script: boolean };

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

const isSpanFrame = (frame: Frame): frame is SpanFrame => frame.kind === "root" || frame.kind === "group" || frame.kind === "tick";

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
	const frames: Frame[] = [
		{
			kind: "root",
			word: null,
			parentWord: null,
			afterSeparator: true,
			heredocs: [],
			cmd: ++commands,
			pendingRedirect: null,
		},
	];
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

	const startWord = (f: SpanFrame, at: number): Word => {
		const word: Word = {
			start: at,
			boundary: f.afterSeparator,
			quoted: false,
			sub: false,
			parent: f.parentWord,
			cmd: f.cmd,
			redirect: f.pendingRedirect,
			fd: false,
		};
		f.pendingRedirect = null;
		f.word = word;
		return word;
	};
	// The word in progress in this frame, started here when none is open.
	const openWord = (f: SpanFrame, at: number): Word => f.word ?? startWord(f, at);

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
				const line = heredoc.stripTabs ? command.slice(i, lineEnd).replace(/^\t+/, "") : command.slice(i, lineEnd);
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
				frames.push({
					kind: "group",
					word: null,
					parentWord: f.word ?? f.parentWord,
					afterSeparator: true,
					heredocs: [],
					cmd: ++commands,
					pendingRedirect: null,
				});
				i += 2;
				continue;
			}
			if (ch === "$" && command[i + 1] === "{") {
				frames.push({ kind: "param", word: f.word, parentWord: f.parentWord });
				i += 2;
				continue;
			}
			if (ch === "`") {
				frames.push({
					kind: "tick",
					word: null,
					parentWord: f.word ?? f.parentWord,
					afterSeparator: true,
					heredocs: [],
					cmd: ++commands,
					pendingRedirect: null,
				});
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
				frames.push({
					kind: "group",
					word: null,
					parentWord: f.word ?? f.parentWord,
					afterSeparator: true,
					heredocs: [],
					cmd: ++commands,
					pendingRedirect: null,
				});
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
			markQuoted(openWord(sf, i));
			frames.push({ kind: ch === "'" ? "sq" : "dq", word: sf.word, parentWord: sf.parentWord });
			i++;
			continue;
		}
		if (ch === "$") {
			const next = command[i + 1];
			if (next === "'" || next === '"') {
				markQuoted(openWord(sf, i));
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
				openWord(sf, i).sub = true;
				if (next === "{") frames.push({ kind: "param", word: sf.word, parentWord: sf.parentWord });
				else frames.push({ kind: "group", word: null, parentWord: sf.word, afterSeparator: true, heredocs: [], cmd: ++commands, pendingRedirect: null });
				sf.afterSeparator = false;
				i += 2;
				continue;
			}
			openWord(sf, i);
			i++;
			continue;
		}
		if (ch === "`") {
			// Like a substitution: structure inside the word, not a quote.
			openWord(sf, i).sub = true;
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
			markQuoted(openWord(sf, i));
			i += 2;
			continue;
		}

		// Plain word content.
		openWord(sf, i);
		i++;
	}
	// Emit the words still open at end of input, innermost first.
	for (let k = frames.length - 1; k >= 0; k--) {
		const f = frames[k];
		if (isSpanFrame(f)) endWord(f, length);
	}
	// Decide only after every enclosing word is complete: a late quote suffix
	// must also protect words inside an earlier substitution.
	const { positions, scripts, understood } = readOrExecWords(command, words);
	return {
		spans: words.map(({ start, end, word }) => ({
			start,
			end,
			eligible: eligibleOf(word),
			position: understood && positions.has(word),
			script: understood && scripts.has(word),
		})),
		comments,
	};
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/** Reserved words that start a compound command: the next word is a command word. */
const RESERVED = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{"]);
/** Reserved words that close a compound command: a simple command of their own, with no arguments. */
const CLOSERS = new Set(["fi", "done", "}"]);
/**
 * Programs whose every non-option argument is a file they read. They cannot write files,
 * so an option they have that the guard does not know is harmless.
 */
const READERS = new Set(["cat", "head", "tail", "bat", "nl", "wc", "file", "stat", "ls", "diff", "cmp"]);
/** `test` and `[`: their file operands are read positions. */
const TESTS = new Set(["test", "["]);
/** Operators that make `test` compare strings or numbers: its operands are data then. */
const TEST_COMPARISONS = /^(?:=|==|!=|-eq|-ne|-lt|-le|-gt|-ge)$/;
/**
 * Pure filters and harmless builtins: no argument of theirs is rewritten, and they write no
 * file operand, so they do not stop the rest of the line from being rewritten.
 */
const FILTERS = new Set([
	"cd",
	"pushd",
	"popd",
	"echo",
	"printf",
	"true",
	"false",
	":",
	"pwd",
	"sleep",
	"date",
	"sort",
	"uniq",
	"cut",
	"tr",
	"rev",
	"tac",
	"column",
	"fold",
	"paste",
	"basename",
	"dirname",
	"realpath",
	"sha256sum",
	"md5sum",
	"base64",
	"xxd",
	"od",
	"env",
	"export",
	"set",
	"unset",
]);
/** Filters that can write a named output (`sort -o`, `uniq IN OUT`, `xxd IN OUT`): an expanded argument may name a skill file. */
const WRITING_FILTERS = new Set(["sort", "uniq", "xxd"]);
/** Text whose value the guard cannot know: an expansion or substitution. */
const EXPANSION = /[$`]/;
/** An output redirection target that is not a plain word: an expansion, a glob, or a brace or tilde form. */
const UNPLAIN_TARGET = /[$`*?[\]{}~]/;
/**
 * The options the guard knows for a tool whose arguments it may rewrite. `flags` take no
 * value; `values` take one that is data; `files` take one that is a file the tool reads;
 * `pattern` options give the pattern or program (so no positional is one); `pairs` take
 * two data values. Any other option, an in-place form included, leaves every token of the
 * simple command as written.
 */
type OptionTable = { flags: string[]; values?: string[]; files?: string[]; pattern?: string[]; pairs?: string[] };
const GREP: OptionTable = {
	flags: [
		"-i",
		"-v",
		"-n",
		"-l",
		"-L",
		"-c",
		"-o",
		"-q",
		"-s",
		"-r",
		"-R",
		"-h",
		"-H",
		"-w",
		"-x",
		"-E",
		"-F",
		"-G",
		"-P",
		"-a",
		"-I",
		"--ignore-case",
		"--invert-match",
		"--line-number",
		"--files-with-matches",
		"--files-without-match",
		"--count",
		"--only-matching",
		"--quiet",
		"--silent",
		"--no-messages",
		"--recursive",
		"--dereference-recursive",
		"--no-filename",
		"--with-filename",
		"--word-regexp",
		"--line-regexp",
		"--extended-regexp",
		"--fixed-strings",
		"--basic-regexp",
		"--perl-regexp",
		"--text",
	],
	values: ["-e", "-m", "-A", "-B", "-C", "--regexp", "--max-count", "--after-context", "--before-context", "--context"],
	files: ["-f", "--file"],
	pattern: ["-e", "-f", "--regexp", "--file"],
};
/** Tools whose first positional is the pattern or program unless an option gave it. */
const PATTERN_TOOLS: Record<string, OptionTable> = {
	grep: GREP,
	egrep: GREP,
	fgrep: GREP,
	rg: {
		flags: [
			"-i",
			"-v",
			"-n",
			"-N",
			"-l",
			"-c",
			"-o",
			"-q",
			"-w",
			"-x",
			"-F",
			"-P",
			"-s",
			"-S",
			"-u",
			"-H",
			"-I",
			"-U",
			"--ignore-case",
			"--invert-match",
			"--line-number",
			"--no-line-number",
			"--files-with-matches",
			"--count",
			"--only-matching",
			"--quiet",
			"--word-regexp",
			"--line-regexp",
			"--fixed-strings",
			"--case-sensitive",
			"--smart-case",
			"--hidden",
			"--no-ignore",
			"--with-filename",
			"--no-filename",
			"--multiline",
			"--follow",
			"--no-heading",
			"--heading",
		],
		values: [
			"-e",
			"-m",
			"-A",
			"-B",
			"-C",
			"-g",
			"-t",
			"-T",
			"--regexp",
			"--max-count",
			"--after-context",
			"--before-context",
			"--context",
			"--glob",
			"--iglob",
			"--type",
			"--type-not",
		],
		files: ["-f", "--file"],
		pattern: ["-e", "-f", "--regexp", "--file"],
	},
	sed: {
		flags: ["-n", "-E", "-r", "-s", "-u", "-z", "--quiet", "--silent", "--regexp-extended", "--separate", "--unbuffered", "--null-data", "--posix", "--debug"],
		values: ["-e", "--expression"],
		files: ["-f", "--file"],
		pattern: ["-e", "-f", "--expression", "--file"],
	},
	jq: {
		flags: [
			"-r",
			"-j",
			"-c",
			"-n",
			"-e",
			"-s",
			"-S",
			"-C",
			"-M",
			"-a",
			"-R",
			"--raw-output",
			"--join-output",
			"--compact-output",
			"--null-input",
			"--exit-status",
			"--slurp",
			"--sort-keys",
			"--color-output",
			"--monochrome-output",
			"--ascii-output",
			"--raw-input",
			"--tab",
		],
		values: ["--indent"],
		files: ["-f", "--from-file"],
		pattern: ["-f", "--from-file"],
		pairs: ["--arg", "--argjson"],
	},
};
/** cp reads every operand but the last; any option outside these flags rewrites nothing. */
const CP: OptionTable = { flags: ["-r", "-R", "-a", "-p", "-f", "-v", "-n"] };
/**
 * Interpreters: only the script operand is an execute position, and only when every word
 * between the interpreter and the script is one of its harmless leading flags (`flags`, a
 * cluster of these letters; `pipefail`: `-o pipefail`) or, first, one of its `words`.
 * Anything else (`-c`, `-e`, `-m`, `-i`, `-p`, an unknown option) rewrites nothing.
 */
type Interpreter = { flags?: RegExp; pipefail?: boolean; words?: string[] };
const SHELL: Interpreter = { flags: /^-[eulxn]+$/, pipefail: true };
const PYTHON: Interpreter = { flags: /^-[uBOEsS]+$/ };
/** `source` and `.` run their script operand like an interpreter; later arguments are data. */
const INTERPRETERS: Record<string, Interpreter> = {
	bash: SHELL,
	sh: SHELL,
	zsh: SHELL,
	python: PYTHON,
	python3: PYTHON,
	node: {},
	bun: { words: ["run"] },
	source: {},
	".": {},
};
/** Builtins that only print their arguments: they create no file, so their arguments are not created paths. */
const PRINTERS = new Set(["echo", "printf", ":", "true", "false"]);
/** Options whose value names an output: never a position of a reader, in either form (`--output=PATH`, `-o PATH`). */
const OUTPUT_OPTIONS = new Set(["o", "out", "output", "outfile", "output-file", "log", "log-file", "save", "write", "dest", "destination", "target"]);

type Arg = { text: string; word: Word; start: number };

/**
 * A tool's arguments read by its option table: the positionals, the words of file-valued
 * options, and whether an option gave the pattern. Undefined when an option is not in the
 * table: nothing about the command is proven then.
 */
function scanOptions(table: OptionTable, args: readonly Arg[]): { operands: Word[]; files: Word[]; patternGiven: boolean } | undefined {
	const valued = (option: string) => Boolean(table.values?.includes(option) || table.files?.includes(option));
	const operands: Word[] = [];
	const files: Word[] = [];
	let patternGiven = false;
	let optionsEnded = false;
	for (let index = 0; index < args.length; index++) {
		const { text, word } = args[index]!;
		if (optionsEnded || !text.startsWith("-") || text === "-") {
			operands.push(word);
			continue;
		}
		if (text === "--") {
			optionsEnded = true;
			continue;
		}
		let option = "";
		let attached = false;
		if (text.startsWith("--")) {
			option = text.split("=")[0]!;
			attached = text.includes("=");
			if (table.flags.includes(option) && !attached) continue;
			if (!valued(option) && !table.pairs?.includes(option)) return undefined;
		} else {
			// A short cluster (`-rn`, `-C3`): flags, then at most one value-taking option.
			for (let at = 1; at < text.length; at++) {
				const flag = "-" + text[at];
				if (table.flags.includes(flag)) continue;
				if (!valued(flag)) return undefined;
				option = flag;
				attached = at + 1 < text.length;
				break;
			}
			if (!option) continue;
		}
		if (table.pattern?.includes(option)) patternGiven = true;
		if (table.pairs?.includes(option)) {
			if (attached) return undefined;
			index += 2;
			continue;
		}
		if (attached) {
			// `--file=x` keeps its word (the part after = can be rewritten); `-fx` is no plain path token.
			if (table.files?.includes(option) && text.startsWith("--")) files.push(word);
			continue;
		}
		const value = args[index + 1];
		if (value && table.files?.includes(option)) files.push(value.word);
		index++;
	}
	return { operands, files, patternGiven };
}

/**
 * The index of an interpreter's script operand, when only harmless leading words come before
 * it. `-o pipefail` may also close a flag cluster (`-euo pipefail`).
 */
function interpreterScript(spec: Interpreter, args: readonly Arg[]): number | undefined {
	let index = 0;
	while (index < args.length) {
		const text = args[index]!.text;
		if (spec.flags?.test(text) || (index === 0 && spec.words?.includes(text))) index++;
		else if (spec.pipefail && /^-[eulxn]*o$/.test(text) && args[index + 1]?.text === "pipefail") index += 2;
		else break;
	}
	const script = args[index];
	return script && !/^[-+]/.test(script.text) ? index : undefined;
}

/** Whether an option word names an output (OUTPUT_OPTIONS), and whether its value is attached (`--output=x`). */
function outputOption(text: string): { attached: boolean } | undefined {
	if (!text.startsWith("-") || text.length < 2) return undefined;
	const name = text.replace(/^--?/, "").split("=")[0]!;
	return OUTPUT_OPTIONS.has(name) ? { attached: text.includes("=") } : undefined;
}

/**
 * What one simple command's arguments are: its read or execute positions, its script operand,
 * and the file operands of `test`/`[` (positions only where the line also reads or runs that path).
 */
type Reading = { files: Word[]; script?: Word; tested?: Word[] };

/**
 * The read or execute positions among one simple command's arguments, or undefined when
 * the command has a form the guard does not know, or one that may write a file the line
 * names through an expansion: then no token of the whole command line may be rewritten.
 * `created` receives the arguments that may name a file the command creates.
 */
function argumentPositions(program: string, args: readonly Arg[], created: Array<{ text: string; start: number }>): Reading | undefined {
	const tool = PATTERN_TOOLS[program];
	if (tool) {
		// A sed script can write (`w FILE`) or run commands (`e`): an expanded one may name a skill file.
		if (program === "sed" && args.some(({ text }) => EXPANSION.test(text))) return undefined;
		const scan = scanOptions(tool, args);
		if (!scan) return undefined;
		return { files: [...scan.files, ...(scan.patternGiven ? scan.operands : scan.operands.slice(1))] };
	}
	if (program === "cp") {
		const scan = scanOptions(CP, args);
		const destination = args.at(-1);
		// An expanded destination may name a skill file.
		if (!scan || !destination || UNPLAIN_TARGET.test(destination.text)) return undefined;
		created.push(destination);
		return { files: scan.operands.slice(0, -1) };
	}
	const interpreter = INTERPRETERS[program];
	if (interpreter) {
		const index = interpreterScript(interpreter, args);
		if (index === undefined) return undefined;
		// The script may write a file its arguments name; an expanded argument may name a skill file.
		if (args.slice(index + 1).some(({ text }) => EXPANSION.test(text))) return undefined;
		const script = args[index]!.word;
		return { files: [script], script };
	}
	if (READERS.has(program)) {
		const files: Word[] = [];
		for (let index = 0; index < args.length; index++) {
			const { text, word } = args[index]!;
			const output = outputOption(text);
			if (output) {
				// The value of an output option is never a position, and an expanded one may name a skill file.
				const value = output.attached ? text : (args[index + 1]?.text ?? "");
				if (EXPANSION.test(value)) return undefined;
				if (!output.attached) index++;
				continue;
			}
			if (!text.startsWith("-")) files.push(word);
		}
		return { files };
	}
	if (TESTS.has(program)) {
		if (args.some(({ text }) => TEST_COMPARISONS.test(text))) return { files: [] };
		return { files: [], tested: args.filter(({ text }) => !text.startsWith("-") && text !== "]" && text !== "!").map(({ word }) => word) };
	}
	if (FILTERS.has(program)) {
		if (WRITING_FILTERS.has(program) && args.some(({ text }) => EXPANSION.test(text))) return undefined;
		if (!PRINTERS.has(program)) created.push(...args);
		return { files: [] };
	}
	if (CLOSERS.has(program) && args.length === 0) return { files: [] };
	return undefined;
}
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
};

/**
 * The words in a read or execute position, the script words among them, and whether the
 * whole command line is understood.
 *
 * Positions: a simple command's command word (after leading assignments, reserved words,
 * and the WRAPPERS), every non-option argument of a READERS program, a file operand of
 * `test`/`[` whose path the line also reads or runs elsewhere, the file operands of a PATTERN_TOOLS program,
 * the script operand of an INTERPRETERS program (`source` and `.` included), every
 * operand but the last of `cp`, and `<file` targets (argumentPositions). Output
 * redirection targets, here-string operands, the values of a reader's output options
 * (OUTPUT_OPTIONS), and the arguments of any other program are not positions. A path the
 * command creates before it reads it (an output redirection target, an argument of another
 * program, a copy's destination, earlier in the text) is not a position at the later read.
 *
 * Scripts: a command word that is a relative path, and an interpreter's script operand.
 * The guard cannot know what such a program writes, so the caller rewrites the line only
 * when every script word is itself rewritten to a skill file.
 *
 * Understood: every simple command in the line, in pipelines, lists, subshells,
 * substitutions, and compound bodies, is one the guard knows cannot write to its file
 * operands (argumentPositions), and every output redirection target is a plain word. Any
 * other command word (`rm`, `xargs`, `awk`, `tee`, `read`, an unknown word),
 * an option outside a tool's table, a wrapper option that changes the run, or a reserved
 * word the scan does not follow (`for`, `case`, `function`, `[[`) makes the line not
 * understood: no token of it is a position then.
 *
 * A simple command is the word run between list, pipeline, and newline operators,
 * `(`/`)`, and substitution bounds.
 */
function readOrExecWords(
	command: string,
	words: Array<{ start: number; end: number; word: Word }>,
): { positions: Set<Word>; scripts: Set<Word>; understood: boolean } {
	const positions = new Set<Word>();
	const scripts = new Set<Word>();
	const notUnderstood = { positions, scripts, understood: false };
	// Words that may create the file they name, with their offsets (extra C).
	const created: Array<{ text: string; start: number }> = [];
	const byCommand = new Map<number, Array<{ text: string; word: Word; start: number }>>();
	const inputs: Word[] = [];
	const tested: Word[] = [];
	for (const { start, end, word } of words) {
		const text = command.slice(start, end);
		if (word.redirect === "in") inputs.push(word);
		if (word.redirect === "out") {
			// A target the guard cannot read statically may name a skill file.
			if (word.sub || UNPLAIN_TARGET.test(text)) return notUnderstood;
			created.push({ text, start });
		}
		if (word.redirect !== null || word.fd) continue;
		const argv = byCommand.get(word.cmd) ?? [];
		argv.push({ text, word, start });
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
						// `command -v` only prints; any other stop option changes what runs or where.
						if (name !== "command") return notUnderstood;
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
		const commandWord = argv[k];
		const args = argv.slice(k + 1);
		// A command word that is expanded, quoted, or escaped names a program the guard cannot know.
		if (/[$`'"\\]/.test(commandWord.text)) return notUnderstood;
		if (commandWord.text.includes("/") && !commandWord.text.startsWith("/")) {
			// A program run by relative path: understood only as a skill script the caller
			// rewrites (scripts). It may write what its arguments name, so an expanded one
			// may name a skill file.
			if (args.some(({ text }) => EXPANSION.test(text))) return notUnderstood;
			positions.add(commandWord.word);
			scripts.add(commandWord.word);
			created.push(...args);
			continue;
		}
		const program = commandWord.text.slice(commandWord.text.lastIndexOf("/") + 1);
		const found = argumentPositions(program, args, created);
		if (!found) return notUnderstood;
		positions.add(commandWord.word);
		for (const word of found.files) positions.add(word);
		if (found.script) scripts.add(found.script);
		if (found.tested) tested.push(...found.tested);
	}
	for (const word of inputs) positions.add(word);
	const pathOf = (text: string) => text.slice(text.lastIndexOf("=") + 1).replace(/^\.\//, "");
	// A tested path is rewritten only together with a read or run of the same path, so the
	// test and the use agree (`if [ -f x/y ]; then x/y; fi`); a test alone asks about the workspace.
	const used = new Set(words.filter(({ word }) => positions.has(word)).map(({ start, end }) => pathOf(command.slice(start, end))));
	for (const { start, end, word } of words) if (tested.includes(word) && used.has(pathOf(command.slice(start, end)))) positions.add(word);
	// Extra C: a later occurrence of a path the command may have created is not rewritten.
	for (const { start, end, word } of words) {
		if (!positions.has(word)) continue;
		const path = pathOf(command.slice(start, end));
		if (created.some((earlier) => earlier.start < start && pathOf(earlier.text) === path)) {
			positions.delete(word);
			// A created script is not the skill's: the caller must not rewrite the line.
			if (scripts.has(word)) return notUnderstood;
		}
	}
	return { positions, scripts, understood: true };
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
	return spans.some(
		(span) => span.eligible && span.position && span.end === end && (span.start === start || (span.start < start && command[start - 1] === "=")),
	);
}
