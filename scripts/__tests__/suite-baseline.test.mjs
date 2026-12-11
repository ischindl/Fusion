import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AFTER_ARTIFACT,
  ATTRIBUTION_ARTIFACT,
  BEFORE_ARTIFACT,
  REASON_CODES,
  SCHEMA_VERSION,
  VERDICTS,
  attributeSuiteBaseline,
  captureSuiteArtifact,
  changedFilesBetween,
  classifySuiteFailures,
  normalizeVitestFailureSet,
  resolveGitIdentity,
  SuiteBaselineError,
  main,
} from "../suite-baseline.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

function createScratch() {
  return mkdtempSync(path.join(tmpdir(), "suite-baseline-"));
}

function writeJson(file, payload) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(payload)}\n`);
}

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
Fake git runners keep every test free of real git and real vitest. baseGit answers with a
stable identity; each test overrides specific commands to simulate the honest-absence shapes
(null = unusable evidence, never empty).
*/
function baseGit(cwd, key) {
  // A dirty-tree answer is empty by default; the dirty test overrides it explicitly.
  if (key === "status --porcelain") return "";
  if (path.basename(cwd) === "base-checkout") return "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  return "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
}
function fakeGit(overrides = {}) {
  const calls = [];
  const fn = (args, cwd) => {
    calls.push({ args, cwd });
    const key = args.join(" ");
    if (overrides[key] !== undefined) return overrides[key];
    return baseGit(cwd, key);
  };
  fn.calls = calls;
  return fn;
}

function reportPayload({ failedTests = [], total = 10, file = "src/a.test.ts" } = {}) {
  return {
    numTotalTests: total,
    numFailedTests: failedTests.length,
    testResults: [
      {
        name: file,
        status: failedTests.length > 0 ? "failed" : "passed",
        assertionResults: [
          ...failedTests.map((failure) => ({
            status: "failed",
            fullName: failure.fullName,
            failureMessages: failure.failureMessages,
          })),
        ],
      },
    ],
  };
}

test("VERDICTS is the closed vocabulary and structurally contains no skipped/pass/no-op", () => {
  assert.deepEqual(VERDICTS, ["clean", "regressions", "refused"]);
  assert.equal(VERDICTS.includes("skipped"), false);
  assert.equal(VERDICTS.includes("pass"), false);
  assert.equal(VERDICTS.includes("no-op"), false);
  assert.deepEqual(REASON_CODES, [
    "MISSING_BEFORE_SUITE",
    "MISSING_AFTER_SUITE",
    "UNSUPPORTED_SCHEMA_VERSION",
    "MALFORMED_ARTIFACT",
    "REVISION_UNRESOLVED",
    "REPORT_MISSING",
    "UNDERCOUNT",
    "DIFF_UNAVAILABLE",
  ]);
});

test("before/after pair each carries its own revision and the two revisions differ (AC1)", () => {
  const scratch = createScratch();
  try {
    const baseDir = path.join(scratch, "base-checkout");
    const cardDir = path.join(scratch, "card-checkout");
    mkdirSync(baseDir, { recursive: true });
    mkdirSync(cardDir, { recursive: true });
    const gitFn = fakeGit();

    // A report-less capture refuses with the named code before anything is written.
    assert.throws(
      () =>
        captureSuiteArtifact({
          scratchDir: scratch,
          phase: "before",
          reportPaths: [path.join(scratch, "base-report.json")],
          cwd: baseDir,
          gitFn,
          now: new Date("2026-12-11T10:00:00.000Z"),
        }),
      (error) => error instanceof SuiteBaselineError && error.reasonCode === "REPORT_MISSING",
    );
    assert.equal(existsSync(path.join(scratch, BEFORE_ARTIFACT)), false);

    writeJson(path.join(scratch, "base-report.json"), reportPayload({ failedTests: [] }));
    writeJson(path.join(scratch, "after-report.json"), reportPayload({ failedTests: [] }));
    const before2 = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "before",
      reportPaths: [path.join(scratch, "base-report.json")],
      cwd: baseDir,
      gitFn,
      now: new Date("2026-12-11T10:00:00.000Z"),
    });
    const after2 = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "after",
      reportPaths: [path.join(scratch, "after-report.json")],
      cwd: cardDir,
      gitFn,
      now: new Date("2026-12-11T11:00:00.000Z"),
    });

    assert.equal(before2.outFile, path.join(scratch, BEFORE_ARTIFACT));
    assert.equal(after2.outFile, path.join(scratch, AFTER_ARTIFACT));
    const beforeArtifact = JSON.parse(readFileSync(before2.outFile, "utf8"));
    const afterArtifact = JSON.parse(readFileSync(after2.outFile, "utf8"));
    assert.equal(beforeArtifact.schemaVersion, SCHEMA_VERSION);
    assert.equal(afterArtifact.schemaVersion, SCHEMA_VERSION);
    assert.equal(beforeArtifact.phase, "before");
    assert.equal(afterArtifact.phase, "after");
    assert.equal(beforeArtifact.capturedAt, "2026-12-11T10:00:00.000Z");
    assert.equal(afterArtifact.capturedAt, "2026-12-11T11:00:00.000Z");
    assert.notEqual(beforeArtifact.revision.sha, afterArtifact.revision.sha);
    assert.equal(beforeArtifact.revision.sha, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.equal(afterArtifact.revision.sha, "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("capture records the dirty working-tree flag and the command provenance verbatim", () => {
  const scratch = createScratch();
  try {
    const reportFile = path.join(scratch, "report.json");
    writeJson(reportFile, reportPayload({ failedTests: [] }));
    const gitFn = fakeGit({ "status --porcelain": " M scripts/suite-baseline.mjs\n" });
    const { artifact } = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "before",
      reportPaths: [reportFile],
      cwd: REPO_ROOT,
      gitFn,
      now: new Date("2026-12-11T10:00:00.000Z"),
      command: "pnpm --filter @fusion/engine exec vitest run --reporter=json --outputFile.json=x",
    });
    assert.equal(artifact.revision.dirty, true);
    assert.equal(artifact.command, "pnpm --filter @fusion/engine exec vitest run --reporter=json --outputFile.json=x");
    const onDisk = JSON.parse(readFileSync(path.join(scratch, BEFORE_ARTIFACT), "utf8"));
    assert.equal(onDisk.revision.dirty, true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("duplicate identity across two reports is deduplicated and counted once", () => {
  const scratch = createScratch();
  try {
    const red = { fullName: "same red", failureMessages: ["AssertionError: boom\n  at stack"] };
    const first = path.join(scratch, "r1.json");
    const second = path.join(scratch, "r2.json");
    writeJson(first, reportPayload({ failedTests: [red] }));
    writeJson(second, reportPayload({ failedTests: [red] }));
    const gitFn = fakeGit();
    const { artifact } = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "before",
      reportPaths: [first, second],
      cwd: REPO_ROOT,
      gitFn,
      now: new Date("2026-12-11T10:00:00.000Z"),
    });
    assert.equal(artifact.failures.length, 1);
    assert.equal(artifact.runs.numFailedTests, 2); // both reports counted their own counter
    assert.equal(artifact.runs.normalizedFailureCount, 1);
    assert.equal(artifact.runs.countDelta, 1); // dedup legitimately shrinks a summed counter
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("zero-counter green run writes an empty failure list without refusing", () => {
  const scratch = createScratch();
  try {
    const reportFile = path.join(scratch, "report.json");
    writeJson(reportFile, reportPayload({ failedTests: [], total: 42 }));
    const { artifact } = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "before",
      reportPaths: [reportFile],
      cwd: REPO_ROOT,
      gitFn: fakeGit(),
      now: new Date("2026-12-11T10:00:00.000Z"),
    });
    assert.deepEqual(artifact.failures, []);
    assert.equal(artifact.runs.numTotalTests, 42);
    assert.equal(artifact.runs.numFailedTests, 0);
    assert.equal(artifact.runs.normalizedFailureCount, 0);
    assert.equal(artifact.runs.countDelta, 0);
    assert.equal(artifact.runs.testFileCount, 1);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("counters above zero with zero normalized reds refuse with UNDERCOUNT", () => {
  const scratch = createScratch();
  try {
    const reportFile = path.join(scratch, "report.json");
    // A report whose counter says one red but whose testResults carry no failed assertion.
    writeJson(reportFile, { numTotalTests: 10, numFailedTests: 1, testResults: [{ name: "src/a.test.ts", status: "passed", assertionResults: [{ status: "passed", fullName: "ok" }] }] });
    assert.throws(
      () =>
        captureSuiteArtifact({
          scratchDir: scratch,
          phase: "before",
          reportPaths: [reportFile],
          cwd: REPO_ROOT,
          gitFn: fakeGit(),
          now: new Date("2026-12-11T10:00:00.000Z"),
        }),
      (error) => error instanceof SuiteBaselineError && error.reasonCode === "UNDERCOUNT",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("git returning null refuses with REVISION_UNRESOLVED and never fabricates a revision", () => {
  const scratch = createScratch();
  try {
    const reportFile = path.join(scratch, "report.json");
    writeJson(reportFile, reportPayload({ failedTests: [] }));
    assert.throws(
      () =>
        captureSuiteArtifact({
          scratchDir: scratch,
          phase: "before",
          reportPaths: [reportFile],
          cwd: REPO_ROOT,
          gitFn: fakeGit({ "rev-parse HEAD": null }),
          now: new Date("2026-12-11T10:00:00.000Z"),
        }),
      (error) => error instanceof SuiteBaselineError && error.reasonCode === "REVISION_UNRESOLVED",
    );
    // resolveGitIdentity directly: every null shape refuses, a clean answer records all four fields.
    assert.throws(
      () => resolveGitIdentity({ cwd: REPO_ROOT, gitFn: fakeGit({ "rev-parse --short HEAD": null }) }),
      (error) => error instanceof SuiteBaselineError && error.reasonCode === "REVISION_UNRESOLVED",
    );
    const identity = resolveGitIdentity({ cwd: REPO_ROOT, gitFn: fakeGit() });
    assert.deepEqual(Object.keys(identity).sort(), ["branch", "dirty", "sha", "short"]);
    assert.equal(identity.dirty, false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("signature normalization keeps the reported engine signature intact and nulls stay null", () => {
  const scratch = createScratch();
  try {
    const reportFile = path.join(scratch, "report.json");
    writeJson(
      reportFile,
      reportPayload({
        failedTests: [
          { fullName: "multiline red", failureMessages: ["  AssertionError:\n   expected true\n  at somewhere\n"] },
          { fullName: "engine red", failureMessages: ["this.store.workflowDefinitionEpoch is not a function"] },
          { fullName: "silent red", failureMessages: [] },
        ],
      }),
    );
    const { artifact } = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "before",
      reportPaths: [reportFile],
      cwd: REPO_ROOT,
      gitFn: fakeGit(),
      now: new Date("2026-12-11T10:00:00.000Z"),
    });
    assert.equal(artifact.failures.length, 3);
    const multiline = artifact.failures.find((failure) => failure.fullName === "multiline red");
    // The spec pins the signature to the FIRST non-empty line, whitespace-collapsed.
    assert.equal(multiline.signature, "AssertionError:");
    const engine = artifact.failures.find((failure) => failure.fullName === "engine red");
    assert.equal(engine.signature, "this.store.workflowDefinitionEpoch is not a function");
    const silent = artifact.failures.find((failure) => failure.fullName === "silent red");
    assert.equal(silent.signature, null); // no message -> null, never a fabricated signature
    // SGR color escapes never enter a signature: a colored and an uncolored run of the same red
    // must produce the SAME signature, or one red would carry two identities across phases.
    const colored = "\u001B[91mAssertionError: expected true\u001B[39m";
    const coloredArtifact = (() => {
      const f = path.join(scratch, "colored.json");
      writeJson(f, reportPayload({ failedTests: [{ fullName: "colored red", failureMessages: [colored] }] }));
      return captureSuiteArtifact({ scratchDir: scratch, phase: "after", reportPaths: [f], cwd: REPO_ROOT, gitFn: fakeGit(), now: new Date("2026-12-11T10:00:00.000Z") }).artifact;
    })();
    assert.equal(coloredArtifact.failures[0].signature, "AssertionError: expected true");
    // Sorted by identity for determinism.
    const identities = artifact.failures.map((failure) => failure.identity);
    assert.deepEqual(identities, [...identities].sort());
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a failed test file with no assertionResults yields one record with fullName null", () => {
  const scratch = createScratch();
  try {
    const reportFile = path.join(scratch, "report.json");
    writeJson(reportFile, {
      numTotalTests: 5,
      numFailedTests: 1,
      testResults: [{ name: "src/broken-import.test.ts", status: "failed", failureMessage: "Error: Cannot find module ./missing" }],
    });
    const { artifact } = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "before",
      reportPaths: [reportFile],
      cwd: REPO_ROOT,
      gitFn: fakeGit(),
      now: new Date("2026-12-11T10:00:00.000Z"),
    });
    assert.equal(artifact.failures.length, 1);
    assert.equal(artifact.failures[0].fullName, null);
    assert.equal(artifact.failures[0].file, "src/broken-import.test.ts");
    assert.equal(artifact.failures[0].signature, "Error: Cannot find module ./missing");
    assert.equal(artifact.runs.countDelta, 0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("normalizeVitestFailureSet makes absolute report paths repo-relative against rootDir", () => {
  const rootDir = "/repo/checkout";
  const normalized = normalizeVitestFailureSet(
    [
      {
        numTotalTests: 1,
        numFailedTests: 1,
        testResults: [
          {
            name: path.join(rootDir, "packages/engine/src/x.test.ts"),
            status: "failed",
            assertionResults: [{ status: "failed", fullName: "x red", failureMessages: ["boom"] }],
          },
        ],
      },
    ],
    { rootDir },
  );
  assert.equal(normalized.failures[0].file, "packages/engine/src/x.test.ts");
  assert.equal(normalized.failures[0].identity, "packages/engine/src/x.test.ts\u0000x red");
});

test("missing report path refuses with REPORT_MISSING; a report directory is scanned recursively", () => {
  const scratch = createScratch();
  try {
    assert.throws(
      () =>
        captureSuiteArtifact({
          scratchDir: scratch,
          phase: "before",
          reportPaths: [path.join(scratch, "does-not-exist.json")],
          cwd: REPO_ROOT,
          gitFn: fakeGit(),
          now: new Date("2026-12-11T10:00:00.000Z"),
        }),
      (error) => error instanceof SuiteBaselineError && error.reasonCode === "REPORT_MISSING",
    );
    // A directory report path is scanned like jsonFiles() in post-merge-full-suite-evidence.mjs.
    const dir = path.join(scratch, "reports");
    mkdirSync(path.join(dir, "nested"), { recursive: true });
    writeJson(path.join(dir, "nested", "deep.json"), reportPayload({ failedTests: [] }));
    writeJson(path.join(dir, "top.json"), reportPayload({ failedTests: [] }));
    writeFileSync(path.join(dir, "notes.txt"), "ignored");
    const { artifact } = captureSuiteArtifact({
      scratchDir: scratch,
      phase: "before",
      reportPaths: [dir],
      cwd: REPO_ROOT,
      gitFn: fakeGit(),
      now: new Date("2026-12-11T10:00:00.000Z"),
    });
    assert.equal(artifact.runs.testFileCount, 1);
    assert.equal(artifact.runs.numTotalTests, 20); // two copies of the same payload summed
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("unknown phase is refused as programmer error, not evidence", () => {
  const scratch = createScratch();
  try {
    assert.throws(
      () =>
        captureSuiteArtifact({
          scratchDir: scratch,
          phase: "middle",
          reportPaths: [path.join(scratch, "x.json")],
          cwd: REPO_ROOT,
          gitFn: fakeGit(),
        }),
      /phase must be "before" or "after"/,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
Step 2 (gate) tests. The fixture-driven cases are the AC3 proof: the diff-vs-red intersection is
computed by the PURE classifier from the two tracked fixtures plus an injected changed-file list
- no filesystem, no git, no second suite run. The refusal cases pin AC2: a missing baseline is a
durable verdict:"refused" manifest with its named reason code, never a skipped verdict and never
a fallback read of the after artifact as the baseline.
*/
const FIXTURE_DIR = path.join(REPO_ROOT, "scripts", "__tests__", "fixtures", "suite-baseline");
const BEFORE_SHA = "1111111111111111111111111111111111111111";
const AFTER_SHA = "2222222222222222222222222222222222222222";

function readFixture(name) {
  return JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), "utf8"));
}

test("pure classifier maps the two fixtures to the four AC3 classifications", () => {
  const before = readFixture(BEFORE_ARTIFACT);
  const after = readFixture(AFTER_ARTIFACT);
  const changedFiles = ["scripts/suite-baseline.mjs"];
  const classification = classifySuiteFailures({ before, after, changedFiles });

  // Baseline-shared red -> preExisting.
  assert.equal(classification.preExisting.length, 1);
  assert.equal(
    classification.preExisting[0].identity,
    "packages/engine/src/__tests__/reliability-interactions/in-review-stall-deadlock-disposition.test.ts\u0000in-review stall disposition > records a bounded stall park",
  );
  // Absent from baseline and inside the diff -> newRegression.
  assert.equal(classification.newRegression.length, 1);
  assert.equal(classification.newRegression[0].file, "scripts/suite-baseline.mjs");
  // Absent from baseline and outside the diff -> unattributed, never a regression without diff evidence.
  assert.equal(classification.unattributed.length, 1);
  assert.equal(classification.unattributed[0].file, "packages/engine/src/__tests__/merge-not-run-gate-wedge.test.ts");
  // Baseline-only red -> fixed.
  assert.equal(classification.fixed.length, 1);
  assert.equal(classification.fixed[0].file, "packages/engine/src/__tests__/unrun-pre-merge-gate-wedge.test.ts");
  // The 61x shape becomes a count, not a manual read: the engine signature appears twice in after.
  assert.equal(classification.signatureCounts["this.store.workflowDefinitionEpoch is not a function"], 2);
});

test("an empty changed-file list never produces preExisting for a non-baseline red", () => {
  const before = readFixture(BEFORE_ARTIFACT);
  const after = readFixture(AFTER_ARTIFACT);
  const classification = classifySuiteFailures({ before, after, changedFiles: [] });
  assert.equal(classification.newRegression.length, 0);
  assert.equal(classification.unattributed.length, 2); // both non-baseline reds are unexplained, not clean
  assert.equal(classification.preExisting.length, 1);
  assert.equal(classification.fixed.length, 1);
});

test("changedFilesBetween keeps null (unusable) and empty-string (genuine empty diff) distinct", () => {
  assert.deepEqual(
    changedFilesBetween({ cwd: REPO_ROOT, baseSha: BEFORE_SHA, headSha: AFTER_SHA, gitFn: fakeGit({ [`diff --name-only ${BEFORE_SHA} ${AFTER_SHA}`]: "" }) }),
    [],
  );
  assert.throws(
    () => changedFilesBetween({ cwd: REPO_ROOT, baseSha: BEFORE_SHA, headSha: AFTER_SHA, gitFn: fakeGit({ [`diff --name-only ${BEFORE_SHA} ${AFTER_SHA}`]: null }) }),
    (error) => error instanceof SuiteBaselineError && error.reasonCode === "DIFF_UNAVAILABLE",
  );
  // A multi-line answer is trimmed, filtered, and sorted.
  assert.deepEqual(
    changedFilesBetween({
      cwd: REPO_ROOT,
      baseSha: BEFORE_SHA,
      headSha: AFTER_SHA,
      gitFn: fakeGit({ [`diff --name-only ${BEFORE_SHA} ${AFTER_SHA}`]: "\nb\n a \n" }),
    }),
    ["a", "b"],
  );
});

test("gate on an after-only scratch refuses with MISSING_BEFORE_SUITE and writes a durable refused manifest", () => {
  const scratch = createScratch();
  try {
    // Only the after artifact exists - the exact shape the transfer reported.
    writeJson(path.join(scratch, AFTER_ARTIFACT), readFixture(AFTER_ARTIFACT));
    const report = attributeSuiteBaseline({
      scratchDir: scratch,
      cwd: REPO_ROOT,
      gitFn: fakeGit(),
      now: new Date("2026-12-11T11:00:00.000Z"),
    });
    assert.equal(report.verdict, "refused");
    assert.equal(report.reasonCode, "MISSING_BEFORE_SUITE");
    assert.match(report.message, /before-suite\.json/);
    // The refusal is durable: attribution.json is written first, not just returned.
    const onDisk = JSON.parse(readFileSync(path.join(scratch, ATTRIBUTION_ARTIFACT), "utf8"));
    assert.equal(onDisk.verdict, "refused");
    assert.equal(onDisk.reasonCode, "MISSING_BEFORE_SUITE");
    assert.equal(onDisk.paths.before, path.join(scratch, BEFORE_ARTIFACT));
    assert.equal(onDisk.paths.after, path.join(scratch, AFTER_ARTIFACT));
    // Partial evidence: the readable after artifact is carried, the absent baseline is null.
    assert.equal(onDisk.evidence.before, null);
    assert.equal(onDisk.evidence.after.revision.sha, AFTER_SHA);
    // No fallback: the gate never reads the after artifact as the baseline, and "skipped" is unrepresentable.
    assert.equal(VERDICTS.includes(report.verdict), true);
    assert.equal(report.verdict, "refused");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("gate refuses a missing after artifact, malformed JSON, and an unsupported schema version", () => {
  const scratch = createScratch();
  try {
    writeJson(path.join(scratch, BEFORE_ARTIFACT), readFixture(BEFORE_ARTIFACT));
    const missingAfter = attributeSuiteBaseline({ scratchDir: scratch, cwd: REPO_ROOT, gitFn: fakeGit() });
    assert.equal(missingAfter.verdict, "refused");
    assert.equal(missingAfter.reasonCode, "MISSING_AFTER_SUITE");
    assert.equal(missingAfter.evidence.before.revision.sha, BEFORE_SHA); // baseline carried as partial evidence

    writeFileSync(path.join(scratch, AFTER_ARTIFACT), "{ not json");
    const malformed = attributeSuiteBaseline({ scratchDir: scratch, cwd: REPO_ROOT, gitFn: fakeGit() });
    assert.equal(malformed.verdict, "refused");
    assert.equal(malformed.reasonCode, "MALFORMED_ARTIFACT");

    writeJson(path.join(scratch, AFTER_ARTIFACT), { ...readFixture(AFTER_ARTIFACT), schemaVersion: 99 });
    const unsupported = attributeSuiteBaseline({ scratchDir: scratch, cwd: REPO_ROOT, gitFn: fakeGit() });
    assert.equal(unsupported.verdict, "refused");
    assert.equal(unsupported.reasonCode, "UNSUPPORTED_SCHEMA_VERSION");

    // Malformed baseline refuses too - there is no legacy reader and no fallback.
    writeFileSync(path.join(scratch, BEFORE_ARTIFACT), "[]");
    const malformedBefore = attributeSuiteBaseline({ scratchDir: scratch, cwd: REPO_ROOT, gitFn: fakeGit() });
    assert.equal(malformedBefore.verdict, "refused");
    assert.equal(malformedBefore.reasonCode, "MALFORMED_ARTIFACT");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("gate refuses with DIFF_UNAVAILABLE when git cannot answer, and never reclassifies on a null diff", () => {
  const scratch = createScratch();
  try {
    writeJson(path.join(scratch, BEFORE_ARTIFACT), readFixture(BEFORE_ARTIFACT));
    writeJson(path.join(scratch, AFTER_ARTIFACT), readFixture(AFTER_ARTIFACT));
    const gitFn = fakeGit({ [`diff --name-only ${BEFORE_SHA} ${AFTER_SHA}`]: null });
    const report = attributeSuiteBaseline({ scratchDir: scratch, cwd: REPO_ROOT, gitFn });
    assert.equal(report.verdict, "refused");
    assert.equal(report.reasonCode, "DIFF_UNAVAILABLE");
    const onDisk = JSON.parse(readFileSync(path.join(scratch, ATTRIBUTION_ARTIFACT), "utf8"));
    assert.equal(onDisk.verdict, "refused");
    assert.equal(onDisk.reasonCode, "DIFF_UNAVAILABLE");
    assert.equal(onDisk.evidence.changedFiles, null);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("gate classifies a real pair: a diff-touching red yields verdict regressions, a clean pair yields clean", () => {
  const scratch = createScratch();
  try {
    writeJson(path.join(scratch, BEFORE_ARTIFACT), readFixture(BEFORE_ARTIFACT));
    writeJson(path.join(scratch, AFTER_ARTIFACT), readFixture(AFTER_ARTIFACT));
    const diffGit = fakeGit({ [`diff --name-only ${BEFORE_SHA} ${AFTER_SHA}`]: "scripts/suite-baseline.mjs\n" });
    const report = attributeSuiteBaseline({ scratchDir: scratch, cwd: REPO_ROOT, gitFn: diffGit });
    assert.equal(report.verdict, "regressions");
    assert.equal(report.reasonCode, null);
    assert.deepEqual(report.evidence.changedFiles, ["scripts/suite-baseline.mjs"]);
    assert.equal(report.counts.newRegression, 1);
    assert.equal(report.counts.preExisting, 1);
    assert.equal(report.counts.fixed, 1);
    assert.equal(report.counts.unattributed, 1);
    const onDisk = JSON.parse(readFileSync(path.join(scratch, ATTRIBUTION_ARTIFACT), "utf8"));
    assert.equal(onDisk.verdict, "regressions");

    // The same pair with a genuine empty diff: nothing is proven card-caused, so the verdict is clean
    // (unattributed reds are surfaced, never laundered into a regression or a refusal).
    writeJson(path.join(scratch, AFTER_ARTIFACT), {
      ...readFixture(AFTER_ARTIFACT),
      failures: readFixture(BEFORE_ARTIFACT).failures,
    });
    const emptyDiffGit = fakeGit({ [`diff --name-only ${BEFORE_SHA} ${AFTER_SHA}`]: "" });
    const clean = attributeSuiteBaseline({ scratchDir: scratch, cwd: REPO_ROOT, gitFn: emptyDiffGit });
    assert.equal(clean.verdict, "clean");
    assert.equal(clean.counts.newRegression, 0);
    assert.equal(clean.counts.preExisting, 2);
    assert.equal(clean.counts.fixed, 0);
    assert.equal(clean.counts.unattributed, 0);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
CLI-level tests using the post-merge-full-suite-evidence.test.mjs spawn pattern: the spawned CLI
and the in-process functions are one seam, and this case proves the two cannot drift apart. The
spawned gate on an after-only scratch must exit nonzero and print the named reason code (AC2 by
real CLI invocation, not only by the test runner).
*/
test("spawned CLI gate on an after-only scratch exits nonzero and prints MISSING_BEFORE_SUITE", () => {
  const scratch = createScratch();
  try {
    writeJson(path.join(scratch, AFTER_ARTIFACT), readFixture(AFTER_ARTIFACT));
    const result = spawnSync(process.execPath, ["scripts/suite-baseline.mjs", "gate", "--scratch", scratch], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SUITE_BASELINE_GATE: refused - MISSING_BEFORE_SUITE/);
    assert.ok(result.stderr.includes(path.join(scratch, BEFORE_ARTIFACT)), "the refusal names the missing artifact path");
    // The durable manifest agrees with the printed verdict.
    const onDisk = JSON.parse(readFileSync(path.join(scratch, ATTRIBUTION_ARTIFACT), "utf8"));
    assert.equal(onDisk.verdict, "refused");
    assert.equal(onDisk.reasonCode, "MISSING_BEFORE_SUITE");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("spawned CLI help exits 0 and lists the closed verdict vocabulary", () => {
  const result = spawnSync(process.execPath, ["scripts/suite-baseline.mjs", "help"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /clean/);
  assert.match(result.stdout, /regressions/);
  assert.match(result.stdout, /refused/);
});

test("importing main never triggers a run and injectable stdio keeps tests silent", () => {
  const scratch = createScratch();
  try {
    writeJson(path.join(scratch, AFTER_ARTIFACT), readFixture(AFTER_ARTIFACT));
    let stdoutText = "";
    let stderrText = "";
    const code = main(["gate", "--scratch", scratch], {
      stdout: { write: (chunk) => { stdoutText += chunk; } },
      stderr: { write: (chunk) => { stderrText += chunk; } },
    });
    assert.equal(code, 1);
    assert.match(stderrText, /SUITE_BASELINE_GATE: refused - MISSING_BEFORE_SUITE/);
    assert.equal(stdoutText, "");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("spawned CLI capture writes the phase artifact and records the git revision of the checkout", () => {
  const scratch = createScratch();
  try {
    const reportFile = path.join(scratch, "report.json");
    writeJson(reportFile, reportPayload({ failedTests: [] }));
    // The capture runs against this real worktree checkout, so revision.sha is real git evidence.
    const result = spawnSync(
      process.execPath,
      ["scripts/suite-baseline.mjs", "capture", "--phase", "before", "--scratch", scratch, "--report", reportFile, "--cwd", REPO_ROOT, "--command", "vitest run <lane>"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const artifact = JSON.parse(readFileSync(path.join(scratch, BEFORE_ARTIFACT), "utf8"));
    assert.equal(artifact.phase, "before");
    assert.equal(typeof artifact.revision.sha, "string");
    assert.match(artifact.revision.sha, /^[0-9a-f]{40}$/);
    assert.equal(artifact.command, "vitest run <lane>");
    assert.deepEqual(artifact.failures, []);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});