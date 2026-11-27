import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { Settings, TaskStore } from "@fusion/core";

/*
FNXC:RunAuditRunIdCap 2026-11-24-21:35 (RUFU-881):
The recurring-cost half of the run-id bound is asserted here as BEHAVIOUR, not prose. Three claims matter and
none of them is "the SQL is correct" (the pg suite owns that):
  1. the batch-1 step runs on a due pass and reaches the store helper with the WINDOWED arm — a null/omitted
     window would put a `char_length()` scan with no access path in front of every maintenance tick;
  2. a second pass inside the interval never touches the store helper at all — the interval is the bound, and
     a call-count assertion is the only way to prove a skip rather than a cheap query;
  3. the historical (open-window) arm is registered NOWHERE in the engine: startup recovery runs zero passes.
The step also reports its row count in the house log shape, including `more remaining` when it stopped on its
budget — "found nothing" and "stopped on budget" must not read the same to an operator.
*/

const { logger } = vi.hoisted(() => ({
  logger: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../logger.js", () => ({ createLogger: vi.fn(() => logger) }));

import { SelfHealingManager } from "../self-healing.js";
import { RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS } from "@fusion/core";

const STEP_NAME = "neutralize-overlong-run-audit-run-ids";
/** The step's own summary line, matched out of everything the mocked logger saw. */
function stepSummary(): string | undefined {
  return logger.log.mock.calls.map(([line]) => String(line)).find((line) => line.includes(STEP_NAME));
}

function makeStore(settings: Partial<Settings> = {}) {
  const neutralize = vi.fn(async () => ({
    neutralizedCount: 0,
    windowMs: RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS,
    hitRowBudget: false,
  }));
  const store = Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => ({
      globalPause: false,
      enginePaused: false,
      maintenanceIntervalMs: 60_000,
      // Retention OFF: the step must not inherit prune-operational-logs' gate.
      operationalLogRetentionDays: 0,
      ...settings,
    })),
    neutralizeOverlongRunAuditRunIds: neutralize,
    pruneOperationalLogsAsync: vi.fn(async () => ({ deletedTotal: 0, deletedByTable: {} })),
    listTasks: vi.fn(async () => []),
    getTask: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore & EventEmitter;
  return { store, neutralize };
}

/** The maintenance cycle is private; every other batch-1 cadence test reaches it the same way. */
async function runMaintenance(manager: SelfHealingManager): Promise<void> {
  await (manager as unknown as { runMaintenance(): Promise<void> }).runMaintenance();
}

/** Pin the git-churn gate not-due so the cycle never depends on real git for these assertions. */
function internals(manager: SelfHealingManager): { lastGitWorktreeChurnAt: number; lastRunAuditRunIdProbeAt: number } {
  return manager as unknown as { lastGitWorktreeChurnAt: number; lastRunAuditRunIdProbeAt: number };
}

function dueProbe(manager: SelfHealingManager): void {
  internals(manager).lastGitWorktreeChurnAt = Date.now();
  internals(manager).lastRunAuditRunIdProbeAt = 0;
}

describe(`maintenance batch 1 step "${STEP_NAME}"`, () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("runs a windowed pass on a due cycle and reports the count", async () => {
    const { store, neutralize } = makeStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-881-due" });
    dueProbe(manager);
    neutralize.mockResolvedValueOnce({ neutralizedCount: 7, windowMs: RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS, hitRowBudget: false });

    await runMaintenance(manager);

    expect(neutralize).toHaveBeenCalledTimes(1);
    // The windowed arm only: a null or absent window is the unbounded scan this card refuses to schedule.
    expect(neutralize.mock.calls[0]?.[0]).toEqual({ windowMs: RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS });
    expect(stepSummary()).toContain("neutralized=7");
    expect(stepSummary()).toContain(`windowDays=${Math.round(RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS / 86_400_000)}`);
    expect(stepSummary()).not.toContain("more remaining");
  });

  it("says `more remaining` when the pass stopped on its row budget", async () => {
    const { store, neutralize } = makeStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-881-budget" });
    dueProbe(manager);
    neutralize.mockResolvedValueOnce({ neutralizedCount: 5_000, windowMs: RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS, hitRowBudget: true });

    await runMaintenance(manager);

    expect(stepSummary()).toContain("neutralized=5000");
    expect(stepSummary()).toContain("more remaining");
  });

  it("does not call the store helper again on a pass whose interval has not elapsed", async () => {
    const { store, neutralize } = makeStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-881-cadence" });
    dueProbe(manager);

    await runMaintenance(manager);
    expect(neutralize).toHaveBeenCalledTimes(1);

    // Two more cycles inside RUN_AUDIT_RUN_ID_PROBE_INTERVAL_MS: the cadence is the whole cost bound, so the
    // helper must not be reached at all — not even with a cheap zero-row query.
    await runMaintenance(manager);
    await runMaintenance(manager);
    expect(neutralize).toHaveBeenCalledTimes(1);
  });

  it("re-probes once the coarse interval has elapsed", async () => {
    const { store, neutralize } = makeStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-881-reprobe" });
    dueProbe(manager);

    await runMaintenance(manager);
    expect(neutralize).toHaveBeenCalledTimes(1);
    expect(internals(manager).lastRunAuditRunIdProbeAt).toBeGreaterThan(0);

    internals(manager).lastRunAuditRunIdProbeAt -= 7 * 60 * 60 * 1000;

    await runMaintenance(manager);
    expect(neutralize).toHaveBeenCalledTimes(2);
  });

  it("never runs the open-window (backfill) arm, on any pass", async () => {
    const { store, neutralize } = makeStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-881-window" });
    dueProbe(manager);

    await runMaintenance(manager);
    await runMaintenance(manager);

    expect(neutralize.mock.calls.length).toBeGreaterThan(0);
    for (const [options] of neutralize.mock.calls) {
      expect((options as { windowMs?: number | null } | undefined)?.windowMs).toBe(RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS);
    }
  });

  it("is not registered in startup recovery, where a scan would trade a heap stall for a boot stall", async () => {
    const { store, neutralize } = makeStore();
    const manager = new SelfHealingManager(store, { rootDir: "/tmp/rufu-881-startup" });

    await manager.runStartupRecovery();

    expect(neutralize).not.toHaveBeenCalled();
  });
});
