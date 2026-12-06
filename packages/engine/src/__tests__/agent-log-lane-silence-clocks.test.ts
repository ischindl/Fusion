/**
 * RUFU-215 — a heartbeat's poll rows satisfy NO lane's silence clock.
 *
 * Every clock in this file reads the CARD's own agent log, which is also the file a heartbeat bound to that
 * card appends to (its streamed reasoning, plus the tool rows of its own diagnostic reads — the recursive
 * amplifier). Each clock used to decide from the row's `agent` field, which is written by the logger's
 * CONSTRUCTOR and not by the session producing the row, so a poll written under a task-lane role answered
 * the question "did this lane act?" with the heartbeat's own liveness.
 *
 * Each case is written as a pair, because the change is only correct in both directions:
 *   - a heartbeat row carrying that lane's ROLE must NOT reset the clock (the defect);
 *   - a legacy row with NO lane must still answer it (the regression clause 3 protects).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLogEntry, Settings, TaskStore } from "@fusion/core";

import { SelfHealingManager } from "../self-healing.js";
import {
  PROMPT_WRITE_OUTPUT_BUDGET_NEEDLES,
  PROMPT_WRITE_OUTPUT_BUDGET_TOOL_NAME,
  detectPromptWriteOutputBudgetAttempt,
} from "../healing/prompt-write-output-budget.js";
import { hasTrailingConsecutiveToolFailures } from "../executor/has-trailing-consecutive-tool-failures.js";

const TASK_ID = "RUFU-215";

type ReadCall = { method: string; options?: Record<string, unknown> };

function row(overrides: Partial<AgentLogEntry> & { timestamp: string }): AgentLogEntry {
  return { taskId: TASK_ID, type: "text", text: "row", ...overrides };
}

function heartbeat(overrides: Partial<AgentLogEntry> & { timestamp: string }): AgentLogEntry {
  return row({ lane: "heartbeat", ...overrides });
}

/**
 * A store whose `getAgentLogs`/`getAgentLogCount` behave like the real ones: `excludeLane` filters BEFORE the
 * window is cut, so a test cannot pass by merely widening a limit.
 */
function logStore(rows: AgentLogEntry[], extra: Record<string, unknown> = {}) {
  const calls: ReadCall[] = [];
  const kept = (options?: Record<string, unknown>) => {
    const excludeLane = options?.excludeLane;
    return excludeLane === undefined ? rows : rows.filter((entry) => entry.lane !== excludeLane);
  };
  const page = (options?: Record<string, unknown>) => {
    const list = kept(options);
    const limit = typeof options?.limit === "number" ? options.limit : list.length;
    return list.slice(Math.max(0, list.length - limit));
  };
  const store = {
    getAgentLogs: vi.fn(async (_taskId: string, options?: Record<string, unknown>) => {
      calls.push({ method: "getAgentLogs", options });
      if (options?.type) return page(options).filter((entry) => entry.type === options.type);
      return page(options);
    }),
    getAgentLogCount: vi.fn(async (_taskId: string, options?: Record<string, unknown>) => {
      calls.push({ method: "getAgentLogCount", options });
      return kept(options).length;
    }),
    ...extra,
  } as unknown as TaskStore;
  return { store, calls };
}

describe("merger wedge silence clock", () => {
  let tasks: Map<string, Record<string, unknown>>;
  let readCalls: ReadCall[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
    tasks = new Map([
      [TASK_ID, {
        id: TASK_ID,
        title: TASK_ID,
        description: TASK_ID,
        column: "in-review",
        status: "reviewing",
        paused: false,
        blockedBy: null,
        dependencies: [],
        steps: [{ name: "Ship", status: "done" }],
        log: [],
        updatedAt: "2026-01-01T00:00:00.000Z",
      }],
    ]);
    readCalls = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function managerWith(rows: AgentLogEntry[]) {
    const built = logStore(rows, {
      getSettings: vi.fn().mockResolvedValue({
        globalPause: false,
        enginePaused: false,
        autoMerge: true,
        taskStuckTimeoutMs: 15 * 60_000,
      } as unknown as Settings),
      listTasks: vi.fn(async (options?: { column?: string }) => {
        const all = Array.from(tasks.values());
        return options?.column ? all.filter((task) => task.column === options.column) : all;
      }),
      getTask: vi.fn(async (id: string) => tasks.get(id) ?? null),
      updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
        tasks.set(id, { ...(tasks.get(id) ?? {}), ...patch });
      }),
      logEntry: vi.fn().mockResolvedValue(undefined),
      recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
      workflowDefinitionEpoch: vi.fn(() => 0),
      getCompletionHandoffAcceptedMarker: vi.fn().mockReturnValue(null),
      parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
    });
    readCalls = built.calls;
    const abortActiveMerge = vi.fn().mockReturnValue(true);
    const enqueueMerge = vi.fn().mockReturnValue(true);
    const clearMergeActive = vi.fn();
    const manager = new SelfHealingManager(built.store, {
      rootDir: "/tmp/rufu-215",
      getActiveMergeTaskId: () => TASK_ID,
      getActiveMergeStartedAtMs: () => Date.parse("2026-01-01T00:00:00.000Z"),
      abortActiveMerge,
      enqueueMerge,
      clearMergeActive,
    });
    return { manager, abortActiveMerge, enqueueMerge, clearMergeActive };
  }

  it("reclaims a wedged merge when the only recent merger-role rows are heartbeat writes", async () => {
    // One merger row 60 min ago, then polls carrying the merger ROLE. Before attribution those polls
    // answered "the merger acted 1 minute ago" and the wedge was never reclaimed.
    const { manager, abortActiveMerge, enqueueMerge } = managerWith([
      row({ agent: "merger", timestamp: "2026-01-01T00:00:00.000Z", type: "tool", text: "fn_task_show" }),
      heartbeat({ agent: "merger", timestamp: "2026-01-01T00:58:00.000Z", text: "poll" }),
      heartbeat({ agent: "merger", timestamp: "2026-01-01T00:59:00.000Z", text: "poll" }),
    ]);

    expect(await manager.recoverWedgedActiveMerge()).toBe(1);
    expect(abortActiveMerge).toHaveBeenCalledWith(TASK_ID, "wedged-active-merge-no-merger-progress");
    expect(enqueueMerge).toHaveBeenCalledWith(TASK_ID);
    manager.stop();
  });

  it("does not reclaim when a legacy merger row with no lane is recent (clause 3, unchanged behavior)", async () => {
    const { manager, abortActiveMerge } = managerWith([
      // No `lane`: every row in a pre-attribution transcript. 5 minutes of silence is under the floor.
      row({ agent: "merger", timestamp: "2026-01-01T00:55:00.000Z", type: "tool", text: "bash" }),
    ]);

    expect(await manager.recoverWedgedActiveMerge()).toBe(0);
    expect(abortActiveMerge).not.toHaveBeenCalled();
    manager.stop();
  });

  it("does not reclaim when an explicitly labelled merger-lane row is recent", async () => {
    const { manager, abortActiveMerge } = managerWith([
      row({ agent: "merger", lane: "merger", timestamp: "2026-01-01T00:55:00.000Z", type: "tool", text: "bash" }),
      heartbeat({ agent: "merger", timestamp: "2026-01-01T00:59:00.000Z", text: "poll" }),
    ]);

    expect(await manager.recoverWedgedActiveMerge()).toBe(0);
    expect(abortActiveMerge).not.toHaveBeenCalled();
    manager.stop();
  });

  it("requests the heartbeat-excluded window, because a poll-saturated 80-row window cannot be filtered after the cut", async () => {
    const mergerRow = row({ agent: "merger", timestamp: "2026-01-01T00:55:00.000Z", type: "tool", text: "bash" });
    const polls = Array.from({ length: 200 }, (_, index) => heartbeat({
      agent: "merger",
      timestamp: new Date(Date.parse("2026-01-01T00:56:00.000Z") + index * 1000).toISOString(),
      text: "poll",
    }));
    const { manager } = managerWith([mergerRow, ...polls]);

    // The merger's own row is real and recent, so the card must stay un-reclaimed — but only because the
    // read asked for the lane-excluded set. With 200 polls after it, a limit-only window of 80 rows would
    // have contained nothing but polls and the card would read as silent.
    expect(await manager.recoverWedgedActiveMerge()).toBe(0);
    const read = readCalls.find((call) => call.method === "getAgentLogs");
    expect(read?.options?.excludeLane).toBe("heartbeat");
    expect(typeof read?.options?.limit).toBe("number");
    manager.stop();
  });
});

describe("planning output-budget detector", () => {
  function budgetRow(overrides: Partial<AgentLogEntry> & { timestamp: string }): AgentLogEntry {
    return row({
      type: "tool_error",
      text: PROMPT_WRITE_OUTPUT_BUDGET_TOOL_NAME,
      detail: JSON.stringify({ error: PROMPT_WRITE_OUTPUT_BUDGET_NEEDLES[0] }),
      ...overrides,
    });
  }

  it("does not charge the planner's attempt with a truncation the heartbeat produced", async () => {
    const { store, calls } = logStore([
      budgetRow({ lane: "heartbeat", agent: "triage", timestamp: "2026-12-05T10:00:00.000Z" }),
    ]);

    expect(await detectPromptWriteOutputBudgetAttempt(store, TASK_ID, "2026-12-05T09:00:00.000Z"))
      .toEqual({ hit: false, rowCount: 0 });
    expect(calls[0]?.options?.excludeLane).toBe("heartbeat");
  });

  it("still charges a legacy unattributed truncation row inside the attempt window", async () => {
    const { store } = logStore([
      budgetRow({ agent: "triage", timestamp: "2026-12-05T10:00:00.000Z" }),
    ]);

    expect(await detectPromptWriteOutputBudgetAttempt(store, TASK_ID, "2026-12-05T09:00:00.000Z"))
      .toEqual({ hit: true, rowCount: 1 });
  });

  it("counts the planner's own labelled row while refusing a heartbeat row carrying the same marker", async () => {
    const { store } = logStore([
      budgetRow({ lane: "heartbeat", agent: "triage", timestamp: "2026-12-05T10:00:00.000Z" }),
      budgetRow({ lane: "triage", agent: "triage", timestamp: "2026-12-05T10:00:01.000Z" }),
    ]);

    expect(await detectPromptWriteOutputBudgetAttempt(store, TASK_ID, "2026-12-05T09:00:00.000Z"))
      .toEqual({ hit: true, rowCount: 1 });
  });

  it("composes the lane test even against a reader that cannot honour excludeLane", async () => {
    // A store that ignores the option is not hypothetical: the minimal fakes this seam already tolerates
    // accept an options bag they do not implement. The row-level predicate is the second half of the fix
    // precisely so such a reader cannot charge a poll.
    const rows = [budgetRow({ lane: "heartbeat", agent: "triage", timestamp: "2026-12-05T10:00:00.000Z" })];
    const laneBlindStore = { getAgentLogs: vi.fn(async () => rows) } as unknown as TaskStore;

    expect(await detectPromptWriteOutputBudgetAttempt(laneBlindStore, TASK_ID, "2026-12-05T09:00:00.000Z"))
      .toEqual({ hit: false, rowCount: 0 });
  });
});

describe("executor trailing tool-failure detector", () => {
  function failureRow(overrides: Partial<AgentLogEntry> & { timestamp: string }): AgentLogEntry {
    return row({ type: "tool_error", text: "fn_run_verification", ...overrides });
  }

  it("does not let heartbeat failures sit in front of the cursor the executor resumes from", async () => {
    const { store, calls } = logStore([
      failureRow({ lane: "heartbeat", agent: "executor", timestamp: "2026-12-05T10:00:00.000Z" }),
      failureRow({ lane: "heartbeat", agent: "executor", timestamp: "2026-12-05T10:00:01.000Z" }),
    ]);

    expect(await hasTrailingConsecutiveToolFailures({ store }, TASK_ID, 0, 2)).toBe(false);
    expect(calls.every((call) => call.options?.excludeLane === "heartbeat")).toBe(true);
  });

  it("still trips on legacy unattributed trailing failures", async () => {
    const { store } = logStore([
      failureRow({ agent: "executor", timestamp: "2026-12-05T10:00:00.000Z" }),
      failureRow({ agent: "executor", timestamp: "2026-12-05T10:00:01.000Z" }),
    ]);

    expect(await hasTrailingConsecutiveToolFailures({ store }, TASK_ID, 0, 2)).toBe(true);
  });

  it("counts the delta and the page over one row set, so a heartbeat tick cannot reset the streak", async () => {
    // Cursor 0 against a log whose first two rows are the executor's real failures, followed by polls.
    // Excluding the lane keeps `currentCount - cursor` a difference of the same rows the page returns.
    const { store, calls } = logStore([
      failureRow({ lane: "executor", agent: "executor", timestamp: "2026-12-05T10:00:00.000Z" }),
      failureRow({ lane: "executor", agent: "executor", timestamp: "2026-12-05T10:00:01.000Z" }),
      row({ lane: "heartbeat", agent: "executor", type: "text", timestamp: "2026-12-05T10:00:02.000Z" }),
      row({ lane: "heartbeat", agent: "executor", type: "text", timestamp: "2026-12-05T10:00:03.000Z" }),
    ]);

    expect(await hasTrailingConsecutiveToolFailures({ store }, TASK_ID, 0, 2)).toBe(true);
    const countCall = calls.find((call) => call.method === "getAgentLogCount");
    const readCall = calls.find((call) => call.method === "getAgentLogs");
    expect(countCall?.options?.excludeLane).toBe("heartbeat");
    expect(readCall?.options?.excludeLane).toBe("heartbeat");
    expect(readCall?.options?.limit).toBe(2);
  });
});
