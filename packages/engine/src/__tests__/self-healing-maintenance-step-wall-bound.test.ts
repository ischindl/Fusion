import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SelfHealingManager } from "../self-healing.js";

/*
FNXC:MaintenanceStepWallBound 2026-12-01-20:36 (RUFU-1298 Step 5):
RUFU-1223 made a long step visible; nothing bounded it. Measured on the deployed engine 2026-12-01, batch
1 steps `reconcile-orphaned-task-dirs` (967 637 ms) and `reconcile-long-term-memory-budget` (731 366 ms)
held the process while the same project's scheduler pass reported `unattributed=727269ms` with
`reads(tasks=1)` and 1061 of 1070 cards left unevaluated: the sweep was starved, not slow.

Assertions here are on COUNTS OF CALLS and on the reported tokens, never on elapsed wall time — a test
that waits out a real 90 s bound is the slow-test class this repo forbids, and a duration assertion would
be a flake. The bounds are therefore injected at milliseconds through the test seams.
*/

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function managerFor(rootDir: string, projectId = "proj-test", options: Record<string, unknown> = {}) {
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false })),
    getAsyncLayer: vi.fn(() => ({ projectId })),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded.
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as never;
  return new SelfHealingManager(store, { rootDir, ...options } as never);
}

type StepList = Array<{ name: string; fn: () => Promise<unknown> }>;

async function runBatch(
  manager: unknown,
  label: string,
  steps: StepList,
): Promise<void> {
  await (manager as {
    runMaintenanceStepList: (label: string, steps: StepList) => Promise<void>;
  }).runMaintenanceStepList(label, steps);
}

/** A promise that only settles when the test says so — a step the fuse must detach from. */
function deferredStep() {
  let resolve!: () => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withCapturedLog<T>(run: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const capture = (...args: unknown[]) => lines.push(String(args[0]));
  const errorSpy = vi.spyOn(console, "error").mockImplementation(capture);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(capture);
  try {
    const result = await run();
    return { result, lines };
  } finally {
    errorSpy.mockRestore();
    warnSpy.mockRestore();
  }
}

describe("maintenance step wall bound and batch budget (RUFU-1298 Step 5)", () => {
  let root = "";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "self-healing-wall-bound-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("hands the loop back when a step never settles and reports timedOut=", async () => {
    const manager = managerFor(root, "proj-test", { maintenanceStepWallBoundMs: 20 });
    const stuck = deferredStep();
    let laterRan = false;

    const { lines } = await withCapturedLog(() =>
      runBatch(manager, "batch 1", [
        { name: "stuck", fn: () => stuck.promise },
        {
          name: "after",
          fn: async () => {
            laterRan = true;
          },
        },
      ]),
    );

    // The batch returned while `stuck` was still pending — that IS the fuse.
    expect(laterRan).toBe(true);
    const summary = lines.find((line) => line.includes("Maintenance batch 1 complete"));
    expect(summary).toContain("Maintenance batch 1 complete (project=proj-test):");
    expect(summary).toContain("timedOut=1");
    expect(lines.some((line) => line.includes('step "stuck" hit its 20ms wall bound'))).toBe(true);

    stuck.resolve();
  });

  it("does not start a second copy while the orphan runs, and reports deferred=", async () => {
    const manager = managerFor(root, "proj-test", { maintenanceStepWallBoundMs: 20 });
    const stuck = deferredStep();
    let calls = 0;
    const steps: StepList = [
      {
        name: "stuck",
        fn: () => {
          calls++;
          return stuck.promise;
        },
      },
    ];

    const first = await withCapturedLog(() => runBatch(manager, "batch 1", steps));
    expect(first.lines.join("\n")).toContain("timedOut=1");
    expect(calls).toBe(1);

    const second = await withCapturedLog(() => runBatch(manager, "batch 1", steps));
    expect(second.lines.join("\n")).toContain("deferred=1");
    expect(second.lines.some((line) => line.includes('step "stuck" deferred'))).toBe(true);
    // No second copy was launched on top of the orphan.
    expect(calls).toBe(1);

    stuck.resolve();
  });

  it("clears the guard when the detached orphan settles, so the step runs again", async () => {
    const manager = managerFor(root, "proj-test", { maintenanceStepWallBoundMs: 20 });
    let calls = 0;
    const firstRun = deferredStep();
    const steps: StepList = [
      {
        name: "recovering",
        fn: () => {
          calls++;
          return calls === 1 ? firstRun.promise : Promise.resolve();
        },
      },
    ];

    await withCapturedLog(() => runBatch(manager, "batch 1", steps));
    expect(calls).toBe(1);

    firstRun.resolve();
    // The guard is cleared by the orphan's settlement; give the attached handler a turn to run.
    await sleep(0);

    await withCapturedLog(() => runBatch(manager, "batch 1", steps));
    expect(calls).toBe(2);
  });

  it("reports a step that dies AFTER the fuse instead of swallowing it", async () => {
    const manager = managerFor(root, "proj-test", { maintenanceStepWallBoundMs: 20 });
    const stuck = deferredStep();

    const { lines } = await withCapturedLog(async () => {
      await runBatch(manager, "batch 1", [{ name: "late-failure", fn: () => stuck.promise }]);
      // The rejection arrives after the batch already handed the loop back.
      stuck.reject(new Error("died late"));
      await sleep(10);
    });

    const reported = lines.join("\n");
    expect(reported).toContain("timedOut=1");
    expect(reported).toContain('step "late-failure" failed after its 20ms bound');
    expect(reported).toContain("died late");
  });

  it("resumes the next pass where the budget cut this one, so no step is permanently starved", async () => {
    /*
    The budget is a per-batch allowance, so every pass gets a fresh one; each step is made slower than
    that allowance so exactly one step runs per pass and the rotation is observable rather than racy.
    */
    const manager = managerFor(root, "proj-test", {
      maintenanceStepWallBoundMs: 5_000,
      maintenanceBatchBudgetMs: 8,
    });
    const reached: string[] = [];
    const mk = (name: string) => ({
      name,
      fn: async () => {
        reached.push(name);
        await sleep(25);
      },
    });
    const steps: StepList = [mk("a"), mk("b"), mk("c"), mk("d")];

    const expectedAfter = [
      { ran: ["a"], resume: 'resume-at="b"' },
      { ran: ["a", "b"], resume: 'resume-at="c"' },
      { ran: ["a", "b", "c"], resume: 'resume-at="d"' },
      { ran: ["a", "b", "c", "d"], resume: 'resume-at="a"' },
    ];

    for (const pass of expectedAfter) {
      const { lines } = await withCapturedLog(() => runBatch(manager, "batch 2", steps));
      const reported = lines.join("\n");
      expect(reached).toEqual(pass.ran);
      expect(reported).toContain(pass.resume);
      expect(reported).toContain("notReached=3");
    }

    /*
    Pass 5 is the reset proof: with the cursor left at 1 the walk would run "b" next, so seeing "a" again
    says the cursor came back to the head after the list was completed.
    */
    const fifth = await withCapturedLog(() => runBatch(manager, "batch 2", steps));
    expect(reached).toEqual(["a", "b", "c", "d", "a"]);
    expect(fifth.lines.join("\n")).toContain('resume-at="b"');
  });

  it("reports no cut and leaves no cursor when the batch reaches every step", async () => {
    const manager = managerFor(root, "proj-test", {
      maintenanceStepWallBoundMs: 5_000,
      maintenanceBatchBudgetMs: 60_000,
    });

    const { lines } = await withCapturedLog(() =>
      runBatch(
        manager,
        "batch 1",
        ["a", "b", "c"].map((name) => ({ name, fn: async () => {} })),
      ),
    );

    const reported = lines.join("\n");
    expect(reported).toContain("3/3 steps");
    expect(reported).not.toContain("resume-at=");
    expect(reported).not.toContain("notReached=");
    expect(reported).not.toContain("timedOut=");
  });

  it("keeps failed= accounting for a step that throws inside the bound", async () => {
    const manager = managerFor(root, "proj-test", { maintenanceStepWallBoundMs: 5_000 });

    const { lines } = await withCapturedLog(() =>
      runBatch(manager, "batch 1", [
        {
          name: "thrower",
          fn: async () => {
            await sleep(10);
            throw new Error("step died");
          },
        },
      ]),
    );

    const summary = lines.find((line) => line.includes("Maintenance batch 1 complete"));
    expect(summary).toContain('slowest "thrower"');
    expect(summary).toContain("failed=1");
    expect(summary).not.toContain("timedOut=");
    expect(lines.join("\n")).toContain('step "thrower" failed: step died');
  });

  it("stops at the batch budget and names the steps it did not reach", async () => {
    const manager = managerFor(root, "proj-test", {
      maintenanceStepWallBoundMs: 5_000,
      maintenanceBatchBudgetMs: 10,
    });
    const reached: string[] = [];

    const { lines } = await withCapturedLog(() =>
      runBatch(manager, "batch 1", [
        {
          name: "first",
          fn: async () => {
            reached.push("first");
            await sleep(40);
          },
        },
        {
          name: "second",
          fn: async () => {
            reached.push("second");
          },
        },
        {
          name: "third",
          fn: async () => {
            reached.push("third");
          },
        },
      ]),
    );

    const summary = lines.find((line) => line.includes("Maintenance batch 1 complete"));
    expect(reached).toEqual(["first"]);
    expect(summary).toContain("notReached=2");
    // The pre-existing sentence shape is unchanged; the budget sentence only ever appends.
    expect(summary).toMatch(
      /Maintenance batch 1 complete \(project=proj-test\): \d+\/3 steps in \d+ms, slowest "first" \d+ms/,
    );
  });
});
