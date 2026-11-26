import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr, WorkflowWorkItem } from "@fusion/core";
import {
  reconcileOrphanedFileScopeHolds,
  FILE_SCOPE_HOLD_RELEASE_MARKER_KEY,
} from "../self-healing/orphaned-file-scope-holds.js";
import { FILE_SCOPE_HOLD_REASON_PREFIX } from "../workflows/stranded-continuation-reclaim.js";
import { FILE_SCOPE_CONTINUATION_WAIT_PREFIX } from "../runtimes/in-process-runtime.js";

/*
FNXC:OrphanedFileScopeHold 2026-11-26-15:50 (RUFU-1232):
A `held` continuation waiting on `file-scope:<blockerId>` is released by
`releaseFileScopeWaitingContinuations` ONLY when an explicit blocker-release list arrives. A blocker that
already landed, was deleted, or is itself waiting never produces that list, so its waiters stay held with no
claimant: measured on production data 2026-11-26 as 9 waiters behind a blocker already in `done` (oldest card
2026-09-23), 1 behind a soft-deleted blocker, and 169 behind a blocker that is itself `overlapBlockedBy`.

These cases are the invariant, not the repro: the release fires for every way a blocker can be unable to
deliver, and stays shut for every way it still can — including an operator pause, which this sweep must never
release around.
*/

const IR = {
  id: "builtin:coding",
  name: "Coding",
  columns: [
    { id: "todo", name: "Planning", traits: [{ trait: "intake" }] },
    { id: "in-progress", name: "In progress", traits: [{ trait: "wip" }] },
    { id: "in-review", name: "Review", traits: [{ trait: "humanReview" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [],
  edges: [],
} as unknown as WorkflowIr;

function task(id: string, patch: Partial<Task> = {}): Task {
  return {
    id,
    column: "todo",
    description: id,
    dependencies: [],
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...patch,
  } as Task;
}

function heldItem(id: string, taskId: string, blockerId: string, patch: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id,
    taskId,
    runId: `run-${id}`,
    nodeId: "plan-review",
    kind: "task",
    state: "held",
    attempt: 0,
    leaseOwner: null,
    leaseExpiresAt: null,
    retryAfter: null,
    lastError: null,
    blockedReason: `${FILE_SCOPE_HOLD_REASON_PREFIX}${blockerId}`,
    ...patch,
  } as unknown as WorkflowWorkItem;
}

/** CAS-faithful: a fence mismatch answers with the untouched row, exactly like the real store. */
function createStore(input: {
  items: WorkflowWorkItem[];
  tasks: Record<string, Task | null>;
}) {
  const rows = new Map(input.items.map((row) => [row.id, row]));
  const transitionWorkflowWorkItem = vi.fn(async (
    id: string,
    state: WorkflowWorkItem["state"],
    patch: Record<string, unknown> = {},
  ) => {
    const existing = rows.get(id);
    if (!existing) return null;
    if (patch.expectedState !== undefined && existing.state !== patch.expectedState) return existing;
    if (patch.expectedLeaseOwner !== undefined && existing.leaseOwner !== patch.expectedLeaseOwner) return existing;
    const { expectedState: _s, expectedLeaseOwner: _o, ...updates } = patch;
    const next = { ...existing, ...updates, state } as WorkflowWorkItem;
    rows.set(id, next);
    return next;
  });

  const tasks = new Map(Object.entries(input.tasks));
  const updateTask = vi.fn(async (id: string, updates: Record<string, unknown>) => {
    const existing = tasks.get(id);
    if (!existing) return null;
    const patch = (updates.sourceMetadataPatch ?? {}) as Record<string, unknown>;
    const next = {
      ...existing,
      sourceMetadata: { ...(existing.sourceMetadata as object | undefined ?? {}), ...patch },
    } as Task;
    tasks.set(id, next);
    return next;
  });
  const audit = vi.fn();

  const store = {
    getSettings: vi.fn(async () => ({}) as never),
    listDueWorkflowWorkItems: vi.fn(async () => input.items),
    transitionWorkflowWorkItem,
    getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
    getTaskWorkflowSelection: () => ({ workflowId: "builtin:coding" }),
    getWorkflowDefinition: async () => ({ ir: IR }),
    updateTask,
    logEntryOnce: vi.fn(async () => true),
    // The bounded audit seam is reached duck-typed; recording calls keeps the assertions honest.
    recordRunAuditEvent: audit,
  } as unknown as TaskStore;

  return { store, rows, tasks, transitionWorkflowWorkItem, updateTask };
}

describe("reconcileOrphanedFileScopeHolds", () => {
  it("keeps the hold wire format shared with the site that writes it", async () => {
    // Two literals for one wire format is a drift waiting to happen; the sweep matches on one of them.
    expect(FILE_SCOPE_HOLD_REASON_PREFIX).toBe(FILE_SCOPE_CONTINUATION_WAIT_PREFIX);
    expect(FILE_SCOPE_HOLD_REASON_PREFIX).toBe("file-scope:");
  });

  it("releases a waiter whose blocker sits in a complete-trait column", async () => {
    const { store, rows, updateTask } = createStore({
      items: [heldItem("item-1", "FN-WAITER", "FN-DONE")],
      tasks: {
        "FN-WAITER": task("FN-WAITER"),
        "FN-DONE": task("FN-DONE", { column: "done" }),
      },
    });

    const result = await reconcileOrphanedFileScopeHolds(store);

    expect(result.released).toBe(1);
    expect(rows.get("item-1")).toMatchObject({ state: "runnable", blockedReason: null, leaseOwner: null });
    expect(updateTask).toHaveBeenCalledWith("FN-WAITER", expect.objectContaining({
      sourceMetadataPatch: expect.objectContaining({
        [FILE_SCOPE_HOLD_RELEASE_MARKER_KEY]: expect.objectContaining({
          "FN-DONE": expect.objectContaining({ disposition: "blocker-terminal" }),
        }),
      }),
    }));
  });

  it("releases a waiter whose blocker row is gone and one whose blocker is soft-deleted", async () => {
    const missing = createStore({
      items: [heldItem("item-missing", "FN-WAITER", "FN-GONE")],
      tasks: { "FN-WAITER": task("FN-WAITER"), "FN-GONE": null },
    });
    expect((await reconcileOrphanedFileScopeHolds(missing.store)).outcomes[0].code).toBe("blocker-missing");

    const deleted = createStore({
      items: [heldItem("item-deleted", "FN-WAITER", "FN-DEAD")],
      tasks: {
        "FN-WAITER": task("FN-WAITER"),
        "FN-DEAD": task("FN-DEAD", { deletedAt: "2026-11-01T00:00:00.000Z" }),
      },
    });
    expect((await reconcileOrphanedFileScopeHolds(deleted.store)).outcomes[0].code).toBe("blocker-deleted");
    expect(deleted.rows.get("item-deleted")).toMatchObject({ state: "runnable" });
  });

  it("releases a waiter whose blocker is itself waiting, because the chain head cannot deliver", async () => {
    const { store, rows } = createStore({
      items: [heldItem("item-chain", "FN-WAITER", "FN-MIDDLE")],
      tasks: {
        "FN-WAITER": task("FN-WAITER"),
        // 169 of the 186 production rows have exactly this shape: the blocker sits in `todo`, itself blocked.
        "FN-MIDDLE": task("FN-MIDDLE", { column: "todo", overlapBlockedBy: "FN-HEAD" }),
      },
    });

    expect((await reconcileOrphanedFileScopeHolds(store)).outcomes[0]).toMatchObject({
      code: "blocker-itself-waiting", released: true,
    });
    expect(rows.get("item-chain")).toMatchObject({ state: "runnable" });
  });

  it("never releases around an operator pause on the blocker, and never around a live blocker", async () => {
    const paused = createStore({
      items: [heldItem("item-paused", "FN-WAITER", "FN-HELD")],
      tasks: {
        "FN-WAITER": task("FN-WAITER"),
        "FN-HELD": task("FN-HELD", { column: "in-review", userPaused: true }),
      },
    });
    expect((await reconcileOrphanedFileScopeHolds(paused.store)).outcomes[0]).toMatchObject({
      code: "blocker-operator-held", released: false,
    });
    expect(paused.rows.get("item-paused")).toMatchObject({ state: "held" });

    const alive = createStore({
      items: [heldItem("item-alive", "FN-WAITER", "FN-BUSY")],
      tasks: {
        "FN-WAITER": task("FN-WAITER"),
        "FN-BUSY": task("FN-BUSY", { column: "in-progress" }),
      },
    });
    expect((await reconcileOrphanedFileScopeHolds(alive.store)).outcomes[0].code).toBe("blocker-progressing");
    expect(alive.rows.get("item-alive")).toMatchObject({ state: "held" });
  });

  it("releases one (waiter, blocker) pair once, so an absorbing condition cannot loop", async () => {
    const built = createStore({
      items: [heldItem("item-once", "FN-WAITER", "FN-DONE")],
      tasks: {
        "FN-WAITER": task("FN-WAITER"),
        "FN-DONE": task("FN-DONE", { column: "done" }),
      },
    });
    expect((await reconcileOrphanedFileScopeHolds(built.store)).released).toBe(1);

    // Second pass over the SAME held row shape: the terminal blocker is still terminal, and that is exactly
    // why a durable marker, not a time floor, is what bounds this release.
    const second = createStore({
      items: [heldItem("item-once", "FN-WAITER", "FN-DONE")],
      tasks: {
        "FN-WAITER": (built.tasks.get("FN-WAITER") ?? task("FN-WAITER")),
        "FN-DONE": task("FN-DONE", { column: "done" }),
      },
    });
    const again = await reconcileOrphanedFileScopeHolds(second.store);
    expect(again.released).toBe(0);
    expect(again.outcomes[0].code).toBe("marker-already-released");
    expect(second.rows.get("item-once")).toMatchObject({ state: "held" });
  });

  it("leaves a held row that is leased, or a waiter that is paused or checked out", async () => {
    const leased = createStore({
      items: [heldItem("item-leased", "FN-WAITER", "FN-DONE", { leaseOwner: "worker-1" })],
      tasks: { "FN-WAITER": task("FN-WAITER"), "FN-DONE": task("FN-DONE", { column: "done" }) },
    });
    expect((await reconcileOrphanedFileScopeHolds(leased.store)).outcomes[0].code).toBe("lease-held");

    const waiterPaused = createStore({
      items: [heldItem("item-wp", "FN-WAITER", "FN-DONE")],
      tasks: { "FN-WAITER": task("FN-WAITER", { userPaused: true }), "FN-DONE": task("FN-DONE", { column: "done" }) },
    });
    expect((await reconcileOrphanedFileScopeHolds(waiterPaused.store)).outcomes[0].code).toBe("waiter-not-releasable");

    const waiterCheckedOut = createStore({
      items: [heldItem("item-co", "FN-WAITER", "FN-DONE")],
      tasks: { "FN-WAITER": task("FN-WAITER", { checkedOutBy: "agent-x" }), "FN-DONE": task("FN-DONE", { column: "done" }) },
    });
    expect((await reconcileOrphanedFileScopeHolds(waiterCheckedOut.store)).outcomes[0].code).toBe("waiter-not-releasable");
  });

  it("refuses every release while the engine is paused and survives a store without the reads", async () => {
    const paused = createStore({
      items: [heldItem("item-p", "FN-WAITER", "FN-DONE")],
      tasks: { "FN-WAITER": task("FN-WAITER"), "FN-DONE": task("FN-DONE", { column: "done" }) },
    });
    (paused.store.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({ enginePaused: true });
    expect((await reconcileOrphanedFileScopeHolds(paused.store)).released).toBe(0);

    const bare = { getSettings: async () => ({}) } as unknown as TaskStore;
    await expect(reconcileOrphanedFileScopeHolds(bare)).resolves.toMatchObject({ released: 0, examined: 0 });
  });

  it("reports the withheld half on its own event so a sustained refusal is countable", async () => {
    const { store } = createStore({
      items: [heldItem("item-alive2", "FN-WAITER", "FN-BUSY")],
      tasks: { "FN-WAITER": task("FN-WAITER"), "FN-BUSY": task("FN-BUSY", { column: "in-progress" }) },
    });
    await reconcileOrphanedFileScopeHolds(store);
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:reconcile-orphaned-file-scope-hold-no-action",
      taskId: "FN-WAITER",
    }));
  });
});
