import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { formatEvidenceLine, runPgLaneAssertion } from "../assert-pg-gate-executed.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixtureText = (name) => readFileSync(join(here, "fixtures", name), "utf8");
const CANARIES = [
  "src/__tests__/postgres/handoff-to-review-atomicity.pg.test.ts",
  "src/__tests__/postgres/review-lane-entry-lifecycle.pg.test.ts",
  "src/__tests__/postgres/task-lifecycle-e2e.pg.test.ts",
];

/*
FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
Every case drives the wrapper with an injected spawn that returns a captured artifact, because the
alternative - a nested Vitest run inside a node:test - is exactly the slow-test shape AGENTS.md
forbids (FN-5048). The artifacts are the real ones: the all-skipped file is the measured
`Test Files 3 skipped (3) / Tests 13 skipped (13)` report that exited 0, and the populated file is
the same lane green at 13/13. Assertions are on the observable exit code, the refusal sentence, and
the evidence line, never on source text.
*/

/** A spawn stand-in that answers like Vitest: writes the requested report, exits with `status`. */
function fakeSpawn({ reportText, status }) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const outputFile = args.find((arg) => arg.startsWith("--outputFile="));
    if (reportText !== null && outputFile) {
      writeFileSync(outputFile.slice("--outputFile=".length), reportText);
    }
    return { status };
  };
  return { calls, spawnImpl };
}

function runWith({ reportText, status, env = {}, reportDir }) {
  const captured = { out: [], err: [] };
  const reportPath = join(reportDir, "report.json");
  const { calls, spawnImpl } = fakeSpawn({ reportText, status });
  const result = runPgLaneAssertion({
    spawnImpl,
    env,
    files: CANARIES,
    reportPath,
    log: (line) => captured.out.push(line),
    errorLog: (line) => captured.err.push(line),
  });
  return { ...result, calls, out: captured.out.join("\n"), err: captured.err.join("\n") };
}

function withReportDir(testBody) {
  const reportDir = mkdtempSync(join(tmpdir(), "fusion-pg-gate-exec-test-"));
  try {
    return testBody(reportDir);
  } finally {
    rmSync(reportDir, { recursive: true, force: true });
  }
}

test("the measured all-skipped artifact makes the lane exit non-zero with an actionable reason", (t) => {
  withReportDir((reportDir) => {
    const result = runWith({
      reportDir,
      reportText: fixtureText("pg-gate-report-all-skipped.json"),
      status: 0,
      env: {},
    });
    assert.notEqual(result.exitCode, 0, "an all-skipped blocking lane must never exit 0");
    assert.equal(result.verdict, "all-skipped");
    const refusal = result.err;
    assert.match(refusal, /skipped/, "the refusal names what happened");
    assert.match(
      refusal,
      /FUSION_PG_TEST_URL_BASE/,
      "the refusal names the credential remedy, because the default target URL carries no password",
    );
    assert.match(refusal, /pg:test:up/, "the refusal names the provisioning command");
    assert.match(refusal, /docs\/testing\.md/, "the refusal points at the documented contract");
    assert.match(result.out, /executed=0/, "the evidence line reports zero executed");
    assert.match(result.out, /lane=test:pg-gate/);
  });
});

test("an explicit skip flag refuses with the flag named, not the credential cause", () => {
  withReportDir((reportDir) => {
    const result = runWith({
      reportDir,
      reportText: fixtureText("pg-gate-report-all-skipped.json"),
      status: 0,
      env: { FUSION_PG_TEST_SKIP: "1" },
    });
    assert.notEqual(result.exitCode, 0);
    assert.match(result.err, /FUSION_PG_TEST_SKIP/, "the operator is told which opt-out is refused");
    assert.doesNotMatch(result.err, /pg:test:up/, "the skip flag is the cause, not a missing server");
    assert.match(result.out, /executed=0/);
  });
});

test("the populated captured artifact stays green at 13 executed, so the guard is not vacuous", () => {
  withReportDir((reportDir) => {
    const result = runWith({
      reportDir,
      reportText: fixtureText("pg-gate-report-populated.json"),
      status: 0,
      env: {},
    });
    assert.equal(result.exitCode, 0);
    assert.equal(result.verdict, "passed");
    assert.equal(result.counts.executed, 13);
    assert.match(result.out, /files=3 total=13 executed=13 skipped=0 verdict=passed/);
    assert.equal(result.err, "", "a green lane prints no refusal");
  });
});

test("zero registered tests refuses as lane-membership drift", () => {
  withReportDir((reportDir) => {
    const result = runWith({
      reportDir,
      reportText: JSON.stringify({ numTotalTests: 0, numPendingTests: 0, numTodoTests: 0, testResults: [] }),
      status: 0,
      env: {},
    });
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.verdict, "executed-none");
    assert.match(result.err, /0 tests|membership/i, "drift is named as drift, not as a skip");
  });
});

test("a real Vitest failure is mirrored unchanged and never re-labelled with a refusal sentence", () => {
  withReportDir((reportDir) => {
    const result = runWith({
      reportDir,
      reportText: fixtureText("pg-gate-report-populated.json"),
      status: 1,
      env: {},
    });
    assert.equal(result.exitCode, 1, "the lane's own exit code is mirrored");
    assert.equal(result.verdict, "reported-failure");
    assert.equal(result.err, "", "Vitest already printed why; the guard adds no refusal prose");
    assert.match(result.out, /verdict=reported-failure/);
  });
});

test("a missing report refuses instead of reporting an empty lane", () => {
  withReportDir((reportDir) => {
    const result = runWith({ reportDir, reportText: null, status: 0, env: {} });
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.verdict, "missing-report");
    assert.match(result.err, /cannot read its own evidence/);
  });
});

test("an unparseable report refuses too", () => {
  withReportDir((reportDir) => {
    const result = runWith({ reportDir, reportText: "{ truncated", status: 0, env: {} });
    assert.notEqual(result.exitCode, 0);
    assert.equal(result.verdict, "unparseable");
  });
});

test("the spawned lane keeps its config, dot reporter, canary list, and both lane markers", () => {
  withReportDir((reportDir) => {
    const { calls } = runWith({
      reportDir,
      reportText: fixtureText("pg-gate-report-populated.json"),
      status: 0,
      env: { FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER: "1", FUSION_PG_TEST_URL_BASE: "postgresql://x@127.0.0.1:1" },
    });
    assert.equal(calls.length, 1);
    const { command, args } = calls[0];
    assert.equal(command, "pnpm");
    assert.deepEqual(args.slice(0, 5), ["exec", "vitest", "run", "--config", "vitest.pg.config.ts"]);
    for (const canary of CANARIES) assert.ok(args.includes(canary), `the lane must still name ${canary}`);
    assert.ok(args.includes("--reporter=dot"), "the root-topology driver asserts over the dot reporter output");
    assert.ok(args.includes("--reporter=json"), "the guard needs the json report to measure execution");
    assert.ok(args.some((arg) => arg.startsWith("--outputFile=")));

    const { options } = calls[0];
    assert.equal(options.stdio, "inherit", "the dot reporter must stay on the inherited stdio");
    assert.equal(options.env.FUSION_PG_GATE_REQUIRE_EXECUTION, "1", "the harness must know it may not skip");
    assert.equal(options.env.FUSION_PG_TEST_SETUP_PARTICIPANT, "1", "the golden-template setup lane stays opted in");
    assert.equal(options.env.FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER, "1", "observer env is inherited, not dropped");
    assert.equal(options.env.FUSION_PG_TEST_URL_BASE, "postgresql://x@127.0.0.1:1", "the target URL is passed through");
  });
});

test("the evidence line states every count the operator needs, for every verdict", () => {
  assert.equal(
    formatEvidenceLine("passed", { files: 3, total: 13, executed: 13, skipped: 0, passed: 13, failed: 0 }),
    "pg-gate execution evidence: lane=test:pg-gate files=3 total=13 executed=13 skipped=0 verdict=passed",
  );
  assert.equal(
    formatEvidenceLine("all-skipped", { files: 3, total: 13, executed: 0, skipped: 13, passed: 0, failed: 0 }),
    "pg-gate execution evidence: lane=test:pg-gate files=3 total=13 executed=0 skipped=13 verdict=all-skipped",
  );
});
