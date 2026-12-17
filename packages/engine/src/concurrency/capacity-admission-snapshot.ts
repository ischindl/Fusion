import type { Task, TaskStore, WorkflowIrResolverStore, WorkflowSelectionCache } from "@fusion/core";
import {
  persistedTopLevelAgentTaskHoldsFromStore,
  type CapacityEmptinessProof,
  type CapacityEnrichmentCaches,
  type AgentTaskHold,
} from "./concurrency.js";

/*
FNXC:CapacityAdmissionSnapshot 2026-10-25-20:41 (RUFU-627 Step 3):
Every admission evaluation that needed the running-agent holder set read the board once and then
called `persistedTopLevelAgentTaskIdsFromStore(store, tasks, undefined, …)`. Passing `undefined`
caches made `enrichedTopLevelAgentTasksFromStore` allocate a fresh IR cache per call AND resolve each
row's workflow identity through `getTaskWorkflowSelectionAsync` one card at a time, so a 2 417-row
board paid up to one selection SELECT per card per evaluation — four times per engine loop across
`triage.ts`, `project-engine.ts`, and `in-process-runtime.ts`. This is the engine-side half of
RUFU-698: the scheduler already shares one pass-scoped cache pair between its two capacity
dimensions (scheduler.ts `capacityCaches`); these lanes did not even share inside one evaluation.

The pass object below is the reuse seam: ONE hydrated row set, ONE prefilled selection cache, ONE IR
cache, and a selection-served store view so nested resolvers cannot re-query what the pass already
read. It stays pass-scoped and is never a memo — a workflow-selection write invalidates lane state,
so the next evaluation must observe it (RUFU-073). Callers construct it per evaluation; there is
deliberately no module-level cache to outlive one.
*/

/** The two capacity dimensions derived from one board read inside one evaluation. */
export interface CapacityAdmissionFacts {
  /** Task ids the agent-capability predicate currently counts as running. */
  agentTaskIds: string[];
  /**
   * The same holder set, with the arm(s) of the predicate that hold each one.
   *
   * FNXC:CapacityModel 2026-11-28-09:50 (RUFU-616 Step 6):
   * Additive and derived in the SAME enrichment pass, because a lane that wants to say WHO holds a
   * saturated cap must not have to re-read the board to find out -- that second read is how a repair
   * becomes the outage on a three-connection pool. Ids and arms come from one classification, so the
   * reason a holder names is the reason the count admitted it.
   */
  holders: AgentTaskHold[];
}

export interface CapacityAdmissionPass {
  /** The pass-owned cache pair; share it with any other derivation over the same rows. */
  readonly caches: CapacityEnrichmentCaches;
  /** Selection-served view of `store`, so nested resolvers reuse `caches.selectionCache`. */
  readonly store: WorkflowIrResolverStore;
  /** Derive the agent-holder set from rows the caller already hydrated — never re-read the board here. */
  runningAgentTaskIds(tasks: Task[], emptinessProof?: CapacityEmptinessProof): Promise<CapacityAdmissionFacts>;
}

/*
FNXC:CapacityAdmissionSnapshot 2026-10-25-20:41 (RUFU-627 Step 3):
Prefill ladder mirrors scheduler.ts deliberately, including its two failure modes: a store without the
batch reader falls back to per-task reads, and a BATCH TRANSPORT FAILURE must not default the whole
evaluation to `builtin:coding` — it retries per task instead, because defaulting would merge distinct
capacity pools before the caller could retry the row. Ids the batch genuinely has no selection for stay
absent from the cache (not `undefined`-seeded), so the store view falls through to the live read.
*/
async function prefillSelectionCache(store: TaskStore, taskIds: string[]): Promise<WorkflowSelectionCache> {
  const selectionCache: WorkflowSelectionCache = new Map();
  const readPerTask = async () => {
    await Promise.all(taskIds.map(async (taskId) => {
      try {
        const selection = await store.getTaskWorkflowSelectionAsync(taskId);
        if (selection !== undefined) selectionCache.set(taskId, selection);
      } catch { /* no selection: the IR resolver's documented default applies */ }
    }));
  };
  if (!store.getTaskWorkflowSelectionsAsync) {
    await readPerTask();
    return selectionCache;
  }
  try {
    const selections = await store.getTaskWorkflowSelectionsAsync(taskIds);
    for (const taskId of taskIds) {
      const selection = selections.get(taskId);
      if (selection !== undefined) selectionCache.set(taskId, selection);
    }
  } catch {
    await readPerTask();
  }
  return selectionCache;
}

/**
 * Open one capacity-admission evaluation over rows the caller has already hydrated.
 *
 * Call this once per evaluation, pass the resulting `caches` / `store` to every capacity derivation
 * that runs over those rows, and drop the object afterwards: its lifetime IS the evaluation.
 */
export async function openCapacityAdmissionPass(
  store: TaskStore,
  tasks: readonly Task[],
): Promise<CapacityAdmissionPass> {
  const selectionCache = await prefillSelectionCache(store, [...new Set(tasks.map((task) => task.id))]);
  const caches: CapacityEnrichmentCaches = { irCache: new Map(), selectionCache };
  /*
  FNXC:CapacityModel 2026-09-01-14:49 (mechanism copied from scheduler.ts `selectionCachedStore`):
  Without this view, a resolver reached through the enrichment path would add one selection query per
  card after the batch — which is exactly issue #3364's three-connection-pool saturation.

  FNXC:ReadAttribution 2026-12-17-17:32 (RUFU-889):
  The cache handoffs are NAMED, non-`async` functions: a hit returns an already-settled promise and a
  miss forwards the receiver call directly on the caller's synchronous turn, so a sampled attribution
  stack names the function that asked instead of an anonymous closure. The optional-reader fallback
  (a store without the async reader) and the `this` binding are preserved.
  */
  function serveSelectionRead(
    taskId: string,
  ): Promise<{ workflowId: string; stepIds: string[] } | undefined> {
    if (selectionCache.has(taskId)) return Promise.resolve(selectionCache.get(taskId));
    /*
    FNXC:CapacityPassSelectionReadShape 2026-12-17-17:40 (RUFU-889 Step 4):
    A miss that reaches the live reader is recorded on fulfillment — including the
    absent-selection answer, which is the N+1 shape the batch prefill deliberately never seeds
    (RUFU-312: a batch may not infer absence for an id it did not read). A throwing read settles
    its rejection and records nothing, so a failed read stays retryable exactly as before. The
    fill is pass-scoped: this cache lives and dies with the evaluation, so a write committed after
    the pass opened is never shadowed by it, and the shipped 500 ms memo keeps its own bound.
    */
    const read = store.getTaskWorkflowSelectionAsync;
    const live = typeof read === "function"
      ? read.call(store, taskId)
      : Promise.resolve(store.getTaskWorkflowSelection?.(taskId));
    return live.then((selection) => {
      selectionCache.set(taskId, selection);
      return selection;
    });
  }
  function serveSelectionReadSync(taskId: string): { workflowId: string; stepIds: string[] } | undefined {
    if (selectionCache.has(taskId)) return selectionCache.get(taskId);
    /*
    FNXC:CapacityPassSelectionReadShape 2026-12-17-19:06 (RUFU-889 code review P2):
    The sync leg mirrors the async leg's miss-fill: a fulfilled sync read (including an
    absent-selection answer) is recorded into the pass cache, so "one read per id per pass" holds on
    BOTH legs for stores that expose only the sync reader (mock/test-mode shapes). A throwing read
    propagates before the fill and records nothing, staying retryable. A store WITHOUT the sync
    reader records nothing — undefined from a missing reader is never an absence answer.
    */
    const read = store.getTaskWorkflowSelection;
    if (typeof read !== "function") return undefined;
    const selection = read.call(store, taskId);
    selectionCache.set(taskId, selection);
    return selection;
  }
  const cachedStore = new Proxy(store as WorkflowIrResolverStore, {
    get: (target, property, receiver) => {
      if (property === "getTaskWorkflowSelectionAsync") {
        return serveSelectionRead;
      }
      if (property === "getTaskWorkflowSelection") {
        return serveSelectionReadSync;
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return {
    caches,
    store: cachedStore,
    runningAgentTaskIds: async (rows, emptinessProof) => {
      const holds = await persistedTopLevelAgentTaskHoldsFromStore(
        cachedStore,
        rows,
        caches,
        emptinessProof,
      );
      return {
        agentTaskIds: holds.map((hold) => hold.taskId),
        holders: holds,
      };
    },
  };
}
