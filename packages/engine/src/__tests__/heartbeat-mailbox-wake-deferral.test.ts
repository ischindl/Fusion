/*
FNXC:MailboxWakeDeferral 2026-11-11-08:43:
Acceptance for the durable-inbox wake deferral. The production shape this repairs: an `on-heartbeat`
recipient keeps its mail unread until a real heartbeat run consumes it, so with the board at live_exec=0 /
21 operator holds the unread set is permanent and every 1 s reconciliation pass re-delivered it — 100 883
`outcome=on-heartbeat` lines in one hour, the same messageId reconciled 1 663 times, one recipient read per
message per pass, against 7 messages arriving per 30 minutes.

The invariant is "a pass costs what it decides, not what the backlog contains", and it is asserted on every
surface that reaches the verdict, not only on the reported sweep:
  1. the durable reconciliation sweep (the measured flood),
  2. the same-process send hook (the other caller of the same verdict),
  3. the forced user wake, which must NEVER be swallowed by a remembered deferral,
  4. a persisted config/state edit, which must re-derive the verdict at once,
  5. a monitor restart, which must not inherit a verdict it never made.
*/
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HeartbeatMonitor } from "../agent-heartbeat.js";
/* The monitor logs through the named `heartbeatLog` of `logger.js`, which the mock below makes one shared instance. */
import { heartbeatLog } from "../logger.js";
import type { Agent, AgentHeartbeatRun, AgentStore, Message, MessageStore } from "@fusion/core";
import { createMockStore, createMockMessageStore, createMessage } from "./heartbeat-test-helpers.js";

/*
 * One shared logger for every createLogger() call, because `agent-heartbeat.ts` builds its own
 * `heartbeatLog = createLogger("heartbeat")` at module load. The helper's default factory hands out a fresh
 * mock per call, which would silently make every log-count assertion below vacuously true.
 */
vi.mock("../logger.js", async () => {
  const { createMockLogger, formatMockError } = await import("./heartbeat-test-helpers.js");
  const shared = createMockLogger();
  return { createLogger: vi.fn(() => shared), heartbeatLog: shared, formatError: formatMockError };
});

/** Drives one reconciliation pass deterministically instead of waiting on the 1 s monitor interval. */
function reconcile(monitor: HeartbeatMonitor): Promise<void> {
  return (monitor as unknown as { reconcileUnreadMailboxWakes: () => Promise<void> }).reconcileUnreadMailboxWakes();
}

function countLogLines(needle: string): number {
  return vi.mocked(heartbeatLog.log).mock.calls.filter((call) => String(call[0]).includes(needle)).length;
}

type Fixture = {
  monitor: HeartbeatMonitor;
  configStore: AgentStore;
  getAgent: ReturnType<typeof vi.fn>;
  execute: ReturnType<typeof vi.spyOn>;
  setInbox: (messages: Message[]) => void;
  setMode: (mode: string) => void;
  setState: (state: string) => void;
};

function createFixture(initialInbox: Message[], initialMode = "on-heartbeat"): Fixture {
  let inbox = initialInbox;
  let mode = initialMode;
  let state = "idle";
  const agentRow = () => ({ id: "agent-1", state, runtimeConfig: { messageResponseMode: mode } });
  const configStore = createMockStore({
    listAgents: vi.fn().mockResolvedValue([agentRow()]),
    getAgent: vi.fn().mockImplementation(async () => agentRow()),
  });
  const messageStore = createMockMessageStore() as MessageStore & { getInbox: ReturnType<typeof vi.fn> };
  messageStore.getInbox = vi.fn().mockImplementation(async () => inbox);
  const monitor = new HeartbeatMonitor({
    store: createMockStore(),
    agentStore: configStore,
    messageStore,
    pollIntervalMs: 3_600_000,
  });
  const execute = vi.spyOn(monitor, "executeHeartbeat").mockResolvedValue({ id: "run-1" } as AgentHeartbeatRun);
  return {
    monitor,
    configStore,
    getAgent: vi.mocked(configStore.getAgent!),
    execute,
    setInbox: (messages) => {
      inbox = messages;
    },
    setMode: (next) => {
      mode = next;
      vi.mocked(configStore.listAgents!).mockResolvedValue([agentRow()] as never);
    },
    setState: (next) => {
      state = next;
      vi.mocked(configStore.listAgents!).mockResolvedValue([agentRow()] as never);
    },
  };
}

let fixture: Fixture;
/*
FNXC:MailboxWakeDisposition 2026-12-08-12:25:
RUFU-785 adds a second fixture family. The shipped `createFixture` serves a fixed inbox array and
ignores the query filter — honest for the memo-era invariants it was written for, but it cannot
observe the durable layer, because the stamp never lands on a row the next query serves. The
row-owning fixture seeds the store's own rows, serves them through the filter-honouring
`getInbox`, and lets `recordWakeDisposition` mutate those same rows in place, so query-level
convergence is observable end to end. Both families are stopped in afterEach.
*/
type RowFixture = {
  monitor: HeartbeatMonitor;
  configStore: AgentStore;
  messageStore: MessageStore & {
    getInbox: ReturnType<typeof vi.fn>;
    recordWakeDisposition: ReturnType<typeof vi.fn>;
    setMessages: (messages: Message[]) => void;
    allMessages: () => Message[];
  };
  execute: ReturnType<typeof vi.spyOn>;
  setMode: (mode?: string) => void;
  setInbox: (messages: Message[]) => void;
  countLogLines: (needle: string) => number;
  deliver: (message: Message) => Promise<void>;
};

let rowFixture: RowFixture | undefined;

function createRowFixture(
  initialInbox: Message[],
  opts: { mode?: string; ignoreLimit?: boolean } = {},
): RowFixture {
  const agent = {
    id: "agent-1",
    state: "idle",
    runtimeConfig: { messageResponseMode: opts.mode ?? "on-heartbeat" },
  } as unknown as Agent;
  const messageStore = createMockMessageStore(undefined, initialInbox);
  if (opts.ignoreLimit) {
    /*
    Limit-ignoring but filter-honouring: every candidate is served in one pass, mirroring a store
    whose page size never bounded the sweep. The `wakeDeferredInput` exclusion and the page cursors
    still apply, so pass 2 sees the same candidate set production would see.
    */
    messageStore.getInbox = vi.fn().mockImplementation(async (
      _id: string,
      _type: string,
      filter?: { read?: boolean; wakeDeferredInput?: string; before?: { createdAt: string; id: string }; after?: { createdAt: string; id: string } },
    ) => {
      let visible = messageStore.allMessages();
      if (filter?.read === false) visible = visible.filter((message) => !message.read);
      if (filter?.before) {
        const cursor = filter.before;
        visible = visible.filter((message) => message.createdAt < cursor.createdAt
          || (message.createdAt === cursor.createdAt && message.id < cursor.id));
      }
      if (filter?.after) {
        const cursor = filter.after;
        visible = visible.filter((message) => message.createdAt > cursor.createdAt
          || (message.createdAt === cursor.createdAt && message.id > cursor.id));
      }
      if (filter?.wakeDeferredInput !== undefined) {
        visible = visible.filter(
          (message) => message.metadata?.wakeDisposition?.decisionInput !== filter.wakeDeferredInput,
        );
      }
      return visible.sort((a, b) => (a.createdAt === b.createdAt
        ? (a.id < b.id ? 1 : -1)
        : (a.createdAt < b.createdAt ? 1 : -1)));
    });
  }
  const configStore = createMockStore({
    listAgents: vi.fn().mockResolvedValue([agent]),
    getAgent: vi.fn().mockImplementation(async () => agent),
  });
  const monitor = new HeartbeatMonitor({
    store: createMockStore(),
    agentStore: configStore,
    messageStore,
    pollIntervalMs: 3_600_000,
  });
  const execute = vi.spyOn(monitor, "executeHeartbeat").mockResolvedValue({ id: "run-1" } as AgentHeartbeatRun);
  return {
    monitor,
    configStore,
    messageStore,
    execute,
    setMode: (mode) => {
      agent.runtimeConfig = { messageResponseMode: mode };
    },
    setInbox: (messages) => {
      messageStore.setMessages(messages);
    },
    countLogLines: (needle) => countLogLines(needle),
    deliver: (message) => (monitor as unknown as { deliverMessageToAgent: (m: Message, a?: Agent) => Promise<void> }).deliverMessageToAgent(message),
  };
}

beforeEach(() => {
  // Fake timers own both the monitor's 1 s interval and Date.now, which the deferral summary is floored on.
  vi.useFakeTimers();
  vi.mocked(heartbeatLog.log).mockClear();
});

afterEach(() => {
  fixture?.monitor.stop();
  rowFixture?.monitor.stop();
  rowFixture = undefined;
  vi.useRealTimers();
});

describe("mailbox wake deferral", () => {
  /*
  FNXC:MailboxWakeDeferral 2026-11-11-10:29: the invariant the first shipped version missed. The deferral
  key hashed the raw `agent.state`, so the ordinary lifecycle of the recipient (a heartbeat run moving it
  idle -> running -> idle) evicted its own episode and the next pass re-decided and re-logged the whole
  backlog: 19 388 verdict lines in 60 minutes on the deployed engine, across 22 recipients, with zero
  `deferral-cap-reached`. A flip the verdict cannot see must cost nothing; a flip it does read must not be
  swallowed. Both halves are asserted, because a fix that only stopped logging would hide the second.
  */
  it("keeps a remembered verdict across every state flip an `on-heartbeat` verdict cannot read", async () => {
    fixture = createFixture([
      createMessage({ id: "mail-1", toId: "agent-1", toType: "agent" }),
      createMessage({ id: "mail-2", toId: "agent-1", toType: "agent" }),
    ]);
    fixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);
    await reconcile(fixture.monitor);
    expect(countLogLines("outcome=on-heartbeat")).toBe(2);

    // The lifecycle of a running heartbeat, then a park: the mode gate returns before the state gate, so no
    // flip below can change a `defer` verdict. Pre-fix each of these dropped the episode and re-log the
    // backlog on the following pass.
    for (const next of ["running", "active", "idle", "paused", "idle"] as const) {
      fixture.setState(next);
      await vi.advanceTimersByTimeAsync(61_000);
      await reconcile(fixture.monitor);
    }
    expect(countLogLines("outcome=on-heartbeat")).toBe(2);
    expect(countLogLines("outcome=ineligible-state")).toBe(0);
    // Remembering a deferral across those flips is still not waking.
    expect(fixture.execute).not.toHaveBeenCalled();
  });

  it("re-decides an `immediate` recipient the moment its eligibility class changes", async () => {
    /*
    The durable sweep skips `paused`/`error` recipients before the verdict, so the ineligible class is only
    reachable through the same-process send hook — asserted here rather than against the sweep, which cannot
    produce it. `AGENT_STATES` has five values and the sweep skips exactly the two the decision rejects.
    */
    let hook: ((message: Message) => void) | undefined;
    let state = "paused";
    const messageStore = createMockMessageStore((h) => {
      hook = h;
    }) as MessageStore & { getInbox: ReturnType<typeof vi.fn> };
    messageStore.getInbox = vi.fn().mockResolvedValue([]);
    const configStore = createMockStore({
      getAgent: vi.fn().mockImplementation(async () => ({
        id: "agent-1",
        state,
        runtimeConfig: { messageResponseMode: "immediate" },
      })),
    });
    const monitor = new HeartbeatMonitor({ store: createMockStore(), agentStore: configStore, messageStore });
    fixture = { monitor } as Fixture;
    const execute = vi.spyOn(monitor, "executeHeartbeat").mockResolvedValue({ id: "run-1" } as AgentHeartbeatRun);
    monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    const message = createMessage({ id: "imm-mail", toId: "agent-1", toType: "agent" });
    hook?.(message);
    hook?.(message);
    await vi.advanceTimersByTimeAsync(50);
    // An immediate recipient that cannot be woken: told once, and the verdict remembered.
    expect(countLogLines("outcome=ineligible-state")).toBe(1);
    expect(execute).not.toHaveBeenCalled();

    // Becoming eligible is a different verdict and must fire at once, not wait for anything else to notice.
    state = "idle";
    hook?.(message);
    await vi.advanceTimersByTimeAsync(50);
    expect(execute).toHaveBeenCalled();
  });

  it("decides a deferred backlog once, not once per pass, on the durable sweep", async () => {
    fixture = createFixture([
      createMessage({ id: "mail-1", toId: "agent-1", toType: "agent" }),
      createMessage({ id: "mail-2", toId: "agent-1", toType: "agent" }),
      createMessage({ id: "mail-3", toId: "agent-1", toType: "agent" }),
    ]);
    fixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    // 61 simulated seconds ≈ 61 further passes over the same unread three rows. Pre-fix this is where the
    // production shape appeared: one verdict line per message per pass (~28 lines/s sustained).
    await vi.advanceTimersByTimeAsync(61_000);
    await reconcile(fixture.monitor);

    // Three deferred messages, one verdict line each — however many passes followed.
    expect(countLogLines("outcome=on-heartbeat")).toBe(3);
    // The backlog stays visible without per-message logging: one bounded summary per recipient.
    expect(countLogLines("outcome=deferred-backlog")).toBe(1);
    // Deferring is not waking: no heartbeat run was scheduled for mail the recipient must read itself.
    expect(fixture.execute).not.toHaveBeenCalled();
    // The sweep already holds the recipient row, so it must not re-read it per message per pass.
    expect(fixture.getAgent).not.toHaveBeenCalled();
  });

  it("still wakes a forced user wake sitting behind remembered deferrals", async () => {
    const ordinary = createMessage({ id: "ordinary", toId: "agent-1", toType: "agent" });
    fixture = createFixture([ordinary]);
    fixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(fixture.execute).not.toHaveBeenCalled();

    fixture.setInbox([
      ordinary,
      createMessage({
        id: "forced",
        toId: "agent-1",
        toType: "agent",
        metadata: { wakeRecipient: true, kind: "cli-chat" },
      }),
    ]);
    await reconcile(fixture.monitor);

    expect(fixture.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        triggerDetail: "wake-on-message-forced",
        wakeMessage: expect.objectContaining({ messageId: "forced", forced: true }),
      }),
    );
    // The already-deferred row beside it stays decided.
    expect(countLogLines("outcome=on-heartbeat")).toBe(1);
  });

  it("re-derives the verdict when the recipient's mode is edited to immediate", async () => {
    fixture = createFixture([createMessage({ id: "mail-1", toId: "agent-1", toType: "agent" })]);
    fixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(fixture.execute).not.toHaveBeenCalled();

    // No event is emitted here: the episode's own decision fingerprint has to catch the change.
    fixture.setMode("immediate");
    await reconcile(fixture.monitor);

    expect(fixture.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        triggerDetail: "wake-on-message",
        wakeMessage: expect.objectContaining({ messageId: "mail-1", forced: false }),
      }),
    );
  });

  it("trusts the durable verdict across a restart and re-decides only rows it never stamped", async () => {
    /*
    FNXC:MailboxWakeDisposition 2026-12-08-12:25 (RUFU-785):
    The shipped shape of this assertion changed with the durable disposition — this is the one
    shipped assertion RUFU-785 owns. The memo is still process-local (a restart loses it), but the
    durable stamp is the record that survives, so a row decided under the current fingerprint is
    NOT re-decided after a restart: the query excludes it before delivery ever runs. A row that
    was never stamped still goes through the full decision path — the memo not carrying over is
    exactly why half 2 is re-decided at once. Both halves are asserted, because a fix that only
    stopped logging would hide the second.
    */
    const mail1 = createMessage({ id: "mail-1", toId: "agent-1", toType: "agent" });
    rowFixture = createRowFixture([mail1]);
    rowFixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(1);

    // Half 1: the stamped row IS the durable verdict — a restart re-excludes it at the query.
    rowFixture.monitor.stop();
    rowFixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);
    await reconcile(rowFixture.monitor);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(1);

    // Half 2: a row the memo never saw and the store never stamped is re-decided at once.
    const mail2 = createMessage({ id: "mail-2", toId: "agent-1", toType: "agent" });
    rowFixture.setInbox([...rowFixture.messageStore.allMessages(), mail2]);
    await reconcile(rowFixture.monitor);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(2);
    expect(rowFixture.messageStore.allMessages()[1].metadata?.wakeDisposition?.decisionInput).toBe("on-heartbeat");
  });

  it("defers once on the same-process send hook as well", async () => {
    let hook: ((message: Message) => void) | undefined;
    const messageStore = createMockMessageStore((h) => {
      hook = h;
    }) as MessageStore & { getInbox: ReturnType<typeof vi.fn> };
    messageStore.getInbox = vi.fn().mockResolvedValue([]);
    const configStore = createMockStore({
      getAgent: vi.fn().mockResolvedValue({ id: "agent-1", state: "idle", runtimeConfig: { messageResponseMode: "on-heartbeat" } }),
    });
    const monitor = new HeartbeatMonitor({ store: createMockStore(), agentStore: configStore, messageStore });
    fixture = { monitor } as Fixture;
    const execute = vi.spyOn(monitor, "executeHeartbeat").mockResolvedValue({ id: "run-1" } as AgentHeartbeatRun);
    monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    const message = createMessage({ id: "hook-mail", toId: "agent-1", toType: "agent" });
    hook?.(message);
    hook?.(message);
    await vi.advanceTimersByTimeAsync(50);

    expect(countLogLines("outcome=on-heartbeat")).toBe(1);
    expect(execute).not.toHaveBeenCalled();
  });
});

/*
FNXC:MailboxWakeDisposition 2026-12-08-12:30 (RUFU-785):
The durable wake-disposition layer. Every test here runs on the row-owning fixture: the store owns
the rows, `getInbox` honours the `wakeDeferredInput` exclusion exactly as both real backends do,
and `recordWakeDisposition` mutates the served rows in place — so query-level convergence, the
transition re-decision, and the bounded probe are all observable end to end, not inferred from a
filter-ignoring fake.
*/
describe("durable wake disposition (RUFU-785)", () => {
  it("converges the candidate set at the query, so a pass costs what it decides", async () => {
    /*
    The measured production shape this repairs: every 1 s pass re-served the permanent unread set
    and re-decided it, because the memo is process-local and the query had no exclusion key.
    Post-change the first pass decides and stamps each row; every later pass is excluded at the
    query and costs zero rows, zero lines, and zero stamps.
    */
    rowFixture = createRowFixture([
      createMessage({ id: "mail-1", toId: "agent-1", toType: "agent" }),
      createMessage({ id: "mail-2", toId: "agent-1", toType: "agent" }),
      createMessage({ id: "mail-3", toId: "agent-1", toType: "agent" }),
    ]);
    rowFixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    // The first pass decides each row once and stamps it durably.
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(3);
    expect(rowFixture.messageStore.recordWakeDisposition).toHaveBeenCalledTimes(3);
    for (const row of rowFixture.messageStore.allMessages()) {
      expect(row.metadata?.wakeDisposition?.decisionInput).toBe("on-heartbeat");
      expect(row.metadata?.wakeDisposition?.outcome).toBe("deferred-on-heartbeat");
      expect(row.metadata?.wakeDisposition?.agentId).toBe("agent-1");
    }

    // Every later pass is excluded at the query: zero rows served, zero lines, zero stamps.
    await reconcile(rowFixture.monitor);
    await reconcile(rowFixture.monitor);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(3);
    expect(rowFixture.messageStore.recordWakeDisposition).toHaveBeenCalledTimes(3);
    // The exclusion key is the fingerprint itself, handed to every inbox query.
    const calls = vi.mocked(rowFixture.messageStore.getInbox).mock.calls;
    expect(calls.some(([, , filter]) => (filter as { wakeDeferredInput?: string } | undefined)?.wakeDeferredInput === "on-heartbeat")).toBe(true);
    // Deferring is not waking.
    expect(rowFixture.execute).not.toHaveBeenCalled();
  });

  it("removes the per-message cap emission: over-cap rows stamp durably and go quiet", async () => {
    /*
    258 unread rows against the 256-id memo cap. Pre-change this shape emitted
    `outcome=deferral-cap-reached` per over-cap row per pass, forever. Post-change the cap is a
    memory bound only: the over-cap rows are durably stamped (which is the record) and emit
    nothing per message, and the following passes are excluded at the query.
    */
    const rows = Array.from({ length: 258 }, (_, index) =>
      createMessage({ id: `mail-${String(index).padStart(3, "0")}`, toId: "agent-1", toType: "agent" }));
    rowFixture = createRowFixture(rows, { ignoreLimit: true });
    rowFixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    // The memo records its 256-id bound once; the two over-cap rows stamp durably and emit nothing.
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(256);
    expect(rowFixture.countLogLines("deferral-cap-reached")).toBe(0);
    expect(rowFixture.countLogLines("durable-write-unavailable")).toBe(0);
    for (const row of rowFixture.messageStore.allMessages()) {
      expect(row.metadata?.wakeDisposition?.decisionInput).toBe("on-heartbeat");
    }

    // The fully-stamped set is excluded at the query: the next passes cost zero rows and zero lines.
    await reconcile(rowFixture.monitor);
    await reconcile(rowFixture.monitor);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(256);
  });

  it("re-decides a row whose fingerprint changed, once, and marks the transition", async () => {
    /*
    A mode edit changes the fingerprint. The durable stamp recorded under the OLD fingerprint must
    not swallow the new verdict: the exclusion is keyed to the fingerprint the row was decided
    under, so the next pass serves the row, the memo discards the stale episode, and the
    re-decision emits exactly one line carrying ` transition=true`. The re-stamp lands under the
    new fingerprint and the row goes quiet again.
    */
    rowFixture = createRowFixture([createMessage({ id: "mail-1", toId: "agent-1", toType: "agent" })]);
    rowFixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(1);
    expect(rowFixture.messageStore.allMessages()[0].metadata?.wakeDisposition?.decisionInput).toBe("on-heartbeat");

    // A persisted config edit: the fingerprint moves to "unset" (no messageResponseMode).
    rowFixture.setMode(undefined);
    await reconcile(rowFixture.monitor);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(2);
    expect(rowFixture.countLogLines(" transition=true")).toBe(1);
    // The re-stamp landed under the new fingerprint, so the row is excluded again.
    expect(rowFixture.messageStore.allMessages()[0].metadata?.wakeDisposition?.decisionInput).toBe("unset");

    await reconcile(rowFixture.monitor);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(2);
  });

  it("never re-decides a durably decided row beside a forced wake", async () => {
    /*
    The convergence contract in one shape: a row decided under the current fingerprint is excluded
    at the query, so a pass that serves only a forced user wake produces zero deferral lines and
    exactly one scheduled wake. The decided row keeps its stamp untouched.
    */
    const stamped = createMessage({
      id: "mail-1",
      toId: "agent-1",
      toType: "agent",
      metadata: {
        wakeDisposition: {
          outcome: "deferred-on-heartbeat",
          agentId: "agent-1",
          decisionInput: "on-heartbeat",
          mode: "on-heartbeat",
          at: "2026-12-08T00:00:00.000Z",
        },
      },
    });
    const older = createMessage({
      id: "mail-0",
      toId: "agent-1",
      toType: "agent",
      createdAt: "2026-12-07T00:00:00.000Z",
      metadata: { wakeRecipient: true },
    });
    rowFixture = createRowFixture([stamped, older]);
    rowFixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    // The decided row is excluded at the query; only the forced wake is served.
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(0);
    expect(rowFixture.countLogLines("outcome=scheduled forced=true")).toBe(1);
    expect(rowFixture.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "agent-1",
        triggerDetail: "wake-on-message-forced",
        wakeMessage: expect.objectContaining({ messageId: "mail-0", forced: true }),
      }),
    );
    // The decided row keeps its stamp untouched.
    expect(rowFixture.messageStore.allMessages().find((row) => row.id === "mail-1")?.metadata?.wakeDisposition?.decisionInput).toBe("on-heartbeat");
  });

  it("keeps an undrainable backlog visible with a bounded probe, exempt for immediate recipients", async () => {
    /*
    The durable exclusion makes a fully-decided backlog invisible to the sweep. The bounded probe
    is the one observation that keeps it visible: at most one `outcome=deferred-backlog unread=N`
    line per minute per recipient, only when the mailbox still reports unread mail, and never for
    an `immediate` recipient — whose unread mail is a missed wake (retryable), not a deferred
    backlog. The probe is duck-typed and throw-swallowing: a store without `getMailbox` gets no
    probe, and a throwing mailbox read can never fail the pass.
    */
    const getMailbox = vi.fn().mockResolvedValue({ unreadCount: 1 });
    const messageStore = {
      setMessageToAgentHook: vi.fn(),
      getInbox: vi.fn().mockResolvedValue([]),
      getMailbox,
    } as unknown as MessageStore;
    const agent = { id: "agent-1", state: "idle", runtimeConfig: { messageResponseMode: "on-heartbeat" } } as unknown as Agent;
    const configStore = createMockStore({
      listAgents: vi.fn().mockResolvedValue([agent]),
      getAgent: vi.fn().mockImplementation(async () => agent),
    });
    const monitor = new HeartbeatMonitor({ store: createMockStore(), agentStore: configStore, messageStore });
    rowFixture = { monitor } as RowFixture;
    const backoff = () => (monitor as unknown as { mailboxWakeBacklogProbes: Map<string, number> }).mailboxWakeBacklogProbes;
    monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    // First empty page with unread mail in the mailbox: one bounded probe line.
    expect(countLogLines("outcome=deferred-backlog unread=1")).toBe(1);

    // Throttled: an immediate second pass reads nothing.
    await reconcile(monitor);
    expect(countLogLines("outcome=deferred-backlog unread=1")).toBe(1);

    // Past the minute bound: the probe fires again.
    backoff().set("agent-1", Date.now() - 61_000);
    await reconcile(monitor);
    expect(countLogLines("outcome=deferred-backlog unread=1")).toBe(2);

    // A mailbox that reports nothing unread produces no line.
    getMailbox.mockResolvedValue({ unreadCount: 0 });
    backoff().set("agent-1", Date.now() - 61_000);
    await reconcile(monitor);
    expect(countLogLines("outcome=deferred-backlog unread=")).toBe(2);

    // An `immediate` recipient is exempt: its unread mail is a missed wake, not a deferred backlog.
    getMailbox.mockResolvedValue({ unreadCount: 1 });
    agent.runtimeConfig = { messageResponseMode: "immediate" };
    backoff().set("agent-1", Date.now() - 61_000);
    await reconcile(monitor);
    expect(countLogLines("outcome=deferred-backlog unread=")).toBe(2);
  });

  it("never durably stamps a recipient-missing row", async () => {
    /*
    A recipient id that resolves on no read today may be created a minute later. A durable stamp
    would exclude this row from every future candidate set permanently, for a recipient that may
    not exist yet — so the recipient-missing arm never stamps and never remembers. The row stays
    a candidate until a recipient resolves and the ordinary verdicts stamp it.
    */
    const message = createMessage({ id: "ghost-1", toId: "ghost-agent", toType: "agent" });
    let hook: ((message: Message) => void) | undefined;
    const messageStore = createMockMessageStore((h) => { hook = h; }, [message]);
    const configStore = createMockStore({
      listAgents: vi.fn().mockResolvedValue([]),
      getAgent: vi.fn().mockResolvedValue(undefined),
    });
    const monitor = new HeartbeatMonitor({ store: createMockStore(), agentStore: configStore, messageStore });
    rowFixture = { monitor } as RowFixture;
    monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    hook?.(message);
    hook?.(message);
    await vi.advanceTimersByTimeAsync(50);

    // One line per delivery — no memoization, and no durable record anywhere.
    expect(countLogLines("outcome=recipient-missing")).toBe(2);
    expect(message.metadata?.wakeDisposition).toBeUndefined();
    expect(messageStore.allMessages()[0].metadata?.wakeDisposition).toBeUndefined();
    expect(messageStore.recordWakeDisposition).not.toHaveBeenCalled();
  });

  it("falls back to one suppressed line per verdict when the durable write is unavailable", async () => {
    /*
    The over-cap rows are the only rows the memo cannot record. When the durable write is ALSO
    unavailable (it threw), the observation would be lost entirely — so a RepeatSuppressedLog keeps
    one `durable-write-unavailable` line per (recipient, message, verdict) instead of one per pass.
    A clean stamp past the cap emits nothing: the durable record IS the observation.
    */
    const rows = Array.from({ length: 258 }, (_, index) =>
      createMessage({ id: `mail-${String(index).padStart(3, "0")}`, toId: "agent-1", toType: "agent" }));
    rowFixture = createRowFixture(rows, { ignoreLimit: true });
    vi.mocked(rowFixture.messageStore.recordWakeDisposition).mockImplementation(async () => {
      throw new Error("disposition store unavailable");
    });
    rowFixture.monitor.start();
    await vi.advanceTimersByTimeAsync(50);

    // 256 memo lines + 2 fallback lines (the over-cap pair); no cap emission, no silent loss.
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(258);
    expect(rowFixture.countLogLines("durable-write-unavailable")).toBe(2);
    expect(rowFixture.countLogLines("deferral-cap-reached")).toBe(0);

    // The fallback is suppressed per verdict: later passes re-observe the same two rows quietly.
    await reconcile(rowFixture.monitor);
    await reconcile(rowFixture.monitor);
    expect(rowFixture.countLogLines("outcome=on-heartbeat")).toBe(258);
    expect(rowFixture.countLogLines("durable-write-unavailable")).toBe(2);
  });
});
