import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandBaseLookup, isRewritableToken, plainWordSpans, withoutShellComments } from "../src/command-bases";

// Pins the cd-aware base resolution the command rewriter relies on: a
// `cd <dir>` segment changes the base for later segments only, and subshell,
// pipeline, background, heredoc, and quoted contexts keep the old base.

let root: string;
let dirA: string;
let dirB: string;
let dirNested: string;
let dirSpace: string;

function baseFor(command: string, token: string): string | undefined {
	const lookup = commandBaseLookup(command, root);
	// The temp fixture path can contain the selector itself: resolve to the
	// last occurrence, which is always the intended operand in these tests.
	const at = command.lastIndexOf(token);
	if (at === -1) throw new Error(`token missing from command: ${token}`);
	return lookup(at);
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "command-bases-"));
	for (const dir of ["a", "a/nested", "a/subdir", "b", "subdir", "with space"]) mkdirSync(join(root, dir), { recursive: true });
	dirA = join(root, "a");
	dirB = join(root, "b");
	dirNested = join(root, "a", "nested");
	dirSpace = join(root, "with space");
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

it("keeps the cwd without cd", () => {
	expect(baseFor("cat references/guide.md", "references/guide.md")).toBe(root);
	expect(baseFor("cat references/guide.md", "cat")).toBe(root);
});

it("applies the new base after cd, not to the cd argument", () => {
	const command = `cd ${dirA} && cat references/guide.md`;
	expect(baseFor(command, "references/guide.md")).toBe(dirA);
	expect(baseFor(command, "cd")).toBe(root);
	expect(baseFor(command, dirA)).toBe(root);
});

it("resolves quoted and relative cd targets", () => {
	expect(baseFor(`cd '${dirSpace}' && cat x`, "cat")).toBe(dirSpace);
	expect(baseFor("cd a && cat x", "cat")).toBe(dirA);
	expect(baseFor("cd a && cd nested && cat x", "cat")).toBe(dirNested);
	expect(baseFor("cd a/nested && cat x", "cat")).toBe(dirNested);
	expect(baseFor("cd a; cat x", "cat")).toBe(dirA);
	expect(baseFor("echo p && cd a && echo q && cat x", "x")).toBe(dirA);
});

it("answers unknown after unresolvable or missing targets", () => {
	expect(baseFor("cd $FOO && cat x", "cat")).toBeUndefined();
	expect(baseFor("cd ~nobody/skills && cat x", "cat")).toBeUndefined();
	expect(baseFor("cd - && cat x", "cat")).toBeUndefined();
	expect(baseFor("cd missing && cat x", "cat")).toBeUndefined();
	expect(baseFor(`cd ${join(root, "a", "nested")}.txt && cat x`, "cat")).toBeUndefined();
});

it("restores the base after pipeline and background subshells", () => {
	expect(baseFor("cd a | cat y; cat x", "x")).toBe(root);
	expect(baseFor("cd a & cat x", "x")).toBe(root);
	expect(baseFor("cat y | cd a; cat x", "x")).toBe(root);
	// An asynchronous list runs its whole preceding chain in a subshell.
	expect(baseFor("cd a && : & wait; cat x", "x")).toBe(root);
});

it("keeps a leading cd past a semicolon but reverts a conditionally joined cd", () => {
	expect(baseFor("cd a && cat i; cat x", "cat x")).toBe(dirA);
	expect(baseFor("true || cd a; cat x", "x")).toBe(root);
	expect(baseFor("false && cd a; cat x", "x")).toBe(root);
	// echo may fail before the cd: two possible cwds, so unknown.
	expect(baseFor("echo p && cd a && cat i; cat x", "cat x")).toBeUndefined();
});

it("denies the exemption across mixed conditional chains", () => {
	expect(baseFor("true || cd a && cat x", "x")).toBe(root);
	expect(baseFor("false && cd a || cat x", "x")).toBe(root);
	// A cd whose own redirection may fail is not certain either.
	expect(baseFor(`cd ${dirA} > ${join(root, "missing", "out")} && : || cat x`, "x")).toBeUndefined();
});

it("saves and restores the whole state across nested scopes", () => {
	expect(baseFor("false && cd a && (:); cat x", "x")).toBe(root);
	expect(baseFor("cd a && (:) & wait; cat x", "x")).toBe(root);
	// The nested list inherits the skill cwd as its own foreground.
	expect(baseFor("cd a && (: & wait; cat references/guide.md)", "references/guide.md")).toBe(dirA);
});

it("treats newlines and comments after a logical operator as continuations", () => {
	expect(baseFor("false &&\ncd a; cat x", "x")).toBe(root);
	expect(baseFor("cd a &&\n: & wait; cat x", "x")).toBe(root);
	expect(baseFor("false && # note\ncd a; cat x", "x")).toBe(root);
});

it("bounds cd to command substitution and subshells", () => {
	expect(baseFor("echo $(cd a && cat i) && cat o", "cat i")).toBe(dirA);
	expect(baseFor("echo $(cd a && cat i) && cat o", "cat o")).toBe(root);
	expect(baseFor("echo `cd a && cat i` && cat o", "cat i")).toBe(dirA);
	expect(baseFor("echo `cd a && cat i` && cat o", "cat o")).toBe(root);
	expect(baseFor("(cd a && cat i); cat o", "cat i")).toBe(dirA);
	expect(baseFor("(cd a && cat i); cat o", "cat o")).toBe(root);
});

it("skips heredoc bodies and comments", () => {
	const heredoc = "cat <<'EOF'\ncd a\nEOF\ncat x";
	expect(baseFor(heredoc, "cd a")).toBe(root);
	expect(baseFor(heredoc, "cat x")).toBe(root);
	const heredocThenCd = "cat <<'EOF'\ncd a\nEOF\ncd b && cat x";
	expect(baseFor(heredocThenCd, "x")).toBe(join(root, "b"));
	expect(baseFor("cd a # cd b && cat x", "x")).toBe(dirA);
});

it("treats a here-string as a word and a heredoc newline as a boundary", () => {
	expect(baseFor("cat <<< hello\ncd b\ncat x", "x")).toBe(join(root, "b"));
	// The redirected cd may fail: dirA or root, so unknown (not dirA).
	const chained = `cd a && cd ${root} <<'EOF'\nEOF\ncat x`;
	expect(baseFor(chained, "cat x")).toBeUndefined();
});

it("keeps scanning heredoc header lines and reads spaced delimiters", () => {
	// cat may fail before the header line's cd: unknown, not dirA.
	const headerChain = `cd a && cat <<'EOF' && cd ${root}\nEOF\ncat x`;
	expect(baseFor(headerChain, "cat x")).toBeUndefined();
	const spaced = `cd a; cat << EOF\nEOF\ncd ${root}\ncat x`;
	expect(baseFor(spaced, "cat x")).toBe(root);
});

it("resolves compact separators at the token start", () => {
	expect(baseFor("cd a&&references/run.sh", "references/run.sh")).toBe(dirA);
	expect(baseFor("cd a;references/run.sh", "references/run.sh")).toBe(dirA);
	expect(baseFor("cd a\nreferences/run.sh", "references/run.sh")).toBe(dirA);
});

it("maps unproven positions to unknown, never to a remembered skill base", () => {
	expect(baseFor(`cd ${dirA}; true && cd ${root}; cat x`, "x")).toBe(root);
	expect(baseFor(`grep -q z f || cd ${dirA}; cd subdir; cat x`, "x")).toBeUndefined();
	// State-cap overflow must not manufacture certainty either.
	const overflow = `cd ${dirA}; grep -q z f || cd ${dirB}; grep -q z f || cd ${dirNested}; grep -q z f || cd '${dirSpace}'; grep -q z f || cd subdir; grep -q z f || cd ${root}; cat x`;
	expect(baseFor(overflow, "x")).toBeUndefined();
});

it("resolves relative cd targets per possible cwd", () => {
	// a/subdir and <root>/subdir both exist: after a fork with unknown
	// outcome, the follow-up cd cannot be proven to land in either one.
	expect(baseFor(`grep -q z f || cd a; cd subdir; cat x`, "x")).toBeUndefined();
	expect(baseFor("cd a && cd nested && cat x", "x")).toBe(dirNested);
});

it("treats a missing cd target as one the command may create", () => {
	// The missing directory can exist by the time the cd runs: either cwd is possible.
	expect(baseFor(`cd ${join(root, "missing")} && cd ${dirA}; cat x`, "x")).toBeUndefined();
	expect(baseFor(`cd ${dirA}; cd ${join(root, "missing")} || cd ${root}; cat x`, "x")).toBeUndefined();
	// Its || branch runs only where the cd failed, in the old cwd.
	expect(baseFor(`cd ${dirA}; cd ${join(root, "missing")} || cat x`, "x")).toBe(dirA);
});

it("pins builtin constants only for complete, unredirected words", () => {
	// Unpinned outcomes leave both cwds possible: unknown, not dirA.
	expect(baseFor(`true > ${join(root, "missing", "out")} && cd ${dirA}; cat x`, "x")).toBeUndefined();
	expect(baseFor(`true"missing" && cd ${dirA}; cat x`, "x")).toBeUndefined();
	expect(baseFor("false || cd b && cat x", "x")).toBe(dirB);
});

it("treats |& as one pipeline operator", () => {
	expect(baseFor(`true |& cd ${dirA}; cat x`, "x")).toBe(root);
});

it("lexes the executing operand of a logical or", () => {
	expect(baseFor(`cd ${dirA}; false || cd ${root}; cat x`, "x")).toBe(root);
});

it("clears dead-branch effects and restores command position across scopes", () => {
	expect(baseFor(`cd ${root} || $(printf '') cd ${dirA}; :; cat x`, "x")).toBe(root);
	expect(baseFor(`echo $(true) cd ${dirA}; cat x`, "x")).toBe(root);
	expect(baseFor(`echo $(cd ${dirA} && :)'notice' > references/out.md`, "references/out.md")).toBe(root);
});

it("keeps heredocs inside their scope and reads operator-bounded delimiters", () => {
	expect(baseFor(`cd ${dirA}; cat <<EOF $(:\n); cd ${root}\nEOF\ncat x`, "x")).toBe(root);
	expect(baseFor(`cd ${dirA}; cat <<EOF $(" ")\nEOF\ncat x`, "x")).toBe(dirA);
	expect(baseFor(`cd ${dirA}; cat <<EOF; cd ${root}\nEOF\ncat x`, "x")).toBe(root);
});

it("reads quoted and escaped heredoc delimiters as words", () => {
	expect(baseFor(`cd ${dirA}; cat <<'EOF;'\nEOF;\ncd ${root}\ncat x`, "x")).toBe(root);
	expect(baseFor(`cd ${dirA}; cat <<\\EOF\nEOF\ncd ${root}\ncat x`, "x")).toBe(root);
});

it("starts heredoc bodies at the next physical newline", () => {
	// The cd line is stdin data: the chain's cwd stays where it was.
	expect(baseFor(`true <<'EOF' &&\ncd ${dirA}\nEOF\n:\ncat x`, "x")).toBe(root);
	expect(baseFor(`cd ${dirA} && cat <<'EOF' &&\ncd ${root}\nEOF\n:\ncat x`, "x")).toBe(dirA);
	// A heredoc opened inside a closing scope still owns the next newline.
	expect(baseFor(`(cat <<'EOF')\ncd ${dirA}\nEOF\ncat x`, "x")).toBe(root);
});

it("publishes the execution view for a quoted first command word", () => {
	expect(baseFor(`cd ${dirA} && "references/run.sh"`, "references/run.sh")).toBe(dirA);
});

it("stays correct across many subshells", () => {
	const command = "(:);".repeat(200) + "cd a && cat x";
	expect(baseFor(command, "x")).toBe(dirA);
});

it("ignores cd inside words and quoted strings", () => {
	expect(baseFor("cdbuild a && cat x", "cat")).toBe(root);
	expect(baseFor('echo "cd a && cat x"', "x")).toBe(root);
	expect(baseFor("echo 'cd a' && cat x", "cat")).toBe(root);
});

// Item: cd targets in the home directory resolve like absolute paths (os.homedir()).
it("resolves home-directory cd targets", () => {
	const previousHome = process.env.HOME;
	process.env.HOME = root;
	try {
		for (const target of ["~/a", "$HOME/a", "${HOME}/a", '"$HOME/a"', '"$HOME"/a', '"${HOME}/a"']) {
			expect(baseFor(`cd ${target} && cat x`, "cat x")).toBe(dirA);
		}
		expect(baseFor("cd ~ && cat x", "cat x")).toBe(root);
		expect(baseFor("cd && cd a && cat x", "cat x")).toBe(dirA);
		// Single quotes keep $HOME literal; ~user is not resolved.
		expect(baseFor("cd '$HOME/a' && cat x", "cat x")).toBeUndefined();
		expect(baseFor("cd ~nobody/a && cat x", "cat x")).toBeUndefined();
		expect(baseFor("cd $HOMEDIR/a && cat x", "cat x")).toBeUndefined();
	} finally {
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
	}
});

// Review F5: the shell resolves cd with its own HOME and CDPATH; when the command changes them, or the
// environment sets CDPATH for a bare relative target, the guard cannot know the directory.
it("answers unknown for a cd after the command assigns HOME or CDPATH, or under an inherited CDPATH", () => {
	const previous = process.env.CDPATH;
	delete process.env.CDPATH;
	try {
		for (const prefix of [
			"HOME=/elsewhere; ",
			"export HOME=/elsewhere; ",
			"export HOME; ",
			"env HOME=/x true; ",
			"CDPATH=/elsewhere; ",
			"export CDPATH=/elsewhere && ",
			"unset CDPATH; ",
		]) {
			expect([prefix, baseFor(`${prefix}cd a && cat x`, "cat x")]).toEqual([prefix, undefined]);
		}
		expect(baseFor("HOME=/elsewhere; cd ~ && cat x", "cat x")).toBeUndefined();
		// Closure F5: any word HOME or CDPATH (read, declare, local) other than the expansion counts.
		for (const prefix of ["read HOME <<< /elsewhere; ", "read -r CDPATH < f; ", "declare -x HOME=/x; ", "printf -v HOME /x; "]) {
			expect([prefix, baseFor(`${prefix}cd ~ && cat x`, "cat x")]).toEqual([prefix, undefined]);
			expect([prefix, baseFor(`${prefix}cd a && cat x`, "cat x")]).toEqual([prefix, undefined]);
			// An absolute target does not depend on HOME or CDPATH.
			expect([prefix, baseFor(`${prefix}cd ${dirA} && cat x`, "cat x")]).toEqual([prefix, dirA]);
		}
		expect(baseFor("echo ${HOME}; cd a && cat x", "cat x")).toBe(dirA);
		// Controls: no assignment, an assignment after the cd, another variable.
		expect(baseFor("cd a && cat x", "cat x")).toBe(dirA);
		expect(baseFor("cd a && HOME=/x; cat x", "cat x")).toBe(dirA);
		expect(baseFor("MYHOME=/x; cd a && cat x", "cat x")).toBe(dirA);
		expect(baseFor("echo $HOME; cd a && cat x", "cat x")).toBe(dirA);

		process.env.CDPATH = dirB;
		expect(baseFor("cd a && cat x", "cat x")).toBeUndefined();
		expect(baseFor("cd ./a && cat x", "cat x")).toBe(dirA);
		expect(baseFor("cd a/../a && cat x", "cat x")).toBeUndefined();
		expect(baseFor(`cd ${dirA} && cat x`, "cat x")).toBe(dirA);
		expect(baseFor("cd b/../a && cd ../b && cat x", "cat x")).toBeUndefined();
		expect(baseFor(`cd ${dirA} && cd ../b && cat x`, "cat x")).toBe(dirB);
	} finally {
		if (previous === undefined) delete process.env.CDPATH;
		else process.env.CDPATH = previous;
	}
});

// Item: 2>&1, >&2, <&3, &>file, &>>file and >|file are redirections, not background or pipe operators.
it("reads & and | inside redirections as part of the redirection", () => {
	for (const redirection of ["2>&1", ">&2", "<&0", "&>out", "&>> out", ">|out", "2>&1 | head"]) {
		expect(baseFor(`cd a && cat i ${redirection}; cat x`, "cat x")).toBe(dirA);
	}
	// A real background operator still restores the foreground directory.
	expect(baseFor("cd a && cat i & cat x", "cat x")).toBe(root);
});

// Item: a cd, pushd or popd whose target is not proven makes later positions unknown.
it("answers unknown after a cd whose target cannot be proven", () => {
	expect(baseFor('cd "$DIR" && cat x', "cat x")).toBeUndefined();
	expect(baseFor("cd missing && cat x", "cat x")).toBeUndefined();
	expect(baseFor("git clone u missing; cd missing && cat x", "cat x")).toBeUndefined();
	expect(baseFor("cd missing; cat x", "cat x")).toBeUndefined();
	expect(baseFor("cd - && cat x", "cat x")).toBeUndefined();
	expect(baseFor("pushd a && cat x", "cat x")).toBe(dirA);
	expect(baseFor("pushd && cat x", "cat x")).toBeUndefined();
	expect(baseFor("popd && cat x", "cat x")).toBeUndefined();
	expect(baseFor("cd $(echo a) && cat x", "cat x")).toBeUndefined();
	// A substitution in the cd target keeps the scopes balanced.
	expect(baseFor("(cd $(echo a) && cat i); cat x", "cat x")).toBe(root);
	// Positions before any cd, a failing cd's || branch, and proven cds stay known.
	expect(baseFor("cat y; cd missing && cat x", "cat y")).toBe(root);
	expect(baseFor("cd missing || cat x", "cat x")).toBe(root);
	expect(baseFor('cd "$DIR" && cd /tmp && cat x', "cat x")).toBe("/tmp");
	// Ambiguous joins are unknown, not the session cwd.
	expect(baseFor("echo p && cd a && cat i; cat x", "cat x")).toBeUndefined();
});

describe("plainWordSpans", () => {
	/** The span text joined with `|`: a readable rendering of the scan. */
	function plain(command: string): string {
		return plainWordSpans(command)
			.map((span) => command.slice(span.start, span.end))
			.join("|");
	}

	/** The text of eligible words only: what the rewriter may touch. */
	function eligibleWords(command: string): string[] {
		return plainWordSpans(command)
			.filter((span) => span.eligible)
			.map((span) => command.slice(span.start, span.end));
	}

	it("collects plain words and drops operators", () => {
		expect(plain("cat a/b c")).toBe("cat|a/b|c");
		expect(plain("cd a&&b/c;d")).toBe("cd|a|b/c|d");
		expect(plain("cat > out/a")).toBe("cat|out/a");
	});

	it("marks every word, quoting pieces make the whole word ineligible", () => {
		expect(eligibleWords("cat a/b c")).toEqual(["cat", "a/b", "c"]);
		expect(eligibleWords("echo 'x y' z/w")).toEqual(["echo", "z/w"]);
		expect(eligibleWords('echo "a\\"b c" d/e')).toEqual(["echo", "d/e"]);
		expect(eligibleWords("echo a \\ b/c")).toEqual(["echo", "a"]);
		expect(eligibleWords("echo 'pre'mid\"v\"tail/w")).toEqual(["echo"]);
		expect(eligibleWords('echo "x"tail/w')).toEqual(["echo"]);
		expect(eligibleWords("printf '%s' $'it\\'s x/y'")).toEqual(["printf"]);
		expect(eligibleWords('printf "%s" $"x/y"')).toEqual(["printf"]);
	});

	it("keeps comments and heredoc bodies out of words", () => {
		expect(eligibleWords("echo a # x/y\nb/c")).toEqual(["echo", "a", "b/c"]);
		expect(eligibleWords("cat <<EOF\nx/y\nEOF\nz/w")).toEqual(["cat", "z/w"]);
		expect(eligibleWords("cat <<'E;F'\nx/y\nE;F\nz/w")).toEqual(["cat", "z/w"]);
		expect(eligibleWords("cat <<-EOF\n\tx/y\nEOF\nz/w")).toEqual(["cat", "z/w"]);
	});

	it("keeps assignment text in one word and here-strings as words", () => {
		expect(plain("X=a/b")).toBe("X=a/b");
		expect(eligibleWords("X=a/b")).toEqual(["X=a/b"]);
		expect(plain("cat <<< a/b")).toBe("cat|a/b");
		expect(eligibleWords("cat <<< a/b")).toEqual(["cat", "a/b"]);
	});

	it("descends into executing regions and inherits enclosing marks", () => {
		expect(plain("echo $(cat a/b)")).toBe("echo|cat|a/b|$(cat a/b)");
		expect(eligibleWords("echo $(cat a/b)")).toEqual(["echo", "cat", "a/b"]);
		// A quoted suffix discovered after the region suppresses the inner words.
		expect(eligibleWords("echo $(cat a/b)''")).toEqual(["echo"]);
		expect(eligibleWords("echo `cat a/b`''")).toEqual(["echo"]);
		// A substitution before an unquoted tail keeps the tail uncorrectable
		// (a word fragment) without suppressing the substitution's own words.
		expect(eligibleWords("echo $(cat a/b)tail/c")).toEqual(["echo", "cat", "a/b"]);
		expect(eligibleWords("echo `cat a/b`")).toEqual(["echo", "cat", "a/b"]);
		expect(eligibleWords("(cat a/b); c/d")).toEqual(["cat", "a/b", "c/d"]);
		expect(eligibleWords('echo "$(cat a/b)"')).toEqual(["echo"]);
		expect(eligibleWords("printf '%s' ''$(printf '%s' x/y)")).toEqual(["printf"]);
		expect(eligibleWords('printf "%s" "$(printf \'%s\' \'"\')"; c/d')).toEqual(["printf", "c/d"]);
	});

	it("treats a backslash-newline as zero width and preserves boundaries", () => {
		expect(eligibleWords("cat \\\nreferences/x")).toEqual(["cat", "references/x"]);
		// The escaped character keeps the word one marked unit.
		expect(plain("echo a\\x/b")).toBe("echo|a\\x/b");
		expect(eligibleWords("echo a\\x/b")).toEqual(["echo"]);
	});

	it("recognizes a comment only at a word boundary", () => {
		expect(plain("printf '%s' x\\ # data; c/d")).toBe("printf|'%s'|x\\ #|data|c/d");
		expect(eligibleWords("printf '%s' x\\ # data; c/d")).toEqual(["printf", "data", "c/d"]);
	});

	it("keeps a heredoc opened in a closing scope owned by the enclosing newline", () => {
		expect(plain("(cat <<EOF)\nx/y\nEOF\nz/w")).toBe("cat|z/w");
	});
});

describe("isRewritableToken", () => {
	function allowed(command: string, token: string): boolean {
		const spans = plainWordSpans(command);
		const start = command.lastIndexOf(token);
		return isRewritableToken(command, spans, start, start + token.length);
	}

	it("accepts tokens that exactly cover one eligible word", () => {
		expect(allowed("cat a/b", "a/b")).toBe(true);
		expect(allowed("a/b", "a/b")).toBe(true);
		expect(allowed("echo x;a/b", "a/b")).toBe(true);
		expect(allowed("echo $(cat a/b)", "a/b")).toBe(true);
		expect(allowed("cat a/b", "a/b")).toBe(true);
	});

	// Item: only read or execute positions; redirections with & keep the command together.
	it("requires a read or execute position", () => {
		expect(allowed("cat x 2>&1 a/b", "a/b")).toBe(true);
		expect(allowed("cat x >&2 a/b", "a/b")).toBe(true);
		expect(allowed("cat x &>out a/b", "a/b")).toBe(true);
		expect(allowed("cat x >|out a/b", "a/b")).toBe(true);
		expect(allowed("cat < a/b", "a/b")).toBe(true);
		expect(allowed("echo x > a/b", "a/b")).toBe(false);
		expect(allowed("echo x &>a/b", "a/b")).toBe(false);
		expect(allowed("cat <<< a/b", "a/b")).toBe(false);
		expect(allowed("rm a/b", "a/b")).toBe(false);
		expect(allowed("sed -i s/x/y/ a/b", "a/b")).toBe(false);
		expect(allowed("cp a/b c/d", "c/d")).toBe(false);
		expect(allowed("cp a/b c/d", "a/b")).toBe(true);
		expect(allowed("env -C dir a/b", "a/b")).toBe(false);
		expect(allowed("while true; do a/b; done", "a/b")).toBe(true);
		// `read` is not a known command: the whole line is not understood.
		expect(allowed("while read l; do a/b; done", "a/b")).toBe(false);
	});

	// Review F4: the first positional argument of a pattern reader is its pattern or program, not a file,
	// unless an option gave the pattern; option values that are not files stay data.
	it("treats a pattern reader's pattern or program operand as data", () => {
		for (const program of ["grep", "egrep", "fgrep", "rg", "sed", "jq"]) {
			expect(allowed(`${program} a/b notes.txt`, "a/b")).toBe(false);
			expect(allowed(`${program} pat a/b`, "a/b")).toBe(true);
		}
		expect(allowed("grep -n TODO a/b", "a/b")).toBe(true);
		expect(allowed("sed -n 1,5p a/b", "a/b")).toBe(true);
		expect(allowed("grep -A 3 a/b notes.txt", "a/b")).toBe(false);
		expect(allowed("grep -C3 a/b notes.txt", "a/b")).toBe(false);
		expect(allowed("grep -- a/b notes.txt", "a/b")).toBe(false);
		// The pattern came from an option: every positional is a file.
		expect(allowed("rg -e TODO a/b", "a/b")).toBe(true);
		expect(allowed("grep -e a/b notes.txt", "a/b")).toBe(false);
		expect(allowed("grep --regexp=a/b notes.txt", "a/b")).toBe(false);
		expect(allowed("grep --regexp a/b notes.txt", "a/b")).toBe(false);
		expect(allowed("sed -e s/x/y/ a/b", "a/b")).toBe(true);
		expect(allowed("sed -ne s/x/y/p a/b", "a/b")).toBe(true);
		expect(allowed("sed --expression=s/x/y/ a/b", "a/b")).toBe(true);
		// A pattern or program file given by an option is a file.
		expect(allowed("grep -f a/b notes.txt", "a/b")).toBe(true);
		expect(allowed("grep --file=a/b notes.txt", "a/b")).toBe(true);
		expect(allowed("grep -f pats c/d", "c/d")).toBe(true);
		expect(allowed("sed -f a/b notes.txt", "a/b")).toBe(true);
		expect(allowed("jq -f a/b data.json", "a/b")).toBe(true);
		expect(allowed("jq --from-file a/b data.json", "a/b")).toBe(true);
		expect(allowed("jq -r .a a/b", "a/b")).toBe(true);
		expect(allowed("jq --arg name a/b .a data.json", "a/b")).toBe(false);
	});

	// Extra A: an interpreter's script operand is an execute position; the script's arguments are data,
	// and a program given by an option (or an in-place edit) leaves the whole command alone.
	it("treats only an interpreter's script operand as a position", () => {
		expect(allowed("python3 a/b.py c/d.md", "a/b.py")).toBe(true);
		expect(allowed("python3 a/b.py c/d.md", "c/d.md")).toBe(false);
		expect(allowed("python3 -u a/b.py", "a/b.py")).toBe(true);
		expect(allowed("bash -x a/b.sh c/d", "a/b.sh")).toBe(true);
		expect(allowed("bun run a/b.ts c/d", "a/b.ts")).toBe(true);
		expect(allowed("bun run a/b.ts c/d", "c/d")).toBe(false);
		for (const command of [
			"python3 -m black a/b",
			"python3 -c pass a/b",
			"bash -c a/b",
			"sh -c x a/b",
			"node -e x a/b",
			"node --eval=x a/b",
			"node -p x a/b",
			"bun -e x a/b",
			"deno eval x a/b",
			"ruby -pi -e s a/b",
			"ruby -e x a/b",
			"perl -ne print a/b",
			"perl -pi -e s/a/b/ a/b",
			"perl -i.bak -pe s a/b",
			"php -r x a/b",
			"awk -i inplace '{print}' a/b",
			"awk -iinplace '{print}' a/b",
		]) {
			expect([command, allowed(command, "a/b")]).toEqual([command, false]);
		}
	});

	// Closure F9/F4: each rewritable tool has one table of known options; an option outside it, or any
	// in-place form, leaves every token of that simple command as written. Removed tools rewrite nothing.
	it("rewrites nothing in a simple command with an option its tool does not know", () => {
		for (const command of [
			"awk --include=inplace '{print}' a/b",
			"awk -i inplace '{print}' a/b",
			"sed -i s/x/y/ a/b",
			"sed -ni p a/b",
			"sed --in-place=.bak s/x/y/ a/b",
			"grep --exclude '*.bak' a/b notes.txt",
			"grep --exclude '*.bak' pat a/b",
			"grep --color=always -n TODO a/b",
			"rg --unknown-flag TODO a/b",
			"jq --args .a a/b",
			"cp --remove-destination a/b x",
			"cp -t dir a/b",
			"python3 -m black a/b",
			"python3 -X dev a/b",
			"node --require x a/b",
			"bash -c x a/b",
			"bash --norc a/b",
			"bun --cwd x a/b",
			"less a/b",
			"more a/b",
			"yq . a/b",
			"install a/b x",
			"rsync a/b x",
			"deno run a/b",
			"php -f a/b",
		]) {
			expect([command, allowed(command, "a/b")]).toEqual([command, false]);
		}
		for (const command of [
			"grep -rn TODO a/b",
			"grep -A 2 -i TODO a/b",
			"rg -e TODO a/b",
			"sed -n -e 1p a/b",
			"jq -r .a a/b",
			"head -n 5 a/b",
			"cat --unknown a/b",
			"cp -rf a/b x",
			"bash -eux a/b",
			"bash -o pipefail a/b",
			"python3 -uB a/b",
			"node a/b",
			"bun a/b",
			"bun run a/b",
		]) {
			expect([command, allowed(command, "a/b")]).toEqual([command, true]);
		}
	});

	// Extra B: the value of an option that names an output is never rewritten; reader option values that are files still are.
	it("never treats an output option's value as a position", () => {
		for (const command of ["diff --output=a/b x", "diff --output a/b x", "cat -o a/b x", "cat --log-file=a/b x", "cp --target=a/b x y", "cat --out a/b"]) {
			expect([command, allowed(command, "a/b")]).toEqual([command, false]);
		}
		expect(allowed("diff --output=out.txt a/b x", "a/b")).toBe(true);
		expect(allowed("grep --file=a/b x", "a/b")).toBe(true);
	});

	// Extra C: a path the command itself creates earlier (an output redirection, an argument of another
	// program, a copy's destination) is not rewritten where the command later reads it.
	it("does not treat a path the command created earlier as a position", () => {
		expect(allowed("echo hi > a/b; cat a/b", "a/b")).toBe(false);
		expect(allowed("touch a/b; cat a/b", "a/b")).toBe(false);
		expect(allowed("touch ./a/b && cat a/b", "a/b")).toBe(false);
		expect(allowed("cp x a/b && bash ./a/b", "./a/b")).toBe(false);
		expect(allowed("mkdir -p a && printf x > a/b && sh a/b", "a/b")).toBe(false);
		// A read before the write is still a position, and so is a path another word only mentions as data of a reader.
		expect(allowed("cat a/b; echo x > a/b", "a/b")).toBe(false);
		const command = "cat a/b; echo x > a/b";
		expect(isRewritableToken(command, plainWordSpans(command), 4, 7)).toBe(true);
		expect(allowed("grep a/b notes; cat a/b", "a/b")).toBe(true);
		// echo and printf only print their arguments: they create nothing.
		expect(allowed("echo a/b; cat a/b", "a/b")).toBe(true);
		expect(allowed("printf '%s' a/b; cat a/b", "a/b")).toBe(true);
	});

	it("rejects quoted, partly quoted, escaped, and fragment tokens", () => {
		expect(allowed('echo "a/b"', "a/b")).toBe(false);
		expect(allowed("echo 'p'a/b", "a/b")).toBe(false);
		expect(allowed('echo "p"a/b', "a/b")).toBe(false);
		expect(allowed('echo "p"\\ a/b', "a/b")).toBe(false);
		expect(allowed("echo xa/b", "a/b")).toBe(false);
		expect(allowed("cat <<EOF\na/b\nEOF", "a/b")).toBe(false);
		expect(allowed("echo ok # a/b", "a/b")).toBe(false);
		expect(allowed("echo a\\ b/c", "b/c")).toBe(false);
		expect(allowed("cat \\\na/b", "a/b")).toBe(true);
		// The plain prefix of a partly quoted word is a fragment, not a word.
		expect(allowed("echo references/'x/y'", "references/")).toBe(false);
	});

	// Whole-line rule (release gate G1): no token is a position unless every simple command of the
	// line is known not to write its file operands and every output redirection target is plain.
	it("rewrites nothing in a command line it does not understand as a whole", () => {
		for (const command of [
			"ls a/b | xargs rm",
			"rm $(ls a/b)",
			"chmod 000 `ls a/b`",
			"echo x > $(ls a/b)",
			"cat a/b > $OUT",
			"cat a/b > *.txt",
			"cat a/b; F=x; echo y >> ${F}",
			"cat <(ls a/b) | xargs rm",
			"(cat a/b; rm x)",
			"if true; then cat a/b; else rm x; fi",
			'echo "$(rm x)"; cat a/b',
			"awk '{print > FILENAME}' a/b",
			"awk -f prog a/b",
			"for f in a/b; do cat $f; done",
			"[[ -f a/b ]] && cat a/b",
			"cat a/b; touch x",
			"env -C dir cat a/b",
			"sudo -i cat a/b",
			"cp x $(ls a/b)",
			"sort -o $F x; cat a/b",
			"uniq x `ls a/b`",
			'sed -n "w $F" a/b',
			"diff --output=$(ls c/d) a/b x",
			"bash a/b --wipe $(ls c/d)",
			"./run.sh $(cat a/b)",
			"$(cat a/b)",
			"cp x ./r.sh && ./r.sh; cat a/b",
			"bash -c x; cat a/b",
		]) {
			expect([command, allowed(command, "a/b")]).toEqual([command, false]);
		}
	});

	it("keeps rewriting lines made of known commands", () => {
		for (const command of [
			"printf '%s' $(cat a/b)",
			"cat a/b 2>&1 | head -3",
			"cat a/b > out.txt 2>/dev/null",
			"cat a/b | sort | uniq | cut -c1-80 | head",
			"cd /tmp && cat a/b",
			"if true; then cat a/b; fi",
			"while true; do cat a/b; done",
			"{ cat a/b; }",
			"command -v jq && cat a/b",
			"X=1 env Y=2 timeout 5 cat a/b",
			"bash -euo pipefail a/b",
			"bash -n a/b",
			"source a/b --wipe c/d",
			". a/b x",
			"echo $(date); cat a/b",
		]) {
			expect([command, allowed(command, "a/b")]).toEqual([command, true]);
		}
		// source and . run only their script operand: later arguments are data.
		expect(allowed("source a/b --wipe c/d", "c/d")).toBe(false);
	});

	it("marks script words that must themselves be rewritten", () => {
		const scripts = (command: string) =>
			plainWordSpans(command)
				.filter((span) => span.script)
				.map((span) => command.slice(span.start, span.end));
		expect(scripts("a/b x | head")).toEqual(["a/b"]);
		expect(scripts("python3 tool.py; bash c/d.sh")).toEqual(["tool.py", "c/d.sh"]);
		expect(scripts("source a/b c/d")).toEqual(["a/b"]);
		expect(scripts("cat a/b; /usr/bin/cat c/d")).toEqual([]);
	});

	// A test operand agrees with a read or run of the same path; a test alone asks about the workspace.
	it("treats a test operand as a position only with a use of the same path", () => {
		expect(allowed("if [ -f a/b ]; then a/b; fi", "a/b")).toBe(true);
		const command = "if [ -f a/b ]; then a/b; fi";
		expect(isRewritableToken(command, plainWordSpans(command), 8, 11)).toBe(true);
		expect(allowed("[ -f a/b ] && echo yes", "a/b")).toBe(false);
		expect(allowed("test -r a/b && cat a/b", "a/b")).toBe(true);
		expect(isRewritableToken("test -r a/b && cat a/b", plainWordSpans("test -r a/b && cat a/b"), 8, 11)).toBe(true);
		expect(allowed("[ a/b = c ] && cat a/b", "a/b")).toBe(true);
		expect(isRewritableToken("[ a/b = c ] && cat a/b", plainWordSpans("[ a/b = c ] && cat a/b"), 2, 5)).toBe(false);
	});
});

// Defect: a command word naming a built-in object property (`constructor`, `toString`, ...)
// matched the wrapper and program tables and crashed the scan. It is an unknown program.
describe("prototype property names as command words", () => {
	const names = ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__", "isPrototypeOf"];
	const templates = [
		(name: string) => `${name} -x a/b`,
		(name: string) => `${name} a/b`,
		(name: string) => `cat a/b; ${name} c/d`,
		(name: string) => `sudo ${name} a/b`,
		(name: string) => `env ${name} a/b`,
		(name: string) => `timeout 5 ${name} a/b # note`,
		(name: string) => `${name} x; cd a && cat a/b`,
	];

	it("treats each such word like an unknown program of the same length in every exported function", () => {
		for (const name of names) {
			const unknown = "q".repeat(name.length);
			for (const template of templates) {
				const command = template(name);
				const control = template(unknown);
				const spans = plainWordSpans(command);
				expect([command, spans]).toEqual([command, plainWordSpans(control)]);
				expect(withoutShellComments(command)).toBe(withoutShellComments(control).replace(unknown, name));
				const lookup = commandBaseLookup(command, root);
				const controlLookup = commandBaseLookup(control, root);
				for (let offset = 0; offset <= command.length; offset++) expect([command, offset, lookup(offset)]).toEqual([command, offset, controlLookup(offset)]);
				const at = command.lastIndexOf("a/b");
				expect([command, isRewritableToken(command, spans, at, at + 3)]).toEqual([command, false]);
			}
		}
	});
});
