import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { loadSkillCommands } from "./support/skill-commands";

/**
 * README "Supported glob patterns": a glob with a slash matches the path
 * relative to the workspace. Driven through the registered tool_result
 * handler with real files, as a tool call that names them reaches it.
 */

type Handler = (event: unknown, ctx: unknown) => unknown;

const SKILLS: Record<string, string> = {
	".pi/skills/ts-sources/SKILL.md": [
		"---",
		"name: ts-sources",
		"description: TypeScript source conventions",
		'globs: ["src/**/*.ts"]',
		"---",
		"",
		"Marker-ts-sources-body-q7.",
		"",
	].join("\n"),
	".pi/skills/docs-guide/SKILL.md": [
		"---",
		"name: docs-guide",
		"description: Documentation conventions",
		'globs: ["docs/**"]',
		"---",
		"",
		"Marker-docs-guide-body-q7.",
		"",
	].join("\n"),
	"src/utils/parse.ts": "export {};\n",
	"docs/api/overview.md": "# Overview\n",
	"lib/src/other.ts": "export {};\n",
	"lib/docs/notes.md": "# Notes\n",
};

let root: string;
beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "pbs-glob-ws-")));
	mkdirSync(join(root, ".git"));
	for (const [relative, content] of Object.entries(SKILLS)) {
		mkdirSync(dirname(join(root, relative)), { recursive: true });
		writeFileSync(join(root, relative), content);
	}
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fresh extension instance and session for one tool result; returns the delivered text. */
async function deliver(input: Record<string, unknown>): Promise<string> {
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
	const extension = (await import("../src/index")).default as (pi: unknown) => void;
	extension(pi);
	for (const handler of handlers.get("session_start") ?? []) await handler({}, ctx);
	let content = [{ type: "text", text: "tool output" }];
	for (const handler of handlers.get("tool_result") ?? []) {
		const result = (await handler(
			{ type: "tool_result", toolCallId: "call-glob-ws", toolName: "mcp__fs__view", input, content, isError: false },
			ctx,
		)) as { content?: typeof content } | undefined;
		if (result?.content) content = result.content;
	}
	return content.map((block) => block.text).join("\n");
}

describe("glob patterns with a slash, through the tool_result handler", () => {
	it("injects a src/**/*.ts skill for src/utils/parse.ts in the workspace", async () => {
		expect(await deliver({ path: "src/utils/parse.ts" })).toContain("Marker-ts-sources-body-q7.");
	});

	it("injects a docs/** skill for docs/api/overview.md in the workspace", async () => {
		expect(await deliver({ path: join(root, "docs/api/overview.md") })).toContain("Marker-docs-guide-body-q7.");
	});

	it("does not inject src/**/*.ts or docs/** for files in a nested src/ or docs/ folder", async () => {
		const text = await deliver({ paths: ["lib/src/other.ts", "lib/docs/notes.md"] });
		expect(text).not.toContain("Marker-ts-sources-body-q7.");
		expect(text).not.toContain("Marker-docs-guide-body-q7.");
	});
});
