/*
FNXC:HoldReleaseFairnessCoverage 2026-12-07-10:24 (RUFU-1296 Step 3):

The pass's own field numbers put its overrun in the post-loop publish fan-out, not in the candidate loop.
Two RunFusion passes of `proj_9326d74a133b421a` on 2026-12-07, read from
`journalctl --user -u fusion-engine.service`:

  pass A  16 731 ms  prompt=3680 workitem=5285 post-loop-publish=6718 unattributed=9     budgetOverrunMs=6731
  pass B  30 290 ms  slot=5619 prompt=3811 workitem=2129 post-loop-publish=7632 unattributed=10288  budgetOverrunMs=20290

Pass A's overrun (6 731 ms) is, to 13 ms, the publish phase (6 718 ms), with `held=8`. So the pass spent its
whole release budget in the loop, then spent TWO-AND-A-THIRD TIMES its post-loop allowance
(`POST_LOOP_ALLOWANCE_MS = 2 000`) publishing refusal markers for eight cards it had already refused.

The mechanism is the one RUFU-1311 named for the starvation-naming leg — "a bound that bounds the second
slice onward while the first is unconditional is not a bound" — and it survived RUFU-1311 in exactly one
place, because that leg was fixed by routing it through `runPostLoopSlices` and this fan-out never went
through that helper. The publish loop reads `postLoop.expired()` per item, which is a bound on the
ALLOWANCE ALREADY SPENT, so it can only report an overrun after paying for it. It never reads
`writesAffordableByAllowance(remainingAllowanceMs())` — so it starts a publish whose own cost exceeds what
the allowance has left — and it never calls `observeSliceCost`, so the carried per-write estimate stays
`0` forever on a pass whose only post-loop work is publishing, which makes
`writesAffordableByAllowance` answer `Infinity` for every later pass too. The bound is therefore blind on
both sides: it cannot price a publish, and it cannot learn what one costs.

These cases pin the narrowed contract: a publish starts only when the remaining allowance can be believed
to pay for it, the publish phase's own cost stops exceeding the allowance it is bounded by, and the phase
that dominates the overrun teaches the estimator its real per-write price. `POST_LOOP_ALLOWANCE_MS` is NOT
widened, `MAX_POST_LOOP_WRITES_PER_PASS` is NOT lowered, and no new constant is introduced — the fix reuses
the two bounds RUFU-1207 and RUFU-1311 already built and simply applies them to the phase that was left out.

The healthy-store case is the no-regression half and it is load-bearing: `wip-admission-park.ts`'s episode is
the INPUT to RUFU-558's refusal cooldown, so a withheld publish re-costs a release attempt on the next pass.
A fixture with cheap writes must therefore see every publish go out and NOTHING withheld, or this bound would
be paid for by re-running releases.
*/
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import {
  POST_LOOP_PHASES,
  postLoopObservedWriteCostMs,
  resetHoldReleaseInstrumentation,
  runHoldReleaseSweep,
} from "../execution/hold-release.js";
import { resetReleaseQueues } from "../execution/release-queue.js";

const WF = "custom:publish-write-bound-wf";
/*
Queue, episode, and audit state key on the SWEEP PROJECT, not the store object — see RUFU-1064's suite. The
pass-row dedupe does too (`holdReleasePassAuditBuckets` is keyed `<project>:truncated` over a 6 h window),
so the two passes that need their OWN row run under their OWN project ids: one shared id would let the
warm-up pass claim the window and leave the measured pass with no row to read, which is a dedupe artefact
and not a statement about the bound.
*/
const WARM_PROJECT_ID = "proj-rufu-1296-publish-bound-warm";
const MEASURED_PROJECT_ID = "proj-rufu-1296-publish-bound";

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

/**
 * `todo` releases on capacity and the pool is full, so EVERY evaluated card lands on `result.held` and the
 * publish fan-out is the pass's whole post-loop population.
 */
function capacityIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limit: 1 } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

/**
 * A store whose awaited writes charge the pass clock. `updateTask` is the seam `publishWipAdmissionHold`
 * reaches through `recordWipAdmissionPark`, and it is the ONLY writer these fixtures make reachable: the
 * board is entirely NON-armed so the starvation-naming leg has nobody to name, no card carries a starvation
 * episode so the badge-clear leg has nobody to clear, and the fairness queue starts empty and is drained as
 * the pass evaluates, so the retraction and announcement legs have nobody to speak about. Every millisecond
 * the post-loop spends is therefore the publish phase's, which is what makes `phaseMs` a measurement rather
 * than a mixture.
 */
function chargingStore(tasks: Task[], clock: { t: number }, writeMs: number, projectId: string): TaskStore {
  const selection = { workflowId: WF, stepIds: [] };
  return {
    getWorkflowSettingsProjectId: () => projectId,
    getSettings: vi.fn(async () => ({ maxConcurrent: 1 })),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const current = tasks.find((candidate) => candidate.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    }),
    logEntry: vi.fn(async () => { clock.t += writeMs; }),
    logEntryOnce: vi.fn(async () => { clock.t += writeMs; return true; }),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      clock.t += writeMs;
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
  } as unknown as TaskStore;
}

/** The release leg spends the budget: one `reserveSlot` charge per candidate, every candidate refused. */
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

/** The one `scheduler:hold-release-pass` row this store was asked to write. */
function passRow(store: TaskStore): Record<string, any> {
  const rows = (store.recordRunAuditEvent as Mock).mock.calls
    .map((call) => call[0] as { mutationType?: string; metadata?: Record<string, any> })
    .filter((row) => row.mutationType === "scheduler:hold-release-pass")
    .map((row) => row.metadata!);
  expect(rows.length, "a truncating pass owes exactly one pass row").toBe(1);
  return rows[0]!;
}

describe("hold-release publish fan-out is priced before it is started (RUFU-1296 Step 3)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    resetReleaseQueues();
  });

  /**
   * 40 capacity-hold cards, a 100 ms release budget consumed at 5 ms a reservation (≈20 evaluated, ≈20 left
   * standing), and every awaited write priced at 900 ms — the field's 6 718 ms / 8 publishes. Two
   * publishes fit the 2 000 ms allowance and a third does not: the pass must stop AT the boundary instead of
   * starting the third and reporting the overrun afterwards.
   */
  const EXPENSIVE_WRITE_MS = 900;

  function expensiveBoard(projectId = MEASURED_PROJECT_ID) {
    const tasks = boards(40);
    const clock = { t: 1_000 };
    const store = chargingStore(tasks, clock, EXPENSIVE_WRITE_MS, projectId);
    return { tasks, clock, store };
  }

  it("does not start a publish the remaining allowance cannot pay for", async () => {
    /*
    Pass 1 has no cost evidence and publishes blind — the documented first-pass blind spot. Pass 2 runs on
    the estimate pass 1 left behind, and that is where the bound must bite: the publish phase's charged time
    stays INSIDE the allowance it is bounded by. This is the case observed red before the product change; on
    the pre-fix fan-out the phase spends 3 x 900 = 2 700 ms against a 2 000 ms allowance because the only
    check it makes is on allowance ALREADY SPENT.
    */
    const first = expensiveBoard(WARM_PROJECT_ID);
    await runHoldReleaseSweep(first.store, chargingDeps(first.clock, 100, 5));

    const second = expensiveBoard(MEASURED_PROJECT_ID);
    const result = await runHoldReleaseSweep(second.store, chargingDeps(second.clock, 100, 5));

    expect(result.budgetTruncated, "the release budget must die in the loop so the post-loop bound is the live one")
      .toBe(true);
    expect(result.held.length, "the fan-out needs a population, or the bound has nothing to bound").toBeGreaterThan(2);

    const row = passRow(second.store);
    const publishMs = (row.phaseMs as Record<string, number>)["post-loop-publish"] ?? 0;
    expect(publishMs, "the publish fan-out must run, or this asserts nothing").toBeGreaterThan(0);
    expect(result.postLoopAllowanceMs).toBe(2_000);
    expect(
      publishMs,
      "a priced bound may not start a write it cannot finish: the phase's own charged cost must stay inside the allowance",
    ).toBeLessThanOrEqual(result.postLoopAllowanceMs!);
  });

  it("teaches the carried per-write estimate what a publish costs", async () => {
    /*
    The estimator is the bound's other half. A phase that never reports its price keeps
    `writesAffordableByAllowance` at `Infinity` for every phase that reads it, so the publish fan-out is not
    merely unbounded itself — while it runs, it makes the pass-wide estimate blind for the whole pass.
    */
    expect(postLoopObservedWriteCostMs()).toBe(0);
    const board = expensiveBoard();
    await runHoldReleaseSweep(board.store, chargingDeps(board.clock, 100, 5));

    expect(
      postLoopObservedWriteCostMs(),
      "a completed publish must leave a cost estimate behind, exactly as a sliced phase does",
    ).toBeGreaterThanOrEqual(EXPENSIVE_WRITE_MS);
    /*
    Deliberately a floor, not an equality: one publish leg is the episode write plus its History mirror, so
    the figure this phase contributes to the SHARED estimate is the whole leg. Naming the exact multiple
    would couple this test to how many writes `recordWipAdmissionPark` happens to issue, and that number is
    the park module's business, not the bound's.
    */
  });

  it("reports every publish the bound refused, so withheld work is never silent", async () => {
    const board = expensiveBoard(WARM_PROJECT_ID);
    const result = await runHoldReleaseSweep(board.store, chargingDeps(board.clock, 100, 5));

    expect(result.postLoopWithheldCount, "a pass that withheld publishes must say it withheld").toBeGreaterThan(0);
    const withheld = result.postLoopWithheldByPhase ?? {};
    // Totality over the closed vocabulary: an absent count means "nothing was asked", never "nothing refused".
    expect(new Set(Object.keys(withheld))).toEqual(new Set(POST_LOOP_PHASES));
    expect(Object.values(withheld).reduce((sum, count) => sum + count, 0)).toBe(result.postLoopWithheldCount);
    expect(withheld["post-loop-publish"], "the refused publishes are named as the publish phase's own").toBeGreaterThan(0);
    const published = (board.store.updateTask as Mock).mock.calls.length;
    expect(
      published + withheld["post-loop-publish"],
      "the bound may move a publish out of this pass, never out of existence",
    ).toBe(result.held.length);
  });

  it("withholds nothing on a healthy store, because a withheld publish re-costs a release attempt", async () => {
    /*
    `wip-admission-park.ts`'s episode feeds `wipAdmissionReleaseAttemptIsCooling`, so a card whose publish is
    withheld pays readiness probes, `reserveSlot`, and the in-transaction move again next pass. A bound that
    bit a healthy store would be paid for in release attempts, which is the trade RUFU-1207 already refused.
    */
    const tasks = boards(40);
    const clock = { t: 1_000 };
    const store = chargingStore(tasks, clock, 5, MEASURED_PROJECT_ID);
    const result = await runHoldReleaseSweep(store, chargingDeps(clock, 100, 5));

    expect(result.budgetTruncated).toBe(true);
    expect(result.held.length).toBeGreaterThan(2);
    expect(
      (store.updateTask as Mock).mock.calls.length,
      "cheap writes must all go out",
    ).toBe(result.held.length);
    expect(result.postLoopWithheldCount, "a healthy store must not have its markers withheld").toBeUndefined();
    expect(result.postLoopWithheldByPhase).toBeUndefined();
  });
});
