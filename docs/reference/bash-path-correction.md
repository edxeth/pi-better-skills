# Bash path correction

Skills often name their files by a relative path, such as `scripts/hello.sh`. When the agent uses such a path in a `bash` command and the file is in the skill but not in your project, pi-better-skills blocks the command and gives the agent the corrected one. Use this page to look up which commands it corrects, for example when you write a skill or when a command failed with "No such file or directory".

The extension corrects a path only when it understands the whole command. In all other cases the command runs as the agent wrote it. For the rules that `read` and `bash` share, see [Skill paths](../skill-paths.md).

## Example

The skill `greeter` is in `/home/me/.pi/agent/skills/greeter` and the agent works in `/home/me/my-project`. The agent runs:

```bash
scripts/hello.sh Ada | head -n 5
```

The command does not run. The agent gets this error:

```text
Blocked unresolved skill-relative resource path. Retry with the resolved command: /home/me/.pi/agent/skills/greeter/scripts/hello.sh Ada | head -n 5 ("scripts/hello.sh" does not exist in /home/me/my-project.)
```

The agent then runs the corrected command. When a command has several paths to correct, the message corrects all of them and names the first one as missing.

## Avoid the correction

Write `$PI_SKILL_DIR/scripts/hello.sh` in your skill. A command that contains [`$PI_SKILL_DIR` or `$PI_WORKSPACE`](environment-variables.md) is never corrected, and neither are the other paths in it.

If no skill is active, a command with `$PI_SKILL_DIR` is blocked, and the message tells the agent to read the `SKILL.md` first.

## Paths

A path is corrected when all of these are true:

- It contains a slash. Write `./guide.md` for a file next to `SKILL.md`, because `guide.md` is not corrected.
- It does not exist in the directory where the command uses it.
- It is a file in the active skill. If no skill is active, exactly one loaded skill must have the file. A path such as `../other-skill/references/guide.md` finds the file in the loaded skill with that name.
- It is in one of the [positions](#positions) below.

These are never corrected:

- Folders, such as `references/`.
- Paths with a part that starts with a dot, such as `.config/a.json`. A leading `./` is allowed.
- Paths with quotes or a backslash, such as `"references/guide.md"`, and everything inside a quoted `"$(...)"`.
- Patterns and variables, such as `references/*.md` and `references/$NAME.md`.
- Text in comments and heredocs.

## Positions

| Command | Corrected | Not corrected |
| --- | --- | --- |
| A skill script, such as `scripts/hello.sh` | The script | Its arguments |
| `bash`, `sh`, `zsh`, `python`, `python3`, `node`, `bun`, `bun run`, `source`, `.` | The script | The script's arguments |
| `cat`, `head`, `tail`, `bat`, `nl`, `wc`, `file`, `stat`, `ls`, `diff`, `cmp` | Every file | The value of an [output option](#options) |
| `grep`, `egrep`, `fgrep`, `rg`, `sed`, `jq` | Every file, and the file after `-f` | The pattern or program |
| `cp` | Every source | The destination |
| `test`, `[` | A file that the same command also reads or runs, as in `[ -f references/guide.md ] && cat references/guide.md` | A file that is only tested, and all operands of a comparison such as `=` or `-eq` |
| Any command on this page with `< file` | The file | The file in `<file`, without a space |

Output files, such as the one after `>`, are never corrected.

A path is also left alone when an earlier part of the command may have created it. That part is an output redirection, the destination of `cp`, or an argument of a skill script or of a [filter](#other-commands-that-can-be-in-the-line) other than `echo`, `printf`, `true`, `false`, and `:`. For example, `echo hi > references/guide.md; cat references/guide.md` runs unchanged.

A command given by its full path, such as `/usr/bin/cat`, counts as `cat`.

These can come before a command:

- `NAME=value`
- `sudo`, but not with `-i`, `-s`, `-D`, `--login`, `--shell`, or `--chdir`
- `env`, but not with `-C`, `-S`, `--chdir`, or `--split-string`
- `time`, `nice`, `nohup`, `command`, `exec`, and `timeout`

## Options

An option that is not in this table leaves the whole command unchanged. You can combine short options, as in `grep -rn`.

| Command | Options |
| --- | --- |
| `grep`, `egrep`, `fgrep` | `-i -v -n -l -L -c -o -q -s -r -R -h -H -w -x -E -F -G -P -a -e -f -m -A -B -C` and their long forms, and `-I` |
| `rg` | `-i -v -n -N -l -c -o -q -w -x -F -s -S -H -I -U -e -f -m -A -B -C -g -t -T` and their long forms, `-P -u --iglob --hidden --no-ignore --follow --heading --no-heading` |
| `sed` | `-n -E -r -s -u -z -e -f` and their long forms, `--posix --debug` |
| `jq` | `-r -j -c -n -e -s -S -C -M -a -R -f` and their long forms, `--tab --indent --arg --argjson` |
| `cp` | `-r -R -a -p -f -v -n` |
| `bash`, `sh`, `zsh` | `-e -u -l -x -n -o pipefail` |
| `python`, `python3` | `-u -B -O -E -s -S` |
| `node`, `bun`, `source`, `.` | None before the script |
| `cat`, `head`, `tail`, `bat`, `nl`, `wc`, `file`, `stat`, `ls`, `diff`, `cmp` | Any |

Put a space between `-f` or `--file` and its file. The path in `--file=references/patterns.txt` is not corrected.

For the commands in the last row, the word after `-o` or after one of these options counts as an output file and is not corrected: `--o`, `--out`, `--output`, `--outfile`, `--output-file`, `--log`, `--log-file`, `--save`, `--write`, `--dest`, `--destination`, `--target`. This also applies to `ls -o references/guide.md`, where `-o` has another meaning.

## Other commands that can be in the line

The extension reads pipelines, lists with `;`, `&&`, and `||`, subshells, `$(...)`, backticks, `{ ... }`, `if`, `while`, and `until`.

The line can also contain these filters and shell commands. Their own arguments are not corrected:

- `cd`, `pushd`, `popd`, `pwd`
- `echo`, `printf`, `true`, `false`, `:`, `sleep`, `date`
- `sort`, `uniq`, `cut`, `tr`, `rev`, `tac`, `column`, `fold`, `paste`
- `basename`, `dirname`, `realpath`
- `sha256sum`, `md5sum`, `base64`, `xxd`, `od`
- `env`, `export`, `set`, `unset`

## What leaves the whole command unchanged

One of these anywhere in the line is enough. No path in the line is corrected then.

| In the line | Example |
| --- | --- |
| A command that this page does not list, such as `mkdir`, `rm`, `git`, `find`, `awk`, `xargs`, `tee`, `exit`, `for`, `case`, or `[[` | `cat references/guide.md; mkdir -p out` |
| A script that is not corrected, such as one from your project, one with a full path, or a `package.json` script | `bun run build && cat references/guide.md` |
| An option outside the [options table](#options) | `sed -i s/a/b/ references/guide.md` |
| An output redirection to a name with `$`, a backtick, `~`, or a pattern | `cat references/guide.md > $OUT` |
| A `cp` destination with `$`, a backtick, `~`, or a pattern | `cp references/guide.md ~/notes` |
| `$` or a backtick in an argument of a script, `sed`, `sort`, `uniq`, or `xxd`, even in quotes | `sed -n '$p' references/guide.md` |

## Working directory

A relative path is checked in the directory that the command is in at that point, so `cd ~/.pi/agent/skills/greeter && scripts/hello.sh Ada` runs unchanged.

| In the command | Later paths are checked in |
| --- | --- |
| `cd` or `pushd` to a folder that exists, also with `~`, `$HOME`, or `${HOME}` | That folder |
| `cd` without an argument | Your home folder |
| `cd` in a subshell, in a pipeline, or before `&` | The folder before the `cd`, once that part ends |

After these, the directory is unknown and later paths are not corrected:

- `cd` to a folder that does not exist yet, or to a name with a variable, a pattern, or `$(...)`
- `cd -`, `popd`, and `pushd` without a folder
- `cd` with an option, a second argument, or a redirection, such as `cd docs 2>/dev/null`
- `cd` that may not have run, such as in `ls && cd docs; cat references/guide.md`
- `cd` to your home folder or a relative folder, after the command mentions `HOME` or `CDPATH` in another form than `$HOME` or `${HOME}`
- `cd docs` while the variable `CDPATH` is set. `cd ./docs` and `cd ../docs` still work.

**A `cd` that does not start its command is not followed.** This applies when `{`, `if`, `then`, `else`, `while`, `do`, `!`, `time`, `command`, or `NAME=value` comes before it on the same line. Later paths are then checked in the wrong folder. For example, `{ cd docs; cat references/guide.md; }` is blocked even when `docs/references/guide.md` exists, and the corrected command reads the skill's file instead. Write `cd docs && cat references/guide.md`, or put `cd` on its own line.
