/**
 * FNXC:ReviewDispatchBudgetEpoch 2026-11-28-13:10 (RUFU-532):
 * PostgreSQL-backed proof for the one statement this card added: a REASONED invalidation writes its marker into
 * `failure_reasons` WITHOUT discarding the reasons a row already carried. The pure classification side is covered in
 * the engine's `review-lane-dispatch-sweep.test.ts`; only a real database can answer the two things the merge
 * actually risks — that an existing readable reason survives the write, and that a plain (unreasoned) supersession
 * stays invisible to the budget, which is what keeps `maxAttempts` live on the re-dispatch path.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import { pgDescribe, createSharedPgTaskStoreTestHarness, type SharedPgTaskStoreHarness } from "../../__test-utils__/pg-test-harness.js";
import {
  completeReviewerRunForTask,
  invalidateReviewerRunsForTask,
  isOperatorEpochClosedReviewerRun,
  listReviewerRunsForTask,
  openReviewerRunForTask,
  REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX,
} from "../../task-store/reviewer-run-ledger.js";

const pgTest = pgDescribe;

const AT = "2026-01-01T00:00:00.000Z";
const LATER = "2026-01-02T00:00:00.000Z";
const EPOCH_REASON = `${REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX} review restart in in-review (review)`;

pgTest("reviewer-run operator epoch close (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_reviewer_epoch",
    // The ledger refuses an unbound data layer on purpose; the shared harness defaults to the project-agnostic one.
    projectId: "proj-reviewer-epoch",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  async function openAttempt(store: ReturnType<SharedPgTaskStoreHarness["store"]>, taskId: string, round: number) {
    const opened = await openReviewerRunForTask(store, {
      taskId,
      boardId: "",
      reviewerAgentId: "agent-reviewer",
      reworkRound: round,
      at: AT,
    });
    expect(opened.created).toBe(true);
    expect(opened.id).not.toBeNull();
    return opened.id as string;
  }

  it("merges the epoch marker beside the attempt's own recorded reason", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Epoch fixture", description: "review budget epoch" });

    const first = await openAttempt(store, task.id, 1);
    await completeReviewerRunForTask(store, {
      taskId: task.id,
      id: first,
      status: "failed",
      at: AT,
      failureReasons: ["dispatch-failed: reviewer agent unavailable"],
    });
    await openAttempt(store, task.id, 2);

    const retired = await invalidateReviewerRunsForTask(store, task.id, LATER, EPOCH_REASON);
    expect(retired).toBe(2);

    const rows = await listReviewerRunsForTask(store, task.id);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.invalidatedAt).toBe(LATER);
      expect(isOperatorEpochClosedReviewerRun(row)).toBe(true);
    }
    // The pre-existing reason survives: an epoch close explains the retirement, it does not erase the failure.
    expect(rows[0].failureReasons).toContain("dispatch-failed: reviewer agent unavailable");
    expect(rows[0].failureReasons).toContain(EPOCH_REASON);
  });

  it("is a single epoch: a second reasoned invalidation retires nothing and duplicates no marker", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Epoch idempotence", description: "review budget epoch" });
    await openAttempt(store, task.id, 1);

    expect(await invalidateReviewerRunsForTask(store, task.id, AT, EPOCH_REASON)).toBe(1);
    expect(await invalidateReviewerRunsForTask(store, task.id, LATER, EPOCH_REASON)).toBe(0);

    const [row] = await listReviewerRunsForTask(store, task.id);
    expect(row.failureReasons?.filter((reason) => reason === EPOCH_REASON)).toHaveLength(1);
  });

  it("keeps a plain supersession silent to the budget", async () => {
    const store = h.store();
    const task = await store.createTask({ title: "Supersession stays counted", description: "review budget epoch" });
    const row = await openAttempt(store, task.id, 1);
    await completeReviewerRunForTask(store, {
      taskId: task.id,
      id: row,
      status: "failed",
      at: AT,
      failureReasons: ["dispatch-failed: reviewer agent unavailable"],
    });

    const retired = await invalidateReviewerRunsForTask(store, task.id, LATER);
    expect(retired).toBe(1);

    const [after] = await listReviewerRunsForTask(store, task.id);
    expect(after.invalidatedAt).toBe(LATER);
    // No marker, so the attempt still counts against `maxAttempts` — exempting supersession generally is what
    // would make the anti-loop budget inert (RUFU-381's polarity).
    expect(isOperatorEpochClosedReviewerRun(after)).toBe(false);
  });
});

void describe("reviewer-run epoch classification is keyed on both facts", () => {
  it("does not read a marker without an invalidation as an epoch close", () => {
    expect(isOperatorEpochClosedReviewerRun({
      invalidatedAt: null,
      failureReasons: [EPOCH_REASON],
    })).toBe(false);
  });

  it("does not read an invalidation without the marker as an epoch close", () => {
    expect(isOperatorEpochClosedReviewerRun({
      invalidatedAt: AT,
      failureReasons: ["dispatch-failed: reviewer agent unavailable"],
    })).toBe(false);
  });
});
