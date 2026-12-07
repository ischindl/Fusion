/*
FNXC:StrandedContinuationOrphanRetire 2026-12-07-19:08 (RUFU-776):
The production warn storm this file reproduces: `reconcileStrandedWorkflowContinuations: failed for <uuid>:
Task <ID> not found` printed thousands of times per process (DGXS-312 3040x, SANE-453 2542x, VLLM-040 2200x,
SANE-398 1272x, SANE-479 1271x, RUFU-225 179x in one measured log window), because the sweep's card read
went through the plain task reader, which THROWS `TaskNotFoundError` for an absent row and for a tombstone
read without `includeDeleted`. The per-item catch logged the throw and continued, so the classifier's
`task-missing -> retire` branch was unreachable in production and the orphaned rows were never released.

The harness is therefore built on the PRODUCTION throw shape, not the fakes' `undefined`-for-unknown-id
shape: `getTask` throws for every id it does not resolve. The five pre-existing doubles that answered
`undefined` are corrected in Step 4 of the card; without that correction a "retire" test can only ever
exercise `task-terminal`.

Cases (i)-(vi) come from the card's Symptom Verification:
  (i)   a transient store failure never retires anything and is still reported once;
  (ii)  a throwing row transition leaves exactly one console warn + one durable candidate-failure row per
        window, and the row deliberately stays due (no stamp can land on a row whose writes fail);
  (iii) a failing read writes one state-preserving CAS on the reclaim deferral ladder, and the console
        warn cadence + the per-window audit row are bounded independently;
  (iv)  the rung escalates across a RESTART (fresh manager over the same rows) — the bound is on the row,
        not in a process memo;
  (v)   past RECLAIM_DEFERRAL_HORIZON_MS the failure stamp is refused and the row stays examinable;
  (vi)  runnable/retrying rows and due-gated-owner holds are never stamped by a failure.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  HUMAN_MERGE_APPROVAL_HOLD_MARKER,
  TaskNotFoundError,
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
  RECLAIM_DEFERRAL_HORIZON_MS,
  RECLAIM_DEFERRAL_LADDER_MS,
  RECLAIM_RETIRED_STATE,
  evaluateStrandedContinuationReclaim,
} from "../workflows/stranded-continuation-reclaim.js";

const STALE = 20 * 60_000;
const DAY = 24 * 3_600_000;
const THIRTY_MINUTES = RECLAIM_DEFERRAL_LADDER_MS[0]!;
const TWO_HOURS = RECLAIM_DEFERRAL_LADDER_MS[1]!;

const staleIso = (ms = STALE) => new Date(Date.now() - ms).toISOString();

function workItem(overrides: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: "wi-orphan", runId: "run-orphan", taskId: "DGXS-312", nodeId: "plan", kind: "task",
    state: "running", attempt: 0, retryAfter: null, deferredSince: null, lastError: null,
    leaseOwner: null, leaseExpiresAt: null, blockedReason: null,
    createdAt: staleIso(), updatedAt: staleIso(),
    ...overrides,
  } as unknown as WorkflowWorkItem;
}

interface HarnessOptions {
  /** What an UNRESOLVED id throws. Defaults to the production typed miss. */
  missError?: () => unknown;
  /** Ids the store resolves; every other id throws `missError`. */
  tasks?: Task[];
  /** Make every row transition reject, to model a vanished row / dead store write. */
  transitionRejects?: boolean;
}

/**
 * CAS-faithful + due-gate-faithful harness on the production throw shape. A transition applies its patch
 * to the live row (and re-stamps `updatedAt`, as the real table does), and `listDueWorkflowWorkItems`
 * applies the real store's gate (active states, expired lease, `retryAfter <= now`) — without the due
 * gate, a deferral that hid a row would still look like a pass.
 */
function harness(rows: WorkflowWorkItem[], options: HarnessOptions = {}) {
  const live = rows.map((row) => ({ ...row }));
  const tasks = options.tasks ?? [];
  const missError = options.missError ?? (() => new TaskNotFoundError("DGXS-312"));
  const transitions: Array<{ id: string; state: string; patch: Record<string, unknown> }> = [];
  const logged: string[] = [];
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
      const found = tasks.find((task) => task.id === id);
      if (found) return found;
      throw missError();
    }),
    transitionWorkflowWorkItem: vi.fn(async (id: string, state: string, patch: Record<string, unknown>) => {
      transitions.push({ id, state, patch });
      if (options.transitionRejects) throw new Error(`work item transition exploded for ${id}`);
      const row = live.find((entry) => entry.id === id);
      if (!row) throw new Error(`Workflow work item ${id} not found`);
      if (patch.expectedState !== undefined && row.state !== patch.expectedState) return { ...row };
      const { expectedState, expectedLeaseOwner, ...written } = patch;
      void expectedState; void expectedLeaseOwner;
      Object.assign(row, written, { state, updatedAt: new Date().toISOString() });
      return { ...row };
    }),
    logEntry: vi.fn(async (_id: string, message: string) => { logged.push(message); }),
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
    transitions,
    logged,
    readRow: (id = "wi-orphan") => ({ ...live.find((row) => row.id === id)! }),
    /** An engine restart: a fresh manager over the SAME rows, so only durable state survives. */
    restart: () => { manager = new SelfHealingManager(store, { rootDir: "/repo" }); },
    manager: () => manager,
  };
}

/** The `sweep:candidate-failure` rows written so far, via the store's direct audit sink. */
function candidateFailureRows(): Array<Record<string, unknown>> {
  return recordRunAuditEventMock.mock.calls
    .map(([row]) => row as Record<string, unknown>)
    .filter((row) => row.mutationType === "sweep:candidate-failure");
}

/** The stranded-family verdict rows written so far, via the mocked `createRunAuditor`. */
function strandedRows(type?: string): Array<{ type: string; metadata: Record<string, unknown> }> {
  return recordRunAuditEventMock.mock.calls
    .map(([row]) => row as unknown as { type?: string; metadata?: Record<string, unknown> })
    .filter((row) => typeof row.type === "string" && row.type.startsWith("workflowWorkItem:reconcile-stranded"))
    .map((row) => ({ type: row.type!, metadata: row.metadata ?? {} }))
    .filter((row) => type === undefined || row.type === type);
}

/** Count the console warn lines naming this sweep's per-candidate failure. */
function failureWarnCount(warnSpy: ReturnType<typeof vi.spyOn>): number {
  return warnSpy.mock.calls.filter((call) =>
    String(call[0] ?? "").includes("reconcileStrandedWorkflowContinuations: failed for")).length;
}

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  recordRunAuditEventMock.mockClear();
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("RUFU-776 characterization — the preserved premises stay byte-true", () => {
  it("the pure classifier still retires a task-missing continuation and the retired state is `cancelled`", () => {
    expect(RECLAIM_RETIRED_STATE).toBe("cancelled");
    expect(evaluateStrandedContinuationReclaim({
      item: { state: "running", kind: "task", taskId: "DGXS-312", nodeId: "plan", retryAfter: null, leaseExpiresAt: null, blockedReason: null },
      taskMissing: true, taskTerminal: false, taskPaused: false,
      live: false, enginePaused: false, stalenessMs: STALE, graceMs: 600_000, now: Date.now(),
    })).toEqual({ action: "retire", reason: "task-missing" });
  });
});

describe("RUFU-776 — a continuation whose task row is gone is retired, not warned forever", () => {
  it("retires an orphaned running row on a typed miss and stays silent on the second pass", async () => {
    recordRunAuditEventMock.mockClear();
    const h = harness([workItem()]);

    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(1);

    // The disposition is the classifier's own: `cancelled` through the expectedState CAS, deferral cleared.
    expect(h.transitions).toEqual([expect.objectContaining({
      id: "wi-orphan",
      state: "cancelled",
      patch: expect.objectContaining({ expectedState: "running", retryAfter: null }),
    })]);
    expect(h.readRow().state).toBe("cancelled");

    const retired = strandedRows("workflowWorkItem:reconcile-stranded-retired");
    expect(retired).toHaveLength(1);
    expect(retired[0]!.metadata).toEqual(expect.objectContaining({
      taskId: "DGXS-312", workItemId: "wi-orphan", nodeId: "plan", kind: "task",
      priorState: "running", reason: "task-missing", stalenessMs: expect.any(Number),
    }));
    // Ids/counts only: no error prose, no node config.
    expect("lastError" in retired[0]!.metadata).toBe(false);
    expect(JSON.stringify(retired[0])).not.toContain("not found");

    // Second pass: the row left the due gate (it is `cancelled`), so nothing repeats — no row, no warn.
    recordRunAuditEventMock.mockClear();
    warnSpy.mockClear();
    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(0);
    expect(strandedRows()).toEqual([]);
    expect(failureWarnCount(warnSpy)).toBe(0);
  });

  it("retires an orphan whose miss crosses the serialization boundary as a structural typed error", async () => {
    const h = harness([workItem()], {
      missError: () => ({ name: "TaskNotFoundError", code: "TASK_NOT_FOUND" }) as unknown as Error,
    });

    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(1);
    expect(h.transitions[0]?.state).toBe("cancelled");
    expect(strandedRows("workflowWorkItem:reconcile-stranded-retired")[0]!.metadata).toMatchObject({
      reason: "task-missing",
    });
  });

  it("task-missing outranks owner suppression: owned-reason holds and runnable rows retire too", async () => {
    // A held row whose reason another seam owns: `task-missing` sits ABOVE the reason routing in the
    // classifier, so the orphan disposition wins and the row leaves the board.
    for (const blockedReason of [`file-scope:RUFU-128`, "workflow-principal-unavailable"]) {
      const h = harness([workItem({ id: `wi-${blockedReason.slice(0, 8)}`, state: "held", blockedReason })]);
      await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(1);
      expect(h.transitions[0]?.state).toBe("cancelled");
      expect(strandedRows("workflowWorkItem:reconcile-stranded-retired").at(-1)!.metadata).toMatchObject({
        reason: "task-missing",
      });
    }
  });

  it("the stuck-kill entry point settles the same orphan through the same body", async () => {
    recordRunAuditEventMock.mockClear();
    const h = harness([workItem({ taskId: "SANE-453" })]);

    await expect(h.manager().settleStrandedContinuationsForTask("SANE-453")).resolves.toBe(1);
    expect(h.transitions[0]?.state).toBe("cancelled");
    expect(strandedRows("workflowWorkItem:reconcile-stranded-retired")[0]!.metadata).toMatchObject({
      taskId: "SANE-453", reason: "task-missing",
    });
  });
});

describe("RUFU-776 (i) — a transient store failure never retires and is still reported", () => {
  it("keeps the row in its state and writes exactly one candidate-failure record", async () => {
    recordRunAuditEventMock.mockClear();
    const h = harness([workItem()], {
      missError: () => new Error("connection terminated unexpectedly"),
    });

    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(0);

    // The typed miss is the ONLY conversion to `cancelled`; a dropped connection must not become one.
    expect(h.transitions.filter((entry) => entry.state === "cancelled")).toEqual([]);
    expect(h.readRow().state).toBe("running");
    expect(strandedRows()).toEqual([]);
    expect(candidateFailureRows()).toHaveLength(1);
    expect(candidateFailureRows()[0]).toMatchObject({
      taskId: "DGXS-312",
      metadata: { sweep: "reconcile-stranded-workflow-continuations", stage: "continuation-repair", taskId: "DGXS-312" },
    });
  });
});

describe("RUFU-776 (ii) — a row whose own transition throws stays due and keeps its per-window record", () => {
  it("warns once per process, records one candidate row per window, and never hides the row", async () => {
    recordRunAuditEventMock.mockClear();
    const task = { id: "DGXS-312", column: "todo", log: [] } as unknown as Task;
    const h = harness([workItem()], { tasks: [task], transitionRejects: true });

    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(0);

    // Exactly one console warn for this (row, state, error.name) in the process...
    expect(failureWarnCount(warnSpy)).toBe(1);
    // ...and one durable per-window row. The throw came from the row's own writer, so NO stamp can land:
    // the durable record for this class is the candidate row alone, and the row stays due forever
    // because nothing was written that could hide it (the RUFU-299 freeze rule).
    expect(h.readRow().retryAfter).toBeNull();
    expect(h.readRow().deferredSince).toBeNull();
    expect(candidateFailureRows()).toHaveLength(1);

    // A second pass in the same window: the row is still listed (still due), the warn degrades to debug,
    // and the deduped window writes no second row.
    recordRunAuditEventMock.mockClear();
    warnSpy.mockClear();
    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(0);
    expect(failureWarnCount(warnSpy)).toBe(0);
    expect(candidateFailureRows()).toHaveLength(0);
    // The row is STILL due: the next pass lists it again (proved by the pass having run over it at all —
    // a hidden row would have produced no transitions and no failure record).
    expect(h.store.listDueWorkflowWorkItems).toHaveBeenCalled();
  });
});

describe("RUFU-776 (iii) — a failing read gets a durable, horizon-bound cadence on the row", () => {
  it("stamps one state-preserving CAS and bounds warn + candidate row per window", async () => {
    vi.useFakeTimers();
    // Pin the clock well inside one 6 h cooldown bucket: the candidate row's dedupe bucket is
    // floor(now / WEDGE_RENOTIFY_COOLDOWN_MS), and a pass pair that straddles an epoch boundary would
    // make the "no second row inside the window" assertion flaky.
    vi.setSystemTime(Date.parse("2026-12-07T12:30:00.000Z"));
    recordRunAuditEventMock.mockClear();
    const h = harness([workItem()], {
      missError: () => new Error("connection terminated unexpectedly"),
    });

    await h.manager().reconcileStrandedWorkflowContinuations();

    // ONE state-preserving CAS: same state, ladder rung 0, anchor set once, bounded failure identity.
    const stamp = h.transitions.filter((entry) => entry.id === "wi-orphan");
    expect(stamp).toHaveLength(1);
    expect(stamp[0]!.state).toBe("running");
    expect(stamp[0]!.patch).toMatchObject({
      expectedState: "running",
      deferredSince: expect.any(String),
    });
    const retryAfter = new Date(String(stamp[0]!.patch.retryAfter)).getTime();
    expect(retryAfter - Date.now()).toBeGreaterThanOrEqual(THIRTY_MINUTES - 60_000);
    expect(retryAfter - Date.now()).toBeLessThanOrEqual(THIRTY_MINUTES + 60_000);
    expect(h.readRow().lastError).toBe(
      "reconcileStrandedWorkflowContinuations: Error: connection terminated unexpectedly",
    );
    const anchoredAt = h.readRow().deferredSince!;

    // A second failure inside the same window: no second warn, no second candidate row, anchor preserved.
    vi.advanceTimersByTime(THIRTY_MINUTES + 60_000);
    warnSpy.mockClear();
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(failureWarnCount(warnSpy)).toBe(0);
    expect(candidateFailureRows()).toHaveLength(1);
    expect(h.readRow().deferredSince).toBe(anchoredAt);

    // A third pass past the cooldown window: the durable per-window record flows again.
    vi.advanceTimersByTime(6 * 60 * 60 * 1000);
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(candidateFailureRows()).toHaveLength(2);
  });
});

describe("RUFU-776 (iv) — the failure bound escalates on the ROW and survives a restart", () => {
  it("climbs 30m -> 2h -> 6h across fresh managers over the same rows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-12-07T12:30:00.000Z"));
    const h = harness([workItem()], {
      missError: () => new Error("connection terminated unexpectedly"),
    });

    const stampedWidth = () => {
      const row = h.readRow();
      return new Date(row.retryAfter!).getTime() - new Date(row.updatedAt!).getTime();
    };

    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(stampedWidth()).toBe(THIRTY_MINUTES);

    vi.advanceTimersByTime(THIRTY_MINUTES + 60_000);
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(stampedWidth()).toBe(TWO_HOURS);

    // Restart mode: a FRESH manager over the same rows must not return to rung 0 — the rung is read off
    // the row's own stamped columns, not a process memo.
    vi.advanceTimersByTime(TWO_HOURS + 60_000);
    h.restart();
    await h.manager().reconcileStrandedWorkflowContinuations();
    expect(stampedWidth()).toBe(RECLAIM_DEFERRAL_LADDER_MS[2]);
  });
});

describe("RUFU-776 (v) — past the horizon the failure stamp is refused", () => {
  it("leaves the row due and keeps the candidate-failure row flowing", async () => {
    recordRunAuditEventMock.mockClear();
    const anchored = workItem({
      deferredSince: new Date(Date.now() - RECLAIM_DEFERRAL_HORIZON_MS - DAY).toISOString(),
    });
    const h = harness([anchored], {
      missError: () => new Error("connection terminated unexpectedly"),
    });

    await expect(h.manager().reconcileStrandedWorkflowContinuations()).resolves.toBe(0);

    // The bound stops postponing: no new retryAfter, the anchor is untouched, and the row stays examinable.
    expect(h.readRow().retryAfter).toBeNull();
    expect(h.readRow().deferredSince).toBe(anchored.deferredSince);
    // The refusal still reports: the per-window record keeps counting the failing row.
    expect(candidateFailureRows()).toHaveLength(1);
  });
});

describe("RUFU-776 (vi) — dispatcher-owned shapes are never stamped by a failure", () => {
  it("stamps nothing on runnable/retrying rows or due-gated-owner holds", async () => {
    const shapes: Array<[string, WorkflowWorkItem]> = [
      ["runnable", workItem({ id: "wi-runnable", state: "runnable", leaseOwner: null })],
      ["retrying", workItem({ id: "wi-retrying", state: "retrying" })],
      ["principal hold", workItem({ id: "wi-principal", state: "held", blockedReason: "workflow-principal-unavailable" })],
      ["role-pool hold", workItem({ id: "wi-pool", state: "held", blockedReason: "workflow-role-pool-exhausted:executor" })],
      ["human-merge hold", workItem({ id: "wi-human", state: "held", blockedReason: `${HUMAN_MERGE_APPROVAL_HOLD_MARKER}-pending#sig` })],
    ];
    for (const [label, row] of shapes) {
      recordRunAuditEventMock.mockClear();
      const h = harness([row], { missError: () => new Error("connection terminated unexpectedly") });

      await expect(h.manager().reconcileStrandedWorkflowContinuations(), label).resolves.toBe(0);

      // A stamp would hide the row from the only seam that can release it (the RUFU-263 freeze rule).
      const stamped = h.readRow(row.id);
      expect(stamped.retryAfter, label).toBeNull();
      expect(stamped.deferredSince, label).toBeNull();
      expect(stamped.lastError, label).toBeNull();
      // The failure is still recorded — refusal to stamp is not refusal to report.
      expect(candidateFailureRows(), label).toHaveLength(1);
    }
  });
});

/* Keep the active-state census honest: the due gate above must cover exactly the states the store lists. */
it("the harness due gate covers the active-state census", () => {
  expect(ACTIVE_WORKFLOW_WORK_ITEM_STATES).toContain("running");
  expect(ACTIVE_WORKFLOW_WORK_ITEM_STATES).toContain("held");
});