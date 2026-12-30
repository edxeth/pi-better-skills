# AGENTS.md

Pi extension that makes skills resolve their bundled files from the skill directory. `README.md` is the landing page; `docs/` holds the user docs, one file per topic (map: `README.md` § Documentation). A change to user-facing behavior updates the page that owns the topic and adds an entry to `CHANGELOG.md` under `## [Unreleased]`.

- Run `bun run check` before handoff.
- For a live `pi -p` check of this code, add `-ne -e <checkout>/src/index.ts`; without those flags pi runs whichever copy of the extension is installed. `-ne` also disables `codemode`; add `-e builtin:codemode` to test it.
- A live check inherits the environment: start it with `env -u PI_BETTER_SKILLS_INJECT_REFERENCES -u PI_BETTER_SKILLS_PARTIAL_SKILL_READS -u PI_BETTER_SKILLS_NO_PI_DOCS -u PI_TRUST_PROJECT_SKILL_SHELL pi ...` and a sandbox `PI_CODING_AGENT_DIR`, or the result shows the machine's settings (`<agent-dir>/pi-better-skills.json`), not the defaults.
- Before changing a page in `docs/` or `README.md`, read `docs/contributing.md` § Write the docs: every changed statement is checked against the code, and every changed example is run as written in a live check.
- `/compact` does not work under `pi -p`. To live-test compaction, send `{"type":"compact"}` over `--mode rpc` with a sandbox `.pi/settings.json` that lowers `keepRecentTokens`.
- After a pi upgrade, refresh `REAL_BLOCK` in `tests/pi-docs.test.ts` from the new pi's `dist/core/system-prompt.js`.
