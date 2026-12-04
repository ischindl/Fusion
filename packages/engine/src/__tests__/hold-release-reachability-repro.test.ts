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

  it("P3a a pass that dies before the board read reports that NOTHING was left unevaluated", async () => {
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

    const dead = await runHoldReleaseSweep(store, { now: () => 1_000_000, budgetMs: 0 });
    report("P3a", {
      unevaluated: dead.unevaluatedCount,
      released: dead.released,
      heldCount: dead.held.length,
      rotated: dead.rotatedDeferredCount,
      backlogSize: backlog.length,
    });

    // The pass states an empty unevaluated count and touches nobody, despite a 200-card backlog.
    expect(dead.unevaluatedCount ?? -1).toBe(0);
    expect(dead.released).toEqual([]);
    expect(dead.held).toEqual([]);
  });

  it("P3b an ARMED front with a real per-card cost leaves the non-armed tail waiting", async () => {
    /*
    FNXC:HoldReleaseReachability 2026-12-03-23:58:
    Production shape, not a hypothetical. The pass partitions armed cards first, and armed means the
    card has a live `kind = task` continuation — the 81 measured RunFusion cards have none, so they are
    structurally non-armed and sit behind every armed card in every pass. The clock advances on every
    read, which stands in for `evaluate 79053ms over 1098 tasks`; the question is only whether the
    rotation ever brings a non-armed tail card to a decision.
    */
    const armedIds = new Set(["ARM-1", "ARM-2", "ARM-3", "ARM-4", "ARM-5"]);
    const capacityWait = [{ kind: "task", state: "held", waitReason: "capacity", sourceColumn: HOLD, nodeId: "plan-review" }];
    const target = card("TAIL-1", { createdAt: "2026-10-01T00:00:00.000Z", updatedAt: "2026-10-01T00:00:00.000Z" });
    const armed = [...armedIds].map((id) => card(id));
    const rest = Array.from({ length: 100 }, (_unused, i) =>
      card(`TAIL-${i + 2}`, { createdAt: `2026-11-${String((i % 28) + 1).padStart(2, "0")}T00:00:00.000Z` }));
    const store = storeWith([target, ...armed, ...rest], (id) => (armedIds.has(id) ? capacityWait : []));

    const runPasses = async (budgetMs: number, maxPasses: number) => {
      let calls = 0;
      const now = () => 1_000_000 + (calls += 1) * 5;
      const perPass: number[] = [];
      const seen = new Set<string>();
      let reachedIn: number | null = null;
      let lastQueue = 0;
      for (let pass = 1; pass <= maxPasses; pass += 1) {
        const r = await runHoldReleaseSweep(store, { now, budgetMs });
        perPass.push(r.released.length + r.held.length);
        lastQueue = r.fairnessQueueCount ?? lastQueue;
        for (const id of r.released) seen.add(id);
        for (const h of r.held) seen.add(h.taskId);
        if (r.released.includes("TAIL-1") || r.held.some((h) => h.taskId === "TAIL-1")) {
          reachedIn = pass;
          break;
        }
      }
      return { reachedIn, perPass, lastQueue, seen };
    };

    // Calibrate: find a budget that yields a production-shaped handful of decisions per pass.
    for (const budgetMs of [200, 500, 2_000, 10_000]) {
      resetHoldReleaseInstrumentation();
      const r = await runPasses(budgetMs, 1);
      report(`P3b-calib-${budgetMs}`, { decisions: r.perPass[0] });
    }

    resetHoldReleaseInstrumentation();
    const measured = await runPasses(2_000, 400);
    report("P3b", {
      reachedIn: measured.reachedIn,
      passesRun: measured.perPass.length,
      decisionsPerPass: measured.perPass.slice(0, 12),
      totalDecisions: measured.perPass.reduce((a, b) => a + b, 0),
      fairnessQueue: measured.lastQueue,
      distinctCardsEverDecided: measured.seen.size,
      neverDecided: 106 - measured.seen.size,
      backlog: 106,
      armed: armedIds.size,
      nonArmed: 101,
    });

    /*
    FNXC:HoldReleaseReachability 2026-12-03-23:58 KNOWN-DEFECT PIN:
    A fix must make every eligible card reachable, i.e. `distinctCardsEverDecided === 106` and the oldest
    card named within a few passes. Until then this pins the measured shape: 79 of 106 eligible cards were
    decided across 400 passes and 27 were never evaluated once, in a board whose WIP cap was not the
    binding constraint (22 decisions/pass with maxConcurrent 27). Flip BOTH assertions when the fix lands.
    */
    expect(measured.reachedIn).toBeNull();
    expect(measured.seen.size).toBeLessThan(106);
    expect(measured.seen.size).toBeGreaterThan(0);
  });
});
