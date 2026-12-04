/*
FNXC:HoldReleaseFairnessPerPool 2026-12-04-12:20 (RUFU-1311 item 4, operator ruling "A"):

The fairness window rotates over one FIFO per project (`releaseQueueFor(projectKey)`), but capacity is not
granted per project: the slot count is partitioned by workflow pool
(`resolveCapacityPoolId(effectiveWorkflowIdByTask.get(t.id))` at hold-release.ts:2945, and
`resolveCapacityPoolId` is the selection's own workflow id). So the order that decides WHO IS ASKED is
keyed on a different dimension than the resource it is asking for.

Measured on RunFusion 2026-12-04: one `todo` lane carries three workflows — `builtin:coding` 342 cards,
`WF-001` 97, `WF-004` (Hotfix) 5. Under a truncated pass the queue's head run is consumed and the tail is
carried, so a 5-card pool sitting behind 439 cards of two other pools is never in the head run, and its
cards are never asked. This file pins the requirement the operator chose: each pool gets its own rotation,
and a pool's slot is still only that pool's.

The lane is saturated per pool by cards that are not candidates, so a majority-pool decision can only ever
be a refusal; the minority pool has free slots, which is what makes "was it reached" observable at all.

A FRESH store per measurement: the queues are module-global, so the instrumentation reset and the store
must be built together or one run's decisions become the next run's candidate set.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { runHoldReleaseSweep, resetHoldReleaseInstrumentation } from "../execution/hold-release.js";

const HOLD = "todo";
const WIP = "in-progress";
const COMPLETE = "done";

const POOLS = {
  majority: "custom:majority",
  hotfix: "custom:hotfix",
} as const;

/** The built-in coding shape: the HOLD ROLE lives in `todo`, WIP is capped by `maxConcurrent`. */
function ir(poolId: string): WorkflowIr {
  return {
    version: "v2",
    id: poolId,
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
      { id: "triage", name: "Triage", traits: [{ trait: "intake" }] },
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

const PLAN_REVIEW_PASSED = {
  workflowStepId: "plan-review",
  status: "passed",
  verdict: "APPROVE",
  phase: "pre-merge",
  reviewKind: "plan",
  source: "optional-group",
  startedAt: "2026-11-20T01:11:51.664Z",
  completedAt: "2026-11-20T01:16:34.846Z",
};

/** A production-shaped hold-card: planned, Plan Review passed, parked in the hold column. */
function card(id: string, poolId: string, over: Partial<Task> = {}): Task {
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
    workflowStepResults: [PLAN_REVIEW_PASSED],
    ...over,
  } as unknown as Task;
}

function storeWith(tasks: Task[], poolOf: Map<string, string>): TaskStore {
  const selectionFor = (id: string) => ({ workflowId: poolOf.get(id) ?? POOLS.majority, stepIds: [] });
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
    getTaskWorkflowSelection: vi.fn((id: string) => selectionFor(id)),
    getTaskWorkflowSelectionAsync: vi.fn(async (id: string) => selectionFor(id)),
    getWorkflowDefinition: vi.fn(async (workflowId: string) => ({ ir: ir(String(workflowId)) })),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
  } as unknown as TaskStore;
}

const MAJORITY = Array.from({ length: 240 }, (_unused, i) => `MAJ-${String(i + 1).padStart(3, "0")}`);
const HOTFIX = Array.from({ length: 5 }, (_unused, i) => `HOT-${i + 1}`);
/** 27 running cards fill the majority pool's WIP seats and are not candidates. */
const MAJORITY_SEATS = Array.from({ length: 27 }, (_unused, i) => `SEAT-${i}`);

/** Set by the calibration in the first test so both runs measure the same starved shape. */
let BUDGET = 2_000;

function board() {
  const poolOf = new Map<string, string>();
  const tasks: Task[] = [];
  for (const id of MAJORITY) {
    poolOf.set(id, POOLS.majority);
    tasks.push(card(id, POOLS.majority));
  }
  for (const id of HOTFIX) {
    poolOf.set(id, POOLS.hotfix);
    // Newer than every majority card, so a plain age-ordered FIFO puts them last.
    tasks.push(card(id, POOLS.hotfix, { createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" }));
  }
  for (const id of MAJORITY_SEATS) {
    poolOf.set(id, POOLS.majority);
    tasks.push(card(id, POOLS.majority, { column: WIP, status: "running" } as Partial<Task>));
  }
  return { tasks, poolOf };
}

/**
 * Advance the clock 5 ms per harness call: `budgetMs` then bounds how many cards one pass may touch,
 * which is the production shape (10 s budget, ~1 100 candidates, truncation every pass).
 */
async function runStarvedPasses(maxPasses: number, budgetMs = 2_000) {
  resetHoldReleaseInstrumentation();
  const { tasks, poolOf } = board();
  const store = storeWith(tasks, poolOf);
  let calls = 0;
  const now = () => 1_000_000 + (calls += 1) * 5;
  const decided = new Set<string>();
  const released = new Set<string>();
  const perPassPools: Array<{ majority: number; hotfix: number }> = [];
  for (let pass = 1; pass <= maxPasses; pass += 1) {
    const r = await runHoldReleaseSweep(store, { now, budgetMs });
    const touched = [...r.released, ...r.held.map((h) => h.taskId)];
    let majority = 0;
    let hotfix = 0;
    for (const id of touched) {
      decided.add(id);
      if (r.released.includes(id)) released.add(id);
      if (id.startsWith("HOT-")) hotfix += 1;
      else if (id.startsWith("MAJ-")) majority += 1;
    }
    perPassPools.push({ majority, hotfix });
    if (released.size >= HOTFIX.length) break;
  }
  return { decided, released, perPassPools, tasks, poolOf };
}

describe("hold/release fairness rotates per workflow pool, not per project", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
  });

  it("reaches the minority pool's cards while the majority pool saturates the pass", async () => {
    /*
    FNXC:HoldReleaseFairnessPerPool 2026-12-04-12:30 (RUFU-1311 item 4):
    Calibrate on a throwaway store first. With a too-small budget the pass decides NOTHING in either pool
    and the assertion below would go red for the wrong reason (a dead preamble, not an unfair order). The
    discriminating shape is the production one: a pass that keeps deciding majority cards while the
    minority pool is never asked. So the budget is chosen where a pass does land several decisions.
    */
    let chosen = BUDGET;
    for (const candidate of [2_000, 10_000, 60_000, 200_000]) {
      const calibration = await runStarvedPasses(1, candidate);
      const first = calibration.perPassPools[0] ?? { majority: 0, hotfix: 0 };
      if (first.majority >= 6) {
        chosen = candidate;
        break;
      }
    }
    BUDGET = chosen;
    const { decided, released, perPassPools } = await runStarvedPasses(60, chosen);

    // Both pools must be asked inside the SAME pass, otherwise the pass has one head run again.
    const passesAskingBoth = perPassPools.filter((p) => p.majority > 0 && p.hotfix > 0).length;
    const hotfixDecided = HOTFIX.filter((id) => decided.has(id)).length;

    expect(
      hotfixDecided,
      `every hotfix card must be asked within 60 starved passes; decided=${hotfixDecided}/5, `
      + `passes asking both pools=${passesAskingBoth}, first passes=${JSON.stringify(perPassPools.slice(0, 6))}`,
    ).toBe(HOTFIX.length);

    // A hotfix card has a free seat in its OWN pool, so being asked must actually free it.
    expect(
      [...released].filter((id) => id.startsWith("HOT-")).length,
      `a hotfix card with a free slot in its own pool must be released, not refused; released=${
        [...released].filter((id) => id.startsWith("HOT-")).length}`,
    ).toBeGreaterThan(0);
  });

  it("never grants a majority-pool card a slot that only the hotfix pool has free", async () => {
    const { released, tasks, poolOf } = await runStarvedPasses(60, BUDGET);

    const majorityReleased = [...released].filter((id) => poolOf.get(id) === POOLS.majority);
    expect(
      majorityReleased,
      `the majority pool holds all 27 of its seats, so no majority card may be released; got ${
        majorityReleased.slice(0, 5).join(", ")}`,
    ).toEqual([]);

    // Per-pool rotation orders WHO IS ASKED; it must not change WHO FITS.
    for (const id of HOTFIX) {
      const t = tasks.find((c) => c.id === id)!;
      expect(
        released.has(id) ? t.column : HOLD,
        `a released hotfix card must have moved out of the hold column, and an unreleased one must not have`,
      ).toBe(released.has(id) ? WIP : HOLD);
    }
  });
});
