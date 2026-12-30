# Frontmatter fields

pi-better-skills reads these fields from the frontmatter of a `SKILL.md`, the block between two `---` lines at the top of the file. Pi itself defines `name`, `description`, and `disable-model-invocation`. The other fields work only with pi-better-skills.

```markdown
---
name: react-patterns
description: React component conventions
globs: ["**/*.tsx", "**/*.jsx"]
model: anthropic/claude-sonnet-5-6
thinking: high
---
```

| Field | Values | Default | Effect |
| --- | --- | --- | --- |
| `globs` | One pattern, or a list of patterns, each in quotes | Not set | The skill loads when the agent works on a file that matches. See [Load a skill when the agent works on matching files](../globs.md). |
| `model` | A provider, a slash, and a model id | Not set | Pi switches to this model while the skill runs. A value without a slash is ignored without a warning. See [Choose the model and thinking level for a skill](../model-overrides.md). |
| `thinking` | `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` | Not set | Pi switches to this thinking level while the skill runs. |
| `disable-model-invocation` | `true` | Off | Matching files do not load the skill through `globs`. A skill that names this skill still lists it. See [Refer to other skills from a skill](../skill-references.md). |
| `name`, `description` | Text | None. Pi requires both. | Shown for the skill in the list that a skill gets for the skills that it names. |

`model` and `thinking` apply when you send `/skill:name` and when the agent loads the skill by itself. They have no effect when the skill loads through `globs`.
