import { describe, expect, it, vi } from "vitest";
import {
  PLUGIN_DESTRUCTIVE_TASK_STORE_METHODS,
  createPluginGatedTaskStore,
} from "../plugin-task-store-gate.js";
import type { TaskStore } from "../store.js";

/*
FNXC:PluginTaskStoreGate 2026-07-26-12:20:
Plugins must not be able to delete/bypass/bulk-archive tasks unless their manifest
declares permissions.destructiveTaskOps. These tests exercise the gate through a
fake plugin-context store: denylisted call without declaration throws, with
declaration passes through, and non-destructive methods are unaffected.
*/

function makeFakeStore() {
  return {
    deleteTask: vi.fn().mockResolvedValue({ id: "FN-1" }),
    deleteTaskIf: vi.fn().mockResolvedValue({ id: "FN-1" }),
    deleteTaskById: vi.fn().mockResolvedValue(undefined),
    deleteTaskBackend: vi.fn().mockResolvedValue(undefined),
    bypassFailedPreMergeReviewStep: vi.fn().mockResolvedValue({ id: "FN-1" }),
    /*
    FNXC:MergeRebuild0919 2026-09-19-21:45:
    Upstream re-vintaged the fake store's archive mocks, but the merged denylist in
    plugin-task-store-gate.ts classifies neither archiveAllDone nor cleanupArchivedTasks
    (and `cleanupArchivedTasks` has no implementation on this line), so the entries were
    inert scaffolding. Dropped with HEAD rather than kept as dead mock surface.

    FNXC:ForkedProductLine 2026-11-22-01:55 (RUFU-564): that note is now false on both counts, and it was
    the reason two cases sat red. `PLUGIN_DESTRUCTIVE_TASK_STORE_METHODS` DOES name both methods — the loop
    below iterates it, so each one needs a spy to assert "the gate refused before the store was touched" —
    and both have real implementations again now that the archive subsystem is re-adopted. Restored, and the
    assertion is live evidence rather than scaffolding: bulk archive and the hard-removal sweep are exactly
    the operations a plugin must not reach without `permissions.destructiveTaskOps`.
    */
    archiveAllDone: vi.fn().mockResolvedValue({ archived: [], skipped: [] }),
    cleanupArchivedTasks: vi.fn().mockResolvedValue([]),
    getDatabase: vi.fn().mockReturnValue({ raw: "sync-db" }),
    getAsyncLayer: vi.fn().mockReturnValue({ raw: "async-layer" }),
    getTask: vi.fn().mockResolvedValue({ id: "FN-1", column: "todo" }),
    moveTask: vi.fn().mockResolvedValue({ id: "FN-1", column: "todo" }),
    someCounter: 7,
  };
}

describe("createPluginGatedTaskStore", () => {
  it.each(PLUGIN_DESTRUCTIVE_TASK_STORE_METHODS)(
    "throws for %s without a destructiveTaskOps declaration",
    (method) => {
      const raw = makeFakeStore();
      const gated = createPluginGatedTaskStore(raw as unknown as TaskStore, {
        pluginId: "fusion-plugin-test",
      }) as unknown as Record<string, (...args: unknown[]) => unknown>;

      expect(() => gated[method]("FN-1")).toThrow(
        `Plugin fusion-plugin-test is not permitted to call ${method}; ` +
          `declare permissions.destructiveTaskOps in the plugin manifest`,
      );
      expect((raw as unknown as Record<string, ReturnType<typeof vi.fn>>)[method]).not.toHaveBeenCalled();
    },
  );

  /*
  FNXC:PluginTaskStoreGate 2026-07-26-18:25:
  Hardcoded raw-handle expectations (NOT derived from the denylist constant, so a
  constant regression cannot self-adjust these): the sync getDatabase handle is
  denied (raw SQL around the denylist), while getAsyncLayer deliberately passes
  through — four in-repo plugins depend on it for plugin-scoped schema; the
  residual is documented on the denylist in plugin-task-store-gate.ts.
  */
  it("denies the raw getDatabase handle without a declaration (hardcoded)", () => {
    const raw = makeFakeStore();
    const gated = createPluginGatedTaskStore(raw as unknown as TaskStore, {
      pluginId: "fusion-plugin-test",
    }) as unknown as typeof raw;

    expect(() => gated.getDatabase()).toThrow(
      "Plugin fusion-plugin-test is not permitted to call getDatabase; declare permissions.destructiveTaskOps in the plugin manifest",
    );
    expect(raw.getDatabase).not.toHaveBeenCalled();
  });

  it("keeps getAsyncLayer passing through (documented residual; plugins rely on it)", () => {
    const raw = makeFakeStore();
    const gated = createPluginGatedTaskStore(raw as unknown as TaskStore, {
      pluginId: "fusion-plugin-test",
    }) as unknown as typeof raw;

    expect(gated.getAsyncLayer()).toEqual({ raw: "async-layer" });
  });

  it("passes destructive calls through when the manifest declares destructiveTaskOps", async () => {
    const raw = makeFakeStore();
    const gated = createPluginGatedTaskStore(raw as unknown as TaskStore, {
      pluginId: "fusion-plugin-test",
      permissions: { destructiveTaskOps: true },
    }) as unknown as typeof raw;

    await gated.deleteTask("FN-1");
    expect(raw.deleteTask).toHaveBeenCalledWith("FN-1");
  });

  it("leaves non-destructive methods and plain properties untouched", async () => {
    const raw = makeFakeStore();
    const gated = createPluginGatedTaskStore(raw as unknown as TaskStore, {
      pluginId: "fusion-plugin-test",
    }) as unknown as typeof raw;

    await expect(gated.getTask("FN-1")).resolves.toEqual({ id: "FN-1", column: "todo" });
    await gated.moveTask("FN-1", "todo");
    expect(raw.moveTask).toHaveBeenCalledWith("FN-1", "todo");
    expect(gated.someCounter).toBe(7);
  });

  it("binds pass-through methods to the raw store so store-identity seams survive", async () => {
    const raw = makeFakeStore();
    let observedThis: unknown;
    (raw as Record<string, unknown>).whoAmI = function (this: unknown) {
      observedThis = this;
      return "ok";
    };
    const gated = createPluginGatedTaskStore(raw as unknown as TaskStore, {
      pluginId: "fusion-plugin-test",
    }) as unknown as Record<string, () => unknown>;

    expect(gated.whoAmI()).toBe("ok");
    expect(observedThis).toBe(raw);
    // Bound method identity is stable across property reads.
    expect(gated.whoAmI).toBe(gated.whoAmI);
  });

  it("rejects when a denylisted method is awaited", async () => {
    const raw = makeFakeStore();
    const gated = createPluginGatedTaskStore(raw as unknown as TaskStore, {
      pluginId: "fusion-plugin-test",
    }) as unknown as typeof raw;

    await expect(async () => gated.bypassFailedPreMergeReviewStep("FN-1")).rejects.toThrow(
      "not permitted to call bypassFailedPreMergeReviewStep",
    );
  });
});
