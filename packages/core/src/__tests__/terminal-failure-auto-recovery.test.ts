import { describe, expect, it } from "vitest";
import type { Task } from "../types/task/task-core.js";
import {
  BUDGET_WRITE_GUARD_MS,
  classifyTerminalFailureAutoRecovery,
  hasOutstandingTerminalFailureAutoRecoveryClaim,
  MAX_TERMINAL_FAILURE_AUTO_RETRIES,
  TERMINAL_FAILURE_BUDGET_MAX_AGE_MS,
  TERMINAL_FAILURE_CLAIM_APPLY_GRACE_MS,
} from "../tasks/terminal-failure-auto-recovery.js";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-8908", description: "test", column: "todo", status: "failed",
    updatedAt: new Date(10_000).toISOString(), ...overrides,
  } as Task;
}

const generic = {
  isGenericTerminalFailure: true, hasRecoveryOwner: false, isProgressing: false,
  inTerminalSuccessColumn: false, isArchivedOrDeleted: false, autoRecoveryEnabled: true,
  now: () => 20_000,
};

describe("classifyTerminalFailureAutoRecovery", () => {
  it("retries a generic failed task from its durable budget", () => {
    expect(classifyTerminalFailureAutoRecovery(task(), generic)).toEqual({ action: "retry", attempt: 1 });
    expect(classifyTerminalFailureAutoRecovery(task({ wedgeNotification: {
      reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: "",
      autoRecovery: { attempts: 1, lastAttemptAt: new Date(1_000).toISOString() },
    } }), generic)).toEqual({ action: "retry", attempt: 2 });
  });

  it("escalates an exhausted budget before retry-path guards", () => {
    const exhausted = task({ paused: true, autoMerge: false, wedgeNotification: {
      reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: "",
      autoRecovery: { attempts: MAX_TERMINAL_FAILURE_AUTO_RETRIES, lastAttemptAt: new Date(1_000).toISOString() },
    } });
    expect(classifyTerminalFailureAutoRecovery(exhausted, { ...generic, hasRecoveryOwner: true, isProgressing: true }))
      .toEqual({ action: "notify", reason: "budget-exhausted" });
  });

  it("clears a budget before generic classification and never treats merely non-failed as progress", () => {
    const budget = { attempts: 1, lastAttemptAt: new Date(1_000).toISOString() };
    expect(classifyTerminalFailureAutoRecovery(task({ status: null, wedgeNotification: { reasonKey: "x", episodeId: "e", status: "active", transitionedAt: "", autoRecovery: budget } }), {
      ...generic, isGenericTerminalFailure: false, inTerminalSuccessColumn: true,
    })).toEqual({ action: "reset-budget", reason: "terminal-success" });
    expect(classifyTerminalFailureAutoRecovery(task({ status: null, wedgeNotification: { reasonKey: "x", episodeId: "e", status: "active", transitionedAt: "", autoRecovery: budget } }), {
      ...generic, isGenericTerminalFailure: false,
    })).toEqual({ action: "skip", reason: "not-generic-terminal-failure" });
  });

  it("requires a foreign write after the budget watermark before stale cleanup", () => {
    const now = TERMINAL_FAILURE_BUDGET_MAX_AGE_MS + 10_000;
    const budget = { attempts: 3, lastAttemptAt: new Date(0).toISOString(), lastBudgetWriteAt: new Date(1_000).toISOString() };
    const base = { reasonKey: "terminal-failed", episodeId: "e", status: "active" as const, transitionedAt: "", autoRecovery: budget };
    expect(classifyTerminalFailureAutoRecovery(task({ updatedAt: new Date(1_000 + BUDGET_WRITE_GUARD_MS).toISOString(), wedgeNotification: base }), { ...generic, now: () => now }))
      .toEqual({ action: "notify", reason: "budget-exhausted" });
    expect(classifyTerminalFailureAutoRecovery(task({ updatedAt: new Date(1_001 + BUDGET_WRITE_GUARD_MS).toISOString(), wedgeNotification: base }), { ...generic, now: () => now }))
      .toEqual({ action: "reset-budget", reason: "budget-stale" });
  });
});

/*
FNXC:StallWedgeWithholdProof 2026-12-18-05:56 (RUFU-488):
The ownership-proof gate reads this helper instead of the classifier's bare `retry`, so every
mirror case of the store's outstanding rule is pinned here: a disagreement would call an
in-flight recovery pass abandoned and re-open the alert the pass is mid-flight to satisfy.
*/
describe("hasOutstandingTerminalFailureAutoRecoveryClaim", () => {
  const NOW = 100_000;
  const iso = (ms: number) => new Date(ms).toISOString();

  function withBudget(budget: Record<string, unknown> | undefined): Task {
    return task({
      wedgeNotification: budget
        ? { reasonKey: "terminal-failed", episodeId: "e", status: "active", transitionedAt: "", autoRecovery: budget as never }
        : undefined,
    });
  }

  it("reports no claim when the row carries no wedgeNotification or no budget", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(task(), { now: NOW })).toBe(false);
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget(undefined), { now: NOW })).toBe(false);
  });

  it("reports no claim when the budget recorded zero attempts", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 0, lastAttemptAt: iso(NOW) }), { now: NOW })).toBe(false);
  });

  it("reports an unapplied claim from a recent attempt as outstanding", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - 1_000) }), { now: NOW })).toBe(true);
  });

  it("reports a claim one millisecond past the grace window as abandoned", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - TERMINAL_FAILURE_CLAIM_APPLY_GRACE_MS - 1) }), { now: NOW })).toBe(false);
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - TERMINAL_FAILURE_CLAIM_APPLY_GRACE_MS) }), { now: NOW })).toBe(false);
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - TERMINAL_FAILURE_CLAIM_APPLY_GRACE_MS + 1) }), { now: NOW })).toBe(true);
  });

  it("reports an applied claim (retryAppliedAt at or after the claim start) as not outstanding", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - 5_000), retryAppliedAt: iso(NOW - 4_000) }), { now: NOW })).toBe(false);
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - 5_000), retryAppliedAt: iso(NOW - 5_000) }), { now: NOW })).toBe(false);
  });

  it("prefers lastApplyStartedAt over an older lastAttemptAt, mirroring the store's started derivation", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - 50_000), lastApplyStartedAt: iso(NOW - 1_000) }), { now: NOW })).toBe(true);
  });

  it("reports unparseable stamps as not outstanding", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: "not-a-date" }), { now: NOW })).toBe(false);
    // The store's ?? chain falls back only on null/undefined: an unparseable-but-present
    // lastApplyStartedAt yields NaN and is never outstanding, even beside a recent attempt.
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - 1_000), lastApplyStartedAt: "garbage" }), { now: NOW })).toBe(false);
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: "not-a-date", lastApplyStartedAt: "also-bad" }), { now: NOW })).toBe(false);
  });

  it("honours an explicit claimApplyGraceMs override", () => {
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - 30_000) }), { now: NOW, claimApplyGraceMs: 10_000 })).toBe(false);
    expect(hasOutstandingTerminalFailureAutoRecoveryClaim(withBudget({ attempts: 1, lastAttemptAt: iso(NOW - 5_000) }), { now: NOW, claimApplyGraceMs: 10_000 })).toBe(true);
  });
});
