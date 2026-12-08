/*
FNXC:HoldReleasePostLoopBound 2026-11-30-14:40 (RUFU-1207 Step 3, AC2):
A hold-release pass had TWO budgets and only one of them was honoured. `SWEEP_BUDGET_MS` stopped the
candidate loop, and then the pass ran five write phases AFTER the loop that were attached to nothing:
starvation naming, the starvation-badge clear, the never-evaluated retraction, the never-evaluated
announcement, and the per-held-card WIP-admission publish. Their cost printed as `unattributed` and their
duration was unbounded. Measured on the board this defect starves (proj_9326d74a133b421a, 2026-11-25): pass
durations of 87 s to 2 117 s against a 10 000 ms budget, one pass reporting
`evaluate 1536439ms over 984 tasks (unattributed=1536439ms)` with `released=0` and `budgetOverrunMs` up to
1 535 275 — a pass that had already given up on evaluating anybody spent twenty more minutes writing.

This file is the bound, and it is written so that ONLY the bound can satisfy it:

1. THE BOUND IS ARITHMETIC, NOT AVERAGE. The clock is charged: `chargeMs` per reservation inside the
   scheduler-injected `reserveSlot`, `writeMs` per awaited post-loop write. A pass's charged wall time is
   therefore a number the fixture chose, and the assertion is
   `passTotal <= budgetMs + postLoopAllowanceMs + POST_LOOP_WRITE_CHUNK * slowestWrite`. The trailing term is
   the slice already in flight when the allowance expires — the sweep re-reads the clock BETWEEN slices, so
   one slice of writes always runs out — and it is exported rather than restated so this arithmetic cannot
   drift from the bound it measures.
2. THE COST IS NAMED, NOT MERELY BOUNDED. The buckets are read off the pass's DURABLE row, because a number
   that exists only in the process journal is not evidence: the row's `phaseMs` must carry a separate figure
   for every post-loop phase that ran, and the documented reconciliation
   `sum(named buckets) + unattributedMs === evaluateMs` must still hold. A post-loop phase whose cost fell
   outside the named set would break that equation, which is the same `unattributed` blind spot this card
   exists to close.
3. A WITHHELD PHASE SAYS SO. `postLoopWithheldByPhase` is keyed only by the five closed phase names and its
   values must sum to `postLoopWithheldCount`. A bound that silently drops work is indistinguishable from a
   store that had nothing to do.
4. A HEALTHY STORE IS UNTOUCHED. With free writes the same truncated pass must withhold NOTHING, so the
   bound cannot be paid for by silencing the diagnostics on every board.
5. A PASS THAT DIED IN THE PREAMBLE WRITES NOTHING. It returns before the post-loop budget exists, which is
   the only way its row can honestly state zero post-loop writes.

Fixture determinism follows `hold-release-sweep-fair-window.test.ts`: equal `createdAt` everywhere so ids
are queue order, and `result.held` — appended in evaluation order — IS the evaluation order.
*/
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep, POST_LOOP_PHASES, POST_LOOP_WRITE_CHUNK } from "../execution/hold-release.js";
import { releaseQueueFor, resetReleaseQueues } from "../execution/release-queue.js";


const WF = "custom:post-loop-bound-wf";
/** Queue and audit state key on the SWEEP PROJECT, not the store object — see RUFU-1064's own suite. */
const PROJECT_ID = "proj-post-loop-bound-test";

/** The five post-loop buckets, spelled as the summary line and the durable row spell them. */
/*
The withheld map's vocabulary is the producer's own exported constant, not a copy of it: a matcher that
re-types a closed set is a drift the test cannot see until the producer adds a sixth phase.
*/
const POST_LOOP_BUCKETS = POST_LOOP_PHASES;

/** One bucket window of the shared re-notify cooldown, so consecutive passes each get their own row. */
const AUDIT_WINDOW_MS = 6 * 60 * 60 * 1000;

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
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    columnMovedAt: "2026-01-01T00:00:00.000Z",
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
  } as Task;
}

/** `todo` is a capacity hold; `in-progress` has room so the refusal is admission's, not the pool's. */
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

/**
 * A store whose post-loop writes are CHARGED to the pass clock. Both writer seams are priced —
 * `updateTask` carries the starvation episode and the WIP-admission episode, `logEntryOnce` carries the
 * never-evaluated History line — so whichever phase runs, its awaited write costs what the fixture said.
 */
function chargedStore(
  tasks: Task[],
  clock: { t: number },
  opts: { writeMs: number; armed?: string[] },
): TaskStore {
  const selection = { workflowId: WF, stepIds: [] };
  const charge = () => { clock.t += opts.writeMs; };
  return {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 4 })),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const current = tasks.find((candidate) => candidate.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    }),
    logEntry: vi.fn(async () => { charge(); }),
    logEntryOnce: vi.fn(async () => { charge(); return true; }),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      charge();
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
}

/** The release leg spends the budget: one `reserveSlot` charge per candidate, and every one is refused. */
function chargingDeps(clock: { t: number }, budgetMs: number, chargeMs: number) {
  return {
    now: () => clock.t,
    budgetMs,
    reserveSlot: async () => {
      clock.t += chargeMs;
      return null;
    },
  };
}

const boards = (count: number): Task[] =>
  Array.from({ length: count }, (_unused, index) => holdCard(`C-${String(index).padStart(3, "0")}`));

/** The pass rows this store was asked to write, newest last, with their metadata typed as a record. */
function passRows(store: TaskStore): Array<Record<string, any>> {
  return (store.recordRunAuditEvent as Mock).mock.calls
    .map((call) => call[0] as { mutationType?: string; metadata?: Record<string, any> })
    .filter((row) => row.mutationType === "scheduler:hold-release-pass")
    .map((row) => row.metadata!);
}

const phaseOf = (row: Record<string, any>, name: string): number => (row.phaseMs as Record<string, number>)[name] ?? 0;

describe("hold-release post-loop bound (RUFU-1207 AC2)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    resetReleaseQueues();
  });

  it("holds a slow store inside budget + allowance, names each phase, and reports what it withheld", async () => {
    /*
    40 capacity-hold candidates, a 100 ms release budget spent at 5 ms a reservation (so ~20 evaluated and
    ~20 left standing), and every post-loop write priced at 300 ms. The publish fan-out alone could spend
    20 x 300 = 6 000 ms; the allowance is 2 000 ms, so the pass must stop at the allowance and SAY so.
    */
    const tasks = boards(40);
    const clock = { t: 1_000 };
    const store = chargedStore(tasks, clock, { writeMs: 300, armed: tasks.map((task) => task.id) });

    const passStart = clock.t;
    const result = await runHoldReleaseSweep(store, chargingDeps(clock, 100, 5));
    const passTotal = clock.t - passStart;

    expect(result.budgetTruncated).toBe(true);
    expect(result.held.length).toBeGreaterThan(0);

    // (1) the bound. The overshoot is exactly one slice of the slowest write: the allowance is re-read
    // BETWEEN slices, so a slice already started runs to its end, and `POST_LOOP_WRITE_CHUNK` is how many
    // writes that slice can carry. Exported precisely so this arithmetic reads off the real constant.
    const bound = 100 + (result.postLoopAllowanceMs ?? 0) + POST_LOOP_WRITE_CHUNK * 300;
    expect(passTotal).toBeLessThanOrEqual(bound);

    // (2) the writes it DID issue are counted, and stay inside that same bound.
    expect(result.postLoopWriteCount).toBeGreaterThan(0);
    expect(result.postLoopWriteCount! * 300).toBeLessThanOrEqual((result.postLoopAllowanceMs ?? 0) + POST_LOOP_WRITE_CHUNK * 300);

    // (3) the withheld tail is reported per phase, over the closed phase vocabulary only.
    expect(result.postLoopWithheldCount).toBeGreaterThan(0);
    const withheld = result.postLoopWithheldByPhase ?? {};
    expect(Object.keys(withheld).every((phase) => (POST_LOOP_BUCKETS as readonly string[]).includes(phase)))
      .toBe(true);
    /*
      Totality, not just membership: when a pass withholds anything, EVERY declared phase is keyed, zeros
      included. RUFU-372's counting rule is that an absent count means "nothing was asked", never "an empty
      pool", and a reader answering "which phase ran out?" from a missing key is reading a silence as a
      measurement.
      */
    expect(new Set(Object.keys(withheld))).toEqual(new Set(POST_LOOP_BUCKETS));
    expect(Object.values(withheld).reduce((sum, count) => sum + count, 0)).toBe(result.postLoopWithheldCount);
    expect(withheld["post-loop-publish"]).toBeGreaterThan(0);

    // (4) the cost is NAMED on the durable row, and the reconciliation still closes.
    const [row] = passRows(store);
    expect(row).toBeDefined();
    expect(phaseOf(row, "post-loop-starved")).toBeGreaterThan(0);
    const named = Object.values(row.phaseMs as Record<string, number>).reduce((sum, ms) => sum + ms, 0);
    expect(Math.abs(row.evaluateMs - named - row.unattributedMs)).toBeLessThanOrEqual(1);
  });

  it("withholds nothing on a healthy store, so the bound cannot be paid for by silencing the diagnostics", async () => {
    const tasks = boards(40);
    const clock = { t: 1_000 };
    const store = chargedStore(tasks, clock, { writeMs: 0, armed: tasks.map((task) => task.id) });

    const result = await runHoldReleaseSweep(store, chargingDeps(clock, 100, 5));

    expect(result.budgetTruncated).toBe(true);
    expect(result.postLoopWriteCount ?? 0).toBeGreaterThan(0);
    expect(result.postLoopWithheldCount).toBeUndefined();
    expect(result.postLoopWithheldByPhase).toBeUndefined();
    // A pass that withheld nothing still reports its own allowance, so the reader can tell "bounded" from
    // "not bounded at all".
    expect(passRows(store)[0].postLoopAllowanceMs).toBe(result.postLoopAllowanceMs);
  });

  it("runs all five post-loop phases, each with its own named bucket, across a board that ages cards", async () => {
    /*
    The fifth phase — the retraction that retires a card's "the sweep has not reached you" line once the
    sweep finally does — fires only for a queue member whose accumulated wait reaches the announcement
    threshold AND which is then evaluated. That state is reachable by pure rotation, but it takes a dozen
    passes to arrive and which pass it lands on is the weave's business; what is not the weave's business is
    a phase whose cost falls outside every named bucket. So the queue is seeded and aged to that state
    directly — the same `ReleaseQueue` the sweep itself drives, exported for exactly this — and the
    assertion is that one bounded run then exercises all five named buckets.

    The board is deliberately MIXED: four armed cards and twenty-six that are not. That split is what makes
    the phases reachable at all, and it is the sweep's own partition — the queue's deferred population and
    the starvation episode cover complementary halves (RUFU-807 names armed cards only; RUFU-1064's wait
    line covers the non-armed ones). An all-armed board announces nothing; an all-non-armed board names
    nothing; either extreme would leave two buckets unexercised while still printing a green line.
    */
    const tasks = boards(30);
    const clock = { t: 1_000 };
    const store = chargedStore(tasks, clock, { writeMs: 2, armed: tasks.slice(0, 4).map((task) => task.id) });
    const deps = chargingDeps(clock, 5, 5);

    const queue = releaseQueueFor(PROJECT_ID);
    queue.enqueue(tasks.map((task) => task.id));
    for (let aged = 0; aged < 3; aged += 1) queue.deferRemaining();

    const bucketsSeen = new Set<string>();
    let announced = 0;
    let resolved = 0;
    let passTotals = 0;
    let rowCursor = 0;
    for (let pass = 0; pass < 4; pass += 1) {
      const start = clock.t;
      const result = await runHoldReleaseSweep(store, deps);
      passTotals += clock.t - start;
      announced += result.neverEvaluatedAnnouncedCount ?? 0;
      resolved += result.neverEvaluatedResolvedCount ?? 0;
      const rows = passRows(store);
      for (const row of rows.slice(rowCursor)) {
        for (const name of POST_LOOP_BUCKETS) if (phaseOf(row, name) > 0) bucketsSeen.add(name);
      }
      rowCursor = rows.length;
      clock.t += AUDIT_WINDOW_MS;
    }

    // A pass under a 5 ms release budget can still only spend its own allowance plus one slice on writes.
    expect(passTotals).toBeLessThan(4 * (5 + 2_000 + POST_LOOP_WRITE_CHUNK * 2));
    expect(announced).toBeGreaterThan(0);
    expect(resolved).toBeGreaterThan(0);
    expect([...bucketsSeen].sort()).toEqual([...POST_LOOP_BUCKETS].sort());
  });

  it("performs zero post-loop writes on a pass the preamble truncated, and reports zero rather than an invented allowance", async () => {
    const tasks = boards(40);
    const clock = { t: 1_000 };
    const store = chargedStore(tasks, clock, { writeMs: 300, armed: tasks.map((task) => task.id) });

    // RUFU-1406: the reading phase runs under its own allowance now, so a preamble truncation is
    // spent by zeroing the ALLOWANCE (a zero release budget alone no longer touches the preamble -
    // examine gets a fresh budget and the pass would reach the loop and truncate there instead).
    const result = await runHoldReleaseSweep(store, { ...chargingDeps(clock, 0, 5), prefetchAllowanceMs: 0 });

    expect(result.budgetTruncated).toBe(true);
    expect(result.held).toEqual([]);
    // The result carries no post-loop figures at all: the budget never came into existence.
    expect(result.postLoopWriteCount).toBeUndefined();
    const [row] = passRows(store);
    expect(row.truncatedInPreamble).toBe(true);
    expect(row.postLoopWriteCount).toBe(0);
    expect(row.postLoopWithheldCount).toBe(0);
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.logEntryOnce).not.toHaveBeenCalled();
  });
});
