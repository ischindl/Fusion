/*
FNXC:WorkspacePartialLandProof 2026-12-09-19:05 (RUFU-677 Step 2):
The partial-land sweep must never re-enqueue a workspace card on a premise it never states.

Motivating measured failure: SANE-532 emitted `task:reconcile-workspace-partial-land` with
action "re-enqueue" every 11-23 minutes for hours while `git rev-list --count HEAD..fusion/sane-532`
returned 0 in all three Saneca members — the branch was CONTAINED in every member's integration
branch, yet the sweep classified it partial/zero-landed and re-enqueued it forever.

Two contracts pinned here:
1. Containment (arm C) credits a member whose branch tip is contained in the integration branch
   with its own commits over the recorded base. A card whose every member is credited is never
   re-enqueued as landing work: across two sweep passes there is NO audit row with
   `action: "re-enqueue"` and no row with reason "partial-land"/"zero-land".
2. A member the sweep cannot credit is NAMED: one fixed reason code per member on the card's
   History line (once per episode) and on the scheduling rows' `memberReasons` metadata (ids and
   fixed enums only).
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import path from "node:path";
import type { Task } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { activeSessionRegistry } from "../agents/active-session-registry.js";
import { createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";
import { createStore, type RecordingStore } from "./_self-healing-store-fake.js";

const describeIfGit = hasGit ? describe : describe.skip;

const TASK_ID = "FN-7001";
const BRANCH = "fusion/fn-7001";

function configureIdentity(dir: string): void {
  execSync('git config user.email "test@example.com"', { cwd: dir, stdio: "pipe" });
  execSync('git config user.name "Test"', { cwd: dir, stdio: "pipe" });
}

/**
 * Builds the F1 containment shape in one member repo: the task branch forks from main carrying
 * its own commits, and main is fast-forwarded onto the branch tip. Returns the recorded base.
 * This is the fast-forward land shape — no squash commit, no landedSha, no trailer in the
 * merge-base..main window.
 */
function fastForwardLandMember(fx: WorkspaceFixture, repoRel: string): { baseCommitSha: string; branchTipSha: string } {
  const repoDir = fx.repoPath(repoRel);
  configureIdentity(repoDir);
  const baseCommitSha = fx.git(repoRel, "git rev-parse HEAD");
  const wt = path.join(repoDir, ".wt-containment");
  fx.git(repoRel, `git worktree add -b ${BRANCH} ${wt} HEAD`);
  configureIdentity(wt);
  writeFileSync(path.join(wt, "feature.txt"), "contained work\n", "utf-8");
  execSync("git add feature.txt", { cwd: wt, stdio: "pipe" });
  execSync(`git commit -m "feat(${TASK_ID}): work"`, { cwd: wt, stdio: "pipe" });
  const branchTipSha = fx.git(repoRel, `git rev-parse ${BRANCH}`);
  fx.git(repoRel, `git worktree remove --force ${wt}`);
  // The fast-forward land: main now contains the branch tip itself.
  fx.git(repoRel, `git merge --ff-only ${BRANCH}`);
  return { baseCommitSha, branchTipSha };
}

/** Leaves a member's branch ahead of main (never merged) — the classic retryable shape. */
function addRepoBranch(fx: WorkspaceFixture, repoRel: string, content: string): void {
  const repoDir = fx.repoPath(repoRel);
  const wt = path.join(repoDir, ".wt-branch");
  fx.git(repoRel, `git worktree add -b ${BRANCH} ${wt} HEAD`);
  configureIdentity(wt);
  writeFileSync(path.join(wt, "feature.txt"), content, "utf-8");
  execSync("git add feature.txt", { cwd: wt, stdio: "pipe" });
  execSync(`git commit -m "feat(${TASK_ID}): add"`, { cwd: wt, stdio: "pipe" });
  fx.git(repoRel, `git worktree remove --force ${wt}`);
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

function makeManager(store: TaskStore, rootDir: string, opts: Record<string, unknown> = {}): SelfHealingManager {
  return new SelfHealingManager(store, { rootDir, clearMergeActive: vi.fn(), ...opts } as never);
}

function auditRows(store: RecordingStore, type: string): Array<Record<string, unknown>> {
  const calls = (store.recordRunAuditEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls;
  return calls.map(([row]) => row)
    .filter((row) => (row?.type ?? row?.mutationType) === type)
    .map((row) => ({ ...(row.metadata as Record<string, unknown>), type: row.type ?? row.mutationType }));
}

function logSentences(store: RecordingStore, needle: string): string[] {
  return (store.logEntry as unknown as { mock: { calls: Array<[string, string]> } }).mock.calls
    .map(([, message]) => message)
    .filter((message) => message.includes(needle));
}

describeIfGit("workspace partial-land named refusals and containment credit (RUFU-677 Step 2)", () => {
  let fx: WorkspaceFixture;
  beforeEach(() => activeSessionRegistry.clear());
  afterEach(() => {
    activeSessionRegistry.clear();
    vi.clearAllMocks();
    fx?.cleanup();
  });

  it("credits a fully contained card and records ZERO landing re-enqueues across two passes", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const { baseCommitSha, branchTipSha } = fastForwardLandMember(fx, "repo-a");
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, baseCommitSha },
    });
    const store = createStore([task]);
    // enqueueMerge deliberately NOT wired: the sweep must still never classify this card as
    // carrying unlanded work, and with no queue the finalize hand-off stays a stated no-op.
    const manager = makeManager(store, fx.rootDir);

    await manager.reconcileWorkspacePartialLands();
    await manager.reconcileWorkspacePartialLands();

    const rows = auditRows(store, "task:reconcile-workspace-partial-land");
    // No re-enqueue premised on unlanded work, ever.
    expect(rows.some((row) => row.action === "re-enqueue")).toBe(false);
    expect(rows.some((row) => row.reason === "partial-land" || row.reason === "zero-land")).toBe(false);
    // Every member is credited: the card is neither parked nor moved and names no missing member.
    const live = store.tasks.get(TASK_ID);
    expect(live?.status).not.toBe("failed");
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(logSentences(store, "members not credited")).toHaveLength(0);
    // The fixture is real: the branch really is contained with its own commits.
    expect(fx.git("repo-a", `git rev-list --count ${branchTipSha}..refs/heads/main`)).toBe("0");
  });

  it("names an uncreditable member with a fixed reason code on the History line and audit metadata", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    // repo-a: contained and credited. repo-b: branch ahead with NO recorded base — arm C is inert
    // and the member can never be credited by containment (the legacy SANE-532 entry shape).
    const { baseCommitSha } = fastForwardLandMember(fx, "repo-a");
    addRepoBranch(fx, "repo-b", "ahead work\n");
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, baseCommitSha },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir, { enqueueMerge: () => true });

    await manager.reconcileWorkspacePartialLands();
    await manager.reconcileWorkspacePartialLands();

    // The uncreditable member is named on the card exactly once per episode (two passes, one line).
    const historyLines = logSentences(store, "members not credited");
    expect(historyLines).toHaveLength(1);
    expect(historyLines[0]).toContain("repo-b (unproven-no-base-commit)");
    // The credited member is never named.
    expect(historyLines[0]).not.toContain("repo-a");
    // The scheduling row carries the bounded fixed-enum projection; repo-a is credited, repo-b named.
    const rows = auditRows(store, "task:reconcile-workspace-partial-land");
    const scheduling = rows.find((row) => Array.isArray(row.unlandedRepos) && (row.unlandedRepos as string[]).includes("repo-b"));
    expect(scheduling).toBeDefined();
    expect(scheduling?.landedRepos).toEqual(["repo-a"]);
    expect(scheduling?.memberReasons).toEqual([{ repo: "repo-b", code: "unproven-no-base-commit" }]);
    // The row still states its premise (partial-land) — a STATED reason, never an unstated one.
    expect(scheduling?.reason).toBe("partial-land");
  });

  it("names a branch-absent member with unlanded-branch-absent and keeps the FORK-A park", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    // repo-a carries a branch-less entry: probeRepoBranch reads absent → FORK-A parks failed.
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: "" },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    await manager.reconcileWorkspacePartialLands();

    const rows = auditRows(store, "task:reconcile-workspace-partial-land");
    const park = rows.find((row) => row.action === "park-failed");
    expect(park).toBeDefined();
    expect(park?.reason).toBe("branch-gone-and-unlanded");
    expect(park?.memberReasons).toEqual([{ repo: "repo-a", code: "unlanded-branch-absent" }]);
  });
});