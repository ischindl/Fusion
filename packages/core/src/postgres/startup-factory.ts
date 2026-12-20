/**
 * Runtime startup factory: construct a PostgreSQL-backed TaskStore.
 *
 * FNXC:RuntimeStartupWiring 2026-06-26-14:00:
 * This is the single startup entry point that production construction sites
 * (engine InProcessRuntime, dashboard project-store-resolver, CLI serve/
 * dashboard commands, desktop local-server/local-runtime) use to boot
 * PostgreSQL.
 *
 * The factory encapsulates the five-step backend boot sequence so individual
 * call sites do not each re-implement backend resolution, connection opening,
 * schema application, AsyncDataLayer construction, and dual-read harness
 * integration. The factory always returns a ready {@link BackendBootResult}
 * or throws an actionable startup error.
 *
 * Resolution rules (matching the mission architecture):
 *   - DATABASE_URL set (external mode): connect to the external PostgreSQL
 *     server, apply the schema baseline, construct the AsyncDataLayer. Returns
 *     a backend boot result.
 *   - DATABASE_URL unset (embedded mode): start the bundled embedded
 *     PostgreSQL, then proceed like external mode against the embedded URL.
 *     This is the DEFAULT production path — embedded PG is the zero-config
 *     backend, mirroring the zero-config SQLite experience it replaces.
 *   - DATABASE_URL unset AND FUSION_NO_EMBEDDED_PG=1: reject the obsolete
 *     configuration. SQLite files are accepted only as migration inputs.
 *
 * FNXC:BackendFlip 2026-06-26-14:05:
 * The default backend was flipped from SQLite to embedded PostgreSQL in this
 * change (feature flip-embedded-pg-default, cutover milestone). Previously
 * embedded PG required an explicit opt-in via FUSION_EMBEDDED_PG=1; now it is
 * the default. FUSION_EMBEDDED_PG=1 is still honored as a no-op alias for backward
 * compatibility (it cannot force embedded when DATABASE_URL is set, since
 * external mode always wins). The flip is safe because the embedded-postgres
 * platform binaries are now bundled for macOS/Linux/Windows (arm64/x64) and
 * the boot smoke has been updated to exercise the embedded path by default
 * with an initdb-aware health-check timeout.
 */

import { join, resolve } from "node:path";
import { existsSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { isValidSqliteDatabaseFile } from "../db/sqlite-validation.js";
import { createLogger } from "../process/logger.js";
import { describeErrorChain as describeSharedErrorChain } from "../process/error-message.js";
import { TaskStore } from "../store.js";
import {
  resolveBackend,
  resolveBackendWithOptions,
  describeBackendForLog,
  type ResolvedBackend,
} from "./backend-resolver.js";
import { redactConnectionString } from "./credential-redact.js";
import {
  createConnectionSet,
  createConnectionSetFromUrl,
  type PostgresConnections,
} from "./connection.js";
import { applySchemaBaseline, MIGRATION_BOOKKEEPING_TABLE } from "./schema-applier.js";
import {
  getSchemaMutationLockRequestCounts,
  type SchemaMutationLockRequestCounts,
} from "./advisory-locks.js";
import {
  deriveBootSchemaEndpointKeyForBackend,
  ensureBootSchemaVerification,
  getBootSchemaVerificationStats,
} from "./boot-schema-verification.js";
import type { RunAuditSinkHost } from "../run-audit/emit-bounded-run-audit.js";
/*
FNXC:BoundedShutdown 2026-12-13-03:05 (RUFU-928):
The shared bounded-wait primitive and the budget knobs. shutdown-budget.ts is dependency-free, so this
import cannot create a cycle with the startup factory. The embedded stop wait and the TaskStore close
wait are bounded with these; the wait on stop protects the NEXT process as much as this one, because
a replacement startup waits on the owner's stopCompletion and an unbounded stop blocks the next boot.
*/
import { boundedSettle, resolveShutdownBudget } from "../process/shutdown-budget.js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { createAsyncDataLayer, type AsyncDataLayer } from "./data-layer.js";
import {
  EmbeddedRuntimeStoppingError,
  registerEmbeddedRuntimeUrl,
  releaseEmbeddedRuntimeLease,
  type EmbeddedRuntimeLease,
} from "./active-backend-registry.js";
import { runLoadedPluginSchemaInitHooks, type LoadedPluginSchemaContract } from "./plugin-schema-hook.js";
import {
  decidePartitionDegradedBinding,
  describePartitionReconciliationRefusal,
  lookupRegisteredProjectIdByPath,
  ProjectPartitionRekeyError,
  rekeyFallbackProjectPartition,
  stampMigratedProjectRows,
} from "./migration-stamping.js";
import { assertProjectRootNotRelocated } from "../central/stale-root-guard.js";

// FNXC:RuntimeStartupWiring 2026-06-24-10:55:
// The embedded PostgreSQL lifecycle module imports the `embedded-postgres`
// package, which uses dynamic import() for platform-specific binaries
// (@embedded-postgres/linux-x64, etc.). Importing it statically would pull
// those unresolved dynamic imports into the CLI bundle (tsup/esbuild bundles
// @fusion/* with noExternal), breaking the build on platforms whose optional
// binary is absent. The embedded lifecycle is therefore loaded LAZILY via
// await import() only when embedded PG is actually used at runtime
// (DATABASE_URL unset AND FUSION_NO_EMBEDDED_PG not set — the default since
// the flip-embedded-pg-default change). The external (DATABASE_URL) and
// legacy SQLite-opt-out paths never touch it.
type EmbeddedLifecycleLike = {
  start(): Promise<ResolvedBackend>;
  stop(): Promise<void>;
  getOwnsProcess(): boolean;
};

const log = createLogger("startup-factory");

/*
FNXC:SchemaPhaseDisposition 2026-12-20-19:05 (RUFU-1324):
The backend.applySchema phase line names how the boot obtained its schema state, so the
RUFU-1324 incident class (a healthy boot silently taking the cluster-wide pair) is visible
in the ordinary startup log without reading run-audit:
- "acquired": THIS boot ran the locked pass and requested at least one advisory key;
- "joined": a concurrent boot won the verification and this boot only observed its result;
- "nothing-to-do": no lock was requested and no join happened — the lock-free probe found
  the schema healthy and the pass did nothing at all.
The disposition is derived from the two existing observation seams (the per-boot advisory
lock request counters and the boot verification burst coordinates); it adds no phase token,
no onBootStage payload field, and no change to SchemaMutationLockTimeoutError's wording or
value. Boundary, stated in the code comment: this is the schema pass describing its own
work, not in-flight phase enumeration (RUFU-988) and not the runtime-start silence before
the 600 s deadline (RUFU-1309).
*/
export type SchemaPhaseDisposition = "acquired" | "joined" | "nothing-to-do";

export function describeSchemaPhaseDisposition(input: {
  readonly lockRequests: SchemaMutationLockRequestCounts;
  readonly joinedObserved: boolean;
}): SchemaPhaseDisposition {
  if (input.lockRequests.sqliteMigrationState + input.lockRequests.schemaApplier > 0) {
    return "acquired";
  }
  return input.joinedObserved ? "joined" : "nothing-to-do";
}

/*
FNXC:PostgresSchema 2026-07-17-23:55:
Schema-backend failures were reported via err.message alone. Drizzle wraps
query failures in DrizzleQueryError, whose message is "Failed query: <full
SQL> params: ..." — for the schema baseline that is thousands of SQL lines
— while the REAL PostgresError lives in err.cause and was dropped. Field
reports (Windows desktop boot failures) were undiagnosable because every
surfaced log was query text with no error message. Walk the cause chain and
truncate giant messages so the actual failure always survives into the log.
*/
/*
FNXC:ErrorCauseChain 2026-08-26-08:14:
The walker moved to process/error-message.ts so every surface can use it — the dashboard's API error
path was still reporting `err.message` alone and dropping the same cause this function exists to
recover. Behaviour here is unchanged: outer-to-inner, 1200-char truncation, for LOGS.
*/
const describeErrorChain = (err: unknown): string => describeSharedErrorChain(err, { maxMessageLength: 1200 });

/**
 * FNXC:ProjectDataIsolation 2026-07-14-12:10:
 * An unregistered project still needs a stable, non-shared PostgreSQL partition. Derive a deterministic identity from its canonical root path so first-boot migration and every later runtime session select the same isolated rows without inventing cross-project ownership.
 */
function fallbackProjectIdForRoot(rootDir: string): string {
  return `local-${createHash("sha256").update(resolve(rootDir)).digest("hex").slice(0, 24)}`;
}

/**
 * FNXC:BackendFlip 2026-06-26-14:10:
 * Legacy opt-in environment variable for the bundled embedded PostgreSQL.
 * Since the default-flip (flip-embedded-pg-default), embedded PG is on by
 * default when DATABASE_URL is unset, so this variable is now a no-op alias
 * kept for backward compatibility with scripts/docs that still set it. It
 * cannot force embedded mode when DATABASE_URL is set (external always wins).
 */
/*
FNXC:HostDotenvBackendGuard 2026-12-07-22:08 (RUFU-795):
A schema-backend boot failure used to surface as a bare cause chain with no statement of WHICH
backend Fusion resolved or WHY a backend key was present. The measured RUFU-795 operator saw
`Error: startup-factory: failed to initialize PostgreSQL schema backend: connect ECONNREFUSED ...`
and could not tell that the host's `.env` DATABASE_URL had been adopted. These two sentences give
the failure its provenience: the resolved backend (credentials redacted, never the raw URL) and
the one remedy that names where backend-selection keys are allowed to come from.
*/

/**
 * Describe the resolved backend in one log-safe sentence for a boot failure.
 * Never includes the password (external runtime URL goes through credential redaction).
 */
export function describeStartupBackendProvenance(backend: ResolvedBackend | undefined): string {
  if (!backend) return "";
  if (backend.mode === "embedded") {
    return "Resolved backend: embedded PostgreSQL (DATABASE_URL unset; the embedded lifecycle provides the connection).";
  }
  const safeRuntime = backend.runtimeUrl ? redactConnectionString(backend.runtimeUrl) : "<unknown>";
  return `Resolved backend: external PostgreSQL from DATABASE_URL: ${safeRuntime}.`;
}

/**
 * The single remedy sentence that names where backend-selection keys are read from.
 * It always points at the process environment and the one opt-in that lets a cwd `.env`
 * participate, so an operator seeing ANY backend failure learns the provenance rule.
 */
export const STARTUP_BACKEND_KEY_REMEDY =
  "Backend-selection keys (DATABASE_URL, DATABASE_MIGRATION_URL) are read from the process environment (shell / service unit / launcher), not from a cwd .env file. If you intended Fusion to use a backend configured in a .env file in this directory, set FUSION_DOTENV_BACKEND=1 in the shell before starting Fusion.";

/** Optional provenience supplied by a boot-failure call site. */
export interface StartupBackendFailureContext {
  /** The backend Fusion resolved before the failure, so the message can name it. */
  readonly backend?: ResolvedBackend;
  /** The boot phase that failed (e.g. `schemaBackend`, `connect`, `applySchema`). */
  readonly phase?: string;
}

export async function formatPostgresSchemaBackendBootError(
  err: unknown,
  context: StartupBackendFailureContext = {},
): Promise<string> {
  const chain = describeErrorChain(err);
  const encodingHint = /has no equivalent in encoding/i.test(chain)
    ? " HINT: this embedded PostgreSQL cluster was created with a non-UTF-8 encoding inherited from the OS locale by an earlier Fusion version. It cannot be converted in place — stop Fusion, delete the embedded data directory (default: ~/.fusion/embedded-postgres/default), and start again so the cluster is recreated as UTF-8."
    : "";
  const { isWindowsBlockedNativeLibraryError, describeWindowsBlockedNativeLibraryError } =
    await import("./embedded-lifecycle.js");
  const blockedLibraryHint = isWindowsBlockedNativeLibraryError(chain)
    ? describeWindowsBlockedNativeLibraryError(chain)
    : "";
  /*
  FNXC:HostDotenvBackendGuard 2026-12-07-22:08 (RUFU-795):
  When the caller supplies the resolved backend (the production boot path always does), the
  failure names the backend, the failed phase, and the backend-key remedy. Without that context
  (bare formatter unit tests) the message keeps its historical shape byte-for-byte.
  */
  const provenance = describeStartupBackendProvenance(context.backend);
  if (!provenance) {
    return `startup-factory: failed to initialize PostgreSQL schema backend: ${chain}${encodingHint}${blockedLibraryHint}`;
  }
  const phaseNote = context.phase ? ` Failed phase: ${context.phase}.` : "";
  return (
    `startup-factory: failed to initialize PostgreSQL schema backend:${phaseNote} ` +
    `${provenance} Cause: ${chain}${encodingHint}${blockedLibraryHint} ${STARTUP_BACKEND_KEY_REMEDY}`
  );
}

export const EMBEDDED_PG_ENV = "FUSION_EMBEDDED_PG";

/**
 * FNXC:BackendFlip 2026-06-26-14:10:
 * Retired SQLite opt-out variable. It remains parseable so startup can return
 * a clear migration error instead of silently ignoring stale operator config.
 */
export const NO_EMBEDDED_PG_ENV = "FUSION_NO_EMBEDDED_PG";

/** Explicit process-level opt-in for starting Fusion against its test database. */
export const TEST_MODE_ENV = "FUSION_TEST_MODE";
/** External PostgreSQL target used only while Fusion test mode is active. */
export const TEST_DATABASE_URL_ENV = "FUSION_TEST_DATABASE_URL";
/** Optional direct migration target paired with FUSION_TEST_DATABASE_URL. */
export const TEST_DATABASE_MIGRATION_URL_ENV = "FUSION_TEST_DATABASE_MIGRATION_URL";

function isTruthyEnvValue(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

/**
 * Return true when the embedded PostgreSQL backend should be used in embedded
 * mode (DATABASE_URL unset).
 *
 * FNXC:BackendFlip 2026-06-26-14:15:
 * Post default-flip, embedded PG is the DEFAULT in embedded mode. The legacy
 * FUSION_EMBEDDED_PG opt-in is a no-op. A false result identifies obsolete
 * opt-out configuration that the startup factory rejects.
 *
 * A retired opt-out value is detected so startup can reject it with a clear
 * migration message. Everything else uses embedded PostgreSQL by default.
 *
 * @returns true when embedded PG should be used (the default); false when the
 *          operator explicitly opted out via FUSION_NO_EMBEDDED_PG=1.
 */
export function isEmbeddedPgRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return !isEmbeddedPgOptedOut(env);
}

/**
 * FNXC:BackendFlip 2026-06-26-14:15:
 * Detect obsolete FUSION_NO_EMBEDDED_PG configuration for diagnostics.
 */
export function isEmbeddedPgOptedOut(env: NodeJS.ProcessEnv = process.env): boolean {
  return isTruthyEnvValue(env[NO_EMBEDDED_PG_ENV]);
}

/**
 * The result of a successful PostgreSQL backend boot. The caller uses
 * `.taskStore` as the runtime store and must call `.shutdown()` during
 * process teardown to release the connection pool and (if started) stop the
 * embedded PostgreSQL process.
 */
export interface BackendBootResult {
  /** The PostgreSQL-backed TaskStore (constructed with an AsyncDataLayer). */
  readonly taskStore: TaskStore;
  /** The resolved backend descriptor (embedded or external). */
  readonly backend: ResolvedBackend;
  /** The constructed AsyncDataLayer (also reachable via taskStore.getAsyncLayer()). */
  readonly asyncLayer: AsyncDataLayer;
  /**
   * Release all backend resources: close the TaskStore (which closes the
   * AsyncDataLayer / connection pool) and stop the embedded PostgreSQL
   * process if one was started. Best-effort; errors are logged, not thrown.
   */
  shutdown(): Promise<void>;
  /**
   * FNXC:DesktopClosePolicy 2026-07-18-06:00:
   * Close the TaskStore/pools and release the runtime lease but LEAVE an
   * embedded postmaster running (disarming its process shutdown hook), for the
   * desktop "leave PostgreSQL running" quit choice. No-op difference from
   * shutdown() on external backends.
   */
  detachKeepingEmbedded(): Promise<void>;
}

/** PostgreSQL resources used by CentralCore before a project TaskStore exists. */
export interface CentralBackendLayerResult {
  readonly backend: ResolvedBackend;
  readonly asyncLayer: AsyncDataLayer;
  releaseConnections(): Promise<void>;
  shutdown(): Promise<void>;
}

interface SchemaBackendBootResult {
  readonly backend: ResolvedBackend;
  readonly connections: PostgresConnections;
  readonly embeddedLifecycle: EmbeddedLifecycleLike | null;
  readonly embeddedRuntimeLease: EmbeddedRuntimeLease | null;
  readonly embeddedRuntimeUrl: string | null;
  readonly embeddedOwnsProcess: boolean;
  /**
   * Pool closers the embedded stop decision drains before it reads the cluster.
   * Grows as later pools replace the bootstrap ones — see {@link PoolQuiescer}.
   */
  readonly poolQuiescers: PoolQuiescer[];
  /**
   * Slot the refusal record's audit sink is installed into once a store exists.
   * Shared by reference with the lifecycle built during boot.
   */
  readonly clusterAuditHost: ClusterAuditHost;
}

/**
 * Closes one set of this process's PostgreSQL client pools.
 *
 * FNXC:ClusterOwnership 2026-11-23-08:05 (RUFU-929):
 * The stop decision counts client backends attached to the CLUSTER, so a pool
 * this process still holds reads as a foreign user and every honest shutdown
 * would decline itself. The shutdown hook fires before any caller's own teardown
 * handler runs, so those backends are genuinely open at that moment — which is
 * precisely the ordering the outage needed reversed.
 *
 * A registry rather than a direct call because the pools are created at
 * different times than the lifecycle that must close them: the lifecycle exists
 * before the first pool does, and the pool that serves application traffic is a
 * DIFFERENT set than the administrative one that bootstrapped the schema.
 * Registration is therefore pushed as each set comes into existence, and the
 * lifecycle's seam drains the whole list. Every entry must be idempotent —
 * `PostgresConnections.close()` memoises its own promise — because the normal
 * shutdown path closes the same pools afterwards.
 */
export type PoolQuiescer = () => Promise<void>;

/**
 * Where a refused cluster stop records its row.
 *
 * FNXC:ClusterOwnership 2026-11-23-08:25 (RUFU-929):
 * A mutable holder rather than a store value because the lifecycle is built before
 * the store exists: the store opens on top of the cluster the lifecycle governs.
 * The slot is filled by `createTaskStoreForBackend` once the TaskStore is
 * constructed, and stays null on every path that never gets one — a refusal there
 * still logs, it just has nowhere durable to write.
 */
export type ClusterAuditHost = { store: RunAuditSinkHost };

export function registerPoolQuiescer(list: PoolQuiescer[], close: PoolQuiescer): void {
  list.push(close);
}

/**
 * Run every registered pool closer, newest first.
 *
 * The order matters only in the direction of safety: the pool serving live
 * application queries is registered last and closed first, so the census sees
 * the biggest drop earliest. A closer that throws is reported and skipped — one
 * pool that will not close must not prevent the others from closing, and the
 * decision downstream treats an un-quiesced lifecycle as unmeasured.
 */
export async function drainPoolQuiescers(list: readonly PoolQuiescer[]): Promise<void> {
  const failures: unknown[] = [];
  for (const close of [...list].reverse()) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new Error(
      `startup-factory: ${failures.length} PostgreSQL pool(s) did not close before the cluster stop decision`,
    );
  }
}

/**
 * FNXC:PostgresBackup 2026-07-16-12:40:
 * stop() only stops a postmaster owned by this lifecycle. The runtime registry
 * defers that owner stop until joined leases release, while joiner teardown
 * releases only its opaque lease. This keeps synchronous backup resolution
 * aligned with physical cluster liveness without logging the credential URL.
 */
/*
FNXC:BoundedShutdown 2026-12-13-03:05 (RUFU-928):
The recorded outcome of the bounded wait on the embedded stop. `settled` means stop() (and any lease
release it dragged along) returned; `timed-out` means the budget elapsed first and the wait was
abandoned. This bound protects the NEXT process, not only this one: active-backend-registry.ts makes a
replacement startup wait on the owner's stopCompletion (EmbeddedRuntimeStoppingError), so an unbounded
stop also blocks the next boot. There is deliberately ONE stop path - the bound stops waiting, it never
adds a second stop, and it does not touch the ownership, claim, or stop-mode decision RUFU-929 landed.
*/
export type EmbeddedStopWaitOutcome = "settled" | "timed-out";

async function stopEmbeddedRuntime(
  lifecycle: EmbeddedLifecycleLike | null,
  lease: EmbeddedRuntimeLease | null,
  runtimeUrl: string | null,
  ownsProcess: boolean,
): Promise<EmbeddedStopWaitOutcome> {
  const stopWork = (async (): Promise<void> => {
    if (!lease || !runtimeUrl) {
      await lifecycle?.stop();
      return;
    }
    if (ownsProcess) {
      await releaseEmbeddedRuntimeLease(lease, {
        stopOwner: async () => { await lifecycle?.stop(); },
      });
      return;
    }
    try {
      await lifecycle?.stop();
    } finally {
      await releaseEmbeddedRuntimeLease(lease);
    }
  })();
  const { budgetMs } = resolveShutdownBudget();
  const { settled } = await boundedSettle(budgetMs, stopWork);
  if (!settled) {
    // The abandoned wait stays abandoned: never awaited again. A stop that cannot answer within the
    // budget is the measured production hang shape (22 minutes to reach stop() on 2026-11-10), and the
    // surviving process must not inherit the tail. The cluster stop decision itself still runs inside
    // stop(); reclamation of an unfinished stop is RUFU-929's surface.
    log.warn(
      `startup-factory: embedded PostgreSQL stop wait did not settle within ${budgetMs}ms (stopWaitOutcome: timed-out); abandoning the wait`,
    );
    return "timed-out";
  }
  return "settled";
}

/**
 * FNXC:PostgresStartupLifecycle 2026-07-14-19:18:
 * Central-registry and project-store startup must share one backend-resolution,
 * embedded-lifecycle, administrative-connection, and schema-baseline path.
 * Callers retain ownership of the returned resources and may replace the
 * administrative pool with an RLS-bound runtime pool after migration.
 */
/*
FNXC:PostgresEmbedded 2026-07-18-01:10:
Issue #2286 auto-recovery. An embedded cluster initdb'd by an earlier version
on a non-UTF-8 OS locale (WIN1252/WIN1254) rejects the UTF-8 schema SQL with
`character ... has no equivalent in encoding`. Such a cluster can NEVER have
completed a boot: the whole baseline runs in one transaction whose query
string fails encoding conversion before execution, so no schema was applied
and the SQLite auto-migration (which runs after schema boot) never moved any
data. Deleting the data dir and re-initdb'ing (now forced UTF-8) is therefore
lossless — but only when proven, so recovery requires ALL of:
  1. embedded mode (Fusion owns the data dir),
  2. the encoding-conversion error signature,
  3. the live cluster confirming a non-UTF-8 server_encoding,
  4. zero tables in project/central/archive and no recorded migration
     versions (the never-successfully-booted state),
  5. this process owns the postmaster (never delete under a foreign owner).
One retry only; a second failure surfaces the manual re-init hint.
*/
class NonUtf8EmbeddedClusterError extends Error {
  constructor(readonly dataDir: string, override readonly cause: unknown) {
    super(`embedded cluster at ${dataDir} has a non-UTF-8 encoding and is empty; auto re-initializing`);
  }
}

/*
FNXC:PostgresStartupRace 2026-07-20-22:10:
Companion to embedded-lifecycle.ts's FNXC:PostgresStartupRace 2026-07-15-20:45
note: isAlreadyRunning() joins a data dir optimistically off postmaster.pid
without probing liveness (a stale pid file from a crash must still resolve to
a port, by design), and ensureJoinedDatabase() is explicitly best-effort —
"never convert an optimistic join into a hard startup failure". But nothing
downstream actually retried: a joiner that raced the true owner's TCP bind
(process started, postmaster.pid written and "database system is ready"
logged, but the listener not yet accepting) got exactly one shot at
createConnectionSetFromUrl(), which throws ECONNREFUSED, which
bootSchemaBackendOnce turns into a hard `startup-factory: failed to
initialize PostgreSQL schema backend` error — observed reproducibly via
`pnpm smoke:boot`'s isolated embedded-instance boot. This class marks that
one specific case (joined instance, i.e. embeddedOwnsProcess === false,
connection-refused) as retryable, mirroring the existing
NonUtf8EmbeddedClusterError one-retry pattern below.
*/
class JoinedInstanceUnreachableError extends Error {
  constructor(override readonly cause: unknown) {
    super("embedded postgres: joined instance was not yet accepting connections");
  }
}

/**
 * Matches a joined instance that is not (yet) queryable: TCP-level
 * connection-refused, or PostgreSQL's 57P03 "cannot connect now" rejection.
 *
 * FNXC:PostgresEmbedded 2026-07-23-10:40:
 * Issue #2411 (beta.4 follow-up): a joined instance running crash recovery on
 * an interrupted cluster LISTENS but rejects every connection with FATAL "the
 * database system is starting up" (57P03) until redo completes. That is the
 * same "not yet accepting connections" startup race as the ECONNREFUSED bind
 * window and must be retried, not surfaced as a hard schema-backend failure.
 */
function isConnectionRefusedError(chainText: string): boolean {
  return (
    /ECONNREFUSED/i.test(chainText) ||
    /the database system is (starting up|in recovery|shutting down)/i.test(chainText)
  );
}

/*
FNXC:PostgresEmbedded 2026-07-23-10:40:
Issue #2411 (beta.4 follow-up): one 500ms retry was not enough to outlast crash
recovery on an interrupted cluster — the boot gave up while redo was still
running and parked the dashboard in a manual-restart dead shell. Back off across
a bounded window (~15s of delay) so a recovering joined instance is given time
to finish; a genuinely dead target still fails, just slightly later.
*/
const JOINED_INSTANCE_RETRY_DELAYS_MS: readonly number[] = [500, 2_000, 4_000, 8_000];

/*
FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
Start/terminal pairing is expressed ONCE here, not at a dozen call sites: a region announces its
start (so a phase holding the clock at the deadline is nameable), then emits its terminal row on
BOTH the success and the failure exit. Regions with more than one exit use the pair directly;
regions wrapping a single await use `withBootStage`.
*/
function emitBootStart(
  onBootStage: CreateTaskStoreForBackendOptions["onBootStage"],
  phase: string,
): void {
  onBootStage?.({ phase, durationMs: 0, ok: true, state: "started" });
}

/** Announce a phase's start, run it, and emit its terminal row on both exits before rethrowing. */
async function withBootStage<T>(
  onBootStage: CreateTaskStoreForBackendOptions["onBootStage"],
  phase: string,
  run: () => Promise<T>,
): Promise<T> {
  emitBootStart(onBootStage, phase);
  const t0 = Date.now();
  try {
    const result = await run();
    onBootStage?.({ phase, durationMs: Date.now() - t0, ok: true });
    return result;
  } catch (error) {
    onBootStage?.({ phase, durationMs: Date.now() - t0, ok: false });
    throw error;
  }
}

/** Matches PostgreSQL's encoding-conversion failure raised by a non-UTF-8 cluster. */
export function isEncodingConversionError(chainText: string): boolean {
  return /has no equivalent in encoding/i.test(chainText);
}

/**
 * Prove the cluster is in the recoverable state: non-UTF-8 server encoding AND
 * no applied schema (no tables in Fusion's schemas, no migration versions).
 * Any query failure means "not proven" — the caller keeps the original error.
 */
async function isEmptyNonUtf8Cluster(db: PostgresJsDatabase<Record<string, never>>): Promise<boolean> {
  const encodingRows = (await db.execute(
    sql`SELECT current_setting('server_encoding') AS encoding`,
  )) as unknown as Array<{ encoding: string }>;
  const encoding = (encodingRows[0]?.encoding ?? "").toUpperCase();
  if (encoding === "UTF8" || encoding === "") return false;

  const tableRows = (await db.execute(sql`
    SELECT count(*)::int AS tables
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname IN ('project', 'central', 'archive') AND c.relkind = 'r'
  `)) as unknown as Array<{ tables: number }>;
  if ((tableRows[0]?.tables ?? 1) !== 0) return false;

  const versionRows = (await db.execute(sql`
    SELECT count(*)::int AS versions
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = ${MIGRATION_BOOKKEEPING_TABLE} AND c.relkind = 'r'
  `)) as unknown as Array<{ versions: number }>;
  if ((versionRows[0]?.versions ?? 0) !== 0) {
    const applied = (await db.execute(sql.raw(
      `SELECT count(*)::int AS applied FROM public.${MIGRATION_BOOKKEEPING_TABLE}`,
    ))) as unknown as Array<{ applied: number }>;
    if ((applied[0]?.applied ?? 1) !== 0) return false;
  }
  return true;
}

async function bootSchemaBackend(
  options: Pick<CreateTaskStoreForBackendOptions, "env" | "backend" | "embeddedPgRequested" | "embeddedDataDir" | "poolMax" | "globalSettingsDir" | "onBootStage">,
  bypassProjectIsolation = false,
): Promise<SchemaBackendBootResult> {
  let joinedRetryAttempt = 0;
  for (;;) {
    try {
      return await bootSchemaBackendOnce(options, bypassProjectIsolation);
    } catch (error) {
      if (error instanceof EmbeddedRuntimeStoppingError) {
        /*
        FNXC:PostgresLifecycle 2026-07-29-17:43:
        A replacement backend waits for the shared registry's actual owner-stop completion. Fixed backoff budgets can expire during a valid slow shutdown and turn orderly handoff into startup failure.
        */
        /*
        FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
        The completion handoff wait is an anonymous sleep inside schemaBackend; naming it keeps the
        account closed when a boot stalls on a valid slow owner-stop rather than on connect or schema.
        */
        emitBootStart(options.onBootStage, "joinedInstanceRetryBackoff");
        const backoffT0 = Date.now();
        try {
          await error.completion;
          options.onBootStage?.({ phase: "joinedInstanceRetryBackoff", durationMs: Date.now() - backoffT0, ok: true });
        } catch (waitError) {
          options.onBootStage?.({ phase: "joinedInstanceRetryBackoff", durationMs: Date.now() - backoffT0, ok: false });
          throw waitError;
        }
        continue;
      }
      if (
        error instanceof JoinedInstanceUnreachableError &&
        joinedRetryAttempt < JOINED_INSTANCE_RETRY_DELAYS_MS.length
      ) {
        const delayMs = JOINED_INSTANCE_RETRY_DELAYS_MS[joinedRetryAttempt];
        joinedRetryAttempt += 1;
        log.warn(
          "startup-factory: joined embedded postgres instance was not yet accepting connections " +
            "(startup race with the true owner's TCP bind, or crash recovery still running — " +
            "see FNXC:PostgresStartupRace 2026-07-20-22:10 and FNXC:PostgresEmbedded 2026-07-23-10:40). " +
            `Retrying in ${delayMs}ms (attempt ${joinedRetryAttempt}/${JOINED_INSTANCE_RETRY_DELAYS_MS.length}).`,
        );
        /*
        FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
        The bounded retry sleep is the second anonymous wait in this loop; both are named
        `joinedInstanceRetryBackoff` so repeated emissions remain attributable and the CLI account
        keeps its disjoint-coverage invariant.
        */
        emitBootStart(options.onBootStage, "joinedInstanceRetryBackoff");
        const retrySleepT0 = Date.now();
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        options.onBootStage?.({ phase: "joinedInstanceRetryBackoff", durationMs: Date.now() - retrySleepT0, ok: true });
        continue;
      }
      if (!(error instanceof NonUtf8EmbeddedClusterError)) throw error;
      log.warn(
        `startup-factory: embedded cluster at ${error.dataDir} was created with a non-UTF-8 OS-locale ` +
          `encoding by an earlier version and never completed a boot (issue #2286). ` +
          `Re-initializing it as UTF-8 and retrying once.`,
      );
      rmSync(error.dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return await bootSchemaBackendOnce(options, bypassProjectIsolation);
    }
  }
}

async function bootSchemaBackendOnce(
  options: Pick<CreateTaskStoreForBackendOptions, "env" | "backend" | "embeddedPgRequested" | "embeddedDataDir" | "poolMax" | "globalSettingsDir" | "onBootStage">,
  bypassProjectIsolation = false,
): Promise<SchemaBackendBootResult> {
  const env = options.env ?? process.env;
  const backend = options.backend ?? resolveBackend(env);
  const embeddedRequested = options.embeddedPgRequested ?? isEmbeddedPgRequested(env);
  if (backend.mode === "embedded" && !embeddedRequested) {
    throw new Error(
      "The SQLite opt-out has been removed. Unset FUSION_NO_EMBEDDED_PG and use embedded PostgreSQL, or configure DATABASE_URL.",
    );
  }

  let embeddedLifecycle: EmbeddedLifecycleLike | null = null;
  /*
  FNXC:ClusterOwnership 2026-11-23-08:05 (RUFU-929):
  Declared BEFORE the lifecycle because the lifecycle is built first and the pools
  it must close are built after it. The seam therefore closes over this list, not
  over a pool that does not exist yet.
  */
  const poolQuiescers: PoolQuiescer[] = [];
  /*
  FNXC:ClusterOwnership 2026-11-23-08:25 (RUFU-929):
  The refusal record needs a store, and the store is built on the cluster this
  lifecycle may have to refuse to stop. The holder exists so the slot can be
  filled once that store is real; until then a refusal logs and records nothing.
  */
  const clusterAuditHost: ClusterAuditHost = { store: null };
  let embeddedRuntimeLease: EmbeddedRuntimeLease | null = null;
  let embeddedRuntimeUrl: string | null = null;
  let embeddedOwnsProcess = false;
  let resolvedBackend = backend;
  let embeddedDataDir: string | null = null;
  /*
  FNXC:ClusterOwnership 2026-11-24-16:49 (RUFU-929):
  This branch is the whole external-mode contract: an external-mode boot claims
  nothing, censuses nothing, and signals nothing. Every cluster-lifecycle entry
  point (`claimClusterOwnership`, `probeClusterClients`, `decideClusterStopAction`,
  `deliverClusterShutdown`) sits behind the lifecycle constructed here and nowhere
  else in this file, so `embeddedLifecycle` staying null is what makes an external
  server safe: its postmaster is somebody else's process, and `pg_ctl stop` or a
  SIGTERM aimed at it would be an attack on a foreign database, not a shutdown.
  The operator's own container workaround for the shared-cluster outage lives on
  this side of the branch and must keep working untouched.
  */
  if (backend.mode === "embedded") {
    /*
    FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
    The embedded-PG bring-up (initdb/start/wait) previously emitted nothing, so a boot
    stalled there was unattributable. `embeddedStart` announces before it runs and emits
    its terminal on BOTH exits, so a deadline inside initdb names this phase IN-FLIGHT.
    */
    emitBootStart(options.onBootStage, "embeddedStart");
    const embeddedStartT0 = Date.now();
    try {
      const { EmbeddedPostgresLifecycle, defaultEmbeddedDataDir, DEFAULT_EMBEDDED_DATABASE, resolveEmbeddedMaxConnections } =
        await import("./embedded-lifecycle.js");
      const { GlobalSettingsStore } = await import("../config/global-settings.js");
      // Tests that boot an embedded backend intentionally do not have an
      // operator global-settings directory. Production always reads the shared
      // global preference before it starts the server.
      const configuredMaxConnections = process.env.VITEST === "true" && !options.globalSettingsDir
        ? undefined
        : (await new GlobalSettingsStore(options.globalSettingsDir).getSettings()).embeddedPostgresMaxConnections;
      /*
      FNXC:PostgresEmbedded 2026-07-22-23:55:
      Issue #2411: the unset default is platform-aware (win32 150, else 500) because
      Windows backends are separate processes and a 500-connection cap exhausts the
      desktop heap under load, killing forked backends with 0xC0000142 and taking the
      dashboard down. embeddedPostgresMaxConnections is deliberately undefined in
      DEFAULT_GLOBAL_SETTINGS so this server-side resolution can see "operator never
      set it" — a concrete schema default would be merged in by getSettings() and
      mask the platform choice.
      */
      const maxConnections = resolveEmbeddedMaxConnections(configuredMaxConnections);
      const dataDir = resolve(options.embeddedDataDir ?? defaultEmbeddedDataDir());
      embeddedDataDir = dataDir;
      log.log(`startup-factory: starting embedded PostgreSQL (data dir ${dataDir})`);
      embeddedLifecycle = new EmbeddedPostgresLifecycle({
        dataDir,
        database: DEFAULT_EMBEDDED_DATABASE,
        postgresFlags: ["-c", `max_connections=${maxConnections}`],
        onLog: (message) => log.log(message),
        onError: (error) => log.error(String(error)),
        /*
        FNXC:ClusterOwnership 2026-11-23-08:05 (RUFU-929):
        This is the wiring the stop decision needs and cannot fetch for itself:
        `connection.ts` is off-limits to the lifecycle, which has no handle on the
        application's pools, and the six `stopEmbeddedRuntime()` call sites inherit
        the seam from here without each being edited to pass one.
        */
        quiesceLocalClients: () => drainPoolQuiescers(poolQuiescers),
        /*
        FNXC:ClusterOwnership 2026-11-23-08:25 (RUFU-929):
        Late-bound for the same reason the pools are: the store that would carry the
        refusal row is opened on top of the cluster this object may decline to stop.
        */
        resolveAuditStore: () => clusterAuditHost.store,
      });
      try {
        resolvedBackend = await embeddedLifecycle.start();
        if (resolvedBackend.runtimeUrl) {
          embeddedRuntimeUrl = resolvedBackend.runtimeUrl;
          embeddedOwnsProcess = embeddedLifecycle.getOwnsProcess();
          embeddedRuntimeLease = registerEmbeddedRuntimeUrl(embeddedRuntimeUrl, {
            ownsProcess: embeddedOwnsProcess,
          });
        }
      } catch (error) {
        await embeddedLifecycle.stop().catch(() => undefined);
        if (error instanceof EmbeddedRuntimeStoppingError) throw error;
        throw new Error(
          `startup-factory: failed to start embedded PostgreSQL: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      options.onBootStage?.({ phase: "embeddedStart", durationMs: Date.now() - embeddedStartT0, ok: true });
    } catch (error) {
      options.onBootStage?.({ phase: "embeddedStart", durationMs: Date.now() - embeddedStartT0, ok: false });
      throw error;
    }
  }

  // FNXC:PostgresTuiLogging 2026-07-15-14:52: Do not repeat routine embedded
  // backend resolution in the TUI; external backend details remain useful
  // operator diagnostics and are logged with credentials redacted.
  if (resolvedBackend.mode === "external") {
    log.log(describeBackendForLog(resolvedBackend));
  }
  let connections: PostgresConnections | undefined;
  const openT0 = Date.now();
  /* FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988): the connect phase announces its start
     so a stall inside pool creation is nameable at the deadline, not only after it completes. */
  emitBootStart(options.onBootStage, "connect");
  try {
    connections = resolvedBackend.mode === "external"
      ? await createConnectionSet(env, {
          backend: resolvedBackend,
          poolMax: options.poolMax,
          bypassProjectIsolation,
        })
      : await createConnectionSetFromUrl(resolvedBackend, {
          poolMax: options.poolMax,
          env,
          bypassProjectIsolation,
        });
    /*
    FNXC:ClusterOwnership 2026-11-23-08:05 (RUFU-929):
    Register the bootstrap pools with the lifecycle's quiesce seam as soon as
    they exist. `close()` memoises its promise, so the normal shutdown path that
    closes these same pools later is unaffected by having them closed first.
    */
    registerPoolQuiescer(poolQuiescers, () => connections!.close());
    /*
    FNXC:BootPhaseAttribution 2026-09-23-06:55:
    STAS-251. Opening the pool and applying the schema have opposite failure signatures — a
    pool that cannot connect waits on the server, a schema apply waits on the cluster-wide
    advisory lock — and one combined number could not tell those apart. Measured separately so
    a future stall names its own phase.
    */
    log.log(`startup phase backend.connect: ${Date.now() - openT0}ms`);
    options.onBootStage?.({ phase: "connect", durationMs: Date.now() - openT0, ok: true });
    /* FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988): applySchema announces its start the
       moment connect ends, so a slow schema apply is IN-FLIGHT and attributable while it runs. */
    emitBootStart(options.onBootStage, "applySchema");
    const applyT0 = Date.now();
    /*
    FNXC:BootSchemaVerification 2026-11-28-06:32 (RUFU-1235):
    Every project boot used to call applySchemaBaseline directly, and that transaction's first
    statement takes the cluster-wide `fusion:sqlite-migration-state` advisory lock. Its payload is
    a fact about the DATABASE (bookkeeping markers, cluster schemas, the fixed built-in plugin hook
    set), so N projects in one process serialized on one exclusive key to re-confirm a fact the
    process already knew; the measured queue tail exceeded the 20 s bound and those projects lost
    their engine lanes (journal 2026-11-26 18:21:27-18:38:19 CET, five projects per boot).
    The verification is now shared per (process, endpoint): concurrent boots join ONE running pass,
    so no boot in this process ever queues behind a sibling's lock wait. A refusal is never
    remembered, so a project that lost the race is retried by the engine manager's existing bounded
    backoff, and the exclusive path stays the only writer of schema DDL - this wraps the boot call
    site only, and every other applySchemaBaseline caller (migrator, restore reconcile, tests) still
    runs it unshared. An endpoint we cannot name is verified unshared rather than folded onto a
    default key.

    FNXC:BootSchemaVerification 2026-12-17-19:25 (RUFU-1251):
    The endpoint-key choice below is one named function, `deriveBootSchemaEndpointKeyForBackend`
    in the seam module: the migration endpoint wins (mirroring the pool construction in
    `connection.ts`), and an unnameable endpoint gets a fresh key per boot. It used to be a local
    expression here pinned only by a source-text regex; the rule is now exercised directly by
    `__tests__/boot-schema-verification.test.ts` and the wiring assertion still proves this call
    site consumes it.

    FNXC:BootSchemaVerification 2026-11-28-09:58 (RUFU-1235 code review P0):
    The sharing is bounded to the burst and NOTHING WIDER. A completed verification is not cached, so
    a boot that arrives when no verification is running performs its own exclusive pass: the applier's
    payload is also the repair pass (a version whose bookkeeping marker is missing is re-run, its
    GRANTs re-issued, drifted schema re-added), and a process-lifetime success memo would have deleted
    that half for every boot after the first one here - including `startup-factory-integration.test.ts`
    's second boot, which exists to prove the repair. What the seam removes is the repetition, never
    the verification.

    FNXC:BootSchemaVerification 2026-11-28-08:15 (RUFU-1235):
    Read the journal line that follows as "this boot joined" versus "this boot acquired". A project that
    JOINED a verification another boot was already running logs a small duration; only the one boot that
    actually held the locks logs the few-hundred-millisecond (or, on a first boot, multi-minute) figure.
    A small number is therefore never evidence that this project's schema went unchecked - nothing here
    answers for a boot that arrives with no pass running, so a staggered isolated boot logs its own real
    pass duration again rather than a joiner's near-zero one. A refusal still logs
    `backend.applySchema FAILED after <n>ms` with the full cause chain, because a joined boot sees the
    winner's throw unchanged.
    */
    // Captured for the closure: `connections` is a re-assigned `let` in this scope, so the deferred
    // verify must name the pool it was handed rather than re-read the binding later.
    const migrationPool = connections.migration;
    /*
    FNXC:BootPhaseAdvisoryRequests 2026-12-18-22:31 (RUFU-1272):
    RUFU-1272 made the pair lazy: a healthy boot requests neither key. The phase attribution now
    carries the per-boot request delta so the zero-request claim is measured from the existing
    surface (the log line and the onBootStage payload) instead of asserted. Counts only - no
    endpoint identity, no paths, no timings beyond the phase's own durationMs.
    */
    const lockRequestsBefore = getSchemaMutationLockRequestCounts();
    const verificationHitsBefore = getBootSchemaVerificationStats().hits;
    await ensureBootSchemaVerification({
      endpointKey: deriveBootSchemaEndpointKeyForBackend(resolvedBackend),
      verify: () => applySchemaBaseline(migrationPool),
    });
    const lockRequestsAfter = getSchemaMutationLockRequestCounts();
    const advisoryLockRequests: SchemaMutationLockRequestCounts = {
      sqliteMigrationState:
        lockRequestsAfter.sqliteMigrationState - lockRequestsBefore.sqliteMigrationState,
      schemaApplier: lockRequestsAfter.schemaApplier - lockRequestsBefore.schemaApplier,
    };
    const phaseDisposition = describeSchemaPhaseDisposition({
      lockRequests: advisoryLockRequests,
      joinedObserved: getBootSchemaVerificationStats().hits - verificationHitsBefore > 0,
    });
    log.log(
      `startup phase backend.applySchema: ${Date.now() - applyT0}ms (disposition: ${phaseDisposition}; `
        + `advisory lock requests: sqlite-migration-state=${advisoryLockRequests.sqliteMigrationState}, `
        + `schema-applier=${advisoryLockRequests.schemaApplier})`,
    );
    options.onBootStage?.({
      phase: "applySchema",
      durationMs: Date.now() - applyT0,
      ok: true,
      advisoryLockRequests,
    });
    return {
      backend: resolvedBackend,
      connections,
      embeddedLifecycle,
      embeddedRuntimeLease,
      embeddedRuntimeUrl,
      embeddedOwnsProcess,
      poolQuiescers,
      clusterAuditHost,
    };
  } catch (error) {
    /*
    FNXC:BootPhaseAttribution 2026-09-23-06:55:
    STAS-251. Until now only the successful path was timed, so every boot that ended in a
    throw left no elapsed time and no reason in the log — which is exactly the boot an operator
    has to diagnose. Whether the pool or the schema apply is on screen is already known here.
    */
    const failedPhase = connections ? "applySchema" : "connect";
    /*
    FNXC:BootStageRefusalGaps 2026-12-18-22:31 (RUFU-1272):
    applySchemaBaseline attaches the probe's closed gap reasons to the SchemaMutationLockTimeoutError
    it re-throws; the failure payload carries them so the refusal names the structure that was
    behind, while the warn line's describeErrorChain carries the same enrichment in the message.
    */
    const schemaGaps = (error as { schemaGaps?: readonly string[] }).schemaGaps;
    options.onBootStage?.({
      phase: failedPhase,
      durationMs: Date.now() - openT0,
      ok: false,
      ...(schemaGaps && schemaGaps.length > 0 ? { schemaGaps } : {}),
    });
    log.warn(`startup-factory: backend.${failedPhase} FAILED after ${Date.now() - openT0}ms: ${describeErrorChain(error)}`);
    /*
    FNXC:PostgresEmbedded 2026-07-18-01:10:
    Classify the #2286 non-UTF-8-cluster state while the connection is still
    open (the proof queries need it), then tear down before signalling the
    retry wrapper. Never recover a joined instance (embeddedOwnsProcess false):
    deleting a data dir under a foreign postmaster is not ours to do.
    */
    let recoverable = false;
    if (
      embeddedLifecycle !== null &&
      embeddedOwnsProcess &&
      connections !== undefined &&
      embeddedDataDir !== null &&
      isEncodingConversionError(error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error))
    ) {
      recoverable = await isEmptyNonUtf8Cluster(connections.migration).catch(() => false);
    }
    /*
    FNXC:PostgresStartupRace 2026-07-20-22:10:
    A joined (not owned) embedded instance that fails with a connection-refused
    is the documented startup race (embedded-lifecycle.ts FNXC:PostgresStartupRace
    2026-07-15-20:45): we joined off postmaster.pid before the true owner's
    listener was accepting connections. This is retryable — see bootSchemaBackend's
    JoinedInstanceUnreachableError handling — rather than a hard failure.
    */
    const joinedConnectionRefused =
      embeddedLifecycle !== null &&
      !embeddedOwnsProcess &&
      isConnectionRefusedError(error instanceof Error ? `${error.message} ${String(error.cause ?? "")}` : String(error));
    await connections?.close().catch(() => undefined);
    await stopEmbeddedRuntime(
      embeddedLifecycle,
      embeddedRuntimeLease,
      embeddedRuntimeUrl,
      embeddedOwnsProcess,
    ).catch(() => undefined);
    if (recoverable && embeddedDataDir !== null) {
      throw new NonUtf8EmbeddedClusterError(embeddedDataDir, error);
    }
    if (joinedConnectionRefused) {
      throw new JoinedInstanceUnreachableError(error);
    }
    throw error;
  }
}

export interface StartupDatabaseOptions {
  readonly testDatabaseMode: boolean;
  readonly backend: ResolvedBackend;
  readonly embeddedDataDir?: string;
}

/**
 * Resolve the database target before any schema, registry, or project write.
 *
 * Test mode is a storage boundary, not only a model-selection flag. A persisted
 * global `testMode: true` (or FUSION_TEST_MODE=1) therefore ignores the normal
 * DATABASE_URL. Operators may provide FUSION_TEST_DATABASE_URL for a dedicated
 * external database; otherwise Fusion uses a separate embedded cluster under
 * `<global settings>/embedded-postgres/test`.
 *
 * An explicit `backend` or `embeddedDataDir` remains authoritative for focused
 * tests and programmatic embeddings.
 */
export async function resolveStartupDatabaseOptions(
  options: Pick<CreateTaskStoreForBackendOptions, "env" | "backend" | "embeddedDataDir" | "globalSettingsDir"> = {},
): Promise<StartupDatabaseOptions> {
  const env = options.env ?? process.env;
  let globalTestMode = false;

  // Vitest callers without a threaded temp global dir intentionally avoid the
  // real operator settings file. Production and callers with an explicit dir
  // can safely read the file-backed bootstrap setting before PostgreSQL opens.
  const runningVitest = process.env.VITEST === "true";
  if (options.globalSettingsDir || !runningVitest) {
    const { GlobalSettingsStore } = await import("../config/global-settings.js");
    globalTestMode = (await new GlobalSettingsStore(options.globalSettingsDir).getSettings()).testMode === true;
  }

  const testDatabaseMode = isTruthyEnvValue(env[TEST_MODE_ENV]) || globalTestMode;
  if (!testDatabaseMode) {
    return {
      testDatabaseMode: false,
      backend: options.backend ?? resolveBackend(env),
      ...(options.embeddedDataDir ? { embeddedDataDir: options.embeddedDataDir } : {}),
    };
  }

  const backend = options.backend ?? resolveBackendWithOptions({
    databaseUrl: env[TEST_DATABASE_URL_ENV] ?? null,
    databaseMigrationUrl: env[TEST_DATABASE_MIGRATION_URL_ENV] ?? null,
  });
  if (backend.mode === "external") {
    return {
      testDatabaseMode: true,
      backend,
      ...(options.embeddedDataDir ? { embeddedDataDir: options.embeddedDataDir } : {}),
    };
  }

  let globalDir = options.globalSettingsDir;
  if (!globalDir) {
    const { resolveGlobalDir } = await import("../config/global-settings.js");
    globalDir = resolveGlobalDir();
  }
  return {
    testDatabaseMode: true,
    backend,
    embeddedDataDir: options.embeddedDataDir ?? join(globalDir, "embedded-postgres", "test"),
  };
}

/**
 * Open an unscoped PostgreSQL layer for the central project/node registry.
 *
 * FNXC:CentralPostgresCutover 2026-07-14-17:12:
 * CentralCore is used by project discovery and node commands before any
 * project-scoped TaskStore exists. It therefore needs a first-class backend
 * bootstrap that applies the shared schema without inventing a project root or
 * constructing a dead SQLite CentralDatabase. Embedded instances are reused by
 * the lifecycle registry, while each caller owns only its connection pool.
 */
export async function createCentralBackendLayer(
  options: Pick<CreateTaskStoreForBackendOptions, "env" | "backend" | "embeddedPgRequested" | "embeddedDataDir" | "poolMax" | "globalSettingsDir"> = {},
): Promise<CentralBackendLayerResult> {
  const databaseOptions = await resolveStartupDatabaseOptions(options);
  const boot = await bootSchemaBackend({
    ...options,
    backend: databaseOptions.backend,
    ...(databaseOptions.embeddedDataDir ? { embeddedDataDir: databaseOptions.embeddedDataDir } : {}),
  }, true);
  const {
    backend: resolvedBackend,
    connections,
    embeddedLifecycle,
    embeddedRuntimeLease,
    embeddedRuntimeUrl,
    embeddedOwnsProcess,
  } = boot;
  try {
    /*
    FNXC:CentralPostgresCutover 2026-07-14-19:06:
    Central-only startup must import and verify fusion-central.db before exposing the registry layer. Project startup is not guaranteed to run first, so deferring this source made legacy projects and nodes appear missing from PostgreSQL-only commands.
    */
    let globalDir = options.globalSettingsDir;
    if (!globalDir) {
      const { resolveGlobalDir } = await import("../config/global-settings.js");
      globalDir = resolveGlobalDir();
    }
    const legacyCentralPath = join(globalDir, "fusion-central.db");
    const {
      CENTRAL_SQLITE_MIGRATION_KEY,
      formatMigrationProgress,
      isSqliteMigrationComplete,
      migrateSqliteToPostgres,
    } = await import("./sqlite-migrator.js");
    const centralMigrationComplete = await isSqliteMigrationComplete(
      connections.migration,
      CENTRAL_SQLITE_MIGRATION_KEY,
    );
    if (!databaseOptions.testDatabaseMode && !centralMigrationComplete && existsSync(legacyCentralPath) && isValidSqliteDatabaseFile(legacyCentralPath)) {
      const report = await migrateSqliteToPostgres(connections.migration, [{
        sqlitePath: legacyCentralPath,
        pgSchema: "central",
      }], {
        skipBaseline: true,
        migrationKey: CENTRAL_SQLITE_MIGRATION_KEY,
        onProgress: (event) => log.log(`central startup: SQLite migration — ${formatMigrationProgress(event)}`),
      });
      const failures = report.tables.filter((table) => !table.skipped && !table.verified);
      if (failures.length > 0) {
        throw new Error(`${failures.length} central table(s) failed verification: ${failures.map((table) => table.table).join(", ")}`);
      }
    }
    const asyncLayer = createAsyncDataLayer(connections);
    let connectionsReleased = false;
    const releaseConnections = async (): Promise<void> => {
      if (connectionsReleased) return;
      connectionsReleased = true;
      await asyncLayer.close().catch(() => undefined);
    };
    return {
      backend: resolvedBackend,
      asyncLayer,
      releaseConnections,
      async shutdown(): Promise<void> {
        await releaseConnections();
        await stopEmbeddedRuntime(
          embeddedLifecycle,
          embeddedRuntimeLease,
          embeddedRuntimeUrl,
          embeddedOwnsProcess,
        ).catch(() => undefined);
      },
    };
  } catch (error) {
    await connections.close().catch(() => undefined);
    await stopEmbeddedRuntime(
      embeddedLifecycle,
      embeddedRuntimeLease,
      embeddedRuntimeUrl,
      embeddedOwnsProcess,
    ).catch(() => undefined);
    throw error;
  }
}

/**
 * Options for {@link createTaskStoreForBackend}.
 */
/*
FNXC:TaskStoreBootStageAttribution 2026-10-16-04:30:
STAS-335. Every boot stage below was ALREADY measured, but each number left the process only as
`log.log` console output. For an agent session that channel is discarded — the extension is forked
with `silent: true` and IPC alone is forwarded (packages/engine/src/runtimes/child-process-runtime.ts),
recorded as the durable invariant in docs/architecture.md — so a store open that burned its 30 s
budget could never say which stage ate it. This observer hands the identical numbers to the caller
that owns the budget, which is what lets the boot report and the typed error carry per-stage
attribution out to the agent instead of leaving it in a console nobody retains.
*/
/*
FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
A boot stage is a record of WHERE the boot WAS, not only where it ended. A row WITHOUT `state` is a
terminal row: it completed and `ok` says whether it succeeded. A row WITH `state: "started"`
announces that the phase began; it carries no meaningful `durationMs` (the collector owns the
clock, so `durationMs` is 0 by convention there) and must never be read as a finished measurement.
Every terminal row now has a preceding `started` row for the same phase name, which is what lets
the attribution answer where the boot is when the deadline fires, not only where it got to.
*/
/** One measured boot stage: which phase, how long it took, and whether it completed (or merely started). */
export interface BootStage {
  readonly phase: string;
  readonly durationMs: number;
  readonly ok: boolean;
  /** `"started"` marks an announcement row; absent means the row is terminal per `ok`. */
  readonly state?: "started";
  /*
  FNXC:BootStageSchemaGaps 2026-12-18-22:31 (RUFU-1272):
  On a refused applySchema the payload names the probe's closed gap reasons, so a boot-stage
  consumer (the CLI extension collects these stages) sees WHICH part of the structure was behind
  when the repair lock was refused - not only that a lock timed out. Absent on every other stage.
  */
  readonly schemaGaps?: readonly string[];
  /*
  FNXC:BootStageAdvisoryRequests 2026-12-18-22:31 (RUFU-1272):
  The applySchema phase payload carries this boot's advisory-lock request count for both keys of
  the cluster pair, so AC1/AC2 are measurable from the existing attribution surface instead of a
  new mechanism. A one-shot CLI verb is always an exclusive pass, so its count is exact; a boot
  that JOINED a concurrent verification reads 0 because the shared pass issued the requests on
  its behalf - the count names what THIS boot's phase wait asked for, not the process total.
  */
  readonly advisoryLockRequests?: SchemaMutationLockRequestCounts;
}

export interface CreateTaskStoreForBackendOptions {
  /**
   * The project working directory (rootDir) the TaskStore is scoped to. This
   * is the same value a legacy `new TaskStore(rootDir)` call would receive.
   * Required when `projectId` is omitted; ignored when `projectId` is set
   * (the project context is resolved from the central registry instead).
   */
  readonly rootDir?: string;
  /** Optional global settings directory (forwarded to the TaskStore constructor). */
  readonly globalSettingsDir?: string;
  /** Environment record (defaults to process.env). */
  readonly env?: NodeJS.ProcessEnv;
  /**
   * Override the resolved backend (tests). When omitted, the backend is
   * resolved from the environment via resolveBackend().
   */
  readonly backend?: ResolvedBackend;
  /**
   * Override the embedded-PG decision (tests). When omitted, the decision is
   * read from the environment. Pass `true` to force embedded in tests;
   * `false` exercises the retired-opt-out error path.
   */
  readonly embeddedPgRequested?: boolean;
  /**
   * Override the embedded data directory (tests). Defaults to
   * defaultEmbeddedDataDir().
   */
  readonly embeddedDataDir?: string;
  /**
   * Connection pool sizing override (forwarded to createConnectionSet).
   */
  readonly poolMax?: number;
  /**
   * The project ID, forwarded to TaskStore.getOrCreateForProject when set.
   * When omitted, the factory constructs the TaskStore directly via the
   * constructor (matching `new TaskStore(rootDir)`).
   */
  readonly projectId?: string;
  /** Explicit durable lifecycle observer identity; absent deliberately disables observation. */
  readonly consumerId?: string;
  /** Operational dry-run escape hatch: skip only archive reintegration during TaskStore.init. */
  readonly skipArchiveReintegrationOnInit?: boolean;
  /*
  FNXC:TaskStoreLightBoot 2026-09-26-19:30 (RUFU-275):
  Transient agent-tool store opens skip the store-open patchnode reconcile too. Measured at
  saneca calibre, the archive-reintegration reads dominate cold-boot bytes and the forced
  patchnode pass is the other backlog phase a short-lived CLI process can defer — the next
  full-boot host (engine/dashboard) or the completion-time writers do the same work.
  Defaults false: host-path boots keep the complete backlog.
  */
  /** Light-boot escape hatch: skip the store-open Patchnode ledger reconcile. */
  readonly skipPatchnodeReconcileOnInit?: boolean;
  /*
  FNXC:TaskStoreConstructWindowAttribution 2026-12-20-06:10 (RUFU-1284 Step 3):
  Transient agent-tool opens skip the task-log side-table catch-up too. Measured at board calibre
  (store-open-window.pg.test.ts), the catch-up pass is the dominant light-open cost (76% of the
  open: a 200-candidate per-candidate loop on every open, examinedTaskCount=200 in the field log
  line too). It is safe to defer — reads merge the legacy array with the side table, and every
  long-lived host open (engine/dashboard/daemon/desktop) runs initImpl with default flags and
  re-runs the pass — and the deferral is logged at the pass site. Defaults false: host-path boots
  keep the complete backlog. The shape-repair scan (jsonb_typeof(log) over every project row) is
  deliberately NOT deferred: it measured 7% at calibre and its own contract makes it a
  read-correctness guard (a poisoned row throws project-wide reads), so deferring it would weaken
  a correctness pass to shave the timer.
  */
  /** Light-boot escape hatch: skip the store-open task-log side-table catch-up. */
  readonly skipTaskLogCatchUpOnInit?: boolean;
  /*
  FNXC:TaskStoreBootAbandonment 2026-12-20-06:40 (RUFU-1284 Step 4):
  The abandonment gate, threaded to TaskStore.init. The transient agent-tool seam supplies it:
  once a waiter reports the boot deadline, initImpl consults it before STARTING each backlog
  pass and skips the ones it refuses. Node cannot cancel an in-flight statement — the gate's
  guarantee is "no further backlog work is taken on", never "the running query was killed" — and
  the two correctness-critical passes (allocator reconcile, shape repair) are never gated, because
  the abandoned boot still caches its store and must serve later callers. Host boots supply no
  gate and run the complete backlog unchanged.
  */
  /** Abandonment gate for the store-open backlog passes; absent = every pass may start. */
  readonly canStartInitPass?: (pass: string) => boolean;
  /*
  FNXC:MigrationHoldingPage 2026-07-17-12:20:
  During the one-time SQLite→PostgreSQL auto-migration the caller's HTTP server is
  not yet listening, so the CLI binds a temporary holding server on the dashboard
  port and needs the structured migration progress stream to surface it in the
  browser. This observer receives the same MigrationProgressEvent stream that is
  logged to the terminal; it must never throw (fire-and-forget UI plumbing).
  */
  readonly onMigrationProgress?: (event: import("./sqlite-migrator.js").MigrationProgressEvent) => void;
  /** Per-stage boot attribution; the caller owns the collected record. Absent = no observer. */
  readonly onBootStage?: (stage: BootStage) => void;
}

/**
 * Decide whether the factory should attempt a PostgreSQL boot for the given
 * environment. PostgreSQL is the only runtime backend, so this compatibility
 * probe always returns true.
 *
 * Exposed so call sites can cheaply check "should I even try PostgreSQL?"
 * before awaiting the full factory (which opens connections).
 */
export function shouldUsePostgresBackend(
  _env: NodeJS.ProcessEnv = process.env,
  _opts: { embeddedPgRequested?: boolean } = {},
): boolean {
  /*
   * FNXC:PostgresFinalCutover 2026-07-14-17:08:
   * PostgreSQL is the only runtime backend after the final migration. Keep this
   * compatibility probe deterministic so old callers cannot interpret an
   * obsolete environment flag as permission to construct a SQLite TaskStore.
   */
  return true;
}

/**
 * Construct a PostgreSQL-backed TaskStore for the current environment.
 *
 * FNXC:BackendFlip 2026-06-26-14:20:
 * Post default-flip, the sequence is:
 *   1. Resolve the backend (external via DATABASE_URL, or embedded when unset).
 *   2. Reject the retired SQLite opt-out in embedded mode.
 *   3. For external mode: open connections via createConnectionSet.
 *   4. For embedded mode: start the EmbeddedPostgresLifecycle, then open
 *      connections via createConnectionSetFromUrl with the resolved URL.
 *   5. Apply the schema baseline to the migration connection (idempotent).
 *   6. Construct the AsyncDataLayer from the connection set.
 *   7. Construct the TaskStore with the AsyncDataLayer (backend mode).
 *   8. Integrate the dual-read harness when FUSION_DUAL_READ=1. The harness
 *      is held by the result's shutdown path; the runtime-*-async features
 *      consult it for write routing.
 *
 * Credential safety: connection errors are wrapped in DatabaseConnectionError
 * which redacts the password (VAL-CONN-004, VAL-CONN-005). The resolved
 * backend is logged via describeBackendForLog (password redacted).
 *
 * @returns the mandatory PostgreSQL backend boot result.
 */
export async function createTaskStoreForBackend(
  options: CreateTaskStoreForBackendOptions,
): Promise<BackendBootResult> {
  const env = options.env ?? process.env;
  /*
  FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
  Options/backend resolution runs before factoryT0 and emitted nothing (the zero-stage
  stall case). `resolveDatabaseOptions` names it with a terminal on both exits.
  */
  const databaseOptions = await withBootStage(options.onBootStage, "resolveDatabaseOptions", () =>
    resolveStartupDatabaseOptions(options),
  );
  const backend = databaseOptions.backend;
  const effectiveOptions: CreateTaskStoreForBackendOptions = {
    ...options,
    backend,
    ...(databaseOptions.embeddedDataDir ? { embeddedDataDir: databaseOptions.embeddedDataDir } : {}),
  };
  const embeddedRequested = options.embeddedPgRequested ?? isEmbeddedPgRequested(env);

  /*
   * FNXC:PostgresFinalCutover 2026-07-14-17:08:
   * The SQLite runtime and its Database implementation have been removed, so
   * the historical opt-out must fail explicitly. Returning null here caused
   * dozens of callers to construct a non-functional TaskStore and split the
   * central registry away from PostgreSQL. External DATABASE_URL always wins;
   * the obsolete flag is only rejected when it would have selected SQLite.
   */
  if (backend.mode === "embedded" && !embeddedRequested) {
    throw new Error(
      "The SQLite opt-out has been removed. Unset FUSION_NO_EMBEDDED_PG and use embedded PostgreSQL, or configure DATABASE_URL.",
    );
  }

  // When constructing via the constructor (no projectId), rootDir is required.
  if (!options.projectId && !options.rootDir) {
    throw new Error(
      "createTaskStoreForBackend: rootDir is required when projectId is not provided",
    );
  }
  const rootDir = options.rootDir ?? "";

  /*
  FNXC:FasterStartup 2026-07-14-23:55:
  Factory substep timings feed CLI phase logs so operators can separate embedded
  PG start + schema work from engine bring-up. Cheap permanent diagnostics.
  */
  const factoryT0 = Date.now();
  let boot: SchemaBackendBootResult;
  const schemaT0 = Date.now();
  /* FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988): schemaBackend announces its start so a
     stall inside schema work is IN-FLIGHT and attributable at the deadline, not only after it ends. */
  emitBootStart(options.onBootStage, "schemaBackend");
  try {
    boot = await bootSchemaBackend(effectiveOptions);
    log.log(`startup phase backend.schemaBackend: ${Date.now() - schemaT0}ms`);
  options.onBootStage?.({ phase: "schemaBackend", durationMs: Date.now() - schemaT0, ok: true });
  } catch (err) {
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-16:50 (RUFU-1309):
    The schemaBackend failure previously emitted no terminal event, so "it died in schema work"
    was indistinguishable from "it died constructing the store" to an observer collecting the
    phases. The ok:false terminal closes that account; the thrown error text is unchanged.
    */
    options.onBootStage?.({ phase: "schemaBackend", durationMs: Date.now() - schemaT0, ok: false });
    /*
    FNXC:HostDotenvBackendGuard 2026-12-07-22:08 (RUFU-795):
    Name the resolved backend in the failure log too, so the warn line and the thrown error
    agree on WHICH database Fusion tried to boot. Credentials stay redacted.
    */
    log.warn(`startup-factory: backend.schemaBackend FAILED after ${Date.now() - schemaT0}ms: ${describeErrorChain(err)} | ${describeStartupBackendProvenance(backend)}`);
    /*
    FNXC:PostgresEmbedded 2026-08-20-01:11:
    Issue #3489 uses the same outer boot mapper as #2286's encoding guidance.
    initdb wraps PostgreSQL's FATAL before this boundary, so retain the chain
    while adding one actionable antivirus hint only for 4550/4551 signatures.
    */
    throw new Error(await formatPostgresSchemaBackendBootError(err, { backend, phase: "schemaBackend" }));
  }
  let { connections } = boot;
  const {
    backend: resolvedBackend,
    embeddedLifecycle,
    embeddedRuntimeLease,
    embeddedRuntimeUrl,
    embeddedOwnsProcess,
  } = boot;

  /*
  FNXC:StaleRootBootGuard 2026-12-17-14:10 (RUFU-590):
  The stale-root refusal runs BEFORE any identity resolution, so it also precedes the Step 5.5
  migration leg's first `?? fallbackProjectIdForRoot(rootDir)` use and every later one: a root
  carrying a project-identity marker whose project is registered locally elsewhere refuses to
  boot instead of minting a path-derived fallback partition — the measured 137-card second
  board. Test databases are skipped by the same evidence rule the migration leg uses: a test
  database starts clean by definition and never carries an operator's marker. An explicit
  `projectId` is skipped too: the operator named the partition on purpose, and today's
  behavior for that override is exactly that it binds the named id — the guard exists to stop
  SILENT duplication, not to lock an operator out of their board.
  */
  if (rootDir && !databaseOptions.testDatabaseMode && !options.projectId) {
    await assertProjectRootNotRelocated(connections.migration, rootDir);
  }

  /*
  FNXC:PostgresMigration 2026-07-10:
  Step 5.5 — first-boot auto-migration from legacy SQLite. The pre-flip upgrade
  contract ("auto-migrate + keep the SQLite file as a backup") was documented
  below but never wired: an existing SQLite instance switched to the PG backend
  booted an EMPTY database with its data silently stranded in .fusion/fusion.db
  (the review-flagged data-loss trap). Guarded to run at most once per
  database: only when a valid legacy fusion.db exists at the project root AND
  the PG project.tasks table is still empty. Failure is LOUD (boot aborts) —
  silently continuing on an empty database is exactly the trap this exists to
  close. `fn db migrate` remains the manual/explicit path (dry-run, external
  URLs, partial sources).
  */
  // FNXC:PostgresMigrationBanner 2026-07-12: populated when Step 5.5 actually
  // migrated data; persisted into project settings after Step 7.
  let autoMigrationNotice:
    | { migratedAt: string; migratedRows: number; tables: number; sqliteBackups: string[] }
    | undefined;
  /*
  FNXC:CentralProjectIdentity 2026-07-13-22:00:
  Resolve the central-registry project id for a rootDir-booted store. Post
  de-cwd architecture: cwd/rootDir is ONLY a lookup key into central.projects;
  project IDENTITY (the partition key every task/config read and write is
  scoped by) comes from the registry. Before this, `fn dashboard` / `fn serve`
  booted their main store UNBOUND (rootDir only), so unscoped API requests
  read and wrote NULL-project_id rows on the shared embedded cluster while the
  projectId-bound engine could not see them. Returns undefined when the path
  is not registered (legacy/unregistered single-project setups stay unbound,
  matching their unfiltered readers).
  */
  // A test database starts clean by definition. Never seed it from the
  // operator's retained production SQLite files.
  if (rootDir && !databaseOptions.testDatabaseMode) {
    /*
    FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
    The Step 5.5 SQLite auto-migration copied rows before emitting nothing, so a
    slow first-boot migration was unattributable. Terminal fires on BOTH exits.
    */
    emitBootStart(options.onBootStage, "sqliteAutoMigration");
    const sqliteMigrationT0 = Date.now();
    try {
      const fusionDir = join(rootDir, ".fusion");
      const legacySqlitePath = join(fusionDir, "fusion.db");
      const {
        migrateSqliteToPostgres,
        defaultMigrationSources,
        formatMigrationProgress,
        isSqliteMigrationComplete,
        completeSqliteMigration,
        recordSqliteMigrationComplete,
        CENTRAL_SQLITE_MIGRATION_KEY,
      } = await import("./sqlite-migrator.js");
      const fallbackProjectId = fallbackProjectIdForRoot(rootDir);
      let migrationProjectId = options.projectId
        ?? (await lookupRegisteredProjectIdByPath(connections.migration, rootDir))
        ?? fallbackProjectId;
      let migrationKey = `project:${migrationProjectId}`;
      let migrationComplete = await isSqliteMigrationComplete(connections.migration, migrationKey);

      /*
      FNXC:PostgresMigration 2026-07-22-12:00:
      A completed source marker, not a retained backup's existence, is the
      terminal cutover boundary. Resolve identity from explicit options or the
      PostgreSQL registry before considering legacy SQLite; this makes retained
      fusion.db and archive.db inert on every later CLI, dashboard, desktop,
      and engine boot.
      */
      if (!migrationComplete && existsSync(legacySqlitePath)) {
        let globalDir = options.globalSettingsDir;
        if (!globalDir) {
          try {
            const { resolveGlobalDir } = await import("../config/global-settings.js");
            globalDir = resolveGlobalDir();
          } catch {
            globalDir = undefined;
          }
        }

        let resolvedFromLegacyCentral = false;
        const centralMigrationComplete = await isSqliteMigrationComplete(
          connections.migration, CENTRAL_SQLITE_MIGRATION_KEY,
        );
        const legacyCentralPath = globalDir ? join(globalDir, "fusion-central.db") : undefined;
        /*
        FNXC:PostgresMigration 2026-07-22-12:00:
        Central identity recovery is itself a legacy SQLite read, so its
        independent completion marker must gate it even when project migration
        remains pending. A completed central backup is never reopened merely to
        resolve a fallback project key.
        */
        if (!centralMigrationComplete && migrationProjectId === fallbackProjectId && legacyCentralPath && existsSync(legacyCentralPath) && isValidSqliteDatabaseFile(legacyCentralPath)) {
          const { DatabaseSync } = await import("../db/sqlite-adapter.js");
          // FNXC:LegacySqliteBoundary 2026-07-14-18:42: central identity lookup is migration-only and read-only.
          const legacyCentral = new DatabaseSync(legacyCentralPath, { readOnly: true });
          try {
            const row = legacyCentral.prepare(`SELECT id FROM projects WHERE path = ? LIMIT 1`).get(rootDir) as
              | { id: string }
              | undefined;
            migrationProjectId = row?.id ?? migrationProjectId;
            resolvedFromLegacyCentral = Boolean(row?.id);
          } catch {
            // A pre-registry central database leaves legacy single-project startup unbound.
          } finally {
            legacyCentral.close();
          }
        }
        if (migrationProjectId !== fallbackProjectId) {
          /*
          FNXC:EngineStartDiagnostics 2026-12-18-16:50 (RUFU-1309):
          Partition reconciliation now names itself as its own boot phase on BOTH exits. Before
          this, the refusal throw carried only the containing sqliteAutoMigration phase's ok:false,
          so the caller could not tell "the migration leg was slow" from "partition reconciliation
          refused this project". A degraded binding (fallback/registered) COMPLETES the
          reconciliation decision - the boot continues - so it is ok:true; only the refusal throw
          is ok:false. Existing phase names are unchanged.
          */
          emitBootStart(options.onBootStage, "partitionReconciliation");
          const partitionT0 = Date.now();
          try {
            await rekeyFallbackProjectPartition(connections.migration, fallbackProjectId, migrationProjectId);
            options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: true });
          } catch (error) {
            /*
            FNXC:ProjectPartitionRekey 2026-12-03-15:13 (RUFU-1326):
            The binding after a failed promotion is decided by measured ownership, not by which exception
            class arrived: a boot-lock loss and a proven partition split used to arrive at the same `refuse`,
            and the project booted with no engine even when the safe binding was one cheap read away.
            */
            const decision = await decidePartitionDegradedBinding(connections.migration, fallbackProjectId, migrationProjectId, error);
            const target = decision.target;
            if (target === "fallback") {
              /* FNXC:ProjectPartitionMerge 2026-07-20-12:00: Failed promotion must carry the pre-transaction fallback binding through every first-boot migration consumer; logging while continuing on the registered scaffold hides user data. */
              log.warn(`startup-factory: partition promotion failed for ${rootDir} (${fallbackProjectId} -> ${migrationProjectId}); binding fallback data for this session (${error instanceof ProjectPartitionRekeyError ? error.reason : "unknown"})`);
              migrationProjectId = fallbackProjectId;
              options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: true });
            } else if (target === "registered") {
              log.warn(`startup-factory: partition promotion failed for ${rootDir} (${fallbackProjectId} -> ${migrationProjectId}); fallback was empty, retaining registered binding`);
              options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: true });
            } else {
              options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: false });
              throw new Error(describePartitionReconciliationRefusal({ rootDir, fallbackProjectId, registeredProjectId: migrationProjectId, decision }), { cause: error });
            }
          }
        }
        /*
        FNXC:MultiProjectIsolation 2026-07-11:
        With per-project task partitioning (project_id on project.tasks), the
        first-boot emptiness check must be scoped to THIS project — otherwise
        the second project booting against the shared embedded cluster sees the
        first project's rows and silently skips migrating its own legacy
        fusion.db (the exact data-loss trap Step 5.5 exists to close).

        FNXC:MultiProjectMigration 2026-07-13-22:37:
        Resolve identity from PostgreSQL or the legacy central registry before
        the emptiness check, then count only that partition. NULL or another
        project's rows cannot suppress this migration; global-key collisions
        instead surface through scoped post-copy verification and fail closed.
        Without a registered identity the legacy whole-table check applies.

        FNXC:PostgresCutover 2026-07-14-18:42:
        Order matters: the PostgreSQL emptiness count runs BEFORE the SQLite
        validity probe. The probe is read-only, and steady-state boots (PG
        already populated) still avoid opening SQLite entirely. It runs only
        on the empty-PG path where one-time auto-migration is considered.
        */
        migrationKey = `project:${migrationProjectId}`;
        migrationComplete = await isSqliteMigrationComplete(connections.migration, migrationKey);
        if (!migrationComplete && isValidSqliteDatabaseFile(legacySqlitePath)) {
          // The central (global-dir) source is optional: when no global dir is
          // resolvable (e.g. tests without an explicit dir), migrate only the
          // project-local sources rather than failing the boot.
          /*
          FNXC:PostgresMultiProjectCutover 2026-07-14-11:18:
          The central SQLite database is cluster-global, not a per-project source. Migrate and verify it once, then exclude it from later registered-project cutovers so mutable global rows are not compared with each project's accumulated PostgreSQL state.
          */
          const sources = defaultMigrationSources(fusionDir, globalDir ?? join(fusionDir, "__no-global-dir__"))
            .filter((source) => !centralMigrationComplete || source.pgSchema !== "central")
            .filter((source) => existsSync(source.sqlitePath) && isValidSqliteDatabaseFile(source.sqlitePath));
          if (sources.length > 0) {
            log.log(`startup-factory: empty PostgreSQL database with legacy SQLite data present — auto-migrating ${sources.length} source(s) (SQLite files are kept as backups)`);
            const report = await migrateSqliteToPostgres(connections.migration, sources, {
              skipBaseline: true,
              projectId: migrationProjectId,
              projectPath: rootDir,
              migrationKey,
              deferCompletion: true,
              /*
              FNXC:CliMigrationProgress 2026-07-14-13:47:
              First-boot migration can copy hundreds of thousands of rows. Forward structured phase, table, quarter-copy, and terminal events to the CLI logger so an operator sees forward progress and an explicit rollback instead of a silent startup wait.
              */
              onProgress: (event) => {
                log.log(`startup-factory: SQLite migration — ${formatMigrationProgress(event)}`);
                /*
                FNXC:MigrationHoldingPage 2026-07-17-12:20:
                Forward the same structured event to the caller (CLI holding server)
                so the browser can show live migration progress; observer failures
                must never abort the migration itself.
                */
                try { options.onMigrationProgress?.(event); } catch { /* ignore observer errors */ }
              },
            });
            /*
            FNXC:PostgresMigrationVerification 2026-07-13-22:37:
            Startup may advertise and bind a migrated database only after every non-disposable source table passes row-count and content verification. Fail before project stamping and before the migration notice so conflicts and unmapped operator tables remain diagnosable rather than becoming a false successful cutover.
            */
            const failedTables = report.tables.filter((table) => !table.skipped && !table.verified);
            if (failedTables.length > 0) {
              const failures = failedTables
                .map((table) => `${table.schema}.${table.table} (${table.skipReason ?? `source=${table.sourceRows}, target=${table.targetRows}`})`)
                .join(", ");
              throw new Error(`${failedTables.length} table(s) failed verification: ${failures}`);
            }
            const migratedRows = report.tables.reduce((sum, table) => sum + table.insertedRows, 0);
            /*
            FNXC:MultiProjectIsolation 2026-07-11:
            The SQLite migrator predates partitioning and leaves project_id
            NULL — rows the strict taskProjectScope filter (project_id = $bound)
            would never surface, so the scheduler/board would show an empty
            project right after a "successful" migration. Stamp the
            just-migrated rows with the booting project's id. Safe because the
            scoped emptiness check above guarantees every NULL-project_id row
            in tasks/archived_tasks was written by THIS migration pass.
            */
            /*
            FNXC:MultiProjectIsolation 2026-07-13-21:20:
            The stamping id must also be derivable WITHOUT options.projectId.
            The main cutover path — `fn dashboard` in the project directory —
            boots with rootDir only, so the previous `if (options.projectId)`
            guard skipped stamping on exactly the boot that performs most
            real-world migrations. The rows stayed NULL, every project-bound
            reader (engine InProcessRuntime, dashboard project-store-resolver)
            filtered them out, and the board showed no tasks right after a
            successful migration. When no projectId is bound, resolve it from
            the just-migrated central registry by matching the registered
            project path to this rootDir. If the project was never registered
            centrally, leave rows NULL — readers for unregistered
            single-project setups use an unbound layer with no scope filter.
            */
            const stampProjectId = migrationProjectId
              ?? (await lookupRegisteredProjectIdByPath(connections.migration, rootDir));
            if (stampProjectId) {
              /*
              FNXC:CentralProjectIdentity 2026-07-13-23:10:
              The stamping DML (tasks/archived_tasks NULL→id, config ''→id, and
              the workflow_settings/workflow_prompt_overrides rootDir-key→id
              re-key) is shared with `fn db migrate` via
              stampMigratedProjectRows. rootDir is the pre-isolation key for the
              workflow tables, so it is passed alongside the stamp id.
              */
              await stampMigratedProjectRows(connections.migration, {
                projectId: stampProjectId,
                rootDir,
              });
            }
            /*
            FNXC:PostgresMigration 2026-07-22-12:00:
            A legacy-central identity can be marked complete only after the
            same canonical rootDir resolves to it in PostgreSQL. Otherwise the
            next rootDir-only boot would need SQLite to rediscover its key.
            */
            if (resolvedFromLegacyCentral) {
              const registeredId = await lookupRegisteredProjectIdByPath(connections.migration, rootDir);
              if (registeredId !== migrationProjectId) {
                throw new Error(`legacy project identity ${migrationProjectId} was not materialized for ${rootDir} before migration completion`);
              }
            }
            await completeSqliteMigration(connections.migration, migrationKey);
            if (sources.some((source) => source.pgSchema === "central")) {
              await recordSqliteMigrationComplete(
                connections.migration, CENTRAL_SQLITE_MIGRATION_KEY, stampProjectId,
              );
            }
            /*
            FNXC:PostgresMigrationBanner 2026-07-12:
            Remember the successful auto-migration so the dashboard can show a
            one-time "your data was migrated and a backup exists" banner. The
            notice is persisted into project settings AFTER the TaskStore is
            constructed (the settings write needs the async layer).
            */
            autoMigrationNotice = {
              migratedAt: new Date().toISOString(),
              migratedRows,
              tables: report.tables.length,
              sqliteBackups: sources.map((source) => source.sqlitePath),
            };
            log.log(`startup-factory: SQLite → PostgreSQL auto-migration complete (${migratedRows} row(s) across ${report.tables.length} table(s))`);
          }
        }
      }
      /*
      FNXC:PostgresMigration 2026-07-22-12:00:
      Core and plugin sources have independent completion markers. Dispatch the
      plugin bridge after the core branch so a completed project cutover cannot
      suppress a still-pending plugin adoption; the bridge itself checks its
      marker before validating or opening the retained SQLite file.
      */
      const { migrateLegacyProjectPluginRows } = await import("./sqlite-migrator.js");
      await migrateLegacyProjectPluginRows(connections.migration, legacySqlitePath, rootDir);
    } catch (err) {
      await connections.close().catch(() => undefined);
      await stopEmbeddedRuntime(
        embeddedLifecycle,
        embeddedRuntimeLease,
        embeddedRuntimeUrl,
        embeddedOwnsProcess,
      ).catch(() => undefined);
      options.onBootStage?.({ phase: "sqliteAutoMigration", durationMs: Date.now() - sqliteMigrationT0, ok: false });
      throw new Error(
        `startup-factory: SQLite → PostgreSQL first-boot auto-migration failed (refusing to boot an empty database over existing SQLite data; restore the retained backup and run 'fn db migrate' manually): ${describeErrorChain(err)}`,
      );
    }
    options.onBootStage?.({ phase: "sqliteAutoMigration", durationMs: Date.now() - sqliteMigrationT0, ok: true });
  }

  // Step 6: construct the AsyncDataLayer.
  // FNXC:MultiProjectIsolation 2026-07-10:
  // Bind the layer to this project so the task-store helpers scope every
  // read/claim/insert on the shared embedded-PG `project.tasks` table to a
  // single project. options.projectId is the central-registry ID both the
  // dashboard (getOrCreateProjectStore) and the engine (InProcessRuntime) pass,
  // so a task's row is stamped and filtered under one consistent partition key.
  /*
  FNXC:CentralProjectIdentity 2026-07-13-22:00:
  rootDir-only boots (fn dashboard / fn serve / desktop / per-path project
  stores) now ALSO bind: when the rootDir is a centrally-registered project,
  its registry id becomes the layer's partition key. cwd/rootDir is only the
  lookup key; identity comes from central.projects. Runs after Step 5.5 so a
  first boot resolves against the registry the migration just populated.
  Unregistered paths resolve to undefined and boot unbound, preserving legacy
  single-project behavior.
  */
  /*
  FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
  The project-identity leg (registry lookup + partition rekey) emitted nothing, so a boot
  stalled in its queries was unattributable. Terminal fires on BOTH exits.
  */
  let resolvedProjectId: string | undefined;
  emitBootStart(options.onBootStage, "projectIdentity");
  const identityT0 = Date.now();
  try {
    resolvedProjectId = options.projectId
      ?? (rootDir
        ? (await lookupRegisteredProjectIdByPath(connections.migration, rootDir))
          ?? fallbackProjectIdForRoot(rootDir)
        : undefined);

    if (rootDir && resolvedProjectId) {
      const fallbackProjectId = fallbackProjectIdForRoot(rootDir);
      if (fallbackProjectId !== resolvedProjectId) {
        /*
        FNXC:EngineStartDiagnostics 2026-12-18-16:50 (RUFU-1309):
        Same attribution as the Step 5.5 leg above: partition reconciliation is its own phase on
        both exits, so the projectIdentity phase's ok:false never has to stand in for a refusal
        that happened inside reconciliation. Degraded bindings complete the decision (ok:true);
        only the refusal throw is ok:false.
        */
        emitBootStart(options.onBootStage, "partitionReconciliation");
        const partitionT0 = Date.now();
        try {
          await rekeyFallbackProjectPartition(connections.migration, fallbackProjectId, resolvedProjectId);
          options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: true });
        } catch (error) {
          /*
          FNXC:ProjectPartitionRekey 2026-12-03-15:13 (RUFU-1326):
          Same measured decision as the Step 5 leg above — one authority, two call sites, so neither can
          refuse a project the other would have bound.
          */
          const decision = await decidePartitionDegradedBinding(connections.migration, fallbackProjectId, resolvedProjectId, error);
          const target = decision.target;
          if (target === "fallback") {
            /* FNXC:ProjectPartitionMerge 2026-07-20-12:00: A rolled-back merge has a reliable ownership snapshot on its typed error. Bind fallback rather than deepening a split by writing the registered scaffold. */
            log.warn(`startup-factory: partition promotion failed for ${rootDir} (${fallbackProjectId} -> ${resolvedProjectId}); binding fallback data for this session (${error instanceof ProjectPartitionRekeyError ? error.reason : "unknown"})`);
            resolvedProjectId = fallbackProjectId;
            options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: true });
          } else if (target === "registered") {
            log.warn(`startup-factory: partition promotion failed for ${rootDir} (${fallbackProjectId} -> ${resolvedProjectId}); fallback was empty, retaining registered binding`);
            options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: true });
          } else {
            options.onBootStage?.({ phase: "partitionReconciliation", durationMs: Date.now() - partitionT0, ok: false });
            throw new Error(describePartitionReconciliationRefusal({ rootDir, fallbackProjectId, registeredProjectId: resolvedProjectId, decision }), { cause: error });
          }
        }
      }
    }
    options.onBootStage?.({ phase: "projectIdentity", durationMs: Date.now() - identityT0, ok: true });
  } catch (error) {
    options.onBootStage?.({ phase: "projectIdentity", durationMs: Date.now() - identityT0, ok: false });
    throw error;
  }

  /*
  FNXC:ProjectDataIsolation 2026-07-14-12:10:
  Schema application and SQLite copy require an administrative connection, but application stores must never inherit that bypass. Replace the bootstrap pools with project-bound sessions before constructing any store so every agent and satellite query is constrained by forced RLS.
  */
  if (resolvedProjectId) {
    /*
    FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
    The connection-rebind leg (runtime-role probe, pool close, replacement connection
    set) emitted nothing. Terminal fires on BOTH exits so a stall in the rebind is
    attributable at the deadline.
    */
    emitBootStart(options.onBootStage, "connectionRebind");
    const rebindT0 = Date.now();
    try {
      const runtimeRoleRows = (await connections.migration.execute(sql`
      SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fusion_runtime')
        AND pg_has_role(current_user, 'fusion_runtime', 'MEMBER') AS usable
    `)) as unknown as Array<{ usable: boolean }>;
      await connections.close();
      connections = await createConnectionSetFromUrl(resolvedBackend, {
        poolMax: options.poolMax,
        env,
        projectId: resolvedProjectId,
        useRuntimeRole: runtimeRoleRows[0]?.usable === true,
      });
      options.onBootStage?.({ phase: "connectionRebind", durationMs: Date.now() - rebindT0, ok: true });
    } catch (error) {
      options.onBootStage?.({ phase: "connectionRebind", durationMs: Date.now() - rebindT0, ok: false });
      throw error;
    }
  }
  /*
  FNXC:TaskStoreConstructSubstages 2026-12-20-05:12 (RUFU-1284):
  createAsyncDataLayer is synchronous object construction with no async boundary, so it can never
  be the phase holding the clock at a deadline — naming it would add noise, not attribution. The
  measurable sub-items of the construct region are the connection rebind (named above),
  taskStore.constructor and taskStore.init (named below).
  */
  const asyncLayer = createAsyncDataLayer(connections, { projectId: resolvedProjectId });
  /*
  FNXC:ClusterOwnership 2026-11-23-08:05 (RUFU-929):
  Register the pools that will actually be carrying application traffic, which by
  now may be a DIFFERENT set than the bootstrap pools the lifecycle registered
  with — the RLS-bound replacement closed those. Without this entry the census
  would count the live runtime pool as a foreign client and every shutdown would
  decline itself, which is the failure this seam exists to prevent.
  */
  registerPoolQuiescer(boot.poolQuiescers, () => connections.close());

  // Step 7: construct the TaskStore in backend mode.
  /*
  FNXC:PostgresCutover 2026-07-10 (fork review, TrinaryCompute/postgres-v057):
  When BOTH projectId and rootDir are provided, the explicit rootDir must win.
  Previously the projectId branch dropped options.rootDir and re-resolved the
  path via CentralCore from process.cwd(), so a scoped store could root at the
  DASHBOARD's cwd instead of the project dir. The observable failure: createTask
  wrote the bootstrap PROMPT.md stub under the dashboard cwd while triage wrote
  the real spec under the project dir, so isUnplannedForExecution kept reading
  the stale stub and pinned every card "unplanned" forever (never dispatched).
  */
  let taskStore: TaskStore;
  const constructT0 = Date.now();
  /* FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988): taskStore.construct announces its start
     so a stall inside construction or nested init is attributable at the deadline. */
  emitBootStart(options.onBootStage, "taskStore.construct");
  try {
    /*
    FNXC:TaskStoreConstructSubstages 2026-12-20-05:12 (RUFU-1284):
    The construct window named only its outer stage and, on the rootDir path, taskStore.init.
    The TaskStore constructor itself emitted nothing, and on the projectId-only path
    getOrCreateForProject hid its whole body — including the internal store.init — inside the
    outer stage, so a stall inside construction was attributable only to the window as a whole.
    Each sub-item now reports through the same channel: taskStore.constructor wraps both
    construction branches and taskStore.init is named on BOTH paths (the projectId path threads
    onBootStage into getOrCreateForProject). The outer taskStore.construct stage and the
    `startup phase backend.taskStore.construct:` log line stay byte-identical.
    */
    if (options.projectId && !options.rootDir) {
      taskStore = await withBootStage(options.onBootStage, "taskStore.constructor", () =>
        TaskStore.getOrCreateForProject(
          options.projectId,
          undefined,
          options.globalSettingsDir,
          asyncLayer,
          options.consumerId,
          options.onBootStage,
        ),
      );
    } else {
      taskStore = await withBootStage(options.onBootStage, "taskStore.constructor", async () =>
        new TaskStore(rootDir, options.globalSettingsDir, {
          asyncLayer,
          ...(options.consumerId ? { consumerId: options.consumerId } : {}),
        }),
      );
      /*
      FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988):
      The nested TaskStore.init (archive reintegration, patchnode reconcile, the store:open
      stamp) previously emitted nothing inside the taskStore.construct window. Naming it
      distinguishes "construct is slow" from "init is slow"; terminal fires on BOTH exits.
      */
      await withBootStage(options.onBootStage, "taskStore.init", () =>
        taskStore.init({
          skipArchiveReintegration: options.skipArchiveReintegrationOnInit,
          skipPatchnodeReconcile: options.skipPatchnodeReconcileOnInit,
          skipTaskLogCatchUp: options.skipTaskLogCatchUpOnInit,
          canStartInitPass: options.canStartInitPass,
        }),
      );
    }
    /*
    FNXC:ClusterOwnership 2026-11-23-08:25 (RUFU-929):
    Install the audit sink the moment a store exists. The lifecycle resolved this
    slot as null for the whole of schema boot; from here on a refused cluster stop
    has somewhere durable to say so. A construction that fails before this line
    leaves the slot empty, which is honest: the refusal still logs, it just has no
    row, and nothing about the stop decision changes because of it.
    */
    boot.clusterAuditHost.store = taskStore as unknown as RunAuditSinkHost;
    log.log(`startup phase backend.taskStore.construct: ${Date.now() - constructT0}ms`);
    options.onBootStage?.({ phase: "taskStore.construct", durationMs: Date.now() - constructT0, ok: true });
  } catch (err) {
    /*
    FNXC:EngineStartDiagnostics 2026-12-18-16:50 (RUFU-1309):
    Same closure as schemaBackend: a construction failure now emits its own ok:false terminal,
    so "it died constructing the store" is distinguishable from every earlier phase. The thrown
    error text is unchanged.
    */
    options.onBootStage?.({ phase: "taskStore.construct", durationMs: Date.now() - constructT0, ok: false });
    log.warn(`startup-factory: backend.taskStore.construct FAILED after ${Date.now() - constructT0}ms: ${describeErrorChain(err)}`);
    await asyncLayer.close().catch(() => undefined);
    await stopEmbeddedRuntime(
      embeddedLifecycle,
      embeddedRuntimeLease,
      embeddedRuntimeUrl,
      embeddedOwnsProcess,
    ).catch(() => undefined);
    throw new Error(
      `startup-factory: failed to construct PostgreSQL-backed TaskStore: ${describeErrorChain(err)}`,
    );
  }
  /*
  FNXC:SettingsBackups 2026-07-16-16:00:
  This is deliberately the sole store-open entry point for the coordinated backup
  scope migration. The TaskStore now exposes the JSON GlobalSettingsStore while
  the bound AsyncDataLayer provides central marker/lock access; schema bootstrap
  has neither capability and must not attempt this cross-storage migration.
  */
  const backupMigrationT0 = Date.now();
  /* FNXC:BootStageAccountClosure 2026-12-11-07:40 (RUFU-988): backupSettingsMigration announces its
     start before the cross-storage migration runs, so a stall there is attributable. */
  emitBootStart(options.onBootStage, "backupSettingsMigration");
  await (await import("../backup/backup-settings-migration.js")).migrateBackupSettingsToGlobalOnce(
    taskStore.getAsyncLayer(),
    taskStore.getGlobalSettingsStore(),
  );
  log.log(`startup phase backend.backupSettingsMigration: ${Date.now() - backupMigrationT0}ms`);
  options.onBootStage?.({ phase: "backupSettingsMigration", durationMs: Date.now() - backupMigrationT0, ok: true });
  log.log(`startup phase backend.factory.total: ${Date.now() - factoryT0}ms`);
  options.onBootStage?.({ phase: "factory.total", durationMs: Date.now() - factoryT0, ok: true });

  /*
  FNXC:PluginPostgresContract 2026-07-14-18:32:
  Plugin DDL uses a one-shot administrative pool created only after a validated
  declarative plan arrives. The TaskStore holds the executor capability, not
  the connection, and PluginContext exposes neither one to runtime hooks.
  */
  taskStore.setPluginPostgresSchemaExecutor(async (contracts: readonly LoadedPluginSchemaContract[]) => {
    const schemaConnections = resolvedBackend.mode === "external"
      ? await createConnectionSet(env, {
          backend: resolvedBackend,
          poolMax: 1,
          bypassProjectIsolation: true,
        })
      : await createConnectionSetFromUrl(resolvedBackend, {
          poolMax: 1,
          env,
          bypassProjectIsolation: true,
        });
    try {
      await runLoadedPluginSchemaInitHooks(schemaConnections.migration, contracts);
    } finally {
      await schemaConnections.close();
    }
  });

  /*
  FNXC:PostgresMigrationBanner 2026-07-12:
  Step 7.5 — persist the auto-migration notice into project settings so the
  dashboard shows a one-time "your data was migrated and a backup exists"
  banner (dismissible; a "Need help?" button links to the Fusion Discord).
  Best-effort: a failed settings write must not fail a boot whose migration
  already succeeded — the loud path is the migration itself (Step 5.5).
  */
  if (autoMigrationNotice) {
    try {
      const { patchProjectSettings } = await import("../task-store/async/async-settings.js");
      await patchProjectSettings(asyncLayer, {
        sqliteMigrationNotice: { ...autoMigrationNotice, dismissed: false },
      });
    } catch (err) {
      log.warn(`startup-factory: failed to persist the migration notice (banner will not show): ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // FNXC:SqliteRemoval 2026-06-25-00:00:
  // Dual-read harness integration removed. The dual-read cutover harness was
  // a transitional operator tool that should NOT ship to end users. The upgrade
  // path is auto-migrate (migrator + row-count verification) + keep the SQLite
  // file as a backup. The harness was deleted so it never becomes a maintenance
  // burden.

  const shutdownEmbedded = embeddedLifecycle;
  return {
    taskStore,
    backend: resolvedBackend,
    asyncLayer,
    async shutdown() {
      /*
      FNXC:BoundedShutdown 2026-12-13-03:05 (RUFU-928):
      Close the TaskStore first (releases the AsyncDataLayer / pool), then stop the embedded cluster if
      one was started. Best-effort: log errors. The ORDER is unchanged - engines and executors have
      already stopped when this runs, and the store close precedes the cluster stop by contract - but
      each wait is now individually bounded: an unbounded store close would re-create the same tail the
      embedded stop bound exists to remove, so the store close gets its own step budget and the stop
      wait its own global budget, each with a recorded outcome (settled | timed-out).
      */
      const { stepBudgetMs } = resolveShutdownBudget();
      try {
        const { settled } = await boundedSettle(stepBudgetMs, taskStore.close());
        if (!settled) {
          log.warn(
            `startup-factory: TaskStore.close() did not settle within ${stepBudgetMs}ms (stopWaitOutcome: timed-out); abandoning the wait`,
          );
        }
      } catch (err) {
        log.warn(`startup-factory: TaskStore.close() failed during shutdown: ${
          err instanceof Error ? err.message : String(err)
        }`);
      }
      if (shutdownEmbedded) {
        try {
          const stopWaitOutcome = await stopEmbeddedRuntime(
            shutdownEmbedded,
            embeddedRuntimeLease,
            embeddedRuntimeUrl,
            embeddedOwnsProcess,
          );
          if (stopWaitOutcome === "timed-out") {
            log.warn(`startup-factory: shutdown recorded stopWaitOutcome: timed-out`);
          }
        } catch (err) {
          log.warn(`startup-factory: embedded PostgreSQL stop failed during shutdown: ${
            err instanceof Error ? err.message : String(err)
          }`);
        }
      }
    },
  
    async detachKeepingEmbedded() {
      // Same bounded store-close shape as shutdown(): the detach caller may itself be on a shutdown
      // path, and an unbounded store close here would re-create the tail this card removes.
      const { stepBudgetMs } = resolveShutdownBudget();
      try {
        const { settled } = await boundedSettle(stepBudgetMs, taskStore.close());
        if (!settled) {
          log.warn(
            `startup-factory: TaskStore.close() did not settle within ${stepBudgetMs}ms during detach (stopWaitOutcome: timed-out); abandoning the wait`,
          );
        }
      } catch (err) {
        log.warn(`startup-factory: TaskStore.close() failed during detach: ${
          err instanceof Error ? err.message : String(err)
        }`);
      }
      if (shutdownEmbedded) {
        try {
          (shutdownEmbedded as unknown as { detachWithoutStop?: () => void }).detachWithoutStop?.();
          if (embeddedRuntimeLease) await releaseEmbeddedRuntimeLease(embeddedRuntimeLease);
        } catch (err) {
          log.warn(`startup-factory: embedded PostgreSQL detach failed: ${
            err instanceof Error ? err.message : String(err)
          }`);
        }
      }
    },
  };
}
