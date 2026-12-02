import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SelfHealingManager } from "../self-healing.js";

/*
FNXC:MaintenanceEssentialSegment 2026-12-02-21:18 (RUFU-1232 — a pass that discharges a bounded wait must never be scheduled behind churn):
RUFU-1298 bounded one step and truncated one batch, and the composition starved the release path: batch 2
registers 106 steps, spends its 8-minute budget after roughly 20, and rotates through a cursor that lives
in process memory, so a step at index 76 needs about five budget-cut passes and a restart rewinds it.
Measured 2026-12-02T20:25Z: `reconcile-orphaned-file-scope-holds` emitted nothing at all — not even the
`-no-action` row it authors for every candidate — for 6 h 18 m, while 77 continuations releasable by its
own predicate sat `held` on `done` blockers for 8 to 9 days.

Assertions are on COUNTS OF CALLS and on the reported tokens, never on elapsed wall time, matching
`self-healing-maintenance-step-wall-bound.test.ts`: rotating steps are each made SLOWER than the whole
allowance, so exactly one rotating step can run per pass and rotation is arithmetic rather than racy. The
essential steps are instant, so their exemption is what is measured, not a timing margin.
*/

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function managerFor(rootDir: string, projectId = "proj-test", options: Record<string, unknown> = {}) {
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false })),
    getAsyncLayer: vi.fn(() => ({ projectId })),
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as never;
  return new SelfHealingManager(store, { rootDir, ...options } as never);
}

type Step = { name: string; fn: () => Promise<unknown>; essential?: true };

async function runBatch(manager: unknown, label: string, steps: Step[]): Promise<void> {
  await (manager as {
    runMaintenanceStepList: (label: string, steps: Step[]) => Promise<void>;
  }).runMaintenanceStepList(label, steps);
}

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

describe("maintenance essential segment (RUFU-1232)", () => {
  let root = "";

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "self-healing-essential-segment-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("runs every essential step on a pass whose budget is already spent", async () => {
    // A budget of 1 ms is spent before the loop's first check, so only an exempt step can run at all.
    const manager = managerFor(root, "proj-test", {
      maintenanceStepWallBoundMs: 5_000,
      maintenanceBatchBudgetMs: 1,
    });
    const calls: string[] = [];
    const step = (name: string, essential?: true): Step => ({
      name,
      ...(essential ? { essential } : {}),
      fn: async () => {
        calls.push(name);
      },
    });

    const { lines } = await withCapturedLog(() =>
      runBatch(manager, "batch 2", [step("lease-churn"), step("release-file-scope-holds", true), step("worktree-prune")]),
    );

    // The rotating set was never entered, yet the essential pass ran — which is the whole invariant.
    expect(calls).toEqual(["release-file-scope-holds"]);
    const reported = lines.join("\n");
    expect(reported).toContain("essential=1/1");
    expect(reported).toContain("notReached=2");
    expect(reported).toContain('resume-at="lease-churn"');
  });

  it("visits the essential step on EVERY pass without shifting where rotation resumes", async () => {
    /*
    Each rotating step (25 ms) is slower than the whole budget (8 ms), so exactly one rotating step runs
    per pass. The essential step is instant and exempt, so it must appear in all four passes while the
    rotating walk covers a → b → c → a as if it were not in the list at all.
    */
    const manager = managerFor(root, "proj-test", {
      maintenanceStepWallBoundMs: 5_000,
      maintenanceBatchBudgetMs: 8,
    });
    let reached: string[] = [];
    const rotating = (name: string): Step => ({
      name,
      fn: async () => {
        reached.push(name);
        await sleep(25);
      },
    });
    const steps: Step[] = [
      rotating("a"),
      {
        name: "essential",
        essential: true,
        fn: async () => {
          reached.push("essential");
        },
      },
      rotating("b"),
      rotating("c"),
    ];

    const expected: Array<{ ran: string[]; resume: string }> = [
      { ran: ["essential", "a"], resume: 'resume-at="b"' },
      { ran: ["essential", "b"], resume: 'resume-at="c"' },
      { ran: ["essential", "c"], resume: 'resume-at="a"' },
      { ran: ["essential", "a"], resume: 'resume-at="b"' },
    ];

    for (const pass of expected) {
      reached = [];
      const { lines } = await withCapturedLog(() => runBatch(manager, "batch 2", steps));
      // The essential step is visited first on every pass; rotation covers exactly one step per pass.
      expect(reached).toEqual(pass.ran);
      const reported = lines.join("\n");
      expect(reported).toContain(pass.resume);
      expect(reported).toContain("notReached=2");
      expect(reported).toContain("essential=1/1");
      expect(reported).toContain("2/4 steps");
    }
  });

  it("does not let a slow essential step block the rotating set, and never launches a second copy", async () => {
    const manager = managerFor(root, "proj-test", {
      maintenanceStepWallBoundMs: 20,
      maintenanceBatchBudgetMs: 60_000,
    });
    const stuck = deferredStep();
    let essentialCalls = 0;
    let rotatingCalls = 0;
    const steps: Step[] = [
      {
        name: "slow-essential",
        essential: true,
        fn: () => {
          essentialCalls++;
          return stuck.promise;
        },
      },
      {
        name: "rotating",
        fn: async () => {
          rotatingCalls++;
        },
      },
    ];

    const first = await withCapturedLog(() => runBatch(manager, "batch 2", steps));
    expect(first.lines.join("\n")).toContain("timedOut=1");
    // The rotating set still ran while the essential orphan kept going.
    expect(rotatingCalls).toBe(1);

    const second = await withCapturedLog(() => runBatch(manager, "batch 2", steps));
    const reported = second.lines.join("\n");
    expect(reported).toContain('step "slow-essential" deferred');
    expect(reported).toContain("deferred=1");
    // No second copy on top of the orphan, and the rotating set is not held hostage to it.
    expect(essentialCalls).toBe(1);
    expect(rotatingCalls).toBe(2);

    stuck.resolve();
  });
});
