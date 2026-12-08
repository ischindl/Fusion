/*
FNXC:HoldReleasePassAudit 2026-11-30-15:55 (RUFU-1207 AC1):
Every number this sweep makes has been read out of `journalctl` — which is how a release pass running 87 s to
2 117 s against a 10 s budget stayed diagnosable only while the process was still remembering it. The card's
first acceptance criterion is therefore not a new number but a durable home for the ones that already
existed: one `scheduler:hold-release-pass` row per pass that needs reading, carrying the same locals the
journal line interpolates, so "what did the pass spend, which phase spent it, how many cards did it skip, how
many did it release" is answerable tomorrow without the journal.

This file pins the four properties that make that row worth querying rather than merely printed:

1. **The row reconstructs the line.** The counts an operator compares (`fairness-advanced` against
   `fairness-queue`, `released`, `unevaluated`) are on the row as fields, not embedded in a sentence.
2. **The phase arithmetic reconciles.** `sum(named buckets) + unattributedMs === evaluateMs`. That equation
   is the whole point of naming phases: the measured failure was `evaluate 1536439ms` arriving as a single
   unattributed figure, and a bucket list that does not add up is the same blind spot with more rows.
3. **A healthy pass emits nothing.** The row means "this pass needs reading", so a board that released
   inside budget costs zero audit writes. Without this, the row is noise and gets ignored like the debug
   line already is.
4. **The row is bounded.** One row per (project, pass-shape) per re-notify window, so a pass that truncates
   every 5 s cannot itself become the write pressure this card is removing.

The AC4 half of the row is asserted here too — `boardReadCount` — because the pass's own read count is a
number on this row, and RUFU-1207's second hole was a board read twice per pass in two shapes.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { resetReleaseQueues } from "../execution/release-queue.js";

const WF = "custom:pass-audit-wf";
const PROJECT_ID = "proj-pass-audit-test";

const PASS_ROW = "scheduler:hold-release-pass";
/** One bucket of the shared re-notify cooldown — the window the row's dedupe key is built from. */
const AUDIT_WINDOW_MS = 6 * 60 * 60 * 1000;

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
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
  } as Task;
}

/** `todo` releases on capacity into a `wip` column whose limit decides how many cards cross. */
function ir(wipLimit: number): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limit: wipLimit } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }], },
    ],
  } as unknown as WorkflowIr;
}

/**
 * A store whose board read can be CHARGED to the clock (`readMs`) and whose `reserveSlot` can be charged
 * (`chargeMs`), so a fixture can decide whether the pass dies in the preamble or in the candidate loop.
 */
function harness(opts: {
  tasks: Task[];
  clock: { t: number };
  readMs?: number;
  chargeMs?: number;
  wipLimit?: number;
}): { store: TaskStore; boardReads: () => number } {
  const selection = { workflowId: WF, stepIds: [] };
  const readMs = opts.readMs ?? 0;
  const chargeMs = opts.chargeMs ?? 0;
  let boardReads = 0;
  const store = {
    getWorkflowSettingsProjectId: () => PROJECT_ID,
    getSettings: vi.fn(async () => ({ maxConcurrent: 4 })),
    listTasks: vi.fn(async () => {
      boardReads += 1;
      opts.clock.t += readMs;
      return opts.tasks;
    }),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const current = opts.tasks.find((task) => task.id === id)!;
      current.column = column;
      return { task: current, moved: true };
    }),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    upsertTaskDocument: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: ir(opts.wipLimit ?? 10) })),
  } as unknown as TaskStore;
  return { store, boardReads: () => boardReads };
}

function passRows(store: TaskStore): Record<string, any>[] {
  const calls = (store.recordRunAuditEvent as ReturnType<typeof vi.fn>).mock.calls as unknown as [Record<string, any>][];
  return calls.map(([row]) => row).filter((row) => row?.mutationType === PASS_ROW);
}

function metadata(rows: Record<string, any>[]): Record<string, any> {
  expect(rows).toHaveLength(1);
  return rows[0]!.metadata as Record<string, any>;
}

describe("hold-release durable pass audit (RUFU-1207 AC1)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    resetReleaseQueues();
  });

  it("writes one row per truncated pass whose metadata reconstructs the journal line", async () => {
    const clock = { t: 1_000 };
    const tasks = [holdCard("A-1"), holdCard("A-2"), holdCard("A-3"), holdCard("A-4")];
    const { store } = harness({ tasks, clock, chargeMs: 8 });
    // A 20 ms budget against an 8 ms reservation cost: the loop reaches two cards and gives up on two.
    const result = await runHoldReleaseSweep(store, {
      now: () => clock.t,
      budgetMs: 20,
      reserveSlot: async () => {
        clock.t += 8;
        return { ok: true, releaseKey: "release-key-test" };
      },
    } as never);

    const row = metadata(passRows(store));
    // The counts an operator compares are FIELDS, so `fairness-advanced=0` beside `fairness-queue=2` is a
    // queryable pair rather than a sentence that has to be parsed back out of a log line.
    expect(row).toMatchObject({
      budgetMs: 20,
      budgetTruncated: result.budgetTruncated === true,
      unevaluatedCount: result.unevaluatedCount,
      fairnessQueueCount: result.fairnessQueueCount,
      fairnessAdvancedCount: result.fairnessAdvancedCount ?? 0,
      releasedCount: result.released.length,
      heldCount: result.held.length,
      boardReadCount: 1,
    });
    expect(result.budgetTruncated).toBe(true);
    // The pass read the board exactly once — RUFU-1207's H2 was a pass that read it twice, in two shapes.
    expect(row.boardReadCount).toBe(1);
    // The row is the durable twin of the line: the same phase names the line prints.
    expect(Object.keys(row.phaseMs as Record<string, number>)).toEqual(
      expect.arrayContaining(["candidate-filter", "armed-read", "order-build"]),
    );
    // The arithmetic that makes a bucket list mean something.
    const named = Object.values(row.phaseMs as Record<string, number>).reduce((sum, ms) => sum + Math.max(0, ms), 0);
    expect(named + row.unattributedMs).toBe(row.evaluateMs);
    // The post-loop bound is stated on the row, so a reader can tell an allowance from an omission.
    expect(typeof row.postLoopAllowanceMs).toBe("number");
    expect(typeof row.postLoopWriteCount).toBe("number");
    expect(typeof row.postLoopWithheldCount).toBe("number");
  });

  it("emits no row for a pass that released inside its budget", async () => {
    const clock = { t: 1_000 };
    const tasks = [holdCard("B-1"), holdCard("B-2")];
    const { store } = harness({ tasks, clock });

    const result = await runHoldReleaseSweep(store, {
      now: () => clock.t,
      budgetMs: 10_000,
      reserveSlot: async () => ({ ok: true, releaseKey: "release-key-test" }),
    } as never);

    expect(result.released.length).toBeGreaterThan(0);
    expect(result.budgetTruncated).toBeUndefined();
    // A healthy board pays nothing for the row, which is what keeps the row worth reading.
    expect(passRows(store)).toEqual([]);
  });

  it("names a pass that died in the preamble, with zero releases and no post-loop claim", async () => {
    const clock = { t: 1_000 };
    const tasks = [holdCard("C-1"), holdCard("C-2"), holdCard("C-3")];
    // The board read alone costs more than the budget: `expired()` is true before the first candidate, so
    // the pass never builds an ordered list. This is the 8.8-18.9 s prefetch pass from the measurement.
    const { store } = harness({ tasks, clock, readMs: 30 });

    const result = await runHoldReleaseSweep(store, {
      now: () => clock.t,
      budgetMs: 10,
      // RUFU-1406: the reading phase runs under its own allowance; the 30 ms board read spends it.
      prefetchAllowanceMs: 10,
      reserveSlot: async () => ({ ok: true, releaseKey: "release-key-test" }),
    } as never);

    const row = metadata(passRows(store));
    expect(result.budgetTruncated).toBe(true);
    expect(row).toMatchObject({
      truncatedInPreamble: true,
      budgetTruncated: true,
      releasedCount: 0,
      heldCount: 0,
      unevaluatedCount: tasks.length,
      prefetchMs: 30,
    });
    // The preamble site returns before the post-loop budget exists, so the row states zero rather than an
    // invented allowance — a phase that never ran may not be reported as a phase that was cut short.
    expect(row.postLoopWriteCount ?? 0).toBe(0);
  });

  it("writes at most one row per pass shape per window, so a truncating sweep cannot flood its own audit", async () => {
    const clock = { t: 1_000 };
    const tasks = Array.from({ length: 8 }, (_, index) => holdCard(`D-${index + 1}`));
    const { store } = harness({ tasks, clock, chargeMs: 8 });
    const deps = {
      now: () => clock.t,
      budgetMs: 20,
      // Every card the loop reaches is answered "no", so nothing drains and the SAME truncation shape
      // recurs on every pass. That standing wedge — not a healthy board that empties itself — is what
      // this bound exists to keep quiet: a fixture whose cards all release has no third pass to report
      // on, and a bound that only holds while there is news is not a bound.
      reserveSlot: async () => {
        clock.t += 8;
        return null;
      },
    } as never;

    // Thirty modelled passes inside one window: the measured rate this bound replaces was one row per
    // pass every ~5 s, i.e. hundreds of identical rows for one standing stall.
    for (let pass = 0; pass < 30; pass += 1) await runHoldReleaseSweep(store, deps);
    expect(passRows(store)).toHaveLength(1);

    // The next window re-announces, so a sustained stall stays countable by age rather than going silent.
    clock.t += AUDIT_WINDOW_MS;
    await runHoldReleaseSweep(store, deps);
    expect(passRows(store)).toHaveLength(2);
  });
});
