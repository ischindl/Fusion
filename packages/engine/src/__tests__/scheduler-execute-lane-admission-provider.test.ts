/*
FNXC:ConcurrencyAdmission 2026-12-05-02:30 (RUFU-879):
The `execute:<projectId>` provider is the execute lane's DURABLE view on the process-wide
`projectAdmissionCoordinator`. FN-8453's own comment above that registration still promises it —
"FN-8453's union must outlive a single scheduler poll. A temporary provider was gone before
planning/merge asked for capacity, allowing newer work to overtake ready execute work. The refreshed
map is the durable lane view." — but U11 (`a2b4ca76ac`) deleted the only writer of the map that
provider reads, so since then the provider answered `[]` to every cross-lane question no matter how
much ready execute work the board held.

These tests are the red-before/green-after pair for that regression. They resolve the provider the
way the planning lane's `EVICT_ROOT` block does (`providers.get(ROOT)?.get(id)`) and call `refresh()`
OUT of any scheduler pass, which is exactly the call a merge or planning admission makes and the one
the durable view exists to serve.

Harness facts this file depends on, each of which is load-bearing:
 - `clearReservationsForTests()` also clears the coordinator's `providers` map, so both clears run in
   `beforeEach` BEFORE the `Scheduler` is constructed — a scheduler built before the clear loses the
   registration it made in its own constructor.
 - The coordinator and the pre-held sets are PROCESS-WIDE, so this file uses its own root-dir
   constant and never shares one with another suite.
 - With `maxConcurrent: 2` and `maxWorktrees: 1` on an otherwise free board, the sweep evaluates BOTH
   capacity candidates inside one pass and exactly one card crosses the seam: the released card fills
   the worktree dimension, so the second candidate still passes the sweep's own column-capacity
   pre-check (its limit is `maxConcurrent`) and reaches `reserveSlot`, where the coordinator's
   `worktreeGate` refuses it. That refusal happens AT the admission gate, which is what makes the card
   a durable-view candidate at all — a card refused by the pre-gate `downstream-full` sample never
   asks the coordinator and is deliberately not part of this view.
*/
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore, TaskQueueBoost } from "@fusion/core";
import { Scheduler } from "../scheduler.js";
import type { ExecuteHandoffLedger } from "../scheduler/execute-handoffs.js";
import { getPromptPath } from "../execution/spec-staleness.js";
import {
  AgentSemaphore,
  clearPreHeldExecutorSlotsForTests,
  getPreHeldExecutorSlotsForTests,
  hasPreHeldExecutorSlot,
  projectAdmissionCoordinator,
  type AdmissionCandidate,
} from "../concurrency/concurrency.js";

/** Own root dir: the coordinator keys providers by project, and the suites share one process. */
const ROOT = "/tmp/rufu-879-execute-view";
const PROVIDER_ID = `execute:${ROOT}`;

/*
Every fixture card needs a readable plan: a card released into its WIP lane passes the plan-premise
gate by reading its authoritative PROMPT.md, so a fixture without one is refused for a missing
document instead of by the capacity logic under test.
*/
const tasksRoot = mkdtempSync(join(tmpdir(), "fusion-rufu879-view-"));
afterAll(() => rmSync(tasksRoot, { recursive: true, force: true }));

const PASSED_PLAN_REVIEW = {
  workflowStepId: "plan-review",
  workflowStepName: "Plan Review",
  status: "passed" as const,
  source: "node" as const,
  phase: "pre-merge" as const,
};

/**
 * A boost is a five-field record, not a flag, and an invalid one degrades to "no boost" on read.
 * Both candidates in these fixtures carry the SAME sequence on purpose: the boost then cancels in
 * the comparison and age still decides which card wins the single slot, while every published
 * candidate has a boost to prove the pass-through of (FN-509) boost scope.
 */
function boostFor(column: string): TaskQueueBoost {
  return {
    sequence: "7",
    workflowId: "builtin:coding",
    column,
    columnEntryAt: "2026-01-01T00:00:00.000Z",
    requestId: "rufu-879-fixture",
  };
}

function makeTask(id: string, column: Task["column"], createdAt: string, overrides: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    column,
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt,
    updatedAt: createdAt,
    columnMovedAt: createdAt,
    queueBoost: boostFor(column),
    workflowStepResults: column === "todo" ? [PASSED_PLAN_REVIEW] : [],
    ...overrides,
  } as Task;
}

/** Two cards waiting on capacity in the hold lane, the older one first in queue order. */
function readyBoard(): Task[] {
  return [
    makeTask("FN-VIEW-OLD", "todo", "2026-01-01T00:00:00.000Z"),
    makeTask("FN-VIEW-YOUNG", "todo", "2026-01-02T00:00:00.000Z"),
  ];
}
function createStore(params: { tasks: Task[]; settings?: Partial<Settings> }): TaskStore {
  const { tasks } = params;
  for (const task of tasks) {
    mkdirSync(join(tasksRoot, task.id), { recursive: true });
    writeFileSync(getPromptPath(tasksRoot, task.id), `# ${task.title}\n\nPlanned fixture plan for ${task.id}.\n`, "utf8");
  }
  const settings: Settings = {
    /*
    The two capacity dimensions are orthogonal and the fixture deliberately binds them apart: the
    sweep's column pre-check is bounded by `maxConcurrent` (2), the coordinator's checkout gate by
    `maxWorktrees` (1). Only a card that clears the first and loses on the second ever asks the
    coordinator, and asking the coordinator is what makes it a durable-lane-view candidate.
    */
    maxConcurrent: 2,
    maxWorktrees: 1,
    groupOverlappingFiles: true,
    ...params.settings,
  } as Settings;
  const byId = (id: string) => tasks.find((task) => task.id === id);
  const updateTask = vi.fn(async (id: string, patch: Partial<Task>) => {
    const task = byId(id);
    if (task) Object.assign(task, patch);
    return task as Task;
  });
  const moveTask = vi.fn(async (id: string, column: Task["column"]) => {
    const task = byId(id);
    if (task) task.column = column;
    return task as Task;
  });
  const moveTaskIf = vi.fn(async (
    id: string,
    column: Task["column"],
    predicate: (live: Task) => boolean | Promise<boolean>,
  ) => {
    const task = byId(id);
    if (!task) return { task: task as unknown as Task, moved: false };
    if (!(await predicate(task)) || task.column === column) return { task, moved: false };
    await moveTask(id, column);
    return { task, moved: true };
  });

  return {
    listTasks: vi.fn(async () => tasks),
    getSettings: vi.fn(async () => settings),
    updateSettings: vi.fn(async () => settings),
    /* Distinct scopes per card, so file-scope overlap never decides these fixtures. */
    parseFileScopeFromPrompt: vi.fn(async (id: string) => [`packages/engine/src/${id}.ts`]),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "builtin:coding", stepIds: [] })),
    updateTask,
    updateTaskAtomic: vi.fn(async (id: string, updater: (live: Task) => Partial<Task> | null | undefined) => {
      const task = byId(id);
      if (!task) throw new Error(`Task ${id} missing`);
      const patch = await updater(task);
      if (patch) Object.assign(task, patch);
      return task;
    }),
    moveTask,
    moveTaskIf,
    getTask: vi.fn(async (id: string) => byId(id) ?? null),
    logEntry: vi.fn(async () => undefined),
    transitionQueuedEpisode: vi.fn(async (
      id: string,
      transition: { blockedBy: string | null; overlapBlockedBy: string | null },
    ) => {
      const task = byId(id)!;
      await updateTask(id, { status: "queued", blockedBy: transition.blockedBy, overlapBlockedBy: transition.overlapBlockedBy });
      return { appended: true, task };
    }),
    getRootDir: vi.fn(() => ROOT),
    getTasksDir: vi.fn(() => tasksRoot),
    on: vi.fn(),
    off: vi.fn(),
    recordRunAuditEvent: vi.fn(async () => undefined),
  } as unknown as TaskStore;
}

/** Run one real pass and hand the instance back so the test can reach what it registered. */
async function runPass(params: { tasks: Task[]; settings?: Partial<Settings> } = { tasks: [] }): Promise<Scheduler> {
  const scheduler = new Scheduler(createStore(params));
  (scheduler as unknown as { running: boolean }).running = true;
  await scheduler.schedule();
  return scheduler;
}

/** The out-of-band read a merge or planning admission performs — no scheduler pass in flight. */
async function refreshExecuteView(): Promise<AdmissionCandidate[]> {
  const providers = (projectAdmissionCoordinator as unknown as {
    providers: Map<string, Map<string, { refresh: () => Promise<AdmissionCandidate[]> }>>;
  }).providers;
  const provider = providers.get(ROOT)?.get(PROVIDER_ID);
  expect(provider, `the scheduler must register ${PROVIDER_ID} on the shared coordinator`).toBeDefined();
  return await provider!.refresh();
}

const lanesOf = (tasks: Task[]) => tasks.map((task) => `${task.id}:${task.column}`);

describe("RUFU-879: the execute lane contributes candidates to the admission coordinator outside a pass", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    /* The clears drop `providers`, so they run before the Scheduler is constructed. */
    projectAdmissionCoordinator.clearReservationsForTests();
    clearPreHeldExecutorSlotsForTests();
    vi.spyOn(Scheduler.prototype as unknown as { validateTaskFilesystem: unknown }, "validateTaskFilesystem")
      .mockResolvedValue({ valid: true } as never);
  });

  afterEach(() => {
    projectAdmissionCoordinator.clearReservationsForTests();
    clearPreHeldExecutorSlotsForTests();
  });

  it("lists the card a pass refused for capacity when asked outside that pass", async () => {
    const tasks = readyBoard();
    await runPass({ tasks });

    /* One slot: exactly one card crossed into its WIP lane, the other still waits in the hold lane. */
    const waiting = tasks.filter((task) => task.column === "todo");
    const released = tasks.filter((task) => task.column === "in-progress");
    expect(lanesOf(tasks).sort()).toEqual(["FN-VIEW-OLD:in-progress", "FN-VIEW-YOUNG:todo"].sort());
    expect(released).toHaveLength(1);
    expect(waiting).toHaveLength(1);
    const waitingTask = waiting[0];
    expect(waitingTask.status).toBe("queued");

    const view = await refreshExecuteView();
    const candidate = view.find((entry) => entry.taskId === waitingTask.id);
    expect(candidate, `the durable execute view must list ${waitingTask.id}, the card the pass refused for capacity`).toBeDefined();
    expect(candidate!.lane).toBe("execute");
    expect(candidate!.consumesWorktree).toBe(true);
    expect(candidate!.projectId).toBe(ROOT);
    expect(candidate!.createdAt).toBe(waitingTask.createdAt);
    /* FN-509: boost scope travels, or a Boost is silently ineffective in admission while it still shows at the head of the column. */
    expect(candidate!.column).toBe(waitingTask.column);
    expect(candidate!.columnMovedAt).toBe(waitingTask.columnMovedAt);
    expect(candidate!.queueBoost).toEqual(waitingTask.queueBoost);
  });

  it("does not over-admit: a second pass still releases exactly one card and leaves the other held", async () => {
    const tasks = readyBoard();
    await runPass({ tasks });
    await runPass({ tasks });

    const released = tasks.filter((task) => task.column === "in-progress");
    const waiting = tasks.filter((task) => task.column === "todo");
    expect(released).toHaveLength(1);
    expect(waiting).toHaveLength(1);
  });
});

describe("RUFU-879: an execute handoff taken through refresh has one owner and one end", () => {
  /*
  Two agent slots, one checkout. The split is the point: a PLANNING-lane admission passes no
  `worktreeGate` at all (planning consumes no checkout), so it can hand the execute lane capacity for a
  card this project still cannot dispatch. That shape is what this step exists for — the claim is real,
  the dispatch is not, and something must end the claim inside the pass that received it.
  */
  const handoffSettings = { maxConcurrent: 2, maxWorktrees: 1 };
  beforeEach(() => {
    vi.restoreAllMocks();
    projectAdmissionCoordinator.clearReservationsForTests();
    clearPreHeldExecutorSlotsForTests();
    vi.spyOn(Scheduler.prototype as unknown as { validateTaskFilesystem: unknown }, "validateTaskFilesystem")
      .mockResolvedValue({ valid: true } as never);
  });

  afterEach(() => {
    projectAdmissionCoordinator.clearReservationsForTests();
    clearPreHeldExecutorSlotsForTests();
  });

  const held = () => projectAdmissionCoordinator.inspectProjectStateForTests(ROOT);

  /** What the lane records as its outstanding claims, read off its own published view. */
  function recordedReservations(scheduler: Scheduler): AdmissionCandidate[] {
    return (scheduler as unknown as { sweepResult: { pendingReservations: AdmissionCandidate[] } | null }).sweepResult
      ?.pendingReservations ?? [];
  }

  /**
   * Stand in for ANOTHER lane's admission call. `admitNext` refreshes every registered provider, and no
   * one-shot `refresh` is passed here, so the only candidates it can rank are the durable lane view's —
   * which is precisely the property this card restored.
   */
  const admitAsPlanningLane = async (claimedTaskIds: string[], slots: AgentSemaphore) => await projectAdmissionCoordinator.admitNext({
    projectId: ROOT,
    maxConcurrent: handoffSettings.maxConcurrent,
    claimed: () => claimedTaskIds.length,
    claimedTaskIds: () => claimedTaskIds,
    semaphore: slots,
  });

  /**
   * One board, one pass, one carried claim, and the pair of cards this block reasons about.
   *
   * The host semaphore is FRESH per case and shared between the scheduler and the stand-in planning lane
   * the way `triage.ts` shares its own. Both halves matter. A module-level semaphore let the case that
   * intentionally leaves its claim outstanding poison every later case in the file — the leaked permits
   * eventually left `tryPeek()` unable to answer yes and nothing could be dispatched at all — and with no
   * semaphore at all the host half of a handoff does not exist, because
   * `registerPreHeldExecutorSlot(id, semaphoreHeld)` records no slot otherwise, so a permit-lease
   * assertion would be measuring nothing.
   */
  async function boardWithACarriedClaim() {
    const slots = new AgentSemaphore(4);
    const tasks = readyBoard();
    const store = createStore({ tasks, settings: handoffSettings });
    const scheduler = new Scheduler(store, { semaphore: slots });
    (scheduler as unknown as { running: boolean }).running = true;
    await scheduler.schedule();
    const released = tasks.find((task) => task.column === "in-progress")!;
    const declined = tasks.find((task) => task.column === "todo")!;
    expect(released, "the pass must dispatch one card").toBeDefined();
    expect(declined, "the pass must leave one card declined at the admission gate").toBeDefined();
    expect(await admitAsPlanningLane([released.id], slots)).toBe(declined.id);
    return { tasks, scheduler, store, slots, released, declined };
  }

  it("lets an older ready execute card overtake a younger planning candidate across lanes", async () => {
    const tasks = readyBoard();
    await runPass({ tasks, settings: handoffSettings });

    /*
    The property FN-509 exists for and the property U11 silently removed: a merge or planning admission
    asks the coordinator for the one free slot, and the ranking must be chronological ACROSS lanes. The
    execute lane's card reached the capacity gate and was refused, so it is in the durable view, and it is
    older than the planning candidate this call offers. Before this task the provider answered `[]`, the
    planning candidate was the only candidate in the room, and it won every time.
    */
    const planningStarted = vi.fn(async () => true);
    const youngerPlanningCard: AdmissionCandidate = {
      taskId: "FN-VIEW-PLANNING",
      projectId: ROOT,
      lane: "planning",
      consumesWorktree: false,
      createdAt: "2026-06-01T00:00:00.000Z",
      column: "hold",
      reserve: () => undefined,
      start: planningStarted,
    };

    const winner = await projectAdmissionCoordinator.admitNext({
      projectId: ROOT,
      // Headroom on the agent dimension on purpose: this call asks WHO ranks first, not whether a full
      // gate refuses everyone. The full-gate half is the case below and the no-over-admission case above.
      maxConcurrent: 3,
      claimed: () => 1,
      claimedTaskIds: () => ["FN-VIEW-OLD"],
      refresh: async () => [youngerPlanningCard],
    });

    expect(winner).toBe("FN-VIEW-YOUNG");
    expect(planningStarted).not.toHaveBeenCalled();
    /*
    Winning cross-lane means winning capacity: the coordinator holds exactly one pending reservation now,
    and it belongs to the execute card — the handoff Step 4's honour rule and Step 3's belt are obliged to
    keep or pay back. The publishing pass released its own refusals, so a count of 1 is the claim itself.
    */
    expect(held()).toEqual({ reservedCount: 1, reservedWorktreeCount: 1, draining: false, providerIds: [PROVIDER_ID] });
  });

  it("loses that ranking when the lane view is emptied, proving the test reads the view", async () => {
    const tasks = readyBoard();
    await runPass({ tasks, settings: handoffSettings });

    /*
    A negative control, not a second behaviour. The provider's `refresh` is reached through the same
    registry the coordinator uses, and returning `[]` from it reproduces the post-U11 state exactly. If
    the case above still passed under this stub it would be proving nothing about the durable view.
    */
    const providers = (projectAdmissionCoordinator as unknown as {
      providers: Map<string, Map<string, { refresh: () => Promise<AdmissionCandidate[]> }>>;
    }).providers;
    const provider = providers.get(ROOT)!.get(PROVIDER_ID)!;
    const realRefresh = provider.refresh;
    provider.refresh = async () => [];
    try {
      const planningStarted = vi.fn(async () => true);
      const winner = await projectAdmissionCoordinator.admitNext({
        projectId: ROOT,
        maxConcurrent: 3,
        claimed: () => 1,
        claimedTaskIds: () => ["FN-VIEW-OLD"],
        refresh: async () => [{
          taskId: "FN-VIEW-PLANNING",
          projectId: ROOT,
          lane: "planning",
          consumesWorktree: false,
          createdAt: "2026-06-01T00:00:00.000Z",
          column: "hold",
          reserve: () => undefined,
          start: planningStarted,
        }],
      });
      expect(winner).toBe("FN-VIEW-PLANNING");
      await planningStarted();
    } finally {
      provider.refresh = realRefresh;
    }
    // And the restored view still answers once the stub is gone.
    expect((await refreshExecuteView()).map((candidate) => candidate.taskId)).toContain("FN-VIEW-YOUNG");
  });

  it("carries a handoff through a later refresh, keeping its capacity and not re-offering it", async () => {
    const { scheduler, declined } = await boardWithACarriedClaim();
    expect(held().reservedCount).toBe(1);

    /*
    A second cross-lane question must neither lose the claim nor offer the card again. The card is not
    competing for capacity any more — it HOLDS capacity — and re-offering it would make the next
    admission take a second host slot for the same card that nothing would ever hand back.
    */
    const view = await refreshExecuteView();
    expect(view.map((candidate) => candidate.taskId)).not.toContain(declined.id);
    expect(held()).toEqual({ reservedCount: 1, reservedWorktreeCount: 1, draining: false, providerIds: [PROVIDER_ID] });

    // The claim itself stays recorded on the lane's own view, where an operator can still see it.
    expect(recordedReservations(scheduler).map((candidate) => candidate.taskId)).toContain(declined.id);
  });

  it("honours a carried handoff instead of refusing the card for its own reservation", async () => {
    const { tasks, scheduler, slots, released, declined } = await boardWithACarriedClaim();
    const activeWithClaim = slots.activeCount;

    /*
    Free the ONE checkout this project allows, so the claim the planning lane granted is now spendable.
    Without the honour this pass refuses the card for `concurrency-limit` — measured on this fixture —
    because the card's own outstanding reservation is counted against the same cap, which is the card
    starving behind the capacity its own handoff took. With the honour the lane spends what it already
    holds and dispatches.
    */
    released.column = "in-review";
    released.worktree = undefined;

    await scheduler.schedule();

    expect(declined.column).toBe("in-progress");
    /*
    One permit, not two: honouring must not walk into `admitNext` and acquire a second host slot for a
    card that already has one. The claim transferred rather than retired, so the count of ended claims is
    zero and the outstanding list is empty because the executor owns the card now.
    */
    expect(slots.activeCount).toBeLessThanOrEqual(activeWithClaim);
    const passResult = (scheduler as unknown as { sweepResult: { retiredReservations: number; pendingReservations: AdmissionCandidate[] } | null }).sweepResult;
    expect(passResult!.retiredReservations).toBe(0);
    expect(passResult!.pendingReservations).toEqual([]);
    expect(lanesOf(tasks).sort()).toEqual(["FN-VIEW-OLD:in-review", "FN-VIEW-YOUNG:in-progress"]);
  });

  it("publishes no second opinion while a pass is in flight", async () => {
    const scheduler = await runPass({ tasks: readyBoard(), settings: handoffSettings });
    /*
      Stand in for the window `schedule()` holds open while it is admitting candidates. RUFU-593 replaced
      the bare `scheduling` boolean with the owner-checked `passGuard`, so the stand-in claims the guard
      instead of poking a field that no longer exists.
    */
    const passGuard = (scheduler as unknown as {
      passGuard: {
        claim(ownerLabel: string): { generation: number } | undefined;
        release(handle: { generation: number }): boolean;
      };
    }).passGuard;
    const inFlightHandle = passGuard.claim("test-in-flight");
    expect(inFlightHandle).toBeDefined();
    try {
      /*
        Mid-pass, `reserveSlot` is asking the coordinator this very candidate's question right now. A
        provider that answered here would be a second opinion inside one admission, and the same call is
        what the scheduler itself makes per candidate — so the only honest answer is silence.
      */
      expect(await refreshExecuteView()).toEqual([]);
    } finally {
      if (inFlightHandle) passGuard.release(inFlightHandle);
    }
    // And the view comes back the moment the pass is over: the guard withholds, it does not disable.
    expect((await refreshExecuteView()).map((candidate) => candidate.taskId)).toContain("FN-VIEW-YOUNG");
  });

  it("ends a claim its pass could not dispatch, in that pass, and records it", async () => {
    const { tasks, scheduler, slots, declined } = await boardWithACarriedClaim();
    const activeWithClaim = slots.activeCount;

    await scheduler.schedule();

    /*
      This pass is ALSO the "no checkout room" direction of the honour. The planning lane that granted the
      claim carries no `worktreeGate` (planning consumes no checkout), so the slot it handed over has no
      checkout behind it while the card still in WIP holds the project's only one; honouring anyway would
      put the project past its checkout cap. So the lane declines the card and ends the unusable claim,
      while the case above pins the opposite direction, where a checkout did free up.
    */
    expect(held().reservedCount).toBe(0);
    expect(declined.column).toBe("todo");
    /*
      The permit is the part that does not show up in the coordinator's own arithmetic, and it is the part
      that leaks: one host slot returned for one claim ended, counted on the lane's own semaphore.
    */
    expect(slots.activeCount).toBe(activeWithClaim - 1);
    const passResult = (scheduler as unknown as { sweepResult: { retiredReservations: number; pendingReservations: AdmissionCandidate[] } | null }).sweepResult;
    expect(passResult, "the pass must record what it ended").not.toBeNull();
    expect(passResult!.retiredReservations).toBe(1);
    expect(passResult!.pendingReservations).toEqual([]);
    expect(lanesOf(tasks).sort()).toEqual(["FN-VIEW-OLD:in-progress", "FN-VIEW-YOUNG:todo"]);
  });

  it("ends a carried handoff whose card was parked by its owner, at that owner's next pass", async () => {
    const { scheduler, declined } = await boardWithACarriedClaim();
    expect(held().reservedCount).toBe(1);

    declined.paused = true;
    await scheduler.schedule();

    /*
    A claim for a parked card cannot be honoured by this lane, so the pass that finds it parked ends it
    and gives the capacity back rather than holding a slot no agent may use.
    */
    expect(held().reservedCount).toBe(0);
    expect(declined.column).toBe("todo");
  });

  it("ends the claim on a paused pass and publishes nothing while the pause stands", async () => {
    const { scheduler, declined } = await boardWithACarriedClaim();
    const store = (scheduler as unknown as { store: TaskStore }).store;
    await (store.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...handoffSettings,
      groupOverlappingFiles: true,
      enginePaused: true,
    } as Settings);

    /*
    A pause must not strand a claim. Both pause arms return before the sweep runs, so nothing else in the
    pass would have reached this card — but both fall through the same `finally`, and the pass-end belt
    lives there, which is what makes "a claim cannot outlive the pass that received it" true on the pause
    path too. The lane also stops publishing while paused: an undispatchable card must not spend a slot
    that the planning lane could have used for work it can actually start.
    */
    await scheduler.schedule();

    expect(held().reservedCount).toBe(0);
    expect(declined.column).toBe("todo");
    expect(await refreshExecuteView()).toEqual([]);
  });

  it("ends every handoff when the scheduler stops", async () => {
    const { scheduler, slots } = await boardWithACarriedClaim();
    const activeWithClaim = slots.activeCount;
    expect(held().reservedCount).toBe(1);

    scheduler.stop();

    expect(held()).toEqual({ reservedCount: 0, reservedWorktreeCount: 0, draining: false, providerIds: [] });
    /*
    `stop()` ends the claims THIS lane was carrying and nothing else. The card the pass already dispatched
    still holds its pre-held executor registration, because the running executor takes it through
    `takePreHeldExecutorSlot` — so a stop that cleared it would pull a host slot out from under a live
    agent, which is the opposite of the leak this line exists to prevent.
    */
    expect(getPreHeldExecutorSlotsForTests()).toEqual(["FN-VIEW-OLD"]);
    expect(slots.activeCount).toBe(activeWithClaim - 1);
  });

  it("transfers a dispatched handoff instead of releasing the slot its executor is about to spend", async () => {
    const { scheduler, slots, declined } = await boardWithACarriedClaim();
    const activeWithClaim = slots.activeCount;
    const ledger = (scheduler as unknown as { executeHandoffs: ExecuteHandoffLedger }).executeHandoffs;

    /*
    The transfer arm is the one disposition that must NOT give anything back: the executor takes the
    pre-held host slot itself (`takePreHeldExecutorSlot`), so a release here would return capacity a
    running agent is mid-use of. Everything the claim owned stays held; only the ownership marker goes,
    which is what stops the pass-end belt from later releasing a slot it no longer owns.
    */
    expect(ledger.retire(declined.id, "dispatched-transfer")).toBe(true);

    expect(held().reservedCount).toBe(1);
    expect(slots.activeCount).toBe(activeWithClaim);
    expect(hasPreHeldExecutorSlot(declined.id)).toBe(true);
    expect(ledger.has(declined.id)).toBe(false);
    // Ending it a second time is a no-op, which is what lets the overlapping unwind paths coexist.
    expect(ledger.retire(declined.id, "pass-end")).toBe(false);
    expect(slots.activeCount).toBe(activeWithClaim);
  });
});

