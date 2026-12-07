# AGENTS.md

Pi extension that makes skills resolve their bundled files from the skill directory.

- Run `bun run check` before handoff.
- For a live `pi -p` check of this code, add `-ne -e <checkout>/src/index.ts`; without those flags pi runs whichever copy of the extension is installed.
- `/compact` does not work under `pi -p`. To live-test compaction, send `{"type":"compact"}` over `--mode rpc` with a sandbox `.pi/settings.json` that lowers `keepRecentTokens`.
- After a pi upgrade, refresh `REAL_BLOCK` in `tests/pi-docs.test.ts` from the new pi's `dist/core/system-prompt.js`.
