import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  decideEngineTestLintCoverage,
  createEslintOracle,
  formatFailureMessage,
  main,
  REFUSAL,
  CENSUS_GLOBS,
  DEFECT_PROBE,
  ENGINE_TEST_IGNORE_PROBES,
  IGNORED_WITNESS_PROBE,
  PRODUCTION_PROBE,
} from "../check-engine-test-lint-coverage.mjs";
import { readStaticGateChecks } from "../run-static-gate-checks.mjs";

/*
FNXC:EngineTestLintCoverage 2026-12-08-18:45 (RUFU-831):
The coverage pin is only worth what its detector is worth: a validator that answers "clean"
for a config that re-ignores every engine test file is the vacuous-green shape this card
exists to remove. Every refusal code therefore gets a negative control below - an injected
oracle that reports the exact lost-coverage state must trigger the matching code, never a
pass - and the chain membership is pinned on its own for the reason RUFU-265/266/618/919
pinned theirs: the deep-equal mirror in run-static-gate-checks.test.mjs is updated by the
very reshuffle that would drop a validator.
*/

/**
 * Fake oracle with per-test overrides. Defaults describe a healthy repository: no engine
 * path ignored, the witness ignored, both probes reported as errors, empty census.
 *
 * @param {{ ignored?: Map<string, boolean>, lintResults?: Map<string, Array>, census?: { count: number, scannedFiles: number }, throwing?: string }} [overrides]
 */
function createFakeOracle(overrides = {}) {
  const ignored = overrides.ignored ?? new Map();
  const lintResults = overrides.lintResults ?? new Map();
  const census = overrides.census ?? { count: 0, scannedFiles: 1775 };
  return {
    async isPathIgnored(path) {
      if (overrides.throwing === "isPathIgnored") throw new Error("config load failed");
      if (ignored.has(path)) return ignored.get(path);
      if (path === IGNORED_WITNESS_PROBE.path) return true;
      return false;
    },
    async lintProbe(path) {
      if (overrides.throwing === "lintProbe") throw new Error("lintText failed");
      if (lintResults.has(path)) return lintResults.get(path);
      if (path === DEFECT_PROBE.path) {
        return [
          { ruleId: "no-case-declarations", severity: 2 },
          { ruleId: "no-fallthrough", severity: 2 },
        ];
      }
      if (path === PRODUCTION_PROBE.path) {
        return [{ ruleId: PRODUCTION_PROBE.ruleId, severity: 2 }];
      }
      return [];
    },
    async censusFileWideDisables() {
      if (overrides.throwing === "census") throw new Error("census scan failed");
      return census;
    },
  };
}

describe("check-engine-test-lint-coverage", () => {
  it("passes against the live repository config", async () => {
    const verdict = await decideEngineTestLintCoverage(createEslintOracle());
    assert.equal(verdict.ok, true, `unexpected refusal ${verdict.code}: ${verdict.details.join("; ")}`);
  });

  it("accepts a healthy injected oracle", async () => {
    const verdict = await decideEngineTestLintCoverage(createFakeOracle());
    assert.equal(verdict.ok, true, verdict.details.join("; "));
  });

  /*
  FNXC:EngineTestLintCoverage 2026-12-08-18:45 (RUFU-831):
  The spec's mandatory negative control: an oracle reporting engine paths as ignored must
  trigger the refusal code. One case per engine test form, because each form is a separate
  way the ignore globs can widen back over engine tests.
  */
  for (const probe of ENGINE_TEST_IGNORE_PROBES) {
    it(`refuses engine-test-files-re-ignored when the ${probe.form} is ignored`, async () => {
      const verdict = await decideEngineTestLintCoverage(
        createFakeOracle({ ignored: new Map([[probe.path, true]]) }),
      );
      assert.equal(verdict.ok, false);
      assert.equal(verdict.code, REFUSAL.ENGINE_TEST_FILES_RE_IGNORED);
      assert.match(verdict.details.join("\n"), new RegExp(probe.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    });
  }

  it("refuses measurement-unknown when the anti-vacuity witness is no longer ignored", async () => {
    const verdict = await decideEngineTestLintCoverage(
      createFakeOracle({ ignored: new Map([[IGNORED_WITNESS_PROBE.path, false]]) }),
    );
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, REFUSAL.MEASUREMENT_UNKNOWN);
    assert.match(verdict.details.join("\n"), /anti-vacuity witness/);
  });

  it("refuses probe-defect-not-reported when a defect rule stops reporting", async () => {
    const verdict = await decideEngineTestLintCoverage(
      createFakeOracle({
        lintResults: new Map([[DEFECT_PROBE.path, [{ ruleId: "no-case-declarations", severity: 2 }]]]),
      }),
    );
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, REFUSAL.PROBE_DEFECT_NOT_REPORTED);
    assert.match(verdict.details.join("\n"), /no-fallthrough/);
  });

  it("refuses relaxation-leaked-into-production when the production : any probe is not an error", async () => {
    const warnVerdict = await decideEngineTestLintCoverage(
      createFakeOracle({
        lintResults: new Map([[PRODUCTION_PROBE.path, [{ ruleId: PRODUCTION_PROBE.ruleId, severity: 1 }]]]),
      }),
    );
    assert.equal(warnVerdict.ok, false);
    assert.equal(warnVerdict.code, REFUSAL.RELAXATION_LEAKED_INTO_PRODUCTION);

    const silentVerdict = await decideEngineTestLintCoverage(
      createFakeOracle({ lintResults: new Map([[PRODUCTION_PROBE.path, []]]) }),
    );
    assert.equal(silentVerdict.ok, false);
    assert.equal(silentVerdict.code, REFUSAL.RELAXATION_LEAKED_INTO_PRODUCTION);
  });

  it("refuses file-wide-disable-grown when the census grows past the baseline", async () => {
    const verdict = await decideEngineTestLintCoverage(
      createFakeOracle({ census: { count: 1, scannedFiles: 1775 } }),
    );
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, REFUSAL.FILE_WIDE_DISABLE_GROWN);
    assert.match(verdict.details.join("\n"), /baseline 0/);
  });

  it("honors a raised baseline up to its limit", async () => {
    const verdict = await decideEngineTestLintCoverage(
      createFakeOracle({ census: { count: 2, scannedFiles: 1775 } }),
      { fileWideDisableBaseline: 2 },
    );
    assert.equal(verdict.ok, true, verdict.details.join("; "));
  });

  it("refuses measurement-unknown when the census scans zero files", async () => {
    const verdict = await decideEngineTestLintCoverage(
      createFakeOracle({ census: { count: 0, scannedFiles: 0 } }),
    );
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, REFUSAL.MEASUREMENT_UNKNOWN);
  });

  for (const seam of ["isPathIgnored", "lintProbe", "census"]) {
    it(`refuses measurement-unknown when the ${seam} measurement throws`, async () => {
      const verdict = await decideEngineTestLintCoverage(
        createFakeOracle({ throwing: seam }),
      );
      assert.equal(verdict.ok, false);
      assert.equal(verdict.code, REFUSAL.MEASUREMENT_UNKNOWN);
    });
  }

  it("refuses measurement-unknown when isPathIgnored answers a non-boolean", async () => {
    const verdict = await decideEngineTestLintCoverage({
      ...createFakeOracle(),
      isPathIgnored: async () => undefined,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, REFUSAL.MEASUREMENT_UNKNOWN);
  });

  it("refuses measurement-unknown when lintProbe answers a non-array", async () => {
    const verdict = await decideEngineTestLintCoverage({
      ...createFakeOracle(),
      lintProbe: async () => null,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.code, REFUSAL.MEASUREMENT_UNKNOWN);
  });

  it("formats the refusal message with the code and details", () => {
    const message = formatFailureMessage({
      ok: false,
      code: REFUSAL.ENGINE_TEST_FILES_RE_IGNORED,
      details: ["detail one"],
    });
    assert.match(message, /check-engine-test-lint-coverage/);
    assert.match(message, new RegExp(REFUSAL.ENGINE_TEST_FILES_RE_IGNORED));
    assert.match(message, /detail one/);
  });

  it("main exits 1 on refusal and 0 on a healthy oracle", async () => {
    const lines = { error: [], log: [] };
    const refused = await main({
      oracle: createFakeOracle({ ignored: new Map([[ENGINE_TEST_IGNORE_PROBES[0].path, true]]) }),
      log: (line) => lines.log.push(line),
      errorLog: (line) => lines.error.push(line),
    });
    assert.equal(refused, 1);
    assert.equal(lines.error.length, 1);

    const healthy = await main({
      oracle: createFakeOracle(),
      log: (line) => lines.log.push(line),
      errorLog: (line) => lines.error.push(line),
    });
    assert.equal(healthy, 0);
    assert.equal(lines.log.length, 1);
  });

  it("census globs mirror the engine test file patterns", () => {
    // The census must scan exactly the set the ENGINE TEST FILES block lints, or a file-wide
    // disable could live in a linted file the census never reads.
    assert.ok(CENSUS_GLOBS.includes("packages/engine/**/*.test.ts"));
    assert.ok(CENSUS_GLOBS.includes("packages/engine/**/*.spec.tsx"));
    assert.ok(CENSUS_GLOBS.includes("packages/engine/**/__tests__/**/*.ts"));
    assert.equal(CENSUS_GLOBS.length, 6);
  });

  /*
  FNXC:EngineTestLintCoverage 2026-12-08-18:45 (RUFU-831):
  Membership pin per the check-lockfile-importers.test.mjs:198-200 precedent: this guard's
  value is exactly inverse to its visibility - with zero violations it prints one ok line, so
  the cheapest way to make a future chain reshuffle quiet is to drop it.
  */
  it("is included in the blocking static gate inventory", () => {
    assert.equal(readStaticGateChecks().includes("scripts/check-engine-test-lint-coverage.mjs"), true);
  });
});