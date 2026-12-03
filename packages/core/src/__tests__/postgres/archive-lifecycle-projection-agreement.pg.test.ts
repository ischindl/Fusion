/*
FNXC:RestoreArchiving 2026-12-02-14:07 (RUFU-564):

THE TWO SURFACES MUST ANSWER THE SAME QUESTION THE SAME WAY.

`listTasks({ includeArchived: false })` decided with the `archived` column NAME; `deriveTaskLifecycle`
decides from `task.column` against a lane set. Before this card they could not agree on a board that renamed
its archive lane: the projection resolved and called the card archived, while the un-scoped board read
excluded only the column literally named `archived` and so returned the same card as live work. An operator
saw a card the board had filed away sitting in the live list, and the detail payload for it said `archived`.

Three facts, pinned separately because they are three different promises:
 1. the feed and the projection agree once the boundary resolves the vocabulary (`archivedLanes` threaded
    through `withTaskLifecycle`), which is the fix;
 2. the projection's DEGRADED answer stays the legacy id — a synchronous per-row stamp cannot pay a workflow
    read, so `deriveTaskLifecycle(row)` without lanes keeps saying what d3204c1eeb's constant said. This
    assertion exists so that trade stays visible instead of becoming a silent hole;
 3. on the built-in vocabulary nothing changed at all.

REAL PostgreSQL: the exclusion under test is the store's own SQL predicate over a persisted workflow
definition. A mocked store would assert the arguments of a predicate that never ran.
*/

import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";

import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import * as schema from "../../postgres/schema/index.js";
import { eq, and } from "drizzle-orm";
import { resolveArchivedLanes } from "../../project-lane-vocabulary.js";
import { deriveTaskLifecycle, withTaskLifecycle } from "../../task-store/lifecycle-projection.js";

pgDescribe("the live-feed read and the lifecycle projection agree on the archive lane", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_archive_agreement",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  async function declareRenamedArchiveBoard(): Promise<void> {
    await h.store().createWorkflowDefinition({
      name: "Renamed archive (lifecycle agreement)",
      ir: {
        version: "v2",
        name: "Renamed archive (lifecycle agreement)",
        columns: [
          { id: "todo", name: "Todo", traits: [{ trait: "intake" }, { trait: "hold" }] },
          { id: "vault", name: "Vault", traits: [{ trait: "archived" }] },
        ],
        nodes: [
          { id: "start", kind: "start", column: "todo" },
          { id: "file", kind: "end", column: "vault" },
        ],
        edges: [{ from: "start", to: "file", condition: "success" }],
      } as never,
    });
  }

  async function moveToLane(taskId: string, column: string): Promise<void> {
    const projectId = h.layer().projectId ?? "__legacy_unscoped__";
    await h.adminDb()
      .update(schema.project.tasks)
      .set({ column })
      .where(and(eq(schema.project.tasks.projectId, projectId), eq(schema.project.tasks.id, taskId)));
  }

  it("agrees that a card in a RENAMED archive lane is archived, on both surfaces", async () => {
    const store = h.store();
    await declareRenamedArchiveBoard();
    const task = await store.createTask({ description: "filed into the renamed lane" });
    await moveToLane(task.id, "vault");

    // Surface 1: the live feed the whole board is built from — it must not call this card live.
    const listed = await store.listTasks();
    expect(listed.map((row) => row.id)).not.toContain(task.id);
    const forensic = await store.listTasks({ includeArchived: true });
    const row = forensic.find((candidate) => candidate.id === task.id);
    expect(row, "the archived read must still return the card").toBeDefined();

    // Surface 2: the projection that stamps the payload carrying that same row.
    const archivedLanes = await resolveArchivedLanes(store);
    expect(archivedLanes?.has("vault")).toBe(true);
    expect(deriveTaskLifecycle(row!, archivedLanes)).toBe("archived");
    expect(withTaskLifecycle(row!, archivedLanes).lifecycle).toBe("archived");
  });

  it("keeps the projections degraded answer on the legacy id when no lanes are supplied", async () => {
    /*
    The DEGRADED ARM, asserted rather than assumed. `withTaskLifecycle` runs per row at the HTTP edge and
    stays synchronous, so a caller without a resolved set gets the built-in answer. That is a chosen trade,
    and the sentence above is where it is written down.
    */
    const store = h.store();
    await declareRenamedArchiveBoard();
    const task = await store.createTask({ description: "filed into the renamed lane, degraded read" });
    await moveToLane(task.id, "vault");
    const row = (await store.listTasks({ includeArchived: true })).find((candidate) => candidate.id === task.id)!;

    expect(deriveTaskLifecycle(row)).toBe("live");
    expect(deriveTaskLifecycle(row, new Set<string>(["archived"]))).toBe("live");
  });

  it("changes nothing on the built-in vocabulary — the regression floor", async () => {
    const store = h.store();
    const task = await store.createTask({ description: "filed away the built-in way" });
    await moveToLane(task.id, "archived");

    expect((await store.listTasks()).map((row) => row.id)).not.toContain(task.id);
    const row = (await store.listTasks({ includeArchived: true })).find((candidate) => candidate.id === task.id)!;
    expect(deriveTaskLifecycle(row)).toBe("archived");
    expect(deriveTaskLifecycle(row, await resolveArchivedLanes(store))).toBe("archived");
  });
});
