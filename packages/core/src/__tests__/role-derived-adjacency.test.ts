/*
FNXC:MergedPlanningColumn 2026-07-29-11:15 (U11):
Column adjacency derived from lifecycle ROLES rather than column ids.

`VALID_TRANSITIONS` is a role-level statement wearing legacy-id clothing, and it was reachable
only by matching the legacy lifecycle ids as a set. U11's merged default changed that shape, so the match
stopped firing and the default board fell through to neighbor-only adjacency — which both drops
legal moves and invents an illegal one.

The critical assertion in this file is the FIRST one: the built-in lifecycle must still produce
`VALID_TRANSITIONS` verbatim. Everything else is worthless if that regressed.
*/
import { describe, expect, it } from "vitest";
import { resolveAllowedColumns, resolveColumnAdjacency } from "../workflows/workflow-transitions.js";
import { VALID_TRANSITIONS } from "../types/board/board-config.js";
import { getBuiltinWorkflow, parseWorkflowIr, type WorkflowIr } from "../index.js";

const defaultIr: WorkflowIr = parseWorkflowIr(getBuiltinWorkflow("builtin:coding")!.ir as never);
const legacyIr: WorkflowIr = parseWorkflowIr(getBuiltinWorkflow("builtin:legacy-coding")!.ir as never);

describe("column adjacency survives the Todo→Planning merge", () => {
  it("reproduces VALID_TRANSITIONS verbatim for the built-in lifecycle shape", () => {
    const adjacency = resolveColumnAdjacency(legacyIr);
    for (const [from, targets] of Object.entries(VALID_TRANSITIONS)) {
      expect(adjacency.get(from)?.slice().sort()).toEqual([...targets].sort());
    }
  });

  it("keeps the in-progress → done mission-validation cross edge on the merged default", () => {
    // The edge `custom-review-lane-merge-blocker` covers. Neighbor adjacency dropped it.
    expect(resolveAllowedColumns(defaultIr, "in-progress")).toContain("done");
  });

  it("keeps the review → planning revision edge on the merged default", () => {
    expect(resolveAllowedColumns(defaultIr, "in-review")).toContain("todo");
  });

  it("does NOT invent a backward done → in-review edge", () => {
    // Neighbor adjacency produced this purely from declaration order; no rule ever allowed it.
    expect(resolveAllowedColumns(defaultIr, "done")).not.toContain("in-review");
  });

  it("emits no self-edge for the merged planning column", () => {
    // intake and hold resolve to the same column here; the collapse must not leave todo → todo.
    expect(resolveAllowedColumns(defaultIr, "todo")).not.toContain("todo");
  });

  it("leaves a genuinely custom workflow on neighbor adjacency", () => {
    /*
    Regression direction: role-derived adjacency must apply ONLY to workflows declaring the full
    lifecycle role set. A shape missing roles is custom, and silently imposing a lifecycle on it
    would change every custom board's legal moves.
    */
    const custom = {
      version: "v2",
      id: "wf-custom",
      name: "Custom",
      columns: [
        { id: "a", name: "A", traits: [{ trait: "intake" }] },
        { id: "b", name: "B", traits: [] },
        { id: "c", name: "C", traits: [] },
      ],
      nodes: [{ id: "start", kind: "start", column: "a" }],
      edges: [],
    } as unknown as WorkflowIr;

    expect(resolveAllowedColumns(custom, "b")).toEqual(["a", "c"]);
  });

  /*
  FNXC:ForkedProductLine 2026-12-02-17:18 (RUFU-564):
  Restoring the `archived` role must WIDEN adjacency for boards that declare an archive lane and must
  not DEMOTE boards that do not. The reported reproduction was a renamed board (intake / hold / wip /
  review / complete, no archive lane) whose review→hold reopen was refused with
  `Invalid transition: 'checking' → 'queued'. Valid targets: building, shipped` — role derivation had
  been abandoned for neighbour adjacency, which this file's header already measures as dropping legal
  reopen edges. Requiring the archive role is what caused it, and most live projects have no archive
  lane yet, so the general invariant is asserted per source column rather than for the one reported
  crossing: an archive-less board keeps every role-derived target, and adding an archive lane may only
  ADD targets, never remove them.
  */
  function renamedBoard(withArchive: boolean): WorkflowIr {
    const columns: Array<Record<string, unknown>> = [
      { id: "backlog", name: "Backlog", traits: [{ trait: "intake" }] },
      { id: "queued", name: "Queued", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent", countPending: true } }] },
      { id: "checking", name: "Checking", traits: [{ trait: "merge" }] },
      { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
    ];
    if (withArchive) columns.push({ id: "frozen", name: "Frozen", traits: [{ trait: "archived" }] });
    return {
      version: "v2",
      id: "wf-renamed-adjacency",
      name: "Renamed adjacency",
      columns,
      nodes: [
        { id: "start", kind: "start", column: "backlog" },
        { id: "plan", kind: "prompt", column: "queued", config: { name: "Plan", prompt: "Specify." } },
        { id: "build", kind: "prompt", column: "building", config: { name: "Build", prompt: "Do it." } },
        { id: "check", kind: "prompt", column: "checking", config: { name: "Check", prompt: "Review it." } },
        { id: "merge", kind: "merge-attempt", column: "checking", config: { capability: "task-merge" } },
        { id: "end", kind: "end", column: "shipped" },
      ],
      edges: [
        { from: "start", to: "plan" },
        { from: "plan", to: "build", condition: "success" },
        { from: "build", to: "check", condition: "success" },
        { from: "check", to: "merge", condition: "success" },
        { from: "merge", to: "end", condition: "success" },
      ],
    } as unknown as WorkflowIr;
  }

  const archiveless = parseWorkflowIr(renamedBoard(false) as never);
  const archived = parseWorkflowIr(renamedBoard(true) as never);
  const SOURCES = ["backlog", "queued", "building", "checking", "shipped"];

  it("keeps the review-to-planning reopen edge on a renamed board that declares no archive lane", () => {
    // The reported symptom, asserted as the invariant it generalizes: role-derived targets, not
    // forward-only neighbour adjacency.
    expect(resolveAllowedColumns(archiveless, "checking")).toContain("queued");
    expect(resolveAllowedColumns(archiveless, "checking")).toContain("backlog");
  });

  it("adds the archive lane without removing a single target from any source column", () => {
    for (const from of SOURCES) {
      const before = resolveAllowedColumns(archiveless, from);
      const after = resolveAllowedColumns(archived, from);
      // Nothing lost: the widened role table is additive.
      for (const target of before) expect(after).toContain(target);
      // Nothing else gained: the only new target is the archive lane itself.
      expect(after.filter((t) => !before.includes(t))).toEqual(after.includes("frozen") ? ["frozen"] : []);
    }
    // The archive edges land where FN-4892 put them, and the review lane is not one of them (F3).
    expect(resolveAllowedColumns(archived, "queued")).toContain("frozen");
    expect(resolveAllowedColumns(archived, "shipped")).toContain("frozen");
    expect(resolveAllowedColumns(archived, "checking")).not.toContain("frozen");
    // And the archive lane reopens only forward into completion.
    expect(resolveAllowedColumns(archived, "frozen")).toEqual(["shipped"]);
  });
});
