import type { ContextEvent, ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * Request-time layout of [skill] rows. A prompt that invokes several skills
 * (or one skill with references) is stored as one "skill" custom message per
 * skill, then the cleaned prompt, so the TUI shows each skill as its own row.
 * Models trust a skill body in the same message as the request more than one
 * in an earlier message: in live runs GPT-6 Astra read both SKILL.md files
 * again in 4 of 4 runs with separate rows, and in 0 of 4 with one message.
 * Each request therefore folds a run of skill rows into the prompt right
 * after it. The context hook works on a request copy, so the persisted
 * session and the TUI keep the rows.
 */

type Messages = ContextEvent["messages"];
type Message = Messages[number];
type TextBlock = { type: "text"; text: string };

function isSkillRow(message: Message): boolean {
	return message.role === "custom" && (message as { customType?: unknown }).customType === "skill";
}

function rowText(message: Message): string {
	const content = (message as { content: string | Array<{ type: string; text?: string }> }).content;
	if (typeof content === "string") return content;
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

function withSkillText(prompt: Message, skills: string): Message {
	const content = (prompt as { content: string | unknown[] }).content;
	if (typeof content === "string") return { ...prompt, content: skills + "\n\n" + content } as Message;
	return { ...prompt, content: [{ type: "text", text: skills } satisfies TextBlock, ...content] } as Message;
}

/**
 * Fold each run of skill rows into the user prompt that directly follows it.
 * Rows with no prompt after them (an API delivery while idle) stay as they
 * are. Returns undefined when nothing changed.
 */
export function mergeSkillRowsIntoPrompts(messages: Messages): Messages | undefined {
	const merged: Messages = [];
	let rows: Message[] = [];
	let changed = false;
	for (const message of messages) {
		if (isSkillRow(message)) {
			rows.push(message);
			continue;
		}
		if (rows.length > 0 && message.role === "user") {
			merged.push(withSkillText(message, rows.map(rowText).join("\n\n")));
			changed = true;
		} else {
			merged.push(...rows, message);
		}
		rows = [];
	}
	merged.push(...rows);
	return changed ? merged : undefined;
}

export function registerSkillRowMerge(pi: ExtensionAPI): void {
	pi.on("context", async (event) => {
		const merged = mergeSkillRowsIntoPrompts(event.messages);
		return merged ? { messages: merged } : undefined;
	});
}
