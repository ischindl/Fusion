import type { Task } from "../types.js";
import { UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY } from "../types/task/task-core.js";
import type { WorkflowWorkItemKind } from "../types/merge/merge-queue.js";
import type { WorkflowIr, WorkflowIrV2 } from "../workflows/workflow-ir-types.js";
import { resolveColumnFlags } from "../workflows/trait-registry.js";
import { PLANNING_NODE_IDS, workflowDeclaresColumnModel, workflowPlansInColumn } from "../workflows/workflow-transitions.js";

/*
FNXC:PlanningStrandedRetry 2026-11-10 (RUFU-575, measured on saneca SANE-282 / SANE-524):
A planning run that dies on provider timeouts used to leave the card `queued` in its own planning lane
carrying `Specification failed after 3 transient errors: Request timed out.`, and NO verb could recover
it: `fn task retry SANE-282` answered "is not in a retryable state (status: queued)". The sibling shape
(SANE-524, `needs-replan` in the same lane) got the identical refusal. The card is not `failed` (so every
retry gate refuses it), not `planning` (the live planner claim), and not paused-with-a-reason (hold-release
owns those) — it is stranded while wearing a healthy-looking status, and nothing re-dispatches it.

FN-9512 already fixed the PRODUCER: transient planning exhaustion now writes an escalated reseed
(`status` from `resolvePlanningRetryHoldStatus`, `error: null`, `recoveryRetryCount: null`,
`recoveryDisposition: "escalated-reseed"`, `nextRecoveryAt: null`) instead of a terminal
`PLANNING_FAILED_EXHAUSTED` park. What FN-9512 could not fix is the CONSUMER half, because every retry
surface re-derives retryability from its own private status union — the exact
FNXC:WorkflowLifecycleColumns / FNXC:StrandedGateRetry defect class, whose own note states the invariant
this module exists to keep: "Core answers the shape identically here, on the CLI, in the extension tool
and on the board, so no surface can call the same card un-retryable."

This module is the ONE classification and the ONE non-destructive patch for that shape.

ADMISSION READS THE ROW AND ITS LANE, NEVER THE SPEC BODY — deliberately, and this is the load-bearing
decision of the whole change. Two facts fix it:
1. The re-arm patch below never writes `PROMPT.md`, so spec preservation is proven by *not touching the
   file* and asserted at each surface's test — there is nothing for an admission gate to check.
2. `packages/engine/src/triage.ts` already answers "the planner died and left no `PROMPT.md`" by
   escalating to a fresh planning pass (`PROMPT.md remained missing after ...; escalating to a fresh
   planning pass` -> `status: "needs-replan"`, `recoveryDisposition: "escalated-reseed"`). A provider
   timeout's NORMAL residue is a missing or seed-only spec, so a `no-durable-spec` refusal leg would
   refuse exactly the reported card and every unit test would stay green while `fn task retry SANE-282`
   kept answering "not in a retryable state". That is why this module exports no `promptContent` /
   `promptExists` parameter at all: with no such argument, no surface can re-introduce a spec-content
   gate by passing one. Do not add one, now or later.
*/

/**
 * The transient-spec-exhaustion sentence, split out of {@link PLANNING_EXHAUSTION_ERROR_MARKERS} because
 * the wedge layer asks a narrower question than the Retry verbs do.
 *
 * INCIDENT-ONLY provenance: zero writers remain in `packages/` after FN-9512 replaced the transient-
 * exhaustion exit, so the current tree writes this sentence nowhere. It exists on the real saneca rows
 * (SANE-282 `queued`, SANE-524 `needs-replan`) that motivated the task, and recognition of those rows
 * must survive.
 *
 * WHY A SEPARATE LIST. This marker's producer is exactly the exit FN-9512 deleted, so a row carrying it
 * has NO recovery claimant of any kind — which is the bar a wedge alert must clear. The authoring park
 * below does have one (generic terminal-failure auto-recovery), and `task-wedge-planning-fence.test.ts`
 * and `task-wedge-deterministic-spec.test.ts` both pin that deliberately ("For an authoring exhaustion a
 * retry really is the next move, so auto-recovery keeps claiming it"), so absorbing its rows here would
 * mute a live recovery lane for an alert. Alerting where a recovery is already running is the RUFU-288
 * defect pointed the other way, so the two marker families stay separate and each lane claims its own.
 */
export const PLANNING_SPEC_TIMEOUT_ERROR_MARKERS = [
  "Specification failed after ",
] as const;

/**
 * The authoring-exhaustion park prefix. IN-TREE provenance:
 * `packages/engine/src/planning-handoff-recovery.ts` still reads it (`PLANNING_FAILED_EXHAUSTED_PREFIX`
 * in `getPlanningFencePark`), so pre-RUFU-575 rows carrying it are a live population, not history. Such
 * a park may itself be stranded (its status is `failed`, which the CLI and the extension tool accept but
 * the board refuses and answers destructively), and the operator's remedy for it is the same
 * non-destructive re-plan — so it joins RETRY admission but not wedge visibility. See
 * {@link PLANNING_SPEC_TIMEOUT_ERROR_MARKERS}.
 */
export const PLANNING_AUTHORING_EXHAUSTION_ERROR_MARKERS = [
  "PLANNING_FAILED_EXHAUSTED:",
] as const;

/**
 * Closed list of terminal-planning-failure error markers RETRY admission recognises: the union of the two
 * families above, each carrying the provenance the RUFU-575 census named. A marker nobody has shown is
 * not registered — `PLANNING_TRANSIENT_EXHAUSTED` in particular is ABSENT, because the census found no
 * writer, no reader, and no changelog naming it, and registering it would be inventing a marker to match
 * a row nobody has shown.
 */
export const PLANNING_EXHAUSTION_ERROR_MARKERS = [
  ...PLANNING_SPEC_TIMEOUT_ERROR_MARKERS,
  ...PLANNING_AUTHORING_EXHAUSTION_ERROR_MARKERS,
] as const;

/*
FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255, measured on RUFU-1253):
This value lives on `project.workflow_work_items.last_error`, NOT on `project.tasks.error`, and keeping
the two tables apart is the whole point of declaring it HERE, beside the two `task.error` marker families
above, rather than inside `PLANNING_EXHAUSTION_ERROR_MARKERS`.

Its author is `packages/engine/src/triage.ts`'s planning `finally` block: when a planning turn ends
without reaching completion it transitions the run's continuation row to `failed` with
`leaseOwner: null`, `leaseExpiresAt: null` and this exact `lastError`, and writes NOTHING to the task
row. The row therefore stays `status NULL` + `error NULL` — which is what a HEALTHY waiting card looks
like — and no Retry surface could see the death: `fn task retry RUFU-1253` answered "is not in a
retryable state (status: none)" while its own `plan` row read `state='failed'`,
`last_error='planning-session-ended-before-completion'` (41 such cards in that project, 129 board-wide).

Deliberately NOT added to `PLANNING_EXHAUSTION_ERROR_MARKERS`: that list is read by
`taskCarriesPlanningExhaustionEvidence` / `taskCarriesPlanningSpecTimeoutEvidence`, whose inputs are
`Pick<Task, "error" | "recoveryDisposition">` — `task.error` values the wedge layer reads row-only. A
work-item value in that list could never match a `task.error` string, so it would only mislead the next
reader into thinking the wedge sees this class (it must not: see the wedge note on
{@link taskCarriesPlanningSpecTimeoutEvidence} — a card whose Retry now works is not a wedge).
*/
export const PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER = "planning-session-ended-before-completion";

/**
 * The structural shape {@link hasDeadPlanningContinuation} measures, declared here rather than reusing
 * `WorkflowWorkItem` because the four Retry surfaces hand over rows read by DIFFERENT readers: the
 * store's `listWorkflowWorkItemsForTask` returns `WorkflowWorkItem` (whose `state`/`waitReason` the
 * mapper WIDENS to plain strings), while a surface's own fake or narrowed store may carry the same
 * columns under looser types. A structural interface accepts both without a cast — the same reasoning
 * and the same shape as `UnclaimedGraphWorkItem` in `packages/engine/src/workflows/unclaimed-graph-work.ts`,
 * whose doc note records that a cast would let a renamed column typecheck into a wrong verdict.
 *
 * Only the six fields the proof needs are named: naming more would invite a future reader to decide
 * retryability from something the module's no-spec-body rule forbids.
 */
export interface PlanningStrandedRetryContinuation {
  /** The row kind: only `"task"` is a task continuation; `"node"` rows are per-node ledger entries. */
  kind: string;
  nodeId: string;
  /** Widened on purpose — see the note above. */
  state: string;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  lastError?: string | null;
}

/**
 * True only for a row that PROVES a planning attempt died and nothing owns it: a task continuation
 * (`kind === "task"`) on a planning node, `state === "failed"`, no `leaseOwner`, no `leaseExpiresAt`,
 * and `lastError` exactly the marker triage's planning `finally` writes.
 *
 * Every clause is load-bearing and the failure direction is always "refuse":
 * - `kind` — a `"node"` row can carry a matching `nodeId`/`state`/`lastError` after a graph-node
 *   failure and is not a planning-session death.
 * - `nodeId` — read through the SHARED exact `PLANNING_NODE_IDS` set (never a `startsWith("plan")`
 *   prefix: see that set's own note on why the prefix matched destructively).
 * - `state === "failed"` — a `running` row carrying the same marker means a successor attempt is under
 *   way; re-arming under it would race the live planner (RUFU-299 / RUFU-470).
 * - `leaseOwner`/`leaseExpiresAt` both null — triage nulls them in the SAME transition that writes the
 *   marker, so a row still holding either is owned by somebody. This is the durable half of the
 *   fail-closed liveness proof: the in-process `planningLivenessRegistry` is deliberately NOT
 *   consulted, because `fn task retry` is a separate process from the daemon and cannot read it, so
 *   consulting it would make one card answer differently per surface — the defect class this module
 *   exists to close.
 * - `lastError` — an EQUALITY test, not a substring. The marker is a whole sentence one author writes;
 *   a substring would let an unrelated error naming the phrase admit.
 *
 * This is a measurement over rows a caller supplied. It never reads a store, a spec body, or a status:
 * the `status === NULL` conjunction that keeps a healthy capacity-waiting card out of the class lives
 * in {@link classifyPlanningStrandedRetry}, where the lane and pause legs also apply.
 */
export function hasDeadPlanningContinuation(
  rows: readonly PlanningStrandedRetryContinuation[] | undefined | null,
): boolean {
  if (!Array.isArray(rows)) return false;
  return rows.some((row) =>
    row !== null && row !== undefined
    && row.kind === "task"
    && typeof row.nodeId === "string" && PLANNING_NODE_IDS.has(row.nodeId)
    && row.state === "failed"
    && (row.leaseOwner ?? null) === null
    && (row.leaseExpiresAt ?? null) === null
    && row.lastError === PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
  );
}

/*
FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255):
THE READ that feeds the proof, kept here rather than copied into each of the four Retry verbs. The
surfaces already share two store reads to answer one card identically — `resolveWorkflowIrForTask` for the
IR and `resolvePreMergeGateForTask` for the required-gate list — and both swallow a failed read into
`undefined` for the same reason this one does: a surface that could not measure must not answer as
though it had. A read written four times is the drift this module exists to prevent, one layer below the
retryability union it already refuses.

`undefined` is a fact with a name: "the feed was not measured", and it is what keeps the classifier's
pre-RUFU-1255 verdict byte-for-byte for a store that has no reader. An EMPTY array is the DIFFERENT fact
"the feed was read and nothing was there", which the classifier refuses under its own literal. Collapsing
the two would let a surface that read nothing claim a measured negative — RUFU-476's
absent-vs-not-evaluated discipline, and the reason this function never returns `[]` for a failure.
*/

/**
 * The store capability {@link readTaskPlanningContinuations} needs. Declared as a capability and not as
 * `TaskStore` because the four surfaces hold different handles: the CLI and the pi extension carry a
 * store whose TEST FAKES may omit a method, the engine chat tool reaches it through `fusionCore`, and the
 * board route holds the dashboard's own reference. The method is optional because that is the runtime
 * truth of those fakes — the duck-type is what turns an absent reader into "not measured" instead of a
 * crash or a false empty feed, and it follows the precedent of `triage.ts` and
 * `notification/review-repair-request-surface.ts`, which guard the same method the same way.
 */
export interface PlanningContinuationReadStore {
  listWorkflowWorkItemsForTask?: (
    taskId: string,
    opts?: { kinds?: WorkflowWorkItemKind[] },
  ) => Promise<readonly PlanningStrandedRetryContinuation[]>;
}

/**
 * Read a card's `kind: "task"` continuation rows — the same rows the scheduler's claim and re-drive lanes
 * poll — to feed {@link classifyPlanningStrandedRetry}'s `planContinuations`.
 *
 * `kinds: ["task"]` is the only filter, and it is applied at the read so a `kind: "node"` ledger row —
 * which can carry a matching nodeId, state and lastError after a graph-node failure and is NOT evidence
 * that a planning session died — never reaches the predicate at all.
 *
 * Returns `undefined` when the feed was NOT measured (no reader on this store, or the read failed), never
 * a throw: a Retry verb must still answer from row evidence exactly as it did before this class existed.
 */
export async function readTaskPlanningContinuations(
  store: PlanningContinuationReadStore | undefined | null,
  taskId: string,
): Promise<PlanningStrandedRetryContinuation[] | undefined> {
  const reader = store?.listWorkflowWorkItemsForTask;
  if (typeof reader !== "function") return undefined;
  try {
    const rows = await reader.call(store, taskId, { kinds: ["task"] satisfies WorkflowWorkItemKind[] });
    return Array.isArray(rows) ? [...rows] : undefined;
  } catch {
    // A failed read is "not measured", never "measured empty": the classifier keeps its old verdict.
    return undefined;
  }
}

/** The row fields that decide whether planning exhausted on this card. Deliberately no spec body. */
export type PlanningExhaustionEvidenceTask = Pick<Task, "error" | "recoveryDisposition">;

/**
 * Whether the row itself proves a planning run reached an exhausted/escalated end: either it carries a
 * terminal-planning-failure marker in `error`, or it carries the FN-9512 escalated-reseed disposition
 * that the producer writes when it gives up on the current pass.
 *
 * Exported separately from the classification because the wedge layer needs exactly this row-only
 * question (`isTaskProgressing` has no IR in hand). The disposition alone is sufficient evidence ONLY
 * because the value names its authoring lane: `escalated-reseed` is written by planning exits whose every
 * site also nulls `nextRecoveryAt` — `triage.ts` spec/transient/unknown exhaustion and its missing-
 * `PROMPT.md` escalation, `scheduler.ts` filesystem-validation exhaustion, `self-healing.ts`
 * planning-handoff transport loss — while the execution lane's reseeds now carry
 * `escalated-execution-reseed` and never reach this leg. See the note on
 * {@link taskCarriesPlanningSpecTimeoutEvidence} for the collision that made the value, and not the status,
 * the discriminator.
 */
export function taskCarriesPlanningExhaustionEvidence(
  task: PlanningExhaustionEvidenceTask,
): boolean {
  return taskCarriesPlanningSpecTimeoutEvidence(task)
    || PLANNING_AUTHORING_EXHAUSTION_ERROR_MARKERS.some((marker) => includesMarker(task.error, marker));
}

/*
FNXC:ReseedLaneDiscriminator 2026-11-12-14:54 (RUFU-575 code review P0):
The disposition leg used to read `recoveryDisposition === "escalated-reseed"` alone, and that single
comparison was wrong because the value had two authors. The execution lane wrote it too —
`reseedExhaustedTransientExecution` and the stale-assistant-continuation exhaustion in
`executor/run-implementation.ts`, `executor/non-continuable-session.ts`,
`executor/worktree-branch-conflict-handle.ts`, `executor/required-artifact-recovery.ts`, and
`self-healing.ts`'s branch-conflict reclaim reseed — and each of those writes `status: null` and moves the
card to its rebound lane, where the scheduler then stamps the waiting status: capacity/admission refusal
(`scheduler.ts` `formatConcurrencyLimitReason`) and dependency/overlap queueing both write
`status: "queued"` and touch nothing else. The value is cleared only when the executor actually claims the
card, so it is on the row for the entire wait. The resulting row — planning column, `queued`, `error: null`,
`escalated-reseed` — matched fixture F3 on every field this predicate and the wedge arm read, so a fully-
specified card merely waiting for a slot alerted as "the planning run exhausted before it wrote a usable
specification" and, worse, an operator Retry answered it with `status: "needs-replan"`: a fresh planning
pass on a card whose spec and steps were intact, where the honest pre-change answer was a refusal naming
`queued`. That is the RUFU-372/RUFU-300 mistake in the other direction — capacity waits announcing as
failures — and a status-list guard could not catch it because the executor's own queued stamp produces the
planning lane's status.

The fix is at the value, not at any reader: `escalated-execution-reseed` is now the execution lane's value
(see the field note in `types/task/task-core.ts`), so this leg reads the PLANNING value only and no surface
has to prove the lane a second time. Three constraints this keeps: F3 — the post-FN-9512 planning row —
stays admitted because the planning writers were not touched and the FN-9512 pins are byte-identical; the
board badge still says "Recovery reseeded" for both values, so the diagnostic that the claim-time clear
deliberately preserves across the queue wait is not lost; and this classification still takes no spec body,
because the discriminator is the row's own author, not the residue on disk.

Known bounded residue, stated rather than papered over: rows written before this value split carry the
shared `escalated-reseed` for either lane, so a pre-split EXECUTION reseed still waiting unclaimed is
readable as planning evidence. Nothing in the row separates them after the queue stamp — the status, the
nulled error, and the nulled `nextRecoveryAt` agree — and refusing the shared value outright would refuse
the post-FN-9512 planning population this class exists to serve. The executor's claim-time clear is what
drains the stale rows, one claim per card.
*/

/*
FNXC:PlanningStrandedRetry 2026-11-10-23:06 (RUFU-575):
The narrower predicate defined just below is what the WEDGE layer reads, and the asymmetry is the point.
`taskCarriesPlanningExhaustionEvidence` answers "may Retry re-arm this card", which is the broadest
question; the wedge answers "does anything else bring this card back", and for a row carrying the
authoring-park prefix something does — generic terminal-failure auto-recovery claims it, a contract two
existing engine tests pin on purpose. So the alert-visibility predicate sees the transient-spec sentence
and the FN-9512 escalated-reseed disposition only — never the execution lane's
`escalated-execution-reseed`, whose card was handed back to its graph role instead of stranded. Do not
collapse the two predicates: the day the wedge
reads the broad one, `task-wedge-planning-fence.test.ts` and `task-wedge-deterministic-spec.test.ts` go
red over a recovery that is still running, which is exactly how RUFU-288's withheld alert was born.
*/
/**
 * Whether the row proves a planning run whose ONLY remaining path is an operator Retry: the transient
 * spec-timeout sentence FN-9512's producer no longer writes, or the PLANNING lane's escalated-reseed
 * disposition (whose writers all null `nextRecoveryAt`). The execution lane's reseeds carry
 * `escalated-execution-reseed` and are not evidence here. See the two notes above: one names the lane
 * collision this predicate must not read, the other why the authoring park is excluded.
 */
export function taskCarriesPlanningSpecTimeoutEvidence(
  task: PlanningExhaustionEvidenceTask,
): boolean {
  if (task.recoveryDisposition === "escalated-reseed") return true;
  return PLANNING_SPEC_TIMEOUT_ERROR_MARKERS.some((marker) => includesMarker(task.error, marker));
}

/** Marker test shared by both predicates: a non-empty string error, substring match, no parsing. */
function includesMarker(error: unknown, marker: string): boolean {
  return typeof error === "string" && error.length > 0 && error.includes(marker);
}

export type PlanningStrandedRetryClassification =
  /**
   * `via` names the EVIDENCE that admitted the card, so every surface can narrate what actually happened
   * from one source instead of each asserting "the planning run exhausted" — a sentence RUFU-1050's cards
   * make false, since their planning run finished and it was the graph row that stopped being taken. It is
   * descriptive only: no branch may key behaviour off it, and one classification still produces one patch.
   */
  | { kind: "planning-stranded"; via: PlanningStrandedRetryAdmission }
  | { kind: "not-planning-stranded"; reason: PlanningStrandedRetryRefusal };

/** Which of the three evidence families admitted the card. Closed, and never a status guess. */
export type PlanningStrandedRetryAdmission =
  /** The planning run's own exhaustion marker or escalated-reseed disposition (RUFU-575's shape). */
  | "planning-exhaustion-evidence"
  /** The owning pass measured this card's graph row as unclaimed (RUFU-1050's shape). */
  | "unclaimed-graph-work-episode"
  /**
   * A dead plan continuation row proves the planning session ended before completion while the task row
   * stayed clean (RUFU-1255's shape). Admitted only together with `status` NULL — see
   * {@link hasDeadPlanningContinuation}.
   */
  | "dead-plan-continuation";

/**
 * Why a card is NOT this retry class, so a retry surface can answer "why not" and keep naming the real
 * status in its refusal. CLOSED, and it has no spec-body member (see the module note).
 */
export type PlanningStrandedRetryRefusal =
  | "no-column-model"
  | "unknown-column"
  | "not-planning-column"
  | "status-owned-by-another-lane"
  | "operator-held"
  | "recovery-scheduled"
  | "no-planning-exhaustion-evidence"
  /*
  FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255):
  A MEASURED negative: the caller supplied a continuation feed (an array, even empty) and no row
  qualified. It is deliberately a different literal from `no-planning-exhaustion-evidence`, which now
  means "the continuation feed was not measured" — folding the two would hide the new class inside the
  old refusal, exactly the trap the spec names, and would leave an operator reading "no exhaustion
  evidence" about a card whose feed WAS read.
  */
  | "no-dead-plan-continuation-evidence";

/**
 * Statuses in which a stranded planning card exists. Each is a real observed owner of the reported rows,
 * and the exclusion list is what keeps this from being a global reclassification of `queued`:
 *
 * - `queued` — the scheduler's overlap/capacity stamp, and the shape SANE-282 was found in. Legitimate
 *   `queued` cards carry no exhaustion evidence and are refused by that leg, not by their status.
 * - `needs-replan` — SANE-524's shape, and what the post-FN-9512 producers write.
 * - `failed` / `stuck-killed` — a legacy `PLANNING_FAILED_EXHAUSTED:` park. Already accepted by the CLI
 *   and the tool, but the board refuses them for a planning card and answers with a destructive restart.
 *
 * `planning` is NEVER admitted: that is the live planner claim
 * (`claimPlanningStateUnlessDispatchClaimed` in `triage.ts`), and re-arming under a running planner
 * would race it. Every WIP/review/merge-active status is refused by the same leg — those lanes own
 * their own recovery.
 */
function statusIsStrandedPlanningStatus(status: Task["status"] | undefined | null): boolean {
  return status === "queued" || status === "needs-replan" || status === "failed" || status === "stuck-killed";
}

export type PlanningStrandedRetryTask = Pick<Task,
  | "column"
  | "status"
  | "error"
  | "recoveryDisposition"
  | "paused"
  | "userPaused"
  | "nextRecoveryAt"
  // Read ONLY for the RUFU-1050 unclaimed-episode leg below; nothing here inspects a spec body.
  | "sourceMetadata">;

/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
A card whose graph continuation waits on planning while its `status` is NULL is the SAME operator problem
as an exhausted planning run — the card sits in its planning lane and nothing will move it — but it is the
same problem with the OPPOSITE-looking row: `status: null` is what a HEALTHY waiting card looks like, so an
admission leg written as `status == null && planning lane` would let `fn task retry` re-plan every healthy
newly-triaged card on the board. The episode the owning pass writes is therefore load-bearing: it is the
measurement, not a guess. A card nobody measured keeps its existing refusal.

Why the episode is trustworthy here: its only author is `reconcile-unclaimed-graph-work`, whose own ladder
refuses anything a live session, a lease holder, a human hold, an unaged row, or the FIFO window owns. The
Retry then does two things at once: it re-arms `needs-replan` (this module's existing patch) and it clears
the episode (through the shared `buildManualRetryResetPatch`), so the pass gets a fresh budget to prove the
row unhealthy again — RUFU-395's rule that a Retry which leaves the register behind is not an exit.
*/
function taskCarriesUnclaimedPlanningWait(task: Pick<Task, "sourceMetadata">): boolean {
  const metadata = task.sourceMetadata as Record<string, unknown> | null | undefined;
  const episode = metadata?.[UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY] as { code?: unknown } | undefined;
  return typeof episode?.code === "string" && episode.code.length > 0;
}

/**
 * Whether this card is stranded in its own planning lane by an exhausted planning run.
 *
 * Every refusal is its own named leg so no surface re-derives the answer and none can collapse two
 * different reasons into one "no":
 * - `no-column-model` / `unknown-column` — the IR cannot answer placement questions, or the card stands
 *   in a column the workflow does not declare.
 * - `not-planning-column` — the lane must be a pre-execution (hold/intake) lane AND the workflow must
 *   actually place a planning node in it (`workflowPlansInColumn`). WIP, review, merge and terminal lanes
 *   answer their own recovery; a card that carries the marker but sits elsewhere is not this class.
 * - `status-owned-by-another-lane` — see {@link statusIsStrandedPlanningStatus}.
 * - `operator-held` — a human or engine pause owns the card; a Retry that lifted it would silently
 *   overrule the hold, and neither pause reason this class appears under is in
 *   `buildAutoPauseClearPatch`'s engine-park allowlist.
 * - `recovery-scheduled` — a future `nextRecoveryAt` means the bounded scheduler retry owns the next
 *   attempt, and the wedge layer must stay silent for the same reason.
 * - `no-planning-exhaustion-evidence` — the leg that keeps a healthy capacity- or overlap-throttled
 *   `queued` card (the shape this task's own card logged as `queued - maxConcurrent capacity exhausted`)
 *   out of the class. An unclaimed-graph-work episode written by the owning pass satisfies this leg the
 *   same way an exhaustion marker does: it is measured row evidence, not a status guess (RUFU-1050).
 *
 * ADMISSION ALSO ACCEPTS THE UNCLAIMED SHAPE (RUFU-1050): a card in its planning lane whose `status` is
 * NULL, refused here by the status leg for fifteen years of healthy waiting, is admitted once the owning
 * pass has MEASURED its continuation as unclaimed. The episode — not the NULL status — is the evidence, so
 * an unmeasured healthy card is refused byte-for-byte as before, and all four surfaces still answer from
 * this one function rather than re-deriving retryability from private status unions.
 *
 * FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255): THE THIRD PROOF, and its conjunction.
 * `planContinuations` is the optional feed of this card's `kind: "task"` work-item rows; ABSENT means
 * "not measured", so an old caller keeps the pre-change verdict byte-for-byte. The leg admits when
 * `task.status` is null/undefined AND {@link hasDeadPlanningContinuation} is true, and that conjunction —
 * never either half — is the safety: a dead row alone would sweep in a card whose dead row is ancient
 * history behind a healthy `queued`/`planning` re-run (the RUFU-575 code-review P0 family), while a NULL
 * status alone is every healthy newly-triaged card. Widening `statusIsStrandedPlanningStatus` to accept
 * NULL is the explicitly forbidden solution for exactly that reason and this is why the NULL test lives
 * HERE, beside the dead-row proof, instead of in the status list. The exhausted-status population keeps
 * its precedence: exhaustion evidence still answers `via` first, the RUFU-1050 episode second, the dead
 * row only when neither spoke.
 */
export function classifyPlanningStrandedRetry(input: {
  task: PlanningStrandedRetryTask;
  ir: WorkflowIr | undefined;
  now?: number;
  /**
   * The card's `kind: "task"` work-item rows, read by the caller through its own store. ABSENT means
   * the feed was not measured and the RUFU-1255 leg cannot speak; an empty array means it WAS measured
   * and found nothing, which changes the refusal's NAME only, never the verdict.
   */
  planContinuations?: readonly PlanningStrandedRetryContinuation[] | null;
}): PlanningStrandedRetryClassification {
  const { task, ir } = input;
  if (!ir || !workflowDeclaresColumnModel(ir)) return { kind: "not-planning-stranded", reason: "no-column-model" };
  const column = (ir as WorkflowIrV2).columns?.find((entry) => entry.id === task.column);
  if (!column) return { kind: "not-planning-stranded", reason: "unknown-column" };

  const flags = resolveColumnFlags(column);
  const isPreExecutionLane = (flags.hold === true || flags.intake === true)
    && flags.countsTowardWip !== true
    && flags.mergeBlocker !== true
    && flags.humanReview !== true
    && flags.complete !== true;
  if (!isPreExecutionLane || !workflowPlansInColumn(ir, task.column)) {
    return { kind: "not-planning-stranded", reason: "not-planning-column" };
  }

  // RUFU-1255's conjunction, computed once: the dead-row proof joins ONLY a status that names no lane.
  const planContinuationsMeasured = Array.isArray(input.planContinuations);
  const statusNamesNoLane = task.status === null || task.status === undefined;
  const deadPlanContinuation = statusNamesNoLane
    && planContinuationsMeasured
    && hasDeadPlanningContinuation(input.planContinuations);

  if (!statusIsStrandedPlanningStatus(task.status)
    && !taskCarriesUnclaimedPlanningWait(task)
    && !deadPlanContinuation) {
    /*
    A status that names no lane (NULL/undefined) is refused here today, and that literal stays for every
    caller that measured no continuation feed. When the feed WAS measured and nothing qualified, the
    refusal changes its name: "status owned by another lane" describes a card whose status speaks, while
    this card's status says nothing and the reason it is still refused is the feed we just read. A refusal
    that borrows the old name would hide the new class inside the old one (the trap the spec names).

    `no-dead-plan-continuation-evidence` always names the PROOF FAMILY that was measured and did not
    qualify — a qualifying row AND a status that names no lane — never the bare row: a `queued` card that
    carries a dead row is refused by the evidence leg under this same literal, because `queued` is the
    scheduler's status and this class never overrides a lane owner.
    */
    return {
      kind: "not-planning-stranded",
      reason: statusNamesNoLane
        && planContinuationsMeasured
        && !taskCarriesPlanningExhaustionEvidence(task)
        && !taskCarriesUnclaimedPlanningWait(task)
        ? "no-dead-plan-continuation-evidence"
        : "status-owned-by-another-lane",
    };
  }
  if (task.userPaused === true || task.paused === true) return { kind: "not-planning-stranded", reason: "operator-held" };
  const now = input.now ?? Date.now();
  const nextRecoveryAt = Date.parse(task.nextRecoveryAt ?? "");
  if (Number.isFinite(nextRecoveryAt) && nextRecoveryAt > now) return { kind: "not-planning-stranded", reason: "recovery-scheduled" };
  // The episode IS the exhaustion evidence for the unclaimed shape, so it satisfies the evidence leg rather
  // than being refused by it; a card with neither is refused exactly as before.
  if (!taskCarriesPlanningExhaustionEvidence(task) && !taskCarriesUnclaimedPlanningWait(task) && !deadPlanContinuation) {
    /*
    "We asked the continuation feed and the answer was no" and "the feed was never measured" are different
    facts and must not share a refusal (RUFU-476's absent-vs-not-evaluated discipline): a caller that
    read the rows gets `no-dead-plan-continuation-evidence`, while an old caller that passed nothing keeps
    `no-planning-exhaustion-evidence` byte-for-byte, which is what the wedge-facing and reliability tests
    pin.
    */
    return {
      kind: "not-planning-stranded",
      reason: planContinuationsMeasured ? "no-dead-plan-continuation-evidence" : "no-planning-exhaustion-evidence",
    };
  }

  return {
    kind: "planning-stranded",
    via: taskCarriesPlanningExhaustionEvidence(task)
      ? "planning-exhaustion-evidence"
      : taskCarriesUnclaimedPlanningWait(task)
        ? "unclaimed-graph-work-episode"
        : "dead-plan-continuation",
  };
}

/**
 * The clause each surface puts in its own History line, derived from the evidence that admitted the card.
 *
 * FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050): four surfaces each carried their own copy of
 * "planning run exhausted in <column>", which RUFU-1050's cards make FALSE — their planning run completed,
 * and it was the graph row that no consumer would take. A card whose History claims a failure that did not
 * happen is the defect class this module exists to close, so the sentence is generated here and every
 * surface keeps only its own transport prefix ("from CLI", "via chat tool"). One classification, one
 * patch, one narration.
 */
export function describePlanningStrandedRetryAdmission(
  admission: PlanningStrandedRetryAdmission,
  column: string,
): string {
  if (admission === "unclaimed-graph-work-episode") {
    return `graph work waiting on planning in ${column} was claimed by no consumer`;
  }
  /*
  FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255):
  These cards' planning session ENDED; nothing exhausted, and no `task.error` sentence exists on them at
  all. Reusing "planning run exhausted in <column>" would print a failure the row does not carry — the
  same false-History defect RUFU-1050 named for the unclaimed shape — so this clause says what the dead
  row proves and deliberately contains no form of "exhausted".
  */
  if (admission === "dead-plan-continuation") {
    return `planning session ended before the plan completed in ${column}`;
  }
  return `planning run exhausted in ${column}`;
}

/** The re-arm patch — exactly these keys, and nothing else. */
export type PlanningStrandedRetryPatch = Pick<Task,
  | "status"
  | "error"
  | "recoveryRetryCount"
  | "nextRecoveryAt"
  | "recoveryDisposition"
  | "planningFailure">;

/**
 * The non-destructive re-arm, and the whole deliverable in six keys: `status: "needs-replan"` is the
 * re-admission request the planner and the scheduler already honour
 * (`isTaskAwaitingPlanning` / `AWAITING_PLANNING_STATUSES` treat it as awaiting planning, and triage's
 * todo rediscovery consumes it), while `null` would name no owner at all. The stale error and the
 * planning recovery bookkeeping go with it, because a row that still carries the exhausted run's error
 * or counters keeps looking like the failure the operator just asked to redo.
 *
 * It deliberately does NOT name `column`, `steps`, `currentStep`, `promptContent`, `worktree`, `branch`,
 * `baseBranch`, `baseCommitSha`, `sessionFile`, `blockedBy`, `overlapBlockedBy`, or any merge/worktree
 * field. `PROMPT.md` is never written or deleted — the next planner pass decides whether to keep or
 * overwrite the body it finds, which is what makes a missing or seed-only spec an ordinary input rather
 * than a special case. `blockedBy`/`overlapBlockedBy` stay untouched because the scheduler owns the queue.
 *
 * Surfaces compose this with the shared `buildManualRetryResetPatch` / `applyRetryReset` exactly as they
 * already do for every other retry class, so the retry counters keep one owner.
 */
export function buildPlanningStrandedRetryPatch(
  _task: Pick<Task, "column" | "status">,
): PlanningStrandedRetryPatch {
  return {
    status: "needs-replan",
    error: null as unknown as Task["error"],
    recoveryRetryCount: null as unknown as Task["recoveryRetryCount"],
    nextRecoveryAt: null as unknown as Task["nextRecoveryAt"],
    recoveryDisposition: null as unknown as Task["recoveryDisposition"],
    planningFailure: null as unknown as Task["planningFailure"],
  };
}
