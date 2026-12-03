/*
FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315):
"What already occupies this task's continuation?" was answered from `ACTIVE_WORKFLOW_WORK_ITEM_STATES`
alone — a STATE scope — while the durable constraint that makes the answer matter is a KIND-and-state scope:

  CREATE UNIQUE INDEX idx_workflow_work_items_one_active_task_continuation
    ON workflow_work_items(project_id, task_id)
    WHERE kind = 'task' AND state IN ('runnable','running','held','retrying');

Every conditional seed exists to avoid colliding with that index, so the index is the literal the matcher
must consume (RUFU-466's rule, applied to a predicate instead of a string). It consumed a wider scope, and
the miss was permanent rather than transient: `isWorkItemClaimProvenNonLive` can only ever judge `running`
rows, so an unleased `runnable` row of another kind occupies the slot forever.

Measured 2026-12-03T04:00Z on STAS-511 (project stash): one row — `kind='merge'`, `state='runnable'`,
`run_id = completion-handoff:STAS-511:f7f89802-…`, `lease_owner`/`lease_expires_at`/`retry_after` NULL and
`created_at = updated_at = 2026-12-01T11:16:57Z` — held the card ~40 h. Seven successful planning runs
installed no successor, Plan Review could never be armed, and every release surface refused
`plan-review-pending` (59 stalled passes). A human `Retry` was the only door and it destroys the plan.

Surface enumeration for this invariant (all four consumers must answer from the ONE predicate):
1. the predicate itself, asserted for every kind × every state (`WORKFLOW_WORK_ITEM_KINDS` ×
   `WORKFLOW_WORK_ITEM_STATES`);
2. its parity with the migration's index predicate text, so the row predicate and the durable constraint
   cannot drift;
3. `partitionUnclaimedContinuations` — the store's in-transaction idle check behind BOTH seeds — asserted
   for all four foreign kinds and for live/dead/armed task rows;
4. the engine's advisory pre-check and `evaluateStrandedHoldContinuation`, and hold-release's GRANTING read
   — covered in `packages/engine/src/__tests__/plan-review-continuation-slot-scope.test.ts`, because a
   second opinion about the same row is the defect being removed.
*/
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  WORKFLOW_WORK_ITEM_KINDS,
  WORKFLOW_WORK_ITEM_STATES,
} from "../types.js";
import {
  occupiesTaskContinuationSlot,
  WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX,
} from "../task-store/work-item-claim-liveness.js";
import {
  CLAIM_READ_SEED_STRANDED_PLAN_REVIEW,
  partitionUnclaimedContinuations,
} from "../task-store/async/async-workflow-workitems.js";
import { CLAIM_MATRIX_NOW_TEXT, CLAIM_MATRIX_WINDOWS } from "../__test-utils__/claim-liveness-matrix.js";

/** Every kind except the one the index constrains. */
const FOREIGN_KINDS = WORKFLOW_WORK_ITEM_KINDS.filter((kind) => kind !== "task");

function row(over: Partial<{ id: string; kind: string; state: string; leaseOwner: string | null; leaseExpiresAt: string | null; updatedAt: string | null; createdAt: string | null }> = {}) {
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

const partition = (rows: ReturnType<typeof row>[]) =>
  partitionUnclaimedContinuations(rows, CLAIM_MATRIX_WINDOWS, CLAIM_READ_SEED_STRANDED_PLAN_REVIEW);

describe("the task-continuation slot is the index's own (kind = 'task' AND active state)", () => {
  it("counts an active TASK row of every active state, including an unleased armed row", () => {
    // The armed front must stay counted: a `runnable`/`held` task row carries no lease by design, and
    // un-counting it is the failure mode `work-item-claim-liveness.ts` explicitly refuses.
    for (const state of ACTIVE_WORKFLOW_WORK_ITEM_STATES) {
      expect(occupiesTaskContinuationSlot({ kind: "task", state })).toBe(true);
    }
  });

  it("counts no terminal task row", () => {
    for (const state of WORKFLOW_WORK_ITEM_STATES) {
      if ((ACTIVE_WORKFLOW_WORK_ITEM_STATES as readonly string[]).includes(state)) continue;
      expect(occupiesTaskContinuationSlot({ kind: "task", state })).toBe(false);
    }
  });

  it("counts NO row of another kind in ANY state — a state a merge row sits in is not this slot", () => {
    for (const kind of FOREIGN_KINDS) {
      for (const state of WORKFLOW_WORK_ITEM_STATES) {
        expect(occupiesTaskContinuationSlot({ kind, state })).toBe(false);
      }
    }
  });

  it("counts an unknown kind value no — nothing outside kind = 'task' can collide with the index", () => {
    expect(occupiesTaskContinuationSlot({ kind: "plan", state: "runnable" })).toBe(false);
    expect(occupiesTaskContinuationSlot({ kind: "", state: "running" })).toBe(false);
  });

  it("stays in lockstep with the migration's index predicate text", () => {
    // A code-construct guard: the states and kind the row predicate uses must be the states and kind the
    // durable constraint enforces. Two hand-written copies is how this drifted.
    const sql = readFileSync(
      new URL("../postgres/migrations/0031_workflow_task_continuations.sql", import.meta.url),
      "utf8",
    );
    const predicate = sql.match(
      /idx_workflow_work_items_one_active_task_continuation[\s\S]*?WHERE\s+kind = 'task'\s+AND state IN \(([^)]*)\)/,
    );
    expect(predicate).not.toBeNull();
    const indexed = (predicate![1].match(/'([^']+)'/g) ?? []).map((quoted) => quoted.replace(/'/g, ""));
    expect([...indexed].sort()).toEqual([...ACTIVE_WORKFLOW_WORK_ITEM_STATES].sort());
  });
});

describe("the store's in-transaction idle check asks the slot question", () => {
  it("a foreign-kind row in its most-likely-orphan shape neither blocks the seed nor gets retired", () => {
    // The STAS-511 shape: `runnable`, no lease, no retry_after, an unchanged row clock. It is not this
    // seed's slot, and it is not this seed's row to retire — retiring a `merge` row stays the merge lane's.
    for (const kind of FOREIGN_KINDS) {
      const result = partition([row({ id: `orphan-${kind}`, kind, state: "runnable", leaseOwner: null, leaseExpiresAt: null, updatedAt: "2026-01-01T00:00:00.000Z" })]);
      expect(result.blocking).toEqual([]);
      expect(result.unclaimed).toEqual([]);
    }
  });

  it("a foreign row that asserts a claim (running) still blocks — dispossessing a live merge is not this seed's job", () => {
    // RUFU-772 clause 6's contract, restated at the slot: `running` is the state that asserts liveness, and a
    // seed that stepped over it would dispossession the merge lane mid-flight.
    for (const kind of FOREIGN_KINDS) {
      const result = partition([row({ id: `live-${kind}`, kind, state: "running", leaseExpiresAt: "2026-12-01T00:00:00.000Z" })]);
      expect(result.blocking.map((r) => r.id)).toEqual([`live-${kind}`]);
      expect(result.unclaimed).toEqual([]);
    }
  });

  it("a foreign row whose running claim is proven dead is retired, not left to block forever", () => {
    const result = partition([row({ id: "dead-merge", kind: "merge", state: "running", leaseExpiresAt: "2026-11-27T00:00:00.000Z" })]);
    expect(result.unclaimed).toEqual([{ id: "dead-merge", readId: CLAIM_READ_SEED_STRANDED_PLAN_REVIEW }]);
    expect(result.blocking).toEqual([]);
  });

  it("a live task claim still blocks the seed — the fix narrows scope, never polarity", () => {
    const result = partition([row({ id: "live", leaseExpiresAt: "2026-12-01T00:00:00.000Z" })]);
    expect(result.blocking.map((r) => r.id)).toEqual(["live"]);
  });

  it("a proven-dead task claim is still handed to retirement with its read token", () => {
    const result = partition([row({ id: "dead", leaseExpiresAt: "2026-11-27T00:00:00.000Z" })]);
    expect(result.unclaimed).toEqual([{ id: "dead", readId: CLAIM_READ_SEED_STRANDED_PLAN_REVIEW }]);
    expect(result.blocking).toEqual([]);
  });

  it("an armed task row with no lease at all still blocks, whatever its row clock says", () => {
    const result = partition([row({ id: "armed", state: "runnable", leaseOwner: null, leaseExpiresAt: null, updatedAt: "2026-01-01T00:00:00.000Z" })]);
    expect(result.blocking.map((r) => r.id)).toEqual(["armed"]);
    expect(result.unclaimed).toEqual([]);
  });

  it("a foreign orphan does not launder a live task claim sitting beside it", () => {
    const result = partition([
      row({ id: "orphan", kind: "merge", state: "runnable", leaseOwner: null, leaseExpiresAt: null }),
      row({ id: "live", leaseExpiresAt: "2026-12-01T00:00:00.000Z" }),
    ]);
    expect(result.blocking.map((r) => r.id)).toEqual(["live"]);
    expect(result.unclaimed).toEqual([]);
  });

  it("never stamps a retirement token onto a row it merely stopped counting", () => {
    // The exclusion token is a claim-read fact, never a delivery verdict; a row outside the slot must not
    // pick it up, or a reader would see a retired merge claim that nothing retired.
    const result = partition([row({ id: "orphan", kind: "merge", state: "runnable", leaseOwner: null })]);
    expect(result.unclaimed.map((r) => r.id)).toEqual([]);
    expect(WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX).toBe("claim-read-unclaimed:");
  });
});
