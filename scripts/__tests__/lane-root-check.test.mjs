import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";

/*
FNXC:LaneRootOwnership 2026-12-03-22:59 (RUFU-426):
Self-proving fixture for scripts/lane-root-check.sh. The instrument exists because git resolves a
path operand by walking UP, so a lane folder with no git directory of its own silently answers with
the enclosing checkout: measured 2026-09-27T02:14:44Z on the saneca board, a toplevel query against
`.fusion/worktrees/sane-494` returned the operator's primary checkout and a status query on the same
path returned that checkout's dirt, which was published as findings against an innocent card and then
retracted. The Fusion-side consequence of the identical mechanism is RUFU-390: 42 cards failed
workspace acquisition because git answered the root repository for a member directory.
Everything here is built in a throwaway directory; every scenario ends in a printed
`<id>_rows_matched=N` counter and a zero-row match FAILS rather than skips; and the planted-mismatch
self-test proves the harness can go red, because a green that asserts nothing is the exact failure
mode this card was written to close.
Hermetic by construction: the fixture root is first proven to sit inside no repository, GIT_CONFIG_NOSYSTEM
plus GIT_CONFIG_GLOBAL and HOME point inside the fixture, and the one commit the linked-worktree shape
legitimately needs carries `-c commit.gpgsign=false`. KEEP=1 preserves the fixture directory.

FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332):
This fixture and the instrument it proves both used to report something they never measured: every
git failure was published as NO-REPO - an absence the tool never proved - and the doc-inventory leg
diffed against the index, so once the documents were committed it examined zero added lines and
counted that emptiness as a satisfied row. The shim scenarios below differ ONLY in what git said
while both shims exit 128, so a classifier keyed on the return code cannot pass them; the refusal
shapes (missing git binary, refused store read, unenterable operand) each carry their own scenario
and counter, and the planted-mismatch self-test grew a fourth plant on a forced-UNKNOWN run.
*/

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const instrumentPath = join(repoRoot, "scripts", "lane-root-check.sh");
const keepRequested = process.env.KEEP === "1";

/** git resolved ONCE, before any scenario prepends a spy shim to PATH. */
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

// FIXTURE-BUILDER-ONLY BEGIN
// The verb inventory is DATA whose contents are the very strings the S12 guard searches for, so the
// table must sit inside the delimited region: S12's scope is everything OUTSIDE it, so a table
// placed outside would make its own check unsatisfiable. Builder helpers live here for the same
// reason — building the real linked-worktree shape legitimately needs one commit.
const VERB_INVENTORY = [
  "branch -f",
  "reset --hard",
  "git clean",
  "git commit",
  "git merge",
  "git push",
  "git checkout",
];

function builderEnv(root) {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, ".no-gitconfig"),
    GIT_CONFIG_COUNT: "0",
    HOME: root,
  };
}

function gitAt(root, args, env) {
  return execFileSync(
    "git",
    ["-C", root, "-c", "commit.gpgsign=false", "-c", "user.name=lane-root-fixture", "-c", "user.email=lane-root@example.invalid", ...args],
    { encoding: "utf8", env },
  );
}

/** A throwaway root proven to sit inside NO repository, or the whole run stops here. */
function makeFixtureRoot(t, prefix) {
  const raw = mkdtempSync(join(tmpdir(), `${prefix}-`));
  const probe = spawnSync("git", ["-C", raw, "rev-parse", "--show-toplevel"], { encoding: "utf8" });
  if (probe.status === null) {
    throw new Error(`git could not be asked about ${raw}: ${probe.error?.message ?? "spawn failed"}`);
  }
  if (probe.status === 0) {
    throw new Error(
      `fixture root ${raw} sits inside repository ${probe.stdout.trim()}; a NO-REPO expectation measured inside a checkout is wrong by construction — point TMPDIR outside every repository`,
    );
  }
  const root = realpathSync(raw);
  t.after(() => {
    if (!keepRequested) rmSync(raw, { recursive: true, force: true });
  });
  return { root, env: builderEnv(root) };
}

function initRepoAt(dir, env) {
  mkdirSync(dir, { recursive: true });
  gitAt(dir, ["init", "-q", "-b", "main"], env);
  return dir;
}

function makeRepo(root, env, dirName) {
  return initRepoAt(join(root, dirName), env);
}

function seedOneCommit(repo, env) {
  writeFileSync(join(repo, "seed.txt"), "fixture base\n");
  gitAt(repo, ["add", "seed.txt"], env);
  gitAt(repo, ["commit", "-q", "-m", "chore: fixture base"], env);
}

/** A real linked worktree: its `.git` entry is a FILE whose shared store is the parent's. */
function addLinkedWorktree(repo, env, worktreePath, branch) {
  mkdirSync(dirname(worktreePath), { recursive: true });
  gitAt(repo, ["worktree", "add", "-q", "-b", branch, worktreePath, "HEAD"], env);
  return worktreePath;
}

/** Shell-quote a string for single-quoted sh contexts (embedded single quotes get the POSIX escape). */
function shQuote(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`;
}

/** Write a `git` shim that prints `body` to stderr and exits `code` for EVERY invocation. */
function writeGitShim(dir, body, code) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "git"), `#!/bin/sh\nprintf '%s\\n' ${shQuote(body)} >&2\nexit ${code}\n`, { mode: 0o755 });
  return join(dir, "git");
}

/** Write a `git` shim that refuses ONLY invocations whose argv contains `refuseNeedle`, delegating the rest. */
function writeSelectiveGitShim(dir, realGit, refuseNeedle, body, code) {
  mkdirSync(dir, { recursive: true });
  const script = `#!/bin/sh\ncase "$*" in\n*${refuseNeedle}*)\nprintf '%s\\n' ${shQuote(body)} >&2\nexit ${code}\n;;\nesac\nexec ${shQuote(realGit)} "$@"\n`;
  writeFileSync(join(dir, "git"), script, { mode: 0o755 });
  return join(dir, "git");
}

/*
FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332):
Synthetic repository for the doc-batch leg's self-proof: a clean doc line on local `main`, then a
branch whose single added line carries a mutating verb COMPOSED from the VERB_INVENTORY table at
runtime. The composition is the point: a verb literal written outside this delimited region would
make S12's own outside-block check fail on the proof of the guard, and a verb never planted at all
would leave the leg's red-capability unproven on this host.
*/
function buildDocBatchFixture(t, root, env, dirName) {
  const synth = initRepoAt(join(root, dirName), env);
  writeFileSync(join(synth, "AGENTS.md"), "# guide\nplain line\n");
  gitAt(synth, ["add", "AGENTS.md"], env);
  gitAt(synth, ["commit", "-q", "-m", "chore: clean doc base"], env);
  gitAt(synth, ["checkout", "-q", "-b", "doc-batch"], env);
  const planted = VERB_INVENTORY[0];
  writeFileSync(join(synth, "AGENTS.md"), `# guide\nplain line\nrun ${planted} carefully\n`);
  gitAt(synth, ["add", "AGENTS.md"], env);
  gitAt(synth, ["commit", "-q", "-m", "chore: planted doc line"], env);
  return { synth, planted };
}
// FIXTURE-BUILDER-ONLY END

// Output Contract accessors. Each returns a BOOLEAN so the same helper serves a strict assertion
// (Tally.check) and the planted-mismatch probe, which counts how many wrong expectations it notices.
function fieldOf(stdout, key) {
  for (const line of String(stdout ?? "").split("\n")) {
    if (line.startsWith(`${key}=`)) return line.slice(key.length + 1);
  }
  return undefined;
}
function row_eq(stdout, key, value) {
  return fieldOf(stdout, key) === value;
}
function row_re(stdout, key, pattern) {
  const value = fieldOf(stdout, key);
  return value !== undefined && pattern.test(value);
}
function absent(text, needle) {
  return !String(text).includes(needle);
}
function rc_is(result, code) {
  return result.status === code;
}

class Tally {
  constructor(id) {
    this.id = id;
    this.matched = 0;
  }
  check(label, ok) {
    if (!ok) throw new Error(`[${this.id}] ${label}`);
    this.matched += 1;
  }
  report() {
    console.log(`${this.id}_rows_matched=${this.matched}`);
    assert.ok(this.matched >= 1, `${this.id} matched ${this.matched} rows; a zero-row match is a failure, never a skip`);
  }
}

/** Runs the instrument. No interpreter means direct exec, which proves the delivered 100755 mode. */
function runInstrument(env, argv, { interpreter } = {}) {
  const bin = interpreter ?? instrumentPath;
  const args = interpreter ? [instrumentPath, ...argv] : argv;
  return spawnSync(bin, args, { encoding: "utf8", env, cwd: repoRoot });
}

/*
FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332):
The vocabulary stays CLOSED and now carries the refusal token: UNKNOWN is not a geometry, it names
a probe that could not ask, and adding it changes nothing about what OWNED, WALKS-UP or NO-REPO
mean for callers. A fifth token remains a contract break, not a newly discovered shape.
*/
const VERDICT_TOKENS = ["OWNED", "WALKS-UP", "NO-REPO", "UNKNOWN"];
function verdictToken(verdict) {
  return String(verdict ?? "").startsWith("WALKS-UP(") ? "WALKS-UP" : String(verdict ?? "");
}

/** Strips a leading `-C <path>` global option and returns the subcommand git was actually asked for. */
function gitSubcommand(argvLine) {
  const tokens = argvLine.split(" ");
  return tokens[0] === "-C" ? tokens[2] : tokens[0];
}

/** The strict path must throw on a false condition, or every scenario above is theatre. */
function strictPathThrows() {
  try {
    new Tally("strict-probe").check("planned strict failure", false);
  } catch {
    return true;
  }
  return false;
}

function printRun(stdout) {
  for (const line of String(stdout ?? "").trimEnd().split("\n")) console.log(`  ${line}`);
}

// ---------------------------------------------------------------------------
// AC1 — the incident geometry: a plain lane directory answers for the ENCLOSING checkout.
test("S1 a flat lane directory walks up to the enclosing checkout", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s1");
  const parent = makeRepo(root, env, "primary");
  const lane = join(parent, ".fusion", "worktrees", "sane-494");
  mkdirSync(lane, { recursive: true });

  const result = runInstrument(env, [lane]);
  const tally = new Tally("s1_walksup");
  tally.check("a walk-up exits non-zero", rc_is(result, 1));
  tally.check(`the verdict names the parent root, got ${fieldOf(result.stdout, "verdict")}`, row_eq(result.stdout, "verdict", `WALKS-UP(${parent})`));
  tally.check("the toplevel row names the answering repository", row_eq(result.stdout, "toplevel", parent));
  tally.check("a remedy row is printed", row_re(result.stdout, "remedy", /.+/));
  tally.check("the operand is reported as a subdirectory of the answer", row_eq(result.stdout, "note", "enclosing-checkout"));
  tally.check("requested is the physical operand", row_eq(result.stdout, "requested", lane));
  tally.report();
});

// ---------------------------------------------------------------------------
// AC2 — the nested member checkout is a repository of its own and answers for itself.
test("S2 a nested member checkout owns its own answer", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s2");
  const parent = makeRepo(root, env, "primary");
  const member = initRepoAt(join(parent, ".fusion", "worktrees", "lane-abc", "saneca"), env);
  const laneDir = dirname(member);

  const memberResult = runInstrument(env, [member]);
  const laneResult = runInstrument(env, [laneDir]);

  const tally = new Tally("s2_owned");
  tally.check("the nested member exits 0", rc_is(memberResult, 0));
  tally.check("verdict=OWNED", row_eq(memberResult.stdout, "verdict", "OWNED"));
  tally.check("OWNED prints no remedy row", absent(memberResult.stdout, "remedy="));
  tally.check("the member reports a shared store", row_re(memberResult.stdout, "git_common_dir", /^./));
  tally.check("the enclosing lane directory still walks up", rc_is(laneResult, 1));
  tally.check("the lane directory walks up to the parent, never to the member", row_eq(laneResult.stdout, "verdict", `WALKS-UP(${parent})`));
  tally.report();
});

// ---------------------------------------------------------------------------
// S3 — the measured singular-lane shape: a `.git` FILE whose common dir is the parent store.
test("S3 a linked worktree with a .git file is owned and names the parent store", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s3");
  const parent = makeRepo(root, env, "primary");
  seedOneCommit(parent, env);
  const member = addLinkedWorktree(parent, env, join(root, "lane-xyz", "saneca"), "fusion/lane-xyz");

  const result = runInstrument(env, [member]);
  const tally = new Tally("s3_linked_worktree");
  tally.check("the linked worktree exits 0", rc_is(result, 0));
  tally.check("verdict=OWNED", row_eq(result.stdout, "verdict", "OWNED"));
  tally.check(`the shared store is the parent store, got ${fieldOf(result.stdout, "git_common_dir")}`, row_eq(result.stdout, "git_common_dir", join(parent, ".git")));
  tally.check("the shape really is a .git file and not a directory", lstatSync(join(member, ".git")).isFile());
  tally.check("requested is the physical operand", row_eq(result.stdout, "requested", member));
  tally.report();
});

// ---------------------------------------------------------------------------
// S4 — a plain subdirectory at depth: the same closed vocabulary, plus the enclosing-checkout note.
test("S4 a plain subdirectory of the answering checkout adds no new verdict token", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s4");
  const parent = makeRepo(root, env, "primary");
  const deep = join(parent, "a", "b");
  mkdirSync(deep, { recursive: true });

  const result = runInstrument(env, [deep]);
  const verdict = fieldOf(result.stdout, "verdict") ?? "";
  const tally = new Tally("s4_subdir_note");
  tally.check("a plain subdirectory exits non-zero", rc_is(result, 1));
  tally.check(`verdict=WALKS-UP(<toplevel>), got ${verdict}`, row_eq(result.stdout, "verdict", `WALKS-UP(${parent})`));
  tally.check("note=enclosing-checkout", row_eq(result.stdout, "note", "enclosing-checkout"));
  tally.check(`the vocabulary stays closed, got ${verdict}`, VERDICT_TOKENS.includes(verdictToken(verdict)));
  tally.check("the verdict row is printed last", String(result.stdout).trimEnd().split("\n").at(-1) === `verdict=${verdict}`);
  tally.report();
});

// ---------------------------------------------------------------------------
// S5 — NO-REPO for three different reasons. makeFixtureRoot already refused the run if the temp root
// sat inside any repository, so this expectation cannot be wrong by construction.
test("S5 a directory in no repository answers NO-REPO with rc 1 in all three shapes", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s5");
  const plain = join(root, "just-a-directory");
  mkdirSync(plain, { recursive: true });
  writeFileSync(join(root, "a-file.txt"), "not a directory\n");

  const outside = runInstrument(env, [plain]);
  const missing = runInstrument(env, [join(root, "does-not-exist")]);
  const fileOperand = runInstrument(env, [join(root, "a-file.txt")]);

  const tally = new Tally("s5_norepo");
  tally.check("a directory inside no repository is NO-REPO with rc 1", rc_is(outside, 1) && row_eq(outside.stdout, "verdict", "NO-REPO"));
  tally.check("an existing operand is not annotated operand-missing", absent(outside.stdout, "note=operand-missing"));
  tally.check("toplevel is empty when nothing answered", row_eq(outside.stdout, "toplevel", ""));
  tally.check("a missing operand is NO-REPO with rc 1, never a crash and never a silent 0", rc_is(missing, 1) && row_eq(missing.stdout, "verdict", "NO-REPO"));
  tally.check("a missing operand is annotated", row_eq(missing.stdout, "note", "operand-missing"));
  tally.check("a file operand is NO-REPO with rc 1", rc_is(fileOperand, 1) && row_eq(fileOperand.stdout, "verdict", "NO-REPO"));
  tally.check("a file operand is annotated operand-missing", row_eq(fileOperand.stdout, "note", "operand-missing"));
  tally.check("every NO-REPO run prints a remedy", row_re(missing.stdout, "remedy", /.+/) && row_re(outside.stdout, "remedy", /.+/));
  tally.report();
});

// ---------------------------------------------------------------------------
// S6 — "you asked the wrong question" is a different exit status than "this path escapes the lane".
test("S6 a wrong operand count prints usage on stderr and exits 2", (t) => {
  const { env } = makeFixtureRoot(t, "lane-root-s6");
  const zero = runInstrument(env, []);
  const two = runInstrument(env, [".", "."]);

  const tally = new Tally("s6_usage");
  tally.check("zero operands exit 2", rc_is(zero, 2));
  tally.check("two operands exit 2", rc_is(two, 2));
  tally.check("usage is printed on stderr", /usage: lane-root-check\.sh <path>/.test(zero.stderr ?? "") && /usage: lane-root-check\.sh <path>/.test(two.stderr ?? ""));
  tally.check("nothing is printed on stdout", (zero.stdout ?? "") === "" && (two.stdout ?? "") === "");
  tally.report();
});

// ---------------------------------------------------------------------------
// S7 — a symlinked operand is normalised physically, so requested and toplevel stay comparable.
test("S7 a symlink to a repository root is owned and reports the physical root", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s7");
  const realRepo = makeRepo(root, env, "real-repo");
  const link = join(root, "link-to-repo");
  symlinkSync(realRepo, link);

  const result = runInstrument(env, [link]);
  const tally = new Tally("s7_symlink");
  tally.check("a symlinked repository root exits 0", rc_is(result, 0));
  tally.check("verdict=OWNED", row_eq(result.stdout, "verdict", "OWNED"));
  tally.check("requested is the physical target and not the symlink", row_eq(result.stdout, "requested", realRepo) && fieldOf(result.stdout, "requested") !== link);
  tally.check("toplevel is physical", row_eq(result.stdout, "toplevel", realRepo));
  tally.report();
});

// ---------------------------------------------------------------------------
// S8 — one container holding both real lane shapes at once, judged entry by entry, exactly as the
// live `.fusion/worktrees` container does.
test("S8 a mixed lane container judges every entry independently", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s8");
  const outer = makeRepo(root, env, "outer");
  seedOneCommit(outer, env);
  const container = join(outer, ".fusion", "worktrees");
  const singular = addLinkedWorktree(outer, env, join(container, "lane-singular"), "fusion/lane-singular");
  const workspaceMember = initRepoAt(join(container, "lane-workspace", "saneca"), env);
  mkdirSync(join(container, ".ai-merge"), { recursive: true });

  const containerResult = runInstrument(env, [container]);
  const singularResult = runInstrument(env, [singular]);
  const workspaceResult = runInstrument(env, [join(container, "lane-workspace")]);
  const memberResult = runInstrument(env, [workspaceMember]);

  const tally = new Tally("s8_container");
  tally.check("the container itself walks up to the outer checkout", rc_is(containerResult, 1) && row_eq(containerResult.stdout, "verdict", `WALKS-UP(${outer})`));
  tally.check("the singular lane owns itself", rc_is(singularResult, 0) && row_eq(singularResult.stdout, "verdict", "OWNED"));
  tally.check("the workspace lane walks up while its member owns itself", rc_is(workspaceResult, 1) && rc_is(memberResult, 0));
  tally.check("two lanes in one container can disagree, because each is judged on its own geometry", verdictToken(fieldOf(singularResult.stdout, "verdict")) === "OWNED" && verdictToken(fieldOf(workspaceResult.stdout, "verdict")) === "WALKS-UP");
  let judged = 0;
  for (const name of readdirSync(container).filter((entry) => entry !== ".ai-merge")) {
    const one = runInstrument(env, [join(container, name)]);
    tally.check(`entry ${name} is judged without crashing`, typeof one.status === "number");
    judged += 1;
  }
  tally.check("at least two container entries were judged", judged >= 2);
  tally.report();
});

// ---------------------------------------------------------------------------
// S9 — the read-only proof at the process boundary: a spy on PATH records what is actually asked.
test("S9 the instrument only ever asks git a rev-parse question", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s9");
  const repo = makeRepo(root, env, "probe-repo");
  const spyDir = join(root, "spy-bin");
  const spyLog = join(root, "git-argv.log");
  mkdirSync(spyDir, { recursive: true });
  writeFileSync(join(spyDir, "git"), "#!/bin/sh\nprintf '%s\\n' \"$*\" >> \"$SPY_LOG\"\nexec \"$REAL_GIT\" \"$@\"\n", { mode: 0o755 });

  const spyEnv = { ...env, PATH: `${spyDir}:${process.env.PATH}`, SPY_LOG: spyLog, REAL_GIT: realGit };
  const result = runInstrument(spyEnv, [repo]);

  const tally = new Tally("s9_only_rev_parse");
  tally.check("the instrument still answered its question through the spy", rc_is(result, 0) && row_eq(result.stdout, "verdict", "OWNED"));
  const logged = existsSync(spyLog) ? readFileSync(spyLog, "utf8").split("\n").filter((line) => line.length > 0) : [];
  tally.check(`at least two git invocations were logged, got ${logged.length}`, logged.length >= 2);
  for (const line of logged) {
    tally.check(`every logged invocation is a rev-parse question: ${line}`, gitSubcommand(line) === "rev-parse");
  }
  tally.report();
});

// ---------------------------------------------------------------------------
// S10 — the non-mutation proof: asking the same question twice changes nothing measurable.
test("S10 two consecutive runs leave the repository byte-identical", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s10");
  const parent = makeRepo(root, env, "primary");
  seedOneCommit(parent, env);
  const member = addLinkedWorktree(parent, env, join(root, "lane-10", "saneca"), "fusion/lane-10");

  const capture = (repo) => ({
    status: gitAt(repo, ["status", "--porcelain"], env),
    worktrees: gitAt(repo, ["worktree", "list", "--porcelain"], env),
    head: gitAt(repo, ["rev-parse", "HEAD"], env),
  });

  const before = capture(parent);
  const first = runInstrument(env, [member]);
  const afterFirst = capture(parent);
  const second = runInstrument(env, [member]);
  const afterSecond = capture(parent);

  const tally = new Tally("s10_no_mutation");
  tally.check("both runs answered", rc_is(first, 0) && rc_is(second, 0));
  tally.check("status --porcelain is byte-identical across two runs", before.status === afterSecond.status && afterFirst.status === afterSecond.status);
  tally.check("worktree list --porcelain is byte-identical across two runs", before.worktrees === afterSecond.worktrees);
  tally.check("the HEAD sha is byte-identical across two runs", before.head === afterSecond.head);
  tally.check("the worktree registry really held something a mutation could change", before.worktrees.split("\n").filter((line) => line.startsWith("worktree ")).length >= 2);
  tally.report();
});

// ---------------------------------------------------------------------------
// S11 — the instrument is POSIX sh, so two dialects must not disagree.
test("S11 sh and bash reach identical verdicts and exit codes", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s11");
  const parent = makeRepo(root, env, "primary");
  const flatLane = join(parent, ".fusion", "worktrees", "flat-lane");
  mkdirSync(flatLane, { recursive: true });
  const member = initRepoAt(join(parent, ".fusion", "worktrees", "nested-lane", "saneca"), env);

  // FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332):
  // The refused shape joins the parity sweep: sh and bash must reach IDENTICAL rows AND identical
  // exit status when git refuses, not only for the two answered shapes measured before this card.
  const refuseDir = join(root, "parity-refuse-shim");
  writeGitShim(refuseDir, `fatal: detected dubious ownership in repository at ${flatLane}`, 128);
  const refuseEnv = { ...env, PATH: `${refuseDir}:${process.env.PATH}` };

  const tally = new Tally("s11_shells");
  for (const [label, operand, expectedRc, scenarioEnv] of [
    ["walk-up", flatLane, 1, env],
    ["owned", member, 0, env],
    ["refused", flatLane, 1, refuseEnv],
  ]) {
    const viaSh = runInstrument(scenarioEnv, [operand], { interpreter: "sh" });
    const viaBash = runInstrument(scenarioEnv, [operand], { interpreter: "bash" });
    tally.check(`${label}: sh and bash print identical rows`, viaSh.stdout === viaBash.stdout);
    tally.check(`${label}: sh and bash agree on exit status (${viaSh.status}/${viaBash.status})`, viaSh.status === viaBash.status && rc_is(viaSh, expectedRc));
    if (label === "refused") {
      tally.check("refused: sh and bash hand git's own words to stderr identically", viaSh.stderr === viaBash.stderr);
    }
  }
  tally.report();
});

// ---------------------------------------------------------------------------
// S16 — AC2: the two PATH-shim scenarios that differ ONLY in what git said while both exit 128.
// A classifier keyed on the return code alone cannot pass this pair: one refusal answers UNKNOWN
// with no absence claim anywhere, the other answer of absence keeps NO-REPO with no refusal rows.
test("S16 a shim refusal answers UNKNOWN while the same-rc answer stays NO-REPO", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s16");
  const target = mkdirSync(join(root, "some-repo-dir"), { recursive: true });

  const refuseDir = join(root, "shim-refuse");
  writeGitShim(refuseDir, `fatal: detected dubious ownership in repository at ${target}`, 128);
  const refusal = runInstrument({ ...env, PATH: `${refuseDir}:${process.env.PATH}` }, [target]);
  const refusalTally = new Tally("s16_refusal");
  refusalTally.check("a dubious-ownership refusal exits 1", rc_is(refusal, 1));
  refusalTally.check(`the refusal answers UNKNOWN, got ${fieldOf(refusal.stdout, "verdict")}`, row_eq(refusal.stdout, "verdict", "UNKNOWN"));
  refusalTally.check("the deciding read is named as refused", row_eq(refusal.stdout, "probe_refused", "toplevel"));
  refusalTally.check("probe_error carries git's first line", row_re(refusal.stdout, "probe_error", /dubious ownership/));
  refusalTally.check("no absence is claimed anywhere in stdout", absent(refusal.stdout, "NO-REPO"));
  refusalTally.check("git's own words arrive on the tool's stderr", /dubious ownership/.test(refusal.stderr ?? ""));
  refusalTally.check("UNKNOWN is a member of the closed vocabulary", VERDICT_TOKENS.includes("UNKNOWN"));
  refusalTally.check("the verdict row is printed last", String(refusal.stdout).trimEnd().split("\n").at(-1) === `verdict=${fieldOf(refusal.stdout, "verdict")}`);
  refusalTally.report();

  const answerDir = join(root, "shim-answer");
  writeGitShim(answerDir, "fatal: not a git repository (or any of the parent directories): .git", 128);
  const answer = runInstrument({ ...env, PATH: `${answerDir}:${process.env.PATH}` }, [target]);
  const answerTally = new Tally("s16_answer");
  answerTally.check("the same-rc absence answer exits 1", rc_is(answer, 1));
  answerTally.check("git's own absence sentence still answers NO-REPO", row_eq(answer.stdout, "verdict", "NO-REPO"));
  answerTally.check("an answered absence prints no refusal row", absent(answer.stdout, "probe_refused="));
  answerTally.check("an answered absence prints no probe_error row", absent(answer.stdout, "probe_error="));
  answerTally.report();
});

// ---------------------------------------------------------------------------
// S17 — a PATH with no git at all: rc 127 is a refusal, never an absence.
test("S17 a missing git binary answers UNKNOWN, never NO-REPO", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s17");
  const target = mkdirSync(join(root, "some-repo-dir"), { recursive: true });
  const emptyBin = join(root, "no-git-bin");
  mkdirSync(emptyBin, { recursive: true });

  // The instrument is fork-free on the failure path, so a PATH holding no helper binaries at all is
  // a legitimate measurement: only shell builtins and the two git reads exist between here and the
  // refusal, and `git` itself is exactly what this PATH does not have.
  const result = runInstrument({ ...env, PATH: emptyBin }, [target]);
  const tally = new Tally("s17_missing_git");
  tally.check("a missing git binary exits 1", rc_is(result, 1));
  tally.check(`the missing binary answers UNKNOWN, got ${fieldOf(result.stdout, "verdict")}`, row_eq(result.stdout, "verdict", "UNKNOWN"));
  tally.check("the deciding read is named as refused", row_eq(result.stdout, "probe_refused", "toplevel"));
  tally.check("no absence is claimed anywhere in stdout", absent(result.stdout, "NO-REPO"));
  tally.report();
});

// ---------------------------------------------------------------------------
// S18 — AC1 protocol stability: the store read is informational. Refusing it names itself WITHOUT
// changing a proven OWNED verdict, because flipping OWNED to rc 1 would change what OWNED means.
test("S18 a store-read refusal names itself and leaves an OWNED verdict unchanged", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s18");
  const repo = makeRepo(root, env, "store-repo");
  const shimDir = join(root, "store-refuse-shim");
  writeSelectiveGitShim(shimDir, realGit, "--git-common-dir", "fatal: unable to read sha1 file", 128);

  const result = runInstrument({ ...env, PATH: `${shimDir}:${process.env.PATH}` }, [repo]);
  const tally = new Tally("s18_store_refusal");
  tally.check("an OWNED verdict survives a store-read refusal at rc 0", rc_is(result, 0) && row_eq(result.stdout, "verdict", "OWNED"));
  tally.check("the refusal names the store read", row_eq(result.stdout, "probe_refused", "git-common-dir"));
  tally.check("the store value is empty", row_eq(result.stdout, "git_common_dir", ""));
  tally.check("the deciding read did not refuse", absent(result.stdout, "probe_refused=toplevel"));
  tally.check("the store refusal is not a verdict change", VERDICT_TOKENS.includes(verdictToken(fieldOf(result.stdout, "verdict"))));
  tally.report();
});

// ---------------------------------------------------------------------------
// S19 — the second refusal site the operator did not name: a cd that REFUSES on a directory that
// exists is not an absence. Root can enter every directory, so the strong assertion sits behind a
// named skip that counts no row while the always-measurable assertion carries the tally.
test("S19 an existing but unenterable operand is UNKNOWN, never a claimed absence", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-s19");
  const locked = join(root, "locked-dir");
  mkdirSync(locked, { recursive: true });
  chmodSync(locked, 0o400);

  let result;
  try {
    result = runInstrument(env, [locked]);
  } finally {
    // Restore before the fixture-root teardown tries to remove the directory.
    chmodSync(locked, 0o755);
  }

  const tally = new Tally("s19_unreadable_operand");
  // Always measurable, root or not: exactly one verdict row, printed last, no crash.
  const verdictRows = String(result.stdout).split("\n").filter((line) => line.startsWith("verdict="));
  tally.check("exactly one verdict row is printed", verdictRows.length === 1);
  tally.check("the verdict row is printed last", String(result.stdout).trimEnd().split("\n").at(-1) === verdictRows[0]);
  tally.check("the run did not crash", typeof result.status === "number");
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    console.log(`SKIP-ROOT-UID uid=${process.getuid()} enters every directory, so the refusal shape is unmeasurable on this run and counted no row`);
  } else {
    tally.check("an unenterable directory answers UNKNOWN with rc 1", rc_is(result, 1) && row_eq(result.stdout, "verdict", "UNKNOWN"));
    tally.check("the refusal is annotated operand-unreadable, never operand-missing", row_eq(result.stdout, "note", "operand-unreadable"));
    tally.check("no absence is claimed", absent(result.stdout, "NO-REPO"));
  }
  tally.report();
});

// ---------------------------------------------------------------------------
// AC4 — the mutating-verb inventory, machine-checked instead of promised.
/*
FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332):
The doc leg used to diff the guide files against the index, so once the documents were committed
and the tree was clean it examined 0 added lines, counted that emptiness as a satisfied row through
Tally's floor, and stayed green forever while sibling legs of the same scenario carried the report.
The leg now measures the delivered batch against a resolved base ref (local-first, hex-peeled, the
ref NAME recorded as the basis), a refused git read fails the leg instead of folding into an empty
list, and a zero-line measurement is a named skip that counts nothing. The synthetic control proves
the leg is red-capable on this host regardless of the live repository state.
*/
test("S12 no mutating git verb reaches the instrument, the test outside the builder block, or the doc batch", (t) => {
  const instrumentSource = readFileSync(instrumentPath, "utf8");
  const testSource = readFileSync(fileURLToPath(import.meta.url), "utf8");

  const tally = new Tally("s12_verb_inventory");
  tally.check(`the instrument carries zero inventory verbs, found: ${verbHits(instrumentSource).join(" | ")}`, verbHits(instrumentSource).length === 0);
  const outsideBlock = outsideBuilderBlock(testSource);
  tally.check(`the test file carries zero inventory verbs outside the builder block, found: ${verbHits(outsideBlock).join(" | ")}`, verbHits(outsideBlock).length === 0);
  tally.check("the builder block exists so the boundary is a real region, not a wish", testSource.includes(BUILDER_BEGIN_MARKER) && testSource.includes(BUILDER_END_MARKER));
  tally.check("the inventory is the full seven-verb table", VERB_INVENTORY.length === 7);
  tally.report();

  // The doc leg has its OWN tally: a vacuous live measurement can no longer be carried by its
  // siblings, and the skip paths below deliberately add no counted row.
  const docTally = new Tally("s12_doc_inventory");

  const base = resolveDocBaseRef(repoRoot);
  if (base.refused) {
    console.log(`SKIP-NO-DOC-BASE-REF none of the base ref candidates resolved (${base.refused.join(", ")}); the doc leg examined nothing and counted nothing`);
  } else {
    const batch = measureDocBatch(repoRoot, base.basis);
    if (batch.refused) {
      throw new Error(`[s12_doc_inventory] the diff read against ${base.basis} failed with exit ${batch.status}; a refused git read is never folded into an empty list`);
    }
    console.log(`s12_doc_inventory_basis=${base.basis}`);
    console.log(`s12_doc_inventory_lines_examined=${batch.lines.length}`);
    if (batch.lines.length === 0) {
      console.log(`SKIP-NO-DOC-BATCH-AGAINST-BASE base ${base.basis} and head HEAD add no lines to AGENTS.md or docs/workspaces.md; the live leg examined nothing and counted nothing`);
    } else {
      docTally.check(`the doc batch lines carry zero inventory verbs, found: ${verbHits(batch.lines.join("\n")).join(" | ")}`, verbHits(batch.lines.join("\n")).length === 0);
    }
  }

  // Synthetic control: the same measurement over a throwaway repository in which one added line
  // carries a verb composed from the inventory table at runtime. The leg must examine it and
  // detect exactly that one verb - this is what proves the guard red on this host.
  const { root, env } = makeFixtureRoot(t, "lane-root-docbatch");
  const { synth, planted } = buildDocBatchFixture(t, root, env, "doc-batch-repo");
  const synthBase = resolveDocBaseRef(synth);
  docTally.check(`the synthetic base resolves to the local main ref, got ${JSON.stringify(synthBase)}`, !synthBase.refused && synthBase.basis === "refs/heads/main");
  const synthBatch = measureDocBatch(synth, synthBase.basis);
  docTally.check("the synthetic diff read succeeded", !synthBatch.refused);
  docTally.check(`the synthetic leg examined at least one added line, got ${synthBatch.lines?.length ?? 0}`, (synthBatch.lines?.length ?? 0) >= 1);
  const synthHits = verbHits((synthBatch.lines ?? []).join("\n"));
  docTally.check(`the synthetic leg detects exactly the planted verb, got ${synthHits.join(" | ")}`, synthHits.length === 1 && synthHits[0] === planted);

  // A repository with no base-ref candidate reports a named refusal instead of an empty list.
  const bare = initRepoAt(join(root, "no-base-repo"), env);
  const bareBase = resolveDocBaseRef(bare);
  docTally.check("an unresolvable base is a named refusal, never an empty measurement", Array.isArray(bareBase.refused) && bareBase.refused.length > 0);

  docTally.report();
});

function verbHits(text) {
  return VERB_INVENTORY.filter((verb) => String(text).includes(verb));
}

const BUILDER_BEGIN_MARKER = "// FIXTURE-BUILDER-ONLY BEGIN";
const BUILDER_END_MARKER = "// FIXTURE-BUILDER-ONLY END";

/** Everything the S12 guard is allowed to see: the file with the delimited builder region removed. */
function outsideBuilderBlock(source) {
  const kept = [];
  let inside = false;
  for (const line of String(source).split("\n")) {
    // startsWith, never includes: the marker CONSTANTS also contain the marker text.
    if (line.startsWith(BUILDER_BEGIN_MARKER)) {
      inside = true;
      continue;
    }
    if (line.startsWith(BUILDER_END_MARKER)) {
      inside = false;
      continue;
    }
    if (!inside) kept.push(line);
  }
  return kept.join("\n");
}

/*
FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332):
Base resolution is local-first and refuses anything that does not peel to a hex commit: a symbolic
base would answer with the measured checkout's own tip and read zero forever. The resolving ref
NAME is the measured basis, never a tip, because "which ref did you check" is the only way to tell
"nothing added" from "asked a frozen ref" after the fact. This replaces addedMarkdownLines(), which
diffed against the index and could not tell an empty batch from a clean tree.
*/
function resolveDocBaseRef(repo) {
  const candidates = ["refs/heads/main", "refs/remotes/origin/main"];
  for (const ref of candidates) {
    const probe = spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { encoding: "utf8" });
    const peeled = (probe.stdout ?? "").trim();
    if (probe.status === 0 && /^[0-9a-f]{6,}$/i.test(peeled)) {
      return { basis: ref };
    }
  }
  return { refused: candidates };
}

/** The delivered batch against the resolved base: exactly the command the operator measured. */
function measureDocBatch(repo, basis) {
  const diff = spawnSync("git", ["-C", repo, "diff", "--unified=0", `${basis}...HEAD`, "--", "AGENTS.md", "docs/workspaces.md"], { encoding: "utf8" });
  if (diff.status !== 0) return { refused: true, status: diff.status };
  const lines = diff.stdout
    .split("\n")
    .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
    .map((line) => line.slice(1));
  return { lines };
}

// ---------------------------------------------------------------------------
// AC6 — the harness must be able to go red. Four wrong expectations are planted and exactly four
// detections are required: fewer means the counter is blind, more means it fires on correct
// expectations too. A green that asserts nothing is the failure this card exists to prevent.
// FNXC:LaneRootOwnership 2026-12-14-16:31 (RUFU-1332): the fourth plant rides a forced-UNKNOWN run
// (a refusal shim) so the counter is proven blind-proof on the new token too, not only on the old
// three; the "a correct expectation never registers" invariant is unchanged.
test("AC6 planted mismatches are detected so a green that asserts nothing cannot pass", (t) => {
  const { root, env } = makeFixtureRoot(t, "lane-root-selftest");
  const parent = makeRepo(root, env, "primary");
  const flatLane = join(parent, ".fusion", "worktrees", "flat-lane");
  mkdirSync(flatLane, { recursive: true });
  const member = initRepoAt(join(parent, ".fusion", "worktrees", "nested-lane", "saneca"), env);

  const walkUpRun = runInstrument(env, [flatLane]);
  const ownedRun = runInstrument(env, [member]);

  const refuseDir = join(root, "selftest-refuse-shim");
  writeGitShim(refuseDir, `fatal: detected dubious ownership in repository at ${member}`, 128);
  const unknownRun = runInstrument({ ...env, PATH: `${refuseDir}:${process.env.PATH}` }, [member]);

  let detected = 0;
  const probe = (ok) => {
    if (!ok) detected += 1;
  };

  probe(row_eq(walkUpRun.stdout, "verdict", "OWNED"));
  probe(row_re(ownedRun.stdout, "verdict", /^WALKS-UP\(/));
  probe(absent(ownedRun.stdout, "verdict=OWNED"));
  // The forced-UNKNOWN run answered UNKNOWN; expecting NO-REPO here is wrong and must be noticed.
  probe(row_eq(unknownRun.stdout, "verdict", "NO-REPO"));
  const afterPlants = detected;
  probe(row_eq(ownedRun.stdout, "verdict", "OWNED"));
  probe(row_re(walkUpRun.stdout, "verdict", /^WALKS-UP\(/));

  console.log(`selftest_detection_rows_matched=${detected}`);
  const tally = new Tally("selftest_control");
  tally.check(`exactly the four planted mismatches were detected, got ${detected}`, detected === 4);
  tally.check("all four detections came from the four planted expectations", afterPlants === 4);
  tally.check("a CORRECT expectation never registers as a detection", detected === afterPlants);
  // This control is asserted with the primitive, never through Tally.check: the thing under test is
  // the checker itself, and a weakened checker would also swallow the complaint that it weakened.
  assert.ok(strictPathThrows(), "Tally.check no longer throws on a false condition, so every counter row above is theatre");
  tally.report();
});

// ---------------------------------------------------------------------------
// AC3 — live grounding against the checkout this session actually runs in. These scenarios read the
// real registry; nothing here prunes, registers, or writes.
function laneContainers() {
  const candidates = [join(repoRoot, ".fusion", "worktrees"), join(repoRoot, ".worktrees")];
  // A lane root sits INSIDE the container that holds every lane, so when this checkout is a lane its
  // own parent is the registry to measure.
  const parent = dirname(repoRoot);
  if (basename(parent) === "worktrees") candidates.push(parent);
  return [...new Set(candidates)].filter((candidate) => existsSync(candidate) && lstatSync(candidate).isDirectory());
}

const NON_LANE_ENTRIES = new Set([".ai-merge", ".fusion-worktree-locks"]);

/** A private HOME for the live reads, so an operator's global config cannot tilt a real measurement. */
function liveEnv(t) {
  const raw = mkdtempSync(join(tmpdir(), "lane-root-live-"));
  t.after(() => {
    if (!keepRequested) rmSync(raw, { recursive: true, force: true });
  });
  return builderEnv(realpathSync(raw));
}

test("LIVE-1 the lane root this session runs in owns its own answer", (t) => {
  const env = liveEnv(t);
  const result = runInstrument(env, [repoRoot]);
  console.log(`live1_lane_root exit=${result.status}`);
  printRun(result.stdout);

  const tally = new Tally("live1_lane_root");
  tally.check("the executing lane root is OWNED", rc_is(result, 0));
  tally.check("verdict=OWNED", row_eq(result.stdout, "verdict", "OWNED"));
  tally.check("requested equals the lane root", row_eq(result.stdout, "requested", realpathSync(repoRoot)));
  tally.report();
});

test("LIVE-2 the real lane container answers for the checkout that owns it", (t) => {
  const env = liveEnv(t);
  const parentOfLane = dirname(repoRoot);
  let operand = null;
  let substitution = "";
  if (basename(parentOfLane) === "worktrees") {
    operand = parentOfLane;
  } else {
    const fallback = join(repoRoot, ".fusion", "worktrees");
    if (existsSync(fallback)) {
      operand = fallback;
      substitution = `SUBSTITUTED this lane is not under a worktrees container, so ${fallback} was measured instead`;
    }
  }

  if (operand === null) {
    console.log("SKIP-NO-LIVE-PAIR no .fusion/worktrees container exists for this checkout, so no real lane container could be measured");
    return;
  }

  const result = runInstrument(env, [operand]);
  console.log(`live2_lane_container operand=${operand} exit=${result.status}`);
  if (substitution) console.log(`  ${substitution}`);
  printRun(result.stdout);

  const answered = String(fieldOf(result.stdout, "verdict") ?? "").slice("WALKS-UP(".length, -1);
  const tally = new Tally("live2_lane_container");
  tally.check("the container walks up", rc_is(result, 1));
  tally.check(`the verdict names an owning checkout, got ${fieldOf(result.stdout, "verdict")}`, row_re(result.stdout, "verdict", /^WALKS-UP\(\//));
  tally.check("the checkout that answered is NOT the container that was asked about", answered.length > 0 && answered !== operand);
  tally.report();
});

test("S15 every real lane in the registry is judged and a zero-lane sweep is never a pass", (t) => {
  const env = liveEnv(t);
  const containers = laneContainers();
  if (containers.length === 0) {
    console.log("SKIP-NO-REGISTRY-ACCESS neither .fusion/worktrees nor .worktrees exists in this checkout");
    return;
  }

  let judged = 0;
  let vanished = 0;
  const verdicts = new Map();
  for (const container of containers) {
    for (const name of readdirSync(container)) {
      if (NON_LANE_ENTRIES.has(name)) continue;
      const path = join(container, name);
      let stats = null;
      try {
        stats = lstatSync(path);
      } catch {
        vanished += 1;
        continue;
      }
      if (!stats.isDirectory()) continue;
      const result = runInstrument(env, [path]);
      if (result.status === null) {
        console.log(`SKIP-VANISHED ${name}: the instrument could not be invoked`);
        vanished += 1;
        continue;
      }
      // A lane removed mid-sweep is a vanished measurement, not a verdict about a lane.
      if (!existsSync(path)) {
        console.log(`SKIP-VANISHED ${name} disappeared between scan and assertion`);
        vanished += 1;
        continue;
      }
      const verdict = fieldOf(result.stdout, "verdict") ?? "<none>";
      assert.ok(VERDICT_TOKENS.includes(verdictToken(verdict)), `lane ${name} printed an unknown verdict: ${verdict}`);
      assert.ok(
        (verdict === "OWNED" && result.status === 0) || (verdict !== "OWNED" && result.status === 1),
        `lane ${name} printed ${verdict} with exit ${result.status}`,
      );
      verdicts.set(verdictToken(verdict), (verdicts.get(verdictToken(verdict)) ?? 0) + 1);
      judged += 1;
    }
  }

  console.log(`s15_lanes_checked=${judged}`);
  if (vanished > 0) console.log(`s15_lanes_vanished=${vanished}`);
  assert.ok(judged > 0, "the registry sweep judged zero lanes; a zero-row match is a failure, never a skip");
  for (const [token, count] of [...verdicts.entries()].sort()) console.log(`s15_verdict_${token}=${count}`);
});
