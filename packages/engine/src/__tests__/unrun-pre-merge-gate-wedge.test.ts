import { leaseAwareClaimOccupancy } from "./claim-occupancy-test-helpers.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildPreMergeGateApprovalBlocker,
  GATE_RESEED_REGISTER_METADATA_KEY,
  findUnrunRequiredPreMergeStepIds,
  getBuiltinWorkflow,
  getLatestFailedPreMergeReviewStep,
  getTaskMergeBlocker,
  isPreMergeStepsNotRunRefusal,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  type Task,
  type TaskDetail,
} from "@fusion/core";

import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { ProjectEngine } from "../project-engine.js";
import { SelfHealingManager } from "../self-healing.js";
import { createWorkflowColumnBoundary } from "../workflows/workflow-column-boundary.js";
import { rerouteSingularStaleContentToReview } from "../merge/stale-content-review-reroute.js";
import {
  classifyUnrunGatePark,
  IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX,
  IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE,
  isEngineAuthoredInReviewStallPark,
  isRecoverableUnrunGatePark,
  MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES,
} from "../merge/pre-merge-gate-reseed.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";

const run = vi.hoisted(() => vi.fn());
vi.mock("../workflows/workflow-graph-task-runner.js", () => ({
  WorkflowGraphTaskRunner: class {
    run = run;
  },
}));

import { executeWorkflowGraph } from "../executor/execute-workflow-graph.js";
/*
FNXC:MissingGateStallParkRecovery 2026-12-13-01:35 (RUFU-656):
The fell-back close assertion consumes the SAME exported literal the producer writes, per the
RefusalOwnership rule. RUFU-1294 re-labelled the fell-back close from the ambiguous
`workflow-continuation-failed` to the cause-accurate `workflow-continuation-graph-unresolved`; this
assertion encoded the old literal and was failing on the base before this card's change.
*/
import { CONTINUATION_CLOSE_LAST_ERROR } from "../executor/continuation-close-cause.js";

const task = {
  id: "FN-9243",
  column: "in-review",
  autoMerge: true,
  steps: [],
  workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", reviewKind: "plan" }],
  enabledWorkflowSteps: ["security-review", "code-review"],
} as TaskDetail;

function deps(transitions: ReturnType<typeof vi.fn>, handleGraphFailure: ReturnType<typeof vi.fn>) {
  const noop = vi.fn();
  const store = {
    getSettings: vi.fn(async () => ({})),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: [] })),
    getTask: vi.fn(async () => task),
    logEntry: vi.fn(async () => undefined),
    listWorkflowWorkItemsForTask: vi.fn(async () => [{ id: "continuation-1", taskId: task.id, nodeId: "security-review", kind: "task", state: "running", leaseOwner: "executor:FN-9243" }]),
    transitionWorkflowWorkItem: transitions,
  };
  return {
    store,
    options: {},
    activeWorkflowGraphAbortControllers: new Map(), userCanceledTaskIds: new Set(), clearPausedAborted: noop,
    workflowAgentCapacity: {} as any, activeWorkflowAuthorities: new Map(), activeWorkflowPrincipals: new Map(), graphColumnAgentResolver: new Map(),
    graphExecuteSelfRequeued: new Set(), graphRethinkNarrations: new Map(), graphRouting: new Set(), graphSeamGoverningNodeId: new Map(), graphSeamSkillName: new Map(), graphSeamThinkingLevel: new Map(), graphStepActiveContext: new Map(), graphStepRunOnce: new Map(), graphStepSessionPinned: new Set(), graphToolFailureRunCursors: new Map(), graphUnattendedRuns: new Set(), workflowGateActivityPrincipals: new Map(), outerConcurrencyClaims: new Set(), processWideGraphRouting: new Set(),
    getRunContextFor: () => undefined, advanceNoMergeWorkflowToCompleteColumn: noop, applyGraphRethinkReset: noop, buildBranchPersistence: noop, buildCodeNodeRunner: noop, buildColumnBoundaryHooks: noop, buildForeachWorktreeDeps: noop, buildParseStepsDeps: noop, buildStepInstancePersistence: noop, createAuthoritativeWorkflowPrimitives: noop, createAuthoritativeWorkflowSeams: noop, finalizeMergeConfirmedWorkflowGraphTask: noop, handleGraphFailure,
    isLiveSharedBranchGroupMember: async () => false, prepareGraphNodeExecution: noop, readTaskArtifact: async () => "artifact", recoverMissingRequiredArtifacts: noop, requestPreMergeOptionalStepFix: noop, completePlanReviewNoOp: noop, holdPlanReviewNoOpContinuation: noop, runGraphCustomNode: noop, terminateAllChildren: noop,
  } as any;
}

/*
FNXC:PreMergeApproval 2026-09-02-11:05:
FN-9243 requires production owners—not helper-only seams—to re-seed an enabled review gate with no
result row while preserving the merge refusal until that real gate returns a verdict. The same wedge
must prove self-healing suppresses its doomed merge enqueue, merge admission schedules the producer,
and stale-content re-entry stays in review when its authored gate is in WIP.
*/
const codingIr = getBuiltinWorkflow("builtin:coding")!.ir;

function resultlessReviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-9243-resultless",
    title: "Resultless review gate",
    description: "",
    column: "in-review",
    status: null,
    autoMerge: true,
    worktree: "/tmp/fn-9243-resultless",
    dependencies: [],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    enabledWorkflowSteps: ["code-review"],
    workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", reviewKind: "plan" }],
    createdAt: "2026-09-03T00:00:00.000Z",
    updatedAt: "2026-09-03T00:00:00.000Z",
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
    listTasks: vi.fn(async (options?: { column?: string }) => options?.column === "in-review" ? [task] : []),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    /*
    FNXC:WorkflowPassCacheFixture 2026-11-02-03:37 (RUFU-318):
    RUFU-584 (`58d561b1c1`) made `SelfHealingManager.batchWorkflowIrCache()` read
    `store.workflowDefinitionEpoch()` unconditionally (self-healing.ts:1429). This hand-rolled fake did not
    implement it, so EVERY sweep threw on the first cache read and its outer catch collapsed the whole pass
    into one `log.warn` — 8 repair cases here died asserting nothing had seeded. The real `TaskStore` owns
    both counters (core/src/store.ts:754); a constant epoch is the correct fake because no case in this file
    writes a workflow selection or definition mid-pass, so cache invalidation is never the subject. The
    one case that DOES re-resolve a changed selection asserts through `getTaskWorkflowSelectionAsync`, which
    the sweep reads directly, not through the epoch cache.

    FNXC:WorkflowBatchCacheEpoch 2026-11-18-02:35 (RUFU-686: collapse of the RUFU-300 duplicate block):
    RUFU-300 (2026-11-01-19:16) had independently repaired this seam - base-proved: 8 legs here plus 6 in
    `verdictless-pre-merge-gate-rerun.test.ts` failing identically at d3a59f0491 with `Mergeable review
    recovery failed: this.store.workflowDefinitionEpoch is not a function`; same precedent as
    `self-healing-stale-overlap-blocker.test.ts` and `self-healing-agent-link-drift.test.ts` - but its block
    landed as DUPLICATES of keys already in this literal: a second `workflowDefinitionEpoch` plus
    `getStaleReviewCallbackWaiverReceipts` and `getProjectId` duplicating the FNXC:StaleReviewWaiverFixture
    pair below. Object literals resolve duplicate keys last-one-wins, so the values in force today are
    exactly the surviving ones (epoch 0, waiver ledger `vi.fn(async () => [])`, project id "fn-9243") and the
    earlier lines - including `getProjectId: vi.fn().mockReturnValue("test-project")` - were dead code that
    read as configuration. The collapse therefore keeps the winning pair: keeping "test-project" would flip
    a live fixture value. ESLint's global ignores exclude engine `__tests__`, so `no-dupe-keys` could never
    fire and the duplication stayed invisible. The removed block's facts are folded here; no assertion
    changed.
    */
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getAgentLogs: vi.fn(async () => []),
    /*
    FNXC:StaleReviewWaiverFixture 2026-10-02-15:59 (RUFU-452):
    This fake is handed straight to `ProjectEngine.resolveMergeGateBlocker` by the merge-admission case
    below, and FN-9429 (`6e4ab56f44`) made that door read the durable stale-review-callback waiver ledger
    (`store.getStaleReviewCallbackWaiverReceipts` + `store.getProjectId`) without updating this fixture — so
    the case died on `store.getStaleReviewCallbackWaiverReceipts is not a function` at branch point
    4efb3946d6, before RUFU-452 touched this lane (base-proved by running the single case at that SHA).
    A receipt is only ever a SUPPRESSION of a blocker proven stale, so an empty ledger plus a project id
    keeps every blocker assertion in this file asserting what it always asserted.
    */
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    getProjectId: vi.fn(() => "fn-9243"),
  } as any;
}

describe("unrun pre-merge gate wedge regression", () => {
  beforeEach(() => resetExecutorMocks());

  it("re-seeds the resultless review-lane fixture through the graph-failure production sink", async () => {
    const live = resultlessReviewTask();
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    const executor = new TaskExecutor(store, "/tmp/fn-9243-resultless");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "remediation-not-scheduled", visitedNodeIds: ["code-review"], context: { "node:code-review:outcome": "failure", "node:code-review:value": "remediation-not-scheduled" },
    });

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: live.id, nodeId: "code-review", state: "runnable", sourceColumn: "in-review",
    }), leaseAwareClaimOccupancy);
    expect(store.logEntry).toHaveBeenCalledWith(live.id, expect.stringContaining("re-seeded at unrun pre-merge gate"), undefined, undefined);
  });

  /*
  FNXC:UnreportedDispatchBudget 2026-12-01-00:51 (RUFU-1258):
  The same production sink, one guard later. RUFU-1067's operator read "Workflow graph run ended after task
  already advanced to 'done' - no further action needed" fourteen times in three hours, because the arm that
  logs a benign-looking line is the same arm a refused re-seed falls through to. The refusal must therefore be
  NAMED at the surface the operator already reads, while a genuinely advanced run keeps the old sentence
  byte-for-byte (`workspace-code-review-revise-remediation.test.ts` pins that line for the run that really did
  advance, and this case asserts only the new class). No park, no pause, no notice is written here - the
  sentence is the whole deliverable at this seam.
  */
  it("names the spent unreported-dispatch budget at the graph-failure sink instead of claiming nothing happened", async () => {
    const live = resultlessReviewTask();
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    store.listWorkflowWorkItemsForTask.mockResolvedValue(
      [0, 1, 2].map((index) => ({
        id: index + 1,
        taskId: live.id,
        nodeId: "code-review",
        kind: "task",
        state: "failed",
        lastError: "workflow-continuation-failed",
        attempt: 0,
        runId: `${live.id}:unrun-pre-merge-gate-reseed:code-review:${index}`,
        createdAt: new Date(Date.parse("2026-11-30T10:00:00.000Z") + index * 60_000).toISOString(),
      })),
    );
    const executor = new TaskExecutor(store, "/tmp/fn-9243-resultless");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "remediation-not-scheduled", visitedNodeIds: ["code-review"], context: { "node:code-review:outcome": "failure", "node:code-review:value": "remediation-not-scheduled" },
    });

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    const written = store.logEntry.mock.calls.map((call: unknown[]) => String(call[1]));
    const stopLine = written.find((line: string) => line.includes("automatic re-seeding stopped"));
    expect(stopLine).toBeDefined();
    expect(stopLine).toContain("code-review");
    expect(stopLine).toContain(`${MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES} of ${MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES}`);
    // The line that made the loop invisible is no longer what this card's History shows.
    expect(written.some((line: string) => line.includes("no further action needed"))).toBe(false);
  });

  /*
  FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC1 symptom (d)):
  RUFU-204's shape through the graph-failure sink: the graph run ends in review while the latest
  pre-merge row is Code Review `failed` with NO verdict (the reviewer session died). Scheduling
  review remediation for that row asks the executor to fix findings nobody authored, and the
  "remediation was not scheduled" park below it is how RUFU-204 became operator-bypass-only. The
  sink must instead re-seed the gate for a fresh run — no verdict fabricated, no move backward —
  and never enter the remediation branch at all.
  */
  it("re-runs a verdict-less failed gate through the graph-failure sink instead of scheduling remediation", async () => {
    const live = resultlessReviewTask({
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" },
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", reviewKind: "code" },
      ],
    });
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    const executor = new TaskExecutor(store, "/tmp/fn-9243-resultless");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
    const fixSpy = vi.spyOn(executor as any, "requestPreMergeOptionalStepFix").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "gate-session-died", visitedNodeIds: ["code-review"], context: { "node:code-review:outcome": "failure", "node:code-review:value": "gate-session-died" },
    });

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: live.id, nodeId: "code-review", state: "runnable", sourceColumn: "in-review",
    }), leaseAwareClaimOccupancy);
    expect(store.logEntry).toHaveBeenCalledWith(live.id, expect.stringContaining("whose last run died without a verdict"), undefined, undefined);
    expect(fixSpy).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalledWith(live.id, expect.stringContaining("remediation was not scheduled"), expect.anything(), expect.anything());
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:merge-unrun-pre-merge-gate-rerouted",
      metadata: expect.objectContaining({ taskId: live.id, reason: "verdictless-seeded", source: "graph-failure" }),
    }));
  });

  /*
  FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC3):
  Exhaustion must still park with an operator-actionable message. With the persisted rerun budget already
  spent (three fixed-marker log entries), the sink declines to re-seed and the card parks.

  FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958): the paragraph below this block used to end
  "byte-identical to what an authored REVISE whose remediation was declined sees below. The budget is the
  difference between the two cards; the park text must not be." That parity claim is now deliberately broken,
  and breaking it IS Step 3: the two cards need different doors. An authored REVISE whose remediation was
  declined waits for a revision — the right sentence names remediation. A card whose re-seed budget is spent
  has no revision pending at all; telling it to await remediation is what let it sit unreadable, so its
  sentence names the gate, the count the budget spent, and the two actions that remain (Retry re-arms, bypass
  the named gate). The parity that DOES still hold, and what the control below pins, is that an authored
  verdict keeps its remediation attempt and lands on the original park untouched.

  FNXC:NoVerdictRerunBudget 2026-10-01-04:20 (RUFU-452):
  The strikes live only on the durable row and the caller hands a slim projection (`log: []`) —
  the shape a board read produces — so the refusal is proved independent of the object the lane
  was invoked with. This lane re-reads the row itself at `handle-graph-failure.ts:269`, which is
  why it was the one producer whose numbering ever advanced (1→2→3 on 2026-09-24); the pre-fix
  red evidence for the projection-trusting counter therefore lives in the unit and sweep files,
  and this file owns the reachability claim: the cap bites through `handleGraphFailure`, not only
  through a direct helper call.
  */
  it("parks a verdict-less gate naming the gate, the exhausted count and both remedies once the budget is spent", async () => {
    const rerunMarkers = Array.from({ length: 3 }, () => ({
      timestamp: "2026-09-14T00:00:00.000Z",
      action: "[verdictless-gate-rerun] gate 'code-review'",
    }));
    const live = resultlessReviewTask({
      log: rerunMarkers as any,
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" },
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", reviewKind: "code" },
      ],
    });
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    Record the park's own fenced write by running its mutator against the live row, so the assertions below
    describe what would land on the board rather than what a helper was called with.
    */
    const parkPatches: Array<Record<string, unknown> | null> = [];
    const innerUpdateTaskAtomic = store.updateTaskAtomic.bind(store);
    store.updateTaskAtomic = vi.fn(async (id: string, mutate: (current: unknown) => unknown) => {
      parkPatches.push((mutate({ ...live, deletedAt: null }) ?? null) as Record<string, unknown> | null);
      return innerUpdateTaskAtomic(id, mutate);
    }) as never;
    const executor = new TaskExecutor(store, "/tmp/fn-9243-resultless");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
    const fixSpy = vi.spyOn(executor as any, "requestPreMergeOptionalStepFix").mockResolvedValue(false);

    await (executor as any).handleGraphFailure({ ...live, log: [] }, {
      disposition: "failed", outcome: "failure", reason: "gate-session-died", visitedNodeIds: ["code-review"], context: { "node:code-review:outcome": "failure", "node:code-review:value": "gate-session-died" },
    });

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fixSpy).not.toHaveBeenCalled();
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    This assertion used to require the generic "remediation was not scheduled" park. That fall-through was
    Step 3's target: an exhausted RE-SEED budget is not a declined remediation, and the sentence below it
    tells the operator to await a revision that will never be scheduled. The card now parks on its own
    disposition, which names the gate, the count the budget actually spent, and the two doors that remain.
    Lifecycle containment holds: `status` + `error` only, no column move, no pause, no backward transition.
    The "no remediation was requested" claim above is unchanged, and the authored-REVISE control below still
    lands on the old sentence — the two classes now say different things on purpose.
    */
    expect(store.logEntry).toHaveBeenCalledWith(
      live.id,
      expect.stringContaining("[gate-reseed-budget] required pre-merge gate 'code-review' re-seeded 3 of 3"),
      undefined,
      undefined,
    );
    const parkedPatch = parkPatches.find((patch) => typeof patch?.error === "string") as { status?: string; error?: string } | undefined;
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-06-00:40 (RUFU-958):
    The exhaustion row must stay inside the six keys docs/run-audit.md documents for this event — RUFU-217 and
    RUFU-490 each widened only the `reason` enum and each states "no metadata keys were added". A seventh key
    is drift every existing query of this event would have to absorb.
    */
    const exhaustionRow = (store.recordRunAuditEvent.mock.calls as unknown as Array<[Record<string, any>]>)
      .map((call) => call[0])
      .find((row) => row?.mutationType === "task:merge-unrun-pre-merge-gate-rerouted"
        && (row.metadata as Record<string, unknown>)?.reason === "rerun-budget-exhausted");
    expect(exhaustionRow).toBeDefined();
    expect(Object.keys(exhaustionRow!.metadata as object).sort()).toEqual(
      ["missingGateCount", "nodeId", "reason", "source", "taskId", "workflowStepId"],
    );
    expect(exhaustionRow!.target).toBe(live.id);
    expect(JSON.stringify(exhaustionRow!.metadata)).not.toContain("PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED");

    expect(parkedPatch?.status).toBe("failed");
    expect(parkedPatch?.error).toContain("PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED:");
    expect(parkedPatch?.error).toContain("'code-review'");
    expect(parkedPatch?.error).toContain("Retry the task");
    expect(parkedPatch?.error).toContain("fn_task_bypass_review");
    // Lifecycle containment: the park owns exactly two columns and never a lane move.
    expect(Object.keys(parkedPatch ?? {})).toEqual(["status", "error"]);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:merge-unrun-pre-merge-gate-rerouted",
      metadata: expect.objectContaining({ taskId: live.id, reason: "rerun-budget-exhausted", source: "graph-failure" }),
    }));
  });

  /*
  FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC3 control):
  The authored-REVISE control for the park-text parity claim above: a real reviewer verdict keeps
  its remediation attempt, and a declined attempt still lands on the same "remediation was not
  scheduled" park with identical text.
  */
  it("keeps the authored-REVISE remediation decline on the identical park", async () => {
    const live = resultlessReviewTask({
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" },
        { workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed", reviewKind: "code", verdict: "REVISE", findings: [{ description: "real finding" }] },
      ],
    });
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    const executor = new TaskExecutor(store, "/tmp/fn-9243-resultless");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);
    const fixSpy = vi.spyOn(executor as any, "requestPreMergeOptionalStepFix").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "review-revised", visitedNodeIds: ["code-review"], context: { "node:code-review:outcome": "failure", "node:code-review:value": "review-revised" },
    });

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(fixSpy).toHaveBeenCalledTimes(1);
    expect(store.logEntry).toHaveBeenCalledWith(live.id, expect.stringContaining("remediation was not scheduled"), expect.any(String), undefined);
  });

  it("uses the self-healing production sweep to seed an unrun gate and suppress merge enqueue", async () => {
    const live = resultlessReviewTask();
    const store = recoveryStore(live);
    const enqueueMerge = vi.fn(async () => undefined);

    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless", enqueueMerge } as any)
      .recoverMergeableReviewTasks();

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({ taskId: live.id, nodeId: "code-review" }), leaseAwareClaimOccupancy);
    expect(enqueueMerge).not.toHaveBeenCalled();
  });

  /*
  FNXC:LifecycleContainment 2026-09-02-22:41:
  RUFU-178 symptom (the RUFU-172 wedge, end to end): automatic remediation archived the failed
  Plan Review attempt into a verdict-less `skipped` carrier, so the gate had a result row but no
  approval — the classifier must call it not-run, the FN-9243 sweep must catch that blocker, and
  the seeded continuation must NOT name the planning-lane column the review card will never stand in.
  */
  /*
  FNXC:LifecycleContainment 2026-09-06 (retargeted from RUFU-178's re-seed assertion, merge FN-295):
  A remediation-archived carrier is NOT an unrun gate any more. FN-295 classifies it `not-approved`
  (gate-named merge-blocker) and recovers it via collateral restore or the FN-7720 audited bypass —
  and the merged `getLatestFailedPreMergeReviewStep` selects the carrier, so that bypass can reach
  it. This asserts the re-seed sweep keeps its hands off: no planning-lane re-seed, no doomed merge
  enqueue, and the carrier stays operator-recoverable.
  */
  it("does not re-seed a remediation-archived gate carrier (FN-295: not-approved, bypass-recoverable)", async () => {
    const live = resultlessReviewTask({
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [{
        workflowStepId: "plan-review", status: "skipped", reviewKind: "plan",
        remediationArchivedAt: "2026-09-02T20:00:00.000Z", remediationArchivedFromStatus: "failed",
        reviewInputFingerprint: "stale-fingerprint",
      }],
    });
    const store = recoveryStore(live);
    const enqueueMerge = vi.fn(async () => undefined);

    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless", enqueueMerge } as any)
      .recoverMergeableReviewTasks();

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(enqueueMerge).not.toHaveBeenCalled();
    expect(getTaskMergeBlocker(live, { requiredPreMergeStepIds: new Set(["plan-review", "code-review"]), mergeContent: { kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } } as any }))
      .toBe("task has enabled pre-merge workflow steps without a current approval (gate 'plan-review')");
    expect(getLatestFailedPreMergeReviewStep(live)).toMatchObject({ workflowStepId: "plan-review", status: "skipped" });
  });
it.each([false, true])("recovers a failed unrun gate after engine stall pause=%s without merging", async (paused) => {
    const live = resultlessReviewTask({ status: "failed", paused, workflowIrPin: "old-ir", workflowIrPinNodeId: "merge",
      pausedReason: paused ? "in-review-stall-deadlock" : undefined,
      error: "AUTO_MERGE_RETRY_REJECTED: Cannot merge FN-9243-resultless: task has enabled pre-merge workflow steps that never ran" });
    const store = recoveryStore(live);
    const enqueueMerge = vi.fn();
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless", enqueueMerge } as any).recoverMergeableReviewTasks();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "code-review" }), leaseAwareClaimOccupancy);
    expect(live).toMatchObject({ status: null, error: null, paused: false, column: "in-review", workflowIrPin: null, workflowIrPinNodeId: null });
    expect(enqueueMerge).not.toHaveBeenCalled();
  });

  it("reclassifies against a workflow selected after the failed-park claim", async () => {
    const live = resultlessReviewTask({
      status: "failed",
      enabledWorkflowSteps: ["code-review", "security-review"],
      error: "task has enabled pre-merge workflow steps that never ran",
    });
    const store = recoveryStore(live);
    const replacementIr = {
      ...codingIr,
      name: "replacement-review-workflow",
      nodes: codingIr.nodes.map((node) => node.id === "code-review" ? { ...node, id: "security-review" } : node),
    };
    let selection = { workflowId: "old-review-workflow", stepIds: ["code-review"] };
    store.getTaskWorkflowSelection.mockImplementation(() => selection);
    store.getTaskWorkflowSelectionAsync.mockImplementation(async () => selection);
    store.getWorkflowDefinition.mockImplementation(async (workflowId: string) => ({
      id: workflowId,
      ir: workflowId === "replacement-review-workflow" ? replacementIr : codingIr,
    }));
    store.listWorkflowDefinitions.mockResolvedValue([
      { id: "old-review-workflow", ir: codingIr },
      { id: "replacement-review-workflow", ir: replacementIr },
    ]);
    store.updateTaskAtomic.mockImplementation(async (_id: string, reduce: (task: Task) => Partial<Task> | null) => {
      const patch = reduce(live);
      if (patch) Object.assign(live, patch);
      selection = { workflowId: "replacement-review-workflow", stepIds: ["security-review"] };
      return live;
    });

    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();

    expect(live).toMatchObject({ status: null, error: null });
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "security-review" }), leaseAwareClaimOccupancy);
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalledWith(expect.objectContaining({ nodeId: "code-review" }));
  });

  it("retains the failed park when selection changes before its continuation seed", async () => {
    const error = "task has enabled pre-merge workflow steps that never ran";
    const live = resultlessReviewTask({ status: "failed", error });
    const store = recoveryStore(live);
    let selection = { workflowId: "old-review-workflow", stepIds: ["code-review"] };
    store.getTaskWorkflowSelection.mockImplementation(() => selection);
    store.getTaskWorkflowSelectionAsync.mockImplementation(async () => selection);
    store.seedWorkspaceCodeReviewContinuationIfIdle.mockImplementation(async (input: { expectedWorkflowSelection?: typeof selection }) => {
      selection = { workflowId: "replacement-review-workflow", stepIds: ["security-review"] };
      return input.expectedWorkflowSelection?.workflowId === selection.workflowId
        ? { seeded: true }
        : { seeded: false, reason: "workflow-selection-changed" };
    });

    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();

    expect(live).toMatchObject({ status: "failed", error });
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: "code-review",
      expectedWorkflowSelection: { workflowId: "old-review-workflow", stepIds: ["code-review"] },
    }), leaseAwareClaimOccupancy);
  });

  it.each([
    { userPaused: true }, { paused: true, pausedReason: "manual" },
    { deletedAt: "2026-09-01" }, { autoMerge: false }, { error: "unrelated failure" },
  ])("preserves operator holds and unrelated failures: %j", async (hold) => {
    const live = resultlessReviewTask({ status: "failed", error: "task has enabled pre-merge workflow steps that never ran", ...hold });
    const store = recoveryStore(live);
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("does not release an unrun-gate park while a continuation owns it", async () => {
    const live = resultlessReviewTask({ status: "failed", error: "task has enabled pre-merge workflow steps that never ran" });
    const store = recoveryStore(live);
    store.listWorkflowWorkItemsForTask.mockResolvedValue([{ state: "running" }]);
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("lets an operator pause win the recovery claim race", async () => {
    const live = resultlessReviewTask({ status: "failed", error: "task has enabled pre-merge workflow steps that never ran" });
    const store = recoveryStore(live);
    store.updateTaskAtomic.mockImplementation(async (_id: string, reduce: (t: Task) => unknown) => {
      live.userPaused = true;
      expect(reduce(live)).toBeNull();
      return live;
    });
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(live.status).toBe("failed");
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("retains a failure when unfinished implementation still blocks the gate", async () => {
    const live = resultlessReviewTask({ status: "failed", error: "task has enabled pre-merge workflow steps that never ran", steps: [{ name: "Implement", status: "pending" }] });
    const store = recoveryStore(live);
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("recovers the task in its renamed review lane", async () => {
    const live = resultlessReviewTask({ column: "checking", status: "failed", error: "task has enabled pre-merge workflow steps that never ran" });
    const store = recoveryStore(live);
    const ir = { ...codingIr, columns: codingIr.columns.map((column) => column.id === "in-review" ? { ...column, id: "checking" } : column),
      nodes: codingIr.nodes.map((node) => node.column === "in-review" ? { ...node, column: "checking" } : node) };
    store.getTaskWorkflowSelection.mockReturnValue({ workflowId: "custom-review", stepIds: ["code-review"] });
    store.getTaskWorkflowSelectionAsync.mockResolvedValue({ workflowId: "custom-review", stepIds: ["code-review"] });
    store.getWorkflowDefinition.mockResolvedValue({ id: "custom-review", ir });
    store.listWorkflowDefinitions.mockResolvedValue([{ id: "custom-review", ir }]);
    store.listTasks.mockImplementation(async (options: { column: string }) => options.column === "checking" ? [live] : []);
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "code-review", sourceColumn: "checking" }), leaseAwareClaimOccupancy);
    expect(live.column).toBe("checking");
    expect(live.status).toBeNull();
  });

  it("leaves unsupported workspace parks visible", async () => {
    const live = resultlessReviewTask({ status: "failed", error: "task has enabled pre-merge workflow steps that never ran", workspaceWorktrees: {} });
    const store = recoveryStore(live);
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(live.status).toBe("failed");
  });

  it("continues recovering other cards when one candidate cannot be inspected", async () => {
    const first = resultlessReviewTask({ id: "FN-broken", status: "failed", error: "task has enabled pre-merge workflow steps that never ran" });
    const live = resultlessReviewTask({ status: "failed", error: first.error });
    const store = recoveryStore(live);
    store.listTasks.mockImplementation(async (options: { column: string }) => options.column === "in-review" ? [first, live] : []);
    store.listWorkflowWorkItemsForTask.mockImplementation(async (id: string) => { if (id === first.id) throw new Error("temporary read failure"); return []; });
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(first.status).toBe("failed");
    expect(live.status).toBeNull();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({ taskId: live.id }), leaseAwareClaimOccupancy);
  });

  it.each([undefined, "still-pinned"])("recovers drift only after the stale pin was cleared: %s", async (workflowIrPin) => {
    const live = resultlessReviewTask({ status: "failed", workflowIrPin,
      error: "Workflow drift park: the workflow definition changed under this run. Stale IR pin cleared — requeue the task." });
    const store = recoveryStore(live);
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" }).recoverMergeableReviewTasks();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(workflowIrPin ? 0 : 1);
    expect(live.status).toBe(workflowIrPin ? "failed" : null);
  });

  it("uses merge admission to schedule the producer while retaining its blocker", async () => {
    const live = resultlessReviewTask();
    const store = recoveryStore(live);
    const engine = new ProjectEngine({ projectId: "fn-9243", workingDirectory: "/tmp/fn-9243-resultless", isolationMode: "in-process", maxConcurrent: 1, maxWorktrees: 1 } as any, { on: vi.fn(), off: vi.fn() } as any, { skipNotifier: true });
    /*
    FNXC:NoVerdictReviewRecovery 2026-09-24-04:54:
    Merge admission now probes no-verdict recovery before checking the pre-existing unrun-gate
    fixture. This isolated admission seam has no started runtime, so state the intended idle-queue
    condition explicitly instead of letting an uninitialized TaskStore hide the producer assertion.
    */
    vi.spyOn(engine, "isMergePending").mockResolvedValue(false);
    vi.spyOn(engine, "rerouteFailedNoVerdictPreMergeReview").mockResolvedValue("not-applicable");

    const blocker = await (engine as any).resolveMergeGateBlocker(store, live, { autoMerge: true });

    expect(blocker).toBe("task has enabled pre-merge workflow steps that never ran");
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({ taskId: live.id, nodeId: "code-review" }), leaseAwareClaimOccupancy);
  });

  it("lets the shipped stale-content reroute enter its WIP review gate in place", async () => {
    const live = resultlessReviewTask({ workflowStepResults: [{ workflowStepId: "code-review", status: "passed", reviewInputFingerprint: "stale" }] });
    const store = recoveryStore(live);
    const securityGate = { id: "security-review", kind: "optional-group", column: "in-progress", config: { name: "Security Review" } } as any;
    store.getTaskWorkflowSelection.mockReturnValue({ workflowId: "custom", stepIds: ["security-review"] });
    store.getWorkflowDefinition.mockResolvedValue({ ir: { ...codingIr, name: "custom", nodes: [securityGate] } });
    await rerouteSingularStaleContentToReview(store, live, {
      requiredPreMergeStepIds: new Set(["security-review"]), mergeContent: { kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } } as any,
    });
    const moveTask = vi.fn(async () => undefined);
    const boundary = createWorkflowColumnBoundary({ taskId: live.id, workflowId: "custom", ir: { ...codingIr, name: "custom", nodes: [securityGate], columns: [{ id: "in-progress", name: "WIP", traits: [{ trait: "wip" }] }, { id: "in-review", name: "Review", traits: [{ trait: "human-review" }, { trait: "merge-blocker" }] }] }, initialColumn: "in-review", moveTask });

    await expect(boundary.onNodeEntry(securityGate)).resolves.toEqual({ kind: "entered" });
    expect(moveTask).not.toHaveBeenCalled();
    expect(boundary.currentColumn()).toBe("in-review");
  });

  it("closes a fell-back dispatched continuation before handing the failure to recovery", async () => {
    run.mockResolvedValueOnce({ disposition: "fell-back", outcome: "failure", reason: "interpreter-error: Cannot move", visitedNodeIds: [] });
    const transitions = vi.fn(async (id: string, state: string, patch: object) => ({ id, state, ...patch }));
    const handleGraphFailure = vi.fn(async () => undefined);

    await executeWorkflowGraph(deps(transitions, handleGraphFailure), task, { alreadyClaimed: true });

    expect(run).toHaveBeenCalledTimes(1);
    expect(transitions).toHaveBeenCalledWith("continuation-1", "failed", {
      leaseOwner: null, leaseExpiresAt: null, lastError: CONTINUATION_CLOSE_LAST_ERROR.GRAPH_UNRESOLVED,
    });
    expect(handleGraphFailure).toHaveBeenCalledWith(task, expect.objectContaining({ disposition: "failed", reason: "interpreter-error: Cannot move" }));
  });

  it("holds the dispatched continuation when dependency configuration blocks Plan Review", async () => {
    run.mockResolvedValueOnce({
      disposition: "suspended",
      outcome: "failure",
      visitedNodeIds: ["plan-review"],
      context: { "node:plan-review:dependency-configuration-block": "diagnostic intentionally remains on the task" },
      suspension: { reason: "pause", nodeId: "plan-review", fromColumn: "in-review", toColumn: "in-review", irHash: "dependency-configuration-block" },
    });
    const transitions = vi.fn(async (id: string, state: string, patch: object) => ({ id, state, ...patch }));
    const handleGraphFailure = vi.fn(async () => undefined);

    await executeWorkflowGraph(deps(transitions, handleGraphFailure), task, { alreadyClaimed: true });

    expect(transitions).toHaveBeenCalledWith("continuation-1", "held", {
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: "dependency-configuration-blocked",
      blockedReason: "dependency-configuration-blocked",
    });
    expect(handleGraphFailure).not.toHaveBeenCalled();
  });
});

/*
FNXC:UnrunGateStallParkAdmission 2026-11-19-19:55 (RUFU-641, Symptom Verification):
Original symptom: a card in review whose mandatory pre-merge gate produced ZERO result rows and which the
engine's own stall watchdog parked stayed unrepairable forever - History showed no repair line, run-audit
held no `task:merge-unrun-gate-park-repaired` row, and every pass of self-healing left it untouched.
Exact reproduction: `status: "failed"` carrying the watchdog's own sentence as `error` (deadlock prefix +
stall code + repetition clause + the canonical never-ran blocker as its tail), `paused: true`,
`pausedReason: "in-review-stall-deadlock"`, and TWO required gates where the earlier one carries a `failed`
row with an authored `verdict: "REVISE"` while the later one has zero rows. Assertion it is gone: one pass of
`recoverMergeableReviewTasks` seeds the zero-row gate, clears the park, and writes the repair record, while
an unrelated pause reason, an operator pause, a soft delete, `autoMerge: false`, and an error a later failure
overwrote each stay refused and spend none of the starvation budget.

Why the two-gate fixture is mandatory: the older stall-park hall re-proves the LIVE merge blocker, and with
only one zero-row gate the bare sentence and the gate-named sentence are the same answer, so that hall
repairs the card and the handover this block is about never happens. With an earlier gate that is
not-approved, the live blocker names that gate, the older hall hands the card over, and this hall's own
classification is the only thing left deciding.
*/
describe("stall-parked never-ran gate admission (RUFU-641)", () => {
  beforeEach(() => resetExecutorMocks());

  const REQUIRED_GATE_IDS = new Set(["plan-review", "code-review"]);
  const SINGULAR_CONTENT = { kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } } as any;
  /** The plan-review row that makes the LIVE blocker name a gate instead of answering the bare sentence. */
  const AUTHORED_REVISE_ROW = { workflowStepId: "plan-review", status: "failed", verdict: "REVISE", reviewKind: "plan" };

  /**
   * Assembled from the production constants the stall-deadlock disposition itself composes
   * (`self-healing.ts`: `${IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX}${signal.code} — ${count}
   * ${IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE}${signal.reason}`), so neither the deadlock prefix nor the
   * observation clause is a hand-typed copy that can silently retire this fixture when the wording moves
   * (RUFU-851 exported the clause for exactly that reason).
   */
  const stallParkSentence = (reason: string) =>
    `${IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX}merge-blocker \u2014 3 ${IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE}${reason}`;

  function stallParkedCard(overrides: Partial<Task> = {}): Task {
    return resultlessReviewTask({
      status: "failed",
      mergeRetries: 3,
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [AUTHORED_REVISE_ROW],
      error: stallParkSentence(PRE_MERGE_STEPS_NOT_RUN_BLOCKER),
      ...overrides,
    });
  }

  function auditRows(store: any, mutationType: string) {
    return (store.recordRunAuditEvent.mock.calls as unknown as Array<[Record<string, any>]>)
      .map(([row]) => row)
      .filter((row) => row.mutationType === mutationType);
  }

  function historyLines(store: any): string[] {
    return (store.logEntry.mock.calls as unknown as Array<[string, string]>).map(([, action]) => action);
  }

  it("repairs the stall-parked never-ran gate the two filters used to disagree about", async () => {
    const live = stallParkedCard();

    // Premises, so the failure below can only be the admission decision itself.
    expect(isPreMergeStepsNotRunRefusal(live.error)).toBe(true);
    expect(findUnrunRequiredPreMergeStepIds(live, { requiredPreMergeStepIds: REQUIRED_GATE_IDS })).toEqual(["code-review"]);
    expect(isEngineAuthoredInReviewStallPark(live)).toBe(true);
    // RUFU-908 widened `classifyUnrunGatePark` with the additive `evidenceState` class key (this card
    // carries no witness, so the honest class is "never-ran"); the shape and the gate names are unchanged.
    expect(classifyUnrunGatePark(live, REQUIRED_GATE_IDS)).toEqual({ shape: "raw-blocker", missingGateIds: ["code-review"], evidenceState: "never-ran" });
    // Hall 1 admits this shape through its own dictionary and then hands it over: the LIVE blocker it
    // re-proves names plan-review, so it is not the bare never-ran sentence it was sent to clear.
    expect(isRecoverableUnrunGatePark(live)).toBe(true);
    expect(getTaskMergeBlocker({ ...live, status: undefined, paused: false } as Task, {
      requiredPreMergeStepIds: REQUIRED_GATE_IDS, mergeContent: SINGULAR_CONTENT,
    })).toBe(buildPreMergeGateApprovalBlocker("plan-review"));

    const store = recoveryStore(live);
    const enqueueMerge = vi.fn();
    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless", enqueueMerge } as any).recoverMergeableReviewTasks();

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: live.id, nodeId: "code-review" }), leaseAwareClaimOccupancy);
    expect(live).toMatchObject({ status: null, error: null, mergeRetries: 0, paused: false, pausedReason: null, column: "in-review" });
    // The repair re-runs the gate; it invents no approval of anything.
    expect(live.workflowStepResults).toEqual([AUTHORED_REVISE_ROW]);
    expect(historyLines(store)).toEqual(expect.arrayContaining([
      expect.stringContaining("re-seeded the workflow graph at the never-ran pre-merge gate 'code-review'"),
      expect.stringContaining("Cleared the raw-blocker merge park after re-seeding a fresh run of the never-ran gate 'code-review'"),
    ]));
    expect(enqueueMerge).not.toHaveBeenCalled();
    expect(auditRows(store, "task:merge-unrun-pre-merge-gate-rerouted").map((row) => row.metadata)).toEqual(
      expect.arrayContaining([expect.objectContaining({
        taskId: live.id, workflowStepId: "code-review", reason: "seeded", source: "self-healing", missingGateCount: REQUIRED_GATE_IDS.size,
      })]));
    const repaired = auditRows(store, "task:merge-unrun-gate-park-repaired");
    expect(repaired).toHaveLength(1);
    // RUFU-908: the paired park-repair rows carry the additive `evidenceState` class key (fixed enum,
    // ids/counts/enums only); this card carries no witness, so the honest class is "never-ran".
    expect(repaired[0].metadata).toEqual({
      taskId: live.id, workflowStepId: "code-review", missingGateCount: 1, source: "self-healing", outcome: "repaired",
      evidenceState: "never-ran",
    });
  });

  it("repairs the identical card when nothing paused it (pair control)", async () => {
    const live = stallParkedCard({ paused: false, pausedReason: undefined });
    const store = recoveryStore(live);

    await new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" } as any).recoverMergeableReviewTasks();

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: live.id, nodeId: "code-review" }), leaseAwareClaimOccupancy);
    expect(live).toMatchObject({ status: null, error: null, mergeRetries: 0 });
  });

  it("stops re-seeding a repaired card on the next pass", async () => {
    const live = stallParkedCard();
    const store = recoveryStore(live);
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" } as any);

    await manager.recoverMergeableReviewTasks();
    const seedCalls = store.seedWorkspaceCodeReviewContinuationIfIdle.mock.calls.length;
    const writes = store.updateTaskAtomic.mock.calls.length;
    const audits = store.recordRunAuditEvent.mock.calls.length;
    expect(seedCalls).toBeGreaterThan(0);
    expect(writes).toBeGreaterThan(0);

    await manager.recoverMergeableReviewTasks();

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(seedCalls);
    expect(store.updateTaskAtomic).toHaveBeenCalledTimes(writes);
    expect(store.recordRunAuditEvent).toHaveBeenCalledTimes(audits);
  });

  it.each([
    ["an unrelated automation pause", { pausedReason: "external-block" }],
    ["an operator pause", { userPaused: true }],
    ["a soft-deleted card", { deletedAt: "2026-09-01T00:00:00.000Z" }],
    ["auto-merge off", { autoMerge: false }],
    ["an error a later unrelated failure overwrote", { error: "Unrelated later failure: model unavailable" }],
  ])("refuses %s without spending a starvation attempt", async (_label, hold) => {
    const live = stallParkedCard(hold);
    const store = recoveryStore(live);
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" } as any);

    for (let pass = 0; pass < 4; pass++) await manager.recoverMergeableReviewTasks();

    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(auditRows(store, "task:merge-unrun-gate-park-repaired")).toHaveLength(0);
    expect(live).toMatchObject({ status: "failed" });
    // A refusal is not an attempt: four passes never exhaust the three-drop budget it never spent.
    expect(historyLines(store).some((line) => line.includes("Stopped never-ran gate park recovery"))).toBe(false);
  });

  it("spends the three-drop budget on refusals that actually reached the seed lane", async () => {
    const live = stallParkedCard();
    const store = recoveryStore(live);
    store.seedWorkspaceCodeReviewContinuationIfIdle.mockResolvedValue({ seeded: false, reason: "workflow-selection-changed" });
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/fn-9243-resultless" } as any);

    for (let pass = 0; pass < 3; pass++) await manager.recoverMergeableReviewTasks();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(3);
    expect(historyLines(store).some((line) => line.includes("Stopped never-ran gate park recovery after 3 attempts"))).toBe(true);

    await manager.recoverMergeableReviewTasks();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledTimes(3);
    expect(live).toMatchObject({ status: "failed", paused: true, pausedReason: "in-review-stall-deadlock" });
  });
});

/*
FNXC:GateReseedAbsoluteFloor 2026-12-06-01:05 (RUFU-958 Step 5):
The two swallows this step removes were the reason the class was invisible, not merely ugly.

(1) `resolveWorkflowIrForTask(...).catch(() => undefined)` made a failed store read indistinguishable from
"this workflow has no unrun gate", so the pass reached the benign fall-through sentence for a card that had
not advanced. The reproduction is the ORIGINAL incident shape, not the reported one: this project lands by
squash by default, so a card with nothing left to seed and a store that cannot answer read as "already
advanced - no further action needed" while it sat in review with zero gate rows.

(2) The FN-9243 sink's blanket `.catch(() => undefined)` on the whole IIFE folded THREE different facts — a
read that threw, a seed that threw, and a budget refusal — into one silence. The refusal is the one that must
never be silent, and it now parks. A read failure still degrades, but it degrades LOUDLY: an error line, a
card line naming the failed stage, and an audit row, and it never reaches the advanced sentence.
*/
describe("the unrun-gate sink reports what it could not read", () => {
  beforeEach(() => resetExecutorMocks());

  it("reports a throwing workflow-definition read instead of claiming the card advanced", async () => {
    const live = resultlessReviewTask();
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    /*
    The reproduction: a store read inside the FN-9243 sink's own try dies mid-pass, exactly as a contended
    store does under load. Whichever leg of the gate resolution refuses — the settings read here is the one
    this block awaits before the seed — the pass must REPORT the failure, because before this step the whole
    IIFE ended `.catch(() => undefined)` and every read failure looked like "nothing to seed".
    */
    store.getSettings.mockRejectedValue(new Error("connection terminated"));
    const executor = new TaskExecutor(store, "/tmp/rufu-958-swallow");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "remediation-not-scheduled", visitedNodeIds: ["code-review"],
      context: { "node:code-review:outcome": "failure", "node:code-review:value": "remediation-not-scheduled" },
    });

    const lines = (store.logEntry.mock.calls as unknown as Array<[string, string]>).map((call) => call[1]);

    // The card is NOT advanced: it still sits in review with no gate row, so the old sentence is a lie.
    expect(lines.some((line) => line.includes("already advanced"))).toBe(false);
    expect(lines.some((line) => line.includes("[gate-reseed-read-failed]"))).toBe(true);
    const refusalRow = (store.recordRunAuditEvent.mock.calls as unknown as Array<[Record<string, any>]>)
      .map((call) => call[0])
      .find((row) => row?.mutationType === "task:merge-unrun-pre-merge-gate-rerouted-no-action");
    expect(refusalRow?.metadata).toEqual(expect.objectContaining({ reason: "read-failed", source: "graph-failure" }));
    // A read failure is not an attempt: nothing was seeded and no disposition was written.
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(live.status).not.toBe("failed");
  });

  it("parks rather than falling through when the budget refusal arrives through the sink", async () => {
    const live = resultlessReviewTask({
      sourceMetadata: {
        [GATE_RESEED_REGISTER_METADATA_KEY]: {
          gates: { "code-review": { attempts: 3, lane: "graph-failure-unrun-sink", lastAt: "2026-12-05T00:00:00.000Z" } },
        },
      },
    });
    const store = Object.assign(createMockStore(), recoveryStore(live));
    store.getTask.mockResolvedValue(live);
    const executor = new TaskExecutor(store, "/tmp/rufu-958-refusal");
    vi.spyOn(executor as any, "routeRetryableRemediationGraphFailureToPreMergeFix").mockResolvedValue(false);
    vi.spyOn(executor as any, "routeGraphFailureToExecutionResume").mockResolvedValue(false);

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed", outcome: "failure", reason: "remediation-not-scheduled", visitedNodeIds: ["code-review"],
      context: { "node:code-review:outcome": "failure", "node:code-review:value": "remediation-not-scheduled" },
    });

    const lines = (store.logEntry.mock.calls as unknown as Array<[string, string]>).map((call) => call[1]);
    // Before this step the budget refusal was swallowed and this exact card read "already advanced".
    expect(lines.some((line) => line.includes("already advanced"))).toBe(false);
    expect(live.error).toContain("PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED");
    expect(live.error).toContain("'code-review'");
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });
});
