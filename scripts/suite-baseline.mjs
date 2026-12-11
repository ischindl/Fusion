#!/usr/bin/env node

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
A red test run carries no proof of what was already red, so a reviewer attributes reds by hand
through file overlap plus an error signature (the recorded case: 479 failing tests attributed to
another owner purely by the repeated signature "this.store.workflowDefinitionEpoch is not a
function", 61 occurrences; RUFU-851 had to baseline 11 engine reds by hand). This script ships
the missing procedure as repo tooling modelled on scripts/post-merge-full-suite-evidence.mjs:
read the observed artifacts, always write a manifest, then refuse with named reason codes - it
never manufactures approval.

One path, no compatibility layer: before-suite.json is the only baseline source, a missing or
malformed baseline is a hard refusal, and there is no fallback that reads after-suite.json as
the baseline (operator directive, transferred from STAS-369). The verdict vocabulary is exactly
clean | regressions | refused with no "skipped" value, which is what makes AC2 mechanically
true rather than a promise.
*/

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultGitRunner } from "./lib/content-hash.mjs";

export const SCHEMA_VERSION = 1;

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
Fixed artifact names; --scratch is the only location knob. The verdict array is the closed
vocabulary: it structurally contains no "skipped" (and no "pass" / "no-op"), so a refusal can
never be laundered into a non-failure exit and an absent baseline can never read as a pass.
*/
export const BEFORE_ARTIFACT = "before-suite.json";
export const AFTER_ARTIFACT = "after-suite.json";
export const ATTRIBUTION_ARTIFACT = "attribution.json";
export const VERDICTS = ["clean", "regressions", "refused"];

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
The closed refusal vocabulary. Every refusal writes attribution.json with exactly one of these
codes and exits nonzero. REVISION_UNRESOLVED and DIFF_UNAVAILABLE exist because git returning
null (unusable) must never be folded into an empty answer: an empty revision would record a
suite as running on no revision, and an empty diff would silently reclassify every own
regression as "unattributed" (the honest-absence convention documented in
scripts/lib/content-hash.mjs). UNDERCOUNT exists because a runner that reports failures while
zero normalized reds were captured is contradicting itself; folding that into silence is how a
red population disappears from the evidence.
*/
export const REASON_CODES = [
  "MISSING_BEFORE_SUITE",
  "MISSING_AFTER_SUITE",
  "UNSUPPORTED_SCHEMA_VERSION",
  "MALFORMED_ARTIFACT",
  "REVISION_UNRESOLVED",
  "REPORT_MISSING",
  "UNDERCOUNT",
  "DIFF_UNAVAILABLE",
];

export const DEFAULT_SCRATCH_DIR = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  ".fusion",
  "suite-baseline",
);

/* Failure-message signatures are collapsed to one line and capped so a stack-trace wall cannot
   bloat the tracked artifacts; 200 chars keeps the reported engine signature intact. */
const SIGNATURE_MAX_CHARS = 200;

/*
FNXC:SuiteBaseline 2026-12-11-13:20:
SGR color-escape stripper for signatures. Built via the RegExp constructor so the control
characters live in a string, not a regex literal (eslint no-control-regex), and the escape
sequence is spelled as text: vitest's json reports can embed ESC[90m gray-dim codes inside
failureMessages, and an unstripped signature would give one red two identities across a colored
and an uncolored run.
*/
const ANSI_SGR_PATTERN = new RegExp(
  // eslint-disable-next-line no-control-regex -- ESC is the literal byte this stripper exists to remove; building it any other way would either embed the control character in a regex literal or fail to match real vitest output.
  "\\u001B\\[[0-9;]*m",
  "g",
);

export class SuiteBaselineError extends Error {
  constructor(reasonCode, message, detail) {
    super(message);
    this.name = "SuiteBaselineError";
    this.reasonCode = reasonCode;
    if (detail !== undefined) this.detail = detail;
  }
}

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
resolveGitIdentity records the revision a suite actually ran on, read from git and never
asserted: sha, short, branch, and the dirty working-tree flag. Any null from the runner is the
named refusal REVISION_UNRESOLVED - never a fabricated revision, never a null written into the
artifact. dirty is recorded (the artifact states the checkout state) and is never gated away.
*/
export function resolveGitIdentity({ cwd, gitFn = defaultGitRunner } = {}) {
  const read = (args) => {
    const out = gitFn(args, cwd);
    if (out === null) {
      throw new SuiteBaselineError(
        "REVISION_UNRESOLVED",
        `git ${args.join(" ")} returned no answer in ${cwd}; a null git answer is unusable evidence, never an empty revision`,
      );
    }
    return out;
  };
  const sha = read(["rev-parse", "HEAD"]);
  const short = read(["rev-parse", "--short", "HEAD"]);
  const branch = read(["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = read(["status", "--porcelain"]);
  return { sha, short, branch, dirty: status.length > 0 };
}

function relativize(filePath, rootDir) {
  if (!path.isAbsolute(filePath)) return filePath.split(path.sep).join("/");
  const rel = path.relative(rootDir, filePath);
  if (rel === "" || rel.startsWith("..")) return filePath.split(path.sep).join("/");
  return rel.split(path.sep).join("/");
}

function signatureFrom(messages) {
  if (!Array.isArray(messages)) return null;
  for (const message of messages) {
    if (typeof message !== "string") continue;
    for (const line of message.split("\n")) {
      /*
      FNXC:SuiteBaseline 2026-12-11-13:20:
      SGR color escapes are stripped BEFORE collapsing: a vitest json report written by a colored
      run and one written by a --reporter=dot --silent=passed-only run can carry the same failure
      with different escape bytes, and an unstripped signature would make one red present under two
      identities across phases - a preExisting red reclassified as newRegression on color alone.
      Measured: unrun-pre-merge-gate-wedge reds carry ESC[90m gray-dim escapes inside the message.
      */
      const stripped = line.replace(ANSI_SGR_PATTERN, "");
      const collapsed = stripped.trim().replace(/\s+/g, " ");
      if (collapsed.length > 0) return collapsed.slice(0, SIGNATURE_MAX_CHARS);
    }
  }
  return null;
}

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
normalizeVitestFailureSet walks the vitest json-reporter shape already consumed by
scripts/post-merge-full-suite-evidence.mjs (testResults[].name / assertionResults[] /
numFailedTests) and produces the deduplicated red list. Three honest data states are pinned:
a failed test file with no assertionResults yields ONE record with fullName null and the
signature taken from the file-level message (never dropped); an assertion carrying no
failureMessages yields signature null and never a fabricated one; the same red identity emitted
by two report files is deduplicated and counted once. countDelta exposes any partial
counter-vs-list contradiction for review; the hard refusal stays the enumerated
numFailedTests > 0 with zero normalized records (UNDERCOUNT), because dedup legitimately
shrinks a summed counter (one red reported by two copies of the same run).
*/
export function normalizeVitestFailureSet(reports, { rootDir } = {}) {
  const failures = new Map();
  const testFiles = new Set();
  let numTotalTests = 0;
  let numFailedTests = 0;

  for (const report of reports) {
    numTotalTests += Number.isInteger(report?.numTotalTests) ? report.numTotalTests : 0;
    numFailedTests += Number.isInteger(report?.numFailedTests) ? report.numFailedTests : 0;
    for (const entry of Array.isArray(report?.testResults) ? report.testResults : []) {
      const file = relativize(String(entry?.name ?? ""), rootDir ?? process.cwd());
      testFiles.add(file);
      const assertions = Array.isArray(entry?.assertionResults) ? entry.assertionResults : [];
      const failed = assertions.filter((assertion) => assertion?.status === "failed");
      if (failed.length === 0) {
        // A failed file carrying no assertionResults is still a red: one record, fullName null.
        if (entry?.status === "failed") {
          const identity = `${file}\u0000`;
          if (!failures.has(identity)) {
            failures.set(identity, {
              identity,
              file,
              fullName: null,
              signature: signatureFrom([entry?.failureMessage, ...(Array.isArray(entry?.failureMessages) ? entry.failureMessages : [])]),
            });
          }
        }
        continue;
      }
      for (const assertion of failed) {
        const fullName = typeof assertion?.fullName === "string" ? assertion.fullName : null;
        const identity = `${file}\u0000${fullName ?? ""}`;
        if (failures.has(identity)) continue; // dedupe identical identities across reports
        failures.set(identity, {
          identity,
          file,
          fullName,
          signature: signatureFrom(assertion?.failureMessages),
        });
      }
    }
  }

  const sorted = [...failures.values()].sort((a, b) => (a.identity < b.identity ? -1 : a.identity > b.identity ? 1 : 0));
  return {
    failures: sorted,
    testFileCount: testFiles.size,
    numTotalTests,
    numFailedTests,
    countDelta: numFailedTests - sorted.length,
  };
}

function collectReportFiles(reportPath) {
  let stats;
  try {
    stats = statSync(reportPath);
  } catch {
    throw new SuiteBaselineError("REPORT_MISSING", `report path does not exist: ${reportPath}`, reportPath);
  }
  if (stats.isFile()) return [reportPath];
  if (!stats.isDirectory()) {
    throw new SuiteBaselineError("REPORT_MISSING", `report path is neither a file nor a directory: ${reportPath}`, reportPath);
  }
  // Recursive scan, mirroring jsonFiles() in scripts/post-merge-full-suite-evidence.mjs.
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const child = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else if (entry.isFile() && entry.name.endsWith(".json")) files.push(child);
    }
  };
  walk(reportPath);
  if (files.length === 0) {
    throw new SuiteBaselineError("REPORT_MISSING", `report directory contains no .json files: ${reportPath}`, reportPath);
  }
  return files;
}

function parseReportFile(filePath) {
  let payload;
  try {
    payload = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    throw new SuiteBaselineError("MALFORMED_ARTIFACT", `report file is not parsable JSON: ${filePath}`, filePath);
  }
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.testResults)) {
    throw new SuiteBaselineError("MALFORMED_ARTIFACT", `report file has no testResults array (not a vitest json report): ${filePath}`, filePath);
  }
  return payload;
}

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
captureSuiteArtifact writes exactly <scratchDir>/before-suite.json or <scratchDir>/after-suite.json
(fixed names), carrying schemaVersion, phase, capturedAt, the git identity of the checkout the
suite ran on, the run counters, and the sorted deduplicated failure list. An all-green run with
zero counters is legitimate and writes failures: []; a counter-above-zero run with zero
normalized reds refuses with UNDERCOUNT rather than recording a contradictory artifact.
*/
export function captureSuiteArtifact({ scratchDir, phase, reportPaths, cwd, gitFn = defaultGitRunner, now = new Date(), command } = {}) {
  if (phase !== "before" && phase !== "after") {
    throw new Error(`phase must be "before" or "after", got ${JSON.stringify(phase)}`);
  }
  if (!Array.isArray(reportPaths) || reportPaths.length === 0) {
    throw new SuiteBaselineError("REPORT_MISSING", "capture requires at least one --report path");
  }
  const reports = [];
  for (const reportPath of reportPaths) {
    for (const file of collectReportFiles(reportPath)) reports.push(parseReportFile(file));
  }
  const normalized = normalizeVitestFailureSet(reports, { rootDir: cwd });
  if (normalized.numFailedTests > 0 && normalized.failures.length === 0) {
    throw new SuiteBaselineError(
      "UNDERCOUNT",
      `runner reported ${normalized.numFailedTests} failed test(s) but zero normalized reds were captured; the artifact would contradict its own counters`,
    );
  }
  const revision = resolveGitIdentity({ cwd, gitFn });
  const artifact = {
    schemaVersion: SCHEMA_VERSION,
    phase,
    capturedAt: now.toISOString(),
    ...(command ? { command } : {}),
    revision,
    runs: {
      reportPaths: reportPaths.map((reportPath) => path.resolve(reportPath)),
      testFileCount: normalized.testFileCount,
      numTotalTests: normalized.numTotalTests,
      numFailedTests: normalized.numFailedTests,
      normalizedFailureCount: normalized.failures.length,
      countDelta: normalized.countDelta,
    },
    failures: normalized.failures,
  };
  const fileName = phase === "before" ? BEFORE_ARTIFACT : AFTER_ARTIFACT;
  const outFile = path.join(scratchDir, fileName);
  mkdirSync(scratchDir, { recursive: true });
  writeFileSync(outFile, `${JSON.stringify(artifact, null, 2)}\n`);
  return { outFile, artifact };
}

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
classifySuiteFailures is the AC3 answer: a PURE function over two parsed artifacts plus a
changed-file list, taking no filesystem and no git access, so the diff-vs-red intersection is
computable from the artifacts alone with no second suite run. Per after-red identity: present
in the baseline -> preExisting; absent and its file is in the diff -> newRegression; absent and
out of the diff -> unattributed (an honest "not explained by this card's diff", e.g. a flake or
environmental red - surfaced for review, never folded into preExisting and never called a
regression without diff evidence). Baseline identities absent from the after artifact -> fixed.
signatureCounts turns the 61x repeated-signature shape into a count instead of a manual read.
*/
export function classifySuiteFailures({ before, after, changedFiles } = {}) {
  const beforeIds = new Set((before?.failures ?? []).map((failure) => failure.identity));
  const afterIds = new Set((after?.failures ?? []).map((failure) => failure.identity));
  const changed = new Set(changedFiles ?? []);
  const preExisting = [];
  const newRegression = [];
  const unattributed = [];
  const fixed = [];
  const signatureCounts = {};
  for (const failure of after?.failures ?? []) {
    if (beforeIds.has(failure.identity)) preExisting.push(failure);
    else if (changed.has(failure.file)) newRegression.push(failure);
    else unattributed.push(failure);
    if (typeof failure.signature === "string") {
      signatureCounts[failure.signature] = (signatureCounts[failure.signature] ?? 0) + 1;
    }
  }
  for (const failure of before?.failures ?? []) {
    if (!afterIds.has(failure.identity)) fixed.push(failure);
  }
  return { preExisting, newRegression, unattributed, fixed, signatureCounts };
}

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
changedFilesBetween keeps the two git outcomes distinct (scripts/lib/content-hash.mjs
convention): null means the diff is UNUSABLE and refuses with DIFF_UNAVAILABLE, because an
empty list would silently reclassify every own regression as unattributed; "" means a genuine
empty diff and yields []. Both revisions are recorded rev names the caller already proved
resolvable (REVISION_UNRESOLVED fires at capture, never here).
*/
export function changedFilesBetween({ cwd, baseSha, headSha, gitFn = defaultGitRunner } = {}) {
  const out = gitFn(["diff", "--name-only", baseSha, headSha], cwd);
  if (out === null) {
    throw new SuiteBaselineError(
      "DIFF_UNAVAILABLE",
      `git diff --name-only ${baseSha} ${headSha} returned no answer in ${cwd}; an unusable diff must never read as an empty diff`,
    );
  }
  return out
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .sort();
}

function readPhaseArtifact(artifactPath, phase, missingCode) {
  if (!existsSync(artifactPath)) {
    throw new SuiteBaselineError(missingCode, `phase artifact is absent: ${artifactPath}`, artifactPath);
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(artifactPath, "utf8"));
  } catch {
    throw new SuiteBaselineError("MALFORMED_ARTIFACT", `phase artifact is not parsable JSON: ${artifactPath}`, artifactPath);
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.failures) || !parsed.revision || typeof parsed.revision.sha !== "string") {
    throw new SuiteBaselineError("MALFORMED_ARTIFACT", `phase artifact is missing required fields (revision.sha, failures[]): ${artifactPath}`, artifactPath);
  }
  if (parsed.schemaVersion !== SCHEMA_VERSION) {
    throw new SuiteBaselineError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `phase artifact ${phase} declares schemaVersion ${JSON.stringify(parsed.schemaVersion)}, expected ${SCHEMA_VERSION}; there is no legacy reader and no fallback`,
      artifactPath,
    );
  }
  return parsed;
}

function evidenceFor(artifact) {
  if (!artifact) return null;
  return {
    revision: artifact.revision,
    numTotalTests: artifact.runs?.numTotalTests ?? null,
    numFailedTests: artifact.runs?.numFailedTests ?? null,
    normalizedFailureCount: artifact.runs?.normalizedFailureCount ?? artifact.failures?.length ?? null,
  };
}

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
attributeSuiteBaseline ALWAYS writes <scratchDir>/attribution.json first and only then reports
the verdict, so a refusal is durable rather than a transient message (the post-merge collector
pattern: read observed artifacts, always write the manifest, refuse with named reason codes).
It returns the report instead of throwing on evidence refusals; main() maps the verdict to the
exit code. On refusal the report carries verdict "refused", the single reasonCode, the resolved
paths, and whatever partial evidence it could gather before the refusal point.

Verdict derivation: "regressions" iff newRegression is non-empty, else "clean". An unattributed
red is NOT proven card-caused (its file is outside the card's diff), so it never flips the
verdict to "regressions" and there is no refusal code for it; it is surfaced in the manifest and
the docs tell the reviewer that a non-empty unattributed bucket means the run is not fully
explained and must be read before merge. That keeps the eight-code refusal surface closed.
*/
export function attributeSuiteBaseline({ scratchDir, cwd, gitFn = defaultGitRunner, now = new Date() } = {}) {
  const beforePath = path.join(scratchDir, BEFORE_ARTIFACT);
  const afterPath = path.join(scratchDir, AFTER_ARTIFACT);
  const attributionPath = path.join(scratchDir, ATTRIBUTION_ARTIFACT);
  const paths = { scratchDir, before: beforePath, after: afterPath, attribution: attributionPath };

  const refuse = (reasonCode, message, evidence) => {
    const report = {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: now.toISOString(),
      verdict: "refused",
      reasonCode,
      message,
      paths,
      evidence,
      classification: null,
      counts: null,
    };
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(attributionPath, `${JSON.stringify(report, null, 2)}\n`);
    return report;
  };

  let before;
  let after;
  try {
    before = readPhaseArtifact(beforePath, "before", "MISSING_BEFORE_SUITE");
  } catch (error) {
    // The after artifact may still exist and be readable; carry it as partial evidence.
    let partialAfter = null;
    try {
      partialAfter = existsSync(afterPath) ? JSON.parse(readFileSync(afterPath, "utf8")) : null;
    } catch {
      partialAfter = null;
    }
    return refuse(error.reasonCode, error.message, { before: null, after: evidenceFor(partialAfter), changedFiles: null });
  }
  try {
    after = readPhaseArtifact(afterPath, "after", "MISSING_AFTER_SUITE");
  } catch (error) {
    return refuse(error.reasonCode, error.message, { before: evidenceFor(before), after: null, changedFiles: null });
  }

  let changedFiles;
  try {
    changedFiles = changedFilesBetween({ cwd, baseSha: before.revision.sha, headSha: after.revision.sha, gitFn });
  } catch (error) {
    if (error instanceof SuiteBaselineError && error.reasonCode === "DIFF_UNAVAILABLE") {
      return refuse("DIFF_UNAVAILABLE", error.message, { before: evidenceFor(before), after: evidenceFor(after), changedFiles: null });
    }
    throw error;
  }

  const classification = classifySuiteFailures({ before, after, changedFiles });
  const verdict = classification.newRegression.length > 0 ? "regressions" : "clean";
  const report = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: now.toISOString(),
    verdict,
    reasonCode: null,
    paths,
    evidence: {
      before: evidenceFor(before),
      after: evidenceFor(after),
      changedFiles,
    },
    classification,
    counts: {
      beforeFailures: before.failures.length,
      afterFailures: after.failures.length,
      preExisting: classification.preExisting.length,
      newRegression: classification.newRegression.length,
      fixed: classification.fixed.length,
      unattributed: classification.unattributed.length,
    },
  };
  mkdirSync(scratchDir, { recursive: true });
  writeFileSync(attributionPath, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

const HELP_TEXT = `Usage: node scripts/suite-baseline.mjs <capture|gate|help> [flags]

capture  Write a phase artifact (before-suite.json / after-suite.json) from vitest json reports.
  --phase <before|after>   which artifact to write (required)
  --report <path>          vitest json report file or directory (repeatable)
  --scratch <dir>          scratch directory (default: .fusion/suite-baseline at repo root)
  --command <string>       provenance string recorded verbatim in the artifact
  --cwd <dir>              checkout the suite ran on (default: repo root owning this script)

gate     Attribute after-suite reds against the before baseline.
  --scratch <dir>          scratch directory holding both artifacts
  --cwd <dir>              checkout to run git diff in (default: repo root owning this script)

help     Print this text.

Exit codes: 0 only for verdict "clean"; 1 for "regressions" and for every "refused".
There is no "skipped" verdict: a missing or malformed baseline is a hard refusal that names
its reason code and writes attribution.json, never a silent pass.
`;

function parseArgs(argv) {
  const args = { verb: null, phase: null, reportPaths: [], scratch: null, command: null, cwd: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "capture" || arg === "gate" || arg === "help") {
      if (args.verb) throw new Error(`Multiple verbs given: ${args.verb} and ${arg}`);
      args.verb = arg;
    } else if (arg === "--phase") {
      args.phase = argv[++i] ?? null;
      if (!args.phase) throw new Error("--phase requires a value");
    } else if (arg === "--report") {
      const value = argv[++i];
      if (!value) throw new Error("--report requires a value");
      args.reportPaths.push(value);
    } else if (arg === "--scratch") {
      args.scratch = argv[++i] ?? null;
      if (!args.scratch) throw new Error("--scratch requires a value");
    } else if (arg === "--command") {
      args.command = argv[++i] ?? null;
      if (!args.command) throw new Error("--command requires a value");
    } else if (arg === "--cwd") {
      args.cwd = argv[++i] ?? null;
      if (!args.cwd) throw new Error("--cwd requires a value");
    } else if (arg === "--help" || arg === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return args;
}

const REPO_ROOT_DEFAULT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/*
FNXC:SuiteBaseline 2026-12-11-10:43:
main() is the single CLI seam; the in-process functions are the single logic seam, so the two
cannot drift (the same exported-main + argv-guard shape as scripts/check-quarantine-ledger.mjs).
Exit codes: 0 only for "clean"; 1 for "regressions" and every refusal. Every refusal prints one
greppable line "SUITE_BASELINE_GATE: refused - <CODE> <path>" naming the reason code and the
resolved path it looked at. attribution.json is written before the message by
attributeSuiteBaseline, so the refusal is durable rather than transient.
*/
export function main(argv = process.argv.slice(2), { stdout = process.stdout, stderr = process.stderr, repoRoot = REPO_ROOT_DEFAULT } = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (error) {
    stderr.write(`${error.message}\n`);
    return 1;
  }
  if (args.help || !args.verb || args.verb === "help") {
    stdout.write(HELP_TEXT);
    return args.help || args.verb === "help" ? 0 : 1;
  }
  const cwd = args.cwd ? path.resolve(args.cwd) : repoRoot;
  const scratchDir = args.scratch ? path.resolve(args.scratch) : DEFAULT_SCRATCH_DIR;

  if (args.verb === "capture") {
    if (args.phase !== "before" && args.phase !== "after") {
      stderr.write("SUITE_BASELINE_GATE: refused - capture requires --phase before|after\n");
      return 1;
    }
    try {
      const { outFile } = captureSuiteArtifact({
        scratchDir,
        phase: args.phase,
        reportPaths: args.reportPaths,
        cwd,
        ...(args.command ? { command: args.command } : {}),
      });
      stdout.write(`SUITE_BASELINE: captured ${args.phase} phase to ${outFile}\n`);
      return 0;
    } catch (error) {
      if (error instanceof SuiteBaselineError) {
        stderr.write(`SUITE_BASELINE_GATE: refused - ${error.reasonCode} ${error.detail ?? error.message}\n`);
      } else {
        stderr.write(`${error.message}\n`);
      }
      return 1;
    }
  }

  // gate
  let report;
  try {
    report = attributeSuiteBaseline({ scratchDir, cwd });
  } catch (error) {
    // An unexpected throw (e.g. an unwritable scratch dir) is still a refusal-shaped failure.
    stderr.write(`SUITE_BASELINE_GATE: refused - MALFORMED_ARTIFACT ${error.message}\n`);
    return 1;
  }
  if (report.verdict === "refused") {
    const refusalPath =
      report.reasonCode === "MISSING_BEFORE_SUITE" ? report.paths.before
      : report.reasonCode === "MISSING_AFTER_SUITE" ? report.paths.after
      : report.paths.attribution;
    stderr.write(`SUITE_BASELINE_GATE: refused - ${report.reasonCode} ${refusalPath}\n`);
    return 1;
  }
  stdout.write(
    `SUITE_BASELINE_GATE: ${report.verdict} - ${report.counts.newRegression} new regression(s), ` +
      `${report.counts.preExisting} pre-existing, ${report.counts.unattributed} unattributed, ${report.counts.fixed} fixed; see ${report.paths.attribution}\n`,
  );
  return report.verdict === "clean" ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main();