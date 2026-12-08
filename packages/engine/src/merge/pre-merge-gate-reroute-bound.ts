/*
FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
The merge-lane pre-merge-gate re-route had no per-card bound, so a card whose re-seeded gate never produced
a result row was re-seeded forever. Measured 2026-11-29 on RunFusion: `task:merge-unrun-pre-merge-gate-rerouted`
fired 21 times that day; card RUFU-588 sat `in-review` with `status: null` and no error while four reviewer
attempt rows opened in five minutes (21:11:06, 21:13:40, 21:15:57Z). The repeating trigger is the SEED, not
the dispatch: FN-9243's lane classifies a gate with ZERO result rows as `missing`, and `missing` is the one
seedable class that was deliberately unbudgeted ("a missing target stays idle-only and unbudgeted exactly as
FN-9243 shipped it"), so every merge-lane pass re-installed a continuation, the reviewer dispatch consumed
one more attempt row, and nothing downstream ever wrote the row that would make the gate stop being missing.
The dispatch is downstream and would stop on its own budget (RUFU-531/RUFU-532); the seed had no budget at all.

Two bounds, because they answer two different questions:

1. `reviewer-attempt-live` — a re-route is WITHHELD while the card still holds a live reviewer attempt
   (`status = 'running' AND invalidated_at IS NULL AND completed_at IS NULL` in `project.task_reviewer_runs`).
   The live slot is one row per card (partial unique index `task_reviewer_runs_live_unique`), so a live row is
   proof that a review of THIS card is already open and a second seed can only add a doomed dispatch. Writes
   nothing and charges nothing: a legitimately in-flight review must stay free forever, the same discipline
   RUFU-490 applies to an owned holder.
2. `reroute-budget-parked` — at most `MAX_MERGE_GATE_REROUTES_PER_WINDOW` accepted re-seeds per card per
   rolling `MERGE_GATE_REROUTE_WINDOW_MS`. Past it the card is PARKED under a named `pausedReason` with one
   History line and one audit row, instead of looping silently.

Why a PARK rather than another silent refusal: every other bound in this family refuses and waits for the
holder to clear, but this loop has no holder — nothing downstream ever writes the missing gate row, so a
refusal would just be a quieter loop. The park is the engine's own disposition (never `userPaused`), it moves
no column, and Retry lifts it: core's `buildAutoPauseClearPatch` clears the pause and
`buildManualRetryResetPatch` nulls the register in one statement, because a park that reads a number Retry
cannot reset has no door (RUFU-395, measured six times).

What is deliberately NOT changed: an unrun required gate still blocks merge (the merge door's blocker is
computed before this lane runs and this module never touches a gate result row), lifecycle containment stays
in the review lane (no `moveTask`, no `column` write — see the boundary note in `rerouteUnrunPreMergeGateToReview`),
and every emitted row stays ids/counts/fixed-enums through the FN-9175 bounded seam `emitBoundedRunAudit`.
The sibling `seedPreMergeReviewIfIdle` lane (verdict-less / failed-no-verdict) keeps its own
`MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` episode budget as a SEPARATE counter: that lane's refusals already
terminate, and folding the two ceilings together would let one class spend the other's limit. It is NOT
true that the verdict-less path never touches this register — `rerouteUnrunPreMergeGateToReview` charges
`recordMergeGateRerouteSeed` for a verdict-less seed too, so a verdict-less card pays both budgets (its
episode marker and this rolling window). The two counters stay distinct; the seeds are not.
*/
import {
  MAX_MERGE_GATE_REROUTES_PER_WINDOW,
  MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON,
  MERGE_GATE_REROUTE_EPISODE_METADATA_KEY,
  MERGE_GATE_REROUTE_WINDOW_MS,
  findLiveReviewerRunForTask,
  isReviewerRunLeaseDefended,
  type MergeGateRerouteEpisode,
  type ReviewerRunRow,
  type Task,
  type TaskStore,
} from "@fusion/core";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { generateSyntheticRunId } from "../util/run-audit.js";
import { createLogger } from "../logger.js";

const log = createLogger("merge");

/*
FNXC:OwedVerdictSkipExhaustion 2026-12-02-12:06 (RUFU-641):
`MAX_MERGE_GATE_REROUTES_PER_WINDOW` and `MERGE_GATE_REROUTE_WINDOW_MS` are RE-EXPORTED from `@fusion/core`
(`packages/core/src/types/task/task-core.ts`, beside the episode they bound) instead of being declared here. The
two numbers were engine-only until core's stall classifier needed them: the owed-verdict `skipped` class has no
row-side ledger for its own re-runs (the seed lane must never rewrite a gate result row), so the only honest
statement that its bounded re-run is spent reads this register -- and a classifier that could not name the
ceiling could only ever answer "a re-run is owed", which is what kept RUFU-641 and RUFU-947 in a loop while the
text telling the operator that a bypass is the remaining remedy stayed unreachable. Mirroring the literals in two
packages was the alternative and is the drift this repo's RefusalOwnership rule forbids; one home, one spelling.
Semantics are unchanged: a window shorter than any legitimate review cycle (`REVIEWER_RUN_LIVENESS_FLOOR_MS` is
already 30 min), released by time alone, with Retry as the immediate half.
*/
export { MAX_MERGE_GATE_REROUTES_PER_WINDOW, MERGE_GATE_REROUTE_WINDOW_MS };

/** The park's audit record. Deliberately outside the curated delivery-pipeline catalogue (prose in docs/run-audit.md). */
export const MERGE_GATE_REROUTE_BUDGET_PARKED_EVENT = "task:merge-gate-reroute-budget-parked";

export { MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON, MERGE_GATE_REROUTE_EPISODE_METADATA_KEY };

/** The three fields the register needs; a `Task` satisfies it structurally. */
type TaskWithSourceMetadata = Pick<Task, "sourceMetadata">;

function isMergeGateRerouteEpisode(value: unknown): value is MergeGateRerouteEpisode {
  if (!value || typeof value !== "object") return false;
  const episode = value as Partial<MergeGateRerouteEpisode>;
  return typeof episode.windowStartedAt === "string"
    && typeof episode.rerouteCount === "number"
    && Number.isFinite(episode.rerouteCount)
    && typeof episode.lastRerouteAt === "string";
}

/**
 * Reads this card's re-route register. Absent, `null`, or malformed means "no facts" and reads as an UNSPENT
 * budget: under-arming reproduces the pre-fix behavior (re-seed forever) while over-arming invents a new
 * freeze, and RUFU-343 / RUFU-386 / RUFU-504 are all fights against the second one.
 */
export function readMergeGateRerouteEpisode(
  task: TaskWithSourceMetadata | null | undefined,
): MergeGateRerouteEpisode | undefined {
  const raw = task?.sourceMetadata?.[MERGE_GATE_REROUTE_EPISODE_METADATA_KEY];
  return isMergeGateRerouteEpisode(raw) ? raw : undefined;
}

export type MergeGateRerouteBudgetVerdict = {
  /** True when the current window already holds the ceiling of accepted re-routes. */
  spent: boolean;
  /** Accepted re-routes inside the live window; 0 when the window is absent or rolled off. */
  countInWindow: number;
};

/**
 * Pure window arithmetic — no I/O, no clock of its own. A window whose first accepted re-route is older than
 * `MERGE_GATE_REROUTE_WINDOW_MS` is GONE: the count restarts, so a card that stopped re-routing is released by
 * time alone with no reset action and no writer. The age is measured on the episode's own `windowStartedAt`,
 * never `task.updatedAt` (RUFU-350: naming a card bumps the shared row clock).
 */
export function evaluateMergeGateRerouteBudget(
  episode: MergeGateRerouteEpisode | undefined,
  now: number,
  windowMs: number = MERGE_GATE_REROUTE_WINDOW_MS,
  max: number = MAX_MERGE_GATE_REROUTES_PER_WINDOW,
): MergeGateRerouteBudgetVerdict {
  if (!episode) return { spent: false, countInWindow: 0 };
  const openedAt = Date.parse(episode.windowStartedAt);
  if (!Number.isFinite(openedAt) || now - openedAt >= windowMs) return { spent: false, countInWindow: 0 };
  return { spent: episode.rerouteCount >= max, countInWindow: episode.rerouteCount };
}

/**
 * Key-level `sourceMetadataPatch` for one accepted re-route: replaces this episode's key only, so unrelated
 * provenance keys (duplicate-of, handoff-from, the other parks' registers) survive untouched — the write shape
 * RUFU-246 / 273 / 393 / 395 established, and the same one operator Retry nulls.
 */
export function mergeGateRerouteSeedPatch(
  gateId: string,
  now: number,
  prior?: MergeGateRerouteEpisode,
): { sourceMetadataPatch: Record<string, unknown> } {
  const at = new Date(now).toISOString();
  const priorOpenedAt = prior ? Date.parse(prior.windowStartedAt) : Number.NaN;
  const continues = !!prior
    && Number.isFinite(priorOpenedAt)
    && now - priorOpenedAt < MERGE_GATE_REROUTE_WINDOW_MS;
  const episode: MergeGateRerouteEpisode = continues
    ? {
        windowStartedAt: prior!.windowStartedAt,
        rerouteCount: prior!.rerouteCount + 1,
        lastGateId: gateId,
        lastRerouteAt: at,
      }
    : { windowStartedAt: at, rerouteCount: 1, lastGateId: gateId, lastRerouteAt: at };
  return { sourceMetadataPatch: { [MERGE_GATE_REROUTE_EPISODE_METADATA_KEY]: episode } };
}

/**
 * The register the bound reads, taken from the DURABLE row and not the `task` projection the caller handed us
 * — the exact RUFU-452 lesson restated for a second field: a board read can answer for a card whose durable
 * state it does not carry. No `.catch`: a rejected read must not be mistaken for "no strikes", because the
 * failure this counter exists to bound is a lane that keeps re-seeding on false evidence of a fresh budget.
 * Every production caller already contains the rejection (the merge lane `.catch`es the whole reroute into a
 * `no-unrun-gate` refusal), so an unreadable row costs a skipped seed, never an unbounded seed.
 */
export async function readMergeGateRerouteEpisodeFromStore(
  store: TaskStore,
  taskId: string,
): Promise<MergeGateRerouteEpisode | undefined> {
  const live = await store.getTask(taskId);
  return readMergeGateRerouteEpisode(live ?? undefined);
}

/**
 * Charge one accepted re-route. Written only AFTER the seed landed, exactly like the verdictless marker, so a
 * refused seed never spends the budget. A store without `updateTaskAtomic` cannot carry the register (the
 * same shape-of-store refusal `resetInReviewMergeRetry` reports as `"unavailable"`), so the bound is inert
 * there rather than the lane being broken — and a declined fence (the card moved under us) is simply a lost
 * charge, never a seed rollback: the seed already happened and its own continuation fence authorised it.
 */
export async function recordMergeGateRerouteSeed(
  store: TaskStore,
  taskId: string,
  gateId: string,
  now: number = Date.now(),
): Promise<void> {
  if (typeof store.updateTaskAtomic !== "function") return;
  try {
    await store.updateTaskAtomic(taskId, (current) => {
      if (!current || current.deletedAt) return null;
      return mergeGateRerouteSeedPatch(gateId, now, readMergeGateRerouteEpisode(current));
    });
  } catch (error) {
    // Telemetry of a lost charge only; the seed it describes already committed.
    log.warn(`Merge re-route register for ${taskId} could not be written: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * The ledger read this guard needs. `null` means the read SUCCEEDED and no attempt holds the live slot;
 * `undefined` means the ledger could not be read at all (no async data layer — a non-postgres store, or a
 * failed read). The distinction is not decoration: the two must not share a value, because a false "no live
 * attempt" is exactly the RUFU-452 false-evidence read this family refuses to act on.
 */
export type LiveReviewerAttemptReader = (taskId: string) => Promise<ReviewerRunRow | null | undefined>;

/*
FNXC:MergeRerouteBoundLeaseLiveness 2026-12-08-18:18 (RUFU-1411):
The live-slot predicate used to read only the three ledger columns (`running`, not invalidated, not
completed) and IGNORED `lease_expires_at`. Measured 2026-12-08 on RUFU-402: phantom row
`revrun_RUFU-402_r5` stayed "live" for ~3 h with an EXPIRED lease (15:12:16Z) and zero
`agent_task_sessions` rows, so this guard withheld the merge-gate re-seed as `reviewer-attempt-live`
on every pass and the card could only escape through an operator bypass.

The liveness question is now answered by the SAME named predicate the reaper
(`reconcile-stranded-reviewer-runs`, RUFU-1222) uses — `isReviewerRunLeaseDefended` — so the two lanes
cannot disagree about what an open row means: a row whose lease is in the future is defended by a
holder this process may not be able to observe and stays live; an expired, absent, or unparseable lease
defends nothing and the reaper reclaims exactly such rows. A row without a lease is therefore NOT live
here either: an absent deadline is an absence of a claim, never a claim of liveness. The cost of that
arm is bounded and known — a genuinely in-flight review whose row carries no lease can now cost one
wasted seed — while the unique index `task_reviewer_runs_live_unique` still makes a duplicated review
impossible. The session-proof classifier ("could a session still exist behind this row?") is
RUFU-1117's scope and deliberately NOT reimplemented here.
*/
/**
 * The live-slot predicate, spelled once: `status = 'running' AND invalidated_at IS NULL AND completed_at IS NULL`
 * AND the row's own lease still defends it (RUFU-1411 — a phantom row with an expired lease holds no slot).
 */
export function isLiveReviewerAttempt(
  row: ReviewerRunRow | null | undefined,
  nowMs: number = Date.now(),
): boolean {
  return !!row
    && row.status === "running"
    && row.invalidatedAt == null
    && row.completedAt == null
    && isReviewerRunLeaseDefended(row, nowMs);
}

/**
 * Default reader: the reviewer run ledger's own live-row lookup.
 *
 * A throw maps to `undefined` (unreadable), NOT to `null`. The guard is then inert for that pass and the
 * window budget stays the bound — which is safe rather than merely permissive, because a second LIVE attempt
 * is already impossible at the database level (`task_reviewer_runs_live_unique` rejects a second unfinished
 * row), so what an unreadable ledger can cost is a wasted seed, never a duplicated review.
 */
export async function readLiveReviewerAttempt(store: TaskStore, taskId: string): Promise<ReviewerRunRow | null | undefined> {
  try {
    return await findLiveReviewerRunForTask(store, taskId);
  } catch {
    return undefined;
  }
}

/** The card-facing sentence naming the park and its one remedy. It names no blocker prose and no verdict. */
export function mergeGateRerouteParkHistoryLine(gateId: string, rerouteCount: number, windowMinutes: number): string {
  return `[merge-reroute-budget] gate '${gateId}' re-seeded ${rerouteCount} times in ${windowMinutes} minutes and produced no gate result;`
    + ` automatic re-routing is stopped for this card — retry it to reopen the budget, or run the gate by hand`;
}

export type MergeGateRerouteParkOutcome = "parked" | "already-parked" | "declined";

/**
 * Author the park. One fenced `updateTaskAtomic` decides and writes in one statement, so the decision cannot
 * be made on a row that has already moved:
 *  - already paused (by this lane on an earlier pass, or by any other owner) → `already-parked`, no write,
 *    no row, no line;
 *  - operator hold (`userPaused`), soft delete, `autoMerge: false`, a confirmed landing, or a card that left
 *    the column this lane read → `declined`, nothing written;
 *  - otherwise the pause fields only. **`column` is never written and `moveTask` is never called**: an
 *    execution re-arm writes no lifecycle row (RUFU-308) and neither does this — containment means the card
 *    stays exactly where it stands and keeps refusing at the merge door.
 *
 * The History line and the audit row follow only a write that LANDED, so a declined fence cannot manufacture
 * a park nobody authorised.
 */
export async function parkMergeGateRerouteBudget(input: {
  store: TaskStore;
  task: Task;
  gateId: string;
  rerouteCount: number;
  windowMinutes: number;
  now?: number;
}): Promise<MergeGateRerouteParkOutcome> {
  const { store, task, gateId, rerouteCount, windowMinutes } = input;
  if (typeof store.updateTaskAtomic !== "function") return "declined";
  const columnRead = task.column;
  let outcome: MergeGateRerouteParkOutcome = "declined";
  let standingPauseWitnessed = false;
  try {
    const updated = await store.updateTaskAtomic(task.id, (current) => {
      if (!current || current.deletedAt) return null;
      // A card that is already paused is already stopped: no second park, no second row, no second line —
      // whether the pause is this lane's own from an earlier pass or another owner's.
      if (current.paused === true) {
        standingPauseWitnessed = true;
        return null;
      }
      if (current.userPaused === true || current.autoMerge === false) return null;
      if (current.mergeDetails?.mergeConfirmed === true) return null;
      // Drift fence: a card that changed lanes since this pass read it is owned by whoever moved it.
      if (current.column !== columnRead) return null;
      return { paused: true, pausedReason: MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON };
    });
    if (updated && updated.paused === true && updated.pausedReason === MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON) {
      outcome = "parked";
    } else if (standingPauseWitnessed) {
      outcome = "already-parked";
    }
  } catch {
    return "declined";
  }
  if (outcome !== "parked") return outcome;

  await store.logEntry(task.id, mergeGateRerouteParkHistoryLine(gateId, rerouteCount, windowMinutes)).catch(() => undefined);
  await emitBoundedRunAudit(store, {
    taskId: task.id,
    agentId: "merge-reroute",
    runId: generateSyntheticRunId("merge-gate-reroute-budget", task.id),
    domain: "database",
    mutationType: MERGE_GATE_REROUTE_BUDGET_PARKED_EVENT,
    target: task.id,
    // ids / counts / fixed enums only: no blocker sentence, no verdict, no gate output, no paths.
    metadata: {
      taskId: task.id,
      workflowStepId: gateId,
      rerouteCount,
      windowMinutes,
      outcome: "parked",
    },
  });
  return outcome;
}
