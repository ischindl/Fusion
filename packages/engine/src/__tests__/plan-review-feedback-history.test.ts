import { describe, expect, it } from "vitest";

import {
  collectPlanReviewFeedbackHistory,
  countPlanReviewRevisionAttempts,
  nextPlanReviewAttemptCount,
  PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT,
} from "../plan-review-feedback-history.js";

describe("Plan Review feedback history", () => {
  it("caps rendered chronology to the current episode without capping raw attempts", () => {
    const attempt = (number: number) => ({
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "failed",
      verdict: "REVISE",
      notes: `CURRENT-EPISODE-${number}`,
    });
    const priorAttempts = Array.from({ length: 16 }, (_, index) => attempt(16 - index));
    const results = [{
      ...attempt(17),
      priorAttempts: [
        ...priorAttempts,
        { ...attempt(99), notes: "SUPERSEDED-BOUNDARY", supersededAt: "2026-08-04T06:00:00.000Z" },
        { ...attempt(98), notes: "STALE-OLDER-EPISODE" },
      ],
    }, {
      ...attempt(97),
      notes: "STALE-SUPERSEDED-PROJECTION",
      supersededAt: "2026-08-04T06:00:00.000Z",
    }];

    const history = collectPlanReviewFeedbackHistory(results);

    expect(history).toHaveLength(PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT);
    expect(history[0]).toBe("CURRENT-EPISODE-3");
    expect(history.at(-1)).toBe("CURRENT-EPISODE-17");
    expect(history).not.toContain("CURRENT-EPISODE-1");
    expect(history).not.toContain("SUPERSEDED-BOUNDARY");
    expect(history).not.toContain("STALE-OLDER-EPISODE");
    expect(history).not.toContain("STALE-SUPERSEDED-PROJECTION");
    expect(countPlanReviewRevisionAttempts(results)).toBe(17);
  });

  it("deduplicates rendered prose but counts every same-episode revision", () => {
    const repeated = {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "failed",
      verdict: "REVISE",
      notes: "REPEATED",
    };
    const results = [{ ...repeated, priorAttempts: [{ ...repeated }, { ...repeated }] }];

    expect(collectPlanReviewFeedbackHistory(results)).toEqual(["REPEATED"]);
    expect(countPlanReviewRevisionAttempts(results)).toBe(3);
  });

  it("uses the persisted raw count after rendered history reaches its cap", () => {
    const result = {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "failed",
      verdict: "REVISE",
      notes: "latest",
      planReviewAttemptCount: 37,
      priorAttempts: Array.from({ length: PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT }, (_, index) => ({
        workflowStepId: "plan-review",
        verdict: "REVISE",
        notes: `retained-${index}`,
      })),
    };

    expect(collectPlanReviewFeedbackHistory([result])).toHaveLength(PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT);
    expect(countPlanReviewRevisionAttempts([result])).toBe(37);
    expect(countPlanReviewRevisionAttempts([result], { includeCurrent: false })).toBe(36);
  });

  /*
   * FNXC:PlanReviewArtifactIdentity 2026-11-21-19:21 (RUFU-954):
   * This case always asserted one increment per terminal `REVISE`, and it still does — because
   * every fixture below carries NO `planReviewArtifactFingerprint`. That is the point: RUFU-954
   * made the charge conditional on artifact identity, and identity absent on either side is
   * UNKNOWN, which is charged exactly as it was before the field existed. The name is now
   * qualified so no future reader mistakes this for the general billing rule; the unchanged- and
   * changed-artifact branches are pinned by the `Plan Review unchanged-artifact charge guard`
   * describe below and by `plan-review-unchanged-artifact-charge.test.ts`. Its assertions are
   * unchanged, not weakened: an un-instrumented history must not be able to launder a budget.
   */
  it("advances the persisted count once per terminal attempt when no artifact identity is known, and resets after supersession", () => {
    const firstFailure = {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "failed",
      verdict: "REVISE",
      startedAt: "T1",
    };
    expect(nextPlanReviewAttemptCount(undefined, firstFailure)).toBe(1);

    const pending = {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "pending",
      startedAt: "T2",
    };
    expect(nextPlanReviewAttemptCount({ ...firstFailure, planReviewAttemptCount: 18 }, pending)).toBe(18);
    expect(nextPlanReviewAttemptCount({ ...pending, planReviewAttemptCount: 18 }, { ...firstFailure, startedAt: "T2" })).toBe(19);
    expect(nextPlanReviewAttemptCount({ ...firstFailure, planReviewAttemptCount: 19 }, firstFailure)).toBe(19);
    expect(nextPlanReviewAttemptCount({ ...firstFailure, planReviewAttemptCount: 19, supersededAt: "T3" }, pending)).toBe(0);
  });
});

/*
STAS-400: a round that reviewed bytes nobody edited is not a revision. The four
fixtures below differ from each other by exactly one property, and each of the
last three is a way the loop silently returns if it is dropped:
  identical identity   -> no charge (the fix itself)
  different identity   -> charge (so the guard cannot be satisfied by never counting)
  identity missing     -> charge (absence of proof is never evidence of equality)
  superseded boundary  -> charge and restart (the episode changed, not the artifact)
*/
describe("Plan Review unchanged-artifact charge guard", () => {
  const ARTIFACT_UNCHANGED = "aa".repeat(32);
  const ARTIFACT_EDITED = "bb".repeat(32);

  function revise(overrides: Record<string, unknown> = {}) {
    return {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "failed",
      verdict: "REVISE",
      ...overrides,
    };
  }

  it("does not advance the durable count for a REVISE over the artifact the previous REVISE already rejected", () => {
    const previous = revise({
      startedAt: "T1",
      planReviewAttemptCount: 3,
      planReviewArtifactFingerprint: ARTIFACT_UNCHANGED,
    });
    const incoming = revise({ startedAt: "T2", planReviewArtifactFingerprint: ARTIFACT_UNCHANGED });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(3);
  });

  it("advances the count by exactly one when the artifact was really edited between rounds", () => {
    const previous = revise({
      startedAt: "T1",
      planReviewAttemptCount: 3,
      planReviewArtifactFingerprint: ARTIFACT_UNCHANGED,
    });
    const incoming = revise({ startedAt: "T2", planReviewArtifactFingerprint: ARTIFACT_EDITED });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(4);
  });

  it("charges a round that carries no artifact identity, because unknown is not unchanged", () => {
    const previous = revise({
      startedAt: "T1",
      planReviewAttemptCount: 3,
      planReviewArtifactFingerprint: ARTIFACT_UNCHANGED,
    });
    const incoming = revise({ startedAt: "T2" });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(4);
  });

  it("charges a round whose predecessor carries no artifact identity", () => {
    const previous = revise({ startedAt: "T1", planReviewAttemptCount: 3 });
    const incoming = revise({ startedAt: "T2", planReviewArtifactFingerprint: ARTIFACT_UNCHANGED });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(4);
  });

  it("restarts from a fresh count at a superseded episode boundary even over an identical artifact", () => {
    const previous = revise({
      startedAt: "T1",
      planReviewAttemptCount: 9,
      planReviewArtifactFingerprint: ARTIFACT_UNCHANGED,
      supersededAt: "T1.5",
    });
    const incoming = revise({ startedAt: "T2", planReviewArtifactFingerprint: ARTIFACT_UNCHANGED });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(1);
  });

  /*
   * The two cases above hand the biller the previous round's rejection directly. That is not
   * what production hands it: the optional-group path writes a `status: "pending"` LEASE row
   * before dispatching the reviewer and the terminal REVISE reuses that row's `startedAt`, so
   * the row being replaced is this attempt's own lease — no verdict, no artifact identity — and
   * the previous rejection sits in its `priorAttempts`. A guard that only reads the row being
   * replaced is therefore unreachable on every production write, so the round is billed over
   * identical bytes. These two fixtures differ from each other by the predecessor's identity
   * alone and pin the lease-shaped call.
   */
  function pendingLease(priorFingerprint: string | undefined) {
    return {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "pending",
      startedAt: "T2",
      planReviewAttemptCount: 3,
      priorAttempts: [revise({ startedAt: "T1", planReviewArtifactFingerprint: priorFingerprint })],
    };
  }

  it("does not charge the terminal transition of a lease whose newest rejection already rejected these bytes", () => {
    const previous = pendingLease(ARTIFACT_UNCHANGED);
    const incoming = revise({ startedAt: "T2", planReviewArtifactFingerprint: ARTIFACT_UNCHANGED });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(3);
  });

  it("charges the terminal transition of a lease whose newest rejection saw different bytes", () => {
    const previous = pendingLease(ARTIFACT_EDITED);
    const incoming = revise({ startedAt: "T2", planReviewArtifactFingerprint: ARTIFACT_UNCHANGED });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(4);
  });

  it("charges the first round of a card whose lease carries no prior rejection to compare against", () => {
    const previous = {
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      status: "pending",
      startedAt: "T1",
      planReviewAttemptCount: 0,
    };
    const incoming = revise({ startedAt: "T1", planReviewArtifactFingerprint: ARTIFACT_UNCHANGED });

    expect(nextPlanReviewAttemptCount(previous, incoming)).toBe(1);
  });
});
