/*
FNXC:PlanReviewOutsideReviewProducer 2026-12-14-10:15 (RUFU-1448):
Symptom Verification, the plan-review arm of the graph-failure sink: a card standing OUTSIDE the
review lane whose latest pre-merge row is a Plan Review `failed` with an AUTHORED `REVISE` verdict.

Measured twice on 2026-12-12 (STAS-540, STAS-544): the review-lane producer leg is clamped to the
review column, and Door 3's delivery proof degrades open for a pre-execution card (no checkout to
measure -> allowed), so this class reached NEITHER producer and ended at the
`REVIEW_GATE_REMEDIATION_UNSCHEDULED:` park with "Owner: the operator" and manual `fn_task_retry`
as the only recovery.

The arm must exist and be tested here:
- plan-review REVISE outside the review lane -> the ONE existing remediation producer
  (`requestPreMergeOptionalStepFix`, whose `isPlanReview` branch replans under its own bounded
  ledgers) is scheduled through the same call the review-lane leg uses, the run returns, and
  Door 3's delivery proof is NEVER consulted for this class (the arm precedes it);
- producer decline -> the existing park fires with the honest `producer-declined` cause and the
  producer is NOT re-invoked a second time through Door 3 for the same row;
- every other gate class keeps Door 3's degrade-open contract byte-identical: a Code Review REVISE
  still consults the proof provider, and the pure gate
  (`planReviewReviseOutsideReviewLaneShouldScheduleFix`) enumerates every exemption arm: review
  lane, non-plan-review gate, non-REVISE/verdict-less row, paused card, proven round.

The harness mirrors graph-failure-outside-review-delivery-proof.test.ts (TaskExecutor +
createMockStore + a local recoveryStore), with the proof module mocked so its consultation (or
absence) is itself an assertion.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBuiltinWorkflow, type Task, type TaskDetail } from "@fusion/core";

import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";
import { planReviewReviseOutsideReviewLaneShouldScheduleFix } from "../executor/handle-graph-failure.js";
import type { ReviewEntryDeliveryProofVerdict } from "../workflows/review-entry-delivery-proof.js";

const proofMock = vi.hoisted(() => vi.fn());
vi.mock("../executor/review-entry-delivery-proof.js", () => ({
  resolveReviewEntryDeliveryProof: (...args: unknown[]) => proofMock(...args),
}));

const codingIr = getBuiltinWorkflow("builtin:coding")!.ir;

/*
FNXC:PlanReviewOutsideReviewProducer 2026-12-14-10:15 (RUFU-1448):
The STAS-540/STAS-544 shape: a card standing in `todo` — pre-execution, outside the review lane —
whose latest pre-merge row is Plan Review `failed` with an AUTHORED `REVISE` verdict.
*/
function planReviewReviseTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1448-T",
    title: "Plan review REVISE outside the review lane",
    description: "",
    column: "todo",
    status: null,
    error: "Plan Review failed: constructive REVISE blocker",
    autoMerge: false,
    worktree: "/tmp/fn-rufu-1448",
    dependencies: [],
    steps: [{ name: "Implement", status: "pending" }],
    currentStep: 0,
    log: [],
    enabledWorkflowSteps: ["plan-review"],
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "failed",
        phase: "pre-merge",
        verdict: "REVISE",
        output: "the plan carries self-consuming premises; revise the plan",
        completedAt: "2026-12-12T10:41:00.000Z",
      },
    ],
    createdAt: "2026-12-12T10:00:00.000Z",
    updatedAt: "2026-12-12T10:41:00.000Z",
    ...overrides,
  } as Task;
}

function codeReviewReviseTask(overrides: Partial<Task> = {}): Task {
  return {
    ...planReviewReviseTask(overrides),
    id: "RUFU-1448-CR",
    enabledWorkflowSteps: ["code-review"],
    workflowStepResults: [
      {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "failed",
        phase: "pre-merge",
        verdict: "REVISE",
        output: "needs rework",
        completedAt: "2026-12-12T10:41:00.000Z",
      },
    ],
  } as Task;
}

function recoveryStore(task: Task) {
  return {
    updateTaskAtomic: vi.fn(async (_id: string, reduce: (t: Task) => Partial<Task> | null) => {
      const patch = reduce(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    getTask: vi.fn(async () => task),
    getSettings: vi.fn(async () => ({ autoMerge: false })),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["plan-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["plan-review"] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: codingIr })),
    listWorkflowDefinitions: vi.fn(async () => [{ ir: codingIr }]),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    listTasks: vi.fn(async () => []),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getAgentLogs: vi.fn(async () => []),
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    getProjectId: vi.fn(() => "fn-rufu-1448"),
  } as any;
}

function failureResult(nodeId = "plan-review") {
  return {
    disposition: "failed" as const,
    outcome: "failure",
    reason: "remediation-not-scheduled",
    visitedNodeIds: [nodeId],
    context: { [`node:${nodeId}:outcome`]: "failure", [`node:${nodeId}:value`]: "remediation-not-scheduled" },
  };
}

function harness(live: TaskDetail, selectionStepId = "plan-review") {
  const store = Object.assign(createMockStore(), recoveryStore(live));
  store.getTask.mockResolvedValue(live);
  const executor = new TaskExecutor(store, "/tmp/fn-rufu-1448");
  vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
  vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
  const fixSpy = vi.spyOn(executor as any, "requestPreMergeOptionalStepFix").mockResolvedValue(true);
  void selectionStepId;
  return { store, executor, fixSpy };
}

describe("RUFU-1448 — plan-review REVISE outside the review lane reaches the producer", () => {
  beforeEach(() => {
    resetExecutorMocks();
    proofMock.mockReset();
  });

  it("schedules the plan-replan producer and never consults the Door 3 delivery proof", async () => {
    const live = planReviewReviseTask();
    const { store, executor, fixSpy } = harness(live);

    await (executor as any).handleGraphFailure(live, failureResult());

    expect(fixSpy).toHaveBeenCalledTimes(1);
    const [taskId, taskArg, spec] = fixSpy.mock.calls[0];
    expect(taskId).toBe("RUFU-1448-T");
    expect(taskArg).toBe(live);
    expect(spec).toMatchObject({
      nodeId: "plan-review",
      stepName: "Plan Review",
      status: "failed",
      verdict: "REVISE",
      phase: "pre-merge",
    });
    // The arm precedes Door 3: a pre-execution card has no checkout to measure, and the proof
    // would degrade open — consulting it is the defect this class exists to remove.
    expect(proofMock).not.toHaveBeenCalled();
    // Scheduled -> the run returns; the unscheduled park never runs.
    const logCalls = (store.logEntry as any).mock.calls;
    expect(logCalls.some((c: any[]) => typeof c[1] === "string" && c[1].includes("REMEDIATION_UNSCHEDULED"))).toBe(false);
  });

  it("a producer decline parks with the honest producer-declined cause and is never re-invoked through Door 3", async () => {
    const live = planReviewReviseTask();
    const { store, executor, fixSpy } = harness(live);
    fixSpy.mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, failureResult());

    // Exactly ONE producer invocation for this row: the declined arm must not bounce the same
    // call through Door 3 a second time.
    expect(fixSpy).toHaveBeenCalledTimes(1);
    expect(proofMock).not.toHaveBeenCalled();
    const logCalls = (store.logEntry as any).mock.calls;
    const parkCall = logCalls.find((c: any[]) => typeof c[1] === "string" && c[1].includes("REMEDIATION_UNSCHEDULED"));
    expect(parkCall).toBeDefined();
    // The decline classification names the producer having been asked — never the false
    // `producer-not-reached` residue clause.
    expect(parkCall[1]).toContain("the remediation producer was invoked");
    expect(parkCall[1]).not.toContain("no automatic producer was reachable");
  });

  it("a Code Review REVISE outside the review lane keeps Door 3's contract byte-identical", async () => {
    const live = codeReviewReviseTask();
    const { store, executor, fixSpy } = harness(live, "code-review");
    proofMock.mockResolvedValue({ allowed: true, reason: "own-commits" } satisfies ReviewEntryDeliveryProofVerdict);

    await (executor as any).handleGraphFailure(live, failureResult("code-review"));

    // The plan-review arm must not claim this class: the gate identity exempts it, and Door 3
    // still measures the proof exactly as before.
    expect(fixSpy).not.toHaveBeenCalled();
    expect(proofMock).toHaveBeenCalledTimes(1);
    const logCalls = (store.logEntry as any).mock.calls;
    expect(logCalls.some((c: any[]) => c[0] === "RUFU-1448-CR" && typeof c[1] === "string" && c[1].includes("REMEDIATION_UNSCHEDULED"))).toBe(true);
  });

  it("a paused card belongs to its operator — the arm never schedules", async () => {
    const live = planReviewReviseTask({ paused: true });
    const { executor, fixSpy } = harness(live);

    await (executor as any).handleGraphFailure(live, failureResult());

    expect(fixSpy).not.toHaveBeenCalled();
  });
});

describe("planReviewReviseOutsideReviewLaneShouldScheduleFix — the arm's exemption enumeration (RUFU-1448)", () => {
  const base = {
    outsideReviewLane: true,
    planReviewGate: true,
    reviseVerdict: true,
    paused: false,
    roundProven: false,
  };

  it("schedules only when every exemption clause holds", () => {
    expect(planReviewReviseOutsideReviewLaneShouldScheduleFix(base)).toBe(true);
  });

  it("the review lane has its own producer leg — never this arm", () => {
    expect(planReviewReviseOutsideReviewLaneShouldScheduleFix({ ...base, outsideReviewLane: false })).toBe(false);
  });

  it("only the plan-review gate identity routes here — every other gate class keeps Door 3", () => {
    expect(planReviewReviseOutsideReviewLaneShouldScheduleFix({ ...base, planReviewGate: false })).toBe(false);
  });

  it("a non-REVISE or verdict-less row is not a constructive plan revision — never this arm", () => {
    expect(planReviewReviseOutsideReviewLaneShouldScheduleFix({ ...base, reviseVerdict: false })).toBe(false);
  });

  it("a paused card belongs to its operator — never this arm", () => {
    expect(planReviewReviseOutsideReviewLaneShouldScheduleFix({ ...base, paused: true })).toBe(false);
  });

  it("a proven remediation round already owns the fix — never schedule twice", () => {
    expect(planReviewReviseOutsideReviewLaneShouldScheduleFix({ ...base, roundProven: true })).toBe(false);
  });
});