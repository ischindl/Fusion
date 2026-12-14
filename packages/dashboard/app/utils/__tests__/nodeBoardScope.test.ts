/*
FNXC:NodeScopedBoard 2026-12-13-21:47:
Tests for the board-scope predicates (RUFU-1461). The invariant under test is the operator's:
base nodes (central `local`, project owners) see everything; worker nodes see only their
responsible set (pinned ∪ effective ∪ executed ∪ planned).
*/

import { describe, expect, it } from "vitest";
import type { Task } from "@fusion/core";
import { isBaseHostNode, scopeQueueHeadAdditions, scopeTasksToBoard, taskScopedToNode } from "../nodeBoardScope";

const task = (overrides: Partial<Task> & { id: string }): Task =>
  ({ description: "", column: "todo", ...overrides }) as Task;

describe("isBaseHostNode", () => {
  it("treats a missing node as the unscoped base view", () => {
    expect(isBaseHostNode(null, [])).toBe(true);
    expect(isBaseHostNode(undefined, [])).toBe(true);
  });

  it("treats the central local-type node as base regardless of ownership", () => {
    expect(isBaseHostNode({ id: "n-local", type: "local" }, [])).toBe(true);
  });

  it("treats a project-owning node as base even when its type is remote", () => {
    // rufu: type remote, owns RunFusion -> base board (operator directive 2026-12-13).
    expect(isBaseHostNode({ id: "n-rufu", type: "remote" }, [{ nodeId: "n-rufu" }])).toBe(true);
  });

  it("treats a node owning nothing and not local as a worker", () => {
    // wh-01: remote, owns no project -> scoped board.
    expect(isBaseHostNode({ id: "n-wh", type: "remote" }, [{ nodeId: "n-rufu" }, {}])).toBe(false);
  });

  it("reads ownership only from explicit project owner ids", () => {
    // A project without nodeId is hosted on local; it must NOT make every worker a base node.
    expect(isBaseHostNode({ id: "n-wh", type: "remote" }, [{}, { nodeId: undefined }])).toBe(false);
  });
});

describe("taskScopedToNode", () => {
  it("matches each responsible-set leg independently", () => {
    const nid = "n-wh";
    expect(taskScopedToNode(task({ id: "a", nodeId: nid }), nid)).toBe(true);
    expect(taskScopedToNode(task({ id: "b", effectiveNodeId: nid }), nid)).toBe(true);
    expect(taskScopedToNode(task({ id: "c", executedNodeId: nid }), nid)).toBe(true);
    expect(taskScopedToNode(task({ id: "d", plannedNodeId: nid }), nid)).toBe(true);
  });

  it("does not match foreign attribution or a bare checkout lease", () => {
    const nid = "n-wh";
    expect(taskScopedToNode(task({ id: "a", nodeId: "n-other" }), nid)).toBe(false);
    expect(taskScopedToNode(task({ id: "b", executedNodeId: "n-other", plannedNodeId: "n-other" }), nid)).toBe(false);
    // checkoutNodeId is transient execution state, deliberately outside the responsible set.
    expect(
      taskScopedToNode(
        task({ id: "c", checkoutNodeId: nid }) as Task,
        nid,
      ),
    ).toBe(false);
  });

  it("matches a task with no attribution at all as unscoped (false)", () => {
    expect(taskScopedToNode(task({ id: "a" }), "n-wh")).toBe(false);
  });
});

describe("scopeTasksToBoard", () => {
  const projects = [{ nodeId: "n-rufu" }];
  const rufu = { id: "n-rufu", type: "remote" };
  const wh = { id: "n-wh", type: "remote" };
  const local = { id: "n-local", type: "local" };
  const tasks = [
    task({ id: "pinned-wh", nodeId: "n-wh" }),
    task({ id: "executed-wh", executedNodeId: "n-wh" }),
    task({ id: "plain", nodeId: "n-rufu" }),
  ];

  it("returns the identical array (not a copy) for base nodes and no node", () => {
    expect(scopeTasksToBoard(tasks, local, projects)).toBe(tasks);
    expect(scopeTasksToBoard(tasks, rufu, projects)).toBe(tasks);
    expect(scopeTasksToBoard(tasks, null, projects)).toBe(tasks);
  });

  it("filters to the responsible set for worker nodes", () => {
    const scoped = scopeTasksToBoard(tasks, wh, projects);
    expect(scoped.map((t) => t.id)).toEqual(["pinned-wh", "executed-wh"]);
  });

  it("returns an empty scope rather than everything when the worker processed nothing", () => {
    const idle = { id: "n-idle", type: "remote" };
    expect(scopeTasksToBoard(tasks, idle, projects)).toEqual([]);
  });
});

/*
FNXC:NodeScopedBoard 2026-12-14-01:55 (RUFU-1461 operator report):
Board merges per-lane queue-head pages on top of the scoped prop; those additions are the second
ingress and must carry the same scope decision. These tests pin the merge seam.
*/
describe("scopeQueueHeadAdditions", () => {
  const task = (id: string, extra: Record<string, unknown> = {}) =>
    ({ id, title: id, column: "todo", dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "", updatedAt: "", ...extra }) as never;

  it("returns additions unchanged when the selection is unscoped", () => {
    const additions = [task("A"), task("B")];
    expect(scopeQueueHeadAdditions(additions, null)).toBe(additions);
    expect(scopeQueueHeadAdditions(additions, undefined)).toEqual(additions);
  });

  it("keeps only the responsible-set rows for a worker node", () => {
    const additions = [
      task("A", { executedNodeId: "node-1" }),
      task("B"),
      task("C", { plannedNodeId: "node-1" }),
    ];
    const kept = scopeQueueHeadAdditions(additions, "node-1");
    expect(kept.map((t) => t.id)).toEqual(["A", "C"]);
  });

  it("never leaks a row whose only attribution is another node", () => {
    const additions = [task("A", { executedNodeId: "node-2" }), task("B", { nodeId: "node-2" })];
    expect(scopeQueueHeadAdditions(additions, "node-1")).toHaveLength(0);
  });
});
