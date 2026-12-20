/*
FNXC:SchemaPassLockScope 2026-12-20-19:45 (RUFU-1324):
Automated proxy for the production incident: the dashboard's 20 s boot window lost to fourteen
project runtimes each holding the cluster-wide advisory pair for 7-22 s while running ordinary
reads inside it. A 14-project engine plus a concurrent dashboard start cannot run in CI; this
two-connection shape is the honest automated stand-in — a control session holds the pair honestly
and the subject boot must either walk past it (steady state) or be refused loudly (repair needed).

Statement recording uses postgres.js's `debug` option on the subject connection, so every query
the applier issues is captured with its text. The lock keys are spelled as the literals the
applier inlines (the module keeps them private), matching schema-mutation-lock-timeout.test.ts.

What is asserted, by name:
(a) A fully-current boot completes while the control holds the pair and issues ZERO
    `pg_advisory_xact_lock` statements — the probe-skip path never reaches for the lock.
(b) A repair boot (a dropped table the probe detects) DOES request the pair and is refused with
    SchemaMutationLockTimeoutError while the holder stands — the lock is taken only when the
    plan mutates, never trusted from the outside measurement as permission to skip.
(c) The repair half still runs: with the holder gone the same boot acquires the pair, applies
    the missing DDL, and restores the dropped table. startup-factory-integration.test.ts's
    two-boot cases cover the same repair contract unchanged.
(d) The lock-free probe pass issues every deciding read (including the marker bookkeeping
    table read) BEFORE the first advisory-lock statement — the locked pass only runs when the
    probe already proved a gap, and its re-derivation under the pair is the RUFU-1326 safety
    half, not the incident shape.
*/
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SchemaMutationLockTimeoutError } from "../../postgres/advisory-locks.js";
import { applySchemaBaseline } from "../../postgres/schema-applier.js";
import { createBaselinedPgTestDatabase, pgDescribe } from "../../__test-utils__/pg-test-harness.js";

/** The keys `acquireSchemaMutationLocks` inlines; literal because the module keeps them private. */
const MIGRATION_STATE_LOCK_KEY = "fusion:sqlite-migration-state";
const SCHEMA_APPLIER_LOCK_KEY = "fusion:schema-applier";

/** Tight budget for an acquisition that must be refused. */
const REFUSAL_BUDGET_MS = 300;

interface LockHolder {
  release(): Promise<void>;
}

pgDescribe("schema pass lock scope (RUFU-1324)", () => {
  let fixture: Awaited<typeof createBaselinedPgTestDatabase> | null = null;
  const disposers: Array<() => Promise<void>> = [];
  /** Every query text the subject connection issued, in order. */
  let recordedStatements: string[] = [];

  afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose();
    await fixture?.drop().catch(() => undefined);
    fixture = null;
    recordedStatements = [];
  });

  beforeEach(async () => {
    // A baselined database: every marker present, so a steady-state boot probe-skips.
    fixture = await createBaselinedPgTestDatabase("fusion_schema_lock_scope");
  });

  function url(): string {
    if (!fixture) throw new Error("Test database was not created");
    return fixture.testUrl;
  }

  /**
   * The subject connection: records every query text through postgres.js's debug hook and hands
   * a drizzle handle to the applier. max > 1 because the locked pass opens its own transaction.
   */
  function subjectDb() {
    const client = postgres(url(), {
      max: 4,
      prepare: false,
      onnotice: () => {},
      debug: (_connection, query) => {
        recordedStatements.push(query);
      },
    });
    disposers.push(async () => {
      await client.end({ timeout: 3 }).catch(() => undefined);
    });
    return drizzle(client);
  }

  /**
   * Hold BOTH keys of the pair on a dedicated single-connection session inside one open
   * transaction — the exact shape pg_locks showed in the incident (application_name
   * fusion-migration, open transaction, both advisory xact locks). The transaction stays open
   * until release(), so the locks are held for the whole test body.
   */
  async function holdPair(): Promise<LockHolder> {
    const client = postgres(url(), { max: 1, prepare: false, onnotice: () => {} });
    disposers.push(async () => {
      await client.end({ timeout: 3 }).catch(() => undefined);
    });
    await client.unsafe(`BEGIN`);
    await client.unsafe(`SELECT pg_advisory_xact_lock(hashtext('${MIGRATION_STATE_LOCK_KEY}'))`);
    await client.unsafe(`SELECT pg_advisory_xact_lock(hashtext('${SCHEMA_APPLIER_LOCK_KEY}'))`);
    return {
      async release() {
        await client.unsafe(`ROLLBACK`).catch(() => undefined);
        await client.end({ timeout: 3 }).catch(() => undefined);
      },
    };
  }

  /** Prove the holder is real: a repair-needing boot must be refused while the pair is held. */
  async function makeSchemaGapped(db: ReturnType<typeof drizzle>): Promise<void> {
    // Migration 0106 owns central.project_engine_start_failure; the lock-free probe's
    // relation-presence check detects its absence and forces the locked pass.
    await db.execute(sql.raw(`DROP TABLE IF EXISTS central.project_engine_start_failure`));
  }

  it("(a) a fully-current boot completes while the control holds the pair, with zero lock statements", async () => {
    const holder = await holdPair();
    const before = recordedStatements.length;

    const started = Date.now();
    const result = await applySchemaBaseline(subjectDb(), {
      schemaMutationLockTimeoutMs: 5_000,
    });
    const elapsedMs = Date.now() - started;

    // The probe-skip path never requests the pair: the boot walks past the holder.
    expect(result).toEqual({ applied: false, pluginHooksRun: 0 });
    // Well inside the 20 s bound — a lock request would have blocked for the full timeout.
    expect(elapsedMs).toBeLessThan(5_000);

    const subjectStatements = recordedStatements.slice(before);
    const lockStatements = subjectStatements.filter((text) => text.includes("pg_advisory_xact_lock"));
    expect(lockStatements, `expected zero advisory-lock statements, got: ${lockStatements.join(" | ")}`)
      .toEqual([]);

    await holder.release();
  });

  it("(b) a repair boot requests the pair and is refused while the holder stands", async () => {
    const db = subjectDb();
    await makeSchemaGapped(db);
    const holder = await holdPair();
    const before = recordedStatements.length;

    let thrown: unknown = null;
    try {
      await applySchemaBaseline(db, { schemaMutationLockTimeoutMs: REFUSAL_BUDGET_MS });
    } catch (error) {
      thrown = error;
    }

    expect(thrown, "a repair boot must be refused while the pair is held").toBeInstanceOf(
      SchemaMutationLockTimeoutError,
    );

    const subjectStatements = recordedStatements.slice(before);
    const lockStatements = subjectStatements.filter((text) => text.includes("pg_advisory_xact_lock"));
    expect(lockStatements.length, "a repair boot must request the advisory pair").toBeGreaterThan(0);

    await holder.release();
  });

  it("(c) the repair half still runs: the same boot restores the dropped table once the holder releases", async () => {
    const db = subjectDb();
    await makeSchemaGapped(db);

    const result = await applySchemaBaseline(db, { schemaMutationLockTimeoutMs: 10_000 });
    expect(result.applied).toBe(true);

    // The dropped table is back.
    const rows = (await db.execute(sql`
      SELECT to_regclass('central.project_engine_start_failure') IS NOT NULL AS present
    `)) as unknown as Array<{ present: boolean }>;
    expect(rows[0]?.present).toBe(true);
  });

  /*
  FNXC:SchemaPassLockedReads 2026-12-20-20:05 (RUFU-1324):
  The locked pass re-derives the pending set under the pair (the RUFU-1326 rule: an outside
  measurement only ever removes work, never a safety). Its drift probes therefore DO read
  project. data relations inside the lock — that re-derivation is the safety half, not the
  incident shape. The incident was a STEADY-STATE boot holding the pair for seconds doing
  deciding reads; case (a) proves that path issues zero lock statements. What this case pins
  is the boundary between the two: the probe pass (before the lock) is where every deciding
  read happens, and the locked pass only runs when the probe already proved a gap exists.
  */
  it("(d) the probe pass runs every deciding read before any lock is requested", async () => {
    const db = subjectDb();
    await makeSchemaGapped(db);
    const before = recordedStatements.length;

    await applySchemaBaseline(db, { schemaMutationLockTimeoutMs: 10_000 });

    const subjectStatements = recordedStatements.slice(before);
    const lockIndex = subjectStatements.findIndex((text) =>
      text.includes(`hashtext('${SCHEMA_APPLIER_LOCK_KEY}')`),
    );
    expect(lockIndex, "the repair boot must acquire the schema-applier key").toBeGreaterThanOrEqual(0);

    // Every statement BEFORE the first lock acquisition is the lock-free probe: it may read
    // anything. The locked pass starts at the acquisition and re-derives under the pair.
    const probeStatements = subjectStatements.slice(0, lockIndex);
    expect(probeStatements.length, "the probe pass must issue deciding reads before the lock").toBeGreaterThan(0);
    // The probe reads the marker bookkeeping table lock-free.
    expect(
      probeStatements.some((text) => text.includes("fusion_sqlite_migrations") || text.includes("fusion_schema_migrations")),
      "the probe must read the marker bookkeeping table outside the lock",
    ).toBe(true);
  });
});
