/*
FNXC:PreMergeApproval 2026-09-02-10:36:
FN-9243 repairs resultless enabled pre-merge gates by seeding the earliest missing gate, never by
inventing a verdict or moving a review-lane card backward. The idle seed lets the real gate inspect
current content and produce its own genuine result.

FNXC:LifecycleContainment 2026-09-02-22:41:
RUFU-178: the seeded continuation's targetColumn must be a column the card will ACTUALLY stand in.
A plan-review gate authored in the planning lane would otherwise make a review-lane card's
continuation name `todo` — a position the boundary refuses to move it to (backward review-gate
entries enter in place). Clamping through the shared `clampReviewGateEntry` keeps the seed honest:
when the node-column entry would be backward, the continuation names the card's current column.

FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC2):
The seedable set widens from `missing` to `missing ∪ verdict-less-failed`. A required gate whose
latest row failed with NO authored verdict is a plumbing death (crashed session, FN-8492 orphan
rewrite, FN-279 stripped approval), not a reviewer REVISE; the merge door still refuses it — this
lane only guarantees it gets a fresh real run instead of terminalizing as a deadlock park. The
earliest seedable gate in IR order wins, so a genuinely-missing gate keeps precedence over a later
verdict-less one. Remaining guards (the `NoVerdictStallParkAdmission` change in `36a88363e2` +
`65b0dec011` widened exactly two of them): operator-held cards excluded, idle-only seeding (an active
continuation never gets doubled), and the RUFU-276 bounded-rerun
budget. Content kind and workspace membership are NO LONGER guards here — see
FNXC:NoVerdictWorkspaceSeed below for why this seed never needed them.
A verdict-less target consumes a per-(task, gate) rerun budget counted from fixed-marker task-log
entries (see `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS`). Every accepted seed — verdict-less, missing, or the
owed-verdict `skipped` row — ALSO charges the rolling per-card re-route register (RUFU-588,
`MERGE_GATE_REROUTE_*`); the header used to claim a missing target stayed "unbudgeted" and that sentence
was stale on the day RUFU-588 landed the charge at the bottom of this function.

FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258, retiring this file's own claim):
The sentence that used to close the paragraph above said "a missing target stays idle-only and
unbudgeted exactly as FN-9243 shipped it". That is no longer what the code does, and the sentence was
already stale twice over: RUFU-588 (`1e5362bcc3`) added the rolling per-card re-route budget that bounds
every seedable class by RATE, and this card adds the bound by EVIDENCE. A `missing` target is now
charged against `MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES`, which counts only dispatches this module's
own seed created that died terminally while the gate authored no report afterwards. See that block for
why a rate window cannot catch the filed shape and why `state = 'failed'` alone is not evidence.

FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958, closing the claim for good):
The sentence RUFU-1258 left standing was still only two-thirds true. RATE and EVIDENCE are both conditional
bounds, and a `missing` gate could still walk past them forever: RUFU-588's window resets once its first seed
ages out, so a gate re-seeded every ~16 minutes never accumulates 3 in one window and never parks (measured
by reading `mergeGateRerouteSeedPatch` and `evaluateMergeGateRerouteBudget` on 331a0e143b — the episode
carries NO absolute total), and RUFU-1258's evidence bound counts only dispatches that authored no report,
so a gate that dies after writing a verdict-less row is outside its population. `missing` now also pays
`MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS`, an absolute per-(card, gate) ceiling that survives a rolling window, a
trimmed log window and a process restart, and that BOTH seedable classes pay through ONE counter. Where that
bound refuses, the graph-failure sink parks the card on an operator-actionable sentence instead of falling
through to "no further action needed". No sentence in this file may claim a seedable class is unbudgeted
again; if a fourth bound is ever added, correct this paragraph rather than adding a fifth caveat elsewhere.

FNXC:CommitOwnership 2026-11-19-16:51 (RUFU-394):
Every `(RUFU-391)` stamp in this file names the id AS WRITTEN on `36a88363e2` + `65b0dec011`, not an
owner. RUFU-394 measured this board's id allocator: the last committed `RUFU` reservation at the first
commit's committer time (2026-09-28T09:17:14Z) was `RUFU-390`, and the `RUFU-391` row was created at
2026-09-28T12:03:28Z - the stamp named a count that had no card yet, and the card that eventually got
that id specifies project-default workflow editing (its delivery is `b6ff490934`, CLI/core files) and
owns none of the behavior below. The stamps stay as the history of what was written; the evidence for
these guards is the commit pair, which is what `AGENTS.md` and `docs/run-audit.md` now cite. A commit
that predates the card it names is refused by `getCommitTaskOwnership` (`anachronistic`).

FNXC:VerdictlessRerunEpisode 2026-10-22-17:13:
That budget is scoped to one review EPISODE, not to the card's lifetime. The original wording said
"persistent", and persistent-without-a-boundary is what left 10 of 14 rtm3 `in-review` cards dead after
an operator Retry that had already reset a different budget. See
FNXC:VerdictlessRerunEpisode below for the marker, who may write it, and why the unattended bound is
unchanged.
*/
import { CONTINUATION_CLOSE_LAST_ERROR } from "../executor/continuation-close-cause.js";
import { reviewStrandingGateEpisodeResetMarker } from "../scheduling/review-continuation-stranding.js";
import {
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  clampReviewGateEntry,
  computeWorkflowIrPin,
  STALE_CONTENT_APPROVAL_BLOCKER,
  PRE_MERGE_STEPS_FAILED_BLOCKER,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  PLAN_LOCK_UNAVAILABLE_DIAGNOSTIC,
  describeMergeContentShape,
  evaluatePreMergeApprovals,
  findUnrunRequiredPreMergeStepIds,
  /*
  FNXC:MissingGateStallParkRecovery 2026-12-12-23:16 (RUFU-656):
  The single-ownership conjunct of the new stall-deadlock admission arm: a required gate whose latest
  row is verdict-less-failed belongs to RUFU-391/217 (`classifyVerdictlessGatePark`), so the new arm
  refuses the card whenever this finder names one. Same canonical finder, same options object — no
  second opinion about which row is live.
  */
  findVerdictLessFailedRequiredGates,
  /*
  FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
  The seed lane's evidence discriminator. A wiped gate is ALREADY seedable (its `missing` approval
  joins the seedable set above), so this finder changes no admission: it only lets every result and
  every sentence this lane produces name WHY the gate is missing - destroyed evidence names the
  re-run remedy and the FN-7720 audited bypass, never-ran evidence names neither.
  */
  findGateEvidenceWipedRequiredStepIds,
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
  /*
  FNXC:WorkflowDriftPark 2026-11-29-20:40 (RUFU-1252): the drift-park class is recognised through the
  producer's own contract module, never by re-spelling its sentence at the matcher.
  */
  isWorkflowDriftParkError,
  isPreMergeStepsNotRunRefusal,
  isWorkspaceTask,
  acceptedTerminalPlanReviewClose,
  resolveWorkflowIrForTask,
  type MergeContentDescriptor,
  type Task,
  type WorkflowStepResult,
  type TaskLogEntry,
  type TaskStore,
  type WorkflowWorkItem,
} from "@fusion/core";
/* FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): the one occupancy-window bag every claim read receives, so this seed lane cannot grow a private opinion about a lease. */
import { workItemClaimOccupancyWindows } from "../workflows/claim-liveness.js";
/*
FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
The per-card bound for THIS lane: the live reviewer-attempt predicate, the rolling re-route budget, and the
park that replaces the silent loop. Kept in its own module so this file's seedable-class logic stays readable
and the bound's arithmetic is unit-testable without a store.
*/
import {
  MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON,
  MERGE_GATE_REROUTE_WINDOW_MS,
  evaluateMergeGateRerouteBudget,
  isLiveReviewerAttempt,
  parkMergeGateRerouteBudget,
  readLiveReviewerAttempt,
  readMergeGateRerouteEpisode,
  recordMergeGateRerouteSeed,
  type LiveReviewerAttemptReader,
} from "./pre-merge-gate-reroute-bound.js";
export { MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON, MERGE_GATE_REROUTE_WINDOW_MS } from "./pre-merge-gate-reroute-bound.js";
/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
One absolute ceiling, shared by every seedable class and every caller. The arithmetic is core's
(`packages/core/src/tasks/pre-merge-gate-reseed-budget.ts`) because core owns the operator door over the same
metadata key; the store-shaped reads are this glue. The marker VOCABULARY is passed in from here rather than
re-spelled there, because a marker's spelling belongs to its producer - a second copy is how a tally stops
matching the lines it counts (the Standing Rule on refusal literals, applied before the fact).
*/
import {
  chargeGateReseedSeed,
  evaluateGateReseedBudget,
  type GateReseedLane,
  type GateReseedMarkerVocabulary,
} from "./gate-reseed-budget-park.js";
export { stampGateReseedAnnouncedPass } from "./gate-reseed-budget-park.js";
import { AUTO_MERGE_RETRY_REJECTED_PREFIX } from "./stale-content-park.js";

/**
 * Error prefix the in-review stall-deadlock disposition stamps. Single-sourced here because both the
 * recovery lane below and `SelfHealingManager` must recognise the SAME parked shape: a park whose
 * `error` was overwritten by a later, unrelated failure is not this class and stays operator-owned.
 */
export const IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX = "In-review stall deadlock: ";

/**
 * The count clause the stall-deadlock disposition embeds between the stall CODE and the blocker sentence
 * it recorded, carried here with its trailing separator because that separator is what a reader splits on.
 *
 * FNXC:StallSentenceContract 2026-11-23-02:55 (RUFU-851):
 * RUFU-343 (`e006c4a1b3`) reworded the repetition stem to name what it actually counts (observations, not
 * merge attempts), and its own note at the composition site records that every consumer matches the prefix
 * constant and `pausedReason`, never the stem — so the wording is free to change. Free does not mean
 * unowned: a test that recovers the embedded blocker sentence has to split on this text, and a second copy
 * of the literal is how that split silently returns the whole sentence. One constant, composed by
 * `SelfHealingManager` and split by its tests.
 */
export const IN_REVIEW_STALL_DEADLOCK_OBSERVATION_CLAUSE = "identical in-review stall observations in one unchanged episode (stall observations, not merge attempts). ";

/**
 * True only for the park the engine authored for itself: the stall disposition's pause marker, its own
 * error sentence still on the row, and no operator hold. The pause marker alone is not enough — a park
 * whose `error` was later replaced by an unrelated failure is no longer this class, and lifting it
 * would discard a real failure the operator must see.
 *
 * FNXC:NoVerdictStallParkAdmission 2026-09-28-09:15 (RUFU-391): single-sourced because the recovery
 * sweep's candidate filter and the seed lane's own guard must admit the identical class — a card that
 * satisfies one and not the other would be re-seeded forever without ever lifting its park.
 */
export function isEngineAuthoredInReviewStallPark(
  task: Pick<Task, "paused" | "userPaused" | "pausedReason" | "error">,
): boolean {
  if (task.paused !== true || task.userPaused === true) return false;
  if (task.pausedReason !== IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON) return false;
  return !task.error || task.error.startsWith(IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX);
}

export type UnrunPreMergeGateRerouteReason =
  | "seeded"
  | "verdictless-seeded"
  /*
  FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212):
  The gate was re-seeded from the terminal `skipped` shape — the row exists, it just never reported and
  carries no waiver. Named separately from `seeded` because the History sentence a caller writes must say
  which shape it re-ran: "a required pre-merge gate that never ran" is false for a card whose gate ran and
  died as `skipped`, and that distinction is the only thing telling an operator whether the loop is the
  zero-row class (RUFU-1207) or the ownerless-skip class (RUFU-641 / RUFU-947). Consumers enumerate by
  comparison, never by an exhaustive switch, so this value is additive.
  */
  | "owed-verdict-skip-seeded"
  | "rerun-budget-exhausted"
  | "active-continuation"
  /*
  FNXC:ContinuationHoldBudget 2026-11-11-10:33 (RUFU-490):
  The same standing holder as `active-continuation`, reached for the first time after its one strike was
  already recorded, so a consumer that treats a transient wait as nothing-to-see cannot swallow a refusal
  that has spent its budget. It is a sibling of `rerun-budget-exhausted`, never an alias: that names
  deaths of the gate itself, this names holders that never let the gate run, and no consumer maps one
  onto the other.
  */
  | "continuation-hold-budget-exhausted"
  | "no-unrun-gate"
  | "no-review-route"
  | "not-singular"
  | "operator-held"
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  A live reviewer attempt already owns this card's single live review slot
  (`status = 'running' AND invalidated_at IS NULL AND completed_at IS NULL` in `project.task_reviewer_runs`),
  so a re-seed can only add a doomed dispatch. Measured 2026-11-29: RUFU-588 opened four reviewer attempt rows
  in five minutes (21:11:06, 21:13:40, 21:15:57Z) while the merge door re-seeded the same gate between them.
  A refusal that writes nothing and charges nothing — an in-flight review must stay free forever.
  */
  | "reviewer-attempt-live"
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  The per-card rolling budget for accepted re-routes is spent, so the card is parked under
  `MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON` instead of being re-seeded again. Distinct from
  `operator-held` on purpose: an engine-authored park that reports itself as an operator hold sends the
  operator to the wrong door (RUFU-393's `plan-admission-throttled` lesson, one knob over).
  */
  | "reroute-budget-parked"
  /*
  FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258):
  The lane is about to install a continuation for a gate whose previous re-seeded dispatches died without ever
  reporting, and the per-(task, gate) episode allowance for doing that is spent. It is a CHARGE refusal, not a
  holder refusal: `active-continuation` and `continuation-hold-budget-exhausted` name a slot somebody else is
  standing in, while this names deaths of the gate's own runs, so no consumer maps one onto the other. Listed in
  the `-no-action` refusal census (`notification/unrun-gate-park-notice.ts`) in the same commit — RUFU-318's
  census is what makes "a new guard cannot enter the row uncounted" true.
  */
  | "unreported-dispatch-budget-exhausted"
  /*
  FNXC:AlreadyLandedSeedRefusal 2026-11-23-02:55 (RUFU-851):
  FN-9442 (`7f111ff3fe`) landed this reason together with the tests that pin it; the merge `4d7efff3bb`
  ("merge: origin/main 59524b0457 (WIP, gates red - do not deploy)") resolved this PRODUCT file to its
  first parent while taking the TEST file from the second, so the guards vanished and their tests have
  been red on `main` since 2026-10-04. Restored, not invented: a card whose delivery is already
  confirmed has nothing left for a pre-merge review to decide, and its close-out belongs to
  `reconcileLandedReviewTask` / `merge-rearm.ts`'s own `already-landed` refusal, not to a fresh gate run.
  Consumers enumerate by comparison, never by an exhaustive switch, so this value is additive; the
  withheld-refusal census in `notification/unrun-gate-park-notice.ts` names it in the same commit.
  */
  | "already-landed"
  /*
  FNXC:PlanReviewTerminalCloseSeedRefusal 2026-12-12-08:05 (RUFU-1026):
  The card's Plan Review lane ACCEPTED a terminal close (`passed` + `CLOSE_NO_OP` + a leading sentinel,
  latest non-superseded row - the identity single-sourced in core's `no-op-completion-marker.ts` and already
  consumed by the merge door, the complete-column gate evidence, and resume placement). A terminal close is
  the card's END, not a gate it passed on the way to executing, so no content gate may be seeded for it:
  the seed would spend a real reviewer session over content that does not exist, then park with a Retry
  remedy that re-arms the very loop the Plan Review lane ended. Like `already-landed`, this is a cheap
  per-pass admission refusal: it charges nothing, writes nothing, and parks nothing, and its visibility
  comes from the existing bounded refusal surfaces (the RUFU-318 census, the withheld-row audit family,
  window-deduped notices) plus the RUFU-180 stall notice. It is NOT a bypass of a required gate for cards
  WITH content: a `noCommitsExpected` card whose plan review said `APPROVE` still deserves its gate, and a
  sentinel-less `CLOSE_NO_OP` row, a superseded close, or a later `APPROVE` all fall through to normal
  bounded seeding. Listed in the census (`notification/unrun-gate-park-notice.ts`) in the same commit.
  */
  | "plan-review-terminal-no-op"
  | "workflow-selection-changed";

/*
FNXC:UnrunGateParkWithheldNotice 2026-11-02-03:45 (RUFU-318):
The result is a DISCRIMINATED union, not `{ rerouted: boolean; reason: WholeEnum }`. The seed lane cannot
report `seeded` while `rerouted` is false, but the flat annotation said it could, so every consumer that
wanted "the refusal reason" had to re-exclude the two success values or cast — and the arm that records
`task:merge-unrun-gate-park-no-action` (whose whole metadata contract is a fixed refusal vocabulary) is exactly
where such a cast would smuggle a success value into a refusal row.
*/
/** Reasons the seed lane can report while NOT seeding. */
export type UnrunPreMergeGateRefusalReason = Exclude<
  UnrunPreMergeGateRerouteReason,
  "seeded" | "verdictless-seeded" | "owed-verdict-skip-seeded"
>;

export type UnrunPreMergeGateRerouteResult =
  | {
    rerouted: true;
    reason: "seeded" | "verdictless-seeded" | "owed-verdict-skip-seeded";
    nodeId: string;
    workflowStepId: string;
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    The ordinal this pass holds in the gate's absolute budget (1-based). An announce site feeds it straight
    back to `stampGateReseedAnnouncedPass` as the FLOOR to assert, which is why one loop pass raises the
    register by exactly one attempt even where a seam charge and an announce stamp both fire: a floor
    assertion cannot double-count. Additive; no existing consumer reads it.
    */
    reseedAttempt: number;
    /*
    FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
    WHICH evidence class the seeded/refused gate belongs to, REQUIRED on every arm and computed by the
    exported wrapper from `findGateEvidenceWipedRequiredStepIds` - never re-derived per return site.
    Fixed enum, ids-and-enums-only: a closed two-value class token the paired audit rows and the seed
    History sentences name, so "never ran" and "evidence wiped by a reopen move" can never share one
    sentence. It changes no admission: the seedable set is unchanged, the refusals are unchanged.
    */
    evidenceState: UnrunGateEvidenceState;
  }
  | {
    rerouted: false;
    reason: UnrunPreMergeGateRefusalReason;
    nodeId?: string;
    workflowStepId?: string;
    /*
    FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258):
    How many unreported dispatches the guard counted, written ONLY by `unreported-dispatch-budget-exhausted`.
    It is the number the operator-facing line has to state — "3 of 3" is only honest if the engine measured it —
    and it is additive, so every existing consumer that compares `reason` is untouched.
    */
    unreportedDispatches?: number;
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    How many attempts this gate's absolute budget already held at the moment of the refusal, written by
    `rerun-budget-exhausted` only. The park sentence has to state the exhausted count, and "3 of 3" is only
    honest if the engine measured it — the same reason RUFU-1258 added `unreportedDispatches`. Additive: every
    existing consumer compares `reason`, never the shape of the refusal arm.
    */
    reseedAttempts?: number;
    /*
    FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
    Required on the refusal arm too: a refusal sentence for a WIPED card must not claim the gate
    "never ran" either. Same computation, same fixed enum, same no-admission-change contract.
    */
    evidenceState: UnrunGateEvidenceState;
  };

/**
 * FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
 * The two evidence classes a missing required gate can belong to. `never-ran` is the default and the
 * only value an un-witnessed card resolves to; `evidence-wiped` requires the validated destruction
 * witness to NAME the gate. Closed two-value enum: never widen it with a class the classifier family
 * cannot prove from ids alone.
 */
export type UnrunGateEvidenceState = "never-ran" | "evidence-wiped";

/*
FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
The bound's own two refusals join `UnrunPreMergeGateRefusalReason` through the `Exclude` above, and both must
therefore be named in the `-no-action` refusal census
(`UNRUN_GATE_PARK_REFUSAL_REASONS` in `notification/unrun-gate-park-notice.ts`) in the same change — RUFU-318's
census is what makes "a new guard cannot enter the row uncounted" true rather than hoped.
*/

/**
 * Only the engine-owned unrun-gate park may be automatically released.
 *
 * FNXC:WorkflowDriftPark 2026-11-29-20:40 (RUFU-1252):
 * The drift half of this disjunction used to be a hand-typed `startsWith("Workflow drift park:")` +
 * `includes("Stale IR pin cleared")` pair — the matcher re-spelling the producer's sentence. The producer
 * has one spelling now, imported from `@fusion/core`, so the two can no longer drift apart by an em dash or
 * a reworded clause. The `!task.workflowIrPin` clause STAYS, and it is the clause this card made honest:
 * the arm that authors the park now nulls the pin in the same write, so a drifted card actually arrives here
 * pin-free instead of being refused on a field its own History line claims was cleared. Cards whose pin
 * survives are a different case and belong to `reconcileWorkflowDriftParks()`, which re-derives the premise
 * from a fresh graph read rather than guessing from a stored sentence.
 *
 * FNXC:UnrunGateStallParkAdmission 2026-11-19-20:04 (RUFU-641): this predicate deliberately keeps its own
 * local `pausedReason` comparison and is NOT routed through `isEngineAuthoredInReviewStallPark`, even
 * though the two other pause-reading sites in this file now share it. Its population is different: the
 * error it admits is the `AUTO_MERGE_RETRY_REJECTED: ...` wrap the bounded auto-merge retry seam wrote
 * OVER the canonical sentence (matched by the `endsWith` arm below), which the canonical predicate refuses
 * by design because that row carries no deadlock error prefix. Canonicalising it here would strand exactly
 * the parks this function exists to release, and `getInReviewStallReason` early-returns for paused cards,
 * so this lane can never reach the stall watchdog's own wording - the two predicates classify different
 * rows and must stay two predicates. Only this note is new; the logic is byte-identical.
 */
export function isRecoverableUnrunGatePark(task: Task): boolean {
  return task.status === "failed"
    && !task.userPaused && !task.deletedAt && task.autoMerge !== false
    && (!task.paused || task.pausedReason === IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON)
    && typeof task.error === "string"
    && (task.error.endsWith(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)
      || (!task.workflowIrPin && isWorkflowDriftParkError(task.error)));
}

/*
FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC3):
Persistent cap on verdict-less gate re-runs per (task, gate). Three strikes mirrors the stall
park's three-strike threshold and every strike is a real gated AI run, so a gate that crashes the
same way four times stops reseeding and reaches the operator instead of burning model budget in a
loop. The counter is durable-by-log (not an in-memory map): a daemon restart must not hand a
looping gate a fresh budget, and no schema change is allowed. Entries are appended by this module
immediately after a successful verdict-less seed and counted by the fixed marker prefix below.
*/
export const MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS = 3;

/** Fixed per-gate marker prefix; the quoted gate id carries no apostrophes (gate ids cannot). */
export function verdictlessGateRerunLogMarker(gateId: string): string {
  return `[verdictless-gate-rerun] gate '${gateId}'`;
}

/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
The scan vocabulary the shared ceiling tallies, built from the markers THIS file produces. `gate-reseed-budget-park.ts`
never re-spells a marker: the tally itself is core's, the literals are the producer's, and the pair is what
keeps a budget from silently stopping counting the lines it is supposed to count.
*/
export function gateReseedMarkerVocabulary(gateId: string): GateReseedMarkerVocabulary {
  return {
    strikeMarkers: [verdictlessGateRerunLogMarker(gateId)],
    /*
    FNXC:ReviewContinuationStranding 2026-12-07-19:34 (RUFU-1294):
    The episode boundary vocabulary gained the stranding owner's own marker: its lane-owned automatic
    reopening resets this gate's episode-scoped tally exactly as the operator restart does, through a
    marker no other lane writes. The re-arm floor alone does NOT reset the engine's episode tally (the
    unweighted `legacyVerdictlessStrikes` authority below only clamps the CORE scan), so the boundary is
    what makes the one automatic reopening actually grant its budget instead of refusing on the previous
    episode's strikes.
    */
    episodeMarkers: [verdictlessGateEpisodeResetMarker(gateId), reviewStrandingGateEpisodeResetMarker(gateId)],
  };
}

/*
FNXC:VerdictlessRerunEpisode 2026-10-22-17:13 (measured on rtm3 2026-10-22, kubernetes board):
The three-strike budget had no episode boundary, so it was a lifetime sentence rather than a bounded
retry window. Ten of that board's fourteen `in-review` cards sat with a verdict-less `code-review` row
and exactly 3 strikes. KUBE-190 is the decisive trace: 14:48:26 operator dashboard Retry discarded the
verdict-less row and armed the gate's own node, 14:48:29 wrote `Revision budget reset for
'code-review' by operator retry` (a DIFFERENT counter — the FN-1711 step-revision budget), 14:48:54 the
review node really ran, 14:49:13 it crashed verdict-less again, and from that moment no lane could ever
re-run the gate again, because `countVerdictlessGateRerunAttempts` still counted the three strikes the
*previous* episode had spent. The operator did the action the product offers and the card stayed dead.

The repair is an episode, not a bigger number: strikes are counted from the newest operator-opened
episode marker for that gate. This is the already-proven shape in
`packages/engine/src/executor/optional-step-revision.ts` (`OPTIONAL_STEP_REVISION_RESET_MARKER` +
`resetIndexFor`), which FN-1711 introduced for exactly the same append-only-log problem — "the card
could never converge" — and it is what makes the contract `project-engine.ts` already asserts ("an
operator click intentionally outranks the automatic budget") actually executed rather than merely
stated.

Only `restartTaskStage` writes this marker, and it has exactly one caller: the human
`POST /api/tasks/:id/retry` route. The marker itself stays operator-only — no other lane may write it, so
the operator door is never confused with an automatic one in the durable log.

FNXC:ReviewContinuationStranding 2026-12-07-19:34 (RUFU-1294):
The episode-open invariant gained exactly one automatic exception, and the bound is explicit here so the
comment cannot be read as pre-RUFU-1294 prose. `reconcileReviewContinuationStranding` in
`self-healing.ts` may reopen a gate's re-run budget AT MOST ONCE per card and gate — but it does not
write THIS marker: it stamps core's re-arm boundary (`gateReseedReArmPatch`) under its own durable
episode key (`reviewContinuationStranding` in `sourceMetadata`, History line prefixed
`[review-stranding-episode]`), which excuses the pre-bound strikes exactly as this boundary excuses
them for an operator Retry. The unattended bound is now: 3 attempts, plus ONE lane-owned reopen
granting 3 more, then an engine-authored park (`review-continuation-stranding`) with one History
sentence and one mailbox notice per window — never infinite, and the operator door remains able to
reopen again (a Retry stamps a newer re-arm boundary, which ends the lane's episode and re-grants its
one reopening). Silence is no longer an admissible disposition of a stranded review card: before this
lane existed, a card whose every continuation was terminal was owned by nobody and the engine wrote
nothing about it for days.

So unattended operation no longer keeps RUFU-449/RUFU-452's bound byte-for-byte for the stranded shape
alone — a gate that crashes with nobody watching is stopped after three real runs PLUS the one bounded
automatic reopening above, then parked and announced. Each deliberate operator restart buys at most
`MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` further runs, then stops and reaches the operator again.

The prefix is deliberately NOT a prefix of `verdictlessGateRerunLogMarker` (a `-episode]` segment sits
where the strike marker's `]` is), so an episode line can never be counted as a strike by the
`startsWith`-based tally.
*/
export const VERDICTLESS_GATE_EPISODE_RESET_MARKER_PREFIX = "[verdictless-gate-episode] gate '";

/** Fixed per-gate episode marker; the quoted gate id carries no apostrophes (gate ids cannot). */
export function verdictlessGateEpisodeResetMarker(gateId: string): string {
  return `${VERDICTLESS_GATE_EPISODE_RESET_MARKER_PREFIX}${gateId}'`;
}

/**
 * Closes the verdict-less re-run episode of each named gate and opens a fresh one, by appending the
 * durable marker the strike tally resets on. Append-only by contract: the log is the budget's ledger
 * (RUFU-452), so an episode boundary is recorded, never rewritten.
 *
 * Callers are operator-initiated restarts only. Best-effort at the call site, matching the sibling
 * FN-1711 marker write — a refused log write leaves the previous episode's strikes standing, which is
 * today's behavior, not a new hazard.
 */
export async function openVerdictlessGateRerunEpisode(
  store: TaskStore,
  taskId: string,
  gateIds: Iterable<string>,
): Promise<string[]> {
  const opened: string[] = [];
  for (const gateId of gateIds) {
    await store.logEntry(
      taskId,
      `${verdictlessGateEpisodeResetMarker(gateId)} verdict-less re-run budget reopened — an explicit`
      + ` operator restart opened a new ${MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS}-attempt episode for this gate`,
    );
    opened.push(gateId);
  }
  return opened;
}

/* ---------------------------------------------------------------------------
 * FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258):
 * The `missing` class had no evidence-keyed bound. RUFU-588 (`1e5362bcc3`) bounded this lane by RATE -
 * `MAX_MERGE_GATE_REROUTES_PER_WINDOW` accepted re-seeds inside a rolling 15 minutes, then a park - and the
 * filed shape slips through it: production measured 14 re-seeds of one card's `code-review` gate in three
 * hours (2026-11-29 15:39-16:36Z), i.e. one every ~13 minutes, so at most TWO accepted seeds ever sit in a
 * 15-minute window, the register never reaches its ceiling, and a register that has already rolled off is
 * unspent by definition. Seven `code-review` work items closed `state=failed` /
 * `last_error=workflow-continuation-failed` / `attempt=0` while the gate held ZERO result rows, each one
 * writing the same History sentence, while the card also lost a planning slot three times an hour to
 * `deferred-in-flight-leak`. The bound this class needed is not "how fast is it re-seeding" but "how many of
 * its own dispatches died without ever answering", counted per operator episode.
 *
 * The predicate is imported from RUFU-610's landed post-merge arm (`countUnreportedReseedDispatches`), not
 * reinvented, because that card already paid for the lesson this charge must not relearn: `workflow-continuation-failed`
 * is written by `closeContinuation("failed")` for a REPORTING run too - a required REVISE maps to a failed
 * disposition - and of 205 dispatches on that node, 200 were followed by a real report. A predicate keyed on
 * `state = 'failed'` would have billed RUFU-286's 49 evidence-producing rechecks and starved it at three. So
 * a row is chargeable only when ALL of: this engine's own re-seed created it (run-id provenance), it is
 * terminally `failed` with a death `lastError`, and the gate authored NO report after the row was created.
 *
 * What is deliberately NOT charged, named rather than inferred:
 *  - active rows (`runnable`/`running`/`held`/`retrying`) - work still in flight;
 *  - `succeeded` / `cancelled` / `manual-required` / `exhausted` - an answer or a deliberate stop, not a death;
 *  - a `failed` row whose `lastError` is null or outside `PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS`. Notably
 *    `workflow-graph-node-failed` is the direct-principal close path (a different family) and
 *    `stale-running-continuation-reclaimed` is a retirement, and a reclaim is not an attempt;
 *  - any row outside the two re-seed provenances below, including the graph's own
 *    `<taskId>:<workflowId>:<nodeInstanceId>` family and `<taskId>:restart-stage:<node>:<n>` - dispatches this
 *    budget does not own;
 *  - any row created at or before the gate's own last report, which is what makes the charge self-clearing:
 *    one fresh report retires the whole accumulated debt, so a card waiting on slow hosted-CI evidence is
 *    never starved by earlier deaths.
 *
 * Both re-seed provenances share ONE budget because this file already binds its two lanes together ("total
 * re-runs of one crashing gate are bounded across both lanes, not 3 + 3", RUFU-449), and a gate can
 * oscillate between `missing` and `verdict-less failed` while the same dispatch keeps dying. The ENFORCEMENT
 * sits only on the unrun lane - the verdict-less sibling already terminates on its own marker budget - but
 * the DEBT is shared, so two lanes cannot each hand the same dying gate three more sessions.
 *
 * The bound is an episode, not a lifetime sentence, and the operator's Restart is the boundary: rows created
 * before the newest `Retry requested from dashboard (` History line are uncharged, the same contract
 * `openVerdictlessGateRerunEpisode` and `openContinuationHoldRerunEpisode` implement, and the same sentence
 * `project-engine.ts` already asserts ("an operator click intentionally outranks the automatic budget").
 * Unlike those two marker-shaped budgets, the COUNT here is not read from the task log, so the 1,000-entry
 * activity-log eviction RUFU-958 measured cannot launder it: the floor is the only marker-derived number, and
 * losing that marker makes the bound stricter, never looser.
 *
 * No new durable write lives here. The ledger is data the pass already holds (`workflow_work_items` rows plus
 * the one memoised durable History read RUFU-588 added), so this guard adds zero store writes and zero extra
 * reads, and the pinned durable-write inventory for this module stays byte-identical. No park, no `paused`,
 * no `externalBlock`, no mailbox notice: RUFU-610's post-merge terminal notice and RUFU-490's exhaustion
 * History line are the two existing shapes for "a budget is spent", and this card's own History line - written
 * by the graph-failure sink that wrote all 14 of the symptom's lines - is the surface the operator reads.
 * ------------------------------------------------------------------------- */

/** Unreported deaths of one gate's re-seeded dispatches allowed per operator episode before the seed refuses. */
export const MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES = 3;

/**
 * The `lastError` values that mean "this dispatch died without answering" rather than "it answered negatively".
 * Mirrored from `POST_MERGE_DISPATCH_DEATH_LAST_ERRORS` and pinned equal to it by a test, so one production
 * rename in one of the two files cannot silently make the same death chargeable on one side of the merge door
 * and invisible on the other.
 *
 * FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
 * The literals are now imported from the producer's own export, `CONTINUATION_CLOSE_LAST_ERROR` in
 * `executor/execute-workflow-graph.ts` — the matcher consumes the SAME literal the writer writes, so a
 * producer rename can no longer silently orphan these sets (the RefusalOwnership rule). The cause-accurate
 * split RUFU-1294 introduced keeps the death family intact: a genuine graph death (`DEATH`, the historical
 * rows) and the graph-unresolved fallback (`GRAPH_UNRESOLVED`, a dispatch that never produced evidence)
 * are both deaths; a verdict-bearing refusal (`VERDICT_REFUSAL`) is evidence and is charged on NEITHER
 * side — which is exactly the conflation the cause-accurate label removes.
 */
export const PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS = [
  CONTINUATION_CLOSE_LAST_ERROR.DEATH,
  CONTINUATION_CLOSE_LAST_ERROR.GRAPH_UNRESOLVED,
  "workflow-continuation-dispatch-failed",
] as const;

/**
 * The re-seed provenances whose dispatches this budget owns, spelled once and consumed by the charge only.
 * The seed sites are `rerouteUnrunPreMergeGateToReview` (`:unrun-pre-merge-gate-reseed:`) and
 * `seedPreMergeReviewIfIdle` with `runKind: "failed-no-verdict-pre-merge-gate"`; both are this engine
 * re-seeding one gate, and the graph's own `${taskId}:${workflowId}:${nodeInstanceId}` family plus
 * `${taskId}:restart-stage:${node}:${n}` are not.
 */
export function preMergeGateReseedRunIdPrefixes(taskId: string, gateId: string): readonly string[] {
  return [
    `${taskId}:unrun-pre-merge-gate-reseed:${gateId}:`,
    `${taskId}:failed-no-verdict-pre-merge-gate-reseed:${gateId}:`,
  ];
}

/**
 * The operator-Restart History line this budget resets on. Kept as one exported literal because a matcher whose
 * literal no producer writes silently becomes a permanent bound, so a source-scan ratchet test asserts the
 * restart route still writes a line beginning with it.
 */
export const OPERATOR_RESTART_HISTORY_LINE_PREFIX = "Retry requested from dashboard (";

/**
 * The latest instant at which this gate produced a report, or `0` when it holds no row at all.
 *
 * Selection mirrors core's ONE latest-row resolution (`latestResultForStep`: filter by id, take the last) so
 * the charge and the `missing` / `verdictLessFailed` classification that admitted this lane cannot disagree
 * about which row is live. Three surfaces carry a report and all three are folded with `max`: the terminal
 * `completedAt`; `startedAt` while the row is still `pending` (a leased attempt proves the gate is alive even
 * before it answers); and every `priorAttempts[].completedAt`, which is what keeps a card bounded across the
 * rechecks that each roll the current row forward.
 *
 * An absent row is `0`, and that zero IS the proof: for a `missing` target "the gate has reported" is false by
 * the very classification that routed this pass here, so every dead dispatch of the episode is chargeable.
 */
export function preMergeGateReportInstantMs(
  results: readonly WorkflowStepResult[] | undefined,
  gateId: string,
): number {
  const row = results?.filter((entry) => entry.workflowStepId === gateId).at(-1);
  if (!row) return 0;
  const instants = [Date.parse(row.completedAt ?? "")];
  if (row.status === "pending") instants.push(Date.parse(row.startedAt ?? ""));
  for (const prior of row.priorAttempts ?? []) instants.push(Date.parse(prior.completedAt ?? ""));
  return instants.reduce((latest, candidate) => (Number.isFinite(candidate) && candidate > latest ? candidate : latest), 0);
}

/** The newest operator-Restart History line, or `0` when the card holds none. */
export function operatorRestartEpisodeFloorMs(log: readonly TaskLogEntry[]): number {
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const action = log[index]?.action;
    if (typeof action !== "string" || !action.startsWith(OPERATOR_RESTART_HISTORY_LINE_PREFIX)) continue;
    const at = Date.parse(log[index]!.timestamp ?? "");
    if (Number.isFinite(at)) return at;
  }
  return 0;
}

/**
 * Count this seam's own dispatches that died without the gate ever answering.
 *
 * Pure and read-only over the `items` array the pass already fetched: no store method, no mutation, no clock.
 * An unparseable `createdAt` is NaN and NaN > x is false, so an unreadable row is uncharged rather than charged.
 */
export function countUnreportedPreMergeGateDispatches(
  items: readonly WorkflowWorkItem[],
  taskId: string,
  gateId: string,
  reportTimeMs: number,
  sinceMs = 0,
): number {
  const provenances = preMergeGateReseedRunIdPrefixes(taskId, gateId);
  const chargeAfterMs = Math.max(reportTimeMs, sinceMs);
  return items.filter((item) =>
    item.kind === "task"
    && item.nodeId === gateId
    && item.state === "failed"
    && (PRE_MERGE_DISPATCH_DEATH_LAST_ERRORS as readonly (string | null)[]).includes(item.lastError)
    && provenances.some((prefix) => item.runId.startsWith(prefix))
    && Date.parse(item.createdAt) > chargeAfterMs).length;
}

/**
 * The operator-facing sentence the graph-failure sink writes when this budget refuses the seed. It names the
 * gate, the charged count against the bound, and the one action that reopens the episode, because the refusal
 * that preceded it read "no further action needed" on a card whose review had just died for the fourth time.
 */
export function unreportedDispatchStopLine(gateId: string, chargedDispatches: number): string {
  return `[unreported-dispatch-budget] pre-merge gate '${gateId}': ${chargedDispatches} of ${MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES}`
    + ` re-seeded review dispatches died before the gate ever reported; automatic re-seeding stopped for this card`
    + ` - retry the card to reopen one episode, or find why the review run dies before it authors a verdict`
    + ` (the gate holds no result row either way, so the merge door stays shut)`;
}

/* ---------------------------------------------------------------------------
 * FNXC:ContinuationHoldBudget 2026-11-11-09:52 (RUFU-490):
 * The SECOND hold ledger, sibling to the two above, for the refusal the two above can never reach.
 * RUFU-452 armed `verdictlessGateRerunLogMarker` and RUFU-431 armed the episode-reset marker, and
 * both bind ONLY when the latest row of the NAMED gate carries no authored verdict. The
 * `active-continuation` arm of every seed lane sits BEFORE that verdict check: the lane returns its
 * refusal once the optimistic-concurrency seed fence declined, having read no verdict at all. So the
 * most frequent review-gate non-convergence in production — a slot held by a continuation nobody is
 * serving — was invisible to both existing budgets, and its only bound was RUFU-655's per-process
 * notice dedupe, which lives in process memory and resets on every restart (measured prod-deploy @
 * a46ac76e21: 1,822 card lines on one card in six hours, ~2,370/hour, while that card's IR pin sat
 * at `code-review` and its only active work item was `runnable` with no lease, no wait reason, no
 * retry-after and no deferral anchor). This ledger is the durable per-(task, gate) cost that was
 * missing: it charges ONE card line per distinct abandoned holder, refuses the seed once
 * MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS distinct holders have been charged, and re-arms only
 * when an operator retry discards the gate.
 *
 * RUFU-431's discovery is kept verbatim: the bound is an EPISODE, not a lifetime. The refusal
 * re-derives from the holder standing RIGHT NOW on every pass, so a replacement holder, a cleared
 * slot, or an idle seed all resume seeding with no reset action, and no card can be refused forever
 * by a decision an earlier pass made.
 * ------------------------------------------------------------------------- */

/** Distinct abandoned holders charged to one (task, gate) before the seed is refused outright. */
export const MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS = 3;

/**
 * The freshness patience floor. A work item whose own clock moved inside this window is a LIVING
 * claim even when no lease or wait field proves it: `updatedAt` is bumped by the dispatcher, by the
 * executor's progress writes, and by the requeue paths, so a row touched moments ago is being served
 * by a lane whether or not its row says so. Measured GEDA-1112 at 2026-11-11T09:40Z: its only active
 * item was `runnable` with every ownership field NULL and an `updated_at` 40 seconds old while
 * `code-review` sat with zero rows — the healthy transient this floor exists to protect, and it must
 * keep costing nothing.
 */
export const CONTINUATION_HOLD_GATE_PATIENCE_MS = 30 * 60_000;

/** Strike line, one per distinct abandoned holder. Carries the holder key the tally reads back. */
export function continuationHoldGateRerunLogMarker(gateId: string): string {
  return `[continuation-hold-gate-rerun] gate '${gateId}'`;
}

/** The one exhaustion line per episode. Segments differ at the `]`, so no marker prefixes another. */
export const CONTINUATION_HOLD_GATE_PATIENCE_LOG_MARKER_PREFIX = "[continuation-hold-gate-patience] gate '";
export function continuationHoldGatePatienceLogMarker(gateId: string): string {
  return `${CONTINUATION_HOLD_GATE_PATIENCE_LOG_MARKER_PREFIX}${gateId}'`;
}

/** Operator-retry re-arm for the hold ledger, authored only by the restart-stage seam. */
export const CONTINUATION_HOLD_GATE_EPISODE_RESET_MARKER_PREFIX = "[continuation-hold-gate-episode] gate '";
export function continuationHoldGateEpisodeResetMarker(gateId: string): string {
  return `${CONTINUATION_HOLD_GATE_EPISODE_RESET_MARKER_PREFIX}${gateId}'`;
}

/** The ` holder '<key>'` segment every strike line carries; the only holder data the ledger stores. */
const CONTINUATION_HOLD_HOLDER_SEGMENT = / holder '([^']*)'/;

/**
 * One indexed durable read of the card's persisted History, shared by every ledger tallied in a
 * pass. It reads the hydrated `getTask` row and NOT the session-scoped in-memory log, and it
 * DELIBERATELY does not catch (see the FNXC note above): a rejected read must never be mistaken for
 * zero lines. For this ledger a false-empty read would re-charge holders already charged and, at the
 * cap, refuse a gate on nothing.
 */
async function readGateLogLedger(store: TaskStore, taskId: string): Promise<TaskLogEntry[]> {
  const live = await store.getTask(taskId);
  return Array.isArray(live?.log) ? live.log : [];
}

/*
FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
The re-route budget lives in `sourceMetadata`, so it is read from the same DURABLE row RUFU-452 insists the two
log ledgers use — not from the `task` projection the caller handed us. It is one further indexed read on a path
that only runs when a gate is genuinely seedable (the verdictless and hold ledgers stay on their own memoised
read), and it is un-caught for RUFU-452's own reason: a rejected read must not be mistaken for a fresh budget.
*/
type GateRowReader = () => Promise<Task | null | undefined>;
function createGateRowReader(store: TaskStore, taskId: string): GateRowReader {
  let pending: Promise<Task | null | undefined> | undefined;
  return () => (pending ??= store.getTask(taskId).then((row) => row ?? undefined));
}

/**
 * The same single durable row, projected as the marker ledger the two log budgets tally. Derived rather than a
 * second `createGateLogReader`: two memoised readers over one row is two queries, and RUFU-452's cost note
 * promises one per seedable-gate evaluation.
 */
function gateLogReaderFrom(readRow: GateRowReader): GateLogReader {
  return async () => {
    const row = await readRow();
    return Array.isArray(row?.log) ? row.log : [];
  };
}

/** A reader memoised per pass: the verdictless budget and the hold ledger tally ONE durable read. */
type GateLogReader = () => Promise<TaskLogEntry[]>;
function createGateLogReader(store: TaskStore, taskId: string): GateLogReader {
  let pending: Promise<TaskLogEntry[]> | undefined;
  return () => (pending ??= readGateLogLedger(store, taskId));
}

/**
 * The shared episode-window scan, identical for all three ledgers: everything after the NEWEST
 * `episodeMarker` line, because an operator restart re-arms rather than clearing history — a card
 * whose gate was re-run by hand after a refused hold must not inherit its spent ledger into the next
 * episode and be refused again on its first abandoned holder. The marker line itself is never
 * counted, so a strike line can never satisfy its own episode boundary.
 */
function scanGateLogLines(log: TaskLogEntry[], marker: string, episodeMarkers: readonly string[]): string[] {
  let start = 0;
  for (let index = log.length - 1; index >= 0; index -= 1) {
    const action = log[index]?.action;
    /*
    FNXC:ReviewContinuationStranding 2026-12-07-19:34 (RUFU-1294): the boundary set is caller-named; the
    verdict-less ledger passes the operator marker AND the stranding owner's lane marker so its automatic
    reopening cuts its own window. Newest boundary wins; a marker line is never counted as a strike.
    */
    if (typeof action === "string" && episodeMarkers.some((episodeMarker) => action.startsWith(episodeMarker))) {
      start = index + 1;
      break;
    }
  }
  const lines: string[] = [];
  for (let index = start; index < log.length; index += 1) {
    const action = log[index]?.action;
    if (typeof action === "string" && action.startsWith(marker)) lines.push(action);
  }
  return lines;
}

/** What the hold ledger knows about one (task, gate): who has been charged, and whether it was announced. */
export type ContinuationHoldLedger = {
  /** DISTINCT holder keys already charged a strike line in this episode, in charge order. */
  struckHolderKeys: string[];
  /** Whether the exhaustion line was already written in this episode (0 or 1 by construction). */
  patienceLineCount: number;
};

/**
 * Hydrated hold-ledger tally for one (task, gate). Strikes collapse to DISTINCT holder keys because
 * the bound counts abandoned holders rather than passes: one holder standing across a hundred merge
 * cycles is one charge, which is what keeps the legitimate transient steady state silent forever —
 * the shape the filed incident's own logs were full of.
 */
export async function readContinuationHoldLedger(
  store: TaskStore,
  taskId: string,
  gateId: string,
  readLog?: GateLogReader,
): Promise<ContinuationHoldLedger> {
  const log = await (readLog ?? createGateLogReader(store, taskId))();
  const episodeMarker = continuationHoldGateEpisodeResetMarker(gateId);
  const struck = new Set<string>();
  for (const line of scanGateLogLines(log, continuationHoldGateRerunLogMarker(gateId), [episodeMarker])) {
    const key = CONTINUATION_HOLD_HOLDER_SEGMENT.exec(line)?.[1];
    if (key) struck.add(key);
  }
  return {
    struckHolderKeys: [...struck],
    patienceLineCount: scanGateLogLines(log, continuationHoldGatePatienceLogMarker(gateId), [episodeMarker]).length,
  };
}

/** The fields the ownership predicate reads; a `WorkflowWorkItem` satisfies it structurally. */
export type ContinuationHolderShape = Pick<
  WorkflowWorkItem,
  "id" | "runId" | "nodeId" | "state" | "leaseOwner" | "leaseExpiresAt" | "waitReason" | "retryAfter" | "deferredSince" | "updatedAt" | "createdAt"
>;

export type ContinuationHoldOwnership = "owned" | "unowned";

/**
 * Pure predicate (no I/O, no clock): is some lane serving this holder, or has it been abandoned?
 *
 * Deliberately a WHITELIST of owned conditions, so an unreadable field falls to `owned`: an absent
 * clock is never read as infinitely stale, and an unclassifiable row never buys a strike or a
 * refusal. The reverse ordering is the failure RUFU-452 names — a default that is wrong on the first
 * read is wrong forever, and here it would be wrong in the direction that COSTS the card.
 *
 * FNXC note on `held`: the stranded-continuation sweep's own rule is that the scheduler due-poll
 * selects ONLY `runnable`/`retrying` because every other active state is owned by a named seam — a
 * `held` row is blockedReason-owned by hold-release / principal-routing. A `held` row is therefore
 * owned here too; this lane does not speak for it.
 */
export function classifyContinuationHolderOwnership(
  holder: ContinuationHolderShape,
  now: number,
  patienceMs: number = CONTINUATION_HOLD_GATE_PATIENCE_MS,
): ContinuationHoldOwnership {
  // Only `runnable`/`retrying` is a due-poll candidate; every other active state has a named owner
  // (`running` = a claimed attempt, `held` = blockedReason-owned).
  if (holder.state !== "runnable" && holder.state !== "retrying") return "owned";
  // A live lease is a claimed attempt (`acquireWorkflowWorkItemLease`); a past or unreadable expiry
  // is not a claim — it is the abandoned shape this ledger exists to charge.
  if (holder.leaseOwner && Date.parse(holder.leaseExpiresAt ?? "") > now) return "owned";
  // A named wait reason belongs to the capacity/admission seam (`WorkflowWorkItem["waitReason"]`).
  if (holder.waitReason) return "owned";
  // The deferral ladder's current rung, and the episode anchor that survives a failed transition.
  if (Date.parse(holder.retryAfter ?? "") > now) return "owned";
  if (holder.deferredSince) return "owned";
  // Freshness patience, measured on the row's OWN clock — never the shared task clock that any
  // writer bumps. Unparseable on both fields means abandonment is unprovable, so it is owned.
  const touchedAt = Date.parse(holder.updatedAt || "") || Date.parse(holder.createdAt || "");
  if (!Number.isFinite(touchedAt)) return "owned";
  if (now - touchedAt < patienceMs) return "owned";
  return "unowned";
}

/** The stable strike key: the row's own id, falling back to its run when the id is unusable. */
export function continuationHoldHolderKey(holder: Pick<ContinuationHolderShape, "id" | "runId">): string {
  return holder.id || holder.runId;
}

function holderClock(holder: Pick<ContinuationHolderShape, "updatedAt" | "createdAt">): number {
  const at = Date.parse(holder.updatedAt || "") || Date.parse(holder.createdAt || "");
  return Number.isFinite(at) && at > 0 ? at : Number.NEGATIVE_INFINITY;
}

/**
 * Which active item holds the gate's seed slot. The seed fence is TASK-wide — it refuses on any
 * active row, not on one naming the target node — and production confirmed the consequence:
 * GEDA-1112's refusal named `code-review` while its only active item sat on `step-execute`. A
 * node-restricted holder would be null on the dominant real shape and the class would stay
 * unbounded, so the target node wins when it has a live row and otherwise the newest clock on any
 * node is charged. Returns null when no active row exists: that refusal was a pure race, which is
 * transient and charges nothing.
 */
export function resolveContinuationHoldHolder(
  items: readonly ContinuationHolderShape[],
  targetNodeId: string,
): ContinuationHolderShape | null {
  const active = items.filter((item) => (ACTIVE_WORKFLOW_WORK_ITEM_STATES as readonly string[]).includes(item.state));
  if (active.length === 0) return null;
  const onTargetNode = active.filter((item) => item.nodeId === targetNodeId);
  const candidates = onTargetNode.length > 0 ? onTargetNode : active;
  let newest = candidates[0]!;
  let newestAt = holderClock(newest);
  for (const candidate of candidates.slice(1)) {
    const at = holderClock(candidate);
    if (at > newestAt) {
      newest = candidate;
      newestAt = at;
    }
  }
  return newest;
}

export type ContinuationHoldRecordOutcome =
  | "no-holder"
  | "holder-owned"
  | "holder-already-struck"
  | "struck"
  | "exhausted";

/**
 * Has THIS unowned holder already been refused once in the current episode?
 *
 * FNXC:ContinuationHoldBudget 2026-11-11-10:36 (RUFU-490):
 * The filed symptom was not only the repetition of the fact but the repetition of the WRITE: every
 * merge pass re-attempted an optimistic-concurrency seed that the same task-wide fence was certain to
 * refuse (2,370 attempts on one card in ~29h). Once that holder carries its one strike, the answer is
 * known, so the lane returns the same transient `active-continuation` it always returned WITHOUT the
 * doomed write. This is not a latch: the next pass re-derives the holder from live rows, and a holder
 * that becomes owned, is replaced, or clears restores the seed attempt immediately — only the
 * identical abandoned holder skips it.
 */
export function continuationHoldHolderAlreadyStruck(
  holder: ContinuationHolderShape,
  ledger: ContinuationHoldLedger,
): boolean {
  return ledger.struckHolderKeys.includes(continuationHoldHolderKey(holder));
}

/**
 * The ONLY writer this ledger has, and it can write exactly two kinds of line: one strike per
 * distinct abandoned holder, and one exhaustion line per episode. Every other path writes nothing,
 * which is the noise discipline RUFU-431 names — a line is a durable row on a card that may be
 * polled every ~1.5s, so an `active-continuation` hit by a legitimate transient must cost zero
 * lines, forever.
 */
export async function recordContinuationHoldRefusal(
  store: TaskStore,
  task: Task,
  gateId: string,
  holder: ContinuationHolderShape | null,
  ledger: ContinuationHoldLedger,
  now: number,
): Promise<ContinuationHoldRecordOutcome> {
  if (!holder) return "no-holder";
  if (classifyContinuationHolderOwnership(holder, now) === "owned") return "holder-owned";
  const holderKey = continuationHoldHolderKey(holder);
  if (ledger.struckHolderKeys.length >= MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS) {
    if (ledger.patienceLineCount > 0) return "exhausted";
    await store.logEntry(
      task.id,
      `${continuationHoldGatePatienceLogMarker(gateId)} continuation-hold budget spent on ${ledger.struckHolderKeys.length} abandoned`
      + ` holders (${ledger.struckHolderKeys.join(", ")}); the re-seed is refused while a held slot has no owner —`
      + ` retry the card to re-arm this gate, or run the gate by hand`,
    );
    return "exhausted";
  }
  if (ledger.struckHolderKeys.includes(holderKey)) return "holder-already-struck";
  await store.logEntry(
    task.id,
    `${continuationHoldGateRerunLogMarker(gateId)} holder '${holderKey}' hold ${ledger.struckHolderKeys.length + 1} of`
    + ` ${MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS}: an active continuation holds this gate's slot and no lane is serving it`,
  );
  return "struck";
}

/**
 * Author the hold-ledger episode-reset marker for every gate being re-armed. Mirrors
 * `openVerdictlessGateRerunEpisode` for the same reason: the marker is written only by the restart
 * seam that DISCARDS the gate's verdict rows, and an empty `gateIds` writes nothing.
 */
export async function openContinuationHoldRerunEpisode(
  store: TaskStore,
  taskId: string,
  gateIds: Iterable<string>,
): Promise<string[]> {
  const opened: string[] = [];
  for (const gateId of gateIds) {
    await store.logEntry(
      taskId,
      `${continuationHoldGateEpisodeResetMarker(gateId)} continuation-hold budget reopened — an explicit`
      + ` operator restart opened a new ${MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS}-holder episode for this gate`,
    );
    opened.push(gateId);
  }
  return opened;
}

/**
 * The restart seam's scope filter: only gates whose hold ledger holds a line are re-armed. A card
 * with an untouched ledger gets no marker, so the one line a genuine re-arm costs is never
 * manufactured on the routine re-runs that pass through this route every day. A card whose durable
 * log cannot be read is left alone rather than re-armed on an invented boundary.
 */
export async function filterContinuationHoldLedgerGates(
  store: TaskStore,
  taskId: string,
  gateIds: string[],
): Promise<string[]> {
  if (gateIds.length === 0) return [];
  const readLog = createGateLogReader(store, taskId);
  const scoped: string[] = [];
  for (const gateId of gateIds) {
    try {
      const ledger = await readContinuationHoldLedger(store, taskId, gateId, readLog);
      if (ledger.struckHolderKeys.length > 0 || ledger.patienceLineCount > 0) scoped.push(gateId);
    } catch {
      continue;
    }
  }
  return scoped;
}

/*
FNXC:NoVerdictRerunBudget 2026-10-01-01:29 (RUFU-452):
The budget counts from the DURABLE row, never from the `task` projection the caller handed us. An
empty log is a PROJECTION, not an absence: every board read the recovery lanes run —
`listTasks({ slim: true })`, the modified-since prelude, and search — answers `log: []` for a card
whose durable log still holds every strike (`reads.ts` hydrates the activity log separately and
`slim` strips the entry, and a `logLimit: 0` read does the same to a full `getTask`). So the
original `Array.isArray(task.log) ? task.log : hydrate` arm was dead code on the engine's own hot
path: the array test passed, the store arm never ran, and the counter read zero strikes forever.
Measured 2026-09-30: RUFU-281 carried 11 markers, each written as `rerun 1 of 3` — a permanent
no-cap loop whose own log line claimed a cap, while the sibling RUFU-449 evidence (~72 failed
`code-review` items per card, 20-34 doomed continuations per hour for twelve hours) showed what an
uncapped verdict-less lane costs. `log: undefined` — the only shape the fallback was written for —
is not what production hands this lane, which is why the pre-fix test suite stayed green.

The read is one indexed durable read per seedable-gate evaluation on a cold recovery path, and it
is the same read the caller would have had to make to know the truth.

FNXC:NoVerdictRerunBudget 2026-10-01-01:52 (RUFU-452):
A REJECTED read is fail-closed: the error propagates instead of being swallowed to zero strikes,
so an unreadable durable row seeds nothing. Swallowing would be self-defeating here — the failure
mode this counter exists to bound is a lane that keeps re-seeding on false evidence of a fresh
budget, and a flaky read is exactly that false evidence. Every production caller already contains
the rejection: `project-engine.ts:3127` and the three self-healing park routes `.catch` the reroute
into a `no-unrun-gate` refusal, both `handle-graph-failure` routes catch it into an absent reroute,
and the no-verdict sweep wraps each card in its own try — so a throwing sink costs a skipped card
plus a warn line, never an unbounded seed and never a crashed sweep.

A MISSING row is a different fact, and its real-store shape is a THROW, not a `null`: the real
`getTask` raises `TaskNotFoundError` (and `TaskDeletedError` for a soft-deleted card), so an absent
card takes the rejection path above and seeds nothing — the safe direction for a card that no longer
exists. A `null` row is the fake/legacy-store shape and stays decision-neutral: it carries no
strikes, and the seed that follows has no card to seed, so it counts zero — the same value the
pre-fix `?.log ?? []` arm returned.

FNXC:NoVerdictRerunBudget 2026-10-02-09:10 (RUFU-452):
The durable source of truth is bounded, and the bound is stated rather than assumed. The task
activity log itself retains only its most recent `DEFAULT_TASK_ACTIVITY_LOG_ENTRY_LIMIT` (1,000)
entries — `logEntryImpl` splices the oldest entries off the front on every append
(`packages/core/src/task-store/audit-ops.ts`). This read deliberately passes no `activityLogLimit`
(that option exists for dashboard surfaces that page a capped log view and could only narrow what
the counter sees), so the count covers every strike still inside the retained window: a card whose
log churns past 1,000 entries after its strikes loses its oldest markers and can earn one further
re-run. That is a bounded degradation of the ceiling, not the failure this counter replaces — the
pre-fix projection read reset the count on EVERY pass (measured: 11 strikes all claiming
`rerun 1 of 3`), and a card that streams 1,000 log entries inside three passes is not the loop RUFU-452
was filed for. Closing the bound exactly needs a durable per-(task, gate) counter, i.e. new durable
state plus a migration, which the task's own "do not" list withholds; the operator's 2026-10-02
scope ruling on this card likewise keeps it to the verdictless class and routes the unbounded
`active-continuation` arm to RUFU-490.

`store.getTask` is safe here because it takes the NON-REENTRANT per-task advisory lock and no
caller of either reroute lane holds that lock — `withTaskLock` appears in the engine only in triage
and the agent-tool prompt writer.
*/
async function countVerdictlessGateRerunAttempts(
  store: TaskStore,
  task: Task,
  gateId: string,
  readLog?: GateLogReader,
): Promise<number> {
  // No `.catch`: a rejected read must not be mistaken for "no strikes" — see the FNXC note above.
  // The reader is memoised per pass, so the RUFU-490 hold ledger tallied later in the same lane
  // rides this SAME indexed durable read rather than adding a second one.
  const log: TaskLogEntry[] = await (readLog ?? createGateLogReader(store, task.id))();
  /*
  FNXC:VerdictlessRerunEpisode 2026-10-22-17:13: strikes are this episode's, not this card's lifetime.
  Scan backwards for the newest episode marker belonging to THIS gate and tally only what came after
  it; an episode opened for a different gate resets nothing here. The scan is shared with the
  continuation-hold ledger (`scanGateLogLines`) so all three markers cut their episode window the
  same way — two implementations of one boundary is how a budget starts disagreeing with itself.
  FNXC:ReviewContinuationStranding 2026-12-07-19:34 (RUFU-1294): the boundary set for THIS ledger is the
  operator marker plus the stranding owner's lane marker — the one automatic reopening cuts this
  ledger's window exactly where the operator restart does.
  */
  return scanGateLogLines(
    log,
    verdictlessGateRerunLogMarker(gateId),
    [verdictlessGateEpisodeResetMarker(gateId), reviewStrandingGateEpisodeResetMarker(gateId)],
  ).length;
}

/*
FNXC:VerdictlessFailedGate 2026-09-14-14:47 (RUFU-217, Step 5 / AC1):
The stall-deadlock park is the ONLY pause this lane may seed under, and only when the caller
explicitly passes `allowDeadlockPark` (the parked-card recovery route). Step 5 recovery seeds FIRST
and clears the park only after the seed lands, so the seed must run while the card is still
`paused:true, pausedReason:"in-review-stall-deadlock"` — a pause this lane itself is undoing, not
an operator hold. The pause REASON must name the deadlock park: any other automation pause, and
all operator holds (`userPaused`, `deletedAt`, `autoMerge:false`), remain hard `operator-held`
refusals, so every existing caller's behavior is byte-identical.

FNXC:UnrunGateStallParkAdmission 2026-11-19-20:04 (RUFU-641):
The pause half of this answer is the canonical `isEngineAuthoredInReviewStallPark`, not a comparison of
`pausedReason` alone - the same substitution `stale-content-review-reroute.ts` already makes. A reason match
whose `error` was replaced by a later, unrelated failure is no longer the pause this lane authored, and
lifting it would erase the operator's only view of the newer failure. `options.allowDeadlockPark === true`
stays the caller-intent half of the conjunction: the CALLER says it may undo an engine pause, the predicate
decides whether THIS row really is that pause. Before this note the lane carried a second, looser copy of
the rule while `classifyUnrunGatePark` vetoed every pause, and the two answers cancelled each other into an
unrecoverable card (see that function's note).
*/
/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
The exported seed entry keeps its exact name and signature; the evidence class is attached HERE, once,
by wrapping the ~15 inner return sites instead of editing each one. One computation, one enum, and no
inner guard can forget the key - a required key edited per-return-site is a required key some arm drops.
*/
export async function rerouteUnrunPreMergeGateToReview(
  store: TaskStore,
  task: Task,
  options: {
    requiredPreMergeStepIds: ReadonlySet<string>;
    mergeContent: MergeContentDescriptor;
    allowDeadlockPark?: boolean;
    expectedWorkflowSelection?: { workflowId: string; stepIds: string[] } | null;
    liveReviewerAttempt?: LiveReviewerAttemptReader;
    reseedLane?: GateReseedLane;
    reseedNow?: number;
  },
): Promise<UnrunPreMergeGateRerouteResult> {
  const result = await rerouteUnrunPreMergeGateToReviewImpl(store, task, options);
  const evidenceState = resolveUnrunGateEvidenceState(task, options.requiredPreMergeStepIds);
  // Object spread over the union distributes: each arm keeps its literal `rerouted` discriminant and the
  // result stays a valid member of the discriminated union. The impl's annotated base type (a distributive
  // Omit of the declared union) is what keeps the discriminants intact for the spread.
  return { ...result, evidenceState };
}

/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
Distributive Omit: applies the removal to EACH union member instead of collapsing the union to one
object type, so the `rerouted` discriminant survives. A plain `Omit` on the union erases it and the
wrapper's narrowing spread stops typechecking.
*/
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The inner seed result before the wrapper attaches the evidence class. */
type UnrunPreMergeGateRerouteBase = DistributiveOmit<UnrunPreMergeGateRerouteResult, "evidenceState">;

/**
 * Which evidence class the card's required gates resolve to. Wiped requires the validated witness to
 * name a REQUIRED gate that answers `missing`; everything else is the never-ran default. Reporting only:
 * the caller's admission, guard chain and budgets are decided by the inner function, byte-for-byte.
 */
function resolveUnrunGateEvidenceState(task: Task, requiredPreMergeStepIds: ReadonlySet<string>): UnrunGateEvidenceState {
  return findGateEvidenceWipedRequiredStepIds(task, { requiredPreMergeStepIds }).length > 0
    ? "evidence-wiped"
    : "never-ran";
}

async function rerouteUnrunPreMergeGateToReviewImpl(
  store: TaskStore,
  task: Task,
  options: {
    requiredPreMergeStepIds: ReadonlySet<string>;
    mergeContent: MergeContentDescriptor;
    allowDeadlockPark?: boolean;
    expectedWorkflowSelection?: { workflowId: string; stepIds: string[] } | null;
    /*
    FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
    Test/alternate-store seam for the live-attempt guard. The default reads the reviewer run ledger itself;
    `undefined` from a reader means "the ledger could not be read" and leaves the guard inert for the pass
    (the rolling budget stays the bound), which is the honest third state — see `LiveReviewerAttemptReader`.
    */
    liveReviewerAttempt?: LiveReviewerAttemptReader;
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    Which lane the register should name as having recorded the charge. Evidence for the reader only — never a
    decision input, and never a per-lane budget: every value pays the SAME ceiling.
    */
    reseedLane?: GateReseedLane;
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    Test seam for the absolute ceiling's clock, mirroring `now`'s role in the RUFU-588 bound. Not a knob for
    production callers: every production call site leaves it unset.
    */
    reseedNow?: number;
  },
): Promise<UnrunPreMergeGateRerouteBase> {
  const { mergeContent, requiredPreMergeStepIds, expectedWorkflowSelection } = options;
  const reseedLane: GateReseedLane = options.reseedLane ?? "seed-seam";
  if (mergeContent.kind !== "singular" || task.workspaceWorktrees !== undefined) return { rerouted: false, reason: "not-singular" };
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  This lane's OWN park is not an operator hold, and it is checked before the hold guard so the refusal the
  caller records names the state that is actually true. While it stands the lane seeds nothing: no re-seed, no
  reviewer dispatch, no merge — and the card keeps refusing at the door because the missing gate row is
  untouched. An operator Retry clears the pause and the register together (`buildAutoPauseClearPatch` +
  `buildManualRetryResetPatch`).
  */
  if (task.paused === true && task.pausedReason === MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON) {
    return { rerouted: false, reason: "reroute-budget-parked" };
  }
  const deadlockParkAdmissible =
    options.allowDeadlockPark === true
    && isEngineAuthoredInReviewStallPark(task);
  if (task.userPaused || task.deletedAt || task.autoMerge === false || (task.paused && !deadlockParkAdmissible)) {
    return { rerouted: false, reason: "operator-held" };
  }
  /*
  FNXC:AlreadyLandedSeedRefusal 2026-11-23-02:55 (RUFU-851): FN-9442 guard, lost in merge `4d7efff3bb`.
  FN-9442 wrote this once, in the `seedPreMergeReviewIfIdle` helper both lanes shared. RUFU-217 later gave
  this lane its own inlined guard chain, so the restored check has to sit in both chains or the unrun lane
  keeps seeding cards whose merge is already confirmed. Same reasoning as the verdict-less lane: a landed
  card has nothing left for a pre-merge gate to decide.
  */
  if (task.mergeDetails?.mergeConfirmed) return { rerouted: false, reason: "already-landed" };
  /*
  FNXC:PlanReviewTerminalCloseSeedRefusal 2026-12-12-08:05 (RUFU-1026):
  A card whose latest Plan Review evidence is an ACCEPTED terminal close has already decided implementation
  must not proceed, so this lane refuses it before any classification, budget read, or seed - mirroring the
  merge door's RUFU-1097 consumption of the SAME core identity (`acceptedTerminalPlanReviewClose`), never a
  second opinion or a re-derived row shape. The guard reads the same task input `evaluatePreMergeApprovals`
  consumes; on a slim row that lacks `workflowStepResults` the identity resolves `undefined` and the lane
  proceeds to the durable-register budget (bounded either way) - no second read path is added here.
  */
  if (acceptedTerminalPlanReviewClose(task.workflowStepResults)) return { rerouted: false, reason: "plan-review-terminal-no-op" };
  if (requiredPreMergeStepIds.size === 0) return { rerouted: false, reason: "no-unrun-gate" };

  /*
  FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC2):
  Seedable = `missing` (FN-9243) ∪ `verdictLessFailed` (RUFU-217) ∪ `owedVerdictSkip` (RUFU-1212). The
  class of the EARLIEST seedable gate in IR order decides which per-gate marker budget additionally applies:
  a verdict-less target also leaves the `[verdictless-gate-rerun]` strike line that `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS`
  tallies, because a gate that crashes identically forever must leave room for the operator. That marker is
  now an AUTHORITY inside one shared absolute ceiling rather than the ceiling itself — every seedable class
  pays `MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS` (RUFU-958) and every accepted seed additionally charges the
  rolling per-card re-route register (RUFU-588).

  FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958): the sentence above used to read "so only they
  consume MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS", and the code enforced it — the count was computed behind
  `targetClass === "verdictless"`, so a `missing` gate was charged hard-zero and its ceiling was never
  consulted. A gate with ZERO result rows is by definition `missing`, which is the class that re-seeded 122
  times in one day on the card this spec came from. Keeping the marker claim and dropping the exclusivity is
  the fix; the marker budget's own semantics are unchanged.

  FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212):
  The third arm is the row that proved nothing: `skipped`, no verdict, no `bypassedBy`, no honest
  `notRunReason`, no archive stamp — RUFU-657's `isVerdictLessSkippedOwedVerdictRow`, surfaced on the
  approval as `owedVerdictSkip`. RUFU-657 named that shape for the merge door, the stall classifier and the
  bypass target but deliberately left the seed lane out, so the class was jointly recognised and jointly
  unactionable: measured 2026-12-02, RUFU-641 (7 commits ahead) and RUFU-947 (5 ahead) had been refusing
  for 2 and 9 days with the merge blocker `(gate 'code-review')` and no claimant, and the one lever the
  platform offered was FN-7720's waiver — which would have landed unreviewed content. Re-running the gate
  asks for the real verdict instead, which is why this arm joins `missing` in the charged (not unbudgeted)
  branch: an ownerless row that keeps dying as `skipped` must still reach a stop.

  FNXC:UnreportedDispatchBudget 2026-12-01-01:23 (RUFU-1258): the Seedable paragraph above used to end
  "missing targets keep the unbudgeted idle-only semantics". That is no longer true and keeping it would
  contradict the header block of this file: a `missing` target is now bounded by EVIDENCE through
  `MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES`, counted from this module's own dead re-seeded dispatches rather
  than from a rerun marker. What survives of the original sentence is only the marker claim — a `missing` gate
  still spends no verdict-less rerun marker, because it has no verdict to be without.
  */
  const seedable = new Map<string, "missing" | "verdictless" | "owed-verdict-skip">();
  for (const approval of evaluatePreMergeApprovals(task, { requiredPreMergeStepIds, mergeContent })) {
    if (approval.state === "missing") seedable.set(approval.workflowStepId, "missing");
    else if (approval.verdictLessFailed === true) seedable.set(approval.workflowStepId, "verdictless");
    else if (approval.owedVerdictSkip === true) seedable.set(approval.workflowStepId, "owed-verdict-skip");
  }
  if (seedable.size === 0) return { rerouted: false, reason: "no-unrun-gate" };

  const ir = await resolveWorkflowIrForTask(store, task.id);
  const node = ir.nodes.find((candidate) => requiredPreMergeStepIds.has(candidate.id) && seedable.has(candidate.id));
  if (!node) return { rerouted: false, reason: "no-review-route" };

  const targetClass = seedable.get(node.id)!;
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  ONE memoised durable row read now serves all three registers this pass may tally: RUFU-452's verdictless
  budget, RUFU-490's continuation-hold ledger (both via the log projection), and this lane's own re-route
  register in `sourceMetadata`. Before this card the pass performed zero durable reads on the `missing`-class
  happy path and one on the verdictless path; it now performs exactly one, never one-per-ledger.
  */
  const readRow = createGateRowReader(store, task.id);
  const readLog = gateLogReaderFrom(readRow);
  const now = Date.now();
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  GUARD — a live reviewer attempt owns the slot. Asked before any budget is consulted, because an in-flight
  review is not a loop: it writes nothing, charges nothing, and parks nothing. The ledger's live slot is one
  unfinished row per card (partial unique index `task_reviewer_runs_live_unique`), so a live row is proof that
  opening another would be impossible anyway — what withholding the seed saves is the doomed continuation, the
  dispatch attempt, and the merge-cycle cost of each. Measured 2026-11-29: RUFU-588 opened reviewer attempts at
  21:11:06, 21:13:40 and 21:15:57Z with a re-route row between each pair.

  FNXC:MergeRerouteBoundLeaseLiveness 2026-12-08-18:18 (RUFU-1411):
  "live" here is lease-aware: `isLiveReviewerAttempt` also requires the row's own lease to still defend it
  (the shared `isReviewerRunLeaseDefended` predicate the reaper uses), so a phantom row with an expired lease
  and no session no longer withholds the seed forever. Measured 2026-12-08 on RUFU-402: the old three-column
  read withheld re-seed for ~3 h until an operator bypass.
  */
  const liveAttempt = await (options.liveReviewerAttempt ?? ((taskId: string) => readLiveReviewerAttempt(store, taskId)))(task.id);
  if (isLiveReviewerAttempt(liveAttempt)) {
    return { rerouted: false, reason: "reviewer-attempt-live", nodeId: node.id, workflowStepId: node.id };
  }
  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
  GUARD — the absolute per-(card, gate) ceiling, now asked for EVERY seedable class. This is the defect this
  card exists for: the guard below used to read

    const rerunAttempts = targetClass === "verdictless" ? await countVerdictlessGateRerunAttempts(...) : 0;
    if (targetClass === "verdictless" && rerunAttempts >= MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS) { … }

  so a `missing` gate was charged hard-zero and its ceiling was never consulted — while a gate with ZERO
  result rows is by definition `missing`, which is precisely the class that looped 122 times in a day on the
  card this spec came from. The verdict-less tally is kept as an AUTHORITY inside the shared verdict rather
  than replaced, so the shipped ceiling still bites for a card this module has never written.

  The `reviewer-attempt-live` guard above stays in front of this one and burns nothing: an in-flight review
  is not a loop, so it must not spend a budget it never used (RUFU-588's discipline, unchanged).
  */
  const legacyRerunAttempts = targetClass === "verdictless"
    ? await countVerdictlessGateRerunAttempts(store, task, node.id, readLog)
    : 0;
  const reseedBudget = await evaluateGateReseedBudget({
    readRow,
    taskId: task.id,
    gateId: node.id,
    markers: gateReseedMarkerVocabulary(node.id),
    legacyVerdictlessStrikes: legacyRerunAttempts,
  });
  if (reseedBudget.exhausted) {
    return {
      rerouted: false,
      reason: "rerun-budget-exhausted",
      nodeId: node.id,
      workflowStepId: node.id,
      reseedAttempts: reseedBudget.attempts,
    };
  }
  /*
  The ordinal this pass holds in the gate's budget. Derived from the SHARED authority rather than from the
  register alone, so a card whose earlier attempts live only in the legacy log ledger continues to read the
  numbers the shipped marker wrote — `(rerun N of 3)` keeps its meaning across the change.
  */
  const reseedPassAttempt = reseedBudget.attempts + 1;

  const items = await store.listWorkflowWorkItemsForTask(task.id);
  /*
  FNXC:ContinuationHoldBudget 2026-11-11-09:52 (RUFU-490):
  The arm RUFU-452's own scope ruling routed here is charged only on a holder that is provably
  UNSERVED. An owned holder — the legitimate transient where the executor's own execute row is due and
  the task-wide idle check therefore refuses — returns `active-continuation` exactly as it always has
  and writes NOTHING, so the healthy steady state stays silent forever. Only an unowned holder
  consults the ledger, and once that ledger is spent the exhaustion refusal is returned BEFORE the
  fenced write: a fourth doomed optimistic-concurrency write is work the engine should not do. A
  ledger read that rejects propagates rather than defaulting to zero charges, because charging on a
  ledger the engine could not read is the same false-evidence failure RUFU-452 refuses to seed on.
  */
  const holder = resolveContinuationHoldHolder(items, node.id);
  const holdLedger = holder && classifyContinuationHolderOwnership(holder, now) === "unowned"
    ? await readContinuationHoldLedger(store, task.id, node.id, readLog)
    : null;
  if (holder && holdLedger && holdLedger.struckHolderKeys.length >= MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS) {
    await recordContinuationHoldRefusal(store, task, node.id, holder, holdLedger, now);
    return { rerouted: false, reason: "continuation-hold-budget-exhausted", nodeId: node.id, workflowStepId: node.id };
  }
  /*
  FNXC:ContinuationHoldBudget 2026-11-11-10:36 (RUFU-490):
  The identical abandoned holder already holds its strike, so the seed is not attempted again this
  episode. The refusal the caller sees is the same transient `active-continuation` it always saw — this
  clause changes only that the doomed optimistic-concurrency write is skipped, which is the per-pass
  attempt the filed symptom measured.
  */
  if (holder && holdLedger && continuationHoldHolderAlreadyStruck(holder, holdLedger)) {
    return { rerouted: false, reason: "active-continuation", nodeId: node.id, workflowStepId: node.id };
  }
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  GUARD — the rolling per-card re-route budget, asked at the moment the lane is about to install a continuation
  (that install IS the loop step). Read from the DURABLE row through the same single reader (RUFU-452's posture:
  the projection is not evidence), un-caught, so an unreadable register costs this pass a seed rather than buying
  an unbudgeted one. Spent budget → the park, authored once under a fence, then the refusal. No column move, no
  status write, no `moveTask`: the card stays in the lane it stands in and keeps refusing at the merge door.
  */
  const rerouteBudget = evaluateMergeGateRerouteBudget(readMergeGateRerouteEpisode(await readRow()), now);
  if (rerouteBudget.spent) {
    await parkMergeGateRerouteBudget({
      store,
      task,
      gateId: node.id,
      rerouteCount: rerouteBudget.countInWindow,
      windowMinutes: Math.round(MERGE_GATE_REROUTE_WINDOW_MS / 60_000),
      now,
    });
    return { rerouted: false, reason: "reroute-budget-parked", nodeId: node.id, workflowStepId: node.id };
  }
  /*
  FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258):
  GUARD — the per-gate EVIDENCE bound, asked at the same moment the lane is about to install a continuation.
  It sits AFTER RUFU-588's rate guard on purpose: a hot loop (3 accepted seeds inside 15 minutes) deserves the
  park, which pauses the card, releases its capacity and is lifted by Retry, while this guard exists for the
  slow shape the window cannot see (one dead dispatch every ~13 minutes). The report instant is taken from the
  SAME projection the `missing` / `verdictLessFailed` classification was computed from, so a gate that answered
  at all answers for the charge too, and a `missing` gate reports `0` because "missing" is itself the proof
  that no report exists.

  The operator-Restart floor is read LAZILY, only once the unfiltered row count already reaches the bound, so a
  healthy card pays nothing for a guard that will not fire. The read itself is free even then: `readLog` is the
  memoised projection of the one durable row RUFU-588's register read already fetched, which is what keeps
  `continuation-hold-rerun-budget.test.ts`'s one-read-per-pass claim at exactly one. No `.catch`: an unreadable
  ledger costs this pass a seed, never an unbudgeted one — the same fail-closed posture as both marker budgets.
  */
  const reportTimeMs = preMergeGateReportInstantMs(task.workflowStepResults, node.id);
  let unreportedDispatches = countUnreportedPreMergeGateDispatches(items, task.id, node.id, reportTimeMs);
  if (unreportedDispatches >= MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES) {
    unreportedDispatches = countUnreportedPreMergeGateDispatches(
      items, task.id, node.id, reportTimeMs, operatorRestartEpisodeFloorMs(await readLog()),
    );
  }
  if (unreportedDispatches >= MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES) {
    return {
      rerouted: false,
      reason: "unreported-dispatch-budget-exhausted",
      nodeId: node.id,
      workflowStepId: node.id,
      unreportedDispatches,
    };
  }
  const result = await store.seedWorkspaceCodeReviewContinuationIfIdle({
    taskId: task.id,
    nodeId: node.id,
    kind: "task",
    state: "runnable",
    runId: `${task.id}:unrun-pre-merge-gate-reseed:${node.id}:${items.length}`,
    stableWorkflowRunId: `${task.id}:${ir.name}`,
    continuationSequence: items.length,
    sourceColumn: task.column,
    targetColumn: clampReviewGateEntry(ir, node, task.column).toColumn ?? task.column,
    irHash: computeWorkflowIrPin(ir, node.id).irHash,
    expectedWorkflowSelection,
    // FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): lease-aware idleness — a
    // proven-dead lease stops refusing this reseed and is retired by the seed in its own transaction.
  }, { claimLiveness: workItemClaimOccupancyWindows() });
  /*
  FNXC:PreMergeGateRecovery 2026-09-22-10:10 (#sync-0922 merge resolution, upstream FN-9353):
  Upstream fences this seed to the workflow selection that named the missing gate; a changed
  selection leaves the existing park in place for reclassification instead of seeding a node from an
  unrelated workflow. The fence is additive to FN-9243: the missing/verdict-less seedable set, the
  RUFU-217 rerun budget, and the deadlock-park admission flag all keep their own semantics.
  */
  if (!result.seeded) {
    if (result.reason === "workflow-selection-changed") {
      return { rerouted: false, reason: "workflow-selection-changed", nodeId: node.id, workflowStepId: node.id };
    }
    // A continuation appeared between the check and the seed; the next pass re-evaluates, and the
    // seed is still attempted every pass exactly as it was before this ledger existed. The recorder
    // writes at most one new strike line for a provably-abandoned holder, and nothing otherwise.
    if (holder && holdLedger) {
      await recordContinuationHoldRefusal(store, task, node.id, holder, holdLedger, now);
    }
    return {
      rerouted: false,
      reason: "active-continuation",
      nodeId: node.id,
      workflowStepId: node.id,
    };
  }
  if (targetClass === "verdictless") {
    // The marker is the durable budget counter; write it only AFTER the seed actually landed.
    await store.logEntry(
      task.id,
      `${verdictlessGateRerunLogMarker(node.id)} verdict-less failure, re-seeded in place for a fresh run`
        + ` (rerun ${reseedPassAttempt} of ${MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS})`,
    );
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    The legacy marker line above stays byte-identical and is counted as one AUTHORITY; the register below is
    the authority both seedable classes pay. No third line per seed is written here or in the `missing` arm —
    see the core module's cross-lane paragraph for why the register carries the sharing.
    */
    await chargeGateReseedSeed({ store, taskId: task.id, gateId: node.id, lane: reseedLane, now: options.reseedNow ?? now });
    await recordMergeGateRerouteSeed(store, task.id, node.id, now);
    return {
      rerouted: true,
      reason: "verdictless-seeded",
      nodeId: node.id,
      workflowStepId: node.id,
      reseedAttempt: reseedPassAttempt,
    };
  }
  /*
  FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
  The `missing` class is the shape RUFU-588 looped on: FN-9243 shipped it deliberately unbudgeted, and an
  unbudgeted idle-only seed is not a bound. The charge lands only after the seed landed, so a refused seed never
  spends the budget — and this is the write that gives the class a stopping condition.

  FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212):
  The owed-verdict `skipped` class takes this same charged branch and reports its own reason so the caller's
  History line names the shape it re-ran.

  FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641 review round 11, finding F1):
  An earlier revision of this note claimed the class needed no marker "because its row IS its own ledger through
  `countOwedVerdictRequiredGateAttempts`". That claim was false and the review measured it: that ledger grows
  only from `priorAttempts`, which is written at one site (core's stale-callback waiver) while the seed lane is
  forbidden from rewriting a gate result row at all. The register below is therefore a budget this class must
  pay, and core's stall classifier now reads it (`countMergeGateReroutesInWindow`) so its `rerun-exhausted`
  sentence -- the operator's bypass as the remaining remedy -- can actually be reached. Do not add a second
  counter here; the ledger lives with the register.

  FNXC:OwedVerdictSkipExhaustion 2026-12-02-13:16 (RUFU-641 round 12, measured correction to "this class is
  defined by not carrying" that waiver carrier):
  That clause was wrong and it is what made the register look like the class's ONLY budget. The owed-verdict
  predicate does not exclude `automatedStaleCallbackWaiver` (core's `isVerdictLessSkippedOwedVerdictRow` says so
  in its own note), so a row the waiver lane wrote stays in this class WITH its priors. Measured 2026-12-02T13:14Z:
  RUFU-641's `code-review` row carries the carrier plus two verdict-less `failed` priors, so the row ledger
  answers 3 -- at the limit -- and the badge arrives from the row; RUFU-947's single prior answers 2 and stays
  armed. The register is what bounds the waiver-LESS half of the class, where the row has no history to read.
  Both ledgers stay, and they bind different populations.
  */
  await recordMergeGateRerouteSeed(store, task.id, node.id, now);
  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
  The `missing` and owed-verdict-`skipped` classes pay the absolute ceiling here. Until this line they paid
  no count-based bound at any seam: RUFU-588's register bounds them by RATE inside a rolling window, and a
  gate re-seeded every ~16 minutes never accumulates three seeds in one window, so its loop was unbounded.
  Charged only after the seed landed, exactly like the verdict-less marker, so a refused seed never spends
  the budget — `active-continuation`, `continuation-hold-budget-exhausted`, `operator-held`, `no-unrun-gate`,
  `not-singular`, `workflow-selection-changed`, `reviewer-attempt-live` and a throwing seed all burn zero.
  */
  await chargeGateReseedSeed({ store, taskId: task.id, gateId: node.id, lane: reseedLane, now: options.reseedNow ?? now });
  return {
    rerouted: true,
    reason: targetClass === "owed-verdict-skip" ? "owed-verdict-skip-seeded" : "seeded",
    nodeId: node.id,
    workflowStepId: node.id,
    reseedAttempt: reseedPassAttempt,
  };
}


/*
FNXC:SyncMerge0924 2026-09-24-06:40 (merge origin/main 67c7d80531 → main):
Upstream FN-9373 adds a human/queue-triggered no-verdict recovery alongside this line's RUFU-217
auto-reseed lane. Their refactor rewrote `rerouteUnrunPreMergeGateToReview` (which this line owns
with the verdict-less seedable union, persistent rerun budget, and deadlock-park admission), so the
line's version stays authoritative; upstream's distinct no-verdict exports are appended verbatim
because ProjectEngine.rerouteFailedNoVerdictPreMergeReview, the engine barrel, CLI mocks, and the
retry route call them.
*/
export type FailedNoVerdictPreMergeGateRerouteReason =
  | "seeded"
  | "active-continuation"
  // RUFU-490: see `UnrunPreMergeGateRerouteReason` — same holder, same re-derivation, same reason
  // for a distinct value.
  | "continuation-hold-budget-exhausted"
  | "rerun-budget-exhausted"
  /*
  FNXC:UnreportedDispatchBudget 2026-11-30-23:48 (RUFU-1258):
  Declared in this union for vocabulary parity, NOT because this lane returns it: the charge's ENFORCEMENT sits
  on the unrun lane only, while its DEBT is shared across both lanes (both re-seed provenances feed one budget,
  the same 3-total-not-3+3 rule RUFU-449 set). A consumer that switches on both lanes' refusals therefore sees
  one vocabulary rather than two, and this value is a charge refusal, never a holder refusal.
  */
  | "unreported-dispatch-budget-exhausted"
  | "no-failed-no-verdict-gate"
  | "no-review-route"
  | "not-singular"
  | "operator-held"
  // RUFU-851: same restored guard, same reason value — see `UnrunPreMergeGateRerouteReason`.
  | "already-landed"
  | "workflow-selection-changed";

/** Only the engine-owned unrun-gate park may be automatically released. */

type ReseedOptions = {
  requiredPreMergeStepIds: ReadonlySet<string>;
  mergeContent: MergeContentDescriptor;
  expectedWorkflowSelection?: { workflowId: string; stepIds: string[] } | null;
  /** FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958): register evidence only, never a per-lane budget. */
  reseedLane?: GateReseedLane;
};

type ReseedResult<Reason extends string> = {
  rerouted: boolean;
  reason: Reason;
  nodeId?: string;
  workflowStepId?: string;
  /** FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958): the ordinal this pass holds in the gate's budget. */
  reseedAttempt?: number;
  /** FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958): the exhausted count behind a `rerun-budget-exhausted` refusal. */
  reseedAttempts?: number;
};

async function seedPreMergeReviewIfIdle<Reason extends "no-unrun-gate" | "no-failed-no-verdict-gate">(
  store: TaskStore,
  task: Task,
  options: ReseedOptions,
  candidateStepIds: ReadonlySet<string>,
  noCandidateReason: Reason,
  runKind: "unrun-pre-merge-gate" | "failed-no-verdict-pre-merge-gate",
): Promise<ReseedResult<"seeded" | "active-continuation" | "continuation-hold-budget-exhausted" | "rerun-budget-exhausted" | Reason | "no-review-route" | "not-singular" | "operator-held" | "already-landed" | "workflow-selection-changed">> {
  const { requiredPreMergeStepIds, expectedWorkflowSelection } = options;
  /*
  FNXC:NoVerdictWorkspaceSeed 2026-09-28-09:15 (RUFU-391):
  This seed is CONTENT-FREE — it reads `requiredPreMergeStepIds` and the card's own step results, and
  inserts an idle continuation on the review node. It never compares a fingerprint, so the singular
  content descriptor it used to demand was not evidence for anything it did; it only made every
  workspace card ineligible. Measured: the saneca board's 26 parked `in-review` cards each have a
  `code-review` row `failed` with NO verdict (a lost dispatch, not a rejection), and this one guard
  — plus the pause guard below — is what kept the producing lane from ever re-running that gate.
  Approving anything is still impossible from here: the workspace merge door requires
  `repositoryScope.reviewEvidence` per in-scope repository, so the re-run must actually produce
  current per-repo proof.
  */
  /*
  FNXC:NoVerdictStallParkAdmission 2026-09-28-09:15 (RUFU-391):
  The engine's OWN in-review stall-deadlock park is not an operator stop, and it is self-sustaining
  here: the stall classifier exempts paused cards, so the park can never lift itself, while the
  no-verdict recovery that would produce the missing verdict refused `task.paused` blanket. Same
  conjunction `recoverStallPark` (workspace partial land) already uses, and the same invariant
  RUFU-380 encodes for the dispatch sweep: the pause REASON must name the deadlock park, the error
  must still be the park's own sentence (a later unrelated failure is not this class), and
  `userPaused` / every other named pause stays a hard `operator-held` refusal.
  */
  const engineStallPark = isEngineAuthoredInReviewStallPark(task);
  if ((task.paused && !engineStallPark) || task.userPaused || task.deletedAt || task.autoMerge === false) {
    return { rerouted: false, reason: "operator-held" };
  }
  /*
  FNXC:AlreadyLandedSeedRefusal 2026-11-23-02:55 (RUFU-851): FN-9442 guard, lost in merge `4d7efff3bb`.
  A confirmed landing is a terminal fact about the card, not a review state: seeding a gate behind it
  spends a real reviewer run on work that is already delivered, and the review would then judge content
  the default branch has already moved past. Checked before the candidate scan so a landed card spends
  no IR read and no durable budget read either.
  */
  if (task.mergeDetails?.mergeConfirmed) return { rerouted: false, reason: "already-landed" };
  if (requiredPreMergeStepIds.size === 0 || candidateStepIds.size === 0) return { rerouted: false, reason: noCandidateReason };

  const ir = await resolveWorkflowIrForTask(store, task.id);
  const node = ir.nodes.find((candidate) => requiredPreMergeStepIds.has(candidate.id) && candidateStepIds.has(candidate.id));
  if (!node) return { rerouted: false, reason: "no-review-route" };

  /*
  FNXC:NoVerdictRerunBudget 2026-09-30-14:34 (RUFU-449):
  This lane had no attempt counter at all, while the unrun-gate lane above has enforced
  `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` since RUFU-217. Measured on saneca 2026-09-30: 19 `in-review`
  cards carried ~72 FAILED `code-review` items each, at 20-34 new doomed continuations per hour for
  twelve straight hours, because a seeded review that dies before session start leaves the gate exactly
  as it was — `failed` with no verdict — so the recovery re-seeded it forever. The `:${items.length}`
  suffix in the run id is an item count masquerading as an attempt count; it read 82 while the real cap
  was never consulted. The seed now consumes the SAME durable per-(task, gate) marker budget as the
  unrun lane, deliberately shared: total re-runs of one crashing gate are bounded across both lanes, not
  3 + 3. The counter accrues only when a seed actually lands, and the marker text names the lane, so the
  task log shows `rerun N of 3` instead of silence while the board shows an idle card.

  FNXC:VerdictlessRerunEpisode 2026-10-22-17:13:
  "Total" now means total within the current episode. Both lanes read the one counter, so an operator
  restart that opens a new episode re-arms BOTH of them together — the deliberate alternative to RUFU-452's
  own note routing this arm to a separate card, and the only shape that keeps `project-engine.ts`'s
  "an operator click intentionally outranks the automatic budget" true without letting any automatic
  lane open an episode for itself.
  */
  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
  The row reader replaces this lane's log-only reader, exactly as RUFU-588 did in the unrun lane: the log
  projection is derived from the SAME single durable read, so the absolute ceiling's register costs no extra
  query (`readGateLogLedger` and `createGateRowReader` are both one memoised `getTask`). Un-caught for the
  reasons RUFU-452 states: a rejected read costs this pass a seed, never an unbudgeted one.
  */
  const readRow = createGateRowReader(store, task.id);
  const readLog = gateLogReaderFrom(readRow);
  const now = Date.now();
  const legacyRerunAttempts = await countVerdictlessGateRerunAttempts(store, task, node.id, readLog);
  /*
  FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
  The second of the two seams the spec named. This lane's refusals already terminate, so it needed the shared
  ceiling for a different reason than the unrun lane: it writes the SAME legacy marker, and if only one lane
  paid the absolute budget a card could take 3 seeds from each. One counter, both lanes — the deliberate
  alternative to 3 + 3 that FNXC:NoVerdictRerunBudget already chose for the marker budget.
  */
  const reseedBudget = await evaluateGateReseedBudget({
    readRow,
    taskId: task.id,
    gateId: node.id,
    markers: gateReseedMarkerVocabulary(node.id),
    legacyVerdictlessStrikes: legacyRerunAttempts,
  });
  if (reseedBudget.exhausted) {
    return {
      rerouted: false,
      reason: "rerun-budget-exhausted",
      nodeId: node.id,
      workflowStepId: node.id,
      reseedAttempts: reseedBudget.attempts,
    };
  }
  const reseedPassAttempt = reseedBudget.attempts + 1;

  const items = await store.listWorkflowWorkItemsForTask(task.id);
  /*
  FNXC:ContinuationHoldBudget 2026-11-11-09:52 (RUFU-490):
  The shared-budget sibling lane gets the same bounded hold ledger for the same reason: this is the
  arm that re-seeds a gate whose previous run died before it ever authored a verdict, and a card can
  sit here with the review slot held by an abandoned continuation. An owned holder still returns
  `active-continuation` writing nothing; the budget below is RUFU-449's RE-RUN budget and stays
  independent of the hold ledger, which counts holders rather than runs.
  */
  const holder = resolveContinuationHoldHolder(items, node.id);
  const holdLedger = holder && classifyContinuationHolderOwnership(holder, now) === "unowned"
    ? await readContinuationHoldLedger(store, task.id, node.id, readLog)
    : null;
  if (holder && holdLedger && holdLedger.struckHolderKeys.length >= MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS) {
    await recordContinuationHoldRefusal(store, task, node.id, holder, holdLedger, now);
    return { rerouted: false, reason: "continuation-hold-budget-exhausted", nodeId: node.id, workflowStepId: node.id };
  }
  // Same already-struck skip as the unrun lane: one doomed write per abandoned holder, not one per pass.
  if (holder && holdLedger && continuationHoldHolderAlreadyStruck(holder, holdLedger)) {
    return { rerouted: false, reason: "active-continuation", nodeId: node.id, workflowStepId: node.id };
  }
  const result = await store.seedWorkspaceCodeReviewContinuationIfIdle({
    taskId: task.id,
    nodeId: node.id,
    kind: "task",
    state: "runnable",
    runId: `${task.id}:${runKind}-reseed:${node.id}:${items.length}`,
    stableWorkflowRunId: `${task.id}:${ir.name}`,
    continuationSequence: items.length,
    sourceColumn: task.column,
    targetColumn: node.column ?? task.column,
    irHash: computeWorkflowIrPin(ir, node.id).irHash,
    expectedWorkflowSelection,
    // FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): lease-aware idleness — same
    // option as the unrun lane above, so no reseed lane is refused by a claim nobody is defending.
  }, { claimLiveness: workItemClaimOccupancyWindows() });
  if (result.seeded) {
    // Durable budget marker, written only AFTER the seed landed, exactly as the unrun lane does.
    await store.logEntry(
      task.id,
      `${verdictlessGateRerunLogMarker(node.id)} ${runKind}, re-seeded in place for a fresh run`
        + ` (rerun ${reseedPassAttempt} of ${MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS})`,
    );
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
    No extra marker line in this lane either: the register below is the shared cross-lane authority, and the
    legacy marker line above keeps its exact text so the shipped tally keeps reading it.
    */
    await chargeGateReseedSeed({
      store,
      taskId: task.id,
      gateId: node.id,
      lane: options.reseedLane ?? "seed-seam",
    });
    return { rerouted: true, reason: "seeded", nodeId: node.id, workflowStepId: node.id, reseedAttempt: reseedPassAttempt };
  }
  if (result.reason === "workflow-selection-changed") {
    return { rerouted: false, reason: "workflow-selection-changed", nodeId: node.id, workflowStepId: node.id };
  }
  // Same blocked-arm discipline as the unrun lane: one strike per distinct abandoned holder, never
  // two lines for one holder, and nothing at all for an owned one.
  if (holder && holdLedger) {
    await recordContinuationHoldRefusal(store, task, node.id, holder, holdLedger, now);
  }
  return {
    rerouted: false,
    reason: "active-continuation",
    nodeId: node.id,
    workflowStepId: node.id,
  };
}

export function isFailedNoVerdictPreMergeReviewResult(
  result: WorkflowStepResult,
  requiredPreMergeStepIds: ReadonlySet<string>,
): boolean {
  return (result.phase ?? "pre-merge") === "pre-merge"
    && result.status === "failed"
    && result.verdict === undefined
    && !isUnavailablePlanLockResult(result)
    && !hasExhaustedNoVerdictRecovery(result)
    && requiredPreMergeStepIds.has(result.workflowStepId);
}

/*
FNXC:ReviewRecovery 2026-11-23-02:55 (RUFU-851, restoring FN-9442 `7f111ff3fe`):
Two exclusions FN-9442 put on the verdict-less candidate set, dropped by merge `4d7efff3bb` while the
tests pinning them survived on `main`. Both are refusals to spend another reviewer run on evidence that
cannot change:
- `isUnavailablePlanLockResult` — a deterministic spec-lock rejection is not a lost dispatch. Re-running
  it re-produces the same parser refusal, so the diagnostic itself is the proof that a retry is futile.
- `hasExhaustedNoVerdictRecovery` — three prior deaths of the SAME recorded review input and commit are a
  crash, not bad luck. Counted from the durable result's own history so an engine restart cannot reset it.
These are the row-shaped bound; `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` is the marker-shaped one. They are
complementary, not duplicates: the marker budget counts per (card, gate) within an episode and is re-armed
by an operator restart, while this one is per recorded review INPUT and survives any restart.
*/
export function isUnavailablePlanLockResult(result: Pick<WorkflowStepResult, "output" | "notes">): boolean {
  return [result.output, result.notes].some((text) => text?.startsWith(PLAN_LOCK_UNAVAILABLE_DIAGNOSTIC));
}

export function hasExhaustedNoVerdictRecovery(result: WorkflowStepResult): boolean {
  if (result.status !== "failed" || result.verdict !== undefined) return false;
  const previous = (result.priorAttempts ?? []).filter((entry) => !entry.supersededAt && !entry.remediationArchivedAt
    && entry.reviewInputFingerprint === result.reviewInputFingerprint
    && entry.reviewedCommitSha === result.reviewedCommitSha
    && entry.status === "failed" && entry.verdict === undefined);
  return previous.length >= 3;
}

/**
 * FNXC:NoVerdictReviewRecovery 2026-09-23-19:50:
 * A terminal pre-merge review failure without a verdict is a lost dispatch, not a rejection.
 * Re-seed only its exact required review node through the idle continuation fence; the failed
 * evidence remains current until the real replacement review result is recorded.
 */
export async function rerouteFailedNoVerdictPreMergeGateToReview(
  store: TaskStore,
  task: Task,
  options: ReseedOptions,
): Promise<ReseedResult<FailedNoVerdictPreMergeGateRerouteReason>> {
  const candidates = new Set((task.workflowStepResults ?? [])
    .filter((result) => isFailedNoVerdictPreMergeReviewResult(result, options.requiredPreMergeStepIds))
    .map((result) => result.workflowStepId));
  return seedPreMergeReviewIfIdle(store, task, options, candidates, "no-failed-no-verdict-gate", "failed-no-verdict-pre-merge-gate");
}

/*
FNXC:OwnerlessDeferralEscalation 2026-12-04-07:30 (RUFU-499):
THE PARK'S OWN SENTENCE, AND THE PREDICATE THAT DECIDES IT HAS BEEN EARNED.

The filed symptom (measured on RUFU-452's disk mirror, 190 log lines, whole history): an `in-review`
card with `enabledWorkflowSteps` [plan-review, code-review, post-merge-verification], a passed
`code-review` row and NO `plan-review` row. The merge door refused with `PreMergeStepsNotRunError`,
the deferral arm wrote ONE log line per attempt and consumed nothing, `classifyUnrunGatePark` refused
the card on its first guard (`task.status !== "failed"`), and the card sat ownerless from
2026-10-01T09:46Z past a board check at 11:51Z.

Requirement 2 of that card asks the recovery receiver to cover the `status: null` shape. It is NOT
answered by widening `classifyUnrunGatePark`: its `status === "failed"` guard is byte-stable (and
pinned as a plan premise) precisely because a `status` is the ONE field every other lane reads as
"some lane owns this card's disposition". The answer is to convert the stuck shape INTO the parked
class at the door, which is what this predicate gates: a card whose automatic recovery rounds are
provably spent escalates ONCE to a visible failed park whose `error` ENDS with the canonical not-run
sentence. `isRecoverableUnrunGatePark` (`endsWith`) and `classifyUnrunGatePark` (wrap-aware
`includes` via `isPreMergeStepsNotRunRefusal`) then admit it under their EXISTING contracts, and the
shipped withheld-repair notice `notifyUnrunGateParkWithheld` (RUFU-318) reaches the operator through
self-healing's own pass - by reuse, never by a new notify call from this lane.

Why the durable ledger and not a new counter: RUFU-490 already counts, per (card, gate), the ABANDONED
holders that refused this lane's seed, read from the card's own persisted History. Its exhaustion
refusal `continuation-hold-budget-exhausted` writes one patience line and NO status, no error, and no
notification - which is the gap left open. Asking the same three exported helpers in the same order as
the seed lane is what makes "provably spent" mean one thing in two places. Per
`docs/architecture.md` ("two bounds, two failure classes, no mapping between them") this predicate keys
on the continuation-hold ledger ONLY: never the verdict-less rerun budget (module-private, different
class), and never the rolling per-card re-route register (RUFU-588), whose own pause is already a
visible disposition that this escalation must not overwrite - hence the `reroute-budget-parked` refusal.

Every guard below refuses the escalation because some OTHER owner already serves that card, and refusing
is the safe direction: a card that is workspace-shaped, paused, operator-held, `autoMerge:false`,
soft-deleted, merge-confirmed, already statused, or whose ledger is merely unspent, holder-less, or
unreadable keeps today's deferral and stays merge-eligible. A read that cannot answer reports
`unreadable`; it is never folded into zero strikes.
*/

/** Prefix the merge door stamps when a spent continuation-hold ledger escalates to a visible park. */
export const CONTINUATION_HOLD_BUDGET_EXHAUSTED_PREFIX = "CONTINUATION_HOLD_BUDGET_EXHAUSTED: ";

/**
 * The park's `error` value: this prefix, the canonical blocker, and NOTHING appended.
 *
 * The suffix is load-bearing twice. `isRecoverableUnrunGatePark` matches it with `endsWith`, and the
 * operator's bypass route resolves the gate through the same canonical sentence. A trailing clause
 * naming the gate would read as better diagnostics and would silently un-recover the park; the gate
 * id belongs on the History line, where the operator actually reads it.
 */
export function buildContinuationHoldBudgetExhaustedError(): string {
  return `${CONTINUATION_HOLD_BUDGET_EXHAUSTED_PREFIX}${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`;
}

/**
 * Why the door may NOT escalate this deferral. `unreadable` is deliberately its own arm and is never
 * read as exhaustion: the lane's own posture (RUFU-452) is that a ledger it could not read buys no
 * refusal, and the door has even less authority to park on a read it could not perform.
 */
export type UnrunGateHoldExhaustionRefusal =
  | "not-singular"
  | "reroute-budget-parked"
  | "operator-held"
  | "already-paused"
  | "already-statused"
  | "already-landed"
  /*
  FNXC:PlanReviewTerminalCloseSeedRefusal 2026-12-12-08:05 (RUFU-1026):
  The door-side mirror of the seed lane's terminal-close refusal, at the same position in the chain. A card
  whose Plan Review accepted a terminal close must be refused here too, or the RUFU-499 deferral escalation
  would park a closed card the seed lane stopped serving. Same core identity, same cheap read: a named
  refusal, never `exhausted: true`.
  */
  | "plan-review-terminal-close"
  | "no-required-gate"
  | "no-missing-gate"
  | "no-holder"
  | "holder-owned"
  | "ledger-unspent"
  | "unreadable";

export type UnrunGateHoldExhaustion =
  | {
      exhausted: true;
      /** The gate whose seed slot is held by an abandoned continuation. */
      gateId: string;
      /** The holder the ledger last charged - the same key RUFU-490 strikes on. */
      holderKey: string;
      struckHolderCount: number;
    }
  | { exhausted: false; reason: UnrunGateHoldExhaustionRefusal };

/**
 * Has this card's automatic unrun-gate recovery provably run out of rounds, on the ledger the seed
 * lane itself keeps? Read-only: it writes NOTHING - no strike, no patience line, no status, no column.
 * The strike ledger belongs to `recordContinuationHoldRefusal`, and a door-side write here would
 * double-charge a holder the lane has not refused yet.
 *
 * The guards mirror `rerouteUnrunPreMergeGateToReview`'s own refusal chain in the same order, so the
 * door parks exactly the cards the lane has stopped serving and no others. `requiredPreMergeStepIds`
 * is a parameter rather than a resolution because the gate set has ONE authority per pass - the
 * caller's - and a second resolver here is a second opinion about which gates the door demands.
 */
export async function evaluateUnrunGateHoldExhaustion(
  store: TaskStore,
  task: Task,
  options: { requiredPreMergeStepIds: ReadonlySet<string> },
): Promise<UnrunGateHoldExhaustion> {
  const { requiredPreMergeStepIds } = options;
  if (describeMergeContentShape(task) !== "singular") return { exhausted: false, reason: "not-singular" };
  if (task.paused === true && task.pausedReason === MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON) {
    return { exhausted: false, reason: "reroute-budget-parked" };
  }
  if (task.userPaused || task.deletedAt || task.autoMerge === false) return { exhausted: false, reason: "operator-held" };
  if (task.paused === true) return { exhausted: false, reason: "already-paused" };
  if (task.status !== null && task.status !== undefined) return { exhausted: false, reason: "already-statused" };
  if (task.mergeDetails?.mergeConfirmed) return { exhausted: false, reason: "already-landed" };
  // FNXC:PlanReviewTerminalCloseSeedRefusal 2026-12-12-08:05 (RUFU-1026): mirror of the seed lane's
  // terminal-close guard, same position after `already-landed`. A closed card is refused by name here so no
  // automatic door route parks it; identity comes from the shared core predicate, never re-derived.
  if (acceptedTerminalPlanReviewClose(task.workflowStepResults)) return { exhausted: false, reason: "plan-review-terminal-close" };
  if (requiredPreMergeStepIds.size === 0) return { exhausted: false, reason: "no-required-gate" };
  const missingGateIds = findUnrunRequiredPreMergeStepIds(task, { requiredPreMergeStepIds });
  if (missingGateIds.length === 0) return { exhausted: false, reason: "no-missing-gate" };
  // Same earliest-missing-gate resolution the merge door and `classifyUnrunGatePark` use, so the gate
  // named by the park is the gate the recovery lane will re-seed when an operator Retry re-arms it.
  const gateId = missingGateIds[0]!;
  if (typeof store.listWorkflowWorkItemsForTask !== "function") {
    return { exhausted: false, reason: "unreadable" };
  }
  const now = Date.now();
  try {
    const items = await store.listWorkflowWorkItemsForTask(task.id);
    const holder = resolveContinuationHoldHolder(items, gateId);
    // No active row means the refusal was a pure race, which is transient and charges nothing - the
    // same rule the seed lane applies before its ledger, and the reason a race cannot become a park.
    if (!holder) return { exhausted: false, reason: "no-holder" };
    if (classifyContinuationHolderOwnership(holder, now) === "owned") return { exhausted: false, reason: "holder-owned" };
    const ledger = await readContinuationHoldLedger(store, task.id, gateId);
    if (ledger.struckHolderKeys.length < MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS) {
      return { exhausted: false, reason: "ledger-unspent" };
    }
    return {
      exhausted: true,
      gateId,
      holderKey: continuationHoldHolderKey(holder),
      struckHolderCount: ledger.struckHolderKeys.length,
    };
  } catch {
    return { exhausted: false, reason: "unreadable" };
  }
}

/*
FNXC:PreMergeApproval 2026-09-22-22:40 (RUFU-276, AC2):
A card can already stand terminalized over a never-ran gate, because before RUFU-276 the bounded
auto-merge retry seam terminalized this refusal class like any other: `status:"failed"` plus
`AUTO_MERGE_RETRY_REJECTED: Cannot merge <id>: task has enabled pre-merge workflow steps that never
ran`. That park is invisible to every existing owner: the visible recovery candidate requires
`status !== "failed"` and a retry budget below the cap, `classifyStaleContentPark` needs the
stale-content sentence, and `classifyVerdictlessGatePark` needs a gate-named refusal whose latest row
is verdict-less — a gate with ZERO rows is `missing`, not verdict-less. RUFU-225 sat 5.3 days that way.

Conjunction-heavy on purpose, mirroring `classifyStaleContentPark`'s purity: a failed status AND a
not-run refusal in the error (wrap-aware, so the queue prefix and the raw blocker both count) AND at
least one required gate that has produced NO row at all. A `pending` row is PRESENT (FN-8492 owns
it), a verdict-less or authored row belongs to RUFU-217 / the remediation lane, and a stale-content or
gate-approval wrap fails the not-run classifier outright. An operator hold, a soft delete, a workspace
card, and a pause that is NOT the engine's own stall park are refused here rather than inside the seed, so
an inadmissible card never spends a starvation attempt. `autoMerge:false` / PR-based holds are refused by
the caller's merge admission.
*/
/**
 * Which terminal-park producer embedded the not-run refusal — or, since RUFU-656, which parked the
 * card with the engine's own bare stall sentence while a required gate has zero rows.
 *
 * FNXC:MissingGateStallParkRecovery 2026-12-12-23:16 (RUFU-656):
 * `"stall-deadlock"` is the third producer value. The stall watchdog overwrites `error` with its
 * deadlock sentence, which embeds NO not-run refusal, so the error-content arm below never saw the
 * exact card class the watchdog itself created (RUFU-386's recorded shape). The new shape flows
 * through `routeUnrunGateParkBackToReview`'s CAS re-derivation unchanged: the release compares
 * `classifyUnrunGatePark(live, ...)?.shape` against the classified park, so a shape that moves
 * between classify and CAS keeps the park.
 */
export type UnrunGateParkShape = "retry-rejected" | "raw-blocker" | "stall-deadlock";

export function classifyUnrunGatePark(
  task: Task,
  requiredPreMergeStepIds: ReadonlySet<string>,
): { shape: UnrunGateParkShape; missingGateIds: string[]; evidenceState: UnrunGateEvidenceState } | undefined {
  if (task.status !== "failed") return undefined;
  if (task.userPaused === true || task.deletedAt) return undefined;
  /*
  FNXC:UnrunGateStallParkAdmission 2026-11-19-20:04 (RUFU-641):
  A bare `paused` veto made this classifier refuse the exact card the seed route two screens above admits,
  which left the engine's own stall park with no admission path at all: the stall watchdog overwrote
  `error` with its deadlock sentence and paused the card, so `classifyUnrunGatePark` returned `undefined`
  and the never-ran gate was never re-seeded - while the same park on a card that had not been paused
  repaired itself. The pause is now decided by the SAME predicate the seed route and the stale-content hall
  run, composed as `paused === true && !canonical` in the idiom `staleContentParkReleasePatch` uses, so a
  card whose pause an operator already cleared stays admitted and only a pause that is not this engine's own
  live stall park - an unrelated automation reason, or a hold the watchdog wrote over a different failure -
  still refuses. `userPaused`, `deletedAt` and the sentence-content arms above are unchanged: this is a
  tightening of the pause half, not a widening of what counts as a never-ran gate.
  */
  if (task.paused === true && !isEngineAuthoredInReviewStallPark(task)) return undefined;
  if (isWorkspaceTask(task)) return undefined;
  const error = typeof task.error === "string" && task.error.length > 0 ? task.error : undefined;
  if (error === undefined) return undefined;
  const missingGateIds = findUnrunRequiredPreMergeStepIds(task, { requiredPreMergeStepIds });
  if (missingGateIds.length === 0) return undefined;
  /*
  FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
  The park classifier names the evidence class of the gates it found missing, so the paired
  `task:merge-unrun-gate-park-repaired` / `-no-action` rows and the withheld notice can quote the
  class without a second read. Same finder, same fixed enum, no admission change: the shape and the
  missing gate list are decided above, byte-for-byte as before.
  */
  const evidenceState = findGateEvidenceWipedRequiredStepIds(task, { requiredPreMergeStepIds }).length > 0
    ? "evidence-wiped" as const
    : "never-ran" as const;
  if (isPreMergeStepsNotRunRefusal(error)) {
    return {
      shape: error.startsWith(AUTO_MERGE_RETRY_REJECTED_PREFIX) ? "retry-rejected" : "raw-blocker",
      missingGateIds,
      evidenceState,
    };
  }
  /*
  FNXC:MissingGateStallParkRecovery 2026-12-12-23:16 (RUFU-656):
  The third admission arm, for the shape the watchdog itself created and no owner could reach: the
  stall disposition overwrote `error` with its bare deadlock sentence (which embeds only the stall
  code and `signal.reason`, never the not-run refusal), while a required pre-merge gate has ZERO
  result rows. RUFU-386's recorded shape sat `failed` in `in-review` forever this way: the
  verdict-less classifier keeps zero rows operator-owned, this classifier's error-content arm
  required the not-run sentence, and `isRecoverableUnrunGatePark` matched only the retry-rejected
  wrap or the workflow-drift park.

  The conjunction is heavier than every existing arm and every prior refusal keeps its exact
  behavior: `status === "failed"`, not `userPaused`, not deleted, the engine-authored stall-park
  pause conjunct above, not a workspace card, the error starts with the stall prefix, at least one
  zero-row missing required gate — AND no verdict-less failed required gate, because a card carrying
  one belongs to RUFU-391/217 and must never be double-owned or orphaned. A deadlock sentence that
  DOES embed a not-run refusal (the RUFU-641 fixture shape) keeps its existing `raw-blocker`
  admission byte-identically: this arm sits strictly behind that one.

  Single-ownership bound on the TAIL: the arm admits only the class the watchdog created for itself —
  a sentence whose tail embeds no OTHER hall's keyed refusal family. A tail carrying the stale-content
  blocker names the stale-content hall (RUFU-343: it re-proves the live blocker before seeding), and a
  tail carrying the failed-steps blocker names the failed-step remediation/revival lanes (row-driven
  owners); claiming either would put a second owner on a card one hall already owns, which is the
  double-ownership this card's invariant forbids (measured as the RUFU-877SC fixture double-refusing
  across two arms). A gate-named approval tail cannot reach here at all: the merge door answers the
  bare not-run sentence whenever ANY required gate is missing, so a gate-named tail implies no zero-row
  gate and the missing-gate conjunct above already declines.
  */
  if (error.startsWith(IN_REVIEW_STALL_DEADLOCK_ERROR_PREFIX)) {
    if (error.includes(STALE_CONTENT_APPROVAL_BLOCKER) || error.includes(PRE_MERGE_STEPS_FAILED_BLOCKER)) return undefined;
    if (findVerdictLessFailedRequiredGates(task, { requiredPreMergeStepIds }).length > 0) return undefined;
    return { shape: "stall-deadlock", missingGateIds, evidenceState };
  }
  return undefined;
}
