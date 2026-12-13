import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, type FauxProviderHandle, type TranscriptContext } from "@earendil-works/pi-ai";
import registerExtension from "../src/index";
import { cleanupAndRethrow } from "./support/cleanup";

// Skills remain distinct messages; later system updates must not rewrite their prefix.

const FIXTURE_BODY = "# Fixture skill\nFollow the fixture rules.";
const OTHER_BODY = "# Other skill\nFollow the other rules.";

interface Fixture {
	session: AgentSession;
	faux: FauxProviderHandle;
	manager: SessionManager;
	requests: TranscriptContext[];
	changeCwd: () => void;
	cleanup: () => void;
}

async function fixture(injectReferences = false): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "skill-row-merge-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	for (const [name, body] of [
		["fixture", FIXTURE_BODY + (injectReferences ? "\nSee `/skill:nested`." : "")],
		["other", OTHER_BODY],
		["nested", "Nested instructions."],
	] as const) {
		mkdirSync(join(agentDir, "skills", name), { recursive: true });
		writeFileSync(join(agentDir, "skills", name, "SKILL.md"), "---\nname: " + name + "\ndescription: Test " + name + "\n---\n\n" + body + "\n");
	}
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousOptOut = process.env.PI_BETTER_SKILLS_NO_PI_DOCS;
	const previousReferences = process.env.PI_BETTER_SKILLS_INJECT_REFERENCES;
	process.env.PI_BETTER_SKILLS_INJECT_REFERENCES = injectReferences ? "1" : "0";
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
			if (previousReferences === undefined) delete process.env.PI_BETTER_SKILLS_INJECT_REFERENCES;
			else process.env.PI_BETTER_SKILLS_INJECT_REFERENCES = previousReferences;
			if (previousOptOut === undefined) delete process.env.PI_BETTER_SKILLS_NO_PI_DOCS;
			else process.env.PI_BETTER_SKILLS_NO_PI_DOCS = previousOptOut;
		}
	};
	try {
		const faux = fauxProvider();
		const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
		runtime.registerNativeProvider(faux.provider);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
		let promptCwd = cwd;
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noContextFiles: true,
			noPromptTemplates: true,
			noThemes: true,
			skillsOverride: (result) => ({ ...result, skills: result.skills.filter((skill) => skill.filePath.startsWith(agentDir + "/")) }),
			extensionFactories: [
				registerExtension,
				(pi) => {
					pi.on("before_agent_start", (event) => {
						event.systemPromptOptions.cwd = promptCwd;
					});
				},
			],
		});
		await loader.reload();
		const manager = SessionManager.inMemory(cwd);
		const { session: created } = await createAgentSession({
			cwd,
			agentDir,
			settingsManager,
			resourceLoader: loader,
			sessionManager: manager,
			modelRuntime: runtime,
			model: faux.getModel(),
			thinkingLevel: "off",
			tools: ["read"],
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
			session: created,
			faux,
			manager,
			requests,
			changeCwd: () => {
				promptCwd = join(root, "moved");
			},
			cleanup() {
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
	return (content as Array<{ type: string; text?: string }>)
		.filter((block) => block.type === "text")
		.map((block) => block.text ?? "")
		.join("\n");
}

describe("a prompt that invokes several skills", () => {
	it("keeps every skill separate from the cleaned user request", async () => {
		const built = await fixture();
		try {
			await built.session.prompt("/skill:fixture apply it, then /skill:other");

			expect(built.requests).toHaveLength(1);
			expect(built.requests[0]!.messages[0]!.role).toBe("system");
			expect(JSON.stringify(built.requests[0]!.messages[0])).toContain("<agent_skills>");
			const users = built.requests[0]!.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(3);
			expect(textOf(users[0]!.content)).toContain(FIXTURE_BODY);
			expect(textOf(users[1]!.content)).toContain(OTHER_BODY);
			expect(textOf(users[2]!.content).trim()).toBe("apply it, then other");
			// The session keeps the rows: the TUI still shows each skill as its own [skill] row.
			const rows = built.manager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "skill");
			expect(rows).toHaveLength(2);
		} finally {
			built.cleanup();
		}
	});

	// Extensions such as /swarm and loop runners relay the user's own text with pi.sendUserMessage();
	// its /skill: tokens must load the skills as a typed prompt does.
	it("loads the skills of a prompt that another extension sends for the user", async () => {
		const built = await fixture();
		try {
			await built.session.sendUserMessage("/skill:fixture /skill:other \n\n---\n\nreview it");

			expect(built.requests).toHaveLength(1);
			const users = built.requests[0]!.messages.filter((message) => message.role === "user");
			expect(users).toHaveLength(3);
			expect(textOf(users[0]!.content)).toContain(FIXTURE_BODY);
			expect(textOf(users[1]!.content)).toContain(OTHER_BODY);
			expect(textOf(users[2]!.content)).not.toContain("/skill:");
			expect(textOf(users[2]!.content)).toContain("review it");
		} finally {
			built.cleanup();
		}
	});
});

it("keeps a later cwd update after the existing conversation prefix", async () => {
	const built = await fixture();
	try {
		await built.session.prompt("/skill:fixture apply /skill:other");
		const original = structuredClone(built.requests[0]!.messages);
		expect(original[0]!.role).toBe("system");
		expect(JSON.stringify(original[0])).toContain("<agent_skills>");
		built.changeCwd();
		built.faux.setResponses([
			(context: TranscriptContext) => {
				built.requests.push(structuredClone(context));
				return fauxAssistantMessage("OK");
			},
		]);
		await built.session.prompt("Continue.");
		const next = built.requests[1]!.messages;
		expect(next.slice(0, original.length)).toEqual(original);
		const systems = next.filter((message) => message.role === "system");
		expect(systems).toHaveLength(2);
		expect(JSON.stringify(systems[1])).toContain("/moved");
	} finally {
		built.cleanup();
	}
});

it("gives referenced skills their own rows without adding bodies to the request text", async () => {
	const built = await fixture(true);
	try {
		await built.session.prompt("/skill:fixture apply /skill:other");
		expect(built.requests[0]!.messages[0]!.role).toBe("system");
		expect(JSON.stringify(built.requests[0]!.messages[0])).toContain("<agent_skills>");
		const users = built.requests[0]!.messages.filter((message) => message.role === "user");
		expect(users).toHaveLength(4);
		expect(textOf(users[2]!.content)).toContain("Nested instructions.");
		expect(textOf(users[3]!.content).trim()).toBe("apply other");
		const rows = built.manager.getEntries().filter((entry) => entry.type === "custom_message" && entry.customType === "skill");
		expect(rows).toHaveLength(3);
	} finally {
		built.cleanup();
	}
});
