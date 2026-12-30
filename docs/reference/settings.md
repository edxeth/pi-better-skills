# Settings

pi-better-skills has one settings file, with one setting. The file is optional and applies to all your projects.

## `pi-better-skills.json`

The file is `~/.pi/agent/pi-better-skills.json`. To move Pi's folder `~/.pi/agent`, set [`PI_CODING_AGENT_DIR`](environment-variables.md).

```json
{
	"references": {
		"exclude": ["plan-feature"]
	}
}
```

| Setting | Values | Default | What it does |
| --- | --- | --- | --- |
| `references.exclude` | List of skill names | Empty | A skill in this list gets no list of the skills that it names. With `PI_BETTER_SKILLS_INJECT_REFERENCES` set, the skills that it names are not loaded either. See [Refer to other skills from a skill](../skill-references.md). |

Run `/reload` after you edit the file. Pi reads it only when a session starts.

## Messages about the file

Pi shows a message that names the file and the problem. Without a UI, for example with `pi -p`, the message goes to stderr.

| Problem | Message | Result |
| --- | --- | --- |
| Pi cannot read the file, or the file is not valid JSON | Error | No skill is excluded |
| `references` is not an object, or `exclude` is not a list of names | Error | No skill is excluded |
| A key that pi-better-skills does not know | Warning | The rest of the file applies |
| A name in `exclude` that matches no loaded skill | Warning | The other names apply |
