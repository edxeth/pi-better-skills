# Refer to other skills from a skill

A skill can name other skills in its text. When the skill loads, pi-better-skills gives the agent the description and the file path of each skill that it names. Use this to build a skill out of smaller ones, without copying their text.

## Name a skill

In the text of your `SKILL.md`, put a slash and the skill name between backticks. Both of these forms work:

- `` `/grilling` ``
- `` `/skill:grilling` ``

For example, this is the file `~/.pi/agent/skills/plan-feature/SKILL.md`:

```md
---
name: plan-feature
description: Plan a feature before writing code.
---

Run a `/grilling` session, then build a sketch with the `/skill:prototype` skill.
```

Put nothing else between the backticks. A name without backticks is ordinary text.

## What the agent gets

Your skill text stays as you wrote it. After it, the agent gets this list:

```xml
<referenced_skills>
This skill names these skills. Their text is not loaded.
  <skill>
    <name>grilling</name>
    <description>Ask hard questions about a plan or an idea.</description>
    <location>/home/me/.pi/agent/skills/grilling/SKILL.md</location>
  </skill>
  <skill>
    <name>prototype</name>
    <description>Build a throwaway prototype to answer a design question.</description>
    <location>/home/me/.pi/agent/skills/prototype/SKILL.md</location>
  </skill>
</referenced_skills>
```

The list does not tell the agent to read these skills. The agent decides from your text and the descriptions. If a skill is required, say so in your text, for example "Read the `/grilling` skill before you start".

When the agent reads a listed skill, that skill loads like any other and brings its own list.

The list arrives in each of these cases:

| How the skill loads | Where the list is |
| --- | --- |
| You type `/skill:name` in a message | After the skill text, every time |
| The agent reads the `SKILL.md` file, or prints it with a command | At the end of the tool result, the first time |
| A file matches the skill's [`globs`](globs.md) | After the skill text |

If the skill is already in the conversation, reading its file again adds no list. After a compaction, the next read adds it again.

## If a skill is missing from the list

The list contains only skills that Pi loaded for the session. Any other name stays ordinary text, and you get no message. Check these causes:

- The name has a typo.
- The skill belongs to a project that you did not trust.
- A setting or `--no-skills` keeps the skill out of the session.

A skill with `disable-model-invocation: true` does appear in the list, although Pi leaves it out of its own skill list. The agent can then read it. See [Frontmatter fields](reference/frontmatter.md).

## Turn off the list for one skill

A skill that names many others, such as an index of your skills, may not need the list. To turn it off:

1. Open or create `~/.pi/agent/pi-better-skills.json`.
2. Add the name of the skill that contains the references:

   ```json
   { "references": { "exclude": ["plan-feature"] } }
   ```

3. If Pi is running, type `/reload`.

Other skills that name `plan-feature` still list it.

If the file is not valid or `exclude` is not a list of names, Pi shows an error and excludes nothing. A misspelled key or skill name gives a warning. See [Settings](reference/settings.md).

## Load the full text instead of a list

To give the agent the full text of every named skill at once, set the environment variable `PI_BETTER_SKILLS_INJECT_REFERENCES` to `1`:

```sh
PI_BETTER_SKILLS_INJECT_REFERENCES=1 pi
```

This also loads the skills that the named skills name, so one skill can add a lot of text to the conversation. Each skill is added once, and again only when its text is no longer in the conversation, for example after a compaction.

Skills that load this way differ from skills that the agent reads:

- Their [shell placeholders](dynamic-content.md) do not run. The agent sees a note in place of the output.
- Their [`model` and `thinking` fields](model-overrides.md) have no effect.

For a skill in `exclude`, the skills that it names are not loaded.

See [Environment variables](reference/environment-variables.md).
