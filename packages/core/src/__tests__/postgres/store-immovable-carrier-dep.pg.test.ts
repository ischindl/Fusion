/**
 * FNXC:DependencyAdmission 2026-11-26-16:05 (RUFU-1232):
 * PostgreSQL-backed wiring test. The pure classifier has its own suite
 * (`immovable-carrier-dependency.test.ts`); this one proves the guard is actually CALLED by the
 * backend-mode `createTask` path and persists nothing when it refuses, the same two facts
 * `store-self-defeating-dep.pg.test.ts` proves for its sibling guard.
 *
 * Motivation is measured, not hypothetical: the card that exists to release orphaned file-scope holds was
 * itself first filed with `dependencies: [RUFU-1043, RUFU-1035]`, both of which are `held` `plan-review`
 * continuations with `retry_after` NULL, and the edge had to be cleared by hand afterwards.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

pgTest("TaskStore create-time immovable-carrier dep guard (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_immovable_carrier",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** Park a real card's planning continuation exactly as the orphaned population looks in production. */
  async function parkHolder(taskId: string, blockedReason: string | null) {
    await h.store().upsertWorkflowWorkItem({
      kind: "task",
      taskId,
      runId: `run-${taskId}`,
      nodeId: "plan-review",
      state: "held",
      blockedReason,
      retryAfter: null,
      leaseOwner: null,
    });
  }

  it("refuses a dependency whose every live continuation is held with no wake and no owner", async () => {
    const store = h.store();
    const holder = await store.createTask({ title: "Holder under test", description: "parked holder" });
    await parkHolder(holder.id, "file-scope:RUFU-408");

    await expect(store.createTask({
      title: "Card that must not inherit a deadlock",
      description: "would depend on a parked card",
      dependencies: [holder.id],
    })).rejects.toMatchObject({
      name: "ImmovableCarrierDependencyError",
      code: "IMMOVABLE_CARRIER_DEPENDENCY",
    });

    // Refusing must not leave the attempted card behind.
    const tasks = await store.listTasks();
    expect(tasks.map((task) => task.id)).toEqual([holder.id]);
  });

  it("allows the same edge the moment the holder has a scheduled wake", async () => {
    const store = h.store();
    const holder = await store.createTask({ title: "Aged holder", description: "holder" });
    await parkHolder(holder.id, "file-scope:RUFU-408");

    const woken = await store.transitionWorkflowWorkItem(
      (await store.listWorkflowWorkItemsForTask(holder.id, { kinds: ["task"] }))[0].id,
      "held",
      { retryAfter: new Date(Date.now() + 60_000).toISOString() },
    );
    expect(woken.state).toBe("held");
    expect(woken.retryAfter).not.toBeNull();

    const created = await store.createTask({
      title: "Card waiting on a scheduled wake",
      description: "legitimate wait",
      dependencies: [holder.id],
    });
    expect(created.dependencies).toEqual([holder.id]);
  });
});
