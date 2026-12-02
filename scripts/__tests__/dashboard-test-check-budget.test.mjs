/*
FNXC:DashboardTestCheckBudget 2026-12-01-23:25 (RUFU-1085):
Regression suite for scripts/check-dashboard-test-check-budget.mjs, the gate that holds a
committed per-file ceiling over packages/dashboard/tsconfig.test-check.json.

Measured at sha 28b849e85ee9eabeb4c7d3acdefcda3deb3f2594 on 2026-12-01: 624 errors across 159
files. The required `Typecheck` job used to claim that program was green while reporting exactly
that, so the gate's rule is now "no rise over the recorded ceiling" and this file is the evidence
that the new rule actually bites.

NO tsc SPAWN HERE, per the repo's standing no-slow-tests rule. Every decision in the guard is a
pure function or sits behind an injected `runFn`/`ledgerPath`, so the whole contract is exercised
against canned compiler output in milliseconds. `runTestCheck` is the single function this suite
never calls, which is what keeps the spawn untested-by-necessity rather than untested-by-accident.

The cases are not arbitrary: each one is a way a red base got handed on before. A per-file rise is
the regression itself; redistribution and cross-file laundering are how a total stays flat while
quality falls (why the ledger is PER-FILE and not one number); the blindness cases are how a check
that saw nothing prints success; and the ledger-integrity case is how a recorded number drifts
away from the files it names.
*/
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const GUARD_PATH = join(REPO_ROOT, "scripts", "check-dashboard-test-check-budget.mjs");
const LEDGER_PATH = join(REPO_ROOT, "scripts", "lib", "dashboard-test-check-baseline.json");

// Imported dynamically through a file URL so the guard's `invokedDirectly` guard keeps main()
// from running on import. Importing it is also how the tests read the real exported constants
// rather than restating them, which is what makes the assertions about drift meaningful.
const guard = await import(pathToFileURL(GUARD_PATH).href);
const {
  INFRA_FAILURE_TOKEN,
  TSC_COMMAND_LINE,
  parseTestCheckOutput,
  classifyRunObservation,
  compareMeasuredToLedger,
  normalizeDiagnosticPath,
  buildLedgerPayload,
  main,
} = guard;

/* ------------------------------------------------------------------ helpers */

/** Build compiler output the way `tsc --pretty false` really prints it: one diagnostic at column
 *  0, every elaboration indented, plus the pnpm wrapper noise that trails a `--filter exec` run. */
function tscOutput(countsByEmittedPath, { elaborations = false, noise = true, summary = null } = {}) {
  const lines = [];
  for (const [emittedPath, count] of Object.entries(countsByEmittedPath)) {
    for (let i = 1; i <= count; i += 1) {
      lines.push(`${emittedPath}(${i},1): error TS2322: Type 'x' is not assignable to type 'y'.`);
      if (elaborations) lines.push(`  Type 'x' has no properties in common with type 'y'.`);
    }
  }
  if (summary !== null) lines.push(`Found ${summary} errors in ${Object.keys(countsByEmittedPath).length} files.`);
  if (noise) lines.push("undefined", join(REPO_ROOT, "packages", "dashboard"), "  ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL  Command failed");
  return `${lines.join("\n")}\n`;
}

/** Substitute for the compiler: returns a canned run, never spawns. */
function fakeRun({ stdout = "", exitCode = 2, spawnError = null, timedOut = false, signal = null } = {}) {
  return async () => ({ spawnError, exitCode, stdout, timedOut, signal });
}

function captureLogs() {
  const out = [];
  const err = [];
  return { out, err, log: (m) => out.push(String(m)), errLog: (m) => err.push(String(m)) };
}

function tempLedger(byFile, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fn-1085-"));
  const path = join(dir, "ledger.json");
  writeFileSync(path, JSON.stringify({ program: "p", command: TSC_COMMAND_LINE, measuredTotal: 0, byFile, ...extra }), "utf8");
  return { dir, path };
}

const APP_A = "packages/dashboard/app/components/__tests__/A.test.tsx";
const APP_B = "packages/dashboard/app/components/__tests__/B.test.tsx";
const EMITTED_A = "app/components/__tests__/A.test.tsx";
const EMITTED_B = "app/components/__tests__/B.test.tsx";

/* ------------------------------------------------------- path normalization */

test("diagnostic paths become repo-relative ledger keys, not cwd-relative ones", () => {
  // tsc runs with cwd = packages/dashboard, so it prints `app/...`; the ledger must not.
  assert.equal(normalizeDiagnosticPath(EMITTED_A), APP_A);
  // The program's reach exceeds its include: plugins and core resolve into the same capture.
  // Keying these under packages/dashboard/ would put one file under two keys, where a drop in
  // one silently pays for a rise in the other.
  assert.equal(
    normalizeDiagnosticPath("../../plugins/fusion-plugin-todos/src/dashboard/TodoView.tsx"),
    "plugins/fusion-plugin-todos/src/dashboard/TodoView.tsx",
  );
  assert.equal(
    normalizeDiagnosticPath("../../packages/core/src/task-store/index.ts"),
    "packages/core/src/task-store/index.ts",
  );
});

/* ------------------------------------------------------------------ parsing */

test("parser counts one line per diagnostic and ignores elaborations and pnpm noise", () => {
  const parsed = parseTestCheckOutput(tscOutput({ [EMITTED_A]: 3 }, { elaborations: true, noise: true }));
  assert.equal(parsed.total, 3, "indented elaborations must not be counted as diagnostics");
  assert.equal(parsed.fileCount, 1);
  assert.equal(parsed.byFile.get(APP_A), 3);
  assert.deepEqual(parsed.unparsedErrorLines, []);
  assert.equal(parsed.summary, null, "--pretty false prints no summary line, and the parser must not invent one");
});

test("parser splits per file, which is what makes a redistribution visible", () => {
  const parsed = parseTestCheckOutput(tscOutput({ [EMITTED_A]: 5, [EMITTED_B]: 2 }));
  assert.equal(parsed.total, 7);
  assert.equal(parsed.byFile.get(APP_A), 5);
  assert.equal(parsed.byFile.get(APP_B), 2);
});

test("a line that carries 'error TS' but will not parse is reported, not dropped", () => {
  // This is the display-format-drift witness that stands in for the summary line, which
  // --pretty false does not print at all.
  const parsed = parseTestCheckOutput("error TS: malformed without a location\n");
  assert.equal(parsed.total, 0);
  assert.equal(parsed.unparsedErrorLines.length, 1);
});

test("parser reads the summary line when one is present, in both of its shapes", () => {
  const many = parseTestCheckOutput(`app/x.test.ts(1,1): error TS2322: a.\nFound 3 errors in 2 files.\n`);
  assert.deepEqual(many.summary, { total: 3, fileCount: 2 });
  const one = parseTestCheckOutput(`app/x.test.ts(1,1): error TS2322: a.\nFound 2 errors in the same file, starting at: app/x.test.ts:1\n`);
  assert.deepEqual(one.summary, { total: 2, fileCount: 1 });
});

/* ---------------------------------------------------------------- blindness */

test("a non-zero exit with zero parsed diagnostics is blindness, not a clean program", () => {
  const verdict = classifyRunObservation({ exitCode: 2, parsedTotal: 0, unparsedErrorLineCount: 0, summary: null });
  assert.equal(verdict.observed, false);
  assert.match(verdict.reason, /non-zero exit with no readable output/);
});

test("a zero exit that still yielded diagnostics is blindness in the other direction", () => {
  const verdict = classifyRunObservation({ exitCode: 0, parsedTotal: 4, unparsedErrorLineCount: 0, summary: null });
  assert.equal(verdict.observed, false);
  assert.match(verdict.reason, /Exit code and output disagree/);
});

test("unparsed error-carrying lines refuse the run, because the format drifted", () => {
  const verdict = classifyRunObservation({ exitCode: 2, parsedTotal: 1, unparsedErrorLineCount: 2, summary: null });
  assert.equal(verdict.observed, false);
  assert.match(verdict.reason, /display format drifted/);
});

test("a parsed total that disagrees with the summary line refuses the run", () => {
  const verdict = classifyRunObservation({ exitCode: 2, parsedTotal: 9, unparsedErrorLineCount: 0, summary: { total: 11, fileCount: 2 } });
  assert.equal(verdict.observed, false);
  assert.match(verdict.reason, /disagrees with tsc's own summary/);
});

test("a run with no summary at all is still observed when exit code and counts agree", () => {
  // The shipped reality: --pretty false never prints a summary. If agreement required one, the
  // guard would refuse every real run it is asked to judge.
  const verdict = classifyRunObservation({ exitCode: 2, parsedTotal: 624, unparsedErrorLineCount: 0, summary: null });
  assert.equal(verdict.observed, true);
});

test("a spawn failure and a watchdog timeout are both blindness", () => {
  assert.equal(classifyRunObservation({ spawnError: new Error("ENOENT pnpm"), exitCode: null, parsedTotal: 0, unparsedErrorLineCount: 0 }).observed, false);
  assert.equal(classifyRunObservation({ exitCode: null, timedOut: true, parsedTotal: 0, unparsedErrorLineCount: 0 }).observed, false);
});

/* -------------------------------------------------------------- comparison */

test("a per-file rise is detected with its ceiling and measured count", () => {
  const diff = compareMeasuredToLedger(new Map([[APP_A, 6]]), new Map([[APP_A, 5]]));
  assert.equal(diff.rises.length, 1);
  assert.deepEqual(diff.rises[0], { file: APP_A, ceiling: 5, measured: 6 });
  assert.equal(diff.riseTotal, 1);
});

test("an equal count is neither a rise nor a drop", () => {
  const diff = compareMeasuredToLedger(new Map([[APP_A, 5]]), new Map([[APP_A, 5]]));
  assert.equal(diff.rises.length, 0);
  assert.equal(diff.drops.length, 0);
});

test("a file the ledger never named starts at ceiling zero, so any error there is a rise", () => {
  const diff = compareMeasuredToLedger(new Map([[APP_B, 1]]), new Map([[APP_A, 1]]));
  assert.equal(diff.rises.length, 1);
  assert.equal(diff.rises[0].file, APP_B);
  assert.equal(diff.rises[0].ceiling, 0);
});

test("a fix in file A may not pay for new errors in file B (the laundering case)", () => {
  // Totals: 8 before, 8 after. A total-only check is green here and is the hole this ratchet
  // exists to close.
  const measured = new Map([[APP_A, 2], [APP_B, 6]]);
  const ledger = new Map([[APP_A, 5], [APP_B, 3]]);
  const diff = compareMeasuredToLedger(measured, ledger);
  assert.equal(diff.rises.length, 1, "B rose while A dropped; the total hides it");
  assert.equal(diff.rises[0].file, APP_B);
});

test("the same total redistributed across files is refused", () => {
  const measured = new Map([[APP_A, 4], [APP_B, 4]]);
  const ledger = new Map([[APP_A, 6], [APP_B, 2]]);
  const diff = compareMeasuredToLedger(measured, ledger);
  assert.equal(diff.riseTotal + diff.dropTotal, 0, "totals agree exactly");
  assert.equal(diff.rises.length, 1);
  assert.equal(diff.drops.length, 1);
});

/* ------------------------------------------------------- main(), no compiler */

test("a rise is refused and the report names the file, the ceiling and the measured count", async () => {
  const { dir, path } = tempLedger({ [APP_A]: 2 });
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 3 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 1);
    const report = logs.err.join("\n");
    assert.match(report, /RISE/);
    assert.match(report, /packages\/dashboard\/app\/components\/__tests__\/A\.test\.tsx/);
    assert.match(report, /ceiling 2/);
    assert.match(report, /measured 3/);
    assert.match(report, /--update-baseline/, "the refusal must name the escape hatch it forbids");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a matching ledger passes and the guard states its own rule as no-rise, not zero", async () => {
  const { dir, path } = tempLedger({ [APP_A]: 3 });
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 3 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 0);
    assert.match(logs.out.join("\n"), /no rise over the recorded ceiling/, "not \"zero\"");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a drop passes and reports that the ledger may be tightened, without writing it", async () => {
  const { dir, path } = tempLedger({ [APP_A]: 9 });
  const before = readFileSync(path, "utf8");
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 4 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 0, "improving is never a failure");
    assert.match(logs.out.join("\n"), /can be tightened/);
    assert.equal(readFileSync(path, "utf8"), before, "a drop must not silently rewrite the ledger");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--exact refuses a drop too, because it was asked to refuse any divergence", async () => {
  const { dir, path } = tempLedger({ [APP_A]: 9 });
  const logs = captureLogs();
  try {
    const code = await main(["--strict", "--exact"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 4 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 1);
    assert.match(logs.err.join("\n"), /DROP is a divergence/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the laundering case is refused end to end, not just in the comparator", async () => {
  const { dir, path } = tempLedger({ [APP_A]: 5, [APP_B]: 3 });
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 2, [EMITTED_B]: 6 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 1);
    assert.match(logs.err.join("\n"), /RISE .*B\.test\.tsx/s);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a blind run prints the infrastructure-failure token and never a pass", async () => {
  const { dir, path } = tempLedger({ [APP_A]: 3 });
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: "some unrelated failure\n", exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 1);
    assert.match(logs.err.join("\n"), new RegExp(INFRA_FAILURE_TOKEN));
    assert.doesNotMatch(logs.out.join("\n"), /no per-file rise/, "blindness must not also print a verdict");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a missing ledger refuses instead of treating 'no ceiling recorded' as 'zero allowed'", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fn-1085-"));
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 3 }), exitCode: 2 }),
      ledgerPath: join(dir, "does-not-exist.json"),
      ...logs,
    });
    assert.equal(code, 1);
    assert.match(logs.err.join("\n"), new RegExp(INFRA_FAILURE_TOKEN));
    assert.match(logs.err.join("\n"), /no ledger at/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an unparseable ledger refuses, and names the regeneration remedy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fn-1085-"));
  const path = join(dir, "ledger.json");
  writeFileSync(path, "{ \"byFile\": \n<<<<<<< HEAD\n", "utf8");
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 3 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 1);
    assert.match(logs.err.join("\n"), new RegExp(INFRA_FAILURE_TOKEN));
    assert.match(logs.err.join("\n"), /not valid JSON/);
    assert.match(logs.err.join("\n"), /MERGE CONFLICT MARKERS/, "the real cause of a corrupt derived ledger");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an empty ledger against a non-empty program refuses rather than passing everything", async () => {
  const { dir, path } = tempLedger({});
  const logs = captureLogs();
  try {
    const code = await main(["--strict"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 3 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 1);
    assert.match(logs.err.join("\n"), new RegExp(INFRA_FAILURE_TOKEN));
    assert.match(logs.err.join("\n"), /ledger is EMPTY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--update-baseline refuses to overwrite a corrupt ledger it cannot read", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fn-1085-"));
  const path = join(dir, "ledger.json");
  writeFileSync(path, "{ not json", "utf8");
  const before = readFileSync(path, "utf8");
  const logs = captureLogs();
  try {
    const code = await main(["--strict", "--update-baseline"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 3 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 1);
    assert.equal(readFileSync(path, "utf8"), before, "a command that looks done must not clobber the corruption it hid");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--update-baseline records a clean run, including the command that produced it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fn-1085-"));
  const path = join(dir, "ledger.json");
  const logs = captureLogs();
  try {
    const code = await main(["--strict", "--update-baseline"], {
      runFn: fakeRun({ stdout: tscOutput({ [EMITTED_A]: 3 }), exitCode: 2 }),
      ledgerPath: path,
      ...logs,
    });
    assert.equal(code, 0);
    const written = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(written.measuredTotal, 3);
    assert.equal(written.byFile[APP_A], 3);
    assert.equal(written.command, TSC_COMMAND_LINE, "the ledger must describe the command actually run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ------------------------------------------- committed-ledger machine invariants */

test("the committed ledger is internally coherent and points at files that exist", () => {
  const ledger = JSON.parse(readFileSync(LEDGER_PATH, "utf8"));
  const entries = Object.entries(ledger.byFile ?? {});

  assert.ok(entries.length > 0, "an empty ledger would make every future error free");
  for (const [file, ceiling] of entries) {
    assert.ok(Number.isInteger(ceiling) && ceiling > 0, `${file} has a non-positive ceiling: ${ceiling}`);
    assert.ok(existsSync(join(REPO_ROOT, file)), `${file} is in the ledger but not on disk`);
    assert.ok(!file.startsWith("./") && !file.includes(".."), `${file} is not a clean repo-relative key`);
  }

  const sum = entries.reduce((a, [, n]) => a + n, 0);
  assert.equal(sum, ledger.measuredTotal, "the per-file ceilings must add up to the recorded total");
  assert.equal(entries.length, new Set(entries.map(([f]) => f)).size, "byFile keys must be unique");
  assert.match(ledger.command, /-p tsconfig\.test-check\.json/, "the ledger must name the program it ceilings");
  assert.match(ledger.measuredSha, /^[0-9a-f]{40}$/, "the measurement must be attributable to a commit");
  assert.ok(!Number.isNaN(Date.parse(ledger.measuredAt)), "the measurement must carry a real instant");
});

test("the ledger records the program the guard compiles, so neither can silently shrink", () => {
  const ledger = JSON.parse(readFileSync(LEDGER_PATH, "utf8"));
  assert.equal(ledger.command, TSC_COMMAND_LINE);
  assert.ok(TSC_COMMAND_LINE.includes("-p tsconfig.test-check.json"));
});

test("buildLedgerPayload orders by descending count so a reviewer reads the worst rows first", () => {
  const parsed = parseTestCheckOutput(tscOutput({ [EMITTED_A]: 1, [EMITTED_B]: 7 }));
  const payload = buildLedgerPayload(parsed, { measuredAt: "2026-12-01T00:00:00.000Z", measuredSha: "0".repeat(40) });
  const keys = Object.keys(payload.byFile);
  assert.deepEqual(keys, [APP_B, APP_A]);
  assert.equal(payload.measuredTotal, 8);
});
