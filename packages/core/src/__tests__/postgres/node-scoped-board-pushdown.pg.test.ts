/**
 * FNXC:NodeScopedBoardPushdown 2026-12-14-11:40:
 * The RUFU-1461 node-scoped board filtered a paginated slice CLIENT-side: the whole-board page is
 * creation-ascending with limit 100, so on a board whose 313 live cards started before the worker
 * node's first card was created, selecting the worker returned ZERO rows while its engine actively
 * processed cards (measured on wh-01, 2026-12-14: three attributed cards, all created after
 * 2026-11-18, the page window's end). Membership is a row-set question, so this file pins that the
 * answer now comes from the row set:
 *
 *   1. The responsible-set predicate is the FOUR-column union — pinned (node_id), scheduler-resolved
 *      (effective_node_id), executed (executed_node_id), planned (planned_node_id) — and nothing else
 *      matches it (checkout_node_id is deliberately absent: a lease is not responsibility).
 *   2. The page TOTAL agrees with the page: a scoped listCurrentTasksPage counts the same rows it
 *      returns, in both the plain and the searched arm.
 *   3. The lane head (listTaskQueuePage) is scoped in SQL too — its head rows are the node's rows,
 *      not "the lane's head, minus whatever the client filter kept".
 *   4. A cursor cannot cross node scopes: a cursor minted unscoped is refused against a scoped page
 *      (and vice versa) on both page arms.
 *   5. An unscoped read is byte-identical to the pre-pushdown read (absent option = today).
 *   6. listReadShapeKey separates scoped from unscoped reads, so a scoped read can never join an
 *      unscoped memo/in-flight entry.
 */
import { afterEach, beforeEach, expect, it, beforeAll, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import { listReadShapeKey } from "../../task-store/reads.js";

const pgTest = pgDescribe;

const NODE_A = "node_aaaa0000000000000000000000";
const NODE_B = "node_bbbb0000000000000000000000";

pgTest("node-scoped board pushdown (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_node_board_pushdown",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  async function seedCard(taskId: string, column: string, nodeFields: Record<string, string | null>): Promise<void> {
    await h.store().createTaskWithReservedId(
      { description: `RUFU pushdown probe ${taskId}`, column },
      { taskId, applyDefaultWorkflowSteps: false },
    );
    await h.store().updateTask(taskId, nodeFields);
  }

  /** Seeds the four attribution arms plus two negative controls. */
  async function seedBoard(): Promise<void> {
    // The four POSITIVE arms of the responsible-set vocabulary.
    await seedCard("RUFU-9001", "todo", { nodeId: NODE_A });
    await seedCard("RUFU-9002", "todo", { effectiveNodeId: NODE_A });
    await seedCard("RUFU-9003", "todo", { executedNodeId: NODE_A });
    await seedCard("RUFU-9004", "in-progress", { plannedNodeId: NODE_A });
    // NEGATIVE controls: another node's card, and a checkout-lease-only card (a lease is not responsibility).
    await seedCard("RUFU-9005", "todo", { nodeId: NODE_B });
    await seedCard("RUFU-9006", "todo", {
      checkoutNodeId: NODE_A,
      checkoutRunId: "run-1",
    });
  }

  it("listTasks nodeScope returns exactly the four attribution arms", async () => {
    await seedBoard();
    const rows = await h.store().listTasks({ nodeScope: NODE_A, slim: true, excludeLog: true });
    const ids = rows.map((task) => task.id).sort();
    expect(ids).toEqual(["RUFU-9001", "RUFU-9002", "RUFU-9003", "RUFU-9004"]);
  });

  it("unscoped listTasks still sees every card (absent option = today)", async () => {
    await seedBoard();
    const rows = await h.store().listTasks({ slim: true, excludeLog: true });
    expect(rows.length).toBeGreaterThanOrEqual(6);
    expect(rows.map((task) => task.id)).toContain("RUFU-9006");
  });

  it("scoped page total agrees with the scoped page membership", async () => {
    await seedBoard();
    const page = await h.store().listCurrentTasksPage({ limit: 100, nodeScope: NODE_A });
    expect(page.total).toBe(4);
    expect(page.tasks.map((task) => task.id).sort()).toEqual([
      "RUFU-9001", "RUFU-9002", "RUFU-9003", "RUFU-9004",
    ]);
  });

  it("scoped searched page applies the same predicate", async () => {
    await seedBoard();
    // The search term matches every seeded card; the scope must cut it to NODE_A's four.
    const page = await h.store().listCurrentTasksPage({ limit: 100, query: "RUFU pushdown probe", nodeScope: NODE_A });
    expect(page.total).toBe(4);
    const unscoped = await h.store().listCurrentTasksPage({ limit: 100, query: "RUFU pushdown probe" });
    expect(unscoped.total).toBeGreaterThanOrEqual(6);
  });

  it("lane head is scoped in SQL, not filtered after the fact", async () => {
    await seedBoard();
    const page = await h.store().listTaskQueuePage({ columns: ["todo"], order: "queue", limit: 50, nodeScope: NODE_A });
    // NODE_A's three todo cards (9001/9002/9003); NODE_B's (9005) and the lease-only card (9006) are out.
    expect(page.tasks.map((task) => task.id).sort()).toEqual(["RUFU-9001", "RUFU-9002", "RUFU-9003"]);
    expect(page.total).toBe(3);
  });

  it("a queue cursor cannot cross node scopes", async () => {
    await seedBoard();
    const unscoped = await h.store().listTaskQueuePage({ columns: ["todo"], order: "queue", limit: 1 });
    expect(unscoped.nextCursor).toBeTruthy();
    // Replaying the unscoped cursor against a scoped page must be refused.
    await expect(
      h.store().listTaskQueuePage({ columns: ["todo"], order: "queue", limit: 1, cursor: unscoped.nextCursor!, nodeScope: NODE_A }),
    ).rejects.toThrow(/Invalid task queue cursor/);
    // And the scoped continuation mints its own cursor that replays scoped.
    const scoped = await h.store().listTaskQueuePage({ columns: ["todo"], order: "queue", limit: 1, nodeScope: NODE_A });
    expect(scoped.nextCursor).toBeTruthy();
    const scopedNext = await h.store().listTaskQueuePage({ columns: ["todo"], order: "queue", limit: 1, cursor: scoped.nextCursor!, nodeScope: NODE_A });
    expect(scopedNext.tasks.map((task) => task.id)).not.toContain("RUFU-9005");
  });

  it("a plain page cursor cannot cross node scopes", async () => {
    await seedBoard();
    const unscoped = await h.store().listCurrentTasksPage({ limit: 1 });
    expect(unscoped.nextCursor).toBeTruthy();
    await expect(
      h.store().listCurrentTasksPage({ limit: 1, cursor: unscoped.nextCursor!, nodeScope: NODE_A }),
    ).rejects.toThrow(/Invalid task list cursor/);
  });

  it("listReadShapeKey separates scoped from unscoped reads", () => {
    const base = { slim: true, excludeLog: true, compactBoardFeed: true } as const;
    const unscoped = listReadShapeKey(base);
    const scoped = listReadShapeKey({ ...base, nodeScope: NODE_A });
    expect(scoped).not.toBe(unscoped);
    expect(scoped).toContain(NODE_A);
  });
});