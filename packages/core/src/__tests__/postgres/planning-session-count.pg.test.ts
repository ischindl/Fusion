/*
FNXC:PlanningSessionCountPausedType 2026-12-12-16:36 (RUFU-1440 hotfix):
Regression pin for the production failure measured 2026-12-12T16:2xZ after the RUFU-1440/1441
deploy: `countRunningPlanningSessions` queried `t.paused IS NOT TRUE` while `tasks.paused` is an
INTEGER flag column, so PostgreSQL raised `argument of IS NOT TRUE must be type boolean, not type
integer` and EVERY consumer took its fail-open arm — the dashboard published
`planningSessionsRunning: null` (the footer went blind to the planning front), triage fell back to
the persisted status loop, and the drain fence counted 0, so the planning cap bound nothing.

This is a pg-backed test on purpose. The defect is a storage-level type mismatch: the unit suite
fakes `store.asyncLayer` and never executes SQL, so only a real database can prove the predicate
runs and excludes the paused row with integer semantics. Every case below plants rows through the
shared harness and asserts the COUNT the two production consumers (triage admission and the
dashboard stats route) actually read.

Surface enumeration (FN-5893): the four built-in planning nodes, multi-WI dedupe per task, the
integer paused flag (both 0 and NULL), soft delete, non-planning nodes, non-running states, and
cross-project isolation — the same population both consumers rely on.
*/

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import * as schema from "../../postgres/schema/index.js";
import { countRunningPlanningSessions, listRunningPlanningSessionTaskIds } from "../../task-store/planning-session-count.js";
import type { Task, WorkflowWorkItemState } from "../../types.js";

const OWN_PROJECT = "proj_planning_session_count";
const PROJECT_B = "proj_planning_session_count_foreign";

pgDescribe("countRunningPlanningSessions", () => {
  /*
  A BOUND projectId is required: the function reads `layer.projectId` and answers 0 when absent,
  and the project_id predicate is what makes the cross-project case a real assertion.
  */
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_planning_session_count",
    projectId: OWN_PROJECT,
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** Plant a running (or given-state) work item on a node for an existing own-project task. */
  const plantWi = async (
    taskId: string,
    nodeId: string,
    state: WorkflowWorkItemState = "running",
  ): Promise<void> => {
    await h.store().upsertWorkflowWorkItem({
      runId: `${taskId}:run:${nodeId}`,
      taskId,
      nodeId,
      kind: "task",
      state,
    });
  };

  it("counts one live planning session per distinct task across all four built-in planning nodes", async () => {
    const nodes = ["parse", "plan", "plan-review", "plan-replan"] as const;
    for (const nodeId of nodes) {
      const task = await h.createTestTask();
      await plantWi(task.id, nodeId);
    }
    expect(await countRunningPlanningSessions(h.store())).toBe(4);
  });

  it("counts a task once when it carries a running planning item plus a historical one", async () => {
    // The unique index `idx_workflow_work_items_one_active_task_continuation` permits ONE active
    // task-kind continuation per task, so "two running rows on one task" is unplantable through the
    // store seam — the distinct-task_id counting is defense in depth for historical row shapes.
    // The plantable equivalent: a running planning row + a terminal one on another planning node.
    const task = await h.createTestTask();
    await plantWi(task.id, "plan");
    await plantWi(task.id, "plan-review", "succeeded");
    expect(await countRunningPlanningSessions(h.store())).toBe(1);
  });

  it("excludes a paused task with the INTEGER flag semantics (paused=1), and counts paused=0/NULL", async () => {
    // The regression itself: the old `IS NOT TRUE` predicate RAISED on this integer column.
    const paused = await h.createTestTask();
    await plantWi(paused.id, "plan");
    await h.adminDb()
      .update(schema.project.tasks)
      .set({ paused: 1 })
      .where(eq(schema.project.tasks.id, paused.id));

    const unpaused = await h.createTestTask();
    await plantWi(unpaused.id, "plan");
    // createTestTask leaves paused at its column default; assert the counted row is NOT the paused one.
    expect(await countRunningPlanningSessions(h.store())).toBe(1);

    // An explicit paused=0 row must count (the predicate is `<> 1`, never a truthiness guess).
    await h.adminDb()
      .update(schema.project.tasks)
      .set({ paused: 0 })
      .where(eq(schema.project.tasks.id, unpaused.id));
    expect(await countRunningPlanningSessions(h.store())).toBe(1);
  });

  it("excludes a soft-deleted task that still carries a running planning work item", async () => {
    const deleted = await h.createTestTask();
    await plantWi(deleted.id, "plan");
    const now = new Date().toISOString();
    await h.adminDb()
      .update(schema.project.tasks)
      .set({ deletedAt: now })
      .where(eq(schema.project.tasks.id, deleted.id));
    expect(await countRunningPlanningSessions(h.store())).toBe(0);
  });

  it("excludes running work items on non-planning nodes", async () => {
    const exec = await h.createTestTask();
    await plantWi(exec.id, "step-execute");
    const review = await h.createTestTask();
    await plantWi(review.id, "code-review");
    expect(await countRunningPlanningSessions(h.store())).toBe(0);
  });

  it("excludes work items whose state is not running", async () => {
    for (const state of ["held", "runnable", "succeeded"] as const) {
      const task = await h.createTestTask();
      await plantWi(task.id, "plan", state);
    }
    expect(await countRunningPlanningSessions(h.store())).toBe(0);
  });

  it("ignores another project's planning sessions", async () => {
    const now = new Date().toISOString();
    await h.adminDb().insert(schema.project.tasks).values({
      projectId: PROJECT_B,
      id: "PLANNING-SESSION-FOREIGN",
      title: "foreign planning task",
      description: "RUFU-1440 hotfix cross-project fixture",
      column: "todo",
      createdAt: now,
      updatedAt: now,
    });
    await h.adminDb().insert(schema.project.workflowWorkItems).values({
      projectId: PROJECT_B,
      id: "PLANNING-SESSION-FOREIGN-item",
      runId: "PLANNING-SESSION-FOREIGN:run:plan",
      taskId: "PLANNING-SESSION-FOREIGN",
      nodeId: "plan",
      kind: "task",
      state: "running",
      createdAt: now,
      updatedAt: now,
    });
    expect(await countRunningPlanningSessions(h.store())).toBe(0);
  });

  it("counts zero on an empty board without throwing", async () => {
    expect(await countRunningPlanningSessions(h.store())).toBe(0);
  });
});

/*
FNXC:PlanningSessionGlow 2026-12-12-18:20 (RUFU-1445):
The glow-set companion. Same population, same exclusions, ids instead of a count — the board outlines
exactly the cards the footer numerator counts. The cases mirror the count suite's load-bearing
convergent surfaces (four nodes, dedupe, integer paused flag, soft delete, empty board) and add the
agreement assertion that makes the route's derived count identical by construction.
*/
pgDescribe("listRunningPlanningSessionTaskIds", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_planning_session_ids",
    projectId: OWN_PROJECT,
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const plantWi = async (
    taskId: string,
    nodeId: string,
    state: WorkflowWorkItemState = "running",
  ): Promise<void> => {
    await h.store().upsertWorkflowWorkItem({
      runId: `${taskId}:run:${nodeId}`,
      taskId,
      nodeId,
      kind: "task",
      state,
    });
  };

  it("lists one sorted id per distinct live planning session across the four built-in nodes", async () => {
    const nodes = ["parse", "plan", "plan-review", "plan-replan"] as const;
    const ids: string[] = [];
    for (const nodeId of nodes) {
      const task = await h.createTestTask();
      await plantWi(task.id, nodeId);
      ids.push(task.id);
    }
    const listed = await listRunningPlanningSessionTaskIds(h.store());
    expect([...listed].sort()).toEqual([...ids].sort());
    expect(listed).toEqual([...listed].sort()); // sorted at the seam
  });

  it("agrees with the count on the same planted population (the route derives one from the other)", async () => {
    for (let i = 0; i < 3; i++) {
      const task = await h.createTestTask();
      await plantWi(task.id, "plan");
    }
    const task4 = await h.createTestTask();
    await plantWi(task4.id, "plan");
    await plantWi(task4.id, "plan-review", "succeeded"); // terminal twin does not double-list
    expect(await listRunningPlanningSessionTaskIds(h.store())).toHaveLength(
      await countRunningPlanningSessions(h.store()),
    );
  });

  it("excludes paused (integer flag) and soft-deleted tasks exactly as the count does", async () => {
    const paused = await h.createTestTask();
    await plantWi(paused.id, "plan");
    await h.adminDb()
      .update(schema.project.tasks)
      .set({ paused: 1 })
      .where(eq(schema.project.tasks.id, paused.id));
    const deleted = await h.createTestTask();
    await plantWi(deleted.id, "plan");
    await h.adminDb()
      .update(schema.project.tasks)
      .set({ deletedAt: new Date().toISOString() })
      .where(eq(schema.project.tasks.id, deleted.id));
    const live = await h.createTestTask();
    await plantWi(live.id, "plan");
    expect(await listRunningPlanningSessionTaskIds(h.store())).toEqual([live.id]);
  });

  it("excludes non-planning nodes and non-running states", async () => {
    const exec = await h.createTestTask();
    await plantWi(exec.id, "step-execute");
    const held = await h.createTestTask();
    await plantWi(held.id, "plan", "held");
    expect(await listRunningPlanningSessionTaskIds(h.store())).toEqual([]);
  });

  it("returns an empty list on an empty board without throwing", async () => {
    expect(await listRunningPlanningSessionTaskIds(h.store())).toEqual([]);
  });
});
