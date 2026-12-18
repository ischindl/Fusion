/*
FNXC:StallWedgeWithholdProof 2026-12-18-05:56 (RUFU-488):
The withhold predicate now proves its owner. Measured 2026-10-02: 112 `unavailable` rows across 29
distinct review cards in four hours, zero `delivered`, because a bare `retry` decision - "the budget
would permit an attempt" - silenced the alert for a recovery that was never scheduled. The rule
encoded here: silence requires durable proof of commitment (an outstanding claim, or a delivered
escalation); a bare `retry` with no claim proves nothing. These cases pin the proof matrix AND the
equality guard so `shouldWithholdWedgeAlertForAutoRecovery` and `describeAutoRecoveryOwnershipProof`
can never disagree - the boolean predicate and the tagged result are one decision.
*/
import { describe, expect, it, vi } from "vitest";
import type { Task } from "@fusion/core";
import {
  classifyTerminalFailureAutoRecoveryForTask,
  describeAutoRecoveryOwnershipProof,
  shouldWithholdWedgeAlertForAutoRecovery,
} from "../task-wedge-notification.js";

vi.mock("../../logger.js", () => ({
  schedulerLog: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const NOW = Date.now();
const iso = (ms: number) => new Date(ms).toISOString();

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1",
    title: "Task title",
    description: "Task desc",
    status: null,
    column: "in-review",
    createdAt: iso(0),
    updatedAt: iso(0),
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    ...overrides,
  } as Task;
}

/** The measured 29-card shape: generic terminal failure on a failed card, budget permits, no claim. */
function bareRetryCard(): Task {
  return task({
    status: "failed" as Task["status"],
    error: "opaque terminal failure",
    mergeRetries: 5,
    recoveryRetryCount: undefined,
    nextRecoveryAt: undefined,
  });
}

function cardWithClaim(): Task {
  return task({
    status: "failed" as Task["status"],
    error: "opaque terminal failure",
    mergeRetries: 5,
    wedgeNotification: {
      reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: iso(NOW - 1_000),
      autoRecovery: {
        attempts: 1,
        lastAttemptAt: iso(NOW - 500),
        lastApplyStartedAt: iso(NOW - 500),
        applyToken: "token-1",
      },
    },
  });
}

function cardWithAbandonedClaim(): Task {
  return task({
    status: "failed" as Task["status"],
    error: "opaque terminal failure",
    mergeRetries: 5,
    wedgeNotification: {
      reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: iso(NOW - 120_000),
      autoRecovery: {
        attempts: 1,
        lastAttemptAt: iso(NOW - 120_000),
        lastApplyStartedAt: iso(NOW - 120_000),
        applyToken: "token-1",
      },
    },
  });
}

function cardWithDeliveredEscalation(): Task {
  return task({
    status: "failed" as Task["status"],
    error: "opaque terminal failure",
    mergeRetries: 5,
    wedgeNotification: {
      reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: iso(NOW - 200_000),
      autoRecovery: {
        attempts: 3,
        lastAttemptAt: iso(NOW - 200_000),
        retryAppliedAt: iso(NOW - 200_000),
        exhaustedAt: iso(NOW - 100_000),
        escalationNotifiedAt: iso(NOW - 50_000),
        escalationReason: "budget-exhausted",
      },
    },
  });
}

describe("describeAutoRecoveryOwnershipProof", () => {
  it("proves NOTHING for a bare retry with no claim - the 29-card case that measured silent", () => {
    const card = bareRetryCard();
    expect(classifyTerminalFailureAutoRecoveryForTask(card, { autoRecoveryEnabled: true, now: NOW }))
      .toEqual({ action: "retry", attempt: 1 });
    expect(describeAutoRecoveryOwnershipProof(card, { autoRecoveryEnabled: true, now: NOW })).toBeNull();
    expect(shouldWithholdWedgeAlertForAutoRecovery(card, { autoRecoveryEnabled: true })).toBe(false);
  });

  it("proves auto-recovery-claim-outstanding while a claim is in flight", () => {
    const card = cardWithClaim();
    expect(describeAutoRecoveryOwnershipProof(card, { autoRecoveryEnabled: true, now: NOW })).toBe("auto-recovery-claim-outstanding");
    expect(shouldWithholdWedgeAlertForAutoRecovery(card, { autoRecoveryEnabled: true })).toBe(true);
  });

  it("proves NOTHING once a claim is abandoned past the grace window", () => {
    const card = cardWithAbandonedClaim();
    expect(describeAutoRecoveryOwnershipProof(card, { autoRecoveryEnabled: true, now: NOW })).toBeNull();
    expect(shouldWithholdWedgeAlertForAutoRecovery(card, { autoRecoveryEnabled: true })).toBe(false);
  });

  it("proves auto-recovery-escalation-delivered from the durable escalation stamp", () => {
    const card = cardWithDeliveredEscalation();
    expect(describeAutoRecoveryOwnershipProof(card, { autoRecoveryEnabled: true, now: NOW })).toBe("auto-recovery-escalation-delivered");
    expect(shouldWithholdWedgeAlertForAutoRecovery(card, { autoRecoveryEnabled: true })).toBe(true);
  });

  it("proves nothing when auto-recovery is disabled: the classifier's never-withheld arm is unchanged", () => {
    for (const card of [bareRetryCard(), cardWithClaim(), cardWithAbandonedClaim()]) {
      expect(describeAutoRecoveryOwnershipProof(card, { autoRecoveryEnabled: false, now: NOW })).toBeNull();
      expect(shouldWithholdWedgeAlertForAutoRecovery(card, { autoRecoveryEnabled: false })).toBe(false);
    }
    // A delivered escalation keeps withholding even with the lane off - the old predicate's skip
    // branch was never enabled-gated either, and re-alerting an already-delivered escalation is a
    // duplicate. "Never withheld, unchanged" describes the never-withheld ARM, not this durable proof.
    expect(describeAutoRecoveryOwnershipProof(cardWithDeliveredEscalation(), { autoRecoveryEnabled: false, now: NOW }))
      .toBe("auto-recovery-escalation-delivered");
  });

  it("never drags a null-status stall:merge-blocker card into the ownership machinery", () => {
    const stalled = task({ stallReason: { code: "merge-blocker", reason: "pre-merge approval mismatch", observedAt: iso(0) } });
    expect(classifyTerminalFailureAutoRecoveryForTask(stalled, { autoRecoveryEnabled: true, now: NOW }))
      .toEqual({ action: "skip", reason: "not-generic-terminal-failure" });
    expect(describeAutoRecoveryOwnershipProof(stalled, { autoRecoveryEnabled: true, now: NOW })).toBeNull();
    expect(shouldWithholdWedgeAlertForAutoRecovery(stalled, { autoRecoveryEnabled: true })).toBe(false);
  });

  it("keeps shouldWithholdWedgeAlertForAutoRecovery and describeAutoRecoveryOwnershipProof in perfect agreement on every fixture", () => {
    const fixtures: Task[] = [
      task(),
      bareRetryCard(),
      cardWithClaim(),
      cardWithAbandonedClaim(),
      cardWithDeliveredEscalation(),
      task({ status: "failed" as Task["status"], error: "opaque terminal failure", recoveryRetryCount: 1, nextRecoveryAt: iso(NOW + 60_000) }),
      task({ status: "paused" as Task["status"] }),
      task({ userPaused: true }),
      task({ status: "failed" as Task["status"], error: "opaque terminal failure", autoMerge: false }),
    ];
    for (const card of fixtures) {
      for (const autoRecoveryEnabled of [true, false]) {
        const proof = describeAutoRecoveryOwnershipProof(card, { autoRecoveryEnabled, now: NOW });
        expect(shouldWithholdWedgeAlertForAutoRecovery(card, { autoRecoveryEnabled })).toBe(proof !== null);
      }
    }
  });
});