import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executingTaskLock } from "../agents/active-session-registry.js";
import { markStuckAborted } from "../executor/mark-stuck-aborted.js";
import { prepareAbortInFlightTaskWork } from "../executor/await-abort-in-flight.js";
import { isTaskLiveForOverseerRetry } from "../executor/is-task-live-for-overseer-retry.js";
import { hasLiveTaskSessionSurface } from "../executor/has-live-task-session-surface.js";
import { isTaskActive } from "../executor/task-liveness.js";
import {
  EXECUTOR_LIVENESS_UNKNOWN_REASON,
  EXECUTOR_SESSION_NOT_LIVE_REASON,
  PlannerOverseerMonitor,
  type OverseerTaskRef,
} from "../overseer/planner-overseer.js";

/*
FNXC:PlannerOversight 2026-12-19-18:43 (RUFU-1131):
Step 4 regression suite: the executor stage may not report `progressing` ("Task is actively
executing in-progress work") from lane membership plus row-clock freshness alone — the RUFU-625
measured shape had `signal=progressing` over a card with no live session at all. Every verdict
that claims activity must now rest on positive liveness evidence from the wired probe, and a
stuck kill must leave no phantom liveness reading behind.
*/

const THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2h, mirrors the declared setting default
const NOW = Date.UTC(2026, 11, 19, 18, 0, 0);

function isoMsAgo(ms: number): string {
  return new Date(NOW - ms).toISOString();
}

function taskFixture(overrides: Partial<OverseerTaskRef> = {}): OverseerTaskRef {
  return {
    id: "FN-OVERSEER-1131",
    column: "in-progress",
    status: null,
    paused: false,
    updatedAt: isoMsAgo(60 * 1000),
    ...overrides,
  } as OverseerTaskRef;
}

describe("executor-stage progressing requires provable liveness (RUFU-1131 Step 4)", () => {
  it("never reports progressing for a provably sessionless card, inside or past the grace floor", async () => {
    const monitor = new PlannerOverseerMonitor();

    // Inside the grace floor: not bounced into `stuck`, but never "actively executing" either.
    const withinFloor = await monitor.observeTask(
      taskFixture({ columnMovedAt: isoMsAgo(60 * 1000) }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS, isTaskLive: () => false },
    );
    expect(withinFloor?.signal).toBe("sessionless");
    expect(withinFloor?.signal).not.toBe("progressing");
    expect(withinFloor?.reason).toBe(EXECUTOR_SESSION_NOT_LIVE_REASON);

    // Past the floor: the honest verdict escalates to `stuck` with the dead-session reason.
    const pastFloor = await monitor.observeTask(
      taskFixture({ columnMovedAt: isoMsAgo(10 * 60 * 1000), updatedAt: isoMsAgo(10 * 60 * 1000) }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS, isTaskLive: () => false },
    );
    expect(pastFloor?.signal).toBe("stuck");
    expect(pastFloor?.reason).toBe(EXECUTOR_SESSION_NOT_LIVE_REASON);

    // Unparseable activity timestamp: the floor cannot be measured, so the card is sessionless
    // with an unmeasurable duration — still never `progressing`.
    const unmeasurable = await monitor.observeTask(
      taskFixture({ columnMovedAt: "not-a-date", updatedAt: "not-a-date" }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS, isTaskLive: () => false },
    );
    expect(unmeasurable?.signal).toBe("sessionless");
    expect(unmeasurable?.signal).not.toBe("progressing");
  });

  it("keeps progressing only on positive liveness evidence (probe answers true)", async () => {
    const monitor = new PlannerOverseerMonitor();
    const observation = await monitor.observeTask(
      taskFixture({ columnMovedAt: isoMsAgo(60 * 1000) }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS, isTaskLive: () => true },
    );
    expect(observation?.signal).toBe("progressing");
  });

  it("makes a probe that cannot answer visible instead of defaulting to progressing", async () => {
    const monitor = new PlannerOverseerMonitor();
    const fresh = await monitor.observeTask(
      taskFixture({ columnMovedAt: isoMsAgo(60 * 1000) }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS, isTaskLive: () => undefined },
    );
    expect(fresh?.signal).toBe("unknown");
    expect(fresh?.signal).not.toBe("progressing");
    expect(fresh?.reason).toBe(EXECUTOR_LIVENESS_UNKNOWN_REASON);

    // A cold card whose probe cannot answer still yields the FN-7743 proxy's own verdict —
    // never the dead-session one, and never a fabricated stall from the probe alone.
    const cold = await monitor.observeTask(
      taskFixture({ columnMovedAt: isoMsAgo(3 * 60 * 60 * 1000), updatedAt: isoMsAgo(3 * 60 * 60 * 1000) }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS, isTaskLive: () => undefined },
    );
    expect(cold?.signal).toBe("stuck");
    expect(cold?.reason).toMatch(/inactive for over \d+h/);
  });

  it("keeps the unwired-probe behavior bit-for-bit (documented compatibility)", async () => {
    const monitor = new PlannerOverseerMonitor();
    const fresh = await monitor.observeTask(
      taskFixture({ columnMovedAt: isoMsAgo(60 * 1000) }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS },
    );
    expect(fresh?.signal).toBe("progressing");
    expect(fresh?.reason).toBe("Task is actively executing in-progress work");

    const cold = await monitor.observeTask(
      taskFixture({ columnMovedAt: isoMsAgo(3 * 60 * 60 * 1000), updatedAt: isoMsAgo(3 * 60 * 60 * 1000) }),
      "autonomous",
      { now: () => NOW, executorStuckAfterMs: THRESHOLD_MS },
    );
    expect(cold?.signal).toBe("stuck");
    expect(cold?.reason).toMatch(/inactive for over \d+h/);
  });
});

describe("stuck kill leaves no phantom liveness reading (RUFU-1131 Step 4)", () => {
  /*
  FNXC:StuckSessionRecovery 2026-12-19-18:43 (RUFU-1131):
  isTaskLiveForOverseerRetry is `isTaskActive || hasLiveTaskSessionSurface || resumingUnpaused`.
  The kill path owns and must release exactly the surfaces a killed execution session holds:
  `executing`, `activeSessions`, `activeStepExecutors`, `activeWorkflowStepSessions`,
  `activeCliTaskSessions`, and `processWideGraphRouting`. `resumingUnpaused` and
  `recoveringCompleted` belong to the unpause-resume and recover-completed flows respectively —
  their owners release those claims in their own finally blocks, and the kill path must never
  release a claim it does not own (the single-flight guards exist to prevent exactly that race).
  The test wires the SAME map/set objects into both the kill deps and the probe deps, so the
  false reading after the kill measures what the kill actually released — not a parallel fake.
  */
  const TASK_ID = "FN-KILL-1131";

  function buildHarness() {
    const executing = new Set<string>([TASK_ID]);
    const recoveringCompleted = new Set<string>();
    const resumingUnpaused = new Set<string>();
    const processWideGraphRouting = new Set<string>([TASK_ID]);
    const activePlanningWorkflowSessions = new Set<string>();
    const activeSessions = new Map<string, unknown>([
      [TASK_ID, { session: { abort: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() } }],
    ]);
    const activeStepExecutors = new Map<string, unknown>([
      [TASK_ID, { terminateAllSessions: vi.fn().mockResolvedValue(undefined) }],
    ]);
    const activeWorkflowStepSessions = new Map<string, unknown>([
      [TASK_ID, { abort: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() }],
    ]);
    const activeCliTaskSessions = new Map<string, unknown>([
      [TASK_ID, { kill: vi.fn().mockResolvedValue(undefined) }],
    ]);
    const loopRecoveryState = new Map<string, unknown>();
    const stuckAborted = new Map<string, unknown>();

    const store = {
      getTask: vi.fn().mockResolvedValue({ id: TASK_ID, paused: true, userPaused: false, deletedAt: null }),
      getSettings: vi.fn().mockResolvedValue({ globalPause: false, enginePaused: false }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      updateTask: vi.fn().mockResolvedValue(undefined),
    };

    const abortDeps = {
      userCanceledTaskIds: new Set<string>(),
      markPausedAborted: vi.fn(),
      untrackStuckTask: vi.fn(),
      clearWorkflowRerunWatchdog: vi.fn(),
      clearCompletedTaskWatchdog: vi.fn(),
      processWideGraphRouting,
      activeSessions,
      deleteActiveSession: (id: string) => void activeSessions.delete(id),
      activeStepExecutors,
      deleteActiveStepExecutor: (id: string) => void activeStepExecutors.delete(id),
      activeWorkflowStepSessions,
      deleteActiveWorkflowStepSession: (id: string) => void activeWorkflowStepSessions.delete(id),
      activeConfiguredCommandControllers: new Map<string, Set<AbortController>>(),
      activeWorkflowGraphAbortControllers: new Map<string, AbortController>(),
      activeSubagentSessions: { has: () => false },
      disposeSubagentsForTask: vi.fn(),
      activeCliTaskSessions,
      loopRecoveryState,
      stuckAborted,
      safeLogEntry: vi.fn(),
    };

    const killDeps = {
      store: store as never,
      activeStepExecutors,
      stuckAborted,
      executing,
      loopRecoveryState,
      terminateAllChildren: vi.fn().mockResolvedValue(undefined),
      prepareAbortInFlightTaskWork: (
        taskId: string,
        reason: string,
        options: { deferTaskKeyedClaims: true },
      ) => prepareAbortInFlightTaskWork(abortDeps as never, taskId, reason, options),
      clearPausedAborted: vi.fn(),
      reexecuteTaskInPlace: vi.fn().mockResolvedValue(undefined),
    };

    // The exact predicate the overseer poll seam wires (isTaskLiveForOverseerRetry).
    const probe = (taskId: string): boolean =>
      isTaskLiveForOverseerRetry(
        {
          isTaskActive: (id) =>
            isTaskActive(
              {
                executing,
                recoveringCompleted,
                resumingUnpaused,
                activeSessions,
                activePlanningWorkflowSessions,
                activeWorkflowStepSessions,
                processWideGraphRouting,
              },
              id,
            ),
          hasLiveTaskSessionSurface: (id) =>
            hasLiveTaskSessionSurface({ activeSessions, activeStepExecutors, activeWorkflowStepSessions, activeCliTaskSessions }, id),
          resumingUnpaused,
        },
        taskId,
      );

    return { killDeps, probe, store };
  }

  beforeEach(() => {
    vi.useFakeTimers();
    executingTaskLock._clearForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    executingTaskLock._clearForTest();
  });

  it("answers false after the forced invalidation settles with no successor dispatched", async () => {
    const { killDeps, probe, store } = buildHarness();
    const lease = executingTaskLock.claim(TASK_ID);
    expect(lease).not.toBeNull();

    // Non-vacuous control: every surface the killed session held reads LIVE before the kill.
    expect(probe(TASK_ID)).toBe(true);

    markStuckAborted(killDeps as never, TASK_ID);
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.runAllTimersAsync();

    // The paused-arm invalidation declines the successor, so nothing may read live afterwards.
    expect(killDeps.reexecuteTaskInPlace).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(probe(TASK_ID)).toBe(false);

    // Every owned surface is provably released, not just the aggregate predicate.
    expect(killDeps.executing.has(TASK_ID)).toBe(false);
    expect(executingTaskLock.has(TASK_ID)).toBe(false);
  });
});
