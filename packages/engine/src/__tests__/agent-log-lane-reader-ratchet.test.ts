/**
 * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
 * Ratchet: every product read of a CARD's agent log must say which row set it is asking about.
 *
 * Why a structural gate and not only behavior tests: the defect this card removes was invisible per site.
 * Each consumer looked correct in isolation — a `limit: 80` window plus an `entry.agent === "merger"`
 * filter reads as a role-scoped scan — while the log it scanned was also the file a heartbeat bound to that
 * card appends into. Lint, typecheck, and build stay green when a lane attribution is missing; the damage
 * only shows up later as a card that never reads as stalled, or a silence clock that never expires. That is
 * the same shape as this repo's other call-site allow-lists (`engine-no-blocking-shellout`, the
 * durable-write inventories): a scan that names its legal exceptions, so a NEW read has to declare itself
 * here or carry `excludeLane` at its call site.
 *
 * The scan strips comments before matching, so a comment that mentions `excludeLane` can never satisfy the
 * guard — prose is not a call-site argument.
 *
 * An exception is not a free pass. Each listed file declares HOW MANY of its call sites are exempt, and a
 * new card-log read in a listed file therefore fails the count instead of inheriting the exemption.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
// packages/engine/src/__tests__ -> repository root.
const REPO_ROOT = join(THIS_DIR, "..", "..", "..", "..");

/** Package sources scanned for card-log reads. Tests are excluded: they are the fixtures, not the product. */
const SCAN_ROOTS = [
  join("packages", "engine", "src"),
  join("packages", "dashboard", "src"),
];

const READ_CALL = /\.(getAgentLogs|getAgentLogCount|getAgentLogsByTimeRange)\s*\(/g;

/** How many characters after the opening paren the scanner reads while looking for the option object. */
const CALL_WINDOW = 260;

/**
 * Reads allowed to see every lane, each with a reason and the exact number of its call sites that carry no
 * lane option. Legal because these surfaces exist to SHOW the log rather than to answer a question about
 * the card's liveness — and each still owes lane handling of its own (labels, a caller-chosen
 * `exclude_lane`, or a per-lane count).
 */
const ALLOW_ALL_LANES_FILES: Array<{ file: string; exemptCallSites: number; reason: string }> = [
  {
    // The run-excerpt and run-timeline surfaces. The timeline keeps every lane visible on purpose — an
    // operator opening it to diagnose contamination has to SEE the poll rows — and `counts.logEntriesByLane`
    // splits them instead of hiding them, so `logEntries: 412` no longer says nothing.
    file: "packages/dashboard/src/routes/register-agent-runtime-routes.ts",
    exemptCallSites: 2,
    reason: "run timeline shows every lane and counts them per lane",
  },
  {
    // Evaluator evidence keeps EVERY row and LABELS each one's lane (`text [lane:heartbeat]`), because an
    // evaluator scoring an agent's work has to see the contamination rather than be shown a log that has
    // quietly agreed with it. Filtering here would hide the exact behavior a rubric may need to score.
    file: "packages/engine/src/eval/evaluator-evidence.ts",
    exemptCallSites: 1,
    reason: "evidence keeps every row and labels its lane",
  },
];

type CallSite = { file: string; line: number; call: string; hasLaneOption: boolean };

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const dirent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, dirent.name);
    if (dirent.isDirectory()) {
      if (dirent.name === "__tests__" || dirent.name === "node_modules" || dirent.name === "dist") continue;
      listSourceFiles(full, out);
      continue;
    }
    if (dirent.name.endsWith(".ts") && !dirent.name.endsWith(".test.ts")) out.push(full);
  }
  return out;
}

/** Remove comments, preserving line count, so a comment can never satisfy a call-site guard. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, " "))
    .replace(/\/\/[^\n]*/g, "");
}

function scanCallSites(): CallSite[] {
  const sites: CallSite[] = [];
  for (const root of SCAN_ROOTS) {
    const absRoot = join(REPO_ROOT, root);
    if (!statSync(absRoot, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const file of listSourceFiles(absRoot)) {
      const rel = relative(REPO_ROOT, file).split(/[\\/]/).join("/");
      const code = stripComments(readFileSync(file, "utf8"));
      for (const match of code.matchAll(READ_CALL)) {
        const start = match.index ?? 0;
        const window = code.slice(start, start + CALL_WINDOW);
        sites.push({
          file: rel,
          line: code.slice(0, start).split("\n").length,
          call: window.split("\n")[0]!.trim().slice(0, 120),
          hasLaneOption: window.includes("excludeLane") || window.includes("exclude_lane"),
        });
      }
    }
  }
  return sites;
}

describe("card agent-log reads name their row set (RUFU-215 ratchet)", () => {
  it("scans real product sources and finds both kinds of call site, so a green run is not an empty scan", () => {
    const sites = scanCallSites();
    // The scan found product reads, and it found the lane-excluding ones — the population this gate exists
    // to keep complete. An empty scan would otherwise pass every assertion below forever.
    expect(sites.length).toBeGreaterThanOrEqual(10);
    expect(sites.filter((site) => site.hasLaneOption).length).toBeGreaterThanOrEqual(8);
  });

  it("every card-log read either names its row set or sits in a file listed with a reason", () => {
    const listed = new Map(ALLOW_ALL_LANES_FILES.map((entry) => [entry.file, entry]));
    const violations = scanCallSites().filter((site) => {
      if (site.hasLaneOption) return false;
      const entry = listed.get(site.file);
      return entry === undefined;
    });

    // A violation means a consumer is answering a question about the CARD while reading a file a heartbeat
    // bound to that card also writes. Fix it by naming the row set on the read (`excludeLane: "heartbeat"`),
    // and compose `agentLogRowCredits*` over the rows when the read is a role-scoped marker scan. Adding an
    // entry to the allow-list is allowed only with a stated reason and an honest exempt count.
    expect(violations).toEqual([]);
  });

  it("keeps each listed file's exemption count exact: a new read there must declare itself", () => {
    const sites = scanCallSites();
    const drift = ALLOW_ALL_LANES_FILES.flatMap((entry) => {
      const unlisted = sites.filter((site) => site.file === entry.file && !site.hasLaneOption);
      return unlisted.length === entry.exemptCallSites
        ? []
        : [`${entry.file}: declared ${entry.exemptCallSites} exempt reads, found ${unlisted.length}`];
    });

    // An exemption nobody can shrink is how an allow-list becomes the default.
    expect(drift).toEqual([]);
  });

  it("keeps the allow-list honest: every listed file still performs such a read", () => {
    const readingFiles = new Set(scanCallSites().map((site) => site.file));
    const stale = ALLOW_ALL_LANES_FILES
      .map((entry) => entry.file)
      .filter((file) => !readingFiles.has(file));

    expect(stale).toEqual([]);
  });
});
