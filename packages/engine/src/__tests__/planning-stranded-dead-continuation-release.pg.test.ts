/*
FNXC:DeadPlanContinuationRetry 2026-12-03-15:45 (RUFU-1255, `## Symptom Verification` on real rows):
The reported shape, replayed against PostgreSQL rather than against a fixture object, because every
part of this defect is a TABLE-MISMATCH defect: the planner's death is written on
`project.workflow_work_items` (`state='failed'`, `last_error='planning-session-ended-before-completion'`)
while the task row stays `status NULL` + `error NULL`. A unit test could pass that assertion against a
fake whose reader returns what the test handed it; only a real store proves that (a) the reader reaches
the row with its `kinds: ["task"]` filter, (b) the mapper's widened `state` still satisfies the
structural predicate, and (c) the re-arm patch survives the store's own write path.

Measured by the operator on 2026-12-03: 41 cards in one project and 129 board-wide sat in this shape,
the oldest authored 2026-09-29, and `fn task retry RUFU-1253` answered
"is not in a retryable state (status: none)" on all four surfaces while no sweep had a claimant.

Claims asserted here, in the order the spec states them:
  (a) the verdict for the exact shape is `{ kind: "planning-stranded", via: "dead-plan-continuation" }`;
  (b) the store-level re-arm writes `status: "needs-replan"` and leaves `column`, `steps`, `worktree`,
      `branch` and the `PROMPT.md` BYTES on disk untouched;
  (c) re-running the shape query finds one FEWER card in the shape, so the population is provably reduced
      and at least one card is genuinely released into planning (its status is the signal triage consumes).

Three fail-closed arms ride along because the same table makes them cheap and honest: a row whose lease
is still held, a `running` row carrying the marker, and a `status: "planning"` card each refuse against
REAL stored rows — the RUFU-299 / RUFU-470 liveness direction, which is the half a too-wide admission
would break.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
  buildManualRetryResetPatch,
  buildPlanningStrandedRetryPatch,
  classifyPlanningStrandedRetry,
  describePlanningStrandedRetryAdmission,
  readTaskPlanningContinuations,
  resolveWorkflowIrForTask,
  type Task,
  type TaskStore,
} from "@fusion/core";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

/** The specification the dead planner had already written — the bytes the re-arm must not disturb. */
const SPEC_BODY = "# Task: Repair the lockfile drift\n\n## Steps\n\n- [ ] Step 0: Preflight\n- [ ] Step 1: Reproduce\n";

/** A dead `plan` task continuation: exactly what triage's planning `finally` leaves behind. */
const DEAD_PLAN_ROW = {
  kind: "task" as const,
  nodeId: "plan",
  state: "failed" as const,
  lastError: PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
};

pgTest("planning-stranded dead-plan-continuation release (PostgreSQL, RUFU-1255)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_dead_plan_cont",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /**
   * Seed the reported card: planning lane, no status, no error, no step list, no gate results, a worktree
   * and branch to lose, and a `PROMPT.md` on disk. The task-row fields are written with one raw UPDATE
   * because `createTask` legitimately stamps its own intake state — this is the shape the operator measured
   * (`status NULL` + `error NULL`), not the shape a fresh card is born in.
   */
  async function seedDeadPlanCard(store: TaskStore, label: string): Promise<Task> {
    const created = await store.createTask({ description: `Dead planner fixture: ${label}` });
    await h.adminSql()`UPDATE project.tasks
       SET "column" = 'todo',
           status = NULL,
           error = NULL,
           steps = '[]'::jsonb,
           workflow_step_results = '[]'::jsonb,
           worktree = ${`.fusion/worktrees/fusion-${created.id.toLowerCase()}`},
           branch = ${`fusion/${created.id.toLowerCase()}`}
     WHERE id = ${created.id}`;
    // A direct row write bypasses the store's cache invalidation; without this the next read is the fixture
    // from before the UPDATE and every assertion below would measure a cached fiction.
    (store as unknown as { taskCache?: Map<string, unknown> }).taskCache?.delete(created.id);

    const promptDir = join(store.tasksDir, created.id);
    await mkdir(promptDir, { recursive: true });
    await writeFile(join(promptDir, "PROMPT.md"), SPEC_BODY, "utf8");

    const seeded = await store.getTask(created.id);
    expect(seeded, `fixture ${label} must exist`).toBeTruthy();
    expect(seeded!.column).toBe("todo");
    expect(seeded!.status ?? null).toBeNull();
    expect(seeded!.error ?? null).toBeNull();
    return seeded!;
  }

  async function seedContinuation(store: TaskStore, taskId: string, row: Record<string, unknown>): Promise<void> {
    await store.upsertWorkflowWorkItem({
      id: `wki-${taskId}-${String(row.nodeId ?? "plan")}-${String(row.state ?? "failed")}-${String(row.leaseOwner ?? "none")}`,
      runId: `run-${taskId}`,
      taskId,
      nodeId: "plan",
      kind: "task",
      state: "failed",
      leaseOwner: null,
      leaseExpiresAt: null,
      ...row,
    } as never);
  }

  /**
   * The operator's shape query, stated in SQL so the population count is measured independently of the
   * predicate under test: `todo` + a status that names no lane + a `kind: "task"` planning-node row that
   * is `failed`, unleased, and carries the marker. `column` is a reserved word, hence the quotes.
   */
  async function shapeQuery(): Promise<string[]> {
    const rows = await h.adminSql()`SELECT t.id AS id
      FROM project.tasks t
      WHERE t."column" = 'todo'
        AND t.status IS NULL
        AND EXISTS (
          SELECT 1 FROM project.workflow_work_items w
          WHERE w.task_id = t.id
            AND w.kind = 'task'
            AND w.node_id = 'plan'
            AND w.state = 'failed'
            AND w.lease_owner IS NULL
            AND w.lease_expires_at IS NULL
            AND w.last_error = ${PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER}
        )
      ORDER BY t.id`;
    return (rows as Array<{ id: string }>).map((row) => row.id);
  }

  /** The re-arm exactly as the four shipped surfaces compose it — no local variant of the patch. */
  async function pressRetry(store: TaskStore, task: Task): Promise<{ via: string; after: Task | null }> {
    const ir = await resolveWorkflowIrForTask(store, task.id);
    expect(ir, "the card's workflow must resolve, or the classifier refuses for a different reason").toBeTruthy();
    const feed = await readTaskPlanningContinuations(store, task.id);
    const verdict = classifyPlanningStrandedRetry({ task, ir, planContinuations: feed });
    expect(verdict.kind).toBe("planning-stranded");
    if (verdict.kind !== "planning-stranded") throw new Error(`unreachable: ${JSON.stringify(verdict)}`);

    await store.updateTask(task.id, {
      ...buildManualRetryResetPatch({ resetMergeRetries: true }),
      ...buildPlanningStrandedRetryPatch(task),
    });
    // The same History sentence the CLI/board/chat surfaces write, each with its own transport prefix.
    await store.logEntry(
      task.id,
      `Retry requested from CLI (${describePlanningStrandedRetryAdmission(verdict.via, task.column)}; re-armed to needs-replan - the card did not move and its specification, steps, worktree and branch are untouched)`,
    );
    return { via: verdict.via, after: await store.getTask(task.id) };
  }

  it("re-arms the reported card and leaves its lane, steps, worktree, branch and PROMPT.md bytes untouched", async () => {
    const store = h.store();
    const task = await seedDeadPlanCard(store, "claim a+b");
    await seedContinuation(store, task.id, DEAD_PLAN_ROW);
    const promptPath = join(store.tasksDir, task.id, "PROMPT.md");

    const { via, after } = await pressRetry(store, task);

    // (a) the third proof, named as its own family rather than folded into the old two.
    expect(via).toBe("dead-plan-continuation");
    // (b) the non-destructive half of the promise, field by field.
    expect(after?.status).toBe("needs-replan");
    expect(after?.column).toBe(task.column);
    expect(after?.steps ?? []).toEqual([]);
    expect(after?.workflowStepResults ?? []).toEqual([]);
    expect(after?.worktree).toBe(task.worktree);
    expect(after?.branch).toBe(task.branch);
    // (b, on disk) the spec survives the re-arm. This is the branch distinction no status patch can show:
    // on the board route the destructive restart ALSO answers 200 and ALSO stamps needs-replan.
    expect(await readFile(promptPath, "utf8")).toBe(SPEC_BODY);

    const logged = (after?.log ?? []).map((entry) => String(entry.action ?? "")).join("\n");
    expect(logged).toContain("planning session ended before the plan completed in todo");
    // Nothing on this card ever exhausted; a History line saying so is a fabricated verdict (RUFU-1050's class).
    expect(logged).not.toMatch(/exhausted/i);
  });

  it("releases exactly one card out of the shape population and leaves its sibling waiting", async () => {
    const store = h.store();
    const first = await seedDeadPlanCard(store, "population first");
    const second = await seedDeadPlanCard(store, "population second");
    await seedContinuation(store, first.id, DEAD_PLAN_ROW);
    await seedContinuation(store, second.id, DEAD_PLAN_ROW);

    // (c) before: both cards are in the operator's shape.
    const before = await shapeQuery();
    expect(before).toEqual(expect.arrayContaining([first.id, second.id]));
    expect(before).toHaveLength(2);

    const { after } = await pressRetry(store, first);

    // (c) after: one FEWER card answers the shape query, and it is the one Retry touched.
    const remaining = await shapeQuery();
    expect(remaining).toHaveLength(1);
    expect(remaining).toEqual([second.id]);
    // The released card is genuinely awaiting planning: needs-replan is the signal triage's todo
    // rediscovery and the surgical-revision seed consume, and no other field was invented for it.
    expect(after?.status).toBe("needs-replan");
    expect(after?.error ?? null).toBeNull();
    // The sibling keeps its dead row and its NULL status — Retry is per-card, never a bulk sweep.
    const sibling = await store.getTask(second.id);
    expect(sibling?.status ?? null).toBeNull();
    expect(await readFile(join(store.tasksDir, second.id, "PROMPT.md"), "utf8")).toBe(SPEC_BODY);
  });

  it.each([
    {
      name: "a still-leased row (a live planner owns the attempt)",
      row: { ...DEAD_PLAN_ROW, leaseOwner: "planner-session-live", leaseExpiresAt: "2099-01-01T00:00:00.000Z" },
    },
    {
      name: "a running row carrying the same marker (a successor attempt is under way)",
      row: { ...DEAD_PLAN_ROW, state: "running" },
    },
  ])("refuses fail-closed against $name", async ({ row }) => {
    const store = h.store();
    const task = await seedDeadPlanCard(store, row.leaseOwner ? "leased row" : "running row");
    await seedContinuation(store, task.id, row);

    const ir = await resolveWorkflowIrForTask(store, task.id);
    const feed = await readTaskPlanningContinuations(store, task.id);
    // The feed is real, so the refusal must name the proof family that was measured and did not qualify —
    // not the older "no exhaustion evidence" literal, which would hide this class inside that one.
    expect(feed?.length ?? 0).toBeGreaterThan(0);
    expect(classifyPlanningStrandedRetry({ task, ir, planContinuations: feed })).toEqual({
      kind: "not-planning-stranded",
      reason: "no-dead-plan-continuation-evidence",
    });

    const untouched = await store.getTask(task.id);
    expect(untouched?.status ?? null).toBeNull();
    expect(await readFile(join(store.tasksDir, task.id, "PROMPT.md"), "utf8")).toBe(SPEC_BODY);
    // The stored row is exactly what it was: a refusal writes no lease, no state, no error.
    const [stored] = await store.listWorkflowWorkItemsForTask(task.id, { kinds: ["task"] });
    expect(stored).toMatchObject({
      state: row.state,
      leaseOwner: row.leaseOwner ?? null,
      leaseExpiresAt: row.leaseExpiresAt ?? null,
      lastError: PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
    });
    // And the card is NOT in the operator's population: the shape asks for an unleased `failed` row, so a
    // card with a live planner never counted toward the 41 — the query is not a blanket "any plan row" count.
    expect(await shapeQuery()).toEqual([]);
  });

  it("refuses a card whose status names a lane, even with a dead plan row stored beside it", async () => {
    /*
    The RUFU-575 code-review P0, measured on real rows: the dead row is the CONJUNCTION's second half, not
    an admission of its own, and the two refusals it produces are different facts.
    - `planning` is the planner's own live claim (RUFU-299 / RUFU-470) and is not a stranded status at all,
      so the STATUS leg answers: the lane owns this card.
    - `queued` IS a stranded status, so the card walks past the status leg and the EVIDENCE leg answers, and
      because a feed was measured it names the family that was measured — the classifier must not borrow the
      older literal, or the new class hides inside it.
    Neither is an admission, which is what widening `statusIsStrandedPlanningStatus` to NULL would cause.
    */
    const expectations: Array<{ status: string; reason: string }> = [
      { status: "planning", reason: "status-owned-by-another-lane" },
      { status: "queued", reason: "no-dead-plan-continuation-evidence" },
    ];
    const store = h.store();
    for (const { status, reason } of expectations) {
      const task = await seedDeadPlanCard(store, `status ${status}`);
      await h.adminSql()`UPDATE project.tasks SET status = ${status} WHERE id = ${task.id}`;
      (store as unknown as { taskCache?: Map<string, unknown> }).taskCache?.delete(task.id);
      await seedContinuation(store, task.id, DEAD_PLAN_ROW);

      const live = (await store.getTask(task.id))!;
      expect(live.status).toBe(status);
      const ir = await resolveWorkflowIrForTask(store, task.id);
      const feed = await readTaskPlanningContinuations(store, task.id);
      expect(classifyPlanningStrandedRetry({ task: live, ir, planContinuations: feed }), status)
        .toEqual({ kind: "not-planning-stranded", reason });
      expect((await store.getTask(task.id))?.status).toBe(status);
      expect(await readFile(join(store.tasksDir, task.id, "PROMPT.md"), "utf8")).toBe(SPEC_BODY);
    }
  });

  it("reports the feed as unmeasured when the store exposes no continuation reader", async () => {
    /*
    Fail-closed at the READ, not at the verdict. A surface holding a store (or fake) without
    `listWorkflowWorkItemsForTask` must keep answering exactly as it did before this class existed —
    `undefined`, never `[]`, because a surface that read nothing may not claim a measured negative. For this
    status-NULL card that pre-change answer is the STATUS refusal, unchanged byte-for-byte: the new leg adds
    nothing to a card whose rows nobody read.
    */
    const store = h.store();
    const task = await seedDeadPlanCard(store, "no reader");
    await seedContinuation(store, task.id, DEAD_PLAN_ROW);

    const blind = { getTask: store.getTask.bind(store) } as unknown as Parameters<typeof readTaskPlanningContinuations>[0];
    expect(await readTaskPlanningContinuations(blind, task.id)).toBeUndefined();

    const ir = await resolveWorkflowIrForTask(store, task.id);
    expect(classifyPlanningStrandedRetry({ task, ir, planContinuations: await readTaskPlanningContinuations(blind, task.id) }))
      .toEqual({ kind: "not-planning-stranded", reason: "status-owned-by-another-lane" });
    // A throwing reader is the same fact: not measured. It must not become an admission or a crash.
    const hostile = {
      listWorkflowWorkItemsForTask: async () => { throw new Error("connection refused"); },
    } as unknown as Parameters<typeof readTaskPlanningContinuations>[0];
    expect(await readTaskPlanningContinuations(hostile, task.id)).toBeUndefined();
  });
});
