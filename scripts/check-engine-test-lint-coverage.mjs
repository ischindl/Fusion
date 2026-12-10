#!/usr/bin/env node
/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
Engine test files were invisible to every blocking check: the global ESLint ignores covered
every `__tests__` tree and every `*.test.ts` outside dashboard, so `pnpm lint` answered
"File ignored because of a matching ignore pattern" for each of them and no validator in the
blocking chain asked whether that was still true. A lint rule that would catch a real defect
in a test never ran there, and the cheapest way to lose that coverage again is a widened
ignore glob or a file-wide eslint-disable directive that ESLint itself never reports (a disabled
file produces zero messages, so a lint result cannot see it - which is why the census below is
a scan and not a lint result).

This validator is the coverage pin. It asserts, through the real ESLint API against the
repository-root config resolved by path (never the process cwd):
  1. the three engine test forms (an `__tests__` test file, an `__tests__` shared helper, and
     a test file outside `__tests__`) are NOT ignored, while a core `__tests__` file IS still
     ignored - that negative answer is the built-in anti-vacuity witness: it proves the probe
     notices an ignore pattern when one matches, so a vacuous "all clear" is unrepresentable;
  2. a defect-shaped probe (a lexical declaration in a case block that falls through to the
     next case) IS reported at an engine test path by `no-case-declarations` and
     `no-fallthrough`, so the relaxed ENGINE TEST FILES block never grew wide enough to mute
     the rules that matter;
  3. a `: any` probe at an engine PRODUCTION path still errors with
     `@typescript-eslint/no-explicit-any`, so the test relaxation never leaked past test files;
  4. a bounded census of file-wide `eslint-disable` directives (the `@ts-nocheck` equivalent
     for this surface) over the engine test globs does not grow past its measured baseline.

Any probe whose measurement cannot be taken refuses with `engine-lint-measurement-unknown`;
an unmeasured probe never answers "clean". The verdict is exported against an injected oracle
so the unit test can prove the detector detects (an oracle reporting engine paths as ignored
must trigger the refusal code), and the CLI entry reads no argv in gate mode.
*/
import { ESLint } from "eslint";
import { globSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
export const repoRoot = resolve(scriptDir, "..");
export const eslintConfigPath = join(repoRoot, "eslint.config.mjs");

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
The refusal vocabulary is closed. Each code names one way the coverage pin can be lost, and
the fifth is the honesty code: a measurement that could not be taken is never reported as a
pass.
*/
export const REFUSAL = Object.freeze({
  ENGINE_TEST_FILES_RE_IGNORED: "engine-test-files-re-ignored",
  PROBE_DEFECT_NOT_REPORTED: "probe-defect-not-reported",
  RELAXATION_LEAKED_INTO_PRODUCTION: "relaxation-leaked-into-production",
  FILE_WIDE_DISABLE_GROWN: "file-wide-disable-grown",
  MEASUREMENT_UNKNOWN: "engine-lint-measurement-unknown",
});

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
The three engine test forms that must stay inside the lint surface, one per shape the relaxed
ENGINE TEST FILES block and the narrowed global ignores jointly cover. `feature-video.test.ts`
is the non-`__tests__` form: a test file that lives beside production code and would be missed
by a `__tests__`-only check.
*/
export const ENGINE_TEST_IGNORE_PROBES = Object.freeze([
  Object.freeze({ path: "packages/engine/src/__tests__/executor-prompt.test.ts", form: "engine __tests__ test file" }),
  Object.freeze({ path: "packages/engine/src/__tests__/executor-test-helpers.ts", form: "engine __tests__ shared helper" }),
  Object.freeze({ path: "packages/engine/src/review-artifacts/feature-video.test.ts", form: "engine test file outside __tests__" }),
]);

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
Anti-vacuity witness: a core `__tests__` file that MUST remain ignored (the global ignores
still cover `packages/!(dashboard|engine)`). If this file ever stops being ignored, the probe
has lost the ability to notice an ignore pattern at all and every positive answer below is
untrustworthy, so the measurement is refused rather than reported.
*/
export const IGNORED_WITNESS_PROBE = Object.freeze({
  path: "packages/core/src/__tests__/postgres/connection.test.ts",
  form: "core __tests__ file that must remain ignored (anti-vacuity witness)",
});

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
Defect-shaped probe source. `case 1:` declares a lexical binding without braces
(no-case-declarations) and then falls through to `case 2:` (no-fallthrough). Both rules are
deliberately NOT part of the ENGINE TEST FILES relaxed block: a relaxation that muted them
would let a real defect shape land in an engine test unnoticed. The probe file is virtual -
`lintText` resolves config by path, the file need not exist on disk - and its path sits under
`packages/engine/src/__tests__/` so the engine test block's config matching applies.
*/
export const DEFECT_PROBE = Object.freeze({
  path: "packages/engine/src/__tests__/engine-lint-coverage-probe.test.ts",
  source: [
    "export function engineLintCoverageProbe(value: unknown): number {",
    "  switch (value) {",
    "    case 1:",
    "      const leaked = 1;",
    "    case 2:",
    "      break;",
    "  }",
    "  return 0;",
    "}",
    "",
  ].join("\n"),
  ruleIds: Object.freeze(["no-case-declarations", "no-fallthrough"]),
});

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
Production-side probe. The relaxed block's `files` patterns must never grow past test files:
a `: any` at an engine production path must still error. The path deliberately matches the
PRODUCTION block's `packages/<pkg>/src` pattern and none of the engine test globs.
*/
export const PRODUCTION_PROBE = Object.freeze({
  path: "packages/engine/src/engine-lint-coverage-production-probe.ts",
  source: "export const engineLintCoverageProductionProbe = (value: any): number => value;\n",
  ruleId: "@typescript-eslint/no-explicit-any",
});

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
The census mirrors the ENGINE TEST FILES block's `files` patterns exactly, so the scanned set
is the linted set by construction. The scan is a bounded globSync over engine test paths (the
check-lockfile-importers.mjs idiom), never a whole-repo walk, and excludes build/dependency
output. `__snapshots__/` and `fixtures/*.json` are not lintable and are not matched by these
globs, so they stay silent by construction.
*/
export const CENSUS_GLOBS = Object.freeze([
  "packages/engine/**/*.test.ts",
  "packages/engine/**/*.test.tsx",
  "packages/engine/**/*.spec.ts",
  "packages/engine/**/*.spec.tsx",
  "packages/engine/**/__tests__/**/*.ts",
  "packages/engine/**/__tests__/**/*.tsx",
]);
const CENSUS_EXCLUDES = Object.freeze(["**/node_modules/**", "**/dist/**"]);

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
A file-wide `eslint-disable` directive is the `@ts-nocheck` equivalent for this surface: it
silences rules for the rest of the file with zero lint messages, so ESLint itself can never
report it. `-next-line` and `-line` directives are narrowly scoped and are not counted.
Measured baseline at introduction (2026-12-08, RUFU-831): 0 directives across 1775 engine
test files. Growth past the baseline is refused; a legitimate future need raises
FILE_WIDE_DISABLE_BASELINE in the same commit with its justification.
*/
export const FILE_WIDE_DISABLE_BASELINE = 0;
const FILE_WIDE_DISABLE_PATTERN = /\beslint-disable\b(?!(?:-next-)?line\b)/g;

/**
 * @typedef {object} EngineTestLintCoverageOracle
 * @property {(repoRelativePath: string) => Promise<boolean> | boolean} isPathIgnored
 * @property {(repoRelativePath: string, source: string) => Promise<Array<{ ruleId: string | null, severity: number }>> | Array<{ ruleId: string | null, severity: number }>} lintProbe
 * @property {() => Promise<{ count: number, scannedFiles: number }> | { count: number, scannedFiles: number }} censusFileWideDisables
 */

/**
 * Decide the coverage verdict against an injected oracle. Pure policy: every measurement
 * comes from the oracle, so the unit test can inject an oracle that reports engine paths as
 * ignored and prove the refusal codes fire. A measurement that cannot be taken (a throw, a
 * non-boolean, a non-array, a zero-file census) resolves to MEASUREMENT_UNKNOWN, never to a
 * pass.
 *
 * @param {EngineTestLintCoverageOracle} oracle
 * @param {{ fileWideDisableBaseline?: number }} [options]
 * @returns {Promise<{ ok: boolean, code: string | null, details: string[] }>}
 */
export async function decideEngineTestLintCoverage(oracle, options = {}) {
  const { fileWideDisableBaseline = FILE_WIDE_DISABLE_BASELINE } = options;
  const details = [];
  const unknown = (reason) => ({ ok: false, code: REFUSAL.MEASUREMENT_UNKNOWN, details: [...details, reason] });
  const refused = (code, reason) => ({ ok: false, code, details: [...details, reason] });

  // Assertion 1: the three engine test forms must not be ignored, and the witness must be.
  for (const probe of ENGINE_TEST_IGNORE_PROBES) {
    let ignored;
    try {
      ignored = await oracle.isPathIgnored(probe.path);
    } catch (error) {
      return unknown(`isPathIgnored("${probe.path}") could not be measured: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (typeof ignored !== "boolean") {
      return unknown(`isPathIgnored("${probe.path}") answered ${JSON.stringify(ignored)} instead of a boolean`);
    }
    if (ignored) {
      return refused(
        REFUSAL.ENGINE_TEST_FILES_RE_IGNORED,
        `${probe.form} ${probe.path} is ignored by the ESLint config again. The global ignores must stay narrowed to packages/!(dashboard|engine) test globs so engine tests stay linted.`,
      );
    }
  }

  let witnessIgnored;
  try {
    witnessIgnored = await oracle.isPathIgnored(IGNORED_WITNESS_PROBE.path);
  } catch (error) {
    return unknown(`the anti-vacuity witness could not be measured: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (typeof witnessIgnored !== "boolean") {
    return unknown(`the anti-vacuity witness answered ${JSON.stringify(witnessIgnored)} instead of a boolean`);
  }
  if (!witnessIgnored) {
    return unknown(`the anti-vacuity witness ${IGNORED_WITNESS_PROBE.path} is no longer ignored, so the probe can no longer prove it notices an ignore pattern when one matches; every positive answer above is untrustworthy`);
  }

  // Assertion 2: the defect-shaped rules must still report at an engine test path.
  let defectMessages;
  try {
    defectMessages = await oracle.lintProbe(DEFECT_PROBE.path, DEFECT_PROBE.source);
  } catch (error) {
    return unknown(`the defect probe at ${DEFECT_PROBE.path} could not be measured: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(defectMessages)) {
    return unknown(`the defect probe answered ${JSON.stringify(defectMessages)} instead of message rows`);
  }
  const reportedRuleIds = new Set(
    defectMessages
      .filter((message) => message && typeof message === "object")
      .map((message) => message.ruleId),
  );
  const missingRuleIds = DEFECT_PROBE.ruleIds.filter((ruleId) => !reportedRuleIds.has(ruleId));
  if (missingRuleIds.length > 0) {
    return refused(
      REFUSAL.PROBE_DEFECT_NOT_REPORTED,
      `the defect probe at an engine test path was not reported by ${missingRuleIds.join(", ")}. The ENGINE TEST FILES relaxed block must not turn off defect-shaped rules; it relaxes strict production conventions, not defect detection.`,
    );
  }

  // Assertion 3: the test relaxation must not have leaked into engine production paths.
  let productionMessages;
  try {
    productionMessages = await oracle.lintProbe(PRODUCTION_PROBE.path, PRODUCTION_PROBE.source);
  } catch (error) {
    return unknown(`the production probe at ${PRODUCTION_PROBE.path} could not be measured: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(productionMessages)) {
    return unknown(`the production probe answered ${JSON.stringify(productionMessages)} instead of message rows`);
  }
  const productionStillErrors = productionMessages.some(
    (message) => message && typeof message === "object" && message.ruleId === PRODUCTION_PROBE.ruleId && message.severity === 2,
  );
  if (!productionStillErrors) {
    return refused(
      REFUSAL.RELAXATION_LEAKED_INTO_PRODUCTION,
      `a \`: any\` at engine production path ${PRODUCTION_PROBE.path} no longer errors with ${PRODUCTION_PROBE.ruleId}. The ENGINE TEST FILES relaxed block's files patterns grew past test files.`,
    );
  }

  // Assertion 4: the file-wide-disable census must not grow past its baseline.
  let census;
  try {
    census = await oracle.censusFileWideDisables();
  } catch (error) {
    return unknown(`the file-wide-disable census could not be measured: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!census || typeof census.count !== "number" || typeof census.scannedFiles !== "number") {
    return unknown(`the file-wide-disable census answered ${JSON.stringify(census)} instead of { count, scannedFiles }`);
  }
  if (census.scannedFiles < 1) {
    return unknown(`the file-wide-disable census scanned zero engine test files; a census of nothing is the vacuous-green shape this validator exists to prevent`);
  }
  if (census.count > fileWideDisableBaseline) {
    return refused(
      REFUSAL.FILE_WIDE_DISABLE_GROWN,
      `file-wide eslint-disable directives grew to ${census.count} (baseline ${fileWideDisableBaseline}, ${census.scannedFiles} files scanned). A file-wide disable is the @ts-nocheck equivalent for this surface: fix the findings at their sites, or raise FILE_WIDE_DISABLE_BASELINE in the same commit with its justification.`,
    );
  }

  return {
    ok: true,
    code: null,
    details: [
      `${ENGINE_TEST_IGNORE_PROBES.length} engine test forms are not ignored and the ${IGNORED_WITNESS_PROBE.path} witness is still ignored`,
      `defect rules reported at engine test paths: ${DEFECT_PROBE.ruleIds.join(", ")}`,
      `${PRODUCTION_PROBE.ruleId} still errors at engine production paths`,
      `census: ${census.count} file-wide eslint-disable directives (baseline ${fileWideDisableBaseline}, ${census.scannedFiles} files scanned)`,
    ],
  };
}

/**
 * Build the real oracle: the ESLint API over the repository-root config resolved by path,
 * plus the bounded census scan. The ESLint instance is constructed lazily and once, so the
 * four assertions share one config load.
 *
 * @param {{ root?: string, configPath?: string }} [options]
 * @returns {EngineTestLintCoverageOracle}
 */
export function createEslintOracle({ root = repoRoot, configPath = eslintConfigPath } = {}) {
  let eslintPromise;
  const getEslint = () => {
    eslintPromise ??= new ESLint({ cwd: root, overrideConfigFile: configPath });
    return eslintPromise;
  };
  return {
    async isPathIgnored(repoRelativePath) {
      const eslint = await getEslint();
      return eslint.isPathIgnored(resolve(root, repoRelativePath));
    },
    async lintProbe(repoRelativePath, source) {
      const eslint = await getEslint();
      const results = await eslint.lintText(source, { filePath: resolve(root, repoRelativePath) });
      const messages = results?.[0]?.messages;
      if (!Array.isArray(messages)) {
        throw new Error(`lintText produced no result rows for ${repoRelativePath}`);
      }
      return messages;
    },
    async censusFileWideDisables() {
      const files = globSync(CENSUS_GLOBS, { cwd: root, exclude: CENSUS_EXCLUDES });
      let count = 0;
      for (const file of files) {
        const text = readFileSync(join(root, file), "utf8");
        count += text.match(FILE_WIDE_DISABLE_PATTERN)?.length ?? 0;
      }
      return { count, scannedFiles: files.length };
    },
  };
}

export function formatFailureMessage(verdict) {
  return [
    "[check-engine-test-lint-coverage] engine test files must stay inside the lint surface (RUFU-831).",
    `Refusal code: ${verdict.code}`,
    ...verdict.details.map((detail) => `- ${detail}`),
  ].join("\n");
}

/**
 * CLI entry. Reads no argv in gate mode; the verdict comes from the real oracle.
 *
 * @param {{ root?: string, oracle?: EngineTestLintCoverageOracle, log?: (message: string) => void, errorLog?: (message: string) => void }} [options]
 * @returns {Promise<number>}
 */
export async function main(options = {}) {
  const {
    root = repoRoot,
    oracle = createEslintOracle({ root }),
    log = console.log,
    errorLog = console.error,
  } = options;
  const verdict = await decideEngineTestLintCoverage(oracle);
  if (!verdict.ok) {
    errorLog(formatFailureMessage(verdict));
    return 1;
  }
  log(`[check-engine-test-lint-coverage] ok - ${verdict.details.join("; ")}`);
  return 0;
}

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:39 (RUFU-831):
Self-guard for direct invocation. The literal `import.meta.url === file://${process.argv[1]}`
form named in the card silently no-ops on a relative `node scripts/check-engine-test-lint-coverage.mjs`
invocation (argv[1] stays relative), and a silent exit 0 with no output is exactly the
vacuous-green shape this card exists to remove. Resolving argv[1] keeps the same no-argv gate
contract (run-static-gate-checks spawns absolute paths) and works for both invocation forms,
matching check-pg-test-naming.mjs / check-prompt-volatility.mjs.
*/
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  process.exitCode = await main();
}