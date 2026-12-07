/*
FNXC:HoldReleaseRetainedPosition 2026-12-07-12:39 (RUFU-1296 Step 2):
A queue member the pass deliberately did not look at must keep its place in the fairness queue.

The field shape this pins is the one RUFU-1296 found still open after the weave fix landed: the sweep's
eviction authority was `queue.prune(sweepCandidateIds)`, and `sweepCandidateIds` is
`allTasks.filter(t => !sweepSkipsCardBeforeIrResolution(t, now))` — a set that EXCLUDES every paused card,
every card inside its `nextRecoveryAt` backoff, and every premise-parked card. The same predicate the loop
uses to say "do not examine this card this pass" was therefore also the authority that said "this card no
longer awaits a release". A paused queue member was evicted mid-wait, and when its pause lifted it re-entered
at the TAIL (if at all — `carriedTail` filters a skipped card out of the enqueue), behind every card deferred
after it. One pass of pause cost the whole queue depth of waiting.

The eviction authority this card needs is "no longer awaits a release from the board": absent from the pass's
board read, OR provably outside the hold lane by the same `cachedWorkflowIr` / `isHeldTask` authority the
truncation tail already applies. Transience is not departure.

Retention has two consequences that are NOT retention, asserted here because a fix that only pruned less
would commit both of them:
- a retained-but-skipped member may not occupy a slot in the pass's front window, whose width is
  `MAX_ROTATED_DEFERRED_IDS` and whose reach is the pass's budget (AC1 asserts the paused head was NOT
  examined while it stood at the head of the queue);
- a retained member may not be aged or announced while it is skipped, because its condition is already
  narrated on its own card face — RUFU-1064's code review applied that same reasoning to `result.held`.

Red/green honesty, measured not claimed. AC1, AC2 and AC4's membership clause are RED against the pre-fix
product (they fail on retention/position); AC3 and AC4's History-line clauses are GREEN both ways and are
guards, not the fix — AC3 is RUFU-1064's head-slot guarantee this fix must not trade away, and a paused
member pre-fix could not receive a wait line because it had been evicted, so "no line for it" was vacuously
true. The History clauses are the ones a retention WITHOUT the age/announce exemption turns red, which is
the shape they exist to catch.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { PLAN_REVIEW_GROUP_ID } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES, releaseQueueFor } from "../execution/release-queue.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:transient-skip-position-wf";
const PROJECT_ID = "proj-transient-skip-position-test";

/** Hold-lane cards, equal `createdAt` so the board order is their id order. */
const WAITED_IDS = ["Q-0", "Q-1", "Q-2", "Q-3", "Q-4", "Q-5", "Q-6", "Q-7"];
/** Joins the board AFTER the queue was built, so it enqueues at the tail and is the yardstick for "behind". */
const ARRIVED_LATE_ID = "NEW-1";

const CHARGE_MS = 10;
const REACH = 2;
const BUDGET_MS = REACH * CHARGE_MS;
const CLOCK_START = Date.parse("2026-03-01T00:00:00.000Z");
/** The queue head once pass 1 has examined its reach and truncated. */
const QUEUE_HEAD_ID = WAITED_IDS[REACH];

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
    name: "Transient skip sweep",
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

function board(): Task[] {
  return WAITED_IDS.map((id) => card(id, "2026-01-01T00:00:00.000Z"));
}

/** Newer than every waited card, so the board sort never places it ahead of them. */
function lateArrival(): Task {
  return card(ARRIVED_LATE_ID, "2026-06-01T00:00:00.000Z");
}

interface HistoryWrite {
  id: string;
  dedupeKey: string;
}

function storeFor(tasks: Task[], history: HistoryWrite[] = []) {
  const selection = { workflowId: WF, stepIds: [] };
  const seenKeys = new Set<string>();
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
    logEntryOnce: vi.fn(async (id: string, input: { action: string; dedupeKey: string; windowMs: number }) => {
      const key = `${id}|${input.dedupeKey}`;
      if (seenKeys.has(key)) return false;
      seenKeys.add(key);
      history.push({ id, dedupeKey: input.dedupeKey });
      return true;
    }),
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
    // No armed cards: this file is about the deferred partition's memory, not about the weave's ordering.
    listActiveTaskContinuationTaskIds: vi.fn(async () => new Set<string>()),
  } as unknown as TaskStore;
}

/** Every candidate is refused admission, so nothing releases and the reach is the measured constant. */
function sweepDeps(clock: { t: number }, reach: number) {
  return {
    now: () => clock.t,
    budgetMs: Math.max(1, reach * CHARGE_MS),
    reserveSlot: async () => {
      clock.t += CHARGE_MS;
      return null;
    },
  };
}

const reachedIds = (result: { held: { taskId: string }[] }): string[] => result.held.map((entry) => entry.taskId);
const queueIds = (): string[] => [...releaseQueueFor(PROJECT_ID).ids];
/** The wait line only — `release-sweep-never-evaluated-resolved:` is a different sentence and a different claim. */
const waitLineSpeakers = (history: HistoryWrite[]): Set<string> =>
  new Set(history.filter((entry) => entry.dedupeKey.startsWith("release-sweep-never-evaluated:")).map((entry) => entry.id));

describe("hold/release sweep: a transient skip costs a queue member its position nothing", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
  });

  it("AC1 a paused queue member keeps its place and is the next card examined when it returns", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };

    const first = await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(first.budgetTruncated).toBe(true);
    expect(reachedIds(first)).toEqual([WAITED_IDS[0], WAITED_IDS[1]]);
    expect(queueIds()).toEqual(WAITED_IDS.slice(REACH));

    // The queue head is Q-2. Pause it, and let one new card join the board so a fresh tail exists.
    const paused = tasks.find((task) => task.id === QUEUE_HEAD_ID)!;
    paused.paused = true;
    tasks.push(lateArrival());

    const second = await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(second.budgetTruncated).toBe(true);
    // The slot stays honest: the reach goes to cards it CAN evaluate, never to the paused head.
    expect(reachedIds(second)).not.toContain(QUEUE_HEAD_ID);
    const waiting = queueIds();
    expect(
      waiting,
      `${QUEUE_HEAD_ID} left the fairness queue while it was only paused, so its wait has no position to resume from`,
    ).toContain(QUEUE_HEAD_ID);
    expect(
      waiting.indexOf(QUEUE_HEAD_ID),
      `${QUEUE_HEAD_ID} stood in the queue before ${ARRIVED_LATE_ID} was ever deferred, but ended up behind it`,
    ).toBeLessThan(waiting.indexOf(ARRIVED_LATE_ID));

    paused.paused = false;
    const third = await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(
      reachedIds(third),
      `the pause lifted with ${QUEUE_HEAD_ID} at the queue head, yet the next pass examined ${reachedIds(third).join(", ")}`,
    ).toContain(QUEUE_HEAD_ID);
  });

  it("AC2 a member inside its retry backoff keeps its position the same way", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };

    await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(queueIds()).toEqual(WAITED_IDS.slice(REACH));

    // A deadline ahead of the clock: the skip is `nextRecoveryAt`, not a pause, and it goes through the
    // same arm of `sweepSkipsCardBeforeIrResolution` — so it evicted the member exactly the same way.
    const backedOff = tasks.find((task) => task.id === QUEUE_HEAD_ID)!;
    backedOff.nextRecoveryAt = new Date(clock.t + 60_000).toISOString();
    tasks.push(lateArrival());

    const second = await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(reachedIds(second)).not.toContain(QUEUE_HEAD_ID);
    const waiting = queueIds();
    expect(
      waiting,
      `${QUEUE_HEAD_ID} left the fairness queue during its own retry backoff, which is a wait the card is already serving`,
    ).toContain(QUEUE_HEAD_ID);
    expect(waiting.indexOf(QUEUE_HEAD_ID)).toBeLessThan(waiting.indexOf(ARRIVED_LATE_ID));

    backedOff.nextRecoveryAt = null;
    const third = await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(
      reachedIds(third),
      `the backoff deadline passed with ${QUEUE_HEAD_ID} at the queue head, yet the next pass examined ${reachedIds(third).join(", ")}`,
    ).toContain(QUEUE_HEAD_ID);
  });

  it("AC3 a member that left the board is still evicted (RUFU-1064 head-slot guarantee)", async () => {
    const tasks = board();
    const store = storeFor(tasks);
    const clock = { t: CLOCK_START };

    await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(queueIds()).toContain("Q-5");

    const goneIndex = tasks.findIndex((task) => task.id === "Q-5");
    tasks.splice(goneIndex, 1);

    await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    const waiting = queueIds();
    expect(waiting, "Q-5 left the board read and stayed a queue member, holding a head slot nothing can return").not.toContain("Q-5");

    // It stays gone while it is gone: no board read answers for it, so nothing can re-admit it.
    await runHoldReleaseSweep(store, sweepDeps(clock, REACH));
    expect(queueIds()).not.toContain("Q-5");
  });

  it("AC4 a retained member is counted, aged nothing, and announced nothing while it is skipped", async () => {
    const tasks = board();
    const history: HistoryWrite[] = [];
    const store = storeFor(tasks, history);
    const clock = { t: CLOCK_START };

    await runHoldReleaseSweep(store, sweepDeps(clock, 1));
    const paused = tasks.find((task) => task.id === "Q-1")!;
    paused.paused = true;

    /*
    Reach 1 so the queue moves one card per pass and the deep tail keeps standing: those standing cards are
    the ones whose announcement this fix must NOT swallow while it exempts the paused one.
    */
    const reached = new Set<string>();
    for (let pass = 0; pass < NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES + 1; pass += 1) {
      const result = await runHoldReleaseSweep(store, sweepDeps(clock, 1));
      expect(result.budgetTruncated, `pass ${pass} stopped truncating, so no card stands unexamined`).toBe(true);
      for (const id of reachedIds(result)) reached.add(id);
    }

    expect(
      queueIds(),
      `${paused.id} was evicted from the fairness queue while it was only paused, so its wait has no position `
        + "left to resume from when the pause lifts",
    ).toContain(paused.id);

    const speakers = waitLineSpeakers(history);
    expect(
      [...speakers],
      "a paused card received a never-examined History line while its own pause is the sentence already on its face",
    ).not.toContain(paused.id);

    // The exemption may not swallow the queue: the cards still standing behind it must have spoken.
    const stillStanding = queueIds().filter((id) => id !== paused.id && !reached.has(id));
    expect(stillStanding.length, "the fixture aged nobody: the reach was too wide to leave a card standing").toBeGreaterThan(0);
    const silent = stillStanding.filter((id) => !speakers.has(id));
    expect(silent, `${silent.join(", ")} stood unexamined past the announcement floor and received no line`).toEqual([]);
  });
});
