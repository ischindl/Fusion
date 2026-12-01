#!/usr/bin/env node
/**
 * FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
 * The blocking PostgreSQL gate lane refuses instead of passing when it executes nothing.
 *
 * Measured on a host whose PostgreSQL refuses this process's identity (the default
 * `postgresql://localhost:5432` carries no password): `pnpm --filter @fusion/core test:pg-gate`
 * printed `Test Files 3 skipped (3) / Tests 13 skipped (13)` and exited 0, so the single
 * merge-blocking carrier of the transactional-handoff and task-lifecycle invariants turned a green
 * gate into a claim about invariants it had never executed. `scripts/lib/engine-gate-policy.mjs`
 * already refuses that lane being EMPTY in the script TEXT (`empty-gate`) and
 * `engine-vitest-gate-policy.test.mjs` already floors `gateMembers.length >= 1`; both read the text,
 * so neither could see a lane that registered 13 tests and ran none. This file is the runtime half.
 *
 * The decision is not local: it comes from the same `evaluateVitestExecution` reader that
 * `assert-engine-slow-nonempty.mjs` uses, which is the reuse AGENTS.md requires before a second
 * guard primitive is added. Vitest's dot reporter keeps writing to the inherited stdio because
 * `scripts/test-pg-gate-root-topology.mjs` asserts over the root gate's own combined output.
 *
 * Refused (each with an actionable sentence, never a bare zero): every registered test skipped (the
 * measured artifact), zero tests registered (lane-membership drift), and no usable report. A lane
 * that fails for real has its Vitest exit code mirrored unchanged, with no added refusal prose.
 *
 * Accepted trade-off, stated for the operator: a host with no authenticable PostgreSQL now gets a
 * RED `pnpm test:gate`; the remedy is printed. CI provisions a `postgres:15` service with a
 * password-bearing URL, so CI is unaffected.
 *
 * stdlib only. Usage: `node scripts/assert-pg-gate-executed.mjs <src/...pg.test.ts files...>`
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateVitestExecution } from "./lib/vitest-execution-report.mjs";

/** The env marker telling the harness it is the sole blocking carrier and may not skip. */
export const PG_GATE_REQUIRE_EXECUTION_ENV = "FUSION_PG_GATE_REQUIRE_EXECUTION";
export const PG_GATE_SETUP_PARTICIPANT_ENV = "FUSION_PG_TEST_SETUP_PARTICIPANT";
/** The documented opt-out that must never silence the one lane whose skip is a coverage loss. */
export const PG_TEST_SKIP_ENV = "FUSION_PG_TEST_SKIP";

const scriptDir = dirname(fileURLToPath(import.meta.url));
export const corePackageDir = resolve(scriptDir, "..", "packages", "core");

/** One line per outcome, so "did the lane run?" stays greppable in any lane log. */
export function formatEvidenceLine(verdict, counts) {
  return (
    `pg-gate execution evidence: lane=test:pg-gate files=${counts.files} total=${counts.total}` +
    ` executed=${counts.executed} skipped=${counts.skipped} verdict=${verdict}`
  );
}

/**
 * The actionable sentence for a refusal, ordered by the cause an operator can act on first: the
 * explicit opt-out flag, then the credential/no-password cause, then lane-membership drift. The
 * evidence line is printed separately by the caller, exactly once per outcome, so a refusal never
 * states its counts twice.
 */
export function formatRefusal({ verdict, env }) {
  if (env[PG_TEST_SKIP_ENV] === "1") {
    return (
      `✗ test:pg-gate refused: ${PG_TEST_SKIP_ENV}=1 opted every PostgreSQL test out of running, and` +
      ` this is the ONE blocking lane that carries those invariants. Unset ${PG_TEST_SKIP_ENV} or run` +
      " the suite in a non-blocking lane (pnpm --filter @fusion/core test)."
    );
  }

  if (verdict === "all-skipped") {
    return [
      "✗ test:pg-gate refused: every registered PostgreSQL test was skipped, so the merge gate would" +
        " report green while the transactional-handoff and task-lifecycle invariants never executed.",
      "  See the PG_GATE_LANE_REFUSED line above for the endpoint that refused this process. Run" +
        " `pnpm pg:test:up`, or set FUSION_PG_TEST_URL_BASE to a server this process can authenticate" +
        " to (the default postgresql://localhost:5432 carries no password). See docs/testing.md.",
    ].join("\n");
  }

  if (verdict === "executed-none") {
    return [
      "✗ test:pg-gate refused: the lane registered 0 tests, so lane membership drifted - the" +
        " PostgreSQL canaries named in packages/core/package.json were not collected.",
      "  Nothing here proves the blocking PostgreSQL invariants ran. Restore the lane before merging.",
    ].join("\n");
  }

  return (
    `✗ test:pg-gate refused: the execution guard cannot read its own evidence (verdict=${verdict}),` +
    " so it reports no execution verdict it did not measure. Vitest was asked to write a json report" +
    " and none was usable; treat the lane as unverified."
  );
}

/**
 * Run the blocking PG lane and refuse it when nothing executed.
 *
 * `spawnImpl` and `env` are injectable so the refusal is provable without a nested Vitest run
 * (AGENTS.md "Do Not Add Slow Tests", FN-5048); `reportPath` is injectable so a test can hand the
 * wrapper the captured all-skipped and populated artifacts verbatim.
 */
export function runPgLaneAssertion({
  spawnImpl = spawnSync,
  env = process.env,
  files = [],
  reportPath,
  log = console.log,
  errorLog = console.error,
} = {}) {
  const ownsReportDir = reportPath === undefined;
  const reportDir = ownsReportDir
    ? mkdtempSync(join(tmpdir(), "fusion-pg-gate-report-"))
    : dirname(resolve(reportPath));
  const report = reportPath ?? join(reportDir, "pg-gate-report.json");

  try {
    const result = spawnImpl(
      "pnpm",
      [
        "exec",
        "vitest",
        "run",
        "--config",
        "vitest.pg.config.ts",
        ...files,
        "--silent=passed-only",
        "--reporter=dot",
        "--reporter=json",
        `--outputFile=${report}`,
      ],
      {
        cwd: corePackageDir,
        stdio: "inherit",
        env: laneEnv(env),
      },
    );

    if (result?.error) {
      errorLog(`✗ test:pg-gate could not start: ${result.error.message}`);
      return { exitCode: 1, verdict: "spawn-failed", counts: null };
    }

    let raw = null;
    try {
      raw = readFileSync(report, "utf8");
    } catch {
      raw = null;
    }

    // A signal (a null status) is a failure to execute, never a pass.
    const code = Number.isInteger(result?.status) ? result.status : 1;
    const { verdict, counts } = evaluateVitestExecution({ report: raw, code });

    // Exactly one evidence line per outcome, on stdout, so any lane log answers "did it run?".
    // Vitest's own dot-reporter output already went to the inherited stdio.
    log(formatEvidenceLine(verdict, counts));

    if (verdict === "passed" || verdict === "reported-failure") {
      // A lane that failed for real already printed why; mirror its code, add no refusal prose.
      return { exitCode: code, verdict, counts };
    }

    errorLog(formatRefusal({ verdict, env }));
    return { exitCode: 1, verdict, counts };
  } finally {
    if (ownsReportDir) rmSync(reportDir, { recursive: true, force: true });
    else rmSync(report, { force: true });
  }
}

/**
 * The lane's environment: the caller's, plus the two markers this lane owns. The observer variables
 * `FUSION_PG_TEST_TIMEOUT_BOUNDARY_OBSERVER[_LOG]` are inherited untouched, which is how
 * `vitest.pg.config.ts` keeps collecting them, and the shell prefix the package script used to spell
 * out lives here now so the script text stays readable by the three guards that parse it.
 */
export function laneEnv(env) {
  return {
    ...env,
    [PG_GATE_SETUP_PARTICIPANT_ENV]: "1",
    [PG_GATE_REQUIRE_EXECUTION_ENV]: "1",
  };
}

function main() {
  const files = process.argv.slice(2);
  const { exitCode } = runPgLaneAssertion({ files });
  process.exit(exitCode);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
