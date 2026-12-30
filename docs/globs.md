# Load a skill when the agent works on matching files

Add a `globs` field to a skill, and the skill loads by itself when the agent works on a file that matches. You do not type `/skill:name`, and the agent does not have to choose the skill. Use it for conventions that belong to a kind of file, such as React components, stylesheets, or Dockerfiles.

## Add `globs` to a skill

1. Add the field to the frontmatter of the skill's `SKILL.md`, for example `.pi/skills/react-patterns/SKILL.md`:

   ```markdown
   ---
   name: react-patterns
   description: React component conventions
   globs: ["**/*.tsx", "**/*.jsx"]
   ---

   Write each component as a named export.
   ```

2. If you added a new skill while Pi was running, run `/reload`. A change to the `globs` of a loaded skill applies from your next prompt.
3. Ask for work on a matching file:

   ```text
   Read src/Button.tsx and add a disabled prop.
   ```

When the agent reads `src/Button.tsx`, it gets the text of `react-patterns` together with the file. To see the skill text, press **Ctrl+O** to expand the tool output.

You can also write the patterns as a YAML list:

```yaml
globs:
  - "**/*.tsx"
  - "**/*.jsx"
```

For a single pattern, a string is enough:

```yaml
globs: "Dockerfile*"
```

Put every pattern in quotes. Pi does not load a skill whose frontmatter has an unquoted pattern that starts with `*`. Do not put several patterns in one string: `"*.ts, *.tsx"` matches neither kind of file.

## Choose a pattern

| Pattern | Matches | Example |
| --- | --- | --- |
| `*.tsx` | `.tsx` files in any folder | `src/Button.tsx` |
| `*.{ts,tsx}` | `.ts` and `.tsx` files in any folder | `src/utils.ts` |
| `*.test.ts` | Files that end in `.test.ts` in any folder | `src/Button.test.ts` |
| `Dockerfile` | Files named `Dockerfile` in any folder | `project/Dockerfile` |
| `src/**/*.ts` | `.ts` files at any depth in the `src` folder of the workspace | `src/utils/parse.ts` |
| `docs/**` | Everything in the `docs` folder of the workspace | `docs/api/overview.md` |
| `**/fixtures/**` | Everything in any folder named `fixtures` | `tests/fixtures/data.json` |

The workspace is the folder in which you start Pi. Where a pattern applies depends on its slashes:

- **No slash.** The pattern matches the file name in any folder, also outside the workspace. `*.tsx` and `**/*.tsx` match the same files.
- **A slash.** The pattern matches the path from the workspace. `src/**/*.ts` does not match `lib/src/parse.ts`.
- **`**/` at the start.** The pattern matches at any depth, also outside the workspace.

Patterns also match files whose names start with a dot. Upper and lower case must match.

A pattern cannot exclude files. `!*.test.ts` matches every file that is not a test file, so a skill with this pattern loads for almost everything.

## Know when the skill loads

The skill loads when a tool call names an existing file that matches, whatever the tool. Reading, editing, and writing count, and so does a shell command such as `cat src/Button.tsx`. A command that names only a folder or a wildcard, such as `cat src/*.tsx`, does not load the skill. A tool call that fails does not load it either.

The skill arrives with the result of the tool call. When the agent creates a file, it gets the skill only after it has written that file. If the first version must follow the skill, start your prompt with `/skill:react-patterns` ([Invoke skills](invoking-skills.md)).

A skill loads this way only while its text is not in the conversation. After compaction removes the text, the next matching file loads the skill again.

## Leave out commands and model fields

- **Commands in the skill do not run.** A note replaces each [dynamic command](dynamic-content.md). If the agent later reads the `SKILL.md`, the commands still do not run, because the skill is already loaded. Do not use `globs` for a skill that needs their output.
- **The model stays the same.** The `model` and `thinking` fields have no effect when a skill loads through `globs` ([Model overrides](model-overrides.md)).

If the skill names other skills, the agent gets the list of them as usual ([Skill references](skill-references.md)).

## Stop a skill from loading by itself

To stop only the loading for matching files, remove `globs`. The agent can still choose the skill.

To load the skill only when you ask for it, set `disable-model-invocation: true`. Matching files then do not load it, and Pi leaves it out of the skill list that the agent sees. You can still load it with `/skill:name`.

If you use an extension that switches skills between Manual and Auto, its choice wins over the frontmatter. A skill set to Manual does not load for matching files, and a skill set to Auto does.

For all fields, see [Frontmatter fields](reference/frontmatter.md).
