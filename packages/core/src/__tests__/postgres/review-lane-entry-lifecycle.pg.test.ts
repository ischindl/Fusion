/*
FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205):
The dispatch invariant is only auditable if a card's arrival in the review lane is a committed
fact, whichever path wrote the column. These tests pin the store-chokepoint write against real
PostgreSQL: exactly one `task:entered-review` row per genuine crossing (the `moveSource: "user"`
path is the CLI-direct and dashboard-drag path, because the CLI bundle links this same store
code), no row for a same-column move or a non-review transition, a payload naming the previous
column, the target column and the writer, project scoping equal to the task's own partition, and
an append that shares the move's transaction so a failure cannot leave a move without its event
or an event without its move.
*/
import { afterEach, describe, expect, it } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import {
  createTaskStoreForTest,
  pgDescribe,
  type PgTestHarness,
} from "../../__test-utils__/pg-test-harness.js";
import * as schema from "../../postgres/schema/index.js";
import { appendTaskLifecycleEventInTransaction } from "../../task-store/lifecycle-outbox.js";
import {
  completeReviewerRunForTask,
  findLiveReviewerRunForTask,
  isEngineLossReviewerRun,
  isNoUsableModelReviewerRun,
  listReviewerRunsForTask,
  NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL,
  openReviewerRunForTask,
  REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX,
  witnessNoUsableModelReviewerRunFailure,
} from "../../task-store/reviewer-run-ledger.js";

const pgTest = pgDescribe;
const REVIEW = "in-review";

type EntryPath = { label: string; moveSource: "user" | "engine" | "scheduler"; workflowMoveSource?: string };

pgTest("task:entered-review lifecycle write at the move chokepoint (PostgreSQL)", () => {
  let h: PgTestHarness | undefined;

  afterEach(async () => {
    await h?.teardown();
    h = undefined;
  });

  async function taskProjectId(taskId: string): Promise<string> {
    const rows = await h!.layer.db
      .select({ projectId: schema.project.tasks.projectId })
      .from(schema.project.tasks)
      .where(eq(schema.project.tasks.id, taskId))
      .limit(1);
    return rows[0]!.projectId;
  }

  function entryRows(taskId: string, projectId: string) {
    return h!.layer.db
      .select()
      .from(schema.project.taskLifecycleEvents)
      .where(and(
        eq(schema.project.taskLifecycleEvents.projectId, projectId),
        eq(schema.project.taskLifecycleEvents.taskId, taskId),
        eq(schema.project.taskLifecycleEvents.eventType, "task:entered-review"),
      ));
  }

  it("records exactly one review-entry event per entry path, with from, to, and the writer", async () => {
    h = await createTaskStoreForTest({ prefix: "review_entry_paths", copyFromGolden: true });

    const paths: EntryPath[] = [
      { label: "dashboard drag / CLI-direct", moveSource: "user" },
      { label: "engine move", moveSource: "engine" },
      { label: "scheduler move", moveSource: "scheduler" },
      { label: "workflow-graph move", moveSource: "engine", workflowMoveSource: "workflow-graph" },
    ];

    for (const path of paths) {
      const task = await h.store.createTask({ description: `entry path: ${path.label}`, column: "in-progress" });
      await h.store.moveTask(task.id, REVIEW, {
        moveSource: path.moveSource,
        workflowMoveSource: path.workflowMoveSource,
        allowDirectInReviewMove: true,
      });

      const projectId = await taskProjectId(task.id);
      const rows = await entryRows(task.id, projectId);
      expect(rows, path.label).toHaveLength(1);

      const [row] = rows;
      expect(row!.eventType).toBe("task:entered-review");
      expect(row!.projectId).toBe(projectId);
      expect(row!.occurredAt).toBeTruthy();
      expect(row!.payload).toMatchObject({
        taskId: task.id,
        previousColumn: "in-progress",
        toColumn: REVIEW,
        actor: path.moveSource,
      });
    }
  });

  it("records one event for a completion handoff and no second event for its idempotent retry", async () => {
    h = await createTaskStoreForTest({ prefix: "review_entry_handoff", copyFromGolden: true });
    const task = await h.store.createTask({ description: "handoff entry", column: "in-progress" });

    const evidence = { reason: "fn_task_done", runId: "run-1", agentId: "agent-1" };
    await h.store.handoffToReview(task.id, { ownerAgentId: "agent-1", evidence });
    const projectId = await taskProjectId(task.id);
    const afterHandoff = await entryRows(task.id, projectId);
    expect(afterHandoff).toHaveLength(1);
    expect(afterHandoff[0]!.payload).toMatchObject({ previousColumn: "in-progress", toColumn: REVIEW });

    await h.store.handoffToReview(task.id, { ownerAgentId: "agent-1", evidence: { ...evidence, runId: "run-2" } });
    expect(await entryRows(task.id, projectId), "a same-column retry is not a new entry").toHaveLength(1);
  });

  it("writes nothing for a non-review transition or a same-column move", async () => {
    h = await createTaskStoreForTest({ prefix: "review_entry_noop", copyFromGolden: true });
    const task = await h.store.createTask({ description: "no-op guard" });
    const projectId = await taskProjectId(task.id);

    await h.store.moveTask(task.id, "in-progress", { moveSource: "engine" });
    expect(await entryRows(task.id, projectId), "implementation progress is not a lane entry").toHaveLength(0);

    await h.store.moveTask(task.id, REVIEW, { moveSource: "engine", allowDirectInReviewMove: true });
    expect(await entryRows(task.id, projectId)).toHaveLength(1);

    await h.store.moveTask(task.id, REVIEW, { moveSource: "engine", allowDirectInReviewMove: true });
    expect(await entryRows(task.id, projectId), "the no-op move must not fabricate a second entry").toHaveLength(1);
  });

  it("rolls the event and the move back together, and accepts no other event type", async () => {
    h = await createTaskStoreForTest({ prefix: "review_entry_atomic", copyFromGolden: true });
    const task = await h.store.createTask({ description: "atomic append", column: "in-progress" });
    const projectId = await taskProjectId(task.id);

    await expect(h.layer.transactionImmediate(async (tx) => {
      await tx.update(schema.project.tasks).set({ column: REVIEW }).where(eq(schema.project.tasks.id, task.id));
      await appendTaskLifecycleEventInTransaction(tx, {
        projectId,
        eventType: "task:entered-review",
        taskId: task.id,
        occurredAt: new Date().toISOString(),
        payload: { taskId: task.id, previousColumn: "in-progress", toColumn: REVIEW, enteredAt: new Date().toISOString(), actor: "engine" },
      });
      throw new Error("__force_rollback__");
    })).rejects.toThrow("__force_rollback__");

    expect(await entryRows(task.id, projectId), "an event cannot survive a rolled-back move").toHaveLength(0);
    const rolledBack = await h.layer.db
      .select({ column: schema.project.tasks.column })
      .from(schema.project.tasks)
      .where(eq(schema.project.tasks.id, task.id))
      .limit(1);
    expect(rolledBack[0]!.column, "a rolled-back event cannot leave the move committed").toBe("in-progress");

    const refused = await h.layer.transactionImmediate(async (tx) => {
      await appendTaskLifecycleEventInTransaction(tx, {
        projectId,
        eventType: "task:review-dispatched" as "task:deleted",
        taskId: task.id,
        occurredAt: new Date().toISOString(),
        payload: {},
      });
    }).then(() => undefined).catch((error: unknown) => error as { message?: string; cause?: { message?: string } });

    expect(refused, "an event type outside the widened CHECK must be refused").toBeTruthy();
    const constraint = await h.layer.db.execute(sql`
      SELECT pg_get_constraintdef(oid) AS def
      FROM pg_constraint
      WHERE conname = 'task_lifecycle_events_type_check'
    `) as unknown as Array<{ def: string }>;
    expect(constraint[0]!.def).toContain("task:deleted");
    expect(constraint[0]!.def).toContain("task:entered-review");
  });
});

// Keep `describe` referenced so the import is not flagged as unused if the
// pgDescribe.skip path is taken in CI (no PG available).
void describe;
/*
FNXC:ReviewLaneDispatch 2026-12-17-14:05 (RUFU-916):
PostgreSQL-level proof for the no-usable-model ledger witness: the store-shaped guarantees this card
inherits from `declineReviewerRunForLane` (keyed on card + this reviewer, closes only the live row this
reviewer owns, refuses an unknown identity, one-way completion, no column write) answered against a real
database — the pure classification side lives in the engine's review-lane-dispatch-sweep.test.ts.
*/
pgTest("reviewer-run no-usable-model witness (PostgreSQL)", () => {
  let h: PgTestHarness | undefined;

  afterEach(async () => {
    await h?.teardown();
    h = undefined;
  });

  const AT = "2026-01-01T00:00:00.000Z";
  const LATER = "2026-01-02T00:00:00.000Z";

  it("witnesses the outage on the live row the reviewer owns and refuses every other shape", async () => {
    h = await createTaskStoreForTest({ prefix: "review_lane_witness", copyFromGolden: true, projectId: "proj-witness" });
    const store = h.store;
    const task = await store.createTask({ description: "witness fixture", column: "in-progress" });

    // No live row: a legitimate absence, refused and silent — the sweep's never-dispatched path owns the card.
    expect(await witnessNoUsableModelReviewerRunFailure(store, {
      taskId: task.id, reviewerAgentId: "agent-reviewer", at: LATER,
    })).toBe(false);

    await openReviewerRunForTask(store, {
      taskId: task.id, boardId: "", reviewerAgentId: "agent-reviewer", reworkRound: 1, at: AT,
    });

    // Unknown reviewer identity (the graph seam can legitimately pass undefined): refuses instead of guessing.
    expect(await witnessNoUsableModelReviewerRunFailure(store, {
      taskId: task.id, reviewerAgentId: null, at: LATER,
    })).toBe(false);
    expect(await witnessNoUsableModelReviewerRunFailure(store, {
      taskId: task.id, reviewerAgentId: undefined, at: LATER,
    })).toBe(false);

    // Another lane owns the live row: refuses, never settles someone else's attempt.
    expect(await witnessNoUsableModelReviewerRunFailure(store, {
      taskId: task.id, reviewerAgentId: "agent-other-lane", at: LATER,
    })).toBe(false);

    // The owning reviewer witnesses: the live row closes failed with the prefixed reason.
    expect(await witnessNoUsableModelReviewerRunFailure(store, {
      taskId: task.id, reviewerAgentId: "agent-reviewer", at: LATER,
    })).toBe(true);

    const rows = await listReviewerRunsForTask(store, task.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("failed");
    expect(rows[0]!.completedAt).toBe(LATER);
    expect(isNoUsableModelReviewerRun(rows[0]!)).toBe(true);
    expect(rows[0]!.failureReasons![0]).toContain(REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX);
    expect(rows[0]!.failureReasons![0]).toContain(NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL);
    // The witness carries the CLASS, never the candidates: no model identifier enters the row.
    const serialized = JSON.stringify(rows[0]!.failureReasons);
    expect(serialized).not.toContain("oc/");
    expect(serialized).not.toContain("Model is unavailable");

    // One-way completion: the row has left the running state, so a second witness refuses.
    expect(await witnessNoUsableModelReviewerRunFailure(store, {
      taskId: task.id, reviewerAgentId: "agent-reviewer", at: LATER,
    })).toBe(false);
  });

  it("keeps the engine-loss witness family intact beside the new prefix", async () => {
    h = await createTaskStoreForTest({ prefix: "review_lane_witness_family", copyFromGolden: true, projectId: "proj-witness-family" });
    const store = h.store;
    const task = await store.createTask({ description: "family fixture", column: "in-progress" });

    await openReviewerRunForTask(store, {
      taskId: task.id, boardId: "", reviewerAgentId: "agent-reviewer", reworkRound: 1, at: AT,
    });
    // The no-usable-model witness must not touch a row another cause already closed.
    const liveId = (await findLiveReviewerRunForTask(store, task.id))!.id;
    await completeReviewerRunForTask(store, {
      taskId: task.id,
      id: liveId,
      status: "failed",
      at: LATER,
      failureReasons: ["engine-lost: no live session behind the attempt at reconcile"],
    });

    expect(await witnessNoUsableModelReviewerRunFailure(store, {
      taskId: task.id, reviewerAgentId: "agent-reviewer", at: LATER,
    })).toBe(false);

    const rows = await listReviewerRunsForTask(store, task.id);
    expect(rows).toHaveLength(1);
    expect(isEngineLossReviewerRun(rows[0]!)).toBe(true);
    expect(isNoUsableModelReviewerRun(rows[0]!)).toBe(false);
    expect(rows[0]!.failureReasons).toEqual(["engine-lost: no live session behind the attempt at reconcile"]);
  });
});