import { afterAll, beforeAll, describe, it, expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createEventBus, SessionManager, type SlashCommandInfo } from "@earendil-works/pi-coding-agent";
import { cliSkillPaths, resultConfirmsSkillBody } from "../src/index";
import { createSkillCatalog, hasAutoInjectableGlobs, type SkillCommand } from "../src/skill-catalog";
import { loadSkillCommands } from "./support/skill-commands";

/**
 * The catalog never discovers skills itself: it is a projection of pi's loaded
 * skill set, read from `pi.getCommands()`. The discovery tests give the fake pi
 * the answer pi's real resource loader produces (tests/support/skill-commands.ts:
 * settings, packages, default roots, .agents roots, trust gating) and observe the
 * catalog through the tool_result enrichment seam. The sync tests drive
 * `catalog.sync` directly.
 */

type TextBlock = { type: "text"; text: string };
type ToolResultEvent = {
	type: "tool_result";
	toolCallId: string;
	toolName: string;
	input: Record<string, unknown>;
	content: TextBlock[];
	isError: boolean;
};
type FakeContext = { cwd: string; isProjectTrusted: () => boolean; hasUI: boolean; sessionManager: SessionManager };
type Handler = (event: unknown, ctx: FakeContext) => unknown | Promise<unknown>;

function makeFakePi(cwd: string, trusted: boolean, commands: SlashCommandInfo[]) {
	const handlers = new Map<string, Handler[]>();
	const sessionManager = SessionManager.inMemory(cwd);
	const ctx: FakeContext = { cwd, isProjectTrusted: () => trusted, hasUI: false, sessionManager };
	const pi = {
		events: createEventBus(),
		on: (event: string, handler: Handler) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerMessageRenderer: () => {},
		getCommands: () => commands,
		sendMessage: () => {},
	};
	return {
		pi,
		emit: async (event: string, payload: unknown) => {
			let result: unknown;
			for (const handler of handlers.get(event) ?? []) {
				result = await handler(payload, ctx);
			}
			return result;
		},
	};
}

async function setupProject(files: Record<string, string>, trusted = true) {
	const root = mkdtempSync(join(tmpdir(), "pi-better-skills-discovery-"));
	for (const [relative, content] of Object.entries(files)) {
		const full = join(root, relative);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content, "utf-8");
	}
	// Hermetic bootstrap: PI_CODING_AGENT_DIR isolates pi's agent dir
	// (~/.pi/agent) and HOME isolates the cross-agent ~/.agents/skills dir
	// the package manager also scans, so discovery never reads the
	// developer's real global skills, packages, or settings during tests.
	const agentDir = mkdtempSync(join(tmpdir(), "pi-better-skills-agentdir-"));
	const homeDir = mkdtempSync(join(tmpdir(), "pi-better-skills-home-"));
	const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	process.env.HOME = homeDir;
	const extension = (await import("../src/index")).default;
	const { pi, emit } = makeFakePi(root, trusted, await loadSkillCommands(root, { trusted }));
	(extension as (pi: unknown) => void)(pi);
	await emit("session_start", {});
	return {
		root,
		emit,
		readEvent: (skillPath: string, body: string): ToolResultEvent => ({
			type: "tool_result",
			toolCallId: "call-1",
			toolName: "read",
			input: { path: skillPath },
			content: [{ type: "text", text: body }],
			isError: false,
		}),
		cleanup: () => {
			if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
			if (previousHome === undefined) delete process.env.HOME;
			else process.env.HOME = previousHome;
			rmSync(root, { recursive: true, force: true });
			rmSync(agentDir, { recursive: true, force: true });
			rmSync(homeDir, { recursive: true, force: true });
		},
	};
}

const SKILL = (name: string) => `---
name: ${name}
description: Discovery test skill
---

${name} body marker.
`;

describe("cliSkillPaths", () => {
	it("collects --skill <path> and --skill=<path> forms", () => {
		expect(
			cliSkillPaths(["pi", "-p", "--skill", "/tmp/a", "--skill=/tmp/b", "--skill", "~/c", "prompt"]),
		).toEqual(["/tmp/a", "/tmp/b", join(homedir(), "c")]);
	});

	it("returns empty when no --skill flags are present", () => {
		expect(cliSkillPaths(["pi", "-p", "hello"])).toEqual([]);
	});
});

describe("discovery through pi's loaded skills (getCommands)", () => {
	it("discovers project .pi/skills through the canonical resolution", async () => {
		const project = await setupProject({ ".pi/skills/probe/SKILL.md": SKILL("probe") });
		try {
			const skillPath = join(project.root, ".pi/skills/probe/SKILL.md");
			const result = await project.emit("tool_result", project.readEvent(skillPath, SKILL("probe")));
			const blocks = (result as { content?: TextBlock[] } | undefined)?.content ?? [];
			expect(blocks[0]?.text).toContain("<skill_context>");
		} finally {
			project.cleanup();
		}
	});

	it("discovers project .agents/skills when trusted", async () => {
		const project = await setupProject({ ".agents/skills/agents-probe/SKILL.md": SKILL("agents-probe") });
		try {
			const skillPath = join(project.root, ".agents/skills/agents-probe/SKILL.md");
			const result = await project.emit("tool_result", project.readEvent(skillPath, SKILL("agents-probe")));
			const blocks = (result as { content?: TextBlock[] } | undefined)?.content ?? [];
			expect(blocks[0]?.text).toContain("<skill_context>");
		} finally {
			project.cleanup();
		}
	});
	it("leaves results alone when the producing tool claims explicit skill ownership", async () => {
		const project = await setupProject({ ".pi/skills/probe/SKILL.md": SKILL("probe") });
		try {
			const skillPath = join(project.root, ".pi/skills/probe/SKILL.md");
			const event = project.readEvent(skillPath, SKILL("probe"));
			const owned = { ...event, details: { piBetterSkills: { version: 1, handling: "explicit" } } };
			expect(await project.emit("tool_result", owned)).toBeUndefined();
			const future = { ...event, details: { piBetterSkills: { version: 2, handling: "explicit" } } };
			const blocks = ((await project.emit("tool_result", future)) as { content?: TextBlock[] } | undefined)?.content ?? [];
			expect(blocks[0]?.text).toContain("<skill_context>");
		} finally {
			project.cleanup();
		}
	});

	it("discovers a settings skills array entry from project settings", async () => {
		const project = await setupProject({
			".pi/settings.json": JSON.stringify({ skills: ["extra-skills"] }),
			"extra-skills/settings-probe/SKILL.md": SKILL("settings-probe"),
		});
		try {
			const skillPath = join(project.root, "extra-skills/settings-probe/SKILL.md");
			const result = await project.emit("tool_result", project.readEvent(skillPath, SKILL("settings-probe")));
			const blocks = (result as { content?: TextBlock[] } | undefined)?.content ?? [];
			expect(blocks[0]?.text).toContain("<skill_context>");
		} finally {
			project.cleanup();
		}
	});

	it("keeps project skills out of the catalog until the project is trusted", async () => {
		const project = await setupProject(
			{
				".pi/skills/probe/SKILL.md": `---
name: probe
description: Discovery test skill
globs: ["**/*.probe"]
---

probe body marker.
`,
				"src/thing.probe": "content",
			},
			false,
		);
		try {
			// A glob-matching file read must not inject the untrusted skill body.
			const result = await project.emit("tool_result", {
				type: "tool_result",
				toolCallId: "call-1",
				toolName: "read",
				input: { path: join(project.root, "src/thing.probe") },
				content: [{ type: "text", text: "content" }],
				isError: false,
			});
			const blocks = (result as { content?: TextBlock[] } | undefined)?.content ?? [];
			expect(blocks[0]?.text ?? "content").not.toContain("probe body marker");
		} finally {
			project.cleanup();
		}
	});
});

describe("catalog sync from pi's loaded skills", () => {
	let root: string;
	const skillFile = (name: string, frontmatter = "") => {
		const path = join(root, name, "SKILL.md");
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, `---\nname: ${name}\ndescription: sync fixture\n${frontmatter}---\n\n${name} body.\n`, "utf-8");
		return path;
	};
	const command = (name: string, path: string, source: SkillCommand["source"] = "skill"): SkillCommand => ({
		name: `skill:${name}`,
		source,
		sourceInfo: { path, source: "local", scope: "user", origin: "top-level" },
	});

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "pi-better-skills-sync-"));
	});
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("projects skill entries: prefix stripped, file path from sourceInfo, baseDir from the file", () => {
		const catalog = createSkillCatalog();
		const alpha = skillFile("alpha");
		catalog.sync([
			command("alpha", alpha),
			command("prompt-like", alpha, "prompt"),
			{ name: "plain-command", source: "extension", sourceInfo: { path: alpha, source: "local", scope: "user", origin: "top-level" } },
		]);

		expect(catalog.skillList).toEqual([{ name: "alpha", filePath: alpha, baseDir: dirname(alpha), globs: undefined, disableModelInvocation: undefined }]);
		expect(catalog.skills.get("alpha")).toBe(catalog.skillList[0]);
	});

	it("takes pi's chosen path when a name moves to another file", () => {
		const catalog = createSkillCatalog();
		const shadowed = skillFile("dup-a");
		const winner = skillFile("dup-b");
		catalog.sync([command("dup", shadowed)]);
		catalog.sync([command("dup", winner)]);

		expect(catalog.skills.get("dup")?.filePath).toBe(winner);
		expect(catalog.skills.get("dup")?.baseDir).toBe(dirname(winner));
		expect(catalog.skillList).toHaveLength(1);
	});

	it("drops skills pi no longer loads and clears on an empty snapshot", () => {
		const catalog = createSkillCatalog();
		catalog.sync([command("one", skillFile("one")), command("two", skillFile("two"))]);
		catalog.sync([command("two", skillFile("two"))]);
		expect([...catalog.skills.keys()]).toEqual(["two"]);

		catalog.sync([]);
		expect(catalog.skills.size).toBe(0);
		expect(catalog.skillList).toEqual([]);
	});

	it("notifies only when the loaded set changes and keeps identity otherwise", () => {
		let changes = 0;
		const catalog = createSkillCatalog({ onCatalogChange: () => changes++ });
		const one = skillFile("one");
		catalog.sync([command("one", one)]);
		const first = catalog.skills;
		catalog.sync([command("one", one)]);
		expect(changes).toBe(1);
		expect(catalog.skills).toBe(first);

		catalog.sync([]);
		expect(changes).toBe(2);
		catalog.sync([]);
		expect(changes).toBe(2);
	});

	it("keeps disable-model-invocation skills, with glob injection off", () => {
		const catalog = createSkillCatalog();
		const manual = skillFile("manual", 'disable-model-invocation: true\nglobs: ["**/*.manual"]\n');
		const auto = skillFile("auto", 'globs: ["**/*.auto"]\n');
		catalog.sync([command("manual", manual), command("auto", auto)]);

		const manualRecord = catalog.skills.get("manual")!;
		expect(manualRecord.disableModelInvocation).toBe(true);
		expect(manualRecord.globs).toEqual(["**/*.manual"]);
		expect(hasAutoInjectableGlobs(manualRecord)).toBe(false);
		expect(hasAutoInjectableGlobs(catalog.skills.get("auto")!)).toBe(true);
	});

	// pi docs/skills.md: "Name collisions keep the first discovered skill"; getCommands lists skills in discovery order.
	it("keeps the first entry when one snapshot names a skill twice", () => {
		const catalog = createSkillCatalog();
		const first = skillFile("twice-a");
		const second = skillFile("twice-b");
		catalog.sync([command("twice", first), command("twice", second)]);

		expect(catalog.skills.get("twice")?.filePath).toBe(first);
		expect(catalog.skillList).toHaveLength(1);
	});

	// pi names skill commands "skill:<name>" (tests/support/skill-commands.ts mirrors agent-session.js).
	it("ignores skill-source entries outside the skill:<name> namespace", () => {
		const catalog = createSkillCatalog();
		const path = skillFile("namespaced");
		catalog.sync([
			{ name: "other:ghost", source: "skill", sourceInfo: { path, source: "local", scope: "user", origin: "top-level" } },
			command("namespaced", path),
		]);

		expect([...catalog.skills.keys()]).toEqual(["namespaced"]);
	});

	it("ignores a skill entry that names no file", () => {
		const catalog = createSkillCatalog();
		catalog.sync([command("pathless", "")]);

		expect(catalog.skillList).toEqual([]);
	});

	it("reads pi's commands only while connected: pi's action methods throw outside the session", () => {
		const catalog = createSkillCatalog();
		const one = skillFile("one");
		let reads = 0;
		const pi = () => {
			reads++;
			return [command("one", one)];
		};

		catalog.syncFromPi();
		expect(reads).toBe(0);
		expect(catalog.skillList).toEqual([]);

		catalog.connect(pi);
		catalog.syncFromPi();
		expect(reads).toBe(1);
		expect([...catalog.skills.keys()]).toEqual(["one"]);

		catalog.disconnect();
		catalog.syncFromPi();
		expect(reads).toBe(1);
		// A disconnected catalog keeps its last projection; it is not emptied.
		expect([...catalog.skills.keys()]).toEqual(["one"]);
	});
});

describe("catalog skill-resource resolution", () => {
	let root: string;
	const write = (relative: string) => {
		const path = join(root, relative);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "content", "utf-8");
		return path;
	};
	const record = (name: string): SkillCommand => {
		const path = write(join(name, "SKILL.md"));
		writeFileSync(path, "---\nname: " + name + "\ndescription: resource fixture\n---\n\nBody.\n", "utf-8");
		return { name: "skill:" + name, source: "skill", sourceInfo: { path, source: "local", scope: "user", origin: "top-level" } };
	};

	beforeAll(() => {
		root = mkdtempSync(join(tmpdir(), "pi-better-skills-resources-"));
	});
	afterAll(() => {
		rmSync(root, { recursive: true, force: true });
	});

	// resolveRelativeResource: "resolved against one preferred skill or the one skill that owns it".
	it("resolves against the preferred skill alone, even when another skill has the same file", () => {
		const catalog = createSkillCatalog();
		catalog.sync([record("pref-a"), record("pref-b")]);
		const sharedA = write("pref-a/shared.md");
		write("pref-b/shared.md");
		write("pref-b/scripts/only-b.sh");
		const preferred = catalog.skills.get("pref-a")!;

		expect(catalog.resolveRelativeResource("shared.md", preferred)).toBe(sharedA);
		expect(catalog.resolveRelativeResource("scripts/only-b.sh", preferred)).toBeUndefined();
	});

	it("resolves without a preferred skill only when exactly one skill owns the file", () => {
		const catalog = createSkillCatalog();
		catalog.sync([record("own-a"), record("own-b")]);
		write("own-a/shared.md");
		write("own-b/shared.md");
		const onlyA = write("own-a/scripts/only-a.sh");

		expect(catalog.resolveRelativeResource("scripts/only-a.sh")).toBe(onlyA);
		expect(catalog.resolveRelativeResource("shared.md")).toBeUndefined();
		expect(catalog.resolveRelativeResource("missing.md")).toBeUndefined();
	});

	it("never resolves a path that climbs out of every skill directory", () => {
		const catalog = createSkillCatalog();
		catalog.sync([record("climb")]);
		write("climb-outside.txt");
		write("climb/scripts/keep.txt");

		expect(catalog.resolveRelativeResource("scripts/../../climb-outside.txt")).toBeUndefined();
		expect(catalog.resolveRelativeResource("scripts/../../climb-outside.txt", catalog.skills.get("climb"))).toBeUndefined();
		expect(catalog.resolveRelativeResource("scripts/keep.txt")).toBe(join(root, "climb/scripts/keep.txt"));
	});
});

describe("resultConfirmsSkillBody", () => {
	const body = "# Title\n\nFirst paragraph with plenty of text to span the hundred-character prefix window used for confirmation.";

	it("confirms when the result contains the body (cat/head style output)", () => {
		expect(resultConfirmsSkillBody(`whatever\n\n${body}\ntrailer`, body)).toBe(true);
		// Partial reads confirm when they cover the 80-char prefix.
		expect(resultConfirmsSkillBody(body.slice(0, 90), body)).toBe(true);
		expect(resultConfirmsSkillBody("# Title", body)).toBe(false);
	});

	it("rejects metadata-only or path-echoing results", () => {
		expect(resultConfirmsSkillBody("stat: /skills/x/SKILL.md 1204 bytes", body)).toBe(false);
		expect(resultConfirmsSkillBody("echo /skills/x/SKILL.md", body)).toBe(false);
		expect(resultConfirmsSkillBody("", body)).toBe(false);
	});
});
