/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Steps 3-4):
A heartbeat run's terminal close is the write that decides whether a reviewer lane reads as busy. When a
`write CONNECTION_ENDED` killed that close, the caller's safety net (`getRunDetail`, and where that returned an
unclosed row, a second `completeRun`) died on the same dead connection, and the `agent_runs` row kept
`ended_at IS NULL` forever. Measured on the production engine: 134 such rows over four days, oldest 3.7 days,
130 of them `source = "timer"` with `result_json = {}`; the reviewer lane stayed "busy" for up to an hour after
work finished, and the review dispatcher believed it.

The contract asserted here is that the closure is DEFERRED and later LANDED, not forgiven:
- a transport drop during the close does not reject and does not touch the row again over the same connection;
- the owed closure is retried with the CALLER'S OWN terminal result and closes the row;
- a run found terminal by someone else drops the debt instead of overwriting that verdict;
- the retry is bounded, and a non-transport error keeps propagating.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentHeartbeatRun, TaskStore } from "@fusion/core";

import { HeartbeatMonitor } from "../agent-heartbeat.js";

function transportDrop(): Error & { syscall: string } {
  return Object.assign(new Error("write CONNECTION_ENDED 127.0.0.1:54321"), { syscall: "write" });
}

interface FakeRunState {
  run: AgentHeartbeatRun;
  closeWrites: number;
  auditRows: Array<{ mutationType: string; metadata: Record<string, unknown> }>;
}

function buildFakes(options: { failCloseWrites?: number } = {}): { store: any; state: FakeRunState } {
  const state: FakeRunState = {
    closeWrites: 0,
    auditRows: [],
    run: {
      id: "run-1", agentId: "agent-1", source: "timer", status: "running", startedAt: "2026-12-02T17:31:33.000Z",
      endedAt: null, exitCode: null, resultJson: {},
    } as unknown as AgentHeartbeatRun,
  };
  let failRemaining = options.failCloseWrites ?? 0;
  const store = {
    getAgent: vi.fn(async (): Promise<Agent> => ({ id: "agent-1", name: "reviewer", state: "running", taskId: null } as Agent)),
    updateAgent: vi.fn(async () => undefined),
    updateAgentState: vi.fn(async () => undefined),
    getBudgetStatus: vi.fn(async () => ({ exceeded: false })),
    getRunDetail: vi.fn(async () => (state.run ? { ...state.run } : null)),
    saveRun: vi.fn(async (run: AgentHeartbeatRun) => {
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw transportDrop();
      }
      state.closeWrites += 1;
      state.run = { ...run };
    }),
    endHeartbeatRun: vi.fn(async (_id: string, status: string) => {
      if (failRemaining > 0) {
        failRemaining -= 1;
        throw transportDrop();
      }
      state.run.status = status as AgentHeartbeatRun["status"];
    }),
    recordRunAuditEvent: vi.fn(async (row: { mutationType: string; metadata: Record<string, unknown> }) => {
      state.auditRows.push({ mutationType: row.mutationType, metadata: row.metadata });
    }),
  };
  return { store, state };
}

const closeResult = { status: "completed" as const, resultJson: { reason: "done" }, skipStateTransition: true };

async function monitorWith(store: any): Promise<HeartbeatMonitor> {
  const taskStore = {
    recordRunAuditEvent: store.recordRunAuditEvent,
    getSettings: async () => ({}),
  } as unknown as TaskStore;
  return new HeartbeatMonitor({ store, taskStore, rootDir: "/tmp" });
}

describe("heartbeat run closure deferral (RUFU-1196)", () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("defers the closure instead of losing it when the close write drops", async () => {
    const { store, state } = buildFakes({ failCloseWrites: 1 });
    const monitor = await monitorWith(store);

    await expect(monitor.completeRun("agent-1", "run-1", closeResult)).resolves.toBeUndefined();

    // The row is still open — the lane still reads busy — but the debt is on record, not swallowed.
    expect(state.run.endedAt).toBeNull();
    expect(monitor.pendingRunClosureCount).toBe(1);
    const closureRows = state.auditRows.filter((row) => row.mutationType === "agent:heartbeat-run-closure-deferred");
    expect(closureRows).toHaveLength(1);
    expect(closureRows[0]!.metadata).toMatchObject({ agentId: "agent-1", runId: "run-1", attempt: 1, outcome: "deferred" });
    // The drop itself is witnessed with the closed token, never with SQL or a host:port.
    const dropRows = state.auditRows.filter((row) => row.mutationType === "db:connection-drop-observed");
    expect(dropRows.length).toBeGreaterThanOrEqual(1);
    expect(dropRows[0]!.metadata).toMatchObject({ lane: "heartbeat-close", token: "CONNECTION_ENDED", syscall: "write" });
    expect(JSON.stringify(dropRows[0]!.metadata)).not.toContain("54321");
  });

  it("lands the deferred closure with the caller's own result on the retry", async () => {
    const { store, state } = buildFakes({ failCloseWrites: 1 });
    const monitor = await monitorWith(store);
    await monitor.completeRun("agent-1", "run-1", closeResult);
    expect(state.run.endedAt).toBeNull();

    await monitor.retryPendingRunClosure("run-1", "timer");

    expect(state.run.status).toBe("completed");
    expect(state.run.endedAt).not.toBeNull();
    expect(monitor.pendingRunClosureCount).toBe(0);
    const outcomes = state.auditRows
      .filter((row) => row.mutationType === "agent:heartbeat-run-closure-deferred")
      .map((row) => row.metadata.outcome);
    expect(outcomes).toEqual(["deferred", "drained"]);
  });

  it("drops the debt when another writer already closed the row, without overwriting its verdict", async () => {
    const { store, state } = buildFakes({ failCloseWrites: 1 });
    const monitor = await monitorWith(store);
    await monitor.completeRun("agent-1", "run-1", closeResult);

    // The reap or another host settled it as `terminated`; the retry must not rewrite that to `completed`.
    state.run = { ...state.run, status: "terminated" as AgentHeartbeatRun["status"], endedAt: "2026-12-02T17:40:00.000Z" };
    state.closeWrites = 0;
    await monitor.retryPendingRunClosure("run-1", "reap");

    expect(state.run.status).toBe("terminated");
    expect(state.closeWrites).toBe(0);
    expect(monitor.pendingRunClosureCount).toBe(0);
    const outcomes = state.auditRows
      .filter((row) => row.mutationType === "agent:heartbeat-run-closure-deferred")
      .map((row) => row.metadata.outcome);
    expect(outcomes).toEqual(["deferred", "dropped-already-terminal"]);
  });

  it("keeps the retry bounded and leaves the exhausted row to the stuck-run sweeper", async () => {
    const { store, state } = buildFakes({ failCloseWrites: 10 });
    const monitor = await monitorWith(store);
    await monitor.completeRun("agent-1", "run-1", closeResult);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await monitor.retryPendingRunClosure("run-1", "timer");
    }

    expect(monitor.pendingRunClosureCount).toBe(0);
    expect(state.run.endedAt).toBeNull();
    const attempts = state.auditRows
      .filter((row) => row.mutationType === "agent:heartbeat-run-closure-deferred")
      .map((row) => Number(row.metadata.attempt));
    expect(Math.max(...attempts)).toBeLessThanOrEqual(HeartbeatMonitor.RUN_CLOSURE_MAX_ATTEMPTS);
  });

  it("propagates a non-transport close failure untouched", async () => {
    const { store } = buildFakes();
    store.saveRun = vi.fn(async () => { throw new Error("canceling statement due to lock timeout"); });
    const monitor = await monitorWith(store);

    await expect(monitor.completeRun("agent-1", "run-1", closeResult)).rejects.toThrow(/lock timeout/);
    expect(monitor.pendingRunClosureCount).toBe(0);
  });
});
