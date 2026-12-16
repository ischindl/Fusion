import { describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore, WorkflowIr } from "@fusion/core";

/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
The bounded recovery owner's contract, one test per arm:
- a card whose episode survived but whose `status: "needs-replan"` write did not stick is re-applied
  under the planning lifecycle lock, with the attempt counter grown and the audit row saying `sweep`;
- a card that already carries the planning-claimable status is the request SATISFIED and is skipped
  silently (no row, no write) — the steady state of every route-channel revision;
- every refusal is a fixed token in the closed enum (user-paused, live-session, terminal-lane,
  attempt-budget-exhausted, signature-drift), deduped per (card, reason);
- a hostile audit sink (absent, throwing, hanging) can never alter the repair: emission is the
  FN-9175 bounded seam.
AC4: no row ever carries a comment body, episode prose, or an error string.
*/

const { recordRunAuditEventMock, resolveWorkflowIrForTaskMock } = vi.hoisted(() => ({
  recordRunAuditEventMock: vi.fn(async () => undefined),
  resolveWorkflowIrForTaskMock: vi.fn(),
}));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
}));

/** A card's lane decides the terminal-lane question, so the harness needs real column traits. */
const WORK_IR = {
  version: "v2", name: "spec-change-test",
  columns: [
    { id: "todo", name: "Todo", traits: [{ trait: "wip" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [],
} as unknown as WorkflowIr;

import { SelfHealingManager, type SelfHealingOptions } from "../self-healing.js";

const EPISODE = {
  requestedAt: "2026-12-16T10:00:00.000Z",
  commentId: "cmt-1",
  source: "dashboard-comment",
  attempts: 1,
};

function harness(
  taskOverrides: Partial<Task> = {},
  settings: Partial<Settings> = {},
  managerOptions: Partial<SelfHealingOptions> = {},
) {
  const task = {
    id: "RUFU-816-T1", title: "Spec-change re-entry fixture", description: "",
    column: "todo", dependencies: [], steps: [], currentStep: 0, log: [],
    createdAt: "2026-12-16T09:00:00.000Z", updatedAt: "2026-12-16T09:00:00.000Z",
    workflowStepResults: [],
    sourceMetadata: { specChangeReplanRequest: { ...EPISODE } },
    ...taskOverrides,
  } as unknown as Task;
  const logged: Array<{ id: string; action: string; dedupeKey: string }> = [];
  const updates: Array<{ id: string; patch: Record<string, unknown> }> = [];
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false, ...settings } as Settings)),
    listTasks: vi.fn(async () => [task]),
    getTask: vi.fn(async (id: string) => id === task.id ? task : undefined),
    updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => {
      updates.push({ id: _id, patch });
      return Object.assign(task, patch);
    }),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async (id: string, input: { action: string; dedupeKey: string }) => {
      logged.push({ id, action: input.action, dedupeKey: input.dedupeKey });
      return true;
    }),
    recordRunAuditEvent: recordRunAuditEventMock,
    getRootDir: vi.fn(() => "spec-change-project"),
    getTasksDir: vi.fn(() => ""),
    getTaskWorkflowSelection: vi.fn(() => undefined),
    getWorkflowDefinition: vi.fn(async () => null),
    workflowDefinitionEpoch: vi.fn(() => 0),
    withPlanningLifecycleLock: vi.fn(async (_id: string, callback: () => Promise<unknown>) => callback()),
  } as unknown as TaskStore;
  resolveWorkflowIrForTaskMock.mockResolvedValue(WORK_IR);
  return {
    task,
    store,
    logged,
    updates,
    manager: new SelfHealingManager(store, { rootDir: "/repo", ...managerOptions }),
  };
}

function auditRows(type: string) {
  return recordRunAuditEventMock.mock.calls
    .map((call) => call[0] as Record<string, unknown>)
    .filter((row) => row.mutationType === type);
}

describe("reconcileSpecChangeReplanRequests", () => {
  it("re-applies the re-entry when the status write did not stick", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates, logged, task } = harness();

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(1);

    expect(task.status).toBe("needs-replan");
    expect(updates).toHaveLength(1);
    expect(updates[0]!.patch.status).toBe("needs-replan");
    expect(updates[0]!.patch.sourceMetadataPatch).toMatchObject({
      specChangeReplanRequest: { commentId: "cmt-1", source: "dashboard-comment", attempts: 2 },
    });
    // The same History sentence the inline write publishes, under the same dedupe key.
    expect(logged.some((entry) => entry.dedupeKey === "spec-change-reentry:RUFU-816-T1:cmt-1")).toBe(true);
    const rows = auditRows("task:spec-change-reentry");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({
      taskId: "RUFU-816-T1", commentId: "cmt-1", source: "sweep", attempts: 2, outcome: "requeued",
    });
  });

  it("skips silently when the request is already satisfied (status needs-replan)", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates } = harness({ status: "needs-replan" });

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);

    expect(updates).toHaveLength(0);
    expect(recordRunAuditEventMock).not.toHaveBeenCalled();
  });

  it("holds a user-paused card and reports the fixed refusal, deduped per card and reason", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates } = harness({ userPaused: true });

    await manager.reconcileSpecChangeReplanRequests();
    await manager.reconcileSpecChangeReplanRequests();

    expect(updates).toHaveLength(0);
    const rows = auditRows("task:spec-change-reentry-no-action");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toMatchObject({ taskId: "RUFU-816-T1", reason: "user-paused" });
  });

  it("stands down while a planning or execution session owns the card", async () => {
    recordRunAuditEventMock.mockClear();
    const planningIds = new Set(["RUFU-816-T1"]);
    const { manager, updates } = harness({}, {}, { getPlanningTaskIds: () => planningIds });

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(updates).toHaveLength(0);
    expect(auditRows("task:spec-change-reentry-no-action")[0]!.metadata).toMatchObject({ reason: "live-session" });
  });

  it("never re-admits a card sitting in a terminal-role column", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates } = harness({ column: "done" });

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(updates).toHaveLength(0);
    expect(auditRows("task:spec-change-reentry-no-action")[0]!.metadata).toMatchObject({ reason: "terminal-lane" });
  });

  it("stops at the attempt bound instead of retrying forever", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates } = harness({
      sourceMetadata: {
        specChangeReplanRequest: { ...EPISODE, attempts: 3 },
      },
    });

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(updates).toHaveLength(0);
    expect(auditRows("task:spec-change-reentry-no-action")[0]!.metadata).toMatchObject({
      reason: "attempt-budget-exhausted", attempts: 3,
    });
  });

  it("reports signature-drift when the episode vanished under the re-read", async () => {
    recordRunAuditEventMock.mockClear();
    const ctx = harness();
    // The scan sees the episode; the authoritative re-read does not.
    ctx.store.getTask.mockResolvedValueOnce({
      ...(ctx.task as Record<string, unknown>),
      sourceMetadata: {},
    } as unknown as Task);

    await expect(ctx.manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(ctx.updates).toHaveLength(0);
    expect(auditRows("task:spec-change-reentry-no-action")[0]!.metadata).toMatchObject({ reason: "signature-drift" });
  });

  it("repairs even when the audit sink throws (bounded seam, AC4)", async () => {
    recordRunAuditEventMock.mockClear();
    recordRunAuditEventMock.mockRejectedValueOnce(new Error("hostile sink"));
    const { manager, updates, task } = harness();

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(1);
    expect(task.status).toBe("needs-replan");
    expect(updates).toHaveLength(1);
  });

  it("never writes for a card without the episode key (ordinary cards are untouched)", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates } = harness({ sourceMetadata: {} });

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(updates).toHaveLength(0);
    expect(recordRunAuditEventMock).not.toHaveBeenCalled();
  });

  /*
  FNXC:SpecChangeReentry 2026-12-16-15:37 (RUFU-816):
  Code review P0: a fulfilled request must never be re-applied. The re-entry patch retired both
  approval carriers and superseded every plan-review row in the same atomic write as the episode, so
  a fresh carrier or a non-superseded plan-review row postdates the request — the replan cycle
  already ran and the sweep must make ZERO writes and emit no row.
  */
  it("treats a fulfilled request (fresh approval, status null) as satisfied and makes zero writes", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates } = harness({
      status: null as unknown as string,
      approvedPlanFingerprint: "sha256:fresh",
      workflowStepResults: [{
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        completedAt: "2026-12-16T11:00:00.000Z",
      }],
    });

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(updates).toHaveLength(0);
    expect(recordRunAuditEventMock).not.toHaveBeenCalled();
  });

  it("treats a re-armed approval hold (awaiting-approval) as fulfilled and makes zero writes", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, updates } = harness({
      status: "awaiting-approval",
      awaitingApprovalReason: "plan-review",
    });

    await expect(manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(updates).toHaveLength(0);
    expect(recordRunAuditEventMock).not.toHaveBeenCalled();
  });

  it("re-asserts the terminal lane at the write point from the fresh row (code review P2)", async () => {
    recordRunAuditEventMock.mockClear();
    const ctx = harness();
    // The scan sees the card in `todo`, but the authoritative re-read under the lock sees `done`.
    ctx.store.getTask.mockResolvedValueOnce({ ...ctx.task, column: "done" } as unknown as Task);

    await expect(ctx.manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(ctx.updates).toHaveLength(0);
    expect(auditRows("task:spec-change-reentry-no-action")[0]!.metadata).toMatchObject({ reason: "terminal-lane" });
  });

  it("refuses with lane-unknown when the workflow IR cannot be resolved at the write point", async () => {
    recordRunAuditEventMock.mockClear();
    const ctx = harness();
    resolveWorkflowIrForTaskMock.mockRejectedValue(new Error("ir unreadable"));

    await expect(ctx.manager.reconcileSpecChangeReplanRequests()).resolves.toBe(0);
    expect(ctx.updates).toHaveLength(0);
    expect(auditRows("task:spec-change-reentry-no-action")[0]!.metadata).toMatchObject({ reason: "lane-unknown" });
  });
});
