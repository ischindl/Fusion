import { describe, expect, it } from "vitest";

import {
  classifyWorkflowPrincipalFenceFailure,
  classifyPersistedPlanHandoff,
  describeWorkflowPrincipalFenceRequirement,
} from "../planning-handoff-recovery.js";

type HandoffTask = Parameters<typeof classifyPersistedPlanHandoff>[0];

function approvedNullTask(overrides: Partial<HandoffTask> = {}): HandoffTask {
  return {
    status: null,
    paused: false,
    userPaused: false,
    approvedPlanFingerprint: null,
    awaitingApprovalReason: null,
    workflowStepResults: [{
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      phase: "pre-merge",
      status: "passed",
      verdict: "APPROVE",
    }],
    updatedAt: "2026-08-04T05:00:00.000Z",
    steps: [],
    worktree: undefined,
    firstExecutionAt: undefined,
    executionStartedAt: undefined,
    ...overrides,
  };
}

const options = { now: Date.parse("2026-08-04T07:00:00.000Z"), hasLivePlanningWork: false };

describe("classifyPersistedPlanHandoff", () => {
  it("recognizes an inert null-status task with a current Plan Review approval", () => {
    expect(classifyPersistedPlanHandoff(approvedNullTask(), options)).toBe("approved-null");
  });

  it("does not recover an operator-held task even when Plan Review passed", () => {
    expect(classifyPersistedPlanHandoff(approvedNullTask({
      awaitingApprovalReason: "plan-review-replan-cap",
    }), options)).toBeNull();
  });

  it.each([
    ["worktree", { worktree: "/tmp/fusion-task" }],
    ["first execution timestamp", { firstExecutionAt: "2026-08-04T06:00:00.000Z" }],
    ["execution segment timestamp", { executionStartedAt: "2026-08-04T06:00:00.000Z" }],
  ])("does not recover approved-null tasks with %s evidence", (_label, evidence) => {
    expect(classifyPersistedPlanHandoff(approvedNullTask(evidence), options)).toBeNull();
  });

  it("does not recover a planning-status task parked for approval", () => {
    expect(classifyPersistedPlanHandoff(approvedNullTask({
      status: "planning",
      awaitingApprovalReason: "require-all",
    }), options)).toBeNull();
  });

  it("recovers a planning-status task with its retained planning worktree", () => {
    expect(classifyPersistedPlanHandoff(approvedNullTask({
      status: "planning",
      workflowStepResults: [],
      worktree: "/tmp/fusion-planning-worktree",
    }), options)).toBe("planning");
  });

  it("keeps the retained-worktree fence for null-status legacy recovery", () => {
    expect(classifyPersistedPlanHandoff(approvedNullTask({
      status: null,
      workflowStepResults: [],
      steps: [{ id: "planned-step", description: "planned", status: "pending" }],
      worktree: "/tmp/fusion-planning-worktree",
    }), options)).toBeNull();
  });
});

/*
FNXC:PlanningFenceRecovery 2026-11-27-16:36 (RUFU-486 N3):
RUFU-288 derived `requirement` from whether a cause was CARRIED, so any unrelated cause — a cancelled
planner turn, a programming fault — reported a database outage on the axis fence episodes aggregate
on (`task:reconcile-planning-fence-park*` ratio, the wedge sentence, the persisted marker). These
cases pin the replacement rule: the requirement comes from what the carried text actually names.
`lock-transport` keeps precedence over a store text seen at a shallower link, and text that names
neither the lock nor the store lands `cause-unknown`.
*/
const FENCE_PREFIX = "workflow-principal-fence-unavailable:triage";
/** Canonical lock text, same shape RUFU-318 appends in parentheses. */
const LOCK_TIMEOUT_DETAIL = "Planning lifecycle lock acquisition timed out after 5000ms";

function fenceFailure(message: string, cause?: unknown): Error {
  const error = new Error(message) as Error & { cause?: unknown };
  if (cause !== undefined) error.cause = cause;
  return error;
}

describe("classifyWorkflowPrincipalFenceFailure requirement axis (RUFU-486)", () => {
  it("does not let an unrelated abort claim the store, and keeps the carried detail", () => {
    const abort = new Error("AbortError: The operation was aborted");
    const refusal = classifyWorkflowPrincipalFenceFailure(
      fenceFailure(`${FENCE_PREFIX} (${abort.message})`, abort),
      `${FENCE_PREFIX} (${abort.message})`,
    );

    expect(refusal?.requirement).toBe("cause-unknown");
    expect(refusal?.detail).toBe(abort.message);
    // The operator sentence must not promise a database it cannot prove.
    expect(describeWorkflowPrincipalFenceRequirement(refusal!)).not.toMatch(/store|database/i);
  });

  it("does not let an unrelated programming fault claim the store", () => {
    const fault = new TypeError("Cannot read properties of undefined (reading 'status')");
    const refusal = classifyWorkflowPrincipalFenceFailure(
      fenceFailure(FENCE_PREFIX, fault),
      FENCE_PREFIX,
    );

    expect(refusal?.requirement).toBe("cause-unknown");
    expect(refusal?.detail).toBeNull();
  });

  it("names the store when the carried cause says so", () => {
    const storeWrite = new Error("store write behind the fence failed");
    const refusal = classifyWorkflowPrincipalFenceFailure(
      fenceFailure(FENCE_PREFIX, storeWrite),
      FENCE_PREFIX,
    );

    expect(refusal?.requirement).toBe("store-unavailable");
  });

  it("names the store when only the parenthesized detail survived a graph boundary", () => {
    // RUFU-318 keeps the text after `cause` is lost; getPlanningFencePark classifies with error=null.
    const message = `${FENCE_PREFIX} (connection reset by peer)`;
    const refusal = classifyWorkflowPrincipalFenceFailure(null, message);

    expect(refusal?.requirement).toBe("store-unavailable");
    expect(refusal?.detail).toBe("connection reset by peer");
  });

  it("keeps `cause-unknown` for a refusal that carries nothing but the fence family", () => {
    const refusal = classifyWorkflowPrincipalFenceFailure(null, FENCE_PREFIX);

    expect(refusal?.requirement).toBe("cause-unknown");
    expect(refusal?.detail).toBeNull();
  });

  it("keeps lock text as lock-transport, in the detail or in the cause chain", () => {
    expect(classifyWorkflowPrincipalFenceFailure(null, `${FENCE_PREFIX} (${LOCK_TIMEOUT_DETAIL})`)?.requirement)
      .toBe("lock-transport");
    expect(classifyWorkflowPrincipalFenceFailure(fenceFailure(FENCE_PREFIX, new Error(LOCK_TIMEOUT_DETAIL)), FENCE_PREFIX)?.requirement)
      .toBe("lock-transport");
  });

  it("lets a deeper lock link outrank a store text seen at a shallower one", () => {
    const refusal = classifyWorkflowPrincipalFenceFailure(
      fenceFailure(FENCE_PREFIX, new Error("store write behind the fence failed", { cause: new Error(LOCK_TIMEOUT_DETAIL) })),
      FENCE_PREFIX,
    );

    expect(refusal?.requirement).toBe("lock-transport");
  });

  it("does not report an availability cause the refusal never named", () => {
    const refusal = classifyWorkflowPrincipalFenceFailure(
      fenceFailure(`${FENCE_PREFIX} (AbortError: The operation was aborted)`, new Error("AbortError: The operation was aborted")),
      `${FENCE_PREFIX} (AbortError: The operation was aborted)`,
    );

    expect(describeWorkflowPrincipalFenceRequirement(refusal!))
      .toBe("the fence could not be consulted and carried no identifiable availability cause");
  });
});
