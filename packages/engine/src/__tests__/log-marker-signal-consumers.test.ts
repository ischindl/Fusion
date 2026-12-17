// @vitest-environment node
/*
FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):

BEHAVIORAL CONTRACT for the three engine consumers of the projected log-marker signals. RUFU-635 moved
the surfacing dedup codes, the `Task marked done by agent` timestamps, and the verification-buffer
failure kind out of per-row log greps and into the task-log projection envelope, read once per candidate
set through `readTaskLogMarkerSignals`. The promise this file pins is NO BEHAVIOR CHANGE:

  1. `alreadySurfaced` suppresses a card whose projected surfacing signal matches inside the window,
     re-surfaces when the code changes, and falls back to the raw reverse scan when the projected signal
     is `unknown` or `absent` (the honest direction for a signal this reader cannot prove).
  2. The wedge and limbo done-marker gates answer from the projected `doneMarkerAt` when `known`, and
     the limbo gate still measures the grace window from the SAME value the raw scan would have
     produced. A card with no proven marker is never recovered.
  3. The verification-buffer predicate's truth table is byte-identical for any caller that feeds it the
     same evidence the removed log scan saw: the projected kind replaces the scan, `null` means "no
     verification failure", and an unprovable kind is never treated as a healable failure.

The seam under test is the manager's private `readMarkerSignals` (spied here): production feeds it from
`store.asyncLayer`, which a fake store does not carry, so an unsunned fake store answers the EMPTY map
and every gate below its raw fallback. Spying lets each case declare the projected signals directly.

REVERT PROOF: restore any gate's raw-only path (drop the `status === "known"` branch) and the
projection-driven cases here fail — the raw scan sees log-free rows and answers "no marker".
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Settings, Task, TaskStore, WorkflowIr } from "@fusion/core";
import {
  DONE_MARKER_ACTION,
  SURFACING_PAUSED_TODO_MARKER,
  VERIFICATION_BUFFER_OVERFLOW_MARKER,
  VERIFICATION_BUILD_EXIT0_MARKER,
  VERIFICATION_TEST_EXIT0_MARKER,
  type TaskLogMarkerSignals,
  type VerificationBufferFailureKind,
} from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import { ProjectEngine } from "../project-engine.js";
import { executingTaskLock } from "../agents/active-session-registry.js";

const WF = "custom:wf";
const CUSTOMIZED_MS = 60 * 60_000;
const NOW = Date.parse("2026-01-01T02:00:00.000Z");
/** 2h before NOW: stale at the 1h customized threshold. */
const MOVED_AT = "2026-01-01T00:00:00.000Z";

function makeTask(column: string, over: Partial<Task> = {}): Task {
  return {
    id: "FN-1",
    title: "t",
    description: "",
    column,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: MOVED_AT,
    columnMovedAt: MOVED_AT,
    updatedAt: MOVED_AT,
    ...over,
  } as unknown as Task;
}

function ir(hold: string, review: string): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: hold, name: hold, traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "building", name: "building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: review, name: review, traits: [{ trait: "merge" }] },
      { id: "shipped", name: "shipped", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

/**
 * Production-faithful fake: `listTasks` HONORS the `column` option (the 17 permissive fakes in the
 * other suites are why the query-filter-blindness file exists), and every seam the wedge/limbo/surfacing
 * sweeps touch is present so a missing method cannot abort a sweep into a vacuous green.
 */
function harness(tasks: Task[], settings: Record<string, unknown>, workflowIr: WorkflowIr, options: Record<string, unknown> = {}) {
  const tasksById = new Map(tasks.map((entry) => [entry.id, entry]));
  const listTasks = vi.fn(async (options?: { column?: string }) => {
    let all = [...tasksById.values()];
    if (options?.column !== undefined) all = all.filter((entry) => entry.column === options.column);
    return all;
  });
  const logEntry = vi.fn(async (id: string, action: string) => {
    const t = tasks.find((x) => x.id === id);
    if (t) (t.log as unknown[]).push({ action, timestamp: new Date(NOW).toISOString() });
  });
  const store = Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => settings as Settings),
    listTasks,
    getTask: vi.fn(async (id: string) => tasksById.get(id) ?? null),
    updateTask: vi.fn(async (id: string, patch: Partial<Task>) => {
      const next = { ...tasksById.get(id)!, ...patch } as Task;
      tasksById.set(id, next);
      return next;
    }),
    logEntry,
    recordRunAuditEvent: vi.fn(async () => undefined),
    peekMergeQueue: vi.fn(async () => []),
    enqueueMergeQueue: vi.fn(async () => undefined),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: WF, stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: WF, stepIds: [] })),
    getWorkflowDefinition: vi.fn(async (id: string) => (id === WF ? { ir: workflowIr } : undefined)),
    listWorkflowDefinitions: vi.fn(async () => [{ ir: workflowIr }]),
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore;
  const manager = new SelfHealingManager(store, { rootDir: "/tmp/test-project", ...options });
  return { manager, store, logEntry, updateTask: store.updateTask as unknown as ReturnType<typeof vi.fn> };
}

/** A `known` marker-signals record with the given overrides; envelope stays null (marker consumers never read it). */
function knownSignals(over: Partial<NonNullable<TaskLogMarkerSignals["signals"]>> = {}): TaskLogMarkerSignals {
  return {
    status: "known",
    envelope: null,
    signals: {
      surfacingPausedTodoCode: null,
      surfacingPausedTodoAt: null,
      surfacingPausedReviewCode: null,
      surfacingPausedReviewAt: null,
      surfacingInReviewStalledCode: null,
      surfacingInReviewStalledAt: null,
      surfacingCodeTruncated: false,
      doneMarkerAt: null,
      verificationBufferFailure: null,
      ...over,
    },
  };
}

/** Replace the manager's batched signal read with a prepared map (the asyncLayer seam a fake lacks). */
function withSignals(manager: SelfHealingManager, map: Map<string, TaskLogMarkerSignals>) {
  vi.spyOn(
    manager as unknown as { readMarkerSignals: (ids: readonly string[]) => Promise<Map<string, TaskLogMarkerSignals>> },
    "readMarkerSignals",
  ).mockResolvedValue(map);
}

describe("alreadySurfaced answers from the projected surfacing signal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => vi.useRealTimers());

  it("suppresses a card whose projected signal matches the code inside the window", async () => {
    /* The at-most-once safeguard, answered WITHOUT the log: the envelope slot carries the newest
       parseable-stamp code for this prefix, and the window arithmetic is the raw scan's own. */
    const task = makeTask("todo", { paused: true, pausedReason: "manual-hold" });
    const h = harness([task], { stalePausedTodoThresholdMs: CUSTOMIZED_MS }, ir("todo", "in-review"));
    withSignals(h.manager, new Map([["FN-1", knownSignals({
      surfacingPausedTodoCode: "stale-paused-todo",
      surfacingPausedTodoAt: new Date(NOW - 60_000).toISOString(),
    })]]));

    expect(await h.manager.surfaceStalePausedTodos()).toBe(0);
    expect(h.logEntry).not.toHaveBeenCalled();
  });

  it("re-surfaces when the projected code CHANGES (the signal moved, the card is reported again)", async () => {
    /* Keyed on prefix AND code: a card whose signal changed must not be suppressed by the previous
       code — identical contract to the raw scan's, proved without the log. */
    const task = makeTask("todo", { paused: true, pausedReason: "manual-hold" });
    const h = harness([task], { stalePausedTodoThresholdMs: CUSTOMIZED_MS }, ir("todo", "in-review"));
    withSignals(h.manager, new Map([["FN-1", knownSignals({
      surfacingPausedTodoCode: "some-other-code",
      surfacingPausedTodoAt: new Date(NOW - 60_000).toISOString(),
    })]]));

    expect(await h.manager.surfaceStalePausedTodos()).toBe(1);
    expect(h.logEntry).toHaveBeenCalledWith("FN-1", expect.stringContaining(SURFACING_PAUSED_TODO_MARKER));
  });

  it("does not suppress a signal stamped OUTSIDE the window (a new cycle may report)", async () => {
    const task = makeTask("todo", { paused: true, pausedReason: "manual-hold" });
    const h = harness([task], { stalePausedTodoThresholdMs: CUSTOMIZED_MS }, ir("todo", "in-review"));
    withSignals(h.manager, new Map([["FN-1", knownSignals({
      surfacingPausedTodoCode: "stale-paused-todo",
      // 2h ago is older than the 1h window floor (cycleStartMs - thresholdMs = NOW - 1h).
      surfacingPausedTodoAt: new Date(NOW - 2 * CUSTOMIZED_MS).toISOString(),
    })]]));

    expect(await h.manager.surfaceStalePausedTodos()).toBe(1);
  });

  it("falls back to the raw scan when the projected signal is ABSENT (empty map = pre-flip or no envelope)", async () => {
    /* The honest direction: an absent signal never answers "no marker" — the raw scan decides, and a
       log-free row's raw scan finds nothing, so the card surfaces. */
    const task = makeTask("todo", { paused: true, pausedReason: "manual-hold" });
    const h = harness([task], { stalePausedTodoThresholdMs: CUSTOMIZED_MS }, ir("todo", "in-review"));
    withSignals(h.manager, new Map());

    expect(await h.manager.surfaceStalePausedTodos()).toBe(1);
  });

  it("falls back to the raw scan when the envelope is UNKNOWN, and the raw scan's own hit still suppresses", async () => {
    /* Two halves: unknown never answers from the envelope; the raw scan still works (the pre-flip
       board's rows carry the log, so a raw hit suppresses exactly as before). */
    const task = makeTask("todo", {
      paused: true,
      pausedReason: "manual-hold",
      log: [
        { action: `${SURFACING_PAUSED_TODO_MARKER} [stale-paused-todo]: previously reported`, timestamp: new Date(NOW - 60_000).toISOString() },
      ],
    });
    const h = harness([task], { stalePausedTodoThresholdMs: CUSTOMIZED_MS }, ir("todo", "in-review"));
    withSignals(h.manager, new Map([["FN-1", { status: "unknown", envelope: null, signals: null }]]));

    expect(await h.manager.surfaceStalePausedTodos()).toBe(0);
    expect(h.logEntry).not.toHaveBeenCalled();
  });
});

describe("wedge and limbo done-marker gates answer from the projected done signal", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(NOW));
  });
  afterEach(() => {
    vi.useRealTimers();
    executingTaskLock._clearForTest();
  });

  const wedgeCard = (over: Partial<Task> = {}): Task => makeTask("in-review", {
    status: "failed",
    error: "session cannot continue from message role assistant",
    steps: [{ status: "done" } as Task["steps"][number]],
    log: [],
    ...over,
  });

  it("wedge: recovers a failed completed card when the projected done signal proves the marker", async () => {
    const task = wedgeCard();
    const h = harness([task], {}, ir("todo", "in-review"));
    withSignals(h.manager, new Map([["FN-1", knownSignals({ doneMarkerAt: new Date(NOW - 2 * 60 * 60_000).toISOString() })]]));

    expect(await h.manager.recoverPostDoneNonContinuableWedge()).toBe(1);
    expect(h.updateTask).toHaveBeenCalledWith("FN-1", expect.objectContaining({ status: null, error: null }));
    expect(h.store.logEntry).toHaveBeenCalledWith("FN-1", expect.stringContaining("Auto-recovered completed-task non-continuable wedge"), expect.anything());
  });

  it("wedge: skips a card with NO proven done marker (absent signal, log-free row)", async () => {
    /* The gate is marker-driven: no signal and no log entry means the card was never marked done, so
       the wedge recovery must not clear its failed status. */
    const task = wedgeCard();
    const h = harness([task], {}, ir("todo", "in-review"));
    withSignals(h.manager, new Map());

    expect(await h.manager.recoverPostDoneNonContinuableWedge()).toBe(0);
    expect(h.updateTask).not.toHaveBeenCalled();
  });

  it("wedge: rejects on a hard merge blocker even when the projected done signal proves the marker", async () => {
    /* A failed pre-merge workflow-step row blocks the hard door; the done signal must not override it. */
    const task = wedgeCard({ workflowStepResults: [{ workflowStepId: "code-review", status: "failed" } as Task["workflowStepResults"][number]] });
    const h = harness([task], {}, ir("todo", "in-review"));
    withSignals(h.manager, new Map([["FN-1", knownSignals({ doneMarkerAt: new Date(NOW - 2 * 60 * 60_000).toISOString() })]]));

    expect(await h.manager.recoverPostDoneNonContinuableWedge()).toBe(0);
    expect(h.updateTask).not.toHaveBeenCalled();
  });

  const limboCard = (over: Partial<Task> = {}): Task => makeTask("in-review", {
    status: undefined,
    log: [],
    ...over,
  });

  it("limbo: requeues a stranded card when the projected done signal is older than the grace window", async () => {
    const task = limboCard();
    const requeueForAutoMerge = vi.fn(async () => true);
    const h = harness([task], {}, ir("todo", "in-review"), { requeueForAutoMerge });
    withSignals(h.manager, new Map([["FN-1", knownSignals({ doneMarkerAt: new Date(NOW - 2 * 60 * 60_000).toISOString() })]]));

    await h.manager.recoverCompletionHandoffLimbo();
    expect(requeueForAutoMerge).toHaveBeenCalledWith("FN-1");
    expect(h.store.enqueueMergeQueue).toHaveBeenCalledWith("FN-1");
  });

  it("limbo: does NOT requeue a marker inside the grace window (the timestamp gate survives the projection)", async () => {
    /* The limbo gate is the one that READS the timestamp: a fresh marker is not yet stranded, and the
       grace arithmetic must be measured from the same value the raw scan would have produced. */
    const task = limboCard();
    const requeueForAutoMerge = vi.fn(async () => true);
    const h = harness([task], {}, ir("todo", "in-review"), { requeueForAutoMerge });
    withSignals(h.manager, new Map([["FN-1", knownSignals({ doneMarkerAt: new Date(NOW - 60_000).toISOString() })]]));

    await h.manager.recoverCompletionHandoffLimbo();
    expect(requeueForAutoMerge).not.toHaveBeenCalled();
  });

  it("limbo: does NOT requeue a card with no proven done marker", async () => {
    const task = limboCard();
    const requeueForAutoMerge = vi.fn(async () => true);
    const h = harness([task], {}, ir("todo", "in-review"), { requeueForAutoMerge });
    withSignals(h.manager, new Map());

    await h.manager.recoverCompletionHandoffLimbo();
    expect(requeueForAutoMerge).not.toHaveBeenCalled();
  });

  it("limbo: a raw-scan done marker still fires when the projected signal is unknown (pre-flip parity)", async () => {
    /* Pre-flip parity: an unknown envelope never answers; the raw scan reads the row's own log and the
       recovery fires exactly as it did before the projection existed. */
    const task = limboCard({
      log: [{ action: DONE_MARKER_ACTION, timestamp: new Date(NOW - 2 * 60 * 60_000).toISOString() }],
    });
    const requeueForAutoMerge = vi.fn(async () => true);
    const h = harness([task], {}, ir("todo", "in-review"), { requeueForAutoMerge });
    withSignals(h.manager, new Map([["FN-1", { status: "unknown", envelope: null, signals: null }]]));

    await h.manager.recoverCompletionHandoffLimbo();
    expect(requeueForAutoMerge).toHaveBeenCalledWith("FN-1");
  });
});

describe("verification-buffer predicate: projected kind replaces the log scan", () => {
  const healable = (column: string, over: Partial<Task> = {}): Task => ({
    id: "FN-1",
    column,
    mergeRetries: 5,
    enabledWorkflowSteps: [],
    updatedAt: new Date(NOW - 60 * 60_000).toISOString(),
    error: "Deterministic test verification failed",
    log: [],
    dependencies: [],
    steps: [],
    ...over,
  } as unknown as Task);

  const autoHeal = (task: Task, max: number, isReviewColumn: boolean | undefined, verificationFailure: VerificationBufferFailureKind | null | undefined): boolean =>
    (ProjectEngine.prototype as unknown as {
      hasAutoHealableVerificationBufferFailure: (this: unknown, t: unknown, m: number, r?: boolean, v?: VerificationBufferFailureKind | null) => boolean;
    }).hasAutoHealableVerificationBufferFailure.call({}, task, max, isReviewColumn, verificationFailure);

  const kindOfLog = (log: ReadonlyArray<{ action?: string }> | undefined | null): VerificationBufferFailureKind | null =>
    (ProjectEngine.prototype as unknown as {
      verificationFailureKindOfLog: (this: unknown, log: ReadonlyArray<{ action?: string }> | undefined | null) => VerificationBufferFailureKind | null;
    }).verificationFailureKindOfLog.call({}, log);

  it("truth table: any projected kind + matching error + retry budget + review lane heals", () => {
    for (const kind of ["test", "build", "buffer"] as const) {
      expect(autoHeal(healable("in-review"), 3, true, kind)).toBe(true);
    }
  });

  it("truth table: null kind is the removed scan's 'no failure' answer", () => {
    expect(autoHeal(healable("in-review"), 3, true, null)).toBe(false);
  });

  it("truth table: an UNPROVEN kind (undefined) never heals — the conservative direction", () => {
    /* `undefined` is what an `unknown`/`absent` envelope answers: not a healable failure. */
    expect(autoHeal(healable("in-review"), 3, true, undefined)).toBe(false);
  });

  it("truth table: a non-matching error does not heal even with a projected kind", () => {
    expect(autoHeal({ ...healable("in-review"), error: "merge conflict" }, 3, true, "buffer")).toBe(false);
  });

  it("truth table: a near-miss error substring does not heal (the literals are exact)", () => {
    /* "Test verification failed" is a literal; "Tests verification failed" is a near-miss the old scan
       also refused — the substring arms are untouched by the projection. */
    expect(autoHeal({ ...healable("in-review"), error: "Tests verification failed" }, 3, true, "test")).toBe(false);
  });

  it("truth table: a card below the retry budget does not heal even with a projected kind", () => {
    expect(autoHeal({ ...healable("in-review"), mergeRetries: 1 }, 3, true, "test")).toBe(false);
  });

  it("truth table: a card outside the resolved review lane does not heal", () => {
    expect(autoHeal(healable("building"), 3, false, "test")).toBe(false);
  });

  it("the retained single-row helper answers the SAME truth table the removed log scan answered", () => {
    /* The drain path keeps its log scan (its rows are hydrated); this proves the helper's verdicts are
       the projection's verdicts for the same content: any of the three literals, test-first priority. */
    expect(kindOfLog([{ action: `[verification] ${VERIFICATION_TEST_EXIT0_MARKER}` }])).toBe("test");
    expect(kindOfLog([{ action: `[verification] ${VERIFICATION_BUILD_EXIT0_MARKER}` }])).toBe("build");
    expect(kindOfLog([{ action: `[verification] ${VERIFICATION_BUFFER_OVERFLOW_MARKER}` }])).toBe("buffer");
    expect(kindOfLog([{ action: `[verification] ${VERIFICATION_TEST_EXIT0_MARKER}` }, { action: `[verification] ${VERIFICATION_BUFFER_OVERFLOW_MARKER}` }])).toBe("test");
    expect(kindOfLog([{ action: "unrelated entry" }])).toBeNull();
    expect(kindOfLog([])).toBeNull();
    expect(kindOfLog(undefined)).toBeNull();
    expect(kindOfLog([{ action: 42 as unknown as string }, { action: `[verification] ${VERIFICATION_BUFFER_OVERFLOW_MARKER}` }])).toBe("buffer");
  });

  it("the helper's verdict feeds the predicate identically (end-to-end for the drain path)", () => {
    /* The drain computes the kind from the hydrated log and passes it to the predicate; the pair must
       agree with the projection for the same content. */
    const log = [{ action: `[verification] ${VERIFICATION_BUFFER_OVERFLOW_MARKER}` }];
    expect(autoHeal(healable("in-review"), 3, true, kindOfLog(log))).toBe(true);
    expect(autoHeal(healable("in-review"), 3, true, kindOfLog([{ action: "unrelated" }]))).toBe(false);
  });
});