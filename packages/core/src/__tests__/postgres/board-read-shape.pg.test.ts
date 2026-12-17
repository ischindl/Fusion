/*
FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6):
The board-read shape proof behind the three flipped engine reads. The engine's periodic sweeps now read
`{ column, slim: false, excludeLog: true }` and answer marker questions from `readTaskLogMarkerSignals`;
this file proves, against real PostgreSQL through the store's own seams:

  1. THE FLIPPED READ SHAPE: the log-free read returns exactly the rows the column filter selects, every
     row carries `log: []` (the loader's missing-column mapping — never `undefined`, the discriminator
     the stalled spec and the enqueue path key on), and the row is field-for-field identical to the full
     read except the log column itself.
  2. SIGNAL PARITY THROUGH THE WRITE SEAM: markers appended through `store.logEntry` (the real append
     seam, which derives the envelope at write time) come back from `readTaskLogMarkerSignals` equal to
     the TypeScript derivation over the SAME row's hydrated log — the consumer-side contract the engine
     relies on when it answers from the projection instead of the column.
  3. THE THREE MARKER FAMILIES each surface their signal on a known envelope, and a clean row answers
     `known` with every signal null — "no marker" is a proven answer, never an absence of one.
*/
import { expect, it, beforeAll, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { deriveTaskLogProjections, DONE_MARKER_ACTION, SURFACING_PAUSED_TODO_MARKER, SURFACING_PAUSED_REVIEW_MARKER, SURFACING_IN_REVIEW_STALLED_MARKER, VERIFICATION_TEST_EXIT0_MARKER } from "../../task-store/task-log-projections.js";
import {
  readTaskLogMarkerSignals,
  taskLogProjectId,
} from "../../task-store/task-log-entries.js";
import type { TaskLogEntry } from "../../types.js";

const pgTest = pgDescribe;

function jsonParam(value: unknown): string {
  return JSON.stringify(value);
}

/** Seed one empty-log task row, exactly as the backfill fixture does.
 *
 * `lineage_id` is seeded deterministically: `rowToTask` mints a fresh random lineage id for a NULL
 * column (`row.lineageId || generateTaskLineageId()`, serialization.ts), so a NULL row would answer a
 * DIFFERENT lineage id on every read and the field-identity assertion below would compare two random
 * values. That minting is pre-existing read-seam behavior, not something this card changes. */
async function seedRow(h: SharedPgTaskStoreHarness, id: string, column: string): Promise<void> {
  await h.adminSql()`
    INSERT INTO project.tasks (
      id, title, description, "column", steps, current_step,
      dependencies, log, timing_total_ms, log_recent, log_projection_at,
      lineage_id, created_at, updated_at, workflow_step_results
    ) VALUES (
      ${id}, ${`board-shape fixture ${id}`}, ${"seeded by RUFU-635"}, ${column}, '[]', 0,
      '[]', '[]'::jsonb, 0, NULL, NULL,
      ${`lineage-fixture-${id}`}, now(), now(), '[]'
    )
  `;
}

pgTest("board-read shape: flipped log-free reads plus marker-signal parity", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({ prefix: "fusion_board_shape" });
  beforeAll(h.beforeAll);
  afterAll(h.afterAll);

  it("the flipped read shape drops only the log column, and signals answer through the write seam", async () => {
    const store = h.store();

    /*
    One row per marker family, seeded empty and filled through the REAL append seam (`store.logEntry`),
    so the envelope under test is the one the write seam produces in production — not a fixture's idea
    of what the seam writes.
    */
    await seedRow(h, "bs-todo-surfacing", "todo");
    await seedRow(h, "bs-review-surfacing", "review");
    await seedRow(h, "bs-todo-done", "todo");
    await seedRow(h, "bs-review-verification", "review");
    await seedRow(h, "bs-todo-clean", "todo");

    await store.logEntry("bs-todo-surfacing", `${SURFACING_PAUSED_TODO_MARKER} [stale-paused-todo]: surfaced for the shape proof`);
    await store.logEntry("bs-review-surfacing", `${SURFACING_PAUSED_REVIEW_MARKER} [stale-paused-review]: surfaced for the shape proof`);
    await store.logEntry("bs-review-surfacing", `${SURFACING_IN_REVIEW_STALLED_MARKER} [merge-blocker]: stalled for the shape proof`);
    await store.logEntry("bs-todo-done", DONE_MARKER_ACTION);
    await store.logEntry("bs-review-verification", `${VERIFICATION_TEST_EXIT0_MARKER} after a red test run`);
    await store.logEntry("bs-todo-clean", "plain progress entry with no marker of any family");

    // ---- 1. The flipped read shape. ----
    const full = await store.listTasks({});
    const fullById = new Map(full.map((task) => [task.id, task]));
    const todoIds = full.filter((task) => task.column === "todo").map((task) => task.id).sort();

    const narrow = await store.listTasks({ column: "todo", slim: false, excludeLog: true });
    expect(narrow.map((task) => task.id).sort()).toEqual(todoIds);
    for (const row of narrow) {
      // The loader's missing-column mapping: `log: []`, never `undefined` — the discriminator the
      // stalled spec and the enqueue path key on reads a log-free row as "no log content".
      expect(row.log).toEqual([]);
      const carriesLogContent = Array.isArray(row.log) && row.log.length > 0;
      expect(carriesLogContent).toBe(false);

      // Field-for-field identity with the full read, minus the log column.
      const fullRow = fullById.get(row.id)!;
      expect(Object.keys(row).sort()).toEqual(Object.keys(fullRow).sort());
      for (const key of Object.keys(row)) {
        if (key === "log") continue;
        expect(row[key as keyof typeof row], `field ${key} must survive the log-free read`).toEqual(fullRow[key as keyof typeof fullRow]);
      }
      // The full read DOES carry the appended markers (the fixture really wrote them).
      expect(fullRow.log.length, `row ${row.id} must carry its appended markers in the full read`).toBeGreaterThan(0);
    }

    // ---- 2. Signal parity through the write seam. ----
    const ids = ["bs-todo-surfacing", "bs-review-surfacing", "bs-todo-done", "bs-review-verification", "bs-todo-clean"];
    const signals = await readTaskLogMarkerSignals(h.adminDb(), taskLogProjectId(h.layer()), ids);

    for (const id of ids) {
      const row = signals.get(id)!;
      expect(row.status, `${id} must answer from the write seam's envelope`).toBe("known");
      // Parity: the stored envelope's signals equal the TypeScript derivation over the SAME row's
      // hydrated log — the consumer contract the engine relies on when it answers from the projection.
      const hydrated = fullById.get(id)!.log as TaskLogEntry[];
      const derived = deriveTaskLogProjections(hydrated);
      expect(row.signals!.surfacingPausedTodoCode).toBe(derived.logRecent.surfacingPausedTodoCode ?? null);
      expect(row.signals!.surfacingPausedTodoAt).toBe(derived.logRecent.surfacingPausedTodoAt ?? null);
      expect(row.signals!.surfacingPausedReviewCode).toBe(derived.logRecent.surfacingPausedReviewCode ?? null);
      expect(row.signals!.surfacingPausedReviewAt).toBe(derived.logRecent.surfacingPausedReviewAt ?? null);
      expect(row.signals!.surfacingInReviewStalledCode).toBe(derived.logRecent.surfacingInReviewStalledCode ?? null);
      expect(row.signals!.surfacingInReviewStalledAt).toBe(derived.logRecent.surfacingInReviewStalledAt ?? null);
      expect(row.signals!.surfacingCodeTruncated).toBe(derived.logRecent.surfacingCodeTruncated === true);
      expect(row.signals!.doneMarkerAt).toBe(derived.logRecent.doneMarkerAt ?? null);
      expect(row.signals!.verificationBufferFailure).toBe(derived.logRecent.verificationBufferFailure ?? null);
    }

    // ---- 3. The three families surface their own signal; a clean row answers known-with-nulls. ----
    expect(signals.get("bs-todo-surfacing")!.signals!.surfacingPausedTodoCode).toBe("stale-paused-todo");
    expect(signals.get("bs-review-surfacing")!.signals!.surfacingPausedReviewCode).toBe("stale-paused-review");
    expect(signals.get("bs-review-surfacing")!.signals!.surfacingInReviewStalledCode).toBe("merge-blocker");
    expect(signals.get("bs-todo-done")!.signals!.doneMarkerAt).not.toBeNull();
    expect(signals.get("bs-review-verification")!.signals!.verificationBufferFailure).toBe("test");

    const clean = signals.get("bs-todo-clean")!;
    expect(clean.status).toBe("known");
    expect(clean.signals!.surfacingPausedTodoCode).toBeNull();
    expect(clean.signals!.surfacingPausedReviewCode).toBeNull();
    expect(clean.signals!.surfacingInReviewStalledCode).toBeNull();
    expect(clean.signals!.doneMarkerAt).toBeNull();
    expect(clean.signals!.verificationBufferFailure).toBeNull();
  });
});