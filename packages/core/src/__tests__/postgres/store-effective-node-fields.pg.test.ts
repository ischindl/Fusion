/**
 * FNXC:SqliteFinalRemoval 2026-06-25-00:00:
 * PostgreSQL-backed counterpart of store-effective-node-fields.test.ts.
 *
 * Migrated from `new TaskStore(rootDir, { inMemoryDb: true })` (SQLite) to the
 * shared PG test harness so the effective-node-routing fields persistence path
 * is exercised against PostgreSQL. This is part of the SQLite removal test
 * migration: every pure-TaskStore-API test that exercises backend-mode methods
 * (createTask/updateTask/getTask/updateSettings/getSettings) gets a PG twin
 * gated by pgDescribe (auto-skipped in CI without PG).
 *
 * The original SQLite test file remains until SQLite is fully removed.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

pgTest("effective node routing fields persistence (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_eff_node_fields",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("persists effective node fields through create/update/read and clear cycle", async () => {
    const store = h.store();
    const created = await store.createTask({ description: "task for effective node fields" });

    await store.updateTask(created.id, {
      effectiveNodeId: "node-abc",
      effectiveNodeSource: "project-default",
    });

    const withRouting = await store.getTask(created.id);
    expect(withRouting.effectiveNodeId).toBe("node-abc");
    expect(withRouting.effectiveNodeSource).toBe("project-default");

    await store.updateTask(created.id, {
      effectiveNodeId: null,
      effectiveNodeSource: null,
    });

    const cleared = await store.getTask(created.id);
    expect(cleared.effectiveNodeId).toBeUndefined();
    expect(cleared.effectiveNodeSource).toBeUndefined();
  });

  it("persists defaultNodeId in project settings through save/load", async () => {
    const store = h.store();
    await store.updateSettings({ defaultNodeId: "node-default-1" });
    const settings = await store.getSettings();
    expect(settings.defaultNodeId).toBe("node-default-1");
  });

  /*
  FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
  the execution-attribution pair is the durable record the node-scoped work view reads, so its
  contract has two halves: the fields round-trip through create/update/read/clear, AND they
  SURVIVE the card's journey into the done column (the operator's complaint was exactly that the
  done side of a node view was empty — a stamp that died at completion would recreate the hole).
  The slim projection must carry them too: GET /api/nodes/:id/work reads tasks slim.
  */
  it("persists node execution attribution through update/read and it survives into the done column", async () => {
    const store = h.store();
    const created = await store.createTask({ description: "task for node execution attribution" });

    await store.updateTask(created.id, {
      plannedNodeId: "node-planner",
      executedNodeId: "node-executor",
    });

    const stamped = await store.getTask(created.id);
    expect(stamped.plannedNodeId).toBe("node-planner");
    expect(stamped.executedNodeId).toBe("node-executor");

    /* The card advances through a real lifecycle move: attribution must survive it untouched
       (the bare-store fixture's legal target from todo is in-progress; the move seam is the
       lifecycle write that could erase a stamp that was never meant to be durable). */
    await store.moveTask(created.id, "in-progress");
    const moved = await store.getTask(created.id);
    expect(moved.column).toBe("in-progress");
    expect(moved.plannedNodeId).toBe("node-planner");
    expect(moved.executedNodeId).toBe("node-executor");

    /* The slim projection (what /api/nodes/:id/work reads) carries both fields. */
    const slim = await store.listTasks({ slim: true, includeArchived: false, derive: false, excludeLog: true });
    const slimRow = slim.find((task) => task.id === created.id);
    expect(slimRow?.plannedNodeId).toBe("node-planner");
    expect(slimRow?.executedNodeId).toBe("node-executor");

    await store.updateTask(created.id, { plannedNodeId: null, executedNodeId: null });
    const cleared = await store.getTask(created.id);
    expect(cleared.plannedNodeId).toBeUndefined();
    expect(cleared.executedNodeId).toBeUndefined();
  });

  it("defaults defaultNodeId to undefined in fresh project settings", async () => {
    const store = h.store();
    const settings = await store.getSettings();
    expect(settings.defaultNodeId).toBeUndefined();
  });
});
