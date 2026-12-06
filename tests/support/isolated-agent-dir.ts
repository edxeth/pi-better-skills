import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Preloaded by bunfig.toml: tests never read or write the user's pi agent
// directory, which holds the extension's settings file (pi-better-skills.json)
// and the generated pi-docs skill. A test that needs a specific agent
// directory sets PI_CODING_AGENT_DIR itself and restores this one afterwards.
// The user's shell can export switches that change the extension's behavior;
// every test starts without them, and a test that needs one sets it itself.
for (const name of [
	"PI_BETTER_SKILLS_INJECT_REFERENCES",
	"PI_BETTER_SKILLS_PARTIAL_SKILL_READS",
	"PI_BETTER_SKILLS_NO_PI_DOCS",
	"PI_BETTER_SKILLS_DEBUG",
	"PI_TRUST_PROJECT_SKILL_SHELL",
	"PI_SKILL_DIR",
	"PI_WORKSPACE",
]) {
	delete process.env[name];
}
const agentDir = mkdtempSync(join(tmpdir(), "pbs-test-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
