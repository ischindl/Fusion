/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:52 (RUFU-516):
Symptom Verification, Door 2 of the Surface Enumeration: the executor's own crossing into review at
completion. `handoffToReview` is the stable choke point every clean-completion path funnels through,
and it was the one door that could move a zero-commit card into review with no delivery proof behind
it — the graph never ran a review node, so Door 1 never fired and the review lane admitted the card
on the executor's say-so alone (the RUFU-290 shape).

Pinned here:
- a MEASURED refusal declines the handoff in place: the card stays where it stands, no `handoffToReview`
  store write happens, no status is written by this door, and the refusal is auditable
  (`task:column-entry-refused-review-role`, gate `handoff-to-review`) with one windowed History line;
- an allow crosses exactly as before (the feature video still runs, the handoff still happens);
- a provider that cannot measure degrades open — an unmeasured leg never refuses;
- an absent provider means no door: every hand-built fake stays byte-identical.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task } from "@fusion/core";
import { handoffTaskToReview } from "../executor/handoff-task-to-review.js";
import type { ReviewEntryDeliveryProofVerdict } from "../workflows/review-entry-delivery-proof.js";

function makeTask(): Task {
  return {
    id: "RUFU-516-C",
    column: "in-progress",
    status: null,
    steps: [],
    log: [],
  } as unknown as Task;
}

function makeStore() {
  return {
    handoffToReview: vi.fn(async (id: string) => ({ ...(makeTask(), { id, column: "in-review" }) })),
    getSettings: vi.fn(async () => ({})),
    recordAgentActivity: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
  } as any;
}

function makeDeps(store: ReturnType<typeof makeStore>, proof?: (task: Task) => Promise<ReviewEntryDeliveryProofVerdict>) {
  return {
    store,
    getRunContextFor: () => undefined,
    generateCompletionFeatureVideo: vi.fn(async () => undefined),
    ...(proof ? { reviewEntryDeliveryProof: proof } : {}),
  } as any;
}

describe("Door 2 — the completion handoff into review (RUFU-516)", () => {
  it("a proof refusal declines the handoff in place with an auditable, narrated refusal", async () => {
    const task = makeTask();
    const store = makeStore();
    const proof = vi.fn(async () => ({ allowed: false, code: "no-commits-no-claim" }) satisfies ReviewEntryDeliveryProofVerdict);
    const deps = makeDeps(store, proof);

    const result = await handoffTaskToReview(deps, task, "executor-complete");

    // The card is returned UN-handed-off: nothing moved, no status was written by this door.
    expect(result).toBe(task);
    expect(proof).toHaveBeenCalledTimes(1);
    expect(store.handoffToReview).not.toHaveBeenCalled();
    expect(store.recordAgentActivity).not.toHaveBeenCalled();
    // The refusal is auditable with the fixed code and the handoff discriminator.
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:column-entry-refused-review-role",
      target: "RUFU-516-C",
      metadata: { taskId: "RUFU-516-C", gate: "handoff-to-review", code: "no-commits-no-claim" },
    }));
    // One narrated History line per (card, refusal code), windowed.
    expect(store.logEntryOnce).toHaveBeenCalledWith("RUFU-516-C", expect.objectContaining({
      dedupeKey: "review-entry-refused:no-commits-no-claim",
    }));
  });

  it("the guard runs before the feature video — a refused handoff spends no completion work", async () => {
    const task = makeTask();
    const store = makeStore();
    const deps = makeDeps(store, async () => ({ allowed: false, code: "no-commits-no-claim" }));

    await handoffTaskToReview(deps, task, "executor-complete");

    expect(deps.generateCompletionFeatureVideo).not.toHaveBeenCalled();
  });

  it("a proof allow crosses exactly as before", async () => {
    const task = makeTask();
    const store = makeStore();
    const proof = vi.fn(async () => ({ allowed: true, reason: "own-commits" }) satisfies ReviewEntryDeliveryProofVerdict);
    const deps = makeDeps(store, proof);

    const result = await handoffTaskToReview(deps, task, "executor-complete");

    expect(proof).toHaveBeenCalledTimes(1);
    expect(deps.generateCompletionFeatureVideo).toHaveBeenCalledTimes(1);
    expect(store.handoffToReview).toHaveBeenCalledTimes(1);
    expect(result.column).toBe("in-review");
    expect(store.recordRunAuditEvent).not.toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:column-entry-refused-review-role",
    }));
    expect(store.logEntryOnce).not.toHaveBeenCalled();
  });

  it("a provider that cannot measure degrades open — the handoff proceeds", async () => {
    const task = makeTask();
    const store = makeStore();
    const deps = makeDeps(store, async () => { throw new Error("store unreadable"); });

    const result = await handoffTaskToReview(deps, task, "executor-complete");

    expect(store.handoffToReview).toHaveBeenCalledTimes(1);
    expect(result.column).toBe("in-review");
    expect(store.recordRunAuditEvent).not.toHaveBeenCalled();
  });

  it("an absent provider means no door — the fake stays byte-identical", async () => {
    const task = makeTask();
    const store = makeStore();
    const deps = makeDeps(store);

    const result = await handoffTaskToReview(deps, task, "executor-complete");

    expect(store.handoffToReview).toHaveBeenCalledTimes(1);
    expect(result.column).toBe("in-review");
    expect(store.recordRunAuditEvent).not.toHaveBeenCalled();
    expect(store.logEntryOnce).not.toHaveBeenCalled();
  });
});