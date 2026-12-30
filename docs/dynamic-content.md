# Put live command output in a skill

Write a shell command in `SKILL.md`, and the agent gets its output in place of the command when it loads the skill. Use this for short facts that change between sessions, such as the current branch or the list of changed files.

## Know what runs on your machine

These commands run without asking you, as soon as the agent reads the skill. They have your permissions and all of Pi's environment variables, which can include API keys. Their output goes to the model and into the saved session.

By default, commands run only in skills stored in these two folders:

- `~/.pi/agent/skills`, or the `skills` folder in `PI_CODING_AGENT_DIR` if you set that variable
- `~/.agents/skills`

Read a skill from someone else before you put it there.

In a skill from any other place, such as a project, a Pi package, or a `--skill` path, the command does not run. The agent sees this notice in its place:

```text
[dynamic shell skipped: untrusted skill root]
```

A skill folder or a `SKILL.md` file that is a symbolic link counts as stored where the link points. If you keep your skills in another folder, link the whole `skills` folder instead of each skill.

## Add a command

Start a one-line command with an exclamation mark and a backtick, and end it with a backtick. Put a space or a new line before the exclamation mark. For a longer command, open a code block with three backticks and an exclamation mark.

This skill, saved as `~/.pi/agent/skills/branch-notes/SKILL.md`, uses both forms:

````md
---
name: branch-notes
description: Summarizes the uncommitted work on the current Git branch.
---

# Branch notes

Pi filled in the branch and the file list when it loaded this skill.

Current branch: !`git branch --show-current`

Files with uncommitted changes:

```!
git diff --name-only
```

Read the diff of each file and describe the change in one sentence.
````

Start a new session in a Git repository and ask for the work in your own words:

```text
Summarize my uncommitted work on this branch.
```

On a branch named `feature/login` with changes in `app.ts`, the agent reads:

```text
Pi filled in the branch and the file list when it loaded this skill.

Current branch: feature/login

Files with uncommitted changes:

app.ts

Read the diff of each file and describe the change in one sentence.
```

The agent sees the output but not the command. Say in the text that the values are current, as the first line of this example does. Otherwise the agent can take them for fixed text and ignore them.

In a skill that is allowed to run commands, a command inside a code example runs too. To show the one-line form without running it, put a character such as `(` directly before the exclamation mark.

## Let the agent load the skill

Do not type `/skill:branch-notes` when you want the output. Commands do not run in a skill that you load with `/skill:name` or that loads through [`globs`](globs.md). The agent sees this notice instead:

```text
[dynamic shell skipped: passive reference injection]
```

The skill then counts as loaded, so a later read in the same session shows the command as text and does not run it. Start a new session and ask in your own words.

For the same reason, do not use commands in a skill that sets `disable-model-invocation: true`, because you normally load it with `/skill:name`.

Commands run once per session, on the first load. They run again if the agent loads the skill after compaction. See [When a skill loads for the first time](first-load.md).

## Write commands that work in every project

- Commands start in the folder where you started Pi. Use standard POSIX shell syntax.
- To run a script from the skill's folder, write `"$PI_SKILL_DIR/scripts/recent-commits.sh"`. `PI_WORKSPACE` holds the folder where you started Pi. Keep the quotes, because a path can contain spaces.
- Keep commands fast. The agent waits for them, one after another, and each is stopped after 30 seconds.
- Do not change files or start servers. The commands run each time a session loads the skill.
- If a command fails or runs out of time, the skill still loads. The agent sees the command, the reason, and any output in its place.
- Output beyond 50,000 characters is cut off.

## Allow commands in other skills

`PI_TRUST_PROJECT_SKILL_SHELL` allows commands in every skill that Pi loads, including those from projects, packages, and `--skill` paths. A repository that you cloned can then run commands on your machine when the agent reads one of its skills. Read those skills first, and set the variable for one run instead of permanently:

```sh
PI_TRUST_PROJECT_SKILL_SHELL=1 pi
```

Pi loads a project's skills only after you trust the project. Without that trust, their commands do not run even with the variable set. The variable also has no effect on a `SKILL.md` that Pi did not load as a skill, such as one in a documentation folder.

For the accepted values, see [Environment variables](reference/environment-variables.md).
