/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516):
Symptom Verification, Door 3 of the Surface Enumeration: the graph-failure arm for a card standing
OUTSIDE the review lane with a failed pre-merge row whose verdict was AUTHORED.

Before this arm the review-lane producer leg was clamped to the review column, so this shape never
scheduled a remediation round: the run fell past the unrun-gate re-seed (which admits verdict-less or
missing rows only) and the fall-through claimed a crossing that never happened — the RUFU-290 symptom
("a REVISE gets neither remediation nor owner") in its graph-failure form.

The arm must exist and be tested here:
- proof REFUSES (measured zero own commits, no accepted justification) → the remediation producer is
  scheduled through the same call the review-lane leg uses, the run returns, and the refusal is
  auditable (`task:column-entry-refused-review-role`, gate `graph-failure`) with one narrated History
  line;
- proof ALLOWS → today's path is byte-identical: the producer is never invoked and the run falls to
  the existing park discipline unchanged;
- a provider that cannot measure degrades open — an unmeasured leg never schedules;
- the pure gate (`reviewFailureOutsideReviewLaneShouldScheduleFix`) enumerates every exemption arm:
  review lane, verdict-less row, paused card, proven round, allow, absent proof.

The harness mirrors unrun-pre-merge-gate-wedge.test.ts (TaskExecutor + createMockStore + a local
recoveryStore), with the proof module mocked so the verdict is injected per case.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getBuiltinWorkflow, type Task, type TaskDetail } from "@fusion/core";

import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";
import { reviewFailureOutsideReviewLaneShouldScheduleFix } from "../executor/handle-graph-failure.js";
import type { ReviewEntryDeliveryProofVerdict } from "../workflows/review-entry-delivery-proof.js";

const proofMock = vi.hoisted(() => vi.fn());
vi.mock("../executor/review-entry-delivery-proof.js", () => ({
  resolveReviewEntryDeliveryProof: (...args: unknown[]) => proofMock(...args),
}));

const codingIr = getBuiltinWorkflow("builtin:coding")!.ir;

/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516):
The RUFU-516-B shape: a card standing in `todo` — outside BOTH the wip and the review lane — whose
latest pre-merge row is a Code Review `failed` with an AUTHORED verdict. The error text carries the
"no feedback captured" marker the park path keys on, so the allow case proves the pre-fix disposition
is untouched.
*/
function outsideReviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-516-B",
    title: "Outside-review authored REVISE",
    description: "",
    column: "todo",
    status: null,
    error: "Review step code-review failed: no feedback captured",
    autoMerge: false,
    worktree: "/tmp/fn-rufu-516-door3",
    dependencies: [],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    enabledWorkflowSteps: ["code-review"],
    workflowStepResults: [
      {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "failed",
        phase: "pre-merge",
        verdict: "REVISE",
        output: "needs rework",
        completedAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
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
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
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
    getProjectId: vi.fn(() => "fn-rufu-516"),
  } as any;
}

function failureResult() {
  return {
    disposition: "failed" as const,
    outcome: "failure",
    reason: "remediation-not-scheduled",
    visitedNodeIds: ["code-review"],
    context: { "node:code-review:outcome": "failure", "node:code-review:value": "remediation-not-scheduled" },
  };
}

function harness(live: TaskDetail) {
  const store = Object.assign(createMockStore(), recoveryStore(live));
  store.getTask.mockResolvedValue(live);
  const executor = new TaskExecutor(store, "/tmp/fn-rufu-516-door3");
  vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
  vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
  const fixSpy = vi.spyOn(executor as any, "requestPreMergeOptionalStepFix").mockResolvedValue(true);
  return { store, executor, fixSpy };
}

describe("Door 3 — graph failure outside the review lane (RUFU-516)", () => {
  beforeEach(() => {
    resetExecutorMocks();
    proofMock.mockReset();
  });

  it("a proof refusal schedules the remediation producer instead of falling through", async () => {
    const live = outsideReviewTask();
    const { store, executor, fixSpy } = harness(live);
    proofMock.mockResolvedValue({ allowed: false, code: "no-commits-no-claim" } satisfies ReviewEntryDeliveryProofVerdict);

    await (executor as any).handleGraphFailure(live, failureResult());

    expect(proofMock).toHaveBeenCalledTimes(1);
    expect(fixSpy).toHaveBeenCalledTimes(1);
    const [taskId, taskArg, spec] = fixSpy.mock.calls[0];
    expect(taskId).toBe("RUFU-516-B");
    expect(taskArg).toBe(live);
    expect(spec).toMatchObject({
      stepName: "Code Review",
      status: "failed",
      verdict: "REVISE",
      phase: "pre-merge",
    });
    // The refusal is auditable with the fixed code and the graph-failure gate discriminator.
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:column-entry-refused-review-role",
      target: "RUFU-516-B",
      metadata: { taskId: "RUFU-516-B", gate: "graph-failure", code: "no-commits-no-claim" },
    }));
    // One narrated History line per (card, refusal code).
    expect(store.logEntryOnce).toHaveBeenCalledWith("RUFU-516-B", expect.objectContaining({
      dedupeKey: "review-entry-refused:no-commits-no-claim",
    }));
    // The unscheduled park never runs: the producer was scheduled, so the run returns.
    const refusalLogCalls = (store.logEntry as any).mock.calls;
    expect(refusalLogCalls.some((c: any[]) => typeof c[1] === "string" && c[1].includes("REMEDIATION_UNSCHEDULED"))).toBe(false);
  });

  it("a proof allow leaves today's path byte-identical: no producer, the park discipline unchanged", async () => {
    const live = outsideReviewTask();
    const { store, executor, fixSpy } = harness(live);
    proofMock.mockResolvedValue({ allowed: true, reason: "own-commits" } satisfies ReviewEntryDeliveryProofVerdict);

    await (executor as any).handleGraphFailure(live, failureResult());

    expect(proofMock).toHaveBeenCalledTimes(1);
    expect(fixSpy).not.toHaveBeenCalled();
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:column-entry-refused-review-role",
    }));
    // Today's path: the card is parked with the named cause instead of staying silent.
    const logCalls = (store.logEntry as any).mock.calls;
    expect(logCalls.some((c: any[]) => c[0] === "RUFU-516-B" && typeof c[1] === "string" && c[1].includes("REMEDIATION_UNSCHEDULED"))).toBe(true);
  });

  it("a provider that cannot measure degrades open — the arm never schedules on an unmeasured leg", async () => {
    const live = outsideReviewTask();
    const { store, executor, fixSpy } = harness(live);
    proofMock.mockRejectedValue(new Error("store unreadable"));

    await (executor as any).handleGraphFailure(live, failureResult());

    expect(fixSpy).not.toHaveBeenCalled();
    const degradeCalls = (store.logEntry as any).mock.calls;
    expect(degradeCalls.some((c: any[]) => c[0] === "RUFU-516-B" && typeof c[1] === "string" && c[1].includes("REMEDIATION_UNSCHEDULED"))).toBe(true);
  });
});

describe("reviewFailureOutsideReviewLaneShouldScheduleFix — the arm's exemption enumeration (RUFU-516)", () => {
  const base = {
    outsideReviewLane: true,
    authoredVerdict: true,
    paused: false,
    roundProven: false,
    proof: { allowed: false, code: "no-commits-no-claim" } as ReviewEntryDeliveryProofVerdict | undefined,
  };

  it("schedules only on a measured refusal outside the review lane", () => {
    expect(reviewFailureOutsideReviewLaneShouldScheduleFix(base)).toBe(true);
  });

  it("the review lane has its own producer leg — never this arm", () => {
    expect(reviewFailureOutsideReviewLaneShouldScheduleFix({ ...base, outsideReviewLane: false })).toBe(false);
  });

  it("a verdict-less row is the re-seed lane's shape — never this arm", () => {
    expect(reviewFailureOutsideReviewLaneShouldScheduleFix({ ...base, authoredVerdict: false })).toBe(false);
  });

  it("a paused card belongs to its operator — never this arm", () => {
    expect(reviewFailureOutsideReviewLaneShouldScheduleFix({ ...base, paused: true })).toBe(false);
  });

  it("a proven remediation round already owns the fix — never schedule twice", () => {
    expect(reviewFailureOutsideReviewLaneShouldScheduleFix({ ...base, roundProven: true })).toBe(false);
  });

  it("an allow, an absent proof, or an unmeasured leg leaves today's path untouched", () => {
    expect(reviewFailureOutsideReviewLaneShouldScheduleFix({ ...base, proof: { allowed: true, reason: "own-commits" } })).toBe(false);
    expect(reviewFailureOutsideReviewLaneShouldScheduleFix({ ...base, proof: undefined })).toBe(false);
  });
});