import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Reference settings. Default: a loaded skill's references become a reference
 * index (skill-refs.ts). Two user controls change that:
 * - PI_BETTER_SKILLS_INJECT_REFERENCES=1 restores full injection of
 *   referenced bodies for every skill;
 * - <agent-dir>/pi-better-skills.json lists skills whose references are
 *   ignored in both modes: { "references": { "exclude": ["ask-matt"] } }.
 */

export const INJECT_REFERENCES_ENV = "PI_BETTER_SKILLS_INJECT_REFERENCES";
const OFF_VALUES = new Set(["", "0", "false", "no", "off"]);

/** Off unless the restore switch holds a value other than 0/false/no/off/empty. */
export function referenceInjectionEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const value = env[INJECT_REFERENCES_ENV];
	return value !== undefined && !OFF_VALUES.has(value.toLowerCase());
}

const SETTINGS_FILE_NAME = "pi-better-skills.json";

export function settingsFilePath(agentDir: string): string {
	return join(agentDir, SETTINGS_FILE_NAME);
}

export type SettingsProblem = { level: "error" | "warning"; message: string };
export type ReferenceSettings = { exclude: ReadonlySet<string>; problems: SettingsProblem[] };

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorSettings(message: string, problems: SettingsProblem[] = []): ReferenceSettings {
	return { exclude: new Set(), problems: [...problems, { level: "error", message }] };
}

function unknownKeys(path: string, value: Record<string, unknown>, known: string, prefix: string): SettingsProblem[] {
	return Object.keys(value)
		.filter((key) => key !== known)
		.map((key) => ({ level: "warning" as const, message: path + ': unknown key "' + prefix + key + '"' }));
}

/**
 * Read the settings file. A missing file means no settings. An unreadable
 * file, invalid JSON or a wrong type is an error and applies no exclusions;
 * an unknown key is a warning, so a misspelled key is visible.
 */
export function readReferenceSettings(path: string): ReferenceSettings {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exclude: new Set(), problems: [] };
		return errorSettings("cannot read " + path + ": " + (error as Error).message);
	}
	let data: unknown;
	try {
		data = JSON.parse(text);
	} catch (error) {
		return errorSettings(path + " is not valid JSON: " + (error as Error).message);
	}
	if (!isPlainObject(data)) return errorSettings(path + ": must contain a JSON object, got " + JSON.stringify(data));
	const problems = unknownKeys(path, data, "references", "");
	const references = data.references;
	if (references === undefined) return { exclude: new Set(), problems };
	if (!isPlainObject(references)) {
		return errorSettings(path + ': "references" must be an object, got ' + JSON.stringify(references), problems);
	}
	problems.push(...unknownKeys(path, references, "exclude", "references."));
	const exclude = references.exclude;
	if (exclude === undefined) return { exclude: new Set(), problems };
	if (!Array.isArray(exclude) || !exclude.every((name) => typeof name === "string" && name.length > 0)) {
		return errorSettings(path + ': "references.exclude" must be an array of skill names, got ' + JSON.stringify(exclude), problems);
	}
	return { exclude: new Set(exclude), problems };
}
