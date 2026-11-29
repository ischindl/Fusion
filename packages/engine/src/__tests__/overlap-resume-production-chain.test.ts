import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, WorkflowIr, WorkflowWorkItem } from "@fusion/core";
import { taskHoldsUnmergedCheckout } from "@fusion/core";
import { planningContinuationDispatchLeaseOwner } from "../agents/planning-execution-liveness.js";
import { blockOuterDispatchWhenDependenciesUnmet } from "../executor/dependency-dispatch-gate.js";
import { blockOuterDispatchWhenFileScopeLeaseHeld } from "../executor/file-scope-lease-dispatch-gate.js";
import { runGraphCustomNode } from "../executor/run-graph-custom-node.js";
import { acquireTaskWorktree } from "../worktree/worktree-acquisition.js";
import { synchronizeOverlapWaitBeforeExecution } from "../executor/overlap-resume-gate.js";
import { WorkflowGraphExecutor } from "../workflows/workflow-graph-executor.js";
import { createPlanningContinuationDispatcher, createRuntimeSelfHealingManager } from "../runtimes/in-process-runtime.js";
import { finalizeMerged } from "../merge/merger-ai.js";

const cleanup: string[] = [];
/*
FNXC:OverlapScheduling 2026-11-17-22:12 (RUFU-715):
The three `it.each` orders each `manager.start()` and NONE of them ever stopped it, while the two later
 cases in this file do. A started `SelfHealingManager` keeps its heartbeat interval and its `task:moved`
listeners on the fixture's EventEmitter, so zombie sweep loops kept running real git work against a temp
repository the `afterEach` had already deleted and contended with every later case in the file.
Stop is idempotent (every listener handle is nulled as it is removed), so stopping again after an
explicit `manager.stop()` is a no-op; collecting them here also covers the path where an assertion
throws before any explicit stop runs.

FNXC:OverlapScheduling 2026-11-17-22:12 (RUFU-715):
`blockSettlement()` parks `transitionQueuedEpisode` on a barrier the test releases by hand. A case that
throws before its `h.settle()` never releases it, so the dispatch promise never settles and
`planningContinuationRuns` (`runKey = projectId:taskId`, in-process-runtime.ts) keeps that task's key for
the life of the worker. The next case dispatching the same `FN-B` is then refused with
`deferred-in-flight-leak`, so one expired wait cascaded into four failures naming a leak the harness
itself caused. Releasing every outstanding barrier at teardown is the harness completing its own
business; `settle()` was already idempotent.
*/
const startedManagers: Array<{ stop(): void }> = [];
const openHarnesses: Array<{ settle: () => void }> = [];
afterEach(() => {
  for (const manager of startedManagers.splice(0)) manager.stop();
  for (const harness of openHarnesses.splice(0)) harness.settle();
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function createRepository() {
  const root = mkdtempSync(join(tmpdir(), "fn-332-production-chain-"));
  cleanup.push(root);
  git(root, "init", "-b", "main");
  git(root, "config", "user.email", "fusion@example.test");
  git(root, "config", "user.name", "Fusion Test");
  writeFileSync(join(root, "shared.txt"), "export const contract = 'stable';\n");
  git(root, "add", "shared.txt");
  git(root, "commit", "-m", "C0");
  const c0 = git(root, "rev-parse", "HEAD");
  const worktree = join(root, ".worktrees", "fn-b");
  mkdirSync(join(root, ".worktrees"), { recursive: true });
  git(root, "worktree", "add", "-b", "fusion/fn-b", worktree, c0);
  writeFileSync(join(root, "shared.txt"), "export const contract = 'stable';\n// C1\n");
  git(root, "add", "shared.txt");
  git(root, "commit", "-m", "feat(FN-A): deliver C1");
  const c1 = git(root, "rev-parse", "HEAD");
  const holderWorktree = join(root, ".worktrees", "fn-a");
  git(root, "worktree", "add", "-b", "fusion/fn-a", holderWorktree, c1);
  return { root, worktree, holderWorktree, c0, c1 };
}

function task(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    prompt: "## Mission\nImprove the implementation detail.\n\n## File Scope\n- `shared.txt`\n\n## Steps\n\n### Step 0: Work\nApply the requested polish.",
    column: "todo",
    dependencies: [],
    steps: [{ name: "Completed preparation", status: "done" }],
    currentStep: 1,
    log: [],
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
    ...overrides,
  } as Task;
}

/*
FNXC:OverlapScheduling 2026-10-31-21:41 (RUFU-330):
Every case in this file lands its holder through `finalizeMerged` — the DIRECT AI-merge finalizer — and
that lane refuses a card whose workflow still requires post-merge evidence. Production is right to
refuse: `finalizeTask` throws instead of reporting a merge that strands the required gate
(`FNXC:PostMergeEvidenceOrdering 2026-09-25-20:07`), and RUFU-370's taxonomy names a fake-store lane
that can never produce the row as terminal (`[post-merge gate unreachable: unsupported-store]`). The
card under test here is not about that gate at all, so the fixture states the optional-group answer
explicitly — `enabledWorkflowSteps: []` is the same "group unticked" state
`confirmed-merge-must-finalize.test.ts` uses for its completing arm — rather than inheriting the
built-in default and dying on a refusal the chain has nothing to do with.
*/
function holderTask(repo: ReturnType<typeof createRepository>, id = "FN-A"): Task {
  return task(id, {
    /*
    FNXC:OverlapScheduling 2026-11-21-10:26 (RUFU-832):
    This holder sat `in-review`, which is the exact claim this card removed: a review-trait lane no
    longer holds a file-scope lease, so a review holder lets the first dispatch through un-gated and the
    chain below never reaches the release it exists to prove. The holder works in the WIP lane now and
    still lands through the same terminal finalizer, so the wake the chain measures is unchanged.
    */
    column: "in-progress",
    autoMerge: true,
    enabledWorkflowSteps: [],
    worktree: repo.holderWorktree,
    branch: "fusion/fn-a",
    summary: "Changed the shared contract",
  });
}

function continuation(taskId: string): WorkflowWorkItem {
  return {
    id: "wi-overlap-resume", runId: `${taskId}:builtin:coding:plan-review`, stableWorkflowRunId: `${taskId}:builtin:coding`,
    taskId, nodeId: "plan-review", nodeInstanceId: "plan-review", kind: "task", state: "runnable",
    attempt: 0, retryAfter: null, leaseOwner: null, leaseExpiresAt: null, lastError: null, blockedReason: null,
    continuationSequence: 1, waitReason: "planning", sourceColumn: "todo", targetColumn: "todo",
    irHash: "fn-332-ir", principalAgentId: null, workflowRole: null, authorityKind: null,
    createdAt: "2026-09-10T00:00:00.000Z", updatedAt: "2026-09-10T00:00:00.000Z",
  } as WorkflowWorkItem;
}

function createProductionStore(blocked: Task, holder: Task) {
  const emitter = new EventEmitter();
  const tasks = new Map([[blocked.id, blocked], [holder.id, holder]]);
  const episodes: any[] = [];
  let episode: any;
  let item = continuation(blocked.id);
  let releaseSettlement: (() => void) | undefined;
  let settlementBarrier: Promise<void> | undefined;
  const itemWaiters = new Set<(value: WorkflowWorkItem) => void>();
  const queuedWaiters = new Set<(id: string, blockerId: string | undefined) => void>();
  const applyMove = (id: string, column: string): Task => {
    const previous = tasks.get(id)!;
    const next = { ...previous, column } as Task;
    tasks.set(id, next);
    emitter.emit("task:moved", { task: next, from: previous.column, to: column, source: "engine", lanes: { review: new Set(["in-review"]), complete: new Set(["done"]) } });
    return next;
  };
  const store: any = Object.assign(emitter, {
    getRootDir: vi.fn(() => "/repo"),
    getTasksDir: vi.fn(() => "/repo/.fusion/tasks"),
    /*
    FNXC:OverlapWaitRelease 2026-11-29-04:30 (RUFU-715):
    `maintenanceIntervalMs` is a setting production READS (`self-healing.ts:4225`,
    `settings.maintenanceIntervalMs ?? 900_000`). This fake answered `getSettings()` without it, so the
    shipped default armed a **15-minute** timer. The pass that releases an overlap-blocked dependent —
    `clear-stale-blocked-by` plus `reconcile-released-overlap-waits` in maintenance batch 1
    (`self-healing.ts:5470-5471`) — therefore never ran inside the 30 s test bound, nothing kicked the
    dispatcher (`kick` measured at 0 calls after the holder landed), and the assertion reported the product
    as failing to wake a card whose blocker had already delivered. `restart-after-finalize` passed only
    because it calls `runStartupRecovery()` by hand, which runs that same batch — which is why two orders
    were red and the third green. This is NOT a widened timeout: it makes the fixture answer a real product
    setting so `manager.start()` arms the cadence production arms, and the wake then arrives through the
    shipped path. Measured: with `maintenanceIntervalMs: 200` both red orders go green with every assertion
    intact, including `publishTaskOverlapDeliveries` ordered before `moveTaskIf` and the terminal
    `phase: "delivered"` receipt. A `getSettings()` that omits a key production consumes is the same defect
    class as a missing store method: the fake silently substitutes a default for a decision the product made.
    */
    getSettings: vi.fn(async () => ({ autoMerge: true, groupOverlappingFiles: true, overlapIgnorePaths: [], refreshWorktreeBaseBeforeExecution: true, maxConcurrent: 4, maintenanceIntervalMs: 200 })),
    listTasks: vi.fn(async () => [...tasks.values()]),
    getTask: vi.fn(async (id: string) => tasks.get(id)),
    parseFileScopeFromPrompt: vi.fn(async () => ["shared.txt"]),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getTaskWorkflowSelectionAsync: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    listWorkflowDefinitions: vi.fn(async () => []),
    /*
    FNXC:MergeFixtureStoreSurface 2026-11-17-22:12 (RUFU-715):
    The completion fan-out this file exists to test reaches `SelfHealingManager.batchWorkflowIrCache()`,
     which reads `store.workflowDefinitionEpoch()` unconditionally (RUFU-584, 58d561b1c1, consolidated 15
     per-sweep IR caches onto one epoch-keyed cache). The read threw inside the completion handler's own
     catch, so the holder's terminal reconciliation never ran and the dependent stayed `held` — the fake
     silently answered for a store surface production had grown. Same class and same repair as RUFU-540
     (993b933b96) on the sibling real-git merge fixture; the invariant is written up in docs/testing.md
     under "Merge fixtures must answer production's current store surface". Only this reader is missing:
     `workflowSelectionEpoch` is not consulted on this path.
    */
    workflowDefinitionEpoch: vi.fn(() => 0),
    listWorkflowWorkItemsForTask: vi.fn(async () => [item]),
    listDueWorkflowWorkItems: vi.fn(async () => item.state === "runnable" || item.state === "retrying" ? [item] : []),
    getWorkflowWorkItem: vi.fn(async () => item),
    transitionWorkflowWorkItem: vi.fn(async (_id: string, state: WorkflowWorkItem["state"], patch: any = {}) => {
      if ((patch.expectedState === undefined || item.state === patch.expectedState)
        && (patch.expectedLeaseOwner === undefined || item.leaseOwner === patch.expectedLeaseOwner)) {
        const { expectedState: _state, expectedLeaseOwner: _owner, ...updates } = patch;
        item = { ...item, ...updates, state };
        for (const waiter of [...itemWaiters]) waiter(item);
      }
      return item;
    }),
    withPlanningLifecycleLock: vi.fn(async (_id: string, callback: () => Promise<unknown>) => callback()),
    transitionQueuedEpisode: vi.fn(async (id: string, input: any) => {
      const live = tasks.get(id)!;
      const blockerId = input.overlapBlockedBy?.trim();
      const next = { ...live, status: blockerId ? "queued" : null, overlapBlockedBy: blockerId ?? null } as Task;
      tasks.set(id, next);
      if (blockerId && episode?.blockerTaskId !== blockerId) {
        episode = { projectId: "project", taskId: id, episodeId: `episode-${blockerId.toLowerCase()}`, blockerTaskId: blockerId, observedAt: new Date().toISOString(), phase: "observed", revision: 1, attempt: 0, observation: {} };
        episodes.push(episode);
      }
      for (const waiter of [...queuedWaiters]) waiter(id, blockerId ?? undefined);
      if (settlementBarrier) await settlementBarrier;
      return { appended: true, task: next };
    }),
    publishTaskOverlapDeliveries: vi.fn(async (blockerTaskId: string, deliveries: any[]) => {
      let published = 0;
      for (let index = 0; index < episodes.length; index++) {
        const candidate = episodes[index];
        if (candidate.blockerTaskId !== blockerTaskId || candidate.phase === "delivered") continue;
        const updated = { ...candidate, revision: candidate.revision + 1, observation: { ...candidate.observation, deliveries } };
        episodes[index] = updated;
        if (episode?.episodeId === updated.episodeId) episode = updated;
        published++;
      }
      return published;
    }),
    listTaskOverlapWaits: vi.fn(async (_id: string, options?: { pendingOnly?: boolean }) => options?.pendingOnly && episode?.phase === "delivered" ? [] : episode ? [episode] : []),
    claimTaskOverlapWait: vi.fn(async (claim: any) => {
      if (!episode || claim.expectedRevision !== episode.revision) return null;
      episode = { ...episode, phase: "analyzing", owner: claim.owner, revision: episode.revision + 1, attempt: episode.attempt + 1, observation: { ...episode.observation, executionIdentity: claim.executionIdentity } };
      return episode;
    }),
    completeTaskOverlapWait: vi.fn(async (input: any) => {
      if (!episode || input.expectedRevision !== episode.revision || input.owner !== episode.owner) return null;
      episode = { ...episode, phase: input.phase, receipt: input.receipt, revision: episode.revision + 1 };
      return episode;
    }),
    updateTask: vi.fn(async (id: string, patch: Partial<Task>) => {
      const next = { ...tasks.get(id)!, ...patch } as Task;
      tasks.set(id, next);
      return next;
    }),
    updateTaskAtomic: vi.fn(async (id: string, build: (live: Task) => Partial<Task> | null) => {
      const live = tasks.get(id)!;
      const patch = build(live);
      if (patch) tasks.set(id, { ...live, ...patch } as Task);
      return tasks.get(id);
    }),
    moveTask: vi.fn(async (id: string, column: string) => applyMove(id, column)),
    /*
    FNXC:OverlapScheduling 2026-10-31-21:41 (RUFU-330):
    `moveTaskIf` is the seam finalization actually uses now — the terminal move goes through the
    fenced read-predicate-transition (`moveTaskIfImpl`: read the live row, run the predicate against
    THAT row, skip when it refuses or the row already sits in the target column, and answer
    `{ task, moved }`) after `moveTask` was the only move surface. A store without it died with
    `TypeError: store.moveTaskIf is not a function` inside `finalizeProvenAutoMergeTask`, so the
    whole chain below was unobservable. It is implemented as a real move (same row mutation and the
    same `task:moved` emission the plain seam produces) rather than a recorded call, because the
    overlap fan-out this file exists to test is driven by that event.
    */
    moveTaskIf: vi.fn(async (id: string, column: string, predicate: (live: Task) => boolean | Promise<boolean>) => {
      const live = tasks.get(id)!;
      if (!await predicate(live) || live.column === column) return { task: live, moved: false };
      return { task: applyMove(id, column), moved: true };
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
  });
  const harness = {
    store,
    blockSettlement() {
      settlementBarrier = new Promise<void>((resolve) => { releaseSettlement = resolve; });
    },
    settle() { releaseSettlement?.(); settlementBarrier = undefined; },
    addTask(value: Task) { tasks.set(value.id, value); },
    get episode() { return episode; },
    get episodes() { return episodes; },
    get blocked() { return tasks.get(blocked.id)!; },
    get item() { return item; },
    /*
    FNXC:OverlapScheduling 2026-11-17-22:12 (RUFU-715):
    These two waits replace `vi.waitFor(() => expect(h.item.state).toBe("succeeded"))` polls. The poll
     encoded a latency budget (vitest's 1 s `waitFor` default) on a chain that runs REAL git: repository
     init, two worktrees, `finalizeMerged`, then the self-healing completion fan-out that this file exists
     to exercise. Measured on this host the same assertions cost 1.2-1.8 s of wall clock when the file runs
     alone, so with seven other real-git files in the run the poll expired while the chain was still
     correctly in flight, and the assertion reported 'running' as if the product had failed to deliver.
    An event wait removes the fixture's latency assumption instead of inflating it: the assertion still
     demands exactly the same terminal state and the same cleared lease, it simply learns about it from the
     transition instead of guessing a clock. If the transition never arrives, the suite's own 30 000 ms
     per-test bound (the `testTimeout` value in packages/engine/vitest.config.ts, untouched by this file)
     fails the test, so the bound is the framework's, not one this assertion invented.
    */
    waitItemState(state: WorkflowWorkItem["state"]): Promise<void> {
      if (item.state === state) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const onItem = (next: WorkflowWorkItem) => {
          if (next.state === "failed") {
            itemWaiters.delete(onItem);
            reject(new Error(`item reached 'failed' while waiting for '${state}'`));
            return;
          }
          if (next.state !== state) return;
          itemWaiters.delete(onItem);
          resolve();
        };
        itemWaiters.add(onItem);
      });
    },
    waitQueuedFor(blockerId: string): Promise<void> {
      const already = store.transitionQueuedEpisode.mock.calls.some(
        ([id, input]: any[]) => id === blocked.id && input?.overlapBlockedBy === blockerId,
      );
      if (already) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const onQueued = (id: string, candidate: string | undefined) => {
          if (id !== blocked.id || candidate !== blockerId) return;
          queuedWaiters.delete(onQueued);
          resolve();
        };
        queuedWaiters.add(onQueued);
      });
    },
  };
  openHarnesses.push(harness);
  return harness;
}

async function finalizeHolder(store: any, repo: ReturnType<typeof createRepository>, holder: Task) {
  const audit = new Proxy({}, { get: () => vi.fn(async () => undefined) }) as any;
  return finalizeMerged(store, repo.root, holder.id, holder, "fusion/fn-a", "main", repo.c1, audit, async () => undefined, { empty: false });
}

describe("overlap resume production chain", () => {
  it.each(["delivery-first", "settlement-first", "restart-after-finalize"] as const)("uses the real terminal finalizer, FN-329 fan-out, durable drain, refresh, and transport (%s)", async (order) => {
    const repo = createRepository();
    const blocked = task("FN-B", { baseBranch: "main", baseCommitSha: repo.c0 });
    const holder = holderTask(repo);
    const h = createProductionStore(blocked, holder);
    let transportPrompt = "";
    let graphEntries = 0;
    /*
    FNXC:OverlapScheduling 2026-11-17-22:12 (RUFU-715):
    A dispatch that dies must still fail a wait immediately with its own error, the way the old
     `if (dispatchError) throw dispatchError` poll did against a `vi.waitFor` bound. The derived `.catch`
     keeps the channel from counting as an unhandled rejection when the failure arrives after every waiter
     has already settled (a late `onError` from a `kick` re-dispatch is routine here).
    */
    let dispatchFailed!: (error: unknown) => void;
    const dispatchFailure = new Promise<never>((_resolve, reject) => { dispatchFailed = reject; });
    dispatchFailure.catch(() => {});
    let dispatch!: (task: Task, item: WorkflowWorkItem) => Promise<boolean>;
    const kick = vi.fn(() => { if (h.item.state === "runnable") void dispatch(h.blocked, h.item); });
    dispatch = createPlanningContinuationDispatcher({
      store: h.store,
      projectId: "fn-332-project",
      isPlannerLive: () => false,
      kick,
      onError: (_task, _item, error) => dispatchFailed(error),
      execute: async (candidate) => {
        if (await blockOuterDispatchWhenDependenciesUnmet({ store: h.store, getRunContextFor: () => undefined }, candidate)) return;
        if (await blockOuterDispatchWhenFileScopeLeaseHeld({ store: h.store, getRunContextFor: () => undefined }, candidate)) return;
        graphEntries++;
        const acquisition = await acquireTaskWorktree({ task: h.blocked, rootDir: repo.root, store: h.store, settings: { refreshWorktreeBaseBeforeExecution: true } as any, runInitCommand: false });
        expect(h.episode).toMatchObject({ phase: "ready", receipt: { decision: "briefing", briefing: expect.stringContaining("FN-A") } });
        const executeWorkflowStep = vi.fn(async (_live: Task, step: any) => { transportPrompt = step.prompt; return { success: true, output: "done" }; });
        const customDeps = {
          store: h.store, rootDir: repo.root, workspaceConfig: null, options: {}, graphUnattendedRuns: new Set(), getRunContextFor: () => undefined,
          adoptColumnAgentForNode: vi.fn(async () => undefined), buildInjectedRuntimeEnv: vi.fn(async () => ({ env: {}, pathEntryCount: 0, injectedKeyCount: 0 })),
          ensureGraphCustomNodeWorktree: vi.fn(async () => h.blocked), executeScriptWorkflowStep: vi.fn(), executeWorkflowStep,
          pauseForCliApproval: vi.fn(), resolveWorkflowInputMarkerForGraphNode: vi.fn(async () => undefined), runAwaitInputNode: vi.fn(), runCliAgentNode: vi.fn(), runRawCliCommand: vi.fn(), runConfiguredCommand: vi.fn(),
        } as any;
        const graph = new WorkflowGraphExecutor({
          handlers: { prompt: (node, context) => runGraphCustomNode(customDeps, node, context.task, {}, undefined, context) },
        });
        const ir: WorkflowIr = { version: "v2", name: "overlap-production-chain", columns: [{ id: "todo", name: "Ready", traits: [] }], nodes: [{ id: "start", kind: "start" }, { id: "ordinary-custom-work", kind: "prompt", config: { prompt: "Continue implementation", toolMode: "coding" } }, { id: "end", kind: "end" }], edges: [{ from: "start", to: "ordinary-custom-work" }, { from: "ordinary-custom-work", to: "end" }] };
        await graph.run(h.blocked as any, { experimentalFeatures: { workflowGraphExecutor: true } }, ir);
        await h.store.transitionWorkflowWorkItem(h.item.id, "succeeded", { expectedState: "running", expectedLeaseOwner: planningContinuationDispatchLeaseOwner(h.item), leaseOwner: null, leaseExpiresAt: null });
        expect(acquisition.worktreePath).toBe(repo.worktree);
      },
    });
    const manager = createRuntimeSelfHealingManager(h.store, { requestImmediateSchedule: vi.fn() } as any, { rootDir: repo.root }, { kick });
    startedManagers.push(manager);
    if (order !== "restart-after-finalize") manager.start();

    if (order === "delivery-first") h.blockSettlement();
    const initialDispatch = dispatch(blocked, h.item);
    if (order === "settlement-first") expect(await initialDispatch).toBe("dispatched");
    await Promise.race([h.waitQueuedFor("FN-A"), dispatchFailure]);
    await h.store.updateTask("FN-B", { worktree: repo.worktree, branch: "fusion/fn-b" });

    const finalization = await finalizeHolder(h.store, repo, holder);
    if (order === "delivery-first") { h.settle(); await initialDispatch; }
    if (order === "restart-after-finalize") {
      vi.spyOn(manager, "reclaimSelfOwnedBranchConflicts").mockResolvedValue(0);
      const startupOverlapCatchUp = vi.spyOn(manager, "clearStaleBlockedBy");
      manager.start();
      await manager.runStartupRecovery();
      expect(startupOverlapCatchUp).toHaveBeenCalledTimes(1);
    }

    await Promise.race([h.waitItemState("succeeded"), dispatchFailure]);
    expect(h.item.state).toBe("succeeded");
    expect(h.item.leaseOwner).toBeNull();
    expect(graphEntries).toBe(1);
    expect(finalization.ok).toBe(true);
    /*
    FNXC:OverlapScheduling 2026-10-31-21:41 (RUFU-330):
    The invariant is unchanged — the durable overlap delivery publish must be ordered BEFORE the card
    reaches the complete lane, so a dependent is never woken by a move that already finalized its
    blocker. Only the observed seam moves: finalization's terminal move is the fenced `moveTaskIf`
    (`FNXC:PostMergeEvidenceFence 2026-09-23-08:10`), not the public `moveTask`, and asserting on a
    seam nothing calls anymore would compare against `undefined` and pass on nothing.
    */
    expect(h.store.publishTaskOverlapDeliveries.mock.invocationCallOrder[0]).toBeLessThan(h.store.moveTaskIf.mock.invocationCallOrder[0]);
    expect(h.store.moveTask).not.toHaveBeenCalled();
    expect(h.item).toMatchObject({ state: "succeeded", leaseOwner: null });
    expect(git(repo.worktree, "merge-base", "--is-ancestor", repo.c1, "HEAD")).toBe("");
    expect(readFileSync(join(repo.worktree, "shared.txt"), "utf8")).toContain("C1");
    expect(transportPrompt).toContain("Changed the shared contract");
    expect(transportPrompt).toContain("shared.txt");
    expect(h.episode).toMatchObject({ phase: "delivered", receipt: { decision: "briefing", freshness: "proven", contextDeliveredAt: expect.any(String) } });
    expect(h.blocked.steps[0]?.status).toBe("done");
    manager.stop();
  });

  it("does not let A's completion consume a replacement C overlap episode", async () => {
    const repo = createRepository();
    const blocked = task("FN-B", { baseBranch: "main", baseCommitSha: repo.c0 });
    const holder = holderTask(repo);
    const replacement = task("FN-C", { column: "in-progress" });
    const h = createProductionStore(blocked, holder);
    h.addTask(replacement);
    let ordinaryDispatches = 0;
    let dispatch!: (candidate: Task, item: WorkflowWorkItem) => Promise<boolean>;
    const kick = vi.fn(() => { if (h.item.state === "runnable") void dispatch(h.blocked, h.item); });
    dispatch = createPlanningContinuationDispatcher({
      store: h.store,
      projectId: "fn-332-project",
      isPlannerLive: () => false,
      kick,
      execute: async (candidate) => {
        if (await blockOuterDispatchWhenFileScopeLeaseHeld({ store: h.store, getRunContextFor: () => undefined }, candidate)) return;
        ordinaryDispatches++;
      },
    });
    const manager = createRuntimeSelfHealingManager(h.store, { requestImmediateSchedule: vi.fn() } as any, { rootDir: repo.root }, { kick });
    manager.start();

    expect(await dispatch(blocked, h.item)).toBe("dispatched");
    await vi.waitFor(() => expect(h.item.state).toBe("held"));
    await h.store.transitionQueuedEpisode("FN-B", { overlapBlockedBy: "FN-C" });
    expect(h.blocked.overlapBlockedBy).toBe("FN-C");
    await finalizeHolder(h.store, repo, holder);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(ordinaryDispatches).toBe(0);
    expect(h.item.state).toBe("held");
    expect(h.blocked.overlapBlockedBy).toBe("FN-C");
    expect(h.episodes.find((candidate: any) => candidate.blockerTaskId === "FN-A")).toMatchObject({ observation: { deliveries: expect.any(Array) } });
    expect(h.episodes.find((candidate: any) => candidate.blockerTaskId === "FN-C")).toMatchObject({ phase: "observed", observation: {} });
    manager.stop();
  });

  it("keeps the released continuation held while another dependency remains unmet", async () => {
    const repo = createRepository();
    const blocked = task("FN-B", { baseBranch: "main", baseCommitSha: repo.c0, dependencies: ["FN-D"] });
    const holder = holderTask(repo);
    const dependency = task("FN-D", { column: "todo" });
    const h = createProductionStore(blocked, holder);
    h.addTask(dependency);
    let ordinaryDispatches = 0;
    let dispatch!: (candidate: Task, item: WorkflowWorkItem) => Promise<boolean>;
    const kick = vi.fn(() => { if (h.item.state === "runnable") void dispatch(h.blocked, h.item); });
    dispatch = createPlanningContinuationDispatcher({
      store: h.store,
      projectId: "fn-332-project",
      isPlannerLive: () => false,
      kick,
      execute: async (candidate) => {
        if (await blockOuterDispatchWhenFileScopeLeaseHeld({ store: h.store, getRunContextFor: () => undefined }, candidate)) return;
        if (await blockOuterDispatchWhenDependenciesUnmet({ store: h.store, getRunContextFor: () => undefined }, candidate)) return;
        ordinaryDispatches++;
      },
    });
    const manager = createRuntimeSelfHealingManager(h.store, { requestImmediateSchedule: vi.fn() } as any, { rootDir: repo.root }, { kick });
    manager.start();

    expect(await dispatch(blocked, h.item)).toBe("dispatched");
    await vi.waitFor(() => expect(h.item.state).toBe("held"));
    await finalizeHolder(h.store, repo, holder);
    await vi.waitFor(() => expect(h.blocked.blockedBy).toBe("FN-D"));

    expect(ordinaryDispatches).toBe(0);
    expect(h.blocked.overlapBlockedBy).toBeNull();
    expect(h.item.state).toBe("held");
    expect(h.blocked.dependencies).toEqual(["FN-D"]);
    manager.stop();
  });

  /*
  FNXC:OverlapScheduling 2026-11-29-04:35 (RUFU-715): this file once carried a case named
  `refuses the wake while the review-lane holder's checkout is still non-empty and grants it only on
  landing`. It is superseded by landed decision 8732b83b1f (RUFU-832), whose block at `holderTask()`
  above records that a review-trait lane no longer holds a file-scope lease and moves the fixture holder
  to `in-progress` for exactly that reason, so the case's premise (a REVIEW-lane holder whose retained
  checkout refuses the dispatch) is the contract this fork declined rather than one it guards. The refusal
  it meant to prove is asserted where the retained contract does hold: a WIP-lane holder with a retained
  checkout queues the dependent in the three `it.each` orders above (`transitionQueuedEpisode` with
  `overlapBlockedBy: FN-A`, zero graph entries until landing), and the review-lane direction is owned by
  review-lane-file-scope-lease-release.test.ts:305. A test that asserts a deliberately removed contract
  guards nothing, so it is deleted rather than made to pass.
  */

  /*
  FNXC:FileScopeRecovery 2026-11-20-21:29 (RUFU-715):
  The other half of "a stale lease does not wake": a holder carrying a release receipt that names the
  waiting card as a released follower must NOT hand its files over once the receipt's scope fingerprint
  stopped matching the card's real scope — an out-of-band PROMPT.md edit is exactly how that happens, and
  the waiver would then free files the holder never declared. Production's answer is to clear the receipt
  behind its revision fence and keep the claim, so both facts are asserted here: no dispatch, and the row
  no longer carries the receipt. The waiver-POSITIVE direction (a matching receipt really does release the
  named followers) is owned by scheduler-overlap-lease-until-done.test.ts and
  executor-file-scope-lease-dispatch-gate.test.ts, not duplicated here.
  */
  it("clears a lease release whose scope no longer matches instead of waking the waiting card on it", async () => {
    const repo = createRepository();
    const blocked = task("FN-B", { baseBranch: "main", baseCommitSha: repo.c0 });
    const holder = {
      ...holderTask(repo),
      paused: true,
      fileScopeLeaseRelease: {
        holderId: "FN-A",
        scopeFingerprint: "stale-scope-fingerprint",
        releasedFollowerIds: ["FN-B"],
        checkoutIdentity: "no-checkout" as const,
        inspectedAt: "2026-11-20T00:00:00.000Z",
        revision: 1,
      },
    };
    const h = createProductionStore(blocked, holder);
    let graphEntries = 0;
    let dispatch!: (candidate: Task, item: WorkflowWorkItem) => Promise<boolean>;
    const kick = vi.fn(() => { if (h.item.state === "runnable") void dispatch(h.blocked, h.item); });
    dispatch = createPlanningContinuationDispatcher({
      store: h.store,
      projectId: "fn-332-project",
      isPlannerLive: () => false,
      kick,
      execute: async (candidate) => {
        if (await blockOuterDispatchWhenFileScopeLeaseHeld({ store: h.store, getRunContextFor: () => undefined }, candidate)) return;
        graphEntries++;
      },
    });
    const manager = createRuntimeSelfHealingManager(h.store, { requestImmediateSchedule: vi.fn() } as any, { rootDir: repo.root }, { kick });
    manager.start();

    expect(await dispatch(blocked, h.item)).toBe("dispatched");
    await h.waitQueuedFor("FN-A");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(graphEntries).toBe(0);
    expect(h.item.state).toBe("held");
    expect(h.blocked.overlapBlockedBy).toBe("FN-A");
    expect((await h.store.getTask("FN-A")).fileScopeLeaseRelease).toBeUndefined();
    manager.stop();
  });

  it.each([
    ["absent", undefined],
    ["throw", () => { throw new Error("sink down"); }],
    ["reject", () => Promise.reject(new Error("sink rejected"))],
    ["hang", () => new Promise(() => undefined)],
  ])("keeps a no-op owner decision unchanged with an %s audit sink", async (_label, audit) => {
    let revision = 1;
    const store = {
      listTaskOverlapWaits: vi.fn(async () => [{ taskId: "FN-B", episodeId: "ep-1", blockerTaskId: "FN-A", phase: "observed", revision, attempt: 0, observation: { deliveries: [{ blockerTaskId: "FN-A", repository: ".", noOp: true, paths: [], evidence: "merge-details" }] } }]),
      claimTaskOverlapWait: vi.fn(async ({ owner }) => ({ taskId: "FN-B", episodeId: "ep-1", blockerTaskId: "FN-A", phase: "analyzing", revision: ++revision, attempt: 1, owner })),
      completeTaskOverlapWait: vi.fn(async ({ owner, phase, receipt }) => ({ taskId: "FN-B", episodeId: "ep-1", blockerTaskId: "FN-A", phase, revision: ++revision, attempt: 1, owner, receipt })),
      getTask: vi.fn(async () => task("FN-B")),
      recordRunAuditEvent: audit ?? vi.fn(async () => undefined),
    } as any;
    await expect(synchronizeOverlapWaitBeforeExecution({ task: task("FN-B"), store, worktreePath: process.cwd(), owner: "graph-owner" })).resolves.toMatchObject({ analysis: { decision: "resume" } });
  });

  /*
  FNXC:OverlapWaitSynchronization 2026-09-15-19:20:
  FN-429. Two production surfaces reach the gate with no usable base refresh: the external execution route
  (`run-implementation`, which passes no `refresh` at all) and the worktrunk backend (whose
  `refreshExistingWorktree` declines). A rewritten delivery must reconcile on both, because no refresh can
  ever restore a SHA the integration-branch rebase replaced.
  */
  it.each([
    ["external execution route without any refresh", "none"],
    ["worktrunk backend whose refresh declines", "declined"],
  ] as const)("reconciles a rebased delivery through the %s", async (_label, refreshShape) => {
    const root = mkdtempSync(join(tmpdir(), "fn-429-chain-"));
    cleanup.push(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.email", "fusion@example.test");
    git(root, "config", "user.name", "Fusion Test");
    writeFileSync(join(root, "shared.txt"), "contract v0\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "C0");
    const c0 = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "-b", "holder", c0);
    writeFileSync(join(root, "shared.txt"), "contract v1\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "feat(FN-A): deliver", "-m", "Fusion-Task-Id: FN-A\nFusion-Task-Lineage: lineage-a");
    const before = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "main");
    writeFileSync(join(root, "upstream.txt"), "upstream\n");
    git(root, "add", ".");
    git(root, "commit", "-qm", "upstream work");
    git(root, "checkout", "-q", "holder");
    git(root, "rebase", "-q", "--onto", "main", c0, "holder");
    const after = git(root, "rev-parse", "HEAD");
    git(root, "checkout", "-q", "main");
    git(root, "merge", "-q", "--ff-only", "holder");
    const execution = join(root, ".worktrees", "fn-b");
    mkdirSync(join(root, ".worktrees"), { recursive: true });
    git(root, "worktree", "add", "-q", "-b", "fusion/fn-b", execution, "main");

    let episode: any = {
      taskId: "FN-B", episodeId: "episode-chain", blockerTaskId: "FN-A", blockerLineageId: "lineage-a", phase: "observed", revision: 1, attempt: 0,
      observation: { deliveries: [{ blockerTaskId: "FN-A", blockerLineageId: "lineage-a", repository: ".", landedSha: before, summary: "Delivered the contract", evidence: "merge-details" }] },
    };
    const blocked = task("FN-B", { worktree: execution, branch: "fusion/fn-b" });
    const store = {
      getTask: vi.fn(async () => blocked),
      logEntry: vi.fn(async () => undefined),
      recordRunAuditEvent: vi.fn(async () => undefined),
      listTaskOverlapWaits: vi.fn(async () => [episode]),
      claimTaskOverlapWait: vi.fn(async (claim: any) => (episode = { ...episode, phase: "analyzing", owner: claim.owner, revision: episode.revision + 1 })),
      completeTaskOverlapWait: vi.fn(async (input: any) => (episode = { ...episode, phase: input.phase, receipt: input.receipt, revision: episode.revision + 1 })),
    } as any;
    const declinedRefresh = vi.fn(async () => ({ skipped: true, kind: "backend-unsupported" }));

    await synchronizeOverlapWaitBeforeExecution({
      task: blocked, store, worktreePath: execution, owner: "external-owner",
      ...(refreshShape === "declined" ? { refresh: declinedRefresh } : {}),
    });

    if (refreshShape === "declined") expect(declinedRefresh).toHaveBeenCalledOnce();
    expect(episode.phase).toBe("ready");
    expect(episode.receipt.deliveryProofs[0]).toMatchObject({ landedSha: before, reconciledSha: after, reconciliationProof: "patch-id+task-trailer", freshness: "proven" });
  });
});
