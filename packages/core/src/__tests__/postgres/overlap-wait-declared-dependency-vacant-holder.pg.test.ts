/*
FNXC:OverlapWaitRelease 2026-12-06-16:01 (CEO, declared-dependency retention):

Store-seam proof for the shared predicate (`overlap-wait-declared-dependency-retained-face.test.ts` pins its
face axis). The measured shape is RUFU-577 on this board: `dependencies: ["RUFU-559"]` with
`blockedBy = RUFU-559` while RUFU-559 rests in `todo` with no checkout and no live work item — the exact
conjunct set of RUFU-1043's `vacant` face. Every pass nulled `blockedBy`, the executor dependency gate re-
authored it from the still-declared edge, and `stranded-continuation-reclaim` read the nulled indicator against
the row's `dependency:RUFU-559` reason and re-queued the continuation with a `[recovery]` line. Twelve cards
churned that way; the planning window reported `dispatchedCount: 0` with its head full of them.

The narrowness cases are the point as much as the retention case: an indicator nobody declared is still a
stale indicator, and a holder that finished or delivered has satisfied the obligation.
*/

import { sql } from "drizzle-orm";
import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

pgDescribe("a declared dependency is not a stale scheduling indicator (vacant holder)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_ow_declared_dep",
    projectId: "project-ow-declared-dependency",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  async function moveColumn(taskId: string, column: string) {
    await h.layer().db.execute(sql`UPDATE project.tasks SET "column"=${column} WHERE id=${taskId}`);
  }

  /**
   * Holder in `todo` with no worktree and no live work item = the `vacant` face; waiter parked behind it with
   * `blockedBy` authored the way the executor pre-dispatch gate authors it.
   */
  async function seed(options: { declared: boolean; holderColumn?: string }) {
    const store = h.store();
    const holder = await store.createTask({ description: "holder resting idle, owning nothing" });
    const waiter = await store.createTask({ description: "waiter that declares the holder as a dependency" });
    await moveColumn(holder.id, options.holderColumn ?? "todo");
    await moveColumn(waiter.id, "todo");
    await store.updateTask(waiter.id, {
      dependencies: options.declared ? [holder.id] : [],
      blockedBy: holder.id,
      status: "queued",
    });
    await store.updateSettings({ autoMerge: true, globalPause: false, enginePaused: false });
    return { holder, waiter };
  }

  async function readWaiter(taskId: string) {
    const task = await h.store().getTask(taskId);
    return { blockedBy: task.blockedBy ?? null, status: task.status ?? null, dependencies: task.dependencies ?? [] };
  }

  it("keeps the dependency indicator a declared dependency points at, so the wait keeps its proof", async () => {
    const { holder, waiter } = await seed({ declared: true });
    expect(await readWaiter(waiter.id)).toMatchObject({ blockedBy: holder.id });

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    const after = await readWaiter(waiter.id);
    // The assertion this card was created for: no null, so the reclaim's staleness proof stays TRUE and the
    // continuation defers under its owning ladder instead of re-queueing and announcing every pass.
    expect(after.blockedBy).toBe(holder.id);
    expect(result.clearedBlockerIds).not.toContain(holder.id);
    // Retention is about the indicator only; the edge the executor gate authored stays the fact it reads.
    // (`status` is deliberately NOT asserted here — this pass owns its own wake bookkeeping for a parked
    //  waiter and rewrites it on the retained path too, which is not what this card changed.)
    expect(after.dependencies).toEqual([holder.id]);
  });

  it("still clears an indicator no card declared (RUFU-1043's vacant release stays intact)", async () => {
    const { holder, waiter } = await seed({ declared: false });

    const result = await h.store().reconcileTaskOverlapWaits(waiter.id);

    expect((await readWaiter(waiter.id)).blockedBy).toBeNull();
    expect(result.clearedBlockerIds).toContain(holder.id);
  });

  it("clears the declared indicator once the holder reaches its terminal lane (the obligation is answered)", async () => {
    const { holder, waiter } = await seed({ declared: true, holderColumn: "done" });

    await h.store().reconcileTaskOverlapWaits(waiter.id);

    expect((await readWaiter(waiter.id)).blockedBy).toBeNull();
  });
});
