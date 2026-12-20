import {
  buildTaskExternalBlockReport,
  classifyTerminalFailureAutoRecovery,
  hasOutstandingTerminalFailureAutoRecoveryClaim,
  isPreMergeGateReseedBudgetExhaustedPark,
  isPreMergeStepsNotRunRefusal,
  PRE_MERGE_GATE_RESEED_BUDGET_WEDGE_REASON_KEY,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  // FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562): the descriptor key, the park writer, and the Retry allow-list
  // that releases the park all read this one symbol, so the operator notice cannot drift from the remedy.
  STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
  taskCarriesPlanningSpecTimeoutEvidence,
  /*
  FNXC:WithheldAdmissionVeto 2026-12-03-10:40 (RUFU-1203 Step 3): imported from core rather than restated.
  The freshness floor, the three-episode enumeration, and the shape validation are ONE rule there, consumed
  by this lane's veto and by the engine's aggregate stagnation premise; a local copy would let the per-card
  veto and the board-wide alert disagree about whether the same episode is alive.
  */
  liveWithheldAdmissionEpisode,
  formatWipAdmissionStallWait,
  type LiveWithheldAdmissionEpisode,
  type TaskExternalBlockReport,
  type TaskStallReasonCode,
  type TerminalFailureAutoRecoveryDecision,
  type Task,
} from "@fusion/core";
import { hasTransientMergeRecoveryOwner } from "../errors/transient-merge-error-classifier.js";
import { NO_PROGRESS_REQUEUE_BUDGET_EXHAUSTED_PREFIX } from "../healing/no-progress-requeue-budget.js";
import { EXECUTION_DISPATCH_LOOP_EXHAUSTED_PREFIX } from "../refusal-park-tokens.js";
import { describeWorkflowPrincipalFenceRequirement, getPlanningFencePark } from "../planning-handoff-recovery.js";
/*
FNXC:DeterministicSpecRejection 2026-11-08-04:20 (RUFU-485):
The park predicate and the sentinel come from the lane's own leaf module, not from a copy of the string:
the writer, the owner sweep, and this alert must agree on one prefix or a card can be parked, owned, and
silent at the same time.
*/
import { isDeterministicSpecValidationParkError } from "../healing/deterministic-spec-rejection.js";
/*
FNXC:PromptWriteOutputBudget 2026-11-30-08:10 (RUFU-1067):
Same rule RUFU-485 states for its own arm: the predicate and the sentinel come from the lane's leaf module,
never from a copy of the string, or a card can be parked, owned, and silent at once.
*/
import { isPromptWriteOutputBudgetParkError } from "../healing/prompt-write-output-budget.js";

/** A bounded, operator-safe description of a task that cannot make progress. */
export interface TaskWedgeDescriptor {
  reasonKey: string;
  reason: string;
  action: string;
  gate?: string;
  /** Present only for an accepted external-block freeze; never use raw task error prose. */
  externalBlockReport?: TaskExternalBlockReport;
}

/** Durable evidence that a failed snapshot remains assigned to a bounded automatic recovery path. */
export interface TaskRecoveryOwner {
  kind: "scheduled-recovery" | "transient-merge-retry";
}

/*
FNXC:TaskWedgeNotifications 2026-08-05-04:53:
Mailbox and push wedge alerts mean an operator must act. A failed snapshot with
both scheduler retry fields, or an in-budget transient-merge retry marker, is
still owned by Fusion and must not create an actionable notification episode.
*/
export function describeTaskRecoveryOwner(task: Task): TaskRecoveryOwner | null {
  if (hasTransientMergeRecoveryOwner(task)) return { kind: "transient-merge-retry" };
  if (
    typeof task.recoveryRetryCount === "number"
    && Number.isInteger(task.recoveryRetryCount)
    && task.recoveryRetryCount >= 0
    && typeof task.nextRecoveryAt === "string"
    && Number.isFinite(Date.parse(task.nextRecoveryAt))
  ) {
    return { kind: "scheduled-recovery" };
  }
  return null;
}

/**
 * FNXC:TaskWedgeNotifications 2026-07-22-14:30:
 * Self-healing can deliberately decline a backward move without mutating task
 * status. These bounded stage keys make that ownerless escalation visible through
 * the same durable episode seam as failed and paused terminal parks.
 */
const SELF_HEALING_NO_ACTIONS: Record<string, Omit<TaskWedgeDescriptor, "reasonKey">> = {
  "reclaim-pr-conflict": {
    reason: "Self-healing could not reclaim a stalled pull-request conflict.",
    action: "Inspect the branch conflict and retry or reset the task to todo.",
  },
  "reclaim-self-owned-branch-conflict": {
    reason: "Self-healing could not recover a stalled branch conflict.",
    action: "Inspect the branch conflict and retry or reset the task to todo.",
  },
  "reconcile-in-review-unmet-dependencies": {
    reason: "Unmet dependencies are preventing review from progressing.",
    action: "Resolve the dependencies, then retry or reset the task to todo.",
  },
  "reconcile-dependency-blocking-lease": {
    reason: "A dependency-blocking task lease could not be safely reclaimed.",
    action: "Inspect the task owner and lease, then retry or reset the task to todo.",
  },
  "auto-rebound-paused-scope-decay": {
    reason: "A paused task with stale scope could not be safely resumed.",
    action: "Inspect the task scope and retry or reset the task to todo.",
  },
  "stuck-merge-deadlock": {
    reason: "A merge deadlock needs operator intervention.",
    action: "Inspect merge ownership and retry or reset the task to todo.",
  },
  "missing-worktree-merge-active": {
    reason: "An active merge has an unusable worktree and could not be recovered.",
    action: "Repair the worktree or reset the task to todo and retry.",
  },
  "missing-worktree-review": {
    reason: "Review has an unusable worktree and could not be recovered.",
    action: "Repair the worktree or reset the task to todo and retry.",
  },
  "finalize-no-op-review": {
    reason: "A no-op review task could not be safely finalized.",
    action: "Inspect merge state and retry or reset the task to todo.",
  },
  "stale-incomplete-review": {
    reason: "Incomplete review work could not be safely resumed.",
    action: "Inspect incomplete steps and retry or reset the task to todo.",
  },
  "ghost-review": {
    reason: "A review task has no recoverable workflow owner.",
    action: "Inspect workflow state and retry or reset the task to todo.",
  },
  "no-progress-no-task-done": {
    reason: "Execution stopped without progress and could not be safely requeued.",
    action: "Inspect the task worktree and retry or reset the task to todo.",
  },
  "partial-progress-no-task-done": {
    reason: "Partial execution progress could not be safely resumed.",
    action: "Inspect partial work and retry or reset the task to todo.",
  },
};

/** Returns an actionable descriptor only for an ownerless self-healing escalation. */
export function describeSelfHealingNoActionWedge(task: Task, stage: string, metadata: Record<string, unknown> | undefined): TaskWedgeDescriptor | null {
  const description = SELF_HEALING_NO_ACTIONS[stage];
  if (!description || task.userPaused || task.paused || task.autoMerge === false) return null;
  // Test and legacy proof producers may omit metadata; absent ownership evidence
  // remains ownerless rather than turning best-effort notification into a park failure.
  const proof = metadata ?? {};
  /*
  FNXC:TaskWedgeNotifications 2026-08-10-04:35:
  A declined self-healing move is actionable only when its proof says the card is
  ownerless. A live session, recent activity, or intentional pause/auto-merge-off
  hold means the card is working or deliberately waiting, not parked. Keep a
  usable worktree alerting: with a dead session and stale activity it is evidence
  of a genuinely stuck card, not progress.
  */
  if (
    proof.sessionDead === false
    || proof.noRecentActivity === false
    || proof.taskActive === true
    || proof.hasExecutingTaskLock === true
    || proof.mergePending === true
    || proof.reason === "paused-guard"
    || proof.reason === "auto-merge-processing-disabled"
  ) return null;
  if (Array.isArray(proof.livePaths) && proof.livePaths.length > 0) return null;
  return { reasonKey: `self-healing-no-action:${stage}`, ...description };
}

/*
FNXC:TaskWedgeNotifications 2026-08-09-06:30:
Resume paths deliberately retain pause markers for await-input and CLI-approval
protocols. A stale marker without real pause state, or any actively progressing
lifecycle state, is not an operator-actionable terminal wedge.
*/
/*
FNXC:PlanningStrandedRetry 2026-11-10-23:06 (RUFU-575):
`queued` was treated as progressing for EVERY card, and that one word silenced this population
completely: `describeTaskWedge` returns null the moment this predicate says "progressing", so a card
whose planning run had already died was reported as healthy. SANE-282 sat `queued` carrying
`Specification failed after 3 transient errors: Request timed out.` - a terminal error from an exhausted
spec run that no producer writes any more - and no surface ever named it.

The narrowing is deliberately one condition on one status, not a reclassification of `queued`. `queued`
IS progressing for the cards the scheduler's capacity/overlap stamp and the FN-7926 completed-blocked
park put it on; it is a dead end only when the row ALSO carries the exhausted run's own evidence, which
nothing else writes. All four consumers of this predicate agree on the same rows:
- `describeTaskWedge` (the entry gate): now reaches its planning-exhaustion arm for these rows.
- `describeTaskWedgeFromStallReason`: unaffected - it bails on any non-empty status first, so the stall
  ladder cannot double-announce what the new arm describes. Its docstring still says `queued` is
  "owned by scheduler transients", which stays true for every `queued` row without this evidence.
- `classifyTerminalFailureAutoRecoveryForTask`: safe, and load-bearing - it returns
  `not-generic-terminal-failure` BEFORE it ever reads `isProgressing`, which holds only because this
  population gets its own reason key below. Give these cards the generic `terminal-failed` key and
  automatic recovery claims a card it cannot advance, which is RUFU-288's withheld-alert defect again.
- the two `NotificationService` `isTaskProgressing` calls (`suppliedDescriptorIsHeldOrProgressing`, and
  the same leg in the pending revalidation): those fire only for a `source: "supplied"` descriptor, and
  this class arms from `task:updated` with `source: "auto"`, so they are not the veto that was dropping
  the alert. The veto that was is the pending revalidation's own `hasProgressed` - see the note there.

FNXC:ReseedLaneDiscriminator 2026-11-12-15:15 (RUFU-575 code review P0):
"which nothing else writes" was FALSE as first shipped, and the false clause was the defect. The
planning lane's `recoveryDisposition: "escalated-reseed"` was shared by the executor's exhausted-retry
reseeds, which clear `status`, hand the card to its rebound lane (on a trait-declared board that lane is
often the planning column), and then get the scheduler's `status: "queued"` stamp over the waiting row -
so a fully-specified card merely waiting for a slot read as an exhausted spec run here and alerted as
one. The evidence predicate now keys on the lane that authored the diagnostic
(`escalated-execution-reseed` is the execution lane's own value), so this line is true again for a
reason the row itself proves rather than an assumption about what its producer paired it with.
*/
export function isTaskProgressing(task: Task): boolean {
  if ((task.status ?? "") === "queued" && taskCarriesPlanningSpecTimeoutEvidence(task)) return false;
  return task.paused !== true
    && task.status !== "paused"
    && ["queued", "planning", "in-progress", "reviewing", "merging", "merging-pr", "merging-fix", "merged", "done"].includes(task.status ?? "");
}

/*
FNXC:PlanningStrandedRetry 2026-11-10-23:06 (RUFU-575):
The row shape this lane describes and the delivery path must revalidate, in ONE predicate shared by
both. It is deliberately NOT `classifyPlanningStrandedRetry` from core: that classification is the
RETRY question and takes the workflow IR to prove the lane is a planning lane, while the wedge layer
has only the row in hand and must not start reading workflow definitions per notification. What keeps
the two honest is that everything the IR would have proven is already implied here -
`taskCarriesPlanningSpecTimeoutEvidence` is written only by planning-lane exits (the transient-spec
exhaustion sentence, and the FN-9512 escalated-reseed dispositions in `triage.ts`/`scheduler.ts`/
`self-healing.ts`, every one of which nulls `nextRecoveryAt`).

FNXC:ReseedLaneDiscriminator 2026-11-12-15:15 (RUFU-575 code review P0):
The sentence this note used to carry was "the executor's own escalated-reseed writers all pair it with
`status: null`, which the status list below refuses", and that is exactly the claim the code review
falsified: `status: null` is the shape for one instant, until the scheduler stamps the waiting status on
the rebound row, and the diagnostic outlives the pairing because the executor clears it only when it
claims the card. A status list therefore cannot refuse an execution reseed, and it was not refusing
them - a capacity-queued card with an intact spec was alerting here. The discriminator is the VALUE, not
the status: the execution lane writes `escalated-execution-reseed` and the planning lane keeps
`escalated-reseed` (see the field note in `types/task/task-core.ts` and the call-site allowlist in
`packages/engine/src/__tests__/execution-reseed-not-planning-stranded.test.ts`), so no WIP-lane reseed can
be described as a planning wedge without this layer reading a workflow definition, and no spec body is
consulted by either side.

The `failed` status is in this list, which is the opposite of the authoring-park lane's rule and both
choices are deliberate: `PLANNING_FAILED_EXHAUSTED:` rows are generic terminal failures whose automatic
recovery really runs (two engine tests pin that), while the transient-spec sentence's producer was
deleted by FN-9512, so a `failed` row still carrying it has no claimant at all and the operator's only
verb is the same Retry. One reason key across `queued`/`needs-replan`/`failed` is what keeps one episode
identity as the row drifts between them.
*/
/** Whether this row is the planning-exhaustion wedge class: operator Retry is its only remaining path. */
export function isPlanningStrandedWedgeRow(task: Task): boolean {
  if (task.paused === true || task.userPaused === true || task.status === "paused") return false;
  const status = task.status ?? "";
  if (status !== "queued" && status !== "needs-replan" && status !== "failed" && status !== "stuck-killed") return false;
  return taskCarriesPlanningSpecTimeoutEvidence(task);
}

/*
FNXC:TaskWedgeNotifications 2026-07-22-12:00:
Terminal task updates are the shared delivery seam for merger, executor, heartbeat,
and self-healing writers. Classify only states that have no scheduled owner; raw
error output is never used as an idempotency key or forwarded into audit metadata.
*/
/*
FNXC:TaskWedgeNotifications 2026-08-10-18:54:
Core owns only the durable budget rules. The generic failure classification stays here so
specific terminal descriptors cannot drift from notification withholding or self-healing.
A past display mirror is not a live recovery owner for this adapter.
*/
export function classifyTerminalFailureAutoRecoveryForTask(
  task: Task,
  options: { autoRecoveryEnabled: boolean; inTerminalSuccessColumn?: boolean; isArchivedOrDeleted?: boolean; now?: number },
): TerminalFailureAutoRecoveryDecision {
  const now = options.now ?? Date.now();
  const nextRecoveryAt = Date.parse(task.nextRecoveryAt ?? "");
  return classifyTerminalFailureAutoRecovery(task, {
    isGenericTerminalFailure: describeTaskWedge(task)?.reasonKey === "terminal-failed",
    hasRecoveryOwner: describeTaskRecoveryOwner(task) !== null && Number.isFinite(nextRecoveryAt) && nextRecoveryAt > now,
    isProgressing: isTaskProgressing(task),
    inTerminalSuccessColumn: options.inTerminalSuccessColumn === true,
    isArchivedOrDeleted: options.isArchivedOrDeleted === true || task.deletedAt != null,
    autoRecoveryEnabled: options.autoRecoveryEnabled,
    now: () => now,
  });
}

/*
FNXC:StallWedgeWithholdProof 2026-12-18-05:56 (RUFU-488):
Measured 2026-10-02 on production: 112 `unavailable` rows across 29 distinct review cards in a
four-hour window, zero `delivered`. The withhold below returned true for any card the budget
classifier answered `retry` for - but `retry` only means "the durable budget would permit an
attempt": no production code mints a claim (source read confirms only the TaskStore definition,
its pg tests, and the durable-write inventory fixture reference
`claimTerminalFailureAutoRecoveryAttempt`). So a card the classifier merely permits retrying was
silent by construction, for a recovery that never came - the RUFU-225 shape, promoted from one
card to the steady state of a review lane.

The rule this change encodes: **an alert may be silenced only on durable proof that a recovery
lane is committed to the card** - a claim it minted and has not applied (checked FIRST, so a pass
already mid-flight is never interrupted by an alert), or an escalation already delivered. A bare
`retry` proves nothing and returns null.
*/
export type AutoRecoveryOwnershipProof = "auto-recovery-claim-outstanding" | "auto-recovery-escalation-delivered";

/**
 * Durable proof that automatic recovery is committed to this card, or null when nothing proves it.
 * An outstanding claim is checked independently of the classifier: a recovery pass already
 * mid-flight must never be interrupted by an alert. Everything else - including the bare `retry`
 * on a card with no claim - proves nothing. When `autoRecoveryEnabled` is false the classifier
 * already answers its never-withheld arm, so behavior there is unchanged.
 */
export function describeAutoRecoveryOwnershipProof(
  task: Task,
  options: { autoRecoveryEnabled: boolean; now?: number },
): AutoRecoveryOwnershipProof | null {
  // A claim is only a commitment while the lane that mints claims is enabled: with
  // autoRecovery.mode "off" no recovery pass runs, so an outstanding claim proves nothing.
  if (options.autoRecoveryEnabled
    && hasOutstandingTerminalFailureAutoRecoveryClaim(task, options.now !== undefined ? { now: options.now } : {})) {
    return "auto-recovery-claim-outstanding";
  }
  const decision = classifyTerminalFailureAutoRecoveryForTask(task, options);
  if (decision.action === "skip" && decision.reason === "escalation-already-delivered") {
    return "auto-recovery-escalation-delivered";
  }
  return null;
}

/*
FNXC:StallWedgeWithholdProof 2026-12-18-05:56 (RUFU-488):
Reimplemented as the boolean projection of `describeAutoRecoveryOwnershipProof`. The old two-line
rule withheld on a bare `retry` decision; a bare retry is a permission, not a commitment, and the
29-card measured window proved that silence. Signature and export name are kept intact so
`handleTaskUpdated` and the `maybeNotifyTaskWedge` first line move together.
*/
export function shouldWithholdWedgeAlertForAutoRecovery(task: Task, options: { autoRecoveryEnabled: boolean }): boolean {
  return describeAutoRecoveryOwnershipProof(task, options) !== null;
}

export function describeTaskWedge(task: Task): TaskWedgeDescriptor | null {
  if (isTaskProgressing(task)) return null;
  /*
  FNXC:ExternalBlockMailbox 2026-09-22-02:24:
  Only the classified durable freeze can open an external-block mailbox episode. Missing graph
  evidence and recovery-owned failures never reach this branch, so notification cannot become a
  second recovery authority or weaken merge-boundary proof.
  */
  if (
    task.status === "blocked"
    && task.paused === true
    && task.pausedReason === "external-block"
    && task.userPaused !== true
    && task.autoMerge !== false
    && task.externalBlock
  ) {
    const report = buildTaskExternalBlockReport(task.externalBlock, task.externalBlock.report);
    return {
      reasonKey: `external-block:${task.externalBlock.origin}:${task.externalBlock.code}`,
      reason: report.stopReason,
      action: report.unblockCondition,
      externalBlockReport: report,
    };
  }
  const error = task.error ?? "";
  const fencePark = getPlanningFencePark(task);
  const hasPauseProof = task.paused === true || task.status === "paused";
  if (hasPauseProof && task.pausedReason === "completed-blocked") {
    return { reasonKey: "completion-blocked", reason: "Completed work is blocked from advancing to review.", action: "Clear the blocker or reset the task to todo." };
  }
  if (hasPauseProof && task.pausedReason === "error-retry-exhausted") {
    return { reasonKey: "heartbeat-retry-exhausted", reason: "The assigned agent exhausted its heartbeat recovery budget.", action: "Repair the agent configuration, then retry the task." };
  }
  if (hasPauseProof && task.pausedReason === "error-unrecoverable") {
    return { reasonKey: "heartbeat-error-unrecoverable", reason: "The assigned agent needs operator repair before it can resume.", action: "Repair credentials, access, or configuration, then retry the task." };
  }
  /*
  FNXC:TaskWedgeNotifications 2026-07-22-19:00:
  Branch and remediation safety parks deliberately stop automatic recovery. They
  are actionable terminal writers rather than user-controlled approval pauses.
  Keep their reason keys stable so a changed safety failure opens a new episode.
  */
  const pausedDescriptors: Record<string, TaskWedgeDescriptor> = {
    "branch-cross-contamination": { reasonKey: "branch-cross-contamination", reason: "Branch contamination recovery requires operator intervention.", action: "Inspect the branch history, repair the contamination, then retry or reset to todo." },
    "branch-conflict-tripwire": { reasonKey: "branch-conflict-tripwire", reason: "A repeated branch conflict stopped automatic recovery.", action: "Resolve the branch conflict, then retry or reset to todo." },
    "branch-conflict-recovery-exhausted": { reasonKey: "branch-conflict-recovery-exhausted", reason: "Branch conflict recovery retries were exhausted.", action: "Resolve the conflict, then retry or reset to todo." },
    "branch-conflict-unrecoverable": { reasonKey: "branch-conflict-unrecoverable", reason: "An unrecoverable branch conflict needs operator intervention.", action: "Resolve the conflict or reset the task to todo and retry." },
    /*
    FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562):
    The action sentence now names the one door that actually works, and the key is the shared constant rather
    than a fourth copy of the literal. The old sentence - "Inspect the task state, then retry or reset to todo" -
    named two actions without saying that the pause reason had no entry in the Retry pause-clear allow-list, so
    on every surface that consults that guard (CLI retry, pi retry tool, dashboard legacy branch) the Retry
    zeroed `stuckKillCount` and left the engine pause standing, and a paused card is inadmissible to planning.
    "Reset to todo" is dropped from the primary clause because Retry is now sufficient on every surface and is
    what the board button does.

    FNXC:StuckKillBudget 2026-12-10-00:40 (RUFU-901):
    The reason sentence no longer claims the planning lane is the only writer. Since RUFU-901 every
    detector kill on every lane charges the shared stuck-kill budget, so the park can be authored by the
    stuck-session watchdog on the execution lane too. The reason key stays `stuck-loop-exhausted` so
    existing episodes do not re-open.
    */
    [STUCK_LOOP_EXHAUSTED_PAUSE_REASON]: { reasonKey: "stuck-loop-exhausted", reason: "The stuck-session watchdog exhausted its kill budget without forward progress.", action: "Retry the task: it clears the stuck-kill budget, lifts this park, and re-seeds planning." },
    "non-retryable-provider-error": { reasonKey: "non-retryable-provider-error", reason: "A non-retryable provider error stopped the task.", action: "Repair provider access or configuration, then retry the task." },
    "in-review-stall-deadlock": { reasonKey: "in-review-stall-deadlock", reason: "Review stalled in a deadlock that needs operator intervention.", action: "Inspect review ownership and retry or reset to todo." },
  };
  if (hasPauseProof && task.pausedReason && pausedDescriptors[task.pausedReason]) return pausedDescriptors[task.pausedReason];
  /*
  FNXC:PlanningStrandedRetry 2026-11-10-23:06 (RUFU-575):
  The planning-exhaustion arm, and its placement ABOVE the `status !== "failed"` bail is the whole
  reason this card exists. The RUFU-288 fence arm below the bail is the shape this one copies and must
  not copy exactly: because it sits under the bail it can only ever serve a `failed` row, so the
  SANE-282 population - `queued` and `needs-replan`, the statuses a stranded planning card is actually
  left in - could never reach it and produced no descriptor at all. A named arm placed where the
  incident statuses cannot stand is a dead affordance.

  Why a distinct key rather than `terminal-failed` (the same two costs RUFU-288 and RUFU-485 measured):
  the operator reading the generic copy is told "inspect the task error" for a condition whose whole
  remedy is one Retry press; and `classifyTerminalFailureAutoRecoveryForTask` derives
  `isGenericTerminalFailure` from exactly this reason key, so the generic key would have automatic
  recovery claim a card it has no planning path for and `shouldWithholdWedgeAlertForAutoRecovery` would
  mute the alert for a recovery that never arrives.

  The two guards are ownership, not decoration. `fencePark` and the deterministic-spec sentinel are
  BELOW this arm and own their own populations byte-for-byte today (RUFU-288's fence copy names the
  unavailable infrastructure; RUFU-485's names the sentence to delete from the spec, and its owner sweep
  re-admits automatically). An authoring park can ALSO carry the transient sentence inside its
  `last error:` clause or the FN-9512 disposition, so without these guards this arm would have run first
  and stolen both live contracts - which the two must-stay-green wedge tests prove would be a regression,
  not a refactor.

  Why the FN-9512 `escalated-reseed` disposition is alert-worthy even though its producer is healthy:
  every executor writer pairs it with `status: null` (a card handed back to its graph role, not stranded),
  so the status list in `isPlanningStrandedWedgeRow` refuses those; the planning-lane writers pair it with
  `needs-replan` and a nulled `nextRecoveryAt`, which leaves triage's next admission pass as the ONLY
  claimant. Whether that pass is coming is exactly what the settle window measures: a re-admitted card
  moves to `planning`, which is progressing again, and the pending episode is cleared before it delivers.
  A card still in its stranded status after the window has no claimant. The badge story is qualified by
  RUFU-700: an aged planning-lane park (`failed`/`needs-replan`/`error`) can NOW carry a planning
  admission badge, because `derivePlanningAdmissionStall` classifies those stale terminal parks as
  unowned for the planning arm. What still keeps the two surfaces from double-announcing is this wedge
  arm's own non-empty-status bail — `describeTaskWedgeFromStallReason` returns null for any non-empty
  `task.status` (the guard at its head), so the stall-reason wedge path never fires on a card that
  carries a park marker, and the stranded-wedge arm above stays the single announcer for this
  population. The planning badge and this wedge alert describe the same park from two surfaces without
  contradicting each other.

  The recovery-owner veto is preserved exactly as those arms have it: a card whose scheduled retry still
  owns the next attempt stays silent, and an exhausted park nulls both counters precisely so this alert
  CAN fire.
  */
  if (!fencePark && !isDeterministicSpecValidationParkError(error) && isPlanningStrandedWedgeRow(task)) {
    if (describeTaskRecoveryOwner(task)) return null;
    return {
      reasonKey: "planning-spec-exhausted",
      reason: "The planning run exhausted before it wrote a usable specification, and nothing has re-dispatched the planner since.",
      action: "Retry the card - the Retry button, `fn task retry <ID>`, or the Retry tool - to ask the planner for one more pass. The card keeps its lane, its steps, and any specification it already has.",
    };
  }
  if (task.status !== "failed") return null;
  if (error.startsWith(EXECUTION_DISPATCH_LOOP_EXHAUSTED_PREFIX)) {
    return { reasonKey: "execution-dispatch-loop-exhausted", reason: "Execution re-queued without progress until its retry budget was exhausted.", action: "Retry, decompose, or rescope the task." };
  }
  /*
  FNXC:TaskWedgeNotifications 2026-08-21-15:44:
  #3496's sentinel must precede preserved failure text matchers. Otherwise the
  terminal owner treats this park as generic, clears error, and restarts the loop.
  */
  if (error.startsWith(NO_PROGRESS_REQUEUE_BUDGET_EXHAUSTED_PREFIX)) {
    return { reasonKey: "no-progress-requeue-budget-exhausted", reason: "Self-healing exhausted its no-progress requeue budget.", action: "Repair the environment or task, then retry the task." };
  }
  /*
  FNXC:PlanningFenceRecovery 2026-10-02-01:20 (RUFU-288):
  A planning card exhausted by workflow-principal fence refusal used to fall through every matcher here
  into the generic `terminal-failed` descriptor, which cost the same two things RUFU-276 measured for the
  not-run class: the operator read "terminal failed, inspect the error" for a condition that is not about
  the spec at all, and — because `classifyTerminalFailureAutoRecoveryForTask` derives
  `isGenericTerminalFailure` from exactly this reason key — automatic recovery claimed a card it can never
  advance, so `shouldWithholdWedgeAlertForAutoRecovery` withheld an alert for a recovery that never came.
  RUFU-287 sat in that shape for over two hours while the infrastructure refusal had already self-cleared.

  The key is deliberately its own (`planning-fence-unavailable`, not `stall:`-prefixed): this is a terminal
  planning park, not a stall-code chip, and the stall ladder has no planning-fence code. The
  recovery-owner veto is preserved from the generic fallback so a card still holding live retry counters
  stays silent — an exhausted park nulls both fields precisely so this alert can fire.
  */
  if (fencePark) {
    if (describeTaskRecoveryOwner(task)) return null;
    return {
      reasonKey: "planning-fence-unavailable",
      // The requirement phrase is the operator's answer to "what was unavailable?" — a named park keeps
      // it in its marker, a legacy park derives it from the carried last-error text, so the sentence
      // stays readable for both populations instead of degrading to "inspect the error".
      reason: `Planning could not reach the durable planning-lane fence (${describeWorkflowPrincipalFenceRequirement({
        role: fencePark.role,
        requirement: fencePark.requirement,
        detail: fencePark.detail,
      })}), so the spec was never written.`,
      action: "Restore database availability for this project; self-healing re-probes the fence (reconcile-planning-fence-park) and retry forces one now.",
    };
  }
  /*
  FNXC:DeterministicSpecRejection 2026-11-08-04:20 (RUFU-485):
  The deterministic-spec park, named for the same two reasons RUFU-288 named the fence park - and neither
  is cosmetic. RUFU-482's card fell through every matcher above into the generic `terminal-failed`
  descriptor, and each half of that cost was measured:
  - the operator read "terminal failed, inspect the task error" for a condition whose remedy is one deleted
    sentence in the card's own spec, and whose recovery is automatic once that happens; the generic copy
    names no remedy at all, which is exactly the dead-end phrasing this park's error sentence was written
    to avoid;
  - because `classifyTerminalFailureAutoRecoveryForTask` derives `isGenericTerminalFailure` from exactly
    this reason key, automatic recovery claimed a card it can never advance (a retry regenerates the same
    spec and earns the same verdict), so `shouldWithholdWedgeAlertForAutoRecovery` withheld the one alert
    that would have told anyone the card was waiting on a spec edit.

  The key is its own (`deterministic-spec-validation-exhausted`), not `stall:`-prefixed: this is a terminal
  planning park, and the stall ladder has no code for it. It is deliberately NOT folded into
  `planning-fence-unavailable` even though both are planning parks - the fence park's remedy is database
  availability and this one's is the specification, and merging them is how RUFU-482's deterministic
  refusal got read as infrastructure in the first place.

  The recovery-owner veto is preserved exactly as the fence arm has it: a card that still carries live
  retry counters stays silent, and an exhausted park nulls both fields precisely so this alert CAN fire.
  */
  if (isDeterministicSpecValidationParkError(error)) {
    if (describeTaskRecoveryOwner(task)) return null;
    return {
      reasonKey: "deterministic-spec-validation-exhausted",
      reason: "Spec planning stopped after the same deterministic defect was refused twice: the planner rewrote the specification and reproduced the cited text, so re-planning cannot pass.",
      action: "Edit this card's PROMPT.md (or its description) to remove the cited text - self-healing re-queues planning automatically once the spec changes (reconcile-deterministic-spec-rejection-park); retry forces one now.",
    };
  }
  /*
  FNXC:PromptWriteOutputBudget 2026-11-30-08:10 (RUFU-1067):
  The oversized-specification park gets its own key for the two reasons RUFU-482 taught for the deterministic
  arm, and a third that is specific to this shape. Falling through to the generic `terminal-failed`
  descriptor would (a) tell the operator "inspect the task error" for a condition with a named remedy the
  board can state, and (b) via `classifyTerminalFailureAutoRecovery` hand the card to an automatic recovery
  that can only re-run the same oversized write, which then withholds the one alert that names the fix. The
  third reason is that this class was invisible for 226 attempts on one card: the alert IS the discovery
  mechanism, because no board surface can read run-audit.

  Deliberately NOT folded into `deterministic-spec-validation-exhausted`: that park's remedy is a sentence
  deleted from the spec, this one's is a publication channel, and merging two reason keys is how one
  wedge's cooldown silently silences the other.
  */
  if (isPromptWriteOutputBudgetParkError(error)) {
    if (describeTaskRecoveryOwner(task)) return null;
    return {
      reasonKey: "prompt-write-output-budget-exhausted",
      reason: "Spec planning stopped: the PROMPT.md is larger than one assistant message can emit, so the write never reached the board and repeating the single call cannot pass.",
      action: "Publish this card's PROMPT.md in parts with fn_task_prompt_write (stage \"start\", then \"append\", then \"commit\"), or edit the on-disk PROMPT.md - self-healing re-queues planning automatically once the spec changes (reconcile-prompt-write-output-budget-parks); retry restarts the budget now.",
    };
  }
  /*
  FNXC:TaskWedgeNotifications 2026-09-22-23:05 (RUFU-276, AC4):
  A review-lane card terminalized by the pre-RUFU-276 auto-merge retry seam carried
  `AUTO_MERGE_RETRY_REJECTED: Cannot merge <id>: task has enabled pre-merge workflow steps that never
  ran` and fell through every matcher above into the generic `terminal-failed` park. That cost two
  things: the operator read "terminal failed, inspect the error" for a condition with a named remedy,
  and — because `classifyTerminalFailureAutoRecoveryForTask` derives `isGenericTerminalFailure` from
  exactly this reason key — automatic recovery claimed ownership of a card it can never advance, so
  `shouldWithholdWedgeAlertForAutoRecovery` withheld the alert for a recovery that never came
  (measured on RUFU-225: the RUFU-180 sweep selected the card and the service answered `unavailable`).

  The key deliberately equals `describeTaskWedgeFromStallReason`'s stall key: the same card is
  described by the stall arm once the repair lane clears its failed status, and one episode identity
  across that transition is what keeps storm control intact — the per-reason cooldown cannot dedupe
  two names for one condition. The recovery-owner veto below is preserved from the generic fallback so
  a genuinely scheduled retry stays silent. The action copy is shared with `STALL_WEDGE_ACTIONS` so
  the board chip, the menu, and this alert never disagree.
  */
  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-06-00:23 (RUFU-958):
  The re-seed-budget exhaustion park gets its own key, and its placement is the whole reason it works. It
  sits BESIDE RUFU-276's not-run arm and therefore ABOVE the generic `terminal-failed` fallback, because the
  two costs every sibling arm in this family measured apply unchanged here: the operator reading the generic
  copy is told "inspect the task error" for a condition whose entire remedy is one Retry press, and
  `classifyTerminalFailureAutoRecoveryForTask` derives `isGenericTerminalFailure` from exactly this reason
  key — so the generic key would hand automatic recovery a card it can only re-refuse, and
  `shouldWithholdWedgeAlertForAutoRecovery` would then mute the one alert that names the fix.

  It is ALSO above the trailing `/review.*retry.*exhaust/i` regex arm on purpose: this park's own sentence
  contains "code-review", "Retry" and "EXHAUSTED", so a later position would let that regex claim the class
  and report "review retries exhausted" for a gate budget. Deriving from the PARK SHAPE
  (`isPreMergeGateReseedBudgetExhaustedPark`) rather than from prose is what makes that ordering question
  moot for any future rewording — the rule RUFU-288 and RUFU-485 both state.

  Deliberately NOT folded into `stall:pre-merge-gate-pending`: that key describes a gate that is merely
  waiting, its cooldown belongs to the stall classifier, and merging two waits is how one wedge's cooldown
  silently silences the other. The recovery-owner veto is identical to the fence and spec arms above.
  */
  if (isPreMergeGateReseedBudgetExhaustedPark(task)) {
    if (describeTaskRecoveryOwner(task)) return null;
    const gateMatch = /required pre-merge gate '([^']*)' was re-seeded (\d+) of (\d+)/.exec(error);
    return {
      reasonKey: PRE_MERGE_GATE_RESEED_BUDGET_WEDGE_REASON_KEY,
      reason: gateMatch
        ? `The unrun-gate re-seed lane stopped: required pre-merge gate '${gateMatch[1]}' was re-seeded ${gateMatch[2]} of ${gateMatch[3]} allowed attempts and produced no gate result.`
        : "The unrun-gate re-seed lane stopped after exhausting this gate's re-seed budget with no gate result.",
      gate: gateMatch?.[1],
      action: "Retry the task to re-arm this gate's re-seed budget and run the real gate again, or bypass the named gate "
        + "(fn_task_bypass_review) when its review is known to be non-blocking. Re-seeding cannot fix a gate whose own runs keep dying.",
    };
  }
  if (isPreMergeStepsNotRunRefusal(error)) {
    if (describeTaskRecoveryOwner(task)) return null;
    return {
      reasonKey: "stall:pre-merge-gate-pending",
      reason: PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
      action: PRE_MERGE_GATE_PENDING_WEDGE_ACTION,
    };
  }
  if (error.includes("tool failure") || error.includes("Tool failure")) {
    return { reasonKey: "tool-failure-retry-exhausted", reason: "Execution tool-failure retries were exhausted.", action: "Inspect the failing tool and retry the task." };
  }
  if (/escalat(?:ion|ed).*exhaust|exhaust.*escalat/i.test(error)) {
    return { reasonKey: "execution-escalation-exhausted", reason: "The alternate execution escalation was exhausted.", action: "Inspect the failure and retry or rescope the task." };
  }
  if (/review.*(?:retry|rework|revision).*(?:exhaust|limit)|(?:exhaust|limit).*review/i.test(error)) {
    return { reasonKey: "review-retry-exhausted", reason: "The configured review recovery budget was exhausted.", action: "Review the feedback, fix the task, or use the approved review recovery action." };
  }
  const gate = error.match(/check:([\w:-]+)/)?.[1];
  if (gate) {
    return {
      reasonKey: `merge-blocked:${gate}`,
      reason: `Merge is blocked by the check:${gate} verification gate.`,
      action: gate === "changeset-format" ? "Fix the changeset format, then retry the task." : "Fix the failing gate or reset the task to todo and retry.",
      gate: `check:${gate}`,
    };
  }
  if (error.startsWith("BLOCKED:")) {
    return { reasonKey: "execution-blocked", reason: "Execution was parked because an external blocker requires operator action.", action: "Resolve the dependency or blocker, then retry the task." };
  }
  if (/merge.*(?:blocked|verification|gate)|(?:verification|gate).*(?:failed|exhaust)/i.test(error)) {
    return { reasonKey: "merge-blocked", reason: "Merge verification cannot progress without operator action.", action: "Fix the failing verification, then retry the task." };
  }
  /*
  FNXC:TaskWedgeNotifications 2026-08-05-04:53:
  The generic fallback cannot convert a recovery-owned failed snapshot into an
  operator alert. Explicit terminal pause and error contracts above remain
  actionable; recovery exhaustion clears its durable marker and reaches this path.
  */
  if (describeTaskRecoveryOwner(task)) return null;
  if (!error && (task.mergeRetries ?? 0) < 3) return null;
  return {
    reasonKey: "terminal-failed",
    reason: "The task entered a terminal failed state and needs operator intervention.",
    action: "Inspect the task error, fix the underlying issue, then retry or reset to todo.",
  };
}

/*
FNXC:TaskWedgeNotifications 2026-09-25-17:48 (RUFU-273):
Operator next-step copy for every stall code, spelled as an exhaustive table over the WHOLE
`TaskStallReasonCode` union with `null` meaning "this code never alerts". The table used to be
`Record<Exclude<TaskStallReasonCode, "dependency-blocker">, string>`, which made "a new code was added
to the union" a silent non-event: the compiler only complained if someone happened to index the table
with it. RUFU-273 adds seven planning-lane codes and every one of them is deliberately silent here, so
the union-wide table with an explicit `null` arm is what forces a future author to decide — adding a
code without stating whether it alerts is now a compile error, which is the strictest form of the
fail-closed rule this file already documented for unknown codes.

Why each planning code is `null`: the wedge alert is a mailbox message saying "a human must act on this
card now", and none of these meet that bar. The card already names its cause on its face and in the
detail banner (RUFU-273's surface rule: the face names the cause, the body never re-asks for a human).
The capacity throttle is engine-owned and self-clears the moment a slot frees; the premise hold is
already announced by the plan-review path that wrote the episode; the recovery backoff is a scheduled
engine wait; `recoverable-work` is reported by the FN-283 vanished-work notice; and `plan-no-admission`
is a residual with no operator action to name. Alerting here would double-announce a cause that already
has an owner, which is the exact defect the `dependency-blocker` exclusion was written for.
*/
/**
 * The one action sentence shared by the legacy not-run-refusal arm above and the stall-code table
 * below, so the board chip, the menu, and this alert can never disagree. A named const rather than a
 * table index because the table is nullable (`null` = never alerts) and this arm always alerts.
 */
const PRE_MERGE_GATE_PENDING_WEDGE_ACTION = "Run the pending review gate from the card, or reset the card to todo so the pipeline runs the gate again.";

const STALL_WEDGE_ACTIONS: Record<TaskStallReasonCode, string | null> = {
  "merge-blocker": "Open the card and clear the blocker: re-run the review gate, bypass a failed pre-merge review step, or reset the card to todo.",
  "pre-merge-gate-pending": PRE_MERGE_GATE_PENDING_WEDGE_ACTION,
  "held-human-review": "Merge the card by hand, or turn automatic merge processing back on.",
  // Already announced elsewhere: normal queueing, and the blocking card announces its own stall.
  "dependency-blocker": null,
  /*
  FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280):
  A card working through an authored review revision is excluded from wedge alerting for the same
  structural reason as `dependency-blocker`: the work it is waiting on has an owner that is already
  announceable elsewhere. The named remediation steps are published ON the card, the executor is dispatched
  to run them, and the Review lane itself reports the revision — an alert here would notify the operator
  about work the engine is performing, and `task:reconcile-review-stall-notification` would fire once per
  revision episode for a card that is not stuck at all.

  FNXC:ReviewRevisionWaitHorizon 2026-11-05-18:44 (RUFU-447):
  The sentence above said "the named remediation steps are published ON the card", which was the narrow
  clause's guarantee and is now false: the predicate this code is derived from accepts an authored `REVISE`
  whose corrections live only in the verdict's NOTES (RUFU-269), and one whose remediation append died
  mid-write. So the silence here no longer rests on steps existing — it rests on the wait being BOUNDED.
  `REVIEW_REVISION_PARK_DEFER_HORIZON_MS` (6 h from the authored row) ends the deferral, the card falls back
  to `merge-blocker`, and THIS table alerts on `merge-blocker`. The alarm therefore still exists; it is
  delayed to the horizon rather than removed, which is why this entry stays `null` (RUFU-280's R6 decision:
  an in-progress correction must not consume a wedge-alert episode) and why making it alertable would
  double-announce work the executor is running while the terminal case is already covered below.

  This table is a pure notification-admission allowlist: `describeTaskWedgeFromStallReason` returns at the
  `!action` line below, so `null` suppresses only the alert and the card's own `stallReason` copy stays
  rendered on its face and in detail. It has NO authority over lane state, which is what makes the `null`
  here different from the `null` in `STALL_WEDGE_ACTIONS`'s other exclusions only in degree — the two
  exclusions that were NOT deliberate (`plan-*`) exist only because RUFU-273 added codes to a table written
  against a smaller union. That exhaustive `Record` is the reason this change had to touch this table at
  all: TypeScript refuses the build rather than letting a new code silently decide its own alert policy.
  */
  "awaiting-review-revision": null,
  // Planning-lane codes (RUFU-273) — the card names the cause itself, so a wedge alert would double-announce.
  "plan-admission-throttled": null,
  /*
  FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
  Deliberately NOT alertable, and the reason is a delivery fact rather than a judgement about noise: today
  this code could never reach an operator through the wedge pipeline at all, so a non-null string here would
  be a dead affordance — config claiming an alert that no path can deliver.

  Two vetoes, both structural:
  1. No discovery path reaches it. RUFU-180's standing sweep is the only discovery for a stall that writes no
     `status`/`error`/`pausedReason`, and its candidate filter names the three review-lane codes
     (`self-healing.ts`, `reconcileReviewStallWedgeNotifications`) because it was authored for cards that stop
     being row-written once they land in review. A card held in its own hold lane is row-written on every sweep.
  2. The delivery path vetoes a hold-lane card. `notifyTaskStallWedge` settles through the pending mark, and
     the pending revalidation clears any wedge whose card is resting in a `hold`/`countsTowardWip`/`complete`
     lane (`notification-service.ts`, `hasProgressed`). `todo` carries the `hold` trait, so a withheld card is
     classified as having progressed and the alert is cancelled before dispatch — by design, since that veto is
     what keeps an ordinary queue from notifying.

  So the surfaces are the ones this code can actually own: the stall chip on the card face (with the age the
  escalation floor proved), one History line per published episode record, and the bounded audit row. The
  sibling planning-lane code RUFU-273 shipped the same way for the same reason. Making an aged WIP refusal
  mailbox-alertable needs a wedge class whose revalidation knows that a hold-lane card is NOT progress —
  notification-service work outside this task's scope, recorded as a follow-up rather than half-wired here.
  */
  "wip-admission-throttled": null,
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-06:45 (RUFU-807 Step 5):
  Silent, for the same two structural reasons RUFU-393 gives for its sibling and not for a third: (1) no
  wedge discovery path reaches a planning-lane card that writes no `status`/`error`/`pausedReason` —
  RUFU-180's sweep names only the three review-lane codes — and (2) the delivery path's own revalidation
  clears any wedge whose card rests in a `hold`-trait lane (`notification-service.ts`, `hasProgressed`),
  which is exactly where a starved card sits. A non-null string here would therefore be a dead affordance.

  The surfaces this code CAN own are the ones it ships with: the localized chip on the card face and the
  detail banner, and one bounded `task:hold-release-starved` row per refresh window. A mailbox message on
  top of those would double-announce a cause the card already names, which is the defect that made
  `dependency-blocker` and every planning-lane code null in the first place.
  */
  "release-sweep-budget-starved": null,
  "plan-lane-ineligible": null,
  "plan-premise-held": null,
  "plan-spec-unreadable": null,
  "plan-recovery-backoff": null,
  "plan-no-admission": null,
  "recoverable-work": null,
  /*
  FNXC:MergeWindowPhase 2026-12-09-20:50 (RUFU-1392):
  The five merge-window phase codes are deliberately silent, one decision per code below. A wedge alert
  says "a human must act on this card now", and a merge window in progress is not a stuck card: each
  phase already names itself on the card face (the fixed sentence from `MERGE_WINDOW_PHASE_SENTENCES`)
  and in one History line per published episode, so alerting would announce work the engine is
  performing or a wait that has an owner — the exact defect the `dependency-blocker` and planning-lane
  exclusions were written for. The merge door's own terminal states (`merge-blocker`,
  `pre-merge-gate-pending`, `held-human-review`) keep their alert sentences above: this table's silence
  covers the window's PHASES, never its failures.

  Every one of the five is also silent through this arm twice over: `describeTaskWedgeFromStallReason`
  already bails on any non-empty `task.status`, and a card inside a merge window carries a merge-active
  status (`merging`/`merging-pr`/`merging-fix`), so even a non-null entry here could never reach a
  merge-active card through this path — the null below decides the review-lane residual population the
  helper does see.
  */
  // A pass is open and running: the elapsed time is model latency, not a refusal, and nobody is being waited on.
  "merge-pass-running": null,
  // The landing queues behind a named holder card: the wait has an owner that announces its own progress.
  "merge-land-claim-queued": null,
  // The cooldown is a scheduled engine wait that ends at its own instant; no human action shortens it usefully.
  "merge-cooldown-hold": null,
  // The pass itself is carrying forward a rebuild on a new tip: work in flight, not a stuck card.
  "merge-tip-rebuilding": null,
  // A terminal record of a pass that ended without landing; the next pass or the landed patch retires it.
  "merge-pass-abandoned": null,
  /*
  FNXC:AssignedAgentLaneDown 2026-11-28-11:30 (RUFU-1224):
  `null` here is NOT "this cause never alerts" — it is "this cause alerts through a different door, and
  this door structurally cannot deliver it". Two facts force that, and both are the reason the card this
  code names sat silent for weeks:
  1. No wedge discovery path reaches it. RUFU-180's discovery names only the three review-lane codes, and
     this card's whole population lives in `todo`/`hold` — a lane the wedge scanner never consults.
  2. Even if it were discovered, the delivery path's own revalidation clears any wedge whose card rests in a
     `hold`-trait lane (`notification-service.ts`, `hasProgressed`). A lane-down card is *permanently* in a
     hold lane while its owner stays down, so the wedge would clear itself on the pass after it fired.
  The Mailbox notice therefore is authored by the sweep itself through `sendMessageOnce` under the idempotency
  key `system:assigned-agent-lane-down:<agent>:<reason>:<bucket>` — one per (owner, reason) per window — which
  is the same one-shot seam RUFU-259/RUFU-371 use precisely because the wedge service is the wrong vehicle.
  A non-null string here would be a dead affordance, which is what RUFU-807 refuses above.
  */
  "assigned-agent-lane-down": null,
};

/**
 * Classify the one population `describeTaskWedge` structurally cannot see: a review-lane refusal
 * that writes no `status`, no `pausedReason`, and no `error`, so the legacy
 * `task.status !== "failed"` bail classifies it as "nothing wrong".
 *
 * FNXC:TaskWedgeNotifications 2026-09-03-01:35 (RUFU-180):
 * A card whose merge is refused ("pre-merge gate never ran", "approval recorded against different
 * content", "automatic merge processing withheld") carries none of the legacy markers the sync
 * classifier reads, so it stayed silent on the board while the operator had to patrol for it. The
 * stall reason already hydrated server-side onto every task read is the same authority the merge
 * door consults, so this helper maps it into the wedge descriptor shape without re-deriving anything.
 *
 * Guards are the population definition, not defensive decoration: the silent population is exactly
 * review lane + null/absent status + no pause evidence + a hydrated stall reason. Any non-empty
 * string status is owned by another world already (failed by the sync classifier above;
 * merging/reviewing/landing by the progressing guard; awaiting-approval and awaiting-user-review by
 * their own notification paths; queued/stuck-killed by scheduler transients), so alerting there
 * would double-announce. `dependency-blocker` is deliberately silent: a todo card waiting on
 * dependencies is normal queueing and the blocking card announces its own stall, while an in-review
 * unmet-dependency wedge is already announced by the reconcile-in-review-unmet-dependencies
 * descriptor. An unknown future code fails closed rather than inventing an alert.
 *
 * reasonKeys are `stall:<code>` — stable per code so the durable episode CAS can collapse a
 * sustained wedge into one alert — and always prefixed so they can never equal the
 * `terminal-failed`, `completion-blocked`, `merge-blocked:<gate>`, `self-healing-no-action:<stage>`,
 * or pausedReason-keyed families.
 */
export function describeTaskWedgeFromStallReason(task: Task): TaskWedgeDescriptor | null {
  const stall = task.stallReason;
  if (!stall) return null;
  if (typeof task.status === "string" && task.status.length > 0) return null;
  if (task.paused === true || task.userPaused === true) return null;
  if (isTaskProgressing(task)) return null;
  // The exhaustive table decides silence; the literal guard stays so this arm is unchanged byte-for-byte.
  if (stall.code === "dependency-blocker") return null;
  const action = STALL_WEDGE_ACTIONS[stall.code];
  if (!action) return null;
  // The reason stays the canonical server sentence so the notifier and the board chip never drift.
  return { reasonKey: `stall:${stall.code}`, reason: stall.reason, action };
}

/*
FNXC:WithheldAdmissionVeto 2026-12-03-10:40 (RUFU-1203 Step 3); incident named 2026-12-03-12:10:
The incident card (RUFU-408: `todo`, `status: "queued"`, a live `wipAdmissionStall` episode that the admission lane
re-stamped every pass — an earlier revision of this comment misattributed it to RUFU-1187 with a 68-second stamp,
which no landed sweep can produce, the re-announce floor being 15 minutes) was still
cancelled as "progressed", so its wedge episode was resolved and its pending notification deleted while the
card was, by the admission sweep's own measurement, frozen. Two things were wrong at once and this pair owns
both:

1. **The veto.** Every wedge-resolution expression answers "has this card moved on" from a lane or a status
   word. A card resting in a hold lane has NOT moved on when an admission lane is re-stamping its episode
   every 15 minutes - that lane wrote the row precisely because the card could not cross. While an episode
   is live, no progress leg may cancel a wedge.
2. **The explanation.** A veto is not an alert. The per-card surfaces are quiet by default because a notice
   per card per wedge is a storm, and a board-wide admission wait is exactly the state that must be described
   without shouting. So this class names the wait and withholds the ALERT while an episode is live, and
   becomes alertable when no live episode explains the stall - the shape that proves the writer lane died
   rather than the card being legitimately held.

The veto keys on the live episode and NEVER on the lane or the status word, which is the rule RUFU-575 wrote
for the planning-stranded bypass after measuring that a lane-derived leg silenced a real alert in production
while every suite passed (`wedgeNotificationSettleMs` defaults to 300 s, so every wedge reaches an operator
through the revalidation this class also gates).
*/

/** Prefix of the wedge reasonKey this class owns; stable per kind so the durable episode CAS collapses a sustained wait. */
export const WITHHELD_ADMISSION_WEDGE_REASON_PREFIX = "withheld-admission:";

/** True when `reasonKey` belongs to this class. */
export function isWithheldAdmissionWedgeReasonKey(reasonKey: string | undefined): boolean {
  return typeof reasonKey === "string" && reasonKey.startsWith(WITHHELD_ADMISSION_WEDGE_REASON_PREFIX);
}

/**
 * The withheld-admission wedge descriptor, or `null`.
 *
 * FNXC:WithheldAdmissionWedge 2026-12-03-11:05 (RUFU-1203 Step 3):
 * This is the alertable class the two superseded notes below said could not exist, and it exists ONLY at the
 * supplied-descriptor seam: the aggregate board-stagnation pass supplies it after it has PROVEN the board-wide
 * premise (no recorded entry into any lane inside either window, plus a live withheld-admission episode). That
 * proof is what the discovery paths do not have, which is why `enabled` is an argument rather than a reading of
 * global state, and why this function is deliberately NOT composed into `describeTaskWedgeWithStall` below - a
 * steady discovery pass that produced this descriptor would announce a stalled board from a single held card,
 * which is the notice storm the two notes below were written to prevent.
 *
 * Two of those notes' structural vetoes remain fact and are restated where they sit: there is still no STEADY
 * discovery path that classifies this population, and a card resting in a hold-role lane still names no alertable
 * stall code. What this card removes is their conclusion that the population is therefore unalertable.
 *
 * `gate` carries the episode's OWN code (`scheduler-seam`, `release-sweep-budget-starved`,
 * `plan-admission-throttled`): the code is a gate name. The action names observation and operator review only -
 * never a boost, move, or retry, because a remedy line must not name a door nobody in the loop can open, and the
 * authority to ACT on a frozen board is a different card (RUFU-1202).
 */
export function describeWithheldAdmissionWedge(
  task: Task,
  options: { enabled: boolean; nowMs?: number },
): TaskWedgeDescriptor | null {
  if (!options.enabled) return null;
  // RUFU-393's suppression contract outranks the episode: a human owns this card, whatever its admission row says.
  if (task.paused === true || task.userPaused === true || task.autoMerge === false) return null;
  const nowMs = options.nowMs ?? Date.now();
  const episode = liveWithheldAdmissionEpisode(task.sourceMetadata, nowMs);
  if (!episode) return null;
  /*
   * When the episode recorded the columns it was refusing about, the card must still be sitting in one of them.
   * A card that has since moved on proves the wait was transient, so announcing it would be a false alert; an
   * episode that recorded NO columns proves nothing about placement and keeps its alert.
   */
  const origins = [episode.fromColumn, episode.toColumn].filter((c): c is string => typeof c === "string" && c.length > 0);
  if (origins.length > 0 && !origins.includes(task.column)) return null;
  const waited = formatWipAdmissionStallWait(episode.waitedMs);
  return {
    reasonKey: `${WITHHELD_ADMISSION_WEDGE_REASON_PREFIX}${episode.kind}`,
    reason: `The ${episode.code} gate has withheld this card's admission for ${waited}, and no lane advance has been recorded for the board inside the stagnation window.`,
    action: withheldAdmissionWedgeAction(episode.kind),
    gate: episode.code,
  };
}

/** Per-kind remedy copy. The three kinds wait on three different lanes, so one sentence would name the wrong door. */
function withheldAdmissionWedgeAction(kind: LiveWithheldAdmissionEpisode["kind"]): string {
  if (kind === "hold-release-starved") {
    /*
    FNXC:HoldReleaseCoverageNotCapacity 2026-12-07-13:05 (RUFU-1296 Step 3):
    This line used to tell the operator to review "the release sweep's per-pass budget and the dispatcher's
    cadence" — two knobs, neither of which was the cause. The measured episode carried `live_exec=0` and
    `moves/30m=0` with 1 158 cards unevaluated: the sweep was not competing for capacity, it simply kept
    reaching other cards. The remedy that actually shortens this wait is the length of the lane the pass walks.
    */
    return "Review how many cards the release sweep walks before it reaches this one - its passes evaluated other cards and not this one, and no lane or slot was full. No boost, move, or retry was performed.";
  }
  if (kind === "plan-admission") {
    return "Review planning admission capacity - a planner slot was withheld. No boost, move, or retry was performed.";
  }
  return "Review the WIP pool and the release sweep for the column this card is trying to enter. No boost, move, or retry was performed.";
}

/**
 * The composed wedge authority: legacy classification first, stall reason only for what it misses.
 *
 * FNXC:TaskWedgeNotifications 2026-09-03-01:35 (RUFU-180):
 * Review-lane refusals must announce themselves, but the legacy `describeTaskWedge` status bail
 * stays as the FIRST pass — a failed, paused, or error-parked card keeps its existing descriptor
 * and reasonKey byte-for-byte, and a stall reason never re-silences the stall class. The composed
 * helper is the delivery/reclassification authority wherever the lifecycle makes a decision to
 * alert, hold, or clear; the generic-terminal-failure and failure-suppression questioners stay on
 * the sync classifier on purpose, because "is this a generic terminal failure" must remain
 * failed-only. Stall reasonKeys carry the `stall:` prefix and so can never collide with
 * `terminal-failed`.
 *
 * FNXC:WithheldAdmissionWedge 2026-12-03-11:05 (RUFU-1203 Step 3):
 * The withheld-admission class is deliberately ABSENT from this composition. Discovery has no board-wide
 * evidence, so a steady pass that classified a single held card as a stalled board would announce a false
 * aggregate alert from ordinary capacity pressure. `describeWithheldAdmissionWedge` is supplied only by the
 * stagnation pass after its premise is proven.
 */
export function describeTaskWedgeWithStall(task: Task): TaskWedgeDescriptor | null {
  return describeTaskWedge(task) ?? describeTaskWedgeFromStallReason(task);
}
