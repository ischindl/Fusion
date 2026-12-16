import { describe, expect, it, vi } from "vitest";
import {
  LANE_CAPABILITY_DECLINE_CODE,
  buildLaneCapabilityFreezePatch,
  type Agent,
  type Task,
} from "@fusion/core";
import { reconcileLaneCapabilityMisbinds } from "../self-healing/lane-capability-reconciliation.js";
import { SelfHealingManager } from "../self-healing.js";

/*
FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
The sweep `reconcile-lane-capability-misbind` is the sole mutation owner of the lane-capability
repair, and RUFU-879 proved its accounting could swallow a candidate whole: a `todo` card owned by a
`triage`-role lane sat 22+ hours with no rebind, no freeze, no audit row, and no History row, because
every non-absolute `continue` bumped nothing and the `-no-action` row was gated on
`suppressedCandidateCount > 0 && repairedCount === 0`. This file is the mechanical proof that no exit
remains silent: every scanned card either gets repaired, frozen, or exits through a named reason from
the closed `LaneCapabilityDeferReason` set that the aggregate `-no-action` row counts per reason and
names concrete cards for (cap 20).

The fixture shapes (fake task/agent stores, `strandedCard`) deliberately mirror
`self-healing-lane-capability.test.ts`: in-process fakes, no PostgreSQL, the sweep called directly.
The default workflow selection (null) resolves to the builtin default IR, whose declared lifecycle
traits make `triage` the intake lane, `todo` the hold lane, and `in-review` the review lane — the same
vocabulary the sweep's own RUFU-766 review skip reads.
*/

type FakeTask = Partial<Task> & Pick<Task, "id" | "column">;

type FakeStoreOptions = {
  /** Per-card getTask failures: a generic Error exercises `candidate-threw`, a TaskNotFoundError-shaped error exercises `row-vanished`. */
  getTaskFailure?: Record<string, Error>;
  /** Cards whose `assignedAgentId` patch is dropped, simulating a write that does not stick (`rebind-not-stuck`). */
  ignoreAssign?: Set<string>;
  settings?: Record<string, unknown>;
};

function createFakeTaskStore(tasks: FakeTask[], options: FakeStoreOptions = {}) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const auditEvents: Array<{ mutationType: string; metadata?: Record<string, unknown> }> = [];
  const logEntryOnceCalls: Array<{ id: string; input: { action: string; outcome?: string; dedupeKey: string; windowMs: number } }> = [];
  const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
    const task = byId.get(id);
    if (!task) throw new Error("Task not found");
    if (options.ignoreAssign?.has(id)) {
      const { assignedAgentId: _ignored, ...rest } = patch;
      Object.assign(task, rest);
    } else {
      Object.assign(task, patch);
    }
    return task;
  });
  const store = {
    auditEvents,
    logEntryOnceCalls,
    updateTask,
    getSettings: async () => ({ globalPause: false, enginePaused: false, ...options.settings }),
    listTasks: async () => [...byId.values()],
    getTask: async (id: string) => {
      const failure = options.getTaskFailure?.[id];
      if (failure) throw failure;
      return byId.get(id) ?? null;
    },
    getTaskWorkflowSelection: async () => null,
    /*
    FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
    The wrapper-level test drives SelfHealingManager over this fake, and the manager's production
    paths read workflowDefinitionEpoch. Honest neutral value: this test never syncs a workflow
    definition mid-pass (check-merge-fixture-store-surface's prescribed stub).
    */
    workflowDefinitionEpoch: () => 0,
    logEntryOnce: async (id: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
      logEntryOnceCalls.push({ id, input });
      return true;
    },
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: async (entry: { mutationType: string; metadata?: Record<string, unknown> }) => {
      auditEvents.push(entry);
    },
  };
  return store;
}

function createFakeAgentStore(agents: Agent[]) {
  return {
    listAgents: async () => agents.filter((agent) => !agent.ephemeral),
    getAgent: async (id: string) => agents.find((agent) => agent.id === id) ?? null,
  };
}

const plannerLane = {
  id: "planner-lane",
  name: "Planner",
  role: "triage",
  roles: ["triage"],
  state: "idle",
  runtimeConfig: {},
} as unknown as Agent;

const auditOnlyLane = {
  id: "audit-lane",
  name: "Audit Lane",
  role: "reviewer",
  roles: ["reviewer"],
  state: "idle",
  runtimeConfig: {},
} as unknown as Agent;

const autoExecutorLane = {
  id: "auto-exec",
  name: "Auto Executor",
  role: "executor",
  roles: ["executor"],
  state: "idle",
  runtimeConfig: {},
} as unknown as Agent;

const explicitExecutorLane = {
  id: "explicit-exec",
  name: "Explicit Executor",
  role: "executor",
  roles: ["executor"],
  state: "idle",
  runtimeConfig: { assignmentPolicy: "explicit-only" },
} as unknown as Agent;

function strandedCard(overrides: FakeTask = {}): FakeTask {
  return {
    id: "FN-T1",
    column: "todo",
    status: null,
    assignedAgentId: auditOnlyLane.id,
    paused: false,
    userPaused: false,
    pausedByAgentId: null,
    deletedAt: null,
    branch: "fusion/fn-t1",
    worktree: "/wt/fn-t1",
    sessionFile: "/wt/fn-t1/session.jsonl",
    currentStep: 2,
    ...overrides,
  };
}

const neverLive = () => false;

function noActionRow(store: ReturnType<typeof createFakeTaskStore>) {
  const rows = store.auditEvents.filter(
    (entry) => entry.mutationType === "task:reconcile-lane-capability-misbind-no-action",
  );
  expect(rows).toHaveLength(1);
  return rows[0]!.metadata as Record<string, unknown>;
}

describe("RUFU-879 symptom leg: the planner-owned todo card never leaves the sweep without a record", () => {
  /*
  FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
  The exact RUFU-879 shape: lane `todo`, owner with role `triage` only, no pause fields, no freeze, no
  workflow selection (the selection read returns undefined and the resolvers fall back to the default
  IR internally — measured: `resolveTaskImplementationColumns` does NOT throw for this shape), and an
  auto-eligible executor lane present. Pre-fix measurement, recorded for the commit: the sweep did NOT
  exit silently through a `continue` — it took the REBIND path and silently moved the card away from
  its planner (the plan's predicted `catch`/`continue` swallow-point did not materialize in this tree;
  the production 22h silence is attributed to the uncounted prescreen live-session skip family, which
  is now counted under `live-session`). Post-fix truth asserted here: the planning-lane exemption holds
  the card with the planner, and the pass names it — one `-no-action` row whose `candidateIds` carry
  this card and whose `deferredBy["planning-lane-owned"]` is 1. Either way the card cannot pass
  through the sweep without a record.
  */
  it("exempts a planner-owned todo card and names it in the no-action row", async () => {
    const card = strandedCard({ id: "RUFU-879", assignedAgentId: plannerLane.id });
    const store = createFakeTaskStore([card]);
    const agentStore = createFakeAgentStore([plannerLane, auditOnlyLane, autoExecutorLane]);

    const count = await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    expect(count).toBe(0);
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(card.assignedAgentId).toBe("planner-lane");
    expect(card.paused).toBe(false);
    expect(card.externalBlock).toBeUndefined();
    const metadata = noActionRow(store);
    expect(metadata).toEqual(expect.objectContaining({
      outcome: "suppressed",
      scannedCount: 1,
      repairedCount: 0,
      frozenCount: 0,
      candidateIds: ["RUFU-879"],
    }));
    expect((metadata.deferredBy as Record<string, number>)["planning-lane-owned"]).toBe(1);
  });

  it("still rebinds an in-progress card whose owner lacks executor/engineer (implementation lane, no exemption)", async () => {
    const card = strandedCard({ id: "IMPL-1", column: "in-progress", assignedAgentId: auditOnlyLane.id });
    const store = createFakeTaskStore([card]);
    const agentStore = createFakeAgentStore([auditOnlyLane, autoExecutorLane]);

    const count = await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    expect(count).toBe(1);
    expect(store.updateTask).toHaveBeenCalledWith("IMPL-1", { assignedAgentId: "auto-exec" });
    expect(card.assignedAgentId).toBe("auto-exec");
  });

  it("keeps a reviewer-only owner in a planning lane a candidate — nobody can plan that card (rescue preserved)", async () => {
    const card = strandedCard({ id: "PLAN-RES-QUE", column: "todo", assignedAgentId: auditOnlyLane.id });
    const store = createFakeTaskStore([card]);
    const agentStore = createFakeAgentStore([auditOnlyLane, autoExecutorLane]);

    const count = await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    expect(count).toBe(1);
    expect(store.updateTask).toHaveBeenCalledWith("PLAN-RES-QUE", { assignedAgentId: "auto-exec" });
  });
});

describe("lane-capability sweep exit matrix: every exit is counted and named", () => {
  /*
  FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
  One card per closed reason, in a single pass. The aggregate assertions are the mechanical proof the
  plan demands: the per-reason counts sum to `scannedCount`, `unclassified` never appears (the
  defensive remainder must stay 0), and the row names every card. If a future silent exit is added,
  some card in this matrix loses its reason and the sum assertion breaks — a test breaks, not a card.
  */
  it("counts every exit reason, sums to scannedCount, and never reaches unclassified", async () => {
    const frozenCard = strandedCard({ id: "MX-FROZEN", assignedAgentId: auditOnlyLane.id });
    // The sweep's freeze writes paused:true alongside the block; the prescreen pause check runs BEFORE
    // the freeze check, so the already-frozen branch is only reachable for a card carrying the block
    // without the pause mirror (e.g. an unpause that did not clear the block). Seed that shape.
    Object.assign(frozenCard, buildLaneCapabilityFreezePatch(frozenCard, auditOnlyLane), { paused: false });
    const cards: FakeTask[] = [
      strandedCard({ id: "MX-DELETED", deletedAt: "2026-12-01T00:00:00.000Z" }), // row-vanished
      strandedCard({ id: "MX-UNOWNED", assignedAgentId: null }), // owner-unbound
      strandedCard({ id: "MX-PAUSED", paused: true, pausedReason: "agent-paused" }), // absolute-suppression
      frozenCard, // already-frozen
      strandedCard({ id: "MX-LIVE" }), // live-session (isTaskLive true for this id only)
      strandedCard({ id: "MX-REVIEW", column: "in-review" }), // review-lane-owned
      strandedCard({ id: "MX-DANGLING", assignedAgentId: "ghost-lane" }), // dangling-owner
      strandedCard({ id: "MX-ELIGIBLE", column: "in-progress", assignedAgentId: explicitExecutorLane.id }), // owner-eligible
      strandedCard({ id: "MX-PLANNER", assignedAgentId: plannerLane.id }), // planning-lane-owned
      strandedCard({ id: "MX-THREW", assignedAgentId: auditOnlyLane.id }), // candidate-threw
      strandedCard({ id: "MX-GONE", assignedAgentId: auditOnlyLane.id }), // row-vanished (catch arm)
      strandedCard({ id: "MX-STUCK", column: "in-progress", assignedAgentId: auditOnlyLane.id }), // rebind-not-stuck
    ];
    const store = createFakeTaskStore(cards, {
      getTaskFailure: {
        "MX-THREW": new Error("synthetic seam failure"),
        "MX-GONE": Object.assign(new Error("gone"), { name: "TaskNotFoundError" }),
      },
      ignoreAssign: new Set(["MX-STUCK"]),
    });
    const agentStore = createFakeAgentStore([plannerLane, auditOnlyLane, autoExecutorLane, explicitExecutorLane]);
    const liveIds = new Set(["MX-LIVE"]);

    const count = await reconcileLaneCapabilityMisbinds(
      store as never,
      agentStore as never,
      (task) => liveIds.has(task.id),
    );

    expect(count).toBe(0); // every card deferred; nothing repaired or frozen
    const metadata = noActionRow(store);
    expect(metadata.outcome).toBe("suppressed");
    expect(metadata.scannedCount).toBe(cards.length);
    expect(metadata.repairedCount).toBe(0);
    expect(metadata.frozenCount).toBe(0);
    const deferredBy = metadata.deferredBy as Record<string, number>;
    expect(deferredBy).not.toHaveProperty("unclassified");
    const sum = Object.values(deferredBy).reduce((acc, value) => acc + value, 0);
    expect(sum).toBe(cards.length);
    expect(deferredBy).toEqual({
      "row-vanished": 2, // MX-DELETED prescreen + MX-GONE catch arm
      "owner-unbound": 1,
      "absolute-suppression": 1,
      "already-frozen": 1,
      "live-session": 1,
      "review-lane-owned": 1,
      "dangling-owner": 1,
      "owner-eligible": 1,
      "planning-lane-owned": 1,
      "candidate-threw": 1,
      "rebind-not-stuck": 1,
    });
    const candidateIds = metadata.candidateIds as string[];
    expect(candidateIds).toHaveLength(cards.length);
    for (const card of cards) expect(candidateIds).toContain(card.id);
    // The defect classes narrate on the card, deduped — not only a log.warn.
    const dedupeKeys = store.logEntryOnceCalls.map((call) => call.input.dedupeKey);
    expect(dedupeKeys).toContain("lane-capability-reconcile-deferred:MX-THREW:candidate-threw");
    expect(dedupeKeys).toContain("lane-capability-reconcile-deferred:MX-STUCK:rebind-not-stuck");
    // Absolute-suppression family stays countable through the legacy suppressedCount key: the pause
    // prescreen, the live-session prescreen, and the freeze prescreen all belong to that family.
    expect(metadata.suppressedCount).toBe(3);
  });

  it("names an empty batch when the board holds no scan rows at all", async () => {
    const store = createFakeTaskStore([]);
    const agentStore = createFakeAgentStore([autoExecutorLane]);

    const count = await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    expect(count).toBe(0);
    expect(store.auditEvents).toHaveLength(0); // scannedCount === 0 emits nothing
  });

  it("caps candidateIds at 20 while deferredBy keeps counting beyond the cap", async () => {
    const cards: FakeTask[] = Array.from({ length: 25 }, (_, index) =>
      strandedCard({ id: `CAP-${index}`, assignedAgentId: null }),
    );
    const store = createFakeTaskStore(cards);
    const agentStore = createFakeAgentStore([autoExecutorLane]);

    await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    const metadata = noActionRow(store);
    expect(metadata.scannedCount).toBe(25);
    const candidateIds = metadata.candidateIds as string[];
    expect(candidateIds).toHaveLength(20);
    expect((metadata.deferredBy as Record<string, number>)["owner-unbound"]).toBe(25);
    expect(metadata.deferredCount).toBe(25);
  });

  it("emits no no-action row when the pass repaired something (the repair is the record)", async () => {
    const card = strandedCard({ id: "REPAIRED-1", assignedAgentId: auditOnlyLane.id });
    const store = createFakeTaskStore([card]);
    const agentStore = createFakeAgentStore([auditOnlyLane, autoExecutorLane]);

    const count = await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    expect(count).toBe(1);
    expect(store.auditEvents.filter((entry) => entry.mutationType === "task:reconcile-lane-capability-misbind-no-action")).toHaveLength(0);
  });

  it("freezes count separately but the returned number still counts every changed card", async () => {
    const card = strandedCard({ id: "FROZEN-PASS", assignedAgentId: auditOnlyLane.id });
    const store = createFakeTaskStore([card]);
    const agentStore = createFakeAgentStore([auditOnlyLane]); // no eligible lane at all

    const count = await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    expect(count).toBe(1); // repairedCount + frozenCount — the Promise<number> contract is unchanged
    expect(card.paused).toBe(true);
    expect(card.externalBlock?.code).toBe(LANE_CAPABILITY_DECLINE_CODE);
    expect(store.auditEvents.map((entry) => entry.mutationType)).toContain("task:reconcile-lane-capability-decline-frozen");
  });

  it("counts a whole-sweep pause bail as operator state: no row, no writes", async () => {
    const card = strandedCard({ id: "PAUSE-BAIL" });
    const store = createFakeTaskStore([card], { settings: { enginePaused: true } });
    const agentStore = createFakeAgentStore([auditOnlyLane, autoExecutorLane]);

    const count = await reconcileLaneCapabilityMisbinds(store as never, agentStore as never, neverLive);

    expect(count).toBe(0);
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.auditEvents).toHaveLength(0);
  });

  /*
  FNXC:LaneCapabilityAccounting 2026-12-16-09:26 (RUFU-989):
  Step 4: the wrapper's whole-sweep `!agentStore` bail must not leave silently — one named row per
  process, and the second call in the same process emits nothing (the process-local bound, the
  review-dispatch-sweep.ts precedent). The pause bail above stays row-free: an absent row means
  "paused or never ran", this row means "ran with no agentStore".
  */
  it("names the whole-sweep !agentStore bail once per process", async () => {
    const card = strandedCard({ id: "BAIL-1" });
    const store = createFakeTaskStore([card]);
    const manager = new SelfHealingManager(store as never, { rootDir: "." } as never);

    expect(await manager.reconcileLaneCapabilityMisbinds()).toBe(0);
    expect(await manager.reconcileLaneCapabilityMisbinds()).toBe(0);

    const rows = store.auditEvents.filter(
      (entry) => entry.mutationType === "task:reconcile-lane-capability-misbind-no-action",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.metadata).toEqual(expect.objectContaining({
      outcome: "suppressed",
      scannedCount: 0,
      deferredBy: { "agent-store-unavailable": 0 },
    }));
    expect(store.updateTask).not.toHaveBeenCalled();
  });
});