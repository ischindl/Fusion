import { afterAll, beforeAll, expect, it } from "vitest";
import postgres, { type Sql } from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { sql, type SQL } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  SCHEMA_MUTATION_LOCK_TIMEOUT_MS,
  SchemaMutationLockTimeoutError,
  acquireSchemaMutationLocks,
  acquireSqliteMigrationStateLock,
  __resetSchemaMutationLockRequestCountsForTests,
  getSchemaMutationLockRequestCounts,
} from "../postgres/advisory-locks.js";
import { applySchemaBaseline, TASKS_LIST_READ_INDEX_VERSION } from "../postgres/schema-applier.js";
import { extractQueryText } from "../postgres/schema-gap-probe.js";
import {
  PG_TEST_URL_BASE,
  createBaselinedPgTestDatabase,
  pgDescribe,
} from "../__test-utils__/pg-test-harness.js";

/*
FNXC:SchemaLockDeadline 2026-09-23-06:30:
STAS-251. Every boot passes through acquireSchemaMutationLocks before it can apply schema
versions, and that wait used to be unbounded: one session that died holding
fusion:sqlite-migration-state or fusion:schema-applier parked every later boot in a queue
nothing could report, because the caller-facing ceiling gave up first and recorded nothing.
Advisory locks are cluster-wide, so these cases run against the test server's own
maintenance database, hold each lock only long enough to prove the bound bites, and never
touch a Fusion table.
*/

const HOLDER_HOLD_MS = 700;
const BUDGET_MS = 250;
/*
FNXC:LockFreeBootBoundary 2026-12-18-23:05 (RUFU-1272 Step 6):
The lock-free boot boundary cases below run against a FULLY baselined clone of the golden
template (createBaselinedPgTestDatabase), not the maintenance database the STAS-251 cases above
use: the lock-free path only probe-skips when the live structure is healthy, so the fixture must
carry every marker, every compound-probe relation and every hook object. The foreign holder takes
both keys with raw pg_advisory_xact_lock (never the counter-incrementing helper) so the measured
request delta belongs only to the boot under test.
*/
const LOCK_FREE_HOLD_MS = 2_000;
const LOCK_ACQUIRED_SETTLE_MS = 150;

type Executable = {
  execute(query: ReturnType<typeof sql.raw>): Promise<unknown>;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function sessionLockTimeoutMs(client: Executable): Promise<number> {
  const rows = (await client.execute(
    sql.raw(`SELECT setting::bigint AS ms FROM pg_settings WHERE name = 'lock_timeout'`),
  )) as Array<{ ms: string }>;
  return Number(rows[0]?.ms ?? Number.NaN);
}

async function holdAdvisoryLock(client: Sql, key: string, holdMs: number): Promise<void> {
  await client.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
    await sleep(holdMs);
  });
}

pgDescribe("schema mutation lock wait is bounded and loud (STAS-251)", () => {
  const targetUrl = `${PG_TEST_URL_BASE}/postgres`;
  let pool: Sql;
  let holder: Sql;
  let db: PostgresJsDatabase<Record<string, never>>;

  beforeAll(() => {
    pool = postgres(targetUrl, { max: 1, prepare: false });
    holder = postgres(targetUrl, { max: 1, prepare: false });
    db = drizzle(pool);
  });

  afterAll(async () => {
    await pool?.end();
    await holder?.end();
  });

  it("sets a transaction-local lock_timeout and never leaks it onto the pooled connection", async () => {
    const insideTransaction = await db.transaction(async (tx) => {
      await acquireSchemaMutationLocks(tx);
      return sessionLockTimeoutMs(tx);
    });

    expect(insideTransaction).toBe(SCHEMA_MUTATION_LOCK_TIMEOUT_MS);
    await expect(sessionLockTimeoutMs(db)).resolves.toBe(0);
  });

  it("rejects loudly instead of queueing forever behind a stalled sqlite-migration-state holder", async () => {
    const holding = holdAdvisoryLock(holder, "fusion:sqlite-migration-state", HOLDER_HOLD_MS);
    await sleep(120);
    const startedAt = Date.now();

    const error = await db
      .transaction((tx) => acquireSqliteMigrationStateLock(tx, BUDGET_MS))
      .then(() => null)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(SchemaMutationLockTimeoutError);
    expect(String(error)).toContain("fusion:sqlite-migration-state");
    expect(Date.now() - startedAt).toBeLessThan(HOLDER_HOLD_MS);

    await holding;
  });

  it("bounds the narrower fusion:schema-applier wait the same way", async () => {
    const holding = holdAdvisoryLock(holder, "fusion:schema-applier", HOLDER_HOLD_MS);
    await sleep(120);

    const error = await db
      .transaction((tx) => acquireSchemaMutationLocks(tx, BUDGET_MS))
      .then(() => null)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(SchemaMutationLockTimeoutError);
    expect(String(error)).toContain("fusion:schema-applier");

    await holding;
  });
});

/*
FNXC:LockFreeBootBoundaryCases 2026-12-18-23:05 (RUFU-1272 Step 6):
RUFU-1272 made the DDL advisory pair lazy: a healthy boot's lock-free probe pass requests neither
key, and only a probe-found gap takes the pair. These cases prove the symptom (a healthy boot no
longer pays the pair, and a write verb lands while a foreign holder stands on both keys) and the
boundary (a probe-found gap with the pair foreign-held still refuses, naming the gap). The three
STAS-251 cases above are byte-identical; these cases are additive.
*/
pgDescribe("lock-free boot boundary (RUFU-1272)", () => {
  it(
    "healthy baselined boot requests neither key while a foreign holder stands on both, and a write through the same pool lands",
    async () => {
      const { testUrl, drop } = await createBaselinedPgTestDatabase("rufu1272_lockfree");
      const pool = postgres(testUrl, { max: 2, prepare: false });
      const holder = postgres(testUrl, { max: 1, prepare: false });
      try {
        const db = drizzle(pool);
        const holding = (async () => {
          await holder.begin(async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(hashtext('fusion:sqlite-migration-state'))`;
            await tx`SELECT pg_advisory_xact_lock(hashtext('fusion:schema-applier'))`;
            await sleep(LOCK_FREE_HOLD_MS);
          });
        })();
        await sleep(LOCK_ACQUIRED_SETTLE_MS);

        __resetSchemaMutationLockRequestCountsForTests();
        const startedAt = Date.now();
        const result = await applySchemaBaseline(db, { schemaMutationLockTimeoutMs: BUDGET_MS });
        const elapsed = Date.now() - startedAt;

        expect(result.applied).toBe(false);
        // The boot resolved before the holder released: it never waited on either key.
        expect(elapsed).toBeLessThan(LOCK_FREE_HOLD_MS);
        expect(getSchemaMutationLockRequestCounts()).toEqual({
          sqliteMigrationState: 0,
          schemaApplier: 0,
        });

        /*
        AC3 literal claim: a write verb wrote while a foreign holder held the pair. The write is an
        ordinary board-table row through the SAME pool the boot used; it lands and reads back while
        the holder's transaction still stands on both advisory keys.
        */
        const projectId = randomUUID();
        const taskId = randomUUID();
        await pool`
          INSERT INTO project.even_realities_seen_tasks (project_id, task_id, last_column, updated_at)
          VALUES (${projectId}, ${taskId}, 'in-review', now())
        `;
        const rows = await pool<{ task_id: string }[]>`
          SELECT task_id FROM project.even_realities_seen_tasks WHERE project_id = ${projectId}
        `;
        expect(rows).toHaveLength(1);
        expect(rows[0]?.task_id).toBe(taskId);

        await holding;
      } finally {
        await pool.end();
        await holder.end();
        await drop();
      }
    },
    60_000,
  );

  it(
    "a probe-found gap with the pair foreign-held still refuses, and the message names the gap and the refused repair",
    async () => {
      const { testUrl, drop } = await createBaselinedPgTestDatabase("rufu1272_gap_refusal");
      const pool = postgres(testUrl, { max: 1, prepare: false });
      const holder = postgres(testUrl, { max: 1, prepare: false });
      try {
        const db = drizzle(pool);
        // Un-stamp one marker out of band: the lock-free probe finds a gap (rejected candidate (b)
        // must stay fatal - the refusal names what is behind instead of only naming a lock).
        await pool`DELETE FROM public.fusion_schema_migrations WHERE version = ${TASKS_LIST_READ_INDEX_VERSION}`;

        const holding = (async () => {
          await holder.begin(async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(hashtext('fusion:sqlite-migration-state'))`;
            await tx`SELECT pg_advisory_xact_lock(hashtext('fusion:schema-applier'))`;
            await sleep(LOCK_FREE_HOLD_MS);
          });
        })();
        await sleep(LOCK_ACQUIRED_SETTLE_MS);

        const error = await applySchemaBaseline(db, { schemaMutationLockTimeoutMs: BUDGET_MS })
          .then(() => null)
          .catch((thrown: unknown) => thrown);

        expect(error).toBeInstanceOf(SchemaMutationLockTimeoutError);
        const message = String(error);
        expect(message).toContain("schema repair needed");
        expect(message).toContain("marker-set-incomplete");
        expect(message).toContain("repair lock refused");

        await holding;
      } finally {
        await pool.end();
        await holder.end();
        await drop();
      }
    },
    60_000,
  );

  it(
    "a healthy boot's lock-free pass runs the marker read and the catalog probes and requests zero locks",
    async () => {
      const { testUrl, drop } = await createBaselinedPgTestDatabase("rufu1272_counts");
      const pool = postgres(testUrl, { max: 1, prepare: false });
      try {
        const db = drizzle(pool);
        const texts: string[] = [];
        /*
        AC1 per-run observation: the counting handle wraps the real migration connection and records
        every statement the probe pass executes. The locked pass must never be entered on a healthy
        boot, so transaction() throws descriptively if it is.
        */
        const countingDb = {
          async execute(query: SQL<unknown>): Promise<unknown> {
            texts.push(extractQueryText(query));
            return (db as unknown as { execute(q: SQL<unknown>): Promise<unknown> }).execute(query);
          },
          async transaction(): Promise<never> {
            throw new Error("healthy boot must probe-skip; the locked pass was entered");
          },
        };

        __resetSchemaMutationLockRequestCountsForTests();
        const result = await applySchemaBaseline(
          countingDb as unknown as PostgresJsDatabase<Record<string, never>>,
        );

        expect(result.applied).toBe(false);
        // extractQueryText renders the sql.identifier chunk as a placeholder, so the marker read is
        // identified by its statement head rather than the quoted table name.
        expect(
          texts.some((text) => text.startsWith("SELECT version FROM public.")),
        ).toBe(true);
        const catalogProbes = texts.filter((text) =>
          /information_schema|pg_class|pg_indexes|pg_policy|pg_trigger|pg_roles|to_regclass|to_regnamespace/.test(
            text,
          ),
        );
        // The Step 0 source baseline carries 35 compound live probes; a healthy pass executes them
        // (plus the schema, marker and hook-predicate probes) as real catalog reads.
        expect(catalogProbes.length).toBeGreaterThanOrEqual(30);
        expect(getSchemaMutationLockRequestCounts()).toEqual({
          sqliteMigrationState: 0,
          schemaApplier: 0,
        });
      } finally {
        await pool.end();
        await drop();
      }
    },
    60_000,
  );
});

/*
FNXC:ProbeStructureRatchet 2026-12-18-23:05 (RUFU-1272 Step 6, AC1):
Code-construct ratchet, not a behavior assertion: it observes SOURCE counts so any future weakening
of the schema body's probes must be a deliberate, reviewed change. The Step 0 baseline was recorded
on this card's base commit (task log, Step 0 verification): 105 marker reads (`= applied.includes(`),
35 compound live probes (`AlreadyApplied ||`) and a single ownership-audit `} else {` block. The
per-run statement counts are observed behaviorally by the counting-handle case above; this ratchet
observes the source they are copied from.
*/
it("keeps the Step 0 probe structure counts (marker reads, compound probes, ownership-audit else)", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../postgres/schema-applier.ts", import.meta.url)),
    "utf8",
  );
  expect(source.match(/= applied\.includes\(/g)?.length ?? 0).toBe(105);
  expect(source.match(/AlreadyApplied \|\|/g)?.length ?? 0).toBe(35);
  expect(source.match(/\} else \{/g)?.length ?? 0).toBe(1);
});
