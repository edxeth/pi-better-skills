import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createEventBus, SessionManager } from "@earendil-works/pi-coding-agent";
import { withEnv } from "./support/env";
import { loadSkillCommands } from "./support/skill-commands";

/**
 * README "Model and thinking overrides": which skills may switch the model and
 * thinking level, where the values come from, and what agent_end restores.
 * The fake pi keeps its model and thinking level like pi does: setModel
 * changes the current model before it resolves, getThinkingLevel returns the
 * level last set.
 */

type TextBlock = { type: "text"; text: string };
type ModelRef = { provider: string; id: string };
type Handler = (event: unknown, ctx: unknown) => unknown;

const ORIGINAL: ModelRef = { provider: "zai", id: "glm-original" };

function skillFile(
	name: string,
	fields: string,
	body = `Body of the ${name} skill: follow these rules carefully, one after the other, until the task is done.`,
): string {
	return `---\nname: ${name}\ndescription: ${name} fixture\n${fields}---\n\n${body}\n`;
}

type Options = {
	/** setModel waits for this before it resolves (after it changed the model, like pi's model_select). */
	setModelGate?: () => Promise<void>;
	/** setModel reports failure and changes nothing. */
	failSetModel?: boolean;
	/** The thinking level pi applies when it switches to this model id (its default level). */
	defaultThinking?: Record<string, string>;
};

async function setup(files: Record<string, string>, options: Options = {}) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pbs-overrides-")));
	mkdirSync(join(root, ".git"));
	for (const [relative, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, relative)), { recursive: true });
		writeFileSync(join(root, relative), content);
	}
	const homeDir = mkdtempSync(join(tmpdir(), "pbs-overrides-home-"));
	const previousHome = process.env.HOME;
	process.env.HOME = homeDir;
	const commands = await loadSkillCommands(root);
	const handlers = new Map<string, Handler[]>();
	const state = { model: { ...ORIGINAL } as ModelRef, thinking: "off" };
	const calls: string[] = [];
	const ctx = {
		cwd: root,
		hasUI: false,
		isProjectTrusted: () => true,
		sessionManager: SessionManager.inMemory(root),
		get model() {
			return state.model;
		},
		modelRegistry: {
			find: (provider: string, id: string) => ({ provider, id, contextWindow: 1_000_000 }),
			hasConfiguredAuth: () => true,
		},
		getContextUsage: () => ({ tokens: 100 }),
		getSystemPrompt: () => "",
		isIdle: () => true,
	};
	const pi = {
		events: createEventBus(),
		on: (event: string, handler: Handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerMessageRenderer: () => {},
		getCommands: () => commands,
		sendMessage: () => {},
		setModel: async (model: ModelRef) => {
			calls.push(`model:${model.id}`);
			if (options.failSetModel) return false;
			state.model = { provider: model.provider, id: model.id };
			const level = options.defaultThinking?.[model.id];
			if (level !== undefined) state.thinking = level;
			await options.setModelGate?.();
			return true;
		},
		getThinkingLevel: () => state.thinking,
		setThinkingLevel: (level: string) => {
			calls.push(`thinking:${level}`);
			state.thinking = level;
		},
	};
	const extension = (await import("../src/index")).default;
	(extension as (pi: unknown) => void)(pi);
	const emit = async (event: string, payload: unknown) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = await handler(payload, ctx);
		return result;
	};
	await emit("session_start", {});
	let nextId = 0;
	return {
		root,
		state,
		calls,
		emit,
		/** A successful tool result: the model read or printed this output. */
		result: (toolName: string, input: Record<string, unknown>, text: string) =>
			emit("tool_result", {
				type: "tool_result",
				toolCallId: `call-${++nextId}`,
				toolName,
				input,
				content: [{ type: "text", text }] as TextBlock[],
				isError: false,
			}),
		cleanup: () => {
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			rmSync(root, { recursive: true, force: true });
			rmSync(homeDir, { recursive: true, force: true });
		},
	};
}

const ALPHA = ".pi/skills/alpha/SKILL.md";
const BETA = ".pi/skills/beta/SKILL.md";

describe("thinking levels", () => {
	// pi 1.7.0 ModelThinkingLevel includes "max"; pi clamps a level the model lacks.
	it("accepts thinking: max and restores the previous level at agent_end", async () => {
		const text = skillFile("alpha", "thinking: max\n");
		const p = await setup({ [ALPHA]: text });
		try {
			await p.result("read", { path: join(p.root, ALPHA) }, text);
			expect(p.state.thinking).toBe("max");
			await p.emit("agent_end", {});
			expect(p.calls).toEqual(["thinking:max", "thinking:off"]);
		} finally {
			p.cleanup();
		}
	});
});

// Review F7: the extension owns the thinking level only while it equals the value the extension last set
// (or its own model switch produced). A level the user picked in between stays the user's.
describe("thinking ownership across a later model-only override", () => {
	const LOW = skillFile("beta", "thinking: low\n");
	const MODEL_ONLY = skillFile("gamma", "model: zai/glm-target\n");
	const GAMMA = ".pi/skills/gamma/SKILL.md";

	for (const [label, defaultThinking] of [
		["leaves the level unchanged", {}],
		["applies its default level", { "glm-target": "medium" }],
	] as const) {
		it("keeps the user's level when a model-only switch " + label, async () => {
			const p = await setup({ [BETA]: LOW, [GAMMA]: MODEL_ONLY }, { defaultThinking });
			try {
				await p.result("read", { path: join(p.root, BETA) }, LOW);
				expect(p.state.thinking).toBe("low");
				// The user picks high during the run.
				p.state.thinking = "high";
				await p.result("read", { path: join(p.root, GAMMA) }, MODEL_ONLY);
				expect(p.state.model.id).toBe("glm-target");
				await p.emit("agent_end", {});
				expect(p.state.model).toEqual(ORIGINAL);
				expect(p.state.thinking).toBe("high");
			} finally {
				p.cleanup();
			}
		});
	}

	// Control: no user choice in between, so the extension still owns the level its switch moved.
	it("restores the original level after its own thinking and model switches", async () => {
		const p = await setup({ [BETA]: LOW, [GAMMA]: MODEL_ONLY }, { defaultThinking: { "glm-target": "medium" } });
		try {
			await p.result("read", { path: join(p.root, BETA) }, LOW);
			await p.result("read", { path: join(p.root, GAMMA) }, MODEL_ONLY);
			expect(p.state.thinking).toBe("medium");
			await p.emit("agent_end", {});
			expect(p.state.model).toEqual(ORIGINAL);
			expect(p.state.thinking).toBe("off");
		} finally {
			p.cleanup();
		}
	});
});

describe("only a skill pi loaded may switch the model", () => {
	const OVERRIDES = "model: zai/glm-target\nthinking: high\n";

	it("ignores a SKILL.md on disk that is not in pi's loaded skill set", async () => {
		const text = skillFile("notes", OVERRIDES);
		const p = await setup({ "notes/SKILL.md": text });
		try {
			await p.result("read", { path: join(p.root, "notes/SKILL.md") }, text);
			await p.emit("agent_end", {});
			expect(p.calls).toEqual([]);
			expect(p.state.model).toEqual(ORIGINAL);
		} finally {
			p.cleanup();
		}
	});

	it("takes no values from a partial head of a loaded skill that stays partial", async () => {
		const text = skillFile(
			"alpha",
			OVERRIDES,
			Array.from({ length: 12 }, (_, i) => `Rule ${i + 1}: keep the alpha workflow exact and verify each step.`).join("\n"),
		);
		const p = await setup({ [ALPHA]: text });
		try {
			await withEnv("PI_BETTER_SKILLS_PARTIAL_SKILL_READS", "1", async () => {
				await p.result("bash", { command: `head -n 9 ${ALPHA}` }, text.split("\n").slice(0, 9).join("\n"));
			});
			await p.emit("agent_end", {});
			expect(p.calls).toEqual([]);
		} finally {
			p.cleanup();
		}
	});

	it("applies the loaded skill's values when a partial first load gets completed", async () => {
		const text = skillFile(
			"alpha",
			OVERRIDES,
			Array.from({ length: 12 }, (_, i) => `Rule ${i + 1}: keep the alpha workflow exact and verify each step.`).join("\n"),
		);
		const p = await setup({ [ALPHA]: text });
		try {
			await p.result("bash", { command: `head -n 9 ${ALPHA}` }, text.split("\n").slice(0, 9).join("\n"));
			expect(p.calls).toEqual(["model:glm-target", "thinking:high"]);
		} finally {
			p.cleanup();
		}
	});

	it("applies the loaded skill's values when the read names it through a symlink", async () => {
		const text = skillFile("alpha", OVERRIDES);
		const p = await setup({ [ALPHA]: text });
		try {
			symlinkSync(join(p.root, ".pi/skills/alpha"), join(p.root, "linked"));
			await p.result("read", { path: join(p.root, "linked/SKILL.md") }, text);
			expect(p.calls).toEqual(["model:glm-target", "thinking:high"]);
		} finally {
			p.cleanup();
		}
	});
});

describe("agent_end restores only what the extension changed", () => {
	it("restores the model and the thinking level it switched", async () => {
		const text = skillFile("alpha", "model: zai/glm-target\nthinking: high\n");
		const p = await setup({ [ALPHA]: text });
		try {
			await p.result("read", { path: join(p.root, ALPHA) }, text);
			await p.emit("agent_end", {});
			expect(p.calls).toEqual(["model:glm-target", "thinking:high", "model:glm-original", "thinking:off"]);
			expect(p.state).toEqual({ model: ORIGINAL, thinking: "off" });
		} finally {
			p.cleanup();
		}
	});

	it("leaves a model the user picked during the run after a thinking-only override", async () => {
		const text = skillFile("alpha", "thinking: high\n");
		const p = await setup({ [ALPHA]: text });
		try {
			await p.result("read", { path: join(p.root, ALPHA) }, text);
			p.state.model = { provider: "zai", id: "glm-manual" };
			await p.emit("agent_end", {});
			expect(p.calls.filter((call) => call.startsWith("model:"))).toEqual([]);
			expect(p.state.model.id).toBe("glm-manual");
		} finally {
			p.cleanup();
		}
	});

	it("leaves a model the user picked during the run after a model override", async () => {
		const text = skillFile("alpha", "model: zai/glm-target\n");
		const p = await setup({ [ALPHA]: text });
		try {
			await p.result("read", { path: join(p.root, ALPHA) }, text);
			p.state.model = { provider: "zai", id: "glm-manual" };
			await p.emit("agent_end", {});
			expect(p.calls).toEqual(["model:glm-target"]);
			expect(p.state.model.id).toBe("glm-manual");
		} finally {
			p.cleanup();
		}
	});

	it("leaves a thinking level the user picked during the run", async () => {
		const text = skillFile("alpha", "model: zai/glm-target\nthinking: high\n");
		const p = await setup({ [ALPHA]: text });
		try {
			await p.result("read", { path: join(p.root, ALPHA) }, text);
			p.state.thinking = "low";
			await p.emit("agent_end", {});
			expect(p.state).toEqual({ model: ORIGINAL, thinking: "low" });
		} finally {
			p.cleanup();
		}
	});

	it("does not retry a failed model switch at restore", async () => {
		const text = skillFile("alpha", "model: zai/glm-target\nthinking: high\n");
		const p = await setup({ [ALPHA]: text }, { failSetModel: true });
		try {
			await p.result("read", { path: join(p.root, ALPHA) }, text);
			await p.emit("agent_end", {});
			expect(p.calls).toEqual(["model:glm-target", "thinking:high", "thinking:off"]);
		} finally {
			p.cleanup();
		}
	});
});

describe("parallel overrides", () => {
	// Pi finalizes parallel tool calls concurrently; pi's setModel changes the model before it awaits model_select.
	it("restores the original model when two results switch models in one turn", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const alpha = skillFile("alpha", "model: zai/glm-alpha\n");
		const beta = skillFile("beta", "model: zai/glm-beta\n");
		const p = await setup({ [ALPHA]: alpha, [BETA]: beta }, { setModelGate: () => gate });
		try {
			const first = p.result("read", { path: join(p.root, ALPHA) }, alpha);
			const second = p.result("read", { path: join(p.root, BETA) }, beta);
			await new Promise((resolve) => setTimeout(resolve, 20));
			release();
			await Promise.all([first, second]);
			expect(p.state.model.id).toBe("glm-beta");
			await p.emit("agent_end", {});
			expect(p.state.model).toEqual(ORIGINAL);
		} finally {
			p.cleanup();
		}
	});
});
