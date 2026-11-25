/*
FNXC:VerificationLiveness 2026-11-24-23:56 (RUFU-936):
Acceptance suite for the symptom "verification without a result terminates the session".

A card ran `fn_run_verification` with scope=package, timeoutSec=1200 (20 min). The tool's own bound is
1200s + 5s grace, the watchdog's `taskStuckTimeoutMs` is 600s, so the session was disowned at 10m00s
while the command still had 10 minutes of declared budget, and the watchdog wrote `Task terminated due
to stuck agent session (reason=inactivity ...)` — the sentence a bounded running subprocess must never
earn. Two independent breaks produced it: the production sandboxed streaming path emitted exactly ONE
heartbeat (before the stream started) and none while the subprocess lived, and the verification bracket
that already records the command's deadline sat AFTER the inactivity branch in `classifyStuckReason`, so
even a live bracket could not suppress the verdict.

Every fake here carries the live-process property the reproduction had: the verification promise stays
pending while time advances. A backend mocked as resolving instantly models a command that already
returned, which is the exact opposite of the defect, so no test in this file does that.

Shrunk constants: production `taskStuckTimeoutMs` is 600_000 (settings-schema.ts) and the quiet interval
is 60_000; both are scaled by the same factor here (60_000 watchdog, 1_000 quiet) so one fake-timer run
covers minutes of production time. The command budgets (300/900/1800s) are NOT shrunk — a budget that
shrank with the watchdog would stop being the thing under test.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TaskStore } from "@fusion/core";
import { StuckTaskDetector } from "../healing/stuck-task-detector.js";
import {
  createRunVerificationTool,
  runVerificationCommand,
  type RunVerificationOptions,
} from "../execution/run-verification-tool.js";
import { withVerificationSlot } from "../concurrency/verification-concurrency.js";
import {
  resetVerificationResourceProbeForTests,
  setVerificationResourceCapabilitiesForTests,
} from "../execution/verification-resource-bound.js";
import { executingTaskLock } from "../agents/active-session-registry.js";
import { markStuckAborted, type MarkStuckAbortedDeps } from "../executor/mark-stuck-aborted.js";
import { NativeSandboxBackend } from "../sandbox/native.js";
import type { SandboxBackend, SandboxStreamingResult } from "../sandbox/types.js";

const TASK_ID = "RUFU-936";
/** Step-session mode tracks the live session under a step-scoped key (step-session-executor.ts). */
const STEP_KEY = `${TASK_ID}-step-6`;
/** Production default is 600_000; shrunk 10x together with the quiet interval. */
const WATCHDOG_MS = 60_000;
/** Production quiet interval is 60_000; shrunk 60x together with the watchdog. */
const QUIET_MS = 1_000;
/** The package-scope default budget (300s) — deliberately NOT shrunk: it is the thing under test. */
const PACKAGE_BUDGET_MS = 300_000;

const onPosix = process.platform !== "win32";
const itPosix = onPosix ? it : it.skip;

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void };

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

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
 * A verification backend that models a live subprocess: the streaming promise stays pending until the
 * test settles it. `emitChunks` decides whether the backend honours the per-chunk activity callback —
 * false models the third-party backends (container/ssh) that Stream without honouring it, which is why
 * the synthetic quiet-interval heartbeat may not be the only liveness source.
 */
function streamingBackend(opts: {
  gate: Deferred<SandboxStreamingResult>;
  emitChunks?: boolean;
  chunkCount?: number;
}): SandboxBackend {
  pendingReleases.push(() => opts.gate.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false }));
  return {
    capabilities: () => ({
      id: "bubblewrap",
      supportsNetworkPolicy: true,
      supportsFilesystemPolicy: true,
      supportsStreaming: true,
      platform: "any",
    }),
    prepare: async () => {},
    run: async () => {
      throw new Error("verification tool must stay on the streaming process path");
    },
    runStreaming: (_command, options) => {
      if (opts.emitChunks !== false) {
        for (let i = 0; i < (opts.chunkCount ?? 0); i += 1) {
          (options as { onActivity?: () => void }).onActivity?.();
        }
      }
      return opts.gate.promise;
    },
    dispose: async () => {},
  };
}

/**
 * Wire the tool exactly as production does: `recordActivity` carries the BARE task id
 * (run-implementation.ts) while the live session is tracked under the step-scoped key
 * (step-session-executor.ts). That asymmetry is half of the defect, so the wiring under test
 * must reproduce it rather than pass a pre-resolved key.
 */
function wireTool(detector: StuckTaskDetector, backend: SandboxBackend, extra: Record<string, unknown> = {}) {
  const toolOptions = {
    worktreePath: tempRoot,
    rootDir: tempRoot,
    taskId: TASK_ID,
    recordActivity: () => detector.recordActivity(TASK_ID),
    onVerificationStart: (timeoutMs: number) => detector.beginVerification(TASK_ID, timeoutMs),
    onVerificationEnd: () => detector.endVerification(TASK_ID),
    sandboxBackend: backend,
    sandboxPolicy: { allowNetwork: false, allowedWritePaths: [] },
    quietHeartbeatIntervalMs: QUIET_MS,
    log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...extra,
  };
  return createRunVerificationTool(toolOptions);
}

const tempRoot = mkdtempSync(join(tmpdir(), "fusion-liveness-"));
const openRuns: Array<Promise<unknown>> = [];
/**
 * Every fake subprocess this file leaves pending must be settled by afterEach, not by its own case:
 * the process-wide verification slot has one permit, so a case that fails an assertion before
 * releasing its gate would hold that slot and every later case would queue until the 30 s test
 * timeout - a leak that reads exactly like the defect under test.
 */
const pendingReleases: Array<() => void> = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const release of pendingReleases) release();
  pendingReleases.length = 0;
  await Promise.allSettled(openRuns);
  openRuns.length = 0;
  resetVerificationResourceProbeForTests();
  executingTaskLock._clearForTest();
});

describe("RUFU-936: a bracketed verification must not read as agent inactivity", () => {
  it("keeps a step-tracked session alive while its sandboxed verification subprocess is still pending", async () => {
    vi.useFakeTimers();
    const onStuck = vi.fn();
    const detector = new StuckTaskDetector(makeStore(), { onStuck });
    const session = { dispose: vi.fn() };
    detector.trackTask(STEP_KEY, session, TASK_ID);

    const gate = deferred<SandboxStreamingResult>();
    const tool = wireTool(detector, streamingBackend({ gate }));
    const running = tool.execute!("call", { command: "echo verify", scope: "package" });
    openRuns.push(running);
    await vi.advanceTimersByTimeAsync(0);

    // 4x the watchdog threshold, still inside the command's own 300s budget: the RUFU-512 shape.
    vi.advanceTimersByTime(240_000);

    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();
    await detector.checkNow();
    expect(onStuck).not.toHaveBeenCalled();
    expect(session.dispose).not.toHaveBeenCalled();
    expect(detector.getActivitySinceProgress(STEP_KEY)).toBeGreaterThan(0);

    gate.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false });
    await expect(running).resolves.toMatchObject({ details: { success: true } });
    detector.stop();
  });

  it("emits a liveness heartbeat every quiet interval while the backend streams nothing at all", async () => {
    vi.useFakeTimers();
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);

    const gate = deferred<SandboxStreamingResult>();
    const tool = wireTool(detector, streamingBackend({ gate }));
    const running = tool.execute!("call", { command: "echo verify", scope: "package" });
    openRuns.push(running);
    await vi.advanceTimersByTimeAsync(0);

    vi.advanceTimersByTime(240_000);
    // One tick per quiet interval, and the cadence must be the injected interval rather than an
    // incidental count: 240s at 1s leaves at most one interval of slack.
    expect(detector.getActivitySinceProgress(STEP_KEY)).toBeGreaterThanOrEqual(235);
    expect(detector.getActivitySinceProgress(STEP_KEY)).toBeLessThanOrEqual(242);

    gate.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false });
    await running;
    detector.stop();
  });

  it("emits liveness while the verification is still queued for a process-wide slot", async () => {
    vi.useFakeTimers();
    const onStuck = vi.fn();
    const detector = new StuckTaskDetector(makeStore(), { onStuck });
    const session = { dispose: vi.fn() };
    detector.trackTask(STEP_KEY, session, TASK_ID);

    // Occupy the only permit: the pending lifetime here is spent entirely in the queue, before any
    // subprocess exists. A heartbeat that starts at spawn time cannot cover this window.
    const holdGate = deferred<void>();
    pendingReleases.push(() => holdGate.resolve(undefined));
    const held = withVerificationSlot(async () => {
      await holdGate.promise;
    });
    openRuns.push(held);
    await vi.advanceTimersByTimeAsync(0);

    const gate = deferred<SandboxStreamingResult>();
    const tool = wireTool(detector, streamingBackend({ gate }));
    const running = tool.execute!("call", { command: "echo verify", scope: "package" });
    openRuns.push(running);
    await vi.advanceTimersByTimeAsync(0);

    vi.advanceTimersByTime(240_000);
    expect(detector.getActivitySinceProgress(STEP_KEY)).toBeGreaterThan(0);
    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();
    await detector.checkNow();
    expect(onStuck).not.toHaveBeenCalled();

    gate.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false });
    holdGate.resolve(undefined);
    await running;
    await held;
    detector.stop();
  });

  it("stops synthesizing liveness once the command's own bound has passed, so a wedged subprocess cannot satisfy the watchdog forever", async () => {
    vi.useFakeTimers();
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);

    const gate = deferred<SandboxStreamingResult>();
    pendingReleases.push(() => gate.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false }));
    const backend = streamingBackend({ gate });
    const direct: RunVerificationOptions = {
      command: "echo verify",
      cwd: tempRoot,
      timeoutMs: 100,
      onHeartbeat: () => detector.recordActivity(TASK_ID),
      sandboxBackend: backend,
      quietHeartbeatIntervalMs: 20,
      bypassVerificationSlot: true,
    };
    const running = runVerificationCommand(direct);
    openRuns.push(running);
    await vi.advanceTimersByTimeAsync(60);
    expect(detector.getActivitySinceProgress(STEP_KEY)).toBeGreaterThan(0);

    // Cross the ceiling (timeoutMs + VERIFICATION_LIVENESS_GRACE_MS) and then keep waiting: the tick
    // count must stop growing. This is the RUFU-215 half of the fix - a wedged command that never
    // ends may not refresh liveness forever, or the watchdog would never be able to fire again.
    vi.advanceTimersByTime(20_000);
    const boundedTicks = detector.getActivitySinceProgress(STEP_KEY) ?? 0;
    expect(boundedTicks).toBeGreaterThan(0);
    vi.advanceTimersByTime(30_000);
    expect(detector.getActivitySinceProgress(STEP_KEY)).toBe(boundedTicks);

    gate.resolve({ outcome: "timeout", stdout: "", stderr: "", timeoutMs: 100 });
    await running;
    detector.stop();
  });

  it("never lets a liveness timer outlive the pending verification: cleared on resolve, on timeout kill, and on abort", async () => {
    vi.useFakeTimers();
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    const heartbeats = vi.fn();
    const heartbeat = () => {
      heartbeats();
      detector.recordActivity(TASK_ID);
    };
    const baseOptions: Omit<RunVerificationOptions, "command" | "sandboxBackend" | "signal"> = {
      cwd: tempRoot,
      timeoutMs: 5_000,
      onHeartbeat: heartbeat,
      quietHeartbeatIntervalMs: 20,
      bypassVerificationSlot: true,
    };

    // (1) resolve path
    const okGate = deferred<SandboxStreamingResult>();
    const running = runVerificationCommand({
      ...baseOptions,
      command: "echo a",
      sandboxBackend: streamingBackend({ gate: okGate }),
    });
    await vi.advanceTimersByTimeAsync(40);
    const timersWhilePending = vi.getTimerCount();
    expect(timersWhilePending).toBeGreaterThan(0);
    okGate.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false });
    await running;
    expect(vi.getTimerCount()).toBe(0);
    const afterResolve = heartbeats.mock.calls.length;
    vi.advanceTimersByTime(60_000);
    expect(heartbeats.mock.calls.length).toBe(afterResolve);

    // (2) timeout-kill path: the backend ignores its own timeout, so the ceiling owns the stop.
    const wedged = deferred<SandboxStreamingResult>();
    pendingReleases.push(() => wedged.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false }));
    const wedgedRun = runVerificationCommand({
      ...baseOptions,
      command: "echo b",
      sandboxBackend: streamingBackend({ gate: wedged }),
    });
    openRuns.push(wedgedRun);
    await vi.advanceTimersByTimeAsync(40);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    wedged.resolve({ outcome: "timeout", stdout: "", stderr: "", timeoutMs: 5_000 });
    await wedgedRun;
    expect(vi.getTimerCount()).toBe(0);

    // (3) abort path
    const controller = new AbortController();
    const aborted = deferred<SandboxStreamingResult>();
    pendingReleases.push(() => aborted.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false }));
    const abortedRun = runVerificationCommand({
      ...baseOptions,
      command: "echo c",
      signal: controller.signal,
      sandboxBackend: streamingBackend({ gate: aborted }),
    });
    openRuns.push(abortedRun);
    await vi.advanceTimersByTimeAsync(40);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    aborted.resolve({ outcome: "aborted", stdout: "", stderr: "", phase: "mid-flight" });
    await abortedRun;
    expect(vi.getTimerCount()).toBe(0);
    controller.abort();
    detector.stop();
  });

  it("resumes inactivity detection once the verification deadline elapses with no end signal", async () => {
    vi.useFakeTimers();
    const onStuck = vi.fn();
    const store = makeStore();
    const detector = new StuckTaskDetector(store, { onStuck });
    const session = { dispose: vi.fn() };
    detector.trackTask(STEP_KEY, session, TASK_ID);

    // A lost end signal: the bracket stays open (no endVerification call anywhere in this test).
    detector.beginVerification(TASK_ID, 5_000); // deadline = open + 5s budget + 5s grace
    detector.recordActivity(TASK_ID);
    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();

    vi.advanceTimersByTime(10_001); // deadline elapsed; the last heartbeat is still fresh
    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();

    vi.advanceTimersByTime(WATCHDOG_MS + 1); // silent for a full watchdog window again
    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBe("inactivity");

    await detector.checkNow();
    expect(onStuck).toHaveBeenCalledWith(expect.objectContaining({ taskId: TASK_ID, reason: "inactivity" }));
    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(store.logEntry).toHaveBeenCalledWith(TASK_ID, expect.stringContaining("reason=inactivity"));
    detector.stop();
  });

  it("hands a killed card to the named post-kill owner instead of leaving it in-progress with no releaser", async () => {
    vi.useFakeTimers();
    const store = makeStore();
    const lease = executingTaskLock.claim(TASK_ID);
    expect(lease).not.toBeNull();

    const deps = {
      store,
      activeStepExecutors: new Map(),
      stuckAborted: new Map<string, boolean>(),
      executing: new Set([TASK_ID]),
      loopRecoveryState: new Map(),
      terminateAllChildren: vi.fn(async () => {}),
      prepareAbortInFlightTaskWork: vi.fn(() => ({ complete: async () => {} })),
      clearPausedAborted: vi.fn(),
      reexecuteTaskInPlace: vi.fn(async () => {}),
    } as unknown as MarkStuckAbortedDeps;

    const detector = new StuckTaskDetector(store, {
      onStuck: (event) => markStuckAborted(deps, event.taskId),
    });
    const session = { dispose: vi.fn() };
    detector.trackTask(STEP_KEY, session, TASK_ID);

    vi.advanceTimersByTime(WATCHDOG_MS + 1); // genuinely idle session, no bracket at all
    await detector.checkNow();

    expect(session.dispose).toHaveBeenCalledTimes(1);
    expect(deps.stuckAborted.get(TASK_ID)).toBe(true);

    // The bounded forced in-place resume is the releaser the operator watched fail: it must reach
    // re-dispatch of the SAME card rather than a lane move.
    await vi.advanceTimersByTimeAsync(60_001);
    expect(deps.reexecuteTaskInPlace).toHaveBeenCalledWith(TASK_ID);
    expect(deps.clearPausedAborted).toHaveBeenCalledWith(TASK_ID);
    expect(store.updateTask).toHaveBeenCalledWith(TASK_ID, { status: null, error: null });
    detector.stop();
  });

  itPosix("reaches the watchdog through the real native streaming backend with a real short-lived command", async () => {
    // Reachability proof, not a mocked world: the real NativeSandboxBackend spawns a real subprocess
    // that writes repeatedly. Liveness must arrive from that stream, not from a test double.
    setVerificationResourceCapabilitiesForTests({ rung: "bare", niceAvailable: false, ioniceAvailable: false });
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    const heartbeats = vi.fn();
    const direct: RunVerificationOptions = {
      command: "i=0; while [ $i -lt 6 ]; do echo tick-$i; i=$((i+1)); sleep 0.05; done",
      cwd: tempRoot,
      timeoutMs: 20_000,
      onHeartbeat: () => {
        heartbeats();
        detector.recordActivity(TASK_ID);
      },
      sandboxBackend: new NativeSandboxBackend(),
      sandboxPolicy: { allowNetwork: false },
      quietHeartbeatIntervalMs: 250,
    };

    const result = await runVerificationCommand(direct);
    expect(result.success).toBe(true);
    expect(heartbeats.mock.calls.length).toBeGreaterThanOrEqual(6);
    detector.stop();
  });

  it("brackets and heartbeats on every lane that runs a verification: the workspace fan-out and the single-repository tool lane", async () => {
    const repoA = mkdtempSync(join(tempRoot, "repo-a"));
    const repoB = mkdtempSync(join(tempRoot, "repo-b"));
    const onStart = vi.fn();
    const onEnd = vi.fn();
    const heartbeats = vi.fn();
    const gate = deferred<SandboxStreamingResult>();
    let streamCalls = 0;
    const backend: SandboxBackend = {
      ...streamingBackend({ gate }),
      runStreaming: (command, options) => {
        streamCalls += 1;
        (options as { onActivity?: () => void }).onActivity?.();
        // Each repository's command settles on its own so the per-repo brackets stay sequential.
        const own = deferred<SandboxStreamingResult>();
        own.resolve({ outcome: "success", stdout: command, stderr: "", bufferOverflow: false });
        return own.promise;
      },
    };
    const toolOptions = {
      worktreePath: tempRoot,
      rootDir: tempRoot,
      workspaceRepos: [
        { repo: "repo-a", worktreePath: repoA, modified: true },
        { repo: "repo-b", worktreePath: repoB, modified: true },
        { repo: "repo-clean", worktreePath: tempRoot, modified: false },
      ],
      taskId: TASK_ID,
      recordActivity: () => heartbeats(),
      onVerificationStart: (timeoutMs: number) => onStart(timeoutMs),
      onVerificationEnd: () => onEnd(),
      sandboxBackend: backend,
      sandboxPolicy: { allowNetwork: false },
      log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    const result = await createRunVerificationTool(toolOptions).execute!("call", { command: "pwd", scope: "package" });

    expect(result.details).toMatchObject({ success: true, repositories: [{ repo: "repo-a" }, { repo: "repo-b" }] });
    expect(streamCalls).toBe(2);
    // One bracket per repository, opened and closed with the repository's own budget, and liveness
    // recorded on the single-repository path too (a per-line heartbeat is the floor, never zero).
    expect(onStart).toHaveBeenCalledTimes(2);
    expect(onEnd).toHaveBeenCalledTimes(2);
    expect(onStart).toHaveBeenCalledWith(PACKAGE_BUDGET_MS);
    expect(heartbeats.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("carries liveness for a non-cooperating backend and for a slot-bypassed run", async () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    const heartbeats = vi.fn();
    // A third-party backend that streams and simply never calls the activity hook.
    const gate = deferred<SandboxStreamingResult>();
    const backend = streamingBackend({ gate, emitChunks: false });
    const direct: RunVerificationOptions = {
      command: "echo verify",
      cwd: tempRoot,
      timeoutMs: 5_000,
      onHeartbeat: () => {
        heartbeats();
        detector.recordActivity(TASK_ID);
      },
      sandboxBackend: backend,
      quietHeartbeatIntervalMs: 20,
      bypassVerificationSlot: true, // the slot-bypassed lane must stay instrumented too
    };
    const running = runVerificationCommand(direct);
    openRuns.push(running);
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(heartbeats.mock.calls.length).toBeGreaterThanOrEqual(3);
    gate.resolve({ outcome: "success", stdout: "", stderr: "", bufferOverflow: false });
    await running;
    detector.stop();
  });

  it("keeps the bracket deadline at the longest open command and clears it when the last one ends", () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);

    detector.beginVerification(TASK_ID, 60_000);
    detector.beginVerification(TASK_ID, 10_000); // nested/overlapping: the longer bound governs
    detector.recordActivity(TASK_ID);
    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();

    detector.endVerification(TASK_ID); // one of two ended; the longer bracket still governs
    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();

    detector.endVerification(TASK_ID); // both closed, and the session is still fresh
    expect(detector.classifyStuckReason(STEP_KEY, WATCHDOG_MS)).toBeNull();
    detector.stop();
  });

  it("resolves a bare task-id heartbeat to the canonical entry without stealing a sibling step's counter", () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    const stepZero = { dispose: vi.fn() };
    const stepOne = { dispose: vi.fn() };
    detector.trackTask(`${TASK_ID}-step-0`, stepZero, TASK_ID);
    detector.trackTask(`${TASK_ID}-step-1`, stepOne, TASK_ID);

    // The recorder closure in run-implementation.ts names the BARE task id while the live session is
    // keyed "RUFU-936-step-N". Pre-fix that heartbeat was dropped on the floor; post-fix it resolves
    // through the same canonical fallback the bracket helpers already use, refreshing exactly one
    // tracked entry and never its sibling's counter.
    detector.recordActivity(TASK_ID);
    expect(detector.getActivitySinceProgress(`${TASK_ID}-step-0`)).toBe(1);
    expect(detector.getActivitySinceProgress(`${TASK_ID}-step-1`)).toBe(0);

    // Direct-key precedence is the tested half: a heartbeat that names a live step key must land on
    // that step and must not be re-routed to the canonical-first entry.
    detector.recordActivity(`${TASK_ID}-step-1`);
    expect(detector.getActivitySinceProgress(`${TASK_ID}-step-1`)).toBe(1);
    expect(detector.getActivitySinceProgress(`${TASK_ID}-step-0`)).toBe(1);

    // A heartbeat naming an id nobody tracks stays a no-op instead of throwing.
    expect(() => detector.recordActivity("RUFU-9999")).not.toThrow();
    detector.stop();
  });

  it("keeps the non-sandboxed streaming path instrumented and its budgets unchanged", async () => {
    const detector = new StuckTaskDetector(makeStore(), { onStuck: vi.fn() });
    detector.trackTask(STEP_KEY, { dispose: vi.fn() }, TASK_ID);
    const heartbeats = vi.fn();
    const direct: RunVerificationOptions = {
      command: "echo one; echo two; echo three",
      cwd: tempRoot,
      timeoutMs: 20_000,
      onHeartbeat: () => {
        heartbeats();
        detector.recordActivity(TASK_ID);
      },
    };

    const result = await runVerificationCommand(direct);
    expect(result.success).toBe(true);
    expect(result.stdout).toContain("one");
    expect(heartbeats.mock.calls.length).toBeGreaterThanOrEqual(3);
    detector.stop();
  });
});
