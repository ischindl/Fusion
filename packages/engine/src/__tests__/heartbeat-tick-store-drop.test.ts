/*
FNXC:StoreTransportFailure 2026-12-14-01:52 (RUFU-1196 Code Review):
The production timer tick's transport-drop catch — the arm the 2026-12-02 burst reached six times at once
(`Timer tick error for agent-*` with `cause: write CONNECTION_ENDED`) — needs its own reachability proof.
The tick's guard reads (`getAgent`, `getSettings`, `getActiveHeartbeatRun`) are store reads like any other;
a drop inside one used to die into the single undifferentiated `Timer tick error` line, which read as a
broken lane and left the run row open.

What the contract requires and this file proves, driven through the SAME physical tick entry the armed
interval fires (not by calling the catch directly):
- a drop in the busy-check read skips the tick as `heartbeat-tick-degraded`, starts no session, and prints
  NO `Timer tick error` line;
- a non-transport throw keeps its old loud behavior (`Timer tick error for ...`);
- a genuinely busy agent (a fresh active run the store answers with) is still not double-started;
- with the store healthy nothing changes (control case).

Fixture shape is borrowed from heartbeat-timer-liveness-writer.test.ts on purpose: same store double, same
`onTimerTick` drive, same mocked logger — a new harness here would prove the harness, not the lane.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentStore, TaskStore } from "@fusion/core";
import { HeartbeatTriggerScheduler, type TriggerCallback } from "../agent-heartbeat.js";
import { createBudgetStatus } from "./heartbeat-test-helpers.js";

vi.mock("../logger.js", async () => {
  const { createMockLogger, formatMockError } = await import("./heartbeat-test-helpers.js");
  const logger = createMockLogger();
  return { createLogger: vi.fn(() => logger), heartbeatLog: logger, formatError: formatMockError };
});
import { heartbeatLog } from "../logger.js";

const NOW = Date.parse("2026-12-02T17:31:33.000Z");
const INTERVAL_MS = 3_600_000;

/** The verbatim error shape the production engine log carried in the incident burst. */
function transportDrop(): Error & { syscall: string } {
  return Object.assign(new Error("write CONNECTION_ENDED 127.0.0.1:54321"), { syscall: "write" });
}

function makeAgent(patch: Record<string, unknown> = {}): Agent {
  return {
    id: "agent-tick-drop",
    name: "Review Executor",
    role: "reviewer",
    state: "active",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    metadata: {},
    runtimeConfig: { enabled: true, heartbeatIntervalMs: INTERVAL_MS },
    ...patch,
  } as unknown as Agent;
}

function makeStore(agent: Agent, busyProbe?: () => Promise<unknown>): AgentStore {
  return {
    getAgent: vi.fn(async () => agent),
    getActiveHeartbeatRun: vi.fn(busyProbe ?? (async () => null)),
    getBudgetStatus: vi.fn(async () => createBudgetStatus()),
    listAgents: vi.fn(async () => []),
    getRunDetail: vi.fn(async () => null),
    saveRun: vi.fn(async () => undefined),
    endHeartbeatRun: vi.fn(async () => undefined),
    updateAgent: vi.fn(async (_id: string, updates: Record<string, unknown>) => ({ ...agent, ...updates })),
    on: vi.fn(),
    off: vi.fn(),
  } as unknown as AgentStore;
}

function makeTaskStore(settings: Record<string, unknown> = {}): TaskStore {
  return { getSettings: vi.fn(async () => settings) } as unknown as TaskStore;
}

async function tick(scheduler: HeartbeatTriggerScheduler): Promise<void> {
  await (scheduler as unknown as { onTimerTick: (id: string, ms: number) => Promise<void> })
    .onTimerTick("agent-tick-drop", INTERVAL_MS);
}

/** Every line the tick printed through the mocked logger, across all levels. */
function printed(): string {
  const logger = heartbeatLog as unknown as Record<string, ReturnType<typeof vi.fn>>;
  return ["warn", "error", "log", "debug", "info"]
    .flatMap((level) => (logger[level]?.mock.calls ?? []).map((call: unknown[]) => String(call[0])))
    .join("\n");
}

describe("heartbeat timer tick against a dropped store connection (RUFU-1196)", () => {
  let callback: ReturnType<typeof vi.fn<TriggerCallback>>;
  let scheduler: HeartbeatTriggerScheduler;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    callback = vi.fn().mockResolvedValue(undefined);
  });

  afterEach(() => {
    scheduler?.stop();
    vi.useRealTimers();
  });

  it("skips the tick as degraded when the busy-check read drops, without the Timer tick error line", async () => {
    const store = makeStore(makeAgent(), async () => { throw transportDrop(); });
    scheduler = new HeartbeatTriggerScheduler(store, callback, makeTaskStore());
    scheduler.start();

    await tick(scheduler);

    // No session was started: the tick withheld itself, it did not run and fail.
    expect(callback).not.toHaveBeenCalled();
    // The named degradation line, not the broken-lane line.
    expect(printed()).toContain("heartbeat-tick-degraded agentId=agent-tick-drop");
    expect(printed()).not.toContain("Timer tick error");
  });

  it("keeps the loud Timer tick error path for a non-transport throw", async () => {
    const store = makeStore(makeAgent(), async () => { throw new Error("programming fault"); });
    scheduler = new HeartbeatTriggerScheduler(store, callback, makeTaskStore());
    scheduler.start();

    await tick(scheduler);

    expect(callback).not.toHaveBeenCalled();
    expect(printed()).toContain("Timer tick error for agent-tick-drop: programming fault");
    // A defect is not a drop: no degraded line may launder it.
    expect(printed()).not.toContain("heartbeat-tick-degraded");
  });

  it("does not double-start a genuinely busy agent", async () => {
    // A fresh active run the store answers with: the tick must stay silent about this agent, exactly
    // as it did before this card — the drop arm must not become a way past the active-run gate.
    const activeRun = {
      id: "run-live",
      agentId: "agent-tick-drop",
      status: "active",
      startedAt: new Date(NOW).toISOString(),
      endedAt: null,
    };
    const store = makeStore(makeAgent(), async () => activeRun);
    scheduler = new HeartbeatTriggerScheduler(store, callback, makeTaskStore());
    scheduler.start();

    await tick(scheduler);

    expect(callback).not.toHaveBeenCalled();
    expect(printed()).not.toContain("heartbeat-tick-degraded");
  });

  it("changes nothing when the store is healthy (control case)", async () => {
    const store = makeStore(makeAgent(), async () => null);
    scheduler = new HeartbeatTriggerScheduler(store, callback, makeTaskStore());
    scheduler.start();

    await tick(scheduler);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(printed()).not.toContain("heartbeat-tick-degraded");
    expect(printed()).not.toContain("Timer tick error");
  });
});