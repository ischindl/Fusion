/*
FNXC:QueueStanding 2026-12-18-06:40 (RUFU-1089):
The queue-standing read against a REAL PostgreSQL database. Rank, capacity and slot holders all
resolve through store reads and the shared resolvers, so the invariants this file pins - "the rank
agrees with the dispatch page", "an inert boost reports WHY", "a traitless lane reports no limit
rather than zero" - are properties of real rows, not of a double.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { resolveTaskQueueStanding } from "../../tasks/task-queue-standing.js";

const pgTest = pgDescribe;

pgTest("task queue standing (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_queue_standing",
  });
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("reports a rank that matches the dispatch-order page on the same rows", async () => {
    const store = h.store();
    const lane = "todo";
    const first = await store.createTask({ description: "Standing first", column: lane });
    const second = await store.createTask({ description: "Standing second", column: lane });
    const third = await store.createTask({ description: "Standing third (boosted)", column: lane });

    // Boost the LAST-created card: dispatch order must put it ahead of both older siblings.
    const boosted = await store.boostTask(third.id, {
      requestId: "req-standing",
      workflowId: "builtin:coding",
    });
    expect(boosted.ok).toBe(true);

    const standing = await resolveTaskQueueStanding(store, second.id);
    expect(standing.found).toBe(true);
    expect(standing.rank?.measured).toBe(true);
    if (!standing.rank?.measured) return;
    expect(standing.rank.orderBasis).toBe("dispatch");
    expect(standing.rank.located).toBe(true);

    // The rank IS the dispatch page's index: one authority, no second comparator.
    const page = await store.listTaskQueuePage({ columns: [lane], order: "queue", limit: 50 });
    const pageIds = page.tasks.map((task) => task.id);
    const pageIndex = pageIds.indexOf(second.id);
    expect(pageIndex).toBeGreaterThanOrEqual(0);
    expect(standing.rank.position).toBe(pageIndex + 1);
    expect(standing.rank.aheadCount).toBe(pageIndex);
    expect(standing.rank.behindCount).toBe(Math.max(0, page.tasks.length - pageIndex - 1));
    // The boosted card heads the lane (its rank is in force).
    expect(pageIds[0]).toBe(third.id);
    expect(standing.rank.aheadCount).toBeGreaterThanOrEqual(1);
    expect(first.id).toBeTruthy();
  });

  it("reports a stored boost that went inert with the reason, not as effective", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "Inert boost target", column: "todo" });
    const boosted = await store.boostTask(task.id, {
      requestId: "req-inert",
      workflowId: "builtin:coding",
    });
    expect(boosted.ok).toBe(true);

    const before = await resolveTaskQueueStanding(store, task.id);
    expect(before.boost?.present).toBe(true);
    expect(before.boost?.effective).toBe(true);
    expect(before.boost?.inertReason).toBe("none");

    /*
    The card's stay marker moves underneath the stored rank. A generic patch cannot do it (moves are
    fenced ops), so the test simulates the move seam's own write at the physical row - the same write
    `moveTask` commits - and asserts the reader reports the stored rank inert with its reason.
    */
    await h.adminDb().execute(
      sql`UPDATE project.tasks SET column_moved_at = '2099-01-01T00:00:00.000Z' WHERE id = ${task.id}`,
    );
    const after = await resolveTaskQueueStanding(store, task.id);
    expect(after.boost?.present).toBe(true);
    expect(after.boost?.effective).toBe(false);
    expect(after.boost?.inertReason).toBe("columnEntryAt");
  });

  it("a lane without a capacity trait reports no limit rather than zero", async () => {
    const store = h.store();
    // `todo` carries hold/reset-on-entry traits but no wip capacity trait.
    const task = await store.createTask({ description: "Traitless lane target", column: "todo" });
    const standing = await resolveTaskQueueStanding(store, task.id);
    expect(standing.lane?.measured).toBe(true);
    if (!standing.lane?.measured) return;
    expect(standing.lane.capacity.hasTrait).toBe(false);
    expect(standing.lane.capacity.limit).toBeNull();
    expect(standing.lane.capacity.remaining).toBeNull();
    // Occupants are still measured (the read succeeded), so this is not an absence.
    expect(standing.lane.capacity.occupantCount).toBeTypeOf("number");
  });

  it("a lane with occupants names the slot holders with ages", async () => {
    const store = h.store();
    const holder = await store.createTask({ description: "Slot holder", column: "in-progress" });
    const sibling = await store.createTask({ description: "Lane sibling", column: "in-progress" });

    const standing = await resolveTaskQueueStanding(store, sibling.id);
    expect(standing.lane?.measured).toBe(true);
    if (!standing.lane?.measured) return;
    expect(standing.lane.capacity.hasTrait).toBe(true);
    const holderIds = standing.lane.slotHolders.map((holder) => holder.taskId);
    expect(holderIds).toContain(holder.id);
    expect(holderIds).toContain(sibling.id);
    expect(holderIds.length).toBeLessThanOrEqual(10);
    for (const entry of standing.lane.slotHolders) {
      expect(entry.ageMs === null || entry.ageMs >= 0).toBe(true);
    }
  });
});