/**
 * FNXC:PluginSchemaGapPredicatePg 2026-12-18-22:10 (RUFU-1272):
 * PostgreSQL-lane proof for the plugin schema gap predicates (RUFU-1272 candidate c). Each default
 * hook's predicate must answer "no repair needed" against a database built by the real hooks (the
 * golden template applies the full schema baseline), answer "repair needed" after the object its
 * SQL changes is dropped or reverted (for the compound-engineering hook, after the preserved
 * ALTER COLUMN ... TYPE bigint is reverted to integer), and answer "no repair needed" again once
 * the hook's own init converges the database back. A predicate that disagrees with its hook in
 * either direction is a schema gap the lock-free probe would miss or a healthy boot that would
 * take the advisory pair for nothing.
 */

import { afterEach, expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import {
  createBaselinedPgTestDatabase,
  createEmptyPgTestDatabase,
  pgDescribe,
} from "../../__test-utils__/pg-test-harness.js";
import {
  DEFAULT_PLUGIN_SCHEMA_INIT_HOOKS,
  type PluginSchemaProbeDb,
} from "../../postgres/plugin-schema-hook.js";
import {
  MIGRATION_BOOKKEEPING_TABLE,
  TASKS_LIST_READ_INDEX_VERSION,
  applySchemaBaseline,
} from "../../postgres/schema-applier.js";
import {
  probeSchemaBaselineGap,
  readAppliedMarkersLockFree,
} from "../../postgres/schema-gap-probe.js";
import {
  __resetSchemaMutationLockRequestCountsForTests,
  getSchemaMutationLockRequestCounts,
} from "../../postgres/advisory-locks.js";

pgDescribe("plugin schema gap predicates against a real hook-built database", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  async function withBaselinedDb(run: (test: { db: PluginSchemaProbeDb; initDb: never; client: Sql }) => Promise<void>): Promise<void> {
    const { testUrl, drop } = await createBaselinedPgTestDatabase("rufu1272_predicate");
    cleanups.push(drop);
    const client = postgres(testUrl, { max: 1 });
    try {
      const db = drizzle(client);
      await run({ db: db as unknown as PluginSchemaProbeDb, initDb: db as never, client });
    } finally {
      await client.end();
    }
  }

  const hookById = new Map(DEFAULT_PLUGIN_SCHEMA_INIT_HOOKS.map((hook) => [hook.pluginId, hook]));

  const cases: Array<{
    pluginId: string;
    mutate: (client: Sql) => Promise<unknown>;
  }> = [
    {
      pluginId: "fusion-plugin-roadmap",
      mutate: (client) => client`DROP TABLE project.roadmap_features`,
    },
    {
      pluginId: "fusion-plugin-compound-engineering",
      // the preserved ALTER COLUMN ... TYPE bigint statement, reverted
      mutate: (client) => client`ALTER TABLE project.ce_sessions ALTER COLUMN last_activity_at TYPE integer`,
    },
    {
      pluginId: "fusion-plugin-whatsapp-chat",
      mutate: (client) => client`DROP INDEX project."idxWhatsAppDedupeRetention"`,
    },
    {
      pluginId: "fusion-plugin-even-realities-glasses",
      mutate: (client) => client`DROP POLICY fusion_project_isolation ON project.even_realities_seen_tasks`,
    },
    {
      pluginId: "fusion-plugin-reports",
      mutate: (client) => client`DROP INDEX project."idxReportsPeriod"`,
    },
    {
      pluginId: "fusion-plugin-cli-printing-press",
      mutate: (client) => client`ALTER TABLE project.cli_press_services DROP CONSTRAINT uq_cli_press_services_project_slug`,
    },
    {
      pluginId: "fusion-plugin-telegram",
      mutate: (client) => client`DROP POLICY fusion_project_isolation ON project.telegram_questions`,
    },
  ];

  for (const testCase of cases) {
    it(`predicate green on hook-built db, red after drift, green after init converges: ${testCase.pluginId}`, async () => {
      const hook = hookById.get(testCase.pluginId);
      expect(hook?.requiresSchemaRepair, `${testCase.pluginId} must implement requiresSchemaRepair`).toBeTypeOf("function");

      await withBaselinedDb(async ({ db, initDb, client }) => {
        const predicate = hook!.requiresSchemaRepair!;

        await expect(predicate(db)).resolves.toBe(false);

        await testCase.mutate(client);
        await expect(predicate(db)).resolves.toBe(true);

        // the hook's own init converges the drift; the predicate must agree again
        await hook!.init(initDb);
        await expect(predicate(db)).resolves.toBe(false);
      });
    });
  }
});

/*
FNXC:LockFreeProbePg 2026-12-18-23:10 (RUFU-1272 Step 6):
PostgreSQL-lane proof of the lock-free probe's four decision classes: an absent bookkeeping table
is a gap (never "nothing applied"), green probes request zero locks, a probe-found gap requests the
pair and the locked pass converges the repair, and a probe that throws is a probe-unreadable gap -
never "current". The probe-error case drops the marker table's version column so the lock-free
marker read itself fails against a real database; the equivalent injected-failure shape is pinned
DB-free in schema-gap-probe.test.ts.
*/
pgDescribe("lock-free schema gap probe decisions against real databases (RUFU-1272)", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
  });

  const APPLICATION_SCHEMAS = ["project", "central", "archive"] as const;

  it("an absent bookkeeping table is a gap, and the first boot requests the pair and applies", async () => {
    const { testUrl, drop } = await createEmptyPgTestDatabase("rufu1272_absent");
    cleanups.push(drop);
    const client = postgres(testUrl, { max: 1 });
    try {
      const db = drizzle(client);
      const outcome = await probeSchemaBaselineGap({
        db,
        bookkeepingTable: MIGRATION_BOOKKEEPING_TABLE,
        applicationSchemas: [...APPLICATION_SCHEMAS],
        runBody: async (handle) => {
          const { applied, tableAbsent } = await readAppliedMarkersLockFree(
            handle,
            MIGRATION_BOOKKEEPING_TABLE,
          );
          return { schemaChanged: tableAbsent, applied };
        },
      });
      expect(outcome.needsRepair).toBe(true);
      expect([...outcome.gaps]).toContain("bookkeeping-table-absent");

      __resetSchemaMutationLockRequestCountsForTests();
      const result = await applySchemaBaseline(db);
      expect(result.applied).toBe(true);
      expect(getSchemaMutationLockRequestCounts()).toEqual({
        sqliteMigrationState: 1,
        schemaApplier: 1,
      });
    } finally {
      await client.end();
    }
  }, 120_000);

  it("green probes on a healthy baselined database request zero locks", async () => {
    const { testUrl, drop } = await createBaselinedPgTestDatabase("rufu1272_green");
    cleanups.push(drop);
    const client = postgres(testUrl, { max: 1 });
    try {
      const db = drizzle(client);
      __resetSchemaMutationLockRequestCountsForTests();
      const result = await applySchemaBaseline(db);
      expect(result).toEqual({ applied: false, pluginHooksRun: 0 });
      expect(getSchemaMutationLockRequestCounts()).toEqual({
        sqliteMigrationState: 0,
        schemaApplier: 0,
      });
    } finally {
      await client.end();
    }
  }, 120_000);

  it("a probe-found gap requests the pair and the locked pass converges the repair", async () => {
    const { testUrl, drop } = await createBaselinedPgTestDatabase("rufu1272_gap");
    cleanups.push(drop);
    const client = postgres(testUrl, { max: 1 });
    try {
      const db = drizzle(client);
      // Un-stamp one marker whose migration is a purely additive CREATE INDEX IF NOT EXISTS, so the
      // locked pass can converge the repair on the already-baselined structure.
      await client`DELETE FROM public.fusion_schema_migrations WHERE version = ${TASKS_LIST_READ_INDEX_VERSION}`;

      __resetSchemaMutationLockRequestCountsForTests();
      const result = await applySchemaBaseline(db);
      expect(result.applied).toBe(true);
      expect(getSchemaMutationLockRequestCounts()).toEqual({
        sqliteMigrationState: 1,
        schemaApplier: 1,
      });
      const markers = await client<{ version: string }[]>`
        SELECT version FROM public.fusion_schema_migrations WHERE version = ${TASKS_LIST_READ_INDEX_VERSION}
      `;
      expect(markers).toHaveLength(1);
    } finally {
      await client.end();
    }
  }, 120_000);

  it("a probe that throws is a probe-unreadable gap, never current", async () => {
    const { testUrl, drop } = await createBaselinedPgTestDatabase("rufu1272_unreadable");
    cleanups.push(drop);
    const client = postgres(testUrl, { max: 1 });
    try {
      const db = drizzle(client);
      // The marker table exists but its version column is gone: the lock-free marker read fails.
      await client`ALTER TABLE public.fusion_schema_migrations DROP COLUMN version`;

      const outcome = await probeSchemaBaselineGap({
        db,
        bookkeepingTable: MIGRATION_BOOKKEEPING_TABLE,
        applicationSchemas: [...APPLICATION_SCHEMAS],
        runBody: async (handle) => {
          const { applied } = await readAppliedMarkersLockFree(handle, MIGRATION_BOOKKEEPING_TABLE);
          return { schemaChanged: false, applied };
        },
      });
      expect(outcome.needsRepair).toBe(true);
      expect([...outcome.gaps]).toContain("probe-unreadable");
      expect(outcome.applied).toEqual([]);
    } finally {
      await client.end();
    }
  }, 120_000);
});
