# pi-better-skills

## 🌐 **Join the Community**

> [!NOTE]
> **Building with AI doesn’t have to be a solo grind.**  
> Join our Discord community to meet other people exploring the latest models, tools, workflows, and ideas: **https://discord.gg/whhrDtCrSS**
>
> We talk about what’s new, what’s useful, and what’s actually worth paying attention to in AI.  
> *And if you want more than conversation,* members also get access to **heavily discounted AI products and services** — including deals on tools like **ChatGPT Plus** and more for just a few dollars.

pi-better-skills is a [Pi](https://github.com/earendil-works/pi) extension for [Agent Skills](https://agentskills.io). A skill can bring its own scripts, reference pages, and templates, and name them by a path such as `scripts/search.sh`. Pi alone looks for that path only in your project. With pi-better-skills, the agent finds the skill's files from any project.

The extension also gives the agent each skill whole, lets you name several skills in one message, and adds a few fields that a skill can set.

## Install

You need Pi 1.7.0 or later on Linux or macOS.

```text
pi install git:github.com/edxeth/pi-better-skills
```

If Pi is already open, run `/reload`. Then use your skills as before. Nothing needs to be set up.

## Documentation

To write a skill that brings its own files, start with [Use the files that come with a skill](docs/skill-paths.md).

### Guides

| Page | What it covers |
| --- | --- |
| [Use the files that come with a skill](docs/skill-paths.md) | How the agent finds a skill's files, and how to write paths in a skill |
| [Give the agent the whole skill on its first load](docs/first-load.md) | Why a partial read returns the whole `SKILL.md`, and how to keep partial reads |
| [Invoke skills in a message](docs/invoking-skills.md) | Several `/skill:name` in one message, name completion, and messages that you send while the agent works |
| [Load a skill when the agent works on matching files](docs/globs.md) | The `globs` field and its patterns |
| [Refer to other skills from a skill](docs/skill-references.md) | A skill that names other skills, and the list that the agent gets |
| [Choose the model and thinking level for a skill](docs/model-overrides.md) | The `model` and `thinking` fields |
| [Put live command output in a skill](docs/dynamic-content.md) | Shell commands in a `SKILL.md`, and which skills may run them |
| [Load Pi's own documentation only when needed](docs/pi-docs.md) | The `pi-docs` skill that replaces a block in every request |

### Reference

| Page | What it covers |
| --- | --- |
| [Frontmatter fields](docs/reference/frontmatter.md) | Every field that pi-better-skills reads from a `SKILL.md` |
| [Environment variables](docs/reference/environment-variables.md) | The switches, and the variables that a skill can use |
| [Settings](docs/reference/settings.md) | `pi-better-skills.json` |
| [Bash path correction](docs/reference/bash-path-correction.md) | Which commands get a corrected skill path |

[CHANGELOG.md](CHANGELOG.md) lists what changed. To work on pi-better-skills itself, read [Contributing](docs/contributing.md).

## License

ISC
