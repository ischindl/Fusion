import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TaskStore as CoreTaskStore } from "@fusion/core";
import type { Settings, Task, TaskDetail, TaskStore, WorkflowIrNode, WorkspaceConfig } from "@fusion/core";
import { prepareGraphNodeExecution } from "../executor/prepare-graph-node-execution.js";
import { ensureGraphCustomNodeWorktree } from "../executor/ensure-graph-custom-node-worktree.js";
import { blockOuterDispatchWhenFileScopeLeaseHeld } from "../executor/file-scope-lease-dispatch-gate.js";
import { getPromptPath } from "../execution/spec-staleness.js";
import { GridlockDetector } from "../healing/gridlock-detector.js";
import { Scheduler } from "../scheduler.js";
import { SelfHealingManager } from "../self-healing.js";
import { acquireWorkspaceTaskWorktrees } from "../worktree/worktree-acquisition.js";

vi.mock("../worktree/worktree-acquisition.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../worktree/worktree-acquisition.js")>();
  return {
    ...actual,
    acquireWorkspaceTaskWorktrees: vi.fn(actual.acquireWorkspaceTaskWorktrees),
  };
});

const mockedAcquireWorkspaceTaskWorktrees = vi.mocked(acquireWorkspaceTaskWorktrees);

function task(overrides: Record<string, unknown> = {}): TaskDetail {
  return {
    id: "FN-273",
    title: "Workspace refresh",
    description: "Workspace refresh",
    column: "in-progress",
    dependencies: [],
    steps: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  } as TaskDetail;
}

const workspaceConfig: WorkspaceConfig = { repos: ["repo-a"] };
const settings = {} as Settings;
const PASSED_PLAN_REVIEW = {
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  status: "passed" as const,
  source: "node" as const,
  phase: "pre-merge" as const,
};

const REPAIR_WORKFLOW = {
  version: "v2",
  id: "workspace-overlap-repair",
  name: "Workspace overlap repair",
  nodes: [],
  edges: [],
  columns: [
    { id: "todo", name: "Todo", traits: [{ trait: "intake" }, { trait: "hold" }] },
    { id: "in-progress", name: "In progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "in-review", name: "In review", traits: [{ trait: "merge" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
};

function overlapTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: id,
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    workflowStepResults: [PASSED_PLAN_REVIEW],
    ...overrides,
  } as Task;
}

function createOverlapStore(tasks: Task[], scopes: Record<string, string[]>): { store: TaskStore; byId: Map<string, Task> } {
  const byId = new Map(tasks.map((entry) => [entry.id, entry]));
  /*
  FNXC:PlanPremiseReleaseDoor 2026-11-09-07:55 (RUFU-517 fixture repair):
  FN-375 moved `checkPlanPremises` INTO the hold->WIP release door, so a candidate with no readable
  `PROMPT.md` is now refused at `plan-premise-unavailable` BEFORE the door ever asks the scheduler to
  reserve a slot. That is why the overlap assertions here started failing while the overlap logic itself
  was untouched: the candidate never reached the file-scope check that queues it. The fake therefore
  carries the card tree a planned card always has. The spec names no premises, which the checker treats
  as vacuously satisfied, so the release door opens on the same evidence a real planned card presents.
  */
  const root = mkdtempSync(join(tmpdir(), "rufu-517-overlap-"));
  storeRoots.push(root);
  const tasksDir = join(root, ".fusion", "tasks");
  for (const entry of tasks) {
    mkdirSync(join(tasksDir, entry.id), { recursive: true });
    writeFileSync(getPromptPath(tasksDir, entry.id), `# ${entry.id}\n\n## What This Delivers\n\nOverlap parity fixture card.\n`, "utf8");
  }
  const settings = { maxConcurrent: 10, maxWorktrees: 10, groupOverlappingFiles: true, globalPause: false, enginePaused: false } as Settings;
  const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
    const current = byId.get(id);
    if (!current) throw new Error(`missing ${id}`);
    const next = { ...current, ...patch } as Task;
    byId.set(id, next);
    return next;
  });
  const transitionQueuedEpisode = vi.fn(async (id: string, transition: {
    signature: string; blockedBy: string | null; overlapBlockedBy: string | null; action: string;
  }) => {
    const current = byId.get(id);
    if (!current) throw new Error(`missing ${id}`);
    const next = {
      ...current,
      status: "queued",
      blockedBy: transition.blockedBy,
      overlapBlockedBy: transition.overlapBlockedBy,
      queuedLogEpisodeSignature: transition.signature,
    } as Task;
    byId.set(id, next);
    return { appended: true, task: next };
  });
  const moveTask = vi.fn(async (id: string, column: Task["column"]) => updateTask(id, { column }));
  const store = {
    /*
    FNXC:WorkflowBatchCacheEpoch 2026-11-09-07:55 (RUFU-517 fixture repair):
    RUFU-584 made `SelfHealingManager.batchWorkflowIrCache()` call `this.store.workflowDefinitionEpoch()`
    UNGUARDED, so every sweep this file drives threw `TypeError: ... is not a function` before its first
    decision and the repairs under test simply never happened — the assertions then read `status: "queued"`
    where the sweep should have cleared the blocker. A constant epoch is the honest fake: this file never
    writes a workflow definition, so a cache that never invalidates is exactly what the real store reports.
    */
    workflowDefinitionEpoch: () => 0,
    /*
    FNXC:SchedulerAdvisorySeam 2026-11-09-07:55 (RUFU-517 fixture repair):
    `Scheduler.schedule()` also runs the unlinked-missions advisory, which reads `store.getMissionStore()`.
    The real store always answers; this fake left it absent, so every pass logged a caught TypeError that
    looked like product breakage in the run output. Empty mission population is the state under test.
    */
    getMissionStore: () => ({ listMissions: async () => [], listGoalIdsForMission: async () => [] }),
    getSettings: vi.fn(async () => settings),
    updateSettings: vi.fn(async () => settings),
    listTasks: vi.fn(async (options?: { column?: Task["column"] }) => {
      const all = [...byId.values()];
      return options?.column ? all.filter((entry) => entry.column === options.column) : all;
    }),
    getTask: vi.fn(async (id: string) => byId.get(id) ?? null),
    parseFileScopeFromPrompt: vi.fn(async (id: string) => scopes[id] ?? []),
    updateTask,
    moveTask,
    moveTaskIf: vi.fn(async (id: string, column: Task["column"], predicate: (live: Task) => boolean | Promise<boolean>) => {
      const current = byId.get(id);
      if (!current || !(await predicate(current))) return { task: current, moved: false };
      return { task: await moveTask(id, column), moved: true };
    }),
    transitionQueuedEpisode,
    logEntry: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getRootDir: vi.fn(() => root),
    getTasksDir: vi.fn(() => tasksDir),
    on: vi.fn(),
    off: vi.fn(),
    recordRunAuditEvent: vi.fn(async () => undefined),
  } as unknown as TaskStore;
  return { store, byId };
}

async function repairWorkspaceOverlap(
  tasks: Task[],
  scopes: Record<string, string[]>,
  subject: Task,
  /*
  FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
  The speculative-release proof inspects each retained checkout with bounded git calls OUTSIDE the
  transaction, so the harness fakes the git seam per path (clean/dirty status + rev-list count) and
  resolves `updateTaskAtomic` against the task its id names — the release arm mutates the HOLDER, not
  the subject, and the old subject-only fake could never observe a committed receipt.

  FNXC:GitArgvBoundary 2026-12-17-18:19 (RUFU-1077):
  The seam is now `runGitArgvCommand`; the per-path discriminator matches the RAW path as one args
  element (the old matcher matched the single-quoted form the deleted quoting helper produced), and
  every clean/dirty/ahead verdict and the release-arm holder mutation are unchanged.
  */
  gitByPath: Record<string, { status: string; revList: string }> = {},
): Promise<{ reason?: string; repaired?: boolean; releaseRefusalClause?: string; releaseReceiptCommitted?: boolean }> {
  const selection = { workflowId: REPAIR_WORKFLOW.id, stepIds: [] as string[] };
  const self = {
    getTask: vi.fn(async (id: string) => tasks.find((entry) => entry.id === id) ?? null),
    listTasks: vi.fn(async () => tasks),
    getSettings: vi.fn(async () => ({ overlapIgnorePaths: [] })),
    parseFileScopeFromPrompt: vi.fn(async (taskId: string) => scopes[taskId] ?? []),
    runGitArgvCommand: vi.fn(async (args: readonly string[]) => {
      for (const [path, verdict] of Object.entries(gitByPath)) {
        if (args.includes(path)) {
          const isRevList = args.includes("rev-list");
          return {
            exitCode: 0, timedOut: false, bufferExceeded: false,
            stdout: isRevList ? verdict.revList : verdict.status, stderr: "", signal: null,
          };
        }
      }
      return { exitCode: 0, timedOut: false, bufferExceeded: false, stdout: "", stderr: "", signal: null };
    }),
    updateTaskAtomic: vi.fn(async (id: string, mutate: (live: Task) => unknown) => {
      const current = tasks.find((entry) => entry.id === id) ?? subject;
      const patch = await mutate(current);
      if (patch) Object.assign(current, patch);
      return { ...current, ...(patch as object) };
    }),
    getTaskWorkflowSelection: () => selection,
    getTaskWorkflowSelectionAsync: async () => selection,
    getWorkflowDefinition: async () => ({ ir: REPAIR_WORKFLOW }),
    logEntry: vi.fn(async () => undefined),
    emit: vi.fn(),
    isWatching: false,
    taskCache: new Map(),
  };
  (self as typeof self & { findCurrentOverlapBlockerForRepair: unknown }).findCurrentOverlapBlockerForRepair =
    CoreTaskStore.prototype["findCurrentOverlapBlockerForRepair" as keyof CoreTaskStore];

  return (CoreTaskStore.prototype as unknown as {
    repairOverlapBlocker: (this: unknown, id: string, options?: unknown) => Promise<{ reason?: string; repaired?: boolean; releaseRefusalClause?: string; releaseReceiptCommitted?: boolean }>;
  }).repairOverlapBlocker.call(self, subject.id, {});
}

const storeRoots: string[] = [];

afterEach(() => {
  vi.clearAllMocks();
  while (storeRoots.length > 0) {
    rmSync(storeRoots.pop()!, { recursive: true, force: true });
  }
});

describe("workspace implementation base-refresh enablement", () => {
  it("acquires per the graph requirement and forwards refresh only from write-capable code", async () => {
    const live = task();
    const ensureGraphCustomNodeWorktree = vi.fn(async (value: TaskDetail) => value);
    const deps = {
      store: { getTask: vi.fn(async () => live), logEntry: vi.fn(async () => undefined) } as unknown as TaskStore,
      rootDir: "/workspace",
      workspaceConfigOwner: {},
      getWorkspaceConfig: () => null,
      setWorkspaceConfig: vi.fn(),
      getRunContextFor: () => undefined,
      ensureGraphCustomNodeWorktree,
    };

    await prepareGraphNodeExecution(
      deps,
      { id: "implementation", kind: "code", config: { toolMode: "coding" } } as WorkflowIrNode,
      live,
      settings,
      { requiresWorktree: true },
    );
    await prepareGraphNodeExecution(
      deps,
      { id: "review", kind: "prompt" } as WorkflowIrNode,
      live,
      settings,
      { requiresWorktree: true },
    );
    await prepareGraphNodeExecution(
      deps,
      { id: "summary", kind: "prompt" } as WorkflowIrNode,
      live,
      settings,
      { requiresWorktree: false },
    );

    /*
    FNXC:CheckoutDependentNode 2026-11-09-07:55 (RUFU-517 contract repair):
    FN-282 briefly gated acquisition on the node's WRITE capability (`if (!workflowNodeRequiresWorktree(node))
    return;`) and this test was rewritten to expect a single call. FN-288 reverted that product decision the
    next day — a read-only Code Review node still inspects the task diff, so it needs a checkout — and moved
    the gate back onto the graph's own preparation requirement. FN-288 changed the product but not this
    assertion, so the file has been red on main ever since while the product stayed correct. The two halves
    of the contract this test exists to pin are therefore: (1) `requirement.requiresWorktree` decides WHO
    acquires, and (2) the refresh flag still travels only from write-capable code — a read-only node
    reacquires without refreshing the base, and a node that names no checkout returns before any store read.
    */
    expect(ensureGraphCustomNodeWorktree).toHaveBeenCalledTimes(2);
    expect(ensureGraphCustomNodeWorktree).toHaveBeenNthCalledWith(1, live, settings, "implementation", true);
    expect(ensureGraphCustomNodeWorktree).toHaveBeenNthCalledWith(2, live, settings, "review", false);
    expect(deps.store.getTask).toHaveBeenCalledTimes(2);
  });

  it("passes the graph refresh flag into workspace acquisition", async () => {
    const live = task({ workspaceWorktrees: { "repo-a": { worktreePath: "/workspace/.fusion/worktrees/fn-273/repo-a" } } });
    mockedAcquireWorkspaceTaskWorktrees.mockResolvedValue({ task: live, taskWorktreeDir: "/workspace/.fusion/worktrees/fn-273" });
    const deps = {
      store: { logEntry: vi.fn(async () => undefined) } as unknown as TaskStore,
      rootDir: "/workspace",
      workspaceConfigOwner: {},
      getWorkspaceConfig: () => workspaceConfig,
      setWorkspaceConfig: vi.fn(),
      getRunContextFor: () => undefined,
      createWorktree: vi.fn(),
      runConfiguredCommand: vi.fn(),
      addActiveWorktree: vi.fn(),
      registerConfiguredCommandController: vi.fn(),
      unregisterConfiguredCommandController: vi.fn(),
    };

    await ensureGraphCustomNodeWorktree(deps, live, settings, "implementation", true);

    expect(mockedAcquireWorkspaceTaskWorktrees).toHaveBeenCalledWith(expect.objectContaining({
      task: live,
      workspaceConfig,
      refreshStaleBase: true,
    }));
  });

  it("keeps graph workspace refresh disabled when the caller does not opt in", async () => {
    const live = task({ workspaceWorktrees: { "repo-a": { worktreePath: "/workspace/.fusion/worktrees/fn-273/repo-a" } } });
    mockedAcquireWorkspaceTaskWorktrees.mockResolvedValue({ task: live, taskWorktreeDir: "/workspace/.fusion/worktrees/fn-273" });
    const deps = {
      store: { logEntry: vi.fn(async () => undefined) } as unknown as TaskStore,
      rootDir: "/workspace",
      workspaceConfigOwner: {},
      getWorkspaceConfig: () => workspaceConfig,
      setWorkspaceConfig: vi.fn(),
      getRunContextFor: () => undefined,
      createWorktree: vi.fn(),
      runConfiguredCommand: vi.fn(),
      addActiveWorktree: vi.fn(),
      registerConfiguredCommandController: vi.fn(),
      unregisterConfiguredCommandController: vi.fn(),
    };

    await ensureGraphCustomNodeWorktree(deps, live, settings, "review", false);

    expect(mockedAcquireWorkspaceTaskWorktrees).toHaveBeenCalledWith(expect.objectContaining({ refreshStaleBase: false }));
  });
});

describe("workspace overlap consumer parity", () => {
  it("does not serialize overlapping workspace planners when neither has acquired a repository checkout", async () => {
    const first = overlapTask("FN-WORKSPACE-PLAN-1", { status: "planning", workspaceWorktrees: {} });
    const second = overlapTask("FN-WORKSPACE-PLAN-2", {
      status: "planning",
      workspaceWorktrees: {},
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    const { store, byId } = createOverlapStore([first, second], {
      [first.id]: ["repo-a/src/shared.ts"],
      [second.id]: ["repo-a/src/shared.ts"],
    });
    vi.spyOn(Scheduler.prototype as never, "validateTaskFilesystem" as never).mockResolvedValue({ valid: true } as never);
    const scheduler = new Scheduler(store);
    (scheduler as unknown as { running: boolean }).running = true;

    try {
      await scheduler.schedule();
    } finally {
      scheduler.stop();
    }

    expect(byId.get(first.id)).toMatchObject({ column: "todo", status: "planning" });
    expect(byId.get(second.id)).toMatchObject({ column: "todo", status: "planning" });
    expect(byId.get(first.id)?.overlapBlockedBy).toBeFalsy();
    expect(byId.get(second.id)?.overlapBlockedBy).toBeFalsy();
    expect(vi.mocked(store.logEntry).mock.calls.flat().join("\n")).not.toContain("file-scope overlap");
  });

  it("lets outer dispatch and core repair clear a checkout-free workspace planning blocker", async () => {
    const holder = overlapTask("FN-WORKSPACE-PLAN-HOLDER", { status: "planning", workspaceWorktrees: {} });
    const candidate = overlapTask("FN-WORKSPACE-PLAN-CANDIDATE", {
      status: "queued",
      workspaceWorktrees: {},
      overlapBlockedBy: holder.id,
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    const scopes = {
      [holder.id]: ["repo-a/src/shared.ts"],
      [candidate.id]: ["repo-a/src/shared.ts"],
    };
    const { store } = createOverlapStore([holder, candidate], scopes);

    await expect(blockOuterDispatchWhenFileScopeLeaseHeld({ store, getRunContextFor: () => undefined }, candidate)).resolves.toBe(false);
    await expect(repairWorkspaceOverlap([candidate, holder], scopes, candidate)).resolves.toMatchObject({ repaired: true });
  });

  /*
  FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118):
  The speculative-release proof is PER REPOSITORY, never all-or-nothing against the singular base: a
  two-repository paused holder whose repo-a checkout is clean-and-behind but whose repo-b checkout is
  one commit ahead still owns unmerged work and must refuse, naming `checkout-not-proven-empty` — the
  old `inspections.every(Boolean)` collapse measured every path against the singular base and could not
  tell that shape from a uniform failure. Both repositories proven `empty` releases the claim.
  */
  describe("speculative release proof per repository (RUFU-1118)", () => {
    function proofFixture(repoB: { status: string; revList: string }) {
      const holder = overlapTask("FN-WORKSPACE-PROOF-HOLDER", {
        column: "todo",
        paused: true,
        lineageId: "lineage-holder",
        workspaceWorktrees: {
          "repo-a": { worktreePath: "/worktrees/holder/repo-a", branch: "fusion/fn-workspace-proof-holder", baseCommitSha: "base-a" },
          "repo-b": { worktreePath: "/worktrees/holder/repo-b", branch: "fusion/fn-workspace-proof-holder", baseCommitSha: "base-b" },
        },
      });
      const candidate = overlapTask("FN-WORKSPACE-PROOF-CANDIDATE", {
        column: "todo",
        status: "queued",
        overlapBlockedBy: holder.id,
        createdAt: "2026-01-02T00:00:00.000Z",
      });
      const scopes = {
        [holder.id]: ["src/shared.ts"],
        [candidate.id]: ["repo-a/src/shared.ts"],
      };
      return {
        holder,
        candidate,
        scopes,
        gitByPath: {
          "/worktrees/holder/repo-a": { status: "", revList: "0\n" },
          "/worktrees/holder/repo-b": repoB,
        },
      };
    }

    it("refuses a two-repository holder with one repository ahead and names checkout-not-proven-empty", async () => {
      const { holder, candidate, scopes, gitByPath } = proofFixture({ status: "", revList: "3\n" });

      await expect(repairWorkspaceOverlap([candidate, holder], scopes, candidate, gitByPath)).resolves.toMatchObject({
        repaired: false,
        reason: "scopes-still-overlap",
        releaseRefusalClause: "checkout-not-proven-empty",
      });
    });

    it("releases the same holder when both repositories are proven empty", async () => {
      const { holder, candidate, scopes, gitByPath } = proofFixture({ status: "", revList: "0\n" });

      await expect(repairWorkspaceOverlap([candidate, holder], scopes, candidate, gitByPath)).resolves.toMatchObject({
        repaired: true,
        reason: "released-speculative-lease",
        releaseReceiptCommitted: true,
      });
    });
  });

  /*
  FNXC:WorkspaceFileOverlap 2026-11-21-10:26 (RUFU-832):
  Every holder in this parity group sat in the review lane, and the review lane releases its
  file-scope claim now — a review holder would make each of these cases pass with the normalizer never
  consulted. The holders moved to a lane that still claims so the parity claim (all six consumers
  normalize `repo-a/...` and bare workspace-relative paths the same way) stays real. The review-lane
  release for a workspace card is pinned in `review-lane-file-scope-lease-release.test.ts`.
  */
  it("adds a workspace WIP holder to the scheduler's active registry and queues its qualified overlap", async () => {
    const holder = overlapTask("FN-WORKSPACE-HOLDER", {
      column: "in-progress",
      workspaceWorktrees: { "repo-a": { worktreePath: "/worktrees/holder/repo-a" } } as Task["workspaceWorktrees"],
    });
    const candidate = overlapTask("FN-WORKSPACE-CANDIDATE", {
      createdAt: "2026-01-02T00:00:00.000Z",
    });
    const { store, byId } = createOverlapStore([holder, candidate], {
      [holder.id]: ["src/shared.ts"],
      [candidate.id]: ["repo-a/src/shared.ts"],
    });
    vi.spyOn(Scheduler.prototype as never, "validateTaskFilesystem" as never).mockResolvedValue({ valid: true } as never);
    const scheduler = new Scheduler(store);
    (scheduler as unknown as { running: boolean }).running = true;

    try {
      await scheduler.schedule();
    } finally {
      scheduler.stop();
    }

    expect(byId.get(candidate.id)).toMatchObject({
      status: "queued",
      overlapBlockedBy: holder.id,
    });
  });

  it("normalizes both outer-dispatch scopes before a workspace holder queues a fresh candidate", async () => {
    const holder = overlapTask("FN-DISPATCH-HOLDER", {
      column: "in-progress",
      workspaceWorktrees: { "repo-a": { worktreePath: "/worktrees/holder/repo-a" } } as Task["workspaceWorktrees"],
    });
    const candidate = overlapTask("FN-DISPATCH-CANDIDATE");
    const { store, byId } = createOverlapStore([holder, candidate], {
      [holder.id]: ["src/shared.ts"],
      [candidate.id]: ["repo-a/src/shared.ts"],
    });

    await expect(blockOuterDispatchWhenFileScopeLeaseHeld({ store, getRunContextFor: () => undefined }, candidate)).resolves.toBe(true);
    expect(byId.get(candidate.id)).toMatchObject({ status: "queued", overlapBlockedBy: holder.id });
  });

  it("makes core overlap repair retain the same normalized workspace pair", async () => {
    const holder = overlapTask("FN-REPAIR-HOLDER", {
      column: "in-progress",
      status: "failed",
      workspaceWorktrees: { "repo-a": { worktreePath: "/worktrees/holder/repo-a" } } as Task["workspaceWorktrees"],
    });
    const candidate = overlapTask("FN-REPAIR-CANDIDATE", {
      column: "todo",
      status: "queued",
      overlapBlockedBy: holder.id,
    });

    /*
    FNXC:OverlapReleaseClause 2026-12-13-09:32 (RUFU-1118):
    The withheld release now names its clause: this holder sits in WIP unpaused, so the release arm
    refuses with `not-paused` while `scopes-still-overlap` keeps its original meaning (the scopes do
    still overlap and the lease is still held).
    */
    await expect(repairWorkspaceOverlap([candidate, holder], {
      [holder.id]: ["src/shared.ts"],
      [candidate.id]: ["repo-a/src/shared.ts"],
    }, candidate)).resolves.toMatchObject({ reason: "scopes-still-overlap", releaseRefusalClause: "not-paused" });
  });

  it("normalizes the gridlock holder and candidate scopes for the same workspace pair", async () => {
    const holder = overlapTask("FN-GRIDLOCK-HOLDER", {
      column: "in-progress",
      workspaceWorktrees: { "repo-a": { worktreePath: "/worktrees/holder/repo-a" } } as Task["workspaceWorktrees"],
    });
    const candidate = overlapTask("FN-GRIDLOCK-CANDIDATE");
    const { store } = createOverlapStore([holder, candidate], {
      [holder.id]: ["src/shared.ts"],
      [candidate.id]: ["repo-a/src/shared.ts"],
    });
    const detector = new GridlockDetector(store);

    try {
      await expect(detector.detectGridlock()).resolves.toMatchObject({
        reasons: { [candidate.id]: "overlap" },
        blockingTaskIds: [holder.id],
      });
    } finally {
      detector.stop();
    }
  });

  it("preserves then releases a queued overlap through the completion fan-out as workspace checkouts remain or disappear", async () => {
    const completed = overlapTask("FN-COMPLETED", { column: "done" });
    /*
    FNXC:WorkspaceFileOverlap 2026-11-21-10:26 (RUFU-832):
    This holder is a retained checkout in a hold lane rather than a review-lane card, because the review
    lane releases its claim outright now and this case exists to watch the CHECKOUT question decide the
    lease. A dormant holder is the one branch that asks it, so the pair still proves: checkout present =
    held, checkout cleared = released. The senior `createdAt` is what makes queue order arbitrate for it.
    */
    const holder = overlapTask("FN-WORKSPACE-HOLDER", {
      column: "todo",
      createdAt: "2025-12-31T00:00:00.000Z",
      workspaceWorktrees: { "repo-a": { worktreePath: "/worktrees/holder/repo-a" } } as Task["workspaceWorktrees"],
    });
    const dependent = overlapTask("FN-DEPENDENT", {
      status: "queued",
      blockedBy: completed.id,
      overlapBlockedBy: holder.id,
    });
    const { store, byId } = createOverlapStore([completed, holder, dependent], {
      [holder.id]: ["src/shared.ts"],
      [dependent.id]: ["repo-a/src/shared.ts"],
    });
    const manager = new SelfHealingManager(store, { rootDir: "/workspace" });
    vi.spyOn(manager as never, "reconcileTaskWorktreeMetadata" as never).mockResolvedValue(undefined as never);

    await manager.reconcileCompletedTask(completed.id);
    expect(byId.get(dependent.id)).toMatchObject({ status: "queued", overlapBlockedBy: holder.id });

    /*
    FNXC:WorkspaceFileOverlap 2026-08-31-14:44:
    Completion fan-out owns only rows that still name the completed task as their dependency blocker.
    Recreate that durable input with the workspace checkout removed to prove its no-holder branch releases it.
    */
    await store.updateTask(holder.id, { workspaceWorktrees: {} });
    await store.updateTask(dependent.id, { blockedBy: completed.id, overlapBlockedBy: holder.id, status: "queued" });
    await manager.reconcileCompletedTask(completed.id);
    expect(byId.get(dependent.id)).toMatchObject({ status: null, overlapBlockedBy: null, blockedBy: null });
  });

  it("self-healing clears a stale blocker that points at checkout-free workspace planning", async () => {
    const planner = overlapTask("FN-WORKSPACE-PLANNER", { status: "planning", workspaceWorktrees: {} });
    const dependent = overlapTask("FN-WORKSPACE-DEPENDENT", {
      status: "queued",
      overlapBlockedBy: planner.id,
      workspaceWorktrees: {},
    });
    const { store, byId } = createOverlapStore([planner, dependent], {
      [planner.id]: ["repo-a/src/shared.ts"],
      [dependent.id]: ["repo-a/src/shared.ts"],
    });
    const manager = new SelfHealingManager(store, { rootDir: "/workspace" });

    await manager.clearStaleBlockedBy();

    expect(byId.get(dependent.id)).toMatchObject({ status: null, overlapBlockedBy: null });
  });

  it("uses the normalized workspace scope in stale-block cleanup", async () => {
    const holder = overlapTask("FN-WORKSPACE-HOLDER", {
      column: "in-progress",
      status: "failed",
      workspaceWorktrees: { "repo-a": { worktreePath: "/worktrees/holder/repo-a" } } as Task["workspaceWorktrees"],
    });
    const dependent = overlapTask("FN-STALE-DEPENDENT", {
      status: "queued",
      overlapBlockedBy: holder.id,
    });
    const { store, byId } = createOverlapStore([holder, dependent], {
      [holder.id]: ["src/shared.ts"],
      [dependent.id]: ["repo-a/src/shared.ts"],
    });
    const staleManager = new SelfHealingManager(store, { rootDir: "/workspace" });

    await staleManager.clearStaleBlockedBy();

    expect(byId.get(dependent.id)).toMatchObject({ status: "queued", overlapBlockedBy: holder.id });
  });

  it("detects a normalized dependency overlap before its targeted waiver keeps the workspace holder in place", async () => {
    const pathsOverlap = vi.fn((left: string[], right: string[]) =>
      left.some((path) => right.some((other) => path === other)),
    );
    vi.doMock("../scheduler.js", async () => {
      const actual = await vi.importActual<typeof import("../scheduler.js")>("../scheduler.js");
      return { ...actual, pathsOverlap };
    });
    vi.resetModules();
    try {
      const { SelfHealingManager: ReloadedSelfHealingManager } = await import("../self-healing.js");
      const wipHolder = overlapTask("FN-WIP-WORKSPACE", {
        column: "in-progress",
        dependencies: ["FN-WAITING-DEPENDENCY"],
        workspaceWorktrees: { "repo-a": { worktreePath: "/worktrees/wip/repo-a" } } as Task["workspaceWorktrees"],
      });
      const waitingDependency = overlapTask("FN-WAITING-DEPENDENCY", { status: "queued" });
      const recovery = createOverlapStore([wipHolder, waitingDependency], {
        [wipHolder.id]: ["src/shared.ts"],
        [waitingDependency.id]: ["repo-a/src/shared.ts"],
      });
      const recoveryManager = new ReloadedSelfHealingManager(recovery.store, { rootDir: "/workspace" });
      const proof = vi.spyOn(recoveryManager as never, "evaluateBackwardMoveTripleProof" as never)
        .mockResolvedValue({ ok: true } as never);

      await expect(recoveryManager.reconcileDependencyBlockingLeases()).resolves.toBe(0);

      expect(pathsOverlap).toHaveBeenCalledWith(
        ["repo-a/src/shared.ts", "src/shared.ts"],
        ["repo-a/src/shared.ts"],
      );
      expect(pathsOverlap).toHaveLastReturnedWith(true);
      expect(proof).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("../scheduler.js");
      vi.resetModules();
    }
  });
});
