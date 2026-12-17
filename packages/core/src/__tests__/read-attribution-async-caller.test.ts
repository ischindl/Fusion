/*
FNXC:ReadAttribution 2026-12-17-17:32 (RUFU-889):
The production read-attribution window named `(anon)@bin.js` for 40 % of its workflowSelection samples,
and the anonymous frame was the no-cache branch of `readSelectionWithCoalescing`: it awaited the
selection-read semaphore BEFORE issuing the store read, so the read ran in a resumed continuation whose
only surviving frames were the seam's own plumbing. The caller — the code an operator needs to name —
sat above an `await` boundary that `new Error().stack` cannot cross. These tests are the red-first
reproduction of that shape: they drive the resolver from a NAMED function through a counting fake that
counts synchronously at entry (mirroring `getTaskWorkflowSelectionAsyncImpl`'s entry-time
`recordReadCall`), with the RUFU-871 memo pinned to 0 so no served hit can suppress the sample, and
assert the driving function appears in the sampled signature. They also pin that the raised capture
ceiling never escapes `captureCallerSignature`: `Error.stackTraceLimit` must equal its entry value
after a sampled capture.
*/
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  resolveWorkflowIrForTask,
  setSelectionMemoTtlMsForTests,
} from "../workflows/workflow-ir-resolver.js";
import {
  READ_ATTRIBUTION_SAMPLE_EVERY,
  recordReadCall,
  resetReadAttributionForTests,
  snapshotReadAttribution,
} from "../task-store/read-attribution.js";

/*
The fake mirrors the production seam's two honest properties: it counts SYNCHRONOUSLY at entry (before
any await, which is what makes the sampled signature honest) and it returns a promise. It is a plain
arrow, not a vi.fn wrapper, so the sampled chain carries exactly one fake frame instead of a wrapper
plus its implementation — the frame arithmetic this module documents counts real frames, not test
harness frames.
*/
function asyncSelectionStore() {
  const state = { reads: 0 };
  const storeRef = {} as Record<string, unknown>;
  storeRef.getTaskWorkflowSelectionAsync = (taskId: string) => {
    recordReadCall(storeRef, "workflowSelection");
    state.reads += 1;
    return Promise.resolve(undefined);
  };
  return { store: storeRef, state };
}

/* The named driver: the function an operator must be able to name from the window row. */
function asyncCallerDriver(store: unknown, taskId: string): Promise<unknown> {
  return resolveWorkflowIrForTask(store as never, taskId);
}

describe("read attribution names the async caller (RUFU-889)", () => {
  beforeEach(() => resetReadAttributionForTests());
  afterEach(() => setSelectionMemoTtlMsForTests(500));

  it("names the driving function on the no-cache branch", async () => {
    // Pin the memo off: a served hit would never reach the seam, and this test is about the seam.
    setSelectionMemoTtlMsForTests(0);
    const { store, state } = asyncSelectionStore();

    for (let i = 0; i < READ_ATTRIBUTION_SAMPLE_EVERY; i += 1) {
      await asyncCallerDriver(store, `RUFU-889-${i}`);
    }

    // Every resolution reached the store: memo off, no pass cache, sequential reads.
    expect(state.reads).toBe(READ_ATTRIBUTION_SAMPLE_EVERY);
    const top = snapshotReadAttribution().workflowSelection.top[0];
    expect(top).toBeDefined();
    /*
    The contract is the NAMED driver above the seam. A trailing `(anon)` frame here is the vitest test
    callback itself — a legitimate frame, not the seam's anonymous IIFE, which the red run of this file
    showed terminating the whole chain at `(anon)@workflow-ir-resolver.ts`.
    */
    expect(top.signature).toContain("asyncCallerDriver");
  });

  it("names the driving function through a selection-served store view", async () => {
    setSelectionMemoTtlMsForTests(0);
    const { store, state } = asyncSelectionStore();
    const cache = new Map<string, { workflowId: string; stepIds: string[] } | undefined>();

    /*
    Scheduler-shaped view: a cache hit is served settled, a miss forwards the receiver call directly.
    Both handoffs are NAMED and non-`async`, so the miss keeps the caller's frames on the stack. This
    is the shape `selectionCachedStore` (scheduler.ts) and `cachedStore`
    (capacity-admission-snapshot.ts) must keep; the test builds its own copy because core cannot
    import engine.
    */
    function serveSelectionRead(taskId: string): Promise<{ workflowId: string; stepIds: string[] } | undefined> {
      if (cache.has(taskId)) return Promise.resolve(cache.get(taskId));
      return (store.getTaskWorkflowSelectionAsync as (id: string) => Promise<{ workflowId: string; stepIds: string[] } | undefined>)(taskId);
    }
    function serveSelectionReadSync(taskId: string): { workflowId: string; stepIds: string[] } | undefined {
      if (cache.has(taskId)) return cache.get(taskId);
      return undefined;
    }
    const view = new Proxy(store, {
      get: (target, property, receiver) => {
        if (property === "getTaskWorkflowSelectionAsync") return serveSelectionRead;
        if (property === "getTaskWorkflowSelection") return serveSelectionReadSync;
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    for (let i = 0; i < READ_ATTRIBUTION_SAMPLE_EVERY; i += 1) {
      await asyncCallerDriver(view, `RUFU-889-${i}`);
    }

    expect(state.reads).toBe(READ_ATTRIBUTION_SAMPLE_EVERY);
    const top = snapshotReadAttribution().workflowSelection.top[0];
    expect(top).toBeDefined();
    expect(top.signature).toContain("asyncCallerDriver");
  });

  it("restores Error.stackTraceLimit to its entry value after a sampled capture", () => {
    const entryLimit = Error.stackTraceLimit;
    const { store } = asyncSelectionStore();
    for (let i = 0; i < READ_ATTRIBUTION_SAMPLE_EVERY; i += 1) {
      recordReadCall(store, "workflowSelection");
    }
    // The raised capture ceiling lives inside captureCallerSignature's finally-restore window only.
    expect(Error.stackTraceLimit).toBe(entryLimit);
  });
});