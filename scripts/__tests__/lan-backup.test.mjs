import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/*
FNXC:Backup 2026-11-17-20:12:
`scripts/lan-backup.sh` holds the off-box copy of this checkout on the LAN OneDev server, and its
plain-push design silently stopped serving that purpose the moment `main` started being rewritten:
a non-fast-forward ref is refused forever, so the most important ref in the backup went un-backed-up
for days while the run logged a calm partial result. The invariant these cases own is: every local
branch this run can prove is delivered to `lan`, and a run that fails to deliver `main` is loud.
Fixtures are hermetic by construction - a temp bare repo plays the remote through the LAN_BACKUP_*
overrides, `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` point at empty files so the operator's config
(signing, hooksPath, templates) cannot leak in, and the script under test is copied into the fixture
so a hook resolves the same bytes the direct invocation runs. No network, no polling waits.
*/

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "lan-backup.sh");

function setup(t, name) {
  const root = mkdtempSync(path.join(os.tmpdir(), `lan-backup-${name}-`));
  t.after(() => {
    // A managed-hook run hands its work to a detached child, so a fixture that exercised a
    // hook can still have a writer alive while teardown walks the tree. The temp directory
    // belongs to the OS reaper after that; a cleanup race must never become a test failure.
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      /* a detached child is still writing; leave the remainder to the temp reaper */
    }
  });
  const emptyConfig = path.join(root, "empty-gitconfig");
  writeFileSync(emptyConfig, "");
  const env = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? root,
    LANG: "C",
    GIT_CONFIG_GLOBAL: emptyConfig,
    GIT_CONFIG_SYSTEM: emptyConfig,
    GIT_TERMINAL_PROMPT: "0",
  };
  const fx = {
    root,
    work: path.join(root, "work"),
    remote: path.join(root, "remote.git"),
    script: path.join(root, "work", "scripts", "lan-backup.sh"),
    log: path.join(root, "backup.log"),
    lock: path.join(root, "backup.lock"),
    env,
  };
  mkdirSync(path.dirname(fx.script), { recursive: true });
  copyFileSync(SCRIPT, fx.script);
  chmodSync(fx.script, 0o755);
  gitOk(fx, ["init", "--bare", "--initial-branch=main", fx.remote], fx.root);
  gitOk(fx, ["init", "--initial-branch=main", fx.work], fx.root);
  gitOk(fx, ["config", "user.email", "lan-backup.test@example.invalid"]);
  gitOk(fx, ["config", "user.name", "lan-backup test"]);
  gitOk(fx, ["config", "commit.gpgsign", "false"]);
  return fx;
}

function gitOk(fx, args, cwd = fx.work) {
  return execFileSync("git", args, { cwd, env: fx.env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Read a ref without ever throwing: an absent ref reads as "" (empty string). */
function gitRead(fx, args, cwd = fx.work) {
  const run = spawnSync("git", args, { cwd, env: fx.env, encoding: "utf8" });
  return run.status === 0 ? run.stdout.trim() : "";
}

function head(fx, ref = "main") {
  return gitRead(fx, ["rev-parse", "--verify", `${ref}^{commit}`]);
}

/** Ref value read straight from the bare remote's own store - the delivery arbiter. */
function remoteTip(fx, ref) {
  return gitRead(fx, ["--git-dir", fx.remote, "rev-parse", "--verify", "-q", `refs/heads/${ref}`]);
}

function commitFile(fx, file, content, message) {
  writeFileSync(path.join(fx.work, file), content);
  gitOk(fx, ["add", file]);
  gitOk(fx, ["commit", "-m", message]);
  return head(fx);
}

/** Rewrite a branch tip the way a squash-merge or rebase does: same history, different SHA. */
function rewriteTip(fx, ref, message) {
  gitOk(fx, ["checkout", ref]);
  const marker = path.join(fx.work, `rewrite-${ref.replace(/[/\s]/g, "_")}.txt`);
  writeFileSync(marker, `${message}\n`);
  // Stage ONLY the marker. `git add --all` would also stage the fixture's own copy of
  // scripts/lan-backup.sh - it lives inside the work repo - and then checking another branch
  // back would delete that copy from the tree and every later run in the case.
  gitOk(fx, ["add", "--", path.relative(fx.work, marker)]);
  gitOk(fx, ["commit", "--amend", "-m", message]);
  return head(fx, ref);
}

/**
 * A second clone that advances a ref on the bare remote without the work repo seeing the
 * object - the shape a server-only commit or another writer's push leaves behind.
 */
function pushFromSecondClone(fx, ref, message) {
  const other = path.join(fx.root, `other-${ref.replace(/[/\s]/g, "_")}`);
  gitOk(fx, ["clone", fx.remote, other], fx.root);
  gitOk(fx, ["config", "user.email", "second-clone@example.invalid"], other);
  gitOk(fx, ["config", "user.name", "second clone"], other);
  gitOk(fx, ["config", "commit.gpgsign", "false"], other);
  gitOk(fx, ["checkout", "-B", ref, ...(remoteTip(fx, ref) ? [remoteTip(fx, ref)] : [])], other);
  writeFileSync(path.join(other, `other-${ref.replace(/[/\s]/g, "_")}.txt`), `${message}\n`);
  gitOk(fx, ["add", "--all"], other);
  gitOk(fx, ["commit", "-m", message], other);
  gitOk(fx, ["push", fx.remote, `HEAD:refs/heads/${ref}`], other);
  return { other, tip: gitRead(fx, ["rev-parse", "HEAD"], other) };
}

/**
 * A remote `update` hook that refuses ONE named ref - OneDev branch protection, modeled
 * where it actually lives. Pass `""` to remove it.
 */
function protectRemoteRef(fx, ref) {
  const hook = path.join(fx.remote, "hooks", "update");
  if (!ref) {
    rmSync(hook, { force: true });
    return;
  }
  writeFileSync(hook, `#!/bin/sh\ncase "$1" in ${ref}) exit 1 ;; esac\nexit 0\n`);
  chmodSync(hook, 0o755);
}

function run(fx, args, extraEnv = {}) {
  const spawned = spawnSync("bash", [fx.script, ...args], {
    cwd: fx.root,
    encoding: "utf8",
    env: {
      ...fx.env,
      LAN_BACKUP_REPO: fx.work,
      LAN_BACKUP_REMOTE: "lan",
      LAN_BACKUP_URL: fx.remote,
      LAN_BACKUP_LOG: fx.log,
      LAN_BACKUP_LOCK: fx.lock,
      ...extraEnv,
    },
  });
  const log = existsSync(fx.log) ? readFileSync(fx.log, "utf8") : "";
  return { status: spawned.status, stdout: spawned.stdout, stderr: spawned.stderr, log };
}

function lastResultLine(log) {
  const lines = log.split("\n").filter((line) => /RESULT=\S+/.test(line));
  return lines.at(-1) ?? "";
}

function checkLine(log) {
  return log.split("\n").filter((line) => /\bcheck mode=/.test(line)).at(-1) ?? "";
}

function logLines(log, needle) {
  return log.split("\n").filter((line) => line.includes(needle));
}

/** Commit through the managed hooks; returns the commit exit status plus git's own output. */
function commitThroughHooks(fx, file, content, message, extraEnv = {}) {
  writeFileSync(path.join(fx.work, file), content);
  gitOk(fx, ["add", file]);
  const spawned = spawnSync("git", ["commit", "-m", message], {
    cwd: fx.work,
    encoding: "utf8",
    env: {
      ...fx.env,
      LAN_BACKUP_REPO: fx.work,
      LAN_BACKUP_REMOTE: "lan",
      LAN_BACKUP_URL: fx.remote,
      LAN_BACKUP_LOG: fx.log,
      LAN_BACKUP_LOCK: fx.lock,
      ...extraEnv,
    },
  });
  return { status: spawned.status, stdout: spawned.stdout, stderr: spawned.stderr };
}

function resultFields(log) {
  const line = lastResultLine(log);
  const fields = new Map();
  for (const token of line.split(/\s+/).slice(1)) {
    const [key, value] = token.split("=");
    if (value !== undefined) fields.set(key, value);
  }
  return { line, value: (line.match(/RESULT=(\S+)/) ?? [])[1] ?? "", fields };
}

/** Refs the remote refused to move: the exact git line an operator sees in the log. */
function rejectedRefs(log) {
  return log
    .split("\n")
    .map((line) => line.match(/!\s+\[rejected\]\s+(\S+)\s*->/))
    .filter(Boolean)
    .map((match) => match[1]);
}

/**
 * Wait for a detached child's own RESULT line, bounded. A detached run reports nothing to its
 * parent, so its log line is the only observable - reading it is the assertion, and the deadline
 * is what keeps a lost child a failure instead of a hang.
 */
function waitForDetachedResult(fx, priorLength = 0) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const log = existsSync(fx.log) ? readFileSync(fx.log, "utf8") : "";
    const delta = log.slice(priorLength);
    if (/RESULT=\S+/.test(delta) || Date.now() > deadline) return delta;
    spawnSync("sleep", ["0.05"]);
  }
}

test("A rewritten local main is delivered instead of being refused forever", (t) => {
  const fx = setup(t, "rewritten-main");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");

  const first = run(fx, ["--always"]);
  assert.equal(first.status, 0, `first delivery should succeed, log:\n${first.log}`);
  assert.equal(remoteTip(fx, "main"), head(fx), "the initial main delivery must reach the remote");

  const rewritten = rewriteTip(fx, "main", "seed: rewritten main");
  assert.notEqual(rewritten, remoteTip(fx, "main"), "the rewrite must actually move the local tip");
  assert.equal(
    spawnSync("git", ["merge-base", "--is-ancestor", remoteTip(fx, "main"), rewritten], {
      cwd: fx.work,
      env: fx.env,
    }).status,
    1,
    "the premise of the defect: the remote tip must not be an ancestor of local main",
  );

  const second = run(fx, ["--always"]);
  assert.equal(second.status, 0, `a rewritten main must still be delivered, log:\n${second.log}`);
  const result = resultFields(second.log);
  assert.equal(result.value, "ok", `result line: ${result.line}`);
  assert.equal(result.fields.get("main_ok"), "1", `result line: ${result.line}`);
  assert.equal(remoteTip(fx, "main"), rewritten, "remote refs/heads/main must equal the rewritten local main");
});

test("B a fast-forward and a new branch reach the remote, read healthy, and stay unforced", (t) => {
  const fx = setup(t, "fast-forward");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");

  const advanced = commitFile(fx, "seed.txt", "seed\nadvanced\n", "seed: advance main");
  gitOk(fx, ["branch", "feature/new-thing"]);

  const pushed = run(fx, []);
  assert.equal(pushed.status, 0, `a plain fast-forward must still be delivered, log:\n${pushed.log}`);
  const result = resultFields(pushed.log);
  assert.equal(result.value, "ok", `result line: ${result.line}`);
  assert.equal(result.fields.get("main_ok"), "1", `result line: ${result.line}`);
  assert.equal(result.fields.get("main_lag"), "0", `a delivered main reads zero lag: ${result.line}`);
  assert.equal(result.fields.get("skipped_rewrite"), "0", `nothing was rewritten here: ${result.line}`);
  assert.equal(result.fields.get("forced"), "0", `a fast-forward must never be forced: ${result.line}`);
  assert.deepEqual(logLines(pushed.log, "push forced main"), [], "no forced update line may name main");
  assert.equal(remoteTip(fx, "main"), advanced, "main must be delivered");
  assert.equal(remoteTip(fx, "feature/new-thing"), head(fx, "feature/new-thing"), "a brand-new ref must be delivered");

  const again = run(fx, []);
  assert.equal(again.status, 0, `an idempotent re-run must stay green, log:\n${again.log}`);
  const second = resultFields(again.log);
  assert.equal(second.value, "in-sync", `the second run has nothing to deliver: ${second.line}`);
  for (const [key, want] of [
    ["main_ok", "1"],
    ["main_lag", "0"],
    ["drifted_branches", "0"],
    ["skipped_rewrite", "0"],
  ]) {
    assert.equal(second.fields.get(key), want, `the in-sync line reports the healthy values: ${second.line}`);
  }
});

test("C a rewritten non-main branch is skipped, counted, and its remote copy is never clobbered", (t) => {
  const fx = setup(t, "skip-rewrite");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  gitOk(fx, ["branch", "topic"]);
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");
  const keptTopic = remoteTip(fx, "topic");
  assert.ok(keptTopic, "the fixture must start with topic delivered");

  rewriteTip(fx, "topic", "seed: topic rewritten locally");
  assert.notEqual(head(fx, "topic"), keptTopic, "the local rewrite must move the topic tip");

  const pushed = run(fx, []);
  assert.equal(pushed.status, 0, `a skipped non-main rewrite is not a failure, log:\n${pushed.log}`);
  const result = resultFields(pushed.log);
  assert.equal(result.value, "ok", `main was delivered, so the run is ok: ${result.line}`);
  assert.equal(result.fields.get("main_ok"), "1", `result line: ${result.line}`);
  assert.equal(result.fields.get("skipped_rewrite"), "1", `the rewrite must be counted: ${result.line}`);
  assert.equal(remoteTip(fx, "topic"), keptTopic, "the remote copy of a non-allowlisted rewrite must survive untouched");
  const skip = logLines(pushed.log, "skip rewrite topic");
  assert.equal(skip.length, 1, `the skip must be named on its own line: ${pushed.log}`);
  assert.match(skip[0], /reason=not-allowlisted/, `the skip must name its policy reason: ${skip[0]}`);
  assert.ok(
    rejectedRefs(pushed.log).includes("topic"),
    "the bulk push keeps reporting the ref it could not deliver — it must not be weakened into lying",
  );
});

test("D the allowlist opts a non-main rewrite in and the forced line names what it destroyed", (t) => {
  const fx = setup(t, "allowlist");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  gitOk(fx, ["branch", "fusion/rufu-713"]);
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");
  const keptTip = remoteTip(fx, "fusion/rufu-713");

  const rewritten = rewriteTip(fx, "fusion/rufu-713", "seed: task branch rewritten by squash");

  const refused = run(fx, []);
  assert.equal(remoteTip(fx, "fusion/rufu-713"), keptTip, "with no allowlist the rewrite stays refused");
  assert.equal(resultFields(refused.log).fields.get("skipped_rewrite"), "1", `result line: ${resultFields(refused.log).line}`);

  const opted = run(fx, [], { LAN_BACKUP_REWRITE_ALLOW: "fusion/*, topic" });
  const result = resultFields(opted.log);
  assert.equal(opted.status, 0, `an opted-in rewrite must be deliverable, log:\n${opted.log}`);
  assert.equal(result.fields.get("forced"), "1", `the allowlisted rewrite must be forced: ${result.line}`);
  assert.equal(result.fields.get("skipped_rewrite"), "0", `nothing is skipped once allowed: ${result.line}`);
  assert.equal(remoteTip(fx, "fusion/rufu-713"), rewritten, "the glob must match a slash-bearing branch name");
  const forced = logLines(opted.log, "push forced fusion/rufu-713");
  assert.equal(forced.length, 1, `the destructive act must be logged once: ${opted.log}`);
  assert.match(forced[0], new RegExp(`old_tip=${keptTip}\\b`), `the old tip must be named: ${forced[0]}`);
  assert.match(forced[0], new RegExp(`new_tip=${rewritten}\\b`), `the new tip must be named: ${forced[0]}`);
  assert.match(forced[0], /\bdiscarded=\d+\b/, `the discarded commit count must be a number here: ${forced[0]}`);
});

test("E main is lease-forced even when the remote tip is an object this repo has never seen", (t) => {
  const fx = setup(t, "unseen-remote-tip");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");

  // Another writer advances the remote copy with a commit the work repo never fetched:
  // a squash-push from elsewhere, or a server-side commit. Its object is absent here, so
  // neither the lag nor the discarded count is computable — and main must still be healed.
  const stranger = pushFromSecondClone(fx, "main", "other writer: rewritten in place");
  assert.ok(stranger.tip, "the second clone must report the remote tip it wrote");
  assert.equal(
    spawnSync("git", ["cat-file", "-e", `${stranger.tip}^{commit}`], { cwd: fx.work, env: fx.env }).status,
    128,
    "the premise: the remote tip object must NOT exist in this repository",
  );

  const pushed = run(fx, []);
  const result = resultFields(pushed.log);
  assert.equal(pushed.status, 0, `main must be delivered despite the unseen object, log:\n${pushed.log}`);
  assert.equal(result.value, "ok", `result line: ${result.line}`);
  assert.equal(result.fields.get("main_ok"), "1", `result line: ${result.line}`);
  assert.match(checkLine(pushed.log), /main_lag=unknown/, `an uncomputable lag reads unknown, never a guessed 0: ${checkLine(pushed.log)}`);
  assert.match(
    logLines(pushed.log, "push forced main").join("\n"),
    /\bdiscarded=unknown\b/,
    `an uncomputable discard count reads unknown: ${pushed.log}`,
  );
  assert.equal(remoteTip(fx, "main"), head(fx), "the remote must end up holding this checkout's main");
});

test("F a server that refuses main fails the run loudly without blocking the other refs", (t) => {
  const fx = setup(t, "protected-ref");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");
  const protectedTip = remoteTip(fx, "main");

  // OneDev branch protection, emulated exactly where it lives: the remote's own update hook.
  const hook = path.join(fx.remote, "hooks", "update");
  writeFileSync(hook, '#!/bin/sh\ncase "$1" in refs/heads/main) exit 1 ;; esac\nexit 0\n');
  chmodSync(hook, 0o755);

  rewriteTip(fx, "main", "seed: main rewritten under protection");
  gitOk(fx, ["branch", "unrelated-new"]);

  const pushed = run(fx, []);
  const result = resultFields(pushed.log);
  assert.equal(pushed.status, 1, `main undelivered must exit 1, log:\n${pushed.log}`);
  assert.equal(result.value, "partial", `result line: ${result.line}`);
  assert.equal(result.fields.get("main_ok"), "0", `result line: ${result.line}`);
  assert.equal(remoteTip(fx, "main"), protectedTip, "a refused lease must leave the remote main exactly as it was");
  assert.equal(
    remoteTip(fx, "unrelated-new"),
    head(fx, "unrelated-new"),
    "one protected ref must not cost the run every other ref it could deliver",
  );
  const failed = logLines(pushed.log, "push forced main FAILED");
  assert.equal(failed.length, 1, `the refusal must be named on its own line: ${pushed.log}`);
  assert.match(failed[0], /reason=(refused|stale-lease)/, `the refusal must carry a fixed reason: ${failed[0]}`);
});

test("G a managed hook never fails a commit when the backup target is unreachable", (t) => {
  const fx = setup(t, "hook-nonblocking");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  const installed = run(fx, ["--install-hooks"]);
  assert.equal(installed.status, 0, `installing hooks must succeed, stderr:\n${installed.stderr}`);
  for (const hook of ["post-commit", "post-merge", "post-rewrite"]) {
    const body = readFileSync(path.join(fx.work, ".git", "hooks", hook), "utf8");
    assert.match(body, /lan-backup:managed-hook/, `${hook} must be marked as managed`);
  }

  // A closed local port: the transport refuses it immediately, so this is the shape of
  // "the machine is off the LAN" that a commit has to survive.
  const committed = commitThroughHooks(fx, "hooked.txt", "hooked\n", "seed: commit through the hook", {
    LAN_BACKUP_URL: "http://127.0.0.1:9/fusion.git",
  });
  assert.equal(committed.status, 0, `a dead backup target must not fail a commit: ${committed.stderr}`);
  assert.notEqual(remoteTip(fx, "main"), head(fx), "nothing was delivered — the point is that the commit survived");
});

test("H the push body never prunes, never goes atomic, and never forces without a lease", () => {
  // A code-construct guard, not a prose check: comments may name the forbidden flags to
  // explain them, so the scan runs over the executable lines only.
  const body = readFileSync(SCRIPT, "utf8")
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  assert.doesNotMatch(body, /--prune|--delete|--atomic/, "the backup lane must never destroy a remote ref");
  const forceFlags = body.match(/--force[A-Za-z-]*/g) ?? [];
  assert.ok(forceFlags.length > 0, "the lease pass must exist at all");
  for (const flag of forceFlags) {
    assert.equal(flag, "--force-with-lease", `a bare --force would clobber a concurrent writer: ${flag}`);
  }
  assert.match(
    body,
    /--force-with-lease="refs\/heads\/\$name:\$remote_sha"/,
    "every forced push must bind its lease to the tip this same run measured",
  );
  const pushLines = body.split("\n").filter((line) => line.includes("git push"));
  assert.ok(pushLines.length >= 2, `both push passes must exist: ${pushLines.join(" | ")}`);
  for (const line of pushLines) {
    assert.match(line, /"\$REMOTE"|\$REMOTE/, `pushes go to the configured backup remote only: ${line}`);
    assert.doesNotMatch(line, /origin|github/i, `the GitHub remote is never a push target: ${line}`);
  }
});

test("I every rewrite in one run is reached, not only the first one", (t) => {
  // The plan is a file the loop reads line by line, and `git push` is a program that could
  // in principle read stdin too. Single-rewrite cases (D) cannot tell "the loop ran once and
  // stopped" from "there was only one ref to push", so the whole shape of the pass-2 loop was
  // untested past its first iteration. Three allowlisted rewrites assert that every planned
  // ref is actually reached; a swallowed plan line would drop the ones after it silently.
  const fx = setup(t, "multi-rewrite");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  for (const name of ["topic/one", "topic/two", "topic/three"]) gitOk(fx, ["branch", name]);
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");

  for (const name of ["topic/one", "topic/two", "topic/three"]) rewriteTip(fx, name, `${name}: rewritten`);
  gitOk(fx, ["checkout", "main"]);

  const opted = run(fx, [], { LAN_BACKUP_REWRITE_ALLOW: "topic/*" });
  const result = resultFields(opted.log);
  assert.equal(opted.status, 0, `an opted-in rewrite must be deliverable, log:\n${opted.log}`);
  assert.equal(result.fields.get("skipped_rewrite"), "0", `the glob must cover all three: ${result.line}`);
  assert.equal(result.fields.get("forced"), "3", `every planned rewrite must be pushed: ${result.line}\n${opted.log}`);
  for (const name of ["topic/one", "topic/two", "topic/three"]) {
    assert.equal(logLines(opted.log, `push forced ${name}`).length, 1, `${name} must be forced exactly once`);
  }
});

test("J an empty remote is seen as drift and the first auto run backs everything up", (t) => {
  // The remote-ref snapshot is legitimately EMPTY for a backup target that has nothing on it
  // yet - the first run against a fresh server. An awk join that tells its two inputs apart
  // with `NR == FNR` reads an empty first file as if the local refs WERE the remote side, so
  // every branch looks in sync, `drifted_branches=0`, and the auto run exits `in-sync` having
  // delivered nothing: a backup that silently never starts.
  const fx = setup(t, "empty-remote");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  gitOk(fx, ["branch", "feature/kept"]);

  const first = run(fx, []);
  assert.equal(first.status, 0, `a healthy first backup must succeed, log:\n${first.log}`);
  assert.doesNotMatch(lastResultLine(first.log), /RESULT=in-sync/, `an empty remote is not in sync: ${lastResultLine(first.log)}`);
  assert.equal(resultFields(first.log).fields.get("drifted_branches"), "2", `both local branches are drift: ${lastResultLine(first.log)}`);
  assert.equal(remoteTip(fx, "main"), head(fx), "main must be delivered by the first auto run");
  assert.equal(remoteTip(fx, "feature/kept"), head(fx, "feature/kept"), "a new branch must be delivered too");

  const second = run(fx, []);
  assert.equal(lastResultLine(second.log).split(" ")[1], "RESULT=in-sync", `the follow-up run has nothing to send: ${lastResultLine(second.log)}`);
});

test("L only-main is triggered by main, not by permanently-undeliverable refs", (t) => {
  // drift is now measured over every ref in every mode, so it must not double as the TRIGGER
  // in main mode: a box holding skipped rewrites has permanently non-zero drift, and keying the
  // trigger off it would drag every hook-spawned `--only-main` run through the bulk push. This
  // case pins the two halves of the separation: main delivered + other drift => no push at all,
  // and main undelivered => the run pushes everything it always pushed.
  const fx = setup(t, "only-main-trigger");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  gitOk(fx, ["branch", "topic"]);
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");

  rewriteTip(fx, "topic", "seed: topic rewritten and not allowlisted");
  gitOk(fx, ["checkout", "main"]);

  const beforeIdle = readFileSync(fx.log, "utf8");
  const idle = run(fx, ["--only-main"]);
  const idleResult = resultFields(idle.log);
  assert.equal(idle.status, 0, `main is delivered, so an undeliverable non-main rewrite is not this run's failure, log:\n${idle.log}`);
  assert.equal(idleResult.value, "in-sync", `main mode asks about main, not about the whole board: ${idleResult.line}`);
  assert.equal(idleResult.fields.get("main_ok"), "1", `result line: ${idleResult.line}`);
  assert.equal(idleResult.fields.get("drifted_branches"), "1", `the undeliverable ref is still counted honestly: ${idleResult.line}`);
  const idleDelta = idle.log.slice(beforeIdle.length);
  assert.deepEqual(logLines(idleDelta, "push --all"), [], `a run with nothing to deliver must touch no push at all:\n${idleDelta}`);

  const rewritten = rewriteTip(fx, "main", "seed: main rewritten while topic stays skipped");
  gitOk(fx, ["branch", "brand-new"]);
  const beforeWork = readFileSync(fx.log, "utf8");
  const worked = run(fx, ["--only-main"]);
  const workedResult = resultFields(worked.log);
  assert.equal(worked.status, 0, `main mode must still deliver a rewritten main, log:\n${worked.log}`);
  assert.equal(workedResult.fields.get("main_ok"), "1", `result line: ${workedResult.line}`);
  assert.equal(remoteTip(fx, "main"), rewritten, "the rewritten main must reach the remote from an only-main run");
  assert.equal(
    remoteTip(fx, "brand-new"),
    head(fx, "brand-new"),
    "once triggered, only-main still pushes every ref — the scope it has always had",
  );
  assert.ok(
    logLines(worked.log.slice(beforeWork.length), "push --all").length > 0,
    "a triggered run must run the bulk push",
  );
});

test("M a detached run re-executes the file it was invoked as, not a same-named file in the repo", (t) => {
  // The body `cd`s into LAN_BACKUP_REPO and then starts its detached child as `bash "$0"`, so a
  // RELATIVE invocation resolves $0 inside the repo rather than next to the invoked file. Measured
  // on the real box while verifying this card: `./scripts/lan-backup.sh --only-main --detach`,
  // started from this card's worktree, logged the RESULT line of the PRIMARY checkout's older
  // revision - an obsolete alarm contract written by a newer tool, and the run looked healthy.
  // The managed hooks pass an absolute path and were never affected; what this pins is that the
  // detached child runs the bytes the caller invoked, because that child owns the only alarm a
  // detached run has.
  const fx = setup(t, "detach-relative-self");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");

  // Invoke a copy that lives OUTSIDE the repo, by a relative path, while the repo holds a
  // DIFFERENT script at that same relative path. A child that resolves $0 against the repo runs
  // the decoy and prints whatever the decoy prints, which is not this file's alarm contract.
  const outer = path.join(fx.root, "outer");
  mkdirSync(path.join(outer, "scripts"), { recursive: true });
  const invoked = path.join(outer, "scripts", "lan-backup.sh");
  copyFileSync(SCRIPT, invoked);
  chmodSync(invoked, 0o755);
  writeFileSync(
    fx.script,
    "#!/usr/bin/env bash\nprintf '%s RESULT=decoy-ran\\n' marker >>\"$LAN_BACKUP_LOG\"\nexit 0\n",
  );
  chmodSync(fx.script, 0o755);

  const spawned = spawnSync("bash", ["scripts/lan-backup.sh", "--only-main", "--detach"], {
    cwd: outer,
    encoding: "utf8",
    env: {
      ...fx.env,
      LAN_BACKUP_REPO: fx.work,
      LAN_BACKUP_REMOTE: "lan",
      LAN_BACKUP_URL: fx.remote,
      LAN_BACKUP_LOG: fx.log,
      LAN_BACKUP_LOCK: fx.lock,
    },
  });
  assert.equal(spawned.status, 0, `a detached parent must return at once, stderr:\n${spawned.stderr}`);

  const delta = waitForDetachedResult(fx);
  assert.ok(delta.length > 0, "the detached child must write its own log line");
  assert.ok(!delta.includes("decoy-ran"), `the child must not run the repo's same-named copy:\n${delta}`);
  const result = resultFields(delta);
  assert.match(result.line, /RESULT=\S+ mode=/, `the child must write the current alarm contract:\n${delta}`);
  assert.equal(result.value, "ok", `a fresh remote must be seeded by the detached run: ${result.line}`);
  assert.equal(result.fields.get("main_ok"), "1", `result line: ${result.line}`);
  assert.equal(remoteTip(fx, "main"), head(fx), "the detached run must still deliver main");
});

test("K a refusal on the first planned rewrite does not cost the run the later ones", (t) => {
  // Case I proves the SUCCESS arm of the pass-2 loop reaches every planned ref. Nothing covered
  // the FAILURE arm with more than one ref in the plan: the refusal path calls out to git again
  // (to name WHY a lease was refused) and then has to keep walking the plan. If it aborted, or
  // if that call consumed the loop's stdin, every ref queued behind a protected branch would be
  // dropped silently while the run still reported a tidy `forced_failed=1`. Measured: the
  // `</dev/null` on that call is defensive (case K stays green without it on git 2.56) - what
  // this case pins is the arm's behavior, which had no coverage at all before.
  const fx = setup(t, "refusal-then-rest");
  commitFile(fx, "seed.txt", "seed\n", "seed: initial main");
  for (const name of ["topic/aaa", "topic/zzz"]) gitOk(fx, ["branch", name]);
  assert.equal(run(fx, ["--always"]).status, 0, "the initial delivery must succeed");

  // `topic/aaa` sorts before `topic/zzz`, so the protected ref is the FIRST plan line and
  // `topic/zzz` is the one at risk of being swallowed by the failure arm.
  protectRemoteRef(fx, "refs/heads/topic/aaa");
  for (const name of ["topic/aaa", "topic/zzz"]) rewriteTip(fx, name, `${name}: rewritten`);
  gitOk(fx, ["checkout", "main"]);
  const blockedTip = remoteTip(fx, "topic/aaa");

  const opted = run(fx, [], { LAN_BACKUP_REWRITE_ALLOW: "topic/*" });
  const result = resultFields(opted.log);
  assert.equal(logLines(opted.log, "push forced topic/aaa FAILED").length, 1, `the refusal must be reported: ${opted.log}`);
  assert.equal(remoteTip(fx, "topic/aaa"), blockedTip, "a refused ref keeps its remote value");
  assert.equal(remoteTip(fx, "topic/zzz"), head(fx, "topic/zzz"), "the ref planned AFTER a refusal must still be delivered");
  assert.equal(result.fields.get("forced"), "1", `the later rewrite must be counted as forced: ${result.line}`);
  assert.equal(result.fields.get("forced_failed"), "1", `the refusal must be counted: ${result.line}`);
  assert.equal(opted.status, 0, `a non-main refusal never fails the run, log:\n${opted.log}`);
});
