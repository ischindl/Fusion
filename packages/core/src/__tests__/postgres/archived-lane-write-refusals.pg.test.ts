/*
FNXC:RestoreArchiving 2026-12-02-14:05 (RUFU-564):

THE SURFACE THIS CARD OWES: on a board whose archive lane is RENAMED, an archived card must still refuse
every operator write — the comment post, the steering comment that rides on top of it, and the History
append — exactly as it did on the built-in board.

Why a test of its own when `archived-document-lanes.pg.test.ts` already exists: that file covers the two
guards that read `task.column` inside their own `select` (document upsert, archived-document publication).
The three paths here are the OTHER shape — they route through `getLiveTaskColumn(client, id, projectId,
archivedLanes)`, which used to be handed the closed `ARCHIVED_SENTINEL_LANES` literal set. On a renamed
lane the literal matched nothing, the helper answered `live`, and each write resolved: an operator typed a
correction into an archived card's Comments tab and it was accepted and silently gone, because the card is
excluded from every live feed that would ever read it. `addSteeringCommentImpl` is covered by the comment
case rather than beside it — it delegates to `store.addComment` and inherits that guard, so asserting both
would assert one predicate twice.

`deletedAt` stays NULL in the renamed fixture on purpose (the same trap `archived-document-lanes` records):
several guards are `column-is-archived || deletedAt != null`, so a tombstoned fixture would pass with the
resolver removed and prove nothing about the comparison under test.

RED-GREEN, measured on PostgreSQL 17 at b8b1552a6c with only the four sentinel call sites reverted to
`ARCHIVED_SENTINEL_LANES`: the three renamed-lane refusals below fail — comment, steering and History each
resolve and write — while the default-vocabulary floor and the live-lane control stay green, which is what
says the assertions bite on the rename and not on the guard being new.

Real PostgreSQL: the classification is a row read under a lane-resolution query, so a mocked store would
assert arguments and prove nothing about which rows the resolver actually matches.
*/

import { it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";

import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import * as schema from "../../postgres/schema/index.js";
import { eq, and } from "drizzle-orm";
import { TASK_LOG_READ_ONLY_SUFFIX } from "../../task-store/task-log-write-refusal.js";

pgDescribe("archived-lane write refusals survive a renamed archive lane", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_archived_write_refusal",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  /** Declares a board whose archived-role lane is `vault`, never the built-in `archived` id. */
  async function declareRenamedArchiveBoard(): Promise<void> {
    await h.store().createWorkflowDefinition({
      name: "Renamed archive (write refusals)",
      ir: {
        version: "v2",
        name: "Renamed archive (write refusals)",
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

  async function moveRow(taskId: string, patch: Record<string, unknown>): Promise<void> {
    const projectId = h.layer().projectId ?? "__legacy_unscoped__";
    await h.adminDb()
      .update(schema.project.tasks)
      .set(patch)
      .where(and(eq(schema.project.tasks.projectId, projectId), eq(schema.project.tasks.id, taskId)));
  }

  /** Comments, steering, and History all answer the same question against the same row. */
  async function expectAllThreeWritesRefused(taskId: string, label: string): Promise<void> {
    const store = h.store();
    await expect(store.addComment(taskId, "correction for an archived card", "user")).rejects.toThrow(/read-only/);
    await expect(store.addSteeringComment(taskId, "steering for an archived card", "user")).rejects.toThrow(/read-only/);
    await expect(store.logEntry(taskId, "operator attempted a History write")).rejects.toThrow(TASK_LOG_READ_ONLY_SUFFIX);
    /*
    Nothing landed, and nothing moved: a refusal that quietly rehomed the row, or that wrote the comment
    and threw afterwards, would still satisfy the throws above. The reads below are the other half.
    */
    const row = await h.adminDb()
      .select({ column: schema.project.tasks.column, comments: schema.project.tasks.comments, deletedAt: schema.project.tasks.deletedAt })
      .from(schema.project.tasks)
      .where(and(eq(schema.project.tasks.projectId, h.layer().projectId ?? "__legacy_unscoped__"), eq(schema.project.tasks.id, taskId)))
      .then((rows) => rows[0]);
    const storedComments = typeof row.comments === "string" ? JSON.parse(row.comments) : row.comments;
    expect({ label, column: row.column, commentCount: Array.isArray(storedComments) ? storedComments.length : 0 }).toEqual({
      label,
      column: label === "renamed-lane" ? "vault" : "archived",
      commentCount: 0,
    });
  }

  it("refuses comment, steering and History writes on a RENAMED archived lane", async () => {
    const store = h.store();
    await declareRenamedArchiveBoard();
    const task = await store.createTask({ description: "Filed away into a renamed archive lane" });
    // Live row, no tombstone: only the resolved lane set can classify this card as archived.
    await moveRow(task.id, { column: "vault" });

    await expectAllThreeWritesRefused(task.id, "renamed-lane");
  });

  it("keeps the same three refusals on the built-in vocabulary — the regression floor", async () => {
    const store = h.store();
    // No workflow declaration at all: the board is the built-in one and `archived` is the only answer.
    const task = await store.createTask({ description: "Filed away the built-in way" });
    await moveRow(task.id, { column: "archived", deletedAt: new Date().toISOString() });

    await expectAllThreeWritesRefused(task.id, "legacy-lane");
  });

  it("still accepts all three writes for a card the renamed board keeps live", async () => {
    /*
    The guard must not widen. A card the same board holds in a live lane is writable, even though the
    resolver is now consulted on every one of these paths — this is the case that fails if lane resolution
    is replaced by "any lane is archived", which is the mistake the opposite direction would make.
    */
    const store = h.store();
    await declareRenamedArchiveBoard();
    const task = await store.createTask({ description: "Still working, on a board with a renamed archive lane" });

    await store.addComment(task.id, "a normal comment", "user");
    await store.addSteeringComment(task.id, "a normal steering note", "user");
    await store.logEntry(task.id, "a normal History line");

    const live = await store.getTask(task.id);
    expect(live?.column).toBe("todo");
    expect((live?.comments ?? []).length).toBeGreaterThanOrEqual(2);
    expect((live?.steeringComments ?? []).length).toBe(1);
    expect((live?.log ?? []).some((entry) => entry.action === "a normal History line")).toBe(true);
  });
});
