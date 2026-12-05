/**
 * FNXC:TaskLogShape 2026-11-02-19:18 (RUFU-858 acceptance 3):
 * `project.tasks.log` must be a jsonb ARRAY. A double-encoded row (a jsonb scalar whose text is the JSON of
 * the entry array) makes every store query that selects `id, log` across a project throw, which is how
 * `fn task delete` reported failure after committing and `fn task create` created nothing. The store-open
 * repair must (a) heal what is provably an array, (b) report - never rewrite - what is not, and (c) not move
 * `updated_at`, because that column is the anchor for dwell/stall/admission-age measurements.
 */

import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { sql } from "drizzle-orm";

import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { repairDoubleEncodedTaskLogsAsync } from "../../task-store/async/async-task-log-shape.js";

pgDescribe("tasks.log jsonb shape repair (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_log_shape",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const db = () => {
    const layer = h.store().getAsyncLayer();
    if (!layer) throw new Error("expected an async (PostgreSQL) layer");
    return layer.db;
  };

  const writeRawLog = async (taskId: string, jsonText: string) => {
    await db().execute(sql`UPDATE project.tasks SET log = ${jsonText}::jsonb WHERE id = ${taskId}`);
  };

  const readRow = async (taskId: string) => {
    const rows = (await db().execute(sql`
      SELECT jsonb_typeof(log) AS shape, log::text AS raw, updated_at AS upd,
             timing_total_ms AS timing, log_recent::text AS recent, log_projection_at AS stamp
        FROM project.tasks WHERE id = ${taskId}
    `)) ?? [];
    return (rows as unknown as Array<{
      shape: string;
      raw: string;
      upd: string;
      timing: number | null;
      recent: string | null;
      stamp: string | null;
    }>)[0];
  };

  it("heals a double-encoded log into an array and leaves updated_at alone", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "Double-encoded history row",
      description: "RUFU-858 acceptance 3: store open must restore the array contract",
    });

    // The exact measured shape: JSON text of the array, wrapped in one more JSON string layer.
    const doubleEncoded = JSON.stringify(JSON.stringify([{ action: "Task created" }]));
    await writeRawLog(task.id, doubleEncoded);

    const poisoned = await readRow(task.id);
    expect(poisoned.shape, "fixture is a jsonb scalar, not an array").toBe("string");

    const result = await repairDoubleEncodedTaskLogsAsync(store);
    expect(result.repaired).toContain(task.id);
    expect(result.unrepairable).not.toContain(task.id);

    const healed = await readRow(task.id);
    expect(healed.shape).toBe("array");
    expect(JSON.parse(healed.raw)).toEqual([{ action: "Task created" }]);
    expect(healed.upd, "a storage-shape repair must not move the clock other sweeps measure").toBe(
      poisoned.upd,
    );
  });

  /*
  FNXC:TaskLogProjections 2026-12-05-02:00 (RUFU-638):
  The heal must author its own projections. RUFU-615's invariant is "no statement writes `log` without its
  projections in the same statement", and this raw store-open UPDATE was the one LIVE statement that violated
  it: the card's history healed while `timing_total_ms` / `log_recent` / `log_projection_at` kept answering
  from the poisoned copy, so the visible badge disagreed with the History under it. The fixture carries a
  `[timing]` entry with a fractional figure and a strict ISO-8601 `Z` timestamp precisely so each of the three
  columns can only be explained by derivation from the HEALED array: 250.5 was never in the row's pre-heal
  pair, and `latestAt` below is older than the row's own creation stamp, so neither the empty envelope nor
  the pre-existing pair can produce it.
  */
  it("authors the derived pair and the authorship stamp from the healed array", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "Healed row keeps a matching badge",
      description: "RUFU-638: the store-open heal must not leave its own projections stale",
    });
    const entries = [
      { action: "Task created", outcome: "", timestamp: "2026-12-01T09:00:00.000Z" },
      { action: "[timing] step 2 completed in 250.5ms", outcome: "", timestamp: "2026-12-01T09:10:00.000Z" },
    ];
    await writeRawLog(task.id, JSON.stringify(JSON.stringify(entries)));

    const before = await readRow(task.id);
    expect(before.shape, "fixture is a jsonb scalar").toBe("string");
    expect(before.timing, "the pre-poison pair came from the creation-time log, not from the poison").not.toBe(250.5);

    const result = await repairDoubleEncodedTaskLogsAsync(store);
    expect(result.repaired).toContain(task.id);

    const healed = await readRow(task.id);
    expect(healed.shape).toBe("array");
    // The pair is now a function of the healed array, and the numbers below exist nowhere else in the row.
    expect(healed.timing, "the fractional [timing] sum is derived from the healed array").toBe(250.5);
    const envelope = JSON.parse(healed.recent ?? "null") as {
      v?: number;
      latestAt?: string | null;
      unparseableCount?: number;
    } | null;
    expect(envelope, "log_recent holds a readable envelope").not.toBeNull();
    expect(envelope!.v).toBe(1);
    expect(envelope!.latestAt, "the max log timestamp is the healed array's newest entry").toBe(
      "2026-12-01T09:10:00.000Z",
    );
    expect(envelope!.unparseableCount).toBe(0);
    expect(healed.stamp, "this write re-authored the row's own envelope, so it stamps its authorship").not.toBeNull();
    expect(healed.stamp, "the stamp is written by THIS statement, not inherited from the insert").not.toBe(before.stamp);
    // RUFU-858's rule is unweakened: a storage-shape repair still does not move the dwell/stall clock.
    expect(healed.upd, "a storage-shape repair must not move the clock other sweeps measure").toBe(before.upd);
  });

  it("reports a scalar that is not provably an array instead of rewriting it", async () => {
    const store = h.store();
    const task = await store.createTask({
      title: "Unrepairable history row",
      description: "RUFU-858: guessing at history is worse than a loud count",
    });
    const garbage = JSON.stringify("not json at all");
    await writeRawLog(task.id, garbage);
    expect((await readRow(task.id)).shape).toBe("string");
    // RUFU-638: a row the heal refuses must keep the pair it already had - reporting is not a write.
    const poisoned = await readRow(task.id);

    const result = await repairDoubleEncodedTaskLogsAsync(store);
    expect(result.repaired, "an unparsable scalar must not be rewritten").not.toContain(task.id);
    expect(result.unrepairable).toContain(task.id);
    const untouched = await readRow(task.id);
    expect(untouched.raw, "value is reported untouched").toBe(garbage);
    expect(untouched.timing, "an unrepairable row's derived badge is not rewritten by a repair that did not run")
      .toBe(poisoned.timing);
    expect(untouched.recent).toBe(poisoned.recent);
    expect(untouched.stamp, "and no authorship stamp is claimed for a write that never happened")
      .toBe(poisoned.stamp);
  });

  it("is a no-op over clean rows, so store open stays cheap", async () => {
    const store = h.store();
    await store.createTask({ title: "Healthy row", description: "must not be touched" });
    const result = await repairDoubleEncodedTaskLogsAsync(store);
    expect(result).toEqual({ repaired: [], unrepairable: [] });
  });
});
