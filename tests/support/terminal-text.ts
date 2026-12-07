const ESC = "\u001b";
const BEL = "\u0007";
const PI_MARKER = "_pi:";
/** The rest of an SGR color code after its ESC: "[", digits and semicolons, "m". */
const SGR_AFTER_ESC = /\[[0-9;]*m/y;

/** Where the SGR code or pi APC marker (ESC _pi: … BEL) that starts at `esc` ends, or -1 when none starts there. */
function codeEnd(text: string, esc: number): number {
	if (text.startsWith(PI_MARKER, esc + 1)) {
		const bel = text.indexOf(BEL, esc + 1 + PI_MARKER.length);
		return bel === -1 ? -1 : bel + 1;
	}
	SGR_AFTER_ESC.lastIndex = esc + 1;
	return SGR_AFTER_ESC.test(text) ? SGR_AFTER_ESC.lastIndex : -1;
}

/** Rendered editor text without SGR color codes and pi's APC markers, as a user reads it. */
export function visibleTerminalText(text: string): string {
	let visible = "";
	let copied = 0;
	for (let esc = text.indexOf(ESC); esc !== -1; esc = text.indexOf(ESC, Math.max(esc + 1, copied))) {
		const end = codeEnd(text, esc);
		if (end === -1) continue;
		visible += text.slice(copied, esc);
		copied = end;
	}
	return visible + text.slice(copied);
}
