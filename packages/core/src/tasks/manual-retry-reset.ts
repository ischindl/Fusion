import { BRANCH_CONFLICT_RECOVERY_EPISODE_METADATA_KEY, DETERMINISTIC_SPEC_REJECTION_METADATA_KEY, PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY, MERGE_GATE_REROUTE_EPISODE_METADATA_KEY, EXECUTION_REARM_EPISODE_METADATA_KEY, HOLD_RELEASE_STARVATION_METADATA_KEY, MERGE_REARM_EPISODE_METADATA_KEY, MERGE_NO_PROGRESS_METADATA_KEY, PLAN_ADMISSION_STALL_METADATA_KEY, PLAN_PREMISE_REJECTION_METADATA_KEY, STALL_PARK_EPISODE_METADATA_KEY, STRANDED_CONTINUATION_RECLAIM_METADATA_KEY, UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY, WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY, WORKSPACE_TEARDOWN_STALL_METADATA_KEY, type Task } from "../types.js";
/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
The re-seed budget's operator door. Unlike every other key this builder nulls, the gate-reseed clear is
OPT-IN (`reopenGateReseedEpisode`), and the reason is a difference in what the two kinds of key are.
Everything else nulled here is an episode a lane RE-WRITES honestly on its next pass, so clearing it costs
at most one truthful repeat. The re-seed register is a SPEND ledger, and opening its episode boundary also
excuses every retained `[verdictless-gate-rerun]` strike - so a builder that cleared it by default would
hand a fresh review-run budget to whichever lane called it, and RUFU-452's rule is that no automatic lane
may open an episode in this family. Default `false` keeps that structural rather than advisory;
`__tests__/gate-reseed-rearm-surface-ratchet.test.ts` asserts the split at the call sites.
*/
import { gateReseedReArmPatch } from "./pre-merge-gate-reseed-budget.js";
import { isOperatorClosureDisposition } from "./task-external-block.js";
import type { TaskStore } from "../store.js";
/*
FNXC:TaskPauseReasonLeaf 2026-12-13-14:01 (RUFU-1066):
IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON moved to the browser-safe leaf tasks/task-pause-reasons.ts (the
dashboard card face recognizes this park and the bundle aliases the core root to the types-only leaf).
Re-exported here so every existing import path keeps resolving to the same binding.
*/
import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON } from "./task-pause-reasons.js";
export { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON } from "./task-pause-reasons.js";
export const BRANCH_CONFLICT_UNRECOVERABLE_PAUSE_REASON = "branch-conflict-unrecoverable";
/*
FNXC:BranchConflictRecovery 2026-11-02-22:10 (RUFU-432):
The pause reason the branch-conflict recovery's TERMINAL park writes (`buildBranchConflictRecoveryParkPatch`
in `packages/engine/src/recovery/branch-conflict-recovery-accounting.ts`, which imports this constant so the
literal has exactly one spelling across the two packages). It joins the Retry allowlist below because the
park's own remedy sentence names Retry as its door — see the note on `buildAutoPauseClearPatch`.
*/
export const BRANCH_CONFLICT_RECOVERY_EXHAUSTED_PAUSE_REASON = "branch-conflict-recovery-exhausted";
/*
FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562):
The pause reason the triage stuck watchdog's TERMINAL park writes after its kill budget is spent
(`handleStuckAbortRequeue` in `packages/engine/src/triage.ts`, which imports this constant so the literal has
exactly one spelling across the two packages, and the wedge descriptor in
`packages/engine/src/notification/task-wedge-notification.ts` keys off the same symbol).

It joins the Retry allow-list below for the same reason `branch-conflict-recovery-exhausted` did, and the
production measurement behind it is worse: 21 cards across 5 projects sat in `todo` carrying
`STUCK_LOOP_EXHAUSTED: ... 6/6 times without planning completion`. The park sets `status: "failed"`, so every
operator Retry surface already accepted the card as retryable and already zeroed `stuckKillCount` via
`MANUAL_RETRY_RESET_COUNTER_KEYS` - but with no entry here, every surface whose pause lift comes from THIS
function (the CLI retry, the pi retry tool, and the dashboard route's legacy branch taken when the in-place
restart planner refuses) left `paused: true` with this reason in place, and `couldBeCandidate` in triage
refuses a paused card outright: the Retry reset the budget and reported success while the card stayed
permanently inadmissible. The dashboard's in-place column restart is the one shape that already escaped, because
its `restart-stage-publishing` publication fence raises the pause and then clears the pause fields wholesale
through `pauseTask(id, false)`; that fence owns no list, which is precisely why a list-owning guard must not be
the only door.

Safe by the argument the three existing entries already rest on: this is an engine-authored disposition, not an
operator hold, so `userPaused === true` is checked FIRST and an explicit operator pause is never lifted here.
*/
export const STUCK_LOOP_EXHAUSTED_PAUSE_REASON = "stuck-loop-exhausted-manual-intervention-required";

/*
FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
The pause reason the merge-lane re-route bound writes once a card's per-window re-route budget is spent
(`parkMergeGateRerouteBudget` in `packages/engine/src/merge/pre-merge-gate-reroute-bound.ts`, which imports
this constant so the literal has exactly one spelling across the two packages).

Measured 2026-11-29 on RunFusion: card RUFU-588 sat `in-review` with `status: null` and no error while
`task:merge-unrun-pre-merge-gate-rerouted` + `task:column-transition` fired 21 times that day and four
reviewer attempt rows opened in five minutes (21:11:06, 21:13:40, 21:15:57Z) — the merge door re-seeding a
required gate that had no result row, the reviewer dispatch consuming the seed, and no verdict ever landing
to give the re-seed a stopping condition. The park is what replaces that loop.

It joins the Retry allow-list because the operator's existing button is the park's remedy. Safe by the same
argument the three entries below rest on: this is an engine-authored disposition, not an operator hold, so
`userPaused === true` is checked FIRST and an explicit operator pause is never lifted here. The register the
park reads is nulled in the same statement by `buildManualRetryResetPatch`, so one Retry buys a full budget
again instead of re-parking on a surviving count (the RUFU-395 rule).
*/
export const MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON = "merge-gate-reroute-budget-exhausted";

/*
FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
The pause reason the review-stranding owner writes once its ONE automatic episode reopening for a
card and gate is spent (`reconcileReviewContinuationStranding` in
`packages/engine/src/self-healing.ts`, which imports this constant so the literal has exactly one
spelling across the two packages).

Measured 2026-12-01: 26 review-lane cards held only terminal workflow-work-item rows — no dispatch,
no re-seed, no notice, engine silent for two days — and the only write that ever moved one was an
operator Retry. This park replaces that silence with a named, queryable disposition.

It joins the Retry allow-list because the operator's existing button is the park's named remedy: the
same Retry also stamps the re-arm boundary that re-grants the lane's one automatic revival, so the door
the park's History sentence names is reachable end to end. Safe by the argument the entries above rest
on: this is an engine-authored disposition, not an operator hold, so `userPaused === true` is checked
FIRST and an explicit operator pause is never lifted here.
*/
export const REVIEW_STRANDING_PARK_PAUSE_REASON = "review-continuation-stranding";

export const MANUAL_RETRY_RESET_COUNTER_KEYS = [
  "stuckKillCount",
  "resumeLimboCount",
  "executeRequeueLoopCount",
  "graphResumeRetryCount",
  "consecutiveToolFailureRetryCount",
  "recoveryRetryCount",
  "sessionContentionHoldCount",
  "taskDoneRetryCount",
  "worktreeSessionRetryCount",
  "workflowStepRetries",
  "verificationFailureCount",
  "postReviewFixCount",
  "mergeConflictBounceCount",
  "branchConflictRecoveryCount",
  "reviewerContextRetryCount",
  "reviewerFallbackRetryCount",
  "reviewConvergenceStage",
  "reviewConvergenceEscalationCount",
  "completionHandoffLimboRecoveryCount",
  "mergeAuditBounceCount",
] as const satisfies ReadonlyArray<keyof Task>;

export function buildAutoPauseClearPatch(
  task: Pick<Task, "paused" | "userPaused" | "pausedReason" | "externalBlock">,
): Partial<Task> {
  /*
  FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
  A terminal-until-human park is refused here as an explicit condition, not merely by omission from the
  allowlist below. Its mirror `pausedReason` is `"external-block"`, which no current entry names, but
  "no entry matches today" is not an invariant — the reason string is shared with the FN-209 network /
  credential / billing freezes, and the day an entry is widened to cover that family would silently
  hand every Retry surface the ability to lift a human-only disposition. `externalBlock` is therefore
  read at the type level, so a caller cannot pass a narrowed object and lose the guard.
  */
  if (isOperatorClosureDisposition(task)) return {};
  /*
  FNXC:BranchConflictRecovery 2026-11-02-22:12 (RUFU-432):
  `branch-conflict-recovery-exhausted` joins this allowlist. It was missing, and the missing entry made
  the park self-contradictory three ways at once: a plain `fn task retry` / `POST /tasks/:id/retry` reset
  the counters and left `paused: true` with the exhausted reason in place, so (a) the remedy text named a
  door the engine refused to walk through, (b) the card needed a second Retry to actually restart, and
  (c) while the pause stood, the park retained `branch`/`worktree` — a dormant file-scope lease on every
  peer card that touches the same branch.

  The clear is safe by the same argument the two existing entries already rest on: this is a recovery
  park the ENGINE authored (an engine-owned disposition, like `in-review-stall-deadlock`), not an operator
  hold, so `userPaused === true` is checked FIRST and an operator's pause is never lifted here. It is also
  what makes the engine's applied-park suppression revocable: `branchConflictRecoveryParkAlreadyApplied`
  stops holding once the counter is zeroed, and this clear is the door the operator actually presses.
  */
  if (
    task.paused === true
    && task.userPaused !== true
    && (
      task.pausedReason === IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON
      || task.pausedReason === BRANCH_CONFLICT_UNRECOVERABLE_PAUSE_REASON
      || task.pausedReason === BRANCH_CONFLICT_RECOVERY_EXHAUSTED_PAUSE_REASON
      /*
      FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562):
      The stuck-kill park joins the allow-list so the Retry that already zeroes its kill count also lifts the
      pause that would otherwise make the card permanently inadmissible. Nothing else in this function changes:
      an unrelated reason, and any explicit user pause, still returns `{}`.
      */
      || task.pausedReason === STUCK_LOOP_EXHAUSTED_PAUSE_REASON
      /*
      FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
      The merge-gate re-route park joins the allow-list. Without this entry the Retry clears every counter it
      already clears and leaves `paused: true` with this reason standing, so the card reports a successful
      retry while the engine still refuses to re-route its review gate — the RUFU-562 shape, one lane over.
      */
      || task.pausedReason === MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON
      /*
      FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
      The stranding park joins the allow-list for the same reason the entry above did: without it, Retry
      clears every counter it already clears and leaves `paused: true` with this reason standing, so the
      park's own History sentence would name a door the engine refuses to walk through (RUFU-562's shape,
      one lane over) and the card would be unclosable except by a direct unpause.
      */
      || task.pausedReason === REVIEW_STRANDING_PARK_PAUSE_REASON
    )
  ) {
    return {
      paused: false,
      pausedReason: null as unknown as Task["pausedReason"],
    };
  }

  return {};
}

/*
FNXC:BranchConflictRecoveryFence 2026-10-01-08:15:
A manual retry may race a scheduler that inspected the prior branch-conflict failure. The retry
writer must revalidate that generation while holding the task lock, so neither an explicit pause
nor a replacement checkout is cleared by a stale operator snapshot.
*/
export function buildManualRetryResetPatchIfCurrent(
  live: Task,
  expected: Pick<Task, "branch" | "worktree" | "status" | "error" | "paused" | "pausedReason" | "userPaused">,
  patch: Parameters<TaskStore["updateTask"]>[1],
): Parameters<TaskStore["updateTask"]>[1] | null {
  const hasNewerLifecycle = live.branch !== expected.branch
    || live.worktree !== expected.worktree
    || (live.userPaused === true && expected.userPaused !== true);
  if (hasNewerLifecycle) return null;

  return {
    ...patch,
    ...buildAutoPauseClearPatch(live),
  };
}

/**
 * The manual-retry patch shape: a `Partial<Task>` plus the key-preserving `sourceMetadataPatch`
 * writer that `store.updateTask`/`updateTaskAtomic` accept (see RUFU-246 note in the builder).
 */
export type ManualRetryResetPatch = Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> | null };

export function buildManualRetryResetPatch(options?: { resetMergeRetries?: boolean; reopenGateReseedEpisode?: boolean }): ManualRetryResetPatch {
  const patch: ManualRetryResetPatch = {
    /*
    FNXC:PlanPremises 2026-09-16-04:08:
    RUFU-246 — operator Retry is the sanctioned un-park for a card terminally parked on an exhausted
    plan-premise contract, and it lifts the park by clearing the refusal episode. The clear is
    KEY-level (`planPremiseRejection: null` via sourceMetadataPatch), so unrelated sourceMetadata
    provenance keys (duplicate-of, handoff-from) survive a Retry untouched. Without this clear the
    episode's sticky-park signature would re-park the card on its very next release attempt, making
    the Retry a no-op. Every Retry surface (dashboard route branches, column-stage restart) spreads
    this builder, so the lift lives in exactly one place.
    */
    /*
    FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
    The same key-level clear applies to the planning-admission episode. An operator Retry IS the
    operator's answer to "this card is stuck waiting for planning", and leaving the episode behind
    would keep the chip asserting a gate the operator has just overruled — the card would re-show
    "waiting for a planner slot" after the run had already been restarted. Cleared in the same patch
    so both episodes lift together and unrelated provenance keys still survive.
    */
    /*
    FNXC:BranchConflictRecovery 2026-11-04-13:44 (RUFU-395):
    And to this family's own refusal register. RUFU-395 made `refusalCount` the sole authority for the
    terminal park, so a Retry that cleared the pause without clearing the register would be a no-op:
    the next refusal would recompute `ownAttempt = 4 > 3` from the surviving register and re-park the
    card the operator just released. This is the third key in the same patch, so all three lifts land
    in one statement — the acceptance requirement is that after ONE Retry a real conflict can consume
    the full budget again, and that only holds if every number the park reads is reset together.
    `WIP_ADMISSION_STALL_METADATA_KEY` is deliberately NOT cleared here: RUFU-393's episode is a
    state record whose release owner is the hold/release sweep, not the operator (architecture.md §
    Withheld hold→WIP crossing invariant), and RUFU-273's precedent does not generalise to an episode
    whose writer is a capacity gate rather than a refusal the operator is overruling.
    */
    /*
    FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485):
    And to the deterministic-spec-rejection episode. RUFU-485's short-circuit parks on the SECOND
    identical refusal, so a Retry that left the episode behind would be a no-op by construction: the
    next planning attempt recomputes the same identity over the same bytes, reads `escalation: "hold"`
    is false because it is a fresh refusal against a surviving identical identity, and re-parks the card
    the operator just released - the exact RUFU-395 shape in a new lane. This is the fourth key in the
    same statement, so all four lifts still land in one Retry.

    `planningReseedCycles` is deliberately NOT cleared here. That marker is RUFU-768's tested surface
    (reset only on a clean planning handoff) and clearing it belongs to a separate finding; mixing it
    into this card's patch would silently change the re-seed ceiling's behavior.
    */
    /*
    FNXC:StrandedContinuationReclaim 2026-11-11-23:44 (RUFU-547):
    And to the stranded-reclaim episode, the fifth key in this one statement. RUFU-547 made it the durable
    bound for the wedge's `[recovery]` line AND for the re-check ladder, which makes it the same shape as
    RUFU-395's register and RUFU-485's identity: an operator Retry that left it behind would be a no-op on
    both halves at once. The surviving announce ledger would swallow the very History line the Retry is
    supposed to produce, and the clamped top rung would be inherited by the NEXT wedge on the same node,
    so a card the operator just pushed to the front of the queue would still be re-checked once every six
    hours. Unlike `wipAdmissionStall` (a capacity gate whose release owner is the hold/release sweep) this
    episode has no owner but the card's own progress — the reveal sweep ends it — so the operator is
    always allowed to end it by hand.
    */
    sourceMetadataPatch: {
      [PLAN_PREMISE_REJECTION_METADATA_KEY]: null,
      [PLAN_ADMISSION_STALL_METADATA_KEY]: null,
      [BRANCH_CONFLICT_RECOVERY_EPISODE_METADATA_KEY]: null,
      [DETERMINISTIC_SPEC_REJECTION_METADATA_KEY]: null,
      [STRANDED_CONTINUATION_RECLAIM_METADATA_KEY]: null,
      /*
      FNXC:ExecutionReArmCeiling 2026-11-13-22:36 (RUFU-1027):
      And to the execution re-arm ladder. Once the episode key stopped reading the live `status`/
      `error` columns, an operator Retry could no longer restart the ladder by accident: the same node
      failing with the same step statuses is the SAME episode, so a Retry that left the register behind
      would resume at attempt 3 and terminalize two cycles later. That is the RUFU-395 shape exactly - a
      Retry that does not buy a fresh budget is not an exit. Retry is the only door out of
      `EXECUTION_REARM_EXHAUSTED:`, so it must reset the number that park reads.
      */
      [EXECUTION_REARM_EPISODE_METADATA_KEY]: null,
      /*
      FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
      And to the unclaimed-graph-work register, the seventh key in this one statement. RUFU-1050's owning
      pass bounds itself at three hand-offs per decision signature and holds that line for as long as the
      SAME signature stands, so a Retry that left the register behind would clear the card's own state and
      still be refused by the pass that keeps measuring it — the pass would report "budget spent, waiting on
      the operator" while the operator had just pressed the button it was pointed at. Fourth instance of the
      RUFU-395 rule: if a park reads a number, Retry must reset that number or the park has no door.
      */
      [UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY]: null,
      /*
      FNXC:MergeNodeReArm 2026-11-21-10:35 (RUFU-834):
      And to the merge re-arm ladder, the next key in this one statement. RUFU-834's terminal park proves
      itself from `terminalAt` on this episode, and the guard that makes the park idempotent refuses while
      that key stands — so a Retry that cleared the `failed` badge but left the register behind would be a
      no-op on the fifth instance of the same measured shape: the card would look released, the next
      maintenance pass would read the surviving `terminalAt`, and it would be refused again with no write
      and no notice. Retry is the only door out of `MERGE_REARM_EXHAUSTED:`, so it must reset the number
      and the flag that park reads. The engine-side constant is imported from `../types.js` for exactly
      the reason RUFU-1050 documents: core cannot import the engine, so a key declared engine-side is a
      key this shared reset cannot name.
      */
      [MERGE_REARM_EPISODE_METADATA_KEY]: null,
      /*
      FNXC:HoldReleaseArmedPriority 2026-11-21-05:28 (RUFU-807 Step 3):
      And to the hold-release starvation episode, the EIGHTH key in this one statement. It is diagnostic
      rather than a budget, but it belongs here for the same reason RUFU-273 put `planAdmissionStall` in:
      a card the operator just pushed to the front of the queue must not keep wearing "the dispatcher never
      reaches it" from before the push. Unlike `wipAdmissionStall` — withheld because its release owner is
      the capacity gate itself, so an operator cannot lift it — this episode has no owner but the sweep's
      next pass, which re-writes it honestly if the starvation is still real. Clearing therefore costs
      nothing and buys an honest chip after a Retry.
      */
      [HOLD_RELEASE_STARVATION_METADATA_KEY]: null,
      /*
      FNXC:StallParkReleaseBound 2026-11-23-04:05 (RUFU-877):
      And to the stall-park release register, the next key in this one statement - the sixth instance of the
      RUFU-395 rule. The bound refuses a guarded release while `noAttemptParkCount >= 2`, so a Retry that
      cleared the pause but left the count standing would be a no-op: the card would be un-parked, stall
      again on the same untouched blocker, and find every automatic arm still refusing it. Retry is the ONE
      door that re-arms a release for a card whose blocker the operator has just gone to fix, so it must
      reset the number the gate reads. It is a per-card door, which is the whole adjudication against a
      project-level `stallParkReleaseCap` setting: the setting-shaped disarm already exists upstream as
      `inReviewStallDeadlockThreshold: 0`, and a global cap would freeze every card on the board because the
      refusal is per-card state.
      */
      [STALL_PARK_EPISODE_METADATA_KEY]: null,
      /*
      FNXC:WorkspaceTeardownPath 2026-11-27-19:05 (RUFU-537):
      And to the workspace-teardown register, the next key in this one statement. RUFU-537 moved the
      teardown retry bound out of `orphanWorktreeRemovalFailures` (a `Map` on the manager, so a restart
      reset every card to attempt 1 and a stale-root path was retried forever) into this durable episode.
      The moment the bound is durable it inherits the rule RUFU-395, RUFU-1027 and RUFU-1050 each measured
      separately: a park that reads a number Retry cannot reset has no door. Without this line an operator
      who pressed Retry on a card parked at `out-of-root-existing` would clear its `failed` badge, and the
      next maintenance pass would read `stallCount: 3`, skip the entry as parked, and write nothing at all
      — a Retry that reports success while refusing the only work the card has left.

      The announcement record is cleared with it, on RUFU-807's reasoning rather than RUFU-393's: the
      sweep's next pass re-derives the disposition from live git and rewrites the key honestly if the state
      is genuinely unchanged, so clearing costs at most one truthful repeat row instead of leaving a card
      permanently unable to say what it is still refusing. `wipAdmissionStall` stays withheld for the
      opposite reason — its owner is a capacity gate an operator button cannot free.
      */
      [WORKSPACE_TEARDOWN_STALL_METADATA_KEY]: null,
      [WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY]: null,
      /*
      FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
      And to the merge-gate re-route register, the next key in this one statement. The bound refuses the next
      re-seed while `rerouteCount` sits at its ceiling inside the window, so a Retry that cleared the pause and
      left the register standing would be a no-op: the next merge pass would recompute the same spent count and
      re-park the card the operator just released. Another instance of the RUFU-395 rule — if a park reads a
      number, Retry must reset that number or the park has no door. The window rolling off is the automatic half
      of this release; Retry is the immediate half.
      */
      [MERGE_GATE_REROUTE_EPISODE_METADATA_KEY]: null,
      /*
      FNXC:PromptWriteOutputBudget 2026-11-30-08:05 (RUFU-1067):
      And to the prompt-write output-budget episode, the next key in this one statement. RUFU-1067's park
      reads `truncationCount` against `PROMPT_WRITE_OUTPUT_BUDGET_LIMIT`, so a Retry that cleared the
      `failed` badge and left the register standing would be a no-op on the RUFU-395 shape for the seventh
      time: the next planning attempt would recompute the same count over the same bytes, read the ceiling
      already spent, and re-park the card the operator just released - while the operator had just pressed
      the button the park's own sentence named. Nothing else in this patch changes.
      */
      [PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY]: null,
      /*
      FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
      And to the merge no-progress register, the next key in this one statement. RUFU-1289's terminal
      park counts consecutive no-progress merge attempts against `cycleCount`, so a Retry that cleared
      the `failed` badge and left the register standing would be a no-op on the RUFU-395 shape: the next
      merge attempt would recompute the same unchanged signature, read the ceiling already spent, and
      re-park the card the operator just released — while the operator had just pressed the button the
      park's own sentence named. Retry is the only door out of `MERGE_NO_PROGRESS_EXHAUSTED:`, so it must
      reset the number that park reads.
      */
      [MERGE_NO_PROGRESS_METADATA_KEY]: null,
    },
    nextRecoveryAt: null as unknown as Task["nextRecoveryAt"],
    sessionContentionWaitReason: null as unknown as Task["sessionContentionWaitReason"],
    executorEscalationAttempted: false,
    toolFailureDetectorLogCursor: null,
    toolFailureRetryExhaustedAuditEmitted: false,
    // FNXC:Lifecycle 2026-07-16-21:40:
    // FN-8141 — an operator manual retry/edit is an honest exit signal that clears the
    // skip-bypass taint, so a legitimately retried task can promote on its skipped steps.
    bulkCompletionRefusalAt: null as unknown as Task["bulkCompletionRefusalAt"],
  };

  for (const key of MANUAL_RETRY_RESET_COUNTER_KEYS) {
    patch[key] = 0;
  }

  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
  The opt-in half of the door, and it is applied AFTER the unconditional clears so the default patch is
  byte-identical to the one this card inherited - a surface that does not ask for the re-arm writes neither
  key and leaves a spent register standing. Both keys land in the SAME statement as the rest, because the
  acceptance rule this family repeats (RUFU-395, RUFU-1027, RUFU-1050) is that after ONE Retry a real
  failure can consume the full budget again, and that only holds if every number the park reads is reset
  together. See `gateReseedReArmPatch` for why clearing the register without writing the boundary is a
  no-op and why writing the boundary without clearing the register is a life sentence.
  */
  if (options?.reopenGateReseedEpisode) {
    const reArmPatch = gateReseedReArmPatch().sourceMetadataPatch;
    patch.sourceMetadataPatch = { ...(patch.sourceMetadataPatch ?? {}), ...reArmPatch };
  }

  if (options?.resetMergeRetries) {
    patch.mergeRetries = 0;
  }

  return patch;
}
