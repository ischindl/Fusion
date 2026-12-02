#!/usr/bin/env node
/*
FNXC:DashboardTestCheckBudget 2026-12-01-23:19 (RUFU-1085):
The repo's only compile-time typing of dashboard test code is
`packages/dashboard/tsconfig.test-check.json`, run as the blocking `Dashboard test-file
typecheck` step of the required `Typecheck` job in `.github/workflows/pr-checks.yml`. That step
shipped the comment "RUFU-140 made it green", and RUFU-140 did clear about 2,012 errors, but the
base regrew: measured at sha 28b849e85e on 2026-12-01 the program reports 624 errors across 159
files. Nothing in the repo bound that number. `scripts/__tests__/dashboard-test-check-config.test.mjs`
ratchets the CONFIG against weakening (include coverage, rootDir, the distinct buildinfo, the
paths aliases, no strict/skipLibCheck relaxations) and has no error-count assertion at all, so a
green config guard beside a red program was not a contradiction anyone could see.

This script closes exactly that hole: it compiles the same program itself, so the gate and the
ledger can never disagree about what was compiled, and it holds a committed PER-FILE ceiling in
`scripts/lib/dashboard-test-check-baseline.json`. The rule it enforces is "no rise", not "zero",
and its own output says so, because the previous claim of green was the defect.

Shape is copied from `scripts/lifecycle-column-census.mjs` (the fifth such ratchet in this repo)
rather than invented: report-only by default, `--strict` for the failing form, `--update-baseline`
for a deliberate re-record, `--exact` for no divergence in either direction.

  node scripts/check-dashboard-test-check-budget.mjs                     # report only
  node scripts/check-dashboard-test-check-budget.mjs --strict            # fail on a per-file rise
  node scripts/check-dashboard-test-check-budget.mjs --strict --exact    # fail on any divergence
  node scripts/check-dashboard-test-check-budget.mjs --strict --update-baseline   # re-record

A RISE IS FIXED BY FIXING THE TEST, NEVER BY RE-RECORDING. `--update-baseline` records a state a
change deliberately took on with a named reason in the diff; using it to clear a regression puts
the regression in the baseline and makes the next one invisible, which is the failure mode this
file exists to prevent. Lowering a count DOES require re-recording in the same PR, so the new
number appears in the diff where a reviewer sees it instead of in a hand-written claim.

Nothing local runs this. It is not in `pretest`, not in `pnpm lint`, not in `pnpm test`, and not in
`verify:fast`, because it costs a whole-program compile (measured 350 s cold, 2026-12-01) and
`pnpm typecheck` never reaches this program at all. It runs as a pull-request step in the required
`Typecheck` job and as the post-merge observer in `full-suite.yml`. See docs/testing.md.
*/
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..");

export const PROGRAM_REL = "packages/dashboard/tsconfig.test-check.json";
/*
FNXC:DashboardTestCheckBudget 2026-12-01-23:25 (RUFU-1085):
The program is named by ONE literal, not by an argv array assembled from pieces. That is what makes
the pin in packages/cli/src/__tests__/ci-workflow.test.ts real rather than decorative: the guard
spawns a string derived from this constant, so repointing the gate at a smaller program means
editing THIS line, which is exactly when the pin must fire. The argv is split from this string
rather than written separately, so the pinned text and the compiled program cannot drift apart.
*/
export const TSC_COMMAND_LINE =
  "pnpm --filter @fusion/dashboard exec tsc --noEmit -p tsconfig.test-check.json --pretty false";
const TSC_ARGV = TSC_COMMAND_LINE.split(" ");
export const TSC_COMMAND = TSC_ARGV[0];
export const TSC_ARGS = TSC_ARGV.slice(1);
export const LEDGER_REL = "scripts/lib/dashboard-test-check-baseline.json";

/** Stable token a refusal must carry so a caller can tell "the program regressed" from "this
    check could not see anything". An operator must never have to guess which one they have. */
export const INFRA_FAILURE_TOKEN = "TEST_CHECK_BUDGET_INFRASTRUCTURE_FAILURE";

/** Cold whole-program compile measured 350 s (2026-12-01, sha 28b849e85e); a CI runner and a
    loaded dev host are both slower, so the bound is generous rather than tight. Overridable for
    an unusually slow host; the bound itself is never removable. */
export const DEFAULT_BUDGET_MS = 900_000;

/*
FNXC:DashboardTestCheckBudget 2026-12-01-23:19:
`tsc --pretty false` prints exactly one diagnostic per line, anchored at column 0, and indents
every elaboration ("Type 'never' has no call signatures."). Anchoring at column 0 is therefore
what separates a diagnostic from 592 lines of elaboration text in a 1216-line capture; a pattern
that searched anywhere in the line would count elaborations twice.

PROVEN, not assumed: `--pretty false` prints NO `Found N errors in M files` summary line at all.
Verified against a two-file scratch program: `--pretty true` prints `Found 3 errors in 2 files.`
for several files and `Found 2 errors in the same file, starting at: <path>:1` for one, while
`--pretty false` prints zero `Found` lines for either shape. So the summary is both absent under
the flag this guard must use (one line per diagnostic is the parseable contract) and not
shape-stable when present. The summary is therefore cross-checked WHEN PRESENT and never
depended on: the always-available independent witnesses are the process exit code (checked in both
directions) and the unparsed-error-line count (which catches a display-format drift, the risk the
summary was standing in for).
*/
const DIAGNOSTIC_LINE = /^(\S.*?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const SUMMARY_LINE = /^Found (\d+) errors?\b(?:(?:\s+in (\d+) files?)|(?:\s+in the same file\b))?/;

/**
 * Map one diagnostic's emitted path onto a repo-relative ledger key.
 *
 * `pnpm --filter @fusion/dashboard exec tsc` runs with cwd = `packages/dashboard`, so tsc emits
 * paths relative to THAT directory: `app/components/__tests__/x.test.tsx`. The program's
 * `include` covers the whole `app` tree, but its REACH is wider: `@fusion/core` resolves
 * types-to-source and `plugins/fusion-plugin-*` import across the package boundary, so the same
 * capture also carries `../../plugins/...` and `../../packages/core/src/...`. Those must NOT be
 * keyed as `packages/dashboard/` concatenated with the raw path, or the same file lands under two
 * keys and a drop in one silently offsets a rise in the other.
 *
 * @param {string} rawPath path as tsc printed it
 * @param {string} [repoRoot] absolute repo root, used only for an absolute emitted path
 * @returns {string} repo-relative, slash-normalized key
 */
export function normalizeDiagnosticPath(rawPath, repoRoot = REPO_ROOT) {
  const trimmed = rawPath.trim();
  if (isAbsolute(trimmed)) return relative(repoRoot, trimmed).split("\\").join("/");
  let out = trimmed.split("\\").join("/");
  // tsc walks up from packages/dashboard; strip each leading hop rather than string-replacing,
  // so a path containing a literal "../.." segment in the middle is left alone.
  while (out.startsWith("../")) out = out.slice(3);
  return out.startsWith("packages/") || out.startsWith("plugins/") || out.startsWith("scripts/")
    ? out
    : `packages/dashboard/${out}`;
}

/**
 * Parse a raw tsc `--pretty false` capture into per-file counts. Pure: no spawn, no fs.
 *
 * @param {string} stdout combined stdout (and stderr) of the tsc run
 * @param {string} [repoRoot]
 * @returns {{ byFile: Map<string, number>, total: number, fileCount: number,
 *            codes: Map<string, number>, unparsedErrorLines: string[],
 *            summary: { total: number, fileCount: number|null } | null }}
 */
export function parseTestCheckOutput(stdout, repoRoot = REPO_ROOT) {
  const byFile = new Map();
  const codes = new Map();
  const unparsedErrorLines = [];
  let summary = null;

  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const found = SUMMARY_LINE.exec(line);
    if (found) {
      const sameFile = /\bin the same file\b/.test(line);
      summary = {
        total: Number(found[1]),
        fileCount: found[2] !== undefined ? Number(found[2]) : sameFile ? 1 : null,
      };
      continue;
    }
    // Only lines that look like they carry a diagnostic are candidates; pnpm's own wrapper noise
    // (`undefined`, the package path, ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL) must not count.
    if (!line.includes("error TS")) continue;
    const m = DIAGNOSTIC_LINE.exec(line);
    if (!m) {
      unparsedErrorLines.push(line);
      continue;
    }
    const key = normalizeDiagnosticPath(m[1], repoRoot);
    byFile.set(key, (byFile.get(key) || 0) + 1);
    codes.set(m[4], (codes.get(m[4]) || 0) + 1);
  }

  let total = 0;
  for (const n of byFile.values()) total += n;
  return { byFile, total, fileCount: byFile.size, codes, unparsedErrorLines, summary };
}

/**
 * Decide whether a run actually OBSERVED the program. Pure, so every blindness path is testable
 * without paying for a compiler.
 *
 * The rule: a check that could not see anything must never print success. Each arm is a distinct
 * way that happens, and each names itself, because "the guard is red" and "the guard is blind"
 * need opposite responses from an operator.
 *
 * @param {{ spawnError?: unknown, exitCode: number|null, timedOut?: boolean, signal?: string|null,
 *           parsedTotal: number, unparsedErrorLineCount: number,
 *           summary?: { total: number, fileCount: number|null } | null }} run
 * @returns {{ observed: true } | { observed: false, reason: string }}
 */
export function classifyRunObservation(run) {
  if (run.spawnError) {
    const detail = run.spawnError?.message ?? String(run.spawnError);
    return { observed: false, reason: `tsc not spawnable: ${detail}` };
  }
  if (run.timedOut) return { observed: false, reason: "tsc did not finish inside its wall-clock bound" };
  if (run.signal) return { observed: false, reason: `tsc was killed by signal ${run.signal}` };

  if (run.unparsedErrorLineCount > 0) {
    return {
      observed: false,
      reason:
        `${run.unparsedErrorLineCount} line(s) carried "error TS" but did not parse as a diagnostic. ` +
        "The display format drifted; counts from this capture are not trustworthy.",
    };
  }
  if (run.exitCode !== 0 && run.parsedTotal === 0) {
    return {
      observed: false,
      reason:
        `tsc exited ${run.exitCode} but zero diagnostics were parsed. ` +
        "A non-zero exit with no readable output is a broken capture, not a clean program.",
    };
  }
  if (run.exitCode === 0 && run.parsedTotal > 0) {
    return {
      observed: false,
      reason:
        `tsc exited 0 but ${run.parsedTotal} diagnostics were parsed. ` +
        "Exit code and output disagree, so neither can be trusted as the verdict.",
    };
  }
  if (run.summary && run.summary.total !== run.parsedTotal) {
    return {
      observed: false,
      reason:
        `parsed total ${run.parsedTotal} disagrees with tsc's own summary of ${run.summary.total} errors. ` +
        "The parse is incomplete.",
    };
  }
  return { observed: true };
}

/**
 * Compare measured per-file counts against the committed ceiling. Pure.
 *
 * Per-file, not just totals: a total is a weak witness. An author can fix three errors in file A
 * and introduce three in file B and the total never moves, which is the laundering case this
 * ratchet exists to catch, and the same is true of a fix in A paid for by a new error in the
 * untouched file C.
 *
 * @param {Map<string, number>} measured
 * @param {Map<string, number>} ledger
 * @returns {{ rises: {file: string, ceiling: number, measured: number}[],
 *            drops: {file: string, ceiling: number, measured: number}[],
 *            equal: number, riseTotal: number, dropTotal: number }}
 */
export function compareMeasuredToLedger(measured, ledger) {
  const rises = [];
  const drops = [];
  let equal = 0;

  const files = new Set([...measured.keys(), ...ledger.keys()]);
  for (const file of [...files].sort()) {
    const ceiling = ledger.get(file) ?? 0;
    const now = measured.get(file) ?? 0;
    if (now > ceiling) rises.push({ file, ceiling, measured: now });
    else if (now < ceiling) drops.push({ file, ceiling, measured: now });
    else equal += 1;
  }

  const sum = (rows) => rows.reduce((a, r) => a + (r.measured - r.ceiling), 0);
  return { rises, drops, equal, riseTotal: sum(rises), dropTotal: sum(drops) };
}

/** Load the ledger, refusing to treat a corrupt or absent one as "zero errors allowed". */
export function readLedger(ledgerPath = join(REPO_ROOT, LEDGER_REL)) {
  if (!existsSync(ledgerPath)) {
    return { error: `no ledger at ${LEDGER_REL}. Create it with: pnpm check:dashboard-test-check-budget --strict --update-baseline` };
  }
  let raw;
  try {
    raw = readFileSync(ledgerPath, "utf8");
  } catch (err) {
    return { error: `ledger ${LEDGER_REL} could not be read: ${err?.message ?? err}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    /*
    FNXC:DashboardTestCheckBudget 2026-12-01-23:19:
    Same lesson lifecycle-column-census.mjs recorded twice in one program: a rebase leaves merge
    conflict markers in a derived ledger, the operator runs --update-baseline to fix it, the parse
    dies with a byte offset and no remedy, and the conflicted file gets staged anyway. Name the
    real cause and the fix.
    */
    const conflicted = /^(<{7}|={7}|>{7})/m.test(raw);
    const extra = conflicted ? " It still contains MERGE CONFLICT MARKERS from a rebase or cherry-pick." : "";
    return { error: `ledger ${LEDGER_REL} is not valid JSON (${err.message}).${extra} It is derived, so regenerate it: pnpm check:dashboard-test-check-budget --strict --update-baseline` };
  }
  const byFileRaw = parsed?.byFile;
  if (!byFileRaw || typeof byFileRaw !== "object" || Array.isArray(byFileRaw)) {
    return { error: `ledger ${LEDGER_REL} has no "byFile" object` };
  }
  const byFile = new Map();
  for (const [file, ceiling] of Object.entries(byFileRaw)) {
    if (!Number.isInteger(ceiling) || ceiling < 1) {
      return { error: `ledger ${LEDGER_REL} has a non-positive or non-integer ceiling for ${file}: ${JSON.stringify(ceiling)}` };
    }
    byFile.set(file, ceiling);
  }
  return { ledger: { ...parsed, byFile } };
}

/**
 * Spawn the real compiler. This is the ONLY function in this file that spawns, and the regression
 * suite never calls it: every decision above is pure and exercised against canned output, per the
 * repo's standing no-slow-tests rule.
 *
 * Bounded on purpose. `execSync` of an unbounded whole-program compile would hang the check
 * forever on a wedged tsc; `scripts/verify-fast.mjs` is the precedent for a wall-clock bound.
 * `scripts/lib/run-vitest-watchdog.mjs` is not reused because it hardcodes `stdio: "inherit"` and
 * this check must capture the diagnostics rather than stream them.
 */
export function runTestCheck({
  spawnFn = spawn,
  budgetMs = DEFAULT_BUDGET_MS,
  cwd = REPO_ROOT,
  log = console.error,
  label = "dashboard test-check",
} = {}) {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawnFn(TSC_COMMAND, TSC_ARGS, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      resolvePromise({ spawnError: err, exitCode: null, stdout: "", timedOut: false, signal: null });
      return;
    }

    const chunks = [];
    let settled = false;
    let timedOut = false;
    if (child?.stdout?.on) child.stdout.on("data", (d) => chunks.push(d));
    if (child?.stderr?.on) child.stderr.on("data", (d) => chunks.push(d));

    const timer = setTimeout(() => {
      timedOut = true;
      log(`[test-check-budget] bound reached (${budgetMs}ms); killing ${label}`);
      try {
        child.kill("SIGKILL");
      } catch {
        /* already gone */
      }
    }, budgetMs);
    timer.unref?.();

    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(result);
    };

    if (typeof child?.once !== "function") {
      settle({ spawnError: new Error("spawn returned no ChildProcess"), exitCode: null, stdout: "", timedOut: false, signal: null });
      return;
    }
    child.once("error", (err) => settle({ spawnError: err, exitCode: null, stdout: chunks.join(""), timedOut: false, signal: null }));
    child.once("close", (code, signal) =>
      settle({ spawnError: null, exitCode: code, stdout: chunks.join(""), timedOut, signal: timedOut ? null : signal }),
    );
  });
}

/** Build the ledger payload for a deliberate re-record. */
export function buildLedgerPayload(measured, { measuredAt, measuredSha }) {
  const byFile = Object.fromEntries([...measured.byFile.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));
  return {
    program: PROGRAM_REL,
    command: TSC_COMMAND_LINE,
    measuredAt,
    measuredSha,
    measuredTotal: measured.total,
    byFile,
  };
}

function gitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", cwd: REPO_ROOT }).trim();
  } catch {
    return "unknown";
  }
}

export async function main(argv = process.argv.slice(2), {
  runFn = runTestCheck,
  ledgerPath = join(REPO_ROOT, LEDGER_REL),
  log = console.log,
  errLog = console.error,
  now = () => new Date().toISOString(),
} = {}) {
  const strict = argv.includes("--strict");
  const updateBaseline = argv.includes("--update-baseline");
  const exact = argv.includes("--exact");

  // A re-record reads the compiler output and nothing else, but it must still refuse to record a
  // state it could not observe: recording from a blind run puts "we saw nothing" into the ledger
  // as "this is the allowed level".
  const run = await runFn({ log: errLog });
  const parsed = parseTestCheckOutput(run.stdout);
  const observation = classifyRunObservation({
    spawnError: run.spawnError,
    exitCode: run.exitCode,
    timedOut: run.timedOut,
    signal: run.signal,
    parsedTotal: parsed.total,
    unparsedErrorLineCount: parsed.unparsedErrorLines.length,
    summary: parsed.summary,
  });

  if (!observation.observed) {
    errLog(`${INFRA_FAILURE_TOKEN}: ${observation.reason}`);
    for (const line of parsed.unparsedErrorLines.slice(0, 5)) errLog(`  unparsed: ${line}`);
    errLog(`${INFRA_FAILURE_TOKEN}: refusing to report a verdict or re-record the ledger from a run that could not see the program.`);
    return 1;
  }

  const ledgerRead = readLedger(ledgerPath);

  if (updateBaseline) {
    if (ledgerRead.error && existsSync(ledgerPath)) {
      // Refuse to overwrite a corrupt ledger the way the census does: regeneration must be a
      // deliberate act with the corruption named, never a side effect of a command that looks done.
      errLog(`${INFRA_FAILURE_TOKEN}: --update-baseline refusing to run against an unreadable ledger.`);
      errLog(`  ${ledgerRead.error}`);
      return 1;
    }
    const payload = buildLedgerPayload(parsed, { measuredAt: now(), measuredSha: gitHead() });
    writeFileSync(ledgerPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    log(`test-check-budget: recorded ${payload.measuredTotal} errors across ${parsed.fileCount} files into ${LEDGER_REL}`);
    log("  Re-recording is only honest for a change a reviewer can see in the diff. A rise is fixed by fixing the test.");
    return 0;
  }

  if (ledgerRead.error) {
    errLog(`${INFRA_FAILURE_TOKEN}: ${ledgerRead.error}`);
    return 1;
  }
  const ledger = ledgerRead.ledger;
  const ledgerByFile = ledger.byFile;

  if (ledgerByFile.size === 0 && parsed.total > 0) {
    errLog(
      `${INFRA_FAILURE_TOKEN}: the ledger is EMPTY but the program reports ${parsed.total} errors. ` +
        "An empty ceiling map against a non-empty program means every error is unallowed, which is a ledger that was never recorded, not a rule.",
    );
    return 1;
  }

  const diff = compareMeasuredToLedger(parsed.byFile, ledgerByFile);
  const recordedTotal = ledger.measuredTotal ?? [...ledgerByFile.values()].reduce((a, b) => a + b, 0);

  log(
    `dashboard test-check: measured ${parsed.total} errors in ${parsed.fileCount} files; ` +
      `ledger records ${recordedTotal} as the ceiling across ${ledgerByFile.size} files.`,
  );

  if (diff.rises.length > 0) {
    errLog(`dashboard test-check: ${diff.rises.length} file(s) are ABOVE their recorded ceiling (+${diff.riseTotal} errors).`);
    for (const r of diff.rises) {
      errLog(`  RISE ${r.file}: ceiling ${r.ceiling}, measured ${r.measured} (+${r.measured - r.ceiling})`);
    }
    errLog(
      "  Fix the test that no longer type-checks. Do NOT resolve this with --update-baseline: that " +
        "promotes the regression into the ceiling and makes the next one free.",
    );
    // `--exact` subsumes `--strict`: it already refuses every divergence, so it refuses a rise too.
    if (strict || exact) return 1;
  }

  if (diff.drops.length > 0) {
    log(`dashboard test-check: ${diff.drops.length} file(s) are BELOW their recorded ceiling (${diff.dropTotal} errors).`);
    for (const d of diff.drops.slice(0, 10)) log(`  drop ${d.file}: ceiling ${d.ceiling}, measured ${d.measured}`);
    log("  The ledger can be tightened: pnpm check:dashboard-test-check-budget --strict --update-baseline");
    if (exact) {
      errLog("dashboard test-check --exact: a DROP is a divergence too, and this run was asked to fail on any.");
      return 1;
    }
  }

  if (diff.rises.length === 0) {
    log("dashboard test-check: no per-file rise. The gate's rule is \"no rise over the recorded ceiling\", not \"zero\".");
  }
  return 0;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().then((code) => {
    process.exit(code);
  });
}
