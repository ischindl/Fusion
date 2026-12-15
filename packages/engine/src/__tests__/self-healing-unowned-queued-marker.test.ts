/**
 * RUFU-892: the receiptless-`queued` owner pass.
 *
 * `status: "queued"` is a scheduling receipt, not an ownership claim, and four scheduler paths stamp it with
 * neither `blockedBy` nor `overlapBlockedBy`. The only code that clears that shape fires on the BLOCKER'S
 * movement, so when no blocker was ever named the marker has no clearing authority and the card is invisible
 * to every planning-stall mechanism — measured 42 days on the intake's exemplar, with its plan-review row
 * already `passed`, its 12 of 13 completed steps intact, and nothing on the board able to move it.
 *
 * The badge half lives in `packages/core/src/__tests__/task-stall-reason.test.ts`. What is pinned HERE is the
 * clearing half, and the properties that make a status-clearing sweep safe to run unattended:
 *  - it acts on ONE status value and inherits FN-8923's protection from `clearBlockedStatusOnly` rather than
 *    restating it, so `needs-replan` — a card's only route back to planning — can never be nulled here;
 *  - a live claim cannot be chewed: the age gate is the last-touch clock, and a receipt or a pending durable
 *    overlap-wait episode is an absolute refusal;
 *  - the write is one field, re-derived against the live row, and never a lane move (`moveTask` is not
 *    reached, so the graph's column-write privilege is untouched);
 *  - every examined card leaves a row, so "the pass ran and found nothing" stays distinguishable from "the
 *    pass never ran".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

import {
  hasQueuedWaitReceipt,
  isStallStatusOwnedByWriter,
  PLAN_ADMISSION_STALL_METADATA_KEY,
  WIP_ADMISSION_STALL_METADATA_KEY,
  type RunAuditEventInput,
  type Task,
  type TaskOverlapWait,
  type WorkflowIr,
} from "@fusion/core";

import { SelfHealingManager, type UnownedQueuedMarkerSweepCode } from "../self-healing.js";
import { PLANNING_ADMISSION_STALL_DEFAULT_MS, resolvePlanningLanes } from "../planning-admission-stall.js";

// Only silence the scheduler's output; `createLogger` is used by transitively imported modules, so the mock
// has to keep the rest of the module intact (the shape the sibling planning sweep's file uses).
// FNXC:ViMockSpecifiers 2026-12-13-07:20 (RUFU-1082): plain string specifier replaces the
// `import("../logger.js")` form the vi-mock-specifiers-resolve guard flags as
// unresolvable-by-inspection; same module, repo-dominant idiom.
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  schedulerLog: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const HOUR = 60 * 60_000;
const MIN = 60_000;

/** The pass reads `Date.now()` through its own cycle clock, so the fixtures are anchored to real time. */
const NOW = Date.now();
const AGED_ISO = new Date(NOW - 60 * HOUR).toISOString();
/** RUFU-364's measured shape: re-touched by a live mechanism about 8 h ago. */
const TOUCHED_ISO = new Date(NOW - 8 * HOUR).toISOString();

/* -------------------------------------------------------------------------- */
/* Fixtures                                                                   */
/* -------------------------------------------------------------------------- */

/**
 * A trait-declared project: `backlog` carries `intake`, so it is a planning lane by vocabulary and not by a
 * literal column id. `thresholdMs` writes the column's `recovery.stalenessMs`, which is the knob the pass
 * reads instead of the 48 h default.
 */
function projectIr(options: { thresholdMs?: number; planIn?: string[] } = {}): WorkflowIr {
  const columns = [
    {
      id: "backlog",
      name: "Backlog",
      traits: [{ trait: "intake" }],
      ...(options.thresholdMs ? { recovery: { stalenessMs: options.thresholdMs } } : {}),
    },
    { id: "hold-lane", name: "Hold", traits: [{ trait: "hold" }] },
    { id: "wip", name: "WIP", traits: [{ trait: "in-progress" }] },
    { id: "done", name: "Done", traits: [{ trait: "done" }] },
  ];
  const nodes = [
    ...(options.planIn ?? ["backlog", "hold-lane"]).map((column) => ({ id: "plan", type: "prompt", column })),
    { id: "execute", type: "prompt", column: "wip" },
  ];
  return { version: "v2", columns, nodes, edges: [] } as unknown as WorkflowIr;
}

/** A graph with no lifecycle traits at all — three-state membership must answer "unknown", never guess. */
const UNTRAITED_IR = { nodes: [{ id: "plan", type: "prompt" }], edges: [] } as unknown as WorkflowIr;

let seq = 0;
/*
Both episode fixtures are transcribed from their production writers rather than invented, because both readers
validate STRUCTURALLY: an invented shape does not exercise the veto, it silently degrades to no episode at all
and the pass then clears the very card the veto exists to protect. That is precisely how three of this file's
cases first failed.

- triage's FN-8600 throttle stamp (`triage.ts`): a pipe-joined composite gate identity and NO `ageMs`, which
  is what makes it a foreign claim RUFU-350's ownership floor protects;
- the release sweep's withheld-crossing episode (`wip-admission-park.ts`): `code`/`signature`/`nodeId`/
  `fromColumn`/`toColumn`/`firstAt`/`lastAt`/`stallCount` are all required for the row to read as an episode.
*/
function triageEpisode(stampedAtMs: number): Record<string, unknown> {
  const at = new Date(stampedAtMs).toISOString();
  return {
    [PLAN_ADMISSION_STALL_METADATA_KEY]: {
      code: "plan-admission-throttled",
      signature: "running-agent cap|2|2|3",
      lastAt: at,
      firstAt: at,
      stallCount: 1,
    },
  };
}

function capacityEpisode(stampedAtMs: number): Record<string, unknown> {
  const at = new Date(stampedAtMs).toISOString();
  return {
    [WIP_ADMISSION_STALL_METADATA_KEY]: {
      code: "downstream-full",
      signature: "hold-lane->wip",
      nodeId: "execute",
      fromColumn: "hold-lane",
      toColumn: "wip",
      firstAt: at,
      lastAt: at,
      stallCount: 1,
    },
  };
}
/** The reported shape: a planning-lane card on a bare `queued` marker, aged, with its work intact. */
function markerTask(over: Partial<Task> = {}): Task {
  seq += 1;
  return {
    id: `RUFU892-${seq}`,
    title: "receiptless queued marker",
    column: "backlog",
    status: "queued",
    paused: false,
    createdAt: AGED_ISO,
    updatedAt: AGED_ISO,
    // RUFU-538's signature: a card with something to lose, so a wrong clear is visible in the assertions.
    progress: [{ name: "Preflight", steps: [], status: "done" }],
    branch: "fusion/rufu892",
    worktree: ".fusion/worktrees/rufu892",
    ...over,
  } as unknown as Task;
}

interface Harness {
  manager: SelfHealingManager;
  tasks: Task[];
  updates: Array<{ taskId: string; patch: Record<string, unknown> }>;
  audit: RunAuditEventInput[];
  history: Array<{ taskId: string; action: string; dedupeKey?: string }>;
  /** Make the NEXT live-row read disagree with the snapshot, to exercise the fenced write. */
  driftRow: (taskId: string, mutate: (row: Task) => void) => void;
  overlapWaits: TaskOverlapWait[];
}

function harness(
  tasks: Task[],
  /*
  `null` means the board holds NO definition for the selection at all — the shape a deleted custom workflow
  leaves behind. It cannot be spelled `undefined`, because an omitted argument hits the parameter's default and
  silently hands the case the healthy project IR instead: the mistake this comment exists to prevent, which
  made the missing-graph case assert a clear it never tested.
  */
  ir: WorkflowIr | null | undefined = projectIr(),
  options: {
    overlapWaits?: TaskOverlapWait[];
    withOverlapReader?: boolean;
    /** false removes `updateTaskAtomic`, the shape of a store build that predates the fenced writer. */
    withAtomicWriter?: boolean;
    /** The audit sink as a hostile dependency: absent, or throwing on every write. */
    auditSink?: "absent" | "throws";
    /** Task ids the executor holds right now, fed through the manager's own option. */
    executingIds?: string[];
  } = {},
): Harness {
  const updates: Harness["updates"] = [];
  const audit: RunAuditEventInput[] = [];
  const history: Harness["history"] = [];
  const overlapWaits = options.overlapWaits ?? [];
  // A row the snapshot read already handed over can still move; this is how the drift case is expressed.
  const drifters = new Map<string, (row: Task) => void>();
  const definition = ir === null ? undefined : { ir: ir ?? undefined };

  const store = {
    tasksDir: "/tmp/rufu892/.fusion/tasks",
    getSettings: async () => ({ projectSlug: "rufu892", integrationBranch: "main", globalPause: false, enginePaused: false }),
    listTasks: async () => tasks,
    // The shared workflow caches are epoch-guarded; a fake that omits these throws INSIDE the sweep's
    // try/catch, which swallows into `return 0` (the trap RUFU-584 documents for the sibling sweep).
    workflowSelectionEpoch: () => 0,
    workflowDefinitionEpoch: () => 0,
    getTaskWorkflowSelection: () => ({ workflowId: "wf-test" }),
    getWorkflowDefinition: async (id: string) => (id === "wf-test" ? definition : undefined),
    listWorkflowDefinitions: async () => (definition ? [definition] : []),
    updateTask: async (taskId: string, patch: Record<string, unknown>) => {
      updates.push({ taskId, patch });
      const row = tasks.find((candidate) => candidate.id === taskId);
      if (row) Object.assign(row, patch);
    },
    /*
    The faithful shape is the one RUFU-350 insists on for the sibling sweep: RECORD *AND* APPLY, because the
    bug this pass could carry lives in what pass N+1 READS. `updateTaskAtomic` here re-reads the live row,
    runs the caller's updater against it, and only then applies — which is what makes the drift and
    FN-8923 assertions expressible at all.
    */
    ...(options.withAtomicWriter === false
      ? {}
      : { updateTaskAtomic: async (taskId: string, updater: (live: Task) => Record<string, unknown> | null) => {
          const row = tasks.find((candidate) => candidate.id === taskId);
          if (!row) return null;
          drifters.get(taskId)?.(row);
          drifters.delete(taskId);
          const patch = updater(row);
          if (patch) {
            updates.push({ taskId, patch });
            Object.assign(row, patch);
            row.updatedAt = new Date().toISOString();
          }
          return row;
        } }),
    logEntryOnce: async (taskId: string, input: { action: string; dedupeKey?: string }) => {
      history.push({ taskId, action: input.action, dedupeKey: input.dedupeKey });
      return true;
    },
    /*
    The sink is hostile on request, in both shapes the bounded seam is required to absorb: absent entirely
    (a store with no audit writer at all) and throwing (a sink that rejects). A clear that depended on its own
    telemetry would fail here, which is the point — FN-9175 makes the bounded seam mandatory for every engine
    lane, and this pass is one more lane that must not turn telemetry into a lifecycle dependency.
    */
    ...(options.auditSink === "absent"
      ? {}
      : options.auditSink === "throws"
        ? { recordRunAuditEvent: async () => { throw new Error("audit sink down"); } }
        : { recordRunAuditEvent: async (event: RunAuditEventInput) => { audit.push(event); } }),
    ...(options.withOverlapReader === false
      ? {}
      : { listTaskOverlapWaits: async () => overlapWaits }),
  };

  const manager = new SelfHealingManager(store as unknown as never, {
    rootDir: "/tmp/rufu892",
    enableWorktreeMaintenance: false,
    ...(options.executingIds ? { getExecutingTaskIds: () => new Set(options.executingIds) } : {}),
  });
  return {
    manager,
    tasks,
    updates,
    audit,
    history,
    overlapWaits,
    driftRow: (taskId, mutate) => { drifters.set(taskId, mutate); },
  };
}

function codesFor(h: Harness, taskId: string): UnownedQueuedMarkerSweepCode[] {
  return h.audit
    .filter((event) => event.taskId === taskId)
    .map((event) => (event.metadata as { code?: UnownedQueuedMarkerSweepCode })?.code as UnownedQueuedMarkerSweepCode);
}

function patchesFor(h: Harness, taskId: string): Array<Record<string, unknown>> {
  return h.updates.filter((update) => update.taskId === taskId).map((update) => update.patch);
}

beforeEach(() => {
  vi.clearAllMocks();
});

/* -------------------------------------------------------------------------- */
/* The clear                                                                  */
/* -------------------------------------------------------------------------- */

describe("reconcileUnownedQueuedMarkers — the marker with no clearer is cleared", () => {
  it("clears an aged receiptless queued marker in a planning lane and records the pass", async () => {
    const task = markerTask();
    const h = harness([task]);

    const cleared = await h.manager.reconcileUnownedQueuedMarkers();

    expect(cleared).toBe(1);
    expect(patchesFor(h, task.id)).toEqual([{ status: null }]);
    expect(codesFor(h, task.id)).toEqual(["marker-cleared"]);
    const row = h.tasks.find((candidate) => candidate.id === task.id)!;
    expect(row.status).toBeNull();
  });

  it("writes ONE field: no blockedBy, no overlapBlockedBy, no error, no sourceMetadata, no column", async () => {
    const task = markerTask({ error: "preserved", sourceMetadata: { someoneElsesKey: { kept: true } } as Task["sourceMetadata"] });
    const h = harness([task]);

    await h.manager.reconcileUnownedQueuedMarkers();

    const [patch] = patchesFor(h, task.id);
    expect(Object.keys(patch ?? {})).toEqual(["status"]);
    const row = h.tasks.find((candidate) => candidate.id === task.id)!;
    expect(row.error).toBe("preserved");
    expect(row.sourceMetadata).toEqual({ someoneElsesKey: { kept: true } });
  });

  it("leaves the card's work untouched — the invariant RUFU-538's operator refused to lose", async () => {
    const task = markerTask();
    const h = harness([task]);

    await h.manager.reconcileUnownedQueuedMarkers();

    const row = h.tasks.find((candidate) => candidate.id === task.id)!;
    expect(row.progress).toHaveLength(1);
    expect(row.branch).toBe("fusion/rufu892");
    expect(row.worktree).toBe(".fusion/worktrees/rufu892");
    // The deliverable is a re-dispatch, not a lane move: `moveTask` is never reached.
    expect(h.updates.every((update) => !("column" in update.patch))).toBe(true);
  });

  it("narrates the clear once on the card's own History", async () => {
    const task = markerTask();
    const h = harness([task]);

    await h.manager.reconcileUnownedQueuedMarkers();

    expect(h.history).toHaveLength(1);
    expect(h.history[0]!.taskId).toBe(task.id);
    expect(h.history[0]!.action).toMatch(/queued/i);
    expect(h.history[0]!.dedupeKey).toBe(`unowned-queued-marker:${task.id}:marker-cleared`);
  });

  it("honours the column's own staleness threshold over the 48h default", async () => {
    // A 60 h-old card against a 12 h threshold qualifies; the same card against the default does not.
    expect(PLANNING_ADMISSION_STALL_DEFAULT_MS).toBeGreaterThan(12 * HOUR);
    const task = markerTask({ updatedAt: new Date(NOW - 20 * HOUR).toISOString() });
    const h = harness([task], projectIr({ thresholdMs: 12 * HOUR }));

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    const row = h.tasks.find((candidate) => candidate.id === task.id)!;
    expect(row.status).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* What it must never touch                                                   */
/* -------------------------------------------------------------------------- */

describe("reconcileUnownedQueuedMarkers — a live claim is never chewed", () => {
  it("refuses a marker whose row names a dependency predecessor", async () => {
    // The intake's other exemplar (RUFU-413): a receipt the intake did not measure.
    const task = markerTask({ blockedBy: "RUFU-405" });
    const h = harness([task]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, task.id)).toEqual([]);
    expect(codesFor(h, task.id)).toEqual(["receipted"]);
  });

  it("refuses a marker whose row names a file-scope overlap predecessor", async () => {
    const task = markerTask({ overlapBlockedBy: "RUFU-405" });
    const h = harness([task]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, task.id)).toEqual([]);
    expect(codesFor(h, task.id)).toEqual(["receipted"]);
  });

  it("refuses while a durable overlap-wait episode is still pending, with the row's columns blank", async () => {
    // The receipt the read path CANNOT see — which is why the fact is a predicate parameter and this is the
    // only caller that can supply it.
    const task = markerTask();
    const h = harness([task], projectIr(), {
      overlapWaits: [{ taskId: task.id, status: "pending" } as unknown as TaskOverlapWait],
    });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, task.id)).toEqual([]);
    expect(codesFor(h, task.id)).toEqual(["pending-overlap-wait"]);
  });

  it("refuses a card a live mechanism re-touched inside the window (RUFU-364's anti-churn case)", async () => {
    const task = markerTask({ updatedAt: TOUCHED_ISO });
    const h = harness([task]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, task.id)).toEqual([]);
    expect(codesFor(h, task.id)).toEqual(["not-aged"]);
  });

  it("never nulls a status that is not the marker it was admitted for (FN-8923)", async () => {
    // Not even a candidate: the pass acts on one status value and no other.
    for (const status of ["needs-replan", "planning", "awaiting-approval", "failed", "in-progress"] as const) {
      const task = markerTask({ status });
      const h = harness([task]);
      expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
      expect(h.updates).toEqual([]);
      expect(h.audit).toEqual([]);
    }
  });

  it("re-derives against the live row and refuses when the card moved under it", async () => {
    const task = markerTask();
    const h = harness([task]);
    h.driftRow(task.id, (row) => { row.status = "needs-replan"; });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, task.id)).toEqual([]);
    expect(codesFor(h, task.id)).toEqual(["raced"]);
    // The drifted status survives untouched — the pass restores a signal, it does not overwrite one.
    expect(h.tasks.find((candidate) => candidate.id === task.id)!.status).toBe("needs-replan");
  });

  it("refuses a card whose live row gained a receipt after the snapshot read", async () => {
    const task = markerTask();
    const h = harness([task]);
    h.driftRow(task.id, (row) => { row.overlapBlockedBy = "RUFU-405"; });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, task.id)).toEqual([]);
    expect(codesFor(h, task.id)).toEqual(["raced"]);
  });

  it("stands down on a pause, an operator pause, and a park whose mirrors were cleared", async () => {
    const paused = markerTask({ paused: true });
    const userPaused = markerTask({ userPaused: true });
    // RUFU-648's shape: the fence is the source of truth and the mirrors can be cleared, so the pass asks
    // the fence. A row that reads `paused: false` with a standing fence is still off-limits.
    const parked = markerTask({
      paused: false,
      externalBlock: { origin: "operator-closure", code: "OPERATOR_CLOSE_REQUIRED", message: "awaiting operator closure" },
    } as Partial<Task> as Task);
    const h = harness([paused, userPaused, parked]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(h.updates).toEqual([]);
  });

  it("leaves a card its own workflow does not plan in this column alone", async () => {
    // The wip column carries `in-progress`, so it is not a planning lane by vocabulary.
    const task = markerTask({ column: "wip" });
    const h = harness([task]);
    expect(resolvePlanningLanes(projectIr())?.has("wip")).toBe(false);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, task.id)).toEqual([]);
    expect(codesFor(h, task.id)).toEqual(["off-planning-lane"]);
  });

  it("never guesses a planning lane from an untraited or missing graph", async () => {
    const untraited = markerTask();
    const hOne = harness([untraited], UNTRAITED_IR);
    expect(await hOne.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(codesFor(hOne, untraited.id)).toEqual(["off-planning-lane"]);

    /*
    A board that holds NO definition for the card's selection. The resolver substitutes its built-in default
    graph for such a row, so the honest expectation is not "no lanes" but "the DEFAULT graph's lanes": the
    card's `backlog` is not one of them, and the pass refuses rather than reasoning from a graph the card's
    own workflow never declared. Spelled `null`, not `undefined` — see the harness parameter's comment.
    */
    const noDefinition = markerTask();
    const hTwo = harness([noDefinition], null);
    expect(await hTwo.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(hTwo, noDefinition.id)).toEqual([]);
    expect(codesFor(hTwo, noDefinition.id)).toEqual(["off-planning-lane"]);
  });
});

/* -------------------------------------------------------------------------- */
/* Every other owner is stood down                                            */
/* -------------------------------------------------------------------------- */

describe("reconcileUnownedQueuedMarkers — the other owners keep their cards", () => {
  it("refuses a card whose declared dependencies are still unmet, and clears one whose blocker landed", async () => {
    /*
    RUFU-254's real shape, in one pair. The card carries an unmet dependency waits on the family that names it
    on the row; the card whose single dependency is DONE is a genuine admission stall, which is exactly the
    distinction an age gate alone cannot draw — and the reason the intake insisted on the SHARED verdict rather
    than a second opinion about what `blockedBy` means.
    */
    const waiting = markerTask({ dependencies: ["RUFU-BLOCKER"] });
    const landed = markerTask({ dependencies: ["RUFU-DONE"] });
    const blockers: Task[] = [
      { id: "RUFU-BLOCKER", column: "wip", status: "", title: "blocker", dependencies: [], createdAt: AGED_ISO, updatedAt: TOUCHED_ISO } as Task,
      // `done` is the terminal column the shared verdict answers satisfied; `wip` is not.
      { id: "RUFU-DONE", column: "done", status: "", title: "landed", dependencies: [], createdAt: AGED_ISO, updatedAt: TOUCHED_ISO } as Task,
    ];
    const h = harness([waiting, landed, ...blockers]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(patchesFor(h, waiting.id)).toEqual([]);
    expect(codesFor(h, waiting.id)).toEqual(["dependency-waiting"]);
    expect(codesFor(h, landed.id)).toEqual(["marker-cleared"]);
  });

  it("refuses a workspace card — its per-repo legs belong to the workspace lane", async () => {
    const workspace = markerTask({
      workspaceWorktrees: [{ repoPath: "packages/core", worktreePath: "/tmp/rufu892/wt/core", branch: "fusion/x" }] as Task["workspaceWorktrees"],
    });
    const h = harness([workspace]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, workspace.id)).toEqual([]);
    expect(codesFor(h, workspace.id)).toEqual(["workspace-card"]);
  });

  it("refuses a card the executor holds right now", async () => {
    const running = markerTask();
    const h = harness([running], undefined, { executingIds: [running.id] });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, running.id)).toEqual([]);
    expect(codesFor(h, running.id)).toEqual(["executing"]);
  });

  it("refuses a card whose recovery attempt is already scheduled", async () => {
    const scheduled = markerTask({ nextRecoveryAt: new Date(NOW + HOUR).toISOString() });
    const due = markerTask({ nextRecoveryAt: new Date(NOW - HOUR).toISOString() });
    const h = harness([scheduled, due]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(codesFor(h, scheduled.id)).toEqual(["recovery-scheduled"]);
    // A past-due recovery claim is not a claim on the marker; the card is still nobody's to plan.
    expect(codesFor(h, due.id)).toEqual(["marker-cleared"]);
  });

  it("refuses a card triage stamped inside its ownership floor, and clears one it went quiet on", async () => {
    // Transcribed from triage's own write shape (a pipe-joined gate signature, no `sweep:` prefix).
    const fresh = markerTask({ sourceMetadata: triageEpisode(NOW - 2 * MIN) as Task["sourceMetadata"] });
    const quiet = markerTask({ sourceMetadata: triageEpisode(NOW - 3 * HOUR) as Task["sourceMetadata"] });
    const h = harness([fresh, quiet]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(codesFor(h, fresh.id)).toEqual(["triage-claimed"]);
    expect(codesFor(h, quiet.id)).toEqual(["marker-cleared"]);
  });

  it("refuses a capacity-refused card inside the release sweep's own refresh floor", async () => {
    /*
    The withheld hold→WIP crossing is RUFU-393's episode, and the release sweep is the ONLY mover across that
    seam. Clearing the marker out from under a live episode would have this pass re-offer a card the scheduler
    has already refused — churn wearing the costume of a repair.
    */
    const withheld = markerTask({ column: "hold-lane", sourceMetadata: capacityEpisode(NOW - 3 * MIN) as Task["sourceMetadata"] });
    const h = harness([withheld], projectIr({ planIn: ["hold-lane"] }));

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(patchesFor(h, withheld.id)).toEqual([]);
    expect(codesFor(h, withheld.id)).toEqual(["capacity-refused"]);
  });

  it("refuses the capacity and triage claims even on a column whose threshold is shorter than their floor", async () => {
    /*
    The ordering deviation the source comment states, pinned: with a 1-minute column threshold the age gate
    would clear the way past both episode vetoes if they sat behind it, so a claim written 30 s ago would be
    walked over. A short threshold is legal — it is a per-column `recovery.stalenessMs` — which is exactly why
    the ownership floors cannot be expressed in terms of it.
    */
    const triageFresh = markerTask({ sourceMetadata: triageEpisode(NOW - 30_000) as Task["sourceMetadata"] });
    const capacityFresh = markerTask({ sourceMetadata: capacityEpisode(NOW - 30_000) as Task["sourceMetadata"] });
    const h = harness([triageFresh, capacityFresh], projectIr({ thresholdMs: 60_000 }));

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(codesFor(h, triageFresh.id)).toEqual(["triage-claimed"]);
    expect(codesFor(h, capacityFresh.id)).toEqual(["capacity-refused"]);
  });

  it("does not mistake the sweep's OWN planning episode for a live claim", async () => {
    /*
    RUFU-273's naming is a report, not a repair. If a `sweep:`-prefixed episode counted as ownership, the badge
    this task just made visible would suppress the repair that removes the need for it — the two halves of the
    fix would cancel each other out.
    */
    const named = markerTask({
      sourceMetadata: {
        [PLAN_ADMISSION_STALL_METADATA_KEY]: {
          code: "plan-no-admission",
          signature: "sweep:plan-no-admission",
          lastAt: new Date(NOW - 2 * MIN).toISOString(),
          firstAt: new Date(NOW - 60 * HOUR).toISOString(),
          ageMs: 60 * HOUR,
          stallCount: 1,
        },
      } as Task["sourceMetadata"],
    });
    const h = harness([named]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(codesFor(h, named.id)).toEqual(["marker-cleared"]);
  });

  it("clears a card whose stored episode is malformed, because an unreadable claim proves no owner", async () => {
    /*
    Both readers validate structurally and degrade a hand-edited or pre-migration payload to silence. That
    degradation must not become an immunity: a row nobody can read is a row nobody holds, and the pass may not
    invent freshness it cannot observe. (The opposite direction — treating a corrupt stamp as FRESH — would let
    one bad JSON value park a card against every future pass.)
    */
    const corrupt = markerTask({
      sourceMetadata: {
        [PLAN_ADMISSION_STALL_METADATA_KEY]: { code: "not-a-real-code", lastAt: new Date().toISOString(), firstAt: new Date().toISOString(), stallCount: 1 },
        [WIP_ADMISSION_STALL_METADATA_KEY]: { code: "downstream-full", signature: "x", nodeId: "plan", fromColumn: "hold-lane", toColumn: "wip", lastAt: "not-a-date", firstAt: "not-a-date", stallCount: 1 },
      } as Task["sourceMetadata"],
    });
    const h = harness([corrupt]);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(codesFor(h, corrupt.id)).toEqual(["marker-cleared"]);
  });
});

/* -------------------------------------------------------------------------- */
/* Telemetry is never a lifecycle dependency                                  */
/* -------------------------------------------------------------------------- */

describe("reconcileUnownedQueuedMarkers — a hostile audit sink cannot change the repair", () => {
  it("still clears the marker and still narrates it when the sink throws", async () => {
    const task = markerTask();
    const h = harness([task], undefined, { auditSink: "throws" });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(h.tasks.find((candidate) => candidate.id === task.id)!.status).toBeNull();
    expect(h.history.filter((entry) => entry.taskId === task.id)).toHaveLength(1);
  });

  it("still clears the marker when the store has no audit writer at all", async () => {
    const task = markerTask();
    const h = harness([task], undefined, { auditSink: "absent" });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(h.tasks.find((candidate) => candidate.id === task.id)!.status).toBeNull();
  });

  it("refuses to clear on a store that has no fenced atomic writer, rather than falling back to a blind patch", async () => {
    /*
    The fenced writer is the whole anti-churn argument: its updater re-derives admission against the LIVE row.
    `updateTask` would write the same one field with no such re-check, so a pass that quietly downgraded to it
    would look identical in the update log and could clear a status that moved between snapshot and write.
    Refusing, and saying so, is the honest shape.
    */
    const task = markerTask();
    const h = harness([task], undefined, { withAtomicWriter: false });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(h.updates).toEqual([]);
    expect(h.tasks.find((candidate) => candidate.id === task.id)!.status).toBe("queued");
  });
});

/* -------------------------------------------------------------------------- */
/* Cost and record-keeping                                                    */
/* -------------------------------------------------------------------------- */

describe("reconcileUnownedQueuedMarkers — a healthy board pays nothing", () => {
  it("reads no candidate work at all when no card carries the marker", async () => {
    const tasks = [
      markerTask({ status: null }),
      markerTask({ status: "needs-replan" }),
      markerTask({ status: "planning" }),
      markerTask({ status: "queued", paused: true }),
    ];
    const h = harness(tasks);

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(h.audit).toEqual([]);
    expect(h.updates).toEqual([]);
  });

  it("records one deduped refusal row per (card, reason) rather than one per pass", async () => {
    const task = markerTask({ blockedBy: "RUFU-405" });
    const h = harness([task]);

    await h.manager.reconcileUnownedQueuedMarkers();
    await h.manager.reconcileUnownedQueuedMarkers();
    await h.manager.reconcileUnownedQueuedMarkers();

    expect(codesFor(h, task.id)).toEqual(["receipted"]);
  });

  it("names the measured age and the threshold it was measured against on a refusal", async () => {
    const task = markerTask({ updatedAt: TOUCHED_ISO });
    const h = harness([task]);

    await h.manager.reconcileUnownedQueuedMarkers();

    const metadata = h.audit.find((event) => event.taskId === task.id)!.metadata as Record<string, unknown>;
    expect(metadata.outcome).toBe("no-action");
    expect(metadata.column).toBe("backlog");
    expect(Number(metadata.ageMs)).toBeGreaterThanOrEqual(7 * HOUR);
    expect(metadata.thresholdMs).toBe(PLANNING_ADMISSION_STALL_DEFAULT_MS);
  });

  it("declines the whole pass while the engine is paused", async () => {
    const task = markerTask();
    const h = harness([task]);
    (h.manager as unknown as { store: { getSettings: () => Promise<Record<string, unknown>> } }).store.getSettings = async () => ({
      globalPause: true, enginePaused: false,
    });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(0);
    expect(h.updates).toEqual([]);
  });

  it("treats a store with no overlap-wait reader as no episode rather than as a refusal", async () => {
    // The direction that keeps a store outage from silently parking the class forever: a clear only
    // re-offers the card, and the gate refuses it again with a receipt on the row.
    const task = markerTask();
    const h = harness([task], projectIr(), { withOverlapReader: false });

    expect(await h.manager.reconcileUnownedQueuedMarkers()).toBe(1);
    expect(h.tasks.find((candidate) => candidate.id === task.id)!.status).toBeNull();
  });
});

/* -------------------------------------------------------------------------- */
/* The shared question the badge and this pass ask                            */
/* -------------------------------------------------------------------------- */

describe("the badge and the clear cannot disagree", () => {
  it("refuses exactly the markers the badge would call owned", () => {
    const owned = [
      { blockedBy: "RUFU-405", overlapBlockedBy: undefined },
      { blockedBy: undefined, overlapBlockedBy: "RUFU-405" },
    ];
    for (const receipt of owned) {
      expect(hasQueuedWaitReceipt(receipt)).toBe(true);
      expect(isStallStatusOwnedByWriter({ status: "queued", ...receipt })).toBe(true);
    }
    expect(hasQueuedWaitReceipt({ blockedBy: undefined, overlapBlockedBy: undefined })).toBe(false);
    expect(isStallStatusOwnedByWriter({ blockedBy: undefined, overlapBlockedBy: undefined, status: "queued" })).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */
/* Registration is a lifecycle claim, so it is pinned structurally             */
/* -------------------------------------------------------------------------- */

describe("registration — startup and maintenance batch 2, never batch 1", () => {
  /*
  A sweep's registration list IS its lifecycle authority, and nothing else reads it: a pass that is never
  registered is a fix that never runs, and a pass registered in the wrong batch runs against a paused board.
  Batch 1 is catalogued in-source as housekeeping that is safe while the board is paused; this pass hands a
  card back to the dispatch pool, so it belongs with the planning-recovery family in batch 2, which is skipped
  wholesale on global/engine pause. An assertion that merely greps for the name would pass on a batch-1
  registration, which is the failure this pins.
  */
  const NAME = 'name: "reconcile-unowned-queued-markers"';

  it("registers the pass exactly twice, once per list", () => {
    const source = readFileSync("src/self-healing.ts", "utf8");
    expect(source.split(NAME).length - 1).toBe(2);
  });

  it("places the startup registration inside runStartupRecovery and the maintenance one inside batch 2", () => {
    const source = readFileSync("src/self-healing.ts", "utf8");
    const startupStart = source.indexOf("async runStartupRecovery");
    const batch1 = source.indexOf("const batch1Fns");
    const batch2 = source.indexOf("const batch2Fns");
    expect(startupStart).toBeGreaterThan(-1);
    expect(batch1).toBeGreaterThan(startupStart);
    expect(batch2).toBeGreaterThan(batch1);

    const escaped = NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const indexes = Array.from(source.matchAll(new RegExp(escaped, "g")), (match) => match.index!);
    expect(indexes).toHaveLength(2);
    // Startup: inside the startup recovery body, before either maintenance list exists.
    expect(indexes[0]).toBeGreaterThan(startupStart);
    expect(indexes[0]).toBeLessThan(batch1);
    /*
    Maintenance: after `const batch2Fns`, which is the only way it can be a batch-2 member — and therefore
    provably not between batch1Fns and batch2Fns, where a batch-1 member would sit.
    */
    expect(indexes[1]).toBeGreaterThan(batch2);
  });

  it("shares one board snapshot with its naming twin instead of racing it for a second read", () => {
    /*
    The two halves of the fix must reason about the SAME board. Two independent snapshots would let the badge
    name a card the clear had already cleared in the same pass, so the operator would read a claim about a
    state that no longer existed — RUFU-350's self-erasure class wearing a different hat.
    */
    const source = readFileSync("src/self-healing.ts", "utf8");
    expect(source).toContain("this.reconcileUnownedQueuedMarkers(startupSurfacing())");
    expect(source).toContain("this.reconcileUnownedQueuedMarkers(maintenanceSurfacing())");
    expect(source).not.toMatch(/reconcileUnownedQueuedMarkers\(\s*\)/);
  });
});
