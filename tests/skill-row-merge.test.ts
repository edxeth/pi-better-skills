import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, type FauxProviderHandle, type TranscriptContext } from "@earendil-works/pi-ai";
import registerExtension from "../src/index";
import { mergeSkillRowsIntoPrompts } from "../src/skill-row-merge";

// Live runs (GPT-6 Astra, 2026-10-31): after a prompt that invokes two skills, the
// model read both SKILL.md files again in 4 of 4 runs while each skill rode in its
// own [skill] row; with the skill blocks in the same message as the request it
// read neither (0 of 4). The rows stay in the session and the TUI; the model gets
// them merged into the prompt they precede.

const FIXTURE_BODY = "# Fixture skill\nFollow the fixture rules.";
const OTHER_BODY = "# Other skill\nFollow the other rules.";

interface Fixture {
	session: AgentSession;
	faux: FauxProviderHandle;
	manager: SessionManager;
	requests: TranscriptContext[];
	cleanup: () => void;
}

async function fixture(): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "skill-row-merge-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	for (const [name, body] of [["fixture", FIXTURE_BODY], ["other", OTHER_BODY]] as const) {
		mkdirSync(join(agentDir, "skills", name), { recursive: true });
		writeFileSync(join(agentDir, "skills", name, "SKILL.md"), "---\nname: " + name + "\ndescription: Test " + name + "\n---\n\n" + body + "\n");
	}
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousOptOut = process.env.PI_BETTER_SKILLS_NO_PI_DOCS;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_BETTER_SKILLS_NO_PI_DOCS = "1";
	let session: AgentSession | undefined;
	const cleanup = () => {
		try {
			session?.dispose();
			rmSync(root, { recursive: true, force: true });
		} finally {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (previousOptOut === undefined) delete process.env.PI_BETTER_SKILLS_NO_PI_DOCS;
			else process.env.PI_BETTER_SKILLS_NO_PI_DOCS = previousOptOut;
		}
	};
	try {
		const faux = fauxProvider();
		const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
		runtime.registerNativeProvider(faux.provider);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
		const loader = new DefaultResourceLoader({
			cwd, agentDir, settingsManager, noExtensions: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
			skillsOverride: (result) => ({ ...result, skills: result.skills.filter((skill) => skill.filePath.startsWith(agentDir + "/")) }),
			extensionFactories: [registerExtension],
		});
		await loader.reload();
		const manager = SessionManager.inMemory(cwd);
		const { session: created } = await createAgentSession({
			cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: manager,
			modelRuntime: runtime, model: faux.getModel(), thinkingLevel: "off", tools: ["read"],
		});
		session = created;
		const errors: unknown[] = [];
		await created.bindExtensions({ onError: (error) => errors.push(error) });
		const requests: TranscriptContext[] = [];
		faux.setResponses([
			(context: TranscriptContext) => {
				requests.push(structuredClone(context));
				return fauxAssistantMessage("OK");
			},
		]);
		return {
			session: created, faux, manager, requests,
			cleanup() {
				try {
					expect(errors).toEqual([]);
				} finally {
					cleanup();
				}
			},
		};
	} catch (error) {
		try { cleanup(); } finally { throw error; }
	}
}

function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	return (content as Array<{ type: string; text?: string }>).filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
}

describe("a prompt that invokes several skills", () => {
	it("reaches the model as one message holding every skill block and the request", async () => {
		const built = await fixture();
		try {
			await built.session.prompt("/skill:fixture apply it, then /skill:other");

			expect(built.requests).toHaveLength(1);
			const users = built.requests[0]!.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(1);
			const text = textOf(users[0]!.content);
			expect(text).toContain('<skill name="fixture"');
			expect(text).toContain(FIXTURE_BODY);
			expect(text).toContain('<skill name="other"');
			expect(text).toContain(OTHER_BODY);
			expect(text.trimEnd().endsWith("apply it, then other")).toBe(true);
			// The session keeps the rows: the TUI still shows each skill as its own [skill] row.
			const rows = built.manager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "skill");
			expect(rows).toHaveLength(2);
		} finally {
			built.cleanup();
		}
	});
});

describe("mergeSkillRowsIntoPrompts", () => {
	const row = (text: string) => ({ role: "custom", customType: "skill", content: text, display: true, timestamp: 1 }) as never;
	const user = (content: unknown) => ({ role: "user", content, timestamp: 2 }) as never;

	it("folds the skill rows before a prompt into that prompt's text", () => {
		const merged = mergeSkillRowsIntoPrompts([row("<skill A>"), row("<skill B>"), user("do it")]);

		expect(merged).toEqual([user("<skill A>\n\n<skill B>\n\ndo it")]);
	});

	it("keeps a prompt's images and puts the skill text first", () => {
		const image = { type: "image", data: "AAAA", mimeType: "image/png" };
		const merged = mergeSkillRowsIntoPrompts([row("<skill A>"), user([{ type: "text", text: "look" }, image])]);

		expect(merged).toEqual([user([{ type: "text", text: "<skill A>" }, { type: "text", text: "look" }, image])]);
	});

	it("returns undefined when no skill row precedes a prompt", () => {
		const note = { role: "custom", customType: "note", content: "n", display: false, timestamp: 1 } as never;
		const assistant = { role: "assistant", content: [{ type: "text", text: "ok" }], timestamp: 3 } as never;

		expect(mergeSkillRowsIntoPrompts([user("hi"), assistant])).toBeUndefined();
		expect(mergeSkillRowsIntoPrompts([note, user("hi")])).toBeUndefined();
		// A skill row with no prompt after it (an API delivery while idle) stays as it is.
		expect(mergeSkillRowsIntoPrompts([user("hi"), assistant, row("<skill A>")])).toBeUndefined();
	});
});
