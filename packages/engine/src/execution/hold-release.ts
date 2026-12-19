/**
 * Hold/release sweep — the generalized scheduler (U6, KTD-10, R3 behavior half).
 *
 * Flag-ON, the scheduler's poll becomes a *hold/release sweep*: for each
 * workflow in use by live tasks, it finds cards resting at `hold`-trait columns
 * and evaluates their release condition:
 *
 *   - `manual`         — released ONLY by an explicit {@link promoteHeldTask}
 *                        call (U9's promote endpoint / CLI). The sweep never
 *                        auto-releases a manual hold.
 *   - `external-event` — released ONLY by {@link releaseHeldTaskByEvent} (a
 *                        webhook/API release, same shape as manual + an event
 *                        tag).
 *   - `timer`          — released when the injected clock passes the hold's
 *                        deadline (`columnMovedAt + durationMs`, or an explicit
 *                        `deadlineAt`). Fake-timer friendly (FN-5048): the clock
 *                        is injected, never `Date.now()` baked in.
 *   - `capacity`       — released when a downstream capacity (`wip`) column has a
 *                        free slot (same counting rules as the in-txn check).
 *   - `dependency`     — released when the card's dependencies are satisfied
 *                        (KTD-5: dependency task's column has the `complete`
 *                        trait flag in ITS resolved workflow; FN-5719 dual-accept
 *                        also honors the legacy completion signal, logging an
 *                        audit-diff when the two disagree).
 *
 * Eligible cards move via `store.moveTask(..., { moveSource: "scheduler" })`.
 * A scheduler move bypasses trait guards (it is substrate-driven) but the in-txn
 * capacity check is NOT a guard — it still runs (KTD-10), so two holds racing
 * into one slot serialize: exactly one commits, the other rejects with
 * `capacity-exhausted` and retries next sweep.
 *
 * Reservation ordering (KTD-10): for releases into a processing (capacity)
 * column, the sweep reserves worktree + semaphore slots BEFORE issuing the move
 * and releases the reservation if the move rejects on capacity — a card is never
 * moved into a column it cannot actually start in, and a semaphore-exhausted
 * interleaving leaves the card held with no commit.
 */

import {
  resolveColumnCapacity,
  resolveWipBudgetColumns,
  resolveColumnFlags,
  resolveColumnAdjacency,
  PLAN_REVIEW_GROUP_ID,
  resolveCapacityPoolId,
  isFailedWipPark,
  sortTasksByQueueOrder,
  TransitionRejectionError,
  resolveWorkflowIrForTask,
  prefetchWorkflowIrs,
  createCachedWorkflowIrReader,
  isUnplannedSeedPrompt,
  isDuplicateRedirectOnlyPrompt,
  isFastExecutionMode,
  PLAN_PREMISE_REJECTION_METADATA_KEY,
  isWorkflowOptionalGroupEnabled,
  isWorkItemClaimProvenNonLive,
  // FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315): the one kind-and-state slot predicate.
  occupiesTaskContinuationSlot,
  resolveEffectiveAutoMerge,
  isTaskBlockedOnApproval,
  isPlanReviewSatisfied,
  /* FNXC:HoldReleaseArmedPriority 2026-11-21-06:35 (RUFU-807 Step 3): the starvation episode's key and
   * reader, so the sweep can read a card's prior count off the row it already listed and clear only the
   * badges it authored. */
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  readHoldReleaseStarvationEpisode,
  /* FNXC:HoldReleaseArmedPriority 2026-11-21-08:25 (RUFU-807 Step 4): the episode shape the refusal
   * wording is handed, so the suffix takes the observation itself rather than a re-derived summary. */
  type TaskHoldReleaseStarvationEpisode,
  /* FNXC:HoldReleaseReadFields 2026-11-26-17:27 (RUFU-1207): the declared read-set type, so the pass
   * states which wide columns a release decision can address instead of receiving all of them. */
  type TaskListReadField,
  type PlanPremiseRejectionEpisode,
  /* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408 per-card decision gate. */
  isHumanPlanApprovalEnabled,
  isHumanPlanApprovalPending,
  /* FNXC:HoldReleasePassAudit 2026-11-30-13:41 (RUFU-1207 Step 2): the shared core window for a durable
   * notice that must stay countable without becoming one row per pass. Imported, never copied: a local
   * 6-hour literal is how two owners of one bound drift apart. */
  WEDGE_RENOTIFY_COOLDOWN_MS,
  type TaskStore,
  type Task,
  type TaskReleaseGateVerdict,
  type TaskWipRefusalGate,
  type WorkflowIr,
  type WorkflowIrNode,
  type WorkflowIrV2,
  type WorkflowIrColumn,
  type WorkflowSelectionCache,
  type WorkflowSelectionReadTally,
  type WorkflowDefinitionReadTally,
  type WorkflowIrResolverStore,
} from "@fusion/core";
/* FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): the claim-lapse decision and the
one window bag its occupancy reads receive. THIS file authors two of the six census reads — the armed
partition (1) and the Plan Review capacity-boundary exemption (6) — and passes the same bag to the
conditional seeds; the census lives in `workflows/claim-liveness.ts`, which is the only place that count
is stated. One question, one row, one opinion. */
import { workItemClaimOccupancyWindows } from "../workflows/claim-liveness.js";
/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
The sweep's two drop arms share the one classifier and the one emitter with every other store lane, so a
`write CONNECTION_ENDED` means the same thing here as it does in a heartbeat tick. See
`observability/store-drop-observation.ts` for what the row may and may not carry.
*/
import { reportStoreDrop } from "../observability/store-drop-observation.js";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { schedulerLog } from "../logger.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { getPromptPath } from "./spec-staleness.js";
import { isTaskPlanningOrExecutionLive } from "../agents/planning-execution-liveness.js";
import { evaluateStrandedHoldContinuation, seedPreReleasePlanReviewContinuation, type PlanReviewSeedBailReason } from "../plan-review-continuation.js";
/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
The release seam consumes an already-made decision; it never re-derives one. `classifyUnclaimedWorkForTask`
gathers the facts (lane roles from the card's own IR, the drain's own due page, the pump's progress mark)
and `unclaimedWorkMeansStarved` is the one predicate that says "no consumer will take this row".
*/
import { classifyUnclaimedWorkForTask } from "../workflows/unclaimed-graph-work-for-task.js";
import { unclaimedWorkMeansStarved, releaseSweepStarvedWaitDetail, type UnclaimedGraphWorkDecision, type UnclaimedGraphWorkOwner } from "../workflows/unclaimed-graph-work.js";
import { DUE_PLANNING_CONTINUATION_BATCH_LIMIT } from "../workflows/continuation-drain-constants.js";
import { checkPlanPremises, type PlanPremiseCheckResult } from "./plan-premise-check.js";
/*
FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
Every refused candidate in this sweep already gets a `trackHeld` reason, and that reason has always lived
only in an in-process `Map` that a restart wipes and that never reaches the card. Publishing it through the
durable episode is what turns "the engine knew why and said nothing" into an operator-visible wait; the
refresh floor inside `wipAdmissionStallWrite` is what makes calling it from a poll safe.
*/
import { announceHoldNotReleased, publishWipAdmissionHold, wipAdmissionReleaseAttemptIsCooling, wipRefusalGateFromHeldReason, wipRefusalHeldReason } from "./wip-admission-park.js";
import {
  MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS,
  NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES,
  NEVER_EVALUATED_ATTEMPT_MULTIPLIER,
  releaseQueueFor,
  resetReleaseQueues,
  type ReleaseQueueEntry,
} from "./release-queue.js";
import {
  announceBucket,
  announceNeverEvaluatedCards,
  announceNeverEvaluatedResolved,
} from "./hold-release-starved-announce.js";
/*
FNXC:HoldReleaseArmedPriority 2026-11-21-06:30 (RUFU-807 Step 3):
The naming half of the same fix, imported beside the capacity publisher it sits next to in the pass: one
module owns "this card was refused for a gate", the other owns "this card was never reached at all". Both
write key-level `sourceMetadata` episodes and both are best-effort, so neither can fail a release.
*/
import {
  MAX_STARVATION_WRITES_PER_PASS,
  clearHoldReleaseStarvationBadges,
  measureOldestDeferredAge,
  recordHoldReleaseStarvation,
} from "./hold-release-starvation.js";
import {
  advancePlanPremiseRejectionEpisode,
  buildPlanPremiseExhaustedError,
  isPlanPremiseParkTerminal,
  PLAN_PREMISE_REFUSAL_LOG_WINDOW_MS,
  TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION,
  TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION,
  type PlanPremiseEscalation,
} from "./plan-premise-ladder.js";

// FNXC:StrandedHoldContinuation 2026-07-26-14:15:
// A genuine stranded-plan fault is warned once per held location; ordinary
// unplanned cards remain quiet even when the release sweep revisits them.
const strandedHoldWarningMemo = new Set<string>();

/** A reservation handle returned by {@link HoldReleaseDeps.reserveSlot}. The
 *  sweep calls `release()` if the subsequent move rejects on capacity. */
export interface SlotReservation {
  release(): void;
  /** Revalidate external admission facts under the task move lock after reserving capacity. */
  validateAdmission?: (task: Task) => boolean | Promise<boolean>;
}

/*
FNXC:HoldReleaseAttribution 2026-09-09-21:15 (RUFU-209):
The sweep's `evaluate=<ms>` token had no structure, so when it dominated the sweep budget
(field evidence: boards of 151-215 tasks took 2132-10327 ms per sweep — 71 of 76 logged sweeps
over the 2000 ms warn threshold, one 20117 ms — with the evaluate residual alone sampled at
2012-8928 ms) the operator could not tell which sub-phase to cut, and the same task's
PROMPT.md / work-item list / settings were re-read by every consumer of the same scheduler pass —
twice for an ordinary card, three times when a second card depends on it. This pass object is the
per-scheduler-pass observation record: it accumulates non-overlapping phase timings and memoises
STABLE INPUT FACTS (prompt contents, work-item list, settings snapshot) keyed by task id for the
pass only. It is deliberately never module-scoped — a cross-pass cache would be a stale-read bug.
Computed release VERDICTS are never cached here; only the facts a verdict reads.

  FNXC:HoldReleaseSweep 2026-11-24-16:42 (RUFU-1059):
  `refusalVerdicts` is one stated exception to that last sentence, and the exception is narrow enough to state
  exactly rather than soften. It holds a refusal the reserving arm OBSERVED on this very pass — a verdict that
  already happened, was already acted on, and is being remembered so a later reader does not re-derive it — not
  a memo of a computation this pass has not done. It exists precisely so no consumer recomputes a verdict: the
  reservation seam used to answer `null`, which forced the sweep's publish loop to answer "which gate refused"
  by guessing from the room-check it had run minutes earlier, and a guess about a gate is how a card blocked by
  a file-scope lease got told to empty a column that was 30 percent full. Entry lifetime is still one pass
  (last writer wins, read back by `issueRelease` immediately after its own call), so nothing here survives into
  another pass and the cross-pass staleness rule above is untouched.
  */

/** A settings snapshot as the sweep's own store returns it (structural to avoid a new import). */
type HoldReleaseSettingsSnapshot = Awaited<ReturnType<TaskStore["getSettings"]>>;
/** A workflow work item row, taken from the store reader's own return type. */
type WorkflowWorkItemRow = NonNullable<Awaited<ReturnType<TaskStore["listWorkflowWorkItemsForTask"]>>>[number];

/** Per-scheduler-pass observation: phase timings + memoised stable input facts. */
export interface HoldReleasePass {
  /** Controllable clock (ms) so phase durations are exact under fake timers. */
  now: () => number;
  /** Accumulated ms per named phase bucket. Leaves are subtracted from the coarser net that contains them. */
  phases: Map<string, number>;
  /** PROMPT.md contents per task id for THIS pass only (a stable input fact, not a verdict). */
  promptMemo: Map<string, string | null>;
  /** Workflow work items per task id for THIS pass only. `null` records "this store exposes no reader". */
  workItemMemo: Map<string, WorkflowWorkItemRow[] | null>;
  /** Memoised settings snapshot for THIS pass (prefetched once at the top of the sweep). */
  settings?: HoldReleaseSettingsSnapshot;
  /*
  FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 3):
  When `settings` was last read against the real store, on the pass clock. The reservation leg re-reads
  project-level settings (`globalPause`/`enginePaused`, oscillation thresholds, plan-approval mode) once
  per eligible card; that was the leg's dominant per-card store round-trip and every card got the SAME
  project-wide values. It now reuses the pass snapshot and refreshes only on a bounded interval, so a
  mid-pass pause flip is still caught within the interval while N reads collapse to ~1 per pass. Gated on
  `now()` — the sweep's own clock, which is real `Date.now()` in production and the charged fake clock in
  the fit harness, so the bound means wall time live and is deterministic under test.
  */
  settingsCheckedAtMs?: number;
  /** The sweep's read tally. Present only for sweep-created passes so memo-backed helpers can
   *  count the round trips they ACTUALLY perform (cache hits cost nothing and must not be
   *  counted); direct scheduler callers create passes without a tally. RUFU-209. */
  counters?: SweepCounters;
  /** Record the wall time of `fn` under `name` (a leaf). */
  time<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  /** Record `fn`'s wall time MINUS the time already recorded by nested `time`/`net` calls (a net). */
  net<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  /** Total ms recorded so far (used by `net` to subtract nested leaves). */
  recordedMs(): number;
  /*
  FNXC:HoldReleaseSlotAttribution 2026-10-16-17:19 (RUFU-698 Step 1):
  The `slot` bucket was the sweep's only un-attributed giant (field: `slot=13770ms` inside a 30038ms
  sweep with `released=0`), but the work behind it lives inside the scheduler's `reserveSlot` closure,
  which the sweep cannot see into. `slotChildren` holds one EXCLUSIVE wall ms per `slot:*` child so the
  reservation leg becomes measurable at call granularity. Children deliberately do NOT go through
  `phases`/`recorded`: a child that contained an inner sweep net (e.g. `unplanned`, which
  `isUnplannedForExecution` records itself) would be subtracted twice — once from `slot` and once from
  the child — which would shrink `slot` and inflate `unattributed` while leaving the reconciling list
  wrong. Keeping them in a separate map is what preserves both contracts at once: the printed
  `(release-config=…, unattributed=…)` list keeps its exact meaning.

  FNXC:HoldReleaseSlotResidual 2026-11-17-23:44 (RUFU-719 Step 1):
  RUFU-698 asserted `sum(slotChildren) ≤ netWallMs("slot")` — a FULL-window inequality. Production
  honored the child-splitting half of that card and not the completion rule: in 11/11 sampled sweeps
  `slot:residual` was the largest entry, because the child set was incomplete AND because a parent
  window (`slot:admission`) recorded its FULL wall while also containing a child (`slot:claim-snapshot`),
  so the printed child sum DOUBLE-COUNTED the nested window and exceeded the `slot` figure. The fix is
  to make each recorded child EXCLUSIVE of everything attributed inside it — nested `slot:*` children
  (via `wallNet`) AND nested sweep buckets (via `time`/`net`). `wall` stays the FULL recorder for true
  leaves; `wallNet` is the parent recorder. With children exclusive, `sum(slotChildren) + slot:residual
  === phases.get("slot")` (the `slot` value the operator reads) holds by construction — the printed
  group now partitions the number the residual is computed against, and the residual is bounded rather
  than dominant. Children still never enter `phases`/`recorded`, so `unattributed` keeps its meaning.
  */
  slotChildren: Map<string, number>;
  /** FULL wall ms per `net()` bucket name. Never printed; kept as the raw bounding reference for a net window. */
  netWallMs: Map<string, number>;
  /** Capacity reservations THIS pass performed — the divisor that turns a `slot` total into a per-call cost. */
  slotCalls: number;
  /** Record `fn`'s FULL wall time under a `slot:*` child name without touching the reconciling buckets. Use for a true leaf (nothing named nested inside). */
  wall<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  /**
   * Record `fn`'s EXCLUSIVE wall time under a `slot:*` parent name: the window MINUS everything already
   * attributed inside it — nested `slot:*` children (via `wall`/`wallNet`) and nested sweep buckets (via
   * `time`/`net`). Use for any parent that wraps other named work, so the child set never double-counts
   * and `sum(slotChildren) + slot:residual` reconciles to the printed `slot` figure. Never touches
   * `phases`/`recorded`, so `unattributed` keeps its meaning.
   */
  wallNet<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  /*
  FNXC:HoldReleasePrefetchAttribution 2026-12-08-13:24 (RUFU-1406 Step 1):
  One EXCLUSIVE wall ms per `prefetch:*` child, the sibling of `slotChildren` for the reading phase.
  The `prefetch` figure on the summary line used to be a single anonymous span: measured on
  proj_9326d74a133b421a (2026-12-08) it ran 7 158-13 827 ms against a ~10 s release budget, two passes
  spent 11-13 s in `getSettings` alone, and the pass printed `examined=0` with no name for the leg that
  ate the budget. Children deliberately do NOT go through `phases`/`recorded` (the RUFU-698 rule), so
  the reconciling `(candidate-filter=…, unattributed=…)` list keeps its exact meaning. The prefetch
  legs are FLAT leaves - no leg wraps another named window - so one FULL recorder (`prefetchWall`) is
  the honest shape and no net variant exists yet; a future nested leg must add one rather than reuse
  this. Reconciliation contract (RUFU-719's rule, applied to the reading phase):
  `sum(prefetchChildren) + prefetch:residual === the printed prefetch figure`, on BOTH summary shapes.
  */
  prefetchChildren: Map<string, number>;
  /** Record `fn`'s wall time under a `prefetch:*` child name without touching the reconciling buckets. Use for a true leaf. */
  prefetchWall<T>(name: string, fn: () => T | Promise<T>): Promise<T>;
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  Which gate refused each card's reservation during THIS pass, keyed by task id. This exists because the
  reservation seam could say only "no": `Scheduler.reserveSlot` returned a bare `null` from each of its 21
  refusal branches, `issueRelease` turned that into `{ released: false }`, and the sweep folded every one of
  them into `move-rejected-or-no-slot` — a label claiming a slot had been found. Measured consequence: a card
  refused 159 times over 2 d 20 h by another card's file-scope lease was reported as a capacity problem, with
  the occupancy of a pool that had never been consulted.

  Why a pass field and not the return value: `reserveSlot` is an OPTIONAL dep whose `null` is load-bearing as
  "no reservation" for the fake stores and the non-sweep release surfaces, so widening its return union would
  break every implementer to carry data only the sweep consumes. The pass is already the per-pass context
  threaded INTO `reserveSlot` (`pass?: HoldReleasePass`) and already in `issueRelease`'s hand, so the verdict
  travels the same path the reservation did, and a pass-less call degrades to exactly today's behaviour
  instead of inventing an attribution nobody measured.

  One entry per task per pass, last writer wins: a card is reserved for at most one target column per pass,
  and `issueRelease` reads the entry immediately after its own call, before any later candidate can write.
  */
  refusalVerdicts: Map<string, WipReservationRefusal>;
}

/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
The verdict a refusing branch reports. `gate` is required and closed, so a branch cannot refuse without naming
itself; `holders` carries ONLY the cards that specific branch can name as standing in its way.

There is deliberately NO occupancy or limit field on this type, and that absence IS the invariant rather than an
oversight. A refusal may reach an operator with counts only when the gate reporting them measured them, and the
reservation seam's gates almost never do: the file-scope branch arbitrates a lease over files and holds no count
of anything, while the concurrency branch holds up to THREE independent limits (`maxConcurrent`, `maxWorktrees`,
the host semaphore) that can bind simultaneously and cannot be honestly collapsed into one occupants/limit pair.
Forwarding a number from any of them would re-create the measured defect, a refusal carrying someone else's
arithmetic, which is what the publish loop below exists to make impossible. A gate that genuinely arbitrates a
single count can add the field when it exists; inventing one now cannot.

`holders` is plural because the refusing gates come in both shapes: a lease or a symbol lock has one owner, a
full concurrency gate has as many owners as are binding. Absence means the gate could name nobody, and every
surface renders that as "not recorded", never as "nobody holds it".
*/
export interface WipReservationRefusal {
  gate: TaskWipRefusalGate;
  /** The cards this gate can name as holding what it needs. Never a pool's occupant sample. */
  holders?: string[];
}

/**
 * Report a refused reservation and return the `null` the seam has always returned.
 *
 * Every refusal branch of `reserveSlot` ends by calling this rather than returning a bare `null`, so "did not
 * reserve" and "which gate said no" can never again arrive apart. With no pass (a non-sweep release surface,
 * or a store that injects no pass) it stays a plain `null`: there is no sweep to inform, and fabricating a
 * verdict here would be the same invention this card removes.
 */
export function refuseReservation(pass: HoldReleasePass | undefined, taskId: string, refusal: WipReservationRefusal): null {
  pass?.refusalVerdicts.set(taskId, refusal);
  return null;
}

/** Build a fresh per-pass observation record. Never reuse across passes. */
function createHoldReleasePass(now: () => number, counters?: SweepCounters): HoldReleasePass {
  const phases = new Map<string, number>();
  const slotChildren = new Map<string, number>();
  const netWallMs = new Map<string, number>();
  let recorded = 0;
  /*
  FNXC:HoldReleaseSlotResidual 2026-11-17-23:44 (RUFU-719 Step 1):
  Running total of everything recorded into `slotChildren` this pass, the sibling of `recorded` for the
  reconciling buckets. A `wallNet` parent subtracts BOTH this tally's delta (nested slot children) AND
  `recorded`'s delta (nested sweep buckets) to land on its exclusive time, mirroring how `net` subtracts
  `recorded`. Nested windows are sequential/stack-disciplined (plain await code), so a running counter
  telescopes correctly at every depth — `sum(slotChildren)` then never counts a nested window twice.
  */
  let slotRecorded = 0;
  const prefetchChildren = new Map<string, number>();
  const add = (name: string, ms: number): void => {
    phases.set(name, (phases.get(name) ?? 0) + ms);
    recorded += ms;
  };
  const pass: HoldReleasePass = {
    now,
    phases,
    slotChildren,
    netWallMs,
    prefetchChildren,
    slotCalls: 0,
    promptMemo: new Map(),
    workItemMemo: new Map(),
    refusalVerdicts: new Map(),
    counters,
    recordedMs: () => recorded,
    async wall<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
      const start = now();
      const value = await fn();
      const ms = Math.max(0, now() - start);
      slotChildren.set(name, (slotChildren.get(name) ?? 0) + ms);
      slotRecorded += ms;
      return value;
    },
    async wallNet<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
      const start = now();
      const slotBefore = slotRecorded;
      const recordedBefore = recorded;
      const value = await fn();
      const wallMs = Math.max(0, now() - start);
      // Exclusive = the window minus everything attributed inside it: nested slot children AND nested sweep buckets.
      const exclusive = Math.max(0, wallMs - (slotRecorded - slotBefore) - (recorded - recordedBefore));
      slotChildren.set(name, (slotChildren.get(name) ?? 0) + exclusive);
      slotRecorded += exclusive;
      return value;
    },
    async prefetchWall<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
      const start = now();
      const value = await fn();
      const ms = Math.max(0, now() - start);
      prefetchChildren.set(name, (prefetchChildren.get(name) ?? 0) + ms);
      return value;
    },
    async time<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
      const start = now();
      const value = await fn();
      add(name, Math.max(0, now() - start));
      return value;
    },
    async net<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
      const start = now();
      const before = recorded;
      const value = await fn();
      const wallMs = Math.max(0, now() - start);
      // Net = wall time minus everything attributed inside `fn`, so buckets stay non-overlapping.
      add(name, Math.max(0, wallMs - (recorded - before)));
      netWallMs.set(name, (netWallMs.get(name) ?? 0) + wallMs);
      return value;
    },
  };
  return pass;
}

/**
 * Read a task's PROMPT.md through the pass memo. Returns `null` for a missing/unreadable prompt or
 * a store without a tasks dir — the same "no prompt" signal each caller already handled in a catch.
 * Without a pass (direct scheduler callers) it reads the file every time, preserving prior behavior.
 */
async function readPromptObs(pass: HoldReleasePass | undefined, store: TaskStore, taskId: string): Promise<string | null> {
  let attempted = false;
  const read = async (): Promise<string | null> => {
    try {
      const tasksDir = (store as { getTasksDir?: () => string }).getTasksDir?.();
      if (!tasksDir) return null;
      attempted = true;
      return await readFile(getPromptPath(tasksDir, taskId), "utf-8");
    } catch {
      return null;
    }
  };
  if (!pass) return read();
  if (pass.promptMemo.has(taskId)) return pass.promptMemo.get(taskId) ?? null;
  const value = await pass.time("prompt", read);
  // RUFU-209: count the PROMPT.md read that actually happened. A memo hit performs no I/O and
  // must stay uncounted — the sweep summary's `prompts=` field is the honest per-pass read tally.
  if (attempted && pass.counters) pass.counters.prompts += 1;
  pass.promptMemo.set(taskId, value);
  return value;
}

/**
 * Read a task's workflow work items through the pass memo. Returns `null` when the store exposes no
 * such reader — matching the unplanned gate's `typeof !== "function"` guard and the stranded block's
 * absent-reader case (which threw into its catch and stayed quiet). Without a pass it reads every time.
 */
async function listWorkItemsObs(pass: HoldReleasePass | undefined, store: TaskStore, taskId: string): Promise<WorkflowWorkItemRow[] | null> {
  let attempted = false;
  const read = async (): Promise<WorkflowWorkItemRow[] | null> => {
    if (typeof store.listWorkflowWorkItemsForTask !== "function") return null;
    attempted = true;
    return (await store.listWorkflowWorkItemsForTask.call(store, taskId)) ?? [];
  };
  if (!pass) return read();
  if (pass.workItemMemo.has(taskId)) return pass.workItemMemo.get(taskId) ?? null;
  const value = await pass.time("workitem", read);
  // RUFU-209: honest per-pass tally of work-item reads actually issued (memo hits cost nothing).
  if (attempted && pass.counters) pass.counters.workItems += 1;
  pass.workItemMemo.set(taskId, value);
  return value;
}

/** Injected dependencies so the sweep stays unit-testable with fake timers and
 *  without real worktree/session allocation. */
export interface HoldReleaseDeps {
  /** Monotonic clock (ms). Inject a fake-timer-driven clock in tests; production
   *  passes `() => Date.now()`. */
  now: () => number;
  /**
   * Reserve a worktree + semaphore slot for a card about to be released into a
   * processing column (KTD-10 reservation-first). Returns `null` when no slot
   * could be reserved (e.g. semaphore exhausted) — the sweep then leaves the
   * card held without issuing a move. Returns a {@link SlotReservation} whose
   * `release()` the sweep calls if the move rejects on capacity.
   *
   * Optional: when absent, releases into processing columns proceed without a
   * reservation (the in-txn capacity check still arbitrates), which is the
   * default-workflow legacy parity path where the scheduler dispatch loop owns
   * worktree allocation via `allocateWorktree`.
   */
  /**
   * `pass` (RUFU-209) is the sweep's per-pass observation record, threaded so a scheduler-provided
   * reservation can share the pass's prompt memo (its own planning guard re-checks the SAME snapshot
   * task the sweep just checked) and record its cost into the `slot` phase instead of vanishing from
   * attribution. Callers that do not pass it keep their own live read.
   */
  reserveSlot?: (task: Task, targetColumn: string, pass?: HoldReleasePass) => SlotReservation | null | Promise<SlotReservation | null>;
  /** Allocate a worktree path for a release into a processing column (passed
   *  through to `moveTask`'s `allocateWorktree`). */
  allocateWorktree?: (task: Task, reservedNames: Set<string>) => string | null;
  /** Optional third leg of the canonical liveness triple for diagnostics. */
  isTaskActive?: (taskId: string) => boolean;
  /** Caller-owned cache, valid for this scheduler pass only. */
  selectionCache?: WorkflowSelectionCache;
  /*
  FNXC:WorkflowIrHoist 2026-11-08-05:57 (RUFU-871):
  A caller-owned IR cache, valid for this scheduler pass only, keyed exactly as `resolveWorkflowIrById`
  keys it (`workflowId\u0000projectId`). The scheduler's `runHoldReleaseSweepPass` already resolves every
  DISTINCT workflow on the board into its own `wipIrCache` before it calls here — for the WIP column-flag
  map, the review/terminal role predicates, and the `reserveSlot` dispatch guard. Handing that same
  warm map to the sweep is what stops one scheduler pass reading the same `workflow_definitions` rows
  twice; without it the sweep re-resolves the whole board's workflow set into a cache that dies with the
  pass. Same lifetime, same key, same project scope as the scheduler's own reads, so nothing new can be
  served stale that the shared `selectionCache` was not already.
  */
  irCache?: Map<string, WorkflowIr>;
  /** Maximum sweep work budget; in-flight store operations cannot be cancelled. */
  budgetMs?: number;
  /*
  FNXC:HoldReleasePrefetchAllowance 2026-12-08-13:24 (RUFU-1406 Step 2):
  Maximum wall time for the READING phase (settings, board read, selection legs, pool map). The release
  budget (`budgetMs`) is charged to the EXAMINE phase alone: its deadline is pinned when the reading
  phase ends, so a slow read can no longer spend the budget before the first card is examined. An
  in-flight store operation cannot be cancelled, so a single slow leg overshoots this allowance by at
  most one leg; the overshoot is printed (`prefetch-truncated`) rather than silently charged to examine.
  */
  prefetchAllowanceMs?: number;
  /*
  FNXC:HoldReleaseSingleBoardRead 2026-11-30-16:20 (RUFU-1207 Step 4 / AC4):
  The board this pass decides on, supplied by a caller that has ALREADY read it. Why this exists: the
  scheduler tick read the whole board in its own shape and the sweep then read the whole board AGAIN in
  `SWEEP_READ_FIELDS`, so one tick paid twice for the same 984 rows, and on the saturated host the
  duplicated read was the entire measured 8.8-18.9 s `prefetch` — the budget was already spent before
  the first card, which is why those passes reported `scanned=0` and `released=0`. A second argument
  for collapsing rather than caching: the two reads were DELIBERATELY different shapes, and a pass whose
  occupancy snapshot and candidate pool came from different reads could disagree with itself.

  The contract is exact, because the danger is a row set shaped for somebody else's question:
  - Supply rows read in `SWEEP_READ_FIELDS` (or a superset of it). `slim` rows are NOT acceptable: they
    carry `steps` re-derived from `PROMPT.md`, which is a different value from the persisted one the
    release decisions are computed from today. The veto above is a veto on the SHAPE, not on who owns
    the read, and `schedulerBoardRead()` in `scheduler.ts` is written to satisfy it.
  - `includeArchived: false` must hold. An archived row in the candidate pool is a release candidate
    that no longer exists.
  - Supplied rows change no decision by themselves: the pass performs ZERO board reads when supplied,
    which `hold-release-sweep-read-shape.test.ts` and `hold-release-sweep-supplied-board.pg.test.ts`
    prove as a byte-identical release vector, not as an assumption.
  - Omitted (the default for every non-scheduler caller) leaves today's self-read byte-identical.
  */
  tasks?: Task[];
}

/** Outcome of one sweep pass (for tests + observability). */
export interface HoldReleaseResult {
  released: string[];
  /** taskId → reason it stayed held this pass. */
  held: Array<{ taskId: string; reason: string }>;
  skippedConcurrent?: boolean;
  budgetTruncated?: boolean;
  unevaluatedCount?: number;
  /**
   * FNXC:HoldReleasePreambleBlindness 2026-12-04-01:05 (RUFU-1311): this pass never read the board, so it
   * has NO unevaluated count and `unevaluatedCount` is deliberately absent. Callers must not read the absence
   * as zero: a pass that died in `listTasks` and a pass that found an empty board are different facts, and
   * the second is the one that has always printed 0.
   */
  preambleBeforeBoardRead?: boolean;
  /** Cards moved to the front of this pass because a truncated pass never evaluated them (RUFU-698). */
  rotatedDeferredCount?: number;
  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
  How many candidates this pass refused to guess about because their store read died on a dropped connection,
  and what the first drop reported (a closed token from core's set, never error prose). Printed as its own
  `store-degraded=N` field and absent at zero, in the style of `armed-first`: a pass with no drop must look
  byte-identical to every pre-RUFU-1196 pass.
  */
  /** Candidates left unevaluated this pass because their store read hit a dropped connection. */
  storeDegradedCount?: number;
  /** Closed transport token of the first drop this pass saw, when it saw one. */
  storeDropToken?: string;
  /**
   * Cards placed in the armed front partition this pass (RUFU-807) — continuation-backed cards whose
   * release is already armed, ordered ahead of the queue because their wait has a definite deadline.
   * Printed only when non-zero, as its own field: it must never be folded into `rotated-deferred`, whose
   * reconciliation against the previous pass's `unevaluatedCount` is an asserted contract.
   */
  armedPriorityCount?: number;
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-06:30 (RUFU-807 Step 3):
  Armed cards this truncating pass named on the board (wrote or refreshed their starvation episode).
  Printed as its own field outside the reconciling parenthesis, next to `armed-first`, and never folded
  into `unevaluatedCount`: that figure counts every card left unevaluated, armed or not, and the pair
  together is the diagnostic — "the pass left 700 cards unexamined and 1 of them was armed" reads
  differently from either number alone.
  */
  /** Armed cards this pass named as starved (0 unless a pass truncated). */
  starvedArmedCount?: number;
  /** Age in ms of the OLDEST card this pass never evaluated, from its `createdAt`. */
  oldestDeferredAgeMs?: number;
  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 2):
  The fairness measurements, each printed as its own field (`fairness-queue`, `fairness-advanced`,
  `fairness-dropped`, `never-evaluated-announced`, `never-evaluated-resolved`) and none of them folded into
  `rotated-deferred`, whose
  reconciliation against the previous pass's `unevaluatedCount` is an asserted contract this card must not
  disturb. The names are chosen so that no anchored field regex in hold-release-sweep-budget-fit.test.ts
  (`budget-truncated unevaluated=`, `rotated-deferred=`, `slot-calls=`, `released=`, `held=`) can match one
  of them, and so none collides with a `name=(...)` group that test's line parser captures.
  */
  /** Cards standing in this project's fairness queue waiting for an evaluation turn after this pass. */
  fairnessQueueCount?: number;
  /*
  FNXC:HoldReleaseFairnessCoverage 2026-12-07-11:20 (RUFU-1296 Step 5):
  The number no field carried: how many cards this pass ACTUALLY EXAMINED (`evaluatedTaskIds` at commit
  time). `scanned=` and `over N tasks` are both the size of the one board read, and `heldCandidates=` counts
  only holds reached, so a 19 s pass over a 1162-card board that reached 7 cards could only be read as
  "16541 ms / 371 tasks ≈ 45 ms per held card" — a residual divided by the board, not by the reach. Printed
  as its own field, always, including the zero on a preamble truncation, because "it examined nothing" is the
  fact that makes a long pass legible.
  */
  /** Cards this pass examined and issued a verdict (or a non-hold answer) about. Printed on every pass. */
  evaluatedCount?: number;
  /**
   * Queued cards this pass EXAMINED - the advancement the replaced rotation count could not express. A
   * pass whose whole budget went to the armed front partition drains nothing, and the field prints 0 on a
   * truncated pass rather than going absent: a field that disappears on zero cannot report standing still.
   */
  fairnessAdvancedCount?: number;
  /** Ids the queue's memory ceiling refused to admit. Non-zero means the pass bound's precondition broke. */
  fairnessDroppedCount?: number;
  /*
  History lines the store ACCEPTED this pass for cards that have stood unevaluated since this process
  started. A store answering "already written in this window" wrote no line and is not counted here;
  it reports on the degraded line as `suppressed=`. Counting the refusal was the P0: it let a pass that
  had written nothing for hours keep printing a non-zero announcement count.
  */
  neverEvaluatedAnnouncedCount?: number;
  /** Retraction lines the store ACCEPTED this pass for cards that finally got their turn. */
  neverEvaluatedResolvedCount?: number;
  /*
  FNXC:HoldReleasePostLoopBound 2026-11-30-13:41 (RUFU-1207 Step 3):
  What the post-loop bound withheld, so a pass that explain-wrote less than it wanted says so. The two
  numbers answer different questions and neither implies the other: `postLoopWriteCount` is how many
  awaited writes the pass actually issued after the loop (today it is unbounded and unmeasured), and
  `postLoopWithheldCount` is how many items a phase refused to touch because the allowance or the write
  ceiling ran out first. `postLoopWithheldByPhase` is keyed by the five closed `POST_LOOP_PHASES` names,
  so a phase that stops delivering is identifiable without a second opinion about which phase it was.
  Printed flat, never as a parenthesis group: `hold-release-sweep-budget-fit.test.ts` parses `name=(...)`
  groups out of the line and a new group is how an unrelated contract starts failing.
  */
  /** Awaited writes the pass issued after the candidate loop. */
  postLoopWriteCount?: number;
  /** Items the post-loop phases withheld in total (0 unless the allowance or a ceiling bit). */
  postLoopWithheldCount?: number;
  /** Per-phase withheld counts, keyed by the closed `POST_LOOP_PHASES` names. */
  postLoopWithheldByPhase?: Record<string, number>;
  /** The code-owned post-loop allowance this pass was granted. */
  postLoopAllowanceMs?: number;
}

export type WipAdmissionRejection =
  | "unplanned-for-execution"
  | "plan-premise-stale"
  | "plan-premise-invalid"
  | "plan-premise-unavailable"
  /*
  FNXC:PlanPremises 2026-09-16-04:08:
  RUFU-246 — the terminal refusal. The card was refused for the identical premise violation three
  times and parked (`failed` + PLAN PREMISE CONTRACT EXHAUSTED sentinel); every release entry point
  short-circuits to this code without re-evaluating anything until an operator Retry/Reset clears
  the refusal episode. Non-retryable by policy (the dashboard classifies it so).
  */
  | "plan-premise-exhausted"
  /*
  FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
  A premise consumed by ANOTHER card's delivery. This refusal never charges the plan ladder: no
  episode, no `needs-replan`, no `PLAN PREMISE CONTRACT EXHAUSTED` park, no status or error write.
  The card did not break the fact it assumed, so the ladder — which exists to make a card re-derive
  facts its own plan got wrong — has nothing to charge it for. It is deterministic and non-retryable:
  the operator's remedy is re-scoping the card or amending its Plan Premises, a human act.
  */
  | "plan-premise-foreign-delivery"
  | "capacity-exhausted-or-no-slot"
  | "source-changed";

/*
FNXC:PlanPremiseDisposition 2026-11-18-05:52 (RUFU-727):
One release admission evaluates its plan premises up to THREE times: the pre-move door, the under-lock
predicate over the live row, and the re-check `publishPremiseReplan` performs inside its own atomic
window. STAS-282 (FN-8356) taught the FIRST two to honour `premise-invalidated-by-delivery` as
release-equivalent evidence; the third never got a say of its own — both mapping sites folded it into
an `else`, so the door printed a verdict its own newest evaluation disowned.

Measured pair (2026-11-18, `pnpm --filter @fusion/engine exec tsx scripts/reproduce-premise-falsifier.ts`,
output recorded in the `premise-falsifier-measurement` task document). The first reported card is no
longer on the board — `column: "archived"` with `deleted_at` set and `branch: NULL`, its
`planPremiseRejection` episode left behind — and its surviving history does NOT show this defect: all
three of its falsifiers resolve to its own delivery (`b7bfb9243a perf(RUFU-698)`, carrying
`Fusion-Task-Id: RUFU-698`), including the two premises whose last-toucher commits name strangers. That
is the attribution fix holding, which is why Step 2 closes only coverage residue.
The second reported card reproduces on the DISPOSITION, not the attribution, and the two facts the row
still carries pin it precisely: its `premise-invalidated` document and its History line `Plan premise
invalidated by the card's own delivery` prove a door saw the delivery verdict and let the pass proceed,
while `sourceMetadata.planPremiseRejection` is ABSENT — the pass that was refused published no episode at
all. An episode-less refusal has only one source: `publishPremiseReplan` writes nothing when its own
re-check disagrees with the outcome the caller had already committed to, and both callers then mapped that
disagreement through an `else`. The card was left `needs-replan`, which the unplanned authority refuses on
every later attempt — a permanent condition wearing a word (`source-changed`, retryable) that promises the
next attempt re-derives something different.

So the mapping is ONE function over the re-check union, exhaustive by construction: a sixth outcome is
a compile error here rather than another silent `source-changed`.
*/
export type PremiseRecheckDisposition =
  /** The premises hold: the release may proceed. */
  | { action: "release" }
  /** The card's own delivery consumed the facts — release-equivalent, and it owes its evidence record. */
  | { action: "release-with-evidence"; evidence: Extract<PlanPremiseCheckResult, { outcome: "premise-invalidated-by-delivery" }> }
  /** A real premise failure, with a code that names it. */
  | { action: "refuse"; rejection: WipAdmissionRejection; detail: string };

/**
 * Decide once, from a premise re-check, what a release door may tell the operator.
 *
 * `satisfied` is the ONLY honest `source-changed`: the premise the door was refusing for is now true,
 * so the very next pass re-derives exactly that, and the word is a promise the wire can keep.
 * `unavailable` is a probe that did not answer and gets its own already-retryable code instead of
 * borrowing the race word — the two read identically at the wire but mean "git did not answer", not
 * "you raced". `premise-invalidated-by-delivery` is never a race code: a delivery does not race with
 * itself, and labelling it as one is what made a finished card look retryable forever.
 */
export function disposePremiseRecheck(recheck: PlanPremiseCheckResult, raceDetail: string): PremiseRecheckDisposition {
  switch (recheck.outcome) {
    case "satisfied":
      return { action: "refuse", rejection: "source-changed", detail: raceDetail };
    case "stale":
      return { action: "refuse", rejection: "plan-premise-stale", detail: recheck.detail };
    case "invalid-contract":
      return { action: "refuse", rejection: "plan-premise-invalid", detail: recheck.detail };
    case "unavailable":
      return { action: "refuse", rejection: "plan-premise-unavailable", detail: recheck.detail };
    case "premise-invalidated-by-delivery":
      return { action: "release-with-evidence", evidence: recheck };
    /*
    FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
    A premise consumed by ANOTHER card's delivery is a refusal, never a release and never
    release-with-evidence: the evidence record (`premise-invalidated` document, deferral sentence)
    belongs to the card's OWN delivery arm, which stays exactly as STAS-282 shipped it. It is also
    never a ladder charge — the card did not break the fact — so this arm joins neither
    `livePremiseFailure` nor `publishPremiseReplan`'s accepted outcomes, both of which are narrowed
    unions whose job is keeping a chargeable verdict apart from a non-chargeable one.
    */
    case "premise-invalidated-by-foreign-delivery":
      return { action: "refuse", rejection: "plan-premise-foreign-delivery", detail: recheck.detail };
    default: {
      const exhaustive: never = recheck;
      return exhaustive;
    }
  }
}

/*
FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
The unplanned refusal used to publish only `rejection: "unplanned-for-execution"`, so an operator
reading a refused move could not tell a real gate from a stale claim: six different conditions
(`plan-review-pending`, `human-plan-approval-pending`, `planning-status`, `needs-replan`,
`duplicate-prompt`, `seed-prompt`) shared one sentence. The refusal now carries the closed reason the
single decision source already computed, typed FROM `UnplannedForExecutionEvaluation` so a new reason
there is a compile error here rather than another silently-unnamed refusal. `rejection` itself is
UNCHANGED: a new wire code with no client case reproduces FN-8471's raw-key printing.
*/
export type UnplannedAdmissionReason = Exclude<UnplannedForExecutionEvaluation["reason"], null>;

export type WipAdmissionResult =
  | { released: true; task: Task }
  /*
  FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
  `refusal` is the reservation seam's own verdict, present exactly when a gate refused the reservation and
  absent when nothing was refused (no reservation was attempted, or the caller injected no pass for the
  verdict to travel on). It is a separate field from `rejection` on purpose: `rejection` is the WIRE code a
  remote client switches on, and FN-8471's measured lesson is that a new code with no client case prints a
  raw key at an operator. `refusal` is engine-internal attribution and never reaches a wire client.
  */
  | { released: false; rejection?: WipAdmissionRejection; detail?: string; reason?: UnplannedAdmissionReason; refusal?: WipReservationRefusal };

type IssueReleaseResult = WipAdmissionResult;

// ── Workflow IR resolution (read-only) ────────────────────────────────────────
// The selection → builtin/custom → default rule lives in @fusion/core's
// resolveWorkflowIrForTask (GitHub #1402); the optional per-sweep irCache Map is
// threaded straight through.

function findColumn(ir: WorkflowIr, columnId: string): WorkflowIrColumn | undefined {
  if (ir.version !== "v2") return undefined;
  return (ir as WorkflowIrV2).columns.find((c) => c.id === columnId);
}

/** The hold trait config on a column, if any. */
function resolveHoldConfig(column: WorkflowIrColumn): Record<string, unknown> | undefined {
  const flags = resolveColumnFlags(column);
  if (!flags.hold) return undefined;
  const ct = column.traits.find((t) => t.trait === "hold");
  return ct?.config ?? {};
}

/** True when the card currently rests at a hold column. */
function isHeldTask(ir: WorkflowIr, task: Task): boolean {
  const column = findColumn(ir, task.column);
  if (!column) return false;
  return resolveColumnFlags(column).hold === true;
}

/**
 * FNXC:WorkflowScheduling 2026-07-07-00:00:
 * A card must never be released into a processing (`countsTowardWip`) column
 * while it is unplanned — regardless of which literal column id it currently
 * rests in. For standard cards, "unplanned" means `status === "planning"`
 * (specified-in-place), OR the card's PROMPT.md still equals the bootstrap stub AND the card is
 * resident in the legacy `todo` column OR a column carrying the `intake`
 * trait. Keying the stub check on the literal `"todo"` string alone misses a
 * custom workflow whose intake/planning column is renamed (`ideas`, `Inbox`,
 * default-workflow's renamed "Planning") — this is the general, trait-based
 * predicate shared by the sweep (`issueRelease`) and the scheduler's
 * `reserveSlot` guard (FN-7648) so every release surface (sweep, explicit
 * `promoteHeldTask`, `releaseHeldTaskByEvent`) enforces the same invariant.
 */
/**
 * FNXC:PlanReview 2026-07-21-12:20:
 * Locate a Plan Review node placed before WIP. Disabled optional groups still
 * traverse this node, allowing the graph to persist the same generic capacity
 * continuation without invoking a reviewer.
 */
export function resolvePreReleasePlanReviewNode(ir: WorkflowIr): WorkflowIrNode | undefined {
  const planReviewNode = ir.nodes.find((n) => n.id === PLAN_REVIEW_GROUP_ID);
  if (!planReviewNode?.column) return undefined;
  const column = findColumn(ir, planReviewNode.column);
  if (!column) return undefined;
  // Post-release gate (plan-review lives in a wip column): do not hold release.
  if (resolveColumnFlags(column).countsTowardWip === true) return undefined;
  return planReviewNode;
}

/*
FNXC:PlanningDependencyReseed 2026-08-04-02:14:
A release refusal is otherwise invisible after scheduler dispatch returns early.
Hash only durable state that changes the planning/Plan-Review episode; the core
store atomically claims this project/task episode and appends one task-log entry.
*/
export async function checkAndRecordUnplannedExecutionBlock(
  store: TaskStore,
  task: Task,
  ir: WorkflowIr,
  pass?: HoldReleasePass,
): Promise<void> {
  const recorder = (store as Partial<Pick<TaskStore, "checkAndRecordUnplannedExecutionBlock">>).checkAndRecordUnplannedExecutionBlock;
  if (!recorder) return;
  const planReviewNode = resolvePreReleasePlanReviewNode(ir)?.id ?? "none";
  let promptContent = typeof task.prompt === "string" ? task.prompt : "";
  const tasksDir = typeof store.getTasksDir === "function" ? store.getTasksDir() : undefined;
  if (tasksDir) {
    // RUFU-209: route through the pass memo so the durable refusal marker shares the PROMPT.md read
    // the readiness gate already paid for this pass. A failed/absent read still yields the empty
    // content → `missing` marker, exactly as the old direct readFile + catch did.
    promptContent = (await readPromptObs(pass, store, task.id)) ?? "";
  }
  const promptMarker = promptContent.length > 0
    ? createHash("sha256").update(promptContent).digest("hex")
    : "missing";
  const dependencies = [...(task.dependencies ?? [])].sort();
  const episode = createHash("sha256").update(JSON.stringify({
    planReviewNode,
    promptMarker,
    dependencies,
    status: task.status ?? null,
    handoffFingerprint: task.approvedPlanFingerprint ?? null,
  })).digest("hex");
  try {
    await recorder.call(store, task.id, episode);
  } catch (error) {
    // The gate is safety-critical; its diagnostic must not turn an otherwise-safe refusal into a dispatch failure.
    schedulerLog.warn(`Could not persist unplanned dispatch refusal for ${task.id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export interface UnplannedForExecutionEvaluation {
  unplanned: boolean;
  /* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408's per-card decision hold is its OWN reason, distinct from the revision-cap and generic approval parks. */
  reason: "plan-review-pending" | "human-plan-approval-pending" | "planning-status" | "needs-replan" | "duplicate-prompt" | "seed-prompt" | null;
  readyAtCapacityBoundary: boolean;
  planReview?: NonNullable<TaskReleaseGateVerdict["planReview"]>;
}

/*
FNXC:PromoteVisibility 2026-08-11-20:38:
Release dispatch and board enrichment consume one structured decision so the browser does not keep a
second gate. Continuations, PROMPT.md, and workflow IR are invisible to the browser, so verdicts carry expiry evidence.
*/
export async function evaluateUnplannedForExecution(store: TaskStore, task: Task, ir: WorkflowIr, pass?: HoldReleasePass): Promise<UnplannedForExecutionEvaluation> {
  if (!pass) return evaluateUnplannedForExecutionInner(store, task, ir, undefined);
  // Net: the unplanned gate's own CPU/gating time, excluding the prompt/workitem leaves it records.
  return pass.net("unplanned", () => evaluateUnplannedForExecutionInner(store, task, ir, pass));
}

async function evaluateUnplannedForExecutionInner(store: TaskStore, task: Task, ir: WorkflowIr, pass: HoldReleasePass | undefined): Promise<UnplannedForExecutionEvaluation> {
  const preReleaseReview = resolvePreReleasePlanReviewNode(ir);
  const defaultOn = (preReleaseReview?.config as { defaultOn?: boolean } | undefined)?.defaultOn ?? false;
  const enabled = preReleaseReview ? isWorkflowOptionalGroupEnabled(task.enabledWorkflowSteps, preReleaseReview.id, defaultOn) : false;
  const appliesToColumn = preReleaseReview?.column === task.column;
  const satisfied = task.workflowStepResults?.some(isPlanReviewSatisfied) === true;
  const planReview = preReleaseReview ? { nodeId: preReleaseReview.id, column: preReleaseReview.column!, defaultOn, enabled, appliesToColumn, satisfied } : undefined;
  let readyAtCapacityBoundary = false;
  /*
  FNXC:HumanPlanApproval 2026-09-15-06:24:
  FN-408 — the per-card human requirement has priority over Fast and over project auto-approve-all.
  Fast is planless by design and normally short-circuits the Plan Review wait below, so an armed card
  must keep that wait: its mandated order is plan -> Plan Review -> human decision -> execution.

  FNXC:HumanPlanApproval 2026-09-15-07:30:
  Since the remediation, `isFastExecutionMode` already reports an armed card as non-fast (Fast is
  neutralized at creation/update AND in that shared predicate, so triage plans the card and the
  graph does not bypass plan review). The explicit `|| humanApprovalArmed` stays as a local, readable
  statement of the invariant — this gate must never be the place that lets an armed card through.
  */
  const humanApprovalArmed = isHumanPlanApprovalEnabled(task);
  if ((!isFastExecutionMode(task) || humanApprovalArmed) && preReleaseReview && enabled && appliesToColumn && !satisfied) {
    if (typeof store.listWorkflowWorkItemsForTask !== "function") return { unplanned: true, reason: "plan-review-pending", readyAtCapacityBoundary, planReview };
    // FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315): this GRANTING read asks the same slot
    // question as the occupying reads — only a `kind = 'task'` continuation can grant a hold→WIP release, so a
    // stranded foreign-kind row cannot release a card whose Plan Review was never satisfied. Fail-closed: it
    // narrows grants, it never widens one.
    const active = (await listWorkItemsObs(pass, store, task.id) ?? []).filter((item) => occupiesTaskContinuationSlot(item));
    /*
    FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
    This is claim read 6 of the census in `workflows/claim-liveness.ts`, and its polarity is the OPPOSITE of
    reads 1-5: a matching row GRANTS a release rather than occupying a seat. That is exactly why it must
    consume the same decision —
    a dead-lease row here does not merely mis-order a queue, it releases a card whose Plan Review was never
    satisfied, on the strength of a claim nobody is defending.

    The exclusion is the same narrow one: an ACTIVE-state row stops counting for this exemption only when
    the shared predicate PROVES its claim cannot be defending it. A `held` capacity-waiting row — the
    ordinary shape, since only a `running` row can hold a live lease — is untouched by the predicate, so
    every release this gate grants today is still granted.
    */
    const claimLiveness = workItemClaimOccupancyWindows();
    readyAtCapacityBoundary = active.some((item) => item.waitReason === "capacity" && item.sourceColumn === task.column
      && !isWorkItemClaimProvenNonLive(item, claimLiveness));
    if (!readyAtCapacityBoundary) return { unplanned: true, reason: "plan-review-pending", readyAtCapacityBoundary, planReview };
  }
  /*
  FNXC:HumanPlanApproval 2026-09-15-06:24:
  FN-408 — THE convergence point. Every release surface (background hold release, explicit promote,
  expedite, direct move, event release, restart recovery) reaches execution through this evaluation,
  so the per-card decision is enforced once here instead of in each caller. It is deliberately NOT
  keyed on `task.status`: a stop between persisting the satisfied Plan Review result and publishing
  `awaiting-approval` would otherwise leave an open execution window. Planning and review columns are
  unaffected because this evaluation only gates release into a capacity-bearing column.
  */
  if (humanApprovalArmed && isHumanPlanApprovalPending(task)) {
    return { unplanned: true, reason: "human-plan-approval-pending", readyAtCapacityBoundary: false, planReview };
  }
  /*
  FNXC:FastLane 2026-08-29-04:23:
  A Fast toggle can arrive after the ordinary planner claimed the card. Fast is intentionally
  planless, so its admission must supersede that stale `planning` claim; otherwise triage skips the
  card while hold release refuses it forever. `needs-replan` remains a real revision request and
  still blocks every mode.
  */
  if (task.status === "planning" && !isFastExecutionMode(task)) return { unplanned: true, reason: "planning-status", readyAtCapacityBoundary, planReview };
  if (task.status === "needs-replan") return { unplanned: true, reason: "needs-replan", readyAtCapacityBoundary, planReview };
  const flags = findColumn(ir, task.column) ? resolveColumnFlags(findColumn(ir, task.column)!) : {};
  if (flags.intake !== true && flags.hold !== true) return { unplanned: false, reason: null, readyAtCapacityBoundary, planReview };
  /*
  FNXC:DuplicateIntake 2026-08-11-20:53:
  A durable duplicate-only title is executable-state evidence even when a narrow store adapter
  cannot expose PROMPT.md. Check it before filesystem access so every release surface preserves
  the duplicate redirect refusal rather than accidentally releasing the card.
  */
  if (isDuplicateRedirectOnlyPrompt(undefined, task.title)) return { unplanned: true, reason: "duplicate-prompt", readyAtCapacityBoundary, planReview };
  /*
  FNXC:FastLane 2026-08-29-02:55:
  A bootstrap PROMPT.md is the intended original-request payload for Fast execution, not evidence
  that specification is missing. Keep earlier duplicate and replan refusals intact, then admit the
  lane before any filesystem seed read so capacity/manual/event release all agree.
  */
  if (isFastExecutionMode(task)) return { unplanned: false, reason: null, readyAtCapacityBoundary, planReview };
  if (typeof store.getTasksDir !== "function") return { unplanned: false, reason: null, readyAtCapacityBoundary, planReview };
  const prompt = await readPromptObs(pass, store, task.id);
  if (prompt === null) return { unplanned: false, reason: null, readyAtCapacityBoundary, planReview };
  if (isDuplicateRedirectOnlyPrompt(prompt, task.title)) return { unplanned: true, reason: "duplicate-prompt", readyAtCapacityBoundary, planReview };
  const unplanned = isUnplannedSeedPrompt(prompt, task.id, task.title, task.description);
  return { unplanned, reason: unplanned ? "seed-prompt" : null, readyAtCapacityBoundary, planReview };
}

/** Compatibility wrapper retained for scheduler and release callers. `pass` shares the prompt memo
 *  across every consumer of one scheduler pass (RUFU-209); a caller that passes no `pass` keeps its
 *  own live read. */
export async function isUnplannedForExecution(store: TaskStore, task: Task, ir: WorkflowIr, pass?: HoldReleasePass): Promise<boolean> {
  return (await evaluateUnplannedForExecution(store, task, ir, pass)).unplanned;
}

/*
FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
One operator-facing sentence per closed reason, naming both the cause and the next action. This is the
ONLY place that wording lives, so the board move route, promote, the CLI and `fn_task_promote` cannot
disagree about why a card stayed held. The `undefined` arm is defensive: every `unplanned: true` return
of `evaluateUnplannedForExecution` names a reason, so the generic sentence is not reachable from a
classified refusal — it exists so an unclassified one is never silent.
*/
const UNPLANNED_ADMISSION_DETAIL: Record<UnplannedAdmissionReason, string> = {
  "plan-review-pending": "Plan Review has not reported a passing verdict for this plan, so the card cannot enter execution.",
  "human-plan-approval-pending": "This plan is waiting on your approval decision — approve it on the card, or send it back for revision, before it can enter execution.",
  "planning-status": "A planner session is writing this card's plan right now — wait for it to finish, then move the card again.",
  "needs-replan": "This plan was rejected and is waiting to be replanned — run Replan on the card before it enters execution.",
  "duplicate-prompt": "This card's plan is only a duplicate redirect to its canonical card — resolve the duplicate, or write this card its own plan, before it enters execution.",
  "seed-prompt": "This card still holds only its original-request seed — plan it first, then move it into execution.",
};

const UNCLASSIFIED_UNPLANNED_DETAIL = "This card is not ready for execution — its plan has not finished, so planning must complete first.";

/** Reason-specific operator copy for an `unplanned-for-execution` refusal. Never empty. */
export function unplannedAdmissionDetail(reason: UnplannedAdmissionReason | undefined | null): string {
  return reason ? UNPLANNED_ADMISSION_DETAIL[reason] : UNCLASSIFIED_UNPLANNED_DETAIL;
}

/*
FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
What the discharge attempt actually did decides the rest of the sentence. Claiming "Plan Review is
queued" when the sanctioned seam refused to arm it would be a false promise, so every
`PlanReviewSeedBailReason` maps to its own honest remedy, and an automatic (non-explicit) pass says
nothing was armed because it arms nothing.
*/
type PlanReviewArming =
  | { kind: "armed"; workItemId?: string }
  | { kind: "bailed"; bail: PlanReviewSeedBailReason }
  | { kind: "unavailable" }
  | { kind: "automatic" };

/*
FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
What the release seam says when an armed planning wait exists but NO consumer will take it. Before this,
`bailed: "active-continuation"` answered every such card with "Plan Review is already queued for this
card and will run", and `readyAtCapacityBoundary` — the one gate that would have had to notice — reads
`waitReason === "capacity"`, so a `waitReason: "planning"` row never reaches it.

The sentences below are ONE table keyed by the decision code, because the seam's own module claim is that
this file is the only place admission wording lives: naming both the cause and the next actor here is
what keeps the board move route, promote, the CLI and `fn_task_promote` from each inventing their own
story about a card that will not move.

"The card stays put" is asserted, not promised: this seam releases nothing, arms nothing, and moves
nothing. It only stops describing a dead row as a queued run.
*/
const UNCLAIMED_PLANNING_WAIT_DETAIL: Partial<Record<UnclaimedGraphWorkDecision["code"], string>> = {
  "due-unclaimed": "the row is due and inside the drain's window, but the continuation drain has not consumed it",
  "deferred-repeating": "the row's retry deferral has been re-stamped past every horizon the drain publishes, so it never re-enters the due window",
  "lease-held": "the row carries a work-item lease that has outlasted the row's own last write",
  "behind-drain-window": `the due poll reads a FIFO of ${DUE_PLANNING_CONTINUATION_BATCH_LIMIT} rows ordered by queue rank and this row ranks past that window`,
  /*
  FNXC:UnclaimedWorkOwnerReachability 2026-11-24-12:36 (RUFU-1177):
  Not "at attempt 0": no `failed` row ever carries an attempt count (measured: zero of 25,248), and the seam
  stopped treating that counter as liveness, so the release sentence may not name it as the condition either.
  */
  "terminal-node-orphan": "the card's only work item is terminalized, a state no dispatcher can ever read",
  "terminal-recorded": "the card's only work item is terminalized and a durable failure record already names it",
};

/** Who acts next, in operator words. Keyed by the decision's owner token so the two cannot drift. */
const UNCLAIMED_NEXT_ACTOR_LABEL: Record<UnclaimedGraphWorkOwner, string> = {
  "drain-window": "the continuation drain's fairness rotation",
  "planning-continuation-drain": "the planning continuation drain",
  "hold-release-sweep": "the hold/release sweep",
  /*
  FNXC:UnclaimedWorkOwnerReachability 2026-11-24-12:36 (RUFU-1177):
  Byte-identical to `UNCLAIMED_GRAPH_WORK_OWNER_LABEL` in `self-healing.ts`: the release refusal and the
  sweep's History line describe the same owner and must not read differently. The `Record<Owner, string>`
  typing is what makes a new owner token a compile error here rather than a refusal sentence with no wording.
  */
  "queue-release-sweep": "the pass that releases a queue wait (file-scope overlap or dependency)",
  "stranded-continuation-reclaim": "stranded-continuation reclaim",
  "wake-seams": "the wake that lifts the wait",
  "lease-holder": "the node holding the work-item lease",
  "execution-rearm": "the execution re-arm authority",
  "triage": "the planner, reached through a replan admission",
  "operator": "an operator",
  "live-session": "the session already running this card",
  "workflow-ir": "the workflow definition, which must name its planning and work-in-progress lanes",
  "this-pass": "the unclaimed-graph-work reconciliation pass",
};

/**
 * The honest admission suffix for a starved wait, or `null` to keep the existing wording. `null` is the
 * common case: a row the drain demonstrably consumed moments ago IS a queued run, and that sentence
 * survives byte-for-byte because it is still true.
 */
export function unclaimedPlanningWaitDetail(decision: UnclaimedGraphWorkDecision | undefined): string | null {
  if (!decision || !unclaimedWorkMeansStarved(decision)) return null;
  const cause = UNCLAIMED_PLANNING_WAIT_DETAIL[decision.code]
    ?? `the planning continuation is unclaimed (${decision.code})`;
  return ` Plan Review is already queued for this card, but nothing will dispatch it: ${cause}. The card stays put, and the next actor is ${UNCLAIMED_NEXT_ACTOR_LABEL[decision.owner] ?? decision.owner}.`;
}

function planReviewArmingSuffix(
  arming: PlanReviewArming,
  unclaimed?: UnclaimedGraphWorkDecision | null,
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-08:20 (RUFU-807 Step 4):
  The card's own persisted starvation observation, read off `task.sourceMetadata` — no new store read, and
  no second opinion about a fact the sweep already wrote. It is consulted by the TWO arms that name a run
  (`armed` and `bailed: "active-continuation"`), because those are the only arms that can promise one, and
  it outranks the RUFU-1050 unclaimed text: an unclaimed row explains why a healthy queue is not draining,
  while a starvation observation is this card's own measured record of being skipped by the pass that would
  have evaluated it. `null` keeps every historical sentence byte-identical, which is what leaves RUFU-1050's
  and RUFU-698's assertions passing untouched.
  */
  starved?: TaskHoldReleaseStarvationEpisode | null,
): string {
  const honest = unclaimedPlanningWaitDetail(unclaimed ?? undefined);
  const starvedHonest = releaseSweepStarvedWaitDetail(starved ?? undefined);
  switch (arming.kind) {
    case "armed":
      /*
      FNXC:HoldReleaseArmedPriority 2026-11-21-08:20 (RUFU-807 Step 4):
      The arm that created a continuation row for a card the sweep has already deferred three times cannot
      finish its sentence with "and will run": arming the row is not what evaluates it, the sweep is. The
      measurement says the sweep has not reached this card, so that is the sentence.
      */
      return starvedHonest ?? " Plan Review is now queued for this card and will run; the card releases itself once it reports a passing verdict.";
    case "automatic":
      return " Plan Review runs before execution; this card stays in its planning lane until it reports.";
    case "unavailable":
      return " Plan Review could not be armed from this surface; stranded-continuation recovery re-arms it shortly.";
    case "bailed":
      switch (arming.bail) {
        case "active-continuation":
          /*
          FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
          The one arm that names a specific armed row, so it is the one arm that can promise a run that
          will never happen. When the decision says no consumer will take that row, say so instead.

          FNXC:HoldReleaseArmedPriority 2026-11-21-08:20 (RUFU-807 Step 4):
          The second cause of the same false promise, measured on the card rather than on the row: RUFU-805's
          row was healthy and due for five hours because the sweep that reads it never got as far as the
          card. A starvation observation therefore pre-empts even a `null` unclaimed decision — the row may
          be perfectly claimable and the card still never evaluated.
          */
          return starvedHonest ?? honest ?? " Plan Review is already queued for this card and will run; the card releases itself once it reports a passing verdict.";
        case "plan-review-passed":
          return " A passing Plan Review has just been recorded — move the card again and it will be admitted.";
        case "awaiting-approval":
          return " Plan Review cannot start while the plan is held for your approval — approve the plan to continue.";
        case "paused":
          return " This card is paused — unpause it so Plan Review can run.";
        case "retry-owned":
          return " This card is parked after a failed run — Retry it to re-arm Plan Review.";
        case "no-pre-release-plan-review":
          // The gate that refused is not the gate the seam would arm; say nothing more than the cause.
          return "";
      }
  }
}

/**
 * FNXC:ExecutionAdmissionReason 2026-10-18-10:12 (RUFU-718):
 * The only place an admission refusal may arm work: `seedPreReleasePlanReviewContinuation` is the
 * sanctioned seam the planning handoff and FN-8592 already share, so an explicit operator release
 * re-arms the review the gate is waiting on without inventing a second recovery owner or a new
 * durable episode field. It never manufactures a verdict, and a narrow store adapter or a failing
 * seed transaction degrades to `unavailable` — a refusal must not become a dispatch failure.
 */
async function armPreReleasePlanReview(store: TaskStore, task: Task, ir: WorkflowIr): Promise<PlanReviewArming> {
  try {
    const seeded = await seedPreReleasePlanReviewContinuation(store, task, ir, { atomic: true });
    if (seeded.seeded) return { kind: "armed", workItemId: seeded.workItemId };
    return { kind: "bailed", bail: seeded.reason ?? "no-pre-release-plan-review" };
  } catch {
    // A narrow store adapter without the conditional seed writer, or a failing seed transaction,
    // must not turn a refusal into a dispatch failure — the recovery owner stays self-healing.
    return { kind: "unavailable" };
  }
}

/**
 * FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
 * A refused admission must leave the card closer to running than it found it, because the operator's
 * explicit move is the action that looks like the remedy. Two conditions can be discharged WITHOUT
 * waiving anything:
 *
 *  - `plan-review-pending` — arm Plan Review through `seedPreReleasePlanReviewContinuation`, the same
 *    seam the planning handoff and FN-8592 use. The review still has to pass; nothing is approved.
 *  - `planning-status` whose planner session is gone AND whose claim is the only blocker — perform the
 *    same stale-claim clear triage performs (`updateTask(id, { status: null })` plus a task-log line).
 *
 * The background sweep never discharges: FN-8592 stranded-continuation reconciliation, FN-8923,
 * RUFU-273, RUFU-288 and triage's own sweeps stay the sole owners of automatic repair, and no new
 * episode field or recovery loop is added here. Returns `continueRelease: true` only when the stale
 * claim was cleared and the caller should proceed with the release it was about to refuse.
 */
async function dischargeUnplannedAdmission(
  store: TaskStore,
  deps: HoldReleaseDeps,
  task: Task,
  ir: WorkflowIr,
  reason: UnplannedAdmissionReason | undefined,
  options: { explicit: boolean; canContinueRelease: boolean; pass?: HoldReleasePass },
): Promise<{ continueRelease: true } | { continueRelease: false; detail: string }> {
  const base = unplannedAdmissionDetail(reason);
  if (!reason) return { continueRelease: false, detail: base };
  if (reason === "plan-review-pending") {
    const arming: PlanReviewArming = options.explicit
      ? await armPreReleasePlanReview(store, task, ir)
      : { kind: "automatic" };
    /*
    FNXC:UnclaimedGraphWork 2026-11-17-01:05 (RUFU-1050):
    Only the arm that claims a queued run may be corrected, and only when the facts can be read. The
    background sweep's `automatic` arm states the order plan -> Plan Review -> execution without naming a
    row, so it stays untouched and the sweep path performs no new read. `pass` memoizes the work-item and
    prompt reads, so an explicit release re-uses what the gate above already fetched rather than re-reading.
    */
    let unclaimed: UnclaimedGraphWorkDecision | null = null;
    if (arming.kind === "bailed" && arming.bail === "active-continuation") {
      try {
        const items = await listWorkItemsObs(options.pass, store, task.id);
        const prompt = await readPromptObs(options.pass, store, task.id);
        unclaimed = await classifyUnclaimedWorkForTask(store, task, ir, {
          items: items ?? [],
          hasDurableSpec: typeof prompt === "string" && prompt.trim().length > 0,
          liveness: isTaskPlanningOrExecutionLive(task.id, { isTaskActive: deps.isTaskActive }) ? "live" : "idle",
        });
      } catch {
        // An unreadable card keeps the historical wording. Refusing to answer is not the same as
        // inventing a worse answer, and this seam's whole failure mode was over-promising.
        unclaimed = null;
      }
    }
    /*
    FNXC:HoldReleaseArmedPriority 2026-11-21-08:20 (RUFU-807 Step 4):
    Read off the row the caller already handed this function: the episode is the sweep's own record, so the
    honesty check costs one property lookup and performs no store read on a release hot path.
    */
    const starved = readHoldReleaseStarvationEpisode(task.sourceMetadata);
    return { continueRelease: false, detail: `${base}${planReviewArmingSuffix(arming, unclaimed, starved)}` };
  }
  if (reason === "planning-status") {
    const staleClaim = await clearStalePlanningClaimIfSoleBlocker(store, deps, task, ir, options.pass);
    if (staleClaim.cleared) {
      if (options.canContinueRelease) return { continueRelease: true };
      return {
        continueRelease: false,
        detail: "Cleared the stale `planning` claim a planner that never finished left behind — move the card again and it will be admitted.",
      };
    }
    if (staleClaim.reason === "plan-incomplete") {
      return {
        continueRelease: false,
        detail: "This card is still marked `planning` but no planner session is running, and its plan is not complete — replan it, then move the card again.",
      };
    }
  }
  return { continueRelease: false, detail: base };
}

/**
 * A stale `planning` claim whose planner session is gone is the one unplanned refusal an explicit
 * release can clear itself: the clear IS the repair (same write and same liveness predicate semantics
 * as triage's `clearStaleSpecifyingStatuses` / `sweepStalePlanningStatuses`). It is cleared only when
 * it is the sole blocker, proved by re-running the one decision source with the status removed — so a
 * card that would still be refused for a real reason keeps its claim, its reason, and its owner.
 */
async function clearStalePlanningClaimIfSoleBlocker(
  store: TaskStore,
  deps: HoldReleaseDeps,
  task: Task,
  ir: WorkflowIr,
  pass?: HoldReleasePass,
): Promise<{ cleared: true } | { cleared: false; reason: "live" | "plan-incomplete" }> {
  if (task.status !== "planning") return { cleared: false, reason: "live" };
  if (isTaskPlanningOrExecutionLive(task.id, { isTaskActive: deps.isTaskActive })) return { cleared: false, reason: "live" };
  // In-memory probe copy only — the durable clear below writes the real `status: null` patch.
  const afterClear = await evaluateUnplannedForExecution(store, { ...task, status: undefined }, ir, pass);
  if (afterClear.unplanned) return { cleared: false, reason: "plan-incomplete" };
  await store.updateTask(task.id, { status: null });
  if (typeof store.logEntry === "function") {
    await store.logEntry(
      task.id,
      "Auto-recovered: cleared the stale planning status left by a planner that never finished",
    ).catch(() => undefined);
  }
  return { cleared: true };
}

export type CapacityHoldReadiness =
  | { releasable: true }
  /*
  FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
  The readiness verdict already computed the closed reason; typing it here is what lets the refusal
  sites forward it instead of flattening six conditions into one code. `"unplanned"` stays a legal
  value because the sweep's `held` reason string is built from this field.
  */
  | { releasable: false; kind: "awaiting-planning"; reason: UnplannedAdmissionReason | "unplanned" }
  | { releasable: false; kind: "awaiting-approval"; reason: "awaiting-approval" };

/*
FNXC:WorkflowScheduling 2026-08-28-21:24:
A background hold-release pass must classify an unplanned or approval-held card as a non-candidate rather than manufacture a refusal for work nobody requested. Durable refusal recording belongs to explicit operator and external-event release requests inside `issueRelease`; this helper never records one and accepts no force or waiver input. The FN-7648 execution-entry invariant remains enforced at `issueRelease` for every release surface.
*/
export async function evaluateCapacityHoldReadiness(
  store: TaskStore,
  deps: HoldReleaseDeps,
  task: Task,
  ir: WorkflowIr,
  targetColumnId: string,
  pass?: HoldReleasePass,
): Promise<CapacityHoldReadiness> {
  if (!pass) return evaluateCapacityHoldReadinessInner(store, deps, task, ir, targetColumnId, undefined);
  // Net: the readiness gate's own gating time, excluding the unplanned/prompt/work-item work it records.
  return pass.net("readiness", () => evaluateCapacityHoldReadinessInner(store, deps, task, ir, targetColumnId, pass));
}

async function evaluateCapacityHoldReadinessInner(
  store: TaskStore,
  deps: HoldReleaseDeps,
  task: Task,
  ir: WorkflowIr,
  targetColumnId: string,
  pass: HoldReleasePass | undefined,
): Promise<CapacityHoldReadiness> {
  const targetColumn = findColumn(ir, targetColumnId);
  const targetIsProcessing = targetColumn ? resolveColumnFlags(targetColumn).countsTowardWip === true : false;
  if (!targetIsProcessing) return { releasable: true };
  if (isTaskBlockedOnApproval(task)) {
    return { releasable: false, kind: "awaiting-approval", reason: "awaiting-approval" };
  }

  const evaluation = await evaluateUnplannedForExecution(store, task, ir, pass);
  if (!evaluation.unplanned) return { releasable: true };

  /*
  FNXC:StrandedHoldContinuation 2026-07-26-14:15:
  Before FN-8592 this was an undeduplicated `schedulerLog.log`, not debug.
  A real-spec card with no continuation is a repairable fault, so warn only
  when the exact shared predicate confirms every guard; ordinary unplanned
  and capacity-held cards remain quiet. Global/Engine pause participates in
  the predicate and suppresses this warning.
  */
  try {
    const column = findColumn(ir, task.column);
    const tasksDir = typeof store.getTasksDir === "function" ? store.getTasksDir() : undefined;
    if (column && tasksDir) {
      // RUFU-209: the unplanned gate above may already have read this task's prompt for the pass;
      // reuse the memo, and reuse the sweep's prefetched settings snapshot rather than re-reading it.
      const promptContent = await readPromptObs(pass, store, task.id);
      let settings = pass?.settings;
      if (!settings) {
        settings = await store.getSettings();
        // RUFU-209: the sweep prefetches settings once; a fallback read here is real extra work and
        // must show up in the summary as `evalSettings>0` instead of hiding behind `settings=1`.
        if (pass?.counters) pass.counters.evalSettings += 1;
      }
      const continuations = await listWorkItemsObs(pass, store, task.id);
      if (!continuations) throw new Error("no-work-item-reader");
      /*
      FNXC:PlanningExecutionLiveness 2026-09-06-00:29:
      This shared liveness classification only suppresses a stranded-continuation warning; it does not
      widen or release the execution gate. Including the planner here keeps diagnostics aligned with the
      self-healing decisions without turning an in-flight plan into a release candidate.
      */
      const live = isTaskPlanningOrExecutionLive(task.id, { isTaskActive: deps.isTaskActive });
      const stranded = evaluateStrandedHoldContinuation({
        task,
        columnFlags: resolveColumnFlags(column),
        ir,
        continuations,
        stepResults: task.workflowStepResults,
        effectiveSettings: { autoMerge: resolveEffectiveAutoMerge(task, settings) },
        enginePaused: settings.globalPause === true || settings.enginePaused === true,
        promptContent,
        live,
        stalenessMs: deps.now() - new Date(task.columnMovedAt ?? task.updatedAt).getTime(),
        graceMs: 60_000,
        now: deps.now(),
      });
      const key = `${task.id}:${task.column}`;
      if (stranded.stranded && !strandedHoldWarningMemo.has(key)) {
        strandedHoldWarningMemo.add(key);
        schedulerLog.warn(`Stranded hold continuation for ${task.id} in ${task.column}; self-healing reconciliation will re-seed Plan Review`);
      }
    }
  } catch {
    // Diagnostics must never widen the release gate or prevent its normal refusal.
  }

  return { releasable: false, kind: "awaiting-planning", reason: evaluation.reason ?? "unplanned" };
}

/**
 * Resolve the release target column for a held card.
 *
 * For `capacity` holds, the target is the nearest downstream column (by the
 * workflow's column adjacency, breadth-first from the hold column) that carries
 * a capacity (`wip`) trait — for the default workflow this is `in-progress`.
 * For other release kinds the target is the first adjacency neighbor that is not
 * the hold column itself (the forward step out of the hold).
 */
function resolveReleaseTarget(ir: WorkflowIr, fromColumn: string, preferCapacity: boolean): string | undefined {
  const v2 = ir as WorkflowIrV2;
  const orderedIds = Array.isArray(v2.columns) ? v2.columns.map((c) => c.id) : [];
  const fromIdx = orderedIds.indexOf(fromColumn);
  const adjacency = resolveColumnAdjacency(ir);
  const neighbors = adjacency.get(fromColumn) ?? [];

  if (preferCapacity) {
    // Walk FORWARD in declared order for the nearest capacity-bearing column;
    // the hold releases downstream, never backward.
    for (let i = fromIdx + 1; i < orderedIds.length; i++) {
      const col = findColumn(ir, orderedIds[i]);
      if (col && resolveColumnFlags(col).countsTowardWip && neighbors.includes(orderedIds[i])) {
        return orderedIds[i];
      }
    }
    // No directly-adjacent capacity column: fall back to the nearest forward
    // capacity column reachable via adjacency BFS.
    const seen = new Set<string>([fromColumn]);
    const queue = [...neighbors];
    while (queue.length > 0) {
      const candidate = queue.shift()!;
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      const col = findColumn(ir, candidate);
      if (col && resolveColumnFlags(col).countsTowardWip) return candidate;
      for (const next of adjacency.get(candidate) ?? []) {
        if (!seen.has(next)) queue.push(next);
      }
    }
  }

  // Forward neighbor (declared-order next) if it is adjacent; else any neighbor
  // that is forward in declared order; else the first neighbor.
  const forwardId = fromIdx >= 0 ? orderedIds[fromIdx + 1] : undefined;
  if (forwardId && neighbors.includes(forwardId)) return forwardId;
  const forwardNeighbor = neighbors.find((n) => orderedIds.indexOf(n) > fromIdx);
  if (forwardNeighbor) return forwardNeighbor;
  return neighbors.find((n) => n !== fromColumn);
}

/** Evaluate the exact hold-to-target refusal without dispatch side effects. */
export async function evaluateTaskReleaseGate(store: TaskStore, task: Task, options: { ir?: WorkflowIr } = {}): Promise<TaskReleaseGateVerdict | undefined> {
  const ir = options.ir ?? await resolveWorkflowIrForTask(store, task.id);
  if (!isHeldTask(ir, task)) return undefined;
  const releaseTargetColumn = resolveReleaseTarget(ir, task.column, true);
  if (!releaseTargetColumn) return undefined;
  const targetColumn = findColumn(ir, releaseTargetColumn);
  const targetCountsTowardWip = targetColumn ? resolveColumnFlags(targetColumn).countsTowardWip === true : false;
  const result = targetCountsTowardWip
    ? await evaluateUnplannedForExecution(store, task, ir)
    : { unplanned: false, reason: null, readyAtCapacityBoundary: false };
  const blockedOnApproval = targetCountsTowardWip && isTaskBlockedOnApproval(task);
  return {
    promoteBlocked: result.unplanned || blockedOnApproval,
    unplannedForExecution: result.unplanned,
    blockedOnApproval,
    reason: result.reason ?? (blockedOnApproval ? "awaiting-approval" : null),
    readyAtCapacityBoundary: result.readyAtCapacityBoundary,
    ...(result.planReview ? { planReview: result.planReview } : {}),
    releaseTargetColumn,
    targetCountsTowardWip,
    evaluatedAt: new Date().toISOString(),
    ...(task.updatedAt ? { evaluatedForUpdatedAt: task.updatedAt } : {}),
  };
}

// ── Dependency satisfaction (KTD-5 + FN-5719 dual-accept) ─────────────────────

/*
FNXC:WorkflowLifecycleColumns 2026-07-28-00:20 (Phase B / slice B2) DELIBERATE-LITERAL:
Reviewed as a U5 conversion candidate and deliberately NOT converted. This is the LEGACY
half of the FN-5719 dual-accept pair in `dependencySatisfied` below: the trait half already
handles renamed workflows, and this half exists specifically to honor the pre-trait
completion signal and to log a `merge:dependency-parity-diff` audit event when the two
disagree. Converting it to traits would make both halves compute the same answer — deleting
the compatibility signal AND the divergence detector in one move, while looking like a
cleanup. The literal IS the semantic here.

Its removal is the dual-accept window CLOSING, which is U12's call, not a Phase B refactor.
Recorded for the U12 literal ratchet's allowlist; that ratchet does not exist in the tree
yet, so grep `DELIBERATE-LITERAL` to enumerate the sites it must admit.
*/
/** Legacy completion signal: dependency's column is a terminal/handoff column. */
function legacyDependencySatisfied(dep: Task): boolean {
  return dep.column === "done" || dep.column === "in-review";
}

/**
 * KTD-5 dependency satisfaction: the dependency task's current column has the
 * `complete` trait flag in ITS resolved workflow. Dual-accept (FN-5719): the
 * legacy completion signal (done/in-review column, or an accepted
 * completion-handoff marker) is also honored; when the two disagree an
 * audit-diff event is logged.
 */
type DependencyEvaluation = { satisfied: boolean; truncated: boolean };
type SweepCounters = { settings: number; tasks: number; batchSelections: number; selections: number; definitions: number; handoffMarkers: number; prompts: number; workItems: number; evalSettings: number; heldCandidates: number };
type SweepCtx = {
  store: TaskStore;
  resolverStore: WorkflowIrResolverStore;
  irCache: Map<string, WorkflowIr>;
  selectionCache: WorkflowSelectionCache;
  /** The pass's synchronous IR cache reader — see `createCachedWorkflowIrReader` in `@fusion/core`. */
  cachedWorkflowIr: (taskId: string) => WorkflowIr | undefined;
  handoffMemo: Map<string, boolean>;
  /**
   * RUFU-209: per-pass non-truncated verdict per dependency id. `handoffMemo` only de-duplicated the
   * marker read; two cards depending on the same unfinished task still re-resolved its IR and
   * re-emitted `merge:dependency-parity-diff` once each. The verdict is pure over pass-stable inputs
   * (IR + selection + marker are all memoised), so computing it once per dependency id and reusing it
   * changes no release decision — it just stops the redundant pass. Truncated (budget) results are
   * deliberately NOT stored, so a card re-entered under budget still gets a fresh, non-truncated answer.
   */
  dependencyMemo: Map<string, DependencyEvaluation>;
  counters: SweepCounters;
  expired: () => boolean;
  pass: HoldReleasePass;
};

async function dependencySatisfied(ctx: SweepCtx, dep: Task): Promise<DependencyEvaluation> {
  if (ctx.expired()) return { satisfied: false, truncated: true };
  /*
  FNXC:HoldReleaseAttribution 2026-09-09-23:25 (RUFU-209):
  Every edge used to re-run the dependency's readiness decision — IR resolve, handoff-marker
  read, column scan — so a fan-out board (K cards on one dependency) paid K× for the same
  answer. The decision is a pure function of the dependency's ROW in this pass's board snapshot
  plus pass-cached facts, so it is memoised per distinct dependency id for THIS PASS only
  (ctx.dependencyMemo dies with the pass). Budget-truncated outcomes never reach the memo: the
  expiry checks above return before the memo write, so a timing cut is never laundered into a
  durable "unsatisfied" verdict for later dependents.
  */
  const memo = ctx.dependencyMemo.get(dep.id);
  if (memo) return memo;
  // Same hoist as the candidate loop: the dependency's IR is a cache read whenever the pass resolved its
  // workflow, and the awaited resolver remains for every card the cache cannot answer.
  const ir = ctx.cachedWorkflowIr(dep.id) ?? await resolveWorkflowIrForTask(ctx.resolverStore, dep.id, ctx.irCache, ctx.selectionCache);
  const column = findColumn(ir, dep.column);
  const completeFlag = column ? resolveColumnFlags(column).complete === true : false;

  let markerAccepted = ctx.handoffMemo.get(dep.id);
  // FNXC:WorkflowScheduling 2026-08-09-08:16: false is the normal memoized
  // result for an absent handoff marker; test membership rather than its value
  // so several dependents sharing an unfinished dependency issue one read.
  if (!ctx.handoffMemo.has(dep.id)) {
    if (ctx.expired()) return { satisfied: false, truncated: true };
    try {
      ctx.counters.handoffMarkers += 1;
      markerAccepted = (await ctx.pass.time("handoff", () => ctx.store.getCompletionHandoffAcceptedMarker(dep.id))) !== null;
    } catch {
      markerAccepted = false;
    }
    ctx.handoffMemo.set(dep.id, markerAccepted);
  }
  const legacy = legacyDependencySatisfied(dep) || markerAccepted === true;

  if (completeFlag !== legacy) {
    /*
    FNXC:RunAudit 2026-08-29-00:24:
    FN-245 removes force-promote; hold-release telemetry remains best-effort so a
    hostile audit sink never gates a sweep, explicit promote, or event release.
    */
    void emitBoundedRunAudit(ctx.store, {
        taskId: dep.id,
        agentId: "scheduler",
        runId: `hold-release:${dep.id}`,
        domain: "database",
        mutationType: "merge:dependency-parity-diff",
        target: dep.id,
        metadata: {
          depId: dep.id,
          completeFlagResult: completeFlag,
          legacyResult: legacy,
          source: "hold-release.dependency",
        },
      }, { log: schedulerLog });
  }
  // Dual-accept: satisfied if EITHER signal says so (the dual-accept window
  // closes at graduation per U12; until then both are accepted).
  const result: DependencyEvaluation = { satisfied: completeFlag || legacy, truncated: false };
  ctx.dependencyMemo.set(dep.id, result);
  return result;
}

/**
 * RUFU-209: the sweep's `dependency` phase = one card's whole dependency-gate wall time, with the
 * handoff-marker leaf subtracted so `handoff` is not double-counted. Memoised verdicts make the
 * shared-dependency re-check near-instant, so the recorded time reflects real work, not re-derivation.
 */
async function evaluateDependenciesPhase(ctx: SweepCtx, task: Task, allTasks: Task[]): Promise<DependencyEvaluation> {
  return ctx.pass.net("dependency", () => allDependenciesSatisfied(ctx, task, allTasks));
}

async function allDependenciesSatisfied(ctx: SweepCtx, task: Task, allTasks: Task[]): Promise<DependencyEvaluation> {
  for (const depId of task.dependencies ?? []) {
    if (ctx.expired()) return { satisfied: false, truncated: true };
    const dep = allTasks.find((t) => t.id === depId);
    if (!dep) continue; // missing dep does not block (matches scheduler posture)
    const evaluation = await dependencySatisfied(ctx, dep);
    if (evaluation.truncated || !evaluation.satisfied) return evaluation;
  }
  return { satisfied: true, truncated: false };
}

// ── Timer release ─────────────────────────────────────────────────────────────

/** Resolve the timer deadline (ms epoch) for a timer hold, or `undefined` if not
 *  resolvable. Supports an explicit `deadlineAt` (ISO or ms) or a relative
 *  `durationMs`/`timerMs` measured from `columnMovedAt`. */
function resolveTimerDeadline(holdConfig: Record<string, unknown>, task: Task): number | undefined {
  const deadlineAt = holdConfig.deadlineAt;
  if (typeof deadlineAt === "number" && Number.isFinite(deadlineAt)) return deadlineAt;
  if (typeof deadlineAt === "string") {
    const parsed = Date.parse(deadlineAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  const duration =
    (typeof holdConfig.durationMs === "number" ? holdConfig.durationMs : undefined) ??
    (typeof holdConfig.timerMs === "number" ? holdConfig.timerMs : undefined);
  if (typeof duration === "number" && Number.isFinite(duration)) {
    const base = Date.parse(task.columnMovedAt ?? task.createdAt);
    if (Number.isFinite(base)) return base + duration;
  }
  return undefined;
}

// ── Capacity availability (same counting rule as the in-txn check) ────────────

/**
 * Count cards occupying the (workflow, column) capacity slot from a task
 * snapshot, mirroring the store's in-txn count: cards in the column now, plus
 * (when countPending) cards mid-`transitionPending` targeting it, scoped to the
 * SAME effective workflow. This is the sweep's *pre-check* — the authoritative
 * arbitration is still the in-txn check, which rejects a losing racer.
 *
 * FNXC:ColumnCapacity 2026-10-10-19:52 (RUFU-362): the mirror holds only while the
 * failed-park exclusion is present here too. This loop previously counted every
 * non-deleted row, so a lane filled with `status:"failed"` parks reported itself full
 * and this sweep refused to release a ready card into it (`downstream-full`) even
 * though live WIP was zero — the mirror agreed with the store while BOTH disagreed
 * with FN-8704. Occupancy now filters through `isFailedWipPark`, the same predicate
 * `isRunningAgentTask` and both store counters use, so the four consumers cannot drift
 * again: the exclusion sits before BOTH count arms, so a dead row also cannot keep a
 * `transitionPending` reservation on the column.
 */
function countCapacitySlot(
  allTasks: Task[],
  // Pre-built taskId → effective workflowId map (one pass per sweep) so this
  // counting loop avoids a per-task `effectiveWorkflowId` DB call.
  effectiveWorkflowIdByTask: Map<string, string>,
  // U4/KTD-9: the SET of columns whose occupancy shares one budget with the
  // target (resolveWipBudgetColumns). Two wip columns sharing a `limitSetting`
  // are counted together so the pooled budget cannot silently multiply.
  budgetColumns: ReadonlySet<string>,
  workflowId: string,
  countPending: boolean,
): number {
  let count = 0;
  for (const t of allTasks) {
    if (resolveCapacityPoolId(effectiveWorkflowIdByTask.get(t.id)) !== workflowId) continue;
    // Dead parks hold no slot — see `isFailedWipPark` for the ruling and its history.
    if (isFailedWipPark(t)) continue;
    if (budgetColumns.has(t.column)) {
      count += 1;
      continue;
    }
    if (!countPending) continue;
    const tp = (t as Task & { transitionPending?: { toColumn?: string } | null }).transitionPending;
    if (tp && typeof tp === "object" && typeof tp.toColumn === "string" && budgetColumns.has(tp.toColumn)) count += 1;
  }
  return count;
}

// ── The sweep ─────────────────────────────────────────────────────────────────

/**
 * Run one hold/release sweep pass for the default workflow-column runtime.
 */
/*
FNXC:HoldReleaseInstrumentation 2026-07-25-14:35:
Operator-reported symptom: "tasks that finish planning and are ready don't move immediately — there
is a long delay." The sweep already logged per-task hold REASONS, but nothing recorded how LONG a
card waited or how long the sweep itself took, so the delay could not be attributed between (a) the
poll cadence, (b) sweep execution cost, and (c) a card legitimately waiting on capacity.

`heldSince` records when each task was first observed held with its current reason. On release the
elapsed time is logged; the entry is dropped when the task releases or stops being held, so the map
tracks only currently-held cards and cannot grow without bound. Reason changes reset the clock, so
"waiting 4m on downstream-full" is never conflated with "waiting 4m on deps-unsatisfied".
*/
const heldSince = new Map<string, { reason: string; sinceMs: number }>();

/** Sweeps slower than this are the delay rather than a symptom of it — log loudly. */
function createCountingResolverStore(store: TaskStore, counters: SweepCounters): WorkflowIrResolverStore {
  return new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      // FNXC:WorkflowScheduling 2026-08-09-10:39: The counting facade must
      // preserve an absent optional async reader. Replacing `undefined` with a
      // wrapper makes the resolver select a throwing async path instead of its
      // established synchronous fallback.
      if (typeof value === "function" && (property === "getTaskWorkflowSelectionAsync" || property === "getTaskWorkflowSelection")) {
        return (...args: unknown[]) => { counters.selections += 1; return Reflect.apply(value as (...values: unknown[]) => unknown, target, args); };
      }
      if (typeof value === "function" && property === "getWorkflowDefinition") {
        return (...args: unknown[]) => { counters.definitions += 1; return Reflect.apply(value as (...values: unknown[]) => unknown, target, args); };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as WorkflowIrResolverStore;
}

const SLOW_SWEEP_WARN_MS = 2_000;
/*
FNXC:WorkflowScheduling 2026-08-09-08:16:
Issue #3364 requires a bounded sweep to stop starting new awaits after its budget, not to claim cancellation of an already-issued database call. Preamble truncation therefore emits the same measured one-line warning as loop truncation, including the unscanned count and overrun, so a stalled control plane is diagnosable even before card evaluation begins.
*/
/*
FNXC:HoldReleaseReadFields 2026-11-26-17:27 (RUFU-1207):
The release pass declares the wide fields it actually reads, so the store stops shipping the ones no
release decision can address.

Measured on the live board this defect starves (project `proj_9326d74a133b421a`, 1 200 live rows),
2026-11-26:
- `explain (analyze, buffers)` for the pass's own row filter reports `Execution Time: 4.965 ms`
  (`Seq Scan on tasks … Buffers: shared hit=1022`), while the pass line reads
  `prefetch 13014ms … scanned=0, heldCandidates=0, budget-truncated unevaluated=1010,
  budgetOverrunMs=2398`. So the 13 s is NOT the query — it is this process hydrating ~43 MB of row
  text while the host sits at `load average: 20.75` with 108 Postgres backends. A pass whose only
  expensive leg is CPU-starved hydration ends under its own budget having evaluated nothing, which is
  exactly the measured 1 release per 24 h for 446 held cards.
- Wide-column bytes shipped per pass over that project: `log` 63 MB (already excluded),
  `workflow_step_results` 9.98 MB, `description` 4.97 MB, `comments` 3.70 MB, `summary` 3.40 MB,
  `source_metadata` 3.14 MB, `steps` 722 kB, `steering_comments` 275 kB, `attachments` 8 kB.

Declared members (the closed `TaskListReadField` union): `workflowStepResults` (`isPlanReviewSatisfied`),
`description` (the seed-prompt predicate, `isUnplannedSeedPrompt(prompt, task.id, task.title,
task.description)`), `source` (`task.sourceMetadata` stall episodes plus the persisted plan-handoff
shape), and `steps` (that same handoff shape). Dropped: `summary`, `comments` + `steeringComments`,
`attachments` — the property inventory of this file names no read of them, and `log` stays out through
`excludeLog`. The saving is the parse, not the transfer: every dropped column is jsonb the driver
would otherwise hand to JSON.parse for a card this pass may only release or hold.

`slim: true` stays rejected for the reason already audited below the call site — it re-derives `steps`
from each card's `PROMPT.md`, so release decisions could shift as a side effect of a bandwidth change.
A declared read-set buys the same bandwidth with no such side effect, and is a strict SUBSET of today's
row by construction.

FNXC:HoldReleaseSingleBoardRead 2026-11-30-16:20 (RUFU-1207 Step 4):
This set is EXPORTED because it is no longer only the sweep's read shape: the scheduler's tick now reads
the board ONCE in this shape and hands the rows down (`deps.tasks`), so the two spellings must be one
fact. It is also the measured answer to "which wide field does anything actually read?" — the union of
what the release decisions read and what every other consumer of the tick's rows reads, checked against
the closed `TaskListReadField` union rather than guessed. Correcting one claim made above while doing
that audit: at HEAD `slim` no longer blanks `prInfo`/`review`. Those derivations are gated on `derive`,
which both the tick and this read already pass as false; the live `slim` delta is the `steps`
re-derivation in `finalizeSlimListTask` plus `task.log = []` (which `excludeLog` already buys). The
`steps` half is why the export exists as a SELECTION rather than as a `slim` flag: a tick row set that
re-derived steps would hand the sweep a different `steps` value than the one its own read returns, which
is precisely the decision-shift the paragraph above refuses.
*/
export const SWEEP_READ_FIELDS = [
  "description",
  "steps",
  "source",
  "workflowStepResults",
] as const satisfies readonly TaskListReadField[];

const SWEEP_BUDGET_MS = 10_000;
/*
FNXC:HoldReleasePrefetchAllowance 2026-12-08-13:24 (RUFU-1406):
One wall-clock deadline used to govern BOTH the reading phase and the release loop, and on a
1 168-task board the read spent all of it: passes printed `prefetch 7158-13827ms` against this ~10 s
budget with `examined=0` and `released=0`, some dying at `preambleStage=before-board-read`, while the
WIP inflow stayed structurally impossible (RUFU-1406). `getSettings` alone was measured at 11-13 s in
two passes under host contention (load 20.75), and the self-read `listTasks` leg reached 13.8 s.

This is an ALLOWANCE, not a new budget: `SWEEP_BUDGET_MS` stays 10 s and is now charged ONLY to the
examine phase, whose deadline is pinned when the reading phase ends. 20 s covers the measured
prefetch maximum with ~45% headroom while keeping the declared total window bounded at
`PREFETCH_ALLOWANCE_MS + SWEEP_BUDGET_MS + POST_LOOP_ALLOWANCE_MS` (32 s), against the 117 s-1 536 s
pathological passes this replaced.

`budgetOverrunMs` keeps ONE stated meaning: wall time beyond that TOTAL declared window
(prefetch allowance + release budget + post-loop allowance), printed on both summary shapes and on
the `scheduler:hold-release-pass` row. Post-loop overrun is additionally bounded and reported by the
post-loop's own fields; the overrun arm exists for the residual shape - a pass that never set
`budgetTruncated` yet still exceeded its window because one uncancellable operation overshot a check
that runs only BETWEEN units of work.
*/
const PREFETCH_ALLOWANCE_MS = 20_000;
const inFlightSweepProjects = new Set<string>();
/*
FNXC:HoldReleaseTruncationRotation 2026-10-16-19:56 (RUFU-698 Step 3):
A budget-truncated pass stops at `breakIndex`, and the next pass re-sorts the SAME list into the SAME
order (core's priority → createdAt → id comparator is deterministic), so the cards behind the break are
re-skipped every single time. Field evidence: `budget-truncated unevaluated=444` on every pass of a
642-task project while `released=0` and `capacity_refused=0` — that is a starved tail, not saturation.
Recording the tail per project key and evaluating it FIRST on the next pass is a deliberate BOUNDED
priority inversion: a card the sweep never examined goes before cards it never competed with. It is
bounded twice — to `MAX_ROTATED_DEFERRED_IDS`, keeping the front of the tail because that is the part
the next pass would reach anyway — and it ends by construction at the first pass that finishes inside
its budget, which deletes the entry.

FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
The bound above is the one that starved the board it was written for. Recording the tail was a
`Map.set` of `tail.slice(0, 500)`, so each truncated pass REPLACED the whole pending set with the front
500 ids behind its own break, and the ids it had just evaluated fell behind that break too — refilling
the window ahead of the ids deeper than index 500, which entered neither the window nor queue order in
any number of passes. The field line RUFU-698's own comment cites is the witness read back:
`budget-truncated unevaluated=700, rotated-deferred=500` on every pass while `released=0`, and the
bucket table in RUFU-1064 shows 9 of 164 cards in the 800-999 id range and 3 of 58 above 1000 ever
carrying a release episode. So the number 500 stays and its MEANING changes: it is now the size of the
WINDOW one pass places at the front of its order, while the pending population itself lives in
`release-queue.ts`'s bounded fairness queue under its own, larger ceiling. Ids past the window are not
ids past the queue — they rise into a later window instead of waiting behind already-served cards.
*/
const MAX_ROTATED_DEFERRED_IDS = 500;
/*
FNXC:HoldReleaseArmedPriority 2026-11-21-04:05 (RUFU-807 Step 2):
How many continuation-backed ("armed") cards the priority partition may hold. BOUNDED, and smaller than
the deferred window on purpose: an armed population of 3 000 on a big board must not invert into "every
armed card stays ahead of every scheduled card forever" — that only relocates RUFU-807's starvation onto
the rest of the board. Armed cards past the cap are still evaluated, in queue order, in the third
partition; the cap bounds just the part guaranteed to sit inside the next pass's budget.

RUFU-698's rotation applies INSIDE this partition too, under the same one-pass-bounded inversion rule, so
an armed population larger than one pass's budget rotates instead of re-refusing the same tail.
*/
const MAX_ARMED_PRIORITY_IDS = 200;
/*
FNXC:HoldReleasePostLoopBound 2026-11-30-13:41 (RUFU-1207 Step 3):
The five write phases that run AFTER the candidate loop were outside every bound and outside every named
bucket at once, so their cost printed as `unattributed` and their duration was unbounded. Which five: the
starvation naming, the badge clear, the never-evaluated retraction, the never-evaluated announcement, and
the per-held-card WIP-admission publish - the last of them uncapped outright, one awaited write for every
entry of `result.held`.

Measured on the board this defect starves (proj_9326d74a133b421a, 2026-11-25): pass durations of 87 s to
2 117 s against `SWEEP_BUDGET_MS = 10 000`, one pass reporting `evaluate 1536439ms over 984 tasks
(unattributed=1536439ms)` with `released=0`, and `budgetOverrunMs` up to 1 535 275. The pass that had
already given up on evaluating a card then went on writing for twenty minutes.

Why a SEPARATE allowance and not the release budget: the release decision itself is taken inside the loop
and is never withheld, so what this bound governs is the pass's ability to EXPLAIN itself. For three of the
five phases the write is a report the next pass owes again anyway - `wip-admission-park.ts`'s refresh floor
bounds how often one card's marker may be rewritten, RUFU-807's own refresh floor bounds a starvation badge,
and the never-evaluated announcements are deduped per window - so withholding one pass's share delays a
line, it does not delete it. The publish fan-out is the exception and is stated where it runs: its episode
feeds the next pass's refusal cooldown, so withholding it re-costs a release attempt, and only the time
bound is admissible there. Folding these writes into `SWEEP_BUDGET_MS` instead would have let the diagnostics
compete with releases for the same minutes, which is how a pass ends up explaining nothing AND releasing
nothing.

Why a write ceiling sits beside the time bound: `POST_LOOP_ALLOWANCE_MS` is the wall a healthy store fits
inside, but a store that answers slowly is exactly the host where the pass was already measured at tens of
minutes. A time gate cannot interrupt an awaited write, so the awaited-write ceiling is what makes the
bound true against a hostile sink rather than only against a fast one - sized so that it can never lower a
phase's own documented cap, which is a bound's job no more than an ordering change is.
*/
const POST_LOOP_ALLOWANCE_MS = 2_000;
/*
FNXC:HoldReleasePostLoopBound 2026-11-30-14:20 (RUFU-1207 Step 3, corrected by measurement):
The pass-wide awaited-write ceiling is deliberately FOUR TIMES the largest per-phase cap
(`MAX_STARVATION_WRITES_PER_PASS` and `MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS` are both 100), so it can
only ever bite a pass whose store is already misbehaving; it never lowers a phase's own cap. An earlier
value of 120 did exactly that, and the measurement is `hold-release-sweep-fair-window.test.ts`'s AC1 bound
case: 600 capacity-hold candidates at `budgetMs=100/chargeMs=5`, and with the ceiling at 120 the queue froze
at `fairness-queue=480, fairness-advanced=120` while the SAME 120 ids were re-evaluated on every pass from
7 to 31, so the deepest card was never reached and RUFU-1064's acceptance bound went red. At 400 the same
run is green. A ceiling that silently re-ranks a phase below its own documented cap is not a bound, it is an
undeclared behavior change wearing a bound's clothes.
*/
const MAX_POST_LOOP_WRITES_PER_PASS = 400;
/*
FNXC:HoldReleasePostLoopBound 2026-11-30-14:20 (RUFU-1207 Step 3, corrected by measurement):
The `publishWipAdmissionHold` fan-out is bounded by the post-loop ALLOWANCE and deliberately NOT by a
per-pass write count, which is the one shape an earlier revision of this block capped. The reason is
measured, not assumed: the episode this fan-out writes is not only a badge, it is the INPUT to RUFU-558's
refusal cooldown (`wipAdmissionReleaseAttemptIsCooling`, fed by `wip-admission-park.ts`), so a card whose
publish is withheld pays the expensive leg — readiness probes, `reserveSlot`, the in-transaction move — all
over again on the next pass. Measured with a count cap of 100 on a 600-card fixture: the withheld cards never
cooled, the pass spent its whole charged reach re-paying them, and the fairness queue stopped advancing (see
the 120 ceiling note above). So the honest statement is the inverse of the obvious one: withholding a publish
is NOT merely a cadence miss, it re-costs a release attempt. Only the time bound is admissible here.

FNXC:HoldReleaseFairnessCoverage 2026-12-07-10:24 (RUFU-1296 Step 3):
"Only the time bound is admissible" was implemented as `expired()` alone, and that is the bound applied
AFTER the fact: it reports an overrun the pass has already paid for. Field measurement on
`proj_9326d74a133b421a` (2026-12-07) puts the whole pass overrun in this one phase —
`post-loop-publish=6718ms` against `budgetOverrunMs=6731ms` with `held=8`, and `post-loop-publish=7632ms` on
the next pass — i.e. the pass spent its release budget in the loop and then spent 3.4x its
`POST_LOOP_ALLOWANCE_MS = 2 000` publishing markers for cards it had already refused. This fan-out is the
ONLY post-loop phase that does not go through `runPostLoopSlices`, so it is the only one that kept neither of
the two bounds RUFU-1311 built: it never consulted `writesAffordableByAllowance` (so it starts a publish
whose cost exceeds what the allowance has left) and never called `observeSliceCost` (so the carried per-write
estimate stayed `0` on a pass whose only post-loop work is publishing, which makes that same helper answer
`Infinity` for every later pass as well). The bound was blind on both sides — it could not price a publish
and could not learn what one costs — which is RUFU-1311's own sentence verbatim: a bound that bounds the
second slice onward while the first is unconditional is not a bound, it is a report of what went wrong.

The fix reuses those two existing bounds and adds no constant, no knob, and no cap change: a publish starts
only while the remaining allowance can be believed to pay for one, and each completed publish folds its
cost into the carried estimate. The estimate is a per-awaited-LEG figure and a publish leg is the episode
write plus its History mirror, so folding it in biases the shared estimate toward the most expensive leg the
post-loop pays — the conservative direction for a bound, and the reason `MAX_POST_LOOP_WRITES_PER_PASS` and
`POST_LOOP_ALLOWANCE_MS` can both stay exactly where they are. The first publish of the first pass is still
unpriced and still goes out; that blind spot is `runPostLoopSlices`'s documented one, not a new one. What the
phase may no longer do is overrun its allowance by an amount it never measured.
*/
/** The five post-loop phases, in the order the pass runs them. Closed, because the withheld map, the
 *  summary and the audit row all name the same five and a sixth name must be a deliberate act.
 *
 *  Exported, not because a consumer outside the module is required, but because a closed vocabulary that
 *  only the producer can name gets re-typed by every matcher: the test that checks the withheld map covers
 *  the vocabulary has to carry its own copy otherwise, and a copy a producer can drift away from is a
 *  drift waiting to happen (the same reason a refusal matcher reads the exported literal it matches).
 */
export const POST_LOOP_PHASES = [
  "post-loop-starved",
  "post-loop-badges",
  "post-loop-resolved",
  "post-loop-wait-lines",
  "post-loop-publish",
] as const;
type PostLoopPhase = (typeof POST_LOOP_PHASES)[number];

/**
 * The post-loop budget: a second, smaller bound with its own clock start, one awaited-write ceiling, and
 * a per-phase record of what it withheld. Created at the loop's end, never before it, so the release budget
 * keeps every millisecond it was promised.
 */
interface PostLoopBudget {
  /** The code-owned allowance this pass granted its post-loop writes. */
  readonly allowanceMs: number;
  /** True once the allowance is spent. A phase that sees it starts no work it could not finish. */
  expired(): boolean;
  /**
   * Wall-clock allowance still unspent. Paired with `writesAffordableByAllowance` so a phase can size a
   * slice by what it can finish rather than discovering the overrun after paying for it.
   */
  remainingAllowanceMs(): number;
  /** The process's carried per-write cost estimate; `Infinity` when no evidence exists yet. */
  writesAffordableByAllowance(remainingAllowanceMs: number): number;
  /** Fold one completed slice's cost into the carried estimate. */
  observeSliceCost(elapsedMs: number, count: number): void;
  /** The budget's own clock, so a caller can time a slice on the SAME clock the bound reads. */
  now(): number;
  /** Awaited writes still affordable this pass (0 once the ceiling is reached). */
  remainingWrites(): number;
  /** Charge the writes a phase actually issued. */
  spendWrites(count: number): void;
  /** Record that a phase withheld `count` items - the number the summary and the row must print. */
  withhold(phase: PostLoopPhase, count: number): void;
  withheldByPhase(): Record<string, number>;
  withheldCount(): number;
  writeCount(): number;
}

/*
FNXC:HoldReleasePassAudit 2026-11-30-13:41 (RUFU-1207 Step 2):
One durable row per notable hold-release pass. Why a row at all: every number that decides whether a card
leaves `todo` existed only in the process journal (`journalctl -u fusion-engine.service`), and the board
exposes a card's History line, not the sweep's arithmetic — so "why is this card still held?" could only be
answered by reading the daemon's log from the host. The measured line this replaces:

  Hold-release sweep: board=984, candidates=33, armed-first=2, slots=0, budget-truncated unevaluated=984,
  evaluate 1536439ms over 984 tasks (…, unattributed=1536439ms), fairness-queue=31, fairness-advanced=0

Dedupe is RUFU-318/RUFU-898's bucket over the SHARED core `WEDGE_RENOTIFY_COOLDOWN_MS` (never a copied
literal), with the window's bucket inside the key so expiry is a property of the key shape, and prune-before-
check so a sustained wedge stays bounded at 4 rows/day and the map cannot grow without bound. An ordinary
pass emits nothing, so the row means "this pass was not fine" rather than "a pass happened".
*/
const holdReleasePassAuditBuckets = new Map<string, number>();

/** True when this pass's shape is reportable and its window is open (claim the window as it is granted). */
function holdReleasePassAuditDue(key: string, nowMs: number): boolean {
  const bucket = Math.floor(nowMs / WEDGE_RENOTIFY_COOLDOWN_MS);
  for (const [seenKey, seenBucket] of holdReleasePassAuditBuckets) {
    if (seenBucket !== bucket) holdReleasePassAuditBuckets.delete(seenKey);
  }
  if (holdReleasePassAuditBuckets.get(key) === bucket) return false;
  holdReleasePassAuditBuckets.set(key, bucket);
  return true;
}

/**
 * Write the per-pass row through the FN-9175 bounded seam. Deliberately fire-and-forget: an audit sink that
 * is absent, throwing, or hanging may not delay a release sweep that is already the thing running long —
 * that inversion (telemetry becoming a lifecycle dependency) is what FN-9175 exists to prevent.
 */
function recordHoldReleasePassAudit(
  store: TaskStore,
  projectId: string,
  nowMs: number,
  metadata: Record<string, unknown>,
): void {
  const key = `${projectId}:${String(metadata.budgetTruncated) === "true" ? "truncated" : "overran"}`;
  if (!holdReleasePassAuditDue(key, nowMs)) return;
  void emitBoundedRunAudit(store, {
    agentId: "scheduler",
    runId: `hold-release-pass:${projectId}:${Math.floor(nowMs / WEDGE_RENOTIFY_COOLDOWN_MS)}`,
    domain: "database",
    mutationType: "scheduler:hold-release-pass",
    target: projectId,
    metadata,
  });
}

/**
 * FNXC:HoldReleasePreambleBlindness 2026-12-04-01:05 (RUFU-1311):
 * The size of the most recent board this process actually READ, per project. A pass that dies before the
 * board read has no count of its own to report, and `unevaluated=0` is a false measurement — it is the same
 * number a genuinely empty board prints. 11 of 37 RunFusion passes in one 3 h window printed exactly that.
 * The last honest scan is the only number such a pass may quote, and it quotes it as stale.
 */
const lastBoardScanByProject = new Map<string, number>();

/*
FNXC:HoldReleasePostLoopFirstSliceBound 2026-12-04-12:55 (RUFU-1311 item 1b):
The last honest per-write cost this process measured, carried across passes for the same reason
`lastBoardScanByProject` carries the last honest scan: the FIRST slice of a pass is the one slice no
in-pass evidence can price, and an allowance that cannot price it does not bound it. Measured on RunFusion
2026-12-04 over 37 passes: `post-loop-starved` p50 17 007 ms / max 163 705 ms against
`POST_LOOP_ALLOWANCE_MS = 2 000`, with ZERO `naming degraded` rows (the phase's own 100-write cap never
reached), and `expired()` only ever consulted BETWEEN slices — so exactly one 4-item slice was always paid
in full, and on that board four awaited `updateTask` writes cost 17 – 163 s. A bound that bounds the second
slice onward while the first is unconditional is not a bound; it is a report of what went wrong.

An estimate of zero means "no evidence yet": the first slice of the first pass is then allowed, and that
is stated in the withheld report rather than hidden. The estimate is an EWMA over whole slices, because a
slice is the unit this function can actually time.
*/
let postLoopWriteCostEwmaMs = 0;
const POST_LOOP_COST_EWMA_ALPHA = 0.4;

/** The carried per-write estimate, in ms. Zero means no measurement exists yet. */
export function postLoopObservedWriteCostMs(): number {
  return postLoopWriteCostEwmaMs;
}

/** Reset the carried estimate. Called from `resetHoldReleaseInstrumentation()` so one suite's slow fake
 * store cannot make another suite's pass refuse writes it could afford. */
export function resetPostLoopWriteCost(): void {
  postLoopWriteCostEwmaMs = 0;
}

function observePostLoopSliceCost(elapsedMs: number, count: number): void {
  if (count <= 0 || elapsedMs < 0) return;
  const observed = elapsedMs / count;
  postLoopWriteCostEwmaMs = postLoopWriteCostEwmaMs === 0
    ? observed
    : postLoopWriteCostEwmaMs + (observed - postLoopWriteCostEwmaMs) * POST_LOOP_COST_EWMA_ALPHA;
}

/**
 * How many writes the remaining allowance can still be believed to pay for. `Infinity` when no evidence
 * exists yet — the honest "we cannot predict the first slice" answer, which the caller still bounds by
 * the phase's own cap and by `expired()`.
 */
function writesAffordableByAllowance(remainingAllowanceMs: number): number {
  if (postLoopWriteCostEwmaMs <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor(remainingAllowanceMs / postLoopWriteCostEwmaMs);
}

export function createPostLoopBudget(now: () => number): PostLoopBudget {
  const startedMs = now();
  const withheld = new Map<PostLoopPhase, number>();
  let writes = 0;
  return {
    allowanceMs: POST_LOOP_ALLOWANCE_MS,
    now,
    remainingAllowanceMs: () => Math.max(0, startedMs + POST_LOOP_ALLOWANCE_MS - now()),
    observeSliceCost: observePostLoopSliceCost,
    writesAffordableByAllowance,
    expired: () => now() >= startedMs + POST_LOOP_ALLOWANCE_MS,
    remainingWrites: () => Math.max(0, MAX_POST_LOOP_WRITES_PER_PASS - writes),
    spendWrites: (count: number) => {
      writes += Math.max(0, count);
    },
    withhold: (phase, count) => {
      if (count > 0) withheld.set(phase, (withheld.get(phase) ?? 0) + count);
    },
    withheldByPhase: () => Object.fromEntries(
      /*
      Every declared phase is keyed, zero included. This repo's own counting rule (RUFU-372) is that an
      ABSENT count means "nothing was asked", never "an empty pool"; emitting only the nonzero phases
      would make a reader answer "which phases ran out?" from a missing key. The map is present only when
      the pass withheld something at all (decided at the row's call site), so the row keeps its sparse
      shape while a present map is always total.
      */
      POST_LOOP_PHASES.map((phase) => [phase, withheld.get(phase) ?? 0]),
    ),
    withheldCount: () => [...withheld.values()].reduce((sum, count) => sum + count, 0),
    writeCount: () => writes,
  };
}
/*
FNXC:HoldReleasePostLoopBound 2026-11-30-15:56 (RUFU-1207 Step 3, AC2):
How many items a phase hands to its writer before re-reading the allowance. Four of the five post-loop
phases issue their writes INSIDE a module-owned helper (`recordHoldReleaseStarvation`, the badge clear, the
two announce helpers), so a per-item allowance check is not available to them and a check taken only BEFORE
the call bounds nothing: measured with every write charged 300 ms, the naming phase spent 6 000 ms — three
Times the allowance — on one pre-check that said "not expired yet", and the publish phase then got nothing
and reported `post-loop-skipped=20`. Slicing is what makes the allowance observable between writes for a
phase the sweep cannot see inside, at the cost of overshooting by at most one slice of the slowest write.
The remaining hard bound for a store that answers slowly but never crosses the slice boundary is the
pass-wide awaited-write ceiling, which the loop also consults.
*/
/** Exported because the post-loop bound is only expressible as `allowance + one slice of the slowest write`. */
export const POST_LOOP_WRITE_CHUNK = 4;

/**
 * Drive one post-loop phase's writes in slices, stopping at the first slice the allowance or the write
 * ceiling will not pay for. Returns how many items ran and how many the bound refused to START — the
 * number the phase must add to its withheld report, because a phase that silently stopped is the same lie
 * as a phase that never ran.
 */
export async function runPostLoopSlices<T>(
  items: T[],
  postLoop: PostLoopBudget,
  run: (slice: T[]) => Promise<void>,
): Promise<{ ran: number; withheld: number }> {
  let index = 0;
  while (index < items.length) {
    if (postLoop.expired() || postLoop.remainingWrites() <= 0) break;
    /*
    FNXC:HoldReleasePostLoopFirstSliceBound 2026-12-04-12:55 (RUFU-1311 item 1b):
    The slice is sized by what the remaining allowance can pay for under the carried per-write estimate,
    so the bound is applied BEFORE the work instead of after it. Cheaper is not the only direction: a
    pass with evidence that writes are cheap still takes its full `POST_LOOP_WRITE_CHUNK`, so this never
    lowers a phase's documented throughput on healthy stores. When no evidence exists the size stays the
    chunk, which is the first pass's honest blind spot and is visible in the phase's own cost.
    */
    const affordable = postLoop.writesAffordableByAllowance(postLoop.remainingAllowanceMs());
    const size = Math.max(0, Math.min(POST_LOOP_WRITE_CHUNK, affordable));
    if (size === 0) break;
    const slice = items.slice(index, index + size);
    const startedMs = postLoop.now();
    await run(slice);
    postLoop.observeSliceCost(postLoop.now() - startedMs, slice.length);
    index += slice.length;
  }
  return { ran: index, withheld: Math.max(0, items.length - index) };
}
/*
FNXC:HoldReleasePostLoopBound 2026-11-30-13:41 (RUFU-1207 Step 3):
Ceiling on the post-loop window's TOTAL time, asserted rather than hoped: the five phases plus the
summary must land inside `POST_LOOP_ALLOWANCE_MS`, so a pass's charged wall time is bounded by
`PREFETCH_ALLOWANCE_MS + budgetMs + POST_LOOP_ALLOWANCE_MS`. This is the number the bound test reads, and it is deliberately
the sum of the parts a truncated pass can still spend after its release budget died (RUFU-1406 widened the
first term: the reading phase runs under its own named allowance, so the pass's charged wall is bounded by
the sum of all three).
*/
/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
The non-armed deferred state moved out of this file. `deferredTailsByProject` was a
`Map<string, string[]>` replaced whole by `tail.slice(0, MAX_ROTATED_DEFERRED_IDS)` on every truncated
pass, and that replacement is the starvation RUFU-1064 was filed for (see the block above). It is now
`releaseQueueFor(projectKey)`: a FIFO whose members leave when the pass evaluates them, whose deferrals
append to the TAIL without re-stamping a member, and whose overflow is counted instead of sliced away.
The ARMED partition keeps its own window below, untouched — RUFU-807 authored it and RUFU-1167 pinned
its deficit ordering by test, so this card moves only the non-armed population.
*/

/*
FNXC:HoldReleaseArmedPriority 2026-11-22-22:25 (RUFU-1167):
The ARMED partition's internal order becomes starvation-deficit-first whenever any armed card carries a
persisted deficit, and stays plain queue order when none does.

Why this is the whole fix and not a partition of its own: `recordHoldReleaseStarvation` names ONLY armed
cards (a card with no live continuation waits on an ordinary queue, which RUFU-698's rotation answers), so
the starved population is a SUBSET of the armed partition. A separate partition behind the armed one would
sit behind every card it exists to promote and reorder nothing.

Why it is not a priority level (FN-509 deleted those, leaving Boost as the only forward lever):
`stallCount` is not a claim about a card's importance, it is the queue's own measured deficit on that card,
authored by this same sweep. It carries no verdict about what the card is FOR.

Why it cannot lock the front: `clearHoldReleaseStarvationBadges` clears the episode off EVERY card the pass
evaluated, using `evaluatedTaskIds` as the sole authority, whatever the release outcome. Evaluation
falsifies "the sweep never got to this card", so the card leaves the deficit ordering on the next pass and
the next-most-starved card takes its turn. The partition drains itself with no new state and no new clear
path, which is also why it needs no rotation window of its own.

Why it is what the operator asked for: the queue is arrival-ordered, so the newest cards - which are the
fix cards authored from a blocked board - are always the truncated tail, and the tail is exactly where
`stallCount` accumulates. Deficit order reaches the repair half of the lane within a bounded number of
passes instead of one round trip per lane length (measured on RunFusion 2026-11-22: 402 of 448 todo cards
starved, 305 of them 100+ passes, max 128; RUFU-1064 deferred 114 times in 35 h).
*/

/** A card's starvation deficit as the pass sees it: `stallCount`, or absent when it has no valid episode. */
function starvationDeficitOf(task: Task): number | undefined {
  // The one strict reader, reused rather than re-derived: it rejects a JSON `null`, an array, an unknown
  // code, and a non-finite count, so malformed legacy data degrades to "no deficit" and never to a zero.
  const episode = readHoldReleaseStarvationEpisode(task.sourceMetadata);
  if (!episode) return undefined;
  return episode.stallCount > 0 ? episode.stallCount : undefined;
}

/**
 * Collect the deficit of every card this pass could order. Reads the `sourceMetadata` already on the
 * candidate rows, so ordering by deficit adds ZERO database reads to the sweep.
 */
function collectStarvationDeficits(tasks: readonly Task[]): Map<string, number> {
  const deficits = new Map<string, number>();
  for (const task of tasks) {
    const deficit = starvationDeficitOf(task);
    if (deficit !== undefined) deficits.set(task.id, deficit);
  }
  return deficits;
}
/** RUFU-807: the armed partition's own previous-pass tail, kept separate from the non-armed one. */
const armedDeferredTailsByProject = new Map<string, string[]>();
/*
FNXC:HoldReleaseFairShare 2026-11-29-22:30 (release-sweep fairness):
Which of the two deferred streams leads the NEXT pass's order, flipped once per pass that builds an order.
The weave alone is not enough: with the armed stream always first, a pass whose reach is ONE candidate
(RUFU-1207 measured `heldCandidates=3` in a 211 s pass, and seconds-cost `slot` legs make 1 reachable)
spends that single slot on an armed card on every pass and the fairness queue still advances by nothing.
Alternating the lead is the per-pass cursor `docs/architecture.md` § The advancing-window invariant asks
for: each pass starts one stream earlier, so no subset of the deferred population can be pinned at any
budget, and the armed stream still leads half the passes and never loses more than one position per pass.
*/
const armedLeadsNextPassByProject = new Map<string, boolean>();

/** Read this project's next-pass leader and flip it. Call exactly once per pass that builds an order. */
function takeDeferredLead(projectKey: string): boolean {
  const armedLeads = armedLeadsNextPassByProject.get(projectKey) !== false;
  armedLeadsNextPassByProject.set(projectKey, !armedLeads);
  return armedLeads;
}
const syntheticSweepProjects = new WeakMap<object, string>();
let syntheticSweepProjectCounter = 0;

/*
FNXC:WorkflowScheduling 2026-08-09-06:07:
Issue #3364 requires one in-flight sweep per project, not per TaskStore: central deployments can have separate store objects for the same project rows. Concurrent callers are skipped rather than joined because their reservation, clock, cache, and budget closures are not interchangeable.
*/
function sweepProjectKey(store: TaskStore): string {
  try {
    const projectId = store.getWorkflowSettingsProjectId?.();
    // FNXC:WorkflowScheduling 2026-08-09-10:35: A present but blank project id
    // is the same legacy-unscoped partition used by selection reads, not an
    // identity-less mock. Guard those stores together so they cannot contend.
    if (typeof projectId === "string") return projectId.trim() || "__legacy_unscoped__";
  } catch {
    // Compatibility stores below degrade to a unique instance key.
  }
  const object = store as object;
  let key = syntheticSweepProjects.get(object);
  if (!key) {
    key = `sweep-store:${++syntheticSweepProjectCounter}`;
    syntheticSweepProjects.set(object, key);
  }
  return key;
}

/*
FNXC:HoldReleaseFairnessOrder 2026-11-30-19:05 (RUFU-1207 AC3):
The front run keeps the ORDER the deferred ids arrived in, not the order the board sort puts them in.

`deferredIds` is `ReleaseQueue.window()`, and that array IS the fairness memory: the queue is a Map whose
`enqueue` appends to the TAIL and never re-appends an existing member, so an id that has been waiting since
pass 1 stays ahead of an id that entered at pass 7. The module's own contract says the served card "cannot
re-enter ahead of an id that never was - which is precisely the displacement that livelocked a naive queue
at the capacity ceiling". Iterating `ordered` and testing membership rebuilt exactly that displacement:
the pass's own truncated tail is everything BEHIND ITS BREAK POINT, and cards the previous passes already
served sit ahead of the break in board order, so they rejoined the front AHEAD of the deepest waiters.

Measured here on a 20-card, 4-evaluations-per-pass board with an empty armed set: passes alternated
`C-000..C-003` and `C-004..C-007` forever, `fairnessQueueCount` stayed 16, `fairnessAdvancedCount` printed
4 every pass, and `C-008..C-019` were never examined by any pass — eight passes, then nine passes, while
each of them carried its own `Release sweep has not examined this card for 3 consecutive passes` History
line that nothing ever retracted. The aggregate counters said the queue was advancing; the card rows said
thirteen cards had been waiting the whole time. AC3 exists because those two sources disagreed, and this
function is where they were made to disagree.

Ordering by the arrival sequence costs nothing the board sort was doing: candidates that left the board
still never appear (the lookup just misses them), and `rest` keeps the board's queue order unchanged.
*/
/** Split a queue-ordered list into (previously-deferred, the rest), keeping the queue's order in the front. */
function takeDeferredFront(
  ordered: readonly Task[],
  deferredIds: readonly string[] | undefined,
): { front: Task[]; rest: Task[] } {
  if (!deferredIds || deferredIds.length === 0) return { front: [], rest: [...ordered] };
  const byId = new Map(ordered.map((task) => [task.id, task]));
  const front: Task[] = [];
  for (const id of deferredIds) {
    // Ids that left the board simply never appear, so a stale tail cannot shift any other card.
    const task = byId.get(id);
    if (task) front.push(task);
  }
  const inFront = new Set(front.map((task) => task.id));
  const rest = ordered.filter((task) => !inFront.has(task.id));
  return { front, rest };
}

/** Put the previously-deferred cards first, keeping queue order WITHIN each partition. */
function rotateDeferredToFront(
  ordered: Task[],
  deferredIds: readonly string[] | undefined,
): { tasks: Task[]; rotatedCount: number } {
  const { front, rest } = takeDeferredFront(ordered, deferredIds);
  if (front.length === 0) return { tasks: ordered, rotatedCount: 0 };
  return { tasks: [...front, ...rest], rotatedCount: front.length };
}

/*
FNXC:HoldReleaseFairShare 2026-11-29-22:30 (release-sweep fairness):
The two deferred front streams SHARE each pass's reach instead of one sitting strictly ahead of the other.

Requirement: every card a pass defers must be reached by a later pass at the SAME budget. Docs
`Architecture → The advancing-window invariant` states the rule this enforces: a pending set that is only
re-derived from a static order "is exactly as fair as the comparator", and the fairness queue must ADVANCE
on every truncated pass.

Measured defect (RunFusion proj_9326d74a133b421a, one day): `task:hold-release-starved` fired 4 970 times
with `unevaluatedCount` pinned at 1 025 → 1 028 and `oldestDeferredAgeMs` 12 079 190 876 (~140 days), while
the board reported `moves/30m=0`, `live_exec=0` and cards sitting in a hold lane with a scheduled
`retry_after` (RUFU-1067: stallCount 1 → 2 between 16:56Z and 18:00Z, unevaluatedCount 1 025 → 1 028).

The mechanism was the partition PRECEDENCE, not the budget. `[...armedFront, ...nonArmed.front, ...rest]`
put up to `MAX_ARMED_PRIORITY_IDS` armed cards ahead of the fairness queue's head window, and one pass
reaches only a handful of candidates (`slot` legs cost seconds; RUFU-1207 measured `heldCandidates=3` in a
211 s pass). So while any armed population was larger than one pass's reach:
- the pass evaluated nothing from the queue, `queue.consume(evaluatedTaskIds)` drained zero, and the queue's
  head window was re-derived IDENTICAL every pass — the deep entries never rose into it, so the same cards
  were deferred on every pass forever. `docs/architecture.md` already named this shape and shipped it as a
  REPORTED condition (`fairness-advanced=0` prints "under an armed front that eats the whole budget");
  reporting a permanent standstill is not fairness, and `moves/30m=0` is what the standstill costs.
- the armed cards that WERE reached kept the head only while their deficit stood, so an armed card ranked
  behind ~1 000 equally-starved cards waited a full drain cycle (hours) for one evaluation.

Weaving one position from each stream in turn, with the leading stream alternating pass to pass, fixes it
without touching the bound: a truncated pass now consumes at least one queued card whenever the queue is
non-empty, so the window advances every pass or two and no subset of the deferred population can be pinned
— at any reach, including the one-candidate pass. The guarantees that stay are the documented ones: an
armed card never waits behind more than ONE merely-waiting card (RUFU-807's bounded version of "never behind
an unbounded tail"), the armed stream still draws a guaranteed share of every pass it leads, and armed
cards keep their deficit-first internal order. Nothing here enlarges `SWEEP_BUDGET_MS`, adds a poll, or
moves a card: the hold/release sweep remains the sole `hold → wip` mover (KTD-2) and this function changes
ORDER only.
*/
/** Alternate the two deferred front streams, keeping each stream's internal order and its surplus tail. */
function weaveDeferredFronts(
  armedStream: readonly Task[],
  nonArmedStream: readonly Task[],
  armedLeads: boolean,
): Task[] {
  if (nonArmedStream.length === 0) return [...armedStream];
  if (armedStream.length === 0) return [...nonArmedStream];
  const merged: Task[] = [];
  let armedIndex = 0;
  let nonArmedIndex = 0;
  let takeArmed = armedLeads;
  /*
  FNXC:HoldReleaseFairnessCoverage 2026-12-07-11:20 (RUFU-1296 Step 2):
  The turn passes AFTER EVERY TAKE, not only when the stream whose turn it was ran out. The flip used to sit
  in the exhausted-stream branch alone, so a successful take left `takeArmed` where it was and the leading
  partition was drained whole: this function concatenated the two streams in leader-first order rather than
  sharing the reach, and `takeDeferredLead`'s per-pass alternation only chose WHICH partition got the whole
  pass. Field consequence on proj_9326d74a133b421a (1162 cards, `armed-first=34`, reach 3-12): every
  armed-led pass examined zero queued cards — `fairness-advanced=0` on 16 of 39 loop-truncated lines, with
  three consecutive RunFusion lines reading `=0 / =3 / =0` beside `starved-armed=22 / 34 / 27` — while every
  queue-led pass left ALL 34 armed cards behind the break, breaking RUFU-807's bound in the direction
  RUFU-1064's fix never touched. Taking one card and then always flipping restores both documented
  guarantees: at any reach >= 2 each partition is reached on EVERY truncated pass, and at reach 1 the
  per-pass leader alternation bounds a queued card's wait to one pass. Order within each stream is
  unchanged and both surplus tails are still carried whole.
  */
  while (armedIndex < armedStream.length || nonArmedIndex < nonArmedStream.length) {
    // Alternate, starting with this pass's leader, so neither stream can sit behind more than ONE card of the other.
    if (takeArmed) {
      // Whosever turn it is, the pass is never asked to take from an empty stream.
      merged.push(armedIndex < armedStream.length ? armedStream[armedIndex++]! : nonArmedStream[nonArmedIndex++]!);
    } else {
      merged.push(nonArmedIndex < nonArmedStream.length ? nonArmedStream[nonArmedIndex++]! : armedStream[armedIndex++]!);
    }
    takeArmed = !takeArmed;
  }
  return merged;
}

/** What the sweep needs out of the ordering: the order itself plus the two counts it prints. */
interface HoldReleaseEvaluationOrder {
  readonly tasks: Task[];
  /** Armed cards placed in the always-in-budget front partition (0 whenever the armed read was skipped). */
  readonly armedCount: number;
  /** Non-armed cards pulled forward from the fairness queue's head window (RUFU-698's field, RUFU-1064's queue). */
  readonly rotatedDeferredCount: number;
}

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-04:05 (RUFU-807 Step 2):
The evaluation order is THREE queue-ordered partitions, built so a card whose release is already armed by
a Plan Review approval can never sit behind an unbounded tail of cards that merely wait for a slot. Field
evidence (RUFU-807): `budget-truncated unevaluated=700, scanned=873` on a project whose WIP slots were
mostly FREE — the sweep was the gate, and the armed card was always in the truncated tail.

  1. armed cards, previous armed-deferred tail first, capped at MAX_ARMED_PRIORITY_IDS;
  2. the non-armed rotated-deferred tail (RUFU-698's window, its semantics unchanged);
  3. every remaining card in plain queue order — where armed cards past the cap land, so the cap bounds
     the guaranteed-in-budget front and never drops a card.

  Partitions 1 and 2 are WEAVED one slot apiece rather than concatenated, starting with `armedLeads`; see
  `weaveDeferredFronts` for the measured starvation the strict armed-first precedence produced. RUFU-807's
  guarantee survives as a bound rather than a position: an armed card is never behind more than one
  merely-waiting card.

Disjointness is structural: partition 3 is `queueOrdered` minus the ids placed in 1 and 2, so no card can
appear twice however the two deferred tails overlap. RUFU-698's ONE-PASS-BOUNDED rule still holds — the
tail maps always hold the PREVIOUS pass's tail, never this pass's own, and the armed partition rotates
only over the armed map. With an empty armed set this returns the exact RUFU-698 order, which is the
shape every pre-RUFU-807 fixture takes (no armed read available, or a board with no armed card).
*/
function orderTasksForReleaseEvaluation(
  queueOrdered: readonly Task[],
  armedIds: ReadonlySet<string>,
  armedDeferredIds: readonly string[] | undefined,
  nonArmedDeferredIds: readonly string[] | undefined,
  starvationDeficits: ReadonlyMap<string, number> = new Map(),
  armedLeads = true,
): HoldReleaseEvaluationOrder {
  if (armedIds.size === 0) {
    const rotation = rotateDeferredToFront(queueOrdered as Task[], nonArmedDeferredIds);
    return { tasks: rotation.tasks, armedCount: 0, rotatedDeferredCount: rotation.rotatedCount };
  }

  const armedQueueOrdered: Task[] = [];
  const nonArmedQueueOrdered: Task[] = [];
  for (const task of queueOrdered) (armedIds.has(task.id) ? armedQueueOrdered : nonArmedQueueOrdered).push(task);

  /*
   * Rotation here reorders WITHIN the armed partition; it does not define it. Every armed card is in the
   * partition (up to the cap), previously-deferred ones first — selecting only the deferred front would
   * empty the partition on the pass that matters most, the FIRST pass after a Plan Review approval, since
   * a freshly-armed card has no history in the armed tail map. That silent emptiness is what would make
   * this whole fix depend on a card having already starved once.
   */
  const armedDeferred = takeDeferredFront(armedQueueOrdered, armedDeferredIds);
  const armedRotationOrder = [...armedDeferred.front, ...armedDeferred.rest];
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-22-22:25 (RUFU-1167):
  Deficit order SUPERSEDES the in-partition rotation rather than competing with it: a previously-deferred
  armed card has a higher `stallCount` by construction, so ordering by deficit already promotes everything
  the rotation window would, and keeps promoting it while the starvation persists. A stable sort keeps
  queue order as the tie-break, so equal exposure stays equal order - cards admitted in the same pass have
  equal deficits and MUST keep arriving oldest-first among themselves.

  When no armed card carries a deficit this returns `armedRotationOrder` untouched, which is the exact
  pre-change order every pre-RUFU-1167 fixture takes.
  */
  const anyArmedDeficit = armedRotationOrder.some((task) => starvationDeficits.has(task.id));
  const armedEvaluationOrder = anyArmedDeficit
    ? [...armedRotationOrder].sort((left, right) => {
        const leftDeficit = starvationDeficits.get(left.id) ?? 0;
        const rightDeficit = starvationDeficits.get(right.id) ?? 0;
        return rightDeficit - leftDeficit;
      })
    : armedRotationOrder;
  const armedFront = armedEvaluationOrder.slice(0, MAX_ARMED_PRIORITY_IDS);
  const nonArmed = takeDeferredFront(nonArmedQueueOrdered, nonArmedDeferredIds);
  const placed = new Set<string>([
    ...armedFront.map((task) => task.id),
    ...nonArmed.front.map((task) => task.id),
  ]);
  return {
    /*
    FNXC:HoldReleaseFairShare 2026-11-29-22:30 (release-sweep fairness):
    The two front streams are WEAVED, not concatenated — see `weaveDeferredFronts` for the measured 4 970-row
    starvation the strict precedence produced. `armedCount` and `rotatedDeferredCount` keep their meanings
    (the size of each stream placed at the front), only their positions interleave.
    */
    tasks: [...weaveDeferredFronts(armedFront, nonArmed.front, armedLeads), ...queueOrdered.filter((task) => !placed.has(task.id))],
    armedCount: armedFront.length,
    rotatedDeferredCount: nonArmed.front.length,
  };
}

/*
FNXC:HoldReleaseArmedPriority 2026-11-21-04:05 (RUFU-807 Step 2):
One batched membership read per non-empty project pass answers "which of the cards I am about to order
owns live continuation work", so those cards can be evaluated inside the next pass's budget instead of
always landing in its truncated tail. Four guards, all of which degrade to today's ordering rather than
failing the sweep, because this read can only ever influence ORDER:

  - an empty candidate list issues NO query (an empty board must not grow a new read);
  - a spent deadline skips it (the pass is already truncating; spending the budget on a read that orders
    nothing would be the RUFU-871 shape again);
  - a store without the seam (duck-typed, as RUFU-314's `logEntryOnce` fallback does it) is left alone;
  - a read that throws returns an empty set and warns, because a starvation fix must never become a new
    way to fail a release.
*/
async function readArmedContinuationTaskIds(
  store: TaskStore,
  candidateIds: readonly string[],
  skip: boolean,
): Promise<Set<string>> {
  if (skip || candidateIds.length === 0) return new Set();
  const read = (store as Partial<TaskStore>).listActiveTaskContinuationTaskIds;
  if (typeof read !== "function") return new Set();
  try {
    /*
    FNXC:WorkItemClaimReadLiveness 2026-11-28-07:23 (RUFU-1222 clause 6):
    The armed partition is evaluated under `MAX_ARMED_PRIORITY_IDS = 200`, so an over-inclusive answer *is*
    the mechanism that starves the pass: measured 2026-11-28T07:23Z, 135 lapsed-lease plus 28 unattributed
    `running` rows held seats in that partition against 2 live claims, `task:hold-release-starved` reported
    `unevaluatedCount` 372 today and 999 on 2026-11-27, and `scheduler:pass-stalled` reported `inFlightMs`
    606000 against its 600000 guard. The lease is resolved at this read instead of waiting for a sweep that
    cannot reach the card. `claimLiveness` is opt-in and additive: a live lease still arms, a proven-dead
    one does not, and a store whose read predates the option is called with the same single argument as
    before, which is the fail-open path this function already has for a missing reader.

    The relief this buys is ordering and occupancy, NOT dispatch throughput: today's
    `task:planning-window-outcome` rows are `pausedSkipCount`-dominant (89 of 90 passes) with
    `claimRefusedCount` = 0, so nothing here may be quoted as the reason a board dispatched nothing. See
    `docs/run-audit.md` -> The same row, read at the other moment.
    */
    return await read.call(store, candidateIds, { claimLiveness: workItemClaimOccupancyWindows() });
  } catch {
    schedulerLog.warn("Hold-release armed read failed; falling back to plain queue order (RUFU-807)");
    return new Set();
  }
}

/** Record/refresh the held-since clock for a task and return how long it has been held. */
function trackHeld(taskId: string, reason: string, nowMs: number): number {
  const existing = heldSince.get(taskId);
  if (!existing || existing.reason !== reason) {
    heldSince.set(taskId, { reason, sinceMs: nowMs });
    return 0;
  }
  return nowMs - existing.sinceMs;
}

/*
FNXC:WorkflowIrHoist 2026-11-08-06:00 (RUFU-871):
The gates that reject a card BEFORE its workflow IR is resolved, in ONE predicate, because the sweep now
has two consumers of the answer: the candidate loop (which skipped these cards already) and the hoisted
`prefetchWorkflowIrs` above it (which must not resolve a workflow the loop was never going to read).

Keeping this as one function rather than two copies is what preserves RUFU-246's Step-4 guarantee — a
terminally parked premise card draws NO IR read at all — after a change whose whole shape is "resolve
the board's workflows up front". A drifted copy would quietly re-admit the parked card's workflow
(`hold-release-premise-park-sweep.test.ts` is the red check) or quietly resolve a workflow the loop then
skips, which is the cost this hoist exists to remove.

Order is load-bearing: `nextRecoveryAt` is compared against the caller's clock, so a backoff card is
skipped here and re-admitted by the next pass once its deadline passes.
*/
function sweepSkipsCardBeforeIrResolution(task: Task, nowMs: number): boolean {
  if (task.paused || task.userPaused) return true;
  if (task.nextRecoveryAt && Date.parse(task.nextRecoveryAt) > nowMs) return true;
  return isPlanPremiseParkTerminal(task);
}

/** Exposed for tests: forget all held-since bookkeeping. */
export function resetHoldReleaseInstrumentation(): void {
  heldSince.clear();
  inFlightSweepProjects.clear();
  lastBoardScanByProject.clear();
  resetPostLoopWriteCost();
  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
  Both deferred states are per-process test-isolated state and both are forgotten here. RUFU-698's armed
  window because 11 suites call this between files; the fairness queue for the same reason plus a sharper
  one - a queue that outlived the reset would hand one suite's deferred ids to another suite's board and
  make a rotation assertion true for a card that pass never looked at. Process-local by design: nothing
  here survives a restart, and no History line this queue feeds may claim a wait the process observed.
  */
  armedDeferredTailsByProject.clear();
  armedLeadsNextPassByProject.clear();
  resetReleaseQueues();
  /*
  FNXC:HoldReleasePassAudit 2026-11-30-13:41 (RUFU-1207 Step 2): the per-pass audit notice dedupe is
  process-local in the same shape as the two tail maps above, so a test harness that reseeds the pass
  state must reseed it too, or the second pass in a test would be silenced by the first's window.
  */
  holdReleasePassAuditBuckets.clear();
}

export async function runHoldReleaseSweep(
  store: TaskStore,
  deps: HoldReleaseDeps,
): Promise<HoldReleaseResult> {
  const projectKey = sweepProjectKey(store);
  if (inFlightSweepProjects.has(projectKey)) {
    schedulerLog.debug(`Hold-release sweep skipped: another sweep is active for ${projectKey}`);
    return { released: [], held: [], skippedConcurrent: true };
  }
  inFlightSweepProjects.add(projectKey);
  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
  Declared OUTSIDE the pass `try` because both drop arms write them and the outer catch reads them after the
  `try` body is gone: `storeDegradedCount` is how many candidates this pass refused to guess about,
  `firstDropToken` is what the first drop actually said, and `passResult` ALIASES the live result object so a
  pass aborted mid-flight still reports the releases it had already committed. Without that alias the partial
  return could only claim zero releases while the board had already moved cards — the count an operator needs
  to know whether this pass did anything at all.
  */
  let storeDegradedCount = 0;
  let firstDropToken: string | null = null;
  let passResult: HoldReleaseResult | null = null;
  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
  `sweepStartedMs` moved above the pass `try` so the outer drop arm can state how far into the pass the drop
  landed. Same value, one read of the clock — only its scope grew.
  */
  const sweepStartedMs = deps.now();
  try {
    const result: HoldReleaseResult = { released: [], held: [] };
    passResult = result;
    const budgetMs = deps.budgetMs ?? SWEEP_BUDGET_MS;
    const prefetchAllowanceMs = deps.prefetchAllowanceMs ?? PREFETCH_ALLOWANCE_MS;
    /*
    FNXC:HoldReleasePrefetchAllowance 2026-12-08-13:24 (RUFU-1406 Step 2):
    The declared total window of one pass, and the two deadlines that partition it. `preambleExpired`
    bounds the reading phase alone; `expired` bounds the examine phase and reads `examineDeadlineMs`,
    which the sweep re-pins to `now + budgetMs` the moment the reading phase ends - so the release
    budget is a fresh 10 s for the loop no matter how long the read took, and `budgetOverrunMs` is
    measured against `totalWindowMs` (one stated meaning; see the constant's comment and
    docs/diagnostics.md). Until the re-pin, `expired` equals the old single-deadline shape, which is
    what every pre-preamble guard used to read.
    */
    const totalWindowMs = prefetchAllowanceMs + budgetMs + POST_LOOP_ALLOWANCE_MS;
    let examineDeadlineMs = sweepStartedMs + budgetMs;
    const expired = () => deps.now() >= examineDeadlineMs;
    const preambleExpired = () => deps.now() >= sweepStartedMs + prefetchAllowanceMs;
    const evaluatedTaskIds = new Set<string>();
    /*
    FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
    The capacity arm's sample and the resolved release target, kept per candidate so the post-loop publish
    can report WHICH pool refused. They live outside the closure because the publish deliberately runs
    once, after the loop: awaiting a marker write inside the measured `release-config` phase would charge
    the durable write to the phase the RUFU-209 attribution exists to keep honest, and a card refused by
    several arms in one pass should record one observation, not several.
    */
    /*
    FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
    The capacity facts RUFU-372 put on the audit row are exactly what the durable marker needs, and they are
    measured here rather than re-derived at publication so the two surfaces can never disagree about how
    full the pool was.
    */
    const capacityFactsByTaskId = new Map<string, { poolId: string; occupants: number; limit: number }>();
    /*
    FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
    Which gate refused, kept per candidate beside the capacity facts so the post-loop publish can decide what
    each refusal is allowed to carry. Filled at the same site that turns a verdict into a held reason, so the
    reason and the verdict the publish loop reads cannot have come from different observations — and kept out
    of the pass map on purpose: the pass map is what the scheduler writes, this is what THIS sweep saw.
    */
    const refusalVerdictsByTaskId = new Map<string, WipReservationRefusal>();
    const targetByTaskId = new Map<string, string>();
    const irCache = deps.irCache ?? new Map<string, WorkflowIr>();
    const selectionCache = deps.selectionCache ?? new Map<string, { workflowId: string; stepIds: string[] } | undefined>();
    const counters: SweepCounters = { settings: 0, tasks: 0, batchSelections: 0, selections: 0, definitions: 0, handoffMarkers: 0, prompts: 0, workItems: 0, evalSettings: 0, heldCandidates: 0 };
    const resolverStore = createCountingResolverStore(store, counters);
    // RUFU-209: one observation record per scheduler pass — phase timings + per-pass fact memos.
    // Never module-scoped: a cross-pass cache would serve stale prompt/settings reads.
    const pass = createHoldReleasePass(deps.now, counters);
    /*
    FNXC:HoldReleaseAttribution 2026-09-09-23:25 (RUFU-209):
    The phase buckets in the sweep summary, in one shared definition so BOTH summary sites
    (preamble budget-truncation and the full line) print the same field set. The buckets are
    disjoint by construction: every wrapper is recorded with `net`, which subtracts the time its
    nested buckets already claimed, so the listed values plus `unattributed` reconcile to
    `evaluate` — `unattributed` is the honest residual, never a hidden slice.
    */
    /*
    FNXC:HoldReleasePreambleAttribution 2026-11-26-19:19 (RUFU-1207):
    The three preamble legs are now named because the residual became the whole story. Measured on
    proj_9326d74a133b421a after the read-set fix landed and the pass started scanning for real:

        evaluate 211434ms over 1012 tasks (release-config=6ms, … slot=4918ms), unattributed=198473ms

    198 s of a 211 s pass had no name, and the named buckets say why: `heldCandidates=3` means only three
    cards ever reached `release-config`, so the pass was NOT spending its time on release decisions at all -
    it was spending it on the per-pass preparation that runs once over the whole board before the candidate
    loop: building the candidate id list, reading armed continuations for ~1 000 ids, collecting starvation
    deficits, pruning/windowing the fairness queue and sorting the order. `unattributed` stays the honest
    residual; these three names exist so the next cut is decidable from one log line instead of from a guess.
    */
    /*
    FNXC:HoldReleaseAnnounceAttribution 2026-12-01-10:53 (RUFU-1296):
    The never-evaluated announcement legs sat OUTSIDE every bucket while being the only awaits left in the
    residual. Measured on proj_9326d74a133b421a (RunFusion), one pass:
    `evaluate 1368629ms over 1063 tasks (candidate-filter=5ms, armed-read=2078ms, order-build=9ms,
    release-config=6ms, prompt=1903ms, workitem=2814ms, slot=0ms), unattributed=1361814ms`, with
    `never-evaluated-announced=20` and `reads(settings=1, tasks=1, workItems=1, prompts=1)`. Five
    hypotheses were eliminated by measurement before this one was named: pass DB I/O (four counted reads in
    23 minutes), the slot/symbol-lock leg (`slot=0ms`, `slot-calls=0`), task-row materialisation (every
    project's rows are 103-142 KB and saneca's are FATTER while paying 10x less per scanned card), the
    RUFU-1207 per-pass preparation (all three of its buckets are milliseconds), and a peer lane saturating
    the loop (82 other-project sweeps finished in 2-19 s inside the same window). What remained were the two
    `await`s in the starvation path that no bucket named and the counting store did not observe —
    `announceNeverEvaluatedResolved` and `announceNeverEvaluatedCards`, 20 accepted writes per pass, 1 361 814ms
    of residual. FNXC:HoldReleasePreambleAttribution (RUFU-1207) predicted exactly this debt: named buckets
    exist "so the next cut is decidable from one log line instead of from a guess"; these two legs had no name.

    FNXC:HoldReleasePostLoopBound 2026-12-01-22:15 (RUFU-1207 Step 2/3, merged over RUFU-1296):
    RUFU-1207 gave those two legs their names — `announceNeverEvaluatedResolved` is `post-loop-resolved` and
    `announceNeverEvaluatedCards` is `post-loop-wait-lines`, each timed AND bounded by the post-loop allowance.
    RUFU-1296's separate `announce` bucket is therefore not declared: a bucket that is DECLARED but never
    recorded satisfies a field-list assertion while leaving the residual anonymous, which is the exact failure
    this ladder of names exists to prevent. The reconciliation contract holds unchanged —
    `sum(PHASE_ORDER buckets) + unattributed == evaluate`.
    */
    const PHASE_ORDER = ["candidate-filter", "armed-read", "order-build", "release-config", "dependency", "readiness", "issue-release", "prompt", "unplanned", "workitem", "handoff", "slot", "post-loop-starved", "post-loop-badges", "post-loop-resolved", "post-loop-wait-lines", "post-loop-publish"] as const;
    /*
    FNXC:HoldReleaseSlotAttribution 2026-10-16-17:19 (RUFU-698 Step 1):
    Printed as its OWN group after the reconciling parenthesis, never inside it: the existing
    `(release-config=…, slot=…, unattributed=…)` list is an operator contract (docs/diagnostics.md) and
    is asserted literally by hold-release-sweep-evaluate-attribution.test.ts. `slot-calls` is the field
    that replaces an inference with a measurement — before it, a `slot=12074ms` line with `released=0`
    and `held=5` only allowed a ~2s-per-call guess, because the handful of candidates that reached the
    reservation line was unknown.

    FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 2):
    The scheduler's `reserveSlot` closure now names every segment of the capacity-reservation leg, so this
    list carries all of them in reservation-execution order: the dispatch guard, the mission-blocked gate,
    the staleness check, the fresh row re-read, the assignee probe, the abandoned-lease recovery, the mid-
    pass pause re-read, node-routing, the mission symbol-admission decision, the overlap scope read, the
    admission drain, the nested claim snapshot it contains, the symbol-lock acquire, and the capacity
    refusal diagnostic. `slot:admission` precedes `slot:claim-snapshot` because the claim is timed INSIDE
    the admission window; `slot:residual` (appended by `slotFields`) catches any refusal write or future
    child nobody named. A child is only listed when the pass actually recorded it, and the `extra`
    catch-all below still prints any name missing here.
    */
    const SLOT_PHASE_ORDER = [
      "slot:dispatch-guard",
      "slot:mission-gate",
      "slot:staleness",
      "slot:fresh-read",
      "slot:assignee",
      "slot:lease-write",
      "slot:pause-check",
      "slot:node-routing",
      "slot:mission-admission",
      "slot:scope",
      "slot:admission",
      "slot:claim-snapshot",
      "slot:symbol-lock",
      "slot:refusal-diagnostic",
    ] as const;
    const slotFields = (): string => {
      const named = SLOT_PHASE_ORDER.filter((name) => pass.slotChildren.has(name));
      // An unlisted child is still printed (sorted) — an unexpected cost must not be silently dropped.
      const extra = [...pass.slotChildren.keys()].filter((name) => !(SLOT_PHASE_ORDER as readonly string[]).includes(name)).sort();
      const children = [...named, ...extra];
      if (children.length === 0) return `, slot-calls=${pass.slotCalls}`;
      /*
      FNXC:HoldReleaseSlotAttribution 2026-10-16-17:19 (RUFU-698 Step 1):
      `slot:residual` is the slot WINDOW minus every named child, so the detail group reconciles with
      the reservation leg the same way `unattributed` reconciles the phase list. A cost nobody named is
      therefore visible as a number instead of disappearing, which is what makes the next step (cut the
      dominant child) decidable from one log line.

      FNXC:HoldReleaseSlotResidual 2026-11-17-23:44 (RUFU-719 Step 1):
      RUFU-698 computed this against `netWallMs("slot")` — the slot window's RAW wall — while the `slot`
      figure printed in the parenthesis is `phases.get("slot")` = that same window NET of the sweep
      buckets (`unplanned`, `prompt`, …) recorded inside it. Two spans, so the two numbers could never
      reconcile and any PROMPT.md read in the leg sat in the residual forever. Redefined against
      `phases.get("slot")`: the child group now partitions the number the operator actually reads, so
      `sum(slotChildren) + slot:residual === slot` holds exactly (clamped at 0 only because the print is
      defensive). `netWallMs` keeps its raw-bounding role and stays unprinted.
      */
      const residualMs = Math.max(0, (pass.phases.get("slot") ?? 0) - [...pass.slotChildren.values()].reduce((sum, ms) => sum + ms, 0));
      const parts = children.map((name) => `${name}=${Math.max(0, pass.slotChildren.get(name) ?? 0)}ms`);
      if (residualMs > 0) parts.push(`slot:residual=${residualMs}ms`);
      return `, slot-calls=${pass.slotCalls}, slot-detail=(${parts.join(", ")})`;
    };
    const phasesSummary = (evaluateMs: number): string => {
      const bucket = (name: string): number => Math.max(0, pass.phases.get(name) ?? 0);
      const attributedMs = PHASE_ORDER.reduce((sum, name) => sum + bucket(name), 0);
      return ` (${PHASE_ORDER.map((name) => `${name}=${bucket(name)}ms`).join(", ")}, unattributed=${Math.max(0, evaluateMs - attributedMs)}ms)`;
    };
    const prefetchStartedMs = sweepStartedMs;
    let prefetchMs = 0;
    let irResolveMs = 0;
    /*
    FNXC:HoldReleasePrefetchAttribution 2026-12-08-13:24 (RUFU-1406 Step 1):
    The `prefetch-detail` group, the reading phase's sibling of `slot-detail`: named legs in execution
    order, an `extra` catch-all for any name missing from the order (an unexpected cost must not be
    silently dropped), and `prefetch:residual` = the prefetch window minus every named child, so
    `sum(children) + prefetch:residual === prefetch` holds exactly (clamped at 0 only because the print
    is defensive - RUFU-719's reconciliation rule). Unlike `slot-calls` this group prints nothing when
    no child was recorded, which happens only on a pass that died before the settings read completed.
    */
    const PREFETCH_CHILD_ORDER = [
      "prefetch:settings",
      "prefetch:board-read",
      "prefetch:selection-batch",
      "prefetch:selection-fallback",
      "prefetch:pool-map",
    ] as const;
    const prefetchFields = (): string => {
      const named = PREFETCH_CHILD_ORDER.filter((name) => pass.prefetchChildren.has(name));
      const extra = [...pass.prefetchChildren.keys()].filter((name) => !(PREFETCH_CHILD_ORDER as readonly string[]).includes(name)).sort();
      const children = [...named, ...extra];
      if (children.length === 0) return "";
      const childSum = children.reduce((sum, name) => sum + (pass.prefetchChildren.get(name) ?? 0), 0);
      const residualMs = Math.max(0, prefetchMs - childSum);
      const parts = children.map((name) => `${name}=${Math.max(0, pass.prefetchChildren.get(name) ?? 0)}ms`);
      if (residualMs > 0) parts.push(`prefetch:residual=${residualMs}ms`);
      return `, prefetch-detail=(${parts.join(", ")})`;
    };
    const logPreambleTruncation = (unevaluatedCount: number | null): HoldReleaseResult => {
      prefetchMs = deps.now() - prefetchStartedMs;
      const sweepMs = deps.now() - sweepStartedMs;
      /*
      FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1/2, Hole B):
      A preamble-truncated pass never built an ordered list, so it rotates nothing and never claimed to -
      but until now it also said nothing about the cards it left standing in the queue, which is how a
      sweep that died in `listTasks` looked identical on the line to one that had no queue at all. The
      queue is NOT cleared here (this site returns before any ordering, so the pending window survives
      untouched by construction); what was missing was only the number, and `fairness-advanced=0` is
      printed with it because this pass examined nobody out of it. Zero is the news.
      */
      const queuedCount = releaseQueueFor(projectKey).size;
      if (queuedCount > 0) result.fairnessQueueCount = queuedCount;
      const fairnessFields = queuedCount > 0 ? `, fairness-queue=${queuedCount}, fairness-advanced=0` : "";
      // `null` means the pass died before it read the board, so the count was never measurable.
      const unevaluatedLabel = unevaluatedCount === null
        ? `unknown(lastScanned=${lastBoardScanByProject.get(projectKey) ?? "never"})`
        : String(unevaluatedCount);
      const summary = `Hold-release sweep: project=${projectKey}: ${sweepMs}ms (prefetch ${prefetchMs}ms, ir-resolve ${irResolveMs}ms, evaluate 0ms over ${unevaluatedLabel} tasks${phasesSummary(0)})${slotFields()}${prefetchFields()}${fairnessFields}, released=0, held=0`
        + `, budget-truncated unevaluated=${unevaluatedLabel}`
        + (unevaluatedCount === null ? ", preambleStage=before-board-read" : "")
        /*
        FNXC:HoldReleasePrefetchAllowance 2026-12-08-13:24 (RUFU-1406 Step 2):
        The reading-phase disclosure. This line is only reachable when the READING phase spent its
        allowance, so the flag is unconditional here - it exists so a completely slow store truncates
        loudly with a named cause instead of silently consuming the examine window the way the
        single-deadline shape did (`prefetch 7158-13827ms`, `examined=0`, RUFU-1406). `budgetOverrunMs`
        is measured against the TOTAL declared window, not the release budget: on a preamble-truncated
        pass the release budget was never charged, and quoting it as overrun would be a second lie on
        the same line.
        */
        + ", prefetch-truncated"
        + (sweepMs > totalWindowMs ? `, budgetOverrunMs=${sweepMs - totalWindowMs}` : "")
        + `, reads(settings=${counters.settings}, tasks=${counters.tasks}, batchSelections=${counters.batchSelections}, selections=${counters.selections}, definitions=${counters.definitions}, handoffMarkers=${counters.handoffMarkers}, prompts=${counters.prompts}, workItems=${counters.workItems}, evalSettings=${counters.evalSettings}), examined=0, scanned=0, heldCandidates=0`;
      schedulerLog.warn(summary);
      /*
      FNXC:HoldReleasePassAudit 2026-11-30-14:05 (RUFU-1207 Step 2): the preamble-truncated pass reports
      itself through the same row as a loop-truncated one, because the operator's question — "what did the
      sweep spend, and did it reach anybody?" — is the same question, and a pass that died in the PREAMBLE is
      exactly the pass whose bucket list is the only answer. `postLoopWriteCount` is absent here by design:
      this site returns before the post-loop budget exists, so the row states zero releases and zero
      post-loop writes rather than an invented allowance.
      */
      recordHoldReleasePassAudit(store, projectKey, deps.now(), {
        phaseMs: Object.fromEntries([...pass.phases].map(([name, ms]) => [name, Math.max(0, ms)])),
        prefetchMs,
        irResolveMs,
        evaluateMs: 0,
        unattributedMs: 0,
        sweepMs,
        budgetMs,
        budgetOverrunMs: Math.max(0, sweepMs - totalWindowMs),
        budgetTruncated: true,
        truncatedInPreamble: true,
        prefetchTruncated: true,
        prefetchChildrenMs: Object.fromEntries([...pass.prefetchChildren].map(([name, ms]) => [name, Math.max(0, ms)])),
        // null in the row means "not measurable", never a zero that an empty board also prints.
        unevaluatedCount: unevaluatedCount ?? null,
        scannedCount: 0,
        heldCandidateCount: 0,
        armedFirstCount: 0,
        rotatedDeferredCount: 0,
        fairnessQueueCount: queuedCount,
        fairnessAdvancedCount: 0,
        fairnessDroppedCount: 0,
        starvedArmedCount: 0,
        neverEvaluatedAnnouncedCount: 0,
        neverEvaluatedResolvedCount: 0,
        releasedCount: 0,
        heldCount: 0,
        boardReadCount: counters.tasks,
        postLoopWriteCount: 0,
        postLoopWithheldCount: 0,
      });
      if (unevaluatedCount === null) result.preambleBeforeBoardRead = true;
      return {
        ...result,
        budgetTruncated: true,
        ...(unevaluatedCount === null ? {} : { unevaluatedCount }),
        ...(queuedCount > 0 ? { fairnessAdvancedCount: 0 } : {}),
      };
    };

    counters.settings += 1;
    const settings = await pass.prefetchWall("prefetch:settings", () => store.getSettings());
    pass.settings = settings;
    /*
    FNXC:HoldReleaseSlotResidual 2026-11-18-00:26 (RUFU-719 Step 3):
    Stamp the freshness of the pass settings snapshot here, the single site that reads it, so the
    reservation leg's bounded-interval reuse (`settingsCheckedAtMs`) measures age from THIS read rather
    than from an unset epoch that would force a re-read on every first card.
    */
    pass.settingsCheckedAtMs = deps.now();
    /*
    FNXC:HoldReleasePreambleBlindness 2026-12-04-01:05 (RUFU-1311): this is the site that printed
    `unevaluated=0` while hundreds of eligible cards stood behind it: the board had not been read yet, so the
    only honest answer was "unknown, last measured N".
    */
    if (preambleExpired()) return logPreambleTruncation(null);
    /*
    FNXC:HoldReleaseSingleBoardRead 2026-11-30-16:35 (RUFU-1207 Step 4):
    `boardReadCount` counts board reads THIS pass PAID FOR, so the pre-charge sits with the read that
    actually happens: a pass handed its rows by the tick (`deps.tasks`) issued zero board reads and must
    report zero rather than borrowing the tick's. This is RUFU-372's honest-absence rule applied to a
    count: a 0 here means "nobody was asked", never "the board is empty", and `scanned=` is the number
    that answers how many rows the pass decided on.
    */
    if (!deps.tasks) counters.tasks += 1;
    /*
    FNXC:WorkflowScheduling 2026-09-05-23:12:
    listTasks used to hide N individual selection reads behind one list call, making this diagnostic
    claim selections=0. Its reported tally is folded in directly: cache-size growth is not evidence,
    because both a successful batch and degraded individual reads populate the same cache.
    */
    const selectionReadTally: WorkflowSelectionReadTally = { batched: 0, singles: 0 };
    const definitionReadTally: WorkflowDefinitionReadTally = { definitions: 0 };
    /*
    FNXC:WorkflowScheduling 2026-09-08-04:11:
    List hydration uses the raw store and its observed-read tally; evaluation uses the counting proxy.
    Each definition read uses exactly one accounting mechanism, since cache growth is not read evidence.
    */
    /*
    FNXC:ListTasksDeriveOptOut 2026-09-09-00:55 (RUFU-202):
    This full-board read is the engine's single most expensive one. Live it measured avg 10.6 s /
    max 159.8 s once per scheduler pass, with `prefetch` at ~100 % of the sweep and `evaluate` at
    0 ms, so it starved dispatch (`[backlog-pressure] todo=11 inProgress=0`), left 489 passes
    budget-truncated, and forced scheduler/continuation-drain/triage guard openings.

    A field-read audit over all 1118 lines of this file proves no consumer reads a derived UI signal:
    none of `inReviewStall`, `stalePausedReview`, `inReviewStalled`, `stalePausedTodo`, `ageStaleness`,
    `stalledReview`, `retrySummary`, `stallReason`, `reviewBypass`, `timedExecutionMs` appears here,
    while release decisions do read persisted fields (`column`, `status`, `paused`/`userPaused`/
    `pausedReason`, `nextRecoveryAt`, `columnMovedAt`, `dependencies`, `enabledWorkflowSteps`,
    `workflowStepResults`, `approvedPlanFingerprint`, `prompt`, `title`, `description`, timestamps).
    UI-signal derivation is therefore pure cost at this call site.

    The selection read this sweep still needs is not lost with the derivation feed: the batch fallback
    below resolves every id through `getTaskWorkflowSelectionsAsync(missingIds)` in one round trip, so
    `selectionReadTally` reports 0 from `listTasks` while `counters.batchSelections` counts that batch
    and the logged read tally stays truthful. All three accounting objects are still passed so a future
    caller that re-enables derivation gets the shared caches back.

    FNXC:WorkflowScheduling 2026-09-09-15:10 (origin/main sync):
    Upstream concurrently added `definitionReadTally` (its own comment above) to this same call. The two
    changes compose: upstream accounts for workflow-definition reads, while derivation and the log column
    stay switched off here. Do not drop either half — removing `derive: false`/`excludeLog: true` restores
    the 10.6 s avg board read; removing `definitionReadTally` loses upstream's read accounting.

    FNXC:ListTasksExcludeLog 2026-09-09-01:49 (RUFU-202):
    `excludeLog` is the second, bigger half: `log` is ~11 KB/row and this sweep never reads it, nor
    does any of the 14 `@fusion/core` helpers it calls with a task (`resolveColumnCapacity`,
    `isUnplannedSeedPrompt`, `isTaskBlockedOnApproval`, `isPlanReviewSatisfied`, ...) — none touches
    `task.log`, and the log-backed merge/heal readers that do exist (`hasAutoHealableVerification
    BufferFailure`) are reached from the merge lane, not from here.

    Two cheaper-looking variants are deliberately NOT used because each costs more than it saves:
    - `slim: true` also drops `log`, but it bundles the drop with `finalizeSlimListTask`, which
      derives steps for every task whose persisted `steps` is empty by reading and parsing that
      task's `PROMPT.md`. It additionally blanks `prInfo`/`review`/`attachments` and can newly populate
      `steps`, and the sweep's own release decisions must not shift as a side effect of a bandwidth
      change. `excludeLog` buys the same byte saving with neither.
    - `excludeColumns: ["log"]` is not a column projection at all: it filters board LANES, and setting
      it also switches off `listTasksImpl`'s `excludeColumn: "archived"` narrowing, which would put
      archived cards back into a release-decision pass.

    FNXC:ListReadPromptParseCache 2026-11-11-04:57 (RUFU-495):
    The bullet above used to reject `slim` partly "via the unmemoised `parseStepsFromPromptImpl` — one
    `existsSync` + `readFile` per such task, per pass". That claim went stale when the funnel was
    memoised: the parse is now remembered per store and validated by the file's mtime + size, so a warm
    board read costs one `stat` per such card and a real read plus parse at most once per card per
    process. The rejection itself still stands on its own two legs — the FIRST pass after a process
    start still pays the read and parse for every card with empty steps, and the shape change (`prInfo`,
    `review`, `attachments` blanked; `steps` possibly newly populated) would move this sweep's release
    decisions. Do not restore the unmemoised wording, and do not switch this sweep to `slim` on the
    strength of the cache alone.
    */
    /*
    FNXC:HoldReleasePrefetchAttribution 2026-12-08-13:24 (RUFU-1406 Step 1):
    The board-read leg is named on the self-read path and prints a TRUE zero on the supplied-rows path
    (`deps.tasks`): the read moved to the tick (RUFU-1207 Step 4), it did not vanish, and a leg nobody
    ran must be distinguishable from a leg nobody measured - the same honest-absence rule `reads(tasks=…)`
    already states for the count.
    */
    let allTasks: Task[];
    if (deps.tasks) {
      pass.prefetchChildren.set("prefetch:board-read", 0);
      allTasks = deps.tasks;
    } else {
      allTasks = await pass.prefetchWall("prefetch:board-read", () => store.listTasks({ includeArchived: false, selectionCache, selectionReadTally, irCache, definitionReadTally, derive: false, excludeLog: true, fields: SWEEP_READ_FIELDS }));
    }
    // The number a later preamble-blind pass may quote as "last measured".
    lastBoardScanByProject.set(projectKey, allTasks.length);
    counters.batchSelections += selectionReadTally.batched;
    counters.selections += selectionReadTally.singles;
    counters.definitions += definitionReadTally.definitions;
    if (preambleExpired()) return logPreambleTruncation(allTasks.length);


    const effectiveWorkflowIdByTask = new Map<string, string>();
    const missingIds = [...new Set(allTasks.map((task) => task.id))].filter((id) => !selectionCache.has(id));
    let useSingleSelectionFallback = !store.getTaskWorkflowSelectionsAsync;
    try {
      if (missingIds.length > 0 && !preambleExpired() && store.getTaskWorkflowSelectionsAsync) {
        counters.batchSelections += 1;
        const readBatch = store.getTaskWorkflowSelectionsAsync;
        const selections = await pass.prefetchWall("prefetch:selection-batch", () => readBatch(missingIds));
        for (const id of missingIds) selectionCache.set(id, selections.get(id));
      }
    } catch {
      // FNXC:WorkflowScheduling 2026-08-09-06:29:
      // A failed batch read must retain the legacy per-task fallback for both
      // capacity accounting and release decisions; defaulting every task here
      // would merge distinct workflow pools and change hold behavior.
      useSingleSelectionFallback = true;
    }
    if (useSingleSelectionFallback) {
      await pass.prefetchWall("prefetch:selection-fallback", async () => {
        for (const id of missingIds) {
          if (preambleExpired()) break;
          try { counters.selections += 1; selectionCache.set(id, await store.getTaskWorkflowSelectionAsync(id)); } catch { /* retry on next pass */ }
        }
      });
    }
    /*
    FNXC:HoldReleasePrefetchAllowance 2026-12-08-13:24 (RUFU-1406 Step 2):
    The reading phase ends here and the release budget is re-pinned to a FRESH `budgetMs` from this
    instant: from the candidate filter onward, `expired()` charges the loop, never the read. Before
    this pin the two shared one deadline, and a read that fit no budget left the loop born dead -
    `examined=0` on every pass, the WIP inflow structurally impossible no matter how the queue rotated.
    */
    await pass.prefetchWall("prefetch:pool-map", async () => {
      for (const task of allTasks) {
        effectiveWorkflowIdByTask.set(task.id, resolveCapacityPoolId(selectionCache.get(task.id)?.workflowId));
      }
    });
    prefetchMs = deps.now() - prefetchStartedMs;
    if (preambleExpired()) return logPreambleTruncation(allTasks.length);
    examineDeadlineMs = deps.now() + budgetMs;

    /*
    FNXC:WorkflowIrHoist 2026-11-08-05:57 (RUFU-871):
    Everything below this line used to resolve each card's workflow IR inside the candidate loop — for
    EVERY card, held or not — and that is what the field line charges to `ir-resolve`:

        Hold-release sweep: project=proj_1849a8ac5d5842ac: 11733ms (prefetch 3430ms, ir-resolve 1464ms,
        evaluate 6839ms over 235 tasks)

    1 464 ms / 235 = 6.2 ms per card, and none of it was a query: the counting seam in
    `hold-release-sweep-evaluate-cost.test.ts` measures zero per-task store reads and one definition read
    per DISTINCT workflow. They were 235 SEQUENTIAL AWAITS on a loop already saturated by driver row
    hydration (788 MB / 60 s, ~90 % `DataRow`/`fromJson`), paid also by the cards this sweep discards two
    lines later for lacking a `hold` trait.

    So: resolve the DISTINCT workflows concurrently once (`prefetchWorkflowIrs`, the shape the scheduler's
    `runHoldReleaseSweepPass` already uses), then read each card's IR synchronously via
    `createCachedWorkflowIrReader`. A card whose workflow is NOT cached — missing/malformed/throwing
    definition, or a selection the batch never returned — still takes the original awaited resolve, so the
    degrade-to-default fail-soft and its per-card retry are untouched. Charged to `irResolveMs`, the same
    bucket as before, so a regression here shows up on the same token operators already read.
    */
    /*
    FNXC:HoldReleaseArmedPriority 2026-11-21-04:05 (RUFU-807 Step 2):
    Hoisted out of the `expired()` guard because a SECOND consumer needs the exact same list: the armed
    read below. One predicate, one list, so the candidate loop, the IR prefetch, and the armed partition
    can never disagree about who this pass was going to evaluate — a paused, backed-off, or premise-parked
    card draws no IR read (RUFU-246) and claims no armed slot either, which is what keeps the armed
    partition from spending its guaranteed budget on cards the loop would `continue` past anyway.

    FNXC:HoldReleasePreambleAttribution 2026-11-26-19:19 (RUFU-1207):
    The candidate filter used to sit inside the `ir-resolve` window, so its CPU cost over the whole board
    was charged to a token that names IR resolution - a second inaccuracy of the same kind that left
    198 473 ms of a 211 434 ms pass in `unattributed`. It is now its own bucket and the IR window starts
    after it, so `ir-resolve` means only the IR prefetch it actually performs.
    */
    /*
    FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
    The same single walk now names BOTH halves of the predicate. `sweepCandidateIds` stays the list the loop
    will evaluate — the IR prefetch and the armed read below depend on exactly that list and must not gain a
    paused card. `sweepSkippedIds` is its complement, and it exists because a pass's SKIP is not a DEPARTURE:
    these cards still await a release, they are merely not examinable this pass. They are why the fairness
    queue can no longer be pruned against `sweepCandidateIds` (a paused member was evicted mid-wait and
    re-entered at the tail, behind every card deferred after it — one pass of pause cost the whole queue
    depth of waiting), and why they claim no slot in the pass's front window and no never-evaluated History
    line either.
    */
    const { sweepCandidateIds, sweepSkippedIds } = await pass.time(
      "candidate-filter",
      async () => {
        const candidates: string[] = [];
        const skipped = new Set<string>();
        for (const task of allTasks) {
          if (sweepSkipsCardBeforeIrResolution(task, deps.now())) skipped.add(task.id);
          else candidates.push(task.id);
        }
        return { sweepCandidateIds: candidates, sweepSkippedIds: skipped };
      },
    );
    const irPrefetchStartedMs = deps.now();
    if (!expired() && sweepCandidateIds.length > 0) {
      // `resolverStore` is the sweep's counting facade, so the definition reads this performs land in
      // `reads(definitions=…)` rather than vanishing from the tally. No `definitionReadTally` is passed:
      // the proxy already counts the call, and passing both would double-count it.
      await prefetchWorkflowIrs(resolverStore, sweepCandidateIds, irCache, selectionCache);
    }
    irResolveMs += deps.now() - irPrefetchStartedMs;
    const cachedWorkflowIr = createCachedWorkflowIrReader(resolverStore, irCache, selectionCache);
    /*
    FNXC:WorkflowIrHoist 2026-11-08-05:57 (RUFU-871):
    Built AFTER the hoisted prefetch because `dependencySatisfied` reads through the same synchronous
    reader as the candidate loop: one cache, one reader, one answer per card. Constructing the pass
    context here (rather than beside the other pass state) is what keeps `cachedWorkflowIr` a real
    reader instead of a stub that silently degrades a dependency's IR lookup to the awaited path.
    */
    const ctx: SweepCtx = { store, resolverStore, irCache, selectionCache, cachedWorkflowIr, handoffMemo: new Map(), dependencyMemo: new Map(), counters, expired, pass };

    /*
    FNXC:TaskDispatch 2026-08-09-21:04:
    Capacity and file-scope reservations are assigned in sweep evaluation order.
    After hard eligibility gates reject paused, dependency-blocked, or overlapping
    work, operators require priority first and older work before newer work within
    a priority tier. Reuse core's priority → createdAt → id comparator so this
    dispatcher and board ordering cannot drift; retain allTasks as the occupancy
    and dependency snapshot rather than changing the global listTasks order.
    */
    const armedIds = await pass.net("armed-read", () => readArmedContinuationTaskIds(store, sweepCandidateIds, expired()));
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
    The non-armed window a pass competes at the front of is the HEAD of this project's fairness queue, not
    a copy of last pass's truncated tail. `prune` runs against the candidate set this pass already
    computed - the same authority `readArmedContinuationTaskIds` uses two lines above - because a card that
    left the board cannot be evaluated and must not hold a head slot; `window` then reads the head run
    without consuming it, so the queue only advances on `evaluatedTaskIds` after the loop. The window size
    stays `MAX_ROTATED_DEFERRED_IDS`; the population behind it is bounded by the queue's own, larger
    ceiling, which is the difference between "carried in order to a later pass" and "never reaches the
    front".

    FNXC:HoldReleasePreambleAttribution 2026-11-26-19:19 (RUFU-1207):
    Declared here, outside the timed closure, because the queue outlives the ordering: the post-loop
    `consume`/`deferRemaining`/`enqueue`/`waitingToAnnounce` sites below all read this same object.
    */
    const queue = releaseQueueFor(projectKey);
    /*
    FNXC:HoldReleaseArmedPriority 2026-11-22-22:25 (RUFU-1167):
    Taken from the candidate rows this pass already holds, before the order is built, so the deficit read
    cannot spend the sweep's budget: it performs no query and no awaits.
    */
    /*
    FNXC:HoldReleasePreambleAttribution 2026-11-26-19:19 (RUFU-1207):
    Moved inside the `order-build` window. RUFU-1167's requirement was that the deficit read performs no
    query and no await and is taken from rows this pass already holds before the order is built; all three
    hold verbatim inside the closure, which calls no store and awaits nothing - the only change is that the
    time it costs is now charged to a named bucket instead of to `unattributed`.
    */
    /*
    FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
    The queue's eviction authority is "no longer awaits a release from the board", which is NOT "a card this
    pass could evaluate". A card the pass skipped (paused, inside its `nextRecoveryAt` backoff, premise-parked)
    still awaits its release and keeps its position. What genuinely leaves the queue is a card no board read
    answers for, or one the pass can PROVE sits outside the hold lane — the same `cachedWorkflowIr` /
    `isHeldTask` authority RUFU-1064's `carriedTail` filter applies before an enqueue, so a card that moved
    out of the hold lane while queued cannot hold a head slot forever either. An IR this cache cannot answer
    for keeps the existing behaviour: retain, do not guess.
    */
    const queueRetainedMemberIds = (): string[] => {
      const retained: string[] = [];
      for (const task of allTasks) {
        const ir = cachedWorkflowIr(task.id);
        if (ir !== undefined && !isHeldTask(ir, task)) continue;
        retained.push(task.id);
      }
      return retained;
    };
    const evaluationOrder = await pass.net("order-build", () => {
      const starvationDeficits = collectStarvationDeficits(allTasks);
      queue.prune(queueRetainedMemberIds());
      return orderTasksForReleaseEvaluation(
        sortTasksByQueueOrder(allTasks),
        armedIds,
        armedDeferredTailsByProject.get(projectKey),
        /*
        FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
        Retention is a queue fact, not a claim on the budget. A skipped member stays in the queue but is
        filtered out of the head window, or it would occupy one of `MAX_ROTATED_DEFERRED_IDS` slots and be
        `continue`d past inside the loop — a paused card spending reach that a waiting card could use. The
        window's WIDTH is unchanged: `windowExcluding` returns at most `MAX_ROTATED_DEFERRED_IDS` cards the
        pass can actually evaluate, never a wider run.
        */
        queue.windowExcluding(MAX_ROTATED_DEFERRED_IDS, sweepSkippedIds),
        starvationDeficits,
        // One read per pass: this pass's leader is next pass's trailer.
        takeDeferredLead(projectKey),
      );
    });
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
    The non-armed window a pass competes at the front of is the HEAD of this project's fairness queue, not
    a copy of last pass's truncated tail. `prune` runs against the candidate set this pass already
    computed - the same authority `readArmedContinuationTaskIds` uses two lines above - because a card that
    left the board cannot be evaluated and must not hold a head slot; `window` then reads the head run
    without consuming it, so the queue only advances on `evaluatedTaskIds` after the loop. The window size
    stays `MAX_ROTATED_DEFERRED_IDS`; the population behind it is bounded by the queue's own, larger
    ceiling, which is the difference between "carried in order to a later pass" and "never reaches the
    front".
    */
    if (evaluationOrder.armedCount > 0) result.armedPriorityCount = evaluationOrder.armedCount;
    if (evaluationOrder.rotatedDeferredCount > 0) result.rotatedDeferredCount = evaluationOrder.rotatedDeferredCount;
    const tasksForReleaseEvaluation = evaluationOrder.tasks;

    let breakIndex: number | undefined;
    let truncatedTasks: Task[] | undefined;
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 3):
    Hoisted out of the truncation branches because both of them drain the queue, and the retraction half
    of the never-evaluated announcement needs the wait each drained card had accumulated. It is the queue's
    own per-entry count, so no third wait counter exists anywhere.
    */
    let drainedEntries: ReleaseQueueEntry[] = [];
    /*
    FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130 Step 2):
    The two structural arms below refuse a card BEFORE the sweep classifies it as `held` (or push a held
    reason the park-code table deliberately does not map), so they reached no episode author, no History
    line, and — because arm A1 marks the card evaluated — not even the never-evaluated announcer. The
    third state, "card waits and nothing is written", is the defect: "the engine refuses this card
    forever" was indistinguishable from "the engine never saw this card".

    Collect-only inside the candidate loop: the array holds the observations, the post-loop publish
    region drains them under `postLoop.remainingWrites()` / `postLoop.spendWrites(...)` exactly as the
    other post-loop writes do, so the loop's DB cost profile is untouched. NO episode is authored here on
    purpose — an episode is a dispatch deferral (`wipAdmissionParkDefersDispatch` / `wipAdmissionParkDefersGraphEntry`
    consume it), and these arms' cards are ready to run; deferring them would freeze dispatchable work,
    which is the RUFU-393 code-review P0 shape restated. NO synthetic `result.held` entry, NO `trackHeld`,
    NO `evaluatedTaskIds` change: the `toEqual`/`toHaveLength`/`byReason` assertions on the held
    composition are the tripwire, and `trackHeld`'s held-since clock would change meaning.
    */
    const pendingReleaseNarrations: Array<{
      taskId: string;
      observation: { reason: string; fromColumn: string; toColumn?: string; releaseKind?: string };
    }> = [];
    for (let index = 0; index < tasksForReleaseEvaluation.length; index += 1) {
      /*
      FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
      One candidate's store read dying with a dropped connection used to abort the WHOLE pass: the throw
      escaped the loop, escaped the inner `try` (which had only a `finally`), reached the scheduler's single
      sweep catch, and every release this pass had already committed became invisible because the
      `for (const taskId of result.released)` dispatch loop sits AFTER that catch. A `write CONNECTION_ENDED
      127.0.0.1:54321` burst therefore cost the queue its whole turn while looking like a sweep bug.

      A transport drop is now a DEGRADED CANDIDATE, not a failed pass: this card is left held with a named
      reason and the loop continues to the next one. An error that is NOT a transport drop (a lock timeout,
      a constraint violation, a programming fault) is rethrown untouched — swallowing one into "degraded"
      would hide the holder the operator is hunting, and RUFU-1235/RUFU-496 own that seam.

      Honest scope: every store read in THIS body is individually guarded today (a failing selection, IR,
      handoff-marker, or refusal-log read already resolves to a held reason of its own), so this arm is
      defense-in-depth for the next unguarded read added here. The arm that the incident actually reached is
      the pass-level one below, whose read (`store.getSettings()`) has no guard; that is the arm
      `hold-release-sweep-store-drop.test.ts` proves.
      */
      /*
      FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
      The expiry check and the queue lookup sit OUTSIDE the drop arm: neither touches the store, and the catch
      below must be able to name the candidate it refused. Hoisting them inside the `try` would have made the
      catch's own card id unrepresentable.
      */
      if (expired()) { breakIndex = index; break; }
      const task = tasksForReleaseEvaluation[index]!;
      try {
        /*
        FNXC:PlanPremises 2026-09-16-04:08 (RUFU-246) + FNXC:WorkflowIrHoist 2026-11-08-06:00 (RUFU-871):
        Paused, backed-off, and premise-exhausted cards are skipped before any IR resolution — a parked card
        draws no workflow read, no PROMPT.md read (`reads(prompts=…)` stays flat), no premise evaluation, no
        reservation, no refusal log, and no audit row on later passes — and it is deliberately NOT marked
        evaluated, because it was not. Those conditions now live in the ONE predicate the hoisted prefetch
        also consults, which is what keeps the skip ahead of the IR read after resolution moved out of this
        loop. The `expired()` check below stays where it was, so truncation still breaks at the same card.
        */
        if (sweepSkipsCardBeforeIrResolution(task, deps.now())) continue;
        if (expired()) { breakIndex = index; break; }
        const irStartedMs = deps.now();
        // Sync cache hit first (see the hoist above); the awaited resolver stays the fallback for every
        // card the cache cannot answer, unchanged in both behaviour and attribution.
        const ir = cachedWorkflowIr(task.id) ?? await resolveWorkflowIrForTask(resolverStore, task.id, irCache, selectionCache);
        irResolveMs += deps.now() - irStartedMs;
        if (!isHeldTask(ir, task)) { evaluatedTaskIds.add(task.id); continue; }
        /*
        FNXC:HoldReleaseAttribution 2026-09-09-23:25 (RUFU-209):
        The release-config decision — hold-kind resolution, manual/external-event short-circuit,
        timer deadline, dependency gate, capacity pre-check — was previously unmeasured, so when it
        dominated, `evaluate`'s residual blamed an anonymous number. It is now one net bucket:
        nested measured phases (dependency, handoff) are subtracted from it, keeping the summary's
        buckets disjoint. The `continue`/`break` control flow became a tagged return consumed
        immediately below; the release decisions themselves are byte-identical.
        */
        const decision = await pass.net("release-config", async (): Promise<
          { kind: "skip" } | { kind: "budget-break"; at: number } | { kind: "proceed"; target: string; release: string }
        > => {
          const column = findColumn(ir, task.column);
          const holdConfig = column ? resolveHoldConfig(column) : undefined;
          if (!column || !holdConfig) { evaluatedTaskIds.add(task.id); return { kind: "skip" };
          }
          counters.heldCandidates += 1;
          const release = typeof holdConfig.release === "string" ? holdConfig.release : "manual";
          if (release === "manual" || release === "external-event") {
            trackHeld(task.id, `${release}-only`, deps.now()); result.held.push({ taskId: task.id, reason: `${release}-only` }); evaluatedTaskIds.add(task.id); return { kind: "skip" };
          }
          let shouldRelease = false;
          if (release === "timer") {
            const deadline = resolveTimerDeadline(holdConfig, task);
            shouldRelease = deadline !== undefined && deps.now() >= deadline;
            if (!shouldRelease) { trackHeld(task.id, "timer-not-elapsed", deps.now()); result.held.push({ taskId: task.id, reason: "timer-not-elapsed" }); evaluatedTaskIds.add(task.id); return { kind: "skip" }; }
          } else if (release === "dependency") {
            const evaluation = await evaluateDependenciesPhase(ctx, task, allTasks);
            if (evaluation.truncated) { result.held.push({ taskId: task.id, reason: "sweep-budget-exhausted" }); return { kind: "budget-break", at: index + 1 }; }
            if (!evaluation.satisfied) { trackHeld(task.id, "deps-unsatisfied", deps.now()); result.held.push({ taskId: task.id, reason: "deps-unsatisfied" }); evaluatedTaskIds.add(task.id); return { kind: "skip" }; }
            shouldRelease = true;
          } else if (release === "capacity") {
            const capacityTarget = resolveReleaseTarget(ir, task.column, true);
            if (!capacityTarget) { trackHeld(task.id, "no-downstream-capacity-column", deps.now()); result.held.push({ taskId: task.id, reason: "no-downstream-capacity-column" }); evaluatedTaskIds.add(task.id); return { kind: "skip" }; }
            /*
            FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
            Record the boundary as soon as it is known, not only on the arm that proceeds. The marker writer
            reads this map, and a `downstream-full` refusal that resolved its target column and then returned
            `skip` would otherwise publish `toColumn: "none"` next to occupancy facts that name that same
            column — the marker contradicting its own evidence. `no-downstream-capacity-column` stays `none`,
            because there the boundary genuinely does not exist.
            */
            targetByTaskId.set(task.id, capacityTarget);
            const capacity = resolveColumnCapacity(ir, capacityTarget, settings);
            if (capacity.hasCapacity && Number.isFinite(capacity.limit)) {
              const workflowId = resolveCapacityPoolId(effectiveWorkflowIdByTask.get(task.id));
              const occupants = countCapacitySlot(allTasks, effectiveWorkflowIdByTask, new Set(resolveWipBudgetColumns(ir, capacityTarget)), workflowId, capacity.countPending);
              capacityFactsByTaskId.set(task.id, { poolId: workflowId, occupants, limit: capacity.limit });
              if (occupants >= capacity.limit) { trackHeld(task.id, "downstream-full", deps.now()); result.held.push({ taskId: task.id, reason: "downstream-full" }); evaluatedTaskIds.add(task.id); return { kind: "skip" }; }
            }
            /*
            FNXC:WipAdmissionParkCooldown 2026-11-19-21:20 (RUFU-558):
            The read-back this sweep never had. A card the expensive leg refused — the readiness probes,
            `reserveSlot`, the in-transaction move — within the current refresh floor, by the one arm that has
            no cheap live re-check, is re-paid for that refusal every ~15 s pass otherwise. Unlike
            `downstream-full`, which the in-memory lane sample above re-derives every pass for free, this
            verdict only exists as the residue of an attempt, so the pass carries the refusal it already
            measured instead of paying to rediscover it.
  
            Placement is load-bearing in both directions: AFTER the `downstream-full` sample and its
            `capacityFactsByTaskId.set` so (i) a pool that just freed still releases the card THIS pass
            (RUFU-393's fairness contract, owned by `hold-release-capacity-release-crosses.test.ts`) and (ii)
            the episode refreshed by the publish pass below keeps THIS pass's real pool sample rather than a
            stale one (RUFU-372); and BEFORE `evaluateCapacityHoldReadiness` so the reads are actually saved.
  
            FNXC:WipAdmissionParkCooldown 2026-11-22-05:18 (RUFU-558):
            Two axes, one predicate. The CLASS comes from this sweep's own held reason (`heldSince`, the arm
            that actually refused), not from the episode's gate code: `moreSpecificWipAdmissionGate` sharpens
            that label upward only and ranks `move-rejected-or-no-slot` below `downstream-full` /
            `column-capacity`, so any card that ever reported a rank-4 label would keep it and never be skipped
            - inert on the ~60-of-138 measured population. The WHEN stays the episode's own refresh clock, the
            same `lastAt` freshness test `wipAdmissionParkDefersGraphEntry` already applies, because
            `heldSince.sinceMs` never moves while the reason holds and an age from a start that never moves
            stops bounding one floor in. Reporting the CARRIED reason (not a new one) and calling no `trackHeld`
            here keeps `sinceMs` = the real wait, so the summary's `longest held` and the release log line stay
            truthful, and no new held reason enters `SWEEP_ARM_TO_PARK_CODE`. Fail-open: no clock entry - a
            fresh card, or the first pass after an engine restart, since the map is process-local while the
            episode is durable - evaluates the card exactly as before, which is why this adds no durable state
            and no migration.
            */
            const carried = heldSince.get(task.id)?.reason;
            if (carried !== undefined && wipAdmissionReleaseAttemptIsCooling(task, carried, deps.now())) {
              result.held.push({ taskId: task.id, reason: carried });
              evaluatedTaskIds.add(task.id);
              return { kind: "skip" };
            }
            shouldRelease = true;
          }
          if (!shouldRelease) {
            /*
            FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130 Step 2, arm A1):
            Reaching this line with `shouldRelease === false` means `release` is a string outside the
            five-value trait vocabulary (`manual`/`external-event` returned above, `timer`, `dependency`
            and `capacity` each set or return their own verdict): a hand-authored or load-validated IR
            carrying e.g. `release: "on-thursday"`. Every branch falls through, the card is marked
            evaluated, and before this arm wrote NOTHING anywhere — the silent withhold this card closes.
            The observation is collected for the post-loop narration drain; the control flow below stays
            byte-identical.
            */
            pendingReleaseNarrations.push({
              taskId: task.id,
              observation: { reason: "release-config-unrecognized", fromColumn: task.column, releaseKind: release },
            });
            evaluatedTaskIds.add(task.id);
            return { kind: "skip" };
          }
          const target = resolveReleaseTarget(ir, task.column, release === "capacity");
          if (!target) {
            /*
            FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130 Step 2, arm A2):
            `no-release-target` DOES enter `result.held`, but `wipAdmissionParkCodeForHeldReason` has no key
            and no prefix rule for it, so `publishWipAdmissionHold` returns at its first line and the card
            carries no episode, no History line, no badge. The held entry stays byte-identical; the
            observation joins the same collect-only narration queue as arm A1.
            */
            pendingReleaseNarrations.push({
              taskId: task.id,
              observation: { reason: "no-release-target", fromColumn: task.column },
            });
            trackHeld(task.id, "no-release-target", deps.now()); result.held.push({ taskId: task.id, reason: "no-release-target" }); evaluatedTaskIds.add(task.id); return { kind: "skip" };
          }
          targetByTaskId.set(task.id, target);
          return { kind: "proceed", target, release };
        });
        if (decision.kind === "skip") continue;
        if (decision.kind === "budget-break") { breakIndex = decision.at; break; }
        const { target, release } = decision;
        /*
        FNXC:WorkflowScheduling 2026-08-28-21:24:
        The automatic sweep records readiness as a held reason and never calls the refusal-producing release path for a card nobody requested to start. Explicit promote and external-event requests still reach `issueRelease`, where FN-7648 records their durable refusal.
        */
        const readiness = await evaluateCapacityHoldReadiness(store, deps, task, ir, target, pass);
        if (!readiness.releasable) {
          const reason = readiness.kind === "awaiting-planning"
            ? `awaiting-planning:${readiness.reason}`
            : "awaiting-approval";
          trackHeld(task.id, reason, deps.now());
          result.held.push({ taskId: task.id, reason });
          evaluatedTaskIds.add(task.id);
          continue;
        }
        // Once issueRelease starts it must complete: it may own a reservation and move transaction.
        if (expired()) { breakIndex = index; break; }
        const releaseResult = await issueRelease(store, deps, task, target, ir, { pass, readinessAlreadyVerified: true });
        if (releaseResult.released) { const waitedMs = deps.now() - (heldSince.get(task.id)?.sinceMs ?? deps.now()); heldSince.delete(task.id); schedulerLog.log(`Hold release for ${task.id} → ${target} after ${waitedMs}ms held (release=${release})`); result.released.push(task.id); }
        else {
          /*
          FNXC:WipAdmissionHeldReason 2026-11-20-22:52 (RUFU-758):
          The refusal identity this line records is the one the release call actually returned. Until now this
          branch threw it away: `IssueReleaseResult.rejection` is a closed, reason-bearing vocabulary
          (`unplanned-for-execution`, `plan-premise-stale` / `-invalid` / `-unavailable` / `-exhausted`,
          `source-changed`) and the sweep forwarded one of its forms (`awaiting-planning:<reason>`) five lines
          above, so the identity was available at precisely the line that discarded it. Every premise refusal
          therefore reached the card as "move-rejected-or-no-slot", the one label meaning "a slot was found but
          the move was refused" - a claim that is FALSE for these cards, because the plan-premise door inside
          `issueRelease` sits in the `targetIsProcessing` arm and runs BEFORE any reservation is taken. That
          misattribution is what made RUFU-757's two red cases read as "the capacity sweep releases nothing
          while live_exec=0" when the release call had refused the card before touching the move.
  
          `move-rejected-or-no-slot` is now the fallback for CODELESS refusals only, and those are exactly three
          shapes: no reservable slot (`reserveSlot` returned null), the in-transaction capacity-exhausted
          transition (`TransitionRejectionError`, the lost in-txn race), and the plain not-moved case where the
          live row under the move lock had paused, left the source column, was blocked on approval, or failed
          its reservation's admission validation. It is NOT a capacity fallback and it deliberately does not
          copy what the sibling surfaces (`admitTaskToWip`, `promoteHeldTask`, `releaseHeldTaskByEvent`) do -
          they synthesize `capacity-exhausted-or-no-slot` as their own answer to a caller who demanded a
          reason; the sweep's caller is the publication loop, which reads the reason as-is.
  
          This string is not test-only text. The same value goes to `trackHeld` (the held-since clock, which
          restarts on a reason CHANGE - intended semantics, unchanged here) AND, identically, onto
          `result.held`, which the publication loop at the end of this pass feeds to
          `publishWipAdmissionHold`. That publication resolves the reason through the explicit refusal-to-gate
          map in `wip-admission-park.ts`, so the reason names the gate on the card's badge, its History line and
          its bounded record too. Divergence between the two writes below is the bug class this branch is about,
          which is why ONE derived value is passed to both.
          */
          /*
          FNXC:WipRefusalAttribution 2026-11-22-07:42 (RUFU-1059, resolved onto RUFU-758 at rebase):
          Two identities now travel on one refusal and both are honest, so both are read. `rejection` is the
          release primitive's own reason-bearing code (RUFU-758's premise arm); `refusal` is the gate the
          reservation seam named (`WipReservationRefusal`, this card). The named gate wins because it can also
          carry holders; a rejection code still wins over the codeless fallback, and
          `move-rejected-or-no-slot` keeps its exact original claim: nothing named itself.
          */
          const heldReason = releaseResult.refusal
            ? wipRefusalHeldReason(releaseResult.refusal.gate)
            : releaseResult.rejection ?? "move-rejected-or-no-slot";
          if (releaseResult.refusal) refusalVerdictsByTaskId.set(task.id, releaseResult.refusal);
          trackHeld(task.id, heldReason, deps.now());
          result.held.push({ taskId: task.id, reason: heldReason });
        }
      } catch (candidateError) {
        const drop = reportStoreDrop({
          store,
          lane: "hold-release",
          error: candidateError,
          elapsedInPassMs: deps.now() - sweepStartedMs,
        });
        if (!drop.isTransport) throw candidateError;
        storeDegradedCount += 1;
        if (firstDropToken === null) firstDropToken = drop.dropToken ?? "unknown";
        trackHeld(task.id, "store-transport-drop", deps.now());
        result.held.push({ taskId: task.id, reason: "store-transport-drop" });
        /*
        FNXC:HoldReleaseUntracedRefusal 2026-12-16-17:39 (RUFU-1130 landing, arm A3):
        The transport drop reaches `result.held` with a reason the park-code table deliberately does not
        map (RUFU-1196's own rule), so the publish loop wrote the card no episode and no History line —
        the silent withhold class RUFU-1130 closes. Collect the observation for the same post-loop
        narration drain as arms A1/A2; the held composition and `trackHeld` stay byte-identical.
        */
        pendingReleaseNarrations.push({
          taskId: task.id,
          observation: { reason: "store-transport-drop", fromColumn: task.column },
        });
        schedulerLog.warn(
          `[hold-release] candidate ${task.id} hit a store transport drop `
          + `(${drop.dropToken ?? "unknown"}/${drop.syscall ?? "unknown"}, burst ${drop.dropBurstCount}); `
          + 'the pass continues with the next candidate',
        );
      }
      evaluatedTaskIds.add(task.id);
    }
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-13:05 (RUFU-1064 Code Review, held-card exclusion):
    The pass's own verdicts, gathered once, after the loop and before anything reads them. The never-evaluated
    sentence is qualified two ways — absent from `evaluatedTaskIds` AND absent from `result.held` — and the
    first alone is not enough, because the dependency release arm pushes `{ reason: "sweep-budget-exhausted" }`
    onto `result.held` and breaks WITHOUT recording the card as evaluated (`hold-release.ts`'s budget-break
    return). That card is a queue member the pass examined and refused, sitting BEFORE the break, so it is
    neither consumed nor re-enqueued — it just ages, and after three such passes it would have carried
    "the sweep has not examined this card … no gate refused it" while the same pass printed it in `held=N`,
    re-announcing every window forever. That is AC2 inverted: a real refusal manufacturing the sentence whose
    whole job is to distinguish a never-examined card from a refused one. Every other held arm already records the card as
    evaluated, so this set only ever bites that one arm plus any future arm that forgets to.
    */
    const heldThisPass = new Set(result.held.map((held) => held.taskId));
    /*
    FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
    The age/announcement exemption widens over the pass's own skip set, and this is the half of retention a
    naive fix forgets. A retained member the pass deliberately did not look at is not "a card nobody has
    examined": its condition is already narrated on its own card face — the pause badge, the backoff — so
    aging it would manufacture "no gate refused it" for a card whose refusal the operator can already read.
    That is RUFU-1064's `result.held` rule restated for a second population, and it is applied by widening
    the exempt set the queue already takes rather than by adding a second wait counter.
    */
    const queueAgeExemptIds = new Set([...heldThisPass, ...sweepSkippedIds]);
    /*
    FNXC:HoldReleaseFairnessCoverage 2026-12-07-11:20 (RUFU-1296 Step 5):
    Taken here, before the post-loop phases begin, because this is the loop's own record of its reach and the
    pass must stop being able to describe it after the fact. `evaluatedTaskIds` is already the sole authority
    for "was this card examined?" at RUFU-807's badge clear and in `ReleaseQueue.consume`; reusing it here
    adds no second opinion about one fact.
    */
    result.evaluatedCount = evaluatedTaskIds.size;
    /*
    FNXC:HoldReleasePostLoopBound 2026-11-30-13:41 (RUFU-1207 Step 3):
    The post-loop allowance starts HERE, at the end of the candidate loop, not at the start of the pass:
    the release budget keeps every millisecond it was promised, and the bound only governs what the pass
    does after it stopped taking release decisions. A pass that truncated in the preamble returns long
    before this line, so it performs no post-loop write at all and reports no post-loop fields — which is
    the exact clause the bound test asserts for a preamble-truncated pass.
    */
    const postLoop = createPostLoopBudget(deps.now);
    if (breakIndex !== undefined) { result.budgetTruncated = true; result.unevaluatedCount = tasksForReleaseEvaluation.length - breakIndex;
      /*
      FNXC:HoldReleaseTruncationRotation 2026-10-16-19:56 (RUFU-698 Step 3):
      Remember who was never evaluated, so the next pass starts with them. Only the LOOP-truncation site
      can do this: a preamble-truncated pass never built an ordered list, which is also why the preamble
      line prints no `rotated-deferred` field — it has not rotated anything.
      */
      /*
      FNXC:HoldReleaseArmedPriority 2026-11-21-04:05 (RUFU-807 Step 2):
      The truncated tail splits by partition, because the two halves rotate against different windows and
      a card may never sit in both. RUFU-698's recording semantics hold for the non-armed half exactly as
      before (bounded by MAX_ROTATED_DEFERRED_IDS, deleted by a pass that finished inside its budget); the
      armed half is bounded by MAX_ARMED_PRIORITY_IDS so a tail cannot swell its own front partition. With
      no armed card on the board both halves reduce to RUFU-698's single tail.
      */
      const truncatedTail = tasksForReleaseEvaluation.slice(breakIndex).map((task) => task.id);
      const armedTail = truncatedTail.filter((taskId) => armedIds.has(taskId));
      const nonArmedTail = truncatedTail.filter((taskId) => !armedIds.has(taskId));
      if (armedTail.length > 0) armedDeferredTailsByProject.set(projectKey, armedTail.slice(0, MAX_ARMED_PRIORITY_IDS));
      else armedDeferredTailsByProject.delete(projectKey);
      /*
      FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1/2/3):
      The non-armed half enters the fairness queue instead of replacing one. The order of the three calls
      is the contract:
      1. `consume(evaluatedTaskIds)` first, so a card this pass examined has LEFT before anything is
         appended. That ordering is what stops a just-served id from re-entering ahead of an id that was
         never admitted - the displacement that made a naive queue livelock at its ceiling on a board
         larger than it - and it makes the pass's own evaluation record, the same `Set` RUFU-807's badge
         clear already treats as sole authority, the only thing that advances the queue. No break index and
         no second counter participates.
      2. `deferRemaining()` before `enqueue`, so the pass count ages the cards that were already standing
         there and a card deferred for the first time starts at 1.
      3. `enqueue(nonArmedTail)` appends to the TAIL and skips members, so a waiting card keeps its
         position instead of being pushed behind every newly-deferred card by the next pass. Its return is
         the count the replaced `.slice(0, MAX_ROTATED_DEFERRED_IDS)` threw away: ids the ceiling could not
         hold are refused and reported, never silently lost.
      A pass that evaluated no queued non-armed card consumes nothing and the advanced field prints 0 - a
      pass under armed-front pressure reports standing still instead of looking like a pass that moved.
      */
      const drained = queue.consume(evaluatedTaskIds);
      drainedEntries = drained;
      /*
      Always set on a truncated pass, zero included: the field exists to distinguish "the queue moved by 0"
      from "there was no queue", and a result object that omits the zero leaves the tests and any future
      surface with the printed line as the only witness.
      */
      result.fairnessAdvancedCount = drained.length;
      queue.deferRemaining(queueAgeExemptIds);
      /*
      FNXC:HoldReleaseFairWindow 2026-11-24-13:20 (RUFU-1064, the queue's own population):
      The tail is a slice of the ORDERED BOARD list, not of the held-candidate list — `allTasks` carries every
      card on the board because the same list is the pass's dependency and occupancy snapshot, and the
      candidate loop discards a non-hold card two lines after resolving its IR. Carrying the unfiltered tail
      therefore put cards that await no release into the queue, aged them, and announced them: the repro in
      `hold-release-starved-announce.test.ts` measured a card sitting in a `complete` column receive "Release
      sweep has not examined this card for 3 consecutive truncated passes … no gate refused it", a sentence
      whose entire purpose is to tell a refusal apart from a non-examination in the lane that admires work.
      So only a card this pass could have evaluated is carried, and the two reasons a card could not be are
      the sweep's own existing authorities: the one predicate that skips a card BEFORE its IR read (a paused,
      backed-off, or premise-parked card is deliberately not examined, and giving it a head slot both wastes
      the slot and announces a card whose pause is already narrated on its own face), and the hold-trait
      check the loop applies two lines after resolving an IR. `cachedWorkflowIr` is the sweep's own
      synchronous cache hit — prefetched for every candidate id above, and answering `undefined` rather than a
      guess — so a card it cannot answer for keeps the existing behaviour and stays carried.
      */
      const carriedTail = new Set(
        tasksForReleaseEvaluation
          .slice(breakIndex)
          .filter((task) => {
            if (sweepSkipsCardBeforeIrResolution(task, deps.now())) return false;
            const ir = cachedWorkflowIr(task.id);
            return ir === undefined || isHeldTask(ir, task);
          })
          .map((task) => task.id),
      );
      const queueRefused = queue.enqueue(nonArmedTail.filter((taskId) => carriedTail.has(taskId)));
      if (queueRefused > 0) result.fairnessDroppedCount = queueRefused;
      truncatedTasks = tasksForReleaseEvaluation.slice(breakIndex);
    } else {
      /*
      FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1):
      A pass that finished inside its budget examined everyone, so the inversion is over by definition and
      the queue is emptied rather than left to decay. Consume still runs first so the cards it reached on
      the way out report their wait - the retraction line is owed to them too.
      */
      const drained = queue.consume(evaluatedTaskIds);
      drainedEntries = drained;
      if (drained.length > 0) result.fairnessAdvancedCount = drained.length;
      /*
      FNXC:HoldReleaseFairnessCoverage 2026-12-07-11:20 (RUFU-1296 Step 2):
      The whole-list `queue.clear()` this replaces was justified as "a pass that finished inside its budget
      examined everyone, so the inversion is over by definition". The definition held only for cards the pass
      actually reached: a queue member it skipped BEFORE its IR read (paused, backed off, premise-parked) was
      deliberately not examined, was not in `evaluatedTaskIds`, and had its aged position discarded anyway.
      The narrow removal is the one the pass can justify — `consume` takes the examined ids, `prune` takes the
      ids that no longer await a release — and the same predicate feeds both `sweepCandidateIds` and the loop's
      skip, so the two cannot disagree about who a full pass was going to evaluate. An in-budget pass
      therefore still ends with an empty queue, by measurement rather than by declaration. `clear()` stays on
      the module for the test reset that needs an unconditional wipe.

      FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
      The `prune` half of that sentence changed meaning here, and the sentence above is amended rather than
      deleted so the change is readable. It used to take `sweepCandidateIds` — "no longer a candidate", which
      a pause satisfies and a departure does not — so an in-budget pass evicted every member it had chosen not
      to look at and then reported the queue as drained. It now takes `queueRetainedMemberIds()`: an in-budget
      pass still ends with an empty queue whenever every member is a card it examined or that genuinely left,
      and ends with the paused ones still standing when they are. That residual is the truth, not a leak —
      `fairness-queue` now names cards that await a release, which is a wider population than "cards a pass
      could have evaluated", and the History line a retained member can never receive is what keeps the two
      populations from being confused in the lane.
      */
      queue.prune(queueRetainedMemberIds());
      armedDeferredTailsByProject.delete(projectKey);
    }
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 2):
    Read AFTER the pass's own bookkeeping, because the question the field answers is "how many cards are
    waiting when this pass finishes", and the queue's size before the loop is a different number that
    belongs to the previous pass. A pass that truncates for the first time on an empty queue still owes the
    depth it just created, and a pass that emptied it reports nothing rather than a zero - the zero case
    that must be printed is `fairness-advanced`, which is the one that can lie by absence.
    */
    if (queue.size > 0) result.fairnessQueueCount = queue.size;
    else delete result.fairnessQueueCount;
    /*
    FNXC:HoldReleaseArmedPriority 2026-11-21-06:35 (RUFU-807 Step 3):
    Name the cards this pass never reached — the ARMED ones only — from the same in-memory rows the loop
    already held, so the diagnostic performs no read beyond its own writes.

    The deferral count is deliberately NOT a second in-process Map. `evaluatedTaskIds` is this pass's
    existing record of who was examined, `heldSince`/`longestHeldMs` the existing record of how long a
    wait has run, and the persisted episode's `stallCount` the durable count that survives a restart —
    RUFU-805's silence began precisely at a restart, so an in-process accumulator would have reset to zero
    at the moment the operator finally looked. A fourth structure counting "times deferred" would be a
    second opinion about one fact, and the two disagreeing is how a badge outlives its cause. So the
    truncation tail intersected with `armedIds` IS the starved set, the candidate row's own
    `sourceMetadata` is the prior count, and `evaluatedTaskIds` decides who gets cleared.

    Runs after the loop, beside RUFU-393's publisher, for that publisher's own reason: an awaited marker
    write inside the measured region would charge the diagnostic to the phase whose cost it exists to
    explain.
    */
    if (truncatedTasks && truncatedTasks.length > 0) {
      const oldestDeferred = measureOldestDeferredAge(truncatedTasks, deps.now());
      if (oldestDeferred !== undefined) result.oldestDeferredAgeMs = oldestDeferred;
      const starvedCards = truncatedTasks
        .filter((task) => armedIds.has(task.id))
        .map((task) => ({
          taskId: task.id,
          column: task.column,
          existing: readHoldReleaseStarvationEpisode(task.sourceMetadata),
        }));
      if (starvedCards.length > 0) {
        /*
        FNXC:HoldReleaseArmedPriority 2026-11-21-07:30 (RUFU-807 Step 3):
        The summary counts the STATE, not the writes it accepted. Counting accepted writes would make the
        field go quiet after each card's first hour — precisely when the starvation has become long enough
        to matter — because the refresh floor then suppresses every later write. The count of armed cards
        behind the break is the fact the operator needs on every pass; the write cadence is a separate
        concern bounded by the floor.
        */
        result.starvedArmedCount = starvedCards.length;
        /*
        FNXC:HoldReleasePostLoopBound 2026-11-30-13:41 (RUFU-1207 Step 3):
        The naming phase is now gated twice before it starts: on the post-loop allowance and on the pass's
        remaining awaited-write ceiling. Withheld cards keep their `starvedArmedCount` above — that field
        counts the STATE by RUFU-807's asserted contract, so a withheld write must not quiet it — and the
        withheld count is printed, because a pass that named nobody has to say that it chose not to rather
        than look like a pass with nothing to name.
        */
        const namingCap = Math.min(MAX_STARVATION_WRITES_PER_PASS, postLoop.remainingWrites());
        const namable = starvedCards.slice(0, Math.max(0, namingCap));
        const namingRun = await pass.net("post-loop-starved", () => runPostLoopSlices(namable, postLoop, async (slice) => {
          const naming = await recordHoldReleaseStarvation(store, slice, deps.now(), {
            unevaluatedCount: result.unevaluatedCount ?? truncatedTasks.length,
            ...(oldestDeferred !== undefined ? { oldestDeferredAgeMs: oldestDeferred } : {}),
          });
          postLoop.spendWrites(naming.namedCount + naming.writeFailedCount);
          if (naming.cappedCount > 0 || naming.writeFailedCount > 0) {
            schedulerLog.warn(
              `Hold-release starvation naming degraded: named=${naming.namedCount} already-named=${naming.alreadyNamedCount} `
              + `write-failed=${naming.writeFailedCount} capped=${naming.cappedCount} (cap ${MAX_STARVATION_WRITES_PER_PASS})`,
            );
          }
        }));
        /*
        One withheld figure for both reasons a card went unnamed: the phase cap could not reach it, or the
        allowance/ceiling stopped the slice loop before it. They are reported as one number because the
        operator's question is "how many starved cards did this pass NOT name", and the answer is the same
        whichever of the two bounds refused.
        */
        postLoop.withhold("post-loop-starved", starvedCards.length - namingRun.ran);
      }
    }
    /*
    FNXC:HoldReleaseArmedPriority 2026-11-21-06:35 (RUFU-807 Step 3):
    Retire the badge on every card this pass DID reach, bounded by the same per-pass cap as the writes.
    Cleared from the candidate rows already in hand (a `sourceMetadata` key test costs nothing), so no card
    is queried for a fact the pass already read.
    */
    if (evaluatedTaskIds.size > 0) {
      /*
      FNXC:HoldReleasePostLoopBound 2026-11-30-13:41 (RUFU-1207 Step 3):
      The badge clear keeps its own cap and additionally obeys the pass-wide write ceiling, because the two
      caps bound different things: the module's cap bounds this phase's ambition, the pass ceiling bounds
      the tick. A card whose badge is not cleared this pass keeps it one more pass, which is exactly what a
      starved card already does while the deficit holds.
      */
      const badgeCandidates = allTasks.filter((task) => evaluatedTaskIds.has(task.id) && task.sourceMetadata?.[HOLD_RELEASE_STARVATION_METADATA_KEY] != null);
      const clearCap = Math.min(MAX_STARVATION_WRITES_PER_PASS, postLoop.remainingWrites());
      const clearRun = await pass.net("post-loop-badges", () => runPostLoopSlices(
        badgeCandidates.slice(0, Math.max(0, clearCap)),
        postLoop,
        async (slice) => {
          await clearHoldReleaseStarvationBadges(store, slice.map((task) => task.id));
          postLoop.spendWrites(slice.length);
        },
      ));
      postLoop.withhold("post-loop-badges", badgeCandidates.length - clearRun.ran);
    }
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 3, AC2):
    Say it on the card, from the queue's own per-entry pass count - the only wait measurement a non-armed
    card behind the horizon has, because RUFU-807's episode is written for ARMED cards alone and extending
    that population is out of this card's scope. Sits after the loop beside RUFU-393's publisher for that
    publisher's own stated reason: an awaited History write inside the measured region would charge the
    diagnostic to the phase whose cost it exists to explain.

    Both halves run every truncating pass, and the retraction half also runs on a pass that finished inside
    budget, because a card that waited three passes and was finally reached is owed the second sentence on
    the same surface the first one appeared. Caps are the queue's, for RUFU-871's reason: the first pass
    that discovers a 222-card starved population must not spend its own exhausted budget narrating all 222.
    */
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
    ONE clock reading for both announcement halves, and the announce window derived from it once. Each half
    used to call `deps.now()` for itself while the dedupe key is `floor(now / window)`, so a pass whose two
    halves straddled a window boundary filed a card's wait line under one window and its retraction under the
    next: the wait stayed deduped in the bucket it was written into while a fresh bucket was already open, so
    a card that is finally reached can re-announce itself on the very pass that resolves it. One reading
    removes that race and removes one clock read from a pass that is already out of budget.
    */
    const announceNowMs = deps.now();
    const announceWindow = announceBucket(announceNowMs);
    if (drainedEntries.length > 0) {
      /*
      FNXC:HoldReleasePostLoopBound 2026-11-30-13:41 (RUFU-1207 Step 3):
      The retraction half is a `logEntryOnce` per drained card, so it is bounded by the pass-wide ceiling
      and reports what it refused. A withheld retraction leaves the card's stale wait line on its History
      one pass longer; it does not lose the fact, and the next pass that reaches the card owes the line again.
      */
      const resolvedCap = Math.min(MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS, postLoop.remainingWrites());
      const resolvedRun = await pass.net("post-loop-resolved", () => runPostLoopSlices(
        drainedEntries.slice(0, Math.max(0, resolvedCap)),
        postLoop,
        async (slice) => {
          const resolved = await announceNeverEvaluatedResolved(store, slice, slice.length, announceNowMs);
          postLoop.spendWrites(resolved.announcedCount + resolved.failedCount);
          if (resolved.announcedCount > 0) {
            result.neverEvaluatedResolvedCount = (result.neverEvaluatedResolvedCount ?? 0) + resolved.announcedCount;
          }
          if (resolved.cappedCount > 0 || resolved.failedCount > 0) {
            schedulerLog.warn(
              `Hold-release never-evaluated retraction degraded: announced=${resolved.announcedCount} `
              + `suppressed=${resolved.suppressedCount} failed=${resolved.failedCount} capped=${resolved.cappedCount} `
              + `(cap ${MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS})`,
            );
          }
        },
      ));
      postLoop.withhold("post-loop-resolved", drainedEntries.length - resolvedRun.ran);
    }
    if (breakIndex !== undefined && queue.size > 0) {
      /*
      FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P0):
      The queue selects who may speak, and it excludes the cards it has already been ACCEPTED into this
      window for. That exclusion is the fix and not an optimisation: selecting purely by wait and letting the
      store's dedupe answer refuse them charged a per-pass write slot for every refusal, so on a queue that
      advances by nothing the same head twenty cards consumed the cap on every pass and the cards below them
      received no line in any pass - AC2 defeated by the mechanism written to deliver it. The selection also
      carries the queue position out of its own single walk, replacing an `indexOf` per waiting card
      (quadratic against a 5000-deep bound, recomputed on every truncated pass). The call ceiling below is the
      announce module's hostile-store backstop, not the write cap: rows stay capped at
      `MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS` ACCEPTED writes per pass.
      */
      const notices = queue.waitingToAnnounce(
        NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES,
        announceWindow,
        MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS * NEVER_EVALUATED_ATTEMPT_MULTIPLIER,
        queueAgeExemptIds,
      );
      const announcedCap = Math.min(MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS, postLoop.remainingWrites());
      /*
      FNXC:HoldReleasePostLoopBound 2026-11-30-15:56 (RUFU-1207 Step 3, AC2):
      Sliced, for the reason the naming phase has: the accepted History writes happen inside the announce
      helper, so the allowance had to be re-read between slices rather than once before a fan-out of up to
      twenty awaited writes. `markAnnounced` is called per slice on purpose — RUFU-1064's P0 rule is that
      only ACCEPTED writes mark the window, and marking them as each slice lands is what keeps a slice the
      allowance never reached from being muted for the window by a write that never happened.
      */
      const announceRun = await pass.net("post-loop-wait-lines", () => runPostLoopSlices(
        notices.slice(0, Math.max(0, announcedCap)),
        postLoop,
        async (slice) => {
          const announced = await announceNeverEvaluatedCards(store, slice, slice.length, announceNowMs);
          postLoop.spendWrites(announced.announcedCount + announced.failedCount);
          queue.markAnnounced(announced.acceptedTaskIds, announceWindow);
          if (announced.announcedCount > 0) {
            result.neverEvaluatedAnnouncedCount = (result.neverEvaluatedAnnouncedCount ?? 0) + announced.announcedCount;
          }
          if (announced.cappedCount > 0 || announced.failedCount > 0) {
            schedulerLog.warn(
              `Hold-release never-evaluated announcement degraded: announced=${announced.announcedCount} `
              + `suppressed=${announced.suppressedCount} failed=${announced.failedCount} capped=${announced.cappedCount} `
              + `(cap ${MAX_NEVER_EVALUATED_ANNOUNCEMENTS_PER_PASS})`,
            );
          }
        },
      ));
      postLoop.withhold("post-loop-wait-lines", notices.length - announceRun.ran);
    }
    /*
    FNXC:WipAdmissionPark 2026-11-02-07:10 (RUFU-393):
    Publish this pass's refusals onto the cards themselves. `result.held` already carries one arm verdict per
    refused candidate, so the durable marker is written from the SAME decision the log line reports rather
    than from a second calculation that could disagree with it — the defect class RUFU-372 removed from the
    audit row. Arms outside the closed gate vocabulary (`timer-not-elapsed`, and the `manual` /
    `external-event` pair, which are human waits and not capacity waits) publish nothing, and the refresh
    floor bounds everything else, so a card refused on every pass produces at most four records an hour
    instead of one per pass forever.

    Best-effort by contract: a marker write must never convert an explain-wait record into a sweep failure,
    so a rejection is absorbed by the recorder and the release decision stands untouched. A card that was
    RELEASED is deliberately absent from `result.held` and therefore never parks; its marker, if any, is
    cleared at the move seam.
    */
    const heldTaskById = new Map(allTasks.map((candidate) => [candidate.id, candidate]));
    /*
    FNXC:HoldReleasePostLoopBound 2026-11-30-13:41, corrected 2026-11-30-14:20 (RUFU-1207 Step 3):
    This fan-out was the only post-loop phase with NO bound at all: one awaited `publishWipAdmissionHold`
    per refused candidate, so a pass that refused 200 cards issued 200 writes after its budget had already
    died, and the whole cost printed as `unattributed`. It is now bounded by the post-loop allowance, checked
    PER ITEM, because this is a loop of awaits and can therefore actually observe the bound mid-phase and
    report the tail it refused.

    It is deliberately NOT bounded by a write count, and the correction is measured rather than stylistic:
    an earlier revision capped this fan-out at 100 publishes and RUFU-1064's own acceptance bound went red —
    on a 600-card fixture the queue froze at `fairness-queue=480, fairness-advanced=120` with the same 120
    ids re-evaluated on every pass. The episode this loop writes is not only a badge: it is the input to
    RUFU-558's refusal cooldown (`wipAdmissionReleaseAttemptIsCooling`), so a card whose publish is withheld
    pays the expensive leg — readiness probes, `reserveSlot`, the in-transaction move — again on the next
    pass. A withheld publish therefore re-costs a release attempt; it is not a cadence miss. The release
    DECISION is still never withheld: `result.held` carries the arm verdict, which is what the summary
    prints and the audit row counts, and only the marker waits for a later pass.
    */
    await pass.time("post-loop-publish", async () => {
      let publishIndex = 0;
      for (const heldEntry of result.held) {
        publishIndex += 1;
        /*
        FNXC:HoldReleaseFairnessCoverage 2026-12-07-10:24 (RUFU-1296 Step 3):
        Two tests, both borrowed from `runPostLoopSlices` rather than invented here: the allowance is spent,
        OR the remaining allowance cannot be believed to pay for even one publish. The second is what makes
        this a bound that acts BEFORE the work instead of a report after it — see the note on
        `MAX_POST_LOOP_WRITES_PER_PASS` for the measured overrun this removes.
        */
        if (
          postLoop.expired()
          || postLoop.writesAffordableByAllowance(postLoop.remainingAllowanceMs()) < 1
        ) {
          postLoop.withhold("post-loop-publish", result.held.length - publishIndex + 1);
          break;
        }
        const heldTask = heldTaskById.get(heldEntry.taskId);
        if (!heldTask) continue;
      const facts = capacityFactsByTaskId.get(heldEntry.taskId);
      /*
      FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
      The invariant this loop enforces, in one sentence: a refusal may carry the counts of the gate that
      measured them and no others. `capacityFactsByTaskId` is populated only on the arm that concluded the pool
      had ROOM, so until now it was being stapled to refusals that arm never produced — including the measured
      case, a file-scope-lease refusal published with `occupants: 3, limit: 10` beside it, numbers that
      disprove the label they travelled under.

      The pool triple is therefore passed through whenever this pass measured one, and the ONE writer refuses
      it for any named-gate refusal — the ownership rule is core's `wipAdmissionCountsAreOwn`, asked at the
      store boundary rather than here, so a publish site added later cannot re-invent the conflation and a
      measurement is never discarded before the writer's own label rule has seen it (RUFU-942). What
      this loop does attach for a named gate is that gate's OWN holder set, when the refusing branch could name
      one; see `WipReservationRefusal` for why no counts travel from the seam even from the gate that holds them.
      An unnamed `move-rejected-or-no-slot` keeps the pool facts, because on that path the sweep's own capacity
      measurement genuinely is the relevant observation.
      */
        const refusalGate = wipRefusalGateFromHeldReason(heldEntry.reason);
        const refusal = refusalGate ? refusalVerdictsByTaskId.get(heldEntry.taskId) : undefined;
        /*
        FNXC:HoldReleaseFairnessCoverage 2026-12-07-10:24 (RUFU-1296 Step 3):
        Timed on the budget's OWN clock and folded into the carried estimate, exactly as `runPostLoopSlices`
        does for the other four phases. Without this the estimator stays blind for the one phase the field
        measurement names as the whole overrun, and `writesAffordableByAllowance` answers `Infinity` forever.
        */
        const publishStartedMs = postLoop.now();
        await publishWipAdmissionHold(store, heldTask, {
          fromColumn: heldTask.column,
          toColumn: targetByTaskId.get(heldEntry.taskId) ?? "none",
          heldReason: heldEntry.reason,
          // Pass what this pass measured; `publishWipAdmissionHold` decides what the verdict may keep.
          ...(facts ? { poolId: facts.poolId, occupants: facts.occupants, limit: facts.limit } : {}),
          ...(refusal?.holders !== undefined ? { heldBy: refusal.holders } : {}),
          /*
          FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
          Cache reads the pass already holds — no new listTasks, listAgents, or IR resolution. The
          capacity facts for the audit row come from these prefetched inputs, never from a fresh
          board walk (RUFU-807 owns sweep cost). Where the snapshot does not carry maxConcurrent,
          leave settings absent — the classifier then cannot name the maxConcurrent gate, which is
          an honest absence, not a defect.
          */
          ...(cachedWorkflowIr(heldEntry.taskId) !== undefined
            ? { ir: cachedWorkflowIr(heldEntry.taskId) }
            : {}),
          ...(pass.settings?.maxConcurrent !== undefined
            ? { settings: { maxConcurrent: pass.settings.maxConcurrent } }
            : {}),
        }, deps.now());
        postLoop.observeSliceCost(postLoop.now() - publishStartedMs, 1);
        postLoop.spendWrites(1);
      }
      /*
      FNXC:HoldReleaseUntracedRefusal 2026-12-13-14:44 (RUFU-1130 Step 2):
      Drain the two structural-arm narrations the candidate loop collected, inside the publish phase and
      under the SAME allowance the publish fan-out uses: per item, the write starts only when the remaining
      allowance can be believed to pay for it (the RUFU-1296 bound, not a report after the fact), and every
      started write charges `spendWrites(1)` and teaches the carried estimate its cost. No new phase name
      is introduced — `POST_LOOP_PHASES` is a closed set asserted by the bound tests, and the narration is
      a card-annotation write in the publish phase, so its withheld count rides the same phase key.
      A pass whose allowance is exhausted writes zero narration lines and returns its verdicts intact; the
      next pass owes the line again, deduped by `announceHoldNotReleased`'s window key.
      */
      let narrationIndex = 0;
      for (const narration of pendingReleaseNarrations) {
        narrationIndex += 1;
        if (
          postLoop.expired()
          || postLoop.remainingWrites() <= 0
          || postLoop.writesAffordableByAllowance(postLoop.remainingAllowanceMs()) < 1
        ) {
          postLoop.withhold("post-loop-publish", pendingReleaseNarrations.length - narrationIndex + 1);
          break;
        }
        const narrationStartedMs = postLoop.now();
        await announceHoldNotReleased(store, { id: narration.taskId }, narration.observation, deps.now());
        postLoop.observeSliceCost(postLoop.now() - narrationStartedMs, 1);
        postLoop.spendWrites(1);
      }
    });
    result.postLoopWriteCount = postLoop.writeCount();
    result.postLoopAllowanceMs = postLoop.allowanceMs;
    if (postLoop.withheldCount() > 0) {
      result.postLoopWithheldCount = postLoop.withheldCount();
      result.postLoopWithheldByPhase = postLoop.withheldByPhase();
    }

    const sweepMs = deps.now() - sweepStartedMs;
    const longestHeldMs = result.held.reduce((max, held) => Math.max(max, deps.now() - (heldSince.get(held.taskId)?.sinceMs ?? deps.now())), 0);
    const evaluateMs = Math.max(0, sweepMs - prefetchMs - irResolveMs);
    /*
    FNXC:HoldReleaseAttribution 2026-09-09-21:15 (RUFU-209):
    `evaluate` was the sweep's largest phase (field evidence: the residual alone sampled at
    2012-8928 ms while whole sweeps ran 2132-10327 ms, 71 of 76 over the 2000 ms warn threshold)
    and had zero structure, so an operator could not tell which sub-phase to cut. These buckets are
    the answer: each is non-overlapping (a net has its nested leaves subtracted), and `unattributed`
    is the honest residual so the phase list always reconciles with `evaluate` rather than silently
    hiding a slice of it.
    */
    const rotationField = (): string => (result.rotatedDeferredCount ? `, rotated-deferred=${result.rotatedDeferredCount}` : "");
    /*
    FNXC:HoldReleaseArmedPriority 2026-11-21-04:20 (RUFU-807 Step 2):
    Its OWN field, outside the reconciling parenthesis, and never folded into `rotated-deferred`: that
    field's identity with the previous pass's `unevaluatedCount` is an asserted contract
    (hold-release-sweep-budget-fit.test.ts), and an armed card pulled out of the non-armed tail breaks the
    sum whenever a truncated tail holds both kinds. Printed only when non-zero so a board with no armed
    card keeps the byte-identical pre-RUFU-807 line.
    */
    const armedField = (): string => (result.armedPriorityCount ? `, armed-first=${result.armedPriorityCount}` : "");
    /*
    FNXC:HoldReleaseArmedPriority 2026-11-21-06:35 (RUFU-807 Step 3):
    The two truncation fields, printed only when non-zero and outside the reconciling parenthesis, in the
    style of `armed-first` and `rotated-deferred`. Together with `budget-truncated unevaluated=N` they turn
    the one number that has been on every pass for 14 hours into a diagnosable statement:
    `unevaluated` says how many were skipped, `starved-armed` says how many of them had an armed release
    waiting on that skip, and `oldest-deferred` says how long the lane's deepest card has been behind the
    break — a tail whose oldest member is 2 days old is not a long lane, it is a card the rotation never
    reaches. The lever those three point at is the cost the `slot-detail=` group already names (the
    2026-11-14 line reads `slot:residual=12665ms`), never the budget constant itself.
    */
    const starvedField = (): string => (result.starvedArmedCount ? `, starved-armed=${result.starvedArmedCount}` : "");
    const oldestDeferredField = (): string =>
      (result.oldestDeferredAgeMs ? `, oldest-deferred=${result.oldestDeferredAgeMs}ms` : "");
    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 2, AC2/AC3):
    The four fairness numbers, each its OWN field, outside the reconciling parenthesis and outside
    `rotated-deferred`, in the style RUFU-807 set with `armed-first` / `starved-armed`. `rotated-deferred`
    keeps its asserted identity with the previous pass's `unevaluatedCount`
    (hold-release-sweep-budget-fit.test.ts) untouched - these fields describe the QUEUE and what the pass
    did to it, which is a different quantity, and folding them in would break that contract on any board
    where the truncated tail holds both a served card and a never-admitted one.

    - `fairness-queue` how many cards stand in the queue waiting for a turn;
    - `fairness-advanced` how many of them this pass EXAMINED. This one prints zero on a truncated pass
      instead of going absent: RUFU-1064's hole was that a pass which evaluated nobody and a pass that
      advanced the queue by fifty printed the same `rotated-deferred=500`, and a field that disappears on
      a zero cannot carry the news that zero is the news;
    - `fairness-dropped` ids the queue's memory ceiling refused to admit - the count the replaced
      `.slice(0, MAX_ROTATED_DEFERRED_IDS)` threw away, which is also the precondition under which the
      pass bound stops holding, so its absence from a truncated pass is what makes `fairness-advanced`
      small by measurement rather than by assertion;
    - `never-evaluated-announced` / `never-evaluated-resolved` how many History lines this pass wrote for a
      card that has stood behind the horizon since this process started, and how many it retracted.
    */
    const fairnessQueueField = (): string => (result.fairnessQueueCount ? `, fairness-queue=${result.fairnessQueueCount}` : "");
    const fairnessAdvancedField = (): string =>
      (result.budgetTruncated || result.fairnessAdvancedCount ? `, fairness-advanced=${result.fairnessAdvancedCount ?? 0}` : "");
    const fairnessDroppedField = (): string => (result.fairnessDroppedCount ? `, fairness-dropped=${result.fairnessDroppedCount}` : "");
    const neverEvaluatedField = (): string =>
      (result.neverEvaluatedAnnouncedCount ? `, never-evaluated-announced=${result.neverEvaluatedAnnouncedCount}` : "");
    const neverEvaluatedResolvedField = (): string =>
      (result.neverEvaluatedResolvedCount ? `, never-evaluated-resolved=${result.neverEvaluatedResolvedCount}` : "");
    /*
    FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
    Its OWN field, printed only when non-zero, outside the reconciling parenthesis — the same shape
    `armed-first` and `starved-armed` use. `held=(\d+)` and `released=(\d+)` are asserted anchors in
    `hold-release-sweep-budget-fit.test.ts`; `store-degraded=` shares no substring with either.

    FNXC:StoreTransportFailure 2026-12-14-01:52 (RUFU-1196 Code Review):
    This field reads the LOCAL closures, not `result.storeDegradedCount`: the result fields are only
    assigned by `withStoreDropFields` at the RETURN, which runs AFTER this summary has already been
    built and logged, so reading them made the field dead code that could never print. The local
    `storeDegradedCount` is incremented in the candidate catch and the pass-level catch before this
    line is reached on the non-abort path, which is the count the summary is supposed to carry.
    */
    const storeDropField = (): string =>
      (storeDegradedCount > 0 ? `, store-degraded=${storeDegradedCount}` : "");
    const summary = `Hold-release sweep: project=${projectKey}: ${sweepMs}ms (prefetch ${prefetchMs}ms, ir-resolve ${irResolveMs}ms, evaluate ${evaluateMs}ms over ${allTasks.length} tasks${phasesSummary(evaluateMs)})${slotFields()}${prefetchFields()}${armedField()}${starvedField()}${oldestDeferredField()}${rotationField()}${fairnessQueueField()}${fairnessAdvancedField()}${fairnessDroppedField()}${neverEvaluatedField()}${neverEvaluatedResolvedField()}${storeDropField()}, released=${result.released.length}, held=${result.held.length}`
      + (result.budgetTruncated ? `, budget-truncated unevaluated=${result.unevaluatedCount ?? 0}` : "")
      + (sweepMs > totalWindowMs ? `, budgetOverrunMs=${sweepMs - totalWindowMs}` : "")
      + `, reads(settings=${counters.settings}, tasks=${counters.tasks}, batchSelections=${counters.batchSelections}, selections=${counters.selections}, definitions=${counters.definitions}, handoffMarkers=${counters.handoffMarkers}, prompts=${counters.prompts}, workItems=${counters.workItems}, evalSettings=${counters.evalSettings})`
      + `, examined=${result.evaluatedCount ?? 0}, scanned=${allTasks.length}, heldCandidates=${counters.heldCandidates}`
      /*
      FNXC:HoldReleasePostLoopBound 2026-11-30-14:05 (RUFU-1207 Step 3):
      What the post-loop bound let the pass do, printed on every full-summary pass rather than only when it
      bit, because "the phase wrote nothing this pass" is a fact only a printed zero can carry — the same
      reason RUFU-1064 prints `fairness-advanced=0` instead of omitting it. The field is named `skipped`,
      NOT `withheld`: `held=(\d+)` is an asserted anchor in `hold-release-sweep-budget-fit.test.ts` and the
      substring of `withheld=` would have let that regex capture the post-loop count as the held count.
      */
      + `, post-loop-writes=${postLoop.writeCount()}, post-loop-skipped=${postLoop.withheldCount()}`
      + (postLoop.withheldCount() > 0 ? ` (${Object.entries(postLoop.withheldByPhase()).map(([phase, count]) => `${phase}=${count}`).join(" ")})` : "")
      + (longestHeldMs > 0 ? `, longest held ${longestHeldMs}ms` : "");
    if (result.budgetTruncated) schedulerLog.warn(summary);
    else if (sweepMs >= SLOW_SWEEP_WARN_MS) schedulerLog.warn(`${summary} — sweep exceeded ${SLOW_SWEEP_WARN_MS}ms and is itself the delay`);
    else if (result.released.length > 0) schedulerLog.log(summary); else schedulerLog.debug(summary);
    /*
    FNXC:HoldReleasePassAudit 2026-11-30-14:05 (RUFU-1207 Step 2):
    The durable twin of the line above, written only when the pass was NOT fine — it truncated, or it blew
    its budget — so a healthy board emits nothing and the row means "this pass needs reading" rather than
    "a pass ran". Emitted AFTER the journal line on purpose: the log line is free and the row is deduped,
    so nothing here can delay a release, and an operator reading the journal and an operator querying the
    store see the same numbers because both are built from the same locals.
    */
    if (result.budgetTruncated || sweepMs > totalWindowMs) {
      recordHoldReleasePassAudit(store, projectKey, deps.now(), {
        phaseMs: Object.fromEntries([...pass.phases].map(([name, ms]) => [name, Math.max(0, ms)])),
        prefetchMs,
        irResolveMs,
        evaluateMs,
        unattributedMs: Math.max(0, evaluateMs - [...PHASE_ORDER].reduce((sum, name) => sum + Math.max(0, pass.phases.get(name) ?? 0), 0)),
        sweepMs,
        budgetMs,
        budgetOverrunMs: Math.max(0, sweepMs - totalWindowMs),
        budgetTruncated: result.budgetTruncated === true,
        prefetchChildrenMs: Object.fromEntries([...pass.prefetchChildren].map(([name, ms]) => [name, Math.max(0, ms)])),
        unevaluatedCount: result.unevaluatedCount ?? 0,
        scannedCount: allTasks.length,
        heldCandidateCount: counters.heldCandidates,
        evaluatedCount: result.evaluatedCount ?? 0,
        armedFirstCount: result.armedPriorityCount ?? 0,
        rotatedDeferredCount: result.rotatedDeferredCount ?? 0,
        fairnessQueueCount: result.fairnessQueueCount ?? 0,
        fairnessAdvancedCount: result.fairnessAdvancedCount ?? 0,
        fairnessDroppedCount: result.fairnessDroppedCount ?? 0,
        starvedArmedCount: result.starvedArmedCount ?? 0,
        neverEvaluatedAnnouncedCount: result.neverEvaluatedAnnouncedCount ?? 0,
        neverEvaluatedResolvedCount: result.neverEvaluatedResolvedCount ?? 0,
        releasedCount: result.released.length,
        heldCount: result.held.length,
        boardReadCount: counters.tasks,
        postLoopAllowanceMs: postLoop.allowanceMs,
        postLoopWriteCount: postLoop.writeCount(),
        postLoopWithheldCount: postLoop.withheldCount(),
        ...(postLoop.withheldCount() > 0 ? { postLoopWithheldByPhase: postLoop.withheldByPhase() } : {}),
      });
    }
    const stillHeld = new Set(result.held.map((held) => held.taskId));
    for (const taskId of [...heldSince.keys()]) if (evaluatedTaskIds.has(taskId) && !stillHeld.has(taskId)) heldSince.delete(taskId);
    return withStoreDropFields(result, storeDegradedCount, firstDropToken);
  }
  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
  The pass-level arm. A drop that lands OUTSIDE a candidate (the settings read that sets the post-loop bound,
  a prefetch, a post-loop announcement) still aborts everything after it, so this arm converts the abort into
  the partial result the pass had already earned. The ordering fact this exists over: `scheduler.ts` dispatches
  `for (const taskId of result.released)` AFTER its single `catch` that prints
  "Hold/release sweep failed:", so a throw here discards already-committed releases and the card waits a
  full poll for nothing. A non-transport error is rethrown untouched — the scheduler still sees a real sweep
  failure, because absorbing a lock timeout or a programming fault would hide the holder being hunted.
  */
  catch (passError) {
    const drop = reportStoreDrop({
      store,
      lane: "hold-release",
      error: passError,
      elapsedInPassMs: deps.now() - sweepStartedMs,
    });
    if (!drop.isTransport) throw passError;
    storeDegradedCount += 1;
    if (firstDropToken === null) firstDropToken = drop.dropToken ?? "unknown";
    const committed = passResult?.released.length ?? 0;
    schedulerLog.warn(
      `[hold-release] pass aborted by a store transport drop `
      + `(${drop.dropToken ?? "unknown"}/${drop.syscall ?? "unknown"}, burst ${drop.dropBurstCount}) `
      + `with ${committed} committed release(s); returning the partial result so those releases are still dispatched this tick`,
    );
    return withStoreDropFields(passResult ?? { released: [], held: [] }, storeDegradedCount, firstDropToken);
  } finally {
    inFlightSweepProjects.delete(projectKey);
  }
}

/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
The two drop fields ride the result only when non-zero, in the RUFU-807/RUFU-1064 style: a sweep that saw no
drop returns the byte-identical object it always did, so every existing assertion over `HoldReleaseResult`
stays a real test of the old contract rather than a test of my addition.
*/
function withStoreDropFields(
  result: HoldReleaseResult,
  storeDegradedCount: number,
  firstDropToken: string | null,
): HoldReleaseResult {
  if (storeDegradedCount <= 0) return result;
  return {
    ...result,
    storeDegradedCount,
    ...(firstDropToken ? { storeDropToken: firstDropToken } : {}),
  };
}
/*
FNXC:LifecycleColumnCensus 2026-11-06-14:05 (RUFU-546 — census dispositions; both remaining
literals here are floors no board vocabulary can supply, not missed conversions):

DELIBERATE-LITERAL (`sourceColumn === "todo" || sourceColumn === "triage"`, the `!source` arm): reached
only when `findColumn(ir, sourceColumn)` finds NO column declaration — a legacy v1 IR, or a card
stranded on an id its workflow no longer declares (RUFU-174). Nothing is resolvable in that state, so
the legacy pre-implementation ids are the whole vocabulary; the pair mirrors the degraded set of the
dashboard-side `isPreImplementationColumnRole`, which asks this same question on the other side of the
wire.

DELIBERATE-LITERAL (`|| sourceColumn === "todo"` on the resolved-flags return): the WIP-ADMISSION
floor. A board that traited its implementation lane (`countsTowardWip`) while leaving `todo` with no
lifecycle traits resolves to an all-false flag set here, so the trait-only answer is "not a first
admission" — and BOTH callers then take the plain `moveTask` branch (cli `task.ts` move,
dashboard `register-task-workflow-routes` move route), skipping the worktree allocation, the
lease / running-session / WIP-cap checks and the Plan-Premise Release Gate that only `admitTaskToWip`
performs. The literal therefore answers "this crossing still needs admitting" for a board that never
declared the lane's role; deleting it would silently widen the un-admitted path instead of consulting
the board. Where the board DOES declare a role, the trait read above is the authority.
*/
export function isFirstPlanningToWipAdmission(ir: WorkflowIr, sourceColumn: string, targetColumn: string): boolean {
  const source = findColumn(ir, sourceColumn);
  const target = findColumn(ir, targetColumn);
  if (!target || resolveColumnFlags(target).countsTowardWip !== true) return false;
  if (!source) return sourceColumn === "todo" || sourceColumn === "triage";
  const flags = resolveColumnFlags(source);
  return flags.hold === true || flags.intake === true || sourceColumn === "todo";
}

/*
FNXC:PlanPremises 2026-09-16-03:20:
RUFU-246 turned this single-shot replan into the escalation ladder's single choke point. Every
stale/invalid-contract premise refusal from any release door funnels through here under the task
lock: the re-check runs against the LIVE row, the durable episode (sourceMetadata.planPremiseRejection)
is advanced, and the patch follows the ladder — refusal 1 records the episode and stays held, refusal
2 sets needs-replan, refusal 3 parks failed with the exhaustion sentinel. An outcome race (re-check
came back satisfied/unavailable/other) still writes nothing and reports the race to the door.
*/
/*
FNXC:PlanPremises 2026-11-25-15:20 (RUFU-894):
A publication that wrote nothing has THREE causes, and until now the caller could not tell them apart
because all three returned the same sentinel `unavailable` check whose detail said "lost its
source-column race". That one sentence made a real contract refusal read as a race: a card whose prompt
holds a prose premise line was answered with a retryable race sentence while the only thing that could
move it was editing line N. The cause is now a discriminated value the doors must consume, and each arm
names the class it actually measured:
- `moved-or-paused`: the refusal the door measured is real; only the episode write was withheld because
  the row moved or an operator took the card. The door keeps naming `plan-premise-invalid` / `-stale`
  with the MEASURED detail.
- `already-parked`: the terminal park landed between the door's candidate read and this lock, so the
  honest class is the existing `plan-premise-exhausted` - an operator action, not a retry.
- `source-race`: the row was re-evaluated under the lock and now says something DIFFERENT, which is the
  only situation where `source-changed` is a promise the wire can keep.
No new rejection code and no new episode semantics: every value maps onto a code that already exists.
*/
export type PremiseReplanNoWrite = "source-race" | "moved-or-paused" | "already-parked";

/** What one premise publication measured, whether it wrote, and - when it wrote nothing - why. */
export interface PlanPremisePublication {
  check: PlanPremiseCheckResult;
  escalation: PlanPremiseEscalation | null;
  noWrite: PremiseReplanNoWrite | null;
}

/** The two refusal classes a release door can measure on the row it is releasing. */
export type MeasuredPremiseRefusal = Extract<PlanPremiseCheckResult, { outcome: "stale" | "invalid-contract" }>;

/**
 * Decide what a release door may tell the operator about a premise refusal, given why the publication
 * that was supposed to record it did or did not write.
 *
 * `measured` is the refusal the door itself computed on the row it was releasing (typed to the two
 * refusal classes, because a door only calls this after measuring one of them); `published.check` is
 * the verdict taken under the publication lock. The rule is that a refusal never borrows a race word:
 * only a re-evaluation that DISAGREES with the door (a genuine drift) may answer `source-changed`, and
 * a card that is already parked answers with the exhaustion code that names its own remedy.
 */
export function disposePremisePublication(
  published: Pick<PlanPremisePublication, "check" | "noWrite">,
  measured: MeasuredPremiseRefusal,
  raceDetail: string,
): PremiseRecheckDisposition {
  if (published.noWrite === "already-parked") {
    return { action: "refuse", rejection: "plan-premise-exhausted", detail: measured.detail };
  }
  if (published.noWrite === "moved-or-paused") return disposePremiseRecheck(measured, raceDetail);
  return disposePremiseRecheck(published.check, raceDetail);
}

async function publishPremiseReplan(
  store: TaskStore,
  taskId: string,
  expectedColumn: string,
  expected: "stale" | "invalid-contract",
  door: { planReviewNodeId: string },
): Promise<PlanPremisePublication> {
  /*
  FNXC:PlanPremises 2026-11-25-15:20 (RUFU-894):
  This sentinel is what a caller sees only when the atomic transaction never ran at all - a store that
  refused the transaction, which is a probe that did not answer, so `unavailable` is the honest outcome.
  It is no longer reachable for the three no-write arms: each of those stamps `noWrite`, and
  `disposePremisePublication` reads that instead of this detail. Do not route a refusal through here -
  an arm that has a class must name its class.
  */
  let final: PlanPremisePublication = {
    check: { outcome: "unavailable", detail: "Plan premise publication did not run", promptFingerprint: "", premiseViolations: [] },
    escalation: null,
    noWrite: null,
  };
  let episode: PlanPremiseRejectionEpisode | null = null;
  let parkedNow = false;
  await store.updateTaskAtomic(taskId, async (live) => {
    if (live.column !== expectedColumn || live.paused === true || live.userPaused === true) {
      final = { ...final, noWrite: "moved-or-paused" };
      return null;
    }
    /*
    FNXC:PlanPremises 2026-09-16-04:08:
    RUFU-246 refuse-to-touch: once the live row carries a terminal premise park, this publisher
    writes NOTHING at all — the episode, sentinel error, and failed status stay exactly as parked.
    Release doors short-circuit parked cards before reaching here; this guard closes the race where
    the park lands between a door's candidate read and this lock.
    */
    if (isPlanPremiseParkTerminal(live)) {
      final = { ...final, noWrite: "already-parked" };
      return null;
    }
    /*
    FNXC:PlanPremises 2026-09-16-04:08:
    RUFU-246 removes the synthetic fast-lane "satisfied" verdict: Fast cards evaluate their premises
    for real, so the door and this under-lock re-check can no longer disagree on a fast card — a
    disagreement there reported a permanent source-changed race and stalled escalation forever.
    */
    const checked: PlanPremiseCheckResult = await checkPlanPremises(store, live);
    final = { check: checked, escalation: null, noWrite: "source-race" };
    if (checked.outcome !== expected) return null;
    const step = advancePlanPremiseRejectionEpisode(live, { planReviewNodeId: door.planReviewNodeId, check: checked });
    final = { check: checked, escalation: step.escalation, noWrite: null };
    episode = step.episode;
    const sourceMetadataPatch = { [PLAN_PREMISE_REJECTION_METADATA_KEY]: step.episode };
    if (step.escalation === "park") {
      parkedNow = true;
      return { status: "failed", error: buildPlanPremiseExhaustedError(checked.detail), recoveryRetryCount: null, nextRecoveryAt: null, sourceMetadataPatch };
    }
    if (step.escalation === "replan") {
      return { status: "needs-replan", error: null, sourceMetadataPatch };
    }
    return { sourceMetadataPatch };
  });
  const { check } = final;
  // Re-widen past control-flow analysis: `episode` is assigned inside the transaction closure.
  const refusalEpisode = episode as PlanPremiseRejectionEpisode | null;
  /*
  FNXC:PlanPremises 2026-09-16-03:36:
  RUFU-246 — one action-keyed History entry per action+detail: `logEntryOnce` dedupes on the
  refusal detail's hash over a wide window, so the whole hold→replan→park walk over one unchanged
  rejection (and every sticky-park re-refusal) writes a single entry instead of one line per gate
  poll. The planner-facing detail rides the durable episode, never this log. Stores without the
  once-seam keep the historical single-message shape.
  */
  if (refusalEpisode && (check.outcome === "stale" || check.outcome === "invalid-contract")) {
    const logOnce = (store as Partial<TaskStore>).logEntryOnce;
    if (typeof logOnce === "function") {
      await logOnce.call(store, taskId, {
        action: TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION,
        outcome: check.detail,
        dedupeKey: `plan-premise-refusal:${refusalEpisode.detailHash}`,
        windowMs: PLAN_PREMISE_REFUSAL_LOG_WINDOW_MS,
      }).catch(() => undefined);
    } else {
      await store.logEntry(taskId, `${TRIAGE_PLAN_PREMISE_REJECTED_REPLAN_LOG_ACTION}: ${check.detail}`).catch(() => undefined);
    }
  }
  /*
  FNXC:PlanPremises 2026-09-16-04:08:
  RUFU-246 — the FRESH park transition is the one audit-worthy moment of an episode: refusals 1/2
  stay quiet (History and the durable episode carry them), but a card that now sits failed until an
  operator acts records exactly one `task:plan-premise-parked` row with ids/counts/fixed enums only.
  Bounded best-effort so a hostile audit sink can never gate or delay the park itself.
  */
  if (parkedNow) {
    void emitBoundedRunAudit(store, {
      taskId,
      agentId: "scheduler",
      runId: `hold-release:${taskId}`,
      domain: "database",
      mutationType: "task:plan-premise-parked",
      target: taskId,
      metadata: {
        taskId,
        refusalCount: refusalEpisode?.refusalCount ?? 0,
        escalation: "park",
        reason: "plan-premise-exhausted",
        source: "hold-release.premise",
      },
    }, { log: schedulerLog });
  }
  return final;
}

/*
FNXC:PlanPremises 2026-09-27-03:05:
STAS-282 — `premise-invalidated-by-delivery` RELEASES. The assumed facts were destroyed by commits
this card itself produced, which is the ordinary shape of work that removed a flag or renamed a module
its plan had assumed stable. Refusing such a card parks finished work behind a gate no executor can
satisfy — the premise is self-refuting, so it cannot be made true again on any tree that carries the
delivery — and replanning it would dispatch a second implementation of work that already exists. The
door therefore records the evidence once and lets the release proceed. The dedupe key carries the
prompt fingerprint and the evaluated commit, so a re-plan or a new commit re-reports while repeated
polls of the same verdict stay one History line. This path never touches the refusal episode, never
sets `needs-replan`, and never parks: the ladder is for plans that are wrong, not for plans that came
true. The card's `premise-invalidated` document carries the same facts in readable form.
*/
const PLAN_PREMISE_EVIDENCE_DOCUMENT_KEY = "premise-invalidated";

async function recordDeliveryInvalidatedPremises(
  store: TaskStore,
  taskId: string,
  check: Extract<PlanPremiseCheckResult, { outcome: "premise-invalidated-by-delivery" }>,
): Promise<void> {
  const dedupeKey = `plan-premise-delivery-invalidated:${createHash("sha256").update(`${check.promptFingerprint}|${check.detail}`).digest("hex")}`;
  const logOnce = (store as Partial<TaskStore>).logEntryOnce;
  if (typeof logOnce === "function") {
    await logOnce.call(store, taskId, {
      action: TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION,
      outcome: check.detail,
      dedupeKey,
      windowMs: PLAN_PREMISE_REFUSAL_LOG_WINDOW_MS,
    }).catch(() => undefined);
  } else {
    await store.logEntry(taskId, `${TRIAGE_PLAN_PREMISE_INVALIDATED_BY_DELIVERY_LOG_ACTION}: ${check.detail}`).catch(() => undefined);
  }
  await recordPremiseEvidenceDocument(store, taskId, check);
}

/*
FNXC:PlanPremiseDisposition 2026-11-18-05:58 (RUFU-727 Step 3):
The sentence a door may print when the newest premise evaluation says the card's own delivery consumed
the plan's facts, the move is already lost, and NOTHING else blocks. It is a deferral, not a refusal:
the next pass evaluates the same delivery verdict at the pre-move door and releases, so it names that
action instead of inventing a race. The evidence half lives on the History entry and the
`premise-invalidated` document; this is the operator-facing "what now".
*/
export function deliveryInvalidatedDeferralDetail(check: Extract<PlanPremiseCheckResult, { outcome: "premise-invalidated-by-delivery" }>): string {
  return `Plan premises were consumed by this card's own delivery, so they refuse nothing: ${check.detail} — the release will proceed on the next attempt; if it does not, amend the PLAN (never the delivered code) or Retry to re-derive.`;
}

/*
FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
The one History sentence a foreign-delivery refusal announces: it names the card(s) whose delivery
consumed the assumed fact and says plainly that this card's plan is not at fault and will not be
re-planned for it. This replaces the old "the refusal is the announcement" shape — RUFU-718 measured
that a refusal carrying no reason reaches the operator as nothing actionable. Written through the
durable once-seam (`logEntryOnce`, `logEntry` fallback) so a held card replayed by every sweep tick
announces once per refusal episode, never one line per poll. This is the ONLY History writer for this
sentence: no task document and no audit row of its own — the premise is explained in one place.
*/
export const TRIAGE_PLAN_PREMISE_FOREIGN_DELIVERY_LOG_ACTION = "Plan premise consumed by another card's delivery";

async function announceForeignPremiseDelivery(
  store: TaskStore,
  taskId: string,
  check: Extract<PlanPremiseCheckResult, { outcome: "premise-invalidated-by-foreign-delivery" }>,
): Promise<void> {
  const dedupeKey = `plan-premise-foreign-delivery:${createHash("sha256").update(`${check.promptFingerprint}|${check.detail}`).digest("hex")}`;
  const logOnce = (store as Partial<TaskStore>).logEntryOnce;
  if (typeof logOnce === "function") {
    await logOnce.call(store, taskId, {
      action: TRIAGE_PLAN_PREMISE_FOREIGN_DELIVERY_LOG_ACTION,
      outcome: check.detail,
      dedupeKey,
      windowMs: PLAN_PREMISE_REFUSAL_LOG_WINDOW_MS,
    }).catch(() => undefined);
  } else {
    await store.logEntry(taskId, `${TRIAGE_PLAN_PREMISE_FOREIGN_DELIVERY_LOG_ACTION}: ${check.detail}`).catch(() => undefined);
  }
}

/*
FNXC:PlanPremises 2026-09-27-03:30:
The card's `premise-invalidated` document is the readable half of the same evidence: the operator who
has to amend the plan needs the premise JSON, the commit that consumed it, and the instruction that the
PLAN changes rather than the delivered code (deleting delivered content to satisfy a stale assumption
would un-ship the card — the trap this verdict exists to prevent). The History entry above is the
mandatory record, so identical bytes are skipped (a repeated door pass adds no revision) and a document
that cannot be written is reported to the scheduler log instead of un-authorising the release.
*/
async function recordPremiseEvidenceDocument(
  store: TaskStore,
  taskId: string,
  check: Extract<PlanPremiseCheckResult, { outcome: "premise-invalidated-by-delivery" }>,
): Promise<void> {
  const content = [
    `# Plan premises invalidated by \`${taskId}\`'s own delivery`,
    "",
    `Verdict: \`${check.outcome}\`. Release is not refused and the card was not re-planned: the`,
    "assumption was destroyed by the very commits that satisfy the card, so the disagreement is fixed by",
    "amending the PLAN — never by deleting delivered content to make an old assumption true again.",
    "",
    check.detail,
    "",
    ...check.premiseViolations.map((violation) => `- \`${JSON.stringify(violation.premise)}\`: ${violation.reason}`),
    "",
    `Prompt fingerprint: \`${check.promptFingerprint}\``,
  ].join("\n");
  try {
    const existing = await store.getTaskDocument(taskId, PLAN_PREMISE_EVIDENCE_DOCUMENT_KEY);
    if (existing?.content === content) return;
    await store.upsertTaskDocument(taskId, {
      key: PLAN_PREMISE_EVIDENCE_DOCUMENT_KEY,
      content,
      author: "engine:plan-premises",
    });
  } catch (error) {
    schedulerLog.warn(`plan premise evidence document for ${taskId} could not be written: ${String(error)}`);
  }
}

/*
FNXC:PlanPremises 2026-09-13-04:01:
Every first planning/hold-to-WIP public admission uses this release authority. Premises are checked before reservation and again from the live row inside moveTaskIf; stale contracts re-enter the existing needs-replan loop without allocating a worktree or creating validation state.
*/
export async function admitTaskToWip(
  store: TaskStore,
  deps: HoldReleaseDeps,
  task: Task,
  target: string,
  ir: WorkflowIr,
  options: {
    expectedColumn?: string;
    moveSource?: "scheduler" | "user";
    workflowMoveSource?: string;
    preserveProgress?: boolean;
  } = {},
): Promise<WipAdmissionResult> {
  return issueRelease(store, deps, task, target, ir, options);
}

/**
 * Issue a single release move (`moveSource: "scheduler"`). For releases into a
 * processing (capacity) column the reservation-first ordering (KTD-10) reserves
 * worktree + semaphore before the move and releases the reservation if the move
 * rejects on capacity. Its classified result lets explicit callers retain a
 * planning-gate refusal that is discovered from the locked live task.
 */
async function issueRelease(
  store: TaskStore,
  deps: HoldReleaseDeps,
  task: Task,
  target: string,
  ir: WorkflowIr,
  options: {
    expectedColumn?: string;
    moveSource?: "scheduler" | "user";
    workflowMoveSource?: string;
    preserveProgress?: boolean;
    pass?: HoldReleasePass;
    readinessAlreadyVerified?: boolean;
  } = {},
): Promise<IssueReleaseResult> {
  /*
  FNXC:PlanPremises 2026-09-16-04:08:
  RUFU-246 — the terminal premise park is honored at this single choke point: the scheduler sweep,
  the automatic admission in admitTaskToWip, operator promoteHeldTask, and event release all funnel
  through here. A parked card is refused BEFORE any PROMPT.md read, premise evaluation, capacity
  reservation, status write, log append, or audit row. The park is durable by design — only an
  operator Retry/Reset, which clears the refusal episode, lifts it.
  */
  if (isPlanPremiseParkTerminal(task)) {
    return { released: false, rejection: "plan-premise-exhausted", detail: task.error ?? undefined };
  }
  const targetColumn = findColumn(ir, target);
  const targetIsProcessing = targetColumn ? resolveColumnFlags(targetColumn).countsTowardWip === true : false;
  /*
  FNXC:PlanPremises 2026-09-16-03:20: RUFU-246 — the pre-release plan-review node identity is part
  of the refusal-episode signature, resolved once per release from the same IR the door acts on.
  */
  const planReviewNodeId = resolvePreReleasePlanReviewNode(ir)?.id ?? "";

  /*
  FNXC:WorkflowScheduling 2026-08-29-00:24:
  FN-245 removes the operator force-promote override and its `allowUnplanned`
  waiver. Every release surface funnels through this choke point, so an
  unplanned or approval-held card is refused before it can enter a processing
  column; no caller can bypass either gate.

  FNXC:HoldReleaseAttribution 2026-09-09-21:15 (RUFU-209):
  The background sweep already ran `evaluateCapacityHoldReadiness` on this exact
  snapshot task immediately before calling here (and `continue`d when it was not
  releasable), so re-running it here evaluated the SAME task a second time and
  re-read its PROMPT.md. `readinessAlreadyVerified` suppresses only that
  automatic-path duplicate; the under-lock `moveTaskIf` predicate still
  re-checks the LIVE row, so a replan/approval that lands mid-release is still
  refused. Operator/event surfaces pass no `readinessAlreadyVerified` and keep
  this pre-move check (and its FN-7648 refusal recording) exactly as before.
  */
  if (targetIsProcessing) {
    /*
    FNXC:PlanPremises 2026-09-16-04:08:
    RUFU-246 removes the fast-lane premise bypass here: whether the plan's stated facts still match
    the repository is a plain evaluation, not a planning-requiredness rule, so Fast/FN-8304 cards
    verify premises too. What stays UNTOUCHED is what this bypass was conflating with — FN-8304's
    Fast exemptions from planning-requiredness readiness (evaluateCapacityHoldReadiness /
    evaluateExecutionReadiness): fast cards remain exempt there and are never made plan-required.
    */
    const premiseCheck = await checkPlanPremises(store, task);
    /*
    FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
    Dispatched BEFORE the exhaustive release and ahead of the `unavailable` and delivery arms: a premise
    consumed by ANOTHER card's delivery refuses with its own code and is never charged to the ladder
    (`publishPremiseReplan` is not called, no episode is written, no status or error changes). The
    announcement is the one History sentence naming the foreign card(s).
    */
    if (premiseCheck.outcome === "premise-invalidated-by-foreign-delivery") {
      await announceForeignPremiseDelivery(store, task.id, premiseCheck);
      return { released: false, rejection: "plan-premise-foreign-delivery", detail: premiseCheck.detail };
    }
    if (premiseCheck.outcome === "stale" || premiseCheck.outcome === "invalid-contract") {
      const recorded = await publishPremiseReplan(store, task.id, options.expectedColumn ?? task.column, premiseCheck.outcome, { planReviewNodeId });
      /*
      FNXC:PlanPremiseDisposition 2026-11-25-15:20 (RUFU-894):
      The disposition is decided from TWO verdicts plus the publication's no-write reason, never from the
      publication's sentinel alone. Before this, a card refused here for a prose premise line could be
      answered with "Plan premise check lost its source-column race" - a sentence describing a race that
      never happened, on a code the wire marks retryable - simply because the episode write was withheld
      (the row moved, or an operator had already taken the card). The refusal that card earned was real,
      so it is named with the class and the measured detail; only a re-evaluation under the lock that
      DISAGREES with this door still answers `source-changed`.
      */
      const disposition = disposePremisePublication(recorded, premiseCheck, "Plan premise changed during release");
      if (disposition.action === "refuse") {
        return { released: false, rejection: disposition.rejection, detail: disposition.detail };
      }
      /*
      FNXC:PlanPremiseDisposition 2026-11-18-06:36 (RUFU-727 Step 3):
      The re-check is the newest of the three evaluations — it runs inside the publication lock — and it
      says this card's own delivery consumed the facts the plan assumed. Refusing it there would be
      exactly the defect this step removes, and it would refuse WITHOUT publishing an episode: a caller
      that maps a disagreement out of `publishPremiseReplan` publishes nothing, so the card is refused
      with no durable state behind the refusal. The door therefore does here what STAS-282 already
      guarantees at the direct verdict: record the evidence, then release. Nothing is reserved or moved
      yet on this arm, so releasing is simply falling through.
      */
      if (disposition.action === "release-with-evidence") {
        await recordDeliveryInvalidatedPremises(store, task.id, disposition.evidence);
      }
    }
    if (premiseCheck.outcome === "premise-invalidated-by-delivery") {
      // STAS-282: evidence, not a refusal — record it and fall through to a normal release.
      await recordDeliveryInvalidatedPremises(store, task.id, premiseCheck);
    }
    if (premiseCheck.outcome === "unavailable") {
      return { released: false, rejection: "plan-premise-unavailable", detail: premiseCheck.detail };
    }
    /*
    FNXC:HoldReleaseReadinessDedup 2026-09-14-21:42 (upstream sync merge):
    The RUFU-209 readinessAlreadyVerified gate suppresses ONLY the duplicated evaluateCapacityHoldReadiness
    call on the automatic sweep path. The upstream plan-premise check added above must run on every
    non-fast release regardless of that flag — so the premise check sits directly in the
    targetIsProcessing branch and the readiness block is the one nested under the dedup gate.
    */
    if (!options.readinessAlreadyVerified) {
      const readiness = await evaluateCapacityHoldReadiness(store, deps, task, ir, target);
      if (!readiness.releasable && readiness.kind === "awaiting-approval") {
        schedulerLog.debug(
          `Hold release for ${task.id} blocked — awaiting a human approval decision (status=${task.status ?? "null"}, pausedReason=${task.pausedReason ?? "null"})`,
        );
        return { released: false };
      }
      if (!readiness.releasable) {
        /*
        FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
        Refusal site 1 of 4. `readiness.reason` is the closed reason the one decision source computed;
        forwarding it with reason-specific copy is what turns "not ready for execution" into something
        an operator can act on. An EXPLICIT release also discharges what it legitimately can (arm Plan
        Review, or clear a dead planner claim that is the sole blocker), so the refusal never leaves the
        card ownerless. This path performs no lifecycle move and writes no gate evidence.
        */
        const reason = readiness.kind === "awaiting-planning" && readiness.reason !== "unplanned" ? readiness.reason : undefined;
        const discharge = await dischargeUnplannedAdmission(store, deps, task, ir, reason, {
          explicit: options.moveSource === "user",
          canContinueRelease: true,
          pass: options.pass,
        });
        if (!discharge.continueRelease) {
          await checkAndRecordUnplannedExecutionBlock(store, task, ir, options.pass);
          schedulerLog.debug(`Hold release for ${task.id} blocked — card is unplanned (${reason ?? "unclassified"}) and cannot enter processing column ${target}`);
          return {
            released: false,
            rejection: "unplanned-for-execution",
            ...(reason ? { reason } : {}),
            detail: discharge.detail,
          };
        }
      }
    }
  }

  let reservation: SlotReservation | null = null;
  if (targetIsProcessing && deps.reserveSlot) {
    // RUFU-209: thread the pass so the scheduler reservation's own planning guard shares the
    // pass's prompt memo and its cost lands in the `slot` phase rather than vanishing from attribution.
    const doReserve = () => deps.reserveSlot!(task, target, options.pass);
    reservation = options.pass ? await options.pass.net("slot", doReserve) : await doReserve();
    if (options.pass) options.pass.slotCalls += 1;
    if (!reservation) {
      /*
      Semaphore/worktree exhausted — reservation-first means no move at all.

      FNXC:WorkflowScheduling 2026-07-15-12:55:
      A held card re-attempts release on every sweep, so a full board reprinted this line per task per poll and buried real scheduler events. Being at capacity is the expected steady state, not an event: debug-only (`FUSION_DEBUG=scheduler`).

      FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
      The seam used to hand back a bare `null` here, which is how twenty-one unrelated gates ended up under one
      sentence claiming a slot had been found. The refusing branch has now recorded WHICH gate it was on the
      pass, so the verdict is read back and forwarded; when no pass exists there is genuinely nothing to
      report and the refusal stays unattributed rather than being guessed at. Still debug-only: forwarding a
      verdict is not a reason to re-print a line every poll.
      */
      schedulerLog.debug(`Hold release for ${task.id} deferred — no reservable slot for ${target}`);
      const refusal = options.pass?.refusalVerdicts.get(task.id);
      return { released: false, ...(refusal ? { refusal } : {}) };
    }
  }

  try {
    const originalColumn = options.expectedColumn ?? task.column;
    let liveUnplanned: Task | undefined;
    /*
    FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
    The under-lock verdict used to run through the boolean wrapper, so a card that became unplanned
    while its slot was reserved produced a refusal that named no reason at all. It now reads the same
    reason-bearing source as the pre-move door, so both sites speak one vocabulary.
    */
    let liveUnplannedReason: UnplannedAdmissionReason | undefined;
    let livePremiseFailure: { check: Extract<PlanPremiseCheckResult, { outcome: "stale" | "invalid-contract" | "unavailable" }>; row: Task } | undefined;
    let livePremiseDeliveryInvalidated: Extract<PlanPremiseCheckResult, { outcome: "premise-invalidated-by-delivery" }> | undefined;
    /*
    FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
    Its own remembered-verdict path beside `livePremiseDeliveryInvalidated`, and deliberately NOT a
    widening of `livePremiseFailure`: that union's job is keeping a chargeable verdict apart from a
    non-chargeable one, and a foreign-delivery verdict is non-chargeable.
    */
    let livePremiseForeignDelivery: Extract<PlanPremiseCheckResult, { outcome: "premise-invalidated-by-foreign-delivery" }> | undefined;
    // RUFU-246: set when the locked live row already carries a terminal premise park (see predicate).
    let livePremiseExhausted = false;
    /*
    FNXC:UserPausedDispatch 2026-07-21-21:45:
    Hold release must test the source column and both pause flags under the same task lock as the move. This makes an operator pause win atomically against scheduler dispatch and also replaces event-identity inference for concurrent release attempts.

    FNXC:WorkflowScheduling 2026-08-29-00:24:
    FN-245 keeps the approval gate under the task lock and removes its former
    operator waiver. A release that races an approval hold is refused on every
    surface instead of entering a processing column.

    FNXC:WorkflowScheduling 2026-08-29-00:59:
    FN-245 requires the execution-entry gate to inspect the task held by
    `moveTaskIf`'s lock, not the earlier release candidate. A replan or newly
    pending Plan Review that lands while capacity is reserved keeps the card
    held; refusal evidence is recorded after the lock releases.
    */
    const doMove = () => store.moveTaskIf(
      task.id,
      target,
      async (live) => {
        if (live.column !== originalColumn || live.paused === true || live.userPaused === true
          || (targetIsProcessing && isTaskBlockedOnApproval(live))) {
          return false;
        }
        if (reservation?.validateAdmission && !await reservation.validateAdmission(live)) return false;
        // RUFU-209: the verdict stays live — it runs against the row held by the move lock, so a
        // replan (`status=needs-replan`), newly pending Plan Review, or approval hold that landed
        // mid-pass still refuses the move. Only the STABLE INPUT FACTS (PROMPT.md contents, work
        // items, settings) come from the pass memo; like the selection/IR caches this pass owns, a
        // mid-pass change to them can at worst delay a release to the next pass, never force one.
        if (targetIsProcessing) {
          const liveEvaluation = await evaluateUnplannedForExecution(store, live, ir, options.pass);
          if (liveEvaluation.unplanned) {
            liveUnplanned = live;
            liveUnplannedReason = liveEvaluation.reason ?? undefined;
            return false;
          }
        }
        /*
        FNXC:PlanPremises 2026-09-16-04:08:
        RUFU-246 — under-lock park preservation: a concurrent release surface may have terminally
        parked this card since the pre-move check. The live park wins — refuse the move WITHOUT
        evaluating premises or recording a new refusal (no episode, History, or audit write), and
        report the terminal code after the lock releases.
        */
        if (isPlanPremiseParkTerminal(live)) {
          livePremiseExhausted = true;
          return false;
        }
        // RUFU-246: the fast-lane premise bypass is removed here too (see the pre-move door note);
        // premises are repository facts, not planning-requiredness rules.
        if (targetIsProcessing) {
          const checked = await checkPlanPremises(store, live);
          /*
          FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
          Dispatched before the delivery arm and the chargeable-failure arm: remembered here, announced
          and refused only after the move lock releases, exactly like the delivery arm's evidence write.
          */
          if (checked.outcome === "premise-invalidated-by-foreign-delivery") {
            livePremiseForeignDelivery = checked;
            return false;
          }
          if (checked.outcome === "premise-invalidated-by-delivery") {
            // STAS-282: releases on the same terms as a satisfied verdict. The verdict is only
            // remembered here — the History entry is written once the move lock is released, so a
            // premise evaluation never performs a write inside the move transaction.
            livePremiseDeliveryInvalidated = checked;
          } else if (checked.outcome !== "satisfied") {
            // The refused verdict and the row it was read from travel together: the arm that reports them
            // has to be able to ask a second authority about THAT row, not about the sweep's snapshot.
            livePremiseFailure = { check: checked, row: live };
            return false;
          }
        }
        return true;
      },
      {
        /*
        FNXC:SchedulerMoveAttribution 2026-08-29-07:37:
        Scheduler hold release is a forward execution admission, not a graph/review reopen. Name
        this authority so the timeline distinguishes its deliberate todo-to-WIP dispatch from an
        unexplained automatic move; plugin move policies receive the same source literal.
        */
        moveSource: options.moveSource ?? "scheduler",
        workflowMoveSource: options.workflowMoveSource ?? "scheduler-hold-release",
        preserveProgress: options.preserveProgress,
        allocateWorktree:
          targetIsProcessing && deps.allocateWorktree
            ? (reservedNames) => deps.allocateWorktree!(task, reservedNames)
            : undefined,
      },
    );
    const result = options.pass ? await options.pass.net("issue-release", doMove) : await doMove();
    if (!result.moved) {
      reservation?.release();
      if (liveUnplanned) {
        /*
        FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
        Refusal site 2 of 4 — the race refusal. Same reason vocabulary as the pre-move door, so the two
        cannot print different sentences for one condition. The discharge runs AFTER the move lock
        released: a seed or a status write must never sit inside the move transaction, and the move is
        already lost, so this site cannot continue the release itself.
        */
        const discharge = await dischargeUnplannedAdmission(store, deps, liveUnplanned, ir, liveUnplannedReason, {
          explicit: options.moveSource === "user",
          canContinueRelease: false,
          pass: options.pass,
        });
        await checkAndRecordUnplannedExecutionBlock(store, liveUnplanned, ir, options.pass);
        schedulerLog.debug(`Hold release for ${task.id} blocked — card became unplanned (${liveUnplannedReason ?? "unclassified"}) before entering processing column ${target}`);
        return {
          released: false,
          rejection: "unplanned-for-execution",
          ...(liveUnplannedReason ? { reason: liveUnplannedReason } : {}),
          detail: discharge.continueRelease ? unplannedAdmissionDetail(liveUnplannedReason) : discharge.detail,
        };
      }
      if (livePremiseExhausted) {
        return { released: false, rejection: "plan-premise-exhausted", detail: "Plan premise contract exhausted; operator Retry/Reset required to clear the refusal episode" };
      }
      /*
      FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
      The under-lock foreign-delivery verdict, reported after the lock releases like every other
      verdict read from the locked row: one deduped History sentence, the existing refusal shape, and
      NO ladder charge — no status write, no error write, no re-plan signal, no episode.
      */
      if (livePremiseForeignDelivery) {
        await announceForeignPremiseDelivery(store, task.id, livePremiseForeignDelivery);
        return { released: false, rejection: "plan-premise-foreign-delivery", detail: livePremiseForeignDelivery.detail };
      }
      if (livePremiseFailure) {
        const failure = livePremiseFailure.check;
        if (failure.outcome === "unavailable") {
          return { released: false, rejection: "plan-premise-unavailable", detail: failure.detail };
        }
        const recorded = await publishPremiseReplan(store, task.id, originalColumn, failure.outcome, { planReviewNodeId });
        const disposition = disposePremisePublication(recorded, failure, failure.detail);
        if (disposition.action === "refuse") {
          return { released: false, rejection: disposition.rejection, detail: disposition.detail };
        }
        if (disposition.action === "release") {
          return { released: false, detail: failure.detail };
        }
        /*
        FNXC:PlanPremiseDisposition 2026-11-18-06:36 (RUFU-727 Step 3):
        The newest of the three evaluations — the re-check inside the publication lock — says this card's
        own delivery consumed the facts the predicate refused on. STAS-282 guarantees that verdict is
        release-equivalent at the pre-move door and at the predicate; this third site cannot honour it by
        releasing, because the move is already lost and a seed or a status write may not sit inside the
        move transaction. So it does the two remaining honest things, in this order:
        1. record the evidence once, outside the move transaction, deduped like the other two sites;
        2. refuse with the authority that ACTUALLY blocks — asked, not assumed. The unplanned gate is
           evaluated on the very row the predicate refused on, so planning that really is outstanding
           answers with `unplanned-for-execution` plus its closed reason (which is what the second
           measured card's row still reports: `needs-replan` with Plan Review outstanding — a real refusal
           from a real authority, and the sentence a premise refusal used to borrow came from THAT gate),
           and only when nothing else blocks does the door decline the pass with no rejection at all,
           because the next attempt evaluates the delivery verdict at the pre-move door and releases.
        What this site may never emit is `source-changed`. That word promises the next attempt re-derives
        something different, and a delivery does not race with itself: the condition is invariant while
        the delivered branch stays attached, which is what made the reported loop unbounded.
        */
        await recordDeliveryInvalidatedPremises(store, task.id, disposition.evidence);
        const refusedRow = livePremiseFailure.row;
        const blocked = await evaluateUnplannedForExecution(store, refusedRow, ir, options.pass);
        if (blocked.unplanned) {
          const reason = blocked.reason ?? undefined;
          const discharge = await dischargeUnplannedAdmission(store, deps, refusedRow, ir, reason, {
            explicit: options.moveSource === "user",
            canContinueRelease: false,
            pass: options.pass,
          });
          await checkAndRecordUnplannedExecutionBlock(store, refusedRow, ir, options.pass);
          schedulerLog.debug(`Hold release for ${task.id} blocked — plan premises were consumed by its own delivery and the card is unplanned (${reason ?? "unclassified"}) before entering processing column ${target}`);
          return {
            released: false,
            rejection: "unplanned-for-execution",
            ...(reason ? { reason } : {}),
            detail: discharge.continueRelease ? unplannedAdmissionDetail(reason) : discharge.detail,
          };
        }
        schedulerLog.debug(`Hold release for ${task.id} declined — plan premises consumed by its own delivery, move lost this pass, no other authority blocks; the next attempt releases`);
        return { released: false, detail: deliveryInvalidatedDeferralDetail(disposition.evidence) };
      }
      schedulerLog.log(`Hold release for ${task.id} skipped — task became paused or left ${originalColumn}`);
      return { released: false };
    }
    if (livePremiseDeliveryInvalidated) await recordDeliveryInvalidatedPremises(store, task.id, livePremiseDeliveryInvalidated);
    return { released: true, task: result.task };
  } catch (error) {
    if (error instanceof TransitionRejectionError && error.rejection.code === "capacity-exhausted") {
      // Lost the in-txn race for the slot — release the reservation, stay held.
      // FNXC:EngineDiagnostics 2026-07-26-08:17: capacity races re-hit every sweep while full; same class as deferred-no-slot → debug.
      reservation?.release();
      schedulerLog.debug(`Hold release for ${task.id} rejected on capacity for ${target} — staying held`);
      return { released: false };
    }
    // Any other failure: release the reservation and let the card stay held.
    reservation?.release();
    schedulerLog.warn(
      `Hold release for ${task.id} into ${target} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { released: false };
  }
}

// ── Explicit (manual / external-event) releases ───────────────────────────────

/**
 * Manually promote a held card out of its hold column (U9's promote endpoint /
 * CLI calls this). Releases regardless of the hold's release kind — a manual
 * promote is the explicit operator action the `manual` release kind waits for,
 * and it is also accepted for other kinds as an operator override. The move
 * still serializes through the in-txn capacity check (KTD-10): a promote into a
 * full column rejects with `capacity-exhausted`, surfaced to the caller.
 *
 * FNXC:WorkflowScheduling 2026-08-29-00:24:
 * FN-245 makes explicit promotion a non-waivable release attempt. An unplanned
 * or approval-held card remains held on every promote surface until planning
 * and any required approval genuinely complete; capacity and slot reservation
 * checks continue to protect planned cards.
 */
export async function promoteHeldTask(
  store: TaskStore,
  taskId: string,
  deps: Pick<HoldReleaseDeps, "reserveSlot" | "allocateWorktree"> = {},
): Promise<{ released: boolean; toColumn?: string; rejection?: string; reason?: UnplannedAdmissionReason; detail?: string }> {
  const task = await store.getTask(taskId);
  if (!task) return { released: false, rejection: "task-not-found" };

  const ir = await resolveWorkflowIrForTask(store, taskId);
  if (!isHeldTask(ir, task)) {
    return { released: false, rejection: "not-held" };
  }
  const target = resolveReleaseTarget(ir, task.column, true);
  if (!target) return { released: false, rejection: "no-release-target" };

  /*
  FNXC:WorkflowScheduling 2026-08-29-00:24:
  FN-245 replaces the synthetic skipped Plan Review result and replan-status
  clear with a terminal refusal. The explicit promotion path records the
  existing refusal evidence but cannot manufacture a waiver for plan review.

  FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
  Refusal site 3 of 4. This door called the BOOLEAN wrapper, so the reason was lost twice: never
  computed as a reason, then never returned. It consults `evaluateUnplannedForExecution` directly and
  forwards `reason` + `detail`, keeping the existing refusal recording untouched.
  */
  const targetColumn = findColumn(ir, target);
  const targetIsProcessing = targetColumn
    ? resolveColumnFlags(targetColumn).countsTowardWip === true
    : false;
  const evaluation = targetIsProcessing ? await evaluateUnplannedForExecution(store, task, ir) : undefined;
  if (evaluation?.unplanned) {
    const discharge = await dischargeUnplannedAdmission(store, { now: () => Date.now() }, task, ir, evaluation.reason ?? undefined, {
      explicit: true,
      canContinueRelease: true,
    });
    if (!discharge.continueRelease) {
      await checkAndRecordUnplannedExecutionBlock(store, task, ir);
      return {
        released: false,
        rejection: "unplanned-for-execution",
        toColumn: target,
        ...(evaluation.reason ? { reason: evaluation.reason } : {}),
        detail: discharge.detail,
      };
    }
  }

  const releaseResult = await issueRelease(
    store,
    { now: () => Date.now(), reserveSlot: deps.reserveSlot, allocateWorktree: deps.allocateWorktree },
    task,
    target,
    ir,
  );
  if (!releaseResult.released) {
    return {
      released: false,
      rejection: releaseResult.rejection ?? "capacity-exhausted-or-no-slot",
      ...(releaseResult.reason ? { reason: releaseResult.reason } : {}),
      ...(releaseResult.detail ? { detail: releaseResult.detail } : {}),
      ...(releaseResult.rejection ? { toColumn: target } : {}),
    };
  }
  return { released: true, toColumn: target };
}

/**
 * Release a held card on an external event (webhook/API). Same shape as
 * {@link promoteHeldTask} plus an `eventTag` recorded in the audit; only acts on
 * `external-event` holds (a no-op otherwise so a stray webhook can't release a
 * manual/timer/capacity hold).
 */
export async function releaseHeldTaskByEvent(
  store: TaskStore,
  taskId: string,
  eventTag: string,
  deps: Pick<HoldReleaseDeps, "reserveSlot" | "allocateWorktree"> = {},
): Promise<{ released: boolean; toColumn?: string; rejection?: string; reason?: UnplannedAdmissionReason; detail?: string }> {
  const task = await store.getTask(taskId);
  if (!task) return { released: false, rejection: "task-not-found" };

  const ir = await resolveWorkflowIrForTask(store, taskId);
  const column = findColumn(ir, task.column);
  const holdConfig = column ? resolveHoldConfig(column) : undefined;
  if (!column || !holdConfig || holdConfig.release !== "external-event") {
    return { released: false, rejection: "not-external-event-hold" };
  }
  void emitBoundedRunAudit(store, {
      taskId,
      agentId: "scheduler",
      runId: `hold-release:event:${taskId}`,
      domain: "database",
      mutationType: "task:hold-release-event",
      target: taskId,
      metadata: { eventTag, fromColumn: task.column },
    }, { log: schedulerLog });
  const target = resolveReleaseTarget(ir, task.column, true);
  if (!target) return { released: false, rejection: "no-release-target" };

  /*
  FNXC:WorkflowScheduling 2026-08-29-00:50:
  FN-245 requires an external-event release to report the same terminal
  unplanned refusal as manual promotion. Classify and record the refusal before
  the boolean release helper so a planning gate cannot be reported as capacity.

  FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
  Refusal site 4 of 4 — same fix as manual promotion: consult the reason-bearing source rather than
  the boolean wrapper, so a webhook release names the same cause the board and CLI name.
  */
  const targetColumn = findColumn(ir, target);
  const targetIsProcessing = targetColumn
    ? resolveColumnFlags(targetColumn).countsTowardWip === true
    : false;
  if (targetIsProcessing) {
    const evaluation = await evaluateUnplannedForExecution(store, task, ir);
    if (evaluation.unplanned) {
      const discharge = await dischargeUnplannedAdmission(store, { now: () => Date.now() }, task, ir, evaluation.reason ?? undefined, {
        explicit: true,
        canContinueRelease: true,
      });
      if (!discharge.continueRelease) {
        await checkAndRecordUnplannedExecutionBlock(store, task, ir);
        return {
          released: false,
          rejection: "unplanned-for-execution",
          toColumn: target,
          ...(evaluation.reason ? { reason: evaluation.reason } : {}),
          detail: discharge.detail,
        };
      }
    }
  }

  const releaseResult = await issueRelease(
    store,
    { now: () => Date.now(), reserveSlot: deps.reserveSlot, allocateWorktree: deps.allocateWorktree },
    task,
    target,
    ir,
  );
  return releaseResult.released
    ? { released: true, toColumn: target }
    : {
        released: false,
        rejection: releaseResult.rejection ?? "capacity-exhausted-or-no-slot",
        ...(releaseResult.reason ? { reason: releaseResult.reason } : {}),
        ...(releaseResult.detail ? { detail: releaseResult.detail } : {}),
        ...(releaseResult.rejection ? { toColumn: target } : {}),
      };
}
