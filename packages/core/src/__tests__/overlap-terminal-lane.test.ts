import { describe, expect, it, vi } from "vitest";
import {
  TERMINAL_LANE_FALLBACK,
  isTerminalLaneColumn,
  resolveTerminalLaneColumns,
  type WorkflowIr,
} from "@fusion/core";

/*
FNXC:OverlapTerminalLane 2026-12-03-16:05 (RUFU-1232 — one terminal-lane vocabulary, and it is a predicate):
Three spellings of "can this lane still deliver?" existed on this tree, and only the resume analysis compared
column IDS (`TERMINAL_BLOCKER_COLUMNS = ["done", "archived"]`). The reconciliation pass resolved the `complete`
trait per holder, so on a board whose finished lane is renamed the ledger row discharged while the execution gate
kept refusing the same wait — and the refusal is what the waiting card sees.

The shape of the fix is a PREDICATE over a resolved set, not a wider set:
  * `resolveTerminalColumnsFor` (engine `executor/lifecycle-columns.ts`) is not the base — `@fusion/core` cannot
    import the engine, and widening it would silently move 21 unrelated call sites. Its legacy-union reasoning
    is quoted where it lives; nothing here changes it.
  * `resolveTaskCompleteColumns` is reused, never re-derived: it owns the legacy `done` floor and the never-throws
    contract (RUFU-341), so a degraded board answers the floor rather than "nothing is terminal".
  * The archived-lane floor is UNIONED, never substituted. RUFU-564 re-adopted the `archived` role and deleted
    the fork's `ARCHIVED_SENTINEL_LANES` literal, so the floor is `LEGACY_COLUMN_IDS_BY_ROLE.archived` — the id
    archived and soft-deleted rows still carry — and dropping it re-strands every wait whose holder was deleted
    or archived (measured 11).
  * An unreadable column is never terminal, and an unresolvable IR makes only the literal `done` terminal, so a
      custom lane name can never become terminal by absence of knowledge (RUFU-882).
*/

/** A v2 board whose finished lane is renamed, so a legacy-id comparison cannot fake the answer. */
function renamedBoard(): WorkflowIr {
  return {
    version: "v2",
    id: "builtin:custom-renamed",
    nodes: [],
    edges: [],
    columns: [
      { id: "backlog", label: "Backlog", traits: [{ trait: "intake" }] },
      { id: "building", label: "Building", traits: [{ trait: "wip", config: { limit: 2 } }] },
      { id: "shipped", label: "Shipped", traits: [{ trait: "complete" }] },
      { id: "extra-done", label: "Also finished", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

/** A v1/column-less graph: resolution succeeds but no lane vocabulary exists. */
function columnLessIr(): WorkflowIr {
  return { version: "v1", nodes: [], edges: [] } as unknown as WorkflowIr;
}

function storeFor(ir: WorkflowIr | "throws") {
  return {
    getWorkflowSettingsProjectId: () => "proj-terminal-lane",
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "wf-1", stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "wf-1", stepIds: [] })),
    getWorkflowDefinition: vi.fn(async () => {
      if (ir === "throws") throw new Error("definition read failed");
      return { ir };
    }),
  } as never;
}

describe("terminal-lane vocabulary — the legacy floor and the sentinel", () => {
  it("keeps the legacy `done` floor when no vocabulary was supplied", () => {
    expect(isTerminalLaneColumn("done")).toBe(true);
    expect(TERMINAL_LANE_FALLBACK.has("done")).toBe(true);
  });

  it("answers `archived` through the soft-delete sentinel union, with or without a resolved vocabulary", () => {
    // `archived` is no longer a lane; its rows still carry the literal, and 11 measured holders rest on it.
    expect(isTerminalLaneColumn("archived")).toBe(true);
    expect(isTerminalLaneColumn("archived", { terminalColumns: new Set(["shipped"]) })).toBe(true);
  });

  it("refuses an unreadable lane: no answer is never a finished card (RUFU-882)", () => {
    expect(isTerminalLaneColumn(undefined)).toBe(false);
    expect(isTerminalLaneColumn(null)).toBe(false);
    expect(isTerminalLaneColumn("")).toBe(false);
    expect(isTerminalLaneColumn(undefined, { terminalColumns: new Set(["done"]) })).toBe(false);
  });

  it("is not a widened set: an ordinary lane answers non-terminal", () => {
    for (const column of ["in-progress", "in-review", "todo", "triage", "done-ish"]) {
      expect(isTerminalLaneColumn(column), column).toBe(false);
    }
  });
});

describe("terminal-lane vocabulary — a renamed complete lane is terminal in every consumer", () => {
  it("takes the renamed complete lanes from the caller's resolved vocabulary", () => {
    const resolved = { terminalColumns: new Set(["shipped", "archived"]) };
    expect(isTerminalLaneColumn("shipped", resolved)).toBe(true);
    // Membership, never first match: a board may declare several complete lanes.
    expect(isTerminalLaneColumn("extra-done", { terminalColumns: new Set(["shipped", "extra-done", "archived"]) })).toBe(true);
    // And the renamed board's WIP lane is not terminal merely because the board was readable.
    expect(isTerminalLaneColumn("building", resolved)).toBe(false);
  });

  it("resolves the board vocabulary through the complete-trait resolver, unioned with the sentinel", async () => {
    const resolved = await resolveTerminalLaneColumns(storeFor(renamedBoard()), "TASK-1");
    expect([...resolved].sort()).toEqual(["archived", "extra-done", "shipped"]);
  });

  it("falls back to the legacy floor, not to an empty set, when the definition cannot be read", async () => {
    const resolved = await resolveTerminalLaneColumns(storeFor("throws"), "TASK-1");
    expect([...resolved].sort()).toEqual([...TERMINAL_LANE_FALLBACK].sort());
  });

  it("falls back the same way for a column-less (v1) board, which declares no vocabulary to resolve", async () => {
    const resolved = await resolveTerminalLaneColumns(storeFor(columnLessIr()), "TASK-1");
    expect([...resolved].sort()).toEqual(["archived", "done"]);
  });
});

describe("terminal-lane vocabulary — it is a predicate over a resolved set", () => {
  /*
  FNXC:OverlapTerminalLane 2026-12-03-16:05 (RUFU-1232): why the fix is not "widen the set".
  `resolveTerminalColumnsFor` (engine `executor/lifecycle-columns.ts`) answers a DIFFERENT question — "is this
  card already finished, so skip parking?" — for 21 call sites, and `@fusion/core` cannot import the engine at
  all. Its legacy-only union is quoted where it lives and stays byte-identical; the scans that prove the private
  blocker list is gone and that this sibling is untouched live with the file they read, in
  `packages/engine/src/__tests__/overlap-resume-analysis.test.ts`.
  */
  it("answers the fallback set exactly, so no consumer can widen it by accident", () => {
    // Exactly the legacy id plus the soft-delete sentinel — the same membership the deleted
    // `TERMINAL_BLOCKER_COLUMNS` array carried, and no more.
    expect([...TERMINAL_LANE_FALLBACK].sort()).toEqual(["archived", "done"]);
    expect(isTerminalLaneColumn("shipped")).toBe(false);
  });
});
