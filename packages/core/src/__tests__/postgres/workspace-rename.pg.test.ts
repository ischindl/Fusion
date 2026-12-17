/**
 * FNXC:WorkspaceRename 2026-12-17-13:20:
 * PostgreSQL integration coverage for the governed rename mutation (RUFU-590 Step 2): the happy
 * path proves the symptom contract — no persisted pointer outside the new root, task mirrors
 * written under `<newRoot>/.fusion/tasks`, and exactly one `project.tasks` partition for the board
 * — and the refusal paths prove a refused rename changed nothing in the registry or on disk and
 * that an injected cross-device rename failure yields `cross-device`.
 *
 * Git worktree repair is driven through the injectable runner (the spec sanctions faking the git
 * calls where a real `git worktree repair` adds no signal); the real default runner is exercised
 * in the unit suite against a real git repository.
 *
 * Skipped when PostgreSQL is unreachable (FUSION_PG_TEST_SKIP=1) so the merge gate stays green
 * without a running server.
 */
import { describe, expect, it, afterEach } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CentralCore } from "../../central/central-core.js";
import { TaskStore } from "../../store.js";
import type { RunAuditEventInput } from "../../types.js";
import { writeProjectIdentity } from "../../central/project-identity.js";
import {
  renameWorkspaceRoot,
  WorkspaceRenameRefusedError,
  type WorkspaceRenameStoreHost,
} from "../../central/workspace-rename.js";
import {
  pgDescribe,
  createTaskStoreForTest,
  type PgTestHarness,
} from "../../__test-utils__/pg-test-harness.js";

const PROJECT_ID = "proj_0123456789abcdef";

interface Fixture {
  central: CentralCore;
  store: TaskStore;
  host: WorkspaceRenameStoreHost & { auditEvents: Array<Record<string, unknown>> };
  oldRoot: string;
  adminSql: PgTestHarness["adminSql"];
  cleanup: () => Promise<void>;
}

async function makeFixture(): Promise<Fixture> {
  const h: PgTestHarness = await createTaskStoreForTest({ prefix: "wsr", projectId: PROJECT_ID });
  const dirs: string[] = [];

  const globalDir = mkdtempSync(join(tmpdir(), "wsr-global-"));
  dirs.push(globalDir);
  const central = new CentralCore(globalDir, { asyncLayer: h.layer });
  await central.init();

  const oldRoot = mkdtempSync(join(tmpdir(), "wsr-old-"));
  dirs.push(oldRoot);
  mkdirSync(join(oldRoot, ".fusion"), { recursive: true });
  writeProjectIdentity(oldRoot, { id: PROJECT_ID, createdAt: "2026-12-17T00:00:00.000Z" });
  await central.registerProject({ id: PROJECT_ID, name: "wsr-rename", path: oldRoot });

  const store = new TaskStore(oldRoot, undefined, { asyncLayer: h.layer });
  await store.init();

  const auditEvents: Array<RunAuditEventInput> = [];
  const host: WorkspaceRenameStoreHost & { auditEvents: Array<Record<string, unknown>> } = {
    auditEvents,
    listTasks: (options) => store.listTasks(options),
    updateTaskAtomic: (id, updater) => store.updateTaskAtomic(id, updater as never),
    mergeWorkspaceWorktreeEntry: (id, repoRelPath, patch) => store.mergeWorkspaceWorktreeEntry(id, repoRelPath, patch as never),
    taskDir: (id) => store.taskDir(id),
    writeTaskJsonFile: (dir, task) => store.writeTaskJsonFile(dir, task),
    recordRunAuditEvent: (input) => {
      auditEvents.push(input);
      return store.recordRunAuditEvent(input);
    },
  };

  const cleanup = async (): Promise<void> => {
    try {
      await store.close();
    } catch {
      /* best-effort */
    }
    try {
      await central.close();
    } catch {
      /* best-effort */
    }
    for (const dir of dirs) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* best-effort */
      }
    }
    await h.teardown();
  };

  return { central, store, host, oldRoot, adminSql: h.adminSql, cleanup };
}

/** The partition census the symptom verification names: `project.tasks` grouped by `project_id`. */
async function taskPartitionCounts(fixture: Fixture): Promise<Array<{ projectId: string; count: number }>> {
  const rows = await fixture.adminSql`
    SELECT project_id, count(*)::int AS count FROM project.tasks WHERE deleted_at IS NULL GROUP BY project_id
  `;
  return rows.map((row) => ({ projectId: row.project_id as string, count: Number(row.count) }));
}

describe("workspace rename pg suite wiring", () => {
  it("fixture helper is defined for the pg suite", () => {
    expect(typeof makeFixture).toBe("function");
  });
});

pgDescribe("workspace rename (PostgreSQL integration)", () => {
  let fixture: Fixture | null = null;

  afterEach(async () => {
    if (fixture) {
      await fixture.cleanup();
      fixture = null;
    }
  });

  it("happy path: pointers rebased, mirrors under the new root, one partition, ids/counts-only audit", async () => {
    fixture = await makeFixture();
    const task = await fixture.store.createTask({ description: "Card under the old root", column: "todo" });
    const worktreePath = join(fixture.oldRoot, ".fusion", "worktrees", task.id.toLowerCase());
    const sessionFile = join(fixture.oldRoot, ".fusion", "sessions", `${task.id}.jsonl`);
    await fixture.store.updateTaskAtomic(task.id, () => ({ worktree: worktreePath }));
    // `sessionFile` is task.json-only: seed the mirror the way the session lane writes it, since
    // the generic update path neither persists nor projects it.
    const seededMirror = await fixture.store.readTaskJson(fixture.store.taskDir(task.id));
    await fixture.store.writeTaskJsonFile(
      fixture.store.taskDir(task.id),
      { ...seededMirror, sessionFile } as never,
    );

    // (a) Partition fact BEFORE the rename: exactly one partition for this board.
    const partitionsBefore = await taskPartitionCounts(fixture);
    expect(partitionsBefore).toEqual([{ projectId: PROJECT_ID, count: 1 }]);

    const newRoot = join(tmpdir(), `wsr-new-${Date.now()}`);
    const repairedRepos: string[] = [];
    const result = await renameWorkspaceRoot(fixture.central, {
      projectId: PROJECT_ID,
      newPath: newRoot,
      store: fixture.host,
      repairWorktrees: async (repoPath) => {
        repairedRepos.push(repoPath);
      },
    });

    expect(result.dryRun).toBe(false);
    expect(result.mode).toBe("moved");
    expect(result.newPath).toBe(newRoot);

    // Registry and tree moved together; the identity marker traveled with the tree.
    const reread = await fixture.central.getProject(PROJECT_ID);
    expect(reread?.path).toBe(newRoot);
    expect(existsSync(fixture.oldRoot)).toBe(false);
    expect(existsSync(newRoot)).toBe(true);
    const marker = JSON.parse(readFileSync(join(newRoot, ".fusion", "project.json"), "utf8")) as { id: string };
    expect(marker.id).toBe(PROJECT_ID);

    // (a, continued) Partition census AFTER the rename: still exactly one partition, same count.
    const partitionsAfter = await taskPartitionCounts(fixture);
    expect(partitionsAfter).toEqual([{ projectId: PROJECT_ID, count: 1 }]);

    // (b) No persisted pointer outside the new root. `sessionFile` is a task.json-only field
    // (the row never projects it), so its rebased value is asserted through the mirror below.
    const tasks = await fixture.store.listTasks({ includeArchived: true });
    const renamed = tasks.find((entry) => entry.id === task.id);
    expect(renamed?.worktree).toBe(join(newRoot, ".fusion", "worktrees", task.id.toLowerCase()));

    // (c) Mirrors written under the new root, carrying no retired prefix.
    const mirrorPath = join(newRoot, ".fusion", "tasks", task.id, "task.json");
    expect(existsSync(mirrorPath)).toBe(true);
    const mirror = JSON.parse(readFileSync(mirrorPath, "utf8")) as { worktree?: string; sessionFile?: string };
    expect(mirror.worktree).toBe(join(newRoot, ".fusion", "worktrees", task.id.toLowerCase()));
    expect(mirror.sessionFile).toBe(join(newRoot, ".fusion", "sessions", `${task.id}.jsonl`));
    expect(readFileSync(mirrorPath, "utf8")).not.toContain(fixture.oldRoot);

    // The intent record is cleared only after post-verification.
    expect(existsSync(join(newRoot, ".fusion", "recovery", "project-rename.json"))).toBe(false);

    // The git repair ran once against the moved root repository.
    expect(repairedRepos).toEqual([newRoot]);

    // The audit row carries ids/counts/fixed enums only — never a path.
    expect(fixture.host.auditEvents.length).toBe(1);
    const audit = fixture.host.auditEvents[0] as { mutationType?: string; metadata?: Record<string, unknown> };
    expect(audit.mutationType).toBe("project:workspace-root-renamed");
    expect(audit.metadata?.projectId).toBe(PROJECT_ID);
    expect(audit.metadata?.outcome).toBe("renamed");
    expect(JSON.stringify(audit.metadata)).not.toContain(newRoot);
    expect(JSON.stringify(audit.metadata)).not.toContain(fixture.oldRoot);

    await fixture.cleanup();
    fixture = null;
  });

  it("reconcile mode completes a hand-moved tree: registry and pointers settle on the new root", async () => {
    fixture = await makeFixture();
    const task = await fixture.store.createTask({ description: "Hand-moved card", column: "todo" });
    const worktreePath = join(fixture.oldRoot, ".fusion", "worktrees", task.id.toLowerCase());
    await fixture.store.updateTaskAtomic(task.id, () => ({ worktree: worktreePath }));

    // The operator moved the tree in a shell: the content still carries the old prefix.
    const newRoot = join(tmpdir(), `wsr-reconcile-${Date.now()}`);
    renameSync(fixture.oldRoot, newRoot);

    // The reconcile host reads the SAME partition rows; its taskDir vocabulary is the new root.
    const host: WorkspaceRenameStoreHost = {
      listTasks: (options) => fixture!.store.listTasks(options),
      updateTaskAtomic: (id, updater) => fixture!.store.updateTaskAtomic(id, updater as never),
      mergeWorkspaceWorktreeEntry: (id, repoRelPath, patch) => fixture!.store.mergeWorkspaceWorktreeEntry(id, repoRelPath, patch as never),
      taskDir: (id) => join(newRoot, ".fusion", "tasks", id),
      writeTaskJsonFile: (dir, taskToWrite) => fixture!.store.writeTaskJsonFile(dir, taskToWrite),
      recordRunAuditEvent: () => undefined,
    };

    const result = await renameWorkspaceRoot(fixture.central, {
      projectId: PROJECT_ID,
      newPath: newRoot,
      reconcileExistingRoot: true,
      store: host,
      repairWorktrees: async () => {},
    });

    expect(result.mode).toBe("reconciled");
    const reread = await fixture.central.getProject(PROJECT_ID);
    expect(reread?.path).toBe(newRoot);
    const tasks = await fixture.store.listTasks({ includeArchived: true });
    const renamed = tasks.find((entry) => entry.id === task.id);
    expect(renamed?.worktree).toBe(join(newRoot, ".fusion", "worktrees", task.id.toLowerCase()));
    await fixture.cleanup();
    fixture = null;
  });

  it("refusal path: engine-running refuses and changes nothing", async () => {
    fixture = await makeFixture();
    const task = await fixture.store.createTask({ description: "Untouched card", column: "todo" });
    const worktreePath = join(fixture.oldRoot, ".fusion", "worktrees", task.id.toLowerCase());
    await fixture.store.updateTaskAtomic(task.id, () => ({ worktree: worktreePath }));

    const newRoot = join(tmpdir(), `wsr-refused-${Date.now()}`);
    await expect(
      renameWorkspaceRoot(fixture.central, {
        projectId: PROJECT_ID,
        newPath: newRoot,
        store: fixture.host,
        probeEngine: async () => true,
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceRenameRefusedError);
      expect((error as WorkspaceRenameRefusedError).refusal.code).toBe("engine-running");
      return true;
    });

    // Registry, tree, task row, and filesystem all unchanged.
    const reread = await fixture.central.getProject(PROJECT_ID);
    expect(reread?.path).toBe(fixture.oldRoot);
    expect(existsSync(fixture.oldRoot)).toBe(true);
    expect(existsSync(newRoot)).toBe(false);
    const tasks = await fixture.store.listTasks({ includeArchived: true });
    expect(tasks.find((entry) => entry.id === task.id)?.worktree).toBe(worktreePath);
    expect(fixture.host.auditEvents).toEqual([]);
    await fixture.cleanup();
    fixture = null;
  });

  it("injected cross-device rename failure yields cross-device and clears the intent record", async () => {
    fixture = await makeFixture();
    await fixture.store.createTask({ description: "Cross-device card", column: "todo" });

    const newRoot = join(tmpdir(), `wsr-exdev-${Date.now()}`);
    await expect(
      renameWorkspaceRoot(fixture.central, {
        projectId: PROJECT_ID,
        newPath: newRoot,
        store: fixture.host,
        moveRoot: async () => {
          const error = new Error("cross-linked device") as Error & { code?: string };
          error.code = "EXDEV";
          throw error;
        },
      }),
    ).rejects.toSatisfy((error: unknown) => {
      expect(error).toBeInstanceOf(WorkspaceRenameRefusedError);
      expect((error as WorkspaceRenameRefusedError).refusal.code).toBe("cross-device");
      return true;
    });

    // The tree did not move and the registry is untouched.
    expect(existsSync(fixture.oldRoot)).toBe(true);
    expect(existsSync(newRoot)).toBe(false);
    const reread = await fixture.central.getProject(PROJECT_ID);
    expect(reread?.path).toBe(fixture.oldRoot);
    // The refusal is total: the intent record goes with it.
    expect(existsSync(join(fixture.oldRoot, ".fusion", "recovery", "project-rename.json"))).toBe(false);
    await fixture.cleanup();
    fixture = null;
  });

  it("dry-run reports counts and mutates nothing", async () => {
    fixture = await makeFixture();
    const task = await fixture.store.createTask({ description: "Dry-run card", column: "todo" });
    await fixture.store.updateTaskAtomic(task.id, () => ({
      worktree: join(fixture!.oldRoot, ".fusion", "worktrees", task.id.toLowerCase()),
    }));

    const newRoot = join(tmpdir(), `wsr-dry-${Date.now()}`);
    const result = await renameWorkspaceRoot(fixture.central, {
      projectId: PROJECT_ID,
      newPath: newRoot,
      store: fixture.host,
      dryRun: true,
    });

    expect(result.dryRun).toBe(true);
    expect(result.movedTaskCount).toBe(1);
    expect(result.rebasedPointerCount).toBe(1);
    expect(existsSync(newRoot)).toBe(false);
    const reread = await fixture.central.getProject(PROJECT_ID);
    expect(reread?.path).toBe(fixture.oldRoot);
    await fixture.cleanup();
    fixture = null;
  });
});