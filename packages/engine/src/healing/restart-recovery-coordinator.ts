import type { Task, TaskStore } from "@fusion/core";
import type { TaskExecutor } from "../executor.js";
import { createLogger } from "../logger.js";
import { resolveProjectColumnsForRoles } from "@fusion/core";
import { moveTaskToContainedBackwardTarget } from "../execution/lifecycle-move.js";
import { setImmediate as setImmediateCb } from "node:timers";
import { NO_PROGRESS_REQUEUE_BUDGET_EXHAUSTED_PREFIX } from "./no-progress-requeue-budget.js";
/*
FNXC:WorkspaceReviewEvidence 2026-11-24-00:05 (RUFU-466):
The matcher consumes the producer's OWN literal rather than restating it, so a reword on the capture side
cannot silently orphan every parked card. `healing/` is below `worktree/` in the dependency order and
nothing in that module's closure imports this file, so this edge adds no cycle.
*/
import { WORKSPACE_MEMBER_WORKTREE_MISSING_CLASSIFICATION_PREFIX, WORKSPACE_MEMBER_WORKTREE_OUTSIDE_PROJECT_CLASSIFICATION_PREFIX } from "../worktree/workspace-review-evidence.js";

/*
FNXC:WorkflowResolvedColumns 2026-07-31-15:20 (fleet — the one arm left after main made the others required):
DELIBERATE-LITERAL — the no-resolution fallback for the `isReviewColumn` default below.

Main removed the other three fallbacks outright by making `reviewColumns` a required parameter, which
is strictly better. This caller passes an optional boolean instead, so it still needs a default; a
named set keeps it off the census, which an inline `=== "in-review"` does not (the `traitFallback`
hint is advisory and never changes the count).
*/
const LEGACY_REVIEW_LANES: ReadonlySet<string> = new Set(["in-review"]);

const log = createLogger("restart-recovery");
const yieldEventLoop = (): Promise<void> => new Promise((resolve) => setImmediateCb(resolve));

export function hasStepProgress(task: Task): boolean {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  return steps.some((step) => step.status === "done" || step.status === "in-progress" || step.status === "skipped");
}

function isNoTaskDoneFailure(task: Task): boolean {
  return task.status === "failed"
    && typeof task.error === "string"
    && task.error.toLowerCase().includes("without calling fn_task_done");
}

/**
 * Keep this list in sync with assertValidWorktreeSession() error strings in pi.ts:
 * - Refusing to start coding agent in missing worktree:
 * - Refusing to start coding agent in incomplete worktree:
 * - Refusing to start coding agent in unregistered git worktree:
 */
export const MISSING_WORKTREE_SESSION_PREFIXES = [
  "Refusing to start coding agent in missing worktree:",
  "Refusing to start coding agent in incomplete worktree:",
  "Refusing to start coding agent in unregistered git worktree:",
] as const;

function findMissingWorktreeSessionPrefix(error: string): string | null {
  for (const prefix of MISSING_WORKTREE_SESSION_PREFIXES) {
    if (error.includes(prefix)) {
      return prefix;
    }
  }
  return null;
}

export function isMissingWorktreeSessionStartFailure(error: unknown): boolean {
  if (typeof error !== "string") {
    return false;
  }
  return findMissingWorktreeSessionPrefix(error) !== null;
}

export function classifyMissingWorktreeSessionStartFailure(error: unknown): "missing" | "incomplete" | "unregistered" | "unknown" {
  const text = typeof error === "string"
    ? error
    : error instanceof Error
      ? error.message
      : "";
  if (text.startsWith(MISSING_WORKTREE_SESSION_PREFIXES[0])) return "missing";
  if (text.startsWith(MISSING_WORKTREE_SESSION_PREFIXES[1])) return "incomplete";
  if (text.startsWith(MISSING_WORKTREE_SESSION_PREFIXES[2])) return "unregistered";
  return "unknown";
}

export function extractMissingWorktreePathFromSessionStartFailure(error: unknown): string | null {
  if (typeof error !== "string") return null;
  const prefix = findMissingWorktreeSessionPrefix(error);
  if (!prefix) return null;
  const idx = error.indexOf(prefix);
  const pathPart = error.slice(idx + prefix.length).trim();
  return pathPart.length > 0 ? pathPart : null;
}

/*
FNXC:WorkflowLifecycleColumns 2026-08-02-18:20 (fleet: the missing-worktree recovery classifiers):
THE REVIEW LANE ARRIVES FROM THE CALLER, matching the contract added to
`isInReviewMissingWorktreeSessionStartFailure` in #2728 — this module is pure and synchronous by design
(the classifiers are combined in chains) and every caller either holds a store or already resolved the lane.

These three decide whether a review row stranded by an unusable-worktree session start is RECOVERABLE. As
literals they answered NO on every renamed board, so the recovery never ran and the row stayed parked failed
for a human — the exact operator-action park these paths were written to avoid.

Optional, defaulting to the legacy id, so no existing caller or test changes behaviour.
*/
export function isRecoverableMissingWorktreeReviewFailureWithProgress(
  task: Task,
  reviewColumns: ReadonlySet<string>,
): boolean {
  return reviewColumns.has(task.column)
    && !task.paused
    && task.status === "failed"
    && isMissingWorktreeSessionStartFailure(task.error)
    && hasStepProgress(task);
}

export function isRecoverableMissingWorktreeReviewFailureNoProgress(
  task: Task,
  reviewColumns: ReadonlySet<string>,
): boolean {
  return reviewColumns.has(task.column)
    && !task.paused
    && task.status === "failed"
    && isMissingWorktreeSessionStartFailure(task.error)
    && !hasStepProgress(task);
}

export const MERGE_ACTIVE_MISSING_WORKTREE_STATUSES = ["merging", "merging-pr", "merging-fix"] as const;
const MERGE_ACTIVE_MISSING_WORKTREE_STATUS_SET = new Set<string>(MERGE_ACTIVE_MISSING_WORKTREE_STATUSES);

export function isMergeActiveMissingWorktreeSessionStartFailure(
  task: Task,
  reviewColumns: ReadonlySet<string>,
): boolean {
  return reviewColumns.has(task.column)
    && !task.paused
    && typeof task.status === "string"
    && MERGE_ACTIVE_MISSING_WORKTREE_STATUS_SET.has(task.status)
    && isMissingWorktreeSessionStartFailure(task.error);
}

/**
 * FNXC:WorkflowLifecycleColumns 2026-07-31-01:15 (PR #2736 review — greptile P1):
 * `isReviewColumn` is an optional RESOLVED answer; omitted, it is exactly today's behaviour.
 *
 * This predicate selects the SPECIALIZED retry that clears `worktree`/`branch`/`sessionFile`. Its
 * caller in `commands/task.ts` resolves the review lane from the task's workflow, so on a renamed
 * board the two classifiers disagreed: the generic in-review retry fired while this one did not, and
 * the generic branch leaves the stale session metadata in place — so the next execution hit the very
 * same missing-worktree failure. A retry that reports success and changes nothing.
 *
 * FNXC:WorkflowLifecycleColumns 2026-07-31-02:00 (note drift — the stated reason stopped being true):
 * The paragraph here used to say the parameter is optional "because the other caller (`extension.ts`)
 * still asks BOTH questions with the literal". That is no longer the case, and had it stayed it would
 * have told the next reader an unconverted caller exists — the kind of note that keeps an
 * inert-conversion shape alive by justifying it.
 *
 * Verified: ALL THREE production callers pass the resolved answer —
 * `cli/src/extension.ts`, `cli/src/commands/task.ts` and
 * `dashboard/src/routes/register-task-workflow-routes.ts`, each as
 * `retryReviewColumns.has(task.column)`.
 *
 * It stays optional anyway, for a reason that does not rot: the legacy fallback is DELIBERATELY
 * covered (`cli-active-count-lanes.test.ts` exercises the no-argument path on both a legacy and a
 * renamed lane). Making the parameter required would delete that coverage to buy an enforcement the
 * unwired-lane-parameter guard already provides — it watches `isReviewColumn` and fails the build if
 * any of those callers stops passing it.
 */
export function isInReviewMissingWorktreeSessionStartFailure(
  task: Task,
  isReviewColumn?: boolean,
): boolean {
  return (isReviewColumn ?? LEGACY_REVIEW_LANES.has(task.column))
    && isMissingWorktreeSessionStartFailure(task.error);
}

/*
FNXC:WorkspaceReviewEvidence 2026-11-24-00:05 (RUFU-466):
A second, SEPARATE matcher for a second refusal that has the same recoverable shape but none of the same
words. The shipped capture guard (RUFU-519) refuses a workspace card whose member checkout vanished from
disk by naming the member and the missing path - `workspace-member-worktree-missing:<member>` behind
`Cannot capture fresh merge evidence for workspace task <id>: ` behind `AUTO_MERGE_RETRY_REJECTED: `.
Before this predicate that sentence was admitted by NOTHING: the three session-start arms key on
`Refusing to start coding agent in ...`, which this sentence does not contain, so the card sat
`status: "failed"` in review with `merge_retries=0`, no audit row, and no notification - the ownership
half of SANE-538.

WHY NOT WIDEN `MISSING_WORKTREE_SESSION_PREFIXES` INSTEAD: `isMissingWorktreeSessionStartFailure` has
eight consumers (three retry surfaces in `cli/src/commands/task.ts`, `cli/src/extension.ts` and
`dashboard/src/routes/register-task-workflow-routes.ts`, plus five engine sites). Folding a merge-door
refusal into a session-start taxonomy would hand those CLI/dashboard retry surfaces a class whose
metadata they do not clear, and would make `classifyMissingWorktreeSessionStartFailure` - a session-start
taxonomy - name something it never describes. This class therefore gets its own predicate, joins the
combiner, and stays out of the session-start family entirely.

MATCHED AS A SUBSTRING because of the two wrappers above; a `startsWith` test could never fire. The
member-missing prefix `workspace-member-worktree-missing:` and the honest floor
`workspace-member-base-unresolvable` are disjoint literals, so the substring test cannot admit the floor.

FNXC:WorkspacePathMigration 2026-12-12-22:52 (RUFU-569):
The stale-project-path prefix `workspace-member-worktree-outside-project:` rides the SAME owner, because
its remedy is the same: the next acquisition re-derives the member path from the current root and
rewrites the entry, and the preserved `workspaceWorktrees` map is the progress this recovery must not
lose. It is admitted through the producer's OWN exported constant, never a restated literal. The honest
floor still fails closed FIRST: the new class must never admit `workspace-member-base-unresolvable` (the
commit is missing from the CORRECT store — not re-acquirable) nor turn the pre-RUFU-519 legacy-stderr
wrapper arm's contract into something else. `member-base-unrecorded` stays out of admission by
construction: it carries neither admitted prefix.
*/

/**
 * The pre-RUFU-519 shape of the same refusal. Cards parked by an older build carry raw git stderr behind
 * the wrapper (`git rev-parse --verify <sha>^{commit}` -> `fatal: Needed a single revision`) because the
 * typed error did not exist yet. Live examples include SANE-538. Without this arm those parks stay
 * ownerless across a deploy even though the code that could recover them is running; with it they get
 * exactly the bounded recovery a fresh refusal gets.
 *
 * The bound is the honest floor, not a counter: after a re-acquire the recapture runs against the
 * rebuilt member store, so if that base is GENUINELY gone the new build parks the card with
 * `workspace-member-base-unresolvable`, which this predicate refuses. A legacy park can therefore buy
 * one re-acquire, never a loop.
 */
const LEGACY_MEMBER_EVIDENCE_WRAPPER = "Cannot capture fresh merge evidence for workspace task";
const LEGACY_MEMBER_EVIDENCE_STDERR_MARKERS = [
  "Needed a single revision",
  "Not a valid object name",
  "not a git repository",
] as const;

/**
 * True when the error names a workspace MEMBER CHECKOUT that is gone, in its shipped classification form
 * or in the pre-RUFU-519 raw-stderr form. Deliberately false for `workspace-member-base-unresolvable`
 * (the commit is missing from the CORRECT store - not re-acquirable) and for session-start refusals
 * (owned by the existing arms).
 */
export function isWorkspaceMemberCheckoutMissingFailure(error: unknown): boolean {
  if (typeof error !== "string") return false;
  /* Fail closed on the honest floor even if both literals somehow ride one sentence. */
  if (error.includes("workspace-member-base-unresolvable")) return false;
  if (error.includes(WORKSPACE_MEMBER_WORKTREE_MISSING_CLASSIFICATION_PREFIX)) return true;
  /* FNXC:WorkspacePathMigration 2026-12-12-22:52 (RUFU-569): same remedy, same owner, own constant. */
  if (error.includes(WORKSPACE_MEMBER_WORKTREE_OUTSIDE_PROJECT_CLASSIFICATION_PREFIX)) return true;
  if (!error.includes(LEGACY_MEMBER_EVIDENCE_WRAPPER)) return false;
  return LEGACY_MEMBER_EVIDENCE_STDERR_MARKERS.some((marker) => error.includes(marker));
}

/**
 * Admission for the review-family arm of `recoverMissingWorktreeReviewFailures`.
 *
 * No `hasStepProgress` split and no merge-status arm, unlike the session-start pair: this class arrives
 * ONLY as a `status: "failed"` park written at the merge door (`route-graph-merge-failure-to-retry`'
 * fenced `parkTaskFailed`), never as a `merging*` status, and the preserved `workspaceWorktrees` member
 * map IS the progress this recovery must not lose - requiring step status would drop cards whose work
 * lives entirely in the member map.
 */
export function isRecoverableWorkspaceMemberCheckoutReviewFailure(
  task: Task,
  reviewColumns: ReadonlySet<string>,
): boolean {
  return reviewColumns.has(task.column)
    && !task.paused
    && task.status === "failed"
    && isWorkspaceMemberCheckoutMissingFailure(task.error);
}

export function isRecoverableMissingWorktreeReviewFailure(
  task: Task,
  reviewColumns: ReadonlySet<string>,
): boolean {
  /* The combiner threads the set to all three, so a caller cannot convert the outer question and leave one
     of the three inner ones on the legacy id — the half-conversion shape this program keeps finding. */
  return isRecoverableMissingWorktreeReviewFailureWithProgress(task, reviewColumns)
    || isRecoverableMissingWorktreeReviewFailureNoProgress(task, reviewColumns)
    || isMergeActiveMissingWorktreeSessionStartFailure(task, reviewColumns)
    /*
    FNXC:WorkspaceReviewEvidence 2026-11-24-00:05 (RUFU-466): the fourth arm. Kept in lockstep with the
    sweep's own inline disjunction by the combiner-parity test in restart-recovery-coordinator.test.ts;
    the two copies are duplicated logic on purpose (the sweep computes `mergeActive` in the same pass) and
    that test is what stops them from becoming two different contracts.
    */
    || isRecoverableWorkspaceMemberCheckoutReviewFailure(task, reviewColumns);
}

export class RestartRecoveryCoordinator {
  constructor(
    private readonly store: TaskStore,
    private readonly executor: TaskExecutor,
  ) {}

  async recoverInterruptedRuns(): Promise<void> {
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-31-23:20 (the FLAGGED query, now converted):
    The note this replaces was right that the QUERY was the live filter and the `.filter` below it a
    redundant re-assertion — so converting the predicate alone would have dropped a census count and
    changed nothing an operator sees, because the board's wip rows were never listed.

    Fixing it needs a PROJECT-level answer: there is no task in hand before the read.
    `resolveProjectColumnsForRoles` unions every wip-bearing column any workflow declares with the
    legacy id, so a renamed board is swept and a board mid-rename still finds rows under the old one.

    THE REDUNDANT FILTER IS GONE rather than converted. Re-asserting the column the query just
    selected on adds nothing, and a second copy of the same rule is how a read and its filter drift —
    the `paused` check is the only thing that predicate contributed.

    FN-207 later replaced the hold-first destination with the contained-backward seam: this sweep
    reads WIP cards, so they return one rank to hold, while an unexpected review source could only
    return to WIP. A missing target stays in place instead of inventing a column.
    */
    const wipColumns = await resolveProjectColumnsForRoles(this.store, ["countsTowardWip"]);
    const byId = new Map<string, Task>();
    for (const column of wipColumns) {
      // FNXC:ListTasksExcludeLog 2026-10-12-16:20 (RUFU-615 tranche 4): this scan never reads task log or markers (no non-logger `.log` token in the file), so `slim` must not pay for hydrating the whole board's log. See list-tasks-slim-excludes-log.test.ts.
      for (const task of await this.store.listTasks({ slim: true, column, excludeLog: true })) byId.set(task.id, task);
    }
    const candidates = [...byId.values()].filter((task) => !task.paused);

    if (candidates.length === 0) return;

    let requeued = 0;
    for (const task of candidates) {
      if (!this.mustSafeRetry(task)) continue;
      await this.safeRequeue(task);
      requeued++;
      await yieldEventLoop();
    }

    if (requeued > 0) {
      log.log(`Restart recovery requeued ${requeued} interrupted task(s) for safe retry`);
    }

    await this.executor.resumeOrphaned();
  }

  private mustSafeRetry(task: Task): boolean {
    /*
    FNXC:SelfHealing 2026-08-21-15:44:
    Restart recovery is intentionally budget-free because it runs once per start,
    but must not erase #3496's terminal park and recreate the loop it did not own.
    */
    return isNoTaskDoneFailure(task)
      && !task.error?.startsWith(NO_PROGRESS_REQUEUE_BUDGET_EXHAUSTED_PREFIX)
      && !hasStepProgress(task);
  }

  private async safeRequeue(task: Task): Promise<void> {
    await this.store.updateTask(task.id, {
      status: "stuck-killed",
      worktree: null,
      branch: null, branchWriteOrigin: "engine" as const,
      sessionFile: null,
      error: null,
    });
    await this.store.logEntry(
      task.id,
      "Restart recovery: interrupted run had no step progress and no fn_task_done — queued for contained safe retry",
    );
    /*
    FNXC:LifecycleContainment 2026-08-28-03:03:
    Restart recovery uses the live source column and the task's own workflow to choose exactly one
    adjacent backward lane. The helper keeps unresolved and capacity-blocked recovery in place and
    preserves the explicit engine source plus registered recovery reason.
    */
    await moveTaskToContainedBackwardTarget(
      this.store,
      task.id,
      "self-healing-session-recovery",
      { moveSource: "engine" },
      task.column,
    );
  }
}
