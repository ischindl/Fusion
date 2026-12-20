/*
FNXC:TaskStoreConstructWindowAttribution 2026-12-20-05:50 (RUFU-1284 Step 2):
Calibrated measurement lane for the construct-window question: what does a LIGHT store open do,
pass by pass, at board calibre — and does running N opens at once make each one slower?

This file complements boot-backlog-attribution.pg.test.ts (RUFU-275), whose light-boot wire proof
used a matcher that could not see the raw-SQL passes and whose seed never carried the
task_log_backfill_marker, so the catch-up pass returned early and was never observed. This lane
seeds the FIELDED shape: the backfill marker present, the side table mirrored, every legacy entry
newer than the mark — the shape the 2026-12-11/12-12 prod sightings ran in
(examinedTaskCount=200 in the field log line).

Arms, all on one seeded board at the RUFU-275 calibre (310 live cards ≈26 MB inline log, one
1.9 MB card, 25 archived-lane cards, 60 cold archive snapshots):
  (a) BEFORE shape — the two shipped RUFU-275 light flags, pre-deferral: per-pass attribution
      plus wire capture, recording what the Step 3 deferral removed;
  (a2) AFTER shape — the transient seam (all three flags, Step 3 landed): the deferred catch-up
      pass never reports and its raw statement is absent from the wire; the shape-repair scan
      (measured 7%, a read-correctness guard — deliberately NOT deferred) stays present; the
      open drops by a named floor tied to the deferred pass's own measured cost;
  (b) concentration — median of isolated transient opens versus N concurrent transient opens
      of the same board (what N one-shot fn processes do to one database);
  (owner) a default open re-runs the deferred pass (the named owner: long-lived host opens)
      and the deferred pass's rows stay correct through the merged read view;
  (d) abandonment — an open whose gate flips mid-flight (Step 4): the correctness passes still
      run, the backlog passes past the abandon point never start (absent from the pass report and
      the wire capture), the store still reaches a usable state, and the open costs less by a
      named floor — the abandoned boot stops adding load instead of running the full backlog;
  (wire truth) the corrected log-column matcher (quoted OR bare) plus the raw statement
      patterns, before and after the deferral.

The pre-Step-3 numbers (catch-up 76% of a 151 ms light open; isolated 217 ms vs 4-concurrent
538 ms, 2.48x) are recorded in docs/solutions/performance/taskstore-construct-window-attribution.md;
this lane re-measures the after shape on every run.

Deliberately a performance fixture: pgDescribe lane, full-suite only, never the merge gate.
Timing RATIOS are reported, not asserted (RUFU-275 boundary); the only timing assertion is a loose
sanity floor that concentration never makes an open cheaper.
*/
import { expect, it } from "vitest";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { TaskStore } from "../../store.js";
import { upsertArchivedTask } from "../../async-stores/async-archive-db.js";
import { createAsyncDataLayer } from "../../postgres/data-layer.js";
import type { PostgresConnections } from "../../postgres/connection.js";
import { catchUpLegacyTaskLogEntries, readTaskLogEntries, TASK_LOG_CATCH_UP_TASK_LIMIT } from "../../task-store/task-log-entries.js";
import { createTaskStoreForTest, pgDescribe } from "../../__test-utils__/pg-test-harness.js";

const PROJECT_ID = "rufu1284win";
const LIVE_CARDS = 310;
const LIVE_ARCHIVED_CARDS = 25;
const ARCHIVED_CARDS = 60;
const LOG_ENTRIES_PER_CARD = 40;
const ENTRY_PAYLOAD_REPEAT = 256; // ≈2,124 B per rendered log entry (RUFU-275 wire measurement)
const MAX_CARD_ENTRIES = 900; // ≈1.91 MB — the saneca largest-card case

/*
FNXC:TaskStoreLightBootWireTruth 2026-12-20-05:50 (RUFU-1284 Step 2):
The corrected log-column matcher — quoted drizzle token OR bare raw-SQL word. See the matching
FNXC block in boot-backlog-attribution.pg.test.ts for why the quoted-only matcher was vacuous.
*/
const SELECTS_LOG_COLUMN = /"log"|\blog\b/i;

/** Light-boot flags exactly as the extension seam passed them before Step 3 (two shipped flags). */
const LIGHT_INIT = { skipArchiveReintegration: true, skipPatchnodeReconcile: true } as const;
/**
 * The transient seam shape AFTER Step 3: the two shipped flags plus the deferred catch-up.
 * This is what packages/cli/src/extension.ts startStoreBoot now passes to the factory.
 */
const TRANSIENT_INIT = { ...LIGHT_INIT, skipTaskLogCatchUp: true } as const;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

pgDescribe("store-open construct window at board calibre: per-pass cost and concentration (RUFU-1284)", () => {
  it("attributes every light-open pass, measures concentration, and pins the post-deferral wire truth (catch-up absent, repair scan present)", async () => {
    const harness = await createTaskStoreForTest({ prefix: "rufu1284win", copyFromGolden: true, projectId: PROJECT_ID });
    const admin = postgres(harness.testUrl, { max: 2, prepare: false, onnotice: () => {} });

    const makeStore = (capture?: { issued: string[]; capturing: { value: boolean } }) => {
      const client = postgres(harness.testUrl, {
        max: 4,
        prepare: false,
        connection: { "fusion.project_id": PROJECT_ID },
        onnotice: () => {},
        debug: capture
          ? (_id: unknown, text: unknown) => {
              if (capture.capturing.value && typeof text === "string") capture.issued.push(text);
            }
          : undefined,
      });
      const db = drizzle(client);
      const connections = {
        runtime: db,
        migration: db,
        health: db,
        close: async () => { await client.end({ timeout: 2 }).catch(() => undefined); },
        backend: {
          mode: "external",
          runtimeUrl: harness.testUrl,
          migrationUrl: harness.testUrl,
          migrationUrlOverridden: false,
        },
      } as unknown as PostgresConnections;
      const store = new TaskStore(harness.rootDir, undefined, {
        asyncLayer: createAsyncDataLayer(connections, { projectId: PROJECT_ID }),
      });
      return { store, connections, client };
    };

    const stores: Array<{ connections: PostgresConnections }> = [];
    try {
      // ---- Calibrated seed (same calibre as boot-backlog-attribution.pg.test.ts) ----
      const seedStart = Date.now();
      await admin`
        INSERT INTO project.tasks (id, project_id, title, description, "column", created_at, updated_at, log)
        SELECT
          'RUFU1284W-' || lpad(g::text, 4, '0'),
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
         WHERE id = 'RUFU1284W-' || lpad(${LIVE_CARDS}::text, 4, '0')
      `;
      await admin`
        INSERT INTO project.tasks (id, project_id, title, description, "column", created_at, updated_at, log)
        SELECT
          'RUFU1284WB-' || lpad(g::text, 4, '0'),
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
      await admin`DELETE FROM project.tasks WHERE id LIKE 'FN-%'`;

      /*
      FNXC:TaskStoreConstructWindowAttribution 2026-12-20-05:50 (RUFU-1284 Step 2):
      The FIELDED shape the RUFU-275 fixture never seeded: the task_log_backfill_marker row
      (migration 0093's witness — "no mark means no backfill ran") present with a mark OLDER than
      every seeded entry, and the side table mirrored from the legacy arrays exactly as the
      backfill would have copied them. The boot catch-up therefore runs its full fielded pass on
      every open: the EXISTS candidate scan plus the per-candidate loop, capped at
      TASK_LOG_CATCH_UP_TASK_LIMIT.
      */
      await admin`
        INSERT INTO project.task_log_backfill_marker (project_id, backfilled_at, copied_entry_count)
        VALUES (${PROJECT_ID}, '2026-07-01T00:00:00.000Z', 0)
      `;
      await admin`
        INSERT INTO project.task_log_entries (project_id, task_id, action, timestamp)
        SELECT t.project_id, t.id, e->>'action', e->>'timestamp'
          FROM project.tasks t, jsonb_array_elements(t.log) AS e
         WHERE t.project_id = ${PROJECT_ID}
      `;

      // Calibre gate: the fixture must reproduce the board's weight or the numbers are meaningless.
      const [bytesRow] = await admin`
        SELECT (SELECT sum(octet_length(log::text)) FROM project.tasks) AS live_log_bytes,
               (SELECT count(*) FROM project.tasks) AS live_rows,
               (SELECT count(*) FROM project.tasks WHERE "column" = 'archived') AS archived_lane_rows,
               (SELECT count(*) FROM project.task_log_entries) AS side_rows
      `;
      expect(Number(bytesRow.live_rows)).toBeGreaterThanOrEqual(LIVE_CARDS + LIVE_ARCHIVED_CARDS);
      expect(Number(bytesRow.live_log_bytes)).toBeGreaterThan(25_000_000);
      expect(Number(bytesRow.archived_lane_rows)).toBe(LIVE_ARCHIVED_CARDS);
      expect(Number(bytesRow.side_rows)).toBeGreaterThan(10_000);
      const seedMs = Date.now() - seedStart;

      // ---- Arm (a) BEFORE shape: the two shipped RUFU-275 light flags (pre-deferral) ----
      // Records what the Step 3 deferral removed: the catch-up pass and its raw statement.
      const beforeCapture = { issued: [] as string[], capturing: { value: true } };
      const before = makeStore(beforeCapture);
      stores.push(before);
      const beforePasses: Array<{ pass: string; ms: number }> = [];
      const beforeStart = Date.now();
      await before.store.init({
        ...LIGHT_INIT,
        onInitPass: (pass, ms) => beforePasses.push({ pass, ms }),
      });
      const beforeMs = Date.now() - beforeStart;
      beforeCapture.capturing.value = false;
      const beforeSql = beforeCapture.issued.splice(0);
      const beforePassMap = new Map(beforePasses.map((p) => [p.pass, p.ms]));
      // Every pass this shape runs reports; the light-boot-skipped passes must NOT report.
      for (const expected of [
        "init:async-allocator-reconcile",
        "init:task-log-shape-repair",
        "init:legacy-adoption",
        "init:task-log-catch-up",
      ]) {
        expect(beforePassMap.has(expected), `before-shape open never reported pass ${expected}`).toBe(true);
      }
      for (const skipped of [
        "init:chat-in-flight-sweep",
        "init:archive-reintegration",
        "init:patchnode-reconcile",
      ]) {
        expect(beforePassMap.has(skipped), `light-boot-skipped pass ${skipped} reported as run`).toBe(false);
      }
      const beforeCatchUpMs = beforePassMap.get("init:task-log-catch-up") ?? 0;
      const tasksSelectsOf = (statements: string[]) => statements.filter(
        (statement) => /^\s*SELECT/i.test(statement) && /FROM\s+"?project"?\."?tasks"?/i.test(statement),
      );
      const beforeTasksSelects = tasksSelectsOf(beforeSql);
      expect(beforeTasksSelects.length).toBeGreaterThan(0);
      // PRE-DEFERRAL TRUTH: this shape still issues the catch-up's raw statement.
      expect(beforeTasksSelects.some((statement) => /jsonb_array_elements/.test(statement))).toBe(true);
      expect(beforeTasksSelects.some((statement) => /jsonb_typeof\(log\)/.test(statement))).toBe(true);

      // ---- Arm (a2) AFTER shape: the transient seam (all three flags, Step 3 landed) ----
      const afterCapture = { issued: [] as string[], capturing: { value: true } };
      const after = makeStore(afterCapture);
      stores.push(after);
      const afterPasses: Array<{ pass: string; ms: number }> = [];
      const afterStart = Date.now();
      await after.store.init({
        ...TRANSIENT_INIT,
        onInitPass: (pass, ms) => afterPasses.push({ pass, ms }),
      });
      const afterMs = Date.now() - afterStart;
      afterCapture.capturing.value = false;
      const afterSql = afterCapture.issued.splice(0);
      const afterPassMap = new Map(afterPasses.map((p) => [p.pass, p.ms]));
      // The deferred pass never reports; every pass the transient open still runs does.
      expect(afterPassMap.has("init:task-log-catch-up")).toBe(false);
      for (const expected of [
        "init:async-allocator-reconcile",
        "init:task-log-shape-repair",
        "init:legacy-adoption",
      ]) {
        expect(afterPassMap.has(expected), `transient open never reported pass ${expected}`).toBe(true);
      }
      // Wire truth after the deferral: the catch-up statement is ABSENT; the shape-repair scan
      // (measured 7%, read-correctness guard — deliberately NOT deferred) stays PRESENT.
      const afterTasksSelects = tasksSelectsOf(afterSql);
      expect(afterTasksSelects.length).toBeGreaterThan(0);
      expect(afterTasksSelects.some((statement) => /jsonb_array_elements/.test(statement))).toBe(false);
      expect(afterTasksSelects.some((statement) => /jsonb_typeof\(log\)/.test(statement))).toBe(true);
      /* The corrected matcher still sees the heavy column through the repair scan — the
         transient open touches the column only through that server-side scan. */
      expect(afterTasksSelects.some((statement) => SELECTS_LOG_COLUMN.test(statement))).toBe(true);
      /* Named floor, not "faster": the transient open dropped by at least half the deferred
         pass's own measured cost on this same board, back to back. */
      expect(afterMs).toBeLessThanOrEqual(beforeMs - beforeCatchUpMs * 0.5);

      // The at-cap candidate-set finding, measured directly: the catch-up never shrinks below the
      // cap while every legacy entry is newer than the mark (the field's examinedTaskCount=200).
      const catchUpAgain = await catchUpLegacyTaskLogEntries(after.store.getAsyncLayer()!);
      expect(catchUpAgain.examinedTaskCount).toBe(TASK_LOG_CATCH_UP_TASK_LIMIT);
      const catchUpThird = await catchUpLegacyTaskLogEntries(after.store.getAsyncLayer()!);
      expect(catchUpThird.examinedTaskCount).toBe(TASK_LOG_CATCH_UP_TASK_LIMIT);

      // ---- Arm (b): concentration on the AFTER (transient) shape ----
      const isolatedMs: number[] = [];
      for (let rep = 0; rep < 3; rep++) {
        const iso = makeStore();
        stores.push(iso);
        const t0 = Date.now();
        await iso.store.init({ ...TRANSIENT_INIT });
        isolatedMs.push(Date.now() - t0);
      }
      const CONCURRENT_N = 4;
      const concurrentMs: number[] = [];
      for (let round = 0; round < 2; round++) {
        const batch = Array.from({ length: CONCURRENT_N }, () => {
          const c = makeStore();
          stores.push(c);
          return c;
        });
        await Promise.all(batch.map(async (c) => {
          const t0 = Date.now();
          await c.store.init({ ...TRANSIENT_INIT });
          concurrentMs.push(Date.now() - t0);
        }));
      }
      const isolatedMedian = median(isolatedMs);
      const concurrentMedian = median(concurrentMs);

      // ---- Arm (d): abandonment — the open stops STARTING backlog passes mid-flight ----
      // Deterministic: the gate flips inside the onInitPass hook (which fires at each pass's end),
      // so no timer race decides which side of the abandon point a pass lands on. Node cannot
      // cancel the running statement; the gate only refuses to START the passes not yet begun.
      let abandoned = false;
      const abCapture = { issued: [] as string[], capturing: { value: true } };
      const ab = makeStore(abCapture);
      stores.push(ab);
      const abPasses: Array<{ pass: string; ms: number }> = [];
      const abStart = Date.now();
      await ab.store.init({
        ...LIGHT_INIT, // the two shipped flags: the catch-up still runs unless the gate stops it
        canStartInitPass: () => !abandoned,
        onInitPass: (pass, ms) => {
          abPasses.push({ pass, ms });
          if (pass === "init:async-allocator-reconcile") abandoned = true; // abandon mid-flight
        },
      });
      const abMs = Date.now() - abStart;
      abCapture.capturing.value = false;
      const abSql = abCapture.issued.splice(0);
      const abPassMap = new Map(abPasses.map((p) => [p.pass, p.ms]));
      // The correctness passes ran (never gated); the backlog passes past the abandon point did not.
      expect(abPassMap.has("init:async-allocator-reconcile")).toBe(true);
      expect(abPassMap.has("init:task-log-shape-repair")).toBe(true);
      expect(abPassMap.has("init:legacy-adoption")).toBe(false);
      expect(abPassMap.has("init:task-log-catch-up")).toBe(false);
      // Wire truth: the catch-up's raw statement was never issued by the abandoned open.
      const abTasksSelects = tasksSelectsOf(abSql);
      expect(abTasksSelects.some((statement) => /jsonb_array_elements/.test(statement))).toBe(false);
      // The abandoned open still reached a usable state (reads work on the cached store).
      const abEntries = await readTaskLogEntries(ab.store.getAsyncLayer()!.db, PROJECT_ID, "RUFU1284W-0001");
      expect(abEntries.length).toBe(LOG_ENTRIES_PER_CARD);
      /* Named floor: the abandoned open stopped adding the gated passes' load — it cost at least
         half the catch-up's measured cost less than the un-abandoned before-shape open. */
      expect(abMs).toBeLessThanOrEqual(beforeMs - beforeCatchUpMs * 0.5);

      // ---- Owner arm (runs LAST: a default open re-integrates the cold archive) ----
      // The deferred pass's owner: a long-lived host open runs initImpl with default flags and
      // re-runs the catch-up; the deferred pass's rows stay correct through the merged read view.
      const owner = makeStore();
      stores.push(owner);
      const ownerPasses: Array<{ pass: string; ms: number }> = [];
      await owner.store.init({ onInitPass: (pass, ms) => ownerPasses.push({ pass, ms }) });
      expect(ownerPasses.some((p) => p.pass === "init:task-log-catch-up")).toBe(true);
      const candidateEntries = await readTaskLogEntries(
        owner.store.getAsyncLayer()!.db,
        PROJECT_ID,
        "RUFU1284W-0001",
      );
      expect(candidateEntries.length).toBe(LOG_ENTRIES_PER_CARD);

      // ---- The report (the deliverable numbers; the doc quotes them) ----
      // eslint-disable-next-line no-console
      console.log(
        `\nRUFU-1284 construct-window attribution — board: ${LIVE_CARDS} live + ${LIVE_ARCHIVED_CARDS} archived-lane ` +
        `cards ≈${(Number(bytesRow.live_log_bytes) / 1e6).toFixed(1)} MB inline log, side table ${Number(bytesRow.side_rows)} rows (seed ${seedMs} ms)\n` +
        `  arm (a) BEFORE (two flags) total: ${beforeMs} ms; per-pass: ${beforePasses.map((p) => `${p.pass}=${p.ms}ms`).join(" ")}\n` +
        `  arm (a2) AFTER (transient, three flags) total: ${afterMs} ms; per-pass: ${afterPasses.map((p) => `${p.pass}=${p.ms}ms`).join(" ")}\n` +
        `  arm (b) AFTER isolated median: ${isolatedMedian} ms (${isolatedMs.join(", ")}); ` +
        `concurrent median (${CONCURRENT_N} at a time): ${concurrentMedian} ms (${concurrentMs.join(", ")}); ratio ${(concurrentMedian / Math.max(1, isolatedMedian)).toFixed(2)}x\n` +
        `  wire truth BEFORE: ${beforeTasksSelects.filter((s) => /jsonb_array_elements/.test(s)).length} jsonb_array_elements, ` +
        `${beforeTasksSelects.filter((s) => /jsonb_typeof\(log\)/.test(s)).length} jsonb_typeof(log)\n` +
        `  wire truth AFTER: ${afterTasksSelects.filter((s) => /jsonb_array_elements/.test(s)).length} jsonb_array_elements, ` +
        `${afterTasksSelects.filter((s) => /jsonb_typeof\(log\)/.test(s)).length} jsonb_typeof(log)\n` +
        `  arm (d) ABANDONED mid-flight total: ${abMs} ms; per-pass: ${abPasses.map((p) => `${p.pass}=${p.ms}ms`).join(" ")}\n`,
      );

      /* Sanity floor, never a ratio assertion (RUFU-275 boundary): concentration must not make an
         open CHEAPER. The measured ratio itself is reported above and quoted in the attribution
         doc; only this loose floor is asserted so the fixture cannot flake on a quiet host. */
      expect(concurrentMedian).toBeGreaterThanOrEqual(isolatedMedian * 0.5);
    } finally {
      for (const s of stores) await s.connections.close().catch(() => undefined);
      await admin.end({ timeout: 2 }).catch(() => undefined);
      await harness.teardown();
    }
  }, 300_000);
});
