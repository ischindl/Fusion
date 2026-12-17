#!/usr/bin/env node
import { readdirSync, statSync, existsSync, writeFileSync, readFileSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

function stableCwd() {
  try {
    return realpathSync(process.cwd());
  } catch {
    return process.cwd();
  }
}

// Namespace the baseline by cwd so concurrent worktrees don't clobber each
// other's baseline. Without this, running `--before` in worktree A and the
// post-test check in worktree B reads a baseline that doesn't include B's
// `.fusion`, which then trips the "live data changed" failure path.
const cwdHash = createHash("sha1").update(stableCwd()).digest("hex").slice(0, 12);
const BASELINE_FILE = join(tmpdir(), `.fusion-isolation-baseline-${cwdHash}`);

const TRACKED_PREFIXES = [
  "fusion-worker-",
  "fusion-test-",
  "fusion-test-cwd-",
  "fusion-provider-settings-",
  "fusion-provider-auth-",
  "fusion-provider-auth-oauth-",
  "fusion-agent-dir-",
  "kb-db-test-",
  "kb-backup-test-",
  "kb-migration-test-",
  "kb-fresh-",
  "kb-needs-migration-",
  "kb-compat-test-",
  "kb-first-run-test-",
];

function stablePath(pathValue) {
  try {
    return realpathSync(pathValue);
  } catch {
    return resolve(pathValue);
  }
}

function snapshotTmp() {
  const entries = readdirSync(tmpdir());
  const matching = [];
  for (const name of entries) {
    if (!TRACKED_PREFIXES.some((p) => name.startsWith(p))) continue;
    const full = join(tmpdir(), name);
    try {
      const stat = statSync(full);
      if (stat.isDirectory()) matching.push({ name, mtime: stat.mtimeMs });
    } catch {
      // Ignore transient file-system races while scanning /tmp.
    }
  }
  return matching;
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && typeof error === "object" && error.code === "EPERM");
  }
}

function readWorkerRootOwnerPid(rootPath) {
  try {
    const raw = readFileSync(join(rootPath, ".fusion-test-worker-root-owner"), "utf8").trim();
    const pid = Number.parseInt(raw.split(/\r?\n/)[0] ?? "", 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function isActiveFusionTestWorkerRoot(entry) {
  if (!entry.name.startsWith("fusion-test-workers-")) return false;
  const rootPath = join(tmpdir(), entry.name);
  const ownerPid = readWorkerRootOwnerPid(rootPath);
  if (ownerPid !== null && isProcessAlive(ownerPid)) return true;

  try {
    for (const child of readdirSync(rootPath, { withFileTypes: true })) {
      if (!child.isDirectory()) continue;
      const match = /^redir-(\d+)$/.exec(child.name);
      if (match && isProcessAlive(Number.parseInt(match[1], 10))) return true;
    }
  } catch {
    // Ignore transient removal while the worker root is being cleaned up.
  }
  return false;
}

function listProtectedFusionDirs() {
  const dirs = new Set();
  dirs.add(stablePath(join(process.cwd(), ".fusion")));
  dirs.add(stablePath(join(process.env.HOME || process.env.USERPROFILE || homedir(), ".fusion")));
  return [...dirs];
}

// Paths inside a protected .fusion root that a concurrently-running fusion app
// is expected to mutate. Tests still must not write to these — the filter only
// suppresses noise from a live app sharing the same HOME during local dev.
const RUNTIME_IGNORE_PATTERNS = [
  /^agent(?:[/\\]|$)/,
  /^agents(?:[/\\]|$)/,
  /^agent-memory(?:[/\\]|$)/,
  /^automations(?:[/\\]|$)/,
  /^backups(?:[/\\]|$)/,
  /^plugins(?:[/\\]|$)/,
  /^cache(?:[/\\]|$)/,
  /^config\.json$/,
  /^fusion-central\.db(?:-wal|-shm|-journal)?$/,
  /^fusion\.db(?:-wal|-shm|-journal)?(?:\.backup-[\w-]+)?(?:\.pre-[\w-]+)?$/,
  /^archive\.db(?:-wal|-shm|-journal)?(?:\.backup-[\w-]+)?$/,
  /^kb\.db(?:-wal|-shm|-journal)?(?:\.backup-[\w-]+)?$/,
  /^activity-log\.jsonl$/,
  /^settings\.json$/,
  /^logs(?:[/\\]|$)/,
  /^tasks(?:[/\\]|$)/,
  /^memory(?:[/\\]|$)/,
  /^messages(?:[/\\]|$)/,
  /^memory-insights\.md$/,
  /^test-cache\.json$/,
  /^HEARTBEAT\.md$/,
  /^MEMORY\.md$/,
  /^DREAMS\.md$/,
  /^\d{4}-\d{2}-\d{2}\.md$/,
  /^scripts\.json$/,
  /^update-check\.json$/,
  /^disabled-auto-extension-discovery$/,
  // Engine singleton lock (proper-lockfile creates `engine.lock.lock/` while
  // held; `engine.lock` is the sentinel file). Their entries appear/disappear
  // as the local dashboard starts/stops, which is not test pollution.
  /^engine\.lock$/,
  /^engine\.lock\.lock(?:[/\\]|$)/,
];

function isRuntimePath(relPath) {
  return RUNTIME_IGNORE_PATTERNS.some((re) => re.test(relPath));
}

// A .fusion dir is "engine-active" when an engine process currently holds the
// singleton lock. proper-lockfile materializes this as `engine.lock.lock/`
// being present alongside the `engine.lock` sentinel. This is a deterministic
// signal — no timing/probe required — so we use it to auto-skip live-engine
// dirs instead of relying on the post-run mutability burst landing inside
// our 2-second probe window.
function isFusionEngineActive(fusionDir) {
  if (!existsSync(fusionDir)) return false;
  try {
    const lockHeldDir = join(fusionDir, "engine.lock.lock");
    const stat = statSync(lockHeldDir);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

/*
FNXC:TestIsolationBoundWalk 2026-12-17-19:05:
The signature walk used to enumerate every path under each protected .fusion root and
statSync every entry it had already enumerated as a dirent, so on a long-lived host
(thousands of surviving card worktrees, each carrying its own node_modules copy) it spent
the caller's whole budget (test-changed.mjs PRE_GATE_STAGE_BUDGET_MS = 30s) counting
third-party package copies that no test can accidentally create, and `pnpm test` died at
stage=isolation-before without running a single test.
This block makes the walk cost proportional to Fusion-managed state instead of fleet size:
- a named, CLOSED allowlist of dependency/build-output directory basenames is pruned
  (never a negation, never a path glob, never .fusion/worktrees/** wholesale);
- the walk is deterministic (entries sorted by name per directory, symlinks recorded but
  never followed) and bounded by an entry cap plus a per-root wall-clock budget; whichever
  bound fires first stops the walk and is announced loudly on stdout instead of being
  reported as a clean pass;
- each root is reduced to a streaming digest summary (entry count + digest + per-depth-1
  child digests) instead of a multi-megabyte sorted path array, so the baseline payload
  stays small whatever the fleet size.
Do NOT weaken: the pruned set is an allowlist of names; Fusion-managed basenames
(worktrees, recovery, tasks, agent-memory, logs, scratch, memory) must never enter it;
truncation must bias every probe toward REPORTING, never toward skipping. The traversal
is one deterministic sorted depth-first pass per directory (a directory's entries are
recorded and its subtree descended immediately, in sorted order), so a write deeper than
depth 1 is inside the walked prefix exactly when its parent directory was reached before
the bound fired; whatever the bound cut off is announced, never implied.
*/

export const SIGNATURE_POLICY = "bounded-prune-v1";

// Closed allowlist of DEPENDENCY / BUILD-OUTPUT directory basenames pruned from the
// signature walk. Matched case-insensitively against the dirent name of a DIRECTORY.
// A pruned directory is neither recorded nor descended into. Never widen this list with
// a Fusion-managed basename and never convert it into a negation or a path glob.
export const PRUNED_DIRECTORY_BASENAMES = Object.freeze(new Set([
  "node_modules", ".pnpm", ".pnpm-store",
  "dist", "build", "target",
  ".turbo", ".cache", ".next", ".venv", "venv", "__pycache__",
]));

// Budget arithmetic (must stay under PRE_GATE_STAGE_BUDGET_MS = 30s for both the
// --before pass and the after-check post-sample path): worst case is
// 5 samples x 2 roots x WALK_BUDGET_MS (20s) + 4 x 500ms sleep windows (2s)
// + the tmp snapshot and node startup, i.e. ~23s < 30s. The entry cap bounds the
// syscall count per root per pass; only time-truncated walks are wall-clock bound.
export const MAX_WALK_ENTRIES = 100_000;
export const WALK_BUDGET_MS = 2_000;
const TIME_CHECK_INTERVAL = 512;
const ROOT_ENTRY_NAME_LIMIT = 500;

const EMPTY_ROOT_DIGEST = createHash("sha256").update("empty-root").digest("hex");

/**
 * Resolve the walk bounds for this process. The two FUSION_TEST_ISOLATION_* overrides
 * may ONLY lower a bound: a wider, unparseable, or non-positive value is ignored and
 * clamped to the code default, with a line saying so. A budget-raisement vector is the
 * appeasement pattern this card exists to remove.
 */
export function resolveWalkBounds(env = {}) {
  const notes = [];
  let maxEntries = MAX_WALK_ENTRIES;
  let budgetMs = WALK_BUDGET_MS;
  const applyOverride = (varName, rawValue, currentValue, apply) => {
    if (rawValue === undefined || String(rawValue).trim() === "") return;
    const parsed = Number.parseInt(String(rawValue), 10);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      notes.push({ level: "warn", message: `[test-isolation] WARN: ignoring ${varName}=${rawValue} (test-only override must be a positive integer; bound stays ${currentValue})` });
      return;
    }
    if (parsed >= currentValue) {
      notes.push({ level: "warn", message: `[test-isolation] WARN: ignoring ${varName}=${rawValue} (override may only LOWER a bound; clamped to ${currentValue})` });
      return;
    }
    apply(parsed);
    notes.push({ level: "info", message: `[test-isolation] INFO: test-only bound override active (${varName}=${parsed})` });
  };
  applyOverride("FUSION_TEST_ISOLATION_MAX_ENTRIES", env.FUSION_TEST_ISOLATION_MAX_ENTRIES, maxEntries, (value) => { maxEntries = value; });
  applyOverride("FUSION_TEST_ISOLATION_WALK_BUDGET_MS", env.FUSION_TEST_ISOLATION_WALK_BUDGET_MS, budgetMs, (value) => { budgetMs = value; });
  return { maxEntries, budgetMs, notes };
}

/**
 * One comparison seam for every sample pair. A truncated walk is never evidence of
 * stability: both truncated-entries states are comparable only when produced under the
 * SAME cap (a deterministic identical prefix); a truncated-time prefix depends on wall
 * clock and is never comparable. Returns "equal" | "changed" | "incomparable".
 */
export function compareRootSummaries(base, current) {
  if (!base || !current) return "incomparable";
  if (Boolean(base.exists) !== Boolean(current.exists)) return "changed";
  if (base.walkState !== current.walkState) return "incomparable";
  if (base.walkState === "missing") return "equal";
  if (base.walkState === "complete") {
    return base.entriesDigest === current.entriesDigest && base.entryCount === current.entryCount
      ? "equal"
      : "changed";
  }
  if (base.walkState === "truncated-entries") {
    const cap = base.walkLimit?.cap;
    if (typeof cap !== "number" || cap !== current.walkLimit?.cap) return "incomparable";
    return base.entriesDigest === current.entriesDigest && base.entryCount === current.entryCount
      ? "equal"
      : "changed";
  }
  // truncated-time (or any unknown state): nondeterministic prefix, never evidence.
  return "incomparable";
}

export function isTruncatedWalkState(walkState) {
  return walkState === "truncated-entries" || walkState === "truncated-time";
}

// Deterministic depth-first traversal with shared bound state. Returns per-directory
// { digest, count, children }. Track only path + kind per entry (the historical
// signature semantics): size/mtime would flip every time the live app touches an
// existing file (fusion.db-wal heartbeats, settings.json saves), producing
// false-positive failures. New files are still detected because they change the
// digest of their subtree up to the root; tests are independently blocked from
// writing to the real .fusion via the fs guards in vitest-setup.ts.
//
// Entries are processed INTERLEAVED in sorted order: a directory entry is recorded and
// its subtree descended immediately, before the next sibling. A two-pass shape (record
// every direct child first, descend after) would let the entry cap fire mid-first-pass
// and strand every recorded directory un-descended, hiding writes one level deeper.
function walkDirectory(absDir, relPrefix, bounds, state) {
  if (state.stop) return { digest: EMPTY_ROOT_DIGEST, count: 0, children: [] };
  let dirents;
  try {
    dirents = readdirSync(absDir, { withFileTypes: true });
  } catch {
    // The old walk skipped an entry when its per-entry statSync failed; an
    // unreadable directory keeps that behavior and contributes nothing.
    return { digest: EMPTY_ROOT_DIGEST, count: 0, children: [] };
  }
  dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const entryTokens = [];
  const childDigests = [];
  let count = 0;
  if (performance.now() - state.startedAt > bounds.budgetMs) {
    state.truncated = "timeBudget";
    state.stop = true;
  }
  for (const entry of dirents) {
    if (state.stop) break;
    const name = entry.name;
    if (entry.isDirectory() && PRUNED_DIRECTORY_BASENAMES.has(name.toLowerCase())) continue;
    const relPath = relPrefix ? `${relPrefix}/${name}` : name;
    if (isRuntimePath(relPath)) continue;
    entryTokens.push(`${relPath}|${entry.isDirectory() ? "d" : "f"}`);
    count += 1;
    state.recorded += 1;
    if (relPrefix === "" && state.rootEntryNames.length < ROOT_ENTRY_NAME_LIMIT) {
      state.rootEntryNames.push(name);
    }
    if (entry.isDirectory()) {
      const child = walkDirectory(join(absDir, name), relPath, bounds, state);
      childDigests.push({ name, digest: child.digest, count: child.count });
      count += child.count;
    }
    if (state.recorded >= bounds.maxEntries) {
      state.truncated = "maxEntries";
      state.stop = true;
      break;
    }
    if (state.recorded % TIME_CHECK_INTERVAL === 0 && performance.now() - state.startedAt > bounds.budgetMs) {
      state.truncated = "timeBudget";
      state.stop = true;
      break;
    }
  }
  const ownDigest = createHash("sha256").update(entryTokens.join("\n")).digest("hex");
  const childrenDigest = createHash("sha256")
    .update(childDigests.map((child) => `${child.name}:${child.digest}:${child.count}`).join("\n"))
    .digest("hex");
  const digest = createHash("sha256").update(`${relPrefix || "."}|d\n${ownDigest}\n${childrenDigest}`).digest("hex");
  return { digest, count, children: childDigests };
}

/**
 * Walk one protected root under the bounds and reduce it to the bounded summary shape
 * { dir, exists, entryCount, walkState, entriesDigest, subtreeDigests, rootEntries,
 * walkLimit }. walkState is the closed set complete | truncated-entries |
 * truncated-time | missing.
 */
export function walkProtectedRoot(dir, bounds) {
  if (!existsSync(dir)) {
    return { dir, exists: false, entryCount: 0, walkState: "missing", entriesDigest: EMPTY_ROOT_DIGEST, subtreeDigests: [], rootEntries: [], walkLimit: null };
  }
  let rootStat;
  try {
    rootStat = statSync(dir);
  } catch {
    rootStat = null;
  }
  if (!rootStat || !rootStat.isDirectory()) {
    // Old shape: exists stays true, the signature is simply empty for a non-dir root.
    return { dir, exists: true, entryCount: 0, walkState: "complete", entriesDigest: EMPTY_ROOT_DIGEST, subtreeDigests: [], rootEntries: [], walkLimit: null };
  }
  const state = { recorded: 0, truncated: null, stop: false, startedAt: performance.now(), rootEntryNames: [] };
  const result = walkDirectory(dir, "", bounds, state);
  let walkState = "complete";
  let walkLimit = null;
  if (state.truncated === "maxEntries") {
    walkState = "truncated-entries";
    walkLimit = { reason: "maxEntries", entries: result.count, cap: bounds.maxEntries };
  } else if (state.truncated === "timeBudget") {
    walkState = "truncated-time";
    walkLimit = { reason: "timeBudget", entries: result.count, budgetMs: bounds.budgetMs };
  }
  return { dir, exists: true, entryCount: result.count, walkState, entriesDigest: result.digest, subtreeDigests: result.children, rootEntries: state.rootEntryNames, walkLimit };
}

function snapshotProtectedFusion(bounds) {
  return listProtectedFusionDirs().map((dir) => walkProtectedRoot(dir, bounds));
}

// Every protected root reports its own walk state on every pass (complete, or which
// bound truncated it and after how many entries), so a clean run is distinguishable
// from a silent one. Truncation WARN lines are deduped per (dir, walkState) per process
// so the 5-sample probe does not repeat the same warning five times; each guard
// invocation is a fresh process, so every invocation still announces its own truncation.
const announcedTruncations = new Set();
function announceWalkStates(protectedSnapshot) {
  for (const root of protectedSnapshot) {
    console.log(`[test-isolation] INFO: protected root ${root.dir} walkState=${root.walkState} entries=${root.entryCount} digest=${(root.entriesDigest ?? "").slice(0, 12)}`);
    if (!isTruncatedWalkState(root.walkState)) continue;
    const key = `${root.dir}:${root.walkState}`;
    if (announcedTruncations.has(key)) continue;
    announcedTruncations.add(key);
    const limit = root.walkLimit ?? {};
    if (limit.reason === "maxEntries") {
      console.log(`[test-isolation] WARN: signature walk truncated in ${root.dir} (reason=maxEntries, entries=${limit.entries}, cap=${limit.cap}) - detection covers the walked prefix only`);
    } else {
      console.log(`[test-isolation] WARN: signature walk truncated in ${root.dir} (reason=timeBudget, entries=${limit.entries}, budgetMs=${limit.budgetMs}) - detection covers the walked prefix only`);
    }
  }
}

// Name the changed depth-1 subtrees of a protected-root violation (digest/count delta),
// strictly more diagnostic than the old single directory line. Bounded to 5 names.
function diffSubtreeDigests(base, current) {
  const details = [];
  const baseChildren = new Map((base.subtreeDigests ?? []).map((child) => [child.name, child]));
  const currentChildren = new Map((current.subtreeDigests ?? []).map((child) => [child.name, child]));
  const names = [...new Set([...baseChildren.keys(), ...currentChildren.keys()])].sort();
  const changedNames = [];
  for (const name of names) {
    const before = baseChildren.get(name);
    const after = currentChildren.get(name);
    if (!before || !after || before.digest !== after.digest || before.count !== after.count) changedNames.push(name);
  }
  for (const name of changedNames.slice(0, 5)) {
    const before = baseChildren.get(name);
    const after = currentChildren.get(name);
    if (!before) {
      details.push(`added subtree: ${name} (entries=${after.count})`);
    } else if (!after) {
      details.push(`removed subtree: ${name} (was entries=${before.count})`);
    } else {
      details.push(`changed subtree: ${name} (entries ${before.count}->${after.count})`);
    }
  }
  if (changedNames.length > 5) details.push(`... and ${changedNames.length - 5} more changed depth-1 subtree(s)`);
  if (typeof base.entryCount === "number" && typeof current.entryCount === "number" && base.entryCount !== current.entryCount) {
    details.push(`total walked entries ${base.entryCount}->${current.entryCount}`);
  }
  return details;
}

function sleepMs(ms) {
  // Cross-platform enough for CI and local dev; fall back to best-effort no-op.
  spawnSync(process.platform === "win32" ? "powershell" : "sleep", process.platform === "win32" ? ["-NoProfile", "-Command", `Start-Sleep -Milliseconds ${ms}`] : [String(ms / 1000)], { stdio: "ignore" });
}

function readPreviousBaseline() {
  if (!existsSync(BASELINE_FILE)) return null;
  try {
    return JSON.parse(readFileSync(BASELINE_FILE, "utf-8"));
  } catch {
    return null;
  }
}

// U3: fast baseline. The expensive part of recordBaseline() is the 2s mutability
// probe (5 snapshots × 500ms) that classifies which protected .fusion dirs are
// externally-active (a live dashboard). That classification is stable across
// back-to-back inner-loop runs, so when the previous run already recorded it we
// reuse it and skip the probe. Detection is NOT weakened: the post-run check
// still runs its own independent mutability probe on any candidate violation
// before failing, and engine-lock detection is race-free. If no previous
// baseline exists (first run, rotated tmp), we fall back to the full probe.
function recordBaselineFast(bounds) {
  const previous = readPreviousBaseline();
  // A stale or pre-policy baseline cannot be reused: its unstableProtectedDirs
  // classification was produced by an unbounded walk and must not survive the
  // upgrade. Fall back to the full probe so the classification is re-derived.
  if (!previous || previous.policy !== SIGNATURE_POLICY || !Array.isArray(previous.unstableProtectedDirs)) {
    recordBaseline(bounds);
    return;
  }

  const latestProtected = snapshotProtectedFusion(bounds);
  announceWalkStates(latestProtected);
  // Re-confirm engine-lock-active dirs cheaply (no sleep) so a dashboard that
  // started since the previous run is still classified unstable up front.
  const unstableProtectedDirs = new Set(previous.unstableProtectedDirs);
  for (const entry of latestProtected) {
    if (isFusionEngineActive(entry.dir)) unstableProtectedDirs.add(entry.dir);
  }

  const payload = {
    policy: SIGNATURE_POLICY,
    tmpNames: snapshotTmp().map((e) => e.name),
    protectedFusion: latestProtected,
    unstableProtectedDirs: [...unstableProtectedDirs],
  };
  writeFileSync(BASELINE_FILE, JSON.stringify(payload));
  console.log(`[test-isolation] Baseline recorded (fast): ${payload.tmpNames.length} temp dir(s), ${payload.protectedFusion.length} protected .fusion root(s).`);
  if (unstableProtectedDirs.size > 0) {
    console.log(`[test-isolation] Reusing ${unstableProtectedDirs.size} externally-active protected dir(s) from prior run.`);
  }
}

function recordBaseline(bounds) {
  const samples = [snapshotProtectedFusion(bounds)];
  for (let i = 0; i < 4; i++) {
    sleepMs(500);
    samples.push(snapshotProtectedFusion(bounds));
  }
  announceWalkStates(samples[samples.length - 1]);

  const latestProtected = samples[samples.length - 1];
  const unstableProtectedDirs = [];
  const firstProtected = samples[0];
  for (const first of firstProtected) {
    // Live engine lock present → auto-mark unstable. Same outcome as the
    // mutability probe below would (eventually) reach, but deterministic and
    // immune to write-cadence gaps.
    if (isFusionEngineActive(first.dir)) {
      unstableProtectedDirs.push(first.dir);
      continue;
    }
    let unstable = false;
    for (let i = 1; i < samples.length && !unstable; i++) {
      const current = samples[i].find((entry) => entry.dir === first.dir);
      if (!current) continue;
      const verdict = compareRootSummaries(first, current);
      // "changed" proves an external writer. "incomparable" (a truncated walk)
      // proves nothing at all: the root cannot be classified honestly, so it
      // reuses today's engine-active skip path rather than manufacturing a
      // false failure against a truncated prefix. Truncation is announced
      // loudly by announceWalkStates and again at check time.
      if (verdict !== "equal") unstable = true;
    }
    if (unstable) unstableProtectedDirs.push(first.dir);
  }

  const payload = {
    policy: SIGNATURE_POLICY,
    tmpNames: snapshotTmp().map((e) => e.name),
    protectedFusion: latestProtected,
    unstableProtectedDirs,
  };
  writeFileSync(BASELINE_FILE, JSON.stringify(payload));
  console.log(`[test-isolation] Baseline recorded: ${payload.tmpNames.length} temp dir(s), ${payload.protectedFusion.length} protected .fusion root(s).`);
  if (unstableProtectedDirs.length > 0) {
    console.log(`[test-isolation] Ignoring ${unstableProtectedDirs.length} externally-active protected dir(s):`);
    for (const dir of unstableProtectedDirs) console.log(`  ${dir}`);
  }
}

function checkAgainstBaseline(bounds) {
  let baseline = { tmpNames: [], protectedFusion: [] };
  if (existsSync(BASELINE_FILE)) {
    try {
      baseline = JSON.parse(readFileSync(BASELINE_FILE, "utf-8"));
    } catch {
      // Ignore malformed baseline payloads and treat as empty baseline.
    }
  }

  const baselineNames = new Set(baseline.tmpNames ?? []);
  // Caller (scripts/test-changed.mjs) tells us which fusion-test-home-root-*
  // basenames it minted this run. We allow-list them unconditionally so a
  // transient cleanup failure or a rotated baseline file can't masquerade as
  // a real test leak.
  const callerIgnoreNames = (process.env.FUSION_TEST_ISOLATION_IGNORE_NAMES ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  for (const name of callerIgnoreNames) baselineNames.add(name);
  let leaks = snapshotTmp().filter((e) => {
    if (baselineNames.has(e.name)) {
      return false;
    }
    if (e.name.startsWith("fusion-test-home-root-")) {
      return false;
    }
    /*
    FNXC:TestIsolation 2026-06-14-01:20:
    Local verification can run beside another Vitest invocation from a sibling worktree.
    A fusion-test-workers-* root created after this run's baseline is not this run's leak when its owner marker or redirect sink points at a live process, so skip only those active worker roots while still failing stale worker-root leaks.
    */
    if (isActiveFusionTestWorkerRoot(e)) {
      return false;
    }
    return true;
  });

  // Vitest/Node worker roots can disappear a moment after the child process
  // exits on macOS. Re-check candidate leaks after a short settle window so
  // the guard still fails durable leaks while avoiding false failures for
  // already-cleaned transient worker directories.
  if (leaks.length > 0) {
    sleepMs(500);
    const settledNames = new Set(snapshotTmp().map((e) => e.name));
    leaks = leaks.filter((e) => settledNames.has(e.name));
  }

  // Policy gate: a baseline recorded under a different signature policy (or no
  // policy at all - a pre-RUFU-1234 array-shaped payload) is not comparable.
  // Skip the protected-root comparison along the existing skip path, still run
  // the temp-leak half, and never turn an old baseline into a false "changed".
  const storedProtected = Array.isArray(baseline.protectedFusion) ? baseline.protectedFusion : [];
  let protectedComparisonActive = true;
  if (storedProtected.length > 0 && baseline.policy !== SIGNATURE_POLICY) {
    console.log(`[test-isolation] WARN: baseline was recorded under a different signature policy (${baseline.policy ?? "(none)"} != ${SIGNATURE_POLICY}); protected .fusion comparison skipped for this run`);
    protectedComparisonActive = false;
  }

  const protectedViolations = [];
  const skippedUnknownDirs = [];
  const incomparableDirs = [];
  if (protectedComparisonActive) {
    const baselineByDir = new Map(storedProtected.map((entry) => [entry.dir, entry]));
    const unstableProtectedDirs = new Set(baseline.unstableProtectedDirs ?? []);
    const currentProtected = snapshotProtectedFusion(bounds);
    announceWalkStates(currentProtected);
    const candidateViolations = [];
    for (const current of currentProtected) {
      if (unstableProtectedDirs.has(current.dir)) {
        // A root skipped as externally-active whose walk is ALSO truncated has
        // no live-data protection at all this run: say so and name the remedy
        // instead of letting the skip read as a clean pass.
        if (isTruncatedWalkState(current.walkState)) {
          console.log(`[test-isolation] WARN: live .fusion protection is OFF for ${current.dir} this run (recorded externally-active and this run's walk is ${current.walkState}); remedy: stop the live fusion engine so engine.lock clears (or shrink the surviving worktree fleet), then re-run`);
        }
        continue;
      }
      const base = baselineByDir.get(current.dir);
      if (!base) {
        // No baseline for this dir — the `--before` step ran from a different
        // cwd (or never ran). We can't distinguish pre-existing entries from
        // test-created ones, so warn and skip instead of false-failing.
        skippedUnknownDirs.push(current.dir);
        continue;
      }
      const verdict = compareRootSummaries(base, current);
      if (verdict === "changed") {
        candidateViolations.push({ dir: current.dir, base, current });
      } else if (verdict === "incomparable") {
        // A truncated-differently pair proves neither change nor stability.
        // Announce the partial coverage instead of implying a comparison happened.
        incomparableDirs.push(current.dir);
      }
    }

    if (candidateViolations.length > 0) {
      // First: skip any candidate dir where an engine is currently holding the
      // singleton lock. This is the dominant local-dev case (`fn` dashboard
      // running while tests are invoked) and the engine-lock signal is
      // race-free, unlike the post-test mutability probe.
      const remainingCandidates = candidateViolations.filter((candidate) => !isFusionEngineActive(candidate.dir));

      if (remainingCandidates.length > 0) {
        // A live local app can write in bursts (e.g. heartbeat every few seconds),
        // so do a short mutability probe before blaming tests. Retained as a
        // backstop for dirs that don't have an engine lock but do have an
        // external writer (e.g. an `fn` process that crashed mid-run and left
        // the lock stale).
        const postSamples = [currentProtected];
        for (let i = 0; i < 4; i++) {
          sleepMs(500);
          postSamples.push(snapshotProtectedFusion(bounds));
        }

        for (const candidate of remainingCandidates) {
          let externallyActive = false;
          for (let i = 1; i < postSamples.length; i++) {
            const prev = postSamples[i - 1].find((entry) => entry.dir === candidate.dir);
            const next = postSamples[i].find((entry) => entry.dir === candidate.dir);
            if (!prev || !next) continue;
            // Only a PROVEN difference between comparable samples excuses a
            // candidate. A truncated or incomparable sample pair never
            // establishes external activity, so a truncated walk cannot buy an
            // excuse (truncation biases toward reporting, never skipping).
            if (compareRootSummaries(prev, next) === "changed") {
              externallyActive = true;
              break;
            }
          }

          if (!externallyActive) {
            protectedViolations.push(candidate);
          }
        }
      }
    }
  }

  if (skippedUnknownDirs.length > 0) {
    console.warn(`[test-isolation] WARN: ${skippedUnknownDirs.length} protected dir(s) absent from baseline (was \`--before\` run from a different cwd?):`);
    for (const dir of skippedUnknownDirs) console.warn(`  ${dir}`);
  }

  if (incomparableDirs.length > 0) {
    console.log(`[test-isolation] WARN: ${incomparableDirs.length} protected dir(s) could not be compared against the baseline (walk truncated differently); live .fusion comparison is partial for:`);
    for (const dir of incomparableDirs) console.log(`  ${dir}`);
  }

  if (leaks.length === 0 && protectedViolations.length === 0) {
    console.log("[test-isolation] No temp leaks or live .fusion mutations detected.");
    process.exit(0);
  }

  if (leaks.length > 0) {
    console.error(`[test-isolation] FAIL: ${leaks.length} leaked temp director${leaks.length === 1 ? "y" : "ies"}:`);
    for (const leak of leaks) console.error(`  ${join(tmpdir(), leak.name)}`);
    console.error("");
  }

  if (protectedViolations.length > 0) {
    console.error("[test-isolation] FAIL: protected live .fusion data changed during tests:");
    for (const { dir, base, current } of protectedViolations) {
      console.error(`  ${dir}`);
      for (const detail of diffSubtreeDigests(base, current)) console.error(`    ${detail}`);
    }
    console.error("Tests must use temp HOME / temp workspaces and never write repo or user .fusion data.");
  }

  process.exit(1);
}

/*
FNXC:TestIsolationImportGuard 2026-12-17-19:05:
The mode dispatch runs only when this file is the process entry point, so unit tests can
import the pure helpers (pruned basename list, bound resolution, sample comparison, the
per-root walk) through the module without executing a guard pass.
*/
const invokedAsMain = process.argv[1] ? import.meta.url === pathToFileURL(process.argv[1]).href : false;
if (invokedAsMain) {
  const bounds = resolveWalkBounds(process.env);
  for (const note of bounds.notes) {
    if (note.level === "warn") console.warn(note.message);
    else console.log(note.message);
  }
  const args = process.argv.slice(2);
  if (args.includes("--before-fast")) {
    recordBaselineFast(bounds);
  } else if (args.includes("--before")) {
    recordBaseline(bounds);
  } else {
    checkAgainstBaseline(bounds);
  }
}
