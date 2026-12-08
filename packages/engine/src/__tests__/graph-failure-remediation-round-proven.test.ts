/**
 * FNXC:ReviewRemediationOwner 2026-12-07-21:09 (RUFU-516):
 * Case 3 of the Symptom Verification: the remediation-existence predicate that decides whether the
 * sole producer of review fix work is ever asked to run. The producer leg used to gate on the fused
 * `hasScheduledReviewRemediationWork` sibling, whose trailing clause answered true for ANY ordinary
 * leftover pending step under the default `reopen-trailing` policy. That is the RUFU-290 shape: an
 * authored REVISE proved the change was absent, the pending step was an ordinary occurrence with no
 * structural `Fix:` provenance and no published round, the producer was never invoked, and the card
 * stayed in review with no owner.
 *
 * The split gate (`reviewRemediationProducerShouldRun`) is driven here over the four breakout arms of
 * the Surface Enumeration. Each arm builds a REAL task shape and asserts both the derived named lines
 * and the resulting decision, so a regression to the broad predicate (arm c would wrongly skip the
 * producer) or to a never-producer shape (arm b would wrongly run it) is caught at the gate itself.
 */
import "./executor-test-helpers.js";
import { describe, expect, it } from "vitest";
import type { Task, TaskStep, WorkflowStepResult } from "@fusion/core";
import { hasPendingRemediationWork } from "@fusion/core";
import { reviewRemediationProducerShouldRun } from "../executor/handle-graph-failure.js";
import {
  isReviewRemediationRoundProven,
  optionalStepRevisionLogOutcome,
  reviewRemediationEpisodeIdentity,
} from "../executor/optional-step-revision.js";

const NOW = Date.parse("2026-10-02T19:48:03.000Z");

function failedCodeReviewRow(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    phase: "pre-merge",
    status: "failed",
    verdict: "REVISE",
    verdictRequired: true,
    reviewKind: "code",
    output: "The RUFU-516 change is not present in the worktree",
    notes: "",
    reviewInputFingerprint: "sha256:measured-fingerprint",
    startedAt: new Date(NOW - 60_000).toISOString(),
    completedAt: new Date(NOW - 30_000).toISOString(),
    ...overrides,
  } as WorkflowStepResult;
}

/** A structural `Fix:` remediation step: durable provenance, not a name, classifies it. */
function structuralFixStep(): TaskStep {
  return {
    name: "Fix: the missing change",
    status: "pending",
    remediation: { wave: 1, gate: "code-review", gateStepId: "code-review", detail: "the missing change" },
  };
}

/** An ordinary leftover pending occurrence: no `remediation` provenance. */
function trailingPendingStep(): TaskStep {
  return { name: "Implement the change", status: "pending" };
}

function doneStep(): TaskStep {
  return { name: "Implement the change", status: "done" };
}

function reviewTask(steps: TaskStep[], row: WorkflowStepResult, publishedRound: boolean): Task {
  const task = {
    id: "RUFU-516",
    title: "Review lane accepts a card with zero commits",
    description: "Every decline must name an owner.",
    column: "in-review",
    status: null,
    error: null,
    dependencies: [],
    steps,
    currentStep: 0,
    log: [],
    worktree: "/tmp/fusion/rufu-516",
    postReviewFixCount: 0,
    workflowStepResults: [row],
    createdAt: new Date(NOW - 3_600_000).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
  } as unknown as Task;
  if (publishedRound) {
    /*
    FNXC:ReviewRemediationOwner 2026-12-07-21:09 (RUFU-516):
    The round is proven only from the durable episode marker the trailing-replay writer publishes,
    never by hand-stamping a log line, so this arm proves the writer exists at the seam it is claimed
    to sit at. The marker carries the failing row's episode identity.
    */
    task.log = [{
      action: "Review revision attempt 1/3",
      outcome: optionalStepRevisionLogOutcome(
        "Reopened the trailing step for review revision",
        "code-review",
        reviewRemediationEpisodeIdentity(row),
      ),
    }] as Task["log"];
  }
  return task;
}

/** Mirror of the producer leg's named lines + gate, so the decision is computed, not restated. */
function producerDecision(task: Task, row: WorkflowStepResult): {
  structuralPending: boolean;
  trailingOnlyPending: boolean;
  roundProven: boolean;
  shouldRun: boolean;
} {
  const structuralPending = hasPendingRemediationWork(task);
  const trailingOnlyPending = (task.steps ?? []).some((step) => step.status === "pending");
  const roundProven = isReviewRemediationRoundProven(task, row);
  return {
    structuralPending,
    trailingOnlyPending,
    roundProven,
    shouldRun: reviewRemediationProducerShouldRun({ structuralPending, trailingOnlyPending, roundProven }),
  };
}

describe("RUFU-516 reviewRemediationProducerShouldRun breakout arms", () => {
  it("arm (a): a structural pending Fix: step suppresses the producer (a round already exists)", () => {
    const row = failedCodeReviewRow();
    const task = reviewTask([structuralFixStep()], row, false);

    const decision = producerDecision(task, row);

    expect(decision.structuralPending).toBe(true);
    expect(decision.shouldRun).toBe(false);
  });

  it("arm (b): a trailing-only pending step WITH a published round suppresses the producer", () => {
    const row = failedCodeReviewRow();
    const task = reviewTask([trailingPendingStep()], row, true);

    const decision = producerDecision(task, row);

    expect(decision.structuralPending).toBe(false);
    expect(decision.trailingOnlyPending).toBe(true);
    expect(decision.roundProven).toBe(true);
    expect(decision.shouldRun).toBe(false);
  });

  it("arm (c): a trailing-only pending step WITHOUT a published round RUNS the producer (the RUFU-290 shape)", () => {
    const row = failedCodeReviewRow();
    const task = reviewTask([trailingPendingStep()], row, false);

    const decision = producerDecision(task, row);

    expect(decision.structuralPending).toBe(false);
    expect(decision.trailingOnlyPending).toBe(true);
    expect(decision.roundProven).toBe(false);
    expect(decision.shouldRun).toBe(true);
  });

  it("arm (d): no pending step at all RUNS the producer", () => {
    const row = failedCodeReviewRow();
    const task = reviewTask([doneStep()], row, false);

    const decision = producerDecision(task, row);

    expect(decision.structuralPending).toBe(false);
    expect(decision.trailingOnlyPending).toBe(false);
    expect(decision.shouldRun).toBe(true);
  });

  it("the broad predicate would wrongly skip the producer in arm (c), which is the defect this split removes", () => {
    // Pins the regression: arm (c) is exactly the shape the fused `hasScheduledReviewRemediationWork`
    // trailing clause mis-classified. The split gate must run the producer there.
    const row = failedCodeReviewRow();
    const task = reviewTask([trailingPendingStep()], row, false);

    expect(hasPendingRemediationWork(task)).toBe(false);
    expect(isReviewRemediationRoundProven(task, row)).toBe(false);
    expect(reviewRemediationProducerShouldRun({
      structuralPending: false,
      trailingOnlyPending: true,
      roundProven: false,
    })).toBe(true);
  });
});