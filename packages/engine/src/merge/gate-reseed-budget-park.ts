/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
Engine-side glue for the core-owned absolute re-seed ceiling (`packages/core/src/tasks/pre-merge-gate-reseed-budget.ts`).
The ARITHMETIC lives in core because core also owns the operator door (`buildManualRetryResetPatch`) over the
same key — the same division of labour RUFU-588 chose for `MERGE_GATE_REROUTE_EPISODE_METADATA_KEY` and
RUFU-641 restated as a rule: mirroring a bound's literals in two packages is the drift the RefusalOwnership
rule forbids, so one package owns the numbers and the other owns the reads that need a store.

This module owns exactly the store-shaped halves:
 - `evaluateGateReseedBudget` — the GREATEST-of-authorities read, from the DURABLE row, un-caught;
 - `chargeGateReseedSeed` — one landed seed, charged under the atomic fence;
 - `stampGateReseedAnnouncedPass` — the idempotent floor an announce site asserts;
 - `authorGateReseedExhaustionPark` — the operator-actionable park the FN-9243 sink writes.

WHY THE READ IS UN-CAUGHT. Every budget in this family refuses to act on a ledger it could not read
(RUFU-452, restated by RUFU-490 and RUFU-588): an empty projection is not an absence. A rejected read costs
this pass a seed; it never buys an unbudgeted one. Every production caller already contains the rejection —
the merge lane and the FN-9243 sink both `.catch()` the whole reroute into a refusal — so the failure lands
as a skipped seed plus a reported error, not as a crash in the merge door.

WHY A FLOOR AND NOT A SECOND INCREMENT AT THE ANNOUNCE SITE. The seam burns the attempt when a seed lands.
The announce sites (handle-graph-failure.ts's two sinks, project-engine.ts's merge door) then assert that
the register is at least the attempt the seam reported. Same attempt number, so the assertion is a no-op in
the normal case and a repair when the seam's `updateTaskAtomic` declined (a lost optimistic-concurrency
fence). One loop pass therefore raises the register by exactly one, never two, and the register can never
read below the number of announced passes — which is the property a restarted process cannot fake.
*/
import {
  MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS,
  countGateReseedStrikesInLog,
  gateReseedRegisterFloorPatch,
  gateReseedRegisterIncrementPatch,
  isGateReseedBudgetExhausted,
  preMergeGateReseedBudgetHistoryLine,
  preMergeGateReseedBudgetParkError,
  readGateReseedAttempts,
  readGateReseedReArmFloorMs,
  readGateReseedRegister,
  readGateReseedRegisterAttempts,
  type GateReseedRegister,
  type Task,
  type TaskLogEntry,
  type TaskStore,
} from "@fusion/core";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";

/**
 * The exhaustion event. Reuses the re-route lane's existing event and its existing
 * `reason: "rerun-budget-exhausted"` value rather than inventing a refusal literal:
 * `UNRUN_GATE_PARK_REFUSAL_REASONS` in `notification/unrun-gate-park-notice.ts` is a closed census
 * (RUFU-318) and a new value reddens it by design.
 */
export const GATE_RESEED_BUDGET_EXHAUSTED_EVENT = "task:merge-unrun-pre-merge-gate-rerouted";

/** Where a charge was recorded from. Evidence for the register, never a decision input. */
export type GateReseedLane =
  | "seed-seam"
  | "graph-failure-verdictless-sink"
  | "graph-failure-unrun-sink"
  | "merge-door"
  | "self-healing";

/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
The register is what makes a burn visible ACROSS the two seed seams: both write it and both read it from the
same fenced durable-row update, so a seed from either lane is the other lane's attempt on the very next pass.
That replaces the extra per-seed strike line the inherited plan asked for; see the "WHY THE REGISTER, NOT A
NEW STRIKE LINE" paragraph in the core module for why the line is redundant here and refused in one lane by
a read-only premise-bearing test.

The legacy verdict-less strike marker prefix, restated as a SCAN argument only.
 *
 * The literal's owner is `verdictlessGateRerunLogMarker` in `pre-merge-gate-reseed.ts`; this module cannot
 * import it (that file imports THIS module, and a cycle would make the seed lane unreadable), so the string
 * is passed in by `pre-merge-gate-reseed.ts` at the call site instead of being re-derived here. That keeps
 * one spelling of each marker with its producer while the tally itself stays in core.
 */
export interface GateReseedMarkerVocabulary {
  /** Prefixes whose lines count as one burned attempt each. */
  strikeMarkers: readonly string[];
  /** Prefixes that open a fresh episode; the newest one truncates the scan. */
  episodeMarkers: readonly string[];
}

export type GateReseedBudgetVerdict = {
  /** Burned attempts for this gate: the greatest surviving authority inside the active boundary. */
  attempts: number;
  /** The ceiling the verdict was measured against. */
  max: number;
  exhausted: boolean;
};

/**
 * One card-and-gate read of the absolute ceiling.
 *
 * `readRow` is the caller's memoised durable-row reader, so the register, the re-arm floor and the two log
 * ledgers are all projected from the ONE row RUFU-588's register read already fetched — this adds no query
 * to a pass that already reads the row, which is what `continuation-hold-rerun-budget.test.ts`'s
 * one-read-per-pass claim protects.
 */
export async function evaluateGateReseedBudget(input: {
  readRow: () => Promise<Task | null | undefined>;
  taskId: string;
  gateId: string;
  markers: GateReseedMarkerVocabulary;
  /** The engine's own per-gate rerun tally, kept as a separate authority so the shipped ceiling still bites. */
  legacyVerdictlessStrikes?: number;
}): Promise<GateReseedBudgetVerdict> {
  const row = await input.readRow();
  const log: TaskLogEntry[] = Array.isArray(row?.log) ? row.log : [];
  const reArmFloorMs = readGateReseedReArmFloorMs(row);
  const legacyStrikeCount = countGateReseedStrikesInLog({
    log,
    strikeMarkers: input.markers.strikeMarkers,
    episodeMarkers: input.markers.episodeMarkers,
    reArmFloorMs,
  });
  const attempts = readGateReseedAttempts({
    registerAttempts: readGateReseedRegisterAttempts(row, input.gateId),
    // The engine's own tally is the episode-scoped one the shipped ceiling used; the boundary-clipped log
    // scan can only ever be <= it before a re-arm and equal after, so weighing both keeps the shipped
    // answer for every card that has never been re-armed.
    legacyStrikeCount: Math.max(legacyStrikeCount, input.legacyVerdictlessStrikes ?? 0),
  });
  return {
    attempts,
    max: MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS,
    exhausted: isGateReseedBudgetExhausted(attempts),
  };
}

/**
 * Charge one landed re-seed. Written only AFTER the seed committed, exactly like the verdict-less marker and
 * RUFU-588's register, so a refused seed never spends the budget.
 *
 * Returns the attempt number the register now holds, which the caller reports to its own announce site as
 * the floor to assert. `undefined` means the charge did not land — a store without `updateTaskAtomic`, a
 * declined fence, or a write that threw — and the announce site's floor stamp is what recovers it.
 */
export async function chargeGateReseedSeed(input: {
  store: TaskStore;
  taskId: string;
  gateId: string;
  lane: GateReseedLane;
  now?: number;
}): Promise<number | undefined> {
  const { store, taskId, gateId, lane } = input;
  if (typeof store.updateTaskAtomic !== "function") return undefined;
  try {
    const updated = await store.updateTaskAtomic(taskId, (current) => {
      if (!current || current.deletedAt) return null;
      const prior = readGateReseedRegister(current);
      return gateReseedRegisterIncrementPatch({
        gateId,
        lane,
        now: input.now ?? Date.now(),
        prior: prior as GateReseedRegister,
      });
    });
    if (!updated) return undefined;
    return readGateReseedRegisterAttempts(updated, gateId) || undefined;
  } catch {
    // A lost charge is reported by the caller's floor stamp, not by a throw: the seed it describes already
    // committed, and unwinding a landed seed would be a lifecycle move this lane has no authority to make.
    return undefined;
  }
}

/**
 * Assert that at least `attempt` announced passes of this gate are counted. Idempotent: writes nothing when
 * the register already sits at the floor, which is the normal case after a landed seam charge.
 *
 * Best-effort by design. An announce site runs AFTER the History line it stamps the floor beside, and a
 * failed register write must not turn an announced, already-committed seed into an error.
 */
export async function stampGateReseedAnnouncedPass(input: {
  store: TaskStore;
  taskId: string;
  gateId: string;
  lane: GateReseedLane;
  attempt: number;
  now?: number;
}): Promise<void> {
  const { store, taskId, gateId, lane, attempt } = input;
  if (typeof store.updateTaskAtomic !== "function") return;
  try {
    await store.updateTaskAtomic(taskId, (current) => {
      if (!current || current.deletedAt) return null;
      const patch = gateReseedRegisterFloorPatch({
        gateId,
        lane,
        attempt,
        now: input.now ?? Date.now(),
        prior: readGateReseedRegister(current),
      });
      return patch;
    });
  } catch {
    // Deliberately silent: this write only ever RAISES a count that the next pass re-derives from the log
    // ledgers anyway, so a refused stamp costs a repair, never a false refusal.
  }
}

/**
 * Author the exhaustion park: `status` + `error` ONLY.
 *
 * Lifecycle containment (FN-207/FN-217) is the whole contract of this function: no `column` write, no
 * `moveTask`, no pause, no backward transition. The card stays in the lane it stands in. The sentence is
 * core's, so the producer, the classifier and the wedge descriptor cannot drift apart by a reworded clause.
 *
 * Fenced against the row it decided on, and refuses an operator hold: `userPaused`, a soft delete, or a
 * card that moved lanes since the pass read it all write nothing.
 */
export type GateReseedParkOutcome = "parked" | "already-parked" | "declined";

export async function authorGateReseedExhaustionPark(input: {
  store: TaskStore;
  task: Task;
  gateId: string;
  attempts: number;
  /** The graph node the seed targeted; the documented row shape records it beside `workflowStepId`. */
  nodeId?: string | null;
  /** The resolved required-gate count from the caller's own gate resolution; `undefined` means never resolved. */
  missingGateCount?: number;
  runContext?: Parameters<TaskStore["logEntry"]>[3];
}): Promise<GateReseedParkOutcome> {
  const { store, task, gateId, attempts } = input;
  if (typeof store.updateTaskAtomic !== "function") return "declined";
  const error = preMergeGateReseedBudgetParkError({ gateId, attempts });
  const columnRead = task.column;
  let outcome: GateReseedParkOutcome = "declined";
  let alreadyParkedWitnessed = false;
  try {
    const updated = await store.updateTaskAtomic(task.id, (current) => {
      if (!current || current.deletedAt || current.userPaused === true) return null;
      if (current.column !== columnRead) return null;
      if (current.status === "failed" && current.error === error) {
        alreadyParkedWitnessed = true;
        return null;
      }
      return { status: "failed" as const, error };
    });
    if (updated && updated.status === "failed" && updated.error === error) outcome = "parked";
    else if (alreadyParkedWitnessed) outcome = "already-parked";
  } catch {
    return "declined";
  }
  if (outcome !== "parked") return outcome;

  await store
    .logEntry(task.id, preMergeGateReseedBudgetHistoryLine({ gateId, attempts }), undefined, input.runContext)
    .catch(() => undefined);
  await emitBoundedRunAudit(store, {
    taskId: task.id,
    agentId: "graph-failure",
    runId: generateSyntheticRunId("gate-reseed-budget", task.id),
    domain: "database",
    mutationType: GATE_RESEED_BUDGET_EXHAUSTED_EVENT,
    target: task.id,
    /*
    FNXC:GateReseedAbsoluteFloor 2026-12-06-00:40 (RUFU-958):
    Exactly the six documented keys for `task:merge-unrun-pre-merge-gate-rerouted` (docs/run-audit.md), and
    the exhausted count is NOT one of them. RUFU-217 and RUFU-490 both widened this row's `reason` enum and
    each one states "no metadata keys were added"; a seventh key here would make every existing query of
    this event read a shape it was never written to expect. The attempt count the operator needs is already
    durable on the card's History line and on the park sentence, which the wedge descriptor quotes — a row
    cannot be read from the board anyway.
    */
    metadata: {
      taskId: task.id,
      nodeId: input.nodeId ?? null,
      workflowStepId: gateId,
      // The reason value this event already declares for exactly this state (RUFU-217), not a new literal:
      // UNRUN_GATE_PARK_REFUSAL_REASONS in notification/unrun-gate-park-notice.ts is a closed census (RUFU-318)
      // and a new value reddens it by design.
      reason: "rerun-budget-exhausted",
      source: "graph-failure",
      missingGateCount: input.missingGateCount,
    },
  });
  return outcome;
}
