/**
 * Project-scoped TaskStore resolver for the dashboard server.
 *
 * Caches TaskStore instances by projectId so that SSE subscriptions
 * and API route handlers for the same project share a single in-memory
 * EventEmitter. Without this cache, every call to
 * `TaskStore.getOrCreateForProject()` creates an independent TaskStore
 * with its own EventEmitter — mutations on one instance would never
 * reach SSE listeners on another, breaking real-time dashboard updates
 * for project-scoped views.
 *
 * Usage:
 *   import { getOrCreateProjectStore } from "./project-store-resolver.js";
 *   const store = await getOrCreateProjectStore(projectId);
 */

import { buildConsumerId, countRunningAgentTasks, countStrandedLiveReviewerRuns, countStrandedLiveReviewerRunsByTask, enrichRunningAgentTaskShape, prefetchWorkflowSelections, resolveWorkflowIrForTask, type TaskStore, type WorkflowSelectionCache } from "@fusion/core";

/**
 * Internal cache: projectId → TaskStore instance.
 * Keyed by projectId (not project path) because the dashboard server
 * routes identify projects by their central-registry ID.
 */
/*
FNXC:RetentionCensus 2026-09-23-09:35 (RUFU-257):
`storeCache` holds one live TaskStore per project the server currently serves. Its deletion owner is the
project-eviction path (and the shutdown path), which closes the store and removes the entry in the same
transaction of events, so a project the server stops serving stops costing memory.
*/
// retention-owner-deleted: one TaskStore per opened project — dropped by the eviction and shutdown paths that close that store
const storeCache = new Map<string, TaskStore>();

/**
 * In-flight creation promises, keyed by projectId.
 * Prevents concurrent requests from creating duplicate store instances
 * before the first creation completes and is added to storeCache.
 */
/*
FNXC:RetentionCensus 2026-09-23-09:35 (RUFU-257):
`pendingCreations` is a single-flight lease, not a cache: the entry is deleted in the creation's
`finally`, so it cannot outlive the request that asked for the store.
*/
// retention-owner-deleted: single-flight store-creation lease — the entry is deleted in the creation's finally block
const pendingCreations = new Map<string, Promise<TaskStore>>();

/**
 * Track which stores have been fully initialized for real-time operation
 * (watcher started). This prevents duplicate watch() calls on repeated
 * lookups.
 */
/*
FNXC:RetentionCensus 2026-09-23-09:35 (RUFU-257):
`initializedProjects` is the migration-run-once flag that pairs 1:1 with a `storeCache` entry, and the
eviction path removes both, so its cardinality is opened projects.
*/
// retention-owner-deleted: one flag per opened project — cleared together with its storeCache entry by eviction/shutdown
const initializedProjects = new Set<string>();
/**
 * FNXC:RuntimeStartupWiring 2026-06-24-10:10:
 * Backend shutdown handles for stores booted via createTaskStoreForBackend.
 * Keyed by projectId so eviction can release the connection pool AND stop an
 * embedded PostgreSQL process (if one was started). The TaskStore.close()
 * call in evictProjectStore already closes the AsyncDataLayer pool; this map
 * adds the embedded-cluster teardown that the layer does not own.
 */
/*
FNXC:RetentionCensus 2026-09-23-09:35 (RUFU-257):
`backendShutdowns` remembers how to stop the engine/worker backends that came up with a project's
store; the eviction and shutdown paths delete the entry once those backends are stopped, so its
cardinality is projects currently being served.
*/
// retention-owner-deleted: one shutdown hook per booted backend — removed when that project's store is evicted or shut down
const backendShutdowns = new Map<string, () => Promise<void>>();
/*
FNXC:PostgresResourceLifecycle 2026-07-14-21:35:
Eviction barriers carry cleanup ownership instead of only recording boolean state. Concurrent project or global eviction callers must share and await the same promise so no caller can reopen store creation while an earlier backend shutdown is still pending.
*/
/*
FNXC:RetentionCensus 2026-09-23-09:35 (RUFU-257):
`pendingEvictions` is a barrier so concurrent evictions of one project wait on the same teardown instead
of racing a second one. Its entry is deleted when the barrier settles.
*/
// retention-owner-deleted: one eviction barrier per in-flight eviction — deleted when the barrier settles
const pendingEvictions = new Map<string, Promise<void>>();
let pendingGlobalEviction: Promise<void> | undefined;
/*
FNXC:RetentionCensus 2026-09-23-09:35 (RUFU-257):
`projectRegisteredListeners` is a subscription registry: `onProjectRegistered` returns an unsubscribe
that removes the listener, so cardinality is live subscribers rather than accumulated registrations.
*/
// retention-owner-deleted: subscriber set — every add returns an unsubscribe that deletes the listener
const projectRegisteredListeners = new Set<(projectId: string, store: TaskStore) => void>();

/**
 * Optional callback invoked once when a new project store is first created.
 * Used by the dashboard server to lazily start an engine for secondary projects.
 */
let _onProjectFirstCreated: ((projectId: string) => void) | undefined;

/**
 * Register a callback to be called once when a new project is first accessed.
 * The callback fires after the store is cached — exactly once per projectId.
 * Pass `undefined` to clear the callback.
 */
export function setOnProjectFirstCreated(cb: ((projectId: string) => void) | undefined): void {
  _onProjectFirstCreated = cb;
}

/**
 * Get or create a cached TaskStore for the given projectId.
 *
 * - First call for a projectId: creates, inits, and caches the store.
 *   Also starts the SQLite polling watcher so external changes (CLI,
 *   engine agents) are detected and emitted as events.
 * - Subsequent calls: returns the cached instance immediately.
 *
 * Concurrent calls for the same projectId are deduplicated via a pending
 * promise map, preventing the race condition where the SSE endpoint and
 * an API mutation request both miss the cache and create separate store
 * instances with independent EventEmitters.
 *
 * @param projectId - The central-registry project ID
 * @returns A shared TaskStore instance for this project
 */
export async function getOrCreateProjectStore(projectId: string): Promise<TaskStore> {
  if (pendingGlobalEviction || pendingEvictions.has(projectId)) {
    throw new Error(`Project store ${projectId} is shutting down`);
  }
  const cached = storeCache.get(projectId);
  if (cached) {
    return cached;
  }

  // Deduplicate concurrent creation requests so SSE and API routes always
  // share the same store instance even when both call this before the first
  // creation completes.
  const pending = pendingCreations.get(projectId);
  if (pending) {
    return pending;
  }

  const creation = (async () => {
    const { createTaskStoreForBackend } = await import("@fusion/core");

    // FNXC:BackendFlip 2026-06-26-14:40:
    // Consult the startup factory to boot a PostgreSQL-backed TaskStore for
    // this project. Post default-flip: the factory boots embedded PG by
    // default when DATABASE_URL is unset, external PG when DATABASE_URL is
    // set. The factory applies the schema baseline and integrates the
    // dual-read harness when FUSION_DUAL_READ=1.
    /*
    FNXC:CrossProcessDeleteObservation 2026-08-01-12:14:
    This dashboard-owned, SSE-subscribed store needs its own project-scoped stream. The role-only
    identity is restart-stable and must not share the engine consumer's cursor or fenced lease.
    */
    const backendBoot = await createTaskStoreForBackend({ projectId, consumerId: buildConsumerId("dashboard") });
    // FNXC:PostgresFinalCutover 2026-07-14-17:20: Project-scoped dashboard
    // stores are always factory-backed PostgreSQL stores.
    const store = backendBoot.taskStore;
    backendShutdowns.set(projectId, backendBoot.shutdown);
    try {
      // Start watching for external changes (CLI, engine agents, etc.)
      // so SSE listeners receive live events even when mutations happen
      // outside this process.
      if (!initializedProjects.has(projectId)) {
        await store.watch();
        initializedProjects.add(projectId);
      }
      if (pendingGlobalEviction || pendingEvictions.has(projectId)) {
        throw new Error(`Project store ${projectId} was evicted during creation`);
      }
      storeCache.set(projectId, store);
    } catch (error) {
      /* FNXC:PostgresResourceLifecycle 2026-07-14-18:04: A project store whose watcher fails never enters the cache, so resolver-owned backend resources must be shut down on the rejected creation path. */
      initializedProjects.delete(projectId);
      backendShutdowns.delete(projectId);
      storeCache.delete(projectId);
      try {
        store.stopWatching();
        await Promise.resolve(store.close());
      } catch {
        // The startup-factory shutdown below remains the authoritative cleanup.
      }
      await backendBoot.shutdown().catch(() => undefined);
      throw error;
    } finally {
      pendingCreations.delete(projectId);
    }

    // Notify once that a new project was first accessed
    if (_onProjectFirstCreated) {
      _onProjectFirstCreated(projectId);
    }

    for (const listener of projectRegisteredListeners) {
      listener(projectId, store);
    }

    return store;
  })();

  pendingCreations.set(projectId, creation);
  return creation;
}

/**
 * Remove a cached store and stop its watcher.
 * Useful for cleanup on project removal or server shutdown.
 */
export function evictProjectStore(projectId: string): Promise<void> {
  /*
  FNXC:PostgresResourceLifecycle 2026-07-14-18:42:
  Eviction is an awaited barrier. Mark the project before waiting for an in-flight factory boot so that boot cannot insert a late cache entry, then capture/delete the shutdown handle before invocation to guarantee exactly-once backend ownership across concurrent cleanup paths.
  */
  const existingEviction = pendingEvictions.get(projectId);
  if (existingEviction) return existingEviction;

  let resolveBarrier!: () => void;
  let rejectBarrier!: (error: unknown) => void;
  const evictionBarrier = new Promise<void>((resolve, reject) => {
    resolveBarrier = resolve;
    rejectBarrier = reject;
  });
  pendingEvictions.set(projectId, evictionBarrier);

  void (async () => {
    try {
      const pending = pendingCreations.get(projectId);
      if (pending) await pending.catch(() => undefined);

      const store = storeCache.get(projectId);
      storeCache.delete(projectId);
      initializedProjects.delete(projectId);
      if (store) {
        try {
          store.stopWatching();
          await Promise.resolve(store.close());
        } catch {
          // Backend shutdown still runs even when watcher/store cleanup fails.
        }
      }

      const backendShutdown = backendShutdowns.get(projectId);
      backendShutdowns.delete(projectId);
      if (backendShutdown) await backendShutdown().catch(() => undefined);
      if (pendingEvictions.get(projectId) === evictionBarrier) {
        pendingEvictions.delete(projectId);
      }
      resolveBarrier();
    } catch (error) {
      if (pendingEvictions.get(projectId) === evictionBarrier) {
        pendingEvictions.delete(projectId);
      }
      rejectBarrier(error);
    }
  })();

  return evictionBarrier;
}

/**
 * Evict all cached stores. Used during server shutdown.
 */
export function evictAllProjectStores(): Promise<void> {
  if (pendingGlobalEviction) return pendingGlobalEviction;

  let resolveBarrier!: () => void;
  let rejectBarrier!: (error: unknown) => void;
  const globalBarrier = new Promise<void>((resolve, reject) => {
    resolveBarrier = resolve;
    rejectBarrier = reject;
  });
  pendingGlobalEviction = globalBarrier;

  void (async () => {
    try {
      const pendingIds = [...pendingCreations.keys()];
      await Promise.allSettled([...pendingCreations.values()]);
      const projectIds = new Set([
        ...pendingIds,
        ...storeCache.keys(),
        ...backendShutdowns.keys(),
        ...pendingEvictions.keys(),
      ]);
      await Promise.all([...projectIds].map((projectId) => evictProjectStore(projectId)));
      pendingCreations.clear();
      if (pendingGlobalEviction === globalBarrier) pendingGlobalEviction = undefined;
      resolveBarrier();
    } catch (error) {
      if (pendingGlobalEviction === globalBarrier) pendingGlobalEviction = undefined;
      rejectBarrier(error);
    }
  })();

  return globalBarrier;
}

/**
 * Invalidate the global settings cache in all cached project stores.
 *
 * Each project-specific TaskStore holds its own GlobalSettingsStore with an
 * in-memory cache. When global settings are updated via the main store (e.g.,
 * PUT /settings/global), the file on disk is updated but the per-project
 * caches remain stale. Calling this function forces the next getSettings()
 * call in each project store to re-read from disk.
 */
export function invalidateAllGlobalSettingsCaches(): void {
  for (const store of storeCache.values()) {
    store.getGlobalSettingsStore().invalidateCache();
  }
}

export function listRegisteredProjectStores(): Array<{ projectId: string; store: TaskStore }> {
  return Array.from(storeCache.entries(), ([projectId, store]) => ({ projectId, store }));
}

/**
 * FNXC:GlobalConcurrencyControls 2026-06-26-18:20:
 * The live running-agent count must include every top-level slot holder: in-progress executors, active triage planners, and active in-review reviewer/merger/fix agents. Delegate to the shared core predicate so the footer and Command Center cannot under-count in-review work.
 */
/*
FNXC:RunningAgentCountReadProjection 2026-11-08-07:55 (RUFU-871):
The footer/Command-Center running-agent count is the process's second whole-board reader: the read
attribution windows show `countRunningAgentsInStore < defaultCountAgents < sampleDomain` inside the
top five `listTasks` callers in every window, once per registered project every 5 s, plus every
footer request. Allocation sampling over 60 s of ordinary traffic put 90 % of the process's 788 MB in
the PostgreSQL driver itself — `DataRow` 417 MB (53 %) for whole materialized rows and `fromJson`
276 MB (35 %) for their jsonb columns — so what this read SELECTs is the cost, not what it does after.

It now declares `workflowStepResults` as the ONLY wide member it reads, which takes
`comments`/`steeringComments`, `description`, `summary`, `steps`, `attachments` and the thirteen-column
`source` family (including `sourceMetadata`) out of the SELECT. Measured on the shaped fixture row in
`packages/core/src/task-store/__tests__/read-column-cost.test.ts`: 4 998 B/row of jsonb plus 1 204
B/row of description/summary text becomes 904 B/row.

The consumer enumeration is the safety half, and it is short because the function returns a NUMBER — no
Task escapes it. `resolveWorkflowIrForTask` dereferences `task.id`; `enrichRunningAgentTaskShape`
dereferences `task.column`; `countRunningAgentTasks` → `isRunningAgentTask` dereferences
`column`, `status`, `paused`, `userPaused`, `checkedOutBy`, `externalBlock`, `columnTerminalKind`,
`planningIsLive`, `checkoutProvenEmpty` and the four enrich flags, plus `workflowStepResults` for the
pending-step-lease arm — the one wide member kept. `externalBlock`, `checkedOutBy`,
`enabledWorkflowSteps` and `dependencies` are not declarable at all, so they stay selected whatever a
caller declares and the external-block and dependency arms answer from real data.

`derive: false` is load-bearing here, not a bonus. The board-badge derivations are NOT a pure post-pass
over fields they do not consume: `hydrateTaskStallReason` reads `task.sourceMetadata`, and
`getTaskAgeStalenessSignal` reads `task.mergeDetails`. Under a declared read-set that drops
`sourceMetadata`, leaving derivation ON would not fail — it would silently derive a different badge from
missing input. `derive: false` is the honest half: RUFU-201's contract is that every PERSISTED field
stays byte-identical and derived fields stay undefined by construction, which is exactly the shape this
consumer wants because it reads no derived field at all — `isRunningAgentTask` answers from
`column`/`status`/`paused`/`userPaused`/`checkedOutBy`/`externalBlock`/`workflowStepResults` plus the
enrich flags, never a badge. It also stops this 5 s reader funding the derivation prelude's own
`task_workflow_selection` and `workflow_prompt_overrides` reads (RUFU-201).

One last measured detail: an absent `description` column hydrates to `undefined` where a SQL NULL one
hydrates to `null`, and `description` is the ONLY droppable field where absent and NULL differ (every
other droppable field hydrates the same either way — `steps` -> [], `sourceIssue` -> {}, the rest ->
undefined). No consumer here dereferences `description`, and that whole absent-shape table is pinned at
`packages/core/src/task-store/__tests__/read-column-projection-parity.test.ts`.
*/
export async function countRunningAgentsInStore(store: TaskStore): Promise<number> {
  const tasks = await store.listTasks({ slim: true, derive: false, fields: ["workflowStepResults"] });
  const irCache = new Map();
  /*
  FNXC:RunningAgentCountSelectionBatch 2026-11-11-08:55:
  The read projection above narrowed WHICH COLUMNS this reader pulls; it did not narrow HOW OFTEN it
  pulls a workflow selection. `irCache` collapsed IR reads to one per workflow, but each task still
  resolved its own selection row, so a board of N cards cost N round trips every 5 s tick. Measured on
  production: 843 + 310 open cards in the two registered stores at a 5 s domain tick = ~230 single-row
  `task_workflow_selection` SELECTs per second, which the read-attribution seam recorded as 64 953
  `workflowSelection` reads in one 5-minute window and which was 78 % of all active PostgreSQL time — the
  single largest consumer of the main thread on BOTH hosts, since both serve this sampler. It is the
  caller `sampleDomain < defaultCountAgents < countRunningAgentsInStore` that RUFU-871's own note names.

  One batched project-scoped `IN (...)` read now fills a pass-owned selection cache, so the per-task
  resolution below answers from it. This is the established primitive for exactly this shape
  (`prefetchWorkflowSelections` is what the board hydration, scheduler, triage, self-healing and
  capacity passes already use) chosen because board size must not multiply round trips — the issue #3364
  note at that reader is a measured 23 s prefetch made of sequential per-task reads over a 3-connection
  pool.

  Failure keeps today's behavior exactly: `prefetchWorkflowSelections` returns `{batched: 0, singles: N}`
  and leaves the cache untouched when the store has no batch reader or the batch fails, and an absent
  selection still resolves to the `builtin:coding` fallback rather than an error. Counts cannot drift, the
  selection cache is per pass, so a workflow edit a second later is read fresh.
  */
  const selectionCache: WorkflowSelectionCache = new Map();
  await prefetchWorkflowSelections(store, tasks.map((task) => task.id), selectionCache);
  /*
  FNXC:ConcurrencyIndicators 2026-08-03-12:00:
  FN-8453 requires dashboard store counts to enrich custom workflow traits before
  the pure predicate runs; otherwise a custom complete card with stale session
  metadata would falsely consume displayed/global top-level concurrency.
  */
  const enriched = await Promise.all(tasks.map(async (task) =>
    enrichRunningAgentTaskShape(task, await resolveWorkflowIrForTask(store, task.id, irCache, selectionCache)),
  ));
  return countRunningAgentTasks(enriched);
}

/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
Per-store stranded-reviewer-run readers for the domain sampler, sitting beside `countRunningAgentsInStore`.
Both delegate to the ledger's own readers, which share the sweep's single candidate WHERE clause - one
aggregate query each, never a list-plus-count on the 5 s tick (RUFU-871's cost note above is the reason).
The count is a CANDIDATE count past the liveness floor, not a liveness proof: the liveness triple is
in-process engine state these readers do not own. A store without a project-bound layer throws, exactly
like every other ledger entry point; the sampler's fan-out turns that into a zeroed project, never a
dropped one.
*/
export async function countStrandedReviewerRunsInStore(store: TaskStore): Promise<number> {
  return countStrandedLiveReviewerRuns(store);
}

/** Per-card concentration of the same population: task id -> stranded rows on that card. */
export async function countStrandedReviewerRunsByTaskInStore(store: TaskStore): Promise<Record<string, number>> {
  return countStrandedLiveReviewerRunsByTask(store);
}

/**
 * FNXC:GlobalConcurrencyControls 2026-06-26-17:22:
 * The dashboard live-count source is restricted to already-open project stores so global concurrency reads never open a project, start a watcher, or start an engine/runtime just to answer currently-active counts.
 */
export async function countRunningAgentsInRegisteredProjectStores(projectIds: readonly string[]): Promise<Record<string, number>> {
  const requestedProjectIds = new Set(projectIds);
  const counts: Record<string, number> = {};

  await Promise.all(listRegisteredProjectStores().map(async ({ projectId, store }) => {
    if (!requestedProjectIds.has(projectId)) {
      return;
    }

    counts[projectId] = await countRunningAgentsInStore(store);
  }));

  return counts;
}

export function onProjectStoreRegistered(listener: (projectId: string, store: TaskStore) => void): () => void {
  projectRegisteredListeners.add(listener);
  return () => {
    projectRegisteredListeners.delete(listener);
  };
}
