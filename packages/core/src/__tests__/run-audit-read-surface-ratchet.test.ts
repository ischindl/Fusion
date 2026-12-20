import { describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { RUN_AUDIT_RUN_ID_MAX_CHARS } from "../run-audit/run-id-cap.js";

/*
FNXC:RunAuditRunIdCap 2026-11-26-20:40 (RUFU-881):
The read guarantee is one SQL projection, and its failure mode is not "the projection is wrong" — it is "someone
adds a second SELECT". Every surface that shows an operator a run id today (`GET /api/run-audit`, the
dashboard's per-task audit panel, the CLI's run-audit view) reaches the table through `queryRunAuditEvents`, so
they are covered by the projection transitively and no amount of route-level testing would keep them covered:
the regression is a new `db.select().from(runAuditEvents)` written three files away, and it reads identically
to the one beside it.

So this ratchet watches the STRUCTURE, not the behaviour:
  1. The set of files allowed to hold a Drizzle SELECT over `run_audit_events` is closed, and each site inside
     them either goes through the shared projection or provably never names the `runId` column.
  2. A raw-SQL statement over the table may read `run_id` only when the same statement bounds it with
     `RUN_AUDIT_RUN_ID_MAX_CHARS`. One file is exempt from the projection and bound by that condition instead —
     the neutraliser, whose candidate CTE must see the un-truncated value precisely so it can compute
     `left(run_id, cap)` in the same statement, and whose outer SELECT returns `count(*)`: no run_id leaves it.
     The exemption is self-binding — the file still has to name the cap constant.
  3. The projection helper itself must keep bounding with the same constant, so deleting the bound cannot make
     this test pass by removing the thing it checks.

Comments are stripped before scanning (the `legacy-tombstones` idiom): this card's own explanatory notes name
`run_id` and `left(run_id, N)` in prose, and a scan that reads them would flag documentation as a defect.
*/

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");

/** Production source roots. Mirrors the tombstone ratchet's roots so a new package is covered automatically. */
const SOURCE_ROOTS = ["packages/core/src", "packages/engine/src", "packages/dashboard/src", "packages/cli/src"];

/** Table references, in both the Drizzle and the raw-SQL spelling. */
const DRIZZLE_TABLE = "schema.project.runAuditEvents";
const RAW_TABLE = "run_audit_events";

/** Files permitted to hold a Drizzle SELECT over the table, with why. */
const DRIZZLE_READ_ALLOWLIST: Record<string, string> = {
  "packages/core/src/task-store/async/async-audit.ts":
    "the single run-audit read seam; every projection it holds is bounded by projectRunAuditEventColumns()",
};

/** Files permitted to read raw `run_id` in SQL without the read projection, each self-bound by the cap constant. */
const RAW_READ_ALLOWLIST: Record<string, string> = {
  "packages/core/src/task-store/async/async-maintenance.ts":
    "the neutraliser's candidate CTE reads run_id to compute left(run_id, cap) in the same statement and returns count(*) only",
};

function collectSourceFiles(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir)) {
    if (entry === "__tests__" || entry === "node_modules" || entry === "dist") continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectSourceFiles(full, out);
      continue;
    }
    if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(full);
  }
}

/** Strip comments so an explanatory note about the cap never reads like a call site. */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/(^|[^:])\/\/[^\n]*/g, "$1 ");
}

const files: string[] = [];
for (const root of SOURCE_ROOTS) collectSourceFiles(join(REPO_ROOT, root), files);

const repoPath = (file: string): string => relative(REPO_ROOT, file).split(/[\\/]/).join("/");

/** Drizzle SELECTs over the table, as the text of their projection: everything between `.select(` and `.from(`. */
function drizzleProjectionSites(source: string): Array<{ projection: string }> {
  const sites: Array<{ projection: string }> = [];
  let fromCursor = 0;
  for (;;) {
    const fromIndex = source.indexOf(`.from(${DRIZZLE_TABLE}`, fromCursor);
    if (fromIndex === -1) break;
    const selectIndex = source.lastIndexOf(".select(", fromIndex);
    if (selectIndex !== -1) {
      // Only attribute a `.select(` that is plausibly this statement's, not one from a distant earlier query.
      const projection = source.slice(selectIndex + ".select(".length, fromIndex);
      if (projection.length < 2_000 && !projection.includes(".from(")) {
        sites.push({ projection });
      }
    }
    fromCursor = fromIndex + 1;
  }
  return sites;
}

/** Raw-SQL statements that read FROM the table (an `INSERT`/`UPDATE SET`/`DELETE` is not a read projection). */
function rawSelectStatements(source: string): string[] {
  const statements: string[] = [];
  for (const match of source.matchAll(/\bselect\b([\s\S]{0,2000}?)\bfrom\s+(?:project\.)?run_audit_events/gi)) {
    statements.push(match[0]);
  }
  return statements;
}

describe("run-audit read surfaces project run_id bounded — no second unprojected SELECT", () => {
  it("scans a non-trivial production source set (guards against a silently empty sweep)", () => {
    expect(files.length).toBeGreaterThan(200);
  });

  it("keeps the set of files holding a Drizzle SELECT over run_audit_events closed", () => {
    const readers = files
      .filter((file) => stripComments(readFileSync(file, "utf8")).includes(`.from(${DRIZZLE_TABLE}`))
      .map(repoPath)
      .sort();

    expect(readers).toEqual(Object.keys(DRIZZLE_READ_ALLOWLIST).sort());
    // Every allowlisted file states its reason, so growth requires reading the justification.
    for (const reason of Object.values(DRIZZLE_READ_ALLOWLIST)) {
      expect(reason.length).toBeGreaterThan(20);
    }
  });

  it("bounds or omits run_id in every allowlisted Drizzle projection", () => {
    for (const rel of Object.keys(DRIZZLE_READ_ALLOWLIST)) {
      const source = stripComments(readFileSync(join(REPO_ROOT, rel), "utf8"));
      const sites = drizzleProjectionSites(source);
      expect(sites.length, `${rel} must still hold the SELECT this ratchet audits`).toBeGreaterThan(0);

      for (const { projection } of sites) {
        const namesRunId = projection.includes(`${DRIZZLE_TABLE}.runId`) || /\brun_id\b/.test(projection);
        const usesSharedProjection = projection.includes("projectRunAuditEventColumns");
        const boundsInline = projection.includes("left(") && projection.includes("RUN_AUDIT_RUN_ID_MAX_CHARS");
        expect(
          namesRunId ? usesSharedProjection || boundsInline : true,
          `${rel} projects run_id without bounding it at the cap: ${projection.slice(0, 120)}`,
        ).toBe(true);
      }
    }
  });

  it("refuses a raw-SQL read of run_id that does not bound it with the same constant", () => {
    const offenders: string[] = [];
    let exemptedRawReads = 0;

    for (const file of files) {
      const rel = repoPath(file);
      if (rel.endsWith("run-audit-read-surface-ratchet.test.ts")) continue;
      const source = stripComments(readFileSync(file, "utf8"));
      if (!source.includes(RAW_TABLE) && !source.includes(DRIZZLE_TABLE)) continue;

      for (const statement of rawSelectStatements(source)) {
        if (!/\brun_id\b/.test(statement)) continue;
        const bounded = statement.includes("left(") && source.includes("RUN_AUDIT_RUN_ID_MAX_CHARS");
        if (bounded) continue;
        if (DRIZZLE_READ_ALLOWLIST[rel] || RAW_READ_ALLOWLIST[rel]) {
          // The exemption is self-binding: an exempt file must still bound the value it reads.
          expect(
            source.includes("RUN_AUDIT_RUN_ID_MAX_CHARS"),
            `${rel} is allowlisted for raw run_id reads but no longer names the cap constant`,
          ).toBe(true);
          exemptedRawReads += 1;
          continue;
        }
        offenders.push(`${rel}: ${statement.replace(/\s+/g, " ").slice(0, 160)}`);
      }
    }

    expect(offenders).toEqual([]);
    expect(exemptedRawReads, "the neutraliser's own raw read must still be present to be exempted").toBeGreaterThan(0);
  });

  it("keeps the scheduled neutraliser arm bounded by the timestamp predicate it is the only access path for", () => {
    /*
    The recurring-cost contract, asserted as code structure. `char_length()` has no access path on this table
    (it declares only `idxRunAuditEventsRunIdTimestamp`, `idxRunAuditEventsTaskIdTimestamp` and
    `idxRunAuditEventsTimestamp`, and this card adds no index), so the `timestamp >= floor` predicate is the
    ONLY thing that keeps the maintenance scan off a sequential walk of the whole table with a TOAST fetch per
    over-long value. An edit that drops that predicate while leaving the `char_length` predicate behind keeps
    every behavioural test green — the pass still returns the right rows — and quietly ships a permanent seq
    scan onto a five-minute maintenance tick. So the bound is guarded structurally, beside the predicate that
    needs it, rather than by a note in a document nobody reads at the moment of the edit.
    */
    const maintenance = stripComments(
      readFileSync(join(REPO_ROOT, "packages/core/src/task-store/async/async-maintenance.ts"), "utf8"),
    );
    const fnIndex = maintenance.indexOf("export async function neutralizeOverlongRunAuditRunIdsAsync");
    expect(fnIndex, "the neutraliser must remain the named pass this ratchet audits").toBeGreaterThan(-1);
    const body = maintenance.slice(fnIndex, fnIndex + 6_000);

    // The candidate predicate exists …
    expect(body).toContain("char_length(run_id)");
    // … and every statement carrying it is windowed, not just one of them.
    const predicateStatements = body.split("FROM project.run_audit_events").slice(1);
    expect(predicateStatements.length).toBeGreaterThan(1);
    for (const statement of predicateStatements) {
      const head = statement.slice(0, 700);
      if (!head.includes("char_length(run_id)")) continue;
      expect(
        head.includes("timestamp >=") && head.includes("windowFloorIso"),
        `a candidate statement lost its timestamp bound: ${head.replace(/\s+/g, " ").slice(0, 140)}`,
      ).toBe(true);
    }
    // The default is the code-owned window: an omitted option must not mean "unbounded".
    expect(body).toContain("RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS");
  });

  it("keeps the neutraliser's production caller set closed to the windowed probe and the operator door", () => {
    /*
    FNXC:RunAuditRunIdOperatorDoor (RUFU-1239):
    The open-window backfill arm has exactly two production owners — the windowed self-healing probe and the
    `fn db neutralize-run-ids` operator door. A third caller appearing here means someone reached for the seam
    without an explicit, invoked surface; the set is closed by name so growth requires editing this case.
    */
    const callers = files
      .filter((file) => stripComments(readFileSync(file, "utf8")).includes(".neutralizeOverlongRunAuditRunIds("))
      .map(repoPath)
      .sort();
    expect(callers).toEqual(["packages/cli/src/commands/db.ts", "packages/engine/src/self-healing.ts"]);
  });

  it("keeps the open-window (backfill) arm reachable only from the explicit operator door", () => {
    /*
    Scoped to the call shape on purpose: a whole-tree `windowMs: null` scan false-positives on
    packages/core/src/process/event-loop-lag.ts (an unrelated return object). A file qualifies only when it
    holds BOTH the dotted seam call and the open-window literal, so registering the backfill on a cadence
    (self-healing.ts would then hold both tokens) fails this case by name.
    */
    const openWindowCallers = files
      .filter((file) => {
        const source = stripComments(readFileSync(file, "utf8"));
        return source.includes(".neutralizeOverlongRunAuditRunIds(") && source.includes("windowMs: null");
      })
      .map(repoPath)
      .sort();
    expect(openWindowCallers).toEqual(["packages/cli/src/commands/db.ts"]);
  });

  it("names the operator door in both operator-facing documents", () => {
    /*
    FNXC:RunAuditRunIdOperatorDoor (RUFU-1239): the doc-must-match-the-code half of the owner rule —
    a doc edit that drops the command name fails here. Asserts the command NAME only; that is a
    user-facing contract, not prose.
    */
    for (const rel of ["docs/run-audit.md", "docs/cli-reference.md"]) {
      const doc = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(doc.includes("fn db neutralize-run-ids"), `${rel} must name the operator door`).toBe(true);
    }
  });

  it("keeps the shared projection bounding at the exported cap", () => {
    // Positive guard: if the bound is deleted rather than moved, the tests above could pass on an empty set.
    const asyncAudit = readFileSync(
      join(REPO_ROOT, "packages/core/src/task-store/async/async-audit.ts"),
      "utf8",
    );
    const body = stripComments(asyncAudit);
    const helperIndex = body.indexOf("function projectRunAuditEventColumns");
    expect(helperIndex).toBeGreaterThan(-1);

    const helper = body.slice(helperIndex, helperIndex + 1_600);
    expect(helper).toContain("left(");
    expect(helper).toContain("RUN_AUDIT_RUN_ID_MAX_CHARS");
    expect(RUN_AUDIT_RUN_ID_MAX_CHARS).toBeGreaterThan(0);
  });
});
