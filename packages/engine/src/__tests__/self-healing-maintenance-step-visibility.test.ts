import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SelfHealingManager } from "../self-healing.js";

/*
FNXC:MaintenanceStepVisibility 2026-11-26-21:55 (RUFU-1223):
The maintenance batches are a long sequential list of sweeps and every fact about their progress used to
be `log.debug`. Measured on a 1 013-card project: a `running` continuation row with a lease expired ~31 h
survived two engine restarts while the sweep that owns it logged nothing about it, so "the owner refused
this card" and "the owner never reached this step" produced the same observable board. These tests pin the
two sentences that make those states distinguishable: the per-batch summary and the in-flight stall line.
*/

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function managerFor(rootDir: string, projectId = "proj-test", options: Record<string, unknown> = {}) {
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false })),
    getAsyncLayer: vi.fn(() => ({ projectId })),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as never;
  return new SelfHealingManager(store, { rootDir, ...options } as never);
}

describe("self-healing maintenance step visibility", () => {
  let root = "";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "self-healing-maintenance-visibility-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("reports one summary per batch naming the project, the steps that ran, and the slowest step", async () => {
    const seen: string[] = [];
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      seen.push(String(args[0]));
    });

    const manager = managerFor(root);
    await (manager as never as {
      runMaintenanceStepList: (label: string, steps: Array<{ name: string; fn: () => Promise<unknown> }>) => Promise<void>;
    }).runMaintenanceStepList("batch 1", [
      { name: "fast", fn: async () => 1 },
      { name: "slowest", fn: async () => { await sleep(30); return 2; } },
      { name: "thrower", fn: async () => { throw new Error("step died"); } },
    ]);

    errorSpy.mockRestore();

    const summary = seen.find((line) => line.includes("Maintenance batch 1 complete"));
    expect(summary).toBeDefined();
    expect(summary).toContain("project=proj-test");
    expect(summary).toContain("3/3 steps");
    expect(summary).toContain('slowest "slowest"');
    expect(summary).toContain("failed=1");
    // The throwing step is reported at error level with its own name, not folded into the summary alone.
    expect(seen.some((line) => line.includes('Maintenance batch 1 step "thrower" failed: step died'))).toBe(true);
  });

  /*
  FNXC:MaintenanceStepCost 2026-12-04-03:05 (RUFU-1298 Step 6):
  Production printed `9/107 steps in 557346ms, notReached=98, slowest "clear-stale-blocked-by" 90885ms`. One
  name over a 557 s batch attributes nothing: it cannot distinguish nine 60-second steps from one 500-second
  step, and it never says WHICH 98 steps the budget withheld — so the next regression still needs journal
  archaeology, which is the state this card's per-step visibility deliverable exists to remove.
  */
  it("breaks the batch cost down by step and names the steps the budget withheld", async () => {
    const seen: string[] = [];
    const logSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      seen.push(String(args[0]));
    });

    const manager = managerFor(root, "proj-test", { maintenanceBatchBudgetMs: 30 });
    await (manager as never as {
      runMaintenanceStepList: (label: string, steps: Array<{ name: string; fn: () => Promise<unknown> }>) => Promise<void>;
    }).runMaintenanceStepList("batch 1", [
      { name: "alpha", fn: async () => { await sleep(20); return 1; } },
      { name: "bravo", fn: async () => { await sleep(20); return 2; } },
      { name: "charlie", fn: async () => { await sleep(20); return 3; } },
    ]);

    const summary = seen.find((line) => line.includes("Maintenance batch 1 complete")) ?? "";
    logSpy.mockRestore();

    // Every step that ran is priced, not only the slowest one.
    expect(summary).toContain(", cost=[");
    const priced = summary.slice(summary.indexOf(", cost=[") + ", cost=[".length).split("]")[0]!.split(", ");
    expect(priced.length).toBeGreaterThanOrEqual(1);
    for (const entry of priced) expect(entry).toMatch(/^[a-z]+-step|^(alpha|bravo|charlie)=\d+ms\*?$/);
    // The breakdown and the pre-existing field agree about who was slowest, so the line cannot tell two stories.
    const slowestName = /slowest "([^"]+)"/.exec(summary)?.[1] ?? "";
    expect(priced.some((entry) => entry.startsWith(`${slowestName}=`))).toBe(true);
    // A withheld budget names the steps it withheld, in the order the next pass will meet them.
    expect(summary).toContain("notReached=");
    expect(summary).toMatch(/withheld=\[[^\]]*charlie/);
  });

  it("names a step that is still in flight past the bound instead of staying silent", async () => {
    const warned: string[] = [];
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
      warned.push(String(args[0]));
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const manager = managerFor(root, "proj-stalling", {
      maintenanceStepStallWarnMs: 20,
      maintenanceStepWatchdogIntervalMs: 5,
    });
    await (manager as never as {
      runMaintenanceStepList: (label: string, steps: Array<{ name: string; fn: () => Promise<unknown> }>) => Promise<void>;
    }).runMaintenanceStepList("batch 2", [
      { name: "hung-sweep", fn: async () => { await sleep(120); } },
    ]);

    warnSpy.mockRestore();
    errorSpy.mockRestore();

    const stall = warned.find((line) => line.includes("has not completed after"));
    expect(stall).toBeDefined();
    expect(stall).toContain('Maintenance batch 2 step "hung-sweep"');
    expect(stall).toContain("project=proj-stalling");
  });
});
