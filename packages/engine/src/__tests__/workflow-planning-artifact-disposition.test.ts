import { describe, expect, it } from "vitest";
import type { TaskDetail } from "@fusion/core";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import { createMockStore, resetExecutorMocks } from "./executor-test-helpers.js";
import { requiredArtifactMissingValue } from "../execution/required-workflow-artifacts.js";

/*
FNXC:WorkflowPlanningArtifactProof 2026-12-19-07:37 (RUFU-651):
DISPOSITION leg of the planning-seam fix. When the graph planning node cannot prove the
specification, its typed `required-artifact-missing:["PROMPT.md"]` failure value drains into
`handleGraphFailure` (the runner maps a failure outcome to the "failed" disposition). This leg
pins what that drain writes TODAY and must keep writing: a durable task error whose diagnostic
names the planning node and the missing artifact, a History line, and NO move into a
complete/Done column. The junction box's body is owned by executor-lifecycle-ownership-ledger —
this test asserts behavior, never the body.
*/

const now = "2026-12-19T00:00:00.000Z";

function task(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "RUFU-651-DISPO",
    title: "Planner graph finishes without writing PROMPT.md",
    description: "Planner sessions complete without producing a spec.",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    autoMerge: true,
    mergeRetries: 0,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  } as TaskDetail;
}

describe("planning-node artifact failure disposition (RUFU-651)", () => {
  it("parks the card failed with a diagnostic that names PROMPT.md, and never moves it to Done", async () => {
    resetExecutorMocks();
    const store = createMockStore();
    // resolveWorkflowIrForTask reads the workflow selection; an absent selection degrades to the
    // default builtin:coding IR, whose `plan` node carries seam "planning".
    (store as any).getTaskWorkflowSelection = () => undefined;
    (store as any).getWorkflowDefinition = async () => undefined;
    const live = task();
    store.getTask.mockResolvedValue(live);
    store.getSettings.mockResolvedValue({
      autoMerge: true,
      maxAutoMergeRetries: 3,
      maxConcurrent: 2,
      maxWorktrees: 4,
      pollIntervalMs: 15000,
    });
    const executor = new TaskExecutor(store, "/tmp/test");

    await (executor as any).handleGraphFailure(live, {
      disposition: "failed",
      outcome: "failure",
      visitedNodeIds: ["start", "plan"],
      context: { "node:plan:value": requiredArtifactMissingValue(["PROMPT.md"]) },
    });

    const after = await store.getTask(live.id);
    expect(after.status).toBe("failed");
    expect(after.error).toContain("plan");
    expect(after.error).toContain("PROMPT.md");
    expect(after.error).toContain("required-artifact-missing");
    // The card is parked in its own lane — never advanced into a complete/Done column.
    expect(after.column).toBe("todo");
    expect(store.moveTask).not.toHaveBeenCalledWith(live.id, "done", expect.anything());
    // The operator reads the cause on the card's History, not only on the error field.
    const logMessages = (store.logEntry as any).mock.calls.map((call: unknown[]) => call[1]);
    expect(logMessages.some((message: unknown) => typeof message === "string" && message.includes("PROMPT.md"))).toBe(true);
  });
});
