/*
FNXC:StrandedHoldScanCost 2026-12-04-00:37 (RUFU-1311):

Measured in production, not hypothesised. `reconcile-stranded-hold-continuations` is the OWNER of the
"planned card parked in the planning lane whose Plan Review never ran" class, and on this host's largest
board it COMPLETED ZERO PASSES IN 24 h while 131 passes hit their wall bound. Every smaller project printed
its summary (`pages=1 examined=21..373 …`); the biggest one printed nothing, so the sweep was invisible
exactly where it was failing — the RUFU-1223 promise ("a pass that classifies a candidate and writes
nothing is indistinguishable from a pass that never ran") was still unkept for the truncated half.

The cost that produced it, read straight off the pass:
  `listTasks({ slim: false, limit: 500, offset })`  — a page of FULLY HYDRATED rows (steps included);
  `evaluate(snapshot.id)` → `store.getTask(id)`      — then every one of those rows is re-read by id;
  `store.getSettings()` inside `evaluate`            — once PER CARD, not once per pass.
So 1 098 live cards cost ~1 098 hydrated page rows + ~1 098 individual re-reads + ~1 098 settings reads,
every pass, and `offset` restarts at 0 each pass: a truncated pass re-pays the head and never reaches the
tail.

Everything here is asserted through observables the sweep already owns — its read counts and its one summary
line — because those are what an operator can check against production.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore, WorkflowIr } from "@fusion/core";

const { recordRunAuditEventMock, resolveWorkflowIrForTaskMock, logLines } = vi.hoisted(() => ({
  recordRunAuditEventMock: vi.fn(async () => undefined),
  resolveWorkflowIrForTaskMock: vi.fn(),
  logLines: [] as string[],
}));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
}));
vi.mock("../util/run-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/run-audit.js")>()),
  createRunAuditor: vi.fn(() => ({ database: recordRunAuditEventMock })),
}));
/*
Partial mock: `createLogger` is what the sweep's `log` actually is, so intercepting the factory is the only
way to capture its summary line without re-implementing the logger module.
*/
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  createLogger: (name: string) => ({
    name,
    log: (m: string) => { logLines.push(m); },
    debug: () => {},
    info: (m: string) => { logLines.push(m); },
    warn: (m: string) => { logLines.push(m); },
    error: (m: string) => { logLines.push(m); },
    child: () => ({ log: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {} }),
  }),
}));

import { SelfHealingManager } from "../self-healing.js";

const HOLD = "todo";

function ir(): WorkflowIr {
  return {
    version: "v2", name: "scan-cost", columns: [
      { id: HOLD, name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "Working", traits: [{ trait: "wip" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: HOLD },
      { id: "plan-review", kind: "optional-group", column: HOLD, config: { defaultOn: true } },
    ],
    edges: [{ from: "start", to: "plan-review" }],
  } as unknown as WorkflowIr;
}

/** A card with no spec on disk: the classifier bails it, so the pass costs reads and writes nothing. */
function planningCard(id: string): Task {
  const stale = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id, title: id, description: "d", column: HOLD, status: null, dependencies: [],
    steps: [], currentStep: 0, log: [], createdAt: stale, updatedAt: stale, columnMovedAt: stale,
    workflowStepResults: [], enabledWorkflowSteps: ["plan-review"],
  } as unknown as Task;
}

interface ReadCounts { getTask: number; getSettings: number; hydratedPages: number; pages: number }

/** Which ids each `listTasks` call handed back — how the resume tests see the scan position. */
const handedOut: string[][] = [];

function storeFor(tasks: Task[], counts: ReadCounts): TaskStore {
  return {
    getSettings: vi.fn(async () => {
      counts.getSettings += 1;
      return { globalPause: false, enginePaused: false } as Settings;
    }),
    listTasks: vi.fn(async (opts: { slim?: boolean; offset?: number; limit?: number } = {}) => {
      counts.pages += 1;
      if (!opts?.slim) counts.hydratedPages += 1;
      const from = opts?.offset ?? 0;
      const to = from + (opts?.limit ?? 500);
      handedOut.push(tasks.slice(from, to).map((task) => task.id));
      return tasks.slice(from, to);
    }),
    getTask: vi.fn(async (id: string) => {
      counts.getTask += 1;
      return tasks.find((t) => t.id === id) ?? null;
    }),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    getTasksDir: vi.fn(() => ""),
    getAsyncLayer: vi.fn(() => ({ projectId: "proj-scan-cost" })),
    // RUFU-919 fixture surface: this test never syncs a workflow definition mid-pass.
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore;
}

const CARD_COUNT = 40;

  /*
  FNXC:StrandedHoldScanCost 2026-12-04-02:45 (RUFU-1311): the sweep's own bound must expire INSIDE the
  maintenance batch's, or the batch aborts the step from outside and the resume write is never reached. The
  first shipped default equalled the batch bound and made the cursor dead code — measured as 12 hand-backs and
  zero summaries for one project 47 min after that deploy. This guard is a numeric relation, not a comment.
  */
  it("bounds its own scan strictly inside the wall bound that aborts it", async () => {
    const mod = await import("../self-healing.js");
    expect(mod.STRANDED_HOLD_SCAN_WALL_BOUND_MS).toBeLessThan(mod.MAINTENANCE_STEP_WALL_BOUND_MS);
    expect(mod.MAINTENANCE_STEP_WALL_BOUND_MS - mod.STRANDED_HOLD_SCAN_WALL_BOUND_MS)
      .toBeGreaterThanOrEqual(10_000);
  });

describe("stranded-hold sweep scan cost", () => {
  beforeEach(() => {
    logLines.length = 0;
    handedOut.length = 0;
    resolveWorkflowIrForTaskMock.mockReset();
    resolveWorkflowIrForTaskMock.mockResolvedValue(ir());
    recordRunAuditEventMock.mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("does not re-read or re-read settings per card", async () => {
    const tasks = Array.from({ length: CARD_COUNT }, (_unused, i) => planningCard(`SCAN-${i}`));
    const counts: ReadCounts = { getTask: 0, getSettings: 0, hydratedPages: 0, pages: 0 };
    const manager = new SelfHealingManager(storeFor(tasks, counts), { rootDir: "/repo" });

    await manager.reconcileStrandedHoldContinuations();

    // The page already carried every row; re-reading each by id doubles the pass for no new information.
    // Only the post-decision re-read under the lifecycle lock may refetch, and no card here is a candidate.
    expect(counts.getTask).toBe(0);
    /*
    Settings are re-checked at a PAGE boundary, not per card: the author's intent was "a global pause that
    lands mid-pass must stop the pass", and a page is where that check is free. 1098 settings reads per pass
    was the same intent paid 1098 times.
    */
   expect(counts.getSettings).toBeLessThanOrEqual(Math.max(1, counts.pages));
  });

  it("a pass stopped by its own bound says it was truncated and where it stopped", async () => {
    const tasks = Array.from({ length: CARD_COUNT }, (_unused, i) => planningCard(`TRUNC-${i}`));
    const counts: ReadCounts = { getTask: 0, getSettings: 0, hydratedPages: 0, pages: 0 };
    let scanClock = 0;
    const manager = new SelfHealingManager(storeFor(tasks, counts), {
      rootDir: "/repo",
      strandedHoldScanWallBoundMs: 120,
      // 50 ms of "work" per read: the bound expires on the third card.
      strandedHoldScanClock: () => (scanClock += 50),
    } as never);

    await manager.reconcileStrandedHoldContinuations();

    const summary = logLines.filter((line) => line.includes("Stranded-hold sweep"));
    expect(summary.length).toBeGreaterThan(0);
    expect(summary[summary.length - 1]).toMatch(/truncated=true/);
    expect(summary[summary.length - 1]).toMatch(/resumedFrom=\d+/);
  });

  it("the next pass resumes where the truncated pass stopped", async () => {
    const tasks = Array.from({ length: CARD_COUNT }, (_unused, i) => planningCard(`RESUME-${i}`));
    const counts: ReadCounts = { getTask: 0, getSettings: 0, hydratedPages: 0, pages: 0 };
    let scanClock = 0;
    const manager = new SelfHealingManager(storeFor(tasks, counts), {
      rootDir: "/repo",
      strandedHoldScanWallBoundMs: 120,
      strandedHoldScanClock: () => (scanClock += 50),
    } as never);

    await manager.reconcileStrandedHoldContinuations();
    await manager.reconcileStrandedHoldContinuations();

    const summaries = logLines.filter((line) => line.includes("Stranded-hold sweep"));
    expect(summaries.length).toBeGreaterThanOrEqual(2);
    const resumedFrom = (line: string): number => Number(line.match(/resumedFrom=(\d+)/)?.[1] ?? -1);
    const examined = (line: string): number => Number(line.match(/examined=(\d+)/)?.[1] ?? -1);
    // A cursor-less pass re-pays the same head forever, which is how 1 098 cards survive every sweep.
    expect(resumedFrom(summaries[1])).toBeGreaterThan(resumedFrom(summaries[0]));
    expect(examined(summaries[1])).toBeGreaterThan(0);
    // The scan position, seen from the store side: pass 2 must be handed cards pass 1 never saw.
    expect(handedOut[1][0]).not.toBe(handedOut[0][0]);
  });
});
