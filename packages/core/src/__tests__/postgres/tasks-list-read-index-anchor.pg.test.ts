/**
 * FNXC:TasksListReadIndex 2026-12-17-16:35 (RUFU-1227):
 * Blocking pg canary for migration 0098 (`idxTasksProjectLiveCreatedId`, the board list-read index).
 *
 * The defect class: the 0098 block folded "anchor relation absent" and "shape satisfied" into ONE
 * boolean, so its probe answered "nothing to drift" on a database without `project.tasks` — and the
 * gate `!tasksListReadIndexAlreadyApplied || !present` still let the marker half reach
 * `CREATE INDEX ... ON project.tasks`, which answers 42P01 (RangeVarGetRelidExtended) at ANALYSIS
 * time inside `applySchemaBaseline`: a project that cannot boot. RUFU-1015 repaired the 0097
 * neighbour with the two-answer shape ("the anchor has to gate execution, not only the answer");
 * this canary pins the same contract for 0098 on the BLOCKING pg lane, where the wide
 * schema-applier.test.ts file is not wired (see docs/testing.md).
 *
 * The reproduction mirrors the spec's R2: hide the anchor with RENAME (not `DROP ... CASCADE` —
 * a cascade would destroy the FK graph and the forced-RLS triple the applier's ownership-gap
 * check needs on every later pass, manufacturing a second unrelated failure), drop the index, and
 * delete the 0098 marker. Both halves must hold:
 *   - absent anchor: the pass defers with `applied === false`, the marker UNRECORDED, and the
 *     index count 0 (the DDL never reached the server; stamping the marker would report a
 *     migration that never ran — the forbidden fix);
 *   - anchor restored: the index lands (`applied === true`, marker 1), and a third pass answers
 *     `applied === false` so an always-deferring block cannot pass vacuously.
 */

import { expect, it, afterEach } from "vitest";
import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import { sql } from "drizzle-orm";
import { applySchemaBaseline } from "../../postgres/index.js";
import { TASKS_LIST_READ_INDEX_VERSION } from "../../postgres/schema-applier.js";
import { pgDescribe, createBaselinedPgTestDatabase } from "../../__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

interface AnchorFixture {
  testUrl: string;
  drop(): Promise<void>;
}

pgTest("tasks list read index (0098) defers while its anchor is absent and lands once it exists", () => {
  let fixture: AnchorFixture | null = null;
  let sqlConn: ReturnType<typeof postgres> | null = null;

  afterEach(async () => {
    if (sqlConn) await sqlConn.end({ timeout: 5 }).catch(() => {});
    if (fixture) await fixture.drop().catch(() => {});
    sqlConn = null;
    fixture = null;
  });

  it("defers the 0098 marker while project.tasks is absent and re-creates the index once it returns", async () => {
    fixture = await createBaselinedPgTestDatabase("fusion_tasks_list_anchor");
    sqlConn = postgres(fixture.testUrl, { max: 2, prepare: false, onnotice: () => {} });
    const db = drizzle(sqlConn);

    /*
    R2 setup. Order matters: the index is an independent catalog object and does NOT follow the
    table's name on RENAME, so it must be dropped explicitly before the anchor is hidden.
    RENAME (not DROP ... CASCADE) keeps the FK graph and the forced-RLS triple intact on the hidden
    table, so the applier's own ownership-gap check passes on the deferred pass and the only thing
    this pass is proving is the 0098 gate.
    */
    await db.execute(sql.raw(`
      DROP INDEX project."idxTasksProjectLiveCreatedId";
      ALTER TABLE project.tasks RENAME TO rufu1227_hidden_tasks;
      DELETE FROM public.fusion_schema_migrations WHERE version = '${TASKS_LIST_READ_INDEX_VERSION}';
    `));

    // Absent anchor: the pass answers "nothing to do", never executes the DDL, never stamps the slot.
    expect((await applySchemaBaseline(db, { pluginHooks: [] })).applied).toBe(false);
    const deferredMarker = (await db.execute(sql`
      SELECT count(*)::int AS count FROM public.fusion_schema_migrations
       WHERE version = ${TASKS_LIST_READ_INDEX_VERSION}
    `)) as unknown as Array<{ count: number }>;
    expect(deferredMarker).toEqual([{ count: 0 }]);
    const deferredIndexes = (await db.execute(sql`
      SELECT count(*)::int AS count FROM pg_indexes
       WHERE schemaname = 'project' AND indexname = 'idxTasksProjectLiveCreatedId'
    `)) as unknown as Array<{ count: number }>;
    expect(deferredIndexes).toEqual([{ count: 0 }]);

    // Anchor restored: the deferred index lands and the marker records the run.
    await db.execute(sql.raw(`ALTER TABLE project.rufu1227_hidden_tasks RENAME TO tasks;`));
    expect((await applySchemaBaseline(db, { pluginHooks: [] })).applied).toBe(true);
    const landedIndexes = (await db.execute(sql`
      SELECT count(*)::int AS count FROM pg_indexes
       WHERE schemaname = 'project' AND indexname = 'idxTasksProjectLiveCreatedId'
    `)) as unknown as Array<{ count: number }>;
    expect(landedIndexes).toEqual([{ count: 1 }]);
    const landedMarker = (await db.execute(sql`
      SELECT count(*)::int AS count FROM public.fusion_schema_migrations
       WHERE version = ${TASKS_LIST_READ_INDEX_VERSION}
    `)) as unknown as Array<{ count: number }>;
    expect(landedMarker).toEqual([{ count: 1 }]);

    // Third pass: settled state answers "nothing to do" — the block is not vacuously deferring.
    expect((await applySchemaBaseline(db, { pluginHooks: [] })).applied).toBe(false);
  });
});
