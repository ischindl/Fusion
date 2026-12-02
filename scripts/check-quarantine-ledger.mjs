#!/usr/bin/env node
/*
FNXC:TestQuarantine 2026-07-12-00:00:
The flaky-test deletion ratchet had no visibility tool for entries approaching the `quarantinedAt + 14d` deletion deadline.
This report surfaces near-deadline quarantines so maintainers can make deliberate rescue-or-expire decisions while preserving the policy's report-only default; `--strict` is the opt-in enforcement path.

FNXC:QuarantineLockstep 2026-08-17-11:10:
A ledger row and its Vitest exclusion are one quarantine decision. Scan only comment-free `exclude:` array literals so stale FNXC prose and dashboard include shards cannot turn a disposition check into a false failure; strict mode rejects either half pointing at a missing test file.
*/

import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_QUARANTINE_PATH, DELETION_CLOCK_DAYS } from "./test-velocity-baseline.mjs";

/*
FNXC:TestQuarantine 2026-09-08-11:02 (RUFU-197):
The string-aware Vitest-config scanners moved to `scripts/lib/vitest-config-parse.mjs` so the merge-gate
policy guard reads exclusions through the SAME scanner this lockstep guard already trusts. Behavior here is
unchanged; `extractConcreteExcludes` is now imported rather than defined locally.
*/
import { extractConcreteExcludes, stripComments, extractBalancedArray, extractConcreteTestFiles } from "./lib/vitest-config-parse.mjs";
import { findScratchWorktreeCitations } from "./lib/collection-defect-evidence.mjs";

/*
FNXC:PgTestNamingContract 2026-11-23-07:05 (RUFU-869):
The ledger reads PostgreSQL evidence through the SAME scanner the blocking naming gate uses, so the two
can never disagree about whether a file is a database suite. That sharing is the whole point of Step 1's
seam: a quarantine decision and a merge-gate decision about one file drawing different conclusions is
how record 17 happened. Detection lives in scripts/lib/pg-test-evidence.mjs and nowhere else.
*/
import { hasPgEvidence, isPgBearingName } from "./lib/pg-test-evidence.mjs";

/*
FNXC:QuarantineLockstep 2026-09-30-10:20:
FN-9425 quarantines a CLI test through a static `quarantinedCliTests: string[]` list in
`packages/cli/vitest.config.ts` instead of a `test.exclude` array, so the ledger guard must read that
literal list too or the entry reports `missing-exclude` while it is genuinely excluded. This is the
upstream intent (their `extractStaticQuarantinedCliTests`) rebuilt on our shared scanner
(`scripts/lib/vitest-config-parse.mjs`), which our line adopted in place of the local parser.
*/
function extractStaticQuarantinedCliTests(source) {
  const commentFree = stripComments(source);
  const declaration = /\bconst\s+quarantinedCliTests\s*:\s*string\[\]\s*=\s*/.exec(commentFree);
  if (declaration == null) return [];
  let index = declaration.index + declaration[0].length;
  while (/\s/.test(commentFree[index] ?? "")) index += 1;
  if (commentFree[index] !== "[") return [];
  const array = extractBalancedArray(commentFree, index);
  return array == null ? [] : extractConcreteTestFiles(array);
}

const MS_PER_DAY = 86_400_000;
const DEFAULT_WARN_WITHIN_DAYS = 5;
const REASON_MAX_LENGTH = 140;

const currentFilePath = fileURLToPath(import.meta.url);
const repoRoot = path.resolve(path.dirname(currentFilePath), "..");

function toDate(value) {
  if (!value) return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function ageDays(quarantinedAt, now) {
  const quarantinedAtDate = toDate(quarantinedAt);
  if (!quarantinedAtDate) return null;
  return Math.floor((now.getTime() - quarantinedAtDate.getTime()) / MS_PER_DAY);
}

function formatIsoDate(date) {
  return date.toISOString().slice(0, 10);
}

function normalizeWarnWithinDays(value) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`--warn-within must be a non-negative integer, got ${value}`);
  }
  return parsed;
}

function truncateReason(reason) {
  const normalized = String(reason ?? "").replace(/\s+/g, " ").trim();
  if (normalized.length <= REASON_MAX_LENGTH) return normalized;
  return `${normalized.slice(0, REASON_MAX_LENGTH - 1)}…`;
}

function summarizeRows(rows) {
  return rows.reduce(
    (summary, row) => {
      summary[row.status] += 1;
      summary.total += 1;
      return summary;
    },
    { total: 0, expired: 0, near: 0, healthy: 0, unknown: 0 },
  );
}

function discoverPackageConfigs(rootDir) {
  const packagesRoot = path.join(rootDir, "packages");
  if (!existsSync(packagesRoot)) return [];
  return readdirSync(packagesRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join("packages", entry.name, "vitest.config.ts"))
    .filter((config) => existsSync(path.join(rootDir, config)));
}

function normalizeConfigPath(rootDir, config) {
  return path.isAbsolute(config) ? config : path.join(rootDir, config);
}

function normalizeRepoPath(value) {
  return String(value).replaceAll("\\", "/");
}

/**
 * Checks the two directions of the quarantine decision without evaluating Vitest configuration.
 * `packageConfigs` accepts root-relative or absolute config paths to keep fixture tests narrow.
 */
/**
 * A quarantine is a statement that a test is unreliable. A file that opens a PostgreSQL connection
 * under a name that does not say so is not unreliable; it is scheduled into a lane that cannot give it
 * a database. Register record 17 is the measured instance: a PostgreSQL `beforeAll` connection failure
 * was booked as a flaky assertion, the file was excluded, and the 14-day deletion ratchet began
 * counting down on tests that had never failed an assertion. This reports that shape as its own kind so
 * the ledger stops silently converting a lane misrouting into a deletion.
 *
 * The remedy is always the filename, never the exclusion: adding the suffix moves the file into a lane
 * that reads the database URL and the ledger row becomes unnecessary. Reported once per file whether it
 * is named by the ledger, by a concrete Vitest exclude, or by both.
 */
export function findMisScheduledQuarantines({ rootDir, files }) {
  const violations = [];
  for (const file of new Set(files.map(normalizeRepoPath))) {
    if (isPgBearingName(file)) continue;
    const filePath = path.join(rootDir, file);
    if (!existsSync(filePath)) continue; // missing-file and dangling-exclude already own that fact.
    if (!hasPgEvidence(readFileSync(filePath, "utf8"))) continue;
    violations.push({
      kind: "mis-scheduled-pg",
      file,
      detail:
        "quarantined test reaches PostgreSQL under a name that does not declare it, so the deletion ratchet is counting down on a lane misrouting rather than a flaky assertion; repair the name with the .pg.test.ts suffix, which is the statement that this file expects a database URL, and drop the quarantine rather than deleting coverage that never failed an assertion",
    });
  }
  return violations;
}

export function findLockstepViolations({ rootDir, ledger, packageConfigs = discoverPackageConfigs(rootDir) }) {
  const configExcludes = new Map();
  for (const config of packageConfigs) {
    const configPath = normalizeConfigPath(rootDir, config);
    if (!existsSync(configPath)) continue;
    const relativeConfig = normalizeRepoPath(path.relative(rootDir, configPath));
    const configSource = readFileSync(configPath, "utf8");
    configExcludes.set(relativeConfig, [
      ...extractConcreteExcludes(configSource),
      ...extractStaticQuarantinedCliTests(configSource),
    ]);
  }

  const violations = [];
  for (const entry of Array.isArray(ledger?.entries) ? ledger.entries : []) {
    const file = normalizeRepoPath(entry?.file ?? "");
    /*
    FNXC:VitestCollectionScope 2026-11-21-05:10 (RUFU-618):
    Quarantine evidence produced by a run that collected scratch-worktree copies (paths under
    `.fusion/worktrees/`, `.fusion/recovery/`, `.worktrees/`, `.tmp-fn-*`, `.tmp-kb-*`) proves a
    COLLECTION DEFECT, never flakiness — the measured 2026-10-10 run reported 23 failures that were
    all other cards' copies while the real file passed on `main`. A `reason` quoting such output
    cannot justify evicting a green test under the on-sight quarantine / deletion ratchet, so the
    row is rejected here and the collection wiring (check-vitest-collection-hygiene.mjs) is the
    actual remedy.
    */
    const citations = findScratchWorktreeCitations(entry?.reason ?? "");
    if (citations.length > 0) {
      violations.push({
        kind: "collection-defect-evidence",
        file,
        detail: `quarantine reason quotes scratch-worktree run output (${citations.slice(0, 3).join(", ")}${citations.length > 3 ? ", …" : ""}) — fix the collection wiring instead; this run proves a collection defect, not a flake (RUFU-618)`,
      });
    }
    const filePath = path.join(rootDir, file);
    if (!existsSync(filePath)) {
      violations.push({ kind: "missing-file", file, detail: "ledger entry names no file on disk" });
      continue;
    }

    const packageMatch = /^packages\/([^/]+)\/(.+)$/.exec(file);
    const config = packageMatch ? path.join("packages", packageMatch[1], "vitest.config.ts") : null;
    if (config == null || !configExcludes.has(config)) {
      violations.push({ kind: "unmapped-entry", file, config: config ?? undefined, detail: "ledger file has no package Vitest config" });
      continue;
    }

    const packageRelativeFile = packageMatch[2];
    if (!configExcludes.get(config).includes(packageRelativeFile)) {
      violations.push({ kind: "missing-exclude", file, config, detail: "ledger file is absent from the package exclude array" });
    }
  }

  /*
  FNXC:QuarantineLockstep 2026-09-22-02:16:
  A literal per-file Vitest exclusion is coverage eviction even when the ledger is empty.
  Require the reverse ledger mapping for existing files, while keeping missing paths as the distinct dangling-exclude repair.
  */
  const ledgerFiles = new Set((Array.isArray(ledger?.entries) ? ledger.entries : []).map((entry) => normalizeRepoPath(entry?.file ?? "")));
  for (const [config, excludes] of configExcludes) {
    const packageRoot = path.posix.dirname(config);
    for (const excludedFile of new Set(excludes)) {
      const file = path.posix.join(packageRoot, excludedFile);
      if (!existsSync(path.join(rootDir, file))) {
        violations.push({ kind: "dangling-exclude", file, config, detail: "exclude array names no file on disk" });
      } else if (!ledgerFiles.has(file)) {
        violations.push({ kind: "orphan-exclude", file, config, detail: "existing concrete exclude has no quarantine ledger entry" });
      }
    }
  }
  /*
  FNXC:PgTestNamingContract 2026-11-23-07:05 (RUFU-869):
  Checked over the union of both quarantine surfaces, because either half alone mis-states the harm: a
  ledger row with no exclude still starts the deletion clock, and an exclude with no ledger row still
  evicts the coverage. A file named by both is reported once.
  */
  violations.push(
    ...findMisScheduledQuarantines({
      rootDir,
      files: [
        ...(Array.isArray(ledger?.entries) ? ledger.entries.map((entry) => normalizeRepoPath(entry?.file ?? "")) : []),
        ...[...configExcludes].flatMap(([config, excludes]) => excludes.map((excluded) => path.posix.join(path.posix.dirname(config), excluded))),
      ],
    }),
  );
  return violations;
}

export function readLedger(ledgerPath) {
  if (!existsSync(ledgerPath)) return { entries: [] };
  const json = JSON.parse(readFileSync(ledgerPath, "utf8"));
  if (json?.entries != null && !Array.isArray(json.entries)) {
    throw new Error(`quarantine ledger ${ledgerPath} must have an "entries" array`);
  }
  return json ?? { entries: [] };
}

export function computeDeadlines(json, { now = new Date(), warnWithinDays = DEFAULT_WARN_WITHIN_DAYS } = {}) {
  const entries = Array.isArray(json?.entries) ? json.entries : [];
  const rows = entries.map((entry, index) => {
    const quarantinedAtDate = toDate(entry?.quarantinedAt);
    const age = ageDays(entry?.quarantinedAt, now);
    const daysRemaining = age == null ? null : DELETION_CLOCK_DAYS - age;
    const deadlineDate = quarantinedAtDate == null ? null : new Date(quarantinedAtDate.getTime() + DELETION_CLOCK_DAYS * MS_PER_DAY);
    let status = "unknown";
    if (daysRemaining != null) status = daysRemaining <= 0 ? "expired" : daysRemaining <= warnWithinDays ? "near" : "healthy";
    return { index, file: entry?.file ?? "unknown", reason: entry?.reason ?? "", quarantinedAt: entry?.quarantinedAt ?? null, ageDays: age, daysRemaining, deadline: deadlineDate == null ? null : formatIsoDate(deadlineDate), status };
  });
  return rows.sort((a, b) => {
    if (a.deadline == null && b.deadline == null) return a.index - b.index;
    if (a.deadline == null) return 1;
    if (b.deadline == null) return -1;
    return a.deadline.localeCompare(b.deadline) || a.file.localeCompare(b.file) || a.index - b.index;
  });
}

export function renderReport(rows, { warnWithinDays = DEFAULT_WARN_WITHIN_DAYS, violations = [] } = {}) {
  const summary = summarizeRows(rows);
  const lines = [
    "Quarantine ledger deadline report",
    `Deletion clock: quarantinedAt + ${DELETION_CLOCK_DAYS} days; near-deadline window: ${warnWithinDays} days`,
    `Summary: total=${summary.total} expired=${summary.expired} near=${summary.near} healthy=${summary.healthy} unknown=${summary.unknown} lockstep=${violations.length}`,
  ];
  if (rows.length === 0) lines.push("Ledger is empty; nothing quarantined.");
  else {
    lines.push("Entries (soonest deadline first):");
    for (const row of rows) {
      const timing = row.status === "expired" ? `EXPIRED (${Math.abs(row.daysRemaining)} day${Math.abs(row.daysRemaining) === 1 ? "" : "s"} overdue)` : row.daysRemaining == null ? "deadline unknown" : `${row.daysRemaining} day${row.daysRemaining === 1 ? "" : "s"} remaining`;
      lines.push(`- [${row.status}] ${row.file} — ${timing}; deadline=${row.deadline ?? "unknown"}; reason=${truncateReason(row.reason) || "no reason recorded"}`);
    }
  }
  if (violations.length > 0) {
    lines.push("Lockstep violations:");
    for (const violation of violations) lines.push(`- [${violation.kind}] ${violation.file}${violation.config ? ` (${violation.config})` : ""}: ${violation.detail}`);
  }
  return `${lines.join("\n")}\n`;
}

function parseArgs(argv) {
  const args = { warnWithinDays: DEFAULT_WARN_WITHIN_DAYS, json: false, strict: false, help: false };
  for (const arg of argv) {
    if (arg === "--json") args.json = true;
    else if (arg === "--strict") args.strict = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg.startsWith("--warn-within=")) args.warnWithinDays = normalizeWarnWithinDays(arg.slice("--warn-within=".length));
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

export function main(argv = process.argv.slice(2), { rootDir = repoRoot, stdout = process.stdout, stderr = process.stderr, now = new Date(), ledgerPath = path.join(rootDir, DEFAULT_QUARANTINE_PATH) } = {}) {
  let args;
  try { args = parseArgs(argv); } catch (error) { stderr.write(`${error.message}\n`); return 1; }
  if (args.help) { stdout.write("Usage: node scripts/check-quarantine-ledger.mjs [--warn-within=<days>] [--json] [--strict]\n"); return 0; }
  let ledger;
  try { ledger = readLedger(ledgerPath); } catch (error) { stderr.write(`Failed to read quarantine ledger: ${error.message}\n`); return 1; }
  const rows = computeDeadlines(ledger, { now, warnWithinDays: args.warnWithinDays });
  const violations = findLockstepViolations({ rootDir, ledger });
  const summary = { ...summarizeRows(rows), lockstep: violations.length };
  if (args.json) stdout.write(`${JSON.stringify({ summary, rows, lockstep: violations }, null, 2)}\n`);
  else stdout.write(renderReport(rows, { warnWithinDays: args.warnWithinDays, violations }));
  return args.strict && (summary.expired > 0 || summary.near > 0 || violations.length > 0) ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = main();
