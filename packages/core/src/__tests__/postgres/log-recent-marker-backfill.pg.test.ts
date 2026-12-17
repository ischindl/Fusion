/*
FNXC:TaskLogProjections 2026-12-16-20:20 (RUFU-635):
The migration-0105 backfill proof the card requires:

  1. THE ENVELOPE AFTER BACKFILL EQUALS THE ENVELOPE COMPUTED AT WRITE TIME — for the ROW author that is
     `deriveTaskLogProjections(tasks.log)` (the compound-write seam's own derivation over the frozen
     `log` value), and for the ROLLUP author it is `deriveTaskLogProjections(mergeTaskLogViews(legacy,
     side))` (the append seam's derivation over the merged view). The migration recomputes the row
     author wholesale through the SQL twin and the rollup author's v2 signals from the merged candidate
     set; this file proves both land on the TypeScript write seam's answer.
  2. A SECOND RUN IS A NO-OP (the `v <> '2'` filter excludes upgraded envelopes).
  3. A NON-ARRAY LOG VALUE YIELDS A DEFINED ENVELOPE RATHER THAN A CRASH (the derivation answers a
     non-array with the defined empty envelope, which is what the write seam produces for it).
  4. EVERY OLD-VERSION ENVELOPE IS UPGRADED OR ANSWERED AS UNKNOWN — a v1 envelope on a row the
     migration deliberately does not touch (no `log` value at all) still parses as absent, so readers
     answer "signal unknown", never "no marker".
  5. THE TASK ROW STAYS BYTE-IDENTICAL FOR EVERY NON-PROJECTED FIELD (a full-row snapshot around the
     migration, minus `log_recent` and `timing_total_ms` — the two columns this migration owns).

The migration never stamps a witness (`tasks.log_projection_at`, `task_log_rollup.computed_at`): the
pick rule's winner is a pre-existing fact of each card, and the migration upgrades envelopes, not
precedence. That invariant is asserted here too — a witness moved by the migration would be a badge
moving on an unrelated card.
*/
import { expect, it, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import {
  deriveTaskLogProjections,
  parseTaskLogRecent,
  type TaskLogRecentEnvelope,
} from "../../task-store/task-log-projections.js";
import { mergeTaskLogViews, readTaskLogMarkerSignals, taskLogProjectId } from "../../task-store/task-log-entries.js";
import type { TaskLogEntry } from "../../types.js";

const pgTest = pgDescribe;

/** The shipped migration file, so the backfill test executes the real statement. */
const BACKFILL_MIGRATION = fileURLToPath(new URL(
  "../../postgres/migrations/0105_rufu_635_log_recent_marker_signals.sql", import.meta.url,
));

const MINUTE = 60_000;
const NOW = Date.parse("2026-12-16T12:00:00.000Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function entry(msAgo: number, action: string, outcome = ""): TaskLogEntry {
  return { timestamp: iso(msAgo), action, outcome };
}

/** The v2 keys the migration adds; stripping them yields a faithful v1-shaped envelope. */
const V2_KEYS = [
  "surfacingPausedTodoCode", "surfacingPausedTodoAt",
  "surfacingPausedReviewCode", "surfacingPausedReviewAt",
  "surfacingInReviewStalledCode", "surfacingInReviewStalledAt",
  "surfacingCodeTruncated", "doneMarkerAt", "verificationBufferFailure",
] as const;

function asV1Envelope(derived: TaskLogRecentEnvelope): Record<string, unknown> {
  const rest: Record<string, unknown> = { ...derived } as Record<string, unknown>;
  for (const key of V2_KEYS) delete rest[key];
  rest.v = 1;
  return rest;
}

function jsonParam(value: unknown): string {
  return JSON.stringify(value);
}

/** Seed one task row with a v1-shaped envelope, exactly as a pre-upgrade row would look. */
async function seedTask(
  h: SharedPgTaskStoreHarness,
  id: string,
  log: unknown,
  rowEnvelope: TaskLogRecentEnvelope | Record<string, unknown> | null,
  opts: { logProjectionAt?: string | null } = {},
): Promise<void> {
  const sqlClient = h.adminSql();
  await sqlClient`
    INSERT INTO project.tasks (
      id, title, description, "column", steps, current_step,
      dependencies, log, timing_total_ms, log_recent, log_projection_at,
      created_at, updated_at, workflow_step_results
    ) VALUES (
      ${id}, ${`backfill fixture ${id}`}, ${"seeded by RUFU-635"}, ${"todo"}, '[]', 0,
      '[]', ${log === null ? null : jsonParam(log)}::jsonb,
      ${rowEnvelope ? deriveTaskLogProjections(log).timingTotalMs : 0},
      ${rowEnvelope === null ? null : jsonParam(rowEnvelope)}::jsonb,
      ${opts.logProjectionAt ?? null},
      now(), now(), '[]'
    )
  `;
}

async function seedSideEntries(h: SharedPgTaskStoreHarness, taskId: string, entries: readonly TaskLogEntry[]): Promise<void> {
  const sqlClient = h.adminSql();
  for (const e of entries) {
    await sqlClient`
      INSERT INTO project.task_log_entries (task_id, action, outcome, timestamp)
      VALUES (${taskId}, ${e.action}, ${e.outcome || null}, ${e.timestamp})
    `;
  }
}

async function seedRollup(
  h: SharedPgTaskStoreHarness,
  taskId: string,
  envelope: TaskLogRecentEnvelope | Record<string, unknown> | null,
  opts: { computedAt?: string; entryCount?: number } = {},
): Promise<void> {
  const sqlClient = h.adminSql();
  const derived = envelope ? deriveTaskLogProjections([]) : null;
  await sqlClient`
    INSERT INTO project.task_log_rollup (task_id, entry_count, timing_total_ms, log_recent, computed_at)
    VALUES (${taskId}, ${opts.entryCount ?? 0}, ${derived ? derived.timingTotalMs : 0},
            ${envelope === null ? null : jsonParam(envelope)}::jsonb,
            ${opts.computedAt ?? "2026-12-01T00:00:00.000Z"})
  `;
}

/** Full-row snapshot minus the two columns this migration owns — the byte-identity proof. */
async function taskRowSnapshot(h: SharedPgTaskStoreHarness, id: string): Promise<Record<string, unknown>> {
  const rows = (await h.adminSql()`
    SELECT to_jsonb(t) - 'log_recent' - 'timing_total_ms' AS row
      FROM project.tasks t WHERE t.id = ${id}
  `) as unknown as Array<{ row: Record<string, unknown> }>;
  expect(rows).toHaveLength(1);
  return rows[0]!.row;
}

async function runBackfill(h: SharedPgTaskStoreHarness): Promise<void> {
  const migrationSql = readFileSync(BACKFILL_MIGRATION, "utf8");
  await h.adminDb().execute(sql.raw(migrationSql));
}

async function rollupEnvelope(h: SharedPgTaskStoreHarness, taskId: string): Promise<unknown> {
  const rows = (await h.adminSql()`
    SELECT log_recent FROM project.task_log_rollup WHERE task_id = ${taskId}
  `) as unknown as Array<{ log_recent: unknown }>;
  return rows[0]?.log_recent;
}

async function taskEnvelope(h: SharedPgTaskStoreHarness, taskId: string): Promise<unknown> {
  const rows = (await h.adminSql()`
    SELECT log_recent FROM project.tasks WHERE id = ${taskId}
  `) as unknown as Array<{ log_recent: unknown }>;
  return rows[0]?.log_recent;
}

pgTest("RUFU-635 envelope v2 backfill (migration 0105)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_rufu635_bf" });
  beforeAll(h.beforeAll);
  afterAll(h.afterAll);

  it("upgrades both authors to the write seam's answer and leaves every witness and non-projected field alone", async () => {
    // Task A: legacy array + side rows. The merge view is what the rollup author derived over at its
    // last append; the legacy array alone is what the row author derived over at its compound write.
    const legacyA: TaskLogEntry[] = [
      entry(60 * MINUTE, "Stale paused todo surfaced [todo-stale]: first surfacing"),
      entry(50 * MINUTE, "ordinary work"),
      entry(40 * MINUTE, "Task marked done by agent"),
    ];
    const sideA: TaskLogEntry[] = [
      entry(30 * MINUTE, "Stale paused review surfaced [review-stale]: newer review surfacing"),
      entry(20 * MINUTE, "[verification] test command failed (exit 0)"),
      entry(10 * MINUTE, "Stale paused todo surfaced [todo-stale-2]: newer todo surfacing"),
    ];
    const mergedA = mergeTaskLogViews(legacyA, sideA);

    await seedTask(h, "bf-row-author", legacyA, asV1Envelope(deriveTaskLogProjections(legacyA).logRecent), {
      logProjectionAt: "2026-12-10T00:00:00.000Z",
    });
    await seedSideEntries(h, "bf-row-author", sideA);
    await seedRollup(h, "bf-row-author", asV1Envelope(deriveTaskLogProjections(mergedA).logRecent), {
      computedAt: "2026-12-12T00:00:00.000Z",
      entryCount: sideA.length,
    });
    const rowBefore = await taskRowSnapshot(h, "bf-row-author");

    // Task C: side-only history (every card created after the RUFU-312 cutover looks like this).
    const sideC: TaskLogEntry[] = [
      entry(30 * MINUTE, "In-review stalled surfaced [merge-blocker]: blocked"),
      entry(10 * MINUTE, "output exceeded buffer after 64 MiB"),
    ];
    await seedTask(h, "bf-side-only", [], asV1Envelope(deriveTaskLogProjections([]).logRecent), {
      logProjectionAt: "2026-12-11T00:00:00.000Z",
    });
    await seedSideEntries(h, "bf-side-only", sideC);
    await seedRollup(h, "bf-side-only", asV1Envelope(deriveTaskLogProjections(sideC).logRecent), {
      computedAt: "2026-12-12T00:00:00.000Z",
      entryCount: sideC.length,
    });
    const sideOnlyBefore = await taskRowSnapshot(h, "bf-side-only");

    // Task D: ties and unparseable stamps. Two entries share one timestamp with different codes — the
    // merge order (legacy first) decides, and the migration's tie-break must reproduce it. An
    // unparseable marker is invisible to every signal.
    const tiedAt = iso(25 * MINUTE);
    const legacyD: TaskLogEntry[] = [
      { timestamp: tiedAt, action: "Stale paused review surfaced [legacy-code]: tie winner", outcome: "" },
      { timestamp: "2026-12-16 19:00", action: "Stale paused todo surfaced [ghost]: legacy clock", outcome: "" },
    ];
    const sideD: TaskLogEntry[] = [
      { timestamp: tiedAt, action: "Stale paused review surfaced [side-code]: tie loser", outcome: "" },
    ];
    const mergedD = mergeTaskLogViews(legacyD, sideD);
    await seedTask(h, "bf-ties", legacyD, asV1Envelope(deriveTaskLogProjections(legacyD).logRecent), {});
    await seedSideEntries(h, "bf-ties", sideD);
    await seedRollup(h, "bf-ties", asV1Envelope(deriveTaskLogProjections(mergedD).logRecent), { entryCount: sideD.length });
    const tiesBefore = await taskRowSnapshot(h, "bf-ties");

    // Task E: a v1 envelope on a row with NO log value — the migration deliberately does not touch it,
    // so it must still answer "signal unknown" (parseTaskLogRecent returns null), never "no marker".
    await seedTask(h, "bf-untouched", null, asV1Envelope(deriveTaskLogProjections([]).logRecent), {});

    // Task B: a malformed (non-array) log value. The derivation answers it with the defined empty
    // envelope — the same answer the write seam produces — so the row upgrades instead of crashing.
    await seedTask(h, "bf-nonarray", "not an array", asV1Envelope(deriveTaskLogProjections("not an array").logRecent), {});
    const nonArrayBefore = await taskRowSnapshot(h, "bf-nonarray");

    await runBackfill(h);

    // 1. Row author: the envelope equals what the write seam would have written for the frozen log.
    // (The row author derives over `tasks.log` ONLY — the side entries are invisible to it by design,
    // exactly as the compound-write seam's derivation was.)
    const rowEnvelope = parseTaskLogRecent(await taskEnvelope(h, "bf-row-author"));
    expect(rowEnvelope).toEqual(deriveTaskLogProjections(legacyA).logRecent);
    expect(rowEnvelope!.surfacingPausedTodoCode).toBe("todo-stale");
    expect(rowEnvelope!.doneMarkerAt).toBe(iso(40 * MINUTE));

    // The rollup author: v1 fields preserved, v2 signals equal the merge view's derivation.
    const rollupA = parseTaskLogRecent(await rollupEnvelope(h, "bf-row-author"));
    expect(rollupA).toEqual(deriveTaskLogProjections(mergedA).logRecent);
    expect(rollupA!.surfacingPausedReviewCode).toBe("review-stale");
    expect(rollupA!.verificationBufferFailure).toBe("test");

    // Side-only history upgrades from the side table alone.
    const rollupC = parseTaskLogRecent(await rollupEnvelope(h, "bf-side-only"));
    expect(rollupC).toEqual(deriveTaskLogProjections(sideC).logRecent);
    expect(rollupC!.surfacingInReviewStalledCode).toBe("merge-blocker");
    expect(rollupC!.verificationBufferFailure).toBe("buffer");

    // Ties: the merge order (legacy first) wins, and the unparseable marker stays invisible.
    const rollupD = parseTaskLogRecent(await rollupEnvelope(h, "bf-ties"));
    expect(rollupD).toEqual(deriveTaskLogProjections(mergedD).logRecent);
    expect(rollupD!.surfacingPausedReviewCode).toBe("legacy-code");
    expect(rollupD!.surfacingPausedTodoCode).toBe(null);

    // 3. Non-array log: defined envelope, parsed, no crash.
    const nonArrayEnvelope = parseTaskLogRecent(await taskEnvelope(h, "bf-nonarray"));
    expect(nonArrayEnvelope).toEqual(deriveTaskLogProjections("not an array").logRecent);
    expect(nonArrayEnvelope).not.toBe(null);

    // 4. The untouched v1 row still answers "signal unknown".
    expect(parseTaskLogRecent(await taskEnvelope(h, "bf-untouched"))).toBe(null);

    // 5. Byte identity for every non-projected field, and neither witness moved.
    expect(await taskRowSnapshot(h, "bf-row-author")).toEqual(rowBefore);
    expect(await taskRowSnapshot(h, "bf-side-only")).toEqual(sideOnlyBefore);
    expect(await taskRowSnapshot(h, "bf-ties")).toEqual(tiesBefore);
    expect(await taskRowSnapshot(h, "bf-nonarray")).toEqual(nonArrayBefore);
    const witnesses = (await h.adminSql()`
      SELECT t.log_projection_at, r.computed_at
        FROM project.tasks t
        LEFT JOIN project.task_log_rollup r ON r.project_id = t.project_id AND r.task_id = t.id
       WHERE t.id IN ('bf-row-author', 'bf-side-only')
       ORDER BY t.id
    `) as unknown as Array<{ log_projection_at: string | null; computed_at: string | null }>;
    expect(witnesses).toEqual([
      { log_projection_at: "2026-12-10T00:00:00.000Z", computed_at: "2026-12-12T00:00:00.000Z" },
      { log_projection_at: "2026-12-11T00:00:00.000Z", computed_at: "2026-12-12T00:00:00.000Z" },
    ]);

    // 2. A second run is a no-op: every envelope is already v2, so nothing is picked.
    const beforeSecond = {
      row: await taskEnvelope(h, "bf-row-author"),
      rollup: await rollupEnvelope(h, "bf-row-author"),
      sideOnly: await rollupEnvelope(h, "bf-side-only"),
    };
    await runBackfill(h);
    expect(await taskEnvelope(h, "bf-row-author")).toEqual(beforeSecond.row);
    expect(await rollupEnvelope(h, "bf-row-author")).toEqual(beforeSecond.rollup);
    expect(await rollupEnvelope(h, "bf-side-only")).toEqual(beforeSecond.sideOnly);
  });

  /*
  FNXC:TaskLogProjections 2026-12-16-20:07 (RUFU-635):
  The batched marker-signal read's own proofs: the dual-author pick rule decides which author's signals
  answer (row-pair-newer vs rollup-newer, and the row-only shape), an old-version envelope answers
  `unknown` rather than `no marker`, a row no author stamped answers `absent`, and the cost rule holds —
  one empty id set issues ZERO statements, a non-empty set issues exactly the two key-range statements
  (rollup rows, then tasks row pairs), never one per id.
  */
  it("batched marker signals: pick rule decides, unknown never reads as absent, cost rule holds", async () => {
    // Row-pair author newer than the rollup: the ROW's signals must answer.
    const rowLog: TaskLogEntry[] = [entry(20 * MINUTE, "Stale paused todo surfaced [row-code]: newest")];
    const rollupOld: TaskLogEntry[] = [entry(10 * MINUTE, "Stale paused todo surfaced [rollup-code]: stale")];
    await seedTask(h, "ms-row-newer", rowLog, deriveTaskLogProjections(rowLog).logRecent, {
      logProjectionAt: "2026-12-15T00:00:00.000Z",
    });
    await seedRollup(h, "ms-row-newer", deriveTaskLogProjections(rollupOld).logRecent, {
      computedAt: "2026-12-01T00:00:00.000Z",
    });
    // Rollup author newer than the row pair: the ROLLUP's signals must answer.
    await seedTask(h, "ms-rollup-newer", [], deriveTaskLogProjections([]).logRecent, {
      logProjectionAt: "2026-12-01T00:00:00.000Z",
    });
    await seedRollup(h, "ms-rollup-newer", deriveTaskLogProjections(rollupOld).logRecent, {
      computedAt: "2026-12-15T00:00:00.000Z",
    });
    // Row-only author (no rollup row at all): the row pair answers.
    await seedTask(h, "ms-no-rollup", rowLog, deriveTaskLogProjections(rowLog).logRecent, {
      logProjectionAt: "2026-12-15T00:00:00.000Z",
    });
    // No author stamped anything: absent, never a silent "no marker".
    await seedTask(h, "ms-no-envelope", [], null, {});
    // A pre-0105 v1 envelope on the row pair: unknown, never absent, never a marker.
    const v1RowLog: TaskLogEntry[] = [entry(20 * MINUTE, "Stale paused todo surfaced [ghost]: never readable")];
    await seedTask(h, "ms-v1-row", v1RowLog, asV1Envelope(deriveTaskLogProjections(v1RowLog).logRecent), {});

    const counting = countingClient(h.layer().db);
    const projectId = taskLogProjectId(h.layer());
    const signals = await readTaskLogMarkerSignals(counting.proxy, projectId, [
      "ms-row-newer", "ms-rollup-newer", "ms-no-rollup", "ms-no-envelope", "ms-v1-row",
    ]);

    expect(signals.get("ms-row-newer")!.status).toBe("known");
    expect(signals.get("ms-row-newer")!.signals!.surfacingPausedTodoCode).toBe("row-code");
    expect(signals.get("ms-rollup-newer")!.status).toBe("known");
    expect(signals.get("ms-rollup-newer")!.signals!.surfacingPausedTodoCode).toBe("rollup-code");
    expect(signals.get("ms-no-rollup")!.status).toBe("known");
    expect(signals.get("ms-no-rollup")!.signals!.surfacingPausedTodoCode).toBe("row-code");
    expect(signals.get("ms-no-envelope")!.status).toBe("absent");
    expect(signals.get("ms-no-envelope")!.signals).toBe(null);
    expect(signals.get("ms-v1-row")!.status).toBe("unknown");
    expect(signals.get("ms-v1-row")!.signals).toBe(null);

    // Cost rule: the five-id read is exactly two key-range statements.
    expect(counting.selects).toBe(2);

    // Zero ids issue zero statements.
    const empty = countingClient(h.layer().db);
    const none = await readTaskLogMarkerSignals(empty.proxy, projectId, []);
    expect(none.size).toBe(0);
    expect(empty.selects).toBe(0);
  });
});

/**
 * A drizzle client wrapper that counts `select` invocations — the pg-test proof of the batched reader's
 * cost contract (two key-range statements for a non-empty set, zero for an empty one). Every other
 * property passes through bound to the real client.
 */
function countingClient(db: unknown): { proxy: unknown; get selects(): number } {
  const stats = { selects: 0 };
  const proxy = new Proxy(db as object, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "select" && typeof value === "function") {
        return (...args: unknown[]) => {
          stats.selects += 1;
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
  return { proxy, get selects() { return stats.selects; } };
}