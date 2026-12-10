/*
FNXC:StuckKillLoopSymptom 2026-12-10-01:40 (RUFU-901):
The symptom tests for the two reported reproductions, asserted as the INVARIANT rather than only the
reported case (FN-5893):

1. GEDA-1092's 138-kill loop. Pre-RUFU-901 the executor lane never charged the shared
   `stuckKillCount`, so the only budget writers (triage's planning increments) never saw the
   executor's kills and nothing terminated the loop. This test drives the real detector through
   repeated kill cycles on the canonical card and asserts the loop TERMINATES at the configured
   limit with a non-zero counter and the park fields on a fresh row read — the E1 proof.
2. The resume gate. The park's power is that it stops the loop: the forced in-place resume in
   markStuckAborted re-reads the live row and refuses dispatch while the park stands, while an
   identical non-parked row is still dispatched (the control proves the gate discriminates rather
   than always refusing).

Plus the streak's edges: planning and execution kills share ONE budget, forward progress resets
it, and the operator's manual Retry clears both the counter and the park.
*/
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import {
  STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
  buildManualRetryResetPatch,
  buildManualRetryResetPatchIfCurrent,
  MANUAL_RETRY_RESET_COUNTER_KEYS,
} from "@fusion/core";
import { StuckTaskDetector } from "../healing/stuck-task-detector.js";
import { applyStuckKillExhaustionPark, chargeStuckKillBudget, STUCK_LOOP_EXHAUSTED_ERROR_PREFIX } from "../healing/stuck-kill-budget.js";
import {
  clearAllStuckRequeueCooldownsForTests,
  getActiveStuckRequeueCooldown,
  isStuckRequeueCoolingDown,
  recordStuckRequeueCooldown,
  setStuckRequeueClockForTests,
} from "../util/stuck-requeue-cooldown.js";
import { executingTaskLock } from "../agents/active-session-registry.js";
import { markStuckAborted } from "../executor/mark-stuck-aborted.js";

const TIMEOUT_MS = 600_000;

/** A mutable row plus the store surface the charge/park seams and the detector read. */
function chargeStore(row: Record<string, unknown>, settings: Record<string, unknown>) {
  return {
    subject: row,
    store: {
      getSettings: vi.fn().mockResolvedValue(settings),
      getTask: vi.fn(async (id: string) => (id === row.id ? { ...row } : undefined)),
      updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
        const { sourceMetadataPatch, ...rest } = patch as Record<string, unknown>;
        Object.assign(row, rest);
        if (sourceMetadataPatch) {
          row.sourceMetadata = { ...(row.sourceMetadata as object), ...(sourceMetadataPatch as object) };
        }
        return { ...row };
      }),
      updateTaskAtomic: vi.fn(async (id: string, updater: (current: Record<string, unknown>) => Record<string, unknown> | null) => {
        const patch = updater({ ...row });
        if (patch === null) return null;
        Object.assign(row, patch);
        return { ...row };
      }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      logEntryOnce: vi.fn().mockResolvedValue(undefined),
    } as unknown as TaskStore,
  };
}

function createMockSession(): { dispose: ReturnType<typeof vi.fn> } {
  return { dispose: vi.fn() };
}

const baseSettings = { taskStuckTimeoutMs: TIMEOUT_MS, maxStuckKills: 6 };

describe("RUFU-901 stuck-kill loop symptoms", () => {
  afterEach(() => {
    executingTaskLock._clearForTest();
    vi.useRealTimers();
  });

  it("terminates the kill loop at the configured limit with a non-zero counter and park fields (E1)", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const row: Record<string, unknown> = { id: "FN-901", stuckKillCount: undefined, sourceMetadata: {} };
    const { store } = chargeStore(row, baseSettings);
    const detector = new StuckTaskDetector(store);

    // Pre-fix this loop ran 138 times with `stuckKillCount` frozen at 0. The loop only ends when
    // the row carries the park — which is what the resume gate (proved below) honors by refusing
    // the next dispatch. Eight rounds is far past the limit of six: rounds past the park never run.
    let kills = 0;
    for (let round = 0; round < 8 && row.paused !== true; round++) {
      const session = createMockSession();
      detector.trackTask("FN-901-step-3", session, "FN-901");
      vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
      await detector.checkNow();
      expect(session.dispose, `round ${round}: the kill must terminate its session`).toHaveBeenCalled();
      kills++;
    }

    expect(kills).toBe(6);
    // E1: the executor lane charged. A fresh row read proves the counter is durable and non-zero.
    const fresh = await (store.getTask as ReturnType<typeof vi.fn>)("FN-901");
    expect(fresh?.stuckKillCount).toBe(6);
    expect(fresh?.stuckKillCount).not.toBe(0);
    // Exhaustion parks in place with the shared vocabulary.
    expect(fresh?.status).toBe("failed");
    expect(String(fresh?.error).startsWith(STUCK_LOOP_EXHAUSTED_ERROR_PREFIX)).toBe(true);
    expect(fresh?.paused).toBe(true);
    expect(fresh?.pausedReason).toBe(STUCK_LOOP_EXHAUSTED_PAUSE_REASON);
    // Lifecycle containment: the park wrote no column.
    expect(row.column).toBeUndefined();
    // One deduped park History line for the whole episode.
    expect((store.logEntryOnce as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
  });

  it("the resume gate refuses re-dispatch while the park stands and admits an identical non-parked row", async () => {
    vi.useFakeTimers();
    // Park a row through the real seam so the gate is tested against the production shape.
    const parkedRow: Record<string, unknown> = { id: "FN-901", stuckKillCount: 6, sourceMetadata: {} };
    const { store: parkStore } = chargeStore(parkedRow, baseSettings);
    const parkOutcome = await applyStuckKillExhaustionPark({ store: parkStore, taskId: "FN-901", count: 6, limit: 6 });
    expect(parkOutcome).toBe("parked");

    function harness(subject: Record<string, unknown>) {
      const reexecuteTaskInPlace = vi.fn(async () => undefined);
      const store = {
        getTask: vi.fn(async () => subject),
        getSettings: vi.fn(async () => ({})),
        updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => Object.assign(subject, patch)),
        logEntry: vi.fn(async () => undefined),
      };
      const deps = {
        store,
        activeStepExecutors: new Map(),
        stuckAborted: new Map<string, boolean>(),
        executing: new Set([subject.id as string]),
        loopRecoveryState: new Map(),
        terminateAllChildren: vi.fn(async () => undefined),
        prepareAbortInFlightTaskWork: vi.fn(() => ({ complete: vi.fn(async () => undefined) })),
        clearPausedAborted: vi.fn(),
        reexecuteTaskInPlace,
      };
      return { deps, reexecuteTaskInPlace };
    }

    // Parked row: the forced in-place resume re-reads the live row, sees the standing park, and
    // refuses dispatch — this is what stops GEDA-1092's loop from restarting a seventh session.
    {
      const subject = { ...parkedRow };
      const { deps, reexecuteTaskInPlace } = harness(subject);
      expect(executingTaskLock.claim(subject.id as string)).not.toBeNull();
      markStuckAborted(deps as never, subject.id as string);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reexecuteTaskInPlace).not.toHaveBeenCalled();
      executingTaskLock._clearForTest();
    }

    // Control: an identical row WITHOUT the park is still dispatched, proving the gate reads the
    // park rather than refusing everything.
    {
      const subject = { ...parkedRow, paused: undefined, pausedReason: undefined, status: "failed", error: "old session error" };
      const { deps, reexecuteTaskInPlace } = harness(subject);
      expect(executingTaskLock.claim(subject.id as string)).not.toBeNull();
      markStuckAborted(deps as never, subject.id as string);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reexecuteTaskInPlace).toHaveBeenCalledOnce();
      executingTaskLock._clearForTest();
    }
  });

  it("three planning kills and three execution kills share ONE streak and park at the sixth", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const row: Record<string, unknown> = { id: "FN-901", stuckKillCount: undefined, sourceMetadata: {} };
    const { store } = chargeStore(row, baseSettings);
    const detector = new StuckTaskDetector(store);

    // Planning lane: charges but never parks here (triage keeps its own escalation authority).
    for (let kill = 0; kill < 3; kill++) {
      const session = createMockSession();
      detector.trackTask("FN-901", session, "FN-901", "planning");
      vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
      await detector.checkNow();
      expect(session.dispose).toHaveBeenCalled();
    }
    expect(row.stuckKillCount).toBe(3);
    expect(row.paused).not.toBe(true);

    // Execution lane continues the SAME streak on the SAME card.
    for (let kill = 0; kill < 3; kill++) {
      const session = createMockSession();
      detector.trackTask("FN-901-step-3", session, "FN-901");
      vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
      await detector.checkNow();
      expect(session.dispose).toHaveBeenCalled();
    }
    expect(row.stuckKillCount).toBe(6);
    expect(row.paused).toBe(true);
    expect(row.pausedReason).toBe(STUCK_LOOP_EXHAUSTED_PAUSE_REASON);
  });

  it("a forward-progress reset of the counter restarts the budget", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const row: Record<string, unknown> = { id: "FN-901", stuckKillCount: undefined, sourceMetadata: {} };
    const { store } = chargeStore(row, baseSettings);
    const detector = new StuckTaskDetector(store);

    for (let kill = 0; kill < 5; kill++) {
      const session = createMockSession();
      detector.trackTask("FN-901", session, "FN-901");
      vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
      await detector.checkNow();
      expect(session.dispose).toHaveBeenCalled();
    }
    expect(row.stuckKillCount).toBe(5);

    /*
    FNXC:StuckKillLoopSymptom 2026-12-10-01:45 (RUFU-901):
    The store clears the streak on forward progress (merge-queue-ops' step-ledger transitions). This
    test emulates that write directly so the detector's read path is exercised against a reset
    counter; the store-side clear itself is covered by the core step-ledger tests.
    */
    row.stuckKillCount = 0;

    const session = createMockSession();
    detector.trackTask("FN-901", session, "FN-901");
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    await detector.checkNow();
    expect(session.dispose).toHaveBeenCalled();
    // The budget restarted: one charge from zero, no exhaustion, no park.
    expect(row.stuckKillCount).toBe(1);
    expect(row.paused).not.toBe(true);
  });

  it("the operator's manual Retry clears the streak and lifts the park", () => {
    const row = {
      id: "FN-901",
      stuckKillCount: 6,
      status: "failed",
      error: `${STUCK_LOOP_EXHAUSTED_ERROR_PREFIX} stuck detector killed FN-901 6/6 times`,
      paused: true,
      pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
      userPaused: false,
      branch: "fusion/fn-901",
      worktree: "/tmp/fn-901",
      sourceMetadata: {},
    } as unknown as Task;
    const expected = {
      branch: row.branch,
      worktree: row.worktree,
      status: row.status,
      error: row.error,
      paused: row.paused,
      pausedReason: row.pausedReason,
      userPaused: row.userPaused,
    };
    const patch = buildManualRetryResetPatchIfCurrent(row, expected, buildManualRetryResetPatch());
    expect(patch).not.toBeNull();
    // The counter the park reads is reset, and the pause the park authored is lifted in the same
    // statement (the reason is on the engine-authored allow-list; an operator pause would not be).
    expect(MANUAL_RETRY_RESET_COUNTER_KEYS).toContain("stuckKillCount");
    expect(patch?.stuckKillCount).toBe(0);
    expect(patch?.paused).toBe(false);
    expect(patch?.pausedReason).toBeNull();

    // An operator's own pause is never lifted by this door.
    const operatorRow = { ...row, userPaused: true };
    const operatorPatch = buildManualRetryResetPatchIfCurrent(operatorRow as Task, { ...expected, userPaused: true }, buildManualRetryResetPatch());
    expect(operatorPatch?.paused).toBeUndefined();
  });
});

/*
FNXC:StuckKillBudget 2026-12-10-02:25 (RUFU-901):
Symptom-Verification bullet: an EXECUTOR-lane charge on a card that still holds a live planning-requeue
cooldown must leave admission governed by that cooldown's clock — the charge neither releases nor re-arms
it — and an operator retry that zeroes the counter releases the cooldown immediately. The cooldown is
in-process (RUFU-562 deliberately chose that over a durable `nextRecoveryAt` write), so the probe reads
the post-increment count off the caller's fresh row; zero is positive proof of a reset.
*/
describe("RUFU-901 executor charges leave a live planning-requeue cooldown to its own clock", () => {
  const T0 = 1_700_000_000_000;
  let fakeNow = T0;

  beforeEach(() => {
    fakeNow = T0;
    setStuckRequeueClockForTests(() => fakeNow);
  });

  afterEach(() => {
    clearAllStuckRequeueCooldownsForTests();
    setStuckRequeueClockForTests();
  });

  it("does not disturb an armed cooldown; only its clock or a zeroed counter ends it", async () => {
    const { subject, store } = chargeStore(
      { id: "FN-901", stuckKillCount: 3, sourceMetadata: {} },
      baseSettings,
    );

    // A planning kill armed the requeue cooldown (post-increment count 3 → the 240 s ladder rung).
    const armed = recordStuckRequeueCooldown("FN-901", 3);
    expect(getActiveStuckRequeueCooldown("FN-901")).not.toBeNull();

    // An executor-lane kill charges the shared budget on the canonical row.
    const charge = await chargeStuckKillBudget({
      store,
      taskId: "FN-901",
      lane: "execution",
      reason: "inactivity",
      killId: "FN-901:execution:kill-4",
    });
    expect(charge.outcome).toBe("charged");
    expect(charge.count).toBe(4);
    expect(subject.stuckKillCount).toBe(4);

    // The charge neither releases nor re-arms the cooldown: the same record still stands.
    expect(getActiveStuckRequeueCooldown("FN-901")).toBe(armed);
    expect(isStuckRequeueCoolingDown("FN-901", charge.count)).toBe(true);

    // The clock — not the charge — ends the window, exactly at the expiry instant.
    fakeNow = armed.untilAtMs;
    expect(isStuckRequeueCoolingDown("FN-901", charge.count)).toBe(false);

    // Re-arm, then an operator retry that zeroes the counter releases it immediately.
    recordStuckRequeueCooldown("FN-901", charge.count);
    expect(isStuckRequeueCoolingDown("FN-901", charge.count)).toBe(true);
    expect(buildManualRetryResetPatch().stuckKillCount).toBe(0);
    expect(isStuckRequeueCoolingDown("FN-901", 0)).toBe(false);
  });
});