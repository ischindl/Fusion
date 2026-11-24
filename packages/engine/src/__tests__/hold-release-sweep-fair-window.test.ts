/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Steps 1, 2, 5):
The release sweep's fairness queue must ADVANCE, and these tests are the difference between that word and
the word it replaced.

RUFU-698 gave the sweep a fairness memory: a truncated pass records the tail it never evaluated and the
next pass starts with it. What it did not have is a way to FORGET: the record was
`deferredTailsByProject.set(projectKey, nonArmedTail.slice(0, MAX_ROTATED_DEFERRED_IDS))`, a `Map.set` of
a slice, so each truncated pass REPLACED the entire pending set with the front 500 ids of its own truncated
tail. The ids it had just evaluated sat behind that break too, so they came back and refilled the window
ahead of everything deeper than index 500 — and because the window was always exactly full, the deeper ids
never entered it. Two cards could therefore be described by the identical line
`budget-truncated unevaluated=700, rotated-deferred=500`: one whose queue was advancing 25 cards a pass and
one that had examined the same 500 ids for two days.

The unit block is where that difference is cheapest to see, and it is written to DISCRIMINATE: serve the
head, then re-queue the head together with the ids the cap refused, and the never-served ids must come out
ahead of the served one. A queue that replaces its set does the opposite — that single assertion is the
livelock a naive re-queue falls into at the capacity ceiling. The sweep block then shows the same thing
through the real `runHoldReleaseSweep`, on a board deliberately larger than the window, because that is the
only board where the old shape and the new one disagree.

Fixture determinism follows `hold-release-sweep-truncation-rotation.test.ts`: the clock advances inside the
scheduler-injected `reserveSlot`, every candidate is refused admission so nothing releases and the board
does not drain, and `result.held` — appended in evaluation order — IS the evaluation order.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { announceBucket } from "../execution/hold-release-starved-announce.js";
import {
  NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES,
  RELEASE_QUEUE_CAPACITY,
  ReleaseQueue,
  releaseQueueFor,
  resetReleaseQueues,
} from "../execution/release-queue.js";
import { WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS } from "../execution/wip-admission-park.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:fair-window-wf";
/*
Queue state is keyed by SWEEP PROJECT, not by store object — a central deployment holds several store
instances for one project's rows, and a fixture whose stores disagreed would rotate a different project's
queue on every pass and observe nothing. Same rule as RUFU-698's own suite.
*/
const PROJECT_ID = "proj-fair-window-test";

/** A `todo` capacity-hold card: a candidate the sweep may evaluate and refuse. */
function holdCard(id: string): Task {
  return {
    id,
    title: id,
    description: "",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    // Equal createdAt everywhere → `sortTasksByQueueOrder` falls through to id, so ids are queue order.
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    columnMovedAt: "2026-01-01T00:00:00.000Z",
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
  } as Task;
}

function capacityIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limit: 10 } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

function storeWith(tasks: Task[], opts: { armed?: string[] } = {}): TaskStore {
  const selection = { workflowId: WF, stepIds: [] };
  return {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 4 })),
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
    getWorkflowDefinition: vi.fn(async () => ({ ir: capacityIr() })),
    ...(opts.armed
      ? { listActiveTaskContinuationTaskIds: vi.fn(async () => new Set(opts.armed)) }
      : {}),
  } as unknown as TaskStore;
}

/*
FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 5):
The budget is blown by the reservation leg, which is how the field sweep measured it (`slot:residual` in
seconds), and EVERY candidate is refused so the board never drains: a pass then evaluates a stable
`floor(budgetMs / chargeMs)` candidates and the pass a given card reaches is arithmetic. K is still MEASURED
from the first pass rather than assumed, because the bound under test is derived from it.
*/
function reservingDeps(clock: { t: number }, opts: { budgetMs: number; chargeMs: number }) {
  return {
    now: () => clock.t,
    budgetMs: opts.budgetMs,
    reserveSlot: async () => {
      clock.t += opts.chargeMs;
      return null;
    },
  };
}

/** `held` is appended in evaluation order, so its ids are the order the sweep actually walked. */
const heldOrder = (result: { held: { taskId: string }[] }): string[] => result.held.map((entry) => entry.taskId);

const boards = (count: number, prefix = "C"): Task[] =>
  Array.from({ length: count }, (_unused, index) => holdCard(`${prefix}-${String(index).padStart(3, "0")}`));

describe("ReleaseQueue (RUFU-1064 Step 1): a queue that advances", () => {
  beforeEach(() => resetReleaseQueues());

  it("advances by what the pass evaluated, and a served card re-enters behind the never-admitted ones", () => {
    /*
    A faithful mini-simulation of one project's passes: `window(2)` is what the pass places at the front, the
    ids behind it are the truncated tail it re-queues (served card last, because the ordering puts the ids
    that are not in the window AFTER the window), and `consume` carries the pass's evaluation record.
    The served card must come back behind the cards that never had a turn - that is the whole difference
    between a queue and a replaced window.
    */
    const queue = new ReleaseQueue(5);
    queue.enqueue(["A", "B", "C", "D"]);
    expect(queue.window(2)).toEqual(["A", "B"]);
    queue.consume(new Set(["A"]));
    queue.deferRemaining();
    expect(queue.enqueue(["B", "C", "D", "A"])).toBe(0);
    expect(queue.ids).toEqual(["B", "C", "D", "A"]);
    expect(queue.window(2)).toEqual(["B", "C"]);
  });

  it("reaches every id the replaced window never could, at the same ceiling and the same budget", () => {
    /*
    THE discriminating case, at unit scale, with the old shape reimplemented here in three lines so the two
    can be compared inside one test rather than argued about in a comment. Board A-F, a window of 2, one
    evaluation per pass - the same shape the field board had, only small enough to run in a millisecond.

    - Replaced window (`set(tail.slice(0, cap))`): pass 3 serves C and records [A,B] - the two cards it had
      just evaluated, sitting at the END of its own tail - so pass 4 is pass 1 again. A, B and C are served
      forever; D, E and F are never evaluated, on any pass, while the line prints `rotated-deferred=2` the
      whole time. That is RUFU-1064's board.
    - Fairness queue: the served card is removed by `consume` before the enqueue, so it re-enters at the TAIL
      behind the never-admitted ids, and D is served on pass 4.
    */
    const BOARD = ["A", "B", "C", "D", "E", "F"];
    const WINDOW = 2;
    const CAP = 5;

    const servedByReplacedWindow = new Set<string>();
    let pending: string[] = [];
    for (let pass = 0; pass < 6; pass += 1) {
      const order = [...pending, ...BOARD.filter((id) => !pending.includes(id))];
      const served = order[0];
      if (!served) break;
      servedByReplacedWindow.add(served);
      pending = order.slice(1).slice(0, WINDOW); // one number for the window AND the pending set: the old shape
    }
    expect([...servedByReplacedWindow].sort()).toEqual(["A", "B", "C"]);

    const servedByQueue = new Set<string>();
    const queue = new ReleaseQueue(CAP);
    for (let pass = 0; pass < 6; pass += 1) {
      const window = queue.window(WINDOW);
      const order = [...window, ...BOARD.filter((id) => !window.includes(id))];
      const served = order[0];
      if (!served) break;
      servedByQueue.add(served);
      queue.consume(new Set([served]));
      queue.deferRemaining();
      queue.enqueue(order.slice(1));
    }
    expect([...servedByQueue].sort()).toEqual(["A", "B", "C", "D", "E", "F"]);
  });

  it("keeps a waiting card's position instead of pushing it behind every newly-deferred card", () => {
    const queue = new ReleaseQueue();
    queue.enqueue(["A", "B", "C"]);
    queue.consume(new Set<string>());
    // The next pass defers the same population plus a newcomer: members are never re-stamped or re-appended.
    queue.enqueue(["A", "B", "C", "D"]);
    expect(queue.ids).toEqual(["A", "B", "C", "D"]);
    expect(queue.enqueue(["A", "B", "C"])).toBe(0);
  });

  it("reports the ids its ceiling refused rather than losing them", () => {
    const queue = new ReleaseQueue(3);
    expect(queue.enqueue(["A", "B", "C", "D", "E"])).toBe(2);
    expect(queue.ids).toEqual(["A", "B", "C"]);
    /*
    Counted on every pass, not lost: an id the memory bound cannot hold is the precondition under which the
    pass bound stops holding, and `fairness-dropped` is what makes that visible instead of inferred.
    */
    expect(queue.enqueue(["F"])).toBe(1);
    expect(queue.size).toBe(3);
  });

  it("drops ids that left the board, because an unevaluable head stops the queue advancing", () => {
    const queue = new ReleaseQueue();
    queue.enqueue(["A", "B", "C"]);
    expect(queue.prune(["A", "C"])).toEqual(["B"]);
    expect(queue.window(5)).toEqual(["A", "C"]);
    expect(queue.prune([])).toEqual(["A", "C"]);
    expect(queue.size).toBe(0);
  });

  it("ages only the cards that were already standing in the queue", () => {
    const queue = new ReleaseQueue();
    queue.enqueue(["A"]);
    queue.deferRemaining(); // A is deferred a second time
    queue.enqueue(["B"]); // B is deferred for the first time on that same pass
    expect(queue.waitingAtLeast(2, 10).map((entry) => entry.taskId)).toEqual(["A"]);
    expect(queue.waitingAtLeast(1, 10).map((entry) => entry.taskId)).toEqual(["A", "B"]);
    // Longest-waiting first, so a capped announcement never hands its slot to a newcomer.
    expect(queue.waitingAtLeast(1, 1)[0]!.taskId).toBe("A");
  });

  it("holds a whole realistic board without refusing a single id", () => {
    const queue = new ReleaseQueue();
    /*
    The precondition under which the pass bound holds is measurable, so it is asserted: the memory ceiling
    must sit above the waiting population the worst measured pass produced (873 candidates, 700 of them left
    unevaluated). An id the ceiling refuses is an id the bound stops covering, and the queue reports it.
    */
    expect(RELEASE_QUEUE_CAPACITY).toBeGreaterThan(873);
    const ids = Array.from({ length: 2_000 }, (_unused, index) => `C-${index}`);
    expect(queue.enqueue(ids)).toBe(0);
    expect(queue.size).toBe(2_000);
  });

  it("empties on clear, and the per-project registry empties on reset", () => {
    const queue = releaseQueueFor(PROJECT_ID);
    queue.enqueue(["A", "B"]);
    expect(queue.clear()).toBe(2);
    expect(queue.size).toBe(0);
    queue.enqueue(["C"]);
    resetReleaseQueues();
    expect(releaseQueueFor(PROJECT_ID).size).toBe(0);
  });
});

describe("hold-release sweep fairness window (RUFU-1064 Steps 1-2)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
  });

  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 AC1 — the acceptance bound):
  ORIGINAL SYMPTOM (field): 473 cards sat in `todo` with zero refusal evidence on a board whose pass line
  read `budget-truncated unevaluated=700, …, rotated-deferred=500, released=0` on every pass, and the bucket
  table showed 9 of 164 cards in the 800-999 id range and 3 of 58 above 1000 ever carrying a release
  episode.

  EXACT REPRODUCTION: a capacity-hold board BIGGER THAN THE ROTATION WINDOW — 520 candidates against a
  window of 500, the shape where a replaced window and a real queue disagree — a reservation leg that spends
  the budget, and every candidate refused so nothing drains the board. The deepest card by queue order is
  the one the old window could HOLD but never REACH: from pass 2 it is inside the window's set and behind
  its budget forever, which is exactly what no number on the summary line could distinguish.

  ASSERTION IT IS GONE: that card appears in `result.held` within `ceil(C / K) + 1` passes, K being the
  candidates a pass actually evaluated. Pre-change the loop runs to the bound and the card never appears.

  AC3 belongs to this fixture too: K is set here by the per-pass cost, the same lever `maxConcurrent`
  competes with. One more WIP slot grows K by the slots a lane has spare; on a board like this the deepest
  card waits ~C/K passes either way, so 4 → 5 moves the bound by a few passes and fixes nothing while the
  window is replaced whole. The recorded verdict is on the task log.
  */
  it("evaluates the deepest candidate within ceil(C/K)+1 passes on a board larger than the window", async () => {
    vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const CANDIDATES = 600;
    const DEEPEST = `C-${CANDIDATES - 1}`;
    const tasks = boards(CANDIDATES);
    const store = storeWith(tasks);
    const clock = { t: 1_000 };
    const deps = reservingDeps(clock, { budgetMs: 100, chargeMs: 5 });

    const first = await runHoldReleaseSweep(store, deps);
    const k = first.held.length;
    expect(k).toBeGreaterThan(0);
    const bound = Math.ceil(CANDIDATES / k) + 1;
    expect(heldOrder(first)).not.toContain(DEEPEST);

    let reachedOnPass = 0;
    let deepestQueueSeen = 0;
    for (let pass = 2; pass <= bound; pass += 1) {
      const result = await runHoldReleaseSweep(store, deps);
      expect(result.budgetTruncated).toBe(true);
      // The bound's own precondition, checked every pass: no id was refused for being too deep.
      expect(result.fairnessDroppedCount).toBeUndefined();
      deepestQueueSeen = Math.max(deepestQueueSeen, result.fairnessQueueCount ?? 0);
      if (heldOrder(result).includes(DEEPEST)) {
        reachedOnPass = pass;
        break;
      }
    }

    expect(reachedOnPass).toBeGreaterThan(0);
    expect(reachedOnPass).toBeLessThanOrEqual(bound);
    /*
    The number the replaced window could not represent at all: more cards waiting for a turn than the window
    could hold. Under the replaced shape that surplus did not exist - it was sliced away on the pass that
    measured it - which is precisely why `rotated-deferred=500` looked like health.
    */
    expect(deepestQueueSeen).toBeGreaterThan(500);
    expect(warn.mock.calls.map((call) => String(call[0])).some((line) => line.includes("fairness-queue="))).toBe(true);
  });

  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 1/2 — Hole B):
  A pass that dies in the PREAMBLE never built an ordered list, so it rotates nothing and never claimed to —
  but it also said nothing about the cards still standing in the queue, which is how a sweep that died
  inside `listTasks` looked identical on the line to one with no queue at all. The pending window must
  SURVIVE such a pass and be REPORTED by it, and `fairness-advanced=0` prints with the report because this
  pass examined nobody out of the queue: a field that disappears on zero cannot carry that news.
  */
  it("keeps and reports the pending queue when the pass truncates in the preamble", async () => {
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const tasks = boards(12);
    const clock = { t: 1_000 };

    // Pass 1 truncates inside the loop, so the cards it never reached are now standing in the queue.
    const first = await runHoldReleaseSweep(storeWith(tasks), reservingDeps(clock, { budgetMs: 10, chargeMs: 5 }));
    expect(first.budgetTruncated).toBe(true);
    expect(first.fairnessQueueCount).toBe(12 - first.held.length);

    /*
    Pass 2 blows the deadline during `listTasks` — a preamble truncation. The budget check that fires is the
    one before any ordering exists, so this pass has no tail to record and no window to rotate.
    */
    const preambleStore = storeWith(tasks);
    vi.mocked(preambleStore.listTasks).mockImplementation(async () => {
      clock.t += 10_000;
      return tasks;
    });
    const second = await runHoldReleaseSweep(preambleStore, { now: () => clock.t, budgetMs: 100 });
    expect(second.budgetTruncated).toBe(true);
    expect(second.fairnessQueueCount).toBe(12 - first.held.length);
    expect(second.fairnessAdvancedCount).toBe(0);
    const preambleLine = [...warn.mock.calls].map((call) => String(call[0])).find((l) => l.includes("fairness-queue="));
    expect(preambleLine).toContain("fairness-advanced=0");

    /*
    Pass 3: the queue SURVIVED pass 2 untouched — the cards the preamble never looked at are still the ones
    that go first, which is what "keep the pending window" means operationally.
    */
    const third = await runHoldReleaseSweep(storeWith(tasks), reservingDeps(clock, { budgetMs: 1_000, chargeMs: 0 }));
    expect(third.rotatedDeferredCount).toBe(12 - first.held.length);
  });

  it("ends the inversion on a pass that finishes inside its budget", async () => {
    const tasks = boards(6);
    const clock = { t: 1_000 };

    const truncated = await runHoldReleaseSweep(storeWith(tasks), reservingDeps(clock, { budgetMs: 10, chargeMs: 5 }));
    expect(truncated.budgetTruncated).toBe(true);
    expect(truncated.fairnessQueueCount).toBe(6 - truncated.held.length);

    const full = await runHoldReleaseSweep(storeWith(tasks), reservingDeps(clock, { budgetMs: 1_000, chargeMs: 0 }));
    expect(full.budgetTruncated).toBeUndefined();
    // Queue emptied by construction: the inversion is bounded to the passes that actually truncated.
    expect(full.fairnessQueueCount).toBeUndefined();
    expect(releaseQueueFor(PROJECT_ID).size).toBe(0);
    /*
    The deferred cards still LED this pass - the inversion is applied by the pass that carries the queue and
    retired by it, not skipped - and the two cards the truncated pass already examined go back to the plain
    queue positions they should have had.
    */
    expect(heldOrder(full)).toEqual(["C-002", "C-003", "C-004", "C-005", "C-000", "C-001"]);
  });

  it("shifts nothing but the absence of a queued card that left the board", async () => {
    const tasks = boards(6);
    const clock = { t: 1_000 };
    const store = storeWith(tasks);

    const truncated = await runHoldReleaseSweep(store, reservingDeps(clock, { budgetMs: 10, chargeMs: 5 }));
    expect(truncated.fairnessQueueCount).toBe(6 - truncated.held.length);

    /*
    One QUEUED card is archived between passes. An id nobody can evaluate must not hold a head slot: `prune`
    is what keeps the head from becoming a memorial, and the surviving deferred cards still lead.
    */
    const archived = truncated.fairnessQueueCount === 4 ? "C-002" : "C-003";
    tasks.splice(tasks.findIndex((candidate) => candidate.id === archived), 1);

    const after = await runHoldReleaseSweep(store, reservingDeps(clock, { budgetMs: 1_000, chargeMs: 0 }));
    expect(after.fairnessQueueCount).toBeUndefined();
    expect(heldOrder(after)).toEqual(["C-003", "C-004", "C-005", "C-000", "C-001"]);
  });

  /*
  FNXC:HoldReleaseFairWindow 2026-11-24-02:31 (RUFU-1064 Step 5 — Hole D):
  THE HOLE THE ADVANCEMENT PREDICATE ALONE DOES NOT CLOSE. The armed front partition (RUFU-807) sits AHEAD
  of the non-armed window, so a pass can spend its entire budget inside the armed partition and advance the
  non-armed queue by NOTHING while still printing `rotated-deferred=N` for the queue it never touched. That
  is a true statement about the window and a misleading one about the queue, and the honest response is to
  make the queue's stillness visible rather than to reorder partitions a different card owns:
  `fairness-advanced=0` prints on a truncated pass, and the cards standing in the queue get their own
  History line. So the pass bound above is stated for the queue's own population under a pass that reaches
  it, and a pass like this one is reported, not counted toward it.
  */
  it("reports that the non-armed queue advanced by nothing when the armed partition ate the budget", async () => {
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const armed = ["ARMED-1", "ARMED-2", "ARMED-3"];
    const tasks = [...armed.map((id) => holdCard(id)), ...boards(8, "N")];
    const store = storeWith(tasks, { armed });
    const clock = { t: 1_000 };

    // K = 1 and the armed partition leads: one armed card per pass, so the non-armed queue never gets a turn.
    const first = await runHoldReleaseSweep(store, reservingDeps(clock, { budgetMs: 5, chargeMs: 5 }));
    expect(first.budgetTruncated).toBe(true);
    expect(heldOrder(first)).toEqual(["ARMED-1"]);
    expect(first.armedPriorityCount).toBe(3);
    expect(first.fairnessQueueCount).toBe(8);

    /*
    Pass 2 is where the two numbers disagree: the non-armed cards are carried, in order, and reported as
    waiting at full depth…
    */
    const pass = await runHoldReleaseSweep(store, reservingDeps(clock, { budgetMs: 5, chargeMs: 5 }));
    expect(pass.rotatedDeferredCount).toBe(8);
    expect(pass.fairnessQueueCount).toBe(8);
    // …while advancing by nothing is what the queue must be able to say out loud.
    expect(pass.fairnessAdvancedCount).toBe(0);
    expect(warn.mock.calls.map((call) => String(call[0])).find((l) => l.includes("fairness-advanced=0"))).toBeDefined();
    // Two standing passes is one short of the horizon, so nothing may have been announced yet.
    expect(pass.neverEvaluatedAnnouncedCount).toBeUndefined();

    /*
    FNXC:HoldReleaseFairWindow 2026-11-24-06:20 (RUFU-1064 Code Review P1):
    Reporting the stillness is half of what a stuck queue owes. The other half is that the CARDS speak, and
    two passes could not show it: `NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES` is 3, so a card's first possible
    line is the third consecutive pass it stands unevaluated and this case stopped one pass short of its own
    evidence. The queue ages one pass per truncated pass, so three passes is when the horizon is crossed —
    and the stillness asserted above must still hold at that moment, because the whole point of Hole D is
    that nothing advances while the wait grows.

    The assertion is on the DEDUPE KEY the sweep asked the store to remember, not on a count: the count is
    what the P0 made lie (a store that had already written the key answered "no-op" and the pass still
    reported an announcement), and a key is the fact. The deepest card is named because a cap that stopped at
    the head of the queue — the exact failure — is invisible if you only look at card one.
    */
    const third = await runHoldReleaseSweep(store, reservingDeps(clock, { budgetMs: 5, chargeMs: 5 }));
    expect(third.fairnessAdvancedCount).toBe(0);
    expect(third.fairnessQueueCount).toBe(8);
    // The fixture's arithmetic, stated against the constant instead of assumed: the whole queue is over now.
    expect(releaseQueueFor(PROJECT_ID).waitingAtLeast(NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES, 100)).toHaveLength(8);

    /*
    Read LIVE from the mock's call list rather than into a snapshot array: the assertions below straddle
    another pass, and a snapshot taken before it would silently prove nothing about what that pass asked for.
    */
    const requestedKeys = () => vi
      .mocked(store.logEntryOnce)
      .mock.calls
      .map((call) => String((call[1] as { dedupeKey: string }).dedupeKey));
    const windowBucket = announceBucket(clock.t);
    expect(windowBucket).toBe(Math.floor(clock.t / WIP_ADMISSION_STALL_ANNOUNCE_WINDOW_MS));
    // The wait line lands on every queued card once the horizon passes, deepest position included.
    expect(third.neverEvaluatedAnnouncedCount).toBe(8);
    for (const id of boards(8, "N").map((task) => task.id)) {
      expect(requestedKeys()).toContain(`release-sweep-never-evaluated:${id}:${windowBucket}`);
    }
    // Nothing non-armed was examined, so no card has earned its retraction sentence yet…
    expect(requestedKeys().some((key) => key.startsWith("release-sweep-never-evaluated-resolved:"))).toBe(false);
    // …and Hole D still holds on the announcing pass: every card it examined was armed.
    expect([...heldOrder(pass), ...heldOrder(third)].every((id) => id.startsWith("ARMED-"))).toBe(true);

    /*
    One line per card per window, not one per pass. The queue keeps ageing and this pass is in the same
    window, so the sweep must ask for nothing new — the seam between Step 5's stillness and Step 3's bound,
    and the place where a cap charged to store CALLS instead of accepted WRITES shows up as silence below
    the head of the queue. Whether the queue advances on this particular pass is the armed partition's
    business and is deliberately not asserted here; the announcement's silence is the claim.
    */
    const fourth = await runHoldReleaseSweep(store, reservingDeps(clock, { budgetMs: 5, chargeMs: 5 }));
    expect(fourth.neverEvaluatedAnnouncedCount).toBeUndefined();
    expect(requestedKeys().filter((key) => key.startsWith("release-sweep-never-evaluated:"))).toHaveLength(8);
  });
});
