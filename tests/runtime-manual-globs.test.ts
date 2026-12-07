import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createAgentSession,
	createReadTool,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
	type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import extension from "../src/index";

/**
 * Glob auto-injection follows the run's effective Manual flag. Another
 * extension (pi-token-burden) can set `disableModelInvocation` on the run's
 * `event.systemPromptOptions.skills` in `before_agent_start`; Pi renders the
 * model's skill catalog from that list. A skill Manual only at run time is not
 * auto-injected, and an authored-Manual skill the user set to Auto is. Real pi
 * session (real runner, read tool and before_agent_start chain); only the model
 * is faux. Both extension load orders run, because handlers run in load order.
 */

const AUTO_BODY = "AUTO-AUTHORED-GLOB-BODY";
const MANUAL_BODY = "MANUAL-AUTHORED-GLOB-BODY";
const AUTO_SKILL = `---\nname: auto-authored\ndescription: Authored Auto\nglobs: ["**/*.auto"]\n---\n\n${AUTO_BODY} instructions.\n`;
const MANUAL_SKILL = `---\nname: manual-authored\ndescription: Authored Manual\ndisable-model-invocation: true\nglobs: ["**/*.manual"]\n---\n\n${MANUAL_BODY} instructions.\n`;

function writeFile(path: string, text: string): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, text);
	return path;
}

/** The user's Manual/Auto choices, applied like pi-token-burden: in place on the run's skill list. */
function runtimeOverride(map: Map<string, boolean>, edit: "in-place" | "replace-list"): ExtensionFactory {
	return (pi: ExtensionAPI) => {
		pi.on("before_agent_start", (event) => {
			const options = event.systemPromptOptions;
			const flag = (skill: { name: string; disableModelInvocation: boolean }) => map.get(skill.name) ?? skill.disableModelInvocation;
			if (edit === "replace-list") {
				options.skills = options.skills.map((skill) => ({ ...skill, disableModelInvocation: flag(skill) }));
				return;
			}
			for (const skill of options.skills) skill.disableModelInvocation = flag(skill);
		});
	};
}

type Fixture = { session: AgentSession; faux: FauxProviderHandle; cwd: string; skillDir: string; errors: unknown[] };

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()!();
});

type StartOptions = {
	edit?: "in-place" | "replace-list";
	followup?: ExtensionFactory;
	/** Only a file tool named `view`: pi then renders no skills section, so the prompt cannot tell the flags. */
	viewOnly?: boolean;
};

async function start(order: "override-first" | "override-last", map: Map<string, boolean>, options: StartOptions = {}): Promise<Fixture> {
	const { edit = "in-place", followup, viewOnly = false } = options;
	const root = realpathSync(mkdtempSync(join(tmpdir(), "pbs-runtime-manual-")));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(join(cwd, ".git"), { recursive: true });
	const skillDir = join(root, "skills");
	writeFile(join(skillDir, "auto-authored", "SKILL.md"), AUTO_SKILL);
	writeFile(join(skillDir, "manual-authored", "SKILL.md"), MANUAL_SKILL);
	writeFile(join(cwd, "src", "a.auto"), "auto file");
	writeFile(join(cwd, "src", "b.manual"), "manual file");
	const previousEnv = {
		HOME: process.env.HOME,
		PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
		PI_BETTER_SKILLS_NO_PI_DOCS: process.env.PI_BETTER_SKILLS_NO_PI_DOCS,
	};
	process.env.HOME = join(root, "home");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.PI_BETTER_SKILLS_NO_PI_DOCS = "1";
	let session: AgentSession | undefined;
	cleanups.push(() => {
		session?.dispose();
		for (const [key, value] of Object.entries(previousEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		rmSync(root, { recursive: true, force: true });
	});
	const faux = fauxProvider();
	const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
	runtime.registerNativeProvider(faux.provider);
	const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
	const override = runtimeOverride(map, edit);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
		additionalSkillPaths: [skillDir],
		extensionFactories: [...(order === "override-first" ? [override, extension] : [extension, override]), ...(followup ? [followup] : [])],
	});
	await loader.reload();
	({ session } = await createAgentSession({
		cwd,
		agentDir,
		settingsManager,
		resourceLoader: loader,
		sessionManager: SessionManager.inMemory(cwd),
		modelRuntime: runtime,
		model: faux.getModel(),
		thinkingLevel: "off",
		tools: viewOnly ? ["view"] : ["read"],
		customTools: viewOnly ? [{ ...createReadTool(cwd), name: "view" }] : undefined,
	}));
	const errors: unknown[] = [];
	await session.bindExtensions({ onError: (error) => errors.push(error) });
	return { session, faux, cwd, skillDir, errors };
}

/** One run whose only tool call reads `path`; returns that tool result's text. `idle` starts it with an idle triggerTurn message. */
async function readInRun(fixture: Fixture, path: string, idle = false, tool = "read"): Promise<string> {
	const before = fixture.session.messages.length;
	fixture.faux.setResponses([() => fauxAssistantMessage([fauxToolCall(tool, { path })]), () => fauxAssistantMessage("ok")]);
	if (idle) await fixture.session.sendCustomMessage({ customType: "trigger", content: `look at ${path}`, display: false }, { triggerTurn: true });
	else await fixture.session.prompt(`look at ${path}`);
	const result = fixture.session.messages.slice(before).find((message) => message.role === "toolResult");
	if (!result || result.role !== "toolResult") throw new Error(`no tool result for read ${path}`);
	return result.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

const orders = ["override-first", "override-last"] as const;

describe("glob auto-injection follows the run's effective Manual flag (real pi session)", () => {
	it.each(orders)("does not inject a skill set to Manual at run time (%s)", async (order) => {
		const fixture = await start(order, new Map([["auto-authored", true]]));
		const text = await readInRun(fixture, "src/a.auto");
		expect(text).toContain("auto file");
		expect(text).not.toContain(AUTO_BODY);
		expect(fixture.errors).toEqual([]);
	});

	it.each(orders)("injects an authored-Manual skill set to Auto at run time (%s)", async (order) => {
		const fixture = await start(order, new Map([["manual-authored", false]]));
		const text = await readInRun(fixture, "src/b.manual");
		expect(text).toContain(MANUAL_BODY);
		expect(fixture.errors).toEqual([]);
	});

	// Pi's options are mutable: a handler may also assign a new skills list.
	it.each(orders)("follows a run-time choice made by replacing the skills list (%s)", async (order) => {
		const fixture = await start(
			order,
			new Map([
				["auto-authored", true],
				["manual-authored", false],
			]),
			{ edit: "replace-list" },
		);
		expect(await readInRun(fixture, "src/a.auto")).not.toContain(AUTO_BODY);
		expect(await readInRun(fixture, "src/b.manual")).toContain(MANUAL_BODY);
	});

	// The run's options decide even when the prompt shows no skills section to read the flags from.
	it.each(orders)("follows the run-time choice with a toolset whose prompt lists no skills (%s)", async (order) => {
		const fixture = await start(
			order,
			new Map([
				["auto-authored", true],
				["manual-authored", false],
			]),
			{ viewOnly: true },
		);
		expect(await readInRun(fixture, "src/a.auto", false, "view")).not.toContain(AUTO_BODY);
		expect(await readInRun(fixture, "src/b.manual", false, "view")).toContain(MANUAL_BODY);
	});

	it("keeps the authored flags when no run-time choice names the skill", async () => {
		const fixture = await start("override-last", new Map());
		expect(await readInRun(fixture, "src/b.manual")).not.toContain(MANUAL_BODY);
		expect(await readInRun(fixture, "src/a.auto")).toContain(AUTO_BODY);
	});

	it.each(orders)("reads each run's own choice: Manual in one run, Auto in the next (%s)", async (order) => {
		const map = new Map([["auto-authored", true]]);
		const fixture = await start(order, map);
		expect(await readInRun(fixture, "src/a.auto")).not.toContain(AUTO_BODY);
		map.delete("auto-authored");
		expect(await readInRun(fixture, "src/a.auto")).toContain(AUTO_BODY);
	});

	it.each(orders)("reads each run's own choice: authored Manual in one run, Auto in the next (%s)", async (order) => {
		const map = new Map<string, boolean>();
		const fixture = await start(order, map);
		expect(await readInRun(fixture, "src/b.manual")).not.toContain(MANUAL_BODY);
		map.set("manual-authored", false);
		expect(await readInRun(fixture, "src/b.manual")).toContain(MANUAL_BODY);
	});

	it.each(orders)("leaves explicit delivery of a run-time Manual skill unchanged (%s)", async (order) => {
		const fixture = await start(order, new Map([["auto-authored", true]]));
		const text = await readInRun(fixture, join(fixture.skillDir, "auto-authored", "SKILL.md"));
		expect(text).toContain(AUTO_BODY);
		expect(text).toContain("<skill_context>");
	});
});

/** A run without a tool call; its prompt (with this run's flags) persists on the branch. */
async function plainRun(fixture: Fixture, text: string): Promise<string> {
	fixture.faux.setResponses([() => fauxAssistantMessage(text)]);
	await fixture.session.prompt(text);
	const leaf = fixture.session.sessionManager.getLeafId();
	if (!leaf) throw new Error("no leaf after a run");
	return leaf;
}

describe("current pi: the hook's choice after navigation and reload (real pi session)", () => {
	// pi >= 1.3.0 fires before_agent_start for idle triggered turns too, so the
	// choice in force when the turn starts decides, on any branch.
	it.each(orders)("after navigation, an idle turn follows a Manual choice made since (%s)", async (order) => {
		const map = new Map<string, boolean>();
		const fixture = await start(order, map);
		const first = await plainRun(fixture, "first");
		await plainRun(fixture, "second");
		await fixture.session.navigateTree(first);
		map.set("auto-authored", true);
		expect(await readInRun(fixture, "src/a.auto", true)).not.toContain(AUTO_BODY);
	});

	it.each(orders)("after navigation, an idle turn follows an Auto choice made since for an authored-Manual skill (%s)", async (order) => {
		const map = new Map<string, boolean>();
		const fixture = await start(order, map);
		const first = await plainRun(fixture, "first");
		await plainRun(fixture, "second");
		await fixture.session.navigateTree(first);
		map.set("manual-authored", false);
		expect(await readInRun(fixture, "src/b.manual", true)).toContain(MANUAL_BODY);
	});

	it.each(orders)("after reload, an idle turn follows the Manual choice (%s)", async (order) => {
		const fixture = await start(order, new Map([["auto-authored", true]]));
		await plainRun(fixture, "first");
		await fixture.session.reload();
		expect(await readInRun(fixture, "src/a.auto", true)).not.toContain(AUTO_BODY);
		expect(fixture.errors).toEqual([]);
	});

	it.each(orders)("after reload, an idle turn follows the Auto choice for an authored-Manual skill (%s)", async (order) => {
		const fixture = await start(order, new Map([["manual-authored", false]]));
		await plainRun(fixture, "first");
		await fixture.session.reload();
		expect(await readInRun(fixture, "src/b.manual", true)).toContain(MANUAL_BODY);
		expect(fixture.errors).toEqual([]);
	});
});

it.each([
	{ skill: "auto-authored", manual: true, path: "src/a.auto", body: AUTO_BODY },
	{ skill: "manual-authored", manual: false, path: "src/b.manual", body: MANUAL_BODY },
])("keeps the $skill override through a queued continuation", async ({ skill, manual, path, body }) => {
	let queued = false;
	const followup: ExtensionFactory = (pi) => {
		pi.on("agent_end", () => {
			if (queued) return;
			queued = true;
			pi.sendMessage({ customType: "follow", content: "continue", display: false }, { triggerTurn: true });
		});
	};
	const fixture = await start("override-last", new Map([[skill, manual]]), { viewOnly: true, followup });
	fixture.faux.setResponses([
		() => fauxAssistantMessage("first"),
		() => fauxAssistantMessage([fauxToolCall("view", { path })]),
		() => fauxAssistantMessage("done"),
	]);
	await fixture.session.prompt("start");
	const result = fixture.session.messages.find((message) => message.role === "toolResult");
	if (!result || result.role !== "toolResult" || result.isError) throw new Error("continuation did not read " + path);
	expect(result.content.some((block) => block.type === "text" && block.text.includes(body))).toBe(!manual);
	expect(fixture.errors).toEqual([]);
});
