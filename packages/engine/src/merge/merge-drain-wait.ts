/**
 * Bounded wait for an in-flight AI-merge pass to settle before the engine tears it down.
 *
 * FNXC:MergeDrainOnStop 2026-11-27-21:05:
 * `ProjectEngine.stop()` used to go straight from raising `shuttingDown` to
 * "Abort active/pending merge work before tearing down sessions", so a stop that was nothing but a
 * redeploy destroyed merge work a reviewer had already approved. Measured on this host before the
 * change: 58 requested stops in 14 days (systemd `Stopping Fusion engine host`), every one reaching
 * `Stopped` within 1-3 s, while a merge pass takes p50 ~39 min. The only claimant that can resume a
 * paused episode is `recoverApprovedPreexistingAiMergeWorktree`, and it requires TWO recorded clean
 * approvals of the same candidate on an unmoved trunk — so a pass killed while holding its FIRST
 * approval had no claimant at all and had to earn it again (History census: one card with six
 * `AI merge review (pass 1)` lines and a single `pass 2` line). A bounded settle converts "killed
 * mid-pass, credit lost" into "finished, or at least checkpointed, before the process exits".
 *
 * Two properties this file must keep, because the other halves of the design live on other cards
 * (RUFU-844: a shutdown refusal must not terminalize the card; RUFU-970: approval credit keyed to
 * patch content rather than trunk position):
 *
 * 1. It never waits past `budgetMs`. The host unit's `TimeoutStopUSec` is 2 min, and a systemd
 *    `SIGKILL` is strictly worse than the abort this replaces: it loses the in-flight checkpoint
 *    write mid-transaction and can leave the merge worktree part-applied. So the ceiling is a
 *    deliberate share of that timeout, and unparseable configuration falls back to the default,
 *    never to "unbounded".
 * 2. It never waits when the lane is empty, and never waits twice. `stop()` is on every restart
 *    path, so an unconditional wait would slow every `systemctl stop` on the host for no reason; and
 *    a caller that already charged a drain budget (`RuntimeStopOptions.drainMs`, RUFU-328) passes it
 *    in as authoritative — including `0`, which means "already spent, do not wait".
 */

/** Default grace for one in-flight merge pass at stop. */
export const DEFAULT_MERGE_DRAIN_BUDGET_MS = 45_000;

/**
 * Hard ceiling on the grace. The host unit gets 120 s before SIGKILL, and the rest of `stop()`
 * (session dispose, lease release, store close) has to fit in what is left.
 */
export const MAX_MERGE_DRAIN_BUDGET_MS = 90_000;

const DEFAULT_POLL_MS = 500;
const MIN_POLL_MS = 50;
const MAX_POLL_MS = 2_000;

/**
 * Name for a merge body that is running before any id witness has been claimed.
 *
 * Without it, "body running, no id yet" would look like an empty lane and the wait would report an
 * instant settle for work that is very much in flight.
 */
export const MERGE_BODY_SENTINEL_ID = "(merge body)";

export interface MergeDrainResult {
  /** True when the in-flight set emptied inside the budget. */
  settled: boolean;
  /** Wall-clock actually consumed by the wait. */
  waitedMs: number;
  /** The clamped budget the wait was held to. */
  budgetMs: number;
  /** Task ids in flight at the first sample — what the caller pays for, settled or not. */
  observedTaskIds: string[];
  /** Task ids still in flight at the moment the wait gave up; empty when `settled`. */
  abandonedTaskIds: string[];
}

/**
 * Clamp a requested budget into `[0, MAX_MERGE_DRAIN_BUDGET_MS]`.
 *
 * A value that is not a finite number falls back to `fallback` rather than to 0 or to unbounded: the
 * failure mode of a typo in an env var must be the default behaviour, not a silent no-drain (which
 * reproduces the bug) and not an unbounded wait (which invites the SIGKILL this exists to avoid).
 */
export function resolveMergeDrainBudgetMs(
  raw: string | number | undefined | null,
  fallback: number = DEFAULT_MERGE_DRAIN_BUDGET_MS,
): number {
  if (raw === undefined || raw === null || raw === "") return Math.max(0, Math.floor(fallback));
  const parsed = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(parsed)) return Math.max(0, Math.floor(fallback));
  return Math.max(0, Math.min(MAX_MERGE_DRAIN_BUDGET_MS, Math.floor(parsed)));
}

/**
 * Poll `inFlightTaskIds` until it is empty or the budget is spent.
 *
 * Deliberately a poll over a caller-supplied witness rather than an event: the engine tracks an
 * in-flight merge through three separate fields (`activeMergeTaskId`, `mergeBodyInFlight`,
 * `coordinatorAdmittedMergeTaskIds`) and a fourth mechanism to signal settle would be a second
 * authority over the same fact — the shape that produced every drift in this series.
 */
export async function waitForMergeSettle(input: {
  inFlightTaskIds: () => Iterable<string>;
  budgetMs: number;
  pollMs?: number;
  /** Injectable for tests so the wait needs no real timers. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<MergeDrainResult> {
  const budgetMs = Math.max(0, Math.min(MAX_MERGE_DRAIN_BUDGET_MS, Math.floor(input.budgetMs)));
  const requestedPoll = input.pollMs ?? DEFAULT_POLL_MS;
  const pollMs = Math.max(MIN_POLL_MS, Math.min(MAX_POLL_MS, Math.floor(requestedPoll)));
  const now = input.now ?? Date.now;
  const sleep = input.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  const startedAt = now();
  const observedTaskIds = [...new Set(input.inFlightTaskIds())].filter(Boolean);
  if (observedTaskIds.length === 0) {
    return { settled: true, waitedMs: 0, budgetMs, observedTaskIds: [], abandonedTaskIds: [] };
  }
  if (budgetMs === 0) {
    return { settled: false, waitedMs: 0, budgetMs, observedTaskIds, abandonedTaskIds: observedTaskIds };
  }

  for (;;) {
    const current = [...new Set(input.inFlightTaskIds())].filter(Boolean);
    if (current.length === 0) {
      return {
        settled: true,
        waitedMs: Math.max(0, now() - startedAt),
        budgetMs,
        observedTaskIds,
        abandonedTaskIds: [],
      };
    }
    const elapsed = Math.max(0, now() - startedAt);
    if (elapsed >= budgetMs) {
      return { settled: false, waitedMs: elapsed, budgetMs, observedTaskIds, abandonedTaskIds: current };
    }
    await sleep(Math.min(pollMs, budgetMs - elapsed));
  }
}
