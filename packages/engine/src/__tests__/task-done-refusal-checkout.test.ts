import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { createTaskDoneTool } from "../executor/create-task-done-tool.js";
import { handleImplicitTaskDoneRefusal } from "../executor/task-done-refusal-handler.js";
import { evaluateTaskDoneRefusal } from "../executor/task-done-refusal.js";

/*
FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
Both exports of this module are pinned, not just the resolver. RUFU-670 moved this site's rebound
through `moveTaskToReboundLane`, and a factory that lists only `resolveReboundColumnFor` makes the
caller die with "No moveTaskToReboundLane export is defined on the mock".

Spreading the real module is NOT enough: the seam resolves its destination through this module's own
internal binding, which a mock of the module's export cannot intercept — the pinned `in-progress`
answer would be bypassed and the seam would ask a half-populated store for a board it cannot read.
So the seam is pinned to the same destination the resolver was always pinned to, and this test keeps
testing what it always tested: that a refused completion preserves the checkout, the steps, and the
retry ladder. What the seam does with a destination — containment, retention, the deduped refusal
line — is owned by review-lane-recovery-keeps-delivery-pending-card.test.ts. In production this hop
is legal anyway: a WIP card steps back to its hold lane, which is exactly the one backward move
containment permits.
*/
vi.mock("../executor/lifecycle-columns.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../executor/lifecycle-columns.js")>()),
  resolveReboundColumnFor: async () => "in-progress",
  moveTaskToReboundLane: async (store: TaskStore, taskId: string, options?: unknown) => {
    await store.moveTask(taskId, "in-progress", options);
    return { reboundColumn: "in-progress", moved: true, column: "in-progress", disposition: "moved" as const };
  },
}));

describe("completion refusal preserves recoverable checkout", () => {
  it.each(["explicit", "implicit"] as const)("preserves checkout and pending work through %s retry exhaustion", async (surface) => {
    const task = {
      id: "FN-9349", column: "in-progress", taskDoneRetryCount: 0,
      worktree: "/repo/.worktrees/repair", branch: "fusion/fn-9349",
      steps: [{ name: "Required evidence", status: "in-progress" }, { name: "Verification", status: "pending" }],
    } as Task;
    const originalSteps = structuredClone(task.steps);
    const store = {
      getTask: vi.fn(async () => task),
      updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
      logEntry: vi.fn(),
      moveTask: vi.fn(async (_id: string, column: string) => { task.column = column; }),
    } as unknown as TaskStore;
    const onDone = vi.fn();
    const deps = {
      store, getRunContextFor: () => undefined, persistTokenUsage: vi.fn(),
      markGraphExecuteSelfRequeued: vi.fn(), deleteActiveSession: vi.fn(), clearTokenUsageBaseline: vi.fn(),
      workflowLifecycleMovesInFlight: new Set<string>(), getTaskCompletionBlocker: async () => undefined,
      evaluateTaskVerdictProviders: async () => ({ ok: true as const }),
      verifyWorktreeInvariants: async () => ({ ok: true as const }),
      evaluateTaskDoneScopeLeak: async () => ({ blocked: false as const }),
      scheduleCompletedTaskWatchdog: vi.fn(), finalizeAcceptedNoOpCompletion: vi.fn(),
    };
    const tool = createTaskDoneTool(deps, task.id, task.worktree!, "", new Map(), onDone);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (surface === "explicit") {
        await tool.execute("done", { summary: "Pending evidence" });
      } else {
        const refusal = evaluateTaskDoneRefusal(task, {}, new Map());
        if (refusal.ok) throw new Error("Expected pending-step refusal");
        await handleImplicitTaskDoneRefusal(deps, task, refusal);
      }
      expect(task.worktree).toBe("/repo/.worktrees/repair");
      expect(task.branch).toBe("fusion/fn-9349");
      expect(task.steps).toEqual(originalSteps);
      expect(task.status).toBe(attempt < 3 ? "queued" : "failed");
      expect(task.taskDoneRetryCount).toBe(Math.min(attempt + 1, 3));
    }
    expect(onDone).not.toHaveBeenCalled();
    expect(store.moveTask).toHaveBeenCalledTimes(3);
    expect(task.error).toContain("bulk-step-completion-without-review");
  });
});
