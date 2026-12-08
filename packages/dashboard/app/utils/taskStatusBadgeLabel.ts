/*
FNXC:MergeQueue 2026-07-15-10:45:
AI merge sets task.status to reviewing/landing for most of the live merge window. Board/list badges must never show those raw engine strings; map the full active-merge pipeline to operator-facing Merging… (and Merging fixes… for merging-fix).
*/
import type { TFunction } from "i18next";
import type { Task } from "@fusion/core";
import { isActiveMergeStatus } from "../../../core/src/merge/active-merge-status";

/*
FNXC:TaskStatusBadge 2026-07-22-00:00:
FN-8475 restores truthful status visibility: Coding (Ideas) deliberately plans in Todo,
so a real non-queued task status must not be hidden based only on its board column.
Queued remains an intake-only presentation exclusion at TaskCard and ListView call sites.
*/
export function hasTaskStatusBadge(status: string | null | undefined): boolean {
  return typeof status === "string" && status.trim().length > 0;
}

export interface TaskWipLifecycleBadgeContext {
  /** True when the task's resolved workflow column occupies an implementation/WIP slot. */
  isWipColumn: boolean;
  /** The resolved workflow column name, when board metadata has loaded. */
  lifecycleLabel?: string | null;
  /**
   * The one card this one is waiting on, when the engine has named it. `null` means the engine asserts no
   * wait, and the lifecycle label stays authoritative.
   */
  blockerTaskId?: string | null;
}

/*
FNXC:TaskStatusBadge 2026-11-26-16:12 (RUFU-1232):
One place decides which card a waiter names, so no surface can read the two blocker columns differently.
`overlapBlockedBy` wins: it is the file-scope/lease wait the EXECUTOR wrote when it withheld this card, while
`blockedBy` is the declared dependency edge. The engine's own writes outrank the authored graph.
*/
export function getTaskNamedBlockerId(task: { overlapBlockedBy?: string | null; blockedBy?: string | null }): string | null {
  return task.overlapBlockedBy?.trim() || task.blockedBy?.trim() || null;
}

/*
FNXC:TaskStatusBadge 2026-11-26-16:12 (RUFU-1232):
"Blocked by <id>" is the operator-facing sentence for a card that occupies an implementation slot and cannot
leave it until another card delivers. Kept separate from "Queued behind <id>" on purpose: that copy belongs to
a card waiting for a slot, this one to a card that already holds a slot and is doing nothing in it.
*/
export function getTaskBlockedBehindBadgeLabel(t: TFunction<"app">, blockerTaskId: string | null): string | null {
  return blockerTaskId ? t("tasks.statusBlockedBehind", "Blocked by {{taskId}}", { taskId: blockerTaskId }) : null;
}

/*
Engine tokens that mean "nothing is running on this card". A blocker chip is honest only on these: on any
other status an agent is on the card, and a badge claiming a wait the engine contradicts is the same class of
lie in the opposite direction.
*/
const WAITING_ENGINE_STATUSES = new Set(["queued", "contention-hold"]);

export function isWaitingEngineStatus(status: string | null | undefined): boolean {
  return !status || !status.trim() || WAITING_ENGINE_STATUSES.has(status.trim());
}

/*
FNXC:TaskStatusBadge 2026-11-26-16:12 (RUFU-1232) - operator: "does not bother me that WIP fills up, it
bothers me that a card blinks In progress while it plainly cannot move because another card blocks it":
Measured 2026-11-26T16:05Z, seven cards sat in the implementation lane with `status = "queued"` and
`overlap_blocked_by` naming their blocker (RUFU-825 -> RUFU-687, RUFU-737 -> RUFU-524, RUFU-572 -> RUFU-825,
RUFU-537 -> RUFU-486, RUFU-627 -> RUFU-563, RUFU-610 -> RUFU-486, RUFU-486 -> RUFU-524 - a two-deep chain
inside WIP), and NONE of them rendered a status chip at all. The reason was structural precedence, not a
missing string: `showQueuedBadge` excludes WIP columns, the status badge excludes `visualStatus === "queued"`,
and the WIP lifecycle badge returned `null` for any non-empty status - so the ready-made "Queued behind X"
copy inside `getTaskStatusLabel` was unreachable for exactly the cards it describes, and the lane header plus
lane color were the only words the card carried.

The fix is in THIS authority rather than at one call site: a WIP card whose engine status says nothing is
running and whose blocker is named states the blocker, in place of both the lane label and the bare token.
Cards that are genuinely running keep their existing status label untouched.
*/
/*
FNXC:TaskStatusBadge 2026-08-08-03:02:
A WIP lifecycle role supplies a badge only when the persisted status is empty: engine status,
pause, workflow-gate, and other call-site precedence remains authoritative. Resolve WIP from
workflow traits before calling this helper so renamed/custom implementation lanes receive their
own lifecycle label; metadata gaps retain the safe legacy "In progress" fallback without writing
that presentation state back to task.status.

FNXC:TaskStatusBadge 2026-11-26-16:12 (RUFU-1232) widens exactly one clause of that rule: a named blocker may
speak even while a status token is present, because the token is itself the waiting token (`queued`). The
rest holds - a card whose status says an agent is on it still never takes a lifecycle or blocker chip.
*/
export function getTaskWipLifecycleBadgeLabel(
  status: string | null | undefined,
  t: TFunction<"app">,
  { isWipColumn, lifecycleLabel, blockerTaskId }: TaskWipLifecycleBadgeContext,
): string | null {
  if (!isWipColumn) return null;
  if (blockerTaskId && isWaitingEngineStatus(status)) {
    return getTaskBlockedBehindBadgeLabel(t, blockerTaskId);
  }
  if (hasTaskStatusBadge(status)) return null;
  return lifecycleLabel?.trim() || t("tasks.statusInProgress", "In progress");
}

/*
FNXC:TaskStatusConsistency 2026-08-05-03:49:
A planner agent-log event can reach the shared board snapshot before the status update that changes
`needs-replan` to `planning`. Its `recentAgentActivityAt` is written only after the log proves it is
newer than the row, so this is explicit live-planner evidence rather than arrival-order guessing.
Use it only for the parked-revision token while the event is inside the five-minute live window and
the engine is not globally paused: undefined status remains unknown and an idle needs-replan card
remains Queued to revise. TaskCard, both ListView paths, and task detail share this predicate so a
modal that has already fetched planning cannot contradict the board during that short SSE gap.

FNXC:TaskStatusConsistency 2026-08-05-04:54:
A parseable historical log is not liveness. The transient `needs-replan` override expires after the
shared five-minute heartbeat window and is suppressed during global pause, returning the operator to
Queued to revise instead of leaving every affected surface stuck on Planning.
*/
export const PLANNER_ACTIVITY_LIVE_WINDOW_MS = 5 * 60_000;

export interface TaskPlanningActivityOptions {
  globalPaused?: boolean;
  now?: number;
}

export function isTaskPlanningActive(
  task: Pick<Task, "status" | "recentAgentActivityAt">,
  { globalPaused = false, now = Date.now() }: TaskPlanningActivityOptions = {},
): boolean {
  if (task.status === "planning") return true;
  if (globalPaused || typeof task.recentAgentActivityAt !== "string") return false;
  /*
  FNXC:PlanningBadgeTruthfulness 2026-12-08-02:44:
  The fresh-planner-log arm no longer requires `needs-replan`; a NULL status joins it. Measured on
  RUFU-1403 (2026-12-08): triage's dispatch `status:"planning"` write never landed because the
  planning lifecycle lock timed out (PLANNING_FENCE_UNAVAILABLE 02:04:21Z / 02:12:43Z) while the
  plan work item ran with a live lease and the planner was writing the spec. Every badge predicate
  read that row as idle, so the card rendered "Ready" — a false idle signal on a card whose planner
  was working at that moment. The stamp this arm reads (`recentAgentActivityAt`) is client-only,
  lane-gated to intake/hold columns and planner-role log rows (useTasks
  addRecentPlannerActivityForFreshAgentLog), and the five-minute window expires, so the arm decays
  back to the idle badges on its own when the planner goes quiet. Every OTHER durable status stays
  excluded: failed/queued/reviewing rows are not planning claims and must not pulse as one.
  */
  if (task.status != null && task.status !== "" && task.status !== "needs-replan") return false;

  const activityAt = Date.parse(task.recentAgentActivityAt);
  return Number.isFinite(activityAt)
    && activityAt <= now
    && now - activityAt <= PLANNER_ACTIVITY_LIVE_WINDOW_MS;
}

/*
FNXC:TaskStatusBadge 2026-08-01-01:30 (operator: "make the badges more descriptive"):
Three waiting states read as ACTIVITY on the board and made healthy queueing look broken:
"Revising" while merely queued for a replan slot, and bare "queued" while parked behind another
task's file-scope lease (the reason lived only in a log line). The badge now names the wait:
"Queued to revise" (idle needs-replan) and "Queued behind FN-XXXX" (overlap lease). Liveness and
the overlap id are caller-supplied so this stays a pure mapper; omitted → legacy labels, so every
existing caller keeps its behavior.
*/
export interface TaskStatusBadgeContext {
  /** True when no agent session is live for the card (queued, not running). */
  idle?: boolean;
  /** The task currently holding the overlapping file-scope lease, when queued behind one. */
  overlapBlockedBy?: string | null;
  /** FNXC:WorkspaceContention 2026-08-23-06:50: durable scheduling-wait copy is passed by every badge host. */
  sessionContentionWaitReason?: string | null;
  /** Persisted shared recovery cadence; present only while an owner has scheduled another pass. */
  recoveryRetryCount?: number | null;
  /*
  FNXC:ReseedLaneDiscriminator 2026-11-12-14:54 (RUFU-575):
  The two reseed values name the lane that gave up on its pass (planning vs execution), but the operator
  copy is one thing for both: an automatic owner re-seeded this card's work. The badge therefore keeps one
  label across the pair, and the lane distinction stays where it is consumed — the retry/wedge predicates.
  */
  recoveryDisposition?: "pending" | "verification-pending" | "escalated-reseed" | "escalated-execution-reseed";
  nextRecoveryAt?: string | null;
  /** Explicit operator control and external holds remain stationary by policy, not stranded. */
  userPaused?: boolean;
  paused?: boolean;
  awaitingApproval?: boolean;
  externalBlocked?: boolean;
}

export function getTaskStatusBadgeLabel(
  status: string | null | undefined,
  t: TFunction<"app">,
  /*
  FNXC:TaskStatusBadge 2026-07-19-02:55 (U12 / R2 / R11):
  Workflow-step state wins over the raw status vocabulary. A card whose Plan Review is running
  reads "Plan Review" — the step's own IR-declared name — instead of the engine token "planning"
  or "needs-replan". Pass `getRunningWorkflowStepLabel(task)` here; omit it and the legacy status
  mapping below is unchanged, so every existing caller keeps its behavior.
  */
  workflowStepLabel?: string,
  context?: TaskStatusBadgeContext,
): string {
  /*
  FNXC:TaskStatusBadge 2026-07-19-09:40:
  Every active-merge status ("merging", "merging-pr", "merging-fix", "reviewing", "landing") must
  win over a still-running workflow-step label (a pre-merge step's startedAt-without-completedAt
  state can survive into the merge pipeline). Checking the status before the workflow-step override
  enforces this for every caller (TaskCard, ListView grouped rows, ListView table rows) instead of
  relying on per-call-site pre-checks. "merging-fix" keeps its distinct "Merging fixes…" label.
  */
  if (isActiveMergeStatus(status)) {
    return status === "merging-fix"
      ? t("tasks.statusMergingFix", "Merging fixes…")
      : t("tasks.statusMerging", "Merging…");
  }
  /*
  FNXC:RecoveryVisibility 2026-10-06-15:28:
  Recovery cadence is durable task state, so every board host can name an owned automatic
  wait without exposing an internal error. Explicit stationary controls remain more specific
  than a stale retry counter and are never presented as an automatic recovery.
  */
  if (context?.externalBlocked) return t("tasks.externalBlock.title", "Blocked");
  // Terminal and failure badges retain their explicit lifecycle truth over stale pause/retry metadata.
  const canOverrideLifecycleStatus = status !== "done" && status !== "failed";
  if (canOverrideLifecycleStatus && (context?.userPaused || context?.paused)) return t("tasks.statusPaused", "Paused");
  if (canOverrideLifecycleStatus && context?.awaitingApproval) return t("tasks.awaitingApproval", "Awaiting Approval");
  if (canOverrideLifecycleStatus && (context?.recoveryDisposition === "escalated-reseed" || context?.recoveryDisposition === "escalated-execution-reseed")) {
    return t("tasks.statusRecoveryReseed", "Recovery reseeded");
  }
  if (canOverrideLifecycleStatus && (context?.recoveryDisposition === "verification-pending" || (typeof context?.recoveryRetryCount === "number" && context.recoveryRetryCount > 0))) {
    return t("tasks.statusRecoveryPending", "Recovery pending");
  }
  if (workflowStepLabel) return workflowStepLabel;
  if (!status) return "";
  /*
  FNXC:TaskStatusBadge 2026-07-22-09:22:
  FN-8493 requires operator copy "Revising" while a revise/replan cycle is in progress. Keep the
  engine token "needs-replan" unchanged and map centrally so board cards and list rows agree.
  */
  if (status === "needs-replan") {
    // Idle = waiting for a planning slot; the live revise cycle shows as "Revising"/step label.
    return context?.idle
      ? t("tasks.statusReplanQueued", "Queued to revise")
      : t("tasks.statusReplan", "Revising");
  }
  /* FNXC:WorkspaceContention 2026-08-23-06:50: contention used to clear status and appear as an unexplained column regression. */
  /* FNXC:ExternalBlockUx 2026-08-28-04:56: Blocked is durable operator copy, while contention and queued states remain waiting vocabulary. */
  if (status === "blocked") {
    return t("tasks.externalBlock.title", "Blocked");
  }
  if (status === "contention-hold") {
    return context?.sessionContentionWaitReason
      ? t("tasks.statusWaitingOn", "Waiting on {{reason}}", { reason: context.sessionContentionWaitReason })
      : t("tasks.statusWaiting", "Waiting");
  }
  if (status === "queued" && context?.overlapBlockedBy) {
    return t("tasks.statusQueuedBehind", "Queued behind {{taskId}}", { taskId: context.overlapBlockedBy });
  }
  /*
  FNXC:TaskStatusBadge 2026-08-01-03:20 (operator: one queued family, like the planning badge):
  Raw "queued" (scheduler capacity/dependency marker) previously fell through to the verbatim
  lowercase engine token. Map it so every queued state reads as the same badge family.
  */
  if (status === "queued") {
    return t("tasks.statusQueued", "Queued");
  }
  /*
  FNXC:TaskStatusBadge 2026-07-26-14:05:
  "planning" is an engine token, not operator copy, and it was only ever hidden because U12's
  workflow-step override happened to cover the same cards. Now that the Plan Review gate has its own
  badge, callers suppress the step-name override while that badge renders — which uncovered the raw
  lowercase token underneath. Map it to the same "Planning" copy the transient-planner badge already
  uses so the two paths cannot read differently.
  */
  if (status === "planning") {
    return t("tasks.statusPlanning", "Planning");
  }
  return status;
}
