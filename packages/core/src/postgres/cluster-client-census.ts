/**
 * Cluster client census: what PostgreSQL itself says about the backends still
 * connected to an embedded cluster, read over the loopback socket.
 *
 * FNXC:ClusterClientCensus 2026-11-23-06:10 (RUFU-929):
 * Before this module existed, the only evidence a shutdown had about who was
 * still using the cluster was a process-local boolean (`ownsProcess`) plus a
 * `postmaster.pid` liveness probe. Neither can see a client. The outage this
 * closes: a process that spawned a postmaster was SIGTERMed, reached `stop()`
 * ~22 minutes later, and delivered SIGINT, which is PostgreSQL's SMART
 * shutdown class. Smart shutdown waits for every client backend to leave. The
 * backends still connected belonged to a SURVIVING Fusion process, so the wait
 * was forever and the shutdown hung until it was SIGKILLed. A second shape of
 * the same blindness is the boot flap: a transient capacity probe boots a
 * scoped backend, shuts it down ~350 ms later, and its shutdown is waiting for
 * clients belonging to the boot that is still in progress.
 *
 * The cluster answers this question directly and does not need to be trusted
 * to a guess: `pg_stat_activity` reports every client backend attached to the
 * postmaster regardless of which OS process opened it. This module asks that
 * question over a single, own-named, bounded session and returns counts.
 *
 * Two rules hold everywhere in this file:
 *  - It NEVER throws. Every failure becomes a `reach` class, because a census
 *    that cannot run is evidence of absence-of-evidence, not an error to
 *    handle, and a shutdown path must not acquire a new failure mode.
 *  - It NEVER returns or logs a connection string. A census runs against a URL
 *    that carries the cluster credential, and a driver error can echo parts of
 *    its target. The returned shape has no string field at all, so a leaked URL
 *    is unrepresentable rather than merely discouraged.
 */

import postgres from "postgres";

/**
 * `application_name` for the census session.
 *
 * FNXC:ClusterClientCensus 2026-11-23-06:10 (RUFU-929):
 * Every Fusion session self-reports a role through `application_name`
 * (`fusion-runtime:<project>`, `fusion-health:<project>`, `fusion-migration`)
 * and `/metrics` publishes per-role backend occupancy from it. The role set is
 * CLOSED (`POOL_SESSION_ROLES` in `metrics/domain-sampler.ts`), so a census
 * named `fusion-cluster-census` parses to no role, is invisible to the metrics
 * sampler, and cannot inflate a runtime or health occupancy gauge. It still
 * matches the neighbor `LIKE 'fusion-%'` census predicate, which is why the
 * predicate in this file subtracts it explicitly: two processes running a
 * census at once must not each count the other's probe as a live client, or
 * each would refuse to shut down forever waiting for the other's probe to
 * leave. That exclusion is this name's whole purpose.
 */
export const CLUSTER_CENSUS_APPLICATION_NAME = "fusion-cluster-census";

/** Bounded connect budget for the census session, in seconds (postgres.js unit). */
export const DEFAULT_CENSUS_CONNECT_TIMEOUT_SECONDS = 2;

/** Server-side statement cap for the census query, in milliseconds. */
export const DEFAULT_CENSUS_STATEMENT_TIMEOUT_MS = 2_000;

/**
 * Whether the cluster answered, and if not, which class of refusal it gave.
 *
 * FNXC:ClusterClientCensus 2026-11-23-06:10 (RUFU-929):
 * `starting-up` and `shutting-down` were one indistinguishable retry inside
 * `isClusterStartingUpError` (SQLSTATE 57P03 `cannot_connect_now` covers both,
 * plus `in recovery`). Collapsing them is harmless while the only consumer is
 * a readiness wait, and fatal once a shutdown has to decide whether to deliver
 * a signal: a cluster that is shutting down is ALREADY shutting down, and
 * adding a second signal to it is what corrupts a data directory. So the two
 * refusals are separate classes here, and a fourth `unknown` class names "we
 * reached it but could not count", which is not `unreachable`.
 */
export type ClusterReachState =
  | "ready"
  | "starting-up"
  | "shutting-down"
  | "unreachable"
  | "unknown";

/** A census result. Numbers and one closed enum; no free-text field exists. */
export interface ClusterClientCensus {
  readonly reach: ClusterReachState;
  /**
   * Client backends attached to the postmaster, cluster-wide (every database),
   * excluding this probe session and every other process's census session.
   * Meaningful only when `reach === "ready"`; zero otherwise because nothing
   * was read, and the reach class is what a consumer must branch on.
   */
  readonly liveClientBackends: number;
  /** Of `liveClientBackends`, those whose `application_name` starts `fusion-`. */
  readonly fusionClientBackends: number;
  /** Census sessions opened by OTHER processes. Excluded from the counts above. */
  readonly ownershipProbeBackends: number;
}

/** The minimum a caller needs from a database session; one query, one close. */
export interface CensusSession {
  query<Row>(text: string, params: readonly unknown[]): Promise<Row[]>;
  end(): Promise<void>;
}

/** Seam that opens the census session. Tests inject a fake; production uses postgres.js. */
export type CensusSessionFactory = (
  url: string,
  options: { connectTimeoutSeconds: number; statementTimeoutMs: number; applicationName: string },
) => CensusSession;

export interface ClusterCensusOptions {
  /** Override the session factory. Production leaves this unset. */
  readonly openSession?: CensusSessionFactory;
  readonly connectTimeoutSeconds?: number;
  readonly statementTimeoutMs?: number;
  /** Override the probe `application_name`. Only tests need this. */
  readonly applicationName?: string;
}

/**
 * The census query. `application_name IS DISTINCT FROM $1` keeps other
 * processes' probes out of the counts while still reporting how many there
 * were; `pid <> pg_backend_pid()` removes this session's own backend.
 * `backend_type = 'client backend'` is the whole point: a postmaster always
 * has background workers attached, and counting those as clients would make
 * every census non-zero and every shutdown refuse forever.
 */
const CENSUS_SQL = `
SELECT
  count(*) FILTER (WHERE application_name IS DISTINCT FROM $1)::int AS live_client_backends,
  count(*) FILTER (WHERE application_name LIKE 'fusion-%' AND application_name IS DISTINCT FROM $1)::int AS fusion_client_backends,
  count(*) FILTER (WHERE application_name = $1)::int AS ownership_probe_backends
FROM pg_stat_activity
WHERE backend_type = 'client backend'
  AND pid <> pg_backend_pid()
`;

interface CensusRow {
  live_client_backends?: number | string | null;
  fusion_client_backends?: number | string | null;
  ownership_probe_backends?: number | string | null;
}

function toCount(value: number | string | null | undefined): number {
  const n = typeof value === "string" ? Number.parseInt(value, 10) : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

/**
 * True when a connection failure is PostgreSQL refusing because the cluster is
 * already in its shutdown phase.
 *
 * FNXC:ClusterClientCensus 2026-11-23-06:10 (RUFU-929):
 * MESSAGE-scoped, unlike `isClusterStartingUpError`, which returns true for
 * SQLSTATE 57P03 on code alone. That breadth is correct for a readiness wait
 * ("not queryable yet, retry") and wrong for a stop decision: 57P03 is one code
 * for three different lifecycle phases, and the phase is only in the message
 * (`the database system is starting up` / `is in archive recovery or standby
 * mode` / `is shutting down`). Keying on the code would call a shutting-down
 * cluster "starting up" and a starting-up cluster "shutting down"; the only
 * honest discriminator is the text. `isClusterStartingUpError` is untouched and
 * still answers the broad question it was written for.
 *
 * The check is on the message only, deliberately without a code requirement:
 * the sentence is PostgreSQL's own and unambiguous, while some transports
 * (pg_ctl output, a wrapped driver error) carry the text without the SQLSTATE.
 */
export function isClusterShuttingDownError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /the database system is shutting down/i.test(message);
}

/**
 * True only when the transport answered "there is nothing at this socket":
 * `ECONNREFUSED` (the kernel refused because nothing is listening) or `ENOENT`
 * (no unix-socket file exists at the target path).
 *
 * FNXC:ClusterClientCensus 2026-11-24-18:46 (RUFU-929):
 * This predicate used to swallow every transport code — `ETIMEDOUT`,
 * `CONNECT_TIMEOUT`, `ECONNRESET`, `ECONNABORTED`, `EACCES`, `EHOSTDOWN`,
 * `EHOSTUNREACH`, `ENETUNREACH` — into `unreachable`. That was this card's own
 * wrong-axis error one level down. `unreachable` is not a neutral bucket: it is
 * the ONE census class the stop decision reads as positive evidence that zero
 * client backends exist (see `FNXC:ClusterOwnership` on `unreachable` in
 * `cluster-ownership.ts`), so it authorises a fast shutdown. A client connect
 * timeout or a mid-flight reset says only *this probe could not get an answer*,
 * which on a machine sick enough to stall a loopback connect is exactly what a
 * cluster with live backends looks like from the outside. Reading silence as
 * absence re-opened the outage through a timing hole: the stop would signal a
 * postmaster whose clients belong to a surviving process, and fast mode
 * disconnects those clients instead of waiting for them. `EACCES` is the clearest
 * case of the old bug — a socket that denies us permission proves the socket
 * EXISTS.
 *
 * The rule now matches the card's default: silence and refusal-for-cause are
 * inconclusive, fall through to `unknown`, and decide as "issue no signal"; only a
 * definitive socket-level non-existence is `unreachable`. A postmaster that really
 * did die is not orphaned by the tightening — the next census reads
 * `ECONNREFUSED`, and a rollback of this process's own start keeps its
 * `own-start-rollback` entitlement whatever the reach class says.
 */
function isSocketProvenAbsent(error: unknown): boolean {
  const { code } = (error ?? {}) as { code?: string };
  if (code === "ECONNREFUSED" || code === "ENOENT") return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  // Deliberately no bare "unix socket" match: EACCES arrives as
  // "permission denied on unix socket" and that sentence names a socket that
  // EXISTS. Only the non-existence wording counts.
  return /ECONNREFUSED|connect ENOENT|no such file or directory/i.test(message);
}

/** Classify a census failure. Order matters: the shutting-down text is also 57P03. */
function classifyCensusFailure(error: unknown): ClusterReachState {
  if (isClusterShuttingDownError(error)) return "shutting-down";
  if (isSocketProvenAbsent(error)) return "unreachable";
  // 57P03 starting-up / in-recovery, and every other inability to read: a connect
  // timeout, a reset, a permission denial, a routing refusal, a statement timeout,
  // too many connections. None of them is evidence about who is connected, so they
  // land in `unknown` and the stop decision issues no signal.
  const { code } = (error ?? {}) as { code?: string };
  if (code === "57P03") return "starting-up";
  if (/the database system is (starting up|in recovery|in archive recovery)/i.test(
    error instanceof Error ? error.message : String(error ?? ""),
  )) {
    return "starting-up";
  }
  return "unknown";
}

const emptyCounts = {
  liveClientBackends: 0,
  fusionClientBackends: 0,
  ownershipProbeBackends: 0,
};

const defaultOpenSession: CensusSessionFactory = (url, opts) => {
  const sql = postgres(url, {
    max: 1,
    connect_timeout: opts.connectTimeoutSeconds,
    idle_timeout: 10,
    prepare: false,
    connection: {
      application_name: opts.applicationName,
      statement_timeout: opts.statementTimeoutMs,
    },
    onnotice: () => {},
  });
  return {
    async query<Row>(text: string, params: readonly unknown[]) {
      // postgres types a statement with no generic parameter, so its parameter
      // list is `never[]`-typed; every value this module passes is a plain
      // primitive, and the cast is only about that inference, not about safety.
      return (await sql.unsafe(text, params as never[])) as unknown as Row[];
    },
    async end() {
      await sql.end({ timeout: 2 });
    },
  };
};

/**
 * Run one census against a cluster URL. Never throws, never logs, and returns
 * no string that could carry a credential.
 */
export async function probeClusterClients(
  url: string,
  options: ClusterCensusOptions = {},
): Promise<ClusterClientCensus> {
  const applicationName = options.applicationName ?? CLUSTER_CENSUS_APPLICATION_NAME;
  const openSession = options.openSession ?? defaultOpenSession;
  const connectTimeoutSeconds =
    options.connectTimeoutSeconds ?? DEFAULT_CENSUS_CONNECT_TIMEOUT_SECONDS;
  const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_CENSUS_STATEMENT_TIMEOUT_MS;

  let session: CensusSession | null = null;
  try {
    session = openSession(url, { connectTimeoutSeconds, statementTimeoutMs, applicationName });
    const rows = await session.query<CensusRow>(CENSUS_SQL, [applicationName]);
    const row = rows?.[0];
    if (!row) return { reach: "unknown", ...emptyCounts };
    return {
      reach: "ready",
      liveClientBackends: toCount(row.live_client_backends),
      fusionClientBackends: toCount(row.fusion_client_backends),
      ownershipProbeBackends: toCount(row.ownership_probe_backends),
    };
  } catch (error) {
    return { reach: classifyCensusFailure(error), ...emptyCounts };
  } finally {
    if (session) {
      try {
        await session.end();
      } catch {
        // The census already answered (or already refused); a failed close is
        // not new information and must not replace the result.
      }
    }
  }
}
