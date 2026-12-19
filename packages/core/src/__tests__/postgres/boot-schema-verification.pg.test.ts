/*
FNXC:BootSchemaVerification 2026-11-28-06:32 (RUFU-1235):
The behavior contract for "run at most one boot schema verification per endpoint at a time in a
process, and never queue the boot fan-out behind the cluster-wide `fusion:sqlite-migration-state`
key" is asserted against REAL advisory locks here, per the card's testing strategy: a mocked lock
proves only the mock.

ANTI-TAUTOLOGY CONTRACT, learned the hard way while writing this file: the lock key constants are
module-private to `advisory-locks.ts`, so importing them by name yields `undefined` under Vitest's
transform, and a holder built from that string locks `hashtext('undefined')` - it blocks nothing,
yet a hand-rolled raw control built from the same undefined string agrees with it and every
assertion still passes. So the proof that a holder is real is ALWAYS a refused
`applySchemaBaseline` - the subject itself - never a second hand-rolled `hashtext(...)` call. The
key is spelled as the literal the applier inlines, exactly as `schema-mutation-lock-timeout.test.ts`
does it.

CI placement: `packages/core/package.json` names exactly three files in `test:pg-gate`, so this file
runs in the non-blocking full-suite shards only; `__tests__/boot-schema-verification.test.ts` holds
the enforcing (blocking) assertions for the same invariant, including the call-site guard.
*/
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SchemaMutationLockTimeoutError } from "../../postgres/advisory-locks.js";
import { applySchemaBaseline } from "../../postgres/schema-applier.js";
import {
  __resetBootSchemaVerificationForTests,
  deriveBootSchemaEndpointKey,
  ensureBootSchemaVerification,
  getBootSchemaVerificationStats,
} from "../../postgres/boot-schema-verification.js";
import { createBaselinedPgTestDatabase, pgDescribe } from "../../__test-utils__/pg-test-harness.js";

/** The key `acquireBoundedAdvisoryXactLock` inlines; literal because the module keeps it private. */
const MIGRATION_STATE_LOCK_KEY = "fusion:sqlite-migration-state";

/** Tight budget for an acquisition that must be refused. */
const BUDGET_MS = 300;

interface LockHolder {
  release(): Promise<void>;
}

pgDescribe("boot schema verification is shared per endpoint, never queued (RUFU-1235)", () => {
  let fixture: Awaited<typeof createBaselinedPgTestDatabase> | null = null;
  let admin: postgres.Sql | null = null;
  const disposers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const dispose of disposers.splice(0)) await dispose();
    await fixture?.drop().catch(() => undefined);
    fixture = null;
    admin = null;
    __resetBootSchemaVerificationForTests();
  });

  beforeEach(async () => {
    // A baselined database, so every later applySchemaBaseline is what a real second project's boot
    // does. Since RUFU-1272 a healthy boot probe-skips the advisory pair; the refusal cases below
    // first create a real structure gap (makeSchemaGapped) so the locked pass is actually reached.
    fixture = await createBaselinedPgTestDatabase("fusion_boot_schema_pg");
    admin = postgres(fixture.testUrl, { max: 8, prepare: false, onnotice: () => {} });
    const client = admin;
    disposers.push(async () => {
      await client.end({ timeout: 3 }).catch(() => undefined);
    });
    __resetBootSchemaVerificationForTests();
  });

  function url(): string {
    if (!fixture) throw new Error("Test database was not created");
    return fixture.testUrl;
  }

  function db() {
    if (!admin) throw new Error("Test connection was not created");
    return drizzle(admin);
  }

  /**
   * Hold the key on a dedicated single-connection session, the way the established lock-timeout
   * suite does it: a session-level `pg_try_advisory_lock` survives its own statement, and the
   * connection stays open until `release()`. Never a pool - a pool could hand the request to a
   * connection another assertion is using.
   */
  async function holdMigrationStateLock(): Promise<LockHolder> {
    const client = postgres(url(), { max: 1, prepare: false, onnotice: () => {} });
    disposers.push(async () => {
      await client.end({ timeout: 3 }).catch(() => undefined);
    });
    const holder = drizzle(client);
    const rows = (await holder.execute(
      sql.raw(`SELECT pg_try_advisory_lock(hashtext('${MIGRATION_STATE_LOCK_KEY}')) AS acquired`),
    )) as unknown as Array<{ acquired: boolean }>;
    if (rows[0]?.acquired !== true) {
      throw new Error("Could not establish the lock holder this test depends on");
    }
    return {
      async release() {
        await holder
          .execute(sql.raw(`SELECT pg_advisory_unlock(hashtext('${MIGRATION_STATE_LOCK_KEY}'))`))
          .catch(() => undefined);
        await client.end({ timeout: 3 }).catch(() => undefined);
      },
    };
  }

  /**
   * The holder-is-real proof, stated about the SUBJECT: the exclusive verification pass the boot
   * would run must itself be refused while the holder stands. This is what keeps the holder honest -
   * a control that shares a constant with the holder proves only that constant.
   */
  async function exclusiveVerificationIsRefused(): Promise<boolean> {
    try {
      await applySchemaBaseline(db(), { schemaMutationLockTimeoutMs: BUDGET_MS });
      return false;
    } catch (error) {
      expect(error).toBeInstanceOf(SchemaMutationLockTimeoutError);
      return true;
    }
  }

  /** The same subject with the holder gone, so a refusal can never be an environment artifact. */
  async function exclusiveVerificationSucceeds(): Promise<boolean> {
    try {
      await applySchemaBaseline(db(), { schemaMutationLockTimeoutMs: BUDGET_MS * 20 });
      return true;
    } catch (error) {
      void error;
      return false;
    }
  }

  /*
  FNXC:BootSchemaVerificationGap 2026-12-18-22:45 (RUFU-1272):
  Candidate (c) made a healthy boot probe-skip the advisory pair, so a foreign holder can no longer
  refuse a healthy boot - that is the point of the change. A refusal is now only reachable on a
  database the lock-free probe proves NEEDS repair, so every refusal case below first drops the
  table migration 0106 owns. The probe's relation-presence compound check detects the gap, the
  locked pass re-creates the table (the migration is CREATE TABLE IF NOT EXISTS) once the holder
  releases, and the fan-out/memo semantics this file pins are unchanged.
  */
  async function makeSchemaGapped(): Promise<void> {
    await db().execute(sql.raw(`DROP TABLE IF EXISTS central.project_engine_start_failure`));
  }

  it("refuses every waiter of a concurrent boot fan-out on the raw exclusive path", async () => {
    await makeSchemaGapped();
    const holder = await holdMigrationStateLock();
    expect(await exclusiveVerificationIsRefused()).toBe(true);

    const started = Date.now();
    const settled = await Promise.allSettled(
      Array.from({ length: 4 }, () =>
        applySchemaBaseline(db(), { schemaMutationLockTimeoutMs: BUDGET_MS }),
      ),
    );
    const waitedMs = Date.now() - started;

    // Four concurrent boots, all refused, in roughly one budget rather than four serialized ones.
    expect(settled.every((outcome) => outcome.status === "rejected")).toBe(true);
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        expect(outcome.reason).toBeInstanceOf(SchemaMutationLockTimeoutError);
      }
    }
    expect(waitedMs).toBeLessThan(4 * BUDGET_MS);

    await holder.release();
    expect(await exclusiveVerificationSucceeds()).toBe(true);
  });

  it("does not remember a refused boot verification, so the next caller re-attempts it", async () => {
    await makeSchemaGapped();
    const holder = await holdMigrationStateLock();
    const endpointKey = deriveBootSchemaEndpointKey(url());

    const refused = await ensureBootSchemaVerification({
      endpointKey,
      verify: () => applySchemaBaseline(db(), { schemaMutationLockTimeoutMs: BUDGET_MS }),
    }).catch((thrown: unknown) => thrown);

    expect(refused).toBeInstanceOf(SchemaMutationLockTimeoutError);
    // Nothing durable survives the refusal, in either direction.
    expect(getBootSchemaVerificationStats().passes).toBe(0);
    expect(await exclusiveVerificationIsRefused()).toBe(true);

    await holder.release();

    const reattemptStart = Date.now();
    const reattempt = await ensureBootSchemaVerification({ endpointKey, verify: () => applySchemaBaseline(db()) });
    expect(reattempt).toMatchObject({ pluginHooksRun: expect.any(Number) });
    // The retry is the one bounded step a card needs, not a queue behind its own siblings.
    expect(Date.now() - reattemptStart).toBeLessThan(BUDGET_MS * 20);
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 1, failures: 1 });
  });

  /*
  FNXC:BootSchemaVerification 2026-11-28-09:58 (RUFU-1235 code review P0):
  This case replaced "discriminates the memo hit from a raw acquisition while a holder still stands",
  which asserted the contract code review removed: a boot after a completed one used to take NO
  verification at all. That is exactly the hole - `applySchemaBaseline` is also the repair pass (a
  version whose bookkeeping marker is missing is re-run, its GRANTs re-issued, drifted schema
  re-added), so a verification that finished in the past must never answer for a later boot. The
  subject is the proof: while a holder stands, an isolated boot on an endpoint this process already
  verified must still be refused, because it really did walk into the lock. Since RUFU-1272 the
  refusal is only reachable on a gapped database (makeSchemaGapped), because a healthy boot
  probe-skips the pair and never walks into the lock at all.
  */
  it("never lets a completed verification answer for a later boot, so the repair pass still runs", async () => {
    const endpointKey = deriveBootSchemaEndpointKey(url());
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      return applySchemaBaseline(db(), { schemaMutationLockTimeoutMs: BUDGET_MS });
    };

    // Boot #1: no holder yet, so the exclusive path runs and completes.
    const first = await ensureBootSchemaVerification({ endpointKey, verify });
    expect(first).toMatchObject({ pluginHooksRun: expect.any(Number) });
    expect(verifyCalls).toBe(1);

    // RUFU-1272: boot #1 probe-skipped on the healthy database. A refusal is only reachable on a
    // database the probe proves needs repair, so the gap goes in before the holder stands.
    await makeSchemaGapped();
    const holder = await holdMigrationStateLock();
    expect(await exclusiveVerificationIsRefused()).toBe(true);

    // ...and boot #2 on the SAME endpoint is refused too: it performed its own exclusive pass rather
    // than being answered by boot #1's success. A memo would have returned OUTCOME here in ~0ms.
    const second = await ensureBootSchemaVerification({ endpointKey, verify }).catch(
      (thrown: unknown) => thrown,
    );
    expect(second).toBeInstanceOf(SchemaMutationLockTimeoutError);
    expect(verifyCalls).toBe(2);

    // With the holder gone the same boot succeeds, so the refusal above was the lock, not the harness.
    // Deliberately the SAME counting closure: a fresh `() => applySchemaBaseline(db())` here would run
    // a third real pass while leaving `verifyCalls` at 2, which is exactly the assertion this case
    // exists to make - a completed verification did not answer for this boot.
    await holder.release();
    const third = await ensureBootSchemaVerification({ endpointKey, verify });
    expect(third).toMatchObject({ pluginHooksRun: expect.any(Number) });
    expect(verifyCalls).toBe(3);
    expect(getBootSchemaVerificationStats().hits).toBe(0);
  });

  it("succeeds on the refused path once the holder releases", async () => {
    const endpointKey = deriveBootSchemaEndpointKey(url());
    await makeSchemaGapped();
    const holder = await holdMigrationStateLock();

    const refused = await ensureBootSchemaVerification({
      endpointKey,
      verify: () => applySchemaBaseline(db(), { schemaMutationLockTimeoutMs: BUDGET_MS }),
    }).catch((thrown: unknown) => thrown);
    expect(refused).toBeInstanceOf(SchemaMutationLockTimeoutError);

    await holder.release();

    const reattemptStart = Date.now();
    const reattempt = await ensureBootSchemaVerification({ endpointKey, verify: () => applySchemaBaseline(db()) });
    expect(reattempt).toMatchObject({ pluginHooksRun: expect.any(Number) });
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 1, failures: 1 });
    expect(Date.now() - reattemptStart).toBeLessThan(BUDGET_MS * 20);
  });

  it("shares one verification between concurrent boots of the same endpoint", async () => {
    const endpointKey = deriveBootSchemaEndpointKey(url());
    let verifyCalls = 0;
    const verify = async () => {
      verifyCalls += 1;
      return applySchemaBaseline(db());
    };

    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () => ensureBootSchemaVerification({ endpointKey, verify })),
    );

    expect(outcomes.every((outcome) => typeof outcome.pluginHooksRun === "number")).toBe(true);
    // Four projects, one exclusive path - the fan-out the defect measured is gone.
    expect(verifyCalls).toBe(1);
    expect(getBootSchemaVerificationStats()).toMatchObject({ passes: 1, hits: 3 });

    // A distinct key gets its own pass, so the sharing is keyed on the endpoint and not on the process.
    // The assertion is about KEYING: the injected verify repeats the same endpoint's work, and what
    // must not happen is a join for a key that has no verification running.
    const otherEndpointKey = deriveBootSchemaEndpointKey(`${url()}_second`);
    expect(otherEndpointKey).not.toBe(endpointKey);
    await ensureBootSchemaVerification({ endpointKey: otherEndpointKey, verify });
    expect(verifyCalls).toBe(2);

    // And once the burst has settled, a further boot on the ORIGINAL key runs its own pass: the join
    // window is the running verification, never a success that happened in the past.
    await ensureBootSchemaVerification({ endpointKey, verify });
    expect(verifyCalls).toBe(3);
  });
});
