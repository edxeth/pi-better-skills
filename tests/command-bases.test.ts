import { afterAll, beforeAll, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandBaseLookup } from "../src/command-bases";

// Pins the cd-aware base resolution the command rewriter relies on: a
// `cd <dir>` segment changes the base for later segments only, and subshell,
// pipeline, background, heredoc, and quoted contexts keep the old base.

let root: string;
let dirA: string;
let dirB: string;
let dirNested: string;
let dirSpace: string;

function baseFor(command: string, token: string): string {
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

it("falls back to the enclosing base for unresolvable targets", () => {
	expect(baseFor("cd $HOME && cat x", "cat")).toBe(root);
	expect(baseFor("cd ~/skills && cat x", "cat")).toBe(root);
	expect(baseFor("cd - && cat x", "cat")).toBe(root);
	expect(baseFor("cd && cat x", "cat")).toBe(root);
	expect(baseFor("cd missing && cat x", "cat")).toBe(root);
	expect(baseFor(`cd ${join(root, "a", "nested")}.txt && cat x`, "cat")).toBe(root);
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
	expect(baseFor("echo p && cd a && cat i; cat x", "cat x")).toBe(root);
});

it("denies the exemption across mixed conditional chains", () => {
	expect(baseFor("true || cd a && cat x", "x")).toBe(root);
	expect(baseFor("false && cd a || cat x", "x")).toBe(root);
	// A cd whose own redirection may fail is not certain either.
	expect(baseFor(`cd ${dirA} > ${join(root, "missing", "out")} && : || cat x`, "x")).toBe(root);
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
	const chained = `cd a && cd ${root} <<'EOF'\nEOF\ncat x`;
	expect(baseFor(chained, "cat x")).toBe(root);
});

it("keeps scanning heredoc header lines and reads spaced delimiters", () => {
	const headerChain = `cd a && cat <<'EOF' && cd ${root}\nEOF\ncat x`;
	expect(baseFor(headerChain, "cat x")).toBe(root);
	const spaced = `cd a; cat << EOF\nEOF\ncd ${root}\ncat x`;
	expect(baseFor(spaced, "cat x")).toBe(root);
});

it("resolves compact separators at the token start", () => {
	expect(baseFor("cd a&&references/run.sh", "references/run.sh")).toBe(dirA);
	expect(baseFor("cd a;references/run.sh", "references/run.sh")).toBe(dirA);
	expect(baseFor("cd a\nreferences/run.sh", "references/run.sh")).toBe(dirA);
});

it("maps unproven positions to the session cwd, never to a remembered skill base", () => {
	expect(baseFor(`cd ${dirA}; true && cd ${root}; cat x`, "x")).toBe(root);
	expect(baseFor(`grep -q z f || cd ${dirA}; cd subdir; cat x`, "x")).toBe(root);
	// State-cap overflow must not manufacture certainty either.
	const overflow = `cd ${dirA}; grep -q z f || cd ${dirB}; grep -q z f || cd ${dirNested}; grep -q z f || cd '${dirSpace}'; grep -q z f || cd subdir; grep -q z f || cd ${root}; cat x`;
	expect(baseFor(overflow, "x")).toBe(root);
});

it("resolves relative cd targets per possible cwd", () => {
	// a/subdir and <root>/subdir both exist: after a fork with unknown
	// outcome, the follow-up cd cannot be proven to land in either one.
	expect(baseFor(`grep -q z f || cd a; cd subdir; cat x`, "x")).toBe(root);
	expect(baseFor("cd a && cd nested && cat x", "x")).toBe(dirNested);
});

it("fails the chain when a bare cd target is missing", () => {
	expect(baseFor(`cd ${join(root, "missing")} && cd ${dirA}; cat x`, "x")).toBe(root);
	expect(baseFor(`cd ${dirA}; cd ${join(root, "missing")} || cd ${root}; cat x`, "x")).toBe(root);
});

it("pins builtin constants only for complete, unredirected words", () => {
	expect(baseFor(`true > ${join(root, "missing", "out")} && cd ${dirA}; cat x`, "x")).toBe(root);
	expect(baseFor(`true"missing" && cd ${dirA}; cat x`, "x")).toBe(root);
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
	expect(baseFor(`cd ${dirA}; cat <<EOF $(:\n) && cd ${root}\nEOF\ncat x`, "x")).toBe(root);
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
