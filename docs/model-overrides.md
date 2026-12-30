# Choose the model and thinking level for a skill

Add `model` or `thinking` to a skill when its work needs a different model or thinking level than the rest of your session. Pi switches when the skill loads and switches back when the agent stops. For example, you can chat with a fast model and let a review skill run on a stronger one.

## Set the fields

Add one or both fields to the frontmatter of `SKILL.md`. This is `.pi/skills/deep-review/SKILL.md`:

```md
---
name: deep-review
description: Reviews a file for bugs. Use when the user asks for a deep review.
model: anthropic/claude-sonnet-5-6
thinking: high
---

Read the file, then report at most one bug in one sentence.
```

Start a new Pi session and name the skill in a prompt:

```text
/skill:deep-review calc.py
```

While the agent works, the line below the editor shows the skill's model and level. When the agent stops, it shows yours again.

### `model`

Write the provider, a slash, and the model id. To see the models that you can use, run `pi --list-models` and join the first two columns with a slash.

Always include the provider. A value without a slash, such as `claude-sonnet-5-6`, is ignored without a warning. Do not add a level to the id as you can with `--model`. Set `thinking` instead.

If you set only `model`, the thinking level can change too, because Pi applies the default level from your settings when it switches models. Set both fields when the level matters.

### `thinking`

Use `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. If the model does not have that level, Pi uses the next higher level that the model has, or its highest level if there is no higher one.

If you set only `thinking`, the model stays the same.

See [Frontmatter fields](reference/frontmatter.md) for the other fields of a skill.

## When the switch happens

| How the skill loads | What switches |
| --- | --- |
| You send `/skill:name` | The whole answer uses the skill's model and level, each time you send it. |
| You send `/skill:name` while the agent works | The switch waits until the agent receives your message. |
| The agent loads the skill by itself | The switch applies from the agent's next step, and only on the [first load in the session](first-load.md). |
| [A file pattern adds the skill](globs.md) | Nothing. |
| Another skill [names the skill](skill-references.md) | Nothing, until the agent loads the named skill. |

After the agent has loaded a skill by itself, later prompts that use the skill run on your own model. Send `/skill:name` to switch again.

If several skills set the same field, the last one wins. In a prompt that [names several skills](invoking-skills.md), that is the last one in the prompt.

## When Pi switches back

Pi restores your model and thinking level when the agent stops, also when you press **Escape**. Messages that you queue while the agent works still run on the skill's model.

If you choose another model or level while the agent works, Pi keeps your choice.

If a request to the skill's model fails and Pi retries it, the retry and the rest of the answer use your own model and level. No message tells you about this change.

## When a switch is skipped

The skill still loads and the agent continues on the current model. A skipped `model` does not affect `thinking`, which still applies.

| Problem | Warning |
| --- | --- |
| Pi does not know the model. | Yes |
| You are not logged in to the provider and have no API key for it. | Yes |
| The conversation is already larger than the model's context window. | Yes |
| The thinking level is not one of the listed values. | Yes |
| `model` has no slash. | No |
| Pi did not load the file as a skill, for example a `SKILL.md` in an ordinary project folder. | No |

With `pi -p`, you get no warnings at all.

## Before you choose a smaller model

A long conversation can fit the skill's model and still be close to its limit. If automatic compaction is on, Pi can then replace older messages with a summary while the skill runs. The summary stays after Pi switches back to your model. For a skill that you use in long sessions, choose a model with a context window as large as that of your usual model.
