/*
FNXC:StallParkReleaseBound 2026-11-24-19:33 (RUFU-877, Symptom Verification):
The stall PARK was bounded while the RELEASE / re-park oscillation was not: each of the five automatic arms
that lifts `in-review-stall-deadlock` carried its own bound or none, so a card could be un-parked, stall on
the same untouched blocker, and be un-parked again with every turn reading like progress. RUFU-398 made the
loop countable and changed no decision; this file pins the decision that consumes it — the one shared refusal
predicate (`evaluateStallParkReleaseAdmission`) reached through every guarded arm — driven through the REAL
sweeps so the guard is proven at each call site rather than at the predicate.

What each case pins, per arm:
  withheld  — the arm performs NO write of any kind (no seed, no clear, park byte-identical) and the
              refusal still speaks through all three surfaces (audit row, History line, mailbox notice);
  admitted  — a streak one park short of the limit still releases, so the bound under-arms by design;
  attempt   — `mergeRetries > 0` buys a fresh release even at a saturated register (the conjunct that
              makes a real delivery attempt the reset, not a second counter to babysit).
The stale-content arm additionally pins its deliberate EXEMPTION: RUFU-343's disproven-park branch releases
at a saturated register without a word, because its premise was measured false — releasing it is a
correction, not one more turn of the loop.

WHY THE `unrun-gate-reroute` ARM NOW PINS BOTH HALVES: RUFU-877 authored it as a defense-in-depth entry
check, because its call site sat behind `classifyUnrunGatePark`, which refused `task.paused === true` while
the guard's first conjunct requires exactly that pause - a refusal there was unreachable through routing, and
inventing a fixture would have meant fabricating a park shape the classifier could not produce. RUFU-641
retired that pause veto (the two sentence-reading filters were deciding the same pause with two vocabularies),
so this arm now admits the engine's own stall park and its refusal is reachable: the case below drives it
through the real sweep at a saturated register.
*/
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
One seam is controlled — the re-seed lanes, which are what a refusal must stop BEFORE — and every
classifier stays real. A mocked classifier would let a mis-classified card pass as a withheld release,
which is the exact false-green this file's own RUFU-343 precedent forbids.
*/
const recovery = vi.hoisted(() => ({
  capture: vi.fn(),
  unrunSeed: vi.fn(),
  staleSeed: vi.fn(),
  resolveColumns: vi.fn(),
  resolveGate: vi.fn(),
  blocker: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveProjectColumnsForRoles: recovery.resolveColumns,
  resolvePreMergeGateForTask: recovery.resolveGate,
  getTaskMergeBlocker: recovery.blocker,
}));
vi.mock("../merge/merge-content-capture.js", () => ({ captureMergeContentDescriptor: recovery.capture }));
vi.mock("../merge/pre-merge-gate-reseed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../merge/pre-merge-gate-reseed.js")>()),
  rerouteUnrunPreMergeGateToReview: recovery.unrunSeed,
}));
vi.mock("../merge/stale-content-review-reroute.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../merge/stale-content-review-reroute.js")>()),
  rerouteSingularStaleContentToReview: recovery.staleSeed,
}));

import {
  computeStallParkEpisode,
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  STALE_CONTENT_APPROVAL_BLOCKER,
  STALL_PARK_EPISODE_METADATA_KEY,
  STALL_PARK_NO_ATTEMPT_PARK_LIMIT,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  readStallParkReleaseEpisode,
  type Task,
  type WorkflowStepResult,
} from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { STALL_PARK_RELEASE_WITHHELD_EVENT } from "../notification/stall-park-release-notice.js";

const NOW = Date.parse("2026-11-24T09:00:00.000Z");

/** The watchdog's own sentence, with an arm-specific tail: never-ran / stale-content / plain. */
const stallSentence = (tail: string) =>
  `In-review stall deadlock: completed-review-status-none — 3 identical in-review stall observations in `
  + `one unchanged episode (stall observations, not merge attempts). ${tail}`;

const NO_VERDICT_TAIL = "Cannot merge CARD: completed review task has no merge owner or status for >= 5 min";

/** One park of an unbroken no-attempt streak, authored by the SAME writer the disposition uses. */
function parkEpisode(previous: unknown, code = "completed-review-status-none", reason = NO_VERDICT_TAIL) {
  return computeStallParkEpisode({
    previous,
    code,
    reason,
    episodeHasMergeAttempt: false,
    now: NOW,
  })[STALL_PARK_EPISODE_METADATA_KEY];
}

/** `parks` consecutive parks with no merge attempt between them — the register the bound reads. */
function sourceMetadata(parks: number): Record<string, unknown> {
  let previous: unknown;
  for (let i = 0; i < parks; i += 1) previous = parkEpisode(previous);
  return previous ? { [STALL_PARK_EPISODE_METADATA_KEY]: previous } : {};
}

const planVerdictlessRow = (): WorkflowStepResult => ({
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  status: "failed",
  reviewKind: "plan",
  startedAt: "2026-11-23T10:00:00.000Z",
  completedAt: "2026-11-23T10:04:00.000Z",
});

const codeVerdictlessRow = (): WorkflowStepResult => ({
  workflowStepId: "code-review",
  workflowStepName: "Code Review",
  status: "failed",
  reviewKind: "code",
  startedAt: "2026-11-23T11:00:00.000Z",
  completedAt: "2026-11-23T11:04:00.000Z",
});

/** The parked row every arm starts from; each arm overrides the sentence and gate evidence it needs. */
function stalledCard(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: `Stall-park release bound ${id}`,
    description: "",
    column: "in-review",
    status: "failed",
    error: stallSentence(NO_VERDICT_TAIL),
    paused: true,
    userPaused: false,
    pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
    autoMerge: true,
    mergeRetries: 0,
    worktree: `/tmp/${id.toLowerCase()}`,
    branch: `fusion/${id.toLowerCase()}`,
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    dependencies: [],
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [planVerdictlessRow()],
    columnMovedAt: new Date(NOW - 6 * 60 * 60 * 1000).toISOString(),
    createdAt: "2026-11-20T00:00:00.000Z",
    updatedAt: new Date(NOW - 60 * 60 * 1000).toISOString(),
    ...overrides,
  } as Task;
}

/**
 * The store the two sweeps need, with the pass-cache epochs RUFU-584 made mandatory and an in-place
 * `updateTaskAtomic` so a withheld arm's "no write at all" is assertable against the same object the
 * sweep read (a copy would let a swallowed patch look like a refusal).
 */
function sweepStore(task: Task, options: { logEntryOnce?: boolean } = {}) {
  /*
  FNXC:MailboxNoticeOutcome 2026-11-27-22:20 (RUFU-408):
  The fake used to answer `{ appended: true }`, which said nothing about whether a row was created. RUFU-408
  made that question the helper's whole return value, so an unanswered fake now honestly reports `deduped`
  even though this fixture means "the notice row was written". Say what a real store says.
  */
  const messageStore = { sendMessageOnce: vi.fn(async () => ({ message: {} as never, inserted: true })) };
  const store: Record<string, unknown> = Object.assign(new EventEmitter(), {
    messageStore,
    getSettings: vi.fn(async () => ({ autoMerge: true, globalPause: false, enginePaused: false })),
    listTasks: vi.fn(async (o?: { column?: string[] | string }) => {
      const column = o?.column;
      const lanes = Array.isArray(column) ? column : column === undefined ? undefined : [column];
      return lanes && !lanes.includes(task.column) ? [] : [task];
    }),
    getTask: vi.fn(async () => task),
    getProjectId: vi.fn(() => "test-project"),
    getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    peekMergeQueue: vi.fn(async () => []),
    getMergeRequestRecordAsync: vi.fn(async () => null),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
    updateTaskAtomic: vi.fn(async (_id: string, reduce: (live: Task) => Partial<Task> | null) => {
      const patch = reduce(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask: vi.fn(async () => task),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTaskWorkflowSelection: vi.fn(() => null),
    getTaskWorkflowSelectionAsync: vi.fn(async () => null),
    getWorkflowDefinition: vi.fn(async () => undefined),
    listWorkflowDefinitions: vi.fn(async () => []),
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
  });
  if (options.logEntryOnce !== false) {
    store.logEntryOnce = vi.fn(async (_id: string, _input: Record<string, unknown>) => true);
  }
  return store as any;
}

/**
 * Every arm reaches the operator through `options.messageStore`, which the store fake carries but the
 * manager never reads off the store — a missing wire here would silently downgrade every refusal notice
 * to `unavailable` and the mailbox assertions would be vacuous.
 */
function managerFor(store: any, rootDir: string, options: Record<string, unknown> = {}) {
  return new SelfHealingManager(store, {
    rootDir,
    messageStore: store.messageStore,
    ...options,
  } as never);
}

function auditRows(store: any, mutationType: string) {
  return (store.recordRunAuditEvent.mock.calls as unknown as Array<[Record<string, any>]>)
    .map(([row]) => row)
    .filter((row) => row?.mutationType === mutationType);
}

function historyLines(store: any): string[] {
  const lines: string[] = [];
  for (const call of store.logEntry.mock.calls as unknown as Array<[string, string]>) lines.push(call[1]);
  for (const call of store.logEntryOnce.mock.calls as unknown as Array<[string, { action: string }]>) {
    lines.push(call[1].action);
  }
  return lines.filter((line) => line.includes("[stall-park-release-withheld]"));
}

function noticeBodies(store: any): string[] {
  return (store.messageStore.sendMessageOnce.mock.calls as unknown as Array<[Record<string, any>]>)
    .map(([message]) => String(message?.content ?? ""));
}

/** The three surfaces a refusal must speak through, asserted identically for every arm. */
function expectRefusalSurfaces(store: any, task: Task, arm: string, noAttemptParkCount: number) {
  const rows = auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT);
  expect(rows).toHaveLength(1);
  expect(rows[0]!.metadata).toEqual(expect.objectContaining({
    taskId: task.id,
    arm,
    code: "completed-review-status-none",
    noAttemptParkCount,
    limit: STALL_PARK_NO_ATTEMPT_PARK_LIMIT,
    notice: "inserted",
    source: "self-healing",
  }));
  // ids / counts / fixed enums only: a closed key set is what keeps refusal prose out of the row.
  expect(Object.keys(rows[0]!.metadata!).sort()).toEqual([
    "arm", "code", "limit", "noAttemptParkCount", "notice", "source", "taskId", "withheldAgeMs",
  ]);
  const lines = historyLines(store);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(arm);
  expect(lines[0]).toContain(`${STALL_PARK_NO_ATTEMPT_PARK_LIMIT} parks`);
  const notices = noticeBodies(store);
  expect(notices).toHaveLength(1);
  expect(notices[0]).toContain(task.id);
  expect(notices[0]).toContain(arm);
  expect(notices[0]).toContain("Retry the card to re-arm one release");
}

/** The park as written — the byte-identical state a refusal must leave behind. */
function expectParkIntact(task: Task, error: string) {
  expect(task.status).toBe("failed");
  expect(task.error).toBe(error);
  expect(task.paused).toBe(true);
  expect(task.pausedReason).toBe(IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON);
  expect(task.mergeRetries).toBe(0);
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date(NOW) });
  // These fakes are module-level, so an uncleared call count from the previous case reads as this arm's.
  for (const fn of Object.values(recovery)) fn.mockReset();
  recovery.resolveColumns.mockResolvedValue(new Set(["in-review"]));
  recovery.resolveGate.mockResolvedValue({
    provenance: "selection",
    selectionAbsent: false,
    requiredPreMergeStepIds: new Set(["plan-review", "code-review"]),
    reviewColumns: new Set(["in-review"]),
    expectedWorkflowSelection: null,
  });
  recovery.blocker.mockReturnValue(undefined);
  recovery.capture.mockResolvedValue({ kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } });
  recovery.unrunSeed.mockResolvedValue({
    rerouted: true, reason: "seeded", nodeId: "plan-review", workflowStepId: "plan-review",
  });
  recovery.staleSeed.mockResolvedValue({
    rerouted: true, reason: "reseeded", nodeId: "code-review", workflowStepId: "code-review",
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("stall-park release bound — withheld at the limit, per guarded arm", () => {
  it("verdictless-gate-reroute: refuses before the seed and leaves the park byte-identical", async () => {
    const task = stalledCard("RUFU-877VD", { sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT) });
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877vd");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expectParkIntact(task, stallSentence(NO_VERDICT_TAIL));
    expectRefusalSurfaces(store, task, "verdictless-gate-reroute", STALL_PARK_NO_ATTEMPT_PARK_LIMIT);
    manager.stop();
  });

  it("recoverable-unrun-gate-clear: refuses before its clear-before-seed writes anything", async () => {
    const error = stallSentence(`Cannot merge RUFU-877RC: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`);
    const task = stalledCard("RUFU-877RC", {
      error,
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT),
      // An AUTHORED verdict plus an APPROVED plan gate: a verdict-less row would also arm the verdict-less
      // recovery, and a zero-row plan gate would also arm the never-ran re-route recovery. RUFU-641 removed
      // that second hall's pause veto, so this fixture must now leave no gate with zero results to keep
      // pinning ONE refusal from ONE arm instead of two refusals from two arms reading the same row.
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", reviewKind: "plan" },
        { workflowStepId: "code-review", status: "failed", verdict: "REVISE" },
      ],
    });
    recovery.blocker.mockReturnValue(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877rc");

    await manager.recoverMergeableReviewTasks();

    // The dangerous ordering this card called out: this arm clears FIRST, so a guard placed after the
    // clear would have watched the release happen and then reported it.
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(recovery.unrunSeed).not.toHaveBeenCalled();
    expectParkIntact(task, error);
    expectRefusalSurfaces(store, task, "recoverable-unrun-gate-clear", STALL_PARK_NO_ATTEMPT_PARK_LIMIT);
    manager.stop();
  });

  it("stale-content-reseed: refuses before spending a bounded re-seed attempt", async () => {
    const error = stallSentence(`Cannot merge RUFU-877SC: ${STALE_CONTENT_APPROVAL_BLOCKER}`);
    const task = stalledCard("RUFU-877SC", {
      error,
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT),
      workflowStepResults: [{ workflowStepId: "code-review", status: "passed", reviewInputFingerprint: "old" }],
    });
    recovery.blocker.mockReturnValue(`Cannot merge RUFU-877SC: ${STALE_CONTENT_APPROVAL_BLOCKER}`);
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877sc");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.staleSeed).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expectParkIntact(task, error);
    expectRefusalSurfaces(store, task, "stale-content-reseed", STALL_PARK_NO_ATTEMPT_PARK_LIMIT);
    manager.stop();
  });

  it("unrun-gate-reroute: refuses at the limit before its seed writes anything", async () => {
    /*
    FNXC:UnrunGateStallParkAdmission 2026-11-30-02:17 (RUFU-641, Step 5 census):
    The behavioral half of the claim RUFU-877 could only state structurally. The card is RUFU-641's own
    class - the engine's stall park over a never-ran refusal, plan gate approved, code gate with zero rows -
    and the live merge door no longer answers the BARE not-run blocker, which is the recoverable-clear arm's
    own premise. So exactly one arm reaches this row: the never-ran re-route hall, whose classifier admits it
    since RUFU-641 and whose release the saturated register withholds. `stall-park-release-arm-census.test.ts`
    keeps the placement (guard before the seed) pinned; this proves the refusal performs no write and still
    speaks through all three surfaces.
    */
    const error = stallSentence(`Cannot merge RUFU-877RER: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`);
    const task = stalledCard("RUFU-877RER", {
      error,
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT),
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", reviewKind: "plan" },
      ],
    });
    recovery.blocker.mockReturnValue(`${PRE_MERGE_STEPS_NOT_RUN_BLOCKER} (code-review has no result yet)`);
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877rer");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expectParkIntact(task, error);
    expectRefusalSurfaces(store, task, "unrun-gate-reroute", STALL_PARK_NO_ATTEMPT_PARK_LIMIT);
    manager.stop();
  });

  it("no-verdict-seed: refuses before delegating a review run the parked card cannot use", async () => {
    const task = stalledCard("RUFU-877NV", {
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT),
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", reviewKind: "plan" },
        codeVerdictlessRow(),
      ],
    });
    const store = sweepStore(task);
    const delegate = vi.fn(async () => "rerouted");
    const manager = managerFor(store, "/tmp/rufu-877nv", {
      // The sweep short-circuits without its fixer option; the no-verdict loop is downstream of it.
      recoverFailedPreMergeStep: vi.fn(async () => false),
      rerouteFailedNoVerdictPreMergeReview: delegate,
    });

    await manager.recoverReviewTasksWithFailedPreMergeSteps();

    expect(delegate).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expectParkIntact(task, stallSentence(NO_VERDICT_TAIL));
    expectRefusalSurfaces(store, task, "no-verdict-seed", STALL_PARK_NO_ATTEMPT_PARK_LIMIT);
    manager.stop();
  });

  it("holds one refusal per arm per window rather than one per pass", async () => {
    const task = stalledCard("RUFU-877DW", { sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT) });
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877dw");

    await manager.recoverMergeableReviewTasks();
    await manager.recoverMergeableReviewTasks();
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(1);

    vi.advanceTimersByTime(WEDGE_RENOTIFY_COOLDOWN_MS + 60_000);
    await manager.recoverMergeableReviewTasks();
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(2);
    manager.stop();
  });
});

describe("stall-park release bound — admitted below the limit and by exemption", () => {
  it("releases a verdict-less park one park short of the bound and burns no refusal row", async () => {
    const task = stalledCard("RUFU-877OK", { sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT - 1) });
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877ok");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).toHaveBeenCalledTimes(1);
    expect(task.status).toBeNull();
    expect(task.error).toBeNull();
    expect(task.paused).toBe(false);
    expect(task.pausedReason).toBeNull();
    expect(task.mergeRetries).toBe(0);
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
    manager.stop();
  });

  it("releases the recoverable never-ran park below the bound and wipes the stale IR pin", async () => {
    const task = stalledCard("RUFU-877OK2", {
      error: stallSentence(`Cannot merge RUFU-877OK2: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`),
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT - 1),
      workflowStepResults: [{ workflowStepId: "code-review", status: "failed", verdict: "REVISE" }],
      workflowIrPin: { ir: "{}", nodeId: "code-review", columnId: "in-review" } as never,
      workflowIrPinNodeId: "code-review",
      workflowIrPinColumnId: "in-review",
    });
    recovery.blocker.mockReturnValue(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877ok2");

    await manager.recoverMergeableReviewTasks();

    expect(task.status).toBeNull();
    expect(task.error).toBeNull();
    expect(task.paused).toBe(false);
    expect(task.pausedReason).toBeNull();
    expect(task.mergeRetries).toBe(0);
    expect(task.workflowIrPin).toBeNull();
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
    manager.stop();
  });

  it("re-seeds a stale-content park below the bound through the re-seed lane", async () => {
    const task = stalledCard("RUFU-877OK3", {
      error: stallSentence(`Cannot merge RUFU-877OK3: ${STALE_CONTENT_APPROVAL_BLOCKER}`),
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT - 1),
      workflowStepResults: [{ workflowStepId: "code-review", status: "passed", reviewInputFingerprint: "old" }],
    });
    recovery.blocker.mockReturnValue(`Cannot merge RUFU-877OK3: ${STALE_CONTENT_APPROVAL_BLOCKER}`);
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877ok3");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.staleSeed).toHaveBeenCalledTimes(1);
    expect(task.paused).toBe(false);
    expect(task.error).toBeNull();
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
    manager.stop();
  });

  it("lifts the no-verdict park below the bound after the delegated seed succeeds", async () => {
    const task = stalledCard("RUFU-877OK4", {
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT - 1),
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", reviewKind: "plan" },
        codeVerdictlessRow(),
      ],
    });
    const store = sweepStore(task);
    const delegate = vi.fn(async () => "rerouted");
    const manager = managerFor(store, "/tmp/rufu-877ok4", {
      recoverFailedPreMergeStep: vi.fn(async () => false),
      rerouteFailedNoVerdictPreMergeReview: delegate,
    });

    await manager.recoverReviewTasksWithFailedPreMergeSteps();

    expect(delegate).toHaveBeenCalledTimes(1);
    expect(task.paused).toBe(false);
    expect(task.error).toBeNull();
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
    manager.stop();
  });

  it("unrun-gate-reroute admits its own park class at a saturated register — the guard cannot over-arm it", async () => {
    /*
    The unpaused never-ran park is not the stall park: conjunct 1 of the shared predicate requires the
    canonical stall-deadlock pause, so a saturated register must NOT freeze this release. RUFU-641 widened
    `classifyUnrunGatePark` to ADMIT a canonical stall park (that is the class this card repairs), so the
    claim this case pins is the pause's absence, not the classifier's old pause veto.
    */
    const task = stalledCard("RUFU-877UG", {
      error: `AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-877UG: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`,
      paused: false,
      pausedReason: null,
      mergeRetries: 1,
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT * 3),
      workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", reviewKind: "plan" }],
    });
    recovery.blocker.mockReturnValue(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877ug");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).toHaveBeenCalledTimes(1);
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
    manager.stop();
  });

  it("lets a merge attempt buy a fresh release: a saturated register admits once mergeRetries > 0", async () => {
    const task = stalledCard("RUFU-877MA", {
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT),
      mergeRetries: 1,
    });
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877ma");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).toHaveBeenCalledTimes(1);
    expect(task.paused).toBe(false);
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
    manager.stop();
  });

  it("admits a card whose register is absent or malformed — under-arming is the designed default", async () => {
    for (const register of [undefined, { stallParkEpisode: { nonsense: true } }] as const) {
      const task = stalledCard("RUFU-877AB", { sourceMetadata: register ? (register as Record<string, unknown>) : undefined });
      const store = sweepStore(task);
      const manager = managerFor(store, "/tmp/rufu-877ab");

      await manager.recoverMergeableReviewTasks();

      expect(readStallParkReleaseEpisode(task.sourceMetadata)).toBeUndefined();
      expect(recovery.unrunSeed).toHaveBeenCalledTimes(1);
      expect(task.paused).toBe(false);
      expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
      manager.stop();
      recovery.unrunSeed.mockClear();
    }
  });

  it("exempts RUFU-343's disproven-park release: a park the live door disproves still clears at the bound", async () => {
    const error = stallSentence(`Cannot merge RUFU-877EX: ${STALE_CONTENT_APPROVAL_BLOCKER}`);
    const task = stalledCard("RUFU-877EX", {
      error,
      sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT * 3),
      workflowStepResults: [{ workflowStepId: "code-review", status: "passed", reviewInputFingerprint: "current" }],
    });
    // The disproven park: the door no longer finds its own sentence against current content.
    recovery.blocker.mockReturnValue(undefined);
    const store = sweepStore(task);
    const manager = managerFor(store, "/tmp/rufu-877ex");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.staleSeed).not.toHaveBeenCalled();
    expect(task.paused).toBe(false);
    expect(task.pausedReason).toBeNull();
    expect(task.status).toBeNull();
    expect(auditRows(store, STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
    expect(auditRows(store, "task:merge-stale-content-review-rerouted")[0]?.metadata)
      .toMatchObject({ reason: "park-release", parkShape: "stall-deadlock", parkCleared: true });
    manager.stop();
  });
});

/*
FNXC:StallParkReleaseBound 2026-11-26-19:40 (RUFU-877, FN-9175 sink-health coverage at the new site):
This card authored a NEW engine run-audit emitter, and FN-9175's rule for one is behavioral sink-health
coverage, not a code read: absent, throwing, and rejecting sinks must leave the REFUSAL, the park, and the
other two operator surfaces identical. The seam is proven upstream (`emit-bounded-run-audit.test.ts` covers
the never-settling host with its own timer override), so what these cases pin is what only a site-level test
can see: the withheld decision never reads the emit's outcome, and a sink failure cannot silently downgrade a
refusal into a release.
*/
describe("stall-park release refusal does not depend on its audit sink", () => {
  const withheldSaturatedCard = (id: string): Task =>
    stalledCard(id, { sourceMetadata: sourceMetadata(STALL_PARK_NO_ATTEMPT_PARK_LIMIT) });

  it("withholds, parks, and narrates through the remaining surfaces when the audit sink throws", async () => {
    const task = withheldSaturatedCard("RUFU-877HS1");
    const store = sweepStore(task);
    store.recordRunAuditEvent = vi.fn(async () => {
      throw new Error("audit store unreachable");
    });
    const manager = managerFor(store, "/tmp/rufu-877hs1");

    // The sweep must settle normally — a throwing sink may neither reject the pass nor skip the refusal.
    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expectParkIntact(task, stallSentence(NO_VERDICT_TAIL));
    expect(historyLines(store)).toHaveLength(1);
    expect(noticeBodies(store)).toHaveLength(1);
    manager.stop();
  });

  it("withholds identically when the audit sink rejects", async () => {
    const task = withheldSaturatedCard("RUFU-877HS2");
    const store = sweepStore(task);
    store.recordRunAuditEvent = vi.fn(() => Promise.reject(new Error("audit write rejected")));
    const manager = managerFor(store, "/tmp/rufu-877hs2");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).not.toHaveBeenCalled();
    expectParkIntact(task, stallSentence(NO_VERDICT_TAIL));
    expect(historyLines(store)).toHaveLength(1);
    expect(noticeBodies(store)).toHaveLength(1);
    manager.stop();
  });

  it("withholds identically when the store carries no audit sink at all", async () => {
    const task = withheldSaturatedCard("RUFU-877HS3");
    const store = sweepStore(task);
    delete (store as Record<string, unknown>).recordRunAuditEvent;
    const manager = managerFor(store, "/tmp/rufu-877hs3");

    await manager.recoverMergeableReviewTasks();

    expect(recovery.unrunSeed).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
    expectParkIntact(task, stallSentence(NO_VERDICT_TAIL));
    expect(historyLines(store)).toHaveLength(1);
    expect(noticeBodies(store)).toHaveLength(1);
    manager.stop();
  });
});
