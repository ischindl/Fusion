import { leaseAwareClaimOccupancy } from "./claim-occupancy-test-helpers.js";
import { describe, expect, it, vi, beforeEach } from "vitest";

/*
FNXC:StaleContentParkRelease 2026-12-13-13:27 (RUFU-1066):
Acceptance suite for the release owner of the engine's own `in-review-stall-deadlock` park when that
park was authored for a stale-content refusal. Rescued from RUFU-342's `review-stall-deadlock-release.test.ts`
(tag `bb71e0f152`) and adapted onto the landed release lane:

- The tag's `stall-deadlock-park` shape name is the landed `stall-deadlock` (RUFU-343).
- The tag's `task:in-review-stall-deadlock-park-released(-no-action)` pair is superseded by the landed
  `task:merge-stale-content-review-rerouted` key set: a release reports `reason: "park-release"` (the
  disproven-park branch) or `reason: "seeded"` (the re-seed branch), a refusal reports the reroute's own
  reason, and `parkShape`/`parkCleared`/`mergeRetriesReset` carry the release facts. One event answers
  "released" and "still held, for THIS fixed reason"; declaring a sibling pair for the same fact is what
  this card's completion criteria forbid.
- The tag's `parkStrippedTaskView` is superseded by the lane-local `staleContentDoorView` (the same
  `{ status: undefined, paused: false }` idiom, applied only for a row the classifier already proved is
  a stale-content park).
- The tag's `releaseStaleContentDeadlockPark` standalone arm is superseded by the disproven-park branch
  inside `routeStaleSingularApprovalBackToReview`, which the RUFU-877 release bound deliberately does
  NOT guard (its premise was measured false, so releasing it is a correction, not one more turn of the
  loop). The re-seed branch sits BEHIND that bound; the fixtures carry no stall-park episode, which the
  admission reads as fail-open (a missing register means ADMIT).

The row under test is RUFU-301's shape verbatim: `status:"failed"`, `paused:true`,
`pausedReason:"in-review-stall-deadlock"`, an error that ENDS with the canonical stale-content sentence,
and a content proof that measures identical to the approved one. Nothing here mocks the door:
`getTaskMergeBlocker`, `classifyStaleContentPark`, `rerouteSingularStaleContentToReview` and the fenced
clear all run for real. Only the seams that read the outside world are stubbed: merge-content capture
(git), the workflow-IR / review-lane / pre-merge-gate resolution, and the continuation-seed write.

The negative invariant this suite exists to protect: `userPaused: true`, a non-engine pause reason,
`deletedAt` and `autoMerge === false` are refused by every arm and are never un-paused.
*/
const seam = vi.hoisted(() => ({
  capture: vi.fn(),
  resolveColumns: vi.fn(),
  resolveIr: vi.fn(),
  resolveIrWithProvenance: vi.fn(),
  resolveGate: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveProjectColumnsForRoles: seam.resolveColumns,
  resolveWorkflowIrForTask: seam.resolveIr,
  resolveWorkflowIrForTaskWithProvenance: seam.resolveIrWithProvenance,
  resolvePreMergeGateForTask: seam.resolveGate,
}));
vi.mock("../merge/merge-content-capture.js", () => ({ captureMergeContentDescriptor: seam.capture }));

import {
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
  STALE_CONTENT_APPROVAL_BLOCKER,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { AUTO_MERGE_RETRY_REJECTED_PREFIX, classifyStaleContentPark } from "../merge/stale-content-park.js";

/** The fingerprint the live merge door recomputes for the branch to be merged. */
const LIVE_FINGERPRINT = "git-diff-tip-current";
/** What an earlier review recorded, i.e. content that is no longer the tip. */
const STALE_FINGERPRINT = "git-diff-tip-older";

const staleParkError = (code = "completed-review-status-none") =>
  `In-review stall deadlock: ${code} — 4 identical in-review stall observations in one unchanged episode (stall observations, not merge attempts). Cannot merge RUFU-301: ${STALE_CONTENT_APPROVAL_BLOCKER}`;

/** A code-review APPROVE whose recorded proof is `reviewInputFingerprint`. */
function approvedCodeReviewRow(reviewInputFingerprint: string) {
  return {
    phase: "pre-merge" as const,
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    status: "passed" as const,
    verdict: "APPROVE" as const,
    reviewKind: "code",
    reviewInputFingerprint,
    startedAt: "2026-12-01T00:00:00.000Z",
    completedAt: "2026-12-01T00:05:00.000Z",
  };
}

/** RUFU-301's measured shape: parked by the watchdog over a stale-content refusal. */
function parkedTask(overrides: Record<string, unknown> = {}): Task {
  return {
    id: "RUFU-342",
    title: "Stale-content stall park",
    description: "A review-lane card parked by the engine's own stall disposition.",
    column: "in-review",
    status: "failed",
    error: staleParkError(),
    paused: true,
    pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
    autoMerge: true,
    worktree: ".fusion/worktrees/rufu-342",
    branch: "fusion/rufu-342",
    mergeRetries: 2,
    steps: [],
    workflowStepResults: [approvedCodeReviewRow(STALE_FINGERPRINT)],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  } as Task;
}

type TestStore = {
  row: Task;
  seeds: Array<Record<string, unknown>>;
  logs: string[];
  audit: Array<Record<string, unknown>>;
  seedOutcome: { seeded: boolean };
  mergeTask: ReturnType<typeof vi.fn>;
  updateTaskAtomic: ReturnType<typeof vi.fn>;
  recordRunAuditEvent: ReturnType<typeof vi.fn>;
  seedWorkspaceCodeReviewContinuationIfIdle: ReturnType<typeof vi.fn>;
};

function storeFor(initial: Task): TestStore {
  /*
  FNXC:FakeStorePatchSemantics 2026-12-13-13:27 (RUFU-1066, per RUFU-604):
  `sourceMetadataPatch` is a KEY-LEVEL channel the real store merges into `task.sourceMetadata`; a fake
  that Object.assigns the whole patch would report a key-level writer as having written nothing. The
  merge-lane decline record the refused-reseed case writes goes through exactly that channel.
  */
  const applyLikeStore = (target: Task, patch: Partial<Task>) => {
    const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> };
    Object.assign(target, rest);
    if (sourceMetadataPatch === null) target.sourceMetadata = undefined;
    else if (sourceMetadataPatch) target.sourceMetadata = { ...(target.sourceMetadata ?? {}), ...sourceMetadataPatch };
  };
  const store = {
    row: initial,
    seeds: [] as Array<Record<string, unknown>>,
    logs: [] as string[],
    audit: [] as Array<Record<string, unknown>>,
    seedOutcome: { seeded: true },
    getTask: vi.fn(async () => store.row),
    getSettings: vi.fn(async () => ({
      autoMerge: true, globalPause: false, enginePaused: false, taskStuckTimeoutMs: 60_000, maxAutoMergeRetries: 3,
    })),
    listTasks: vi.fn(async ({ column }: { column?: string } = {}) => (!column || store.row.column === column ? [store.row] : [])),
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      applyLikeStore(store.row, patch);
      return store.row;
    }),
    updateTaskAtomic: vi.fn(async (_id: string, updater: (current: Task) => Partial<Task> | null) => {
      const patch = updater(store.row);
      if (!patch) return null;
      applyLikeStore(store.row, patch);
      return store.row;
    }),
    logEntry: vi.fn(async (_id: string, message: string) => { store.logs.push(message); }),
    recordRunAuditEvent: vi.fn(async (event: Record<string, unknown>) => { store.audit.push(event); }),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: ["code-review"] })),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async (input: Record<string, unknown>) => {
      store.seeds.push(input);
      return store.seedOutcome;
    }),
    getBranchGroup: vi.fn(async () => null),
    peekMergeQueue: vi.fn(async () => []),
    mergeTask: vi.fn(async () => ({ success: true })),
  } as unknown as TestStore & TaskStore;
  return store;
}

async function runSweep(store: TaskStore) {
  const manager = new SelfHealingManager(store, {
    rootDir: "/tmp/fusion-rufu-1066-stale-park",
    getExecutingTaskIds: () => new Set<string>(),
  });
  await manager.recoverMergeableReviewTasks();
  manager.stop();
}

function auditRows(store: TestStore, type: string) {
  return store.audit.filter((row) => row.mutationType === type);
}

/** Rows claiming a release that actually cleared the park — the negative invariant reads these. */
function clearedReleaseRows(store: TestStore) {
  return auditRows(store, "task:merge-stale-content-review-rerouted")
    .filter((row) => (row.metadata as Record<string, unknown> | undefined)?.parkCleared === true);
}

beforeEach(() => {
  seam.resolveColumns.mockResolvedValue(new Set(["in-review"]));
  seam.resolveIr.mockResolvedValue({
    name: "stale-park-fixture",
    nodes: [{ id: "code-review", kind: "step-review", column: "in-review", config: { reviewKind: "code", defaultOn: true } }],
    edges: [],
  });
  seam.resolveIrWithProvenance.mockResolvedValue({
    source: "task",
    ir: {
      name: "stale-park-fixture",
      nodes: [{ id: "code-review", kind: "step-review", column: "in-review", config: { reviewKind: "code", defaultOn: true } }],
      edges: [],
    },
  });
  seam.resolveGate.mockResolvedValue({
    provenance: "task",
    selectionAbsent: false,
    requiredPreMergeStepIds: new Set(["code-review"]),
  });
  seam.capture.mockResolvedValue({ kind: "singular", diff: { state: "fingerprint", fingerprint: LIVE_FINGERPRINT } });
});

describe("RUFU-1066 engine stall-park release (rescued from RUFU-342)", () => {
  it("admits the engine-authored stale-content stall park as a park shape (RUFU-301's exact row)", () => {
    const task = parkedTask();
    // The premise: this row IS a stale-content park even though it is paused, because the pause is the
    // engine's own. An operator pause is a different party and keeps its refusal, and a paused card
    // whose error no longer names stale content is not this class at all.
    expect(classifyStaleContentPark(task)).toBe("stall-deadlock");
    expect(classifyStaleContentPark({ ...task, pausedReason: "manual-review-hold" })).toBeUndefined();
    expect(classifyStaleContentPark({ ...task, userPaused: true })).toBeUndefined();
    expect(classifyStaleContentPark({ ...task, deletedAt: "2026-12-01T00:00:00.000Z" })).toBeUndefined();
    expect(classifyStaleContentPark({ ...task, error: "an unrelated failure" })).toBeUndefined();
    // The three pre-existing shapes keep their own names.
    expect(classifyStaleContentPark({ ...task, paused: false, pausedReason: null })).toBe("raw-blocker");
    expect(classifyStaleContentPark({
      ...task, paused: false, pausedReason: null,
      error: `${AUTO_MERGE_RETRY_REJECTED_PREFIX} ${STALE_CONTENT_APPROVAL_BLOCKER}`,
    })).toBe("retry-rejected");
    expect(classifyStaleContentPark({ ...task, paused: false, pausedReason: null, status: null })).toBe("retry-exhausted");
  });

  it("releases the park when the stale-content condition no longer applies to current content", async () => {
    const task = parkedTask({ workflowStepResults: [approvedCodeReviewRow(LIVE_FINGERPRINT)] });
    const store = storeFor(task);
    // Current content equals the content the approval recorded: the refusal has lapsed.
    seam.capture.mockResolvedValue({ kind: "singular", diff: { state: "fingerprint", fingerprint: LIVE_FINGERPRINT } });

    await runSweep(store as unknown as TaskStore);

    expect(store.row.status).toBeNull();
    expect(store.row.error).toBeNull();
    expect(store.row.paused).toBe(false);
    expect(store.row.pausedReason ?? null).toBeNull();
    expect(store.row.mergeRetries).toBe(0);
    // No backward move: the card stays in its review lane.
    expect(store.row.column).toBe("in-review");
    // Nothing was approved and nothing was re-reviewed: the recorded rows are exactly what they were,
    // and the release burned no review cycle.
    expect(store.row.workflowStepResults).toEqual([approvedCodeReviewRow(LIVE_FINGERPRINT)]);
    expect(store.seeds).toHaveLength(0);

    expect(auditRows(store, "task:merge-stale-content-review-rerouted")).toMatchObject([{
      agentId: "self-healing",
      metadata: {
        taskId: "RUFU-342",
        reason: "park-release",
        source: "self-healing",
        parkShape: "stall-deadlock",
        parkCleared: true,
        mergeRetriesReset: true,
      },
    }]);
    expect(store.logs.some((message) => message.includes("released the park without re-running review"))).toBe(true);
  });

  it("re-seeds review instead of silently releasing when the recorded approval is still stale", async () => {
    const task = parkedTask();
    const store = storeFor(task);
    // The lane carries newer content than the approval bound.
    seam.capture.mockResolvedValue({ kind: "singular", diff: { state: "fingerprint", fingerprint: LIVE_FINGERPRINT } });

    await runSweep(store as unknown as TaskStore);

    // Review is asked to look at the current content; no verdict is written on its behalf.
    expect(store.seeds[0]).toMatchObject({ taskId: "RUFU-342", nodeId: "code-review" });
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: "RUFU-342", nodeId: "code-review" }),
      leaseAwareClaimOccupancy,
    );
    expect(store.row.workflowStepResults).toEqual([approvedCodeReviewRow(STALE_FINGERPRINT)]);
    // The park lifts only because the gate is pending again, and the engine's pause goes with it.
    expect(store.row.paused).toBe(false);
    expect(store.row.status).toBeNull();
    expect(auditRows(store, "task:merge-stale-content-review-rerouted")).toMatchObject([{
      metadata: {
        reason: "seeded",
        workflowStepId: "code-review",
        parkShape: "stall-deadlock",
        parkCleared: true,
        mergeRetriesReset: true,
      },
    }]);
  });

  it("keeps the park and records the refusal when the review lane cannot be re-seeded", async () => {
    const task = parkedTask();
    const store = storeFor(task);
    store.seedOutcome = { seeded: false };
    seam.capture.mockResolvedValue({ kind: "singular", diff: { state: "fingerprint", fingerprint: LIVE_FINGERPRINT } });

    await runSweep(store as unknown as TaskStore);

    // The park stands: nothing was cleared, no release row was written.
    expect(store.row.paused).toBe(true);
    expect(store.row.status).toBe("failed");
    expect(clearedReleaseRows(store)).toHaveLength(0);
    // The refusal is queryable: the reroute's own reason rides the landed event, not a silent log line.
    expect(auditRows(store, "task:merge-stale-content-review-rerouted")).toMatchObject([{
      agentId: "self-healing",
      metadata: {
        taskId: "RUFU-342",
        reason: "active-continuation",
        source: "self-healing",
        parkShape: "stall-deadlock",
        parkCleared: false,
        mergeRetriesReset: false,
      },
    }]);
  });

  it("refuses an explicitly user-paused card even with the engine's own pause reason", async () => {
    const task = parkedTask({ userPaused: true });
    const store = storeFor(task);

    await runSweep(store as unknown as TaskStore);

    expect(store.row.paused).toBe(true);
    expect(store.row.userPaused).toBe(true);
    expect(store.row.status).toBe("failed");
    expect(store.seeds).toHaveLength(0);
    expect(clearedReleaseRows(store)).toHaveLength(0);
    expect(auditRows(store, "task:merge-stale-content-review-rerouted")).toHaveLength(0);
  });

  it("refuses an operator-held card and emits nothing", async () => {
    const task = parkedTask({ pausedReason: "manual-review-hold" });
    const store = storeFor(task);

    await runSweep(store as unknown as TaskStore);

    expect(store.row.paused).toBe(true);
    expect(store.row.pausedReason).toBe("manual-review-hold");
    expect(store.seeds).toHaveLength(0);
    expect(clearedReleaseRows(store)).toHaveLength(0);
    expect(auditRows(store, "task:merge-stale-content-review-rerouted")).toHaveLength(0);
  });

  it("refuses a card the project's human-review hold covers (autoMerge false)", async () => {
    const task = parkedTask({ autoMerge: false });
    const store = storeFor(task);

    await runSweep(store as unknown as TaskStore);

    expect(store.row.paused).toBe(true);
    expect(store.row.status).toBe("failed");
    expect(store.seeds).toHaveLength(0);
    expect(clearedReleaseRows(store)).toHaveLength(0);
  });

  it("refuses a deleted card: soft deletion is never un-parked back into existence", async () => {
    const task = parkedTask({ deletedAt: "2026-12-01T00:00:00.000Z" });
    const store = storeFor(task);

    await runSweep(store as unknown as TaskStore);

    expect(store.row.paused).toBe(true);
    expect(store.row.deletedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(store.seeds).toHaveLength(0);
    expect(clearedReleaseRows(store)).toHaveLength(0);
  });

  it("refuses a workspace card: the singular reroute contract cannot serve it", async () => {
    const task = parkedTask({
      workspaceWorktrees: [{ repoPath: "packages/core", worktree: "/wt/core", branch: "fusion/rufu-342" }],
    });
    const store = storeFor(task);
    // The capture answers with the workspace shape the real descriptor would carry: the singular lane
    // returns before the blocker question, so a workspace park is never released or re-seeded here.
    seam.capture.mockResolvedValue({
      kind: "workspace",
      repositories: { state: "captured", fingerprints: {}, inScopeModified: [] },
    });

    await runSweep(store as unknown as TaskStore);

    expect(store.row.paused).toBe(true);
    expect(store.row.status).toBe("failed");
    expect(store.seeds).toHaveLength(0);
    expect(clearedReleaseRows(store)).toHaveLength(0);
    expect(auditRows(store, "task:merge-stale-content-review-rerouted")).toHaveLength(0);
  });

  it("releases once per card and the released card becomes ordinary mergeable work on the next pass", async () => {
    const task = parkedTask({ workflowStepResults: [approvedCodeReviewRow(LIVE_FINGERPRINT)] });
    const store = storeFor(task);
    seam.capture.mockResolvedValue({ kind: "singular", diff: { state: "fingerprint", fingerprint: LIVE_FINGERPRINT } });

    await runSweep(store as unknown as TaskStore);
    // A second pass over the already-released card must not re-emit and must not re-park anything.
    await runSweep(store as unknown as TaskStore);

    expect(auditRows(store, "task:merge-stale-content-review-rerouted")
      .filter((row) => (row.metadata as Record<string, unknown>)?.reason === "park-release")).toHaveLength(1);
    expect(store.row.paused).toBe(false);
    expect(store.row.status).toBeNull();
    /*
    The released card is what a release is FOR: the next pass reads it as ordinary mergeable work
    through the normal merge door, rather than as a park no owner may touch.
    */
    expect(store.mergeTask).toHaveBeenCalledTimes(1);
  });
});