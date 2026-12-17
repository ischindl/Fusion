/**
 * FNXC:BoardReadExcludeLog 2026-10-12-21:25 (RUFU-615 tranche 6):
 * A V8 sampling heap profile of the live production dashboard attributed 1,187 MiB of a single 10-minute
 * window to one allocation chain: `listTasksImpl -> rowToTask -> fromJson`. The fuel is `project.tasks.log`,
 * which averaged 56 KB per card (146 MiB stored) on that board, so every whole-project hydration pass decodes
 * a tenth of a gigabyte of JSON nobody in the caller reads. `slim` already implied `excludeLog`, but the hot
 * scheduler/reconciler lanes are derive-on, non-slim reads, so they were still paying for it.
 *
 * This is the ratchet that keeps those lanes from drifting back. A periodic consumer that lists the whole
 * project and never touches `task.log` must pass `slim: true` or `excludeLog: true`; a consumer that DOES read
 * the log is legitimate and must say so by appearing in the recorded count with its file named. The guard is a
 * structural count per file, so a new unbounded full read anywhere in engine or dashboard fails the run, and a
 * file that gets leaner fails too until the ledger is lowered - a ratchet in both directions, because an
 * allow-list nobody has to shrink is how the previous fleet of "temporary" full reads accumulated.
 *
 * Measured counts are over comment-stripped source: this codebase documents full-read reasoning inside FNXC
 * blocks, and a prose mention of `listTasks(` is not a call site.
 */
import { readFileSync } from "node:fs";
import { readdirSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** Walk up from this test file to the workspace root (the dir holding `pnpm-workspace.yaml`). */
function findRepoRoot(start: string): string {
  let dir = start;
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(dir, "pnpm-workspace.yaml"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  throw new Error(`could not locate pnpm-workspace.yaml above ${start}`);
}

const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));
const SCAN_ROOTS = ["packages/engine/src", "packages/dashboard/src"];

/** Files whose whole-project reads must stay bounded (zero tolerance), with the reason they were converted. */
const ZERO_TOLERANCE_FILES = [
  "packages/engine/src/scheduler.ts",
  "packages/engine/src/runtimes/in-process-runtime.ts",
  "packages/dashboard/src/github-tracking.ts",
  "packages/dashboard/src/github-tracking-reconciler.ts",
  "packages/dashboard/src/gitlab-source-issue-reconciler.ts",
  "packages/dashboard/src/planning.ts",
];

/**
 * Measured full-hydration call sites per file, last reconciled 2026-12-16 (RUFU-635 Step 6).
 * Each entry is a decision that was read, not a count that was accepted blindly:
 * - `self-healing.ts` holds 1: `reconcileUnreportedPostMergeGates` pattern-matches its own
 *   post-merge-gate marker out of the raw entries, so the column is load-bearing (a fourth family,
 *   outside RUFU-635's marker registry). The three marker-consumer reads it used to hold
 *   (`openSurfacingCycle`, the post-done wedge, the completion-handoff limbo) flipped to
 *   `excludeLog: true` in RUFU-635 Step 6: the surfacing dedup, both done-marker gates, and the
 *   verification-buffer evidence all answer from the projected marker signals, with single-row
 *   re-hydration where a log-content check survives.
 * - `stale-task-reporter.ts` reads `[...(task.log ?? [])].reverse().find(STALE_LOG_RE)`, so the column is load-bearing.
 * - the `register-*` route files are request-scoped handlers, several already bounded by a column or limit.
 *
 * RUFU-635 Step 6 reconciliation of the drift that landed after tranche 7 (all measured red on the
 * branch head BEFORE this card's edits, verified via git stash):
 * - `scheduler.ts`'s two RUFU-1311 terminal-lane reads spread `schedulerBoardRead()`, whose literal
 *   carries `excludeLog: true`; the scan now resolves spread members of same-file factories, so the
 *   bounded reads stop being charged and the zero-tolerance list stays intact.
 * - `project-engine.ts`'s recorded site no longer exists (the lane-role read has been log-free since
 *   RUFU-584); the entry is lowered.
 * - `capacity-gate-facts.ts` (zero log references) and `complete-lane-evidence-detection.ts` (zero log
 *   references; the classifier reads steps/step-results/executionMode/approval/workspace fields) were
 *   CONVERTED to `excludeLog: true` rather than recorded: the ledger is for consumers that read the
 *   log, and recording a consumer that does not would contradict the guard's own philosophy.
 */
const RECORDED_FULL_SITES: Record<string, number> = {
  "packages/engine/src/self-healing.ts": 1,
  "packages/engine/src/healing/stale-task-reporter.ts": 1,
  "packages/dashboard/src/routes/register-git-github.ts": 2,
  "packages/dashboard/src/routes/register-planning-subtask-routes.ts": 2,
  "packages/dashboard/src/routes/register-branch-groups-routes.ts": 1,
  "packages/dashboard/src/routes/register-gitlab.ts": 1,
  "packages/dashboard/src/routes/register-messaging-scripts.ts": 1,
  "packages/dashboard/src/routes/register-task-workflow-routes.ts": 1,
};

/** Strip block and line comments so prose about a call cannot be counted as the call. */
export function codeWithoutComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

/**
 * FNXC:BoardReadExcludeLog 2026-12-01-23:12 (RUFU-1207):
 * A call may name a read-shape factory instead of writing the options object inline. RUFU-1207 collapsed
 * the scheduler tick's dispatch sweep and its post-sweep re-read onto `schedulerBoardRead()`, so a textual
 * search for `excludeLog` inside the argument expression no longer sees the switch — the shape moved one
 * level up, and a scan that cannot follow it charges a bounded read to the full-hydration ledger.
 * Resolve a bare `name()` argument to the literal that function returns in the SAME file. Anything this
 * cannot resolve stays counted: a read the scan cannot bound is charged, never waved through.
 *
 * FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6):
 * A SPREAD of the same factory (`{ ...schedulerBoardRead(), excludeColumns: lanes }`, RUFU-1311's
 * terminal-lane reads) hides the bound one level up exactly like the bare argument did, and the scan
 * charged two genuinely bounded reads to the zero-tolerance ledger. Resolve each spread member to its
 * factory literal the same way: a spread argument is bounded when ANY resolved member literal carries
 * the bound. Unresolvable spread members stay charged — the fail-closed direction is unchanged.
 */
function factoryReturnLiteral(code: string, name: string): string | null {
  const decl = new RegExp(`function ${name}\\s*\\(`).exec(code);
  if (!decl) return null;
  const returned = code.indexOf("return", decl.index + decl[0].length);
  const open = returned === -1 ? -1 : code.indexOf("{", returned);
  if (open === -1) return null;
  let depth = 0;
  for (let i = open; i < code.length; i += 1) {
    if (code[i] === "{") depth += 1;
    else if (code[i] === "}") {
      depth -= 1;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  return null;
}

function resolveReadFactory(code: string, args: string): string | null {
  const call = /^([A-Za-z_$][\w$]*)\(\)$/.exec(args);
  if (!call) return null;
  return factoryReturnLiteral(code, call[1]);
}

/** Spread members of the same-file factory(s) named in the argument expression. */
function resolveSpreadFactories(code: string, args: string): string[] {
  const literals: string[] = [];
  const re = /\.\.\.([A-Za-z_$][\w$]*)\(\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(args)) !== null) {
    const name = match[1];
    if (!name) continue;
    const literal = factoryReturnLiteral(code, name);
    if (literal !== null) literals.push(literal);
  }
  return literals;
}

/**
 * A call site is "full" when its argument expression asks for neither `slim: true` nor `excludeLog`.
 * Calls with no argument object at all are full too - the shared loader's default is the expensive shape.
 */
export function fullHydrationSites(source: string): Array<{ line: number; args: string }> {
  const code = codeWithoutComments(source);
  const sites: Array<{ line: number; args: string }> = [];
  const re = /\.listTasks\(/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(code))) {
    let i = match.index + match[0].length;
    let depth = 1;
    let end = i;
    while (end < code.length && depth > 0) {
      if (code[end] === "(") depth++;
      else if (code[end] === ")") depth--;
      end++;
    }
    const args = code.slice(i, end - 1);
    const bare = resolveReadFactory(code, args.trim());
    if (bare !== null && (bare.includes("slim: true") || bare.includes("excludeLog"))) continue;
    /*
    FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6):
    A spread argument is bounded when the raw expression OR ANY resolved same-file factory member
    carries the bound; an unresolvable member keeps the read charged (the fail-closed direction is
    unchanged). The raw-expression check must stay: it is what the inline-option reads pass on.
    */
    if (args.includes("slim: true") || args.includes("excludeLog")) continue;
    const spreadLiterals = resolveSpreadFactories(code, args);
    if (spreadLiterals.some((literal) => literal.includes("slim: true") || literal.includes("excludeLog"))) continue;
    sites.push({ line: code.slice(0, match.index).split("\n").length, args: args.trim().slice(0, 60) });
  }
  return sites;
}

describe("listTasks full-hydration ratchet", () => {
  const perFile = new Map<string, number>();
  for (const root of SCAN_ROOTS) {
    for (const file of listFiles(resolve(REPO_ROOT, root))) {
      const rel = file.slice(REPO_ROOT.length + 1).replace(/\\/g, "/");
      const n = fullHydrationSites(readFileSync(file, "utf8")).length;
      if (n > 0) perFile.set(rel, n);
    }
  }

  it("keeps the periodic whole-project lanes off the log column", () => {
    const offenders = ZERO_TOLERANCE_FILES.filter((f) => (perFile.get(f) ?? 0) > 0);
    expect(
      offenders.map((f) => `${f} -> ${perFile.get(f)} full-hydration listTasks call site(s)`),
    ).toEqual([]);
  });

  it("does not add full-hydration call sites beyond the recorded ledger", () => {
    // Non-vacuity for the scan itself: the ledger is only meaningful if the walk found real call sites.
    const observedTotal = [...perFile.values()].reduce((a, b) => a + b, 0);
    const recordedTotal = Object.values(RECORDED_FULL_SITES).reduce((a, b) => a + b, 0);
    expect(observedTotal).toBeGreaterThan(0);
    expect(observedTotal).toBe(recordedTotal);
    const aboveLedger = [...perFile.entries()].filter(
      ([rel, n]) => n > (RECORDED_FULL_SITES[rel] ?? 0),
    );
    expect(
      aboveLedger.map(([rel, n]) => `${rel}: ${n} (recorded ${RECORDED_FULL_SITES[rel] ?? 0})`),
    ).toEqual([]);
  });

  it("lowers the ledger when a lane gets leaner, so the list never stops shrinking", () => {
    const stale = Object.entries(RECORDED_FULL_SITES).filter(
      ([rel, recorded]) => (perFile.get(rel) ?? 0) < recorded,
    );
    expect(
      stale.map(([rel, recorded]) => `${rel}: recorded ${recorded}, observed ${perFile.get(rel) ?? 0}`),
    ).toEqual([]);
  });

  it("is not vacuously clean: a full read is detected and a bounded one is not", () => {
    const sample = [
      "function boardRead() { return { derive: false, excludeLog: true }; }",
      "const a = await store.listTasks({ slim: false, includeArchived: false });",
      "const b = await store.listTasks({ slim: true });",
      "const c = await store.listTasks({ slim: false, includeArchived: false, excludeLog: true });",
      "// store.listTasks({ slim: false }) inside prose",
      "const d = await store.listTasks();",
      // Bounded through a spread of a same-file factory (RUFU-1311's scheduler shape).
      "const e = await store.listTasks({ ...boardRead(), excludeColumns: lanes });",
      // Charged: the spread names no resolvable same-file factory.
      "const f = await store.listTasks({ ...otherBoard(), columns: lanes });",
    ].join("\n");
    const sites = fullHydrationSites(sample);
    expect(sites.length).toBe(3); // a (unbounded full) + d (no options at all) + f (unresolvable spread)
    expect(sites.some((s) => s.args.includes("slim: false"))).toBe(true);
    // Non-vacuity for the comment strip: without it, the prose line would read as a fourth call site.
    expect(/store\.listTasks\(\{ slim: false \}\)/.test(codeWithoutComments(sample))).toBe(false);
  });
});
