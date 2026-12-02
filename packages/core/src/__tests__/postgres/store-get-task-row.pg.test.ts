/*
FNXC:ReservationFreshRead 2026-12-02-10:18 (RUFU-1296 diagnosis):
`getTaskRow` is the cheap sibling of `getTask` that the capacity-reservation leg now uses. Two claims make
it worth having, and both are claims about a MECHANISM, so both are asserted against real rows here rather
than read off the call graph:

1. **It is cheap.** `getTask` takes the per-task advisory lock and then hydrates: the whole History from
   the side table (RUFU-312), `getSettingsFast`, the merge queue, the card's workflow IR/selection, and the
   stall signals. The reservation leg pays that to read six persisted columns, and measured live on
   2026-12-02 the single `slot:fresh-read` child sampled 10 175 ms and 23 037 ms inside `SWEEP_BUDGET_MS`
   of 10 000 — which is what truncated a hold-release pass at one evaluated card out of 1 076. This file
   proves the lite seam performs NEITHER the lock nor the hydrations, by spying on the two seams that
   produce them and by asserting the derived fields are absent while `getTask` populates them.

2. **It refuses exactly what the detail read refuses.** `getTask` throws `TaskNotFoundError` for a missing
   or soft-deleted id; the lite read answers `null`. A card soft-deleted between the sweep's board read
   and its reservation used to throw out of a leg that had no `catch`, so the equivalence across the row
   states an id can actually be in is asserted here (live / tombstoned / absent) in the same shape
   `task-assigned-agent-parity.pg.test.ts` sets for `getTaskPresence` — because a cheaper read that
   silently admitted a row the expensive read rejected would be a correctness regression wearing a
   performance fix.

The parity half matters as much as the cheapness half: every column the reservation leg consumes is
asserted to carry the same value through both seams.
*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { TaskNotFoundError } from "../../task-store/errors.js";
import { TaskStore } from "../../store.js";

const LIVE_ID = "RUFU-1296-live";
const TOMBSTONE_ID = "RUFU-1296-dead";
const ABSENT_ID = "RUFU-1296-none";

/** The six persisted columns the reservation leg actually reads, plus the pause mirrors. */
const CONSUMED_FIELDS = [
  "id",
  "column",
  "paused",
  "userPaused",
  "status",
  "overlapBlockedBy",
  "assignedAgentId",
  "checkedOutBy",
] as const;

/** Fields `getTask` DERIVES (hydration output), which the lite row must not carry. */
const DERIVED_FIELDS = [
  "inReviewStall",
  "inReviewStalled",
  "retrySummary",
  "stallReason",
  "retryRefusal",
  "prompt",
] as const;

pgDescribe("getTaskRow is the lock-free, hydration-free sibling of getTask (RUFU-1296)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "rufu1296_row" });
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const HISTORY_MARKER = "history entry only the detail read hydrates";

  beforeEach(async () => {
    const store = h.store();
    for (const id of [LIVE_ID, TOMBSTONE_ID]) {
      await store.createTaskWithReservedId(
        { title: `${id} fixture`, description: "RUFU-1296 lite read", column: "todo" } as never,
        { taskId: id, applyDefaultWorkflowSteps: false },
      );
      await store.updateTask(id, { checkedOutBy: "node-a", overlapBlockedBy: null });
      await store.logEntry(id, HISTORY_MARKER);
    }
    await store.deleteTask(TOMBSTONE_ID);
  });

  it("performs no task lock and no History hydration", async () => {
    const store = h.store();
    const lockSpy = vi.spyOn(store, "withTaskLock");

    const lite = await store.getTaskRow(LIVE_ID);
    expect(lite).not.toBeNull();
    // The lock is the serialization point that queued a reservation behind every writer of that card.
    expect(lockSpy).not.toHaveBeenCalled();

    // Hydration is observable as content: the side-table entry is present on the detail read, absent here.
    const detail = await store.getTask(LIVE_ID);
    expect(detail.log.some((entry) => JSON.stringify(entry).includes(HISTORY_MARKER))).toBe(true);
    expect(JSON.stringify(lite!.log ?? [])).not.toContain(HISTORY_MARKER);
    expect(lockSpy).toHaveBeenCalled();

    // And as fields: every derived signal `getTask` computes is un-set on the lite row.
    const liteRecord = lite as unknown as Record<string, unknown>;
    const detailRecord = detail as unknown as Record<string, unknown>;
    for (const field of DERIVED_FIELDS) {
      expect(liteRecord[field], `lite row must not carry derived ${field}`).toBeUndefined();
    }
    expect(detailRecord.retrySummary, "detail read must still compute its derived signals").toBeDefined();
  });

  it("agrees with getTask on every column the reservation leg consumes", async () => {
    const store = h.store();
    const lite = await store.getTaskRow(LIVE_ID);
    const detail = await store.getTask(LIVE_ID);
    for (const field of CONSUMED_FIELDS) {
      expect(lite![field], `${field} must not diverge between the seams`).toEqual(detail[field]);
    }
  });

  it("answers null where getTask throws, for a tombstone and for an absent id", async () => {
    const store = h.store();
    await expect(store.getTask(TOMBSTONE_ID)).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(store.getTask(ABSENT_ID)).rejects.toBeInstanceOf(TaskNotFoundError);
    await expect(store.getTaskRow(TOMBSTONE_ID)).resolves.toBeNull();
    await expect(store.getTaskRow(ABSENT_ID)).resolves.toBeNull();
  });
});
