import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import picomatch from "picomatch";
import { parseFrontmatter, type Skill, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { neutralizeDynamicPlaceholders } from "./skill-refs";
import { withoutShellComments } from "./command-bases";

/**
 * The skill catalog: immutable SkillDocument records (one parse per file
 * revision), glob matching, skill-resource path resolution, and the catalog
 * state, a projection of pi's own loaded skills (`pi.getCommands()`). Catalog
 * instances are created per extension instance.
 */

export type SkillRecord = {
	name: string;
	filePath: string;
	baseDir: string;
	globs?: string[];
	disableModelInvocation?: boolean;
};

/** One parsed SKILL.md: identity fields, raw content, bodies, and frontmatter flags. */
export type SkillDocument = {
	filePath: string;
	raw: string;
	body: string;
	normalizedBody: string;
	passiveNormalizedBody: string;
	globs?: string[];
	disableModelInvocation: boolean;
	model?: string;
	thinking?: string;
	name?: string;
	description?: string;
};

export function homePath(path: string): string {
	return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function realpathOrResolve(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		return resolve(path);
	}
}

/**
 * A tool input string without its comments: a shell or Python `#` comment where the shell
 * scan sees one (outside quotes, at a word start, also right after `;`), and a line whose
 * first non-blank characters are `//`. A `//` inside a line (a URL) stays. When in doubt
 * nothing is stripped: a missed comment is the safer error.
 */
export function withoutComments(text: string): string {
	return withoutShellComments(text).replace(/^[ \t]*\/\/[^\n]*/gm, "");
}

export function normalizeSkillText(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

type TextBearingContent = { type: string; text?: string };

export function contentText(content: string | readonly TextBearingContent[]): string {
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("\n");
}

/** True when the tool result text actually contains the skill's body opening. */
export function resultConfirmsSkillBody(resultText: string, skillBody: string): boolean {
	const body = normalizeSkillText(skillBody);
	if (!body) return false;
	return normalizeSkillText(resultText).includes(body.slice(0, 80));
}

/** True when the result contains the complete normalized skill body. */
export function resultConfirmsFullSkillBody(resultText: string, skillBody: string): boolean {
	const body = normalizeSkillText(skillBody);
	if (!body) return false;
	return normalizeSkillText(resultText).includes(body);
}

const skillDocumentCache = new Map<string, { revision: string; doc: SkillDocument }>();

/**
 * Parse a SKILL.md once per file revision. Cached on mtime, ctime, size and inode
 * (a rewrite that keeps or restores the mtime, or a file replaced by rename) so a turn that
 * confirms bodies, decorates reads, and expands references reads each file
 * at most once. Invalid-YAML files yield undefined: without parseable
 * frontmatter no body can be confirmed from them.
 */
export function skillDocument(filePath: string): SkillDocument | undefined {
	try {
		const { mtimeMs, ctimeMs, size, ino } = statSync(filePath);
		const revision = `${mtimeMs}:${ctimeMs}:${size}:${ino}`;
		const cached = skillDocumentCache.get(filePath);
		if (cached && cached.revision === revision) return cached.doc;
		const doc = buildSkillDocument(filePath, readFileSync(filePath, "utf-8"));
		skillDocumentCache.set(filePath, { revision, doc });
		return doc;
	} catch {
		skillDocumentCache.delete(filePath);
		return undefined;
	}
}

function buildSkillDocument(filePath: string, raw: string): SkillDocument {
	const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(raw);
	const globsValue = frontmatter.globs;
	const globs = Array.isArray(globsValue)
		? globsValue.filter((glob): glob is string => typeof glob === "string" && glob.length > 0)
		: typeof globsValue === "string" && globsValue.length > 0
			? [globsValue]
			: undefined;
	const stringField = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);
	const trimmed = body.trim();
	return {
		filePath,
		raw,
		body: trimmed,
		normalizedBody: normalizeSkillText(trimmed),
		passiveNormalizedBody: normalizeSkillText(neutralizeDynamicPlaceholders(trimmed)),
		globs: globs && globs.length ? globs : undefined,
		disableModelInvocation: frontmatter["disable-model-invocation"] === true,
		model: stringField(frontmatter.model),
		thinking: stringField(frontmatter.thinking),
		name: stringField(frontmatter.name),
		description: stringField(frontmatter.description),
	};
}

function sameSkillRecords(left: SkillRecord, right: SkillRecord): boolean {
	if (left.filePath !== right.filePath || left.baseDir !== right.baseDir) return false;
	if (left.disableModelInvocation !== right.disableModelInvocation) return false;
	if (left.globs?.length !== right.globs?.length) return false;
	return (left.globs ?? []).every((glob, index) => glob === right.globs?.[index]);
}

function sameSkillMaps(left: Map<string, SkillRecord>, right: Map<string, SkillRecord>): boolean {
	if (left.size !== right.size) return false;
	for (const [name, skill] of left) {
		const next = right.get(name);
		if (!next || !sameSkillRecords(skill, next)) return false;
	}
	return true;
}

/** CLI `--skill <path>` / `--skill=<path>` entries from the live pi invocation. */
export function cliSkillPaths(argv: string[] = process.argv): string[] {
	const out: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--skill" && argv[i + 1] !== undefined) {
			out.push(argv[i + 1]!);
			i++;
		} else if (arg.startsWith("--skill=")) {
			out.push(arg.slice("--skill=".length));
		}
	}
	return out.map(homePath).filter(Boolean);
}

/** True when pi runs with `--no-skills`/`-ns`: skill discovery is disabled. */
export function cliSkillsOnly(argv: string[] = process.argv): boolean {
	return argv.includes("--no-skills") || argv.includes("-ns");
}

// ---------------------------------------------------------------------------
// Glob matching (picomatch)
// ---------------------------------------------------------------------------

/** Returns true if the skill has non-empty globs configured. */
export function hasGlobs(skill: SkillRecord): boolean {
	return Array.isArray(skill.globs) && skill.globs.length > 0;
}

/**
 * True when globs may auto-inject the skill. `isManual` checks the effective
 * disable-model-invocation flag; it defaults to the frontmatter value.
 */
export function hasAutoInjectableGlobs(skill: SkillRecord, isManual = (candidate: SkillRecord) => candidate.disableModelInvocation === true): boolean {
	return hasGlobs(skill) && !isManual(skill);
}

const globMatchers = new Map<string, (path: string) => boolean>();

/**
 * One compiled matcher per glob list and workspace. A pattern without a `/`
 * matches the file name in any directory. A pattern with a `/` matches the
 * path relative to the workspace; one that starts with `**\/` also matches
 * the absolute path, so it reaches files at any depth outside the workspace.
 */
function globMatcher(globs: string[], workspace: string): (path: string) => boolean {
	const key = JSON.stringify([workspace, globs]);
	const cached = globMatchers.get(key);
	if (cached) return cached;
	const bare = globs.filter((glob) => !glob.includes("/"));
	const slashed = globs.filter((glob) => glob.includes("/"));
	const anyDepth = slashed.filter((glob) => glob.startsWith("**/"));
	const byName = bare.length > 0 ? picomatch(bare, { dot: true, basename: true }) : () => false;
	const byRelative = slashed.length > 0 ? picomatch(slashed, { dot: true }) : () => false;
	const byAbsolute = anyDepth.length > 0 ? picomatch(anyDepth, { dot: true }) : () => false;
	const matcher = (path: string) => {
		const absolute = resolve(workspace, path);
		const rel = relative(workspace, absolute);
		const inWorkspace = rel !== "" && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel);
		return byName(absolute) || (inWorkspace && byRelative(rel)) || byAbsolute(absolute);
	};
	globMatchers.set(key, matcher);
	return matcher;
}

/** Check if a file path (absolute, or relative to the workspace) matches any of the glob patterns. */
export function matchesGlobs(filePath: string, globs: string[], workspace: string): boolean {
	if (globs.length === 0) return false;
	return globMatcher(globs, workspace)(filePath);
}

// ---------------------------------------------------------------------------
// Skill-resource path resolution (command rewriting and dynamic shell)
// ---------------------------------------------------------------------------

function cleanRelativePath(relPath: string): string | undefined {
	if (isAbsolute(relPath) || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(relPath) || relPath.startsWith("$")) return undefined;
	const clean = relPath.replace(/^\.\//, "");
	if (!clean || clean === "." || clean.startsWith("../")) return undefined;
	// A segment that starts with a dot (.git, .pi, ..) never names a bundled resource.
	if (clean.split("/").some((segment) => segment.startsWith("."))) return undefined;
	return clean;
}

/** Only regular files are skill resources: never a directory such as tests/ or scripts/. */
function isRegularFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function isInsideDir(path: string, dir: string): boolean {
	const target = resolve(path);
	const root = resolve(dir);
	return target === root || target.startsWith(root + "/");
}

function resolveSkillResource(skill: SkillRecord, relPath: string): string | undefined {
	const clean = cleanRelativePath(relPath);
	if (!clean) return undefined;
	const candidate = resolve(skill.baseDir, clean);
	return isInsideDir(candidate, skill.baseDir) && isRegularFile(candidate) ? candidate : undefined;
}

export function cwdPathExists(cwd: string, relPath: string): boolean {
	return !isAbsolute(relPath) && existsSync(resolve(cwd, relPath));
}

export function substitutePiPathVars(value: string, cwd: string, skill?: SkillRecord): string {
	let substituted = value.replace(/\$\{PI_WORKSPACE\}|\$PI_WORKSPACE\b/g, cwd);
	if (skill) substituted = substituted.replace(/\$\{PI_SKILL_DIR\}|\$PI_SKILL_DIR\b/g, skill.baseDir);
	return substituted;
}

// ---------------------------------------------------------------------------
// Catalog instance
// ---------------------------------------------------------------------------

export type SkillCatalog = ReturnType<typeof createSkillCatalog>;

/** The slice of pi.getCommands() the catalog projects (public SlashCommandInfo shape). */
export type SkillCommand = Pick<SlashCommandInfo, "name" | "source" | "sourceInfo">;

/** The slice of a run's `before_agent_start` `systemPromptOptions` the catalog reads. */
type RunSkillOptions = { readonly skills: ReadonlyArray<Pick<Skill, "name" | "filePath" | "disableModelInvocation">> };

const SKILL_COMMAND_PREFIX = "skill:";

/** The skill name and file of a command pi loaded from a skill; undefined for any other command. */
function loadedSkillCommand(command: SkillCommand): { name: string; filePath: string } | undefined {
	if (command.source !== "skill" || !command.name.startsWith(SKILL_COMMAND_PREFIX)) return undefined;
	const filePath = command.sourceInfo?.path;
	if (!filePath) return undefined;
	return { name: command.name.slice(SKILL_COMMAND_PREFIX.length), filePath };
}

/**
 * How long tool events may reuse what the catalog last read from the skill
 * files (frontmatter globs and disable flag, real paths) without touching the
 * disk again. A turn boundary (`expireFileChecks`) ends the window early, and
 * every other sync point reads the files afresh, so an edited SKILL.md shows
 * from the next turn on, or after this long within one long turn.
 */
const FILE_CHECK_REUSE_MS = 1000;

/**
 * The catalog mirrors pi's loaded skill set exactly: `sync` takes the skill
 * entries of `pi.getCommands()`, which project pi's live resource loader. That
 * set already holds every source (settings, packages, default roots, CLI flags,
 * extension `skillPaths`) under pi's own precedence and `--no-skills` policy,
 * so the catalog never replays discovery. Extension skills only join that set
 * after `session_start`, so callers sync at each point of use.
 */
export function createSkillCatalog(options: { onCatalogChange?: () => void } = {}) {
	let skills = new Map<string, SkillRecord>();
	let skillList: SkillRecord[] = [];
	/** Reads pi's current commands; present only while connected. */
	let readCommands: (() => ReadonlyArray<SkillCommand>) | undefined;
	/** The latest run's prompt options, held by reference (see `observeRun`). */
	let runOptions: RunSkillOptions | undefined;
	/** When the last sync read every skill file (performance.now()); undefined after a turn boundary. */
	let filesCheckedAt: number | undefined;
	/** Real path per skill file path, kept while the catalog and its file-check window hold. */
	let realPaths = new Map<string, string>();

	/**
	 * `realpathOrResolve(filePath)`, remembered until the catalog changes or the
	 * next sync that reads the skill files (at most FILE_CHECK_REUSE_MS, never
	 * across a turn): an identity key for hot loops, not for trust decisions.
	 */
	function realPathOf(filePath: string): string {
		let real = realPaths.get(filePath);
		if (real === undefined) {
			real = realpathOrResolve(filePath);
			realPaths.set(filePath, real);
		}
		return real;
	}

	function findSkillForPath(path: string): SkillRecord | undefined {
		const targetPath = resolve(path);
		const known = skillList;
		const exact = known.find((skill) => resolve(skill.filePath) === targetPath);
		if (exact) return exact;

		const target = realpathOrResolve(path);
		const matching = known.find((skill) => realPathOf(skill.filePath) === target);
		// Under --no-skills, an arbitrary on-disk SKILL.md must not become an
		// ad-hoc catalog record; only entries pi actually loaded still resolve.
		// Only a file named exactly SKILL.md: docs/MY_SKILL.md is an ordinary file.
		if (!cliSkillsOnly() && basename(path) === "SKILL.md" && existsSync(path)) {
			const baseDir = dirname(path);
			return { name: matching?.name ?? baseDir.split(/[\\/]/).pop() ?? "skill", filePath: path, baseDir };
		}
		return matching;
	}

	/**
	 * Every skill whose SKILL.md the command names, in order of first mention.
	 * A path in a comment names nothing; a path behind ~ or $HOME names the file
	 * there, with the shell's HOME (os.homedir() can be cached).
	 */
	function findSkillsReferencedByCommand(command: string, cwd: string): SkillRecord[] {
		const found: SkillRecord[] = [];
		for (const match of withoutComments(command).matchAll(/(?:^|[\s"'])((?:[^\s"']*\/)?SKILL\.md)\b/g)) {
			const rawPath = match[1]?.replace(/^(?:~|\$HOME|\$\{HOME\})(?=\/)/, () => process.env.HOME || homedir());
			if (!rawPath) continue;
			const path = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
			const skill = findSkillForPath(path);
			if (skill && !found.some((known) => known.filePath === skill.filePath)) found.push(skill);
		}
		return found;
	}

	/** A skill-resource path, resolved against one preferred skill or the one skill that owns it. */
	function resolveRelativeResource(relPath: string, preferredSkill?: SkillRecord): string | undefined {
		if (preferredSkill) return resolveSkillResource(preferredSkill, relPath);

		const clean = cleanRelativePath(relPath);
		if (!clean) return undefined;
		const matches: string[] = [];
		for (const skill of skills.values()) {
			const candidate = resolve(skill.baseDir, clean);
			if (isInsideDir(candidate, skill.baseDir) && isRegularFile(candidate)) matches.push(candidate);
		}
		return matches.length === 1 ? matches[0] : undefined;
	}

	/** The record for one loaded skill; globs and the disable flag come from its frontmatter. */
	function skillRecordFromCommand(name: string, filePath: string): SkillRecord {
		const doc = skillDocument(filePath);
		return {
			name,
			filePath,
			baseDir: dirname(filePath),
			globs: doc?.globs,
			disableModelInvocation: doc?.disableModelInvocation || undefined,
		};
	}

	function commitCatalog(next: Map<string, SkillRecord>): void {
		if (sameSkillMaps(skills, next)) return;
		skills = next;
		skillList = Array.from(next.values());
		realPaths = new Map();
		options.onCatalogChange?.();
	}

	/**
	 * Replace the catalog with pi's current loaded skills: pi's chosen path wins
	 * a name collision, skills pi no longer loads disappear, and an empty
	 * snapshot empties the catalog. Unchanged content keeps the same map, so
	 * observers only see a change when one happened.
	 */
	function sync(commands: ReadonlyArray<SkillCommand>): void {
		syncCommands(commands, false);
	}

	/**
	 * `reuseFileChecks`: within the file-check window, a skill pi still loads
	 * from the same path keeps its record without a new stat; new or moved
	 * skills are always read. Membership always follows `commands`.
	 */
	function syncCommands(commands: ReadonlyArray<SkillCommand>, reuseFileChecks: boolean): void {
		const reuse = reuseOrRestartFileChecks(reuseFileChecks);
		const next = new Map<string, SkillRecord>();
		for (const command of commands) {
			const loaded = loadedSkillCommand(command);
			if (!loaded || next.has(loaded.name)) continue;
			const previous = reuse ? skills.get(loaded.name) : undefined;
			next.set(loaded.name, previous?.filePath === loaded.filePath ? previous : skillRecordFromCommand(loaded.name, loaded.filePath));
		}
		commitCatalog(next);
	}

	/** Whether this sync may reuse the last file checks: `allowed` and inside their window. Otherwise a new window starts now. */
	function reuseOrRestartFileChecks(allowed: boolean): boolean {
		const now = performance.now();
		if (allowed && filesCheckedAt !== undefined && now - filesCheckedAt < FILE_CHECK_REUSE_MS) return true;
		filesCheckedAt = now;
		realPaths = new Map();
		return false;
	}

	/** A turn boundary: the next sync reads every skill file again. */
	function expireFileChecks(): void {
		filesCheckedAt = undefined;
	}

	/**
	 * Pi's action methods (`getCommands`) throw before the session starts and on
	 * a stale instance after reload or shutdown. The catalog therefore reads
	 * them only between `connect` (session start) and `disconnect` (shutdown).
	 */
	function connect(read: () => ReadonlyArray<SkillCommand>): void {
		readCommands = read;
	}

	function disconnect(): void {
		readCommands = undefined;
		runOptions = undefined;
	}

	/**
	 * Keep the run's `systemPromptOptions` from `before_agent_start`. Pi passes
	 * every handler of that event the same object and renders the model's skill
	 * catalog from its `skills` after the last one, so another extension can set
	 * `disableModelInvocation` there (pi-token-burden's Manual choices). Holding
	 * the object and reading it at use time sees those edits whatever the
	 * extension load order. Keep the options across agent_end: Pi can continue
	 * the same prepared run without firing before_agent_start again.
	 */
	function observeRun(options: RunSkillOptions): void {
		runOptions = options;
	}

	/**
	 * The effective disable-model-invocation flag: the latest run's value for
	 * this skill, or its frontmatter when no run lists it.
	 */
	function modelInvocationDisabled(skill: SkillRecord): boolean {
		const runSkill = runOptions?.skills.find((entry) => entry.name === skill.name && entry.filePath === skill.filePath);
		return runSkill ? runSkill.disableModelInvocation === true : skill.disableModelInvocation === true;
	}

	/** Sync from the connected source; does nothing while disconnected. */
	function syncFromPi(): void {
		if (readCommands) syncCommands(readCommands(), false);
	}

	/**
	 * Sync for hot paths (every tool call and result): membership from pi as
	 * always, file-derived fields reused inside the file-check window.
	 * `skillDocument()` itself still stats on every use, so delivered and
	 * compared bodies are always current.
	 */
	function syncFromPiCached(): void {
		if (readCommands) syncCommands(readCommands(), true);
	}

	return {
		get skills() {
			return skills;
		},
		get skillList() {
			return skillList;
		},
		sync,
		connect,
		disconnect,
		syncFromPi,
		syncFromPiCached,
		expireFileChecks,
		observeRun,
		modelInvocationDisabled,
		findSkillForPath,
		findSkillsReferencedByCommand,
		realPathOf,
		resolveRelativeResource,
	};
}
