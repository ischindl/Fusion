/*
FNXC:OrphanWipSlotRelease 2026-12-15-18:36 (RUFU-1209):
Regression suite for the proof-gated WIP-slot release owner. These tests assert the INVARIANT, not the
2026-11-25 reproduction: a WIP-lane card whose execution session died with its step stuck `in-progress`
holds its WIP slot with no recovery owner (recoverOrphanedExecutions was annotation-only; the FN-6736
arm of reclaimSelfOwnedBranchConflicts never admits a dead card). The invariant is the contract of the
proof ladder itself:

  1. A card is mutated ONLY after the full proof ladder answers, and the delivery proof is read LAST.
  2. "Could not prove" is never "proved safe to release": every unanswerable rung refuses with its
     named closed code, and an `unknown` delivery proof refuses exactly like a missing one.
  3. The granted park writes status + error ONLY — no column move, and no worktree/branch/sessionFile/
     step-ledger field is cleared (the RUFU-1131 failure mode this card's safety condition forbids).
  4. An `occupied` checkout never parks; it routes to the EXISTING re-entry authority, which records its
     own verdict token and keeps its own budget.
  5. The pass never reads `task.executionStartedAt` as its age input — the null-value trap that made
     `isPhantomExecutorBinding` silently refute this class forever. A card with NO execution start is
     released exactly like one with a stale start.

Surface enumeration (every rung of the ladder is a surface; both granted arms; both events' shapes):
  - rung refusals: operator-park, user-paused, settings-unreadable, auto-merge-off, workspace-card,
    no-retained-checkout, dependency-blocked, overlap-wait, live-session (all three signals),
    continuation-state-unknown, active-continuation, active-heartbeat, recent-run-audit,
    leg-not-materialized, delivery-proof-unknown, row-changed, park-write-refused.
  - granted arms: failed-park (empty proof) and execution-rearm (occupied proof, granted + refused).
  - withheld event keeps its FN-5337 metadata keys and gains `refusal`.
  - granted event metadata is ids/fixed enums only.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { activeSessionRegistry, executingTaskLock } from "../agents/active-session-registry.js";
import * as checkoutEmptinessModule from "../worktree/checkout-emptiness.js";
import * as executionRarmModule from "../executor/execution-rearm.js";

type AuditRow = { timestamp: string };

const NOW = new Date("2026-06-19T12:00:00.000Z");
// Past ORPHANED_WITH_WORKTREE_GRACE_MS (300s): the candidate filter admits the card.
const STALE_UPDATED_AT = new Date(NOW.getTime() - 10 * 60_000).toISOString();

function makeTask(worktree: string | null, overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-1209",
    title: "dead-session WIP orphan",
    description: "test",
    column: "in-progress",
    branch: "fusion/fn-1209",
    worktree,
    paused: false,
    userPaused: false,
    status: null,
    dependencies: [],
    steps: [{ id: "s1", title: "step", status: "in-progress" } as any],
    currentStep: 5,
    log: [],
    createdAt: new Date(NOW.getTime() - 2 * 60 * 60_000).toISOString(),
    updatedAt: STALE_UPDATED_AT,
    // (b)-trap fixture: NO execution start. The pass must not consult it either way.
    ...overrides,
  } as Task;
}

function makeStore(task: Task, options: {
  recentAuditRows?: AuditRow[];
  settingsMissing?: boolean;
  settingsRejects?: boolean;
  noWorkItemReader?: boolean;
  workItems?: Array<{ state: string }>;
  updateTaskRejects?: boolean;
  liveRow?: Partial<Task>;
} = {}): TaskStore & EventEmitter {
  const emitter = new EventEmitter();
  const settings = {
    autoMerge: true,
    globalPause: false,
    enginePaused: false,
    baseBranch: "main",
    mergeStrategy: "direct",
    autoRecovery: { mode: "deterministic-only", maxRetries: 3 },
  } as unknown as Settings;

  const store: Record<string, unknown> = {
    getTask: vi.fn(async () => (options.liveRow ? { ...task, ...options.liveRow } : task)),
    listTasks: vi.fn(async ({ column }: { column?: string } = {}) => (column === task.column ? [task] : [])),
    updateTask: options.updateTaskRejects
      ? vi.fn(async () => { throw new Error("park write refused"); })
      : vi.fn(async (_id: string, updates: Partial<Task>) => Object.assign(task, updates)),
    moveTask: vi.fn(async (_id: string, column: Task["column"]) => {
      task.column = column;
      return task;
    }),
    logEntry: vi.fn(async () => undefined),
    logEntryOnce: vi.fn(async () => true),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getRunAuditEvents: vi.fn(() => options.recentAuditRows ?? []),
    workflowDefinitionEpoch: vi.fn(() => 0),
    getRootDir: vi.fn(() => "/tmp/test"),
    updateSettings: vi.fn(async () => settings),
    clearStaleExecutionStartBranchReferences: vi.fn(() => []),
  };
  if (!options.settingsMissing) {
    store.getSettings = options.settingsRejects
      ? vi.fn(async () => { throw new Error("settings unreadable"); })
      : vi.fn(async () => settings);
  }
  if (!options.noWorkItemReader) {
    store.listWorkflowWorkItemsForTask = vi.fn(async () => options.workItems ?? []);
  }
  return Object.assign(emitter, store) as unknown as TaskStore & EventEmitter;
}

function makeHarness(
  taskOverrides: Partial<Task> = {},
  options: {
    worktree?: string | null;
    recentAuditRows?: AuditRow[];
    settingsMissing?: boolean;
    settingsRejects?: boolean;
    autoMergeOff?: boolean;
    activeHeartbeat?: boolean;
    liveSessionPath?: boolean;
    executingTaskLockHeld?: boolean;
    isTaskActive?: boolean;
    noWorkItemReader?: boolean;
    workItems?: Array<{ state: string }>;
    updateTaskRejects?: boolean;
    liveRow?: Partial<Task>;
    emptyWorktreeDir?: boolean;
  } = {},
) {
  const rootDir = mkdtempSync(join(tmpdir(), "fn-1209-orphan-"));
  const worktree = options.worktree === null ? null : join(rootDir, ".worktrees", "dead-session");
  if (worktree) {
    if (options.emptyWorktreeDir) {
      // Zero entries: inspectLaneLegLocal answers `empty-directory` (a named refusal, not a checkout).
      mkdirSync(worktree, { recursive: true });
    } else {
      mkdirSync(worktree, { recursive: true });
      // A `.git` marker makes the leg an `own-checkout`: the prover is the only remaining judge.
      writeFileSync(join(worktree, ".git"), "gitdir: /nonexistent\n");
    }
  }
  const task = makeTask(worktree, taskOverrides);
  const store = makeStore(task, {
    recentAuditRows: options.recentAuditRows,
    settingsMissing: options.settingsMissing,
    settingsRejects: options.settingsRejects,
    noWorkItemReader: options.noWorkItemReader,
    workItems: options.workItems,
    updateTaskRejects: options.updateTaskRejects,
    liveRow: options.liveRow,
  });
  if (options.autoMergeOff) {
    (store.getSettings as ReturnType<typeof vi.fn>).mockResolvedValue({
      autoMerge: false,
      globalPause: false,
      enginePaused: false,
      baseBranch: "main",
      mergeStrategy: "direct",
    });
  }
  const agentStore = options.activeHeartbeat
    ? { listActiveHeartbeatRuns: vi.fn(async () => [{ startedAt: new Date(NOW.getTime() - 60_000).toISOString(), contextSnapshot: { taskId: task.id } }]) }
    : { listActiveHeartbeatRuns: vi.fn(async () => []) };
  if (options.liveSessionPath && worktree) {
    activeSessionRegistry.registerPath(worktree, { taskId: task.id, kind: "executor", ownerKey: task.id });
  }
  if (options.executingTaskLockHeld) {
    executingTaskLock.tryClaim(task.id);
  }
  const manager = new SelfHealingManager(store as any, {
    rootDir,
    getExecutingTaskIds: () => new Set<string>(),
    agentStore,
    ...(options.isTaskActive !== undefined ? { isTaskActive: () => options.isTaskActive } : {}),
  } as any);
  return {
    rootDir,
    worktree,
    task,
    store,
    manager,
    cleanup: () => {
      manager.stop();
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}

function findAudit(store: TaskStore & EventEmitter, mutationType: string): any | undefined {
  return (store.recordRunAuditEvent as any).mock.calls.find((call: any[]) => call[0].mutationType === mutationType)?.[0];
}

function refusalOf(store: TaskStore & EventEmitter): string | undefined {
  return findAudit(store, "task:orphan-detected-no-action")?.metadata?.refusal;
}

function mockProof(verdict: "empty" | "occupied" | "unknown" | undefined): ReturnType<typeof vi.spyOn> {
  // `undefined` verdict = the prover answers with a map that simply lacks the key: absent is
  // classified `unknown` by contract, and the ladder must refuse, never read absence as empty.
  const proofMap = verdict === undefined
    ? new Map<string, string>()
    : new Map<string, string>([[/* SINGULAR_CHECKOUT_KEY */ "", verdict]]);
  return vi.spyOn(checkoutEmptinessModule, "proveDormantCheckoutEmptiness")
    .mockResolvedValue(new Map([[/* taskId */ "FN-1209", proofMap as any]]) as any);
}

function mockRearm(outcome: string): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(executionRarmModule, "attemptExecutionRearm")
    .mockResolvedValue({ outcome, detail: `spied ${outcome}` } as any);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.restoreAllMocks();
  activeSessionRegistry.clear();
  executingTaskLock._clearForTest();
});

afterEach(() => {
  activeSessionRegistry.clear();
  executingTaskLock._clearForTest();
  vi.useRealTimers();
});

describe("RUFU-1209: dead-session WIP orphan release — granted arms", () => {
  it("parks an empty-proven orphan failed IN PLACE, writes status+error ONLY, and emits the granted event", async () => {
    mockProof("empty");
    const h = makeHarness();

    const released = await h.manager.recoverOrphanedExecutions();

    expect(released).toBe(1);
    // The park write is exactly status + error: no column move, no cleared fields.
    expect(h.store.moveTask).not.toHaveBeenCalled();
    expect(h.task.column).toBe("in-progress");
    const parkCalls = (h.store.updateTask as any).mock.calls.filter((c: any[]) => c[1] && ("status" in c[1]));
    expect(parkCalls).toHaveLength(1);
    const patch = parkCalls[0][1];
    expect(Object.keys(patch).sort()).toEqual(["error", "status"]);
    expect(patch.status).toBe("failed");
    expect(patch.error).toContain("ORPHAN_WIP_SLOT_RELEASED");
    // Nothing is cleared: the safety condition of the card's design holds.
    expect(h.task.worktree).toBe(h.worktree);
    expect(h.task.branch).toBe("fusion/fn-1209");
    expect(h.task.steps).toHaveLength(1);
    expect(h.task.steps[0].status).toBe("in-progress");
    // The operator reads the release on the card, not only in run-audit: one deduped History line.
    expect(h.store.logEntryOnce).toHaveBeenCalledWith(
      h.task.id,
      expect.objectContaining({ dedupeKey: "orphan-wip-slot-release:FN-1209:parked" }),
    );
    const event = findAudit(h.store, "task:orphan-wip-slot-released");
    expect(event).toBeTruthy();
    expect(event.metadata).toEqual({
      taskId: "FN-1209",
      disposition: "failed-park",
      outcome: "granted",
    });
    // A granted park suppresses the withheld event for this card.
    expect(findAudit(h.store, "task:orphan-detected-no-action")).toBeUndefined();
    h.cleanup();
  });

  it("releases a card with NO executionStartedAt — the (b) trap must not refute this class", async () => {
    // The FN-6736 arm silently refutes when executionAgeMs is null; this pass must not consult the
    // field at all. Same fixture as the park test with the field explicitly absent.
    mockProof("empty");
    const h = makeHarness({ executionStartedAt: undefined });
    expect(h.task.executionStartedAt).toBeUndefined();

    const released = await h.manager.recoverOrphanedExecutions();

    expect(released).toBe(1);
    expect(h.task.status).toBe("failed");
    expect(findAudit(h.store, "task:orphan-wip-slot-released")?.metadata).toEqual(expect.objectContaining({
      disposition: "failed-park",
      outcome: "granted",
    }));
    h.cleanup();
  });

  it("routes an occupied-proven orphan to the re-entry authority and records ITS verdict token", async () => {
    mockProof("occupied");
    const rearm = mockRearm("rearmed");
    const h = makeHarness();

    const released = await h.manager.recoverOrphanedExecutions();

    expect(released).toBe(1);
    expect(rearm).toHaveBeenCalledTimes(1);
    const input = (rearm as any).mock.calls[0][1];
    expect(input.taskId).toBe("FN-1209");
    expect(input.wipColumn).toBe("in-progress");
    // The sanctioned member of EXECUTION_REARM_RECOVERY_REASONS — never a revision reason.
    expect(input.reason).toBe("self-healing-session-recovery");
    // The re-arm authority owns every re-entry write; this pass parks nothing.
    const parkCalls = (h.store.updateTask as any).mock.calls.filter((c: any[]) => c[1] && c[1].status === "failed");
    expect(parkCalls).toHaveLength(0);
    expect(h.task.column).toBe("in-progress");
    const event = findAudit(h.store, "task:orphan-wip-slot-released");
    expect(event.metadata).toEqual({
      taskId: "FN-1209",
      disposition: "execution-rearm",
      outcome: "granted",
      authorityVerdict: "rearmed",
    });
    h.cleanup();
  });

  it("does NOT count a rearm refusal as a release and records the authority's own token", async () => {
    mockProof("occupied");
    mockRearm("not-eligible");
    const h = makeHarness();

    const released = await h.manager.recoverOrphanedExecutions();

    expect(released).toBe(0);
    expect(h.task.status).not.toBe("failed");
    expect(findAudit(h.store, "task:orphan-wip-slot-released")?.metadata).toEqual({
      taskId: "FN-1209",
      disposition: "execution-rearm",
      outcome: "refused",
      authorityVerdict: "not-eligible",
    });
    h.cleanup();
  });
});

describe("RUFU-1209: dead-session WIP orphan release — refused surfaces", () => {
  it("refuses an operator-parked card (external block fence, not the blocked-status conjunction)", async () => {
    mockProof("empty");
    // The fence predicate reads `externalBlock`, never the status/paused mirrors — this fixture
    // deliberately keeps the mirrors off (a paused card never reaches the ladder at all), which is
    // the RUFU-648 mirror-drift shape the fence exists for.
    const h = makeHarness({
      externalBlock: { origin: "operator-closure", code: "OPERATOR_CLOSE_REQUIRED", message: "x" } as any,
    });

    const released = await h.manager.recoverOrphanedExecutions();

    expect(released).toBe(0);
    expect(refusalOf(h.store)).toBe("operator-park");
    expect(h.task.status).toBeNull();
    h.cleanup();
  });

  it("refuses a user-paused card", async () => {
    mockProof("empty");
    const h = makeHarness({ userPaused: true });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("user-paused");
    h.cleanup();
  });

  it("refuses every candidate when settings cannot be read (never skips the auto-merge rung)", async () => {
    mockProof("empty");
    const h = makeHarness({}, { settingsRejects: true });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("settings-unreadable");
    h.cleanup();
  });

  it("refuses when project auto-merge is Off without a per-task override", async () => {
    mockProof("empty");
    const h = makeHarness({}, { autoMergeOff: true });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("auto-merge-off");
    h.cleanup();
  });

  it("refuses a workspace card (the workspace land lane owns it)", async () => {
    mockProof("empty");
    const h = makeHarness({ workspaceWorktrees: { "repo-a": { worktreePath: "/x" } } as any });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("workspace-card");
    h.cleanup();
  });

  it("refuses a card with no retained checkout", async () => {
    mockProof("empty");
    const h = makeHarness({}, { worktree: null });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("no-retained-checkout");
    h.cleanup();
  });

  it("refuses a card carrying an unmet dependency (RUFU-1035 owns that class)", async () => {
    mockProof("empty");
    const h = makeHarness({ blockedBy: ["FN-9999"] });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("dependency-blocked");
    h.cleanup();
  });

  it("refuses an overlap-waiting card (RUFU-806 owns that class)", async () => {
    mockProof("empty");
    const h = makeHarness({ overlapBlockedBy: "FN-8888" });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("overlap-wait");
    h.cleanup();
  });

  it("refuses on each of the three liveness signals independently", async () => {
    mockProof("empty");
    const bySession = makeHarness({}, { liveSessionPath: true });
    expect(await bySession.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(bySession.store)).toBe("live-session");
    bySession.cleanup();

    const byLock = makeHarness({}, { executingTaskLockHeld: true });
    expect(await byLock.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(byLock.store)).toBe("live-session");
    byLock.cleanup();

    const byActive = makeHarness({}, { isTaskActive: true });
    expect(await byActive.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(byActive.store)).toBe("live-session");
    byActive.cleanup();
  });

  it("fails closed when the continuation reader is absent or throws (never assumes absence)", async () => {
    mockProof("empty");
    const noReader = makeHarness({}, { noWorkItemReader: true });
    expect(await noReader.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(noReader.store)).toBe("continuation-state-unknown");
    noReader.cleanup();

    const throwing = makeHarness({}, { noWorkItemReader: true });
    (throwing.store as any).listWorkflowWorkItemsForTask = vi.fn(async () => { throw new Error("store degraded"); });
    expect(await throwing.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(throwing.store)).toBe("continuation-state-unknown");
    throwing.cleanup();
  });

  it("refuses a card whose continuation is still runnable/retrying/held/running", async () => {
    mockProof("empty");
    for (const state of ["runnable", "running", "held", "retrying"]) {
      const h = makeHarness({}, { workItems: [{ state }] });
      expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
      expect(refusalOf(h.store)).toBe("active-continuation");
      h.cleanup();
    }
  });

  it("refuses while a recent heartbeat run claims the card", async () => {
    mockProof("empty");
    const h = makeHarness({}, { activeHeartbeat: true });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("active-heartbeat");
    h.cleanup();
  });

  it("refuses while recent run-audit activity proves the card is being worked", async () => {
    mockProof("empty");
    const h = makeHarness({}, { recentAuditRows: [{ timestamp: new Date(NOW.getTime() - 60_000).toISOString() }] });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("recent-run-audit");
    h.cleanup();
  });

  it("refuses an unmaterialized lane leg instead of trusting reads at it (RUFU-425)", async () => {
    const prover = mockProof("empty");
    const h = makeHarness({}, { emptyWorktreeDir: true });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("leg-not-materialized");
    // The delivery proof was never reached: an unmeasurable leg is not a proof input.
    expect(prover).not.toHaveBeenCalled();
    h.cleanup();
  });

  it("reads an UNKNOWN or missing delivery proof as a refusal, never as empty", async () => {
    mockProof("unknown");
    const unknownH = makeHarness();
    expect(await unknownH.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(unknownH.store)).toBe("delivery-proof-unknown");
    unknownH.cleanup();

    mockProof(undefined);
    const missingH = makeHarness();
    expect(await missingH.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(missingH.store)).toBe("delivery-proof-unknown");
    missingH.cleanup();

    // A prover that throws refuses too: a failed proof is not a passed proof.
    vi.spyOn(checkoutEmptinessModule, "proveDormantCheckoutEmptiness")
      .mockRejectedValue(new Error("git unavailable"));
    const throwingH = makeHarness();
    expect(await throwingH.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(throwingH.store)).toBe("delivery-proof-unknown");
    throwingH.cleanup();
  });

  it("refuses the park when the live row changed under the proof (row-changed)", async () => {
    mockProof("empty");
    const h = makeHarness({}, { liveRow: { column: "todo" } });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("row-changed");
    const parkCalls = (h.store.updateTask as any).mock.calls.filter((c: any[]) => c[1] && c[1].status === "failed");
    expect(parkCalls).toHaveLength(0);
    h.cleanup();
  });

  it("reports a refused park write as a refusal, never a release (park-write-refused)", async () => {
    mockProof("empty");
    const h = makeHarness({}, { updateTaskRejects: true });

    expect(await h.manager.recoverOrphanedExecutions()).toBe(0);
    expect(refusalOf(h.store)).toBe("park-write-refused");
    h.cleanup();
  });
});

describe("RUFU-1209: dead-session WIP orphan release — event shapes", () => {
  it("the withheld event keeps its FN-5337 metadata keys and gains the closed refusal code", async () => {
    mockProof("empty");
    const h = makeHarness({}, { worktree: null });

    await h.manager.recoverOrphanedExecutions();

    const event = findAudit(h.store, "task:orphan-detected-no-action");
    expect(event).toBeTruthy();
    // The task identity rides the row's own taskId column (createRunAuditor), not the metadata.
    expect(event.taskId ?? event.target).toBe("FN-1209");
    expect(event.metadata).toEqual(expect.objectContaining({
      priorWorktree: null,
      priorBranch: "fusion/fn-1209",
      hadWorktree: false,
      reason: "missing-worktree-or-session",
      refusal: "no-retained-checkout",
    }));
    expect(typeof event.metadata.stalenessMs).toBe("number");
    h.cleanup();
  });

  it("the granted event never carries paths, prose, or free text", async () => {
    mockProof("empty");
    const h = makeHarness();

    await h.manager.recoverOrphanedExecutions();

    const event = findAudit(h.store, "task:orphan-wip-slot-released");
    expect(Object.keys(event.metadata).sort()).toEqual(["disposition", "outcome", "taskId"]);
    h.cleanup();
  });
});