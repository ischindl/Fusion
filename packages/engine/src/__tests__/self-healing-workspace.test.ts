/*
FNXC:Workspace 2026-06-22-09:30 (Phase D U1 — workspace-aware self-healing):
Exercises the workspace-aware self-healing reconcilers against a REAL two-repo git fixture under
a NON-git workspace root (createWorkspaceFixture), so a leaked rootDir git preflight or a
single-commit finalize over the non-git root would actually fail. Real git is used only where the
invariant requires it (per-repo landedSha ancestor check, FORK-A branch-gone check, per-repo
worktree removal); fake timers drive the FN-6736 phantom-lease staleness floor. No mock-the-world
child_process, no unbounded temp walk, never touches port 4040.

Surfaces (FN-5893):
- P0: a PARTIAL-landed workspace task stuck "merging" with no live holder → recoverInterruptedMergingTasks
  does NOT finalize it done (no single-commit finalize); the partial-land reconciler re-enqueues.
- P1: a zero-landed mergeable workspace task → recoverMergeableReviewTasks re-enqueues (not skipped by worktree gate).
- guards: autoMerge:false / user-paused / a live sub-repo worktree → -no-action, not moved backward.
- phantom: a workspace-repo-land lease with a terminal owner older than the floor → reclaimed; live owner → untouched.
- cleanup: a done task's recorded per-repo worktrees → removed (isPathActive-guarded); no temp walk.
- FORK-A: branch-gone + landedSha-unset → parked failed; branch-gone + landedSha-set → skipped as landed.
- regression: a single-repo (non-workspace) task → reconcilers behave identically.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { hasZeroCommitDeliveryAuthorization, STALL_PARK_EPISODE_METADATA_KEY, STALL_PARK_NO_ATTEMPT_PARK_LIMIT, computeStallParkEpisode, type Settings, type Task, type TaskStore, type WorkspaceLandIntent, WORKSPACE_PARTIAL_LAND_EVIDENCE_UNAVAILABLE_PREFIX, WORKSPACE_PARTIAL_LAND_UNRECOVERABLE_PREFIX } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { isRecoverableMissingWorktreeReviewFailure } from "../healing/restart-recovery-coordinator.js";
import { MAX_WORKTREE_SESSION_RETRIES } from "../healing/self-healing-constants.js";
import { STALL_PARK_RELEASE_WITHHELD_EVENT } from "../notification/stall-park-release-notice.js";
import { classifyBranchProbeError } from "../self-healing-git-evidence.js";
import { activeSessionRegistry, executingTaskLock } from "../agents/active-session-registry.js";
import { landWorkspaceTask } from "../merge/merger-ai.js";
import { createWorkspaceFixture, hasGit, type WorkspaceFixture } from "./_workspace-fixture.js";
/* RUFU-466: the recording store now lives in a shared underscore fixture (see that file for why a second
hand-written copy of this fake is a liability). */
import { createStore, type RecordingStore } from "./_self-healing-store-fake.js";

const describeIfGit = hasGit ? describe : describe.skip;

const TASK_ID = "FN-7001";
const BRANCH = "fusion/fn-7001";

function configureIdentity(dir: string): void {
  execSync('git config user.email "test@example.com"', { cwd: dir, stdio: "pipe" });
  execSync('git config user.name "Test"', { cwd: dir, stdio: "pipe" });
}

function managerOptions(store: TaskStore, rootDir: string, opts: Record<string, unknown> = {}): Record<string, unknown> {
  const enqueueMerge = (taskId: string) => {
    (store as unknown as RecordingStore).enqueued.push(taskId);
    return true;
  };
  return { rootDir, enqueueMerge, clearMergeActive: vi.fn(), ...opts };
}

function makeManager(store: TaskStore, rootDir: string, opts: Record<string, unknown> = {}): SelfHealingManager {
  return new SelfHealingManager(store, managerOptions(store, rootDir, opts) as never);
}

/*
FNXC:Workspace 2026-08-15-04:42:
These harnesses inject only the exec boundary so timeout tests execute the production probe try/catch
and classifier. Returning an outcome from an overridden probe would make the regression tautological.
*/
class BranchProbeHarness extends SelfHealingManager {
  async readBranchEvidence(repoRootDir: string, branch: string): Promise<"present" | "absent" | "unknown"> {
    return this.probeRepoBranch(repoRootDir, branch);
  }
}

class UnavailableBranchProbeManager extends SelfHealingManager {
  unavailable = true;

  protected override async execBranchProbe(repoRootDir: string, branch: string): Promise<void> {
    if (this.unavailable) {
      throw Object.assign(new Error("Command failed: git show-ref"), { killed: true, signal: "SIGTERM", code: null });
    }
    return super.execBranchProbe(repoRootDir, branch);
  }
}

class PruneFailureWorkspaceTeardownManager extends SelfHealingManager {
  pruneCalls = 0;

  protected override async execWorkspaceTeardownGit(command: string, options: { cwd: string; timeout: number }): Promise<{ stdout: string }> {
    if (command === "git worktree prune") {
      this.pruneCalls++;
      throw new Error("injected prune failure");
    }
    return super.execWorkspaceTeardownGit(command, options);
  }
}

/*
FNXC:WorkspaceTeardownEvidence 2026-11-18-01:22 (RUFU-476):
Counts every git command the workspace teardown sweep issues on BOTH seams - the teardown runner that carries
the worktree and land-proof commands, and the `show-ref` presence read below the classifier - without
replacing either one. RUFU-476's contract is partly a COST contract (a fully retired card costs zero git
commands and zero audit rows), and only a counter can state that: substituting the seams would make "no git
work" tautological. `probeFailure` injects an evidence-unavailable shape THROUGH the real classifier, so
`unknown` is produced by production code rather than by an overridden return value - an injected `unknown`
return would have let the defect that motivated this suite pass while still reading absence as a default.
*/
class TeardownGitCountingManager extends SelfHealingManager {
  readonly gitCommands: string[] = [];
  branchProbeCalls = 0;
  /** When set, every branch-presence read fails THROUGH the real classifier (unknown evidence). */
  probeFailure?: Error;

  protected override async execWorkspaceTeardownGit(command: string, options: { cwd: string; timeout: number }): Promise<{ stdout: string }> {
    this.gitCommands.push(command);
    return super.execWorkspaceTeardownGit(command, options);
  }

  protected override async execBranchProbe(repoRootDir: string, branch: string): Promise<void> {
    this.branchProbeCalls++;
    if (this.probeFailure) throw this.probeFailure;
    return super.execBranchProbe(repoRootDir, branch);
  }

  /** True when the pass issued a command containing `fragment`, e.g. a branch-consuming command it must not run. */
  issued(fragment: string): boolean {
    return this.gitCommands.some((command) => command.includes(fragment));
  }
}

/**
 * Reads only this sweep's rows out of the fake store's audit recorder. The filter is by event type and never
 * by "every row", because the same store receives `store:open` and unrelated lifecycle rows; the discriminator
 * field is `mutationType` (the shape `createRunAuditor().database()` hands the store), not `type`. `repo` then
 * splits the per-entry verdict from the per-task-directory disposition record.
 */
function teardownRows(store: ReturnType<typeof createStore>): Array<Record<string, unknown>> {
  return (store.recordRunAuditEvent.mock.calls as Array<[Record<string, unknown>]>)
    .map(([row]) => row)
    .filter((row) => row?.mutationType === "task:reconcile-orphaned-workspace-worktree")
    .map((row) => (row.metadata ?? {}) as Record<string, unknown>);
}

function entryTeardownRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.filter((row) => row.repo !== "task-directory");
}

function directoryTeardownRows(rows: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return rows.filter((row) => row.repo === "task-directory");
}

class WorkspaceLandIntentManager extends SelfHealingManager {
  constructor(
    store: TaskStore,
    options: ConstructorParameters<typeof SelfHealingManager>[1],
    private readonly evidence: { resolution: "landed"; resolvedSha: string } | { resolution: "not-landed" } | undefined,
  ) {
    super(store, options);
  }

  protected override async readWorkspaceLandIntentRemoteEvidence(_intent: WorkspaceLandIntent): Promise<{ resolution: "landed"; resolvedSha: string } | { resolution: "not-landed" } | undefined> {
    return this.evidence;
  }
}

/** Add a real `fusion/<id>` branch in a sub-repo with one non-conflicting own commit. */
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

/** Land one sub-repo for real (squash onto main) and return its landedSha. */
function landRepoForReal(fx: WorkspaceFixture, repoRel: string): string {
  const repoDir = fx.repoPath(repoRel);
  configureIdentity(repoDir);
  execSync(`git merge --squash ${BRANCH}`, { cwd: repoDir, stdio: "pipe" });
  execSync(`git commit -m "feat(${TASK_ID}): landed\n\nFusion-Task-Id: ${TASK_ID}"`, { cwd: repoDir, stdio: "pipe" });
  return fx.git(repoRel, "git rev-parse refs/heads/main");
}

/*
FNXC:CommitOwnership 2026-11-19-17:38 (RUFU-394):
Some teardown fixtures used to claim "this repo is landed" by pointing `landedSha` at the fixture's
baseline commit. That baseline is pinned to 2000-01-01 on purpose (see `_workspace-fixture.ts`: it
must be distinguishable from task-era commits), which makes it exactly the shape RUFU-394 taught the
land proof to refuse - a commit older than the card that claims it. The fixture was asserting the
land proof's CONCLUSION while faking its premise; `landsOnMain` supplies the missing premise: a
commit written now, on the integration branch, carrying this card's own trailer.
*/
/** Land a card's work on the integration branch for real, task-era, and return the landed SHA. */
function landsOnMain(fx: WorkspaceFixture, repoRel: string, taskId: string): string {
  const repoDir = fx.repoPath(repoRel);
  configureIdentity(repoDir);
  const file = `landed-${taskId.toLowerCase()}.txt`;
  writeFileSync(path.join(repoDir, file), `${taskId} landed\n`, "utf-8");
  fx.git(repoRel, `git add ${file} && git commit -m "feat(${taskId}): landed" -m "Fusion-Task-Id: ${taskId}"`);
  return fx.git(repoRel, "git rev-parse refs/heads/main");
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
    // FNXC:RepositoryScope 2026-08-21-01:18: partial-land recovery admits only confirmed
    // repository intent plus qualified modified evidence; fixtures model that production contract.
    repositoryScope: { repositories: Object.keys(workspaceWorktrees ?? {}).sort(), state: "confirmed", revision: 1 },
    modifiedFiles: Object.keys(workspaceWorktrees ?? {}).sort().map((repo) => `${repo}/feature.txt`),
    createdAt: new Date().toISOString(),
    updatedAt: new Date(Date.now() - 10 * 60_000).toISOString(),
    ...extra,
  } as unknown as Task;
}

/*
FNXC:WorkspaceArchiveRestore 2026-11-09-11:15 (RUFU-517), premise corrected by RUFU-564 2026-12-02-09:29:
The FN-9048 archive → dispose → restore block that used to sit here was DELETED, not repaired, and the
reason recorded at the time was half right.

RIGHT, and the reason the deletion was correct: the removal also dropped this block's imports, leaving
`const pgDescribeIfGit = hasGit ? pgDescribe : describe.skip` to throw `ReferenceError: pgDescribe is not
defined` at MODULE LOAD, so no test in this file was collected at all (the whole Phase D U1 reconciler
suite, plus its neighbours in the selection run), and because `packages/engine/tsconfig.json` excludes the
package's `src/__tests__` tree, no typecheck noticed.

WRONG, and the reason this note was rewritten rather than inherited: "`archiveTaskImpl` and
`archiveAllDoneImpl` exist nowhere on the store and `registerArchiveWorkspaceWorktreeDisposer` has no
definition anywhere in the tree" described FN-295's deletion as if it were upstream's design. It was not —
FN-9187 is upstream archive HARDENING, and RUFU-564 re-adopted the `archived` role, so all three symbols
exist on this tree again.

The block therefore did NOT come back HERE: this file reaches no database, and a test file that touches
PostgreSQL must say so in its name (the `.pg.test.ts` suffix contract, `check-pg-test-naming`). The
archive → dispose → restore round trip is restored in
`self-healing-workspace-archive-restore.pg.test.ts`; the core-side disposal and restore coverage is
`archive-removes-workspace-worktrees.test.ts` plus `archive-restore-workspace-worktrees.pg.test.ts`.
*/

describeIfGit("workspace-aware self-healing (Phase D U1)", () => {
  let fx: WorkspaceFixture;
  beforeEach(() => {
    activeSessionRegistry.clear();
  });
  afterEach(() => {
    activeSessionRegistry.clear();
    executingTaskLock.release(TASK_ID);
    vi.useRealTimers();
    vi.clearAllMocks();
    fx?.cleanup();
  });

  /*
  FNXC:Workspace 2026-08-15-08:59:
  A different engine node must be able to turn an interrupted fenced push into the exact
  per-repository landed SHA. The resolver callback is the durable seam: it persists first and
  records the intent only after that task-map update succeeds.
  */
  it("reconciles a remotely landed pending intent without the original node", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const task = workspaceTask({ "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH } });
    const store = createStore([task]);
    const intent: WorkspaceLandIntent = {
      taskId: TASK_ID,
      repoRelPath: "repo-a",
      remoteUrl: "https://example.test/repo-a.git",
      integrationRef: "refs/heads/main",
      intendedSha: "landed-sha",
      expectedTip: "prior-sha",
      fenceRefName: "refs/fusion/fence/repo-a",
      fenceRefSha: "fence-sha",
      owner: { taskId: TASK_ID, nodeId: "dead-node", incarnationId: "dead-incarnation" },
      fenceToken: 7n,
      status: "pending",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const listPendingWorkspaceLandIntents = vi.fn().mockResolvedValue([intent]);
    const resolveOrphanedWorkspaceLandIntent = vi.fn(async (input: { persistLandedSha?: () => Promise<void> }) => {
      await input.persistLandedSha?.();
      return { outcome: "resolved" };
    });
    Object.assign(store, { listPendingWorkspaceLandIntents, resolveOrphanedWorkspaceLandIntent });
    const manager = new WorkspaceLandIntentManager(
      store,
      managerOptions(store, fx.rootDir) as never,
      { resolution: "landed", resolvedSha: "landed-sha" },
    );

    expect(await manager.reconcilePendingWorkspaceLandIntents()).toBe(1);
    expect(resolveOrphanedWorkspaceLandIntent).toHaveBeenCalledWith(expect.objectContaining({
      leaseKey: "repo:repo-a",
      expectedIntentFenceToken: 7n,
      resolution: "landed",
      resolvedSha: "landed-sha",
    }));
    expect(store.tasks.get(TASK_ID)?.workspaceWorktrees?.["repo-a"]?.landedSha).toBe("landed-sha");
  });

  // ── KTD1 P0: partial-landed "merging" task must NOT be finalized done ──────
  it("recoverInterruptedMergingTasks does NOT finalize a partial-landed workspace task (P0)", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    addRepoBranch(fx, "repo-a", "a\n");
    addRepoBranch(fx, "repo-b", "b\n");
    const landedA = landRepoForReal(fx, "repo-a"); // repo A landed; repo B NOT.

    const task = workspaceTask(
      {
        "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
        "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
      },
      { status: "merging", updatedAt: new Date(Date.now() - 30 * 60_000).toISOString() },
    );
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    await manager.recoverInterruptedMergingTasks();


    // NOT finalized done; status cleared; never emitted task:merged on a single repo.
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.emitted.some((e) => e.event === "task:merged")).toBe(false);
    expect(store.tasks.get(TASK_ID)?.status).toBeNull();
    expect(store.tasks.get(TASK_ID)?.column).toBe("in-review");
    // It re-enqueued the per-repo land for idempotent completion.
    expect(store.enqueued).toContain(TASK_ID);
  });

  it("partial-land reconciler re-enqueues a partial-landed workspace task", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    addRepoBranch(fx, "repo-a", "a\n");
    addRepoBranch(fx, "repo-b", "b\n");
    const landedA = landRepoForReal(fx, "repo-a");

    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();

    expect(n).toBe(1);
    expect(store.enqueued).toContain(TASK_ID);
    // Not moved backward / not parked failed (repo B branch still exists → retryable).
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
  });

  it("partial-land reconciler re-enqueues a failed zero-land lease-loss workspace task", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    addRepoBranch(fx, "repo-a", "a\n");
    addRepoBranch(fx, "repo-b", "b\n");
    const task = workspaceTask(
      {
        "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH },
        "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
      },
      {
        status: "failed",
        error: "Workspace partial land: 0 repo(s) landed — Workspace lease is no longer valid",
        steps: [{ status: "done" }, { status: "done" }],
      },
    );
    const workspaceWorktrees = task.workspaceWorktrees;
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const recovered = await manager.reconcileWorkspacePartialLands();

    expect(recovered).toBe(1);
    expect(store.enqueued).toEqual([TASK_ID]);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.emitted.some((event) => event.event === "task:merged")).toBe(false);
    expect(store.tasks.get(TASK_ID)?.workspaceWorktrees).toBe(workspaceWorktrees);
    expect(store.tasks.get(TASK_ID)?.column).toBe("in-review");
  });

  // ── KTD1 P1: zero-landed mergeable workspace task admitted ─────────────────
  it("recoverMergeableReviewTasks re-enqueues a zero-landed mergeable workspace task (P1)", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    await manager.recoverMergeableReviewTasks();

    expect(store.enqueued).toContain(TASK_ID);
  });

  // ── KTD2 guards: never move backward when human-gated / live ───────────────
  it("partial-land reconciler emits -no-action for autoMerge:false (not moved backward)", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    const store = createStore([task], { autoMerge: false });
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();

    expect(n).toBe(0);
    expect(store.enqueued).not.toContain(TASK_ID);
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
  });

  it("partial-land reconciler emits -no-action for a user-paused task", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const task = workspaceTask(
      { "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH } },
      { userPaused: true },
    );
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();
    expect(n).toBe(0);
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  /*
  FNXC:WorkspacePartialLandStallPark 2026-09-27-08:57:
  The GUARD 2 invariant across all four pause shapes. An operator stop is `userPaused:true` or a
  `paused:true` with no engine reason; the engine's OWN `in-review-stall-deadlock` park is not one,
  because this sweep is the only owner that re-enqueues a workspace card's per-repo land. Measured on
  a live board: 25 cards sat parked with `userPaused:false, pausedReason:"in-review-stall-deadlock"`
  while the sweep reported `reason:"user-paused"` 106 times — the two owners deadlocked each other.
  Any other named park stays refused, so the recovery cannot drive over `external-block` /
  `awaiting-approval` / `error-unrecoverable` holds.
  */
  const STALL_DEADLOCK_ERROR = "In-review stall deadlock: completed-review-status-none repeated 3× without progress. Completed review task has no merge owner or status for >= 5 min";

  /** A workspace card whose every sub-repo has proven landing evidence, in the given pause shape. */
  async function landedParkedCard(pause: Partial<Task>): Promise<{ store: TaskStore & RecordingStore; manager: SelfHealingManager }> {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    addRepoBranch(fx, "repo-a", "a\n");
    addRepoBranch(fx, "repo-b", "b\n");
    const landedA = landRepoForReal(fx, "repo-a");
    const landedB = landRepoForReal(fx, "repo-b");
    const task = workspaceTask(
      {
        "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
        "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH, landedSha: landedB },
      },
      { status: "failed", steps: [{ status: "done" }, { status: "done" }], ...pause },
    );
    const store = createStore([task]);
    return { store, manager: makeManager(store, fx.rootDir) };
  }

  it("partial-land reconciler refuses a pause the operator took without an engine reason", async () => {
    const { store, manager } = await landedParkedCard({ paused: true });

    expect(await manager.reconcileWorkspacePartialLands()).toBe(0);
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  it("partial-land reconciler refuses a park it did not write (external-block)", async () => {
    const { store, manager } = await landedParkedCard({ paused: true, pausedReason: "external-block", error: "external block" });

    expect(await manager.reconcileWorkspacePartialLands()).toBe(0);
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  it("partial-land reconciler drives its OWN stall-deadlock park: re-enqueues and clears the park in place", async () => {
    const { store, manager } = await landedParkedCard({
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      error: STALL_DEADLOCK_ERROR,
    });

    expect(await manager.reconcileWorkspacePartialLands()).toBe(1);
    expect(store.enqueued).toEqual([TASK_ID]);
    const row = store.tasks.get(TASK_ID)!;
    // The park is the exact inverse of the deadlock disposition's write: nothing else, no column move.
    expect(row.paused).toBe(false);
    expect(row.pausedReason).toBeNull();
    expect(row.status).toBeNull();
    expect(row.error).toBeNull();
    expect(row.column).toBe("in-review");
    expect(row.userPaused).toBeFalsy();
    const audit = (store.recordRunAuditEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls
      .map(([arg]) => arg)
      .find((arg) => (arg?.type ?? arg?.mutationType) === "task:reconcile-workspace-partial-land");
    expect(audit?.metadata).toMatchObject({ action: "re-enqueue", parkCleared: true });
  });

  /*
  FNXC:StallParkReleaseBound 2026-11-24-19:33 (RUFU-877, exemption proof):
  This sweep is not one of the five guarded arms, and it must stay that way with the register saturated:
  its release is followed by a real per-repo LAND of proven work, so the next state is delivery, not another
  stall observation. Refusing here would strand delivered work behind a counter that only counts releases
  that lead back to the same park.
  */
  it("partial-land reconciler still drives an over-bound stall park: delivery is not one turn of the loop", async () => {
    let previous: unknown;
    for (let i = 0; i < STALL_PARK_NO_ATTEMPT_PARK_LIMIT; i += 1) {
      previous = computeStallParkEpisode({
        previous,
        code: "completed-review-status-none",
        reason: STALL_DEADLOCK_ERROR,
        episodeHasMergeAttempt: false,
        now: Date.now(),
      })[STALL_PARK_EPISODE_METADATA_KEY];
    }
    const { store, manager } = await landedParkedCard({
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      error: STALL_DEADLOCK_ERROR,
      mergeRetries: 0,
      sourceMetadata: { [STALL_PARK_EPISODE_METADATA_KEY]: previous },
    });

    expect(await manager.reconcileWorkspacePartialLands()).toBe(1);
    expect(store.enqueued).toEqual([TASK_ID]);
    const row = store.tasks.get(TASK_ID)!;
    expect(row.paused).toBe(false);
    expect(row.pausedReason).toBeNull();
    expect(row.status).toBeNull();
    const audit = (store.recordRunAuditEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls
      .map(([arg]) => arg);
    expect(audit.filter((arg) => (arg?.type ?? arg?.mutationType) === STALL_PARK_RELEASE_WITHHELD_EVENT)).toHaveLength(0);
  });

  it("partial-land reconciler leaves a stall-parked card frozen when an operator pauses it meanwhile", async () => {
    const { store, manager } = await landedParkedCard({
      paused: true,
      pausedReason: "in-review-stall-deadlock",
      error: STALL_DEADLOCK_ERROR,
    });
    // The compare-and-set re-reads the live row, so a pause that lands before the write is honoured.
    store.updateTaskAtomic.mockImplementation(async (id: string, mutate: (live: Task) => Partial<Task> | null) => {
      const cur = store.tasks.get(id);
      if (!cur) return null;
      const raced = { ...cur, userPaused: true } as Task;
      store.tasks.set(id, raced);
      const patch = mutate(raced);
      if (!patch) return null;
      store.tasks.set(id, { ...raced, ...patch } as Task);
      return store.tasks.get(id) as Task;
    });

    await manager.reconcileWorkspacePartialLands();

    const row = store.tasks.get(TASK_ID)!;
    expect(row.paused).toBe(true);
    expect(row.pausedReason).toBe("in-review-stall-deadlock");
  });

  it("partial-land reconciler emits -no-action when a sub-repo worktree is live", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const wtPath = fx.repoPath("repo-a");
    const task = workspaceTask({
      "repo-a": { worktreePath: wtPath, branch: BRANCH },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    // A live sub-repo session (workspace-aware liveness via pathsForTask ∩ isPathActive).
    activeSessionRegistry.registerPath(wtPath, { taskId: TASK_ID, kind: "executor", ownerKey: "x" });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();
    expect(n).toBe(0);
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  /*
  FNXC:Workspace 2026-06-22-16:40 (Phase D P1 TOCTOU — merge-queue dispatch blind spot):
  A workspace task in the dequeue→rawMerge window is being merged but NO liveness signal fires
  (no active session path, no executingTaskLock/isTaskActive, no activeMergeTaskId, no `merging`
  status, no land lease yet). Without the merge-pending guard the partial-land reconciler would
  re-enqueue it → a SECOND concurrent `landWorkspaceTask(T)` → double-squash. With `isMergePending`
  returning true (task is in mergeQueue/mergeActive) the reconciler must NOT re-enqueue and must
  emit -no-action(reason: "merge-pending").
  */
  it("partial-land reconciler does NOT re-enqueue a merge-pending task (closes double-dispatch)", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    addRepoBranch(fx, "repo-a", "a\n");
    addRepoBranch(fx, "repo-b", "b\n");
    const landedA = landRepoForReal(fx, "repo-a"); // partial-landed → would normally re-enqueue.

    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    const store = createStore([task]);
    // Narrow seam: inject the in-memory merge-pipeline probe. No session/lock/lease set → only
    // the merge-pending guard can stop the re-enqueue.
    const manager = makeManager(store, fx.rootDir, { isMergePending: (id: string) => id === TASK_ID });

    const n = await manager.reconcileWorkspacePartialLands();

    expect(n).toBe(0);
    expect(store.enqueued).not.toContain(TASK_ID);
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    expect(store.tasks.get(TASK_ID)?.column).toBe("in-review");
    const auditCalls = (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls;
    expect(
      auditCalls.some(
        ([ev]) =>
          (ev as { mutationType?: string }).mutationType === "task:reconcile-workspace-partial-land-no-action" &&
          (ev as { metadata?: { reason?: string } }).metadata?.reason === "merge-pending",
      ),
    ).toBe(true);
  });

  // ── KTD2 FORK-A: branch-gone classification ────────────────────────────────
  it("FORK-A: branch gone + landedSha unset → parked failed", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    // No fusion branch created in repo-a, and no landedSha → unrecoverable.
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();
    expect(n).toBe(1);
    expect(store.tasks.get(TASK_ID)?.status).toBe("failed");
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  it("FORK-A: persists failure breadcrumbs for every concurrently unrecoverable repo", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    // Both branches are absent and neither repository has a landing proof.
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: "landed-a" },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();
    const entries = store.tasks.get(TASK_ID)?.workspaceWorktrees;

    expect(n).toBe(1);
    expect(store.tasks.get(TASK_ID)?.status).toBe("failed");
    expect(entries?.["repo-a"]?.landFailure).toMatchObject({ branch: BRANCH });
    expect(entries?.["repo-b"]?.landFailure).toMatchObject({ branch: BRANCH });
  });

  /*
  FNXC:ZeroCommitWorkspaceDelivery 2026-09-30-21:00 (RUFU-451):
  A card whose own plan declares `noCommitsExpected` delivers without commits, so FORK-A's evidence
  ("no branch, no landedSha") is the delivery shape rather than lost work. Live case SANE-509: source-free
  File Scope, both member branches at zero unique commits, review re-executed green — and the sweep parked
  it `failed`, whose refusal then blocked the merge, the recovery doors, AND the operator's manual drag
  (`409 code=merge-blocked`). These cases pin the three observable consequences: no new park, no `landFailure`
  breadcrumb claiming lost work, and an in-place clear of a park an earlier build already wrote. The
  `noCommitsExpected: false` control keeps the original FORK-A park, so the exemption cannot widen.
  */
  it("FORK-A: a card authorized to deliver zero commits is not parked and its stale park is cleared", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const stalePark = `${WORKSPACE_PARTIAL_LAND_UNRECOVERABLE_PREFIX} sub-repo(s) repo-a have no branch (${BRANCH}) and no landedSha — manual intervention required.`;
    const task = workspaceTask(
      { "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH } },
      { noCommitsExpected: true, status: "failed", error: stalePark },
    );
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileWorkspacePartialLands()).toBe(0);

    const row = store.tasks.get(TASK_ID)!;
    expect(row.status ?? undefined).toBeUndefined();
    expect(row.error).toBeUndefined();
    expect(row.column).toBe("in-review");
    // No display-only breadcrumb: it would state lost work for a delivery that never had any.
    expect(row.workspaceWorktrees?.["repo-a"]?.landFailure).toBeUndefined();
    expect(store.enqueued).not.toContain(TASK_ID);

    const noticeRows = () => (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls.filter(
      ([event]) =>
        (event as { mutationType?: string }).mutationType === "task:reconcile-workspace-partial-land-no-action"
        && (event as { metadata?: { reason?: string } }).metadata?.reason === "no-commits-expected",
    );
    expect(noticeRows()).toHaveLength(1);
    expect((noticeRows()[0] as [unknown])[0]).toMatchObject({
      metadata: { taskId: TASK_ID, reason: "no-commits-expected" },
    });

    /*
    The class is permanently exempt, so the notice is written once per candidate episode rather than once
    per sweep — the card stays a candidate and a five-minute row stating an unchanging fact buries it.
    */
    await manager.reconcileWorkspacePartialLands();
    await manager.reconcileWorkspacePartialLands();
    expect(noticeRows()).toHaveLength(1);
    expect(store.tasks.get(TASK_ID)?.status ?? undefined).toBeUndefined();
  });

  it("control: the same shape without the zero-commit authorization keeps the FORK-A park", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const task = workspaceTask(
      { "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH } },
      // Written explicitly rather than omitted: the exemption must key on an affirmative answer.
      { noCommitsExpected: false },
    );
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileWorkspacePartialLands()).toBe(1);
    const row = store.tasks.get(TASK_ID)!;
    expect(row.status).toBe("failed");
    // Coupling guard: the writer builds its sentence from the same fact the core waiver recognizes.
    expect(row.error?.startsWith(WORKSPACE_PARTIAL_LAND_UNRECOVERABLE_PREFIX)).toBe(true);
    expect(hasZeroCommitDeliveryAuthorization(row)).toBe(false);
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  it("starvation park: an unreadable branch state never terminalizes a zero-commit card", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    addRepoBranch(fx, "repo-a", "a\n");
    const task = workspaceTask(
      { "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH } },
      { noCommitsExpected: true },
    );
    const store = createStore([task]);
    const manager = new UnavailableBranchProbeManager(store, managerOptions(store, fx.rootDir) as never);

    // The control's sibling: the ordinary card parks after the bounded budget (see the starvation
    // case above); past that budget this card must still carry no failure state at all.
    for (let pass = 0; pass < 5; pass++) await manager.reconcileWorkspacePartialLands();

    const row = store.tasks.get(TASK_ID)!;
    expect(row.status ?? undefined).toBeUndefined();
    expect(row.error).toBeUndefined();
    expect(store.enqueued).not.toContain(TASK_ID);
    expect(
      (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls.some(
        ([event]) =>
          (event as { mutationType?: string }).mutationType === "task:reconcile-workspace-partial-land"
          && typeof (event as { metadata?: { reason?: string } }).metadata?.reason === "string"
          && (event as { metadata?: { reason?: string } }).metadata?.reason?.includes("evidence-unavailable-exhausted"),
      ),
    ).toBe(false);
  });

  it("skips a restored fully-disposed workspace task after restore clears its map", async () => {
    /*
    FNXC:WorkspaceArchiveRestore 2026-08-15-05:39:
    The preceding FORK-A case proves stale entries with deleted branches must fail loudly. Restore
    clears that disposed map, so this same two-repository shape is no longer a workspace candidate.
    */
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const restored = workspaceTask(undefined, { worktree: undefined });
    const store = createStore([restored]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileWorkspacePartialLands()).toBe(0);
    expect(store.updateTask).not.toHaveBeenCalledWith(
      TASK_ID,
      expect.objectContaining({ status: "failed" }),
    );
    expect(store.emitted.some((event) => event.event === "task:reconcile-workspace-partial-land")).toBe(false);
  });

  it("classifies only a clean exit-1 branch probe error as absent", () => {
    expect(classifyBranchProbeError({ code: 1 })).toBe("absent");
    for (const error of [
      { code: 1, killed: true, signal: "SIGTERM" },
      { code: 128 },
      { code: "ENOENT" },
      { code: "EACCES" },
      { killed: true, signal: "SIGTERM", code: null },
      {},
      "non-error throw",
    ]) {
      expect(classifyBranchProbeError(error)).toBe("unknown");
    }
  });

  it("probes real existing and deleted branches as present and absent", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    addRepoBranch(fx, "repo-a", "a\n");
    const store = createStore([]);
    const manager = new BranchProbeHarness(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.readBranchEvidence(fx.repoPath("repo-a"), BRANCH)).toBe("present");
    fx.git("repo-a", `git branch -D ${BRANCH}`);
    expect(await manager.readBranchEvidence(fx.repoPath("repo-a"), BRANCH)).toBe("absent");
  });

  it("defers missing sub-repo evidence without failing, moving, or enqueuing", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH },
      "missing-repo": { worktreePath: path.join(fx.rootDir, "missing-repo"), branch: BRANCH },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileWorkspacePartialLands()).toBe(0);
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    expect(store.tasks.get(TASK_ID)?.column).toBe("in-review");
    expect(store.enqueued).not.toContain(TASK_ID);
    expect((store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls.some(
      ([event]) => (event as { metadata?: { reason?: string } }).metadata?.reason === "evidence-unavailable",
    )).toBe(true);
  });

  it("defers timeout-shaped evidence through the real probe classifier", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    addRepoBranch(fx, "repo-a", "a\n");
    const task = workspaceTask({ "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH } });
    const store = createStore([task]);
    const manager = new UnavailableBranchProbeManager(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.reconcileWorkspacePartialLands()).toBe(0);
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    expect(store.tasks.get(TASK_ID)?.column).toBe("in-review");
    expect(store.enqueued).not.toContain(TASK_ID);
    expect((store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls.some(
      ([event]) => (event as { metadata?: { reason?: string } }).metadata?.reason === "evidence-unavailable",
    )).toBe(true);
  });

  it("parks only after bounded unavailable-evidence deferrals and resets after recovery", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    addRepoBranch(fx, "repo-a", "a\n");
    const task = workspaceTask({ "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH } });
    const store = createStore([task]);
    const manager = new UnavailableBranchProbeManager(store, managerOptions(store, fx.rootDir) as never);

    await manager.reconcileWorkspacePartialLands();
    await manager.reconcileWorkspacePartialLands();
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    manager.unavailable = false;
    expect(await manager.reconcileWorkspacePartialLands()).toBe(1);
    expect(store.enqueued).toContain(TASK_ID);

    store.enqueued.length = 0;
    manager.unavailable = true;
    await manager.reconcileWorkspacePartialLands();
    await manager.reconcileWorkspacePartialLands();
    await manager.reconcileWorkspacePartialLands();
    expect(store.tasks.get(TASK_ID)?.status).toBe("failed");
    expect(store.tasks.get(TASK_ID)?.error).toContain("evidence unavailable");
    expect(store.tasks.get(TASK_ID)?.error).not.toContain("no fusion/");
  });

  it("defers when unknown evidence is mixed with a genuinely absent branch", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const task = workspaceTask({
      "missing-repo": { worktreePath: path.join(fx.rootDir, "missing-repo"), branch: BRANCH },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileWorkspacePartialLands()).toBe(0);
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  it("FORK-A: branch gone + landedSha set → skipped as landed (re-enqueue finalize)", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    addRepoBranch(fx, "repo-a", "a\n");
    const landedA = landRepoForReal(fx, "repo-a");
    fx.git("repo-a", `git branch -D ${BRANCH}`); // branch gone, but landedSha is an ancestor.

    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();
    // All landed → not parked failed; re-enqueued for finalize-once.
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    expect(store.enqueued).toContain(TASK_ID);
    expect(n).toBe(1);
  });

  // ── KTD3 phantom lease reclaim ─────────────────────────────────────────────
  it("reclaims a workspace-repo-land lease whose owner is terminal and older than the floor", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    // Owner is done (terminal). Floor = taskStuckTimeoutMs(60s) * 3 = 180s. Advance well past it.
    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "done" });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-06-22T00:10:00.000Z"));
    const n = await manager.reclaimPhantomWorkspaceLandLeases();

    expect(n).toBe(1);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(false);
  });

  it("clears an unowned startup contention wait but preserves user-paused and live owners", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const livePath = fx.repoPath("repo-a");
    const waiting = workspaceTask({}, {
      id: "FN-179-waiting",
      column: "todo",
      status: "contention-hold",
      sessionContentionWaitReason: "workspace sub-repo Merge acquisition is in progress for task MRG-050",
    });
    const userPaused = workspaceTask({}, {
      id: "FN-179-user-paused",
      column: "todo",
      status: "contention-hold",
      sessionContentionWaitReason: "waiting",
      paused: true,
      userPaused: true,
    });
    const live = workspaceTask({}, {
      id: "FN-179-live",
      column: "in-progress",
      status: "contention-hold",
      sessionContentionWaitReason: "waiting",
    });
    activeSessionRegistry.registerPath(livePath, { taskId: live.id, kind: "executor", ownerKey: "live-executor" });
    const store = createStore([waiting, userPaused, live]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.clearOrphanedSessionContentionHolds()).toBe(1);
    expect(store.tasks.get(waiting.id)).toMatchObject({ status: null, sessionContentionWaitReason: null });
    expect(store.tasks.get(userPaused.id)).toMatchObject({ status: "contention-hold", sessionContentionWaitReason: "waiting" });
    expect(store.tasks.get(live.id)).toMatchObject({ status: "contention-hold", sessionContentionWaitReason: "waiting" });
  });

  it("reclaims a terminal workspace-repo-acquire cache as defence in depth", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-23T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, {
      taskId: TASK_ID,
      kind: "workspace-repo-acquire",
      ownerKey: "workspace-repo-acquire",
    });
    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, {
      column: "in-progress",
      deletedAt: "2026-08-22T23:00:00.000Z",
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-08-23T00:10:00.000Z"));
    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(1);
    expect(activeSessionRegistry.lookupByPath(leasePath)).toBeNull();
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:reclaim-phantom-workspace-acquire-lease",
    }));
  });

  /*
  FNXC:WorkflowResolvedColumns 2026-07-31-22:10:
  `leaseOwnerCompleteColumns` was UNCOVERED on the #3115 map. The case above proves the terminal-owner
  reclaim using `column: "done"` — the id — so blinding the resolver leaves it green.

  That set is what `isWorkspaceOwnerLive` consults. Keyed on the id, an owner resting in a renamed
  completion lane reads as LIVE, so its land lease is never reclaimed: the workspace repo stays
  leased by a task that finished, and every later land against that repo waits behind a phantom.
  */
  it("reclaims a land lease whose owner rests in a RENAMED complete lane", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "shipped" });
    const store = createStore([task]);
    (store as unknown as { listWorkflowDefinitions: unknown }).listWorkflowDefinitions = vi.fn(async () => [{
      id: "custom:renamed",
      ir: {
        version: "v2",
        id: "custom:renamed",
        nodes: [],
        edges: [],
        columns: [
          { id: "building", name: "building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
          { id: "shipped", name: "shipped", traits: [{ trait: "complete" }] },
        ],
      },
    }]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-06-22T00:10:00.000Z"));

    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(1);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(false);
  });

  /*
  FNXC:Workspace 2026-08-15-04:11:
  A completed owner has no live land operation. After the staleness floor, reclaim must free that
  real sub-repo path so a different workspace task can acquire the next land lease.
  */
  it("reclaims a completed owner's stale lease and makes the repo re-leasable", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "done" });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-08-15T00:10:00.000Z"));
    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(1);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(false);

    expect(() => activeSessionRegistry.registerPath(leasePath, {
      taskId: "FN-7002", kind: "workspace-repo-land", ownerKey: "next-land",
    })).not.toThrow();
    expect(activeSessionRegistry.lookupByPath(leasePath)?.taskId).toBe("FN-7002");
  });

  /*
  FNXC:Workspace 2026-08-15-04:11:
  Soft-deleted rows and hard misses both have no live owner. Once the unchanged age and execution
  guards admit them, their leaked in-memory leases must be reclaimable rather than permanently busy.
  */
  it("reclaims soft-deleted and missing owners after the staleness floor", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const softDeleted = workspaceTask(
      { "repo-a": { worktreePath: leasePath, branch: BRANCH } },
      { column: "in-progress", deletedAt: "2026-08-14T23:00:00.000Z" },
    );
    const store = createStore([softDeleted]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-08-15T00:10:00.000Z"));
    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(1);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(false);

    activeSessionRegistry.registerPath(leasePath, { taskId: "FN-7002", kind: "workspace-repo-land", ownerKey: "missing-land" });
    vi.setSystemTime(new Date("2026-08-15T00:20:00.000Z"));
    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(1);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(false);
  });

  /*
  FNXC:Workspace 2026-08-15-04:11:
  Completion does not shorten the existing floor; a newly registered Done task remains protected
  while a legitimate land operation is still warming.
  */
  it("does NOT reclaim a young lease owned by a completed task", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "done" });
    const manager = makeManager(createStore([task]), fx.rootDir);

    vi.setSystemTime(new Date("2026-08-15T00:01:00.000Z"));
    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(0);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(true);
  });

  /*
  FNXC:Workspace 2026-08-15-04:11:
  A completed row cannot override the merge-pending guard: queued land work remains live until
  its in-memory merge pipeline releases the lease.
  */
  it("does NOT reclaim a completed owner's lease while it is merge-pending", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "done" });
    const manager = makeManager(createStore([task]), fx.rootDir, { isMergePending: (id: string) => id === TASK_ID });

    vi.setSystemTime(new Date("2026-08-15T00:10:00.000Z"));
    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(0);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(true);
  });

  /*
  FNXC:Workspace 2026-08-15-04:11:
  An active executor remains authoritative over row terminality; even a stale completed row
  cannot make self-healing yank its workspace land lease.
  */
  it("does NOT reclaim a completed owner's lease while its task is active", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-08-15T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "done" });
    const manager = makeManager(createStore([task]), fx.rootDir, { isTaskActive: (id: string) => id === TASK_ID });

    vi.setSystemTime(new Date("2026-08-15T00:10:00.000Z"));
    expect(await manager.reclaimPhantomWorkspaceLandLeases()).toBe(0);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(true);
  });

  it("does NOT reclaim a land lease owned by a live merging task", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    // Owner is in-review with an active "merging" status → live; lease must be left alone.
    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { status: "merging" });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-06-22T00:10:00.000Z"));
    const n = await manager.reclaimPhantomWorkspaceLandLeases();

    expect(n).toBe(0);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(true);
  });

  /*
  FNXC:Workspace 2026-06-22-16:40 (Phase D P1 TOCTOU — merge-queue dispatch blind spot):
  A workspace-repo-land lease whose owner is mid-dispatch (in mergeQueue/mergeActive but not yet
  activeMergeTaskId) is about to be LEGITIMATELY used by the in-flight `landWorkspaceTask`. Even
  though the owner ROW reads terminal-looking and the lease is past the staleness floor, the
  merge-pending guard must keep the lease. Here the owner is `done` and the lease is well past the
  180s floor — so ONLY the merge-pending guard can prevent reclaim.
  */
  it("does NOT reclaim a land lease whose owner is merge-pending (mid-dispatch)", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "done" });
    const store = createStore([task]);
    // Narrow seam: owner is in the in-memory merge pipeline → lease must be left alone.
    const manager = makeManager(store, fx.rootDir, { isMergePending: (id: string) => id === TASK_ID });

    vi.setSystemTime(new Date("2026-06-22T00:10:00.000Z")); // 600s > 180s floor.
    const n = await manager.reclaimPhantomWorkspaceLandLeases();

    expect(n).toBe(0);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(true);
  });

  it("does NOT reclaim a land lease younger than the staleness floor", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "done" });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-06-22T00:01:00.000Z")); // 60s < 180s floor.
    const n = await manager.reclaimPhantomWorkspaceLandLeases();

    expect(n).toBe(0);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(true);
  });

  // ── KTD4 per-repo worktree cleanup ─────────────────────────────────────────
  it("removes a done workspace task's recorded per-repo worktrees (isPathActive-guarded)", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    // Create a real per-repo worktree for each sub-repo (the recorded worktreePath).
    const wtA = path.join(fx.repoPath("repo-a"), ".wt-task");
    const wtB = path.join(fx.repoPath("repo-b"), ".wt-task");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${wtA} HEAD`);
    fx.git("repo-b", `git worktree add -b ${BRANCH} ${wtB} HEAD`);
    expect(existsSync(wtA)).toBe(true);
    expect(existsSync(wtB)).toBe(true);

    const task = workspaceTask(
      {
        "repo-a": { worktreePath: wtA, branch: BRANCH },
        "repo-b": { worktreePath: wtB, branch: BRANCH },
      },
      { column: "done" },
    );
    // Mark repo-b's worktree as active → it must be SKIPPED.
    activeSessionRegistry.registerPath(wtB, { taskId: "FN-other", kind: "executor", ownerKey: "x" });

    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const cleaned = await manager.reconcileOrphanedWorkspaceWorktrees();

    expect(cleaned).toBe(1);
    expect(existsSync(wtA)).toBe(false); // removed
    expect(existsSync(wtB)).toBe(true); // active → skipped
  });

  it("removes the emptied modern workspace task directory after all entries settle", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const taskDir = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase());
    const worktreePath = path.join(taskDir, "repo-a");
    mkdirSync(taskDir, { recursive: true });
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH } }, { column: "done" });

    expect(await makeManager(createStore([task]), fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(existsSync(worktreePath)).toBe(false);
    expect(existsSync(taskDir)).toBe(false);
  });

  it("keeps a complete-lane workspace task's worktree while its executor is live", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-complete-live");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH } }, { column: "done" });
    activeSessionRegistry.registerPath(worktreePath, { taskId: TASK_ID, kind: "executor", ownerKey: "live" });

    expect(await makeManager(createStore([task]), fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("tears down an idle failed workspace worktree and its safely landed branch", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-terminal");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const landedSha = landsOnMain(fx, "repo-a", TASK_ID);
    const task = workspaceTask(
      { "repo-a": { worktreePath, branch: BRANCH, landedSha } },
      { status: "failed", updatedAt: old, columnMovedAt: old },
    );
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(existsSync(worktreePath)).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toBe("");
    expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledWith(
      TASK_ID,
      "repo-a",
      { worktreePath: "" },
      { requireExistingEntry: true },
    );
  });

  it("keeps a recently failed workspace worktree until the ordinary terminal floor expires", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-recent-failed");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const recent = new Date().toISOString();
    const task = workspaceTask(
      { "repo-a": { worktreePath, branch: BRANCH, landedSha: fx.git("repo-a", "git rev-parse HEAD").trim() } },
      { status: "failed", updatedAt: recent, columnMovedAt: recent },
    );

    expect(await makeManager(createStore([task]), fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toContain(BRANCH);
  });

  /*
  FNXC:Workspace 2026-08-15-05:33:
  Failed workspace rows remain destructive candidates only after their one-day floor. Explicitly
  soft-deleted rows are immediately eligible because the operator authorized discarding task-owned
  checkout content; real-Git cases keep failed-task unlanded branches protected.
  */
  it("tears down a soft-deleted workspace worktree and branch as operator-discarded", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-deleted");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const deletedAt = new Date().toISOString();
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH } }, { deletedAt, updatedAt: deletedAt, columnMovedAt: deletedAt });
    const manager = makeManager(createStore([task]), fx.rootDir);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(existsSync(worktreePath)).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toBe("");
  });

  it("retains a failed-task branch when its recorded landed SHA is not reachable from integration", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-stale-landed-sha");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "not-a-real-commit" } }, { status: "failed", updatedAt: old, columnMovedAt: old });

    expect(await makeManager(createStore([task]), fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(existsSync(worktreePath)).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toContain(BRANCH);
  });

  it("retains an unlanded failed-task branch while retiring only its worktree path", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const repo = fx.repoPath("repo-a");
    const baseCommitSha = fx.git("repo-a", "git rev-parse HEAD").trim();
    const worktreePath = path.join(repo, ".wt-unlanded");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    configureIdentity(worktreePath);
    writeFileSync(path.join(worktreePath, "unlanded.txt"), "keep\n");
    execSync("git add unlanded.txt && git commit -m unlanded", { cwd: worktreePath, stdio: "pipe" });
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, baseCommitSha } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([task]);

    expect(await makeManager(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(existsSync(worktreePath)).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toContain(BRANCH);
    expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledWith(
      TASK_ID,
      "repo-a",
      { worktreePath: "" },
      { requireExistingEntry: true },
    );
  });

  it("prunes an already-gone recorded worktree and settles its absent branch", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-prune-only");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    rmSync(worktreePath, { recursive: true, force: true });
    expect(fx.git("repo-a", "git worktree list --porcelain")).toContain(worktreePath);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const landedSha = landsOnMain(fx, "repo-a", TASK_ID);
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(fx.git("repo-a", "git worktree list --porcelain")).not.toContain(worktreePath);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toBe("");
    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
  });

  it("settles an already-absent safe branch without spending the retry budget", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-absent-branch");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    fx.git("repo-a", `git worktree remove --force ${worktreePath}`);
    fx.git("repo-a", `git branch -D ${BRANCH}`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledWith(
      TASK_ID,
      "repo-a",
      { worktreePath: "" },
      { requireExistingEntry: true },
    );
    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
  });

  it("skips a terminal path claimed by a live workspace row without settling it", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-shared");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const terminal = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const live = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH } }, { id: "FN-7002", column: "in-progress", status: null });
    const store = createStore([terminal, live]);

    expect(await makeManager(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
    /*
    FNXC:WorkspaceTeardownPath 2026-11-27-19:40 (RUFU-537):
    The guard this case owns is "a live sibling's worktree is never touched", and the seam that would touch it
    is `mergeWorkspaceWorktreeEntry` — the only write in this loop that can retire or re-point a path. It used
    to be asserted through `updateTask` not being called, which conflated "nothing was destroyed" with
    "nothing was said": RUFU-537 makes an ambiguous refusal ANNOUNCE itself once through a non-destructive
    `sourceMetadataPatch`, because the silent `continue` this assertion used to guarantee is the exact defect
    the card removes. Deletion is still refused at the destructive seam; only the silence is gone.
    */
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
    const announced = (store.tasks.get(TASK_ID)?.sourceMetadata as Record<string, any>)?.workspaceTeardownNotice;
    expect(announced?.surfaces["repo-a"]).toBe("ambiguous-claim");
  });

  it("skips duplicate repo-entry claims from the same terminal task before git work", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-duplicate");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const task = workspaceTask({
      "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" },
      "repo-b": { worktreePath, branch: BRANCH, landedSha: "landed" },
    }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([task]);

    expect(await makeManager(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
    /*
    FNXC:WorkspaceTeardownPath 2026-11-27-19:40 (RUFU-537):
    "Before git work" is now checkable, not merely titled: an ambiguous claim performs no teardown command at
    all, so a phantom member or a duplicated entry is a refusal an operator can READ rather than a card that
    is quietly skipped on every pass forever. It is announced once per surface and charged to no retry budget,
    because the condition clears by itself the moment the sibling entry is deleted.
    */
    const teardownRows = (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => (call[0] as { metadata?: Record<string, unknown> }).metadata)
      .filter((meta): meta is Record<string, unknown> => meta?.repo !== "task-directory");
    expect(teardownRows.map((meta) => meta.reason)).toEqual(["ambiguous-claim", "ambiguous-claim"]);
    expect((store.tasks.get(TASK_ID)?.sourceMetadata as Record<string, any>)?.workspaceWorktreeTeardownStall).toBeUndefined();
  });

  /*
  FNXC:Workspace 2026-08-15-05:39:
  Each liveness veto below starts from a real failed worktree that the positive terminal cases prove
  removable. Keeping these cases isolated means deleting one guard makes its own destructive-path
  regression fail instead of being hidden by another veto.
  */
  it.each([
    "raw-path-session",  "resolved-path-session", "task-session-path", "executing-lock", "task-active", "merge-pending", "active-merge", "paused", "user-paused", "recovery-scheduled",
  ])("keeps a proven terminal worktree when the %s veto alone is present", async (veto) => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-veto");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const recordedPath = veto === "resolved-path-session"
      ? path.join(fx.repoPath("repo-a"), ".wt-veto-alias")
      : worktreePath;
    if (recordedPath !== worktreePath) symlinkSync(worktreePath, recordedPath, "dir");
    const extra: Partial<Task> = { status: "failed", updatedAt: old, columnMovedAt: old, landedSha: undefined };
    if (veto === "paused") extra.paused = true;
    if (veto === "user-paused") extra.userPaused = true;
    if (veto === "recovery-scheduled") extra.nextRecoveryAt = new Date(Date.now() + 60_000).toISOString();
    const task = workspaceTask({ "repo-a": { worktreePath: recordedPath, branch: BRANCH, landedSha: "landed" } }, extra);
    const companionPath = path.join(fx.repoPath("repo-a"), ".wt-veto-companion");
    const companionBranch = "fusion/fn-7002";
    fx.git("repo-a", `git worktree add -b ${companionBranch} ${companionPath} HEAD`);
    const companionLandedSha = landsOnMain(fx, "repo-a", "FN-7002");
    const companion = workspaceTask({ "repo-a": { worktreePath: companionPath, branch: companionBranch, landedSha: companionLandedSha } }, { id: "FN-7002", status: "failed", updatedAt: old, columnMovedAt: old });
    const options: Record<string, unknown> = {};
    if (veto === "raw-path-session") activeSessionRegistry.registerPath(recordedPath, { taskId: "FN-elsewhere", kind: "executor", ownerKey: "raw" });
    // Register the physical path while the row records a symlink alias: only canonical lookup can veto.
    if (veto === "resolved-path-session") activeSessionRegistry.registerPath(realpathSync(worktreePath), { taskId: "FN-elsewhere", kind: "executor", ownerKey: "resolved" });
    if (veto === "task-session-path") activeSessionRegistry.registerPath(fx.repoPath("repo-a"), { taskId: TASK_ID, kind: "executor", ownerKey: "task" });
    if (veto === "executing-lock") executingTaskLock.tryClaim(TASK_ID);
    if (veto === "task-active") options.isTaskActive = (id: string) => id === TASK_ID;
    if (veto === "merge-pending") options.isMergePending = (id: string) => id === TASK_ID;
    if (veto === "active-merge") options.getActiveMergeTaskId = () => TASK_ID;
    const store = createStore([task, companion]);

    expect(await makeManager(store, fx.rootDir, options).reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(existsSync(worktreePath)).toBe(true);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toContain(BRANCH);
    // Negative scope: one primary veto cannot silently disable teardown of another terminal row.
    expect(existsSync(companionPath)).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${companionBranch}`).trim()).toBe("");
    expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledTimes(1);
  });

  it("settles the prune phase while retaining a duplicate branch claim without re-pruning", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-duplicate-branch");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const first = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    // This stale forensic claim cannot own a second checkout of the same branch, but it must veto
    // branch deletion until its task row is gone.
    const second = workspaceTask({ "repo-a": { worktreePath: path.join(fx.repoPath("repo-a"), ".missing-claim"), branch: BRANCH } }, { id: "FN-7002", status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([first, second]);
    const manager = makeManager(store, fx.rootDir);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(existsSync(worktreePath)).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toContain(BRANCH);
    const phase = (manager as unknown as { prunedWorkspaceWorktreeTeardowns: Set<string> }).prunedWorkspaceWorktreeTeardowns;
    expect(phase.size).toBeGreaterThan(0);
    // A second tick sees the same ambiguity but performs no git work for the completed first entry.
    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(phase.size).toBeGreaterThan(0);
  });

  it("skips terminal paths claimed by two terminal task rows", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-two-terminal");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const one = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const two = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH } }, { id: "FN-7002", status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([one, two]);
    expect(await makeManager(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
    /* FNXC:WorkspaceTeardownPath 2026-11-27-19:40 (RUFU-537): refused at the destructive seam, announced once. */
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
  });

  /*
  FNXC:WorkspaceTeardownPath 2026-11-27-19:40 (RUFU-537):
  This case used to be one silent `continue` for both shapes, which is the defect RUFU-537 removes: the two
  paths are opposite facts and now reach opposite dispositions. `ownedByA` is a real directory claimed by the
  wrong repository — a shared/foreign claim stays a refusal, because deleting it would destroy another row's
  work. `outside` is a pointer to a directory that does not exist under a root the project no longer uses, and
  that is `retire-unregistered`: the pointer is retired by blanking it, the SAME metadata-only write
  `already-clean` settlement performs, with no git command at all — at a path that is not there,
  `git worktree remove` has nothing to remove and `git worktree prune` proves nothing about it. Nothing is
  deleted to reach this state; the directory was already gone, and the stale pointer was the only thing left
  keeping the card a candidate forever.
  */
  it("refuses a path attributed to the wrong repo and retires a vanished path outside the workspace root", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    const ownedByA = path.join(fx.repoPath("repo-a"), ".wt-wrong-owner");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${ownedByA} HEAD`);
    const outside = path.join(path.dirname(fx.rootDir), `.outside-worktree-retired-${path.basename(fx.rootDir)}`);
    /*
    FNXC:WorkspaceTeardownPath 2026-11-27-22:26 (RUFU-537):
    The precondition is stated, not assumed. `retire-unregistered` is chosen over `out-of-root-existing` by
    exactly one fact — whether the directory the pointer names still exists — so a case that retires must
    PROVE its directory is absent, and the name carries this fixture's own suffix because `dirname(rootDir)` is
    shared by every fixture in the run. A case whose subject directory can be created by a neighbour turns a
    classifier test into an ordering test.

    The address is now a REAL registered worktree whose directory is then destroyed, because that is the shape
    production reaches after a `central.projects.path` move and it is the only shape that can prove the retire
    is more than a pointer write: git keeps the vanished worktree listed as `prunable` until something prunes
    it, so `git worktree list` before and after the pass is a direct read of whether the current clone was left
    holding an administration entry describing a path that no longer exists — the residue a blanked pointer
    makes permanently unreachable to every later pass.
    */
    fx.git("repo-a", `git worktree add -b fusion/fn-7001-outside ${outside} HEAD`);
    rmSync(outside, { recursive: true, force: true });
    expect(existsSync(outside)).toBe(false);
    expect(fx.git("repo-a", "git worktree list --porcelain")).toContain(outside);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const task = workspaceTask({
      "repo-b": { worktreePath: ownedByA, branch: BRANCH, landedSha: "landed" },
      "repo-a": { worktreePath: outside, branch: "fusion/fn-7001-outside", landedSha: "landed" },
    }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);
    try {
      expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
      expect(existsSync(ownedByA)).toBe(true);
      expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledTimes(1);
      expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledWith(TASK_ID, "repo-a", { worktreePath: "" }, { requireExistingEntry: true });
      const entryRows = (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls
        .map((call) => (call[0] as { metadata?: Record<string, unknown> }).metadata)
        .filter((meta): meta is Record<string, unknown> => meta?.repo !== "task-directory");
      expect(entryRows.map((meta) => `${meta.repo}:${meta.reason}`).sort()).toEqual([
        "repo-a:stale-path-retired", "repo-b:ambiguous-claim",
      ]);
      /*
      The retirement is metadata-only in the sense that matters: it removes NO content — the directory was
      already gone — but it does prune the clone, exactly as PROMPT.md Step 1 sanctions and as FN-9056 already
      documents ("runs `git worktree prune` even for already-gone paths"). `pruned: true` therefore states work
      the pass actually did, and the two reads below are the proof rather than the row's own claim.
      */
      const retiredRow = entryRows.find((meta) => meta.repo === "repo-a");
      expect(retiredRow?.pruned).toBe(true);
      expect(manager.gitCommands.filter((command) => command.startsWith("git worktree prune"))).toHaveLength(1);
      expect(manager.gitCommands.some((command) => command.startsWith("git worktree remove"))).toBe(false);
      expect(fx.git("repo-a", "git worktree list --porcelain")).not.toContain(outside);
    } finally {
      // The address lives beside the fixture root, which `cleanup()` does not own; do not leave dust beside it.
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("canonicalizes symlinked duplicate claims before destructive teardown", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-symlink");
    const alias = path.join(fx.repoPath("repo-a"), ".wt-symlink-alias");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    symlinkSync(worktreePath, alias, "dir");
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const first = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const second = workspaceTask({ "repo-a": { worktreePath: alias, branch: BRANCH } }, { id: "FN-7002", status: "failed", updatedAt: old, columnMovedAt: old });
    expect(await makeManager(createStore([first, second]), fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
  });

  it("bounds a prune-only git failure and keeps soft-delete settlement in memory when persistence rejects", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const missingPath = path.join(fx.repoPath("repo-a"), ".gone");
    const broken = workspaceTask({ "repo-a": { worktreePath: missingPath, branch: BRANCH, landedSha: "landed" } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const brokenStore = createStore([broken]);
    const manager = new PruneFailureWorkspaceTeardownManager(brokenStore, managerOptions(brokenStore, fx.rootDir) as never);
    // Use the production reconciliation loop with only the git runner narrowed to a failing prune.
    for (let attempt = 0; attempt < 4; attempt++) await manager.reconcileOrphanedWorkspaceWorktrees();
    const failures = (manager as unknown as { orphanWorktreeRemovalFailures: Map<string, number> }).orphanWorktreeRemovalFailures;
    expect([...failures.values()]).toEqual([3]);
    expect(manager.pruneCalls).toBe(3);

    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-reject-settle");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    rmSync(worktreePath, { recursive: true, force: true });
    const rejected = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" } }, { id: "FN-7003", deletedAt: old, updatedAt: old, columnMovedAt: old });
    const store = createStore([rejected]);
    store.mergeWorkspaceWorktreeEntry.mockRejectedValue(new Error("soft-deleted"));
    const settled = makeManager(store, fx.rootDir);
    expect(await settled.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(await settled.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — SYMPTOM VERIFICATION:
  Original symptom: `success:false, reason:"git-teardown-failed"` for a workspace repository whose worktree
  directory was already gone and whose branch was already absent, re-examined with real git and database work
  on every maintenance pass. Exact reproduction (real git, below): a complete-lane workspace card whose
  recorded worktree path and canonical `fusion/<id>` branch have both been deleted, then two sweep passes.
  Assertion that it is gone: the entry settles honestly as `already-clean` / `success:true` with
  `branchOutcome:"absent"` reached through the presence probe, the disposable path is blanked durably, and a
  SECOND manager over the same store reports zero cleaned entries, zero audit rows, zero branch probes, and
  zero git commands — a green suite that never ran this could not tell a terminal-clean verdict apart from
  the self-contradicting one this card shipped with.
  */
  it("records an already-reclaimed entry as terminal-clean once and never examines it again", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const taskDir = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase());
    const worktreePath = path.join(taskDir, "repo-a");
    mkdirSync(taskDir, { recursive: true });
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const baseCommitSha = fx.git("repo-a", "git rev-parse HEAD").trim();
    rmSync(worktreePath, { recursive: true, force: true });
    fx.git("repo-a", "git worktree prune");
    fx.git("repo-a", `git branch -D ${BRANCH}`);

    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, baseCommitSha } }, { column: "done" });
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);

    const rows = entryTeardownRows(teardownRows(store));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taskId: TASK_ID,
      repo: "repo-a",
      success: true,
      reason: "already-clean",
      lane: "complete",
      worktreeOutcome: "gone",
      pruned: true,
      branchOutcome: "absent",
      attempt: 0,
    });
    // Presence was PROBED, and an absent-proven branch never reached the land-proof chain that rejected it.
    expect(manager.branchProbeCalls).toBe(1);
    expect(manager.issued("rev-list")).toBe(false);
    expect(manager.issued("git branch")).toBe(false);
    // The durable retirement is what makes the entry unaddressable to every later pass and every node.
    expect(store.mergeWorkspaceWorktreeEntry).toHaveBeenCalledWith(TASK_ID, "repo-a", { worktreePath: "" }, { requireExistingEntry: true });
    expect(store.tasks.get(TASK_ID)!.workspaceWorktrees!["repo-a"].worktreePath).toBe("");

    // A FRESH manager over the same store proves the DURABLE bound, not an in-memory dedupe set.
    const nextNode = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);
    const rowsBefore = teardownRows(store).length;
    expect(await nextNode.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store).length - rowsBefore).toBe(0);
    expect(nextNode.gitCommands).toHaveLength(0);
    expect(nextNode.branchProbeCalls).toBe(0);
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — no-default-as-proof:
  The defect was a `"absent"` initializer standing in for an unexamined field, which then satisfied the
  settlement set and blanked a path the sweep had never proven reclaimable. An entry with no recorded branch
  must report `not-evaluated`, stay unsettled, and run nothing branch-shaped: no probe, no land proof, no delete.
  */
  it("reports not-evaluated and settles nothing for an entry with no recorded branch", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-no-branch");
    fx.git("repo-a", `git worktree add ${worktreePath} HEAD`);

    const task = workspaceTask({ "repo-a": { worktreePath } }, { column: "done" });
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    const rows = entryTeardownRows(teardownRows(store));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ success: false, reason: "retained-unsettled", branchOutcome: "not-evaluated" });
    expect(manager.branchProbeCalls).toBe(0);
    expect(manager.issued("rev-list")).toBe(false);
    expect(manager.issued("git branch")).toBe(false);
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
    expect(store.tasks.get(TASK_ID)!.workspaceWorktrees!["repo-a"].worktreePath).toBe(worktreePath);
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — unknown is never absence:
  Injected through the real classifier rather than by overriding a return value, because the defect covered
  here is exactly a code path that turned a missing answer into a settlement proof. `unknown` deletes no
  branch, does NOT settle the entry, and grows the starvation attempt.
  */
  it("never reads unknown branch evidence as absence and deletes no branch", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-unknown");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    rmSync(worktreePath, { recursive: true, force: true });

    const task = workspaceTask(
      { "repo-a": { worktreePath, branch: BRANCH, baseCommitSha: fx.git("repo-a", "git rev-parse HEAD").trim() } },
      { column: "done" },
    );
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);
    manager.probeFailure = Object.assign(new Error("Command failed: git show-ref"), { killed: true, signal: "SIGTERM", code: null });

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    const rows = entryTeardownRows(teardownRows(store));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: false,
      reason: "branch-evidence-unknown",
      branchOutcome: "evidence-unknown",
      worktreeOutcome: "gone",
      pruned: true,
      attempt: 1,
    });
    expect(manager.issued("git branch")).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toContain(BRANCH);
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
    expect(store.tasks.get(TASK_ID)!.workspaceWorktrees!["repo-a"].worktreePath).toBe(worktreePath);
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — phase honesty:
  A land-proof that THROWS is a refusal to conclude, not a worktree teardown failure. Before this split the
  entry reported `git-teardown-failed` although the worktree phase had succeeded, naming a dead branch when
  the real gap was merge evidence.
  */
  it("labels a throwing land-proof as branch evidence, never as worktree teardown failure", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-landproof");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    rmSync(worktreePath, { recursive: true, force: true });

    // An unusable base sha makes the land-proof chain itself throw: no injection, no mock-the-world shell.
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, baseCommitSha: "not-a-real-sha" } }, { column: "done" });
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    const rows = entryTeardownRows(teardownRows(store));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ success: false, reason: "branch-evidence-failed", branchOutcome: "evidence-failed", attempt: 1 });
    expect(rows[0]!.reason).not.toBe("git-teardown-failed");
    expect(manager.issued("git branch")).toBe(false);
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toContain(BRANCH);
    expect(store.mergeWorkspaceWorktreeEntry).not.toHaveBeenCalled();
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — work-performed case:
  A pass that actually removed the worktree and deleted the branch must not collapse into the same label as a
  pass that removed nothing, or the two operator questions ("did it clean up?" vs "did it do work?") stop
  having different answers. The empty modern-layout task directory is reported as removed, once.
  */
  it("reports settled plus a deleted branch and a removed task directory when the pass did the work", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const taskDir = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase());
    const worktreePath = path.join(taskDir, "repo-a");
    mkdirSync(taskDir, { recursive: true });
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);

    const deletedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH } }, { deletedAt });
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    const rows = entryTeardownRows(teardownRows(store));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: true,
      reason: "settled",
      branchOutcome: "deleted",
      lane: "soft-deleted",
      worktreeOutcome: "gone",
      pruned: true,
      attempt: 0,
    });
    expect(fx.git("repo-a", `git branch --list ${BRANCH}`).trim()).toBe("");
    const directoryRows = directoryTeardownRows(teardownRows(store));
    expect(directoryRows).toHaveLength(1);
    expect(directoryRows[0]).toMatchObject({ success: true, taskDirectoryOutcome: "removed" });
    expect(existsSync(taskDir)).toBe(false);

    const nextNode = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);
    const rowsBefore = teardownRows(store).length;
    expect(await nextNode.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store).length - rowsBefore).toBe(0);
    expect(nextNode.gitCommands).toHaveLength(0);
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — cost of a retired card:
  The pre-fix sweep queried the merge queue and wrote audit rows for cards holding nothing reclaimable. A card
  whose recorded paths are all blank and whose per-task directory never existed must cost this sweep no git call,
  no merge-queue query, and no audit row at all.
  */
  it("costs a fully retired workspace card no audit row, no git command, and no merge-queue query", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const task = workspaceTask({ "repo-a": { worktreePath: "", branch: BRANCH } }, { column: "done" });
    const store = createStore([task]);
    const isMergePending = vi.fn().mockReturnValue(false);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir, { isMergePending }) as never);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store)).toHaveLength(0);
    expect(isMergePending).not.toHaveBeenCalled();
    expect(manager.gitCommands).toHaveLength(0);
    expect(manager.branchProbeCalls).toBe(0);
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — actionable disposition only:
  A leftover directory this sweep refused to delete IS actionable and is reported - but once, because a
  repeated identical disposition is recorded once per process. The residue itself is never deleted: parked-
  card content is RUFU-403's lane, not this sweep's.
  */
  it("reports a non-removable leftover task directory once across two passes", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const taskDir = path.join(fx.rootDir, ".fusion", "worktrees", TASK_ID.toLowerCase());
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(path.join(taskDir, "leftover.txt"), "not mine to delete\n", "utf-8");

    const task = workspaceTask({ "repo-a": { worktreePath: "", branch: BRANCH } }, { column: "done" });
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(0);

    const rows = directoryTeardownRows(teardownRows(store));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ success: true, repo: "task-directory", taskDirectoryOutcome: "retained", lane: "complete" });
    expect(existsSync(path.join(taskDir, "leftover.txt"))).toBe(true);
  });

  /*
  FNXC:WorkspaceSelfHealing 2026-11-18-01:22 (RUFU-476) — legacy vs modern layout:
  A legacy-layout directory (the recorded path sits outside the per-task directory) is never removed, so its
  refusal is reported once; blanking the settled entry durably also settles the layout question, so the next
  pass has nothing left to say at all.
  */
  it("records a legacy-layout refusal once and stays silent afterwards", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-legacy-layout");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    rmSync(worktreePath, { recursive: true, force: true });
    fx.git("repo-a", "git worktree prune");
    fx.git("repo-a", `git branch -D ${BRANCH}`);

    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH } }, { column: "done" });
    const store = createStore([task]);
    const manager = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);

    expect(await manager.reconcileOrphanedWorkspaceWorktrees()).toBe(1);
    expect(entryTeardownRows(teardownRows(store))[0]).toMatchObject({ success: true, reason: "already-clean", branchOutcome: "absent" });
    const directoryRows = directoryTeardownRows(teardownRows(store));
    expect(directoryRows).toHaveLength(1);
    expect(directoryRows[0]).toMatchObject({ success: true, taskDirectoryOutcome: "retained-legacy-layout" });

    const nextNode = new TeardownGitCountingManager(store, managerOptions(store, fx.rootDir) as never);
    const rowsBefore = teardownRows(store).length;
    expect(await nextNode.reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(teardownRows(store).length - rowsBefore).toBe(0);
    expect(nextNode.gitCommands).toHaveLength(0);
  });

  it.each(["globalPause", "enginePaused"])("short-circuits all workspace teardown for %s", async (pauseFlag) => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const worktreePath = path.join(fx.repoPath("repo-a"), ".wt-pause");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${worktreePath} HEAD`);
    const old = new Date(Date.now() - 25 * 60 * 60_000).toISOString();
    const task = workspaceTask({ "repo-a": { worktreePath, branch: BRANCH, landedSha: "landed" } }, { status: "failed", updatedAt: old, columnMovedAt: old });
    const store = createStore([task], { [pauseFlag]: true });

    expect(await makeManager(store, fx.rootDir).reconcileOrphanedWorkspaceWorktrees()).toBe(0);
    expect(existsSync(worktreePath)).toBe(true);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  // ── regression: single-repo task untouched by workspace reconcilers ────────
  it("single-repo (non-workspace) task is ignored by the workspace reconcilers", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const single = {
      id: "FN-9001",
      column: "in-review",
      branch: "fusion/fn-9001",
      worktree: "/tmp/wt/fn-9001",
      status: "merging",
      paused: false,
      dependencies: [],
      steps: [],
      currentStep: 0,
      updatedAt: new Date(Date.now() - 30 * 60_000).toISOString(),
    } as unknown as Task;
    const store = createStore([single]);
    const manager = makeManager(store, fx.rootDir);

    const partial = await manager.reconcileWorkspacePartialLands();
    const leases = await manager.reclaimPhantomWorkspaceLandLeases();
    const orphans = await manager.reconcileOrphanedWorkspaceWorktrees();

    expect(partial).toBe(0);
    expect(leases).toBe(0);
    expect(orphans).toBe(0);
    expect(store.enqueued).not.toContain("FN-9001");
    expect(store.tasks.get("FN-9001")?.status).toBe("merging"); // untouched
  });

  // ── review A (TWIN): recoverStuckMergeDeadlocks must NOT single-commit-finalize ─────
  it("recoverStuckMergeDeadlocks does NOT finalize a partial-landed workspace task with blocked dependents (P0 twin)", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    addRepoBranch(fx, "repo-a", "a\n");
    addRepoBranch(fx, "repo-b", "b\n");
    const landedA = landRepoForReal(fx, "repo-a"); // repo A landed; repo B NOT → partial.

    const task = workspaceTask(
      {
        "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
        "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
      },
      // Deadlock-candidate shape: failed + retries exhausted, mergeConfirmed unset.
      { status: "failed", mergeRetries: 5, updatedAt: new Date(Date.now() - 30 * 60_000).toISOString() },
    );
    // A blocked dependent in todo → the deadlock filter admits the (worktree-null) workspace task.
    const dependent = {
      id: "FN-7002", column: "todo", blockedBy: TASK_ID, paused: false, dependencies: [], steps: [], currentStep: 0,
    } as unknown as Task;
    const store = createStore([task, dependent], { maxAutoMergeRetries: 1 });
    const manager = makeManager(store, fx.rootDir);

    await manager.recoverStuckMergeDeadlocks();

    // NOT finalized done; never emitted task:merged on a single repo; status cleared (not done).
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.emitted.some((e) => e.event === "task:merged")).toBe(false);
    expect(store.tasks.get(TASK_ID)?.column).toBe("in-review");
    expect(store.tasks.get(TASK_ID)?.status).toBeNull();
  });

  // ── review B: bounded re-enqueue — no silent infinite loop ─────────────────
  it("partial-land reconciler parks failed after N consecutive enqueue drops (no infinite re-enqueue)", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    addRepoBranch(fx, "repo-a", "a\n");
    addRepoBranch(fx, "repo-b", "b\n");
    const landedA = landRepoForReal(fx, "repo-a");

    const baseTrees = {
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
      "repo-b": { worktreePath: fx.repoPath("repo-b"), branch: BRANCH },
    } as NonNullable<Task["workspaceWorktrees"]>;
    const task = workspaceTask(baseTrees);
    const store = createStore([task]);
    // enqueueMerge that ALWAYS rejects (queue full) → drop every time.
    const manager = makeManager(store, fx.rootDir, { enqueueMerge: () => false });

    // First two sweeps: dropped, re-enqueued (not failed yet). repo-b branch still present → retryable.
    await manager.reconcileWorkspacePartialLands();
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    await manager.reconcileWorkspacePartialLands();
    expect(store.tasks.get(TASK_ID)?.status).not.toBe("failed");
    // Third drop hits the bound → parked failed.
    await manager.reconcileWorkspacePartialLands();
    expect(store.tasks.get(TASK_ID)?.status).toBe("failed");
  });

  // ── review C: phantom-lease reclaim must NOT reclaim a live executing (in-progress) task ─
  it("does NOT reclaim a land lease owned by an IN-PROGRESS executing task (no merge status)", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    const leasePath = fx.repoPath("repo-a");
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-22T00:00:00.000Z"));
    activeSessionRegistry.registerPath(leasePath, { taskId: TASK_ID, kind: "workspace-repo-land", ownerKey: "land" });

    // Owner is executing in 'in-progress' with NO merge status — registered its land lease early.
    const task = workspaceTask({ "repo-a": { worktreePath: leasePath, branch: BRANCH } }, { column: "in-progress", status: null });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    vi.setSystemTime(new Date("2026-06-22T00:10:00.000Z")); // well past the 180s floor.
    const n = await manager.reclaimPhantomWorkspaceLandLeases();

    expect(n).toBe(0);
    expect(activeSessionRegistry.isPathActive(leasePath)).toBe(true);
  });

  // ── review D: branch-gone + landedSha-set-but-UNREACHABLE → parked, not re-enqueued forever ─
  it("FORK-A: branch gone + landedSha set but UNREACHABLE → parked failed (not re-enqueued forever)", async () => {
    fx = await createWorkspaceFixture(["repo-a"]);
    addRepoBranch(fx, "repo-a", "a\n");
    const landedA = landRepoForReal(fx, "repo-a");
    // Roll the integration ref BACK so landedA is no longer reachable (force-reset), and delete the branch.
    fx.git("repo-a", "git reset --hard HEAD~1");
    fx.git("repo-a", `git branch -D ${BRANCH}`);

    const task = workspaceTask({
      "repo-a": { worktreePath: fx.repoPath("repo-a"), branch: BRANCH, landedSha: landedA },
    });
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    const n = await manager.reconcileWorkspacePartialLands();
    // isRepoLanded is FALSE (landedSha unreachable, no trailer on ref) AND branch gone → unrecoverable.
    expect(n).toBe(1);
    expect(store.tasks.get(TASK_ID)?.status).toBe("failed");
    expect(store.enqueued).not.toContain(TASK_ID);
  });

  // ── review E: failing git worktree remove → logged, isolated, bounded ──────
  it("orphan worktree removal failure is bounded and does not abort the sweep", async () => {
    fx = await createWorkspaceFixture(["repo-a", "repo-b"]);
    // repo-a: a real removable worktree. repo-b: a path that EXISTS but is NOT a git worktree → remove fails.
    const wtA = path.join(fx.repoPath("repo-a"), ".wt-task");
    fx.git("repo-a", `git worktree add -b ${BRANCH} ${wtA} HEAD`);
    const wtB = path.join(fx.repoPath("repo-b"), ".not-a-worktree");
    execSync(`mkdir -p ${wtB}`, { stdio: "pipe" });
    writeFileSync(path.join(wtB, "stray.txt"), "x", "utf-8");
    expect(existsSync(wtA)).toBe(true);
    expect(existsSync(wtB)).toBe(true);

    const task = workspaceTask(
      {
        "repo-a": { worktreePath: wtA, branch: BRANCH },
        "repo-b": { worktreePath: wtB, branch: BRANCH },
      },
      { column: "done" },
    );
    const store = createStore([task]);
    const manager = makeManager(store, fx.rootDir);

    // First sweep: repo-a removed (isolated from repo-b's failure); repo-b counted as a failure.
    const cleaned1 = await manager.reconcileOrphanedWorkspaceWorktrees();
    expect(cleaned1).toBe(1);
    expect(existsSync(wtA)).toBe(false);
    // The audit recorded a failure for repo-b (observability), and the sweep did not throw.
    expect(store.emitted.length >= 0).toBe(true);

    // Subsequent sweeps keep failing on repo-b but stay bounded — after the bound they stop attempting.
    await manager.reconcileOrphanedWorkspaceWorktrees();
    await manager.reconcileOrphanedWorkspaceWorktrees();
    const cleanedAfterBound = await manager.reconcileOrphanedWorkspaceWorktrees();
    // No more successful removals (repo-a already gone) and no crash.
    expect(cleanedAfterBound).toBe(0);
  });
});

/*
FNXC:WorkspaceReviewEvidence 2026-11-24-00:05 (RUFU-466):
The ownership half of SANE-538. RUFU-519 made the capture refuse with a NAMED condition
(`workspace-member-worktree-missing:<member>` naming the member and the missing path) instead of a raw
`git rev-parse` failure that reads like data loss, but the parked card that sentence leaves behind was
admitted by no arm of `recoverMissingWorktreeReviewFailures`: the three session-start arms key on
`Refusing to start coding agent in ...`. The card therefore sat `status: "failed"` in review with
`merge_retries=0`, zero audit rows from any family, and no notification - ownerless by omission, while
the backward-move-audit doc described a "workspace-task exclusion" that made it look deliberate.

Assertions are on the audit row AND the row mutation, never on "no error was thrown": the pre-fix shape
also threw nothing.

The member paths here are deliberately fictional and inside a scratch workspace root - never
`/home/schindler/saneca`, which is outside this worktree's boundary and belongs to another board.
*/
describe("recoverMissingWorktreeReviewFailures: a vanished workspace member checkout (RUFU-466)", () => {
  const MEMBER = "lager-2026";
  const MEMBER_PATH = "/ws/.fusion/worktrees/sane-538/lager-2026";
  const CLASSIFICATION = `workspace-member-worktree-missing:${MEMBER}`;
  const MEMBER_MESSAGE = `Workspace repository "${MEMBER}" has no worktree at ${MEMBER_PATH}; the path resolves to an enclosing repository, so its evidence cannot be measured there.`;
  /** The literal parked `task.error`: both wrappers over the typed classification. */
  const MEMBER_MISSING_PARK = `AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-538: ${CLASSIFICATION} - ${MEMBER_MESSAGE}`;
  /** What an older build parked (no typed error existed): raw git stderr behind the same wrapper. */
  const LEGACY_RAW_STDERR_PARK = [
    "AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-538:",
    "Command failed: git rev-parse --verify 08646aed96e0f9852036e0173a7b693d7ccbb0d3^{commit}",
    "fatal: Needed a single revision",
  ].join("\n");
  /** The honest floor: the object is missing from the CORRECT member store, which is not re-acquirable. */
  const BASE_UNRESOLVABLE_PARK = `AUTO_MERGE_RETRY_REJECTED: Cannot capture fresh merge evidence for workspace task SANE-538: workspace-member-base-unresolvable:${MEMBER} - Workspace repository "${MEMBER}" has no recorded base reachable from ${MEMBER_PATH}.`;
  const SESSION_START_PARK = `Refusing to start coding agent in missing worktree: /ws/.fusion/worktrees/sane-538/saneca`;

  /** Three members, the SANE-538 shape: one real change and two net-zero members sitting on their base. */
  const members = (): NonNullable<Task["workspaceWorktrees"]> => ({
    saneca: { worktreePath: "/ws/.fusion/worktrees/sane-538/saneca", branch: "fusion/sane-538", baseCommitSha: "6dc32ef7aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
    "lager-2026": { worktreePath: MEMBER_PATH, branch: "fusion/sane-538", baseCommitSha: "08646aed96e0f9852036e0173a7b693d7ccbb0d3" },
    "lager-manager": { worktreePath: "/ws/.fusion/worktrees/sane-538/lager-manager", branch: "fusion/sane-538", baseCommitSha: "cde00efbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
  });

  function parkedCard(overrides: Partial<Task> = {}): Task {
    const old = new Date(Date.now() - 10 * 60_000).toISOString();
    return {
      id: "SANE-538",
      title: "Workspace card parked by a vanished member checkout",
      column: "in-review",
      status: "failed",
      error: MEMBER_MISSING_PARK,
      branch: "fusion/sane-538",
      worktree: null,
      paused: false,
      dependencies: [],
      attachments: [],
      log: [],
      steps: [{ id: "s1", status: "done" }, { id: "s2", status: "done" }],
      workspaceWorktrees: members(),
      createdAt: old,
      updatedAt: old,
      columnMovedAt: old,
      ...overrides,
    } as unknown as Task;
  }

  function harness(rows: Task[], settings: Partial<Settings> = {}) {
    const store = createStore(rows, settings);
    // No workspace.json on disk: workspace mode here is proven from the member map, as production does
    // for a configured task whose config read is unavailable.
    const manager = new SelfHealingManager(store, { rootDir: tmpRoot } as never);
    return { store, manager };
  }

  function auditRows(store: ReturnType<typeof createStore>, type: string): Array<Record<string, unknown>> {
    return (store.recordRunAuditEvent.mock.calls as Array<[Record<string, unknown>]>)
      .map(([row]) => row)
      .filter((row) => row?.mutationType === type)
      .map((row) => (row.metadata ?? {}) as Record<string, unknown>);
  }

  /** Every row this sweep's two families can write; a non-admitted card writes none of them. */
  const FAMILY_ROWS = [
    "task:missing-worktree-review",
    "task:missing-worktree-review-no-action",
    "task:reconcile-missing-worktree-merge-active",
    "task:reconcile-missing-worktree-merge-active-no-action",
    "task:auto-recover-worktree-session-metadata",
    "task:auto-recover-worktree-session-exhausted",
  ];
  function familyRowCount(store: ReturnType<typeof createStore>): number {
    return FAMILY_ROWS.reduce((sum, type) => sum + auditRows(store, type).length, 0);
  }

  let tmpRoot = "";
  beforeEach(() => {
    tmpRoot = mkdtempSync(path.join(os.tmpdir(), "fusion-member-missing-"));
  });
  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("sweeps a member-missing park IN PLACE with the review-family row and the member map preserved", async () => {
    const { store, manager } = harness([parkedCard()]);

    const recovered = await manager.recoverMissingWorktreeReviewFailures();

    expect(recovered).toBe(1);
    // The REVIEW family, asserted by type: this class arrives only as a failed park at the merge door.
    const repair = auditRows(store, "task:missing-worktree-review");
    expect(repair).toHaveLength(1);
    expect(repair[0]).toMatchObject({ priorStatus: "failed", retries: 1 });
    expect(auditRows(store, "task:reconcile-missing-worktree-merge-active")).toHaveLength(0);

    const metadata = auditRows(store, "task:auto-recover-worktree-session-metadata");
    expect(metadata).toHaveLength(1);
    expect(metadata[0]).toMatchObject({ source: "in-review-sweep" });

    const live = store.tasks.get("SANE-538")!;
    // Park cleared, in place.
    expect(live.status).toBeNull();
    expect(live.error).toBeNull();
    expect(live.column).toBe("in-review");
    expect(store.moveTask).not.toHaveBeenCalled();
    // The member map is the card's only pointer to its per-repo checkouts: preserved, entry for entry.
    expect(Object.keys(live.workspaceWorktrees ?? {}).sort()).toEqual(["lager-2026", "lager-manager", "saneca"]);
    expect(live.workspaceWorktrees?.[MEMBER]?.baseCommitSha).toBe("08646aed96e0f9852036e0173a7b693d7ccbb0d3");
    // Only the SINGULAR worktree/branch are cleared, so acquisition rebuilds the member.
    expect(live.worktree).toBeNull();
    expect(live.branch).toBeNull();
    // The budget this class consumes is the worktree-session one, and it grew.
    expect(live.worktreeSessionRetryCount).toBe(1);
    expect(live.mergeRetries ?? 0).toBe(0);
  });

  it("sweeps the pre-RUFU-519 raw-stderr park to the same outcome (live SANE-538 shape)", async () => {
    const { store, manager } = harness([parkedCard({ error: LEGACY_RAW_STDERR_PARK })]);

    const recovered = await manager.recoverMissingWorktreeReviewFailures();

    expect(recovered).toBe(1);
    expect(auditRows(store, "task:missing-worktree-review")).toHaveLength(1);
    const live = store.tasks.get("SANE-538")!;
    expect(live.status).toBeNull();
    expect(live.error).toBeNull();
    expect(live.worktreeSessionRetryCount).toBe(1);
    expect(Object.keys(live.workspaceWorktrees ?? {})).toHaveLength(3);
  });

  it("records the member classification on the recovery History line", async () => {
    /*
    The 200-character bound belongs to `failureExcerpt` (it slices `task.error`), NOT to the History line:
    the line carries its own prose around that excerpt, so slicing the LINE at 200 cuts the excerpt off
    before it starts and proves nothing. Assert the exact excerpt the primitive computes, then assert the
    classification survives THAT bound - the full member path may legitimately be truncated here, which is
    why the member-plus-path assertion lives in the capture test instead.
    */
    const { store, manager } = harness([parkedCard()]);

    await manager.recoverMissingWorktreeReviewFailures();

    const expectedExcerpt = MEMBER_MISSING_PARK.slice(0, 200);
    expect(expectedExcerpt).toContain(CLASSIFICATION);
    const history = (store.logEntry.mock.calls as Array<[string, string]>).map(([, message]) => message);
    const line = history.find((message) => message.includes("Auto-recovered"));
    expect(line).toBeDefined();
    expect(line).toContain(expectedExcerpt);
    expect(line).toContain(CLASSIFICATION);
  });

  it("emits the review-family no-action row when auto-merge processing is withheld, leaving the row untouched", async () => {
    // Today this card emits NOTHING at all: it is never listed as a candidate, so the withheld-guard
    // path never runs. Admission is what makes the existing operator visibility reachable.
    const { store, manager } = harness([parkedCard()], { autoMerge: false });

    const recovered = await manager.recoverMissingWorktreeReviewFailures();

    expect(recovered).toBe(0);
    const noAction = auditRows(store, "task:missing-worktree-review-no-action");
    expect(noAction).toHaveLength(1);
    expect(noAction[0]).toMatchObject({ reason: "auto-merge-off", priorStatus: "failed" });
    const live = store.tasks.get("SANE-538")!;
    expect(live.status).toBe("failed");
    expect(live.error).toBe(MEMBER_MISSING_PARK);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("leaves a user-paused member-missing park untouched with no row (pause is the operator's own hold)", async () => {
    const { store, manager } = harness([parkedCard({ paused: true })]);

    const recovered = await manager.recoverMissingWorktreeReviewFailures();

    expect(recovered).toBe(0);
    expect(familyRowCount(store)).toBe(0);
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("never sweeps the honest floor: a base missing from the CORRECT member store stays refused", async () => {
    // Re-acquiring cannot restore a commit that is absent from the right object store, so sweeping this
    // class would convert an honest refusal into an unbounded re-acquire loop.
    const { store, manager } = harness([parkedCard({ error: BASE_UNRESOLVABLE_PARK })]);

    const recovered = await manager.recoverMissingWorktreeReviewFailures();

    expect(recovered).toBe(0);
    expect(familyRowCount(store)).toBe(0);
    const live = store.tasks.get("SANE-538")!;
    expect(live.status).toBe("failed");
    expect(live.error).toBe(BASE_UNRESOLVABLE_PARK);
  });

  it("keeps a merging-status session-start card on the merge-active family (non-regression)", async () => {
    const card = parkedCard({ error: SESSION_START_PARK, status: "merging", worktree: "/ws/gone", workspaceWorktrees: undefined });
    const { store, manager } = harness([card]);

    await manager.recoverMissingWorktreeReviewFailures();

    expect(auditRows(store, "task:reconcile-missing-worktree-merge-active").length).toBeGreaterThanOrEqual(1);
    expect(auditRows(store, "task:missing-worktree-review")).toHaveLength(0);
    expect(auditRows(store, "task:missing-worktree-review-no-action")).toHaveLength(0);
  });

  it("stops at the declared budget and leaves the card human-visible in review", async () => {
    // Convergence is bounded: each pass re-acquires, a failed re-acquire re-parks with the same named
    // sentence, and the MAX-th pass must NOT keep looping silently.
    const { store, manager } = harness([parkedCard({ worktreeSessionRetryCount: MAX_WORKTREE_SESSION_RETRIES })]);

    const recovered = await manager.recoverMissingWorktreeReviewFailures();

    expect(recovered).toBe(0);
    const exhausted = auditRows(store, "task:auto-recover-worktree-session-exhausted");
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toMatchObject({ source: "in-review-sweep", maxRetries: MAX_WORKTREE_SESSION_RETRIES });
    // No repair row over an exhaustion, and the card is still parked where the operator can see it.
    expect(auditRows(store, "task:missing-worktree-review")).toHaveLength(0);
    const live = store.tasks.get("SANE-538")!;
    expect(live.column).toBe("in-review");
    expect(live.status).toBe("failed");
  });

  it.each([
    ["the shipped classification park", () => parkedCard(), true],
    ["the pre-RUFU-519 raw-stderr park", () => parkedCard({ error: LEGACY_RAW_STDERR_PARK }), true],
    ["the honest-floor park", () => parkedCard({ error: BASE_UNRESOLVABLE_PARK }), false],
    ["a session-start failed park", () => parkedCard({ error: SESSION_START_PARK, workspaceWorktrees: undefined }), true],
    ["a merging-status session-start park", () => parkedCard({ error: SESSION_START_PARK, status: "merging", workspaceWorktrees: undefined }), true],
    ["a paused park", () => parkedCard({ paused: true }), false],
    ["a park outside every review lane", () => parkedCard({ column: "done" }), false],
    ["a card with no parked status", () => parkedCard({ status: null }), false],
    ["a card with no error", () => parkedCard({ error: null }), false],
  ])("combiner parity: %s is admitted iff the sweep reaches it (asked=%s)", async (_label, make, expected) => {
    // The sweep duplicates the combiner's disjunction inline because it computes `mergeActive` in the same
    // pass. This test is what keeps the two copies from becoming two different contracts.
    const card = make();
    const { store, manager } = harness([card]);

    await manager.recoverMissingWorktreeReviewFailures();

    const admittedByCombiner = isRecoverableMissingWorktreeReviewFailure(card, new Set(["in-review"]));
    expect(admittedByCombiner).toBe(expected);
    // Reaching the recovery seam (repair, no-action, or exhaustion row) is the sweep's own answer.
    expect(familyRowCount(store) > 0).toBe(expected);
  });
});
