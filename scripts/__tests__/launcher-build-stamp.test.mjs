import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  FUSION_BUILD_STAMP_MARKER,
  LAUNCHER_STALE_BUNDLE_STAMP_CLASS,
  evaluateLauncherBuildStamp,
  isQuietCliArgv,
  resolveLauncherWorkspaceRoot,
} from "../../packages/cli/launcher-build-stamp.mjs";

/*
FNXC:BuildSourceStamp 2026-12-17-12:52 (RUFU-1184):
Symptom Verification fixture lane (AC1/AC2/AC3/AC4). A fake Fusion workspace root gets the REAL
packages/cli/bin.mjs and launcher-build-stamp.mjs copied in, a fake dist/bin.js stamped to commit
A, and a counting fake `git` on PATH answering `rev-parse HEAD` with commit B. The drift run must
still execute the entry, exit 0, and print ONE stderr line carrying the class token, BOTH 40-hex
stamps, and the remedy word - asserted on those, never on the sentence's prose. Every silence
mirror (fresh stamp, no .git, no marker, null commit, git timeout) is part of the same gate: the
notice must not be spray, and a published install must pay nothing.
*/

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);

function stampLine(commit) {
  return `/* ${FUSION_BUILD_STAMP_MARKER} sourceCommit=${commit} builtAt=2026-12-17T00:00:00.000Z */`;
}

function createFakeCheckout({ stamp = SHA_A, entry = "stamped", withGitDir = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "fn-1184-launcher-"));
  writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
  writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "fusion-workspace", private: true }, null, 2));
  if (withGitDir) mkdirSync(path.join(root, ".git"), { recursive: true });

  const cliDir = path.join(root, "packages", "cli");
  mkdirSync(path.join(cliDir, "dist"), { recursive: true });
  copyFileSync(path.join(repoRoot, "packages", "cli", "bin.mjs"), path.join(cliDir, "bin.mjs"));
  copyFileSync(
    path.join(repoRoot, "packages", "cli", "launcher-build-stamp.mjs"),
    path.join(cliDir, "launcher-build-stamp.mjs"),
  );

  const body = entry === "stamped" ? `${stampLine(stamp)}\n` : entry === "null-commit" ? `${stampLine("null")}\n` : "";
  writeFileSync(path.join(cliDir, "dist", "bin.js"), `${body}console.log("ENTRY-RAN");\n`);
  writeFileSync(path.join(cliDir, "dist", "skills-get-bin.js"), `${body}console.log("SKILLS-GET-RAN");\n`);

  // Counting fake git: every invocation appends its args to GIT_LOG, then answers per FAKE_GIT_MODE.
  const fakeBin = path.join(root, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const gitLog = path.join(root, "git-invocations.log");
  const gitScript = path.join(fakeBin, "git");
  writeFileSync(
    gitScript,
    [
      "#!/bin/sh",
      'echo "$*" >> "$GIT_LOG"',
      'case "$FAKE_GIT_MODE" in',
      "  timeout) sleep 5 ;;",
      "  fail) exit 1 ;;",
      "  garbage) echo not-a-sha ;;",
      '  *) echo "$FAKE_HEAD_SHA" ;;',
      "esac",
      "",
    ].join("\n"),
  );
  chmodSync(gitScript, 0o755);

  return { root, fakeBin, gitLog, cliDir };
}

function runCli(fixture, args, { headCommit = SHA_B, gitMode = "answer" } = {}) {
  const env = {
    ...process.env,
    PATH: `${fixture.fakeBin}:${process.env.PATH}`,
    GIT_LOG: fixture.gitLog,
    FAKE_HEAD_SHA: headCommit,
    FAKE_GIT_MODE: gitMode,
  };
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(fixture.cliDir, "bin.mjs"), ...args], {
    cwd: fixture.root,
    env,
    encoding: "utf8",
    timeout: 20_000,
  });
  return { ...result, elapsedMs: Date.now() - started };
}

function gitCalls(fixture) {
  if (!existsSync(fixture.gitLog)) return [];
  return readFileSync(fixture.gitLog, "utf8").split("\n").filter((line) => line.length > 0);
}

function snapshotTree(dir) {
  const entries = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "fake-bin") continue; // the harness owns it, the probe must not write there
      entries.push(`${entry.name}/`);
      entries.push(...snapshotTree(full).map((child) => `${entry.name}/${child}`));
    } else {
      entries.push(entry.name);
    }
  }
  return entries.sort();
}

const QUIET_ARGS = [["--version"], ["-v"], ["--help"], ["-h"]];

test("drift: stale stamp prints the class token, both shas, and pnpm build; entry still runs", () => {
  const fixture = createFakeCheckout({ stamp: SHA_A });
  try {
    const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B });
    assert.equal(result.status, 0, "the notice is advisory: the entry must still run (D2)");
    assert.match(result.stdout, /ENTRY-RAN/);
    assert.ok(result.stderr.includes(LAUNCHER_STALE_BUNDLE_STAMP_CLASS), "class token");
    assert.ok(result.stderr.includes(SHA_A), "expected-in-bundle stamp");
    assert.ok(result.stderr.includes(SHA_B), "actual live HEAD stamp");
    assert.ok(result.stderr.includes("pnpm build"), "the named remedy");
    // AC3 mechanical proof: exactly ONE git spawn for the whole invocation.
    assert.deepEqual(gitCalls(fixture), ["rev-parse HEAD"]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("fresh stamp is silent", () => {
  const fixture = createFakeCheckout({ stamp: SHA_A });
  try {
    const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_A });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /ENTRY-RAN/);
    assert.equal(result.stderr, "");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("published install (no .git) is silent AND spawns zero git", () => {
  const fixture = createFakeCheckout({ stamp: SHA_A, withGitDir: false });
  try {
    const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /ENTRY-RAN/);
    assert.equal(result.stderr, "");
    assert.deepEqual(gitCalls(fixture), [], "the probe must not spawn git without a .git (AC2)");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("un-stamped bundle is silent and spawns zero git", () => {
  const fixture = createFakeCheckout({ entry: "plain" });
  try {
    const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /ENTRY-RAN/);
    assert.equal(result.stderr, "");
    assert.deepEqual(gitCalls(fixture), [], "unprovable provenance is silence (D3)");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("sourceCommit=null stamp is silent and spawns zero git (D4)", () => {
  const fixture = createFakeCheckout({ entry: "null-commit" });
  try {
    const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B });
    assert.equal(result.status, 0);
    assert.equal(result.stderr, "");
    assert.deepEqual(gitCalls(fixture), [], "a recorded null commit is never compared against HEAD");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("git failure and garbage answers are silent", () => {
  for (const gitMode of ["fail", "garbage"]) {
    const fixture = createFakeCheckout({ stamp: SHA_A });
    try {
      const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B, gitMode });
      assert.equal(result.status, 0);
      assert.match(result.stdout, /ENTRY-RAN/);
      assert.equal(result.stderr, "");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  }
});

test("git timeout stays silent, runs the entry, and returns inside the bound", () => {
  const fixture = createFakeCheckout({ stamp: SHA_A });
  try {
    const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B, gitMode: "timeout" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /ENTRY-RAN/);
    assert.equal(result.stderr, "");
    // The fake git sleeps 5s; the probe's own bound is 2s, so the run must not wait it out.
    assert.ok(result.elapsedMs < 4_500, `run waited ${result.elapsedMs}ms; the 2s bound must hold`);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

for (const args of QUIET_ARGS) {
  test(`quiet path ${args.join(" ")} spawns zero git`, () => {
    const fixture = createFakeCheckout({ stamp: SHA_A });
    try {
      const result = runCli(fixture, args, { headCommit: SHA_B });
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");
      assert.deepEqual(gitCalls(fixture), [], "D6: quiet flags skip the probe entirely");
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });
}

test("skills-get branch still selects dist/skills-get-bin.js and the probe covers it", () => {
  const fixture = createFakeCheckout({ stamp: SHA_A });
  try {
    const result = runCli(fixture, ["skills", "get", "some-skill"], { headCommit: SHA_B });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /SKILLS-GET-RAN/);
    assert.ok(result.stderr.includes(LAUNCHER_STALE_BUNDLE_STAMP_CLASS), "stderr is invisible to stdout consumers");
    assert.deepEqual(gitCalls(fixture), ["rev-parse HEAD"]);
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("missing bundle keeps the byte-identical refusal and exit 1", () => {
  const fixture = createFakeCheckout({ stamp: SHA_A });
  try {
    rmSync(path.join(fixture.cliDir, "dist", "bin.js"));
    const result = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B });
    assert.equal(result.status, 1);
    assert.ok(
      result.stderr.includes(
        `Fusion CLI build output is missing at ${path.join(fixture.cliDir, "dist", "bin.js")}. Run \`pnpm build\` before invoking this source checkout.`,
      ),
      "the existing refusal text is untouched (AC4)",
    );
    assert.deepEqual(gitCalls(fixture), [], "the refusal happens before the probe");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("the notice does not self-erase: two drift runs both print and create no new file", () => {
  const fixture = createFakeCheckout({ stamp: SHA_A });
  try {
    const first = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B });
    const treeAfterFirst = snapshotTree(fixture.root);
    const second = runCli(fixture, ["task", "show", "RUFU-1144"], { headCommit: SHA_B });
    const treeAfterSecond = snapshotTree(fixture.root);

    assert.ok(first.stderr.includes(LAUNCHER_STALE_BUNDLE_STAMP_CLASS));
    assert.ok(second.stderr.includes(LAUNCHER_STALE_BUNDLE_STAMP_CLASS), "no memo, no suppression (D5)");
    assert.deepEqual(treeAfterSecond, treeAfterFirst, "the probe persists nothing (AC2 'no new file')");
  } finally {
    rmSync(fixture.root, { recursive: true, force: true });
  }
});

test("unit lane: the verdict ladder answers every silence branch without subprocesses", () => {
  const entry = "/fake/dist/bin.js";
  const root = "/fake/root";
  const stampedText = `${stampLine(SHA_A)}\nconsole.log(1);\n`;

  assert.equal(evaluateLauncherBuildStamp({ entryPath: entry, argv: ["--version"], workspaceRoot: root }).verdict, "skipped-quiet");
  assert.equal(evaluateLauncherBuildStamp({ entryPath: entry, argv: [], workspaceRoot: null, runGit: () => SHA_B }).verdict, "not-a-checkout");
  assert.equal(
    evaluateLauncherBuildStamp({ entryPath: entry, argv: [], workspaceRoot: root, readWindow: () => null }).verdict,
    "unreadable-entry",
  );
  assert.equal(
    evaluateLauncherBuildStamp({ entryPath: entry, argv: [], workspaceRoot: root, readWindow: () => "plain bundle" }).verdict,
    "no-marker",
  );
  assert.equal(
    evaluateLauncherBuildStamp({
      entryPath: entry, argv: [], workspaceRoot: root,
      readWindow: () => stampLine("null"), runGit: () => SHA_B,
    }).verdict,
    "source-commit-null",
  );
  assert.equal(
    evaluateLauncherBuildStamp({
      entryPath: entry, argv: [], workspaceRoot: root, readWindow: () => stampedText,
      gitDirExists: () => false, runGit: () => SHA_B,
    }).verdict,
    "not-a-checkout",
  );
  assert.equal(
    evaluateLauncherBuildStamp({
      entryPath: entry, argv: [], workspaceRoot: root, readWindow: () => stampedText,
      gitDirExists: () => true, runGit: () => null,
    }).verdict,
    "git-failed",
  );
  assert.deepEqual(
    evaluateLauncherBuildStamp({
      entryPath: entry, argv: [], workspaceRoot: root, readWindow: () => stampedText,
      gitDirExists: () => true, runGit: () => SHA_A,
    }),
    { verdict: "match", stampedCommit: SHA_A, headCommit: SHA_A },
  );
  assert.deepEqual(
    evaluateLauncherBuildStamp({
      entryPath: entry, argv: [], workspaceRoot: root, readWindow: () => stampedText,
      gitDirExists: () => true, runGit: () => SHA_B,
    }),
    { verdict: "drift", stampedCommit: SHA_A, headCommit: SHA_B },
  );
});

test("unit lane: ownership walk and quiet predicate mirror the launcher's own rules", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "fn-1184-root-"));
  try {
    // Unowned tree: a pnpm-workspace.yaml whose manifest is not fusion-workspace.
    writeFileSync(path.join(dir, "pnpm-workspace.yaml"), "packages: []\n");
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "some-other-project" }));
    assert.equal(resolveLauncherWorkspaceRoot(dir), null);

    // Owned tree: the exact two-marker shape the core mirror requires.
    writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "fusion-workspace" }));
    assert.equal(resolveLauncherWorkspaceRoot(dir), dir);

    assert.equal(isQuietCliArgv(["--version"]), true);
    assert.equal(isQuietCliArgv(["-v"]), true);
    assert.equal(isQuietCliArgv(["--help"]), true);
    assert.equal(isQuietCliArgv(["-h"]), true);
    assert.equal(isQuietCliArgv(["skills", "get", "x"]), false);
    assert.equal(isQuietCliArgv(["task", "show", "RUFU-1144"]), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});