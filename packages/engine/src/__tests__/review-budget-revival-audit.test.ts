/*
FNXC:ReviewDispatchBudgetEpoch 2026-11-28-14:30 (RUFU-532 step 2):
Sink-health and attribution unit tests for the review attempt-budget recorder.

REACHABILITY is proven elsewhere and deliberately not re-proven with mocks here: the two `pgTest` cases in
`review-lane-cli-entry-dispatch.pg.test.ts` drive `ReviewDispatchSweep.tick()` against a real database and assert
the rows exist, that `-revived` accompanies a real epoch close, and that `-exhausted` is written once across three
ticks because the durable `logEntryOnce` seam is what gates it. What this file owns is the other two claims:

  * a hostile or absent audit sink cannot change a dispatch decision or reject the call that made it (FN-9175's
    behavioral requirement for any new engine emitter), and
  * `reviewBudgetFailureKind` is attribution only and never guesses a class it cannot read.
*/
import { describe, expect, it, vi } from "vitest";
import type { ReviewerRunRow } from "@fusion/core";
import {
  recordReviewBudgetRevival,
  reviewBudgetFailureKind,
} from "../scheduling/review-budget-revival-audit.js";

function row(overrides: Partial<ReviewerRunRow>): ReviewerRunRow {
  return {
    id: "revrun_fixture",
    taskId: "RUFU-0000",
    reviewerAgentId: "agent-reviewer",
    status: "failed",
    reworkRound: 1,
    startedAt: "2026-11-28T00:00:00.000Z",
    completedAt: "2026-11-28T00:00:01.000Z",
    invalidatedAt: null,
    failureReasons: null,
    ...overrides,
  } as ReviewerRunRow;
}

const BASE_INPUT = {
  taskId: "RUFU-0000",
  projectId: "proj_budget",
  outcome: "revived" as const,
  attempt: 1,
  limit: 1,
  failureKind: "dispatch-failed" as const,
  retiredRunCount: 3,
};

describe("review budget revival audit", () => {
  it("reports the newest non-retired attempt's class, and never a class it cannot read", () => {
    expect(reviewBudgetFailureKind([row({ failureReasons: ["dispatch-failed: reviewer agent unavailable"] })]))
      .toBe("dispatch-failed");
    expect(reviewBudgetFailureKind([row({ failureReasons: ["engine-lost: no live session behind the attempt at reconcile"] })]))
      .toBe("engine-lost");
    expect(reviewBudgetFailureKind([row({ failureReasons: ["lane-capability-declined: reviewer lacks the role"] })]))
      .toBe("lane-declined");
    // An unrecognised prefix is `unknown`: inventing a prefix must never look like a known class.
    expect(reviewBudgetFailureKind([row({ failureReasons: ["something-novel: x"] })])).toBe("unknown");
    expect(reviewBudgetFailureKind([row({ failureReasons: null })])).toBe("unknown");
    expect(reviewBudgetFailureKind([])).toBe("unknown");
    // The newest LIVE row wins: a retired row describes a closed epoch, not the current decision.
    expect(reviewBudgetFailureKind([
      row({ failureReasons: ["dispatch-failed: old"] }),
      row({ failureReasons: ["engine-lost: retired"], invalidatedAt: "2026-11-28T00:00:02.000Z" }),
    ])).toBe("dispatch-failed");
  });

  it("records both outcomes without throwing at the caller", async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const host = { recordRunAuditEvent: async (input: Record<string, unknown>) => { emitted.push(input); } };

    await expect(recordReviewBudgetRevival({ ...BASE_INPUT, host: host as never })).resolves.toBe(true);
    await expect(recordReviewBudgetRevival({ ...BASE_INPUT, host: host as never, outcome: "exhausted", retiredRunCount: 0 }))
      .resolves.toBe(true);

    expect(emitted.map((input) => input.mutationType)).toEqual([
      "task:review-dispatch-budget-revived",
      "task:review-dispatch-budget-exhausted",
    ]);
    // The shape RUFU-430 exists for: NOT NULL `target` populated, and the metadata closed set only.
    const first = emitted[0]!;
    expect(first.target).toBe("RUFU-0000");
    expect(first.taskId).toBe("RUFU-0000");
    expect(first.metadata).toEqual({
      outcome: "revived",
      attempt: 1,
      limit: 1,
      failureKind: "dispatch-failed",
      retiredRunCount: 3,
    });
  });

  for (const [name, sink] of [
    ["throwing", () => { throw new Error("audit store unreachable"); }],
    ["rejecting", () => Promise.reject(new Error("audit store rejected"))],
    ["late-settling", () => new Promise((resolve) => { setTimeout(() => resolve(undefined), 5_000); })],
  ] as Array<[string, () => unknown]>) {
    it(`survives a ${name} sink and still resolves`, async () => {
      const host = { recordRunAuditEvent: vi.fn(sink) };
      await expect(recordReviewBudgetRevival({ ...BASE_INPUT, host: host as never })).resolves.toBeTruthy();
    });
  }

  it("answers rather than hanging when the sink never settles", async () => {
    const host = { recordRunAuditEvent: () => new Promise<void>(() => { /* never settles */ }) };
    await expect(recordReviewBudgetRevival({ ...BASE_INPUT, host: host as never })).resolves.toBeTruthy();
  });

  it("does not fail the dispatch pass on a host with no audit method at all", async () => {
    await expect(recordReviewBudgetRevival({ ...BASE_INPUT, host: {} as never })).resolves.toBeTruthy();
  });
});
