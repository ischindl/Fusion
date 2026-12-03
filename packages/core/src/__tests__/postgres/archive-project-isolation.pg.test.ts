import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import type { AsyncDataLayer } from "../../postgres/data-layer.js";
import * as schema from "../../postgres/schema/index.js";
import type { ArchivedTaskEntry } from "../../types.js";
import { insertTaskRow, buildTaskInsertValues, TaskIdClaimOwnershipError } from "../../task-store/async/async-persistence.js";
import { getLiveTaskColumn } from "../../task-store/async/async-comments-attachments.js";
import {
  archiveParentTaskWithLineageGate,
  deleteArchivedTaskEntry,
  filterArchivedTaskEntries,
  findArchivedTaskEntry,
  listArchivedTaskEntries,
  restoreTaskFromArchive,
} from "../../task-store/async/async-archive-lineage.js";

pgDescribe("archive project isolation", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_archive_isolation",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  it("isolates duplicate task ids across archive, delete, and restore transactions", async () => {
    /*
    FNXC:ArchiveProjectIsolation 2026-07-14-16:20:
    A shared PostgreSQL cluster permits the same task ID in separate project partitions. Prove every cold-archive read and mutation plus the live-row archive/restore transaction remains confined to its bound project, even when both projects use the identical ID.

    FNXC:ArchiveProjectIsolation 2026-12-02-09:21 (RUFU-564): on this line the CREATE path refuses the second
    project's identical id (RUFU-320's global claim table), so "permits" holds for stored rows an upgrade
    carried in, not for new writes. The duplicate-id state is forged below rather than created, and the
    refusal is asserted where it happens.
    */
    const bind = (projectId: string): AsyncDataLayer => ({ ...h.layer(), projectId });
    const projectA = bind("archive-project-a");
    const projectB = bind("archive-project-b");
    const id = "FN-SAME";
    const now = "2026-07-14T23:20:00.000Z";
    const task = (description: string) => ({
      id,
      description,
      column: "todo",
      currentStep: 0,
      createdAt: now,
      updatedAt: now,
    });
    const entry = (description: string): ArchivedTaskEntry => ({
      ...task(description),
      lineageId: `${description}-lineage`,
      column: "archived",
      dependencies: [],
      steps: [],
      log: [],
      archivedAt: now,
    } as ArchivedTaskEntry);

    await insertTaskRow(projectA, task("project A"), { lineageId: "lineage-a" });
    /*
    FNXC:ArchiveProjectIsolation 2026-12-02-09:21 (RUFU-564):
    Upstream seeded BOTH partitions with `insertTaskRow`, which was the only way to write a row when this
    file was written. RUFU-320 landed a global task-id claim table on this line, so project B's identical id
    is now refused at the claim (`TaskIdClaimOwnershipError`) before the row is ever considered — the
    fixture failed on the claim, not on anything about archiving.

    The two invariants are different and both stand, so the case asserts each at its own door: the refusal
    is asserted here (and owned end-to-end by `global-task-id-claim.pg.test.ts`), while project B's row is
    then written straight into its partition, bypassing the claim, because a duplicate id across projects
    remains a REAL state after an upgrade — migration 0096 backfills claims with `ON CONFLICT (task_id) DO
    NOTHING`, keeps one owner per string, and records the rest as the `rufu-320:cross-project-duplicate-task-ids`
    census. Proving every cold-archive read and mutation stays inside its bound project is exactly what this
    file exists for, and it cannot be proven from a state the create path no longer permits.
    */
    await expect(insertTaskRow(projectB, task("project B"), { lineageId: "lineage-b" }))
      .rejects.toThrowError(TaskIdClaimOwnershipError);
    await projectB.db.insert(schema.project.tasks).values(
      buildTaskInsertValues(task("project B"), { lineageId: "lineage-b" }, projectB.projectId) as never,
    );
    await expect(archiveParentTaskWithLineageGate(projectA, id, entry("project A"), { now }))
      .resolves.toEqual({ archived: true });
    /*
    FNXC:ArchiveProjectIsolation 2026-07-14-21:48:
    Comment, log, document, and artifact state gates must distinguish duplicate task IDs by project. Project A is archived here while project B remains live, making an unscoped first-row lookup observably wrong.
    */
    await expect(getLiveTaskColumn(h.layer().db, id, projectA.projectId)).resolves.toBe("archived");
    await expect(getLiveTaskColumn(h.layer().db, id, projectB.projectId)).resolves.toBe("todo");
    await expect(archiveParentTaskWithLineageGate(projectB, id, entry("project B"), { now }))
      .resolves.toEqual({ archived: true });

    expect((await findArchivedTaskEntry(h.layer().db, id, projectA.projectId))?.description)
      .toBe("project A");
    expect((await findArchivedTaskEntry(h.layer().db, id, projectB.projectId))?.description)
      .toBe("project B");
    expect((await listArchivedTaskEntries(h.layer().db, projectA.projectId)).map((row) => row.description))
      .toEqual(["project A"]);
    expect(await filterArchivedTaskEntries(h.layer().db, [id], projectB.projectId))
      .toEqual(new Set([id]));

    await deleteArchivedTaskEntry(h.layer().db, id, projectA.projectId);
    expect(await findArchivedTaskEntry(h.layer().db, id, projectA.projectId)).toBeUndefined();
    expect((await findArchivedTaskEntry(h.layer().db, id, projectB.projectId))?.description)
      .toBe("project B");

    await restoreTaskFromArchive(projectB, entry("project B"), { now: "2026-07-14T23:21:00.000Z" });
    const rows = await h.adminDb()
      .select({ projectId: schema.project.tasks.projectId, deletedAt: schema.project.tasks.deletedAt })
      .from(schema.project.tasks)
      .where(and(eq(schema.project.tasks.id, id), eq(schema.project.tasks.column, "archived")));
    expect(rows).toEqual(expect.arrayContaining([
      { projectId: "archive-project-a", deletedAt: now },
      { projectId: "archive-project-b", deletedAt: null },
    ]));
    expect(await findArchivedTaskEntry(h.layer().db, id, projectB.projectId)).toBeUndefined();
  });
});
