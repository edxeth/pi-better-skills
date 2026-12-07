import type { ExtensionContext, KeybindingsManager } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	type EditorComponent,
	type EditorTheme,
	type TUI,
	CURSOR_MARKER,
	fuzzyFilter,
} from "@earendil-works/pi-tui";

export type SkillAutocompleteSkill = {
	name: string;
};

const GHOST_STYLE = "\x1b[2;38;5;244m";
const RESET = "\x1b[0m";

/**
 * How pi-tui draws the end-of-line cursor cell. Current versions wrap the cell
 * in zero-width APC markers that the TUI later resolves to reverse video; older
 * versions emit the reverse-video escape directly. `cell` draws one character
 * as the cursor in the same format.
 */
const CURSOR_FORMATS: ReadonlyArray<{ block: string; cell: (char: string) => string }> = [
	{
		block: "\x1b_pi:fc\x07 \x1b_pi:/fc\x07",
		cell: (char) => `\x1b_pi:fc\x07${char}\x1b_pi:/fc\x07`,
	},
	{ block: "\x1b[7m \x1b[0m", cell: (char) => `\x1b[7m${char}\x1b[0m` },
];

type SlashToken = {
	prefix: string;
	query: string;
	start: number;
	end: number;
};

type SkillAutocompleteHit = {
	ghostText: string;
	slashIndex: number;
	replacement: string;
	ci: number;
};

function withoutSkillPrefix(query: string): string {
	return query.startsWith("skill:") ? query.slice("skill:".length) : query;
}

/** Whether the slash at `slashIndex` may open a skill token here. */
function slashOpensToken(line: string, slashIndex: number, allowLineStart: boolean): boolean {
	const beforeSlash = line.slice(0, slashIndex);
	if (beforeSlash.length > 0 && !/\s$/.test(beforeSlash)) return false;
	// A bare `/skill:` at the start of a line: on line 0 pi's built-in slash menu
	// owns it, so bail (defer). On later lines there is no built-in menu
	// (pi-tui gates it to cursorLine === 0), so allow completion there.
	return beforeSlash.trim() !== "" || (allowLineStart && slashIndex === 0);
}

function slashTokenAtCursor(line: string, col: number, allowLineStart = false): SlashToken | undefined {
	const slashIndex = line.lastIndexOf("/", col - 1);
	if (slashIndex === -1 || !slashOpensToken(line, slashIndex, allowLineStart)) return undefined;
	const token = line.slice(slashIndex).match(/^\/\S*/)?.[0];
	if (!token) return undefined;
	const end = slashIndex + token.length;
	if (col > end) return undefined;
	return {
		prefix: line.slice(slashIndex, col),
		query: withoutSkillPrefix(line.slice(slashIndex + 1, col)),
		start: slashIndex,
		end,
	};
}

/** The one skill whose name starts with `query` (lower case); undefined when none, several, or one equal to it. */
function uniquePrefixMatch(skills: SkillAutocompleteSkill[], query: string): SkillAutocompleteSkill | undefined {
	let best: SkillAutocompleteSkill | undefined;
	for (const skill of skills) {
		const name = skill.name.toLowerCase();
		if (!name.startsWith(query)) continue;
		if (name === query) return undefined; // already complete
		if (best) return undefined; // >1 prefix match -> ambiguous -> popup
		best = skill;
	}
	return best;
}

function computeSkillAutocompleteHit(lines: string[], ci: number, col: number, getSkills: () => SkillAutocompleteSkill[]): SkillAutocompleteHit | null {
	const line = lines[ci] ?? "";
	if (col !== line.length) return null;
	const hit = slashTokenAtCursor(line, col, ci !== 0);
	if (!hit || hit.query.length === 0 || hit.end !== line.length) return null;
	const best = uniquePrefixMatch(getSkills(), hit.query.toLowerCase());
	if (!best) return null;
	return {
		ghostText: best.name.slice(hit.query.length),
		slashIndex: hit.start,
		replacement: `/skill:${best.name} `,
		ci,
	};
}

function skillAutocompleteItem(skill: SkillAutocompleteSkill): AutocompleteItem {
	return {
		value: `skill:${skill.name}`,
		label: `skill:${skill.name}`,
	};
}

/** The ranking shared by the main editor and other extension editors. */
export function skillSuggestions(query: string, skills: SkillAutocompleteSkill[]): AutocompleteItem[] {
	return fuzzyFilter(skills, withoutSkillPrefix(query), (skill) => skill.name).map(skillAutocompleteItem);
}

function isSkillItem(item: AutocompleteItem): boolean {
	return typeof item.value === "string" && item.value.startsWith("skill:");
}

function restorePrivateEditorCursor(editor: CustomEditor, cursorLine: number, cursorCol: number): void {
	// ponytail: pi's Editor has no public setCursor(line, col) yet; poke the
	// private state field. Upgrade to the public setter when pi-tui adds one.
	const state = (editor as unknown as { state: { cursorLine: number; cursorCol: number } }).state;
	state.cursorLine = cursorLine;
	state.cursorCol = cursorCol;
	editor.invalidate();
}

class SkillGhostEditor extends CustomEditor {
	constructor(
		tui: TUI,
		theme: EditorTheme,
		keybindings: KeybindingsManager,
		private readonly getSkills: () => SkillAutocompleteSkill[],
	) {
		super(tui, theme, keybindings);

		// ponytail: pi-tui's Editor gates slash autocomplete to `cursorLine === 0`
		// (private `isSlashMenuAllowed`). That leaves later lines with no popup at all.
		// Override it so the skill popup (and the built-in slash menu) can trigger on any
		// line. The method is private in the type, so poke it through the same isolated
		// cast used for cursor state below. Upgrade to a public hook when pi-tui adds one.
		(this as unknown as { isSlashMenuAllowed: () => boolean }).isSlashMenuAllowed = () => true;
	}

	private currentHit(): SkillAutocompleteHit | null {
		if (!this.focused || this.isShowingAutocomplete()) return null;
		const { line, col } = this.getCursor();
		return computeSkillAutocompleteHit(this.getLines(), line, col, this.getSkills);
	}

	render(width: number): string[] {
		// pi 1.6.0: render output is read-only (built-ins may return a cached
		// array), so draw the ghost into a copy, never into super's lines.
		const result = [...super.render(width)];
		const hit = this.currentHit();
		if (!hit || hit.ghostText.length === 0) return result;

		// ponytail: splices ghost text into pi's end-of-line cursor block
		// (CURSOR_MARKER + highlighted space). Coupled to pi-tui's render format
		// (CURSOR_FORMATS); any mismatch fails safe (no ghost, editor stays correct).
		const cursorLineIdx = result.findIndex((line) => line.includes(CURSOR_MARKER));
		if (cursorLineIdx === -1) return result;
		const line = result[cursorLineIdx];
		const searchFrom = line.indexOf(CURSOR_MARKER) + CURSOR_MARKER.length;
		const format = CURSOR_FORMATS.find(({ block }) => line.indexOf(block, searchFrom) !== -1);
		if (!format) return result;
		const blockIdx = line.indexOf(format.block, searchFrom);
		const afterBlock = blockIdx + format.block.length;
		let trailing = 0;
		for (let i = line.length - 1; i >= afterBlock && line[i] === " "; i--) trailing++;
		// ghostText is an ASCII skill slug: 1 char = 1 column, no width utils needed.
		const shown = hit.ghostText.slice(0, 1 + trailing);
		if (!shown) return result;
		const first = shown[0];
		const rest = shown.slice(1);
		result[cursorLineIdx] = line.slice(0, blockIdx) + format.cell(first) + (rest ? `${GHOST_STYLE}${rest}${RESET}` : "") + " ".repeat(trailing - rest.length);
		return result;
	}

	private get kb(): KeybindingsManager {
		return (this as unknown as { keybindings: KeybindingsManager }).keybindings;
	}

	handleInput(data: string): void {
		if ((this.kb.matches(data, "tui.input.tab") || this.kb.matches(data, "tui.editor.cursorRight")) && !this.isShowingAutocomplete()) {
			const hit = this.currentHit();
			if (hit) {
				this.acceptHit(hit);
				return;
			}
		}
		super.handleInput(data);

		// pi-tui only auto-triggers slash completion when `/` starts the current
		// line, so a `/skill:` that follows other text on a line never opens the
		// popup. If there's a skill token at the cursor and no popup is up yet, ask
		// pi-tui to trigger; our provider will supply (or decline) skill items.
		if (!this.isShowingAutocomplete()) {
			const { line, col } = this.getCursor();
			if (slashTokenAtCursor(this.getLines()[line] ?? "", col, line !== 0)) {
				(this as unknown as { tryTriggerAutocomplete: () => void }).tryTriggerAutocomplete();
			}
		}
	}

	private acceptHit(hit: SkillAutocompleteHit): void {
		const lines = this.getLines();
		const line = lines[hit.ci] ?? "";
		const newLines = [...lines];
		newLines[hit.ci] = line.slice(0, hit.slashIndex) + hit.replacement;
		this.setText(newLines.join("\n"));
		restorePrivateEditorCursor(this, hit.ci, hit.slashIndex + hit.replacement.length);
	}
}

/**
 * `getSkills` reads the catalog cache; the ghost editor's render path uses it
 * alone. `refreshSkills` brings that cache up to date and runs only when the
 * popup request finds a skill slash token, so ordinary typing costs nothing.
 */
export function setupSkillAutocomplete(ctx: ExtensionContext, getSkills: () => SkillAutocompleteSkill[], refreshSkills: () => void): void {
	ctx.ui.addAutocompleteProvider((current): AutocompleteProvider => ({
		async getSuggestions(lines, cursorLine, cursorCol, options): Promise<AutocompleteSuggestions | null> {
			const currentLine = lines[cursorLine] ?? "";
			const hit = slashTokenAtCursor(currentLine, cursorCol, cursorLine !== 0);
			if (!hit) return current.getSuggestions(lines, cursorLine, cursorCol, options);
			refreshSkills();
			const items = skillSuggestions(hit.query, getSkills());
			if (items.length === 0) return current.getSuggestions(lines, cursorLine, cursorCol, options);
			return { items, prefix: hit.prefix };
		},
		applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
			// Only custom-insert our own skill items; delegate everything else
			// (built-in slash/file/path completions) to the wrapped provider.
			if (!isSkillItem(item)) return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
			const currentLine = lines[cursorLine] ?? "";
			const token = slashTokenAtCursor(currentLine, cursorCol, cursorLine !== 0);
			const start = token?.start ?? cursorCol - prefix.length;
			const end = token?.end ?? cursorCol;
			const insertion = `/${item.value} `;
			const newLines = [...lines];
			newLines[cursorLine] = currentLine.slice(0, start) + insertion + currentLine.slice(end);
			return { lines: newLines, cursorLine, cursorCol: start + insertion.length };
		},
		shouldTriggerFileCompletion(lines, cursorLine, cursorCol) {
			return current.shouldTriggerFileCompletion?.(lines, cursorLine, cursorCol) ?? true;
		},
	}));

	if (ctx.ui.getEditorComponent?.()) {
		// Another extension already replaced the editor (vim/modal/accessibility).
		// Don't clobber it; the popup provider above still covers mid-text completion.
		return;
	}
	ctx.ui.setEditorComponent(
		(tui: TUI, theme: EditorTheme, keybindings: KeybindingsManager): EditorComponent => new SkillGhostEditor(tui, theme, keybindings, getSkills),
	);
}
