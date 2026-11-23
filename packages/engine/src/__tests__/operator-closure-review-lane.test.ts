/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
The RUFU-292 shape, and the guard blindness that kept it alive.

RUFU-292 sat `in-review` + `status: "failed"` with an agent binding and 918 agent-log rows. It is the
one card among the eight whose park could not be expressed as a pause, and the reason is instructive:
`isTaskExternallyBlocked` is the CONJUNCTION `status === "blocked" && externalBlock !== undefined`, so
the moment a card fails a step after being parked, its status mirror moves off `"blocked"` and every
`isTaskExternallyBlocked` guard — nine of them in `self-healing.ts` alone, plus the durable-agent wake
path — answers "not parked, carry on". The fence JSON was standing the whole time.

So this file asserts the review-lane half of the invariant at the seam that actually re-dispatches such
a card: `recoverMergeableReviewTasks`, which enqueues an in-review card for merge, and the shared
predicate every recovery guard now asks. A disposition that survives only while one status string
survives is not a disposition — the first failed review would erase it.
*/
import { describe, expect, it, vi } from "vitest";
import {
  buildOperatorClosurePatch,
  getBuiltinWorkflow,
  isOperatorClosureDisposition,
  isTaskExternallyBlocked,
  isTaskParkedAgainstRediscovery,
  type Task,
} from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import { routeGraphFailureToExecutionResume } from "../executor/route-graph-failure-to-execution-resume.js";
import { executorLog } from "../logger.js";

const codingIr = getBuiltinWorkflow("builtin:coding")!.ir;

/**
 * RUFU-292 as measured: review lane, a step failed AFTER the park, fence standing, agent bound.
 * `status` is "failed" rather than "blocked" — that is the entire point of the fixture, so do not
 * "tidy" it to a consistent-looking blocked row; a fixture with `status: "blocked"` here would pass
 * against the old conjunction and prove nothing.
 */
function reviewLaneClosurePark(overrides: Partial<Task> = {}): Task {
  const patch = buildOperatorClosurePatch({
    source: "agent-declaration",
    resume: { column: "in-review", currentStep: 1, worktree: "/tmp/rufu-648-review", branch: "fusion/rufu-648-review" },
  });
  return {
    id: "RUFU-648-review",
    title: "already delivered - do not re-dispatch",
    description: "",
    column: "in-review",
    // The drift: a failed step overwrote the block status the conjunction reads.
    status: "failed",
    error: "Review step failed after the closure park was declared.",
    autoMerge: true,
    worktree: "/tmp/rufu-648-review",
    branch: "fusion/rufu-648-review",
    dependencies: [],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 1,
    log: [],
    enabledWorkflowSteps: ["code-review"],
    workflowStepResults: [],
    paused: patch.paused,
    pausedReason: patch.pausedReason,
    externalBlock: patch.externalBlock,
    createdAt: "2026-10-12T00:00:00.000Z",
    updatedAt: "2026-10-12T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function recoveryStore(task: Task) {
  return {
    /*
    FNXC:OperatorClosurePark 2026-11-23-13:55 (RUFU-648):
    The three write verbs the graph-failure router can reach, as spies rather than absent members: the guard
    test below has to prove a DECLINE, and "the store offers no write verb at all" would make that assertion
    pass for the wrong reason. A decline is only evidence when the write was available and was not taken.
    */
    updateTask: vi.fn(async () => task),
    updateTaskAtomic: vi.fn(async () => task),
    moveTask: vi.fn(async () => task),
    getSettings: vi.fn(async () => ({ autoMerge: true })),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir: codingIr })),
    listWorkflowDefinitions: vi.fn(async () => [{ ir: codingIr }]),
    workflowDefinitionEpoch: () => 0,
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    listTasks: vi.fn(async (options?: { column?: string }) => (options?.column === "in-review" ? [task] : [])),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getAgentLogs: vi.fn(async () => []),
  } as any;
}

describe("a review-lane closure park is not re-dispatched (RUFU-648, RUFU-292 shape)", () => {
  it("is answered by the park predicate although the legacy conjunction is blind to it", () => {
    const card = reviewLaneClosurePark();

    // The negative control IS the finding: this is what nine self-healing guards saw, and they waved it through.
    expect(isTaskExternallyBlocked(card)).toBe(false);
    expect(isOperatorClosureDisposition(card)).toBe(true);
    expect(isTaskParkedAgainstRediscovery(card)).toBe(true);
  });

  it("is declined by the graph-failure resume router, and by the FENCE rather than its mirrors", async () => {
    /*
    FNXC:OperatorClosurePark 2026-11-23-13:50 (RUFU-648):
    The Surface Enumeration named this guard as the one enumerated surface still reading the status
    conjunction, and a router that re-admits a parked card is precisely the loop this card removes. The two
    halves below are what make the assertion about the PREDICATE rather than about today's mirrors: the intact
    park (status already drifted to `failed`, so the conjunction is blind to it) and the half-cleared row
    (`paused` and `pausedReason` unset). Both must be declined, and the row must be left byte-untouched —
    a decline that also rewrote the card would be a different bug, not a guard.
    */
    for (const [shape, card] of [
      ["intact park, status drifted", reviewLaneClosurePark()],
      ["half-cleared mirrors", reviewLaneClosurePark({ paused: undefined, pausedReason: undefined })],
    ] as const) {
      const store = recoveryStore(card);
      const deps = {
        store,
        getRunContextFor: () => undefined,
        resolveResumeLanes: vi.fn(async () => ({ hold: "hold", wip: "in-progress", review: "in-review", wipDeclared: true })),
        clearTerminalStepFailuresForRetry: vi.fn(async () => undefined),
        persistTokenUsage: vi.fn(async () => undefined),
        isRemediationGraphNode: vi.fn(async () => false),
        isLiveSharedBranchGroupMember: vi.fn(async () => false),
        checkoutEmptinessProver: { proveTask: vi.fn(async () => new Map([["", "occupied"]])) },
      } as never;

      const routed = await routeGraphFailureToExecutionResume(
        deps, card, "step-execute", "step-failed", undefined, undefined,
        "GRAPH_FAILURE: stuck at step-execute",
      );

      expect(routed, shape).toBe(false);
      expect(store.updateTask, shape).not.toHaveBeenCalled();
      expect(store.updateTaskAtomic, shape).not.toHaveBeenCalled();
      expect(store.moveTask, shape).not.toHaveBeenCalled();
    }
  });

  it("still routes an ordinary failed review card past the guard (control - failed alone is not parked)", async () => {
    /*
    The differential that isolates THIS guard from every other gate in the router: the skip sentence the guard
    logs for itself. The parked card above logs it and stops; an unparked card must be seen by the guard and
    walked past, whatever the router's later evidence gates then decide. Asserting a write here instead would
    borrow the whole disposal-cycle harness from `route-graph-failure-step-rearm.test.ts`, which already pins
    what an unparked card goes on to receive.
    */
    const card = reviewLaneClosurePark({ externalBlock: undefined, paused: undefined, pausedReason: undefined });
    const store = recoveryStore(card);
    const deps = {
      store,
      getRunContextFor: () => undefined,
      resolveResumeLanes: vi.fn(async () => ({ hold: "hold", wip: "in-progress", review: "in-review", wipDeclared: true })),
      clearTerminalStepFailuresForRetry: vi.fn(async () => undefined),
      persistTokenUsage: vi.fn(async () => undefined),
      isRemediationGraphNode: vi.fn(async () => false),
      isLiveSharedBranchGroupMember: vi.fn(async () => false),
      checkoutEmptinessProver: { proveTask: vi.fn(async () => new Map([["", "occupied"]])) },
    } as never;
    const logged: string[] = [];
    const logSpy = vi.spyOn(executorLog, "log").mockImplementation((message: string) => { logged.push(message); });

    try {
      await routeGraphFailureToExecutionResume(
        deps, card, "step-execute", "step-failed", undefined, undefined,
        "GRAPH_FAILURE: stuck at step-execute",
      );
    } finally {
      logSpy.mockRestore();
    }

    expect(logged.some((line) => line.includes("freeze honored"))).toBe(false);
  });

  it("still answers for an intact FN-209 freeze (control - the widening adds, never subtracts)", () => {
    const fn209: Task = {
      id: "RUFU-648-fn209",
      column: "in-review",
      status: "blocked",
      externalBlock: {
        origin: "network",
        code: "NETWORK_UNREACHABLE",
        message: "network outage",
        /*
        FNXC:OperatorClosurePark 2026-11-23-13:45 (RUFU-648):
        `blockedAt` and `source` are required members of `TaskExternalBlock` and `resume.currentStep` is required
        too; the row used to carry `at:` with neither, inside a `as Task` cast, so no lane could see it. The FN-209
        control in this file exists to prove the widened predicate adds without subtracting, and a control whose
        fence does not satisfy the domain's own shape proves nothing about a real freeze.
        */
        source: "session-failure",
        blockedAt: "2026-11-20T16:38:00.000Z",
        resume: { column: "in-review", currentStep: 0 },
      },
    } as Task;

    expect(isTaskExternallyBlocked(fn209)).toBe(true);
    expect(isTaskParkedAgainstRediscovery(fn209)).toBe(true);
  });

  it("does not answer for an ordinary failed review card (control - failed is not parked)", () => {
    const ordinary = reviewLaneClosurePark({ externalBlock: undefined });

    // The widening must not become "any failed card in review is untouchable", or recovery stops working.
    expect(isTaskParkedAgainstRediscovery(ordinary)).toBe(false);
  });

  it("is never enqueued for merge by recoverable-review recovery, across repeated sweeps", async () => {
    const live = reviewLaneClosurePark();
    const enqueueMerge = vi.fn(async () => undefined);
    const store = recoveryStore(live);
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-648-review", enqueueMerge } as any);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      // Twice: a guard that only holds on the first pass would still re-dispatch the card forever.
      await manager.recoverMergeableReviewTasks();
      await manager.recoverMergeableReviewTasks();

      // Each enqueue is a real merge session on a card whose work already landed.
      expect(enqueueMerge).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("does not answer for a review card parked for a self-clearing reason either (control)", () => {
    /*
    The sweep's own positive behaviour is NOT re-proved here. `archived-review-failure-merge-wedge.test.ts`
    already pins that this exact sweep enqueues a waived, mergeable review card, and it is untouched by
    this change - re-deriving the sweep's full mergeability proof (handoff marker, gate waivers, checkout
    state) inside this file would test that suite's fixture rather than this card's guard. What this file
    owns is the differential AT THE GUARD: a parked review card is answered, an unparked one is not.
    */
    const reviewFailedNoFence = reviewLaneClosurePark({ externalBlock: undefined, paused: undefined });
    const reviewBlockedFn209 = reviewLaneClosurePark({
      status: "blocked",
      externalBlock: {
        origin: "credentials",
        code: "MODEL_ACCESS_DENIED",
        message: "model access denied",
        source: "session-failure",
        blockedAt: "2026-11-20T16:38:00.000Z",
        resume: { column: "in-review", currentStep: 0 },
      },
    });

    expect(isTaskParkedAgainstRediscovery(reviewFailedNoFence)).toBe(false);
    // FN-209's freeze still parks the review lane, exactly as before this change.
    expect(isTaskParkedAgainstRediscovery(reviewBlockedFn209)).toBe(true);
  });
});
