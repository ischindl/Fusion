import { describe, expect, it } from "vitest";
import {
  computePlanApprovalFingerprint,
  isPlanReviewSatisfied,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowStepResult,
} from "@fusion/core";
import {
  recordPlanReviewVerdict,
  createPlanReviewVerdictTool,
} from "../executor/plan-review-verdict-tool.js";
import { reviewGateToolPolicy } from "../executor/execute-workflow-step.js";
import { isUnplannedForExecution, unplannedAdmissionDetail } from "../execution/hold-release.js";
import { persistWorkflowStepResultWithOutcome } from "../executor/execute-workflow-graph.js";

/*
FNXC:PlanReviewVerdictHandoff 2026-12-07-03:40 (RUFU-1322):
The symptom this file exists to make impossible, stated as the two claims the operator could not make:
  (1) a Plan Review round could not record its gate row at all — the wake carried the planner's pen and no
      verdict surface, so STAS-511/STAS-528 kept ZERO `plan-review` rows while rounds ran;
  (2) the release seam then refused with `plan-review-pending` forever, and nothing could tell it the round
      had actually decided.
Every case below is one leg of the hand-off contract, asserted on the row and on the release decision —
never on a prompt string or a comment.
*/

const PLAN_REVIEW = "plan-review";
const PROMPT = "# Task\n\n## Steps\n\n### Step 0: Preflight\n\n- measure the plan\n";

function planTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1322-case",
    title: "Real specification",
    description: "A real task",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    columnMovedAt: "2026-12-01T00:00:00.000Z",
    workflowStepResults: [],
    ...overrides,
  } as Task;
}

function workflow(): WorkflowIr {
  return {
    version: "v2",
    name: "plan-review-handoff",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "Working", traits: [{ trait: "wip" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      { id: "plan-review", kind: "optional-group", column: "todo", config: { defaultOn: true, template: { nodes: [], edges: [] } } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [{ from: "start", to: "plan-review" }, { from: "plan-review", to: "end", condition: "success" }],
  };
}

/**
 * The store surface the hand-off and the graph persistence seam actually call. `patches` records every
 * write so "this seam writes no column, status, or pause" is an assertion rather than a promise.
 */
function storeFor(task: Task, promptText = PROMPT) {
  const patches: Array<Record<string, unknown>> = [];
  const store = {
    patches,
    promptText,
    getTask: async (id: string) => (id === task.id ? task : undefined),
    updateTask: async (_id: string, patch: Record<string, unknown>) => {
      patches.push(patch);
      Object.assign(task, patch);
      return task;
    },
    logEntry: async () => undefined,
    isBackendMode: () => false,
    getTasksDir: () => "",
    recordAgentActivity: async () => undefined,
    listWorkflowWorkItemsForTask: async () => [],
    getSettings: async () => ({}),
  };
  const deps = {
    store: store as unknown as TaskStore,
    readPrompt: async () => (store as unknown as { promptText: string }).promptText,
  };
  return { store, deps, task };
}

function gateRows(task: Task): WorkflowStepResult[] {
  return (task.workflowStepResults ?? []).filter((row) => row.workflowStepId === PLAN_REVIEW);
}

describe("RUFU-1322 Plan Review verdict hand-off", () => {
  it("offers a Plan Review prompt node its own verdict surface, independent of the inline-fix pen setting", () => {
    const withoutPen = reviewGateToolPolicy({
      isPlanReviewStep: true,
      isReviewTypeStep: true,
      mode: "prompt",
      phase: "pre-merge",
      reviewerInlineFixes: false,
    });
    const withPen = reviewGateToolPolicy({
      isPlanReviewStep: true,
      isReviewTypeStep: true,
      mode: "prompt",
      phase: "pre-merge",
      reviewerInlineFixes: true,
    });

    // The verdict surface is a requirement of the role, so it never depends on the setting.
    expect(withoutPen.verdictToolNames).toContain("fn_record_plan_review_verdict");
    expect(withPen.verdictToolNames).toContain("fn_record_plan_review_verdict");
    // The pen stays where RUFU-718 left it: opt-in only.
    expect(withoutPen.penToolNames).not.toContain("fn_task_prompt_write");
    expect(withPen.penToolNames).toContain("fn_task_prompt_write");
  });

  it("never hands another role's gate the Plan Review verdict surface", () => {
    const codeReview = reviewGateToolPolicy({
      isPlanReviewStep: false,
      isReviewTypeStep: true,
      mode: "prompt",
      phase: "pre-merge",
      reviewerInlineFixes: true,
    });
    expect(codeReview.verdictToolNames).not.toContain("fn_record_plan_review_verdict");
    expect(codeReview.penToolNames).not.toContain("fn_task_prompt_write");

    const postMerge = reviewGateToolPolicy({
      isPlanReviewStep: true,
      isReviewTypeStep: true,
      mode: "prompt",
      phase: "post-merge",
      reviewerInlineFixes: true,
    });
    expect(postMerge.verdictToolNames).toEqual([]);
    expect(postMerge.penToolNames).toEqual([]);
  });

  it("records exactly one plan-review row carrying the verdict, the notes, and the artifact fingerprint", async () => {
    const { store, deps, task } = storeFor(planTask());
    const dispatchFingerprint = computePlanApprovalFingerprint(PROMPT);

    const result = await recordPlanReviewVerdict(deps, {
      taskId: task.id,
      gateId: PLAN_REVIEW,
      dispatchArtifactFingerprint: dispatchFingerprint,
      input: {
        verdict: "REVISE",
        summary: "Step 2 names no verification seam.",
        findings: [{ id: "f-1", title: "No verification", body: "Add the measurement.", severity: "high" }],
      },
    });

    expect(result.outcome).toBe("recorded");
    const rows = gateRows(task);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      workflowStepId: PLAN_REVIEW,
      status: "failed",
      verdict: "REVISE",
      verdictRequired: true,
      reviewKind: "plan",
      notes: "Step 2 names no verification seam.",
      planReviewArtifactFingerprint: dispatchFingerprint,
    });
    // Lifecycle containment: the hand-off writes gate results, never a lane, status, or pause.
    for (const patch of store.patches) {
      expect(Object.keys(patch)).not.toContain("column");
      expect(Object.keys(patch)).not.toContain("status");
      expect(Object.keys(patch)).not.toContain("paused");
      expect(Object.keys(patch)).not.toContain("userPaused");
      expect(Object.keys(patch)).not.toContain("worktree");
    }
  });

  it("keeps the pending lease row's attempt identity so the same round cannot bill twice", async () => {
    const leaseStartedAt = "2026-12-01T00:00:00.000Z";
    const { deps, task } = storeFor(planTask({
      workflowStepResults: [{
        workflowStepId: PLAN_REVIEW,
        workflowStepName: "Plan Review",
        phase: "pre-merge",
        source: "optional-group",
        status: "pending",
        verdictRequired: true,
        startedAt: leaseStartedAt,
        leaseOwner: "node-1",
      } as WorkflowStepResult],
    }));
    const dispatchFingerprint = computePlanApprovalFingerprint(PROMPT);

    const first = await recordPlanReviewVerdict(deps, {
      taskId: task.id,
      gateId: PLAN_REVIEW,
      dispatchArtifactFingerprint: dispatchFingerprint,
      input: { verdict: "REVISE", summary: "No verification seam.", findings: [{ id: "f-1", title: "x", body: "y", severity: "high" }] },
    });
    expect(first.outcome).toBe("recorded");

    const afterTool = gateRows(task)[0];
    expect(afterTool.startedAt).toBe(leaseStartedAt);
    const chargedAfterTool = afterTool.planReviewAttemptCount;
    expect(typeof chargedAfterTool).toBe("number");

    // The structured verdict of the SAME round arriving after the tool wrote: the graph fences on the
    // lease `startedAt` it owns, so its write must land on the same row and must not bill again.
    const graphWrite = await persistWorkflowStepResultWithOutcome(
      { store: deps.store, getRunContextFor: () => undefined, readTaskArtifact: async () => PROMPT },
      task.id,
      {
        workflowStepId: PLAN_REVIEW,
        workflowStepName: "Plan Review",
        phase: "pre-merge",
        source: "node",
        status: "failed",
        verdict: "REVISE",
        verdictRequired: true,
        output: "structured verdict from the same round",
        planReviewArtifactFingerprint: dispatchFingerprint,
        startedAt: leaseStartedAt,
        completedAt: "2026-12-01T00:05:00.000Z",
      } as WorkflowStepResult,
      { requireAttemptStartedAt: leaseStartedAt },
    );

    expect(graphWrite.persisted).toBe(true);
    const rows = gateRows(task);
    expect(rows).toHaveLength(1);
    expect(rows[0].planReviewAttemptCount).toBe(chargedAfterTool);
  });

  it("resolves a repeated hand-off in the same round to already-recorded without a second row or charge", async () => {
    const { store, deps, task } = storeFor(planTask());
    const dispatchFingerprint = computePlanApprovalFingerprint(PROMPT);
    const args = {
      taskId: task.id,
      gateId: PLAN_REVIEW,
      dispatchArtifactFingerprint: dispatchFingerprint,
      input: { verdict: "REVISE" as const, summary: "No verification seam.", findings: [{ id: "f-1", title: "x", body: "y", severity: "high" as const }] },
    };

    await expect(recordPlanReviewVerdict(deps, args)).resolves.toMatchObject({ outcome: "recorded" });
    const rowsAfterFirst = gateRows(task);
    expect(rowsAfterFirst).toHaveLength(1);
    const chargeAfterFirst = rowsAfterFirst[0].planReviewAttemptCount;
    const writesAfterFirst = store.patches.length;

    await expect(recordPlanReviewVerdict(deps, args)).resolves.toMatchObject({
      outcome: "already-recorded",
      verdict: "REVISE",
    });
    expect(gateRows(task)).toHaveLength(1);
    expect(gateRows(task)[0].planReviewAttemptCount).toBe(chargeAfterFirst);
    // No new write reached the store at all on the idempotent call.
    expect(store.patches).toHaveLength(writesAfterFirst);
  });

  it("refuses to overwrite or fabricate a verdict it was not given", async () => {
    const authored = planTask({
      workflowStepResults: [{
        workflowStepId: PLAN_REVIEW,
        workflowStepName: "Plan Review",
        phase: "pre-merge",
        source: "node",
        status: "failed",
        verdict: "REVISE",
        verdictRequired: true,
        planReviewArtifactFingerprint: "older-digest",
        startedAt: "2026-11-30T00:00:00.000Z",
        completedAt: "2026-11-30T00:01:00.000Z",
      } as WorkflowStepResult],
    });
    const { store, deps, task } = storeFor(authored);

    const refused = await recordPlanReviewVerdict(deps, {
      taskId: task.id,
      gateId: PLAN_REVIEW,
      dispatchArtifactFingerprint: computePlanApprovalFingerprint(PROMPT),
      input: { verdict: "APPROVE", summary: "Looks fine now." },
    });
    expect(refused.outcome).toBe("refused");
    if (refused.outcome === "refused") {
      expect(refused.code).toBe("verdict-contradiction");
      expect(refused.recordedVerdict).toBe("REVISE");
    }
    expect(store.patches).toHaveLength(0);
    expect(gateRows(task)[0].verdict).toBe("REVISE");
  });

  it("refuses a satisfied gate, an approval hold, and an operator waiver without writing", async () => {
    const satisfied = planTask({
      workflowStepResults: [{
        workflowStepId: PLAN_REVIEW,
        workflowStepName: "Plan Review",
        phase: "pre-merge",
        source: "node",
        status: "passed",
        verdict: "APPROVE",
        startedAt: "2026-11-30T00:00:00.000Z",
        completedAt: "2026-11-30T00:01:00.000Z",
      } as WorkflowStepResult],
    });
    const satisfiedFixture = storeFor(satisfied);
    await expect(recordPlanReviewVerdict(satisfiedFixture.deps, {
      taskId: satisfied.id, gateId: PLAN_REVIEW, input: { verdict: "REVISE", summary: "Still bad.", findings: [{ id: "f", title: "t", body: "b", severity: "high" }] },
    })).resolves.toMatchObject({ outcome: "refused", code: "gate-satisfied" });
    expect(satisfiedFixture.store.patches).toHaveLength(0);

    const approvalHeld = storeFor(planTask({ status: "awaiting-approval", awaitingApprovalReason: "human-plan-approval" }));
    await expect(recordPlanReviewVerdict(approvalHeld.deps, {
      taskId: approvalHeld.task.id, gateId: PLAN_REVIEW, input: { verdict: "APPROVE", summary: "Fine." },
    })).resolves.toMatchObject({ outcome: "refused", code: "human-approval-held" });

    const waived = planTask({
      workflowStepResults: [{
        workflowStepId: PLAN_REVIEW,
        workflowStepName: "Plan Review",
        phase: "pre-merge",
        source: "node",
        status: "skipped",
        bypassedBy: "operator",
        bypassReason: "waived",
        startedAt: "2026-11-30T00:00:00.000Z",
      } as WorkflowStepResult],
    });
    const waivedFixture = storeFor(waived);
    await expect(recordPlanReviewVerdict(waivedFixture.deps, {
      taskId: waived.id, gateId: PLAN_REVIEW, input: { verdict: "APPROVE", summary: "Fine." },
    })).resolves.toMatchObject({ outcome: "refused", code: "waived" });
    expect(waivedFixture.store.patches).toHaveLength(0);
  });

  it("refuses when someone else rewrote the plan under the round, and records when this round's own pen did", async () => {
    const dispatchedFingerprint = computePlanApprovalFingerprint(PROMPT);
    const foreignRewrite = storeFor(planTask(), "# Task\n\n## Steps\n\n### Step 0: Preflight\n\n- someone else replanned me\n");
    await expect(recordPlanReviewVerdict(foreignRewrite.deps, {
      taskId: foreignRewrite.task.id,
      gateId: PLAN_REVIEW,
      dispatchArtifactFingerprint: dispatchedFingerprint,
      artifactRewrittenByThisRound: () => false,
      input: { verdict: "APPROVE", summary: "Good plan now." },
    })).resolves.toMatchObject({ outcome: "refused", code: "artifact-drift" });
    expect(foreignRewrite.store.patches).toHaveLength(0);

    const ownPen = storeFor(planTask(), "# Task\n\n## Steps\n\n### Step 0: Preflight\n\n- the reviewer fixed the step\n");
    const ownPenResult = await recordPlanReviewVerdict(ownPen.deps, {
      taskId: ownPen.task.id,
      gateId: PLAN_REVIEW,
      dispatchArtifactFingerprint: dispatchedFingerprint,
      artifactRewrittenByThisRound: () => true,
      input: { verdict: "APPROVE", summary: "Fixed step 0 and approved." },
    });
    expect(ownPenResult.outcome).toBe("recorded");
    if (ownPenResult.outcome !== "recorded") return;
    // The row binds the artifact actually reviewed, not the one the round started on.
    expect(ownPenResult.planReviewArtifactFingerprint).toBe(computePlanApprovalFingerprint(ownPen.store.promptText));
    expect(ownPenResult.planReviewArtifactFingerprint).not.toBe(dispatchedFingerprint);
  });

  it("a REVISE that names nothing is refused, so no approval is ever manufactured", async () => {
    const { store, deps, task } = storeFor(planTask());
    await expect(recordPlanReviewVerdict(deps, {
      taskId: task.id, gateId: PLAN_REVIEW, input: { verdict: "REVISE", summary: "meh" },
    })).resolves.toMatchObject({ outcome: "refused", code: "revise-without-finding" });
    expect(store.patches).toHaveLength(0);
    expect(gateRows(task)).toHaveLength(0);
  });

  it("discharges the release refusal once a passing verdict exists, and keeps the same sentence when it does not", async () => {
    const reviseFixture = storeFor(planTask());
    await recordPlanReviewVerdict(reviseFixture.deps, {
      taskId: reviseFixture.task.id,
      gateId: PLAN_REVIEW,
      input: { verdict: "REVISE", summary: "Step 2 has no measurement.", findings: [{ id: "f", title: "t", body: "b", severity: "high" }] },
    });
    const reviseRows = gateRows(reviseFixture.task);
    expect(isPlanReviewSatisfied(reviseRows[0])).toBe(false);
    await expect(isUnplannedForExecution(reviseFixture.store as unknown as TaskStore, reviseFixture.task, workflow())).resolves.toBe(true);
    // The refusal wording is the release seam's own, unchanged by this card.
    expect(unplannedAdmissionDetail("plan-review-pending")).toBe(
      "Plan Review has not reported a passing verdict for this plan, so the card cannot enter execution.",
    );

    const approveFixture = storeFor(planTask());
    const approved = await recordPlanReviewVerdict(approveFixture.deps, {
      taskId: approveFixture.task.id,
      gateId: PLAN_REVIEW,
      input: { verdict: "APPROVE", summary: "Plan is buildable." },
    });
    expect(approved.outcome).toBe("recorded");
    expect(isPlanReviewSatisfied(gateRows(approveFixture.task)[0])).toBe(true);
    await expect(isUnplannedForExecution(approveFixture.store as unknown as TaskStore, approveFixture.task, workflow())).resolves.toBe(false);
  });

  it("exposes the hand-off as a tool with no engine-owned parameter a reviewer could lie about", async () => {
    const { store, deps, task } = storeFor(planTask());
    const tool = createPlanReviewVerdictTool({
      store: deps.store,
      taskId: task.id,
      gateId: PLAN_REVIEW,
      readPrompt: deps.readPrompt,
    });
    expect(tool.name).toBe("fn_record_plan_review_verdict");

    const missingVerdict = await tool.execute("t1", {} as Record<string, unknown>);
    expect(missingVerdict.isError).toBe(true);

    const suppliedIdentity = await tool.execute("t2", { verdict: "APPROVE", summary: "ok", reviewInputFingerprint: "self-stated" } as Record<string, unknown>);
    expect(suppliedIdentity.isError).toBe(true);
    expect(store.patches).toHaveLength(0);

    const recorded = await tool.execute("t3", { verdict: "APPROVE", summary: "Plan is buildable." } as Record<string, unknown>);
    expect(recorded.isError).toBeFalsy();
    expect(gateRows(task)).toHaveLength(1);
  });
});
