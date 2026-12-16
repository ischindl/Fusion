/*
FNXC:ThinkingLiveness 2026-12-14-05:10 (RUFU-1242):
Acceptance suite for the symptom "thinking-only stream earns an inactivity kill".

Production shape (measured 2026-11-27 on RUFU-1222/RUFU-622/RUFU-516, dsai1/deepseek-v4 planner lane):
a reasoning-first model streams only hidden `reasoning_content` deltas for longer than the watchdog,
the provider is healthy, and the session dies with
`Task terminated due to stuck agent session (reason=inactivity, no progress ~11 min, no activity ~10 min)`.

Shrunk constants, exactly as the RUFU-936 acceptance suite does: production `taskStuckTimeoutMs` is
600_000 (settings-schema.ts) and the quiet interval is 60_000; both are scaled here (60_000 watchdog,
1_000 beat) so one fake-timer run covers minutes of production time. The in-flight ceiling is scaled
with them (1_800_000 = the provider's 1800 s `timeoutSeconds`).

The suite carries both halves of the contract: the thinking-only stream stays alive (test 1), and
nothing was appeased - an idle session still kills (test 3) and real thrash evidence still classifies
as loop / no-progress-churn with reasoning volume excluded from the counters (test 2).
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import { StuckTaskDetector } from "../healing/stuck-task-detector.js";

const TASK_ID = "RUFU-1242";
/** Step-session mode tracks the live session under a step-scoped key (step-session-executor.ts). */
const STEP_KEY = `${TASK_ID}-step-3`;
/** Production default is 600_000; shrunk 10x together with the beat cadence. */
const WATCHDOG_MS = 60_000;
/** Production quiet interval is 60_000; shrunk 60x together with the watchdog. */
const BEAT_MS = 1_000;
/** The provider's own timeoutSeconds: 1800, shrunk with the same factor as the watchdog. */
const IN_FLIGHT_CEILING_MS = 180_000;

function makeStore(): TaskStore {
  return {
    getSettings: vi.fn(async () => ({
      taskStuckTimeoutMs: WATCHDOG_MS,
      globalPause: false,
      enginePaused: false,
    })),
    logEntry: vi.fn(async () => {}),
    getTask: vi.fn(async () => ({ id: TASK_ID, paused: false, userPaused: undefined, deletedAt: undefined })),
    updateTask: vi.fn(async () => {}),
  } as unknown as TaskStore;
}

/**
 * Drives one second of a thinking-only stream: time advances, and the only signal a session with a
 * reasoning-first model produces is a liveness touch. No text delta, no tool start, no progress.
 */
function thinkingBeat(detector: StuckTaskDetector): void {
  vi.advanceTimersByTime(BEAT_MS);
  detector.recordLiveness(STEP_KEY);
}

describe("thinking-only stream liveness (RUFU-1242)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("test 1 (the reported shape): a thinking-only stream past the watchdog is not killed", async () => {
    const onStuck = vi.fn();
    const detector = new StuckTaskDetector(makeStore(), { onStuck });
    const session = { dispose: vi.fn() };
    detector.trackTask(STEP_KEY, session, TASK_ID);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // 120 s of continuous thinking-only beats - twice the shrunk watchdog.
      for (let i = 0; i < 120; i++) {
        thinkingBeat(detector);
        // Past the shrunk watchdog the stream must still classify clean, beat after beat.
        if (i === 70) {
          expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();
        }
      }
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();
      await detector.checkNow();
      expect(onStuck).not.toHaveBeenCalled();
      expect(session.dispose).not.toHaveBeenCalled();
    } finally {
      detector.stop();
    }
  });

  it("test 2a (the invariant): thinking plus repetitive tools and no progress still classifies loop", () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // The no-progress window opens first (trackTask stamps lastProgressAt at t0), then the
      // beats refresh lastActivity - so classification lands on the loop leg, not inactivity.
      vi.advanceTimersByTime(WATCHDOG_MS + 1_000);
      // A reasoning stretch first: it must not contribute a single unit of loop volume.
      for (let i = 0; i < 10; i++) thinkingBeat(detector);
      expect(detector.getActivitySinceProgress(STEP_KEY)).toBe(0);
      // Then the real thrash: 80 identical tool beats, no step progress.
      for (let i = 0; i < 80; i++) {
        detector.recordActivity(STEP_KEY, { toolName: "bash", toolDetail: "pnpm test packages/foo --run" });
      }
      expect(detector.getActivitySinceProgress(STEP_KEY)).toBe(80);
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBe("loop");
    } finally {
      detector.stop();
    }
  });

  it("test 2b (the invariant): thinking plus ignored step-update rebuffs still classifies no-progress-churn", () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.advanceTimersByTime(WATCHDOG_MS + 1_000);
      detector.markLoopObserved(STEP_KEY);
      for (let i = 0; i < 5; i++) thinkingBeat(detector);
      for (let i = 0; i < 25; i++) {
        detector.recordIgnoredStepUpdate(STEP_KEY);
      }
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBe("no-progress-churn");
    } finally {
      detector.stop();
    }
  });

  it("test 2c (why the narrowness matters): 500 thinking touches never move the loop-volume counter", () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      for (let i = 0; i < 500; i++) {
        vi.advanceTimersByTime(1);
        detector.recordLiveness(STEP_KEY);
      }
      // A thinking stream cannot by itself reach LOOP_ACTIVITY_THRESHOLD (60), so it can never
      // flip a real no-progress session into the loop verdict shape.
      expect(detector.getActivitySinceProgress(STEP_KEY)).toBe(0);
    } finally {
      detector.stop();
    }
  });

  it("test 3 (control - nothing was appeased): an idle tracked session still kills", async () => {
    const onStuck = vi.fn();
    const detector = new StuckTaskDetector(makeStore(), { onStuck });
    const session = { dispose: vi.fn() };
    detector.trackTask(STEP_KEY, session, TASK_ID);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.advanceTimersByTime(WATCHDOG_MS + 1_000);
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBe("inactivity");
      await detector.checkNow();
      expect(onStuck).toHaveBeenCalled();
      expect(session.dispose).toHaveBeenCalled();
    } finally {
      detector.stop();
    }
  });

  it("test 4a (neighbor): a live verification bracket still suppresses, and thinking liveness does not replace it", () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      detector.beginVerification(STEP_KEY, WATCHDOG_MS);
      for (let i = 0; i < 30; i++) thinkingBeat(detector);
      // The verification bracket suppresses every verdict, exactly as RUFU-936 shipped it.
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();
      detector.endVerification(STEP_KEY);
      // With the bracket closed and the stream silent past the watchdog, the verdict returns.
      vi.advanceTimersByTime(WATCHDOG_MS + 1_000);
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBe("inactivity");
    } finally {
      detector.stop();
    }
  });

  it("test 4b (neighbor): a liveness touch closes an open awaiting-model bracket, so the plain timeout governs", () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      detector.recordActivity(STEP_KEY, { phase: "awaiting-model" });
      vi.advanceTimersByTime(WATCHDOG_MS + 1_000);
      // Bracket open + wide ceiling: the inactivity leg measures against the ceiling, nothing fires.
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS, IN_FLIGHT_CEILING_MS)).toBeNull();
      // The thinking delta closes the bracket - the RUFU-901 producing-beat behavior, minus volume.
      detector.recordLiveness(STEP_KEY);
      vi.advanceTimersByTime(WATCHDOG_MS + 1_000);
      // Bracket closed: the ceiling is no longer consulted and the plain timeout trips.
      expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS, IN_FLIGHT_CEILING_MS)).toBe("inactivity");
    } finally {
      detector.stop();
    }
  });
});