/*
FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
Structural ratchet for the `fn_task_done` declared parameter schema. The defect class this card closes
is a closed vocabulary declared as `Type.Union` of `Type.Literal`s: that shape compiles to
`anyOf: [{ const: ... }, ...]`, and the third-party argument validator rejects it with "must be equal to
constant" per arm plus "must match a schema in anyOf" -- text naming no admissible value, from a layer
Fusion cannot edit (measured on RUFU-1169 and recorded in task-write-target.ts). A behavior test proves
today's values are refused correctly; this file proves the NEXT vocabulary cannot re-open the class by
declaring a union, because no node anywhere below the declared `parameters` may carry `anyOf`, `const`,
or `enum`. Asserted on the DECLARED schema, mirroring the `categorySchema()` drill style of
executor-task-recommendations.test.ts: a direct `tool.execute` call cannot observe the schema layer.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import * as worktreePool from "../worktree/worktree-pool.js";
import { createMockStore, mockedExecSync, resetExecutorMocks } from "./executor-test-helpers.js";
import { TASK_DONE_OUTCOME_VALUES, TASK_DONE_OBSTACLE_VALUES } from "../executor/completion-vocabulary.js";

type SchemaNode = Record<string, unknown>;

function createProductionTaskDoneTool() {
  const store = createMockStore();
  store._setRow("FN-1388-ratchet", {
    id: "FN-1388-ratchet",
    title: "Ratchet parent card",
    description: "Card used only to build the production fn_task_done surface.",
    column: "in-progress",
    worktree: "/repo/.worktrees/ratchet",
    branch: "fusion/fn-1388-ratchet",
    baseCommitSha: "base-sha",
    enabledWorkflowSteps: [],
    dependencies: [],
    steps: [{ name: "Implement", status: "done" as const }],
    currentStep: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  store.getSettings.mockResolvedValue({
    maxConcurrent: 2,
    maxWorktrees: 4,
    pollIntervalMs: 15_000,
    groupOverlappingFiles: false,
    autoMerge: false,
    worktreeInitCommand: undefined,
  });
  const executor = new TaskExecutor(store as any, "/repo");
  const tool = (executor as any).createTaskDoneTool(
    "FN-1388-ratchet",
    "/repo/.worktrees/ratchet",
    "# Task\n## Steps\n### Step 0: Implement\n- [x] Complete",
    new Map(),
    vi.fn(),
  );
  return { tool };
}

/** Collect every schema node reachable from `root`, keyed by a stable JSON-pointer-ish path. */
function collectSchemaNodes(root: unknown, path = "$"): Array<{ path: string; node: SchemaNode }> {
  const found: Array<{ path: string; node: SchemaNode }> = [];
  const visit = (value: unknown, at: string): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, `${at}[${index}]`));
      return;
    }
    if (!value || typeof value !== "object") return;
    const node = value as SchemaNode;
    found.push({ path: at, node });
    for (const [key, child] of Object.entries(node)) {
      if (key === "description" || key === "default" || key === "examples") continue;
      visit(child, `${at}.${key}`);
    }
  };
  visit(root, path);
  return found;
}

describe("fn_task_done declared parameter schema never const-gates a vocabulary", () => {
  beforeEach(() => {
    resetExecutorMocks();
    vi.spyOn(worktreePool, "isUsableTaskWorktree").mockResolvedValue(true);
    mockedExecSync.mockImplementation((command: string) => {
      if (command.includes("rev-parse --show-toplevel")) return Buffer.from("/repo/.worktrees/ratchet\n");
      if (command.includes("rev-parse --abbrev-ref HEAD")) return Buffer.from("fusion/fn-1388-ratchet\n");
      if (command.includes("rev-list --count")) return Buffer.from("1\n");
      if (command.includes("rev-parse HEAD")) return Buffer.from("head-sha\n");
      return Buffer.from("");
    });
  });

  it("has no anyOf, const, or enum node anywhere below parameters.properties", () => {
    const { tool } = createProductionTaskDoneTool();
    const nodes = collectSchemaNodes((tool.parameters as SchemaNode).properties);

    // The walk must actually have seen the schema, not an empty tree that trivially passes.
    expect(nodes.length).toBeGreaterThan(10);

    for (const { path, node } of nodes) {
      expect(node.anyOf, `anyOf at ${path} re-opens the valueless-refusal class (RUFU-1388)`).toBeUndefined();
      expect(node.const, `const at ${path} re-opens the valueless-refusal class (RUFU-1388)`).toBeUndefined();
      expect(node.enum, `enum at ${path} re-opens the valueless-refusal class (RUFU-1388)`).toBeUndefined();
    }
  });

  it("declares outcome and obstacle as plain strings whose descriptions name every admissible value", () => {
    const { tool } = createProductionTaskDoneTool();
    const properties = (tool.parameters as SchemaNode).properties as SchemaNode;

    for (const [field, values] of [
      ["outcome", TASK_DONE_OUTCOME_VALUES],
      ["obstacle", TASK_DONE_OBSTACLE_VALUES],
    ] as const) {
      const node = properties[field] as SchemaNode;
      expect(node.type, `${field} must stay a plain string`).toBe("string");
      expect(node.anyOf).toBeUndefined();
      expect(node.const).toBeUndefined();
      expect(node.enum).toBeUndefined();
      for (const value of values) {
        expect(String(node.description), `${field} description must name "${value}"`).toContain(value);
      }
    }
  });

  it("keeps the category vocabulary refused at the naming layer too (no const gate regression)", () => {
    const { tool } = createProductionTaskDoneTool();
    const properties = (tool.parameters as SchemaNode).properties as SchemaNode;
    const array = properties.recommendations as SchemaNode;
    const item = array.items as SchemaNode;
    const category = (item.properties as SchemaNode).category as SchemaNode;

    expect(category.type).toBe("string");
    expect(category.anyOf).toBeUndefined();
    expect(category.const).toBeUndefined();
    expect(category.enum).toBeUndefined();
    for (const value of ["improvement", "feature", "bug", "other"]) {
      expect(String(category.description)).toContain(value);
    }
  });
});