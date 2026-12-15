/*
FNXC:ReviewRecovery 2026-12-15-18:47:
RUFU-1487 symptom verification. Merge 4d7efff3bb kept the upstream FN-9442 test hunks but
declined their source hunks, leaving six deterministic failures in
workflow-graph-optional-step-fix.test.ts and a real behavioral hole: a deterministic
spec-lock failure (PLAN_LOCK_UNAVAILABLE_DIAGNOSTIC) at a Plan Review gate fell into the
replan/budget machinery, and self-healing recovery could send the card back to
implementation. This file re-asserts the restored invariant across every enumerated
surface — not only the reported repro:

  - both node ids (plan-review, custom-plan-review) park with status "failed" and an
    operator-corrective error containing "Correct the review input", resolve false, and
    never call moveTask;
  - the diagnostic is detected in both carriers (the row's `notes` and `output`, and the
    failure feedback);
  - a concurrent approved verdict and a concurrent user pause each make the atomic park
    updater return null and the seam stays silent (no logEntry, resolves false);
  - recovery refuses the same row repeatedly with no sendTaskBackForFix and no moveTask;
  - control: an ordinary Plan Review REVISE failure still takes its existing replan path,
    so the guard never swallows a genuine revision.

Deleting tests, weakening assertions, `.skip`, or quarantine are barred: the original
redness was deterministic, not flaky (Deletion Ratchet standing rule).
*/
import "./executor-test-helpers.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task } from "@fusion/core";

import { TaskExecutor } from "../executor.js";
import { createMockStore, resetExecutorMocks, setMockSettings } from "./executor-test-helpers.js";

const SPEC_LOCK_FEEDBACK = "Plan approved but spec lock unavailable: mission-missing (mission).";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-7066",
    title: "Spec-lock park regression",
    description: "Deterministic spec-lock failure handling",
    column: "in-progress",
    status: null,
    dependencies: [],
    steps: [{ name: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    prompt: "# Task\n## Steps\n### Step 0: Implement\n- [x] done",
    worktree: "/tmp/fusion/fn-7066",
    postReviewFixCount: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  } as Task;
}

describe("RUFU-1487 deterministic spec-lock park regression", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });

  it.each(["plan-review", "custom-plan-review"])("parks a spec-lock failure at %s without backward replan", async (nodeId) => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      workflowStepResults: [{ workflowStepId: nodeId, status: "failed", notes: SPEC_LOCK_FEEDBACK }],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.updateTaskAtomic = vi.fn(async (_id, update) => {
      const patch = update(liveTask);
      return patch ? Object.assign(liveTask, patch) : null;
    });
    setMockSettings(store, { maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      nodeId, stepName: "Plan Review", phase: "pre-merge", status: "failed",
      feedback: SPEC_LOCK_FEEDBACK,
    })).resolves.toBe(false);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(liveTask).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Correct the review input"),
    });
  });

  it("detects the diagnostic carried on the row's output as well as its notes", async () => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      workflowStepResults: [{ workflowStepId: "plan-review", status: "failed", output: SPEC_LOCK_FEEDBACK }],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.updateTaskAtomic = vi.fn(async (_id, update) => {
      const patch = update(liveTask);
      return patch ? Object.assign(liveTask, patch) : null;
    });
    setMockSettings(store, { maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      nodeId: "plan-review", stepName: "Plan Review", phase: "pre-merge", status: "failed",
      feedback: SPEC_LOCK_FEEDBACK,
    })).resolves.toBe(false);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(liveTask).toMatchObject({
      status: "failed",
      error: expect.stringContaining("Correct the review input"),
    });
  });

  it.each(["approval", "pause"])("stays silent when a concurrent %s wins the atomic park", async (race) => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      workflowStepResults: [{ workflowStepId: "plan-review", status: "failed", notes: SPEC_LOCK_FEEDBACK }],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.updateTaskAtomic = vi.fn(async (_id, update) => {
      const current = structuredClone(liveTask);
      if (race === "approval") Object.assign(current.workflowStepResults![0], { status: "passed", verdict: "APPROVE" });
      else current.userPaused = true;
      expect(update(current)).toBeNull();
      return null;
    });
    setMockSettings(store, { maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      nodeId: "plan-review", stepName: "Plan Review", phase: "pre-merge", status: "failed",
      feedback: SPEC_LOCK_FEEDBACK,
    })).resolves.toBe(false);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("self-healing refuses the same spec-lock row repeatedly with no send-back and no move", async () => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      workflowStepResults: [{ workflowStepId: "plan-review", status: "failed", output: SPEC_LOCK_FEEDBACK }],
    });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    for (let n = 0; n < 3; n++) {
      expect(await executor.recoverFailedPreMergeWorkflowStep(liveTask)).toBe(false);
    }

    expect(sendBack).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it("control: an ordinary Plan Review REVISE failure still replans through the existing path", async () => {
    const store = createMockStore();
    const liveTask = task({ column: "in-progress", status: null });
    store.getTask.mockResolvedValue(liveTask);
    setMockSettings(store, { maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback: "Revise the task specification.",
      phase: "pre-merge",
      status: "failed",
      verdict: "REVISE",
      nodeId: "plan-review",
    })).resolves.toBe(true);

    expect(store.moveTask).toHaveBeenCalledWith(liveTask.id, "todo", expect.objectContaining({
      preserveWorktree: true,
      moveSource: "engine",
      lifecycleReason: "plan-review-revise-replan",
      workflowMoveSource: "workflow-remediation",
    }));
    expect(store.updateTask).toHaveBeenCalledWith(liveTask.id, expect.objectContaining({ status: "needs-replan" }), undefined);
  });
});