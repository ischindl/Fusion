/*
FNXC:TaskQueueBoostEncoding 2026-12-21-20:45: RUFU-1250 requires the durable rank to remain a jsonb object on every write path, because the SQL queue mirror reads `jsonb_typeof(queue_boost) = 'object'` and `->>'sequence'`.
*/
import { afterAll, beforeAll, beforeEach, afterEach, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

pgTest("queue boost jsonb persistence (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_queue_boost_jsonb",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("writes an object and preserves it through a generic title update", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "Queue boost jsonb shape" });
    const boosted = await store.boostTask(task.id, {
      requestId: "req-jsonb-shape",
      workflowId: "builtin:coding",
      expectedColumn: task.column,
      expectedColumnEntryAt: task.columnMovedAt ?? task.createdAt,
    });
    expect(boosted.ok).toBe(true);
    if (!boosted.ok) return;

    const readShape = async () => {
      const rows = await h.adminDb().execute(sql`
        SELECT jsonb_typeof(queue_boost) AS kind
        FROM project.tasks
        WHERE id = ${task.id}
      `);
      return (rows[0] as { kind: string }).kind;
    };

    expect(await readShape()).toBe("object");

    await store.updateTask(task.id, { title: "Generic update keeps queue boost" });

    expect(await readShape()).toBe("object");
    expect((await store.getTask(task.id)).queueBoost?.sequence).toBe(boosted.boost.sequence);
  });
});
