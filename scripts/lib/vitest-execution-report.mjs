#!/usr/bin/env node
/**
 * FNXC:GateExecutionEvidence 2026-11-30-22:34 (RUFU-1041):
 * The one reader for "did a Vitest lane actually execute anything?". It exists because a Vitest
 * exit code answers a different question than the one a blocking gate has to ask. Measured on the
 * blocking PostgreSQL lane with this repo's Vitest (v4.1.10): when the server refused the probe
 * identity, every `pgDescribe` became `describe.skip`, the run printed `Test Files 3 skipped (3)` /
 * `Tests 13 skipped (13)`, the JSON report said `numTotalTests: 13, numPendingTests: 13,
 * numPassedTests: 0` with `success: true`, EACH FILE'S OWN `status` was `"passed"`, and the process
 * exited 0 — so the only merge-blocking PostgreSQL carrier turned a green gate into a claim about
 * invariants it had never run. That is the same false-green family as RUFU-425's verification gate
 * that reported `pass` for a suite executed in an empty directory.
 *
 * Two consequences shape this file:
 *   1. Executed count is derived from PER-TEST statuses, never from a file status, because the
 *      measured all-skipped artifact reports `status: "passed"` on every file while naming all 13
 *      assertions `"skipped"`.
 *   2. Aggregate counters (`numTotalTests` minus the pending/todo counters) are a fallback, used only
 *      when the report carries no per-test statuses at all — a report that has them must never be
 *      re-derived from a number that cannot distinguish skipped from executed.
 *
 * The verdict vocabulary is closed and ordered, and the order is the contract shared with
 * `assert-engine-slow-nonempty.mjs` (which already refused zero-execution for its own lane) and with
 * `assert-pg-gate-executed.mjs`: a fact about the missing/broken evidence outranks a fact about the
 * run, and a run that executed nothing outranks Vitest's own opinion about passing. stdlib only.
 */

/** Statuses that prove a test body actually ran. */
const EXECUTED_STATUSES = new Set(["passed", "failed"]);
/** Statuses that prove a registered test was NOT executed. */
const SKIPPED_STATUSES = new Set(["skipped", "pending", "todo"]);

/** Closed verdict vocabulary; the array order IS the precedence order. */
export const PG_GATE_VERDICTS = Object.freeze([
  "missing-report",
  "unparseable",
  "executed-none",
  "reported-failure",
  "all-skipped",
  "passed",
]);

function asNonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function fileEntries(report) {
  return Array.isArray(report?.testResults) ? report.testResults : [];
}

/** Every `assertionResults[].status` string the report carries, flattened across files. */
function collectStatuses(report) {
  const statuses = [];
  for (const file of fileEntries(report)) {
    const assertions = Array.isArray(file?.assertionResults) ? file.assertionResults : [];
    for (const assertion of assertions) {
      if (typeof assertion?.status === "string") statuses.push(assertion.status);
    }
  }
  return statuses;
}

/**
 * Count what a Vitest json report proves about execution.
 *
 * `files` is the number of test files the report carries (the reporter's `numTotalTestSuites`
 * counts nested suites, so it is never the file count — measured 6 against 3 files). `total` falls
 * back to the sum of `assertionResults` lengths when `numTotalTests` is absent, which is the same
 * fallback `assert-engine-slow-nonempty.mjs` already used. `executed` and `skipped` come from
 * per-test statuses whenever the report carries any; otherwise they fall back to the aggregates.
 */
export function countVitestExecution(report) {
  const entries = fileEntries(report);
  const statuses = collectStatuses(report);
  const totalsFromStatuses = statuses.length > 0;

  const passed = totalsFromStatuses
    ? statuses.filter((status) => status === "passed").length
    : asNonNegativeNumber(report?.numPassedTests);
  const failed = totalsFromStatuses
    ? statuses.filter((status) => status === "failed").length
    : asNonNegativeNumber(report?.numFailedTests);
  const skipped = totalsFromStatuses
    ? statuses.filter((status) => SKIPPED_STATUSES.has(status)).length
    : asNonNegativeNumber(report?.numPendingTests) + asNonNegativeNumber(report?.numTodoTests);
  const executed = totalsFromStatuses
    ? statuses.filter((status) => EXECUTED_STATUSES.has(status)).length
    : Math.max(0, asNonNegativeNumber(report?.numTotalTests) - skipped);

  const total =
    typeof report?.numTotalTests === "number"
      ? asNonNegativeNumber(report.numTotalTests)
      : entries.reduce((sum, file) => sum + (Array.isArray(file?.assertionResults) ? file.assertionResults.length : 0), 0);

  return { files: entries.length, total, executed, skipped, passed, failed };
}

/**
 * Decide whether a lane may be treated as having executed its checks.
 *
 * @param {object} input
 * @param {object|string|null|undefined} input.report  Parsed report, the raw text (parsed here), or
 *   null/undefined for "the reporter wrote nothing".
 * @param {number} [input.code]  The Vitest process exit code (anything non-zero is a failure the
 *   caller mirrors unchanged; a non-number is treated as 0 so a signal-killed caller must decide).
 * @param {number} [input.minExecuted]  Smallest number of executed tests that still counts as a run.
 * @returns {{ ok: boolean, verdict: string, counts: {files:number,total:number,executed:number,skipped:number,passed:number,failed:number} }}
 */
export function evaluateVitestExecution({ report, code = 0, minExecuted = 1 } = {}) {
  const emptyCounts = { files: 0, total: 0, executed: 0, skipped: 0, passed: 0, failed: 0 };
  if (report === null || report === undefined) {
    return { ok: false, verdict: "missing-report", counts: emptyCounts };
  }

  let parsed = report;
  if (typeof report === "string") {
    try {
      parsed = JSON.parse(report);
    } catch {
      return { ok: false, verdict: "unparseable", counts: emptyCounts };
    }
  }
  if (typeof parsed !== "object" || Array.isArray(parsed) || parsed === null) {
    return { ok: false, verdict: "unparseable", counts: emptyCounts };
  }

  const counts = countVitestExecution(parsed);
  if (counts.total === 0) {
    return { ok: false, verdict: "executed-none", counts };
  }

  const exitCode = Number.isInteger(code) ? code : 0;
  if (exitCode !== 0) {
    return { ok: false, verdict: "reported-failure", counts };
  }

  if (counts.executed < minExecuted) {
    return { ok: false, verdict: "all-skipped", counts };
  }

  return { ok: true, verdict: "passed", counts };
}
