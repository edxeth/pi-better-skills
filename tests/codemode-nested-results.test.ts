import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	ModelRuntime,
	SessionManager,
	SettingsManager,
	type AgentSession,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxProviderHandle } from "@earendil-works/pi-ai";
import registerExtension from "../src/index";
import { INJECT_REFERENCES_ENV } from "../src/reference-settings";
import { withEnv, withInjectedReferences } from "./support/env";
import { cleanupAndRethrow } from "./support/cleanup";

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

/** `skills`: more SKILL.md files under the agent's skills directory, by skill name. */
/** `reasoning`: a faux model that accepts thinking levels, so a skill's thinking switch is observable. */
type FixtureOptions = { exclude?: string[]; extensions?: Array<(pi: ExtensionAPI) => void>; reasoning?: boolean };

async function fixture(skills: Record<string, string> = {}, options: FixtureOptions = {}): Promise<Fixture> {
	const root = mkdtempSync(join(tmpdir(), "codemode-nested-"));
	const agentDir = join(root, "agent");
	const cwd = join(root, "workspace");
	const skillPath = join(agentDir, "skills", "fixture", "SKILL.md");
	mkdirSync(join(agentDir, "skills", "fixture"), { recursive: true });
	// Each workspace is its own repository root, so pi's ancestor walk stops here.
	mkdirSync(join(cwd, ".git"), { recursive: true });
	writeFileSync(skillPath, fixtureSkill());
	for (const [name, text] of Object.entries(skills)) {
		mkdirSync(join(agentDir, "skills", name), { recursive: true });
		writeFileSync(join(agentDir, "skills", name, "SKILL.md"), text);
	}
	if (options.exclude) writeFileSync(join(agentDir, "pi-better-skills.json"), JSON.stringify({ references: { exclude: options.exclude } }));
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
		const faux = options.reasoning ? fauxProvider({ models: [{ id: "faux-reasoning", reasoning: true }] }) : fauxProvider();
		const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
		runtime.registerNativeProvider(faux.provider);
		const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
		const loader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noExtensions: true,
			noContextFiles: true,
			noPromptTemplates: true,
			noThemes: true,
			skillsOverride: (result) => ({ ...result, skills: result.skills.filter((skill) => skill.filePath.startsWith(agentDir + "/")) }),
			// The user's setting: read and bash are reachable only from scripts.
			extensionFactories: [createCodemodeExtension({ mode: "only" }), registerExtension, ...(options.extensions ?? [])],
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
			tools: ["codemode", "read", "bash"],
		});
		session = created;
		const errors: unknown[] = [];
		await created.bindExtensions({ onError: (error) => errors.push(error) });
		return {
			session: created,
			faux,
			skillPath,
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

/** The model-facing text blocks of the last codemode result in the session. */
function codemodeResultBlocks(session: AgentSession): string[] {
	const results = session.messages.filter((message) => message.role === "toolResult" && message.toolName === "codemode");
	const content = (results.at(-1) as { content: Array<{ type: string; text?: string }> }).content;
	return content.filter((block) => block.type === "text").map((block) => block.text ?? "");
}

/** The model-facing text of the one codemode result in the session. */
function codemodeResultText(session: AgentSession): string {
	expect(session.messages.filter((message) => message.role === "toolResult" && message.toolName === "codemode")).toHaveLength(1);
	return codemodeResultBlocks(session).join("\n");
}

async function runScriptBlocks(built: Fixture, prompt: string, code: string): Promise<string[]> {
	built.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("codemode", { code })]), () => fauxAssistantMessage("done")]);
	await built.session.prompt(prompt);
	return codemodeResultBlocks(built.session);
}

async function runScript(built: Fixture, prompt: string, code: string): Promise<string> {
	await runScriptBlocks(built, prompt, code);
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

// Issue: a script that returns a SKILL.md inside a JSON value (`return [a, b.output]`) showed the model the
// whole body only as an escaped string, and the skills that body names never arrived. The model picks how it
// loads a skill, so the reference list and the injected chain must not depend on that choice.
describe("skills named by a skill a codemode script returns as escaped text", () => {
	const PARENT = [
		"---",
		"name: relay-parent",
		"description: Parent guide that names a Manual skill",
		"---",
		"",
		"# Relay parent",
		"",
		"Step 1: list every command that the README names.",
		"Step 2: compare each command with the CLI help output.",
		"Step 3: write each fix to the `/relay-child` standard.",
		"Step 4: run the README examples once more after the fixes.",
		"",
	].join("\n");
	const CHILD = [
		"---",
		"name: relay-child",
		"description: Manual writing standard",
		"disable-model-invocation: true",
		"---",
		"",
		"RELAY-CHILD-BODY: short sentences. Then apply `/relay-grandchild`.",
		"",
	].join("\n");
	const GRANDCHILD = [
		"---",
		"name: relay-grandchild",
		"description: Manual style pass",
		"disable-model-invocation: true",
		"---",
		"",
		"RELAY-GRANDCHILD-BODY",
		"",
	].join("\n");
	const skills = { "relay-parent": PARENT, "relay-child": CHILD, "relay-grandchild": GRANDCHILD };
	const parentPath = (built: Fixture) => join(dirname(built.skillPath), "..", "relay-parent", "SKILL.md");
	const read = (built: Fixture) => "const a = await tools.read({path: " + JSON.stringify(parentPath(built)) + "});\n";
	const countOf = (text: string, needle: string) => text.split(needle).length - 1;

	const scripts: Array<[string, string]> = [
		["an array with the bash output (the reported script)", 'const b = await tools.bash({command: "echo status"});\nreturn [a, b.output];'],
		["an object with the whole bash result", 'const b = await tools.bash({command: "echo status"});\nreturn {a, b};'],
		["JSON.stringify text", "text(JSON.stringify({skill: a}));"],
	];

	for (const [label, rest] of scripts) {
		it("with the restore switch, injects the referenced chain once for " + label + " and keeps the script's output exact", async () => {
			await withInjectedReferences(async () => {
				const built = await fixture(skills);
				try {
					const blocks = await runScriptBlocks(built, "Fix the docs.", read(built) + rest);
					const text = blocks.join("\n");
					// The script's output block stays exact: valid JSON, the body escaped and undecorated.
					const output = blocks.find((block) => block.includes(JSON.stringify(PARENT)));
					expect(output).toBeDefined();
					expect(() => JSON.parse(output!)).not.toThrow();
					expect(output).not.toContain("skill_context");
					expect(output).not.toContain("RELAY-CHILD-BODY");
					expect(countOf(text, '<skill name="relay-child"')).toBe(1);
					expect(countOf(text, "RELAY-CHILD-BODY")).toBe(1);
					expect(countOf(text, '<skill name="relay-grandchild"')).toBe(1);
					expect(countOf(text, "RELAY-GRANDCHILD-BODY")).toBe(1);

					// A later load of the same skill is native and adds nothing.
					const again = (await runScriptBlocks(built, "Again.", read(built) + rest)).join("\n");
					expect(again).not.toContain("RELAY-CHILD-BODY");
				} finally {
					built.cleanup();
				}
			});
		});
	}

	it("with the restore switch, does not inject a referenced skill that an earlier escaped load injected", async () => {
		await withInjectedReferences(async () => {
			const other = PARENT.replace("name: relay-parent", "name: relay-other").replace("# Relay parent", "# Relay other");
			const built = await fixture({ ...skills, "relay-other": other });
			try {
				const first = (await runScriptBlocks(built, "Fix the docs.", read(built) + scripts[0]![1])).join("\n");
				expect(countOf(first, "RELAY-CHILD-BODY")).toBe(1);
				const otherPath = join(dirname(parentPath(built)), "..", "relay-other", "SKILL.md");
				const second = (
					await runScriptBlocks(built, "And the other docs.", "const a = await tools.read({path: " + JSON.stringify(otherPath) + "});\nreturn [a];")
				).join("\n");
				expect(second).toContain(JSON.stringify(other));
				expect(second).not.toContain("RELAY-CHILD-BODY");
			} finally {
				built.cleanup();
			}
		});
	});

	it("lists the referenced skill once for the reported script", async () => {
		await withEnv(INJECT_REFERENCES_ENV, "0", async () => {
			const built = await fixture(skills);
			try {
				const text = (await runScriptBlocks(built, "Fix the docs.", read(built) + scripts[0]![1])).join("\n");
				expect(countOf(text, "<referenced_skills>")).toBe(1);
				expect(text).toContain("<name>relay-child</name>");
				expect(text).not.toContain("RELAY-CHILD-BODY");
			} finally {
				built.cleanup();
			}
		});
	});

	it("with the restore switch, injects nothing for two escaped lines of the skill", async () => {
		await withInjectedReferences(async () => {
			const built = await fixture(skills);
			try {
				const text = (await runScriptBlocks(built, "Fix the docs.", read(built) + 'return [a.split("\\n").slice(8, 10).join("\\n")];')).join("\n");
				expect(text).toContain("Step 3: write each fix");
				expect(text).not.toContain("RELAY-CHILD-BODY");
				expect(text).not.toContain("<referenced_skills>");
			} finally {
				built.cleanup();
			}
		});
	});

	// Each skill a script shows whole gets its references; a skill shown whole in the same result is not injected again.
	it("with the restore switch, injects the chain of each skill a script returns whole, skipping one it already shows", async () => {
		await withInjectedReferences(async () => {
			const built = await fixture(skills);
			try {
				const other = join(dirname(parentPath(built)), "..", "relay-grandchild", "SKILL.md");
				const code = read(built) + "const f = await tools.read({path: " + JSON.stringify(other) + "});\nreturn [a, f];";
				const blocks = await runScriptBlocks(built, "Fix the docs.", code);
				const text = blocks.join("\n");
				expect(blocks.some((block) => block.includes(JSON.stringify(PARENT)) && block.includes(JSON.stringify(GRANDCHILD)))).toBe(true);
				expect(countOf(text, '<skill name="relay-child"')).toBe(1);
				expect(text).not.toContain('<skill name="relay-grandchild"');
			} finally {
				built.cleanup();
			}
		});
	});
});

// Review cases for whole-body attribution: every skill whose whole body a result shows, as printed or inside an
// escaped string, gets its references once; ambiguous or partial matches get nothing, and the output stays exact.
describe("references of every skill a codemode result shows whole", () => {
	const CHILD = "---\nname: relay-child\ndescription: Child guide\ndisable-model-invocation: true\n---\nCHILD PRIVATE BODY\n";
	const OTHER_CHILD = "---\nname: other-child\ndescription: Other child guide\n---\nOTHER CHILD BODY\n";
	const skill = (name: string, lines: string[], description = "Guide " + name) =>
		["---", "name: " + name, "description: " + description, "---", "", ...lines, ""].join("\n");
	const pathOf = (built: Fixture, name: string) => join(dirname(built.skillPath), "..", name, "SKILL.md");
	const readAs = (built: Fixture, variable: string, name: string) =>
		"const " + variable + " = await tools.read({path: " + JSON.stringify(pathOf(built, name)) + "});\n";
	const longOpening = (extra: string) => skill("relay-parent", ["A".repeat(100), "Use `/relay-child`.", extra, "Last distinct line for the parent body."]);
	const PARENT = skill("relay-parent", ["# Parent", "Use `/relay-child`.", "More guidance for the parent skill.", "Last guidance for the parent skill."]);
	const OTHER = skill("relay-other", ["# Other", "Use `/other-child`.", "Other skill unique first line.", "Other skill unique second line."]);

	async function inject(skills: Record<string, string>, run: (built: Fixture) => Promise<void>): Promise<void> {
		await withInjectedReferences(async () => {
			const built = await fixture(skills);
			try {
				await run(built);
			} finally {
				built.cleanup();
			}
		});
	}

	// F1: a 100-character first line also appears verbatim in the JSON, which once made delivery treat the result as a plain partial read.
	it("injects the chain of a body whose long first line shows through the JSON, with the slash escaped", async () => {
		await inject({ "relay-parent": longOpening("Another distinct line for the parent body."), "relay-child": CHILD }, async (built) => {
			const code = readAs(built, "a", "relay-parent") + 'text(JSON.stringify({skill: a}).replaceAll("/", "\\\\/"));';
			const text = (await runScriptBlocks(built, "go", code)).join("\n");
			expect(text.split("CHILD PRIVATE BODY").length - 1).toBe(1);
		});
	});

	it("leaves the status block and a dynamic placeholder inside the JSON untouched", async () => {
		const parent = longOpening("Example dynamic placeholder !`echo example` is part of the source.");
		await withEnv("PI_TRUST_PROJECT_SKILL_SHELL", "1", () =>
			inject({ "relay-parent": parent, "relay-child": CHILD }, async (built) => {
				const blocks = await runScriptBlocks(built, "go", readAs(built, "a", "relay-parent") + "return [a];");
				expect(blocks[0]!.startsWith("Script completed")).toBe(true);
				expect(blocks.some((block) => block.startsWith("[") && JSON.parse(block)[0] === parent)).toBe(true);
				expect(blocks.join("\n")).toContain("CHILD PRIVATE BODY");
			}),
		);
	});

	// F3: a whole body under the three-line run threshold counts when the call names that file.
	it("injects the chain of a short whole body the script returns escaped, without its frontmatter", async () => {
		const short = skill("short-parent", ["# Short", "Use `/relay-child`."]);
		await inject({ "short-parent": short, "relay-child": CHILD }, async (built) => {
			const code = readAs(built, "a", "short-parent") + 'return [a.split("\\n").slice(5).join("\\n")];';
			expect((await runScriptBlocks(built, "go", code)).join("\n")).toContain("CHILD PRIVATE BODY");
		});
	});

	it("injects nothing for a short body a script prints without naming its file", async () => {
		const short = skill("short-parent", ["# Short", "Use `/relay-child`."]);
		await inject({ "short-parent": short, "relay-child": CHILD }, async (built) => {
			const code = "return [" + JSON.stringify("# Short\nUse `/relay-child`.\n") + "];";
			expect((await runScriptBlocks(built, "go", code)).join("\n")).not.toContain("CHILD PRIVATE BODY");
		});
	});

	// F2: each skill shown whole gets its chain, also when the script names several SKILL.md files.
	it("injects the chain of each of two skills a script returns escaped", async () => {
		await inject({ "relay-parent": PARENT, "relay-other": OTHER, "relay-child": CHILD, "other-child": OTHER_CHILD }, async (built) => {
			const code = readAs(built, "a", "relay-parent") + readAs(built, "b", "relay-other") + "return [a, b];";
			const text = (await runScriptBlocks(built, "go", code)).join("\n");
			expect(text.split("CHILD PRIVATE BODY").length - 1).toBe(1);
			expect(text.split("OTHER CHILD BODY").length - 1).toBe(1);
		});
	});

	it("injects the chain of each whole skill a command prints without naming either file", async () => {
		await inject({ "relay-parent": PARENT, "relay-other": OTHER, "relay-child": CHILD, "other-child": OTHER_CHILD }, async (built) => {
			const command = "cat " + dirname(pathOf(built, "relay-parent")) + "/SKILL.m? " + dirname(pathOf(built, "relay-other")) + "/SKILL.m?";
			const text = (await runScriptBlocks(built, "go", "const r = await tools.bash({command: " + JSON.stringify(command) + "});\nreturn [r.output];")).join(
				"\n",
			);
			expect(text).toContain("CHILD PRIVATE BODY");
			expect(text).toContain("OTHER CHILD BODY");
		});
	});

	it("injects the chain of the returned skill when the script also read another it does not return", async () => {
		await inject({ "relay-parent": PARENT, "relay-other": OTHER, "relay-child": CHILD, "other-child": OTHER_CHILD }, async (built) => {
			const code = readAs(built, "a", "relay-parent") + readAs(built, "b", "relay-other") + "return [a];";
			const text = (await runScriptBlocks(built, "go", code)).join("\n");
			expect(text).toContain("CHILD PRIVATE BODY");
			expect(text).not.toContain("OTHER CHILD BODY");
		});
	});

	it("injects nothing for a body that two skills share", async () => {
		const twin = (name: string) => skill(name, ["# Twin", "Use `/relay-child`.", "Twin guidance first line.", "Twin guidance second line."]);
		await inject({ "twin-a": twin("twin-a"), "twin-b": twin("twin-b"), "relay-child": CHILD }, async (built) => {
			const command = "tail -n +6 " + dirname(pathOf(built, "twin-a")) + "/SKILL.m?";
			const text = (await runScriptBlocks(built, "go", "const r = await tools.bash({command: " + JSON.stringify(command) + "});\nreturn [r.output];")).join(
				"\n",
			);
			expect(text).toContain("Twin guidance second line.");
			expect(text).not.toContain("CHILD PRIVATE BODY");
		});
	});

	// F5: references come from the body, not from the frontmatter.
	it("injects nothing for a reference that only the frontmatter holds", async () => {
		const parent = skill(
			"relay-parent",
			["# Parent", "Unique parent first instruction.", "Unique parent second instruction."],
			'"Metadata example `/relay-child`"',
		);
		await inject({ "relay-parent": parent, "relay-child": CHILD }, async (built) => {
			const text = (await runScriptBlocks(built, "go", readAs(built, "a", "relay-parent") + "return [a];")).join("\n");
			expect(text).not.toContain("CHILD PRIVATE BODY");
		});
	});

	// F4: a body inside an escaped string counts as in context, on the branch that holds it.
	const NAMES_PARENT = skill("relay-other", ["# Other", "Other skill unique first line.", "See `/relay-parent`.", "Other skill unique third line."]);
	it("does not inject a skill again that an earlier result showed whole inside a JSON string", async () => {
		await inject({ "relay-parent": PARENT, "relay-other": NAMES_PARENT, "relay-child": CHILD }, async (built) => {
			await runScriptBlocks(built, "go", readAs(built, "a", "relay-parent") + "return [a];");
			const next = (await runScriptBlocks(built, "again", readAs(built, "a", "relay-other") + "return [a];")).join("\n");
			expect(next).not.toContain('<skill name="relay-parent"');
		});
	});

	it("injects that skill again after navigation leaves the branch that showed it", async () => {
		await inject({ "relay-parent": PARENT, "relay-other": NAMES_PARENT, "relay-child": CHILD }, async (built) => {
			built.faux.setResponses([() => fauxAssistantMessage("first")]);
			await built.session.prompt("first");
			const before = built.session.sessionManager.getLeafId()!;
			await runScriptBlocks(built, "go", readAs(built, "a", "relay-parent") + "return [a];");
			await built.session.navigateTree(before);
			const next = (await runScriptBlocks(built, "again", readAs(built, "a", "relay-other") + "return [a];")).join("\n");
			expect(next.split('<skill name="relay-parent"').length - 1).toBe(1);
		});
	});
});

// Closure review: each reference, decoration and shell run is bound to the skill whose own text supplied it, residency
// rests on the persisted result, and a result that gains nothing is not replaced.
describe("per-skill provenance of references, decoration and residency", () => {
	const CHILD = "---\nname: relay-child\ndescription: Child guide\ndisable-model-invocation: true\n---\nCHILD PRIVATE BODY\n";
	const skill = (name: string, lines: string[]) => ["---", "name: " + name, "description: Guide " + name, "---", "", ...lines, ""].join("\n");
	const pathOf = (built: Fixture, name: string) => join(dirname(built.skillPath), "..", name, "SKILL.md");
	const readAs = (built: Fixture, name: string, variable = "a") =>
		"const " + variable + " = await tools.read({path: " + JSON.stringify(pathOf(built, name)) + "});\n";
	const catGlob = (built: Fixture, name: string) => JSON.stringify("cat " + dirname(pathOf(built, name)) + "/SKILL.m?");
	const PARENT = skill("relay-parent", [
		"# Unique parent",
		"First unique parent instruction line.",
		"Use `/relay-child`.",
		"Last unique parent instruction line.",
	]);
	const NAMES_PARENT = skill("relay-other", ["# Unique other", "First unique other instruction.", "See `/relay-parent`.", "Last unique other instruction."]);
	const MIXED = skill("relay-parent", [
		"# Parent title",
		"A first long unique parent instruction line with sufficient content.",
		"A second long unique parent instruction line with sufficient content.",
		"A third long unique parent instruction line with sufficient content.",
		"Use `/relay-child`.",
		"Unique final parent instruction.",
	]);

	async function run(skills: Record<string, string>, body: (built: Fixture) => Promise<void>, options: FixtureOptions = {}, inject = true): Promise<void> {
		await withEnv(INJECT_REFERENCES_ENV, inject ? "1" : "0", () =>
			withEnv("PI_TRUST_PROJECT_SKILL_SHELL", "0", async () => {
				const built = await fixture(skills, options);
				try {
					await body(built);
				} finally {
					built.cleanup();
				}
			}),
		);
	}

	// F1: a plain partial prefix makes the skill direct, but the escaped whole copy beside it stays exact and its chain arrives.
	it("keeps the escaped copy exact beside a plain partial prefix of the same skill, and injects its chain", async () => {
		await run({ "relay-parent": MIXED, "relay-child": CHILD }, async (built) => {
			const code = readAs(built, "relay-parent") + 'text(a.split("\\n").slice(5, 9).join("\\n"));\ntext(JSON.stringify({skill: a}).replaceAll("/", "\\\\/"));';
			const blocks = await runScriptBlocks(built, "go", code);
			expect(blocks[0]!.startsWith("Script completed")).toBe(true);
			expect(blocks.some((block) => block.includes(JSON.stringify({ skill: MIXED }).replaceAll("/", "\\/")))).toBe(true);
			expect(blocks.join("\n").split("CHILD PRIVATE BODY").length - 1).toBe(1);
		});
	});

	// F1 (trust boundary): only the direct skill's own placeholder runs (its skill lies in PI_CODING_AGENT_DIR/skills, a trusted root); one beside it stays exact.
	it("touches only the direct skill's own placeholder, never one in output beside it", async () => {
		const parent = skill("relay-parent", [
			"# Unique parent",
			"First unique parent instruction line.",
			"Own placeholder !`echo OWN-SENTINEL` here.",
			"Last unique parent instruction line.",
		]);
		const neighbor = skill("relay-neighbor", [
			"# Unique neighbor",
			"First unique neighbor instruction.",
			"Neighbor placeholder !`echo ADJACENT-SENTINEL` here.",
			"Last unique neighbor instruction.",
		]);
		await run({ "relay-parent": parent, "relay-neighbor": neighbor }, async (built) => {
			const code =
				readAs(built, "relay-parent") + "text(a);\nconst b = await tools.bash({command: " + catGlob(built, "relay-neighbor") + "});\ntext(b.output);";
			const text = (await runScriptBlocks(built, "go", code)).join("\n");
			expect(text).toContain("Own placeholder OWN-SENTINEL here.");
			expect(text).toContain("Neighbor placeholder !`echo ADJACENT-SENTINEL` here.");
			expect(text).not.toContain("Neighbor placeholder ADJACENT-SENTINEL here.");
			expect(text.split("<skill_context>").length - 1).toBe(1);
		});
	});

	// F5: the direct skill's references come from its own body, not from an excluded sibling printed beside it.
	it("does not inject a child that only an excluded sibling beside the direct skill names", async () => {
		const plain = skill("relay-parent", [
			"# Unique parent",
			"First unique parent instruction line.",
			"Second unique parent instruction line.",
			"Third unique parent instruction line.",
		]);
		const excluded = skill("relay-excluded", [
			"# Unique excluded",
			"First unique excluded instruction.",
			"Use `/relay-child`.",
			"Last unique excluded instruction.",
		]);
		await run(
			{ "relay-parent": plain, "relay-excluded": excluded, "relay-child": CHILD },
			async (built) => {
				const code =
					readAs(built, "relay-parent") + "text(a);\nconst b = await tools.bash({command: " + catGlob(built, "relay-excluded") + "});\nreturn [b.output];";
				expect((await runScriptBlocks(built, "go", code)).join("\n")).not.toContain("CHILD PRIVATE BODY");
			},
			{ exclude: ["relay-excluded"] },
		);
	});

	// F4: a skill the same result shows whole is reserved before the direct skill's references expand.
	it("does not inject a child that the same result already shows whole beside its direct parent", async () => {
		const child = skill("relay-child", [
			"# Unique child",
			"First unique child instruction line.",
			"Second unique child instruction line.",
			"Third unique child instruction line.",
		]);
		await run({ "relay-parent": PARENT, "relay-child": child }, async (built) => {
			const code =
				readAs(built, "relay-parent") + "text(a);\nconst b = await tools.bash({command: " + catGlob(built, "relay-child") + "});\nreturn [b.output];";
			expect((await runScriptBlocks(built, "go", code)).join("\n")).not.toContain('<skill name="relay-child"');
		});
	});

	it("does not inject a skill an escaped result showed whole, after an extension reload", async () => {
		await run({ "relay-parent": PARENT, "relay-other": NAMES_PARENT, "relay-child": CHILD }, async (built) => {
			await runScriptBlocks(built, "go", readAs(built, "relay-parent") + "return [a];");
			await built.session.reload();
			const next = (await runScriptBlocks(built, "again", readAs(built, "relay-other") + "return [a];")).join("\n");
			expect(next).not.toContain('<skill name="relay-parent"');
		});
	});

	it("keeps an escaped skill in context when a later handler removes only its injected child", async () => {
		const stripChild = (pi: ExtensionAPI) => {
			pi.on("tool_result", (event) => {
				const content = event.content as Array<{ type: string; text?: string }>;
				if (!content.some((block) => block.text?.includes('<skill name="relay-child"'))) return;
				return { content: content.filter((block) => !block.text?.includes('<skill name="relay-child"')) as typeof event.content };
			});
		};
		await run(
			{ "relay-parent": PARENT, "relay-other": NAMES_PARENT, "relay-child": CHILD },
			async (built) => {
				expect((await runScriptBlocks(built, "go", readAs(built, "relay-parent") + "return [a];")).join("\n")).not.toContain("CHILD PRIVATE BODY");
				const next = (await runScriptBlocks(built, "again", readAs(built, "relay-other") + "return [a];")).join("\n");
				expect(next).not.toContain('<skill name="relay-parent"');
			},
			{ extensions: [stripChild] },
		);
	});

	// F2: whole files that name themselves by their frontmatter are separate loads even when one body is inside the other.
	const COMMON = ["# Common short guide", "Use `/relay-child`.", "Unique shared body instruction line."];
	const CONTAINED = {
		"relay-parent": skill("relay-parent", COMMON),
		"relay-other": skill("relay-other", [...COMMON, "Additional other instruction."]),
		"relay-child": CHILD,
	};
	it("lists the references of two whole files when one body is contained in the other", async () => {
		await run(
			CONTAINED,
			async (built) => {
				const text = (await runScriptBlocks(built, "go", readAs(built, "relay-parent") + readAs(built, "relay-other", "b") + "return [a, b];")).join("\n");
				expect(text.split("<referenced_skills>").length - 1).toBe(2);
			},
			{},
			false,
		);
	});

	it("injects the child of the contained skill when the containing skill is excluded", async () => {
		await run(
			CONTAINED,
			async (built) => {
				const text = (await runScriptBlocks(built, "go", readAs(built, "relay-parent") + readAs(built, "relay-other", "b") + "return [a, b];")).join("\n");
				expect(text.split("CHILD PRIVATE BODY").length - 1).toBe(1);
			},
			{ exclude: ["relay-other"] },
		);
	});

	// F3: a short whole body counts when the call names the skill's directory in any path form.
	it("injects the chain of a short whole body read through a glob path", async () => {
		const short = skill("relay-parent", ["# relay-parent a unique short guide", "Use `/relay-child` in the context of this guide."]);
		await run({ "relay-parent": short, "relay-child": CHILD }, async (built) => {
			const command = JSON.stringify("tail -n +6 " + dirname(pathOf(built, "relay-parent")) + "/SKILL.m?");
			expect((await runScriptBlocks(built, "go", "const a = await tools.bash({command: " + command + "});\nreturn [a.output];")).join("\n")).toContain(
				"CHILD PRIVATE BODY",
			);
		});
	});

	// F7: a whole skill with nothing to add leaves the tool result unreplaced, structured output included.
	it("keeps a top-level tool's structured output when a skill it shows adds nothing", async () => {
		const plain = skill("relay-parent", [
			"# Unique parent",
			"First unique parent instruction line.",
			"Second unique parent instruction line.",
			"Third unique parent instruction line.",
		]);
		await run({ "relay-parent": plain }, async (built) => {
			const json = join(dirname(dirname(built.skillPath)), "..", "out.json");
			writeFileSync(json, JSON.stringify(plain));
			const ends: Array<{ result?: { structuredContent?: { exit_code?: number }; content?: unknown } }> = [];
			const unsubscribe = built.session.subscribe((event: { type: string }) => {
				if (event.type === "tool_execution_end") ends.push(event as (typeof ends)[number]);
			});
			built.faux.setResponses([() => fauxAssistantMessage([fauxToolCall("bash", { command: "cat " + json })]), () => fauxAssistantMessage("done")]);
			await built.session.prompt("go");
			unsubscribe();
			expect(ends).toHaveLength(1);
			expect(JSON.stringify(ends[0]!.result?.content)).toContain("First unique parent instruction line.");
			expect(ends[0]!.result?.structuredContent?.exit_code).toBe(0);
		});
	});
});

// Reviewer round 3 (pibs-escaped-refs): escaped text limits which block delivery may edit, never whether a completed
// load is the skill in use; short escaped loads stay in context; a one-line body inside JSON stays exact.
describe("escaped partial and short loads", () => {
	const DYN = [
		"---",
		"name: dyn-skill",
		"description: Skill with a placeholder and a thinking override",
		"thinking: high",
		"---",
		"",
		"# Dyn skill",
		"First distinct instruction line of the dyn skill.",
		"Second distinct instruction line of the dyn skill.",
		"Third distinct instruction line of the dyn skill.",
		// The skill's own placeholder; the shell only prints a number.
		"Current value: !`echo DYN-SENTINEL-$((6*7))`",
		"Fourth distinct instruction line of the dyn skill.",
		"Final distinct instruction line of the dyn skill.",
		"",
	].join("\n");
	const skill = (name: string, lines: string[]) => ["---", "name: " + name, "description: Guide " + name, "---", "", ...lines, ""].join("\n");
	const pathOf = (built: Fixture, name: string) => join(dirname(built.skillPath), "..", name, "SKILL.md");

	async function withFixture(skills: Record<string, string>, env: Record<string, string>, body: (built: Fixture) => Promise<void>): Promise<void> {
		const entries = Object.entries(env);
		const runIn = (index: number): Promise<void> => {
			if (index === entries.length) {
				return (async () => {
					const built = await fixture(skills, { reasoning: true });
					try {
						await body(built);
					} finally {
						built.cleanup();
					}
				})();
			}
			const [name, value] = entries[index]!;
			return withEnv(name, value, () => runIn(index + 1));
		};
		await runIn(0);
	}

	// F1: the completion block is plain text the skill's file supplied, so the completed load is the direct skill.
	it("gives an escaped ranged read's completion the skill's placeholder output, thinking switch and active skill", async () => {
		await withFixture({ "dyn-skill": DYN }, { PI_TRUST_PROJECT_SKILL_SHELL: "1", [INJECT_REFERENCES_ENV]: "0" }, async (built) => {
			let thinking = "";
			const path = pathOf(built, "dyn-skill");
			const code =
				"const a = await tools.read({path: " +
				JSON.stringify(path) +
				', limit: 9});\nconst b = await tools.bash({command: "echo status"});\nreturn [a, b.output];';
			built.faux.setResponses([
				() => fauxAssistantMessage([fauxToolCall("codemode", { code })]),
				() => {
					thinking = String(built.session.thinkingLevel);
					return fauxAssistantMessage("done");
				},
			]);
			await built.session.prompt("go");
			const blocks = codemodeResultBlocks(built.session);
			const json = blocks.find((block) => block.startsWith("["));
			// The script's JSON stays exact; only the appended plain body runs the skill's placeholder.
			const [shown, status] = JSON.parse(json!) as [string, string];
			expect(shown.startsWith(DYN.split("\n").slice(0, 9).join("\n") + "\n")).toBe(true);
			expect(shown).not.toContain("skill_context");
			expect(status).toBe("status\n");
			expect(blocks.join("\n")).toContain("Current value: DYN-SENTINEL-42");
			expect(thinking).toBe("high");
			const next = await runScriptBlocks(built, "again", 'const r = await tools.bash({command: "echo DIR=$PI_SKILL_DIR"});\nreturn r.output;');
			expect(next.join("\n")).toContain("DIR=" + dirname(path));
		});
	});

	it("makes a skill a command printed partly as JSON the active skill", async () => {
		await withFixture({ "dyn-skill": DYN }, { [INJECT_REFERENCES_ENV]: "0" }, async (built) => {
			const path = pathOf(built, "dyn-skill");
			// The command itself prints the lines as one JSON string, so no nested result shows them plain.
			const command = "head -n 9 " + path + " | bun -e 'process.stdout.write(JSON.stringify(await Bun.stdin.text()))'";
			await runScriptBlocks(built, "go", "const r = await tools.bash({command: " + JSON.stringify(command) + "});\nreturn [r.output];");
			const next = await runScriptBlocks(built, "again", 'const r = await tools.bash({command: "echo DIR=$PI_SKILL_DIR"});\nreturn r.output;');
			expect(next.join("\n")).toContain("DIR=" + dirname(path));
		});
	});

	// F2: a short whole body the call names stays in context after its result persists.
	it("does not inject a short escaped skill again in the same session", async () => {
		const short = skill("short-parent", ["# Short", "Use it."]);
		const namer = skill("namer", [
			"# Namer unique heading",
			"Namer first unique instruction line.",
			"See `/short-parent` for the rule.",
			"Namer last unique instruction line.",
		]);
		await withFixture({ "short-parent": short, namer }, { [INJECT_REFERENCES_ENV]: "1" }, async (built) => {
			await runScriptBlocks(
				built,
				"go",
				"const a = await tools.read({path: " + JSON.stringify(pathOf(built, "short-parent")) + '});\nreturn [a.split("\\n").slice(5).join("\\n")];',
			);
			const second = await runScriptBlocks(built, "again", "const a = await tools.read({path: " + JSON.stringify(pathOf(built, "namer")) + "});\nreturn [a];");
			expect(second.join("\n")).not.toContain('<skill name="short-parent"');
		});
	});

	// F3: a one-line body inside a JSON string is escaped text, not plain text to decorate.
	it("keeps a one-line body returned whole inside JSON exact and injects its reference", async () => {
		const one = skill("one-line", ["Always apply the `/relay-child` checklist before you answer."]);
		const child = skill("relay-child", ["CHILD PRIVATE BODY"]);
		await withFixture({ "one-line": one, "relay-child": child }, { [INJECT_REFERENCES_ENV]: "1" }, async (built) => {
			const code =
				"const a = await tools.read({path: " +
				JSON.stringify(pathOf(built, "one-line")) +
				'});\nconst b = await tools.bash({command: "echo status"});\nreturn [a, b.output];';
			const blocks = await runScriptBlocks(built, "go", code);
			expect(blocks.find((block) => block.startsWith("["))).toBe(JSON.stringify([one, "status\n"]));
			expect(blocks.join("\n")).toContain("CHILD PRIVATE BODY");
		});
	});
});
