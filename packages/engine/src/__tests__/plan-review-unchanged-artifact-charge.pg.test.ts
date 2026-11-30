import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { computePlanApprovalFingerprint, upsertWorkflowStepResult, type Task, type WorkflowStepResult } from "@fusion/core";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";
import { nextPlanReviewAttemptCount } from "../plan-review-feedback-history.js";

/*
FNXC:PlanReviewArtifactIdentity 2026-11-21-19:21 (RUFU-954):
`@fusion/core`'s `plan-review-artifact-fingerprint-roundtrip.pg.test.ts` already proves the FIELD
survives the durable layer. This file proves the thing that actually decides a card's fate:
the BILLING DECISION computed from bytes that came back out of PostgreSQL, through the same
`nextPlanReviewAttemptCount` the single production caller invokes.

The distinction is not academic. The charge guard reads its predecessor out of `priorAttempts`, and
`priorAttempts` is produced by `upsertWorkflowStepResult` and narrowed by `toSnapshot`. If the
durable layer or that narrowing ever dropped the identity, every comparison would become "unknown",
which the predicate deliberately CHARGES — so the failure is invisible as a crash and visible only
as the ceiling quietly climbing again, which is the exact defect this card exists to close. An
in-memory fake that echoes the object it was handed cannot observe either half of that.
*/

const pgTest = pgDescribe;

const PLAN_REVIEW = "plan-review";
const PLAN_V1 = "# Plan v1\n\n## Steps\n\n### Step 0: Preflight\n\n- measure\n";
const PLAN_V2 = "# Plan v2\n\n## Steps\n\n### Step 0: Preflight\n\n- measure, then measure again\n";

function planReviewRound(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: PLAN_REVIEW,
    workflowStepName: "Plan Review",
    phase: "pre-merge",
    source: "optional-group",
    status: "failed",
    verdict: "REVISE",
    startedAt: "2026-11-11T10:00:00.000Z",
    completedAt: "2026-11-11T10:05:00.000Z",
    ...overrides,
  } as WorkflowStepResult;
}

pgTest("Plan Review unchanged-artifact charge survives a real PostgreSQL round-trip (RUFU-954)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_pr_uncharged",
    projectId: "pr-unchanged-artifact-charge",
  });

  beforeAll(h.beforeAll);
  beforeEach(async () => {
    await h.beforeEach();
  });
  afterEach(async () => {
    await h.afterEach();
  });
  afterAll(h.afterAll);

  it("does not bill the next round when the identity read back from the store is the same", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "Card frozen over bytes nobody edited",
      description: "Round two must not bill what round one already rejected",
      column: "in-review",
    });
    const identity = computePlanApprovalFingerprint(PLAN_V1);

    // Round one: the reviewer rejected these exact bytes, and the attempt is billed once.
    await store.updateTask(task.id, {
      workflowStepResults: [planReviewRound({
        planReviewArtifactFingerprint: identity,
        planReviewAttemptCount: 1,
      })],
    } as Partial<Task>);

    const durable = await store.getTask(task.id);
    const roundOne = durable.workflowStepResults?.find((r) => r.workflowStepId === PLAN_REVIEW);
    expect(roundOne?.planReviewArtifactFingerprint).toBe(identity);

    // Round two over the same bytes, re-read from disk rather than re-supplied by the test.
    const roundTwo = planReviewRound({
      startedAt: "2026-11-11T11:00:00.000Z",
      planReviewArtifactFingerprint: computePlanApprovalFingerprint(PLAN_V1),
    });
    expect(nextPlanReviewAttemptCount(roundOne, roundTwo)).toBe(1);
  });

  it("bills the next round by exactly one when the artifact really changed between store reads", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "Card whose planner kept producing new bad plans",
      description: "A real revision must still cost a turn, or the ceiling is not a ceiling",
      column: "in-review",
    });

    await store.updateTask(task.id, {
      workflowStepResults: [planReviewRound({
        planReviewArtifactFingerprint: computePlanApprovalFingerprint(PLAN_V1),
        planReviewAttemptCount: 4,
      })],
    } as Partial<Task>);

    const durable = await store.getTask(task.id);
    const roundOne = durable.workflowStepResults?.find((r) => r.workflowStepId === PLAN_REVIEW);
    const roundTwo = planReviewRound({
      startedAt: "2026-11-11T11:00:00.000Z",
      planReviewArtifactFingerprint: computePlanApprovalFingerprint(PLAN_V2),
    });

    expect(nextPlanReviewAttemptCount(roundOne, roundTwo)).toBe(5);
  });

  it("carries the identity through upsertWorkflowStepResult into priorAttempts across the durable layer", async () => {
    /*
     * The biller never sees the replaced row: the writer replaces it and the predecessor survives
     * only as a `toSnapshot` entry on the successor. That hop is what makes the comparison possible
     * at all, so it is proven against a real store rather than against a hand-built array.
     */
    const store = h.store();
    const task = await store.createTask({
      title: "Card whose predecessor identity must survive replacement",
      description: "The lease replaces the terminal row; the snapshot must carry the identity",
      column: "in-review",
    });
    const identity = computePlanApprovalFingerprint(PLAN_V1);
    const roundOne = planReviewRound({
      planReviewArtifactFingerprint: identity,
      planReviewAttemptCount: 2,
    });

    await store.updateTask(task.id, { workflowStepResults: [roundOne] } as Partial<Task>);
    const durableRoundOne = (await store.getTask(task.id)).workflowStepResults?.find(
      (r) => r.workflowStepId === PLAN_REVIEW,
    );

    // This attempt's pending lease replaces the terminal row, carrying its history forward.
    const lease = planReviewRound({ status: "pending", startedAt: "2026-11-11T11:00:00.000Z", completedAt: undefined });
    const withLease = upsertWorkflowStepResult([durableRoundOne!], lease, { maxPriorAttempts: 15 });
    await store.updateTask(task.id, { workflowStepResults: withLease } as Partial<Task>);

    const durableLease = (await store.getTask(task.id)).workflowStepResults?.find(
      (r) => r.workflowStepId === PLAN_REVIEW,
    );
    expect(durableLease?.status).toBe("pending");
    expect(durableLease?.priorAttempts?.[0]?.planReviewArtifactFingerprint).toBe(identity);

    // The guard reaches the predecessor THROUGH the lease, so the unchanged round still costs nothing.
    const terminal = planReviewRound({
      startedAt: "2026-11-11T11:00:00.000Z",
      planReviewArtifactFingerprint: computePlanApprovalFingerprint(PLAN_V1),
    });
    expect(nextPlanReviewAttemptCount(durableLease, terminal)).toBe(2);
  });
});
