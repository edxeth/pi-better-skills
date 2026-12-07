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

/** At most this many heredocs are tracked per command line. */
const MAX_PENDING_HEREDOCS = 4;
const DIR_COMMAND = /^(cd|pushd|popd)(?=$|[\s;|&()<>`"'])/;
/** A leading ~, $HOME, or ${HOME} (unquoted or double-quoted) is the home directory. */
const HOME_PREFIX = /^(?:~|"?\$HOME|"?\$\{HOME\})(?=$|[/\s;|&)`"])/;
/** The builtins whose outcome is constant: `false` fails, the others succeed. */
const CONSTANT_BUILTINS = new Set(["true", ":", "false"]);

/** The first offset at or after `i` that is not a space or tab. */
function skipBlanks(command: string, i: number): number {
	let j = i;
	while (j < command.length && /[ \t]/.test(command[j])) j++;
	return j;
}

/**
 * The text between the quote at `open` and its closing quote, and the offset
 * just past the closing quote (past the end when it is missing).
 */
function readQuoted(command: string, open: number): { text: string; end: number } {
	const quote = command[open];
	let i = open + 1;
	let text = "";
	while (i < command.length && command[i] !== quote) {
		text += command[i];
		i++;
	}
	return { text, end: i + 1 };
}

/** The offset just past the double-quoted text whose opening quote is at `open`. */
function doubleQuotedEnd(command: string, open: number): number {
	let i = open + 1;
	while (i < command.length && command[i] !== '"') {
		if (command[i] === "\\") i++;
		i++;
	}
	return i + 1;
}

/**
 * Read a heredoc header from just past its `<<`: the `-` tab-stripping
 * flag and the delimiter, a quote-aware word bounded by operators.
 */
function readHeredocHeader(command: string, start: number): { heredoc: PendingHeredoc; end: number } {
	let i = start;
	const stripTabs = command[i] === "-";
	if (stripTabs) i++;
	i = skipBlanks(command, i);
	let delimiter = "";
	while (i < command.length) {
		const c = command[i];
		if (c === "'" || c === '"') {
			const quoted = readQuoted(command, i);
			delimiter += quoted.text;
			i = quoted.end;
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
	return { heredoc: { delimiter, stripTabs }, end: i };
}

/**
 * Skip the bodies of `heredocs`, starting at `start` (just past the newline
 * that ends the header line), through each delimiter line.
 *
 * @returns The offset after the last body.
 */
function skipHeredocBodies(command: string, start: number, heredocs: readonly PendingHeredoc[]): number {
	let i = start;
	for (const heredoc of heredocs) {
		while (i < command.length) {
			let lineEnd = command.indexOf("\n", i);
			if (lineEnd === -1) lineEnd = command.length;
			const line = heredoc.stripTabs ? command.slice(i, lineEnd).replace(/^\t+/, "") : command.slice(i, lineEnd);
			i = lineEnd + 1;
			if (line === heredoc.delimiter) break;
		}
	}
	return i;
}

/**
 * The scan state of one subshell nesting level; the top level starts with
 * `cwd`. `states` carries only join-skipped states (empty at chain start);
 * `exec` lists the cwds that execute the command being scanned;
 * `listStart` snapshots states for foreground restoration at `&`;
 * `awaitingOperand` keeps a chain open across continuation newlines and
 * comments; `overflowed` marks tracking as exhausted (everything unproven);
 * `heredocs` are the bodies pending on this scope's current command line.
 */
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

/** A fresh scope whose only state is `cwd`, with either outcome. */
function newScope(cwd: string): Scope {
	return {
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
}

function addOutcomes(states: ChainStates, base: string, outcomes: number): void {
	states.set(base, (states.get(base) ?? 0) | outcomes);
}

/** The directory a `cd` run from `base` moves to, when it is known statically. */
function cdTarget(base: string, cd: NonNullable<CdEffect>): string | undefined {
	if (cd.dynamic) return undefined;
	if (isAbsolute(cd.arg)) return cd.arg;
	return base === UNKNOWN ? undefined : resolve(base, cd.arg);
}

/** Add the states that a `cd` run from `base` can end in. */
function addCdOutcomes(states: ChainStates, base: string, cd: NonNullable<CdEffect>): void {
	const target = cdTarget(base, cd);
	if (target === undefined || !isDirectory(target)) {
		// A target that is unknown or missing now may exist when the
		// command runs: success lands in an unknown cwd, failure stays.
		addOutcomes(states, base, cd.bare ? FAILURE : SUCCESS | FAILURE);
		addOutcomes(states, UNKNOWN, cd.bare ? SUCCESS : SUCCESS | FAILURE);
		return;
	}
	if (cd.bare) {
		addOutcomes(states, target, SUCCESS);
		return;
	}
	// Redirections or extra words may fail it first: both cwds stay.
	addOutcomes(states, base, SUCCESS | FAILURE);
	addOutcomes(states, target, SUCCESS | FAILURE);
}

/** What the command being scanned does to the chain: its `cd`, whether it is piped, and a constant outcome. */
type CommandEffect = { cd: CdEffect; piped: boolean; constant: number | undefined };

/**
 * The states after a command with `effect` runs from each cwd in `exec`, merged with
 * the join-skipped `carried` states.
 */
function mergeCommandOutcomes(carried: ChainStates, exec: readonly string[], { cd, piped, constant }: CommandEffect): ChainStates {
	const merged: ChainStates = new Map(carried);
	if (cd && !piped) {
		for (const base of exec) addCdOutcomes(merged, base, cd);
	} else {
		// The constant builtins `true`, `:`, and `false` pin the outcome.
		const outcomes = constant !== undefined && !piped ? constant : SUCCESS | FAILURE;
		for (const base of exec) addOutcomes(merged, base, outcomes);
	}
	return merged;
}

/**
 * Reads the argument word of `cd`/`pushd`/`popd`: its text without quotes, and
 * whether its value is unknown statically.
 */
class DirArgumentReader {
	arg = "";
	// Expansions and globs outside single quotes make the target unknown.
	dynamic: boolean;
	homeRelative = false;
	j: number;
	private readonly command: string;

	constructor(command: string, start: number, dynamic: boolean) {
		this.command = command;
		this.j = start;
		this.dynamic = dynamic;
	}

	read(): void {
		this.readHome();
		while (this.j < this.command.length && !SEPARATOR.test(this.command[this.j]) && !/[ \t]/.test(this.command[this.j])) {
			if (!this.readPiece()) break;
		}
		this.markUnresolvable();
	}

	/** An empty or option argument, or one an inherited CDPATH applies to, is unknown statically. */
	private markUnresolvable(): void {
		if (this.arg === "" || this.arg.startsWith("-")) this.dynamic = true;
		// An inherited CDPATH applies to a relative target that does not start with ./ or ../.
		if (process.env.CDPATH && !isAbsolute(this.arg) && !/^\.\.?(?:\/|$)/.test(this.arg)) this.dynamic = true;
	}

	private readHome(): void {
		const home = HOME_PREFIX.exec(this.command.slice(this.j));
		this.homeRelative = Boolean(home);
		if (!home) return;
		this.arg = homeDirectory();
		this.j += home[0].length;
		if (home[0].startsWith('"')) this.readDoubleQuoted();
	}

	// Reads double-quoted text from just after its opening quote.
	private readDoubleQuoted(): void {
		const command = this.command;
		while (this.j < command.length && command[this.j] !== '"') {
			if (command[this.j] === "\\") this.j++;
			if (command[this.j] === "$" || command[this.j] === "`") this.dynamic = true;
			this.arg += command[this.j] ?? "";
			this.j++;
		}
		this.j++;
	}

	/** Read one piece of the word; false when the word stops before it. */
	private readPiece(): boolean {
		const command = this.command;
		const c = command[this.j];
		if (c === "'") {
			const quoted = readQuoted(command, this.j);
			this.arg += quoted.text;
			this.j = quoted.end;
			return true;
		}
		if (c === '"') {
			this.j++;
			this.readDoubleQuoted();
			return true;
		}
		if (c === "\\") {
			this.arg += command[this.j + 1] ?? "";
			this.j += 2;
			return true;
		}
		if (c === "$" && (command[this.j + 1] === "(" || command[this.j + 1] === "{")) {
			// A substitution: leave it to the main scan so its scope balances.
			this.dynamic = true;
			return false;
		}
		if (UNRESOLVABLE_ARG.test(c)) this.dynamic = true;
		this.arg += c;
		this.j++;
		return true;
	}
}

/**
 * The effect of the `cd`/`pushd`/`popd` command `name` whose argument may
 * start at `start`, whether its target is home-relative, and where its scan ends.
 */
function readDirCommand(command: string, start: number, name: string): { effect: NonNullable<CdEffect>; homeRelative: boolean; end: number } {
	const j = skipBlanks(command, start);
	if (j >= command.length || SEPARATOR.test(command[j]) || command[j] === "#") {
		// No argument: `cd` goes home, `pushd` swaps the stack, `popd` pops it.
		return { effect: { arg: homeDirectory(), bare: true, dynamic: name !== "cd" }, homeRelative: true, end: j };
	}
	const reader = new DirArgumentReader(command, j, name === "popd");
	reader.read();
	// Bare `cd <arg>` only: trailing words or redirections
	// can fail the command before the cd runs.
	const k = skipBlanks(command, reader.j);
	const bare = k >= command.length || /[\n;|&)`#]/.test(command[k]);
	return { effect: { arg: reader.arg, bare, dynamic: reader.dynamic }, homeRelative: reader.homeRelative, end: reader.j };
}

/** The base of the last range that starts at or before `offset`. */
function baseAt(ranges: readonly BaseRange[], offset: number): string | undefined {
	let low = 0;
	let high = ranges.length - 1;
	while (low < high) {
		const mid = (low + high + 1) >> 1;
		if (ranges[mid].start <= offset) low = mid;
		else high = mid - 1;
	}
	return ranges[low].base;
}

/** The scan behind commandBaseLookup: one step per character class, collecting base ranges. */
class BaseScan {
	readonly ranges: BaseRange[];
	scope: Scope;
	i = 0;
	private readonly command: string;
	private readonly length: number;
	private lastPushedBase: string | undefined;
	private readonly scopes: Scope[] = [];
	private readonly subshells: SubshellContext[] = [];
	private atCommandStart = true;

	constructor(command: string, cwd: string) {
		this.command = command;
		this.length = command.length;
		this.ranges = [{ start: 0, base: cwd }];
		this.lastPushedBase = cwd;
		this.scope = newScope(cwd);
	}

	run(): BaseRange[] {
		while (this.i < this.length) this.step();
		return this.ranges;
	}

	private step(): void {
		const ch = this.command[this.i];
		if (BASE_STEPS.get(ch)?.(this)) return;
		if (/\s/.test(ch)) {
			this.i++;
			return;
		}
		const dirCommand = this.atCommandStart ? DIR_COMMAND.exec(this.command.slice(this.i, this.i + 6))?.[1] : undefined;
		if (dirCommand) this.dirCommand(dirCommand);
		else this.word();
	}

	private pushRange(start: number, view: string | null): void {
		const base = view ?? undefined;
		if (base !== this.lastPushedBase) {
			this.ranges.push({ start, base });
			this.lastPushedBase = base;
		}
	}

	// The proven base for a command about to be scanned: certain only when
	// exactly one cwd executes it.
	private execView(): string | null {
		const scope = this.scope;
		return scope.overflowed || scope.exec.length !== 1 || scope.exec[0] === UNKNOWN ? null : scope.exec[0];
	}

	// The proven base for unconditional text after a settle: certain only
	// when all surviving states share one cwd.
	private settledView(): string | null {
		if (this.scope.overflowed || this.scope.states.size !== 1) return null;
		const only = [...this.scope.states.keys()][0];
		return only === UNKNOWN ? null : only;
	}

	// Apply the just-completed command to its executing states and merge the
	// join-skipped states already carried in `scope.states`. Command-local
	// effect state clears even when nothing executes (dead branch).
	private finalizeCommand(): void {
		const effect = this.takeCommandEffect();
		const scope = this.scope;
		if (scope.exec.length === 0 || scope.overflowed) return;
		scope.states = mergeCommandOutcomes(scope.states, scope.exec, effect);
		if (scope.states.size > MAX_TRACKED_CWDS) scope.overflowed = true;
	}

	/** The effects recorded for the command being scanned, which this clears. */
	private takeCommandEffect(): CommandEffect {
		const scope = this.scope;
		const effect = { cd: scope.pipelineCd, piped: scope.pipelinePiped, constant: scope.pipelineConst };
		scope.pipelineCd = undefined;
		scope.pipelinePiped = false;
		scope.pipelineConst = undefined;
		return effect;
	}

	/** Select the states that execute the next command after a logical join. */
	private joinChain(branch: number): void {
		this.finalizeCommand();
		const executing: string[] = [];
		const carried: ChainStates = new Map();
		for (const [base, outcomes] of this.scope.states) {
			if (outcomes & branch) executing.push(base);
			const rest = outcomes & ~branch;
			if (rest) carried.set(base, rest);
		}
		this.scope.states = carried;
		this.scope.exec = executing;
		this.scope.awaitingOperand = true;
	}

	// Settle the end of a `;`/newline list (or restore the foreground after
	// a background `&`): unconditional text follows.
	private settleListBoundary(start: number, restore: ChainStates | undefined): void {
		this.finalizeCommand();
		const scope = this.scope;
		if (restore) scope.states = new Map(restore);
		const view = this.settledView();
		scope.listStart = new Map(scope.states);
		scope.exec = [...scope.states.keys()];
		scope.states = new Map();
		scope.awaitingOperand = false;
		this.pushRange(start, view);
	}

	private openScope(tick: boolean): void {
		this.subshells.push({ atCommandStart: this.atCommandStart, tick });
		this.scopes.push(this.scope);
		// An unproven enclosing cwd is unknown inside the subshell too.
		this.scope = newScope(this.execView() ?? UNKNOWN);
	}

	private closeScope(): void {
		const marker = this.subshells.pop();
		const outer = this.scopes.pop();
		if (!outer) return;
		// Heredocs pending on the closing scope still start at the next
		// physical newline, which belongs to the enclosing scope.
		if (this.scope.heredocs.length > 0) {
			outer.heredocs.push(...this.scope.heredocs.splice(0, MAX_PENDING_HEREDOCS - outer.heredocs.length));
		}
		this.scope = outer;
		if (marker) this.atCommandStart = marker.atCommandStart;
		// Publish the enclosing command's view immediately: no later word
		// may be relied on to repair the range.
		this.pushRange(this.i + 1, this.execView());
	}

	/** Enter a subshell whose opening operator at the cursor is `width` long. */
	private enterSubshell(tick: boolean, width: number): boolean {
		this.openScope(tick);
		this.i += width;
		this.atCommandStart = true;
		return true;
	}

	private insideTicks(): boolean {
		return this.subshells[this.subshells.length - 1]?.tick === true;
	}

	/** The command word starts here: publish its view and consume a pending join operand. */
	private beginCommand(): void {
		this.pushRange(this.i, this.execView());
		this.atCommandStart = false;
		this.scope.awaitingOperand = false;
	}

	// Quoted regions hide separators. A quote that starts a command still
	// publishes that command's view and consumes a pending join operand.
	quote(): boolean {
		if (this.atCommandStart) this.beginCommand();
		if (this.command[this.i] === "'") {
			const end = this.command.indexOf("'", this.i + 1);
			this.i = end === -1 ? this.length : end + 1;
		} else {
			this.i = doubleQuotedEnd(this.command, this.i);
		}
		return true;
	}

	escape(): boolean {
		this.i += 2;
		return true;
	}

	comment(): boolean {
		if (this.i > 0 && !/[\s\n;|&()]/.test(this.command[this.i - 1])) return false;
		// A comment after a logical operator is a continuation.
		if (!this.scope.awaitingOperand) this.settleListBoundary(this.i, undefined);
		const end = this.command.indexOf("\n", this.i);
		this.i = end === -1 ? this.length : end;
		return true;
	}

	dollar(): boolean {
		return this.command[this.i + 1] === "(" && this.enterSubshell(false, 2);
	}

	openParen(): boolean {
		return this.enterSubshell(false, 1);
	}

	backtick(): boolean {
		if (!this.insideTicks()) return this.enterSubshell(true, 1);
		this.closeScope();
		this.i++;
		return true;
	}

	closeParen(): boolean {
		// Unbalanced inside a backtick region: treat as a stray character.
		if (!this.insideTicks()) this.closeScope();
		this.i++;
		return true;
	}

	newline(): boolean {
		this.i++;
		// A pending heredoc body starts at the next physical newline, even
		// when the logical chain still awaits its operand; that data line
		// is not a command.
		if (!this.scope.awaitingOperand) this.settleListBoundary(this.i, undefined);
		this.i = skipHeredocBodies(this.command, this.i, this.scope.heredocs);
		this.scope.heredocs = [];
		this.atCommandStart = true;
		return true;
	}

	semicolon(): boolean {
		this.i++;
		this.settleListBoundary(this.i, undefined);
		this.atCommandStart = true;
		return true;
	}

	ampersand(): boolean {
		const next = this.command[this.i + 1];
		if (next === ">") {
			// `&>file` and `&>>file` redirect; the target scans as a word.
			this.i += this.command[this.i + 2] === ">" ? 3 : 2;
			return true;
		}
		if (next === "&") {
			this.i += 2;
			this.joinChain(SUCCESS);
		} else {
			// An asynchronous list runs in a subshell: the foreground
			// keeps the states the list started with.
			this.i++;
			this.settleListBoundary(this.i, this.scope.listStart);
		}
		this.atCommandStart = true;
		return true;
	}

	pipe(): boolean {
		if (this.command[this.i + 1] === "|") {
			this.i += 2;
			this.joinChain(FAILURE);
			this.atCommandStart = true;
			return true;
		}
		// Pipeline stages run in subshells; a cd anywhere in the
		// pipeline cannot leak to following commands, and only the last
		// stage's outcome is observable. `|&` is one pipeline operator.
		this.scope.pipelinePiped = true;
		this.scope.pipelineCd = undefined;
		this.scope.pipelineConst = undefined;
		this.i += this.command[this.i + 1] === "&" ? 2 : 1;
		this.atCommandStart = true;
		return true;
	}

	heredocOperator(): boolean {
		if (this.command[this.i + 1] !== "<") return false;
		// A here-string is a word, not a heredoc: keep scanning normally.
		if (this.command[this.i + 2] === "<") {
			this.i += 3;
			return true;
		}
		// Heredoc: remember the delimiter as a quote-aware word bounded by
		// operators, keep scanning the header line (it can carry joins and
		// more commands), and skip the body at the boundary newline.
		const { heredoc, end } = readHeredocHeader(this.command, this.i + 2);
		this.i = end;
		if (this.scope.heredocs.length < MAX_PENDING_HEREDOCS) this.scope.heredocs.push(heredoc);
		return true;
	}

	private dirCommand(name: string): void {
		this.beginCommand();
		const { effect, homeRelative, end } = readDirCommand(this.command, this.i + name.length, name);
		// HOME or CDPATH named earlier in this command: a home-relative or relative target is unknown.
		const varsNamed = (homeRelative || !isAbsolute(effect.arg)) && MENTIONS_DIR_VARS.test(this.command.slice(0, this.i));
		this.scope.pipelineCd = varsNamed ? { ...effect, dynamic: true } : effect;
		this.i = Math.max(end, this.i + name.length);
	}

	// Plain word (or redirection target), then a single stray
	// redirection character if it stopped the word.
	private word(): void {
		const wasCommandStart = this.atCommandStart;
		if (wasCommandStart) this.beginCommand();
		const wordStart = this.i;
		while (this.i < this.length && !WORD_STOP.test(this.command[this.i])) this.i++;
		if (wasCommandStart) this.pinConstant(this.command.slice(wordStart, this.i));
		// A heredoc operator directly after a word is handled at the loop top.
		const stop = this.command[this.i];
		if (this.i < this.length && (stop === "<" || stop === ">") && !this.command.startsWith("<<", this.i)) {
			this.i = redirectionEnd(this.command, this.i);
		}
	}

	// Pin a constant only for a complete literal builtin word followed
	// by a boundary, whose remaining command text cannot fail it
	// (no redirections, quotes, or expansions before the separator).
	private pinConstant(word: string): void {
		const bounded = this.i >= this.length || /[\s\n;|&)`]/.test(this.command[this.i]);
		if (!bounded || !CONSTANT_BUILTINS.has(word)) return;
		let j = this.i;
		while (j < this.length && !/[\n;|&)`]/.test(this.command[j])) j++;
		if (/[<>"'`$\\]/.test(this.command.slice(this.i, j))) return;
		this.scope.pipelineConst = word === "false" ? FAILURE : SUCCESS;
	}
}

/** The BaseScan step for each character that may start structure; a step returns false to scan the character as word text. */
const BASE_STEPS = new Map<string, (scan: BaseScan) => boolean>([
	["'", (scan) => scan.quote()],
	['"', (scan) => scan.quote()],
	["\\", (scan) => scan.escape()],
	["#", (scan) => scan.comment()],
	["$", (scan) => scan.dollar()],
	["(", (scan) => scan.openParen()],
	["`", (scan) => scan.backtick()],
	[")", (scan) => scan.closeParen()],
	["\n", (scan) => scan.newline()],
	[";", (scan) => scan.semicolon()],
	["&", (scan) => scan.ampersand()],
	["|", (scan) => scan.pipe()],
	["<", (scan) => scan.heredocOperator()],
]);

/**
 * Resolve `cd <dir>` segments of `command` against `cwd`.
 *
 * @returns A lookup returning the effective base directory for any offset of
 * `command` — the proven cwd where one is established, `undefined` where no
 * single cwd is proven; offsets at or before a `cd` argument keep the
 * earlier base.
 */
export function commandBaseLookup(command: string, cwd: string): (offset: number) => string | undefined {
	const ranges = new BaseScan(command, cwd).run();
	return (offset: number) => baseAt(ranges, offset);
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

type Comment = { start: number; end: number };
type RecordedWord = { start: number; end: number; word: Word };

// A word is rewritable only when nothing in it or around it quoted or
// escaped the text, and it carries no substitution structure itself.
function eligibleOf(word: Word): boolean {
	if (word.sub) return false;
	for (let w: Word | null = word; w; w = w.parent) if (w.quoted) return false;
	return word.boundary;
}

function markQuoted(word: Word): void {
	word.quoted = true;
}

/** The scan behind scanShellWords: a frame stack, one step per character. */
class WordScan {
	readonly comments: Comment[] = [];
	readonly words: RecordedWord[] = [];
	private commands = 0;
	private readonly frames: Frame[];
	private readonly command: string;
	private readonly length: number;
	private i = 0;

	constructor(command: string) {
		this.command = command;
		this.length = command.length;
		this.frames = [this.commandFrame("root", null)];
	}

	run(): void {
		while (this.i < this.length) this.step();
		// Emit the words still open at end of input, innermost first.
		for (let k = this.frames.length - 1; k >= 0; k--) {
			const f = this.frames[k];
			if (isSpanFrame(f)) this.endWord(f, this.length);
		}
	}

	private frame(): Frame {
		return this.frames[this.frames.length - 1];
	}

	private commandFrame(kind: SpanFrameKind, parentWord: Word | null): SpanFrame {
		return { kind, word: null, parentWord, afterSeparator: true, heredocs: [], cmd: ++this.commands, pendingRedirect: null };
	}

	private pushCommandFrame(kind: SpanFrameKind, parentWord: Word | null): void {
		this.frames.push(this.commandFrame(kind, parentWord));
	}

	private step(): void {
		const f = this.frame();
		const ch = this.command[this.i];
		switch (f.kind) {
			case "sq":
				this.singleQuoted(ch);
				return;
			case "ansi":
				this.ansiQuoted(ch);
				return;
			case "dq":
			case "loc":
				this.doubleQuoted(f, ch);
				return;
			case "param":
				this.parameter(f, ch);
				return;
			default:
				this.commandText(f, ch);
		}
	}

	private singleQuoted(ch: string): void {
		if (ch === "'") this.frames.pop();
		this.i++;
	}

	private ansiQuoted(ch: string): void {
		// Backslash escapes stay inside ANSI-C text, so \' does not close it.
		if (ch === "\\") {
			this.i += 2;
			return;
		}
		this.singleQuoted(ch);
	}

	private doubleQuoted(f: QuoteFrame, ch: string): void {
		if (ch === "\\") {
			this.i += 2;
			return;
		}
		if (ch === '"') {
			this.frames.pop();
			this.i++;
			return;
		}
		if (this.nestedExpansion(f)) return;
		if (ch === "`") this.pushCommandFrame("tick", f.word ?? f.parentWord);
		this.i++;
	}

	private parameter(f: QuoteFrame, ch: string): void {
		if (ch === "}") {
			this.frames.pop();
			this.i++;
			return;
		}
		if (ch === "'" || ch === '"') {
			if (f.word) markQuoted(f.word);
			this.frames.push({ kind: ch === "'" ? "sq" : "dq", word: f.word, parentWord: f.parentWord });
			this.i++;
			return;
		}
		if (this.nestedExpansion(f)) return;
		this.i += ch === "\\" ? 2 : 1;
	}

	/** A `$(...)` or `${...}` inside a quote frame: open its frame. */
	private nestedExpansion(f: QuoteFrame): boolean {
		if (this.command[this.i] !== "$") return false;
		const next = this.command[this.i + 1];
		if (next === "(") this.pushCommandFrame("group", f.word ?? f.parentWord);
		else if (next === "{") this.frames.push({ kind: "param", word: f.word, parentWord: f.parentWord });
		else return false;
		this.i += 2;
		return true;
	}

	// Command text: root, group, or backtick region.
	private commandText(f: SpanFrame, ch: string): void {
		if (COMMAND_TEXT_STEPS.get(ch)?.(this, f)) return;
		if (/\s/.test(ch)) {
			this.endWord(f, this.i);
			this.i++;
			f.afterSeparator = true;
			return;
		}
		// Plain word content.
		this.openWord(f, this.i);
		this.i++;
	}

	private endWord(f: SpanFrame, end: number): void {
		if (f.word) {
			this.words.push({ start: f.word.start, end, word: f.word });
			f.word = null;
		}
	}

	// The word in progress in this frame, started here when none is open.
	private openWord(f: SpanFrame, at: number): Word {
		if (f.word) return f.word;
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
	}

	// A list or pipeline operator ends the simple command.
	private endCommand(f: SpanFrame): void {
		f.cmd = ++this.commands;
		f.pendingRedirect = null;
	}

	// A redirection operator at the cursor: a word directly before it that
	// is all digits names a file descriptor, not an argument.
	private redirect(f: SpanFrame, kind: Redirect): void {
		if (f.word && !f.word.quoted && !f.word.sub && /^\d+$/.test(this.command.slice(f.word.start, this.i))) f.word.fd = true;
		this.endWord(f, this.i);
		f.pendingRedirect = kind;
	}

	closeParen(f: SpanFrame): boolean {
		this.endWord(f, this.i);
		if (f.kind === "group") this.closeGroup(f);
		// Unbalanced (at the top or inside a backtick region): it breaks the
		// word like an operator, but closes nothing and never starts a new word.
		else f.afterSeparator = false;
		this.i++;
		return true;
	}

	private closeGroup(f: SpanFrame): void {
		this.frames.pop();
		// Heredocs pending here still start at the enclosing command
		// frame's next newline.
		const pending = f.heredocs;
		if (pending.length > 0) {
			f.heredocs = [];
			for (let k = this.frames.length - 1; k >= 0 && pending.length > 0; k--) {
				const outer = this.frames[k];
				if (isSpanFrame(outer)) outer.heredocs.push(...pending.splice(0, Math.max(0, MAX_PENDING_HEREDOCS - outer.heredocs.length)));
			}
		}
		const outer = this.frame();
		if (isSpanFrame(outer)) outer.afterSeparator = false;
	}

	backtick(f: SpanFrame): boolean {
		if (f.kind === "tick") {
			this.endWord(f, this.i);
			this.frames.pop();
			this.i++;
			return true;
		}
		// Like a substitution: structure inside the word, not a quote.
		this.openWord(f, this.i).sub = true;
		this.pushCommandFrame("tick", f.word);
		f.afterSeparator = false;
		this.i++;
		return true;
	}

	quote(f: SpanFrame, ch: string): boolean {
		markQuoted(this.openWord(f, this.i));
		this.frames.push({ kind: ch === "'" ? "sq" : "dq", word: f.word, parentWord: f.parentWord });
		this.i++;
		return true;
	}

	dollar(f: SpanFrame): boolean {
		const next = this.command[this.i + 1];
		if (next === "'" || next === '"') {
			markQuoted(this.openWord(f, this.i));
			this.frames.push({ kind: next === "'" ? "ansi" : "loc", word: f.word, parentWord: f.parentWord });
			this.i += 2;
			return true;
		}
		if (next !== "{" && next !== "(") return false;
		// A substitution or parameter expansion is structure, not
		// quoting: the enclosing word stays open around it and its
		// contents inherit only actual quoting. The word itself is
		// not plain anymore, so no token can rewrite around the
		// region.
		this.openWord(f, this.i).sub = true;
		if (next === "{") this.frames.push({ kind: "param", word: f.word, parentWord: f.parentWord });
		else this.pushCommandFrame("group", f.word);
		f.afterSeparator = false;
		this.i += 2;
		return true;
	}

	openParen(f: SpanFrame): boolean {
		this.endWord(f, this.i);
		this.pushCommandFrame("group", f.parentWord);
		f.afterSeparator = false;
		this.i++;
		return true;
	}

	// A comment starts only where a new word may start; `x\ #` stays a word.
	comment(f: SpanFrame): boolean {
		if (f.word !== null || !f.afterSeparator) return false;
		const end = this.command.indexOf("\n", this.i);
		this.comments.push({ start: this.i, end: end === -1 ? this.length : end });
		this.i = end === -1 ? this.length : end;
		return true;
	}

	newline(f: SpanFrame): boolean {
		this.endWord(f, this.i);
		this.endCommand(f);
		this.i = skipHeredocBodies(this.command, this.i + 1, f.heredocs);
		f.heredocs = [];
		f.afterSeparator = true;
		return true;
	}

	lessThan(f: SpanFrame): boolean {
		const next = this.command[this.i + 1];
		if (next === "<" && this.command[this.i + 2] === "<") {
			// A here-string is a word: skip the operator and let the
			// operand scan as ordinary word text (data, not a file).
			this.redirect(f, "data");
			this.i += 3;
			f.afterSeparator = true;
			return true;
		}
		this.endWord(f, this.i);
		if (next === "<") {
			// Heredoc: remember the delimiter as a quote-aware word bounded
			// by operators; the body is data consumed at the boundary
			// newline. The header line keeps scanning (it can carry joins
			// and more commands).
			const { heredoc, end } = readHeredocHeader(this.command, this.i + 2);
			this.i = end;
			if (f.heredocs.length < MAX_PENDING_HEREDOCS) f.heredocs.push(heredoc);
			f.afterSeparator = true;
			return true;
		}
		// `<file` reads; `<&n` and `<>file` are not plain reads.
		this.redirect(f, next === "&" || next === ">" ? "out" : "in");
		this.i = redirectionEnd(this.command, this.i);
		f.afterSeparator = true;
		return true;
	}

	// `>`, `>>`, `>&`, `>|`, `&>`, `&>>`: the target is written.
	greaterThan(f: SpanFrame): boolean {
		this.redirect(f, "out");
		this.i = redirectionEnd(this.command, this.i);
		f.afterSeparator = true;
		return true;
	}

	ampersand(f: SpanFrame): boolean {
		if (this.command[this.i + 1] !== ">") return this.listOperator(f, "&");
		this.redirect(f, "out");
		this.i += this.command[this.i + 2] === ">" ? 3 : 2;
		f.afterSeparator = true;
		return true;
	}

	listOperator(f: SpanFrame, ch: string): boolean {
		this.endWord(f, this.i);
		this.endCommand(f);
		const next = this.command[this.i + 1];
		this.i += next === ch || (ch === "|" && next === "&") ? 2 : 1;
		f.afterSeparator = true;
		return true;
	}

	escape(f: SpanFrame): boolean {
		if (this.command[this.i + 1] === "\n") {
			// Line continuation: bash removes the pair before word
			// splitting, so word and boundary state carry across it.
			this.i += 2;
			return true;
		}
		markQuoted(this.openWord(f, this.i));
		this.i += 2;
		return true;
	}
}

/**
 * The WordScan step for each character that may start structure in command
 * text; a step returns false to scan the character as plain word content.
 */
const COMMAND_TEXT_STEPS = new Map<string, (scan: WordScan, f: SpanFrame) => boolean>([
	[")", (scan, f) => scan.closeParen(f)],
	["`", (scan, f) => scan.backtick(f)],
	["'", (scan, f) => scan.quote(f, "'")],
	['"', (scan, f) => scan.quote(f, '"')],
	["$", (scan, f) => scan.dollar(f)],
	["(", (scan, f) => scan.openParen(f)],
	["#", (scan, f) => scan.comment(f)],
	["\n", (scan, f) => scan.newline(f)],
	["<", (scan, f) => scan.lessThan(f)],
	[">", (scan, f) => scan.greaterThan(f)],
	["&", (scan, f) => scan.ampersand(f)],
	[";", (scan, f) => scan.listOperator(f, ";")],
	["|", (scan, f) => scan.listOperator(f, "|")],
	["\\", (scan, f) => scan.escape(f)],
]);

function scanShellWords(command: string): { spans: PlainSpan[]; comments: Comment[] } {
	const scan = new WordScan(command);
	scan.run();
	// Decide only after every enclosing word is complete: a late quote suffix
	// must also protect words inside an earlier substitution.
	const { positions, scripts, understood } = readOrExecWords(command, scan.words);
	return {
		spans: scan.words.map(({ start, end, word }) => ({
			start,
			end,
			eligible: eligibleOf(word),
			position: understood && positions.has(word),
			script: understood && scripts.has(word),
		})),
		comments: scan.comments,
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
const PATTERN_TOOLS = new Map<string, OptionTable>(
	Object.entries({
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
			flags: [
				"-n",
				"-E",
				"-r",
				"-s",
				"-u",
				"-z",
				"--quiet",
				"--silent",
				"--regexp-extended",
				"--separate",
				"--unbuffered",
				"--null-data",
				"--posix",
				"--debug",
			],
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
	}),
);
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
const INTERPRETERS = new Map<string, Interpreter>(
	Object.entries({
		bash: SHELL,
		sh: SHELL,
		zsh: SHELL,
		python: PYTHON,
		python3: PYTHON,
		node: {},
		bun: { words: ["run"] },
		source: {},
		".": {},
	}),
);
/** Builtins that only print their arguments: they create no file, so their arguments are not created paths. */
const PRINTERS = new Set(["echo", "printf", ":", "true", "false"]);
/** Options whose value names an output: never a position of a reader, in either form (`--output=PATH`, `-o PATH`). */
const OUTPUT_OPTIONS = new Set(["o", "out", "output", "outfile", "output-file", "log", "log-file", "save", "write", "dest", "destination", "target"]);

type Arg = { text: string; word: Word; start: number };

/** Whether a table option takes a value: data or a file. */
function takesValue(table: OptionTable, option: string): boolean {
	return Boolean(table.values?.includes(option) || table.files?.includes(option));
}

/** Whether an argument is an option word: it starts with `-` and is not `-` alone. */
function isOptionWord(text: string): boolean {
	return text.startsWith("-") && text !== "-";
}

/** An option word that needs handling: the option, and whether its value is attached to the word. */
type TableOption = { option: string; attached: boolean };

/**
 * An option word read by the table: the option that takes a value, "flags" when the word
 * only sets flags, or undefined when the table does not know it.
 */
function tableOption(table: OptionTable, text: string): TableOption | "flags" | undefined {
	if (text.startsWith("--")) {
		const option = text.split("=")[0]!;
		const attached = text.includes("=");
		if (table.flags.includes(option) && !attached) return "flags";
		if (!takesValue(table, option) && !table.pairs?.includes(option)) return undefined;
		return { option, attached };
	}
	// A short cluster (`-rn`, `-C3`): flags, then at most one value-taking option.
	for (let at = 1; at < text.length; at++) {
		const flag = "-" + text[at];
		if (table.flags.includes(flag)) continue;
		if (!takesValue(table, flag)) return undefined;
		return { option: flag, attached: at + 1 < text.length };
	}
	return "flags";
}

/**
 * Record the file word of a value-taking option.
 *
 * @returns How many following words the option consumes, or undefined when its form is
 * not one the guard knows.
 */
function consumeOptionValue(table: OptionTable, { option, attached }: TableOption, arg: Arg, value: Arg | undefined, files: Word[]): number | undefined {
	if (table.pairs?.includes(option)) return attached ? undefined : 2;
	if (attached) {
		// `--file=x` keeps its word (the part after = can be rewritten); `-fx` is no plain path token.
		if (table.files?.includes(option) && arg.text.startsWith("--")) files.push(arg.word);
		return 0;
	}
	if (value && table.files?.includes(option)) files.push(value.word);
	return 1;
}

/**
 * A tool's arguments read by its option table: the positionals, the words of file-valued
 * options, and whether an option gave the pattern. Undefined when an option is not in the
 * table: nothing about the command is proven then.
 */
function scanOptions(table: OptionTable, args: readonly Arg[]): { operands: Word[]; files: Word[]; patternGiven: boolean } | undefined {
	const operands: Word[] = [];
	const files: Word[] = [];
	let patternGiven = false;
	let optionsEnded = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (optionsEnded || !isOptionWord(arg.text)) {
			operands.push(arg.word);
			continue;
		}
		if (arg.text === "--") {
			optionsEnded = true;
			continue;
		}
		const read = tableOption(table, arg.text);
		if (read === undefined) return undefined;
		if (read === "flags") continue;
		if (table.pattern?.includes(read.option)) patternGiven = true;
		const consumed = consumeOptionValue(table, read, arg, args[index + 1], files);
		if (consumed === undefined) return undefined;
		index += consumed;
	}
	return { operands, files, patternGiven };
}

/** How many words at `index` are a harmless leading word of the interpreter: 0 when none is. */
function leadingWordCount(spec: Interpreter, args: readonly Arg[], index: number): number {
	const text = args[index]!.text;
	if (spec.flags?.test(text) || (index === 0 && spec.words?.includes(text))) return 1;
	if (spec.pipefail && /^-[eulxn]*o$/.test(text) && args[index + 1]?.text === "pipefail") return 2;
	return 0;
}

/**
 * The index of an interpreter's script operand, when only harmless leading words come before
 * it. `-o pipefail` may also close a flag cluster (`-euo pipefail`).
 */
function interpreterScript(spec: Interpreter, args: readonly Arg[]): number | undefined {
	let index = 0;
	while (index < args.length) {
		const count = leadingWordCount(spec, args, index);
		if (count === 0) break;
		index += count;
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

/** A PATTERN_TOOLS program: its file operands, all but the pattern unless an option gave it. */
function patternToolPositions(program: string, tool: OptionTable, args: readonly Arg[]): Reading | undefined {
	// A sed script can write (`w FILE`) or run commands (`e`): an expanded one may name a skill file.
	if (program === "sed" && args.some(({ text }) => EXPANSION.test(text))) return undefined;
	const scan = scanOptions(tool, args);
	if (!scan) return undefined;
	return { files: [...scan.files, ...(scan.patternGiven ? scan.operands : scan.operands.slice(1))] };
}

/** `cp`: every operand but the destination is read; the destination is created. */
function copyPositions(args: readonly Arg[], created: Array<{ text: string; start: number }>): Reading | undefined {
	const scan = scanOptions(CP, args);
	const destination = args.at(-1);
	// An expanded destination may name a skill file.
	if (!scan || !destination || UNPLAIN_TARGET.test(destination.text)) return undefined;
	created.push(destination);
	return { files: scan.operands.slice(0, -1) };
}

/** An INTERPRETERS program: its script operand runs. */
function interpreterPositions(interpreter: Interpreter, args: readonly Arg[]): Reading | undefined {
	const index = interpreterScript(interpreter, args);
	if (index === undefined) return undefined;
	// The script may write a file its arguments name; an expanded argument may name a skill file.
	if (args.slice(index + 1).some(({ text }) => EXPANSION.test(text))) return undefined;
	const script = args[index]!.word;
	return { files: [script], script };
}

/** A READERS program: every non-option argument but the value of an output option is read. */
function readerPositions(args: readonly Arg[]): Reading | undefined {
	const files: Word[] = [];
	for (let index = 0; index < args.length; index++) {
		const { text, word } = args[index]!;
		const output = outputOption(text);
		if (!output) {
			if (!text.startsWith("-")) files.push(word);
			continue;
		}
		// The value of an output option is never a position, and an expanded one may name a skill file.
		const value = output.attached ? text : (args[index + 1]?.text ?? "");
		if (EXPANSION.test(value)) return undefined;
		if (!output.attached) index++;
	}
	return { files };
}

/** `test` and `[`: file operands unless the test compares strings or numbers. */
function testPositions(args: readonly Arg[]): Reading {
	if (args.some(({ text }) => TEST_COMPARISONS.test(text))) return { files: [] };
	return { files: [], tested: args.filter(({ text }) => !text.startsWith("-") && text !== "]" && text !== "!").map(({ word }) => word) };
}

/** A FILTERS program: no positions; its arguments may name files it creates. */
function filterPositions(program: string, args: readonly Arg[], created: Array<{ text: string; start: number }>): Reading | undefined {
	if (WRITING_FILTERS.has(program) && args.some(({ text }) => EXPANSION.test(text))) return undefined;
	if (!PRINTERS.has(program)) created.push(...args);
	return { files: [] };
}

/**
 * The read or execute positions among one simple command's arguments, or undefined when
 * the command has a form the guard does not know, or one that may write a file the line
 * names through an expansion: then no token of the whole command line may be rewritten.
 * `created` receives the arguments that may name a file the command creates.
 */
function argumentPositions(program: string, args: readonly Arg[], created: Array<{ text: string; start: number }>): Reading | undefined {
	const tool = PATTERN_TOOLS.get(program);
	if (tool) return patternToolPositions(program, tool, args);
	if (program === "cp") return copyPositions(args, created);
	const interpreter = INTERPRETERS.get(program);
	if (interpreter) return interpreterPositions(interpreter, args);
	if (READERS.has(program)) return readerPositions(args);
	if (TESTS.has(program)) return testPositions(args);
	if (FILTERS.has(program)) return filterPositions(program, args, created);
	if (CLOSERS.has(program) && args.length === 0) return { files: [] };
	return undefined;
}

/**
 * Wrappers that run the command after them: options that take a separate
 * value, options that change the directory or skip the run (stop), leading
 * positional operands (`timeout`'s duration), and `NAME=value` words.
 */
type Wrapper = { values?: string[]; stop?: string[]; positional?: number; assignments?: boolean };
const WRAPPERS = new Map<string, Wrapper>(
	Object.entries({
		sudo: { values: ["-u", "-g", "-p", "-C", "-h", "-r", "-t", "-T", "-U"], stop: ["-i", "-s", "-D", "--login", "--shell", "--chdir"] },
		env: { values: ["-u", "--unset"], stop: ["-C", "--chdir", "-S", "--split-string"], assignments: true },
		time: {},
		nice: { values: ["-n"] },
		nohup: {},
		command: { stop: ["-v", "-V"] },
		exec: { values: ["-a"] },
		timeout: { values: ["-s", "-k", "--signal", "--kill-after"], positional: 1 },
	}),
);

/**
 * Skip a wrapper's options, assignments, and leading operands from `start`.
 *
 * @returns The index after them, "stop" when no command runs (`command -v` only
 * prints), or undefined when an option changes what runs or where.
 */
function skipWrapperArgs(name: string, wrapper: Wrapper, argv: readonly Arg[], start: number): number | "stop" | undefined {
	let k = start;
	let positional = wrapper.positional ?? 0;
	while (k < argv.length) {
		const word = argv[k].text;
		if (wrapper.assignments && ASSIGNMENT.test(word)) {
			k++;
			continue;
		}
		if (word.startsWith("-") && word.length > 1) {
			const width = wrapperOptionWidth(name, wrapper, word);
			if (typeof width !== "number") return width;
			k += width;
			continue;
		}
		if (positional <= 0) break;
		positional--;
		k++;
	}
	return k;
}

/** How many words a wrapper option takes; "stop" or undefined as for skipWrapperArgs. */
function wrapperOptionWidth(name: string, wrapper: Wrapper, word: string): number | "stop" | undefined {
	// `command -v` only prints; any other stop option changes what runs or where.
	if (wrapper.stop?.includes(word.split("=")[0])) return name === "command" ? "stop" : undefined;
	return wrapper.values?.includes(word) ? 2 : 1;
}

/**
 * The index of a simple command's command word, after leading assignments, reserved words,
 * and WRAPPERS; "stop" when no command runs, undefined when a wrapper changes the run.
 */
function commandWordIndex(argv: readonly Arg[]): number | "stop" | undefined {
	let k = 0;
	while (k < argv.length && ASSIGNMENT.test(argv[k].text)) k++;
	while (k < argv.length) {
		const name = argv[k].text;
		if (RESERVED.has(name)) {
			k++;
			continue;
		}
		const wrapper = WRAPPERS.get(name);
		if (!wrapper) return k;
		const next = skipWrapperArgs(name, wrapper, argv, k + 1);
		if (typeof next !== "number") return next;
		k = next;
	}
	return k;
}

/** What readOrExecWords collects across the simple commands of a line. */
type LineReading = {
	positions: Set<Word>;
	scripts: Set<Word>;
	// Words that may create the file they name, with their offsets (extra C).
	created: Array<{ text: string; start: number }>;
	tested: Word[];
};

/**
 * Group the words by simple command, without redirection targets and file descriptor
 * numbers; record `<file` targets in `inputs` and output targets in `created`.
 *
 * @returns The arguments of each simple command, or undefined when an output target is
 * not a plain word.
 */
function simpleCommands(command: string, words: readonly RecordedWord[], inputs: Word[], created: LineReading["created"]): Map<number, Arg[]> | undefined {
	const byCommand = new Map<number, Arg[]>();
	for (const { start, end, word } of words) {
		const text = command.slice(start, end);
		if (word.redirect === "in") inputs.push(word);
		if (word.redirect === "out") {
			// A target the guard cannot read statically may name a skill file.
			if (word.sub || UNPLAIN_TARGET.test(text)) return undefined;
			created.push({ text, start });
		}
		if (word.redirect !== null || word.fd) continue;
		const argv = byCommand.get(word.cmd) ?? [];
		argv.push({ text, word, start });
		byCommand.set(word.cmd, argv);
	}
	return byCommand;
}

/** Add one simple command's positions to `line`; false when the guard does not understand it. */
function readSimpleCommand(argv: Arg[], line: LineReading): boolean {
	// Words are recorded when they end: nested words can come first.
	argv.sort((a, b) => a.start - b.start);
	const k = commandWordIndex(argv);
	if (k === undefined) return false;
	if (k === "stop" || k >= argv.length) return true;
	return readCommandWord(argv[k], argv.slice(k + 1), line);
}

/** Add the positions of a command word and its arguments to `line`; false when the guard does not understand them. */
function readCommandWord(commandWord: Arg, args: Arg[], line: LineReading): boolean {
	// A command word that is expanded, quoted, or escaped names a program the guard cannot know.
	if (/[$`'"\\]/.test(commandWord.text)) return false;
	if (commandWord.text.includes("/") && !commandWord.text.startsWith("/")) {
		// A program run by relative path: understood only as a skill script the caller
		// rewrites (scripts). It may write what its arguments name, so an expanded one
		// may name a skill file.
		if (args.some(({ text }) => EXPANSION.test(text))) return false;
		line.positions.add(commandWord.word);
		line.scripts.add(commandWord.word);
		line.created.push(...args);
		return true;
	}
	const program = commandWord.text.slice(commandWord.text.lastIndexOf("/") + 1);
	const found = argumentPositions(program, args, line.created);
	if (!found) return false;
	line.positions.add(commandWord.word);
	for (const word of found.files) line.positions.add(word);
	if (found.script) line.scripts.add(found.script);
	if (found.tested) line.tested.push(...found.tested);
	return true;
}

/** The path a position word names: the part after its last `=`, without a leading `./`. */
const pathOf = (text: string) => text.slice(text.lastIndexOf("=") + 1).replace(/^\.\//, "");

// A tested path is rewritten only together with a read or run of the same path, so the
// test and the use agree (`if [ -f x/y ]; then x/y; fi`); a test alone asks about the workspace.
function addTestedPositions(command: string, words: readonly RecordedWord[], line: LineReading): void {
	const used = new Set(words.filter(({ word }) => line.positions.has(word)).map(({ start, end }) => pathOf(command.slice(start, end))));
	for (const { start, end, word } of words) if (line.tested.includes(word) && used.has(pathOf(command.slice(start, end)))) line.positions.add(word);
}

/**
 * Extra C: a later occurrence of a path the command may have created is not rewritten.
 *
 * @returns False when that occurrence is a script word.
 */
function dropCreatedPositions(command: string, words: readonly RecordedWord[], line: LineReading): boolean {
	for (const { start, end, word } of words) {
		if (!line.positions.has(word)) continue;
		const path = pathOf(command.slice(start, end));
		if (line.created.some((earlier) => earlier.start < start && pathOf(earlier.text) === path)) {
			line.positions.delete(word);
			// A created script is not the skill's: the caller must not rewrite the line.
			if (line.scripts.has(word)) return false;
		}
	}
	return true;
}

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
function readOrExecWords(command: string, words: readonly RecordedWord[]): { positions: Set<Word>; scripts: Set<Word>; understood: boolean } {
	const line: LineReading = { positions: new Set(), scripts: new Set(), created: [], tested: [] };
	const notUnderstood = { positions: line.positions, scripts: line.scripts, understood: false };
	const inputs: Word[] = [];
	const byCommand = simpleCommands(command, words, inputs, line.created);
	if (!byCommand) return notUnderstood;
	for (const argv of byCommand.values()) if (!readSimpleCommand(argv, line)) return notUnderstood;
	for (const word of inputs) line.positions.add(word);
	addTestedPositions(command, words, line);
	if (!dropCreatedPositions(command, words, line)) return notUnderstood;
	return { positions: line.positions, scripts: line.scripts, understood: true };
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
