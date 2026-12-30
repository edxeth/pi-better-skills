# Use the files that come with a skill

A skill can bring its own scripts, reference pages, and templates. With pi-better-skills, the agent finds them from any project, so you do not have to tell it where the skill folder is. Without the extension, Pi looks for a relative path such as `scripts/search.sh` only in your project.

Install the extension if your skills have such files. A skill that is only a short `SKILL.md` does not need this feature.

## Use a skill

Start a skill by name, or describe the task and let the agent choose one:

```text
/skill:web-search compare browser automation libraries
```

The agent gets the skill's text together with two folders: the skill folder and your workspace, the folder in which you started Pi. When the skill names `references/troubleshooting.md` and the agent reads that path, Pi looks in this order:

1. The file in your workspace, if it exists.
2. The file in the folder of the active skill.

The active skill is the one that you started with `/skill:name`, or the one whose `SKILL.md` the agent read last.

When the agent reads a file from the skill folder this way, the result ends with a note that names the file:

```text
[pi-better-skills: "references/troubleshooting.md" is not in the workspace; this is /home/me/.pi/agent/skills/web-search/references/troubleshooting.md]
```

Commands work differently. If a common command such as `cat` names a file that only the skill has, pi-better-skills stops the command and gives the agent the same command with the full path. The agent can then run that one. [Path correction for commands](reference/bash-path-correction.md) lists what is covered.

## Write paths in a skill

Write each path relative to the folder that holds `SKILL.md`:

```markdown
---
name: web-search
description: Search the web and collect the results.
---

Run `scripts/search.sh "query"`.

If the search fails, read `references/troubleshooting.md`.
```

- Name each file. Pi does not look in the skill folder for a folder such as `references/`, or for a path with a part that starts with a dot, such as `.config/search.json`.
- Write project commands and new files as usual. `git status` runs in the workspace, and a new `report.md` is created there.
- Do not let a script depend on the current folder. The agent can start it from the workspace or from the skill folder.

## Choose between the skill and the project

If the project has a file with the same relative path, the agent gets the project's file, or runs the project's script, without a message. For a common name such as `scripts/build.sh`, say which one you mean:

| Write | To use |
| --- | --- |
| `$PI_SKILL_DIR/scripts/build.sh` | The script of the active skill |
| `$PI_WORKSPACE/scripts/build.sh` | The script of the project |

In a command, put quotes around the path, as in `"$PI_SKILL_DIR/scripts/build.sh"`, because a folder name can contain spaces.

Use both variables only for files to read and commands to run. Pi's `write` and `edit` tools do not replace them, and a file written to `$PI_WORKSPACE/report.md` can end up in a new folder that is named `$PI_WORKSPACE`. For a file to create, write "Save the report as `report.md` in the project".

`$PI_SKILL_DIR` works only while a skill is active. No skill is active after a prompt that starts several skills, after compaction, or after you resume a session. The agent then gets a message that tells it to read the `SKILL.md` first. A skill that Pi adds because of its [`globs`](globs.md) does not become active, so use relative paths there. The agent can complete them from the skill folder that it gets with the text.

You do not set these variables yourself. For their exact values, see [Environment variables](reference/environment-variables.md).
