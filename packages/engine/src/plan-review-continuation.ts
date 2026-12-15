import {
  computeWorkflowIrPin,
  isTaskBlockedOnApproval,
  isPlanReviewSatisfied,
  isUnplannedSeedPrompt,
  isFastExecutionMode,
  isWorkItemClaimProvenNonLive,
  // FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315): the pre-check and the stranded classifier ask
  // the slot question the unique index answers (`kind = 'task' AND state IN (…)`), not a state-only question.
  defendsTaskContinuationSlot,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowWorkItem,
} from "@fusion/core";
// FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): one claim-lapse decision, consumed
// here as a row predicate over rows this pre-check already hydrated — the same decision the store's seed
// transaction makes in SQL, never a second opinion about the same row.
import { workItemClaimOccupancyWindows, PLANNER_LOG_SILENCE_FLOOR_MS } from "./workflows/claim-liveness.js";
/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325): the freshness leg's two pure helpers are imported from
the sweep that owns them, so the seed seam and the expired-claim sweep cannot disagree about which owners are
planning-lane claims or what the tri-state answer means (RUFU-466).
*/
import { decidePlannerLogLeg, isPlanningLaneClaimOwner } from "./self-healing/expired-claim-reconciliation.js";
import { resolvePreReleasePlanReviewNode } from "./execution/hold-release.js";
import {
  classifyPersistedPlanHandoff,
  LEGACY_NULL_PLAN_HANDOFF_STALE_MS,
} from "./planning-handoff-recovery.js";

export type StrandedHoldContinuationReason =
  | "not-hold-column" | "fast-lane" | "no-pre-release-review" | "active-continuation"
  | "plan-review-passed" | "seed-prompt" | "prompt-missing" | "triage-owned"
  | "planning-recovery-owned"
  | "retry-owned"
  | "awaiting-approval"
  | "paused" | "engine-paused" | "live" | "too-fresh" | "auto-merge-off" | "ready";

/** The durable outcome of resuming a manually approved pre-release Plan Review. */
export type ApprovedPlanReviewHandoffResult = {
  resumed: boolean;
  reason: "seeded" | "not-plan-in-place" | "awaiting-approval" | "paused" | "needs-replan"
    | "active-continuation" | "plan-review-passed" | "retry-owned";
  workItemId?: string;
};

/**
 * FNXC:StrandedHoldContinuation 2026-07-26-12:00:
 * Both normal specification completion and FN-8592 self-healing use this
 * single continuation shape. Reads intentionally include every work-item kind:
 * an active non-task continuation means the graph is not idle, even though the
 * newly seeded continuation itself remains kind `task` for processor parity.
 */
/*
FNXC:PlanningHandoffAtomicity 2026-08-13-04:20:
The bail-reason union is exported so the runtime reaction's quiet-park set stays type-linked to it:
a rename or new reason here must be a compile error at the consumer, not a silent behavior change.
"no-pre-release-plan-review" exists because a workflow with no pre-release Plan Review node (or a
plan-review gate living in a WIP column) is a legitimate configuration — the reaction must treat
that bail as a quiet park, not an anomaly worth retries and warnings.
*/
export type PlanReviewSeedBailReason =
  | "no-pre-release-plan-review"
  | "active-continuation"
  | "plan-review-passed"
  | "awaiting-approval"
  | "paused"
  | "retry-owned";

export async function seedPreReleasePlanReviewContinuation(
  store: TaskStore,
  task: Task,
  ir: WorkflowIr,
  options: {
    atomic?: boolean;
    retirePredecessorId?: string;
    /*
    FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325): optional injected freshness leg. Absent = today's
    behavior; present, the seed refuses to dispose of a planning-lane claim whose planner agent-log is fresh
    or unprovable (see the guard below).
    */
    plannerLogFreshness?: (taskId: string) => Promise<number | undefined>;
    plannerLogSilenceFloorMs?: number;
  } = {},
): Promise<{
  seeded: boolean;
  reason?: PlanReviewSeedBailReason;
  workItemId?: string;
}> {
  const node = resolvePreReleasePlanReviewNode(ir);
  if (!node || node.column !== task.column) return { seeded: false, reason: "no-pre-release-plan-review" };
  /*
  FNXC:PlanApprovalHold 2026-07-27-19:30 (U7 / R4):
  Arming a runnable continuation is starting AI work on this card, so the parks
  belong here at the seam rather than in each caller. Both callers already
  pre-checked something — the runtime's `onSpecifyComplete` reaction checks the
  pause flags, FN-8592's self-healing sweep checks its own fuller predicate — but
  NEITHER checked the approval hold, and the seeder itself checked nothing.

  Why that mattered: the manual plan-approval gate parks the card by RETURNING
  EARLY from `finalizeApprovedTask` after writing `status: "awaiting-approval"`,
  while `specifyTask` announces completion unconditionally afterwards. For a
  plan-in-place card (`node.column === task.column` — Coding (Ideas), or a
  `needs-replan` revision resting in the default workflow's `todo`) the guard
  above passes, so a Plan Review run was armed for a plan the operator had not
  approved yet. The pause check is added alongside it because a seam that starts
  work must refuse every operator park, not the subset its callers happened to
  filter.
  */
  if (isTaskBlockedOnApproval(task)) return { seeded: false, reason: "awaiting-approval" };
  if (task.paused === true || task.userPaused === true) return { seeded: false, reason: "paused" };
  /*
  FNXC:StrandedGateRetry 2026-10-13 (STAS-299):
  A card-level failure park is the same kind of operator/agent-owned hold as the two above, and this
  is the same seam: arming a continuation is starting AI work on the card. Self-healing stamps a
  stranded hold-lane card `failed` precisely so that a HUMAN-SIZED decision owns the next move (any
  retry surface recognises the status and discharges it non-destructively); silently re-seeding the
  gate here would auto-retry a park whose whole purpose is to be retried deliberately.
  */
  if (task.status === "failed" || task.status === "stuck-killed") return { seeded: false, reason: "retry-owned" };
  const items = await store.listWorkflowWorkItemsForTask(task.id);
  /*
  FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
  The normal planning handoff names its own just-finished plan work item via
  `retirePredecessorId`. That row is often still `running` here because triage
  announces completion BEFORE its finally block marks the row terminal, so counting
  it as "active" made the seeder bail on its own predecessor and strand the card
  until FN-8592 self-healing re-seeded it ~10 minutes later. The predecessor is
  excluded from this advisory pre-check and retired atomically with the successor
  install inside the store operation; any OTHER active row still blocks the seed.
  */
  const active = items.filter((item) =>
    defendsTaskContinuationSlot(item)
    && item.id !== options.retirePredecessorId
    /*
    FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
    This pre-check is ADVISORY, which is exactly why it has to resolve the claim itself. It returns
    `{ seeded: false, reason: "active-continuation" }` and never reaches the store, so a card whose only
    active `kind:'task'` row carries a dead lease was refused here before any in-transaction check could
    disagree — the lease stayed a fact no read consulted, which is the whole defect clause 6 names. The
    rows are already hydrated at this point, so this is the row-predicate consumption of the SAME decision
    the store's SQL makes; the two cannot hold different opinions (RUFU-466).

    Excluding a proven-dead row here does not install anything by itself: it only lets the call proceed to
    the conditional seed, which re-asks the question in its own transaction and disposes of the row there,
    under the task advisory lock. A live lease still blocks the seed exactly as it did.
    */
    && !isWorkItemClaimProvenNonLive(item, workItemClaimOccupancyWindows()));
  if (active.length > 0) return { seeded: false, reason: "active-continuation" };
  /*
  FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
  THE SEED-SIDE FRESHNESS GUARD — the second surface the RUFU-1154 incident shape reaches.

  Measured at this seam: the advisory pre-check above EXCLUDES a proven-non-live running row (RUFU-1222
  clause 6, correct for a dead session), and the store's in-transaction partition (`partitionUnclaimed-
  Continuations` under the task advisory lock) then RETIRES that row (`claim-read-unclaimed:`) and installs
  the successor. For a DEAD planner that is the designed hand-off; for a LIVE planner whose lease simply
  lapsed (the RUFU-1154 shape: agent-log growing, no renewal write after install) it cancels the claim of a
  session that is still working and opens the door to a second planner on the same card.

  The guard: when a freshness leg is wired, any running planning-lane claim (triage: or the dispatch prefix —
  the same discriminator the sweep consumes) that the pre-check would exclude as proven-non-live is re-asked
  through the planner's OWN agent-log. Fresh or unprovable -> refuse with `active-continuation` (an honest
  named bail: the card has an active continuation; the existing token is reused deliberately because
  `PlanReviewSeedBailReason` is type-linked to the consumers' quiet-park mappings, and a new token would be
  a consumer compile change this card does not ask for). Silent past the shared floor -> the seed proceeds
  exactly as today, so a genuinely abandoned planner is still recovered.

  The caller's own predecessor (`retirePredecessorId`) is NEVER guarded: retiring it is the spec-complete
  handoff's own designed transition, not a third party cancelling live work. Default (leg absent) is today's
  behavior unchanged.
  */
  if (options.plannerLogFreshness) {
    const windows = workItemClaimOccupancyWindows();
    const disposedPlanningClaims = items.filter((item) =>
      item.state === "running"
      && item.id !== options.retirePredecessorId
      && isPlanningLaneClaimOwner(item.leaseOwner)
      && isWorkItemClaimProvenNonLive(item, windows));
    if (disposedPlanningClaims.length > 0) {
      const answer = await options.plannerLogFreshness(task.id).catch(() => undefined);
      const leg = decidePlannerLogLeg(
        answer,
        Date.now(),
        options.plannerLogSilenceFloorMs ?? PLANNER_LOG_SILENCE_FLOOR_MS,
      );
      if (leg !== "silent") return { seeded: false, reason: "active-continuation" };
    }
  }
  // FNXC:StrandedHoldContinuation 2026-07-26-16:10:
  // A terminal predecessor is still part of this task's durable run history.
  // Use all items (not the zero active count) for the identity suffix so a
  // stranded card with a failed/cancelled prior continuation can be reseeded
  // as a new row instead of attempting to requeue that terminal row.
  const continuationSequence = items.length;
  const input = {
    runId: `${task.id}:planning-continuation:${node.id}:${continuationSequence}`,
    taskId: task.id,
    nodeId: node.id,
    kind: "task" as const,
    state: "runnable" as const,
    stableWorkflowRunId: `${task.id}:${ir.name}`,
    continuationSequence,
    waitReason: "planning" as const,
    sourceColumn: task.column,
    targetColumn: task.column,
    irHash: computeWorkflowIrPin(ir, node.id).irHash,
  };
  /*
  FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
  A caller that names a predecessor gets the atomic conditional seed regardless of the
  `atomic` flag: the pre-check above is advisory (outside any transaction), so the
  retire-predecessor + idle-recheck + successor-install must all land in ONE store
  transaction under the task lock for the handoff to be ordering-proof.
  */
  if (options.retirePredecessorId) {
    return store.seedStrandedPlanReviewContinuation(input, {
      retirePredecessorId: options.retirePredecessorId,
      claimLiveness: workItemClaimOccupancyWindows(),
    });
  }
  if (options.atomic) return store.seedStrandedPlanReviewContinuation(input, { claimLiveness: workItemClaimOccupancyWindows() });
  const item = await store.replaceActiveTaskWorkflowContinuation(input);
  return { seeded: true, workItemId: item.id };
}

/**
 * FNXC:PlanApprovalDispatch 2026-08-05-01:57:
 * Dashboard approval clears the human hold but does not own Plan Review's verdict or capacity
 * boundary. This public engine seam resumes the graph by atomically seeding its normal runnable
 * continuation only after approval is durable. The conditional store writer serializes every
 * concurrent continuation writer, preserves terminal history, and refuses duplicate active work.
 *
 * Approval callers must hold `withPlanningLifecycleLock` around their state transition and this
 * handoff. A failed seed leaves ordinary stranded-continuation recovery as the restart owner;
 * this seam never manufactures a satisfied review result or a capacity continuation.
 */
export async function resumeApprovedPlanReviewHandoff(
  store: TaskStore,
  task: Task,
  ir: WorkflowIr,
): Promise<ApprovedPlanReviewHandoffResult> {
  const node = resolvePreReleasePlanReviewNode(ir);
  if (!node || node.column !== task.column) return { resumed: false, reason: "not-plan-in-place" };
  if (isTaskBlockedOnApproval(task)) return { resumed: false, reason: "awaiting-approval" };
  if (task.paused === true || task.userPaused === true) return { resumed: false, reason: "paused" };
  if (task.status === "needs-replan") return { resumed: false, reason: "needs-replan" };
  /*
  FNXC:StrandedGateRetry 2026-10-13 (STAS-299):
  An approval is an explicit operator action, and an explicit action is an honest exit from the
  failure park — the same principle by which an operator retry/edit clears the skip-bypass taint.
  Discharging it here is what keeps Approve working after STAS-299: the seeder below refuses to arm
  work onto a card that reports a failure park, so without this an operator approving a stranded
  plan would get a silent no-op that even stranded-continuation recovery now refuses to restart.
  */
  let current = task;
  if (current.status === "failed" || current.status === "stuck-killed") {
    current = await store.updateTask(current.id, { status: null, error: null });
  }

  const seeded = await seedPreReleasePlanReviewContinuation(store, current, ir, { atomic: true });
  if (seeded.seeded) return { resumed: true, reason: "seeded", workItemId: seeded.workItemId };
  // FNXC:PlanningHandoffAtomicity 2026-08-13-04:20: the no-node bail now carries its own reason
  // token; this seam already pre-checked the node above, so map it to its legacy result name.
  return {
    resumed: false,
    reason: seeded.reason === undefined || seeded.reason === "no-pre-release-plan-review"
      ? "not-plan-in-place"
      : seeded.reason,
  };
}

/**
 * FNXC:StrandedHoldContinuation 2026-07-26-12:00:
 * This pure shared definition prevents the hold-release warning and recovery
 * sweep from drifting. `active-continuation` and `plan-review-passed` are quiet
 * non-candidates here; after a candidate has been freshly rechecked, the same
 * tokens represent an audit-worthy race loss from the conditional store op.
 */
export function evaluateStrandedHoldContinuation(input: {
  task: Pick<Task,
    | "id" | "title" | "description" | "column" | "status" | "executionMode" | "paused" | "userPaused" | "pausedReason"
    | "approvedPlanFingerprint" | "awaitingApprovalReason" | "workflowStepResults" | "updatedAt" | "steps"
    | "worktree" | "firstExecutionAt" | "executionStartedAt"
  >;
  columnFlags: { hold?: boolean; intake?: boolean };
  ir: WorkflowIr;
  continuations: WorkflowWorkItem[];
  stepResults: Task["workflowStepResults"];
  effectiveSettings: { autoMerge?: boolean };
  enginePaused: boolean;
  promptContent: string | null;
  live: boolean;
  stalenessMs: number;
  graceMs: number;
  now?: number;
}): { stranded: boolean; candidate: boolean; reason: StrandedHoldContinuationReason } {
  /*
  FNXC:StrandedHoldPlanningLane 2026-12-07-04:05 (RUFU-1322):
  THE PLANNING LANE, not the hold lane. This guard used to read `!columnFlags.hold`, which made the
  `columnFlags.intake` arm further down (`planning-recovery-owned`, added by
  FNXC:PlanningDependencyReseed 2026-08-04) UNREACHABLE: an intake-trait column returned `not-hold-column`
  before that arm could ever be consulted, so the reason existed only as dead code and the classifier's own
  vocabulary lied about who owns a card. Widening admits hold OR intake; `resolvePreReleasePlanReviewNode`
  below stays the binding constraint, so a card whose plan-review node is pinned to another column still
  answers `no-pre-release-review`, and a WIP / review / terminal lane is still refused here. The reason
  token `not-hold-column` is kept: it is the shipped vocabulary `hold-release.ts` and four test files
  already match, and renaming it would churn callers for no behavioural gain.
  */
  if (!input.columnFlags.hold && !input.columnFlags.intake) return { stranded: false, candidate: false, reason: "not-hold-column" };
  /*
  FNXC:FastLane 2026-08-29-02:55:
  A Fast card is deliberately plan-less. Stranded-hold recovery must never seed its Plan Review
  continuation merely because its bootstrap prompt looks unlike a completed specification.
  */
  if (isFastExecutionMode(input.task)) return { stranded: false, candidate: false, reason: "fast-lane" };
  const review = resolvePreReleasePlanReviewNode(input.ir);
  if (!review || review.column !== input.task.column) return { stranded: false, candidate: false, reason: "no-pre-release-review" };
  /*
  FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315):
  This guard used a state-only scope, so a stranded card whose only active row was a foreign kind — measured:
  STAS-511's `runnable` `merge`-kind row from a `completion-handoff:` run, unleased, retry_after NULL, row clock
  unmoved for ~40 h — was classified `active-continuation` and never seeded by the sweep that exists to seed it.
  `seedPreReleasePlanReviewContinuation` has the same predicate, so the sweep and the seed cannot hold different
  opinions about the same row (RUFU-466).
  */
  if (input.continuations.some((item) => defendsTaskContinuationSlot(item))) return { stranded: false, candidate: false, reason: "active-continuation" };
  if (input.stepResults?.some(isPlanReviewSatisfied)) return { stranded: false, candidate: false, reason: "plan-review-passed" };
  if (input.promptContent === null) return { stranded: false, candidate: false, reason: "prompt-missing" };
  if (isUnplannedSeedPrompt(input.promptContent, input.task.id, input.task.title, input.task.description)) return { stranded: false, candidate: false, reason: "seed-prompt" };
  if (input.task.status === "planning" || input.task.status === "needs-replan") return { stranded: false, candidate: false, reason: "triage-owned" };
  /*
  FNXC:StrandedGateRetry 2026-10-13 (STAS-299):
  The failure park self-healing stamps on a hold-lane card (and the `stuck-killed` park the watchdog
  stamps) is owned by the retry contract, not by this sweep: a retry discharges it and re-arms the
  gate through the graph. Naming the owner here keeps the sweep quiet on a parked card instead of
  re-seeding the very gate whose death produced the park — an auto-retry of a park that exists to be
  retried deliberately.
  */
  if (input.task.status === "failed" || input.task.status === "stuck-killed") return { stranded: false, candidate: false, reason: "retry-owned" };
  /*
  FNXC:PlanningDependencyReseed 2026-08-04-04:10:
  A pre-U11 planning handoff can have a real PROMPT, persisted parsed steps, and
  null status before lifecycle recovery publishes approval/continuation state.
  On a merged intake+hold lane that shape also looks like a stranded Plan Review
  continuation. Give the conservative legacy shape to exactly one owner: planning
  lifecycle recovery. Ordinary null-status held cards remain continuation-owned.

  FNXC:StrandedHandoffOwnerGap 2026-12-08-04:54:
  The handoff must fire only for a card the planning-recovery owner will actually
  recover. `recoverApprovedTask` (triage.ts) recovers the `legacy-null` shape ONLY
  when the task has zero graph work items — its `legacyNullStatusCandidate` arm
  requires `continuationReader.length === 0`. This guard classified on task fields
  alone, so a card whose graph already ran but never produced a plan-review
  continuation (measured: RUFU-1402 — two `plan|succeeded` work items, no
  plan-review row, null status, real PROMPT + persisted steps) was reported here as
  `planning-recovery-owned` while recoverApprovedTask REFUSED it for having work
  items. The card fell between two owners: this sweep would not seed it, planning
  recovery would not finalize it, and it stranded 2h+ with no claimant. The
  `continuations.length === 0` precondition scopes the handoff to genuine pre-U11
  reseeds (the graph never ran); a card with graph evidence that did not hand off
  stays continuation-owned and THIS sweep seeds its Plan Review — exactly what the
  "ordinary null-status held cards remain continuation-owned" sentence above always
  meant. Active continuations are already refused by the `active-continuation` guard
  above, so this only reroutes terminal-only continuations; the two existing
  `planning-recovery-owned` tests pass `continuations: []` and are unaffected.
  */
  if (input.columnFlags.intake
    && input.continuations.length === 0
    && classifyPersistedPlanHandoff(input.task, {
      now: input.now ?? Date.now(),
      hasLivePlanningWork: input.live,
      legacyStaleMs: LEGACY_NULL_PLAN_HANDOFF_STALE_MS,
      requirePersistedSteps: true,
    }) === "legacy-null") {
    return { stranded: false, candidate: false, reason: "planning-recovery-owned" };
  }
  /*
  FNXC:PlanApprovalHold 2026-07-27-19:30 (U7 / R4):
  An approval-held card is not stranded — it is exactly where the operator's
  pending decision left it, so re-seeding would run Plan Review on an unapproved
  plan. Reported as a CANDIDATE (like `paused`, unlike `triage-owned`) because the
  block is an operator park that clears on its own: once the decision lands the
  card becomes repairable again, and the audit distinction between "quiet
  non-candidate" and "race loss" should still apply to it.
  Placed before `paused` so the STATUS-only hold shape — the one the plan-approval
  gate actually writes, with no pause flag — is matched at all.
  */
  if (isTaskBlockedOnApproval(input.task)) return { stranded: false, candidate: true, reason: "awaiting-approval" };
  if (input.task.paused || input.task.userPaused) return { stranded: false, candidate: true, reason: "paused" };
  if (input.enginePaused) return { stranded: false, candidate: true, reason: "engine-paused" };
  if (input.live) return { stranded: false, candidate: true, reason: "live" };
  if (input.stalenessMs < input.graceMs) return { stranded: false, candidate: true, reason: "too-fresh" };
  if (input.effectiveSettings.autoMerge === false) return { stranded: false, candidate: true, reason: "auto-merge-off" };
  return { stranded: true, candidate: true, reason: "ready" };
}
