import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Settings, Task, TaskStore } from "@fusion/core";

/*
FNXC:TaskWedgeNotifications 2026-09-03-02:39 (RUFU-180):
Symptom harness (B): a review-lane card whose merge refusal left it with null status, no pausedReason
and no error sits in review with NOTHING further ever written to its row, so no task-updated/task-moved
event can ever wake the notifier. The only production path left for that standing condition is this
bounded self-healing sweep, exercised here with NO event at all — driven straight through
`reconcileReviewStallWedgeNotifications()` with a real NotificationService attached (pattern:
`self-healing-pending-wedge-notification.test.ts`).

This file is also the non-quarantined mirror of the sweep behavior the quarantined
`self-healing-pending-wedge-notification.test.ts` covers for pending marks: that file is excluded from
the `engine-default` project by the quarantine ledger, so acceptance for the NEW sweep must live in a
file the merge gate actually runs.
*/
const { getActiveNotificationServiceMock, auditorAuditMock } = vi.hoisted(() => ({
  getActiveNotificationServiceMock: vi.fn(),
  auditorAuditMock: vi.fn(async () => undefined),
}));
vi.mock("../util/notifier.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../util/notifier.js")>();
  return {
    ...actual,
    getActiveNotificationService: getActiveNotificationServiceMock,
    /*
    FNXC:WedgeNotificationRouting 2026-12-11-00:52 (RUFU-720):
    The sweep now resolves the service by project id. Tests keep driving resolution
    through the SAME hoisted mock, so the delegating resolver forwards the project id
    and each case controls which project answers (or that none does).
    */
    getNotificationServiceForProject: (projectId?: string) => getActiveNotificationServiceMock(projectId),
  };
});
/*
FNXC:TaskWedgeNotifications 2026-09-03-03:41 (RUFU-180):
`reconcilePendingWedgeNotifications` audits through createRunAuditor; the mirror restart case
inspects those rows, so the factory is intercepted the same way the quarantined
`self-healing-pending-wedge-notification.test.ts` does it. The Step-3 discovery sweep above is
unaffected: `emitBoundedRunAudit` writes the store sink directly (proven by the hostile-sink case).
*/
vi.mock("../util/run-audit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../util/run-audit.js")>();
  return { ...actual, createRunAuditor: vi.fn(() => ({ database: auditorAuditMock })) };
});

import { SelfHealingManager } from "../self-healing.js";
import { NotificationService } from "../notification/notification-service.js";

const GATE_PENDING_REASON = "task has enabled pre-merge workflow steps that never ran";

function stalledTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    column: "in-review",
    status: null,
    paused: false,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    updatedAt: new Date(Date.now() - 60_000).toISOString(),
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [],
    stallReason: {
      code: "pre-merge-gate-pending",
      reason: GATE_PENDING_REASON,
      observedAt: new Date(Date.now() - 45_000).toISOString(),
    },
    ...overrides,
  } as Task;
}

function createHarness(task: Task, settings: Partial<Settings> = {}) {
  let current = task;
  const dispatch = vi.fn(async () => ({ success: true, providerId: "test" }));
  const sendMessageOnce = vi.fn(async () => ({ message: {} as unknown, inserted: true }));
  const recordRunAuditEvent = vi.fn(async () => undefined);
  let episodeSeq = 0;

  const store = Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => ({
      globalPause: false,
      enginePaused: false,
      ntfyEnabled: true,
      ntfyTopic: "test",
      ...settings,
    } as Settings)),
    getTask: vi.fn(async () => current),
    listTasks: vi.fn(async () => [current]),
    recordRunAuditEvent,
    claimTaskWedgeNotificationEpisode: vi.fn(async (taskId: string, reasonKey: string | null) => {
      const prior = current.wedgeNotification;
      if (reasonKey === null) {
        if (!prior || prior.status === "resolved") return { claimed: false };
        current = { ...current, wedgeNotification: { ...prior, status: "resolved", transitionedAt: new Date().toISOString() } };
        return { claimed: false };
      }
      if (prior?.status === "active" && prior.reasonKey === reasonKey) return { claimed: false };
      const episodeId = `ep-${++episodeSeq}`;
      current = {
        ...current,
        wedgeNotification: { reasonKey, episodeId, status: "active", transitionedAt: new Date().toISOString() },
      };
      return { claimed: true, episodeId };
    }),
    markTaskWedgeNotificationPending: vi.fn(async (
      taskId: string,
      descriptor: { reasonKey: string; source: "auto" | "supplied"; reason: string; action: string },
    ) => {
      const since = new Date().toISOString();
      const prior = current.wedgeNotification;
      if (prior?.status === "active" && prior.reasonKey === descriptor.reasonKey) {
        return { since: prior.pending?.since ?? since, armed: false, restamped: false };
      }
      if (prior?.pending?.reasonKey === descriptor.reasonKey) {
        return { since: prior.pending.since, armed: false, restamped: false };
      }
      current = {
        ...current,
        wedgeNotification: prior
          ? { ...prior, pending: { since, ...descriptor } }
          : {
              reasonKey: descriptor.reasonKey,
              episodeId: "",
              status: "resolved",
              transitionedAt: since,
              pending: { since, ...descriptor },
            },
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
    on: vi.fn(),
    off: vi.fn(),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore;

  const service = new NotificationService(store as never, {
    messageStore: { on: () => undefined, sendMessageOnce: sendMessageOnce as never } as never,
    wedgeNotificationSettleMs: 1_000,
  });
  service.registerProvider({ getProviderId: () => "test", isEventSupported: () => true, sendNotification: dispatch });

  return {
    service,
    store,
    dispatch,
    sendMessageOnce,
    recordRunAuditEvent,
    getTask: () => current,
    manager: () => new SelfHealingManager(store, { rootDir: "/repo", projectId: "proj-a" }),
  };
}

describe("reconcile review stall wedge notifications", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActiveNotificationServiceMock.mockReset();
  });

  it("discovers a standing review-lane stall with no event and announces it exactly once", async () => {
    vi.useFakeTimers();
    const h = createHarness(stalledTask("FN-STAND-GATE"));
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);
    const manager = h.manager();

    // Pass 1 marks the durable hold and arms the settle window; nothing is delivered yet.
    await expect(manager.reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.getTask().wedgeNotification?.pending?.reasonKey).toBe("stall:pre-merge-gate-pending");

    // The settle window elapses; the pending completion reclassifies with the composed authority and delivers.
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledWith("task-wedged", expect.objectContaining({ taskId: "FN-STAND-GATE" }));
    expect(h.sendMessageOnce).toHaveBeenCalledTimes(1);
    const mail = (h.sendMessageOnce as unknown as { mock: { calls: Array<[Record<string, unknown>, string]> } }).mock.calls[0]![0];
    expect(mail.metadata).toEqual(expect.objectContaining({ kind: "task-wedge", taskId: "FN-STAND-GATE", wedgeReason: "stall:pre-merge-gate-pending" }));
    expect(typeof mail.content).toBe("string");
    expect(mail.content as string).toContain(GATE_PENDING_REASON);
    expect(mail.content as string).toMatch(/reset the card to todo/i);

    // Repeated passes on the unchanged state must never become a second alert (storm bound).
    await manager.reconcileReviewStallWedgeNotifications();
    await manager.reconcileReviewStallWedgeNotifications();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.sendMessageOnce).toHaveBeenCalledTimes(1);

    await h.service.stop();
    vi.useRealTimers();
  });

  it("audits each candidate with ids, counts, and outcomes only", async () => {
    const h = createHarness(stalledTask("FN-STAND-AUDIT"));
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await h.manager().reconcileReviewStallWedgeNotifications();

    expect(h.recordRunAuditEvent).toHaveBeenCalledTimes(1);
    const row = (h.recordRunAuditEvent as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls[0]![0];
    expect(row).toEqual(expect.objectContaining({
      agentId: "self-healing",
      mutationType: "task:reconcile-review-stall-notification",
      target: "FN-STAND-AUDIT",
    }));
    expect(row.metadata).toEqual(expect.objectContaining({
      taskId: "FN-STAND-AUDIT",
      reasonKey: "stall:pre-merge-gate-pending",
    }));
    expect(typeof row.metadata.outcome).toBe("string");
    expect(typeof row.metadata.stallAgeMs).toBe("number");
    // The blocker sentence lives on the task row and the mailbox message, never in run-audit metadata.
    expect(JSON.stringify(row.metadata)).not.toContain(GATE_PENDING_REASON);
    await h.service.stop();
  });

  it("never selects a dependency-blocker card", async () => {
    const h = createHarness(stalledTask("FN-STAND-DEP", {
      column: "todo",
      status: "blocked" as Task["status"],
      stallReason: { code: "dependency-blocker", reason: "waiting on FN-BLOCKER", observedAt: new Date().toISOString() },
    }));
    const spy = vi.spyOn(h.service, "notifyTaskStallWedgeWithCause");
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(0);
    expect(spy).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.sendMessageOnce).not.toHaveBeenCalled();
    expect(h.recordRunAuditEvent).not.toHaveBeenCalled();
    await h.service.stop();
  });

  it("delivers nothing for a paused review card that still carries an alertable stall code", async () => {
    // The sweep selects by code alone, but the paused/awaiting-input world owns its own announcement:
    // the service must suppress and leave NO pending hold behind.
    const h = createHarness(stalledTask("FN-STAND-PAUSED", { paused: true }));
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.sendMessageOnce).not.toHaveBeenCalled();
    expect(h.store.markTaskWedgeNotificationPending).not.toHaveBeenCalled();
    expect(h.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ taskId: "FN-STAND-PAUSED", outcome: "unavailable" }),
    }));
    await h.service.stop();
  });

  /*
  FNXC:TaskWedgeNotifications 2026-09-03-08:18 (RUFU-180 code-review):
  Enumerated symptom assertion — "the same card with a live recovery owner emits nothing at all".
  Recovery ownership is NOT a stall-derivation suppression: `deriveTaskStallReason` never reads
  `nextRecoveryAt`/`recoveryRetryCount`, so the sweep legitimately selects the row and the withhold
  belongs to `NotificationService`'s `describeTaskRecoveryOwner` gate. Non-vacuous control: the first
  case in this file delivers for the identical row WITHOUT these two fields, so silence here can only
  come from the recovery-owner gate, and the service spy proves the candidate was actually classified
  rather than filtered out of the sweep.
  */
  it("delivers nothing for a stalled review card a live recovery owner already owns", async () => {
    const h = createHarness(stalledTask("FN-STAND-RECOVERY-OWNER", {
      recoveryRetryCount: 1,
      nextRecoveryAt: new Date(Date.now() + 60_000).toISOString(),
    }));
    const spy = vi.spyOn(h.service, "notifyTaskStallWedgeWithCause");
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.sendMessageOnce).not.toHaveBeenCalled();
    expect(h.store.markTaskWedgeNotificationPending).not.toHaveBeenCalled();
    expect(h.getTask().wedgeNotification).toBeUndefined();
    expect(h.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ taskId: "FN-STAND-RECOVERY-OWNER", outcome: "unavailable", unavailableCause: "scheduled-recovery-owner" }),
    }));
    await h.service.stop();
  });

  /*
  FNXC:StallWedgeWithholdProof 2026-12-18-04:52 (RUFU-488):
  The symptom verification, encoded. Measured 2026-10-02: 112 `unavailable` rows across 29 distinct
  review cards in four hours, zero `delivered`, because a bare `retry` classification silenced the
  alert for a recovery that was never scheduled. This card is that exact shape - a failed review card
  with an opaque terminal error, a hydrated merge-blocker stall, and NO claim and NO scheduled owner -
  and it must announce itself once under the existing storm controls, with every declining row
  naming its cause.
  */
  it("delivers the measured symptom shape: a failed stall card with no claim announces itself exactly once", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const h = createHarness(stalledTask("FN-STAND-SYMPTOM", {
      status: "failed" as Task["status"],
      error: "opaque terminal failure",
      mergeRetries: 5,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      stallReason: { code: "merge-blocker", reason: "the review lane refuses to merge this card", observedAt: new Date(now - 45_000).toISOString() },
    }));
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    // Pass 1 arms the settle window: the row names the cause, never a bare "unavailable".
    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ taskId: "FN-STAND-SYMPTOM", outcome: "unavailable", unavailableCause: "settle-window-armed" }),
    }));

    // The settle window elapses: the card DELIVERS - the measured 29-card window never did.
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.dispatch).toHaveBeenCalledWith("task-wedged", expect.objectContaining({ taskId: "FN-STAND-SYMPTOM" }));
    expect(h.sendMessageOnce).toHaveBeenCalledTimes(1);

    // Re-pass: the active episode collapses the repeat (storm bound); no second hand-off.
    await h.manager().reconcileReviewStallWedgeNotifications();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.sendMessageOnce).toHaveBeenCalledTimes(1);

    // Guard: every declining row for this card names its cause - no bare "unavailable" for a card
    // that has neither a claim nor a scheduled owner.
    const rows = (h.recordRunAuditEvent.mock.calls as unknown as Array<[{ metadata?: Record<string, unknown> }]>)
      .map(([event]) => event.metadata)
      .filter((metadata): metadata is Record<string, unknown> => metadata != null && metadata.taskId === "FN-STAND-SYMPTOM");
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      if (row.outcome === "unavailable") expect(row.unavailableCause).toBeDefined();
    }
    await h.service.stop();
    vi.useRealTimers();
  });

  it("reports withheld-for-owned-recovery with the claim cause and sends nothing when a claim is outstanding", async () => {
    /*
    FNXC:StallWedgeWithholdProof 2026-12-18-04:52 (RUFU-488):
    The paired control for the symptom case: the SAME card carrying an outstanding terminal-failure
    claim. Silence is earned here - a recovery pass is mid-flight - and the row says so with a named
    outcome and cause instead of the old bare "unavailable".
    */
    const now = Date.now();
    const h = createHarness(stalledTask("FN-STAND-CLAIMED", {
      status: "failed" as Task["status"],
      error: "opaque terminal failure",
      mergeRetries: 5,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
      stallReason: { code: "merge-blocker", reason: "the review lane refuses to merge this card", observedAt: new Date(now - 45_000).toISOString() },
      wedgeNotification: {
        reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: new Date(now - 1_000).toISOString(),
        autoRecovery: {
          attempts: 1,
          lastAttemptAt: new Date(now - 500).toISOString(),
          lastApplyStartedAt: new Date(now - 500).toISOString(),
          applyToken: "token-1",
        },
      },
    }));
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({
        taskId: "FN-STAND-CLAIMED",
        outcome: "withheld-for-owned-recovery",
        unavailableCause: "auto-recovery-claim-outstanding",
      }),
    }));
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.sendMessageOnce).not.toHaveBeenCalled();
    await h.service.stop();
  });

  it("still credits the convergence-escalation mailbox notice for a card refused for ownership", async () => {
    /*
    FNXC:StallWedgeWithholdProof 2026-12-18-04:52 (RUFU-488):
    The RUFU-371 widening: a card relabelled `withheld-for-owned-recovery` must not silently lose
    its operator notice. The convergence-escalated class gets its idempotent mailbox notice on the
    ownership refusal exactly as it did on the old bare "unavailable".
    */
    const now = Date.now();
    const escalatedTask = stalledTask("FN-STAND-ESCALATED-CLAIMED", {
      status: "failed" as Task["status"],
      error: "opaque terminal failure",
      reviewConvergenceStage: 3,
      reviewConvergenceEscalationCount: 1,
      stallReason: { code: "merge-blocker", reason: "Code Review produced no verdict", observedAt: new Date(now - 1_000).toISOString() },
      wedgeNotification: {
        reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: new Date(now - 1_000).toISOString(),
        autoRecovery: {
          attempts: 1,
          lastAttemptAt: new Date(now - 500).toISOString(),
          lastApplyStartedAt: new Date(now - 500).toISOString(),
          applyToken: "token-1",
        },
      },
    });
    const h = createHarness(escalatedTask);
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);
    const manager = new SelfHealingManager(h.store, {
      rootDir: "/repo",
      messageStore: { sendMessageOnce: h.sendMessageOnce },
    } as never);

    await expect(manager.reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    const noticeKeys = h.sendMessageOnce.mock.calls.map(([, key]) => String(key));
    expect(noticeKeys.filter((key) => key.includes("system:review-convergence-escalation:FN-STAND-ESCALATED-CLAIMED:3:"))).toHaveLength(1);
    const row = (h.recordRunAuditEvent.mock.calls as unknown as Array<[{ metadata?: Record<string, unknown> }]>)
      .map(([event]) => event.metadata)
      .find((metadata) => metadata?.reasonKey === "stall:merge-blocker");
    expect(row).toMatchObject({ outcome: "withheld-for-owned-recovery", unavailableCause: "auto-recovery-claim-outstanding", notice: "inserted" });
    await h.service.stop();
  });

  it("still completes and delivers when the audit sink rejects (FN-9175 hostile sink)", async () => {
    vi.useFakeTimers();
    const h = createHarness(stalledTask("FN-STAND-SINK-THROWS"));
    h.store.recordRunAuditEvent = vi.fn(async () => {
      throw new Error("audit sink down");
    });
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    await h.service.stop();
    vi.useRealTimers();
  });

  it("still completes and delivers when the store has no audit sink at all", async () => {
    vi.useFakeTimers();
    const h = createHarness(stalledTask("FN-STAND-SINK-ABSENT"));
    (h.store as { recordRunAuditEvent?: unknown }).recordRunAuditEvent = undefined;
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    await h.service.stop();
    vi.useRealTimers();
  });

  it("defers the candidate and still audits when no notification service is active", async () => {
    getActiveNotificationServiceMock.mockReturnValue(undefined);
    const h = createHarness(stalledTask("FN-STAND-DEFERRED"));

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ taskId: "FN-STAND-DEFERRED", outcome: "deferred" }),
    }));
    // RUFU-488: `deferred` and `failed` are sweep-local dispositions and carry no dispatch cause.
    const deferredRow = (h.recordRunAuditEvent.mock.calls as unknown as Array<[{ metadata?: Record<string, unknown> }]>)
      .map(([event]) => event.metadata)
      .find((metadata) => metadata?.taskId === "FN-STAND-DEFERRED");
    expect(deferredRow && "unavailableCause" in deferredRow).toBe(false);
  });

  it("records a failed outcome without rejecting when the service throws", async () => {
    getActiveNotificationServiceMock.mockReturnValue({
      notifyTaskStallWedgeWithCause: vi.fn(async () => {
        throw new Error("service unavailable");
      }),
    });
    const h = createHarness(stalledTask("FN-STAND-THROW"));

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ taskId: "FN-STAND-THROW", outcome: "failed" }),
    }));
    // RUFU-488: a throwing dispatch carries no cause - the sweep's own `failed` disposition stands.
    const throwRow = (h.recordRunAuditEvent.mock.calls as unknown as Array<[{ metadata?: Record<string, unknown> }]>)
      .map(([event]) => event.metadata)
      .find((metadata) => metadata?.taskId === "FN-STAND-THROW");
    expect(throwRow && "unavailableCause" in throwRow).toBe(false);
  });

  it("selects candidates by the stall code alone, never by a review-column literal", async () => {
    // A workflow-renamed review lane: the authority already resolved lane membership into the code,
    // so the sweep must announce it without ever reading the column name.
    const h = createHarness(stalledTask("FN-STAND-RENAMED", { column: "waiting-on-human" as Task["column"] }));
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.getTask().wedgeNotification?.pending?.reasonKey).toBe("stall:pre-merge-gate-pending");
    await h.service.stop();
  });

  it("skips a clean review card that carries no stall reason", async () => {
    const clean = stalledTask("FN-STAND-CLEAN");
    delete (clean as { stallReason?: unknown }).stallReason;
    const h = createHarness(clean);
    const spy = vi.spyOn(h.service, "notifyTaskStallWedgeWithCause");
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(0);
    expect(spy).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(h.recordRunAuditEvent).not.toHaveBeenCalled();
    await h.service.stop();
  });

  it("announces a held-human-review stall exactly once ever across two sweep passes over a timer horizon", async () => {
    /*
    FNXC:TaskWedgeNotifications 2026-09-03-03:17 (RUFU-180):
    The data-state matrix's loudest row: a project with autoMerge Off hydrates held-human-review on
    EVERY such card, so a per-tick announcement would storm the board. Both collapse mechanisms —
    the same-key pending mark and the active-episode claim — must hold across passes: pass one
    announces, pass two (after the settle timer fired and a 10-minute horizon) must add nothing.
    ""exactly one alert ever"" is deliberately asserted via counts, not by pinning the second
    pass's outcome enum, which belongs to the service's suppression contract.
    */
    vi.useFakeTimers();
    const held = stalledTask("FN-STAND-HELD", {
      stallReason: { code: "held-human-review", reason: "auto-merge is held for a human decision while the project keeps review terminal-until-merged", observedAt: new Date().toISOString() },
    });
    const h = createHarness(held);
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(h.sendMessageOnce).toHaveBeenCalledTimes(1);
    const row = await h.store.getTask("FN-STAND-HELD");
    expect(row?.wedgeNotification).toMatchObject({ status: "active", reasonKey: "stall:held-human-review" });
    expect(row?.wedgeNotification?.pending).toBeUndefined();
    await h.service.stop();
    vi.useRealTimers();
  });

  it("mirrors the quarantined restart lifecycle: a persisted stall-key pending hold survives the sweep as a restamped hold, then delivers exactly once", async () => {
    /*
    FNXC:TaskWedgeNotifications 2026-09-03-03:41 (RUFU-180):
    Non-quarantined mirror of the acceptance case added to
    `self-healing-pending-wedge-notification.test.ts` (file excluded by the quarantine ledger, so
    this lane must carry the same guarantee): a review-lane card that persisted its pending marker
    with a `stall:` reasonKey before a restart must be RE-CLASSIFIED by the composed classifier in
    runPendingWedgeCompletion — the legacy-only answer for a null-status row is null, which cleared
    the hold and silently dropped the operator's only alert. Hold kept (rearmed), delivered once
    after the horizon, no other stall-typed audit event from this sweep.
    */
    auditorAuditMock.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-03T12:00:00.000Z"));
    const since = new Date(Date.now() - 5_000).toISOString();
    let task = {
      id: "FN-WEDGE-STALL-RESTART",
      title: "FN-WEDGE-STALL-RESTART",
      description: "",
      column: "in-review",
      status: null,
      paused: false,
      dependencies: [],
      steps: [],
      currentStep: 0,
      log: [],
      createdAt: since,
      updatedAt: since,
      stallReason: { code: "merge-blocker", reason: "the review lane refuses to merge this card: contract tests are red on the branch", observedAt: since },
      wedgeNotification: {
        reasonKey: "stall:merge-blocker",
        episodeId: "",
        status: "resolved",
        transitionedAt: since,
        pending: {
          since,
          reasonKey: "stall:merge-blocker",
          source: "auto",
          reason: "the review lane refuses to merge this card: contract tests are red on the branch",
          action: "Fix the named merge blocker on the branch and let the review lane re-attempt the merge.",
        },
      },
    } as unknown as Task;
    const dispatch = vi.fn(async () => ({ success: true, providerId: "test" }));
    const sendMessageOnce = vi.fn(async () => ({ message: {} as unknown, inserted: true }));
    const store = Object.assign(new EventEmitter(), {
      getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false, ntfyEnabled: true, ntfyTopic: "test", wedgeNotificationSettleMs: 1_000, maintenanceIntervalMs: 1_000 } as Settings)),
      getTask: vi.fn(async () => task),
      listTasks: vi.fn(async () => [task]),
      markTaskWedgeNotificationPending: vi.fn(async (_id: string, descriptor: { reasonKey: string; source: "auto" | "supplied"; reason: string; action: string }) => {
        const restamped = new Date().toISOString();
        task = { ...task, wedgeNotification: { ...task.wedgeNotification!, pending: { since: restamped, ...descriptor } } };
        return { since: restamped, armed: true, restamped: true };
      }),
      clearTaskWedgeNotificationPending: vi.fn(async () => {
        const { pending: _pending, ...wedge } = task.wedgeNotification!;
        task = { ...task, wedgeNotification: wedge };
        return true;
      }),
      claimTaskWedgeNotificationEpisode: vi.fn(async (taskId: string, reasonKey: string | null) => {
        if (reasonKey === null) return { claimed: false };
        task = { ...task, wedgeNotification: { reasonKey, episodeId: `${taskId}:${reasonKey}`, status: "active", transitionedAt: new Date().toISOString() } };
        return { claimed: true, episodeId: `${taskId}:${reasonKey}` };
      }),
      on: vi.fn(),
      off: vi.fn(),
      // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
      workflowDefinitionEpoch: vi.fn(() => 0),
    }) as unknown as TaskStore;
    const service = new NotificationService(store as never, {
      messageStore: { on: () => undefined, sendMessageOnce: sendMessageOnce as never } as never,
      wedgeNotificationSettleMs: 1_000,
    });
    service.registerProvider({ getProviderId: () => "test", isEventSupported: () => true, sendNotification: dispatch });
    await service.start();
    getActiveNotificationServiceMock.mockReturnValue(service);
    const manager = new SelfHealingManager(store, { rootDir: "/repo" });

    await expect(manager.reconcilePendingWedgeNotifications()).resolves.toBe(1);
    expect(dispatch).not.toHaveBeenCalled();
    expect(task.wedgeNotification?.pending).toBeDefined();
    expect(auditorAuditMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "task:reconcile-pending-wedge-notification",
      metadata: expect.objectContaining({ taskId: "FN-WEDGE-STALL-RESTART", reasonKey: "stall:merge-blocker", outcome: "rearmed" }),
    }));

    await vi.advanceTimersByTimeAsync(1_001);
    await manager.reconcilePendingWedgeNotifications();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(sendMessageOnce).toHaveBeenCalledTimes(1);
    expect(task.wedgeNotification?.pending).toBeUndefined();
    expect(auditorAuditMock).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ outcome: "delivered" }) }));

    const auditTypes = (auditorAuditMock.mock.calls as unknown as Array<[{ type?: string }]>).map(([event]) => event.type);
    expect(auditTypes.filter((type) => String(type).includes("stall"))).toEqual([]);
    await service.stop();
    vi.useRealTimers();
  });
});

/*
FNXC:ReviewEscalationNotice 2026-09-28-07:34 (RUFU-371):
The class RUFU-180 could not announce: a review-convergence escalation. Measured for RUFU-281 — parked since
2026-09-24T19:40Z, `reviewConvergenceStage=3`, `reviewConvergenceEscalationCount=1` — six sweep passes in one
day were each recorded as `outcome:"unavailable"` with `stallAgeMs: 0`, and no artifact reached the operator.
The sweep must (a) report the age from durable lane-entry evidence rather than the observation stamp the stall
authority rewrites on every pass, and (b) hand this one class to the operator through the idempotent mailbox,
because the wedge service has no episode to attach it to.
*/
describe("convergence-escalated review park (RUFU-371)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActiveNotificationServiceMock.mockReset();
  });

  it("reports the real multi-day age and delivers the operator notice the wedge service could not", async () => {
    const now = Date.now();
    const escalatedTask = stalledTask("FN-STAND-ESCALATED", {
      columnMovedAt: new Date(now - 72 * 60 * 60 * 1000).toISOString(),
      reviewConvergenceStage: 3,
      reviewConvergenceEscalationCount: 1,
      stallReason: {
        code: "merge-blocker",
        reason: "Code Review produced no verdict",
        // The stall authority re-stamps this every observation: the source of the old `stallAgeMs: 0`.
        observedAt: new Date(now - 1_000).toISOString(),
      },
    });
    const h = createHarness(escalatedTask);
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);
    const manager = new SelfHealingManager(h.store, {
      rootDir: "/repo",
      messageStore: { sendMessageOnce: h.sendMessageOnce },
    } as never);

    // Pass 1: the service can only arm its settle window, which is exactly the production `unavailable`.
    await expect(manager.reconcileReviewStallWedgeNotifications()).resolves.toBe(1);

    const noticeKeys = h.sendMessageOnce.mock.calls.map(([, key]) => String(key));
    expect(noticeKeys.some((key) => key.includes("system:review-convergence-escalation:FN-STAND-ESCALATED:3:"))).toBe(true);

    const row = (h.recordRunAuditEvent.mock.calls as unknown as Array<[{ metadata?: Record<string, unknown> }]>)
      .map(([event]) => event.metadata)
      .find((metadata) => metadata?.reasonKey === "stall:merge-blocker");
    // FNXC:MailboxNoticeOutcome 2026-11-06-09:34 (RUFU-408): the harness fake reports a fresh insert, so
    // the row records `inserted`; the retired value was `delivered`, which said the same thing either way.
    expect(row).toMatchObject({ outcome: "unavailable", notice: "inserted" });
    // Three days old, not one second: the age is usable for ranking again.
    expect(Number(row?.stallAgeMs)).toBeGreaterThan(71 * 60 * 60 * 1000);
    await h.service.stop();
  });

  it("leaves a non-escalated stall to the wedge service with no extra notice", async () => {
    const h = createHarness(stalledTask("FN-STAND-PLAIN", {
      stallReason: {
        code: "merge-blocker",
        reason: "Merge refusal",
        observedAt: new Date(Date.now() - 1_000).toISOString(),
      },
    }));
    await h.service.start();
    getActiveNotificationServiceMock.mockReturnValue(h.service);

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(h.sendMessageOnce).not.toHaveBeenCalled();
    const row = (h.recordRunAuditEvent.mock.calls as unknown as Array<[{ metadata?: Record<string, unknown> }]>)
      .map(([event]) => event.metadata)
      .find((metadata) => metadata?.reasonKey === "stall:merge-blocker");
    expect(row && "notice" in row).toBe(false);
    await h.service.stop();
  });
});

/*
FNXC:WedgeNotificationRouting 2026-12-11-00:52 (RUFU-720):
Symptom-verification cases for the routing defect: the old sweep resolved the module-global
service pointer, so a foreign project's service received this project's candidates and its
foreign project-scoped store answered TaskNotFoundError for LIVE rows - the alert died with
"wedge live-read failed (not found)". Case 2 is the reproduction that fails against the
pre-fix code: with only proj-b's service answerable, the foreign service MUST NOT be called.
*/
describe("project-scoped stall notification routing (RUFU-720)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getActiveNotificationServiceMock.mockReset();
  });

  it("resolves the candidate's own project's service and delivers through it", async () => {
    vi.useFakeTimers();
    const h = createHarness(stalledTask("FN-ROUTING-A"));
    await h.service.start();
    getActiveNotificationServiceMock.mockImplementation((projectId?: string) =>
      (projectId === "proj-a" ? h.service : undefined));
    const spy = vi.spyOn(h.service, "notifyTaskStallWedgeWithCause");

    // Pass 1 arms the durable pending hold through the proj-a service.
    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0]![0] as Task).id).toBe("FN-ROUTING-A");

    // After the settle window the same proj-a service delivers the alert.
    await vi.advanceTimersByTimeAsync(1_001);
    expect(h.dispatch).toHaveBeenCalledWith("task-wedged", expect.objectContaining({ taskId: "FN-ROUTING-A" }));
    expect(h.sendMessageOnce).toHaveBeenCalledTimes(1);
    await h.service.stop();
    vi.useRealTimers();
  });

  it("never calls a foreign project's service for this project's candidate; the sweep defers and still audits", async () => {
    const h = createHarness(stalledTask("FN-ROUTING-FOREIGN"));
    const foreignNotify = vi.fn(async () => "delivered" as const);
    const foreignService = { notifyTaskStallWedgeWithCause: foreignNotify };
    getActiveNotificationServiceMock.mockImplementation((projectId?: string) =>
      (projectId === "proj-b" ? (foreignService as never) : undefined));

    await expect(h.manager().reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    expect(foreignNotify).not.toHaveBeenCalled();
    expect(h.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
      metadata: expect.objectContaining({ taskId: "FN-ROUTING-FOREIGN", outcome: "deferred" }),
    }));
  });

  it("two managers with two services each dispatch only their own project's stalled card exactly once", async () => {
    const ha = createHarness(stalledTask("FN-ROUTING-A2"));
    const hb = createHarness(stalledTask("FN-ROUTING-B2"));
    await ha.service.start();
    await hb.service.start();
    const spyA = vi.spyOn(ha.service, "notifyTaskStallWedgeWithCause");
    const spyB = vi.spyOn(hb.service, "notifyTaskStallWedgeWithCause");
    getActiveNotificationServiceMock.mockImplementation((projectId?: string) => {
      if (projectId === "proj-a") return ha.service;
      if (projectId === "proj-b") return hb.service;
      return undefined;
    });

    const managerA = new SelfHealingManager(ha.store, { rootDir: "/repo", projectId: "proj-a" });
    const managerB = new SelfHealingManager(hb.store, { rootDir: "/repo", projectId: "proj-b" });

    await expect(managerA.reconcileReviewStallWedgeNotifications()).resolves.toBe(1);
    await expect(managerB.reconcileReviewStallWedgeNotifications()).resolves.toBe(1);

    expect(spyA).toHaveBeenCalledTimes(1);
    expect((spyA.mock.calls[0]![0] as Task).id).toBe("FN-ROUTING-A2");
    expect(spyB).toHaveBeenCalledTimes(1);
    expect((spyB.mock.calls[0]![0] as Task).id).toBe("FN-ROUTING-B2");
    await ha.service.stop();
    await hb.service.stop();
  });
});
