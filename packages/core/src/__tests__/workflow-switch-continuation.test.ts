/*
FNXC:WorkflowSwitchContinuation 2026-12-16-11:42:
Unit coverage for the PURE switch-continuation policy added by RUFU-1068:
resolveSwitchContinuationReconciliation decides which of a card's active
kind:"task" continuation rows the target IR still declares (KEEP) and which it
does not (RETIRE). The store apply step is covered by
__tests__/postgres/workflow-switch-continuation.pg.test.ts; this file pins the
policy itself, including the foreach-template membership rule.
*/
import { describe, expect, it } from "vitest";
import { resolveSwitchContinuationReconciliation } from "../workflows/workflow-reconciliation.js";
import type { WorkflowIr } from "../workflows/workflow-ir-types.js";

/** A minimal IR fixture: top-level nodes start, planning, execute, end. */
function irWithNodes(ids: string[]): WorkflowIr {
  return {
    version: "v2",
    name: "fixture",
    columns: [{ id: "todo", name: "Todo", traits: [] }],
    nodes: ids.map((id) => ({ id, kind: "prompt" as const, column: "todo" })),
    edges: [],
  } as WorkflowIr;
}

describe("resolveSwitchContinuationReconciliation", () => {
  it("empty input retires nothing", () => {
    const decision = resolveSwitchContinuationReconciliation(irWithNodes(["start", "end"]), []);
    expect(decision.kept).toEqual([]);
    expect(decision.retired).toEqual([]);
  });

  it("fully legal input keeps every row", () => {
    const decision = resolveSwitchContinuationReconciliation(
      irWithNodes(["start", "planning", "execute", "end"]),
      [
        { id: "row-1", nodeId: "planning" },
        { id: "row-2", nodeId: "execute" },
      ],
    );
    expect(decision.kept.map((r) => r.id)).toEqual(["row-1", "row-2"]);
    expect(decision.retired).toEqual([]);
  });

  it("fully illegal input retires every row with the node it sat on", () => {
    const decision = resolveSwitchContinuationReconciliation(
      irWithNodes(["start", "execute", "end"]),
      [
        { id: "row-1", nodeId: "plan-review" },
        { id: "row-2", nodeId: "code-review" },
      ],
    );
    expect(decision.kept).toEqual([]);
    expect(decision.retired).toEqual([
      { id: "row-1", nodeId: "plan-review" },
      { id: "row-2", nodeId: "code-review" },
    ]);
  });

  it("mixed siblings: only undeclared-node rows retire, declared siblings survive", () => {
    const decision = resolveSwitchContinuationReconciliation(
      irWithNodes(["start", "execute", "end"]),
      [
        { id: "keep-me", nodeId: "execute" },
        { id: "retire-me", nodeId: "plan-review" },
        { id: "keep-me-too", nodeId: "start" },
      ],
    );
    expect(decision.kept.map((r) => r.id)).toEqual(["keep-me", "keep-me-too"]);
    expect(decision.retired).toEqual([{ id: "retire-me", nodeId: "plan-review" }]);
  });

  it("an inner foreach template node id is NOT membership", () => {
    // The template declares an inner node `step-execute`; the top-level graph does
    // NOT. A continuation row parked on the inner id must be treated as undeclared:
    // placement reads top-level node membership only.
    const ir = {
      version: "v2",
      name: "foreach fixture",
      columns: [{ id: "todo", name: "Todo", traits: [] }],
      nodes: [
        { id: "start", kind: "start", column: "todo" },
        {
          id: "foreach-region",
          kind: "foreach",
          column: "todo",
          config: {
            source: "task-steps",
            template: {
              nodes: [
                { id: "step-execute", kind: "step-execute", column: "todo" },
              ],
              edges: [],
            },
          },
        },
        { id: "end", kind: "end", column: "todo" },
      ],
      edges: [],
    } as unknown as WorkflowIr;

    const decision = resolveSwitchContinuationReconciliation(ir, [
      { id: "inner", nodeId: "step-execute" },
      { id: "outer", nodeId: "foreach-region" },
    ]);
    expect(decision.kept.map((r) => r.id)).toEqual(["outer"]);
    expect(decision.retired).toEqual([{ id: "inner", nodeId: "step-execute" }]);
  });
});