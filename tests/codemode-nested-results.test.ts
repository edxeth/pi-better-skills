import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createAgentSession, createCodemodeExtension, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import registerExtension from "../src/index";

// Calls a codemode script makes reach the extension's tool_call and tool_result hooks
// (pi docs/extensions.md, ctx.executeTool), but their results are program values: the
// script gets them through codemode's conversion, and only the codemode result reaches
// the model. Only the model is faux here; pi's extension runner, codemode with its
// QuickJS worker, the tools and the session manager are real.

const END_MARKER = "FINAL RULE: every checklist ends with ZORBLAX-OMEGA.";

function fixtureSkill(): string {
	const lines = ["---", "name: fixture", "description: Long fixture guide for codemode tests", "---", "", "# fixture", ""];
	for (let i = 1; i <= 60; i++) lines.push("Step " + i + ": follow rule number " + i + " of the fixture guide.");
	lines.push("", END_MARKER, "");
	return lines.join("\n");
}

interface Fixture {
	session: AgentSession;
	faux: FauxProviderHandle;
	skillPath: string;
	cleanup: () => void;
}

async function fixture(): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "codemode-nested-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	const skillPath = join(agentDir, "skills", "fixture", "SKILL.md");
	mkdirSync(join(agentDir, "skills", "fixture"), { recursive: true });
	// Each workspace is its own repository root, so pi's ancestor walk stops here.
	mkdirSync(join(cwd, ".git"), { recursive: true });
	writeFileSync(skillPath, fixtureSkill());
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
			// The user's setting: read and bash are reachable only from scripts.
			extensionFactories: [createCodemodeExtension({ mode: "only" }), registerExtension],
		});
		await loader.reload();
		const { session: created } = await createAgentSession({
			cwd, agentDir, settingsManager, resourceLoader: loader, sessionManager: SessionManager.inMemory(cwd),
			modelRuntime: runtime, model: faux.getModel(), thinkingLevel: "off", tools: ["codemode", "read", "bash"],
		});
		session = created;
		const errors: unknown[] = [];
		await created.bindExtensions({ onError: (error) => errors.push(error) });
		return {
			session: created, faux, skillPath,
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

/** The model-facing text of the one codemode result in the session. */
function codemodeResultText(session: AgentSession): string {
	const results = session.messages.filter((message) => message.role === "toolResult" && message.toolName === "codemode");
	expect(results).toHaveLength(1);
	const content = (results[0] as { content: Array<{ type: string; text?: string }> }).content;
	return content.filter((block) => block.type === "text").map((block) => block.text ?? "").join("\n");
}

async function runScript(built: Fixture, prompt: string, code: string): Promise<string> {
	built.faux.setResponses([
		() => fauxAssistantMessage([fauxToolCall("codemode", { code })]),
		() => fauxAssistantMessage("done"),
	]);
	await built.session.prompt(prompt);
	return codemodeResultText(built.session);
}

describe("codemode scripts get the values the tools returned", () => {
	it("keeps tools.bash() structured when its output shows part of a SKILL.md, and completes the codemode result", async () => {
		const built = await fixture();
		try {
			const code = [
				"const r = await tools.bash({command: " + JSON.stringify("head -n 12 " + built.skillPath) + "});",
				'text("TYPE " + typeof r + " EXIT " + r.exit_code);',
				"text(r.output);",
			].join("\n");

			const output = await runScript(built, "Show the start of the fixture skill.", code);

			expect(output).toContain("TYPE object EXIT 0");
			expect(output).toContain("Step 5: follow rule number 5 of the fixture guide.");
			// The script printed part of the file: the codemode result carries the complete body once.
			expect(output.split(END_MARKER).length - 1).toBe(1);
			expect(output).toContain('<skill name="fixture"');
		} finally {
			built.cleanup();
		}
	});

	it("returns only the requested lines of a SKILL.md that /skill: already delivered", async () => {
		const built = await fixture();
		try {
			const code = "text(await tools.read({path: " + JSON.stringify(built.skillPath) + ", offset: 8, limit: 3}));";

			const output = await runScript(built, "/skill:fixture apply it", code);

			const native = readFileSync(built.skillPath, "utf-8").split("\n").slice(7, 10).join("\n");
			expect(output).toContain(native);
			expect(output).not.toContain(END_MARKER);
			expect(output).not.toContain("<skill_context>");
			expect(output).not.toContain("First load:");
		} finally {
			built.cleanup();
		}
	});
});
