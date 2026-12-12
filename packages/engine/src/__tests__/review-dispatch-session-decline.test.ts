/*
FNXC:ReviewDispatchSessionDecline 2026-11-30-06:01 (review-budget-waste):
Nine cards on RunFusion (`proj_9326d74a133b421a`) sat `in-review`, status null, no `error`, permanently refused:
the journal repeated `parked: <id> (attempts=66) — no reviewer work dispatched` and `reviewer-busy … (attempts=66)`.
Their ledgers held only budget-EXEMPT history — every `failed` row closed with the `engine-lost:` prefix — plus 3-4
rows still `status='running'` with `claim_run_id` set, a future `lease_expires_at`, `invalidated_at IS NULL`, and
zero `project.agent_task_sessions` rows behind them. Those running rows were the whole charge, and `unfinishedAttempts`
≥ `maxAttempts` on them makes `parked` terminal once the card's one bounded budget revival is spent.

The arm that leaves such a row behind is the `stalled-attempt` re-dispatch: it is the only arm these cards ever
reach `dispatch()` through, and the containment proof it relied on was the wake's IDENTITY — while the sweep stamps
`contextSnapshot.taskId` onto the wake itself, so any heartbeat arm that closes its own run BEFORE the provider
session opens (the reviewer does not hold the checkout, the lane is over budget, a pause landed, the worktree
acquisition parked) hands back a run that "proves" a session that never existed. The rule these tests hold:
a wake that names its own pre-session decline closes the attempt it just opened, budget-exempt; a wake that
does not name one is never judged here.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CODE_REVIEW_GROUP_ID,
  isEngineLossReviewerRun,
  isEpochClosedReviewerRun,
  reviewerRunLaneDeclineSignature,
} from "@fusion/core";
import type { Agent, AgentHeartbeatRun, ReviewerRunRow, Task } from "@fusion/core";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  HEARTBEAT_PRE_SESSION_DECLINE_REASONS,
  HEARTBEAT_CHECKOUT_DECLINE_REASONS,
  heartbeatWakeDeclinedBeforeSession,
  isHeartbeatCheckoutDeclineReason,
} from "../agents/heartbeat-session-decline.js";
import {
  REVIEW_DISPATCH_BUDGET_KEY,
  ReviewDispatchSweep,
} from "../scheduling/review-dispatch-sweep.js";
import {
  countOptionalStepRevisionAttempts,
} from "../executor/optional-step-revision.js";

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

const TICK_AT = Date.parse("2026-11-30T06:00:00.000Z");
/** Each pass advances the clock past the sweep's start-latency window, exactly as 15 s ticks do in production. */
const PASS_STEP_MS = 10 * 60_000;
const CARD = "RUFU-947";
const BUSY_CARD = "RUFU-OTHER";
const REVIEWER_A = "agent-d6802303";
const REVIEWER_B = "agent-6774b4e6";
const LEASE_MS = 30 * 60_000;

/** Ledger rows and the card's History, as state rather than as a mock's call list: the budget IS these rows. */
let ledger: ReviewerRunRow[];
let taskLog: NonNullable<Task["log"]>;
let clockAt = TICK_AT;

function iso(at: number): string {
  return new Date(at).toISOString();
}

/** A closed attempt carrying one reason. */
function closedAttempt(id: string, round: number, at: number, status: ReviewerRunRow["status"], reason: string): ReviewerRunRow {
  return {
    id,
    taskId: CARD,
    reviewerAgentId: REVIEWER_A,
    status,
    reworkRound: round,
    startedAt: iso(at),
    completedAt: iso(at),
    invalidatedAt: null,
    failureReasons: [reason],
  };
}

/**
 * The production ledger: `engine-lost:` history the budget already exempts, plus the 3 attempts still `running`
 * that hold the entire charge — attributable (`claim_run_id`), lease-defended (`lease_expires_at` in the future),
 * and with no session of any kind behind them.
 */
function productionLedger(): ReviewerRunRow[] {
  const rows: ReviewerRunRow[] = [];
  for (let round = 1; round <= 62; round += 1) {
    rows.push(closedAttempt(`revrun_closed_${round}`, round, TICK_AT - 6 * 60 * 60_000, "failed", "engine-lost: no reviewer session started behind the attempt (the wake returned no run)"));
  }
  // The charge: rounds 63-66 are `rework_round` far above `DEFAULT_REVIEW_MAX_ATTEMPTS`, as measured.
  for (const round of [63, 64, 65, 66]) {
    const startedAt = TICK_AT - 10 * 60_000;
    rows.push({
      ...closedAttempt(`revrun_live_${round}`, round, startedAt, "failed", ""),
      status: "running",
      completedAt: null,
      failureReasons: ["review-budget-revival: attempt 1/1: verdict-less epoch …"],
      claimRunId: `review-dispatch:${CARD}:r${round}:${iso(startedAt)}`,
      leaseOwner: REVIEWER_A,
      leaseExpiresAt: iso(startedAt + LEASE_MS),
    });
  }
  return rows;
}

function reviewer(id: string): Agent {
  return { id, roles: ["reviewer"], runtimeConfig: { enabled: true } } as unknown as Agent;
}

function busyRun(agentId: string, taskId: string): AgentHeartbeatRun {
  return {
    id: `run-${agentId}`,
    agentId,
    taskId,
    status: "active",
    startedAt: iso(TICK_AT),
    endedAt: null,
  } as unknown as AgentHeartbeatRun;
}

/**
 * The run the wake hands back for THIS card. `contextSnapshot.taskId` is present because the DISPATCH stamped it
 * (that is the point: identity is not proof), and `reason` is what the heartbeat's own arm recorded.
 */
function wakeRunForCard(options: { status?: AgentHeartbeatRun["status"]; reason?: string; resultJson?: Record<string, unknown> }): AgentHeartbeatRun {
  const status = options.status ?? "completed";
  return {
    id: "run-reviewer-wake",
    agentId: REVIEWER_A,
    startedAt: iso(clockAt),
    endedAt: status === "active" ? null : iso(clockAt),
    status,
    contextSnapshot: { taskId: CARD },
    ...(options.reason !== undefined
      ? { resultJson: { reason: options.reason } }
      : options.resultJson !== undefined
        ? { resultJson: options.resultJson }
        : {}),
  } as unknown as AgentHeartbeatRun;
}

interface HarnessInput {
  runsByReviewer?: Record<string, AgentHeartbeatRun | null>;
  /** The value each dispatched wake resolves with; `reject` models a launch that failed. */
  wake: { resolve?: AgentHeartbeatRun | null; reject?: Error };
  maxBudgetRevivals?: number;
}

function makeHarness(input: HarnessInput) {
  const wakeInputs: Array<Record<string, unknown>> = [];
  const sweep = new ReviewDispatchSweep({
    store: {
      getProjectId: () => "proj_9326d74a133b421a",
      getSettings: async () => ({}),
      listTasks: async () => [{ id: CARD, column: "in-review", updatedAt: iso(TICK_AT - 86_400_000), paused: 0, userPaused: 0 }],
      getTask: async () => ({ id: CARD, column: "in-review", log: taskLog }),
      getTaskWorkflowSelection: () => undefined,
      getTaskWorkflowSelectionsAsync: async (ids: string[]) => new Map(
        ids.map((id) => [id, { workflowId: "builtin:coding", stepIds: [] }]),
      ),
      asyncLayer: { projectId: "proj_9326d74a133b421a", transactionImmediate: async () => [] as unknown[] },
      logEntry: async (_taskId: string, action: string, outcome: string) => {
        taskLog.push({ timestamp: iso(clockAt), action, outcome });
      },
      logEntryOnce: async (_taskId: string, entry: { action: string; outcome: string }) => {
        taskLog.push({ timestamp: iso(clockAt), action: entry.action, outcome: entry.outcome });
        return true;
      },
    } as never,
    agentStore: {
      listAgents: async () => [reviewer(REVIEWER_A), reviewer(REVIEWER_B)],
      getActiveHeartbeatRun: async (agentId: string) => input.runsByReviewer?.[agentId] ?? null,
    } as never,
    heartbeatMonitor: {
      executeHeartbeat: (wakeInput: Record<string, unknown>) => {
        wakeInputs.push(wakeInput);
        if (input.wake.reject) return Promise.reject(input.wake.reject);
        return Promise.resolve(input.wake.resolve ?? null);
      },
    } as never,
    projectId: "proj_9326d74a133b421a",
    graceMs: 0,
    maxBudgetRevivals: input.maxBudgetRevivals,
    now: () => clockAt,
  });
  return { sweep, wakeInputs };
}

/** One production tick, then the settle of the fire-and-forget containment hung off the wake promise. */
async function pass(sweep: ReviewDispatchSweep) {
  const result = await sweep.tick(new Date(clockAt));
  for (let drain = 0; drain < 5; drain += 1) await new Promise((resolve) => setImmediate(resolve));
  clockAt += PASS_STEP_MS;
  return result;
}

/** What `unfinishedAttempts` counts, recomputed from the rows rather than from the sweep's own verdict. */
function charged(rows: ReviewerRunRow[]): number {
  return rows.filter(
    (row) => !(row.completedAt !== null && (row.status === "approve" || row.status === "revise"))
      && row.status !== "skipped"
      && !isEngineLossReviewerRun(row)
      && reviewerRunLaneDeclineSignature(row) === null
      && !isEpochClosedReviewerRun(row),
  ).length;
}

function liveRows(): ReviewerRunRow[] {
  return ledger.filter((row) => row.completedAt === null && row.invalidatedAt === null);
}

beforeEach(() => {
  clockAt = TICK_AT;
  ledger = [];
  taskLog = [];
  openMock.mockReset();
  openMock.mockImplementation(async (_store, open) => {
    const row: ReviewerRunRow = {
      id: `revrun_${open.reworkRound}`,
      taskId: open.taskId,
      reviewerAgentId: open.reviewerAgentId,
      status: "running",
      reworkRound: open.reworkRound,
      startedAt: open.at,
      completedAt: null,
      invalidatedAt: null,
      claimRunId: open.claimRunId ?? null,
      leaseOwner: open.leaseOwner ?? open.reviewerAgentId,
      leaseExpiresAt: open.leaseExpiresAt ?? null,
      failureReasons: null,
    };
    ledger.push(row);
    return { created: true, id: row.id };
  });
  completeMock.mockReset();
  completeMock.mockImplementation(async (_store, close) => {
    const row = ledger.find((candidate) => candidate.id === close.id);
    // The one-way transition the real UPDATE guards: only a live, un-invalidated row settles.
    if (!row || row.completedAt !== null || row.invalidatedAt !== null) return false;
    row.status = close.status;
    row.completedAt = close.at;
    row.failureReasons = close.failureReasons ?? null;
    // A settled attempt defends nothing: the real statement drops the window with the status.
    row.leaseExpiresAt = null;
    return true;
  });
  invalidateMock.mockReset();
  invalidateMock.mockImplementation(async (_store, taskId, at, reason) => {
    let retired = 0;
    for (const row of ledger) {
      if (row.taskId !== taskId || row.invalidatedAt !== null) continue;
      row.invalidatedAt = at;
      row.leaseExpiresAt = null;
      if (reason) row.failureReasons = [...(row.failureReasons ?? []), reason];
      retired += 1;
    }
    return retired;
  });
  listMock.mockReset();
  listMock.mockImplementation(async () => [...ledger].sort((a, b) => a.startedAt.localeCompare(b.startedAt)));
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("an attempt the wake declined before opening a session cannot hold the review budget", () => {
  it("releases the measured production shape instead of parking it forever", async () => {
    ledger = productionLedger();
    const strandedBefore = liveRows();
    expect(charged(ledger)).toBe(4);
    // Pool idle per the snapshot: the reviewer allocated earlier in the tick carries no observable run, so no
    // `reviewer-busy` arm is available and the budget check is what answers. This is the arm under test.
    const { sweep } = makeHarness({
      wake: { resolve: wakeRunForCard({ reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.checkoutConflict }) },
    });

    for (let passNumber = 1; passNumber <= 5; passNumber += 1) {
      const result = await pass(sweep);
      expect(result.classes.parked, `pass ${passNumber}`).toBe(0);
      expect(result.dispatched, `pass ${passNumber}`).toEqual([CARD]);
      // Every attempt this pass opened was closed inside this pass: nothing survives to be counted.
      expect(liveRows(), `pass ${passNumber} live rows`).toEqual([]);
      expect(charged(ledger), `pass ${passNumber} charge`).toBe(0);
    }

    const closes = completeMock.mock.calls.map((call) => call[1]);
    expect(closes.length).toBeGreaterThanOrEqual(5);
    for (const close of closes) {
      expect(close.status).toBe("failed");
      // Never a verdict, and budget-exempt: an attempt nobody reviewed is not an attempted review (RUFU-559).
      expect(close.failureReasons?.[0]).toMatch(/^engine-lost:/);
      expect(close.failureReasons?.[0]).toContain("no reviewer session opened behind the attempt");
      expect(close.failureReasons?.[0]).toContain("checkout_conflict");
    }
    // The rows the reap owns were not touched by this lane's close: the revival that retired them is the epoch
    // close's own write, and none of them was ever settled `failed` by containment.
    for (const stranded of strandedBefore) {
      const row = ledger.find((candidate) => candidate.id === stranded.id)!;
      expect(completeMock.mock.calls.some((call) => call[1].id === row.id)).toBe(false);
    }
  });

  /*
  FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
  The decline-table over the producer-side CHECKOUT class. Each member must be named in the containment
  close's reason, so a producer rename cannot silently un-name the class: the table reads the exported subset,
  never a re-typed literal, and the subset is derived member-by-member from the pre-session vocabulary. A
  member that stops being a named pre-session decline breaks `heartbeatWakeDeclinedBeforeSession` first, which
  is the drift the module's header rule exists to catch.
  */
  it("names every member of the exported checkout decline class in the containment close", async () => {
    for (const [memberName, memberReason] of Object.entries(HEARTBEAT_CHECKOUT_DECLINE_REASONS)) {
      expect(HEARTBEAT_PRE_SESSION_DECLINE_REASONS[memberName as keyof typeof HEARTBEAT_PRE_SESSION_DECLINE_REASONS]).toBe(memberReason);
      expect(isHeartbeatCheckoutDeclineReason(memberReason), memberName).toBe(true);

      ledger = [];
      completeMock.mockClear();
      openMock.mockClear();
      clockAt = TICK_AT;
      const { sweep } = makeHarness({
        wake: { resolve: wakeRunForCard({ reason: memberReason }) },
        maxBudgetRevivals: 0,
      });

      await pass(sweep);

      const closes = completeMock.mock.calls.map((call) => call[1]);
      expect(closes.length, memberName).toBeGreaterThanOrEqual(1);
      for (const close of closes) {
        expect(close.status, memberName).toBe("failed");
        expect(close.failureReasons?.[0], memberName).toMatch(/^engine-lost:/);
        expect(close.failureReasons?.[0], memberName).toContain("no reviewer session opened behind the attempt");
        expect(close.failureReasons?.[0], memberName).toContain(memberReason);
      }
    }
  });

  it("leaves the attempt open when the wake's session ran, and lets the charge land", async () => {
    // Same decline machinery, a wake that named nothing: a real review delivered and its close belongs to
    // `fn_record_review_verdict`, so containment must not touch it — and the budget must still be spendable.
    ledger = [
      closedAttempt("revrun_1", 1, TICK_AT - 3 * 3_600_000, "failed", "dispatch-failed: reviewer session failed to launch"),
      closedAttempt("revrun_2", 2, TICK_AT - 2 * 3_600_000, "failed", "dispatch-failed: reviewer session failed to launch"),
    ];
    const { sweep } = makeHarness({
      wake: { resolve: wakeRunForCard({ resultJson: { summary: "reviewed", toolCallCount: 7 } }) },
      maxBudgetRevivals: 0,
    });

    const first = await pass(sweep);
    expect(first.classes["stalled-attempt"]).toBe(1);
    expect(first.dispatched).toEqual([CARD]);
    expect(ledger.find((row) => row.id === "revrun_3")?.status).toBe("running");
    expect(completeMock).not.toHaveBeenCalled();
    // A session that ran is a charged attempt: `maxAttempts` keeps its counting class (RUFU-381).
    expect(charged(ledger)).toBe(3);

    // The charge landed, so the third charged attempt parks the card on the next pass.
    expect((await pass(sweep)).classes.parked).toBe(1);
  });

  it("leaves a still-active wake alone, because nothing about it proves an absent session", async () => {
    ledger = [];
    const { sweep } = makeHarness({
      wake: { resolve: wakeRunForCard({ status: "active" }) },
      maxBudgetRevivals: 0,
    });

    const result = await pass(sweep);
    expect(result.dispatched).toEqual([CARD]);
    expect(completeMock).not.toHaveBeenCalled();
    expect(liveRows().length).toBe(1);
  });

  it("never closes a row for a reason outside the named declines", async () => {
    // `heartbeat_model_unavailable` is also written by the catch around a session that DID run: naming it would
    // close attempts whose sessions existed, which is the one thing this close may not do.
    ledger = [];
    const { sweep } = makeHarness({
      wake: { resolve: wakeRunForCard({ reason: "heartbeat_model_unavailable" }) },
      maxBudgetRevivals: 0,
    });

    await pass(sweep);
    expect(completeMock).not.toHaveBeenCalled();
    expect(liveRows().length).toBe(1);
  });

  it("never closes a live row it did not open this pass, lease and all", async () => {
    ledger = productionLedger();
    const before = JSON.parse(JSON.stringify(ledger)) as ReviewerRunRow[];
    // Both reviewers occupied elsewhere: the honest answer is a wait, and a wait opens and closes nothing.
    const { sweep } = makeHarness({
      runsByReviewer: {
        [REVIEWER_A]: busyRun(REVIEWER_A, BUSY_CARD),
        [REVIEWER_B]: busyRun(REVIEWER_B, `${BUSY_CARD}-2`),
      },
      wake: { resolve: wakeRunForCard({ reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.checkoutConflict }) },
      maxBudgetRevivals: 0,
    });

    const result = await pass(sweep);

    expect(result.classes["reviewer-busy"]).toBe(1);
    expect(result.dispatched).toEqual([]);
    expect(openMock).not.toHaveBeenCalled();
    expect(completeMock).not.toHaveBeenCalled();
    // The lease-defended rows are still live and still charged; only the reap may judge them, and only once
    // `isReviewerRunLeaseDefended` stops defending them.
    expect(ledger).toEqual(before);
    expect(charged(ledger)).toBe(4);
    expect(taskLog).toEqual([]);
    expect(countOptionalStepRevisionAttempts({ log: taskLog }, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID)).toBe(0);
  });

  it("keeps a rejected wake on the dispatch-failed class that DOES spend the budget", async () => {
    ledger = [];
    const { sweep } = makeHarness({
      wake: { reject: new Error("reviewer session failed to launch") },
      maxBudgetRevivals: 0,
    });

    await pass(sweep);
    expect(completeMock).toHaveBeenCalledTimes(1);
    expect(completeMock.mock.calls[0]![1].failureReasons?.[0]).toBe("dispatch-failed: reviewer session failed to launch");
    expect(charged(ledger)).toBe(1);
  });
});

describe("heartbeatWakeDeclinedBeforeSession", () => {
  it("names a decline only from the reason the producing arm wrote", () => {
    for (const reason of Object.values(HEARTBEAT_PRE_SESSION_DECLINE_REASONS)) {
      expect(heartbeatWakeDeclinedBeforeSession({
        id: "r", agentId: "a", startedAt: iso(TICK_AT), endedAt: iso(TICK_AT), status: "completed",
        resultJson: { reason },
      })).toBe(reason);
    }
  });

  it("proves nothing about an absent run, a live run, a reasonless run, or an unnamed reason", () => {
    expect(heartbeatWakeDeclinedBeforeSession(null)).toBeNull();
    expect(heartbeatWakeDeclinedBeforeSession(undefined)).toBeNull();
    expect(heartbeatWakeDeclinedBeforeSession({ id: "r", agentId: "a", startedAt: iso(TICK_AT), endedAt: null, status: "active" })).toBeNull();
    expect(heartbeatWakeDeclinedBeforeSession({
      id: "r", agentId: "a", startedAt: iso(TICK_AT), endedAt: iso(TICK_AT), status: "completed",
      resultJson: { summary: "reviewed", toolCallCount: 12 },
    })).toBeNull();
    expect(heartbeatWakeDeclinedBeforeSession({
      id: "r", agentId: "a", startedAt: iso(TICK_AT), endedAt: iso(TICK_AT), status: "completed",
      resultJson: { reason: "wake_superseded" },
    })).toBeNull();
  });
});

/*
Structural ratchet, not a comment assertion: the arms in `agent-heartbeat.ts` must write the SAME exported value the
matcher reads. A literal kept on the producing side is a rename away from orphaning every declined attempt again,
and no behavioural test can see that drift.
*/
describe("the decline vocabulary has one writer", () => {
  it("is written through the shared constants, never as a repeated literal", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../agent-heartbeat.ts", import.meta.url)),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

    expect(source).toContain("HEARTBEAT_PRE_SESSION_DECLINE_REASONS.");
    for (const reason of Object.values(HEARTBEAT_PRE_SESSION_DECLINE_REASONS)) {
      expect(source, `reason literal: ${reason}`).not.toContain(`reason: "${reason}"`);
    }
  });
});
