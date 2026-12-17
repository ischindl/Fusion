import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import * as isolationMod from "../check-test-isolation.mjs";

const scriptPath = path.resolve("scripts/check-test-isolation.mjs");

// The script namespaces its baseline by sha1(realpath(cwd)); mirror that here so
// tests can hand-write or inspect the baseline payload directly.
function baselineFileFor(cwd) {
  const hash = createHash("sha1").update(realpath(cwd)).digest("hex").slice(0, 12);
  return path.join(tmpdir(), `.fusion-isolation-baseline-${hash}`);
}

function realpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function writeFiles(baseDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(baseDir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content ?? "x");
  }
}

function withFixture(fn) {
  const cwd = mkdtempSync(path.join(tmpdir(), "check-isolation-cwd-"));
  const home = mkdtempSync(path.join(tmpdir(), "check-isolation-home-"));
  mkdirSync(path.join(cwd, ".fusion"), { recursive: true });
  mkdirSync(path.join(home, ".fusion"), { recursive: true });
  try {
    fn({ cwd, home });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

function runScript(args, options) {
  return spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: options.cwd,
    env: { ...process.env, HOME: options.home, USERPROFILE: options.home, ...(options.env ?? {}) },
    encoding: "utf8",
  });
}

test("root isolation wrappers preserve the baseline/full-suite/after-check contract", () => {
  const scripts = JSON.parse(readFileSync(path.resolve("package.json"), "utf8")).scripts;
  assert.equal(scripts.test, "node scripts/test-changed.mjs");
  assert.equal(scripts["test:check-isolation"], "node scripts/check-test-isolation.mjs");
  assert.match(scripts["test:isolated"], /^node scripts\/check-test-isolation\.mjs --before && pnpm test:full && node scripts\/check-test-isolation\.mjs$/);
});

test("passes when baseline and current state match", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 0);
  });
});

test("fails when a tracked temp leak appears after baseline", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);
    mkdirSync(path.join(tmpdir(), "fusion-test-leak-check-script"), { recursive: true });
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /leaked temp director/i);
    rmSync(path.join(tmpdir(), "fusion-test-leak-check-script"), { recursive: true, force: true });
  });
});

test("ignores tracked temp dirs that disappear during the settle window", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);

    const transientName = `fusion-test-transient-worker-${process.pid}`;
    const transientPath = path.join(tmpdir(), transientName);
    mkdirSync(transientPath, { recursive: true });
    const cleanup = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").rmSync(process.argv[1], { recursive: true, force: true }), 100)`, transientPath], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: "ignore",
    });
    try {
      const after = runScript([], { cwd, home });
      assert.equal(after.status, 0, after.stderr || after.stdout);
    } finally {
      cleanup.kill("SIGTERM");
      rmSync(transientPath, { recursive: true, force: true });
    }
  });
});

test("ignores active fusion-test-workers roots created after baseline", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);

    const activeRoot = path.join(tmpdir(), `fusion-test-workers-active-check-${process.pid}`);
    const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: "ignore",
    });
    mkdirSync(activeRoot, { recursive: true });
    writeFileSync(path.join(activeRoot, ".fusion-test-worker-root-owner"), `${owner.pid}\n`);

    try {
      const after = runScript([], { cwd, home });
      assert.equal(after.status, 0, after.stderr || after.stdout);
    } finally {
      owner.kill("SIGTERM");
      rmSync(activeRoot, { recursive: true, force: true });
    }
  });
});

test("fails stale fusion-test-workers roots created after baseline", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);

    const staleRoot = path.join(tmpdir(), `fusion-test-workers-stale-check-${process.pid}`);
    mkdirSync(staleRoot, { recursive: true });
    writeFileSync(path.join(staleRoot, ".fusion-test-worker-root-owner"), "424242424\n");

    try {
      const after = runScript([], { cwd, home });
      assert.equal(after.status, 1);
      assert.match(after.stderr, /leaked temp director/i);
    } finally {
      rmSync(staleRoot, { recursive: true, force: true });
    }
  });
});

test("ignores leaked temp dirs whose basenames appear in FUSION_TEST_ISOLATION_IGNORE_NAMES", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);

    // Simulate a fusion-test-home-root-* dir that survived cleanup. Without the
    // env allow-list this would trip the leak guard; with it, the check passes.
    const leakedName = `fusion-test-home-root-flake-${process.pid}`;
    const leakedPath = path.join(tmpdir(), leakedName);
    mkdirSync(leakedPath, { recursive: true });
    try {
      const result = spawnSync(process.execPath, [scriptPath], {
        cwd,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          FUSION_TEST_ISOLATION_IGNORE_NAMES: leakedName,
        },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
    } finally {
      rmSync(leakedPath, { recursive: true, force: true });
    }
  });
});

test("fails when protected repo .fusion data changes after baseline", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);
    writeFileSync(path.join(cwd, ".fusion", "mutated.txt"), "x");
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /protected live \.fusion data changed/i);
  });
});

test("fails when protected HOME .fusion data changes after baseline", () => {
  withFixture(({ cwd, home }) => {
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);
    writeFileSync(path.join(home, ".fusion", "home-mutated.txt"), "x");
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /protected live \.fusion data changed/i);
  });
});

test("fails when protected .fusion existence changes after baseline", () => {
  withFixture(({ cwd, home }) => {
    rmSync(path.join(cwd, ".fusion"), { recursive: true, force: true });
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);
    mkdirSync(path.join(cwd, ".fusion"), { recursive: true });
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /protected live \.fusion data changed/i);
  });
});

// ---------------------------------------------------------------------------
// U3: --before-fast (cheap single-probe baseline). Detection must be preserved.
// ---------------------------------------------------------------------------

test("--before-fast still detects an injected temp leak (guard strength preserved)", () => {
  withFixture(({ cwd, home }) => {
    // Prime a full baseline so --before-fast has a prior unstable classification.
    assert.equal(runScript(["--before"], { cwd, home }).status, 0);
    // Fast before-pass (reuses prior classification, skips the 2s probe).
    const fast = runScript(["--before-fast"], { cwd, home });
    assert.equal(fast.status, 0);
    assert.match(fast.stdout, /Baseline recorded \(fast\)/);

    // Inject a leak after the fast baseline.
    const leak = path.join(tmpdir(), `fusion-test-leak-fast-${process.pid}`);
    mkdirSync(leak, { recursive: true });
    try {
      const after = runScript([], { cwd, home });
      assert.equal(after.status, 1, after.stdout);
      assert.match(after.stderr, /leaked temp director/i);
    } finally {
      rmSync(leak, { recursive: true, force: true });
    }
  });
});

test("--before-fast still detects a protected .fusion mutation after baseline", () => {
  withFixture(({ cwd, home }) => {
    assert.equal(runScript(["--before"], { cwd, home }).status, 0);
    assert.equal(runScript(["--before-fast"], { cwd, home }).status, 0);
    writeFileSync(path.join(cwd, ".fusion", "fast-mutated.txt"), "x");
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /protected live \.fusion data changed/i);
  });
});

test("--before-fast falls back to the full probe when no prior baseline exists", () => {
  withFixture(({ cwd, home }) => {
    // No --before has run for this cwd-namespaced baseline; --before-fast must
    // still produce a usable baseline (full path) and the after-check passes.
    const fast = runScript(["--before-fast"], { cwd, home });
    assert.equal(fast.status, 0);
    // Full fallback prints the non-fast baseline message.
    assert.match(fast.stdout, /Baseline recorded:/);
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 0);
  });
});

test("passes when HOME .fusion is externally active during baseline and check", () => {
  withFixture(({ cwd, home }) => {
    const churnScript = `
      const fs = require("node:fs");
      const path = require("node:path");
      const home = process.argv[2];
      const target = path.join(home, ".fusion", "external-churn.txt");
      let n = 0;
      const timer = setInterval(() => {
        fs.writeFileSync(target, String(n++));
      }, 120);
      setTimeout(() => {
        clearInterval(timer);
        process.exit(0);
      }, 3500);
    `;

    const churn = spawn(process.execPath, ["-e", churnScript, home], {
      cwd,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: "ignore",
    });

    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 0);

    churn.kill("SIGTERM");
    rmSync(path.join(home, ".fusion", "external-churn.txt"), { force: true });
  });
});

// ---------------------------------------------------------------------------
// RUFU-1234: bounded walk, prune allowlist, policy-versioned payload.
// Every speed lever is paired with a detection test: truncation and pruning may
// never buy silence for a real write into protected .fusion data.
// ---------------------------------------------------------------------------

test("prune-list ratchet: the closed allowlist is exact and holds no Fusion-managed basename", () => {
  const pruned = [...isolationMod.PRUNED_DIRECTORY_BASENAMES].sort();
  assert.deepEqual(pruned, [
    ".cache", ".next", ".pnpm", ".pnpm-store", ".turbo", ".venv",
    "__pycache__", "build", "dist", "node_modules", "target", "venv",
  ]);
  // Fusion-managed state must NEVER be prunable: the exclusion is a named list
  // of dependency/build-output names, not a negation and not a fleet wildcard.
  for (const managed of ["worktrees", "recovery", "tasks", "agent-memory", "logs", "scratch", "memory", "agents", "backups", "plugins"]) {
    assert.ok(!isolationMod.PRUNED_DIRECTORY_BASENAMES.has(managed), `${managed} must never enter the prune list`);
  }
  assert.equal(isolationMod.SIGNATURE_POLICY, "bounded-prune-v1");
});

test("resolveWalkBounds: test-only overrides may only LOWER a bound", () => {
  const dflt = isolationMod.resolveWalkBounds({});
  assert.equal(dflt.maxEntries, 100_000);
  assert.equal(dflt.budgetMs, 2_000);
  assert.equal(dflt.notes.length, 0);

  const lowered = isolationMod.resolveWalkBounds({ FUSION_TEST_ISOLATION_MAX_ENTRIES: "500", FUSION_TEST_ISOLATION_WALK_BUDGET_MS: "50" });
  assert.equal(lowered.maxEntries, 500);
  assert.equal(lowered.budgetMs, 50);
  assert.ok(lowered.notes.some((n) => n.level === "info" && n.message.includes("override active")));

  const raised = isolationMod.resolveWalkBounds({ FUSION_TEST_ISOLATION_MAX_ENTRIES: "999999", FUSION_TEST_ISOLATION_WALK_BUDGET_MS: "60000" });
  assert.equal(raised.maxEntries, 100_000, "a budget-raisement override is the appeasement this card removes");
  assert.equal(raised.budgetMs, 2_000);
  assert.ok(raised.notes.filter((n) => n.level === "warn").length >= 2);

  const junk = isolationMod.resolveWalkBounds({ FUSION_TEST_ISOLATION_MAX_ENTRIES: "abc" });
  assert.equal(junk.maxEntries, 100_000);
  assert.ok(junk.notes.some((n) => n.level === "warn" && n.message.includes("positive integer")));

  const zero = isolationMod.resolveWalkBounds({ FUSION_TEST_ISOLATION_WALK_BUDGET_MS: "0" });
  assert.equal(zero.budgetMs, 2_000);
});

test("compareRootSummaries: a truncated or differently-truncated pair is never evidence of stability", () => {
  const complete = (digest, count = 5) => ({ exists: true, walkState: "complete", entriesDigest: digest, entryCount: count });
  const truncEntries = (cap, digest) => ({ exists: true, walkState: "truncated-entries", entriesDigest: digest, entryCount: 2, walkLimit: { reason: "maxEntries", entries: 2, cap } });
  const truncTime = { exists: true, walkState: "truncated-time", entriesDigest: "aaa", entryCount: 2, walkLimit: { reason: "timeBudget", entries: 2, budgetMs: 2000 } };

  assert.equal(isolationMod.compareRootSummaries(complete("aaa"), complete("aaa")), "equal");
  assert.equal(isolationMod.compareRootSummaries(complete("aaa"), complete("bbb")), "changed");
  assert.equal(isolationMod.compareRootSummaries(complete("aaa"), complete("aaa", 6)), "changed", "count equality is part of the comparison");
  assert.equal(isolationMod.compareRootSummaries(complete("aaa"), { exists: false, walkState: "missing" }), "changed");
  // Same cap plus same prefix is comparable; different cap or mixed states are incomparable.
  assert.equal(isolationMod.compareRootSummaries(truncEntries(2, "aaa"), truncEntries(2, "aaa")), "equal");
  assert.equal(isolationMod.compareRootSummaries(truncEntries(2, "aaa"), truncEntries(2, "bbb")), "changed");
  assert.equal(isolationMod.compareRootSummaries(truncEntries(2, "aaa"), truncEntries(3, "aaa")), "incomparable");
  assert.equal(isolationMod.compareRootSummaries(complete("aaa"), truncEntries(2, "aaa")), "incomparable");
  // A time-truncated prefix depends on wall clock: never comparable, never stable.
  assert.equal(isolationMod.compareRootSummaries(truncTime, truncTime), "incomparable");
  assert.equal(isolationMod.compareRootSummaries(truncTime, complete("aaa")), "incomparable");
  assert.equal(isolationMod.isTruncatedWalkState("truncated-time"), true);
  assert.equal(isolationMod.isTruncatedWalkState("truncated-entries"), true);
  assert.equal(isolationMod.isTruncatedWalkState("complete"), false);
});

test("walkProtectedRoot: prunes dependency dirs, records symlinks without following, deterministic digest", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "check-isolation-walk-"));
  try {
    writeFiles(dir, {
      "a.txt": "x",
      "node_modules/pkg/i.js": "x",
      ".pnpm-store/v1/x": "x",
      "dist/b.js": "x",
      "sub/deep.txt": "x",
    });
    symlinkSync(path.join(dir, "a.txt"), path.join(dir, "link"));
    symlinkSync(path.join(dir, "ghost-target"), path.join(dir, "dangling"));
    const bounds = { maxEntries: 1_000_000, budgetMs: 60_000 };
    const first = isolationMod.walkProtectedRoot(dir, bounds);
    const second = isolationMod.walkProtectedRoot(dir, bounds);
    assert.equal(first.walkState, "complete");
    assert.equal(first.entriesDigest, second.entriesDigest, "two walks of a static tree agree byte-for-byte");
    // a.txt, link, dangling, sub, sub/deep.txt = 5; node_modules, .pnpm-store, dist pruned.
    assert.equal(first.entryCount, 5);
    assert.equal(first.exists, true);

    const missing = isolationMod.walkProtectedRoot(path.join(dir, "nope"), bounds);
    assert.equal(missing.walkState, "missing");
    assert.equal(missing.exists, false);

    const capped = isolationMod.walkProtectedRoot(dir, { maxEntries: 2, budgetMs: 60_000 });
    assert.equal(capped.walkState, "truncated-entries");
    assert.equal(capped.walkLimit.cap, 2);
    assert.equal(capped.entryCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Symptom acceptance half 1: a rogue write is still reported under truncation ---

test("truncated walk still reports a rogue shallow write under cwd .fusion", () => {
  withFixture(({ cwd, home }) => {
    writeFiles(path.join(cwd, ".fusion"), { "b.txt": "x", "c.txt": "x", "d.txt": "x" });
    const cap = { FUSION_TEST_ISOLATION_MAX_ENTRIES: "2" };
    const before = runScript(["--before"], { cwd, home, env: cap });
    assert.equal(before.status, 0);
    assert.match(before.stdout, /WARN: signature walk truncated in .*\(reason=maxEntries, entries=2, cap=2\) - detection covers the walked prefix only/);

    // Plant a rogue file that sorts INSIDE the walked prefix (depth 1).
    writeFileSync(path.join(cwd, ".fusion", "000-rogue.txt"), "x");
    const after = runScript([], { cwd, home, env: cap });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /protected live \.fusion data changed/i);
    assert.match(after.stdout, /WARN: signature walk truncated in .*reason=maxEntries/);
  });
});

test("truncated walk still reports a rogue shallow write under HOME .fusion", () => {
  withFixture(({ cwd, home }) => {
    writeFiles(path.join(home, ".fusion"), { "b.txt": "x", "c.txt": "x" });
    const cap = { FUSION_TEST_ISOLATION_MAX_ENTRIES: "2" };
    const before = runScript(["--before"], { cwd, home, env: cap });
    assert.equal(before.status, 0);
    writeFileSync(path.join(home, ".fusion", "000-home-rogue.txt"), "x");
    const after = runScript([], { cwd, home, env: cap });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /protected live \.fusion data changed/i);
  });
});

test("a write one level deeper is still reported under a forced truncation", () => {
  withFixture(({ cwd, home }) => {
    writeFiles(path.join(cwd, ".fusion"), { "adir/keep.txt": "x", "m1.txt": "x", "m2.txt": "x" });
    const cap = { FUSION_TEST_ISOLATION_MAX_ENTRIES: "2" };
    const before = runScript(["--before"], { cwd, home, env: cap });
    assert.equal(before.status, 0);
    // The planted file must sort INSIDE the walked prefix of adir (cap=2 walks
    // [adir, adir/<first entry]]); a later-sorting name would sit beyond the
    // announced truncation point, which is the bound's honest, announced limit.
    writeFileSync(path.join(cwd, ".fusion", "adir", "000-rogue.txt"), "x");
    const after = runScript([], { cwd, home, env: cap });
    assert.equal(after.status, 1);
    assert.match(after.stderr, /protected live \.fusion data changed/i);
  });
});

// --- Paired negative control: the exclusion is EXACTLY the named list ---

test("negative control: a write inside a pruned basename is never reported", () => {
  withFixture(({ cwd, home }) => {
    writeFiles(path.join(cwd, ".fusion"), {
      "base.txt": "x",
      "worktrees/fake-card/node_modules/pkg/file.txt": "x",
    });
    const before = runScript(["--before"], { cwd, home });
    assert.equal(before.status, 0);
    writeFileSync(path.join(cwd, ".fusion", "worktrees", "fake-card", "node_modules", "pkg", "file2.txt"), "x");
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 0, after.stdout + after.stderr);
    assert.match(after.stdout, /No temp leaks or live \.fusion mutations detected\./);
    // The pruned path never appears in walk-state or violation output.
    assert.ok(!after.stdout.includes("node_modules/pkg"), "pruned paths must not surface in output");
    assert.ok(!after.stderr.includes("node_modules/pkg"));

    // Repeat with the truncation override active: the prune, not the cap, excludes it.
    const cap = { FUSION_TEST_ISOLATION_MAX_ENTRIES: "2" };
    const before2 = runScript(["--before"], { cwd, home, env: cap });
    assert.equal(before2.status, 0);
    writeFileSync(path.join(cwd, ".fusion", "worktrees", "fake-card", "node_modules", "pkg", "file3.txt"), "x");
    const after2 = runScript([], { cwd, home, env: cap });
    assert.equal(after2.status, 0, after2.stdout + after2.stderr);
    assert.match(after2.stdout, /WARN: signature walk truncated in .*reason=maxEntries/, "the walk really is truncated in this control");
    assert.ok(!after2.stderr.includes("protected live .fusion data changed"));
  });
});

// --- Walk-state announcement shapes ---

test("walk-state announcements: maxEntries, timeBudget, and complete each print their own shape", () => {
  // maxEntries shape
  withFixture(({ cwd, home }) => {
    writeFiles(path.join(cwd, ".fusion"), { "b.txt": "x", "c.txt": "x", "d.txt": "x" });
    const run = runScript(["--before"], { cwd, home, env: { FUSION_TEST_ISOLATION_MAX_ENTRIES: "1" } });
    assert.equal(run.status, 0);
    assert.match(run.stdout, /\[test-isolation\] WARN: signature walk truncated in .*\(reason=maxEntries, entries=\d+, cap=1\) - detection covers the walked prefix only/);
    assert.ok(!run.stdout.includes("reason=timeBudget"));
  });
  // timeBudget shape: a wide fixture with a 1 ms budget forces the wall-clock bound.
  withFixture(({ cwd, home }) => {
    const files = {};
    for (let s = 0; s < 6; s++) {
      for (let i = 0; i < 800; i++) files[`sub${s}/f${String(i).padStart(4, "0")}.txt`] = "x";
    }
    writeFiles(path.join(cwd, ".fusion"), files);
    const run = runScript(["--before"], { cwd, home, env: { FUSION_TEST_ISOLATION_WALK_BUDGET_MS: "1" } });
    assert.equal(run.status, 0);
    assert.match(run.stdout, /\(reason=timeBudget, entries=\d+, budgetMs=1\) - detection covers the walked prefix only/);
  });
  // Complete shape: the per-root INFO line reports walkState=complete and no truncated WARN appears.
  withFixture(({ cwd, home }) => {
    writeFiles(path.join(cwd, ".fusion"), { "a.txt": "x" });
    const run = runScript(["--before"], { cwd, home });
    assert.equal(run.status, 0);
    assert.match(run.stdout, /\[test-isolation\] INFO: protected root .* walkState=complete entries=1/);
    assert.ok(!run.stdout.includes("signature walk truncated"));
  });
});

// --- Policy-versioned baseline ---

test("policy mismatch: a foreign-policy baseline skips the protected comparison but keeps the temp-leak half", () => {
  withFixture(({ cwd, home }) => {
    // Record a real baseline first so tmpNames/unstableProtectedDirs describe the
    // actual temp state; then re-label it with a foreign policy. A hand-written
    // empty tmpNames would false-fail on stale tracked temp dirs this host holds.
    assert.equal(runScript(["--before"], { cwd, home }).status, 0);
    const baselinePath = baselineFileFor(cwd);
    const stored = JSON.parse(readFileSync(baselinePath, "utf8"));
    writeFileSync(baselinePath, JSON.stringify({
      ...stored,
      policy: "foreign-policy-v0",
      protectedFusion: [{ dir: realpath(path.join(cwd, ".fusion")), exists: true }],
    }));
    try {
      // A planted protected mutation must NOT false-fail against a foreign-policy baseline.
      writeFileSync(path.join(cwd, ".fusion", "mutated.txt"), "x");
      const after = runScript([], { cwd, home });
      assert.equal(after.status, 0, after.stdout + after.stderr);
      assert.match(after.stdout, /WARN: baseline was recorded under a different signature policy \(foreign-policy-v0 != bounded-prune-v1\); protected \.fusion comparison skipped for this run/);
      assert.ok(!after.stderr.includes("protected live .fusion data changed"));

      // The temp-leak half still runs and still fails.
      mkdirSync(path.join(tmpdir(), "fusion-test-policy-leak"), { recursive: true });
      try {
        const leaky = runScript([], { cwd, home });
        assert.equal(leaky.status, 1);
        assert.match(leaky.stderr, /leaked temp director/i);
      } finally {
        rmSync(path.join(tmpdir(), "fusion-test-policy-leak"), { recursive: true, force: true });
      }
    } finally {
      rmSync(baselinePath, { force: true });
    }
  });
});

test("--before-fast falls back to the full probe over a policy-less baseline", () => {
  withFixture(({ cwd, home }) => {
    const baselinePath = baselineFileFor(cwd);
    // Pre-RUFU-1234 shape: no policy field at all.
    writeFileSync(baselinePath, JSON.stringify({
      tmpNames: [],
      protectedFusion: [{ dir: realpath(path.join(cwd, ".fusion")), exists: true }],
      unstableProtectedDirs: [],
    }));
    try {
      const fast = runScript(["--before-fast"], { cwd, home });
      assert.equal(fast.status, 0);
      // Full fallback prints the non-fast baseline message, never the fast one.
      assert.match(fast.stdout, /Baseline recorded:/);
      assert.ok(!fast.stdout.includes("Baseline recorded (fast):"));
    } finally {
      rmSync(baselinePath, { force: true });
    }
  });
});

// --- Determinism ---

test("determinism: consecutive --before-fast runs over a static fixture print identical per-root lines", () => {
  withFixture(({ cwd, home }) => {
    writeFiles(path.join(cwd, ".fusion"), {
      "a.txt": "x",
      "node_modules/pkg/index.js": "x",
      "worktrees/card-1/notes.md": "x",
      "worktrees/card-1/node_modules/dep/x.js": "x",
    });
    symlinkSync(path.join(cwd, ".fusion", "a.txt"), path.join(cwd, ".fusion", "link-to-a"));
    assert.equal(runScript(["--before"], { cwd, home }).status, 0);

    const first = runScript(["--before-fast"], { cwd, home });
    assert.equal(first.status, 0);
    const firstPayload = JSON.parse(readFileSync(baselineFileFor(cwd), "utf8"));
    const firstInfo = first.stdout.split("\n").filter((l) => l.includes("[test-isolation] INFO: protected root"));

    const second = runScript(["--before-fast"], { cwd, home });
    assert.equal(second.status, 0);
    const secondPayload = JSON.parse(readFileSync(baselineFileFor(cwd), "utf8"));
    const secondInfo = second.stdout.split("\n").filter((l) => l.includes("[test-isolation] INFO: protected root"));

    assert.ok(firstInfo.length >= 2, "every protected root reports its own walk state");
    assert.deepEqual(secondInfo, firstInfo, "identical per-root walk-state lines across runs");
    assert.deepEqual(secondPayload.protectedFusion, firstPayload.protectedFusion, "identical digests across runs");
    const after = runScript([], { cwd, home });
    assert.equal(after.status, 0, after.stdout + after.stderr);
  });
});
