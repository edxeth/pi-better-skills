# Changelog

## [Unreleased]

## [2.0.0] - 2026-12-30

### New Features

- **Model and thinking switches for `/skill:name`**: A skill's `model` and `thinking` fields now apply when you invoke the skill yourself, not only when the agent reads its file. See [model overrides](docs/model-overrides.md).
- **`/skill:name` in prompts from other extensions**: Skills now load in prompts that another extension sends for you. See [invoking skills](docs/invoking-skills.md).
- **Turn off references per skill**: List skills under `references.exclude` to stop their references from being added. See [settings](docs/reference/settings.md).

### Breaking Changes

- pi-better-skills now requires Pi 1.7.0 or later. Update Pi before you update the extension.

#### Referenced skills are listed instead of loaded
Refs: `7019881`, `3bd7cee`

When a skill names other skills in backticks, such as `` `/grilling` ``, the model now gets a list with the name, description and path of each one. It opens the skills that its task needs. Before, the full text of every named skill was added, together with the skills that those named in turn.

If your skills rely on the full text, set the environment variable `PI_BETTER_SKILLS_INJECT_REFERENCES` to `1`. See [skill references](docs/skill-references.md).

#### Dynamic shell commands follow stricter rules
Refs: `dc0cdaf`, `a05be78`

The rules changed for commands in a `SKILL.md`, such as `` !`git branch --show-current` ``:

- A `SKILL.md` file that is a symlink to a file outside the trusted skill folders no longer runs commands. Replace the link with the file. If you trust every skill that Pi loads, you can set `PI_TRUST_PROJECT_SKILL_SHELL` to `1` instead.
- `PI_TRUST_PROJECT_SKILL_SHELL=1` now covers only skills that Pi loaded, not every `SKILL.md` on disk. To run the commands of another skill, add it to Pi's skills.
- If you set `PI_CODING_AGENT_DIR`, the trusted folder is now `skills` in that directory instead of `~/.pi/agent/skills`. `~/.agents/skills` stays trusted.
- The shell now expands `${PI_SKILL_DIR}` and `${PI_WORKSPACE}` in a command. Put them in double quotes, because they stay as written in single quotes. See [dynamic content](docs/dynamic-content.md).

### Added

- Added model and thinking switches for `/skill:name`. A skill's `model` and `thinking` fields now also apply when you invoke the skill yourself, from the first request of that prompt. Before, they applied only when the agent read the file. See [model overrides](docs/model-overrides.md).
- Added `max` as a value for a skill's `thinking` field.
- Added a setting that turns off references for chosen skills. List the skills under `references.exclude` in `~/.pi/agent/pi-better-skills.json`. See [settings](docs/reference/settings.md).
- Added `/skill:name` support in prompts that another extension sends for you. Before, the model got `/skill:name` as plain text. See [invoking skills](docs/invoking-skills.md).

### Changed

- Changed `read` to accept `$PI_SKILL_DIR/path` and `$PI_WORKSPACE/path`. Before, the call was blocked and the model had to retry with the full path. See [skill paths](docs/skill-paths.md).
- Changed `read` to say when it opens a skill's file because the workspace has no file at that path. The note names both paths.
- Changed edits to a skill's `globs` field to apply from the agent's next turn. Before, they needed `/reload`.
- Shortened the description of the generated `pi-docs` skill, which is part of every request, from 363 to 200 characters.

### Fixed

- Fixed `globs` patterns with a folder in them, such as `src/**/*.ts`, `docs/**` and `**/fixtures/**`, never matching a file. They now match paths relative to the workspace. See [globs](docs/globs.md).
- Fixed `globs` ignoring another extension's choice to make a skill manual or automatic, depending on which extension loaded first. A manual skill no longer loads on a match, and an automatic one does, even if its file sets `disable-model-invocation: true`.
- Fixed the `pi-docs` skill missing on Pi 1.5.0 and later, where Pi's documentation text stayed in every request. See [Pi docs](docs/pi-docs.md).
- Fixed skills that an extension provides, including `pi-docs`, missing from autocomplete and from `/skill:name` in the middle of a sentence until the first message was sent.
- Fixed `/skill:name` sometimes loading a different file than Pi when two skills share a name. pi-better-skills now always uses the one that Pi chose.
- Fixed the inline completion of skill names not showing on recent Pi versions.
- Fixed `/skill:name` staying in the text as is when a period, dash or underscore follows it, as in `Use /skill:pdf.`
- Fixed `/skill:name` loading a skill from inside a code block or inline code. It now stays as you wrote it.
- Fixed the names of further skills staying in the message when it opens with several. `/skill:pdf /skill:docx Convert it` now sends `Convert it`, not `docx Convert it`.
- Fixed raw skill text showing in your message when you name several skills while the agent works. Each skill now has its own `[skill]` row. See [invoking skills](docs/invoking-skills.md).
- Fixed the skill path guidance missing from the system prompt when a session starts with a prompt that names several skills.
- Fixed `$PI_SKILL_DIR` being blocked right after `/skill:name`. The invoked skill now counts as the active skill.
- Fixed an outdated copy of a skill being used when its file changed but kept its modification time.
- Fixed a wrong line number in the note on a completed skill when its `SKILL.md` has Windows line endings.
- Fixed the generated `pi-docs` file being written through a symlink planted at its temporary path.

#### Correct commands are no longer blocked
Refs: `0e1bca9`, `f86a8e9`, `613f271`, `be998ee`, `b6bb96e`, `b924efd`, `4bb605d`

Fixed the `bash` tool blocking commands that were correct, such as `cd <skill folder> && scripts/run.sh`, `ls tests/` or a commit message that mentions `scripts/run.sh`. For commands that write, such as `rm`, `sed -i` or `>`, the suggested correction could even point the model at the skill's own files.

A command is now blocked only when it clearly reads or runs a file that exists in the skill but not where the command runs. The message names the missing path. A command with a tool or an option outside the documented lists runs unchanged. See [bash path correction](docs/reference/bash-path-correction.md).

#### Skills already in the conversation are not loaded twice
Refs: `1e26ce0`, `351b604`

Fixed the first read after `/skill:name` returning the whole skill again. A skill whose full text is already in the conversation now counts as loaded, and a later read returns only the lines that the agent asked for.

The system prompt now also tells the model that such a skill is complete, so that it has no reason to read the file again. See [first load](docs/first-load.md).

#### Unrelated skills no longer load
Refs: `8584596`, `c0fe02c`, `c06e498`

Fixed a skill being added to a tool result because the output shared three lines with it, such as a common table header or a copied template. If the tool call does not name the skill, the output must now show the whole skill or a longer part from its start.

A file such as `docs/MY_SKILL.md` is no longer treated as a skill. Numbered output from more tools is now recognized, such as `grep -n` with context lines.

#### Incomplete first loads are repeated
Refs: `c0fe02c`, `d8eb16b`, `c1d3364`

Fixed a skill counting as loaded although the model never got its full text. This happened when the first read failed while a second read of the same file ran, or when another extension replaced the result. The next read now returns the whole skill.

#### `codemode` scripts get exact tool results
Refs: `1e26ce0`, `3bd7cee`

Fixed `tools.bash()` returning plain text instead of an object with `output` and `exit_code` when a `codemode` script printed part of a skill. pi-better-skills now adds skill text only to the output of the script.

If one call names several `SKILL.md` files, the skills that it shows only in part are not completed. The next read of each one still returns the whole skill.

#### Model overrides respect your own choices
Refs: `ad87cba`, `564267d`

Fixed a model or thinking level that you pick while the agent works being reset at the end of the request. Only values that a skill changed, and that you did not change since, are restored.

Two skills that load at the same time no longer leave you on the wrong model. A `SKILL.md` that Pi did not load, or that the agent read only in part, no longer switches anything. See [model overrides](docs/model-overrides.md).

#### Dynamic shell commands run only from the skill's own text
Refs: `3bd7cee`, `dc0cdaf`

Fixed two ways in which text from outside a trusted skill could run as a command. If a tool showed a trusted skill together with another file, commands in the other file ran too. A workspace folder with shell syntax in its name could also run as part of a skill's command.

Now only commands from the skill's own file run, and folder names are passed to them as data. See [dynamic content](docs/dynamic-content.md).
