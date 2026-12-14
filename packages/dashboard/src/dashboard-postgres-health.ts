import { resolve as resolvePath } from "node:path";
import {
  checkPostgresHealth,
  getSqliteMigrationState,
  detectTaskIdIntegrityAnomaliesAsync,
  DEFAULT_HEALTH_PROBE_BUDGET_MS,
  /*
  FNXC:TaskPrefixCorpusCoherence 2026-12-06-13:10 (RUFU-582):
  The health probe hands the detector this project's declared prefix, using the same shape rule every other
  surface uses, so "not declared" and "declared something malformed" cannot be conflated here either.
  */
  normalizeTaskPrefix,
  type AsyncDataLayer,
  type HealthProbeMiss,
  type HealthProbeMissReason,
  type HealthProbeStage,
  type TaskIdIntegrityReport,
  type TaskStore,
} from "@fusion/core";

/**
 * Why a health probe stopped, as an evidence class rather than a guess.
 *
 * FNXC:TaskIdIntegrityCanary 2026-09-26-00:55 (RUFU-301):
 * Every failure used to recommend "Restore PostgreSQL connectivity", which sent
 * operators to the wrong door: measured against an `ACCESS EXCLUSIVE` lock on
 * `project.tasks`, `pg_isready` answered `accepting connections` and `SELECT 1`
 * succeeded while the integrity reads timed out. A deadline expiry is proof the
 * measurement did not finish, not proof the server is down, so the two are now
 * separate classes and the recommended action follows the evidence.
 */
export type DashboardHealthFailureClass =
  /** No layer to probe (misconfiguration, or a store without a PostgreSQL layer). */
  | "unconfigured"
  /** PostgreSQL refused or dropped the connection itself. */
  | "unreachable"
  /** PostgreSQL was contacted, but a stage could not be measured inside its budget. */
  | "incomplete";

export type DashboardTaskIdIntegrityHealth =
  | TaskIdIntegrityReport
  | {
      status: "error";
      checkedAt: string;
      anomalies: [];
      error: string;
      failure: DashboardHealthFailureClass;
    };

export interface DashboardMigrationHealth {
  active: false;
  durableStatus: "running" | "failed";
  phase: "running" | "failed";
  label: string;
  lastError: string | null;
  migrationKey: string;
  updatedAt: string;
}

/*
FNXC:TaskIdIntegrityCanary 2026-09-26-01:50 (RUFU-301):
Pair invariant: `corruptionDetected: false` may never travel with a MEASURED
blocking error. Publishing it next to "the backend refused the connection" told
operators the canary had run and come back clean when the check had in fact found
a down database.

FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
RUFU-301 drew the second half of that invariant wrong and it is now corrected:
an unfinished measurement also failed closed to `true`, so a probe stage that
merely ran out of budget published CORRUPTION. Measured 2026-12-05, `:4041` answered
`corruptionDetected: true` with a stage-budget sentence while `:4040` answered
`status: "ok"` against the same database in the same minute, and 2026-12-06T09:49:43Z
showed `status: "error"` with `anomalies: []` and a 566 ms overshoot. Nothing was
corrupted; the check was slow. Three outcomes are now three states — corrupt
(`corruptionDetected: true`, unchanged and still loud), clean (both booleans
optimistic, unchanged), and NOT-MEASURED (`corruptionDetected: false`, `healthy`
un-flipped, and the miss published in `probeMiss` with its numbers).

The field stays a boolean rather than gaining a `null` "not measured" state:
every consumer of a corruption canary truthiness-checks it, so a nullable verdict
would read as falsy-clean at exactly those call sites. `null` is unnecessary
because the third state is signalled by its own field, `probeMiss`.
*/
/*
FNXC:PostgresHealth 2026-10-15-13:28 (RUFU-302):
The published health contract enumerates ONLY measured signals. This type used to
be `ReturnType<TaskStore["getDatabaseHealth"]>`, which dragged the store's
transient `isRunning` flag ("true while an asynchronous health check is in
progress") into an operator-facing API — both producers hardcoded it to `false`,
so it was a constant, not a measurement. RUFU-301's incident report read
`database.isRunning:false` as proof the database was dead; it proved nothing.
An open derivation is what let store bookkeeping reach the wire, so the shape is
now written out explicitly and `isRunning` is simply absent. The core store
snapshot keeps its internal probe-in-progress flag for its own use; it is
intentionally NOT published. `lastCheckedAt` stays `Date | null` here (the
producer's own clock) and serializes to an ISO string on the wire.
*/
export interface DashboardDatabaseHealth {
  healthy: boolean;
  corruptionDetected: boolean;
  corruptionErrors: string[];
  /**
   * The probe stage that produced no verdict, or null when every stage that ran
   * answered. Non-null is the third state: no corruption verdict was measured,
   * which is why it never travels with `corruptionDetected: true` and why
   * `corruptionErrors` stays empty beside it (that list is the corruption banner
   * list, so putting the miss sentence there would rebuild the defect).
   */
  probeMiss: HealthProbeMiss | null;
  lastCheckedAt: Date | null;
}

export interface DashboardPostgresHealthResult {
  database: DashboardDatabaseHealth;
  taskIdIntegrity: DashboardTaskIdIntegrityHealth;
  migration?: DashboardMigrationHealth;
}

/** Typed server-owned context for health probes that need project partitioning. */
export interface DashboardPostgresHealthContext {
  projectId?: string;
  probeTimeoutMs?: number;
}

/*
FNXC:TaskIdIntegrityCanary 2026-09-26-01:00 (RUFU-301):
The timeout sentence used to name the *total* probe budget, so a stage that had
2.5 s left and never finished still claimed it "timed out after 5000ms". That
misattribution made the budget look too small when the real problem was an
earlier stage consuming it, and it hid which stage to investigate. The error now
names its own stage, its own stage budget, and the elapsed time.

FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
This class is the ONLY place a stage sentence is composed. Production read
`PostgreSQL task-ID integrity probe PostgreSQL task-ID integrity probe did not
complete within its 3556ms stage budget …` because the label was written twice —
here and again at each call site, which prepended its own copy of the same
constant. The label now lives in the stage descriptor, the sentence is built once,
and call sites publish `error.message` verbatim; a call site that prepends the
label again is the regression this comment forbids.

The abort also carries the numeric `miss` record so the published payload does not
have to be parsed to learn how badly the stage overshot.
*/
class HealthProbeAbortError extends Error {
  /** The numeric evidence, or null for a stage whose stop is never published. */
  readonly miss: HealthProbeMiss | null;
  /** True when this stage's budget expired; false when its read died instead. */
  readonly timedOut: boolean;

  constructor(args: { message: string; miss: HealthProbeMiss | null; timedOut: boolean; cause?: unknown }) {
    super(args.message, args.cause === undefined ? undefined : { cause: args.cause });
    this.name = "HealthProbeAbortError";
    this.miss = args.miss;
    this.timedOut = args.timedOut;
  }
}

/** One stage of the health probe: a machine token plus the label that names it in prose. */
interface ProbeStageSpec {
  /**
   * Machine token published in `database.probeMiss`. Omit it for a stage whose
   * stop is deliberately never published — the advisory migration-status read —
   * so no stage token can exist on the wire that this probe does not produce.
   */
  stage?: HealthProbeStage;
  /** Operator-facing stage name. Used in exactly one sentence: the abort's own. */
  label: string;
}

const CONNECTIVITY_STAGE: ProbeStageSpec = { stage: "connectivity", label: "PostgreSQL health probe" };
const TASK_ID_INTEGRITY_STAGE: ProbeStageSpec = {
  stage: "task-id-integrity",
  label: "PostgreSQL task-ID integrity probe",
};
const MIGRATION_STAGE: ProbeStageSpec = { label: "PostgreSQL migration health probe" };

/** Build the numeric miss record for a stage, measuring elapsed time on demand. */
function probeMissRecord(
  stage: HealthProbeStage,
  reason: HealthProbeMissReason,
  startedAt: number,
  budgetMs: number,
  probeBudgetMs: number,
): HealthProbeMiss {
  return {
    stage,
    reason,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    budgetMs,
    probeBudgetMs,
  };
}

function withDeadline<T>(
  start: () => Promise<T>,
  remainingMs: number,
  stage: ProbeStageSpec,
  probeBudgetMs: number,
): Promise<T> {
  const startedAt = Date.now();
  const miss = (reason: HealthProbeMissReason, budgetMs: number): HealthProbeMiss | null =>
    stage.stage === undefined
      ? null
      : probeMissRecord(stage.stage, reason, startedAt, budgetMs, probeBudgetMs);
  const budgetSentence = (budgetMs: number, elapsedMs: number) =>
    `${stage.label} did not complete within its ${budgetMs}ms stage budget `
      + `(${elapsedMs}ms elapsed of a ${probeBudgetMs}ms probe)`;
  if (remainingMs <= 0) {
    return Promise.reject(new HealthProbeAbortError({
      message: budgetSentence(0, 0),
      miss: miss("stage-budget", 0),
      timedOut: true,
    }));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new HealthProbeAbortError({
      message: budgetSentence(remainingMs, Math.max(0, Date.now() - startedAt)),
      miss: miss("stage-budget", remainingMs),
      timedOut: true,
    })), remainingMs);
    // Start only while budget remains; a later stage must not queue a new DB
    // request after an earlier stage used the shared health-probe deadline.
    void start().then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error: unknown) => {
        clearTimeout(timer);
        reject(new HealthProbeAbortError({
          // The stage names itself once, here; the underlying failure keeps its
          // own words and stays reachable as `cause` for the connectivity class.
          message: `${stage.label} failed: ${errorMessage(error)}`,
          miss: miss("probe-aborted", remainingMs),
          timedOut: false,
          cause: error,
        }));
      },
    );
  });
}

/**
 * Classify a connectivity-stage failure that arrived as a THROWN error.
 *
 * A deadline expiry during the connectivity stage is `incomplete`: measured on
 * the wedged `max: 1` health session, polls 2 and 3 timed out here purely
 * because their `SELECT 1` queued behind an orphaned detector read, on a server
 * that answered `pg_isready` happily. A connection-level error is `unreachable`.
 *
 * FNXC:TaskIdIntegrityCanary 2026-09-26-04:20 (RUFU-301):
 * This is only the throw half of the connectivity verdict. `checkPostgresHealth`
 * reports an unreachable backend by RESOLVING a non-empty verdict list, so the
 * sibling classification for that shape lives at the call site below — a thrown
 * error and a resolved verdict list must not be collapsed into one path.
 *
 * FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
 * A stage whose read was cancelled is NOT a connectivity finding. The refusal
 * shapes below are what PostgreSQL itself reported (a refused or dropped
 * connection), and those stay loud; everything else — budget expiry, a cancelled
 * statement, an unread query — means no verdict was measured, which is the third
 * state and not a corruption claim.
 */
function classifyConnectivityError(error: unknown): DashboardHealthFailureClass {
  if (error instanceof HealthProbeAbortError) {
    if (error.timedOut) return "incomplete";
    return isConnectionRefusal(error.cause ?? error) ? "unreachable" : "incomplete";
  }
  return isConnectionRefusal(error) ? "unreachable" : "incomplete";
}

/**
 * PostgreSQL's own refusal shapes, as reported by the driver when the connection
 * is what failed. Matching the live error (never a stored sentence) keeps a
 * stalled measurement out of the loud class.
 */
function isConnectionRefusal(error: unknown): boolean {
  const message = errorMessage(error).toLowerCase();
  return /connect|econnrefused|econnreset|etimedout|enotfound|eai_again|network|socket|closed|terminat|pool|carry no command/.test(
    message,
  );
}

/** Resolve the production TaskStore layer while retaining an explicit integration override. */
export function resolveDashboardPostgresLayer(
  store: TaskStore,
  overrideLayer?: AsyncDataLayer,
): AsyncDataLayer | null {
  return overrideLayer ?? store.getAsyncLayer();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/*
FNXC:PostgresHealth 2026-07-14-23:45:
The dashboard health surface is a PostgreSQL readiness signal, not a legacy SQLite compatibility probe. Resolve the TaskStore-owned AsyncDataLayer by default, allow an explicit layer only as an integration override, and never report a clean verdict when connectivity or task-ID integrity could not be verified.

FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
"Never report clean" is not "report corruption". A refused connection degrades loudly;
 a stage that could not be measured degrades as NOT-MEASURED (`unmeasuredHealth`), with
 its elapsed/budget numbers in `database.probeMiss`.
*/
export async function evaluateDashboardPostgresHealth(
  store: TaskStore,
  overrideLayer?: AsyncDataLayer,
  context?: DashboardPostgresHealthContext,
): Promise<DashboardPostgresHealthResult> {
  /*
  FNXC:PostgresHealthTransport 2026-09-23-02:09:
  A liveness probe must stay independent of scheduler runtime-pool contention.
  Dedicated connectivity and integrity reads still degrade on actual failure or
  deadline expiry; migration state remains advisory and cannot make readiness fail.
  */
  const checkedAt = new Date();
  const timeoutMs = context?.probeTimeoutMs ?? DEFAULT_HEALTH_PROBE_BUDGET_MS;
  const deadlineMs = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, deadlineMs - Date.now());
  let layer: AsyncDataLayer | null = null;
  try {
    layer = resolveDashboardPostgresLayer(store, overrideLayer);
  } catch (error) {
    const message = `PostgreSQL health layer resolution failed: ${errorMessage(error)}`;
    return failedHealth(checkedAt, "unconfigured", message);
  }

  if (!layer) return failedHealth(checkedAt, "unconfigured", "PostgreSQL health layer unavailable");

  /*
  FNXC:TaskIdIntegrityCanary 2026-09-26-04:20 (RUFU-301):
  `checkPostgresHealth` never rejects for a dead backend: it catches the ping
  failure and RESOLVES `["PostgreSQL backend unreachable: connect ECONNREFUSED
  …"]` (same shape for a failed health query or `datallowconn = false`), and its
  contract obliges the caller to surface the DB-corruption banner (VAL-HEALTH-002)
  on a non-empty list. Dropping that list made a downed PostgreSQL fall through
  into the integrity stage, whose rejection was then published as
  `failure: "incomplete"` — "we reached the database, only the measurement is
  missing" — while the ECONNREFUSED evidence appeared nowhere and the generic
  corruption banner was suppressed. The stage's resolved verdict is therefore
  inspected, not discarded: it is connectivity evidence, so the original
  sentences ride into `corruptionErrors` verbatim and the loud banner stays up.
  Only a verdict with no findings and no miss means "connectivity measured clean,
  continue probing"; a verdict carrying a miss is the third state (RUFU-1370).
  */
  const connectivity = await withDeadline(
    () => checkPostgresHealth(layer),
    remaining(),
    CONNECTIVITY_STAGE,
    timeoutMs,
  ).then((verdict) => {
    if (verdict.findings.length > 0) {
      return { failure: "unreachable" as const, messages: verdict.findings, miss: null };
    }
    return verdict.miss
      ? { failure: "incomplete" as const, messages: [describeProbeMiss(verdict.miss)], miss: verdict.miss }
      : null;
  }).catch((error: unknown) => {
    const failure = classifyConnectivityError(error);
    const abort = error instanceof HealthProbeAbortError ? error : null;
    return {
      failure,
      // `abort.message` already names the stage once; prefixing it again is the
      // duplicated-label defect RUFU-1370 removes.
      messages: [abort ? abort.message : `PostgreSQL health check failed: ${errorMessage(error)}`],
      // A refusal is a measured finding and owns no miss record; only the
      // not-measured class publishes one, so the two states cannot overlap.
      miss: failure === "incomplete" ? abort?.miss ?? null : null,
    };
  });
  if (connectivity) {
    return connectivity.miss
      ? unmeasuredHealth(checkedAt, connectivity.miss, connectivity.messages)
      : failedHealth(checkedAt, connectivity.failure, ...connectivity.messages);
  }

  /*
  FNXC:TaskIdIntegrity 2026-09-23-01:47:
  Health must inspect one authoritative task-ID partition. Prefer the engine's
  typed project identity, then the bound data-layer identity; only a genuinely
  unbound caller retains the detector's intentional global diagnostic mode.
  */
  const taskIdIntegrityProjectId = context?.projectId?.trim() || layer.projectId?.trim() || undefined;

  /*
  FNXC:TaskPrefixCorpusCoherence 2026-12-06-13:10 (RUFU-582):
  The detector is now told what prefix this project DECLARES, which is what lets it separate the two prefix
  faults instead of reporting both as `task_row_outside_known_prefix`. The read is the existing merged
  settings read, not a new API, and it deliberately includes an INHERITED global/default value: `saneca`
  never chose `RUFU` per-project, it inherited it when its folder was reattached, and a read that only saw
  project-scoped settings would call that project undeclared and report nothing. A blank or unset prefix is
  passed as `undefined`, which means "not declared" and reports nothing -- the detector may not invent a
  declaration to contradict. A settings read that fails degrades to undeclared rather than dropping the
  whole integrity stage: the four pre-existing checks are still worth measuring.
  */
  let declaredTaskPrefix: string | undefined;
  try {
    declaredTaskPrefix = normalizeTaskPrefix((await store.getSettings()).taskPrefix);
  } catch {
    declaredTaskPrefix = undefined;
  }

  let taskIdIntegrity: DashboardTaskIdIntegrityHealth;
  const integrityStageBudgetMs = remaining();
  const integrityStageStartedAt = Date.now();
  try {
    taskIdIntegrity = await withDeadline(
      () => detectTaskIdIntegrityAnomaliesAsync(layer.healthDb, {
        projectId: taskIdIntegrityProjectId,
        declaredTaskPrefix,
      }),
      integrityStageBudgetMs,
      TASK_ID_INTEGRITY_STAGE,
      timeoutMs,
    );
  } catch (error) {
    /*
    The connectivity stage passed, so PostgreSQL is contactable; whatever stopped
    here (deadline, server-side cancellation, driver error) is an unfinished
    measurement, never a clean result — and never a corruption verdict either.

    FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
    This is the exact shape that reported corruption while the board had zero
    anomalies (`taskIdIntegrity.status: "error"`, `anomalies: []`,
    `corruptionDetected: true`, 4122 ms against a 3556 ms stage budget). It is now
    the third state: `corruptionDetected` false, `healthy` not flipped, and the
    elapsed/budget pair published in `database.probeMiss`.
    */
    const abort = error instanceof HealthProbeAbortError ? error : null;
    return unmeasuredHealth(
      checkedAt,
      abort?.miss ?? probeMissRecord(
        "task-id-integrity",
        "probe-aborted",
        integrityStageStartedAt,
        integrityStageBudgetMs,
        timeoutMs,
      ),
      // The abort already names the stage once, so it is published verbatim.
      [abort ? abort.message : `PostgreSQL task-ID integrity check failed: ${errorMessage(error)}`],
    );
  }

  try {
    const migration = await withDeadline(
      () => resolveDashboardMigrationHealth(store, layer, context),
      remaining(),
      MIGRATION_STAGE,
      timeoutMs,
    );
    return {
      database: healthyDatabase(checkedAt),
      taskIdIntegrity,
      ...(migration ? { migration } : {}),
    };
  } catch {
    // Migration status is advisory after connectivity and task-ID queries pass.
    return { database: healthyDatabase(checkedAt), taskIdIntegrity };
  }
}

/*
FNXC:MigrationStatusDashboard 2026-07-19-14:30:
After the real server is listening, durable running and failed markers are
incomplete cutovers, not live progress. The typed server context carries the
engine's bound project id, because TaskStore does not promise an ad-hoc getter;
otherwise preserve startup-factory's absolute-root migration-key shape. No
updated_at age threshold is valid because progress does not refresh it.
*/
async function resolveDashboardMigrationHealth(
  store: TaskStore,
  layer: AsyncDataLayer,
  context?: DashboardPostgresHealthContext,
): Promise<DashboardMigrationHealth | undefined> {
  const boundProjectId = context?.projectId?.trim() || undefined;
  const rootDir = typeof store.getRootDir === "function" ? store.getRootDir() : undefined;
  // Compatibility-only test/integration stores without a root cannot identify a project marker.
  if (!boundProjectId && !rootDir) return undefined;
  const migrationKey = boundProjectId
    ? `project:${boundProjectId}`
    : `project:${resolvePath(rootDir!)}`;
  const state = await getSqliteMigrationState(layer.db, migrationKey);
  if (state?.status !== "running" && state?.status !== "failed") return undefined;
  const status = state.status;
  const lastError = state.lastError;
  return {
    active: false,
    durableStatus: status,
    phase: status,
    label: status === "running"
      ? "SQLite → PostgreSQL migration incomplete (status: running). Do not delete legacy .fusion/fusion.db backups. Re-run migration or check logs."
      : `SQLite → PostgreSQL migration failed: ${lastError ?? "unknown error"}. Legacy SQLite files were retained as backups; see docs/storage.md and run 'fn db migrate' after fixing the error.`,
    lastError,
    migrationKey: state.migrationKey,
    updatedAt: new Date(state.updatedAt).toISOString(),
  };
}

function healthyDatabase(checkedAt: Date): DashboardDatabaseHealth {
  return {
    healthy: true,
    corruptionDetected: false,
    corruptionErrors: [],
    probeMiss: null,
    lastCheckedAt: checkedAt,
  };
}

/*
FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
The LOUD path: every builder here reports a finding the probe actually measured.
`failedHealth` is reached for `unconfigured` (no layer exists to probe) and
`unreachable` (the server refused or dropped the connection, or the database is
not accepting connections), and both keep `corruptionDetected: true` exactly as
RUFU-301 left them — this change narrows what counts as a finding, it does not
quiet a finding that was made. It carries no `probeMiss` because nothing about
these verdicts is unmeasured. The one residual `incomplete` caller is the
belt-and-braces arm where a stage stopped without producing any evidence at all:
with no numbers to publish, claiming clean would be the old blindness, so it fails
closed here and the publisher's own gate applies the same rule.
*/
function failedHealth(
  checkedAt: Date,
  failure: DashboardHealthFailureClass,
  ...errors: string[]
): DashboardPostgresHealthResult {
  const visibleErrors = errors.slice(0, 5);
  const error = visibleErrors.join("; ");
  return {
    database: {
      healthy: false,
      // A measured negative finding: an unreachable backend owns the corruption
      // banner (VAL-HEALTH-002). An unmeasured stage does NOT come here; it goes
      // to `unmeasuredHealth`, which leaves this boolean false.
      corruptionDetected: true,
      corruptionErrors: visibleErrors,
      probeMiss: null,
      lastCheckedAt: checkedAt,
    },
    taskIdIntegrity: {
      status: "error",
      checkedAt: checkedAt.toISOString(),
      anomalies: [],
      error,
      failure,
    },
  };
}

/*
FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370):
The third state: a stage could not be measured, so NO verdict exists — which is
neither "corrupt" nor "clean".

Three rules hold it apart from the other two, each one forced by the measured
failure this card removes:
- `corruptionDetected` stays false and `corruptionErrors` stays EMPTY. The miss
  sentence must not ride in the corruption list; that list is the corruption
  banner's content, and the 2026-12-05 report put a stage-budget sentence in it
  and an operator read "corruption".
- `healthy` is not flipped to false either. A stage that overshot its budget on a
  loaded host is not a negative finding about the database, and RUFU-301's own
  finding is that a deadline expiry is not proof the server is down.
- The evidence is the numeric `probeMiss` record, so the numbers are readable
  without parsing prose (elapsed 4030 vs budget 3954 was only in a sentence).

Honesty cost, stated plainly: `/api/health` still reports `status: "degraded"`
because `taskIdIntegrity.status` is `"error"` — the miss is never presented as a
healthy board, it is simply not presented as corruption.
*/
function unmeasuredHealth(
  checkedAt: Date,
  miss: HealthProbeMiss,
  messages: string[],
): DashboardPostgresHealthResult {
  const error = messages.slice(0, 5).join("; ");
  return {
    database: {
      healthy: true,
      corruptionDetected: false,
      corruptionErrors: [],
      probeMiss: miss,
      lastCheckedAt: checkedAt,
    },
    taskIdIntegrity: {
      status: "error",
      checkedAt: checkedAt.toISOString(),
      anomalies: [],
      error,
      failure: "incomplete",
    },
  };
}

const STAGE_PHRASES: Record<HealthProbeStage, string> = {
  connectivity: "connectivity",
  "server-health": "server-health",
  "task-id-integrity": "task-ID integrity",
};

/**
 * Human sentence for a miss that core's probe reported as data (`checkPostgresHealth`
 * returns findings and a numeric miss; it owns no prose). `database.probeMiss` is
 * the authority; this text exists only because `taskIdIntegrity.error` is a
 * human-readable field, and it names the stage exactly once.
 */
function describeProbeMiss(miss: HealthProbeMiss): string {
  const probeBudget = miss.probeBudgetMs === undefined ? "" : ` of a ${miss.probeBudgetMs}ms probe`;
  return `PostgreSQL ${STAGE_PHRASES[miss.stage]} read produced no verdict `
    + `(${miss.elapsedMs}ms elapsed of a ${miss.budgetMs}ms budget${probeBudget})`;
}
