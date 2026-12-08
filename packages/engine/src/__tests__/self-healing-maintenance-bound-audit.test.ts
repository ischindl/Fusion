/*
FNXC:MaintenanceBoundAudit 2026-12-08-18:25 (RUFU-1247 Step 1 / Step 4 / Step 5):
Direct behavioral coverage for the three halves of the maintenance-starvation class that RUFU-1298
left unshipped: the durable refusal rows (Step 1), the startup walk through the same bounded seam
(Step 4), and the orphan-branch pass's own budget with a rotating cursor (Step 5, RUFU-1298 Step 3).

Assertions are on COUNTS OF CALLS and on ROW SHAPES, never on elapsed wall time beyond the injected
millisecond seams — a test that waits out a real 90 s bound or a real 60 s pass budget is the
slow-test class this repo forbids. The orphan-walk tests assert the card's "bounding must not drop
work" constraint as a set identity: three bounded passes over 250 branches inspect every branch
exactly once.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SelfHealingManager } from "../self-healing.js";
import {
  MAINTENANCE_BATCH_BUDGET_EXCEEDED_EVENT,
  MAINTENANCE_STEP_DEADLINE_EXCEEDED_EVENT,
} from "../self-healing/maintenance-bound-audit.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function managerFor(rootDir: string, projectId = "proj-test", options: Record<string, unknown> = {}) {
  const rows: Array<Record<string, unknown>> = [];
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false })),
    getAsyncLayer: vi.fn(() => ({ projectId })),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded.
    workflowDefinitionEpoch: vi.fn(() => 0),
    recordRunAuditEvent: vi.fn(async (row: Record<string, unknown>) => {
      rows.push(row);
    }),
  } as never;
  const manager = new SelfHealingManager(store, { rootDir, ...options } as never);
  return { manager, rows };
}

type StepList = Array<{ name: string; fn: () => Promise<unknown> }>;

async function runBatch(manager: unknown, label: string, steps: StepList): Promise<void> {
  await (manager as {
    runMaintenanceStepList: (label: string, steps: StepList) => Promise<void>;
  }).runMaintenanceStepList(label, steps);
}

async function runStartupWalk(manager: unknown, steps: StepList): Promise<void> {
  await (manager as {
    runStartupStepList: (steps: StepList) => Promise<void>;
  }).runStartupStepList(steps);
}

async function runOrphanWalk(manager: unknown, branches: string[]): Promise<number> {
  return (manager as {
    runOrphanedBranchCleanup: (branches: string[]) => Promise<number>;
  }).runOrphanedBranchCleanup(branches);
}

/** A promise that only settles when the test says so — a step the fuse must detach from. */
function deferredStep() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function withCapturedLog<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const capture = (...args: unknown[]) => lines.push(String(args[0]));
  const logSpy = vi.spyOn(console, "log").mockImplementation(capture);
  const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(capture);
  try {
    const result = await run();
    return { result, lines };
  } finally {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
}

describe("maintenance bound refusal audit rows (RUFU-1247 Step 1)", () => {
  let root = "";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "self-healing-bound-audit-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("emits maintenance:step-deadline-exceeded when a step is handed back", async () => {
    const { manager, rows } = managerFor(root, "proj-audit", { maintenanceStepWallBoundMs: 20 });
    const stuck = deferredStep();
    let laterRan = false;

    await runBatch(manager, "batch 1", [
      { name: "stuck", fn: () => stuck.promise },
      {
        name: "later",
        fn: async () => {
          laterRan = true;
        },
      },
    ]);
    stuck.resolve();

    // The queue moved on: a hand-back is not a stop.
    expect(laterRan).toBe(true);

    const row = rows.find((r) => r.mutationType === MAINTENANCE_STEP_DEADLINE_EXCEEDED_EVENT);
    expect(row).toBeDefined();
    expect(row!.target).toBe("stuck");
    const metadata = row!.metadata as Record<string, unknown>;
    // Row shape is ids/counts/fixed enums only — the closed key set IS the hygiene assertion.
    expect(Object.keys(metadata).sort()).toEqual(
      ["phase", "step", "boundMs", "projectId", "outcome"].sort(),
    );
    expect(metadata).toMatchObject({
      phase: "batch-1",
      step: "stuck",
      boundMs: 20,
      projectId: "proj-audit",
      outcome: "handed-back",
    });
  });

  it("emits maintenance:batch-budget-exceeded when the budget cut withholds steps", async () => {
    const { manager, rows } = managerFor(root, "proj-audit", {
      maintenanceBatchBudgetMs: 25,
      maintenanceStepWallBoundMs: 5_000,
    });
    const steps: StepList = Array.from({ length: 8 }, (_, i) => ({
      name: `step-${i}`,
      fn: () => sleep(10),
    }));

    await runBatch(manager, "batch 2", steps);

    const row = rows.find((r) => r.mutationType === MAINTENANCE_BATCH_BUDGET_EXCEEDED_EVENT);
    expect(row).toBeDefined();
    const metadata = row!.metadata as Record<string, unknown>;
    expect(metadata.phase).toBe("batch-2");
    expect(metadata.budgetMs).toBe(25);
    expect(metadata.projectId).toBe("proj-audit");
    expect(metadata.outcome).toBe("budget-cut");
    const notReached = metadata.notReached as number;
    expect(notReached).toBeGreaterThan(0);
    expect(Array.isArray(metadata.withheldStepNames)).toBe(true);
    expect((metadata.withheldStepNames as string[]).length).toBeLessThanOrEqual(6);
  });

  it("routes the startup walk through the same bounded seam", async () => {
    const { manager, rows } = managerFor(root, "proj-audit", { maintenanceStepWallBoundMs: 20 });
    const stuck = deferredStep();
    let laterRan = false;

    await runStartupWalk(manager, [
      { name: "stuck-startup", fn: () => stuck.promise },
      {
        name: "later-startup",
        fn: async () => {
          laterRan = true;
        },
      },
    ]);
    stuck.resolve();

    // Boot does not wait for the orphan: the remaining startup steps still run.
    expect(laterRan).toBe(true);

    const row = rows.find((r) => r.mutationType === MAINTENANCE_STEP_DEADLINE_EXCEEDED_EVENT);
    expect(row).toBeDefined();
    const metadata = row!.metadata as Record<string, unknown>;
    expect(metadata.phase).toBe("startup");
    expect(metadata.step).toBe("stuck-startup");

    // The hand-back shape is the maintenance one: the orphan is registered so the first maintenance
    // pass defers a second copy instead of racing it.
    expect(
      (manager as { maintenanceStepsPastBound: Set<string> }).maintenanceStepsPastBound.has(
        "stuck-startup",
      ),
    ).toBe(true);
  });
});

describe("orphan-branch pass budget and rotation (RUFU-1247 Step 5)", () => {
  let root = "";
  const branches = Array.from({ length: 250 }, (_, i) => `fusion/orphan-${i}`);

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "self-healing-orphan-budget-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function managerWithInspectStub(options: Record<string, unknown> = {}) {
    const { manager, rows } = managerFor(root, "proj-orphan", options);
    const inspected: string[] = [];
    (manager as { inspectOrphanedBranch: (branch: string) => Promise<null> }).inspectOrphanedBranch =
      vi.fn(async (branch: string) => {
        inspected.push(branch);
        return null;
      });
    return { manager, rows, inspected };
  }

  it("bounds one pass by the inspection budget and rotates without dropping work", async () => {
    const { manager, inspected } = managerWithInspectStub({ orphanedBranchInspectionBudget: 100 });

    await runOrphanWalk(manager, branches);
    expect(inspected.length).toBe(100);

    await runOrphanWalk(manager, branches);
    expect(inspected.length).toBe(200);

    await runOrphanWalk(manager, branches);
    expect(inspected.length).toBe(250);

    // The card's constraint, asserted as a set identity: bounding deferred work, it never dropped it.
    expect(new Set(inspected).size).toBe(branches.length);
    expect(inspected.slice().sort()).toEqual(branches.slice().sort());
  });

  it("bounds one pass by the wall budget and reports the deferral loudly", async () => {
    const { manager, inspected } = managerWithInspectStub({ orphanedBranchPassBudgetMs: 30 });
    (
      manager as { inspectOrphanedBranch: (branch: string) => Promise<null> }
    ).inspectOrphanedBranch = vi.fn(async (branch: string) => {
      await sleep(50);
      inspected.push(branch);
      return null;
    });

    const { lines } = await withCapturedLog(() => runOrphanWalk(manager, branches));

    // The bound is consulted BEFORE each probe: one 50 ms probe fits the 30 ms budget only by
    // overrunning once, so exactly one branch is inspected and the rest are deferred, counted.
    expect(inspected.length).toBe(1);
    expect(lines.join("\n")).toContain("deferred 249");
  });
});
