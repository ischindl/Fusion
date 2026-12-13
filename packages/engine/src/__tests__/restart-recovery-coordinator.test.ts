import { describe, expect, it, vi } from "vitest";
import type { TaskStore, Task } from "@fusion/core";
import {
  RestartRecoveryCoordinator,
  classifyMissingWorktreeSessionStartFailure,
  extractMissingWorktreePathFromSessionStartFailure,
  isInReviewMissingWorktreeSessionStartFailure,
  isMissingWorktreeSessionStartFailure,
  isMergeActiveMissingWorktreeSessionStartFailure,
  isRecoverableMissingWorktreeReviewFailure,
  isRecoverableMissingWorktreeReviewFailureNoProgress,
  isRecoverableMissingWorktreeReviewFailureWithProgress,
  isRecoverableWorkspaceMemberCheckoutReviewFailure,
  isWorkspaceMemberCheckoutMissingFailure,
} from "../healing/restart-recovery-coordinator.js";
import { WorkspaceMemberEvidenceError } from "../worktree/workspace-review-evidence.js";
import { NO_PROGRESS_REQUEUE_BUDGET_EXHAUSTED_PREFIX } from "../healing/no-progress-requeue-budget.js";

function createTask(overrides: Partial<Task>): Task {
  return {
    id: "FN-1",
    description: "test",
    column: "in-progress",
    priority: "normal",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    steps: [],
    log: [],
    dependencies: [],
    attachments: [],
    ...overrides,
  } as Task;
}

/*
FNXC:MissingWorktreeRetry 2026-07-31-06:10 (PR #2728 review — greptile):
The classifier hardcoded `in-review`, so on a renamed board a card stranded by an unusable-worktree
session start was not recognised as retryable — while every guard AROUND it had already been
converted. A disagreement between neighbouring checks is harder to diagnose than the original inert
literal, because each one individually looks right.

`reviewColumns` is optional and defaults to the legacy id, so the three existing call sites are
unchanged until each passes its own resolved set.
*/
/*
FNXC:WorkflowResolvedColumns 2026-07-31-11:20 (fleet: restart-recovery roles):
`reviewColumns` is REQUIRED now. It was optional with a `task.column === "in-review"` fallback that
production never took — `self-healing.ts` supplies the resolved set at every call site — so the
literal survived only because these tests omitted the argument. Passing the set preserves exactly
what each case asserts while removing the last thing keeping the fallback alive.

Worth recording: making the parameter required produced ZERO tsc errors, because the engine
tsconfig covers `src` and not `__tests__`. A clean typecheck was not evidence here; only running
the tests found these call sites.
*/
const REVIEW_LANES: ReadonlySet<string> = new Set(["in-review"]);

describe("isInReviewMissingWorktreeSessionStartFailure", () => {
  /*
  FNXC:MissingWorktreeRetry 2026-07-30-10:05 (PR #2728, aligned to #2736's signature):
  The second parameter is the caller's already-RESOLVED answer, not a lane set. Both PRs widened this
  function and each typechecked on its own branch; whichever merged second would have overwritten the
  other's signature and broken its call site without git flagging a conflict. This file now matches
  #2736 exactly, so the second merge is a no-op here.

  Recording why these cases were rewritten rather than left: they were written against the SET form,
  so after the switch `["signoff"]` was simply a truthy value and two of them passed for the wrong
  reason. Engine tsconfig excludes `src/__tests__`, so tsc could not see the mismatch — only reading
  them could.
  */
  const stranded = (column: string): Task => ({
    id: "FN-1",
    column,
    error: "Refusing to start coding agent in missing worktree: /repo/.worktrees/FN-1",
  } as unknown as Task);

  it("recognises a stranded card when the caller resolved the lane as review", () => {
    expect(isInReviewMissingWorktreeSessionStartFailure(stranded("signoff"), true)).toBe(true);
  });

  it("refuses when the caller resolved the lane as NOT review, even on the legacy id", () => {
    /* The resolved answer wins over the literal — otherwise a board that renamed `in-review` to
       something else, and kept `in-review` as an ordinary column, would retry cards sitting there. */
    expect(isInReviewMissingWorktreeSessionStartFailure(stranded("in-review"), false)).toBe(false);
  });

  it("keeps the legacy id when the caller supplies nothing", () => {
    expect(isInReviewMissingWorktreeSessionStartFailure(stranded("in-review"))).toBe(true);
    expect(isInReviewMissingWorktreeSessionStartFailure(stranded("signoff"))).toBe(false);
  });

  it("still requires the worktree failure, so resolving the lane did not widen the classifier", () => {
    const healthy = { id: "FN-2", column: "signoff", error: "something else entirely" } as unknown as Task;

    expect(isInReviewMissingWorktreeSessionStartFailure(healthy, true)).toBe(false);
  });
});

describe("RestartRecoveryCoordinator", () => {
  it("classifies missing-worktree session-start failures across all assertValidWorktreeSession variants", () => {
    expect(isMissingWorktreeSessionStartFailure("Refusing to start coding agent in missing worktree: /tmp/wt")).toBe(true);
    expect(isMissingWorktreeSessionStartFailure("Refusing to start coding agent in incomplete worktree: /tmp/wt")).toBe(true);
    expect(isMissingWorktreeSessionStartFailure("Refusing to start coding agent in unregistered git worktree: /tmp/wt")).toBe(true);

    expect(isMissingWorktreeSessionStartFailure("Deterministic test verification failed")).toBe(false);
    expect(isMissingWorktreeSessionStartFailure("")).toBe(false);
    expect(isMissingWorktreeSessionStartFailure(null)).toBe(false);
    expect(isMissingWorktreeSessionStartFailure(undefined)).toBe(false);
    expect(isMissingWorktreeSessionStartFailure({ message: "Refusing to start coding agent in missing worktree: /tmp/wt" })).toBe(false);
  });

  it("extracts missing-worktree path from every session-start failure variant", () => {
    expect(extractMissingWorktreePathFromSessionStartFailure("Refusing to start coding agent in missing worktree: /tmp/wt")).toBe("/tmp/wt");
    expect(extractMissingWorktreePathFromSessionStartFailure("Refusing to start coding agent in incomplete worktree: /tmp/wt")).toBe("/tmp/wt");
    expect(extractMissingWorktreePathFromSessionStartFailure("Refusing to start coding agent in unregistered git worktree: /tmp/wt")).toBe("/tmp/wt");
    expect(extractMissingWorktreePathFromSessionStartFailure("other error")).toBeNull();
    expect(extractMissingWorktreePathFromSessionStartFailure("Refusing to start coding agent in incomplete worktree:")).toBeNull();
  });

  it("identifies recoverable in-review missing-worktree failures with and without step progress", () => {
    const baseTask = createTask({
      column: "in-review",
      paused: false,
      status: "failed",
      steps: [{ id: "s1", title: "step", status: "done" }] as any,
    });

    expect(isRecoverableMissingWorktreeReviewFailure({ ...baseTask, error: "Refusing to start coding agent in missing worktree: /tmp/wt" }, REVIEW_LANES)).toBe(true);
    expect(isRecoverableMissingWorktreeReviewFailure({ ...baseTask, error: "Refusing to start coding agent in incomplete worktree: /tmp/wt" }, REVIEW_LANES)).toBe(true);
    expect(isRecoverableMissingWorktreeReviewFailure({ ...baseTask, error: "Refusing to start coding agent in unregistered git worktree: /tmp/wt" }, REVIEW_LANES)).toBe(true);

    expect(isRecoverableMissingWorktreeReviewFailureWithProgress({ ...baseTask, paused: true, error: "Refusing to start coding agent in missing worktree: /tmp/wt" }, REVIEW_LANES)).toBe(false);
    expect(isRecoverableMissingWorktreeReviewFailureWithProgress({ ...baseTask, error: "other" }, REVIEW_LANES)).toBe(false);
    expect(isRecoverableMissingWorktreeReviewFailureWithProgress({ ...baseTask, steps: [{ id: "s2", title: "y", status: "pending" }] as any, error: "Refusing to start coding agent in missing worktree: /tmp/wt" }, REVIEW_LANES)).toBe(false);

    const errors = [
      "Refusing to start coding agent in missing worktree: /tmp/wt",
      "Refusing to start coding agent in incomplete worktree: /tmp/wt",
      "Refusing to start coding agent in unregistered git worktree: /tmp/wt",
    ];
    for (const error of errors) {
      const withProgressTask = { ...baseTask, error };
      const noProgressTask = { ...baseTask, steps: [{ id: "s2", title: "y", status: "pending" }] as any, error };
      expect(isRecoverableMissingWorktreeReviewFailureWithProgress(withProgressTask, REVIEW_LANES)).toBe(true);
      expect(isRecoverableMissingWorktreeReviewFailureNoProgress(noProgressTask, REVIEW_LANES)).toBe(true);
      expect(isRecoverableMissingWorktreeReviewFailure(noProgressTask, REVIEW_LANES)).toBe(true);
    }
  });

  it("recognizes missing-worktree failures in every merge-active review status", () => {
    const baseTask = createTask({
      column: "in-review",
      paused: false,
      error: "Refusing to start coding agent in missing worktree: /tmp/wt",
      steps: [{ id: "s1", title: "step", status: "done" }] as any,
    });

    for (const status of ["merging", "merging-pr", "merging-fix"] as const) {
      const task = { ...baseTask, status };
      expect(isMergeActiveMissingWorktreeSessionStartFailure(task, REVIEW_LANES)).toBe(true);
      expect(isRecoverableMissingWorktreeReviewFailure(task, REVIEW_LANES)).toBe(true);
    }

    expect(isMergeActiveMissingWorktreeSessionStartFailure({ ...baseTask, status: "failed" }, REVIEW_LANES)).toBe(false);
    expect(isMergeActiveMissingWorktreeSessionStartFailure({ ...baseTask, status: null as any }, REVIEW_LANES)).toBe(false);
    expect(isMergeActiveMissingWorktreeSessionStartFailure({ ...baseTask, status: "merging", error: "ordinary merge failure" }, REVIEW_LANES)).toBe(false);
  });

  it("requeues interrupted failed tasks with no progress, then resumes remaining orphans", async () => {
    const tasks = [
      createTask({ id: "FN-1", status: "failed", error: "Agent finished without calling fn_task_done", steps: [] }),
      createTask({ id: "FN-2", steps: [{ id: "s1", title: "x", status: "done" }] as any }),
    ];
    const store = {
      listTasks: vi.fn().mockResolvedValue(tasks),
      getTask: vi.fn(async (id: string) => tasks.find((task) => task.id === id)),
      updateTask: vi.fn().mockResolvedValue({}),
      logEntry: vi.fn().mockResolvedValue(undefined),
      moveTask: vi.fn().mockResolvedValue(undefined),
    } as unknown as TaskStore;

    const executor = {
      resumeOrphaned: vi.fn().mockResolvedValue(undefined),
    } as any;

    const coordinator = new RestartRecoveryCoordinator(store, executor);
    await coordinator.recoverInterruptedRuns();

    expect(store.updateTask).toHaveBeenCalledWith("FN-1", expect.objectContaining({ status: "stuck-killed" }));
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.logEntry).toHaveBeenCalledWith("FN-1", expect.stringContaining("has no backward-move authority"));
    expect(executor.resumeOrphaned).toHaveBeenCalledTimes(1);
  });

  it("does not reopen an exhausted no-progress park", async () => {
    const store = {
      listTasks: vi.fn().mockResolvedValue([
        createTask({ id: "FN-parked", status: "failed", error: `${NO_PROGRESS_REQUEUE_BUDGET_EXHAUSTED_PREFIX} 3/3 attempts spent. Agent finished without calling fn_task_done`, steps: [] }),
      ]),
      updateTask: vi.fn(), logEntry: vi.fn(), moveTask: vi.fn(),
    } as unknown as TaskStore;
    const executor = { resumeOrphaned: vi.fn().mockResolvedValue(undefined) } as any;
    await new RestartRecoveryCoordinator(store, executor).recoverInterruptedRuns();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("does not requeue when step progress exists", async () => {
    const store = {
      listTasks: vi.fn().mockResolvedValue([
        createTask({
          id: "FN-9",
          status: "failed",
          error: "Agent finished without calling fn_task_done",
          steps: [{ id: "s1", title: "x", status: "in-progress" }] as any,
        }),
      ]),
      updateTask: vi.fn(),
      logEntry: vi.fn(),
      moveTask: vi.fn(),
    } as unknown as TaskStore;

    const executor = { resumeOrphaned: vi.fn().mockResolvedValue(undefined) } as any;
    const coordinator = new RestartRecoveryCoordinator(store, executor);
    await coordinator.recoverInterruptedRuns();

    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(executor.resumeOrphaned).toHaveBeenCalledTimes(1);
  });
});

/*
FNXC:WorkflowLifecycleColumns 2026-07-31-23:20:

THE INVARIANT: restart recovery sweeps the board's OWN wip lane.

THE FLAGGED QUERY, NOW CONVERTED. The note this replaces was correct that the `listTasks({ column })`
QUERY was the live filter and the `.filter` beneath it a redundant re-assertion — so converting the
predicate alone would have dropped a census count and changed nothing, because the board's wip rows
were never listed. On a renamed board this recovery did not run at all: an engine restart left
interrupted tasks stuck with no requeue.

THREE LAYERS, and naming them is the point, because the previous two conversions in this class each
hid a second one behind the first:

  1. the QUERY — fixed here, project-level (`resolveProjectColumnsForRoles`), since no task is in hand
     before the read;
  2. the redundant `.filter` — DELETED rather than converted; re-asserting the column the query just
     selected on adds nothing, and a second copy of a rule is how a read and its filter drift;
  3. the move DESTINATION — FN-207 now derives it from the live source through the contained-
     backward helper, so WIP returns to hold and review can never jump to Planning.

REVERT PROOF, measured: restore `listTasks({ column: "in-progress" })` and the renamed case requeues
nothing.
*/
describe("restart recovery resolves the board's own wip lane", () => {
  const RENAMED_IR = {
    version: "v2", id: "wf-renamed", name: "renamed", nodes: [], edges: [],
    columns: [
      { id: "backlog", name: "Backlog", traits: [{ trait: "intake" }, { trait: "hold" }] },
      { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    ],
  };

  function renamedStore(tasksByColumn: Record<string, unknown[]>) {
    const selection = { workflowId: "wf-renamed", stepIds: [] as string[] };
    return {
      listWorkflowDefinitions: vi.fn(async () => [{ ir: RENAMED_IR }]),
      getTaskWorkflowSelection: () => selection,
      getTaskWorkflowSelectionAsync: async () => selection,
      getWorkflowDefinition: async () => ({ ir: RENAMED_IR }),
      listTasks: vi.fn(async ({ column }: { column: string }) => tasksByColumn[column] ?? []),
      getTask: vi.fn(async (id: string) => Object.values(tasksByColumn).flat().find((task: any) => task.id === id)),
      updateTask: vi.fn().mockResolvedValue({}),
      logEntry: vi.fn().mockResolvedValue(undefined),
      moveTask: vi.fn().mockResolvedValue(undefined),
    } as unknown as TaskStore;
  }

  const interrupted = (id: string, column: string) =>
    createTask({ id, column, status: "failed", error: "Agent finished without calling fn_task_done", steps: [] } as never);

  it("requeues an interrupted task sitting in a RENAMED wip lane", async () => {
    // Pre-fix: the query asked for "in-progress", got nothing, and the restart recovery no-opped.
    const store = renamedStore({ building: [interrupted("FN-1", "building")] });
    const coordinator = new RestartRecoveryCoordinator(store, { resumeOrphaned: vi.fn().mockResolvedValue(undefined) } as never);

    await coordinator.recoverInterruptedRuns();

    expect(store.updateTask).toHaveBeenCalledWith("FN-1", expect.objectContaining({ status: "stuck-killed" }));
  });

  it("still skips a PAUSED task — the only thing the deleted filter contributed", async () => {
    // Removing the redundant column re-assertion must not remove the pause guard with it.
    const paused = { ...interrupted("FN-2", "building"), paused: true };
    const store = renamedStore({ building: [paused] });
    const coordinator = new RestartRecoveryCoordinator(store, { resumeOrphaned: vi.fn().mockResolvedValue(undefined) } as never);

    await coordinator.recoverInterruptedRuns();

    expect(store.updateTask).not.toHaveBeenCalled();
  });
});

/*
FNXC:WorkspaceReviewEvidence 2026-11-24-00:05 (RUFU-466):
The shipped capture guard (RUFU-519) refuses a workspace card whose member checkout vanished, and the
park it leaves behind (`status: "failed"` plus the wrapped classification) was admitted by NO arm of this
family: the session-start arms key on `Refusing to start coding agent in ...`, which that sentence never
contains. SANE-538 therefore sat terminalized with `merge_retries=0`, no audit row, no notification.

These cases pin the DEDICATED matcher and, just as strictly, what it must NOT claim: the honest floor
(`workspace-member-base-unresolvable`, a commit genuinely absent from the CORRECT member store) and the
session-start family, whose shared matcher has three CLI/dashboard retry surfaces behind it and stays
byte-identical.
*/
describe("isWorkspaceMemberCheckoutMissingFailure / review admission (RUFU-466)", () => {
  const MEMBER = "lager-2026";
  const MISSING_PATH = "/repo/.fusion/worktrees/sane-538/lager-2026";

  /** Exactly what `WorkspaceMemberEvidenceError` says for reasonCode `member-worktree-missing`. */
  const memberError = new WorkspaceMemberEvidenceError(MEMBER, MISSING_PATH, "member-worktree-missing");
  const classification = `workspace-member-worktree-missing:${MEMBER}`;
  const memberMessage = `Workspace repository "${MEMBER}" has no worktree at ${MISSING_PATH}; the path resolves to an enclosing repository, so its evidence cannot be measured there.`;

  /** Bare typed classification. */
  const bare = classification;
  /** Behind the merger-ai wrapper. */
  const oneWrapper = `Cannot capture fresh merge evidence for workspace task SANE-538: ${classification} - ${memberMessage}`;
  /** Behind both wrappers, i.e. the literal `task.error` of a parked card. */
  const bothWrappers = `AUTO_MERGE_RETRY_REJECTED: ${oneWrapper}`;
  /** The pre-RUFU-519 shape parked on live cards such as SANE-538: raw git stderr behind the wrapper. */
  const legacyRawStderr = [
    "AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-538:",
    "Command failed: git rev-parse --verify 08646aed96e0f9852036e0173a7b693d7ccbb0d3^{commit}",
    "fatal: Needed a single revision",
  ].join("\n");
  const sessionStart = `Refusing to start coding agent in missing worktree: ${MISSING_PATH}`;

  const parked = (overrides: Partial<Task> = {}): Task => createTask({
    column: "in-review",
    status: "failed",
    error: bothWrappers,
    ...overrides,
  });

  it("emits the classification the matcher hunts for (producer and matcher cannot drift)", () => {
    // The matcher keys on a shared constant, so the shipped error must still read byte-for-byte as pinned.
    expect(memberError.classification).toBe(classification);
    expect(isWorkspaceMemberCheckoutMissingFailure(memberError.classification)).toBe(true);
  });

  it.each([
    ["bare typed classification", bare],
    ["behind the merger-ai wrapper", oneWrapper],
    ["behind both wrappers (the parked row)", bothWrappers],
    ["the pre-RUFU-519 raw-stderr shape", legacyRawStderr],
  ])("admits the member-missing refusal %s", (_label, error) => {
    expect(isWorkspaceMemberCheckoutMissingFailure(error)).toBe(true);
  });

  it("never admits the honest floor: a base missing from the CORRECT member store", () => {
    const unresolvable = new WorkspaceMemberEvidenceError(MEMBER, MISSING_PATH, "member-base-unresolvable");
    expect(unresolvable.classification).toBe(`workspace-member-base-unresolvable:${MEMBER}`);
    expect(isWorkspaceMemberCheckoutMissingFailure(unresolvable.classification)).toBe(false);
    expect(isWorkspaceMemberCheckoutMissingFailure(
      `AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-538: ${unresolvable.classification} - ${unresolvable.message}`,
    )).toBe(false);
    // Even a sentence carrying both literals fails closed toward the floor, not toward recovery.
    expect(isWorkspaceMemberCheckoutMissingFailure(`${bothWrappers} ${unresolvable.classification}`)).toBe(false);
  });

  /*
  FNXC:WorkspacePathMigration 2026-12-12-22:52 (RUFU-569):
  The stale-project-path class shares the missing-member class's recovery owner: same remedy (the next
  acquisition re-derives the member path from the current root and rewrites the entry), and the
  preserved `workspaceWorktrees` map is the progress this recovery must not lose. Both base codes stay
  out: `workspace-member-base-unresolvable` fails closed FIRST even when the stale literal rides the
  same sentence, and `member-base-unrecorded` carries neither admitted prefix.
  */
  it("admits the stale-project-path refusal bare and behind both wrappers", () => {
    const stalePath = "/old-project/.fusion/worktrees/sane-423/lager-2026";
    const outside = new WorkspaceMemberEvidenceError(MEMBER, stalePath, "member-worktree-outside-project");
    const outsideClassification = `workspace-member-worktree-outside-project:${MEMBER}`;
    expect(outside.classification).toBe(outsideClassification);
    expect(isWorkspaceMemberCheckoutMissingFailure(outsideClassification)).toBe(true);
    expect(isWorkspaceMemberCheckoutMissingFailure(
      `Cannot capture fresh merge evidence for workspace task SANE-423: ${outsideClassification} - ${outside.message}`,
    )).toBe(true);
    expect(isWorkspaceMemberCheckoutMissingFailure(
      `AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-423: ${outsideClassification} - ${outside.message}`,
    )).toBe(true);
  });

  it("never admits a base code alongside the stale class", () => {
    const outsideClassification = `workspace-member-worktree-outside-project:${MEMBER}`;
    const unresolvable = new WorkspaceMemberEvidenceError(MEMBER, MISSING_PATH, "member-base-unresolvable");
    expect(isWorkspaceMemberCheckoutMissingFailure(`${outsideClassification} ${unresolvable.classification}`)).toBe(false);
    const unrecorded = new WorkspaceMemberEvidenceError(MEMBER, MISSING_PATH, "member-base-unrecorded");
    expect(isWorkspaceMemberCheckoutMissingFailure(unrecorded.classification)).toBe(false);
    expect(isWorkspaceMemberCheckoutMissingFailure(
      `AUTO_MERGE_RETRY_REJECTED: ${unrecorded.classification} - ${unrecorded.message}`,
    )).toBe(false);
  });

  it("a failed-status stale-project-path park admits the member-checkout arm and NOT the merge-active arm", () => {
    const outsideClassification = `workspace-member-worktree-outside-project:${MEMBER}`;
    const task = parked({
      error: `AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-423: ${outsideClassification}`,
    });
    expect(isRecoverableWorkspaceMemberCheckoutReviewFailure(task, REVIEW_LANES)).toBe(true);
    expect(isMergeActiveMissingWorktreeSessionStartFailure(task, REVIEW_LANES)).toBe(false);
    expect(isRecoverableMissingWorktreeReviewFailure(task, REVIEW_LANES)).toBe(true);
    // The session-start family still refuses it: this refusal is not a session start.
    expect(isMissingWorktreeSessionStartFailure(task.error ?? "")).toBe(false);
  });

  it("does not claim a session-start refusal, which stays with its own arms", () => {
    expect(isWorkspaceMemberCheckoutMissingFailure(sessionStart)).toBe(false);
    expect(isMissingWorktreeSessionStartFailure(sessionStart)).toBe(true);
  });

  it("leaves the shared session-start matchers untouched by this class", () => {
    // Three CLI/dashboard retry surfaces key on these two; neither may start claiming this class.
    expect(isMissingWorktreeSessionStartFailure(bothWrappers)).toBe(false);
    // The optional second parameter is the caller's RESOLVED answer; pass it explicitly both ways so this
    // assertion never depends on legacy-lane membership instead.
    expect(isInReviewMissingWorktreeSessionStartFailure(parked(), true)).toBe(false);
    expect(isInReviewMissingWorktreeSessionStartFailure(parked(), false)).toBe(false);
    // A session-start taxonomy honest about its own scope: this refusal is not a session start.
    expect(classifyMissingWorktreeSessionStartFailure(bothWrappers)).toBe("unknown");
  });

  it("a failed-status member-missing park admits the new arm and NOT the merge-active arm", () => {
    // This class arrives only as a failed park at the merge door, never as a `merging*` status, so it
    // routes the review family and never the merge-active family.
    const task = parked();
    expect(isRecoverableWorkspaceMemberCheckoutReviewFailure(task, REVIEW_LANES)).toBe(true);
    expect(isMergeActiveMissingWorktreeSessionStartFailure(task, REVIEW_LANES)).toBe(false);
    expect(isRecoverableMissingWorktreeReviewFailure(task, REVIEW_LANES)).toBe(true);
  });

  it("keeps the merge-active arm for a merging-status session-start park (non-regression)", () => {
    const task = parked({ status: "merging" });
    const sessionStartTask = { ...task, error: sessionStart };
    expect(isMergeActiveMissingWorktreeSessionStartFailure(sessionStartTask, REVIEW_LANES)).toBe(true);
    expect(isRecoverableMissingWorktreeReviewFailure(sessionStartTask, REVIEW_LANES)).toBe(true);
    expect(isRecoverableWorkspaceMemberCheckoutReviewFailure(sessionStartTask, REVIEW_LANES)).toBe(false);
  });

  it("keeps the session-start progress/no-progress arms admitting what they admitted before", () => {
    const withProgress = parked({ error: sessionStart, steps: [{ status: "done" } as never] });
    expect(isRecoverableMissingWorktreeReviewFailureWithProgress(withProgress, REVIEW_LANES)).toBe(true);
    expect(isRecoverableMissingWorktreeReviewFailureNoProgress(withProgress, REVIEW_LANES)).toBe(false);
  });

  it.each([
    ["paused", { paused: true }],
    ["outside every review lane", { column: "done" }],
    ["not a failed park", { status: null }],
    ["carrying no error at all", { error: null }],
  ])("rejects a member-missing-shaped card that is %s", (_label, overrides) => {
    expect(isRecoverableWorkspaceMemberCheckoutReviewFailure(parked(overrides), REVIEW_LANES)).toBe(false);
    expect(isRecoverableMissingWorktreeReviewFailure(parked(overrides), REVIEW_LANES)).toBe(false);
  });

  it("admits on a RENAMED review lane when the caller supplies the resolved set", () => {
    const renamed: ReadonlySet<string> = new Set(["signoff", "in-review"]);
    expect(isRecoverableWorkspaceMemberCheckoutReviewFailure(parked({ column: "signoff" }), renamed)).toBe(true);
    expect(isRecoverableWorkspaceMemberCheckoutReviewFailure(parked({ column: "signoff" }), REVIEW_LANES)).toBe(false);
  });

  it("rejects non-string errors rather than stringifying them", () => {
    expect(isWorkspaceMemberCheckoutMissingFailure(undefined)).toBe(false);
    expect(isWorkspaceMemberCheckoutMissingFailure(new Error(bothWrappers))).toBe(false);
    expect(isWorkspaceMemberCheckoutMissingFailure(null)).toBe(false);
  });

  it.each([
    "Not a valid object name",
    "not a git repository",
  ])("admits the legacy wrapper paired with the `%s` refusal", (stderr) => {
    expect(isWorkspaceMemberCheckoutMissingFailure(
      `AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-538: fatal: ${stderr}`,
    )).toBe(true);
  });

  it("does not admit bare git stderr that carries no workspace-evidence wrapper", () => {
    // An unrelated rev-parse failure must not be swept as if the checkout were the problem.
    expect(isWorkspaceMemberCheckoutMissingFailure("fatal: Needed a single revision")).toBe(false);
    expect(isWorkspaceMemberCheckoutMissingFailure("git rev-parse --verify deadbeef failed")).toBe(false);
  });
});
