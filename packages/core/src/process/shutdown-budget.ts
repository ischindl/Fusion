/**
 * The shutdown budget — the one knob pair that decides how long a Fusion process may take to die.
 *
 * FNXC:BoundedShutdown 2026-11-23-05:45 (RUFU-928):
 * Measured three times on 2026-11-10 on the production host: a SIGTERM at 06:12:58 left the process
 * alive at 06:35 (22 minutes) when it finally reached embedded-postgres `stop()`; two controlled
 * SIGTERMs bounded at 150 s and at 90 s both needed SIGKILL. The graceful path had no reachable end
 * because every teardown step was an unbounded await and the only in-process ceiling was a 3 s unref'd
 * timer whose stall line was written only under `FUSION_DEBUG_SHUTDOWN`. A shutdown therefore needs a
 * BUDGET, stated in one place, that both the process and its supervisor read from the same numbers.
 *
 * Two knobs, and the ordering between them is the invariant:
 * - `FUSION_SHUTDOWN_BUDGET_MS` is the child's own global ceiling on the graceful path.
 * - `FUSION_SHUTDOWN_KILL_GRACE_MS` is the supervisor's wait before escalating SIGTERM to SIGKILL.
 * The grace must be strictly greater than the ceiling, otherwise the supervisor kills a child that was
 * still inside its own stated budget and the child's durable pending-list record is never written.
 * `resolveShutdownBudget` enforces that by construction rather than trusting the operator's arithmetic.
 *
 * The per-step budget defaults to `RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS` (2 s) so the step bound and the
 * audit-sink drain bound are one number, not two that can drift.
 */

/** Graceful-path ceiling when nothing overrides it: 10 s for the whole teardown, not per step. */
export const SHUTDOWN_BUDGET_MS_DEFAULT = 10_000;
/** Per-step bound. Matches `RUN_AUDIT_SINK_SHUTDOWN_DRAIN_MS` so one number governs both bounded waits. */
export const SHUTDOWN_STEP_BUDGET_MS_DEFAULT = 2_000;
/** Supervisor wait after forwarding SIGTERM, before escalating to SIGKILL. */
export const SHUTDOWN_KILL_GRACE_MS_DEFAULT = 15_000;
/** Smallest budget accepted from the environment. Below this the parse is treated as a mistake. */
export const SHUTDOWN_BUDGET_FLOOR_MS = 25;
/** Largest value accepted from the environment, so a typo cannot outlive a container's stop timeout. */
export const SHUTDOWN_BUDGET_CEILING_MS = 600_000;
/**
 * Minimum headroom kept between the child's ceiling and the supervisor's escalation. If an operator
 * sets the grace at or below the budget, the grace is raised to `budgetMs + this`, so the child always
 * gets its own stated chance to record what is holding it before it is killed from outside.
 */
export const SHUTDOWN_KILL_GRACE_HEADROOM_MS = 2_000;

export const FUSION_SHUTDOWN_BUDGET_MS_ENV = "FUSION_SHUTDOWN_BUDGET_MS";
export const FUSION_SHUTDOWN_KILL_GRACE_MS_ENV = "FUSION_SHUTDOWN_KILL_GRACE_MS";

/** Where the effective ceiling came from, so the durable record can say whether a knob was ever set. */
export type ShutdownBudgetSource = "default" | "env";

export type ShutdownBudget = {
  /** Global ceiling on the graceful teardown, in ms. */
  budgetMs: number;
  /** Bound applied to any single teardown step, always clamped to at most `budgetMs`. */
  stepBudgetMs: number;
  /** Supervisor's SIGTERM-to-SIGKILL grace, always strictly greater than `budgetMs`. */
  killGraceMs: number;
  /** Whether `budgetMs` was the default or an environment override. */
  ceilingSource: ShutdownBudgetSource;
};

/**
 * Parses one millisecond knob. Non-numeric, non-finite, non-positive, or out-of-range input falls back
 * to the caller's default instead of being trusted: a typo in a shutdown knob must not produce a
 * shutdown with no bound, which is precisely the defect this module exists to remove.
 */
export function parseShutdownMs(
  raw: string | undefined,
  fallback: number,
  bounds: { floor?: number; ceiling?: number } = {},
): number {
  if (raw === undefined || raw === null) return fallback;
  const trimmed = String(raw).trim();
  if (trimmed.length === 0) return fallback;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) return fallback;
  const floor = bounds.floor ?? SHUTDOWN_BUDGET_FLOOR_MS;
  const ceiling = bounds.ceiling ?? SHUTDOWN_BUDGET_CEILING_MS;
  if (parsed < floor || parsed > ceiling) return fallback;
  return parsed;
}

/**
 * Resolves the one budget pair from the environment, with the ordering invariant enforced.
 *
 * Grace is never returned at or below the ceiling: an operator who sets `KILL_GRACE_MS` below
 * `BUDGET_MS` gets `budgetMs + SHUTDOWN_KILL_GRACE_HEADROOM_MS`, because escalating inside the child's
 * own budget would destroy the only record of what hung. The clamp is upward-only, so a longer grace is
 * always honoured as written.
 */
export function resolveShutdownBudget(env: NodeJS.ProcessEnv = process.env): ShutdownBudget {
  const rawBudget = env[FUSION_SHUTDOWN_BUDGET_MS_ENV];
  const ceilingSource: ShutdownBudgetSource =
    rawBudget !== undefined && parseShutdownMs(rawBudget, SHUTDOWN_BUDGET_MS_DEFAULT) !== SHUTDOWN_BUDGET_MS_DEFAULT
      ? "env"
      : "default";
  const budgetMs = parseShutdownMs(rawBudget, SHUTDOWN_BUDGET_MS_DEFAULT);
  // The per-step bound is derived, not a third knob: two numbers that both claim to bound a step are two
  // numbers that can disagree, and the step bound above the global ceiling would be inert anyway.
  const stepBudgetMs = Math.min(SHUTDOWN_STEP_BUDGET_MS_DEFAULT, budgetMs);
  const rawGrace = parseShutdownMs(env[FUSION_SHUTDOWN_KILL_GRACE_MS_ENV], SHUTDOWN_KILL_GRACE_MS_DEFAULT);
  const killGraceMs = rawGrace > budgetMs ? rawGrace : budgetMs + SHUTDOWN_KILL_GRACE_HEADROOM_MS;
  return { budgetMs, stepBudgetMs, killGraceMs, ceilingSource };
}

// FNXC:BoundedShutdown 2026-12-13-02:50 (RUFU-928):
// The bounded-wait primitive shared by every shutdown authority that must WAIT on something it does not
// own: settle-or-timeout, never reject, timer unref'd so the wait itself cannot be the reason the
// process lives. Modelled on the module-local withinWindow in run-audit/audit-sink-writer.ts, which
// this card may not edit; a shutdown primitive must not acquire a dependency on the audit sink in order
// to bound itself, so the pattern is shared here instead of imported from there. Rejections settle the
// WINDOW (the caller decides what a failed stop means); a timeout resolves settled:false and the
// abandoned promise is never awaited again. The embedded stop wait and the startup-factory stop wait
// are the production consumers.
export function boundedSettle(ms: number, work: Promise<unknown>): Promise<{ settled: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) resolve({ settled: false });
    }, ms);
    timer.unref?.();
    void work.then(
      () => {
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true });
      },
      () => {
        settled = true;
        clearTimeout(timer);
        resolve({ settled: true });
      },
    );
  });
}
