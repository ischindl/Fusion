import { describe, expect, it } from "vitest";
import type { WorkflowStepResult } from "../../types/workflow/workflow-steps.js";
import { PLAN_REVIEW_GROUP_ID } from "../../workflows/builtin-plan-review-group.js";
import {
  SPEC_CHANGE_REPLAN_EPISODE_KEY,
  applySpecChangeReentry,
  buildSpecChangeReentryPatch,
  hasCurrentPlanEvidence,
  isSpecChangeRequestFulfilled,
  specChangeReplanDisposition,
} from "../task-spec-change-reentry.js";

/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
The disposition matrix and the durable shape. The motivating failure (AC2): a card with an approved
plan sitting in the ready lane got an operator spec-change comment, nothing re-admitted it to planning,
and the operator repeated the request. These tests pin the whole matrix — requeue, already-queued,
held, not-applicable — plus the two invariants the audit contract depends on: the status write and the
episode land together, and a stale approvedPlanFingerprint alone can never pass as current approval.
*/

function planReviewResult(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: PLAN_REVIEW_GROUP_ID,
    workflowStepName: "Plan Review",
    status: "passed",
    verdict: "APPROVE",
    completedAt: "2026-12-16T00:00:00.000Z",
    ...overrides,
  } as WorkflowStepResult;
}

const approvedTodoCard = {
  column: "todo",
  status: "todo",
  approvedPlanFingerprint: "sha256:abc",
  workflowStepResults: [planReviewResult()],
};

describe("specChangeReplanDisposition", () => {
  it("requeues an approved-plan card in the ready lane", () => {
    expect(specChangeReplanDisposition({ task: approvedTodoCard })).toBe("requeue");
  });

  it("reports already-queued for a card whose status is already needs-replan (idempotent, no second write)", () => {
    expect(specChangeReplanDisposition({ task: { ...approvedTodoCard, status: "needs-replan" } })).toBe("already-queued");
  });

  it("holds a user-paused card and a card with a live session", () => {
    expect(specChangeReplanDisposition({ task: approvedTodoCard, userPaused: true })).toBe("held");
    expect(specChangeReplanDisposition({ task: { ...approvedTodoCard, userPaused: true } })).toBe("held");
    expect(specChangeReplanDisposition({ task: { ...approvedTodoCard, paused: true } })).toBe("held");
    expect(specChangeReplanDisposition({ task: approvedTodoCard, hasLiveSession: true })).toBe("held");
    expect(specChangeReplanDisposition({ task: { ...approvedTodoCard, sessionFile: ".fusion/sessions/x.jsonl" } })).toBe("held");
  });

  it("holds a terminal-lane card", () => {
    expect(specChangeReplanDisposition({ task: { ...approvedTodoCard, column: "done", terminalLane: true } })).toBe("held");
  });

  it("reports not-applicable when the plan was never approved and no spec evidence exists", () => {
    expect(specChangeReplanDisposition({ task: { column: "todo", status: "todo" } })).toBe("not-applicable");
    // A superseded plan-review row is retired evidence, not current approval.
    expect(specChangeReplanDisposition({
      task: {
        column: "todo",
        status: "todo",
        workflowStepResults: [planReviewResult({ supersededAt: "2026-12-01T00:00:00.000Z", supersededReason: "respecify" })],
      },
    })).toBe("not-applicable");
  });

  it("guards are ordered: a pause outranks an already-queued status", () => {
    expect(specChangeReplanDisposition({
      task: { ...approvedTodoCard, status: "needs-replan", userPaused: true },
    })).toBe("held");
  });

  it("treats an awaiting-approval carrier or a current plan-review row as plan evidence", () => {
    expect(hasCurrentPlanEvidence({ column: "todo", awaitingApprovalReason: "plan-review-replan-cap" })).toBe(true);
    expect(hasCurrentPlanEvidence({ column: "todo", workflowStepResults: [planReviewResult()] })).toBe(true);
    expect(hasCurrentPlanEvidence({ column: "todo" })).toBe(false);
  });
});

/*
FNXC:SpecChangeReentry 2026-12-16-15:37 (RUFU-816):
Code review P0: the fulfilled-request discriminator the bounded sweep consumes. The re-entry patch
retired both approval carriers and superseded every plan-review row in the SAME atomic write as the
episode, so any carrier or fresh plan-review row on a later read postdates the request: the replan
cycle already ran (or a fresh approval landed) and the sweep must never re-apply over it.
*/
describe("isSpecChangeRequestFulfilled", () => {
  it("is fulfilled while the card carries the planning-claimable status", () => {
    expect(isSpecChangeRequestFulfilled({ column: "todo", status: "needs-replan" })).toBe(true);
  });

  it("is fulfilled by a fresh approvedPlanFingerprint (the patch nulled it, so it postdates the request)", () => {
    expect(isSpecChangeRequestFulfilled({
      column: "todo",
      status: null,
      approvedPlanFingerprint: "sha256:fresh",
      workflowStepResults: [planReviewResult({ supersededAt: "2026-12-16T10:00:00.000Z", supersededReason: "respecify" })],
    })).toBe(true);
  });

  it("is fulfilled by a re-armed awaitingApprovalReason (status awaiting-approval)", () => {
    expect(isSpecChangeRequestFulfilled({
      column: "todo",
      status: "awaiting-approval",
      awaitingApprovalReason: "plan-review",
    })).toBe(true);
  });

  it("is fulfilled by a non-superseded plan-review row (the patch superseded every one)", () => {
    expect(isSpecChangeRequestFulfilled({
      column: "todo",
      status: null,
      workflowStepResults: [planReviewResult({ supersededAt: undefined })],
    })).toBe(true);
  });

  it("is NOT fulfilled when the patch fully landed and nothing replanned yet (the sweep's real recovery shape)", () => {
    expect(isSpecChangeRequestFulfilled({
      column: "todo",
      status: null,
      approvedPlanFingerprint: null,
      awaitingApprovalReason: null,
      workflowStepResults: [planReviewResult({ supersededAt: "2026-12-16T10:00:00.000Z", supersededReason: "respecify" })],
    })).toBe(false);
  });
});

describe("buildSpecChangeReentryPatch", () => {
  it("reuses the shared preserved-plan shape and writes the episode in the same patch", () => {
    const patch = buildSpecChangeReentryPatch({
      task: approvedTodoCard,
      commentId: "c-816",
      source: "dashboard-comment",
      requestedAt: "2026-12-16T12:00:00.000Z",
    });
    // The shared shape: status + retired approval carriers + superseded plan-review evidence.
    expect(patch.status).toBe("needs-replan");
    expect(patch.approvedPlanFingerprint).toBeNull();
    expect(patch.awaitingApprovalReason).toBeNull();
    const results = patch.workflowStepResults as WorkflowStepResult[];
    expect(results[0]).toMatchObject({ supersededAt: "2026-12-16T12:00:00.000Z", supersededReason: "respecify" });
    // The episode: ids and a timestamp only, under the single key.
    const episode = (patch.sourceMetadataPatch as Record<string, unknown>)[SPEC_CHANGE_REPLAN_EPISODE_KEY] as Record<string, unknown>;
    expect(episode).toEqual({
      requestedAt: "2026-12-16T12:00:00.000Z",
      commentId: "c-816",
      source: "dashboard-comment",
      attempts: 1,
    });
  });

  it("a stale approvedPlanFingerprint alone can no longer pass as current approval after the patch", () => {
    // The patch retires every carrier in ONE shape, so re-running the evidence predicate on the
    // patched facts answers false: the card must be replanned, not re-approved from stale evidence.
    const patch = buildSpecChangeReentryPatch({
      task: approvedTodoCard,
      commentId: "c-816",
      source: "cli-comment",
      requestedAt: "2026-12-16T12:00:00.000Z",
    });
    const patched = {
      column: "todo",
      status: patch.status as string,
      approvedPlanFingerprint: patch.approvedPlanFingerprint as string | null,
      awaitingApprovalReason: patch.awaitingApprovalReason as string | null,
      workflowStepResults: patch.workflowStepResults as WorkflowStepResult[],
    };
    expect(hasCurrentPlanEvidence(patched)).toBe(false);
  });
});

describe("applySpecChangeReentry", () => {
  const comment = { commentId: "c-816", source: "dashboard-comment", requestedAt: "2026-12-16T12:00:00.000Z" };

  it("writes status and episode in ONE updateTask call and appends the History line", async () => {
    const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
    const history: Array<{ id: string; dedupeKey: string }> = [];
    const result = await applySpecChangeReentry({
      store: { updateTask: async (id, patch) => { updates.push({ id, patch }); return { id }; } },
      taskId: "RUFU-816",
      task: approvedTodoCard,
      ...comment,
      logSink: {
        logEntryOnce: async (id, input) => { history.push({ id, dedupeKey: input.dedupeKey }); return true; },
      },
    });
    expect(result).toEqual({ applied: true, outcome: "requeue" });
    expect(updates).toHaveLength(1);
    expect(updates[0].id).toBe("RUFU-816");
    expect(updates[0].patch.status).toBe("needs-replan");
    expect((updates[0].patch.sourceMetadataPatch as Record<string, unknown>)[SPEC_CHANGE_REPLAN_EPISODE_KEY]).toBeTruthy();
    expect(history).toHaveLength(1);
    expect(history[0].dedupeKey).toBe("spec-change-reentry:RUFU-816:c-816");
  });

  it("writes nothing for an already-queued card", async () => {
    const updates: unknown[] = [];
    const result = await applySpecChangeReentry({
      store: { updateTask: async (_id, patch) => { updates.push(patch); return {}; } },
      taskId: "RUFU-816",
      task: { ...approvedTodoCard, status: "needs-replan" },
      ...comment,
    });
    expect(result).toMatchObject({ applied: false, outcome: "already-queued", refusal: "already-queued" });
    expect(updates).toHaveLength(0);
  });

  it("writes nothing for a held or not-applicable card and names the refusal code", async () => {
    const updates: unknown[] = [];
    const store = { updateTask: async (_id: string, patch: Record<string, unknown>) => { updates.push(patch); return {}; } };
    const paused = await applySpecChangeReentry({ store, taskId: "RUFU-816", task: approvedTodoCard, userPaused: true, ...comment });
    expect(paused).toMatchObject({ applied: false, outcome: "held", refusal: "user-paused" });
    const live = await applySpecChangeReentry({ store, taskId: "RUFU-816", task: approvedTodoCard, hasLiveSession: true, ...comment });
    expect(live).toMatchObject({ applied: false, outcome: "held", refusal: "live-session" });
    const terminal = await applySpecChangeReentry({ store, taskId: "RUFU-816", task: { ...approvedTodoCard, terminalLane: true }, ...comment });
    expect(terminal).toMatchObject({ applied: false, outcome: "held", refusal: "terminal-lane" });
    const unapproved = await applySpecChangeReentry({ store, taskId: "RUFU-816", task: { column: "todo", status: "todo" }, ...comment });
    expect(unapproved).toMatchObject({ applied: false, outcome: "not-applicable", refusal: "plan-never-approved" });
    expect(updates).toHaveLength(0);
  });

  it("reports a missing store capability or a throwing write instead of failing the delivery", async () => {
    const missing = await applySpecChangeReentry({ store: {}, taskId: "RUFU-816", task: approvedTodoCard, ...comment });
    expect(missing).toMatchObject({ applied: false, outcome: "requeue", refusal: "store-capability-missing" });
    const throwing = await applySpecChangeReentry({
      store: { updateTask: async () => { throw new Error("db down"); } },
      taskId: "RUFU-816",
      task: approvedTodoCard,
      ...comment,
    });
    expect(throwing).toMatchObject({ applied: false, outcome: "requeue", refusal: "write-failed" });
  });
});