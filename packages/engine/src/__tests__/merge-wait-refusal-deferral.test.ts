import { describe, expect, it, vi } from "vitest";
import type { Task, TaskDetail, TaskStore } from "@fusion/core";
import { IntegrationLandClaimBusyError } from "../merge/integration-land-claim.js";
import { WorkspaceMergeDispatchBusyError } from "../merge/workspace-merge-dispatch-lease.js";
import {
  WorkspaceMergeDispatchSupersededError,
  WorkspaceRepoLandBusyError,
} from "../merge/merger-ai.js";
import {
  classifyMergeWaitRefusal,
  INTEGRATION_LAND_CLAIM_BUSY_MESSAGE_PREFIX,
  MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX,
  WORKSPACE_MERGE_DISPATCH_BUSY_MESSAGE_PREFIX,
} from "../merge/merge-wait-refusal.js";
import {
  MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX,
  MergeDeferredToOwnerNodeError,
} from "../merge/merge-node-deferral.js";
import { AUTO_MERGE_RETRY_REJECTED_PREFIX } from "../merge/stale-content-park.js";
import { routeGraphMergeFailureToRetry } from "../executor/route-graph-merge-failure-to-retry.js";
import { createMockStore } from "./executor-test-helpers.js";

/*
FNXC:MergeWaitRefusal 2026-11-27-11:52 (class fix measured on RUFU-1038 and RUFU-670):
"Another card is writing" is a WAIT. The auto-merge pump already treats it that way on its own branch
(no `mergeRetries`, no `status`, no `error` — RUFU-1148), but when the request carries a resolver (the
graph's `merge` seam always attaches one) the pump early-returns with `rejectMergeResolvers` and the
same wait reached `routeGraphMergeFailureToRetry` as a rejection, which terminalized every rejection as
`AUTO_MERGE_RETRY_REJECTED:` + `status:"failed"`. Measured on RUFU-1038 (main 380c3e9199 lineage): one
card, sixteen seconds apart — 01:45:45 `Merge deferred: RUFU-926 is inside its integration-landing
burst … (no merge retry consumed)`, 01:46:01 `Bounded auto-merge retry request rejected; parking task
for human intervention: integration branch claim for integration-land:root:main is held by RUFU-926` —
then ~10 hours `failed` in review behind a claim row that had already been released. RUFU-670 is the
other producer (`Merge enqueue rejected for RUFU-670`, from `internalEnqueueMerge` declining).

Per the invariant rule, the pins below are NOT limited to the reported repro: every wait-class producer
in the tree is asserted, and the non-wait refusals that shared the old park are asserted unchanged so the
arm cannot widen into them.
*/

const codingIr = { nodes: [], edges: [] } as never;

function reviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1038FIX",
    title: "Review card whose auto-merge retry met a contention wait",
    description: "",
    column: "in-review",
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    autoMerge: true,
    worktree: "/tmp/rufu-1038fix",
    branch: "fusion/rufu-1038fix",
    dependencies: [],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    mergeRetries: 0,
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [
      { workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" },
      { workflowStepId: "code-review", status: "passed", reviewKind: "code", verdict: "APPROVE" },
    ],
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    ...overrides,
  } as Task;
}

function mergeRetryDeps(
  store: TaskStore,
  live: TaskDetail,
  rejection: Error,
) {
  return {
    store,
    getRunContextFor: () => undefined,
    mergeRequester: vi.fn(async () => { throw rejection; }),
    ensureWorkflowMergeBoundaryTask: vi.fn(async (task: TaskDetail) => ({ task })),
    persistTokenUsage: vi.fn(async () => undefined),
    getWorkflowIrForTask: async () => codingIr,
  } as never;
}

const mergeFailureResult = {
  disposition: "failed",
  outcome: "failure",
  reason: "merge-request-rejected",
  visitedNodeIds: ["merge"],
  context: {},
} as never;

function auditSinkStore() {
  const store = createMockStore();
  (store as unknown as { recordRunAuditEvent: ReturnType<typeof vi.fn> }).recordRunAuditEvent =
    vi.fn(async () => undefined);
  return store;
}

async function runRetry(store: TaskStore, task: Task, rejection: Error) {
  return routeGraphMergeFailureToRetry(
    mergeRetryDeps(store, task as TaskDetail, rejection),
    task as TaskDetail,
    mergeFailureResult,
    undefined,
  );
}

describe("wait-class merge refusals are waits, not merge failures", () => {
  it("classifies the real producer errors, not a re-typed copy of their prose (anti-drift)", () => {
    const landBusy = new IntegrationLandClaimBusyError("RUFU-1038", "RUFU-926", "integration-land:root:main");
    expect(classifyMergeWaitRefusal(landBusy.message, landBusy.name)).toEqual({
      class: "integration-land-claim-busy",
      holderTaskId: "RUFU-926",
    });

    const repoLandBusy = new WorkspaceRepoLandBusyError("saneca", "SANE-585", "SANE-600");
    expect(classifyMergeWaitRefusal(repoLandBusy.message, repoLandBusy.name)?.class).toBe("workspace-land-busy");
    expect(classifyMergeWaitRefusal(repoLandBusy.message, repoLandBusy.name)?.holderTaskId).toBe("SANE-585");

    const dispatchBusy = new WorkspaceMergeDispatchBusyError("SANE-585", "SANE-600");
    expect(classifyMergeWaitRefusal(dispatchBusy.message, dispatchBusy.name)?.class).toBe("workspace-dispatch-busy");

    const superseded = new WorkspaceMergeDispatchSupersededError("SANE-600");
    expect(classifyMergeWaitRefusal(superseded.message, superseded.name)).toEqual({
      class: "workspace-dispatch-superseded",
      holderTaskId: null,
    });

    // The queue-decline spelling carries no class identity at all — only the exported literal decides.
    const enqueueDecline = new Error(`${MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX}RUFU-670`);
    expect(classifyMergeWaitRefusal(enqueueDecline.message, enqueueDecline.name)).toEqual({
      class: "merge-enqueue-deferred",
      holderTaskId: "RUFU-670",
    });

    // FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452): constructed through the PRODUCER class,
    // never a hand-typed name/message — the anti-drift contract of this suite.
    const deferred = new MergeDeferredToOwnerNodeError("RUFU-1392");
    expect(deferred.name).toBe("MergeDeferredToOwnerNodeError");
    expect(classifyMergeWaitRefusal(deferred.message, deferred.name)).toEqual({
      class: "merge-deferred-to-owner",
      holderTaskId: null,
    });
    // The message-prefix fallback survives a re-wrap that drops the error class.
    expect(classifyMergeWaitRefusal(
      `${MERGE_DEFERRED_TO_OWNER_MESSAGE_PREFIX}RUFU-1392 — slave scope`,
      "Error",
    )?.class).toBe("merge-deferred-to-owner");
  });

  it("matches on the message when a rejection arm drops the error class", () => {
    // project-engine re-throws `new Error(errorMsg)` in several arms; the name is gone, the literal is not.
    expect(classifyMergeWaitRefusal(
      `${INTEGRATION_LAND_CLAIM_BUSY_MESSAGE_PREFIX}integration-land:root:main is held by RUFU-926`,
      "Error",
    )?.class).toBe("integration-land-claim-busy");
    expect(classifyMergeWaitRefusal(
      `${WORKSPACE_MERGE_DISPATCH_BUSY_MESSAGE_PREFIX}SANE-585`,
      "Error",
    )?.class).toBe("workspace-dispatch-busy");
  });

  it("refuses to classify a real merge failure as a wait", () => {
    const notWaits = [
      "Cannot merge RUFU-1: task has enabled pre-merge workflow steps that never ran",
      "merge refused: worktree is behind the default branch",
      "Workspace Code Review content changed after approval for RUFU-1: saneca",
      "Merge request for RUFU-1 aborted: pause or cancel requested",
      "INTEGRATION_LAND_CLAIM_STUCK: waited 20 passes for the integration-land claim held by RUFU-9",
      "",
      null,
      undefined,
    ];
    for (const refusal of notWaits) {
      expect(classifyMergeWaitRefusal(refusal, "Error"), String(refusal)).toBeNull();
    }
  });

  it("still names the wait when a re-wrapped sentence lost the holder half", () => {
    // The stuck-claim terminal above is a DIFFERENT sentence (a wedged lease, operator-owned).
    // A busy sentence that survived a re-wrap keeps its exported prefix, and an unparseable holder
    // is reported as null rather than guessed.
    expect(classifyMergeWaitRefusal("integration branch claim for integration-land:root:main is stuck", "Error")).toEqual({
      class: "integration-land-claim-busy",
      holderTaskId: null,
    });
  });
});

describe("routeGraphMergeFailureToRetry defers a wait-class refusal", () => {
  const waitRejections: Array<[string, Error]> = [
    ["integration-land claim busy (RUFU-1038 repro)",
      new IntegrationLandClaimBusyError("RUFU-1038FIX", "RUFU-926", "integration-land:root:main")],
    ["merge enqueue declined (RUFU-670 repro)",
      new Error(`${MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX}RUFU-1038FIX`)],
    ["workspace sub-repo land busy",
      new WorkspaceRepoLandBusyError("saneca", "SANE-585", "RUFU-1038FIX")],
    ["workspace merge dispatch busy",
      new WorkspaceMergeDispatchBusyError("SANE-585", "RUFU-1038FIX")],
    ["workspace merge dispatch superseded",
      new WorkspaceMergeDispatchSupersededError("RUFU-1038FIX")],
    // FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452): the owning-node deferral flows through the
    // SAME wait arm — status-null, no budget burn, no AUTO_MERGE_RETRY_REJECTED: park.
    ["merge deferred to owning node (slave-scope deferral)",
      new MergeDeferredToOwnerNodeError("RUFU-1038FIX")],
  ];

  for (const [name, rejection] of waitRejections) {
    it(`leaves no park and consumes no budget: ${name}`, async () => {
      const task = reviewTask();
      const store = auditSinkStore();
      store.getTask.mockImplementation(async () => task as TaskDetail);

      const handled = await runRetry(store, task, rejection);

      expect(handled).toBe(true);
      const live = await store.getTask(task.id) as Task;
      expect(live.status).toBeNull();
      expect(live.error).toBeNull();
      expect(live.mergeRetries).toBe(0);
      expect(store.updateTaskAtomic).not.toHaveBeenCalled();
      // The wait is narrated on the card, in operator terms, naming who holds the branch.
      const narrated = store.logEntry.mock.calls.map((call) => String(call[1]))
        .some((line) => /deferred/i.test(line) && !line.includes(AUTO_MERGE_RETRY_REJECTED_PREFIX));
      expect(narrated).toBe(true);
      expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "task:merge-wait-retry-deferred",
        metadata: expect.objectContaining({
          taskId: task.id,
          source: "merge-retry",
          outcome: "deferred",
        }),
      }));
    });
  }

  it("names the holder on the audit row and never records the refusal sentence", async () => {
    const task = reviewTask();
    const store = auditSinkStore();
    store.getTask.mockImplementation(async () => task as TaskDetail);

    await runRetry(store, task, new IntegrationLandClaimBusyError(task.id, "RUFU-926", "integration-land:root:main"));

    const row = store.recordRunAuditEvent.mock.calls.map((call) => call[0])
      .find((event) => event.mutationType === "task:merge-wait-retry-deferred");
    expect(row.metadata).toEqual({
      taskId: task.id,
      nodeId: "merge",
      source: "merge-retry",
      outcome: "deferred",
      waitClass: "integration-land-claim-busy",
      holderTaskId: "RUFU-926",
    });
    // The lease key embeds a branch name and the refusal sentence belongs to the History line.
    expect(JSON.stringify(row.metadata)).not.toContain("integration-land:root:main");
    expect(JSON.stringify(row.metadata)).not.toContain("integration branch claim");
  });

  it("keeps every non-wait refusal on the pre-existing visible park", async () => {
    const refusals = [
      "merge refused: worktree is behind the default branch",
      "Cannot merge RUFU-1038FIX: Workspace Code Review content changed after approval",
    ];
    for (const message of refusals) {
      const task = reviewTask();
      const store = auditSinkStore();
      store.getTask.mockImplementation(async () => task as TaskDetail);

      await runRetry(store, task, new Error(message));

      const live = await store.getTask(task.id) as Task;
      expect(live.status, message).toBe("failed");
      expect(String(live.error), message).toContain(AUTO_MERGE_RETRY_REJECTED_PREFIX);
      expect(String(live.error), message).toContain(message);
      expect(store.recordRunAuditEvent.mock.calls.map((call) => call[0].mutationType))
        .not.toContain("task:merge-wait-retry-deferred");
    }
  });
});
