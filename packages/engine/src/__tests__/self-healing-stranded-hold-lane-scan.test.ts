/*
FNXC:StrandedHoldLaneScan 2026-12-04-14:51 (RUFU-1351):

Measured on this host's largest board, 4 h after RUFU-1311's resuming cursor shipped and deployed:

  Stranded-hold sweep: project=proj_9326d74a133b421a pages=1 examined=0 candidates=0 seeded=0
    silent-bails=0 truncated=true resumedFrom=0 scanMs=337164

`examined=0` with `scanMs` in the minutes is the whole defect: the pass spent its bound on ONE
`listTasks({slim:false, limit:500})` page read, because the bound was only consulted between CARDS. The
class this sweep owns kept being reported by the detect-only watchdog (`Stalled card RUFU-1290: idle 980m
in 'todo' (status=null) … nothing is scheduled to advance it`) while its owner ran past it — 105 such
cards in 24 h, and `evaluateStrandedHoldContinuation` answers `ready` for 100 of them.

The same pass in a smaller project printed `silent-bails=69 (classifier:not-hold-column=69)`: a whole-board
walk pays a page read, an IR resolution and a bail for every card it can only refuse.

So the sweep gets a lane-scoped SELECT, a smaller page, and a bound consulted BEFORE the read is issued,
priced by the last page's own measured duration. Each half is asserted here through the store's read calls
and the one summary line an operator can grep in production.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings, Task, TaskStore, WorkflowIr } from "@fusion/core";

const { recordRunAuditEventMock, resolveWorkflowIrForTaskMock, resolveProjectColumnsForRolesMock, logLines } =
  vi.hoisted(() => ({
    recordRunAuditEventMock: vi.fn(async () => undefined),
    resolveWorkflowIrForTaskMock: vi.fn(),
    resolveProjectColumnsForRolesMock: vi.fn(async () => new Set<string>(["planning"])),
    logLines: [] as string[],
  }));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
  resolveProjectColumnsForRoles: resolveProjectColumnsForRolesMock,
}));
vi.mock("../util/run-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/run-audit.js")>()),
  createRunAuditor: vi.fn(() => ({ database: recordRunAuditEventMock })),
}));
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

/** The lane the project's vocabulary marks `hold`, and a lane it does not. */
const HOLD = "planning";
const OTHER = "in-progress";

function ir(): WorkflowIr {
  return {
    version: "v2", name: "lane-scan", columns: [
      { id: HOLD, name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: OTHER, name: "Working", traits: [{ trait: "wip" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: HOLD },
      { id: "plan-review", kind: "optional-group", column: HOLD, config: { defaultOn: true } },
    ],
    edges: [{ from: "start", to: "plan-review" }],
  } as unknown as WorkflowIr;
}

function card(id: string, column: string): Task {
  const stale = new Date(Date.now() - 3_600_000).toISOString();
  return {
    id, title: id, description: "d", column, status: null, dependencies: [],
    steps: [], currentStep: 0, log: [], createdAt: stale, updatedAt: stale, columnMovedAt: stale,
    workflowStepResults: [], enabledWorkflowSteps: ["plan-review"],
  } as unknown as Task;
}

interface ReadCall { offset: number; limit?: number; columns?: readonly string[] }
interface Harness { calls: ReadCall[]; handedOut: string[][] }

/**
 * The fake honours `columns` the way the SELECT does, so "the sweep never looked at that lane" is a fact
 * about the read the store was asked for — not about a card being silently bailed after being read.
 */
function storeFor(tasks: Task[], harness: Harness): TaskStore {
  return {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false } as Settings)),
    listTasks: vi.fn(async (opts: { offset?: number; limit?: number; columns?: readonly string[] } = {}) => {
      const offset = opts.offset ?? 0;
      harness.calls.push({ offset, limit: opts.limit, columns: opts.columns });
      const scoped = opts.columns && opts.columns.length > 0
        ? tasks.filter((task) => opts.columns!.includes(task.column))
        : tasks;
      const page = scoped.slice(offset, offset + (opts.limit ?? 500));
      harness.handedOut.push(page.map((task) => task.id));
      return page;
    }),
    getTask: vi.fn(async (id: string) => tasks.find((task) => task.id === id) ?? null),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    getTasksDir: vi.fn(() => ""),
    getAsyncLayer: vi.fn(() => ({ projectId: "proj-lane-scan" })),
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore;
}

function board(holdCount = 4): Task[] {
  return [
    ...Array.from({ length: holdCount }, (_unused, i) => card(`HOLD-${i}`, HOLD)),
    ...Array.from({ length: 6 }, (_unused, i) => card(`OTHER-${i}`, OTHER)),
  ];
}

const summaries = () => logLines.filter((line) => line.includes("Stranded-hold sweep"));
const field = (line: string, key: string): string => line.match(new RegExp(`${key}=([^\\s]+)`))?.[1] ?? "";

describe("stranded-hold sweep lane-scoped scan", () => {
  beforeEach(() => {
    logLines.length = 0;
    resolveWorkflowIrForTaskMock.mockReset();
    resolveWorkflowIrForTaskMock.mockResolvedValue(ir());
    resolveProjectColumnsForRolesMock.mockReset();
    resolveProjectColumnsForRolesMock.mockResolvedValue(new Set<string>([HOLD]));
    recordRunAuditEventMock.mockClear();
  });
  afterEach(() => vi.restoreAllMocks());

  it("asks the SELECT only for the planning lanes its vocabulary names", async () => {
    const harness: Harness = { calls: [], handedOut: [] };
    const manager = new SelfHealingManager(storeFor(board(), harness), { rootDir: "/repo" });

    await manager.reconcileStrandedHoldContinuations();

    expect(harness.calls.length).toBeGreaterThan(0);
    for (const call of harness.calls) {
      expect(call.columns).toEqual(expect.arrayContaining([HOLD]));
      expect(call.columns ?? []).not.toContain(OTHER);
    }
    // A card read only to be refused cost a hydrated row, an IR resolution and a bail.
    for (const handed of harness.handedOut) {
      expect(handed.filter((id) => id.startsWith("OTHER-"))).toEqual([]);
    }
    /*
    FNXC:StrandedHoldPlanningLane 2026-12-07-04:45 (RUFU-1322):
    The scope label was `hold`, because the sweep resolved one trait. `evaluateStrandedHoldContinuation` now
    admits the whole planning lane (hold OR intake), and a SELECT narrower than the classifier's own lane set
    would make cards candidates to the function and invisible to the walk — the ownerless-card defect again,
    one layer up. So the label is `planning`, and the fake resolver above still returns only HOLD, which is
    what keeps THIS test's real claim standing: a WIP lane is never read, whatever the label says.
    */
    expect(field(summaries().at(-1)!, "laneScope")).toBe("planning");
    expect(field(summaries().at(-1)!, "examined")).toBe("4");
    // Completeness is now its own field: an aggregate bail count cannot prove a named card was reached.
    expect(field(summaries().at(-1)!, "scan")).toBe("scan-complete");
  });

  it("lightens NOTHING when the lane vocabulary cannot be answered", async () => {
    resolveProjectColumnsForRolesMock.mockRejectedValue(new Error("vocabulary unreadable"));
    const harness: Harness = { calls: [], handedOut: [] };
    const manager = new SelfHealingManager(storeFor(board(), harness), { rootDir: "/repo" });

    await manager.reconcileStrandedHoldContinuations();

    // An unreadable vocabulary must not turn the owner of a class into a sweep of zero cards.
    expect(harness.calls[0].columns).toBeUndefined();
    expect(field(summaries().at(-1)!, "laneScope")).toBe("none");
    expect(field(summaries().at(-1)!, "examined")).toBe("10");
  });

  it("does not issue a page read the pass cannot afford", async () => {
    const harness: Harness = { calls: [], handedOut: [] };
    let pageMs = 0;
    const manager = new SelfHealingManager(storeFor(board(), harness), {
      rootDir: "/repo",
      strandedHoldScanWallBoundMs: 1_000,
      strandedHoldScanPageLimit: 2,
      // Every page read costs 5 s: the first fits, the second would blow the bound on its own.
      strandedHoldPageReadClock: () => (pageMs += 5_000),
    } as never);

    await manager.reconcileStrandedHoldContinuations();

    // The pre-read check is the whole point: a bound consulted only between cards spends itself on one read.
    expect(harness.calls.length).toBe(1);
    const line = summaries().at(-1)!;
    expect(field(line, "readWithheld")).toBe("true");
    expect(field(line, "truncated")).toBe("true");
    expect(field(line, "pageLimit")).toBe("2");
  });

  it("a withheld pass resumes at the card after the last one it examined", async () => {
    const harness: Harness = { calls: [], handedOut: [] };
    let firstPass = true;
    let expensiveReadMs = 0;
    const manager = new SelfHealingManager(storeFor(board(), harness), {
      rootDir: "/repo",
      strandedHoldScanWallBoundMs: 1_000,
      strandedHoldScanPageLimit: 2,
      strandedHoldPageReadClock: () => {
        // Expensive while the first pass runs, free afterwards, so pass 2 gets to work.
        if (firstPass) expensiveReadMs += 5_000;
        return expensiveReadMs;
      },
    } as never);

    await manager.reconcileStrandedHoldContinuations();
    firstPass = false;
    harness.calls.length = 0;
    harness.handedOut.length = 0;
    await manager.reconcileStrandedHoldContinuations();

    const lines = summaries();
    expect(lines.length).toBeGreaterThanOrEqual(2);
    // Pass 1 examined exactly one page of 2 and stopped; the cursor must sit at 2, not at 0.
    expect(field(lines[0], "readWithheld")).toBe("true");
    expect(field(lines[1], "resumedFrom")).toBe("2");
    expect(harness.handedOut[0]?.[0]).toBe("HOLD-2");
  });

  /*
  FNXC:StrandedHoldLaneScan 2026-12-04-14:51 (RUFU-1351): the cursor is per PAGE, not per pass.
  This is the assertion that fails against RUFU-1311's `offset + examinedInPass`: on a truncated pass that
  already finished one page, that expression counts the finished page twice and the next pass resumes two
  cards late — HOLD-0 and HOLD-1 would be skipped by a sweep that reports having examined them.
  */
  it("a truncation on the SECOND page resumes at the first card never examined", async () => {
    const harness: Harness = { calls: [], handedOut: [] };
    let scanClock = 0;
    const manager = new SelfHealingManager(storeFor(board(6), harness), {
      rootDir: "/repo",
      // 100 ms of "work" per clock read: page 1 is finished, the bound expires on the second page's first card.
      strandedHoldScanWallBoundMs: 550,
      strandedHoldScanClock: () => (scanClock += 100),
      strandedHoldScanPageLimit: 2,
    } as never);

    await manager.reconcileStrandedHoldContinuations();
    harness.handedOut.length = 0;
    await manager.reconcileStrandedHoldContinuations();

    const lines = summaries();
    expect(field(lines[0], "truncated")).toBe("true");
    expect(field(lines[1], "resumedFrom")).toBe("3");
    expect(harness.handedOut[0]?.[0]).toBe("HOLD-3");
  });

  /*
  FNXC:StrandedHoldScanCost 2026-12-15-14:47 (RUFU-1359):
  The motivating production line was `pages=0 readWithheld=true scanMs=96916` - a pass that spent its whole
  bound BEFORE the first page read, with nothing in the line separating "the pre-loop wait ate it" from
  "a page read ate it". `preLoopMs` names the wait on every pass; `carriedPageMs` names the page whose
  measured cost carried the pass over the bound, and stays explicitly EMPTY when no page was carried.
  */
  it("names the pre-loop wait when the bound expires before the first page", async () => {
    const harness: Harness = { calls: [], handedOut: [] };
    let n = 0;
    const manager = new SelfHealingManager(storeFor(board(), harness), {
      rootDir: "/repo",
      strandedHoldScanWallBoundMs: 1_000,
      // First read is the scan start (0); every later read sees the bound already spent.
      strandedHoldScanClock: () => (++n === 1 ? 0 : 100_000),
    } as never);

    await manager.reconcileStrandedHoldContinuations();

    const line = summaries().at(-1)!;
    expect(field(line, "preLoopMs")).toBe("100000");
    // No page was ever read: the carried-page field is explicitly empty, not absent.
    expect(line).toContain("carriedPageMs=");
    expect(field(line, "carriedPageMs")).toBe("");
    expect(field(line, "pages")).toBe("0");
    expect(field(line, "readWithheld")).toBe("true");
    expect(harness.calls.length).toBe(0);
  });

  it("names the page whose measured cost carried the pass over the bound", async () => {
    const harness: Harness = { calls: [], handedOut: [] };
    let pageMs = 0;
    const manager = new SelfHealingManager(storeFor(board(), harness), {
      rootDir: "/repo",
      strandedHoldScanWallBoundMs: 1_000,
      strandedHoldScanPageLimit: 2,
      // The scan clock never moves: only the page-read clock prices the pass, so the carried page is
      // unambiguously the 5 s read itself.
      strandedHoldScanClock: () => 0,
      strandedHoldPageReadClock: () => (pageMs += 5_000),
    } as never);

    await manager.reconcileStrandedHoldContinuations();

    const line = summaries().at(-1)!;
    expect(field(line, "carriedPageMs")).toBe("5000");
    expect(field(line, "preLoopMs")).toBe("0");
    expect(field(line, "readWithheld")).toBe("true");
    expect(field(line, "pages")).toBe("1");
  });
});
