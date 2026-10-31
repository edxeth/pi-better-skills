import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Preloaded by bunfig.toml: tests never read or write the user's pi agent
// directory, which holds the extension's settings file (pi-better-skills.json)
// and the generated pi-docs skill. A test that needs a specific agent
// directory sets PI_CODING_AGENT_DIR itself and restores this one afterwards.
const agentDir = mkdtempSync(join(tmpdir(), "pbs-test-agent-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
