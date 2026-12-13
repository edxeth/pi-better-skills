# pi-better-skills

## 🌐 **Join the Community**

> [!NOTE]
> **Building with AI doesn’t have to be a solo grind.**  
> Join our Discord community to meet other people exploring the latest models, tools, workflows, and ideas: **https://discord.gg/whhrDtCrSS**
>
> We talk about what’s new, what’s useful, and what’s actually worth paying attention to in AI.  
> *And if you want more than conversation,* members also get access to **heavily discounted AI products and services** — including deals on tools like **ChatGPT Plus** and more for just a few dollars.

`pi-better-skills` makes Pi skills resolve their bundled files from the skill directory, not from whatever project you are working in.

Pi implements the [Agent Skills standard](https://agentskills.io): small capability packages with a `SKILL.md`, helper scripts, reference files, templates, and assets. Many skills assume relative paths start at the skill folder. Pi runs tools from your current workspace, so a skill can say:

```bash
scripts/search.sh "query"
```

and the agent may try `./scripts/search.sh` in your project instead of the skill's own `scripts/search.sh`.

This extension gives the model the missing path context.

## Install

Requires Pi 1.7.0 or later.

```bash
pi install git:github.com/edxeth/pi-better-skills
```

`pi-better-skills` needs a POSIX environment (macOS, Linux). Windows paths are not supported.

New sessions load it automatically. Existing sessions need:

```text
/reload
```

## What it solves

### Skills can bundle real tools

Good skills are more than prompt text. They often include scripts, examples, templates, reference markdown, or small CLIs. `pi-better-skills` helps the agent find those bundled resources from any project directory.

That means a skill can safely say:

```bash
scripts/exa.sh search "agent skills" 5
```

or:

```md
Read reference/troubleshooting.md before continuing.
```

If the relative path does not exist in the workspace, the native `read` and `bash` tools fall back to the skill resource. Existing workspace files and directories take precedence, even when a skill contains the same path. Use `$PI_SKILL_DIR/path` or an absolute skill path to select the bundled resource explicitly. `$PI_SKILL_DIR` is the folder of the active skill. That is the skill that a `/skill:name` prompt invokes, or the skill whose `SKILL.md` the agent read last. A prompt that you send while the agent works changes the active skill only when pi delivers it. After a prompt that invokes several skills, no skill is active until the agent reads a `SKILL.md` file.

A `read` of `$PI_SKILL_DIR/path` or `$PI_WORKSPACE/path` runs with the variable replaced. When a relative `read` path falls back to the skill folder, the result ends with a short note that names the original path and the skill file that was read.

For `bash`, the extension blocks a command only when the evidence is strong, and the block reason contains the corrected command and the path that is missing in the workspace. When in doubt, the command runs unchanged. A path is corrected only when all of these hold:

- It is a plain, unquoted word that is missing in the directory where it runs, and a regular file in the skill. Directories (`tests/`, `examples/`) and paths with a segment that starts with a dot (`.git`, `.pi/skills`) are never corrected.
- It is a command that runs (`scripts/run.sh`, also after `sudo`, `env`, `NAME=value`, `time`, `nice`, `nohup`, `command`, `exec`, or `timeout`), a file read with `<`, a file argument of a reader (`cat`, `head`, `tail`, `bat`, `nl`, `wc`, `file`, `stat`, `ls`, `diff`, `cmp`), a file argument of `grep`, `egrep`, `fgrep`, `rg`, `sed`, or `jq` (the first argument is the pattern or program unless an option such as `-e` or `-f` gave it), the script of `bash`, `sh`, `zsh`, `python`, `python3`, `node`, `bun run`, `source`, or `.` (the script's own arguments are data), a source of `cp`, or a file tested with `test` or `[` when the command also reads or runs that path (`if [ -f scripts/run.sh ]; then scripts/run.sh; fi`). The guard knows a short list of options for each of these tools except the plain readers; anything but a harmless flag before an interpreter's script (`python3 -m`, `bash -c`, `node --require`) is not corrected. Output redirection targets, the values of a reader's output options (`-o`, `--output`, `--log`, and similar), and the arguments of other commands are never corrected. A path that the command itself writes or names for another program before it reads it (`touch x/y; cat x/y`) is not corrected either.
- The guard understands the whole command line, including pipelines, lists, subshells, command substitutions, and `if`/`while` bodies. Every command in it must be one of the tools above, a skill script that is itself corrected, or a filter or builtin that writes no file it names (`cd`, `echo`, `printf`, `true`, `pwd`, `sleep`, `date`, `sort`, `uniq`, `cut`, `tr`, `rev`, `tac`, `column`, `fold`, `paste`, `basename`, `dirname`, `realpath`, `sha256sum`, `md5sum`, `base64`, `xxd`, `od`, `env`, `export`, `set`, `unset`). Any other command anywhere in the line (`rm`, `xargs`, `awk`, `chmod`, `mv`, `tee`, `touch`, `mkdir`, `git`, `find`, `read`, `for`, `[[`, a workspace script, an unknown word), an option outside a tool's list, an in-place edit (`sed -i`), an output redirection to anything but a plain name (`> $(ls x/y)`, `> $f`), or an expansion that a script, `cp`, `sed`, or `sort`/`uniq`/`xxd` could write to leaves the whole command as written. So `ls references/guide.md | xargs rm` and `awk '{print > FILENAME}' references/guide.md` run unchanged.
- The directory where it runs is known. The extension follows `cd` and `pushd` into directories that exist, including `~`, `$HOME`, and `${HOME}`. After a `cd` to a variable, a missing directory, `cd -`, or `popd`, after a `cd` that may or may not have run, after a `cd` home or to a relative directory that follows any mention of `HOME` or `CDPATH` (other than `$HOME` or `${HOME}`) in the same command, such as `HOME=…` or `read HOME`, and after a `cd` to a relative directory without a leading `./` or `../` while `CDPATH` is set, the directory is unknown, and later paths are not corrected.

Custom tools keep their own path semantics.

### Less path babysitting

Without this extension, users and skill authors have to over-explain paths:

- “First cd into the skill directory.”
- “Use the absolute path to this script.”
- “Do not run this from the project root.”
- “If it fails, retry with `/home/.../skills/...`.”

`pi-better-skills` injects a small `<skill_context>` block when a `SKILL.md` is loaded, so the model sees where the skill lives and which paths belong to the skill versus the workspace.

The path and command guidance travels in two places:

- **System prompt.** Every request carries a short `<agent_skills>` section in its system prompt. The text is the same for the whole conversation, and the extension adds it only to the request, not to your session files. The section explains how skill paths work. It also tells the model that a `<skill name="…" location="…">` block in the conversation is the complete skill. The model then works from the block instead of reading its `SKILL.md` again. Without this note, some models (GPT-6 Astra in tests) read the file again right after `/skill:name`. If another extension replaces the whole system prompt, pi-better-skills adds the section back when the new prompt still contains Pi's list of skills.
- **Skill bodies.** Each delivered skill body carries a small `<skill_context>` block naming the skill's folder and your project folder, so the rules point at the right places.

The extension does not modify the original `SKILL.md` file. If compaction removes the skill text, loading it again restores the directory context too.

### Better compatibility with Agent Skills

Pi implements the Agent Skills standard, where `SKILL.md` can refer to bundled scripts, references, templates, and assets.

Pi core keeps skills simple and asks the model to resolve relative paths itself. `pi-better-skills` adds the path ergonomics skill authors expect:

- skill-local directory awareness
- safer skill-resource path resolution
- `PI_SKILL_DIR` and `PI_WORKSPACE`
- dynamic `SKILL.md` shell placeholders for trusted skills

### Skills load whole the first time

Models often load a `SKILL.md` with a line range, for example `offset=1, limit=200`, and sometimes never read the rest. Rules at the end of the file then never reach the model.

The first time a `SKILL.md` loads in a session, the model gets the whole file. A skill file is a file named exactly `SKILL.md`, or a file pi itself loaded as a skill. An ordinary file such as `docs/MY_SKILL.md` is not one.

- A `read` of the file loses its `offset`/`limit`, and its result is the complete file, even past pi's 2000-line/50KB read cap.
- Any other tool whose output shows part of the file gets the skill's complete body appended as an extra block. This works for any tool, whatever its name and however it names the file. Examples are `head` or `sed` in bash, a notebook cell, and a `codemode` script. An MCP wrapper also counts, and so does a tool that shows only the end of long output when its call names the skill. How much of the file the output must show depends on whether the call names the skill:
  - The call names the skill when an input of the call, or of a call its script made, holds the path of its `SKILL.md` (also behind `~` or `$HOME`, or through a symlink) or the path of its folder, absolute or relative to the workspace. A path in a shell `#` comment (outside quotes) or on a line that starts with `//` does not count. Then at least three consecutive non-blank lines of the file (at least 40 characters), in any position, are a load.
  - Otherwise the output alone must show the skill. It must hold the whole body, or show the file's own start: at least six consecutive non-blank lines and 200 characters that begin at the file's first line or at the body's first line. A run from the middle of the file is never a load then. Skills hold templates and examples, and files written from them share those lines. For example, `head -40 "$DIR/SKILL.md"` with a computed path is completed, and `sed -n 100,150p "$DIR/SKILL.md"` is not a load.
  - The text `SKILL.md` alone, or the path of another skill, does not name a skill.

  Line-number prefixes (`cat -n`, `12 text`) and text inside escaped strings (JSON, nested JSON, single-quoted) are recognized. A whole body shorter than three lines also counts when the tool call, or a call its script made, names that `SKILL.md` or the skill's folder in any path form, such as a glob, or when the output also shows the skill's frontmatter. A single `grep` hit on a longer skill is not a load. A hit that shows the whole of a one-line body in a call that names the file is one.
- The appended block holds the body, not the frontmatter, like the skill tools of other agents. It uses the same `<skill name="…" location="…">` tag as pi's own skill blocks, so the file is named even when the tool call did not name it. A one-line note says the frontmatter is omitted, gives the file line where the body starts, and says to read the file only for its exact contents, for example to edit the skill. That read is a later load, so it returns the exact lines.

A complete skill body that is already in the conversation also counts as the first load. Such a body comes from a `/skill:name` prompt or a `[skill]` row, or from another extension that delivers a skill. A `globs` skill also counts, and so does a referenced skill whose full text `PI_BETTER_SKILLS_INJECT_REFERENCES=1` injects (see the sections below). A reference list does not load the skills that it names. Before the agent's next tool call, the extension compares the body with the file. If they match, the skill counts as loaded for the rest of the session, even after the file changes. If they do not match, the next read of the file returns the whole file.

Every later load of the same file comes back exactly as the tool returned it. It gets no `<skill_context>`, no dynamic shell output, no model or thinking switch, and no reference list or referenced skills. The agent sees the file's real lines, so it can page through or edit a skill safely. For example, after `/skill:name`, a read of part of that `SKILL.md` returns only the lines that the agent asked for. The one exception is the active skill used for resolving relative paths, which a later load still updates. Compaction starts a new session for this purpose. Tree navigation and resumed sessions count only loads on the active branch since its latest compaction. A failed or blocked read does not count. A read that runs while the first read of the same file is still running keeps its range. If its result arrives first, it does not count. If the first read fails, that parallel read, when it returns later, or else the next read, is the first load. A load counts only if the result that is saved in the session still holds the text that pi-better-skills delivered (another extension may add text before or after it): when another extension replaces the result, for example to redact it, the next read is the first load again. When a resumed session, compaction, or tree navigation rebuilds the loads from the saved session, a successful `read` of the skill file counts when its saved result shares a line that holds a letter or a digit with the file; a read that was redirected into a skill folder counts by the path its note names. After a resume a load can, in corner cases, count as new again, for example a `$PI_SKILL_DIR` read whose result another extension changed.

With Pi's `codemode` tool, the model writes a script that calls the other tools. The script gets the exact result of each `tools.read()` and `tools.bash()` call, so `tools.bash()` keeps its `output` and `exit_code` fields. Only the script's output reaches the model, so pi-better-skills makes its additions there. For example, it adds the complete body of a skill that the script printed in part. If a script reads several `SKILL.md` files, pi-better-skills does not complete or decorate its output. Each skill that such a script printed whole counts as loaded and gets its references after the output.

To keep pi's native partial reads:

```bash
PI_BETTER_SKILLS_PARTIAL_SKILL_READS=1 pi
```

## Optional: trim pi's built-in docs prompt (`pi-docs`)

Pi core injects a "Pi documentation" block (~280 tokens) into every system prompt, pointing the model at the installed package's README, `docs/`, and `examples/`. `pi-better-skills` can convert that block into a generated skill so its content loads on demand instead:

- The block is removed from every request sent to the model, including replies started by background helpers or by tool results. A `pi-docs` skill is registered whose body is inherited verbatim from the live block, matching the installed Pi's wording and paths.
- Removal happens in two stages. The request stage (`context_with_system`) trims pi's own head. The payload stage (`before_provider_request`) re-enforces the strip after a forced prompt — another extension's `before_agent_start` return, which Pi applies after the request transforms — rebuilds the head from the base prompt. Exact-text removal in both stages keeps the surviving prompt byte-stable across turns for provider caching, and forced prompts that do not contain Pi's exact block ship byte-exact.
- The payload stage recognizes the system-text carriers of the pi-ai 0.87.1 API families: openai-completions/Mistral `messages[0]` (role `system` or `developer`), openai-responses/Azure `input[0]`, Anthropic `system[]` text blocks (OAuth identity block included), Bedrock `system[]` text blocks, Codex `instructions`, and Google/Vertex `config.systemInstruction`. Unknown payload shapes are left untouched (fail open), and `PI_BETTER_SKILLS_DEBUG=1` prints a watchdog line when the block survives a recognized slot.
- The skill file lives at `<agent-dir>/cache/pi-better-skills/pi-docs/SKILL.md`, outside pi's native skill roots, and is rewritten only when pi's block changes.
- One gate: the strip happens only when the skill actually loaded at that path. If pi's prompt drifts past the structural anchors (header line and first bullet), the session falls back to completely stock behavior — no strip, no skill, nothing broken. Uninstalling the extension removes the feature and the file together.
- A user's own `pi-docs` skill wins name collisions; the extension stands down.

The feature is on by default. To opt out:

```bash
PI_BETTER_SKILLS_NO_PI_DOCS=1 pi   # or export it, or write it inline per command
```

`PI_BETTER_SKILLS_NO_PI_DOCS=1 pi ...` also works for one-off runs. Set `PI_BETTER_SKILLS_DEBUG=1` for maintainer diagnostics on stderr.

Pi's saved session files keep the original block; only what gets sent to the model is trimmed. Everything else in the prompt is left untouched.

## When to use it

Install this if you use skills that include any of the following:

- `scripts/` helpers
- `references/` markdown
- templates, assets, examples, fixtures, or config files
- composite skills that call sibling skills
- skills authored for the Agent Skills standard
- dynamic prompt content such as ``!`git branch --show-current` `` inside `SKILL.md`

You probably do not need it for skills that are only a short prompt with no bundled files.

## How to use it well

### As a user

Use skills normally:

```text
/skill:deep-research compare current browser automation libraries
```

or ask pi naturally:

```text
Research the latest approaches to browser-use agents.
```

When the agent loads a matching skill, `pi-better-skills` adds the missing path context automatically. You should not need to tell the model where the skill folder is.

You can mention multiple skills in one message:

```text
/skill:visual-explainer What's docs.lakebed.dev about? /skill:firecrawl
```

Each skill loads as its own `[skill] <name>` row. Skills at the very start of the message only load: their names leave the text. Skills named anywhere else stay as plain words, so your sentence still reads right.

| You type | The model gets as your message |
| --- | --- |
| `/skill:pdf /skill:docx Turn report.pdf into a Word file.` | `Turn report.pdf into a Word file.` |
| `Turn report.pdf into a Word file with /skill:pdf and /skill:docx.` | `Turn report.pdf into a Word file with pdf and docx.` |
| `/swarm /skill:pdf /skill:docx Convert every PDF in docs/.` | `Convert every PDF in docs/.` |

The last row works for any command from another extension that passes your text on, such as `/swarm` from pi-subagents. Spaces and new lines before or between the opening skills don't count as text.

For multi-skill messages, `pi-better-skills` handles the skill expansion itself. This also covers a prompt that another extension sends for you with `pi.sendUserMessage()`, such as the task of `/swarm <task>`, where Pi itself expands no skills. Each skill appears as its own `[skill] <name>` row before your prompt. For an idle prompt, the model also gets each skill as a separate message before the cleaned user request. Skill bodies stay separate from the cleaned idle request. Some models may reread these skill files despite already receiving their contents: earlier GPT-6 Astra tests observed this with separate messages. The current fix prioritizes separate rows and a stable conversation prefix; that model behavior has not been remeasured with the restored system guidance. A prompt that you send while the agent works (Enter or Alt+Enter) keeps its skills inside the queued message: Alt+Up returns them to the editor with it, and the model gets them only with it. Its rows appear when Pi delivers it. A queued prompt that starts with a prompt template (`/tmpl … /skill:name`) is the exception. Pi expands a template only at the start of the text, and it offers extensions no way to expand one, so the skills go into the queue as separate messages before the prompt. In Pi's one-at-a-time queue mode, the model can then get such a skill one turn before the prompt. A prompt with a skill whose text contains its own `</skill>` line keeps Pi's usual display, where only the first skill is a row. Pi's HTML export shows these prompts as plain text with their skill blocks. A prompt that names only one skill, at its start, keeps Pi's usual layout and gets the same guidance as a file read. A `/skill:name` inside backticks or inside a fenced code block is plain text: the extension leaves it as you wrote it. A period, dash or underscore right after a skill name stays in the text when the name without it names a skill, so `Use /skill:alpha.` invokes `alpha`.

After installing or editing the extension in an existing pi session, reload pi:

```text
/reload
```

### As a skill author

Write skills as if `SKILL.md` is the home base for bundled resources.

Good:

````md
Run the helper:

```bash
scripts/search.sh "{{query}}"
```

If it fails, read reference/troubleshooting.md.
````

Also good when you want to be explicit:

```bash
$PI_SKILL_DIR/scripts/search.sh "query"
```

Use `$PI_WORKSPACE` when you mean the user's current working dir:

```bash
$PI_WORKSPACE/scripts/build.sh
```

Keep ordinary project commands ordinary:

```bash
git status
bun test
```

Those should still run in the user's workspace, not in the skill folder.

### For dynamic skill content

Trusted global skills can include shell placeholders that are evaluated when the agent reads `SKILL.md`:

```md
Current branch: !`git branch --show-current`
```

or:

````md
Changed files:
```!
git diff --name-only
```
````

Dynamic commands run from the current workspace and receive:

- `PI_SKILL_DIR` — the active skill directory
- `PI_WORKSPACE` — the current pi workspace

A command runs exactly as the skill file has it. The shell expands `${PI_SKILL_DIR}` and `${PI_WORKSPACE}` from these variables, so a path with shell syntax in its name stays data. Quote them (`"${PI_WORKSPACE}"`) when a path can hold spaces.

A placeholder runs only inside the text that the read skill's own file supplied to the tool result, with that skill's trust. Other text in the same result, such as a second skill or a JSON string, is left exactly as the tool returned it. Skill commands such as `/skill:name`, automatic loading, and referenced skills do not execute these placeholders. They show a skipped notice instead. The system-level guidance tells the model not to run the placeholders or repeat their commands unless you ask.

Use this for lightweight context that genuinely helps the workflow. Do not use it for slow setup, long-running processes, or surprising side effects.

## Model and thinking overrides

Skills can request a model switch or thinking level change by adding frontmatter fields to `SKILL.md`:

```yaml
---
name: my-skill
description: Heavy analysis task.
model: anthropic/claude-sonnet-4-6
thinking: high
---
```

When the agent loads the skill, or when you invoke it with `/skill:name`, `pi-better-skills` switches to that model and thinking level. Both fields are optional. Omit one to leave it unchanged.

A `/skill:name` prompt switches before the first request of its run. A prompt that you send while the agent works switches when Pi delivers it, not when you queue it. A prompt that invokes several skills applies them in prompt order, so for each field the last skill wins. Skills that another skill references and skills that `globs` inject switch nothing.

Only a skill that pi loaded can switch the model or the thinking level. A `SKILL.md` file that pi did not load, for example one in a project folder, switches nothing. The values come from the skill's file, never from tool output. A partial read switches nothing, unless the extension completes it to the whole skill (see "Skills load whole the first time").

Valid thinking levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. If the current model does not support the level, Pi uses the nearest level that the model supports.

The switch lasts for one user request. After the agent finishes responding, the extension restores what it changed. It restores the model only if it switched the model and the model is still the one it switched to. If you pick another model during the request, your choice stays. The same rule applies to the thinking level, also when a later skill in the same request switches only the model. A model switch that failed is not undone. Several switches within one request stack, and the restore returns to the values from before the first one.

### What gets skipped

| Condition | Behavior |
|-----------|----------|
| Model doesn't exist in registry | Skipped, no crash |
| No auth configured for model | Skipped, no crash |
| Invalid thinking level | Skipped, no crash |
| Skill that pi did not load | Skipped |
| Current context exceeds target model's window | Skipped, no crash |

Invalid values produce a UI notification when pi runs interactively. In print or RPC mode they fail silently.

### Model naming

Use `provider/model-id` format. Match the string you'd pass to `--model`:

```yaml
model: anthropic/claude-sonnet-4-6
model: openai/gpt-5.4-mini
model: google/gemini-3.1-pro-preview
```

### Context window safety

If the running session has more tokens than the target model's `contextWindow`, the model switch is skipped. You can't accidentally shrink the window and lose context.

## Auto-injecting skills with `globs`

Skills with a `globs` field in their frontmatter get injected when a tool call names a matching file, whatever the tool. You don't need to load the skill manually.

### Frontmatter format

```yaml
---
name: react-patterns
description: React component best practices
globs: ["**/*.tsx", "**/*.jsx"]
---
```

You can also use YAML list format:

```yaml
---
name: react-patterns
description: React component best practices
globs:
  - "**/*.tsx"
  - "**/*.jsx"
---
```

Or a single pattern:

```yaml
---
name: docker-tips
description: Dockerfile and compose conventions
globs: "Dockerfile*"
---
```

### Deduplication

A skill injects once while its body is in the conversation. If compaction or tree navigation removes it, it can inject again.

### Supported glob patterns

| Pattern | Matches | Example match |
|---------|---------|---------------|
| `*.tsx` | Files ending in `.tsx` in any directory | `src/Button.tsx` |
| `**/*.tsx` | `.tsx` files at any depth | `src/components/Button.tsx` |
| `src/**/*.ts` | `.ts` files under `src/` | `src/utils/parse.ts` |
| `Dockerfile` | Files named `Dockerfile` anywhere | `project/Dockerfile` |
| `*.{ts,tsx}` | `.ts` or `.tsx` files | `src/utils.ts`, `src/Button.tsx` |
| `**/*.css` | `.css` files at any depth | `src/styles.css` |
| `**/*.test.ts` | Test files at any depth | `src/Button.test.ts` |
| `docs/**` | Everything under `docs/` | `docs/api/overview.md` |
| `**/fixtures/**` | Everything under any `fixtures/` dir | `tests/fixtures/data.json` |

Dot files are matched. Bare patterns without a `/` match against the filename in any directory, so `*.tsx` works the same as `**/*.tsx`. Patterns with a `/` match the path relative to the workspace, so `src/**/*.ts` matches `src/utils/parse.ts` but not `lib/src/parse.ts`. Patterns that start with `**/` match at any depth, also for files outside the workspace.

### What gets injected

The extension reads the skill's `SKILL.md`, adds a `<skill_context>` block naming the skill's directory and the workspace, and prepends the result. Dynamic shell placeholders (`!`backtick) are **not** executed for auto-injected skills — they are neutralized with a visible note. They only run when you read the skill directly.

Glob auto-injection follows Pi's Manual or Auto choice for the current run. If another extension such as pi-token-burden sets a skill to Manual, matching files do not load it. Setting it to Auto allows matches, even if its `SKILL.md` declares `disable-model-invocation: true`. Extension load order does not matter. You can still load a Manual skill explicitly with `/skill:name` or by reading its `SKILL.md`.

### When globs don't match

The extension is a no-op. Skills without `globs` behave like before.

## Composing skills with inline references

A `SKILL.md` body can name other skills with backticked slash references. The extension recognizes two forms:

- `` `/<skill-name>` ``, for example `` `/grilling` ``
- `` `/skill:<skill-name>` ``, for example `` `/skill:grilling` ``

```md
Run a `/grilling` session, using the `/skill:prototype` skill.
```

The whole backticked text must be the reference. Other backticked text, such as `` `git status` ``, `` `/usr/bin/env` ``, or `` `./scripts/foo.sh` ``, is ordinary text.

When a skill loads, `pi-better-skills` adds a reference list after it. The skill text stays unchanged. The reference list gives the name, the description, and the file path of each skill that the loaded skill names. It uses the same `<skill>` format as the skill list in the pi system prompt:

```xml
<referenced_skills>
This skill names these skills. Their text is not loaded.
  <skill>
    <name>grilling</name>
    <description>Grill the user relentlessly about a plan, decision, or idea.</description>
    <location>/home/me/.pi/agent/skills/grilling/SKILL.md</location>
  </skill>
  <skill>
    <name>prototype</name>
    <description>Build a throwaway prototype to answer a design question.</description>
    <location>/home/me/.pi/agent/skills/prototype/SKILL.md</location>
  </skill>
</referenced_skills>
```

The reference list gives only facts, not instructions. The agent decides which of the listed skills to read, as it does with the skill list in the pi system prompt. A skill that the agent reads also loads whole, with its own reference list. An entry costs only the tokens of a name, a description, and a path, whatever the size of the skill that it names. A skill that names twenty other skills therefore stays small.

Where the reference list goes depends on how the skill loads:

| How the skill loads | Where the reference list goes |
|----------|----------|
| A `/skill:name` command | In the skill block, after the skill text |
| Other messages with `/skill:` names | In the `[skill]` row of each skill |
| The model reads a `SKILL.md` | At the end of the read result |
| `globs` auto-injection | After the injected skill |
| Another tool shows the text of a `SKILL.md` | At the end of the tool result, also when the tool call does not name the file or the tool returns the text as an escaped string, such as JSON |

A message with `/skill:` names sends the skill text with its reference list every time. The other ways give the list only with the first load of the skill in a session. Later loads come back as the tool returned them. When a tool result shows several skills, each skill that it shows whole gets its own reference list after the output. In a call that names several `SKILL.md` files, a skill that the result shows only in part gets none. When the call names only one of them, that skill is completed and gets its list, as a single load does. A body that two skills share, or that is part of another skill shown whole, names no skill and gets none, unless the output shows that skill's whole file with its frontmatter. Each reference list comes from the body of its own skill, never from other text in the result.

### Which skills are in the list

A reference goes in the list when its name matches a skill that pi loaded for the session. This includes skills with `disable-model-invocation: true`. Pi keeps these skills out of its system prompt, so the reference list is often the only place where the agent finds them. Any other reference stays plain text and goes in no list. Examples are a typo such as `` `/typo` `` and a skill from a project that you did not trust. Another example is a skill that a package `skills` filter or `--no-skills` excludes.

### Turn off the reference list for a skill

To turn off the reference list for a skill:

1. Create or open the configuration file `~/.pi/agent/pi-better-skills.json`. If `PI_CODING_AGENT_DIR` is set, use `pi-better-skills.json` in that directory.
2. Add the skill name to `exclude`:

   ```json
   { "references": { "exclude": ["ask-matt"] } }
   ```

3. If pi is running, run `/reload`. The extension reads the file only when a session starts.

The skill then gets no reference list, and its references stay plain text, as in pi without this extension. Other skills that name this skill still list it.

If the file has a problem, the extension shows a message that names the file and the problem:

- It shows an error if it cannot read the file, if the file is not valid JSON, or if a value has the wrong type. Until you correct the file, no skill is excluded.
- It shows a warning if the file has an unknown key, or if a name in `exclude` matches no loaded skill.

When pi runs without a UI, for example in print mode, these messages go to stderr.

### Inject full skills instead

To inject the full text of each referenced skill instead of the reference list, set this environment variable:

```bash
PI_BETTER_SKILLS_INJECT_REFERENCES=1 pi
```

When this variable is set:

- The extension also injects the skills that a referenced skill names.
- It injects each skill once while its text is in the context. After compaction or tree navigation, it can inject the skill again.
- A `/skill:name` command sends each referenced skill as a separate `[skill]` row before your prompt.
- For a skill in `exclude`, the extension injects no referenced skills. When another skill names it, its text is still injected, but the skills that it names are not.
- When a tool shows a skill whole without a plain `SKILL.md` read, the referenced skills follow the tool output. Examples are a call that names no `SKILL.md` path, a call that reads several, and a result that holds the skill as escaped text, such as JSON. The extension leaves the tool output unchanged. When the result shows only part of the skill inside escaped text, the extension appends the complete body as plain text. That copy gets the dynamic shell output, the `model` and `thinking` switch, and makes the skill the active skill. A skill that a tool result shows whole, also inside escaped text, counts as in the context while that result is on the branch, so the extension does not inject it again. After `/reload`, this holds for a body of at least three lines and 40 characters, or for one shown with its frontmatter. A shorter body that counted only because the call named its file can be injected again. A result that gains no blocks is not replaced, so its structured output stays.
- Dynamic shell placeholders in injected skills do not run. The extension replaces them with a visible note.
- The `model` and `thinking` fields of an injected skill have no effect. They apply only to the skill that you load.

## Trust and safety

Skills can instruct the model to run commands, and dynamic skill placeholders can run shell commands when a skill is first read in a session.

Project-scoped skills (`.pi/skills`, project `.agents/skills`, skill entries in project `.pi/settings.json`) are discovered only after you trust the project. This matches the boundary of pi itself. Global skills, packages, entries in `~/.pi/agent/settings.json`, and explicit CLI `--skill` paths are always discoverable.

For that reason, dynamic shell execution is enabled by default only for user/global skill roots:

- `~/.pi/agent/skills` (pi's agent directory, so `$PI_CODING_AGENT_DIR/skills` when you set `PI_CODING_AGENT_DIR`)
- `~/.agents/skills`

Trust follows the real location of the skill's folder and of its `SKILL.md` file. A skill folder or a `SKILL.md` file that is a symlink inside one of these roots but points outside them is not trusted, and its placeholders show the skipped notice.

Project-local skill shell execution is disabled by default because cloned repositories can contain untrusted `.pi/skills` content.

To opt in for project-local dynamic shell placeholders:

```bash
export PI_TRUST_PROJECT_SKILL_SHELL=1
```

Only do this in repositories you trust. It trusts only skills that pi loaded. Any other `SKILL.md` file, such as one in a docs folder or in `node_modules`, never runs placeholders.
