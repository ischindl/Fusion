/*
FNXC:ReadAttributionCost 2026-12-17-17:32 (RUFU-889):
The window row carried sampled counts with no denominator: "is this seam dominant database load or
cheap key lookups" was unanswerable, and the freeze-watchdog correlation the operator asked about stayed
an impression. These tests pin the cost axis: the seam measures the wall-clock duration of the real
single-task selection read and hands it to the attribution module as an aggregate (sum, max, sample
count) — two clock reads per call, no per-call log line, no growing histogram, no new Map. The keys
ride the window row under the family's ids/counts-only contract: every string in the serialized
metadata must be the seam name or an 8-hex caller hash, never a path, a stack, or prose.

The entry-time `recordReadCall` stays where it is (that is what makes the sampled signature honest —
it counts synchronously at entry, before the query await); the duration is a settle-side sibling the
seam calls from its return AND throw paths. Note for the census: a memo-served answer never reaches
this seam, so these durations measure real database round trips only.
*/
import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  flushReadAttribution,
  recordReadCall,
  recordReadDurationMs,
  resetReadAttributionForTests,
  snapshotReadAttribution,
  READ_ATTRIBUTION_SAMPLE_EVERY,
} from "../task-store/read-attribution.js";
import { getTaskWorkflowSelectionAsyncImpl } from "../task-store/workflow-definitions.js";
import type { TaskStore } from "../store.js";

function fakeStore(rows: Array<Record<string, unknown>> = []) {
  const events: Array<{ mutationType: string; target: string; metadata: Record<string, unknown> }> = [];
  const store = {
    asyncLayer: {
      projectId: "proj-test",
      db: {
        select: () => ({
          from: () => ({
            where: () => ({
              limit: async () => rows,
            }),
          }),
        }),
      },
    },
    recordRunAuditEvent: vi.fn(async (event: typeof events[number]) => { events.push(event); }),
  } as unknown as TaskStore;
  return { store, events };
}

/** Every string value in the metadata, walked recursively. */
function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const item of value) collectStrings(item, out);
  else if (value && typeof value === "object") for (const inner of Object.values(value)) collectStrings(inner, out);
  return out;
}

describe("read attribution cost axis (RUFU-889)", () => {
  beforeEach(() => resetReadAttributionForTests());

  it("aggregates durations as sample count, sum, and max — numbers only", () => {
    recordReadDurationMs("workflowSelection", 3);
    recordReadDurationMs("workflowSelection", 11);
    recordReadDurationMs("workflowSelection", 0);

    const window = snapshotReadAttribution().workflowSelection;
    expect(window.durationSamples).toBe(3);
    expect(window.durationTotalMs).toBe(14);
    expect(window.durationMaxMs).toBe(11);
  });

  it("ignores a non-finite or negative duration instead of poisoning the aggregate", () => {
    recordReadDurationMs("workflowSelection", Number.NaN);
    recordReadDurationMs("workflowSelection", -5);
    recordReadDurationMs("workflowSelection", 7);

    const window = snapshotReadAttribution().workflowSelection;
    expect(window.durationSamples).toBe(1);
    expect(window.durationTotalMs).toBe(7);
    expect(window.durationMaxMs).toBe(7);
  });

  it("carries the duration keys on the window row under the ids/counts-only contract", async () => {
    const { store, events } = fakeStore();
    for (let i = 0; i < READ_ATTRIBUTION_SAMPLE_EVERY; i += 1) {
      recordReadCall(store, "listTasks");
      recordReadDurationMs("listTasks", 2);
    }

    await flushReadAttribution(store);

    expect(events).toHaveLength(1);
    expect(events[0].metadata.durationSamples).toBe(READ_ATTRIBUTION_SAMPLE_EVERY);
    expect(events[0].metadata.durationTotalMs).toBe(READ_ATTRIBUTION_SAMPLE_EVERY * 2);
    expect(events[0].metadata.durationMaxMs).toBe(2);
    for (const key of ["durationSamples", "durationTotalMs", "durationMaxMs"]) {
      expect(typeof events[0].metadata[key]).toBe("number");
    }
    /*
    The contract that stops the row from rotting into prose: every string in the serialized metadata
    is the seam name or an 8-hex caller hash. Nothing else may appear — no path, no stack line, no
    caller name.
    */
    for (const value of collectStrings(events[0].metadata)) {
      expect(value === "listTasks" || /^[0-9a-f]{8}$/.test(value)).toBe(true);
    }
  });

  it("measures the real single-task read at the seam, on the return and the throw path", async () => {
    resetReadAttributionForTests();
    const { store } = fakeStore([{ workflowId: "custom:wf", stepIds: ["a"] }]);

    const selection = await getTaskWorkflowSelectionAsyncImpl(store, "RUFU-889-T1");
    expect(selection?.workflowId).toBe("custom:wf");

    const window = snapshotReadAttribution().workflowSelection;
    expect(window.calls).toBe(1);
    expect(window.durationSamples).toBe(1);
    expect(typeof window.durationTotalMs).toBe("number");
    expect(window.durationTotalMs).toBeGreaterThanOrEqual(0);

    // A throwing read is still timed (the settle-side sibling runs on both paths) and still throws.
    const throwing = {
      asyncLayer: {
        projectId: "proj-test",
        db: {
          select: () => ({
            from: () => ({
              where: () => ({
                limit: async () => { throw new Error("temporary postgres failure"); },
              }),
            }),
          }),
        },
      },
    } as unknown as TaskStore;
    await expect(getTaskWorkflowSelectionAsyncImpl(throwing, "RUFU-889-T2")).rejects.toThrow("temporary postgres failure");
    const afterThrow = snapshotReadAttribution().workflowSelection;
    expect(afterThrow.calls).toBe(2);
    expect(afterThrow.durationSamples).toBe(2);
  });

  it("stays silent for an idle seam even when a duration was handed in", async () => {
    const { store, events } = fakeStore();
    // A duration with no counted call is a shape production cannot produce (recordReadCall runs at
    // entry, before any query); the row stays silent rather than reporting a window of pure cost.
    recordReadDurationMs("workflowSelection", 42);

    await flushReadAttribution(store);

    expect(events).toHaveLength(0);
  });

  it("cannot break the read when the audit sink throws", async () => {
    const throwing = {
      recordRunAuditEvent: vi.fn(async () => { throw new Error("sink down"); }),
    } as unknown as TaskStore;
    for (let i = 0; i < READ_ATTRIBUTION_SAMPLE_EVERY; i += 1) {
      expect(() => recordReadCall(throwing, "listTasks")).not.toThrow();
      expect(() => recordReadDurationMs("listTasks", 1)).not.toThrow();
    }
    await expect(flushReadAttribution(throwing)).resolves.toBeUndefined();
  });
});