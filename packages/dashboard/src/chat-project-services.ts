import { AgentStore, ChatStore, type MessageStore, type Task, type TaskStore } from "@fusion/core";
import type { ProjectEngineManager } from "@fusion/engine";
import { ChatManager } from "./chat.js";
import { requireAsyncLayer } from "./require-async-layer.js";

/*
FNXC:RetentionCensus 2026-09-23-09:35 (RUFU-257):
`scopedChatStoreCache` resolves one ChatStore per configured project (the key is derived from the store's
own identity). Entries are live connection-bearing stores with no deletion owner by design: dropping one
would orphan its subscribers rather than free memory, and the cardinality owner is the project count.
*/
// retention-config-keyed: keyed by the resolved TaskStore of a configured project — the value is that project's live ChatStore, so eviction would destroy live state
const scopedChatStoreCache = new Map<string, ChatStore>();

/*
FNXC:ChatRemoteGenerationMirror 2026-09-21-10:45:
RUFU-252 gap B. `listLiveScopedChatStores()` is a snapshot, and an SSE connection reads it exactly
once when the browser opens `/api/events`. A project's ChatStore is created lazily — the first time
that project's chat is touched — so opening a second project AFTER a tab connected produced events
on an emitter nobody was listening to: the remote-generation mirror had nothing to mirror and the
open tab stayed silent until it remounted. The registry therefore also PUBLISHES creation, letting
an already-open connection adopt the new store. Creation is published only (no replay): a store that
already existed when the connection opened arrives through the snapshot.
*/
export type ScopedChatStoreListener = (chatStore: ChatStore) => void;

// retention-owner-deleted: subscriber set — every add returns an unsubscribe that deletes the listener
const scopedChatStoreListeners = new Set<ScopedChatStoreListener>();

/** Subscribe to chat stores created after this call. Returned function unsubscribes. */
export function onScopedChatStoreCreated(listener: ScopedChatStoreListener): () => void {
  scopedChatStoreListeners.add(listener);
  return () => {
    scopedChatStoreListeners.delete(listener);
  };
}

function publishScopedChatStore(chatStore: ChatStore): void {
  // Copy first: a listener may unsubscribe itself (or another) while being notified.
  for (const listener of [...scopedChatStoreListeners]) {
    listener(chatStore);
  }
}

function cacheKeyForStore(store: TaskStore): string {
  return store.getFusionDir();
}

export function getOrCreateScopedChatStore(store: TaskStore, fallbackChatStore?: ChatStore): ChatStore {
  const key = cacheKeyForStore(store);
  if (fallbackChatStore) {
    const replaced = scopedChatStoreCache.get(key);
    scopedChatStoreCache.set(key, fallbackChatStore);
    // An engine that boots after first resolution swaps in its own store; connections must learn
    // about the REPLACEMENT too, while a repeat of the same instance stays silent.
    if (replaced !== fallbackChatStore) publishScopedChatStore(fallbackChatStore);
    return fallbackChatStore;
  }

  const cached = scopedChatStoreCache.get(key);
  if (cached) return cached;

  /* FNXC:PostgresSatelliteCutover 2026-07-14-17:30: Project-scoped chat stores require the authoritative PostgreSQL layer; missing wiring must not create SQLite state. */
  const layer = requireAsyncLayer(store, "Scoped ChatStore");
  const chatStore = new ChatStore(layer);
  scopedChatStoreCache.set(key, chatStore);
  publishScopedChatStore(chatStore);
  return chatStore;
}

/*
FNXC:ChatRemoteGenerationMirror 2026-09-17-19:25:
A bus connection that is not filtered to one project must still bridge chat events. The live
scoped-store registry is the authoritative set of EventEmitters that chat mutations fire on.

FNXC:ChatRemoteGenerationMirror 2026-09-21-10:45:
RUFU-252 corrects the tail of the note above: newly-created stores no longer wait for the NEXT
connection. This snapshot covers stores that predate the connection and `onScopedChatStoreCreated`
covers every store created after it, so an open tab mirrors a project opened later in another tab.
*/
export function listLiveScopedChatStores(): ChatStore[] {
  return [...scopedChatStoreCache.values()];
}

export async function resolveProjectChatContext(options: {
  projectId?: string | null;
  defaultStore: TaskStore;
  defaultChatStore?: ChatStore;
  engineManager?: ProjectEngineManager;
  requestStore?: TaskStore;
}): Promise<{ store: TaskStore; chatStore: ChatStore }> {
  const { projectId, defaultStore, defaultChatStore, engineManager, requestStore } = options;

  /*
  FNXC:TaskChatProjectContext 2026-08-19-17:25:
  A request's canonical project store is authoritative for task Chat. A secondary project can be
  reachable before its engine is live, so substituting the dashboard default store here would make
  its synthetic task session load another project's task context or report it missing.
  */
  if (requestStore) {
    return {
      store: requestStore,
      chatStore: getOrCreateScopedChatStore(
        requestStore,
        requestStore === defaultStore ? defaultChatStore : undefined,
      ),
    };
  }

  if (!projectId) {
    return {
      store: defaultStore,
      chatStore: getOrCreateScopedChatStore(defaultStore, defaultChatStore),
    };
  }

  // Only use engine path when an engine is actually found for this project.
  if (engineManager) {
    const engine = engineManager.getEngine(projectId);
    if (engine) {
      try {
        const scopedStore = engine.getTaskStore?.() ?? defaultStore;
        const engineChatStore = engine.getChatStore?.();
        return {
          store: scopedStore,
          chatStore: getOrCreateScopedChatStore(scopedStore, engineChatStore),
        };
      } catch {
        // engine's store not accessible — fall through to default
      }
    }
  }

  // No engine for this project — use the default store.
  // Route handlers apply projectId filtering at the query level.
  return {
    store: defaultStore,
    chatStore: getOrCreateScopedChatStore(defaultStore, defaultChatStore),
  };
}

export async function createProjectScopedChatManager(options: {
  store: TaskStore;
  chatStore: ChatStore;
  pluginRunner?: ConstructorParameters<typeof ChatManager>[3];
  messageStore?: MessageStore;
  mergeRecovery?: MergeRecoveryProviders;
}): Promise<ChatManager> {
  const agentStore = new AgentStore({ rootDir: options.store.getFusionDir(), asyncLayer: options.store.getAsyncLayer() ?? undefined });
  return new ChatManager(
    options.chatStore,
    options.store.getRootDir(),
    agentStore,
    options.pluginRunner,
    () => options.store.getSettings(),
    options.messageStore,
    options.store,
    options.mergeRecovery?.isMergePending,
    options.mergeRecovery?.resetInReviewMergeRetry,
    options.mergeRecovery?.rerouteFailedNoVerdictPreMergeReview,
  );
}

export function __resetScopedChatStoreCache(): void {
  scopedChatStoreCache.clear();
  /*
  FNXC:ChatRemoteGenerationMirror 2026-09-21-10:45:
  The test reset drops bridge subscriptions too. A suite that closed its connection leaves a
  listener bound to that test's mock response; without this, a later test's store creation would
  write frames into a finished test and cross-contaminate assertions.
  */
  scopedChatStoreListeners.clear();
}

// retention-config-keyed: keyed by the resolved ChatStore of a configured project — the value is that project's live ChatManager
const scopedChatManagerCache = new Map<string, ChatManager>();

/*
FNXC:MergeRecoveryWiring 2026-12-16-03:10 (RUFU-1102):
The three engine-owned merge-recovery providers (merge-queue probe, in-review reset, no-verdict review
reroute) used to travel as trailing POSITIONAL parameters of `getOrCreateScopedChatManager`, so a host
call site that stopped at two of them compiled clean and shipped a chat whose Retry tool answered a false
merge-authority verdict sentence for a missing callback it merely failed to wire. The triple
now has ONE derivation (`deriveMergeRecoveryProviders`) and ONE options parameter, so a host that forgets
a provider fails `pnpm typecheck` instead of shipping a false verdict. With no engine the derivation
returns an all-absent triple: absence stays honest, and the cached-manager upgrade path below remains the
fallback that fills providers which arrive late (FNXC:ProjectChatRuntime), never the only mechanism.
*/

/** The engine-owned provider triple the Retry tool consults; every member optional so a partially booted engine fits. */
export interface MergeRecoveryProviders {
  isMergePending?: (taskId: string) => boolean | Promise<boolean>;
  resetInReviewMergeRetry?: (task: Task) => Promise<"reset" | "pending" | "changed" | "unavailable">;
  rerouteFailedNoVerdictPreMergeReview?: (task: Task) => Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable">;
}

/** Structural view of the engine a chat host can reach; each member optional so a partially booted engine fits. */
export type MergeRecoveryEngineLike = {
  isMergePending?: (taskId: string) => boolean | Promise<boolean>;
  resetInReviewMergeRetry?: (task: Task) => Promise<"reset" | "pending" | "changed" | "unavailable">;
  rerouteFailedNoVerdictPreMergeReview?: (task: Task) => Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable">;
};

/**
 * Derive the provider triple from the engine that owns the store. Each present provider is bound to that
 * engine exactly once (the closure keeps the receiver, so ProjectEngine's queue ownership survives the
 * hand-off); with no engine the result is an all-absent triple, which is the honest shape a UI-only host
 * must answer with.
 */
export function deriveMergeRecoveryProviders(engine: MergeRecoveryEngineLike | undefined | null): MergeRecoveryProviders {
  if (!engine) return {};
  return {
    ...(typeof engine.isMergePending === "function"
      ? { isMergePending: (taskId: string) => engine.isMergePending!(taskId) }
      : {}),
    ...(typeof engine.resetInReviewMergeRetry === "function"
      ? { resetInReviewMergeRetry: (task: Task) => engine.resetInReviewMergeRetry!(task) }
      : {}),
    ...(typeof engine.rerouteFailedNoVerdictPreMergeReview === "function"
      ? { rerouteFailedNoVerdictPreMergeReview: (task: Task) => engine.rerouteFailedNoVerdictPreMergeReview!(task) }
      : {}),
  };
}

export function getOrCreateScopedChatManager(
  store: TaskStore,
  chatStore: ChatStore,
  pluginRunner?: ConstructorParameters<typeof ChatManager>[3],
  refreshPluginRunner = false,
  messageStore?: MessageStore,
  mergeRecovery: MergeRecoveryProviders = {},
): ChatManager {
  const key = store.getFusionDir();
  const cached = scopedChatManagerCache.get(key);
  if (cached) {
    if (refreshPluginRunner && pluginRunner) {
      cached.setPluginRunner(pluginRunner);
    }
    if (messageStore) {
      cached.setMessageStore(messageStore);
    }
    /*
    FNXC:MergeRecoveryWiring 2026-12-16-03:10 (RUFU-1102):
    The upgrade path stays a FALLBACK, not the only mechanism: a manager cached before the engine booted
    still learns its providers here, but a fresh host must wire them at construction (FNXC:ProjectChatRuntime).
    */
    if (mergeRecovery.isMergePending) {
      cached.setMergePendingProvider(mergeRecovery.isMergePending);
    }
    if (mergeRecovery.resetInReviewMergeRetry) {
      cached.setMergeRetryResetProvider(mergeRecovery.resetInReviewMergeRetry);
    }
    if (mergeRecovery.rerouteFailedNoVerdictPreMergeReview) {
      cached.setFailedNoVerdictReviewRecoveryProvider(mergeRecovery.rerouteFailedNoVerdictPreMergeReview);
    }
    return cached;
  }
  // FNXC:PostgresCutover 2026-07-05-20:10: keep the backend AsyncDataLayer on
  // the chat AgentStore (merge union with main's Hermes plugin-runner refresh).
  const agentStore = new AgentStore({ rootDir: store.getFusionDir(), asyncLayer: store.getAsyncLayer() ?? undefined });
  /*
   * FNXC:ProjectChatRuntime 2026-07-12-11:00:
   * Project/agent chat must expose the same tool schema over desktop and browser transports. The scoped manager is cached by fusion dir, so lazy engine boot must upgrade the cached MessageStore instead of leaving fn_send_message/fn_read_messages stale-missing after the first pre-engine resolution.
   */
  const manager = new ChatManager(
    chatStore,
    store.getRootDir(),
    agentStore,
    pluginRunner,
    () => store.getSettings(),
    messageStore,
    store,
    mergeRecovery.isMergePending,
    mergeRecovery.resetInReviewMergeRetry,
    mergeRecovery.rerouteFailedNoVerdictPreMergeReview,
  );
  scopedChatManagerCache.set(key, manager);
  return manager;
}

export function __resetScopedChatManagerCache(): void {
  scopedChatManagerCache.clear();
}
