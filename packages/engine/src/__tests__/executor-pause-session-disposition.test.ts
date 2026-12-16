// -nocheck
/*
FNXC:ExecutorPauseLifecycle 2026-11-23-12:34:
RUFU-966 in-session pause disposition suite.

`executor-prompt.test.ts` was quarantined whole (RUFU-477) because eight pause/lifecycle cases still
assert that the executor calls `moveTask(id, "todo", ...)` when a task is paused mid-session. That
contract no longer exists and nothing replaced it at the executor seam:

- FN-5256 (cf0101be7c) replaced the synchronous move in the `task:updated` pause arm with
  `await awaitAbortInFlightTaskWork(id, "task paused")` (wire-executor-lifecycle.ts), which disposes
  every active surface and RETURNS — it authors no lane write.
- FN-312 / LifecycleContainment 2026-09-07-17:45 (8a0a25ef5e) removed the graceful-exit move in
  `run-implementation.ts`; a settled engine pause abort now logs
  "Execution interrupted — session state preserved for in-place resume" and stays in place.
- The sink's wip-lane arm (`handle-graph-failure.ts`, "Workflow graph run ended while task is paused
  — pause state preserved") likewise authors no move for a card still in the execution lane.

So the honest disposition for a mid-session pause is: session disposed, no `status:"failed"` write, no
handoff to the review lane, and the card PRESERVED in its current lifecycle role. The pre-move cases
were never re-authored, so the in-session pause teardown at the executor's own event seam and through
`execute()` carried no coverage — the register's own warning: "a suite whose pause cases were simply
deleted without replacement would leave the in-session pause teardown with no coverage at all."
This suite is that replacement. It asserts today's invariants at the layer that owns them, and names
the owners of every disposition it does NOT re-assert:
  - `executor-paused-abort-todo-benign.test.ts` drives `handleGraphFailure` directly and owns the
    sink's todo-benign and failed-park arms. This suite never calls that function; it only names it.
  - `executor-stuck-requeue-preserve-progress.test.ts` drives `runImplementation` directly and owns
    the graceful engine-pause-ABORT (stuck-loop) WIP-preserve branch. This suite reaches the
    lifecycle-containment branch only through `execute()`, the higher entry point.
  - `scheduler-paused-dispatch-refusal.test.ts` owns the dispatch-refusal seam; this suite never
    dispatches, so it never conflicts.

Anti-appeasement note: no timeout was widened, no retry added, no fixed `setTimeout` wait introduced.
Every negative-outcome assertion ("no move", "no failed write") is made after an AWAITED completion —
either `store._triggerAsync` (awaits the async listener to settle) or `await executor.execute(...)` —
never after the fire-and-forget `store._trigger` that made the original file load-sensitive. The only
fire-and-forget `_trigger` retained is the UNPAUSE event in the rapid-pause case, whose assertion
("exactly one prompt, no duplicate run") holds regardless of that event's timing because the
per-task execution lock is held until `execute()` returns. The global-pause cases add a second
isolation device: every one of their assertions sits between an awaited `settings:updated` and the
release of a two-party barrier that the parked prompts are still sitting on, so the sweep is the only
actor that can have acted and no post-settle disposition can leak into the verdict.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { executingTaskLock } from "../agents/active-session-registry.js";
import { executorLog } from "../logger.js";
import {
  createMockStore,
  createWorkflowRoutingAgentStore,
  mockedCreateFnAgent,
  resetExecutorMocks,
} from "./executor-test-helpers.js";

/*
FNXC:EngineTests 2026-11-23-12:34 (RUFU-966):
Every execute()-driven case here must carry a role-pool routing agentStore or the graph suspends at
triage before any implementation session opens (FN-8764/FN-8821), leaving the pause seam unexercised.
*/
function createRoutingExecutor(store: any, rootDir = "/tmp/test", options: any = {}) {
  return new TaskExecutor(store, rootDir, {
    agentStore: createWorkflowRoutingAgentStore(store).agentStore,
    ...options,
  });
}

/*
FNXC:EngineTests 2026-11-23-12:34 (RUFU-966):
Execution ownership (executingTaskLock, processWideGraphRouting) is process-wide in production. A
pause/unpause event fired mid-`execute()` could leave a real graph run in flight past the case's own
end; drain it before the next case measures its dispatch. Without this the suite reads as flaky for
reasons unrelated to the pause behavior under test.

Measured on this suite: the set is already empty at every teardown (13/13 reads of `size=0`), because
every case ends on an awaited completion. The wait below is therefore defensive, not synchronizing —
and it is written as `vi.waitFor` on the real condition (AGENTS.md FN-5048: no fixed sleep) rather
than the hand-rolled `setTimeout` poll the quarantined file used. If a future case does leak a run,
this drains it; if the condition never settles, the explicit clears still run, so a leak can never
wed the suite — it just gets reported to the next case, which is the honest failure direction.
*/
const processWideGraphRouting = () =>
  (TaskExecutor as unknown as { processWideGraphRouting: Set<string> }).processWideGraphRouting;

async function settleLeakedBackgroundRuns(): Promise<void> {
  await vi
    .waitFor(() => {
      if (processWideGraphRouting().size > 0) throw new Error("a graph run is still in flight");
    })
    .catch(() => {
      /* Bounded and deliberately swallowed: the unconditional clears below are the actual isolation
         guarantee, so a still-draining run must not fail an unrelated case's teardown. */
    });
  processWideGraphRouting().clear();
  executingTaskLock._clearForTest();
}

/* Read every row the executor wrote, so a negative ("no failed write") is checked against all of them. */
function writtenPatches(store: ReturnType<typeof createMockStore>): Record<string, unknown>[] {
  return store.updateTask.mock.calls.map((call: unknown[]) => (call[1] ?? {}) as Record<string, unknown>);
}

function logText(store: ReturnType<typeof createMockStore>): string {
  return store.logEntry.mock.calls.map((call: unknown[]) => String(call[1])).join("\n");
}

/* A minimal task event payload; the pause listener reads only `id`, `paused`, and `column`. */
function pauseEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "FN-001",
    title: "Pause teardown",
    description: "RUFU-966",
    column: "in-progress",
    paused: true,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  };
}

/* A task literal for execute(); the graph re-reads the row, so the worktree lives on the store row. */
function executeTask(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    title: "Execute pause",
    description: "RUFU-966",
    column: "in-progress",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-23T00:00:00.000Z",
    updatedAt: "2026-11-23T00:00:00.000Z",
    ...overrides,
  } as any;
}

describe("TaskExecutor in-session pause teardown at the event seam", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });
  afterEach(settleLeakedBackgroundRuns);

  it("disposes the in-flight agent session and preserves the lane, authoring no move and no failed write", async () => {
    const store = createMockStore();
    const dispose = vi.fn();
    const abort = vi.fn().mockResolvedValue(undefined);
    const executor = createRoutingExecutor(store);
    (executor as any).activeSessions.set("FN-001", { session: { dispose, abort } });

    // Awaited seam: drives the real `task:updated` pause arm through awaitAbortInFlightTaskWork.
    await store._triggerAsync("task:updated", pauseEvent());

    // Disposal happened, and the surface was reaped from the active-session map.
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(abort).toHaveBeenCalledTimes(1);
    expect((executor as any).activeSessions.has("FN-001")).toBe(false);
    // Provenance the sink's classifiers depend on: an engine abort, never an operator hard-cancel.
    expect((executor as any).pausedAbortProvenance.get("FN-001")).toBe("engine-abort");
    // The surviving breadcrumb that the pre-move cases lost: the teardown names its source.
    expect(logText(store)).toContain("Pause abort marked: provenance=engine-abort source=abort-in-flight:task paused");
    expect(logText(store)).toContain("Pause abort cleanup completed: reason=task paused");
    // The moved contract this suite deliberately does NOT restore: the pause arm authores NO move.
    expect(store.moveTask).not.toHaveBeenCalled();
    // Nor a failure write — a pause is not a failure.
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });

  it("reaps a step-executor surface on pause without moving or failing", async () => {
    const store = createMockStore();
    const terminateAllSessions = vi.fn().mockResolvedValue(undefined);
    const executor = createRoutingExecutor(store);
    (executor as any).activeStepExecutors.set("FN-001", { terminateAllSessions });

    await store._triggerAsync("task:updated", pauseEvent());

    expect(terminateAllSessions).toHaveBeenCalledTimes(1);
    expect((executor as any).activeStepExecutors.has("FN-001")).toBe(false);
    expect((executor as any).pausedAbortProvenance.get("FN-001")).toBe("engine-abort");
    expect(logText(store)).toContain("Pause abort cleanup completed: reason=task paused; surfaces=step-session");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });

  it("reaps a workflow-step session surface on pause without moving or failing", async () => {
    const store = createMockStore();
    const dispose = vi.fn();
    const abort = vi.fn().mockResolvedValue(undefined);
    const executor = createRoutingExecutor(store);
    (executor as any).activeWorkflowStepSessions.set("FN-001", { dispose, abort });

    await store._triggerAsync("task:updated", pauseEvent());

    expect(abort).toHaveBeenCalledTimes(1);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect((executor as any).activeWorkflowStepSessions.has("FN-001")).toBe(false);
    expect(logText(store)).toContain("surfaces=workflow-step-session");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });

  it("reaps every surface a card holds at once (agent + workflow-step) in one teardown", async () => {
    const store = createMockStore();
    const sessionDispose = vi.fn();
    const wfDispose = vi.fn();
    const executor = createRoutingExecutor(store);
    (executor as any).activeSessions.set("FN-001", { session: { dispose: sessionDispose, abort: vi.fn().mockResolvedValue(undefined) } });
    (executor as any).activeWorkflowStepSessions.set("FN-001", { dispose: wfDispose, abort: vi.fn().mockResolvedValue(undefined) });

    await store._triggerAsync("task:updated", pauseEvent());

    expect(sessionDispose).toHaveBeenCalledTimes(1);
    expect(wfDispose).toHaveBeenCalledTimes(1);
    expect(logText(store)).toContain("surfaces=agent-session, workflow-step-session");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });

  /*
  FNXC:PausedAbortProvenance 2026-11-23-12:34 (RUFU-966):
  A card paused while NOTHING is in flight must not announce an interruption (KB-PROV's truthfulness
  fix) and must not be moved by the pause listener. This is the honest "no active surface" data state:
  the pause arm's guard requires at least one live surface, so the listener falls through to the
  unpause/orphan path (which a still-paused card does not match) and writes nothing.
  */
  it("says nothing and moves nothing when the paused task has no active surface", async () => {
    const store = createMockStore();
    const executor = createRoutingExecutor(store);

    await store._triggerAsync("task:updated", pauseEvent());

    // No breadcrumb at all — there was nothing to abort.
    expect(logText(store)).not.toContain("Pause abort marked");
    expect(logText(store)).not.toContain("Pause abort cleanup completed");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });
});

describe("TaskExecutor pause teardown reached through execute()", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });
  afterEach(settleLeakedBackgroundRuns);

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-23-12:34 (RUFU-966):
  Reproduces the quarantined "terminates agent and moves task to todo when paused during execution"
  case at today's seam. The agent throws AFTER the pause registers (a genuine pause abort, not an
  execution failure), so the run must not be parked failed and must not be handed to review; the card
  is preserved in its execution lane for an in-place resume (FN-312 lifecycle containment). The
  pre-move assertion `moveTask(id, "todo", {})` is exactly what production no longer authors, so this
  case asserts its ABSENCE plus the surviving in-place breadcrumb.
  */
  it("terminates an agent that throws after a mid-session pause without failing it or handing it off", async () => {
    const store = createMockStore();
    const dispose = vi.fn();

    mockedCreateFnAgent.mockImplementation(async () => ({
      session: {
        prompt: vi.fn().mockImplementation(async () => {
          // Awaited so the pause provenance is claimed synchronously BEFORE this prompt throws.
          await store._triggerAsync("task:updated", pauseEvent());
          throw new Error("Session terminated");
        }),
        dispose,
      },
    } as any));
    store._setRow("FN-001", { worktree: "/tmp/test/.fusion/worktrees/fn-001", branch: "fusion/fn-001", baseCommitSha: "abc123" });

    const executor = createRoutingExecutor(store);
    await executor.execute(
      executeTask("FN-001", { worktree: "/tmp/test/.fusion/worktrees/fn-001", branch: "fusion/fn-001", baseCommitSha: "abc123" }),
    );

    expect(dispose).toHaveBeenCalled();
    // The pause-abort breadcrumb the pre-move cases dropped.
    expect(logText(store)).toContain("source=abort-in-flight:task paused");
    expect(logText(store)).toContain("session state preserved for in-place resume");
    // Not failed, and not handed to review — the run aborted on the operator's pause, not on an error.
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-001", "in-review");
  });

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-23-12:34 (RUFU-966):
  Reproduces "does not move to in-review when paused during execution (graceful session end)" and the
  FN-827 no-stranding regression together. Today's real disposition for BOTH is the same lifecycle-
  containment branch: the card stays in its execution lane (it is NOT stranded and NOT moved), the
  session is disposed, and the run is not marked failed. The pre-move assertions `moveTask(id, "todo",
  { preserveResumeState: true })` and the FN-827 `moveTask(id, "todo", ...)` are the removed behavior;
  the surviving in-place breadcrumb replaces them.
  */
  it("preserves a gracefully ended paused session in place: no review handoff, no stranding, no failed write", async () => {
    const store = createMockStore();
    const dispose = vi.fn();

    mockedCreateFnAgent.mockImplementation(async () => ({
      session: {
        prompt: vi.fn().mockImplementation(async () => {
          // Session ends gracefully (no throw) after the pause registers — the graceful teardown shape.
          await store._triggerAsync("task:updated", pauseEvent({ id: "FN-805" }));
        }),
        dispose,
      },
    } as any));
    store._setRow("FN-805", { worktree: "/tmp/test/.fusion/worktrees/fn-805", branch: "fusion/fn-805", baseCommitSha: "abc123" });
    const stuckTaskDetector = { trackTask: vi.fn(), untrackTask: vi.fn(), recordActivity: vi.fn(), recordLiveness: vi.fn() } as any;

    const executor = createRoutingExecutor(store, "/tmp/test", { stuckTaskDetector });
    await executor.execute(
      executeTask("FN-805", { worktree: "/tmp/test/.fusion/worktrees/fn-805", branch: "fusion/fn-805", baseCommitSha: "abc123" }),
    );

    // Disposed once, and untracked so a paused card is not left watched by the stuck detector.
    expect(dispose).toHaveBeenCalled();
    expect(stuckTaskDetector.untrackTask).toHaveBeenCalledWith("FN-805");
    // Not handed to review and not moved backward — preserved in place for in-place resume.
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-805", "in-review");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(logText(store)).toContain("session state preserved for in-place resume");
    // The FN-827 intent, restated as today's truth: the card is not parked as a failure.
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-23-12:34 (RUFU-966):
  Reproduces "preserves sessionFile when task is paused (graceful exit)". The move-to-todo half of the
  original case is the removed behavior; the surviving half — pause must never NULL out the persisted
  sessionFile, because that is what makes an in-place resume possible — still holds and is asserted.
  */
  it("never clears the persisted sessionFile on pause", async () => {
    const store = createMockStore();
    const sessionFilePath = "/tmp/sessions/session_456.jsonl";

    mockedCreateFnAgent.mockImplementation(async () => ({
      session: {
        prompt: vi.fn().mockImplementation(async () => {
          await store._triggerAsync("task:updated", pauseEvent());
        }),
        dispose: vi.fn(),
      },
      sessionFile: sessionFilePath,
    } as any));
    store._setRow("FN-001", { sessionFile: sessionFilePath, worktree: "/tmp/test/.fusion/worktrees/fn-001", branch: "fusion/fn-001", baseCommitSha: "abc123" });

    const executor = createRoutingExecutor(store);
    await executor.execute(
      executeTask("FN-001", { sessionFile: sessionFilePath, worktree: "/tmp/test/.fusion/worktrees/fn-001", branch: "fusion/fn-001", baseCommitSha: "abc123" }),
    );

    const clearedSessionFile = writtenPatches(store).filter((p) => p.sessionFile === null);
    expect(clearedSessionFile.length).toBe(0);
  });

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-23-12:34 (RUFU-966):
  Reproduces "handles rapid pause then unpause without duplicate executor runs". The pause is awaited
  (so its teardown is deterministic); the rapid UNPAUSE stays fire-and-forget because the assertion it
  feeds ("exactly one prompt") is guaranteed by the per-task execution lock being held until execute()
  returns, not by the unpause event's timing. The pre-move `todoCalls.length === 1` is the removed
  behavior; the surviving invariants (one prompt, no duplicate run, exactly one teardown) are asserted.
  */
  it("produces exactly one prompt and one teardown across a rapid pause then unpause", async () => {
    const store = createMockStore();
    const dispose = vi.fn();
    let promptCallCount = 0;

    mockedCreateFnAgent.mockImplementation(async (opts: any) => {
      const isImplementation = (opts.customTools ?? []).some((tool: any) => tool.name === "fn_task_done");
      if (!isImplementation) return { session: { dispose: vi.fn() } } as any;
      return {
        session: {
          prompt: vi.fn().mockImplementation(async () => {
            promptCallCount++;
            await store._triggerAsync("task:updated", pauseEvent());
            store._trigger("task:updated", pauseEvent({ paused: undefined }));
          }),
          dispose,
        },
      } as any;
    });
    store._setRow("FN-001", { worktree: "/tmp/test/.fusion/worktrees/fn-001", branch: "fusion/fn-001", baseCommitSha: "abc123" });

    const executor = createRoutingExecutor(store);
    await executor.execute(
      executeTask("FN-001", { worktree: "/tmp/test/.fusion/worktrees/fn-001", branch: "fusion/fn-001", baseCommitSha: "abc123" }),
    );

    // The session prompt ran exactly once — the pause disposed it, and the rapid unpause did not
    // open a second concurrent execution while the first still held the per-task lock.
    expect(promptCallCount).toBe(1);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });
});

describe("TaskExecutor pause listener guard (step-session teardown failure)", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });
  afterEach(settleLeakedBackgroundRuns);

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-23-12:34 (RUFU-966):
  Reproduces "catches and logs errors from async task:updated operations" at today's severity and
  arity. FN-5256 moved the per-surface teardown into awaitAbortInFlightTaskWork's promiseFromSignal,
  which downgraded the step-session failure from `executorLog.error(taskId, err)` (two args) to a
  single interpolated `executorLog.warn` string: `Failed to terminate step sessions for <id>: <err>`.
  The pre-quarantine case asserted the old `.error(id, err)` shape; the surviving guard is that a
  rejecting terminateAllSessions (a) still runs once, (b) never rejects the awaited listener, and (c)
  is reported once through the single-string warn lane — never a thrown rejection and never a move.
  */
  it("swallows a rejecting step-session teardown, resolves the listener, and warns with a single string", async () => {
    const store = createMockStore();
    const terminateError = new Error("terminate failed");
    const terminateAllSessions = vi.fn().mockRejectedValue(terminateError);
    const executor = createRoutingExecutor(store);
    (executor as any).activeStepExecutors.set("FN-001", { terminateAllSessions });

    // The awaited seam must RESOLVE (the failure is contained), not reject the listener.
    await expect(store._triggerAsync("task:updated", pauseEvent())).resolves.not.toThrow();

    expect(terminateAllSessions).toHaveBeenCalledTimes(1);
    // Today's severity + arity: one warn call, a single interpolated string carrying the id and error.
    const warnStrings = (executorLog.warn as ReturnType<typeof vi.fn>).mock.calls.map((c: unknown[]) => c[0]);
    expect(warnStrings.some((s) => typeof s === "string" && s.includes("Failed to terminate step sessions for FN-001:"))).toBe(true);
    // And it still did not move or fail the card — containment survived the teardown failure.
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });
});

describe("TaskExecutor global pause (settings:updated false -> true)", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });
  afterEach(settleLeakedBackgroundRuns);

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-23-12:34 (RUFU-966):
  The global-pause listener sweeps every active-surface map in one pass. This drives the listener
  directly (via the awaited settings:updated seam) so each surface's disposal is asserted without a
  graph run in the way. The old case then asserted a move to todo/in-review; the listener authors no
  move — it disposes, marks `global-pause` provenance, untracks the stuck detector, and clears the
  per-task recovery maps. `executor-paused-abort-todo-benign.test.ts` owns the sink's move arms; this
  case owns the sweep.
  */
  it("sweeps every surface map, untracks the stuck detector, and authors no move or failed write", async () => {
    const store = createMockStore();
    const agentDispose = vi.fn();
    const stepTerminate = vi.fn().mockResolvedValue(undefined);
    const wfDispose = vi.fn();
    const configuredAbort = vi.fn();
    const stuckTaskDetector = { trackTask: vi.fn(), untrackTask: vi.fn(), recordActivity: vi.fn(), recordLiveness: vi.fn() } as any;
    const executor = createRoutingExecutor(store, "/tmp/test", { stuckTaskDetector });

    (executor as any).activeSessions.set("FN-001", { session: { dispose: agentDispose, abort: vi.fn().mockResolvedValue(undefined) } });
    (executor as any).activeStepExecutors.set("FN-001", { terminateAllSessions: stepTerminate });
    (executor as any).activeWorkflowStepSessions.set("FN-001", { dispose: wfDispose, abort: vi.fn().mockResolvedValue(undefined) });
    (executor as any).activeConfiguredCommandControllers.set("FN-001", [{ abort: configuredAbort }]);

    await store._triggerAsync("settings:updated", { settings: { globalPause: true }, previous: { globalPause: false } });

    // Every surface for the card is reaped.
    expect(agentDispose).toHaveBeenCalledTimes(1);
    expect(stepTerminate).toHaveBeenCalledTimes(1);
    expect(wfDispose).toHaveBeenCalledTimes(1);
    expect(configuredAbort).toHaveBeenCalledTimes(1);
    // The stuck detector ends untracked for the paused task.
    expect(stuckTaskDetector.untrackTask).toHaveBeenCalledWith("FN-001");
    // Provenance names the global-pause origin, not a hard-cancel.
    expect((executor as any).pausedAbortProvenance.get("FN-001")).toBe("global-pause");
    // The listener authors no lane write and no failure.
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(store).some((p) => p.status === "failed")).toBe(false);
  });

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-30-09:31 (RUFU-966):
  Rig for the two execute()-driven global-pause cases. Both implementation sessions park on a two-party
  barrier, so after an awaited `settings:updated` the sweep has certainly run and NO run has settled — the
  only window in which "the sweep authored no lane write" is a fact rather than a race. Gating is on the
  IMPLEMENTATION session identity (the fn_task_done-bearing session), because a coding task opens several
  graph agent sessions and a raw createFnAgent count cannot tell a review session from an implementation
  one. Each card needs its own pinned worktree on the ROW (the graph re-reads the card): two tasks given
  the same deterministic name make the second die on a foreign-path guard before it ever reaches pause.
  */
  function createGlobalPauseRig(ids: string[]) {
    const store = createMockStore();
    const disposals = ids.map(() => vi.fn());
    let releaseBarrier: () => void = () => {};
    const barrier = new Promise<void>((resolve) => { releaseBarrier = resolve; });
    let opened = 0;

    mockedCreateFnAgent.mockImplementation(async (opts: any) => {
      const isImplementation = (opts.customTools ?? []).some((tool: any) => tool.name === "fn_task_done");
      if (!isImplementation) return { session: { dispose: vi.fn() } } as any;
      const dispose = disposals[Math.min(opened, ids.length - 1)];
      opened++;
      return {
        session: {
          prompt: vi.fn().mockImplementation(async () => {
            await barrier;
            throw new Error("Session terminated");
          }),
          dispose,
        },
      } as any;
    });

    const stuckTaskDetector = { trackTask: vi.fn(), untrackTask: vi.fn(), recordActivity: vi.fn(), recordLiveness: vi.fn() } as any;
    const executor = createRoutingExecutor(store, "/tmp/test", { stuckTaskDetector });
    const runs = ids.map((id, index) => {
      const worktree = `/tmp/test/.fusion/worktrees/wt-${index}`;
      const branch = `fusion/${id.toLowerCase()}`;
      store._setRow(id, { worktree, branch, baseCommitSha: "abc123" });
      return executor.execute(executeTask(id, { worktree, branch, baseCommitSha: "abc123" }));
    });

    /*
    No bound is stated on purpose: this is vi.waitFor's own default poll on a CONDITION (every card's
    implementation session exists), not a widened per-test timeout, and it settles the moment they do.
    */
    const waitUntilAllInFlight = () => vi.waitFor(() => {
      if (opened < ids.length) throw new Error("waiting for implementation sessions to be in flight");
    });

    return {
      store,
      executor,
      disposals,
      stuckTaskDetector,
      releaseBarrier,
      settle: () => Promise.all(runs),
      waitUntilAllInFlight,
    };
  }

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-30-09:31 (RUFU-966):
  Restates "disposes all active sessions when settings:updated fires with globalPause: true". Every
  assertion sits between the awaited sweep and the barrier release, so the sweep is the only possible
  disposer: the prompts have not returned or thrown, therefore no run teardown has had a chance to
  dispose anything. The retired case's other half — both cards moved to todo/in-review — is the removed
  behavior and is asserted NOWHERE here; the sweep's own bookkeeping is what survives.
  */
  it("disposes both genuinely-in-flight implementation sessions and marks global-pause provenance", async () => {
    const rig = createGlobalPauseRig(["FN-001", "FN-002"]);
    await rig.waitUntilAllInFlight();

    await rig.store._triggerAsync("settings:updated", { settings: { globalPause: true }, previous: { globalPause: false } });

    // Disposal is exactly one per session — not zero (no sweep) and not two (a double sweep).
    expect(rig.disposals[0]).toHaveBeenCalledTimes(1);
    expect(rig.disposals[1]).toHaveBeenCalledTimes(1);
    /*
    The sweep releases the stuck-session watchdog for the card whose agent session it aborts. Scope of the
    claim, established by mutation rather than assumption: deleting every `stuckTaskDetector.untrackTask`
    call in the pause sweep turns this case red, so within this window the call IS the sweep's — no prompt
    has returned or thrown, so neither `run-implementation.ts` nor the failure sink (the other two owners
    of that call) has reached it. Deleting only the agent-session loop's own call leaves the suite green,
    so this asserts sweep-level attribution and NOT that a particular loop made the call. Do not read it
    as loop-level coverage.
    The sweep deliberately does NOT drop its `activeSessions` entry; the run's teardown unregisters when
    the aborted prompt settles, so asserting a clear there would claim a write production never makes.
    */
    expect(rig.stuckTaskDetector.untrackTask).toHaveBeenCalledWith("FN-001");
    expect(rig.stuckTaskDetector.untrackTask).toHaveBeenCalledWith("FN-002");
    // Provenance names the global-pause origin, which is what keeps the abort out of the failed-park class.
    expect((rig.executor as any).pausedAbortProvenance.get("FN-001")).toBe("global-pause");
    expect((rig.executor as any).pausedAbortProvenance.get("FN-002")).toBe("global-pause");

    rig.releaseBarrier();
    await rig.settle();
  });

  /*
  FNXC:ExecutorPauseLifecycle 2026-11-30-09:31 (RUFU-966):
  Restates "moves paused tasks to todo (not marked as failed)" as the half that is still true, and is
  explicit about the half that is not assertable here. The sweep authors no lane write and no status
  write, measured while the card's run is provably still parked at its barrier. What the run does AFTER
  it settles is the failure sink's disposition and it is timing-dependent for a globally-paused card —
  two probes of this rig shape settled with no write at all while a third wrote `todo` plus
  `status:"failed"` — so asserting it here would bake a race into a guard. `executor-paused-abort-todo-
  benign.test.ts` owns the sink's todo-benign and failed-park arms and drives them directly; asserting a
  post-settle outcome there would duplicate its ownership with a weaker instrument. A globally-paused card
  is also not a task-level pause (`isTaskPaused` reads the card's own `paused` flag), so nothing here may
  claim the in-place-resume preservation that a per-task pause earns.
  */
  it("authors no lane write and no status write of its own", async () => {
    const rig = createGlobalPauseRig(["FN-001"]);
    await rig.waitUntilAllInFlight();

    await rig.store._triggerAsync("settings:updated", { settings: { globalPause: true }, previous: { globalPause: false } });

    // Nothing has settled yet, so any lane or status write at this instant could only be the sweep's.
    // The patch filter is scoped to the two lifecycle fields rather than to "no write at all": a run in
    // flight legitimately writes bookkeeping (e.g. `toolFailureDetectorLogCursor`) before it pauses.
    expect(rig.store.moveTask).not.toHaveBeenCalled();
    expect(writtenPatches(rig.store).filter((p) => p.status !== undefined || p.column !== undefined)).toEqual([]);
    expect(rig.disposals[0]).toHaveBeenCalledTimes(1);

    rig.releaseBarrier();
    await rig.settle();
  });
});
