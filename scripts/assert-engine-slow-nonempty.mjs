#!/usr/bin/env node
/**
 * Run the engine-slow tier (plan U2 / R8) and assert it executed a non-empty
 * set of tests. The engine-slow vitest project (src/**-/*.slow.test.ts globs)
 * previously ran in NO automated gate — only via the root `test:full` locally.
 * If a config/glob drift ever silently empties the project, a plain
 * `vitest run` exits 0 ("no tests" is not a failure by default), so the gate
 * would pass while running nothing. This wrapper makes zero-execution a hard
 * failure.
 *
 * stdlib only. Runs vitest with the json reporter, parses numTotalTests.
 *
 * FNXC:GateExecutionEvidence 2026-11-30-22:34 (RUFU-1041):
 * The verdict now comes from the shared `evaluateVitestExecution` reader instead of a local
 * `numTotalTests === 0` comparison. RUFU-1041 needed exactly this shape of guard for the blocking
 * PostgreSQL lane, and AGENTS.md requires reusing the existing helper before adding a second
 * primitive, so the decision lives once in `scripts/lib/vitest-execution-report.mjs` and both lane
 * guards consume it. No behavior changes in this lane: the same invocation, the same report path,
 * the same exit codes, and the same two user-visible sentences this script has always printed.
 * The one widening is that a lane whose every registered test was SKIPPED now also refuses here
 * (`all-skipped`), which for this tier is the same claim the zero-total sentence already made —
 * nothing was executed.
 */

import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateVitestExecution } from "./lib/vitest-execution-report.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const engineDir = resolve(__dirname, "..", "packages", "engine");
const outputFile = join(engineDir, ".engine-slow-results.json");

if (existsSync(outputFile)) rmSync(outputFile, { force: true });

const result = spawnSync(
  "pnpm",
  [
    "exec",
    "vitest",
    "run",
    "--project=engine-slow",
    "--silent=passed-only",
    "--reporter=dot",
    "--reporter=json",
    `--outputFile=${outputFile}`,
  ],
  { cwd: engineDir, stdio: "inherit", env: { ...process.env } },
);

if (result.error) {
  console.error(`✗ failed to run engine-slow: ${result.error.message}`);
  process.exit(1);
}

// The report file is transient evidence: read it, then always remove it, whatever the verdict says.
let reportInput = null;
let readFailure = null;
try {
  if (existsSync(outputFile)) reportInput = readFileSync(outputFile, "utf8");
} catch (error) {
  readFailure = error;
} finally {
  rmSync(outputFile, { force: true });
}

if (readFailure) {
  console.error(`✗ could not parse engine-slow results: ${readFailure.message}`);
  process.exit(1);
}

// A signal (null status) is a failure to execute, never a pass, exactly as the pre-shared reader treated it.
const exitCode = Number.isInteger(result.status) ? result.status : 1;
const { verdict, counts } = evaluateVitestExecution({ report: reportInput, code: exitCode });

if (verdict === "missing-report") {
  console.error("✗ engine-slow produced no JSON results file; cannot assert execution");
  process.exit(1);
}

if (verdict === "unparseable") {
  console.error("✗ could not parse engine-slow results: the JSON results file is not valid JSON");
  process.exit(1);
}

if (verdict === "executed-none" || verdict === "all-skipped") {
  console.error(
    "✗ engine-slow executed 0 tests — the slow tier is silently empty (glob/config drift?). Failing the gate.",
  );
  process.exit(1);
}

// Vitest's own exit code already reflects pass/fail; mirror it.
if (verdict === "reported-failure") {
  console.error(`✗ engine-slow ran ${counts.total} test(s) but reported failures (exit ${exitCode}).`);
  process.exit(exitCode);
}

console.log(`✓ engine-slow executed ${counts.total} test(s) and passed.`);
