import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore } from "@fusion/core";
import {
  PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX,
  isPreMergeStepsNotRunRefusal,
  preMergeGateReseedBudgetParkError,
} from "@fusion/core";

import { NotificationService } from "../notification-service.js";
import {
  classifyTerminalFailureAutoRecoveryForTask,
  describeTaskRecoveryOwner,
  describeTaskWedge,
  shouldWithholdWedgeAlertForAutoRecovery,
} from "../task-wedge-notification.js";

/*
FNXC:GateReseedAbsoluteFloor 2026-12-06-00:23 (RUFU-958):
The exhausted re-seed park must be ALERTABLE on its own key. Every sibling arm in this family was written
for the same two measured costs of falling through to `terminal-failed`: the operator is told "inspect the
task error" for a condition whose whole remedy is one Retry press, and
`classifyTerminalFailureAutoRecoveryForTask` derives `isGenericTerminalFailure` from exactly this reason
key, so automatic recovery claims a card it can only re-refuse and
`shouldWithholdWedgeAlertForAutoRecovery` then mutes the one alert that names the fix. No board surface can
read run-audit, so for this class the alert IS the discovery mechanism.

Delivery is proved through the real NotificationService over a store event, not by calling the descriptor
by hand — a named key that the service never dispatches is exactly the dead affordance RUFU-575 documents.
*/

function parkedTask(overrides: Record<string, unknown> = {}): Task {
  return {
    id: "RUFU-958-WEDGE",
    title: "A card whose unrun gate kept getting re-seeded",
    description: "",
    column: "in-review",
    status: "failed",
    error: preMergeGateReseedBudgetParkError({ gateId: "code-review", attempts: 3 }),
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    columnMovedAt: "2026-12-01T00:00:00.000Z",
    recoveryRetryCount: null,
    nextRecoveryAt: null,
    workflowStepResults: [],
    ...overrides,
  } as unknown as Task;
}

const PARKED_ERROR = preMergeGateReseedBudgetParkError({ gateId: "code-review", attempts: 3 });

describe("re-seed budget wedge descriptor", () => {
  it("names its own key, the gate, the exhausted count and both remedies", () => {
    const wedge = describeTaskWedge(parkedTask());
    expect(wedge?.reasonKey).toBe("pre-merge-gate-reseed-budget-exhausted");
    expect(wedge?.gate).toBe("code-review");
    expect(wedge?.reason).toContain("code-review");
    expect(wedge?.reason).toContain("3 of 3");
    expect(wedge?.action).toContain("Retry");
    expect(wedge?.action).toContain("fn_task_bypass_review");
  });

  it("is NOT withheld by terminal-failure auto-recovery under default settings", () => {
    const task = parkedTask();
    expect(shouldWithholdWedgeAlertForAutoRecovery(task, { autoRecoveryEnabled: true })).toBe(false);
    expect(classifyTerminalFailureAutoRecoveryForTask(task, { autoRecoveryEnabled: true }).action).not.toBe("retry");
  });

  it("is never the merge door's unrun-gate refusal, so the two classes cannot claim one card", () => {
    expect(isPreMergeStepsNotRunRefusal(PARKED_ERROR)).toBe(false);
    expect(describeTaskWedge(parkedTask())?.reasonKey).not.toBe("stall:pre-merge-gate-pending");
  });

  it("is not the class once the card loses the failed status or the sentence", () => {
    expect(describeTaskWedge(parkedTask({ status: null }))?.reasonKey)
      .not.toBe("pre-merge-gate-reseed-budget-exhausted");
    expect(describeTaskWedge(parkedTask({ error: null }))?.reasonKey)
      .not.toBe("pre-merge-gate-reseed-budget-exhausted");
  });

  it("stays silent while a merge or execution retry is still owed", () => {
    const owed = parkedTask({ recoveryRetryCount: 1, nextRecoveryAt: "2099-01-01T00:00:00.000Z" });
    expect(describeTaskRecoveryOwner(owed)).not.toBeNull();
    expect(describeTaskWedge(owed)).toBeNull();
  });

  it("leaves a genuine unrelated terminal failure on the generic key", () => {
    const unrelated = parkedTask({ error: "Something else entirely went wrong" });
    expect(describeTaskWedge(unrelated)?.reasonKey).toBe("terminal-failed");
  });

  it("does not claim a card whose error merely MENTIONS the class", () => {
    // Derived from the park shape, not from prose: RUFU-288 and RUFU-485's shared rule.
    const mentionOnly = parkedTask({
      status: null,
      error: `Operator note: see ${PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX} discussion in the history.`,
    });
    expect(describeTaskWedge(mentionOnly)?.reasonKey).not.toBe("pre-merge-gate-reseed-budget-exhausted");
  });
});

/** Store fake shaped for the wedge-notification path (pattern: merge-not-run-gate-wedge.test.ts). */
function wedgeNotificationHarness(task: Task) {
  let current = task as Task;
  const dispatch = vi.fn(async () => ({ success: true, providerId: "test" }));
  const sendMessageOnce = vi.fn(async () => ({ message: {} as unknown, inserted: true }));
  let episodeSeq = 0;

  const store = Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => ({
      globalPause: false,
      enginePaused: false,
      autoMerge: true,
      ntfyEnabled: true,
      ntfyTopic: "test",
    } as Settings)),
    getTask: vi.fn(async () => current),
    listTasks: vi.fn(async () => [current]),
    recordRunAuditEvent: vi.fn(async () => undefined),
    claimTaskWedgeNotificationEpisode: vi.fn(async (taskId: string, reasonKey: string | null) => {
      const prior = current.wedgeNotification;
      if (reasonKey === null) {
        if (!prior || prior.status === "resolved") return { claimed: false };
        current = { ...current, wedgeNotification: { ...prior, status: "resolved", transitionedAt: new Date().toISOString() } };
        return { claimed: false };
      }
      if (prior?.status === "active" && prior.reasonKey === reasonKey) return { claimed: false };
      current = {
        ...current,
        wedgeNotification: { reasonKey, episodeId: `ep-${++episodeSeq}`, status: "active", transitionedAt: new Date().toISOString() },
      };
      return { claimed: true, episodeId: `ep-${episodeSeq}` };
    }),
    markTaskWedgeNotificationPending: vi.fn(async (
      taskId: string,
      descriptor: { reasonKey: string; source: "auto" | "supplied"; reason: string; action: string },
    ) => {
      const since = new Date().toISOString();
      const prior = current.wedgeNotification;
      if (prior?.status === "active" && prior.reasonKey === descriptor.reasonKey) return { since, armed: false, restamped: false };
      current = {
        ...current,
        wedgeNotification: prior
          ? { ...prior, pending: { since, ...descriptor } }
          : { reasonKey: descriptor.reasonKey, episodeId: "", status: "resolved", transitionedAt: since, pending: { since, ...descriptor } },
      };
      return { since, armed: true, restamped: prior?.pending != null };
    }),
    clearTaskWedgeNotificationPending: vi.fn(async () => {
      const prior = current.wedgeNotification;
      if (!prior?.pending) return false;
      const { pending: _pending, ...withoutPending } = prior;
      current = { ...current, wedgeNotification: withoutPending };
      return true;
    }),
    resolveColumnForRole: vi.fn(async (role: string) => (role === "complete" ? "done" : role === "review" ? "in-review" : undefined)),
    // `on`/`off` stay the real EventEmitter methods here: this test delivers through a store EVENT, so a
    // mocked subscription would mean the service never heard about the wedge at all.
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore;

  const service = new NotificationService(store as never, {
    messageStore: { on: () => undefined, sendMessageOnce: sendMessageOnce as never } as never,
    wedgeNotificationSettleMs: 1_000,
  });
  service.registerProvider({ getProviderId: () => "test", isEventSupported: () => true, sendNotification: dispatch });

  return { service, store, dispatch, sendMessageOnce };
}

describe("re-seed budget wedge delivery", () => {
  it("delivers exactly one push plus one mailbox message naming the gate and the remedy", async () => {
    vi.useFakeTimers();
    const task = parkedTask();
    const h = wedgeNotificationHarness(task);
    try {
      await h.service.start();
      (h.store as unknown as EventEmitter).emit("task:updated", task);
      await vi.advanceTimersByTimeAsync(1_001);

      expect(h.dispatch).toHaveBeenCalledTimes(1);
      const mailCall = (h.sendMessageOnce as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls;
      expect(mailCall).toHaveLength(1);
      const mail = mailCall[0]![0];
      expect(mail.metadata).toEqual(expect.objectContaining({
        kind: "task-wedge",
        taskId: task.id,
        wedgeReason: "pre-merge-gate-reseed-budget-exhausted",
      }));
      const body = String(mail.content);
      expect(body).toContain("code-review");
      expect(body).toContain("3 of 3");
      // The remedy the operator can actually perform is in the body, not only in the descriptor.
      expect(body.toLowerCase()).toContain("retry");

      // Storm bound: the same unchanged state never becomes a second alert.
      (h.store as unknown as EventEmitter).emit("task:updated", task);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(h.dispatch).toHaveBeenCalledTimes(1);
      expect(h.sendMessageOnce).toHaveBeenCalledTimes(1);

      await h.service.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
