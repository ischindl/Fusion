/*
FNXC:StuckInflightGeneration 2026-12-10-01:25 (RUFU-901):
Coverage for the bracket the classifier must never score as inactivity. Measured incident (GEDA-1092):
a step session whose last tool call had already returned was sitting in the model wait for its next
token, and the detector killed it as `inactivity` because the pre-RUFU-901 classifier had no
"awaiting a response" state. The bracket opens on `awaiting-model` and closes on `producing`,
`recordProgress`, `endVerification`, `resume()`, and re-tracking; the wider ceiling is opt-in per
caller, so a caller that passes no ceiling keeps the exact pre-RUFU-901 scoring.
*/
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import { StuckTaskDetector } from "../healing/stuck-task-detector.js";

// Production timeout (10 minutes) with the default workflow step ceiling (15 minutes).
const TIMEOUT_MS = 600_000;
const CEILING_MS = 900_000;
const KEY = "FN-901-step-3";

function createMockStore(settings: Record<string, unknown> = {}): TaskStore {
  return {
    getSettings: vi.fn().mockResolvedValue(settings),
    getTask: vi.fn().mockResolvedValue(undefined),
    updateTask: vi.fn().mockResolvedValue(undefined),
    updateTaskAtomic: vi.fn().mockResolvedValue(null),
    logEntry: vi.fn().mockResolvedValue(undefined),
  } as unknown as TaskStore;
}

function createMockSession(): { dispose: ReturnType<typeof vi.fn> } {
  return { dispose: vi.fn() };
}

/** Repetitive tool fingerprints — the loop leg's thrash evidence (mirrors stuck-task-detector.test.ts). */
function recordRepetitiveLoopActivity(d: StuckTaskDetector, taskId: string, count = 80): void {
  for (let i = 0; i < count; i++) {
    d.recordActivity(taskId, { toolName: "bash", toolDetail: "pnpm test packages/foo --run" });
  }
}

describe("StuckTaskDetector in-flight generation bracket", () => {
  let store: TaskStore;
  let detector: StuckTaskDetector;

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    store = createMockStore({ taskStuckTimeoutMs: TIMEOUT_MS });
    detector = new StuckTaskDetector(store);
  });

  afterEach(() => {
    detector.stop();
    vi.useRealTimers();
  });

  it("an open bracket at 600 s is not scored as inactive inside the ceiling", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBeNull();
  });

  it("an open bracket still trips at the wider ceiling", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(CEILING_MS + 60_000);
    // The stuck request still trips; only its reason label moves off the inactivity misread.
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("inactivity");
  });

  it("without a bracket the plain timeout trips even when the ceiling is passed", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("inactivity");
  });

  it("a caller that passes no ceiling gets pre-RUFU-901 scoring even with a bracket open", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS)).toBe("inactivity");
  });

  it("a thinking delta alone (phase producing) closes the bracket and the plain timeout trips again", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(500_000);
    // One producing delta closes the bracket. Since RUFU-1242 the thinking seam signals via
    // recordLiveness (liveness only); this phase still closes the bracket and is emitted by the
    // text and tool seams - the detector-level contract below is unchanged.
    detector.recordActivity(KEY, { phase: "producing" });
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("inactivity");
  });

  it("recordProgress clears the bracket", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(300_000);
    detector.recordProgress(KEY);
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    // If the bracket survived, inactivityMs (601 s) would sit under the 900 s ceiling and nothing would fire.
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("inactivity");
  });

  it("endVerification clears the bracket", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(100_000);
    detector.beginVerification(KEY, TIMEOUT_MS);
    detector.endVerification(KEY);
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("inactivity");
  });

  it("resume() clears the bracket after a paused interval", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(100_000);
    detector.pause();
    detector.resume();
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("inactivity");
  });

  it("re-tracking clears the bracket (a fresh session is a fresh generation)", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(100_000);
    detector.untrackTask(KEY);
    detector.trackTask(KEY, createMockSession(), "FN-901");
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("inactivity");
  });

  it("iterative tool evidence is still classified as a loop with the bracket open", () => {
    detector.trackTask(KEY, createMockSession(), "FN-901");
    detector.recordActivity(KEY, { phase: "awaiting-model" });
    vi.advanceTimersByTime(TIMEOUT_MS + 60_000);
    recordRepetitiveLoopActivity(detector, KEY);
    // The loop leg never consults the bracket; a 600 s-old no-progress window with thrash evidence wins.
    expect(detector.classifyStuckReason(KEY, TIMEOUT_MS, CEILING_MS)).toBe("loop");
  });
});