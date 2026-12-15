/*
FNXC:StoreTransportFailure 2026-12-14-01:52 (RUFU-1196 Code Review):
The review-dispatch pool loop's per-reviewer busy probe is a store read, and the production catch arm
(review-dispatch-sweep.ts, the `busyProbeError` branch) needs its own reachability proof — the pure
`resolveReviewSlot` coverage in review-dispatch-sweep-store-probe.test.ts decides the verdict's MEANING,
not that the sweep actually reaches the arm. This file drives `sweep.tick()` with a store whose
`getActiveHeartbeatRun` rejects for exactly one reviewer of a two-reviewer pool, and asserts:

- the dropped lane is recorded UNREADABLE and skipped for that candidate — the pass continues and the
  OTHER reviewer still dispatches in the same tick;
- the unreadable lane is never the evidence behind a `reviewer-busy` verdict (no decline row claiming
  there were zero reviewers, no busy class);
- a genuinely busy reviewer (an active run the store answers with) stays busy — the drop arm is not a
  way past the busy gate;
- a pool where EVERY readable verdict is unreadable waits on `probeUnreadable` instead of calling the
  pool busy or dispatching blind.

Harness shape is borrowed from review-dispatch-capacity-wait.test.ts: same mocked core ledger writers,
same in-memory task store double — a new harness here would prove the harness, not the lane.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentHeartbeatRun, ReviewerRunRow } from "@fusion/core";
import { ReviewDispatchSweep } from "../scheduling/review-dispatch-sweep.js";

vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  openReviewerRunForTask: vi.fn(),
  completeReviewerRunForTask: vi.fn(),
  invalidateReviewerRunsForTask: vi.fn(),
  listReviewerRunsForTask: vi.fn(),
}));

import { listReviewerRunsForTask, openReviewerRunForTask } from "@fusion/core";

const openMock = vi.mocked(openReviewerRunForTask);
const listMock = vi.mocked(listReviewerRunsForTask);

const TICK_AT = Date.parse("2026-12-02T17:31:33.000Z");
const TICK_ISO = new Date(TICK_AT).toISOString();
const CARD = "RUFU-1196";
const REVIEWER_A = "agent-d6802303";
const REVIEWER_B = "agent-6774b4e6";

/** The verbatim error shape the production engine log carried in the incident burst. */
function transportDrop(): Error & { syscall: string } {
  return Object.assign(new Error("write CONNECTION_ENDED 127.0.0.1:54321"), { syscall: "write" });
}

function reviewer(id: string): Agent {
  return { id, roles: ["reviewer"], runtimeConfig: { enabled: true } } as unknown as Agent;
}

function activeRun(agentId: string): AgentHeartbeatRun {
  return {
    id: `run-${agentId}`,
    agentId,
    taskId: "RUFU-OTHER",
    status: "active",
    startedAt: "2026-12-02T17:00:00.000Z",
    endedAt: null,
  } as unknown as AgentHeartbeatRun;
}

/**
 * Three spent verdict-less attempts: with an empty ledger the classifier's `never-dispatched` arm ignores
 * the busy run entirely (dispatch is gated on `free`, not on the class), so the capacity-wait verdict the
 * busy case must assert needs a ledger — the same fixture shape the production `reviewer-busy` accounting
 * uses (review-dispatch-capacity-wait.test.ts).
 */
function spentLedger(): ReviewerRunRow[] {
  return [1, 2, 3].map((round) => ({
    id: `revrun_${round}`,
    taskId: CARD,
    reviewerAgentId: REVIEWER_A,
    status: "failed",
    reworkRound: round,
    startedAt: "2026-12-02T16:00:00.000Z",
    completedAt: "2026-12-02T16:00:00.000Z",
    invalidatedAt: null,
    failureReasons: ["dispatch-failed: reviewer session failed to launch"],
  })) as ReviewerRunRow[];
}

/** One reviewer's verdict for this tick: free, busy with a live run, or a read that rejects. */
type Verdict = { kind: "free" } | { kind: "busy" } | { kind: "drop" };

interface HarnessInput {
  verdictsByReviewer: Record<string, Verdict>;
  /** Ledger rows the card holds when the pass starts (default: none). */
  ledger?: ReviewerRunRow[];
}

function makeHarness(input: HarnessInput) {
  const wakeInputs: Array<Record<string, unknown>> = [];
  const agentStore = {
    listAgents: async () => [reviewer(REVIEWER_A), reviewer(REVIEWER_B)],
    getActiveHeartbeatRun: async (agentId: string) => {
      const verdict = input.verdictsByReviewer[agentId] ?? { kind: "free" };
      if (verdict.kind === "drop") throw transportDrop();
      if (verdict.kind === "busy") return activeRun(agentId);
      return null;
    },
  };
  const heartbeatMonitor = {
    executeHeartbeat: (wakeInput: Record<string, unknown>) => {
      wakeInputs.push(wakeInput);
      return Promise.resolve(null);
    },
  };
  const taskLog: NonNullable<import("@fusion/core").Task["log"]> = [];
  const store = {
    getProjectId: () => "proj_9326d74a133b421a",
    getSettings: async () => ({}),
    listTasks: async () => [{ id: CARD, column: "in-review", updatedAt: "2026-12-02T16:00:00.000Z", paused: 0, userPaused: 0 }],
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
    recordRunAuditEvent: vi.fn(async () => undefined),
  };

  const sweep = new ReviewDispatchSweep({
    store: store as never,
    agentStore: agentStore as never,
    heartbeatMonitor: heartbeatMonitor as never,
    projectId: "proj_9326d74a133b421a",
    graceMs: 0,
    now: () => TICK_AT,
  });
  listMock.mockImplementation(async (): Promise<ReviewerRunRow[]> => input.ledger ?? []);

  return { sweep, wakeInputs, taskLog };
}

beforeEach(() => {
  // A spy stack that survives tests lets one case's warn leak into the next case's not.toContain.
  vi.clearAllMocks();
  openMock.mockReset();
  openMock.mockImplementation(async () => ({ created: true, id: "revrun_1" }));
  listMock.mockReset();
  listMock.mockImplementation(async (): Promise<ReviewerRunRow[]> => []);
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("review-dispatch pool against a dropped busy probe (RUFU-1196)", () => {
  it("skips the unreadable reviewer and still dispatches the other in the same pass", async () => {
    const { sweep, wakeInputs } = makeHarness({
      verdictsByReviewer: { [REVIEWER_A]: { kind: "drop" }, [REVIEWER_B]: { kind: "free" } },
    });

    const result = await sweep.tick(new Date(TICK_AT));
    // The pass survived: the card reached the reviewer whose verdict WAS readable.
    expect(result.dispatched).toEqual([CARD]);
    expect(wakeInputs).toHaveLength(1);
    expect(openMock).toHaveBeenCalledTimes(1);
    // `openReviewerRunForTask(store, open)` — the second argument is the open descriptor.
    expect(openMock.mock.calls[0]![1].reviewerAgentId).toBe(REVIEWER_B);
    // The unreadable lane is named as unknown — not busy, not free, and never the zero-reviewer decline.
    expect(result.classes["reviewer-busy"] ?? 0).toBe(0);
    // The named skip line, carrying the reviewer it skipped.
    expect((console.warn as ReturnType<typeof vi.spyOn>).mock.calls.flat().join("\n"))
      .toContain(`reviewer-busy-probe-unreadable reviewer=${REVIEWER_A}`);
  });

  it("never calls the pool busy off an unreadable probe when the other lane is genuinely busy", async () => {
    const { sweep } = makeHarness({
      verdictsByReviewer: { [REVIEWER_A]: { kind: "drop" }, [REVIEWER_B]: { kind: "busy" } },
    });

    const result = await sweep.tick(new Date(TICK_AT));
    // No dispatch (nobody provably free) AND no `reviewer-busy` verdict: the unreadable half is exactly
    // the half that might be free, so the sweep must WAIT rather than charge the card to a busy pool.
    expect(result.dispatched).toEqual([]);
    expect(result.classes["reviewer-busy"] ?? 0).toBe(0);
    expect((console.warn as ReturnType<typeof vi.spyOn>).mock.calls.flat().join("\n"))
      .toContain(`reviewer-busy-probe-unreadable reviewer=${REVIEWER_A}`);
  });

  it("keeps a genuinely busy reviewer busy", async () => {
    const { sweep, wakeInputs } = makeHarness({
      verdictsByReviewer: { [REVIEWER_A]: { kind: "busy" }, [REVIEWER_B]: { kind: "busy" } },
      ledger: spentLedger(),
    });

    const result = await sweep.tick(new Date(TICK_AT));

    expect(result.dispatched).toEqual([]);
    expect(wakeInputs).toEqual([]);
    expect(result.classes["reviewer-busy"] ?? 0).toBe(1);
    expect((console.warn as ReturnType<typeof vi.spyOn>).mock.calls.flat().join("\n"))
      .not.toContain("reviewer-busy-probe-unreadable");
  });

  it("waits on probe-unreadable instead of dispatching blind when every lane is unreadable", async () => {
    const { sweep, wakeInputs } = makeHarness({
      verdictsByReviewer: { [REVIEWER_A]: { kind: "drop" }, [REVIEWER_B]: { kind: "drop" } },
    });

    const result = await sweep.tick(new Date(TICK_AT));

    expect(result.dispatched).toEqual([]);
    expect(wakeInputs).toEqual([]);
    // The pool has no zero-reviewer decline (both lanes exist), and the wait is attributed to the probe.
    expect(result.classes["reviewer-busy"] ?? 0).toBe(0);
    const warnText = (console.warn as ReturnType<typeof vi.spyOn>).mock.calls.flat().join("\n");
    expect(warnText).toContain(`reviewer-busy-probe-unreadable reviewer=${REVIEWER_A}`);
    expect(warnText).toContain(`reviewer-busy-probe-unreadable reviewer=${REVIEWER_B}`);
  });
});