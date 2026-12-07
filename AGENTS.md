# AGENTS.md

Pi extension that makes skills resolve their bundled files from the skill directory.

- Editing this checkout changes the user's running pi when pi loads it as an installed extension (for example from `~/.pi/agent/extensions/`).
- Put scratch scripts under `/tmp`: pi loads every top-level `.ts` in `~/.pi/agent/extensions/` as an extension, and a broken one fails every pi startup.
- Read the header comment of a `src/` file before changing it; the design rules of each module live there, not here.

## Commands

| Command | What it does |
| --- | --- |
| `bunx -p typescript@5 tsc --noEmit --module NodeNext --moduleResolution NodeNext --target ES2022 --skipLibCheck src/index.ts` | Typecheck; there is no tsconfig. Run it before handoff. TypeScript 7 reports errors in existing code |
| `bun run build` | Checks bundling, not types. Delete the uncommitted `index.js` it leaves in the repo root |

## Live checks with `pi -p`

- Run `pi -p --session-dir <tmp> --session-id <id> --model <provider/model>` and read usage from the session JSONL (`.message.usage`).
- In any checkout other than the installed one, such as a git worktree, add `-ne -e <checkout>/src/index.ts`; without those flags pi runs the installed copy.
- To compare runs with and without this extension alone, give both arms `-ne -e builtin:codemode --tools +codemode`, and the extension arm also `-e <checkout>/src/index.ts` of a checkout with `node_modules`.
- `/compact` does not work under `pi -p`. To live-test compaction, send `{"type":"compact"}` over `--mode rpc` with a sandbox `.pi/settings.json` that lowers `keepRecentTokens`.
- In a script that drives the pi TUI, wait a few seconds after pi starts before sending the prompt, or it lands in the editor unsubmitted.
- The session JSONL cannot prove the pi-docs strip, which is request-local. Prove it on the wire: run pi under a sandbox `PI_CODING_AGENT_DIR` (symlink extensions/skills/auth, copy `settings.json`, copy `models.json` with the provider `baseUrl` pointed at a logging pass-through proxy) and read the request bodies. A control run with `PI_BETTER_SKILLS_NO_PI_DOCS=1` must show `<docs>`.

## After a pi upgrade

- Compare the installed pi's `dist/core/system-prompt.js` docs block with `REAL_BLOCK` in `tests/pi-docs.test.ts`. Refresh the fixture for wording changes, and keep the superseded block as `LEGACY_BLOCK` while `peerDependencies` still allow that pi.
- Run `bun test tests/pi-docs.test.ts tests/pi-docs-lifecycle.test.ts tests/pi-docs-payload-wire.test.ts` against the installed pi version too: repository dependencies can lag behind the CLI.

## pi traps in `src/`

- At `before_agent_start`, `event.systemPrompt` lacks the skills section; `event.systemPromptOptions.skills` is the loaded set.
- Do not gate on `systemPromptOptions.selectedTools`: a toolset with no `read` tool still renders skills.
- Enforce system-prompt invariants at `before_provider_request`: a prompt that any extension returns from `before_agent_start` discards every `context_with_system` edit.
- Read the Manual flag (`disable-model-invocation`) from the run's `systemPromptOptions.skills` at use time, never from a snapshot or from another extension's config file: other extensions set it per run.
- Never embed executable placeholder examples in skill guidance text: direct-read delivery executes them.
- `tool_result` and `message_end` are chained, so a later extension can replace or delay a message. Confirm from the final session context that a skill is in the conversation before suppressing its delivery.
