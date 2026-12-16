import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StuckTaskDetector } from "../healing/stuck-task-detector.js";
import type { TaskStore } from "@fusion/core";
import { STUCK_LOOP_EXHAUSTED_PAUSE_REASON } from "@fusion/core";

// Mock store factory
function createMockStore(overrides: Partial<TaskStore> = {}): TaskStore {
  return {
    getSettings: vi.fn().mockResolvedValue({}),
    logEntry: vi.fn().mockResolvedValue(undefined),
    updateTask: vi.fn().mockResolvedValue(undefined),
    moveTask: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as TaskStore;
}

// Mock disposable session
function createMockSession(): { dispose: ReturnType<typeof vi.fn> } {
  return {
    dispose: vi.fn(),
  };
}


/**
 * FNXC:StuckDetector 2026-07-22-18:05:
 * Helpers for loop classification tests. Loop now requires thrash evidence
 * (repetitive tool fingerprints), not mere activity volume without step progress.
 */
function recordRepetitiveLoopActivity(
  d: StuckTaskDetector,
  taskId: string,
  count = 80,
): void {
  for (let i = 0; i < count; i++) {
    d.recordActivity(taskId, {
      toolName: "bash",
      toolDetail: "pnpm test packages/foo --run",
    });
  }
}

function recordDiverseIterativeActivity(
  d: StuckTaskDetector,
  taskId: string,
  count = 80,
): void {
  for (let i = 0; i < count; i++) {
    const kind = i % 5;
    if (kind === 0) {
      d.recordActivity(taskId, { toolName: "bash", toolDetail: `pnpm test e2e suite-${i}` });
    } else if (kind === 1) {
      d.recordActivity(taskId, { toolName: "edit", toolDetail: `src/file-${i}.ts` });
    } else if (kind === 2) {
      d.recordActivity(taskId, { toolName: "read", toolDetail: `packages/app/src/component-${i}.tsx` });
    } else if (kind === 3) {
      d.recordActivity(taskId, { toolName: "write", toolDetail: `vite.config.${i}.ts` });
    } else {
      d.recordActivity(taskId);
    }
  }
}


describe("StuckTaskDetector", () => {
  let store: TaskStore;
  let detector: StuckTaskDetector;

  beforeEach(() => {
    store = createMockStore();
    detector = new StuckTaskDetector(store);
  });

  afterEach(() => {
    detector.stop();
  });

  describe("constructor", () => {
    it("initializes with default options", () => {
      expect(detector).toBeDefined();
      expect(detector.trackedCount).toBe(0);
    });

    it("accepts custom poll interval", () => {
      const customDetector = new StuckTaskDetector(store, { pollIntervalMs: 5000 });
      expect(customDetector).toBeDefined();
    });

    it("accepts onStuck callback", () => {
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      expect(customDetector).toBeDefined();
    });
  });

  describe("start/stop", () => {
    it("starts and stops the polling loop", () => {
      detector.start();
      detector.stop();
      // Should not throw
    });

    it("is safe to stop when not started", () => {
      detector.stop();
      // Should not throw
    });

    it("is safe to start multiple times", () => {
      detector.start();
      detector.start(); // Second call should no-op
      detector.stop();
    });
  });

  describe("trackTask", () => {
    it("adds task to tracking", () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      expect(detector.trackedCount).toBe(1);
    });

    it("sets initial activity timestamp", () => {
      const session = createMockSession();
      const before = Date.now();
      detector.trackTask("FN-001", session);
      const after = Date.now();

      const lastActivity = detector.getLastActivity("FN-001");
      expect(lastActivity).toBeDefined();
      expect(lastActivity).toBeGreaterThanOrEqual(before);
      expect(lastActivity).toBeLessThanOrEqual(after);
    });

    it("sets initial progress timestamp", () => {
      const session = createMockSession();
      const before = Date.now();
      detector.trackTask("FN-001", session);
      const after = Date.now();

      const lastProgressAt = detector.getLastProgressAt("FN-001");
      expect(lastProgressAt).toBeDefined();
      expect(lastProgressAt).toBeGreaterThanOrEqual(before);
      expect(lastProgressAt).toBeLessThanOrEqual(after);
    });

    it("initializes activitySinceProgress to 0", () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      expect(detector.getActivitySinceProgress("FN-001")).toBe(0);
    });

    it("can track multiple tasks", () => {
      detector.trackTask("FN-001", createMockSession());
      detector.trackTask("FN-002", createMockSession());
      expect(detector.trackedCount).toBe(2);
    });
  });

  describe("untrackTask", () => {
    it("removes task from tracking", () => {
      detector.trackTask("FN-001", createMockSession());
      expect(detector.trackedCount).toBe(1);

      detector.untrackTask("FN-001");
      expect(detector.trackedCount).toBe(0);
    });

    it("is safe to untrack untracked task", () => {
      detector.untrackTask("FN-001");
      expect(detector.trackedCount).toBe(0);
    });

    // ── FN-1461: Step-session step-scoped key regression tests ─────────────────────
    // In step-session mode, tasks are tracked with compound keys like "FN-200-step-0".
    // When the executor calls untrackTask with the bare task ID "FN-200",
    // the entry should still be removed. This test verifies the FIX works correctly.

    it("FIX: untracking with bare task ID removes entries tracked with step-scoped key", () => {
      // Track with step-scoped key (as StepSessionExecutor does)
      detector.trackTask("FN-200-step-0", createMockSession(), "FN-200");
      expect(detector.trackedCount).toBe(1);

      // Executor calls untrackTask with bare task ID (as it does for both modes)
      detector.untrackTask("FN-200");

      // After fix: entry IS removed even though keys don't match exactly
      expect(detector.trackedCount).toBe(0);
    });

    it("FIX: multiple step entries are cleaned up with bare task ID", () => {
      // Track multiple steps for the same task
      detector.trackTask("FN-200-step-0", createMockSession(), "FN-200");
      detector.trackTask("FN-200-step-1", createMockSession(), "FN-200");
      expect(detector.trackedCount).toBe(2);

      // Untracking with bare ID removes ALL step entries for that task
      detector.untrackTask("FN-200");

      // After fix: all entries are removed
      expect(detector.trackedCount).toBe(0);
    });

    it("FIX: orphaned step entries do not remain after cleanup", () => {
      // Simulate what happens in step-session mode:
      // 1. Track step-0
      detector.trackTask("FN-200-step-0", createMockSession(), "FN-200");

      // 2. Step completes, untrack with bare ID
      detector.untrackTask("FN-200");

      // 3. After fix: entry is properly removed
      expect(detector.trackedCount).toBe(0);
    });
  });

  describe("recordActivity", () => {
    it("updates last activity timestamp", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      
      detector.trackTask("FN-001", session);
      const initialActivity = detector.getLastActivity("FN-001")!;

      // Advance time
      vi.advanceTimersByTime(10);
      detector.recordActivity("FN-001");

      const newActivity = detector.getLastActivity("FN-001")!;
      expect(newActivity).toBeGreaterThanOrEqual(initialActivity);

      vi.useRealTimers();
    });

    it("increments activitySinceProgress counter", () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      expect(detector.getActivitySinceProgress("FN-001")).toBe(0);

      detector.recordActivity("FN-001");
      expect(detector.getActivitySinceProgress("FN-001")).toBe(1);

      detector.recordActivity("FN-001");
      expect(detector.getActivitySinceProgress("FN-001")).toBe(2);
    });

    it("does nothing for untracked task", () => {
      // Should not throw
      detector.recordActivity("FN-001");
    });
  });

  describe("recordProgress", () => {
    it("updates lastProgressAt timestamp", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      const initialProgress = detector.getLastProgressAt("FN-001")!;

      vi.advanceTimersByTime(10);
      detector.recordProgress("FN-001");

      const newProgress = detector.getLastProgressAt("FN-001")!;
      expect(newProgress).toBeGreaterThanOrEqual(initialProgress);

      vi.useRealTimers();
    });

    it("resets activitySinceProgress to 0", () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      // Simulate some activity
      detector.recordActivity("FN-001");
      detector.recordActivity("FN-001");
      detector.recordActivity("FN-001");
      expect(detector.getActivitySinceProgress("FN-001")).toBe(3);

      // Progress resets the counter
      detector.recordProgress("FN-001");
      expect(detector.getActivitySinceProgress("FN-001")).toBe(0);
    });

    it("resets ignored step-update churn state", () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      detector.markLoopObserved("FN-001");
      detector.recordIgnoredStepUpdate("FN-001");
      detector.recordIgnoredStepUpdate("FN-001");
      expect(detector.getIgnoredStepUpdateCount("FN-001")).toBe(2);

      detector.recordProgress("FN-001");
      expect(detector.getIgnoredStepUpdateCount("FN-001")).toBe(0);
      expect(detector.classifyStuckReason("FN-001", 60_000)).toBeNull();
    });

    it("does nothing for untracked task", () => {
      // Should not throw
      detector.recordProgress("FN-001");
    });
  });

  describe("recordIgnoredStepUpdate", () => {
    it("increments ignored rebuff count and activity counter", () => {
      detector.trackTask("FN-001", createMockSession());

      detector.recordIgnoredStepUpdate("FN-001");
      detector.recordIgnoredStepUpdate("FN-001");

      expect(detector.getIgnoredStepUpdateCount("FN-001")).toBe(2);
      expect(detector.getActivitySinceProgress("FN-001")).toBe(2);
    });

    it("finds step-session entries by canonical task id", () => {
      detector.trackTask("FN-200-step-0", createMockSession(), "FN-200");

      detector.recordIgnoredStepUpdate("FN-200");

      expect(detector.getIgnoredStepUpdateCount("FN-200")).toBe(1);
    });
  });

  describe("isStuck", () => {
    it("returns false when no timeout exceeded", () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      expect(detector.isStuck("FN-001", 60000)).toBe(false);
    });

    it("returns true when timeout exceeded", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000); // Advance 61 seconds

      expect(detector.isStuck("FN-001", 60000)).toBe(true);

      vi.useRealTimers();
    });

    it("returns false for untracked task", () => {
      expect(detector.isStuck("FN-001", 60000)).toBe(false);
    });
  });

  describe("classifyStuckReason", () => {
    it("returns null when not stuck", () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();
    });

    it("returns 'inactivity' when no activity at all for the timeout", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);

      expect(detector.classifyStuckReason("FN-001", 60000)).toBe("inactivity");

      vi.useRealTimers();
    });

    it("returns 'loop' when active but no progress with high activity count", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);

      // Simulate time passing with lots of activity but no progress
      vi.advanceTimersByTime(61000); // 61 seconds

      // Simulate thrashy tool heartbeats (same command repeated without step progress)
      recordRepetitiveLoopActivity(detector, "FN-001", 60);

      // Inactivity is near-zero because we just called recordActivity, but
      // noProgress is 61s. With activity >= 60 + repetitive fingerprints, this is a loop.
      expect(detector.classifyStuckReason("FN-001", 60000)).toBe("loop");

      vi.useRealTimers();
    });

    it("returns null for high-volume diverse iterative work without step transitions", () => {
      /*
      FNXC:StuckDetector 2026-07-22-18:05:
      Regression for false-positive loop kills during legitimate E2E/debug cycles:
      many distinct tool actions on one step with continuous activity must not classify as loop.
      */
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordDiverseIterativeActivity(detector, "FN-001", 174);

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("returns null when a stable test command alternates with unique edits", () => {
      /*
      FNXC:StuckDetector 2026-07-22-19:15:
      Greptile P1 on PR #2404: one unchanged test fingerprint interleaved with unique edits can fill
      half the window. Unique-ratio thrash detection must not treat that productive fix/test cycle as a loop.
      */
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      for (let i = 0; i < 80; i++) {
        if (i % 2 === 0) {
          detector.recordActivity("FN-001", {
            toolName: "bash",
            toolDetail: "pnpm test e2e --run",
          });
        } else {
          detector.recordActivity("FN-001", {
            toolName: "edit",
            toolDetail: `src/feature/file-${i}.ts`,
          });
        }
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("returns null for high-volume name-only tool calls without detail", () => {
      /*
      FNXC:StuckDetector 2026-07-22-20:20:
      Greptile P1: bare tool-name fingerprints collapse distinct structured custom-tool calls.
      Name-only activity must refresh liveness without counting as thrash evidence.
      */
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      for (let i = 0; i < 80; i++) {
        detector.recordActivity("FN-001", { toolName: "fn_custom_tool" });
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("returns null for same custom tool with distinct structured details", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      for (let i = 0; i < 80; i++) {
        detector.recordActivity("FN-001", {
          toolName: "fn_custom_tool",
          toolDetail: `{"step":${i},"ok":true}`,
        });
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("returns null when long tool details share a prefix but differ late", () => {
      /*
      FNXC:StuckDetector 2026-07-22-20:25:
      Greptile P1: prefix truncation of long args collapsed distinct late-diverging payloads.
      Full-detail hashing must keep those calls novel.
      */
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      const sharedPrefix = "x".repeat(200);
      for (let i = 0; i < 80; i++) {
        detector.recordActivity("FN-001", {
          toolName: "fn_custom_tool",
          toolDetail: `${sharedPrefix},"path":"/src/file-${i}.ts"}`,
        });
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("returns 'loop' when the same long tool detail is repeated", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      const longSame = `${"y".repeat(200)},"path":"/src/same.ts"}`;
      for (let i = 0; i < 80; i++) {
        detector.recordActivity("FN-001", {
          toolName: "fn_custom_tool",
          toolDetail: longSame,
        });
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBe("loop");

      vi.useRealTimers();
    });

    it("returns null for high text/heartbeat volume without tool thrash evidence", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      for (let i = 0; i < 174; i++) {
        detector.recordActivity("FN-001");
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("returns 'loop' when ignored step-update rebuffs show thrash without tool fingerprints", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      // 50 text heartbeats + 10 ignored rebuffs → volume + thrash evidence, no tools needed
      for (let i = 0; i < 50; i++) {
        detector.recordActivity("FN-001");
      }
      for (let i = 0; i < 10; i++) {
        detector.recordIgnoredStepUpdate("FN-001");
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBe("loop");

      vi.useRealTimers();
    });

    it("returns null when no-progress timeout exceeded but activity count is below threshold", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);

      // Advance time past timeout
      vi.advanceTimersByTime(61000);

      // Only a few activity events (below threshold of 60)
      for (let i = 0; i < 30; i++) {
        detector.recordActivity("FN-001");
      }

      // Should not be classified as stuck (not enough activity for loop,
      // and activity just happened so inactivity timeout hasn't been hit)
      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("returns null for untracked task", () => {
      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();
    });

    it("returns 'no-progress-churn' only after loop recovery was already observed", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);

      for (let i = 0; i < 25; i++) {
        detector.recordIgnoredStepUpdate("FN-001");
      }

      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      detector.markLoopObserved("FN-001");
      expect(detector.classifyStuckReason("FN-001", 60000)).toBe("no-progress-churn");

      vi.useRealTimers();
    });

    it("progress resets loop detection: no loop after recordProgress", () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);

      // Simulate time passing with lots of activity
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(detector, "FN-001", 80);

      // This would be a loop...
      expect(detector.classifyStuckReason("FN-001", 60000)).toBe("loop");

      // But after progress, it resets
      detector.recordProgress("FN-001");
      expect(detector.classifyStuckReason("FN-001", 60000)).toBeNull();

      vi.useRealTimers();
    });

    it("suppresses loop classification while verification is active and within its deadline", async () => {
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60_000 }),
      }), { onStuck });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-6598", createMockSession());
      customDetector.beginVerification("FN-6598", 120_000);

      vi.advanceTimersByTime(61_000);
      recordRepetitiveLoopActivity(customDetector, "FN-6598", 80);

      expect(customDetector.classifyStuckReason("FN-6598", 60_000)).toBeNull();
      await customDetector.checkNow();
      expect(onStuck).not.toHaveBeenCalled();
      expect(customDetector.trackedCount).toBe(1);

      customDetector.stop();
      vi.useRealTimers();
    });

    it("suppresses the inactivity verdict while a verification bracket is open inside its deadline", async () => {
      /*
      FNXC:VerificationLiveness 2026-11-25-00:39 (RUFU-936):
      This is the ordering half of the defect. The inactivity branch was evaluated BEFORE
      `verificationActive` and returned outright, so the bracket that exists precisely to cover a long
      verification could not save the session it was opened for. Measured on the reproduction card:
      verification dispatched 15:44:15Z, kill sentence 15:54:36Z, no tool result in 3037 agent-log
      entries - while the bracket was open and the subprocess alive.
      */
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60_000 }),
      }), { onStuck });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const session = createMockSession();
      customDetector.trackTask("FN-6598", session);
      customDetector.beginVerification("FN-6598", 120_000);

      // A silent subprocess inside the bracket: past the watchdog window, still inside the command's
      // own 120 s budget, which is exactly the shape the pre-fix classifier killed.
      vi.advanceTimersByTime(61_000);

      expect(customDetector.classifyStuckReason("FN-6598", 60_000)).toBeNull();
      await customDetector.checkNow();
      expect(onStuck).not.toHaveBeenCalled();
      expect(session.dispose).not.toHaveBeenCalled();
      expect(customDetector.trackedCount).toBe(1);

      customDetector.stop();
      vi.useRealTimers();
    });

    it("resumes inactivity detection once the verification deadline elapses with no end signal", async () => {
      /*
      FNXC:VerificationLiveness 2026-11-25-00:39 (RUFU-936):
      The safety net the pre-fix ordering provided must not be weakened by the suppression above: a
      lost end signal returns detection at open + command timeout + grace, and the kill keeps the exact
      sentence shape the operator's evidence and the tests key on.
      */
      const onStuck = vi.fn();
      const store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60_000 }),
      });
      const logEntry = store.logEntry as ReturnType<typeof vi.fn>;
      const customDetector = new StuckTaskDetector(store, { onStuck });
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const session = createMockSession();
      customDetector.trackTask("FN-6598", session);
      customDetector.beginVerification("FN-6598", 60_000); // deadline = open + 60s budget + 5s grace

      vi.advanceTimersByTime(65_001); // deadline passed, and nothing ever called endVerification

      expect(customDetector.classifyStuckReason("FN-6598", 60_000)).toBe("inactivity");
      await customDetector.checkNow();
      expect(onStuck).toHaveBeenCalledWith(expect.objectContaining({ taskId: "FN-6598", reason: "inactivity" }));
      expect(session.dispose).toHaveBeenCalledTimes(1);
      expect(logEntry).toHaveBeenCalledWith("FN-6598", expect.stringContaining("reason=inactivity"));

      customDetector.stop();
      vi.useRealTimers();
    });

    it("resumes loop detection after verification ends and activity churn continues", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      detector.trackTask("FN-6598", createMockSession());
      detector.beginVerification("FN-6598", 120_000);

      vi.advanceTimersByTime(61_000);
      recordRepetitiveLoopActivity(detector, "FN-6598", 80);
      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBeNull();

      detector.endVerification("FN-6598");
      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBeNull();

      recordRepetitiveLoopActivity(detector, "FN-6598", 60);
      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBe("loop");

      vi.useRealTimers();
    });

    it("resumes loop detection after the verification deadline elapses without an end signal", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      detector.trackTask("FN-6598", createMockSession());
      detector.beginVerification("FN-6598", 60_000);

      vi.advanceTimersByTime(61_000);
      recordRepetitiveLoopActivity(detector, "FN-6598", 80);
      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBeNull();

      vi.advanceTimersByTime(5_001);
      detector.recordActivity("FN-6598");
      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBe("loop");

      vi.useRealTimers();
    });

    it("suppresses no-progress-churn classification while verification is active", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      detector.trackTask("FN-6598", createMockSession());
      detector.beginVerification("FN-6598", 120_000);
      detector.markLoopObserved("FN-6598");

      vi.advanceTimersByTime(61_000);
      for (let i = 0; i < 25; i++) {
        detector.recordIgnoredStepUpdate("FN-6598");
      }

      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBeNull();
      detector.endVerification("FN-6598");
      for (let i = 0; i < 25; i++) {
        detector.recordIgnoredStepUpdate("FN-6598");
      }
      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBe("no-progress-churn");

      vi.useRealTimers();
    });

    it("control: identical activity churn without active verification still trips loop detection", async () => {
      const onStuck = vi.fn();
      const store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60_000 }),
      });
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-6598", session);

      vi.advanceTimersByTime(61_000);
      recordRepetitiveLoopActivity(customDetector, "FN-6598", 80);

      expect(customDetector.classifyStuckReason("FN-6598", 60_000)).toBe("loop");
      await customDetector.checkNow();
      expect(onStuck).toHaveBeenCalledWith(expect.objectContaining({ taskId: "FN-6598", reason: "loop" }));
      expect(session.dispose).toHaveBeenCalledTimes(1);

      customDetector.stop();
      vi.useRealTimers();
    });

    it("verification accounting no-ops safely for untracked and unbalanced calls", () => {
      expect(() => detector.beginVerification("FN-MISSING", 60_000)).not.toThrow();
      expect(() => detector.endVerification("FN-MISSING")).not.toThrow();
      detector.trackTask("FN-6598", createMockSession());
      expect(() => detector.endVerification("FN-6598")).not.toThrow();
      expect(detector.classifyStuckReason("FN-6598", 60_000)).toBeNull();
    });

    it("verification accounting resolves step-session entries by canonical task id", () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      detector.trackTask("FN-6598-step-2", createMockSession(), "FN-6598");
      detector.beginVerification("FN-6598", 120_000);

      vi.advanceTimersByTime(61_000);
      recordRepetitiveLoopActivity(detector, "FN-6598-step-2", 80);

      expect(detector.classifyStuckReason("FN-6598-step-2", 60_000)).toBeNull();
      detector.endVerification("FN-6598");
      recordRepetitiveLoopActivity(detector, "FN-6598-step-2", 60);
      expect(detector.classifyStuckReason("FN-6598-step-2", 60_000)).toBe("loop");

      vi.useRealTimers();
    });
  });

  describe("killAndRetry", () => {
    it("disposes the session", async () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await detector.killAndRetry("FN-001", 60000);

      expect(session.dispose).toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("removes task from tracking", async () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      expect(detector.trackedCount).toBe(1);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await detector.killAndRetry("FN-001", 60000);

      expect(detector.trackedCount).toBe(0);

      vi.useRealTimers();
    });

    it("logs to task log with reason", async () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await detector.killAndRetry("FN-001", 60000);

      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-001",
        expect.stringContaining("Task terminated due to stuck agent session"),
      );
      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-001",
        expect.stringContaining("reason=inactivity"),
      );

      vi.useRealTimers();
    });

    it("logs loop reason when activity detected", async () => {
      const session = createMockSession();
      vi.useFakeTimers({ shouldAdvanceTime: true });

      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);

      // Simulate lots of activity (loop behavior)
      recordRepetitiveLoopActivity(detector, "FN-001", 80);

      await detector.killAndRetry("FN-001", 60000);

      expect(store.logEntry).toHaveBeenCalledWith(
        "FN-001",
        expect.stringContaining("reason=loop"),
      );

      vi.useRealTimers();
    });

    it("does not move task to todo directly (deferred to executor)", async () => {
      const session = createMockSession();
      detector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await detector.killAndRetry("FN-001", 60000);

      // The detector no longer moves the task — the executor handles this
      // in its finally block after clearing the execution guard.
      expect(store.updateTask).not.toHaveBeenCalledWith("FN-001", { status: "stuck-killed" });
      expect(store.moveTask).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("calls onStuck callback with a recoverable structured event payload", async () => {
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await customDetector.killAndRetry("FN-001", 60000);

      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "FN-001",
          reason: "inactivity",
          noProgressMs: expect.any(Number),
          inactivityMs: expect.any(Number),
          activitySinceProgress: 0,
        }),
      );

      vi.useRealTimers();
    });

    it("marks the abort via onStuck before disposing the session", async () => {
      let onStuckCalled = false;
      const onStuck = vi.fn(() => {
        onStuckCalled = true;
      });
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = {
        dispose: vi.fn(() => {
          expect(onStuckCalled).toBe(true);
        }),
      };

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await customDetector.killAndRetry("FN-001", 60000);

      expect(onStuck).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
    });

    it("calls onStuck with loop reason and activity count", async () => {
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });

      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);

      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      await customDetector.killAndRetry("FN-001", 60000);

      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "FN-001",
          reason: "loop",
          activitySinceProgress: 80,
        }),
      );

      vi.useRealTimers();
    });

    it("does nothing for untracked task", async () => {
      await detector.killAndRetry("FN-001", 60000);
      // Should not throw
      expect(store.logEntry).not.toHaveBeenCalled();
    });

  });

  describe("pause lifecycle", () => {
    it("skips stuck evaluation while paused", async () => {
      const getSettings = vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 });
      store = createMockStore({ getSettings });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      customDetector.pause();
      vi.advanceTimersByTime(61_000);

      await customDetector.checkNow();

      expect(getSettings).not.toHaveBeenCalled();
      expect(onStuck).not.toHaveBeenCalled();
      expect(session.dispose).not.toHaveBeenCalled();
      expect(customDetector.trackedCount).toBe(1);
      vi.useRealTimers();
    });

    it("resets tracked timing on resume so paused interval is not immediately stuck", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      customDetector.pause();
      vi.advanceTimersByTime(120_000);
      customDetector.resume();

      await customDetector.checkNow();
      expect(onStuck).not.toHaveBeenCalled();

      vi.advanceTimersByTime(61_000);
      await customDetector.checkNow();
      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "FN-001", reason: "inactivity" }),
      );
      vi.useRealTimers();
    });

    it("does not refresh tracked timing when resume is called while already unpaused", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61_000);

      customDetector.resume();
      await customDetector.checkNow();

      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "FN-001", reason: "inactivity" }),
      );
      vi.useRealTimers();
    });
  });

  describe("checkNow", () => {
    it("checks stuck tasks immediately and disposes session", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await customDetector.checkNow();

      expect(session.dispose).toHaveBeenCalled();
      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "FN-001", reason: "inactivity" }),
      );
      // Detector no longer moves tasks — executor handles it
      expect(store.moveTask).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe("checkStuckTasks (via polling)", () => {
    it("does nothing when no tasks tracked", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const customDetector = new StuckTaskDetector(store);

      // Start and let it poll
      customDetector.start();
      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(35000); // Default poll interval is 30s

      expect(store.moveTask).not.toHaveBeenCalled();

      customDetector.stop();
      vi.useRealTimers();
    });

    it("does not couple stuck detection to workflow step timeout", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({
          taskStuckTimeoutMs: undefined,
          workflowStepTimeoutMs: 60_000,
        }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61_000);

      await customDetector.checkNow();

      expect(onStuck).not.toHaveBeenCalled();
      expect(session.dispose).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("kills stuck sessions when the project default stuck timeout is present", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({
          taskStuckTimeoutMs: 600_000,
          workflowStepTimeoutMs: 60_000,
        }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(601_000);

      await customDetector.checkNow();

      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "FN-001", reason: "inactivity" }),
      );
      expect(session.dispose).toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("does nothing when timeout is zero or negative", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 0 }),
      });
      const customDetector = new StuckTaskDetector(store);
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await customDetector.checkNow();

      expect(store.moveTask).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("skips check when settings cannot be read", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      store = createMockStore({
        getSettings: vi.fn().mockRejectedValue(new Error("Settings error")),
      });
      const customDetector = new StuckTaskDetector(store);
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await customDetector.checkNow();

      // Should not throw, just skip
      expect(store.moveTask).not.toHaveBeenCalled();
      // Should log the settings-read failure
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to read settings"),
        expect.any(Error),
      );

      errorSpy.mockRestore();
      vi.useRealTimers();
    });

    it("keeps task tracked after settings-read failure", async () => {
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      store = createMockStore({
        getSettings: vi.fn().mockRejectedValue(new Error("DB locked")),
      });
      const customDetector = new StuckTaskDetector(store);
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);
      expect(customDetector.trackedCount).toBe(1);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      await customDetector.checkNow();

      // Task should still be tracked — not untracked or disposed
      expect(customDetector.trackedCount).toBe(1);
      expect(session.dispose).not.toHaveBeenCalled();

      errorSpy.mockRestore();
      vi.useRealTimers();
    });

    it("recovers on next cycle after transient settings-read failure", async () => {
      let callCount = 0;
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      store = createMockStore({
        getSettings: vi.fn().mockImplementation(() => {
          callCount++;
          if (callCount === 1) return Promise.reject(new Error("transient"));
          return Promise.resolve({ taskStuckTimeoutMs: 60000 });
        }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      vi.advanceTimersByTime(61000);

      // First check: settings read fails — logged but skipped
      await customDetector.checkNow();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("Failed to read settings"),
        expect.any(Error),
      );
      expect(onStuck).not.toHaveBeenCalled();

      // Second check: settings read succeeds — stuck detected normally
      await customDetector.checkNow();
      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "FN-001", reason: "inactivity" }),
      );

      errorSpy.mockRestore();
      vi.useRealTimers();
    });
  });

  describe("dual detection: inactivity vs loop", () => {
    it("detects inactivity when agent goes silent (no text/tool calls)", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      customDetector.trackTask("FN-001", session);

      vi.useFakeTimers({ shouldAdvanceTime: true });
      // No activity at all for 61 seconds
      vi.advanceTimersByTime(61000);

      await customDetector.checkNow();

      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "FN-001",
          reason: "inactivity",
          activitySinceProgress: 0,
        }),
      );
      expect(session.dispose).toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("detects loop when agent is active but not making step progress", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });

      customDetector.trackTask("FN-001", session);

      // Advance past timeout
      vi.advanceTimersByTime(61000);

      // Agent is actively generating text/tool calls but not advancing steps
      recordRepetitiveLoopActivity(customDetector, "FN-001", 100);

      await customDetector.checkNow();

      expect(onStuck).toHaveBeenCalledWith(
        expect.objectContaining({
          taskId: "FN-001",
          reason: "loop",
          activitySinceProgress: 100,
          noProgressMs: expect.any(Number),
        }),
      );

      vi.useRealTimers();
    });

    it("does not trigger loop when activity is below threshold", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });

      customDetector.trackTask("FN-001", session);

      // Advance past timeout
      vi.advanceTimersByTime(61000);

      // Only 30 activity events (below threshold of 60)
      for (let i = 0; i < 30; i++) {
        customDetector.recordActivity("FN-001");
      }

      await customDetector.checkNow();

      // Should NOT trigger — activity is recent but below loop threshold
      expect(onStuck).not.toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("progress resets counters and prevents loop detection", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });

      customDetector.trackTask("FN-001", session);

      // Advance past timeout and generate lots of activity
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 100);

      // This would be a loop...
      await customDetector.checkNow();
      expect(onStuck).toHaveBeenCalledTimes(1);

      vi.useRealTimers();
    });

    it("timeout disabled disables both inactivity and loop paths", async () => {
      store = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: undefined }),
      });
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });

      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);

      // Even with lots of activity
      recordRepetitiveLoopActivity(customDetector, "FN-001", 100);

      await customDetector.checkNow();

      expect(onStuck).not.toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe("onLoopDetected pre-kill callback", () => {
    it("suppresses repeat loop detection while compact recovery callback is still pending", async () => {
      let resolveLoop: (value: boolean) => void = () => {};
      const onLoopDetected = vi.fn(() => new Promise<boolean>((resolve) => {
        resolveLoop = resolve;
      }));
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onLoopDetected, onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      const firstDetection = customDetector.killAndRetry("FN-001", 60000);
      await Promise.resolve();

      expect(onLoopDetected).toHaveBeenCalledTimes(1);
      expect(customDetector.classifyStuckReason("FN-001", 60000)).toBeNull();

      await customDetector.killAndRetry("FN-001", 60000);
      expect(onLoopDetected).toHaveBeenCalledTimes(1);
      expect(session.dispose).not.toHaveBeenCalled();
      expect(onStuck).not.toHaveBeenCalled();

      resolveLoop(true);
      await firstDetection;
      expect(customDetector.trackedCount).toBe(1);

      vi.useRealTimers();
    });

    it("calls onLoopDetected before onStuck when reason is loop", async () => {
      const callOrder: string[] = [];
      const onLoopDetected = vi.fn(async () => { callOrder.push("onLoopDetected"); return false; });
      const onStuck = vi.fn(() => { callOrder.push("onStuck"); });
      const customDetector = new StuckTaskDetector(store, { onLoopDetected, onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      await customDetector.killAndRetry("FN-001", 60000);

      // onLoopDetected should be called first
      expect(onLoopDetected).toHaveBeenCalledTimes(1);
      expect(onLoopDetected).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "FN-001", reason: "loop" }),
      );
      expect(callOrder).toEqual(["onLoopDetected", "onStuck"]);

      vi.useRealTimers();
    });

    it("skips kill/requeue when onLoopDetected returns true", async () => {
      const onLoopDetected = vi.fn().mockResolvedValue(true);
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onLoopDetected, onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      await customDetector.killAndRetry("FN-001", 60000);

      // onLoopDetected accepted recovery — no kill/requeue
      expect(onLoopDetected).toHaveBeenCalledTimes(1);
      expect(onStuck).not.toHaveBeenCalled();
      expect(session.dispose).not.toHaveBeenCalled();
      expect(customDetector.trackedCount).toBe(1);

      vi.useRealTimers();
    });

    it("keeps tracking alive after accepted recovery so churn can accumulate", async () => {
      const onLoopDetected = vi.fn().mockResolvedValue(true);
      const customDetector = new StuckTaskDetector(store, { onLoopDetected });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-200-step-0", session, "FN-200");
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-200-step-0", 80);

      await customDetector.killAndRetry("FN-200-step-0", 60000);
      customDetector.markLoopObserved("FN-200");
      customDetector.recordIgnoredStepUpdate("FN-200");

      expect(customDetector.trackedCount).toBe(1);
      expect(customDetector.getIgnoredStepUpdateCount("FN-200")).toBe(1);

      vi.useRealTimers();
    });

    it("suppresses another loop classification while accepted recovery is pending", async () => {
      const onLoopDetected = vi.fn().mockResolvedValue(true);
      const onStuck = vi.fn();
      const customStore = createMockStore({
        getSettings: vi.fn().mockResolvedValue({ taskStuckTimeoutMs: 60000 }),
      });
      const customDetector = new StuckTaskDetector(customStore, { onLoopDetected, onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-201", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-201", 80);

      expect(customDetector.classifyStuckReason("FN-201", 60000)).toBe("loop");
      await customDetector.killAndRetry("FN-201", 60000);

      expect(customDetector.classifyStuckReason("FN-201", 60000)).toBeNull();

      customDetector.markLoopObserved("FN-201");
      for (let i = 0; i < 25; i++) {
        customDetector.recordIgnoredStepUpdate("FN-201");
      }
      expect(customDetector.classifyStuckReason("FN-201", 60000)).toBe("no-progress-churn");

      await customDetector.checkNow();
      expect(onStuck).toHaveBeenCalledWith(expect.objectContaining({
        taskId: "FN-201",
        reason: "no-progress-churn",
      }));

      vi.useRealTimers();
    });

    it("does NOT call onLoopDetected when reason is inactivity", async () => {
      const onLoopDetected = vi.fn().mockResolvedValue(true);
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onLoopDetected, onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      // No activity — pure inactivity

      await customDetector.killAndRetry("FN-001", 60000);

      // onLoopDetected should NOT be called for inactivity
      expect(onLoopDetected).not.toHaveBeenCalled();
      // Normal kill path should still execute
      expect(onStuck).toHaveBeenCalled();
      expect(session.dispose).toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("falls through to normal kill when onLoopDetected returns false", async () => {
      const onLoopDetected = vi.fn().mockResolvedValue(false);
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onLoopDetected, onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      await customDetector.killAndRetry("FN-001", 60000);

      // Callback declined — normal kill path
      expect(onLoopDetected).toHaveBeenCalledTimes(1);
      expect(onStuck).toHaveBeenCalled();
      expect(session.dispose).toHaveBeenCalled();
      expect(store.moveTask).not.toHaveBeenCalled(); // executor handles move

      vi.useRealTimers();
    });

    it("falls through to normal kill when onLoopDetected throws", async () => {
      const onLoopDetected = vi.fn().mockRejectedValue(new Error("callback exploded"));
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onLoopDetected, onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      await customDetector.killAndRetry("FN-001", 60000);

      // Error in callback — normal kill path
      expect(onLoopDetected).toHaveBeenCalledTimes(1);
      expect(onStuck).toHaveBeenCalled();
      expect(session.dispose).toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("does not call onLoopDetected when callback is not registered", async () => {
      // No onLoopDetected callback — normal kill path
      const onStuck = vi.fn();
      const customDetector = new StuckTaskDetector(store, { onStuck });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      await customDetector.killAndRetry("FN-001", 60000);

      // No callback registered — goes straight to onStuck + dispose
      expect(onStuck).toHaveBeenCalled();
      expect(session.dispose).toHaveBeenCalled();

      vi.useRealTimers();
    });

    it("receives a recoverable loop event without a budget field", async () => {
      const onLoopDetected = vi.fn().mockResolvedValue(true);
      const customDetector = new StuckTaskDetector(store, { onLoopDetected });
      const session = createMockSession();

      vi.useFakeTimers({ shouldAdvanceTime: true });
      customDetector.trackTask("FN-001", session);
      vi.advanceTimersByTime(61000);
      recordRepetitiveLoopActivity(customDetector, "FN-001", 80);

      await customDetector.killAndRetry("FN-001", 60000);

      expect(onLoopDetected).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: "FN-001", reason: "loop" }),
      );
      expect(onLoopDetected.mock.calls[0]?.[0]).not.toHaveProperty("shouldRequeue");

      vi.useRealTimers();
    });
  });
});

// ─── Heartbeat Tracking Integration Tests (FN-978) ────────────────────────────
//
// These tests verify the complete heartbeat tracking lifecycle:
// trackTask → recordActivity → getLastActivity → untrackTask
describe("StuckTaskDetector heartbeat tracking (FN-978)", () => {
  let store: TaskStore;
  let detector: StuckTaskDetector;

  beforeEach(() => {
    store = createMockStore();
    detector = new StuckTaskDetector(store);
  });

  afterEach(() => {
    detector.stop();
  });

  it("records activity and updates lastActivity timestamp", () => {
    const session = createMockSession();
    const beforeTrack = Date.now();
    detector.trackTask("FN-001", session);

    // Record some activity
    const beforeActivity = Date.now();
    detector.recordActivity("FN-001");

    const lastActivity = detector.getLastActivity("FN-001");
    expect(lastActivity).toBeDefined();
    expect(lastActivity!).toBeGreaterThanOrEqual(beforeActivity);
    expect(lastActivity!).toBeLessThanOrEqual(Date.now());

    // Activity counter should increment
    expect(detector.getActivitySinceProgress("FN-001")).toBe(1);
  });

  it("accumulates multiple activity recordings", () => {
    const session = createMockSession();
    detector.trackTask("FN-001", session);

    // Record multiple activities
    for (let i = 0; i < 10; i++) {
      detector.recordActivity("FN-001");
    }

    expect(detector.getActivitySinceProgress("FN-001")).toBe(10);
  });

  it("resets activity counter on recordProgress", () => {
    const session = createMockSession();
    detector.trackTask("FN-001", session);

    // Record some activity
    detector.recordActivity("FN-001");
    detector.recordActivity("FN-001");
    detector.recordActivity("FN-001");
    expect(detector.getActivitySinceProgress("FN-001")).toBe(3);

    // Record progress (step transition)
    detector.recordProgress("FN-001");
    expect(detector.getActivitySinceProgress("FN-001")).toBe(0);

    // Activity counter resets but lastActivity still updates
    const lastProgress = detector.getLastProgressAt("FN-001");
    expect(lastProgress).toBeDefined();
  });

  it("tracks task and untracks on completion", () => {
    const session = createMockSession();

    // Track task
    detector.trackTask("FN-001", session);
    expect(detector.trackedCount).toBe(1);

    // Simulate completion
    detector.untrackTask("FN-001");
    expect(detector.trackedCount).toBe(0);
    expect(detector.getLastActivity("FN-001")).toBeUndefined();
    expect(detector.getActivitySinceProgress("FN-001")).toBeUndefined();
  });

  it("handles multiple tasks independently", () => {
    const session1 = createMockSession();
    const session2 = createMockSession();

    detector.trackTask("FN-001", session1);
    detector.trackTask("FN-002", session2);
    expect(detector.trackedCount).toBe(2);

    // Record activity for one task
    detector.recordActivity("FN-001");
    expect(detector.getActivitySinceProgress("FN-001")).toBe(1);
    expect(detector.getActivitySinceProgress("FN-002")).toBe(0);

    // Untrack one task
    detector.untrackTask("FN-001");
    expect(detector.trackedCount).toBe(1);
    expect(detector.getLastActivity("FN-001")).toBeUndefined();
    expect(detector.getLastActivity("FN-002")).toBeDefined();
  });

  it("does not crash when recording activity for untracked task", () => {
    // Should not throw
    expect(() => detector.recordActivity("FN-999")).not.toThrow();
    expect(detector.getLastActivity("FN-999")).toBeUndefined();
  });

  it("does not crash when untracking untracked task", () => {
    // Should not throw
    expect(() => detector.untrackTask("FN-999")).not.toThrow();
    expect(detector.trackedCount).toBe(0);
  });

  it("re-tracking a task resets its counters", () => {
    const session = createMockSession();
    detector.trackTask("FN-001", session);

    // Record some activity
    detector.recordActivity("FN-001");
    detector.recordActivity("FN-001");
    expect(detector.getActivitySinceProgress("FN-001")).toBe(2);

    // Re-track (e.g., after a retry)
    detector.trackTask("FN-001", session);
    expect(detector.getActivitySinceProgress("FN-001")).toBe(0);
    expect(detector.trackedCount).toBe(1);
  });

  it("re-tracks repeated silence without a terminal stuck state", async () => {
    const customDetector = new StuckTaskDetector(createMockStore());
    const first = createMockSession();

    vi.useFakeTimers({ shouldAdvanceTime: true });
    customDetector.trackTask("FN-001", first);
    vi.advanceTimersByTime(61_000);
    await customDetector.killAndRetry("FN-001", 60_000);
    expect(first.dispose).toHaveBeenCalled();
    expect(customDetector.trackedCount).toBe(0);

    customDetector.trackTask("FN-001-step-0", createMockSession(), "FN-001");
    expect(customDetector.trackedCount).toBe(1);
    vi.useRealTimers();
  });
});

/*
FNXC:StuckKillBudget 2026-12-10-01:30 (RUFU-901):
The detector-level half of the charge invariant: every kill that actually terminates a session charges
the shared budget on the canonical card, and the three paths that must NOT charge (accepted loop
recovery, re-classified-null, disabled timeout) charge nothing. GEDA-1092's 138-kill loop is the
motivating incident: the executor lane never charged, so the shared budget never terminated it.
*/
describe("RUFU-901 detector kill charges the shared stuck-kill budget", () => {
  function chargeStore(overrides: { row?: Record<string, unknown>; settings?: Record<string, unknown> } = {}) {
    const subject: Record<string, unknown> = {
      id: "FN-001",
      stuckKillCount: undefined,
      sourceMetadata: {},
      ...overrides.row,
    };
    return {
      subject,
      store: {
        getSettings: vi.fn().mockResolvedValue(overrides.settings ?? { taskStuckTimeoutMs: 600_000 }),
        getTask: vi.fn(async (id: string) => (id === "FN-001" ? { ...subject } : undefined)),
        updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
          const { sourceMetadataPatch, ...rest } = patch as Record<string, unknown>;
          Object.assign(subject, rest);
          if (sourceMetadataPatch) {
            subject.sourceMetadata = { ...(subject.sourceMetadata as object), ...(sourceMetadataPatch as object) };
          }
          return { ...subject };
        }),
        updateTaskAtomic: vi.fn(async (id: string, updater: (current: Record<string, unknown>) => Record<string, unknown> | null) => {
          const patch = updater({ ...subject });
          if (patch === null) return null;
          Object.assign(subject, patch);
          return { ...subject };
        }),
        logEntry: vi.fn().mockResolvedValue(undefined),
        logEntryOnce: vi.fn().mockResolvedValue(undefined),
      } as unknown as TaskStore,
    };
  }

  function chargedCountCalls(store: TaskStore): Array<[string, Record<string, unknown>]> {
    return (store.updateTask as ReturnType<typeof vi.fn>).mock.calls
      .map((c) => [c[0] as string, c[1] as Record<string, unknown>])
      .filter(([, patch]) => patch && "stuckKillCount" in patch);
  }

  it("charges a direct-key kill on the canonical card and extends the History line with the streak", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, subject } = chargeStore();
      const detector = new StuckTaskDetector(store);
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(601_000);
      await detector.checkNow();
      expect(session.dispose).toHaveBeenCalled();
      expect(subject.stuckKillCount).toBe(1);
      const logged = (store.logEntry as ReturnType<typeof vi.fn>).mock.calls
        .map((c) => String(c[1])).join("\n");
      expect(logged).toContain("stuck-kill streak 1/6");
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges a step-scoped kill onto the canonical card, never the compound key", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, subject } = chargeStore();
      const detector = new StuckTaskDetector(store);
      const session = createMockSession();
      detector.trackTask("FN-001-step-3", session, "FN-001");
      vi.advanceTimersByTime(601_000);
      await detector.checkNow();
      expect(session.dispose).toHaveBeenCalled();
      expect(subject.stuckKillCount).toBe(1);
      const calls = chargedCountCalls(store);
      expect(calls.length).toBe(1);
      expect(calls[0][0]).toBe("FN-001");
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges nothing when the loop callback accepts compact-and-resume recovery", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, subject } = chargeStore();
      const onLoopDetected = vi.fn().mockResolvedValue(true);
      const detector = new StuckTaskDetector(store, { onLoopDetected });
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(601_000);
      recordRepetitiveLoopActivity(detector, "FN-001");
      await detector.checkNow();
      // The caller owns the recovery: no session lost, so no budget consumed.
      expect(onLoopDetected).toHaveBeenCalled();
      expect(session.dispose).not.toHaveBeenCalled();
      expect(chargedCountCalls(store).length).toBe(0);
      expect(subject.stuckKillCount).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges nothing when re-classification says the task is no longer stuck", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, subject } = chargeStore();
      const detector = new StuckTaskDetector(store);
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(601_000);
      // Fresh activity refreshes lastActivity: the re-classification inside the kill path says
      // "no longer stuck" and the kill (with its charge) never happens.
      detector.recordActivity("FN-001");
      await detector.checkNow();
      expect(session.dispose).not.toHaveBeenCalled();
      expect(chargedCountCalls(store).length).toBe(0);
      expect(subject.stuckKillCount).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("charges nothing while the inactivity timeout is disabled", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, subject } = chargeStore({ settings: {} });
      const detector = new StuckTaskDetector(store);
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(601_000);
      await detector.checkNow();
      expect(session.dispose).not.toHaveBeenCalled();
      expect(chargedCountCalls(store).length).toBe(0);
      expect(subject.stuckKillCount).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("parks at the limit and emits at most one park History line per episode while kills keep terminating sessions", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, subject } = chargeStore({ settings: { taskStuckTimeoutMs: 600_000, maxStuckKills: 2 } });
      const detector = new StuckTaskDetector(store);
      const sessions = [createMockSession(), createMockSession(), createMockSession()];
      for (let kill = 0; kill < 3; kill++) {
        detector.trackTask("FN-001", sessions[kill]);
        vi.advanceTimersByTime(601_000);
        await detector.checkNow();
        expect(sessions[kill].dispose).toHaveBeenCalled();
      }
      // Kill 3 lands beyond the limit; the row already carries the park, so the fenced write
      // reports already-parked and the deduped History line stays at exactly one.
      expect(subject.stuckKillCount).toBe(3);
      expect(subject.paused).toBe(true);
      expect(subject.status).toBe("failed");
      expect(String(subject.error)).toContain("STUCK_LOOP_EXHAUSTED:");
      expect((store.logEntryOnce as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
      expect((store.logEntryOnce as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
        action: expect.stringContaining("card parked for manual intervention"),
        outcome: "parked",
        dedupeKey: "stuck-loop-exhausted:FN-001",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("parks on the very first kill when the configured limit is 1", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { store, subject } = chargeStore({ settings: { taskStuckTimeoutMs: 600_000, maxStuckKills: 1 } });
      const detector = new StuckTaskDetector(store);
      const session = createMockSession();
      detector.trackTask("FN-001", session);
      vi.advanceTimersByTime(601_000);
      await detector.checkNow();
      expect(session.dispose).toHaveBeenCalled();
      expect(subject.stuckKillCount).toBe(1);
      expect(subject.paused).toBe(true);
      expect(subject.pausedReason).toBe(STUCK_LOOP_EXHAUSTED_PAUSE_REASON);
      expect(subject.status).toBe("failed");
      expect(String(subject.error)).toContain("STUCK_LOOP_EXHAUSTED:");
      expect((store.logEntryOnce as ReturnType<typeof vi.fn>).mock.calls.length).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

/*
FNXC:ThinkingLiveness 2026-12-14-05:03 (RUFU-1242):
recordLiveness is the liveness-only signal: it refreshes lastActivity and closes an open in-flight
bracket, and must NOT touch activitySinceProgress, lastProgressAt, tool fingerprints, verification
brackets, or loop-observed state. These tests pin that contract through the public surface so the
thinking seam can never be re-routed through recordActivity (which would inflate loop volume) and
the liveness touch can never quietly grow a counter.
*/
describe("recordLiveness (RUFU-1242)", () => {
  let store: TaskStore;
  let detector: StuckTaskDetector;

  beforeEach(() => {
    store = createMockStore();
    detector = new StuckTaskDetector(store);
    vi.useFakeTimers({ shouldAdvanceTime: true });
  });

  afterEach(() => {
    detector.stop();
    vi.useRealTimers();
  });

  it("advances getLastActivity on a liveness touch", () => {
    detector.trackTask("FN-001", createMockSession());
    vi.advanceTimersByTime(1_000);
    const before = detector.getLastActivity("FN-001")!;
    detector.recordLiveness("FN-001");
    expect(detector.getLastActivity("FN-001")).toBe(Date.now());
    expect(detector.getLastActivity("FN-001")!).toBeGreaterThan(before);
  });

  it("leaves activitySinceProgress and lastProgressAt untouched after 100 liveness touches", () => {
    detector.trackTask("FN-001", createMockSession());
    // One real activity beat establishes a non-zero volume baseline, then progress resets it.
    detector.recordActivity("FN-001");
    expect(detector.getActivitySinceProgress("FN-001")).toBe(1);
    detector.recordProgress("FN-001");
    const progressAt = detector.getLastProgressAt("FN-001")!;
    for (let i = 0; i < 100; i++) {
      vi.advanceTimersByTime(10);
      detector.recordLiveness("FN-001");
    }
    expect(detector.getActivitySinceProgress("FN-001")).toBe(0);
    expect(detector.getLastProgressAt("FN-001")).toBe(progressAt);
  });

  it("closes an open awaiting-model bracket exactly like the RUFU-901 producing beat", () => {
    detector.trackTask("FN-001", createMockSession(), "FN-001");
    detector.recordActivity("FN-001", { phase: "awaiting-model" });
    vi.advanceTimersByTime(660_000);
    // Bracket open: the inactivity leg measures against the wider ceiling, so nothing fires yet.
    expect(detector.classifyStuckReason("FN-001", 600_000, 1_800_000)).toBeNull();
    // The thinking delta closes the bracket; the plain timeout governs from here.
    detector.recordLiveness("FN-001");
    vi.advanceTimersByTime(601_000);
    expect(detector.classifyStuckReason("FN-001", 600_000, 1_800_000)).toBe("inactivity");
  });

  it("is a silent no-op for an untracked id and creates no entry", () => {
    expect(() => detector.recordLiveness("FN-9999")).not.toThrow();
    expect(detector.trackedCount).toBe(0);
  });

  it("keeps a beat-driven liveness stream classified as alive past the watchdog", () => {
    detector.trackTask("FN-001", createMockSession());
    // A thinking-only stream: one liveness touch per second, no text, no tool, no progress.
    for (let i = 0; i < 120; i++) {
      vi.advanceTimersByTime(1_000);
      detector.recordLiveness("FN-001");
    }
    expect(detector.classifyStuckReason("FN-001", 60_000)).toBeNull();
    expect(detector.isStuck("FN-001", 60_000)).toBe(false);
    // Volume proof: 120 liveness touches never move the loop-volume counter.
    expect(detector.getActivitySinceProgress("FN-001")).toBe(0);
  });

  it("resolves a bare-id liveness touch to the canonical entry without stealing a sibling step's clock", () => {
    const stepZero = createMockSession();
    const stepOne = createMockSession();
    detector.trackTask("FN-100-step-0", stepZero, "FN-100");
    detector.trackTask("FN-100-step-1", stepOne, "FN-100");
    vi.advanceTimersByTime(1_000);
    // Mirrors the RUFU-936 direct-key/canonical test: the bare-id touch resolves through the
    // canonical fallback to exactly one live entry and never refreshes the sibling.
    detector.recordLiveness("FN-100");
    expect(detector.getLastActivity("FN-100-step-0")).toBe(Date.now());
    expect(detector.getLastActivity("FN-100-step-1")!).toBeLessThan(Date.now());
    // Direct-key precedence: a touch naming the live step key lands on that step.
    vi.advanceTimersByTime(1_000);
    detector.recordLiveness("FN-100-step-1");
    expect(detector.getLastActivity("FN-100-step-1")).toBe(Date.now());
    // An id nobody tracks stays a no-op instead of throwing.
    expect(() => detector.recordLiveness("FN-9999")).not.toThrow();
  });
});
