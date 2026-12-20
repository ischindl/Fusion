import { describe, expect, it, vi } from "vitest";
import {
  BRANCH_CONFLICT_RECOVERY_EXHAUSTED_PAUSE_REASON,
  STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { createTaskRetryTool } from "../agent-tools.js";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-9317",
    description: "Recover an admitted merge retry",
    dependencies: [],
    column: "in-review",
    steps: [{ id: "step-1", title: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    createdAt: "2026-09-20T00:00:00.000Z",
    updatedAt: "2026-09-20T00:00:00.000Z",
    status: null,
    mergeRetries: 0,
    ...overrides,
  } as Task;
}

function atomicStore(task: Task) {
  return vi.fn(async (_id: string, mutate: (current: Task) => Partial<Task> | null | Promise<Partial<Task> | null>) => {
    const patch = await mutate(task);
    return patch ? { ...task, ...patch } : task;
  });
}

describe("createTaskRetryTool", () => {
  it("keeps a completed status-none review task in review and resets its merge recovery state", async () => {
    const completedReviewTask = task();
    const updateTask = vi.fn().mockResolvedValue(completedReviewTask);
    const logEntry = vi.fn().mockResolvedValue(undefined);
    const moveTask = vi.fn();
    const updateTaskAtomic = atomicStore(completedReviewTask);
    const resetInReviewMergeRetry = vi.fn().mockResolvedValue("reset");
    const store = {
      getTask: vi.fn().mockResolvedValue(completedReviewTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      updateTask,
      updateTaskAtomic,
      logEntry,
      moveTask,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store, { resetInReviewMergeRetry }).execute(
      "run", { id: completedReviewTask.id }, undefined as never, undefined as never, undefined as never,
    );

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("Retried FN-9317 in review");
    expect(resetInReviewMergeRetry).toHaveBeenCalledWith(completedReviewTask);
    expect(updateTaskAtomic).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(logEntry).toHaveBeenCalledWith("FN-9317", expect.stringContaining("in-review merge retry"));
    expect(moveTask).not.toHaveBeenCalled();
  });

  it("re-seeds a failed no-verdict review through the ProjectEngine fence without resetting merge state", async () => {
    const noVerdictTask = task({
      workflowStepResults: [{
        workflowStepId: "code-review",
        status: "failed",
        phase: "pre-merge",
        findings: [{ id: "fn-9372-unfixed-pipeline-smoke", severity: "critical" }],
      }],
    });
    const resetInReviewMergeRetry = vi.fn();
    const rerouteFailedNoVerdictPreMergeReview = vi.fn().mockResolvedValue("rerouted");
    const logEntry = vi.fn().mockResolvedValue(undefined);
    const store = {
      getTask: vi.fn().mockResolvedValue(noVerdictTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      logEntry,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store, {
      resetInReviewMergeRetry,
      rerouteFailedNoVerdictPreMergeReview,
    }).execute("run", { id: noVerdictTask.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("failed review re-seeded");
    expect(rerouteFailedNoVerdictPreMergeReview).toHaveBeenCalledWith(noVerdictTask);
    expect(resetInReviewMergeRetry).not.toHaveBeenCalled();
    expect(logEntry).toHaveBeenCalledWith(noVerdictTask.id, expect.stringContaining("failed no-verdict"));
  });

  it("refuses a no-verdict retry when ProjectEngine observes a selection race before queue admission", async () => {
    const noVerdictTask = task({
      workflowStepResults: [{
        workflowStepId: "code-review",
        status: "failed",
        phase: "pre-merge",
        findings: [{ id: "fn-9372-unfixed-pipeline-smoke", severity: "critical" }],
      }],
    });
    const resetInReviewMergeRetry = vi.fn();
    const rerouteFailedNoVerdictPreMergeReview = vi.fn().mockImplementation(async () => {
      await Promise.resolve();
      return "changed";
    });
    const logEntry = vi.fn();
    const store = {
      getTask: vi.fn().mockResolvedValue(noVerdictTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      logEntry,
      seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(),
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store, {
      resetInReviewMergeRetry,
      rerouteFailedNoVerdictPreMergeReview,
    }).execute("run", { id: noVerdictTask.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("ownership is unavailable, active, or changed");
    expect(resetInReviewMergeRetry).not.toHaveBeenCalled();
    expect(store.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
    /*
    FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102): the refusal now writes its narration
    line through the shared retry-refusal writer (this fixture has no `logEntryOnce`, so the duck-typed
    fallback lands on `logEntry`). The old assertion encoded the no-trace behavior; the card-visible
    trace is the point of RUFU-1102.
    */
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(logEntry.mock.calls[0][0]).toBe(noVerdictTask.id);
    expect(String(logEntry.mock.calls[0][1])).toContain("Retry refused (chat-tool):");
  });

  /*
  FNXC:NoVerdictReviewRecovery 2026-11-23-01:57 (RUFU-769, deliberately pinned, deliberately NOT widened):
  The same parked card the two CLI surfaces now refuse. This surface keeps its behaviour by decision: it
  reaches ProjectEngine's re-seed fence (`rerouteFailedNoVerdictPreMergeReview`) only inside the
  status-none arm, so a card the stall park left `failed` never touches the fence and falls through to
  the generic reset plus rebound move. RUFU-769's scope was the two TaskStore-only surfaces, which own no
  fence at all and therefore had no safe answer left; this surface does, and re-routing it is a separate
  change. This test exists so that change is visible as a change, and so nobody discovers the gap by
  watching a card get moved.
  */
  it("leaves a stall-parked no-verdict card on its existing ladder: the re-seed fence is not reached from chat", async () => {
    const parkedTask = task({
      status: "failed",
      error: "In-review stall deadlock: code-review has been failing without a verdict for 3 consecutive runs",
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      mergeRetries: 3,
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        findings: [{ id: "rufu-769-verdictless-gate", severity: "critical" }],
      }],
    });
    const updateTask = vi.fn().mockResolvedValue(parkedTask);
    const moveTask = vi.fn().mockResolvedValue(parkedTask);
    const logEntry = vi.fn().mockResolvedValue(undefined);
    const rerouteFailedNoVerdictPreMergeReview = vi.fn().mockResolvedValue("rerouted");
    const store = {
      getTask: vi.fn().mockResolvedValue(parkedTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      updateTask,
      updateTaskAtomic: vi.fn(),
      logEntry,
      moveTask,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store, {
      resetInReviewMergeRetry: vi.fn(),
      rerouteFailedNoVerdictPreMergeReview,
    }).execute("run", { id: parkedTask.id }, undefined as never, undefined as never, undefined as never);

    // The refusal the CLI surfaces now give is NOT this surface's answer, and the fence stays untouched.
    expect((result.content[0] as { text: string }).text).not.toContain("running dashboard or wait for engine recovery");
    expect(rerouteFailedNoVerdictPreMergeReview).not.toHaveBeenCalled();
    // What it does today: the generic reset, then a rebound move. Recorded so a future change is a decision.
    expect(updateTask).toHaveBeenCalledWith(parkedTask.id, expect.objectContaining({ status: null, error: null }));
    expect(moveTask).toHaveBeenCalled();
  });

  it("refuses a status-none retry while ProjectEngine still owns the queued merge", async () => {
    const queuedMergeTask = task();
    const updateTask = vi.fn();
    const logEntry = vi.fn();
    const updateTaskAtomic = vi.fn();
    const isMergePending = vi.fn().mockResolvedValue(true);
    const resetInReviewMergeRetry = vi.fn().mockResolvedValue("pending");
    const store = {
      getTask: vi.fn().mockResolvedValue(queuedMergeTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      updateTask,
      updateTaskAtomic,
      logEntry,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store, { isMergePending, resetInReviewMergeRetry }).execute(
      "run", { id: queuedMergeTask.id }, undefined as never, undefined as never, undefined as never,
    );

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("merge is queued or active");
    expect(resetInReviewMergeRetry).toHaveBeenCalledWith(queuedMergeTask);
    expect(isMergePending).not.toHaveBeenCalled();
    expect(updateTask).not.toHaveBeenCalled();
    expect(updateTaskAtomic).not.toHaveBeenCalled();
    /*
    FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102): the merge-protection refusal keeps its
    sentence but is no longer traceless — one narration line rides with it.
    */
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(String(logEntry.mock.calls[0][1])).toContain("Retry refused (chat-tool):");
  });

  it("refuses a completed status-none review card held for manual merge", async () => {
    /*
    FNXC:ReviewEvidenceRetry 2026-12-12-18:30 (pre-existing fixture repair, RUFU-402 family): this test was
    red on the task base before any RUFU-979 edit (measured at c46998a878): the bare zero-row fixture now
    falls into RUFU-402's stranded-gate zero-row review arm, which legitimately retries the shape, so the
    status gate never answered it. The test's intent is the STATUS GATE for a manual-review hold, not the
    zero-row classification — RUFU-402 owns that arm — so the fixture seeds rows for every required
    pre-merge gate, keeping the card outside the zero-row branch and preserving the intent byte-for-byte.
    */
    const manualReviewTask = task({
      autoMerge: false,
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [
        { workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", phase: "pre-merge" },
        { workflowStepId: "code-review", status: "passed", verdict: "APPROVE", phase: "pre-merge" },
      ],
    } as Partial<Task>);
    const updateTask = vi.fn();
    const logEntry = vi.fn();
    const moveTask = vi.fn();
    const store = {
      getTask: vi.fn().mockResolvedValue(manualReviewTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      updateTask,
      logEntry,
      moveTask,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store).execute(
      "run", { id: manualReviewTask.id }, undefined as never, undefined as never, undefined as never,
    );

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("not in a retryable state");
    expect(updateTask).not.toHaveBeenCalled();
    expect(logEntry).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
  });

  it("answers a missing reset provider with the named wiring class, never a merge-authority verdict", async () => {
    /*
    FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102):
    This case used to pin the sentence `authoritative merge ownership is unavailable` — which measured
    only that the HOST assembling the tool passed no engine-owned reset callback, while reading as an
    engine verdict about the card's merge authority. The wiring deficit now answers `reset-provider-
    unwired`: the class is named, the card judgement is disclaimed, and the actionable alternative (the
    running dashboard, where ProjectEngine owns the queue) is stated. The false sentence must never
    return; the engine audit test pins the literal out of every production source.
    */
    const completedReviewTask = task();
    const updateTaskAtomic = vi.fn();
    const logEntry = vi.fn();
    const store = {
      getTask: vi.fn().mockResolvedValue(completedReviewTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      updateTaskAtomic,
      logEntry,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store).execute("run", { id: completedReviewTask.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text.toLowerCase()).not.toContain("authoritative");
    expect(text).toContain("wiring gap");
    expect(text).toContain("not a judgement about the card");
    expect(text).toContain("dashboard");
    expect(text).toContain("ProjectEngine");
    expect(updateTaskAtomic).not.toHaveBeenCalled();
    // The refusal is narrated on the card, not only answered in the terminal.
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(String(logEntry.mock.calls[0][1])).toContain("Retry refused (chat-tool):");
  });

  /*
  FNXC:TaskRetrySurfaceSeparation 2026-09-22-10:14 (RUFU-261), amended 2026-12-19 (RUFU-1131):
  Chat Retry is the third operator Retry surface, and it releases a failed card rather than parking
  it. RUFU-261 pinned the ABSENCE of a park-producing source (`moveTask` deriving `moveSource:
  "engine"` so the hold-lane park predicate could never fire). RUFU-1131 closed the option-less
  fail-open route at the move authority, under which an undeclared backward re-queue from a failed
  card's WIP/review lane is REFUSED — so this surface now declares the honest `"user"` stamp
  (agent-initiated intent, the same classification the operator Retry surfaces carry) and keeps
  `parkOnHold: false` as the explicit RELEASE statement. The two halves together preserve RUFU-261's
  intent: the user stamp cannot re-park the card because the release is stated explicitly.
  */
  it("re-queues a failed task declaring the user source with the release intent stated", async () => {
    const failedTask = task({ column: "in-progress", status: "failed", error: "boom", userPaused: true, paused: true });
    const updateTask = vi.fn().mockResolvedValue(failedTask);
    const moveTask = vi.fn().mockResolvedValue(failedTask);
    const logEntry = vi.fn().mockResolvedValue(undefined);
    const store = {
      getTask: vi.fn().mockResolvedValue(failedTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({}),
      updateTask,
      moveTask,
      logEntry,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store).execute(
      "run", { id: failedTask.id }, undefined as never, undefined as never, undefined as never,
    );

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    /*
    FNXC:RetryPauseLiftParity 2026-12-02-16:39:
    This asserted the literal `{ status: null, error: null }`, which was the whole write. The generic
    branch now also composes `buildManualRetryResetPatch` (RUFU-395: a park that reads a number Retry
    cannot reset has no door) and `buildAutoPauseClearPatch` — and this fixture carries `userPaused: true`,
    so the pause lift contributes NOTHING here. Asserted as the invariant rather than a literal so the
    next key added to the shared reset cannot silently rewrite this card's contract:
    failure state cleared, operator hold untouched, kill budget re-armed.
    */
    const retryPatch = updateTask.mock.calls[0]?.[1] as Partial<Task>;
    expect(retryPatch.status).toBeNull();
    expect(retryPatch.error).toBeNull();
    expect(retryPatch.paused).toBeUndefined();
    expect(retryPatch.pausedReason).toBeUndefined();
    expect(retryPatch.stuckKillCount).toBe(0);
    expect(moveTask).toHaveBeenCalledTimes(1);
    const [, targetColumn, moveOptions] = moveTask.mock.calls[0] as [
      string,
      string,
      { moveSource?: string; parkOnHold?: boolean } | undefined,
    ];
    // The rebound destination (the board's hold lane, legacy `todo` when the workflow is unreadable)
    // is the parking lane, so the move's source is the only thing keeping this card dispatchable.
    expect(typeof targetColumn).toBe("string");
    expect(targetColumn.length).toBeGreaterThan(0);
    // RUFU-1131: the tightened move authority refuses an undeclared backward re-queue, so the
    // agent-initiated retry declares the honest "user" stamp; parkOnHold: false below keeps the
    // RUFU-261 release intent so the user source cannot re-park the card.
    expect(moveOptions?.moveSource).toBe("user");
    // FNXC:RetryPauseLiftParity 2026-12-02-16:39: RUFU-261's release intent is now stated explicitly on
    // this surface (it used to be implied by the ABSENCE of a move source). A retry that merely omits the
    // option relies on a default; a retry that says `parkOnHold: false` cannot be re-parked by a future
    // default on the move seam.
    expect(moveOptions?.parkOnHold).toBe(false);
    // Three-argument call: the third is the "Task reset to <lane> for retry" detail, so the row is
    // auditable with the destination it actually landed in.
    expect(logEntry.mock.calls[0][0]).toBe(failedTask.id);
    expect(logEntry.mock.calls[0][1]).toBe("Retry requested via chat tool");
    expect(String(logEntry.mock.calls[0][2])).toContain(targetColumn);
  });

  it("refuses when the ProjectEngine-owned reset fence observes a merge admission", async () => {
    const completedReviewTask = task();
    const resetInReviewMergeRetry = vi.fn().mockResolvedValue("pending");
    const logEntry = vi.fn();
    const store = {
      getTask: vi.fn().mockResolvedValue(completedReviewTask),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      logEntry,
    } as unknown as TaskStore;

    const result = await createTaskRetryTool(store, { resetInReviewMergeRetry }).execute("run", { id: completedReviewTask.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("merge is queued or active");
    expect(resetInReviewMergeRetry).toHaveBeenCalledWith(completedReviewTask);
    /*
    FNXC:MergeRetryAdmissionRefusal 2026-12-16-03:00 (RUFU-1102): the merge-admission refusal is narrated
    on the card now; the old assertion encoded the traceless refusal this task removes.
    */
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(String(logEntry.mock.calls[0][1])).toContain("Retry refused (chat-tool):");
  });

  /*
  FNXC:StrandedGateRetry 2026-10-13-04:55 (STAS-299 req 4 + Invariant C):
  The chat tool is the retry an in-session agent can reach, and for STAS-281 it answered "not in a
  retryable state (status: none)" — because this tool, like the board and the CLI, keyed retryability
  on a card-level failure while self-heal's damage sat in a step row. The card had an approved plan and
  a full step list; there was nothing an agent could do except park.

  These cases pin both halves of the fix on this surface: the shape is admitted whether or not the card
  carries the post-fix `failed` status, and discharging it changes exactly the failure state and the
  verdict-less gate rows — no lane move, no discarded plan, steps, work, or worktree.
  */
  const strandedPlanGateTask = (overrides: Partial<Task> = {}) => task({
    column: "todo",
    status: null,
    approvedPlanFingerprint: "7a73aaff",
    steps: [
      { id: "step-1", title: "Preflight", status: "done" },
      { id: "step-2", title: "Await the plan-review verdict", status: "pending" },
    ],
    currentStep: 1,
    worktree: "/tmp/fusion-stranded-worktree",
    branch: "fusion/FN-9317",
    workflowStepResults: [{
      workflowStepId: "plan-review",
      workflowStepName: "Plan Review",
      phase: "pre-merge",
      source: "optional-group",
      status: "failed",
      reviewKind: "plan",
      startedAt: "2026-09-24T00:16:39.000Z",
      output: "Pending step result had no live session or lease; marked failed by self-healing (FN-8492).",
    }],
    ...overrides,
  } as Partial<Task>);

  function strandedStore(stranded: Task) {
    const updateTask = vi.fn().mockResolvedValue(stranded);
    const logEntry = vi.fn().mockResolvedValue(undefined);
    const moveTask = vi.fn();
    const store = {
      getTask: vi.fn().mockResolvedValue(stranded),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      updateTask,
      updateTaskAtomic: vi.fn(),
      logEntry,
      moveTask,
    } as unknown as TaskStore;
    return { store, updateTask, logEntry, moveTask };
  }

  it.each([["the post-fix card self-heal parked as failed", { status: "failed", error: "1 workflow step result(s) marked failed by self-healing (FN-8492)" }], ["the card stranded before the lifecycle fix, which carried no status", {}]])(
    "discharges a hold-lane verdict-less plan gate in place — %s", async (_name, overrides) => {
      const stranded = strandedPlanGateTask(overrides);
      const { store, updateTask, logEntry, moveTask } = strandedStore(stranded);

      const result = await createTaskRetryTool(store, {}).execute("run", { id: stranded.id }, undefined as never, undefined as never, undefined as never);

      expect((result as { isError?: boolean }).isError).not.toBe(true);
      expect((result.content[0] as { text: string }).text).toContain("gate row(s) were discharged");

      const patch = updateTask.mock.calls[0][1] as Record<string, unknown>;
      expect(updateTask.mock.calls[0][0]).toBe(stranded.id);
      expect(patch.status).toBeNull();
      expect(patch.error).toBeNull();
      // The gate row is dropped, not re-armed to `pending`: a `pending` row reads as in-flight work.
      expect(patch.workflowStepResults).toEqual([]);
      // Invariant C: the approved plan, its step list and the work itself are not inputs to this retry.
      for (const destructive of ["steps", "currentStep", "approvedPlanFingerprint", "planDoc", "worktree", "branch", "baseBranch", "baseCommitSha"]) {
        expect(patch, destructive).not.toHaveProperty(destructive);
      }
      // The card stays where it is — a hold lane is already the lane a re-queue would target, and
      // RUFU-261 exists because a move into a hold lane can park the card the retry was asked to run.
      expect(moveTask).not.toHaveBeenCalled();
      expect(logEntry).toHaveBeenCalledWith(stranded.id, expect.stringContaining("gate row(s) discharged in todo"));
    },
  );
});

/*
FNXC:PlanningStrandedRetry 2026-11-10-22:55 (RUFU-575, chat-tool surface of four):
The second half of "an agent-reachable Retry exists" is THIS tool: it is what a running agent calls. Its
status gate accepted neither of the two cards this task was filed from - SANE-282 (`queued`) and SANE-524
(`needs-replan`), each parked in its planning lane carrying
`Specification failed after 3 transient errors: Request timed out.` - so the card had no way back at all
while the provider episode that killed its spec run was already over.

The classification itself is proven in `planning-stranded-retry.test.ts` (core) and against a real
PostgreSQL row at the CLI and extension surfaces; what is specific to this surface is WHERE the check
sits. It is hoisted above the status gate rather than nested in its refusal arm, and the third case below
is what that placement buys: a legacy `PLANNING_FAILED_EXHAUSTED:` park IS `failed`, so a check inside the
refusal arm would have let it fall through to the generic path below - which clears the status to `null`
and MOVES the card - while the CLI re-armed the identical row without moving it.
*/
describe("createTaskRetryTool — planning-stranded re-arm", () => {
  const SPEC_TIMEOUT_ERROR = "Specification failed after 3 transient errors: Request timed out.";
  const LEGACY_PARK_ERROR = "PLANNING_FAILED_EXHAUSTED: specification failed 3 times - last error: Request timed out.";

  function planningStrandedTask(overrides: Partial<Task> = {}): Task {
    return task({
      id: "SANE-282",
      column: "todo",
      status: "queued",
      error: SPEC_TIMEOUT_ERROR,
      steps: [{ id: "step-1", title: "Preflight", status: "pending" }],
      currentStep: 0,
      /* A real `TaskPlanningFailureState` shape (`lifecycleLockTransport` is one of its named markers),
         so the fixture states the intent the patch must clear rather than inventing a key. */
      planningFailure: {
        lifecycleLockTransport: {
          message: "Request timed out.",
          at: new Date(Date.now() - 86_400_000).toISOString(),
          attempt: 3,
        },
      },
      recoveryRetryCount: 3,
      nextRecoveryAt: new Date(Date.now() - 86_400_000).toISOString(),
      mergeRetries: 2,
      worktree: "/tmp/fusion-planning-stranded-worktree",
      branch: "fusion/SANE-282",
      baseBranch: "main",
      ...overrides,
    } as Partial<Task>) as Task;
  }

  /** A store that APPLIES the patch, so the assertions below read the resulting row, not a call log. */
  function applyingStore(seed: Task) {
    let row = { ...seed };
    const updateTask = vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      row = { ...row, ...patch } as Task;
      return row;
    });
    const logEntry = vi.fn().mockResolvedValue(undefined);
    const moveTask = vi.fn();
    const store = {
      getTask: vi.fn(async () => row),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
      updateTask,
      updateTaskAtomic: vi.fn(),
      logEntry,
      moveTask,
    } as unknown as TaskStore;
    return { store, updateTask, logEntry, moveTask, read: () => row };
  }

  it.each([
    ["SANE-282, parked `queued` with the incident marker", { status: "queued", error: SPEC_TIMEOUT_ERROR }],
    ["SANE-524, parked `needs-replan` with the incident marker", { status: "needs-replan", error: SPEC_TIMEOUT_ERROR }],
    ["the post-FN-9512 shape, `queued` with no error and an escalated-reseed disposition", { status: "queued", error: null, recoveryDisposition: "escalated-reseed" }],
    ["a legacy `PLANNING_FAILED_EXHAUSTED:` park, which carries a `failed` status", { status: "failed", error: LEGACY_PARK_ERROR }],
  ])("re-arms planning in place for %s", async (_name, overrides) => {
    const stranded = planningStrandedTask(overrides as Partial<Task>);
    const { store, moveTask, logEntry, read } = applyingStore(stranded);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: stranded.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("re-armed to needs-replan");

    const after = read();
    expect(after.status).toBe("needs-replan");
    expect(after.error ?? null).toBeNull();
    expect(after.planningFailure ?? null).toBeNull();
    expect(after.recoveryDisposition ?? null).toBeNull();
    expect(after.recoveryRetryCount ?? null).toBeNull();
    expect(after.mergeRetries).toBe(0);
    // The card stays put: its planning lane is already the lane the planner works in.
    expect(after.column).toBe("todo");
    expect(moveTask).not.toHaveBeenCalled();
    expect(logEntry).toHaveBeenCalledWith(stranded.id, expect.stringContaining("planning run exhausted in todo"));
  });

  /*
  FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
  The fourth surface, and the sentence is the point. RUFU-1050's cards reach this same admitted branch on
  the strength of the owning pass's episode, and their planning run COMPLETED — a History line reading
  "planning run exhausted" would record a failure that never happened, which is precisely the kind of
  card-lying this retry family was refactored to stop. The narration comes from the classification's own
  `via`, so no surface can restate the wrong cause while still applying the right patch.
  */
  it("re-arms an unclaimed status-null card and narrates what actually stranded it", async () => {
    const stranded = planningStrandedTask({
      status: null,
      error: null,
      sourceMetadata: {
        unclaimedGraphWork: {
          code: "due-unclaimed",
          firstAt: "2026-11-17T01:05:00.000Z",
          signature: "unclaimed-graph-work|due-unclaimed|WI-1|runnable|plan-review",
          redriveCount: 3,
        },
      },
    });
    const { store, moveTask, logEntry, read } = applyingStore(stranded);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: stranded.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    const after = read();
    expect(after.status).toBe("needs-replan");
    expect(after.column).toBe("todo");
    expect(moveTask).not.toHaveBeenCalled();
    expect(logEntry).toHaveBeenCalledWith(
      stranded.id,
      expect.stringContaining("graph work waiting on planning in todo was claimed by no consumer"),
    );
    expect(logEntry.mock.calls[0][1]).not.toContain("planning run exhausted");
  });

  it("writes none of the fields whose preservation is the point of the class", async () => {
    /*
    FNXC:PlanningStrandedRetry 2026-11-10-23:58 (RUFU-575):
    Why F4 (no `PROMPT.md`) and F5 (seed-only body) are not fixtures on THIS surface while they are on the
    other three: the chat tool decides from the row and the workflow IR and has no task directory in this
    seam, so a file-state test here could not fail even if the gate regressed - the classification takes
    `{task, ir, now?}` (arity-pinned in `planning-stranded-retry.test.ts`), and the assertion below is the
    matching structural proof that this surface neither reads nor writes the specification. The destructive
    risk was the board's unlink, and that one is proven on the board surface with real bytes on disk.
    */
    const stranded = planningStrandedTask();
    const { store, updateTask } = applyingStore(stranded);

    await createTaskRetryTool(store, {}).execute("run", { id: stranded.id }, undefined as never, undefined as never, undefined as never);

    const patch = updateTask.mock.calls[0][1] as Record<string, unknown>;
    expect(patch.status).toBe("needs-replan");
    /* A spec/lane/worktree key here would make the retry destructive no matter what the surface does.
       Deleting `PROMPT.md` is what the BOARD used to do to exactly this row. */
    for (const destructive of ["column", "steps", "currentStep", "promptContent", "worktree", "branch", "baseBranch", "baseCommitSha", "sessionFile", "workflowStepResults", "approvedPlanFingerprint"]) {
      expect(patch, destructive).not.toHaveProperty(destructive);
    }
  });

  it("still refuses a capacity-throttled queued card, which is progressing rather than stranded", async () => {
    const throttled = planningStrandedTask({ error: "maxConcurrent capacity exhausted: used=12/12" });
    const { store, updateTask, moveTask } = applyingStore(throttled);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: throttled.id }, undefined as never, undefined as never, undefined as never);

    /* This task's own card logged exactly this line while waiting for a WIP slot. Admitting it would be
       the global reclassification of every `queued` card that this task forbids. */
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("not in a retryable state");
    expect(updateTask).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
  });

  /*
  FNXC:ReseedLaneDiscriminator 2026-11-12-15:06 (RUFU-575 code review P0):
  The same row, one field apart. An EXECUTION reseed writes the same cleared error and cadence the
  planning reseed writes, and the scheduler then stamps `queued` on both, so before the lane split this
  card was indistinguishable from a stranded planning run to every reader of the row. It keeps its
  finished spec by being refused.
  */
  it("refuses an execution-reseeded card the scheduler queued, while the planning reseed row stays admitted", async () => {
    const executionReseeded = planningStrandedTask({
      status: "queued",
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      recoveryDisposition: "escalated-execution-reseed",
    });
    const { store, updateTask, moveTask } = applyingStore(executionReseeded);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: executionReseeded.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("not in a retryable state (status: queued)");
    expect(updateTask).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();

    // The control: swap only the author of the diagnostic and the same verb re-arms planning.
    const planningReseeded = planningStrandedTask({
      status: "queued",
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      recoveryDisposition: "escalated-reseed",
    });
    const planning = applyingStore(planningReseeded);
    const accepted = await createTaskRetryTool(planning.store, {}).execute("run", { id: planningReseeded.id }, undefined as never, undefined as never, undefined as never);
    expect((accepted.content[0] as { text: string }).text).toContain("re-armed to needs-replan");
  });

  it("leaves a failed card in the review lane on its in-review path rather than re-arming planning", async () => {
    const reviewCard = planningStrandedTask({
      column: "in-review",
      status: "failed",
      error: SPEC_TIMEOUT_ERROR,
      steps: [{ name: "Implement", status: "done" }, { name: "Verify", status: "pending" }],
    });
    const { store, moveTask, read } = applyingStore(reviewCard);

    await createTaskRetryTool(store, {}).execute("run", { id: reviewCard.id }, undefined as never, undefined as never, undefined as never);

    /* The class refuses this card on the COLUMN, so review keeps owning it: the pre-existing path clears
       the status and re-queues, and never stamps `needs-replan`. Asserting the rejected value is the
       point - a column-blind leg in the class would send a mid-flight implementation back to planning. */
    expect(read().status).not.toBe("needs-replan");
    expect(moveTask).toHaveBeenCalled();
  });

  /*
  FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4, RUFU-472 / RUFU-474):
  THE CHAT SURFACE IS THE MOST DESTRUCTIVE OF THE FOUR, so it is pinned here rather than only in the core
  table: this path clears the status AND moves the card, and the move's reopen hook wipes `workflowStepResults`
  whole. The reported card had a landed delivery, a standing `code-review` APPROVE, and a post-merge gate that
  refused to report — the waiver was its only remaining remedy, and every surface the operator could reach took
  the approval away instead. The pair below is the whole claim: refused while a waiver is the only door, and
  NOT refused once the post-merge gate has actually approved, because then the replay re-runs the gate the
  wipe costs. The core classifier is what decides both; this suite proves the chat tool asks it.
  */
  function waiverOnlyCard(overrides: Partial<Task> = {}): Task {
    return task({
      status: "failed",
      error: "Required post-merge gate did not run: post-merge-verification",
      mergeDetails: { mergeConfirmed: true, commitSha: "0123456789abcdef" },
      enabledWorkflowSteps: ["code-review", "post-merge-verification"],
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-14T10:00:00.000Z",
        },
        {
          workflowStepId: "post-merge-verification",
          workflowStepName: "Post-merge Verification",
          status: "skipped",
          phase: "post-merge",
          notRunReason: "ci-repository-unresolved",
          completedAt: "2026-11-14T10:05:00.000Z",
        },
      ],
      ...overrides,
    } as Task);
  }

  it("refuses a review-lane retry whose only remaining remedy is an operator waiver", async () => {
    const card = waiverOnlyCard();
    const { store, updateTask, moveTask, read } = applyingStore(card);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: card.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).toBe(true);
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("Retry is refused here");
    /* The sentence must name the remedy, not the failure: an operator who reads only this line has to know
       which action clears the card. */
    expect(text).toMatch(/waiver/i);
    expect(result.details).toMatchObject({
      retryRefusal: "approval-destroying",
      waiverStepId: "post-merge-verification",
      destroyedApprovalStepId: "code-review",
    });
    /* A refusal that still wrote would still have destroyed the approval. */
    expect(updateTask).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
    const approval = (read().workflowStepResults ?? []).find((row) => row.workflowStepId === "code-review");
    expect(approval?.verdict).toBe("APPROVE");
  });

  it("keeps the fully-approved card in review and clears its state in place, because a move would destroy the approvals", async () => {
    /*
    FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979): this test used to expect `moveTask` here — the
    pre-RUFU-979 answer for a fully-approved review card was the generic rebound, whose reopen hook wipes
    `workflowStepResults` whole. The evidence-bearing classification now answers this shape IN PLACE: the
    approvals are kept, the card stays in the review lane, and the failure state is cleared. The claim
    below is the pair: no move AND the approval rows survive byte-identical.
    */
    const card = waiverOnlyCard({
      error: "merge finalization failed",
      workflowStepResults: [
        {
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-14T10:00:00.000Z",
        },
        {
          workflowStepId: "post-merge-verification",
          workflowStepName: "Post-merge Verification",
          status: "passed",
          verdict: "APPROVE",
          phase: "post-merge",
          completedAt: "2026-11-14T10:05:00.000Z",
        },
      ],
    });
    const { store, moveTask, read } = applyingStore(card);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: card.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    expect(moveTask).not.toHaveBeenCalled();
    const approval = (read().workflowStepResults ?? []).find((row) => row.workflowStepId === "code-review");
    expect(approval?.verdict).toBe("APPROVE");
    expect(read().status).toBeNull();
  });

  /*
  FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979 Symptom Verification): the exact measured shape.
  RUFU-379 at 2026-11-12T08:33-08:35Z came back from one `fn_task_retry` with 0 gate rows, 11 `pending`
  steps, `column = todo`, `branch = NULL`, `worktree = NULL`, no refusal and no History line. The pair
  below asserts the symptom is gone on the surface the reporter measured, and the held variant performs
  zero lifecycle writes of any kind.
  */
  function rufu379Shape(overrides: Partial<Task> = {}): Task {
    return task({
      column: "in-review",
      status: "failed",
      error: "merge retries exhausted",
      paused: true,
      pausedReason: "in-review-stall-deadlock" as Task["pausedReason"],
      mergeRetries: 3,
      steps: Array.from({ length: 11 }, (_, i) => ({ id: `s${i}`, title: `Step ${i}`, status: "done" as const })),
      branch: "fusion/rufu-379",
      worktree: ".fusion/worktrees/rufu-379",
      enabledWorkflowSteps: ["plan-review", "code-review"],
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "plan-review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-12T02:53:19.641Z",
        },
        {
          workflowStepId: "code-review",
          workflowStepName: "code-review",
          status: "passed",
          verdict: "APPROVE",
          phase: "pre-merge",
          completedAt: "2026-11-12T05:10:07.503Z",
        },
      ],
      ...overrides,
    } as Task);
  }

  it("preserves both APPROVE rows in place for the measured RUFU-379 shape", async () => {
    const card = rufu379Shape();
    const seededRows = card.workflowStepResults;
    const { store, updateTask, moveTask, logEntry, read } = applyingStore(card);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: card.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    // The move is gone: the card keeps its lane, its branch and its worktree.
    expect(moveTask).not.toHaveBeenCalled();
    // The gate rows are deep-equal to the seeded rows: same count, same verdicts.
    expect(read().workflowStepResults).toEqual(seededRows);
    // No step was flipped to pending.
    expect(read().steps.every((step) => step.status === "done")).toBe(true);
    expect(read().branch).toBe("fusion/rufu-379");
    expect(read().worktree).toBe(".fusion/worktrees/rufu-379");
    // The park is gone and the merge-retry counters were reset by the same write.
    const patch = updateTask.mock.calls[0]?.[1] as Partial<Task>;
    expect(patch.status).toBeNull();
    expect(patch.error).toBeNull();
    expect(patch.paused).toBe(false);
    expect(patch.pausedReason).toBeNull();
    expect(patch.mergeRetries).toBe(0);
    expect(result.details).toMatchObject({ reviewEvidencePreserved: true, preservedApprovalStepIds: ["plan-review", "code-review"] });
    expect(logEntry).toHaveBeenCalledWith(card.id, expect.stringContaining("review-evidence preserved"));
  });

  it("refuses the measured shape with an operator hold: zero lifecycle writes, fixed code, both remedies named", async () => {
    const held = rufu379Shape({ userPaused: true });
    const seededRows = held.workflowStepResults;
    const { store, updateTask, moveTask, logEntry, read } = applyingStore(held);

    const result = await createTaskRetryTool(store, {}).execute("run", { id: held.id }, undefined as never, undefined as never, undefined as never);

    expect((result as { isError?: boolean }).isError).toBe(true);
    // Zero lifecycle writes of any kind: the ONLY write allowed on refusal is the bounded narration line.
    expect(updateTask).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
    expect(read().workflowStepResults).toEqual(seededRows);
    expect(read().steps.every((step) => step.status === "done")).toBe(true);
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(logEntry).toHaveBeenCalledWith(held.id, expect.stringContaining("Retry refused (chat-tool)"));
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("review_gate_bypass");
    expect(text).toContain("fn_task_bypass_review");
    expect(text).toContain("fresh code review");
    expect(result.details).toMatchObject({ refusalCode: "review-evidence-park-held", remedies: ["fresh-code-review", "fn_task_bypass_review"] });
  });

  /*
  FNXC:RetryPauseLiftParity 2026-12-02-16:39 (RUFU-562 class; measured live on RUFU-1195, 2026-12-02):
  `fn_task_retry` exists on FOUR surfaces. Three of them (CLI `fn task retry`, the pi-extension tool, the
  dashboard route) funnel their destructive write through an `applyRetryReset` ending in
  `buildManualRetryResetPatchIfCurrent`, and that wrapper spreads `buildAutoPauseClearPatch(live)` into
  every patch it accepts — so on those surfaces a Retry lifts an engine-authored exhaustion park. This
  fourth surface wrote `{ status: null, error: null }` and moved the card, with neither the pause lift nor
  the counter reset.

  Measured on a production card: after this tool reported `Retried RUFU-1195 -> todo`, the row still read
  `paused=1`, `paused_reason=stuck-loop-exhausted-manual-intervention-required`, `stuck_kill_count=6`.
  Two rules were unimplemented at that one seam: RUFU-562 (triage's `couldBeCandidate` refuses a paused
  card outright, so the park makes the card permanently inadmissible while the tool reports success) and
  RUFU-395 (with the spent kill budget standing, a released card re-parks on its next single kill).
  The write was self-defeating a third way: this tool's own status gate admits only
  `failed`/`stuck-killed`, so clearing the status consumed the ONLY state that made the card reachable —
  afterwards neither the chat tool nor `fn task retry` would touch it (`is not in a retryable state
  (status: none)`) while the park held it, one notch deeper than it was found.

  The invariant asserted below is the PAIR, not the symptom: after ONE Retry the pause the park wrote is
  gone AND every number that park reads is reset.
  */
  function engineParkedTask(overrides: Partial<Task> = {}): Task {
    return task({
      column: "todo",
      status: "failed",
      error: null,
      paused: true,
      userPaused: undefined,
      pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
      stuckKillCount: 6,
      recoveryRetryCount: 2,
      branchConflictRecoveryCount: 1,
      ...overrides,
    } as Partial<Task>);
  }

  function parkedStore(parked: Task) {
    const updateTask = vi.fn().mockResolvedValue(parked);
    const moveTask = vi.fn().mockResolvedValue(parked);
    const store = {
      getTask: vi.fn().mockResolvedValue(parked),
      getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
      getSettings: vi.fn().mockResolvedValue({}),
      updateTask,
      moveTask,
      logEntry: vi.fn().mockResolvedValue(undefined),
    } as unknown as TaskStore;
    return { store, updateTask, moveTask };
  }

  it("lifts the stuck-loop park whose own remedy names Retry, and re-arms the budget it reads", async () => {
    const parked = engineParkedTask();
    const { store, updateTask } = parkedStore(parked);

    const result = await createTaskRetryTool(store).execute(
      "run", { id: parked.id }, undefined as never, undefined as never, undefined as never,
    );

    expect((result as { isError?: boolean }).isError).not.toBe(true);
    const patch = updateTask.mock.calls[0]?.[1] as Partial<Task>;
    // Half 1 (RUFU-562): the pause the park wrote is gone, so triage can admit the card again.
    expect(patch.paused).toBe(false);
    expect(patch.pausedReason).toBeNull();
    // Half 2 (RUFU-395): every number that park reads, reset by the same statement.
    expect(patch.stuckKillCount).toBe(0);
    expect(patch.mergeRetries).toBe(0);
    expect(patch.recoveryRetryCount).toBe(0);
    expect(patch.branchConflictRecoveryCount).toBe(0);
  });

  it("lifts every allow-listed engine exhaustion park, not only the reported reproduction", async () => {
    // FN-5893: a repro-only regression test is incomplete. RUFU-432/RUFU-588 widened this allow-list to
    // the whole engine-authored family; the same seam must answer for each member.
    for (const pausedReason of [
      STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
      BRANCH_CONFLICT_RECOVERY_EXHAUSTED_PAUSE_REASON,
    ]) {
      const { store, updateTask } = parkedStore(engineParkedTask({ pausedReason } as Partial<Task>));
      await createTaskRetryTool(store).execute(
        "run", { id: "FN-9317" }, undefined as never, undefined as never, undefined as never,
      );
      const patch = updateTask.mock.calls[0]?.[1] as Partial<Task>;
      expect(patch.paused).toBe(false);
      expect(patch.pausedReason).toBeNull();
    }
  });

  it("never lifts an operator hand-park on an exhausted card", async () => {
    // `buildAutoPauseClearPatch` checks `userPaused === true` FIRST and returns `{}` for an operator
    // hold: the 52-card hand-park population on this board is not this lever's to release.
    const held = engineParkedTask({ userPaused: true, pausedReason: undefined } as Partial<Task>);
    const { store, updateTask } = parkedStore(held);

    await createTaskRetryTool(store).execute(
      "run", { id: held.id }, undefined as never, undefined as never, undefined as never,
    );

    const patch = updateTask.mock.calls[0]?.[1] as Partial<Task>;
    expect(patch.paused).toBeUndefined();
    expect(patch.pausedReason).toBeUndefined();
  });
});
