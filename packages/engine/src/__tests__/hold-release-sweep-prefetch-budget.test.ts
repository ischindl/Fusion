/*
FNXC:HoldReleasePrefetchBudget 2026-12-08-13:24 (RUFU-1406):
Measured field shape this file exists to make impossible again (proj_9326d74a133b421a, 2026-12-08):
passes on the 1 168-task RunFusion board printed `prefetch 7 158-13 827ms` against the 10 s
`SWEEP_BUDGET_MS` with `examined=0`, `released=0`, several dying at `preambleStage=before-board-read`,
because ONE wall-clock deadline governed the reading phase AND the release loop — a slow read spent
the release budget before the first card was examined. The fix partitions the deadline:
`PREFETCH_ALLOWANCE_MS` (20 s, overridable via `prefetchAllowanceMs`) bounds the reading phase alone,
and the examine phase gets a FRESH budget the instant the reading phase ends.

The invariant these scenarios pin, in one sentence: **a pass whose reading phase fits its allowance
never ends with `examined=0` while candidate cards stand in the queue** — and a reading phase that does
not fit truncates LOUDLY (`prefetch-truncated`, named legs, `prefetchTruncated` on the audit row)
instead of silently consuming the examine window.

Board scale is 1 200 tasks on a charged clock: every reading leg and every examine-phase reservation
costs the fixture a declared number of milliseconds, so which phase a pass dies in is decided by the
fixture's arithmetic, never by machine speed.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { resetReleaseQueues } from "../execution/release-queue.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:prefetch-budget-wf";
const PROJECT_ID = "proj-prefetch-budget-test";
const BOARD_SIZE = 1_200;
const PASS_ROW = "scheduler:hold-release-pass";

function holdCard(id: string, column = "todo"): Task {
  return {
    id,
    title: id,
    description: "",
    column,
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    columnMovedAt: "2026-01-01T00:00:00.000Z",
    // A planned prompt passes the plan-premise gate (RUFU-145/RUFU-246), so a card here reaches the
    // capacity reservation in the examine phase — the phase whose budget this file puts under test.
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
  } as Task;
}

function boardRows(): Task[] {
  return Array.from({ length: BOARD_SIZE }, (_, i) => holdCard(`C-${String(i).padStart(4, "0")}`));
}

/** `todo` releases on capacity into a `wip` column — the shape whose queue stood still on the board. */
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
 * A store whose reading legs are CHARGED to the clock: `settings`, `board`, and `batch` are the declared
 * millisecond cost of each leg, so the fixture decides exactly how long the reading phase takes.
 * `reserveSlot` is injected per-pass and charges the examine phase.
 */
function chargedStore(opts: { tasks: Task[]; clock: { t: number }; settings: number; board: number; batch: number }) {
  const selection = { workflowId: WF, stepIds: [] };
  const auditCalls: Record<string, unknown>[] = [];
  let batchCalls = 0;
  const store = {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => {
      opts.clock.t += opts.settings;
      return { maxConcurrent: 5 };
    }),
    listTasks: vi.fn(async () => {
      opts.clock.t += opts.board;
      return opts.tasks;
    }),
    getTaskWorkflowSelectionsAsync: vi.fn(async (ids: string[]) => {
      batchCalls += 1;
      opts.clock.t += opts.batch;
      return new Map(ids.map((id) => [id, selection]));
    }),
    moveTaskIf: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    updateTask: vi.fn(async () => null),
    recordRunAuditEvent: vi.fn(async (event: Record<string, unknown>) => {
      auditCalls.push(event as Record<string, unknown>);
    }),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: capacityIr() })),
  } as unknown as TaskStore;
  return { store, auditRows: () => auditCalls, batchCalls: () => batchCalls };
}

function passRow(store: TaskStore): Record<string, any> | undefined {
  const rows = (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls
    .map(([row]) => row)
    .filter((row) => row?.mutationType === PASS_ROW);
  return rows[0] as Record<string, any> | undefined;
}

function logLines(spy: ReturnType<typeof vi.spyOn>): string[] {
  return [...spy.mock.calls.map((c) => String(c[0])), ...spy.mock.calls.map((c) => String(c[1] ?? ""))];
}

/**
 * Parses the reconciliation identity out of a summary line: the printed `prefetch Nms` figure, the
 * named legs in `prefetch-detail=(…)`, and the defensive `prefetch:residual` (printed only when > 0).
 * RUFU-719's rule on BOTH shapes: `sum(children) + residual === prefetch`, exactly.
 */
function parsePrefetch(line: string): { prefetchMs: number; children: Record<string, number>; residual: number } {
  const head = line.match(/\(prefetch (\d+)ms/);
  expect(head, `summary line has no prefetch figure: ${line}`).toBeTruthy();
  const detail = line.match(/prefetch-detail=\(([^)]*)\)/);
  const children: Record<string, number> = {};
  if (detail) {
    for (const m of detail[1]!.matchAll(/([\w:-]+)=(\d+)ms/g)) children[m[1]!] = Number(m[2]);
  }
  const residual = line.match(/prefetch:residual=(\d+)ms/);
  return { prefetchMs: Number(head![1]), children, residual: residual ? Number(residual[1]) : 0 };
}

describe("hold-release prefetch allowance (RUFU-1406)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    resetReleaseQueues();
    vi.restoreAllMocks();
  });

  it("examines the board when a slow-but-within-allowance read would have starved it under one deadline", async () => {
    /*
    The field reproduction, charged: reading legs cost 150 + 200 + 50 = 400 ms. Under the OLD single
    deadline (budget 100 ms) the pass died in its own preamble with `examined=0`; under the partitioned
    deadline the 400 ms read fits the 500 ms allowance, the examine phase gets a FRESH 100 ms, and the
    pass examines cards until its own budget truncates the loop. The invariant: examined > 0 while
    candidates stand in the queue.
    */
    const clock = { t: 1_000_000 };
    const { store } = chargedStore({ tasks: boardRows(), clock, settings: 150, board: 200, batch: 50 });
    const lines = vi.spyOn(schedulerLog, "warn");
    const logs = vi.spyOn(schedulerLog, "log");

    const result = await runHoldReleaseSweep(store, {
      now: () => clock.t,
      budgetMs: 100,
      prefetchAllowanceMs: 500,
      reserveSlot: async () => {
        clock.t += 5; // the examine phase is charged per reservation, like the field pass's loop
        return null; // capacity refused: the card is held, examined but not released
      },
    } as never);

    expect(result.evaluatedCount ?? 0).toBeGreaterThan(0);
    expect(result.budgetTruncated).toBe(true); // the LOOP truncates (1 200 cards vs a 100 ms budget), the reading phase did not
    const all = [...logLines(lines), ...logLines(logs)].join("\n");
    expect(all).toContain("(prefetch 400ms");
    expect(all).toContain("prefetch:settings=150ms");
    expect(all).toContain("prefetch:board-read=200ms");
    expect(all).toContain("prefetch:selection-batch=50ms");
    expect(all).not.toContain("prefetch-truncated"); // a read INSIDE the allowance is not a disclosure event
    // Every examined card here is capacity-refused into `held`, so the two figures must agree — and
    // both must be > 0: that is the invariant the field passes broke.
    expect(result.held.length).toBe(result.evaluatedCount);
    expect(result.held.length).toBeGreaterThan(0);
    expect(all).toContain(`held=${result.held.length}`);

    const row = passRow(store);
    expect(row).toBeDefined();
    expect(row!.metadata).toMatchObject({
      budgetTruncated: true,
      prefetchMs: 400,
      prefetchChildrenMs: {
        "prefetch:settings": 150,
        "prefetch:board-read": 200,
        "prefetch:selection-batch": 50,
        "prefetch:pool-map": 0,
      },
    });
    expect(row!.metadata.prefetchTruncated).toBeUndefined(); // the audit twin of the line: absent when the read fit
  });

  it("keeps a healthy pass healthy: a full board examined inside both windows writes no row", async () => {
    const clock = { t: 2_000_000 };
    const { store } = chargedStore({ tasks: boardRows(), clock, settings: 150, board: 200, batch: 50 });
    const lines = vi.spyOn(schedulerLog, "warn");

    const result = await runHoldReleaseSweep(store, {
      now: () => clock.t,
      budgetMs: 100_000, // the examine budget the whole board fits in
      prefetchAllowanceMs: 500,
      reserveSlot: async () => {
        clock.t += 1;
        return null;
      },
    } as never);

    expect(result.evaluatedCount).toBe(BOARD_SIZE);
    expect(result.budgetTruncated).not.toBe(true);
    // A healthy pass is quiet: no warn-level sweep line at all (the summary itself lives at debug/log).
    const warned = logLines(lines).join("\n");
    expect(warned).not.toContain("Hold-release sweep:");
    expect(warned).not.toContain("budget-truncated");
    // The gate is `budgetTruncated || sweepMs > totalWindowMs`; a healthy pass writes nothing at all.
    expect(passRow(store)).toBeUndefined();
  });

  it("truncates a read past the allowance loudly, with named legs, and never reaches the selection legs", async () => {
    const clock = { t: 3_000_000 };
    const { store, batchCalls } = chargedStore({ tasks: boardRows(), clock, settings: 30, board: 500, batch: 0 });

    const result = await runHoldReleaseSweep(store, {
      now: () => clock.t,
      budgetMs: 10_000, // a generous examine budget the truncated pass never spends
      prefetchAllowanceMs: 100, // the 530 ms read blows the 100 ms allowance
      reserveSlot: async () => null,
    } as never);

    expect(result.budgetTruncated).toBe(true);
    expect(result.unevaluatedCount).toBe(BOARD_SIZE);
    expect(result.preambleBeforeBoardRead).toBeUndefined(); // the board WAS read, so the count is known
    expect(batchCalls()).toBe(0); // the guard after the board read fires before any selection work
    const row = passRow(store);
    expect(row).toBeDefined();
    expect(row!.metadata).toMatchObject({
      truncatedInPreamble: true,
      prefetchTruncated: true,
      prefetchMs: 530,
      prefetchChildrenMs: { "prefetch:settings": 30, "prefetch:board-read": 500 },
      budgetOverrunMs: 0, // 530 ms is inside the total declared window; only the allowance was spent
    });
  });

  it("names the stage when the read dies in settings, before the board is read at all", async () => {
    const clock = { t: 4_000_000 };
    const { store } = chargedStore({ tasks: boardRows(), clock, settings: 500, board: 0, batch: 0 });

    const result = await runHoldReleaseSweep(store, {
      now: () => clock.t,
      budgetMs: 10_000,
      prefetchAllowanceMs: 100,
      reserveSlot: async () => null,
    } as never);

    expect(result.preambleBeforeBoardRead).toBe(true);
    expect(result.unevaluatedCount).toBeUndefined(); // a blind pass has no count of its own to report
    expect((store.listTasks as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(0);
    const row = passRow(store);
    expect(row).toBeDefined();
    expect(row!.metadata).toMatchObject({ truncatedInPreamble: true, prefetchTruncated: true, prefetchMs: 500 });
    expect(row!.metadata.prefetchChildrenMs).toEqual({ "prefetch:settings": 500 });
  });

  it("holds the reconciliation identity on BOTH summary shapes: sum(children) + residual === prefetch", async () => {
    /*
    RUFU-719's rule for the new leg family, asserted by PARSING the printed lines rather than trusting
    the recorder: every millisecond the prefetch figure claims is either a named leg or the defensive
    residual. `prefetch:residual` prints only when > 0; with every leg wrapped the production shapes
    land at 0, so the identity is asserted as sum + (residual when printed) === prefetch.
    */
    // Full summary shape (pass completes its loop, truncates in examine).
    const clockA = { t: 5_000_000 };
    const a = chargedStore({ tasks: boardRows(), clock: clockA, settings: 150, board: 200, batch: 50 });
    const warnA = vi.spyOn(schedulerLog, "warn");
    const logA = vi.spyOn(schedulerLog, "log");
    await runHoldReleaseSweep(a.store, {
      now: () => clockA.t,
      budgetMs: 100,
      prefetchAllowanceMs: 500,
      reserveSlot: async () => {
        clockA.t += 5;
        return null;
      },
    } as never);
    const fullLine = [...logLines(warnA), ...logLines(logA)].find((l) => l.startsWith("Hold-release sweep:"));
    expect(fullLine).toBeDefined();
    const parsedFull = parsePrefetch(fullLine!);
    const sumFull = Object.values(parsedFull.children).reduce((s, ms) => s + ms, 0);
    expect(sumFull + parsedFull.residual).toBe(parsedFull.prefetchMs);
    expect(parsedFull.prefetchMs).toBe(400);

    // Preamble-truncation shape (read dies in the board read).
    resetHoldReleaseInstrumentation();
    resetReleaseQueues();
    const clockC = { t: 6_000_000 };
    const c = chargedStore({ tasks: boardRows(), clock: clockC, settings: 30, board: 500, batch: 0 });
    const warnC = vi.spyOn(schedulerLog, "warn");
    await runHoldReleaseSweep(c.store, {
      now: () => clockC.t,
      budgetMs: 10_000,
      prefetchAllowanceMs: 100,
      reserveSlot: async () => null,
    } as never);
    // The LAST sweep line in the capture is this sub-pass's: a repeated `vi.spyOn` on the same
    // property can hand back the same spy, and sub-pass A's line is still in its call list.
    const sweepLines = logLines(warnC).filter((l) => l.startsWith("Hold-release sweep:"));
    const truncLine = sweepLines[sweepLines.length - 1];
    expect(truncLine).toBeDefined();
    expect(truncLine).toContain("prefetch-truncated");
    const parsedTrunc = parsePrefetch(truncLine!);
    const sumTrunc = Object.values(parsedTrunc.children).reduce((s, ms) => s + ms, 0);
    expect(sumTrunc + parsedTrunc.residual).toBe(parsedTrunc.prefetchMs);
    expect(parsedTrunc.prefetchMs).toBe(530);
    expect(parsedTrunc.children).toEqual({ "prefetch:settings": 30, "prefetch:board-read": 500 });
  });
});
