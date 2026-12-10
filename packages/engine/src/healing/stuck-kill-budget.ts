/*
FNXC:StuckKillBudget 2026-12-09-23:21:
RUFU-901 measured incident: card GEDA-1092 held in-progress for 6 days with 0 own commits while its
agent-log holds 138 executor sessions. Every ~15 min the stuck detector disposed a step session, the
executor resumed the same node, and the loop repeated. The persisted stuck-kill count stayed 0 after
138 kills because the only production writers of `stuckKillCount` were the increments inside
`triage.ts handleStuckAbortRequeue` — the PLANNING lane — so the executor lane was effectively
unbudgeted and the in-place resume loop had no ceiling.

This module is the ONE charge seam every detector kill goes through, on every lane. It restores the
invariant the planner lane already had (one bounded budget, human-repairable escalation) under a new
name and a lifecycle-safe shape: the historical `checkStuckBudget` symbol stays deleted (its ban in
`legacy-tombstones.test.ts` recorded that stuck-session recovery was unbounded and could not park
work for a human — this seam never terminalizes and never moves a column).

Contract:
- `chargeStuckKillBudget` re-reads the row and increments `stuckKillCount` on the CANONICAL task id
  (step-session keys are compound; the counter is per card, never per step).
- The charge is idempotent per kill id: a second call with the same kill id replays the recorded
  count without a second increment.
- The write is wall-clock bounded (5 s). A reject, hang, or throw never throws into the kill path;
  it logs a warn and returns a `charge-failed` outcome.
- The limit resolves from `settings.maxStuckKills` with a floor of 1 and a default of 6 (the same
  rule `triage.ts` uses); a failed settings read falls back to 6.
- `applyStuckKillExhaustionPark` parks the card IN PLACE when the execution lane's count reaches the
  limit: failed status, `STUCK_LOOP_EXHAUSTED:` error, paused with the shared
  `STUCK_LOOP_EXHAUSTED_PAUSE_REASON`, `pausedByAgentId: "stuck-detector"`. Reusing the established
  vocabulary is what makes every existing reader — the wedge descriptor, the retry predicate,
  `fn_task_retry`, the plugin retry action, and `MANUAL_RETRY_RESET_COUNTER_KEYS` — already able to
  release the park. No column write, no `moveTask`, no requeue, no worktree/branch wipe: FN-207 and
  FN-217 lifecycle containment permits an in-place park only, and the existing resume gates
  (`run-implementation.ts` stuck-requeue branch, `mark-stuck-aborted.ts` forced resume) already
  refuse dispatch on a paused row, which is what stops the loop.
*/
import type { TaskStore } from "@fusion/core";
import { STUCK_LOOP_EXHAUSTED_PAUSE_REASON } from "@fusion/core";
import { createLogger } from "../logger.js";

const budgetLog = createLogger("stuck-kill-budget");

/**
 * Key-level episode record under `sourceMetadata`, written through `sourceMetadataPatch` so
 * unrelated provenance keys survive. Carries the kill id that produced the current count so a
 * duplicate delivery of the same kill event replays instead of charging twice.
 */
export const STUCK_KILL_BUDGET_EPISODE_METADATA_KEY = "stuckKillBudgetEpisode";

/**
 * The one spelling of the exhaustion error prefix. `triage.ts` imports this instead of copying the
 * sentence a second time, so the planning and execution parks cannot drift.
 */
export const STUCK_LOOP_EXHAUSTED_ERROR_PREFIX = "STUCK_LOOP_EXHAUSTED:";

/** Default limit, identical to the rule `triage.ts` has always used (`maxStuckKills ?? 6`). */
export const DEFAULT_STUCK_KILL_LIMIT = 6;

/**
 * Wall-clock bound on one charge/park write. The kill path must never wait longer than this on a
 * store that rejects, hangs, or throws; after the bound the outcome is `charge-failed` and the kill
 * proceeds (losing the charge is preferable to losing the session teardown). A write that lands
 * after the bound is still consistent: the episode's kill id makes a later retry replay it.
 */
export const STUCK_KILL_BUDGET_WRITE_TIMEOUT_MS = 5_000;

/** Which lane produced the kill. Attribution only — never a second counter. */
export type StuckKillLane = "planning" | "execution";

/** The detector's classification that produced the kill. */
export type StuckKillReason = "inactivity" | "loop" | "no-progress-churn";

export interface StuckKillBudgetEpisode {
  /** The kill id this episode was last charged for; duplicate deliveries replay. */
  lastKillId: string;
  /** The count after the charge this episode recorded. */
  count: number;
  lane: StuckKillLane;
  reason: StuckKillReason;
  /** ISO timestamp of the recorded charge. */
  at: string;
}

export interface ChargeStuckKillBudgetInput {
  store: TaskStore;
  /** The CANONICAL task id. Step-session keys are compound; the counter lives on the card. */
  taskId: string;
  lane: StuckKillLane;
  reason: StuckKillReason;
  /** Stable per-kill identity for idempotency. Same id twice charges once. */
  killId: string;
}

export type StuckKillChargeOutcome =
  /** The counter advanced (or replayed) and the result is durable. */
  | "charged"
  /** A previous charge for the same kill id was found; no second increment. */
  | "idempotent-replay"
  /** The row read or the write failed or hung. The kill proceeds unbudgeted for this one kill. */
  | "charge-failed";

export interface StuckKillChargeResult {
  outcome: StuckKillChargeOutcome;
  /** The count as it stands after this call (the recorded count for a replay/failure). */
  count: number;
  limit: number;
  /** True when `count >= limit`; the caller decides who escalates (execution parks, planning requeues). */
  exhausted: boolean;
}

export interface ApplyStuckKillExhaustionParkInput {
  store: TaskStore;
  taskId: string;
  count: number;
  limit: number;
}

export type StuckKillParkOutcome =
  /** The park write landed on a row that did not already carry the park. */
  | "parked"
  /** The row already carried the park; it stayed byte-identical and nothing new was emitted. */
  | "already-parked"
  /** The fenced write failed or hung; the caller reports it, the kill is unaffected. */
  | "park-failed";

/**
 * Run one store write under the wall-clock bound. Resolves `undefined` on timeout; rejections are
 * contained by the caller so a broken sink can never throw into the kill path.
 */
async function withBoundedWrite<T>(
  label: string,
  run: () => Promise<T>,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => run())(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), STUCK_KILL_BUDGET_WRITE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Resolve the configured limit: `maxStuckKills` with a floor of 1 and a default of 6. A failed
 * settings read falls back to 6 rather than refusing to charge — an unreadable budget must not make
 * kills uncountable.
 */
export async function resolveStuckKillLimit(store: TaskStore): Promise<number> {
  try {
    const settings = await store.getSettings();
    return Math.max(1, settings?.maxStuckKills ?? DEFAULT_STUCK_KILL_LIMIT);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    budgetLog.warn(`Failed to read maxStuckKills; using default ${DEFAULT_STUCK_KILL_LIMIT}: ${msg}`);
    return DEFAULT_STUCK_KILL_LIMIT;
  }
}

function readEpisode(task: { sourceMetadata?: Record<string, unknown> | null } | undefined): StuckKillBudgetEpisode | undefined {
  const episode = task?.sourceMetadata?.[STUCK_KILL_BUDGET_EPISODE_METADATA_KEY];
  if (!episode || typeof episode !== "object") return undefined;
  const candidate = episode as Partial<StuckKillBudgetEpisode>;
  if (typeof candidate.lastKillId !== "string" || typeof candidate.count !== "number") return undefined;
  return episode as StuckKillBudgetEpisode;
}

/**
 * Charge one stuck kill against the shared budget on the canonical card.
 *
 * Order: read the row, check the episode for a replay, then write `stuckKillCount + 1` together with
 * the key-level episode patch in one `updateTask` call. Every failure mode (missing row, missing
 * method, rejection, hang) degrades to `charge-failed` — the kill path stays alive by construction.
 */
export async function chargeStuckKillBudget(input: ChargeStuckKillBudgetInput): Promise<StuckKillChargeResult> {
  const { store, taskId, lane, reason, killId } = input;
  const limit = await resolveStuckKillLimit(store);

  let task: Awaited<ReturnType<TaskStore["getTask"]>> | undefined;
  try {
    if (typeof store.getTask !== "function") {
      budgetLog.warn(`Stuck-kill charge for ${taskId}: store has no getTask; charging failed`);
      return { outcome: "charge-failed", count: 0, limit, exhausted: false };
    }
    task = await withBoundedWrite(`getTask(${taskId})`, () => Promise.resolve(store.getTask(taskId)));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    budgetLog.warn(`Stuck-kill charge for ${taskId}: row read failed: ${msg}`);
    return { outcome: "charge-failed", count: 0, limit, exhausted: false };
  }
  if (!task) {
    budgetLog.warn(`Stuck-kill charge for ${taskId}: row unreadable (missing or hung read); charging failed`);
    return { outcome: "charge-failed", count: 0, limit, exhausted: false };
  }

  const current = task.stuckKillCount ?? 0;
  const episode = readEpisode(task);
  if (episode && episode.lastKillId === killId) {
    // Duplicate delivery of the same kill event: replay the recorded count, charge nothing.
    return { outcome: "idempotent-replay", count: episode.count, limit, exhausted: episode.count >= limit };
  }

  const next = current + 1;
  const patchedEpisode: StuckKillBudgetEpisode = {
    lastKillId: killId,
    count: next,
    lane,
    reason,
    at: new Date().toISOString(),
  };
  try {
    const written = await withBoundedWrite(`updateTask(${taskId})`, () => Promise.resolve(
      store.updateTask(taskId, {
        stuckKillCount: next,
        sourceMetadataPatch: { [STUCK_KILL_BUDGET_EPISODE_METADATA_KEY]: patchedEpisode },
      }),
    ));
    if (written === undefined) {
      budgetLog.warn(`Stuck-kill charge for ${taskId}: write hung past the bound; charging failed`);
      return { outcome: "charge-failed", count: current, limit, exhausted: current >= limit };
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    budgetLog.warn(`Stuck-kill charge for ${taskId}: write failed: ${msg}`);
    return { outcome: "charge-failed", count: current, limit, exhausted: current >= limit };
  }

  return { outcome: "charged", count: next, limit, exhausted: next >= limit };
}

/**
 * Park an execution-lane card in place once its stuck-kill budget is exhausted.
 *
 * Written through a fenced `updateTaskAtomic` that re-derives the live row: a card already carrying
 * the park stays byte-identical and returns `already-parked`, so repeated exhaustion reports emit
 * nothing new. The patch reuses the established vocabulary wholesale (see the module header) — this
 * function writes no column, calls no `moveTask`, and touches no worktree or branch metadata.
 */
export async function applyStuckKillExhaustionPark(input: ApplyStuckKillExhaustionParkInput): Promise<StuckKillParkOutcome> {
  const { store, taskId, count, limit } = input;
  if (typeof store.updateTaskAtomic !== "function") {
    budgetLog.warn(`Stuck-kill park for ${taskId}: store has no updateTaskAtomic; park not applied`);
    return "park-failed";
  }
  const exhaustedError = `${STUCK_LOOP_EXHAUSTED_ERROR_PREFIX} stuck detector killed ${taskId} ${count}/${limit} times without forward progress; the card is parked. Retry it (the board's Retry button, or the CLI "fn task retry ${taskId}") to clear the stuck-kill budget, lift this park, and resume the task.`;
  try {
    // Pre-check on a fresh row so an already-parked card is reported without a write; the fenced
    // updater re-derives the live row again, so a race between the two stays safe.
    if (typeof store.getTask === "function") {
      const live = await withBoundedWrite(`getTask(${taskId})`, () => Promise.resolve(store.getTask(taskId)));
      if (live && live.paused === true && live.pausedReason === STUCK_LOOP_EXHAUSTED_PAUSE_REASON) {
        return "already-parked";
      }
    }
    const written = await withBoundedWrite(`updateTaskAtomic(${taskId})`, () => Promise.resolve(
      store.updateTaskAtomic(taskId, (current) => {
        // Already carrying the park: stay byte-identical, emit nothing.
        if (current.paused === true && current.pausedReason === STUCK_LOOP_EXHAUSTED_PAUSE_REASON) {
          return null;
        }
        return {
          status: "failed",
          error: exhaustedError,
          paused: true,
          pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
          pausedByAgentId: "stuck-detector",
        };
      }),
    ));
    if (written === undefined) {
      budgetLog.warn(`Stuck-kill park for ${taskId}: fenced write hung past the bound`);
      return "park-failed";
    }
    return "parked";
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    budgetLog.warn(`Stuck-kill park for ${taskId}: fenced write failed: ${msg}`);
    return "park-failed";
  }
}