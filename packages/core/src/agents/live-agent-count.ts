import { ACTIVE_MERGE_PIPELINE_STATUSES } from "../merge/active-merge-status.js";
import type { TraitFlags } from "../workflows/trait-types.js";
import type { Task } from "../types.js";
import type { WorkflowIr } from "../workflows/workflow-ir-types.js";
import { columnHasFlag } from "../workflows/workflow-lifecycle-traits.js";
import { classifyReviewLease, PLAN_REVIEW_LEASE_STALENESS_MS } from "../workflows/workflow-step-results.js";
import { isOperatorClosureDisposition, isTaskExternallyBlocked } from "../tasks/task-external-block.js";

export type RunningAgentCountSource = (projectIds: readonly string[]) => Promise<Record<string, number>> | Record<string, number>;

/** Terminal classification supplied by a workflow-IR or board-flags enricher. */
export type ColumnTerminalKind = "none" | "complete" | "archived";

/**
 * The deliberately small, pure shape used by all top-level live-agent counts.
 * Store- and board-backed callers must attach trait-derived fields first.
 */
export type RunningAgentTaskShape = Pick<Task, "column" | "status" | "paused" | "userPaused" | "sessionFile" | "checkedOutBy"> & Partial<Pick<Task, "workflowStepResults" | "externalBlock">> & {
  columnTerminalKind?: ColumnTerminalKind;
  /** Trait-derived intake/hold membership, used by {@link isWaitingAgentTask}. */
  columnIsIntakeOrHold?: boolean;
  /** Trait-derived WIP membership; legacy fixtures fall back to in-progress. */
  columnCountsTowardWip?: boolean;
  /** Trait-derived review/merge membership; active merge statuses are live only here. */
  columnIsReviewOrMerge?: boolean;
  /**
   * Process-liveness proof for `status:"planning"`. Supplied by store-backed capacity
   * callers; absent means a flag-less legacy caller that cannot observe planners.
   */
  planningIsLive?: boolean;
  /*
  FNXC:ExternalBlock 2026-10-19-20:18 (RUFU-374) / FNXC:OverlapScheduling 2026-09-09-00:40 (RUFU-200):
  DOWNGRADE-ONLY checkout proof, consumed by BOTH capacity dimensions: `isWorktreeCapacityHolder`
  (a retained checkout's `maxWorktrees` slot) and the external-block branch of
  {@link isRunningAgentTask} (a frozen card's `maxConcurrent` slot).

  `true` ONLY when the caller proved the card owns nothing protectable: either it retains no
  `worktree`/`workspaceWorktrees` path at all, or git proved every retained repository checkout is
  a clean tree AND zero commits ahead of its base. Absent or `false` means "holder" (fail-closed):
  a caller that could not obtain the proof must keep the historical counting, because the cost of a
  wrong downgrade is releasing a slot that still protects someone's uncommitted or unmerged work.

  The engine computes it in `persistedWorktreeHolderTaskIdsFromStore` (worktree dimension) and in
  `enrichedTopLevelAgentTasksFromStore` (agent dimension) from the shared `CheckoutEmptinessProver`
  cache. Only those store-backed layers may set it: a serialized board row erases the difference
  between "no checkout" and "the column was not fetched", so the pure predicate must never read
  `worktree`/`workspaceWorktrees` directly and infer absence from a missing field.
  */
  checkoutProvenEmpty?: boolean;
};

/*
FNXC:ConcurrencyIndicators 2026-08-03-12:00:
FN-8453 / GitHub #2359 defines Running as a live top-level working agent, not a
board-column or worktree-holder count. Every production store- or board-backed
consumer enriches this pure shape from workflow traits before it counts; the
literal terminal fallback exists only for legacy fixtures while no IR is loaded.

FNXC:ConcurrencyIndicators 2026-07-21-19:00:
Unpaused WIP membership is sufficient for execute Running. sessionFile is not a
persisted task column (absent from TaskRow, listTasks slim, and board payloads),
so requiring sessionFile/checkedOutBy undercounted footer Running (e.g. 1 of 23)
and under-claimed admission capacity. Pause/user-pause and terminal traits still
exclude parked shells; durable session/checkout remain optional positive signals
but are not required for WIP.
*/
const ACTIVE_IN_REVIEW_AGENT_STATUSES = new Set([
  ...ACTIVE_MERGE_PIPELINE_STATUSES,
  "fixing",
]);

let runningAgentCountSource: RunningAgentCountSource | undefined;

export function setRunningAgentCountSource(fn: RunningAgentCountSource | undefined): void {
  runningAgentCountSource = fn;
}

export function getRunningAgentCountSource(): RunningAgentCountSource | undefined {
  return runningAgentCountSource;
}

export interface RunningAgentCounts {
  currentlyActive: number;
  projectsActive: Record<string, number>;
}

/** Resolve the terminal classification of one column from its workflow IR. */
export function resolveColumnTerminalKind(columnId: string, ir: WorkflowIr): ColumnTerminalKind {
  if (columnHasFlag(ir, columnId, "archived")) return "archived";
  if (columnHasFlag(ir, columnId, "complete")) return "complete";
  return "none";
}

/*
FNXC:WorkflowLifecycleColumns 2026-07-30-10:20 (Phase C convergence — live-agent-count.ts):

THE PRE-IMPLEMENTATION FALLBACK, named once instead of spelled out at two call sites.

DELIBERATE-LITERAL, and the reason is not "we ran out of time": this is the answer used when
the caller supplies NO trait flags at all. There is nothing to resolve from. `enrich...FromFlags`
exists precisely for callers that have board-column flags rather than an IR (the dashboard
footer), and a column missing from that flag map is the renamed-or-undeclared case.

Converting it would mean deciding what an ABSENT flag set means, and "not intake" is as much a
guess as "todo is intake" — either choice silently moves an operator-visible count. The two
counts this feeds (Running and Waiting) are complements over the same rows, so a card matching
neither arm is reported as neither running nor waiting and the footer's queued total
under-reports it. Guessing here is worse than the known legacy answer.

The real fix for a renamed board is at the CALLER: supply flags (or use
`enrichRunningAgentTaskShape`, which takes the IR and resolves every role by trait). This
fallback only has to keep behaving exactly as it did for legacy rows.

Both former literal sites now share this function, so the pair cannot drift apart — they were
two hand-written copies of one rule, and line 84 answering differently from line 143 would put
a card in both counts or neither.
*/
const LEGACY_PRE_IMPLEMENTATION_COLUMN_IDS: ReadonlySet<string> = new Set(["triage", "todo"]);
const LEGACY_WIP_COLUMN_ID = "in-progress";

/** Legacy-vocabulary "is this column a planner lane?", for callers that supply no traits. */
function isLegacyPreImplementationColumn(columnId: string): boolean {
  return LEGACY_PRE_IMPLEMENTATION_COLUMN_IDS.has(columnId);
}

/** Attach the workflow traits required by the pure Running and Waiting predicates. */
export function enrichRunningAgentTaskShape<T extends RunningAgentTaskShape>(task: T, ir: WorkflowIr): T & Required<Pick<RunningAgentTaskShape, "columnTerminalKind" | "columnIsIntakeOrHold" | "columnCountsTowardWip" | "columnIsReviewOrMerge">> {
  return {
    ...task,
    columnTerminalKind: resolveColumnTerminalKind(task.column, ir),
    columnIsIntakeOrHold: columnHasFlag(ir, task.column, "intake") || columnHasFlag(ir, task.column, "hold"),
    columnCountsTowardWip: columnHasFlag(ir, task.column, "countsTowardWip"),
    columnIsReviewOrMerge: columnHasFlag(ir, task.column, "mergeOrchestration") || columnHasFlag(ir, task.column, "mergeBlocker"),
  };
}

/** Attach the same traits from dashboard board-column flags without loading an IR. */
/*
FNXC:ConcurrencyIndicators 2026-07-30-03:40 DELIBERATE-LITERAL: the no-enrichment fallback only.
Every literal below sits after a `??` or a `flags ? … :` — it is reached ONLY when the caller
supplied no trait flags and no enriched shape, which is the case the enrichers exist to remove.
There is nothing to resolve from in that state, so converting is not possible; the choice is only
between the known legacy answer and a different guess.

That choice is not neutral here. Running and Waiting are COMPLEMENTS over the same rows, so a card
matching neither arm is reported as neither running nor waiting and the footer's queued total
silently under-reports it. Guessing "not WIP" or "not review" is therefore worse than the legacy id,
which at least matches every pre-rename board.

The fix for a renamed board is at the CALLER — pass flags, or use `enrichRunningAgentTaskShape`,
which takes the IR and resolves every role by trait. Same reasoning as the marker above
`isLegacyPreImplementationColumn`, which this file already records.
*/
export function enrichRunningAgentTaskShapeFromFlags<T extends RunningAgentTaskShape>(task: T, flags?: Pick<TraitFlags, "complete" | "archived" | "intake" | "hold" | "countsTowardWip" | "mergeOrchestration" | "mergeBlocker">): T & Required<Pick<RunningAgentTaskShape, "columnTerminalKind" | "columnIsIntakeOrHold" | "columnCountsTowardWip" | "columnIsReviewOrMerge">> {
  return {
    ...task,
    columnTerminalKind: flags?.archived ? "archived" : flags?.complete ? "complete" : "none",
    columnIsIntakeOrHold: flags ? flags.intake === true || flags.hold === true : isLegacyPreImplementationColumn(task.column),
    columnCountsTowardWip: flags ? flags.countsTowardWip === true : task.column === LEGACY_WIP_COLUMN_ID,
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-29-23:10 (reason now at
    `isLegacyPreImplementationColumn`): these id fallbacks are REACHABLE, not fixture-only —
    a column absent from the board's flag map is the renamed-or-undeclared case. Supply flags
    rather than relying on them.
    */
    columnIsReviewOrMerge: flags ? flags.mergeOrchestration === true || flags.mergeBlocker === true : task.column === "in-review",
  };
}

/*
FNXC:ConcurrencyIndicators 2026-07-22-05:45:
Lane-owned optional gates (Code Review / Browser Verification / Plan Review) run their reviewer
session with task.status left null — the durable live signal is the step's `pending`
workflow-step-result lease (U3/KTD-4; FN-8492 fails orphaned leases, so pending ≈ live).
Without counting it, an In Review column with one MERGING task and one live CODE REVIEW task
showed 1/2 processing, and admission under-counted the live reviewer. A pending lease on an
unpaused, non-terminal row counts as Running everywhere the shared predicate is used.

FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616):
`pending ≈ live` was only true while FN-8492 could always rewrite an orphan, and it never was.
The arm asked for the STATUS word alone, so any `pending` row — ownerless, undated, or written
weeks ago — held a `maxConcurrent` slot forever, which is the same leak `FNXC:CapacitySlotLeak
2026-09-19-04:07` closed for the planning arm. Measured on this host at 22:46Z: `claimed` was
pinned at the cap while `processingCount` was 0 and no session existed to be behind the claim.

The arm now asks the question the review-gate lease protocol already answers, through
`classifyReviewLease` and its `PLAN_REVIEW_LEASE_STALENESS_MS` floor: owner + `startedAt` inside
the floor → a live gate (`adopt`); past the floor, ownerless, or undated → `reclaim`, i.e. a
dead lease that consumes nothing. The floor is reused, not re-declared — a second number here
would be a second opinion about the same lease.

`localNode` is deliberately NOT passed. The pre-boot narrowing (a lease stamped with THIS node
whose `startedAt` predates this process is provably dead immediately) needs cluster identity that
this pure core predicate does not have; engine callers that own it keep it. Without it a dead
local lease is de-counted after the floor instead of instantly, which is the conservative
half of the trade — a slot held 15 minutes too long, never one released from a live reviewer.
*/
function hasLiveWorkflowStepLease(task: RunningAgentTaskShape, now: number): boolean {
  const results = task.workflowStepResults;
  if (!results) return false;
  for (const result of results) {
    if (result.status !== "pending") continue;
    if (classifyReviewLease(results, result.workflowStepId, now, PLAN_REVIEW_LEASE_STALENESS_MS).kind === "adopt") {
      return true;
    }
  }
  return false;
}

/*
FNXC:ConcurrencyIndicators 2026-07-30-03:40 DELIBERATE-LITERAL: the no-enrichment fallback only.
Full rationale at the first marker of this name above (enrichRunningAgentTaskShapeFromFlags): these
legacy-id literals are the flag-less fallback the enrichers exist to remove; converting here would
guess, and a wrong guess under-reports the queued total. Fix at the CALLER by passing flags/IR.
*/
function terminalKind(task: RunningAgentTaskShape): ColumnTerminalKind {
  // Legacy literals are intentionally fixture-only degradation when workflow IR is unavailable.
  return task.columnTerminalKind ?? (task.column === "done" ? "complete" : task.column === "archived" ? "archived" : "none");
}

/*
FNXC:ConcurrencyIndicators 2026-08-01-19:22:
Failed WIP parks (honest-blocked, graph parse failure, exhausted recovery) remain in the
WIP column until an operator or rebound moves them, but they are not live agents. Counting
them filled maxWorktrees/maxConcurrent and blocked ready work (e.g. FN-8704 sitting
in-progress/failed while todos waited on capacity). Match review-lane semantics, which
already exclude status:"failed" from active merge holders.

FNXC:ColumnCapacity 2026-10-10-19:34 (RUFU-362):
That decision was only ever applied to the AGENT-capacity dimension, so the same dead rows
still consumed COLUMN WIP slots. Measured on production project saneca: `in-progress` held
three rows and all three were status:"failed", so the pooled check reported the lane full,
every todo→in-progress move was refused `capacity-exhausted`, and the graph re-suspended on
`waitReason:"capacity"` 294 times in 30 minutes with zero board-wide moves.

This predicate is now the ONLY spelling of the rule, consumed by four groups that must
agree or the board freezes again:
1. the agent-capacity predicate {@link isRunningAgentTask} (FN-8704's original home);
2. both column-capacity counters (`countActiveInCapacitySlotSyncImpl` /
   `countActiveInCapacitySlotAsyncImpl`), i.e. the in-transaction arbitration behind every
   column crossing, drag-and-drop, promote and scheduler release;
3. the hold/release sweep's mirror (`countCapacitySlot`), whose own header claims it
   "mirrors the in-txn count";
4. the dashboard workflow-switcher phase counts (`computeWorkflowStatusCounts`).

Scope of the atom, deliberately: the failed check ONLY. `isRunningAgentTask` additionally
drops paused, stale-planning and external-blocked rows, and none of those change what
occupies a COLUMN slot — adopting it wholesale would be a much larger scheduling change.
Failed rows stay RENDERED in their lane (the FN-8704 debris rule); they only stop holding a
slot, so an operator still sees what failed and can retry or clean it up.
*/
/**
 * The minimum row shape {@link isFailedWipPark} answers for. Deliberately wider than
 * `Pick<Task, "status">`: both store counters call the predicate directly on their SQL projection,
 * where `project.tasks.status` is a nullable column, while a hydrated `Task` expresses the same
 * absence as `undefined`. A narrower signature would force every counter to coalesce `null` before
 * asking a question whose answer cannot change, and a coalescing step in front of a guard is exactly
 * the kind of ceremony that gets dropped by the next caller.
 */
export type FailedWipParkShape = {
  /** SQL NULL for store projections; `undefined` for hydrated rows. Neither is a live occupant. */
  status?: string | null;
};

/** A `status:"failed"` row is operator-visible debris, not a live capacity holder. */
export function isFailedWipPark(task: FailedWipParkShape): boolean {
  return task.status === "failed";
}

/**
 * Returns true only for a live, unpaused top-level agent.
 * Planning may run in any non-terminal workflow column. Unpaused WIP columns
 * count as execute holders (sessionFile is not on the board/DB row path).
 * Active review/merge statuses count only in review/merge columns.
 * A live `pending` workflow-step lease (e.g. an in-flight Code Review gate)
 * counts in any non-terminal column, since gate sessions run with null status.
 * A parked `failed` row never counts, even in WIP — failed WIP is operator-
 * visible debris, not a live agent (must not consume maxWorktrees/maxConcurrent).
 */
/*
FNXC:ConcurrencyIndicators 2026-07-30-03:40 DELIBERATE-LITERAL: the no-enrichment fallback only.
Full rationale at the first marker of this name above (enrichRunningAgentTaskShapeFromFlags): these
legacy-id literals are the flag-less fallback the enrichers exist to remove; converting here would
guess, and a wrong guess under-reports the queued total. Fix at the CALLER by passing flags/IR.
*/
/*
FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616):
This function is now the SINGLE authority for why a row holds a running-agent slot, and
{@link isRunningAgentTask} is a projection over it. The two used to be one boolean whose arms
could only answer yes/no, so when the board froze at `claimed == maxConcurrent` with
`processingCount == 0` nothing could name the holder — the operator had a count and no cause
(RUFU-372 built exactly this vocabulary for the WIP side). Each arm now returns its own name, so
the audit row, the card's History line and this predicate quote one measurement instead of three
interpretations. The `[]` return is a verdict, not an absence of information: an empty list is how
a released slot is recorded.
*/
export function runningAgentTaskHoldReasons(
  task: RunningAgentTaskShape,
  now: number = Date.now(),
): RunningAgentHoldReason[] {
  if (terminalKind(task) !== "none") return [];
  /*
  FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
  A terminal-until-human park releases its slot, and it must be answered BEFORE the FN-209 arm below,
  because a closure park also satisfies `isTaskExternallyBlocked` - whichever arm answers first decides
  whether capacity is released, so ordering is the entire difference between the two outcomes.

  The arm below deliberately KEEPS a frozen card holding its slot, and the justification for that is a
  resource which still exists: Retry resumes into the checkout, not into a step lease. A closure park
  owns no such resource - its work has already landed or been withdrawn, and the operator action that
  ends it is a decision rather than a resume onto a working copy - so holding a slot protects nothing
  while other cards wait behind it.

  Measured 2026-10-12 across five projects, eight cards: claimed=1, processing=0, waiting=0 printed 496,
  35 and 506 times on three of them - every slot held by a card with no session, in a project with
  nothing else to run, while 40, 52, 67 and 90 cards waited behind a cap of one. One of the eight sat in
  done still holding one of two slots with its working copy long gone; on a shared branch group that is a
  leak the group has no other way to close.
  */
  if (isOperatorClosureDisposition(task)) return [];
  /*
  FNXC:ExternalBlock 2026-08-28-04:01:
  A non-terminal external block deliberately remains a capacity holder even though its durable
  pause fence prevents execution. Keeping maxConcurrent and maxWorktrees occupied ensures another
  card cannot take the worktree slot the operator expects Retry to resume onto.

  FNXC:ExternalBlock 2026-10-19-20:18 (RUFU-374):
  That justification only holds while there IS a checkout to resume into, and the unconditional
  `return true` never asked. Measured 2026-09-27T17:0xZ in production: four externally blocked cards
  (`AIWO-130`, `AIWO-132`, `BANKS-096`, `BANKS-097`) carried `checked_out_by=''`, no `worktree` value
  and no checkout lease, and their two slots froze both projects — `[plan] Plan throttled by
  running-agent cap: eligible=4 …, maxConcurrent=2, claimed=2, processing=0` printed 82 370 times,
  the FNXC:CapacitySlotLeak signature with no phantom planning row in sight. The protected resource
  was an empty `maxConcurrent` counter, so a card with no working copy of any repository stopped
  every remaining card in the project from planning.

  The branch therefore answers the same absence/emptiness question RUFU-200 asks for the worktree
  dimension, through the same downgrade-only `checkoutProvenEmpty` flag. Absent proof, `false`, an
  unknown verdict, or a prover that could not answer all keep the card holding — byte-identical to
  today for every flag-less caller (dashboard footer, CLI, the synchronous semaphore leak valve),
  which cannot run the engine-owned git prover and must stay conservative.

  Ordering is load-bearing twice over: this arm stays BEFORE the `paused` check (a freeze sets
  `paused: true`, so falling through would release every blocked card, proven or not, and a
  blocked+userPaused card must still resolve through the blocked arm), and it OWNS the whole answer
  for a blocked card rather than falling through to the liveness arms — Retry resumes into the
  checkout, not into a step lease, so nothing else about the row can change this verdict.
  */
  if (isTaskExternallyBlocked(task)) return task.checkoutProvenEmpty === true ? [] : ["external-block"];
  if (task.paused || task.userPaused) return [];
  // Rationale for excluding a dead park lives at `isFailedWipPark`, the single spelling.
  if (isFailedWipPark(task)) return [];
  /*
  FNXC:CapacitySlotLeak 2026-09-19-04:07:
  Requisito (relato do operador): "um card sem sessão viva não pode segurar vaga de capacidade; caso
  contrário o planejador se auto-bloqueia e o board inteiro congela".

  `status:"planning"` is a DURABLE row field, so it outlives a planner that was stuck-killed, died, or
  was never started. Counting it unconditionally as a live agent let orphaned planning rows pin every
  project slot and starve planning itself. Measured in production on 2026-09-18: 677
  "Plan throttled by running-agent cap" lines over ~2.8 h, 258 of them logging
  `claimed=2, processing=0` — two durable planning claims and NO planner in the process, while one
  eligible card waited (FUSI-018, idle 32 min). The slow repair path (`sweepStalePlanningStatuses`,
  20-minute grace) cleared two rows in the whole log and never unblocked that stall.

  Capacity now requires positive liveness proof for a planning claim, exactly as the review-status
  branch below already requires review/merge lane membership for its statuses. Lane membership cannot be the
  discriminator: a planning card is legitimately dispatched from either the intake or the hold lane, so
  only liveness separates a real planner from a stale status. `undefined` keeps the historical count for
  flag-less callers (dashboard footer, CLI, the synchronous semaphore leak valve) that cannot observe
  planner sessions; every store-backed engine capacity path supplies the flag.

  This cannot release a slot an EXECUTOR owns: `status:"planning"` means the scope is not finalized
  (`HARD_BLOCKING_TASK_STATUSES`), so the card is not dispatchable for execution until the status is
  cleared — the scheduler's planning-finished wake is guarded on `!task.status`. Known, accepted
  tradeoff: a planner on ANOTHER node is invisible to this process's registry, so its claim stops
  counting here and this node may admit one extra agent for the project; the durable status repair
  still clears the row later. That is strictly better than the whole board freezing for hours.
  */
  if (task.status === "planning") {
    if (task.planningIsLive === false) return [];
    /*
    FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616):
    `undefined` is the flag-less legacy path (dashboard footer, CLI, the synchronous semaphore leak
    valve) and keeps today's count; it is labelled `planning-no-proof` rather than folded in with a
    probe-confirmed claim, because the label is what tells an operator that the holder is a durable
    row that this process cannot see, not a planner it watched start.
    */
    return [task.planningIsLive === true ? "planning-live-probe" : "planning-no-proof"];
  }
  // Review statuses are not globally live: a stale status in intake/WIP must not consume capacity.
  if (ACTIVE_IN_REVIEW_AGENT_STATUSES.has(String(task.status ?? ""))) {
    /*
    FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616) — INVARIANT VERDICT, behaviour unchanged:
    This arm is lane membership, not liveness proof, and it stays that way on purpose. What protects
    the resource here is that the statuses it accepts (`merging`, `merging-pr`, review-pipeline
    statuses) are written by a lane that owns a durable artifact for their whole duration — the merge
    queue entry or the hosted-gate check — and each of those has its own bounded reclaim owner
    (FN-9304 absent-branch reconciliation, FN-8492 orphaned pending results, the merger's own retry
    budget). A status with neither a durable artifact nor a reclaim owner would be the leak class this
    card removes; this one has both, so it needs no new age bound.
    */
    return (task.columnIsReviewOrMerge ?? task.column === "in-review") ? ["review-merge-lane"] : [];
  }
  // A live gate-session lease (pending step result) is Running even with a null status.
  if (hasLiveWorkflowStepLease(task, now)) return ["pending-workflow-step-lease"];
  /*
  FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616) — INVARIANT VERDICT, behaviour unchanged:
  WIP-column membership also stays a membership arm, and the bound that makes it honest is upstream
  rather than inside this predicate: entering the WIP column is an in-transaction capacity
  arbitration (`countActiveInCapacitySlot*Impl` over this same predicate) that a card can only win by
  having a dispatch claim granted, and leaving it is owned by the release sweep. Narrowing this arm
  further is the change the `isFailedWipPark` header already declines — "adopting it wholesale would
  be a much larger scheduling change" — and RUFU-616's measured holders were a planning claim and a
  dead gate lease, never a WIP row, so this arm is recorded as not-in-question rather than edited to
  satisfy the generalisation.
  */
  const isWip = task.columnCountsTowardWip ?? task.column === LEGACY_WIP_COLUMN_ID;
  return isWip ? ["wip-column-membership"] : [];
}

/**
 * Why a row consumes a running-agent slot, in the fixed vocabulary Steps 1/4/6 of RUFU-616 share.
 * Empty means the row holds nothing: released, terminal, paused, failed debris, or a claim whose
 * proof is missing and whose age bound has passed. Values are stable identifiers destined for
 * `task:plan-admission-throttled` metadata, so renaming one is an audit-contract change.
 */
export type RunningAgentHoldReason =
  | "planning-live-probe"
  | "planning-no-proof"
  | "pending-workflow-step-lease"
  | "review-merge-lane"
  | "wip-column-membership"
  | "external-block";

/**
 * Returns true only for a live, unpaused top-level agent. A projection over
 * {@link runningAgentTaskHoldReasons}: one ladder decides, this answers, so a caller that only
 * needs the number can never disagree with the caller that wants the reason.
 *
 * `now` is injectable for tests. Never pass this function straight to `Array.prototype.filter`
 * — the callback's second argument would arrive as the array index and be read as a clock.
 */
export function isRunningAgentTask(task: RunningAgentTaskShape, now: number = Date.now()): boolean {
  return runningAgentTaskHoldReasons(task, now).length > 0;
}

/** Exact footer waiting membership: unpaused, non-terminal intake/hold work that is not live. */
export function isWaitingAgentTask(task: RunningAgentTaskShape): boolean {
  /*
  FNXC:ExternalBlock 2026-10-19-20:18 (RUFU-374): the blocked arm stays first and stays `false`.
  An external block is neither running nor waiting — its slot retention lives in the running arm —
  and the new checkout-proof release must not let a frozen card re-enter capacity through this
  door: it is not queued for dispatch, it is frozen awaiting an operator. The `||` order is part of
  that contract: short-circuiting here means the proof-aware running arm is never consulted for a
  blocked card, so a released block can only ever stop counting, never count as waiting work.
  */
  if (isTaskExternallyBlocked(task) || task.paused || task.userPaused || terminalKind(task) !== "none" || isRunningAgentTask(task)) return false;
  return task.columnIsIntakeOrHold ?? isLegacyPreImplementationColumn(task.column);
}

export function countRunningAgentTasks(tasks: readonly RunningAgentTaskShape[]): number {
  /*
  FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616):
  The clock is sampled ONCE for the whole list. Reading `Date.now()` per row made the verdict of a
  row sitting on the staleness floor depend on how long the rows before it took to classify, and it
  meant two callers counting the same list at the same instant could disagree about the cap.
  */
  const now = Date.now();
  return tasks.filter((task) => isRunningAgentTask(task, now)).length;
}

export function deriveRunningAgentCounts(perProject: Record<string, number>): RunningAgentCounts {
  const projectsActive: Record<string, number> = {};
  let currentlyActive = 0;
  for (const [projectId, rawCount] of Object.entries(perProject)) {
    const count = Number.isFinite(rawCount) ? Math.max(0, Math.trunc(rawCount)) : 0;
    currentlyActive += count;
    if (count > 0) projectsActive[projectId] = count;
  }
  return { currentlyActive, projectsActive };
}


