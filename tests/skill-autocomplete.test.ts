import { describe, it, expect } from "bun:test";
import { CustomEditor, type KeybindingsManager } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER,
	KeybindingsManager as TuiKeybindings,
	TUI_KEYBINDINGS,
	type AutocompleteProvider,
	type EditorTheme,
	type TUI,
} from "@earendil-works/pi-tui";
import { setupSkillAutocomplete, type SkillAutocompleteSkill } from "../src/skill-autocomplete";
import { visibleTerminalText } from "./support/terminal-text";

/**
 * `setupSkillAutocomplete` installs two things on `ctx.ui`:
 *   - an autocomplete provider factory (popup path), and
 *   - a custom editor factory (inline ghost path).
 *
 * These tests drive that registration through a fake `ctx.ui` and a wrapped
 * "current" provider so observable behavior is locked without a real terminal.
 * The ghost editor is the extension's real editor class on pi-tui's real Editor;
 * the cursor-cell formats of older pi-tui releases are produced by rewriting the
 * host editor's own render output (see `withHostRender`).
 */

type FakeCtxOptions = { hasExistingEditor?: boolean };

function createFakeCtx(options: FakeCtxOptions = {}) {
	let providerFactory: ((current: AutocompleteProvider) => AutocompleteProvider) | undefined;
	let editorFactory: unknown;
	const ctx = {
		ui: {
			addAutocompleteProvider(factory: (current: AutocompleteProvider) => AutocompleteProvider): void {
				providerFactory = factory;
			},
			getEditorComponent(): unknown {
				return options.hasExistingEditor ? () => "existing-editor" : undefined;
			},
			setEditorComponent(factory: unknown): void {
				editorFactory = factory;
			},
		},
	} as any;

	return {
		ctx,
		getProviderFactory: () => providerFactory,
		getEditorFactory: () => editorFactory,
	};
}

// Wrapped "current" provider returns sentinels so delegation is observable.
const DELEGATED_SUGGESTIONS = { items: [{ value: "builtin", label: "builtin" }], prefix: "current" };
const DELEGATED_APPLY = { lines: ["DELEGATED"], cursorLine: 0, cursorCol: 9 };

function createWrappedCurrent(): AutocompleteProvider {
	return {
		async getSuggestions() {
			return DELEGATED_SUGGESTIONS;
		},
		applyCompletion() {
			return DELEGATED_APPLY;
		},
		shouldTriggerFileCompletion() {
			return false;
		},
	};
}

function buildProvider(getSkills: () => SkillAutocompleteSkill[], refreshSkills: () => void = () => {}): AutocompleteProvider {
	const env = createFakeCtx();
	setupSkillAutocomplete(env.ctx, getSkills, refreshSkills);
	const factory = env.getProviderFactory();
	if (!factory) throw new Error("autocomplete provider was not registered");
	return factory(createWrappedCurrent());
}

async function suggest(provider: AutocompleteProvider, line: string, col: number = line.length, cursorLine = 0) {
	// Build a lines array where index `cursorLine` is the active line.
	const lines = cursorLine === 0 ? [line] : [...Array(cursorLine).fill(""), line];
	return provider.getSuggestions(lines, cursorLine, col, { signal: new AbortController().signal });
}

const skills = (names: string[]): SkillAutocompleteSkill[] => names.map((name) => ({ name }));

describe("setupSkillAutocomplete registration", () => {
	it("registers an autocomplete provider and a ghost editor when no editor is installed", () => {
		const env = createFakeCtx();
		setupSkillAutocomplete(
			env.ctx,
			() => [],
			() => {},
		);

		expect(env.getProviderFactory()).toBeDefined();
		expect(env.getEditorFactory()).toBeDefined();
	});

	it("does not clobber an existing custom editor but still registers the popup provider", () => {
		const env = createFakeCtx({ hasExistingEditor: true });
		setupSkillAutocomplete(
			env.ctx,
			() => [],
			() => {},
		);

		expect(env.getProviderFactory()).toBeDefined();
		expect(env.getEditorFactory()).toBeUndefined();
	});
});

describe("skill autocomplete suggestions", () => {
	it("returns the single matching skill for a unique mid-text prefix", async () => {
		const provider = buildProvider(() => skills(["smoke-unique", "smoke-alpha"]));
		const result = await suggest(provider, "run /smoke-u");

		expect(result).not.toBeNull();
		expect(result!.items.map((item) => item.value)).toEqual(["skill:smoke-unique"]);
		expect(result!.prefix).toBe("/smoke-u");
	});

	it("surfaces every prefix match for an ambiguous token (popup path)", async () => {
		const provider = buildProvider(() => skills(["smoke-alpha", "smoke-alpine", "smoke-unique"]));
		const result = await suggest(provider, "run /smoke-a");

		expect(result).not.toBeNull();
		expect(result!.items.map((item) => item.value).sort()).toEqual(["skill:smoke-alpha", "skill:smoke-alpine"]);
	});

	it("strips a typed /skill: prefix before matching", async () => {
		const provider = buildProvider(() => skills(["smoke-unique", "smoke-alpha"]));
		const result = await suggest(provider, "run /skill:smoke-u");

		expect(result).not.toBeNull();
		expect(result!.items.map((item) => item.value)).toEqual(["skill:smoke-unique"]);
		expect(result!.prefix).toBe("/skill:smoke-u");
	});

	it("delegates to the wrapped provider when the slash starts the message", async () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		const result = await suggest(provider, "/smoke-u");

		expect(result).toEqual(DELEGATED_SUGGESTIONS);
	});

	it("suggests a skill for a bare /skill: at the start of a NON-first line (no built-in menu there)", async () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		// cursorLine 1 (a later line); the line itself starts with the slash
		const result = await suggest(provider, "/smoke-u", "/smoke-u".length, 1);

		expect(result).not.toEqual(DELEGATED_SUGGESTIONS);
		expect(result?.items.map((item) => item.value)).toEqual(["skill:smoke-unique"]);
		expect(result?.prefix).toBe("/smoke-u");
	});

	it("delegates when the slash is inside a URL", async () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		const result = await suggest(provider, "see http://smoke-u");

		expect(result).toEqual(DELEGATED_SUGGESTIONS);
	});

	it("delegates when no skill matches the token", async () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		const result = await suggest(provider, "run /zzzz");

		expect(result).toEqual(DELEGATED_SUGGESTIONS);
	});

	it("delegates when the cursor is past the end of the token", async () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		const result = await suggest(provider, "run /smoke-u tail");

		expect(result).toEqual(DELEGATED_SUGGESTIONS);
	});
});

describe("skill autocomplete cache refresh", () => {
	it("refreshes the skill list before matching a skill slash token", async () => {
		// The catalog learns of a skill only when asked (extension skills appear after session_start).
		let known = skills(["smoke-unique"]);
		const provider = buildProvider(
			() => known,
			() => {
				known = skills(["smoke-unique", "smoke-late"]);
			},
		);
		const result = await suggest(provider, "run /smoke-l");

		expect(result?.items.map((item) => item.value)).toEqual(["skill:smoke-late"]);
	});

	it("refreshes only when a skill slash token is at the cursor", async () => {
		let refreshes = 0;
		const provider = buildProvider(
			() => skills(["smoke-unique"]),
			() => {
				refreshes++;
			},
		);
		await suggest(provider, "plain words, no slash");
		await suggest(provider, "see http://smoke-u");
		await suggest(provider, "/smoke-u"); // the built-in slash menu owns a leading slash
		await suggest(provider, "run @src/fi");
		expect(refreshes).toBe(0);

		await suggest(provider, "run /smoke-u");
		expect(refreshes).toBe(1);
		await suggest(provider, "run /skill:smoke-u");
		expect(refreshes).toBe(2);
	});
});

describe("skill autocomplete file-completion trigger", () => {
	it("asks the wrapped provider whether to trigger file completion", () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));

		expect(provider.shouldTriggerFileCompletion?.(["run /smoke-u"], 0, "run /smoke-u".length)).toBe(false);
	});

	it("triggers file completion when the wrapped provider has no opinion", () => {
		const env = createFakeCtx();
		setupSkillAutocomplete(
			env.ctx,
			() => [],
			() => {},
		);
		const provider = env.getProviderFactory()!({
			getSuggestions: async () => null,
			applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		});

		expect(provider.shouldTriggerFileCompletion?.(["x"], 0, 1)).toBe(true);
	});
});

describe("skill autocomplete applyCompletion", () => {
	it("inserts /skill:<name> with a trailing space and moves the cursor after it", () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		const line = "run /smoke-u";
		const result = provider.applyCompletion([line], 0, line.length, { value: "skill:smoke-unique", label: "skill:smoke-unique" }, "/smoke-u");

		expect(result.lines).toEqual(["run /skill:smoke-unique "]);
		expect(result.cursorLine).toBe(0);
		expect(result.cursorCol).toBe("run /skill:smoke-unique ".length);
	});

	it("normalizes a typed /skill: prefix on insertion", () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		const line = "run /skill:smoke-u";
		const result = provider.applyCompletion([line], 0, line.length, { value: "skill:smoke-unique", label: "skill:smoke-unique" }, "/skill:smoke-u");

		expect(result.lines).toEqual(["run /skill:smoke-unique "]);
		expect(result.cursorCol).toBe("run /skill:smoke-unique ".length);
	});

	it("delegates non-skill items to the wrapped provider", () => {
		const provider = buildProvider(() => skills(["smoke-unique"]));
		const result = provider.applyCompletion(["run /smoke-u"], 0, "run /smoke-u".length, { value: "builtin", label: "builtin" }, "/smoke-u");

		expect(result).toEqual(DELEGATED_APPLY);
	});
});

describe("skill autocomplete applyCompletion token bounds", () => {
	const item = { value: "skill:smoke-unique", label: "skill:smoke-unique" };
	const apply = (lines: string[], cursorLine: number, cursorCol: number, prefix: string) =>
		buildProvider(() => skills(["smoke-unique"])).applyCompletion(lines, cursorLine, cursorCol, item, prefix);

	it("replaces the whole slash token when the cursor sits inside a mid-line token", () => {
		const result = apply(["run /smoke-urest"], 0, "run /smoke-u".length, "/smoke-u");

		expect(result.lines).toEqual(["run /skill:smoke-unique "]);
		expect(result.cursorCol).toBe("run /skill:smoke-unique ".length);
	});

	it("completes a bare slash at the start of the first line only up to the cursor, as pi's built-in menu does", () => {
		// On line 0 pi's built-in slash menu owns a leading slash (slashTokenAtCursor), so the
		// completion replaces just the typed prefix and keeps the text after the cursor.
		const result = apply(["/smoke-urest"], 0, "/smoke-u".length, "/smoke-u");

		expect(result.lines).toEqual(["/skill:smoke-unique rest"]);
		expect(result.cursorLine).toBe(0);
		expect(result.cursorCol).toBe("/skill:smoke-unique ".length);
	});

	it("completes a bare slash at the start of a later line like any mid-line token", () => {
		// No built-in menu exists on later lines, so the extension owns the whole token there.
		const result = apply(["first line", "/smoke-urest"], 1, "/smoke-u".length, "/smoke-u");

		expect(result.lines).toEqual(["first line", "/skill:smoke-unique "]);
		expect(result.cursorLine).toBe(1);
		expect(result.cursorCol).toBe("/skill:smoke-unique ".length);
	});

	it("completes a bare slash at the end of a first line that holds no other text", () => {
		const result = apply(["/smoke-u"], 0, "/smoke-u".length, "/smoke-u");

		expect(result.lines).toEqual(["/skill:smoke-unique "]);
		expect(result.cursorCol).toBe("/skill:smoke-unique ".length);
	});
});

describe("skill ghost editor render", () => {
	const APC_BLOCK = "\x1b_pi:fc\x07 \x1b_pi:/fc\x07";
	const LEGACY_BLOCK = "\x1b[7m \x1b[0m";

	/** The extension's real editor, typed into "use /smoke-u" with one matching skill (ghost "nique"). */
	function typedEditor(text = "use /smoke-u"): CustomEditor {
		const env = createFakeCtx();
		setupSkillAutocomplete(
			env.ctx,
			() => skills(["smoke-unique"]),
			() => {},
		);
		// SAFETY: The editor only asks its TUI to schedule a render and for the terminal size.
		const tui = { requestRender: () => {}, terminal: { rows: 24, columns: 80 } } as unknown as TUI;
		const identity = (value: string) => value;
		const theme: EditorTheme = {
			borderColor: identity,
			selectList: { selectedPrefix: identity, selectedText: identity, description: identity, scrollInfo: identity, noMatch: identity },
		};
		// SAFETY: The editor class only calls the keybinding manager's `matches`, which pi-tui's own manager implements.
		const keybindings = new TuiKeybindings(TUI_KEYBINDINGS) as KeybindingsManager;
		const factory = env.getEditorFactory() as (tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager) => CustomEditor;
		const editor = factory(tui, theme, keybindings);
		editor.focused = true;
		for (const char of text) editor.handleInput(char);
		return editor;
	}

	/** Runs `body` while the host editor's own render output is rewritten, as another pi-tui release would draw it. */
	function withHostRender<T>(rewrite: (lines: string[]) => string[], body: () => T): T {
		const proto = CustomEditor.prototype as unknown as { render: (width: number) => string[] };
		const hadOwn = Object.hasOwn(proto, "render");
		const inherited = proto.render;
		proto.render = function (this: unknown, width: number) {
			return rewrite(inherited.call(this, width));
		};
		try {
			return body();
		} finally {
			if (hadOwn) proto.render = inherited;
			else delete (proto as { render?: unknown }).render;
		}
	}

	const cursorLine = (lines: string[]) => lines.find((line) => line.includes(CURSOR_MARKER)) ?? "";

	it("draws the ghost completion after the typed text with this pi-tui's cursor cell", () => {
		const editor = typedEditor();
		const line = cursorLine(editor.render(80));

		expect(visibleTerminalText(line)).toContain("use /smoke-unique");
		// The first ghost character takes over the cursor cell in the format the host drew.
		expect(line).toContain("\x1b_pi:fc\x07n\x1b_pi:/fc\x07");
		expect(line).not.toContain("\x1b[7m");
	});

	it("draws the ghost completion with the reverse-video cursor cell of older pi-tui releases", () => {
		const editor = typedEditor();
		const lines = withHostRender(
			(host) => host.map((line) => line.replace(APC_BLOCK, LEGACY_BLOCK)),
			() => editor.render(80),
		);
		const line = cursorLine(lines);

		// The host drew the legacy cell, so the editor must find it and answer in the same format.
		expect(line).toContain("\x1b[7mn\x1b[0m");
		expect(visibleTerminalText(line)).toContain("use /smoke-unique");
		expect(line).not.toContain("_pi:fc");
	});

	it("leaves the host output untouched when it draws a cursor cell in a format it does not know", () => {
		const editor = typedEditor();
		const unknown = "\x1b[4m \x1b[0m";
		const rewrite = (host: string[]) => host.map((line) => line.replace(APC_BLOCK, unknown));
		const host = withHostRender(rewrite, () => CustomEditor.prototype.render.call(editor, 80));
		const rendered = withHostRender(rewrite, () => editor.render(80));

		expect(cursorLine(host)).toContain(unknown);
		expect(rendered).toEqual(host);
		expect(visibleTerminalText(cursorLine(rendered))).not.toContain("use /smoke-unique");
	});

	// pi 1.6.0: render output is read-only; built-in components return the same cached array while unchanged.
	it("draws the ghost without modifying the host's cached render output", () => {
		const editor = typedEditor();
		let cached: string[] | undefined;
		let snapshot: string[] = [];
		const cache = (host: string[]) => {
			if (!cached) {
				cached = host;
				snapshot = [...host];
			}
			return cached;
		};
		const first = withHostRender(cache, () => editor.render(80));
		const second = withHostRender(cache, () => editor.render(80));

		expect(visibleTerminalText(cursorLine(first))).toContain("use /smoke-unique");
		expect(cached).toEqual(snapshot);
		expect(second).toEqual(first);
	});

	it("draws no ghost when the host line has a cursor marker but no cursor cell after it", () => {
		const editor = typedEditor();
		const bare = (host: string[]) => host.map((line) => line.replace(APC_BLOCK, ""));
		const rendered = withHostRender(bare, () => editor.render(80));
		const host = withHostRender(bare, () => CustomEditor.prototype.render.call(editor, 80));

		expect(cursorLine(rendered)).not.toBe("");
		expect(rendered).toEqual(host);
	});
});
