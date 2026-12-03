/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-08:20 (RUFU-1222):
The store half of clause 6, provable WITHOUT a database.

The seeds themselves are PostgreSQL-only — a real unique index decides what "one active continuation" means,
so their acceptance lives in `postgres/work-item-claim-lease.pg.test.ts`. What has to stay locally runnable
is the DECISION those seeds act on: which rows a lease-aware read refuses to count, and how a live/claimed
set partitions into "someone still holds this" versus "this holder stopped defending it". That is the part a
future edit can quietly widen, and a pg-gated guard is a guard that does not run on a normal machine.

Shapes come from one shared matrix (`__test-utils__/claim-liveness-matrix.ts`) that the engine classifier
guard and the pg-lane equivalence check also consume. One rule, three consumers, one list.
*/
import { describe, expect, it } from "vitest";
import { sql, type SQL } from "drizzle-orm";
import * as schema from "../postgres/schema/index.js";
import {
  CLAIM_LIVENESS_MATRIX,
  CLAIM_MATRIX_EXPIRED_BOUND,
  CLAIM_MATRIX_FLOOR_MS,
  CLAIM_MATRIX_GRACE_MS,
  CLAIM_MATRIX_NOW_TEXT,
  CLAIM_MATRIX_UNATTRIBUTED_BOUND,
  CLAIM_MATRIX_WINDOWS,
  flattenClaimSql,
  renderClaimSql,
} from "../__test-utils__/claim-liveness-matrix.js";
import {
  isWorkItemClaimProvenNonLive,
  workItemClaimOccupancyKeepSql,
  workItemClaimProvenNonLiveSql,
  workItemClaimReadExclusionError,
} from "../task-store/work-item-claim-liveness.js";
import {
  CLAIM_READ_SEED_STRANDED_PLAN_REVIEW,
  CLAIM_READ_SEED_WORKSPACE_REVIEW,
  partitionUnclaimedContinuations,
} from "../task-store/async/async-workflow-workitems.js";

/** Renders a fragment the way this guard reads it: table qualification and quoting are not the decision. */
function bareSql(rendered: string): string {
  return flattenClaimSql(rendered)
    .replaceAll('"project".', "")
    .replaceAll('"', "")
    .replace(/workflow_work_items\./g, "");
}

const claimColumns = {
  state: schema.project.workflowWorkItems.state,
  leaseExpiresAt: schema.project.workflowWorkItems.leaseExpiresAt,
  updatedAt: schema.project.workflowWorkItems.updatedAt,
  createdAt: schema.project.workflowWorkItems.createdAt,
};

describe("the row predicate: what a lease-aware read refuses to count", () => {
  for (const shape of CLAIM_LIVENESS_MATRIX) {
    it(`${shape.name} → ${shape.expected === "live" ? "occupies" : "proven non-live"}`, () => {
      const row = {
        state: shape.state,
        leaseExpiresAt: shape.leaseExpiresAt,
        updatedAt: shape.updatedAt,
        createdAt: shape.createdAt,
        leaseOwner: shape.leaseOwner,
      };
      expect(isWorkItemClaimProvenNonLive(row, CLAIM_MATRIX_WINDOWS)).toBe(shape.expected !== "live");
    });
  }

  it("an un-armed read counts everything, so no existing read became lease-aware by accident", () => {
    const deadRows = CLAIM_LIVENESS_MATRIX.filter((shape) => shape.expected !== "live");
    expect(deadRows.length).toBeGreaterThan(0);
    for (const shape of deadRows) {
      const row = { state: shape.state, leaseExpiresAt: shape.leaseExpiresAt, updatedAt: shape.updatedAt, createdAt: shape.createdAt };
      expect(isWorkItemClaimProvenNonLive(row, undefined)).toBe(false);
    }
    // An unusable clock is not a licence to empty a WIP column: an unparseable `now` proves nothing.
    for (const now of ["", "not-a-clock", undefined]) {
      expect(isWorkItemClaimProvenNonLive(
        { state: "running", leaseExpiresAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z" },
        { now, lapseGraceMs: CLAIM_MATRIX_GRACE_MS, unattributedFloorMs: CLAIM_MATRIX_FLOOR_MS },
      )).toBe(false);
    }
  });
});

describe("the SQL consumption: one fragment, no private clause, no private number", () => {
  it("is not emitted at all for a read that was never armed", () => {
    expect(workItemClaimProvenNonLiveSql(claimColumns, undefined)).toBeUndefined();
    expect(workItemClaimOccupancyKeepSql(claimColumns, undefined)).toBeUndefined();
    expect(workItemClaimProvenNonLiveSql(claimColumns, {
      now: "not-a-clock", lapseGraceMs: CLAIM_MATRIX_GRACE_MS, unattributedFloorMs: CLAIM_MATRIX_FLOOR_MS,
    })).toBeUndefined();
  });

  it("reads exactly the four columns the decision owns, and binds only the two windows-derived bounds", () => {
    const { sql: rendered, params } = renderClaimSql(workItemClaimProvenNonLiveSql(claimColumns, CLAIM_MATRIX_WINDOWS));
    for (const column of ["state", "lease_expires_at", "updated_at", "created_at"]) {
      expect(rendered).toContain(`"${column}"`);
    }
    // No private clause: the fragment may not reach for the owner, the error, the proof, or the run.
    for (const column of ["lease_owner", "last_error", "run_id", "task_id", "node_id", "state_version", "attempt"]) {
      expect(rendered).not.toContain(`"${column}"`);
    }
    // No private number: the only bound values are the ones derived from the caller's windows.
    expect([...new Set(params)].sort()).toEqual([CLAIM_MATRIX_EXPIRED_BOUND, CLAIM_MATRIX_UNATTRIBUTED_BOUND, "running"].sort());
  });

  it("holds the two proof arms it must hold, and nothing looser", () => {
    const { sql: rendered } = renderClaimSql(workItemClaimProvenNonLiveSql(claimColumns, CLAIM_MATRIX_WINDOWS));
    const bare = bareSql(rendered);
    // Lapsed arm: a NON-EMPTY expiry, because a blank/NULL expiry is the unattributed shape, never a lapse.
    expect(bare).toContain("COALESCElease_expires_at,''<>''ANDlease_expires_at<=?");
    // Unattributed arm: only on an expiry that proves nothing AND a row clock that actually exists.
    // That IS NOT NULL is the fail-open: a row with no clock at all is never proven dead.
    expect(bare).toContain("COALESCElease_expires_at,''=''ANDCOALESCEupdated_at,created_atISNOTNULL");
    expect(bare).toContain("COALESCEupdated_at,created_at<=?");
    // Exactly two bounded comparisons exist — the grace arm and the floor arm, one each.
    expect(bare.match(/<=\?/g) ?? []).toHaveLength(2);
    // The state gate is the ACTIVE claim state and nothing else: this read may not widen the vocabulary.
    expect(bare.match(/state=\?/g) ?? []).toHaveLength(1);
  });

  it("keeps the occupancy KEEP fail-open: an unprovable row survives as occupying", () => {
    const { sql: rendered } = renderClaimSql(workItemClaimOccupancyKeepSql(claimColumns, CLAIM_MATRIX_WINDOWS));
    const bare = bareSql(rendered);
    expect(bare).toContain("COALESCENOT");
    expect(bare).toContain(",TRUE");
    // The NOT must be WRAPPED, not bare: it has to start the COALESCE and the TRUE default has to close it,
    // otherwise NULL ("unknown") would resolve the row as not-occupying — the false-"unclaimed" this forbids.
    expect(bare.startsWith("COALESCENOT")).toBe(true);
    expect(bare.endsWith(",TRUE")).toBe(true);
  });

  it("derives both bounds from the caller's windows rather than from a clock of its own", () => {
    const widened = renderClaimSql(workItemClaimProvenNonLiveSql(claimColumns, {
      now: CLAIM_MATRIX_NOW_TEXT,
      lapseGraceMs: CLAIM_MATRIX_GRACE_MS * 2,
      unattributedFloorMs: CLAIM_MATRIX_FLOOR_MS * 2,
    }));
    expect([...new Set(widened.params)].sort()).toEqual([
      new Date(Date.parse(CLAIM_MATRIX_NOW_TEXT) - CLAIM_MATRIX_GRACE_MS * 2).toISOString(),
      new Date(Date.parse(CLAIM_MATRIX_NOW_TEXT) - CLAIM_MATRIX_FLOOR_MS * 2).toISOString(),
      "running",
    ].sort());
  });

  it("composes as a WHERE clause alongside the read's own predicates", () => {
    const composed = sql`${schema.project.workflowWorkItems.kind}=${"task"} AND ${workItemClaimOccupancyKeepSql(claimColumns, CLAIM_MATRIX_WINDOWS)}`;
    const bare = bareSql(renderClaimSql(composed as SQL).sql);
    expect(bare).toContain("kind=?");
    expect(bare).toContain("COALESCENOT");
  });
});

/** A claimed continuation shaped the way both seeds project it. */
function claimed(over: Partial<{
  id: string;
  kind: string;
  state: string;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  updatedAt: string | null;
  createdAt: string | null;
}> = {}) {
  return {
    id: over.id ?? "wi-1",
    kind: over.kind ?? "task",
    state: over.state ?? "running",
    leaseOwner: over.leaseOwner === undefined ? "executor:run-1" : over.leaseOwner,
    leaseExpiresAt: over.leaseExpiresAt === undefined ? null : over.leaseExpiresAt,
    updatedAt: over.updatedAt === undefined ? CLAIM_MATRIX_NOW_TEXT : over.updatedAt,
    createdAt: over.createdAt === undefined ? CLAIM_MATRIX_NOW_TEXT : over.createdAt,
  };
}

const partition = (rows: ReturnType<typeof claimed>[], namedPredecessorId?: string) =>
  partitionUnclaimedContinuations(rows, CLAIM_MATRIX_WINDOWS, CLAIM_READ_SEED_STRANDED_PLAN_REVIEW, namedPredecessorId);

describe("the conditional seed's partition: who blocks the seed, who it disposes of", () => {
  it("a proven-dead claim stops blocking and is handed to retirement carrying its read id", () => {
    const result = partition([claimed({ leaseExpiresAt: "2026-11-27T00:00:00.000Z" })]);
    expect(result.unclaimed).toEqual([{ id: "wi-1", readId: CLAIM_READ_SEED_STRANDED_PLAN_REVIEW }]);
    expect(result.blocking).toEqual([]);
  });

  it("a live claim blocks the seed, which is the whole point of the read", () => {
    const result = partition([claimed({ leaseExpiresAt: "2026-12-01T00:00:00.000Z" })]);
    expect(result.blocking.map((row) => row.id)).toEqual(["wi-1"]);
    expect(result.unclaimed).toEqual([]);
  });

  it("the named predecessor is neither blocker nor retiree: the caller owns that row", () => {
    const result = partition([claimed({ id: "wi-old", leaseExpiresAt: "2026-11-27T00:00:00.000Z" })], "wi-old");
    expect(result.blocking).toEqual([]);
    expect(result.unclaimed).toEqual([]);
  });

  it("non-running rows block and are never retired: they are not anybody's claim", () => {
    const result = partition([
      claimed({ id: "held", state: "held", leaseExpiresAt: "2026-11-27T00:00:00.000Z" }),
      claimed({ id: "runnable", state: "runnable", leaseExpiresAt: null, updatedAt: "2026-01-01T00:00:00.000Z" }),
    ]);
    expect(result.blocking.map((row) => row.id).sort()).toEqual(["held", "runnable"]);
    expect(result.unclaimed).toEqual([]);
  });

  it("a row outside the task-continuation slot is neither blocker nor retiree", () => {
    /*
    FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315): this case asserted the opposite — that a
    foreign-kind row blocks the seed. That scope is what locked STAS-511 out of Plan Review for ~40 h on an
    unleased `runnable` `merge` row the index (`WHERE kind = 'task'`) says cannot occupy the slot, and no
    lease bound could ever free it. The new truth: a foreign row is not this seed's slot and not its row to
    retire — retiring a `merge` row stays the merge lane's job.
    */
    const result = partition([
      // The measured orphan shape: `runnable`, no lease ever written. A foreign row in `running` still defends
      // the slot, and that half is asserted in `task-continuation-slot-scope.test.ts`.
      claimed({ id: "unknown-kind", kind: "plan", state: "runnable", leaseOwner: null, leaseExpiresAt: null, updatedAt: "2026-01-01T00:00:00.000Z" }),
      claimed({ id: "merge", kind: "merge", state: "runnable", leaseOwner: null, leaseExpiresAt: null, updatedAt: "2026-01-01T00:00:00.000Z" }),
      claimed({ id: "task", leaseExpiresAt: "2026-11-27T00:00:00.000Z" }),
    ]);
    expect(result.unclaimed.map((row) => row.id)).toEqual(["task"]);
    expect(result.blocking).toEqual([]);
  });

  it("several dead claims are excluded at once while live ones keep blocking", () => {
    const result = partition([
      claimed({ id: "dead-a", leaseExpiresAt: "2026-11-27T00:00:00.000Z" }),
      claimed({ id: "live", leaseExpiresAt: "2026-12-01T00:00:00.000Z" }),
      claimed({ id: "dead-b", leaseExpiresAt: null, updatedAt: "2026-11-01T00:00:00.000Z" }),
    ]);
    expect(result.unclaimed.map((row) => row.id).sort()).toEqual(["dead-a", "dead-b"]);
    expect(result.blocking.map((row) => row.id)).toEqual(["live"]);
  });

  it("partitions nothing when the read was never armed, whatever the leases say", () => {
    const result = partitionUnclaimedContinuations(
      [claimed({ id: "dead", leaseExpiresAt: "2026-11-27T00:00:00.000Z" })],
      undefined,
      CLAIM_READ_SEED_STRANDED_PLAN_REVIEW,
    );
    expect(result.unclaimed).toEqual([]);
    expect(result.blocking.map((row) => row.id)).toEqual(["dead"]);
  });

  it("stamps a token that names the read, not a verdict", () => {
    const token = workItemClaimReadExclusionError(CLAIM_READ_SEED_WORKSPACE_REVIEW);
    expect(token).toBe("claim-read-unclaimed:seed-workspace-review-continuation");
    // `failed` is the only status this may ever imply, so the token must not read as a delivery outcome.
    expect(token).not.toContain("succeeded");
    expect(token).not.toContain("claim-reconciled");
  });
});
