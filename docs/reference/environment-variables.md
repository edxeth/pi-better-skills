# Environment variables

Set a variable when you start Pi to change a default for that session:

```text
PI_BETTER_SKILLS_PARTIAL_SKILL_READS=1 pi
```

## Switches

All switches are off by default.

| Variable | Turns on with | Effect |
| --- | --- | --- |
| `PI_BETTER_SKILLS_PARTIAL_SKILL_READS` | Any value except those listed below the table | The agent gets only the part of a `SKILL.md` that it asks for. By default, it gets the whole skill on the first load. See [Give the agent the whole skill on its first load](../first-load.md). |
| `PI_BETTER_SKILLS_INJECT_REFERENCES` | Any value except those listed below the table | The agent gets the full text of every skill that a loaded skill names. By default, it gets a list of them. See [Refer to other skills from a skill](../skill-references.md). |
| `PI_BETTER_SKILLS_NO_PI_DOCS` | Any value except those listed below the table | Pi's documentation block stays in every request, and the `pi-docs` skill is not listed. See [Load Pi's own documentation only when needed](../pi-docs.md). |
| `PI_TRUST_PROJECT_SKILL_SHELL` | `1`, `true`, or `yes` | Shell commands in a `SKILL.md` run for every skill that Pi loads, including skills from projects, packages, and `--skill` paths. By default, they run only for skills in your own skill folders. Read [Put live command output in a skill](../dynamic-content.md) before you set it. |

For the first three variables, an empty value and the values `0`, `false`, `no`, and `off` leave the switch off. Upper and lower case are the same for all four variables.

## Folders

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `PI_CODING_AGENT_DIR` | Folder | `~/.pi/agent` | Pi's own folder. pi-better-skills reads [`pi-better-skills.json`](settings.md) there, keeps the `pi-docs` skill in its `cache/pi-better-skills` folder, and runs shell commands of skills in its `skills` folder. |

## Variables that pi-better-skills sets

You do not set these variables. pi-better-skills sets them for each `bash` command of the agent and for each shell command in a `SKILL.md`, and replaces a value that you set.

| Variable | Value |
| --- | --- |
| `PI_SKILL_DIR` | The folder of the active skill. For a shell command in a `SKILL.md`, the folder of that skill. |
| `PI_WORKSPACE` | The folder in which you started Pi |

The agent can write both as `$NAME` or `${NAME}` in a `bash` command and in the path of a `read`. Other tools, such as `write` and `edit`, do not replace them.

While no skill is active, a `bash` command or a `read` with `PI_SKILL_DIR` is blocked, and the message tells the agent to read the `SKILL.md` first. [Use the files that come with a skill](../skill-paths.md) says when a skill is active.
