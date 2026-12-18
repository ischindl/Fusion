/**
 * FNXC:RunAuditRequiredColumns 2026-12-18-13:04 (RUFU-765):
 * Insert-site ratchet for `project.run_audit_events`.
 *
 * The invariant: every statement that can put a row into the run-audit table is one of the
 * allow-listed normalizing call sites. There are exactly THREE such statements on this tree:
 *
 *   1. `recordRunAuditEventWithinTransaction()` - the transaction-paired funnel (data-layer.ts)
 *   2. `insertRunAuditEventsBatched()` - the buffered/sink/replay batch statement (data-layer.ts)
 *   3. the merge-queue stale-row cleanup bulk insert (async-merge-coordination.ts), the one raw
 *      site that pins all five required columns as literals and is guarded by an FNXC note
 *
 * Statements 1 and 2 run every row through `normalizeRunAuditRequiredColumns` (RUFU-765) composed
 * with `applyRunAuditRunIdCap` (RUFU-881). A FOURTH insert that appears outside this allow-list is a
 * new unguarded path to the 23502 NOT NULL rejection this card exists to make unreachable, and this
 * scan fails on it.
 *
 * This is a code-construct guard (the repo's emit-surface inventory idiom): it asserts WHERE the
 * inserts live and that the normalizing functions are applied there. It never asserts a comment, an
 * FNXC stamp, or prose.
 */
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** `.insert(schema.project.runAuditEvents)` / `.insert(project.runAuditEvents)` shapes. */
const INSERT_STATEMENT = /\.insert\(\s*(?:[A-Za-z_$][\w$]*\.)*runAuditEvents\s*\)/g;

// The test file lives at packages/core/src/__tests__/: three levels up is `packages/`.
const PACKAGES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const SCAN_ROOTS = ["core/src", "engine/src", "cli/src"].map((p) => join(PACKAGES_DIR, p));

function collectTypeScriptFiles(root: string): string[] {
  const out: string[] = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
    }
  }
  return out;
}

/** File (relative to packages/) -> number of run-audit insert statements it contains. */
function scanInsertSites(): Map<string, number> {
  const sites = new Map<string, number>();
  for (const root of SCAN_ROOTS) {
    for (const file of collectTypeScriptFiles(root)) {
      const source = readFileSync(file, "utf8");
      const matches = source.match(INSERT_STATEMENT);
      if (matches && matches.length > 0) {
        sites.set(relative(PACKAGES_DIR, file), matches.length);
      }
    }
  }
  return sites;
}

describe("run-audit insert-site ratchet (RUFU-765)", () => {
  it("every run_audit_events insert is an allow-listed normalizing call site", () => {
    const sites = scanInsertSites();
    const expected: Record<string, number> = {
      // The transaction-paired funnel and the batched statement, both normalizing.
      "core/src/postgres/data-layer.ts": 2,
      // The raw merge-queue bulk insert: five required columns pinned as literals, FNXC-guarded.
      "core/src/task-store/async/async-merge-coordination.ts": 1,
    };
    expect(Object.fromEntries(sites)).toEqual(expected);
  });

  it("both data-layer inserts apply the RUFU-765 normalizer", () => {
    const dataLayer = readFileSync(join(PACKAGES_DIR, "core/src/postgres/data-layer.ts"), "utf8");
    // Both call sites shape through `applyRunAuditRunIdCap` into `capped`, then normalize.
    const normalizerApplications = dataLayer.match(/normalizeRunAuditRequiredColumns\(capped\)/g) ?? [];
    expect(normalizerApplications).toHaveLength(2);
    // The normalizer itself must stay total (no throw path inside a shared transaction) - pinned by
    // its only operations being string checks; a structural floor, not a comment assertion.
    expect(dataLayer).toContain("function normalizeRunAuditRequiredColumns");
  });

  it("the normalizer reuses the exported unattributed sentinels and never redefines them", () => {
    const dataLayer = readFileSync(join(PACKAGES_DIR, "core/src/postgres/data-layer.ts"), "utf8");
    expect(dataLayer).toContain("RUN_AUDIT_UNATTRIBUTED_AGENT_ID");
    expect(dataLayer).toContain("RUN_AUDIT_UNATTRIBUTED_RUN_ID");
    expect(dataLayer).toContain("RUN_AUDIT_UNSPECIFIED_DOMAIN");
    // A third convention is forbidden: the literals must not be redefined in this file.
    expect(dataLayer).not.toMatch(/=\s*"unattributed"/);
    expect(dataLayer).not.toMatch(/=\s*"domain-unspecified"/);
  });
});