/*
FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
The `sourceTypes` filter of `countLiveTasks` is a real SQL predicate — this pair proves its semantics
against the actual Postgres schema rather than a stub:

1. The budget's open-card count narrows to the requested creator buckets (the IN filter).
2. A row whose `source_type` is NULL never matches — an unattributed row is NOT provably this
   creator's, which is the honest answer the budget needs.
3. Soft-deleted rows are excluded by ACTIVE_TASK_FILTER even inside a matching bucket.
4. Passing `sourceTypes` does not widen the project scope: the partition predicate
   (`taskListProjectScope`) stays inside the WHERE and rows of other projects are never counted.
*/
import { afterEach, beforeAll, afterAll, beforeEach, expect, it } from "vitest";

import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";
import type { AsyncDataLayer } from "../../postgres/data-layer.js";
import * as schema from "../../postgres/schema/index.js";
import { buildTaskInsertValues, countLiveTasks, softDeleteTaskRow } from "../../task-store/async/async-persistence.js";

const OLD_ISO = "2026-11-01T00:00:00.000Z";

pgDescribe("intake budget open-card count (sourceTypes filter)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_intake_budget_count",
  });

  beforeAll(h.beforeAll);
  afterAll(h.afterAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);

  const bind = (projectId: string): AsyncDataLayer => ({ ...h.layer(), projectId });

  const seedTask = async (
    projectId: string,
    id: string,
    overrides: Record<string, unknown> = {},
  ): Promise<void> => {
    const values = buildTaskInsertValues({
      id,
      description: `seed ${projectId}/${id}`,
      column: "todo",
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: OLD_ISO,
      updatedAt: OLD_ISO,
      ...overrides,
    }, { lineageId: `lineage-${projectId}-${id}` }, projectId);
    await h.layer().db.insert(schema.project.tasks).values({
      ...values,
      projectId,
    } as never);
  };

  it("narrows to the requested buckets, excludes NULL source_type and soft-deleted rows, and keeps the project partition", async () => {
    const project = "intake-budget-count";
    const otherProject = "intake-budget-count-other";

    /* Same-project rows. */
    await seedTask(project, "IB-API-1", { sourceType: "api" });
    await seedTask(project, "IB-API-2", { sourceType: "api" });
    await seedTask(project, "IB-HEARTBEAT", { sourceType: "agent_heartbeat" });
    await seedTask(project, "IB-CLI", { sourceType: "cli" });
    await seedTask(project, "IB-UI", { sourceType: "dashboard_ui" });
    await seedTask(project, "IB-NULL-SOURCE", { sourceType: null });
    /* Soft-deleted via the canonical seam: ACTIVE_TASK_FILTER must hide it even inside a bucket. */
    await seedTask(project, "IB-DELETED", { sourceType: "api" });
    await softDeleteTaskRow(bind(project), "IB-DELETED", "2026-12-01T00:00:00.000Z");
    /* A non-intake lane: `done` never counts toward an open-card budget. */
    await seedTask(project, "IB-DONE", { sourceType: "api", column: "done" });

    /* Another project's rows with colliding ids: the partition predicate must keep them out. */
    await seedTask(otherProject, "IB-API-1", { sourceType: "api" });
    await seedTask(otherProject, "IB-HEARTBEAT", { sourceType: "agent_heartbeat" });

    /* 1. Bucket narrowing: api + agent_heartbeat only. */
    expect(await countLiveTasks(bind(project), {
      columns: ["todo", "triage"],
      sourceTypes: ["api", "agent_heartbeat"],
    })).toBe(3);

    /* 2. A bucket nobody seeded still counts zero rather than matching every row. */
    expect(await countLiveTasks(bind(project), {
      columns: ["todo", "triage"],
      sourceTypes: ["automation", "cron"],
    })).toBe(0);

    /* 3. No filter at all counts every live row of the project (control): IB-DONE is out (done lane),
       IB-DELETED is out (ACTIVE_TASK_FILTER), the other project's rows are out (partition). */
    expect(await countLiveTasks(bind(project), { columns: ["todo", "triage"] })).toBe(6);

    /* 4. The other project's rows stay invisible to this project's count. */
    expect(await countLiveTasks(bind(otherProject), {
      columns: ["todo", "triage"],
      sourceTypes: ["api", "agent_heartbeat"],
    })).toBe(2);
  });
});