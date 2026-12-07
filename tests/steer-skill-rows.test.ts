import { describe, expect, it, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createAgentSession,
	DefaultResourceLoader,
	initTheme,
	keyHint,
	keyText,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle, type TranscriptContext } from "@earendil-works/pi-ai";
import extension, { parseSplitPrompt, splitPromptDisplay } from "../src/index";
import { SKILL_API_CHANNEL, type SkillApiDeliverReply } from "../src/skill-events";
import { cleanupAndRethrow } from "./support/cleanup";

/**
 * A prompt that names several skills while the agent runs (a steer, or a
 * follow-up). It stays one queued message that carries every skill block, so
 * the skills reach the model only with it, and Alt+Up returns them with it.
 * Pi's TUI shows only the first leading <skill> block of a user message as a
 * [skill] row, so such a prompt is split: it starts with a newline, Pi draws
 * no row itself, the extension stores a display-only "skill-rows" entry when
 * Pi delivers the prompt, and the message shows only the prompt text.
 * Only the model is faux; Pi's session, queues and agent loop are real.
 */

const ALPHA = "ALPHA_BODY_MARKER";
const BETA = "BETA_BODY_MARKER";
const PROMPT = "/skill:alpha-skill update the doc accordingly (in /skill:beta-skill ) by the way!";
const CLEAN = "update the doc accordingly (in beta-skill ) by the way!";
const ROWS = "rows:alpha-skill,beta-skill";

type QueueMode = "one-at-a-time" | "all";

type Harness = {
	session: AgentSession;
	faux: FauxProviderHandle;
	requests: TranscriptContext[];
	/** Resolves once the "hold" tool runs; the agent stays busy until release(). */
	holding: Promise<void>;
	release: () => void;
	/** Ask pi-better-skills, through its public API, to deliver a skill. */
	deliver: (name: string) => SkillApiDeliverReply | undefined;
	cleanup: () => void;
};

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function writeSkill(root: string, name: string, marker: string, extra = ""): void {
	const path = join(root, ".pi/skills", name, "SKILL.md");
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `---\nname: ${name}\ndescription: ${name} fixture\n---\n\n${marker}: follow these rules.\n${extra}`);
}

/** A skill body may show a skill block of its own, closing tag and blank line included. */
const CLOSING_TAG_EXAMPLE = '\nExample:\n\n```xml\n<skill name="demo" location="/demo/SKILL.md">\nDemo body.\n</skill>\n\n```\n';

async function startSession(options: {
	queueMode: QueueMode;
	onTurnStart?: (session: AgentSession) => Promise<void>;
	/** A later extension's turn_end handler: it runs after this extension's. */
	onTurnEnd?: () => Promise<void>;
	/** A later extension's message_end handler. */
	onMessageEnd?: (event: { message: { role: string; content: unknown } }) => unknown;
	/** Text appended to a skill's body. */
	extraBody?: { alpha?: string; beta?: string };
}): Promise<Harness> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pbs-steer-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	writeSkill(cwd, "alpha-skill", ALPHA, options.extraBody?.alpha);
	writeSkill(cwd, "beta-skill", BETA, options.extraBody?.beta);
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
		let deliver: Harness["deliver"] = () => undefined;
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
			deliver = (name) => {
				let reply: SkillApiDeliverReply | undefined;
				pi.events.emit(SKILL_API_CHANNEL, {
					version: 1,
					operation: "deliver",
					names: [name],
					reply: (value: SkillApiDeliverReply) => {
						reply = value;
					},
				});
				return reply;
			};
			// Registered after the extension, so these handlers run after its own.
			if (options.onTurnStart)
				pi.on("turn_start", async () => {
					await options.onTurnStart!(session!);
				});
			if (options.onTurnEnd)
				pi.on("turn_end", async () => {
					await options.onTurnEnd!();
				});
			if (options.onMessageEnd) pi.on("message_end", async (event) => options.onMessageEnd!(event as never) as never);
		};
		const faux = fauxProvider();
		const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
		runtime.registerNativeProvider(faux.provider);
		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false },
			retry: { enabled: false },
			cacheWarming: "off",
			steeringMode: options.queueMode,
			followUpMode: options.queueMode,
		});
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noContextFiles: true,
			noPromptTemplates: true,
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
			model: faux.getModel(),
			thinkingLevel: "off",
			tools: ["hold"],
		});
		session = created;
		const errors: unknown[] = [];
		await created.bindExtensions({ onError: (error) => errors.push(error) });
		return {
			session: created,
			faux,
			requests: [],
			holding: holding.promise,
			release: released.resolve,
			deliver: (name) => deliver(name),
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

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((block: { type?: string; text?: string }) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

/** A user message's text after the Markdown transformers that the extensions registered, as Pi's TUI draws it. */
function shownUserText(session: AgentSession, text: string): string {
	return session.extensionRunner
		.getMarkdownTransformers()
		.reduce((markdown, transform) => transform(markdown, { messageType: "user", isStreaming: false, availableWidth: 80 }), text);
}

/**
 * The stored conversation as the TUI shows it: "rows:<names>" for a skill-rows
 * entry, "skill:<name>" for a [skill] row message, "<role>:<shown text>" for a message.
 */
function shownLayout(session: AgentSession): string[] {
	return session.sessionManager.getBranch().flatMap((entry) => {
		if (entry.type === "custom" && entry.customType === "skill-rows") {
			return ["rows:" + (entry.data as { skills: Array<{ name: string }> }).skills.map((skill) => skill.name).join(",")];
		}
		if (entry.type === "custom_message" && entry.customType === "skill") {
			return (entry.details as { skills: Array<{ name: string }> }).skills.map((skill) => "skill:" + skill.name);
		}
		if (entry.type !== "message" || entry.message.role === "system") return [];
		if (entry.message.role === "toolResult") return ["toolResult"];
		const text = textOf((entry.message as { content: unknown }).content);
		return [entry.message.role + ":" + (entry.message.role === "user" ? shownUserText(session, text) : text)];
	});
}

/** The user messages of one model request, as text. */
function userTexts(request: TranscriptContext): string[] {
	return request.messages.filter((message) => message.role === "user").map((message) => textOf(message.content));
}

/** True when text holds the parts in that order. */
function inOrder(text: string, ...parts: string[]): boolean {
	let from = 0;
	for (const part of parts) {
		const at = text.indexOf(part, from);
		if (at < 0) return false;
		from = at + part.length;
	}
	return true;
}

/** The request holds the skills only inside the steered prompt's own message. */
function skillsOnlyInPrompt(request: TranscriptContext): boolean {
	const texts = userTexts(request);
	const holders = texts.filter((text) => text.includes(ALPHA) || text.includes(BETA));
	return holders.length === 1 && inOrder(holders[0]!, ALPHA, BETA, CLEAN);
}

function hasRows(session: AgentSession): boolean {
	return shownLayout(session).some((label) => label.startsWith("rows:") || label.startsWith("skill:"));
}

async function busyRun(h: Harness, replies: string[], whileBusy: () => Promise<void>): Promise<void> {
	h.faux.setResponses([
		() => fauxAssistantMessage([fauxToolCall("hold", {})]),
		...replies.map((reply) => (context: TranscriptContext) => {
			h.requests.push(structuredClone(context));
			return fauxAssistantMessage(reply);
		}),
	]);
	const run = h.session.prompt("start");
	await h.holding;
	await whileBusy();
	h.release();
	await run;
}

describe("split prompts (pure)", () => {
	const block = (name: string) =>
		`<skill name="${name}" location="/skills/${name}/SKILL.md">\nReferences are relative to /skills/${name}.\n\n${name} body\n</skill>`;

	it("reads every leading block and the prompt text after them", () => {
		const split = parseSplitPrompt(`\n${block("a")}\n\n${block("b")}\n\nDo the thing.`);
		expect(split?.skills.map((skill) => [skill.name, skill.filePath])).toEqual([
			["a", "/skills/a/SKILL.md"],
			["b", "/skills/b/SKILL.md"],
		]);
		expect(split?.skills[1]?.content).toBe("References are relative to /skills/b.\n\nb body");
		expect(split?.prompt).toBe("Do the thing.");
		expect(splitPromptDisplay(`\n${block("a")}\n\n${block("b")}\n\nDo the thing.`)).toBe("Do the thing.");
	});

	it("reads a split prompt with no prompt text", () => {
		expect(parseSplitPrompt(`\n${block("a")}\n\n${block("b")}`)?.prompt).toBe("");
	});

	it("leaves every other text unchanged", () => {
		for (const text of [
			`${block("a")}\n\n${block("b")}\n\nDo the thing.`, // unsplit: Pi draws its first block
			`\n${block("a")}\n\nDo the thing.`, // one block
			"\nplain text",
			"Do the thing.",
		]) {
			expect(parseSplitPrompt(text)).toBeUndefined();
			expect(splitPromptDisplay(text)).toBe(text);
		}
	});
});

test.each(["one-at-a-time", "all"] as const)(
	"a steer that names two skills shows one row per skill and the clean prompt, and reaches the model as one message (queue mode %s)",
	async (queueMode) => {
		const h = await startSession({ queueMode });
		try {
			await busyRun(h, ["OK"], () => h.session.prompt(PROMPT, { streamingBehavior: "steer" }));

			expect(shownLayout(h.session)).toEqual(["user:start", "assistant:", "toolResult", ROWS, "user:" + CLEAN, "assistant:OK"]);
			expect(h.requests).toHaveLength(1);
			expect(skillsOnlyInPrompt(h.requests[0]!)).toBe(true);
		} finally {
			h.cleanup();
		}
	},
);

test("the TUI draws the rows entry as one [skill] row per skill and leaves assistant text alone", async () => {
	const h = await startSession({ queueMode: "one-at-a-time" });
	try {
		await busyRun(h, ["OK"], () => h.session.prompt(PROMPT, { streamingBehavior: "steer" }));

		const entry = h.session.sessionManager.getBranch().find((candidate) => candidate.type === "custom" && candidate.customType === "skill-rows");
		const renderer = h.session.extensionRunner.getEntryRenderer("skill-rows");
		initTheme(undefined, false);
		const drawn =
			renderer?.(entry as never, { expanded: false, keyText, keyHint }, undefined as never)
				?.render(100)
				.join("\n") ?? "";
		expect(inOrder(drawn, "[skill]", "alpha-skill", "[skill]", "beta-skill")).toBe(true);
		const split = textOf(
			(
				h.session.sessionManager
					.getBranch()
					.find((candidate) => candidate.type === "message" && candidate.message.role === "user" && textOf(candidate.message.content).includes(ALPHA)) as {
					message: { content: unknown };
				}
			).message.content,
		);
		const asAssistant = h.session.extensionRunner
			.getMarkdownTransformers()
			.reduce((markdown, transform) => transform(markdown, { messageType: "assistant", isStreaming: false, availableWidth: 80 }), split);
		expect(asAssistant).toBe(split);
	} finally {
		h.cleanup();
	}
});

test("a follow-up that names two skills shows its rows, and its skills reach the model only with it", async () => {
	const h = await startSession({ queueMode: "one-at-a-time" });
	try {
		await busyRun(h, ["first done", "OK"], () => h.session.prompt(PROMPT, { streamingBehavior: "followUp" }));

		expect(shownLayout(h.session)).toEqual(["user:start", "assistant:", "toolResult", "assistant:first done", ROWS, "user:" + CLEAN, "assistant:OK"]);
		expect(h.requests).toHaveLength(2);
		expect(JSON.stringify(h.requests[0]!.messages)).not.toContain(ALPHA);
		expect(skillsOnlyInPrompt(h.requests[1]!)).toBe(true);
	} finally {
		h.cleanup();
	}
});

test("a steer that Pi delivers before the turn's first response shows its rows too", async () => {
	// Pi polls the steering queue right after the first turn_start of a run.
	let sent = false;
	const h = await startSession({
		queueMode: "one-at-a-time",
		onTurnStart: async (session) => {
			if (sent) return;
			sent = true;
			await session.prompt(PROMPT, { streamingBehavior: "steer" });
		},
	});
	try {
		h.faux.setResponses([
			(context) => {
				h.requests.push(structuredClone(context));
				return fauxAssistantMessage("OK");
			},
		]);
		await h.session.prompt("start");

		expect(shownLayout(h.session)).toEqual(["user:start", ROWS, "user:" + CLEAN, "assistant:OK"]);
		expect(skillsOnlyInPrompt(h.requests[0]!)).toBe(true);
	} finally {
		h.cleanup();
	}
});

test("with an earlier plain steer queued in one-at-a-time mode, the rows come with their own prompt", async () => {
	const h = await startSession({ queueMode: "one-at-a-time" });
	try {
		await busyRun(h, ["A", "B"], async () => {
			await h.session.prompt("earlier plain steer", { streamingBehavior: "steer" });
			await h.session.prompt(PROMPT, { streamingBehavior: "steer" });
		});

		expect(shownLayout(h.session)).toEqual([
			"user:start",
			"assistant:",
			"toolResult",
			"user:earlier plain steer",
			"assistant:A",
			ROWS,
			"user:" + CLEAN,
			"assistant:B",
		]);
		expect(JSON.stringify(h.requests[0]!.messages)).not.toContain(ALPHA);
		expect(skillsOnlyInPrompt(h.requests[1]!)).toBe(true);
	} finally {
		h.cleanup();
	}
});

test("with an earlier plain steer queued in all mode, the rows sit right before their own prompt", async () => {
	const h = await startSession({ queueMode: "all" });
	try {
		await busyRun(h, ["A"], async () => {
			await h.session.prompt("earlier plain steer", { streamingBehavior: "steer" });
			await h.session.prompt(PROMPT, { streamingBehavior: "steer" });
		});

		expect(shownLayout(h.session)).toEqual(["user:start", "assistant:", "toolResult", "user:earlier plain steer", ROWS, "user:" + CLEAN, "assistant:A"]);
		expect(skillsOnlyInPrompt(h.requests[0]!)).toBe(true);
	} finally {
		h.cleanup();
	}
});

test("a steer taken back out of the queue (Alt+Up) leaves no rows, delivers no skills, and returns them to the editor", async () => {
	const h = await startSession({ queueMode: "one-at-a-time" });
	try {
		let restored = "";
		// Pi's Alt+Up handler calls clearQueue() and puts the returned texts in the editor.
		await busyRun(h, ["DONE"], async () => {
			await h.session.prompt(PROMPT, { streamingBehavior: "steer" });
			restored = h.session.clearQueue().steering[0] ?? "";
		});

		expect(inOrder(restored, ALPHA, BETA, CLEAN)).toBe(true);
		expect(hasRows(h.session)).toBe(false);
		expect(JSON.stringify(h.requests[0]!.messages)).not.toContain(ALPHA);
		// No hidden copy counts as loaded: the public API still delivers the skill.
		expect(h.deliver("alpha-skill")?.outcomes).toEqual([{ name: "alpha-skill", status: "delivered" }]);
	} finally {
		h.cleanup();
	}
});

test("a steer taken back out of the queue and sent again as a follow-up shows its rows with the follow-up only", async () => {
	const h = await startSession({ queueMode: "one-at-a-time" });
	try {
		await busyRun(h, ["continued", "OK"], async () => {
			await h.session.prompt(PROMPT, { streamingBehavior: "steer" });
			const restored = h.session.clearQueue().steering[0] ?? "";
			await h.session.prompt(restored, { streamingBehavior: "followUp" });
		});

		expect(shownLayout(h.session)).toEqual(["user:start", "assistant:", "toolResult", "assistant:continued", ROWS, "user:" + CLEAN, "assistant:OK"]);
		expect(JSON.stringify(h.requests[0]!.messages)).not.toContain(ALPHA);
		expect(skillsOnlyInPrompt(h.requests[1]!)).toBe(true);
	} finally {
		h.cleanup();
	}
});

test("a steer taken back out of the queue while a later turn_end handler runs leaves no rows and delivers no skills", async () => {
	const paused = deferred();
	const resume = deferred();
	let waited = false;
	const h = await startSession({
		queueMode: "one-at-a-time",
		onTurnEnd: async () => {
			if (waited) return;
			waited = true;
			paused.resolve();
			await resume.promise;
		},
	});
	try {
		h.faux.setResponses([
			() => fauxAssistantMessage([fauxToolCall("hold", {})]),
			(context) => {
				h.requests.push(structuredClone(context));
				return fauxAssistantMessage("DONE");
			},
		]);
		const run = h.session.prompt("start");
		await h.holding;
		await h.session.prompt(PROMPT, { streamingBehavior: "steer" });
		h.release();
		await paused.promise;
		h.session.clearQueue();
		resume.resolve();
		await run;

		expect(hasRows(h.session)).toBe(false);
		expect(JSON.stringify(h.requests[0]!.messages)).not.toContain(ALPHA);
	} finally {
		h.cleanup();
	}
});

test("a later message_end handler that edits the delivered prompt keeps its skills in the request", async () => {
	const h = await startSession({
		queueMode: "one-at-a-time",
		onMessageEnd: (event) => {
			if (event.message.role !== "user" || !textOf(event.message.content).includes(CLEAN)) return undefined;
			return { message: { ...event.message, content: [...(event.message.content as unknown[]), { type: "text", text: "\n\nNOTE_MARKER" }] } };
		},
	});
	try {
		await busyRun(h, ["OK"], () => h.session.prompt(PROMPT, { streamingBehavior: "steer" }));

		const last = userTexts(h.requests[0]!).at(-1) ?? "";
		expect(inOrder(last, ALPHA, BETA, CLEAN, "NOTE_MARKER")).toBe(true);
	} finally {
		h.cleanup();
	}
});

test("two identical steers in one-at-a-time mode each show their own rows", async () => {
	const h = await startSession({ queueMode: "one-at-a-time" });
	try {
		await busyRun(h, ["A", "B"], async () => {
			await h.session.prompt(PROMPT, { streamingBehavior: "steer" });
			await h.session.prompt(PROMPT, { streamingBehavior: "steer" });
		});

		expect(shownLayout(h.session)).toEqual([
			"user:start",
			"assistant:",
			"toolResult",
			ROWS,
			"user:" + CLEAN,
			"assistant:A",
			ROWS,
			"user:" + CLEAN,
			"assistant:B",
		]);
		for (const request of h.requests) expect(inOrder(userTexts(request).at(-1) ?? "", ALPHA, BETA, CLEAN)).toBe(true);
	} finally {
		h.cleanup();
	}
});

test.each(["alpha", "beta"] as const)(
	"a steer whose %s skill shows its own closing </skill> line keeps Pi's display, and the model gets every skill intact",
	async (holder) => {
		const h = await startSession({ queueMode: "one-at-a-time", extraBody: { [holder]: CLOSING_TAG_EXAMPLE } });
		try {
			await busyRun(h, ["OK"], () => h.session.prompt(PROMPT, { streamingBehavior: "steer" }));

			// Not split: Pi draws the first block itself, and no rows entry exists.
			expect(hasRows(h.session)).toBe(false);
			const stored = h.session.sessionManager
				.getBranch()
				.flatMap((entry) => (entry.type === "message" && entry.message.role === "user" ? [textOf((entry.message as { content: unknown }).content)] : []));
			expect(stored.at(-1)?.startsWith('<skill name="alpha-skill"')).toBe(true);
			// The example stays whole inside the skill that shows it.
			const last = userTexts(h.requests[0]!).at(-1) ?? "";
			const [first, second] = holder === "alpha" ? [ALPHA, BETA] : [BETA, CLEAN];
			expect(inOrder(last, first, "Demo body.", "</skill>", second)).toBe(true);
			expect(inOrder(last, ALPHA, BETA, CLEAN)).toBe(true);
		} finally {
			h.cleanup();
		}
	},
);
