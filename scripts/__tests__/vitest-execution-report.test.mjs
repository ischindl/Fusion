import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { countVitestExecution, evaluateVitestExecution } from "../lib/vitest-execution-report.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name) => JSON.parse(readFileSync(join(here, "fixtures", name), "utf8"));

/*
FNXC:GateExecutionEvidence 2026-11-30-22:34 (RUFU-1041):
These cases name an input state and the observable verdict, never a source-text fragment. The two
fixtures are CAPTURED artifacts of the real blocking lane: `pg-gate-report-all-skipped.json` is the
measured run that printed `Test Files 3 skipped (3) / Tests 13 skipped (13)` and exited 0, and
`pg-gate-report-populated.json` is the same three files green at 13/13. The populated case is what
keeps the guard from being vacuous — a refusal-only guard would pass a lane that ran nothing forever.
*/

test("populated captured report counts 13 executed and verdicts passed", () => {
  const counts = countVitestExecution(fixture("pg-gate-report-populated.json"));
  assert.equal(counts.files, 3, "three canary files were reported");
  assert.equal(counts.total, 13);
  assert.equal(counts.executed, 13);
  assert.equal(counts.skipped, 0);
  assert.equal(counts.passed, 13);
  assert.equal(counts.failed, 0);

  const verdict = evaluateVitestExecution({ report: fixture("pg-gate-report-populated.json"), code: 0 });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.verdict, "passed");
  assert.equal(verdict.counts.executed, 13);
});

test("all-skipped captured report refuses: it exited 0 and every file claimed passed", () => {
  const report = fixture("pg-gate-report-all-skipped.json");
  // The measured artifact this card exists to refuse, restated so a fixture refresh cannot lose it.
  assert.equal(report.numTotalTests, 13);
  assert.equal(report.numPendingTests, 13);
  assert.equal(report.numPassedTests, 0);
  assert.equal(report.success, true);
  assert.deepEqual(
    [...new Set(report.testResults.flatMap((file) => file.assertionResults.map((entry) => entry.status)))],
    ["skipped"],
    "every registered assertion was skipped",
  );
  for (const file of report.testResults) {
    // The per-file status is "passed" even though nothing ran, which is why file status is unreadable here.
    assert.equal(file.status, "passed");
  }

  const counts = countVitestExecution(report);
  assert.equal(counts.files, 3);
  assert.equal(counts.total, 13);
  assert.equal(counts.executed, 0);
  assert.equal(counts.skipped, 13);

  const verdict = evaluateVitestExecution({ report, code: 0 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.verdict, "all-skipped");
});

test("zero registered tests is membership drift, reported distinctly from a skip", () => {
  const report = { numTotalTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [] };
  assert.deepEqual(countVitestExecution(report), {
    files: 0,
    total: 0,
    executed: 0,
    skipped: 0,
    passed: 0,
    failed: 0,
  });
  const verdict = evaluateVitestExecution({ report, code: 0 });
  assert.equal(verdict.verdict, "executed-none");
  assert.equal(verdict.ok, false);
});

test("a non-zero Vitest exit is a reported failure even when the report is populated", () => {
  const verdict = evaluateVitestExecution({ report: fixture("pg-gate-report-populated.json"), code: 1 });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.verdict, "reported-failure");
  assert.equal(verdict.counts.executed, 13, "the caller still mirrors the code, so counts stay visible");
});

test("a partially skipped run executed its remaining tests and passes", () => {
  const report = fixture("pg-gate-report-populated.json");
  // Turn one executed case into a skip: the lane still carried its invariant, so it stays green.
  report.testResults[0].assertionResults[0].status = "skipped";
  report.numPendingTests = 1;
  report.numPassedTests = 12;

  const counts = countVitestExecution(report);
  assert.equal(counts.executed, 12);
  assert.equal(counts.skipped, 1);
  const verdict = evaluateVitestExecution({ report, code: 0 });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.verdict, "passed");
});

test("a report without per-test statuses falls back to the aggregate counters", () => {
  // No assertionResults at all: the aggregate fallback is the only available measurement.
  const aggregate = { numTotalTests: 13, numPassedTests: 0, numFailedTests: 0, numPendingTests: 13, numTodoTests: 0, testResults: [] };
  const counts = countVitestExecution(aggregate);
  assert.equal(counts.executed, 0, "numTotalTests minus pending and todo is the fallback for executed");
  assert.equal(counts.skipped, 13);
  assert.equal(evaluateVitestExecution({ report: aggregate, code: 0 }).verdict, "all-skipped");

  const executedAggregate = { numTotalTests: 13, numPassedTests: 13, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [] };
  assert.equal(countVitestExecution(executedAggregate).executed, 13);
  assert.equal(evaluateVitestExecution({ report: executedAggregate, code: 0 }).verdict, "passed");

  const todoOnly = { numTotalTests: 4, numPassedTests: 0, numFailedTests: 0, numPendingTests: 0, numTodoTests: 4, testResults: [] };
  assert.equal(countVitestExecution(todoOnly).skipped, 4);
  assert.equal(countVitestExecution(todoOnly).executed, 0);
});

test("a report with no numTotalTests falls back to counting assertionResults", () => {
  const report = {
    testResults: [
      { assertionResults: [{ status: "passed" }, { status: "skipped" }] },
      { assertionResults: [{ status: "failed" }] },
    ],
  };
  const counts = countVitestExecution(report);
  assert.equal(counts.total, 3, "the assertion count stands in for the missing aggregate");
  assert.equal(counts.executed, 2);
  assert.equal(counts.skipped, 1);
  assert.equal(counts.failed, 1);
});

test("malformed report text refuses rather than reporting an empty lane", () => {
  const verdict = evaluateVitestExecution({ report: "{ not json", code: 0 });
  assert.equal(verdict.verdict, "unparseable");
  assert.equal(verdict.ok, false);
  // A broken report outranks the exit code: it is a fact about the evidence, not about the run.
  assert.equal(evaluateVitestExecution({ report: "{ not json", code: 1 }).verdict, "unparseable");
});

test("an absent report outranks every other verdict", () => {
  assert.equal(evaluateVitestExecution({ report: null, code: 1 }).verdict, "missing-report");
  assert.equal(evaluateVitestExecution({ report: undefined, code: 1 }).verdict, "missing-report");
  // Zero registration outranks Vitest's own failure code: a lane that collected nothing has nothing to fail.
  assert.equal(evaluateVitestExecution({ report: { numTotalTests: 0, testResults: [] }, code: 1 }).verdict, "executed-none");
});

test("a report-shaped object that is not an object is unparseable", () => {
  assert.equal(evaluateVitestExecution({ report: "[]", code: 0 }).verdict, "unparseable");
  assert.equal(evaluateVitestExecution({ report: '"scalar"', code: 0 }).verdict, "unparseable");
});
