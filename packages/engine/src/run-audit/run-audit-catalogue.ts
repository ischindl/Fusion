/*
FNXC:RunAuditCatalogue 2026-08-10-08:56:
S4 delivery-pipeline run-audit catalogue (RUFU-065 — "Reliability, Durability & Observability",
feature F-MSL72J0A-000M-GIJN, slice S4, milestone M2 — Roadmap Definition, mission
M-MSL4E01A-0001-Y9QC). Grounded verbatim in the M1 vision theme ("Reliability, durability, and
observability of the delivery pipeline — tasks, agents, and their delivery are recoverable and
inspectable"). Requirement: delivery-pipeline run-audit observability must be inspectable after the
fact. This typed, curated catalogue is the single-source-of-truth reference for the delivery-pipeline
run-audit event surface (finalization, self-healing reconciliation, durable-agent error-state). Every
entry is a literal member of the real `DatabaseMutationType` union in `../util/run-audit.ts` —
enforced at compile time by typing the array as `Readonly<DatabaseMutationType[]>` — and is kept in
lock-step with `docs/run-audit.md` by the run-audit-catalogue parity test. The catalogue is
deliberately a curated subset scoped to the delivery-pipeline reliability/observability theme, not all
union members. See `docs/run-audit.md` for the enriched reference and maintenance contract.
 */
import type { DatabaseMutationType } from "../util/run-audit.js";

/**
 * Curated delivery-pipeline run-audit events, grouped by theme into the three delivery-pipeline
 * reliability/observability categories the S4 roadmap item names:
 *
 *   1. Delivery-pipeline finalization — the finalize/hand-off surface that closes a task's delivery
 *      (blocked parks, already-on-main/merged no-ops, finalize column-mismatch reconciliation,
 *      post-finalize verification, finalize-blocking guards, stale-merger recovery).
 *   2. Self-healing reconciliation events — reconciliation-scoped auto-recover/reclaim events the
 *      self-healing sweep surfaces when it repairs board state after the fact.
 *   3. Durable-agent error-state — the durable-agent error/posture events that make agent error
 *      states and their recovery inspectable.
 *
 * Every name is a verified literal member of the `DatabaseMutationType` union; the array type
 * enforces member-validity at compile time, so an invented name is a type error.
 */
export const DELIVERY_PIPELINE_RUN_AUDIT_EVENTS_LITERALS = [
  /* ── 1. Delivery-pipeline finalization ─────────────────────────────────── */
  "task:completed-blocked-parked",
  "task:completed-blocked-advanced",
  "task:auto-recover-already-merged",
  "task:auto-recover-finalize-already-on-main",
  "task:auto-merge-skipped-already-done",
  "task:auto-merge-finalize-column-mismatch-reconciled",
  "task:auto-merge-finalize-column-mismatch-no-action",
  "task:post-finalize-verification-no-op",
  "task:no-commits-finalize-blocked-incomplete-steps",
  "task:empty-merge-finalize-blocked-no-landed-proof",
  /*
  FNXC:ZeroCommitLandingProof 2026-09-25-12:20 (RUFU-274):
  The shared durable landing-proof guard's three events. RUFU-262 finalized `done` on a zero-commit branch
  and the work survived only as uncommitted files with no audit row naming the shape; these three are the
  forensic trail every lane now writes.
  */
  "task:zero-commit-landing-proof-refused",
  "task:zero-commit-landing-proof-deferred",
  "task:zero-commit-landing-proof-cleared",
  /*
  FNXC:LandedTruthCensus 2026-11-05-17:40 (RUFU-702):
  The default-branch landing-proof family. RUFU-294 finalized `done` on `mergeDetails.commitSha`
  62804b4340 while that commit sat on the SIBLING task branch and its named files did not exist on `main`,
  because the only git check downstream consumed `mergeDetails.mergeTargetBranch` — the target the merging
  lane itself wrote. These three are the trail every landing authority and the reconciliation census now
  write, so a `done` badge and the repository can no longer disagree silently.
  */
  "task:finalization-landing-proof-refused",
  "task:finalization-landing-proof-deferred",
  "task:done-landing-unproven",
  /*
  FNXC:LandedTruthReopen 2026-11-06-09:55 (RUFU-702):
  The operator's half of the census above. The census may only report (lifecycle containment forbids an
  automatic move backward out of a terminal lane), so the row that records the card actually being put back
  on a path where its work can still land is authored by the explicit `fn task reconcile --reopen` seam.
  */
  "task:landing-unproven-reopened",
  /*
  FNXC:EmptyLandEvidence 2026-09-25-10:55 (RUFU-293):
  The evidence gate beside the guard above: it fires when the empty-land claim is CONTRADICTED by
  branch content, i.e. the opposite finding from a proven net-zero refusal. Sibling event, same
  delivery-pipeline finalization theme, so it belongs in the curated set rather than doc prose only.
  */
  "task:empty-land-contradiction-detected",
  /*
  FNXC:WakeDeltaPhantomIds 2026-11-05-07:18 (RUFU-455):
  A wake surface named an assignment the by-id lookup could not resolve, so the guard withheld it. The
  reported harm was not cosmetic — an agent was handed owner-bearing dispatchable ids it could never
  open, and an operator routed work against one. It belongs in the curated delivery-pipeline set because
  it is the record of withheld dispatchable work, and it is the only durable trace of a withheld id: no
  History line may be written against a row that does not exist.
  */
  "task:wake-delta-unresolvable-assignment",
  "task:finalize-unproven-blocked",
  /*
  FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
  The merge lane's bounded no-progress terminal park — the FN-7863 analogue for merges. RUFU-864 spent
  50 minutes merging with zero queryable evidence and no ceiling on re-arming; this row is the durable
  record that a card was terminalized because consecutive merge attempts changed nothing.
  */
  "task:merge-no-progress-terminalized",
  "task:merge-boundary-unproven-parked",
  "task:merge-boundary-evidence-recovered",
  "task:merge-admission-deferred-live-execution",
  "task:reconcile-confirmed-merge-checklist",
  "task:finalize-lost-work-blocked",
  "task:auto-recover-stale-merger-status",

  /* ── 2. Self-healing reconciliation events ─────────────────────────────── */
  "task:auto-recover-paused-abort-park",
  "task:auto-rebound-paused-scope-decay",
  "task:auto-archive-failure-budget-exhausted",
  /*
  FNXC:RunAudit 2026-08-23-18:58:
  FN-9186's bounded zero-progress requeue pair. docs/run-audit.md carried both rows while the catalogue
  did not, and the lock-step guard is the only thing that reports that direction of drift.
  */

  "task:reclaim-phantom-executor-binding",
  "task:reconcile-orphaned-pending-step-results",
  /*
  FNXC:OrphanedPendingAdmission 2026-12-04-15:33 (RUFU-402):
  The decline partner of the row above. Measured store-wide, BOTH rewrites this sweep ever wrote
  landed on `done` cards with a proven landed deliverable and ZERO landed on `in-review`, so every
  record it produced was gate evidence on a card no merge gate can reach any more. The decline had
  no row at all, which is what made each of those writes unobservable; this is the row that makes a
  declined rewrite countable.
  */
  "task:reconcile-orphaned-pending-step-results-no-action",
  "task:stale-review-callback-waived",
  "task:reconcile-unproven-review-approval",
  "task:reconcile-stale-duplicate-decision",
  "task:reconcile-orphaned-non-convergence-hold",
  "task:reconcile-terminal-branch-conflict-park",
  /*
  FNXC:WorktreePointerState 2026-11-19-09:09 (RUFU-1054):
  The pointer residual FN-5256 left unowned is a card whose recorded working directory is gone. Before this
  pair existed the class was not merely unrepaired but recorded as fixed: the metadata rebind re-wrote the
  same deleted path back and stamped `task:auto-recover-worktree-metadata-rebound`. These two rows are the
  first run-audit evidence about that column that describes a real decision — a clear, or a named reason why
  nothing was cleared. They cover only the sweep; acquisition's own durable clear rides the pre-existing
  `worktree:incomplete-detected` lane with `source: "pointer-state"`.
  */
  "task:reconcile-worktree-pointer",
  "task:reconcile-worktree-pointer-no-action",
  "task:reconcile-dormant-retained-worktrees",
  "task:reconcile-dormant-retained-worktrees-no-action",
  "task:reconcile-stale-agent-assignment",
  "task:reconcile-engine-downtime-active-timing",
  "task:reconcile-engine-downtime-active-timing-no-action",
  "task:reconcile-undeclared-column",
  "task:reconcile-wedged-active-merge",
  "task:reconcile-stranded-completed-no-action",
  "task:reconcile-legacy-adoption",
  "task:reconcile-archived-into-done",
  /*
  FNXC:ReviewRemediationDeclineNarration 2026-11-06-17:03 (RUFU-351):
  A declined review remediation used to be an `executorLog` line only, so a card could hold its
  branch, worktree and file-scope lease for days with no durable trace of why nothing was
  scheduled. This is the reconciliation-side record of that refusal: one row per narrated decline.
  */
  "task:review-remediation-declined",

  /* ── 3. Durable-agent error-state ──────────────────────────────────────── */
  "agent:auto-recover-error-state",
  "agent:reset-error-state-on-startup",
  "agent:error-retry-exhausted",
  "agent:error-parked-unrecoverable",
  "agent:heartbeat-move-skipped-soft-delete",
  "agent:unresponsive-recovery-cancelled",
] as const;

/**
 * The 32-event literal union of the curated catalogue. `as const` preserves the literal element
 * tuples so the notes map can be keyed by exactly the catalogued events (rather than widening to the
 * full `DatabaseMutationType` union). The exported array below is still typed as
 * `Readonly<DatabaseMutationType[]>`, so member-validity remains compile-time-enforced: assigning
 * this literal array is only valid because every literal is a member of the real union.
 */
type DeliveryPipelineRunAuditEvent = (typeof DELIVERY_PIPELINE_RUN_AUDIT_EVENTS_LITERALS)[number];

export const DELIVERY_PIPELINE_RUN_AUDIT_EVENTS: Readonly<DatabaseMutationType[]> =
  DELIVERY_PIPELINE_RUN_AUDIT_EVENTS_LITERALS;

/**
 * One-line "what it records / when it fires" commentary for each catalogued event, framed with the
 * run-audit metadata convention (ids/outcomes-only; never prose). `docs/run-audit.md` carries the
 * full per-event reference; this compact map keeps the catalogue self-describing in source.
 */
export const DELIVERY_PIPELINE_RUN_AUDIT_EVENT_NOTES: Readonly<Record<DeliveryPipelineRunAuditEvent, string>> = {
  /* ── 1. Delivery-pipeline finalization ─────────────────────────────────── */
  "task:completed-blocked-parked":
    "A fully implemented task is parked instead of advancing to review because a live completion blocker applies.",
  "task:completed-blocked-advanced":
    "The parked completed task's blocker cleared and its work advances to review.",
  "task:auto-recover-already-merged":
    "Self-healing finds a task already merged into main and records the no-recovery needed outcome.",
  "task:auto-recover-finalize-already-on-main":
    "A finalize attempt is skipped because the task's changes are already present on main.",
  "task:auto-merge-skipped-already-done":
    "Auto-merge is skipped because the task is already done/landed.",
  "task:auto-merge-finalize-column-mismatch-reconciled":
    "Finalize found the task in a different live column than its target and reconciled the column.",
  "task:auto-merge-finalize-column-mismatch-no-action":
    "Finalize found a column mismatch but took no action (e.g. blocked/no-action per triple-proof).",
  "task:post-finalize-verification-no-op":
    "Post-finalize verification ran and found nothing to verify (no-op), recording the check outcome.",
  "task:no-commits-finalize-blocked-incomplete-steps":
    "Finalize is blocked for a zero-commit task with incomplete workflow steps (FN-6461 lane).",
  "task:empty-merge-finalize-blocked-no-landed-proof":
    "The AI empty-merge lane vetoes a zero-diff no-op finalize with no landed proof (FN-8141).",
  "task:zero-commit-landing-proof-refused":
    "A finalization lane refused to finalize a zero-commit card whose checkout still held work, or could not be classified (RUFU-274). Metadata is ids/counts/fixed enums only — never paths or content.",
  "task:zero-commit-landing-proof-deferred":
    "A finalization lane deferred on a zero-commit card because zero-ness or checkout content could not be proven, instead of finalizing on a guess (RUFU-274). Metadata is ids/counts/fixed enums only.",
  "task:zero-commit-landing-proof-cleared":
    "A re-probe proved the cause of a durable uncommitted-work hold is gone and the hold was cleared (RUFU-274). Metadata is the task ID, lane and prior reason code only.",
  "task:finalization-landing-proof-refused":
    "A landing authority refused to record a delivery or finalize a card because the resolved default/integration branch cannot substantiate its recorded commit (RUFU-702). The card stays where it is with no status write and no retry burn. Metadata is ids/counts/fixed enums only — never diff, paths, commit subjects, or the refusal sentence.",
  "task:finalization-landing-proof-deferred":
    "A landing authority could not read the integration branch or the delivery evidence and proceeded unchanged rather than refuse, because an unreadable repository must never mass-fail real deliveries (RUFU-702). Metadata is ids/fixed enums only.",
  "task:done-landing-unproven":
    "The landed-truth census re-proved a complete-role card's delivery claim against the default branch and it failed, or a proven card's stale unproven-landing hold was cleared, or the card was classified `suppressed` (human-terminal, operator-held, or PR-backed) and recorded without an accusation (RUFU-702). `repairExecuted`/`repair` distinguish what it did from what it only observed; one card is announced at most once per episode window, and the census never moves a card out of a terminal lane. Metadata is ids/counts/fixed enums only.",
  "task:landing-unproven-reopened":
    "An operator reopened exactly one named card out of a terminal lane because its own default branch refuses its recorded delivery (RUFU-702). Human-attributed on purpose — the automatic census only reports. Metadata is the task ID, the two columns, the integration branch, the recorded sha, the branch ref, the fixed refusal code and a conflict count only.",
  "task:empty-land-contradiction-detected":
    "An empty-land verdict was contradicted by branch evidence (unapplied content remains); the merge lane malfunctioned (RUFU-293).",
  "task:finalize-unproven-blocked":
    "Finalize is blocked because finalization has not been proven against the landing truth.",
  "task:merge-no-progress-terminalized":
    "The merge lane terminalized a card after consecutive merge attempts produced no forward progress at the ceiling (RUFU-1289, the FN-7863 analogue for merges). Metadata is ids/counts/fixed enums only: the task id, the cycle count, the ceiling, and the bounded work-signature JSON the evaluator computed; the operator sentence lives on the card's own row and History line.",
  "task:merge-boundary-unproven-parked":
    "A terminal merge-boundary proof failure is parked with bounded best-effort audit telemetry.",
  "task:merge-boundary-evidence-recovered":
    "Self-healing resumes durable unfinished implementation after re-verifying a historic proofless boundary park.",
  "task:merge-admission-deferred-live-execution":
    "Merge admission deferred because a live execution signal still owns the task.",
  "task:reconcile-confirmed-merge-checklist":
    "Confirmed-merge finalization reconciled stale checklist state using counts-only telemetry.",
  "task:finalize-lost-work-blocked":
    "Finalize is blocked because it would discard work (lost-work guard).",
  "task:auto-recover-stale-merger-status":
    "Self-healing clears a stale merger status left on a finalize path.",

  /* ── 2. Self-healing reconciliation events ─────────────────────────────── */
  "task:auto-recover-paused-abort-park":
    "Self-healing clears a benign pause-abort operator park and requeues the task.",
  "task:auto-rebound-paused-scope-decay":
    "Self-healing rebounds a task whose paused scope decayed past its floor, unblocking followers.",
  "task:auto-archive-failure-budget-exhausted":
    "Historical compatibility event for a retired stale-task archive sweep.",

  "task:reclaim-phantom-executor-binding":
    "Self-healing proves an in-memory executor-active binding is stale and requeues the task.",
  "task:reconcile-orphaned-pending-step-results":
    "Self-healing rewrites orphaned 'pending' workflow-step results (no live session) to 'failed', and owns the card lifecycle with a card-level failure status when the card sits in a hold lane.",
  "task:reconcile-orphaned-pending-step-results-no-action":
    "Self-healing DECLINED an FN-8492 rewrite because the card can no longer be protected by a merge gate - it rests in a complete-role lane or carries a durable merge record - and left its pending row byte-identical. A decline, never a repair or an approval.",
  "task:stale-review-callback-waived":
    "Self-healing records a receipt-backed waiver for an eligible stale code-review callback.",
  "task:reconcile-unproven-review-approval":
    "Self-healing rewrites singular content-review approvals without input proof to recoverable failed results.",
  "task:reconcile-orphaned-non-convergence-hold":
    "Self-healing clears a drifted stage-one approval hold (code-review-non-convergence or plan-review-replan-cap) whose gate evidence no longer exists, in place and without a lifecycle move.",
  "task:reconcile-terminal-branch-conflict-park":
    "Self-healing clears a stale branch-conflict park badge on a terminal-lane card whose premise is re-proven dead (branch ref absent and no registered worktree), in place and without a lifecycle move.",
  "task:reconcile-worktree-pointer":
    "Self-healing nulled a task's recorded working directory (outcome `repaired`) because git proves no checkout lives there or anywhere for that branch; the branch and its commits are untouched.",
  "task:reconcile-worktree-pointer-no-action":
    "Self-healing examined one worktree pointer and left it standing, naming why: another lane owns the write (`owned-elsewhere`), the fenced live-row re-read drifted (`write-refused`), or git refused to answer.",
  "task:reconcile-dormant-retained-worktrees":
    "Self-healing released one card's dormant retained worktree checkout: every retained entry was proven disposable (content the removal door itself can discard plus a branch ref resolving in the main repository), the directory was removed through the shared defensive door, and only the recorded path fields were cleared - the branch, its commits, and the recorded base survive (RUFU-753). Metadata is ids/counts/fixed enums only.",
  "task:reconcile-dormant-retained-worktrees-no-action":
    "Self-healing examined one retained-worktree card and kept its checkout, naming the fixed refusal code (content the door would refuse, operator-owned ignored content, an unresolvable branch ref, a live session, an executor binding, a merge in flight, an external checkout, the grace window, the off-switch, or card state). The directory and the slot stay; this is a protection record, never a repair (RUFU-753). Metadata is ids/counts/fixed enums only.",
  "task:reconcile-stale-duplicate-decision":
    "Self-healing clears a recurring duplicate-decision pause with no canonical target.",
  "task:reconcile-stale-agent-assignment":
    "Self-healing clears stale durable Agent.taskId/state drift while preserving file-scope leases.",
  "task:reconcile-engine-downtime-active-timing":
    "Self-healing shifts active-task anchors to exclude proven stopped-engine wall-clock.",
  "task:reconcile-engine-downtime-active-timing-no-action":
    "Self-healing finds no active task qualifies for downtime-timing reconciliation (no-action).",
  "task:reconcile-undeclared-column":
    "Self-healing re-homes a row out of a column its workflow no longer declares.",
  "task:reconcile-wedged-active-merge":
    "Self-healing reclaims a wedged single-flight merge entry.",
  "task:reconcile-stranded-completed-no-action":
    "A stranded-completed promoter withholds promotion of an all-steps-done/skipped task with a failure park provenance (no-action).",
  "task:reconcile-legacy-adoption":
    "Self-healing startup adopts a pre-cutover legacy task row through the KTD-8 adoption table.",
  "task:reconcile-archived-into-done":
    "Self-healing moves or restores one historical archived task into its workflow completion lane.",
  "task:review-remediation-declined":
    "A review-lane remediation was admitted and then refused (unavailable checkout, exhausted revision budget, operator hold, or a recovery owner that produced no outcome); one row per narrated decline, and none for a round that scheduled work.",

  /* ── 3. Durable-agent error-state ──────────────────────────────────────── */
  "agent:auto-recover-error-state":
    "A recoverable, non-operator-actionable durable-agent error is cleared by the heartbeat/self-healing sweep and retried.",
  "agent:reset-error-state-on-startup":
    "An engine restart clears an eligible durable-agent error/exhaustion park and re-arms the heartbeat (startup-only).",
  "agent:error-retry-exhausted":
    "A durable-agent error retry budget is exhausted and the agent is parked 'paused' with pauseReason error-retry-exhausted.",
  "agent:error-parked-unrecoverable":
    "An operator-actionable durable-agent error parks the agent 'paused' with pauseReason error-unrecoverable for human repair.",
  "agent:heartbeat-move-skipped-soft-delete":
    "A heartbeat move races a soft-deleted task and is skipped without parking the durable agent.",
  "agent:unresponsive-recovery-cancelled":
    "An unresponsive-recovery episode, or the recovery wake it queued, stood down because run history proves the agent completed a later heartbeat run cleanly.",
  "task:wake-delta-unresolvable-assignment":
    "A heartbeat withheld an assigned-task id it could not resolve through the authoritative by-id predicate from the wake payload, the wake gate, and the persisted wake cursor.",
};