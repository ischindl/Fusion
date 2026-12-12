import type { AgentHeartbeatRun } from "@fusion/core";

/*
FNXC:HeartbeatSessionDecline 2026-11-30-06:01 (review-budget-waste):
A wake can close its own run before any task session opens. Every arm below runs after `startRun` (so a run row
exists and carries the caller's `contextSnapshot.taskId`) and BEFORE the provider session is constructed, and each
one settles the run with a fixed `resultJson.reason`. After that reason nothing is running behind the card: no
session, no tools, no verdict, and nothing that will ever settle the ledger row the wake was woken for.

The vocabulary lives HERE, exported, because the only consumer that can act on it is a lane that dispatched the
wake and has nothing else to read: `review-dispatch-sweep.ts`'s containment. A lane that re-typed these strings is
a lane that silently stops seeing the refusal the moment a producer renames one — the exact producer/matcher drift
this repository's refusal-ownership rule forbids. So the arms in `agent-heartbeat.ts` write THESE constants, and the
matcher reads them; no literal is written twice.

Deliberately NOT in this set, because each can be written while a real session exists or existed:
`heartbeat_model_unavailable` (also written by the catch/finally around a session that threw),
`wake_superseded` (the arm's own comment says another owner is doing this work, so a session may be live),
`heartbeat_progress_budget_exhausted` and `idle_preflight_noop` (both reached after a session ran),
`budget_threshold_exceeded` / `engine_paused` (timer-source only, so unreachable for an `automation` review wake),
and the `memory_consolidation*` trio (a consolidation wake carries no card).
*/
export const HEARTBEAT_PRE_SESSION_DECLINE_REASONS = {
  budgetExhausted: "budget_exhausted",
  globalPause: "global_pause",
  throttleCooldown: "throttle-cooldown",
  invalidState: "invalid_state",
  noAssignment: "no_assignment",
  taskNotFound: "task_not_found",
  terminalTask: "terminal_task",
  checkoutConflict: "checkout_conflict",
  worktreeBaseRefreshBlocked: "worktree_base_refresh_blocked",
  taskBaseDiverged: "task_base_diverged",
  overlapAcquisitionParked: "overlap_acquisition_parked",
  worktreeAcquisitionFailed: "worktree_acquisition_failed",
} as const;

export type HeartbeatPreSessionDeclineReason =
  (typeof HEARTBEAT_PRE_SESSION_DECLINE_REASONS)[keyof typeof HEARTBEAT_PRE_SESSION_DECLINE_REASONS];

/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
The producer-side CHECKOUT class of the pre-session declines: the members whose refusal proves the wake could
not reach the card's checkout. Derived member-by-member from `HEARTBEAT_PRE_SESSION_DECLINE_REASONS` above,
never re-typed: the module header's drift rule applies with full force here - a consumer that re-types a
string silently stops seeing the refusal the moment a producer renames one, which is exactly what the
existing source ratchet in `review-dispatch-session-decline.test.ts` catches. This subset lives in the
PRODUCING module because the decline vocabulary is owned here; the RUFU-559 close-naming tests read it from
here and nowhere else.

The deliberately-excluded reasons stay excluded: each of them can be written while a real session exists or
existed (see the header list), so none of them is checkout evidence. This subset adds no member and removes
none - it is a partition of the existing set, not a widening of it.
*/
export const HEARTBEAT_CHECKOUT_DECLINE_REASONS = {
  checkoutConflict: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.checkoutConflict,
  worktreeBaseRefreshBlocked: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.worktreeBaseRefreshBlocked,
  taskBaseDiverged: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.taskBaseDiverged,
  overlapAcquisitionParked: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.overlapAcquisitionParked,
  worktreeAcquisitionFailed: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.worktreeAcquisitionFailed,
} as const;

export type HeartbeatCheckoutDeclineReason =
  (typeof HEARTBEAT_CHECKOUT_DECLINE_REASONS)[keyof typeof HEARTBEAT_CHECKOUT_DECLINE_REASONS];

const CHECKOUT_DECLINE_REASONS: ReadonlySet<string> = new Set<string>(
  Object.values(HEARTBEAT_CHECKOUT_DECLINE_REASONS),
);

/** Whether a named decline is one of the producer-side checkout-class refusals. */
export function isHeartbeatCheckoutDeclineReason(reason: string): reason is HeartbeatCheckoutDeclineReason {
  return CHECKOUT_DECLINE_REASONS.has(reason);
}

const PRE_SESSION_DECLINE_REASONS: ReadonlySet<string> = new Set<string>(
  Object.values(HEARTBEAT_PRE_SESSION_DECLINE_REASONS),
);

/**
 * Which named decline closed this wake's own run before a session opened, or null when the wake gave no such
 * proof. Null is the fail-closed answer and it means "leave whatever this wake was woken for alone":
 * - no run, a still-`active` run, or a run with no recorded `reason` → a session may be running right now;
 * - a reason outside the named list → this arm never proved the absence of a session, so it asserts nothing.
 */
export function heartbeatWakeDeclinedBeforeSession(
  run: AgentHeartbeatRun | null | undefined,
): HeartbeatPreSessionDeclineReason | null {
  if (!run || run.status === "active") return null;
  const reason = run.resultJson?.reason;
  if (typeof reason !== "string") return null;
  return PRE_SESSION_DECLINE_REASONS.has(reason)
    ? reason as HeartbeatPreSessionDeclineReason
    : null;
}
