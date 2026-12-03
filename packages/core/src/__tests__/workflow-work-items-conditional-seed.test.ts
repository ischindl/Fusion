import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { createSharedPgTaskStoreTestHarness, pgDescribe, type SharedPgTaskStoreHarness } from "../__test-utils__/pg-test-harness.js";
import { CLAIM_MATRIX_FLOOR_MS, CLAIM_MATRIX_GRACE_MS } from "../__test-utils__/claim-liveness-matrix.js";
import { withTaskWorkflowSerialization } from "../task-store/async/async-workflow-workitems.js";
import { WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX } from "../task-store/work-item-claim-liveness.js";
import type { WorkItemClaimLapseWindows, WorkflowWorkItemUpsertInput } from "../types.js";

const pgTest = pgDescribe;

function continuation(taskId: string, suffix: string, kind: "task" | "workflow-step" | "merge" = "task") {
  return {
    runId: `${taskId}:continuation:${suffix}`,
    taskId,
    nodeId: "plan-review",
    kind,
    state: "runnable" as const,
    stableWorkflowRunId: `${taskId}:workflow`,
    continuationSequence: 0,
    waitReason: "planning" as const,
    sourceColumn: "todo",
    targetColumn: "todo",
    irHash: "ir-test",
  };
}

/*
FNXC:WorkflowSerialization 2026-07-26-16:55:
FN-8592's repair is insert-only when a task has neither an active continuation
of any kind nor a passed Plan Review. These integration cases exercise the
public store operation, rather than raw rows, so its transaction protocol stays
observable as the async store implementation evolves.
*/
pgTest("FN-8592 conditional stranded Plan Review seed", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_conditional_seed" });
  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  it("seeds an idle task and lets exactly one concurrent repair win", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "idle continuation owner", column: "todo" });
    const [first, second] = await Promise.all([
      store.seedStrandedPlanReviewContinuation(continuation(task.id, "first")),
      store.seedStrandedPlanReviewContinuation(continuation(task.id, "second")),
    ]);

    expect([first.seeded, second.seeded].filter(Boolean)).toHaveLength(1);
    expect([first.reason, second.reason]).toContain("active-continuation");
    expect((await store.listWorkflowWorkItemsForTask(task.id)).filter((item) => item.state === "runnable")).toHaveLength(1);
  });

  it("counts a task continuation as blocking and an unleased foreign row as not", async () => {
    /*
    FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315):
    This case looped `kind: "workflow-step"` — a string no product path writes into
    `workflow_work_items.kind` (it is an active-session/steering kind in `wire-executor-lifecycle.ts`) — so it
    pinned the all-kinds scope with a fiction. Measured 2026-12-03T12:15Z across both projects, the foreign
    population is 38 `merge|runnable` rows: every one with `lease_owner` AND `retry_after` NULL, oldest 143 d.
    That is the STAS-511 dust — an unleased `runnable` row whose wait no lease bound could ever reach, because
    `isWorkItemClaimProvenNonLive` judges only `running` rows. The live-claim half of the rule stays asserted
    by RUFU-772 clause 6 ("refuses the same seed while that occupant's lease is still live") in this file.
    */
    const store = h.store();

    const taskOwned = await store.createTask({ description: "task continuation owner", column: "todo" });
    await store.upsertWorkflowWorkItem(continuation(taskOwned.id, "active", "task"));
    await expect(store.seedStrandedPlanReviewContinuation(continuation(taskOwned.id, "repair"))).resolves.toEqual({
      seeded: false,
      reason: "active-continuation",
    });

    const orphaned = await store.createTask({ description: "merge-orphan owner", column: "todo" });
    await store.upsertWorkflowWorkItem(continuation(orphaned.id, "merge-orphan", "merge"));
    await expect(store.seedStrandedPlanReviewContinuation(continuation(orphaned.id, "repair"))).resolves.toMatchObject({
      seeded: true,
    });
  });

  it("does not seed after the real generic Plan Review pass writer commits first", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "review owner", column: "todo" });
    // This is the production persistence path that publishes plan-review:passed.
    await store.updateTask(task.id, {
      workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", phase: "pre-release", source: "optional-group" } as any],
    });

    await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "repair"))).resolves.toEqual({
      seeded: false,
      reason: "plan-review-passed",
    });
  });

  it("observes a real continuation writer that commits before repair", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "continuation race owner", column: "todo" });
    // Explicit ordering barrier: await the protected production writer's commit.
    await store.upsertWorkflowWorkItem(continuation(task.id, "competing"));

    await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "repair"))).resolves.toEqual({
      seeded: false,
      reason: "active-continuation",
    });
    expect(await store.listWorkflowWorkItemsForTask(task.id)).toHaveLength(1);
  });

  async function installSeedInsertBarrier(taskId: string) {
    const layer = h.layer();
    const gateProjectId = `${layer.projectId}:fn8592-seed-gate`;
    await layer.db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION project.fn8592_pause_seed_insert() RETURNS trigger AS $$
      BEGIN
        IF NEW.task_id = '${taskId}' THEN
          PERFORM pg_advisory_xact_lock(hashtext('${gateProjectId}'), hashtext(NEW.task_id));
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
      CREATE TRIGGER fn8592_pause_seed_insert BEFORE INSERT ON project.workflow_work_items
      FOR EACH ROW EXECUTE FUNCTION project.fn8592_pause_seed_insert();
    `));
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => { entered = resolve; });
    const holder = layer.transactionImmediate((tx) => withTaskWorkflowSerialization(tx, gateProjectId, taskId, async () => {
      entered();
      await held;
    }));
    await enteredGate;
    return {
      // The trigger waits on this advisory lock after the repair has completed
      // its in-transaction predicate reads. pg_locks is an explicit entered
      // barrier, unlike a timing guess that can let the competing writer win.
      waitForRepairToReachTrigger: async () => {
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const result = await layer.db.execute(sql`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND NOT granted
            ) AS waiting
          `);
          if ((result as unknown as Array<{ waiting: boolean }>)[0]?.waiting) return;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error("conditional repair did not reach the trigger barrier");
      },
      release: async () => {
        release();
        await holder;
        await layer.db.execute(sql.raw("DROP TRIGGER IF EXISTS fn8592_pause_seed_insert ON project.workflow_work_items; DROP FUNCTION IF EXISTS project.fn8592_pause_seed_insert();"));
      },
    };
  }

  it("runs the real repair first and blocks a real replacement writer until its insert commits", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "repair-first continuation owner", column: "todo" });
    const barrier = await installSeedInsertBarrier(task.id);
    const repair = store.seedStrandedPlanReviewContinuation(continuation(task.id, "repair"));
    // Await the post-read trigger barrier before the real competing writer
    // starts, deterministically pinning repair-first lock ordering.
    await barrier.waitForRepairToReachTrigger();
    let finished = false;
    const competing = store.replaceActiveTaskWorkflowContinuation(continuation(task.id, "competing"))
      .finally(() => { finished = true; });
    expect(finished).toBe(false);
    await barrier.release();
    await expect(repair).resolves.toMatchObject({ seeded: true });
    await competing;
    const rows = await store.listWorkflowWorkItemsForTask(task.id);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: continuation(task.id, "repair").runId, state: "succeeded" }),
      expect.objectContaining({ runId: continuation(task.id, "competing").runId, state: "runnable" }),
    ]));
  });

  it("runs the real repair first and blocks the real Plan Review pass writer until commit", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "repair-first review owner", column: "todo" });
    const barrier = await installSeedInsertBarrier(task.id);
    const repair = store.seedStrandedPlanReviewContinuation(continuation(task.id, "repair"));
    await barrier.waitForRepairToReachTrigger();
    let finished = false;
    const competing = store.updateTask(task.id, {
      workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", phase: "pre-release", source: "optional-group" } as any],
    }).finally(() => { finished = true; });
    expect(finished).toBe(false);
    await barrier.release();
    await expect(repair).resolves.toMatchObject({ seeded: true });
    await competing;
    expect((await store.getTask(task.id)).workflowStepResults?.[0]?.status).toBe("passed");
  });

  /*
  FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
  THE INVARIANT: the normal planning handoff installs the successor continuation no
  matter which side of the race commits first — the runtime's specification-complete
  reaction or triage's finally-block terminal transition of the plan work item.
  Before `retirePredecessorId`, the reaction side lost that race constantly (the
  seeder saw its own still-running predecessor as an active continuation and bailed
  silently), stranding cards for FN-8592 self-healing to repair ~10 minutes later.
  */
  describe("planning handoff retires its own predecessor atomically", () => {
    function planPredecessor(taskId: string) {
      return {
        runId: `${taskId}:continuation:plan`,
        taskId,
        nodeId: "plan",
        kind: "task" as const,
        state: "running" as const,
        stableWorkflowRunId: `${taskId}:workflow`,
        continuationSequence: 0,
        waitReason: "planning" as const,
        sourceColumn: "todo",
        targetColumn: "todo",
        irHash: "ir-test",
      };
    }

    it("retires a still-running predecessor and installs the successor in one call (reaction wins the race)", async () => {
      const store = h.store();
      const task = await store.createTask({ description: "handoff race owner", column: "todo" });
      const pred = await store.upsertWorkflowWorkItem(planPredecessor(task.id));

      await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "handoff"), {
        retirePredecessorId: pred.id,
      })).resolves.toMatchObject({ seeded: true });

      const rows = await store.listWorkflowWorkItemsForTask(task.id);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: pred.id, state: "succeeded" }),
        expect.objectContaining({ runId: continuation(task.id, "handoff").runId, state: "runnable" }),
      ]));
    });

    it("still seeds when the predecessor is already terminal (finally block won the race)", async () => {
      const store = h.store();
      const task = await store.createTask({ description: "handoff terminal owner", column: "todo" });
      const pred = await store.upsertWorkflowWorkItem(planPredecessor(task.id));
      await store.transitionWorkflowWorkItem(pred.id, "succeeded", { leaseOwner: null, leaseExpiresAt: null });

      await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "handoff"), {
        retirePredecessorId: pred.id,
      })).resolves.toMatchObject({ seeded: true });
    });

    it("still seeds when the named predecessor row no longer exists", async () => {
      const store = h.store();
      const task = await store.createTask({ description: "handoff missing owner", column: "todo" });

      await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "handoff"), {
        retirePredecessorId: "00000000-0000-0000-0000-000000000000",
      })).resolves.toMatchObject({ seeded: true });
    });

    it("retires ONLY the named predecessor: any other active row still blocks the seed", async () => {
      const store = h.store();
      const task = await store.createTask({ description: "handoff blocked owner", column: "todo" });
      const pred = await store.upsertWorkflowWorkItem(planPredecessor(task.id));
      /*
      FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315):
      "any other active row" can only ever mean a FOREIGN-kind row here — two active `task` rows for one task
      are impossible by index (`idx_workflow_work_items_one_active_task_continuation` rejects the insert), which
      is why this fixture reached for `workflow-step`, a kind no product path writes. The real shape of that
      fixture is STAS-511's unleased `merge|runnable` orphan (38 board-wide, oldest 143 d), and the seed now
      proceeds past it instead of stranding the card forever. What this case must keep proving is the
      retirement SCOPE: exactly the named predecessor, never the bystander.
      */
      const other = await store.upsertWorkflowWorkItem(continuation(task.id, "other", "workflow-step"));

      await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "handoff"), {
        retirePredecessorId: pred.id,
      })).resolves.toMatchObject({ seeded: true });

      const rows = await store.listWorkflowWorkItemsForTask(task.id);
      // The bystander is untouched — the handoff retires the row it was given, and nothing else.
      expect(rows.find((row) => row.id === other.id)?.state).toBe("runnable");
      expect(rows.some((row) => row.runId === continuation(task.id, "handoff").runId)).toBe(true);
      // The named predecessor is retired by the transaction that installs the successor, not laundered on a
      // refusal path (FNXC:PlanningHandoffAtomicity 2026-08-13-04:20).
      expect(rows.find((row) => row.id === pred.id)?.state).toBe("succeeded");
    });

    it("a live (running) foreign occupant still refuses the handoff, and a refused handoff mutates nothing", async () => {
      /*
      FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315), the bail half of the case above:
      the scope change must not let a seed step over a claim that is asserting liveness. `running` is the state
      that asserts it, so a running foreign row still refuses — and the refusal still writes nothing.
      */
      const store = h.store();
      const task = await store.createTask({ description: "handoff blocked by live claim", column: "todo" });
      const pred = await store.upsertWorkflowWorkItem(planPredecessor(task.id));
      const liveOther = await store.upsertWorkflowWorkItem(continuation(task.id, "live-other", "workflow-step"));
      await store.transitionWorkflowWorkItem(liveOther.id, "running", { leaseOwner: "reviewer:1", leaseExpiresAt: new Date(Date.now() + 5 * 60_000).toISOString() });

      await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "handoff"), {
        retirePredecessorId: pred.id,
      })).resolves.toEqual({ seeded: false, reason: "active-continuation" });

      const rows = await store.listWorkflowWorkItemsForTask(task.id);
      expect(rows.find((row) => row.id === liveOther.id)?.state).toBe("running");
      expect(rows.some((row) => row.runId === continuation(task.id, "handoff").runId)).toBe(false);
      expect(rows.find((row) => row.id === pred.id)?.state).toBe("running");
    });

    it("never retires a predecessor belonging to a different task", async () => {
      const store = h.store();
      const taskA = await store.createTask({ description: "handoff owner a", column: "todo" });
      const taskB = await store.createTask({ description: "handoff owner b", column: "todo" });
      const foreign = await store.upsertWorkflowWorkItem(planPredecessor(taskB.id));

      await expect(store.seedStrandedPlanReviewContinuation(continuation(taskA.id, "handoff"), {
        retirePredecessorId: foreign.id,
      })).resolves.toMatchObject({ seeded: true });

      const foreignRows = await store.listWorkflowWorkItemsForTask(taskB.id);
      expect(foreignRows.find((row) => row.id === foreign.id)?.state).toBe("running");
    });
  });

  it("allows terminal continuations and non-passed Plan Review results", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "terminal continuation owner", column: "todo" });
    for (const [suffix, state] of [["completed", "succeeded"], ["failed", "failed"]] as const) {
      await store.upsertWorkflowWorkItem({ ...continuation(task.id, suffix), state });
    }
    await store.updateTask(task.id, {
      workflowStepResults: [{ workflowStepId: "plan-review", status: "failed", phase: "pre-release", source: "optional-group" } as any],
    });

    await expect(store.seedStrandedPlanReviewContinuation(continuation(task.id, "repair"))).resolves.toMatchObject({ seeded: true });
  });
});

/*
FNXC:PostMergeRecovery 2026-11-29-08:20 (RUFU-465, code-review P1):
RUFU-772's sixth clause has a second half the reconciler's own tests cannot reach: the post-merge reseed's
actual store call is `seedWorkspaceCodeReviewContinuationIfIdle`, which partitions the SAME active set through
the SAME claim read and RETIRES what it proves undefended, inside the transaction that installs its successor.
The engine-side test can only assert the token this seam hands the generic idle seed — a unit test that names
one retired row while the seed quietly retired five, or none, stays green there. Only the real store settles
it, and only against the real unique active-continuation index, because the clause's whole claim is that the
retired predecessor stops occupying the slot the successor needs.
*/
pgTest("RUFU-772 clause 6: the review seed disposes of an off-gate claim it proved undefended", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_conditional_seed" });
  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  /** The seed's shipped windows (engine `post-merge-gate-reseed.ts`): a 90-minute floor and grace. */
  function windowsAging(rowAgeMs: number): WorkItemClaimLapseWindows {
    return {
      now: new Date(Date.now() + rowAgeMs).toISOString(),
      lapseGraceMs: CLAIM_MATRIX_GRACE_MS,
      unattributedFloorMs: CLAIM_MATRIX_FLOOR_MS,
    };
  }

  /** The wedge's shape: the run's merge-node continuation, still `running`, lease never written. */
  function mergeOccupant(taskId: string, extra: Partial<WorkflowWorkItemUpsertInput> = {}): WorkflowWorkItemUpsertInput {
    return {
      runId: `${taskId}:continuation:merge`,
      taskId,
      nodeId: "merge",
      kind: "task",
      state: "running",
      stableWorkflowRunId: `${taskId}:workflow`,
      continuationSequence: 0,
      waitReason: null,
      sourceColumn: "in-review",
      targetColumn: "in-review",
      irHash: "ir-test",
      ...extra,
    };
  }

  /** The successor the reseed installs: the gate's own node, runnable, on the same stable run. */
  function gateReseed(taskId: string): WorkflowWorkItemUpsertInput & { kind: "task" } {
    return {
      runId: `${taskId}:continuation:gate-reseed`,
      taskId,
      nodeId: "post-merge-verification",
      kind: "task",
      state: "runnable",
      stableWorkflowRunId: `${taskId}:workflow`,
      continuationSequence: 1,
      waitReason: null,
      sourceColumn: "in-review",
      targetColumn: "in-review",
      irHash: "ir-test",
    };
  }

  it("retires the unclaimed occupant it dispossesses, tokened by its own read, and installs the successor", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "post-merge gate occupant", column: "in-review" });
    const occupant = await store.upsertWorkflowWorkItem(mergeOccupant(task.id));

    const result = await store.seedWorkspaceCodeReviewContinuationIfIdle(
      gateReseed(task.id),
      { claimLiveness: windowsAging(CLAIM_MATRIX_FLOOR_MS + 60_000) },
    );

    expect(result).toMatchObject({ seeded: true, retiredUnclaimedCount: 1 });
    const rows = await store.listWorkflowWorkItemsForTask(task.id);
    // Failed, not deleted: the row stays forensically legible, and its lastError names WHICH read disposed of
    // it — the reseed's own id, never the stall reconciler's, so two sweeps never share a cause string.
    expect(rows.find((row) => row.id === occupant.id)).toMatchObject({
      state: "failed",
      lastError: `${WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX}seed-workspace-review-continuation`,
    });
    // The dispossession is what frees the single-active-continuation slot: a retired-but-still-active
    // predecessor would leave the successor unserved and the gate unrecovered.
    expect(rows.find((row) => row.id === result.workItemId)).toMatchObject({
      nodeId: "post-merge-verification",
      kind: "task",
      state: "runnable",
    });
  });

  it("refuses the same seed while that occupant's lease is still live, leaving the claim untouched", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "live post-merge occupant", column: "in-review" });
    const occupant = await store.upsertWorkflowWorkItem(mergeOccupant(task.id, {
      leaseOwner: "reviewer-1",
      leaseExpiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    }));

    await expect(store.seedWorkspaceCodeReviewContinuationIfIdle(
      gateReseed(task.id),
      { claimLiveness: windowsAging(CLAIM_MATRIX_FLOOR_MS + 60_000) },
    )).resolves.toEqual({ seeded: false, reason: "active-continuation" });

    const live = (await store.listWorkflowWorkItemsForTask(task.id)).find((row) => row.id === occupant.id);
    expect(live).toMatchObject({ state: "running", leaseOwner: "reviewer-1" });
    expect(live?.lastError ?? "").not.toContain(WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX);
    // Nothing else was installed either: a refused seed performs no mutation.
    expect(await store.listWorkflowWorkItemsForTask(task.id)).toHaveLength(1);
  });
});
