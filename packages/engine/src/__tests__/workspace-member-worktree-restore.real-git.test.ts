/*
FNXC:WorkspaceMemberRestore 2026-12-09-19:40 (RUFU-677 Step 3):
The owned restoration of a reclaimed member checkout, against a REAL git fixture.

Motivating measured failure: SANE-399/SANE-484's member worktree directories were gone; merge refused
`workspace-member-worktree-missing:<member>` forever and no verb could supply the member. These tests
pin the fence's acceptance legs:

- restore ATTACHES the existing `refs/heads/fusion/<id>`: entry.branch and the branch tip SHA are
  byte-identical after the restore (no fresh branch, no new base), and the entry's path is repointed
  at the derived member path through `mergeWorkspaceWorktreeEntry`;
- `captureWorkspaceReviewEvidence` measures the restored member afterwards (the merge-door refusal
  is genuinely discharged, not just papered over);
- a missing branch ref refuses `member-branch-absent` with NO worktree created and NO entry write;
- a live member is skipped (`worktree-live`) and left byte-identical;
- the scheduled sweep restores a review-lane card with a dead member through the same fence.

Real git is used because the whole point is that git answers for the branch; the store is the shared
recording fake, never a mock-the-world child_process.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Task } from "@fusion/core";
import { resolveWorkspaceRepoWorktreePath, resolveWorkspaceTaskWorktreeDir } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { captureWorkspaceReviewEvidence } from "../worktree/workspace-review-evidence.js";
import { createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";
import { createStore, type RecordingStore } from "./_self-healing-store-fake.js";

const describeIfGit = hasGit ? describe : describe.skip;

const TASK_ID = "FN-7001";
const BRANCH = "fusion/fn-7001";

function configureIdentity(dir: string): void {
  execSync('git config user.email "test@example.com"', { cwd: dir, stdio: "pipe" });
  execSync('git config user.name "Test"', { cwd: dir, stdio: "pipe" });
}

/** Creates the task branch in repo-a carrying its own commits; returns base and tip SHAs. */
function createTaskBranch(fx: WorkspaceFixture, repoRel: string): { baseCommitSha: string; tipSha: string } {
  const repoDir = fx.repoPath(repoRel);
  configureIdentity(repoDir);
  const baseCommitSha = fx.git(repoRel, "git rev-parse HEAD");
  const wt = path.join(repoDir, ".wt-branch");
  fx.git(repoRel, `git worktree add -b ${BRANCH} ${wt} HEAD`);
  configureIdentity(wt);
  writeFileSync(path.join(wt, "feature.txt"), "member work\n", "utf-8");
  execSync("git add feature.txt", { cwd: wt, stdio: "pipe" });
  execSync(`git commit -m "feat(${TASK_ID}): work"`, { cwd: wt, stdio: "pipe" });
  const tipSha = fx.git(repoRel, `git rev-parse ${BRANCH}`);
  fx.git(repoRel, `git worktree remove --force ${wt}`);
  return { baseCommitSha, tipSha };
}

function workspaceTask(workspaceWorktrees: Task["workspaceWorktrees"], extra: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: "Workspace task",
    column: "in-review",
    branch: BRANCH,
    worktree: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    paused: false,
    workspaceWorktrees,
    repositoryScope: { repositories: Object.keys(workspaceWorktrees ?? {}).sort(), state: "confirmed", revision: 1 },
    modifiedFiles: Object.keys(workspaceWorktrees ?? {}).sort().map((repo) => `${repo}/feature.txt`),
    createdAt: new Date().toISOString(),
    updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    ...extra,
  } as unknown as Task;
}

function makeManager(store: TaskStore, rootDir: string): SelfHealingManager {
  return new SelfHealingManager(store, { rootDir, clearMergeActive: vi.fn() } as never);
}

function auditRows(store: RecordingStore, type: string): Array<Record<string, unknown>> {
  const calls = (store.recordRunAuditEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls;
  return calls.map(([row]) => row)
    .filter((row) => (row?.type ?? row?.mutationType) === type)
    .map((row) => ({ ...(row.metadata as Record<string, unknown>), type: row.type ?? row.mutationType }));
}

describeIfGit("workspace member worktree restore (RUFU-677 Step 3)", () => {
  let fx: WorkspaceFixture;
  beforeEach(() => activeSessionRegistry.clear());
  afterEach(() => {
    activeSessionRegistry.clear();
    vi.clearAllMocks();
    fx?.cleanup();
  });

  it("restores a dead member by attaching the existing branch, keeping branch and tip byte-identical", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const { baseCommitSha, tipSha } = createTaskBranch(fx, "repo-a");
    // Simulate the reclaim: the entry points at a member path that no longer exists.
    const deadPath = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase(), "repo-a");
    const task = workspaceTask({
      "repo-a": { worktreePath: deadPath, branch: BRANCH, baseCommitSha },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const verdicts = await manager.restoreWorkspaceMemberWorktrees(TASK_ID, { source: "manual" });

    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]?.outcome).toBe("restored");
    const derived = resolveWorkspaceRepoWorktreePath(
      resolveWorkspaceTaskWorktreeDir(fx.rootDir, {}, TASK_ID), "repo-a");
    expect(existsSync(derived)).toBe(true);
    // The branch was ATTACHED, never recreated: ref and tip are byte-identical.
    expect(fx.git("repo-a", `git rev-parse ${BRANCH}`)).toBe(tipSha);
    expect(fx.git("repo-a", `git -C ${derived} rev-parse HEAD`)).toBe(tipSha);
    // The entry was repointed through the key-level merge seam; branch and base preserved.
    const entry = store.tasks.get(TASK_ID)?.workspaceWorktrees?.["repo-a"];
    expect(entry?.worktreePath).toBe(derived);
    expect(entry?.branch).toBe(BRANCH);
    expect(entry?.baseCommitSha).toBe(baseCommitSha);
    // One bounded audit row, ids/outcomes only.
    const rows = auditRows(store, "worktree:workspace-member-worktree-restored");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ taskId: TASK_ID, repoRelPath: "repo-a", outcome: "restored" });
    expect(rows[0]?.worktreePath).toBeUndefined();
  });

  it("discharges the merge-door evidence refusal: captureWorkspaceReviewEvidence measures the restored member", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const { baseCommitSha, tipSha } = createTaskBranch(fx, "repo-a");
    const deadPath = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase(), "repo-a");
    const task = workspaceTask({
      "repo-a": { worktreePath: deadPath, branch: BRANCH, baseCommitSha },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    await manager.restoreWorkspaceMemberWorktrees(TASK_ID, { source: "manual" });

    const restored = store.tasks.get(TASK_ID) as Task;
    const evidence = await captureWorkspaceReviewEvidence({ task: restored, workspaceRootDir: fx.rootDir, settings: {} });
    expect(evidence.repositories).toHaveLength(1);
    expect(evidence.repositories[0]?.repository).toBe("repo-a");
    expect(evidence.repositories[0]?.baseCommitSha).toBe(baseCommitSha);
    expect(evidence.modifiedFiles).toContain("repo-a/feature.txt");
    expect(fx.git("repo-a", `git rev-parse ${BRANCH}`)).toBe(tipSha);
  });

  it("refuses member-branch-absent when the recorded ref is gone: no worktree, no entry write", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const deadPath = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase(), "repo-a");
    const task = workspaceTask({
      "repo-a": { worktreePath: deadPath, branch: "fusion/does-not-exist", baseCommitSha: undefined },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const verdicts = await manager.restoreWorkspaceMemberWorktrees(TASK_ID, { source: "manual" });

    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]?.outcome).toBe("refused");
    expect(verdicts[0]?.refusalCode).toBe("member-branch-absent");
    expect(existsSync(deadPath)).toBe(false);
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
    const rows = auditRows(store, "worktree:workspace-member-worktree-restored");
    expect(rows[0]).toMatchObject({ outcome: "refused", refusalCode: "member-branch-absent" });
  });

  it("skips a live member without touching it (worktree-live)", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const { baseCommitSha } = createTaskBranch(fx, "repo-a");
    // A REAL linked worktree at the recorded path: the fence must not disturb it.
    fx.git("repo-a", `git worktree add ${path.join(fx.rootDir, ".task-worktree-live")} ${BRANCH}`);
    const task = workspaceTask({
      "repo-a": { worktreePath: path.join(fx.rootDir, ".task-worktree-live"), branch: BRANCH, baseCommitSha },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const verdicts = await manager.restoreWorkspaceMemberWorktrees(TASK_ID, { source: "manual" });

    expect(verdicts[0]?.outcome).toBe("skipped");
    expect(verdicts[0]?.refusalCode).toBe("worktree-live");
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
    expect(existsSync(path.join(fx.rootDir, ".task-worktree-live"))).toBe(true);
    const rows = auditRows(store, "worktree:workspace-member-worktree-restored");
    expect(rows[0]).toMatchObject({ outcome: "skipped", refusalCode: "worktree-live" });
  });

  it("refuses a user-paused card without touching any member", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const { baseCommitSha } = createTaskBranch(fx, "repo-a");
    const deadPath = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase(), "repo-a");
    const task = workspaceTask(
      { "repo-a": { worktreePath: deadPath, branch: BRANCH, baseCommitSha } },
      { userPaused: true },
    );
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const verdicts = await manager.restoreWorkspaceMemberWorktrees(TASK_ID, { source: "manual" });

    expect(verdicts[0]?.refusalCode).toBe("user-paused");
    expect(existsSync(deadPath)).toBe(false);
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
  });

  it("the scheduled sweep restores a review-lane card with a dead member through the same fence", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const { baseCommitSha, tipSha } = createTaskBranch(fx, "repo-a");
    const deadPath = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase(), "repo-a");
    const task = workspaceTask({
      "repo-a": { worktreePath: deadPath, branch: BRANCH, baseCommitSha },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const restored = await manager.reconcileWorkspaceMemberWorktreeRestorations();

    expect(restored).toBe(1);
    /*
    The derived member path IS the canonical spelling the entry already pointed at (the reclaim left
    the pointer behind, only the directory gone), so the observable repair is that the path now exists
    as a real member checkout on the unchanged branch — not a path change.
    */
    const entry = store.tasks.get(TASK_ID)?.workspaceWorktrees?.["repo-a"];
    expect(existsSync(entry?.worktreePath ?? "")).toBe(true);
    expect(fx.git("repo-a", `git rev-parse ${BRANCH}`)).toBe(tipSha);
    expect(fx.git("repo-a", `git -C ${entry?.worktreePath ?? ""} rev-parse HEAD`)).toBe(tipSha);
    // A healthy card is not a candidate: a second pass with a live member restores nothing.
    expect(await manager.reconcileWorkspaceMemberWorktreeRestorations()).toBe(0);
  });
});