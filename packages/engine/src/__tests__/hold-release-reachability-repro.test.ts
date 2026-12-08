/*
FNXC:HoldReleaseReachability 2026-12-03-23:58 (RUFU-1311 follow-up repro):

Diagnostic pair for a measured production shape. RunFusion had 89 cards that are eligible on every
card-side predicate (planned, Plan Review row `passed`, no pause, no unmet dependency, no error class,
no operator park) while the project's `maxConcurrent` was 27 and only ~11 slots were claimed. The
release sweep is the ONLY mover across the hold → wip seam, so the question this file answers is
narrow and falsifiable: does the seam refuse those cards, or does it never reach them?

Three probes, each isolating one variable:
  P1 capability — one satisfied card, free capacity, nothing else on the board. If this does not
     release, the seam itself is broken and ordering is irrelevant.
  P2 granting evidence — a card whose Plan Review is NOT satisfied and that has no `kind = task`
     continuation. The gate grants such a release only on an ACTIVE capacity-wait continuation row,
     so with no row at all the refusal must be permanent, not per-pass. This is the 300-card shape.
  P3 reach — a production-shaped backlog (hundreds of eligible cards in the hold column) under a
     deadline the pass cannot satisfy. Asserts what the truncation drops: the OLDEST eligible card
     is the one the production board shows stuck for days.

Store fixture deliberately exposes `listWorkflowWorkItemsForTask` even when it returns [], because
its absence and its emptiness take DIFFERENT branches in the plan-review gate (hold-release.ts:849
vs :855) and conflating them would make this file prove nothing.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { runHoldReleaseSweep, resetHoldReleaseInstrumentation } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:reachability";
const INTAKE = "triage";
const HOLD = "todo";
const WIP = "in-progress";
const COMPLETE = "done";

/** Built-in coding shape: intake and hold are separate, and the HOLD ROLE lives in `todo`. */
function ir(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [
      { id: "plan", kind: "prompt", column: HOLD },
      { id: "plan-review", kind: "prompt", column: HOLD },
      { id: "execute", kind: "prompt", column: WIP },
      { id: "end", kind: "end", column: COMPLETE },
    ],
    edges: [
      { from: "plan", to: "plan-review", condition: "success" },
      { from: "plan-review", to: "execute", condition: "success" },
      { from: "execute", to: "end", condition: "success" },
    ],
    columns: [
      { id: INTAKE, name: "Triage", traits: [{ trait: "intake" }] },
      {
        id: HOLD,
        name: "Planning",
        traits: [{ trait: "hold", config: { release: "capacity" } }, { trait: "reset-on-entry" }],
      },
      { id: WIP, name: "In progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: COMPLETE, name: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

const PLAN_REVIEW_RESULT = {
  workflowStepId: "plan-review",
  status: "passed",
  verdict: "APPROVE",
  phase: "pre-merge",
  reviewKind: "plan",
  source: "optional-group",
  startedAt: "2026-11-20T01:11:51.664Z",
  completedAt: "2026-11-20T01:16:34.846Z",
};

/** A card exactly as the production rows look: planned, approved, waiting in the hold column. */
function card(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: id,
    description: "d",
    column: HOLD,
    status: null,
    dependencies: [],
    steps: [{ name: "Preflight", status: "pending" }, { name: "Do the work", status: "pending" }],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    columnMovedAt: "2026-11-01T00:00:00.000Z",
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
    workflowStepResults: [PLAN_REVIEW_RESULT],
    ...over,
  } as unknown as Task;
}

function storeWith(tasks: Task[], workItemsFor: (id: string) => Array<Record<string, unknown>>): TaskStore {
  const selection = { workflowId: WF, stepIds: [] };
  return {
    getSettings: vi.fn(async () => ({ maxConcurrent: 27 })),
    listTasks: vi.fn(async () => tasks),
    getTask: vi.fn(async (id: string) => tasks.find((t) => t.id === id) ?? null),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const cur = tasks.find((t) => t.id === id)!;
      cur.column = column;
      return { task: cur, moved: true };
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: ir() })),
    listWorkflowWorkItemsForTask: vi.fn(async (id: string) => workItemsFor(id)),
  } as unknown as TaskStore;
}

const report = (label: string, value: unknown): void => {
  process.stdout.write(`REPRO ${label}: ${JSON.stringify(value)}\n`);
};

describe("hold-release reachability for an eligible card", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  it("P1 capability: releases a satisfied hold-column card that has no continuation row", async () => {
    const held = card("SAT-1");
    const store = storeWith([held], () => []);

    const result = await runHoldReleaseSweep(store, { now: () => 1_000_000 });
    report("P1", { released: result.released, held: result.held, column: held.column });

    expect(result.released).toEqual(["SAT-1"]);
    expect(held.column).toBe(WIP);
  });

  it("P2 granting evidence: a card with no Plan Review result and no continuation is refused", async () => {
    const unreviewed = card("UNREV-1", { workflowStepResults: [] } as Partial<Task>);
    const store = storeWith([unreviewed], () => []);

    const result = await runHoldReleaseSweep(store, { now: () => 1_000_000 });
    report("P2", { released: result.released, held: result.held, column: unreviewed.column });

    expect(result.released).not.toContain("UNREV-1");
    expect(unreviewed.column).toBe(HOLD);
  });

  it("P3a a pass that dies before the board read refuses to claim a count it never measured", async () => {
    /*
    FNXC:HoldReleaseReachability 2026-12-03-23:58:
    The journal line this pins is the production one:
      `… 10721ms (prefetch 10721ms, evaluate 0ms over 0 tasks … scanned=0 … budget-truncated unevaluated=0`
    A pass whose deadline is gone before `listTasks` returns takes the `logPreambleTruncation(0)` arm, so
    the line says zero cards were left standing while the board behind it holds hundreds of eligible
    cards, and the rotation never runs — the fairness cursor cannot advance in a pass that built no
    ordered list. 11 of 37 RunFusion passes looked like this in one 3 h window, which is why the oldest
    eligible card can wait days while `fairness-queue` prints a number nobody is draining.
    */
    const backlog = Array.from({ length: 200 }, (_unused, i) => card(`B-${i}`));
    const store = storeWith(backlog, () => []);

    // RUFU-1406: the reading phase runs under its own allowance now, so a blind pass is spent by
    // zeroing the ALLOWANCE (budgetMs alone no longer touches the preamble).
    const dead = await runHoldReleaseSweep(store, { now: () => 1_000_000, budgetMs: 0, prefetchAllowanceMs: 0 });
    report("P3a", {
      unevaluated: dead.unevaluatedCount,
      released: dead.released,
      heldCount: dead.held.length,
      rotated: dead.rotatedDeferredCount,
      backlogSize: backlog.length,
    });

    /*
    FNXC:HoldReleasePreambleBlindness 2026-12-04-01:05 (RUFU-1311): this assertion used to pin `0`, which is
    the number an EMPTY BOARD prints. 11 of 37 RunFusion passes in one window printed it while 444 eligible
    cards stood behind them, so the log line could not distinguish "nothing waiting" from "we never looked".
    The pass now reports the absence (`preambleBeforeBoardRead`) and quotes the last honest scan as stale.
    */
    expect(dead).not.toHaveProperty("unevaluatedCount");
    expect(dead.preambleBeforeBoardRead).toBe(true);
    expect(dead.released).toEqual([]);
    expect(dead.held).toEqual([]);
    const blindLine = (schedulerLog.warn as unknown as { mock: { calls: unknown[][] } }).mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("budget-truncated"));
    expect(blindLine[blindLine.length - 1]).toContain("unevaluated=unknown(lastScanned=never)");
  });

  it("P3b a saturated lane still gives every eligible card its turn", async () => {
    /*
    FNXC:HoldReleaseReachability 2026-12-04-00:20:
    The first version of this probe reused ONE store across a calibration loop and the measured run, so the
    calibration passes released 27 cards into the WIP lane and those cards then left the candidate set. The
    "27 of 106 never decided" number it printed was therefore an artifact of the harness, not a finding, and
    it is withdrawn. The honest experiment fixes the variable the production board is actually in: the WIP
    lane is ALREADY full and stays full (27 occupants, nothing finishes), so no card can ever be released.
    The only thing the sweep can still do is evaluate a card and tell it `downstream-full`, and the fairness
    question is whether every eligible card ever gets that turn.
    */
    const armedCount = Number(process.env.REPRO_ARMED ?? 5);
    const armedIds = new Set(Array.from({ length: armedCount }, (_u, i) => `ARM-${i + 1}`));
    const capacityWait = [{ kind: "task", state: "held", waitReason: "capacity", sourceColumn: HOLD, nodeId: "plan-review" }];
    const target = card("TAIL-1", { createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" });
    const armed = [...armedIds].map((id) => card(id));
    const rest = Array.from({ length: 100 }, (_unused, i) =>
      card(`TAIL-${i + 2}`, { createdAt: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z` }));
    // The lane is saturated by cards that are NOT candidates, so no release can ever succeed.
    const occupants = Array.from({ length: 27 }, (_unused, i) =>
      card(`SEAT-${i}`, { column: WIP, status: "running" } as Partial<Task>));
    const backlog = [target, ...armed, ...rest, ...occupants];

    // A FRESH store per measurement: the queue is module-global, so the instrumentation reset and the
    // store must be built together or one run's releases are the next run's candidate set.
    const measure = async (budgetMs: number, maxPasses: number, withArmed = true, probe = false) => {
      resetHoldReleaseInstrumentation();
      const store = storeWith(
        withArmed ? backlog : [target, ...rest, ...occupants],
        (id) => (withArmed && armedIds.has(id) ? capacityWait : []),
      );
      let calls = 0;
      const now = () => 1_000_000 + (calls += 1) * 5;
      const seen = new Set<string>();
      const perPass: number[] = [];
      let reachedIn: number | null = null;
      let lastQueue = 0;
      for (let pass = 1; pass <= maxPasses; pass += 1) {
        const r = await runHoldReleaseSweep(store, { now, budgetMs });
        if (probe && pass <= 2) {
          report(`P3b-pass${pass}`, {
            armedPartition: r.armedPriorityCount ?? 0,
            rotatedDeferred: r.rotatedDeferredCount ?? 0,
            fairnessAdvanced: r.fairnessAdvancedCount ?? 0,
            queue: r.fairnessQueueCount ?? 0,
            decisions: r.released.length + r.held.length,
            firstHeld: r.held.slice(0, 3).map((h) => `${h.taskId}:${h.reason}`),
          });
        }
        perPass.push(r.released.length + r.held.length);
        lastQueue = r.fairnessQueueCount ?? lastQueue;
        for (const id of r.released) seen.add(id);
        for (const h of r.held) seen.add(h.taskId);
        if (reachedIn === null
          && (r.released.includes("TAIL-1") || r.held.some((h) => h.taskId === "TAIL-1"))) {
          reachedIn = pass; // record only: the run continues so the rotation can be measured in full
        }
      }
      return { seen, perPass, reachedIn, lastQueue };
    };

    // Calibration on its OWN store, so the measured run starts from a full lane and nothing else.
    let chosen = 2_000;
    for (const budgetMs of [2_000, 4_000, 8_000]) {
      const calib = await measure(budgetMs, 1);
      report(`P3b-calib-${budgetMs}`, { decisions: calib.perPass[0] });
      if ((calib.perPass[0] ?? 0) >= 8) { chosen = budgetMs; break; }
    }

    const measured = await measure(chosen, 400, true, true);
    const eligible = backlog.length - occupants.length;
    report("P3b-armed", { armedCount });
    report("P3b", {
      budgetMs: chosen,
      reachedIn: measured.reachedIn,
      passesRun: measured.perPass.length,
      decisionsPerPass: measured.perPass.slice(0, 8),
      distinctCardsEverDecided: measured.seen.size,
      neverGivenATurn: eligible - measured.seen.size,
      eligible,
      fairnessQueue: measured.lastQueue,
    });

    /*
    FNXC:HoldReleaseReachability 2026-12-04-00:45 (RUFU-1311):
    The production-shaped run. `heldCandidates=1..3` with `budgetOverrunMs` on every pass is the measured
    RunFusion shape, so the calibration that matters is the SMALL budget: ~7 decisions per pass against 106
    eligible cards. If the fairness queue is a real round-robin, every card is reached within
    ceil(106 / 7) = 16 passes and `seen` reaches the full population; if the head is stuck, `distinct`
    plateaus and the wait the board prints is permanent.
    */
    resetHoldReleaseInstrumentation();
    const starved = await measure(2_000, 600, true, false);
    report("P3c-starvedBudget", {
      reachedIn: starved.reachedIn,
      decisionsPerPass: starved.perPass.slice(0, 6),
      distinct: starved.seen.size,
      eligible,
      fairnessQueue: starved.lastQueue,
      passes: starved.perPass.length,
    });

    /*
    FNXC:HoldReleaseReachability 2026-12-04-00:20 KNOWN-DEFECT PIN:
    The fairness contract is that a saturated lane refuses cards in turn, not in place: every eligible card
    must be evaluated at least once so its refusal is current rather than inherited from a pass it never saw.
    If this ever fails, the queue head is not rotating and `fairness-advanced` is printing a number that
    moves without a card being reached.
    */
    expect(measured.reachedIn).not.toBeNull();
    expect(measured.seen.size).toBe(eligible);
  });
});
