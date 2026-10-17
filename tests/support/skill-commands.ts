import {
	DefaultResourceLoader,
	SettingsManager,
	getAgentDir,
	loadSkills,
	type Skill,
	type SlashCommandInfo,
} from "@earendil-works/pi-coding-agent";
import { join } from "node:path";

type SkillCommandOptions = {
	trusted?: boolean;
	/** pi `--no-skills`: only `additionalSkillPaths` (CLI `--skill`) load. */
	noSkills?: boolean;
	/** pi `--skill <path>` entries. */
	additionalSkillPaths?: string[];
};

/** The projection agent-session.js `_bindExtensionCore` applies to its loaded skills. */
function skillCommands(skills: readonly Skill[]): SlashCommandInfo[] {
	return skills.map((skill) => ({
		name: `skill:${skill.name}`,
		description: skill.description,
		source: "skill",
		sourceInfo: skill.sourceInfo,
	}));
}

/**
 * Synchronous variant for harnesses that call `getCommands` lazily: the skills
 * pi's own loader finds in the project's `.pi/skills` directory right now.
 */
export function projectSkillCommands(cwd: string): SlashCommandInfo[] {
	const skillPaths = [join(cwd, ".pi", "skills")];
	return skillCommands(loadSkills({ cwd, agentDir: getAgentDir(), skillPaths, includeDefaults: false }).skills);
}

/**
 * The skill entries `pi.getCommands()` reports for a project: pi's real
 * resource loader (settings, packages, default roots, CLI paths, precedence),
 * projected exactly as agent-session.js `_bindExtensionCore` does. Fake-pi
 * harnesses return this from `getCommands` so the catalog sees pi's real
 * answer. Call it after the test has set PI_CODING_AGENT_DIR and HOME.
 */
export async function loadSkillCommands(cwd: string, options: SkillCommandOptions = {}): Promise<SlashCommandInfo[]> {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(cwd, agentDir);
	settingsManager.setProjectTrusted(options.trusted ?? true);
	const loader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noContextFiles: true,
		noPromptTemplates: true,
		noThemes: true,
		noSkills: options.noSkills,
		additionalSkillPaths: options.additionalSkillPaths,
	});
	await loader.reload();
	return skillCommands(loader.getSkills().skills);
}
