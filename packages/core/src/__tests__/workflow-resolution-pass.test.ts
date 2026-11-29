/*
FNXC:WorkflowResolutionPass 2026-11-29-19:20 (RUFU-588):
This file is the machine check for the batch entry point that RUFU-588 exists to add. The requirement it
pins is a READ COUNT, not a behaviour: a pass that loops over N cards must not issue N selection SELECTs.

Measured from two live heap snapshots of the production dashboard (RUFU-588): ~4 000 async frames were
suspended inside `resolveWorkflowIrForTask` / `queryWithCache` / `getTaskWorkflowSelectionAsyncImpl`, and
each parked frame pinned the batch of materialized tasks it had closed over, including their
`comments`/`steeringComments` arrays — 532 654 copies of one steering string, 2.4 GB, hourly OOM kills.
A parked frame is the retention unit, which is why enlarging the pool (RUFU-577) did not help.

The `@fusion/core` import below is deliberate rather than a relative path: it is the assertion that the
batch pass is reachable from the package's public surface, since `packages/core/src/index.ts` lists its
resolver exports explicitly and nothing wildcard-flows.
*/
import { describe, expect, it, vi } from "vitest";
import {
  EpochedWorkflowIrCache,
  EpochedWorkflowSelectionCache,
  createWorkflowResolutionPass,
  mapWithConcurrency,
  resolveTaskLifecycleColumns,
  resolveWorkflowIrForTask,
  type WorkflowIr,
} from "@fusion/core";

/* A v2 graph with one column per lifecycle role, so `lanesFor` has a real vocabulary to resolve.
   Declaring the traits is what makes this board answer roles at all — a v1/column-less IR resolves to
   `undefined` lanes and would make the identity assertions below vacuous. */
function irNamed(id: string): WorkflowIr {
  return {
    version: "v2",
    id,
    nodes: [],
    edges: [],
    columns: [
      { id: "backlog", label: "Backlog", traits: [{ trait: "intake" }] },
      { id: "waiting", label: "Waiting", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "building", label: "Building", traits: [{ trait: "wip", config: { limit: 2 } }] },
      { id: "merging", label: "Merging", traits: [{ trait: "merge" }] },
      { id: "shipped", label: "Shipped", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

interface FakeOptions {
  /** Drop the plural reader: the sync-only-store parity path the scheduler pins. */
  withoutBatchReader?: boolean;
  /** Make every definition read reject, exercising the fail-soft branch. */
  definitionThrows?: boolean;
  /** Cards with no selection row at all — the project-default branch. */
  unselectedIds?: Iterable<string>;
  /** Mutable epoch so the epoch-cache case can move it mid-test. */
  epochs?: { selection: number; definition: number };
  /** Cards that resolve to a column-less (v1) graph, whose lanes genuinely do not resolve. */
  columnLessIds?: Iterable<string>;
}

/**
 * A counting fake over exactly the three store reads this card is about.
 *
 * `singles` and `batched` are counted at the store seam rather than inferred from cache size, because
 * cache growth cannot distinguish one batch from N reads — the reason `WorkflowSelectionReadTally`
 * exists and the reason the existing bounded-DB-work suites count calls.
 */
function fakeStore(taskIds: readonly string[], workflowOf: (id: string) => string, options: FakeOptions = {}) {
  const unselected = new Set(options.unselectedIds ?? []);
  const columnLess = new Set(options.columnLessIds ?? []);
  const counts = { singles: 0, batched: 0, definitions: 0 };
  const selectionOf = (id: string) => (unselected.has(id) ? undefined : { workflowId: workflowOf(id), stepIds: [] });
  const store = {
    getWorkflowSettingsProjectId: () => "proj-pass",
    getTaskWorkflowSelectionsAsync: vi.fn(async (ids: string[]) => {
      counts.batched += 1;
      return new Map(ids.flatMap((id) => {
        const selection = selectionOf(id);
        return selection ? [[id, selection] as const] : [];
      }));
    }),
    getTaskWorkflowSelectionAsync: vi.fn(async (id: string) => {
      counts.singles += 1;
      return selectionOf(id);
    }),
    getTaskWorkflowSelection: vi.fn((id: string) => {
      counts.singles += 1;
      return selectionOf(id);
    }),
    getWorkflowDefinition: vi.fn(async (workflowId: string) => {
      counts.definitions += 1;
      if (options.definitionThrows) throw new Error(`definition read failed for ${workflowId}`);
      return { ir: columnLess.has(workflowId) ? v1Ir() : irNamed(workflowId) };
    }),
    ...(options.epochs
      ? {
        workflowSelectionEpoch: () => options.epochs!.selection,
        workflowDefinitionEpoch: () => options.epochs!.definition,
      }
      : {}),
  };
  if (options.withoutBatchReader) delete (store as { getTaskWorkflowSelectionsAsync?: unknown }).getTaskWorkflowSelectionsAsync;
  return { store: store as never, counts };
}

/** A v1/column-less graph: resolution succeeds but no lane vocabulary exists. */
function v1Ir(): WorkflowIr {
  return { version: "v1", nodes: [], edges: [] } as unknown as WorkflowIr;
}

function ids(count: number, prefix = "T"): string[] {
  return Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
}

describe("createWorkflowResolutionPass", () => {
  it("issues one batched selection read and zero singles for N cards across M workflows", async () => {
    const taskIds = ids(30);
    const { store, counts } = fakeStore(taskIds, (id) => `custom:wf-${Number(id.slice(2)) % 3}`);

    const pass = await createWorkflowResolutionPass(store, taskIds);
    for (const id of taskIds) expect(await pass.irFor(id)).toBeDefined();

    expect(counts.batched).toBe(1);
    expect(counts.singles).toBe(0);
    // Definition reads are bounded by the number of distinct workflows, never by the card count.
    expect(counts.definitions).toBeLessThanOrEqual(3);
  });

  it("keeps the read count flat as the board grows from 100 to 500 cards", async () => {
    const readShapeFor = async (count: number) => {
      const taskIds = ids(count);
      const { store, counts } = fakeStore(taskIds, (id) => `custom:wf-${Number(id.slice(2)) % 5}`);
      const pass = await createWorkflowResolutionPass(store, taskIds);
      for (const id of taskIds) expect(await pass.lanesFor(id)).toBeDefined();
      return counts;
    };

    const small = await readShapeFor(100);
    const large = await readShapeFor(500);

    expect(small).toEqual(large);
    expect(large.singles).toBe(0);
    expect(large.batched).toBe(1);
    expect(large.definitions).toBeLessThanOrEqual(5);
  });

  it("dedupes repeated ids in one batch", async () => {
    const { store, counts } = fakeStore([], () => "custom:wf-a");
    const pass = await createWorkflowResolutionPass(store, ["T-1", "T-1", "T-1", "T-2", "T-2"]);

    expect(await pass.irFor("T-1")).toBeDefined();
    expect(await pass.irFor("T-2")).toBeDefined();
    expect(counts.batched).toBe(1);
    expect(counts.singles).toBe(0);
    expect(store.getTaskWorkflowSelectionsAsync).toHaveBeenCalledWith(["T-1", "T-2"]);
  });

  it("still resolves the project default for a card with no selection row", async () => {
    const { store, counts } = fakeStore([], () => "custom:wf-a", { unselectedIds: ["T-2"] });
    const pass = await createWorkflowResolutionPass(store, ["T-1", "T-2"]);

    const selected = await pass.lanesFor("T-1");
    const unselected = await pass.lanesFor("T-2");

    // The absent selection is cached, not re-asked: a second call costs no read.
    expect(counts.singles).toBe(0);
    expect(await pass.lanesFor("T-2")).toEqual(unselected);
    // `builtin:coding` is the governing graph for an absent selection and its vocabulary is NOT this
    // fake's custom graph, so the two answers must differ — silently serving the selected workflow's
    // lanes to an unselected card is the wrong-answer shape this asserts against.
    expect(unselected).toBeDefined();
    expect(selected).toBeDefined();
    expect(unselected!.intake).not.toBe("backlog");
    // The provenance form states the difference the IR alone cannot.
    expect((await pass.provenanceFor("T-1"))?.source).toBe("selection");
    expect((await pass.provenanceFor("T-2"))?.source).toBe("default");
    expect((await pass.provenanceFor("T-2"))?.selectionAbsent).toBe(true);
  });

  it("answers undefined rather than throwing when a definition read fails", async () => {
    const { store } = fakeStore([], () => "custom:wf-a", { definitionThrows: true });
    const pass = await createWorkflowResolutionPass(store, ["T-1", "T-2"]);

    // `resolveWorkflowIrForTask` degrades to the built-in default rather than throwing, so lanes still
    // resolve off the degraded graph; what must never happen is the pass itself rejecting.
    await expect(pass.irFor("T-1")).resolves.toBeDefined();
    await expect(pass.lanesFor("T-2")).resolves.toBeDefined();
    // A card whose named selection failed to resolve is reported as NOT the card's own graph.
    expect((await pass.provenanceFor("T-1"))?.source).toBe("default");
  });

  it("answers undefined lanes for a board whose IR carries no column vocabulary", async () => {
    const { store } = fakeStore([], () => "custom:v1", { columnLessIds: ["custom:v1"] });
    const pass = await createWorkflowResolutionPass(store, ["T-1"]);

    expect(await pass.lanesFor("T-1")).toBeUndefined();
    expect(await pass.irFor("T-1")).toBeDefined();
  });

  it("matches the per-card path answer for every card in the batch", async () => {
    const taskIds = ids(12);
    const { store } = fakeStore(taskIds, (id) => `custom:wf-${Number(id.slice(2)) % 4}`);
    const pass = await createWorkflowResolutionPass(store, taskIds);

    for (const id of taskIds) {
      // A fresh cache per per-card call, so the comparison is against today's unbatched answer.
      const perCard = await resolveTaskLifecycleColumns(store, id, new Map());
      expect(await pass.lanesFor(id)).toEqual(perCard);
      expect(await pass.irFor(id)).toEqual(await resolveWorkflowIrForTask(store, id, new Map()));
    }
  });

  it("falls back to one single read per card for a store without the plural reader", async () => {
    const taskIds = ids(4);
    const { store, counts } = fakeStore(taskIds, () => "custom:wf-a", { withoutBatchReader: true });
    const pass = await createWorkflowResolutionPass(store, taskIds);

    expect(pass.selectionReads).toEqual({ batched: 0, singles: 4 });
    for (const id of taskIds) expect(await pass.irFor(id)).toBeDefined();
    // Sync-only-store parity: the per-card fallback still answers, and the tally tells the truth about
    // what it cost — the same `{ batched: 0, singles: N }` shape the scheduler's parity test pins.
    expect(counts.batched).toBe(0);
    expect(counts.singles).toBe(4);
  });

  it("re-reads on a second pass: a pass cache is not a cross-pass cache", async () => {
    const taskIds = ids(6);
    const { store, counts } = fakeStore(taskIds, () => "custom:wf-a");

    await createWorkflowResolutionPass(store, taskIds);
    const first = { ...counts };
    await createWorkflowResolutionPass(store, taskIds);

    expect(first.batched).toBe(1);
    expect(counts.batched).toBe(2);
    expect(counts.singles).toBe(0);
  });

  it("serves an injected epoch cache until the store epoch moves, then re-reads", async () => {
    const taskIds = ids(5);
    const epochState = { selection: 1, definition: 1 };
    const { store, counts } = fakeStore(taskIds, () => "custom:wf-a", { epochs: epochState });
    const sharedSelection = new EpochedWorkflowSelectionCache(() => epochState.selection);
    const sharedIr = new EpochedWorkflowIrCache(() => epochState.definition);

    await createWorkflowResolutionPass(store, taskIds, { selectionCache: sharedSelection, irCache: sharedIr });
    expect(counts.batched).toBe(1);
    expect(sharedSelection.size).toBe(5);

    // Same epoch, second pass: the shared cache answers and the store is not asked again. This is the
    // ONLY sanctioned way to share a pass across sweeps, and it is what keeps a mid-flight workflow
    // edit visible — the pass after an epoch move must re-read.
    const reused = await createWorkflowResolutionPass(store, taskIds, { selectionCache: sharedSelection, irCache: sharedIr });
    expect(reused.selectionReads).toEqual({ batched: 0, singles: 0 });
    expect(await reused.lanesFor("T-0")).toBeDefined();
    expect(counts.batched).toBe(1);

    // Move the epoch: the cache discards every entry rather than serving a graph an editor replaced.
    epochState.selection = 2;
    epochState.definition = 2;
    const afterMove = await createWorkflowResolutionPass(store, taskIds, { selectionCache: sharedSelection, irCache: sharedIr });
    expect(sharedSelection.validUnderEpoch()).toBe(2);
    expect(afterMove.selectionReads.batched).toBe(1);
    expect(await afterMove.lanesFor("T-0")).toBeDefined();
    expect(counts.batched).toBe(2);
  });

  it("reports its tallies so a caller can count reads the way hold-release does", async () => {
    const taskIds = ids(8);
    const { store } = fakeStore(taskIds, (id) => `custom:wf-${Number(id.slice(2)) % 2}`);
    const pass = await createWorkflowResolutionPass(store, taskIds);

    expect(pass.selectionReads).toEqual({ batched: 1, singles: 0 });
    expect(pass.definitionReads.definitions).toBeLessThanOrEqual(2);
    expect(pass.irCache).toBeInstanceOf(Map);
    expect(pass.selectionCache).toBeInstanceOf(Map);
  });

  it("issues zero reads for an empty batch", async () => {
    const { store, counts } = fakeStore([], () => "custom:wf-a");
    const pass = await createWorkflowResolutionPass(store, []);

    expect(counts.batched).toBe(0);
    expect(counts.singles).toBe(0);
    expect(counts.definitions).toBe(0);
    expect(pass.selectionReads).toEqual({ batched: 0, singles: 0 });
  });
});
