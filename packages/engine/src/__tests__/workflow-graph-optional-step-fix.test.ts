import "./executor-test-helpers.js";
import {
  ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
  DEFAULT_MAX_POST_REVIEW_FIXES,
  TransitionRejectionError,
} from "@fusion/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@fusion/core";

import { TaskExecutor } from "../executor.js";
import { MAX_RECOVERY_RETRIES } from "../healing/recovery-policy.js";
import { countOptionalStepRevisionAttempts } from "../executor/optional-step-revision.js";
import { MAX_UNCHANGED_PLAN_REVIEW_ROUNDS } from "../plan-review-feedback-history.js";
import { createMockStore, resetExecutorMocks, setMockSettings } from "./executor-test-helpers.js";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-7066",
    title: "Optional step fix",
    description: "Fix optional workflow findings",
    column: "in-progress",
    status: null,
    dependencies: [],
    steps: [
      { name: "Implement", status: "done" },
      { name: "Fix review finding", status: "pending", remediation: { wave: 1, gate: "Code Review", gateStepId: "code-review", detail: "Fix review finding" } },
    ],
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

/*
FNXC:SharedBranchMemberHold 2026-09-09-07:19:
FN-8910 narrowed remediation admission to an operator-authored task-level Off. Project Off
remains a merge-boundary policy, while remediation must reopen every non-user-held task regardless
of shared-branch membership or project setting.
*/
const remediationHoldCases = ["user", "mission", "legacy-stamp", undefined].flatMap((autoMergeProvenance) =>
  [false, true, undefined].flatMap((autoMerge) =>
    [true, false].flatMap((projectAutoMerge) =>
      [
        { label: "shared group", branchContext: { assignmentMode: "shared", groupId: "BG-1" } },
        { label: "shared blank group", branchContext: { assignmentMode: "shared", groupId: "" } },
        { label: "standalone", branchContext: undefined },
      ].map(({ label, branchContext }) => ({
        label,
        autoMerge,
        autoMergeProvenance,
        projectAutoMerge,
        branchContext,
        held: autoMerge === false && autoMergeProvenance === "user",
      })),
    ),
  ),
);

const reviseInfo = {
  stepName: "Code Review",
  feedback: "packages/engine/src/example.ts:1 needs a guard",
  phase: "pre-merge" as const,
  status: "advisory_failure" as const,
  verdict: "REVISE",
};

function workspaceReviseResult(fingerprint: string, output: string, priorAttempts?: NonNullable<Task["workflowStepResults"]>[number]["priorAttempts"]) {
  return {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    status: "advisory_failure" as const,
    verdict: "REVISE" as const,
    output,
    repositoryScopeRevision: 3,
    repositoryReviewOutcomes: [{
      repository: "repo-a",
      status: "REVIEWED" as const,
      verdict: "REVISE" as const,
      fingerprint,
      findings: [{ id: "finding-1", title: "Missing guard", body: "Validate repository scope." }],
      episodeId: "episode-1",
      reviewedAt: "2026-08-21T02:17:00.000Z",
    }],
    priorAttempts,
  };
}

function revisionLog(stepName: string, key: string, attempt: number) {
  return {
    timestamp: new Date().toISOString(),
    action: `Pre-merge optional workflow step requested executor fixes (attempt ${attempt}/2)`,
    outcome: `Step: ${stepName}\nWorkflow revision key: ${key}`,
  };
}

function repeatedPlanReviewResult(attemptCount: number): NonNullable<Task["workflowStepResults"]>[number] {
  const attempt = {
    workflowStepId: "plan-review",
    workflowStepName: "Plan Review",
    phase: "pre-merge" as const,
    status: "failed" as const,
    verdict: "REVISE" as const,
    notes: "same unresolved blocker",
  };
  return {
    ...attempt,
    planReviewAttemptCount: attemptCount,
    priorAttempts: Array.from(
      { length: Math.min(attemptCount - 1, 15) },
      () => ({ ...attempt }),
    ),
  };
}

describe("TaskExecutor pre-merge optional-step fix seam", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });

  it("overlays mock settings without replacing executor defaults", async () => {
    const store = createMockStore();

    setMockSettings(store, { autoMerge: true });

    await expect(store.getSettings()).resolves.toMatchObject({
      autoMerge: true,
      maxConcurrent: 2,
      maxPostReviewFixes: DEFAULT_MAX_POST_REVIEW_FIXES,
      experimentalFeatures: {
        workflowColumns: false,
        workflowGraphExecutor: false,
      },
    });
  });

  it("retries a missing required artifact in place without consuming review revision budget", async () => {
    const store = createMockStore();
    const liveTask = task({ column: "in-progress", recoveryRetryCount: 0, postReviewFixCount: 0 });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 0 });
    store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    const executor = new TaskExecutor(store, "/tmp/test");

    const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback: "PROMPT.md could not be loaded",
      phase: "pre-merge",
      status: "failed",
      failureValue: "required-artifact-missing:PROMPT.md",
      nodeId: "plan-review",
    });

    expect(scheduled).toBe(true);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(liveTask.id, expect.objectContaining({
      status: null,
      recoveryRetryCount: 1,
      nextRecoveryAt: expect.any(String),
    }), undefined);
    for (const [, patch] of store.updateTask.mock.calls) {
      expect((patch as Partial<Task>).postReviewFixCount ?? 0).toBe(0);
    }
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:required-artifact-missing",
      metadata: expect.objectContaining({ artifactKeys: ["PROMPT.md"], action: "retry-in-place", attempt: 1 }),
    }));
  });

  /*
  FNXC:RequiredArtifactRecovery 2026-07-21-17:00:
  Protected lifecycle states suppress missing-artifact replanning. Storage read
  failures instead consume bounded graph-resume retries without being relabeled
  as confirmed absence or terminal task failure.
  */
  it.each([
    { label: "user-paused", patch: { paused: true, userPaused: true } },
    { label: "merged", patch: { column: "in-review", mergeDetails: { mergeConfirmed: true } } },
    { label: "manual-review", patch: { column: "in-review", autoMerge: false } },
  ])("does not replan a $label task when lifecycle state changes before recovery", async ({ patch }) => {
    const store = createMockStore();
    const initial = task({ recoveryRetryCount: 0 });
    const protectedTask = task({ ...patch } as Partial<Task>);
    store.getTask.mockResolvedValueOnce(initial).mockResolvedValue(protectedTask);
    store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    const executor = new TaskExecutor(store, "/tmp/test");

    const scheduled = await (executor as any).requestPreMergeOptionalStepFix(initial.id, initial, {
      stepName: "Plan Review",
      feedback: "PROMPT.md could not be loaded",
      phase: "pre-merge",
      status: "failed",
      failureValue: "required-artifact-missing:PROMPT.md",
      nodeId: "plan-review",
    });

    expect(scheduled).toBe(true);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.recordRunAuditEvent).not.toHaveBeenCalled();
  });

  it("honors a pause that races recovery immediately before the replan move", async () => {
    const store = createMockStore();
    const initial = task({ recoveryRetryCount: 0 });
    const paused = task({ paused: true, userPaused: true });
    store.getTask
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(paused);
    store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    const executor = new TaskExecutor(store, "/tmp/test");

    await (executor as any).requestPreMergeOptionalStepFix(initial.id, initial, {
      stepName: "Plan Review",
      feedback: "PROMPT.md could not be loaded",
      phase: "pre-merge",
      status: "failed",
      failureValue: "required-artifact-missing:PROMPT.md",
      nodeId: "plan-review",
    });

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("holds and retries a graph-entry storage read failure without replanning or failing", async () => {
    const store = createMockStore();
    const liveTask = task({ graphResumeRetryCount: 0 });
    store.getTask.mockResolvedValue(liveTask);
    const executor = new TaskExecutor(store, "/tmp/test");

    await (executor as any).handleGraphFailure(liveTask, {
      disposition: "failed",
      outcome: "failure",
      reason: "workflow-required-artifact-read-failed:PROMPT.md:database unavailable",
      visitedNodeIds: ["workflow-entry-artifact"],
      context: { "node:workflow-entry-artifact:value": "required-artifact-read-failed:PROMPT.md" },
    });

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(liveTask.id, {
      graphResumeRetryCount: 1,
    }, undefined);
    expect(store.updateTask).not.toHaveBeenCalledWith(
      liveTask.id,
      expect.objectContaining({ status: "failed" }),
      undefined,
    );
  });

  it("reseeds the current role when missing-artifact recovery is exhausted", async () => {
    const store = createMockStore();
    const liveTask = task({ recoveryRetryCount: MAX_RECOVERY_RETRIES });
    store.getTask.mockResolvedValue(liveTask);
    store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    const executor = new TaskExecutor(store, "/tmp/test");

    const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Code Review",
      feedback: "PROMPT.md could not be loaded",
      phase: "pre-merge",
      status: "failed",
      failureValue: "required-artifact-missing:PROMPT.md",
      nodeId: "code-review",
    });

    expect(scheduled).toBe(true);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(liveTask.id, expect.objectContaining({
      status: null,
      error: null,
      recoveryRetryCount: null,
    }), undefined);
    expect(store.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:required-artifact-missing",
      metadata: expect.objectContaining({ action: "reseed-in-place" }),
    }));
  });

  it("sends Code Review, Browser Verification, and gate-promoted pre-merge revisions back for remediation", async () => {
    const cases = [
      { stepName: "Code Review", status: "advisory_failure" as const, feedback: "review finding" },
      { stepName: "Browser Verification", status: "advisory_failure" as const, feedback: "browser finding" },
      { stepName: "Code Review", status: "failed" as const, feedback: "gate-promoted finding" },
    ];

    for (const testCase of cases) {
      const store = createMockStore();
      const liveTask = task({ postReviewFixCount: 0, worktree: "/tmp/fusion/fn-7066" });
      store.getTask.mockResolvedValue(liveTask);
      store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3 });
      const executor = new TaskExecutor(store, "/tmp/test");
      const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

      const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
        ...reviseInfo,
        stepName: testCase.stepName,
        status: testCase.status,
        feedback: testCase.feedback,
      });

      expect(scheduled).toBe(true);
      expect(sendBack).toHaveBeenCalledWith(
        liveTask,
        "/tmp/fusion/fn-7066",
        testCase.feedback,
        testCase.stepName,
        expect.stringContaining("requested revision"),
        true,
        false,
        { attempt: 1, max: 3 },
        undefined,
        true,
        "reopen-trailing",
      );
    }
  });

  it("does not bounce post-merge, fast-mode skipped, approved, or non-revision optional outcomes", async () => {
    const cases = [
      { phase: "post-merge" as const, status: "advisory_failure" as const, verdict: "REVISE" },
      { phase: "pre-merge" as const, status: "passed" as const, verdict: "APPROVE" },
      { phase: "pre-merge" as const, status: "passed" as const, verdict: "workflow-step-skipped" },
      { phase: "pre-merge" as const, status: "advisory_failure" as const, verdict: "APPROVE_WITH_NOTES" },
    ];

    for (const testCase of cases) {
      const store = createMockStore();
      const liveTask = task({ postReviewFixCount: 0 });
      store.getTask.mockResolvedValue(liveTask);
      store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3 });
      const executor = new TaskExecutor(store, "/tmp/test");
      const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

      const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
        ...reviseInfo,
        ...testCase,
      });

      expect(scheduled).toBe(false);
      expect(sendBack).not.toHaveBeenCalled();
      expect(store.updateTask).not.toHaveBeenCalledWith(liveTask.id, expect.objectContaining({ postReviewFixCount: expect.any(Number) }), undefined);
    }
  });

  it("consumes budget before sending the task back for optional-step remediation", async () => {
    const store = createMockStore();
    const liveTask = task({ postReviewFixCount: 0 });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 2 });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, reviseInfo);

    expect(scheduled).toBe(true);
    expect(store.updateTask).toHaveBeenCalledWith("FN-7066", { postReviewFixCount: 1 }, undefined);
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-7066",
      expect.stringContaining("attempt 1/2"),
      expect.stringContaining("packages/engine/src/example.ts:1 needs a guard"),
      undefined,
    );
    expect(sendBack).toHaveBeenCalledWith(
      liveTask,
      "/tmp/fusion/fn-7066",
      "packages/engine/src/example.ts:1 needs a guard",
      "Code Review",
      expect.stringContaining("requested revision"),
      true,
      false,
      { attempt: 1, max: 2 },
      undefined,
      true,
      "reopen-trailing",
    );
    expect(store.updateTask.mock.invocationCallOrder[0]).toBeLessThan(sendBack.mock.invocationCallOrder[0]);
  });

  it("routes Plan Review failures to triage replan instead of executor remediation", async () => {
    const store = createMockStore();
    const liveTask = task({ postReviewFixCount: 0, column: "in-progress", status: null });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");
    (executor as any).markPausedAborted(liveTask.id);
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback: "PROMPT.md is missing the new workflow-order requirement",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE",
      nodeId: "plan-review",
    });

    expect(scheduled).toBe(true);
    expect(sendBack).not.toHaveBeenCalled();
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-7066",
      "AI spec revision requested",
      expect.stringContaining("PROMPT.md is missing the new workflow-order requirement"),
      undefined,
    );
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-7066",
      /*
      FNXC:WorkflowResolvedColumns 2026-07-31-02:00:
      The message INTERPOLATES the resolved column (executor.ts:5366 uses `${replanColumn}`), so a
      hard-coded id here re-pins a column name inside prose every time the vocabulary moves. Matching
      the shape plus the attempt counter keeps what this case owns — that a Plan Review failure logs a
      replan with the right attempt/budget — while the destination column stays pinned by the
      `moveTask` assertion in this same test.
      */
      expect.stringMatching(/^Plan Review requested a plan revision — replanning in '\S+' \(attempt 1\/unbounded \(absolute cap 8\)\)$/),
      expect.stringContaining("PROMPT.md is missing the new workflow-order requirement"),
      undefined,
    );
    // Resolved rebound column for the default lineage — see the note above.
    expect(store.moveTask).toHaveBeenCalledWith("FN-7066", "todo", expect.objectContaining({
      preserveWorktree: true,
      moveSource: "engine",
      lifecycleReason: "plan-review-revise-replan",
      workflowMoveSource: "workflow-remediation",
    }));
    expect(store.updateTask).toHaveBeenCalledWith("FN-7066", { postReviewFixCount: 1 }, undefined);
    expect(store.updateTask).toHaveBeenCalledWith("FN-7066", {
      status: "needs-replan",
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      graphResumeRetryCount: 0,
    }, undefined);
    expect((executor as any).pausedAborted.has("FN-7066")).toBe(false);
  });

  /*
  FNXC:SpecReviseClaimability 2026-12-15-18:45 (RUFU-1274):
  K2's measured sub-path: the seam used to write `moved to '<column>'` BEFORE the move ran and ignore
  what the move achieved (measured on the stash board: log claimed "moved to 'triage'", column was
  still 'todo'). The round must still bill (so the absolute cap of 8 stays reachable), no produced
  line may claim a move it did not perform, and a refused move yields exactly one NAMED measured line
  that carries neither counter marker.
  */
  it("measures a refused replan move and names it instead of claiming a completed move", async () => {
    const store = createMockStore();
    const liveTask = task({ postReviewFixCount: 0, column: "in-progress", status: null });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3 });
    store.moveTask.mockRejectedValue(new TransitionRejectionError(
      {
        code: "capacity-exhausted",
        messageKey: "transition.rejected.capacityExhausted",
        retryable: true,
        detail: "Column 'todo' is at capacity (5/5)",
        capacity: { column: "todo", occupants: 5, limit: 5 },
      },
      "Cannot move FN-7066 to 'todo': Column 'todo' is at capacity (5/5)",
    ));
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback: "tighten the acceptance criteria",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE" as const,
      nodeId: "plan-review",
    })).resolves.toBe(true);

    // The round still bills: exactly one attempt marker, so the ceiling keeps advancing.
    const markerCalls = store.logEntry.mock.calls.filter(
      ([, action]) => typeof action === "string" && /attempt \d+\//.test(action),
    );
    expect(markerCalls).toHaveLength(1);
    // No produced line may claim a completed move it did not perform.
    for (const [, action] of store.logEntry.mock.calls) {
      expect(String(action)).not.toContain("moved to");
    }
    // Exactly one named measured line states the resolved lane and the measured column.
    const namedLines = store.logEntry.mock.calls.filter(
      ([, action]) => typeof action === "string" && action.includes("did not reach planning lane"),
    );
    expect(namedLines).toHaveLength(1);
    expect(String(namedLines[0][1])).toContain("'todo'");
    expect(String(namedLines[0][1])).toContain("'in-progress'");
    // The named line carries neither counter marker, so it cannot double-charge either ledger.
    expect(String(namedLines[0][2] ?? "")).not.toMatch(/attempt \d+\//);
    expect(String(namedLines[0][2] ?? "")).not.toContain("Workflow revision key:");
    expect(String(namedLines[0][1])).not.toMatch(/attempt \d+\//);
    // Counter authority: the real counter over the produced lines sees exactly ONE round.
    expect(revisionLedgerCount([], store.logEntry.mock.calls)).toBe(1);
    // The round still terminates in the needs-replan state for the claimants that can see it.
    expect(store.updateTask).toHaveBeenCalledWith("FN-7066", {
      status: "needs-replan",
      error: null,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      graphResumeRetryCount: 0,
    }, undefined);
  });

  it("replans a standalone Plan Review REVISE with the default project-Off settings", async () => {
    const store = createMockStore();
    const liveTask = task({ column: "in-progress", status: null });
    store.getTask.mockResolvedValue(liveTask);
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

  /*
  FNXC:LifecycleContainment 2026-09-02-23:05:
  RUFU-178 Step-3 probe: after the FN-9243 re-seed re-runs Plan Review on a card that never left
  the review lane, a REVISE verdict must still take this seam and be CONTAINED in place — the seam
  reports "scheduled" (so the graph run does not hard-fail), while `moveTaskToReplanColumn` refuses
  the review→planning backward move and no `needs-replan` status is written behind the refusal.
  The archived-carrier wedge would otherwise become a replan-strand loop the moment the reviewer
  rejected the re-run plan.
  */
  it("contains a Plan Review REVISE raised on a review-lane card instead of replanning backward", async () => {
    const store = createMockStore();
    const liveTask = task({ column: "in-review", status: null });
    store.getTask.mockResolvedValue(liveTask);
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback: "Revise the task specification.",
      phase: "pre-merge",
      status: "failed",
      verdict: "REVISE",
      nodeId: "plan-review",
    })).resolves.toBe(true);

    expect(store.moveTask).not.toHaveBeenCalled();
    for (const [, patch] of store.updateTask.mock.calls) {
      expect((patch as Partial<Task>).status).not.toBe("needs-replan");
    }
    expect(store.logEntry).toHaveBeenCalledWith(
      liveTask.id,
      expect.stringContaining("contained in place"),
    );
  });
  it.each(remediationHoldCases)("applies the remediation hold only for user Off: $label", async ({
    autoMerge,
    autoMergeProvenance,
    projectAutoMerge,
    branchContext,
    held,
  }) => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-progress",
      status: null,
      autoMerge,
      autoMergeProvenance,
      branchContext,
    });
    store.getTask.mockResolvedValue(liveTask);
    setMockSettings(store, { autoMerge: projectAutoMerge });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback: "Revise the task specification.",
      phase: "pre-merge",
      status: "failed",
      verdict: "REVISE",
      nodeId: "plan-review",
    })).resolves.toBe(!held);

    if (held) {
      expect(store.moveTask).not.toHaveBeenCalled();
      expect(store.updateTask).not.toHaveBeenCalled();
      expect(store.logEntry).toHaveBeenCalledWith(
        liveTask.id,
        expect.stringContaining("operator task hold"),
        expect.stringContaining("operator-authored task-level auto-merge Off"),
        undefined,
      );
    } else {
      expect(store.moveTask).toHaveBeenCalledOnce();
    }
  });

  it("does not hard-cancel the graph that performs its own Plan Review replan move", async () => {
    const store = createMockStore();
    const liveTask = task({ postReviewFixCount: 0, column: "in-progress", status: null });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");
    const abortSpy = vi
      .spyOn(executor as any, "awaitAbortInFlightTaskWork")
      .mockResolvedValue(undefined);
    store.moveTask.mockImplementation(async (_taskId: string, column: string) => {
      await (store as any)._triggerAsync("task:moved", {
        task: { ...liveTask, column },
        from: "in-progress",
        to: column,
        source: "engine",
      });
      return { ...liveTask, column };
    });

    (executor as any).graphRouting.add(liveTask.id);
    try {
      await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
        stepName: "Plan Review",
        feedback: "PROMPT.md needs a revision",
        phase: "pre-merge" as const,
        status: "failed" as const,
        verdict: "REVISE",
        nodeId: "plan-review",
      });

      expect(store.moveTask).toHaveBeenCalledWith(liveTask.id, "todo", expect.objectContaining({
        preserveWorktree: true,
        moveSource: "engine",
        lifecycleReason: "plan-review-revise-replan",
        workflowMoveSource: "workflow-remediation",
      }));
      expect(abortSpy).not.toHaveBeenCalled();
      expect((executor as any).pausedAborted.has(liveTask.id)).toBe(false);
    } finally {
      (executor as any).graphRouting.delete(liveTask.id);
    }
  });

  it("honors Plan Review workflow-setting caps before automatic replan", async () => {
    const zeroStore = createMockStore();
    const zeroTask = task({ postReviewFixCount: 0, column: "in-progress" });
    zeroStore.getTask.mockResolvedValue(zeroTask);
    zeroStore.getSettings.mockResolvedValue({ maxPostReviewFixes: 9, planReviewMaxRevisions: 0 });
    const zeroExecutor = new TaskExecutor(zeroStore, "/tmp/test");

    await expect((zeroExecutor as any).requestPreMergeOptionalStepFix(zeroTask.id, zeroTask, {
      stepName: "Plan Review",
      feedback: "needs spec edits",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE",
      nodeId: "plan-review",
      maxRevisions: "unbounded",
    })).resolves.toBe(true);
    expect(zeroStore.moveTask).not.toHaveBeenCalled();
    expect(zeroStore.updateTask).not.toHaveBeenCalledWith("FN-7066", { postReviewFixCount: 1 }, undefined);
    expect(zeroStore.updateTask).toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );

    const cappedStore = createMockStore();
    const exhaustedTask = task({
      postReviewFixCount: 20,
      column: "in-progress",
      // The rendered/audit window is capped at 15, but the persisted scalar
      // must still exhaust a valid finite budget above that cap.
      workflowStepResults: [repeatedPlanReviewResult(21)],
    });
    cappedStore.getTask.mockResolvedValue(exhaustedTask);
    cappedStore.getSettings.mockResolvedValue({ maxPostReviewFixes: 9, planReviewMaxRevisions: 20 });
    const cappedExecutor = new TaskExecutor(cappedStore, "/tmp/test");

    await expect((cappedExecutor as any).requestPreMergeOptionalStepFix(exhaustedTask.id, exhaustedTask, {
      stepName: "Plan Review",
      feedback: "needs spec edits",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE",
      nodeId: "plan-review",
      maxRevisions: "unbounded",
      /*
      FNXC:PlanReviewReplanCap 2026-07-19-2d:10 (U3 / SHIP):
      Cap-exhausted now returns TRUE, and true means "handled" — not "replanned". U3 re-owned the
      cap park from the deleted triage gate, so instead of silently leaving the task in place
      (the old `false`) the seam parks it awaiting-approval for a human. Asserting the park rather
      than the bare boolean is what makes this test state the contract: the replan did NOT happen,
      AND the task is now visibly waiting on a person.
      */
    })).resolves.toBe(true);
    expect(cappedStore.moveTask).not.toHaveBeenCalled();
    expect(cappedStore.updateTask).toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );
  });

  /*
   * FN-7561: the unbounded Plan Review replan default must still stop at a finite
   * safety ceiling. Below the cap it keeps replanning; at the cap it halts with a
   * loud log entry and leaves the task for a human instead of looping forever
   * (FN-7525 ran 13+ attempts overnight with no operator visibility).
   */
  it("keeps replanning an unbounded Plan Review loop just below the safety cap", async () => {
    const store = createMockStore();
    const belowCap = ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS - 1;
    const belowLog = Array.from({ length: belowCap }, (_, i) => revisionLog("Plan Review", "plan-review", i + 1));
    const loopingTask = task({
      postReviewFixCount: belowCap,
      column: "in-progress",
      log: belowLog,
      workflowStepResults: [repeatedPlanReviewResult(ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS)],
    });
    store.getTask.mockResolvedValue(loopingTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 }); // no planReviewMaxRevisions → unbounded
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(loopingTask.id, loopingTask, {
      stepName: "Plan Review",
      feedback: "one more disagreement",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE",
      nodeId: "plan-review",
      maxRevisions: "unbounded",
    })).resolves.toBe(true);

    // Resolved rebound column for the default lineage — see the note above.
    expect(store.moveTask).toHaveBeenCalledWith("FN-7066", "todo", expect.objectContaining({
      preserveWorktree: true,
      moveSource: "engine",
      lifecycleReason: "plan-review-revise-replan",
      workflowMoveSource: "workflow-remediation",
    }));
    expect(store.logEntry).toHaveBeenCalledWith(
      "FN-7066",
      // Same interpolated-column reason as above; the attempt counter is what matters here.
      expect.stringMatching(/^Plan Review requested a plan revision — replanning in '\S+' \(attempt 8\/unbounded \(absolute cap 8\)\)$/),
      expect.anything(),
      undefined,
    );
  });

  it("halts the unbounded Plan Review replan loop at the safety cap and leaves the task for a human", async () => {
    const store = createMockStore();
    const cappedLog = Array.from({ length: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS }, (_, i) => revisionLog("Plan Review", "plan-review", i + 1));
    const loopingTask = task({
      postReviewFixCount: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
      column: "in-progress",
      log: cappedLog,
      workflowStepResults: [repeatedPlanReviewResult(ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS + 1)],
    });
    store.getTask.mockResolvedValue(loopingTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 }); // unbounded default
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(loopingTask.id, loopingTask, {
      stepName: "Plan Review",
      feedback: "still disagreeing after fifteen tries",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE",
      nodeId: "plan-review",
      maxRevisions: "unbounded",
      /*
      FNXC:PlanReviewReplanCap 2026-07-19-2d:10 (U3 / SHIP):
      Same U3 contract change as the finite-cap case above: the unbounded-default safety ceiling
      parks awaiting-approval instead of leaving the task in place, so the seam reports handled.
      The halt log moved with it — the escalation message names the cap and carries the reviewer's
      last feedback, which is the operator-visible half of "leaves the task for a human".
      */
    })).resolves.toBe(true);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );
  });

  /*
  FNXC:PlanReviewReplan 2026-08-10-18:32:
  `planReviewReplanCap` is operator-facing — declared, validated, documented and editable in the
  Workflow Editor — and until now NOTHING read it: lowering the cap changed nothing. The unbounded
  backstop was `PLAN_REVIEW_FEEDBACK_HISTORY_LIMIT`, a bound on how much reviewer PROSE is replayed
  into the next planning prompt, so trimming prompt history would silently have tightened a safety
  ceiling. These pin the setting as the live backstop, and `0` as "park on the first REVISE".
  */
  it("honors a lowered planReviewReplanCap as the unbounded-default backstop", async () => {
    const store = createMockStore();
    const loopingTask = task({
      postReviewFixCount: 3,
      column: "in-progress",
      log: Array.from({ length: 3 }, (_, i) => revisionLog("Plan Review", "plan-review", i + 1)),
      workflowStepResults: [repeatedPlanReviewResult(4)],
    });
    store.getTask.mockResolvedValue(loopingTask);
    // Unbounded revision budget, but the operator lowered the replan backstop to 3.
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9, planReviewReplanCap: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(loopingTask.id, loopingTask, {
      stepName: "Plan Review",
      feedback: "still disagreeing",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE",
      nodeId: "plan-review",
      maxRevisions: "unbounded",
    })).resolves.toBe(true);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );
  });

  it("treats planReviewReplanCap 0 as park-on-first-REVISE", async () => {
    const store = createMockStore();
    const freshTask = task({ column: "in-progress", workflowStepResults: [repeatedPlanReviewResult(1)] });
    store.getTask.mockResolvedValue(freshTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9, planReviewReplanCap: 0 });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(freshTask.id, freshTask, {
      stepName: "Plan Review",
      feedback: "first revise",
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: "REVISE",
      nodeId: "plan-review",
      maxRevisions: "unbounded",
    })).resolves.toBe(true);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );
  });

  it.each(["plan-review", "custom-plan-review"])("keeps deterministic spec-lock failure at %s in review without backward replan", async (nodeId) => {
    const store = createMockStore();
    const liveTask = task({ column: "in-review", workflowStepResults: [{ workflowStepId: nodeId, status: "failed", notes: "Plan approved but spec lock unavailable: mission-missing (mission)." }] });
    store.getTask.mockResolvedValue(liveTask);
    store.updateTaskAtomic = vi.fn(async (_id, update) => { const patch = update(liveTask); return patch ? Object.assign(liveTask, patch) : null; });
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");
    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      nodeId, stepName: "Plan Review", phase: "pre-merge", status: "failed",
      feedback: "Plan approved but spec lock unavailable: mission-missing (mission).",
    })).resolves.toBe(false);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(liveTask).toMatchObject({
      status: "failed", error: expect.stringContaining("Correct the review input"),
    });
  });

  it("self-healing never sends deterministic plan-lock failures back to implementation", async () => {
    const store = createMockStore();
    const liveTask = task({ column: "in-review", workflowStepResults: [{ workflowStepId: "plan-review", status: "failed", output: "Plan approved but spec lock unavailable: mission-missing (mission)." }] });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);
    for (let n = 0; n < 3; n++) expect(await executor.recoverFailedPreMergeWorkflowStep(liveTask)).toBe(false);
    expect(sendBack).not.toHaveBeenCalled();
    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it.each(["approval", "pause"])("does not overwrite a concurrent %s while parking a parser failure", async (race) => {
    const store = createMockStore();
    const liveTask = task({ column: "in-review", workflowStepResults: [{ workflowStepId: "plan-review", status: "failed", notes: "Plan approved but spec lock unavailable: mission-missing (mission)." }] });
    store.getTask.mockResolvedValue(liveTask);
    store.updateTaskAtomic = vi.fn(async (_id, update) => {
      const current = structuredClone(liveTask);
      if (race === "approval") Object.assign(current.workflowStepResults![0], { status: "passed", verdict: "APPROVE" });
      else current.userPaused = true;
      expect(update(current)).toBeNull();
      return null;
    });
    const executor = new TaskExecutor(store, "/tmp/test");
    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      nodeId: "plan-review", stepName: "Plan Review", phase: "pre-merge", status: "failed",
      feedback: liveTask.workflowStepResults![0].notes,
    })).resolves.toBe(false);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("does not replan a malformed (advisory_failure, no verdict) Plan Review result", async () => {
    // FN-7561 invariant: a malformed reviewer response (no parseable verdict) is an
    // infra/formatting failure, not a plan defect, and must never bounce the task to triage.
    const store = createMockStore();
    const liveTask = task({ column: "in-progress" });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback: "unparseable reviewer output",
      phase: "pre-merge" as const,
      status: "advisory_failure" as const,
      verdict: undefined,
      nodeId: "plan-review",
    })).resolves.toBe(false);

    expect(store.moveTask).not.toHaveBeenCalled();
  });

  it.each([
    { label: "rate limited provider", feedback: "429 Too Many Requests", failureValue: undefined },
    { label: "model fallback exhaustion", feedback: "Unable to select a usable model after 2 attempts", failureValue: undefined },
    { label: "operator-actionable model access", feedback: "403 forbidden: insufficient permissions for this model", failureValue: undefined },
    { label: "network transport", feedback: "ECONNRESET while contacting reviewer", failureValue: undefined },
    { label: "websocket transport", feedback: "WebSocket closed 1006", failureValue: undefined },
    { label: "abort diagnostic", feedback: "request was aborted", failureValue: undefined },
    { label: "raw exception", feedback: "(no feedback captured)", failureValue: "exception" },
    { label: "raw abort", feedback: "(no feedback captured)", failureValue: "aborted" },
  ])("keeps a $label Plan Review failure in place without replanning", async ({ feedback, failureValue }) => {
    const store = createMockStore();
    const liveTask = task({ column: "in-progress", status: null });
    store.getTask.mockResolvedValue(liveTask);
    const executor = new TaskExecutor(store, "/tmp/test");

    const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      stepName: "Plan Review",
      feedback,
      phase: "pre-merge" as const,
      status: "failed" as const,
      verdict: undefined,
      failureValue,
      nodeId: "plan-review",
    });

    expect(scheduled).toBe(false);
    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalledWith(liveTask.id, expect.objectContaining({ status: "needs-replan" }), undefined);
    expect(store.logEntry).toHaveBeenCalledWith(
      liveTask.id,
      "Plan Review provider failure — task kept in place",
      expect.stringContaining(liveTask.column),
      undefined,
    );
  });

  it("clears stale pause-abort provenance silently before a fresh unpaused execution dispatch", async () => {
    const store = createMockStore();
    const liveTask = task({ column: "todo", paused: false, userPaused: false });
    store.getSettings.mockResolvedValue({ globalPause: false });
    const executor = new TaskExecutor(store, "/tmp/test");
    (executor as any).markPausedAborted(liveTask.id);

    await (executor as any).clearStalePauseAbortBeforeDispatch(liveTask);

    expect((executor as any).pausedAborted.has("FN-7066")).toBe(false);
    /*
     * FNXC:WorkflowLifecycle 2026-07-07-08:35:
     * FN-7335 wired a best-effort "Pause abort marked: provenance=… source=…" breadcrumb into markPausedAborted() itself (via safeLogEntry), so the setup markPausedAborted() call above now produces one store.logEntry. clearStalePauseAbortBeforeDispatch() must still clear SILENTLY: it logs via executorLog only and must NOT emit its own store.logEntry (the marker is volatile engine state, not a task event). Assert no "cleared stale pause-abort marker" log reached the store.
     */
    expect(
      store.logEntry.mock.calls.some(([, message]: [string, string]) =>
        /cleared stale pause-abort marker/i.test(message),
      ),
    ).toBe(false);
  });

  it("clears pause-abort provenance for manual retry", () => {
    const store = createMockStore();
    const executor = new TaskExecutor(store, "/tmp/test");
    (executor as any).markPausedAborted("FN-7066");

    executor.clearPauseAbortStateForManualRetry("FN-7066");

    expect((executor as any).pausedAborted.has("FN-7066")).toBe(false);
  });

  it("preserves pause-abort provenance while the task or engine is actually paused", async () => {
    for (const { taskPatch, settings } of [
      { taskPatch: { paused: true }, settings: { globalPause: false } },
      { taskPatch: { userPaused: true }, settings: { globalPause: false } },
      { taskPatch: { paused: false, userPaused: false }, settings: { globalPause: true } },
    ]) {
      const store = createMockStore();
      const liveTask = task({ column: "todo", ...taskPatch });
      store.getSettings.mockResolvedValue(settings);
      const executor = new TaskExecutor(store, "/tmp/test");
      (executor as any).markPausedAborted(liveTask.id);

      await (executor as any).clearStalePauseAbortBeforeDispatch(liveTask);

      expect((executor as any).pausedAborted.has("FN-7066")).toBe(true);
      expect(store.logEntry).not.toHaveBeenCalledWith(
        "FN-7066",
        "Cleared stale pause-abort marker before unpaused execution dispatch",
        undefined,
        undefined,
      );
    }
  });

  /*
  FNXC:WorkflowOptionalStepCycle 2026-07-31-02:10:
  The generic optional-gate budget is `DEFAULT_MAX_POST_REVIEW_FIXES`, raised 3 -> 10
  (builtin-workflow-settings.ts:555). Driven off the imported constant rather than a re-inlined
  number, because that constant exists precisely BECAUSE the declaration default and two inline
  literal 3s had already drifted apart once — a third copy here would be the same mistake.
  */
  it("uses the default post-review-fix budget for repeated fix passes and then declines when exhausted", async () => {
    const sendBackCalls: number[] = [];
    const BUDGET = Math.min(DEFAULT_MAX_POST_REVIEW_FIXES, ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS);

    for (const count of [BUDGET - 3, BUDGET - 2, BUDGET - 1, BUDGET]) {
      const store = createMockStore();
      const liveTask = task({
        postReviewFixCount: count,
        log: Array.from({ length: count }, (_, index) => revisionLog("Code Review", "code review", index + 1)),
      });
      store.getTask.mockResolvedValue(liveTask);
      store.getSettings.mockResolvedValue({});
      const executor = new TaskExecutor(store, "/tmp/test");
      const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockImplementation(async () => {
        sendBackCalls.push(count);
      });

      const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, reviseInfo);

      if (count < BUDGET) {
        expect(scheduled).toBe(true);
        expect(store.updateTask).toHaveBeenCalledWith("FN-7066", { postReviewFixCount: count + 1 }, undefined);
        expect(store.logEntry).toHaveBeenCalledWith(
          "FN-7066",
          expect.stringContaining(`attempt ${count + 1}/${BUDGET}`),
          expect.any(String),
          undefined,
        );
        expect(sendBack).toHaveBeenCalledOnce();
      } else {
        expect(scheduled).toBe(false);
        expect(store.updateTask).not.toHaveBeenCalledWith("FN-7066", expect.objectContaining({ postReviewFixCount: BUDGET + 1 }), undefined);
        expect(sendBack).not.toHaveBeenCalled();
      }
    }

    // The three passes below the cap are scheduled; the pass AT the cap declines.
    expect(sendBackCalls).toEqual([BUDGET - 3, BUDGET - 2, BUDGET - 1]);
  });

  it("returns a finding-less graph-owned Code Review REVISE to execution with a deterministic Fix step", async () => {
    const store = createMockStore();
    const liveTask = task({
      postReviewFixCount: 0,
      log: [],
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        verdict: "REVISE",
        output: reviseInfo.feedback,
        completedAt: new Date().toISOString(),
      }],
    });
    store.getTask.mockResolvedValue(liveTask);
    setMockSettings(store, { maxPostReviewFixes: 3 });
    (store as any).updateTaskAtomic = vi.fn(async (_id: string, callback: (current: Task) => Partial<Task> | null) => {
      const patch = callback(liveTask);
      if (patch) Object.assign(liveTask, patch);
      return liveTask;
    });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      ...reviseInfo,
      nodeId: "code-review",
    })).resolves.toBe(true);

    expect(sendBack).toHaveBeenCalledOnce();
    expect(liveTask.steps).toContainEqual(expect.objectContaining({
      remediation: expect.objectContaining({ findingId: "missing-code-review-fix-steps" }),
    }));
    expect(liveTask).not.toHaveProperty("awaitingApprovalReason");
  });

  it("recovers a standalone failed Code Review with the default project-Off settings", async () => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        output: "Fix the review finding.",
      }],
    });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect(executor.recoverFailedPreMergeWorkflowStep(liveTask)).resolves.toBe(true);

    expect(sendBack).toHaveBeenCalledOnce();
    expect(store.logEntry).not.toHaveBeenCalledWith(
      liveTask.id,
      expect.stringContaining("recovery not scheduled — revision budget"),
      expect.anything(),
      undefined,
    );
  });

  it.each(remediationHoldCases)("recovers failed review steps unless user Off holds remediation: $label", async ({
    autoMerge,
    autoMergeProvenance,
    projectAutoMerge,
    branchContext,
    held,
  }) => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      autoMerge,
      autoMergeProvenance,
      branchContext,
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        output: "Fix the review finding.",
      }],
    });
    setMockSettings(store, { autoMerge: projectAutoMerge });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect(executor.recoverFailedPreMergeWorkflowStep(liveTask)).resolves.toBe(!held);

    if (held) expect(sendBack).not.toHaveBeenCalled();
    else expect(sendBack).toHaveBeenCalledOnce();
  });

  it("keeps the retry presentation aligned with the next attempt during failed-step recovery", async () => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      log: Array.from({ length: 3 }, (_, index) => revisionLog("Code Review", "code-review", index + 1)),
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        output: "Fix the review finding.",
        completedAt: new Date().toISOString(),
      }],
    });
    setMockSettings(store, { maxPostReviewFixes: 3, codeReviewMaxRevisions: "unbounded" });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect(executor.recoverFailedPreMergeWorkflowStep(liveTask)).resolves.toBe(true);

    expect(sendBack).toHaveBeenCalledWith(
      liveTask,
      liveTask.worktree,
      "Fix the review finding.",
      "Code Review",
      expect.any(String),
      true,
      false,
      { attempt: 4, max: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS },
      undefined,
      true,
      "reopen-trailing",
      expect.objectContaining({ revisionKey: "code-review", maxRevisions: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS }),
    );
  });

  /*
  FNXC:ReviewSeverityGate 2026-08-10-17:33:
  Self-healing recovery must forward the PERSISTED structured findings, not just the prose `output`.
  Without this the implementer sees an undifferentiated blob on a restart-recovered bounce and cannot
  tell a P0 from an optional note — the exact ambiguity that turned single REVISE verdicts into
  multi-round negotiations.
  */
  it("forwards persisted review findings into failed-step recovery remediation", async () => {
    const store = createMockStore();
    const findings = [
      { id: "f-blocking", title: "guard missing", body: "null deref", severity: "critical" as const },
      { id: "f-advisory", title: "naming", body: "minor", severity: "low" as const },
    ];
    const liveTask = task({
      column: "in-review",
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        output: "Fix the review finding.",
        findings,
        completedAt: new Date().toISOString(),
      }],
    });
    setMockSettings(store, { maxPostReviewFixes: 3 });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect(executor.recoverFailedPreMergeWorkflowStep(liveTask)).resolves.toBe(true);

    expect(sendBack).toHaveBeenCalledWith(
      liveTask,
      liveTask.worktree,
      "Fix the review finding.",
      "Code Review",
      expect.any(String),
      true,
      false,
      expect.anything(),
      findings,
      true,
      "reopen-trailing",
      /*
      FNXC:ReviewRecovery 2026-12-15-18:47:
      RUFU-1487 re-point: the fenced reopen-options argument (expectedReviewEpisodeIdentity /
      revisionKey) was added to this call by FN-315 (571ab66ac5) after this test was written
      (963dba6f80), so the 11-argument expectation went stale. The behavioral claim is unchanged:
      the PERSISTED structured findings must reach the implementer at the findings position.
      */
      expect.objectContaining({ revisionKey: "code-review", maxRevisions: 3 }),
    );
  });

  /*
   * FNXC:WorkflowRevisionBudget 2026-07-22-18:30:
   * Self-healing calls the failed-step recovery seam directly. It must not
   * bypass an operator's finite Code Review cap merely because the candidate
   * filter was skipped or raced; unlimited remains eligible by default.
   */
  it.each([
    { label: "zero automatic remediations", codeReviewMaxRevisions: 0, attempts: 0 },
    { label: "an exhausted finite cap", codeReviewMaxRevisions: 2, attempts: 2 },
  ])("does not recover Code Review after $label", async ({ codeReviewMaxRevisions, attempts }) => {
    const store = createMockStore();
    const liveTask = task({
      column: "in-review",
      log: Array.from({ length: attempts }, (_, index) => revisionLog("Code Review", "code-review", index + 1)),
      workflowStepResults: [{
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        phase: "pre-merge",
        status: "failed",
        output: "Fix the review finding.",
        completedAt: new Date().toISOString(),
      }],
    });
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 3, codeReviewMaxRevisions });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect(executor.recoverFailedPreMergeWorkflowStep(liveTask)).resolves.toBe(false);

    expect(sendBack).not.toHaveBeenCalled();
    expect(store.logEntry).toHaveBeenCalledWith(
      liveTask.id,
      expect.stringContaining(codeReviewMaxRevisions === 0 ? "zero/invalid" : "exhausted"),
      expect.stringContaining(`Attempts: ${attempts}\nMax: ${codeReviewMaxRevisions}`),
      undefined,
    );
  });

  it("writes an unbounded retry label into Code Review remediation instructions", async () => {
    const root = await mkdtemp(join(tmpdir(), "fn-8503-"));
    const fusionDir = join(root, ".fusion");
    const promptPath = join(fusionDir, "tasks", "FN-7066", "PROMPT.md");
    try {
      await mkdir(join(fusionDir, "tasks", "FN-7066"), { recursive: true });
      await writeFile(promptPath, "# Task\n\n## Steps\n- Fix it\n");
      const store = createMockStore();
      store.getFusionDir.mockReturnValue(fusionDir);
      const executor = new TaskExecutor(store, "/tmp/test");

      await (executor as any).injectWorkflowStepFailureInstructions(
        task(),
        "Address the Code Review finding.",
        "Code Review",
        { attempt: 6, max: undefined },
      );

      await expect(readFile(promptPath, "utf8")).resolves.toContain("**Retry:** 6/unbounded (unlimited remaining)");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("lets per-step maxRevisions override the global budget", async () => {
    for (const count of [1, 2]) {
      const store = createMockStore();
      const liveTask = task({
        postReviewFixCount: count,
        log: Array.from({ length: count }, (_, index) => revisionLog("Code Review", "code review", index + 1)),
      });
      store.getTask.mockResolvedValue(liveTask);
      store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
      const executor = new TaskExecutor(store, "/tmp/test");
      const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

      const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
        ...reviseInfo,
        maxRevisions: 2,
      });

      expect(scheduled).toBe(count < 2);
      if (count < 2) {
        expect(store.logEntry).toHaveBeenCalledWith("FN-7066", expect.stringContaining("attempt 2/2"), expect.any(String), undefined);
        expect(sendBack).toHaveBeenCalledOnce();
      } else {
        expect(sendBack).not.toHaveBeenCalled();
      }
    }
  });

  it("adds declared File Scope boundaries to optional-step remediation instructions", () => {
    const store = createMockStore();
    const executor = new TaskExecutor(store, "/tmp/test");
    const guard = (executor as any).buildWorkflowFailureScopeGuard(
      task({ sourceMetadata: { fileScope: ["packages/dashboard/app/components/WorkflowTabs.tsx"] } }),
      [
        "# Task",
        "",
        "## File Scope",
        "- `packages/dashboard/app/components/WorkflowTabs.css`",
        "",
        "## Steps",
        "- Implement",
      ].join("\n"),
    );

    expect(guard).toContain("Treat the declared File Scope as the remediation boundary");
    expect(guard).toContain("packages/dashboard/app/components/WorkflowTabs.css");
    expect(guard).toContain("packages/dashboard/app/components/WorkflowTabs.tsx");
    expect(guard).toContain("split them into a separate task");
  });

  it("releases finding-less Code Review before consulting revision caps", async () => {
    const cappedStore = createMockStore();
    const cappedTask = task({ postReviewFixCount: 1, log: [revisionLog("Code Review", "code-review", 1)] });
    cappedStore.getTask.mockResolvedValue(cappedTask);
    cappedStore.getSettings.mockResolvedValue({ maxPostReviewFixes: 9, codeReviewMaxRevisions: 2 });
    const cappedExecutor = new TaskExecutor(cappedStore, "/tmp/test");
    vi.spyOn(cappedExecutor as any, "appendReviewRemediationSteps").mockResolvedValue("not-applicable");
    const cappedSendBack = vi.spyOn(cappedExecutor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((cappedExecutor as any).requestPreMergeOptionalStepFix(cappedTask.id, cappedTask, {
      ...reviseInfo,
      nodeId: "code-review",
      maxRevisions: "unbounded",
    })).resolves.toBe(false);
    expect(cappedSendBack).not.toHaveBeenCalled();

    const zeroStore = createMockStore();
    const zeroTask = task({ postReviewFixCount: 0 });
    zeroStore.getTask.mockResolvedValue(zeroTask);
    zeroStore.getSettings.mockResolvedValue({ maxPostReviewFixes: 9, codeReviewMaxRevisions: 0 });
    const zeroExecutor = new TaskExecutor(zeroStore, "/tmp/test");
    vi.spyOn(zeroExecutor as any, "appendReviewRemediationSteps").mockResolvedValue("not-applicable");
    const zeroSendBack = vi.spyOn(zeroExecutor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((zeroExecutor as any).requestPreMergeOptionalStepFix(zeroTask.id, zeroTask, {
      ...reviseInfo,
      nodeId: "code-review",
      maxRevisions: "unbounded",
    })).resolves.toBe(false);
    expect(zeroSendBack).not.toHaveBeenCalled();
  });

  it("keeps Plan Review history untouched when finding-less Code Review is released", async () => {
    const store = createMockStore();
    const liveTask = task({
      postReviewFixCount: 1,
      log: [revisionLog("Plan Review", "plan-review", 1)],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9, planReviewMaxRevisions: 1, codeReviewMaxRevisions: 1 });
    const executor = new TaskExecutor(store, "/tmp/test");
    vi.spyOn(executor as any, "appendReviewRemediationSteps").mockResolvedValue("not-applicable");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      ...reviseInfo,
      nodeId: "code-review",
      maxRevisions: "unbounded",
    })).resolves.toBe(false);

    expect(store.updateTask).not.toHaveBeenCalledWith("FN-7066", { postReviewFixCount: 2 }, undefined);
    expect(sendBack).not.toHaveBeenCalled();
  });

  it("releases two identical finding-less Code Review revisions without a human park", async () => {
    const store = createMockStore();
    const prior = workspaceReviseResult("same-diff", "Earlier reviewer prose");
    const liveTask = task({
      workflowStepResults: [workspaceReviseResult("same-diff", reviseInfo.feedback, [prior])],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
    store.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, reviseInfo)).resolves.toBe(false);

    expect(sendBack).not.toHaveBeenCalled();
    expect(store.updateTask).not.toHaveBeenCalledWith(liveTask.id, expect.objectContaining({
      awaitingApprovalReason: "code-review-non-convergence",
    }), undefined);
  });

  it("dispatches pending remediation for a changed workspace review input without a human park", async () => {
    const store = createMockStore();
    const prior = workspaceReviseResult("old-diff", reviseInfo.feedback);
    const liveTask = task({ workflowStepResults: [workspaceReviseResult("new-diff", reviseInfo.feedback, [prior])] });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
    const executor = new TaskExecutor(store, "/tmp/test");
    const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, reviseInfo)).resolves.toBe(true);

    expect(sendBack).toHaveBeenCalledOnce();
    expect(store.updateTask).not.toHaveBeenCalledWith(liveTask.id, expect.objectContaining({ awaitingApprovalReason: "code-review-non-convergence" }), undefined);
  });

  it("subjects unbounded and zero per-step maxRevisions states to finite stops", async () => {
    const unboundedStore = createMockStore();
    const exhaustedTask = task({
      postReviewFixCount: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
      log: Array.from(
        { length: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS },
        (_, index) => revisionLog("Code Review", "code review", index + 1),
      ),
    });
    unboundedStore.getTask.mockResolvedValue(exhaustedTask);
    unboundedStore.getSettings.mockResolvedValue({ maxPostReviewFixes: 1 });
    const unboundedExecutor = new TaskExecutor(unboundedStore, "/tmp/test");
    const unboundedSendBack = vi.spyOn(unboundedExecutor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((unboundedExecutor as any).requestPreMergeOptionalStepFix(exhaustedTask.id, exhaustedTask, {
      ...reviseInfo,
      maxRevisions: "unbounded",
    })).resolves.toBe(false);
    expect(unboundedStore.logEntry).toHaveBeenCalledWith(
      "FN-7066",
      expect.stringContaining("revision budget"),
      expect.any(String),
      undefined,
    );
    expect(unboundedSendBack).not.toHaveBeenCalled();

    const zeroStore = createMockStore();
    const liveTask = task({ postReviewFixCount: 0 });
    zeroStore.getTask.mockResolvedValue(liveTask);
    zeroStore.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
    const zeroExecutor = new TaskExecutor(zeroStore, "/tmp/test");
    const zeroSendBack = vi.spyOn(zeroExecutor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

    await expect((zeroExecutor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, {
      ...reviseInfo,
      maxRevisions: 0,
    })).resolves.toBe(false);
    expect(zeroSendBack).not.toHaveBeenCalled();
  });

  it("declines without sending back when maxPostReviewFixes disables or exhausts the budget", async () => {
    for (const { settingsMax, count } of [
      { settingsMax: 0, count: 0 },
      { settingsMax: 1, count: 1 },
    ]) {
      const store = createMockStore();
      const liveTask = task({
        postReviewFixCount: count,
        log: Array.from({ length: count }, (_, index) => revisionLog("Code Review", "code review", index + 1)),
      });
      store.getTask.mockResolvedValue(liveTask);
      store.getSettings.mockResolvedValue({ maxPostReviewFixes: settingsMax });
      const executor = new TaskExecutor(store, "/tmp/test");
      const sendBack = vi.spyOn(executor as any, "sendTaskBackForFix").mockResolvedValue(undefined);

      const scheduled = await (executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, reviseInfo);

      expect(scheduled).toBe(false);
      expect(store.updateTask).not.toHaveBeenCalledWith(liveTask.id, expect.objectContaining({ postReviewFixCount: expect.any(Number) }), expect.anything());
      expect(store.updateTask).not.toHaveBeenCalledWith(liveTask.id, expect.objectContaining({ postReviewFixCount: expect.any(Number) }), undefined);
      expect(sendBack).not.toHaveBeenCalled();
    }
  });
});


/*
RUFU-954 (rule transplanted from STAS-400): the remediation seam decides its charge from TWO ledgers
- the persisted row scalar the biller owns and the History-prose ledger `countOptionalStepRevisionAttempts`
reads - and an unchanged-artifact round is unbilled on BOTH of them, which is the whole content of this
card: a round counted by one path and not the other parks the card at the same round number. What bounds
a no-progress loop instead is MAX_UNCHANGED_PLAN_REVIEW_ROUNDS, after which the round bills and writes
its marker on both ledgers exactly as before this change, leaving the ceiling comparison the single
author of the cap park. Every case below therefore asserts BOTH ledgers at the decision, and the park
cases parse the emitted sentence, because a park whose count sits below the cap it names is a false
attribution no status assertion sees.
*/
const PLAN_REVIEW_ARTIFACT_UNCHANGED = "aa".repeat(32);
const PLAN_REVIEW_ARTIFACT_EDITED = "bb".repeat(32);
const WORKTREE_FIXTURE = join(tmpdir(), "stas-400-fixture");

type StepResultFixture = NonNullable<Task["workflowStepResults"]>[number];

function planReviewRound(
  attemptCount: number,
  currentFingerprint: string | undefined,
  previousFingerprints: string | string[] | undefined,
): StepResultFixture {
  const attempt = (fingerprint: string | undefined) => ({
    workflowStepId: "plan-review",
    workflowStepName: "Plan Review",
    phase: "pre-merge" as const,
    status: "failed" as const,
    verdict: "REVISE" as const,
    notes: "the artifact was not edited at any of the named locations",
    ...(fingerprint ? { planReviewArtifactFingerprint: fingerprint } : {}),
  });
  // priorAttempts is persisted newest-first, so the array reads newest to oldest.
  const priors = previousFingerprints === undefined
    ? []
    : Array.isArray(previousFingerprints)
      ? previousFingerprints
      : [previousFingerprints];
  return {
    ...attempt(currentFingerprint),
    planReviewAttemptCount: attemptCount,
    ...(priors.length ? { priorAttempts: priors.map(attempt) } : {}),
  } as StepResultFixture;
}

function planReviewFixInfo(feedback: string) {
  return {
    stepName: "Plan Review",
    feedback,
    phase: "pre-merge" as const,
    status: "failed" as const,
    verdict: "REVISE",
    nodeId: "plan-review",
    maxRevisions: "unbounded",
  };
}

/*
 * The second ledger is prose in task.log, so the honest measurement replays the
 * store's recorded logEntry calls over the base log and counts the result.
 */
function revisionLedgerCount(baseLog: NonNullable<Task["log"]>, logEntryCalls: unknown[][]): number {
  const appended = logEntryCalls.map(([, action, outcome]) => ({
    action: typeof action === "string" ? action : undefined,
    outcome: typeof outcome === "string" ? outcome : undefined,
  }));
  return countOptionalStepRevisionAttempts({ log: [...baseLog, ...appended] } as Task, "plan-review", "Plan Review");
}

function attemptMarkerCalls(logEntryCalls: unknown[][]): unknown[][] {
  return logEntryCalls.filter(([, action]) => typeof action === "string" && /attempt \d+\//.test(action));
}

/*
 * The cap park is one sentence carrying two numbers, so the honest assertion parses them instead
 * of just noting a park happened. A park whose counted rounds are fewer than the cap it names is a
 * false attribution, and no `awaitingApprovalReason` assertion can see it.
 */
function capParkClaims(logEntryCalls: unknown[][]): Array<{ claimed: number; cap: number }> {
  const claims: Array<{ claimed: number; cap: number }> = [];
  for (const [, action, outcome] of logEntryCalls as [unknown, unknown, unknown][]) {
    if (typeof action !== "string" || !action.includes("replan cap reached")) continue;
    const match = typeof outcome === "string"
      ? /requested a planning revision (\d+) times without converging \(cap (\d+)\)/.exec(outcome)
      : null;
    claims.push({ claimed: match ? Number(match[1]) : Number.NaN, cap: match ? Number(match[2]) : Number.NaN });
  }
  return claims;
}

function unchangedArtifactNotes(logEntryCalls: unknown[][]): string[] {
  return logEntryCalls
    .filter(([, action]) => typeof action === "string" && action.includes("replanned an unchanged plan artifact"))
    .map(([, action]) => String(action));
}

describe("Plan Review unchanged-artifact remediation seam", () => {
  beforeEach(() => {
    resetExecutorMocks();
  });

  /*
   * FNXC:PlanReviewTwoLedgers 2026-11-30-07:18 (RUFU-954):
   * The round this card exists for. An unchanged artifact bills nothing on EITHER ledger, and the seam
   * is NOT the authority that ends the loop, so it neither parks the card nor borrows the cap's reason
   * string. The transplanted shape parked here awaiting-approval at a count below the cap, which wrote
   * "requested a planning revision N times without converging (cap 8)" over a sentence saying nothing
   * had been billed - the cap-park-without-proof-of-consumption class RUFU-850 owns - and it made this
   * seam a second author of `plan-review-replan-cap`. Freezing only the row scalar was the other wrong
   * shape: the `attempt N/` marker kept being appended, so the prose ledger still climbed one per round
   * and the card parked at the same round number, which is Mission fact Three's "releases zero cards".
   */
  it("replans a REVISE over an unchanged plan artifact without billing it on either ledger", async () => {
    const store = createMockStore();
    const baseLog = Array.from({ length: 2 }, (_, index) => revisionLog("Plan Review", "plan-review", index + 1));
    const liveTask = task({
      postReviewFixCount: 2,
      column: "in-progress",
      log: baseLog,
      workflowStepResults: [planReviewRound(3, PLAN_REVIEW_ARTIFACT_UNCHANGED, PLAN_REVIEW_ARTIFACT_UNCHANGED)],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 }); // unbounded default -> absolute backstop 8
    const executor = new TaskExecutor(store, WORKTREE_FIXTURE);
    const ledgerBefore = countOptionalStepRevisionAttempts(liveTask, "plan-review", "Plan Review");

    await expect((executor as any).requestPreMergeOptionalStepFix(
      liveTask.id,
      liveTask,
      planReviewFixInfo("the artifact is unchanged on all three points"),
    )).resolves.toBe(true);

    // The card keeps its planner: an unchanged round is free, but it does not end the loop.
    expect(store.moveTask).toHaveBeenCalledWith("FN-7066", "todo", expect.objectContaining({
      lifecycleReason: "plan-review-revise-replan",
      workflowMoveSource: "workflow-remediation",
    }));
    // The planner still receives the feedback entry and the fix counter still records the round.
    expect(store.logEntry.mock.calls.filter(([, action]) => action === "AI spec revision requested")).toHaveLength(1);
    expect(store.updateTask).toHaveBeenCalledWith("FN-7066", { postReviewFixCount: 3 }, undefined);
    // The park must not be authored from this branch, in either of its two durable writes.
    expect(store.updateTask).not.toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );
    expect(capParkClaims(store.logEntry.mock.calls)).toEqual([]);
    // The no-charge outcome is stated on the card instead, and it names no ceiling.
    expect(unchangedArtifactNotes(store.logEntry.mock.calls)).toHaveLength(1);
    // THE LOG-PATH PIN: the marker grammar is the counter grammar, so an unbilled round writes no
    // `attempt N/` line and the prose-derived ledger the ceiling composes cannot climb.
    expect(attemptMarkerCalls(store.logEntry.mock.calls)).toEqual([]);
    expect(revisionLedgerCount(baseLog, store.logEntry.mock.calls)).toBe(ledgerBefore);
  });

  /*
   * FNXC:PlanReviewUnbilledRound 2026-11-30-07:18 (RUFU-954):
   * The exemption is the thing that needed a bound, because nothing else catches this shape: the
   * `repeat-unchanged` convergence rung is Code-Review-only (`reviewInputSignature` is inert on a plan
   * row) and the stored-signature surface may not be widened. Past MAX_UNCHANGED_PLAN_REVIEW_ROUNDS
   * identical rounds the exemption lapses and the round bills on BOTH ledgers exactly as it did before
   * this card, so the pre-existing ceiling remains the only stop. Below the ceiling the same fixture is
   * the case above; here the run is one longer than the ceiling and the marker is back.
   */
  it("resumes billing on both ledgers once the identical-artifact run passes the lapse ceiling", async () => {
    const store = createMockStore();
    const baseLog = Array.from({ length: 2 }, (_, index) => revisionLog("Plan Review", "plan-review", index + 1));
    const lapsedRun = Array.from({ length: MAX_UNCHANGED_PLAN_REVIEW_ROUNDS + 1 }, () => PLAN_REVIEW_ARTIFACT_UNCHANGED);
    const liveTask = task({
      postReviewFixCount: 2,
      column: "in-progress",
      log: baseLog,
      workflowStepResults: [planReviewRound(3, PLAN_REVIEW_ARTIFACT_UNCHANGED, lapsedRun)],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
    const executor = new TaskExecutor(store, WORKTREE_FIXTURE);
    const ledgerBefore = countOptionalStepRevisionAttempts(liveTask, "plan-review", "Plan Review");

    await expect((executor as any).requestPreMergeOptionalStepFix(
      liveTask.id,
      liveTask,
      planReviewFixInfo("the same bytes again, but the free allowance is spent"),
    )).resolves.toBe(true);

    expect(store.moveTask).toHaveBeenCalledWith("FN-7066", "todo", expect.objectContaining({
      lifecycleReason: "plan-review-revise-replan",
    }));
    // The round is charged: the counted marker is written and the prose ledger grows by exactly one.
    expect(attemptMarkerCalls(store.logEntry.mock.calls)).toHaveLength(1);
    expect(revisionLedgerCount(baseLog, store.logEntry.mock.calls)).toBe(ledgerBefore + 1);
    // And it is not narrated as free, because the card must not be told twice contradictory things.
    expect(unchangedArtifactNotes(store.logEntry.mock.calls)).toEqual([]);
  });

  /*
   * FNXC:PlanReviewArtifactIdentity 2026-11-21-20:15 (RUFU-954):
   * The mixed-ledger safety case. If the two ledgers ever disagree - an older build wrote markers an
   * unchanged round should not have owned, or a row scalar was rewritten - the ceiling comparison still
   * reads the larger of them and parks, and the sentence it writes is TRUE about the rounds it counts.
   * At the transplanted shape this fixture parked at the unchanged-artifact branch instead, over a
   * ledger that had not reached the ceiling.
   */
  it("terminates a no-progress loop at the real ceiling with a truthful count, not a cap claim below it", async () => {
    const store = createMockStore();
    const cappedLog = Array.from({ length: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS }, (_, index) => revisionLog("Plan Review", "plan-review", index + 1));
    const liveTask = task({
      postReviewFixCount: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
      column: "in-progress",
      log: cappedLog,
      // One artifact refused repeatedly while the billed scalar stands frozen at 3. Only the marker
      // ledger knows eight rounds really happened, and the ceiling must believe it.
      workflowStepResults: [planReviewRound(3, PLAN_REVIEW_ARTIFACT_UNCHANGED, PLAN_REVIEW_ARTIFACT_UNCHANGED)],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
    const executor = new TaskExecutor(store, WORKTREE_FIXTURE);

    await expect((executor as any).requestPreMergeOptionalStepFix(
      liveTask.id,
      liveTask,
      planReviewFixInfo("round nine: still unresolved, and stated in freshly written words this time"),
    )).resolves.toBe(true);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );
    const claim = capParkClaims(store.logEntry.mock.calls)[0];
    expect(claim).toEqual({
      claimed: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
      cap: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
    });
    // The parked round writes no marker: a park may not also charge the round it refuses.
    expect(attemptMarkerCalls(store.logEntry.mock.calls)).toEqual([]);
  });

  it("still replans a REVISE whose artifact identity differs, charging the round and advancing the log ledger", async () => {
    const store = createMockStore();
    const baseLog = Array.from({ length: 2 }, (_, index) => revisionLog("Plan Review", "plan-review", index + 1));
    const liveTask = task({
      postReviewFixCount: 2,
      column: "in-progress",
      log: baseLog,
      workflowStepResults: [planReviewRound(3, PLAN_REVIEW_ARTIFACT_EDITED, PLAN_REVIEW_ARTIFACT_UNCHANGED)],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
    const executor = new TaskExecutor(store, WORKTREE_FIXTURE);
    const ledgerBefore = countOptionalStepRevisionAttempts(liveTask, "plan-review", "Plan Review");

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, planReviewFixInfo("the revision moved AC2 but left AC5 unmet")))
      .resolves.toBe(true);

    expect(store.moveTask).toHaveBeenCalledWith("FN-7066", "todo", expect.objectContaining({
      lifecycleReason: "plan-review-revise-replan",
      workflowMoveSource: "workflow-remediation",
    }));
    // The control: a changed artifact is not narrated as unchanged, and nothing parks.
    expect(unchangedArtifactNotes(store.logEntry.mock.calls)).toEqual([]);
    expect(capParkClaims(store.logEntry.mock.calls)).toEqual([]);
    // Second ledger proof for the control: exactly one marker was appended.
    expect(attemptMarkerCalls(store.logEntry.mock.calls)).toHaveLength(1);
    expect(revisionLedgerCount(baseLog, store.logEntry.mock.calls)).toBe(ledgerBefore + 1);
  });

  it("still parks at the effective ceiling when every round really moved the artifact", async () => {
    const store = createMockStore();
    const cappedLog = Array.from({ length: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS }, (_, index) => revisionLog("Plan Review", "plan-review", index + 1));
    const liveTask = task({
      postReviewFixCount: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
      column: "in-progress",
      log: cappedLog,
      // Distinct identities per round: nothing here is an unchanged-artifact round.
      workflowStepResults: [planReviewRound(ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS + 1, PLAN_REVIEW_ARTIFACT_EDITED, PLAN_REVIEW_ARTIFACT_UNCHANGED)],
    });
    store.getTask.mockResolvedValue(liveTask);
    store.getSettings.mockResolvedValue({ maxPostReviewFixes: 9 });
    const executor = new TaskExecutor(store, WORKTREE_FIXTURE);

    await expect((executor as any).requestPreMergeOptionalStepFix(liveTask.id, liveTask, planReviewFixInfo("a genuinely different plan each round, still refused")))
      .resolves.toBe(true);

    expect(store.moveTask).not.toHaveBeenCalled();
    expect(store.updateTask).toHaveBeenCalledWith(
      "FN-7066",
      expect.objectContaining({ status: "awaiting-approval", awaitingApprovalReason: "plan-review-replan-cap" }),
      undefined,
    );
    expect(unchangedArtifactNotes(store.logEntry.mock.calls)).toEqual([]);
    // The unchanged-artifact rule did not soften the ceiling: the count and the cap agree.
    expect(capParkClaims(store.logEntry.mock.calls)[0]).toEqual({
      claimed: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
      cap: ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
    });
    expect(attemptMarkerCalls(store.logEntry.mock.calls)).toEqual([]);
  });
});
