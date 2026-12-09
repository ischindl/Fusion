/*
FNXC:SweepFailureAudit 2026-12-07-19:35 (RUFU-1368):
Characterization + ownership coverage for the stranded-continuation candidate-failure class, measured
against the production shape: 85 `sweep:candidate-failure` rows in one 4-hour window from this one sweep,
at least one `log.warn` per row, and no surface a human reads that said who owns the next failure.

The invariants this file holds, per the card's Surface Enumeration:

- A candidate whose repair threw is COUNTED (the per-window audit row and the pass tally), ATTRIBUTED to
  a named closed cause, VISIBLE on the failing card's History (bounded per window), and never re-printed
  per candidate per pass — on BOTH entry points into the shared body (the maintenance sweep and the
  stuck-session-kill boundary).
- The bound never destroys evidence: a different candidate still gets its own row and its own line, and
  the audit row count keeps matching the number of distinct failing candidates per window.

The harness reuses the CAS-faithful + due-gate-faithful shape of the stranded-continuation files, plus a
`logEntryOnce` double with the real store's window-dedupe semantics (the fake stores in this family often
lack the once-seam, and a bound asserted against a fake that ignores `windowMs` proves nothing).
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WEDGE_RENOTIFY_COOLDOWN_MS,
  type Settings,
  type Task,
  type TaskStore,
  type WorkflowWorkItem,
} from "@fusion/core";

const { recordRunAuditEventMock, resolveTaskLifecycleColumnsMock, resolveWorkflowIrForTaskMock } = vi.hoisted(() => ({
  recordRunAuditEventMock: vi.fn(async () => undefined),
  resolveTaskLifecycleColumnsMock: vi.fn(),
  resolveWorkflowIrForTaskMock: vi.fn(async () => ({ version: "v2", columns: [], nodes: [], edges: [] })),
}));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveTaskLifecycleColumns: resolveTaskLifecycleColumnsMock,
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
}));
vi.mock("../util/run-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/run-audit.js")>()),
  createRunAuditor: vi.fn(() => ({ database: recordRunAuditEventMock })),
}));

import { SelfHealingManager } from "../self-healing.js";
import {
  RECLAIM_DEFERRAL_LADDER_MS,
} from "../workflows/stranded-continuation-reclaim.js";

const STALE = 20 * 60_000;
const THIRTY_MINUTES = RECLAIM_DEFERRAL_LADDER_MS[0]!;
const PINNED_NOW = Date.parse("2026-12-07T12:30:00.000Z");

const staleIso = (ms = STALE) => new Date(Date.now() - ms).toISOString();

function workItem(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "wi-cand", runId: "run-cand", taskId: "RUFU-A", nodeId: "plan", kind: "task",
    state: "running", attempt: 0, retryAfter: null, deferredSince: null, lastError: null,
    leaseOwner: null, leaseExpiresAt: null, blockedReason: null,
    createdAt: staleIso(), updatedAt: staleIso(),
    ...overrides,
  } as unknown as WorkflowWorkItem;
}

interface HarnessOptions {
  /** Ids whose task read throws transiently; other ids resolve to a live card. */
  readFails?: string[];
  /** Make every row transition reject (the vanished-row / dead-writer shape). */
  transitionRejects?: boolean;
  /** Ids whose transition is made to throw a not-found-shaped error. */
  transitionNotFound?: string[];
}

/**
 * Stateful store on the production throw shape. `logEntryOnce` carries the real store's window-dedupe
 * semantics so the card-History bound is asserted against the seam that ships, not against a fake that
 * would ignore `windowMs`.
 */
function harness(rows: WorkflowWorkItem[], options: HarnessOptions = {}) {
  const live = rows.map((row) => ({ ...row }));
  const tasks = new Map<string, Task>();
  for (const row of rows) {
    tasks.set(row.taskId, { id: row.taskId, column: "todo", log: [] } as unknown as Task);
  }
  const logged: string[] = [];
  const onceMemo = new Map<string, number>();
  const store = {
    getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false } as Settings)),
    listDueWorkflowWorkItems: vi.fn(async (args: { now?: string; states?: string[] } = {}) => {
      const nowMs = args.now ? Date.parse(args.now) : Date.now();
      return live
        .filter((row) => (!args.states || args.states.includes(row.state))
          && (!row.leaseExpiresAt || Date.parse(row.leaseExpiresAt) <= nowMs)
          && (!row.retryAfter || Date.parse(row.retryAfter) <= nowMs))
        .map((row) => ({ ...row }));
    }),
    listWorkflowWorkItemsForTask: vi.fn(async (taskId: string) =>
      live.filter((row) => row.taskId === taskId).map((row) => ({ ...row }))),
    getTask: vi.fn(async (id: string) => {
      if (options.readFails?.includes(id)) throw new Error("connection terminated unexpectedly");
      const found = tasks.get(id);
      if (!found) throw new Error(`Task ${id} not found`);
      return found;
    }),
    transitionWorkflowWorkItem: vi.fn(async (id: string, state: string, patch: Record<string, unknown>) => {
      if (options.transitionRejects) throw new Error(`Workflow work item ${id} not found`);
      if (options.transitionNotFound?.includes(id)) throw new Error(`Workflow work item ${id} not found`);
      const row = live.find((entry) => entry.id === id);
      if (!row) throw new Error(`Workflow work item ${id} not found`);
      if (patch.expectedState !== undefined && row.state !== patch.expectedState) return { ...row };
      const { expectedState, expectedLeaseOwner, ...written } = patch;
      void expectedState; void expectedLeaseOwner;
      Object.assign(row, written, { state, updatedAt: new Date().toISOString() });
      return { ...row };
    }),
    logEntry: vi.fn(async (_id: string, message: string) => { logged.push(message); }),
    /* The real store's once-seam: one line per (dedupeKey, windowMs), then silence until the window turns. */
    logEntryOnce: vi.fn(async (id: string, input: { action: string; dedupeKey: string; windowMs: number }) => {
      const last = onceMemo.get(input.dedupeKey);
      if (last !== undefined && Date.now() - last < input.windowMs) return false;
      onceMemo.set(input.dedupeKey, Date.now());
      void id;
      logged.push(input.action);
      return true;
    }),
    recordRunAuditEvent: recordRunAuditEventMock,
    getRootDir: vi.fn(() => "/repo"),
    getTasksDir: vi.fn(() => ""),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded.
    workflowDefinitionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore;
  resolveTaskLifecycleColumnsMock.mockResolvedValue({ complete: "done" });
  let manager = new SelfHealingManager(store, { rootDir: "/repo" });
  return {
    store,
    logged,
    readRow: (id = "wi-cand") => ({ ...live.find((row) => row.id === id)! }),
    restart: () => { manager = new SelfHealingManager(store, { rootDir: "/repo" }); },
    manager: () => manager,
  };
}

function candidateFailureRows(): Array<Record<string, unknown>> {
  return recordRunAuditEventMock.mock.calls
    .map(([row]) => row as Record<string, unknown>)
    .filter((row) => row.mutationType === "sweep:candidate-failure");
}

/** Per-candidate console lines (the aggregate pass line has its own distinct sentence). */
function perCandidateWarnCount(): number {
  return consoleWarns().filter((message) => message.includes("failed for")).length;
}

function aggregateWarnCount(): number {
  return consoleWarns().filter((message) => message.includes("aggregate")).length;
}

let consoleWarns: () => string[];
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // mockClear does not reset an implementation a previous test installed; the sink must be
  // resolvable again or a later test's healthy candidate fails on a poisoned mock.
  recordRunAuditEventMock.mockReset();
  recordRunAuditEventMock.mockImplementation(async () => undefined);
  recordRunAuditEventMock.mockClear();
  const collected: string[] = [];
  consoleWarns = () => collected.splice(0, collected.length);
  warnSpy = vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    collected.push(String(args[0] ?? ""));
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("RUFU-1368 characterization — the candidate-failure volume as it ships", () => {
  it("counts one audit row and one console line per distinct failing candidate in a pass", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    recordRunAuditEventMock.mockClear();
    const rows = [
      workItem({ id: "wi-a", taskId: "RUFU-A" }),
      workItem({ id: "wi-b", taskId: "RUFU-B" }),
      workItem({ id: "wi-c", taskId: "RUFU-C" }),
    ];
    const h = harness(rows, { readFails: ["RUFU-A", "RUFU-B", "RUFU-C"] });

    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(0);

    // Audit rows are per distinct candidate (per window); the first pass prints one line per candidate.
    expect(candidateFailureRows()).toHaveLength(3);
    expect(new Set(candidateFailureRows().map((row) => row.taskId))).toEqual(new Set(["RUFU-A", "RUFU-B", "RUFU-C"]));
    expect(perCandidateWarnCount()).toBe(3);
  });

  it("attributes a failing card read to the task-read cause and a vanished row to row-transition", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    recordRunAuditEventMock.mockClear();
    // Shape 1: the card read throws transiently; the row's own transition still works.
    const readHarness = harness([workItem({ id: "wi-read", taskId: "RUFU-READ" })], {
      readFails: ["RUFU-READ"],
    });
    await readHarness.manager().reconcileStrandedWorkflowContinuations();
    const readRow = candidateFailureRows()[0];
    expect(readRow).toMatchObject({
      taskId: "RUFU-READ",
      metadata: expect.objectContaining({
        sweep: "reconcile-stranded-workflow-continuations",
        stage: "continuation-repair",
        cause: "task-read",
      }),
    });

    // Shape 2: the transition itself throws the store's not-found sentence for the vanished row.
    recordRunAuditEventMock.mockClear();
    const vanished = harness([workItem({ id: "wi-gone", taskId: "RUFU-GONE" })], {
      transitionNotFound: ["wi-gone"],
    });
    await vanished.manager().reconcileStrandedWorkflowContinuations();
    expect(candidateFailureRows()[0]?.metadata).toMatchObject({ cause: "row-transition" });
    // The throw came from the row's own writer: no stamp can land, and the row stays due.
    expect(vanished.readRow("wi-gone").retryAfter).toBeNull();
  });

  it("names the shape where the run-audit seam rejects after a successful transition", async () => {
    /*
    Shape 3: the row transition SUCCEEDS, then the run-audit seam rejects for the verdict row. Two facts
    must hold and the test names which is which:
    - the RECOVERY is not erased: the row stays moved to `runnable` even though its verdict row never
      landed, and the pass keeps its honest tally;
    - the failure is owned: one `sweep:candidate-failure` row names the card and attributes the throw to
      the audit seam (`cause: "audit-emit"`), never silence.
    Production's verdict audit forwards through the FN-9175 bounded seam, which absorbs sink failures, so
    this shape is reachable through a hostile injected auditor — exactly what the fake proves.
    */
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    recordRunAuditEventMock.mockClear();
    recordRunAuditEventMock.mockImplementation(async (row: { type?: unknown }) => {
      if (String(row?.type ?? "").startsWith("workflowWorkItem:")) {
        throw new Error("audit sink rejected");
      }
    });
    const h = harness([workItem({ id: "wi-ok", taskId: "RUFU-OK" })]);

    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(h.readRow("wi-ok").state).toBe("runnable");
    expect(candidateFailureRows()).toHaveLength(1);
    expect(candidateFailureRows()[0]?.metadata).toMatchObject({
      taskId: "RUFU-OK",
      cause: "audit-emit",
    });
  });
});

describe("RUFU-1368 — the console bound keeps the per-candidate line to one per window", () => {
  it("prints at most one per-candidate line per window and keeps the evidence flowing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    recordRunAuditEventMock.mockClear();
    const h = harness([workItem()], { readFails: ["RUFU-A"] });

    // Pass 1: one line, one row.
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(perCandidateWarnCount()).toBe(1);
    expect(candidateFailureRows()).toHaveLength(1);

    // Pass 2 inside the same window (the row is due again past its failure stamp): no second line,
    // no second row — but the candidate is still counted and still stamped.
    vi.advanceTimersByTime(THIRTY_MINUTES + 60_000);
    recordRunAuditEventMock.mockClear();
    consoleWarns();
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(perCandidateWarnCount()).toBe(0);
    expect(candidateFailureRows()).toHaveLength(0);
    expect(h.readRow().retryAfter).not.toBeNull();

    // Pass 3 in a NEW window: the line and the row return — the bound never destroys evidence.
    vi.advanceTimersByTime(WEDGE_RENOTIFY_COOLDOWN_MS);
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(perCandidateWarnCount()).toBe(1);
    expect(candidateFailureRows()).toHaveLength(1);

    // A DIFFERENT candidate in the same window gets its own line and its own row.
    recordRunAuditEventMock.mockClear();
    consoleWarns();
    const second = harness([workItem({ id: "wi-b", taskId: "RUFU-B" })], { readFails: ["RUFU-B"] });
    await second.manager().reconcileStrandedWorkflowContinuations();
    expect(perCandidateWarnCount()).toBe(1);
    expect(candidateFailureRows()).toHaveLength(1);
    expect(candidateFailureRows()[0]?.taskId).toBe("RUFU-B");
  });

  it("adds exactly one aggregate line per pass naming the failure count", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    recordRunAuditEventMock.mockClear();
    const rows = [
      workItem({ id: "wi-a", taskId: "RUFU-A" }),
      workItem({ id: "wi-b", taskId: "RUFU-B" }),
    ];
    const h = harness(rows, { readFails: ["RUFU-A", "RUFU-B"] });

    await h.manager().reconcileStrandedWorkflowContinuations();
    // One drain, then assert both the count and the sentence: aggregateWarnCount() consumes the buffer.
    const lines = consoleWarns();
    expect(lines.filter((message) => message.includes("aggregate"))).toHaveLength(1);
    const aggregate = lines.find((message) => message.includes("aggregate"));
    expect(aggregate).toContain("2");
  });

  it("bounds the stuck-kill entry point the same way", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    recordRunAuditEventMock.mockClear();
    const h = harness([workItem({ id: "wi-kill", taskId: "RUFU-A", nodeId: "plan" })], {
      readFails: ["RUFU-A"],
    });

    await h.manager().settleStrandedContinuationsForTask("RUFU-A");
    expect(perCandidateWarnCount()).toBe(1);
    expect(candidateFailureRows()).toHaveLength(1);
    expect(candidateFailureRows()[0]?.metadata).toMatchObject({ cause: "task-read" });

    vi.advanceTimersByTime(THIRTY_MINUTES + 60_000);
    consoleWarns();
    await h.manager().settleStrandedContinuationsForTask("RUFU-A");
    expect(perCandidateWarnCount()).toBe(0);
  });
});

describe("RUFU-1368 — the failing card carries the owner on its own History", () => {
  it("writes one bounded History line per window, none per pass, and none for a repaired candidate", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(PINNED_NOW);
    recordRunAuditEventMock.mockClear();
    const h = harness([workItem()], { readFails: ["RUFU-A"] });

    // Pass 1: the card hears about the failure once.
    await h.manager().reconcileStrandedWorkflowContinuations();
    const historyLines = h.logged.filter((line) => line.includes("stranded-continuation repair"));
    expect(historyLines).toHaveLength(1);
    expect(historyLines[0]).toContain("task-read");

    // Pass 2 in the same window: still one line — the once-seam carries the window, not the pass.
    vi.advanceTimersByTime(THIRTY_MINUTES + 60_000);
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(h.logged.filter((line) => line.includes("stranded-continuation repair"))).toHaveLength(1);

    // A NEW window: exactly one more line, not one per pass since the first.
    vi.advanceTimersByTime(WEDGE_RENOTIFY_COOLDOWN_MS);
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(h.logged.filter((line) => line.includes("stranded-continuation repair"))).toHaveLength(2);

    // A candidate whose repair SUCCEEDS writes no failure line at all.
    recordRunAuditEventMock.mockClear();
    const healthy = harness([workItem({ id: "wi-healthy", taskId: "RUFU-H" })]);
    await healthy.manager().reconcileStrandedWorkflowContinuations();
    expect(healthy.logged.filter((line) => line.includes("stranded-continuation repair"))).toHaveLength(0);
  });
});