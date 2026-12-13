/*
FNXC:MissingGateStallParkRecovery 2026-12-12-22:55:
The exact recorded shape of RUFU-386 (measured 2026-10-14T00:13Z): a review-lane card the engine parked
with its OWN bare stall-deadlock sentence - the watchdog error overwrote `error` with
`In-review stall deadlock: <code> — N <observation clause><signal.reason>`, and this card's tail is
`No worktree on disk and merge not confirmed`, which embeds NO not-run refusal - while a required
pre-merge gate has ZERO result rows, the deliverer is already landed (no worktree, no branch,
`mergeDetails: null`), and `fn task reconcile` answers `workflow-approval-blocked`.

Before RUFU-656 this class had no repair owner on three independent arms:
`classifyVerdictlessGatePark` keeps zero rows operator-owned (exactly one verdict-less row required),
`classifyUnrunGatePark`'s error-content arm requires `isPreMergeStepsNotRunRefusal(error)` and the bare
sentence carries none, and `isRecoverableUnrunGatePark` matches only the `AUTO_MERGE_RETRY_REJECTED`
wrap or the workflow-drift park. The card stayed `failed` in `in-review` forever.

The repair rides the shipped never-ran-gate hall (`routeUnrunGateParkBackToReview`): one additive
admission arm in `classifyUnrunGatePark` under shape `"stall-deadlock"`, with a conjunction heavier
than every existing arm - and the card WITH a verdict-less failed required row stays owned by
RUFU-391/217, never double-owned. The reconcile fence keeps answering `workflow-approval-blocked`
forever (documented invariant: external landing proves content reachability, not workflow approval),
and its refusal carrier names the never-ran gate with its `missing` state.

The fake store APPLIES patches and implements `updateTaskAtomic` (CAS): a harness that only records
`updates.push(...)` cannot detect either the clear or its refusal (the RUFU-402/RUFU-559 lesson).
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  getBuiltinWorkflow,
  isPreMergeStepsNotRunRefusal,
  findUnrunRequiredPreMergeStepIds,
  findVerdictLessFailedRequiredGates,
  type Settings,
  type Task,
  type TaskStore,
  type WorkflowStepResult,
} from "@fusion/core";

import { resetExecutorMocks } from "./executor-test-helpers.js";
import { SelfHealingManager } from "../self-healing.js";
import {
  classifyUnrunGatePark,
  IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX,
  IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE,
  isEngineAuthoredInReviewStallPark,
} from "../merge/pre-merge-gate-reseed.js";
import { leaseAwareClaimOccupancy } from "./claim-occupancy-test-helpers.js";

const REQUIRED_GATE_IDS = new Set(["plan-review", "code-review"]);

const codingIr = getBuiltinWorkflow("builtin:coding")!.ir;

/*
The stall sentence is ASSEMBLED from the two exported production constants, mirroring how the disposition
composes it (`self-healing.ts`: `${PREFIX}${code} — ${count} ${CLAUSE}${reason}`), so a wording move in the
producer cannot silently retire this fixture. The tail is the recorded RUFU-386 signal reason, which
deliberately does NOT contain the not-run blocker constant.
*/
const stallParkSentence = (reason: string) =>
  `${IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX}no-worktree-no-merge-confirmed \u2014 3 ${IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE}${reason}`;

const PLAN_PASSED_ROW: WorkflowStepResult = {
  workflowStepId: "plan-review",
  status: "passed",
  verdict: "APPROVE_WITH_NOTES",
  reviewKind: "plan",
  completedAt: "2026-10-11T04:37:00.432Z",
} as WorkflowStepResult;

/** The exact recorded RUFU-386 shape: bare deadlock sentence, zero-row code-review, landed deliverer. */
function recordedShapeCard(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-656-SYNTH",
    title: "Landed review card with a zero-row gate",
    description: "",
    column: "in-review",
    status: "failed",
    autoMerge: true,
    mergeRetries: 3,
    // Already landed: no worktree, no branch, no merge record.
    worktree: undefined,
    branch: undefined,
    mergeDetails: null,
    paused: true,
    pausedReason: "in-review-stall-deadlock",
    error: stallParkSentence("No worktree on disk and merge not confirmed"),
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [PLAN_PASSED_ROW],
    steps: [{ name: "Implement", status: "done" }],
    dependencies: [],
    currentStep: 1,
    log: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-13T17:24:56.000Z",
    ...overrides,
  } as Task;
}

/** Patch-APPLYING store with a CAS `updateTaskAtomic`, mirroring the RUFU-641 sweep harness. */
function recoveryStore(task: Task) {
  const seedWorkspaceCodeReviewContinuationIfIdle = vi.fn(async () => ({ seeded: true }));
  return {
    updateTaskAtomic: vi.fn(async (_id: string, reduce: (t: Task) => Partial<Task> | null) => {
      const patch = reduce(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    getTask: vi.fn(async () => task),
    getSettings: vi.fn(async () => ({ autoMerge: true })),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: codingIr })),
    listWorkflowDefinitions: vi.fn(async () => [{ ir: codingIr }]),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle,
    listTasks: vi.fn(async (options?: { column?: string }) => (options?.column === "in-review" ? [task] : [])),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getAgentLogs: vi.fn(async () => []),
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    getProjectId: vi.fn(() => "rufu-656"),
  } as any;
}

function auditRows(store: any, mutationType: string) {
  return (store.recordRunAuditEvent.mock.calls as unknown as Array<[Record<string, any>]>)
    .map(([row]) => row)
    .filter((row) => row.mutationType === mutationType);
}

function historyLines(store: any): string[] {
  return (store.logEntry.mock.calls as unknown as Array<[string, string]>).map(([, action]) => action);
}

describe("zero-row required gate under the engine's own stall-deadlock park (RUFU-656)", () => {
  beforeEach(() => resetExecutorMocks());

  it("classifies the recorded shape under the stall-deadlock admission arm", () => {
    const live = recordedShapeCard();
    // Premises: the sentence is the engine's own park, the gate really has zero rows, and no verdict-less
    // row exists anywhere - so the new arm's whole conjunction is decided by the admission seam alone.
    expect(isEngineAuthoredInReviewStallPark(live)).toBe(true);
    expect(isPreMergeStepsNotRunRefusal(live.error)).toBe(false);
    expect(findUnrunRequiredPreMergeStepIds(live, { requiredPreMergeStepIds: REQUIRED_GATE_IDS })).toEqual(["code-review"]);
    expect(findVerdictLessFailedRequiredGates(live, { requiredPreMergeStepIds: REQUIRED_GATE_IDS })).toEqual([]);

    expect(classifyUnrunGatePark(live, REQUIRED_GATE_IDS)).toEqual({
      shape: "stall-deadlock",
      missingGateIds: ["code-review"],
      evidenceState: "never-ran",
    });
  });

  it("one repair pass seeds the never-ran gate and clears the park the engine wrote", async () => {
    const live = recordedShapeCard();
    const store = recoveryStore(live);
    const enqueueMerge = vi.fn();
    await new SelfHealingManager(store, { rootDir: "/tmp/rufu-656-synth", enqueueMerge } as any)
      .recoverMergeableReviewTasks();

    // The seed re-runs the gate; it invents no approval of anything.
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: live.id, nodeId: "code-review" }), leaseAwareClaimOccupancy);
    // Lifecycle containment: the card stays in its review lane; nothing moved, nothing completed.
    expect(live).toMatchObject({
      status: null,
      error: null,
      mergeRetries: 0,
      paused: false,
      pausedReason: null,
      column: "in-review",
    });
    expect(live.workflowStepResults).toEqual([PLAN_PASSED_ROW]);
    // The repair history names the shape it cleared.
    expect(historyLines(store)).toEqual(expect.arrayContaining([
      expect.stringContaining("re-seeded the workflow graph at the never-ran pre-merge gate 'code-review'"),
      expect.stringContaining("Cleared the stall-deadlock merge park"),
    ]));
    // The doomed merge enqueue stays suppressed.
    expect(enqueueMerge).not.toHaveBeenCalled();
    // The RUFU-318 pair records the repair with the registered key set only.
    const repaired = auditRows(store, "task:merge-unrun-gate-park-repaired");
    expect(repaired).toHaveLength(1);
    expect(repaired[0].metadata).toEqual({
      taskId: live.id,
      workflowStepId: "code-review",
      missingGateCount: 1,
      source: "self-healing",
      outcome: "repaired",
      evidenceState: "never-ran",
    });
  });

  it("keeps the reconcile fence's refusal standing and writing nothing of any kind", async () => {
    /*
    The documented invariant this card must NOT weaken: external landing proves content reachability, not
    workflow approval, so `reconcileLandedReviewTask` answers `workflow-approval-blocked` for this shape
    forever. This step asserts the refusal STILL stands and still writes no lifecycle change of any kind.
    Naming the never-ran gate on the refusal is the carrier's job and is asserted in the Step 3 test below.
    */
    const live = recordedShapeCard();
    const { store } = storeWithTask(live);

    const result = await reconcile(managerWithStubs(store), live.id);

    expect(result).toMatchObject({
      outcome: "ineligible",
      reason: "workflow-approval-blocked",
    });
    // No lifecycle write of any kind: the fence refuses, it never repairs and never moves.
    expect(live.column).toBe("in-review");
    expect(live.workflowStepResults).toEqual([PLAN_PASSED_ROW]);
    expect(live.status).toBe("failed");
    expect(live.paused).toBe(true);
    // The refusal authored no approval row for the gate it would name.
    expect(findUnrunRequiredPreMergeStepIds(live, { requiredPreMergeStepIds: REQUIRED_GATE_IDS })).toEqual(["code-review"]);
  });

  it("names the never-ran gate on the reconcile refusal's carrier and History line", async () => {
    /*
    RUFU-656 After-requirement: "the reconcile refusal names the never-ran gate on both the card History
    and the CLI sentence." A zero-row gate is refused through the bare never-ran sentence, which names no
    gate id, so the carrier must recover the gate from the same canonical finder the merge door uses
    (`findUnrunRequiredPreMergeStepIds`) rather than invent one. This test is red until the carrier grows
    that arm (Step 3); it asserts the refusal still writes no row, no column, and no step result.
    */
    const live = recordedShapeCard();
    const { store } = storeWithTask(live);

    const result = await reconcile(managerWithStubs(store), live.id);

    expect(result).toMatchObject({
      outcome: "ineligible",
      reason: "workflow-approval-blocked",
      approvalDetail: { gateId: "code-review", gateState: "missing" },
    });
    const lines = refusalLines(live);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("code-review");
    // The refusal still writes no lifecycle change and authors no approval row.
    expect(live.column).toBe("in-review");
    expect(live.workflowStepResults).toEqual([PLAN_PASSED_ROW]);
    expect(findUnrunRequiredPreMergeStepIds(live, { requiredPreMergeStepIds: REQUIRED_GATE_IDS })).toEqual(["code-review"]);
  });
});

/*
The reconcile harness below mirrors `approval-refusal-carrier.test.ts`: a patch-applying store over an
in-memory map plus the manager stubs the landing arms need. It exists here so the RUFU-656 fixture is
driven through the same fence `fn task reconcile` calls, not a copy of it.
*/
function storeWithTask(task: Task) {
  const tasks = new Map<string, Task>([[task.id, task]]);
  const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
    const next = { ...tasks.get(id)!, ...patch } as Task;
    tasks.set(id, next);
    Object.assign(task, next);
    return next;
  });
  const updateTaskAtomic = vi.fn(async (id: string, updater: (current: Task) => Partial<Task> | null) => {
    const current = tasks.get(id)!;
    const patch = updater(current);
    if (!patch) return null;
    const next = { ...current, ...patch } as Task;
    tasks.set(id, next);
    Object.assign(task, next);
    return next;
  });
  const moveTask = vi.fn(async (id: string, column: string) => {
    const next = { ...tasks.get(id)!, column } as Task;
    tasks.set(id, next);
    return next;
  });
  const moveTaskIf = vi.fn(async (id: string) => ({ moved: false, task: tasks.get(id)! }));
  const store = Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false } as Settings)),
    getTask: vi.fn(async (id: string) => tasks.get(id)),
    listTasks: vi.fn(async () => [...tasks.values()]),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["plan-review", "code-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["plan-review", "code-review"] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: codingIr })),
    updateTask,
    updateTaskAtomic,
    moveTask,
    moveTaskIf,
    logEntry: vi.fn(async (id: string, action: string) => {
      const current = tasks.get(id);
      if (!current) return;
      tasks.set(id, { ...current, log: [...(current.log ?? []), { action }] } as Task);
      Object.assign(task, tasks.get(id)!);
    }),
    recordRunAuditEvent: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore & EventEmitter;
  return { store, tasks };
}

function managerWithStubs(store: TaskStore) {
  const manager = new SelfHealingManager(store, { rootDir: "/repo" });
  Object.assign(manager, {
    isBranchTipMisboundToTask: vi.fn(async () => ({ misbound: false, branchMissing: true, branchTip: "", landed: null })),
    hasUnlandedTaskOwnedContent: vi.fn(async () => false),
    resolveSelfHealingMergeTarget: vi.fn(async () => ({ branch: "main" })),
    recordSelfHealingBranchGroupMemberLanding: vi.fn(async () => undefined),
    moveToCompleteLaneAfterLandedCleanup: vi.fn(async (t: Task, completeLane: string) => ({ ...t, column: completeLane })),
    emitTaskMerged: vi.fn(),
    reconcileCompletedTask: vi.fn(async () => undefined),
  });
  return manager;
}

function refusalLines(task: Task): string[] {
  return (task.log ?? [])
    .map((entry) => (typeof entry.action === "string" ? entry.action : ""))
    .filter((line) => line.includes("[landed-review reconcile:"));
}

const reconcile = (manager: SelfHealingManager, id: string) =>
  manager.reconcileLandedReviewTask(id, { source: "manual", requireAutoMergeEligible: false });

/*
FNXC:MissingGateStallParkRecovery 2026-12-12-23:16 (RUFU-656):
The single-ownership negatives the spec requires beside the positive repair: every card class that an
EXISTING owner already holds (or that the conjunction refuses) must stay refused by the new arm, and
the two sweep-level guards (unfinished steps, CAS signature drift) must keep the park byte-identical.
*/
describe("single-ownership negatives (RUFU-656)", () => {
  it("refuses a card whose required gate carries a verdict-less failed row (RUFU-391/217 keeps it)", () => {
    const live = recordedShapeCard({
      workflowStepResults: [
        PLAN_PASSED_ROW,
        // A verdict-less FAILED row on the other required gate: RUFU-391/217's class.
        { workflowStepId: "code-review", status: "failed", reviewKind: "code" } as WorkflowStepResult,
      ],
    });
    // The verdict-less finder names it, so the new arm's no-double-ownership conjunct refuses.
    expect(findVerdictLessFailedRequiredGates(live, { requiredPreMergeStepIds: REQUIRED_GATE_IDS })).toEqual(["code-review"]);
    expect(classifyUnrunGatePark(live, REQUIRED_GATE_IDS)).toBeUndefined();
  });

  it("refuses a card whose required gates all have rows", () => {
    const live = recordedShapeCard({
      workflowStepResults: [
        PLAN_PASSED_ROW,
        { workflowStepId: "code-review", status: "passed", verdict: "APPROVE", reviewKind: "code", completedAt: "2026-10-11T04:37:00.432Z" } as WorkflowStepResult,
      ],
    });
    expect(findUnrunRequiredPreMergeStepIds(live, { requiredPreMergeStepIds: REQUIRED_GATE_IDS })).toEqual([]);
    expect(classifyUnrunGatePark(live, REQUIRED_GATE_IDS)).toBeUndefined();
  });

  it("refuses a workspace card", () => {
    const live = recordedShapeCard({ workspaceWorktrees: { root: {} } as any });
    expect(classifyUnrunGatePark(live, REQUIRED_GATE_IDS)).toBeUndefined();
  });

  it("refuses an error that is neither the deadlock sentence nor a not-run refusal", () => {
    const live = recordedShapeCard({ error: "Workflow drift park: the workflow definition changed under this run." });
    expect(classifyUnrunGatePark(live, REQUIRED_GATE_IDS)).toBeUndefined();
  });

  it("refuses a deadlock sentence whose tail names the stale-content hall (RUFU-343 keeps it)", () => {
    const live = recordedShapeCard({
      error: stallParkSentence("Cannot merge RUFU-656-SYNTH: task has a pre-merge approval recorded against different content"),
    });
    expect(classifyUnrunGatePark(live, REQUIRED_GATE_IDS)).toBeUndefined();
  });

  it("the sweep skips a card with unfinished steps and keeps its park", async () => {
    const live = recordedShapeCard({ steps: [{ name: "Implement", status: "in-progress" }] });
    const store = recoveryStore(live);
    await new SelfHealingManager(store, { rootDir: "/tmp/rufu-656-synth", enqueueMerge: vi.fn() } as any)
      .recoverMergeableReviewTasks();
    // The loop's own steps guard decides before classification ever matters: no seed, no write.
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    expect(live).toMatchObject({ status: "failed", paused: true, pausedReason: "in-review-stall-deadlock", column: "in-review" });
  });

  it("keeps the park on a CAS signature drift between classify and the release write", async () => {
    /*
    The CAS in `routeUnrunGateParkBackToReview` re-derives `classifyUnrunGatePark(live, ...)?.shape`
    at release time; a card whose error a concurrent writer replaced between classify and CAS no
    longer classifies under the admitted shape, so the clear is refused. Simulated by mutating the
    row inside the seed call - the seed succeeded, the release must not.
    */
    const live = recordedShapeCard();
    const store = recoveryStore(live);
    const seed = store.seedWorkspaceCodeReviewContinuationIfIdle;
    seed.mockImplementation(async () => {
      // A concurrent writer replaces the park sentence with an unrelated failure mid-pass.
      live.error = "some later unrelated failure";
      return { seeded: true };
    });
    await new SelfHealingManager(store, { rootDir: "/tmp/rufu-656-synth", enqueueMerge: vi.fn() } as any)
      .recoverMergeableReviewTasks();
    // The seed ran, but the park stands: nothing was cleared, and the refusal speaks through the pair.
    expect(seed).toHaveBeenCalledTimes(1);
    expect(live).toMatchObject({ status: "failed", paused: true, pausedReason: "in-review-stall-deadlock", column: "in-review" });
    expect(live.error).toBe("some later unrelated failure");
    const noAction = auditRows(store, "task:merge-unrun-gate-park-no-action");
    expect(noAction).toHaveLength(1);
    expect(noAction[0].metadata).toMatchObject({ taskId: live.id, outcome: "signature-drift" });
  });

  it.each(["absent", "throwing", "rejecting", "hanging"])("repairs identically under a %s audit sink", async (kind) => {
    /*
    FN-9175's behavioral sink-health claim at THIS repair lane: telemetry can never become a lifecycle
    dependency, so an absent, throwing, rejecting, or never-settling sink leaves the seed and the park
    clear byte-identical. The hanging arm is bounded by the seam's own 2 s timeout per emit.
    */
    const live = recordedShapeCard();
    const store = recoveryStore(live);
    if (kind === "absent") {
      delete store.recordRunAuditEvent;
    } else if (kind === "throwing") {
      store.recordRunAuditEvent = vi.fn(async () => { throw new Error("sink down"); });
    } else if (kind === "rejecting") {
      store.recordRunAuditEvent = vi.fn(() => Promise.reject(new Error("sink down")));
    } else {
      store.recordRunAuditEvent = vi.fn(() => new Promise(() => undefined));
    }
    await new SelfHealingManager(store, { rootDir: "/tmp/rufu-656-synth", enqueueMerge: vi.fn() } as any)
      .recoverMergeableReviewTasks();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: live.id, nodeId: "code-review" }), leaseAwareClaimOccupancy);
    expect(live).toMatchObject({ status: null, error: null, paused: false, pausedReason: null, column: "in-review" });
  });
});