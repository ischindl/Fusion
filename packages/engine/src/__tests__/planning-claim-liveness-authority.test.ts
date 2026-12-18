/*
FNXC:PlanningClaimAuthority 2026-12-17-21:57 (RUFU-1253):
ONE authority for planning-claim liveness. Two instruments measured the same claim row with opposite
verdicts: the capacity read counted a retained Plan Review subagent handle as a live planner (raw set
membership in `getPlanningTaskIds`), while the abandoned-planning sweep's age reader answered
`undefined` for the same card (it read `processingSince` alone, and the subagent arm stamped nothing),
so every such card was refused `triage-owned-unpinned` while the capacity side kept charging it a
`planning-live-probe` slot. The queue could not move: the cap read 27/27 of dead claims.

These tests pin the authority at its mouth (the producer's two public getters), at its destructive
boundary (the release seam's terminate-before-release ordering, FN-1312), and at both consumers (the
capacity probe and the drain's planner-live skip). The arm vocabulary in `live-agent-count.ts`, the
six hold reasons, and the narrow `waitReason` enum are deliberately NOT touched here.

Everything is in-memory fakes under fake timers: no real AI, no real worktree, no real agent log, no
real clock. The real `getTaskPlanningOrExecutionLivenessSignal`, the real release seam, and the real
planner-lane activity reader are exercised; only the store is fake.

The non-vacuity rule governs every negative: a candidacy or refusal predicate that excludes everything
passes every negative, so each refusal is paired with the mirror where the SAME harness under a live
handle must still name the card, and each reclaim is paired with the pre-repair state where the card
is claimed.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentLogEntry, Settings, Task, TaskStore } from "@fusion/core";

const { resolveWorkflowIrForTaskMock } = vi.hoisted(() => ({
  resolveWorkflowIrForTaskMock: vi.fn(),
}));
vi.mock("@fusion/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@fusion/core")>()),
  resolveWorkflowIrForTask: resolveWorkflowIrForTaskMock,
}));

import { SelfHealingManager, type SelfHealingOptions } from "../self-healing.js";
import { TriageProcessor } from "../triage.js";
import {
  createAgentLogLaneActivityReader,
  type AgentLogLaneActivityStore,
} from "../agents/agent-log-lane-activity-reader.js";
import {
  getTaskPlanningOrExecutionLivenessSignal,
  isTaskPlanningOrExecutionLive,
} from "../agents/planning-execution-liveness.js";

const HOUR = 60 * 60_000;
const MINUTE = 60_000;
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString();

/** A planning lane addressed by TRAIT, never by a literal column id (same IR the RUFU-470 suite uses). */
const HOLD_IR = {
  version: "v2", name: "planning-claim-authority-test",
  columns: [
    { id: "todo", name: "Todo", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
    { id: "in-progress", name: "WIP", traits: [{ trait: "wip" }] },
    { id: "done", name: "Done", traits: [{ trait: "complete" }] },
  ],
  nodes: [],
} as never;

interface ShapeOptions {
  /** Age of the claim stamp(s) the card carries. */
  claimAgeMs?: number;
  /** Age of the card's newest planner-lane agent-log row. */
  sessionSilenceMs?: number;
  /** The main planning session handle is registered (the owning turn is present). */
  hasMainHandle?: boolean;
  /** A retained Plan Review subagent handle exists for the card. */
  hasSubagent?: boolean;
  /** The card is in the bounded `finalizing` handoff arm. */
  isFinalizing?: boolean;
  /** The card holds the stamped `processing` claim. */
  isProcessing?: boolean;
  /** Extra agent-log rows replacing the single default planner row. */
  logRows?: AgentLogEntry[];
  taskOverrides?: Partial<Task>;
}

interface AuthorityHarness {
  taskId: string;
  task: Task;
  store: TaskStore;
  processor: TriageProcessor;
  manager: SelfHealingManager;
  /** Ordered side-effect log: dispose / release / signal, in the order they happened. */
  events: string[];
  auditRows: Array<Record<string, unknown>>;
  reclaimRows: () => Array<Record<string, unknown>>;
  lastWrite: () => Partial<Task> | undefined;
  internals: {
    processing: Set<string>;
    processingSince: Map<string, number>;
    activeSessions: Map<string, unknown>;
    activeSubagentSessions: Map<string, Set<unknown>>;
    subagentClaimSince: Map<string, number>;
    finalizing: Set<string>;
    finalizingSince: Map<string, number>;
    stuckAborted: Set<string>;
  };
  /** The drain's exact planner-live predicate, wired the way in-process-runtime.ts wires it. */
  isPlannerLive: (taskId: string) => boolean;
}

const processors: TriageProcessor[] = [];

function harness(taskId: string, opts: ShapeOptions = {}): AuthorityHarness {
  const {
    claimAgeMs = 70 * MINUTE,
    sessionSilenceMs = 65 * MINUTE,
    hasMainHandle = false,
    hasSubagent = false,
    isFinalizing = false,
    isProcessing = false,
    logRows,
    taskOverrides = {},
  } = opts;

  const task = {
    id: taskId, title: "Planning claim authority fixture", description: "",
    column: "todo", status: "planning", dependencies: [], steps: [], currentStep: 0, log: [],
    createdAt: iso(3 * HOUR), updatedAt: iso(MINUTE), columnMovedAt: iso(3 * HOUR),
    workflowStepResults: [], ...taskOverrides,
  } as unknown as Task;

  const events: string[] = [];
  const auditRows: Array<Record<string, unknown>> = [];

  const store = {
    getProject: () => ({ id: "p1", name: "p", repoPath: ".", workflowIds: ["wf"], defaultWorkflowId: "wf" }),
    getProjectSettings: async () => ({}),
    listProjects: async () => [],
    getTasksByColumn: async () => [],
    getTasksByColumns: async () => [],
    getTasksByColumnsWithActiveWorkflow: async () => [],
    getTasksByStatus: (_p: unknown, statuses: string[]) =>
      statuses.includes("planning") ? [task] : [],
    getTaskWorkflowSelectionAsync: async () => "wf",
    getWorkflowIrByPublicId: async () => HOLD_IR,
    getTask: async (id: string) => (id === task.id ? task : undefined),
    listTasks: async () => [task],
    listWorkflowWorkItemsForTask: async () => [],
    getSettings: async () => ({ globalPause: false, enginePaused: false, autoMerge: true, testMode: false }) as Settings,
    updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => {
      events.push("signal");
      Object.assign(task, patch);
    }),
    moveTask: vi.fn(async () => undefined),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async (row: Record<string, unknown>) => { auditRows.push(row); }),
    on: () => undefined,
    off: () => undefined,
    withPlanningLifecycleLock: async (_id: string, cb: () => Promise<unknown>) => cb(),
    getAgentLogs: vi.fn(async () => {
      const rows = logRows ?? [
        {
          taskId, agent: "triage", lane: "triage", timestamp: iso(sessionSilenceMs),
          type: "tool_result", toolName: "task_document_read",
        },
      ];
      return rows.map((entry) => ({ ...entry, taskId }));
    }),
    // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads these epochs unguarded.
    workflowDefinitionEpoch: vi.fn(() => 0),
    workflowSelectionEpoch: vi.fn(() => 0),
  } as unknown as TaskStore;

  resolveWorkflowIrForTaskMock.mockResolvedValue(HOLD_IR);

  const processor = new TriageProcessor(store, "/repo");
  processors.push(processor);
  const internals = processor as unknown as AuthorityHarness["internals"];

  /*
  Seed the card's claim arm exactly as the production writers do: every add site pairs the membership
  with its stamp (RUFU-1253 Step 1 grep proved no stamp-losing writer exists), so the seed below is
  the real shape, not a fixture fiction.
  */
  const stamp = Date.now() - claimAgeMs;
  if (isProcessing) {
    internals.processing.add(taskId);
    internals.processingSince.set(taskId, stamp);
  }
  if (isFinalizing) {
    internals.finalizing.add(taskId);
    internals.finalizingSince.set(taskId, stamp);
  }
  if (hasMainHandle) {
    // Production's handle is an AgentSession: `abort()` is a FUNCTION, `dispose()` detaches it.
    internals.activeSessions.set(taskId, {
      sessionId: `${taskId}-planner`,
      abort: async () => undefined,
      dispose: () => events.push("dispose"),
    });
  }
  if (hasSubagent) {
    const set = new Set([
      {
        sessionId: `${taskId}-subagent`,
        dispose: () => events.push("dispose"),
      },
    ]);
    internals.activeSubagentSessions.set(taskId, set);
    // RUFU-1253: the third arm stamps its acquisition exactly where the second arm's set is created.
    internals.subagentClaimSince.set(taskId, stamp);
  }

  const manager = new SelfHealingManager(store, {
    rootDir: "/repo",
    // The REAL getters and the REAL release seam — the wiring production uses, not a mirror of it.
    getPlanningTaskIds: () => processor.getPlanningTaskIds(),
    getPlanningClaimStartedAt: () => processor.getPlanningClaimStartedAt(),
    getPlanningSessionLastActivityAt: createAgentLogLaneActivityReader(store, "triage"),
    releaseAbandonedPlanningClaim: async (id: string, deps?: { liveness?: unknown }) => {
      const verdict = await processor.releaseAbandonedPlanningClaim(id, deps as never);
      events.push("release");
      return verdict;
    },
  } as SelfHealingOptions);

  /*
  FNXC:PlanningContinuationDispatch 2026-12-17-21:57 (RUFU-1253):
  The drain's planner-live skip, wired byte-identically to in-process-runtime.ts: the same predicate,
  the same inert triple, and `getPlanningTaskIds` from THIS processor. This is fork (2) of the trace:
  the drain skip and the capacity read consumed the same raw union, so a leak starved both.
  */
  const isPlannerLive = (id: string) => isTaskPlanningOrExecutionLive(id, {
    activeSessionRegistry: { pathsForTask: () => [], isPathActive: () => false },
    executingTaskLock: { has: () => false },
    isTaskActive: () => false,
    getPlanningTaskIds: () => processor.getPlanningTaskIds(),
  });

  return {
    taskId, task, store, processor, manager, events, auditRows, isPlannerLive,
    reclaimRows: () => auditRows.filter((row) => String(row.mutationType).startsWith("task:reconcile-abandoned-planning")),
    lastWrite: () => (store.updateTask as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[1] as Partial<Task> | undefined,
    internals,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-17T21:57:00Z"));
  resolveWorkflowIrForTaskMock.mockReset();
});
afterEach(() => {
  // Every processor's registry probe is unregistered with its processor; a stale probe from a prior
  // case would answer for a card id this file never seeded.
  while (processors.length > 0) processors.pop()!.stop();
  vi.useRealTimers();
});

describe("RUFU-1253 — the contradiction, in one fixture", () => {
  it("a retained subagent handle neither counts toward the cap nor is refused forever", async () => {
    /*
    THE reported shape: a Plan Review subagent handle retained after its owning turn is gone, an aged
    claim stamp, and a planner-lane log silent past the floor. Before RUFU-1253 the capacity read named
    this card (raw membership) and the sweep refused it `triage-owned-unpinned` (no age) — the exact
    27-card population that held the planning cap.
    */
    const local = harness("RUFU-1253-LEAK", { hasSubagent: true });
    const { taskId, task, processor, manager } = local;

    // CAPACITY END: the authority does not name the card, so no `planning-live-probe` slot is charged.
    expect(processor.getPlanningTaskIds().has(taskId)).toBe(false);
    expect(local.isPlannerLive(taskId)).toBe(false);
    // The drain skip follows the same authority (fork 2 of the trace): the armed continuation is not starved.
    expect(getTaskPlanningOrExecutionLivenessSignal(taskId, {
      activeSessionRegistry: { pathsForTask: () => [], isPathActive: () => false },
      executingTaskLock: { has: () => false },
      isTaskActive: () => false,
      getPlanningTaskIds: () => processor.getPlanningTaskIds(),
    })).toBeUndefined();

    // RECOVERY END: the age IS measurable (the stamp the arm takes at acquisition), so the sweep
    // can age the card against its ceiling instead of refusing from an absence of measurement.
    const age = processor.getPlanningClaimStartedAt().get(taskId);
    expect(typeof age).toBe("number");
    expect(Date.now() - age!).toBe(70 * MINUTE);

    await expect(manager.reconcileAbandonedPlanningSessions()).resolves.toBe(1);

    // The repair is complete and honest: terminated, released, signalled — never terminalized.
    expect(task.status).toBe("needs-replan");
    expect(task.error).toBeUndefined();
    const [row] = local.reclaimRows();
    expect(row!.mutationType).toBe("task:reconcile-abandoned-planning");
    const metadata = row!.metadata as Record<string, unknown>;
    expect(metadata.outcome).toBe("reclaimed");
    expect(metadata.terminatedSessionCount).toBe(1);
    // The refusal vocabulary is not widened and the honest-blocked vocabulary is untouched (AC2).
    expect(metadata.reason).toBeUndefined();

    // FN-1312 ORDERING: dispose -> release -> signal. The leaked handle must not outlive the claim.
    expect(local.events).toEqual(["dispose", "release", "signal"]);
    // Every claim entry of the arm is cleared together; a partial release re-creates the leak.
    expect(processor.getPlanningTaskIds().has(taskId)).toBe(false);
    expect(processor.getPlanningClaimStartedAt().has(taskId)).toBe(false);
    expect(local.internals.activeSubagentSessions.has(taskId)).toBe(false);
    expect(local.internals.subagentClaimSince.has(taskId)).toBe(false);
  });

  it("re-discovery admits the reclaimed card: the signal alone was never enough (RUFU-467 defect 2)", async () => {
    const local = harness("RUFU-1253-CONSUMABLE", { hasSubagent: true });
    const { taskId, task, processor, manager } = local;

    // BEFORE: the claim is held by the leak arm, so re-discovery refuses the card.
    const rediscovery = (processor as unknown as {
      discoverReadyPlanningTasks: (allTasks: Task[], now: number) => Promise<Task[]>;
    }).discoverReadyPlanningTasks.bind(processor);
    await expect(rediscovery([structuredClone(task)], Date.now())).resolves.toEqual([]);

    await expect(manager.reconcileAbandonedPlanningSessions()).resolves.toBe(1);

    // AFTER: the card ends up DISPATCHABLE (needs-replan), not failed, and re-discovery admits it.
    expect(task.status).toBe("needs-replan");
    await expect(rediscovery([structuredClone(task)], Date.now())).resolves.toEqual([task]);
  });
});

describe("RUFU-1253 — the mirrors a liveness fix must not break", () => {
  it("a live planner keeps its slot: the live-handle mirror is still named and still counted", async () => {
    /*
    The FN-1312 / FN-299 contract: a session streaming past the wall clock stays protected. The aged
    stamp must NOT age out a card whose owning turn is present — bounding it would let a poll start a
    second planner mid-turn.
    */
    const local = harness("RUFU-1253-LIVE", { isProcessing: true, hasMainHandle: true, hasSubagent: true, sessionSilenceMs: 5 * MINUTE });
    const { taskId, processor } = local;

    expect(processor.getPlanningTaskIds().has(taskId)).toBe(true);
    expect(local.isPlannerLive(taskId)).toBe(true);
    // The capacity-side registry probe answers from the same getter the enrichment consumes.
    expect(getTaskPlanningOrExecutionLivenessSignal(taskId, {
      activeSessionRegistry: { pathsForTask: () => [], isPathActive: () => false },
      executingTaskLock: { has: () => false },
      isTaskActive: () => false,
      getPlanningTaskIds: () => processor.getPlanningTaskIds(),
    })).toBe("planning-processor");

    // The sweep must be SILENT for a card with recent planner-lane activity: no repair, no writes,
    // and the live handle keeps its slot while the planner streams.
    await expect(local.manager.reconcileAbandonedPlanningSessions()).resolves.toBe(0);
    expect(local.store.updateTask).not.toHaveBeenCalled();
    expect(local.reclaimRows()).toEqual([]);
    expect(local.task.status).toBe("planning");
  });

  it("a subagent whose owning turn is present is a handoff in flight: the finalize refusal stays ABSOLUTE", async () => {
    // FN-1312: terminating a live finalize handoff destroyed an already-approved plan once. The leak
    // arm's disposal must not leak into this shape: owning turn present => refuse, dispose nothing.
    const local = harness("RUFU-1253-HANDOFF", { isProcessing: true, hasMainHandle: true, hasSubagent: true });
    const { taskId, processor } = local;

    expect(processor.getPlanningTaskIds().has(taskId)).toBe(true);

    const verdict = await processor.releaseAbandonedPlanningClaim(taskId, { liveness: undefined });
    expect(verdict).toEqual({ verdict: "retained-live", reason: "finalize-in-flight" });
    // Zero mutation of anything a later turn could misread: no dispose, no claim clear.
    expect(local.events).toEqual([]);
    expect(processor.getPlanningTaskIds().has(taskId)).toBe(true);
    expect(local.internals.subagentClaimSince.has(taskId)).toBe(true);
  });

  it("activity is the authority: an aged claim with planner-log activity inside the floor is not reclaimed", async () => {
    /*
    The sweep's silence gate, pinned at the authority level: claim age alone never reclaims. A card
    aged 70 minutes on the clock but with a planner-lane row 5 minutes old keeps its claim and its
    status untouched — elapsed time is not liveness, and the destructive side errs toward retention.
    */
    const local = harness("RUFU-1253-ACTIVE", {
      isProcessing: true, hasMainHandle: true, sessionSilenceMs: 5 * MINUTE,
    });

    await expect(local.manager.reconcileAbandonedPlanningSessions()).resolves.toBe(0);
    expect(local.store.updateTask).not.toHaveBeenCalled();
    expect(local.reclaimRows()).toEqual([]);
    expect(local.task.status).toBe("planning");
    // The card is still named (its handle is a proof of life) and still aged in the reader.
    expect(local.processor.getPlanningTaskIds().has(local.taskId)).toBe(true);
    expect(typeof local.processor.getPlanningClaimStartedAt().get(local.taskId)).toBe("number");
  });
});

describe("RUFU-1253 — the one-authority ratchet", () => {
  it("every card the producer names carries a claim age: triage-owned-unpinned is unreachable from an unstamped arm", () => {
    /*
    The structural invariant the widened reader serves: `getPlanningClaimStartedAt()` enumerates EVERY
    arm that can name a card, so the sweep's `claimAge === undefined` refusal states a measured fact
    (no planner claim exists) instead of a missing measurement. One processor, four arms, one board.
    */
    const names: Array<[string, ShapeOptions]> = [
      ["RUFU-1253-R-A", { isProcessing: true, hasMainHandle: true }],          // stamped processing arm
      ["RUFU-1253-R-B", { isFinalizing: true, claimAgeMs: 5 * MINUTE }],       // bounded finalize arm, fresh stamp
      ["RUFU-1253-R-C", { hasSubagent: true, hasMainHandle: true }],           // subagent arm with owning turn
      ["RUFU-1253-R-D", { hasSubagent: true }],                                 // the LEAK arm: named nowhere, aged everywhere
    ];
    // One processor so the registry probes, the getters, and the seed share a single board.
    const store = {
      getProject: () => ({ id: "p1", name: "p", repoPath: ".", workflowIds: ["wf"], defaultWorkflowId: "wf" }),
      getProjectSettings: async () => ({}),
      listProjects: async () => [],
      getTasksByColumn: async () => [],
      getTasksByColumns: async () => [],
      getTasksByColumnsWithActiveWorkflow: async () => [],
      getTasksByStatus: async () => [],
      getTaskWorkflowSelectionAsync: async () => "wf",
      getWorkflowIrByPublicId: async () => HOLD_IR,
      getTask: async () => undefined,
      listTasks: async () => [],
      listWorkflowWorkItemsForTask: async () => [],
      getSettings: async () => ({ globalPause: false, enginePaused: false, autoMerge: true }) as Settings,
      updateTask: vi.fn(async () => undefined),
      moveTask: vi.fn(async () => undefined),
      logEntry: vi.fn(async () => undefined),
      recordRunAuditEvent: vi.fn(async () => undefined),
      on: () => undefined,
      off: () => undefined,
      workflowDefinitionEpoch: vi.fn(() => 0),
      workflowSelectionEpoch: vi.fn(() => 0),
    } as unknown as TaskStore;
    const processor = new TriageProcessor(store, "/repo");
    processors.push(processor);
    const internals = processor as unknown as AuthorityHarness["internals"];

    for (const [taskId, opts] of names) {
      const stamp = Date.now() - (opts.claimAgeMs ?? 70 * MINUTE);
      if (opts.isProcessing) {
        internals.processing.add(taskId);
        internals.processingSince.set(taskId, stamp);
      }
      if (opts.isFinalizing) {
        internals.finalizing.add(taskId);
        internals.finalizingSince.set(taskId, stamp);
      }
      if (opts.hasMainHandle) {
        internals.activeSessions.set(taskId, { sessionId: `${taskId}-planner`, abort: async () => undefined, dispose: () => undefined });
      }
      if (opts.hasSubagent) {
        internals.activeSubagentSessions.set(taskId, new Set([{ sessionId: `${taskId}-subagent`, dispose: () => undefined }]));
        internals.subagentClaimSince.set(taskId, stamp);
      }
    }

    const named = processor.getPlanningTaskIds();
    const ages = processor.getPlanningClaimStartedAt();

    // THE RATCHET: no named card may lack an age — the refusal the sweep makes from `undefined`
    // can therefore never fire on a card any arm names.
    for (const id of named) {
      expect(ages.has(id), `named card ${id} must carry a claim age`).toBe(true);
    }
    // The named set is exactly the three provably-live arms; the leak arm names nothing...
    expect([...named].sort()).toEqual(["RUFU-1253-R-A", "RUFU-1253-R-B", "RUFU-1253-R-C"]);
    // ...yet it IS measurable, which is what lets the sweep age it instead of refusing it.
    expect(named.has("RUFU-1253-R-D")).toBe(false);
    expect(ages.has("RUFU-1253-R-D")).toBe(true);
    // The earliest stamp across arms wins: card C carries no processing stamp, so its age is the subagent stamp.
    expect(ages.get("RUFU-1253-R-C")).toBe(Date.now() - 70 * MINUTE);
  });

  it("the acceptance shape: a saturated cap never coexists with probe-named cards silent past the floor", () => {
    /*
    The operator's acceptance measurement, asserted at the authority's mouth: every card the capacity
    read would charge a slot for either carries a live handle or has planner-lane activity inside the
    silence floor, and the leak population (silent past the floor, owning turn gone) is named by
    nothing. The `planningIsLive -> planning-live-probe` arm mapping itself is pinned by
    live-agent-count.test.ts; this test pins the input that mapping consumes.
    */
    const leak = harness("RUFU-1253-ACC-LEAK", { hasSubagent: true, sessionSilenceMs: 65 * MINUTE });
    const live = harness("RUFU-1253-ACC-LIVE", { isProcessing: true, hasMainHandle: true, sessionSilenceMs: 5 * MINUTE });

    // Every named card has a positive proof of life (a registered, non-stuck-aborted handle)...
    for (const id of live.processor.getPlanningTaskIds()) {
      expect(live.internals.activeSessions.has(id)).toBe(true);
    }
    // ...and the leak population — silent past the floor, owning turn gone — is named by nothing.
    expect(leak.processor.getPlanningTaskIds().has(leak.taskId)).toBe(false);
    expect(live.processor.getPlanningTaskIds().has(leak.taskId)).toBe(false);
    // The leak is nonetheless measurable, so the recovery end can age it rather than refuse it.
    expect(typeof leak.processor.getPlanningClaimStartedAt().get(leak.taskId)).toBe("number");
    // The live card keeps its slot while it streams: activity inside the floor, handle present.
    expect(live.processor.getPlanningTaskIds().has(live.taskId)).toBe(true);
  });
});