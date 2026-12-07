import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createAgentSession,
	CustomEditor,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type EventBus,
	type ExtensionAPI,
	type ExtensionFactory,
	type ExtensionUIContext,
	type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type TranscriptContext } from "@earendil-works/pi-ai";
import { KeybindingsManager as TuiKeybindings, TUI_KEYBINDINGS, type AutocompleteProvider, type EditorTheme, type TUI } from "@earendil-works/pi-tui";
import extension from "../src/index";
import { SKILL_API_CHANNEL, type SkillApiDeliverReply, type SkillApiSuggestReply } from "../src/skill-events";
import { piDocsSkillFilePath } from "../src/pi-docs";
import { withInjectedReferences } from "./support/env";
import { visibleTerminalText } from "./support/terminal-text";

/**
 * Skills that extensions contribute through `resources_discover\`.skillPaths` reach
 * pi's resource loader only AFTER `session_start`, and no extension event fires
 * between that registration and the user's first keystroke. The catalog must
 * therefore read pi's live answer (`pi.getCommands()`) at each point of use
 * instead of replaying discovery. These tests run the shipped extension in a
 * real pi session (real resource loader, runner, input pipeline and read tool;
 * only the model is faux) next to a sibling extension that returns skillPaths,
 * and observe the user-visible seams: autocomplete, inline expansion, the public
 * skill API, and first-read history.
 */

const EXT_BODY = "EXT-PRO-BODY-MARKER";
const EXT_SKILL = `---\nname: extension-pro\ndescription: Extension supplied skill\n---\n\n${EXT_BODY} instructions.\n`;
const MANUAL_BODY = "MANUAL-ONLY-BODY-MARKER";
const MANUAL_SKILL = `---\nname: manual-only\ndescription: Manual skill\ndisable-model-invocation: true\nglobs: ["**/*.manual"]\n---\n\n${MANUAL_BODY} instructions.\n`;

function writeFile(path: string, text: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

/** A skill directory tree an extension would return from resources_discover. */
function writeExtensionSkills(root: string): { dir: string; extPath: string } {
	const dir = join(root, "ext-skills");
	const extPath = writeFile(join(dir, "extension-pro", "SKILL.md"), EXT_SKILL);
	writeFile(join(dir, "manual-only", "SKILL.md"), MANUAL_SKILL);
	return { dir, extPath };
}

type Workspace = { root: string; agentDir: string; cwd: string; cleanup: () => void };

/**
 * Hermetic agent dir, HOME, and env; the pi-docs skill stays off unless a test enables it.
 * The workspace is its own git root: pi collects `.agents/skills` from every ancestor of
 * the cwd up to the git root, so without the marker a TMPDIR below the real home (the quality
 * gate's disposable copies) would load the developer's own skills into every catalog.
 */
function workspace(options: { piDocs?: boolean; argv?: string[] } = {}): Workspace {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pbs-ext-paths-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const previousEnv = {
		HOME: process.env.HOME,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_BETTER_SKILLS_NO_PI_DOCS: process.env.PI_BETTER_SKILLS_NO_PI_DOCS,
	};
	const previousArgv = process.argv;
	process.env.HOME = join(root, "home");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	if (options.piDocs) delete process.env.PI_BETTER_SKILLS_NO_PI_DOCS;
	else process.env.PI_BETTER_SKILLS_NO_PI_DOCS = "1";
	if (options.argv) process.argv = options.argv;
	return {
		root,
		agentDir,
		cwd,
		cleanup: () => {
			process.argv = previousArgv;
			for (const [key, value] of Object.entries(previousEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(root, { recursive: true, force: true });
		},
	};
}

type Started = {
	session: AgentSession;
	faux: FauxProviderHandle;
	requests: TranscriptContext[];
	/** The event bus the extensions share (the public skill API channel). */
	events: () => EventBus;
	/** Autocomplete provider factories the shipped extension registered, newest last. */
	providerFactories: Array<(current: AutocompleteProvider) => AutocompleteProvider>;
	editorFactories: Array<(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => unknown>;
	errors: unknown[];
	dispose: () => void;
};

type StartOptions = {
	skillDirs?: string[];
	additionalSkillPaths?: string[];
	additionalExtensionPaths?: string[];
	noSkills?: boolean;
	sessionManager?: SessionManager;
	/** Extra extension factories (consumers, pathless tools). */
	extras?: ExtensionFactory[];
	toolNames?: string[];
	/** Runs before extensions bind, so startup runs (a session_start handler that triggers a turn) find their model responses. */
	beforeBind?: (faux: FauxProviderHandle) => void;
};

/** One real session: the shipped extension plus a sibling that returns skillPaths from resources_discover. */
async function startSession(ws: Workspace, options: StartOptions = {}): Promise<Started> {
	let events: EventBus | undefined;
	const capture: ExtensionFactory = (pi: ExtensionAPI) => {
		events = pi.events;
	};
	const sibling: ExtensionFactory = (pi: ExtensionAPI) => {
		pi.on("resources_discover", async () => ({ skillPaths: options.skillDirs ?? [] }));
	};
	const faux = fauxProvider();
	const runtime = await ModelRuntime.create({ authPath: join(ws.agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	runtime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
	const loader = new DefaultResourceLoader({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		settingsManager,
		noExtensions: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: options.noSkills,
		additionalSkillPaths: options.additionalSkillPaths,
		additionalExtensionPaths: options.additionalExtensionPaths,
		extensionFactories: [extension, sibling, capture, ...(options.extras ?? [])],
	});
	await loader.reload();
	const { session } = await createAgentSession({
		cwd: ws.cwd,
		agentDir: ws.agentDir,
		settingsManager,
		resourceLoader: loader,
		sessionManager: options.sessionManager ?? SessionManager.inMemory(ws.cwd),
		modelRuntime: runtime,
		model: faux.getModel(),
		thinkingLevel: "off",
		tools: options.toolNames ?? ["read"],
	});
	const providerFactories: Started["providerFactories"] = [];
	const editorFactories: Started["editorFactories"] = [];
	// SAFETY: A bare-minimum interactive UI context. The shipped extension only
	// registers an autocomplete provider and an editor component at session start;
	// every other UI member is unused on this path.
	const uiContext = {
		addAutocompleteProvider: (factory: (current: AutocompleteProvider) => AutocompleteProvider) => providerFactories.push(factory),
		getEditorComponent: () => undefined,
		setEditorComponent: (factory: Started["editorFactories"][number]) => editorFactories.push(factory),
	} as unknown as ExtensionUIContext;
	const errors: unknown[] = [];
	options.beforeBind?.(faux);
	try {
		await session.bindExtensions({ uiContext, onError: (error) => errors.push(error) });
	} catch (error) {
		session.dispose();
		throw error;
	}
	return {
		session,
		faux,
		requests: [],
		events: () => {
			if (!events) throw new Error("the capture extension never ran: session was not started");
			return events;
		},
		providerFactories,
		editorFactories,
		errors,
		dispose: () => session.dispose(),
	};
}

/** The user-role text of every request the next prompt makes (skill blocks ride there, not in the system prompt). */
async function promptAndCapture(started: Started, text: string): Promise<string> {
	const before = started.requests.length;
	started.faux.setResponses([
		(context) => {
			started.requests.push(structuredClone(context));
			return fauxAssistantMessage("ok");
		},
	]);
	await started.session.prompt(text);
	return started.requests
		.slice(before)
		.flatMap((request) => request.messages)
		.flatMap((message) =>
			message.role === "user"
				? [typeof message.content === "string" ? message.content : message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")]
				: [],
		)
		.join("\n");
}

/** The newest registration of a UI hook; a missing one means the extension never set it up. */
function newest<T>(registrations: readonly T[], what: string): T {
	const latest = registrations.at(-1);
	if (latest === undefined) throw new Error(`no ${what} was registered`);
	return latest;
}

function copies(text: string, needle: string): number {
	return text.split(needle).length - 1;
}

const noopProvider = (): AutocompleteProvider => ({
	getSuggestions: async () => null,
	applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
});

async function popupValues(started: Started, line: string): Promise<string[]> {
	const provider = newest(started.providerFactories, "autocomplete provider")(noopProvider());
	const suggestions = await provider.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
	return suggestions?.items.map((item) => item.value) ?? [];
}

function suggestViaApi(started: Started, query: string): string[] {
	let reply: SkillApiSuggestReply | undefined;
	started.events().emit(SKILL_API_CHANNEL, {
		version: 1,
		operation: "suggest",
		query,
		reply: (value: SkillApiSuggestReply) => {
			reply = value;
		},
	});
	return reply?.items.map((item) => item.value) ?? [];
}

function deliverViaApi(started: Started, names: string[]): SkillApiDeliverReply["outcomes"] | undefined {
	let reply: SkillApiDeliverReply | undefined;
	started.events().emit(SKILL_API_CHANNEL, {
		version: 1,
		operation: "deliver",
		names,
		reply: (value: SkillApiDeliverReply) => {
			reply = value;
		},
	});
	return reply?.outcomes;
}

describe("extension skillPaths before the first turn (real pi session)", () => {
	it("suggests an extension skill for a mid-line token before any message", async () => {
		const ws = workspace();
		const started = await startSession(ws, { skillDirs: [writeExtensionSkills(ws.root).dir] });
		try {
			expect(await popupValues(started, "coding-standards use /extension-pro")).toEqual(["skill:extension-pro"]);
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("expands a mid-text /skill: reference to an extension skill in the first message, without a popup", async () => {
		const ws = workspace();
		const started = await startSession(ws, { skillDirs: [writeExtensionSkills(ws.root).dir] });
		try {
			const sent = await promptAndCapture(started, "x use /skill:extension-pro now");
			expect(copies(sent, EXT_BODY)).toBe(1);
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("answers the public skill API (suggest and deliver) before the first turn", async () => {
		const ws = workspace();
		const started = await startSession(ws, { skillDirs: [writeExtensionSkills(ws.root).dir] });
		try {
			expect(suggestViaApi(started, "extension")).toEqual(["skill:extension-pro"]);
			expect(deliverViaApi(started, ["extension-pro"])).toEqual([{ name: "extension-pro", status: "delivered" }]);
			const sent = await promptAndCapture(started, "go");
			expect(copies(sent, EXT_BODY)).toBe(1);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("keeps all of it working after a reload", async () => {
		const ws = workspace();
		const started = await startSession(ws, { skillDirs: [writeExtensionSkills(ws.root).dir] });
		try {
			await started.session.reload();
			expect(await popupValues(started, "coding-standards use /extension-pro")).toEqual(["skill:extension-pro"]);
			expect(suggestViaApi(started, "extension")).toEqual(["skill:extension-pro"]);
			const sent = await promptAndCapture(started, "x use /skill:extension-pro now");
			expect(copies(sent, EXT_BODY)).toBe(1);
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("shows the ghost completion only after a popup request has synced the catalog", async () => {
		const ws = workspace();
		const started = await startSession(ws, { skillDirs: [writeExtensionSkills(ws.root).dir] });
		try {
			// pi-tui's real Editor, through the extension's real editor class. No provider is
			// attached to it, so no popup competes: the ghost reads the catalog cache alone.
			// SAFETY: The editor only asks its TUI to schedule a render and for the terminal size.
			const tui = { requestRender: () => {}, terminal: { rows: 24, columns: 80 } } as unknown as TUI;
			const identity = (text: string) => text;
			const theme: EditorTheme = {
				borderColor: identity,
				selectList: { selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity },
			};
			// SAFETY: The extension's editor class extends pi's CustomEditor and only calls the
			// keybinding manager's `matches`, which pi-tui's own manager (default bindings) implements.
			const keybindings = new TuiKeybindings(TUI_KEYBINDINGS) as KeybindingsManager;
			// SAFETY: setEditorComponent received the extension's SkillGhostEditor factory.
			const editor = newest(started.editorFactories, "editor component")(tui, theme, keybindings) as CustomEditor;
			editor.focused = true;
			for (const char of "use /extension-p") editor.handleInput(char);
			const visibleText = () => visibleTerminalText(editor.render(80).join("\n"));

			// Rendering never reads pi: the cache is still empty, so there is no ghost yet.
			expect(visibleText()).not.toContain("use /extension-pro");
			// The popup request (what pi-tui issues while typing) refreshes the cache.
			expect(await popupValues(started, "use /extension-p")).toEqual(["skill:extension-pro"]);
			expect(visibleText()).toContain("use /extension-pro");
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("keeps disable-model-invocation extension skills manually invocable", async () => {
		const ws = workspace();
		const started = await startSession(ws, { skillDirs: [writeExtensionSkills(ws.root).dir] });
		try {
			const sent = await promptAndCapture(started, "x use /skill:manual-only now");
			expect(copies(sent, MANUAL_BODY)).toBe(1);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});
});

describe("pi's skill precedence decides the catalog (real pi session)", () => {
	const CLI_BODY = "CLI-DUP-BODY-MARKER";
	const PROJECT_BODY = "PROJECT-DUP-BODY-MARKER";
	const dupSkill = (body: string) => `---\nname: dup\ndescription: Collision fixture\n---\n\n${body} instructions.\n`;

	it("resolves a name collision with a CLI package skill to the path pi itself chose", async () => {
		const ws = workspace();
		// A package passed on the command line (\`pi -e <dir>\`): pi prepends its skills to the loaded set.
		const packageDir = join(ws.root, "cli-package");
		writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "cli-package", pi: { skills: ["./skills"] } }));
		const cliPath = writeFile(join(packageDir, "skills", "dup", "SKILL.md"), dupSkill(CLI_BODY));
		writeFile(join(ws.cwd, ".pi", "skills", "dup", "SKILL.md"), dupSkill(PROJECT_BODY));
		const started = await startSession(ws, { additionalExtensionPaths: [packageDir] });
		try {
			const winner = started.session.resourceLoader.getSkills().skills.find((skill) => skill.name === "dup");
			// The collision must be real: pi keeps the CLI package copy and shadows the project copy.
			expect(winner?.filePath).toBe(cliPath);
			const sent = await promptAndCapture(started, "x use /skill:dup now");
			expect(copies(sent, CLI_BODY)).toBe(1);
			expect(copies(sent, PROJECT_BODY)).toBe(0);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("keeps an explicit CLI skill under --no-skills and drops discovered skills", async () => {
		const ws = workspace();
		const cliPath = writeFile(join(ws.root, "cli-skills", "dup", "SKILL.md"), dupSkill(CLI_BODY));
		writeFile(join(ws.cwd, ".pi", "skills", "project-only", "SKILL.md"), `---\nname: project-only\ndescription: p\n---\n\nPROJECT-ONLY-MARKER\n`);
		process.argv = ["pi", "--no-skills", "--skill", dirname(cliPath)];
		const started = await startSession(ws, { additionalSkillPaths: [dirname(cliPath)], noSkills: true });
		try {
			expect(await popupValues(started, "use /dup")).toEqual(["skill:dup"]);
			expect(await popupValues(started, "use /project-only")).toEqual([]);
			const sent = await promptAndCapture(started, "x use /skill:dup and /skill:project-only now");
			expect(copies(sent, CLI_BODY)).toBe(1);
			expect(copies(sent, "PROJECT-ONLY-MARKER")).toBe(0);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});
});

describe("generated pi-docs skill (real pi session)", () => {
	it("expands /skill:pi-docs mid-text in the first message", async () => {
		const ws = workspace({ piDocs: true });
		const started = await startSession(ws);
		try {
			const generatedPath = piDocsSkillFilePath(ws.agentDir);
			const sent = await promptAndCapture(started, "x use /skill:pi-docs now");
			expect(sent).toContain(`<skill name="pi-docs" location="${generatedPath}">`);
			expect(sent).toContain("Main documentation:");
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("stands down for a user-authored pi-docs skill that wins pi's collision", async () => {
		const ws = workspace({ piDocs: true });
		writeFile(join(ws.agentDir, "skills", "pi-docs", "SKILL.md"), `---\nname: pi-docs\ndescription: mine\n---\n\nUSER-PI-DOCS-MARKER\n`);
		const started = await startSession(ws);
		try {
			const sent = await promptAndCapture(started, "x use /skill:pi-docs now");
			expect(copies(sent, "USER-PI-DOCS-MARKER")).toBe(1);
			expect(sent).not.toContain(piDocsSkillFilePath(ws.agentDir));
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});
});

describe("first-read history of a resumed session (real pi session)", () => {
	const LONG_BODY = Array.from({ length: 12 }, (_, index) => `Line ${index + 1} of the extension guide.`).join("\n");
	const LONG_SKILL = `---\nname: extension-pro\ndescription: Extension supplied skill\n---\n\n${LONG_BODY}\n`;

	/** A tool with no path input that returns a skill file's contents: the load has no structured path. */
	const pathlessLoader =
		(skillPath: string): ExtensionFactory =>
		(pi) => {
			pi.registerTool({
				name: "load_guide",
				label: "load_guide",
				description: "Load the guide",
				// SAFETY: A plain JSON schema stands in for pi's TypeBox schema; the tool takes no input.
				parameters: { type: "object", properties: {} } as never,
				execute: async () => ({ content: [{ type: "text", text: readFileSync(skillPath, "utf-8") }], details: {} }),
			});
		};

	it("keeps offset and limit on a later read of an extension skill loaded earlier by a pathless tool", async () => {
		const ws = workspace();
		const skillDir = join(ws.root, "ext-skills");
		const skillPath = writeFile(join(skillDir, "extension-pro", "SKILL.md"), LONG_SKILL);
		const sessionDir = join(ws.root, "sessions");
		mkdirSync(sessionDir, { recursive: true });
		const first = await startSession(ws, {
			skillDirs: [skillDir],
			sessionManager: SessionManager.create(ws.cwd, sessionDir),
			extras: [pathlessLoader(skillPath)],
			toolNames: ["read", "load_guide"],
		});
		let second: Started | undefined;
		try {
			first.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("load_guide", {})]), () => fauxAssistantMessage("loaded")]);
			await first.session.prompt("load the guide");
			const sessionFile = first.session.sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("the first session was not persisted");
			first.dispose();

			// A fresh pi process over the same session file: new extension instances.
			second = await startSession(ws, {
				skillDirs: [skillDir],
				sessionManager: SessionManager.open(sessionFile),
				extras: [pathlessLoader(skillPath)],
				toolNames: ["read", "load_guide"],
			});
			second.faux.setResponses([
				() => fauxAssistantMessage([fauxToolCall("read", { path: skillPath, offset: 9, limit: 2 })]),
				() => fauxAssistantMessage("done"),
			]);
			await second.session.prompt("read lines 9 and 10 of the guide");
			const results = second.session.sessionManager
				.getBranch()
				.flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "read" ? [entry.message] : []));
			expect(results).toHaveLength(1);
			const text = JSON.stringify(results[0].content);
			// File line 9 is "Line 4 ..."; the ranged result is exactly lines 9-10.
			expect(text).toContain("Line 4 of the extension guide.");
			expect(text).toContain("Line 5 of the extension guide.");
			expect(text).not.toContain("Line 1 of the extension guide.");
			expect(text).not.toContain("Line 12 of the extension guide.");
		} finally {
			first.dispose();
			second?.dispose();
			ws.cleanup();
		}
	});
});

describe("history refresh and residency across the discovery boundary (real pi session)", () => {
	const noInput = { type: "object", properties: {} } as never;
	const textTool =
		(name: string, text: () => string): ExtensionFactory =>
		(pi) => {
			pi.registerTool({
				name,
				label: name,
				description: name,
				// SAFETY: A plain JSON schema stands in for pi's TypeBox schema; the tool takes no input.
				parameters: noInput,
				execute: async () => ({ content: [{ type: "text", text: text() }], details: {} }),
			});
		};
	const readResults = (session: AgentSession) =>
		session.sessionManager
			.getBranch()
			.flatMap((entry) =>
				entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "read" ? [JSON.stringify(entry.message.content)] : [],
			);
	const skillRows = (session: AgentSession) =>
		session.sessionManager.getBranch().flatMap((entry) => (entry.type === "custom_message" && entry.customType === "skill" ? [String(entry.content)] : []));

	it("keeps a first read reserved before discovery whole when history refreshes during the run", async () => {
		const ws = workspace();
		const TAIL = "TAIL-MUST-BE-DELIVERED";
		const longBody = Array.from({ length: 2100 }, (_, index) => `Rule ${index + 1} for long guide.`).join("\n");
		const skillPath = writeFile(join(ws.cwd, ".pi", "skills", "long", "SKILL.md"), `---\nname: long\ndescription: Long guide\n---\n\n${longBody}\n${TAIL}\n`);
		// Discovery adds an extension skill while the read is pending, so the catalog really changes and forces a history refresh.
		const extraDir = join(ws.root, "extra-skills");
		writeFile(join(extraDir, "extra", "SKILL.md"), "---\nname: extra\ndescription: Extra guide\n---\n\nExtra guide body.\n");
		// A startup run's read is prepared (and reserved) before discovery finishes; a later tool call comes after it.
		let readPrepared!: () => void;
		let discoveryEntered!: () => void;
		const prepared = new Promise<void>((resolve) => {
			readPrepared = resolve;
		});
		const discovering = new Promise<void>((resolve) => {
			discoveryEntered = resolve;
		});
		const startup: ExtensionFactory = (pi) => {
			pi.on("session_start", async () => {
				pi.sendMessage({ customType: "startup", content: "read the guide, then ping", display: false }, { triggerTurn: true });
				await prepared;
			});
			pi.on("resources_discover", () => {
				discoveryEntered();
			});
			pi.on("tool_call", async (event) => {
				if (event.toolName !== "read") return;
				readPrepared();
				await discovering;
			});
		};
		const started = await startSession(ws, {
			skillDirs: [extraDir],
			extras: [textTool("ping", () => "pong"), startup],
			toolNames: ["read", "ping"],
			beforeBind: (faux) =>
				faux.setResponses([
					() => fauxAssistantMessage([fauxToolCall("read", { path: skillPath, offset: 1, limit: 1 }), fauxToolCall("ping", {})]),
					() => fauxAssistantMessage("done"),
				]),
		});
		try {
			await started.session.waitForIdle();
			const results = readResults(started.session);
			expect(results).toHaveLength(1);
			expect(results[0]).toContain(TAIL);
			expect(results[0]).not.toContain("Use offset=");
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("refreshes first-read history when extension skills appear after an early rebuild", async () => {
		const ws = workspace();
		const lines = Array.from({ length: 12 }, (_, index) => `Line ${index + 1} of the extension guide.`).join("\n");
		const skillDir = join(ws.root, "ext-skills");
		const skillPath = writeFile(join(skillDir, "guide", "SKILL.md"), `---\nname: guide\ndescription: Extension guide\n---\n\n${lines}\n`);
		// After a reload, a startup run overlaps discovery: its turn starts before pi applies the extension's skill paths.
		const discoveryGate: ExtensionFactory = (pi) => {
			let release = () => {};
			let reloading = false;
			let startupDone = Promise.resolve();
			pi.on("session_start", (event) => {
				if (event.reason !== "reload") return;
				reloading = true;
				startupDone = new Promise<void>((resolve) => {
					release = resolve;
				});
				pi.sendMessage({ customType: "startup", content: "ping", display: false }, { triggerTurn: true });
			});
			pi.on("resources_discover", async (event) => {
				if (event.reason === "reload") await startupDone;
				return { skillPaths: [skillDir] };
			});
			pi.on("agent_end", () => {
				if (!reloading) return;
				reloading = false;
				release();
			});
		};
		const started = await startSession(ws, {
			extras: [textTool("load_guide", () => readFileSync(skillPath, "utf-8")), textTool("ping", () => "pong"), discoveryGate],
			toolNames: ["read", "load_guide", "ping"],
		});
		try {
			started.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("load_guide", {})]), () => fauxAssistantMessage("loaded")]);
			await started.session.prompt("load guide");
			started.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("ping", {})]), () => fauxAssistantMessage("startup done")]);
			await started.session.reload();
			await started.session.waitForIdle();
			started.faux.setResponses([
				() => fauxAssistantMessage([fauxToolCall("read", { path: skillPath, offset: 9, limit: 2 })]),
				() => fauxAssistantMessage("done"),
			]);
			await started.session.prompt("read file lines 9 and 10");
			const results = readResults(started.session);
			expect(results).toHaveLength(1);
			expect(results[0]).toContain("Line 4 of the extension guide.");
			expect(results[0]).toContain("Line 5 of the extension guide.");
			expect(results[0]).not.toContain("Line 1 of the extension guide.");
			expect(results[0]).not.toContain("Line 12 of the extension guide.");
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("completes a first partial load whose tool finishes after discovery completed mid-run", async () => {
		const ws = workspace();
		const TAIL = "TAIL-MUST-BE-DELIVERED";
		const rules = Array.from({ length: 12 }, (_, index) => `Unique extension rule ${index + 1} for this guide.`).join("\n");
		const skillDir = join(ws.root, "ext-skills");
		writeFile(join(skillDir, "guide", "SKILL.md"), `---\nname: guide\ndescription: Extension guide\n---\n\n${rules}\n${TAIL}\n`);
		// A startup run's pathless tool is called while pi has no extension skills, and returns only after discovery completed.
		let toolPrepared!: () => void;
		let discoveryDone!: () => void;
		const prepared = new Promise<void>((resolve) => {
			toolPrepared = resolve;
		});
		const discovered = new Promise<void>((resolve) => {
			discoveryDone = resolve;
		});
		const partialLoader: ExtensionFactory = (pi) => {
			pi.registerTool({
				name: "load_guide",
				label: "load_guide",
				description: "Read part of the guide",
				// SAFETY: A plain JSON schema stands in for pi's TypeBox schema; the tool takes no input.
				parameters: noInput,
				execute: async () => {
					await discovered;
					// Six lines: this tool names no path, so a shorter run would not count as a load (skill-load-evidence.ts).
					return { content: [{ type: "text", text: rules.split("\n").slice(0, 6).join("\n") }], details: {} };
				},
			});
			pi.on("session_start", async () => {
				pi.sendMessage({ customType: "startup", content: "load the guide", display: false }, { triggerTurn: true });
				await prepared;
			});
			pi.on("tool_call", () => {
				toolPrepared();
			});
		};
		const started = await startSession(ws, {
			skillDirs: [skillDir],
			extras: [partialLoader],
			toolNames: ["load_guide"],
			beforeBind: (faux) => faux.setResponses([() => fauxAssistantMessage([fauxToolCall("load_guide", {})]), () => fauxAssistantMessage("done")]),
		});
		try {
			// bindExtensions returned: pi has applied the extension skill paths. Nothing synced the catalog since.
			discoveryDone();
			await started.session.waitForIdle();
			const results = started.session.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolName === "load_guide"
						? [JSON.stringify(entry.message.content)]
						: [],
				);
			expect(results).toHaveLength(1);
			expect(results[0]).toContain(TAIL);
			expect(results[0]).toContain("First load: complete body");
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("with the restore switch, does not inject an extension child skill again after reload when the first input references it", async () => {
		await withInjectedReferences(async () => {
			const ws = workspace();
			const skillDir = join(ws.root, "ext-skills");
			writeFile(join(skillDir, "child", "SKILL.md"), "---\nname: child\ndescription: Child\n---\n\nCHILD-UNIQUE-MARKER instructions.\n");
			writeFile(join(ws.cwd, ".pi", "skills", "parent", "SKILL.md"), "---\nname: parent\ndescription: Parent\n---\n\nPARENT-UNIQUE-MARKER. Use `/child`.\n");
			const started = await startSession(ws, { skillDirs: [skillDir] });
			try {
				expect(deliverViaApi(started, ["child"])).toEqual([{ name: "child", status: "delivered" }]);
				await started.session.reload();
				// No popup or API call between the reload and the first input.
				await promptAndCapture(started, "x use /skill:parent now");
				const rows = skillRows(started.session).join("\n");
				expect(copies(rows, "PARENT-UNIQUE-MARKER")).toBe(1);
				expect(copies(rows, "CHILD-UNIQUE-MARKER")).toBe(1);
				expect(started.errors).toEqual([]);
			} finally {
				started.dispose();
				ws.cleanup();
			}
		});
	});

	it("lists an extension child skill in the parent's index on the first input", async () => {
		const ws = workspace();
		const skillDir = join(ws.root, "ext-skills");
		const childPath = writeFile(join(skillDir, "child", "SKILL.md"), "---\nname: child\ndescription: Child\n---\n\nCHILD-UNIQUE-MARKER instructions.\n");
		writeFile(join(ws.cwd, ".pi", "skills", "parent", "SKILL.md"), "---\nname: parent\ndescription: Parent\n---\n\nPARENT-UNIQUE-MARKER. Use `/child`.\n");
		const started = await startSession(ws, { skillDirs: [skillDir] });
		try {
			await promptAndCapture(started, "x use /skill:parent now");
			const rows = skillRows(started.session).join("\n");
			expect(copies(rows, "PARENT-UNIQUE-MARKER")).toBe(1);
			expect(copies(rows, "<location>" + childPath + "</location>")).toBe(1);
			expect(copies(rows, "CHILD-UNIQUE-MARKER")).toBe(0);
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});

	it("reads the exclusion list from the settings file in pi's agent directory", async () => {
		const ws = workspace();
		writeFile(join(ws.agentDir, "pi-better-skills.json"), JSON.stringify({ references: { exclude: ["parent"] } }));
		writeFile(join(ws.cwd, ".pi", "skills", "child", "SKILL.md"), "---\nname: child\ndescription: Child\n---\n\nCHILD-UNIQUE-MARKER instructions.\n");
		writeFile(join(ws.cwd, ".pi", "skills", "parent", "SKILL.md"), "---\nname: parent\ndescription: Parent\n---\n\nPARENT-UNIQUE-MARKER. Use `/child`.\n");
		const started = await startSession(ws);
		try {
			await promptAndCapture(started, "x use /skill:parent now");
			const rows = skillRows(started.session).join("\n");
			expect(copies(rows, "PARENT-UNIQUE-MARKER")).toBe(1);
			expect(rows).not.toContain("<referenced_skills>");
			expect(rows).not.toContain("CHILD-UNIQUE-MARKER");
			expect(started.errors).toEqual([]);
		} finally {
			started.dispose();
			ws.cleanup();
		}
	});
});
