/*
FNXC:HoldReleaseFairnessCoverage 2026-12-07-11:20 (RUFU-1296 Step 2):
A truncating pass must ADVANCE the fairness queue by what it actually reached.

Measured field shape this pins (RunFusion proj_9326d74a133b421a, live engine pid 1323127, 90-minute window
on 2026-12-07, board 1162 cards): of 39 loop-truncated pass lines, 16 printed `fairness-advanced=0` — and
the three consecutive RunFusion lines read `fairness-advanced=0 / =3 / =0` with
`starved-armed=22 / 34 / 27` against `armed-first=34`. So on one pass the pass reached 12 cards and all 12
were armed (22 of 34 armed left behind the break), and on the next it reached 3 and ALL 34 armed cards were
behind the break. Each truncated pass gave its ENTIRE reach to ONE of the two deferred partitions.

The mechanism is in `weaveDeferredFronts`: the turn flip `takeArmed = !takeArmed` sat in the branch reached
only when the stream whose turn it was had run OUT. A successful take therefore never passed the turn, so
the leading partition was drained whole and the function concatenated the two streams in leader-first order
instead of sharing the reach. `takeDeferredLead`'s per-pass alternation then only chose WHICH partition got
the whole pass. That is why `fairness-advanced` is zero on about half the truncated passes (every
armed-led one) and why an armed card could sit behind the entire waiting queue on a queue-led pass —
breaking RUFU-807's "never behind more than one merely-waiting card" in the opposite direction from the one
RUFU-1064 fixed.

The fixture is RUFU-1064/RUFU-1207's: a fixed `budgetMs` and a fixed per-reservation charge, so the number
of candidates a pass reaches is a measured constant K and "was this card reached?" is arithmetic. No real
timers.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { PLAN_REVIEW_GROUP_ID } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:fairness-advance-wf";
const PROJECT_ID = "proj-fairness-advance-test";

/** Armed continuation-backed cards — more than one pass's reach, which is the field precondition. */
const ARMED_IDS = Array.from({ length: 34 }, (_unused, index) => `A-${String(index).padStart(4, "0")}`);
/** Non-armed hold-lane cards, OLDER than every armed card so any of them at the front is queue advance. */
const PLAIN_IDS = Array.from({ length: 200 }, (_unused, index) => `C-${String(index).padStart(4, "0")}`);

const RESERVE_CHARGE_MS = 10;
/** The RunFusion reach was 3-12 evaluated cards; 12 is the shape that makes the pin unambiguous. */
const REACH = 12;
const BUDGET_MS = REACH * RESERVE_CHARGE_MS;
const CLOCK_START = Date.parse("2026-03-01T00:00:00.000Z");

function card(id: string, createdAt: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "",
    column: "todo",
    status: null,
    projectId: PROJECT_ID,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt,
    updatedAt: createdAt,
    columnMovedAt: createdAt,
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    ...over,
  } as Task;
}

function ir(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    name: "Fairness advance sweep",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      {
        id: PLAN_REVIEW_GROUP_ID,
        name: "Plan Review",
        kind: "optional-group",
        column: "todo",
        config: { defaultOn: false, template: { nodes: [], edges: [] } },
      },
      { id: "execute", kind: "prompt", column: "in-progress", config: { prompt: "execute" } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [],
    artifacts: [],
  } as unknown as WorkflowIr;
}

const SATISFIED_REVIEW = [{
  workflowStepId: PLAN_REVIEW_GROUP_ID,
  workflowStepName: "Plan Review",
  status: "passed" as const,
  completedAt: "2026-01-05T00:00:00.000Z",
}];

function board(): Task[] {
  return [
    ...PLAIN_IDS.map((id) => card(id, "2026-01-01T00:00:00.000Z")),
    ...ARMED_IDS.map((id, index) => card(id, `2026-02-${String((index % 26) + 1).padStart(2, "0")}T00:00:00.000Z`, {
      approvedPlanFingerprint: `fp-${id}`,
      enabledWorkflowSteps: [PLAN_REVIEW_GROUP_ID],
      workflowStepResults: SATISFIED_REVIEW,
    })),
  ];
}

function storeFor(tasks: Task[]): TaskStore {
  const selection = { workflowId: WF, stepIds: [] };
  return {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 10 })),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const current = tasks.find((candidate) => candidate.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    }),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const current = tasks.find((candidate) => candidate.id === id);
      if (!current) return null;
      if (patch.sourceMetadataPatch) {
        current.sourceMetadata = {
          ...(current.sourceMetadata ?? {}),
          ...(patch.sourceMetadataPatch as Record<string, unknown>),
        };
      }
      return current;
    }),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: ir() })),
    listActiveTaskContinuationTaskIds: vi.fn(async () => new Set(ARMED_IDS)),
  } as unknown as TaskStore;
}

/** Every candidate is refused admission, so nothing drains and the reach K is a measured constant. */
function sweepDeps(clock: { t: number }, budgetMs = BUDGET_MS) {
  return {
    now: () => clock.t,
    budgetMs,
    reserveSlot: async () => {
      clock.t += RESERVE_CHARGE_MS;
      return null;
    },
  };
}

const isArmed = (id: string): boolean => id.startsWith("A-");
const reachedIds = (result: { held: { taskId: string }[] }): string[] => result.held.map((entry) => entry.taskId);

describe("hold/release sweep: every truncating pass advances the fairness queue", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
  });

  it("AC1 at the field reach: a truncated pass never gives its whole reach to one partition", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };
    const deps = sweepDeps(clock);

    // Precondition: the pass truncates, its reach is well under the armed population, and the board is big
    // enough that a stale position is visible as an unexamined card.
    const first = await runHoldReleaseSweep(store, deps);
    expect(first.budgetTruncated).toBe(true);
    expect(first.held).toHaveLength(REACH);
    expect(REACH).toBeLessThan(ARMED_IDS.length);

    /*
    Pass 1 is the only pass that legitimately advances nothing: the queue started empty, so it has no memory
    to advance. From pass 2 onward the queue is populated, and the invariant is unconditional — every
    truncated pass examines at least one queued card. This is the assertion the field refutes: pre-fix the
    armed-led passes (1, 3, 5, …) examined zero queued cards forever.
    */
    for (let pass = 2; pass <= 12; pass += 1) {
      const result = await runHoldReleaseSweep(store, deps);
      expect(result.budgetTruncated).toBe(true);
      const reached = reachedIds(result);
      const armedReached = reached.filter(isArmed).length;
      const queuedReached = reached.length - armedReached;
      expect(
        queuedReached,
        `pass ${pass} examined ${armedReached}/${reached.length} armed cards and advanced the fairness queue by ${queuedReached}`,
      ).toBeGreaterThan(0);
      // RUFU-807 the other way: a queue-led pass may not starve the whole armed partition either.
      expect(armedReached, `pass ${pass} left every armed card behind the break`).toBeGreaterThan(0);
      expect(result.fairnessAdvancedCount).toBe(queuedReached);
    }
  });

  it("AC2 at reach 2, the narrowest shared-reach regime: both partitions are reached every pass", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };
    const deps = sweepDeps(clock, 2 * RESERVE_CHARGE_MS);

    const first = await runHoldReleaseSweep(store, deps);
    expect(first.held).toHaveLength(2);

    for (let pass = 2; pass <= 8; pass += 1) {
      const result = await runHoldReleaseSweep(store, deps);
      if (!result.budgetTruncated) break;
      const reached = reachedIds(result);
      expect(reached.filter(isArmed).length, `pass ${pass} reached no armed card`).toBeGreaterThan(0);
      expect(
        reached.filter((id) => !isArmed(id)).length,
        `pass ${pass} reached no queued card`,
      ).toBeGreaterThan(0);
    }
  });

  it("AC3 bounds how long a queued card may stand unexamined, and examines every card", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };
    const deps = sweepDeps(clock);
    const firstSeen = new Map<string, number>();

    const first = await runHoldReleaseSweep(store, deps);
    for (const id of reachedIds(first)) firstSeen.set(id, 1);

    // Bound: one walk of the queue at half the reach per pass, plus the armed stream's own turns. The bound
    // is generous on purpose — the defect it refuses is "never", and a stale position reproduces as `Infinity`.
    const bound = PLAIN_IDS.length + ARMED_IDS.length;
    for (let pass = 2; pass <= bound; pass += 1) {
      const result = await runHoldReleaseSweep(store, deps);
      for (const id of reachedIds(result)) if (!firstSeen.has(id)) firstSeen.set(id, pass);
      if (!result.budgetTruncated) break;
      if (PLAIN_IDS.every((id) => firstSeen.has(id))) break;
    }

    const unexamined = PLAIN_IDS.filter((id) => !firstSeen.has(id));
    expect(unexamined.slice(0, 5), `${unexamined.length} queued cards were never examined`).toEqual([]);
    expect(ARMED_IDS.filter((id) => !firstSeen.has(id))).toEqual([]);
    // No card waits more than a single queue-walk for its first look.
    const worst = Math.max(...[...firstSeen.values()]);
    expect(worst).toBeLessThan(bound);
  });

  it("AC4 an in-budget pass empties the queue by examining it, not by discarding it", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };
    const truncated = await runHoldReleaseSweep(store, sweepDeps(clock));
    const queuedBefore = truncated.fairnessQueueCount ?? 0;
    expect(queuedBefore).toBeGreaterThan(0);

    // A pass with room for the whole board: the queue must drain through `consume`, so the pass reports the
    // population it emptied as its own advancement and names every card it looked at. A wholesale discard
    // would also end with an empty queue while reporting a smaller advance — same resting state, no record
    // that the cards were ever examined.
    const inBudget = await runHoldReleaseSweep(storeFor(board()), { now: () => CLOCK_START, budgetMs: 10_000 });
    expect(inBudget.budgetTruncated).toBeFalsy();
    expect(inBudget.fairnessAdvancedCount).toBe(queuedBefore);
    expect(inBudget.evaluatedCount).toBe(PLAIN_IDS.length + ARMED_IDS.length);
    expect(inBudget.fairnessQueueCount ?? 0).toBe(0);
  });

  /*
  FNXC:HoldReleaseFairnessCoverage 2026-12-07-11:20 (RUFU-1296 Step 4):
  The per-project beat census is `journalctl | grep '[scheduler] Hold-release sweep:'`, and that grep can
  only see the levels the summary is written at. Pinning which shape goes to which level is what keeps the
  census from silently changing meaning again — the operator's "6 passes vs 56-85" was read off this line,
  and a quiet pass is emitted BELOW warn, so a project whose passes are fast is under-counted by the census.
  */
  it("AC5 the pass summary's log level is a fixed contract the beat census reads", async () => {
    const warns = vi.mocked(schedulerLog.warn);
    const debugs = vi.mocked(schedulerLog.debug);
    const logs = vi.mocked(schedulerLog.log);

    // A truncating pass: always warn, whatever its duration.
    const truncatingStore = storeFor(board());
    const truncatingClock = { t: CLOCK_START };
    await runHoldReleaseSweep(truncatingStore, sweepDeps(truncatingClock));
    expect(warns.mock.calls.some((call) => String(call[0]).includes("budget-truncated"))).toBe(true);

    // A pass that ran long but did NOT truncate: warn, and says it is itself the delay. The budget must
    // exceed the whole board's charge or this case degenerates into the truncating shape above.
    warns.mockClear();
    const slowStore = storeFor(board());
    const slowClock = { t: CLOCK_START };
    await runHoldReleaseSweep(slowStore, {
      now: () => slowClock.t,
      budgetMs: 10_000_000,
      reserveSlot: async () => {
        slowClock.t += 5_000;
        return null;
      },
    });
    expect(warns.mock.calls.some((call) => String(call[0]).includes("sweep exceeded"))).toBe(true);

    // A fast pass that released nothing: NOT warn, and it is the census's blind spot stated as an assertion.
    // `reserveSlot` still refuses, so nothing releases and the pass is neither truncated nor slow.
    warns.mockClear();
    debugs.mockClear();
    logs.mockClear();
    await runHoldReleaseSweep(storeFor(board()), {
      now: () => CLOCK_START,
      budgetMs: 1_000_000,
      reserveSlot: async () => null,
    });
    expect(warns).not.toHaveBeenCalled();
    expect(logs).not.toHaveBeenCalled();
    expect(debugs.mock.calls.length).toBeGreaterThan(0);
  });
});
