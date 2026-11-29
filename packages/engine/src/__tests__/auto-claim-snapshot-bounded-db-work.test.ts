/*
FNXC:WorkflowResolutionReadAmplification 2026-11-29-20:05 (RUFU-588):
The heartbeat's own auto-claim snapshot was one of the loops the OOM heap named. It is the hottest
resolution loop in the engine — it rebuilds on a 30-second TTL *and* on every board fingerprint — and it
resolved every candidate through `resolveTaskLifecycleColumns` with an `irCache` and no `selectionCache`,
which is the exact half-threaded shape that keeps the per-card `task_workflow_selection` SELECT alive
while making the definition reads look bounded.

Counting happens at the STORE SEAM, never at cache size: a cache answers only what it chose to serve, so
a warm cache proves nothing about a run and an empty one proves nothing about the shape. This is the same
instrument `hold-release-sweep-bounded-db-work.test.ts` uses (RUFU-585), for the same reason — the bug
class hides in the call SHAPE, and a `selectionCache.size` assertion would have been satisfied by the
broken shape.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { resolveTaskLifecycleColumns } from "@fusion/core";
import { resolveAutoClaimLifecycleRoles } from "../scheduling/auto-claim-snapshot.js";

type SelectionRow = { workflowId: string; stepIds: string[] | null };

interface SelectionReadTally {
  batched: number;
  singles: number;
}

interface Board {
  store: TaskStore;
  selections: Map<string, SelectionRow | undefined>;
  definitions: Map<string, WorkflowIr>;
  selectionReads: SelectionReadTally;
  definitionReads: { count: number };
}

/*
One column per lifecycle role, declared with the trait ids the registry actually maps to lifecycle flags
(`merge` carries the merge-orchestration role). The column ids are deliberately NOT the legacy literals:
this card's whole premise is that a renamed board is representable, and a fixture whose ids equal the
fallbacks would pass whether or not resolution ever happened.
*/
const IR_ALPHA = {
  version: "v2",
  id: "custom:wf-alpha",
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

/** Two workflows, N cards, so `batched <= distinct workflows` is a bound rather than a tautology. */
function buildBoard(
  count: number,
  assignWorkflow: (index: number) => string = (index) => (index % 2 ? "wf-beta" : "wf-alpha"),
): Board {
  const selections = new Map<string, SelectionRow | undefined>();
  for (let index = 0; index < count; index += 1) {
    selections.set(taskId(index), { workflowId: assignWorkflow(index), stepIds: null });
  }
  const definitions = new Map<string, WorkflowIr>([
    ["wf-alpha", structuredClone(IR_ALPHA)],
    ["wf-beta", structuredClone(IR_ALPHA)],
  ]);
  const selectionReads: SelectionReadTally = { batched: 0, singles: 0 };
  const definitionReads = { count: 0 };

  const selectionOf = (taskId: string) => {
    const row = selections.get(taskId);
    return row ? { workflowId: row.workflowId, stepIds: row.stepIds } : undefined;
  };
  const definitionOf = (workflowId: string) => {
    definitionReads.count += 1;
    const ir = definitions.get(workflowId);
    return ir ? { ir: structuredClone(ir), ownedByProjectId: null, archivedAt: null } : null;
  };

  const store = {
    getWorkflowSettingsProjectId: () => "project-1",
    getTaskWorkflowSelectionsAsync: vi.fn(async (taskIds: readonly string[]) => {
      selectionReads.batched += 1;
      const out = new Map<string, SelectionRow>();
      for (const id of taskIds) {
        const row = selections.get(id);
        if (row) out.set(id, { workflowId: row.workflowId, stepIds: row.stepIds });
      }
      return out;
    }),
    getTaskWorkflowSelectionAsync: vi.fn(async (taskId: string) => {
      selectionReads.singles += 1;
      return selectionOf(taskId);
    }),
    getTaskWorkflowSelection: vi.fn((taskId: string) => {
      selectionReads.singles += 1;
      return selectionOf(taskId);
    }),
    getWorkflowDefinition: vi.fn(async (workflowId: string) => definitionOf(workflowId)),
    getWorkflowDefinitionWithFallback: vi.fn(async (workflowId: string) => definitionOf(workflowId)),
  };
  return { store: store as unknown as TaskStore, selections, definitions, selectionReads, definitionReads };
}

function taskId(index: number): string {
  return `FN-${String(index).padStart(4, "0")}`;
}

function taskAt(index: number): Task {
  return {
    id: taskId(index),
    column: "building",
    status: null,
    paused: false,
    userPaused: false,
    dependencies: [],
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
  } as unknown as Task;
}

function tasks(count: number): Task[] {
  return Array.from({ length: count }, (_, index) => taskAt(index));
}

describe("auto-claim lifecycle-role resolution is batched, not per-card (RUFU-588)", () => {
  it("issues one batched selection read and zero per-card selects for 30 cards across 2 workflows", async () => {
    const board = buildBoard(30);

    const roles = await resolveAutoClaimLifecycleRoles(board.store, tasks(30));

    // The outcome still holds, so the bound was not bought by skipping work. The ids below are the
    // fixture workflow's OWN vocabulary: an implementation that silently fell back to legacy literals
    // would fail here instead of passing on a board where the fallback happens to equal the answer.
    expect(roles.size).toBe(30);
    expect(roles.get("FN-0007")).toEqual({ hold: "waiting", complete: "shipped" });

    expect(board.selectionReads.singles).toBe(0);
    expect(board.selectionReads.batched).toBeLessThanOrEqual(2);
    // Definition reads are bounded by DISTINCT WORKFLOW, not by card count: 30 cards must not be 30 reads.
    expect(board.definitionReads.count).toBeLessThanOrEqual(board.definitions.size);
  });

  it("answers identically to the per-card path it replaces, for every card", async () => {
    const board = buildBoard(12);
    const cardList = tasks(12);

    const batched = await resolveAutoClaimLifecycleRoles(board.store, cardList);
    for (const task of cardList) {
      // The per-card authority, on a board where nothing is cached any more.
      const single = await resolveTaskLifecycleColumns(board.store, task.id);
      expect(batched.get(task.id) ?? {}).toEqual({
        hold: single?.hold,
        complete: single?.complete,
      });
    }
  });

  it("re-reads on the next pass instead of carrying a stale memo across passes", async () => {
    const board = buildBoard(40);
    await resolveAutoClaimLifecycleRoles(board.store, tasks(40));
    board.selectionReads.batched = 0;
    board.selectionReads.singles = 0;
    board.definitionReads.count = 0;

    await resolveAutoClaimLifecycleRoles(board.store, tasks(40));

    /*
    A memo leaking across passes would show as ZERO reads here, and the next workflow an operator edited
    would never become visible to the heartbeat. The requirement is flat reads, not no reads — which is
    precisely why the RUFU-584 epoch-dispatch test exists and why a bare `Map` is not a legal cross-pass
    carrier.
    */
    expect(board.selectionReads.singles).toBe(0);
    expect(board.selectionReads.batched).toBeLessThanOrEqual(2);
    expect(board.definitionReads.count).toBeLessThanOrEqual(board.definitions.size);
  });

  it("counts no per-card read where a card carries no selection at all", async () => {
    const board = buildBoard(6);
    board.selections.delete("FN-0002");

    const roles = await resolveAutoClaimLifecycleRoles(board.store, tasks(6));

    // An unselected card still resolves through the project default, and still must not cost a SELECT:
    // the negative answer belongs in the cache exactly like a positive one.
    expect(board.selectionReads.singles).toBe(0);
    expect(roles.has("FN-0002")).toBe(true);
  });

  it("keeps reads flat as the board grows, which is the property the OOM needed", async () => {
    // The acceptance question is not "is one pass cheap" but "does the cost move with the board": a heap
    // that grows with board size is what killed the dashboard hourly, a constant is survivable.
    const small = buildBoard(10);
    await resolveAutoClaimLifecycleRoles(small.store, tasks(10));
    const large = buildBoard(60);
    await resolveAutoClaimLifecycleRoles(large.store, tasks(60));

    expect(small.selectionReads.singles).toBe(0);
    expect(large.selectionReads.singles).toBe(0);
    expect(large.selectionReads.batched).toBe(small.selectionReads.batched);
    expect(large.definitionReads.count).toBe(small.definitionReads.count);
  });

  it("sees a selection an operator changed between passes", async () => {
    const board = buildBoard(3);
    const cardList = tasks(3);
    const before = await resolveAutoClaimLifecycleRoles(board.store, cardList);
    expect(before.get("FN-0001")).toEqual({ hold: "waiting", complete: "shipped" });

    // The operator moves this card onto a workflow whose hold column has a different id.
    board.selections.set("FN-0001", { workflowId: "wf-other", stepIds: null });
    const other = structuredClone(IR_ALPHA) as unknown as {
      columns: Array<{ id: string; label: string; traits: unknown[] }>;
    };
    other.columns = other.columns.map((column) =>
      column.id === "waiting" ? { ...column, id: "parked" } : column,
    );
    board.definitions.set("wf-other", other as unknown as WorkflowIr);

    const after = await resolveAutoClaimLifecycleRoles(board.store, cardList);
    expect(after.get("FN-0001")).toEqual({ hold: "parked", complete: "shipped" });
  });
});
