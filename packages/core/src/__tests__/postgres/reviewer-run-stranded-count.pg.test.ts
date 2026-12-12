/**
 * FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
 * PostgreSQL-backed proof that the count readers share the sweep's OWN candidate predicate: on identical
 * seeded data `countStrandedLiveReviewerRuns` equals `listStrandedLiveReviewerRuns(...).length`, and the
 * per-card grouped read sums to the same number. The exclusions the sweep's WHERE clause carries - invalidated,
 * completed/terminal, younger-than-floor, and other-project rows - are asserted absent from BOTH readers, so
 * the metric can never claim a population the sweep does not select. The pure close-class surfaces are covered
 * in `task-store/__tests__/reviewer-run-checkout-class.test.ts`; only a real database can answer the SQL shape.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { sql } from "drizzle-orm";
import { pgDescribe, createSharedPgTaskStoreTestHarness, type SharedPgTaskStoreHarness } from "../../__test-utils__/pg-test-harness.js";
import {
  completeReviewerRunForTask,
  countStrandedLiveReviewerRuns,
  countStrandedLiveReviewerRunsByTask,
  invalidateReviewerRunsForTask,
  listStrandedLiveReviewerRuns,
  openReviewerRunForTask,
  type TaskStore,
} from "../../task-store/reviewer-run-ledger.js";

const pgTest = pgDescribe;

const HOUR = 60 * 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

pgTest("stranded reviewer-run count readers (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_stranded_count",
    // The ledger refuses an unbound data layer on purpose; bind like the sibling reviewer-run PG tests.
    projectId: "proj-stranded-count",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  async function openAttempt(store: TaskStore, taskId: string, round: number, at: string) {
    const opened = await openReviewerRunForTask(store, {
      taskId,
      boardId: "",
      reviewerAgentId: "agent-reviewer",
      reworkRound: round,
      at,
    });
    expect(opened.created).toBe(true);
    return opened.id as string;
  }

  /** One live stranded row in a project OTHER than the harness's, written through the same data layer. */
  async function seedForeignProjectRow(store: TaskStore, at: string) {
    const layer = store.getAsyncLayer?.();
    expect(layer).toBeTruthy();
    await layer!.transactionImmediate(async (tx) => {
      await tx.execute(sql`
        INSERT INTO project.task_reviewer_runs
          (project_id, id, task_id, board_id, status, rework_round, reviewer_agent_id, started_at, created_at, updated_at,
           claim_run_id, lease_owner, lease_expires_at)
        VALUES
          ('proj-stranded-count-foreign', 'revrun_foreign_r0', 'FOREIGN-1', '', 'running', 0,
           'agent-reviewer', ${at}, ${at}, ${at},
           NULL, 'agent-reviewer', ${at})
      `);
    });
  }

  it("counts exactly the rows the shipped list selects, on identical seeded data", async () => {
    const store = h.store();
    const now = Date.now();
    const old = iso(now - 2 * HOUR);

    const taskA = await store.createTask({ title: "Candidate A", description: "stranded count" });
    const taskB = await store.createTask({ title: "Candidate B", description: "stranded count" });
    const taskC = await store.createTask({ title: "Invalidated C", description: "stranded count" });
    const taskD = await store.createTask({ title: "Young D", description: "stranded count" });

    // A: one candidate.
    await openAttempt(store, taskA.id, 1, old);
    // B: a completed attempt (excluded) plus one live candidate opened after it.
    const bFirst = await openAttempt(store, taskB.id, 1, old);
    await completeReviewerRunForTask(store, {
      taskId: taskB.id, id: bFirst, status: "approve", at: iso(now - HOUR), summary: "landed",
    });
    await openAttempt(store, taskB.id, 2, old);
    // C: invalidated (excluded).
    const cRow = await openAttempt(store, taskC.id, 1, old);
    await invalidateReviewerRunsForTask(store, taskC.id, iso(now - 30 * 60_000), "superseded");
    expect(cRow).toBeTruthy();
    // D: younger than the floor (excluded).
    await openAttempt(store, taskD.id, 1, iso(now - 60_000));
    // A foreign project's row is invisible to this project's readers.
    await seedForeignProjectRow(store, old);

    const listed = await listStrandedLiveReviewerRuns(store, { limit: 500 });
    const counted = await countStrandedLiveReviewerRuns(store);
    const byTask = await countStrandedLiveReviewerRunsByTask(store);

    expect(listed.map((row) => row.taskId).sort()).toEqual([taskA.id, taskB.id].sort());
    expect(counted).toBe(listed.length);
    expect(counted).toBe(2);
    // The grouped read sums to the same number and is keyed per card.
    expect(Object.values(byTask).reduce((sum, n) => sum + n, 0)).toBe(counted);
    expect(byTask[taskA.id]).toBe(1);
    expect(byTask[taskB.id]).toBe(1);
    expect(byTask[taskC.id]).toBeUndefined();
    expect(byTask[taskD.id]).toBeUndefined();
  });

  it("reports zero when nothing is past the floor", async () => {
    const store = h.store();
    expect(await countStrandedLiveReviewerRuns(store)).toBe(0);
    expect(await countStrandedLiveReviewerRunsByTask(store)).toEqual({});
    expect(await listStrandedLiveReviewerRuns(store, { limit: 500 })).toEqual([]);
  });
});