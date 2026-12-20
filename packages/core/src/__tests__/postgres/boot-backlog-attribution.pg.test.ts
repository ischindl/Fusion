/*
FNXC:TaskStoreBootAttribution 2026-09-26-19:20:
RUFU-275 — the saneca-scale store-open cost made attributable as a calibrated fixture, not an
arbitrary seed. The profile is the one the field failure had: >300 live cards whose aggregate
inline `log` jsonb is tens of MB (log ≈94% of card bytes, mean card ≈96 KB, one card ≈1.9 MB),
plus a cold archive holding the fattest completed cards. A tiny seed passes for unrelated
reasons and proves nothing.

This is a deliberate calibrated PERFORMANCE fixture (full-suite pg lane; never the merge gate).
It attributes WHICH store-open backlog phase eats the budget — the legacy-adoption census, the
archive-reintegration reads, the forced patchnode reconcile — and proves at the ISSUED-SQL level
(postgres-js `debug` wire capture, not just the hydrated row shape) whether the boot census asks
PostgreSQL for the heavy `log` column.

FNXC:TaskStoreLightBoot 2026-09-26-19:31 (RUFU-275 Step 2):
The shipped contract pinned here: a FULL init keeps naming `log` (host boots keep the backlog —
intentionally unchanged), while a LIGHT init ({skipArchiveReintegration, skipPatchnodeReconcile})
issues no tasks SELECT naming `log` and finishes inside an absolute 20 s ceiling — never a
timing ratio, which is what makes this fixture CI-stable.

FNXC:ForkedProductLine 2026-12-02-11:36 (RUFU-564):
Both halves of that sentence now read the same way on THIS board, and the reason is the product
change, not a lost pin. The only boot phase that ever enumerated the fat column was the archive
reintegration live page, and that pass is now gated on the board declaring NO archived lane: on a
board that declares one, an archived row is durable work rather than migration staging, so the pass
returns before it reads a page. A full init therefore also names no `log` here, and what still
separates light from full is the forced patchnode reconcile, not the archive backlog. The positive
wire proof moves to where the column is genuinely pulled — a full-row read of the archived lane — so
the two negative pins stay non-vacuous instead of pinning an absence nothing contradicts.
*/
import { expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { sql as dsql } from "drizzle-orm";
import { TaskStore } from "../../store.js";
import { upsertArchivedTask } from "../../async-stores/async-archive-db.js";
import { createAsyncDataLayer } from "../../postgres/data-layer.js";
import type { PostgresConnections } from "../../postgres/connection.js";
import {
  LEGACY_ADOPTION_DRAINED_MARKER,
  MIGRATION_BOOKKEEPING_TABLE,
} from "../../postgres/schema-applier.js";
import { listArchivedTaskEntriesPageTolerant } from "../../task-store/async/async-archive-lineage.js";
import { createTaskStoreForTest, pgDescribe } from "../../__test-utils__/pg-test-harness.js";
import { createTaskStoreForBackend, type BootStage } from "../../postgres/startup-factory.js";

/*
Calibrated saneca profile (measured board: 315 task.json mirrors / 30.18 MB / median 71 KB /
max 1.9 MB / 61 files >200 KB), mapped onto rows:
- 310 live cards across todo/in-progress/in-review/done; each log ≈40 entries × ~2.6 KB ≈ 105 KB
  (aggregate ≈28 MB live log — matches the 95.7 KB board mean and the "tens of MB" total).
- one card reseeded to ≈1.9 MB (largest-card case).
- 25 live `archived`-column cards at ≈224 KB log (the lane the slim:false live page reads whole).
- 60 cold archive entries at ≈200 KB task_json (completed cards carry the fattest logs).
*/
const PROJECT_ID = "rufu275";
const LIVE_CARDS = 310;
const LIVE_ARCHIVED_CARDS = 25;
const ARCHIVED_CARDS = 60;
const LOG_ENTRIES_PER_CARD = 40;
/*
FNXC:TaskStoreBootAttribution 2026-09-26-20:42 (RUFU-275 merge):
Calibrated per-entry size. Wire-measured on the seeded board, one log entry renders to 2,124 B
(repeat('payload-', 256) = 2,048 B of content + 76 B of jsonb key/quote/timestamp overhead), NOT
the 2.8 KB an earlier note assumed. That 33 % overestimate is what made MAX_CARD_ENTRIES 700 land
at 1.487 MB and fail this fixture's own largest-card floor — the entry count is derived from the
measured per-entry size, never the reverse.
*/
const ENTRY_PAYLOAD_REPEAT = 256; // ≈2,124 B per rendered log entry (see note above)
const MAX_CARD_ENTRIES = 900; // 900 × 2,124 B ≈ 1.91 MB — the saneca largest-card case (SANE-084 = 1,883 KB)
/**
 * Absolute light-boot ceiling: comfortably inside the shipped 30 s fn-extension boot budget
 * (packages/cli/src/extension.ts EXTENSION_STORE_BOOT_TIMEOUT_MS) — a ceiling, never a ratio.
 */
const LIGHT_BOOT_CEILING_MS = 20_000;

/*
FNXC:ExtensionBootPhaseCeilings 2026-12-15-08:00:
RUFU-1398 — the STAS-549 extension-path breaches (carried from the RUFU-988 evidence pack)
landed in `applySchema` / `schemaBackend`, the phases no test pinned. The same phase read
31,948 ms at ~08:32Z and 54,486 ms at 11:44Z three hours apart, so the ceiling below is
DERIVED from the shipped budget — two thirds of EXTENSION_STORE_BOOT_TIMEOUT_MS = 30_000
(packages/cli/src/extension.ts), the same 20_000 family as LIGHT_BOOT_CEILING_MS — and is
NEVER lifted from one observed sample; the spread between those two readings is exactly why.
The breach predicate stays `elapsed > budget` with the phase name as attribution only, and
timing ratios remain forbidden (RUFU-275 boundary, see ## Boundaries in
docs/solutions/performance/taskstore-boot-timeout-large-boards.md).

This case pairs with packages/cli/src/__tests__/extension-boot-refusal-record.test.ts, which
pins the two refusal-record facts measured alongside the breaches: the stage record is a
per-attempt frozen snapshot (byte-identical phase numbers across refusals while elapsed grew
30,164 -> 66,083 -> 309,904 ms), and the phase line can be absent entirely while the breach
is real (connect-only regime out of one process).
*/
const SCHEMA_PHASE_CEILING_MS = 20_000;

interface PhaseMeasurement {
  phase: string;
  ms: number;
  hydratedLogBytes: number;
}

/*
FNXC:TaskStoreLightBootWireTruth 2026-12-20-05:45 (RUFU-1284 Step 2):
TWO matchers, because the file pins two different contracts:
- SELECTS_LOG_COLUMN_QUOTED (/"log"/) is the RUFU-275 projection contract: drizzle qualifies every
  projection column as `"tasks"."log"`, and the census / cold-init / archived-lane pins assert on
  THAT token — "the boot does not hydrate the heavy column through a projection". The raw-SQL boot
  passes name the column BARE (repairDoubleEncodedTaskLogsAsync issues
  `SELECT id, jsonb_typeof(log) AS shape, log::text AS raw FROM project.tasks ...`; the catch-up
  EXISTS predicate interpolates it inside sql`` fragments), which is why a quoted-only matcher
  could never see them.
- SELECTS_LOG_COLUMN (/"log"|\blog\b/i) is the corrected WIRE-TRUTH matcher for those raw-SQL
  passes. The old single matcher made the light-boot absence pin vacuous against exactly the
  passes RUFU-275's doc claimed a light open no longer pays for. Inside statements already
  filtered to project.tasks the only bare `log` word is the column itself (log_recent /
  log_projection_at do not match — `_` is a word char, so no word boundary follows `log`).
*/
const SELECTS_LOG_COLUMN_QUOTED = /"log"/;
const SELECTS_LOG_COLUMN = /"log"|\blog\b/i;

pgDescribe("store-open boot backlog attribution at saneca scale (RUFU-275)", () => {
  it("attributes the open backlog and pins the census read shape", async () => {
  const measurements: PhaseMeasurement[] = [];
  const record = (phase: string, startedAt: number, hydratedLogBytes = 0): void => {
    measurements.push({ phase, ms: Date.now() - startedAt, hydratedLogBytes });
  };

  const harness = await createTaskStoreForTest({ prefix: "rufu275boot", copyFromGolden: true, projectId: PROJECT_ID });
  // Raw admin connection for the bulk seed and marker bookkeeping (test-instance superuser).
  const admin = postgres(harness.testUrl, { max: 2, prepare: false, onnotice: () => {} });

  // Instrumented runtime client: the postgres-js `debug` hook sees every statement string
  // exactly as it goes over the wire, so the log-column proof reads the ISSUED SELECT list.
  const issued: string[] = [];
  let capturing = false;
  const instrumented = postgres(harness.testUrl, {
    max: 4,
    prepare: false,
    connection: { "fusion.project_id": PROJECT_ID },
    onnotice: () => {},
    debug: (_id: unknown, text: unknown) => {
      if (capturing && typeof text === "string") issued.push(text);
    },
  });

  let measuredStore: TaskStore | undefined;
  try {
    // ---- Calibrated seed (server-side generation: no ~40 MB client transfer) ----
    const seedStart = Date.now();
    await admin`
      INSERT INTO project.tasks (id, project_id, title, description, "column", created_at, updated_at, log)
      SELECT
        'RUFU275-' || lpad(g::text, 4, '0'),
        ${PROJECT_ID},
        'Calibrated card ' || g,
        repeat('seed description ', 40),
        (ARRAY['todo','in-progress','in-review','done'])[1 + (g % 4)],
        to_char(timestamptz '2026-08-01T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        to_char(timestamptz '2026-08-01T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        (SELECT jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-08-01T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i)
           FROM generate_series(1, ${LOG_ENTRIES_PER_CARD}::int) i)
      FROM generate_series(1, ${LIVE_CARDS}::int) g
    `;
    await admin`
      UPDATE project.tasks
         SET log = (SELECT jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-08-01T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i)
                      FROM generate_series(1, ${MAX_CARD_ENTRIES}::int) i)
       WHERE id = 'RUFU275-' || lpad(${LIVE_CARDS}::text, 4, '0')
    `;
    // 25 cards sitting in the `archived` column with fat logs. Before RUFU-564 these were the
    // saneca shape the boot paid for: archive reintegration read its live page with slim:false —
    // the FULL row, `log` included — and moved every one of them to done. After RUFU-564 they are
    // archived work on a board that declares an archive lane, so the drain must leave them standing
    // and the boot must not read them at all. The lane's calibre is still what makes the light-boot
    // ceiling mean something, so the fat logs stay.
    const ARCHIVED_LANE = "archived";
    await admin`
      INSERT INTO project.tasks (id, project_id, title, description, "column", created_at, updated_at, log)
      SELECT
        'RUFU275B-' || lpad(g::text, 4, '0'),
        ${PROJECT_ID},
        'Calibrated archived-lane card ' || g,
        repeat('seed description ', 40),
        'archived',
        to_char(timestamptz '2026-07-20T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        to_char(timestamptz '2026-07-20T00:00:00Z' + (g * 60) * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
        (SELECT jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-07-20T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i)
           FROM generate_series(1, ${LOG_ENTRIES_PER_CARD * 2}::int) i)
      FROM generate_series(1, ${LIVE_ARCHIVED_CARDS}::int) g
    `;
    // Cold archive snapshots: build GENUINE entries through the store's own serializer (so
    // reintegration restores them exactly like the field board), then inject the calibrated
    // fat log into each snapshot server-side — completed cards carry the fattest logs.
    const archiveSeedDb = drizzle(admin);
    for (let g = 1; g <= ARCHIVED_CARDS; g++) {
      const created = await harness.store.createTask({ title: `Calibrated archived card ${g}`, description: `repeat-seed ${g}` });
      const entry = await harness.store.taskToArchiveEntry(created, "2026-07-15T00:00:00.000Z");
      await upsertArchivedTask(archiveSeedDb, entry, PROJECT_ID);
    }
    await admin`
      UPDATE archive.archived_tasks
         SET task_json = jsonb_set(
               task_json::jsonb,
               '{log}',
               (SELECT coalesce(jsonb_agg(jsonb_build_object('action', 'tool', 'timestamp', to_char(timestamptz '2026-07-05T00:00:00Z' + i * interval '1 second', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), 'content', repeat('payload-', ${ENTRY_PAYLOAD_REPEAT}::int)) ORDER BY i), '[]'::jsonb)
                  FROM generate_series(1, ${LOG_ENTRIES_PER_CARD * 2}::int) i)
             )::text
       WHERE project_id = ${PROJECT_ID}
    `;
    const seedMs = Date.now() - seedStart;
    // Physically remove the createTask-seeded live originals: the cold snapshot is the fixture's
    // archived card, and reintegration must see the saneca shape (live row absent, snapshot present).
    await admin`DELETE FROM project.tasks WHERE id LIKE 'FN-%'`;

    /*
    FNXC:TaskStoreBootAttribution 2026-09-26-20:42 (RUFU-275 merge):
    Calibre gate: the fixture must reproduce the board's weight or the numbers are meaningless.
    The `archived`-lane count is sampled HERE, before any measurement phase — the calibre of a
    seeded lane belongs with the seed. (The original reason was that phase 5's full `init()` used to
    run archive reintegration and move every `archived`-column card to done, so a post-phase sample
    could only fail. RUFU-564 removed that mutation on a board with an archive lane; the sample
    stays where it is and the lane's survival through init is now asserted below, which is the
    same measurement pointed at the invariant instead of at the seed.)

    FNXC:ForkedProductLine 2026-12-02-11:36 (RUFU-564):
    The sample also proves the fixture seeds a lane this board actually declares, which is what the
    drain gate reads: every built-in board carries the `archived` trait, so this project is the
    lane-BEARING shape and the pass is expected to move nothing.
    */
    const [bytesRow] = await admin`
      SELECT (SELECT sum(octet_length(log::text)) FROM project.tasks) AS live_log_bytes,
             (SELECT count(*) FROM project.tasks) AS live_rows,
             (SELECT count(*) FROM project.tasks WHERE "column" = 'archived') AS archived_lane_rows,
             (SELECT sum(octet_length(task_json)) FROM archive.archived_tasks) AS archived_bytes
    `;
    expect(Number(bytesRow.live_rows)).toBeGreaterThanOrEqual(LIVE_CARDS);
    expect(Number(bytesRow.live_log_bytes)).toBeGreaterThan(25_000_000);
    expect(Number(bytesRow.archived_lane_rows)).toBe(LIVE_ARCHIVED_CARDS);

    // ---- Measurement store: own instrumented layer; the harness store stays idle ----
    const instrumentedDb = drizzle(instrumented);
    const connections = {
      runtime: instrumentedDb,
      migration: instrumentedDb,
      health: instrumentedDb,
      close: async () => {},
      backend: {
        mode: "external",
        runtimeUrl: harness.testUrl,
        migrationUrl: harness.testUrl,
        migrationUrlOverridden: false,
      },
    } as unknown as PostgresConnections;
    measuredStore = new TaskStore(harness.rootDir, undefined, {
      asyncLayer: createAsyncDataLayer(connections, { projectId: PROJECT_ID }),
    });
    const store = measuredStore;

    // ---- Phase equivalents on the same calibrated data (startupMemo off: real reads) ----
    // 1. The census EXACTLY as boot calls it today, wire-captured: the slim projection excludes
    //    `log`, so what derive:true costs is PER-ROW DERIVATION CPU, not bytes.
    capturing = true;
    let t = Date.now();
    const censusOn = await store.listTasks({ slim: true, startupMemo: false });
    record("census.listTasks({slim:true}) [boot shape]", t, censusOn.reduce((s, x) => s + JSON.stringify(x.log ?? []).length, 0));
    const censusOnSql = issued.splice(0);

    // 2. The same census with derivation off — what the Step 2 fix shape removes is the derive pass.
    capturing = true;
    t = Date.now();
    const censusOff = await store.listTasks({ slim: true, derive: false, startupMemo: false });
    record("census.listTasks({slim:true,derive:false}) [fix shape]", t, 0);
    const censusOffSql = issued.splice(0);
    capturing = false;

    // 3. The archive-reintegration cold page — exactly the boot read (page limit 100 cold).
    t = Date.now();
    const coldPage = await listArchivedTaskEntriesPageTolerant(store.asyncLayer!.db, 100, 0, PROJECT_ID);
    record("archive cold page (60×200KB task_json)", t, coldPage.reduce((s, row) => s + (row.entry ? JSON.stringify(row.entry).length : 0), 0));

    // 4. Forced patchnode reconcile (full backlog pass as init runs it).
    t = Date.now();
    await store.reconcilePatchnodeLedger({ force: true });
    record("patchnode.reconcile({force:true})", t);

    // 5. A real cold FULL init (drained marker cleared) with issued-SQL capture. This includes
    //    archive reintegration restoring the eligible cold cards — the mutation cost saneca paid.
    const markerClear = async (): Promise<void> => {
      await store.asyncLayer!.db.execute(
        dsql`DELETE FROM public.${dsql.identifier(MIGRATION_BOOKKEEPING_TABLE)} WHERE version = ${LEGACY_ADOPTION_DRAINED_MARKER}`,
      );
    };
    const markerPresent = async (): Promise<boolean> => {
      const rows = (await store.asyncLayer!.db.execute(
        dsql`SELECT version FROM public.${dsql.identifier(MIGRATION_BOOKKEEPING_TABLE)} WHERE version = ${LEGACY_ADOPTION_DRAINED_MARKER}`,
      )) as unknown as unknown[];
      return rows.length > 0;
    };
    await markerClear();
    expect(await markerPresent()).toBe(false);
    issued.length = 0;
    capturing = true;
    t = Date.now();
    await store.init();
    record("init() full cold (incl. archive restore)", t);
    capturing = false;

    // 6. Second open: the drained marker must short-circuit the adoption census.
    expect(await markerPresent()).toBe(true);
    const warmStore = new TaskStore(harness.rootDir, undefined, {
      asyncLayer: createAsyncDataLayer(connections, { projectId: PROJECT_ID }),
    });
    t = Date.now();
    await warmStore.init();
    record("init() second open (drained marker)", t);
    await warmStore.close();

    // ---- The Step 1 attribution numbers ----
    const report = measurements
      .map((m) => `  ${m.phase}: ${m.ms} ms (hydrated payload ${m.hydratedLogBytes.toLocaleString()} bytes)`)
      .join("\n");
    // eslint-disable-next-line no-console
    console.log(
      `\nRUFU-275 boot attribution — board: ${LIVE_CARDS} live cards ≈${(Number(bytesRow.live_log_bytes) / 1e6).toFixed(1)} MB inline log + ${ARCHIVED_CARDS} archived ≈${(Number(bytesRow.archived_bytes) / 1e6).toFixed(1)} MB task_json (seed ${seedMs} ms)\n${report}\n`,
    );

    // ---- Structural invariants (never timing ratios, which flake) ----
    // The fix-shape census returns the SAME row set (adoption consumes ids/status/column only)…
    expect(new Set(censusOff.map((task) => task.id))).toEqual(new Set(censusOn.map((task) => task.id)));
    expect(censusOn.length).toBeGreaterThanOrEqual(LIVE_CARDS);
    /*
    FNXC:TaskStoreBootAttribution 2026-09-26-19:24 (Step 1, premise corrected by measurement):
    The hydrated census rows carry almost no log bytes in EITHER shape — the slim row mapper
    restores `log` to `[]` — so the hydrated shape cannot distinguish the two census reads. The
    wire capture below is what does (see wire proof 1). The archive-reintegration phase is the
    other byte source: its live-column page reads `slim:false` (the full row, `log` included) and
    its cold page parses every archived `task_json` whole, which the light boot skips.
    */
    expect(censusOn.reduce((s, task) => s + (task.log?.length ?? 0), 0)).toBeLessThan(100_000);
    expect(censusOff.reduce((s, task) => s + (task.log?.length ?? 0), 0)).toBe(0);
    // Calibre via SQL (rows are slim-hydrated, so the fat column is measured where it lives).
    const [maxCardRow] = await admin`
      SELECT octet_length(log::text) AS log_bytes FROM project.tasks WHERE id = 'RUFU275-0310'
    `;
    expect(Number(maxCardRow.log_bytes)).toBeGreaterThan(1_500_000);
    /*
    FNXC:TaskStoreBootAttribution 2026-09-26-20:42 (RUFU-275 merge):
    The sentinel-lane calibre assertion moved up to the seed gate above. Here the lane is already
    drained by phase 5's full init (archive reintegration moved those cards to done) — which is
    exactly the boot work RUFU-275's light boot skips, so re-reading the lane at this point
    measures the pass's mutation, not the seed.
    */

    /*
    FNXC:TaskStoreBootAttribution 2026-09-26-20:42 (RUFU-275 merge):
    Wire proof 1 pinned `derive: false` as the ONLY log-free census shape. That was true in
    September 2026: `slim: true` did not keep `log` off the wire, so the derive-on SELECT enumerated
    every task column including `"log"` and only the derive-off fix shape yielded a log-free read.

    FNXC:StaleTestRepair 2026-11-19-01:18 (RUFU-634):
    The subject of that direction is gone. RUFU-615 tranche 5 (f55fa4507c, "make slim board reads
    omit the log column they discard") deleted the `slim` veto — `effectiveExcludeLog =
    excludeLog === true || slim` in `packages/core/src/task-store/reads.ts` — so `slim: true` reaches
    the SELECT without the column regardless of what `derive` says. Both census shapes are now
    log-free, so the wire capture no longer distinguishes them and both pins read `false`. What
    remains load-bearing here is the RUFU-275 intent restated against the shipped reader: no boot
    census shape pays to ship a column the slim mapper discards. The positive pin moved to where the
    column is still pulled (wire proof 2, cold init, `slim: false`) and the caller-side decision stays
    pinned by `packages/engine/src/__tests__/board-read-shape-guard.test.ts`, which asserts
    `excludeLog: true` on switched callers and its ABSENCE on the retaining caller. Measured
    deterministically red on the pg lane (2 runs, same assertion) with a docs-only diff, i.e. red at
    the base commit and not caused by the change this card ships.
    */
    const tasksSelectsFrom = (statements: string[]) => statements.filter(
      (statement) => /^\s*SELECT/i.test(statement) && /FROM\s+"?project"?\."?tasks"?/i.test(statement),
    );
    const censusTasksSelects = tasksSelectsFrom(censusOnSql);
    expect(censusTasksSelects.length).toBeGreaterThan(0);
    expect(censusTasksSelects.some((statement) => SELECTS_LOG_COLUMN_QUOTED.test(statement))).toBe(false);
    const censusOffTasksSelects = tasksSelectsFrom(censusOffSql);
    expect(censusOffTasksSelects.length).toBeGreaterThan(0);
    expect(censusOffTasksSelects.some((statement) => SELECTS_LOG_COLUMN_QUOTED.test(statement))).toBe(false);

    // Wire proof 2: cold init does NOT name `log` any more, and the positive control below is what
    // keeps that claim honest rather than vacuous.
    const coldInitTasksSelects = issued.filter(
      (statement) => /^\s*SELECT/i.test(statement) && /FROM\s+"?project"?\."?tasks"?/i.test(statement),
    );
    expect(coldInitTasksSelects.length).toBeGreaterThan(0);
    /*
    FNXC:TaskStoreBootAttribution 2026-09-26-19:24 (Step 1 baseline, reversed by RUFU-564):
    A FULL cold init used to name `log`, because the archive-reintegration live page read the whole
    archived lane to drain it, and the pin claimed that was TRUE by design. The design it described
    was the fork's: with `archived` restored as a lifecycle role, that same page read would empty the
    Archived lane into Done on the next boot, so the pass now resolves the vocabulary first and
    returns before issuing any task read when the board declares an archive lane. The column is gone
    from the full boot for the same reason it was never supposed to be on the light one.

    POSITIVE CONTROL (the reason this file keeps a wire capture at all): the note above this block
    records that an unsatisfiable positive pin made both negative pins vacuously true, so an
    absence claim here ships paired with a read that provably DOES pull the column — the exact
    full-row archived-lane read the boot no longer performs. It also measures Invariant 1 at
    saneca scale: after a full cold init the lane still holds every card it was seeded with.
    */
    /*
    FNXC:TaskStoreLightBootWireTruth 2026-12-20-05:45 (RUFU-1284 Step 2):
    This pin asserts on SELECTS_LOG_COLUMN_QUOTED — the projection contract. It is deliberately
    NOT widened to the corrected matcher: the raw-SQL repair scan names the column bare on every
    init (full and light) and can never satisfy an absence pin, so widening would silently change
    what the pin guards. The scan's server-side shape scan does not hydrate the column into the
    store, which is the contract this pin actually guards.
    */
    expect(coldInitTasksSelects.some((statement) => SELECTS_LOG_COLUMN_QUOTED.test(statement))).toBe(false);

    issued.length = 0;
    capturing = true;
    const archivedLaneRows = await store.listTasks({
      column: ARCHIVED_LANE,
      includeArchived: false,
      includeDeleted: false,
      slim: false,
      startupMemo: false,
    });
    const archivedLaneSql = issued.splice(0);
    capturing = false;
    expect(archivedLaneRows).toHaveLength(LIVE_ARCHIVED_CARDS);
    expect(archivedLaneSql.some((statement) => SELECTS_LOG_COLUMN_QUOTED.test(statement))).toBe(true);

    // 7. Light boot (the shipped RUFU-275 fix shape) on the same board, wire-captured.
    const lightStore = new TaskStore(harness.rootDir, undefined, {
      asyncLayer: createAsyncDataLayer(connections, { projectId: PROJECT_ID }),
    });
    issued.length = 0;
    capturing = true;
    t = Date.now();
    await lightStore.init({ skipArchiveReintegration: true, skipPatchnodeReconcile: true, skipTaskLogCatchUp: true });
    record("init() light boot [fix shape]", t);
    capturing = false;
    const lightMs = measurements[measurements.length - 1]!.ms;
    await lightStore.close();

    /*
    FNXC:TaskStoreLightBoot 2026-09-26-19:31 (RUFU-275 Step 2):
    The light boot's wire contract: no tasks SELECT issued during a light init names the heavy
    `log` column — the archive live page (the only boot read that enumerated it) never runs.
    Plus the absolute budget ceiling: saneca crossed the shipped 30 s extension timeout; a board
    of this calibre must light-boot far inside it on any hardware (measured single-digit ms on
    warm-marker state here). No timing RATIOS — ratios flake; ceilings only.

    FNXC:TaskStoreLightBootWireTruth 2026-12-20-05:45 (RUFU-1284 Step 2, correction):
    That contract held for the archive live page but not for the whole boot: the raw-SQL
    repairDoubleEncodedTaskLogsAsync scan names the heavy column BARE and runs on every open,
    light flags or not — the absence pin below could never have seen it (quoted-only matcher).
    RUFU-1284 Step 2 measured this at board calibre; Step 3 defers the measured dominant pass
    (the task-log catch-up) on the transient path, which this light boot now passes.
    */
    const lightTasksSelects = issued.filter(
      (statement) => /^\s*SELECT/i.test(statement) && /FROM\s+"?project"?\."?tasks"?/i.test(statement),
    );
    /*
    FNXC:TaskStoreLightBootWireTruth 2026-12-20-06:10 (RUFU-1284 Step 3, POST-FIX TRUTH):
    The light boot now passes skipTaskLogCatchUp, so the catch-up's raw statement
    (jsonb_array_elements over the legacy log) is ABSENT from the capture — the deferral the
    Step 2 wire-truth arm demanded. The shape-repair scan's jsonb_typeof(log) statement stays
    PRESENT by design: it measured 7% at calibre (not dominant) and its own contract makes it a
    read-correctness guard (a poisoned row throws project-wide reads), so it is not deferred.
    The corrected matcher therefore still sees the heavy column through the repair scan — the
    light boot touches the column only through that server-side scan, never through a drizzle
    projection or the catch-up.
    */
    expect(lightTasksSelects.some((statement) => SELECTS_LOG_COLUMN.test(statement))).toBe(true);
    expect(lightTasksSelects.some((statement) => /jsonb_typeof\(log\)/.test(statement))).toBe(true);
    expect(lightTasksSelects.some((statement) => /jsonb_array_elements/.test(statement))).toBe(false);
    expect(lightMs).toBeLessThan(LIGHT_BOOT_CEILING_MS);

    // Sanity: the measurement phases all ran (the report above is the deliverable).
    expect(measurements.length).toBe(7);
  } finally {
    capturing = false;
    if (measuredStore) await measuredStore.close().catch(() => {});
    await instrumented.end({ timeout: 2 }).catch(() => {});
    await admin.end({ timeout: 2 }).catch(() => {});
    await harness.teardown();
  }
}, 240_000);

  it("pins absolute per-phase ceilings on the extension boot path (RUFU-1398)", async () => {
    /*
    FNXC:ExtensionBootPhaseCeilings 2026-12-15-08:00:
    Warm verification shape: the harness's own store.init() has already applied the schema
    baseline and installed the bookkeeping markers, so the factory boot below exercises the
    warm idempotent verification path — the first-boot full-migration path is out of scope
    for this pin. The backend is resolved through env (external DATABASE_URL), matching the
    fn-extension boot shape that blew its 30 s budget in the field.
    */
    const harness = await createTaskStoreForTest({ prefix: "rufu1398extboot", copyFromGolden: true });
    const stages: BootStage[] = [];
    let boot: Awaited<ReturnType<typeof createTaskStoreForBackend>> | undefined;
    try {
      boot = await createTaskStoreForBackend({
        rootDir: harness.rootDir,
        env: { ...process.env, DATABASE_URL: harness.testUrl },
        onBootStage: (stage) => { stages.push(stage); },
        skipArchiveReintegrationOnInit: true,
        skipPatchnodeReconcileOnInit: true,
      });
      expect(boot.taskStore).toBeTruthy();

      const terminalMs = (phase: string): number => {
        const row = [...stages].reverse().find((stage) => stage.state !== "started" && stage.phase === phase);
        expect(row, `boot emitted no terminal ${phase} stage row`).toBeTruthy();
        return row!.durationMs;
      };
      const applySchemaMs = terminalMs("applySchema");
      const schemaBackendMs = terminalMs("schemaBackend");

      /*
      FNXC:ExtensionBootPhaseCeilings 2026-12-15-08:00:
      Absolute, budget-derived ceilings. The break predicate is `elapsed > budget`; the phase
      name in the assertion message is attribution only. No ratio assertions between phases
      or across runs (RUFU-275 boundary).
      */
      expect(
        applySchemaMs,
        `applySchema phase breached the budget-derived ceiling (SCHEMA_PHASE_CEILING_MS = ${SCHEMA_PHASE_CEILING_MS} of the 30000ms boot budget)`,
      ).toBeLessThanOrEqual(SCHEMA_PHASE_CEILING_MS);
      expect(
        schemaBackendMs,
        `schemaBackend phase breached the budget-derived ceiling (SCHEMA_PHASE_CEILING_MS = ${SCHEMA_PHASE_CEILING_MS} of the 30000ms boot budget)`,
      ).toBeLessThanOrEqual(SCHEMA_PHASE_CEILING_MS);
    } finally {
      await boot?.shutdown().catch(() => {});
      await harness.teardown();
    }
  }, 240_000);
});
