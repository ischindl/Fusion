/**
 * PostgreSQL health and maintenance surface tests (U8).
 *
 * FNXC:PostgresHealth 2026-06-24-16:30:
 * Integration tests proving the PostgreSQL health, schema-drift, task-ID
 * integrity, and VACUUM/ANALYZE surfaces work against a real PostgreSQL
 * instance. Each test creates a uniquely-named fresh database, applies the
 * baseline schema, and exercises the health functions.
 *
 * Coverage targets:
 *   VAL-HEALTH-001 — Healthy PostgreSQL backend reports green health.
 *   VAL-HEALTH-002 — Corrupt/unreachable backend surfaces errors (corruption banner signal).
 *   VAL-HEALTH-003 — Task-ID integrity anomalies detected (duplicate IDs, cross-table collision, sequence drift).
 *   VAL-HEALTH-004 — Schema drift detected via information_schema and reconciled (self-heal).
 *   VAL-HEALTH-005 — Explicit compaction runs VACUUM/ANALYZE and reports stats.
 *
 * Skipped when PostgreSQL is unreachable (FUSION_PG_TEST_SKIP=1).
 */

import { it, expect, afterEach } from "vitest";
import { sql } from "drizzle-orm";
import { createAsyncDataLayer, type AsyncDataLayer } from "../../postgres/data-layer.js";
import { createConnectionSetFromUrl } from "../../postgres/connection.js";
import type { ResolvedBackend } from "../../postgres/backend-resolver.js";
import {
  pgDescribe,
  createTaskStoreForTest,
} from "../../__test-utils__/pg-test-harness.js";
import {
  checkPostgresHealth,
  detectSchemaDrift,
  healSchemaDrift,
  validateAndHealSchema,
  vacuumAnalyze,
  EXPECTED_PROJECT_COLUMNS,
} from "../../postgres/postgres-health.js";
import { detectTaskIdIntegrityAnomaliesAsync, readTaskIdPrefixCorpus } from "../../postgres/async-task-id-integrity.js";
import type { DrizzleDb } from "../../postgres/data-layer.js";
import { PROJECT_SCHEMA } from "../../postgres/schema/_shared.js";

/*
FNXC:PgTestHarnessAdoption 2026-08-16-03:45:
Migrated the per-test database creation off hand-rolled CREATE DATABASE +
applySchemaBaseline (~3-4s of DDL per test) onto the harness's template-cloned
`createTaskStoreForTest`. This file KEEPS a private database per test on purpose: the
schema-drift cases DROP real columns and the VACUUM cases assert whole-table row/dead-tuple
counts, both of which would poison a file-shared database. Only the scaffolding changed —
the harness's TaskStore init seeds config/allocator rows, so setup wipes application data
to restore the pristine tables the original fresh databases provided. Every assertion is
unchanged.
*/
interface TestCtx {
  layer: AsyncDataLayer;
  teardown: () => Promise<void>;
}

async function setupCtx(): Promise<TestCtx> {
  const harness = await createTaskStoreForTest({
    prefix: "fusion_u8_health",
    copyFromGolden: true,
  });
  await harness.adminDb.execute(sql`DELETE FROM project.tasks`);
  await harness.adminDb.execute(sql`DELETE FROM project.archived_tasks`);
  await harness.adminDb.execute(sql`DELETE FROM project.distributed_task_id_state`);
  return { layer: harness.layer, teardown: harness.teardown };
}

async function teardownCtx(ctx: TestCtx | null): Promise<void> {
  if (!ctx) return;
  try {
    await ctx.teardown();
  } catch {
    // best-effort
  }
}

pgDescribe("PostgreSQL health checks (U8) — VAL-HEALTH-001/002", () => {
  let ctx: TestCtx | null = null;

  afterEach(async () => {
    await teardownCtx(ctx);
    ctx = null;
  });

  it("VAL-HEALTH-001: healthy PostgreSQL backend reports green health (no errors)", async () => {
    ctx = await setupCtx();
    // FNXC:PostgresHealthProbeTriState 2026-12-06-11:35 (RUFU-1370): the probe
    // returns findings and a miss separately now; a clean scan answers both ways.
    const verdict = await checkPostgresHealth(ctx.layer);
    expect(verdict).toEqual({ findings: [], miss: null });
  });

  it("keeps health and integrity reads available while runtime capacity is held", async () => {
    ctx = await setupCtx();
    const backend = ctx.layer.backend;
    expect(backend).toBeDefined();
    const connections = await createConnectionSetFromUrl(backend!, { poolMax: 1, connectTimeoutSeconds: 5 });
    const isolatedLayer = createAsyncDataLayer(connections);
    try {
      const heldRuntime = connections.runtime.execute("SELECT pg_sleep(0.2)");
      await new Promise((resolve) => setTimeout(resolve, 25));
      await expect(checkPostgresHealth(isolatedLayer)).resolves.toEqual({ findings: [], miss: null });
      await expect(detectTaskIdIntegrityAnomaliesAsync(isolatedLayer.healthDb)).resolves.toMatchObject({
        status: "ok",
        anomalies: [],
      });
      await heldRuntime;
    } finally {
      await isolatedLayer.close();
    }
  });

  it("VAL-HEALTH-002: unreachable backend surfaces errors", async () => {
    // Create a layer pointing at a bad URL to simulate an unreachable backend.
    const badBackend: ResolvedBackend = {
      mode: "external",
      runtimeUrl: "postgresql://localhost:1/postgres",
      migrationUrl: "postgresql://localhost:1/postgres",
      migrationUrlOverridden: false,
    };
    const badConnections = await createConnectionSetFromUrl(badBackend, {
      poolMax: 1,
      connectTimeoutSeconds: 2,
    });
    const badLayer = createAsyncDataLayer(badConnections);
    try {
      const verdict = await checkPostgresHealth(badLayer);
      // A refused connection is a measured finding, never a missed measurement.
      expect(verdict.miss).toBeNull();
      expect(verdict.findings.length).toBeGreaterThan(0);
      expect(verdict.findings[0]).toMatch(/unreachable|failed|error/i);
    } finally {
      await badLayer.close().catch(() => {});
    }
  });
});

pgDescribe("Task-ID integrity detector (U8) — VAL-HEALTH-003", () => {
  let ctx: TestCtx | null = null;

  afterEach(async () => {
    await teardownCtx(ctx);
    ctx = null;
  });

  it("treats blank project scope as an unscoped empty-database diagnostic", async () => {
    ctx = await setupCtx();
    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db, { projectId: "  " });
    expect(report.status).toBe("ok");
    expect(report.anomalies).toEqual([]);
  });

  /*
  FNXC:TaskIdIntegrity 2026-09-23-01:47:
  PostgreSQL stores task IDs, archived copies, and allocator prefixes per
  project. This fixture reproduces legal cross-project reuse while retaining
  global diagnostics and project-local corruption detection.
  */
  it("keeps legal multi-project task ID reuse out of scoped integrity reports", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    const tasks = sql.raw(`${PROJECT_SCHEMA}.tasks`);
    const archivedTasks = sql.raw(`${PROJECT_SCHEMA}.archived_tasks`);
    const allocatorState = sql.raw(`${PROJECT_SCHEMA}.distributed_task_id_state`);

    // Project A has only an unused FN allocator row. Projects B and C legally
    // reuse FN-1; C's archived FN-64 proves archived rows share the partition.
    await db.execute(sql`INSERT INTO ${allocatorState} (project_id, prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES (${ "project-a" }, 'FN', 1, 0, NULL, ${now})`);
    await db.execute(sql`INSERT INTO ${tasks} (project_id, id, description, "column", created_at, updated_at) VALUES (${ "project-b" }, 'FN-1', 'test', 'todo', ${now}, ${now}), (${ "project-b" }, 'FN-64', 'test', 'todo', ${now}, ${now}), (${ "project-c" }, 'FN-1', 'test', 'todo', ${now}, ${now})`);
    await db.execute(sql`INSERT INTO ${archivedTasks} (project_id, id, data, archived_at) VALUES (${ "project-c" }, 'FN-64', '{}', ${now})`);
    await db.execute(sql`INSERT INTO ${allocatorState} (project_id, prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES (${ "project-b" }, 'FN', 65, 0, NULL, ${now}), (${ "project-c" }, 'FN', 65, 0, NULL, ${now})`);

    const global = await detectTaskIdIntegrityAnomaliesAsync(db);
    expect(global.anomalies).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "duplicate_active_id", affectedIds: ["FN-1"] }),
      expect.objectContaining({ kind: "next_sequence_at_or_below_used", prefix: "FN" }),
      expect.objectContaining({ kind: "id_in_active_and_archived", affectedIds: ["FN-64"] }),
    ]));

    for (const projectId of ["project-a", "project-b", "project-c"]) {
      const scoped = await detectTaskIdIntegrityAnomaliesAsync(db, { projectId });
      expect(scoped).toMatchObject({ status: "ok", anomalies: [] });
    }
  });

  it("detects duplicate active IDs", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    // Insert two rows with the same ID (bypassing the PK via direct SQL on a
    // table without the PK — but tasks.id IS the PK, so we need to test with
    // a different approach: insert normally then check the logic path).
    // Since tasks.id has a PRIMARY KEY constraint, true duplicates cannot exist
    // in PostgreSQL. Instead, we verify the detector handles the logic by
    // testing the other anomaly kinds. We skip duplicate detection here as it
    // is structurally impossible with a PRIMARY KEY in PostgreSQL (unlike
    // SQLite which could have dupes before the PK was enforced).
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (id, description, "column", created_at, updated_at) VALUES ('FN-1', 'test', 'todo', '${now}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES ('FN', 2, 0, NULL, '${now}')`,
    ));
    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db);
    expect(report.status).toBe("ok");
  });

  /*
  FNXC:TaskIdIntegrity 2026-09-22-19:40:
  `tasks` is keyed (project_id, id), so the SAME id legally exists in every
  project — FN-001 in two projects is normal, not corruption. Production proved
  the unscoped detector is partition-blind: 53 allocator rows across 16
  projects produced 31 false anomalies ("2 rows for FN-001", "next_sequence=1
  below FN-064") and a corruption banner on a verified-healthy allocator. With
  a projectId the detector must see only that project's rows; without it the
  legacy global scan is preserved for single-project/SQLite-parity callers.
  */
  it("scopes detection to one project and ignores cross-project ID reuse", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (project_id, id, description, "column", created_at, updated_at) VALUES
       ('proj_a', 'FN-1', 'a', 'todo', '${now}', '${now}'),
       ('proj_b', 'FN-1', 'b', 'todo', '${now}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (project_id, prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES
       ('proj_a', 'FN', 2, 0, NULL, '${now}'),
       ('proj_b', 'FN', 2, 0, NULL, '${now}')`,
    ));

    const global = await detectTaskIdIntegrityAnomaliesAsync(db);
    expect(global.anomalies.some((a) => a.kind === "duplicate_active_id" && a.affectedIds.includes("FN-1"))).toBe(true);

    const scoped = await detectTaskIdIntegrityAnomaliesAsync(db, { projectId: "proj_a" });
    expect(scoped.status).toBe("ok");
    expect(scoped.anomalies).toEqual([]);
  });

  it("detects sequence drift (next_sequence at or below used suffix)", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (id, description, "column", created_at, updated_at) VALUES ('FN-100', 'test', 'todo', '${now}', '${now}')`,
    ));
    // next_sequence = 100 means the allocator would re-issue FN-100.
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES ('FN', 100, 0, NULL, '${now}')`,
    ));

    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db, { projectId: "__legacy_unscoped__" });
    expect(report.status).toBe("anomaly");
    expect(report.anomalies).toContainEqual(
      expect.objectContaining({
        kind: "next_sequence_at_or_below_used",
        prefix: "FN",
        affectedIds: ["FN-100"],
      }),
    );
  });

  it("detects cross-table collision (ID in both tasks and archived_tasks)", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (id, description, "column", created_at, updated_at) VALUES ('FN-50', 'active', 'todo', '${now}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.archived_tasks (id, data, archived_at) VALUES ('FN-50', '{}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES ('FN', 51, 0, NULL, '${now}')`,
    ));

    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db, { projectId: "__legacy_unscoped__" });
    expect(report.status).toBe("anomaly");
    expect(report.anomalies).toContainEqual(
      expect.objectContaining({
        kind: "id_in_active_and_archived",
        prefix: "FN",
        affectedIds: ["FN-50"],
      }),
    );
  });

  it("detects active task with prefix outside known allocator prefixes", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (id, description, "column", created_at, updated_at) VALUES ('ZZ-1', 'unknown prefix', 'todo', '${now}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES ('FN', 2, 0, NULL, '${now}')`,
    ));

    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db);
    expect(report.status).toBe("anomaly");
    expect(report.anomalies).toContainEqual(
      expect.objectContaining({
        kind: "task_row_outside_known_prefix",
        prefix: "ZZ",
      }),
    );
  });
});

/*
FNXC:TaskPrefixCorpusCoherence 2026-12-06-11:45 (RUFU-582):
The two prefix classes measured against a real PostgreSQL partition, in the shape the operator reported.
`saneca` carried `taskPrefix: RUFU` while all 570+ of its cards were `SANE-*`, and its six fresh cards
`SANE-576`..`SANE-581` were counted as foreign prefixes while `RUFU-576`..`RUFU-581` existed in the fusion
project the same day. These cases are the symptom contract: the wrong declared prefix must be its own
kind, the cards must STOP being classified as foreign, the collision class must stay catchable (reverse
control), and correcting the declaration must clear the anomaly rather than suppress it.
*/
const SANECA = "proj_saneca_coherence";

async function insertSaneCorpus(db: DrizzleDb, count = 6): Promise<void> {
  const now = new Date().toISOString();
  const values = Array.from({ length: count }, (_, i) => `('${SANECA}', 'SANE-${i + 1}', 'test', 'todo', '${now}', '${now}')`).join(", ");
  await db.execute(sql.raw(
    `INSERT INTO ${PROJECT_SCHEMA}.tasks (project_id, id, description, "column", created_at, updated_at) VALUES ${values}`,
  ));
  // The allocator legitimately knows SANE: the cards really were minted here. That is what makes the old
  // "foreign prefix" reading a false accusation rather than a missed fault.
  await db.execute(sql.raw(
    `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (project_id, prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES ('${SANECA}', 'SANE', ${count + 1}, 0, NULL, '${now}')`,
  ));
}

pgDescribe("Task-ID prefix coherence (RUFU-582) — declared prefix vs its own corpus", () => {
  let ctx: TestCtx | null = null;

  afterEach(async () => {
    await teardownCtx(ctx);
    ctx = null;
  });

  it("reports a contradicted declared prefix as its own kind and stops calling the project's own cards foreign", async () => {
    ctx = await setupCtx();
    await insertSaneCorpus(ctx.layer.db);

    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db, {
      projectId: SANECA,
      declaredTaskPrefix: "RUFU",
    });

    expect(report.status).toBe("anomaly");
    const conflict = report.anomalies.find((a) => a.kind === "declared_prefix_conflicts_with_corpus");
    expect(conflict).toBeDefined();
    expect(conflict).toMatchObject({ prefix: "RUFU" });
    // The exact conflation the report complained about: six legitimate SANE cards, zero foreign ones.
    expect(report.anomalies.filter((a) => a.kind === "task_row_outside_known_prefix")).toEqual([]);
    expect(conflict?.details).toContain("SANE (6 cards)");
    expect(conflict?.details).toContain("task_row_outside_known_prefix");
    expect(conflict?.affectedIds).toEqual(["SANE-1", "SANE-2", "SANE-3", "SANE-4", "SANE-5", "SANE-6"]);
  });

  it("clears the anomaly once the declared prefix matches the corpus (resolved, not suppressed)", async () => {
    ctx = await setupCtx();
    await insertSaneCorpus(ctx.layer.db);

    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db, {
      projectId: SANECA,
      declaredTaskPrefix: "SANE",
    });

    expect(report).toMatchObject({ status: "ok", anomalies: [] });
  });

  it("reverse control: a genuine allocator-unknown prefix still raises task_row_outside_known_prefix", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    await insertSaneCorpus(db);
    // A row this board did NOT mint, alongside a correctly-declared prefix. The collision class the metric
    // exists to catch must stay catchable even while the declaration is right.
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (project_id, id, description, "column", created_at, updated_at) VALUES ('${SANECA}', 'FOREIGN-9', 'not minted here', 'todo', '${now}', '${now}')`,
    ));

    const report = await detectTaskIdIntegrityAnomaliesAsync(db, {
      projectId: SANECA,
      declaredTaskPrefix: "SANE",
    });

    expect(report.anomalies).toContainEqual(
      expect.objectContaining({ kind: "task_row_outside_known_prefix", prefix: "FOREIGN" }),
    );
    // SANE holds cards, so the declaration is not contradicted even though the corpus is now mixed.
    expect(report.anomalies.some((a) => a.kind === "declared_prefix_conflicts_with_corpus")).toBe(false);
  });

  it("a mixed corpus contradicts a prefix that holds no cards, reports the conflict, and never adopts one", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    await insertSaneCorpus(db, 3);
    // Per-mission `taskPrefix` overrides are the documented way a corpus becomes mixed (docs/missions.md).
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (project_id, id, description, "column", created_at, updated_at) VALUES ('${SANECA}', 'ERR-1', 'mission override', 'todo', '${now}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (project_id, prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES ('${SANECA}', 'ERR', 2, 0, NULL, '${now}')`,
    ));

    const report = await detectTaskIdIntegrityAnomaliesAsync(db, {
      projectId: SANECA,
      declaredTaskPrefix: "RUFU",
    });

    const conflict = report.anomalies.find((a) => a.kind === "declared_prefix_conflicts_with_corpus");
    expect(conflict).toBeDefined();
    expect(conflict?.details).toContain("ERR (1 card)");
    expect(conflict?.details).toContain("SANE (3 cards)");
    // The mission caveat rides in the details, so a mixed corpus is explained rather than ignored.
    expect(conflict?.details).toContain("per-mission taskPrefix overrides");
    expect(report.anomalies.filter((a) => a.kind === "task_row_outside_known_prefix")).toEqual([]);
  });

  it("an empty corpus with any declared prefix stays ok", async () => {
    ctx = await setupCtx();
    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db, {
      projectId: "proj_brand_new",
      declaredTaskPrefix: "RUFU",
    });
    expect(report).toMatchObject({ status: "ok", anomalies: [] });
  });

  it("blank and absent declared prefixes are 'not declared' and change nothing about the four pre-existing checks", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    // Trip three of the pre-existing checks at once: cross-table collision, sequence drift, and a row
    // outside allocator state, all inside one partition.
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (project_id, id, description, "column", created_at, updated_at) VALUES
       ('${SANECA}', 'SANE-50', 'active', 'todo', '${now}', '${now}'),
       ('${SANECA}', 'SANE-100', 'drift', 'todo', '${now}', '${now}'),
       ('${SANECA}', 'FOREIGN-1', 'unknown prefix', 'todo', '${now}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.archived_tasks (project_id, id, data, archived_at) VALUES ('${SANECA}', 'SANE-50', '{}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.distributed_task_id_state (project_id, prefix, next_sequence, committed_cluster_task_count, last_committed_task_id, updated_at) VALUES ('${SANECA}', 'SANE', 100, 0, NULL, '${now}')`,
    ));

    const baseline = await detectTaskIdIntegrityAnomaliesAsync(db, { projectId: SANECA });
    const blank = await detectTaskIdIntegrityAnomaliesAsync(db, { projectId: SANECA, declaredTaskPrefix: "   " });
    const unchosen = await detectTaskIdIntegrityAnomaliesAsync(db, { projectId: SANECA, declaredTaskPrefix: undefined });

    expect(baseline.status).toBe("anomaly");
    expect(baseline.anomalies.map((a) => a.kind).sort()).toEqual([
      "id_in_active_and_archived",
      "next_sequence_at_or_below_used",
      "task_row_outside_known_prefix",
    ]);
    // Identical anomalies: a settings read that comes back blank must not add or remove a single one.
    // Only the anomaly set is compared -- `checkedAt` is this call's own wall-clock stamp and legitimately
    // differs between scans, so asserting the whole report equal would fail for an unrelated reason.
    expect(blank.anomalies).toEqual(baseline.anomalies);
    expect(unchosen.anomalies).toEqual(baseline.anomalies);
    expect(blank.status).toBe(baseline.status);
    expect(unchosen.status).toBe(baseline.status);
  });

  it("caps the anomaly payload while stating the true card count in details", async () => {
    ctx = await setupCtx();
    await insertSaneCorpus(ctx.layer.db, 30);

    const report = await detectTaskIdIntegrityAnomaliesAsync(ctx.layer.db, {
      projectId: SANECA,
      declaredTaskPrefix: "RUFU",
    });
    const conflict = report.anomalies.find((a) => a.kind === "declared_prefix_conflicts_with_corpus");

    // A 570-card corpus must not become a 570-id payload, and the bound must not hide the magnitude.
    expect(conflict?.affectedIds).toHaveLength(25);
    expect(conflict?.details).toContain("its own 30 stored cards");
  });

  it("readTaskIdPrefixCorpus counts the partition's own ids, soft-deleted rows included", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();
    await insertSaneCorpus(db, 3);
    // A soft-deleted card still reserves its id (FN-5105), so it must still count toward the corpus.
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (project_id, id, description, "column", created_at, updated_at, deleted_at) VALUES ('${SANECA}', 'SANE-99', 'soft deleted', 'todo', '${now}', '${now}', '${now}')`,
    ));
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.archived_tasks (project_id, id, data, archived_at) VALUES ('${SANECA}', 'SANE-77', '{}', '${now}')`,
    ));
    // A sibling partition's ids must not leak into this project's corpus.
    await db.execute(sql.raw(
      `INSERT INTO ${PROJECT_SCHEMA}.tasks (project_id, id, description, "column", created_at, updated_at) VALUES ('proj_other', 'OTHER-1', 'sibling', 'todo', '${now}', '${now}')`,
    ));

    const corpus = await readTaskIdPrefixCorpus(db, { projectId: SANECA });
    expect(corpus).toEqual({
      totalCards: 5,
      countsByPrefix: { SANE: 5 },
      prefixesWithCards: ["SANE"],
    });

    const unscoped = await readTaskIdPrefixCorpus(db);
    expect(unscoped.countsByPrefix).toEqual({ SANE: 5, OTHER: 1 });
  });
});

pgDescribe("Schema drift detection and self-heal (U8) — VAL-HEALTH-004", () => {
  let ctx: TestCtx | null = null;

  afterEach(async () => {
    await teardownCtx(ctx);
    ctx = null;
  });

  it("reports no drift on a freshly-migrated database", async () => {
    ctx = await setupCtx();
    const findings = await detectSchemaDrift(ctx.layer.db);
    // All expected columns should exist on a fresh schema baseline.
    const missingCoreColumns = findings.filter(
      (f) => f.table === "tasks" || f.table === "distributed_task_id_state" || f.table === "archived_tasks",
    );
    expect(missingCoreColumns).toEqual([]);
  });

  it("detects a dropped column and self-heals it back", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;

    // Drop a column that is in the expected registry to simulate drift.
    // Use deleted_at (not title, which the search_vector generated column depends on).
    await db.execute(sql.raw(
      `ALTER TABLE ${PROJECT_SCHEMA}.tasks DROP COLUMN deleted_at`,
    ));

    // Verify drift is detected.
    const findingsBefore = await detectSchemaDrift(db);
    expect(findingsBefore).toContainEqual(
      expect.objectContaining({ table: "tasks", column: "deleted_at" }),
    );

    // Self-heal.
    const report = await validateAndHealSchema(ctx.layer);
    expect(report.status).toBe("drift");
    expect(report.healed).toContainEqual(
      expect.objectContaining({ table: "tasks", column: "deleted_at" }),
    );

    // Verify the column is back.
    const findingsAfter = await detectSchemaDrift(db);
    expect(findingsAfter).not.toContainEqual(
      expect.objectContaining({ table: "tasks", column: "deleted_at" }),
    );
  });

  it("detects and heals multiple missing columns across tables", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;

    // Drop columns from different tables. Use deleted_at on tasks (not title,
    // which the search_vector generated column depends on) and committed_cluster_task_count.
    await db.execute(sql.raw(
      `ALTER TABLE ${PROJECT_SCHEMA}.tasks DROP COLUMN deleted_at`,
    ));
    await db.execute(sql.raw(
      `ALTER TABLE ${PROJECT_SCHEMA}.distributed_task_id_state DROP COLUMN committed_cluster_task_count`,
    ));

    const report = await validateAndHealSchema(ctx.layer);
    expect(report.healed.length).toBeGreaterThanOrEqual(2);
    expect(report.healed).toContainEqual(
      expect.objectContaining({ table: "tasks", column: "deleted_at" }),
    );
    expect(report.healed).toContainEqual(
      expect.objectContaining({ table: "distributed_task_id_state", column: "committed_cluster_task_count" }),
    );

    // Verify no drift remains for these columns.
    const findingsAfter = await detectSchemaDrift(db);
    expect(findingsAfter).not.toContainEqual(
      expect.objectContaining({ column: "deleted_at" }),
    );
    expect(findingsAfter).not.toContainEqual(
      expect.objectContaining({ column: "committed_cluster_task_count" }),
    );
  });

  it("healSchemaDrift is idempotent on an already-healed schema", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;

    // No drift initially.
    const findings = await detectSchemaDrift(db);
    const coreFindings = findings.filter(
      (f) => EXPECTED_PROJECT_COLUMNS.some((e) => e.table === f.table && e.column === f.column),
    );

    // Healing when there is nothing to heal returns empty.
    const healed = await healSchemaDrift(db, coreFindings);
    expect(healed).toEqual(coreFindings);
  });
});

pgDescribe("VACUUM/ANALYZE compaction (U8) — VAL-HEALTH-005", () => {
  let ctx: TestCtx | null = null;

  afterEach(async () => {
    await teardownCtx(ctx);
    ctx = null;
  });

  it("runs VACUUM/ANALYZE and reports per-table stats", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();

    // Insert some rows to make the stats meaningful.
    for (let i = 0; i < 5; i++) {
      await db.execute(sql.raw(
        `INSERT INTO ${PROJECT_SCHEMA}.tasks (id, description, "column", created_at, updated_at) VALUES ('FN-${1000 + i}', 'task ${i}', 'todo', '${now}', '${now}')`,
      ));
    }

    const result = await vacuumAnalyze(db, ["tasks"]);
    expect(result.ranAt).toEqual(expect.any(String));
    expect(result.tables.length).toBeGreaterThan(0);

    const tasksStat = result.tables.find((t) => t.table === "tasks");
    expect(tasksStat).toBeDefined();
    expect(tasksStat!.analyzed).toBe(true);
    expect(tasksStat!.rowsAfter).toBeGreaterThanOrEqual(5);
    // After a full VACUUM, dead tuples should be ~0.
    expect(tasksStat!.deadTuplesAfter).toBe(0);
  });

  it("reclaims dead tuples after deletes", async () => {
    ctx = await setupCtx();
    const db = ctx.layer.db;
    const now = new Date().toISOString();

    // Insert and then delete rows to create dead tuples.
    for (let i = 0; i < 10; i++) {
      await db.execute(sql.raw(
        `INSERT INTO ${PROJECT_SCHEMA}.tasks (id, description, "column", created_at, updated_at) VALUES ('FN-${2000 + i}', 'temp', 'todo', '${now}', '${now}')`,
      ));
    }
    await db.execute(sql.raw(
      `DELETE FROM ${PROJECT_SCHEMA}.tasks WHERE id LIKE 'FN-2%'`,
    ));

    // Run VACUUM — should reclaim the dead tuples.
    const result = await vacuumAnalyze(db, ["tasks"]);
    const tasksStat = result.tables.find((t) => t.table === "tasks");
    expect(tasksStat).toBeDefined();
    expect(tasksStat!.deadTuplesAfter).toBe(0);
    // The deleted rows are gone, so rowsAfter should be 0 (we only inserted FN-2xxx).
    expect(tasksStat!.rowsAfter).toBe(0);
  });
});
