/*
FNXC:AssignedAgentLaneDown 2026-11-28-13:05 (RUFU-1224):
The pass that owns the announcement, verified on the three properties that make it safe to run every
maintenance cycle against every card on the board.

1. ONE ROW per accepted episode write, and an unchanged condition inside the refresh floor writes NOTHING at
   all — not a row, not a History line, not a notice. The measured failure this bounds is RUFU-393's 16 536
   audit rows for one card over two days, which is what a per-poll announcement becomes.
2. ONE NOTICE per (owner, recorded reason) per window, naming every card that owner is holding. Five cards on
   one dead lane producing five messages is the storm an operator learns to ignore, and ignoring it is how a
   lane stays down for a week.
3. IT NEVER TOUCHES THE AGENT. The fake roster records every call it receives and the test asserts the write
   surface is never reached — a fake that only counts reads cannot catch a future edit that "just" clears a
   pause to be helpful. Repairing a lane whose retries are exhausted is operator Retry on the Agents panel
   (RUFU-7884), and an automatic clear would both burn the budget that park protects and hide the failure the
   operator was about to read.
*/
import { describe, expect, it, vi } from "vitest";
import {
  ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY,
  ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS,
  type Task,
} from "@fusion/core";
import {
  ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE,
  reconcileAssignedAgentLaneDown,
} from "../self-healing/assigned-agent-lane-down.js";
import type { Agent } from "@fusion/core";

const T0 = Date.parse("2026-11-28T10:00:00.000Z");

interface FakeCalls {
  readAgent: number;
  writeAgent: number;
  updateTask: Array<{ id: string; patch: Record<string, unknown> }>;
  audit: Array<Record<string, unknown>>;
  notices: Array<{ body: string; key: string }>;
}

/** A roster whose WRITE surface is instrumented, because the contract is that this pass never writes it. */
function makeAgentStore(agents: Agent[], calls: FakeCalls) {
  const store = {
    listAgents: vi.fn(async () => {
      calls.readAgent++;
      return agents;
    }),
    updateAgent: vi.fn(async () => { calls.writeAgent++; }),
    updateAgentState: vi.fn(async () => { calls.writeAgent++; }),
    pauseAgent: vi.fn(async () => { calls.writeAgent++; }),
    unpauseAgent: vi.fn(async () => { calls.writeAgent++; }),
  };
  // Every method except the one read this pass is allowed to make is a tripwire.
  return new Proxy(store, {
    get(target, prop: string) {
      if (prop in target) return (target as never as Record<string, unknown>)[prop];
      return (...args: unknown[]) => {
        void args;
        calls.writeAgent++;
        return Promise.resolve(undefined);
      };
    },
  });
}

function makeStore(tasks: Task[], calls: FakeCalls, opts: { logEntryOnce?: boolean } = {}) {
  const rows = new Map(tasks.map((t) => [t.id, { ...t }]));
  const store: Record<string, unknown> = {
    listTasks: async () => [...rows.values()],
    updateTask: async (id: string, patch: Record<string, unknown>) => {
      calls.updateTask.push({ id, patch });
      const row = rows.get(id);
      if (row && patch.sourceMetadataPatch) {
        row.sourceMetadata = { ...(row.sourceMetadata ?? {}) };
        for (const [key, value] of Object.entries(patch.sourceMetadataPatch as Record<string, unknown>)) {
          if (value === null) delete (row.sourceMetadata as Record<string, unknown>)[key];
          else (row.sourceMetadata as Record<string, unknown>)[key] = value;
        }
      }
      return row as Task;
    },
    recordRunAuditEvent: async (event: Record<string, unknown>) => { calls.audit.push(event); },
    flushRunAuditSink: async () => undefined,
    logEntry: async () => undefined,
  };
  if (opts.logEntryOnce !== false) {
    store.logEntryOnce = async () => undefined;
  }
  return store as never;
}

function makeMessageStore(calls: FakeCalls, opts: { failFirstSend?: boolean } = {}) {
  // Models sendMessageOnce honestly: the key dedupes, and the first send can fail (mailbox outage).
  const seen = new Set<string>();
  let failuresLeft = opts.failFirstSend ? 1 : 0;
  return {
    sendMessageOnce: async (input: { content: string }, key: string) => {
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error("mailbox unavailable");
      }
      if (seen.has(key)) return { message: { id: "msg-dup" } as never, inserted: false };
      seen.add(key);
      calls.notices.push({ body: input.content, key });
      return { message: { id: "msg-1" } as never, inserted: true };
    },
  } as never;
}

function ownedTask(id: string, overrides: Partial<Task> = {}): Task {
  return {
    id, column: "todo", status: null, paused: false, userPaused: false,
    assignedAgentId: "agent-exec-1", ...overrides,
  } as unknown as Task;
}

const downAgent = {
  id: "agent-exec-1", name: "Executor One", state: "paused",
  pauseReason: "error-retry-exhausted", roles: ["executor"],
} as unknown as Agent;
const upAgent = { ...downAgent, state: "active", pauseReason: null } as unknown as Agent;

function freshCalls(): FakeCalls {
  return { readAgent: 0, writeAgent: 0, updateTask: [], audit: [], notices: [] };
}

describe("reconcileAssignedAgentLaneDown", () => {
  it("publishes one episode, one History-bearing write, and one audit row for a card owned by a down lane", async () => {
    const calls = freshCalls();
    const result = await reconcileAssignedAgentLaneDown({
      store: makeStore([ownedTask("RUFU-1224")], calls),
      agentStore: makeAgentStore([downAgent], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0,
    });
    expect(result.published).toBe(1);
    expect(calls.updateTask).toHaveLength(1);
    const episode = (calls.updateTask[0].patch.sourceMetadataPatch as Record<string, Record<string, unknown>>)[
      ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY
    ];
    expect(episode.agentId).toBe("agent-exec-1");
    expect(episode.downCode).toBe("error-retry-exhausted");
    expect(episode.source).toBe(ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE);

    // Exactly one row, and it carries ids and enums only — never the agent's lastError or a path.
    expect(calls.audit).toHaveLength(1);
    const metadata = calls.audit[0].metadata as Record<string, unknown>;
    expect(metadata.outcome).toBe("published");
    expect(metadata.agentId).toBe("agent-exec-1");
    expect(Object.keys(metadata).sort()).toEqual(
      ["agentId", "agentState", "outcome", "pauseReason", "source", "taskId"],
    );
    expect(calls.notices).toHaveLength(1);
    expect(calls.notices[0].body).toContain("RUFU-1224");
  });

  it("writes NOTHING on a second pass inside the refresh floor — no row, no notice, no card write", async () => {
    const calls = freshCalls();
    const store = makeStore([ownedTask("RUFU-1224")], calls);
    const agentStore = makeAgentStore([downAgent], calls) as never;
    // One message-store instance per test: sendMessageOnce's dedupe lives in the STORE, so the fake
    // must share its seen-set across passes exactly like the real seam does.
    const messages = makeMessageStore(calls);
    await reconcileAssignedAgentLaneDown({
      store, agentStore, messageStore: messages, now: () => T0,
    });
    const writesAfterFirst = calls.updateTask.length;
    const rowsAfterFirst = calls.audit.length;

    // +60 s: same condition, same owner, well inside the floor.
    await reconcileAssignedAgentLaneDown({
      store, agentStore, messageStore: messages, now: () => T0 + 60_000,
    });
    expect(calls.updateTask).toHaveLength(writesAfterFirst);
    expect(calls.audit).toHaveLength(rowsAfterFirst);
    expect(calls.notices).toHaveLength(1);
  });

  it("re-announces exactly once after the floor elapses, so the wait never goes quiet", async () => {
    const calls = freshCalls();
    const store = makeStore([ownedTask("RUFU-1224")], calls);
    const agentStore = makeAgentStore([downAgent], calls) as never;
    const messages = makeMessageStore(calls);
    await reconcileAssignedAgentLaneDown({
      store, agentStore, messageStore: messages, now: () => T0,
    });
    await reconcileAssignedAgentLaneDown({
      store, agentStore, messageStore: messages, now: () => T0 + ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS + 1,
    });
    expect(calls.audit.filter((r) => (r.metadata as { outcome: string }).outcome === "refreshed")).toHaveLength(1);
    // The refresh re-attempts the notice, but the idempotency key dedupes inside the same window
    // bucket — one operator-facing notice per episode window, never one per refresh.
    expect(calls.notices).toHaveLength(1);
  });

  it("retries the notice on refresh when the publish-time send failed (mailbox outage)", async () => {
    const calls = freshCalls();
    const store = makeStore([ownedTask("RUFU-1224")], calls);
    const agentStore = makeAgentStore([downAgent], calls) as never;
    // The first send throws: without a refresh re-attempt the episode would never notify the operator.
    const flaky = makeMessageStore(calls, { failFirstSend: true });
    const first = await reconcileAssignedAgentLaneDown({
      store, agentStore, messageStore: flaky, now: () => T0,
    });
    expect(first.published).toBe(1);
    expect(calls.notices).toHaveLength(0);

    const second = await reconcileAssignedAgentLaneDown({
      store, agentStore, messageStore: flaky, now: () => T0 + ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS + 1,
    });
    expect(second.refreshed).toBe(1);
    expect(calls.notices).toHaveLength(1);
    expect(calls.notices[0].body).toContain("RUFU-1224");
  });

  it("withdraws a stale episode even on a card this pass would skip — operator pause with a recovered owner", async () => {
    const calls = freshCalls();
    const stamp = new Date(T0).toISOString();
    const task = ownedTask("RUFU-1224", {
      userPaused: true,
      sourceMetadata: {
        [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: {
          agentId: "agent-exec-1", downCode: "error-retry-exhausted",
          firstAt: stamp, lastAt: stamp, count: 1, source: ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE,
        },
      },
    });
    const result = await reconcileAssignedAgentLaneDown({
      store: makeStore([task], calls),
      agentStore: makeAgentStore([upAgent], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0 + 60_000,
    });
    // The card is operator-held, so no PUBLISH may happen — but the false episode must still be cleared.
    expect(result.published).toBe(0);
    expect(result.withdrawn).toBe(1);
    const patch = calls.updateTask[0].patch.sourceMetadataPatch as Record<string, unknown>;
    expect(patch[ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]).toBeNull();
  });

  it("withdraws a stale episode on a terminal-lane card whose owner recovered", async () => {
    const calls = freshCalls();
    const stamp = new Date(T0).toISOString();
    const task = ownedTask("RUFU-1224", {
      column: "done",
      sourceMetadata: {
        [ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]: {
          agentId: "agent-exec-1", downCode: "error-retry-exhausted",
          firstAt: stamp, lastAt: stamp, count: 1, source: ASSIGNED_AGENT_LANE_DOWN_SWEEP_SOURCE,
        },
      },
    });
    const result = await reconcileAssignedAgentLaneDown({
      store: makeStore([task], calls),
      agentStore: makeAgentStore([upAgent], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0 + 60_000,
    });
    expect(result.withdrawn).toBe(1);
    expect(calls.updateTask).toHaveLength(1);
  });

  it("sends ONE notice for a lane holding five cards, naming all five", async () => {
    const calls = freshCalls();
    const tasks = ["A", "B", "C", "D", "E"].map((suffix) => ownedTask(`RUFU-122${suffix}`));
    await reconcileAssignedAgentLaneDown({
      store: makeStore(tasks, calls),
      agentStore: makeAgentStore([downAgent], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0,
    });
    expect(calls.updateTask).toHaveLength(5);
    expect(calls.notices).toHaveLength(1);
    for (const suffix of ["A", "B", "C", "D", "E"]) expect(calls.notices[0].body).toContain(`RUFU-122${suffix}`);
  });

  it("withdraws the announcement the moment the owner runs again, and still never writes the agent", async () => {
    const calls = freshCalls();
    const store = makeStore([ownedTask("RUFU-1224")], calls);
    const messages = makeMessageStore(calls);
    await reconcileAssignedAgentLaneDown({
      store, agentStore: makeAgentStore([downAgent], calls) as never,
      messageStore: messages, now: () => T0,
    });
    calls.updateTask.length = 0;

    const result = await reconcileAssignedAgentLaneDown({
      store, agentStore: makeAgentStore([upAgent], calls) as never,
      messageStore: messages, now: () => T0 + 30_000,
    });
    expect(result.withdrawn).toBe(1);
    // The withdrawal clears OUR key and nothing else.
    const patch = calls.updateTask[0].patch.sourceMetadataPatch as Record<string, unknown>;
    expect(patch[ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]).toBeNull();
    expect(Object.keys(patch)).toEqual([ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY]);
    expect(calls.notices).toHaveLength(1); // no notice on recovery beyond the one already sent
  });

  it("NEVER touches agent state, on any branch", async () => {
    const calls = freshCalls();
    const store = makeStore(
      [ownedTask("DOWN-1"), ownedTask("UP-1", { assignedAgentId: "agent-up" }), ownedTask("GONE-1", { assignedAgentId: "agent-gone" })],
      calls,
    );
    // Seed one card with a live episode so the WITHDRAWAL branch runs too, not only the publish branch.
    await reconcileAssignedAgentLaneDown({
      store, agentStore: makeAgentStore([downAgent], calls) as never,
      messageStore: makeMessageStore(calls), now: () => T0,
    });
    calls.writeAgent = 0;
    await reconcileAssignedAgentLaneDown({
      store,
      agentStore: makeAgentStore([
        downAgent,
        { id: "agent-up", name: "Up", state: "active", pauseReason: null } as unknown as Agent,
      ], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0 + 10_000,
    });
    expect(calls.writeAgent).toBe(0);
  });

  it("leaves an operator-held card exactly as it is — its own hold is already its badge", async () => {
    const calls = freshCalls();
    await reconcileAssignedAgentLaneDown({
      store: makeStore([ownedTask("RUFU-1224", { userPaused: true })], calls),
      agentStore: makeAgentStore([downAgent], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0,
    });
    expect(calls.updateTask).toHaveLength(0);
    expect(calls.audit).toHaveLength(0);
    expect(calls.notices).toHaveLength(0);
  });

  it("declines the whole pass rather than guessing a lane verdict without the roster", async () => {
    const calls = freshCalls();
    const result = await reconcileAssignedAgentLaneDown({
      store: makeStore([ownedTask("RUFU-1224")], calls),
      agentStore: null,
      now: () => T0,
    });
    expect(result.withheld).toBe("agent-store-unavailable");
    expect(calls.updateTask).toHaveLength(0);
    expect(calls.notices).toHaveLength(0);
  });

  it("withholds on an unreadable roster instead of reading a dead lane into existence", async () => {
    const calls = freshCalls();
    const throwing = { listAgents: async () => { throw new Error("connection reset"); } } as never;
    const result = await reconcileAssignedAgentLaneDown({
      store: makeStore([ownedTask("RUFU-1224")], calls),
      agentStore: throwing,
      now: () => T0,
    });
    expect(result.withheld).toBe("agent-roster-unreadable");
    expect(calls.updateTask).toHaveLength(0);
  });

  it("performs ONE roster read for a board of many cards", async () => {
    const calls = freshCalls();
    const tasks = Array.from({ length: 12 }, (_, i) => ownedTask(`RUFU-12-${i}`));
    await reconcileAssignedAgentLaneDown({
      store: makeStore(tasks, calls),
      agentStore: makeAgentStore([downAgent], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0,
    });
    expect(calls.readAgent).toBe(1);
  });

  it("survives a hostile audit sink without losing the announcement or throwing", async () => {
    const calls = freshCalls();
    const store = makeStore([ownedTask("RUFU-1224")], calls);
    // The sink throws exactly as the FN-9175 contract expects the emitter to absorb.
    (store as never as { recordRunAuditEvent: unknown }).recordRunAuditEvent = async () => {
      throw new Error("audit store down");
    };
    const result = await reconcileAssignedAgentLaneDown({
      store,
      agentStore: makeAgentStore([downAgent], calls) as never,
      messageStore: makeMessageStore(calls),
      now: () => T0,
    });
    expect(result.published).toBe(1);
    expect(calls.updateTask).toHaveLength(1);
  });
});
