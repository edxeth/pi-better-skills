import { describe, it, expect, afterEach, afterAll, beforeAll } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createEventBus, SessionManager, createBashTool, createReadTool, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSkillCatalog, skillDocument } from "../src/skill-catalog";
import { createSkillFirstRead } from "../src/skill-first-read";
import { loadSkillCommands } from "./support/skill-commands";
import { withInjectedReferences } from "./support/env";

/**
 * First-load completeness: the first time a SKILL.md is loaded in a session
 * (compaction starts a new one), the agent receives the whole file even if it
 * asked for a line range or the file exceeds pi's read cap. Every later read
 * keeps pi's native offset/limit behavior. PI_BETTER_SKILLS_PARTIAL_SKILL_READS=1
 * restores native behavior everywhere.
 *
 * Tool results come from pi's real read and bash tools, and persisted
 * messages go through a real in-memory SessionManager.
 */

const OPT_OUT_ENV = "PI_BETTER_SKILLS_PARTIAL_SKILL_READS";
const END_MARKER = "FINAL RULE: every checklist ends with ZORBLAX-OMEGA.";
const PI_READ_LINE_CAP = 2000;

type Block = { type: string; text?: string };
type Handler = (event: any, ctx: any) => unknown | Promise<unknown>;

function longSkill(name: string, bodyLines: number): string {
	const lines = [`---`, `name: ${name}`, `description: Long ${name} guide for first-read tests`, `---`, ``, `# ${name}`, ``];
	for (let i = 1; i <= bodyLines; i++) lines.push(`Step ${i}: follow rule number ${i} of the ${name} guide.`);
	lines.push("", END_MARKER, "");
	return lines.join("\n");
}

function textOf(content: Block[]): string {
	return content
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

function countOf(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

let nextId = 0;

async function setup(files: Record<string, string>, options: { sessionManager?: SessionManager; root?: string } = {}) {
	const root = options.root ?? realpathSync(mkdtempSync(join(tmpdir(), "pi-better-skills-first-read-")));
	for (const [relative, content] of Object.entries(files)) {
		const full = join(root, relative);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf-8");
	}
	const agentDir = mkdtempSync(join(tmpdir(), "pi-better-skills-agentdir-"));
	const homeDir = mkdtempSync(join(tmpdir(), "pi-better-skills-home-"));
	const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = homeDir;
	cleanups.push(() => {
		if (previous.agentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous.agentDir;
		if (previous.home === undefined) delete process.env.HOME;
		else process.env.HOME = previous.home;
		rmSync(agentDir, { recursive: true, force: true });
		rmSync(homeDir, { recursive: true, force: true });
		if (!options.root) rmSync(root, { recursive: true, force: true });
	});

	const sessionManager = options.sessionManager ?? SessionManager.inMemory(root);
	const handlers = new Map<string, Handler[]>();
	const ctx = {
		cwd: root,
		isProjectTrusted: () => true,
		hasUI: false,
		sessionManager,
		model: { provider: "zai", id: "glm-5.3-flash" },
		modelRegistry: { find: () => undefined, hasConfiguredAuth: () => true },
		getContextUsage: () => ({ tokens: 100 }),
		getSystemPrompt: () => "",
	};
	const thinkingCalls: string[] = [];
	const commands = await loadSkillCommands(root);
	const pi = {
		events: createEventBus(),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerMessageRenderer: () => {},
		// Idle pi appends a sent message to the session at once ([skill] rows of multi-skill prompts).
		sendMessage: (message: { customType: string; content: string; display: boolean; details?: unknown }) => {
			sessionManager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
		},
		setModel: async () => true,
		getThinkingLevel: () => "off",
		setThinkingLevel: (level: string) => thinkingCalls.push(level),
		getCommands: () => commands,
	};
	const extension = (await import("../src/index")).default;
	(extension as (pi: unknown) => void)(pi);

	async function emit(event: string, payload: any): Promise<any> {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = await handler(payload, ctx);
		return result;
	}

	const tools = { read: createReadTool(root), bash: createBashTool(root) };

	/** Foreign tools (an MCP wrapper, a notebook cell) run `command` through the real bash tool under their own name and input. */
	type RunOptions = { failWith?: string; command?: string };
	type Call = {
		id: string;
		toolName: string;
		original: Record<string, unknown>;
		args: Record<string, unknown>;
		blocked: boolean;
		reason?: string;
		command?: string;
	};

	/** Pi runs every tool_call hook of a batch (sequentially) before any tool executes. */
	async function prepare(toolName: string, input: Record<string, unknown>, command?: string): Promise<Call> {
		const id = `call-${++nextId}`;
		const args = { ...input };
		const decision = (await emit("tool_call", { type: "tool_call", toolName, toolCallId: id, input: args })) as
			| { block?: boolean; reason?: string }
			| undefined;
		return { id, toolName, original: input, args, blocked: Boolean(decision?.block), reason: decision?.reason, command };
	}

	/** The tool's own result: an error for a blocked or failing call, else the real tool's output. */
	async function execute(call: Call, options: RunOptions): Promise<{ content: Block[]; details: any; isError: boolean }> {
		if (call.blocked || options.failWith) {
			return { content: [{ type: "text", text: options.failWith ?? call.reason ?? "blocked" }], details: undefined, isError: true };
		}
		const result =
			call.toolName === "read" || call.toolName === "bash"
				? await (tools[call.toolName] as any).execute(call.id, call.args)
				: await tools.bash.execute(call.id, { command: call.command! });
		return { content: result.content, details: result.details, isError: false };
	}

	/** Execute with the real tool, run the tool_result chain, and return the final model-facing content. */
	async function finish(call: Call, options: RunOptions = {}): Promise<{ content: Block[]; details: any; isError: boolean }> {
		const executed = await execute(call, options);
		let { details } = executed;
		const { isError } = executed;
		let current = executed.content;
		for (const handler of handlers.get("tool_result") ?? []) {
			const replaced = (await handler(
				{ type: "tool_result", toolName: call.toolName, toolCallId: call.id, input: call.args, content: current, details, isError },
				ctx,
			)) as { content?: Block[]; details?: unknown } | undefined;
			if (replaced?.content) current = replaced.content;
			// Pi applies any replacement details that are not undefined.
			if (replaced?.details !== undefined) details = replaced.details;
		}
		return { content: current, details, isError };
	}

	/** Persist one assistant message with the batch's calls, then each result, then end the turn. */
	async function persist(results: Array<{ call: Call; content: Block[]; isError: boolean }>) {
		sessionManager.appendMessage({
			role: "assistant",
			content: results.map(({ call }) => ({ type: "toolCall", id: call.id, name: call.toolName, arguments: call.original })),
			timestamp: Date.now(),
		} as never);
		for (const { call, content, isError } of results) {
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.toolName,
				content,
				isError,
				timestamp: Date.now(),
			} as never);
		}
		await emit("turn_end", {});
	}

	/** One complete single-call turn. */
	async function run(toolName: string, input: Record<string, unknown>, options: RunOptions = {}) {
		const call = await prepare(toolName, input, options.command);
		const result = await finish(call, options);
		await persist([{ call, ...result }]);
		return { args: call.args, text: textOf(result.content), content: result.content, details: result.details, isError: result.isError };
	}

	await emit("session_start", {});
	/** What the tool itself returns, with no extension involved. */
	async function native(toolName: "read" | "bash", input: Record<string, unknown>): Promise<string> {
		return textOf((await (tools[toolName] as any).execute(`native-${++nextId}`, input)).content);
	}

	/** What pi does with a typed prompt: input handlers run, then the resulting text is stored as the user message. */
	async function prompt(text: string): Promise<string> {
		const outcome = (await emit("input", { type: "input", text, source: "interactive" })) as { action?: string; text?: string } | undefined;
		const sent = outcome?.action === "transform" && typeof outcome.text === "string" ? outcome.text : text;
		sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: sent }], timestamp: Date.now() } as never);
		return sent;
	}

	type NestedCall = { args: Record<string, unknown>; blocked?: string; content: Block[]; structuredContent: unknown; handlerResult: unknown };
	/**
	 * A codemode script: pi runs each call the script makes through the tool_call and tool_result hooks
	 * with `parentToolCallId` set and stores none of them in the transcript; the script's printed output
	 * becomes the result of the codemode call itself, which is persisted like any tool result.
	 */
	async function codemode(code: string, script: (call: (toolName: "read" | "bash", input: Record<string, unknown>) => Promise<NestedCall>) => Promise<string>) {
		const parentId = `cm-${++nextId}`;
		const input = { code };
		await emit("tool_call", { type: "tool_call", toolName: "codemode", toolCallId: parentId, input });
		const call = async (toolName: "read" | "bash", nestedInput: Record<string, unknown>): Promise<NestedCall> => {
			const id = `${parentId}/${++nextId}`;
			const args = { ...nestedInput };
			const decision = (await emit("tool_call", { type: "tool_call", toolName, toolCallId: id, parentToolCallId: parentId, input: args })) as
				| { block?: boolean; reason?: string }
				| undefined;
			if (decision?.block) return { args, blocked: decision.reason ?? "blocked", content: [], structuredContent: undefined, handlerResult: undefined };
			const result = await (tools[toolName] as any).execute(id, args);
			const handlerResult = await emit("tool_result", {
				type: "tool_result",
				toolName,
				toolCallId: id,
				parentToolCallId: parentId,
				input: args,
				content: result.content,
				details: result.details,
				structuredContent: result.structuredContent,
				isError: false,
			});
			return { args, content: result.content, structuredContent: result.structuredContent, handlerResult };
		};
		// The script's printed output, replayed through the real bash tool as the codemode result.
		const outputFile = join(root, ".codemode-output", `${parentId}.txt`);
		mkdirSync(dirname(outputFile), { recursive: true });
		writeFileSync(outputFile, await script(call));
		const parent = await finish({ id: parentId, toolName: "codemode", original: input, args: input, blocked: false, command: `cat ${outputFile}` });
		await persist([{ call: { id: parentId, toolName: "codemode", original: input, args: input, blocked: false }, ...parent }]);
		return { text: textOf(parent.content), content: parent.content };
	}

	return { root, sessionManager, emit, prepare, finish, persist, run, native, prompt, codemode, thinkingCalls };
}

const SKILL_REL = ".pi/skills/long-guide/SKILL.md";

describe("first SKILL.md read in a session", () => {
	it("drops a requested line range and returns the whole file", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const first = await project.run("read", { path, offset: 1, limit: 200 });

		expect(first.args).toEqual({ path });
		expect(first.text).toContain("Step 1: follow rule number 1");
		expect(first.text).toContain(END_MARKER);
		expect(first.text).not.toContain("Use offset=");
		expect(first.text).toContain("<skill_context>");
	});

	it("returns files past pi's 2000-line read cap in one result", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 2500) });
		const path = join(project.root, SKILL_REL);
		expect(readFileSync(path, "utf-8").split("\n").length).toBeGreaterThan(PI_READ_LINE_CAP);

		const first = await project.run("read", { path });

		expect(first.text).toContain("Step 2500: follow rule number 2500");
		expect(first.text).toContain(END_MARKER);
		expect(first.text).not.toContain("Use offset=");
		// pi's read renderer warns from details.truncation; the result is no longer truncated.
		expect(first.details?.truncation?.truncated).toBeFalsy();
	});

	it("keeps pi's truncation record on a later capped read", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 2500) });
		const path = join(project.root, SKILL_REL);
		await project.run("read", { path });

		const later = await project.run("read", { path });

		expect(later.text).toContain("Use offset=");
		expect(later.details?.truncation?.truncated).toBe(true);
	});

	it("also completes a first read given as a workspace-relative path", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

		const first = await project.run("read", { path: SKILL_REL, offset: 5, limit: 10 });

		expect(first.args.offset).toBeUndefined();
		expect(first.args.limit).toBeUndefined();
		expect(first.text).toContain(END_MARKER);
	});

	it("leaves every later read of the same SKILL.md native", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		await project.run("read", { path, offset: 1, limit: 200 });

		const second = await project.run("read", { path, offset: 201, limit: 20 });

		expect(second.args).toEqual({ path, offset: 201, limit: 20 });
		expect(second.text).toContain("Step 195: follow rule number 195");
		expect(second.text).not.toContain(END_MARKER);
		expect(second.text).toContain("Use offset=221 to continue.");
	});

	it("completes only the first of parallel reads of one SKILL.md in one batch", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const a = await project.prepare("read", { path, offset: 1, limit: 100 });
		const b = await project.prepare("read", { path, offset: 101, limit: 100 });
		const results = [
			{ call: a, ...(await project.finish(a)) },
			{ call: b, ...(await project.finish(b)) },
		];
		await project.persist(results);

		expect(a.args).toEqual({ path });
		expect(textOf(results[0]!.content)).toContain(END_MARKER);
		expect(b.args).toEqual({ path, offset: 101, limit: 100 });
		expect(textOf(results[1]!.content)).not.toContain(END_MARKER);
	});

	it("tracks each SKILL.md separately", async () => {
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 400),
			".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 400),
		});
		await project.run("read", { path: join(project.root, SKILL_REL), offset: 1, limit: 50 });

		const other = await project.run("read", { path: join(project.root, ".pi/skills/other-guide/SKILL.md"), offset: 1, limit: 50 });

		expect(other.args.limit).toBeUndefined();
		expect(other.text).toContain(END_MARKER);
	});

	it("does not touch ranged reads of files other than SKILL.md", async () => {
		const project = await setup({ "notes/long.md": longSkill("notes", 400) });
		const path = join(project.root, "notes/long.md");

		const read = await project.run("read", { path, offset: 1, limit: 20 });

		expect(read.args).toEqual({ path, offset: 1, limit: 20 });
		expect(read.text).not.toContain(END_MARKER);
	});

	it("does not count a failed first read", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		await project.run("read", { path, offset: 1, limit: 20 }, { failWith: "EACCES" });

		const retry = await project.run("read", { path, offset: 1, limit: 20 });

		expect(retry.args).toEqual({ path });
		expect(retry.text).toContain(END_MARKER);
	});

	it("leaves the result native when the skill file is gone by the time the result arrives", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const call = await project.prepare("read", { path, offset: 1, limit: 20 });
		rmSync(path);

		const replaced = (await project.emit("tool_result", {
			type: "tool_result",
			toolName: "read",
			toolCallId: call.id,
			input: call.args,
			content: [{ type: "text", text: "native result" }],
			isError: false,
		})) as { content?: Block[] } | undefined;

		// No file, no skill-owned text to decorate: the result stays as the tool returned it, with no body and no range-free copy.
		expect(replaced?.content).toBeUndefined();
	});

	it("does not count a first read that never produced a result", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		// Another extension blocked the call after our hook ran: pi emits no tool_result.
		await project.prepare("read", { path, offset: 1, limit: 20 });
		await project.emit("turn_end", {});

		const retry = await project.run("read", { path, offset: 1, limit: 20 });

		expect(retry.args).toEqual({ path });
		expect(retry.text).toContain(END_MARKER);
	});
});

describe("later loads are exactly native", () => {
	// Dynamic shell placeholders only run for trusted skill roots.
	function trustProjectShell() {
		const previous = process.env.PI_TRUST_PROJECT_SKILL_SHELL;
		process.env.PI_TRUST_PROJECT_SKILL_SHELL = "1";
		cleanups.push(() => {
			if (previous === undefined) delete process.env.PI_TRUST_PROJECT_SKILL_SHELL;
			else process.env.PI_TRUST_PROJECT_SKILL_SHELL = previous;
		});
	}
	const DYNAMIC_LINE = "Build id: !`echo DYN-$((40+2))`";
	const withDynamic = (skill: string) => skill.replace("# long-guide", `# long-guide\n\n${DYNAMIC_LINE}`);

	it("decorates and runs the first load, then returns later reads unchanged", async () => {
		trustProjectShell();
		const project = await setup({ [SKILL_REL]: withDynamic(longSkill("long-guide", 400)) });
		const path = join(project.root, SKILL_REL);

		const first = await project.run("read", { path, offset: 1, limit: 50 });
		expect(first.text).toContain("<skill_context>");
		expect(first.text).toContain("Build id: DYN-42");

		const later = await project.run("read", { path });
		expect(later.text).toBe(await project.native("read", { path }));
		expect(later.text).not.toContain("<skill_context>");
		expect(later.text).toContain(DYNAMIC_LINE);

		const ranged = await project.run("read", { path, offset: 1, limit: 12 });
		expect(ranged.text).toBe(await project.native("read", { path, offset: 1, limit: 12 }));
	});

	it("keeps a parallel second read native even when its result arrives first", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const first = await project.prepare("read", { path, offset: 1, limit: 100 });
		const second = await project.prepare("read", { path, offset: 101, limit: 100 });
		const secondResult = await project.finish(second);
		const firstResult = await project.finish(first);
		await project.persist([
			{ call: first, ...firstResult },
			{ call: second, ...secondResult },
		]);

		expect(textOf(firstResult.content)).toContain("<skill_context>");
		expect(textOf(secondResult.content)).toBe(await project.native("read", { path, offset: 101, limit: 100 }));
	});

	it("returns a later shell load unchanged", async () => {
		trustProjectShell();
		const project = await setup({ [SKILL_REL]: withDynamic(longSkill("long-guide", 400)) });
		await project.run("bash", { command: `head -n 60 ${SKILL_REL}` });

		for (const command of [`cat ${SKILL_REL}`, `head -n 30 ${SKILL_REL}`]) {
			const later = await project.run("bash", { command });
			expect(later.content.length).toBe(1);
			expect(later.text).toBe(await project.native("bash", { command }));
		}
	});

	it("applies frontmatter overrides only on the first load", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 40).replace("---\n\n#", "thinking: low\n---\n\n#") });
		const path = join(project.root, SKILL_REL);

		await project.run("read", { path });
		await project.emit("agent_end", {});
		expect(project.thinkingCalls).toEqual(["low", "off"]);

		await project.run("read", { path });
		await project.run("bash", { command: `cat ${SKILL_REL}` });
		expect(project.thinkingCalls).toEqual(["low", "off"]);
	});

	it("keeps later loads unchanged when partial reads are opted out", async () => {
		const previous = process.env[OPT_OUT_ENV];
		process.env[OPT_OUT_ENV] = "1";
		cleanups.push(() => {
			if (previous === undefined) delete process.env[OPT_OUT_ENV];
			else process.env[OPT_OUT_ENV] = previous;
		});
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const first = await project.run("read", { path, offset: 1, limit: 30 });
		const later = await project.run("read", { path, offset: 1, limit: 30 });

		expect(first.text).toContain("<skill_context>");
		expect(later.text).toBe(await project.native("read", { path, offset: 1, limit: 30 }));
	});
});

describe("session boundaries", () => {
	it("treats compaction as a new session", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		await project.run("read", { path, offset: 1, limit: 200 });
		// Keep the earlier read in the retained tail: compaction still resets.
		const firstKept = project.sessionManager.getBranch()[0]!.id;
		project.sessionManager.appendCompaction("Summary.", firstKept, 1000);
		await project.emit("session_compact", {});

		const afterCompaction = await project.run("read", { path, offset: 1, limit: 200 });

		expect(afterCompaction.args).toEqual({ path });
		expect(afterCompaction.text).toContain(END_MARKER);
	});

	it("remembers reads from a resumed session branch", async () => {
		const first = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(first.root, SKILL_REL);
		await first.run("read", { path, offset: 1, limit: 200 });

		const resumed = await setup({}, { sessionManager: first.sessionManager, root: first.root });
		const again = await resumed.run("read", { path, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path, offset: 1, limit: 30 });
		expect(again.text).not.toContain(END_MARKER);
	});

	it("forgets reads that only happened before the branch's latest compaction on resume", async () => {
		const first = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(first.root, SKILL_REL);
		await first.run("read", { path, offset: 1, limit: 200 });
		first.sessionManager.appendCompaction("Summary.", first.sessionManager.getBranch()[0]!.id, 1000);

		const resumed = await setup({}, { sessionManager: first.sessionManager, root: first.root });
		const again = await resumed.run("read", { path, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path });
		expect(again.text).toContain(END_MARKER);
	});

	it("follows tree navigation to a branch without the read", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		project.sessionManager.appendMessage({ role: "user", content: "start", timestamp: Date.now() } as never);
		const beforeRead = project.sessionManager.getLeafId()!;
		await project.run("read", { path, offset: 1, limit: 200 });

		project.sessionManager.branch(beforeRead);
		await project.emit("session_tree", {});
		const onOtherBranch = await project.run("read", { path, offset: 1, limit: 30 });

		expect(onOtherBranch.args).toEqual({ path });
		expect(onOtherBranch.text).toContain(END_MARKER);
	});
});

describe("bash loads", () => {
	it("appends the whole file to a first partial bash read", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const command = `sed -n '1,60p' ${SKILL_REL}`;

		const first = await project.run("bash", { command });

		expect(first.args).toEqual({ command });
		expect(first.content.length).toBe(2);
		expect(first.content[0]!.text).not.toContain(END_MARKER);
		expect(first.content[1]!.text).toContain(END_MARKER);
		expect(first.content[1]!.text).toContain("<skill_context>");
	});

	it("leaves a later partial bash read native", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		await project.run("bash", { command: `head -n 60 ${SKILL_REL}` });

		const second = await project.run("bash", { command: `head -n 60 ${SKILL_REL}` });

		expect(second.content.length).toBe(1);
		expect(second.text).not.toContain(END_MARKER);
	});

	it("does not duplicate a complete bash read, and counts it", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const cat = await project.run("bash", { command: `cat ${SKILL_REL}` });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(countOf(cat.text, END_MARKER)).toBe(1);
		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
		expect(read.text).not.toContain(END_MARKER);
	});

	it("ignores output with fewer than three consecutive skill lines", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const grep = await project.run("bash", { command: `grep -n 'rule number 7 ' ${SKILL_REL}` });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(grep.text).not.toContain(END_MARKER);
		expect(read.args).toEqual({ path });
		expect(read.text).toContain(END_MARKER);
	});

	it("counts a first read tool load, so a later bash read stays native", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		await project.run("read", { path: join(project.root, SKILL_REL), offset: 1, limit: 30 });

		const bash = await project.run("bash", { command: `head -n 60 ${SKILL_REL}` });

		expect(bash.content.length).toBe(1);
		expect(bash.text).not.toContain(END_MARKER);
	});
});

describe("tool-agnostic loads", () => {
	// A code-mode tool can cut long output from the front and print no notice.
	it("completes a tail-only first load from a code-mode tool with the body only", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const code = `const r = await tools.run({cmd: "cat ${path}", budget: 750}); print(r.output);`;

		const first = await project.run("exec", { code }, { command: `tail -c 3000 ${path}` });

		expect(first.content.length).toBe(2);
		const added = first.content[1]!.text!;
		expect(first.content[0]!.text).not.toContain("# long-guide");
		expect(added).toContain("# long-guide");
		expect(added).toContain("Step 1: follow rule number 1 ");
		expect(added).toContain(END_MARKER);
		// Body only: the frontmatter is named in the note, not repeated.
		expect(added).not.toContain("name: long-guide");
		expect(added).not.toContain("description:");
		// The same skill tag pi and reference expansion use; the path rides as an attribute.
		expect(added.startsWith(`<skill name="long-guide" location="${path}">\n`)).toBe(true);
		expect(added.trimEnd().endsWith("</skill>")).toBe(true);
		// Frontmatter: ---, name, description, --- and a blank line, so the body starts on line 6.
		expect(added).toContain("body line 1 = file line 6");
		expect(countOf(added, "<skill_context>")).toBe(1);
		expect(added.indexOf("<skill_context>")).toBeLessThan(added.indexOf("# long-guide"));
	});

	it("computes the body's file line from each skill's own frontmatter", async () => {
		const settings = "model: zai/glm-5.3\nthinking: low\nglobs:\n  - '*.zorb'\n";
		const skill = longSkill("long-guide", 400).replace("---\n\n#", `${settings}---\n\n\n#`);
		const project = await setup({ [SKILL_REL]: skill });
		const lines = readFileSync(join(project.root, SKILL_REL), "utf-8").split("\n");
		const bodyLine = lines.indexOf("# long-guide") + 1;
		expect(bodyLine).toBe(11);

		const first = await project.run("bash", { command: `tail -n 40 ${SKILL_REL}` });

		expect(first.content[1]!.text).toContain(`body line 1 = file line ${bodyLine}`);
	});

	it("leaves out the frontmatter clause for a SKILL.md without frontmatter", async () => {
		const plain = longSkill("plain", 400).replace(/^---[\s\S]*?---\n/, "");
		const project = await setup({ "notes/plain/SKILL.md": plain });
		const path = join(project.root, "notes/plain/SKILL.md");

		const first = await project.run("bash", { command: `tail -n 40 ${path}` });

		expect(first.content.length).toBe(2);
		expect(first.content[1]!.text).toContain("Step 1: follow rule number 1 ");
		expect(first.content[1]!.text).not.toContain("frontmatter");
		expect(first.content[1]!.text).not.toContain("file line");
	});

	it("marks a tool-agnostic first load as resident, so globs do not inject it again", async () => {
		const skill = longSkill("long-guide", 400).replace("---\n\n#", "globs:\n  - '**/*.zorb'\n---\n\n#");
		const project = await setup({ [SKILL_REL]: skill, "src/a.zorb": "zorb" });
		const path = join(project.root, SKILL_REL);

		await project.run("exec", { code: `print(open("${path}").read()[-3000:])` }, { command: `tail -c 3000 ${path}` });
		const touch = await project.run("read", { path: join(project.root, "src/a.zorb") });

		expect(countOf(touch.text, "Step 1: follow rule number 1 ")).toBe(0);
	});

	it("completes a first load whose input never names the file", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const dir = join(project.root, ".pi/skills/long-guide");

		const first = await project.run("exec", { code: "print(open(p).read()[:4000])" }, { command: `head -c 4000 ${dir}/SKILL.md` });

		expect(first.content.length).toBe(2);
		expect(first.content[1]!.text).toContain(END_MARKER);
	});

	it("completes a first middle window", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

		const first = await project.run("bash", { command: `sed -n '201,260p' ${SKILL_REL}` });

		expect(first.content.length).toBe(2);
		expect(first.content[1]!.text).toContain("Step 1: follow rule number 1 ");
		expect(first.content[1]!.text).toContain(END_MARKER);
	});

	it("recognizes line-numbered output, and a complete numbered load needs nothing appended", async () => {
		const partial = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const numberedHead = await partial.run("bash", { command: `cat -n ${SKILL_REL} | head -n 80` });
		expect(numberedHead.content.length).toBe(2);
		expect(numberedHead.content[1]!.text).toContain(END_MARKER);

		const whole = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const numberedAll = await whole.run("bash", { command: `cat -n ${SKILL_REL}` });
		expect(numberedAll.content.length).toBe(1);
		expect(countOf(numberedAll.text, END_MARKER)).toBe(1);
	});

	it("attributes shared boilerplate to the skill actually loaded", async () => {
		const shared = "## Safety\n\nNever push to main without review.\nAlways run the full test suite first.\nAsk before deleting any branch.\n";
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 300) + shared,
			".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 300) + shared,
		});
		const otherPath = join(project.root, ".pi/skills/other-guide/SKILL.md");

		const whole = await project.run("bash", { command: `cat ${SKILL_REL}` });
		const other = await project.run("read", { path: otherPath, offset: 1, limit: 20 });

		expect(whole.content.length).toBe(1);
		expect(other.args).toEqual({ path: otherPath });
		expect(other.text).toContain("Step 300: follow rule number 300 of the other-guide");
	});

	it("names no skill when two skills tie on identical text", async () => {
		const body = (name: string) => longSkill("twin", 300).replace("name: twin", `name: ${name}`);
		const project = await setup({ [SKILL_REL]: body("long-guide"), ".pi/skills/other-guide/SKILL.md": body("other-guide") });
		const otherPath = join(project.root, ".pi/skills/other-guide/SKILL.md");

		const window = await project.run("bash", { command: `sed -n '100,140p' ${SKILL_REL}` });
		const other = await project.run("read", { path: otherPath, offset: 1, limit: 20 });

		expect(window.content.length).toBe(1);
		expect(other.args).toEqual({ path: otherPath });
	});

	it("recognizes a tail kept inside a JSON string", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const tail = readFileSync(join(project.root, SKILL_REL), "utf-8").slice(-3000);
		writeFileSync(join(project.root, "out.json"), JSON.stringify({ output: tail, exit_code: 0 }));

		const first = await project.run("exec", { code: `r = run("tail -c 3000 ${SKILL_REL}"); print(JSON.stringify(r))` }, { command: "cat out.json" });

		expect(first.content.length).toBe(2);
		expect(first.content[1]!.text).toContain("Step 1: follow rule number 1 ");
	});

	it("recognizes indented, double-encoded, and single-quoted escaped strings", async () => {
		const tail = longSkill("long-guide", 400).slice(-3000);
		const forms = {
			"pretty.json": JSON.stringify({ result: { output: tail } }, null, 2),
			"double.json": JSON.stringify({ body: JSON.stringify({ output: tail }) }),
			"repr.txt": `{'output': '${tail.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\n/g, "\\n")}'}`,
		};
		for (const [file, text] of Object.entries(forms)) {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400), [file]: text });
			const first = await project.run("exec", { code: `print(run("tail -c 3000 ${SKILL_REL}"))` }, { command: `cat ${file}` });
			expect({ file, blocks: first.content.length }).toEqual({ file, blocks: 2 });
		}
	});

	it("appends nothing when a JSON string already holds the whole file", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const whole = readFileSync(join(project.root, SKILL_REL), "utf-8");
		writeFileSync(join(project.root, "out.json"), JSON.stringify({ output: whole }, null, 2));
		const path = join(project.root, SKILL_REL);

		const first = await project.run("exec", { code: "cell" }, { command: "cat out.json" });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(first.content.length).toBe(1);
		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
	});

	it("does not count unrelated escaped JSON", async () => {
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 400),
			"out.json": JSON.stringify({ output: "line one\nline two\nStep 7: follow rule number 7 of the long-guide guide.\nother" }),
		});
		const path = join(project.root, SKILL_REL);

		const first = await project.run("exec", { code: "cell" }, { command: "cat out.json" });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(first.content.length).toBe(1);
		expect(read.args).toEqual({ path });
	});

	it("does not count runs of short structural lines", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) + "---\n```\n}\n" });
		const path = join(project.root, SKILL_REL);

		await project.run("bash", { command: "printf -- '---\\n```\\n}\\n'" });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path });
	});

	// `cat AGENTS.md` in another project once printed a heading, a table header and its separator. A skill's
	// template held the same three lines, so the whole skill was appended to a result that never named it.
	it("ignores a short run in the output of a call that does not name the skill", async () => {
		const table = "## Commands\n| Command | What it does |\n| --- | --- |\n";
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) + table });
		const path = join(project.root, SKILL_REL);

		const other = await project.run("bash", { command: "printf '## Commands\\n| Command | What it does |\\n| --- | --- |\\n'" });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(other.content.length).toBe(1);
		expect(read.args).toEqual({ path });
	});

	// Tier B: from the body's first line (file line 6), six lines count and five do not.
	it("counts six consecutive lines from the body's start from a call that does not name the skill, and not five", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const five = await project.run("exec", { code: "cell 1" }, { command: `sed -n '6,11p' ${path}` });
		const six = await project.run("exec", { code: "cell 2" }, { command: `sed -n '6,12p' ${path}` });

		expect(five.content.length).toBe(1);
		expect(six.content.length).toBe(2);
	});

	it("keeps the three-line rule for a call that names the skill", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

		const named = await project.run("bash", { command: `sed -n '10,12p' ${SKILL_REL}` });

		expect(named.content.length).toBe(2);
	});

	/** A skill file with frontmatter and the given body lines. */
	function skillFile(name: string, body: string[]): string {
		return ["---", `name: ${name}`, `description: ${name} guide for load tests`, "---", "", ...body, ""].join("\n");
	}

	const SHARED = ["Shared heading for the skill guide", "Apply this important shared instruction.", "Always observe the shared safety rule."];

	it("treats a path in a shell variable, behind a workspace variable, or in a nested input object as naming a skill file", async () => {
		for (const input of [
			{ tool: "bash", args: { command: `p=${SKILL_REL}; sed -n '10,12p' "$p"` } },
			{ tool: "bash", args: { command: `PI_WORKSPACE=$PWD; sed -n '10,12p' "$PI_WORKSPACE/${SKILL_REL}"` } },
			{ tool: "view", args: { request: { path: SKILL_REL } }, command: `sed -n '10,12p' ${SKILL_REL}` },
		]) {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

			const result = await project.run(input.tool, input.args, { command: input.command });

			expect(result.content.length).toBe(2);
		}
	});

	it("names no skill when a named skill and another skill tie on the same short run", async () => {
		const files = {
			".pi/skills/a/SKILL.md": skillFile("a", [...SHARED, "A UNIQUE PRIVATE TAIL.", "A FINAL RULE."]),
			".pi/skills/b/SKILL.md": skillFile("b", [...SHARED, "B UNIQUE PRIVATE TAIL.", "B FINAL RULE."]),
		};

		// Each command names one skill, and prints the three shared lines from the other through a variable and a
		// glob. Both directions run, so the result cannot depend on the order in which the catalog lists the skills.
		for (const [named, printed] of [
			["a", "b"],
			["b", "a"],
		]) {
			const project = await setup(files);
			const command = `test -f .pi/skills/${named}/SKILL.md && d=.pi/skills/${printed} && sed -n '6,8p' "$d"/SKILL*`;

			const result = await project.run("bash", { command });

			expect(result.content.length).toBe(1);
			expect(result.text).not.toContain("PRIVATE TAIL");
		}
	});

	it("counts a whole body from a call that names no skill file when a short run of it is beside the body on one line", async () => {
		const body = Array.from({ length: 8 }, (_, index) => `Unique whole-body instruction number ${index}: observe this requirement.`);
		const project = await setup({ ".pi/skills/wrapped/SKILL.md": skillFile("wrapped", body) });
		const path = join(project.root, ".pi/skills/wrapped/SKILL.md");

		await project.run("exec", { code: "print(body)" }, { command: `sed -n '6,8p' ${path}; sed -n '6,13p' ${path} | tr '\\n' ' '` });
		const read = await project.run("read", { path, offset: 1, limit: 3 });

		expect(read.args).toEqual({ path, offset: 1, limit: 3 });
	});

	it("takes the skill whose run counts when another skill shows a longer run that does not", async () => {
		const short = Array.from({ length: 7 }, (_, index) => `short line ${index}`);
		const long = Array.from({ length: 6 }, (_, index) => `A long and unique instruction with ample characters on numbered line ${index}.`);
		const project = await setup({
			".pi/skills/terse/SKILL.md": skillFile("terse", ["# Terse guide", ...short, "TERSE TAIL"]),
			".pi/skills/wordy/SKILL.md": skillFile("wordy", ["# Wordy guide", ...long, "WORDY TAIL"]),
		});

		// Neither skill is named, and both windows start at the body's first line. Eight lines of terse (97 characters)
		// do not count; seven lines of wordy do.
		const result = await project.run(
			"exec",
			{ code: "print(windows)" },
			{ command: "sed -n '6,13p' .pi/skills/ters*/SKILL*; sed -n '6,12p' .pi/skills/word*/SKILL*" },
		);

		expect(result.content.length).toBe(2);
		expect(result.content[1]!.text).toContain("WORDY TAIL");
		expect(result.content[1]!.text).not.toContain("TERSE TAIL");
	});

	it("needs 200 characters as well as six lines from a call that names no skill file", async () => {
		const short = Array.from({ length: 7 }, (_, index) => `short line ${index}`);
		const long = Array.from({ length: 6 }, (_, index) => `A long and unique instruction with ample characters on numbered line ${index}.`);
		const path = ".pi/skills/multi/SKILL.md";

		// Both windows start at the body's first line (file line 6).
		// Seven lines, 84 characters: enough lines, too few characters.
		const shortFirst = { [path]: skillFile("multi", [...short, "file separator", ...long, "UNPRINTED TAIL"]) };
		const onlyShort = await (await setup(shortFirst)).run("exec", { code: "print(a)" }, { command: `sed -n '6,12p' ${path}` });
		// Six lines, more than 400 characters.
		const longFirst = { [path]: skillFile("multi", [...long, "file separator", ...short, "UNPRINTED TAIL"]) };
		const onlyLong = await (await setup(longFirst)).run("exec", { code: "print(b)" }, { command: `sed -n '6,11p' ${path}` });

		expect(onlyShort.content.length).toBe(1);
		expect(onlyLong.content.length).toBe(2);
	});

	it("rebuilds tool-agnostic loads on resume", async () => {
		const first = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(first.root, SKILL_REL);
		const code = `print(open("${path}").read()[-3000:])`;
		const load = await first.run("exec", { code }, { command: `tail -c 3000 ${path}` });
		expect(load.content.length).toBe(2);

		const resumed = await setup({}, { sessionManager: first.sessionManager, root: first.root });
		const again = await resumed.run("exec", { code }, { command: `tail -c 3000 ${path}` });

		expect(again.content.length).toBe(1);
	});
});

describe(`${OPT_OUT_ENV}=1`, () => {
	it("keeps native partial reads for read and bash", async () => {
		const previous = process.env[OPT_OUT_ENV];
		process.env[OPT_OUT_ENV] = "1";
		cleanups.push(() => {
			if (previous === undefined) delete process.env[OPT_OUT_ENV];
			else process.env[OPT_OUT_ENV] = previous;
		});
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const read = await project.run("read", { path, offset: 1, limit: 30 });
		const bash = await project.run("bash", { command: `head -n 60 ${SKILL_REL}` });

		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
		expect(read.text).not.toContain(END_MARKER);
		expect(bash.text).not.toContain(END_MARKER);
	});

	it("treats 0/false/no/off as not opted out", async () => {
		const previous = process.env[OPT_OUT_ENV];
		process.env[OPT_OUT_ENV] = "off";
		cleanups.push(() => {
			if (previous === undefined) delete process.env[OPT_OUT_ENV];
			else process.env[OPT_OUT_ENV] = previous;
		});
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.text).toContain(END_MARKER);
	});
});

describe("first-load history rules", () => {
	const TOOL_RESULT_ID = "hist-1";

	/** A resumed session whose branch holds exactly what `build` appends, in front of a fresh extension instance. */
	async function resumeWithHistory(build: (sessionManager: SessionManager, skillPath: string, raw: string) => void) {
		const files = { [SKILL_REL]: longSkill("long-guide", 400) };
		const original = await setup(files);
		const skillPath = join(original.root, SKILL_REL);
		const history = SessionManager.inMemory(original.root);
		build(history, skillPath, readFileSync(skillPath, "utf-8"));
		const resumed = await setup({}, { sessionManager: history, root: original.root });
		return { resumed, skillPath };
	}
	const assistantCalling = (blocks: unknown[]) => ({ role: "assistant", content: blocks, timestamp: Date.now() }) as never;
	const readCall = (path: string, extra: Record<string, unknown> = {}) => ({
		type: "toolCall",
		id: TOOL_RESULT_ID,
		name: "read",
		arguments: { path, ...extra },
	});
	const toolResult = (text: string, isError = false) =>
		({ role: "toolResult", toolCallId: TOOL_RESULT_ID, toolName: "read", content: [{ type: "text", text }], isError, timestamp: Date.now() }) as never;

	// pi records the calls a codemode script made on its stored result (nestedCalls); arguments over 8 KiB are dropped and the record says complete: false.
	for (const [label, record, expectFirstLoad] of [
		[
			"name two skills",
			(a: string, b: string) => ({
				calls: [
					{ name: "read", arguments: { path: a, limit: 20 } },
					{ name: "read", arguments: { path: b, limit: 20 } },
				],
			}),
			true,
		],
		[
			"lost the arguments of a call",
			(a: string) => ({ calls: [{ name: "read", arguments: { path: a, limit: 20 } }, { name: "read" }], complete: false }),
			true,
		],
		["name one skill", (a: string) => ({ calls: [{ name: "read", arguments: { path: a, limit: 20 } }] }), false],
	] as const) {
		it("rebuilds a script's partial print from history when its recorded calls " + label, async () => {
			const original = await setup({ [SKILL_REL]: longSkill("long-guide", 400), ".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 40) });
			const a = join(original.root, SKILL_REL);
			const b = join(original.root, ".pi/skills/other-guide/SKILL.md");
			const history = SessionManager.inMemory(original.root);
			history.appendMessage(
				assistantCalling([
					{ type: "toolCall", id: "cm-hist", name: "codemode", arguments: { code: "for (const path of paths) text(await tools.read({path, limit: 20}));" } },
				]),
			);
			history.appendMessage({
				role: "toolResult",
				toolCallId: "cm-hist",
				toolName: "codemode",
				content: [{ type: "text", text: readFileSync(a, "utf-8").split("\n").slice(0, 20).join("\n") }],
				isError: false,
				timestamp: Date.now(),
				nestedCalls: record(a, b),
			} as never);
			const resumed = await setup({}, { sessionManager: history, root: original.root });

			const again = await resumed.run("read", { path: a, offset: 1, limit: 30 });

			if (expectFirstLoad) {
				// The partial print was never completed, so it did not load the skill.
				expect(again.args).toEqual({ path: a });
				expect(again.text).toContain(END_MARKER);
			} else {
				expect(again.args).toEqual({ path: a, offset: 1, limit: 30 });
			}
		});
	}

	// Closure round: a successful read of the skill file counts on rebuild when it shares one worded line with the file
	// (restores the contract that a short successful read is a load).
	it("counts a successful ranged read in history even when its output is too short to recognize as file lines", async () => {
		const { resumed, skillPath } = await resumeWithHistory((history, path) => {
			history.appendMessage(assistantCalling([readCall(path, { offset: 300, limit: 1 })]));
			history.appendMessage(toolResult("Step 295: follow rule number 295 of the long-guide guide."));
		});

		const again = await resumed.run("read", { path: skillPath, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path: skillPath, offset: 1, limit: 30 });
		expect(again.text).not.toContain(END_MARKER);
	});

	it("counts a ranged read in history whose output shows a strong run", async () => {
		const { resumed, skillPath } = await resumeWithHistory((history, path) => {
			history.appendMessage(assistantCalling([readCall(path, { offset: 300, limit: 3 })]));
			history.appendMessage(toolResult([295, 296, 297].map((n) => `Step ${n}: follow rule number ${n} of the long-guide guide.`).join("\n")));
		});

		const again = await resumed.run("read", { path: skillPath, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path: skillPath, offset: 1, limit: 30 });
		expect(again.text).not.toContain(END_MARKER);
	});

	// Review F2: a redacted read whose only remaining file line is the frontmatter's --- is no load on rebuild either.
	it("does not count a read in history that shows only the shared --- line", async () => {
		const { resumed, skillPath } = await resumeWithHistory((history, path) => {
			history.appendMessage(assistantCalling([readCall(path)]));
			history.appendMessage(toolResult("---\n[REDACTED]"));
		});

		const again = await resumed.run("read", { path: skillPath, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path: skillPath });
		expect(again.text).toContain(END_MARKER);
	});

	// README: "A failed or blocked read does not count."
	it("does not count a failed read in history", async () => {
		const { resumed, skillPath } = await resumeWithHistory((history, path) => {
			history.appendMessage(assistantCalling([readCall(path)]));
			history.appendMessage(toolResult("EACCES: permission denied", true));
		});

		const again = await resumed.run("read", { path: skillPath, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path: skillPath });
		expect(again.text).toContain(END_MARKER);
	});

	// A load is a tool result; a prompt that merely quotes the file is not one.
	it("does not count a user message that quotes the whole file", async () => {
		const { resumed, skillPath } = await resumeWithHistory((history, _path, raw) => {
			history.appendMessage({ role: "user", content: raw, timestamp: Date.now() } as never);
		});

		const again = await resumed.run("read", { path: skillPath, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path: skillPath });
		expect(again.text).toContain(END_MARKER);
	});

	// toolResultsSinceCompaction: a result's input is that of the toolCall block with its id.
	it("takes a result's input only from a toolCall block, not from another block that carries the same id", async () => {
		const { resumed, skillPath } = await resumeWithHistory((history, path) => {
			history.appendMessage(assistantCalling([{ type: "text", text: "I will read it.", id: TOOL_RESULT_ID, arguments: { path } }]));
			history.appendMessage(toolResult("some output"));
		});

		const again = await resumed.run("read", { path: skillPath, offset: 1, limit: 30 });

		expect(again.args).toEqual({ path: skillPath });
		expect(again.text).toContain(END_MARKER);
	});

	it("ignores a read result whose call named no path, in history and live", async () => {
		const { resumed, skillPath } = await resumeWithHistory((history) => {
			history.appendMessage(assistantCalling([{ type: "toolCall", id: TOOL_RESULT_ID, name: "read", arguments: {} }]));
			history.appendMessage(toolResult("nothing"));
		});
		for (const input of [{}, { path: 42 }]) {
			await resumed.emit("tool_result", {
				type: "tool_result",
				toolName: "read",
				toolCallId: "call-without-path",
				input,
				content: [{ type: "text", text: "nothing" }],
				isError: false,
			});
		}

		const first = await resumed.run("read", { path: skillPath, offset: 1, limit: 30 });

		expect(first.args).toEqual({ path: skillPath });
		expect(first.text).toContain(END_MARKER);
	});
});

describe("which tools make a first load", () => {
	it("leaves the range of a non-read tool that names the skill file alone, and does not reserve a first read", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const viewer = await project.prepare("view_file", { path, offset: 5, limit: 10 });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(viewer.args).toEqual({ path, offset: 5, limit: 10 });
		expect(read.args).toEqual({ path });
		expect(read.text).toContain(END_MARKER);
	});

	// Module doc: later loads stay native "so the agent can page through a skill it is editing";
	// an edit or a write of the file is not a load, even when its output echoes file lines.
	for (const [toolName, input] of [
		["edit", { path: SKILL_REL, oldText: "Step 1:", newText: "Step 1:" }],
		["write", { path: SKILL_REL, content: "unused" }],
	] as const) {
		it("does not count " + toolName + " output that echoes the skill file as a load", async () => {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
			const path = join(project.root, SKILL_REL);

			const echoed = await project.run(toolName, { ...input }, { command: "sed -n '1,60p' " + SKILL_REL });
			const read = await project.run("read", { path, offset: 1, limit: 30 });

			expect(echoed.content.length).toBe(1);
			expect(echoed.text).not.toContain("First load:");
			expect(read.args).toEqual({ path });
			expect(read.text).toContain(END_MARKER);
		});
	}

	it("returns a short skill's first read once, with no appended copy", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 6) });
		const path = join(project.root, SKILL_REL);

		const first = await project.run("read", { path });

		expect(countOf(first.text, END_MARKER)).toBe(1);
		expect(first.text).not.toContain("First load:");
	});
});

describe("tool-agnostic load attribution", () => {
	const SHARED = ["Never push to main without review.", "Always run the full test suite first.", "Ask before deleting any branch."];
	/** The skill ends with its own heading and then the lines every skill shares: a 4-line run here, a 3-line run in the other. */
	const withSharedTail = (name: string) => longSkill(name, 40) + ["## " + name + " safety checklist", ...SHARED].join("\n") + "\n";

	// Whichever skill the catalog lists first, the one whose lines the output shows longest is the one loaded.
	for (const name of ["aaa-guide", "zzz-guide"]) {
		it("attributes a shared-lines window to " + name + " when its own heading leads the run", async () => {
			const project = await setup({
				".pi/skills/aaa-guide/SKILL.md": withSharedTail("aaa-guide"),
				".pi/skills/zzz-guide/SKILL.md": withSharedTail("zzz-guide"),
			});

			const first = await project.run("bash", { command: "tail -n 4 .pi/skills/" + name + "/SKILL.md" });

			expect(first.content.length).toBe(2);
			expect(first.content[1]!.text).toContain('<skill name="' + name + '"');
		});
	}

	it("still recognizes a load when the catalog lists a skill whose file is gone or unparseable", async () => {
		for (const damage of ["delete", "invalid-yaml"] as const) {
			const project = await setup({
				[SKILL_REL]: longSkill("long-guide", 400),
				".pi/skills/broken/SKILL.md": longSkill("broken", 40),
			});
			const brokenPath = join(project.root, ".pi/skills/broken/SKILL.md");
			// pi keeps its loaded list for the session, so the catalog still holds the skill.
			if (damage === "delete") rmSync(brokenPath);
			else writeFileSync(brokenPath, "---\nname: broken\nglobs: *.ts\n---\n\nBody.\n");

			const first = await project.run("bash", { command: "sed -n '1,60p' " + SKILL_REL });

			expect({ damage, blocks: first.content.length }).toEqual({ damage, blocks: 2 });
			expect(first.content[1]!.text).toContain(END_MARKER);
		}
	});

	// resultConfirmsFullSkillBody: whitespace-insensitive "the result contains the complete body".
	it("appends nothing when the output already holds the whole body, whatever its inner spacing", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const whole = await project.run("bash", { command: "sed 's/^Step 50:/Step  50:/' " + SKILL_REL });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(whole.content.length).toBe(1);
		expect(whole.text).toContain("Step  50: follow rule number 50");
		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
	});
});

describe("bodies delivered before any tool read count as the first load", () => {
	// README "Skills load whole the first time": the first load is complete, every later load is native.
	// A body that /skill:, a [skill] row, the skill API, a reference or globs delivered is a load.

	it("keeps the range of a read after /skill: delivered the whole body", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const sent = await project.prompt("/skill:long-guide check the steps");
		expect(sent).toContain('<skill name="long-guide"');
		expect(sent).toContain(END_MARKER);

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
		expect(read.text).toBe(await project.native("read", { path, offset: 1, limit: 30 }));
	});

	it("also counts pi's own /skill: block, which carries no skill_context", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const body = readFileSync(path, "utf-8")
			.replace(/^---[\s\S]*?---\n/, "")
			.trim();
		const dir = dirname(path);
		project.sessionManager.appendMessage({
			role: "user",
			content: [
				{
					type: "text",
					text: '<skill name="long-guide" location="' + path + '">\nReferences are relative to ' + dir + ".\n\n" + body + "\n</skill>\n\ncheck the steps",
				},
			],
			timestamp: Date.now(),
		} as never);

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
		expect(read.text).not.toContain(END_MARKER);
	});

	it("keeps the range of a read after a [skill] row delivered the body", async () => {
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 400),
			".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 20),
		});
		const path = join(project.root, SKILL_REL);
		const sent = await project.prompt("/skill:other-guide then apply /skill:long-guide to the plan");
		expect(sent).not.toContain('<skill name="long-guide"');

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
		expect(read.text).not.toContain(END_MARKER);
	});

	it("appends no second body to a partial shell read after /skill:", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		await project.prompt("/skill:long-guide check the steps");
		const command = "head -n 12 " + SKILL_REL;

		const head = await project.run("bash", { command });

		expect(head.content.length).toBe(1);
		expect(head.text).toBe(await project.native("bash", { command }));
		expect(head.text).not.toContain("First load:");
	});

	it("completes the first read again once a compaction ends the epoch of the delivery", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		await project.prompt("/skill:long-guide check the steps");
		// Keep the delivery in the retained tail: compaction still starts a new epoch.
		project.sessionManager.appendCompaction("Summary.", project.sessionManager.getBranch()[0]!.id, 1000);
		await project.emit("session_compact", {});

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path });
		expect(read.text).toContain(END_MARKER);
	});

	it("completes the first read when the file changed after the delivery", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		await project.prompt("/skill:long-guide check the steps");
		writeFileSync(path, readFileSync(path, "utf-8").replace("Step 7: follow rule number 7 ", "Step 7: follow the revised rule 7 "));

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path });
		expect(read.text).toContain("Step 7: follow the revised rule 7 ");
		expect(read.text).toContain(END_MARKER);
	});

	// User decision (2026-10-31): a delivery is the first load for the rest of the session, like a first read.
	for (const scan of ["a read of another delivered skill", "a ranged read of the same skill"] as const) {
		it("keeps a confirmed delivery as the first load after the file changes, once " + scan + " confirmed it", async () => {
			const project = await setup({
				[SKILL_REL]: longSkill("long-guide", 400),
				".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 20),
			});
			const path = join(project.root, SKILL_REL);
			await project.prompt("/skill:other-guide then apply /skill:long-guide to the plan");
			const confirming = scan === "a read of another delivered skill" ? join(project.root, ".pi/skills/other-guide/SKILL.md") : path;
			expect((await project.run("read", { path: confirming, offset: 1, limit: 5 })).args).toEqual({ path: confirming, offset: 1, limit: 5 });
			writeFileSync(path, readFileSync(path, "utf-8").replace("Step 7: follow rule number 7 ", "Step 7: follow the revised rule 7 "));

			const read = await project.run("read", { path, offset: 1, limit: 30 });

			expect(read.args).toEqual({ path, offset: 1, limit: 30 });
			expect(read.text).toBe(await project.native("read", { path, offset: 1, limit: 30 }));
			expect(read.text).toContain("Step 7: follow the revised rule 7 ");
		});
	}

	it("keeps the requested lines when the agent edits the skill before it reads it", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		await project.prompt("/skill:long-guide fix rule 7");
		// The run's first tool call edits the file; the delivery is checked before any tool runs.
		await project.run("bash", {
			command: "sed 's/Step 7: follow rule number 7 /Step 7: follow the revised rule 7 /' " + SKILL_REL + " > edited.md && mv edited.md " + SKILL_REL,
		});

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path, offset: 1, limit: 30 });
		expect(read.text).toBe(await project.native("read", { path, offset: 1, limit: 30 }));
		expect(read.text).toContain("Step 7: follow the revised rule 7 ");
	});

	it("does not count a skill block that holds only part of the body", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const partial = readFileSync(path, "utf-8").split("\n").slice(5, 40).join("\n");
		project.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: '<skill name="long-guide" location="' + path + '">\n' + partial + "\n</skill>" }],
			timestamp: Date.now(),
		} as never);

		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(read.args).toEqual({ path });
		expect(read.text).toContain(END_MARKER);
	});
});

describe("calls made inside a codemode script", () => {
	// pi docs/extensions.md: nested calls run the tool_call and tool_result hooks and add no transcript
	// entry; only the codemode result reaches the model. Scripts get each result as the tool returned it.

	it("leaves a nested ranged read exact and does not count it as a load", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		let nested: Awaited<ReturnType<Parameters<Parameters<typeof project.codemode>[1]>[0]>> | undefined;

		await project.codemode("const s = await tools.read({path: p, limit: 5}); text(s.length);", async (call) => {
			nested = await call("read", { path, limit: 5 });
			return String(textOf(nested.content).length);
		});
		const later = await project.run("read", { path, offset: 1, limit: 30 });

		expect(nested!.args).toEqual({ path, limit: 5 });
		expect(nested!.handlerResult).toBeUndefined();
		expect(textOf(nested!.content)).not.toContain(END_MARKER);
		expect(later.args).toEqual({ path });
		expect(later.text).toContain(END_MARKER);
	});

	it("leaves a nested partial shell read exact, so its structured value survives", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		let nested: Awaited<ReturnType<Parameters<Parameters<typeof project.codemode>[1]>[0]>> | undefined;

		await project.codemode("const r = await tools.bash({command: c}); text(r.exit_code);", async (call) => {
			nested = await call("bash", { command: "head -n 12 " + SKILL_REL });
			return "0";
		});

		expect(nested!.handlerResult).toBeUndefined();
		expect(nested!.structuredContent).toMatchObject({ exit_code: 0 });
	});

	it("completes the codemode result when the script prints part of the file", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const result = await project.codemode("text(await tools.read({path: p, limit: 20}));", async (call) =>
			textOf((await call("read", { path, limit: 20 })).content),
		);

		expect(result.content.length).toBe(2);
		expect(result.content[0]!.text).not.toContain(END_MARKER);
		expect(result.content[1]!.text).toContain(END_MARKER);
		expect(result.content[1]!.text).toContain('<skill name="long-guide"');
		const later = await project.run("read", { path, offset: 1, limit: 30 });
		expect(later.args).toEqual({ path, offset: 1, limit: 30 });
	});

	it("decorates the codemode result for a skill only a nested call named", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

		// The script builds the path at run time: the code names no SKILL.md.
		const code = 'const p = [".pi", "skills", "long-guide", "SKILL" + ".md"].join("/"); text(await tools.read({path: p}));';
		const result = await project.codemode(code, async (call) => textOf((await call("read", { path: SKILL_REL })).content));

		expect(result.content.length).toBe(1);
		expect(countOf(result.text, "<skill_context>")).toBe(1);
		expect(countOf(result.text, END_MARKER)).toBe(1);
	});

	it("injects glob skills for a file only a nested call named", async () => {
		const zorb = longSkill("zorb-guide", 12).replace("---\n\n#", "globs: ['*.zorb']\n---\n\n#");
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 40), ".pi/skills/zorb-guide/SKILL.md": zorb, "data/sample.zorb": "ZORB DATA\n" });
		let nested: Awaited<ReturnType<Parameters<Parameters<typeof project.codemode>[1]>[0]>> | undefined;

		const code = 'const f = ["data", "sample." + "zorb"].join("/"); text(await tools.read({path: f}));';
		const result = await project.codemode(code, async (call) => {
			nested = await call("read", { path: "data/sample.zorb" });
			return textOf(nested.content);
		});

		expect(nested!.handlerResult).toBeUndefined();
		expect(result.content.length).toBe(2);
		expect(result.content[0]!.text).toContain("# zorb-guide");
		expect(result.content[1]!.text).toContain("ZORB DATA");
	});

	// User decision (2026-10-31): a result that shows several skills gets nothing added to its text.
	it("adds nothing to a script output that shows a delivered skill and a new one, and counts the new one as loaded", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 20), ".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 60) });
		const deliveredPath = join(project.root, SKILL_REL);
		const newPath = join(project.root, ".pi/skills/other-guide/SKILL.md");
		await project.prompt("/skill:long-guide check the steps");

		const code = "for (const path of [" + JSON.stringify(deliveredPath) + ", " + JSON.stringify(newPath) + "]) text(await tools.read({path}));";
		const printed = { text: "" };
		const result = await project.codemode(code, async (call) => {
			printed.text = textOf((await call("read", { path: deliveredPath })).content) + "\n" + textOf((await call("read", { path: newPath })).content);
			return printed.text;
		});

		expect(result.content.length).toBe(1);
		expect(result.text).toBe(printed.text);
		const later = await project.run("read", { path: newPath, offset: 1, limit: 5 });
		expect(later.args).toEqual({ path: newPath, offset: 1, limit: 5 });
	});

	it("keeps a loaded skill exact when it quotes the whole body of a skill the script prints after it", async () => {
		const quoted = longSkill("other-guide", 20);
		const quotedBody = quoted.replace(/^---[\s\S]*?---\n/, "").trim();
		const quoting = longSkill("long-guide", 40) + "\nAn example from another guide:\n\n" + quotedBody + "\n\nEnd of example.\n";
		const project = await setup({ [SKILL_REL]: quoting, ".pi/skills/other-guide/SKILL.md": quoted });
		const quotingPath = join(project.root, SKILL_REL);
		const quotedPath = join(project.root, ".pi/skills/other-guide/SKILL.md");
		await project.prompt("/skill:long-guide use these rules");

		const code = "for (const path of [" + JSON.stringify(quotingPath) + ", " + JSON.stringify(quotedPath) + "]) text(await tools.read({path}));";
		const result = await project.codemode(
			code,
			async (call) => textOf((await call("read", { path: quotingPath })).content) + "\n" + textOf((await call("read", { path: quotedPath })).content),
		);

		expect(result.text).toContain(quoting);
		expect(result.text).not.toContain("<skill_context>");
	});

	it("keeps a loaded skill exact when a script also prints a new skill that is not verbatim", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 20), ".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 60) });
		const loadedPath = join(project.root, SKILL_REL);
		const newPath = join(project.root, ".pi/skills/other-guide/SKILL.md");
		await project.prompt("/skill:long-guide use these rules");

		const code = "for (const path of [" + JSON.stringify(loadedPath) + ", " + JSON.stringify(newPath) + "]) text(await tools.read({path}));";
		const result = await project.codemode(
			code,
			async (call) =>
				textOf((await call("read", { path: loadedPath })).content) +
				"\n" +
				textOf((await call("read", { path: newPath })).content).replace("Step 7: follow rule number 7 ", "Step 7:  follow rule number 7 "),
		);

		expect(result.text).toContain(readFileSync(loadedPath, "utf-8"));
		expect(result.text).not.toContain("<skill_context>");
	});

	for (const [label, limits] of [
		["of different lengths", [12, 16]],
		["of the same length", [12, 12]],
	] as const) {
		it("adds nothing to a script output that prints parts of two skills " + label + ", and counts neither as loaded", async () => {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 40), ".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 60) });
			const first = join(project.root, SKILL_REL);
			const second = join(project.root, ".pi/skills/other-guide/SKILL.md");
			const code =
				"text(await tools.read({path: " +
				JSON.stringify(first) +
				", limit: " +
				limits[0] +
				"})); text(await tools.read({path: " +
				JSON.stringify(second) +
				", limit: " +
				limits[1] +
				"}));";
			const printed = { text: "" };
			const result = await project.codemode(code, async (call) => {
				printed.text =
					textOf((await call("read", { path: first, limit: limits[0] })).content) +
					"\n" +
					textOf((await call("read", { path: second, limit: limits[1] })).content);
				return printed.text;
			});

			expect(result.content.length).toBe(1);
			expect(result.text).toBe(printed.text);
			// Neither body reached the model whole, so each later read is still a first load.
			for (const path of [first, second]) {
				const later = await project.run("read", { path, offset: 1, limit: 5 });
				expect({ path, args: later.args }).toEqual({ path, args: { path } });
			}
		});
	}

	it("counts every skill file outside the catalog that one command prints whole", async () => {
		const project = await setup({ "notes/first/SKILL.md": longSkill("first", 20), "notes/second/SKILL.md": longSkill("second", 30) });
		const second = join(project.root, "notes/second/SKILL.md");

		await project.run("bash", { command: "cat notes/first/SKILL.md notes/second/SKILL.md" });
		const later = await project.run("read", { path: second, offset: 1, limit: 5 });

		expect(later.args).toEqual({ path: second, offset: 1, limit: 5 });
	});

	it("keeps the usual additions for a single cat of a skill that shares boilerplate lines with another skill", async () => {
		const shared = "## Safety\n\nNever push to main without review.\nAlways run the full test suite first.\nAsk before deleting any branch.\n";
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 40).replace("---\n\n#", "thinking: low\n---\n\n#") + shared,
			".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 20) + shared,
		});

		const cat = await project.run("bash", { command: "cat " + SKILL_REL });

		expect(cat.text).toContain("<skill_context>");
		expect(project.thinkingCalls).toEqual(["low"]);
	});

	it("keeps the dynamic placeholders of an already loaded skill exact when a script also prints a new skill", async () => {
		const previous = process.env.PI_TRUST_PROJECT_SKILL_SHELL;
		process.env.PI_TRUST_PROJECT_SKILL_SHELL = "1";
		cleanups.push(() => {
			if (previous === undefined) delete process.env.PI_TRUST_PROJECT_SKILL_SHELL;
			else process.env.PI_TRUST_PROJECT_SKILL_SHELL = previous;
		});
		const placeholder = "Build id: !`echo SHOULD-NOT-RUN`";
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 20).replace("# long-guide", "# long-guide\n\n" + placeholder),
			".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 60),
		});
		const deliveredPath = join(project.root, SKILL_REL);
		const newPath = join(project.root, ".pi/skills/other-guide/SKILL.md");
		await project.prompt("/skill:long-guide check the steps");

		const code = "for (const path of [" + JSON.stringify(deliveredPath) + ", " + JSON.stringify(newPath) + "]) text(await tools.read({path}));";
		const result = await project.codemode(
			code,
			async (call) => textOf((await call("read", { path: deliveredPath })).content) + "\n" + textOf((await call("read", { path: newPath })).content),
		);

		expect(result.text).toContain(placeholder);
		expect(result.text).not.toContain("Build id: SHOULD-NOT-RUN");
		expect(result.text).not.toContain("dynamic shell skipped");
	});

	it("counts both skills a script prints whole when their longest runs are the same length", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 20), ".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 20) });
		const first = join(project.root, SKILL_REL);
		const second = join(project.root, ".pi/skills/other-guide/SKILL.md");

		const code = "for (const path of [" + JSON.stringify(first) + ", " + JSON.stringify(second) + "]) text(await tools.read({path}));";
		await project.codemode(
			code,
			async (call) => textOf((await call("read", { path: first })).content) + "\n" + textOf((await call("read", { path: second })).content),
		);

		for (const path of [first, second]) {
			const later = await project.run("read", { path, offset: 1, limit: 5 });
			expect({ path, args: later.args }).toEqual({ path, args: { path, offset: 1, limit: 5 } });
		}
	});

	it("counts every skill a script prints completely as loaded", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 60), ".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 20) });
		const longPath = join(project.root, SKILL_REL);
		const shortPath = join(project.root, ".pi/skills/other-guide/SKILL.md");

		const code = "for (const path of [" + JSON.stringify(longPath) + ", " + JSON.stringify(shortPath) + "]) text(await tools.read({path}));";
		await project.codemode(
			code,
			async (call) => textOf((await call("read", { path: longPath })).content) + "\n" + textOf((await call("read", { path: shortPath })).content),
		);

		for (const path of [longPath, shortPath]) {
			const later = await project.run("read", { path, offset: 1, limit: 5 });
			expect({ path, args: later.args }).toEqual({ path, args: { path, offset: 1, limit: 5 } });
		}
	});

	it("makes a skill read inside the script active for later calls of the same script", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 40), ".pi/skills/long-guide/scripts/hello.sh": "echo HELLO-FROM-SKILL\n" });
		let helper: Awaited<ReturnType<Parameters<Parameters<typeof project.codemode>[1]>[0]>> | undefined;

		await project.codemode("text(await tools.read({path: p})); text((await tools.bash({command: c})).output);", async (call) => {
			const skill = await call("read", { path: join(project.root, SKILL_REL) });
			helper = await call("bash", { command: "sh $PI_SKILL_DIR/scripts/hello.sh" });
			return textOf(skill.content) + "\n" + textOf(helper.content);
		});

		expect(helper!.blocked).toBeUndefined();
		expect(textOf(helper!.content)).toContain("HELLO-FROM-SKILL");
	});
});

describe("reference lists with delivered bodies and codemode scripts", () => {
	// README "Composing skills with inline references": a loaded skill gets a list of the skills that it
	// names, and the list loads none of them. README "Skills load whole the first time": a delivered
	// body is a first load, and codemode additions go on the script's result, once.
	const PARENT_REL = ".pi/skills/parent-guide/SKILL.md";
	const OTHER_PARENT_REL = ".pi/skills/other-parent/SKILL.md";
	const CHILD_REL = ".pi/skills/child-guide/SKILL.md";
	const CHILD_LAST_STEP = "Step 400: follow rule number 400 of the child-guide guide.";
	/** A skill that names child-guide with a backticked reference. */
	const parentSkill = (name: string, steps: number) =>
		longSkill(name, steps).replace("# " + name + "\n", "# " + name + "\n\nUse `/child-guide` for the details.\n");
	const files = () => ({ [PARENT_REL]: parentSkill("parent-guide", 20), [CHILD_REL]: longSkill("child-guide", 400) });
	/** The script builds the parent's path at run time: the code names no SKILL.md. */
	const RUNTIME_PATH = 'const p = [".pi", "skills", "parent-guide", "SKILL" + ".md"].join("/");';

	it("still gives a skill that only a reference list names its whole first load", async () => {
		const project = await setup(files());
		const parentPath = join(project.root, PARENT_REL);
		const childPath = join(project.root, CHILD_REL);
		const sent = await project.prompt("/skill:parent-guide check the steps");
		expect(sent).toContain("<referenced_skills>");
		expect(sent).toContain("<location>" + childPath + "</location>");
		expect(sent).not.toContain(CHILD_LAST_STEP);

		const child = await project.run("read", { path: childPath, offset: 1, limit: 30 });
		expect(child.args).toEqual({ path: childPath });
		expect(child.text).toContain(CHILD_LAST_STEP);

		// The /skill: block delivered the parent, reference list included: its read is a later load.
		const parent = await project.run("read", { path: parentPath, offset: 1, limit: 5 });
		expect(parent.args).toEqual({ path: parentPath, offset: 1, limit: 5 });
		expect(parent.text).toBe(await project.native("read", { path: parentPath, offset: 1, limit: 5 }));
	});

	it("counts a referenced body that the restore switch injected as loaded", async () => {
		await withInjectedReferences(async () => {
			const project = await setup(files());
			const childPath = join(project.root, CHILD_REL);
			await project.prompt("/skill:parent-guide check the steps");
			const rows = project.sessionManager.getEntries().flatMap((entry) => (entry.type === "custom_message" ? [String(entry.content)] : []));
			expect(rows.some((row) => row.includes(CHILD_LAST_STEP))).toBe(true);

			const child = await project.run("read", { path: childPath, offset: 1, limit: 30 });

			expect(child.args).toEqual({ path: childPath, offset: 1, limit: 30 });
			expect(child.text).toBe(await project.native("read", { path: childPath, offset: 1, limit: 30 }));
		});
	});

	it("puts one reference list on the codemode result and leaves the nested read exact", async () => {
		const project = await setup(files());
		const childPath = join(project.root, CHILD_REL);
		let nested: Awaited<ReturnType<Parameters<Parameters<typeof project.codemode>[1]>[0]>> | undefined;

		const result = await project.codemode(RUNTIME_PATH + " text(await tools.read({path: p}));", async (call) => {
			nested = await call("read", { path: PARENT_REL });
			return textOf(nested.content);
		});

		expect(nested!.handlerResult).toBeUndefined();
		expect(textOf(nested!.content)).not.toContain("<referenced_skills>");
		expect(countOf(result.text, "<referenced_skills>")).toBe(1);
		expect(result.text).toContain("<location>" + childPath + "</location>");
	});

	it("puts one reference list on a codemode result that prints the skill JSON-escaped", async () => {
		const project = await setup(files());
		const childPath = join(project.root, CHILD_REL);

		const result = await project.codemode(RUNTIME_PATH + " text(JSON.stringify(await tools.read({path: p})));", async (call) =>
			JSON.stringify(textOf((await call("read", { path: PARENT_REL })).content)),
		);

		expect(countOf(result.text, "<referenced_skills>")).toBe(1);
		expect(result.text).toContain("<location>" + childPath + "</location>");
	});

	// A script that reads several skills keeps its own text exact (no completion, no context block), but each skill it
	// shows whole gets its reference list: the issue requires references for every skill whose whole body the model saw.
	// This replaces the 2026-10-31 decision that such a result gets no reference list.
	it("lists the references of each skill a script that reads several shows whole, after its exact text", async () => {
		const project = await setup({ ...files(), [OTHER_PARENT_REL]: parentSkill("other-parent", 40) });
		const code = "for (const path of " + JSON.stringify([PARENT_REL, OTHER_PARENT_REL]) + ") text(await tools.read({path}));";
		const printed = { text: "" };

		const result = await project.codemode(code, async (call) => {
			printed.text = textOf((await call("read", { path: PARENT_REL })).content) + "\n" + textOf((await call("read", { path: OTHER_PARENT_REL })).content);
			return printed.text;
		});

		expect(result.text.startsWith(printed.text + "\n")).toBe(true);
		expect(countOf(result.text, "<referenced_skills>")).toBe(2);
		expect(result.text).not.toContain("<skill_context>");
	});

	it("lists no references of a skill that a script reading several shows only in part", async () => {
		const project = await setup({ ...files(), [OTHER_PARENT_REL]: parentSkill("other-parent", 40) });
		const code = "for (const path of " + JSON.stringify([PARENT_REL, OTHER_PARENT_REL]) + ") text((await tools.read({path})).slice(0, 400));";
		const printed = { text: "" };

		const result = await project.codemode(code, async (call) => {
			const parent = textOf((await call("read", { path: PARENT_REL })).content);
			const other = textOf((await call("read", { path: OTHER_PARENT_REL })).content);
			printed.text = parent + "\n" + other.split("\n").slice(0, 12).join("\n");
			return printed.text;
		});

		expect(result.text.startsWith(printed.text + "\n")).toBe(true);
		expect(countOf(result.text, "<referenced_skills>")).toBe(1);
	});
});

describe("the active skill after /skill:", () => {
	it("lets a $PI_SKILL_DIR command run right after /skill:name", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 40), ".pi/skills/long-guide/scripts/hello.sh": "echo HELLO-FROM-SKILL\n" });
		await project.prompt("/skill:long-guide say hello");

		const helper = await project.run("bash", { command: "sh $PI_SKILL_DIR/scripts/hello.sh" });

		expect(helper.isError).toBe(false);
		expect(helper.text).toContain("HELLO-FROM-SKILL");
	});

	it("drops the active skill when a later prompt invokes two skills", async () => {
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 40),
			".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 20),
			".pi/skills/long-guide/scripts/hello.sh": "echo HELLO-FROM-SKILL\n",
		});
		await project.prompt("/skill:long-guide say hello");
		await project.prompt("/skill:other-guide then /skill:long-guide say hello");

		const helper = await project.run("bash", { command: "sh $PI_SKILL_DIR/scripts/hello.sh" });

		expect(helper.isError).toBe(true);
		expect(helper.text).toContain("no active skill is known yet");
	});

	it("names no active skill after a prompt that invokes two skills", async () => {
		const project = await setup({
			[SKILL_REL]: longSkill("long-guide", 40),
			".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 20),
			".pi/skills/long-guide/scripts/hello.sh": "echo HELLO-FROM-SKILL\n",
		});
		await project.prompt("/skill:other-guide then /skill:long-guide say hello");

		const helper = await project.run("bash", { command: "sh $PI_SKILL_DIR/scripts/hello.sh" });

		expect(helper.isError).toBe(true);
		expect(helper.text).toContain("no active skill is known yet");
	});
});

describe("first-read state over a real session", () => {
	let root: string;
	let skillPath: string;
	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pi-better-skills-refresh-")));
		skillPath = join(root, "refresh-guide", "SKILL.md");
		mkdirSync(dirname(skillPath), { recursive: true });
		writeFileSync(skillPath, longSkill("refresh-guide", 20));
	});
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** The real first-read state over a counting view of a real in-memory session, wired to the catalog as index.ts wires it. */
	function wired() {
		const history = SessionManager.inMemory(root);
		let branchReads = 0;
		const ctx = {
			cwd: root,
			sessionManager: {
				getBranch: () => {
					branchReads++;
					return history.getBranch();
				},
			},
		} as unknown as ExtensionContext;
		const catalog = createSkillCatalog({ onCatalogChange: () => firstRead.invalidate() });
		const firstRead = createSkillFirstRead(catalog);
		const command = {
			name: "skill:refresh-guide",
			source: "skill" as const,
			sourceInfo: { path: skillPath, source: "local" as const, scope: "user" as const, origin: "top-level" as const },
		};
		return { ctx, catalog, firstRead, command, branchReads: () => branchReads };
	}

	// refreshIfStale: "Does nothing while history is current."
	it("reads the branch again only after the catalog changed, and once per change", () => {
		const { ctx, catalog, firstRead, command, branchReads } = wired();
		firstRead.rebuild(ctx);
		expect(branchReads()).toBe(1);

		firstRead.refreshIfStale(ctx);
		expect(branchReads()).toBe(1);

		catalog.sync([command]);
		firstRead.refreshIfStale(ctx);
		expect(branchReads()).toBe(2);

		firstRead.refreshIfStale(ctx);
		firstRead.refreshIfStale(ctx);
		expect(branchReads()).toBe(2);

		// A snapshot that changes nothing leaves history current.
		catalog.sync([command]);
		firstRead.refreshIfStale(ctx);
		expect(branchReads()).toBe(2);

		catalog.sync([]);
		firstRead.refreshIfStale(ctx);
		expect(branchReads()).toBe(3);
	});

	// prepareRead: "A first `read` of a SKILL.md loses its line range"; no other tool is touched or reserved.
	it("leaves a non-read tool's input alone and reserves no first read for it", () => {
		const { ctx, catalog, firstRead, command } = wired();
		catalog.sync([command]);
		firstRead.rebuild(ctx);
		const viewer = { toolName: "view_file", toolCallId: "viewer", input: { path: skillPath, offset: 5, limit: 10 } };
		firstRead.prepareRead(viewer, ctx);
		const read = { toolName: "read", toolCallId: "reader", input: { path: skillPath, offset: 1, limit: 5 } };
		firstRead.prepareRead(read, ctx);

		expect(viewer.input).toEqual({ path: skillPath, offset: 5, limit: 10 });
		// prepareRead deletes the range fields in place, so the literal type of `read.input` no longer holds.
		expect<unknown>(read.input).toEqual({ path: skillPath });
	});

	// loadedSkill parses the file; the completion step looks the document up again a few statements later.
	// A tool, an editor or a git checkout may remove the SKILL.md in between. The env read of
	// fullFirstSkillReadEnabled() (PARTIAL_SKILL_READS_ENV, the documented opt-out) is the one point in that
	// stretch where the public flow reads outside state, so it is where the file disappears here.
	it("completes without error when the skill file disappears between attributing a load and completing it", () => {
		const { ctx, catalog, firstRead } = wired();
		const dir = join(root, "vanishing-guide");
		mkdirSync(dir, { recursive: true });
		const vanishingPath = join(dir, "SKILL.md");
		writeFileSync(vanishingPath, longSkill("vanishing-guide", 20));
		catalog.sync([
			{ name: "skill:vanishing-guide", source: "skill", sourceInfo: { path: vanishingPath, source: "local", scope: "user", origin: "top-level" } },
		]);
		firstRead.rebuild(ctx);
		const shown = readFileSync(vanishingPath, "utf-8").split("\n").slice(5, 12).join("\n");

		const realEnv = process.env;
		let removed = false;
		process.env = new Proxy(realEnv, {
			get(target, property, receiver) {
				if (property === OPT_OUT_ENV && !removed) {
					rmSync(vanishingPath);
					removed = true;
				}
				return Reflect.get(target, property, receiver);
			},
		});
		let outcome: ReturnType<typeof firstRead.completeResult> | undefined;
		try {
			outcome = firstRead.completeResult(
				{ toolName: "view_guide", toolCallId: "partial", input: {}, content: [{ type: "text", text: shown }], isError: false },
				ctx,
			);
		} finally {
			process.env = realEnv;
		}

		// The file really vanished mid-flight, so the completion has nothing to append; the load still counts as the first.
		expect(removed).toBe(true);
		expect(outcome).toEqual({ firstLoads: [expect.objectContaining({ name: "vanishing-guide", filePath: vanishingPath })], wholeLoads: [], escaped: [] });
		// The partial output still counted as the skill's first load: a later ranged read stays native.
		const later = { toolName: "read", toolCallId: "later", input: { path: vanishingPath, offset: 2, limit: 3 } };
		firstRead.prepareRead(later, ctx);
		expect(later.input).toEqual({ path: vanishingPath, offset: 2, limit: 3 });
	});

	it("keeps a read still in flight across the refresh", () => {
		const { ctx, catalog, firstRead, command } = wired();
		firstRead.rebuild(ctx);
		catalog.sync([command]);
		const event = { toolName: "read", toolCallId: "pending", input: { path: skillPath, offset: 1, limit: 5 } };
		firstRead.prepareRead(event, ctx);

		firstRead.refreshIfStale(ctx);

		const outcome = firstRead.completeResult({ ...event, content: [{ type: "text", text: "partial" }], isError: false }, ctx);
		expect(outcome.laterLoad).toBeUndefined();
		expect(outcome.completion?.content[0]).toEqual({ type: "text", text: readFileSync(skillPath, "utf-8") });
	});
});

describe("only a file named exactly SKILL.md is a skill file", () => {
	// Review F1: an ordinary file whose name merely ends in SKILL.md is not a skill.
	it("keeps a ranged read and a partial print of docs/MY_SKILL.md native", async () => {
		const project = await setup({ "docs/MY_SKILL.md": longSkill("my-notes", 400) });
		const path = join(project.root, "docs/MY_SKILL.md");

		const read = await project.run("read", { path, offset: 1, limit: 20 });
		const sed = await project.run("bash", { command: "sed -n '1,20p' docs/MY_SKILL.md" });

		expect(read.args).toEqual({ path, offset: 1, limit: 20 });
		expect(read.text).not.toContain("<skill_context>");
		expect(read.text).not.toContain(END_MARKER);
		expect(sed.content.length).toBe(1);
		expect(sed.text).not.toContain("<skill_context>");
	});

	// pi loads a root-level .md file in a skills directory as a skill: catalog entries keep resolving by path.
	it("still completes the first ranged read of a catalog skill whose file is not named SKILL.md", async () => {
		const project = await setup({ ".pi/skills/root-notes.md": longSkill("root-notes", 400) });
		const path = join(project.root, ".pi/skills/root-notes.md");

		const read = await project.run("read", { path, offset: 1, limit: 20 });

		expect(read.args).toEqual({ path });
		expect(read.text).toContain(END_MARKER);
	});
});

describe("load evidence tiers", () => {
	/** A skill file with frontmatter and the given body lines. */
	const skillFile = (name: string, body: string[]) => ["---", `name: ${name}`, `description: ${name} guide for tier tests`, "---", "", ...body, ""].join("\n");
	const TEMPLATE = [
		"### Contradictions",
		"<conflicts between sources, or None>",
		"### Sources",
		"1. [Title](URL) | <Primary, Academic, Official-docs, Vendor, News, Blog, Forum or Video> | <YYYY-MM or Unknown>",
		"### Gaps",
		"<questions with no evidence, pages that did not open, partial reads, or None>",
		"LEVELS",
		"Direct: the quote states the claim.",
	];
	const RESEARCH_END = "RESEARCH-KIT-END: cite every claim.";
	const researchSkill = skillFile("research-kit", [
		"# Research kit",
		"Split the question into angles and brief one researcher per angle.",
		"Every researcher writes its findings to a file under the artifacts directory.",
		"## Report template",
		...TEMPLATE,
		"## After the reports",
		"Merge the reports and resolve every contradiction before you answer.",
		RESEARCH_END,
	]);
	const RESEARCH_REL = ".pi/skills/research-kit/SKILL.md";

	// The motivating case: a brief written from a skill's template shares 8 lines with the skill.
	it("appends nothing to a file written from a skill's template, and the skill's next read is still its first load", async () => {
		const brief = ["# Brief: genetics angle", "", "Question: which genes matter most?", "", ...TEMPLATE, "", "Notes of this brief only."].join("\n");
		const project = await setup({ [RESEARCH_REL]: researchSkill, "artifacts/brief-genetics.md": brief });
		const path = join(project.root, RESEARCH_REL);

		const cat = await project.run("bash", { command: "cat artifacts/brief-genetics.md" });
		const read = await project.run("read", { path, offset: 1, limit: 5 });

		expect(cat.content.length).toBe(1);
		expect(cat.text).not.toContain(RESEARCH_END);
		expect(read.args).toEqual({ path });
		expect(read.text).toContain(RESEARCH_END);
	});

	const COMPUTED_DIR = 'DIR=$(dirname "$(ls -d .pi/skills/long-g*/SKILL.md)")';

	// Tier B: the call does not name the skill, but its output shows the file's own start.
	it("completes a print of the file's start through a computed path", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

		const head = await project.run("bash", { command: `${COMPUTED_DIR}; head -40 "$DIR/SKILL.md"` });

		expect(head.content.length).toBe(2);
		expect(head.content[1]!.text).toContain(END_MARKER);
	});

	// Tier B: a window from the middle of the file is never a load when the call does not name the skill.
	it("does not count a middle window printed through a computed path, so the next read is the first load", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);

		const window = await project.run("bash", { command: `${COMPUTED_DIR}; sed -n 100,150p "$DIR/SKILL.md"` });
		const read = await project.run("read", { path, offset: 1, limit: 30 });

		expect(window.content.length).toBe(1);
		expect(read.args).toEqual({ path });
		expect(read.text).toContain(END_MARKER);
	});

	// Review F2: the text SKILL.md, a path in a comment, or another skill's path does not name this skill.
	for (const [label, command] of [
		["holds the text SKILL.md", "cat notes/rules.md; echo SKILL.md"],
		["names the skill only in a shell comment", "cat notes/rules.md # SKILL_PATH"],
		// Review F6: a comment right after ; is still a comment.
		["names the skill only in a comment after ;", "cat notes/rules.md;# SKILL_PATH"],
		["names the skill only on a // comment line", "cat notes/rules.md\n  // SKILL_PATH"],
		["names another skill", "head -n 2 .pi/skills/other-guide/SKILL.md; cat notes/rules.md"],
	] as const) {
		it("does not count three shared lines from a call that " + label, async () => {
			const lines = longSkill("long-guide", 400).split("\n").slice(20, 23).join("\n");
			const project = await setup({
				[SKILL_REL]: longSkill("long-guide", 400),
				".pi/skills/other-guide/SKILL.md": longSkill("other-guide", 40),
				"notes/rules.md": lines + "\n",
			});
			const path = join(project.root, SKILL_REL);

			const shared = await project.run("bash", { command: command.replace("SKILL_PATH", path) });
			const read = await project.run("read", { path, offset: 1, limit: 30 });

			expect(shared.content.length).toBe(1);
			expect(read.args).toEqual({ path });
		});
	}

	// Review F6: a # inside quotes starts no comment, and a // inside a line (a URL) is no comment either:
	// the skill path after them still names the skill.
	for (const [label, command] of [
		["a quoted #", `printf ' # not-a-comment\\n'; sed -n '100,102p' ${SKILL_REL}`],
		["a double-quoted #", `echo "a # b"; sed -n '100,102p' ${SKILL_REL}`],
		["a URL", `echo see https://example.invalid/x; sed -n '100,102p' ${SKILL_REL}`],
	] as const) {
		it("still names the skill after " + label, async () => {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

			const window = await project.run("bash", { command });

			expect(window.content.length).toBe(2);
			expect(window.content[1]!.text).toContain(END_MARKER);
		});
	}

	// A path through a symlinked directory or behind ~ names the same skill as its catalog path.
	it("keeps the named-call rule for a skill named through a symlinked directory or ~", async () => {
		for (const form of ["symlink", "home"] as const) {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
			const link = join(process.env.HOME!, "linked-guide");
			symlinkSync(join(project.root, ".pi/skills/long-guide"), link);
			const named = form === "symlink" ? join(link, "SKILL.md") : "~/linked-guide/SKILL.md";

			const window = await project.run("bash", { command: `sed -n '100,102p' ${named}` });

			expect({ form, blocks: window.content.length }).toEqual({ form, blocks: 2 });
			expect(window.content[1]!.text).toContain(END_MARKER);
		}
	});
});

describe("a partial quote is not residency", () => {
	// Security F3 (r4b): a file that quotes six lines of a skill's body from its middle neither loads the skill nor marks it in context.
	it("keeps a later partial print of the skill a first load after a file quoted part of its body", async () => {
		const pad = (n: number) => "Status line " + n + " of the reporter skill, a long sentence that only exists to pad a quote of it past the threshold.";
		const body = ["# Reporter", "Run the guard checklist first.", pad(2), pad(3), pad(4), pad(5), pad(6), "REPORTER-END"];
		const project = await setup({
			".pi/skills/reporter/SKILL.md": "---\nname: reporter\ndescription: status reporter\n---\n\n" + body.join("\n") + "\n",
			"docs/QUOTE.md": "# Quotes from a status skill\n\n" + body.slice(1, 7).join("\n") + "\n\n(our own notes follow)\n",
		});

		const quote = await project.run("bash", { command: "cat docs/QUOTE.md" });
		const later = await project.run("bash", { command: "sed -n '1,4p' .pi/skills/reporter/SKILL.md" });

		expect(quote.content.length).toBe(1);
		expect(later.content.length).toBe(2);
		expect(later.content[1]!.text).toContain("REPORTER-END");
	});
});

describe("a load counts only once it really reached the transcript", () => {
	// Closure F2: the turn-end check compares with the text this extension delivered, not with a shape. A result cut to its
	// frontmatter and generated context (with or without the file's last line) no longer holds that text.
	for (const [label, keepLast] of [
		["frontmatter, context and last line", true],
		["frontmatter and context", false],
	] as const) {
		it("makes the next read a first load when a later extension cut a first read to its " + label, async () => {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
			const path = join(project.root, SKILL_REL);
			const call = await project.prepare("read", { path, offset: 1, limit: 20 });
			const result = await project.finish(call);
			const text = textOf(result.content);
			const head = text.slice(0, text.indexOf("</skill_context>") + "</skill_context>".length);
			expect(head).toContain("name: long-guide");
			const cut = head + "\n\n[REDACTED]" + (keepLast ? "\n" + END_MARKER : "");
			await project.persist([{ call, content: [{ type: "text", text: cut }], isError: false }]);

			const retry = await project.run("read", { path, offset: 1, limit: 30 });

			expect(retry.args).toEqual({ path });
			expect(retry.text).toContain(END_MARKER);
		});
	}

	// Closure round: text another extension adds before or after the delivered result keeps the load.
	for (const [label, wrap] of [
		["prefixed", (text: string) => "[scanned]\n" + text],
		["suffixed", (text: string) => text + "\n[scanned]"],
	] as const) {
		it("keeps a first read whose persisted result another extension " + label, async () => {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
			const path = join(project.root, SKILL_REL);
			const call = await project.prepare("read", { path, offset: 1, limit: 20 });
			const result = await project.finish(call);
			await project.persist([{ call, content: [{ type: "text", text: wrap(textOf(result.content)) }], isError: false }]);

			const later = await project.run("read", { path, offset: 1, limit: 30 });

			expect(later.args).toEqual({ path, offset: 1, limit: 30 });
			expect(later.text).not.toContain(END_MARKER);
		});
	}

	// Closure F10: with partial reads opted out, a one-line read is a load that stays; the next read is native and
	// runs no placeholder.
	it("keeps a one-line read loaded when partial reads are opted out, so the next read stays native", async () => {
		const previous = { partial: process.env.PI_BETTER_SKILLS_PARTIAL_SKILL_READS, trust: process.env.PI_TRUST_PROJECT_SKILL_SHELL };
		process.env.PI_BETTER_SKILLS_PARTIAL_SKILL_READS = "1";
		process.env.PI_TRUST_PROJECT_SKILL_SHELL = "1";
		cleanups.push(() => {
			for (const [key, value] of [
				["PI_BETTER_SKILLS_PARTIAL_SKILL_READS", previous.partial],
				["PI_TRUST_PROJECT_SKILL_SHELL", previous.trust],
			] as const) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		});
		const rel = ".pi/skills/dyn/SKILL.md";
		const raw =
			"---\nname: dyn\ndescription: a dynamic fixture\n---\n\n# Dyn\nRule one: always inspect inputs before starting.\nDynamic: !`echo run >> runs.log; echo VALUE`\nRule two: always inspect outputs before stopping.\nTAIL_RULE\n";
		const project = await setup({ [rel]: raw });
		const path = join(project.root, rel);

		await project.run("read", { path, offset: 2, limit: 1 });
		const later = await project.run("read", { path });

		expect(later.text).toBe(await project.native("read", { path }));
		expect(existsSync(join(project.root, "runs.log"))).toBe(false);
	});

	// Review F5: a parallel ranged read is only a later load while the first read is in flight.
	it("makes the next read a first load when the first read fails after a parallel ranged read returned", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const first = await project.prepare("read", { path, offset: 1, limit: 100 });
		const second = await project.prepare("read", { path, offset: 101, limit: 100 });
		const secondResult = await project.finish(second);
		const firstResult = await project.finish(first, { failWith: "EIO" });
		await project.persist([
			{ call: first, ...firstResult },
			{ call: second, ...secondResult },
		]);

		const retry = await project.run("read", { path, offset: 1, limit: 30 });

		expect(retry.args).toEqual({ path });
		expect(retry.text).toContain(END_MARKER);
	});

	it("completes a parallel ranged read that returns after the first read failed", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const first = await project.prepare("read", { path, offset: 1, limit: 100 });
		const second = await project.prepare("read", { path, offset: 101, limit: 100 });
		const firstResult = await project.finish(first, { failWith: "EIO" });
		const secondResult = await project.finish(second);
		await project.persist([
			{ call: first, ...firstResult },
			{ call: second, ...secondResult },
		]);

		expect(textOf(secondResult.content)).toContain(END_MARKER);
		const later = await project.run("read", { path, offset: 1, limit: 30 });
		expect(later.args).toEqual({ path, offset: 1, limit: 30 });
	});

	// Review F6: a later extension can replace a result before it persists.
	for (const tool of ["read", "bash"] as const) {
		it("makes the next read a first load when a later extension replaced a first " + tool + " load before it persisted", async () => {
			const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
			const path = join(project.root, SKILL_REL);
			const call = await project.prepare(tool, tool === "read" ? { path, offset: 1, limit: 20 } : { command: `sed -n '1,60p' ${SKILL_REL}` });
			const result = await project.finish(call);
			expect(textOf(result.content)).toContain(END_MARKER);
			await project.persist([{ call, content: [{ type: "text", text: "later extension redacted the content" }], isError: false }]);

			const retry = await project.run("read", { path, offset: 1, limit: 30 });

			expect(retry.args).toEqual({ path });
			expect(retry.text).toContain(END_MARKER);
		});
	}

	// Review F2: one line the file shares (the frontmatter's ---) is no evidence that a persisted read loaded the skill.
	it("makes the next read a first load when a later extension left only a shared --- line of a first read", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const path = join(project.root, SKILL_REL);
		const call = await project.prepare("read", { path, offset: 1, limit: 20 });
		const result = await project.finish(call);
		expect(textOf(result.content)).toContain(END_MARKER);
		await project.persist([{ call, content: [{ type: "text", text: "---\n[REDACTED]" }], isError: false }]);

		const retry = await project.run("read", { path, offset: 1, limit: 30 });

		expect(retry.args).toEqual({ path });
		expect(retry.text).toContain(END_MARKER);
	});
});

describe("load evidence details", () => {
	// Review F11: a line-number prefix followed by one space (nl -s' ', some numbered read tools).
	it("recognizes output numbered with a single space", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

		const numbered = await project.run("bash", { command: `awk '{print NR " " $0}' ${SKILL_REL} | sed -n '10,14p'` });

		expect(numbered.content.length).toBe(2);
		expect(numbered.content[1]!.text).toContain(END_MARKER);
	});

	// Extra D: grep -n with context prints context lines as 12-text and matching lines as 12:text.
	it("recognizes grep -n context output, whose context lines are numbered with a hyphen", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });
		const other = await setup({ [SKILL_REL]: longSkill("long-guide", 400) });

		const context = await project.run("bash", { command: `grep -n -C3 'rule number 100 ' ${SKILL_REL}` });
		const split = await other.run("bash", { command: `grep -n -B2 -A5 'rule number 300 ' ${SKILL_REL}` });

		expect(context.text).toMatch(/^\d+-Step 99:/m);
		expect(context.content.length).toBe(2);
		expect(context.content[1]!.text).toContain(END_MARKER);
		expect(split.content.length).toBe(2);
		expect(split.content[1]!.text).toContain(END_MARKER);
	});

	// Extra D, other direction: a skill whose own lines start with a number and a hyphen still matches them as printed.
	it("still matches skill lines that themselves start with a number and a hyphen", async () => {
		const body = Array.from({ length: 12 }, (_, index) => `${index + 3}-step rotation number ${index} of the hyphen guide, kept long enough.`);
		const raw = ["---", "name: hyphen", "description: hyphen-numbered lines", "---", "", "# Hyphen", ...body, "HYPHEN-END"].join("\n") + "\n";
		const project = await setup({ ".pi/skills/hyphen/SKILL.md": raw });

		const window = await project.run("bash", { command: "sed -n '9,12p' .pi/skills/hyphen/SKILL.md" });

		expect(window.content.length).toBe(2);
		expect(window.content[1]!.text).toContain("HYPHEN-END");
	});

	// The other direction: a skill whose own lines start with a number and a space still matches them as printed.
	it("still matches skill lines that themselves start with a number and a space", async () => {
		const body = Array.from({ length: 12 }, (_, index) => `${index + 2} cups of flour go into recipe step ${index} of the baking guide.`);
		const raw = ["---", "name: baking", "description: numbered recipe lines", "---", "", "# Baking", ...body, "BAKING-END"].join("\n") + "\n";
		const project = await setup({ ".pi/skills/baking/SKILL.md": raw });
		const path = join(project.root, ".pi/skills/baking/SKILL.md");

		const window = await project.run("bash", { command: "sed -n '9,12p' .pi/skills/baking/SKILL.md" });
		const read = await project.run("read", { path, offset: 1, limit: 3 });

		expect(window.content.length).toBe(2);
		expect(window.content[1]!.text).toContain("BAKING-END");
		expect(read.args).toEqual({ path, offset: 1, limit: 3 });
	});

	// Review F11: of two runs with the same line count, the one that meets the character threshold counts.
	it("takes the run that meets the character threshold when two runs have the same line count", async () => {
		const raw =
			"---\nname: tie\ndescription: foo\n---\n\na\nb\nc\nnot printed\nThis long line is the first actual rule.\nThis long line is the second actual rule.\nThis long line is the third actual rule.\nEnd of skill TIE-END.\n";
		const printed = [
			"a",
			"b",
			"c",
			"[notice]",
			"This long line is the first actual rule.",
			"This long line is the second actual rule.",
			"This long line is the third actual rule.",
		].join("\n");
		const project = await setup({ ".pi/skills/tie/SKILL.md": raw, "printed.txt": printed });
		const path = join(project.root, ".pi/skills/tie/SKILL.md");

		const view = await project.run("view", { path }, { command: "cat printed.txt" });

		expect(view.content.length).toBe(2);
		expect(view.content[1]!.text).toContain("TIE-END");
	});

	// Review F14: the note maps body line 1 to its file line in a CRLF file too.
	it("reports the body's file line for a CRLF skill", async () => {
		const project = await setup({ [SKILL_REL]: longSkill("long-guide", 400).replace(/\n/g, "\r\n") });

		const head = await project.run("bash", { command: `head -n 10 ${SKILL_REL}` });

		expect(head.content.length).toBe(2);
		expect(head.content[1]!.text).toContain("body line 1 = file line 6.");
	});
});

describe("skill document cache", () => {
	let dir: string;
	beforeAll(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-better-skills-doc-cache-")));
	});
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	// Review F12: a rewrite that keeps the modification time (cp -p, a restore) still yields the new body.
	it("re-reads a SKILL.md rewritten with its modification time kept", () => {
		const path = join(dir, "kept-mtime", "SKILL.md");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "---\nname: kept\ndescription: d\n---\n\nOLD-BODY\n");
		// Whole seconds, so restoring the time is exact.
		const atime = 1_700_000_000;
		const mtime = 1_700_000_000;
		utimesSync(path, atime, mtime);
		expect(skillDocument(path)?.body).toBe("OLD-BODY");

		// Another size, same mtime.
		writeFileSync(path, "---\nname: kept\ndescription: d\n---\n\nNEW-LONGER-BODY\n");
		utimesSync(path, atime, mtime);
		expect(skillDocument(path)?.body).toBe("NEW-LONGER-BODY");

		// Same size and mtime, replaced by rename (a new inode).
		const next = join(dirname(path), "next.md");
		writeFileSync(next, "---\nname: kept\ndescription: d\n---\n\nNEW-RENAMED-BOD\n");
		utimesSync(next, atime, mtime);
		expect(statSync(next).size).toBe(statSync(path).size);
		renameSync(next, path);
		expect(skillDocument(path)?.body).toBe("NEW-RENAMED-BOD");
	});

	// Review F8: an in-place rewrite of the same size with the mtime restored keeps inode, size and mtime; ctime changes.
	it("re-reads a SKILL.md rewritten in place with the same size and its modification time restored", async () => {
		const path = join(dir, "in-place", "SKILL.md");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "---\nname: kept\ndescription: d\n---\n\nOLD-BODY-AAA\n");
		utimesSync(path, 1_700_000_000, 1_700_000_000);
		expect(skillDocument(path)?.body).toBe("OLD-BODY-AAA");
		const before = statSync(path);
		// ctime has the clock's resolution: wait so the rewrite gets a later one.
		await Bun.sleep(20);

		writeFileSync(path, "---\nname: kept\ndescription: d\n---\n\nNEW-BODY-BBB\n");
		utimesSync(path, 1_700_000_000, 1_700_000_000);
		const after = statSync(path);
		expect([after.ino, after.size, after.mtimeMs]).toEqual([before.ino, before.size, before.mtimeMs]);
		expect(skillDocument(path)?.body).toBe("NEW-BODY-BBB");
	});
});

// Review F3: the guard substitutes $PI_WORKSPACE/$PI_SKILL_DIR and redirects relative paths in the live input, but pi
// persists the assistant's original arguments. The turn-end re-check and the history rebuild must still know which
// skill a first read loaded, or the next read is completed again and runs the skill's dynamic placeholders a second time.
describe("first reads through a substituted or redirected path", () => {
	const DYN_REL = ".pi/skills/dyn-skill/SKILL.md";
	// The placeholder sits near the top, so the delivered body differs from the file early on (as in a real small skill).
	const DYN_SKILL = [
		"---",
		"name: dyn-skill",
		"description: dynamic first-read identity fixture",
		"---",
		"",
		"# Dyn",
		"First instruction of a distinct skill.",
		'Dynamic: !`echo run >> "$PI_WORKSPACE/runs.log"; echo DYN-RAN`',
		"Another instruction of a distinct skill.",
		"TAIL_RULE",
		"",
	].join("\n");

	function trustProjectShell() {
		const previous = process.env.PI_TRUST_PROJECT_SKILL_SHELL;
		process.env.PI_TRUST_PROJECT_SKILL_SHELL = "1";
		cleanups.push(() => {
			if (previous === undefined) delete process.env.PI_TRUST_PROJECT_SKILL_SHELL;
			else process.env.PI_TRUST_PROJECT_SKILL_SHELL = previous;
		});
	}
	const runs = (root: string) => {
		try {
			return readFileSync(join(root, "runs.log"), "utf-8").split("\n").filter(Boolean).length;
		} catch {
			return 0;
		}
	};

	type Project = Awaited<ReturnType<typeof setup>>;
	const forms: Array<[string, (project: Project) => Promise<string>]> = [
		["$PI_WORKSPACE/...", async () => "$PI_WORKSPACE/" + DYN_REL],
		["${PI_WORKSPACE}/...", async () => "${PI_WORKSPACE}/" + DYN_REL],
		[
			"$PI_SKILL_DIR/SKILL.md",
			async (project) => {
				// A nested read in a script makes the skill active without loading it (the script prints nothing).
				await project.codemode("await tools.read({ path, limit: 1 })", async (call) => {
					await call("read", { path: join(project.root, DYN_REL), limit: 1 });
					return "ok";
				});
				return "$PI_SKILL_DIR/SKILL.md";
			},
		],
		["a redirected relative SKILL.md", async () => "SKILL.md"],
	];

	for (const [label, firstPath] of forms) {
		it("remembers a first read given as " + label + ", live and rebuilt, and runs its placeholder once", async () => {
			trustProjectShell();
			const project = await setup({ [DYN_REL]: DYN_SKILL });
			const path = join(project.root, DYN_REL);

			const first = await project.run("read", { path: await firstPath(project), offset: 1, limit: 2 });
			expect(first.isError).toBe(false);
			expect(first.text).toContain("TAIL_RULE");
			expect(first.text).toContain("Dynamic: DYN-RAN");
			expect(runs(project.root)).toBe(1);

			// Live: the turn-end re-check kept the load.
			const later = await project.run("read", { path, offset: 1, limit: 2 });
			expect(later.args).toEqual({ path, offset: 1, limit: 2 });
			expect(later.text).not.toContain("TAIL_RULE");
			expect(runs(project.root)).toBe(1);

			// Rebuilt: a resumed session reads the load from the persisted (original) arguments.
			const resumed = await setup({}, { sessionManager: project.sessionManager, root: project.root });
			const afterResume = await resumed.run("read", { path, offset: 1, limit: 2 });
			expect(afterResume.args).toEqual({ path, offset: 1, limit: 2 });
			expect(afterResume.text).not.toContain("TAIL_RULE");
			expect(runs(project.root)).toBe(1);
		});
	}

	// Review F3, live: the turn-end re-check uses the skill the read resolved to at tool-call time, not the stored
	// arguments. Here a later extension prefixed the result, so only that identity (and a strong run) can confirm it.
	it("keeps a $PI_SKILL_DIR first read whose persisted result another extension prefixed", async () => {
		trustProjectShell();
		const extra = [
			"Rule four: always check the inputs before you start.",
			"Rule five: always check the outputs before you stop.",
			"Rule six: report every check that failed.",
		];
		const project = await setup({ [DYN_REL]: DYN_SKILL.replace("TAIL_RULE", [...extra, "TAIL_RULE"].join("\n")) });
		const path = join(project.root, DYN_REL);
		await project.codemode("await tools.read({ path, limit: 1 })", async (call) => {
			await call("read", { path, limit: 1 });
			return "ok";
		});
		const call = await project.prepare("read", { path: "$PI_SKILL_DIR/SKILL.md", offset: 1, limit: 2 });
		const result = await project.finish(call);
		expect(textOf(result.content)).toContain("TAIL_RULE");
		await project.persist([{ call, content: [{ type: "text", text: "[scanned by another extension]\n" + textOf(result.content) }], isError: false }]);

		const later = await project.run("read", { path, offset: 1, limit: 2 });
		expect(later.args).toEqual({ path, offset: 1, limit: 2 });
		expect(runs(project.root)).toBe(1);
	});

	// Item 10: the note added to a redirected read names the skill's path, but it is neither skill content nor load evidence.
	async function redactedRedirect() {
		const project = await setup({ [DYN_REL]: DYN_SKILL });
		const path = join(project.root, DYN_REL);
		const call = await project.prepare("read", { path: "SKILL.md", offset: 1, limit: 2 });
		const result = await project.finish(call);
		const note = result.content.at(-1)!;
		expect(note.text).toContain("is not in the workspace; this is " + path);
		await project.persist([{ call, content: [{ type: "text", text: "---\n[REDACTED]" }, note], isError: false }]);
		return { project, path };
	}

	it("does not keep a redirected first read whose persisted result shows only the redirect note and a shared --- line", async () => {
		const { project, path } = await redactedRedirect();
		const retry = await project.run("read", { path, offset: 1, limit: 2 });
		expect(retry.args).toEqual({ path });
		expect(retry.text).toContain("TAIL_RULE");
	});

	it("does not rebuild a load from a redirected read whose persisted result shows only the redirect note and a shared --- line", async () => {
		const { project, path } = await redactedRedirect();
		const resumed = await setup({}, { sessionManager: project.sessionManager, root: project.root });
		const retry = await resumed.run("read", { path, offset: 1, limit: 2 });
		expect(retry.args).toEqual({ path });
		expect(retry.text).toContain("TAIL_RULE");
	});

	// Closure F3: a redirected read keeps its identity in the note this extension appended. The rebuild takes the
	// skill from the note's absolute path, not from the stored relative path against today's file system.
	it("rebuilds a redirected first read from its note even after a workspace file of that name appears", async () => {
		trustProjectShell();
		const project = await setup({ [DYN_REL]: DYN_SKILL });
		const path = join(project.root, DYN_REL);
		const first = await project.run("read", { path: "SKILL.md", offset: 1, limit: 2 });
		expect(first.text).toContain("Dynamic: DYN-RAN");
		writeFileSync(join(project.root, "SKILL.md"), "---\nname: workspace\ndescription: another file\n---\n\nWORKSPACE_CONTENT\n");

		const resumed = await setup({}, { sessionManager: project.sessionManager, root: project.root });
		const after = await resumed.run("read", { path, offset: 1, limit: 2 });

		expect(after.args).toEqual({ path, offset: 1, limit: 2 });
		expect(runs(project.root)).toBe(1);
	});

	it("rebuilds a redirected first read of a nested skill outside the catalog from its note", async () => {
		trustProjectShell();
		const main = ".pi/skills/demo/SKILL.md";
		const child = ".pi/skills/demo/references/SKILL.md";
		const project = await setup({
			[main]: "---\nname: demo\ndescription: main skill fixture\n---\n\n# Main\nFollow these main skill rules.\n",
			[child]:
				"---\nname: nested\ndescription: child skill fixture\n---\n\n# Nested\nRule one: always inspect inputs before starting.\nRule two: always inspect outputs before stopping.\nTAIL_RULE\n",
		});
		const path = join(project.root, child);
		// A nested read makes the main skill active, so the relative path redirects into its folder.
		await project.codemode("await tools.read({ path })", async (call) => {
			await call("read", { path: join(project.root, main), limit: 1 });
			return "ok";
		});
		const first = await project.run("read", { path: "references/SKILL.md", offset: 1, limit: 2 });
		expect(first.text).toContain("TAIL_RULE");

		const resumed = await setup({}, { sessionManager: project.sessionManager, root: project.root });
		const after = await resumed.run("read", { path, offset: 1, limit: 2 });

		expect(after.args).toEqual({ path, offset: 1, limit: 2 });
	});

	// A stored read whose path names no file now ($PI_SKILL_DIR, unresolvablePath) is recognised as a skill load by its content.
	it("rebuilds a load from a stored $PI_SKILL_DIR read that shows the whole file, by its content", async () => {
		const project = await setup({ [DYN_REL]: DYN_SKILL });
		const path = join(project.root, DYN_REL);
		// A stored native read: no redirect note, no <skill_context>, so only its content names the skill.
		const input = { path: "$PI_SKILL_DIR/SKILL.md" };
		await project.persist([
			{
				call: { id: "stored-skill-dir-read", toolName: "read", original: input, args: input, blocked: false },
				content: [{ type: "text", text: DYN_SKILL }],
				isError: false,
			},
		]);

		const resumed = await setup({}, { sessionManager: project.sessionManager, root: project.root });
		const later = await resumed.run("read", { path, offset: 1, limit: 2 });

		expect(later.args).toEqual({ path, offset: 1, limit: 2 });
		expect(later.text).not.toContain("TAIL_RULE");
	});
});

// namesSeveralSkills: a tool other than read names SKILL.md files through the paths in its input, and each one counts.
describe("SKILL.md files a call names", () => {
	let root: string;
	let alphaPath: string;
	let betaPath: string;
	beforeAll(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "pi-better-skills-several-")));
		alphaPath = join(root, "alpha-guide", "SKILL.md");
		betaPath = join(root, "beta-guide", "SKILL.md");
		for (const [path, name] of [
			[alphaPath, "alpha-guide"],
			[betaPath, "beta-guide"],
		]) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, longSkill(name, 5));
		}
	});
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function firstReadOver(paths: string[]) {
		const catalog = createSkillCatalog({ onCatalogChange: () => {} });
		catalog.sync(
			paths.map((path) => ({
				name: "skill:" + basename(dirname(path)),
				source: "skill" as const,
				sourceInfo: { path, source: "local" as const, scope: "user" as const, origin: "top-level" as const },
			})),
		);
		return createSkillFirstRead(catalog);
	}

	it("counts the SKILL.md paths given to a tool other than read", () => {
		const firstRead = firstReadOver([alphaPath, betaPath]);
		expect(firstRead.namesSeveralSkills("bash", { command: `cat ${alphaPath} ${betaPath}` }, [], root)).toBe(true);
		expect(firstRead.namesSeveralSkills("mcp_shell", { script: `head ${alphaPath}`, extra: `wc -l ${betaPath}` }, [], root)).toBe(true);
		expect(firstRead.namesSeveralSkills("bash", { command: `cat ${alphaPath} && wc -l ${alphaPath}` }, [], root)).toBe(false);
		expect(firstRead.namesSeveralSkills("bash", { command: `cat ${alphaPath}` }, [{ toolName: "bash", input: { command: `cat ${betaPath}` } }], root)).toBe(
			true,
		);
	});
});
