/**
 * Shared budget for the PostgreSQL health/integrity probe, so the transport and
 * the probe caller can never disagree about when a health statement must die.
 *
 * FNXC:PostgresHealthTransport 2026-09-26-00:40 (RUFU-301):
 * The health session is `max: 1`, so one abandoned probe read serializes every
 * later readiness read behind it. Measured on a 60k-task corpus the probe itself
 * costs 21.6 ms scoped (68.4 ms unscoped), so the 5 s budget is not a capacity
 * limit; the failures were lock-queued reads that the client gave up on while
 * PostgreSQL kept executing them. The session therefore carries a server-side
 * `statement_timeout` strictly below the probe budget: the database cancels its
 * own work at the deadline instead of leaving it on the shared session. The
 * margin keeps the server-side cancellation (which arrives as an error the
 * caller can classify) ahead of the client deadline.
 */

/** Default total budget for one dashboard PostgreSQL health probe. */
export const DEFAULT_HEALTH_PROBE_BUDGET_MS = 5_000;

/*
FNXC:PostgresHealthProbeTriState 2026-12-06-11:31 (RUFU-1370):
The budget itself was never the whole defect. Measured 2026-12-05, `:4041/api/health`
answered `corruptionDetected: true` with the sentence
`did not complete within its 3954ms stage budget (4030ms elapsed of a 5000ms probe)`
while `:4040/api/health` answered `status: "ok"` against the SAME database in the same
minute, and 2026-12-06T09:49:43Z showed `taskIdIntegrity.status: "error"` with
`anomalies: []` and a 4122 ms miss of a 3556 ms stage budget. Zero anomalies, no
unreachable server: a stage on a loaded host simply ran out of budget and the health
surface published that as CORRUPTION. Raising the budget would move the cliff and leave
the semantics wrong, so the budget is unchanged and the miss becomes a first-class,
machine-readable state carried by the producer that measured it.
*/

/**
 * Which stage of a PostgreSQL health probe produced no verdict.
 *
 * The vocabulary names the probe stages this codebase actually runs:
 * `connectivity` (the `ping` / `SELECT 1` round-trip), `server-health` (the
 * `pg_stat_database` read), and `task-id-integrity` (the task-ID detector).
 */
export type HealthProbeStage = "connectivity" | "server-health" | "task-id-integrity";

/**
 * Why a stage produced no verdict, as a closed set. Both values mean "no
 * measurement", never "the measurement found something".
 */
export type HealthProbeMissReason =
  /** The caller's stage deadline expired before the read answered. */
  | "stage-budget"
  /** The read itself stopped: server-side statement cancellation, driver error, dropped connection mid-read. */
  | "probe-aborted";

/**
 * Evidence that a probe stage could not be measured, so a reader never has to
 * infer a miss from an error sentence.
 *
 * `elapsedMs` and `budgetMs` are the two numbers the operator needs to tell "the
 * host was busy" from "the database is wedged"; they are recorded as numbers
 * because the 2026-12-05 incident left them only inside prose.
 */
export interface HealthProbeMiss {
  /** The stage that stopped, as a machine token. */
  stage: HealthProbeStage;
  /** Why it stopped. */
  reason: HealthProbeMissReason;
  /** Wall-clock milliseconds the stage actually ran before it was abandoned. */
  elapsedMs: number;
  /** Milliseconds this stage was allowed (the stage budget actually in force). */
  budgetMs: number;
  /** Total budget the whole probe was given, when one was enforced across stages. */
  probeBudgetMs?: number;
}

/**
 * PostgreSQL's SQLSTATE for `query_canceled` — the server's own answer to "a
 * budget ended this statement" (`statement_timeout`, `lock_timeout`, or an
 * explicit `pg_cancel_backend`).
 */
const QUERY_CANCELED_SQLSTATE = "57014";

/**
 * Decide whether an error means "the measurement was stopped" rather than "the
 * measurement found a problem".
 *
 * Reads the driver's SQLSTATE `code` first and only then PostgreSQL's fixed
 * server-generated sentence, walking the `cause` chain once. This is a
 * classifier over a live error object, not a matcher over stored prose: the
 * decision is made while the driver's structured error is still in hand, and
 * the sentence fallback exists because a wrapped or serialised driver error can
 * lose its `code` (the same pair `migration-stamping.ts` classifies as
 * `statement-cancelled`). A localised server message with a surviving `code`
 * still classifies correctly.
 *
 * @param error The caught value from a health-session read.
 * @returns True when the stage was stopped by a budget/cancel, false for every
 *          other error (including a refused connection, which IS a finding).
 */
export function isHealthProbeCancellation(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current != null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "object" && (current as { code?: unknown }).code === QUERY_CANCELED_SQLSTATE) {
      return true;
    }
    const text = current instanceof Error ? current.message : String(current);
    if (/canceling statement due to (?:statement|lock) timeout/i.test(text)) {
      return true;
    }
    current = current instanceof Error ? (current as { cause?: unknown }).cause : undefined;
  }
  return false;
}

/** How far below the probe budget the health session cancels its own statements. */
export const HEALTH_SESSION_STATEMENT_SAFETY_MARGIN_MS = 250;

/**
 * Server-side statement cap for the dedicated health session.
 *
 * The cap must be strictly below the caller's budget whenever that budget leaves
 * room for the safety margin, and it must never be zero or negative in any case:
 * PostgreSQL reads `statement_timeout = 0` as "never cancel", which would restore
 * the exact wedge this cap exists to prevent.
 *
 * @param budgetMs Total probe budget the caller will enforce.
 * @returns A positive timeout, at least one millisecond below that budget.
 */
export function healthSessionStatementTimeoutMs(
  budgetMs: number = DEFAULT_HEALTH_PROBE_BUDGET_MS,
): number {
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) {
    return healthSessionStatementTimeoutMs(DEFAULT_HEALTH_PROBE_BUDGET_MS);
  }
  const budget = Math.floor(budgetMs);
  return Math.max(
    1,
    Math.min(budget - HEALTH_SESSION_STATEMENT_SAFETY_MARGIN_MS, budget - 1),
  );
}
