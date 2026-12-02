#!/usr/bin/env node
/*
FNXC:PgTestNamingContract 2026-11-23-04:15 (RUFU-869):
Blocking gate check: a test file that reaches PostgreSQL must carry a PostgreSQL-bearing filename.

The defect this refuses is not cosmetic. packages/engine/src/__tests__/agent-activity-writers.test.ts
carried a database-free suite and a PostgreSQL suite under one plain name; the ledger quarantined it
on 2026-09-29 as an assertion flake (record 17 of the observed-flakes register) while the reported
direct run was `PostgresError: password authentication failed for user "schindler"` with every
assertion intact, and the 14-day deletion ratchet then scheduled real coverage for destruction. A
lane misrouting read as flakiness because nothing in the tree recorded which lane the file belonged
to; the filename was the only available statement, and it was silent.

Why refuse rather than reroute: scripts/__tests__/engine-vitest-gate-policy.test.mjs pins that the
default core config "must discover PG tests" and "must not narrow discovery", and engine-default
discovers every engine test file with 40+ suffixed files already inside it. Adding a suffix exclusion
would break a tested contract and silently move work out of a lane CI counts, so the enforceable
remedy is the introducing commit.

It belongs INSIDE test:gate:static rather than in a non-blocking run: outside the blocking prefix a
mis-named file stays invisible through review and merge, and the first automated notice anyone gets is
the deletion ratchet eating the file two weeks later.
*/
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findMisScheduledTestFiles, isPgBearingName, isTestFileName } from "./lib/pg-test-evidence.mjs";

export const ALLOWLIST_PATH = "scripts/lib/pg-test-naming-allowlist.json";
export const SCAN_ROOTS = ["packages", "plugins"];
const USAGE = [
  "usage: node scripts/check-pg-test-naming.mjs [--list-violations] [--json]",
  "  --list-violations  print the full census of PostgreSQL-backed tests whose name does not say so, then exit 0",
  "  --json             emit the census summary, violations, and exemption counts as JSON, then exit 0",
  "",
].join("\n");

/** Validate the exemption shape at load so a malformed data file fails loudly, never quietly wide open. */
export function validateAllowlistEntries(entries) {
  if (!Array.isArray(entries)) throw new Error(`${ALLOWLIST_PATH} must contain an entries array`);
  return entries.map((entry, index) => {
    const prefix = `${ALLOWLIST_PATH} entries[${index}]`;
    if (!entry || typeof entry.file !== "string" || !entry.file.trim()) {
      throw new Error(`${prefix} must include a non-empty file`);
    }
    if (typeof entry.reason !== "string" || !entry.reason.trim()) {
      throw new Error(`${prefix} (${entry?.file}) must include a non-empty reason naming what must happen to retire it`);
    }
    if (typeof entry.allowlistedAt !== "string" || Number.isNaN(Date.parse(entry.allowlistedAt))) {
      throw new Error(`${prefix} (${entry?.file}) must include an ISO-8601 allowlistedAt date`);
    }
    return entry;
  });
}

export function loadAllowlist(path = ALLOWLIST_PATH, rootDir = ".") {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(`${rootDir}/${path}`, "utf8"));
  } catch (error) {
    throw new Error(`Failed to read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateAllowlistEntries(parsed.entries);
}

/**
 * Enumerate candidate test files: tracked PLUS untracked-and-not-ignored.
 *
 * FNXC:PgTestNamingContract 2026-11-23-09:30 (RUFU-869):
 * Tracked-only enumeration passed the whole fixture suite and the landed tree, then missed the card's own
 * reported reproduction: a brand-new `symptom-probe.test.ts` opening a postgres client connection was NOT
 * refused, because a file the author has not staged yet is absent from a plain `git ls-files`. The remedy
 * this card exists to deliver is "refused at the introducing commit", and the commit is the moment the file
 * is still untracked, so a tracked-only scan enforces the contract only against work already merged - too
 * late by exactly one file, which is how register record 17's file arrived.
 *
 * `--others --exclude-standard` adds working-tree files that git is not ignoring, which leaves ignored
 * build output out, is byte-identical in CI where every file is tracked, and makes the local pre-commit
 * verdict agree with the gate verdict. It is the same enumeration `check-nonlatin-tracked-text` cannot use
 * (that guard names tracked text in its own contract) but this guard's contract is the opposite: refuse the
 * new file before it is history.
 */
function listCandidateTestFiles(rootDir) {
  const result = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--", ...SCAN_ROOTS], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) throw new Error(result.stderr?.trim() || "git ls-files failed");
  return result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => isTestFileName(line));
}

/**
 * The whole decision, on injectable inputs: in-memory content drives the fixture suite, while the
 * tracked-plus-untracked scan above is the thin default. Returns violations (each either `mis-named` or
 * `stale-allowlist`) and the accepted-exemption count.
 */
export function evaluateTestFileNaming({ rootDir = ".", files, readFile, allowlist, allowlistPath = ALLOWLIST_PATH }) {
  const entries = allowlist ?? loadAllowlist(allowlistPath, rootDir);
  const scanned = files ?? listCandidateTestFiles(rootDir);
  const read = readFile ?? ((file) => readFileSync(`${rootDir}/${file}`, "utf8"));

  const misNamed = findMisScheduledTestFiles({ files: scanned, readFile: read });
  const exemptFiles = new Set(entries.map((entry) => entry.file));
  const violations = [];

  for (const { file, evidences } of misNamed) {
    if (exemptFiles.has(file)) continue;
    violations.push({ kind: "mis-named", file, evidences });
  }

  // Shrink-only ratchet: an exemption whose file stopped violating, or stopped existing, is a debt
  // that got paid and never booked. Silent acceptance would let the list grow by accumulation.
  const violating = new Set(misNamed.map((entry) => entry.file));
  for (const entry of entries) {
    if (violating.has(entry.file)) continue;
    let exists = true;
    try {
      read(entry.file);
    } catch {
      exists = false;
    }
    violations.push({ kind: "stale-allowlist", file: entry.file, reason: entry.reason, exists });
  }

  return {
    violations,
    exempted: misNamed.filter((entry) => exemptFiles.has(entry.file)).length,
    scannedCount: scanned.length,
    census: misNamed.map((entry) => entry.file).sort(),
    exemptedByFile: entries.map((entry) => [entry.file, entry.allowlistedAt]),
  };
}

export function formatViolations({ violations, exempted }) {
  if (violations.length === 0) return "";
  const lines = [
    "[check-pg-test-naming] a test file that opens a PostgreSQL connection must carry a PostgreSQL-bearing filename.",
    "",
  ];
  for (const violation of violations) {
    if (violation.kind === "mis-named") {
      for (const evidence of violation.evidences) {
        lines.push(`${violation.file}:${evidence.kind}:${evidence.line}`);
      }
      lines.push(
        `  remedy: rename the file to the .pg.test.ts suffix, or split the database-free tests out so no PostgreSQL hook survives under the plain name.`,
      );
      lines.push(
        `  the suffix is a naming contract, not a lane: the default lane must keep discovering PostgreSQL tests, so this file is never exempted by exclusion.`,
      );
    } else {
      lines.push(
        `${violation.file}:stale-allowlist:${violation.exists ? "no longer reaches PostgreSQL" : "no longer exists"} - delete this entry from ${ALLOWLIST_PATH} (the list only shrinks).`,
      );
    }
  }
  lines.push("");
  lines.push(
    `Legitimate pre-existing exemptions live in ${ALLOWLIST_PATH} with a dated reason; adding an entry there excuses nothing and will itself be reported stale once the file is fixed.`,
  );
  if (exempted > 0) lines.push(`(${exempted} grandfathered file(s) currently exempted by that list.)`);
  return lines.join("\n");
}

function summarizeJson(result) {
  return JSON.stringify(
    {
      summary: {
        scanned: result.scannedCount,
        census: result.census.length,
        violations: result.violations.length,
        misNamed: result.violations.filter((v) => v.kind === "mis-named").length,
        staleAllowlist: result.violations.filter((v) => v.kind === "stale-allowlist").length,
        exempted: result.exempted,
      },
      violations: result.violations.map((violation) =>
        violation.kind === "mis-named"
          ? {
              kind: violation.kind,
              file: violation.file,
              pgBearingName: isPgBearingName(violation.file),
              evidences: violation.evidences,
            }
          : { kind: violation.kind, file: violation.file, exists: violation.exists },
      ),
    },
    null,
    2,
  );
}

export function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? ((text) => process.stdout.write(`${text}\n`));
  const stderr = io.stderr ?? ((text) => process.stderr.write(`${text}\n`));
  const wantReport = argv.includes("--list-violations");
  const wantJson = argv.includes("--json");
  if (argv.includes("--help") || argv.includes("-h")) {
    stdout(USAGE);
    return 0;
  }

  let result;
  try {
    result = evaluateTestFileNaming({});
  } catch (error) {
    stderr(`[check-pg-test-naming] ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (wantReport || wantJson) {
    stdout(wantJson ? summarizeJson(result, result.violations) : reportText(result));
    return 0;
  }

  const message = formatViolations(result);
  if (!message) return 0;
  stderr(message);
  return 1;
}

/**
 * Full census text for --list-violations: every file that reaches PostgreSQL under a name that does
 * not declare it, each labelled by whether the allowlist is currently carrying it. This is the
 * machine-readable source Step 0's number came from and the number a later shrink is measured
 * against, so it stays useful while the list is non-empty and exits 0 by design.
 */
function reportText(result) {
  const exemptedBy = new Map(result.exemptedByFile);
  const unexempted = new Set(result.violations.filter((violation) => violation.kind === "mis-named").map((violation) => violation.file));
  const lines = [
    `PostgreSQL test-naming census: ${result.census.length} file(s) reach PostgreSQL under a name that does not say so.`,
  ];
  for (const file of result.census) {
    if (unexempted.has(file)) lines.push(`${file}\tunexempted`);
    else if (exemptedBy.has(file)) lines.push(`${file}\tgrandfathered since ${exemptedBy.get(file)}`);
    else lines.push(`${file}\texempt`);
  }
  lines.push("");
  lines.push(`Unexempted violations right now: ${unexempted.size}; grandfathered exemptions: ${result.exempted}.`);
  return lines.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main();
