/**
 * FNXC:TaskLogAppendProof 2026-12-17-15:40 (RUFU-817):
 * Cross-process losslessness regression for the task-log append seam.
 *
 * Original symptom (FUSI-200, reproduced 2026-10-29): `fn task log` printed the CLI success line while
 * the card's History count stayed frozen; the diagnosis was a lost write when the engine wrote the same
 * task concurrently. The clobber mechanism itself was removed by RUFU-312 (2026-11-01), which moved the
 * append to a pure INSERT into `project.task_log_entries` - but NOTHING on this tree proved that two
 * independent writer processes appending to one card lose nothing on the CURRENT architecture. This file
 * is that proof: two TaskStore instances over one PostgreSQL database (no shared in-process lock, the
 * exact shape of a one-shot CLI racing the long-lived engine) each append concurrently, and every entry
 * must survive in both the persisted side table and the hydrated merged view.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TaskStore } from "../../store.js";
import * as schema from "../../postgres/schema/index.js";
import { eq } from "drizzle-orm";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

async function sideRows(h: SharedPgTaskStoreHarness, taskId: string) {
  return h.layer().db
    .select()
    .from(schema.project.taskLogEntries)
    .where(eq(schema.project.taskLogEntries.taskId, taskId))
    .orderBy(schema.project.taskLogEntries.seq);
}

pgDescribe("task log append atomicity across writer processes (RUFU-817)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_task_log_atomicity",
  });
  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterAll(h.afterAll);

  it("loses nothing when two store processes append to one card", async () => {
    const task = await h.createTestTask();
    const storeA = h.store();
    // A second store over the same database with its own in-process lock map: the two stores share no
    // synchronization beyond PostgreSQL, which is exactly the CLI-races-the-engine shape (precedent:
    // task-list-read-project-scope.pg.test.ts constructs a second TaskStore the same way).
    const storeB = new TaskStore(h.rootDir(), undefined, { asyncLayer: h.layer() });
    await storeB.init();

    const actionsA = ["race A1", "race A2", "race A3", "race A4"];
    const actionsB = ["race B1", "race B2", "race B3", "race B4"];

    await Promise.all([
      ...actionsA.map((action) => storeA.logEntry(task.id, action)),
      ...actionsB.map((action) => storeB.logEntry(task.id, action)),
    ]);

    // The persisted side table holds every raced entry - none was clobbered by the other writer.
    const rows = await sideRows(h, task.id);
    const persistedActions = rows.map((row) => row.action);
    for (const action of [...actionsA, ...actionsB]) {
      expect(persistedActions).toContain(action);
    }

    // And a fresh hydrated read through one of the writers sees all of them too.
    const fresh = await storeA.getTask(task.id);
    const hydratedActions = (fresh.log ?? []).map((entry) => entry.action);
    for (const action of [...actionsA, ...actionsB]) {
      expect(hydratedActions).toContain(action);
    }
  });

  it("keeps the retention cap and ordering intact under concurrent appends", async () => {
    const task = await h.createTestTask();
    const store = h.store();
    const storeB = new TaskStore(h.rootDir(), undefined, { asyncLayer: h.layer() });
    await storeB.init();

    // Eight sequential appends first, so the ordering assertion has a deterministic pre-race prefix:
    // "Task created" plus these eight, oldest-first, before the race adds eight more.
    const seeded: string[] = [];
    for (let index = 0; index < 8; index += 1) {
      const action = `seeded ${index}`;
      seeded.push(action);
      await store.logEntry(task.id, action);
    }

    const raced = ["race 1", "race 2", "race 3", "race 4", "race 5", "race 6", "race 7", "race 8"];
    await Promise.all([
      ...raced.slice(0, 4).map((action) => store.logEntry(task.id, action)),
      ...raced.slice(4).map((action) => storeB.logEntry(task.id, action)),
    ]);

    const fresh = await store.getTask(task.id);
    const log = fresh.log ?? [];
    // 1 creation entry + 8 seeded + 8 raced; the retention cap (1000) never comes close, so nothing is
    // trimmed under the race.
    expect(log).toHaveLength(17);
    expect(log[0]!.action).toBe("Task created");
    // Oldest-first: the sequential prefix keeps its position, and the concurrently appended entries
    // occupy the tail (their timestamps are >= the seeded ones and same-millisecond ties order by
    // insertion, so a raced entry can never sort ahead of a seeded one).
    expect(log.slice(1, 9).map((entry) => entry.action)).toEqual(seeded);
    expect([...log.slice(9).map((entry) => entry.action)].sort()).toEqual([...raced].sort());
  });
});