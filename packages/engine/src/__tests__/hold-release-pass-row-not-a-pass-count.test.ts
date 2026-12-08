/*
FNXC:HoldReleaseFairnessCoverage 2026-12-07-10:24 (RUFU-1296 Step 4):

RUFU-1296 was filed partly on a per-project pass-count asymmetry: RunFusion swept 6 times in 90 minutes
while its neighbours were swept 56-85. Neither instrument that claim rode on counts passes, and this is the
half of the artifact that `AC5` in `hold-release-sweep-fairness-advance-per-pass.test.ts` does not pin.

Where the beat actually lives, from code: one `setInterval` per project's own `Scheduler` instance
(`scheduler.ts` `start()`: `this.options.pollIntervalMs ?? 15_000`, refreshed from live project settings by
`refreshPollInterval`), and the sweep call is unconditional on every tick that reaches
`shouldRunWorkflowColumnScheduler(settings)`. There is no shared round across projects and no position in a
round, so "a project's beat is bounded by its position in the round" is refuted outright. The one cadence
mechanism that does bite is the per-instance `this.scheduling` re-entrancy drop, whose only effect is to make
a project's effective beat `max(pollIntervalMs, its own pass duration)` — self-inflicted, and relieved by
making passes shorter (Step 3), not by a multiplier.

The two counting instruments:

1. The journal line. Its LEVEL is shape-dependent — truncated or ≥ 2 000 ms goes to `warn`, a pass that
   released something to `log`, anything else to `debug` — so a `warn` census counts pass SHAPES, not passes.
   `AC5` pins that contract; it is the pin and is not duplicated here.
2. `scheduler:hold-release-pass`. It is written only when the pass was not fine (`budgetTruncated` or
   `sweepMs > totalWindowMs` — the declared window: prefetch allowance + release budget + post-loop
   allowance, RUFU-1406) AND only once per `<project>:<truncated|overran>` per shared
   `WEDGE_RENOTIFY_COOLDOWN_MS` window. It is a deduped alert, not a pass counter, which is exactly why the
   row count and the log-line count disagreed by ~30x on the live board (8 rows in 2 h against 253 lines):
   that ratio is the dedupe, not a discrepancy between two working instruments.

This file pins (2), because a census that reads the row count as a pass count is how the card's cadence
premise was built, and the conclusion it produces is off by the dedupe factor.
*/
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { WEDGE_RENOTIFY_COOLDOWN_MS, type Task, type TaskStore, type WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";
import { resetReleaseQueues } from "../execution/release-queue.js";

const WF = "custom:pass-row-not-a-counter-wf";
const PROJECT_ID = "proj-rufu-1296-pass-row-counter";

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

/** `todo` holds on capacity, so every evaluated card is refused and every pass truncates. */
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

/** One store across the whole test, because the question is how MANY rows N passes produce. */
function oneStore(tasks: Task[]): TaskStore {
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
    updateTask: vi.fn(async (_id: string, _patch: Record<string, unknown>) => null),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: capacityIr() })),
  } as unknown as TaskStore;
}

/** A budget that guarantees truncation, on a clock the test owns so windows can be crossed on purpose. */
function truncatingDeps(clock: { t: number }, tasks: number) {
  return {
    now: () => clock.t,
    budgetMs: 10 * tasks,
    reserveSlot: async () => {
      clock.t += tasks;
      return null;
    },
  };
}

function passRows(store: TaskStore): Array<Record<string, unknown>> {
  return (store.recordRunAuditEvent as Mock).mock.calls
    .map((call) => call[0] as { mutationType?: string; metadata?: Record<string, unknown> })
    .filter((row) => row.mutationType === "scheduler:hold-release-pass")
    .map((row) => row.metadata!);
}

describe("the hold-release pass row is a deduped alert, not a pass counter (RUFU-1296 Step 4)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    resetReleaseQueues();
    vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
  });

  it("emits one row per re-notify window while the journal line still prints once per pass", async () => {
    const tasks = Array.from({ length: 12 }, (_unused, index) => holdCard(`C-${String(index).padStart(3, "0")}`));
    const store = oneStore(tasks);
    const clock = { t: 1_000 };

    const passesInOneWindow = 3;
    for (let pass = 0; pass < passesInOneWindow; pass += 1) {
      const result = await runHoldReleaseSweep(store, truncatingDeps(clock, tasks.length));
      expect(result.budgetTruncated, "every pass in this fixture must be of the reportable shape").toBe(true);
    }

    // The journal line is the per-pass instrument: N truncating passes print N lines.
    const printedLines = (schedulerLog.warn as Mock).mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes("Hold-release sweep:") && line.includes("budget-truncated"));
    expect(printedLines).toHaveLength(passesInOneWindow);

    // The durable row is not: it is deduped per (project, shape) per window, so counting rows to count
    // passes under-states the board by the dedupe factor. That is the ~30x the operator measured.
    expect(passRows(store), "a deduped alert cannot report three passes as three rows").toHaveLength(1);

    // Crossing the window re-opens the alert — the bound is per window, not permanent.
    clock.t += WEDGE_RENOTIFY_COOLDOWN_MS;
    await runHoldReleaseSweep(store, truncatingDeps(clock, tasks.length));
    expect(passRows(store), "the next window owes its own alert").toHaveLength(2);
    expect(
      (schedulerLog.warn as Mock).mock.calls.map((call) => String(call[0])).filter((line) => line.includes("budget-truncated")),
    ).toHaveLength(passesInOneWindow + 1);
  });
});
