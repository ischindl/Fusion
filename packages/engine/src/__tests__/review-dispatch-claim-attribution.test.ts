/*
FNXC:ReviewDispatchClaimAttribution 2026-11-29-22:22 (review-claim-attribution):
Two facts the review lane owed and did not have, both measured on RunFusion 2026-11-29:

1. THE ATTEMPT ROW COULD NOT BE ATTRIBUTED. `openReviewerRunForTask` declared fewer fields than the writer it
   forwards to, so the sweep — the table's only production writer — wrote `claim_run_id IS NULL` on every row
   (5 071 table-wide). The claim token now has to reach both sides of the join: the ledger row it names, and the
   wake whose session is supposed to satisfy it.
2. A WAKE COULD RESOLVE WITHOUT STARTING A SESSION AND LEAVE THE ROW `running`. Containment lived only in the
   promise's `catch`, and the arms that return without opening a run (in-flight dedupe handing back another
   wake's row, a run bound to a different card, a monitor returning nothing) RESOLVE. Five attempts opened at
   20:55–21:03Z were still `running` with expired leases 30 minutes later, zero `agent_task_sessions` rows, zero
   session-creation audit rows, and the lane approved nothing all day.

Driven through `tick()`/`dispatch()` rather than the private helper, because the claim is that the PRODUCTION
dispatch path does this — a unit call into a helper would pass while the wiring stayed broken. The ledger
functions are module-level `@fusion/core` exports, so they are partial-mocked here (the established pattern);
the sweep, its classifier, the pool resolution, and the promise plumbing are the real thing.

The close is asserted to carry `engine-lost:` and NOT `dispatch-failed:`: `unfinishedAttempts()` counts the
latter against `maxAttempts`, and a wake that never reached a reviewer must not spend a review the card was
never asked to perform. Keeping the two classes distinct is also what stops the sweep from emptying the budget
of every counting class, which is the unbounded re-dispatch polarity RUFU-381 measured.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentHeartbeatRun } from "@fusion/core";
import {
  ReviewDispatchSweep,
  reviewDispatchClaimRunId,
  reviewerWakeStartedSessionFor,
} from "../scheduling/review-dispatch-sweep.js";

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  openReviewerRunForTask: vi.fn(),
  completeReviewerRunForTask: vi.fn(),
  invalidateReviewerRunsForTask: vi.fn(async () => 0),
}));

import {
  completeReviewerRunForTask,
  invalidateReviewerRunsForTask,
  openReviewerRunForTask,
} from "@fusion/core";

const openMock = vi.mocked(openReviewerRunForTask);
const completeMock = vi.mocked(completeReviewerRunForTask);
const invalidateMock = vi.mocked(invalidateReviewerRunsForTask);

const TICK_AT = Date.parse("2026-11-19T00:00:00.000Z");
const TICK_ISO = new Date(TICK_AT).toISOString();
const CARD = "RUFU-1222";
const REVIEWER_ID = "agent-reviewer";

function reviewCard(id: string) {
  return {
    id,
    column: "in-review",
    updatedAt: "2026-11-18T00:00:00.000Z",
    paused: 0,
    userPaused: 0,
  } as never;
}

function reviewer(id: string): Agent {
  return { id, roles: ["reviewer"], runtimeConfig: { enabled: true } } as unknown as Agent;
}

interface WakeOutcome {
  /** The value the wake promise resolves with. */
  resolve?: AgentHeartbeatRun | null;
  /** The error the wake promise rejects with. */
  reject?: Error;
}

interface HarnessResult {
  sweep: ReviewDispatchSweep;
  /** Resolves/rejects the dispatched wake on command, so no test waits on a timer. */
  settleWake: (outcome: WakeOutcome) => Promise<void>;
  wakeInputs: Array<Record<string, unknown>>;
}

function makeHarness(wake: WakeOutcome | "never"): HarnessResult {
  const wakeInputs: Array<Record<string, unknown>> = [];
  let settle: (outcome: WakeOutcome) => void = () => {};
  const wakePromise = new Promise<AgentHeartbeatRun | null>((resolve, reject) => {
    settle = (outcome) => {
      if (outcome.reject) reject(outcome.reject);
      else resolve(outcome.resolve ?? null);
    };
  });

  // The lane shape `review-dispatch-decline-attribution.test.ts` uses: a review-lane card, one enabled
  // reviewer, no prior attempt (an empty ledger read from the fake layer), and no busy run — the exact
  // precondition set that authorises a dispatch.
  const store: Record<string, unknown> = {
    getProjectId: () => "proj_claim",
    getSettings: async () => ({}),
    listTasks: async () => [reviewCard(CARD)],
    getTaskWorkflowSelection: () => undefined,
    getTaskWorkflowSelectionsAsync: async (ids: string[]) => new Map(
      ids.map((id) => [id, { workflowId: "builtin:coding", stepIds: [] }]),
    ),
    asyncLayer: {
      projectId: "proj_layer_bound",
      transactionImmediate: async () => [] as unknown[],
    },
    logEntry: async () => undefined,
  };

  const sweep = new ReviewDispatchSweep({
    store: store as never,
    agentStore: {
      listAgents: async () => [reviewer(REVIEWER_ID)],
      getActiveHeartbeatRun: async () => null,
    } as never,
    heartbeatMonitor: {
      executeHeartbeat: (input: Record<string, unknown>) => {
        wakeInputs.push(input);
        return wake === "never" ? new Promise<AgentHeartbeatRun>(() => {}) : wakePromise;
      },
    } as never,
    graceMs: 0,
    now: () => TICK_AT,
  });

  return {
    sweep,
    wakeInputs,
    settleWake: async (outcome) => {
      settle(outcome);
      // The close is fire-and-forget off the wake promise; drain the queue rather than polling for it.
      for (let pass = 0; pass < 5; pass += 1) await new Promise((drain) => setImmediate(drain));
    },
  };
}

function runFor(taskId: string, status: AgentHeartbeatRun["status"] = "completed"): AgentHeartbeatRun {
  return {
    id: `run-${taskId}`,
    agentId: REVIEWER_ID,
    startedAt: TICK_ISO,
    endedAt: TICK_ISO,
    status,
    contextSnapshot: { taskId },
  };
}

beforeEach(() => {
  openMock.mockReset();
  openMock.mockResolvedValue({ created: true, id: `revrun_${CARD}_r1_${TICK_ISO}` });
  completeMock.mockReset();
  completeMock.mockResolvedValue(true);
  invalidateMock.mockReset();
  invalidateMock.mockResolvedValue(0);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("the dispatched attempt carries the claim that opened it", () => {
  it("passes a claim run id through the ledger entry point, and stamps the same token on the wake", async () => {
    const { sweep, settleWake, wakeInputs } = makeHarness({ resolve: runFor(CARD) });

    const result = await sweep.tick(new Date(TICK_AT));
    expect(result.dispatched).toEqual([CARD]);

    const opened = openMock.mock.calls[0]?.[1];
    const expectedClaim = reviewDispatchClaimRunId(CARD, 1, TICK_ISO);
    expect(opened?.claimRunId).toBe(expectedClaim);
    // The row still records what it always recorded; the claim is added, not substituted.
    expect(opened).toMatchObject({ taskId: CARD, reviewerAgentId: REVIEWER_ID, reworkRound: 1, at: TICK_ISO });

    // The join half: the wake the claim authorised carries the identical token in the snapshot it persists on
    // its own run row, so "did a session ever answer this claim" is a lookup on either side.
    expect(wakeInputs).toHaveLength(1);
    expect(wakeInputs[0]!.contextSnapshot).toEqual({ reviewDispatchClaimRunId: expectedClaim });

    // A real session ran behind the card, so the attempt is nobody's to close.
    await settleWake({ resolve: runFor(CARD) });
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("names the claim deterministically per (card, round), so it is reproducible from the row alone", () => {
    expect(reviewDispatchClaimRunId(CARD, 2, TICK_ISO)).toBe(reviewDispatchClaimRunId(CARD, 2, TICK_ISO));
    expect(reviewDispatchClaimRunId(CARD, 1, TICK_ISO)).not.toBe(reviewDispatchClaimRunId(CARD, 2, TICK_ISO));
    expect(reviewDispatchClaimRunId(CARD, 1, TICK_ISO)).toContain(CARD);
  });
});

describe("a wake that started no session cannot leave the attempt running", () => {
  it("closes an attempt whose wake resolved with no run at all", async () => {
    const { sweep, settleWake } = makeHarness({ resolve: null });

    await sweep.tick(new Date(TICK_AT));
    await settleWake({ resolve: null });

    expect(completeMock).toHaveBeenCalledTimes(1);
    const input = completeMock.mock.calls[0]![1];
    expect(input.taskId).toBe(CARD);
    expect(input.status).toBe("failed");
    // Never a verdict: containment records that no review happened, it does not invent one.
    expect(input.failureReasons?.[0]).toMatch(/^engine-lost:/);
    expect(input.failureReasons?.[0]).toContain("no reviewer session started");
  });

  it("closes an attempt whose wake resolved with a session bound to ANOTHER card", async () => {
    const { sweep, settleWake } = makeHarness({ resolve: runFor("SOME-OTHER-CARD") });

    await sweep.tick(new Date(TICK_AT));
    await settleWake({ resolve: runFor("SOME-OTHER-CARD") });

    expect(completeMock).toHaveBeenCalledTimes(1);
    const reason = completeMock.mock.calls[0]![1].failureReasons?.[0] ?? "";
    expect(reason).toMatch(/^engine-lost:/);
    // The reason names what the wake actually handed back, which is the whole diagnostic when this fires.
    expect(reason).toContain("SOME-OTHER-CARD");
  });

  it("closes an attempt whose wake resolved with a run bound to no card", async () => {
    const { sweep, settleWake } = makeHarness({ resolve: runFor(CARD) });

    await sweep.tick(new Date(TICK_AT));
    await settleWake({ resolve: { id: "run-loose", agentId: REVIEWER_ID, startedAt: TICK_ISO, endedAt: TICK_ISO, status: "completed" } });

    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(completeMock.mock.calls[0]![1].failureReasons?.[0]).toContain("no card");
  });

  it("keeps the session's own attempt open when the wake bound this card", async () => {
    for (const wake of [runFor(CARD), { ...runFor(CARD), contextSnapshot: undefined, taskId: CARD }]) {
      completeMock.mockClear();
      const { sweep, settleWake } = makeHarness({ resolve: wake });

      await sweep.tick(new Date(TICK_AT));
      await settleWake({ resolve: wake });

      expect(completeMock).not.toHaveBeenCalled();
    }
  });

  it("leaves the wake's own durable close to settle an attempt that is still in flight", async () => {
    // The wake never settles within the pass (a real reviewer session runs for minutes): the sweep must not
    // judge the row it just opened, because the only proof available is "still running".
    const { sweep } = makeHarness("never");

    const result = await sweep.tick(new Date(TICK_AT));

    expect(result.dispatched).toEqual([CARD]);
    expect(completeMock).not.toHaveBeenCalled();
  });

  it("keeps a rejected wake on the dispatch-failed class that DOES spend the attempt budget", async () => {
    const { sweep, settleWake } = makeHarness({ reject: new Error("reviewer session failed to launch") });

    await sweep.tick(new Date(TICK_AT));
    await settleWake({ reject: new Error("reviewer session failed to launch") });

    expect(completeMock).toHaveBeenCalledTimes(1);
    const reason = completeMock.mock.calls[0]![1].failureReasons?.[0] ?? "";
    // RUFU-559/RUFU-532: this class reached the point of starting and failed, so `unfinishedAttempts()` counts
    // it. Retagging it `engine-lost:` would leave `maxAttempts` with no counting class at all.
    expect(reason).toBe("dispatch-failed: reviewer session failed to launch");
  });

  it("survives a close that itself fails, without a second close or an unhandled rejection", async () => {
    completeMock.mockRejectedValue(new Error("ledger unreachable"));
    const { sweep, settleWake } = makeHarness({ resolve: null });

    await sweep.tick(new Date(TICK_AT));
    await expect(settleWake({ resolve: null })).resolves.toBeUndefined();

    expect(completeMock).toHaveBeenCalledTimes(1);
  });
});

describe("reviewerWakeStartedSessionFor", () => {
  it("recognises the card binding in either place the wake writes it", () => {
    expect(reviewerWakeStartedSessionFor(runFor(CARD), CARD)).toBe(true);
    expect(reviewerWakeStartedSessionFor({ id: "r", agentId: REVIEWER_ID, startedAt: TICK_ISO, endedAt: null, status: "active", taskId: CARD }, CARD)).toBe(true);
  });

  it("reports no session for a missing run or a run about a different card", () => {
    expect(reviewerWakeStartedSessionFor(null, CARD)).toBe(false);
    expect(reviewerWakeStartedSessionFor(undefined, CARD)).toBe(false);
    expect(reviewerWakeStartedSessionFor(runFor("OTHER"), CARD)).toBe(false);
    expect(reviewerWakeStartedSessionFor({ id: "r", agentId: REVIEWER_ID, startedAt: TICK_ISO, endedAt: null, status: "active" }, CARD)).toBe(false);
  });
});
