/**
 * FNXC:ReviewRemediationCriticalGate 2026-12-18-17:15 (RUFU-902):
 * The production-seam suite for the cause-attribution and delivery half of the "a declined
 * pre-merge remediation must never be silent" invariant, measured on the live card RUFU-477
 * (2026-11-07): an authored blocking code-review REVISE with an unresolved critical finding whose
 * park owner sentence still offered the privileged review bypass, and whose silent-decline witness
 * write could vanish into `.catch(() => undefined)`.
 *
 * This file starts with the two pure policy predicates from the canonical leaf; the handleGraphFailure
 * seam reproduction shapes (A-D) land in Step 3 of the same card.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, WorkflowReviewFinding } from "@fusion/core";
import { getBuiltinWorkflow } from "@fusion/core";
import "./executor-test-helpers.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { classifyReviewLaneRemediationDecline } from "../executor/handle-graph-failure.js";
import {
  appendReviewRemediationOutcomeNarrates,
  countUnresolvedCriticalFindings,
  offersBypassAgainstUnresolvedCritical,
} from "../executor/review-remediation-refusal-text.js";
import {
  deliverRemediationDiagnostic,
  type RemediationDiagnosticDeliveryInput,
} from "../executor/review-remediation-diagnostic-delivery.js";
import { RUN_AUDIT_EMIT_TIMEOUT_MS } from "../util/emit-bounded-run-audit.js";

/*
FNXC:ReviewRemediationCriticalGate 2026-12-18-17:45 (RUFU-902):
The graph runner never runs in this suite; the mock keeps handleGraphFailure's routing seams inert,
exactly as the wedge suite's fixture does.
*/
const run = vi.hoisted(() => vi.fn());
vi.mock("../workflows/workflow-graph-task-runner.js", () => ({
  WorkflowGraphTaskRunner: class {
    run = run;
  },
}));

function finding(overrides: Partial<WorkflowReviewFinding> = {}): WorkflowReviewFinding {
  return {
    id: "f1",
    title: "t",
    body: "b",
    ...overrides,
  } as WorkflowReviewFinding;
}

describe("RUFU-902 offersBypassAgainstUnresolvedCritical", () => {
  it("is false for absent, empty, and non-critical-only rows", () => {
    expect(offersBypassAgainstUnresolvedCritical(undefined)).toBe(false);
    expect(offersBypassAgainstUnresolvedCritical([])).toBe(false);
    // severity: "high"-only never trips the gate.
    expect(offersBypassAgainstUnresolvedCritical([finding({ severity: "high" })])).toBe(false);
    expect(offersBypassAgainstUnresolvedCritical([finding({ severity: "medium" }), finding({ severity: "low" })])).toBe(false);
    // A critical severity spelled as absent does not trip the gate either.
    expect(offersBypassAgainstUnresolvedCritical([finding({})])).toBe(false);
  });

  it("is true for an open critical finding with an absent resolution (the RUFU-477 shape)", () => {
    expect(offersBypassAgainstUnresolvedCritical([
      finding({ severity: "medium" }),
      finding({ severity: "critical" }),
    ])).toBe(true);
  });

  it("is true for an explicit resolution of \"open\"", () => {
    // core's contract says absent means open and is never persisted as "open", so BOTH shapes occur.
    expect(offersBypassAgainstUnresolvedCritical([
      finding({ severity: "critical", resolution: "open" }),
    ])).toBe(true);
  });

  it("is false when every critical finding carries a handled resolution", () => {
    expect(offersBypassAgainstUnresolvedCritical([
      finding({ severity: "critical", resolution: "resolved-in-review" }),
      finding({ severity: "critical", resolution: "superseded" }),
      finding({ severity: "critical", resolution: "dispute-upheld" }),
    ])).toBe(false);
  });

  it("mixes handled and open criticals correctly", () => {
    expect(offersBypassAgainstUnresolvedCritical([
      finding({ severity: "critical", resolution: "superseded" }),
      finding({ severity: "critical" }),
    ])).toBe(true);
    expect(offersBypassAgainstUnresolvedCritical([
      finding({ severity: "critical", resolution: "resolved-in-review" }),
    ])).toBe(false);
  });
});

describe("RUFU-902 appendReviewRemediationOutcomeNarrates", () => {
  /*
  Classification measured from each member's write path in append-review-remediation-steps.ts
  (read-only for this card): every `released-*` kind routes through the appender's `release()`
  helper (writes "Review remediation released as non-blocking"), and `superseded-scope` writes
  "Workspace review remediation superseded by repository scope change". The remaining members are
  plain returns; `budget-exhausted` is narrated by the caller's convergence ladder, not the appender;
  `appended` is a schedule, not a decline.
  */
  it("classifies the narrating release and scope outcomes as true", () => {
    for (const outcome of [
      "released-verification-no-progress",
      "released-upstream-out-of-scope",
      "released-no-actionable-findings",
      "released-no-pending-work",
      "released-workspace-worktree-missing",
      "superseded-scope",
    ] as const) {
      expect(appendReviewRemediationOutcomeNarrates(outcome)).toBe(true);
    }
  });

  it("classifies the silent outcomes as false", () => {
    for (const outcome of [
      "superseded-review",
      "duplicate-no-new-work",
      "not-applicable",
      // budget-exhausted is narrated by the CALLER's convergence ladder, not by the appender.
      "budget-exhausted",
    ] as const) {
      expect(appendReviewRemediationOutcomeNarrates(outcome)).toBe(false);
    }
  });

  it("classifies appended as false (a schedule, never consulted as a decline)", () => {
    expect(appendReviewRemediationOutcomeNarrates("appended")).toBe(false);
  });
});

/*
FNXC:ReviewRemediationCriticalGate 2026-12-18-17:45 (RUFU-902):
Step 3 acceptance. The park seam reproductions drive the REAL handleGraphFailure park with the
fixture shape of the wedge suite's authored-REVISE decline, and the classifier units pin the residue
split and the per-arm bypass gating. Shape D (the rejected delivery write) is Step 4.
*/
const codingIr = getBuiltinWorkflow("builtin:coding")!.ir;

function resultlessReviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-902-attribution",
    title: "Cause attribution fixture",
    description: "",
    column: "in-review",
    status: null,
    autoMerge: true,
    worktree: "rufu-902-attribution-worktree",
    dependencies: [],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    enabledWorkflowSteps: ["code-review"],
    workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", reviewKind: "plan" }],
    createdAt: "2026-11-07T00:00:00.000Z",
    updatedAt: "2026-11-07T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function recoveryStore(task: Task) {
  const seedWorkspaceCodeReviewContinuationIfIdle = vi.fn(async () => ({ seeded: true }));
  return {
    updateTaskAtomic: vi.fn(async (_id: string, reduce: (t: Task) => Partial<Task> | null) => { const patch = reduce(task); if (patch) Object.assign(task, patch); return task; }),
    getTask: vi.fn(async () => task),
    getSettings: vi.fn(async () => ({ autoMerge: true })),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: codingIr })),
    listWorkflowDefinitions: vi.fn(async () => [{ ir: codingIr }]),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle,
    listTasks: vi.fn(async () => []),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getAgentLogs: vi.fn(async () => []),
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    getProjectId: vi.fn(() => "rufu-902"),
  } as any;
}

function findingsWithCritical(): Array<Record<string, unknown>> {
  return [{ description: "critical leak", severity: "critical" }, { description: "high drift", severity: "high" }];
}

const authoredReviseFindings = [{ description: "real finding" }];

function parkCall(store: any) {
  const calls = (store.logEntry as any).mock.calls as Array<Array<any>>;
  return calls.find((c) => typeof c[1] === "string" && c[1].includes("remediation was not scheduled"));
}

async function driveAuthoredReviseDecline(options: {
  findings: Array<Record<string, unknown>>;
  fixImpl?: (...args: any[]) => Promise<boolean>;
}) {
  const live = resultlessReviewTask({
    workflowStepResults: [
      { workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" },
      {
        workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", reviewKind: "code", verdict: "REVISE",
        findings: options.findings as any,
      },
    ],
  });
  const store = Object.assign(createMockStore(), recoveryStore(live));
  store.getTask.mockResolvedValue(live);
  const executor = new TaskExecutor(store, "rufu-902-attribution");
  vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
  vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
  const fixSpy = vi.spyOn(executor as any, "requestPreMergeOptionalStepFix")
    .mockImplementation(options.fixImpl ?? (async () => false));

  await (executor as any).handleGraphFailure(live, {
    disposition: "failed", outcome: "failure", reason: "review-revised", visitedNodeIds: ["code-review"],
    context: { "node:code-review:outcome": "failure", "node:code-review:value": "review-revised" },
  });
  return { live, store, fixSpy };
}

describe("RUFU-902 the park withholds the bypass against an unresolved critical finding", () => {
  beforeEach(() => resetExecutorMocks());

  it("withholds the offer and names the count when the failed row carries a critical finding", async () => {
    const { store, fixSpy } = await driveAuthoredReviseDecline({ findings: findingsWithCritical() });

    const park = parkCall(store);
    expect(park).toBeDefined();
    // The remedy is the owner sentence (3rd logEntry argument).
    const remedy = String(park[2]);
    expect(remedy).not.toContain("or apply the privileged review bypass");
    expect(remedy).toContain("bypass is withheld");
    expect(remedy).toContain("1 unresolved critical finding");
    /*
    FNXC:ReviewRemediationCriticalGate 2026-12-18-19:20 (RUFU-902):
    The symptom gate's literal pin: the intake's guessed cause attribution must never ride as the
    remedy for an unproven cause, gated or not.
    */
    expect(remedy).not.toContain("checkout or revision policy");
    expect(fixSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps the offer byte-identical when no unresolved critical finding exists (control)", async () => {
    const { store } = await driveAuthoredReviseDecline({ findings: authoredReviseFindings });

    const park = parkCall(store);
    expect(park).toBeDefined();
    const remedy = String(park[2]);
    expect(remedy).toContain("privileged review bypass");
    expect(remedy).not.toContain("bypass is withheld");
  });
});

describe("RUFU-902 the park names the honest decline residue", () => {
  beforeEach(() => resetExecutorMocks());

  it("names the silent variant when the producer declined with no explanation on the card", async () => {
    const { store } = await driveAuthoredReviseDecline({ findings: authoredReviseFindings });

    const park = parkCall(store);
    expect(park).toBeDefined();
    expect(String(park[1])).toContain("declined without any explanation landing on the card");
    expect(String(park[1])).not.toContain("declined with its own explanation");
  });

  it("names the narrated variant when the producer report carries a narrating outcome", async () => {
    /*
    FNXC:ReviewRemediationWitnessHonesty 2026-12-18-17:45 (RUFU-902):
    The report object is filled by the real producer in production; this seam pins that the report
    threaded from the call site reaches the classifier, so flipping `narrated` here flips the park
    sentence. The producer's own filling is unit-tested in the never-silent suite.
    */
    const { store } = await driveAuthoredReviseDecline({
      findings: authoredReviseFindings,
      fixImpl: async (_id: unknown, _task: unknown, _spec: unknown, opts: any) => {
        opts.report.narrated = true;
        return false;
      },
    });

    const park = parkCall(store);
    expect(park).toBeDefined();
    expect(String(park[1])).toContain("declined with its own explanation recorded on the card above this line");
    expect(String(park[1])).not.toContain("declined without any explanation");
  });
});

describe("RUFU-902 the classifier split and gating units", () => {
  const inputs = {
    paused: false,
    verdictlessRerunDeclined: false,
    remediationRoundProven: false,
    producerInvoked: true,
  };

  it("defaults the residue to the silent variant when no report is supplied", () => {
    const decline = classifyReviewLaneRemediationDecline({ ...inputs });
    expect(decline.cause).toBe("producer-declined-silent");
    expect(decline.clause).toContain("declined without any explanation landing on the card");
  });

  it("reports the narrated variant when the report says narrated", () => {
    const decline = classifyReviewLaneRemediationDecline({ ...inputs, producerReport: { scheduled: false, narrated: true } });
    expect(decline.cause).toBe("producer-declined-narrated");
    expect(decline.clause).toContain("declined with its own explanation recorded on the card above this line");
  });

  it("the round-proven owner never offers the bypass, gated or not", () => {
    const ungated = classifyReviewLaneRemediationDecline({ ...inputs, remediationRoundProven: true, producerInvoked: false });
    const gated = classifyReviewLaneRemediationDecline({ ...inputs, remediationRoundProven: true, producerInvoked: false, unresolvedCriticalFinding: true, unresolvedCriticalFindingCount: 2 });
    expect(ungated.owner).not.toContain("privileged review bypass");
    expect(gated.owner).toBe(ungated.owner);
  });

  it("withholds the offer in the verdictless, retained-refusal, and producer-not-reached arms when gated", () => {
    const gated = classifyReviewLaneRemediationDecline({ ...inputs, verdictlessRerunDeclined: true, producerInvoked: false, unresolvedCriticalFinding: true, unresolvedCriticalFindingCount: 1 });
    expect(gated.cause).toBe("verdictless-rerun-declined");
    expect(gated.owner).toContain("bypass is withheld");
    expect(gated.owner).toContain("1 unresolved critical finding");
    expect(gated.owner).not.toContain("or apply the privileged review bypass");

    const retained = classifyReviewLaneRemediationDecline({ ...inputs, retainedRefusal: "revision-budget-exhausted", producerInvoked: false, unresolvedCriticalFinding: true, unresolvedCriticalFindingCount: 3 });
    expect(retained.owner).toContain("bypass is withheld");
    expect(retained.owner).toContain("3 unresolved critical finding");

    const notReached = classifyReviewLaneRemediationDecline({ ...inputs, producerInvoked: false, unresolvedCriticalFinding: true, unresolvedCriticalFindingCount: 1 });
    expect(notReached.cause).toBe("producer-not-reached");
    expect(notReached.owner).toContain("bypass is withheld");
  });

  it("gating leaves the clause byte-identical and the ungated owner is the pre-RUFU-902 text", () => {
    const ungated = classifyReviewLaneRemediationDecline({ ...inputs, verdictlessRerunDeclined: true, producerInvoked: false });
    const gated = classifyReviewLaneRemediationDecline({ ...inputs, verdictlessRerunDeclined: true, producerInvoked: false, unresolvedCriticalFinding: true, unresolvedCriticalFindingCount: 1 });
    expect(gated.clause).toBe(ungated.clause);
    expect(ungated.owner).toBe("Owner: the operator. The reviewer never produced an opinion, so there is nothing for an executor to fix; the next state-changing action is an operator decision — replay the gate once the crash cause is gone, or apply the privileged review bypass when this failed gate is known to be non-blocking.");
  });

  it("the ungated producer residue owner keeps the pre-RUFU-902 bypass tail", () => {
    const silent = classifyReviewLaneRemediationDecline({ ...inputs });
    expect(silent.owner).toContain("or apply the privileged review bypass when this failed gate is known to be non-blocking.");
  });
});

describe("RUFU-902 the leaf predicate and count helper cannot disagree", () => {
  const corpus: Array<Array<WorkflowReviewFinding> | undefined> = [
    undefined,
    [],
    [finding({})],
    [finding({ severity: "high" })],
    [finding({ severity: "critical" })],
    [finding({ severity: "critical", resolution: "open" })],
    [finding({ severity: "critical", resolution: "resolved-in-review" })],
    [finding({ severity: "critical", resolution: "superseded" }), finding({ severity: "critical" })],
    [finding({ severity: "critical", resolution: "dispute-upheld" }), finding({ severity: "critical", resolution: "open" })],
  ];

  it("predicate true iff count > 0 across the whole corpus", () => {
    for (const rows of corpus) {
      expect(offersBypassAgainstUnresolvedCritical(rows)).toBe(countUnresolvedCriticalFindings(rows) > 0);
    }
  });

  it("counts only unresolved criticals", () => {
    expect(countUnresolvedCriticalFindings(undefined)).toBe(0);
    expect(countUnresolvedCriticalFindings([finding({ severity: "critical" }), finding({ severity: "critical", resolution: "open" }), finding({ severity: "high" })])).toBe(2);
  });
});

/*
FNXC:ReviewRemediationDiagnosticDelivery 2026-12-18-19:10 (RUFU-902):
Step 4 acceptance — shape D plus the hostile-sink family. The park and the decline decision stay
byte-identical under every sink failure; the rejecting/throwing cases produce the
`task:review-remediation-decline-undiagnosed` row; the hanging audit sink is absorbed by the
bounded seam without a real-timer wait.
*/
const UNDIAGNOSED_MUTATION = "task:review-remediation-decline-undiagnosed";

function undiagnosedRows(store: any): Array<Record<string, any>> {
  return (store.recordRunAuditEvent.mock.calls as Array<[Record<string, any>]>)
    .map((call) => call[0])
    .filter((row) => row?.mutationType === UNDIAGNOSED_MUTATION);
}

describe("RUFU-902 the diagnostic survives its own sink", () => {
  beforeEach(() => resetExecutorMocks());

  it("the park write goes through the ladder: rejecting sink parks and emits the row", async () => {
    const live = resultlessReviewTask({
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" },
        {
          workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", reviewKind: "code", verdict: "REVISE",
          findings: authoredReviseFindings as any,
        },
      ],
    });
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    // Hostile sink: every History write rejects.
    store.logEntry = vi.fn(async () => { throw new Error("history sink down"); });
    const executor = new TaskExecutor(store, "rufu-902-attribution");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
    vi.spyOn(executor as any, "requestPreMergeOptionalStepFix").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "review-revised", visitedNodeIds: ["code-review"],
      context: { "node:code-review:outcome": "failure", "node:code-review:value": "review-revised" },
    });

    // Two ladder attempts, then the loss is recorded — not swallowed.
    expect((store.logEntry as any).mock.calls.filter((c: any[]) => typeof c[1] === "string" && c[1].includes("remediation was not scheduled"))).toHaveLength(2);
    const rows = undiagnosedRows(store);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata).toMatchObject({
      taskId: live.id,
      workflowStepId: "code-review",
      cause: "producer-declined-silent",
      outcome: "undiagnosed",
    });
    // The decline decision and the park badge are byte-identical: the badge write is independent
    // of the History sink and still carries the cause-bearing sentence.
    const parkPatch = (store.updateTask.mock.calls as Array<Array<any>>)
      .map((call) => call[1])
      .find((patch) => patch && patch.status === "failed");
    expect(parkPatch).toBeDefined();
    expect(String(parkPatch.error)).toContain("remediation was not scheduled");
  });

  it("a throwing sink parks and records the row exactly once", async () => {
    const live = resultlessReviewTask({
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" },
        {
          workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", reviewKind: "code", verdict: "REVISE",
          findings: authoredReviseFindings as any,
        },
      ],
    });
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    store.logEntry = vi.fn(() => { throw new Error("history sink exploded"); });
    const executor = new TaskExecutor(store, "rufu-902-attribution");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
    vi.spyOn(executor as any, "requestPreMergeOptionalStepFix").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "review-revised", visitedNodeIds: ["code-review"],
      context: { "node:code-review:outcome": "failure", "node:code-review:value": "review-revised" },
    });

    expect((store.logEntry as any).mock.calls.filter((c: any[]) => typeof c[1] === "string" && c[1].includes("remediation was not scheduled"))).toHaveLength(2);
    expect(undiagnosedRows(store)).toHaveLength(1);
    const parkPatch = (store.updateTask.mock.calls as Array<Array<any>>)
      .map((call) => call[1])
      .find((patch) => patch && patch.status === "failed");
    expect(parkPatch).toBeDefined();
    expect(String(parkPatch.error)).toContain("remediation was not scheduled");
  });
});

describe("RUFU-902 the delivery ladder under hostile sinks (unit)", () => {
  const input: RemediationDiagnosticDeliveryInput = {
    taskId: "RUFU-902-ladder",
    workflowStepId: "code-review",
    cause: "producer-declined-silent",
    message: "remediation was not scheduled: test sentence",
    remedy: "Owner: the operator.",
    agentId: "graph-failure",
  };

  it("an absent sink returns undiagnosed without throwing", async () => {
    const outcome = await deliverRemediationDiagnostic({}, input);
    expect(outcome).toBe("undiagnosed");
  });

  it("a rejecting sink records the undiagnosed row after one retry", async () => {
    const recordRunAuditEvent = vi.fn(async () => undefined);
    const store = {
      logEntry: vi.fn(async () => { throw new Error("down"); }),
      recordRunAuditEvent,
    };
    const outcome = await deliverRemediationDiagnostic(store, input);
    expect(outcome).toBe("undiagnosed");
    expect(store.logEntry).toHaveBeenCalledTimes(2);
    const rows = (recordRunAuditEvent.mock.calls as Array<[Record<string, any>]>)
      .map((call) => call[0])
      .filter((row) => row.mutationType === UNDIAGNOSED_MUTATION);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata.outcome).toBe("undiagnosed");
  });

  it("a retry that succeeds records recovered-retry", async () => {
    const recordRunAuditEvent = vi.fn(async () => undefined);
    let calls = 0;
    const store = {
      logEntry: vi.fn(async () => {
        calls++;
        if (calls === 1) throw new Error("transient");
      }),
      recordRunAuditEvent,
    };
    const outcome = await deliverRemediationDiagnostic(store, input);
    expect(outcome).toBe("recovered-retry");
    const rows = (recordRunAuditEvent.mock.calls as Array<[Record<string, any>]>)
      .map((call) => call[0])
      .filter((row) => row.mutationType === UNDIAGNOSED_MUTATION);
    expect(rows).toHaveLength(1);
    expect(rows[0].metadata.outcome).toBe("recovered-retry");
  });

  it("a first-attempt success emits no row", async () => {
    const recordRunAuditEvent = vi.fn(async () => undefined);
    const store = { logEntry: vi.fn(async () => undefined), recordRunAuditEvent };
    const outcome = await deliverRemediationDiagnostic(store, input);
    expect(outcome).toBe("delivered");
    expect(recordRunAuditEvent).not.toHaveBeenCalled();
  });

  it("a hanging audit sink is absorbed by the bounded seam without a real-timer wait", async () => {
    vi.useFakeTimers();
    try {
      const store = {
        logEntry: vi.fn(async () => { throw new Error("down"); }),
        // The audit sink never settles — the bounded seam must absorb it.
        recordRunAuditEvent: vi.fn(() => new Promise(() => undefined)),
      };
      const settled = deliverRemediationDiagnostic(store, input);
      let finished = false;
      void settled.then(() => { finished = true; });
      // Advance past the seam's own bound; no wall-clock wait is ever taken.
      await vi.advanceTimersByTimeAsync(RUN_AUDIT_EMIT_TIMEOUT_MS + 50);
      expect(finished).toBe(true);
      expect(await settled).toBe("undiagnosed");
    } finally {
      vi.useRealTimers();
    }
  });
});