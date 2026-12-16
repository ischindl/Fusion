import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetScopedChatManagerCache,
  deriveMergeRecoveryProviders,
  getOrCreateScopedChatManager,
  resolveProjectChatContext,
} from "../chat-project-services.js";

function createStore(fusionDir = "/tmp/fusion-project") {
  return {
    getFusionDir: vi.fn(() => fusionDir),
    getRootDir: vi.fn(() => "/tmp/project"),
    getSettings: vi.fn(async () => ({})),
    getDatabase: vi.fn(() => ({})),
    // FNXC:PostgresCutover 2026-07-16-06:30: dashboard service doubles must
    // expose the AsyncDataLayer contract used by AgentStore after SQLite removal.
    getAsyncLayer: vi.fn(() => ({})),
  } as any;
}

function createChatStore() {
  return {} as any;
}

describe("project-scoped ChatManager cache", () => {
  beforeEach(() => {
    __resetScopedChatManagerCache();
  });

  it("passes the engine MessageStore into a newly constructed scoped manager", () => {
    const store = createStore();
    const chatStore = createChatStore();
    const pluginRunner = { getRuntimeById: vi.fn() };
    const messageStore = { sendMessage: vi.fn(), getInbox: vi.fn() };

    const manager = getOrCreateScopedChatManager(store, chatStore, pluginRunner as any, true, messageStore as any);

    expect((manager as any).messageStore).toBe(messageStore);
  });

  it("upgrades a cached manager when the engine boots after first resolution", () => {
    const store = createStore();
    const chatStore = createChatStore();
    const initialPluginRunner = { getRuntimeById: vi.fn(() => undefined) };
    const enginePluginRunner = { getRuntimeById: vi.fn(() => ({ id: "runtime" })) };
    const messageStore = { sendMessage: vi.fn(), getInbox: vi.fn() };

    const preBootManager = getOrCreateScopedChatManager(store, chatStore, initialPluginRunner as any, false, undefined);
    expect((preBootManager as any).messageStore).toBeUndefined();

    const upgradedManager = getOrCreateScopedChatManager(store, chatStore, enginePluginRunner as any, true, messageStore as any);

    expect(upgradedManager).toBe(preBootManager);
    expect((upgradedManager as any).pluginRunner).toBe(enginePluginRunner);
    expect((upgradedManager as any).messageStore).toBe(messageStore);
  });

  it("keeps a request's secondary store when its engine is unavailable", async () => {
    const defaultStore = createStore("/tmp/default/.fusion");
    const secondaryStore = createStore("/tmp/secondary/.fusion");
    const defaultChatStore = createChatStore();

    const context = await resolveProjectChatContext({
      projectId: "secondary-project",
      defaultStore,
      defaultChatStore,
      requestStore: secondaryStore,
      engineManager: { getEngine: vi.fn(() => undefined) } as any,
    });

    expect(context.store).toBe(secondaryStore);
    expect(context.chatStore).not.toBe(defaultChatStore);
  });

  it("preserves plugin-runner refresh semantics alongside MessageStore refresh", () => {
    const store = createStore();
    const chatStore = createChatStore();
    const fallbackPluginRunner = { getRuntimeById: vi.fn(() => undefined) };
    const enginePluginRunner = { getRuntimeById: vi.fn(() => ({ id: "runtime" })) };
    const messageStore = { sendMessage: vi.fn(), getInbox: vi.fn() };

    const manager = getOrCreateScopedChatManager(store, chatStore, fallbackPluginRunner as any, false, undefined);
    const cached = getOrCreateScopedChatManager(store, chatStore, enginePluginRunner as any, true, messageStore as any);

    expect(cached).toBe(manager);
    expect((cached as any).pluginRunner).toBe(enginePluginRunner);
    expect((cached as any).messageStore).toBe(messageStore);
  });
});

/*
FNXC:MergeRecoveryWiring 2026-12-16-03:30 (RUFU-1102):
The provider triple has ONE derivation and ONE options parameter. These cases pin the derivation's binding
(receiver preserved, all-absent with no engine) and the factory's ability to carry — and to upgrade a
late-booting cache entry with — all three providers.
*/
describe("merge-recovery provider wiring", () => {
  function fakeEngine() {
    const calls: string[] = [];
    return {
      calls,
      isMergePending(this: { calls: string[] }, taskId: string) { this.calls.push(`isMergePending:${taskId}`); return false; },
      async resetInReviewMergeRetry(this: { calls: string[] }, task: { id: string }) { this.calls.push(`reset:${task.id}`); return "reset" as const; },
      async rerouteFailedNoVerdictPreMergeReview(this: { calls: string[] }, task: { id: string }) { this.calls.push(`reroute:${task.id}`); return "not-applicable" as const; },
    };
  }

  it("derives an all-absent triple when there is no engine", () => {
    expect(deriveMergeRecoveryProviders(undefined)).toEqual({});
    expect(deriveMergeRecoveryProviders(null)).toEqual({});
  });

  it("binds each derived provider to the engine so the receiver survives the hand-off", async () => {
    const engine = fakeEngine();
    const providers = deriveMergeRecoveryProviders(engine);

    expect(providers.isMergePending).toBeTypeOf("function");
    expect(providers.resetInReviewMergeRetry).toBeTypeOf("function");
    expect(providers.rerouteFailedNoVerdictPreMergeReview).toBeTypeOf("function");

    await providers.isMergePending!("RUFU-718");
    await providers.resetInReviewMergeRetry!({ id: "RUFU-718" } as never);
    await providers.rerouteFailedNoVerdictPreMergeReview!({ id: "RUFU-718" } as never);

    // The receiver is the engine, not undefined: a detached call would have thrown or mis-bound `this`.
    expect(engine.calls).toEqual(["isMergePending:RUFU-718", "reset:RUFU-718", "reroute:RUFU-718"]);
  });

  it("carries all three providers into a manager built with the derived triple", () => {
    const store = createStore("/tmp/fusion-providers");
    const chatStore = createChatStore();
    const engine = fakeEngine();

    const manager = getOrCreateScopedChatManager(
      store, chatStore, { getRuntimeById: vi.fn() } as any, false, undefined,
      deriveMergeRecoveryProviders(engine),
    );

    expect((manager as any).isMergePending).toBeTypeOf("function");
    expect((manager as any).resetInReviewMergeRetry).toBeTypeOf("function");
    expect((manager as any).rerouteFailedNoVerdictPreMergeReview).toBeTypeOf("function");
  });

  it("upgrades a manager cached before the engine booted so it carries all three providers", () => {
    const store = createStore("/tmp/fusion-late-engine");
    const chatStore = createChatStore();

    // First resolution happens before the engine exists: no providers.
    const preBoot = getOrCreateScopedChatManager(store, chatStore, { getRuntimeById: vi.fn() } as any, false, undefined);
    expect((preBoot as any).isMergePending).toBeUndefined();

    // The engine boots and the same helper is called again with the derived triple; the cached manager is
    // upgraded in place (FNXC:ProjectChatRuntime) rather than left provider-less.
    const engine = fakeEngine();
    const upgraded = getOrCreateScopedChatManager(
      store, chatStore, { getRuntimeById: vi.fn() } as any, false, undefined,
      deriveMergeRecoveryProviders(engine),
    );

    expect(upgraded).toBe(preBoot);
    expect((upgraded as any).isMergePending).toBeTypeOf("function");
    expect((upgraded as any).resetInReviewMergeRetry).toBeTypeOf("function");
    expect((upgraded as any).rerouteFailedNoVerdictPreMergeReview).toBeTypeOf("function");
  });
});
