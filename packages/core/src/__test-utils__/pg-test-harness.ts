/**
 * FNXC:TestMigrationTail 2026-06-24-16:00:
 * Reusable PostgreSQL test fixture for the SQLite→PostgreSQL migration.
 *
 * `createTaskStoreForTest()` is the canonical helper that test files use to
 * obtain a PG-backed TaskStore (or any store) connected to a fresh, isolated
 * PostgreSQL database. It eliminates the ~60 lines of boilerplate (adminExec,
 * CREATE/DROP DATABASE, connection set, schema baseline, AsyncDataLayer) that
 * every postgres/*.test.ts file previously duplicated.
 *
 * Design:
 *   - Each call creates a uniquely-named test database (DB-per-test isolation).
 *   - The schema baseline is applied via the schema applier.
 *   - The returned `PgTestHarness` exposes the ready `TaskStore`, the raw
 *     `AsyncDataLayer` (for direct row seeding), and a `teardown()` that drops
 *     the database and closes all connections.
 *   - When PostgreSQL is unreachable, `pgDescribe` skips in every non-blocking
 *     lane (and for `FUSION_PG_TEST_SKIP=1`), so a machine without a server
 *     never turns an ordinary suite red. In the one blocking `test:pg-gate`
 *     carrier lane it refuses instead of skipping — see `pg-lane-disposition.ts`.
 *
 * Usage pattern:
 * ```ts
 * import { pgDescribe, createTaskStoreForTest } from "@fusion/test-utils/pg-test-harness";
 *
 * const pgTest = pgDescribe("my PG integration test");
 *
 * pgTest("creates a task and reads it back", async () => {
 *   const h = await createTaskStoreForTest();
 *   try {
 *     const task = await h.store.createTask({ description: "hello" });
 *     expect(task.id).toBeTruthy();
 *   } finally {
 *     await h.teardown();
 *   }
 * });
 * ```
 *
 * The gate-safe contract is two-tier, not one rule: skipping is free only where the same coverage
 * exists in another lane. A unit or full-suite run auto-skips when PG is unreachable, so CI without a
 * server stays green; `test:pg-gate` is the sole carrier of the transactional-handoff and
 * task-lifecycle invariants, so the same condition makes it run-and-fail and
 * `scripts/assert-pg-gate-executed.mjs` refuses a lane that executed nothing. Run locally with
 * `pnpm pg:test:up` (or `FUSION_PG_TEST_URL_BASE` at a server you can authenticate to) to exercise
 * the PG paths.
 */

import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createPostgresDdlAdmissionGate } from "./pg-ddl-admission.js";
import { tmpdir } from "node:os";
import { parsePgProbeTarget, probePgUsable } from "./pg-startup-probe.js";

import {
  createPgTimeoutBoundaryObserver,
  type PgTimeoutBoundaryObserver,
  type PgTimeoutBoundaryProbePayload,
  type PgTimeoutBoundaryProbeBounds,
} from "./pg-timeout-boundary-observer.js";
import {
  createPgTeardownDiagnostics,
  getPgTeardownDiagnosticsProbeTimeoutMs,
  getPgTeardownDiagnosticsStatementTimeoutMs,
  type PgTeardownActivityRow,
} from "./pg-teardown-diagnostics.js";
import { describe as vitestDescribe, expect as vitestExpect } from "vitest";
import {
  formatPgLaneRefusal,
  formatPgLaneSkipNotice,
  PG_LANE_NOT_PROBED,
  readPgLaneEnv,
  resolvePgLaneDisposition,
  type PgLaneDecision,
} from "./pg-lane-disposition.js";
import postgres, { type Sql } from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../postgres/schema/index.js";
import type { ResolvedBackend } from "../postgres/backend-resolver.js";
import { createConnectionSetFromUrl } from "../postgres/connection.js";
import { applySchemaBaseline } from "../postgres/schema-applier.js";
import { decoratePgProvisioningError } from "./pg-provisioning-diagnostics.js";
import {
  createAsyncDataLayer,
  type AsyncDataLayer,
} from "../postgres/data-layer.js";
import { TaskStore } from "../store.js";
import {
  PROJECT_SCHEMA,
  CENTRAL_SCHEMA,
  ARCHIVE_SCHEMA,
} from "../postgres/schema/_shared.js";
import {
  projectTableNames,
  centralTableNames,
  archiveTableNames,
} from "../postgres/schema/index.js";

/*
FNXC:PgTestReservedPorts 2026-12-09-22:45 (RUFU-848):
The code-owned default port lives in the side-effect-free leaf pg-test-defaults.ts so test
files that only need the default URL can import it without paying this harness's module-load
TCP probe. Re-exported here so the harness's public surface (@fusion/test-utils/pg-test-harness)
keeps carrying the constant alongside PG_TEST_URL_BASE.
*/
export { DEFAULT_PG_TEST_PORT, DEFAULT_PG_TEST_URL_BASE } from "./pg-test-defaults.js";

import { DEFAULT_PG_TEST_URL_BASE } from "./pg-test-defaults.js";

/**
 * Base URL for the test PostgreSQL server. Defaults to the code-owned port Fusion provisions
 * (DEFAULT_PG_TEST_URL_BASE, 25432 since RUFU-848 - never the global PostgreSQL default 5432).
 * Override via FUSION_PG_TEST_URL_BASE.
 */
export const PG_TEST_URL_BASE =
  process.env.FUSION_PG_TEST_URL_BASE ?? DEFAULT_PG_TEST_URL_BASE;

let pgLaneAnnounced = false;

/**
 * One line per process, on the stream a lane log keeps. The dispositions are opposite claims and must
 * never share a sentence: a lane about to skip has to say so, and a lane about to run-and-fail must not
 * be described as skipping - the old single sentence did exactly that, and it is the sentence RUFU-1041
 * was opened on. Every sentence is authored in `pg-lane-disposition.ts`, so the reason code, the target
 * and the remedy cannot drift from the rule that produced them.
 *
 * All three branches use one stream (`console.error`) so a lane log cannot carry a skip explanation and
 * a refusal explanation in two places. Measured reach under `--silent=passed-only`, which every gate
 * lane uses: a file whose own tests were skipped has both its stdout and stderr elided, so the line
 * reaches the lane log from the global-setup import of this module instead - which is why the
 * setup-participation marker belongs in the blocking lane's environment
 * (`assert-pg-gate-executed.mjs` sets it) and why that wrapper states the counts itself rather than
 * trusting this line to be visible.
 */
function announcePgLaneDisposition(decision: PgLaneDecision): void {
  if (pgLaneAnnounced) return;
  pgLaneAnnounced = true;
  if (decision.disposition === "refuse") {
    console.error(formatPgLaneRefusal(decision));
    return;
  }
  if (decision.disposition === "skip" && decision.requireExecution) {
    console.error(formatPgLaneSkipNotice(decision));
    return;
  }
  if (decision.disposition === "skip" && decision.reasonCode !== "explicit-skip") {
    console.error(
      `[pg-test-harness] PG_GATE_LANE_SKIP reason=${decision.reasonCode}: the PostgreSQL test target is`
        + " not usable by this process, so pgDescribe suites will SKIP rather than crash mid-run."
        + " This is the non-blocking lane behavior; in test:pg-gate the same condition refuses instead."
        + " Point FUSION_PG_TEST_URL_BASE at a server this process can authenticate to (see"
        + " docs/testing.md) to run them.",
    );
  }
}

/**
 * FNXC:FixPgTestsAndCi 2026-06-26-09:00:
 * Whether PostgreSQL-backed tests should run.
 *
 * A test suite is gated to run only when ALL of the following hold:
 *   1. FUSION_PG_TEST_SKIP is not "1" (explicit opt-out).
 *   2. PG_TEST_URL_BASE is set and non-empty (not disabled entirely).
 *   3. The target host:port is actually accepting TCP connections AND the
 *      startup handshake does not prove the server refuses this URL's identity.
 *
 * The reachability probe (#3) is what was missing: previously PG_AVAILABLE
 * was always truthy because the URL default is non-empty and the skip flag is
 * never set in CI, so pgDescribe suites ran (and failed) in environments
 * without PostgreSQL. Now they correctly skip via describe.skip.
 *
 * FNXC:PgProbeAuth 2026-11-09-09:42 (RUFU-517):
 * Condition #3 was still only half a contract. A server that accepts TCP but
 * refuses authentication is unreachable *for this harness*, and it made three
 * workspace land/finalize files fail mid-run on `password authentication failed`
 * instead of skipping as documented. The handshake half is refusal-only, so an
 * environment that can connect is never newly silenced.
 *
 * FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
 * Condition #3 stayed a single boolean answering two questions, and for
 * `test:pg-gate` the "skip" answer was wrong: one merge-blocking carrier lane of
 * three invariants reported `Tests 13 skipped (13)` with exit 0. PG_AVAILABLE
 * keeps meaning exactly "this process can connect" — widening it would have made
 * the golden-template preflight, the DDL admission seam, and every
 * `PG_AVAILABLE ? describe : describe.skip` call site claim a connection they do
 * not have. Whether a refusal means skip or refusal moved to
 * `resolvePgLaneDisposition`, which takes the lane marker as an input.
 */
const pgProbeTarget = parsePgProbeTarget(PG_TEST_URL_BASE);

/*
 * The opt-out short-circuits before the probe deliberately: FUSION_PG_TEST_SKIP=1 means "do not touch
 * PostgreSQL", and a probe still opens a TCP connection to the server the operator just excluded.
 */
const pgProbe = readPgLaneEnv(process.env).skipRequested
  ? PG_LANE_NOT_PROBED
  : probePgUsable(pgProbeTarget);

/**
 * What this process decided about `pgDescribe`: run, refuse, or skip, plus the reason code that
 * decided it. Exported so a lane log and any consumer can read the decision instead of inferring it
 * from a skip count, and so the refusal sentence is authored from the same object the rule returned.
 */
export const PG_LANE = resolvePgLaneDisposition({
  urlBase: PG_TEST_URL_BASE,
  probe: pgProbe,
  target: pgProbeTarget,
});

/**
 * "This process can connect." The lane rule never widens it: `vitest-teardown.ts`'s golden-template
 * preflight and `__pgTestDdlAdmission` below would provision against a server this process cannot
 * authenticate to if a refusal ever made this truthy.
 */
export const PG_AVAILABLE = PG_LANE.available;

announcePgLaneDisposition(PG_LANE);
/** Test-only observation seam for proving harness DDL remains structurally bounded. */
export const __pgTestDdlAdmission = createPostgresDdlAdmissionGate({
  available: () => PG_AVAILABLE,
  urlBase: PG_TEST_URL_BASE,
});

/**
 * A conditional `describe` that runs when PG is available and skips otherwise.
 * Use this instead of bare `describe` for any test file that needs a real
 * PostgreSQL connection.
 *
 * FNXC:SqliteFinalRemoval 2026-06-25-00:00:
 * When PG is unavailable, this delegates to `describe.skip` (NOT a no-op) so
 * vitest registers a skipped suite. A no-op leaves the test file with zero
 * registered tests, which vitest treats as a failure ("no tests found") —
 * breaking the gate-safe contract in CI environments without PostgreSQL.
 *
 * FNXC:PgGateLaneRefusal 2026-11-30-22:34 (RUFU-1041):
 * The selection stays exactly two-valued — `vitestDescribe` or `vitestDescribe.skip`, never a custom
 * wrapper — because the zero-registration failure mode above is what the `.skip` half exists to
 * prevent, and a third shape would reintroduce it. What changed is the INPUT: `skip` is now chosen
 * only when the lane disposition allows a skip, so the sole blocking carrier registers its suites and
 * fails at the real connection instead of registering them as skipped.
 */
export const pgDescribe: typeof vitestDescribe = PG_LANE.disposition === "skip"
  ? (vitestDescribe.skip as typeof vitestDescribe)
  : vitestDescribe;

/**
 * The harness returned by `createTaskStoreForTest()`. Provides the ready
 * TaskStore plus everything needed for direct row seeding and teardown.
 */
export interface PgTestHarness {
  /** A TaskStore constructed in backend mode (asyncLayer injected, no SQLite). */
  readonly store: TaskStore;
  /** The AsyncDataLayer backing the store. Use `.db` for Drizzle queries. */
  readonly layer: AsyncDataLayer;
  /** A separate admin Drizzle connection for direct row inspection/seeding. */
  readonly adminDb: PostgresJsDatabase;
  /*
  FNXC:PgTestHarness 2026-07-27-18:55:
  The RAW tagged-template client behind `adminDb`. Needed because several persisted fields are
  stamped by the store on every write (`updatedAt`, `columnMovedAt`), so a fixture that must
  present an AGED row — anything testing a staleness threshold — cannot express it through
  `updateTask` at all: the patch is accepted and the value silently replaced with `now`. Consumers
  outside `@fusion/core` also cannot reach `adminDb` usefully, since driving it needs `drizzle-orm`
  and the table schema, neither of which is a dependency of the engine package.
  Seeding only — never a substitute for asserting through the real read path.
  */
  readonly adminSql: Sql;
  /** The temp rootDir used for filesystem-backed operations. */
  readonly rootDir: string;
  /** The unique test database name (for diagnostics). */
  readonly dbName: string;
  /** The default-off boundary observer retained for this harness lifecycle. */
  readonly timeoutObserver: PgTimeoutBoundaryObserver;
  /** The full test connection URL. */
  readonly testUrl: string;
  /** Drop the test database, close connections, and remove the temp dir. */
  teardown(): Promise<void>;
}

let dbNameCounter = 0;

function uniqueDbName(prefix = "fusion_test"): string {
  dbNameCounter += 1;
  return `${prefix}_${process.pid}_${dbNameCounter}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * FNXC:FixPgTestsAndCi 2026-06-26-09:05:
 * Async admin DDL (CREATE/DROP DATABASE). Replaces the prior execSync call
 * that violated AGENTS.md's execSync ban (only short git plumbing may use
 * execSync) and could hang the vitest worker with no timeout.
 *
 * FNXC:PgTestHarness 2026-07-18-17:27:
 * Do not shell out to `psql` for CREATE/DROP DATABASE. Under loaded engine
 * suites, orphaned `psql -f -` children outlived the 30s test timeout and
 * failed the vitest subprocess guard (workflow-graph-task-runner CU-U2).
 * Route admin DDL through the same short-lived postgres.js maintenance
 * connection as template lifecycle so no shell children are tracked.
 * Bounded by Promise.race so a stuck catalog lock cannot hang the worker.
 *
 * FNXC:PgTestHarness 2026-07-22-03:15:
 * Client-side Promise.race alone left in-flight `client.unsafe(statement)`
 * running after timeout — a delayed DROP DATABASE WITH (FORCE) could still
 * complete and kill later tests' connections. Own the maintenance client so
 * timeout can SET statement_timeout (server cancel) and force-close the
 * socket before the caller returns.
 */
/**
 * FNXC:PgTestHarnessTeardownDiagnostics 2026-08-16-19:12:
 * A watchdog must inspect a separate maintenance connection: adminSql and the
 * runtime layer can be the close phase currently stuck. Abort force-closes this
 * dedicated socket so a failed diagnostic cannot outlive the teardown it observes.
 */
function createPgStatActivityProbe(
  probeTimeoutMs = getPgTeardownDiagnosticsProbeTimeoutMs(),
): (signal: AbortSignal) => Promise<readonly PgTeardownActivityRow[]> {
  return async (signal) => {
    const maintUrl = new URL(PG_TEST_URL_BASE);
    maintUrl.pathname = "/postgres";
    const client = postgres(maintUrl.toString(), {
      max: 1,
      prepare: false,
      connect_timeout: 1,
      onnotice: () => {},
    });
    const abort = () => { void client.end({ timeout: 0 }).catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      await client.unsafe(`SET statement_timeout = ${getPgTeardownDiagnosticsStatementTimeoutMs(probeTimeoutMs)}`);
      return await client.unsafe<PgTeardownActivityRow[]>(`
        SELECT pid, datname, usename, state, wait_event_type, wait_event, backend_type,
          now() - query_start AS query_age, left(query, 200) AS query,
          count(*) OVER ()::int AS total_backends
        FROM pg_stat_activity
        ORDER BY datname NULLS LAST, pid
      `);
    } finally {
      signal.removeEventListener("abort", abort);
      await client.end({ timeout: 5 }).catch(() => {});
    }
  };
}

/**
 * The timeout-boundary observer owns this separate maintenance connection. It
 * never reuses a harness pool, so a snapshot cannot wait behind the operation
 * it is diagnosing.
 */
/*
FNXC:PgTimeoutBoundaryObserver 2026-08-19-14:43:
FN-9149 requires probe records to describe the same safety bounds the maintenance
connection actually enforces. The observer resolves and tightens untrusted env
values once, then passes those resolved limits here rather than allowing this
production probe to reread a larger raw timeout.
*/
function createPgTimeoutBoundaryProbe(): (signal: AbortSignal, bounds: PgTimeoutBoundaryProbeBounds) => Promise<PgTimeoutBoundaryProbePayload> {
  return async (signal, bounds) => {
    const maintUrl = new URL(PG_TEST_URL_BASE);
    maintUrl.pathname = "/postgres";
    const { probeTimeoutMs: probeTimeout, statementTimeoutMs: statementTimeout } = bounds;
    const client = postgres(maintUrl.toString(), {
      max: 1,
      prepare: false,
      // postgres accepts whole seconds here; the observer AbortSignal remains
      // the precise client-side deadline when the resolved bound is subsecond.
      connect_timeout: Math.max(1, Math.ceil(probeTimeout / 1_000)),
      onnotice: () => {},
    });
    const abort = () => { void client.end({ timeout: 0 }).catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    const goldenName = goldenTemplateName();
    try {
      await client.unsafe(`SET statement_timeout = ${Math.trunc(statementTimeout)}`);
      const [activity, locks, marker] = await Promise.all([
        client.unsafe<Array<PgTeardownActivityRow & { blockingPids?: number[] }>>(`
          SELECT pid, datname, usename, state, wait_event_type, wait_event, backend_type,
            now() - query_start AS query_age, left(query, 200) AS query,
            count(*) OVER ()::int AS total_backends, pg_blocking_pids(pid) AS "blockingPids"
          FROM pg_stat_activity ORDER BY datname NULLS LAST, pid
        `),
        client.unsafe<Array<{ pid: number; locktype: string; granted: boolean; blockingPids: number[] }>>(`
          SELECT l.pid, l.locktype, l.granted, pg_blocking_pids(l.pid) AS "blockingPids"
          FROM pg_locks l WHERE l.pid IS NOT NULL
        `),
        client.unsafe<Array<{ markerPresent: boolean; ownerPid: number | null; advisoryHolders: number[]; advisoryWaiters: number[] }>>(
          `SELECT EXISTS(SELECT 1 FROM ${GOLDEN_MARKER_QUALIFIED} WHERE name = $1) AS "markerPresent",
             NULLIF(regexp_replace($1, '^fusion_schema_template_([0-9]+).*$', '\\1'), $1)::int AS "ownerPid",
             ARRAY(SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objid = hashtext($1) AND granted) AS "advisoryHolders",
             ARRAY(SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND objid = hashtext($1) AND NOT granted) AS "advisoryWaiters"`,
          [goldenName],
        ).catch(() => [{ markerPresent: false, ownerPid: null, advisoryHolders: [], advisoryWaiters: [] }]),
      ]);
      const template = marker[0] ?? { markerPresent: false, ownerPid: null, advisoryHolders: [], advisoryWaiters: [] };
      return {
        cluster: { activity, locks, totalBackends: activity[0]?.total_backends ?? 0 },
        template: { goldenTemplateName: goldenName, ...template, isOwner: template.ownerPid === process.pid },
      };
    } finally {
      signal.removeEventListener("abort", abort);
      await client.end({ timeout: 5 }).catch(() => {});
    }
  };
}

/**
 * FNXC:PgTestDdlAdmission 2026-08-16-21:29:
 * FN-9130 measured both uniform and drop-only advisory admission as worse than
 * the recorded ungated baseline. Keep this harness helper direct: the reusable
 * primitive remains independently tested, but its wiring is intentionally not
 * shipped until a candidate proves it improves the loaded 12-worker lane.
 */
async function gatedDdl(client: ReturnType<typeof postgres>, statement: string): Promise<void> {
  await client.unsafe(statement);
}

async function adminExecAsync(statement: string, timeoutMs = 15_000): Promise<void> {
  let timedOut = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  let client: ReturnType<typeof postgres> | undefined;
  try {
    await Promise.race([
      (async () => {
        const maintUrl = new URL(PG_TEST_URL_BASE);
        maintUrl.pathname = "/postgres";
        client = postgres(maintUrl.toString(), {
          max: 1,
          prepare: false,
          onnotice: () => {},
        });
        // Server-side cancel slightly before the JS race so PG stops the statement.
        const serverTimeoutMs = Math.max(1_000, timeoutMs - 500);
        await client.unsafe(`SET statement_timeout = ${serverTimeoutMs}`);
        await gatedDdl(client, statement);
      })(),
      new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          // Force-close the socket so a late DROP/CREATE cannot outlive this call.
          void client?.end({ timeout: 0 }).catch(() => {});
          reject(new Error(`adminExec timed out after ${timeoutMs}ms: ${statement}`));
        }, timeoutMs);
      }),
    ]);
  } catch (error) {
    if (timedOut) {
      throw error;
    }
    throw new Error(
      `adminExec failed: ${error instanceof Error ? error.message : String(error)}\nstatement: ${statement}`,
    );
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
    if (client) {
      await client.end({ timeout: 5 }).catch(() => {});
    }
  }
}

/**
 * FNXC:PgTestTemplateDb 2026-07-16-17:40:
 * Slow-test fix: applying the full Fusion schema baseline on every fresh test
 * database cost ~530ms per test file. With ~23 pg-gate files fanned across
 * forks against one PostgreSQL server, those DDL applies serialize and dominate
 * gate wall-time (mission-store.pg alone measured 6s isolated / 28s under load).
 *
 * Instead we apply the schema ONCE per worker module instance into a reusable
 * template database, then create each test database with `CREATE DATABASE ... TEMPLATE`
 * — a fast server-side file copy that skips re-running the DDL. Dead-pid templates
 * left by crashed/prior runs are swept before creating a new one.
 *
 * FNXC:PgTestTemplateDb 2026-07-17-14:34:
 * Vitest's `pool: "threads"` plus module isolation gives dashboard files separate
 * harness module registries while they share one process pid. A pid-only template
 * name let those independent memos concurrently drop and create the same database.
 * A shared template guarded only during creation is insufficient because this
 * module-local copy mutex cannot serialize cross-module `CREATE DATABASE ... TEMPLATE`
 * calls against one source. Give each module instance a nonce-bearing template so
 * creation and copying always use disjoint sources; the dead-pid sweep keeps every
 * live sibling's template and reclaims only orphaned process-owned templates.
 */
const SCHEMA_TEMPLATE_PREFIX = "fusion_schema_template";
const schemaTemplateInstanceNonce = randomUUID().replace(/-/g, "").slice(0, 12);
const schemaTemplateName = `${SCHEMA_TEMPLATE_PREFIX}_${process.pid}_${schemaTemplateInstanceNonce}`;

/** The per-module template database name, disjoint across same-pid module registries. */
function templateDbName(): string {
  return schemaTemplateName;
}

/*
FNXC:PgTestTemplateDb 2026-07-19-17:20:
Slow-test fix (gate reliability): the per-module nonce template applied the full
Fusion schema baseline (~530ms of DDL) once PER isolated test file. With ~24
pg-gate files fanned across forks against one PostgreSQL server, those baselines
run concurrently, the DDL/CREATE DATABASE calls serialize server-side, and the
per-file `beforeAll` blew past the 15s hookTimeout nondeterministically (observed
18/23 then 5/23 then 8/23 files failing across back-to-back runs). Raising the
timeout is forbidden appeasement, so instead we remove the redundant work: apply
the baseline exactly ONCE per vitest invocation into a run-shared, read-only
"golden" template, then build each per-module template as a fast server-side
`CREATE DATABASE ... TEMPLATE golden` copy. Concurrent copies from one
connection-free template are safe (empirically verified); only active sessions on
a template trigger "source database is being accessed". Per-module templates and
their drop/half-built/exists lifecycle hooks are preserved so module isolation
and the template-concurrency regression tests keep their exact semantics.

The golden template is named with the vitest MAIN-process pid
(FUSION_PG_TEMPLATE_OWNER_PID, exported by globalSetup and inherited by every
fork) plus the shared run token, so all forks of one run resolve the SAME golden
name and the existing dead-pid sweep reclaims it once the run's main process
exits. Cross-fork build coordination uses a Postgres advisory lock keyed on the
golden name; readiness is tracked by a marker table in the maintenance database
so the readiness check never opens a session on the golden template.
*/
/** Schema-qualified readiness marker table; a compile-time constant, safe to inline in SQL. */
const GOLDEN_MARKER_QUALIFIED = "public._fusion_golden_templates";

/** Lowercase-alnum, bounded suffix safe for a database identifier. */
function sanitizeTemplateToken(raw: string): string {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  return cleaned.length > 0 ? cleaned.slice(-16) : "default";
}

/**
 * Identity shared across every fork of a single vitest invocation. Both come
 * from globalSetup (vitest-teardown.ts): the owner pid is the main vitest
 * process pid; the run token derives from the per-invocation worker root. When
 * either is absent (a direct harness import with no globalSetup), the golden
 * template degrades to a process-local identity so isolated unit tests still
 * work — they simply do not share a golden across processes.
 */
function goldenTemplateOwnerPid(): number {
  const raw = process.env.FUSION_PG_TEMPLATE_OWNER_PID?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const pid = Number.parseInt(raw, 10);
    if (Number.isFinite(pid) && pid > 0) return pid;
  }
  return process.pid;
}

function goldenTemplateRunToken(): string {
  const workerRoot = process.env.FUSION_TEST_WORKER_ROOT?.trim();
  if (workerRoot) return sanitizeTemplateToken(basename(workerRoot));
  const runToken = process.env.FUSION_TEST_RUN_TOKEN?.trim();
  if (runToken) return sanitizeTemplateToken(runToken);
  return sanitizeTemplateToken(schemaTemplateInstanceNonce);
}

/**
 * Golden template name. The `<ownerPid>` segment keeps `parseTemplatePid`
 * working so the dead-pid sweep reclaims a finished run's golden; the `golden`
 * marker in the alnum suffix keeps it disjoint from per-module templates that
 * share the same pid namespace.
 */
function goldenTemplateName(): string {
  return `${SCHEMA_TEMPLATE_PREFIX}_${goldenTemplateOwnerPid()}_golden${goldenTemplateRunToken()}`;
}

/** Extract the pid embedded in a template DB name, or null if it doesn't match. */
function parseTemplatePid(dbName: string): number | null {
  const match = new RegExp(`^${SCHEMA_TEMPLATE_PREFIX}_(\\d+)(?:_[a-z0-9]+)?$`).exec(dbName);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isFinite(pid) ? pid : null;
}

/*
FNXC:PgTestOrphanSweep 2026-10-15-00:14:
FN-9550 retains dead-run artifact recovery without allowing a large catalog or
an ambiguous name to consume the merge-gate setup budget. `parsePerFileDbPid`
recognizes only the helper's `_<pid>_<counter>_<random6>` tail; cleanup additionally
requires a dead owner and zero attached sessions. A bounded inspection leaves
all malformed, live, unknown, current-run, and uninspected databases untouched.
*/
function parsePerFileDbPid(dbName: string): number | null {
  // Never treat a schema-template database as a per-file database; those have
  // their own dedicated sweep keyed on `parseTemplatePid`.
  if (dbName.startsWith(`${SCHEMA_TEMPLATE_PREFIX}_`)) return null;
  // Match the `uniqueDbName` tail: `_<pid>_<counter>_<random6>`. The greedy
  // prefix backtracks so a prefix ending in digits (e.g. `fusion_u8_health`)
  // still resolves the pid as the first of the three trailing segments.
  const match = /^fusion_.*_(\d+)_(\d+)_[a-z0-9]{6}$/.exec(dbName);
  if (!match) return null;
  const pid = Number.parseInt(match[1], 10);
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}

/**
 * FNXC:PgTestTemplateDb 2026-07-16-17:40:
 * A template left behind by a crashed/finished process is only reclaimable if
 * its owning pid is gone. `process.kill(pid, 0)` probes liveness without
 * signalling: ESRCH => dead (sweepable); EPERM => alive under another user
 * (keep). Treat any non-ESRCH error as alive so we never drop a live template.
 */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

const MAX_ORPHAN_CLEANUP_CANDIDATES = 16;

export interface PgOrphanInventoryRow {
  readonly datname: string;
  /** Any attached backend is unsafe: a cleanup race must fail closed. */
  readonly sessionCount: number;
}

export interface PgOrphanCleanupPlan {
  readonly candidates: readonly string[];
  /** True means the catalog inspection was deliberately incomplete, never clean. */
  readonly truncated: boolean;
}

/**
 * FNXC:PgGateOrphanCleanup 2026-10-15-00:14:
 * FN-9550 bounds setup-time catalog work and treats generated names as a necessary,
 * not sufficient, ownership proof. Only strict Fusion test identities with a dead
 * owner and no attached sessions are eligible; malformed, current-run, live, unknown,
 * and concurrently used databases remain untouched.
 */
export function planPgOrphanCleanup(
  inventory: readonly PgOrphanInventoryRow[],
  currentGoldenName: string,
  ownerIsAlive: (pid: number) => boolean = isPidAlive,
): PgOrphanCleanupPlan {
  const bounded = inventory.slice(0, MAX_ORPHAN_CLEANUP_CANDIDATES);
  const candidates = bounded.flatMap(({ datname, sessionCount }) => {
    if (datname === currentGoldenName || sessionCount !== 0) return [];
    const ownerPid = parseTemplatePid(datname) ?? parsePerFileDbPid(datname);
    if (ownerPid === null || ownerIsAlive(ownerPid)) return [];
    return [datname];
  });
  return {
    candidates,
    truncated: inventory.length > MAX_ORPHAN_CLEANUP_CANDIDATES,
  };
}

/**
 * Open a short-lived admin connection to the maintenance ("postgres") database
 * on the same server, run `fn`, and always close. Used for template lifecycle
 * (listing/sweeping/creating template DBs) and for adminExecAsync DDL that needs
 * no result rows.
 */
async function withMaintenanceSql<T>(
  fn: (client: ReturnType<typeof postgres>) => Promise<T>,
): Promise<T> {
  const maintUrl = new URL(PG_TEST_URL_BASE);
  maintUrl.pathname = "/postgres";
  const client = postgres(maintUrl.toString(), {
    max: 1,
    prepare: false,
    onnotice: () => {},
  });
  try {
    return await fn(client);
  } catch (error) {
    throw decoratePgProvisioningError(error, PG_TEST_URL_BASE);
  } finally {
    await client.end({ timeout: 5 }).catch(() => {});
  }
}

/** Test-only lifecycle controls for deterministic template-state regression tests. */
export const __pgTestTemplateTestHooks = {
  templateName: templateDbName,
  async templateExists(): Promise<boolean> {
    const templateName = templateDbName();
    return withMaintenanceSql(async (client) => {
      const rows = await client<{ exists: boolean }[]>`
        SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = ${templateName}) AS exists
      `;
      return rows[0]?.exists === true;
    });
  },
  async dropTemplate(): Promise<void> {
    const templateName = templateDbName();
    await withMaintenanceSql(async (client) => {
      await gatedDdl(client, `DROP DATABASE IF EXISTS "${templateName}" WITH (FORCE)`);
    });
  },
  async createHalfBuiltTemplate(): Promise<void> {
    const templateName = templateDbName();
    await withMaintenanceSql(async (client) => {
      await gatedDdl(client, `DROP DATABASE IF EXISTS "${templateName}" WITH (FORCE)`);
      await gatedDdl(client, `CREATE DATABASE "${templateName}"`);
    });
  },
  // FNXC:PgTestOrphanSweep 2026-09-28-00:32: exposed for pure-function coverage
  // of the per-file orphan-sweep name matcher (it must extract the owning pid
  // for real per-file names and return null for anything else so the sweep can
  // never drop a template or a legitimate Fusion project database).
  parsePerFileDbPid,
};

/*
 * FNXC:PgTestTemplateDb 2026-07-17-22:25:
 * Do not register module-local `beforeExit` cleanup. Vitest can reach a transient
 * beforeExit state while sibling isolated module registries still copy from their
 * templates, so that handler races and drops live sources. The dead-pid sweep in
 * ensureSchemaTemplate reclaims templates after the owning worker actually exits.
 */

/**
 * FNXC:PgTestTemplateDb 2026-07-16-17:40:
 * CREATE DATABASE ... TEMPLATE connects to the source template and errors if
 * any other session is attached ("source database is being accessed by other
 * users"). Each module instance now owns a disjoint nonce-bearing template;
 * concurrent calls within that instance still share its source, so serialize
 * its template-copy step through a chained mutex.
 */
let createFromTemplateChain: Promise<unknown> = Promise.resolve();
function serializeTemplateCopy<T>(fn: () => Promise<T>): Promise<T> {
  const run = createFromTemplateChain.then(fn, fn);
  createFromTemplateChain = run.then(
    () => {},
    () => {},
  );
  return run;
}

/**
 * FNXC:PgTestTemplateDb 2026-07-19-17:20:
 * Ensure the run-shared golden template exists with the full Fusion schema
 * baseline applied, and return its name. Memoized per module instance so the
 * advisory-lock round trip happens at most once per module; the ~530ms baseline
 * apply happens at most once per vitest invocation across ALL forks.
 *
 * On entry it sweeps templates orphaned by crashed/finished processes (dead pid)
 * plus stale golden marker rows, then builds the golden template under a
 * Postgres advisory lock keyed on the golden name so only one fork applies the
 * baseline while siblings block, then reuse. A marker row in the maintenance DB
 * records readiness so the check never opens a session on the golden template
 * (which would break concurrent `CREATE DATABASE ... TEMPLATE golden` copies).
 * On failure the memo is cleared so a later call can rebuild.
 */
let goldenTemplateReady: Promise<string> | null = null;
function ensureGoldenTemplate(): Promise<string> {
  if (goldenTemplateReady) return goldenTemplateReady;
  const ready = (async (): Promise<string> => {
    const goldenName = goldenTemplateName();
    // The advisory lock is a SESSION lock on this maintenance connection, so the
    // whole build (including the baseline apply on a separate connection) must
    // run inside ONE withMaintenanceSql call — closing the connection releases
    // the lock. A sibling fork blocks on pg_advisory_lock until the winner has
    // fully built the golden template and recorded its ready marker.
    await withMaintenanceSql(async (client) => {
      /*
      FNXC:PgTestTemplateDb 2026-07-22-23:45:
      Ensure the readiness marker table exists before any read/write of it.
      `CREATE TABLE IF NOT EXISTS` is NOT concurrency-safe in PostgreSQL: two
      sessions that both observe "not exists" race to insert the table's
      composite-type row, and the loser aborts with `duplicate key value
      violates unique constraint "pg_type_typname_nsp_index"`. On a fresh CI
      cluster the gate's vitest forks all reach this line together on first
      contact, which turned the merge gate red repo-wide (first seen
      2026-07-23 01:25 UTC); long-lived local clusters already have the table,
      so the race never reproduces locally. Serialize the one-time DDL under
      its own advisory lock (this session already uses session-level advisory
      locks for the golden build below), and additionally swallow the two
      benign "lost the race" errors — duplicate_table (42P07) and the pg_type
      unique violation (23505) — since either one proves a sibling created it.
      */
      await client`SELECT pg_advisory_lock(hashtext('fusion_golden_marker_table_ddl'))`;
      try {
        await client.unsafe(
          `CREATE TABLE IF NOT EXISTS ${GOLDEN_MARKER_QUALIFIED} (name text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())`,
        );
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code !== "42P07" && code !== "23505") throw error;
      } finally {
        await client`SELECT pg_advisory_unlock(hashtext('fusion_golden_marker_table_ddl'))`;
      }
      // Inspect only a deterministic, bounded candidate window. A large local
      // catalog must not consume a fixture hook, and any uninspected row is
      // intentionally retained rather than guessed clean.
      const inventory = await client<PgOrphanInventoryRow[]>`
        SELECT d.datname, COUNT(a.pid)::int AS "sessionCount"
        FROM pg_database d
        LEFT JOIN pg_stat_activity a
          ON a.datname = d.datname AND a.pid <> pg_backend_pid()
        WHERE d.datname LIKE 'fusion\\_%'
        GROUP BY d.datname
        ORDER BY d.datname
        LIMIT ${MAX_ORPHAN_CLEANUP_CANDIDATES + 1}
      `;
      const cleanupPlan = planPgOrphanCleanup(inventory, goldenName);
      for (const datname of cleanupPlan.candidates) {
        // Never FORCE or terminate: a session that appears after inspection
        // makes PostgreSQL reject this ordinary DROP rather than harming it.
        await gatedDdl(client, `DROP DATABASE IF EXISTS "${datname}"`).catch(() => {});
      }
      await client.unsafe(
        `DELETE FROM ${GOLDEN_MARKER_QUALIFIED} WHERE name NOT IN (SELECT datname FROM pg_database)`,
      ).catch(() => {});

      // Serialize the build across forks; the winner applies the baseline while
      // the rest block here, then observe the ready marker and skip the build.
      await client`SELECT pg_advisory_lock(hashtext(${goldenName}))`;
      try {
        const readyRows = await client.unsafe<{ ready: boolean }[]>(
          `SELECT EXISTS(
            SELECT 1 FROM ${GOLDEN_MARKER_QUALIFIED} m
            JOIN pg_database d ON d.datname = m.name
            WHERE m.name = $1
          ) AS ready`,
          [goldenName],
        );
        if (readyRows[0]?.ready === true) return;

        // Not ready (missing or half-built): rebuild from scratch under the lock.
        await gatedDdl(client, `DROP DATABASE IF EXISTS "${goldenName}" WITH (FORCE)`).catch(() => {});
        await client.unsafe(`DELETE FROM ${GOLDEN_MARKER_QUALIFIED} WHERE name = $1`, [goldenName]);
        await gatedDdl(client, `CREATE DATABASE "${goldenName}"`);

        // Apply the baseline on a separate connection to the golden database
        // while this maintenance session keeps holding the advisory lock, then
        // close it so the golden template has no open sessions before copies.
        const goldenUrl = `${PG_TEST_URL_BASE}/${goldenName}`;
        const schemaBackend: ResolvedBackend = {
          mode: "external",
          runtimeUrl: goldenUrl,
          migrationUrl: goldenUrl,
          migrationUrlOverridden: false,
        };
        const schemaConnections = await createConnectionSetFromUrl(schemaBackend, {
          poolMax: 1,
          connectTimeoutSeconds: 5,
        });
        try {
          await applySchemaBaseline(schemaConnections.migration);
        } catch (error) {
          throw decoratePgProvisioningError(error, PG_TEST_URL_BASE);
        } finally {
          await schemaConnections.close();
        }

        // Record readiness only after a fully successful build.
        await client.unsafe(
          `INSERT INTO ${GOLDEN_MARKER_QUALIFIED} (name) VALUES ($1) ON CONFLICT (name) DO NOTHING`,
          [goldenName],
        );
      } finally {
        await client`SELECT pg_advisory_unlock(hashtext(${goldenName}))`;
      }
    });
    return goldenName;
  })();
  ready.catch(() => {
    if (goldenTemplateReady === ready) goldenTemplateReady = null;
  });
  goldenTemplateReady = ready;
  return ready;
}

/*
FNXC:PgGatePrebuild 2026-10-18-00:28:
FN-9563 observed both merge-gate canaries timing out before their bodies when
forks first contended for golden-template construction. Build the same fenced,
marker-after-success golden template during participating global setup so worker
beforeAll hooks consume only a fully-ready source; the boundary observer records
that pre-admission work separately from test execution without changing budgets.
*/
export async function preparePgTestGoldenTemplate(): Promise<string> {
  const timeoutObserver = createPgTimeoutBoundaryObserver({
    probe: createPgTimeoutBoundaryProbe(),
  });
  try {
    return await timeoutObserver.observeBoundary(
      "setup",
      "template.ensure-golden",
      ensureGoldenTemplate,
    );
  } finally {
    await timeoutObserver.flush().catch(() => {});
    await timeoutObserver.dispose().catch(() => {});
  }
}

/**
 * Read marker-backed golden readiness without connecting to the template itself.
 * The check is used by the merge canaries before their own beforeAll allocation.
 */
export async function isPgTestGoldenTemplateReady(): Promise<boolean> {
  const goldenName = goldenTemplateName();
  return withMaintenanceSql(async (client) => {
    try {
      const rows = await client.unsafe<{ ready: boolean }[]>(
        `SELECT EXISTS(
          SELECT 1 FROM ${GOLDEN_MARKER_QUALIFIED} m
          JOIN pg_database d ON d.datname = m.name
          WHERE m.name = $1
        ) AS ready`,
        [goldenName],
      );
      return rows[0]?.ready === true;
    } catch (error) {
      // A missing marker table is not ready; callers must never infer readiness
      // from a golden database alone.
      if ((error as { code?: string }).code === "42P01") return false;
      throw error;
    }
  });
}

/**
 * FNXC:PgTestTemplateDb 2026-07-19-17:20:
 * Ensure this module instance's per-module schema-template database exists, and
 * return its name. Built as a fast server-side `CREATE DATABASE ... TEMPLATE
 * golden` copy of the run-shared golden template (see `ensureGoldenTemplate`)
 * instead of re-running the schema baseline, so the expensive DDL apply happens
 * once per run rather than once per file. Memoized per module instance so the
 * copy happens exactly once for that instance. The per-module template and its
 * drop/half-built/exists lifecycle hooks are retained for module isolation.
 * On failure the memo is cleared so a later call can rebuild.
 */
let schemaTemplateReady: Promise<string> | null = null;
function ensureSchemaTemplate(): Promise<string> {
  if (schemaTemplateReady) return schemaTemplateReady;
  const ready = (async (): Promise<string> => {
    const goldenName = await ensureGoldenTemplate();
    const templateName = templateDbName();
    await serializeTemplateCopy(async () => {
      await withMaintenanceSql(async (client) => {
        // Terminate any stale session on the golden source before copying; the
        // module copy mutex ensures this never interrupts a sibling copy.
        await client`
          SELECT pg_terminate_backend(pid)
          FROM pg_stat_activity
          WHERE datname = ${goldenName} AND pid <> pg_backend_pid()
        `;
        await gatedDdl(client, `DROP DATABASE IF EXISTS "${templateName}" WITH (FORCE)`).catch(() => {});
        await gatedDdl(client, `CREATE DATABASE "${templateName}" TEMPLATE "${goldenName}"`);
      });
    });
    return templateName;
  })();
  ready.catch(() => {
    // Allow a later call to rebuild the template after a transient failure.
    if (schemaTemplateReady === ready) schemaTemplateReady = null;
  });
  schemaTemplateReady = ready;
  return ready;
}

/*
 * FNXC:PgTestTemplateDb 2026-07-17-22:34:
 * PostgreSQL can retain a just-closed baseline connection briefly. Terminate
 * stale template sessions immediately before copying; the module-local copy
 * mutex ensures this never interrupts a sibling copy using the same source.
 *
 * FNXC:PgTestHarness 2026-07-18-17:40:
 * Keep terminate + DROP + CREATE TEMPLATE on one maintenance session and
 * retry the short "source database is being accessed by other users" window
 * (seen after switching admin DDL off shell psql). Split sessions left a race
 * where a late-closing baseline/pool client reattached between terminate and
 * CREATE DATABASE ... TEMPLATE.
 *
 * FNXC:PgTestHarnessBaselinedDb 2026-08-15-03:52:
 * Extracted from createTaskStoreForTest so createBaselinedPgTestDatabase can
 * share the identical serialized, retried clone path.
 */
async function cloneDatabaseFromTemplate(dbName: string, template: string): Promise<void> {
  await serializeTemplateCopy(async () => {
    const maxAttempts = 5;
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        await withMaintenanceSql(async (client) => {
          await client`
            SELECT pg_terminate_backend(pid)
            FROM pg_stat_activity
            WHERE datname = ${template} AND pid <> pg_backend_pid()
          `;
          await gatedDdl(client, `DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => {});
          await gatedDdl(client, `CREATE DATABASE "${dbName}" TEMPLATE "${template}"`);
        });
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        const message = error instanceof Error ? error.message : String(error);
        const contended = /being accessed by other users/i.test(message);
        if (!contended || attempt === maxAttempts) {
          throw error;
        }
        await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
      }
    }
    if (lastError) throw lastError;
  });
}

/*
FNXC:PgTestHarnessBaselinedDb 2026-08-15-03:52:
Slow-test fix for tests that need a baselined DATABASE but no TaskStore (e.g.
sqlite-migrator.test.ts, whose 43 integration tests each paid a fresh CREATE
DATABASE plus a full in-migrator applySchemaBaseline DDL run — ~3.5s/test).
Cloning from the run-shared golden template yields a database with the exact
applySchemaBaseline end-state (schema + markers), so the migrator's own
idempotent baseline call becomes a marker-check no-op. Callers own connections
to the returned URL; drop() force-drops the database.
*/
export async function createBaselinedPgTestDatabase(prefix = "fusion_test"): Promise<{
  readonly dbName: string;
  readonly testUrl: string;
  drop(): Promise<void>;
}> {
  const dbName = uniqueDbName(prefix);
  const template = await ensureGoldenTemplate();
  await cloneDatabaseFromTemplate(dbName, template);
  return {
    dbName,
    testUrl: `${PG_TEST_URL_BASE}/${dbName}`,
    drop: async () => {
      await adminExecAsync(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    },
  };
}

/*
FNXC:PgTestHarnessBaselinedDb 2026-08-15-03:52:
Companion to createBaselinedPgTestDatabase for tests whose CONTRACT is a
pristine target (e.g. VAL-MIGRATE-005: a dry-run against an external database
must leave no schemas/tables/markers behind — pre-applied baseline would make
that assertion vacuous). Plain CREATE DATABASE, no template, no baseline.
*/
export async function createEmptyPgTestDatabase(prefix = "fusion_test"): Promise<{
  readonly dbName: string;
  readonly testUrl: string;
  drop(): Promise<void>;
}> {
  const dbName = uniqueDbName(prefix);
  await adminExecAsync(`CREATE DATABASE "${dbName}"`);
  return {
    dbName,
    testUrl: `${PG_TEST_URL_BASE}/${dbName}`,
    drop: async () => {
      await adminExecAsync(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    },
  };
}

/**
 * FNXC:TestMigrationTail 2026-06-24-16:00:
 * Create a fresh, isolated PostgreSQL database with the Fusion schema applied,
 * construct a backend-mode TaskStore against it, and return the harness.
 *
 * Each call gets its own database (DB-per-test isolation). The caller MUST call
 * `harness.teardown()` in an `afterEach` / `finally` block to avoid leaking
 * databases and connections.
 *
 * @param options.poolMax - Connection pool size (default 5).
 * @param options.prefix - Database name prefix for diagnostics (default "fusion_test").
 * @param options.copyFromGolden - When true, copy the test database DIRECTLY
 *   from the run-shared golden template instead of building/copying a
 *   per-module template first. This halves per-database DDL (one CREATE
 *   DATABASE instead of two), which materially de-contends the pg-gate on
 *   high-core machines. Use it for shared-harness files that create a single
 *   database and do not exercise the per-module template lifecycle hooks.
 */
/*
FNXC:PgTestHarnessConnectionBudget 2026-08-17-02:22:
FN-9131 leaves the experimental PostgreSQL connection budget deliberately
unwired because loaded-lane trials regressed broadly. This harness neither
admits a budget window nor clamps caller poolMax; a successor must prove a
lifecycle boundary that covers only PostgreSQL participants before wiring the
characterization primitive in pg-connection-budget.ts.
*/
export async function createTaskStoreForTest(options?: {
  readonly poolMax?: number;
  readonly prefix?: string;
  readonly copyFromGolden?: boolean;
  /*
  FNXC:WorkflowAgentRouting 2026-08-07-18:40:
  Opt-in project binding. Default (undefined) preserves the historical project-agnostic
  harness that runs with RLS bypass and writes/reads the empty-string partition. When set,
  the runtime connection is created with `fusion.project_id` (enforced RLS, no bypass) and
  the AsyncDataLayer carries the same projectId, so explicit-project writes, GUC-default
  writes, and reads all agree on one partition — required by FN-8764 built-in workflow-owner
  provisioning during AgentStore.init().
  */
  readonly projectId?: string;
}): Promise<PgTestHarness> {
  const poolMax = options?.poolMax ?? 5;
  const prefix = options?.prefix ?? "fusion_test";
  const projectId = options?.projectId;

  const dbName = uniqueDbName(prefix);
  const testFile = vitestExpect.getState().testPath;
  const timeoutObserver = createPgTimeoutBoundaryObserver({
    probe: createPgTimeoutBoundaryProbe(),
    ...(testFile ? { testFile } : {}),
  });

  // FNXC:PgTestTemplateDb 2026-07-19-17:20:
  // Create the test database as a fast server-side copy of a pre-baked template.
  // `copyFromGolden` copies straight from the run-shared golden template (one
  // CREATE DATABASE); otherwise it copies from this module instance's per-module
  // template (retained for the template-lifecycle hooks/regression tests).
  // Concurrent CREATE DATABASE ... TEMPLATE copies from one connection-free
  // source are safe; only an active session on the source triggers "source
  // database is being accessed".
  const template = await timeoutObserver.observeBoundary(
    "setup",
    options?.copyFromGolden ? "template.ensure-golden" : "template.ensure-schema",
    () => options?.copyFromGolden ? ensureGoldenTemplate() : ensureSchemaTemplate(),
  );
  await timeoutObserver.observeBoundary("setup", "database.clone", () => cloneDatabaseFromTemplate(dbName, template));
  const testUrl = `${PG_TEST_URL_BASE}/${dbName}`;

  // The database already carries the full schema (copied from the template),
  // so open the runtime connection pool and construct the AsyncDataLayer.
  const schemaBackend: ResolvedBackend = {
    mode: "external",
    runtimeUrl: testUrl,
    migrationUrl: testUrl,
    migrationUrlOverridden: false,
    /*
    FNXC:PlanningDependencyReseed 2026-08-04-00:54:
    The harness creates this local postmaster endpoint itself, making it the
    test equivalent of an embedded lifecycle-proven direct session transport.
    Dependency mutation tests must exercise the real advisory-lock path.
    */
    directSessionUrl: testUrl,
    directSessionProvenance: "migration-override",
  };
  const connections = await timeoutObserver.observeBoundary("setup", "connections.create", () => createConnectionSetFromUrl(schemaBackend, {
    poolMax,
    connectTimeoutSeconds: 5,
    projectId,
  }));
  const layer = createAsyncDataLayer(connections, projectId ? { projectId } : undefined);

  // Admin connection for direct row inspection/seeding in tests.
  const adminSql = postgres(testUrl, {
    max: 2,
    prepare: false,
    onnotice: () => {},
  });
  const adminDb = drizzle(adminSql);

  // Temp rootDir for filesystem operations (agent-logs, task dirs, etc.).
  const rootDir = await mkdtemp(join(tmpdir(), `${prefix}-pg-`));

  // Construct the TaskStore in backend mode.
  const store = new TaskStore(rootDir, undefined, { asyncLayer: layer });
  await timeoutObserver.observeBoundary("setup", "store.init", () => store.init());

  let tornDown = false;
  const teardown = async (): Promise<void> => {
    if (tornDown) return;
    tornDown = true;
    /*
    FNXC:PgTestHarnessTeardownDiagnostics 2026-08-16-19:40:
    Loaded-core JSONL evidence must identify the Vitest file that owns a shared
    harness teardown; database-name prefixes cannot reliably distinguish files.
    Read Vitest's active caller state only at teardown entry, after the harness
    has been created from beforeAll, so no global per-test state is retained.
    */
    const testFile = vitestExpect.getState().testPath;
    const diagnostics = createPgTeardownDiagnostics({
      probe: createPgStatActivityProbe(),
      ...(testFile ? { testFile } : {}),
    });
    diagnostics.beginTeardown();
    try {
      try {
        store.stopWatching();
      } catch {
        // best-effort
      }
      try {
        await timeoutObserver.observeBoundary("teardown", "store.close", () => diagnostics.runPhase("store.close", () => store.close()));
      } catch {
        // best-effort
      }
      try {
        await timeoutObserver.observeBoundary("teardown", "layer.close", () => diagnostics.runPhase("layer.close", () => layer.close()));
      } catch {
        // best-effort
      }
      try {
        await timeoutObserver.observeBoundary("teardown", "adminSql.end", () => diagnostics.runPhase("adminSql.end", () => adminSql.end({ timeout: 5 })));
      } catch {
        // best-effort
      }
      try {
        // FNXC:PgTestHarness 2026-07-18-17:27: FORCE so open pool sockets cannot block drop after close races.
        await timeoutObserver.observeBoundary("teardown", "dropDatabase", () => diagnostics.runPhase("dropDatabase", () => adminExecAsync(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`)));
      } catch {
        // best-effort
      }
      try {
        await timeoutObserver.observeBoundary("teardown", "rmRootDir", () => diagnostics.runPhase("rmRootDir", () => rm(rootDir, { recursive: true, force: true })));
      } catch {
        // best-effort
      }
    } finally {
      diagnostics.completeTeardown();
      diagnostics.dispose();
      await timeoutObserver.flush().catch(() => {});
      await timeoutObserver.dispose().catch(() => {});
    }
  };

  return {
    store,
    layer,
    adminDb,
    adminSql,
    rootDir,
    dbName,
    timeoutObserver,
    testUrl,
    teardown,
  };
}

/**
 * FNXC:TestMigrationTail 2026-06-24-16:00:
 * A vitest auto-teardown wrapper. Returns a harness that auto-tears-down in
 * afterEach, so individual tests don't need try/finally boilerplate.
 *
 * Usage:
 * ```ts
 * const h = await usePgTaskStore();
 * // h.store is ready; h.teardown() is called automatically after each test.
 * ```
 *
 * Must be called inside a test or beforeEach hook (registers afterEach).
 */
export async function usePgTaskStore(
  vitest: { afterEach: (fn: () => void | Promise<void>) => void },
  options?: { readonly poolMax?: number; readonly prefix?: string },
): Promise<PgTestHarness> {
  const harness = await createTaskStoreForTest(options);
  vitest.afterEach(async () => {
    await harness.teardown();
  });
  return harness;
}

/**
 * FNXC:TaskIdGlobalUniqueness 2026-11-08-10:35 (RUFU-320):
 * Materialises a PRE-EXISTING cross-project task-id duplicate by copying a committed row into a sibling
 * partition through the admin connection, deliberately bypassing `central.global_task_id_claim`.
 *
 * Why this exists: from RUFU-320 on, a NEW duplicate cannot be written -- the claim seam refuses the
 * second project. But the migration deliberately does NOT renumber the duplicates that already exist
 * (they are operator data), so id-only reads, locks and updates still have to stay partition-scoped.
 * Tests that guard that isolation use this helper to model the pre-existing state instead of creating it
 * through a seam that now (correctly) refuses it. The copied row carries NO claim, exactly like a row
 * that predates the claim table.
 */
export async function seedPreExistingTaskIdDuplicate(
  adminDb: PostgresJsDatabase,
  args: { readonly taskId: string; readonly fromProjectId: string; readonly toProjectId: string },
): Promise<void> {
  const [source] = await adminDb
    .select()
    .from(schema.project.tasks)
    .where(
      and(
        eq(schema.project.tasks.id, args.taskId),
        eq(schema.project.tasks.projectId, args.fromProjectId),
      ),
    );
  if (!source) {
    throw new Error(`seedPreExistingTaskIdDuplicate: no row ${args.taskId} in project ${args.fromProjectId}`);
  }
  // `search_vector` is GENERATED ALWAYS, so it is derived on insert and cannot be written.
  const { searchVector: _generated, ...copyable } = source;
  await adminDb.insert(schema.project.tasks).values({ ...copyable, projectId: args.toProjectId });
}

/**
 * FNXC:SqliteFinalRemoval 2026-06-25-00:00:
 * Shared PostgreSQL test harness mirroring `createSharedTaskStoreTestHarness`
 * from store-test-helpers.ts, but backed by PostgreSQL. This is the migration
 * target for the ~53 core test files that today use the SQLite shared harness.
 *
 * Design — one PG database is created in `beforeAll` and reused across every
 * test in the describe block. `beforeEach` resets state by:
 *   1. TRUNCATE-ing every application table (project/central/archive schemas)
 *      with RESTART IDENTITY CASCADE, so sequences reset and FK chains clear.
 *   2. Resetting the singleton `config` row to DEFAULT_PROJECT_SETTINGS.
 *   3. Clearing the TaskStore's in-memory caches so no cross-test state leaks.
 *
 * This is dramatically faster than `createTaskStoreForTest()` (which creates a
 * fresh database per test) because the expensive CREATE DATABASE + schema apply
 * happens once per file, not once per test.
 *
 * The harness is only usable under `pgDescribe` (auto-skipped when PG is
 * unavailable), so it never breaks the merge gate in CI.
 *
 * Usage (mirrors the SQLite shared harness shape):
 * ```ts
 * import { pgDescribe, createSharedPgTaskStoreTestHarness } from "@fusion/test-utils/pg-test-harness";
 *
 * const pgTest = pgDescribe("my feature (PostgreSQL)");
 *
 * pgTest("does a thing", async () => {
 *   const h = createSharedPgTaskStoreTestHarness();
 *   await h.beforeAll();
 *   try {
 *     await h.beforeEach();
 *     const store = h.store();
 *     // ... exercise the store ...
 *   } finally {
 *     await h.afterEach();
 *   }
 * });
 * ```
 *
 * For the common `describe` + `beforeAll/beforeEach/afterEach/afterAll` shape
 * that the existing SQLite shared harness uses, the lifecycle hooks wire up
 * directly.
 */
export interface SharedPgTaskStoreHarness {
  readonly rootDir: () => string;
  readonly globalDir: () => string;
  /** Direct connection URL for session-level PostgreSQL primitive tests. */
  readonly testUrl: () => string;
  readonly store: () => TaskStore;
  readonly layer: () => AsyncDataLayer;
  readonly adminDb: () => PostgresJsDatabase;
  /** Raw admin SQL client — see the note on {@link PgTestHarness.adminSql}. */
  readonly adminSql: () => Sql;
  readonly beforeAll: () => Promise<void>;
  readonly beforeEach: () => Promise<void>;
  readonly afterEach: () => Promise<void>;
  readonly afterAll: () => Promise<void>;
  readonly createTestTask: () => Promise<import("../types.js").Task>;
  readonly createTaskWithSteps: () => Promise<import("../types.js").Task>;
  readonly teardown: () => Promise<void>;
}

// Eagerly compute the TRUNCATE SQL once (table set is fixed per schema version).
const ALL_APPLICATION_TABLES = [
  ...projectTableNames.map((name) => `${PROJECT_SCHEMA}.${name}`),
  ...centralTableNames.map((name) => `${CENTRAL_SCHEMA}.${name}`),
  ...archiveTableNames.map((name) => `${ARCHIVE_SCHEMA}.${name}`),
];
const TRUNCATE_ALL_SQL = `TRUNCATE TABLE ${ALL_APPLICATION_TABLES.join(", ")} RESTART IDENTITY CASCADE`;

/*
FNXC:PgTestHarnessResetSpeed 2026-08-15-03:52:
Slow-test fix (harness-wide): the per-test reset was a single TRUNCATE ... RESTART
IDENTITY CASCADE over all ~110 application tables. Profiled at 163ms of the 169ms
shared-harness beforeEach (mission-store.pg: 62 tests -> ~10s of pure TRUNCATE),
because TRUNCATE pays a per-table constant (new relfilenode + catalog churn +
fsync) regardless of row count — and in a typical test only a handful of tables
hold rows. Replace it with one DO block that:
  1. switches session_replication_role to 'replica' (transaction-local) so FK
     triggers are inert and deletion order is irrelevant;
  2. DELETEs only tables that actually contain rows (EXISTS probe per table is
     ~0.05ms; empty tables are skipped entirely);
  3. resets EVERY sequence in the three application schemas to its declared
     start value, reproducing RESTART IDENTITY exactly (including sequences
     advanced by insert-then-delete tests whose tables ended empty — the full
     TRUNCATE reset those too, so the sweep must be unconditional).
Observable semantics are identical: every application table is empty and every
identity restarts, so ID-reuse assertions (KB-001) keep holding. The caller
falls back to the legacy full TRUNCATE if this fast path errors (e.g. a
non-superuser test role that may not set session_replication_role).
*/
const FAST_RESET_SQL = `DO $fusion_reset$
DECLARE
  tbl text;
  has_rows boolean;
BEGIN
  PERFORM set_config('session_replication_role', 'replica', true);
  FOREACH tbl IN ARRAY ARRAY[${ALL_APPLICATION_TABLES.map((t) => `'${t}'`).join(", ")}] LOOP
    EXECUTE 'SELECT EXISTS(SELECT 1 FROM ' || tbl || ')' INTO has_rows;
    IF has_rows THEN
      EXECUTE 'DELETE FROM ' || tbl;
    END IF;
  END LOOP;
  PERFORM setval(c.oid, s.seqstart, false)
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_sequence s ON s.seqrelid = c.oid
    WHERE c.relkind = 'S'
      AND n.nspname IN ('${PROJECT_SCHEMA}', '${CENTRAL_SCHEMA}', '${ARCHIVE_SCHEMA}');
END
$fusion_reset$`;

export function createSharedPgTaskStoreTestHarness(options?: {
  readonly poolMax?: number;
  readonly prefix?: string;
  /*
  FNXC:WorkflowAgentRouting 2026-08-07-18:40:
  Opt-in project binding threaded to createTaskStoreForTest and the config re-seed below.
  Default undefined keeps the project-agnostic (projectId "") harness every existing core
  test relies on; the CLI extension harness sets it so FN-8764 built-in workflow-owner
  provisioning during AgentStore.init() has a bound projectId.
  */
  readonly projectId?: string;
}): SharedPgTaskStoreHarness {
  const boundProjectId = options?.projectId ?? "";
  let harness: PgTestHarness | null = null;
  let store: TaskStore | null = null;
  let bodyHandle: import("./pg-timeout-boundary-observer.js").PgTimeoutBoundaryHandle | null = null;
  // Lazily import DEFAULT_PROJECT_SETTINGS to avoid pulling the full types
  // graph at module load in environments that only use createTaskStoreForTest.
  let defaultSettingsCache: Record<string, unknown> | null = null;

  const ensureDefaults = async (): Promise<Record<string, unknown>> => {
    if (!defaultSettingsCache) {
      const { DEFAULT_PROJECT_SETTINGS } = await import("../config/settings-schema.js");
      defaultSettingsCache = DEFAULT_PROJECT_SETTINGS as Record<string, unknown>;
    }
    return defaultSettingsCache;
  };

  const resetStorePrivateState = (s: TaskStore): void => {
    const internal = s as unknown as {
      taskCache?: { clear?: () => void };
      debounceTimers?: { clear?: () => void };
      taskLocks?: { clear?: () => void };
      workflowStepsCache: unknown;
      taskIdStateReconciled: boolean;
      distributedTaskIdAllocator: unknown;
      agentLogFlushTimer: NodeJS.Timeout | null;
      agentLogBuffer: unknown[];
    };
    internal.taskCache?.clear?.();
    internal.debounceTimers?.clear?.();
    internal.taskLocks?.clear?.();
    internal.workflowStepsCache = null;
    internal.taskIdStateReconciled = false;
    internal.distributedTaskIdAllocator = null;
    if (internal.agentLogFlushTimer) {
      clearTimeout(internal.agentLogFlushTimer);
      internal.agentLogFlushTimer = null;
    }
    if (Array.isArray(internal.agentLogBuffer)) {
      internal.agentLogBuffer.length = 0;
    }
  };

  return {
    rootDir: () => harness?.rootDir ?? "",
    globalDir: () => harness?.rootDir ?? "",
    testUrl: () => harness?.testUrl ?? "",
    store: () => {
      if (!store) throw new Error("SharedPgTaskStoreHarness: beforeAll not called yet");
      return store;
    },
    layer: () => {
      if (!harness) throw new Error("SharedPgTaskStoreHarness: beforeAll not called yet");
      return harness.layer;
    },
    adminDb: () => {
      if (!harness) throw new Error("SharedPgTaskStoreHarness: beforeAll not called yet");
      return harness.adminDb;
    },
    adminSql: () => {
      if (!harness) throw new Error("SharedPgTaskStoreHarness: beforeAll not called yet");
      return harness.adminSql;
    },
    beforeAll: async () => {
      if (harness) return;
      // FNXC:PgTestTemplateDb 2026-07-19-17:20:
      // The shared harness creates exactly ONE database per file and never uses
      // the per-module template lifecycle hooks, so copy straight from the
      // run-shared golden template to halve per-file CREATE DATABASE DDL and
      // de-contend the pg-gate on high-core machines.
      harness = await createTaskStoreForTest({
        ...options,
        prefix: options?.prefix ?? "fusion_shared",
        copyFromGolden: true,
        projectId: options?.projectId,
      });
      store = harness.store;
    },
    beforeEach: async () => {
      if (!harness || !store) throw new Error("SharedPgTaskStoreHarness: beforeAll not called yet");
      // Wipe all application data and reset sequences in one statement.
      // FNXC:PgTestHarnessResetSpeed 2026-08-15-03:52: fast DELETE-based reset
      // (see FAST_RESET_SQL) with the legacy full TRUNCATE as an error fallback.
      try {
        await harness.adminDb.execute(sql.raw(FAST_RESET_SQL));
      } catch {
        await harness.adminDb.execute(sql.raw(TRUNCATE_ALL_SQL));
      }
      // Re-seed the singleton config row with default project settings so the
      // store sees a clean project on every test.
      const defaults = await ensureDefaults();
      const defaultsJson = JSON.stringify(defaults);
      // NOTE: drizzle's sql.identifier(schema, table) does not reliably produce
      // a schema-qualified name in all versions, so the qualification is built
      // as raw SQL with the literal schema/table (both are internal constants,
      // not user input, so interpolation is safe here).
      await harness.adminDb.execute(
        sql.raw(
          // FNXC:MultiProjectIsolation 2026-07-11: config is keyed per-project on
          // project_id (the PK) — id is no longer unique, so the upsert arbiter
          // must be project_id. Harness stores run project-agnostic (projectId '')
          // unless a bound projectId was requested (FNXC:WorkflowAgentRouting 2026-08-07-18:40),
          // in which case the config row and all other writes share that partition.
          `INSERT INTO ${PROJECT_SCHEMA}.config (id, project_id, next_id, next_workflow_step_id, settings, workflow_steps, updated_at)
           VALUES (1, '${boundProjectId.replace(/'/g, "''")}', 1, 1, '${defaultsJson.replace(/'/g, "''")}'::jsonb, '[]'::jsonb, now())
           ON CONFLICT (project_id) DO UPDATE SET next_id = 1, next_workflow_step_id = 1, settings = EXCLUDED.settings, workflow_steps = '[]'::jsonb, updated_at = now()`,
        ),
      );
      /*
      FNXC:PgTestHarnessIsolation 2026-07-22-17:40:
      TRUNCATE ... RESTART IDENTITY resets next_id so the next created task reuses
      the same ID (KB-001) as prior tests in this describe. The DB reset is not
      enough on its own: task creation also materializes an on-disk
      `<rootDir>/.fusion/tasks/<ID>/` directory (task.json + PROMPT.md), which the
      truncate leaves behind. A later test that reuses that ID then sees a stale
      canonical directory it never created, so rollback/atomicity assertions like
      store-reservation-atomicity's `existsSync(.fusion/tasks/<ID>)` toBe(false)
      fail on leftover files. Wipe the task-directory tree so filesystem isolation
      matches the identity reset.
      */
      await rm(join(harness.rootDir, ".fusion", "tasks"), { recursive: true, force: true });
      // Drop any in-memory caches so the store doesn't serve stale rows.
      resetStorePrivateState(store);
      // Force allocator reconciliation to re-seed the distributed state row.
      try {
        const internal = store as unknown as { reconcileTaskIdState?: () => Promise<void> };
        if (typeof internal.reconcileTaskIdState === "function") {
          await internal.reconcileTaskIdState();
        }
      } catch {
        // best-effort: reconciliation is idempotent and fail-soft
      }
      // beforeEach and afterEach are separate hooks, so only this paired API
      // can observe the test body without charging reset/setup to it.
      const testFile = vitestExpect.getState().testPath ?? "unknown-test-file";
      bodyHandle = harness.timeoutObserver.openBoundary("body", "shared.body", `${process.pid}:${process.env.VITEST_WORKER_ID ?? "main"}:${testFile}`);
    },
    afterEach: async () => {
      // Close before watcher cleanup so teardown work is never body cost.
      if (bodyHandle && harness) harness.timeoutObserver.closeBoundary(bodyHandle);
      bodyHandle = null;
      /*
      FNXC:RunAuditSink 2026-09-30 (RUFU-453):
      A best-effort audit emit is accepted before it is durable, so a row this test submitted can still be
      sitting in the sink drain when the next test's `beforeEach` wipes the tables — and it would then land
      inside that next test's clean database, turning one test's telemetry into another test's unexpected row.
      Draining here keeps the reset's promise honest: what a test observes is what that test caused. It is a
      no-op for any test that never emitted (no writer is ever built for a quiet store).
      */
      if (store) {
        try {
          await store.flushRunAuditSink();
        } catch {
          // best-effort: a stuck drain must not become a harness failure
        }
      }
      // No per-test connection teardown — the shared DB lives until afterAll.
      // Just quiesce any watchers/timers the test may have armed.
      if (store) {
        try {
          store.stopWatching();
        } catch {
          // best-effort
        }
      }
    },
    afterAll: async () => {
      if (harness) {
        await harness.teardown();
        bodyHandle = null;
        harness = null;
        store = null;
      }
    },
    createTestTask: async () => {
      if (!store) throw new Error("SharedPgTaskStoreHarness: beforeAll not called yet");
      return store.createTask({ description: "Test task" });
    },
    /*
     * FNXC:SqliteFinalRemoval 2026-06-26:
     * Creates a task with a 3-step PROMPT.md so step-order tests work.
     * Mirrors the createTaskWithSteps helper from store-test-helpers.ts.
     */
    createTaskWithSteps: async () => {
      if (!store || !harness) throw new Error("SharedPgTaskStoreHarness: beforeAll not called yet");
      const task = await store.createTask({ description: "Task with steps" });
      const dir = join(harness.rootDir, ".fusion", "tasks", task.id);
      await writeFile(
        join(dir, "PROMPT.md"),
        `# ${task.id}: Task with steps\n## Steps\n### Step 0: Preflight\n### Step 1: Implementation\n### Step 2: Verification\n`,
      );
      const parsed = await store.parseStepsFromPrompt(task.id);
      await store.updateTask(task.id, { steps: parsed });
      return store.getTask(task.id);
    },
    teardown: async () => {
      if (harness) {
        await harness.teardown();
        bodyHandle = null;
        harness = null;
        store = null;
      }
    },
  };
}
