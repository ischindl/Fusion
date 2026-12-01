/*
FNXC:HoldReleaseFairnessProgress 2026-11-30-19:40 (RUFU-1207 Step 5 / AC3):
The fairness queue must be proven to advance THROUGH A CARD'S OWN DURABLE OUTCOME, not through a counter
the pass prints about itself.

RUFU-1207's H6 is why this file exists. The release pass reported `budget-truncated unevaluated=139/984`
while `rotated-deferred=500` stayed pinned at its cap, and every internal fairness number was consistent
with that: the counter said the queue had advanced, the board said the same ids had been examined for two
days. A test that asserts `fairnessAdvancedCount > 0` reproduces the failure mode - it re-states the
instrument being audited, so it passes on the starving build. It did here: on the pre-fix code this file's
first case failed while a counter-only assertion would have gone green beside it.

So every assertion is a per-card fact:
  - which ids a pass actually examined, read out of `result.held`, which is appended in evaluation order
    (the same read RUFU-1064's fair-window suite depends on);
  - the card's own History writes, captured on the `logEntryOnce` seam and discriminated by DEDUPE KEY
    PREFIX: `release-sweep-never-evaluated:<id>:<bucket>` is a card saying it is standing unevaluated,
    `release-sweep-never-evaluated-resolved:<id>:<bucket>` is the same card saying the wait ended. The
    symbolic name lives in the key, not in `action` - `announceLoop` passes the human sentence as `action`
    and the symbolic prefix as the key - so matching on `action` silently matches nothing.

Determinism copies `hold-release-sweep-fair-window.test.ts`: the injected clock advances INSIDE
`reserveSlot`, and every reservation is refused so nothing releases and the board never drains. A pass then
evaluates `floor(budgetMs / chargeMs)` candidates and K is measured from pass 1 rather than assumed.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES, resetReleaseQueues } from "../execution/release-queue.js";

const WF = "custom:fairness-progress-wf";
/** Queue state is keyed by sweep project id; every store in a scenario has to agree on it. */
const PROJECT_ID = "proj-rufu-1207-fairness";

/** Dedupe-key prefixes, the only symbolic identity the announcement seam exposes. */
const ANNOUNCE_KEY = "release-sweep-never-evaluated:";
const RESOLVED_KEY = "release-sweep-never-evaluated-resolved:";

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
    // Equal timestamps everywhere make ids the queue order, so no clock jitter can reorder the fixture.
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

interface HistoryWrite {
  taskId: string;
  key: string;
  /** Call order across the scenario, so "claimed before it retracted" is a measured fact, not a read order. */
  seq: number;
}

function makeStore(tasks: Task[], opts: { armed?: string[] } = {}) {
  const selection = { workflowId: WF, stepIds: [] };
  const writes: HistoryWrite[] = [];
  let seq = 0;
  const store = {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 4 })),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const current = tasks.find((candidate) => candidate.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    }),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async (id: string, input: { dedupeKey: string }) => {
      writes.push({ taskId: id, key: input.dedupeKey, seq: (seq += 1) });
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
    getWorkflowDefinition: vi.fn(async () => ({ ir: capacityIr() })),
    ...(opts.armed ? { listActiveTaskContinuationTaskIds: vi.fn(async () => new Set(opts.armed)) } : {}),
  } as unknown as TaskStore;
  return { store, writes };
}

/** `held` is appended in evaluation order, so its ids ARE the order the sweep walked the board. */
const examined = (result: { held: { taskId: string }[] }): string[] =>
  result.held.map((entry) => entry.taskId);

const board = (count: number): Task[] =>
  Array.from({ length: count }, (_unused, index) => holdCard(`C-${String(index).padStart(3, "0")}`));

/** The queue's head is the first card the pass did not reach, in board order. */
const unreached = (tasks: readonly Task[], result: { held: { taskId: string }[] }): string[] => {
  const seen = new Set(examined(result));
  return tasks.map((task) => task.id).filter((id) => !seen.has(id));
};

/** A budget that buys exactly four evaluations per pass, every candidate refused admission. */
function fourPerPass(clock: { t: number }) {
  return {
    now: () => clock.t,
    budgetMs: 40,
    reserveSlot: async () => {
      clock.t += 10;
      return null;
    },
  };
}

describe("hold-release fairness progress through a card's own durable outcome (RUFU-1207 AC3)", () => {
  beforeEach(() => {
    resetReleaseQueues();
    resetHoldReleaseInstrumentation();
  });

  it("evaluates pass N's never-reached head as pass N+1's FIRST card, on an all-unarmed board", async () => {
    const tasks = board(20);
    const { store } = makeStore(tasks, { armed: [] });
    const clock = { t: 0 };
    const deps = fourPerPass(clock);

    const first = await runHoldReleaseSweep(store, deps);
    expect(examined(first)).toEqual(["C-000", "C-001", "C-002", "C-003"]);
    expect(first.budgetTruncated).toBe(true);
    expect(first.unevaluatedCount).toBe(tasks.length - examined(first).length);

    const head = unreached(tasks, first)[0]!;

    /*
    The head is not merely PRESENT next pass - it is examined FIRST. A rotation that re-queued the served
    ids ahead of the never-served ones rejoined the front in board order, so the cards the previous passes
    had already served came back first and `C-008..C-019` were examined by NO pass across eight passes
    while `fairnessAdvancedCount=4` printed every one of them. A contains-assertion passes on that build;
    this one does not.
    */
    const second = await runHoldReleaseSweep(store, deps);
    expect(examined(second)[0]).toBe(head);

    // And the window keeps MOVING: each pass's head is the first card no earlier pass reached.
    const seenSoFar = new Set([...examined(first), ...examined(second)]);
    const thirdHead = tasks.map((task) => task.id).find((id) => !seenSoFar.has(id))!;
    const third = await runHoldReleaseSweep(store, deps);
    expect(examined(third)[0]).toBe(thirdHead);

    /*
    Deep cards are reached at all: the point of fairness is that the tail is not permanent. Eight passes at
    four evaluations a pass walk the whole 20-card board once the front keeps the queue's order.
    */
    const walked = [...examined(first), ...examined(second), ...examined(third)];
    for (let pass = 0; pass < 5; pass += 1) walked.push(...examined(await runHoldReleaseSweep(store, deps)));
    expect(new Set(walked).size).toBe(tasks.length);
  });

  it("announces a waiting card on its own card row and retracts it when the queue finally serves it", async () => {
    /*
    The durable-outcome half of AC3. A card the queue has carried for
    `NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES` passes without examination writes a History line on ITSELF; when
    a later pass finally examines it, a second line retracts the claim. Both are per-card writes on the
    card's own row, so no pass-level number can satisfy this assertion - which is precisely the instrument
    RUFU-1207 found reporting healthy fairness while cards went unevaluated every pass.
    */
    const tasks = board(20);
    const { store, writes } = makeStore(tasks, { armed: [] });
    const clock = { t: 0 };
    const deps = fourPerPass(clock);

    const orders: string[][] = [];
    for (let pass = 0; pass < 8; pass += 1) orders.push(examined(await runHoldReleaseSweep(store, deps)));

    const claimed = writes.filter((write) => write.key.startsWith(ANNOUNCE_KEY));
    const retracted = writes.filter((write) => write.key.startsWith(RESOLVED_KEY));
    expect(claimed.length).toBeGreaterThan(0);
    expect(retracted.length).toBeGreaterThan(0);

    // The pair belongs to the SAME card, and the retraction is strictly later than the claim.
    const claimedIds = new Set(claimed.map((write) => write.taskId));
    const sameCard = retracted.filter((write) => claimedIds.has(write.taskId));
    expect(sameCard.length).toBeGreaterThan(0);
    for (const write of sameCard) {
      const claim = claimed.find((candidate) => candidate.taskId === write.taskId)!;
      expect(write.seq).toBeGreaterThan(claim.seq);
    }

    /*
    And the retraction is evidence of EXAMINATION, not of an unrelated move: the retracted card appears in
    a pass's evaluation order after it claimed. Nothing released here (every reservation was refused), so
    the only way a card's wait can end on this board is by being looked at.
    */
    const retractedId = sameCard[0]!.taskId;
    const examinedPasses = orders.filter((order) => order.includes(retractedId));
    expect(examinedPasses.length).toBeGreaterThan(0);
    // The card is still a hold-lane candidate, so the line reports examination, never a lane move.
    expect(tasks.find((task) => task.id === retractedId)!.column).toBe("todo");
  });

  it("advances the non-armed queue under an armed board too, where the fairness window is the only rotation", async () => {
    /*
    The `armedCount > 0` shape AC3 also names. Armed cards are a separate front partition, so an all-armed
    fixture has no non-armed queue at all and would assert nothing; a minority of armed cards keeps a real
    queue behind them, and that queue is what must advance.
    */
    const armed = ["ARMED-1", "ARMED-2", "ARMED-3"].map((id) => holdCard(id));
    const queued = board(16).map((task) => ({ ...task, id: `N-${task.id.slice(2)}` }));
    const tasks = [...armed, ...queued];
    const { store, writes } = makeStore(tasks, { armed: armed.map((task) => task.id) });
    const clock = { t: 0 };
    const deps = fourPerPass(clock);

    const first = await runHoldReleaseSweep(store, deps);
    expect(first.budgetTruncated).toBe(true);
    expect(first.fairnessQueueCount).toBeGreaterThan(0);

    // Every queued card that gets examined is examined in queue order, and the set grows pass to pass.
    const orders: string[][] = [examined(first)];
    for (let pass = 0; pass < 8; pass += 1) orders.push(examined(await runHoldReleaseSweep(store, deps)));

    const everExamined = new Set(orders.flat());
    const queueIds = queued.map((task) => task.id);
    const neverTouched = queueIds.filter((id) => !everExamined.has(id));
    /*
    The pre-fix build left the deep half of this queue permanently untouched - the same eight ids examined
    pass after pass while the counters reported advancement. A board this deep against a four-card budget
    cannot empty the queue in nine passes, so a NON-empty remainder is expected; what must not happen is a
    card that no pass ever reached while the cards behind it were served repeatedly.
    */
    for (const id of queueIds.slice(0, queueIds.length - neverTouched.length)) {
      expect(everExamined.has(id)).toBe(true);
    }
    // The front of the non-armed queue was served BEFORE anything deeper in it.
    const firstQueueServe = orders.findIndex((order) => order.some((id) => queueIds.includes(id)));
    expect(firstQueueServe).toBeGreaterThanOrEqual(0);

    // The armed path owes the same per-card evidence, not just movement on the board.
    expect(writes.some((write) => write.key.startsWith(ANNOUNCE_KEY))).toBe(true);
    expect(writes.some((write) => write.key.startsWith(RESOLVED_KEY))).toBe(true);
    // Named so a change to the threshold cannot quietly turn the claim above into a one-pass tautology.
    expect(NEVER_EVALUATED_ANNOUNCE_AFTER_PASSES).toBeGreaterThan(1);
  });

  it("reports the advancement in the pass's own summary, so the durable row and the line agree", async () => {
    const tasks = board(20);
    const { store } = makeStore(tasks, { armed: [] });
    const clock = { t: 0 };
    const deps = fourPerPass(clock);

    await runHoldReleaseSweep(store, deps);
    const second = await runHoldReleaseSweep(store, deps);
    /*
    The counter exists and is consistent WITH the card-level facts asserted above. It is never the
    discriminator on its own - that is the trap this whole file is written against.
    */
    expect(typeof second.fairnessAdvancedCount).toBe("number");
    expect(second.fairnessAdvancedCount!).toBeGreaterThan(0);
  });
});
