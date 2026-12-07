import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type TranscriptContext } from "@earendil-works/pi-ai";
import extension from "../src/index";
import { withInjectedReferences } from "./support/env";
import { cleanupAndRethrow } from "./support/cleanup";

/**
 * README "Model and thinking overrides" for skills a prompt invokes by name:
 * a /skill:name prompt applies the skill's model and thinking level when the
 * prompt that carries it starts its run: an idle prompt before the run's
 * first request, a queued prompt when pi delivers it. Several invoked skills
 * apply in prompt order. Referenced skills apply nothing. A queued prompt
 * changes the active skill ($PI_SKILL_DIR) only when pi delivers it.
 * Only the model is faux; pi's session, queues and agent loop are real.
 */

const BASE = "faux-base";
const TARGET = "faux-target";

type Request = { model: string; thinking: string; context: TranscriptContext };
type Harness = {
	session: AgentSession;
	faux: FauxProviderHandle;
	requests: Request[];
	cwd: string;
	holding: Promise<void>;
	release: () => void;
	cleanup: () => void;
};

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function writeSkill(cwd: string, name: string, fields: string, body: string): void {
	const path = join(cwd, ".pi/skills", name, "SKILL.md");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `---\nname: ${name}\ndescription: ${name} fixture\n${fields}---\n\n${body}\n`);
	writeFileSync(join(dirname(path), "notes.txt"), `notes of ${name}\n`);
}

async function startSession(options: { queueMode?: "one-at-a-time" | "all"; template?: string; defaultThinkingLevel?: "high" } = {}): Promise<Harness> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pbs-prompt-overrides-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	writeSkill(cwd, "alpha-skill", `model: faux/${TARGET}\nthinking: high\n`, "ALPHA_BODY: follow the alpha rules.");
	writeSkill(cwd, "beta-skill", "thinking: low\n", "BETA_BODY: follow the beta rules.");
	writeSkill(cwd, "max-skill", "thinking: max\n", "MAX_BODY: think as hard as the model allows.");
	writeSkill(cwd, "child-skill", `model: faux/${TARGET}\nthinking: high\n`, "CHILD_BODY: referenced rules.");
	writeSkill(cwd, "parent-skill", "", "PARENT_BODY: also apply `/skill:child-skill` here.");
	writeSkill(cwd, "plain-skill", "", "PLAIN_BODY: no overrides.");
	writeSkill(cwd, "other-skill", "", "OTHER_BODY: no overrides either.");
	writeSkill(cwd, "model-only", `model: faux/${TARGET}\n`, "MODEL_ONLY_BODY");
	if (options.template) {
		mkdirSync(join(cwd, ".pi/prompts"), { recursive: true });
		writeFileSync(join(cwd, ".pi/prompts/tmpl.md"), options.template);
	}
	const previous = {
		HOME: process.env.HOME,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_BETTER_SKILLS_NO_PI_DOCS: process.env.PI_BETTER_SKILLS_NO_PI_DOCS,
	};
	process.env.HOME = join(root, "home");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_BETTER_SKILLS_NO_PI_DOCS = "1";
	let session: AgentSession | undefined;
	const cleanup = () => {
		try {
			session?.dispose();
			rmSync(root, { recursive: true, force: true });
		} finally {
			for (const [key, value] of Object.entries(previous)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	};
	try {
		const holding = deferred();
		const released = deferred();
		const testTools = (pi: ExtensionAPI) => {
			pi.registerTool({
				name: "hold",
				label: "hold",
				description: "Wait until the test releases it.",
				parameters: { type: "object", properties: {} } as never,
				execute: async () => {
					holding.resolve();
					await released.promise;
					return { content: [{ type: "text", text: "held" }], details: {} };
				},
			});
		};
		const faux = fauxProvider({
			models: [
				{ id: BASE, reasoning: true },
				{ id: TARGET, reasoning: true },
			],
		});
		const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
		runtime.registerNativeProvider(faux.provider);
		const queueMode = options.queueMode ?? "one-at-a-time";
		const settingsManager = SettingsManager.inMemory({
			...(options.defaultThinkingLevel ? { defaultThinkingLevel: options.defaultThinkingLevel } : {}),
			compaction: { enabled: false },
			retry: { enabled: false },
			cacheWarming: "off",
			steeringMode: queueMode,
			followUpMode: queueMode,
		});
		settingsManager.setProjectTrusted(true);
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noContextFiles: true,
			noPromptTemplates: !options.template,
			noThemes: true,
			extensionFactories: [extension, testTools],
		});
		await loader.reload();
		const { session: created } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			sessionManager: SessionManager.inMemory(cwd),
			modelRuntime: runtime,
			model: faux.getModel(BASE)!,
			thinkingLevel: "off",
			tools: ["hold", "read"],
		});
		session = created;
		const errors: unknown[] = [];
		await created.bindExtensions({ onError: (error) => errors.push(error) });
		// An override switches only to a model whose auth is configured.
		await runtime.setRuntimeApiKey(faux.provider.id, "test-key");
		return {
			session: created,
			faux,
			requests: [],
			cwd,
			holding: holding.promise,
			release: released.resolve,
			cleanup: () => {
				try {
					expect(errors).toEqual([]);
				} finally {
					cleanup();
				}
			},
		};
	} catch (error) {
		cleanupAndRethrow(cleanup, error);
	}
}

/** A faux response that records which model and thinking level served the request. */
function recorded(h: Harness, reply: () => ReturnType<typeof fauxAssistantMessage>) {
	return (context: TranscriptContext, _options: unknown, _state: unknown, model: { id: string }) => {
		h.requests.push({ model: model.id, thinking: String(h.session.thinkingLevel), context: structuredClone(context) });
		return reply();
	};
}

const text = (reply: string) => () => fauxAssistantMessage(reply);
const readNotes = () => fauxAssistantMessage([fauxToolCall("read", { path: "$PI_SKILL_DIR/notes.txt" })]);

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

function requestText(request: Request): string {
	return request.context.messages.map((message) => textOf((message as { content: unknown }).content)).join("\n");
}

/** The text of each tool result in the session, in order. */
function toolResults(session: AgentSession): string[] {
	return session.sessionManager
		.getBranch()
		.flatMap((entry) => (entry.type === "message" && entry.message.role === "toolResult" ? [textOf((entry.message as { content: unknown }).content)] : []));
}

function settled(session: AgentSession) {
	return { model: session.model?.id, thinking: session.thinkingLevel };
}

describe("an idle /skill:name prompt applies the skill's model and thinking", () => {
	it("serves the run's first request with the skill's model and level, and restores both at agent_end", async () => {
		const h = await startSession();
		try {
			h.faux.setResponses([recorded(h, text("OK"))]);
			await h.session.prompt("/skill:alpha-skill do it");

			expect(h.requests.map(({ model, thinking }) => ({ model, thinking }))).toEqual([{ model: TARGET, thinking: "high" }]);
			expect(requestText(h.requests[0]!)).toContain("ALPHA_BODY");
			expect(settled(h.session)).toEqual({ model: BASE, thinking: "off" });
		} finally {
			h.cleanup();
		}
	});

	it("applies several invoked skills in prompt order", async () => {
		const h = await startSession();
		try {
			h.faux.setResponses([recorded(h, text("one")), recorded(h, text("two"))]);
			await h.session.prompt("/skill:alpha-skill first, then /skill:beta-skill please");
			await h.session.prompt("/skill:beta-skill first, then /skill:alpha-skill please");

			expect(h.requests.map(({ model, thinking }) => ({ model, thinking }))).toEqual([
				{ model: TARGET, thinking: "low" },
				{ model: TARGET, thinking: "high" },
			]);
			expect(settled(h.session)).toEqual({ model: BASE, thinking: "off" });
		} finally {
			h.cleanup();
		}
	});

	// pi clamps a level the model lacks: a faux reasoning model without a level map supports off..high.
	it("asks for thinking: max, which pi clamps to the model's highest level", async () => {
		const h = await startSession();
		try {
			h.faux.setResponses([recorded(h, text("OK"))]);
			await h.session.prompt("/skill:max-skill go");

			expect(h.requests[0]!.thinking).toBe("high");
			expect(settled(h.session)).toEqual({ model: BASE, thinking: "off" });
		} finally {
			h.cleanup();
		}
	});

	it("applies nothing for a skill that the invoked skill references", async () => {
		await withInjectedReferences(async () => {
			const h = await startSession();
			try {
				h.faux.setResponses([recorded(h, text("OK"))]);
				await h.session.prompt("/skill:parent-skill go");

				expect(requestText(h.requests[0]!)).toContain("CHILD_BODY");
				expect(h.requests.map(({ model, thinking }) => ({ model, thinking }))).toEqual([{ model: BASE, thinking: "off" }]);
			} finally {
				h.cleanup();
			}
		});
	});
});

describe("a queued /skill:name prompt applies its overrides when pi delivers it", () => {
	it("a follow-up switches the model only for the requests after its delivery", async () => {
		const h = await startSession();
		try {
			h.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("hold", {})]), recorded(h, text("first done")), recorded(h, text("OK"))]);
			const run = h.session.prompt("start");
			await h.holding;
			await h.session.prompt("/skill:alpha-skill next", { streamingBehavior: "followUp" });
			h.release();
			await run;

			expect(h.requests.map(({ model, thinking }) => ({ model, thinking }))).toEqual([
				{ model: BASE, thinking: "off" },
				{ model: TARGET, thinking: "high" },
			]);
			expect(requestText(h.requests[0]!)).not.toContain("ALPHA_BODY");
			expect(requestText(h.requests[1]!)).toContain("ALPHA_BODY");
			expect(settled(h.session)).toEqual({ model: BASE, thinking: "off" });
		} finally {
			h.cleanup();
		}
	});

	it("a steer switches the model for the request that carries it", async () => {
		const h = await startSession();
		try {
			h.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("hold", {})]), recorded(h, text("OK"))]);
			const run = h.session.prompt("start");
			await h.holding;
			await h.session.prompt("/skill:alpha-skill /skill:beta-skill now", { streamingBehavior: "steer" });
			h.release();
			await run;

			expect(h.requests.map(({ model, thinking }) => ({ model, thinking }))).toEqual([{ model: TARGET, thinking: "low" }]);
			expect(settled(h.session)).toEqual({ model: BASE, thinking: "off" });
		} finally {
			h.cleanup();
		}
	});

	it("a steer taken back out of the queue (Alt+Up) applies nothing", async () => {
		const h = await startSession();
		try {
			h.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("hold", {})]), recorded(h, text("OK"))]);
			const run = h.session.prompt("start");
			await h.holding;
			await h.session.prompt("/skill:alpha-skill now", { streamingBehavior: "steer" });
			h.session.clearQueue();
			h.release();
			await run;

			expect(h.requests.map(({ model, thinking }) => ({ model, thinking }))).toEqual([{ model: BASE, thinking: "off" }]);
		} finally {
			h.cleanup();
		}
	});
});

describe("a queued /skill:name prompt changes the active skill only when pi delivers it", () => {
	it("keeps $PI_SKILL_DIR on the running skill until the follow-up arrives", async () => {
		const h = await startSession();
		try {
			h.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("hold", {})]), readNotes, text("first done"), readNotes, text("OK")]);
			const run = h.session.prompt("/skill:plain-skill start");
			await h.holding;
			await h.session.prompt("/skill:other-skill continue", { streamingBehavior: "followUp" });
			h.release();
			await run;

			// A read with $PI_SKILL_DIR runs with the variable substituted, so the file that was read names the active skill.
			const reads = toolResults(h.session).filter((result) => result.includes("notes of "));
			expect(reads).toHaveLength(2);
			expect(reads[0]).toContain("notes of plain-skill");
			expect(reads[1]).toContain("notes of other-skill");
		} finally {
			h.cleanup();
		}
	});
});

describe("a queued prompt that starts with a prompt template", () => {
	// Known limit: pi expands a template only at position 0 and offers extensions no public expansion,
	// so the skills are queued as separate messages ahead of the prompt.
	it("sends its skill as a separate queued message, which one-at-a-time mode delivers a turn before the prompt", async () => {
		const h = await startSession({ template: "TEMPLATE_TEXT: $@\n" });
		try {
			h.faux.setResponses([
				() => fauxAssistantMessage([fauxToolCall("hold", {})]),
				recorded(h, text("first")),
				recorded(h, text("second")),
				recorded(h, text("third")),
			]);
			const run = h.session.prompt("start");
			await h.holding;
			await h.session.prompt("/tmpl do it with /skill:alpha-skill", { streamingBehavior: "followUp" });
			h.release();
			await run;

			const last = (request: Request) => textOf((request.context.messages.at(-1) as { content: unknown }).content);
			expect(h.requests).toHaveLength(3);
			expect(last(h.requests[1]!)).toContain("ALPHA_BODY");
			expect(last(h.requests[1]!)).not.toContain("TEMPLATE_TEXT");
			expect(last(h.requests[2]!)).toContain("TEMPLATE_TEXT: do it with alpha-skill");
			// The skill's model applies from the delivery of its skill message.
			expect(h.requests.map(({ model }) => model)).toEqual([BASE, TARGET, TARGET]);
		} finally {
			h.cleanup();
		}
	});
});

// Review F7, in a real session: a skill sets low, the user selects high, and a queued model-only skill switches to a
// model whose default level is high. The user's high survives agent_end.
describe("a user's thinking choice between overrides", () => {
	it("keeps the user's level when a later model-only skill leaves it unchanged", async () => {
		const h = await startSession({ defaultThinkingLevel: "high" });
		try {
			h.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("hold", {})]), recorded(h, text("ok"))]);
			const run = h.session.prompt("/skill:beta-skill begin");
			await h.holding;
			expect(h.session.thinkingLevel).toBe("low");
			h.session.setThinkingLevel("high");
			await h.session.prompt("/skill:model-only continue", { streamingBehavior: "steer" });
			h.release();
			await run;

			expect(h.requests.map(({ model, thinking }) => ({ model, thinking }))).toEqual([{ model: TARGET, thinking: "high" }]);
			expect(settled(h.session)).toEqual({ model: BASE, thinking: "high" });
		} finally {
			h.cleanup();
		}
	});
});
