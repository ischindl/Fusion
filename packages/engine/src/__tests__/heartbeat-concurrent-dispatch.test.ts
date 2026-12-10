import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  HeartbeatMonitor,
  HeartbeatTriggerScheduler,
} from "../agent-heartbeat.js";
import type { TriggerCallback } from "../agent-heartbeat.js";
import type { Agent, AgentHeartbeatRun, AgentStore, TaskStore } from "@fusion/core";
import { RUN_AUDIT_EMIT_TIMEOUT_MS } from "../util/emit-bounded-run-audit.js";
import { createBudgetStatus, createMockSession } from "./heartbeat-test-helpers.js";

vi.mock("../logger.js", async () => {
  const { createMockLogger, formatMockError } = await import("./heartbeat-test-helpers.js");
  return {
    createLogger: vi.fn(() => createMockLogger()),
    heartbeatLog: createMockLogger(),
    formatError: formatMockError,
  };
});
import { heartbeatLog } from "../logger.js";

/*
FNXC:HeartbeatSingleDispatch 2026-12-09-11:40 (RUFU-941):
The card's five requirements, pinned at the CHOKE POINT (`executeHeartbeat`) and the scheduler guards.

Why the choke point and not one entry point: the scheduler guards (RUFU-1119) only see wakes that arrive
through `HeartbeatTriggerScheduler`. `executeHeartbeat` is crossed by every producer — the mailbox detached
fire, `resumeAgent`, the routine runner, the review-dispatch sweep, and the dashboard manual-run delegate —
and before this card none of them asked whether the agent already had a live dispatch. The reported CEO
overlap (two sessions, one agent, minutes apart) is exactly that bypass shape.

Each refusal case is paired with its over-breadth arm: the same call with the lane provably free must still
dispatch, or the guard has bought redundancy with a stalled agent. R1's scheduler leg was already closed by
RUFU-783's in-process reap guard (measured 2026-12-09, see the census-report document); it is pinned here as
a regression guard, and the red legs on the pre-card tree are R2/R3 (the choke point) and the contention
records (Step 3).
*/

const AGENT_ID = "agent-001";

const managedAgent = (overrides: Partial<Agent> = {}): Agent => ({
  id: AGENT_ID,
  name: "Agent 001",
  role: "executor",
  state: "active",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  metadata: {},
  ...overrides,
}) as unknown as Agent;

const activeRun = (overrides: Partial<AgentHeartbeatRun> = {}): AgentHeartbeatRun => ({
  id: "run-A",
  agentId: AGENT_ID,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  endedAt: null,
  status: "active",
  processPid: process.pid,
  invocationSource: "timer",
  ...overrides,
}) as AgentHeartbeatRun;

/**
 * A store double whose active-run row is real mutable state, so a test can open a run through
 * `monitor.startRun` and then watch what a SECOND wake does to that same row — the clobber question
 * cannot be answered by a constant mock.
 */
function createStoreDouble(overrides: Partial<AgentStore> = {}) {
  const state: { activeRow: AgentHeartbeatRun | null; nextRunId: string } = { activeRow: null, nextRunId: "run-B" };
  const store = {
    getAgent: vi.fn().mockResolvedValue(managedAgent()),
    getCachedAgent: vi.fn().mockReturnValue(undefined),
    getActiveHeartbeatRun: vi.fn(async () => state.activeRow),
    getRunDetail: vi.fn(async (_agentId: string, runId: string) => {
      if (state.activeRow && state.activeRow.id === runId) return state.activeRow;
      return null;
    }),
    startHeartbeatRun: vi.fn(async (_agentId: string, options?: { invocationSource?: string }) => {
      const run: AgentHeartbeatRun = {
        id: state.nextRunId,
        agentId: AGENT_ID,
        startedAt: new Date().toISOString(),
        endedAt: null,
        status: "active",
        processPid: process.pid,
        invocationSource: options?.invocationSource as AgentHeartbeatRun["invocationSource"],
      };
      state.activeRow = run;
      return run;
    }),
    endHeartbeatRun: vi.fn(async () => undefined),
    saveRun: vi.fn(async () => undefined),
    recordHeartbeat: vi.fn().mockResolvedValue(undefined),
    updateAgentState: vi.fn().mockResolvedValue(undefined),
    updateAgent: vi.fn().mockResolvedValue(undefined),
    getRecentRuns: vi.fn().mockResolvedValue([]),
    listAgents: vi.fn().mockResolvedValue([]),
    getBudgetStatus: vi.fn().mockResolvedValue(createBudgetStatus()),
    on: vi.fn(),
    off: vi.fn(),
    ...overrides,
  } as unknown as AgentStore & { __state: typeof state };
  return { store, state };
}

function createTaskStoreDouble(overrides: Record<string, unknown> = {}): TaskStore {
  return {
    getSettings: vi.fn().mockResolvedValue({}),
    recordRunAuditEvent: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as TaskStore & { recordRunAuditEvent: ReturnType<typeof vi.fn> };
}

function createMonitor(store: AgentStore, taskStore: TaskStore, agentOverrides: Partial<Agent> = {}, monitorOptions: Record<string, unknown> = {}) {
  (store.getAgent as ReturnType<typeof vi.fn>).mockResolvedValue(managedAgent(agentOverrides));
  return new HeartbeatMonitor({ store, taskStore, rootDir: "/repo", ...monitorOptions });
}

function contentionRows(taskStore: TaskStore): Array<Record<string, unknown>> {
  return vi.mocked(taskStore.recordRunAuditEvent).mock.calls
    .map((call) => call[0] as { mutationType?: string; metadata?: Record<string, unknown> })
    .filter((event) => event.mutationType === "agent:heartbeat-dispatch-contention")
    .map((event) => event.metadata ?? {});
}

beforeEach(() => {
  vi.mocked(heartbeatLog.debug).mockClear();
  vi.mocked(heartbeatLog.warn).mockClear();
});

/*
R1 — a stale agent tick must not reap a run whose session this process still holds, and must not dispatch
beside it. The scheduler leg is green on the pre-card tree (RUFU-783 wired `hasInProcessHeartbeatSession`
before the age decision); these cases pin it so a future refactor cannot quietly reopen it, and the
choke-point leg (the same live session meeting a direct `executeHeartbeat`) is refused here too.
*/
describe("R1 — reap and dispatch both stand down before a live in-process session", () => {
  it("the scheduler tick neither reaps the row nor dispatches while the session is tracked", async () => {
    const { store, state } = createStoreDouble();
    // The production shape of a live run: startRun opens the durable row AND installs the pending
    // fence, then the session is tracked under the same run id. (trackAgent alone does not install
    // the fence — hasInProcessHeartbeatRun reads the pending ledger only.)
    state.nextRunId = "run-A";
    const taskStore = createTaskStoreDouble();
    const monitor = createMonitor(store, taskStore, {
      lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
      runtimeConfig: { enabled: true, heartbeatIntervalMs: 3_600_000, heartbeatTimeoutMs: 10_000 },
    });
    const opened = await monitor.startRun(AGENT_ID, { source: "timer" });
    expect(state.activeRow?.id).toBe("run-A");
    monitor.trackAgent(AGENT_ID, createMockSession(), opened.id);

    const callback = vi.fn().mockResolvedValue(undefined);
    const scheduler = new HeartbeatTriggerScheduler(store, callback as unknown as TriggerCallback, undefined, {
      hasLiveHeartbeatSession: (agentId, exceptRunId) => monitor.hasLiveHeartbeatSession(agentId, exceptRunId),
      hasInProcessHeartbeatSession: (agentId, runId) => monitor.hasInProcessHeartbeatRun(agentId, runId),
    });
    (scheduler as unknown as { running: boolean }).running = true;

    await (scheduler as unknown as {
      onTimerTick: (agentId: string, intervalMs: number) => Promise<void>;
    }).onTimerTick(AGENT_ID, 3_600_000);

    // The age clock must not close a run this process is streaming.
    expect(store.endHeartbeatRun).not.toHaveBeenCalled();
    expect(store.saveRun).not.toHaveBeenCalled();
    // And no second session beside it.
    expect(callback).not.toHaveBeenCalled();
    monitor.untrackAgent(AGENT_ID);
  });

  it("a direct executeHeartbeat against the same live session is refused and hands the live run back", async () => {
    const { store, state } = createStoreDouble();
    state.activeRow = activeRun();
    const taskStore = createTaskStoreDouble();
    const monitor = createMonitor(store, taskStore);
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-A");

    const run = await monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    expect(store.startHeartbeatRun).not.toHaveBeenCalled();
    expect(store.endHeartbeatRun).not.toHaveBeenCalled();
    expect(run.id).toBe("run-A");
    monitor.untrackAgent(AGENT_ID);
  });
});

/*
R2 — two wakes for the same agent with no goal in between. The second must not terminate the first's row
or open a second session; it hands back the live run's identity. The over-breadth arm proves the refusal
is not sticky: once the lane is provably free the same wake dispatches.
*/
describe("R2 — a concurrent second wake is refused at the choke point", () => {
  it("refuses while the first session is tracked, without touching its row", async () => {
    const { store, state } = createStoreDouble();
    state.activeRow = activeRun();
    const taskStore = createTaskStoreDouble();
    const monitor = createMonitor(store, taskStore);
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-A");

    const run = await monitor.executeHeartbeat({ agentId: AGENT_ID, source: "on_demand" });

    // No second run row, no termination of the live one.
    expect(store.startHeartbeatRun).not.toHaveBeenCalled();
    expect(store.saveRun).not.toHaveBeenCalled();
    expect(store.endHeartbeatRun).not.toHaveBeenCalled();
    // The hand-back is the live run's identity, never an invented row.
    expect(run.id).toBe("run-A");
    // One durable contention record for the episode, refused outcome.
    const rows = contentionRows(taskStore);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]?.outcome).toBe("refused");
    monitor.untrackAgent(AGENT_ID);
  });

  it("still dispatches the same wake once the first session has finished (over-breadth arm)", async () => {
    const { store, state } = createStoreDouble();
    // The lane is free: no tracked session, and the durable row is terminal, so the guard has nothing
    // to refuse against. getActiveHeartbeatRun only ever returns ACTIVE rows in production; model that.
    state.activeRow = null;
    (store.getActiveHeartbeatRun as ReturnType<typeof vi.fn>).mockResolvedValue(null);
    const taskStorePaused = createTaskStoreDouble({ getSettings: vi.fn().mockResolvedValue({ globalPause: true }) });
    const monitorPaused = createMonitor(store, taskStorePaused);

    const run = await monitorPaused.executeHeartbeat({ agentId: AGENT_ID, source: "on_demand" });

    expect(store.startHeartbeatRun).toHaveBeenCalledTimes(1);
    expect(run.id).toBe("run-B");
  });

  it("refuses a wake whose only liveness evidence is another live host's row (live-peer)", async () => {
    const { store, state } = createStoreDouble();
    // live-peer is injected, not probed: a real foreign pid's verdict depends on /proc readability
    // (a recycled pid classifies differently), and the card's contract is the VERDICT, not the probe.
    state.activeRow = activeRun({ processPid: 424242 });
    const taskStore = createTaskStoreDouble();
    // live-peer is injected through the monitor's existing runOwnerDeps seam (the same one the
    // stale-run reconciliation uses), not probed: a real foreign pid's verdict depends on /proc
    // readability, and the card's contract is the VERDICT, not the probe. currentPid stays the
    // default so 424242 reads as a foreign, alive, Fusion-looking host.
    const monitor = createMonitor(store, taskStore, {}, {
      runOwnerDeps: { isPidAlive: () => true, readProcCmdline: () => "node /opt/fusion/bin.js" },
    });

    const run = await monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    expect(store.startHeartbeatRun).not.toHaveBeenCalled();
    expect(store.saveRun).not.toHaveBeenCalled();
    expect(run.id).toBe("run-A");
  });
});

/*
R3 — the window between `startRun` opening the durable row and the session being tracked: the pending
fence is the only liveness signal. A wake arriving in that window must be refused by the fence, not by
the row alone (the row's owner is this process, so an age-or-pid verdict cannot see a live lane).
*/
describe("R3 — the pre-track window is fenced by the pending run, not by the row alone", () => {
  it("refuses a wake that arrives while startRun's pending fence is live", async () => {
    const { store, state } = createStoreDouble();
    const taskStore = createTaskStoreDouble();
    const monitor = createMonitor(store, taskStore);

    // Open a run the way executeHeartbeat does: the durable row lands first, then the pending fence.
    const opened = await monitor.startRun(AGENT_ID, { source: "on_demand" });
    expect(state.activeRow?.id).toBe(opened.id);

    const run = await monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    // The opened run survives: no termination, no second row.
    expect(store.startHeartbeatRun).toHaveBeenCalledTimes(1);
    expect(store.saveRun).not.toHaveBeenCalled();
    expect(store.endHeartbeatRun).not.toHaveBeenCalled();
    expect(run.id).toBe(opened.id);
  });
});

/*
R4 — honest recovery must survive the guard. A row whose owner is provably gone (or this process's own
orphan with no live lane) is still terminated and replaced, with the census fingerprint byte-identical:
the `Superseded by new heartbeat run (previous run was stale)` writer text is the attribution key the
24h census groups by, and a reworded excerpt would silently orphan every historical reader.
*/
describe("R4 — an orphaned row is still reaped, with the byte-identical writer fingerprint", () => {
  it("terminates and replaces a self-owned orphan row when no lane is live", async () => {
    const { store, state } = createStoreDouble();
    state.activeRow = activeRun({ id: "run-stale", startedAt: "2026-01-01T00:00:00.000Z" });
    const taskStore = createTaskStoreDouble();
    const monitor = createMonitor(store, taskStore);

    const run = await monitor.startRun(AGENT_ID, { source: "timer" });

    // The clobber still happens for a provably-dead lane, with the exact census fingerprint.
    const saved = vi.mocked(store.saveRun).mock.calls
      .map((call) => call[0] as AgentHeartbeatRun)
      .filter((row) => row.id === "run-stale" && row.status === "terminated");
    expect(saved).toHaveLength(1);
    expect(saved[0]?.stderrExcerpt).toBe("Superseded by new heartbeat run (previous run was stale)");
    expect(store.endHeartbeatRun).toHaveBeenCalledWith("run-stale", "terminated");
    expect(run.id).toBe("run-B");
  });

  it("the scheduler still reaps an owner-gone row and dispatches (over-breadth arm)", async () => {
    const { store } = createStoreDouble();
    // A `self`-owned row with nothing tracked is this process's own orphan — reap allowed. (The row
    // carries this process's pid, so the ownership verdict is `self`, not a live peer.)
    (store.getActiveHeartbeatRun as ReturnType<typeof vi.fn>).mockResolvedValue(
      activeRun({ id: "run-stale", startedAt: "2026-01-01T00:00:00.000Z" }),
    );

    const taskStore = createTaskStoreDouble();
    const monitor = createMonitor(store, taskStore, {
      lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
      runtimeConfig: { enabled: true, heartbeatIntervalMs: 3_600_000, heartbeatTimeoutMs: 10_000 },
    });
    const callback = vi.fn().mockResolvedValue(undefined);
    const scheduler = new HeartbeatTriggerScheduler(store, callback as unknown as TriggerCallback, undefined, {
      hasLiveHeartbeatSession: (agentId, exceptRunId) => monitor.hasLiveHeartbeatSession(agentId, exceptRunId),
      hasInProcessHeartbeatSession: (agentId, runId) => monitor.hasInProcessHeartbeatRun(agentId, runId),
    });
    (scheduler as unknown as { running: boolean }).running = true;

    await (scheduler as unknown as {
      onTimerTick: (agentId: string, intervalMs: number) => Promise<void>;
    }).onTimerTick(AGENT_ID, 3_600_000);

    expect(store.endHeartbeatRun).toHaveBeenCalledWith("run-stale", "terminated");
    expect(callback).toHaveBeenCalledTimes(1);
  });
});

/*
R5 — the named setting governs the ceiling. Absent, the effective ceiling is 1 (the refusal cases above).
At 2, a second dispatch while one lane is live is ADMITTED — and recorded as an overlap episode, because
the card's contract is that raising the ceiling makes overlaps countable, never silent.
*/
describe("R5 — runtimeConfig.maxConcurrentRuns is the one named ceiling", () => {
  it("admits a second dispatch at ceiling 2 and records the overlap episode", async () => {
    const { store, state } = createStoreDouble();
    state.activeRow = activeRun();
    const taskStore = createTaskStoreDouble({
      // globalPause makes the admitted body terminate cleanly at a pre-session decline, so the test
      // asserts the admission (row opened, live row untouched, episode recorded) without driving a
      // full session through fakes.
      getSettings: vi.fn().mockResolvedValue({ globalPause: true }),
    });
    const monitor = createMonitor(store, taskStore, {
      runtimeConfig: { enabled: true, heartbeatIntervalMs: 300_000, maxConcurrentRuns: 2 },
    });
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-A");

    const run = await monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    // Admitted: a second run row was opened.
    expect(store.startHeartbeatRun).toHaveBeenCalledTimes(1);
    // The live run-A row was NOT terminated on the way in — the second dispatch coexists, it does not
    // clobber. (The body's own decline completes run-B; run-A must stay untouched.)
    const terminatedA = vi.mocked(store.saveRun).mock.calls
      .map((call) => call[0] as AgentHeartbeatRun)
      .filter((row) => row.id === "run-A" && row.status === "terminated");
    expect(terminatedA).toHaveLength(0);
    expect(vi.mocked(store.endHeartbeatRun).mock.calls.filter((call) => call[0] === "run-A")).toHaveLength(0);
    expect(run.id).toBe("run-B");
    // The overlap is recorded, not silent.
    const rows = contentionRows(taskStore);
    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows[0]?.outcome).toBe("overlap-admitted");
    monitor.untrackAgent(AGENT_ID);
  });

  it("a ceiling below 1 is clamped to 1, never to an unbounded lane", async () => {
    const { store, state } = createStoreDouble();
    state.activeRow = activeRun();
    const taskStore = createTaskStoreDouble();
    const monitor = createMonitor(store, taskStore, {
      runtimeConfig: { enabled: true, maxConcurrentRuns: 0 },
    });
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-A");

    const run = await monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    expect(store.startHeartbeatRun).not.toHaveBeenCalled();
    expect(run.id).toBe("run-A");
    monitor.untrackAgent(AGENT_ID);
  });
});

/*
FNXC:HeartbeatSingleDispatch 2026-12-09-20:59 (RUFU-941 code-review P2):
FN-9175 requires behavioral sink-health coverage for every new engine run-audit emitter, not just the
seam's own unit tests. The refusal path awaits `recordDispatchContention`, which goes through
`emitBoundedRunAudit`: a rejecting or never-settling sink must not wedge or alter the refusal, and the
hand-back still returns the live run's identity. The never-settling leg is driven through fake timers
so the 2 s emit bound is proven, not waited on in real time.
*/
describe("contention emit stays bounded against hostile sinks", () => {
  it("a rejecting sink cannot alter the refusal hand-back", async () => {
    const { store, state } = createStoreDouble();
    state.activeRow = activeRun();
    const taskStore = createTaskStoreDouble({
      recordRunAuditEvent: vi.fn(async () => {
        throw new Error("audit sink down");
      }),
    });
    const monitor = createMonitor(store, taskStore);
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-A");

    const run = await monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });

    // The refusal is unchanged by the sink: no second row, no termination, live identity handed back.
    expect(store.startHeartbeatRun).not.toHaveBeenCalled();
    expect(store.endHeartbeatRun).not.toHaveBeenCalled();
    expect(run.id).toBe("run-A");
    monitor.untrackAgent(AGENT_ID);
  });

  it("a never-settling sink resolves within the emit bound and still hands the live run back", async () => {
    const { store, state } = createStoreDouble();
    state.activeRow = activeRun();
    const taskStore = createTaskStoreDouble({
      recordRunAuditEvent: vi.fn(() => new Promise(() => {})),
    });
    const monitor = createMonitor(store, taskStore);
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-A");

    vi.useFakeTimers();
    try {
      const runPromise = monitor.executeHeartbeat({ agentId: AGENT_ID, source: "timer" });
      // The seam's bound is a timer; advance past it so the race settles instead of being waited on.
      await vi.advanceTimersByTimeAsync(RUN_AUDIT_EMIT_TIMEOUT_MS + 100);
      const run = await runPromise;

      expect(store.startHeartbeatRun).not.toHaveBeenCalled();
      expect(store.endHeartbeatRun).not.toHaveBeenCalled();
      expect(run.id).toBe("run-A");
    } finally {
      vi.useRealTimers();
      monitor.untrackAgent(AGENT_ID);
    }
  });
});