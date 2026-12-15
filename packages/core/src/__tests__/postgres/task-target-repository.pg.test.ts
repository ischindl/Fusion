/**
 * STAS-286: persisted per-card target-repository declaration.
 *
 * A card whose code lives in a repository other than the board project's checkout records
 * the absolute target repository path so provisioning anchors its worktree/branch there.
 * This is the first of the three gates that must be crossed (persistence -> acquisition ->
 * executor liveness/completion); without a persisted round-trip the declaration is lost at
 * the first process restart and the card silently provisions in the wrong repo — the exact
 * STAS-259 defect where a lane was created in the board checkout instead of the engine repo.
 *
 * The declaration must be able to represent a target that does NOT exist (a card declaring a
 * not-yet-cloned repository must persist, not be rejected at write time) — provisioning is
 * the stage that fails loud, not the store.
 *
 * The raw-column test pins the snake_case mapping: a camelCase-only column would typecheck
 * but never match the Drizzle `text("target_repository")` / migration `ADD COLUMN
 * target_repository`, so the value would silently never round-trip.
 *
 * Auto-skipped in CI without PostgreSQL (pgDescribe). Red before STAS-286: TaskCreateInput had
 * no `targetRepository` field and the tasks table had no `target_repository` column, so the
 * create/read assertions below could not compile or would read back undefined.
 *
 * DECISION (RUFU-847 Step 2): no engine lifecycle path — acquisition, replan, reset, duplicate —
 * ever WRITES this field; only the operator's HTTP declaration and `updateTask` do. The
 * declaration therefore SURVIVES a Reset by design: it is operator policy about where the work
 * lives, not execution state, and silently dropping it would re-anchor the card in the project
 * checkout after a Reset — the STAS-259 symptom re-manufactured by the recovery path. The delivery
 * hazard a stale declaration could carry is bounded by the loud acquisition refusal (the declared
 * repository must exist and be a git repository before any lane is created), never by erasing the
 * operator's declaration.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from "vitest";
import {
  pgDescribe,
  createSharedPgTaskStoreTestHarness,
  type SharedPgTaskStoreHarness,
} from "../../__test-utils__/pg-test-harness.js";

const pgTest = pgDescribe;

pgTest("task targetRepository persistence (PostgreSQL)", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_target_repository",
  });

  beforeAll(h.beforeAll);
  beforeEach(h.beforeEach);
  afterEach(h.afterEach);
  afterAll(h.afterAll);

  it("creates a task with targetRepository when provided", async () => {
    const store = h.store();
    const created = await store.createTask({
      description: "Cross-repo card",
      targetRepository: "/home/dev/Fusion",
    });
    const fetched = await store.getTask(created.id);
    expect(fetched.targetRepository).toBe("/home/dev/Fusion");
  });

  it("leaves targetRepository undefined when not provided (undeclared = project's own checkout)", async () => {
    const store = h.store();
    const created = await store.createTask({ description: "Ordinary card" });
    const fetched = await store.getTask(created.id);
    expect(fetched.targetRepository).toBeUndefined();
  });

  it("persists a target repository that does not exist yet (write is not a git probe)", async () => {
    const store = h.store();
    const created = await store.createTask({
      description: "Declares a not-yet-cloned repo",
      targetRepository: "/absent/path/fusion-engine",
    });
    const fetched = await store.getTask(created.id);
    expect(fetched.targetRepository).toBe("/absent/path/fusion-engine");
  });

  it("updates targetRepository on an existing task", async () => {
    const store = h.store();
    const created = await store.createTask({ description: "To re-point", targetRepository: "/repo/a" });
    await store.updateTask(created.id, { targetRepository: "/repo/b" });
    expect((await store.getTask(created.id)).targetRepository).toBe("/repo/b");
  });

  it("clears targetRepository when updateTask sets null", async () => {
    const store = h.store();
    const created = await store.createTask({ description: "To clear", targetRepository: "/repo/a" });
    await store.updateTask(created.id, { targetRepository: null });
    expect((await store.getTask(created.id)).targetRepository).toBeUndefined();
  });

  it("treats updateTask targetRepository undefined as a no-op (never silently drops the declaration)", async () => {
    const store = h.store();
    const created = await store.createTask({ description: "Keep the declaration", targetRepository: "/repo/stable" });
    await store.updateTask(created.id, { targetRepository: undefined });
    expect((await store.getTask(created.id)).targetRepository).toBe("/repo/stable");
  });

  it("returns targetRepository values via listTasks", async () => {
    const store = h.store();
    const withTarget = await store.createTask({ description: "Cross-repo", targetRepository: "/repo/engine" });
    const withoutTarget = await store.createTask({ description: "Local" });

    const tasks = await store.listTasks();
    expect(tasks.find((task) => task.id === withTarget.id)?.targetRepository).toBe("/repo/engine");
    expect(tasks.find((task) => task.id === withoutTarget.id)?.targetRepository).toBeUndefined();
  });

  it("stores the value in the snake_case target_repository column", async () => {
    const store = h.store();
    const created = await store.createTask({ description: "Column mapping", targetRepository: "/repo/mapped" });

    const adminSql = h.adminSql();
    const rows = await adminSql`
      SELECT target_repository FROM project.tasks WHERE id = ${created.id}
    `;
    expect((rows[0] as { target_repository: string | null } | undefined)?.target_repository).toBe("/repo/mapped");
  });
});
