/*
FNXC:ReviewEvidenceRetry 2026-12-12-19:30 (RUFU-979, cross-surface invariant):

One card, one answer. RUFU-379 measured four Retry surfaces giving one review-lane card four different
answers in the same hour: the chat tool moved it to the hold lane (wiping both APPROVE rows), the CLI
command moved it the same way, the extension cleared its status while its park survived (RUFU-562
shape), and the board route handed it to the stage planner whose `shouldDiscard` dropped the column's
gate rows. The invariant this file pins: every surface asks the SAME core classifier
(`classifyReviewEvidenceRetry`) and obeys its answer - the classifier is the single authority, and each
surface's behavior must MATCH what it answers, not re-derive a local opinion.

Coverage model (honest about what this file can reach):
- The chat surface (`createTaskRetryTool`) is behaviorally driven here, because it lives in this package.
- The classifier matrix is asserted directly (pure, node-free), so the answer every surface consumes is
  pinned shape by shape.
- The CLI command, the extension tool and the board route are pinned by their own behavioral suites plus
  the structural ratchet `packages/cli/src/__tests__/retry-surface-review-evidence-guard.test.ts`, which
  requires each of them to call this classifier (after the waiver classifier) and never to hand-copy the
  fixed refusal code. This file does not pretend to import those packages (engine must not depend on
  them); the ratchet is the other half of the same invariant.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { classifyReviewEvidenceRetry, REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE } from "@fusion/core";
import { createTaskRetryTool } from "../agent-tools.js";
import { BUILTIN_STEPWISE_FINAL_REVIEW_CODING_WORKFLOW_IR } from "@fusion/core";

const IR = BUILTIN_STEPWISE_FINAL_REVIEW_CODING_WORKFLOW_IR;

function mkTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-379",
    title: "review evidence invariant",
    description: "test",
    column: "in-review",
    status: "failed",
    error: "merge retries exhausted",
    paused: true,
    pausedReason: "in-review-stall-deadlock",
    mergeRetries: 3,
    dependencies: [],
    createdAt: "2026-11-12T01:00:00.000Z",
    updatedAt: "2026-11-12T08:00:00.000Z",
    size: "M",
    subtasks: [],
    log: [],
    tags: [],
    blockedBy: [],
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "plan-review",
        status: "passed",
        verdict: "APPROVE",
        phase: "pre-merge",
        completedAt: "2026-11-12T02:53:19.641Z",
      },
      {
        workflowStepId: "code-review",
        workflowStepName: "code-review",
        status: "passed",
        verdict: "APPROVE",
        phase: "pre-merge",
        completedAt: "2026-11-12T05:10:07.503Z",
      },
    ],
    steps: [{ name: "implemented", status: "done" }],
    branch: "fusion/rufu-379",
    worktree: ".fusion/worktrees/rufu-379",
    ...overrides,
  } as unknown as Task;
}

/** The tool's store double: lifecycle writes are recorded so "zero writes" is measurable. */
function toolStore(task: Task) {
  const writes: Array<{ kind: string; patch?: Partial<Task> }> = [];
  const store = {
    getTask: vi.fn(async () => task),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getSettings: vi.fn(async () => ({ autoMerge: true })),
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      writes.push({ kind: "updateTask", patch });
      Object.assign(task, patch);
      return task;
    }),
    updateTaskAtomic: vi.fn(async (_id: string, updater: (live: Task) => Partial<Task> | null) => {
      const patch = updater(structuredClone(task));
      if (patch) {
        writes.push({ kind: "updateTaskAtomic", patch });
        Object.assign(task, patch);
      }
      return task;
    }),
    moveTask: vi.fn(async (_id: string, column: string) => {
      writes.push({ kind: "moveTask" });
      task.column = column as Task["column"];
      return task;
    }),
    logEntry: vi.fn(async () => {
      writes.push({ kind: "logEntry" });
    }),
    logEntryOnce: vi.fn(async () => true),
  } as unknown as TaskStore;
  return { store, writes };
}

describe("RUFU-979 cross-surface invariant - one classifier, one answer per card", () => {
  describe("the shared classifier answers", () => {
    it("review-evidence-in-place for the liftable RUFU-379 shape", () => {
      const result = classifyReviewEvidenceRetry({ task: mkTask(), ir: IR });
      expect(result.kind).toBe("review-evidence-in-place");
      if (result.kind !== "review-evidence-in-place") return;
      expect(result.preservedApprovals.map((a) => a.workflowStepId)).toEqual(["plan-review", "code-review"]);
    });

    it("review-evidence-held for a park outside the lift allow-list", () => {
      const result = classifyReviewEvidenceRetry({
        task: mkTask({ pausedReason: "merge-publish-hold" as Task["pausedReason"] }),
        ir: IR,
      });
      expect(result.kind).toBe("review-evidence-held");
      if (result.kind !== "review-evidence-held") return;
      expect(result.refusal.code).toBe(REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE);
      // Both surviving authorities named verbatim; Retry is never offered as the fix.
      expect(result.refusal.sentence).toContain("fn_task_bypass_review");
      expect(result.refusal.sentence).toContain("review_gate_bypass");
      expect(result.refusal.sentence).toContain("fresh code review");
    });

    it("not-review-evidence for a failed-only card, a zero-row card, and a non-review lane", () => {
      expect(classifyReviewEvidenceRetry({
        task: mkTask({
          workflowStepResults: [
            { workflowStepId: "code-review", workflowStepName: "code-review", status: "failed", verdict: "REVISE", phase: "pre-merge" },
          ],
        }),
        ir: IR,
      }).kind).toBe("not-review-evidence");
      expect(classifyReviewEvidenceRetry({
        task: mkTask({ workflowStepResults: [] }),
        ir: IR,
      }).kind).toBe("not-review-evidence");
      expect(classifyReviewEvidenceRetry({
        task: mkTask({ column: "todo" }),
        ir: IR,
      }).kind).toBe("not-review-evidence");
    });

    it("never claims a card the stranded-gate classifier owns", () => {
      // Status-null zero-row review cards belong to the stranded-gate arm (RUFU-402), never here.
      const result = classifyReviewEvidenceRetry({
        task: mkTask({ status: null, workflowStepResults: [] }),
        ir: IR,
      });
      expect(result.kind).toBe("not-review-evidence");
    });
  });

  describe("the chat surface obeys the classifier", () => {
    it("clears the liftable shape in place, keeping every approval row", async () => {
      const task = mkTask();
      const seededRows = structuredClone(task.workflowStepResults);
      const { store, writes } = toolStore(task);

      const result = await createTaskRetryTool(store, {}).execute("run", { id: task.id }, undefined as never, undefined as never, undefined as never);

      expect((result as { isError?: boolean }).isError).not.toBe(true);
      expect(writes.some((w) => w.kind === "moveTask")).toBe(false);
      expect(task.column).toBe("in-review");
      expect(task.workflowStepResults).toEqual(seededRows);
      expect(task.status ?? null).toBeNull();
      expect(task.paused).toBeFalsy();
      expect(task.mergeRetries).toBe(0);
    });

    it("refuses the held shape with the fixed code and zero lifecycle writes", async () => {
      const task = mkTask({ pausedReason: "merge-publish-hold" as Task["pausedReason"] });
      const seededRows = structuredClone(task.workflowStepResults);
      const { store, writes } = toolStore(task);

      const result = await createTaskRetryTool(store, {}).execute("run", { id: task.id }, undefined as never, undefined as never, undefined as never);

      expect((result as { isError?: boolean }).isError).toBe(true);
      // The ONLY write on refusal is the bounded narration line - no lifecycle write of any kind.
      expect(writes.every((w) => w.kind === "logEntry" || w.kind === "logEntryOnce")).toBe(true);
      expect(task.column).toBe("in-review");
      expect(task.workflowStepResults).toEqual(seededRows);
      expect(task.status).toBe("failed");
      expect(task.paused).toBeTruthy();
      expect(task.mergeRetries).toBe(3);
      const details = (result as { details?: { refusalCode?: string } }).details;
      expect(details?.refusalCode).toBe(REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE);
    });

    it("leaves a failed-only card to the existing paths: no evidence refusal, no preservation claim", async () => {
      const task = mkTask({
        workflowStepResults: [
          { workflowStepId: "code-review", workflowStepName: "code-review", status: "failed", verdict: "REVISE", phase: "pre-merge" },
        ],
      });
      const { store, writes } = toolStore(task);

      const result = await createTaskRetryTool(store, {}).execute("run", { id: task.id }, undefined as never, undefined as never, undefined as never);

      const details = (result as { details?: Record<string, unknown> }).details;
      expect(details?.refusalCode ?? details?.retryRefusal ?? null).not.toBe(REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE);
      // Whatever the existing ladder did, it never claimed review-evidence preservation for this card.
      expect(details?.reviewEvidencePreserved ?? false).toBe(false);
      expect(writes.some((w) => w.kind === "moveTask" || w.kind === "updateTask" || w.kind === "updateTaskAtomic")).toBe(true);
    });
  });
});