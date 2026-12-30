# Give the agent the whole skill on its first load

Agents often open a `SKILL.md` with a line range, such as its first 200 lines, and never read the rest. pi-better-skills gives the agent the whole skill the first time it loads in a session, so the rules at the end of the file reach it too. This is on by default.

## What the agent gets

| How the skill is first loaded | What the agent gets |
| --- | --- |
| The agent reads part of the file with `read`. | The whole file, even if it is longer than the 2,000 lines or 50 KB that `read` normally returns. |
| A command or another tool prints part of the file, for example `head -20 .pi/skills/release-notes/SKILL.md`. | The output, then the whole skill without its frontmatter. A note that begins `First load: complete body` marks the added part. |
| You send `/skill:name`, or [a file pattern adds the skill](globs.md). | The whole skill without a separate read. This counts as the first load. |

This applies to every file named `SKILL.md`, also one that Pi did not load as a skill. If you start Pi with `--no-skills`, it applies only to the skills that you pass with `--skill`. Other files in a skill folder are read as usual.

## What happens on later loads

After the first load, the agent gets exactly the lines it asks for. It can page through a skill or edit it without receiving the whole file again. A later load also does not run the skill's [dynamic content](dynamic-content.md) or apply its [model and thinking level](model-overrides.md).

A resumed session remembers which skills were loaded. After compaction, the next load counts as a first load again.

If you change a skill after the agent loaded it, the agent does not get the whole new version by itself. Start a new session to test the change.

## Write skills with this in mind

You can put a rule anywhere in `SKILL.md`, because the agent receives the file to its end. The whole file also takes up context, however long it is. Move material that only some tasks need into other files in the skill folder, and [name those files in the skill](skill-paths.md).

## When printed text counts as a load

Output from a command or another tool counts as a load only when it shows enough of the skill:

| The call | What the output must show |
| --- | --- |
| Names the `SKILL.md` or its folder | The whole skill, or at least 3 lines in a row from anywhere in the file, with at least 40 characters in total |
| Does not name either, for example because a script works out the path | The whole skill, or at least 6 lines in a row from the start of the file or the start of the text below the frontmatter, with at least 200 characters in total |

Blank lines do not count. With less than this, such as one `grep` match, nothing is added and the next load is still the first.

If one command or script names several `SKILL.md` files, nothing is added to complete them. A skill that it showed only in part still arrives whole when the agent next reads it.

## Scripts in `codemode`

With Pi's `codemode` tool, the agent writes a script that calls other tools. The script receives the exact lines it asked for. If it prints part of a skill, the whole skill is added after the script's output. A skill that the script reads but does not print does not count as loaded.

## Keep partial reads

To let the agent load only the part it asks for, set the environment variable `PI_BETTER_SKILLS_PARTIAL_SKILL_READS` to `1`. For one run:

```text
PI_BETTER_SKILLS_PARTIAL_SKILL_READS=1 pi
```

The agent can then miss rules further down the file. A skill that it loads only in part does not switch the model or the thinking level. See [Environment variables](reference/environment-variables.md) for the accepted values.
