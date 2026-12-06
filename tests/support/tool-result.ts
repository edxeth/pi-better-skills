import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { loadSkillCommands } from "./skill-commands";

type Handler = (event: unknown, ctx: unknown) => unknown;
type TextBlock = { type: "text"; text: string };

/**
 * Run one tool result through a fresh extension instance and session for the
 * project at `root`, with the skills pi's real loader finds there, and
 * return the delivered text. Call it after the test has set
 * PI_CODING_AGENT_DIR and any switches it needs.
 */
export async function deliverOneToolResult(
	root: string,
	toolName: string,
	input: Record<string, unknown>,
	text = "tool output",
): Promise<string> {
	const handlers = new Map<string, Handler[]>();
	const ctx = { cwd: root, isProjectTrusted: () => true, hasUI: false, sessionManager: SessionManager.inMemory(root) };
	const commands = await loadSkillCommands(root);
	const pi = {
		events: createEventBus(),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerMessageRenderer: () => {},
		getCommands: () => commands,
		sendMessage: () => {},
	};
	const extension = (await import("../../src/index")).default as (pi: unknown) => void;
	extension(pi);
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	let content: TextBlock[] = [{ type: "text", text }];
	for (const handler of handlers.get("tool_result") ?? []) {
		const result = (await handler({ type: "tool_result", toolCallId: "call-one-result", toolName, input, content, isError: false }, ctx)) as
			| { content?: TextBlock[] }
			| undefined;
		if (result?.content) content = result.content;
	}
	return content.map((block) => block.text).join("\n");
}
