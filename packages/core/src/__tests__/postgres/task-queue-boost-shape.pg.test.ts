/*
FNXC:TaskQueueBoostEncoding 2026-12-21-20:52 (RUFU-1250):
PostgreSQL acceptance for the narrow shape-only repair. The fixtures poison the raw column directly so the
test cannot inherit the producer bug it is proving.
*/
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  seedPreExistingTaskIdDuplicate,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { TaskStore } from "../../store.js";
import { QUEUE_BOOST_EFFECTIVE, QUEUE_BOOST_SEQUENCE } from "../../task-store/task-queue-order-ops.js";
import { upsertTaskRowInTransaction } from "../../task-store/async/async-persistence.js";
import { resolveEffectiveQueueBoost } from "../../tasks/task-queue-order.js";

const projectId = "proj_queue_boost_shape";
const pgTest = pgDescribe;

pgTest("queue boost encoding repair (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_queue_boost_shape",
    projectId,
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  const poison = async (taskId: string, value: unknown) => {
    // Objects need one additional JSON string layer; strings are already the malformed scalar fixture.
    const encoded = typeof value === "string" ? JSON.stringify(value) : JSON.stringify(JSON.stringify(value));
    await h.adminDb().execute(sql`
      UPDATE project.tasks
         SET queue_boost = ${encoded}::jsonb
       WHERE project_id = ${projectId} AND id = ${taskId}
    `);
  };

  const raw = async (taskId: string, scope = projectId) => {
    const rows = await h.adminDb().execute(sql`
      SELECT queue_boost::text AS raw,
             jsonb_typeof(queue_boost) AS kind,
             updated_at AS updated_at
        FROM project.tasks
       WHERE project_id = ${scope} AND id = ${taskId}
    `);
    return rows[0] as unknown as { raw: string; kind: string; updated_at: string };
  };

  const boostFor = (task: { column: string; createdAt: string; columnMovedAt?: string }, sequence = "218") => ({
    sequence,
    workflowId: "builtin:coding",
    column: task.column,
    columnEntryAt: task.columnMovedAt ?? task.createdAt,
    requestId: `req-${task.column}-${sequence}`,
  });

  it("repairs a current poisoned row without moving updated_at and makes both orderings effective", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "current poisoned boost" });
    const boost = boostFor(task);
    await poison(task.id, boost);
    expect((await raw(task.id)).kind).toBe("string");
    const before = await raw(task.id);

    const result = await store.reconcileQueueBoostEncoding();
    expect(result.repaired).toContain(task.id);
    expect(result.unavailable).toBe(false);
    const after = await raw(task.id);
    expect(after.kind).toBe("object");
    expect(after.updated_at).toBe(before.updated_at);

    const current = await store.getTask(task.id);
    expect(resolveEffectiveQueueBoost(current)?.sequence).toBe(boost.sequence);
    const rows = await h.adminDb().execute(sql`
      SELECT ${QUEUE_BOOST_EFFECTIVE} AS effective,
             ${QUEUE_BOOST_SEQUENCE} AS sequence
        FROM project.tasks
       WHERE project_id = ${projectId} AND id = ${task.id}
    `);
    const row = rows[0] as unknown as { effective: boolean; sequence: string };
    expect(row.effective).toBe(true);
    expect(row.sequence).toBe(boost.sequence);
  });

  it("leaves stale-scope and malformed strings byte-identical and classifies them", async () => {
    const store = h.store();
    const stale = await store.createTask({ description: "stale scope" });
    const malformed = await store.createTask({ description: "malformed boost" });
    const scalar = await store.createTask({ description: "json scalar boost" });
    await poison(stale.id, { ...boostFor(stale), column: "done" });
    await poison(malformed.id, "not json");
    await poison(scalar.id, "not a boost object");
    const before = [stale.id, malformed.id, scalar.id].map((id) => raw(id));
    const beforeRows = await Promise.all(before);

    const result = await store.reconcileQueueBoostEncoding();
    expect(result.staleScope).toContain(stale.id);
    expect(result.unrepairable).toContain(malformed.id);
    expect(result.unrepairable).toContain(scalar.id);
    expect(result.repaired).not.toContain(stale.id);
    for (const [index, id] of [stale.id, malformed.id, scalar.id].entries()) {
      expect(await raw(id)).toEqual(beforeRows[index]);
    }
  });

  it("keeps a valid boost object and its SQL/TS order through generic and full-upsert writes", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "valid boost preservation" });
    const granted = await store.boostTask(task.id, {
      requestId: "req-valid-preservation",
      workflowId: "builtin:coding",
    });
    expect(granted.ok).toBe(true);
    if (!granted.ok) return;
    const before = await raw(task.id);
    expect(before.kind).toBe("object");

    await store.updateTask(task.id, { title: "valid boost ordinary write" });
    expect((await raw(task.id)).kind).toBe("object");
    expect((await raw(task.id)).raw).toBe(before.raw);

    const staleSnapshot = await store.getTask(task.id);
    await h.layer().transactionImmediate(async (tx) => {
      await upsertTaskRowInTransaction(
        tx,
        { ...staleSnapshot, title: "valid boost full upsert", queueBoost: undefined } as never,
        store.createTaskPersistSerializationContext(staleSnapshot),
        projectId,
      );
    });
    const after = await raw(task.id);
    expect(after.kind).toBe("object");
    expect(after.raw).toBe(before.raw);

    const current = await store.getTask(task.id);
    expect(resolveEffectiveQueueBoost(current)?.sequence).toBe(granted.boost.sequence);
    const rows = await h.adminDb().execute(sql`
      SELECT ${QUEUE_BOOST_EFFECTIVE} AS effective,
             ${QUEUE_BOOST_SEQUENCE} AS sequence
        FROM project.tasks
       WHERE project_id = ${projectId} AND id = ${task.id}
    `);
    const row = rows[0] as unknown as { effective: boolean; sequence: string };
    expect(row.effective).toBe(true);
    expect(row.sequence).toBe(granted.boost.sequence);
  });

  it("preserves a poisoned rank through generic and full-upsert writes without silently repairing it", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "generic write preservation" });
    const boost = await store.boostTask(task.id, {
      requestId: "req-generic-preservation",
      workflowId: "builtin:coding",
    });
    expect(boost.ok).toBe(true);
    if (!boost.ok) return;
    await poison(task.id, boost.boost);
    const before = await raw(task.id);
    expect(before.kind).toBe("string");

    await store.updateTask(task.id, { title: "ordinary changed-column write" });
    expect((await raw(task.id)).raw).toBe(before.raw);

    const staleSnapshot = await store.getTask(task.id);
    await h.layer().transactionImmediate(async (tx) => {
      await upsertTaskRowInTransaction(
        tx,
        { ...staleSnapshot, title: "full upsert", queueBoost: undefined } as never,
        store.createTaskPersistSerializationContext(staleSnapshot),
        projectId,
      );
    });
    expect((await raw(task.id)).raw).toBe(before.raw);
  });

  it("repairs a same-request Boost retry without allocating a new sequence", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "same request repair" });
    const first = await store.boostTask(task.id, {
      requestId: "req-same-request-repair",
      workflowId: "builtin:coding",
      expectedColumn: task.column,
      expectedColumnEntryAt: task.columnMovedAt ?? task.createdAt,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    await poison(task.id, first.boost);

    const retry = await store.boostTask(task.id, {
      requestId: "req-same-request-repair",
      workflowId: "builtin:coding",
      expectedColumn: task.column,
      expectedColumnEntryAt: task.columnMovedAt ?? task.createdAt,
    });
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.idempotent).toBe(true);
    expect(retry.repairedEncoding).toBe(true);
    expect(retry.boost.sequence).toBe(first.boost.sequence);
    expect((await raw(task.id)).kind).toBe("object");
  });

  it("ignores stale queueBoost snapshots in atomic writers without a false persist-proof refusal", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "atomic stale snapshot" });
    await poison(task.id, boostFor(task));
    const current = await store.getTask(task.id);
    const stale = { ...current, queueBoost: undefined };

    await store.atomicWriteTaskJson(store.taskDir(task.id), stale);
    expect((await raw(task.id)).kind).toBe("string");
    await store.atomicWriteTaskJsonWithAudit(store.taskDir(task.id), stale);
    expect((await raw(task.id)).kind).toBe("string");
    await store.atomicWriteTaskJsonWithAudit(store.taskDir(task.id), current);
    expect((await raw(task.id)).kind).toBe("string");
  });

  it("preserves the raw poisoned rank through reset and move writes", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "reset and move preservation" });
    const encoded = JSON.stringify(JSON.stringify(boostFor(task)));
    await poison(task.id, boostFor(task));

    await store.resetTaskPublication(task.id, task.column);
    expect((await raw(task.id)).raw).toBe(encoded);
    await store.moveTask(task.id, "in-progress");
    expect((await raw(task.id)).raw).toBe(encoded);
  });

  it("keeps another project's same-id poison untouched and refuses an unbound store", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "project fenced repair" });
    const boost = boostFor(task);
    await poison(task.id, boost);
    const otherProject = "proj_queue_boost_shape_other";
    await seedPreExistingTaskIdDuplicate(h.adminDb(), {
      taskId: task.id,
      fromProjectId: projectId,
      toProjectId: otherProject,
    });
    await h.adminDb().execute(sql`
      UPDATE project.tasks SET queue_boost = ${JSON.stringify(JSON.stringify(boost))}::jsonb
       WHERE project_id = ${otherProject} AND id = ${task.id}
    `);

    const result = await store.reconcileQueueBoostEncoding();

    expect(result.repaired).toContain(task.id);
    expect((await raw(task.id)).kind).toBe("object");
    expect((await raw(task.id, otherProject)).kind).toBe("string");
    const unbound = new TaskStore(h.rootDir(), undefined, { asyncLayer: null as never });
    expect((await unbound.reconcileQueueBoostEncoding()).unavailable).toBe(true);
  });

  it("lets a concurrent Boost win the raw-body fence without re-ranking it", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "concurrent boost fence" });
    await poison(task.id, boostFor(task, "218"));
    const originalWithTaskLock = store.withTaskLock.bind(store);
    let injectedBoost = false;
    store.withTaskLock = (id, fn) => {
      if (id === task.id && !injectedBoost) {
        injectedBoost = true;
        return (async () => {
          const boosted = await store.boostTask(id, {
            requestId: "req-concurrent-winner",
            workflowId: "builtin:coding",
          });
          expect(boosted.ok).toBe(true);
          return originalWithTaskLock(id, fn);
        })();
      }
      return originalWithTaskLock(id, fn);
    };
    try {
      const result = await store.reconcileQueueBoostEncoding();
      expect(result.racedCount).toBe(1);
      expect(result.repaired).not.toContain(task.id);
      const current = await store.getTask(task.id);
      expect(current.queueBoost?.requestId).toBe("req-concurrent-winner");
      expect((await raw(task.id)).kind).toBe("object");
    } finally {
      store.withTaskLock = originalWithTaskLock;
    }
  });

  it("uses the repaired rank in queue and attention keyset order", async () => {
    const store = h.store();
    const boosted = await store.createTask({ description: "repaired queue head" });
    const plain = await store.createTask({ description: "plain queue tail" });
    await poison(boosted.id, boostFor(boosted));
    await store.reconcileQueueBoostEncoding();

    for (const order of ["queue", "attention"] as const) {
      const first = await store.listTaskQueuePage({ columns: [boosted.column], order, limit: 1 });
      expect(first.tasks[0]?.id).toBe(boosted.id);
      const second = await store.listTaskQueuePage({
        columns: [boosted.column], order, limit: 1, cursor: first.nextCursor!,
      });
      expect(second.tasks.map((task) => task.id)).toEqual([plain.id]);
    }
  });

  it("returns a bounded continuation and finishes the tail on a later pass", async () => {
    const store = h.store();
    const tasks = await Promise.all([
      store.createTask({ description: "bounded boost one" }),
      store.createTask({ description: "bounded boost two" }),
      store.createTask({ description: "bounded boost three" }),
    ]);
    for (const task of tasks) await poison(task.id, boostFor(task, `22${tasks.indexOf(task)}`));

    const first = await store.reconcileQueueBoostEncoding({ pageSize: 1, maxRows: 2 });
    expect(first.scannedCount).toBe(2);
    expect(first.hasMore).toBe(true);
    const second = await store.reconcileQueueBoostEncoding({ pageSize: 1, maxRows: 2 });
    expect(second.scannedCount).toBe(1);
    expect(second.hasMore).toBe(false);
    expect([...first.repaired, ...second.repaired]).toHaveLength(3);
  });

  it("keeps a valid boost object through orphan recovery and unchanged atomic writes", async () => {
    const store = h.store();
    const id = "RUFU-ORPHAN-BOOST-1";
    const now = new Date().toISOString();
    const taskDir = store.taskDir(id);
    await mkdir(taskDir, { recursive: true });
    const task = {
      id,
      title: "orphan boost recovery",
      description: "orphan boost recovery",
      column: "todo",
      status: "todo",
      createdAt: now,
      updatedAt: now,
      dependencies: [],
      comments: [],
      queueBoost: boostFor({ column: "todo", createdAt: now }, "218"),
    };
    await writeFile(join(taskDir, "task.json"), JSON.stringify(task, null, 2), "utf8");

    const recovered = await store.reconcileOrphanedTaskDirs({ ignoreRecencyWindow: true });
    expect(recovered.recovered).toContain(id);
    const before = await raw(id);
    expect(before.kind).toBe("object");
    const live = await store.getTask(id);
    expect(live?.queueBoost?.sequence).toBe("218");

    await store.atomicWriteTaskJson(taskDir, live!);
    expect((await raw(id)).raw).toBe(before.raw);
    await store.atomicWriteTaskJsonWithAudit(taskDir, live!);
    expect((await raw(id)).raw).toBe(before.raw);
  });
});
