import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Settings, TaskStore } from "@fusion/core";

/*
FNXC:WorkItemClaimReconcileCadence 2026-11-30-23:38 (RUFU-1256):
THE STARVATION THIS CARD REMOVED, REPRODUCED AS A GATE. `reconcile-expired-work-item-claims` was registered
in maintenance batch 1 behind the shared hourly `gitWorktreeChurnDue` flag, so a dead claim could hold
planning admission for up to an hour after the engine started — measured on the deployed board as 37 expired
claims sitting behind 23 skipped maintenance cycles. The card's fix is a cadence gate of its own, so the two
claims pinned here are behavioural, not textual:
  1. the reconciler is reached on a cycle where the GIT-CHURN flag is NOT due — the churn clock can never
     starve it again, and no other step's cadence can;
  2. it is reached at most once per its own window, so tightening the trigger does not multiply the
     per-candidate git cost (RUFU-076's storm is what a naive cadence would rebuild);
  3. a paused cycle neither reaches it nor spends its window.
Startup recovery keeps its own ungated registration (a restart must resolve claims before the merge-deadlock
recovery runs), and the registrations themselves are asserted as a CODE CONSTRUCT below — never as a comment.
*/

const { logger } = vi.hoisted(() => ({
  logger: { log: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../logger.js", () => ({ createLogger: vi.fn(() => logger) }));

import { SelfHealingManager } from "../self-healing.js";

const STEP_NAME = "reconcile-expired-work-item-claims";

function makeStore(settings: Partial<Settings> = {}) {
  const store = Object.assign(new EventEmitter(), {
    getSettings: vi.fn(async () => ({
      globalPause: false,
      enginePaused: false,
      maintenanceIntervalMs: 60_000,
      operationalLogRetentionDays: 0,
      ...settings,
    })),
    pruneOperationalLogsAsync: vi.fn(async () => ({ deletedTotal: 0, deletedByTable: {} })),
    listTasks: vi.fn(async () => []),
    getTask: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    workflowDefinitionEpoch: vi.fn(() => 0),
  }) as unknown as TaskStore & EventEmitter;
  return store;
}

/** The maintenance cycle is private; every other batch-1 cadence test reaches it the same way. */
async function runMaintenance(manager: SelfHealingManager): Promise<void> {
  await (manager as unknown as { runMaintenance(): Promise<void> }).runMaintenance();
}

/**
 * Replace the sweep wrapper with a counter. The wrapper is the ONLY thing that reads the candidate page and
 * spawns proof, so counting it is counting the sweep itself — and nothing here can reach real git.
 */
function spySweep(manager: SelfHealingManager): ReturnType<typeof vi.fn> {
  const sweep = vi.fn(async () => ({ candidates: 0, resolved: 0, parked: 0, deferred: 0, outcomes: [] }));
  (manager as unknown as Record<string, unknown>).reconcileExpiredWorkItemClaimsForMaintenance = sweep;
  return sweep;
}

function internals(manager: SelfHealingManager): {
  lastGitWorktreeChurnAt: number;
  lastWorkItemClaimReconcileAt: number;
} {
  return manager as unknown as { lastGitWorktreeChurnAt: number; lastWorkItemClaimReconcileAt: number };
}

/** Pin the churn gate NOT-due: the cycle must not need real git for any of these assertions. */
function churnNotDue(manager: SelfHealingManager): void {
  internals(manager).lastGitWorktreeChurnAt = Date.now();
}

describe(`maintenance cadence of "${STEP_NAME}" (RUFU-1256)`, () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reaches the reconciler on a cycle where the git-churn flag is NOT due", async () => {
    const manager = new SelfHealingManager(makeStore(), { rootDir: "/tmp/rufu-1256-cadence-own-gate" });
    const sweep = spySweep(manager);
    churnNotDue(manager);
    internals(manager).lastWorkItemClaimReconcileAt = 0;

    await runMaintenance(manager);

    // Before this card the step returned 0 here: `maintenancePaused || !gitWorktreeChurnDue` was its gate,
    // so a dead claim waited on an hourly flag that had nothing to do with it.
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("reaches it on the first cycle after its own window elapsed and not on the cycles inside it", async () => {
    const manager = new SelfHealingManager(makeStore(), { rootDir: "/tmp/rufu-1256-cadence-window" });
    const sweep = spySweep(manager);
    churnNotDue(manager);
    internals(manager).lastWorkItemClaimReconcileAt = 0;

    await runMaintenance(manager);
    expect(sweep).toHaveBeenCalledTimes(1);

    // Maintenance fires every 60s here, so the next six cycles land inside the 5-minute window. The tighter
    // trigger must not multiply the per-candidate git cost: an un-gated step would be six passes in a minute.
    for (let cycle = 0; cycle < 6; cycle += 1) {
      internals(manager).lastGitWorktreeChurnAt = Date.now();
      await runMaintenance(manager);
    }
    expect(sweep).toHaveBeenCalledTimes(1);

    // Four minutes of age is still inside the window (a pass per maintenance tick is not the contract).
    internals(manager).lastWorkItemClaimReconcileAt = Date.now() - 4 * 60_000;
    await runMaintenance(manager);
    expect(sweep).toHaveBeenCalledTimes(1);

    // The window elapsed: the next cycle is one pass, no more.
    internals(manager).lastWorkItemClaimReconcileAt = Date.now() - 6 * 60_000;
    await runMaintenance(manager);
    expect(sweep).toHaveBeenCalledTimes(2);
  });

  it("never reaches the reconciler while maintenance is paused, and does not spend its window", async () => {
    const manager = new SelfHealingManager(makeStore({ enginePaused: true }), {
      rootDir: "/tmp/rufu-1256-cadence-paused",
    });
    const sweep = spySweep(manager);
    churnNotDue(manager);
    internals(manager).lastWorkItemClaimReconcileAt = 0;

    await runMaintenance(manager);

    expect(sweep).not.toHaveBeenCalled();
    // Mirrors the churn gate: a project waking from a pause gets its next pass instead of having spent its
    // window while nobody could dispatch the work the pass would free.
    expect(internals(manager).lastWorkItemClaimReconcileAt).toBe(0);
  });

  it("still resolves claims at startup, where the cadence gate does not apply", async () => {
    const manager = new SelfHealingManager(makeStore(), { rootDir: "/tmp/rufu-1256-cadence-startup" });
    const sweep = spySweep(manager);
    // A freshly-advanced window must not hold claims behind it across a restart: startup is ungated.
    internals(manager).lastWorkItemClaimReconcileAt = Date.now();

    await manager.runStartupRecovery();

    expect(sweep).toHaveBeenCalledTimes(1);
  });
});

describe(`"${STEP_NAME}" registration shape (RUFU-1256)`, () => {
  const SELF_HEALING_SOURCE = fileURLToPath(new URL("../self-healing.ts", import.meta.url));
  /** Strips block/line comments so the scan can only ever match shipped code, never an FNXC note. */
  function codeOnly(source: string): string {
    return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  }

  it("is registered exactly twice — once ungated at startup, once cadence-gated in batch 1", () => {
    const source = codeOnly(readFileSync(SELF_HEALING_SOURCE, "utf8"));
    const registrations = source.match(new RegExp(`name: "${STEP_NAME}"`, "g")) ?? [];
    expect(registrations).toHaveLength(2);
  });

  it("gates the batch-1 entry on its own flag and never on the git-churn flag", () => {
    const source = codeOnly(readFileSync(SELF_HEALING_SOURCE, "utf8"));
    const at = source.indexOf(`name: "${STEP_NAME}",\n          fn: async () => {`);
    expect(at).toBeGreaterThan(-1);
    const entry = source.slice(at, at + 400);
    expect(entry).toContain("maintenancePaused");
    expect(entry).toContain("!workItemClaimReconcileDue");
    expect(entry).not.toContain("gitWorktreeChurnDue");
  });

  it("pre-captures the cadence flag before batch 1 is declared, so the step can read a due gate", () => {
    const source = codeOnly(readFileSync(SELF_HEALING_SOURCE, "utf8"));
    const captured = source.indexOf("const workItemClaimReconcileDue = this.isWorkItemClaimReconcileDue();");
    const batchDeclared = source.indexOf("const batch1Fns");
    expect(captured).toBeGreaterThan(-1);
    expect(captured).toBeLessThan(batchDeclared);
    // The stamp advances only for an unpaused cycle, exactly like the two gates above it.
    expect(source.slice(captured, captured + 200)).toContain(
      "if (!maintenancePaused && workItemClaimReconcileDue) {",
    );
  });
});
