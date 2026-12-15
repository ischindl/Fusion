/**
 * FNXC:PumpGuardOwnership 2026-12-15-10:44 (RUFU-1481 — Symptom Verification):
 * The merge-queue drain watchdog used to abort healthy, actively-working merge passes on a 25-minute
 * ABSOLUTE wall-clock deadline (measured: RUFU-847 aborted three times while actively merging;
 * RUFU-1392's second attempt killed 51 s after its code gate approved). The drain now opts into the
 * progress-aware deadline: the 25-minute bound is measured as PROGRESS STALENESS, fed by the merge
 * pass's own seams (onAgentTool / onProgress / the queue-item boundary).
 *
 * This file pins BOTH arms and the invariants around them:
 *  1. SILENT arm — a pass that never marks progress is aborted at the window with today's EXACT
 *     disposition vocabulary (`abortActiveMerge(id, "merge-drain-pass-deadline")`), the guard stays
 *     held until the body settles, and the next drain can then claim (mirrors the RUFU-593 contract).
 *  2. ACTIVE arm — a pass marking progress inside the window is NOT aborted at the nominal deadline;
 *     exactly one deferral line is logged; after marks stop, the abort fires deadlineMs after the
 *     LAST mark (tick-aligned), never after claim.
 *  3. SINGLE-FLIGHT — while a progressing pass holds the guard past the nominal deadline, a second
 *     drain call drops as held (no second body, no extra abort); separately, 30 minutes of silence
 *     still reaches the 30-min fuse (force-open sentence) — no double drain at any point.
 *  4. WIRING — the real drain body exposes `onProgress`/`onAgentTool` on the captured `runAiMerge`
 *     options, and invoking them advances the drain guard's progressAt (the forwarding contract that
 *     substitutes for the merger-ai.log-level proof; no source-text assertions).
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const testState = vi.hoisted(() => ({
  currentStore: null as unknown,
  runAiMerge: vi.fn(),
}));

vi.mock("../merger.js", () => ({
  sweepStaleAutostashes: vi.fn(async () => undefined),
  VerificationError: class VerificationError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "VerificationError";
    }
  },
}));

/*
FNXC:MergeReliability (merge-error-recovery pattern): the dispatch's error handler does `instanceof`
checks against the REAL error classes exported from merger-ai.js on every merge error, so a bare
replacement mock would throw `instanceof undefined` on every recovery path. Re-export the real
module and fake only `runAiMerge`.
*/
vi.mock("../merge/merger-ai.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/merger-ai.js")>();
  return {
    ...actual,
    runAiMerge: testState.runAiMerge,
  };
});

vi.mock("../runtimes/in-process-runtime.js", () => ({
  InProcessRuntime: vi.fn().mockImplementation(function () {
    return {
      start: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      getTaskStore: () => testState.currentStore,
      getAgentStore: vi.fn(),
      getMessageStore: vi.fn(),
      getRoutineStore: vi.fn(),
      getRoutineRunner: vi.fn(),
      getHeartbeatMonitor: vi.fn(),
      getTriggerScheduler: vi.fn(),
      configurePrMonitoring: vi.fn(),
      setActiveMergeTaskIdProvider: vi.fn(),
      setActiveMergeStartedAtMsProvider: vi.fn(),
      setActiveMergeAborter: vi.fn(),
      setMergeEnqueuer: vi.fn(),
      setMergeActiveClearer: vi.fn(),
      setMergePendingProvider: vi.fn(),
      setMergeRequester: vi.fn(),
      resumeAfterUnpause: vi.fn(async () => undefined),
      getPluginRunner: vi.fn(() => undefined),
    };
  }),
}));

import { ProjectEngine } from "../project-engine.js";
import { createSingleFlightGuard } from "../util/single-flight-guard.js";
import { runGuardedPass } from "../util/pump-deadline.js";
import { runtimeLog } from "../logger.js";

const TASK_ID = "RUFU-847-SYNTH";

function passDeadlineMs(): number {
  return (ProjectEngine as unknown as { MERGE_DRAIN_PASS_DEADLINE_MS: number })
    .MERGE_DRAIN_PASS_DEADLINE_MS;
}

function watchdogMs(): number {
  return (ProjectEngine as unknown as { MERGE_DRAIN_WATCHDOG_MS: number })
    .MERGE_DRAIN_WATCHDOG_MS;
}

type SyntheticSelf = {
  activeMergeTaskId: string | null;
  mergeDrainGuard: ReturnType<typeof createSingleFlightGuard>;
  abortActiveMerge: ReturnType<typeof vi.fn>;
  runMergeDrainPass: ReturnType<typeof vi.fn>;
};

function syntheticSelf(): SyntheticSelf & { settle: () => void } {
  let releaseBody!: () => void;
  const bodyParked = new Promise<void>((resolve) => { releaseBody = resolve; });
  const self: SyntheticSelf = {
    activeMergeTaskId: TASK_ID,
    mergeDrainGuard: createSingleFlightGuard(),
    abortActiveMerge: vi.fn(),
    runMergeDrainPass: vi.fn(async () => { await bodyParked; }),
  };
  return { ...self, settle: releaseBody };
}

function drainOf(self: unknown): (this: unknown) => Promise<void> {
  return (ProjectEngine.prototype as unknown as {
    drainMergeQueue: (this: unknown) => Promise<void>;
  }).drainMergeQueue;
}

describe("merge drain progress-aware deadline (RUFU-1481)", () => {
  let warnSpy: MockInstance;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    testState.runAiMerge.mockReset();
    warnSpy = vi.spyOn(runtimeLog, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    testState.currentStore = null;
  });

  it("SILENT arm: a pass that never marks progress is aborted at the window with today's disposition vocabulary", async () => {
    const self = syntheticSelf();
    const running = drainOf(self).call(self);
    await Promise.resolve();
    expect(self.abortActiveMerge).not.toHaveBeenCalled();
    expect(self.mergeDrainGuard.state.active).toBe(true);

    await vi.advanceTimersByTimeAsync(passDeadlineMs() + 1);

    expect(self.abortActiveMerge).toHaveBeenCalledWith(TASK_ID, "merge-drain-pass-deadline");
    // The abort is the lever, not the release: the guard stays held until the body itself settles.
    expect(self.mergeDrainGuard.state.active).toBe(true);
    // A silent pass earns no deferral line.
    expect(warnSpy.mock.calls.some(([message]) => String(message).includes("pass deadline deferred"))).toBe(false);

    // Resume the parked body: the guard releases through its own exit, and the next drain can claim.
    self.settle();
    await running;
    expect(self.mergeDrainGuard.state.active).toBe(false);
    expect(self.mergeDrainGuard.claim("next-drain")).toBeDefined();
    expect(self.abortActiveMerge).toHaveBeenCalledTimes(1);
  });

  it("ACTIVE arm: a progressing pass is deferred at the nominal deadline and aborted only after silence past the last mark", async () => {
    const self = syntheticSelf();
    const running = drainOf(self).call(self);
    await Promise.resolve();
    const handle = self.mergeDrainGuard.activeHandle();
    expect(handle).toBeDefined();

    // Mark progress every tick well past the nominal deadline (what the live seams do).
    for (let i = 0; i < 26; i += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      self.mergeDrainGuard.markProgress(handle!, "merge-activity");
    }

    // No abort at the nominal deadline; exactly one deferral line for the whole pass.
    expect(self.abortActiveMerge).not.toHaveBeenCalled();
    const deferrals = warnSpy.mock.calls.filter(([message]) => String(message).includes("pass deadline deferred"));
    expect(deferrals).toHaveLength(1);
    expect(String(deferrals[0][0])).toContain("merge-drain");

    // Marks stop. The abort must fire deadlineMs after the LAST mark (tick-aligned), not after claim.
    await vi.advanceTimersByTimeAsync(passDeadlineMs() + 1);
    expect(self.abortActiveMerge).toHaveBeenCalledTimes(1);
    expect(self.abortActiveMerge).toHaveBeenCalledWith(TASK_ID, "merge-drain-pass-deadline");

    self.settle();
    await running;
  });

  it("SINGLE-FLIGHT: a second drain drops as held while a progressing pass owns the guard, and 30 minutes of silence still reaches the fuse", async () => {
    const self = syntheticSelf();
    const running = drainOf(self).call(self);
    await Promise.resolve();
    const handle = self.mergeDrainGuard.activeHandle();

    // Progress past the nominal deadline, then go silent.
    for (let i = 0; i < 26; i += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      self.mergeDrainGuard.markProgress(handle!, "merge-activity");
    }
    expect(self.abortActiveMerge).not.toHaveBeenCalled();

    // A second drain call while the first pass holds the guard: it must drop as held —
    // no second body runs and no extra abort is issued for it.
    const second = drainOf(self).call(self);
    await second;
    expect(self.runMergeDrainPass).toHaveBeenCalledTimes(1);
    expect(self.abortActiveMerge).not.toHaveBeenCalled();

    // The held disposition of the shared guard machinery is the literal outcome shape too:
    // calling runGuardedPass on the SAME held guard drops as { ran: false, reason: "held" }.
    const outcome = await runGuardedPass<void>({
      guard: self.mergeDrainGuard,
      ownerLabel: "merge-drain-probe",
      deadlineMs: passDeadlineMs(),
      body: async () => undefined,
    });
    expect(outcome).toEqual({ ran: false, reason: "held" });

    // Advance to 30+ minutes of total silence: the deadline fires first (25-min staleness), then a
    // further drain call reaches the 30-min fuse and force-opens the guard.
    await vi.advanceTimersByTimeAsync(passDeadlineMs() + 1);
    expect(self.abortActiveMerge).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(watchdogMs() - passDeadlineMs() + 120_000);
    /*
    The third drain is NOT awaited before the timers advance: the fuse path supersedes the parked
    body and then bounded-waits it under a settle latch whose own timer only advances with the fake
    clock. Kick it off, advance past the latch, assert the fuse sentence, then settle the parked
    body so the successor's own body can complete and release.
    */
    const third = drainOf(self).call(self);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(warnSpy.mock.calls.some(([message]) => String(message).includes("forcing the guard open"))).toBe(true);

    self.settle();
    await third;
    await running;
  });

  it("WIRING: the real drain body exposes onProgress/onAgentTool on runAiMerge options and invoking them advances the guard's progressAt", async () => {
    const store = {
      getSettings: vi.fn(async () => ({
        autoMerge: true,
        autoResolveConflicts: true,
        globalPause: false,
        enginePaused: false,
        pollIntervalMs: 15_000,
        baseBranch: "main",
      })),
      listTasks: vi.fn(async () => []),
      getTask: vi.fn(async () => ({
        id: TASK_ID,
        column: "in-review",
        status: null,
        mergeRetries: 0,
        error: null,
        enabledWorkflowSteps: [],
        updatedAt: new Date().toISOString(),
        log: [],
      })),
      updateTask: vi.fn(async () => undefined),
      updateTaskAtomic: vi.fn(async (_id: string, mutate: (current: unknown) => Record<string, unknown> | undefined) => mutate({})),
      addTaskComment: vi.fn(async () => undefined),
      moveTask: vi.fn(async () => undefined),
      moveTaskIf: vi.fn(async () => ({ moved: false })),
      logEntry: vi.fn(async () => undefined),
      getActiveMergingTask: vi.fn(() => null),
      createTask: vi.fn(async (input: { description: string }) => ({ id: "FN-9999", description: input.description })),
      recordRunAuditEvent: vi.fn(async () => undefined),
      on: vi.fn(),
      off: vi.fn(),
      emit: vi.fn(),
      getRootDir: vi.fn(() => "/tmp/rufu-1481-wiring"),
      getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
      getProjectId: vi.fn(() => "test-project"),
      getMergeRequestRecordAsync: vi.fn(async () => null),
      transitionMergeRequestState: vi.fn(async () => undefined),
    };
    testState.currentStore = store;

    const engine = new ProjectEngine(
      {
        projectId: "proj_test",
        workingDirectory: "/tmp/rufu-1481-wiring",
        isolationMode: "in-process",
        maxConcurrent: 1,
        maxWorktrees: 1,
      },
      {} as never,
      { skipNotifier: true },
    );
    const privateEngine = engine as unknown as {
      mergeQueue: string[];
      mergeActive: Set<string>;
      mergeDrainGuard: { state: { progressAt: number } };
      drainMergeQueue: () => Promise<void>;
    };

    interface CapturedProbe {
      before: number;
      afterProgress: number;
      afterTool: number;
    }
    let probe: CapturedProbe | null = null;

    testState.runAiMerge.mockImplementation(async (_store: unknown, _cwd: string, _taskId: string, options: {
      onProgress?: () => void;
      onAgentTool?: (toolName: string) => void;
    }) => {
      const guard = privateEngine.mergeDrainGuard;
      const before = guard.state.progressAt;
      // Advance the fake clock so a mark is observably NEWER than the claim stamp.
      vi.advanceTimersByTime(1_000);
      options.onProgress?.();
      const afterProgress = guard.state.progressAt;
      options.onAgentTool?.("git");
      const afterTool = guard.state.progressAt;
      probe = { before, afterProgress, afterTool };
      throw new Error("wiring probe stop");
    });

    privateEngine.mergeActive.add(TASK_ID);
    privateEngine.mergeQueue.push(TASK_ID);
    await privateEngine.drainMergeQueue();

    expect(testState.runAiMerge).toHaveBeenCalled();
    expect(probe).not.toBeNull();
    // The claim stamp is the baseline; both seams must advance progressAt strictly past it.
    expect(probe!.afterProgress).toBeGreaterThan(probe!.before);
    expect(probe!.afterTool).toBeGreaterThanOrEqual(probe!.afterProgress);
  });
});