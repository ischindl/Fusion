/*
FNXC:HeartbeatRecoveryTerminationProof 2026-11-22-02:30 (RUFU-524):

ONE MEASURED DEFECT, THREE LAYERS THAT ALL SAID "STOPPED".

`recoverUnresponsiveAgent` disposed a session whose provider loop never stops, marked the run
`terminated`, and dispatched a fresh heartbeat next to it. Measured across 8,387 run-log files: 174
episodes held two or more `fn_heartbeat_done` cycles, 8,826 empty cycles in total, the worst file
(`run-451c5d7b`) at 922 — each cycle one `tool` row plus one `tool_result` at `durationMs: 1`, 2-8 s
apart, while the run's own row read `terminated`. 36 episodes were still growing inside the last 24 h.

Read against current main the leak has an exact shape: `acceptsRunEvent()` admits a callback while the
tracked entry OR the pending-run ledger names the run, and recovery calls `untrackAgent()` BEFORE
`completeRun(terminated)` without ever closing `eventFenceClosed`/`cancellationRequested` (only
`stopRun` closes them). After the untrack the run matches the pending-ledger branch, so the zombie's
callbacks keep writing under the terminated runId. `session.dispose()` is therefore not the guarantee
this suite asserts; the fence and the settle-proof are.

Every case here drives a real `executeHeartbeat` against a fake store with a session whose prompt never
settles while its captured `onText`/`onToolStart`/`onToolEnd` callbacks keep firing, under fake timers.
All five assertions were RED on the commit that added this file.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_VALID_TRANSITIONS } from "@fusion/core";
import { hasAcceptedHeartbeatDone } from "../heartbeat-wake-signals.js";
import { HeartbeatMonitor } from "../agent-heartbeat.js";
import { createBudgetStatus } from "./heartbeat-test-helpers.js";
import type { Agent, AgentHeartbeatRun, AgentStore, MessageStore, TaskStore } from "@fusion/core";

vi.mock("../logger.js", async () => {
  const { formatMockError } = await import("./heartbeat-test-helpers.js");
  const quietLogger = () => ({
    log: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  });
  return {
    createLogger: vi.fn(() => quietLogger()),
    heartbeatLog: quietLogger(),
    formatError: formatMockError,
  };
});
vi.mock("../pi.js", () => ({
  createFnAgent: vi.fn(),
  describeModel: vi.fn().mockReturnValue("mock-provider/mock-model"),
  promptWithFallback: vi.fn(async (session: any, prompt: string) => {
    await session.prompt(prompt);
  }),
}));
vi.mock("../worktree/worktree-acquisition.js", () => ({ acquireTaskWorktree: vi.fn() }));

import { createFnAgent } from "../pi.js";
import { acquireTaskWorktree } from "../worktree/worktree-acquisition.js";

const mockedCreateFnAgent = vi.mocked(createFnAgent);
const mockedAcquireTaskWorktree = vi.mocked(acquireTaskWorktree);

/** Started monitors, stopped after each test so no poll timer survives into the next one. */
const createdMonitors: HeartbeatMonitor[] = [];

const AGENT_ID = "agent-zombie-1";
const TIMEOUT_MS = 60_000;
const POLL_MS = 1_000;
/** The pre-existing unresponsive window: silence must exceed 2x the timeout. */
const RECOVERY_WINDOW_MS = 2 * TIMEOUT_MS;
/** Above the drain grace a healthy run clears without paying it, but below the recovery window. */
const DRAIN_PROBE_MS = 30_000;

interface SessionCallbacks {
  onText?: (delta: string) => void;
  onThinking?: (delta: string) => void;
  onToolStart?: (name: string, args?: Record<string, unknown>) => void;
  onToolEnd?: (name: string, isError: boolean, result?: unknown) => void;
}

interface Harness {
  agent: Agent;
  store: AgentStore;
  monitor: HeartbeatMonitor;
  /** Every run-log row the engine handed the store, with the runId it claimed. */
  runlogRows: Array<{ runId: string; type: string; text: string }>;
  /** Run-audit rows recorded by the bounded seam. */
  auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }>;
  /** Every persisted run row, newest write last. */
  savedRuns: AgentHeartbeatRun[];
  /** Start a run and do NOT await it: the measured session never settles. */
  startHangingRun: () => void;
  /** Release the hanging prompt, i.e. the provider loop finally reaching its abort boundary. */
  settlePrompt: () => void;
  /** How many times the run's session was disposed / aborted. */
  disposeCount: () => number;
  abortCount: () => number;
  /** The provider callbacks the engine handed the session (the zombie's mouth). */
  callbacks: () => SessionCallbacks;
  /** Call an engine-offered tool, as pi really does. */
  invokeTool: (name: string, params?: Record<string, unknown>) => Promise<unknown>;
  currentRunId: () => string;
  runStarts: () => number;
  /** Rows the engine offered for one runId. */
  rowsFor: (runId: string) => Array<{ type: string; text: string }>;
  terminalWriteFor: (runId: string) => boolean;
  auditFor: (mutationType: string) => Array<Record<string, unknown>>;
}

function noTaskAgent(overrides: Partial<Agent> = {}): Agent {
  return {
    id: AGENT_ID,
    name: "Zombie Lane",
    role: "custom",
    state: "active",
    taskId: undefined,
    soul: "Tick and report.",
    createdAt: "2026-11-22T00:00:00.000Z",
    updatedAt: "2026-11-22T00:00:00.000Z",
    metadata: {},
    runtimeConfig: { heartbeatIntervalMs: 300_000, heartbeatTimeoutMs: TIMEOUT_MS, enabled: true },
    ...overrides,
  } as unknown as Agent;
}

function createHarness(options: { agent?: Agent; abortSettlesPrompt?: boolean } = {}): Harness {
  const agent = options.agent ?? noTaskAgent();
  const abortSettlesPrompt = options.abortSettlesPrompt ?? false;
  const runs: AgentHeartbeatRun[] = [];
  const savedRuns: AgentHeartbeatRun[] = [];
  const runlogRows: Array<{ runId: string; type: string; text: string }> = [];
  const auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const offeredTools = new Map<string, { execute?: (id: string, params: never) => Promise<unknown> }>();
  let currentRunId = "";
  let runStarts = 0;
  let disposeCount = 0;
  let abortCount = 0;
  let callbacks: SessionCallbacks = {};
  let releasePrompt: () => void = () => {};

  const runOf = (runId: string) => [...runs].reverse().find((run) => run.id === runId);
  const terminalWriteFor = (runId: string) =>
    savedRuns.some((run) => run.id === runId && run.status !== "active");

  mockedCreateFnAgent.mockImplementation(async (opts: SessionCallbacks & {
    customTools?: Array<{ name: string; execute?: (id: string, params: never) => Promise<unknown> }>;
  }) => {
    callbacks = opts;
    offeredTools.clear();
    for (const tool of opts.customTools ?? []) offeredTools.set(tool.name, tool);
    return {
      session: {
        prompt: vi.fn(async () => {
          /*
          The measured production shape: the provider loop ignores the abort and never settles, while
          its callbacks keep firing. Recovery's `dispose()` therefore proves nothing on its own.
          */
          await new Promise<void>((resolve) => {
            releasePrompt = resolve;
          });
        }),
        abort: vi.fn(async () => {
          abortCount++;
          // A cooperative runtime honours the abort and its prompt loop settles.
          if (abortSettlesPrompt) releasePrompt();
        }),
        dispose: vi.fn(() => {
          disposeCount++;
        }),
        subscribe: vi.fn(),
        model: { provider: "mock", id: "mock-model" },
      },
    } as never;
  });

  const store = {
    getAgent: vi.fn(async () => agent),
    getCachedAgent: vi.fn().mockReturnValue(null),
    listAgents: vi.fn(async (filter?: { state?: string }) =>
      !filter?.state || filter.state === agent.state ? [agent] : []),
    assignTask: vi.fn(async () => agent),
    claimTaskForAgent: vi.fn(async () => ({ ok: false, reason: "task_not_found" })),
    startHeartbeatRun: vi.fn(async (_agentId: string, initialMetadata: Record<string, unknown> = {}) => {
      runStarts++;
      currentRunId = `run-${runStarts}`;
      const run: AgentHeartbeatRun = {
        id: currentRunId,
        agentId: AGENT_ID,
        startedAt: new Date().toISOString(),
        endedAt: null,
        status: "active",
        processPid: process.pid,
        ...initialMetadata,
      } as AgentHeartbeatRun;
      runs.push(run);
      savedRuns.push({ ...run });
      return { ...run };
    }),
    saveRun: vi.fn(async (run: AgentHeartbeatRun) => {
      runs.push({ ...run });
      savedRuns.push({ ...run });
    }),
    getRunDetail: vi.fn(async (_agentId: string, runId: string) => runOf(runId) ?? null),
    getActiveHeartbeatRun: vi.fn(async () => {
      const run = runOf(currentRunId);
      return run && run.status === "active" ? run : null;
    }),
    getRecentRuns: vi.fn(async () => runs.filter((run) => run.id === currentRunId).map((run) => ({ ...run }))),
    getCompletedHeartbeatRuns: vi.fn(async () => runs.filter((run) => run.status !== "active")),
    listActiveHeartbeatRuns: vi.fn(async () => runs.filter((run) => run.status === "active")),
    endHeartbeatRun: vi.fn(async (runId: string, status: "completed" | "terminated") => {
      const prior = runOf(runId);
      if (!prior || prior.status !== "active") return;
      const next: AgentHeartbeatRun = { ...prior, status, endedAt: new Date().toISOString() };
      runs.push(next);
      savedRuns.push({ ...next });
    }),
    recordHeartbeat: vi.fn(async () => undefined),
    updateAgentState: vi.fn(async (_agentId: string, next: string) => {
      const from = agent.state;
      if (from === next) return agent;
      const allowed = (AGENT_VALID_TRANSITIONS as Record<string, string[]>)[from];
      if (allowed && !allowed.includes(next)) {
        throw new Error(`Invalid state transition: ${from} -> ${next}. Valid transitions: ${allowed.join(", ")}`);
      }
      agent.state = next as Agent["state"];
      return agent;
    }),
    updateAgent: vi.fn(async (_agentId: string, updates: Record<string, unknown>) => {
      Object.assign(agent, updates);
      return agent;
    }),
    syncExecutionTaskLink: vi.fn(async () => agent),
    getBudgetStatus: vi.fn(async () => createBudgetStatus()),
    getLastBlockedState: vi.fn(async () => null),
    setLastBlockedState: vi.fn(async () => undefined),
    clearLastBlockedState: vi.fn(async () => undefined),
    getRatingSummary: vi.fn(async () => undefined),
    /** The seam the fence sits in front of: every row the engine would persist for a run. */
    appendRunLog: vi.fn(async (_agentId: string, runId: string, entry: { type: string; text: string }) => {
      runlogRows.push({ runId, type: entry.type, text: entry.text });
    }),
    getAgentsByReportsTo: vi.fn(async () => []),
  } as unknown as AgentStore;

  const messageStore = {
    setMessageToAgentHook: vi.fn(),
    getInbox: vi.fn(async () => []),
    getMailbox: vi.fn(async () => ({ unreadCount: 0, messages: [] })),
    markInboxAsRead: vi.fn(async () => []),
  } as unknown as MessageStore;

  const taskStore = {
    getTask: vi.fn(async () => null),
    getSettings: vi.fn(async () => ({})),
    listTasks: vi.fn(async () => []),
    getTasksByAssignedAgent: vi.fn(async () => []),
    selectNextTaskForAgent: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    appendAgentLog: vi.fn(async () => undefined),
    addComment: vi.fn(async () => ({})),
    getMissionStore: vi.fn().mockReturnValue(null),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    recordRunAuditEvent: vi.fn(async (row: { mutationType: string; metadata?: Record<string, unknown> }) => {
      auditRows.push({ mutationType: row.mutationType, metadata: row.metadata ?? {} });
    }),
  } as unknown as TaskStore;

  const monitor = new HeartbeatMonitor({
    store,
    messageStore,
    taskStore,
    rootDir: "/tmp",
    heartbeatTimeoutMs: TIMEOUT_MS,
    pollIntervalMs: POLL_MS,
  });
  // The unresponsive sweep is the monitor's poll loop; without start() nothing ever looks at liveness.
  monitor.start();
  createdMonitors.push(monitor);

  return {
    agent,
    store,
    monitor,
    runlogRows,
    auditRows,
    savedRuns,
    startHangingRun: () => {
      void monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" }).catch(() => undefined);
    },
    settlePrompt: () => releasePrompt(),
    disposeCount: () => disposeCount,
    abortCount: () => abortCount,
    callbacks: () => callbacks,
    invokeTool: async (name: string, params: Record<string, unknown> = {}) => {
      const tool = offeredTools.get(name);
      if (!tool?.execute) throw new Error(`harness: the session was never offered ${name}`);
      return tool.execute(`tool-call-${name}`, params as never);
    },
    currentRunId: () => currentRunId,
    runStarts: () => runStarts,
    rowsFor: (runId: string) => runlogRows.filter((row) => row.runId === runId),
    terminalWriteFor,
    auditFor: (mutationType: string) =>
      auditRows.filter((row) => row.mutationType === mutationType).map((row) => row.metadata),
  };
}

/**
 * Drain the persistence chain under fake timers. Polling for the observable outcome rather than a hop
 * count: the chain length differs between a single test and a whole-file run, and a test that encodes a
 * hop count is a flake that has not happened yet.
 */
async function flushUntil(predicate: () => boolean, maxRounds = 200): Promise<void> {
  for (let round = 0; round < maxRounds; round++) {
    if (predicate()) return;
    await vi.advanceTimersByTimeAsync(10);
  }
}

/** The census cycle: one `fn_heartbeat_done` tool row and its 1 ms tool_result, no work between. */
function emitZombieCycle(harness: Harness): void {
  const cb = harness.callbacks();
  cb.onToolStart?.("fn_heartbeat_done", {});
  cb.onToolEnd?.("fn_heartbeat_done", false, { content: [{ type: "text", text: "Heartbeat complete." }] });
}

/** Read a pi tool result body, whatever envelope the tool returned. */
function toolText(result: unknown): string {
  const content = (result as { content?: Array<{ text?: string }> } | undefined)?.content;
  if (Array.isArray(content)) return content.map((part) => part?.text ?? "").join("");
  return String(result ?? "");
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-22T03:44:01.510Z"));
  mockedAcquireTaskWorktree.mockResolvedValue({
    worktreePath: "/tmp/wt",
    branch: "fusion/rufu-524",
    source: "existing",
    hydrated: false,
    isResume: true,
  } as never);
});

afterEach(() => {
  for (const monitor of createdMonitors.splice(0, createdMonitors.length)) monitor.stop();
  vi.useRealTimers();
});

describe("RUFU-524 zombie run-log stops at the terminal boundary", () => {
  let harness: Harness;

  beforeEach(() => {
    harness = createHarness();
  });

  /** Drive the monitor to the point recovery has persisted its terminal verdict. */
  async function recover(): Promise<string> {
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();
    expect(runId).not.toBe("");
    await vi.advanceTimersByTimeAsync(RECOVERY_WINDOW_MS + POLL_MS);
    await flushUntil(() => harness.terminalWriteFor(runId));
    expect(harness.terminalWriteFor(runId)).toBe(true);
    return runId;
  }

  it("writes no further run-log row for a zombie that keeps calling fn_heartbeat_done after recovery", async () => {
    const runId = await recover();
    const rowsAtTerminal = harness.rowsFor(runId).length;

    // The census cadence: 2-8 s apart, hundreds of times, with nothing in between.
    for (let cycle = 0; cycle < 40; cycle++) {
      emitZombieCycle(harness);
      await vi.advanceTimersByTimeAsync(1_000);
    }

    expect(harness.rowsFor(runId)).toHaveLength(rowsAtTerminal);
  });

  it("does not dispatch a recovery run while the previous execution is still unsettled", async () => {
    await recover();
    expect(harness.runStarts()).toBe(1);
    expect(harness.agent.state).toBe("paused");

    const held = harness.auditFor("agent:unresponsive-recovery");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ agentId: AGENT_ID, outcome: "held-unsettled" });
    expect(typeof held[0]?.elapsedMs).toBe("number");
    expect(typeof held[0]?.timeoutMs).toBe("number");
    expect(typeof held[0]?.graceMs).toBe("number");
    expect(harness.runStarts()).toBe(1);
  });

  it("dispatches the held recovery the moment the previous execution settles", async () => {
    await recover();
    expect(harness.runStarts()).toBe(1);

    harness.settlePrompt();
    await flushUntil(() => harness.runStarts() > 1);

    expect(harness.runStarts()).toBe(2);
    // Exactly one audit row per recovery episode: the deferred dispatch does not re-audit.
    expect(harness.auditFor("agent:unresponsive-recovery")).toHaveLength(1);
  });

  it("dispatches immediately when the abort makes the execution settle inside the grace", async () => {
    harness = createHarness({ abortSettlesPrompt: true });
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();
    await vi.advanceTimersByTimeAsync(RECOVERY_WINDOW_MS + POLL_MS);
    await flushUntil(() => harness.runStarts() > 1);

    expect(harness.terminalWriteFor(runId)).toBe(true);
    const resumed = harness.auditFor("agent:unresponsive-recovery");
    expect(resumed).toHaveLength(1);
    expect(resumed[0]).toMatchObject({ agentId: AGENT_ID, runId, outcome: "resumed" });
  });

  it("bounds repeated fn_heartbeat_done calls and force-stops the loop instead of trusting dispose", async () => {
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);

    const first = await harness.invokeTool("fn_heartbeat_done", { summary: "Round complete." });
    expect(toolText(first)).toContain("Heartbeat complete.");
    const disposeAfterFirst = harness.disposeCount();

    const repeats = await harness.invokeTool("fn_heartbeat_done", { summary: "Round complete again." });
    expect(toolText(repeats)).toContain("Heartbeat already complete");
    expect(toolText(repeats)).not.toContain("Round complete again.");

    // The loop ignores the terminate hint and the abort: it keeps declaring done.
    for (let call = 0; call < 12; call++) {
      await harness.invokeTool("fn_heartbeat_done", { summary: "again" });
    }
    await vi.advanceTimersByTimeAsync(1_000);

    // Bounded: the engine force-stopped the emitting session rather than waiting for it.
    expect(harness.disposeCount()).toBeGreaterThan(disposeAfterFirst);
  });

  it("force-stops a session that declared done and then hangs, inside the drain grace", async () => {
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();

    await harness.invokeTool("fn_heartbeat_done", { summary: "Done, but the loop hangs." });
    const disposedAtDone = harness.disposeCount();

    // Well inside the 2x recovery window, past the code-owned drain grace.
    await vi.advanceTimersByTimeAsync(DRAIN_PROBE_MS);

    expect(harness.disposeCount()).toBeGreaterThan(disposedAtDone);
    // A closed run stays closed: the drain force-stop must not re-open or re-terminate the row.
    expect(harness.savedRuns.filter((run) => run.id === runId && run.status !== "active").length).toBe(1);
  });

  it("pays nothing extra for a healthy run that simply finishes", async () => {
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();

    await harness.invokeTool("fn_heartbeat_done", { summary: "One clean round." });
    harness.settlePrompt();
    await flushUntil(() => harness.disposeCount() > 0);

    const disposedAfterSettled = harness.disposeCount();
    await vi.advanceTimersByTimeAsync(DRAIN_PROBE_MS);

    // No extra dispose, no extra run, no terminal rewrite: one completed close for one accepted done.
    expect(harness.disposeCount()).toBe(disposedAfterSettled);
    expect(harness.runStarts()).toBe(1);
    expect(harness.savedRuns.filter((run) => run.id === runId && run.status === "terminated")).toHaveLength(0);
  });
});

describe("RUFU-524 watchdog liveness truth", () => {
  it("does not declare an agent unresponsive while its session keeps streaming", async () => {
    const harness = createHarness();
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();

    // Genuinely working: text and tool events stream continuously for well past 2x the timeout.
    for (let tick = 0; tick < Math.ceil((RECOVERY_WINDOW_MS + 5 * POLL_MS) / POLL_MS); tick++) {
      harness.callbacks().onText?.("still working ");
      harness.callbacks().onToolStart?.("bash", { command: "ls" });
      harness.callbacks().onToolEnd?.("bash", false, "ok");
      await vi.advanceTimersByTimeAsync(POLL_MS);
    }

    expect(harness.terminalWriteFor(runId)).toBe(false);
    expect(harness.agent.state).not.toBe("paused");
    expect(harness.runStarts()).toBe(1);
  });

  it("still recovers a session that goes genuinely silent past the window", async () => {
    const harness = createHarness();
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();

    harness.callbacks().onText?.("last thing it ever said");
    await vi.advanceTimersByTimeAsync(RECOVERY_WINDOW_MS + 2 * POLL_MS);
    await flushUntil(() => harness.terminalWriteFor(runId));

    expect(harness.terminalWriteFor(runId)).toBe(true);
  });
});

/*
FNXC:RunLogTerminalFence 2026-11-27-12:12 (RUFU-524, RUFU-783 delta):

The other half of the same boundary. RUFU-783 made `fn_heartbeat_done` close its own run from inside the
tool execute, so the fence that refuses a zombie now arms itself in front of the healthiest callback a run
will ever emit — pi's `onToolEnd` for the accepted call — and the durable ack is written before the close so
the log's last words can be refused by a fence its own acceptance armed.

Measured here on the same harness as the zombie cases above, with a healthy round: the closing call writes
`tool`, the accept writes no row, and the result callback was refused until this allowance existed. After
the boundary a sibling tool's result, a text delta, a second result callback, twenty further closing cycles
and a timer advance all wrote nothing — while the SAME rows written before the boundary are all present.
The artifact half (how many rows survive once they reach the store) is bounded in core and asserted in
`packages/core/src/__tests__/agent-store-run-log-fence.test.ts`.
*/
describe("RUFU-524 the accepted done keeps its own boundary tail", () => {
  let harness: Harness;

  beforeEach(() => {
    harness = createHarness();
  });

  /** Drive one honest round: the closing call, its acceptance, and pi's result callback for that call. */
  async function acceptOneDone(): Promise<string> {
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();
    harness.callbacks().onToolStart?.("fn_heartbeat_done", { summary: "Quiet on this lane." });
    const answer = await harness.invokeTool("fn_heartbeat_done", { summary: "Quiet on this lane." });
    expect(toolText(answer)).toContain("Heartbeat complete.");
    harness.callbacks().onToolEnd?.("fn_heartbeat_done", false, {
      content: [{ type: "text", text: "Heartbeat complete. Summary: Quiet on this lane." }],
    });
    return runId;
  }

  /** The census's own query: the rows a closing call contributes, split by half of the pair. */
  function doneRows(runId: string, type: string): number {
    return harness.rowsFor(runId).filter((row) => row.type === type && String(row.text) === "fn_heartbeat_done").length;
  }

  it("keeps the accepted closing call's result row beside its tool row", async () => {
    const runId = await acceptOneDone();

    // The pair the Activity view and the zombie census both read: one call, one result, no gap.
    expect(doneRows(runId, "tool")).toBe(1);
    expect(doneRows(runId, "tool_result")).toBe(1);

    /*
    The acknowledgement is on the row BEFORE the row is terminal, which is what lets the reclaim and the
    health classifier ask for positive evidence instead of inferring it from an absence — and what makes the
    tail's refusal safe: by the time the fence is in front of this run, the durable truth is already written.
    */
    const saves = harness.savedRuns.filter((row) => row.id === runId);
    const ackWrite = saves.findIndex((row) => hasAcceptedHeartbeatDone(row.resultJson));
    const closeWrite = saves.findIndex((row) => row.status !== "active");
    expect(ackWrite).toBeGreaterThanOrEqual(0);
    expect(closeWrite).toBeGreaterThanOrEqual(0);
    expect(ackWrite).toBeLessThan(closeWrite);
    expect(hasAcceptedHeartbeatDone(saves[saves.length - 1]?.resultJson)).toBe(true);
  });

  it("writes nothing for the twenty closing cycles after a healthy boundary", async () => {
    const runId = await acceptOneDone();
    const rowsAfterBoundary = harness.rowsFor(runId).length;

    for (let cycle = 0; cycle < 20; cycle++) {
      emitZombieCycle(harness);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    // A sibling tool's late result and a stray text delta are not the boundary's own row either.
    harness.callbacks().onToolEnd?.("bash", false, "ok");
    harness.callbacks().onText?.("and one more thing");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(harness.rowsFor(runId)).toHaveLength(rowsAfterBoundary);
    expect(doneRows(runId, "tool")).toBe(1);
    expect(doneRows(runId, "tool_result")).toBe(1);
    expect(harness.runStarts()).toBe(1);
  });

  it("asks the ROW whether the run is finished, not its own memory", async () => {
    harness.startHangingRun();
    await flushUntil(() => harness.currentRunId() !== "" && harness.rowsFor(harness.currentRunId()).length > 0);
    const runId = harness.currentRunId();

    /*
    A boundary this process never served: the row carries the acknowledgement while this closure has never
    seen a done call, so the in-process latch is cold. RUFU-783's whole defect was in-process truth and
    durable truth drifting apart, so the row is the only thing asked here — and answering `Heartbeat complete.
    Summary: …` to a finished run is the false claim that a runaway loop then reads back as a fresh round.
    */
    await harness.store.saveRun({
      id: runId,
      agentId: AGENT_ID,
      startedAt: "2026-11-22T03:44:01.510Z",
      endedAt: null,
      status: "active",
      processPid: process.pid,
      resultJson: { heartbeatDoneAccepted: true, heartbeatDoneAt: "2026-11-22T03:44:01.510Z" },
    } as never);
    expect(hasAcceptedHeartbeatDone(
      harness.savedRuns.filter((row) => row.id === runId).at(-1)?.resultJson,
    )).toBe(true);

    const answer = await harness.invokeTool("fn_heartbeat_done", { summary: "Quiet again." });

    expect(toolText(answer)).toContain("Heartbeat already complete");
    expect(toolText(answer)).not.toContain("Quiet again.");
    expect((answer as { details?: Record<string, unknown> }).details).toMatchObject({ repeated: true });
    // The close still runs: a row acknowledged but never closed must not be left open by this refusal.
    const saves = harness.savedRuns.filter((row) => row.id === runId);
    expect(saves.filter((row) => row.status === "completed")).toHaveLength(1);
    /*
    And this body is owed no tail for a boundary it never accepted: a reaper (or another host) merely READ
    the acknowledgement, so nothing is standing in the close and no callback of its is due a row.
    */
    harness.callbacks().onToolEnd?.("fn_heartbeat_done", false, { content: [{ type: "text", text: "x" }] });
    harness.callbacks().onToolStart?.("fn_heartbeat_done", {});
    expect(doneRows(runId, "tool")).toBe(0);
    expect(doneRows(runId, "tool_result")).toBe(0);
  });
});
