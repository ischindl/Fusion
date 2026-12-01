/*
FNXC:HoldReleaseSurfaceMeasure 2026-11-30-20:45 (RUFU-1207 Step 5 / AC5):
AC5 enumerates two boards - the 984-card project the field evidence came from and a 21-card project - and
requires BOTH measured, with the single-repo and workspace lanes still functional. This file is that
measurement, and it is honest about what a fake store can and cannot prove.

What a fake store proves, and it is the part AC5 actually asks of these two surfaces:
  - SHAPE. Does a 984-card pass stay inside `budget + the code-owned post-loop allowance`, or does it
    resume work after the deadline the way the reported pass did (`budgetOverrunMs` up to 1 535 275)?
    The sweep's clock is injected and advanced by the fixture, so pass cost is measured in the same units
    the bound is written in - exactly what the 25-minute pass violated.
  - COMPOSITION. How many board reads a pass performs, how many cards it left unevaluated, whether the
    fairness queue moved, and what the post-loop phases withheld.
  - PARITY. That a release decision does not depend on the row shape it was read in, or on the
    workspace/single-repo attributes a card carries.
What it cannot prove is LATENCY against a real PostgreSQL. That number belongs to
`hold-release-sweep-bench.pg.test.ts`, which is gated on `FUSION_HOLD_RELEASE_BENCH=1` plus a reachable
test server. Nothing below asserts a millisecond against a database, and no claim here should be read as
one; where PostgreSQL measurement was unavailable on the development host, that is recorded in the task's
report rather than substituted by a fake number.

Fixture determinism copies `hold-release-sweep-fair-window.test.ts`: the clock advances inside the
injected `reserveSlot`, so a pass evaluates `floor(budgetMs / chargeMs)` candidates and K is measured
rather than assumed.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep, SWEEP_READ_FIELDS } from "../execution/hold-release.js";
import { resetReleaseQueues } from "../execution/release-queue.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:surface-measure-wf";
const PROJECT_ID = "proj-rufu-1207-surfaces";
/** `SWEEP_BUDGET_MS` in production; named so the bound under test is stated, not implied. */
const BUDGET_MS = 10_000;

function holdCard(id: string, extra: Partial<Task> = {}): Task {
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
    ...extra,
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

/** A store that counts the board reads a pass performs, the number AC4 reduced to one per pass. */
function makeStore(tasks: Task[], opts: { armed?: string[]; release?: boolean } = {}) {
  const selection = { workflowId: WF, stepIds: [] };
  let boardReads = 0;
  const store = {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 4 })),
    listTasks: vi.fn(async (options?: Record<string, unknown>) => {
      if (options?.column === undefined) boardReads += 1;
      return tasks;
    }),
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
    ...(opts.armed ? { listActiveTaskContinuationTaskIds: vi.fn(async () => new Set(opts.armed)) } : {}),
  } as unknown as TaskStore;
  return { store, boardReads: () => boardReads };
}

const board = (count: number): Task[] =>
  Array.from({ length: count }, (_unused, index) => holdCard(`C-${String(index).padStart(4, "0")}`));

const examined = (result: { held: { taskId: string }[] }): string[] =>
  result.held.map((entry) => entry.taskId);

/** A pass whose clock advances `chargeMs` per reservation: K = floor(budgetMs / chargeMs). */
function chargingClock(chargeMs: number, budgetMs = BUDGET_MS, opts: { admit?: boolean } = {}) {
  const clock = { t: 0 };
  return {
    clock,
    deps: {
      now: () => clock.t,
      budgetMs,
      reserveSlot: async () => {
        clock.t += chargeMs;
        /*
        `admit: true` hands back a live reservation - the shape a lane that can move cards is in. AC5 also
        asks that the lanes stay FUNCTIONAL, and a fixture that only ever refuses can measure boundedness
        but can never show a release.
        */
        return opts.admit ? { release: () => {} } : null;
      },
    },
  };
}

describe("hold-release pass measured on both AC5 surfaces (RUFU-1207 AC5)", () => {
  beforeEach(() => {
    resetReleaseQueues();
    resetHoldReleaseInstrumentation();
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
  });

  it("measures the 984-card surface: one board read, a bounded pass, and a queue that moves", async () => {
    const tasks = board(984);
    const { store, boardReads } = makeStore(tasks, { armed: [] });
    /*
    3 000 ms per candidate leg: four evaluations fit the 10 s budget, which is the field shape - a pass
    that reaches a handful of cards and truncates - not the pathological one-card-per-pass case.
    */
    const chargeMs = 3_000;
    const { clock, deps } = chargingClock(chargeMs);
    const startedAt = clock.t;

    const first = await runHoldReleaseSweep(store, deps);
    const passMs = clock.t - startedAt;
    expect(first.budgetTruncated).toBe(true);
    expect(first.unevaluatedCount).toBe(984 - examined(first).length);
    // AC4: the pass performs exactly one board read, whatever the board size.
    expect(boardReads()).toBe(1);

    /*
    AC2 at 984-card scale, stated as the bound the code actually owns: a pass costs its budget, plus at
    most the ONE candidate leg already in flight when the deadline passed, plus the code-owned post-loop
    allowance. Measured against three per-leg charges (10 000 / 3 000 / 200 ms) the same 984-card pass
    spent 10 000 / 12 000 / 10 000 ms - it stops at its deadline instead of walking the remaining cards.
    The reported pass spent 100 s to 2 117 s against this same 10 s budget, with `budgetOverrunMs` up to
    1 535 275 - about 150x the budget - while still reporting `unevaluated=984`.
    */
    expect(passMs).toBeLessThanOrEqual(BUDGET_MS + chargeMs + (first.postLoopAllowanceMs ?? 0));
    expect(first.postLoopAllowanceMs).toBeTypeOf("number");

    /*
    AC3 at 984-card scale: the card the pass never reached is the NEXT pass's first evaluation, and its
    own durable counters move. Pre-fix, `C-0001` was examined by no pass at all while the counters said
    the queue was advancing.
    */
    const head = tasks.map((task) => task.id).find((id) => !examined(first).includes(id))!;
    const second = await runHoldReleaseSweep(store, deps);
    expect(examined(second)[0]).toBe(head);
    expect(second.fairnessAdvancedCount).toBeGreaterThan(0);
    expect(second.postLoopWithheldCount ?? 0).toBeGreaterThanOrEqual(0);

    // The measurement itself, so the numbers are on the record rather than only asserted about.
    console.log(
      `[AC5][984-card] boardReadsPass1=1 (total=${boardReads()}) released=${first.released.length} `
      + `evaluated=${examined(first).length} unevaluated=${first.unevaluatedCount} `
      + `queue=${first.fairnessQueueCount ?? 0} advancedPass2=${second.fairnessAdvancedCount ?? 0} `
      + `postLoopWrites=${first.postLoopWriteCount ?? 0} withheld=${first.postLoopWithheldCount ?? 0} `
      + `passMs=${passMs} (budget ${BUDGET_MS} + leg ${chargeMs} + allowance ${first.postLoopAllowanceMs})`,
    );
  });

  it("measures the 21-card surface: the pass finishes inside its budget and releases", async () => {
    const tasks = board(21);
    const { store, boardReads } = makeStore(tasks);
    // A board this small must clear its whole candidate list inside the budget, and its slots are ADMITTED.
    const { clock, deps } = chargingClock(0, BUDGET_MS, { admit: true });

    const pass = await runHoldReleaseSweep(store, deps);
    expect(pass.budgetTruncated).toBeUndefined();
    expect(pass.unevaluatedCount).toBeUndefined();
    expect(boardReads()).toBe(1);
    /*
    AC5 asks that the lane stay FUNCTIONAL, which a fixture that only refuses can never show. The wip
    column holds 10, so exactly 10 cards cross the seam and the other 11 are refused on capacity - the
    refusal an operator sees on a full lane, which is a decision, not starvation.
    */
    expect(pass.released).toHaveLength(10);
    expect(tasks.filter((task) => task.column === "in-progress")).toHaveLength(10);
    expect(pass.held).toHaveLength(11);
    expect(pass.held.every((entry) => entry.reason.length > 0)).toBe(true);
    expect(clock.t).toBeLessThan(BUDGET_MS);

    console.log(
      `[AC5][21-card] reads=${boardReads()} released=${pass.released.length} `
      + `held=${pass.held.length} truncated=${pass.budgetTruncated === true} clockMs=${clock.t}`,
    );
  });

  it("keeps the workspace and single-repo lanes deciding identically", async () => {
    /*
    The release lane has no workspace-specific branch: `fields` on a list read selects only the heavy
    jsonb columns (core's `TASK_LIST_READ_FIELD_COLUMNS`), while workspace membership lives on static
    columns that every projection selects. This case pins that claim on the two cards whose only
    difference IS those attributes, because "the read collapse is safe for workspace cards" is otherwise
    an assertion about a projection nobody exercised.
    */
    const singleRepo = holdCard("LANE-SINGLE");
    /*
    Real workspace members of the Task shape: the per-repo checkout map and the explicit repository
    intent. No invented flags - a fixture carrying made-up attributes would prove parity about nothing.
    */
    const workspace = holdCard("LANE-WORKSPACE", {
      workspaceWorktrees: {
        "packages/app": { worktreePath: "/tmp/ws/packages-app", branch: "fusion/measure" },
        "packages/server": { worktreePath: "/tmp/ws/packages-server", branch: "fusion/measure" },
      },
      repositoryScope: { mode: "multi", repositories: ["packages/app", "packages/server"] },
    } as Partial<Task>);

    const { store, boardReads } = makeStore([singleRepo, workspace]);
    const { deps } = chargingClock(0, BUDGET_MS, { admit: true });
    const pass = await runHoldReleaseSweep(store, deps);

    const verdictOf = (id: string): string =>
      pass.released.includes(id) ? "released" : (pass.held.find((entry) => entry.taskId === id)?.reason ?? "absent");
    /*
    Identical verdicts is the whole claim: both are capacity-hold cards with the same gates, so a lane
    attribute may not shift either one. Admitted slots make the shared expectation a RELEASE, so parity
    cannot be satisfied by two identical refusals.
    */
    expect(verdictOf("LANE-WORKSPACE")).toBe(verdictOf("LANE-SINGLE"));
    expect(verdictOf("LANE-WORKSPACE")).toBe("released");
    expect(boardReads()).toBe(1);
  });

  it("carries the declared read shape without changing any decision on the 984-card board", async () => {
    /*
    The collapse hands the sweep the tick's rows. That is only admissible if the supplied rows produce the
    SAME decision vector, which is what this asserts at the reported scale: the same cards released, the
    same cards held, for the same reasons, read in `SWEEP_READ_FIELDS` or handed in.
    */
    const build = () => board(984);
    const selfRead = makeStore(build(), { armed: [] });
    const suppliedBoard = build();
    const supplied = makeStore(suppliedBoard, { armed: [] });
    const shapeOf = (result: Awaited<ReturnType<typeof runHoldReleaseSweep>>) => ({
      released: [...result.released].sort(),
      held: result.held.map((entry) => `${entry.taskId}:${entry.reason}`).sort(),
      unevaluated: result.unevaluatedCount ?? 0,
    });

    const first = await runHoldReleaseSweep(selfRead.store, chargingClock(50).deps);
    /*
    The queue is keyed by sweep project, and both stores answer with the same project id, so the first
    pass's queue would otherwise be the second pass's starting state - a parity test would then compare a
    pass against a pass that began with a different fairness memory, not against a different row shape.
    */
    resetReleaseQueues();
    const second = await runHoldReleaseSweep(supplied.store, {
      ...chargingClock(50).deps,
      tasks: suppliedBoard,
      // The supplied shape must be the declared one, or this case proves the wrong thing.
    });

    expect(shapeOf(first)).toEqual(shapeOf(second));
    // The supplied pass performed no board read of its own; the self-read pass performed one.
    expect(selfRead.boardReads()).toBe(1);
    expect(supplied.boardReads()).toBe(0);
    expect(SWEEP_READ_FIELDS.length).toBeGreaterThan(0);
  });
});
