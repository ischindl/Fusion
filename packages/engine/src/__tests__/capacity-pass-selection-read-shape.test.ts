/*
FNXC:CapacityPassSelectionReadShape 2026-12-17-17:40 (RUFU-889 Step 4):
The pass store views (the scheduler's selectionCachedStore and the capacity prefill ladder's
cachedStore) bounded the miss shape ONLY for ids their batch prefill seeded. An absent-selection id is
deliberately never seeded (RUFU-312: a batch may not infer absence for an id it did not read), so every
sequential read of such an id re-issued a singles query forever, bypassing coalescing AND the 500 ms
memo. This test pins each bound alone: the memo is set to zero so the pass view is measured in
isolation, and the memo's own hits are asserted unmoved when it is off. The second bound (the shipped
memo) is proven independent by running the same shape with the memo at its shipped default and
asserting BOTH bounds hold — one reader call AND memo hits.
*/
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { resolveWorkflowIrForTask, selectionMemoStats, selectionMemoTtlMs, setSelectionMemoTtlMsForTests } from "@fusion/core";
import { openCapacityAdmissionPass } from "../concurrency/capacity-admission-snapshot.js";

type FakeSelection = { workflowId: string; stepIds: string[] };

function fakeTasks(): Task[] {
  return [
    { id: "CAP-A", column: "in-progress", status: null, workflowId: "WF-CUSTOM" } as unknown as Task,
    // No selection row: the absent-selection shape the batch prefill deliberately never seeds.
    { id: "CAP-ABSENT", column: "in-progress", status: null } as unknown as Task,
  ];
}

function makeFakeStore(options: { failTwiceIds?: Set<string> } = {}) {
  const selections = new Map<string, FakeSelection>([
    ["CAP-A", { workflowId: "WF-CUSTOM", stepIds: [] }],
  ]);
  const failuresByid = new Map<string, number>();
  const batchPlural = vi.fn(async (ids: string[]) =>
    new Map(ids.flatMap((id) => {
      const selection = selections.get(id);
      return selection ? [[id, selection] as const] : [];
    })),
  );
  const singles = vi.fn(async (id: string): Promise<FakeSelection | undefined> => {
    if (options.failTwiceIds?.has(id) && (failuresByid.get(id) ?? 0) < 2) {
      failuresByid.set(id, (failuresByid.get(id) ?? 0) + 1);
      throw new Error("transient selection failure");
    }
    return selections.get(id);
  });
  const store = {
    listTasks: async () => fakeTasks(),
    getWorkflowDefinition: async (id: string) => (id === "WF-CUSTOM" ? { id: "WF-CUSTOM", ir: "v1" } : null),
    getTaskWorkflowSelection: (id: string) => selections.get(id),
    getTaskWorkflowSelectionAsync: singles,
    // The plural batch reader is what prefillSelectionCache consults first; without it the prefill
    // degrades to per-task singles reads and would pollute the reader-call counts this test measures.
    getTaskWorkflowSelectionsAsync: batchPlural,
    prefetchWorkflowSelections: batchPlural,
    getTaskWorkflowSelections: async (ids: string[]) =>
      new Map(ids.flatMap((id) => {
        const selection = selections.get(id);
        return selection ? [[id, selection] as const] : [];
      })),
  } as unknown as TaskStore;
  return { store, singles, batchPlural, selections };
}

describe("capacity pass selection read shape (RUFU-889 Step 4)", () => {
  // The shipped default TTL, captured before any pin so afterEach restores the real bound.
  const shippedMemoTtlMs = selectionMemoTtlMs();
  afterEach(() => {
    // Restore the shipped default so no later suite inherits a pinned-off memo.
    setSelectionMemoTtlMsForTests(shippedMemoTtlMs);
  });

  it("(a) K sequential reads of one absent-selection id through a single opened pass store view cost ONE reader call", async () => {
    setSelectionMemoTtlMsForTests(0); // pin the memo OFF so the pass view is measured alone
    const { store, singles } = makeFakeStore();
    const hitsBefore = selectionMemoStats().hits;
    const pass = await openCapacityAdmissionPass(store, fakeTasks());
    for (let i = 0; i < 4; i++) {
      await pass.store.getTaskWorkflowSelectionAsync?.("CAP-ABSENT");
    }
    expect(singles).toHaveBeenCalledTimes(1);
    // The memo was pinned off: it answered nothing, so the single reader call came from the pass view.
    expect(selectionMemoStats().hits).toBe(hitsBefore);
  });

  it("(b) K resolutions through the same view without threading a cache cost ONE reader call", async () => {
    setSelectionMemoTtlMsForTests(0);
    const { store, singles } = makeFakeStore();
    const pass = await openCapacityAdmissionPass(store, fakeTasks());
    for (let i = 0; i < 4; i++) {
      // Deliberately no irCache/selectionCache threaded — the same shape the capacity/hold
      // sweeps use.
      await resolveWorkflowIrForTask(pass.store, "CAP-ABSENT");
    }
    expect(singles).toHaveBeenCalledTimes(1);
  });

  it("(c) a second pass re-reads, and a write committed between passes is observed", async () => {
    setSelectionMemoTtlMsForTests(0);
    const fakes = makeFakeStore();
    const pass1 = await openCapacityAdmissionPass(fakes.store, fakeTasks());
    await pass1.store.getTaskWorkflowSelectionAsync?.("CAP-ABSENT");
    expect(fakes.singles).toHaveBeenCalledTimes(1);
    // A selection write committed between the two passes.
    fakes.selections.set("CAP-ABSENT", { workflowId: "WF-CUSTOM", stepIds: [] });
    const pass2 = await openCapacityAdmissionPass(fakes.store, fakeTasks());
    const selection = await pass2.store.getTaskWorkflowSelectionAsync?.("CAP-ABSENT");
    // The second pass observes the committed write; the first pass's stale absent answer is
    // pass-scoped and never leaks.
    expect(selection?.workflowId).toBe("WF-CUSTOM");
    expect(fakes.batchPlural).toHaveBeenCalledTimes(2);
  });

  it("(d) a failing read is retried and never fills the pass cache", async () => {
    setSelectionMemoTtlMsForTests(0);
    const fakes = makeFakeStore({ failTwiceIds: new Set(["CAP-ABSENT"]) });
    const pass = await openCapacityAdmissionPass(fakes.store, fakeTasks());
    // Failures #1 and #2 must reject through and leave the cache untouched.
    await expect(pass.store.getTaskWorkflowSelectionAsync?.("CAP-ABSENT")).rejects.toThrow("transient");
    await expect(pass.store.getTaskWorkflowSelectionAsync?.("CAP-ABSENT")).rejects.toThrow("transient");
    expect(fakes.singles).toHaveBeenCalledTimes(2);
    // The healthy answer (absent selection) is then served once and cached like any other.
    await expect(pass.store.getTaskWorkflowSelectionAsync?.("CAP-ABSENT")).resolves.toBeUndefined();
    await expect(pass.store.getTaskWorkflowSelectionAsync?.("CAP-ABSENT")).resolves.toBeUndefined();
    expect(fakes.singles).toHaveBeenCalledTimes(3);
  });

  it("(e) the shipped memo stays a bound of its own: at the default TTL the same pass costs one reader call AND the memo serves its own hits", async () => {
    // No pin: the memo runs at its shipped 500 ms default.
    const fakes = makeFakeStore();
    const hitsBefore = selectionMemoStats().hits;
    const pass = await openCapacityAdmissionPass(fakes.store, fakeTasks());
    for (let i = 0; i < 4; i++) {
      await resolveWorkflowIrForTask(pass.store, "CAP-ABSENT");
    }
    // Both bounds hold independently: one reader call, and the memo demonstrably served hits of
    // its own (it was not merely along for the ride).
    expect(fakes.singles).toHaveBeenCalledTimes(1);
    expect(selectionMemoStats().hits).toBeGreaterThan(hitsBefore);
  });
});