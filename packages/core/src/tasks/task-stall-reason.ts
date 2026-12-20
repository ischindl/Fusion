import {
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  PLAN_ADMISSION_STALL_METADATA_KEY,
  PLAN_PREMISE_REJECTION_METADATA_KEY,
  type Task,
  type MergeWindowPhaseCode,
  type TaskHoldReleaseStarvationCode,
  type TaskHoldReleaseStarvationEpisode,
  type TaskPlanAdmissionStallCode,
  type TaskPlanAdmissionStallEpisode,
  type TaskWipAdmissionStallCode,
  type TaskWipAdmissionReadinessReason,
  type TaskWipAdmissionRefusalClass,
  type TaskWipRefusalGate,
} from "../types.js";
/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The withheld-hold->WIP episode lives in its own module, read and written from here so the stall authority
and the recorder share one validator and one pair of floors. The episode CODES reach this file through
`../types.js` (the type barrel) rather than through this module on purpose: a table keyed by the code
union must fail to compile if the union grows, which is the same reason `PLAN_ADMISSION_STALL_SENTENCES`
is keyed rather than switch-cased.
*/
import {
  readWipAdmissionStallEpisode,
  wipAdmissionEpisodeIsReadiness,
  wipAdmissionStallAgeMs,
  WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS,
} from "./wip-admission-park.js";
/*
FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
The merge-window phase episode lives in its own module, read from here through the SAME validator the
engine writers use, so the derivation can never name a phase the writer would not have recorded. The
episode CODES reach this file through `../types.js` on purpose: the sentence table is keyed by the code
union and must fail to compile if the union grows.
*/
import {
  mergeWindowPhaseAgeMs,
  mergeWindowPhaseIsReapable,
  readMergeWindowPhase,
  MERGE_WINDOW_AGE_ESCALATION_MS,
} from "./merge-window-phase.js";
/*
FNXC:AssignedAgentLaneDown 2026-11-28-07:10 (RUFU-1224):
The lane-down rung lives in its own module and reaches this one by import, so the code, the episode shape,
the notice id and the History sentence have ONE author shared with the engine sweep that publishes them.
`assigned-agent-lane-down.ts` imports only the `TaskStallReason` TYPE back from here, so the runtime import
stays one-directional.
*/
import {
  deriveAssignedAgentLaneDownStall,
} from "./assigned-agent-lane-down.js";
import type { LifecycleColumns } from "../workflows/workflow-lifecycle-traits.js";
import {
  getTaskCompletionBlocker,
  getTaskMergeBlocker,
  isPreMergeStepsNotRunBlocker,
  isPreMergeStepsNotRunRefusal,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
} from "../merge/task-merge.js";
/*
FNXC:GateEvidenceWitness 2026-12-11-05:45 (RUFU-908):
The stall projection resolves the evidence class through the SAME finder the repair lane uses, so a
card can never render `evidence-wiped` on the chip while the seed lane calls it `never-ran` (or the
reverse). Reporting only: the code stays `pre-merge-gate-pending` and the refusal authority is
untouched.
*/
import { findGateEvidenceWipedRequiredStepIds } from "../merge/pre-merge-approval.js";
/* FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280): the chip and the stall ladder must reach the same verdict from ONE predicate, so the derived reason imports the classifier instead of restating its conjuncts. */
import {
  AWAITING_REVIEW_REVISION_STALL_REASON,
  isAwaitingReviewRevision,
} from "./review-revision-wait.js";
/* FNXC:MergeLaneDecline 2026-11-25-15:05 (RUFU-604 Step 5): the stall authority reads the refusal record
 * through the SAME validator the writer used, so a surface can never see a decline the record itself would
 * not call open. Imported from the record's own module rather than re-derived from `sourceMetadata`. */
import {
  mergeLaneDeclineRemedy,
  mergeLaneDeclineState,
  type MergeLaneDeclineCode,
} from "../merge/merge-lane-decline.js";

/*
FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174):
The board could say WHEN a card stopped moving (age staleness, in-review quiet windows) but not WHY.
The answering authorities already exist but each covers one slice: `getTaskMergeBlocker` for the
review lane, `allowsAutoMergeProcessing` for human-held cards, `getTaskCompletionBlocker` for the
real `blockedBy`/`dependencies` edges, and the lifecycle traits for terminal lanes. No read surface
stitched them together, so the same card reported "Merge stalled" in one lane and NOTHING when it
sat behind a dependency or in a hold column.

This helper is the canonical stitch, evaluated server-side at every task hydration site so list
consumers (board, search, the incremental sync stream) get one uniform `Task["stallReason"]`:
- answer is DERIVED, never persisted — the four inputs move on their own and a stored copy would
  drift from all of them;
- `undefined` means "moving or not derivable", so absence is not a claim of health — a WIP card
  whose agent died mid-run shows no reason until its stall badge fires;
- fail-OPEN by contract: a probe that throws must never break a task read, it only removes the
  diagnostic. That is the opposite of the merge authority, which fails closed — here a lying
  reason is worse than a missing one, so an unresolvable dependency reference is never asserted
  as a blocker.
The field is diagnostic-only: it must not be used as an auto-completion signal or as merge-gate
authority (the gate keeps asking the authorities directly, never this summary).
*/

/** Machine-readable classification of a stall/hold. The `reason` text is display copy and may be
 *  reworded; consumers that branch must branch on `code`. */
export type TaskStallReasonCode =
  /** The review lane refuses to merge: paused, blocking status, failed pre-merge step, … */
  | "merge-blocker"
  /** An enabled pre-merge gate has not run yet — a pipeline step pending, not a human task. */
  | "pre-merge-gate-pending"
  /*
  FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280):
  An authored `REVISE` verdict whose named remediation is still unfinished. This is a WORK state, so it
  sits beside the two other "a step is still owed" codes rather than beside `merge-blocker`: the merge
  door does refuse this card, but nothing is broken, and the entity that owns the next move is the
  executor running the published corrections — not the operator.

  The code exists because the two words that used to answer here were wrong in the same sentence.
  `Merge blocked` plus `Open the Review tab to see why it cannot merge` pointed an operator at a remedy
  for a state the card was already leaving on its own.
  */
  | "awaiting-review-revision"
  /** Nothing refuses; the card waits on a human because auto-merge processing is off for it. */
  | "held-human-review"
  /** A live `blockedBy`/`dependencies` edge keeps the card from being treated as complete. */
  | "dependency-blocker"
  /*
  FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
  The planning lane. RUFU-174's union answered only for delivery lanes, so the reported population —
  half a backlog sitting in the planning lane for days with `status: null` — produced no code at all
  and the operator had to patrol for it. These seven name the gate the card is behind.

  They are SEPARATE codes from the delivery ones on purpose: "the planner is full" and "the merge
  door refuses" need opposite remedies, and collapsing them would make the two answers
  indistinguishable to every consumer that branches on `code`.
  */
  /** Planning admission was withheld because no top-level planning slot was reservable. */
  | "plan-admission-throttled"
  /** The workflow's planning lane exists but excludes this card (manual intake / fast-lane skip). */
  | "plan-lane-ineligible"
  /** Planning is held by a plan-premise contract refusal (RUFU-246's episode is the evidence). */
  | "plan-premise-held"
  /** The card's spec artifact exists but cannot be read, so planning cannot start. */
  | "plan-spec-unreadable"
  /** The engine is waiting out a scheduled recovery backoff before it may re-attempt planning. */
  | "plan-recovery-backoff"
  /** Aged and eligible with nothing refusing it — no admission and no gate that can be named. */
  | "plan-no-admission"
  /** The row claims a branch holding commits that are not on the default branch. */
  | "recoverable-work"
  /*
  FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
  The execution lane's twin of `plan-admission-throttled`. A card refused at a hold->WIP seam had NO code
  at all — RUFU-180's stall sweep is review-lane only and RUFU-273's is planning-lane only — so a board
  could show a card that had been refused 16 536 times over two days and the card itself said nothing.
  It is a SEPARATE code from the planning family on the same grounds that family gives: "no planner slot
  is free" and "this card will not cross into WIP" need different remedies, and collapsing them would
  send an operator to triage capacity for a card that is already planned.
  */
  /** A hold->WIP crossing has been refused and the card is parked at the seam. */
  | "wip-admission-throttled"
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-05:10 (RUFU-807 Step 3):
  The release-sweep case neither existing admission code can name. `plan-admission-throttled` says the
  planner is busy and `wip-admission-throttled` says a slot is full; both are FALSE for a card whose Plan
  Review approved and whose WIP column has room — the truth is that the dispatcher's per-pass budget dies
  before it reaches this card. Field evidence ran 14+ hours with `capacity_refused=0`, so every existing
  code would have sent the operator to a knob that was not stuck. Separate code on the same grounds the
  other two families give: the remedies differ, and collapsing them makes the answers indistinguishable
  to every consumer that branches on `code`.
  */
  /** A planned, release-armed card is repeatedly left unevaluated by the hold/release sweep's budget. */
  | "release-sweep-budget-starved"
  /*
  FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
  The merge window's own phases. An open merge pass is an IN-FLIGHT state the board could not name:
  the card sat in review reading as ordinary queue while a 51-to-64-minute merge pass ran, queued
  behind another card's landing claim, held for a retry cooldown, or rebuilding on a moved tip. These
  five are SEPARATE codes from the merge-lane refusal codes above on that family's own grounds: a
  refusal names something that must be fixed, a phase names where in a merge window the card is, and
  collapsing them would send an operator to a remedy for a state the engine is working through. None
  of them is a fault claim, and none may alert (see `STALL_WEDGE_ACTIONS`) or count as a stalled
  review: the window is the normal shape of a landing, explained rather than flagged.
  */
  /** A merge pass has been entered for this card and has not landed or been reclaimed. */
  | "merge-pass-running"
  /** This card's landing is queued behind another card's integration-landing claim. */
  | "merge-land-claim-queued"
  /** Merge retries are exhausted; the card waits out the cooldown before another attempt. */
  | "merge-cooldown-hold"
  /** The integration branch advanced mid-pass; the reviewed candidate is being rebuilt. */
  | "merge-tip-rebuilding"
  /** The last merge pass ended without landing and a recovery sweep found its stale stamp. */
  | "merge-pass-abandoned"
  /*
  FNXC:AssignedAgentLaneDown 2026-11-28-07:10 (RUFU-1224):
  The card's assigned durable owner exists and its lane is stopped. This is neither admission code, and the
  reason it needed its own is the measured defect this whole change removes: a card whose owner had been
  `paused` with `error-retry-exhausted` for days was answered `wip-admission-throttled`, whose chip reads
  "WIP full / No execution slot" and whose card face offered Retry. Retry cannot fix a stopped lane, and
  the sentence was pointing at a knob that was not stuck - the column had room.

  It sits beside the two admission families rather than inside them because it is not an admission verdict
  at all: nothing refused this card. The admission family's question is "may this card cross into the next
  column, and how many slots are free"; every answer to that presupposes a live owner on the far side of
  the crossing, which is why a stopped lane makes them meaningless rather than merely wrong. The remedy is
  also opposite - an admission stall clears itself when a slot frees, and this one clears itself only when
  somebody starts the agent.
  */
  /** The assigned durable owner's lane is stopped, so nothing is polling this card at all. */
  | "assigned-agent-lane-down";

export interface TaskStallReason {
  code: TaskStallReasonCode;
  /** Operator-facing sentence: canonical blocker text from the underlying authority, or a fixed
   *  human-hold sentence for `held-human-review`. */
  reason: string;
  /** ISO timestamp of the read that produced this assessment (same clock as sibling signals). */
  observedAt: string;
  /**
   * Elapsed wait of a throttle-class stall, in milliseconds, measured by core from the durable episode's
   * OWN `firstAt` — never from `updatedAt`, which naming a card bumps (RUFU-350's measured
   * self-retraction). Present only for the throttle-class codes; every other code reports no measured
   * wait rather than a guessed one.
   *
   * FNXC:AssignedAgentLaneDown 2026-11-28-07:10 (RUFU-1224): `assigned-agent-lane-down` joins the codes
   * that carry it, and it means the same thing there — the wait since this card's announcement episode for
   * THIS owner and THIS recorded reason first published. The rung itself does not know when the lane
   * stopped and never guesses; with no matching episode the code reports the stall with no age, which is
   * the same honest absence the admission family uses.
   *
   * The field exists because "a two-day block must read differently from a fresh one", and every surface
   * that renders a stall resolves a CODE to its own localized copy and deliberately ignores this
   * `reason` string — a duration smuggled into the English sentence would be invisible to exactly the
   * operator the age is for. The number travels in the vocabulary; each surface formats it.
   */
  waitedMs?: number;
  /*
  FNXC:CapacityGateFacts 2026-11-02-22:20 (RUFU-372):
  The capacity-gate forensics, carried for the throttle-class capacity codes only. They exist so a card
  face can answer "which pool, how full, who holds it, since when" from the board payload it already
  fetched — before this, the answer lived only in a run-audit table no dashboard route reads, which is
  what made "capacity: none" on a stalled card a lie nobody could check.

  The three absence shapes are load-bearing and must stay distinct across every hop:
  - `capacityPoolId: null` — no pool was consulted (a scheduler-owned seam hand-off), so no fill exists.
  - `capacityHeldBy: undefined` — the holder set was never recorded.
  - `capacityHeldBy: []` — the pool is genuinely empty at zero occupancy (a limit-0 refusal).
  A mapper that coerces either of the first two to the second would silently turn "we did not look" into
  "we looked and found nothing", the exact misread that cost 16 536 rows to discover. `capacityGate` is
  the only field carrying the gate IDENTITY (`columnWip` / `schedulerAgentActive` / `maxConcurrent` /
  `unknown`); null means the writer predates the split, and a card that has since crossed a column may
  legitimately keep an older row while its lane-appropriate stall copy still renders from `code`.
  */
  /** Which admission gate bound, in the engine's `CapacityGateId` vocabulary; null = writer predates it. */
  capacityGate?: "columnWip" | "schedulerAgentActive" | "maxConcurrent" | "unknown" | null;
  /** The refused pool's identity; null when no pool was consulted. */
  capacityPoolId?: string | null;
  /** Occupants at the refusing sample; absent when no sample was taken. */
  capacityOccupants?: number;
  /** The resolved limit at the refusing sample; absent when no pool was consulted. */
  capacityLimit?: number;
  /** Task ids occupying the pool at the refusing sample; undefined when unrecorded, [] when empty. */
  capacityHeldBy?: string[];
  /** How long the pool's longest-held occupant has stood there, in ms. */
  capacityOldestHolderAgeMs?: number;
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  WHICH gate refused, on the reservation seam's own vocabulary (`TaskWipRefusalGate`) — not to be confused
  with `capacityGate` above, which answers a different question in a different vocabulary: which member of
  the CAPACITY family bound. A card refused by another card's file-scope lease reports `refusalGate:
  "file-scope-lease"` and no capacity gate at all, and that distinction is the whole deliverable: before
  it, the only identity a refusing card could carry was a capacity label plus the occupancy of a pool that
  never refused it.

  `null` and absent are the same honest claim here and both mean "this observation did not come from the
  reservation seam" — a graph park, a column-capacity refusal, or a row written before this field existed.
  Neither may be rendered as "no gate" or as "unknown gate", because `"unknown"` is itself a member of the
  vocabulary reserved for a branch that ran and could not name itself.
  */
  refusalGate?: TaskWipRefusalGate | null;
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  WHICH readiness probe refused, on core's own `TaskWipAdmissionReadinessReason` vocabulary, for the two
  readiness-class gates (`awaiting-planning`, `awaiting-approval`). Declared as a named field on the same
  precedent as `capacityGate` and `refusalGate` above, because a rendered surface must not have to re-read
  `sourceMetadata` to ask a question the authority already answered, and a free-text field would let every
  surface invent its own wording for one measurement.

  The three-way split this field is the key for is a COPY split, not a code split: `code` stays
  `wip-admission-throttled` and no surface may invent a `wip-admission-unplanned` code, because the operator
  problem is one condition (the card will not cross) whose remedy already differs by class. Absent means this
  refusal was not a readiness refusal, and is rendered with the capacity-class copy it has always had; it is
  NOT "no reason" and not "unknown reason", for the same reason `refusalGate` reserves `"unknown"` for a
  branch that ran and could not name itself.
  */
  readinessReason?: TaskWipAdmissionReadinessReason | null;
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  Which CLASS of withheld crossing the refusing writer declared: a slot/release shortage (`capacity`, the
  operator's lever is the column) or this card's own planning-and-approval posture (`readiness`, where no amount
  of freed capacity moves it). Rendered copy branches on THIS field and never on `code`: the single wire code
  stays `wip-admission-throttled` for both, and the stored episode `code` is a label that can sharpen upward
  across a wait (RUFU-958), so it cannot carry the distinction.

  Absent means the row predates the field and renders exactly the copy it renders today. Absent is NOT `capacity`:
  treating it as capacity would put the slot sentence back on every readiness card that has no arm recorded,
  which is the misdirection this field exists to remove.
  */
  readinessClass?: TaskWipAdmissionRefusalClass | null;
  /*
  FNXC:MergeLaneDecline 2026-11-25-15:05 (RUFU-604 Step 5):
  WHICH REFUSAL produced this stall, when a merge lane authored one. Measured on RUFU-558/RUFU-760: the
  merge door refused both cards on every pass (`AUTO_MERGE_RETRY_REJECTED: pre-merge approval recorded
  against different content`) while the read path answered "nothing is stuck", because a card whose
  `status` was already set never reached the decline and nothing in the vocabulary carried the refusal at
  all. The board, the census and this authority therefore agreed a refused card was fine.

  This is a WIDENING OF THE READ, not a new code: `code` stays `merge-blocker` and `reason` stays the
  door's canonical sentence, byte-identical. A decline is the REASON an existing code was reached, and
  inventing a `merge-lane-declined` code would put two authorities in charge of one observable condition.

  Why the four fields and no others: `code` is the closed vocabulary every surface branches on (the
  remedies differ between `stale-content` and `history-diverged` even though the refusal sentence does
  not), `gate` names the gate the lane named when it named one, `at` is the refusal instant so a surface
  can show that the refusal PRECEDES any later green, and `remedy` is engine-owned data the operator acts
  on. No fingerprint, SHA, path or verdict prose travels here — those belong to the record, not the read.
  */
  mergeLaneDecline?: {
    code: MergeLaneDeclineCode;
    /** The gate the refusal named; absent means the lane named none. Never a guess. */
    gate?: string;
    /** ISO instant of the refusal itself, not of this read. */
    at: string;
    /** What the operator (or a lane) has to do for this code. */
    remedy: string;
  };
}

/** The task fields the derivation reads. `getTaskMergeBlocker`/`getTaskCompletionBlocker` take
 *  narrower picks; this is their union plus `column` for the lane gates. */
export type StallableTask = Pick<
  Task,
  | "id"
  | "column"
  | "paused"
  | "pausedReason"
  | "status"
  | "error"
  | "steps"
  | "workflowStepResults"
  | "repositoryScope"
  | "blockedBy"
  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
  The receipt half of the `queued` test needs the overlap marker as well as `blockedBy`, because the
  file-scope lease gate authors `overlapBlockedBy` and leaves `blockedBy` alone
  (`executor/file-scope-lease-dispatch-gate.ts`), while the dependency gate authors `blockedBy`. A Pick
  that carried only the first would call a file-scope deferral receiptless and chip a card whose
  predecessor is named on its own row. `overlapBlockedBy` is an already-hydrated persisted column
  (`types/task/task-core.ts`), so widening the Pick costs no read on any of the four hydration paths.
  */
  | "overlapBlockedBy"
  | "dependencies"
  /*
  FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
  The planning branch reads the two row episodes (`sourceMetadata` carries both `planAdmissionStall`
  and RUFU-246's `planPremiseRejection`), the scheduler's backoff timestamp, and the pause the
  operator authored. Every field is already persisted, so the branch costs no additional read.
  */
  | "sourceMetadata"
  | "nextRecoveryAt"
  | "userPaused"
> & Partial<Pick<Task, /*
  FNXC:ZeroCommitWorkspaceDelivery 2026-09-30-20:52 (RUFU-451):
  The review-lane branch composes `getTaskMergeBlocker`'s answer, and that door now looks past exactly
  one false terminal — the workspace partial-land park written for a card authorized to deliver zero
  commits. Declaring the flag OPTIONAL here keeps the two classifiers answering the same question about
  the same row: a card whose stall reason is derived without the flag keeps today's refusal (fail-closed),
  while a hydrated row reports no `merge-blocker` stall for a delivery its own plan called source-free.
  */ "noCommitsExpected" /*
  FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
  The derived step-plan parse failure joins the optional pick so the review-lane branch quotes the
  door's own unparsable-plan refusal: a card whose plan cannot be read answers `merge-blocker` with that
  sentence as its reason, produced by the SAME classifier the merge door runs. Optional, so a derivation
  over a row that never attempted the parse keeps today's answer exactly.
  */ | "stepSyncFailure">>;

export interface TaskStallReasonContext {
  /** Clock (ms epoch) shared with sibling signals; `observedAt` derives from it. */
  now?: number;
  /**
   * Resolved review-lane membership (`resolveReviewColumnsForTask`). Omitted or empty keeps the
   * legacy `"in-review"` literal, matching the DELIBERATE-LITERAL default the merge authority
   * documents for unconverted callers.
   */
  reviewColumns?: ReadonlySet<string>;
  /**
   * Resolved lifecycle lanes for the task's own workflow. Each terminal role falls back to its
   * literal (`done`/`archived`) independently, mirroring the sibling fallback style.
   */
  lifecycleColumns?: LifecycleColumns | undefined;
  /**
   * Resolved required pre-merge gate ids (`resolveRequiredPreMergeStepIds`). Omitted, the gate
   * keeps the legacy results-only semantics and `pre-merge-gate-pending` cannot occur.
   */
  requiredPreMergeStepIds?: ReadonlySet<string>;
  /**
   * `allowsAutoMergeProcessing(task, settings)`. A `false` here is what surfaces a clean review
   * card as `held-human-review`; omitted is treated as allowed. NOTE: unlike `inReviewStall`,
   * which SUPPRESSES its stall signal under this flag, this derivation must still name the hold —
   * the card genuinely waits on a human then.
   */
  autoMergeAllowed?: boolean;
  /*
  FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
  Resolved planning-lane membership for the task's own workflow — the union of the `intake` and
  `hold` trait columns (`columnsWithFlag`). Omitted or empty means "the caller could not resolve a
  planning lane", and the planning branch stays silent: an unnamed card is acceptable, a card told
  it is stalled in a lane its workflow does not have is a lie. There is deliberately no legacy
  literal fallback here, unlike the review/terminal lanes — `todo`/`triage` as a fallback would
  stamp a planning stall on cards in a workflow that renamed its planning column.
  */
  /** Resolved planning-lane column ids (the `intake` and `hold` trait columns). */
  planningColumns?: ReadonlySet<string>;
  /** Suppression decided by the call site: fresh `agent:log` activity means an agent is actively
   *  working the card, so no stall may be asserted. The merge-queued half of RUFU-174's suppression
   *  moved HERE as `mergeQueued` (RUFU-1392): a queued card may still name its merge-window phase,
   *  and the derivation applies the queued suppression to every answer EXCEPT that phase. */
  suppressed?: boolean;
  /*
  FNXC:MergeWindowPhase 2026-12-09-17:35 (RUFU-1392):
  True when the task is in the merge queue (the read side's `mergeQueuedTaskIds`). RUFU-174 suppressed
  EVERY stall answer for such a card; that suppression is preserved here for every existing answer and
  lifted ONLY for the merge-window phase family, which is the one answer a queued card is allowed to
  give (the queue membership IS the merge window). Omitted is treated as not-queued, so every existing
  caller keeps its exact behaviour.
  */
  mergeQueued?: boolean;
  /**
   * Lock-free reference resolver for `blockedBy`/`dependencies` targets. Called ONLY when the card
   * reaches the dependency branch, and only once per unresolved reference. A resolver that cannot
   * find the reference (missing or soft-deleted) returns null — a stale marker must never be
   * reported as a live blocker, so an unresolved `blockedBy` silently clears exactly like the
   * completion gate treats it.
   */
  resolveDependency?: (taskId: string) => Promise<Pick<Task, "id" | "column"> | null | undefined>;
  /** Per-dependency terminal/review lanes keyed by the DEPENDENCY's id (its workflow decides).
   *  A dependency absent from the map keeps the legacy literals. */
  satisfactionColumnsByTaskId?: ReadonlyMap<string, { terminal: ReadonlySet<string>; review: ReadonlySet<string> }>;
}

/**
FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174):
Fixed sentence for the human-hold branch, exported so tests and consumers assert the literal instead of restating it.
The branch fires when `allowsAutoMergeProcessing(task, settings)` answers false, which is a BOARD-level gate with a per-task and per-PR
exception: automatic merge processing is withheld when project `settings.autoMerge === false` unless the task opts back in with
`autoMerge: true`, or when the card carries a live human-authored open PR. A per-task `autoMerge: false` under a project that is ON
is NOT a hold on this gate (the merger parks it as manual-required elsewhere), so the sentence deliberately describes the gate's answer
about the card rather than claiming a task-level setting caused it.
*/
export const HELD_HUMAN_REVIEW_STALL_REASON =
  "Waiting on a human: automatic merge processing is withheld for this card, so review completion does not merge it";

/*
FNXC:GateEvidenceWitness 2026-12-11-05:45 (RUFU-908):
One exported helper builds the WITNESSED unrun-gate stall sentence so it is stable and greppable and
no surface restates it. Contract:
- It names the gate, what happened to its evidence (destroyed by a reopen move), and the two remedies
  (a re-run of the gate, or the FN-7720 operator audited bypass). It never claims a re-run happened.
- THE CANONICAL SENTENCE STAYS THE SUFFIX: `isPreMergeStepsNotRunRefusal` matches by `includes`, so
  every wrap-aware consumer of the stall reason keeps answering; editing the tail would silently
  deafen them (the RUFU-604 `namedMergeRefusal` precedent for the stale-content blocker).
- The caller resolves the gate ids through `findGateEvidenceWipedRequiredStepIds`, the same finder the
  repair lane uses, so chip and seed lane can never disagree about the class.
*/
export function gateEvidenceWipedStallReason(gateId: string | undefined): string {
  const gate = gateId ? `Gate '${gateId}'` : "A required pre-merge gate";
  return `${gate} ran and completed, but a reopen move destroyed its completion record (evidence-wiped); `
    + `a re-run of the gate or the operator audited bypass is the remedy: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`;
}

/*
FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
One fixed sentence per planning-lane code, exported on the `HELD_HUMAN_REVIEW_STALL_REASON` pattern so
tests assert the literal instead of restating it. Each names the gate that is holding the card and who
owns it; none of them pair "merge" with "blocked", because nothing about the merge is at stake here and
the operator reading a planning card must not be sent to the delivery lane for an answer.
*/

/** Capacity gate (FN-8600): the planner declined to admit the card, it did not refuse it. */
export const PLAN_ADMISSION_THROTTLED_STALL_REASON =
  "Waiting for a planner slot: planning admission is withheld while the running planner capacity is full";

/** The card sits in a declared planning lane that never plans cards of this kind. */
export const PLAN_LANE_INELIGIBLE_STALL_REASON =
  "Waiting for a person to release it: this card's workflow lane does not plan it automatically";

/** RUFU-246's premise episode is present: the plan was refused against its own contract. */
export const PLAN_PREMISE_HELD_STALL_REASON =
  "Planning is held: the last plan was refused for violating its own stated premises, so a corrected plan is required";

/** The spec artifact exists but the read failed (a missing file is `ENOENT` and is NOT this code). */
export const PLAN_SPEC_UNREADABLE_STALL_REASON =
  "Planning cannot start: the card's written plan exists but cannot be read from task storage";

/** A future `nextRecoveryAt` parks the card until the scheduled retry. */
export const PLAN_RECOVERY_BACKOFF_STALL_REASON =
  "Waiting out a scheduled recovery pause before planning is attempted again";

/** The residual: aged, eligible, nothing refuses it, and no admission happened. */
export const PLAN_NO_ADMISSION_STALL_REASON =
  "No planning admission has been recorded for this card, and no gate that refuses it can be named";

/** The row names a branch whose commits are not on the default branch. */
export const RECOVERABLE_WORK_STALL_REASON =
  "This card's claimed branch holds commits that are not on the default branch, so work exists that the card does not show";

/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
One fixed sentence per REFUSING GATE, in the shape `PLAN_*_STALL_REASON` establishes — each names its own
gate rather than sharing a generic "capacity" phrase. Two deliberate differences from the planning table:

- All nine gate literals collapse onto the ONE stall code `wip-admission-throttled`. The planning family
  exposes its episode codes as stall codes; here the operator's question is one thing ("why has this
  planned card not entered WIP?") and the gate is the detail, so the code stays stable while the
  sentence names the gate. Splitting it into nine codes would force every consumer that branches on
  code to enumerate a vocabulary it does not need.
- `scheduler-seam` says plainly that NO capacity pool was consulted. RUFU-372's entire finding was that
  two different shapes both reported `reason=capacity`, which sent operators hunting a limit that was
  never binding; a sentence that repeats that mistake would undo the label the enum exists to carry.

No sentence interpolates an id, a count, or a path. Age is the one variable that must read differently
for a two-day block, and it travels as `TaskStallReason.waitedMs` rather than inside these strings, so
the surfaces that localize by code can still render it.
*/

/** KTD-2 authority hand-off: the graph declined to move and NO capacity pool was consulted. */
export const WIP_ADMISSION_SCHEDULER_SEAM_STALL_REASON =
  "Waiting to enter work-in-progress: the scheduler owns this crossing and has not released the card; no capacity pool was consulted";

/** A real in-transaction move was refused by a finite work-in-progress pool. */
export const WIP_ADMISSION_COLUMN_CAPACITY_STALL_REASON =
  "Waiting to enter work-in-progress: the work-in-progress column is at its limit for this card's pool";

/** A capacity refusal arrived with no structured facts, so the refusing column is unknown. */
export const WIP_ADMISSION_UNPROVEN_STALL_REASON =
  "Waiting to enter work-in-progress: the move was refused for capacity but the refusing column cannot be identified";

/** The sweep measured the target column at or over its limit. */
export const WIP_ADMISSION_DOWNSTREAM_FULL_STALL_REASON =
  "Waiting to enter work-in-progress: the next column is full";

/** A slot was found and the in-transaction move still refused. */
export const WIP_ADMISSION_MOVE_REFUSED_STALL_REASON =
  "Waiting to enter work-in-progress: a slot was found but the move was refused";

/** The workflow declares nowhere to release the card into. */
export const WIP_ADMISSION_NO_TARGET_STALL_REASON =
  "Waiting to enter work-in-progress: this card's workflow declares no column to release it into";

/** Readiness, not capacity: the card is not planned yet. */
export const WIP_ADMISSION_AWAITING_PLANNING_STALL_REASON =
  "Waiting to enter work-in-progress: the card is not planned yet, so release is withheld";

/** Readiness, not capacity: an approval gate holds it. */
export const WIP_ADMISSION_AWAITING_APPROVAL_STALL_REASON =
  "Waiting to enter work-in-progress: an approval gate is withholding release";

/*
FNXC:WipAdmissionHeldReason 2026-11-20-22:52 (RUFU-758):
The plan-premise gate's sentence, worded deliberately: it names the card's OWN contract as the refusing
authority and never says "slot", "capacity" or "move". That wording is the whole deliverable. Before it
existed, a card refused by RUFU-246's premise gate read as `WIP_ADMISSION_MOVE_REFUSED_STALL_REASON`,
"a slot was found but the move was refused" — a sentence that is not merely unhelpful but false, because
the premise door refuses BEFORE any reservation is taken, so no slot was ever sought. An operator
following that sentence adjusts a WIP limit that is not binding, which is RUFU-372's wrong-knob defect
reproduced one level down. It covers the whole premise family (stale, invalid, unreadable, exhausted) in
one fixed string like every other gate here: no id, count or path interpolates it, and the specific
premise verdict rides the episode and the task history, not the badge.
*/
/** Readiness, not capacity: the card's own plan-premise contract does not hold. */
export const WIP_ADMISSION_PLAN_PREMISE_STALL_REASON =
  "Waiting to enter work-in-progress: the card's own plan-premise contract does not hold, so release is withheld until its plan is verified again";

/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
Deliberately does NOT name a slot, a pool, or a limit. This sentence is the honest arm for every refusal
the reservation seam attributed to a specific gate, and the gate's own name arrives through `refusalGate`
rather than through this string, because the sentence is fixed copy rendered in seven locales while the
gate is a measurement. The wording that used to cover these cards — "a slot was found but the move was
refused" — asserted a capacity check that in the measured case had concluded the opposite, so a sentence
naming a slot is now reserved for the one arm that genuinely found one.
*/
export const WIP_ADMISSION_GATE_REFUSED_STALL_REASON =
  "Waiting to enter work-in-progress: an admission gate refused the reservation; see the gate named on this card";

/** Code union of the persisted WIP-admission episode — the gates the row itself can carry (RUFU-393). */
type WipAdmissionEpisodeCode = TaskWipAdmissionStallCode;

/** Episode gate -> stall sentence. A fixed table: a gate with no entry cannot appear as a stall. */
export const WIP_ADMISSION_STALL_SENTENCES: Record<WipAdmissionEpisodeCode, string> = {
  "scheduler-seam": WIP_ADMISSION_SCHEDULER_SEAM_STALL_REASON,
  "column-capacity": WIP_ADMISSION_COLUMN_CAPACITY_STALL_REASON,
  "capacity-rejection-without-facts": WIP_ADMISSION_UNPROVEN_STALL_REASON,
  "downstream-full": WIP_ADMISSION_DOWNSTREAM_FULL_STALL_REASON,
  "move-rejected-or-no-slot": WIP_ADMISSION_MOVE_REFUSED_STALL_REASON,
  "no-downstream-capacity-column": WIP_ADMISSION_NO_TARGET_STALL_REASON,
  "awaiting-planning": WIP_ADMISSION_AWAITING_PLANNING_STALL_REASON,
  "awaiting-approval": WIP_ADMISSION_AWAITING_APPROVAL_STALL_REASON,
  "plan-premise-unmet": WIP_ADMISSION_PLAN_PREMISE_STALL_REASON,
  "reservation-gate-refused": WIP_ADMISSION_GATE_REFUSED_STALL_REASON,
};

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
The readiness arms' canonical sentences. The gate-level `WIP_ADMISSION_AWAITING_PLANNING_STALL_REASON` above
says "the card is not planned yet", which is true for two of the eight arms and FALSE for the other six: a
card whose Plan Review has no verdict IS planned, and a card a planner is mid-session on is not "not planned".
That sentence is what a consumer of `TaskStallReason.reason` reads, so the readiness refusal had to stop
reporting one shape for eight conditions - the same conflation this file's own `capacityGate`/`refusalGate`
split removed for capacity.

This is a WIDENING OF THE READ and not a new code, on RUFU-604's grounds: `code` stays
`wip-admission-throttled` and every capacity-class sentence stays byte-identical, so a surface that branches
on code or on `reason` for a capacity refusal sees no change at all. An episode with no `readinessReason` - a
row written before this field existed, or a capacity park - keeps the gate-level table verbatim, which is what
makes the change safe against the rows already on the board.

No sentence interpolates an id, a count, or a path, and none names a next actor: the next actor differs per
surface (the card, the planner, the operator) and is authored where that surface knows it.
*/
export const WIP_ADMISSION_READINESS_STALL_SENTENCES: Record<TaskWipAdmissionReadinessReason, string> = {
  "plan-review-pending":
    "Waiting to enter work-in-progress: Plan Review has not reported a passing verdict for this plan, so release is withheld",
  "human-plan-approval-pending":
    "Waiting to enter work-in-progress: this plan waits on an operator approval decision, so release is withheld",
  "planning-status":
    "Waiting to enter work-in-progress: a planner session is still writing this card's plan, so release is withheld",
  "needs-replan":
    "Waiting to enter work-in-progress: this plan was rejected and waits to be replanned, so release is withheld",
  "duplicate-prompt":
    "Waiting to enter work-in-progress: this card's plan is only a duplicate redirect to its canonical card, so release is withheld",
  "seed-prompt":
    "Waiting to enter work-in-progress: this card still holds only its original request, so release is withheld",
  unplanned:
    "Waiting to enter work-in-progress: the readiness probe found this card unready for execution and did not classify which arm binds, so release is withheld",
  "approval-gate":
    "Waiting to enter work-in-progress: an approval gate holds this card, so release is withheld",
};

/*
FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
The readiness sentence for a refusal that declared its CLASS but not its ARM - the graph's own suspended seam,
and every row whose arm never arrived. It says what is true (a readiness posture, not a capacity shortage, is
holding the crossing) and stops there. It exists because the alternative was the gate-level `awaiting-planning`
sentence, which claims the card is not planned yet - a claim a card sitting in front of an unsatisfied Plan
Review disproves, and the exact misdirection this task removes.
*/
export const WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON =
  "Waiting to enter work-in-progress: a readiness gate holds this card and recorded no arm, so release is withheld";

/*
FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
One fixed sentence per merge-window phase code, exported on the `HELD_HUMAN_REVIEW_STALL_REASON`
pattern so tests assert the literal instead of restating it. None of them pairs "merge" with "blocked"
or "failed": a phase names where in a merge window the card is, and the copy must never read as a fault
claim. The holder id and the rebuild counter never enter a sentence — they are forensics on the episode
and the dashboard's copy groups render them, while these fixed strings stay translator-stable.
*/

/** A merge pass is open for this card and has not landed or been reclaimed. */
export const MERGE_PASS_RUNNING_STALL_REASON =
  "Merge in progress: a merge pass is open for this card and has not landed yet";

/** This card's landing waits behind another card's integration-landing claim. */
export const MERGE_LAND_CLAIM_QUEUED_STALL_REASON =
  "Merge queued: another card holds the integration-landing claim for this branch, so this landing waits for it";

/** Merge retries are exhausted; the card waits out the cooldown before another attempt. */
export const MERGE_COOLDOWN_HOLD_STALL_REASON =
  "Merge cooldown: retry attempts are exhausted and this card waits out the cooldown before another attempt";

/** The integration branch advanced mid-pass; the reviewed candidate is being rebuilt on the new tip. */
export const MERGE_TIP_REBUILDING_STALL_REASON =
  "Merge rebuilding: the integration branch advanced while this card was merging, so its reviewed candidate is being rebuilt on the new tip";

/** The last merge pass ended without landing and a recovery sweep found its stale stamp. */
export const MERGE_PASS_ABANDONED_STALL_REASON =
  "Merge pass abandoned: the last merge pass ended without landing, and a recovery sweep cleared its stale merge stamp";

/** Episode code -> stall reason. A fixed table: an episode code with no entry cannot appear as a stall. */
export const MERGE_WINDOW_PHASE_SENTENCES: Record<MergeWindowPhaseCode, string> = {
  "merge-pass-running": MERGE_PASS_RUNNING_STALL_REASON,
  "merge-land-claim-queued": MERGE_LAND_CLAIM_QUEUED_STALL_REASON,
  "merge-cooldown-hold": MERGE_COOLDOWN_HOLD_STALL_REASON,
  "merge-tip-rebuilding": MERGE_TIP_REBUILDING_STALL_REASON,
  "merge-pass-abandoned": MERGE_PASS_ABANDONED_STALL_REASON,
};

/** Code union of the persisted episode — the codes the row itself can carry (RUFU-273). */
type PlanAdmissionEpisodeCode = TaskPlanAdmissionStallCode;

/** Episode code -> stall reason. A fixed table: an episode code with no entry cannot appear as a stall. */
const PLAN_ADMISSION_STALL_SENTENCES: Record<PlanAdmissionEpisodeCode, string> = {
  "plan-admission-throttled": PLAN_ADMISSION_THROTTLED_STALL_REASON,
  "plan-lane-ineligible": PLAN_LANE_INELIGIBLE_STALL_REASON,
  "plan-spec-unreadable": PLAN_SPEC_UNREADABLE_STALL_REASON,
  "plan-no-admission": PLAN_NO_ADMISSION_STALL_REASON,
  "recoverable-work": RECOVERABLE_WORK_STALL_REASON,
};

/**
 * Read the persisted planning-admission-stall episode off a row (RUFU-273).
 *
 * Validation is structural, not permissive: a stored payload whose `code` is outside the fixed union
 * is treated as no episode at all. The episode is written by two engine lanes and read on every task
 * read, so a malformed or hand-edited value must degrade to silence rather than surface a code the
 * dashboard has no copy for.
 */
export function readPlanAdmissionStallEpisode(
  sourceMetadata: Record<string, unknown> | undefined,
): TaskPlanAdmissionStallEpisode | undefined {
  const raw = sourceMetadata?.[PLAN_ADMISSION_STALL_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<TaskPlanAdmissionStallEpisode>;
  if (!isPlanAdmissionEpisodeCode(candidate.code)) return undefined;
  if (typeof candidate.lastAt !== "string" || typeof candidate.firstAt !== "string") return undefined;
  if (typeof candidate.stallCount !== "number" || !Number.isFinite(candidate.stallCount)) return undefined;
  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:31 (RUFU-700):
  A present-but-invalid `parkedStatus` is DROPPED, not rejected: the episode still validates and every
  other field survives, because this field is recorded evidence (audit metadata, History), never a
  decision input — but a hand-edited or corrupt value must never ride through into a downstream audit row.
  A stored failure is read for presence only, and the same discipline applies here: a non-string is not a
  closed status value, so it does not get to travel.
  */
  if (candidate.parkedStatus !== undefined && (typeof candidate.parkedStatus !== "string" || candidate.parkedStatus === "")) {
    const { parkedStatus: _dropped, ...rest } = candidate as TaskPlanAdmissionStallEpisode;
    void _dropped;
    return rest;
  }
  return candidate as TaskPlanAdmissionStallEpisode;
}

/** True when `code` is one of the codes the row may carry. Keeps the union the single source of truth. */
function isPlanAdmissionEpisodeCode(code: unknown): code is PlanAdmissionEpisodeCode {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(PLAN_ADMISSION_STALL_SENTENCES, code);
}

/*
FNXC:PlanningAdmissionStall 2026-09-25-18:20 (RUFU-273):
The WRITE half of the episode contract, placed next to the read half so the two can never drift.
Triage's throttle site and the reconciliation sweep are independent writers of the same key, and each
one runs on a short poll. Without one shared decider, the obvious implementations are both wrong: a
naive "write what I just observed" stamps `firstAt` with the current poll and rewrites the row every
~15 s for a stall that lasts hours, while a naive "write only if the key is absent" freezes the FIRST
gate ever observed and hides the later, truer one (a card throttled for capacity that has since lost
its lane eligibility would claim "waiting for a planner slot" forever).

So the rule is: the same code refreshes `lastAt` and preserves `firstAt`, a DIFFERENT code restarts
the episode and resets `stallCount`, and `stallCount` increments only for a same-code repeat. The
refresh floor is what makes an hourly poll cheap: a sustained stall writes at most once per floor.
*/

/** How often a sustained same-code stall may re-stamp `lastAt` (RUFU-273). */
export const PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS = 15 * 60_000;

/** Observation payload a writer contributes; `code` is required, the rest is optional evidence. */
export interface PlanAdmissionStallObservation {
  code: TaskPlanAdmissionStallCode;
  /** Stable dedupe signature supplied by the writer (e.g. triage's gate signature). */
  signature?: string;
  ageMs?: number;
  uniqueCommitCount?: number;
  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
  The stale terminal park status observed on the row at this observation, when the writer saw one. The
  write decider takes it when supplied and otherwise PRESERVES the stored value, so a writer that does not
  know the concept (triage) neither erases it nor invents it.
  */
  parkedStatus?: Task["status"];
}

/**
 * Decide whether an observation justifies a row write, and produce the episode to write.
 *
 * Returns `undefined` when the write must be skipped — a sustained same-code stall inside the refresh
 * floor, or a `recoverable-work` re-observation whose commit evidence is unchanged and already fresh.
 * The caller writes the returned episode through `sourceMetadataPatch` keyed by
 * `PLAN_ADMISSION_STALL_METADATA_KEY`, which is what keeps unrelated provenance keys alive.
 */
export function planAdmissionStallWrite(
  existing: TaskPlanAdmissionStallEpisode | undefined,
  observation: PlanAdmissionStallObservation,
  observedAt: number = Date.now(),
): TaskPlanAdmissionStallEpisode | undefined {
  const now = new Date(observedAt).toISOString();
  const lastAtMs = existing ? Date.parse(existing.lastAt) : Number.NaN;
  const freshEnough = Number.isFinite(lastAtMs) && observedAt - lastAtMs < PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS;
  const sameCode = existing?.code === observation.code;

  // A different gate is a new episode: it restarts the clock and resets the repeat counter.
  if (existing && !sameCode) {
    return {
      code: observation.code,
      lastAt: now,
      firstAt: now,
      stallCount: 1,
      ...(observation.signature !== undefined ? { signature: observation.signature } : {}),
      ...(observation.ageMs !== undefined ? { ageMs: observation.ageMs } : {}),
      ...(observation.uniqueCommitCount !== undefined ? { uniqueCommitCount: observation.uniqueCommitCount } : {}),
      // RUFU-700: the observed park wins; a writer that supplies none preserves the stored value.
      ...(parkedStatusForWrite(observation, existing) !== undefined ? { parkedStatus: parkedStatusForWrite(observation, existing) } : {}),
    };
  }

  if (existing && sameCode && freshEnough) return undefined;

  // Unchanged recoverable-work evidence adds nothing; the counts are the whole signal.
  if (
    existing
    && sameCode
    && observation.code === "recoverable-work"
    && observation.uniqueCommitCount === existing.uniqueCommitCount
  ) {
    return undefined;
  }

  return {
    code: observation.code,
    lastAt: now,
    firstAt: existing?.firstAt ?? now,
    stallCount: (existing?.stallCount ?? 0) + 1,
    ...(observation.signature !== undefined ? { signature: observation.signature } : existing?.signature !== undefined ? { signature: existing.signature } : {}),
    ...(observation.ageMs !== undefined ? { ageMs: observation.ageMs } : {}),
    ...(observation.uniqueCommitCount !== undefined ? { uniqueCommitCount: observation.uniqueCommitCount } : {}),
    // RUFU-700: same rule on the refresh and new-episode arms — observed wins, stored is preserved.
    ...(parkedStatusForWrite(observation, existing) !== undefined ? { parkedStatus: parkedStatusForWrite(observation, existing) } : {}),
  };
}

/*
FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
The parkedStatus carry rule in one place: a supplied observation value wins, an omitted one preserves the
stored value, and an absent stored value stays absent. An unlisted key is silently dropped on the next
refresh by this function's own copy-forward lists, which is exactly why the rule lives here rather than at
each call site.
*/
function parkedStatusForWrite(
  observation: PlanAdmissionStallObservation,
  existing: TaskPlanAdmissionStallEpisode | undefined,
): Task["status"] | undefined {
  return observation.parkedStatus !== undefined ? observation.parkedStatus : existing?.parkedStatus;
}

/**
 * The key-preserving clear patch for the episode (RUFU-273). Writers must use this rather than
 * touching `sourceMetadata` wholesale — a whole-field wipe would orphan `duplicateOf`, `handoffFrom`,
 * and `contentFingerprint` alongside the stall episode.
 */
export function clearPlanAdmissionStallPatch(): Record<string, unknown> {
  return { [PLAN_ADMISSION_STALL_METADATA_KEY]: null };
}

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-05:10 (RUFU-807 Step 3):
The read/write pair for the hold-release starvation episode, kept beside the planning pair it mirrors so
the two cannot drift. The floors copy RUFU-393's values and its reasoning verbatim: the REFRESH floor
bounds writes (an unbounded ~180 rows/hour/card becomes at most 4), and the longer ESCALATION floor gates
the CHIP — a pass that truncates once is normal scheduling, while an armed card the sweep still has not
reached an hour later has no other announcer, because every planning-lane announcer belongs to triage and
none of them observes the release sweep.

The writer is the sweep itself — the one lane that can see "this pass died at its deadline with this card
unevaluated". Nothing here infers that from elapsed time, which is the mistake RUFU-393 names: an
inference at read time would be a second authority competing with the observer.
*/

/** How often one sustained starvation episode may re-stamp `lastAt`. */
export const HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS = 15 * 60_000;

/** How long an armed card must have been left unevaluated before the badge fires (longer on purpose). */
export const HOLD_RELEASE_STARVATION_ESCALATION_FLOOR_MS = 60 * 60_000;
/*
FNXC:HoldReleaseArmedPriority 2026-11-21-06:05 (RUFU-807 Step 3):
The SECOND way a badge fires, and the one that answers quickly. The hour floor on its own was too late for
the measured shape: one card sat 2.0 days (`longest held 7186192ms`) under passes that each truncated with
`unevaluated=700`, so an operator reading the board during hour one saw nothing wrong with it. Three
CONSECUTIVE budget deferrals separates a mechanism from bad luck: one truncated pass is ordinary scheduling
(RUFU-698's entire premise is that the next pass rotates the tail forward), while a card the rotation
reaches three times in a row is not being rotated to, it is being skipped. It counts PASSES and not
milliseconds, so it names a starved card well inside an hour on a fast-polling board and cannot be outrun
by a board whose poll interval happens to be long.
*/
export const HOLD_RELEASE_STARVATION_NAME_AFTER_DEFERRALS = 3;

/**
 * The single operator sentence for the code. Display copy; consumers branch on `code`.
 *
 * FNXC:HoldReleaseCoverageNotCapacity 2026-12-07-12:55 (RUFU-1296 Step 3):
 * This sentence used to blame a budget — "has not reached it within its per-pass budget" — and the blame was
 * wrong in the one case it was read. The measured population behind the code carried `live_exec=0` and
 * `moves/30m=0` with 1 158 cards unevaluated: no slot was contended, nothing was full, and the operator who
 * followed the sentence went to look for a capacity knob. What the code actually records is that each pass
 * evaluates the few cards at the head of its queue and this card has not been among them, which is a coverage
 * fact. The CODE stays `release-sweep-budget-starved` — a code union and its stored episodes are not renamed
 * for a wording change, and every persisted row would read as an unknown code — only its sentence moved.
 */
export const HOLD_RELEASE_STARVED_STALL_REASON =
  "Its release is armed, but the hold-release sweep has not reached this card: each pass evaluates the few cards at the head of its queue and this one has not been among them. It is waiting on the sweep's coverage, not on a free slot.";

/** Code union of the persisted episode — the codes the row itself can carry. */
type HoldReleaseStarvationEpisodeCode = TaskHoldReleaseStarvationCode;

/** Episode code -> stall reason. A fixed table: an episode code with no entry cannot appear as a stall. */
const HOLD_RELEASE_STARVATION_SENTENCES: Record<HoldReleaseStarvationEpisodeCode, string> = {
  "release-sweep-budget-starved": HOLD_RELEASE_STARVED_STALL_REASON,
};

/**
 * Read the persisted hold-release-starvation episode off a row. Validation is structural, not
 * permissive, exactly as RUFU-273's reader does: a stored payload whose `code` is outside the fixed
 * union is no episode at all, so a malformed or hand-edited value degrades to silence instead of
 * surfacing a code the dashboard has no copy for.
 */
export function readHoldReleaseStarvationEpisode(
  sourceMetadata: Record<string, unknown> | undefined,
): TaskHoldReleaseStarvationEpisode | undefined {
  const raw = sourceMetadata?.[HOLD_RELEASE_STARVATION_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const candidate = raw as Partial<TaskHoldReleaseStarvationEpisode>;
  if (!isHoldReleaseStarvationEpisodeCode(candidate.code)) return undefined;
  if (typeof candidate.lastAt !== "string" || typeof candidate.firstAt !== "string") return undefined;
  if (typeof candidate.stallCount !== "number" || !Number.isFinite(candidate.stallCount)) return undefined;
  return candidate as TaskHoldReleaseStarvationEpisode;
}

/** True when `code` is one of the codes the row may carry; keeps the union the single source of truth. */
function isHoldReleaseStarvationEpisodeCode(code: unknown): code is HoldReleaseStarvationEpisodeCode {
  return typeof code === "string" && Object.prototype.hasOwnProperty.call(HOLD_RELEASE_STARVATION_SENTENCES, code);
}

/** How long a starvation has run, measured from the base the episode itself proves (RUFU-273's rule). */
export function holdReleaseStarvationAgeMs(
  episode: TaskHoldReleaseStarvationEpisode,
  nowMs: number = Date.now(),
): number {
  const firstMs = Date.parse(episode.firstAt);
  if (!Number.isFinite(firstMs)) return 0;
  return Math.max(0, nowMs - firstMs);
}

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-08:05 (RUFU-807 Step 4):
ONE predicate decides whether a persisted starvation episode is strong enough to speak, and every
surface that speaks — the board's stall badge, the release refusal sentence, and any future one — calls it.
Two copies of the rule is how a card ends up wearing a badge while its refusal sentence still promises a
run, which is the exact dishonesty RUFU-1050 was landed to remove.

Either half alone nominates: an hour of continuous deferral, or the streak threshold (three consecutive
budget deferrals) which answers inside an hour on a fast-polling board. `stallCount` is read from the
episode rather than recomputed, so the count survives a restart — RUFU-805's silence began at one.
*/
export function holdReleaseStarvationIsNominating(
  episode: TaskHoldReleaseStarvationEpisode | undefined,
  nowMs: number = Date.now(),
): episode is TaskHoldReleaseStarvationEpisode {
  if (!episode) return false;
  if (episode.stallCount >= HOLD_RELEASE_STARVATION_NAME_AFTER_DEFERRALS) return true;
  return holdReleaseStarvationAgeMs(episode, nowMs) >= HOLD_RELEASE_STARVATION_ESCALATION_FLOOR_MS;
}

/** Observation payload the sweep contributes at a truncating pass. */
export interface HoldReleaseStarvationObservation {
  code: TaskHoldReleaseStarvationCode;
  unevaluatedCount?: number;
  oldestDeferredAgeMs?: number;
}

/**
 * Decide whether a deferral justifies a row write, and produce the episode to write (RUFU-807).
 *
 * Returns `undefined` when the write must be skipped — a sustained same-code episode inside the refresh
 * floor — which is what keeps a sweep that truncates every few seconds from stamping the field on every
 * armed card every time. A different code restarts the episode and resets `stallCount`, the RUFU-273
 * rule, so a future mechanism cannot inherit the old episode's count. The caller writes the result
 * through `sourceMetadataPatch` keyed by `HOLD_RELEASE_STARVATION_METADATA_KEY`.
 */
export function holdReleaseStarvationWrite(
  existing: TaskHoldReleaseStarvationEpisode | undefined,
  observation: HoldReleaseStarvationObservation,
  observedAt: number = Date.now(),
): TaskHoldReleaseStarvationEpisode | undefined {
  const now = new Date(observedAt).toISOString();
  const lastAtMs = existing ? Date.parse(existing.lastAt) : Number.NaN;
  const freshEnough = Number.isFinite(lastAtMs) && observedAt - lastAtMs < HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS;
  const sameCode = existing?.code === observation.code;

  if (existing && !sameCode) {
    return {
      code: observation.code,
      lastAt: now,
      firstAt: now,
      stallCount: 1,
      ...(observation.unevaluatedCount !== undefined ? { unevaluatedCount: observation.unevaluatedCount } : {}),
      ...(observation.oldestDeferredAgeMs !== undefined ? { oldestDeferredAgeMs: observation.oldestDeferredAgeMs } : {}),
    };
  }

  if (existing && sameCode && freshEnough) return undefined;

  return {
    code: observation.code,
    lastAt: now,
    firstAt: existing?.firstAt ?? now,
    stallCount: (existing?.stallCount ?? 0) + 1,
    ...(observation.unevaluatedCount !== undefined ? { unevaluatedCount: observation.unevaluatedCount } : {}),
    ...(observation.oldestDeferredAgeMs !== undefined ? { oldestDeferredAgeMs: observation.oldestDeferredAgeMs } : {}),
  };
}

/** The key-preserving clear patch (RUFU-273's rule): a whole-field wipe would orphan every other
 *  provenance key that shares `sourceMetadata`. */
export function clearHoldReleaseStarvationPatch(): Record<string, unknown> {
  return { [HOLD_RELEASE_STARVATION_METADATA_KEY]: null };
}

/*
FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
`status: "queued"` is a SCHEDULING RECEIPT, never a claim of ownership, and the two predicates below are
the only place that distinction is decided. The status word is written by six scheduler sites and three
executor dispatch gates; four of the scheduler sites (`scheduler.ts` mission-blocked, lease-recovery and
the two concurrency-exhausted paths) stamp it with NO `blockedBy` and NO `overlapBlockedBy`, and the only
code that clears a bare marker — `clearBlockedStatusOnly` — is reachable from the dependency and overlap
unblock paths, which fire on the BLOCKER'S movement. A marker written without a receipt therefore has no
clearing authority and no claimant at all, measured silent for 42 days on the intake's exemplar while its
plan-review row was already `passed`.

The old rule was `any non-empty status means another lane owns this card's explanation`, and it held for
every status whose writer really does hold the card (`planning`, `awaiting-approval`, `needs-replan`,
`failed`, the merge-pipeline statuses) while silently covering the one status a refusal writes about
itself — which is how RUFU-353 carried 159 refusals across 2 d 20 h with a blank card face (RUFU-1059)
and how the planning-lane half of the same class stayed invisible after RUFU-1059 fixed only the WIP arm.

One predicate, two honest arms, because the arms genuinely ask different questions and the difference is
now an ARGUMENT rather than two divergent literals:
- the PLANNING arm asks "has anything decided about this card recently?" — a receipt names who must clear
  a `queued` marker (RUFU-273's candidate comment says exactly this), and since RUFU-700 it ALSO classifies
  the stale terminal parks (`failed`, `needs-replan`, `error`) as unowned, because a park marker left by a
  lane that then stopped acting is the answer "nothing decided this recently" — the arm passes
  `staleParkMarkersUnowned: true` for that question and nothing else changes;
- the EXECUTION arm passes `queuedAuthoredByEpisodeWriter`, because the episode it reads is written by the
  same refusing gate that authors the marker, so for that arm a receipt never transfers ownership — the
  landed RUFU-1059 exemption, preserved byte-for-byte in behavior and now expressed through this call.
The EXECUTION arm and the marker-clearing pass (`reconcileUnownedQueuedMarkers`) pass NEITHER fact, so
their answers are byte-identical to RUFU-892's landing: every other non-empty status — `planning`,
`awaiting-approval`, the merge-pipeline statuses, AND the parks `needs-replan`/`failed` — is still an
ownership claim for them.

Deliberately NOT threaded into `TaskStallReasonContext`: `pendingOverlapWait` costs a store read, and the
four hydration call sites in `task-store/reads.ts` are contractually read-free per row. The row's own
`overlapBlockedBy` is the durable receipt a read path can afford, and it is written in the same statement
as the marker; the extra fact is for the store-reading caller that is the reconciliation pass.
*/

/** A caller-supplied fact the persisted row cannot show. */
export interface QueuedReceiptFacts {
  /**
   * A durable overlap-wait episode is still PENDING for this card — the answer of
   * `store.listTaskOverlapWaits(id, { pendingOnly: true })`. Row-absent, so only a store-reading
   * caller can supply it; omission is NOT a claim that no episode exists, which is why the
   * read paths leave it out instead of passing `false`.
   */
  pendingOverlapWait?: boolean;
}

/**
 * Whether a `queued` marker names who is expected to clear it.
 *
 * Three receipts, each produced by the lane that deferred the card: `blockedBy` (the dependency gate and
 * the dependency unblock path), `overlapBlockedBy` (the file-scope lease gate), and a pending durable
 * overlap-wait episode. A blank string is not a receipt — `queued — waiting for nothing` is exactly the
 * marker that has no owner, so the test is on trimmed content, not on key presence.
 */
export function hasQueuedWaitReceipt(
  task: Pick<Task, "blockedBy" | "overlapBlockedBy">,
  facts: QueuedReceiptFacts = {},
): boolean {
  return Boolean(task.blockedBy?.trim())
    || Boolean(task.overlapBlockedBy?.trim())
    || facts.pendingOverlapWait === true;
}

/*
FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
The park classification, ONE named set consumed by the shared predicate's arm fact rather than a local list
at any call site (RUFU-308, RUFU-288 and FN-8923 all reason about parks, and a per-call literal would let
them disagree). These three statuses are not ownership claims: they are PARK MARKERS left by a lane that
then stopped acting — `failed` is the terminal failure park and `error` the durable error park in
`LEGACY_STATUS_ADOPTION` (`packages/core/src/db/legacy-adoption.ts`), and `needs-replan` is the graph's
replan signal whose only automatic consumer is a claimant that may never come. An aged card parked on one
of them is exactly the population this arm exists to name, so the planning-admission arm asks the predicate
with `staleParkMarkersUnowned: true` and these become candidates.

The complement is the suppressing set, and each member names its owning lane from `LEGACY_STATUS_ADOPTION`:
- `queued` -> RUFU-892's receipt arm owns it (never a park here; the receipt matrix is unchanged);
- `blocked` -> the dependency family names it;
- `planning` / `specifying` -> triage;
- `merging` / `merging-pr` -> merger;
- `mission-validation` -> the mission-validation recovery/grace path;
- `stuck-killed` -> restart-recovery-coordinator;
- `awaiting-inspection` / `awaiting-user-review` / `awaiting-approval` -> already an operator-visible
  named state.

DEFAULT-SUPPRESS RULE: an unknown or future status stays silent until deliberately classified here, so a
new status can never produce a false badge. Empty or absent status is NOT a park (it is a candidate for the
other gates, decided elsewhere) and classifies `false`.
*/

/** Terminal park markers: a lane parked the card here and then stopped acting. Closed set, typed. */
export const PLANNING_LANE_STALE_PARK_STATUSES = ["failed", "needs-replan", "error"] as const;

/** One of the closed park set. */
export type PlanningLaneStaleParkStatus = (typeof PLANNING_LANE_STALE_PARK_STATUSES)[number];

/**
 * Whether `status` is a stale terminal park rather than a live transient or a lane-owned state.
 *
 * Empty/absent status is never a park: it means the row carries no claim, and the other gates decide.
 */
export function isPlanningLaneStaleParkStatus(
  status: string | null | undefined,
): status is PlanningLaneStaleParkStatus {
  if (typeof status !== "string" || status.length === 0) return false;
  return (PLANNING_LANE_STALE_PARK_STATUSES as readonly string[]).includes(status);
}

/*
FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
The stored-failure presence predicate, shared so the derivation gate and the sweep's evidence field cannot
drift. CONTRACT: a stored failure sentence is a NAMED REFUSAL written by some lane (RUFU-768's
`PLANNING_RESEED_CYCLE_EXHAUSTED:`, RUFU-485's `DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED:`), so no absolute
"nothing refuses it" claim may be asserted while one is present. The predicate reads PRESENCE ONLY, never
content: no decision, episode, metadata key, or History line may match, store, or interpolate the prose.
Whitespace-only is absence.
*/

/** Whether the row carries a stored failure sentence (trimmed non-empty `error`). Presence, never content. */
export function carriesStoredFailure(task: Pick<Task, "error">): boolean {
  return typeof task.error === "string" && task.error.trim() !== "";
}

/**
 * Whether a non-empty `task.status` is its writer's claim that it owns this card's explanation.
 *
 * True means every stall arm must defer, exactly as the bare non-empty-status bail always did. The one
 * behavior the shared predicate changes is `"queued"`: it stops being an ownership claim unless a receipt
 * names a clearer, and it is never an ownership claim for the arm whose own episode wrote it.
 *
 * RUFU-700 adds ONE arm fact, `staleParkMarkersUnowned`, and it changes nothing for callers that omit it:
 * the PLANNING-admission arm passes it because it asks "has anything decided about this card recently?",
 * and a stale park is the answer NO (a park marker left by a lane that stopped acting, RUFU-700's class);
 * the EXECUTION arm and the marker-clearing pass ask "does this marker name its clearer?" and pass nothing,
 * so their answers stay byte-identical. The park test runs BEFORE the `queued` receipt logic and never
 * touches it: `queued` is never a park here, in any arm.
 */
export function isStallStatusOwnedByWriter(
  task: Pick<Task, "status" | "blockedBy" | "overlapBlockedBy">,
  facts: QueuedReceiptFacts & {
    /**
     * True when the mechanism asking is the one that authors `"queued"` for the refusal it is about to
     * report (the WIP-admission episode's own gate family, RUFU-1059). A receipt cannot transfer
     * ownership of a marker the answerer itself wrote.
     */
    queuedAuthoredByEpisodeWriter?: boolean;
    /**
     * True when the asking arm classifies stale terminal parks (`failed`, `needs-replan`, `error`) as
     * UNOWNED (RUFU-700's planning-admission arm). Omitted (or false) everywhere else, where a park stays
     * an ownership claim byte-identically: the execution arm's invariant and the marker-clearing pass's
     * admission answer both depend on that.
     */
    staleParkMarkersUnowned?: boolean;
  } = {},
): boolean {
  if (typeof task.status !== "string" || task.status.length === 0) return false;
  if (task.status !== "queued") {
    if (facts.staleParkMarkersUnowned === true && isPlanningLaneStaleParkStatus(task.status)) return false;
    return true;
  }
  if (facts.queuedAuthoredByEpisodeWriter === true) return false;
  return hasQueuedWaitReceipt(task, facts);
}

/*
FNXC:WithheldAdmissionLiveness 2026-12-03-10:32 (RUFU-1203 Step 1):
ONE predicate decides whether a persisted admission episode still speaks, and it is the single authority
for BOTH halves of RUFU-1203: the alert-veto (a live episode forbids every wedge-resolution leg, because a
card resting in a hold lane has NOT progressed) and the aggregate stagnation premise (a live episode is
what distinguishes a frozen board from an idle one). A second copy of the freshness rule is how the two
halves would disagree about the same card, which is the RUFU-1050 dishonesty this repo already removed
once for the starvation chip.

Three episodes, one enumeration: `wipAdmissionStall` (RUFU-393), `holdReleaseStarvation` (RUFU-807) and
`planAdmissionStall` (RUFU-273/RUFU-350) are all admitted here, because the ONE-predicate rule is about
liveness and not about which gate matters. Who each consumer counts is its own closed set: the stagnation
premise accepts only `{wip-admission, hold-release-starved}` and deliberately excludes `plan-admission`,
since RUFU-1110/RUFU-826 own planning-drain visibility. That exclusion is asserted in Step 4, not baked
in here, so this predicate never needs a second opinion to be added elsewhere.

The floor is a SAFETY VALVE, not a wait. Each writer re-stamps `lastAt` at most once per its own 15-minute
refresh floor, so a lapse of several floors means no writer has touched the episode at all and the lane
that wrote it is gone; the wedge then resolves again rather than holding an alert forever. It is applied
to `lastAt` (the writer-liveness clock) and never to `firstAt`, per RUFU-393's `lastAt`-not-`firstAt`
rule: `firstAt` answers how long the wait has run, `lastAt` answers whether anyone is still reporting it.

Liveness is not nomination. `holdReleaseStarvationIsNominating` and the escalation floors decide who may
SPEAK on a card face; this answers only whether the episode is alive, so a fresh single refusal is live
here and silent on the chip, which is exactly what the aggregate premise wants (a board-wide alert must
not need each card to have crossed its own hour floor first).
*/

/**
 * How long an admission episode stays alive after its last writer touch. Deliberately larger than all
 * three 15-minute refresh floors (`WIP_ADMISSION_STALL_REFRESH_FLOOR_MS`,
 * `HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS`, `PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS`) so a live writer
 * that merely skipped one refresh cannot flicker the alert, and small enough that a dead writer lane
 * cannot hold a wedge open indefinitely.
 */
export const WITHHELD_ADMISSION_LIVENESS_FLOOR_MS = 4 * 60 * 60 * 1_000;

/** Which withheld-admission mechanism wrote the episode. Closed set: the three persisted episodes. */
export type WithheldAdmissionEpisodeKind = "wip-admission" | "hold-release-starved" | "plan-admission";

/**
 * A live withheld-admission episode, projected to the fields every consumer needs. `code` stays the
 * episode's own code union value (a gate name, never a sentence), so a surface can render the canonical
 * copy without re-deriving anything.
 */
export interface LiveWithheldAdmissionEpisode {
  kind: WithheldAdmissionEpisodeKind;
  /** The persisted episode's own code, verbatim. Display copy is looked up by the consumer. */
  code: string;
  firstAt: string;
  lastAt: string;
  /** Elapsed since `firstAt`, measured from the base the episode itself proves (RUFU-273/350's rule). */
  waitedMs: number;
  /** How many observations the writer counted; counts, never a rate. */
  stallCount: number;
  /** Only `wip-admission` carries a crossing; the others name a gate, not a column boundary. */
  fromColumn?: string;
  toColumn?: string;
}

/**
 * An ISO-8601 instant with an explicit zone (`Z` or a numeric offset), which is the shape every episode
 * writer produces via `new Date(...).toISOString()`. Used ONLY to decide whether `firstAt` can be trusted
 * as the base of an elapsed claim; liveness is decided on `lastAt` through `Date.parse`, which is
 * deliberately more forgiving there because refusing a live card over a formatting quirk is the worse error.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Whether this row carries a withheld-admission episode whose writer is still reporting it.
 *
 * Returns the OLDEST-`firstAt` live episode when several coexist, because the longest wait is the one an
 * operator must see, and both RUFU-273 and RUFU-393 preserve `firstAt` across refreshes precisely so the
 * elapsed claim stays true. Malformed payloads degrade to `undefined`: each reader validates its own
 * shape structurally (an unknown code or a non-ISO stamp is no episode at all), and this predicate adds
 * no permissiveness on top of them.
 *
 * @param sourceMetadata the row's provenance bag (`task.sourceMetadata`)
 * @param nowMs injectable clock; every caller passes its own so a test never waits
 */
export function liveWithheldAdmissionEpisode(
  sourceMetadata: Record<string, unknown> | undefined,
  nowMs: number = Date.now(),
): LiveWithheldAdmissionEpisode | undefined {
  if (!sourceMetadata || typeof sourceMetadata !== "object") return undefined;

  const candidates: LiveWithheldAdmissionEpisode[] = [];
  const isLive = (lastAt: string): boolean => {
    const lastMs = Date.parse(lastAt);
    // An unparseable `lastAt` cannot prove liveness, and a future stamp is treated as live (clock skew).
    if (!Number.isFinite(lastMs)) return false;
    return nowMs - lastMs <= WITHHELD_ADMISSION_LIVENESS_FLOOR_MS;
  };
  const waited = (firstAt: string): number => {
    // RUFU-350's rule: the elapsed claim is measured from a base the episode itself PROVES. `Date.parse`
    // is far more forgiving than an ISO instant ("12/12" answers with a 1994 timestamp), and the episode
    // readers only bound `typeof firstAt === "string"`, so a hand-edited stamp would otherwise inflate the
    // wait and, through the oldest-firstAt choice, silently outrank a real one. A stamp that is not a
    // parseable ISO instant proves no base, so the elapsed claim degrades to 0 rather than to a fiction.
    if (!ISO_INSTANT.test(firstAt)) return 0;
    const firstMs = Date.parse(firstAt);
    return Number.isFinite(firstMs) ? Math.max(0, nowMs - firstMs) : 0;
  };

  const wip = readWipAdmissionStallEpisode(sourceMetadata);
  if (wip && isLive(wip.lastAt)) {
    candidates.push({
      kind: "wip-admission",
      code: wip.code,
      firstAt: wip.firstAt,
      lastAt: wip.lastAt,
      waitedMs: waited(wip.firstAt),
      stallCount: wip.stallCount,
      fromColumn: wip.fromColumn,
      toColumn: wip.toColumn,
    });
  }

  const starved = readHoldReleaseStarvationEpisode(sourceMetadata);
  if (starved && isLive(starved.lastAt)) {
    candidates.push({
      kind: "hold-release-starved",
      code: starved.code,
      firstAt: starved.firstAt,
      lastAt: starved.lastAt,
      waitedMs: waited(starved.firstAt),
      stallCount: starved.stallCount,
    });
  }

  const planned = readPlanAdmissionStallEpisode(sourceMetadata);
  if (planned && isLive(planned.lastAt)) {
    candidates.push({
      kind: "plan-admission",
      code: planned.code,
      firstAt: planned.firstAt,
      lastAt: planned.lastAt,
      waitedMs: waited(planned.firstAt),
      stallCount: planned.stallCount,
    });
  }

  if (candidates.length === 0) return undefined;
  // Oldest wait wins; a tie keeps the earlier-read kind so the answer is deterministic.
  return candidates.reduce((oldest, candidate) => (
    candidate.waitedMs > oldest.waitedMs ? candidate : oldest
  ));
}

/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
The execution-lane branch, deliberately THIN: unlike `derivePlanningAdmissionStall` it invents no
inference of its own and reads exactly one persisted episode. The reason is the failure this task fixes.
Every earlier reading of the storm had to guess between "the pool is full" and "nothing ever evaluates
the card", and the guesses were made from a 30-sweep average because a task read cannot ask the executor
why the run ended `suspended` — the durable episode is the ONE surface that can carry that answer, and it
is written by the lane that observed the refusal. An inference here would be a second authority competing
with the observer, which is what RUFU-372 removed from the audit row.

Guards, and why each is the same shape as the planning branch:
- `paused`/`userPaused` defer to the pause family, which already owns that card's badge — two causes on
  one card is how a chip stops being actionable.
- a non-empty `status` defers to whatever wrote it, EXCEPT `"queued"`, which RUFU-1059 removed from that
  rule because it is the status the refusing gate authors about its own refusal (see the block below and
  `isStallStatusOwnedByWriter`, whose `queuedAuthoredByEpisodeWriter` argument carries that exemption).
  RUFU-273's original bullet here said `"queued"` deferred like every other status; that was the sentence
  this file's own code contradicted, so it now states the rule as shipped.
- the ESCALATION floor, not the refresh floor, gates the badge. The first park is normal scheduling; a
  refusal still holding an hour later is not. RUFU-292's rule — a card in its lane's ordinary resting
  state is not a stall — is what keeps `todo` from becoming a permanent badge for every queued card.

The one positional guard is `task.column === episode.fromColumn`, because the move-seam clear below cannot be
awaited. That clear is fire-and-forget inside the move's own task lock — the lock is NON-REENTRANT
(`task-store/lifecycle-ops.ts`), which is why RUFU-297's post-commit notice pair has the same shape — so a dropped
clear (a one-shot CLI exiting right after the commit, a throwing sink) stays possible, and the badge it would
leave behind would name a slot the card no longer needs. Reading the episode only while the card still sits on
the column it was refused at makes the clear a tidy-up rather than a correctness dependency, and costs a parked
card nothing: a card the sweep refuses is in the hold lane by definition, so it is on `fromColumn`.
*/
function deriveWipAdmissionStall(
  task: StallableTask,
  context: TaskStallReasonContext,
  observedAt: string,
): TaskStallReason | undefined {
  const episode = readWipAdmissionStallEpisode(task.sourceMetadata);
  if (!episode) return undefined;
  // A claim about a crossing is only true while the card still waits at that crossing.
  if (task.column !== episode.fromColumn) return undefined;
  if (task.paused === true || task.userPaused === true) return undefined;
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  `"queued"` is the one status the REFUSING GATE writes about itself, so it can no longer be read as "some
  other lane owns this card's explanation". Measured on RUFU-353: `reserveSlot`'s file-scope branch called
  `transitionQueuedEpisode`, whose row write sets `status: "queued"` (`audit-ops.ts:344`), and that guard
  then refused to derive any stall for the card — which is how 159 refusals across 2 d 20 h produced a
  completely silent card face. The release sweep never owns that status either; only a successful dispatch
  clears it, so nothing was announcing these cards.

  The exemption is by STATUS IDENTITY, not by age, and stays narrow: every other non-empty status
  (`"planning"`, `"executing"`, `"merging"`, ...) really is a card with live work in flight, and chipping
  those would mark routine dispatch abnormal. RUFU-273's concern for a fresh queued card is answered one
  line below by the escalation floor, which keeps any wait under an hour off the badge whatever its status,
  so this cannot chip a card that is mid-dispatch.
  */
  if (isStallStatusOwnedByWriter(task, { queuedAuthoredByEpisodeWriter: true })) return undefined;

  const waitedMs = wipAdmissionStallAgeMs(episode, context.now ?? Date.now());
  if (waitedMs < WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS) return undefined;

  return {
    code: "wip-admission-throttled",
    /*
    FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
    The readiness arm's own sentence when the episode carries one, otherwise the gate-level table verbatim.
    The lookup is a WIDENING of the read, never a new code: an episode with no arm - a capacity park, a graph
    park, or a row written before this field existed - resolves the identical string it resolves today, so
    every capacity-class consumer is byte-unaffected. The card that made this necessary carried
    `code: "awaiting-planning"` and a measured reason of `plan-review-pending`, and the only sentence it could
    report claimed the card was simply not planned yet.
    */
    /*
    FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
    The sentence is chosen by the CLASS, and only inside that class by the ARM. Keying on the arm alone would have
    left every readiness refusal that carries no arm — including every row written before the arm existed, RUFU-954's
    among them — on the gate-level sentence claiming the card is simply not planned yet, which is the sentence this
    change exists to retire. Keying on the arm's absence instead of the class would have taken the occupancy
    numbers off capacity refusals, which quote a pool the card is not standing in. The class itself comes from
    `wipAdmissionEpisodeIsReadiness`, whose note states why the gate label is sufficient evidence for it.
    */
    reason: wipAdmissionEpisodeIsReadiness(episode) === "readiness"
      ? (episode.readinessReason
        ? WIP_ADMISSION_READINESS_STALL_SENTENCES[episode.readinessReason]
        : WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON)
      : WIP_ADMISSION_STALL_SENTENCES[episode.code],
    observedAt,
    waitedMs,
    /*
    FNXC:CapacityGateFacts 2026-11-02-22:20 (RUFU-372):
    The episode's forensics ride the derived stall reason so every surface that renders a stall can name
    the pool, its fill, and its holders from the SAME accepted write that produced the audit row — one
    measurement, three surfaces, no second read that could disagree.

    Absence is a fact and is preserved as absence: `capacityPoolId: null` means no pool was consulted (a
    scheduler-owned seam park), `capacityHeldBy: undefined` means the holder set was never recorded, and
    an EMPTY `capacityHeldBy` means the pool is genuinely empty at zero occupancy. Collapsing any of those
    three would recreate the defect this event exists to remove, which is why the copy on the other side
    of this field is required to say "not recorded" rather than "nobody".
    */
    ...(episode.poolId !== undefined ? { capacityPoolId: episode.poolId } : { capacityPoolId: null }),
    ...(episode.occupants !== undefined ? { capacityOccupants: episode.occupants } : {}),
    ...(episode.limit !== undefined ? { capacityLimit: episode.limit } : {}),
    ...(episode.heldBy !== undefined ? { capacityHeldBy: episode.heldBy } : {}),
    ...(episode.oldestHolderAgeMs !== undefined ? { capacityOldestHolderAgeMs: episode.oldestHolderAgeMs } : {}),
    // Which door shut, on the reservation seam's vocabulary. Absent stays absent, never "unknown".
    ...(episode.gate !== undefined ? { refusalGate: episode.gate } : {}),
    /*
    FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
    Which readiness probe refused, forwarded verbatim from the episode the refusing lane wrote. The derivation
    adds no inference of its own here - it is the same thin-forwarding rule the module note above states for
    the capacity facts, because an inference at the read seam would be a second authority over a fact only the
    refusal knew. Absent stays absent and is never filled with `"unplanned"`, which is a real arm the probe
    reports rather than a stand-in for "nobody measured".
    */
    ...(episode.readinessReason !== undefined ? { readinessReason: episode.readinessReason } : {}),
    /*
    FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
    The class is DERIVED here, from the gate label the refusing lane wrote, through the one helper that owns that
    verdict (`wipAdmissionEpisodeIsReadiness`, which documents the two writer rules that make the label sufficient
    evidence). Deriving rather than storing is what makes the fix reach the cards already parked: RUFU-954's row
    carries `code: "awaiting-planning"` and no class field, and it becomes readable on the next render instead of
    waiting for a writer that may not come for another refresh floor. A surface that invented `capacity` from an
    absent class would strip the occupancy numbers off rows that genuinely bind on a pool, which is why the
    derivation lives here and nowhere else.
    */
    readinessClass: wipAdmissionEpisodeIsReadiness(episode),
  };
}

/*
FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
The planning-lane branch of the derivation, factored out so its own guards are testable in isolation
and so the parent function keeps reading as a lane dispatch.

Evidence precedence is deliberate and mirrors "the most specific proven answer wins":
1. RUFU-246's premise episode — a *named contract violation* outranks a generic admission stall, and it
   is derived rather than copied into this episode so the two writers can never disagree.
2. RUFU-807's hold-release starvation episode — the card is already planned and armed for release, so it
   has moved past every gate the planning family names, and its wait now has a deadline instead of a queue.
3. The persisted admission episode — maps 1:1 onto its code. Triage wrote it for the capacity gate; the
   reconciliation sweep wrote it for the lanes triage cannot observe.
4. A future `nextRecoveryAt` — the engine already scheduled its own retry, so the wait has a cause even
   though no episode was written.

The population guards are the definition of the silent set, not decoration: a paused or user-paused card
is owned by the pause family (which writes its own badge), a status is owned per the shared predicate's
classification (RUFU-700's arm fact: live transients and lane-owned statuses defer, stale terminal parks
do not), and a card outside its workflow's planning lane has nothing to say.

FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892):
The `status` guard used to read "any non-empty status defers", and the sentence above named `"queued"` as
the paradigm case — a live scheduler transient, so naming it would put a chip on every card being
dispatched. That reasoning holds for `planning`, `executing` and `merging`, and it was wrong for `queued`:
four scheduler paths stamp the marker with no `blockedBy` and no `overlapBlockedBy`, and the only clear for
it (`clearBlockedStatusOnly`) fires on the BLOCKER'S movement, so a receiptless marker has no clearing
authority and no claimant — measured silent 42 days on a card whose plan-review row had already `passed`.

FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
The guard now defers per the shared predicate's arm classification, via
`isStallStatusOwnedByWriter(task, { staleParkMarkersUnowned: true })`: a receipted `queued` marker and
every live transient still defer, but a stale terminal park (`failed`, `needs-replan`, `error`) is NOT an
ownership claim for this arm — it is a marker left by a lane that then stopped acting, which is exactly
the population this family exists to name. The guard cannot chip a card mid-dispatch for three independent
reasons: a card actually running carries `in-progress`, not `queued` or a park; a freshly parked card is
still gated by the age floor the sweep's own episode carries; and this arm renders only when an admission
episode or a scheduled `nextRecoveryAt` already exists, so a freshly-queued or freshly-parked card with no
episode still renders nothing. The EXECUTION arm and the marker-clearing pass keep RUFU-892's answer
byte-identically — they pass no arm fact.
*/
function derivePlanningAdmissionStall(
  task: StallableTask,
  context: TaskStallReasonContext,
  observedAt: string,
): TaskStallReason | undefined {
  const planningColumns = context.planningColumns;
  if (!planningColumns?.size || !planningColumns.has(task.column)) return undefined;
  if (task.paused === true || task.userPaused === true) return undefined;
  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
  The planning arm asks the shared predicate WITH the park fact: stale terminal parks are unowned here
  (the arm asks "has anything decided about this card recently?"), while every live transient and
  lane-owned status still defers and the `queued` receipt matrix is untouched. The execution arm and the
  marker-clearing pass call the same predicate without the fact and keep RUFU-892's answer byte-identically.
  */
  if (isStallStatusOwnedByWriter(task, { staleParkMarkersUnowned: true })) return undefined;

  const metadata = task.sourceMetadata;
  /*
  The premise episode is read as "the key is present and object-shaped", NOT through a validator: the
  writer (plan-review node) owns its schema, and this branch only needs to know a refusal is held.
  A malformed-but-present value still means the card is premise-held, and claiming otherwise would
  send the operator to a capacity gate that is not holding them.
  */
  const premise = metadata?.[PLAN_PREMISE_REJECTION_METADATA_KEY];
  if (premise && typeof premise === "object" && !Array.isArray(premise)) {
    return { code: "plan-premise-held", reason: PLAN_PREMISE_HELD_STALL_REASON, observedAt };
  }

  /*
   FNXC:HoldReleaseArmedPriority 2026-11-21-05:22 (RUFU-807 Step 3):
   The release-sweep starvation episode outranks the planning-admission episode and loses only to the
   premise refusal, because it is the NEWER and more specific fact: a card carrying this episode has
   already been PLANNED (its approval released the continuation the sweep read), so a leftover
   `planAdmissionStall` from an earlier planning throttle describes a gate the card is no longer behind.
   The premise episode still wins because a named contract violation names a fix, while this names a
   mechanism.

   The escalation floor, not the refresh floor, gates the badge — RUFU-393's rule adopted verbatim. One
   truncated pass is ordinary scheduling; an armed card still unevaluated an hour later is a mechanism
   failure with no other announcer. The lane guard above (`planningColumns.has(task.column)`) is the
   positional guard: a starved card that has since crossed into WIP stops claiming starvation without
   depending on the move-seam clear landing, because that clear is fire-and-forget inside a non-reentrant
   lock.
   */
  const starved = readHoldReleaseStarvationEpisode(metadata);
  if (holdReleaseStarvationIsNominating(starved, context.now ?? Date.now())) {
    const starvedFirstMs = Date.parse(starved.firstAt);
    return {
      code: "release-sweep-budget-starved",
      reason: HOLD_RELEASE_STARVATION_SENTENCES[starved.code],
      observedAt,
      // The real elapsed wait, not the threshold that tripped the badge.
      waitedMs: Number.isFinite(starvedFirstMs) ? Math.max(0, (context.now ?? Date.now()) - starvedFirstMs) : 0,
    };
  }

  const episode = readPlanAdmissionStallEpisode(metadata);
  if (episode) {
    /*
    FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700):
    The residual's claim is ABSOLUTE ("no gate that refuses it can be named"), so it may be asserted only
    while the row cannot name a refusal itself: a stored failure sentence IS a named refusal (RUFU-768's
    `PLANNING_RESEED_CYCLE_EXHAUSTED:`, RUFU-485's `DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED:`), and the
    detail modal renders it as a failure alert in the same surface that would render this chip. A lying
    reason is worse than a missing one. The gate suppresses the residual's OWN return only — control falls
    through to the `nextRecoveryAt` rung below, because a live recovery backoff is a specific, provable
    gate that sits after this branch and suppressing the residual must never destroy a truer reason.
    Every other episode code is a positive gate a stored failure does not contradict and stays returned.
    Deliberate non-goal: a legacy `plan-no-admission` episode on a row that later gained a stored failure
    is SILENCED here, not retracted — retracting a claim is owned by the sweep's candidate rules, and
    widening that authority inside a read path is scope creep.
    */
    if (episode.code === "plan-no-admission" && carriesStoredFailure(task)) {
      // Fall through to the nextRecoveryAt rung; nothing else names the card and the answer is silence.
    } else {
      return { code: episode.code, reason: PLAN_ADMISSION_STALL_SENTENCES[episode.code], observedAt };
    }
  }

  if (typeof task.nextRecoveryAt === "string" && task.nextRecoveryAt.length > 0) {
    const until = new Date(task.nextRecoveryAt).getTime();
    if (Number.isFinite(until) && until > (context.now ?? Date.now())) {
      return { code: "plan-recovery-backoff", reason: PLAN_RECOVERY_BACKOFF_STALL_REASON, observedAt };
    }
  }
  return undefined;
}

/** Legacy literals used only when the corresponding lane resolution is absent. */
const LEGACY_COMPLETE_COLUMN = "done";
const LEGACY_ARCHIVED_COLUMN = "archived";
const LEGACY_REVIEW_COLUMN = "in-review";

/**
 * The two admission-stall lanes, in the one order both call sites must agree on (RUFU-393).
 *
 * The execution-lane episode is consulted FIRST, for the reason the planning family already states twice
 * in this function: precedence decides which remedy an operator is handed. A planned card refused out of
 * `todo` into `in-progress` can absolutely still carry `status: "needs-replan"` from an earlier rejection,
 * and a card whose branch has unmerged work can be refused by a column at its limit — the planning arm
 * would claim either and send the operator to a planner or to git while the real refusal was a WIP
 * budget. Each arm refuses to guess, so whichever fires reports something it can prove; this helper only
 * fixes which proof is shown first, and keeps the two sites from drifting apart.
 */
function deriveAdmissionStall(
  task: StallableTask,
  context: TaskStallReasonContext,
  observedAt: string,
): TaskStallReason | undefined {
  return deriveWipAdmissionStall(task, context, observedAt) ?? derivePlanningAdmissionStall(task, context, observedAt);
}

/*
FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
ONE derivation for the open merge window, called from the three sites that must agree: the review
branch of `deriveTaskStallReason` (the queued-card gate AND the phase answer), and every hydration
that narrows RUFU-174's suppression. The rules, in the order they bind:

1. NO EPISODE, NO ANSWER. A merge-active status with no episode reads as nothing: the phase family is
   proven by the engine's own episode, never inferred from a status word.
2. THE COOLDOWN EXPIRES AT ITS OWN CLOCK. `merge-cooldown-hold` answers only while `untilAt` is in
   the future; an expired cooldown names no phase rather than a stale hold (the retry-cap reset write
   retires the episode, and an episode that outran its own reset must not outlive the wait it names).
3. A DEAD WRITER IS REAPED. The writer-driven codes (running, queued, rebuilding) answer only while
   their last observation is inside `MERGE_WINDOW_AGE_ESCALATION_MS`; a pass whose lane died leaves
   `lastAt` frozen and its residue stops claiming a window it no longer owns. The cooldown and the
   abandoned codes are exempt: one is bounded by `untilAt`, the other is a terminal record.
4. THE AGE IS THE EPISODE'S OWN. `waitedMs` is measured from `firstAt`, never from `updatedAt`
   (RUFU-350), and only for the codes where an elapsed wait is the fact being named.

Precedence is the caller's, not this function's: every existing review-lane answer in
`deriveTaskStallReason` is evaluated BEFORE the phase is consulted, so a live refusal keeps refusing
and the phase answers only at the branch's final return.
*/
export function deriveMergeWindowPhase(
  task: StallableTask,
  context: TaskStallReasonContext,
  observedAt: string,
): TaskStallReason | undefined {
  const episode = readMergeWindowPhase(task.sourceMetadata);
  if (!episode) return undefined;
  const now = context.now ?? Date.now();

  if (episode.code === "merge-cooldown-hold") {
    // The cooldown names a bounded wait: an expired hold is not a hold.
    if (!episode.untilAt) return undefined;
    const untilMs = Date.parse(episode.untilAt);
    if (!Number.isFinite(untilMs) || untilMs <= now) return undefined;
    const waitedMs = mergeWindowPhaseAgeMs(episode, now);
    return {
      code: episode.code,
      reason: MERGE_WINDOW_PHASE_SENTENCES[episode.code],
      observedAt,
      ...(waitedMs !== undefined ? { waitedMs } : {}),
    };
  }

  if (mergeWindowPhaseIsReapable(episode.code)) {
    // A dead writer's residue: reap once `lastAt` ages past the escalation floor. `lastAt` is the
    // most recent observation, so a live long pass that re-stamps keeps answering while a frozen one
    // stops claiming a window it no longer runs.
    const lastMs = Date.parse(episode.lastAt);
    if (Number.isFinite(lastMs) && now - lastMs > MERGE_WINDOW_AGE_ESCALATION_MS) return undefined;
    const waitedMs = mergeWindowPhaseAgeMs(episode, now);
    return {
      code: episode.code,
      reason: MERGE_WINDOW_PHASE_SENTENCES[episode.code],
      observedAt,
      ...(waitedMs !== undefined ? { waitedMs } : {}),
    };
  }

  // `merge-pass-abandoned` is a terminal record: it answers until the next pass overwrites it or the
  // landed patch clears it. No reap, no expiry — its existence IS the fact being named.
  return {
    code: episode.code,
    reason: MERGE_WINDOW_PHASE_SENTENCES[episode.code],
    observedAt,
  };
}


/*
FNXC:AssignedAgentLaneDown 2026-11-28-07:10 (RUFU-1224):
The rung, and why it precedes BOTH admission arms rather than sitting beside them.

The two admission arms claim a wait on a RESOURCE — `wip-admission-throttled` says a slot is full and
`plan-admission-throttled` says the planner is busy. A card whose assigned durable owner is stopped makes
both claims false: no slot was sought because no lane exists to take one, and the measured card was
rendering "No execution slot / WIP full" with Retry offered, while its column had room and its owner had
been paused for days. Precedence here decides which remedy an operator is offered, and the wrong one of
these two is not merely unhelpful — a Retry on an approved card with an exhausted owner does nothing at
all, which is how a board accumulates cards that look retried.

It is a RUNG and not a persisted field for the reason the whole derivation is derived: a card whose owner
comes back up stops reporting this on the next read, with no clear-on-recovery writer to forget. That is the
opposite of the parked-episode family this rung sits in front of — those episodes record a refusal the
engine itself authored, so they may bound a cadence; this one may not, and the sweep's notice says so.

Ordering is also lazy-cost honest: the owner is resolved only for a card that reaches here AND carries an
`assignedAgentId`, so an unowned board read pays no agent lookup at all.
*/
async function deriveWaitingReason(
  task: StallableTask,
  context: TaskStallReasonContext,
  observedAt: string,
): Promise<TaskStallReason | undefined> {
  /*
  The same three suppression gates the admission arms apply to themselves, stated here rather than inherited:
  a paused or operator-held card already has its badge in the pause family (two causes on one chip is a lie),
  and a card carrying a live status is mid-flight, not waiting. Without these the rung would stamp a lane-down
  chip over an operator's own hold, which is the RUFU-247/RUFU-758 "the operator's hold wins" rule.
  */
  if (task.paused === true || task.userPaused === true) return undefined;
  if (typeof task.status === "string" && task.status.length > 0) return undefined;
  return deriveAssignedAgentLaneDownStall(task, observedAt, context.now);
}

/**
 * Derive the canonical stall/hold reason for one task, or `undefined` when the card is moving,
 * terminal, suppressed, or the reason cannot be proven. Never throws: every probe failure degrades
 * to `undefined` (fail-open — a missing diagnostic is acceptable, a broken read is not).
 *
 * Determination order (pinned by unit tests): terminal > suppressed (narrowed for the merge-window
 * phase) > review lane > dependencies > planning admission.
 */
export async function deriveTaskStallReason(
  task: StallableTask,
  context: TaskStallReasonContext = {},
): Promise<TaskStallReason | undefined> {
  const lifecycle = context.lifecycleColumns;
  const completeLane = lifecycle?.complete;
  /*
  FNXC:TaskArchivingRemoved 2026-09-06 (merge origin/main dd808ed2c6, FN-295):
  The `archived` lifecycle trait no longer exists, so no live workflow can route a card to an archived
  lane. The historical literal stays terminal: soft-delete/legacy sentinel rows still carry the literal
  `"archived"` column and must never report a stall reason.
  */
  const inTerminalLane =
    (completeLane ? task.column === completeLane : task.column === LEGACY_COMPLETE_COLUMN)
    || task.column === LEGACY_ARCHIVED_COLUMN;
  if (inTerminalLane) return undefined;

  // One clock reading for the whole derivation: `observedAt` and the defer-horizon comparison below must come from the same measurement.
  const clockNowMs = context.now ?? Date.now();
  const observedAt = new Date(clockNowMs).toISOString();

  const reviewColumns = context.reviewColumns?.size ? context.reviewColumns : undefined;
  const inReviewLane = reviewColumns
    ? reviewColumns.has(task.column)
    : task.column === LEGACY_REVIEW_COLUMN;
  /*
  FNXC:MergeWindowPhase 2026-12-09-17:52 (RUFU-1392):
  The suppression gate is NARROWED, not removed. Every pre-existing answer stays suppressed (the arm
  below returns before any of them can fire), but one family is allowed to speak through suppression:
  the open merge window's phase. The suppression inputs are merge-queue membership and fresh
  `agent:log` activity — and a streaming merge agent writes exactly those log rows, so the OLD gate
  would have silenced the phase precisely when the card was inside a live merge pass (the RUFU-1380
  symptom). The arm still respects the two rules that must hold under suppression: a terminal-lane
  card answered nothing before and answers nothing now (checked above), and the phase is only
  reachable inside the review lane — a card outside it falls through to the dependency/planning
  branches, which never name a merge phase. A suppressed card with no episode answers `undefined`,
  byte-identical to the old gate.
  */
  if (context.suppressed) {
    if (!inReviewLane) return undefined;
    return deriveMergeWindowPhase(task, context, observedAt);
  }
  if (inReviewLane) {
    /*
    FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
    RUFU-174 suppressed EVERY stall answer for a merge-queued card. That suppression is preserved here
    for every existing answer — the gate below returns before any arm can fire — and lifted ONLY for the
    merge-window phase family: queue membership IS the merge window, so a queued card with a live phase
    is allowed to name it, while a queued card WITHOUT one stays exactly as suppressed as it was.
    The phase is computed once here because the gate and the final return must agree on one answer.
    */
    const mergePhase = deriveMergeWindowPhase(task, context, observedAt);
    if (context.mergeQueued === true && !mergePhase) return undefined;
    /*
    The identity gate is passed the SAME resolved lane set, so a renamed review lane is checked
    against its real id and the helper can never emit the "must be in 'in-review'" identity sentence
    for a card that is legitimately standing in its own board's review lane.
    */
    let blocker: string | undefined;
    try {
      blocker = getTaskMergeBlocker(task, {
        reviewColumns,
        requiredPreMergeStepIds: context.requiredPreMergeStepIds,
      });
    } catch {
      return undefined;
    }
    if (blocker) {
      /*
      FNXC:TaskStallReason 2026-09-22-23:05 (RUFU-276, AC3):
      A never-ran-gate refusal can reach this arm in two spellings. The canonical one is the exact
      sentence, which `isPreMergeStepsNotRunBlocker` names. The second is the failed-status wrapper —
      `task is marked 'failed': AUTO_MERGE_RETRY_REJECTED: Cannot merge <id>: <canonical sentence>` —
      because the blocking-status arm of `getTaskMergeBlocker` composes the persisted error ahead of
      the not-run arm. Exact equality cannot see through that composition, so the wedge projected the
      generic `merge-blocker` and the operator lost both the gate-pending name and the RUFU-180 alert
      for the one class the engine can actually repair. The wrap-aware classifier recognises the
      embedded sentence; the reason stays the canonical gate sentence so the board chip and the
      notifier never show the composed park prose.
      */
      const unrunGate = isPreMergeStepsNotRunBlocker(blocker) || isPreMergeStepsNotRunRefusal(blocker);
      /*
      FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280):
      A card mid-remediation was answering `merge-blocker` with the door's own refusal sentence, and the
      dashboard renders that code as "Merge blocked / Open the Review tab to see why it cannot merge" —
      pointing the operator at a Review tab that had already done its job by publishing the work.

      Ordered AFTER the unrun-gate test on purpose: the never-ran class has an automatic re-run lane and
      must never be swallowed by this arm, which is why the same hazard is checked before the park in
      `getInReviewStallReason`'s ladder rather than folded into a single shared branch. A card can hold
      both facts (a revised gate plus a later gate that has not run), and the gate with zero rows is the
      more urgent of the two because only a re-run can move it.

      FNXC:ReviewRevisionConsentPrecedence 2026-09-30-07:19 (RUFU-280 code-review remediation, P0):
      The deferral is conditional on auto-merge CONSENT, and the mirror this arm exists to agree with
      already says so: `getInReviewStallReason` suppresses the WHOLE ladder at
      `context.autoMerge === false`, so a withheld-consent card has no engine stall signal at all —
      nothing counts it, nothing can park it — while the pre-fix read side named it
      `awaiting-review-revision` and the dashboard rendered a green "working through review
      corrections" chip for a card whose every engine lane the operator closed by hand. With consent
      withheld the pre-existing classification is the truthful one: `merge-blocker` while the door
      refuses the card, `held-human-review` otherwise (the rung directly below).
      */
      /*
      FNXC:ReviewRevisionHoldParity 2026-11-05-18:05 (RUFU-447):
      A card held for a HUMAN decision is not a card the engine is working on. `getInReviewStallReason`
      exempts `awaiting-approval` / `awaiting-user-review` outright at the top of its ladder, and while the
      read side's pre-existing rungs answered those statuses the same way as long as the awaiting arm needed
      structural remediation provenance (the convergence ladder only parks a cap when none is pending), the
      broadened clause made this arm reachable for them: a review-convergence escalation hold
      (`status: "awaiting-approval"` + `awaitingApprovalReason: "code-review-non-convergence"`) carrying an
      ordinary pending step would have rendered a green "applying review corrections" chip on a card whose
      only outstanding move is operator arbitration. The gate is on THIS arm alone, not the ladder, so every
      other code keeps answering exactly as it did; the status set is the mirror's, verbatim, so the two
      authorities cannot disagree about what a human hold is.
      */
      const heldOnHumanDecision = task.status === "awaiting-approval" || task.status === "awaiting-user-review";
      if (!unrunGate && context.autoMergeAllowed !== false && !heldOnHumanDecision && isAwaitingReviewRevision(task, { nowMs: clockNowMs })) {
        return {
          code: "awaiting-review-revision",
          reason: AWAITING_REVIEW_REVISION_STALL_REASON,
          observedAt,
        };
      }
      /*
      FNXC:MergeLaneDecline 2026-11-25-15:05 (RUFU-604 Step 5):
      A refusal a merge lane recorded is attached to the code it produced, never instead of it. The read
      asks the record itself whether it still STANDS (`mergeLaneDeclineState().open`): a gate whose newest
      row is not the row the refusal was about has been re-reviewed, and the record survives on the card as
      history rather than being today's stall. That single rule gives both measured edges their answer with
      no lane having to remember to clear anything — a genuine re-review closes it, and RUFU-558's four
      review-item greens, which authored NO row, cannot.

      Attached on the two merge-refusal codes only. A card mid-remediation reports
      `awaiting-review-revision` — an arm that exists precisely to say "the correction is already being
      applied", and a card held on a human decision has no refusal to name — so attaching here would put a
      stale-content claim on a sentence that means something else.
      */
      const decline = mergeLaneDeclineState(task);
      /*
      FNXC:GateEvidenceWitness 2026-12-11-05:45 (RUFU-908):
      A WITNESSED gate does not get the bare "never ran" sentence: the reopen move destroyed the
      completion record, and an operator reading that sentence would hunt for a gate that ran and
      finished once. The witnessed sentence names the gate, the destruction and the two remedies, and
      keeps the canonical blocker sentence as its TAIL - `isPreMergeStepsNotRunRefusal` matches by
      `includes`, so every wrap-aware consumer of the stall reason keeps answering. Un-witnessed
      cards keep the two strings byte-identically; `code` never changes, so no new chip appears.
      */
      const wipedGateIds = unrunGate
        ? findGateEvidenceWipedRequiredStepIds(task, { requiredPreMergeStepIds: context.requiredPreMergeStepIds })
        : [];
      return {
        code: unrunGate ? "pre-merge-gate-pending" : "merge-blocker",
        reason: unrunGate
          ? (wipedGateIds.length > 0
            ? gateEvidenceWipedStallReason(wipedGateIds[0])
            : (isPreMergeStepsNotRunBlocker(blocker) ? blocker : PRE_MERGE_STEPS_NOT_RUN_BLOCKER))
          : blocker,
        observedAt,
        ...(decline?.open
          ? {
              mergeLaneDecline: {
                code: decline.decline.code,
                ...(decline.decline.gate ? { gate: decline.decline.gate } : {}),
                at: decline.decline.at,
                remedy: mergeLaneDeclineRemedy(decline.decline.code),
              },
            }
          : {}),
      };
    }
    if (context.autoMergeAllowed === false) {
      return { code: "held-human-review", reason: HELD_HUMAN_REVIEW_STALL_REASON, observedAt };
    }
    /*
    FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
    The phase answers at the branch's FINAL return: every existing answer above (the merge blocker,
    the never-ran gate, the review-revision wait, the human-hold rung) keeps precedence, so a live
    refusal keeps refusing and the phase is consulted only when the card is otherwise clean inside the
    review lane. A card mid-window with no refusal names its phase; a card with no episode answers
    nothing, exactly as before.
    */
    if (mergePhase) return mergePhase;
    return undefined;
  }

  const hasBlockedBy = Boolean(task.blockedBy?.trim());
  const hasDependencies = (task.dependencies?.length ?? 0) > 0;
  /*
  FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
  No dependency marker means the dependency question is already answered — that used to end the
  derivation, and it is exactly why a card sitting in the planning lane for five days reported nothing.
  The dependency probe is now skipped rather than returning, so the planning branch below still runs.
  */
  if (!hasBlockedBy && !hasDependencies) {
    try {
      /*
      FNXC:AssignedAgentLaneDown 2026-12-20-03:15 (RUFU-1224): the rung is ASYNC, so the ?? fallback only
      works when the call site AWAITS it first — a bare deriveWaitingReason(...) ?? ... sees a truthy
      Promise and silently drops every admission answer (measured: 53 planning/WIP admission tests red).
      */
      return (await deriveWaitingReason(task, context, observedAt)) ?? deriveAdmissionStall(task, context, observedAt);
    } catch {
      return undefined;
    }
  }
  /*
  Without a resolver every `blockedBy` would read as blocking (`getTaskCompletionBlocker`'s
  documented no-resolver contract). A stale marker on an already-terminal or deleted blocker would
  then lie on every card forever, so the diagnostic stays silent instead of unverified.
  */
  if (!context.resolveDependency) return undefined;

  try {
    const blocker = await getTaskCompletionBlocker(task, {
      resolveTask: context.resolveDependency,
      satisfactionColumnsByTaskId: context.satisfactionColumnsByTaskId,
    });
    /*
    FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
    A proven blocker is the stronger, already-authoritative answer and returns as before. A probe that
    PROVED there is no live blocker (every reference resolved terminal or deleted) no longer ends the
    derivation: the card is genuinely unblocked, so the planning lane may now name whatever else is
    holding it. A probe that threw still ends it — an unproven dependency question outranks any
    planning answer, because guessing here is exactly the lie the fail-open contract forbids.
    */
    if (blocker) return { code: "dependency-blocker", reason: blocker, observedAt };
  } catch {
    return undefined;
  }

  /*
  FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
  The planning-lane branch sits LAST — after suppression, the terminal lane, the review lane, and the
  dependency probe — because every earlier answer is more specific and more actionable than "a planner
  has not picked this card up". It shares the derivation's fail-open contract: a malformed episode or an
  unparseable `nextRecoveryAt` degrades to silence, never to a broken task read.
  */
  try {
    /*
    FNXC:AssignedAgentLaneDown 2026-12-20-03:15 (RUFU-1224): await the async rung before the ?? fallback,
    same reason as the sibling call site above.
    */
    return (await deriveWaitingReason(task, context, observedAt)) ?? deriveAdmissionStall(task, context, observedAt);
  } catch {
    return undefined;
  }
}
