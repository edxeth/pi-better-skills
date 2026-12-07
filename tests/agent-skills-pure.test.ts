import { describe, expect, it } from "bun:test";
import { AGENT_SKILLS_SECTION, injectAgentSkillsSection, restoreInitialSystemPosition, type RequestMessages } from "../src/agent-skills-prompt";

// Shared path precedence and dynamic-shell rules, pinned independently of
// the block's construction so contradictory guidance cannot silently return.
const PATH_RULES = [
	"Existing relative paths under workspace_dir keep their workspace meaning, even when a skill has the same path.",
	"When a relative path is absent from workspace_dir, it can resolve from skill_dir if the resource exists there.",
	"Plain workspace commands like git status and bun test usually run in the workspace unless instructed otherwise.",
	"Use $PI_SKILL_DIR/path for explicit bundled skill files.",
	"Use $PI_WORKSPACE/path for explicit workspace/project files.",
	"Absolute paths are exact and should not be reinterpreted.",
];
const SHELL_RULES = [
	"Dynamic SKILL.md shell placeholders receive PI_SKILL_DIR and PI_WORKSPACE.",
	"Do not run dynamic shell placeholders yourself or rerun their commands unless the user asks. The skill loader supplies their output or a skipped notice.",
];
// Models (GPT-6 Astra in live runs) open a SKILL.md whose body a <skill> block already delivered.
const LOADED_SKILL_RULE =
	'A <skill name="…" location="…"> block in the conversation is that skill, already loaded: its complete SKILL.md body, frontmatter omitted. Work from that block. Open the file only for its exact lines, for example to edit the skill.';

function head(messages: RequestMessages): { sections?: Record<string, string | null>; content: unknown } {
	const first = messages[0];
	if (!first || first.role !== "system") throw new Error("no leading system message");
	return first as unknown as { sections?: Record<string, string | null>; content: unknown };
}

describe("AGENT_SKILLS_SECTION wording", () => {
	it("wraps the path_policy and dynamic_skill_shell rules in <agent_skills>", () => {
		expect(AGENT_SKILLS_SECTION.startsWith("<agent_skills>\n")).toBe(true);
		expect(AGENT_SKILLS_SECTION.endsWith("\n</agent_skills>")).toBe(true);
		expect(AGENT_SKILLS_SECTION).toContain("<path_policy>");
		expect(AGENT_SKILLS_SECTION).toContain("<dynamic_skill_shell>");
		for (const rule of [...PATH_RULES, ...SHELL_RULES]) {
			expect(AGENT_SKILLS_SECTION).toContain(rule);
		}
	});

	it("tells the model that a delivered <skill> block is the loaded skill", () => {
		expect(AGENT_SKILLS_SECTION).toContain("<loaded_skills>");
		expect(AGENT_SKILLS_SECTION).toContain(LOADED_SKILL_RULE);
		expect(AGENT_SKILLS_SECTION.indexOf("</loaded_skills>")).toBeGreaterThan(AGENT_SKILLS_SECTION.indexOf(LOADED_SKILL_RULE));
	});

	it("carries no per-skill fields", () => {
		expect(AGENT_SKILLS_SECTION).not.toContain("<skill_dir>");
		expect(AGENT_SKILLS_SECTION).not.toContain("<workspace_dir>");
	});
});

describe("injectAgentSkillsSection (pure, request clone)", () => {
	it("sets an agent_skills section on a structured head exactly once", () => {
		const messages: RequestMessages = [
			{ role: "system", content: "BASE PROMPT", sections: { cwd: "<cwd>/w</cwd>", skills: "<skills>list</skills>" }, timestamp: 1 },
			{ role: "user", content: "hi", timestamp: 2 },
		];
		const injected = injectAgentSkillsSection(messages);
		expect(injected).toBeDefined();
		expect(head(injected!).sections!.agent_skills).toBe(AGENT_SKILLS_SECTION);
		// Existing sections and their order survive; the section renders once.
		expect(Object.keys(head(injected!).sections!)).toEqual(["cwd", "skills", "agent_skills"]);
		expect(head(injected!).content).toBe("BASE PROMPT");
		expect(injected![1]).toEqual(messages[1]);
		// Second application is a no-op: callers ship the original messages.
		expect(injectAgentSkillsSection(injected!)).toBeUndefined();
	});

	it("appends once to a flat whole-prompt head and is a no-op when the tag is already present", () => {
		const messages: RequestMessages = [
			{ role: "system", content: "Forced whole prompt.", timestamp: 1 },
			{ role: "user", content: "hi", timestamp: 2 },
		];
		const injected = injectAgentSkillsSection(messages);
		expect(injected).toBeDefined();
		expect(head(injected!).content).toBe(`Forced whole prompt.\n\n${AGENT_SKILLS_SECTION}`);
		expect(head(injected!).sections).toBeUndefined();
		// Repeat application and a foreign <agent_skills> text both add nothing.
		expect(injectAgentSkillsSection(injected!)).toBeUndefined();
		const foreign: RequestMessages = [{ role: "system", content: "mine\n\n<agent_skills>\n  <path_policy>keep</path_policy>\n</agent_skills>", timestamp: 3 }];
		expect(injectAgentSkillsSection(foreign)).toBeUndefined();
	});

	it("skips requests without a leading system message and unshaped heads", () => {
		expect(injectAgentSkillsSection([])).toBeUndefined();
		const userFirst: RequestMessages = [{ role: "user", content: "hi", timestamp: 1 }];
		expect(injectAgentSkillsSection(userFirst)).toBeUndefined();
		// Text-block content with no sections: fail open, never mangle the head.
		const blockContent: RequestMessages = [
			{ role: "system", content: [{ type: "text", text: "blocks only" }], timestamp: 1 } as unknown as RequestMessages[number],
		];
		expect(injectAgentSkillsSection(blockContent)).toBeUndefined();
	});
});

describe("initial system position after idle skill delivery", () => {
	const row: RequestMessages[number] = {
		role: "custom",
		customType: "skill",
		content: "Skill body",
		display: true,
		details: { skills: [{ name: "fixture" }] },
		timestamp: 1,
	};
	const initial: RequestMessages[number] = { role: "system", content: "Original", sections: { cwd: "/original" }, timestamp: 2 };
	const update: RequestMessages[number] = { role: "system", content: "", sections: { cwd: "/moved" }, timestamp: 4 };
	it("moves only the initial system message, preserves later deltas, and is idempotent", () => {
		const user: RequestMessages[number] = { role: "user", content: "Request", timestamp: 3 };
		const messages = [row, initial, user, update];
		const result = restoreInitialSystemPosition(messages)!;
		expect(result).toEqual([initial, row, user, update]);
		expect(result[0]).toBe(initial);
		expect(result[3]).toBe(update);
		expect(messages).toEqual([row, initial, user, update]);
		expect(restoreInitialSystemPosition(result)).toBeUndefined();
	});
	it("leaves missing heads, conversation prefixes and foreign rows untouched", () => {
		for (const messages of [
			[],
			[row],
			[initial, row],
			[{ role: "user", content: "Earlier conversation", timestamp: 0 }, row, initial],
			[{ role: "custom", customType: "note", content: "Foreign", display: true, timestamp: 0 }, initial],
			[{ role: "custom", customType: "skill", content: "Foreign skill", display: true, timestamp: 0 }, initial],
		] as RequestMessages[]) {
			expect(restoreInitialSystemPosition(messages)).toBeUndefined();
		}
	});
});
