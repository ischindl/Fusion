/*
FNXC:ReviewDispatchCapacityWait 2026-11-30-05:04 (review-attempt-accounting):
Measured on RunFusion (`proj_9326d74a133b421a`) 2026-11-30, 30-minute journal window, pool of TWO reviewers,
nine cards wanting review: 38 `reviewer-busy` lines over 9 cards and 42 `parked` lines over the same 9 cards
(highest `attempts=65`), against 7 `Dispatching review` lines. Both reviewers were alive; one of them idle.

The defect these tests hold shut: a card whose attempt ledger has run out lands in the exhausted-ledger branch
of `classifyReviewCard`, which consulted no pool state at all, so "no reviewer is free right now" was recorded
as `parked` — terminal until a human Retries. The card was being charged for a queue wait, not for a review that
reached a reviewer and failed. The rule under test: an attempt is charged only for a dispatch that actually
reached a reviewer.

Driven through `tick()` with an in-memory ledger behind the mocked core writers, not by calling the classifier,
because the claim is about the production pass: the wait must open NO row, advance NO counter, and produce NO
park, while a reviewer that received the work and failed must still advance the counter and still park.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CODE_REVIEW_GROUP_ID } from "@fusion/core";
import type { Agent, AgentHeartbeatRun, ReviewerRunRow, Task } from "@fusion/core";
import {
  countOptionalStepRevisionAttempts,
} from "../executor/optional-step-revision.js";
import {
  REVIEW_DISPATCH_BUDGET_KEY,
  ReviewDispatchSweep,
} from "../scheduling/review-dispatch-sweep.js";

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  openReviewerRunForTask: vi.fn(),
  completeReviewerRunForTask: vi.fn(),
  invalidateReviewerRunsForTask: vi.fn(),
  listReviewerRunsForTask: vi.fn(),
}));

import {
  completeReviewerRunForTask,
  invalidateReviewerRunsForTask,
  listReviewerRunsForTask,
  openReviewerRunForTask,
} from "@fusion/core";

const openMock = vi.mocked(openReviewerRunForTask);
const completeMock = vi.mocked(completeReviewerRunForTask);
const invalidateMock = vi.mocked(invalidateReviewerRunsForTask);
const listMock = vi.mocked(listReviewerRunsForTask);

const TICK_AT = Date.parse("2026-11-30T00:00:00.000Z");
const TICK_ISO = new Date(TICK_AT).toISOString();
const ENTERED_AT = "2026-11-29T00:00:00.000Z";
const CARD = "RUFU-1015";
const BUSY_CARD = "RUFU-OTHER";
const REVIEWER_A = "agent-d6802303";
const REVIEWER_B = "agent-6774b4e6";

/** The ledger, as rows rather than as a mock's call list: the budget's counter IS these rows. */
let ledger: ReviewerRunRow[];
let taskLog: NonNullable<Task["log"]>;

function failedAttempt(id: string, round: number, reason: string): ReviewerRunRow {
  return {
    id,
    taskId: CARD,
    reviewerAgentId: REVIEWER_A,
    status: "failed",
    reworkRound: round,
    startedAt: ENTERED_AT,
    completedAt: ENTERED_AT,
    invalidatedAt: null,
    failureReasons: [reason],
  };
}

/** Three spent attempts — exactly `DEFAULT_REVIEW_MAX_ATTEMPTS`, the state that reads `parked`. */
function spentLedger(): ReviewerRunRow[] {
  return [
    failedAttempt("revrun_1", 1, "dispatch-failed: reviewer session failed to launch"),
    failedAttempt("revrun_2", 2, "dispatch-failed: reviewer session failed to launch"),
    failedAttempt("revrun_3", 3, "dispatch-failed: reviewer session failed to launch"),
  ];
}

function reviewer(id: string): Agent {
  return { id, roles: ["reviewer"], runtimeConfig: { enabled: true } } as unknown as Agent;
}

function activeRun(agentId: string, taskId: string): AgentHeartbeatRun {
  return {
    id: `run-${agentId}`,
    agentId,
    taskId,
    status: "active",
    startedAt: ENTERED_AT,
    endedAt: null,
  } as unknown as AgentHeartbeatRun;
}

interface HarnessInput {
  /** Reviewer id → the heartbeat run the store says is active for it (null = free). */
  runsByReviewer: Record<string, AgentHeartbeatRun | null>;
  /** Rows the card's ledger holds when the pass starts. */
  ledger: ReviewerRunRow[];
  /** The value each dispatched wake resolves with; `reject` models a launch that failed. */
  wake: { resolve?: AgentHeartbeatRun | null; reject?: Error };
  maxBudgetRevivals?: number;
}

function makeHarness(input: HarnessInput) {
  const wakeInputs: Array<Record<string, unknown>> = [];
  const agentStore = {
    listAgents: async () => [reviewer(REVIEWER_A), reviewer(REVIEWER_B)],
    getActiveHeartbeatRun: async (agentId: string) => input.runsByReviewer[agentId] ?? null,
  };
  const heartbeatMonitor = {
    executeHeartbeat: (wakeInput: Record<string, unknown>) => {
      wakeInputs.push(wakeInput);
      if (input.wake.reject) return Promise.reject(input.wake.reject);
      return Promise.resolve(input.wake.resolve ?? null);
    },
  };
  const store = {
    getProjectId: () => "proj_9326d74a133b421a",
    getSettings: async () => ({}),
    listTasks: async () => [{ id: CARD, column: "in-review", updatedAt: ENTERED_AT, paused: 0, userPaused: 0 }],
    getTask: async () => ({ id: CARD, column: "in-review", log: taskLog }),
    getTaskWorkflowSelection: () => undefined,
    getTaskWorkflowSelectionsAsync: async (ids: string[]) => new Map(
      ids.map((id) => [id, { workflowId: "builtin:coding", stepIds: [] }]),
    ),
    asyncLayer: {
      projectId: "proj_9326d74a133b421a",
      transactionImmediate: async () => [] as unknown[],
    },
    logEntry: async (_taskId: string, action: string, outcome: string) => {
      taskLog.push({ timestamp: TICK_ISO, action, outcome });
    },
    logEntryOnce: async (_taskId: string, entry: { action: string; outcome: string }) => {
      taskLog.push({ timestamp: TICK_ISO, action: entry.action, outcome: entry.outcome });
      return true;
    },
  };

  const sweep = new ReviewDispatchSweep({
    store: store as never,
    agentStore: agentStore as never,
    heartbeatMonitor: heartbeatMonitor as never,
    projectId: "proj_9326d74a133b421a",
    graceMs: 0,
    // One bounded revival is the production default; tests that want the park to stay terminal pass 0.
    maxBudgetRevivals: input.maxBudgetRevivals,
    now: () => TICK_AT,
  });

  return { sweep, wakeInputs };
}

/** Averages the settle of the fire-and-forget close the sweep hangs off the wake promise. */
async function drain(): Promise<void> {
  for (let pass = 0; pass < 5; pass += 1) await new Promise((resolve) => setImmediate(resolve));
}

/**
 * The counter the anti-loop budget reads, recomputed from the ledger's own rows: every row these fixtures
 * write is a plain verdict-less `failed` attempt, which is exactly the class `unfinishedAttempts()` counts.
 */
function countedAttempts(): number {
  return ledger.filter((row) => row.status === "failed" && row.invalidatedAt === null).length;
}

beforeEach(() => {
  ledger = [];
  taskLog = [];
  openMock.mockReset();
  openMock.mockImplementation(async (_store, open) => {
    ledger.push({
      id: `revrun_${open.reworkRound}`,
      taskId: open.taskId,
      reviewerAgentId: open.reviewerAgentId,
      status: "running",
      reworkRound: open.reworkRound,
      startedAt: open.at,
      completedAt: null,
      invalidatedAt: null,
      failureReasons: null,
    });
    return { created: true, id: `revrun_${open.reworkRound}` };
  });
  completeMock.mockReset();
  completeMock.mockImplementation(async (_store, close) => {
    const row = ledger.find((candidate) => candidate.id === close.id);
    // The one-way transition the real UPDATE guards: only a live, un-invalidated row settles.
    if (!row || row.completedAt !== null || row.invalidatedAt !== null) return false;
    row.status = close.status;
    row.completedAt = close.at;
    row.failureReasons = close.failureReasons ?? null;
    return true;
  });
  invalidateMock.mockReset();
  invalidateMock.mockImplementation(async (_store, taskId, at, reason) => {
    let retired = 0;
    for (const row of ledger) {
      if (row.taskId !== taskId || row.invalidatedAt !== null) continue;
      row.invalidatedAt = at;
      if (reason) row.failureReasons = [...(row.failureReasons ?? []), reason];
      retired += 1;
    }
    return retired;
  });
  listMock.mockReset();
  listMock.mockImplementation(async () => [...ledger]);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("a reviewer-capacity wait spends none of the review attempt budget", () => {
  it("reports the wait, opens no attempt row, and leaves the ledger byte-identical", async () => {
    ledger = spentLedger();
    const before = JSON.parse(JSON.stringify(ledger)) as ReviewerRunRow[];
    // Both reviewers are alive and occupied on other cards: the pool has nobody to give this card to.
    const { sweep, wakeInputs } = makeHarness({
      runsByReviewer: { [REVIEWER_A]: activeRun(REVIEWER_A, BUSY_CARD), [REVIEWER_B]: activeRun(REVIEWER_B, `${BUSY_CARD}-2`) },
      ledger,
      wake: { resolve: null },
      maxBudgetRevivals: 0,
    });

    const result = await sweep.tick(new Date(TICK_AT));

    expect(result.classes["reviewer-busy"]).toBe(1);
    expect(result.classes.parked).toBe(0);
    expect(result.classes["stalled-attempt"]).toBe(0);
    expect(result.dispatched).toEqual([]);
    // No fresh ledger row, no supersession (which is what charges), no close, no wake.
    expect(openMock).not.toHaveBeenCalled();
    expect(invalidateMock).not.toHaveBeenCalled();
    expect(completeMock).not.toHaveBeenCalled();
    expect(wakeInputs).toEqual([]);
    // The counter the budget reads is derived from these rows, so unchanged rows are an unchanged counter.
    expect(ledger).toEqual(before);
    // And the History-based revival bound is untouched: no revival line was ever written on the card.
    expect(taskLog).toEqual([]);
    expect(countOptionalStepRevisionAttempts({ log: taskLog }, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID)).toBe(0);
  });

  it("still parks the same ledger the moment a reviewer is free, so the budget bound survives", async () => {
    ledger = spentLedger();
    // Identical rows, one reviewer with no run: the capacity wait is over, so the spent budget bites again.
    const { sweep } = makeHarness({
      runsByReviewer: { [REVIEWER_A]: null, [REVIEWER_B]: activeRun(REVIEWER_B, BUSY_CARD) },
      ledger,
      wake: { resolve: null },
      maxBudgetRevivals: 0,
    });

    const result = await sweep.tick(new Date(TICK_AT));

    expect(result.classes.parked).toBe(1);
    expect(result.classes["reviewer-busy"]).toBe(0);
    expect(result.dispatched).toEqual([]);
  });

  it("still charges a review that reached a reviewer and failed, and parks on the next pass", async () => {
    // Two spent attempts: under the bound, so the next dispatch is legitimate work, not a queue wait.
    ledger = [
      failedAttempt("revrun_1", 1, "dispatch-failed: reviewer session failed to launch"),
      failedAttempt("revrun_2", 2, "dispatch-failed: reviewer session failed to launch"),
    ];
    const { sweep } = makeHarness({
      runsByReviewer: { [REVIEWER_A]: null, [REVIEWER_B]: null },
      ledger,
      wake: { reject: new Error("reviewer session failed to launch") },
      maxBudgetRevivals: 0,
    });

    const first = await sweep.tick(new Date(TICK_AT));
    expect(first.dispatched).toEqual([CARD]);
    expect(first.classes["stalled-attempt"]).toBe(1);
    await drain();

    // The reviewer received the work and failed at launch: `dispatch-failed:`, the class that spends the budget.
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(completeMock.mock.calls[0]![1].failureReasons?.[0]).toBe("dispatch-failed: reviewer session failed to launch");
    expect(countedAttempts()).toBe(3);

    // The charge landed: with three counted attempts the next free pass parks the card, exactly as before.
    const second = await sweep.tick(new Date(TICK_AT + 1));
    expect(second.classes.parked).toBe(1);
    expect(second.classes["reviewer-busy"]).toBe(0);
    expect(second.dispatched).toEqual([]);
  });

  it("leaves a live attempt with a busy pool alone, which it already did", async () => {
    const live: ReviewerRunRow = {
      ...failedAttempt("revrun_4", 4, "dispatch-failed: reviewer session failed to launch"),
      status: "running",
      completedAt: null,
      failureReasons: null,
    };
    ledger = [...spentLedger(), live];
    const before = JSON.parse(JSON.stringify(ledger)) as ReviewerRunRow[];
    const { sweep } = makeHarness({
      runsByReviewer: { [REVIEWER_A]: activeRun(REVIEWER_A, BUSY_CARD), [REVIEWER_B]: activeRun(REVIEWER_B, `${BUSY_CARD}-2`) },
      ledger,
      wake: { resolve: null },
      maxBudgetRevivals: 0,
    });

    const result = await sweep.tick(new Date(TICK_AT));

    expect(result.classes["reviewer-busy"]).toBe(1);
    expect(result.classes.parked).toBe(0);
    expect(ledger).toEqual(before);
  });
});
