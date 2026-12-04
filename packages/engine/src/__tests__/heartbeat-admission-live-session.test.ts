import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  HeartbeatMonitor,
  HeartbeatTriggerScheduler,
} from "../agent-heartbeat.js";
import type { TriggerCallback } from "../agent-heartbeat.js";
import type { Agent, AgentHeartbeatRun, AgentStore, TaskStore } from "@fusion/core";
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
FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
RUFU-783 moved run closure to the accepted `fn_heartbeat_done` boundary, and its own Step 3 named the
consequence: closing the row early removes the durable "already running" signal, so admission has to ask a
second question. These cases pin the two-signal shape — the durable row answers cross-process, this
process's lane ledgers answer only here — and the boundary that keeps the second signal from becoming a
reap witness.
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

function createMonitorStore(overrides: Partial<AgentStore> = {}) {
  return {
    recordHeartbeat: vi.fn().mockResolvedValue(undefined),
    updateAgentState: vi.fn().mockResolvedValue(undefined),
    updateAgent: vi.fn().mockResolvedValue(undefined),
    getAgent: vi.fn().mockResolvedValue(managedAgent()),
    getActiveHeartbeatRun: vi.fn().mockResolvedValue(null),
    getRunDetail: vi.fn().mockResolvedValue(null),
    getRecentRuns: vi.fn().mockResolvedValue([]),
    listAgents: vi.fn().mockResolvedValue([]),
    getBudgetStatus: vi.fn().mockResolvedValue(createBudgetStatus()),
    on: vi.fn(),
    off: vi.fn(),
    saveRun: vi.fn().mockResolvedValue(undefined),
    endHeartbeatRun: vi.fn().mockResolvedValue(undefined),
    startHeartbeatRun: vi.fn().mockResolvedValue({
      id: "run-pending",
      agentId: AGENT_ID,
      startedAt: "2026-01-01T00:00:00.000Z",
      status: "active",
      processPid: process.pid,
    }),
    ...overrides,
  } as unknown as AgentStore;
}

function createTaskStore(overrides: Record<string, unknown> = {}): TaskStore {
  return {
    getSettings: vi.fn().mockResolvedValue({}),
    ...overrides,
  } as unknown as TaskStore;
}

describe("HeartbeatMonitor.hasLiveHeartbeatSession — the lane-scoped liveness fact", () => {
  it("is false for an agent this process names in neither ledger", () => {
    const monitor = new HeartbeatMonitor({ store: createMonitorStore(), taskStore: createTaskStore(), rootDir: "/repo" });

    expect(monitor.hasLiveHeartbeatSession(AGENT_ID)).toBe(false);
  });

  it("is true while a session is tracked, and false again once it is untracked", () => {
    const monitor = new HeartbeatMonitor({ store: createMonitorStore(), taskStore: createTaskStore(), rootDir: "/repo" });

    monitor.trackAgent(AGENT_ID, createMockSession(), "run-tracked");
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID)).toBe(true);

    monitor.untrackAgent(AGENT_ID);
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID)).toBe(false);
  });

  it("is true through the startRun-before-trackAgent window the pending fence exists to cover", async () => {
    const monitor = new HeartbeatMonitor({ store: createMonitorStore(), taskStore: createTaskStore(), rootDir: "/repo" });

    const run = await monitor.startRun(AGENT_ID, { source: "on_demand" });

    // The pending fence is installed before startRun's next await, so the lane is live here while no
    // session exists yet. `getTrackedAgents()` — the nearest existing accessor — reports none of it,
    // which is exactly why admission may not use that one.
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID)).toBe(true);
    expect(monitor.getTrackedAgents()).not.toContain(AGENT_ID);
    // And the run-scoped witness is not an admission witness: it answers only for the runId it is given,
    // so with the row already closed (no runId left to compare) it reads false for a live lane.
    expect(monitor.hasInProcessHeartbeatRun(AGENT_ID, run.id)).toBe(true);
    expect(monitor.hasInProcessHeartbeatRun(AGENT_ID, "run-some-earlier-round")).toBe(false);
  });

  /*
  FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1):
  The settling-run exclusion is scoped to the run it names, on BOTH ledgers. `drainPendingAssignment` is
  fired from `completeRun`'s last statement while the round releases its ledger entry only later, so the
  drain must be able to subtract exactly the round that just closed — and nothing else — from the answer.
  */
  it("subtracts exactly the run id it is handed, never the lane", async () => {
    const monitor = new HeartbeatMonitor({ store: createMonitorStore(), taskStore: createTaskStore(), rootDir: "/repo" });

    monitor.trackAgent(AGENT_ID, createMockSession(), "run-completing");
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID, "run-completing")).toBe(false);
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID, "run-another-round")).toBe(true);
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID)).toBe(true);
    monitor.untrackAgent(AGENT_ID);

    // The same exclusion on the pending fence, not just the tracked session.
    const run = await monitor.startRun(AGENT_ID, { source: "on_demand" });
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID, run.id)).toBe(false);
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID, "run-some-earlier-round")).toBe(true);
  });
});

/*
FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
The three symptom cases. Each drives one scheduler guard with the durable row RESOLVING NULL - the closed-row
condition RUFU-783's done boundary creates - and a lane ledger naming the agent. On the tree before this card
every one of these dispatched, because the only question the guards asked was answerable only by the row.
Each is paired with its over-breadth arm: the identical call with the ledger empty must still dispatch, or
the guard has bought a redundant round with a stalled lane.
*/
describe("heartbeat admission refuses a wake while this process holds the session", () => {
  const TASK_ID = "FN-1119";

  function build(h: { laneBusy: boolean; activeRun?: AgentHeartbeatRun | null; agent?: Agent }) {
    const agent = h.agent ?? managedAgent();
    const store = {
      getAgent: vi.fn().mockResolvedValue(agent),
      getActiveHeartbeatRun: vi.fn().mockResolvedValue(h.activeRun ?? null),
      getBudgetStatus: vi.fn().mockResolvedValue(createBudgetStatus()),
      getRunDetail: vi.fn().mockResolvedValue(null),
      saveRun: vi.fn().mockResolvedValue(undefined),
      endHeartbeatRun: vi.fn().mockResolvedValue(undefined),
      on: vi.fn(),
      off: vi.fn(),
    } as unknown as AgentStore;
    const callback = vi.fn().mockResolvedValue(undefined);
    const scheduler = new HeartbeatTriggerScheduler(store, callback as unknown as TriggerCallback, undefined, {
      hasLiveHeartbeatSession: () => h.laneBusy,
    });
    // Direct-call seam, the same one heartbeat-idle-backoff.test.ts uses: these cases are about a guard's
    // verdict, not about interval plumbing, and a fake clock would only add a timer to wait on.
    (scheduler as unknown as { running: boolean }).running = true;
    const internals = scheduler as unknown as {
      onTimerTick: (agentId: string, intervalMs: number, armId?: number) => Promise<void>;
      fireAssignmentTrigger: (agent: Agent, taskId: string) => Promise<void>;
      pendingAssignments: Map<string, { taskId: string }>;
    };
    return { agent, store, callback, scheduler, internals };
  }

  /** A stale agent over a stale row: the shape `maybeReapStaleActiveRun` exists to close. */
  function staleReapFixture() {
    const agent = managedAgent({
      lastHeartbeatAt: "2026-01-01T00:00:00.000Z",
      runtimeConfig: { enabled: true, heartbeatIntervalMs: 3_600_000, heartbeatTimeoutMs: 10_000 },
    }) as unknown as Agent;
    const run = {
      id: "run-stale",
      agentId: AGENT_ID,
      startedAt: "2026-01-01T00:00:00.000Z",
      status: "active",
    } as unknown as AgentHeartbeatRun;
    return { agent, run };
  }

  describe("onTimerTick", () => {
    it("refuses the tick when the row is closed but a session is still alive here", async () => {
      const { callback, internals } = build({ laneBusy: true });

      await internals.onTimerTick(AGENT_ID, 3_600_000);

      expect(callback).not.toHaveBeenCalled();
      expect(heartbeatLog.debug).toHaveBeenCalledWith(
        expect.stringContaining(`Timer tick skipped for ${AGENT_ID} (live session in this process)`),
      );
    });

    it("still dispatches the same tick when no session is alive here", async () => {
      const { callback, internals } = build({ laneBusy: false });

      await internals.onTimerTick(AGENT_ID, 3_600_000);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback.mock.calls[0]?.[1]).toBe("timer");
    });

    it("dispatches when the lane predicate is unwired, keeping every existing construction's behaviour", async () => {
      const store = {
        getAgent: vi.fn().mockResolvedValue(managedAgent()),
        getActiveHeartbeatRun: vi.fn().mockResolvedValue(null),
      } as unknown as AgentStore;
      const callback = vi.fn().mockResolvedValue(undefined);
      const scheduler = new HeartbeatTriggerScheduler(store, callback as unknown as TriggerCallback);
      (scheduler as unknown as { running: boolean }).running = true;

      await (scheduler as unknown as {
        onTimerTick: (agentId: string, intervalMs: number, armId?: number) => Promise<void>;
      }).onTimerTick(AGENT_ID, 3_600_000);

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it("refuses the tick without writing a wake-suppressed delivery row", async () => {
      const { callback, internals } = build({ laneBusy: true });

      await internals.onTimerTick(AGENT_ID, 3_600_000);

      // A refusal is not a suppression: the STAS-300 row answers "the board said nothing new", and this
      // tick never reached that question. Inventing the row would dilute what suppression means.
      expect(callback).not.toHaveBeenCalled();
      const suppressed = vi.mocked(heartbeatLog.debug).mock.calls
        .flat()
        .filter((line) => typeof line === "string" && line.includes("wake-suppressed"));
      expect(suppressed).toHaveLength(0);
    });

    it("lets the reap run untouched with a live session present, then refuses the dispatch", async () => {
      const { agent, run } = staleReapFixture();
      const { store, callback, internals } = build({ laneBusy: true, activeRun: run, agent });

      await internals.onTimerTick(AGENT_ID, 3_600_000);

      // The reap answers a different question than a wake does, and a tracked session proves liveness,
      // not health. Withholding it would trade a redundant round for a lost crash backstop.
      expect(store.endHeartbeatRun).toHaveBeenCalledWith("run-stale", "terminated");
      // The tick still does not dispatch: reaping the row does not make the lane free.
      expect(callback).not.toHaveBeenCalled();
    });
  });

  describe("fireAssignmentTrigger", () => {
    it("parks the assignment instead of dispatching into a live session", async () => {
      const { callback, internals } = build({ laneBusy: true });

      await internals.fireAssignmentTrigger(managedAgent(), TASK_ID);

      expect(callback).not.toHaveBeenCalled();
      // Never discard an explicit wake intent: the entry takes the same refuge the active-run arm uses.
      expect(internals.pendingAssignments.get(AGENT_ID)).toEqual({ taskId: TASK_ID });
      expect(heartbeatLog.debug).toHaveBeenCalledWith(
        expect.stringContaining(`Assignment trigger skipped for ${AGENT_ID} (live session in this process)`),
      );
    });

    it("still dispatches the same assignment when no session is alive here", async () => {
      const { callback, internals } = build({ laneBusy: false });

      await internals.fireAssignmentTrigger(managedAgent(), TASK_ID);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback.mock.calls[0]?.[1]).toBe("assignment");
    });
  });

  describe("drainPendingAssignment", () => {
    it("preserves the held entry and does not re-fire into the session that just finished", async () => {
      const { callback, scheduler } = build({ laneBusy: true });
      const pending = (scheduler as unknown as { pendingAssignments: Map<string, { taskId: string }> }).pendingAssignments;
      pending.set(AGENT_ID, { taskId: TASK_ID });

      await scheduler.drainPendingAssignment(AGENT_ID);

      expect(callback).not.toHaveBeenCalled();
      // Consuming the entry on a refusal would mark an owed wake as served, and the completion edge that
      // would have honoured it is already gone.
      expect(pending.get(AGENT_ID)).toEqual({ taskId: TASK_ID });
    });

    it("re-fires the same held entry, and consumes it, when no session is alive here", async () => {
      const { callback, scheduler } = build({ laneBusy: false });
      const pending = (scheduler as unknown as { pendingAssignments: Map<string, { taskId: string }> }).pendingAssignments;
      pending.set(AGENT_ID, { taskId: TASK_ID });

      await scheduler.drainPendingAssignment(AGENT_ID);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(callback.mock.calls[0]?.[1]).toBe("assignment");
      expect(pending.has(AGENT_ID)).toBe(false);
    });
  });
});

/*
FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1):
The completion edge, driven for real. A code review measured the ordering the boolean-injected arms above
cannot settle: `completeRun` fires `onRunCompleted` as its LAST statement while the outer round releases the
lane ledger only later (finally -> untrackAgent after one awaited recordSelfImprove), so a drain asking
"is this lane busy?" without knowing WHICH round is settling races that release — three store round-trips
inside the drain against one await outside it, both orders reachable. These cases run a real monitor,
completeRun, and drain together so the ordering is produced, not asserted about.
*/
describe("the completion edge serves its own re-fire without racing the round's ledger release", () => {
  const TASK_ID = "FN-1119";
  const COMPLETING_RUN_ID = "run-completing";

  function buildReal() {
    const store = createMonitorStore({
      getRunDetail: vi.fn().mockResolvedValue({
        id: COMPLETING_RUN_ID,
        agentId: AGENT_ID,
        startedAt: "2026-01-01T00:00:00.000Z",
        status: "active",
      }),
    });
    let drainPromise: Promise<void> | undefined;
    let scheduler: HeartbeatTriggerScheduler;
    // The production shape: onRunCompleted drains with the closing run's id in hand
    // (runtimes/in-process-runtime.ts wires exactly this call).
    const monitor = new HeartbeatMonitor({
      store,
      taskStore: createTaskStore(),
      rootDir: "/repo",
      onRunCompleted: (agentId, completedRun) => {
        drainPromise = scheduler.drainPendingAssignment(agentId, completedRun.id);
      },
    });
    const callback = vi.fn().mockResolvedValue(undefined);
    scheduler = new HeartbeatTriggerScheduler(store, callback as unknown as TriggerCallback, undefined, {
      hasLiveHeartbeatSession: (agentId, exceptRunId) => monitor.hasLiveHeartbeatSession(agentId, exceptRunId),
    });
    (scheduler as unknown as { running: boolean }).running = true;
    const internals = scheduler as unknown as {
      fireAssignmentTrigger: (agent: Agent, taskId: string) => Promise<void>;
      pendingAssignments: Map<string, { taskId: string }>;
    };
    return { store, monitor, scheduler, callback, drain: () => drainPromise, internals };
  }

  it("re-fires the parked assignment on the very completion edge that parked it, while the finishing round still names the lane", async () => {
    const { store, monitor, callback, drain, internals } = buildReal();
    monitor.trackAgent(AGENT_ID, createMockSession(), COMPLETING_RUN_ID);

    // Park through the REAL parking arm: a live session with a closed row parks the assignment.
    await internals.fireAssignmentTrigger(managedAgent(), TASK_ID);
    expect(callback).not.toHaveBeenCalled();
    expect(internals.pendingAssignments.get(AGENT_ID)).toEqual({ taskId: TASK_ID });

    // The real completion edge. Nothing in this test ever untracks the agent: at the instant the drain
    // asks its lane question the ledger still names AGENT_ID, which is exactly the pre-fix red shape —
    // without the settling-run exclusion the drain refuses here and the promised re-fire never arrives.
    await monitor.completeRun(AGENT_ID, COMPLETING_RUN_ID, { status: "completed" });
    await drain();

    expect(store.endHeartbeatRun).toHaveBeenCalledWith(COMPLETING_RUN_ID, "completed");
    expect(callback).toHaveBeenCalledTimes(1);
    expect(callback.mock.calls[0]?.[1]).toBe("assignment");
    expect(internals.pendingAssignments.has(AGENT_ID)).toBe(false);
    // The re-fire won against a still-live ledger entry, not against a release that happened to win a
    // race: the lane fact is STILL true after the drain, so no ordering of awaits was relied upon.
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID)).toBe(true);
    // And with the exclusion gone the same call chain would have preserved the entry — the guard below
    // proves the predicate really does answer true for this run against the same ledger.
    expect(monitor.hasLiveHeartbeatSession(AGENT_ID, "run-some-earlier-round")).toBe(true);
  });

  it("still refuses a drain settled by one run when the live session belongs to a different one", async () => {
    const { monitor, scheduler, callback, internals } = buildReal();
    // A next round is already tracked under its own id while a drain arrives settled by an older run.
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-next-round");
    internals.pendingAssignments.set(AGENT_ID, { taskId: TASK_ID });

    await scheduler.drainPendingAssignment(AGENT_ID, "run-already-settled");

    // The exclusion subtracts one run, never the lane — otherwise a drain would re-fire straight into a
    // fresh round and this card would have bought determinism with the original defect.
    expect(callback).not.toHaveBeenCalled();
    expect(internals.pendingAssignments.get(AGENT_ID)).toEqual({ taskId: TASK_ID });
  });
});

/*
FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P2):
The unwired admission seam now announces itself at start(), like the reclaim sentinel beside it. The source
scan below covers the construction site that exists today; a site added later would otherwise ship the
second-round defect with a green gate suite and no runtime signal.
*/
describe("an unwired lane admission says so at start()", () => {
  const unwiredSentenceCount = () => vi.mocked(heartbeatLog.warn).mock.calls
    .flat()
    .filter((line) => typeof line === "string" && line.includes("Heartbeat lane admission unwired"))
    .length;

  it("warns when the option is absent and stays quiet when it is wired", () => {
    const baseline = unwiredSentenceCount();

    const unwired = new HeartbeatTriggerScheduler(createMonitorStore(), vi.fn().mockResolvedValue(undefined));
    unwired.start();
    expect(unwiredSentenceCount()).toBe(baseline + 1);
    unwired.stop();

    // A wired construction earns no sentence: the warn names integrators' missing option, not tests.
    const wired = new HeartbeatTriggerScheduler(
      createMonitorStore(),
      vi.fn().mockResolvedValue(undefined),
      undefined,
      { hasLiveHeartbeatSession: () => false },
    );
    wired.start();
    expect(unwiredSentenceCount()).toBe(baseline + 1);
    wired.stop();
  });
});

/*
FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
The wiring half of the card. The monitor owns the ledgers and the scheduler owns the guards, and the two meet
only through the constructor option, so an unwired seam keeps the guard from firing while the accessor stays
in place and the defect keeps shipping. Both halves are load-bearing: the runtime file is scanned for the
wiring, and one real monitor is connected to one real scheduler to prove the wiring shape answers a real
tick - a source scan alone cannot show the predicate agrees with the accessor's signature.
*/
describe("the production scheduler is constructed with the lane predicate", () => {
  it("passes hasLiveHeartbeatSession at the one production construction site", () => {
    const source = readFileSync(
      new URL("../runtimes/in-process-runtime.ts", import.meta.url),
      "utf8",
    );

    expect(source).toContain("hasLiveHeartbeatSession:");
  });

  it("refuses a real tick through a real monitor whose tracked session owns no open run row", async () => {
    const store = createMonitorStore();
    const monitor = new HeartbeatMonitor({ store, taskStore: createTaskStore(), rootDir: "/repo" });
    monitor.trackAgent(AGENT_ID, createMockSession(), "run-closed-row");

    // The defect condition, proved rather than assumed: the row question genuinely resolves null, which is
    // what the done boundary leaves behind while the session that acknowledged is still tracked.
    await expect(store.getActiveHeartbeatRun(AGENT_ID)).resolves.toBeNull();

    const callback = vi.fn().mockResolvedValue(undefined);
    const scheduler = new HeartbeatTriggerScheduler(store, callback as unknown as TriggerCallback, undefined, {
      hasLiveHeartbeatSession: (agentId) => monitor.hasLiveHeartbeatSession(agentId),
    });
    (scheduler as unknown as { running: boolean }).running = true;

    await (scheduler as unknown as {
      onTimerTick: (agentId: string, intervalMs: number, armId?: number) => Promise<void>;
    }).onTimerTick(AGENT_ID, 3_600_000);

    expect(callback).not.toHaveBeenCalled();

    // And the refusal ends when the session is released: the lane is not busy forever.
    monitor.untrackAgent(AGENT_ID);
    await (scheduler as unknown as {
      onTimerTick: (agentId: string, intervalMs: number, armId?: number) => Promise<void>;
    }).onTimerTick(AGENT_ID, 3_600_000);
    expect(callback).toHaveBeenCalledTimes(1);
  });
});
