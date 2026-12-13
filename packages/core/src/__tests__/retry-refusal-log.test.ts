import { describe, expect, it, vi } from "vitest";
import {
  formatApprovalDestroyingRetryRefusalLine,
  formatReviewEvidenceRetryRefusalLine,
  recordApprovalDestroyingRetryRefusal,
  recordReviewEvidenceRetryRefusal,
  type RetryRefusalLogStore,
} from "../tasks/retry-refusal-log.js";
import type { ApprovalDestroyingRetry, ReviewEvidenceRetryHeld } from "../tasks/approval-destroying-retry.js";

/*
FNXC:ApprovalDestroyingRetry 2026-11-14-02:10 (RUFU-599 Step 7):
A refusal the operator only sees in a terminal or a 409 body is a refusal the card never learned about. These
cases pin the three properties the narration has to keep: the card gets ONE line, the line carries the
classifier's own sentence (so the card can never promise a friendlier remedy than the API refused with), and a
hostile log sink cannot turn a refused Retry into a success or a hang.
*/

function refusal(overrides: Partial<ApprovalDestroyingRetry> = {}): ApprovalDestroyingRetry {
  return {
    destroyedApproval: { workflowStepId: "code-review", workflowStepName: "Code Review" },
    waiver: {
      kind: "verdictless-skipped",
      workflowStepId: "post-merge-verification",
      workflowStepName: "Post-merge Verification",
      phase: "post-merge",
    },
    sentence:
      "Retry is refused here: `Code Review` already approved this work. The decision that clears this card is an operator waiver on `post-merge-verification`.",
    ...overrides,
  };
}

describe("recordApprovalDestroyingRetryRefusal", () => {
  it("writes one History line carrying the refusal's own sentence and its source", async () => {
    const once = vi.fn(async () => true);
    const store: RetryRefusalLogStore = { logEntryOnce: once, logEntry: vi.fn(async () => {}) };

    await recordApprovalDestroyingRetryRefusal(store, "RUFU-474", refusal(), "cli");

    expect(once).toHaveBeenCalledTimes(1);
    const [taskId, input] = once.mock.calls[0];
    expect(taskId).toBe("RUFU-474");
    expect(input.action).toContain("Retry is refused here: `Code Review` already approved this work.");
    expect(input.action).toContain("(cli)");
    expect(input.action).not.toContain("Retry the card");
    expect(input.dedupeKey).toBe("approval-destroying-retry:RUFU-474:post-merge-verification:code-review");
    expect(input.windowMs).toBeGreaterThan(0);
  });

  it("falls back to logEntry on a store without logEntryOnce", async () => {
    const logEntry = vi.fn(async () => {});
    await recordApprovalDestroyingRetryRefusal({ logEntry }, "RUFU-474", refusal(), "chat-tool");
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(logEntry.mock.calls[0][0]).toBe("RUFU-474");
    expect(logEntry.mock.calls[0][1]).toContain("Retry is refused here");
  });

  it("never rejects on a hostile sink", async () => {
    const stores: Array<{ label: string; store: RetryRefusalLogStore }> = [
      { label: "throwing", store: { logEntryOnce: () => { throw new Error("sink down"); } } },
      { label: "rejecting", store: { logEntryOnce: () => Promise.reject(new Error("sink down")) } },
      { label: "absent", store: {} },
    ];
    for (const { store } of stores) {
      await expect(recordApprovalDestroyingRetryRefusal(store, "RUFU-474", refusal(), "cli")).resolves.toBeUndefined();
    }
    // A sink that never settles is released by the write bound, not by the sink.
    vi.useFakeTimers();
    try {
      const pending = recordApprovalDestroyingRetryRefusal(
        { logEntryOnce: () => new Promise(() => {}) },
        "RUFU-474",
        refusal(),
        "cli",
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("formats the line so the remedy named by the card is the remedy the surface returned", () => {
    const line = formatApprovalDestroyingRetryRefusalLine(refusal(), "dashboard-restart");
    expect(line).toMatch(/^Retry refused \(dashboard-restart\): /);
    expect(line).toContain("operator waiver");
  });
});

/*
FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979, sibling writer coverage):
the evidence-bearing refusal narrator must keep the SAME contract the waiver narrator proved: one deduped
line per (card, code, preserved gates) inside the refresh window, the classifier's own sentence verbatim,
and a hostile sink that can never turn a refusal into a success or a hang.
*/
function reviewEvidenceRefusal(overrides: Partial<ReviewEvidenceRetryHeld> = {}): ReviewEvidenceRetryHeld {
  return {
    code: "review-evidence-park-held",
    preservedApprovals: [
      { workflowStepId: "plan-review", workflowStepName: "plan-review" },
      { workflowStepId: "code-review", workflowStepName: "code-review" },
    ],
    sentence:
      "Retry is refused here: `plan-review`, `code-review` already approved this work. Two authorities remain: a fresh code review over the branch content, or the audited review-gate bypass (`fn_task_bypass_review`, permission category `review_gate_bypass`).",
    ...overrides,
  };
}

describe("recordReviewEvidenceRetryRefusal", () => {
  it("writes one History line carrying the refusal's own sentence, its source, and the dedupe key over the preserved gates", async () => {
    const once = vi.fn(async () => true);
    const store: RetryRefusalLogStore = { logEntryOnce: once, logEntry: vi.fn(async () => {}) };

    await recordReviewEvidenceRetryRefusal(store, "RUFU-379", reviewEvidenceRefusal(), "chat-tool");

    expect(once).toHaveBeenCalledTimes(1);
    const [taskId, input] = once.mock.calls[0];
    expect(taskId).toBe("RUFU-379");
    expect(input.action).toContain("Retry is refused here");
    expect(input.action).toContain("(chat-tool)");
    expect(input.action).toContain("fn_task_bypass_review");
    expect(input.dedupeKey).toBe("review-evidence-retry:RUFU-379:review-evidence-park-held:plan-review,code-review");
    expect(input.windowMs).toBeGreaterThan(0);
  });

  it("falls back to logEntry on a store without logEntryOnce", async () => {
    const logEntry = vi.fn(async () => {});
    await recordReviewEvidenceRetryRefusal({ logEntry }, "RUFU-379", reviewEvidenceRefusal(), "cli");
    expect(logEntry).toHaveBeenCalledTimes(1);
    expect(logEntry.mock.calls[0][0]).toBe("RUFU-379");
    expect(logEntry.mock.calls[0][1]).toContain("Retry is refused here");
  });

  it("never rejects on a hostile sink", async () => {
    const stores: Array<{ label: string; store: RetryRefusalLogStore }> = [
      { label: "throwing", store: { logEntryOnce: () => { throw new Error("sink down"); } } },
      { label: "rejecting", store: { logEntryOnce: () => Promise.reject(new Error("sink down")) } },
      { label: "absent", store: {} },
    ];
    for (const { store } of stores) {
      await expect(recordReviewEvidenceRetryRefusal(store, "RUFU-379", reviewEvidenceRefusal(), "cli")).resolves.toBeUndefined();
    }
    vi.useFakeTimers();
    try {
      const pending = recordReviewEvidenceRetryRefusal(
        { logEntryOnce: () => new Promise(() => {}) },
        "RUFU-379",
        reviewEvidenceRefusal(),
        "cli",
      );
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("formats the line so the card and the surface tell one story", () => {
    const line = formatReviewEvidenceRetryRefusalLine(reviewEvidenceRefusal(), "extension-tool");
    expect(line).toMatch(/^Retry refused \(extension-tool\): /);
    expect(line).toContain("review_gate_bypass");
  });
});
