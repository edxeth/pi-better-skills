# Contributing

Test your change before you push it. When a user can see the change, update its page in `docs/` and add an entry to [CHANGELOG.md](../CHANGELOG.md).

## Set up

Install Git and Bun. Then run `bun install` in your checkout.

## Test your change

Run `bun run check` before you push. It runs these steps in order and stops at the first one that fails:

| Command | What it checks |
| --- | --- |
| `bun run typecheck` | Types |
| `bun run lint` | Lint rules |
| `bun run format:check` | Formatting. `bun run format` fixes it. |
| `bun run fallow` | Unused code |
| `bun test` | Every test file under `tests`. `bun test tests/<file>` runs one. |

## Try a change in a live Pi

The tests use a simulated model. To see what a real model receives, start Pi with your checkout as the only extension:

```text
pi -ne -e <checkout>/src/index.ts
```

Without `-ne -e`, Pi runs the copy of pi-better-skills that you installed.

- Your own environment changes the result. Before a run, unset every variable from [Environment variables](reference/environment-variables.md) that you have set, and move your [`pi-better-skills.json`](reference/settings.md) out of the way, or point `PI_CODING_AGENT_DIR` at an empty folder.
- `-ne` also turns off Pi's `codemode` tool. To test it, add `-e builtin:codemode`.
- Put throwaway skills and projects in a temporary folder of your own, and delete only that folder afterwards.
- Read the saved session file to see what the model received.
- `PI_BETTER_SKILLS_DEBUG=1` prints diagnostic lines about the `pi-docs` skill on stderr.

Do not print your environment into a session to check it. It can hold API keys. Print the names only.

## Write the docs

The README and the pages under `docs/` are for people who use skills or write them, and for their agents. Follow these rules when you change a page:

1. Say what the reader types or sets, and what happens next. Leave out how the code does it. No function names, no source files, no event names.
2. Use plain words. The names are skill, skill folder, workspace, agent, load, and active skill. A word that Pi shows on screen or needs in a file stays in code font, explained once.
3. Use as few words as the meaning allows. A guide has about 100 lines at most. A reference page can be longer when its lists need it.
4. State the normal case and stop. Add an exception only when the reader would lose work, run a command that they did not intend, or get stuck without a message. Put that warning before the step that carries the risk.
5. Open a page with what the reader can do with the feature and when to use it.
6. Give each fact one home, and link to it from other pages. Fields belong in [Frontmatter fields](reference/frontmatter.md), variables in [Environment variables](reference/environment-variables.md), and the settings file in [Settings](reference/settings.md).
7. Describe the present version. What changed belongs only in [CHANGELOG.md](../CHANGELOG.md).
8. Write for every reader's machine. Name no shell and no shell startup file. Show a variable in the one-run form `NAME=1 pi`. Use `~/.pi/agent`, `/home/me`, and made-up skill names in examples, never a path, a skill, or a setting from your own machine.
9. Before you commit a change to a page, check each changed statement against the code. Run each changed example as written in a [live Pi](#try-a-change-in-a-live-pi), with your own variables and settings out of the way.
