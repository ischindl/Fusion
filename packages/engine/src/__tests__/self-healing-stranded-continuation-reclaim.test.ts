import { describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore, WorkflowWorkItem } from "@fusion/core";

const { recordRunAuditEventMock, resolveTaskLifecycleColumnsMock, resolveProjectColumnsForRolesMock, resolveWorkflowIrForTaskMock } = vi.hoisted(() => ({
  recordRunAuditEventMock: vi.fn(async () => undefined),
  resolveTaskLifecycleColumnsMock: vi.fn(),
  resolveProjectColumnsForRolesMock: vi.fn(async () => new Set(["in-review"])),
  resolveWorkflowIrForTaskMock: vi.fn(async () => ({
    version: "v2",
    columns: [{ id: "in-review", traits: ["review"] }, { id: "todo", traits: ["wip"] }],
    nodes: [{ id: "implementation", kind: "foreach", config: { source: "task-steps", template: { nodes: [{ id: "step-execute", kind: "prompt", config: { seam: "step-execute" } }], edges: [] } } }],
    edges: [],
  })),
}));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveTaskLifecycleColumns: resolveTaskLifecycleColumnsMock,
  resolveProjectColumnsForRoles: resolveProjectColumnsForRolesMock,
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
  resolveColumnFlags: (column: { id: string }) => column.id === "todo" ? ({ countsTowardWip: true }) : ({ mergeBlocker: true }),
  resolveContainedBackwardTargetForTask: vi.fn(async () => "todo"),
}));
vi.mock("../util/run-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/run-audit.js")>()),
  createRunAuditor: vi.fn(() => ({ database: recordRunAuditEventMock })),
}));

import { SelfHealingManager, type SelfHealingOptions } from "../self-healing.js";
import { evaluateStrandedContinuationReclaim, strandedHoldConditionKey, strandedReclaimEpisodeWrite } from "../workflows/stranded-continuation-reclaim.js";
import { STRANDED_CONTINUATION_RECLAIM_METADATA_KEY, TaskNotFoundError } from "@fusion/core";
import { PLANNING_CLAIM_LIVENESS_BOUND_MS, registerPlanningLivenessProbe } from "../agents/planning-liveness.js";
import { TriageProcessor } from "../triage.js";

/*
FNXC:StrandedContinuationReclaim 2026-08-11-09:12:
The observed incident: the scheduler's due-poll takes only `runnable`/`retrying`, so a continuation that
stops in `running` or `held` is never re-examined by anything. Nine live cards on the Fusion board were
stranded that way — seven `running` behind leases whose process exited ~9h earlier (NULL `leaseExpiresAt`,
so they never aged out) and two `held` with a NULL `blockedReason` for 46h (the claim predicate only
re-takes `workflow-principal-%`/`workflow-named-principal-%`/`workflow-role-pool-%` holds). A further 33
rows in active states belonged to tasks that were archived AND soft-deleted, the oldest a month prior:
the FK cascade only fires on a hard delete.

Surface enumeration — the invariant is asserted across every state the wedge can wear, not just the
reported one: `running` with a NULL lease, `running` with an EXPIRED lease, `held` with a NULL reason,
a retired task's row in each active state, and the negative cases (live session, unexpired lease,
operator pause, manual-hold kind, engine pause, too-fresh).

FNXC:StrandedContinuationReclaim 2026-09-22-14:21 (RUFU-263):
This file used to enumerate `held` with a principal-routing reason as a RE-QUEUE surface. That contract is
deliberately retired: the store's own claim predicate re-takes `workflow-principal-%`,
`workflow-named-principal-%`, and `workflow-role-pool-%` holds, so re-queueing them was not recovery — it
was the ~700-rows-a-day churn this change removes, and the re-queue also erased the reason that tells the
owning seam what it is waiting for. The row now stays put; see
`stranded-continuation-owner-routing.test.ts` for the owner-routing invariant across every family.
*/

const stale = (ms: number) => new Date(Date.now() - ms).toISOString();
const GRACE_EXCEEDED = 20 * 60_000;

function item(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "wi-1", runId: "run-1", taskId: "FN-8932", nodeId: "plan-review", kind: "task",
    state: "running", attempt: 0, retryAfter: null,
    leaseOwner: "executor:FN-8932", leaseExpiresAt: null, lastError: null, blockedReason: null,
    createdAt: stale(GRACE_EXCEEDED), updatedAt: stale(GRACE_EXCEEDED),
    ...overrides,
  } as unknown as WorkflowWorkItem;
}

function harness(
  items: WorkflowWorkItem[] = [item()],
  taskOverrides: Partial<Task> = {},
  settings: Partial<Settings> = {},
  managerOptions: Partial<SelfHealingOptions> = {},
) {
  const task = {
    id: "FN-8932", title: "Memory layer 4a", description: "", column: "todo",
    dependencies: [], steps: [], currentStep: 0, log: [],
    createdAt: stale(GRACE_EXCEEDED), updatedAt: stale(GRACE_EXCEEDED),
    ...taskOverrides,
  } as unknown as Task;
  const transitions: Array<{ id: string; state: string; patch: Record<string, unknown> }> = [];
  const logged: string[] = [];
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false, ...settings } as Settings)),
    listDueWorkflowWorkItems: vi.fn(async () => items),
    listTasks: vi.fn(async () => [task]),
    getTask: vi.fn(async (id: string) => {
      if (id === task.id) return task;
      /*
      FNXC:StrandedContinuationReclaim 2026-12-07-19:18 (RUFU-776): the production reader THROWS
      TaskNotFoundError for an id it cannot resolve; answering `undefined` here would let the sweep's
      task-missing branch pass tests it never passes in production.
      */
      throw new TaskNotFoundError(id);
    }),
    updateTaskAtomic: vi.fn(async (_id: string, updater: (live: Task) => Partial<Task> | null) => {
      const patch = updater(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask: vi.fn(async (_id: string, column: string) => Object.assign(task, { column })),
    moveTaskIf: vi.fn(async (_id: string, column: string, predicate: (current: Task) => boolean) => predicate(task) ? Object.assign(task, { column }) && { moved: true } : { moved: false }),
    replaceActiveTaskWorkflowContinuation: vi.fn(async () => undefined),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    recordRunAuditEvent: recordRunAuditEventMock,
    transitionWorkflowWorkItem: vi.fn(async (id: string, state: string, patch: Record<string, unknown>) => {
      transitions.push({ id, state, patch });
      return { ...items.find((entry) => entry.id === id)!, state };
    }),
    logEntry: vi.fn(async (_id: string, message: string) => { logged.push(message); }),
    getRootDir: vi.fn(() => "/repo"),
    getTasksDir: vi.fn(() => ""),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore;
  resolveTaskLifecycleColumnsMock.mockResolvedValue({ complete: "done" });
  return {
    task,
    store,
    transitions,
    logged,
    manager: new SelfHealingManager(store, { rootDir: "/repo", ...managerOptions }),
  };
}

describe("reconcileStrandedWorkflowContinuations", () => {
  it("re-queues a running continuation whose lease has no owner left", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, transitions, logged } = harness();

    await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(1);

    expect(transitions).toEqual([{
      id: "wi-1",
      state: "runnable",
      // Clearing BOTH is what makes the row claimable: a stale leaseOwner reads as owned, and a
      // surviving blockedReason keeps the claim predicate out.
      patch: expect.objectContaining({ leaseOwner: null, leaseExpiresAt: null, blockedReason: null, expectedState: "running" }),
    }]);
    expect(logged.join(" ")).toContain("re-queued");
    expect(recordRunAuditEventMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "workflowWorkItem:reconcile-stranded-requeued",
      metadata: expect.objectContaining({ taskId: "FN-8932", priorState: "running", reason: "dead-lease" }),
    }));
  });

  /* Every stranded shape observed in the incident, plus the expired-lease variant. */
  it("re-queues each stranded shape a dispatcher would never re-poll", async () => {
    for (const [label, overrides] of [
      ["running, null lease expiry", { state: "running", leaseExpiresAt: null }],
      ["running, expired lease", { state: "running", leaseExpiresAt: stale(GRACE_EXCEEDED) }],
      ["held, null blocked reason", { state: "held", leaseOwner: null, blockedReason: null }],
    ] as Array<[string, Partial<WorkflowWorkItem>]>) {
      const { manager, transitions } = harness([item(overrides)]);
      await expect(manager.reconcileStrandedWorkflowContinuations(), label).resolves.toBe(1);
      expect(transitions[0]?.state, label).toBe("runnable");
    }
  });

  /*
  FNXC:StrandedContinuationReclaim 2026-09-22-14:21 (RUFU-263):
  RUFU-208 sat in this shape for days: a `plan-review` hold carrying a reason the scheduler's claim
  predicate can re-take on its own. The sweep used to re-queue it every ~15-minute pass, which erased the
  reason and re-wrote the card history; the owner here is `acquireWorkflowWorkItemLease` / FN-8923's
  planning sweep, so a pass must now leave the row, its reason, the card history, and the event store
  untouched. The same test's `held, null blocked reason` case above proves the suppression is the reason
  string's doing and not the `held` state.
  */
  it("leaves a hold the scheduler's own claim predicate can re-take exactly as it found it", async () => {
    recordRunAuditEventMock.mockClear();
    const { manager, transitions, logged } = harness([item({
      state: "held", leaseOwner: null, blockedReason: "workflow-principal-role-pool-exhausted:executor",
    })]);

    await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(0);

    expect(transitions).toEqual([]);
    expect(logged).toEqual([]);
    expect(recordRunAuditEventMock).not.toHaveBeenCalled();
  });

  it("retires rows whose task can never run them again", async () => {
    for (const taskOverrides of [
      { column: "archived", deletedAt: stale(1) },
      { column: "done" },
    ] as Array<Partial<Task>>) {
      for (const state of ["running", "held", "runnable", "retrying"] as const) {
        const { manager, transitions } = harness([item({ state })], taskOverrides);
        await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(1);
        expect(transitions[0]?.state).toBe("cancelled");
      }
    }
  });

  it("does not treat default column ids as terminal for a custom workflow", async () => {
    const { manager, transitions } = harness([item()], { column: "done" });
    resolveTaskLifecycleColumnsMock.mockResolvedValue({ complete: "shipped" });

    await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(1);
    expect(transitions[0]?.state).toBe("runnable");
  });

  it("retires a row whose task no longer resolves at all", async () => {
    const { manager, transitions } = harness([item({ taskId: "FN-DELETED" })]);
    await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(1);
    expect(transitions[0]?.state).toBe("cancelled");
  });

  /*
  The false positive that would be worse than the bug: re-queueing a row a live session still owns
  double-dispatches the task. Each guard is asserted separately so none can be dropped silently.
  */
  it("never touches a row that is live, owned, paused, operator-held, or too fresh", async () => {
    const cases: Array<[string, Parameters<typeof harness>]> = [
      ["unexpired lease", [[item({ leaseExpiresAt: new Date(Date.now() + 600_000).toISOString() })], {}, {}]],
      ["too fresh", [[item({ updatedAt: new Date().toISOString() })], {}, {}]],
      ["manual-hold kind", [[item({ state: "held", kind: "manual-hold" })], {}, {}]],
      ["operator paused", [[item()], { userPaused: true } as Partial<Task>, {}]],
      ["task paused", [[item()], { paused: true } as Partial<Task>, {}]],
      ["engine paused", [[item()], {}, { enginePaused: true }]],
      ["global pause", [[item()], {}, { globalPause: true }]],
      ["scheduler-owned runnable", [[item({ state: "runnable", leaseOwner: null })], {}, {}]],
    ];
    for (const [label, args] of cases) {
      const { manager, transitions } = harness(...args);
      await expect(manager.reconcileStrandedWorkflowContinuations(), label).resolves.toBe(0);
      expect(transitions, label).toEqual([]);
    }
  });

  /*
  The write is compare-and-set fenced on the state the scan observed. A dispatcher that legitimately
  claimed the row in between must win, and the sweep must not count or log a repair it did not make.
  */
  it("does not count a repair when the compare-and-set loses to a real claim", async () => {
    const { manager, store, logged } = harness();
    (store.transitionWorkflowWorkItem as ReturnType<typeof vi.fn>).mockResolvedValue({ ...item(), state: "running" });
    await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(0);
    expect(logged).toEqual([]);
  });
});

describe("evaluateStrandedContinuationReclaim", () => {
  const base = {
    item: { state: "running", kind: "task", taskId: "FN-8932", nodeId: "plan-review", retryAfter: null, leaseExpiresAt: null, blockedReason: null },
    taskTerminal: false, taskMissing: false, taskPaused: false,
    live: false, enginePaused: false, stalenessMs: GRACE_EXCEEDED, graceMs: 600_000, now: Date.now(),
  } as Parameters<typeof evaluateStrandedContinuationReclaim>[0];

  it("orders engine pause above every other disposition", () => {
    // Even a retirable row waits: a paused engine must make no autonomous writes at all.
    expect(evaluateStrandedContinuationReclaim({ ...base, enginePaused: true, taskMissing: true }))
      .toEqual({ action: "none", reason: "engine-paused" });
  });

  it("retires a dead task's row regardless of pause or liveness flags", () => {
    // Retirement sits ABOVE the pause/liveness guards on purpose — a deleted task has no operator
    // decision left to respect, and that ordering is why the month-old residue accumulated.
    expect(evaluateStrandedContinuationReclaim({ ...base, taskTerminal: true, taskPaused: true, live: true }))
      .toEqual({ action: "retire", reason: "task-terminal" });
  });

  it("classifies a live planner separately without weakening higher-priority guards", () => {
    expect(evaluateStrandedContinuationReclaim({ ...base, planningLive: true }))
      .toEqual({ action: "none", reason: "live-planning" });
    expect(evaluateStrandedContinuationReclaim({ ...base, planningLive: true, taskTerminal: true }))
      .toEqual({ action: "retire", reason: "task-terminal" });
    expect(evaluateStrandedContinuationReclaim({ ...base, planningLive: true, taskMissing: true }))
      .toEqual({ action: "retire", reason: "task-missing" });
    expect(evaluateStrandedContinuationReclaim({ ...base, planningLive: true, enginePaused: true }))
      .toEqual({ action: "none", reason: "engine-paused" });
    expect(evaluateStrandedContinuationReclaim({ ...base, planningLive: true, taskPaused: true }))
      .toEqual({ action: "none", reason: "operator-paused" });
  });

  it("preserves dead-lease recovery when no planner is live", () => {
    expect(evaluateStrandedContinuationReclaim({ ...base, planningLive: false }))
      .toEqual({ action: "requeue", reason: "dead-lease", announceRecovery: true });
    expect(evaluateStrandedContinuationReclaim(base))
      .toEqual({ action: "requeue", reason: "dead-lease", announceRecovery: true });
  });

  it("treats a future lease expiry as proof of a live claim even past the grace window", () => {
    expect(evaluateStrandedContinuationReclaim({
      ...base,
      item: { ...base.item, leaseExpiresAt: new Date(base.now + 60_000).toISOString() },
      stalenessMs: 24 * 3_600_000,
    })).toEqual({ action: "none", reason: "lease-active" });
  });
});

/*
FNXC:StrandedContinuationReclaim 2026-09-05-23:52:
FN-282 regression (FN-299): once planning stopped acquiring the task worktree it registered no session
path, so a planner still writing PROMPT.md read as a dead lease and its `plan` continuation was
re-queued underneath it — which re-dispatched the plan node and fired Plan Review against a spec that
did not exist yet.
*/
describe("planning liveness protects a live plan continuation", () => {
  it("leaves the incident's null-lease plan continuation alone while its probe is live", async () => {
    const { manager, store, transitions, logged } = harness([
      item({ nodeId: "plan", leaseOwner: "triage:FN-8932", leaseExpiresAt: null }),
    ]);
    const unregister = registerPlanningLivenessProbe((taskId) => taskId === "FN-8932");
    try {
      await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(0);
      expect(transitions).toEqual([]);
      expect(store.transitionWorkflowWorkItem).not.toHaveBeenCalled();
      expect(logged).toEqual([]);
      expect(store.logEntry).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("also honors the self-healing planning-task provider without a registered probe", async () => {
    const { manager, store } = harness(
      [item({ nodeId: "plan", leaseOwner: "triage:FN-8932", leaseExpiresAt: null })],
      {},
      {},
      { getPlanningTaskIds: () => new Set(["FN-8932"]) },
    );

    await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(0);
    expect(store.transitionWorkflowWorkItem).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  /*
  FNXC:PlanningClaimLiveness 2026-11-28-07:05 (RUFU-616 Step 4):
  The provider this sweep is handed is triage's own `getPlanningTaskIds`, and before RUFU-616 that list
  named any card carrying a `finalizing` entry — a name with no runtime handle and no clock behind it, so
  the card shielded its own expired continuation from reclaim for the life of the process and the shield
  was indistinguishable from a planner genuinely finishing its handoff. Both halves are asserted here
  against a REAL processor rather than a hand-built set: inside the handoff bound the row waits, past the
  bound the row is reclaimed. A fixture set could only ever restate whatever the test itself put in it.
  */
  describe("planning shield carried by a real triage handoff claim", () => {
    function triageProcessor(): TriageProcessor {
      const selection = { workflowId: "builtin:coding", stepIds: [] };
      const store = {
        on: vi.fn(), off: vi.fn(),
        getTask: vi.fn(async () => undefined),
        listTasks: vi.fn(async () => []),
        getSettings: vi.fn(async () => ({})),
        getTaskWorkflowSelection: vi.fn(() => selection),
        getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
        getWorkflowDefinition: vi.fn(async () => ({ ir: { version: "v2", nodes: [], edges: [], columns: [] } })),
        logEntry: vi.fn(async () => undefined),
      } as unknown as TaskStore;
      return new TriageProcessor(store, "/repo", {});
    }

    /** Take the handoff claim the way its owner does, then age it the way the clock would. */
    function claimHandoff(processor: TriageProcessor, ageMs: number): void {
      const internals = processor as unknown as {
        markFinalizing: (taskId: string) => void;
        finalizingSince: Map<string, number>;
      };
      internals.markFinalizing("FN-8932");
      internals.finalizingSince.set("FN-8932", Date.now() - ageMs);
    }

    const strandedPlanningRow = () => [item({ nodeId: "plan", leaseOwner: "triage:FN-8932", leaseExpiresAt: null })];

    it("leaves the row alone while the handoff is inside the liveness bound", async () => {
      const processor = triageProcessor();
      try {
        claimHandoff(processor, 60_000);
        const { manager, store } = harness(
          strandedPlanningRow(), {}, {}, { getPlanningTaskIds: () => processor.getPlanningTaskIds() },
        );

        await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(0);
        expect(store.transitionWorkflowWorkItem).not.toHaveBeenCalled();
      } finally {
        processor.stop();
      }
    });

    it("reclaims the row once a handle-less handoff ages past the bound", async () => {
      const processor = triageProcessor();
      try {
        claimHandoff(processor, PLANNING_CLAIM_LIVENESS_BOUND_MS + 60_000);
        const { manager, transitions } = harness(
          strandedPlanningRow(), {}, {}, { getPlanningTaskIds: () => processor.getPlanningTaskIds() },
        );

        await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(1);
        expect(transitions).toEqual([expect.objectContaining({ state: "runnable" })]);
      } finally {
        processor.stop();
      }
    });
  });

  /*
  FNXC:SweepFailureAudit 2026-11-28-07:05 (RUFU-616 Step 4):
  This pass is the ONLY owner that can retire an expired `running` continuation, so when it dies inside
  its own catch the phantom rows keep charging the running-agent cap with nothing challenging them — and
  until RUFU-898's family existed, the abort printed one console line and returned `0`, which on every
  board surface is what a healthy pass with nothing stranded also looks like. That is not a hypothesis
  here: the production board shows this project's `workflowWorkItem:reconcile-stranded-*` rows stopping
  dead at 2026-11-25T10:56Z while 157 aged rows stayed due and other projects kept emitting theirs.
  */
  it("records a pass-level abort instead of returning a silent zero", async () => {
    recordRunAuditEventMock.mockClear();
    const local = harness();
    local.store.getSettings = vi.fn(async () => { throw new Error("settings read exploded"); });

    await expect(local.manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(0);

    const rows = recordRunAuditEventMock.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((row) => row.mutationType === "sweep:pass-failure");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({
      target: "reconcile-stranded-workflow-continuations",
      metadata: {
        sweep: "reconcile-stranded-workflow-continuations",
        outcome: "aborted",
        candidateFailureCount: 0,
      },
    }));
    // A pass spans every row, so naming one card would be a false claim about which one died.
    expect("taskId" in rows[0]!).toBe(false);
    // The console line keeps the message; the row must not carry it.
    expect(JSON.stringify(rows[0])).not.toContain("settings read exploded");
  });

  /*
  FNXC:SweepFailureAudit 2026-11-28-07:40 (RUFU-616 Step 4):
  The row arm is a different state from the pass abort and must be reported separately: the pass is still
  working and exactly one named card is not. Before this the per-row `catch` printed a line and wrote
  nothing, because the verdict row for that row lives further down the SAME try.
  */
  it("records a per-continuation failure and still processes the rows after it", async () => {
    recordRunAuditEventMock.mockClear();
    const deadOne = item({ id: "wi-dead", taskId: "FN-1001", nodeId: "plan" });
    const deadTwo = item({ id: "wi-ok", taskId: "FN-1002", nodeId: "plan" });
    const { manager, transitions, store } = harness([deadOne, deadTwo]);
    store.getTask = vi.fn(async (id: string) => {
      if (id === "FN-1001") throw new Error("row read exploded");
      return undefined;
    }) as unknown as TaskStore["getTask"];

    await manager.reconcileStrandedWorkflowContinuations();

    /*
    FNXC:StrandedContinuationReclaim 2026-12-07-19:15 (RUFU-776):
    The healthy row was reached, so one throw cannot silence the whole due set. The failing row's own
    transition still works, so its failure cadence stamped it: a state-preserving write (same state,
    ladder `retryAfter`, episode anchor, bounded `lastError`) — NOT a disposition. The old assertion
    `["wi-ok"]` encoded the pre-RUFU-776 contract in which a failing row received no write at all.
    */
    expect(transitions.map((entry) => entry.id)).toEqual(["wi-dead", "wi-ok"]);
    expect(transitions[0]).toMatchObject({
      id: "wi-dead",
      state: "running",
      patch: expect.objectContaining({
        expectedState: "running",
        retryAfter: expect.any(String),
        deferredSince: expect.any(String),
        lastError: "reconcileStrandedWorkflowContinuations: Error: row read exploded",
      }),
    });
    const rows = recordRunAuditEventMock.mock.calls
      .map((call) => call[0] as Record<string, unknown>)
      .filter((row) => row.mutationType === "sweep:candidate-failure");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(expect.objectContaining({
      // A candidate row names the card it could not repair; a pass row names the sweep and no card.
      taskId: "FN-1001",
      target: "FN-1001",
      metadata: {
        sweep: "reconcile-stranded-workflow-continuations",
        stage: "continuation-repair",
        taskId: "FN-1001",
        /*
        FNXC:SweepFailureAudit 2026-12-07-20:05 (RUFU-1368):
        The candidate row now also names WHICH seam died: this fake's card read throws transiently,
        so the attributed cause is `task-read`. The key set grew; nothing was loosened — the old
        three-key shape encoded the pre-RUFU-1368 row.
        */
        cause: "task-read",
      },
    }));
    expect(JSON.stringify(rows[0])).not.toContain("row read exploded");
  });

  /*
  FNXC:SelfHealingReadShape 2026-11-28-07:40 (RUFU-616 Step 4):
  This pass is the only owner of an expired `running` row, and it lost that ownership by being the most
  expensive pass in maintenance batch 1: measured 2026-11-28T07:1xZ, 426 due continuations for one project
  at ~3 board reads each against `DEFAULT_POOL_MAX = 3`, with the operator's own monitor reporting
  `pool_pressure=16626ms` in the same window. The bound asserted here is the fix: one task row per CARD
  for the whole pass, and the same IR/selection caches handed to every lifecycle resolution, which is
  what `resolveTaskLifecycleColumns`' own header requires of a caller.
  */
  it("reads the board once per card and shares its workflow caches across the pass", async () => {
    const sameCard = [
      item({ id: "wi-a", taskId: "FN-8932", nodeId: "plan" }),
      item({ id: "wi-b", taskId: "FN-8932", nodeId: "parse" }),
      item({ id: "wi-c", taskId: "FN-8932", nodeId: "plan-review" }),
    ];
    const { manager, store, transitions } = harness(sameCard);
    resolveTaskLifecycleColumnsMock.mockClear();

    await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(3);

    expect(transitions).toHaveLength(3);
    expect(store.getTask).toHaveBeenCalledTimes(1);
    // One call per row, and every one of them carries BOTH pass caches — the caller-owned maps that
    // turn N selection/IR reads into one each. A missing 4th argument is the regression shape.
    expect(resolveTaskLifecycleColumnsMock).toHaveBeenCalledTimes(3);
    const caches = resolveTaskLifecycleColumnsMock.mock.calls.map((call) => [call[2], call[3]]);
    for (const [irCache, selectionCache] of caches) {
      expect(irCache).toBeInstanceOf(Map);
      expect(selectionCache).toBeInstanceOf(Map);
    }
    expect(new Set(caches.map((entry) => entry[0]))).toHaveLength(1);
    expect(new Set(caches.map((entry) => entry[1]))).toHaveLength(1);
  });

  it("computes a sibling row's rung off the row the episode write returned", async () => {
    /*
    The pass-scoped task cache is only honest if its one stale source is refreshed. The episode write is
    that source: the durable deferral high-water a second row on the same card reads to pick its rung comes
    off the CARD row, so a cache that kept the pre-write row would hand the sibling the old ladder and the
    wedge would never widen — the churn RUFU-263 removed, put back by a read optimisation.

    Two `held` rows on one card and one node share a wedge identity. The fake store answers the episode
    write with a row whose durable rung is 2 h (what an earlier pass would have left); the sibling must
    stamp the NEXT rung (6 h). Stamping 30 min would mean it read the pre-write row.
    */
    const heldRow = (id: string) => item({ id, state: "held", leaseOwner: null, leaseExpiresAt: null, blockedReason: null });
    const rows = [heldRow("wi-a"), heldRow("wi-b")];
    const { manager, transitions, store, task } = harness(rows);
    const conditionKey = strandedHoldConditionKey(rows[0]!, null);
    const twoHoursRow = {
      ...task,
      sourceMetadata: {
        [STRANDED_CONTINUATION_RECLAIM_METADATA_KEY]: strandedReclaimEpisodeWrite({
          existing: null,
          nodeId: rows[0]!.nodeId,
          conditionKey,
          announced: true,
          deferralWidthMs: 2 * 3_600_000,
          now: Date.now(),
        }),
      },
    } as unknown as Task;
    store.updateTaskAtomic = vi.fn(async () => twoHoursRow) as unknown as TaskStore["updateTaskAtomic"];

    await manager.reconcileStrandedWorkflowContinuations();

    // Row A: an unclaimable hold is re-queued once and announces itself. Row B: the same condition is
    // already known, so it is DEFERRED — and the width it picks proves which row it read.
    expect(transitions.map((entry) => entry.id)).toEqual(["wi-a", "wi-b"]);
    expect(transitions[0]!.state).toBe("runnable");
    const second = new Date(String(transitions[1]!.patch.retryAfter)).getTime() - Date.now();
    expect(second).toBeGreaterThan(5 * 3_600_000);
    expect(second).toBeLessThan(7 * 3_600_000);
    // One read of the wedge card for the whole pass: the cache was refreshed, not re-read.
    expect(store.getTask).toHaveBeenCalledTimes(1);
  });

  it("still re-queues and reports the dead lease once the planner is gone", async () => {
    const { manager, transitions, logged } = harness([
      item({ nodeId: "plan", leaseOwner: "triage:FN-8932", leaseExpiresAt: null }),
    ]);
    const unregister = registerPlanningLivenessProbe((taskId) => taskId === "FN-OTHER");
    try {
      await expect(manager.reconcileStrandedWorkflowContinuations()).resolves.toBe(1);
      expect(transitions).toEqual([expect.objectContaining({ state: "runnable" })]);
      expect(logged).toEqual([expect.stringContaining("plan was stranded in 'running' (dead-lease)")]);
    } finally {
      unregister();
    }
  });
});

/*
FNXC:WorkflowMergeRecovery 2026-09-20-19:38:
A restart must repair the old terminal token only after durable unfinished work
still exists. This production manager test protects the recovery from synthetic proof.
*/
describe("reconcileMergeBoundaryEvidenceGaps", () => {
  it("returns a historic proofless review card to contained implementation remediation", async () => {
    const { manager, store, task, logged } = harness([], {
      column: "in-review",
      autoMerge: true,
      status: "failed",
      error: "Workflow graph terminal merge failure at node 'merge' (merge-boundary-unproven)",
      steps: [{ status: "done" }, { status: "in-progress" }],
    });

    await expect(manager.reconcileMergeBoundaryEvidenceGaps()).resolves.toBe(1);

    expect((store as any).moveTaskIf).toHaveBeenCalledWith("FN-8932", "todo", expect.any(Function), expect.anything());
    expect((store as any).replaceActiveTaskWorkflowContinuation).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "implementation" }));
    expect(task).toMatchObject({ column: "todo", status: null, error: null });
    expect(logged).toContain("Workflow merge evidence recovery resumed the proven implementation owner; merge proof will be checked after durable progress");
  });

  it("keeps a stranded review card unchanged when auto-merge is disabled during recovery", async () => {
    const { manager, store, task } = harness([], {
      column: "in-review",
      autoMerge: true,
      status: "failed",
      error: "Workflow graph terminal merge failure at node 'merge' (merge-boundary-unproven)",
      steps: [{ status: "done" }, { status: "in-progress" }],
    });
    (store.getTask as ReturnType<typeof vi.fn>)
      .mockImplementationOnce(async () => ({ ...task }))
      .mockImplementation(async () => {
        task.autoMerge = false;
        return { ...task };
      });

    await expect(manager.reconcileMergeBoundaryEvidenceGaps()).resolves.toBe(0);

    expect(store.replaceActiveTaskWorkflowContinuation).not.toHaveBeenCalled();
    expect(store.moveTaskIf).not.toHaveBeenCalled();
    expect(task).toMatchObject({
      column: "in-review",
      status: "failed",
      error: "Workflow graph terminal merge failure at node 'merge' (merge-boundary-unproven)",
      autoMerge: false,
    });
  });

  it("recovers the first IR-ordered owner when two foreach regions have missing instances", async () => {
    const twoForeachIr = {
      version: "v2",
      columns: [{ id: "in-review", traits: ["review"] }, { id: "todo", traits: ["wip"] }],
      nodes: [
        { id: "foreach-first", kind: "foreach", config: { source: "task-steps", template: { nodes: [{ id: "step-execute", kind: "prompt", config: { seam: "step-execute" } }], edges: [] } } },
        { id: "foreach-second", kind: "foreach", config: { source: "task-steps", template: { nodes: [{ id: "step-execute", kind: "prompt", config: { seam: "step-execute" } }], edges: [] } } },
      ],
      edges: [],
    };
    // Reconciliation proves the boundary then the shared dispatcher resolves the same live IR again.
    resolveWorkflowIrForTaskMock
      .mockResolvedValueOnce(twoForeachIr)
      .mockResolvedValueOnce(twoForeachIr)
      .mockResolvedValueOnce(twoForeachIr);
    const { manager, store, task } = harness([], {
      column: "in-review",
      autoMerge: true,
      status: "failed",
      error: "Workflow graph terminal merge failure at node 'merge' (merge-boundary-unproven)",
      steps: [{ status: "in-progress" }],
      workflowStepResults: [{ workflowStepId: "review", source: "node", phase: "pre-merge", status: "passed" }],
    });

    await expect(manager.reconcileMergeBoundaryEvidenceGaps()).resolves.toBe(1);

    expect((store as any).replaceActiveTaskWorkflowContinuation).toHaveBeenCalledOnce();
    expect((store as any).replaceActiveTaskWorkflowContinuation).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "foreach-first" }));
    expect(task).toMatchObject({ column: "todo", status: null, error: null });
  });

  it("retains the historic failure when a competing lifecycle move wins", async () => {
    const { manager, store, task } = harness([], {
      column: "in-review",
      autoMerge: true,
      status: "failed",
      error: "Workflow graph terminal merge failure at node 'merge' (merge-boundary-unproven)",
      steps: [{ status: "done" }, { status: "in-progress" }],
    });
    (store.moveTaskIf as ReturnType<typeof vi.fn>).mockResolvedValue({ moved: false });

    await expect(manager.reconcileMergeBoundaryEvidenceGaps()).resolves.toBe(0);

    expect(store.replaceActiveTaskWorkflowContinuation).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "implementation" }));
    expect(task).toMatchObject({
      column: "in-review",
      error: "Workflow graph terminal merge failure at node 'merge' (merge-boundary-unproven)",
    });
  });
});

/*
FNXC:StrandedContinuationReclaim 2026-11-28-09:20 (RUFU-616 Step 5):
The stuck-session kill is the boundary that ORPHANS these claims: it disposes the session and leaves the
`running` row behind, so every later dispatch re-reads the card as a live agent. The census measured one
card killed 6/6 times with `running@plan` surviving each park the kill authored (RUFU-1216). The card's own
Surface Enumeration demands that "whatever destroys the session must settle the item row in the same
boundary". These tests pin the boundary entry point - same guard order, same compare-and-set, no second
reclaim policy - and the two ways it must NOT overreach: another card's rows, and a row the deferral ladder
has legitimately hidden.
*/
describe("settleStrandedContinuationsForTask (the stuck-kill boundary)", () => {
  function killHarness(items: WorkflowWorkItem[]) {
    const h = harness(items);
    h.store.listWorkflowWorkItemsForTask = vi.fn(async (taskId: string) =>
      items.filter((row) => row.taskId === taskId)) as unknown as TaskStore["listWorkflowWorkItemsForTask"];
    return h;
  }

  it("settles the killed card's dead claim and never reaches another card's row", async () => {
    recordRunAuditEventMock.mockClear();
    const mine = item({ id: "wi-mine", taskId: "FN-8932" });
    const theirs = item({ id: "wi-theirs", taskId: "FN-9999" });
    const { manager, store, transitions } = killHarness([mine, theirs]);

    await expect(manager.settleStrandedContinuationsForTask("FN-8932")).resolves.toBe(1);

    expect(transitions.map((entry) => entry.id)).toEqual(["wi-mine"]);
    // Scoped by card: the whole-board due query is not even issued.
    expect(store.listDueWorkflowWorkItems).not.toHaveBeenCalled();
    expect(store.listWorkflowWorkItemsForTask).toHaveBeenCalledWith("FN-8932");
    expect(recordRunAuditEventMock).toHaveBeenCalledWith(expect.objectContaining({
      type: "workflowWorkItem:reconcile-stranded-requeued",
      metadata: expect.objectContaining({ taskId: "FN-8932", reason: "dead-lease" }),
    }));
  });

  it("leaves a row the deferral ladder is still hiding alone", async () => {
    const hidden = item({ id: "wi-hidden", retryAfter: new Date(Date.now() + 20 * 60_000).toISOString() });
    const { manager, transitions } = killHarness([hidden]);

    await expect(manager.settleStrandedContinuationsForTask("FN-8932")).resolves.toBe(0);

    expect(transitions).toEqual([]);
  });

  it("settles nothing while the engine is paused, and nothing for an unknown card", async () => {
    const { manager, store } = killHarness([item()]);
    store.getSettings = vi.fn(async () => ({ globalPause: false, enginePaused: true } as Settings)) as unknown as TaskStore["getSettings"];
    await expect(manager.settleStrandedContinuationsForTask("FN-8932")).resolves.toBe(0);

    const idle = killHarness([item()]);
    await expect(idle.manager.settleStrandedContinuationsForTask("FN-UNKNOWN")).resolves.toBe(0);
    await expect(idle.manager.settleStrandedContinuationsForTask("")).resolves.toBe(0);
  });
});
