/*
FNXC:WorkspaceArchiveRestore 2026-12-02-09:29 (RUFU-564):
The FN-9048 archive → dispose → restore regression, restored with the `archived` lifecycle role.

This block originally lived in `self-healing-workspace.test.ts` and was deleted by RUFU-517 for a defect
that was real (its dropped imports made that file throw `ReferenceError: pgDescribe is not defined` at
module load, so nothing in it was collected) on a premise that was not ("the archive APIs exist nowhere on
the store" described this fork's own deletion as upstream's design). RUFU-564 re-adopted the role and the
three symbols the block calls — `store.archiveTask`, `store.unarchiveTask` and
`registerArchiveWorkspaceWorktreeDisposer` — so the subject exists again.

It lands in its OWN file rather than back in that one because a test file that reaches PostgreSQL must say
so in its name (the `.pg.test.ts` suffix contract that `check-pg-test-naming` enforces in the blocking
static chain); quarantine there is whole-file, so a database half that misbehaves would otherwise take that
file's database-free reconciler coverage with it.

What this file claims, and what only it can claim: the archive move is DURABLE against the self-healing
sweep that most wants to move the card. Archiving disposes each sub-repo worktree through the
store-scoped seam and soft-deletes the live row; the stale lane map left behind must not read as a partial
land needing repair. Before the round trip existed, the reconciler could only be asked about a card that
was never archived, so "archive survives the sweep" was unmeasured — and an archived card that the sweep
rebounds to `todo` is precisely the data-loss shape this card exists to prevent.
*/
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import { registerArchiveWorkspaceWorktreeDisposer, type Task, type TaskStore } from "@fusion/core";
import {
  createSharedPgTaskStoreTestHarness,
  pgDescribe,
  type SharedPgTaskStoreHarness,
} from "../../../core/src/__test-utils__/pg-test-harness.js";
import { SelfHealingManager } from "../self-healing.js";
import { createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";
import { createStore } from "./_self-healing-store-fake.js";

/* Real git is required to create and remove per-repo worktrees; without it the fixture cannot state its
   own precondition, so the file skips rather than asserts nothing under a fake. */
const pgDescribeIfGit = hasGit ? pgDescribe : describe.skip;

function makeManager(store: TaskStore, rootDir: string): SelfHealingManager {
  return new SelfHealingManager(store, {
    rootDir,
    enqueueMerge: () => true,
    clearMergeActive: () => undefined,
  } as never);
}

pgDescribeIfGit("FN-9048 workspace archive restore reaches self-healing cleanly", () => {
  const h: SharedPgTaskStoreHarness = createSharedPgTaskStoreTestHarness({
    prefix: "fusion_workspace_archive_restore_e2e",
  });
  let fx: WorkspaceFixture;

  beforeAll(h.beforeAll);
  beforeEach(async () => {
    await h.beforeEach();
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
  });
  afterEach(async () => {
    fx?.cleanup();
    await h.afterEach();
  });
  afterAll(h.afterAll);

  it("archives, disposes, restores, then skips FORK-A after its stale map is reconciled", async () => {
    const store = h.store();
    const id = "FN-9048-RESTORE-E2E";
    const branch = `fusion/${id.toLowerCase()}`;
    const workspaceWorktrees: NonNullable<Task["workspaceWorktrees"]> = {};
    for (const repoRel of fx.repos) {
      const worktreePath = path.join(fx.rootDir, ".worktrees", repoRel);
      mkdirSync(path.dirname(worktreePath), { recursive: true });
      fx.git(repoRel, `git worktree add -b ${branch} ${worktreePath} HEAD`);
      workspaceWorktrees[repoRel] = { worktreePath, branch };
    }
    await store.createTaskWithReservedId(
      { description: "archive workspace restore regression", column: "in-review" },
      { taskId: id, applyDefaultWorkflowSteps: false },
    );
    /* FNXC:RepositoryScope 2026-08-23-23:59: partial-land recovery admits only CONFIRMED repository
       intent plus qualified modified evidence. This card is built through the real store, so it must
       state the same contract or the sweep never considers it. */
    await store.updateTask(id, {
      workspaceWorktrees,
      branch: undefined,
      repositoryScope: { repositories: [...fx.repos].sort(), state: "confirmed", revision: 1 },
      // Recovery is another merge door: default creation seeds pending steps and getTaskMergeBlocker refuses them.
      steps: [{ name: "Implementation", status: "done" }],
      modifiedFiles: [...fx.repos].sort().map((repo) => `${repo}/feature.txt`),
    } as never);
    /* FNXC:WorkspaceArchiveRestore 2026-10-04-15:21: Archive mutates the backing store after this point.
       Preserve the pre-archive review snapshot so the stale-map reconciler exercises its FORK-A path
       rather than a physically archived row. Generic task updates do not author repository scope, so this
       direct stale-fixture snapshot supplies the confirmed workspace intent. */
    const stalePreArchive = {
      ...structuredClone((await store.getTask(id))!),
      repositoryScope: { repositories: [...fx.repos].sort(), state: "confirmed", revision: 1 },
    };
    const unregister = registerArchiveWorkspaceWorktreeDisposer(store, async (_task, plan) => {
      for (const entry of plan) {
        fx.git(entry.repoRel, `git worktree remove --force ${entry.worktreePath}`);
        fx.git(entry.repoRel, `git branch -D ${entry.branch}`);
      }
      return { removed: plan.map((entry) => entry.repoRel), failed: [] };
    });

    try {
      await store.archiveTask(id);
      for (const repoRel of fx.repos) {
        expect(existsSync(workspaceWorktrees[repoRel]!.worktreePath)).toBe(false);
        expect(fx.git(repoRel, `git show-ref --verify --quiet refs/heads/${branch}; echo $?`)).toBe("1");
      }

      /*
      FNXC:WorkspaceArchiveRestore 2026-08-15-05:55:
      This captures the exact pre-fix resurrection shape: archive removed both branches, but the
      soft-deleted row still has the old map, and FORK-A proves the card is unrecoverable rather than
      partially landed.
      */
      const staleStore = createStore([stalePreArchive]);
      await makeManager(staleStore, fx.rootDir).reconcileWorkspacePartialLands();
      expect(staleStore.updateTask).toHaveBeenCalledWith(id, expect.objectContaining({ status: "failed" }));

      const restored = await store.unarchiveTask(id);
      expect(restored.workspaceWorktrees).toBeUndefined();
      const updateTask = vi.spyOn(store, "updateTask");
      const recordRunAuditEvent = vi.spyOn(store, "recordRunAuditEvent");
      const manager = makeManager(store, fx.rootDir);

      // The restored card is no longer a partial land: the sweep must leave it alone entirely.
      expect(await manager.reconcileWorkspacePartialLands()).toBe(0);
      expect(updateTask).not.toHaveBeenCalledWith(id, expect.objectContaining({ status: "failed" }));
      expect(recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
        mutationType: "task:reconcile-workspace-partial-land",
        metadata: expect.objectContaining({ action: "park-failed" }),
      }));
    } finally {
      unregister();
    }
  });
});
