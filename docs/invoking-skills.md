# Invoke skills in a message

Type `/skill:name` in a message to load a skill together with your request. Use it when you know which skill you want and do not want to wait for the agent to choose it. You can name several skills in one message, at any place in the text.

```text
/skill:pdf /skill:docx Turn report.pdf into a Word file.
```

Pi shows one `[skill]` row for each skill, followed by your request. Press `Ctrl+O` to expand the rows and read what the model got.

## Place the names

Skills that you name before your request are removed from its text. A skill that you name inside a sentence leaves its plain name there, so the sentence still reads right. The model gets the full instructions of the skill in both cases.

| You type | The request that the model gets with the skills |
| --- | --- |
| `/skill:pdf Summarize report.pdf.` | `Summarize report.pdf.` |
| `Summarize report.pdf with /skill:pdf.` | `Summarize report.pdf with pdf.` |
| `/skill:pdf /skill:docx Turn report.pdf into a Word file.` | `Turn report.pdf into a Word file.` |
| `Turn report.pdf into a Word file with /skill:pdf and /skill:docx.` | `Turn report.pdf into a Word file with pdf and docx.` |

Put a space or a new line before each `/skill:name`.

To write about a skill without loading it, put the name in backticks or in a fenced code block:

```text
What does `/skill:pdf` do?
```

If no loaded skill has the name that you typed, the text goes to the model as you wrote it, and Pi shows no warning. When a `[skill]` row is missing, check the spelling.

## Complete a name

Type `/` and the first letters of a skill, for example `Merge a.pdf with /pd`. Pi lists the matching skills, also in the middle of a sentence and on later lines. Press `Tab` to insert the selected one as `/skill:pdf`.

In the middle of a message, `Enter` also inserts the selected skill while the list is open. Press `Enter` again to send the message.

## Use skills with commands from other extensions

Some extensions have a command that passes your text to the agent as a prompt. You can name skills in that text. For example, with a command named `/relay`:

```text
/relay /skill:pdf /skill:docx Convert every PDF in docs/.
```

The model gets both skills and the request `Convert every PDF in docs/.`

## Send skills while the agent works

You can send a message with skills before the agent is done. `Enter` delivers it after the current tool calls, and `Alt+Enter` delivers it when the agent has finished. The skills wait in the queue with your message, and their rows appear when Pi delivers it.

`Alt+Up` returns queued messages to the editor. The editor then holds the full text of each skill instead of `/skill:name`. Clear it and type the message again with `/skill:name`. If you send the restored text and it holds several skills, the model gets their instructions, but their `model` and `thinking` fields do not apply.

**Wait until the agent is idle before you combine a prompt template with a skill**, as in `/tmpl dogs /skill:pdf`. While the agent works, two things go wrong:

- The model can get the skill first and respond to it before your prompt arrives.
- `Alt+Up` returns the prompt without the skill, and no message tells you. Add `/skill:name` again before you send it.

## What an invoked skill does

- Its `model` and `thinking` fields apply to the run. See [Model overrides](model-overrides.md).
- Its shell placeholders do not run. The model sees a notice in their place. See [Dynamic content](dynamic-content.md).
- When its text names another skill in backticks, such as `` `/pdf` ``, the model gets the name, description, and location of that skill. See [Skill references](skill-references.md).
