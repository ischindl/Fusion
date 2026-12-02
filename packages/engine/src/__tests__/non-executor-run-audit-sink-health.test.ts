import { beforeEach, describe, expect, it, vi } from "vitest";

const mergerAiAuditCapture = vi.hoisted(() => ({ fences: [] as Array<{ recordAudit?: (category: string, interaction: string, suppressedCount: number) => Promise<void> }> }));
const projectEngineAuditCapture = vi.hoisted(() => ({ promotionOptions: [] as Array<{ recordAudit?: (event: Record<string, unknown>) => Promise<void> }> }));

vi.mock("../merge/group-merge-coordinator.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/group-merge-coordinator.js")>();
  return {
    ...actual,
    promoteBranchGroup: vi.fn(async (options: { recordAudit?: (event: Record<string, unknown>) => Promise<void> }) => {
      projectEngineAuditCapture.promotionOptions.push(options);
      return { ok: true, reason: "captured" };
    }),
  };
});

vi.mock("../merge/merge-write-fence.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../merge/merge-write-fence.js")>();
  return {
    ...actual,
    createMergeWriteFence: (options: Parameters<typeof actual.createMergeWriteFence>[0]) => {
      mergerAiAuditCapture.fences.push(options);
      return actual.createMergeWriteFence(options);
    },
  };
});
import { createRunAuditor } from "../util/run-audit.js";
import { SelfHealingManager } from "../self-healing.js";
import { Scheduler } from "../scheduler.js";
import { ProjectEngine, emitMergeRequestShadowDequeueParityAudit } from "../project-engine.js";
import { MissionExecutionLoop } from "../missions/mission-execution-loop.js";
import { PrReconciler } from "../merge/pr-reconcile.js";
import { aiMergeTask } from "../merger.js";
import { recordBranchGroupPrSyncFailureAudit, runAiMerge } from "../merge/merger-ai.js";
import { createMergeAbortedError } from "../merge/merge-write-fence.js";
import { PluginRunner } from "../plugins/plugin-runner.js";
import { getWorkflowExtensionRegistry, workflowExtensionRegistryId, WORKFLOW_DRIFT_PARK_MESSAGE } from "@fusion/core";
import { RUN_AUDIT_EMIT_TIMEOUT_MS } from "../util/emit-bounded-run-audit.js";
import { filterResolvableAssignedTasks, resetWakeDeltaWithholdReportsForTests } from "../heartbeat-wake-signals.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, existsSync: vi.fn(() => true) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readFile: vi.fn(async () => "# Task\nBody") };
});

/**
 * FNXC:RunAudit 2026-08-20-05:12:
 * FN-9175 exercises lifecycle-owned audit entry points with hostile store sinks rather than only
 * inspecting imports. The matrix preserves the observable owner result while the shared seam
 * absorbs absent, throwing, rejecting, stalled, and late-settling telemetry dependencies.
 */
type SinkMode = "absent" | "throw" | "reject" | "pending" | "late-resolve" | "late-reject";

function sinkFor(mode: SinkMode) {
  let settle: (() => void) | undefined;
  let reject: ((error: Error) => void) | undefined;
  const recordRunAuditEvent = mode === "absent" ? undefined : vi.fn(() => {
    if (mode === "throw") throw new Error("sync audit failure");
    if (mode === "reject") return Promise.reject(new Error("rejected audit failure"));
    if (mode === "pending") return new Promise<void>(() => undefined);
    return new Promise<void>((resolve, rejectPromise) => {
      settle = resolve;
      reject = rejectPromise;
    });
  });
  return { mode, host: recordRunAuditEvent ? { recordRunAuditEvent } : {}, recordRunAuditEvent, settle: () => settle?.(), reject: () => reject?.(new Error("late audit failure")) };
}

async function settleBounded<T>(sink: ReturnType<typeof sinkFor>, run: () => Promise<T> | T): Promise<T> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  vi.useFakeTimers();
  try {
    const pending = Promise.resolve().then(run);
    // Lifecycle entry points cross several resolved store awaits before registering the bound.
    // Advance in bounded turns so the audit timer is observed regardless of that depth.
    for (let turn = 0; turn < 4; turn += 1) {
      await vi.advanceTimersByTimeAsync(RUN_AUDIT_EMIT_TIMEOUT_MS + 1);
    }
    const result = await pending;
    // FNXC:RunAudit 2026-08-20-05:22:
    // A timed-out audit promise may settle after its owning lifecycle branch returned. Exercise
    // both terminal paths here so every module proves the seam pre-observes late rejection.
    if (sink.mode === "late-resolve") sink.settle();
    if (sink.mode === "late-reject") sink.reject();
    await Promise.resolve();
    await Promise.resolve();
    expect(unhandled).toEqual([]);
    return result;
  } finally {
    process.off("unhandledRejection", onUnhandled);
    vi.useRealTimers();
  }
}

const hostileModes: SinkMode[] = ["absent", "throw", "reject", "pending", "late-resolve", "late-reject"];

describe("FN-9175 non-executor audit sink health", () => {
  describe("util/run-audit.ts createRunAuditor", () => {
    it.each(hostileModes)("keeps every domain auditor callable with a %s sink", async (mode) => {
      const sink = sinkFor(mode);
      const auditor = createRunAuditor(sink.host as any, { taskId: "FN-9175", agentId: "engine", runId: "run-9175", phase: "sink-health" });
      await settleBounded(sink, async () => {
        await Promise.all([
          auditor.git({ type: "git:commit", target: "HEAD", metadata: { revision: "a" } } as any),
          auditor.database({ type: "task:update", target: "FN-9175", metadata: { outcome: "ok" } } as any),
          auditor.filesystem({ type: "file:write", target: "x", metadata: {} } as any),
          auditor.sandbox({ type: "sandbox:run", target: "x", metadata: {} } as any),
        ]);
        return "domains-survived";
      }).then((result) => expect(result).toBe("domains-survived"));
    });

    it("preserves the domain payload", async () => {
      const recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
      const auditor = createRunAuditor({ recordRunAuditEvent } as any, { taskId: "FN-9175", agentId: "engine", runId: "run-9175", phase: "sink-health" });
      await auditor.database({ type: "task:update", target: "FN-9175", metadata: { outcome: "ok" } } as any);
      expect(recordRunAuditEvent).toHaveBeenCalledWith({ taskId: "FN-9175", agentId: "engine", runId: "run-9175", domain: "database", mutationType: "task:update", target: "FN-9175", metadata: { phase: "sink-health", outcome: "ok" } });
    });
  });

  describe("self-healing.ts recovery entry points", () => {
    it.each(hostileModes)("returns the reconciled count with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const store = { ...sink.host, reconcileStaleSymbolLocks: vi.fn().mockResolvedValue({ reconciled: ["task:FN-9175"] }),
        // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
        workflowDefinitionEpoch: vi.fn(() => 0),
      };
      const manager = new SelfHealingManager(store as any, { rootDir: "/tmp/fn-9175" });
      await expect(settleBounded(sink, () => manager.reconcileStaleSymbolLocks())).resolves.toBe(1);
      expect(store.reconcileStaleSymbolLocks).toHaveBeenCalledOnce();
      manager.stop();
    });


    it.each(hostileModes)("repairs an unproven review approval with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const task = {
        id: `FN-PROOF-${mode}`,
        title: "proofless approval",
        description: "",
        column: "in-review",
        status: null,
        paused: false,
        userPaused: false,
        dependencies: [],
        steps: [],
        updatedAt: "2026-09-01T00:00:00.000Z",
        workflowStepResults: [{
          workflowStepId: "code-review",
          workflowStepName: "Code Review",
          phase: "pre-merge",
          status: "passed",
          reviewKind: "code",
          verdict: "APPROVE",
        }],
      };
      const store = {
        ...sink.host,
        listTasks: vi.fn(async (query: { column?: string }) => query.column === task.column ? [task] : []),
        getTask: vi.fn(async () => task),
        getSettings: vi.fn(async () => ({ autoMerge: true })),
        updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => Object.assign(task, patch)),
        updateTaskAtomic: vi.fn(async (_id: string, updater: (current: typeof task) => Record<string, unknown> | null | undefined) => {
          const patch = await updater(task);
          if (patch) Object.assign(task, patch);
          return task;
        }),
        logEntry: vi.fn(async () => undefined),
        // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
        workflowDefinitionEpoch: vi.fn(() => 0),
      };
      const manager = new SelfHealingManager(store as any, { rootDir: "/tmp/fn-9175" });
      await expect(settleBounded(sink, () => manager.reconcileUnprovenReviewApprovals())).resolves.toBe(1);
      expect(task.workflowStepResults[0]).toMatchObject({ status: "failed" });
      expect(task.workflowStepResults[0]).not.toHaveProperty("verdict");
      manager.stop();
    });

    /*
    FNXC:RunAudit 2026-10-07-16:29 (RUFU-314 finding 2, FN-9175):
    BEHAVIORAL SINK HEALTH FOR THE DRIFTED-APPROVAL-HOLD SWEEP. Its repair is a lifecycle outcome — a
    card held by an approval pair whose evidence no longer exists must be released — while its audit
    row is telemetry, so a hostile sink may never change that outcome. BOTH reason codes the sweep now
    owns (`code-review-non-convergence`, `plan-review-replan-cap`) run the whole hostile matrix. This
    coverage is what the run-auditor wrapper could not prove at this call site: it forwarded to the
    same bounded seam, but a call site that goes through the wrapper can also silently emit NOTHING
    (no context → no-op auditor), so "the row landed with the documented payload" was not assertable
    here at all. On the named seam every non-absent mode must land exactly one closed-shape row.
    IR resolution is deliberately not what this file pins — the fixture's step list is empty, so the
    clear holds under both the resolved-IR and fail-safe branches (see the pg sweep test for those).
    */
    const driftedHoldCases = hostileModes.flatMap((mode, index) => ([{
      mode,
      reason: index % 2 === 0 ? "code-review-non-convergence" : "plan-review-replan-cap",
    }]));

    it.each(driftedHoldCases)("clears a drifted $reason hold with a $mode audit sink", async ({ mode, reason }) => {
      const sink = sinkFor(mode);
      const task: Record<string, unknown> = {
        id: `RUFU314-DRIFT-${mode}`,
        title: "drifted non-convergence hold",
        description: "",
        column: "in-review",
        status: "awaiting-approval",
        awaitingApprovalReason: reason,
        paused: false,
        userPaused: false,
        dependencies: [],
        steps: [],
        enabledWorkflowSteps: ["plan-review", "code-review"],
        // The drift itself: a pre-RUFU-297 non-user move wiped the step results under the hold.
        workflowStepResults: null,
        updatedAt: "2026-10-01T00:00:00.000Z",
      };
      const store = {
        ...sink.host,
        getTaskWorkflowSelection: vi.fn(() => undefined),
        listTasks: vi.fn(async () => [task]),
        // Hydrated rows are per-read copies, as in the real store: the sweep captures its `fresh`
        // row, clears it, and THEN builds the audit payload from that captured row. Handing
        // `getTask` and `updateTask` the same mutable object would let the fixture's own write
        // erase `status` before the emit read it, so the fixture — not the code — would disagree
        // with production (the pg sweep test pins `priorStatus` as the PRE-clear status).
        getTask: vi.fn(async () => ({ ...task })),
        updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => { Object.assign(task, patch); }),
        logEntry: vi.fn(async () => undefined),
        // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
        workflowDefinitionEpoch: vi.fn(() => 0),
      };
      const manager = new SelfHealingManager(store as any, { rootDir: "/tmp/rufu-314" });
      await expect(settleBounded(sink, () => manager.reconcileOrphanedNonConvergenceHolds())).resolves.toBe(1);
      // Identical repair in every sink mode: the pair is cleared IN PLACE — same lane, no pause mutation.
      expect(task.status).toBeNull();
      expect(task.awaitingApprovalReason).toBeNull();
      expect(task.column).toBe("in-review");
      expect(task.paused).toBe(false);
      expect(store.logEntry).toHaveBeenCalledOnce();
      if (sink.recordRunAuditEvent) {
        expect(sink.recordRunAuditEvent).toHaveBeenCalledOnce();
        const event = sink.recordRunAuditEvent.mock.calls[0][0] as Record<string, unknown>;
        const metadata = event.metadata as Record<string, unknown>;
        expect(event).toMatchObject({
          agentId: "self-healing",
          taskId: task.id,
          domain: "database",
          mutationType: "task:reconcile-orphaned-non-convergence-hold",
          target: task.id,
        });
        expect(String(event.runId)).toContain("reconcile-orphaned-non-convergence-holds");
        expect(metadata).toEqual({
          taskId: task.id,
          column: "in-review",
          priorStatus: "awaiting-approval",
          reasonCode: reason,
          outcome: "cleared",
        });
      }
      manager.stop();
    });

    /*
    FNXC:TerminalBranchConflictPark 2026-11-02-16:40 (RUFU-439):
    BEHAVIORAL SINK HEALTH FOR THE TERMINAL BRANCH-CONFLICT PARK SWEEP. Its repair is a lifecycle
    outcome — a card frozen in a terminal lane on a branch conflict git can no longer reproduce must
    have that alarm dismissed — while its audit row is telemetry, so an absent, throwing, rejecting,
    stalled, or late-settling sink may never change the clear, the log line, or the returned count.
    The sweep is also the FIRST automated writer allowed on a parked terminal row, so "the sink cannot
    make it move the card" is asserted here as well (`column` stays `done`).
    The git premise probe is stubbed to `dead` because this file pins the AUDIT dependency, not git
    semantics: real-git premise behaviour (ref present, worktree registered, prefix-similar decoys,
    unreadable repository) is pinned behaviorally against a real repository by
    self-healing-terminal-branch-conflict-park.pg.test.ts. Stubbing the probe here keeps the case
    deterministic — `settleBounded` runs on fake timers, on which a real `exec` subprocess never
    completes — and keeps the case fast, per the no-slow-tests rule.
    */
    it.each(hostileModes)("clears a stale terminal branch-conflict park with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const task: Record<string, unknown> = {
        id: `RUFU439-SINK-${mode.toUpperCase()}`,
        title: "stale terminal branch-conflict park",
        description: "",
        column: "done",
        status: "failed",
        error: "Task branch conflict: fusion/rufu439-sink is not safely reclaimable",
        paused: true,
        pausedReason: "branch-conflict-unrecoverable",
        pausedStartedAt: "2026-01-01T00:00:00.000Z",
        userPaused: false,
        branch: "fusion/rufu439-sink",
        dependencies: [],
        steps: [],
        updatedAt: "2026-11-01T00:00:00.000Z",
      };
      const store = {
        ...sink.host,
        listTasks: vi.fn(async (query: { column?: string }) => (query.column === "done" ? [task] : [])),
        // Per-read copies, as in the real store: the sweep captures `fresh` and builds its audit
        // payload from that capture, so `priorStatus` must be the PRE-clear status even though the
        // fixture's own write nulls `status` first.
        getTask: vi.fn(async () => ({ ...task })),
        updateTaskAtomic: vi.fn(async (_id: string, updater: (current: Record<string, unknown>) => Record<string, unknown> | null) => {
          const patch = await updater(task);
          if (patch) Object.assign(task, patch);
          return task;
        }),
        logEntry: vi.fn(async () => undefined),
        // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
        workflowDefinitionEpoch: vi.fn(() => 0),
      };
      const manager = new SelfHealingManager(store as never, { rootDir: "/tmp/rufu-439" });
      (manager as unknown as { probeBranchConflictPremise: () => Promise<"dead"> }).probeBranchConflictPremise = async () => "dead";

      await expect(settleBounded(sink, () => manager.reconcileTerminalBranchConflictParks())).resolves.toBe(1);

      // Identical disposition in every sink mode, and it is an IN-PLACE clear.
      expect(task.paused).toBe(false);
      expect(task.pausedReason).toBeNull();
      expect(task.status).toBeNull();
      expect(task.error).toBeNull();
      expect(task.column).toBe("done");
      expect(store.logEntry).toHaveBeenCalledOnce();
      if (sink.recordRunAuditEvent) {
        expect(sink.recordRunAuditEvent).toHaveBeenCalledOnce();
        const event = sink.recordRunAuditEvent.mock.calls[0][0] as Record<string, unknown>;
        expect(event).toMatchObject({
          agentId: "self-healing",
          taskId: task.id,
          domain: "database",
          mutationType: "task:reconcile-terminal-branch-conflict-park",
          target: task.id,
        });
        expect(String(event.runId)).toContain("reconcile-terminal-branch-conflict-parks");
        // The documented closed set exactly — no auditor envelope, no branch name, no park sentence.
        expect(event.metadata).toEqual({
          taskId: task.id,
          column: "done",
          priorStatus: "failed",
          outcome: "stale-park-cleared",
        });
      }
      manager.stop();
    });

    /*
    FNXC:WorkflowDriftPark 2026-11-29-20:20 (RUFU-1252):
    BEHAVIORAL SINK HEALTH FOR THE WORKFLOW DRIFT PARK SWEEP. Its repair is a lifecycle outcome — a card
    the engine itself parked for a workflow-definition change, on a pin the run re-authored after the
    clear, is undischargeable by its own named door — while its audit row is telemetry, so an absent,
    throwing, rejecting, stalled, or late-settling sink may never change the clear, the History line, or
    the returned count. The lifecycle half is asserted alongside it: the clear is IN PLACE, so `column`
    stays `in-review` and no verdict, step, or checkout field moves whatever the sink does.

    The workflow read is a two-node graph whose pinned `merge` node is absent, because this file pins the
    AUDIT dependency and not graph semantics; the drifted/undrifted classification is pinned behaviorally
    against two real IRs by self-healing-workflow-drift-park.test.ts.
    */
    it.each(hostileModes)("clears a workflow drift park with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const ir = {
        version: "v2",
        name: "sink-health",
        columns: [
          { id: "in-progress", name: "WIP", traits: [{ trait: "wip" }] },
          { id: "in-review", name: "Review", traits: [{ trait: "human-review" }] },
          { id: "done", name: "Done", traits: [{ trait: "complete" }] },
        ],
        nodes: [
          { id: "start", kind: "start", column: "in-progress" },
          { id: "code-review", kind: "prompt", column: "in-review" },
          { id: "end", kind: "end", column: "done" },
        ],
        edges: [
          { from: "start", to: "code-review", condition: "success" },
          { from: "code-review", to: "end", condition: "success" },
        ],
      };
      const task: Record<string, unknown> = {
        id: `RUFU1252-SINK-${mode.toUpperCase()}`,
        title: "drift-parked card",
        description: "",
        column: "in-review",
        status: "failed",
        error: WORKFLOW_DRIFT_PARK_MESSAGE,
        workflowIrPin: "b77735ca:127390",
        workflowIrPinNodeId: "merge",
        workflowIrPinColumnId: "",
        branch: "fusion/rufu1252-sink",
        worktree: "/tmp/fusion-rufu1252-sink",
        paused: false,
        userPaused: false,
        autoMerge: true,
        dependencies: [],
        steps: [],
        sourceMetadata: {},
        updatedAt: "2026-11-01T00:00:00.000Z",
      };
      const store = {
        ...sink.host,
        getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false, autoMerge: true })),
        listTasks: vi.fn(async () => [task]),
        getTask: vi.fn(async () => ({ ...task })),
        listWorkflowDefinitions: vi.fn(async () => []),
        getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "custom-sink-wf", stepIds: [] })),
        getWorkflowDefinition: vi.fn(async () => ({ id: "custom-sink-wf", ir })),
        updateTaskAtomic: vi.fn(async (_id: string, updater: (current: Record<string, unknown>) => Record<string, unknown> | null) => {
          const patch = await updater(task);
          if (patch) {
            const { sourceMetadataPatch, ...rest } = patch as { sourceMetadataPatch?: Record<string, unknown> };
            Object.assign(task, rest);
            if (sourceMetadataPatch) task.sourceMetadata = { ...(task.sourceMetadata as object), ...sourceMetadataPatch };
          }
          return task;
        }),
        logEntry: vi.fn(async () => undefined),
        // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
        workflowDefinitionEpoch: vi.fn(() => 0),
      };
      const manager = new SelfHealingManager(store as never, { rootDir: "/tmp/rufu-1252" });

      await expect(settleBounded(sink, () => manager.reconcileWorkflowDriftParks())).resolves.toBe(1);

      // Identical disposition in every sink mode, and it is an IN-PLACE clear of a proven-stale pin.
      expect(task.status).toBeNull();
      expect(task.error).toBeNull();
      expect(task.workflowIrPin).toBeNull();
      expect(task.workflowIrPinNodeId).toBeNull();
      expect(task.workflowIrPinColumnId).toBeNull();
      expect(task.column).toBe("in-review");
      expect(task.worktree).toBe("/tmp/fusion-rufu1252-sink");
      expect(store.logEntry).toHaveBeenCalledOnce();
      if (sink.recordRunAuditEvent) {
        expect(sink.recordRunAuditEvent).toHaveBeenCalledOnce();
        const event = sink.recordRunAuditEvent.mock.calls[0][0] as Record<string, unknown>;
        expect(event).toMatchObject({
          agentId: "self-healing",
          taskId: task.id,
          domain: "database",
          mutationType: "task:reconcile-workflow-drift-park",
          target: task.id,
        });
        expect(String(event.runId)).toContain("reconcile-workflow-drift-parks");
        // The documented closed set exactly — no auditor envelope, no pin hash, no node id, no sentence.
        expect(event.metadata).toEqual({
          taskId: task.id,
          column: "in-review",
          pinClass: "stale",
          outcome: "stale-pin-and-badge-cleared",
          clearCount: 1,
        });
      }
      manager.stop();
    });

    it.each(hostileModes)("reclaims a wedged active merge with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const task = { id: "FN-WEDGE", title: "wedged", description: "", column: "in-review", status: "reviewing", paused: false, dependencies: [], steps: [], updatedAt: "2026-01-01T00:00:00.000Z" };
      const store = {
        ...sink.host,
        getSettings: vi.fn().mockResolvedValue({ globalPause: false, enginePaused: false, autoMerge: true, taskStuckTimeoutMs: 1 }),
        getTask: vi.fn().mockResolvedValue(task),
        updateTask: vi.fn().mockResolvedValue(undefined),
        logEntry: vi.fn().mockResolvedValue(undefined),
        getAgentLogs: vi.fn().mockResolvedValue([]),
        parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]),
        // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): batchWorkflowIrCache() reads store.workflowDefinitionEpoch() unguarded, so a fake without it dies inside the sweep's own catch (docs/testing.md).
        workflowDefinitionEpoch: vi.fn(() => 0),
      };
      const manager = new SelfHealingManager(store as any, {
        rootDir: "/tmp/fn-9175",
        getActiveMergeTaskId: () => task.id,
        getActiveMergeStartedAtMs: () => Date.now() - 1_000,
        abortActiveMerge: vi.fn(() => true),
        clearMergeActive: vi.fn(),
      });
      await expect(settleBounded(sink, () => manager.recoverWedgedActiveMerge())).resolves.toBe(1);
      expect(store.updateTask).toHaveBeenCalledWith(task.id, { status: null, error: null });
      expect(store.logEntry).toHaveBeenCalledOnce();
      manager.stop();
    });
  });

  describe("self-healing.ts unreported post-merge gate sweep", () => {
    /*
    FNXC:PostMergeRecovery 2026-12-02-02:15 (RUFU-465 Step 4):
    FN-9175's matrix for the report-only sweep. A card admitted here is admitted BECAUSE no acting owner will
    touch it, so the pass runs unconditionally at every engine start and maintenance tick — a sink that stalls
    would otherwise stall the whole maintenance batch, and a sink that rejects would surface as a sweep
    failure the card cannot repair. The assertion is the sweep's own contract: one row reported, and no
    task-row write under any hostile sink.

    FNXC:PostMergeRecovery 2026-12-02-11:20 (RUFU-465 code-review P1, fixture owns the widened rule):
    The card is LANDED and its gate holds NO ROW. An earlier shape of this fixture carried a `failed`/`REVISE`
    row, which the sweep used to report; the finding set is now narrowed to the two states no other lane
    answers (`missing`, `pending`), so this fixture states the surviving subject instead of the retired one.
    A `REVISE` row here would now prove only that the sink matrix had gone vacuous.
    */
    const gateTask = () => ({
      id: "RUFU-465", description: "x", column: "in-review", status: "failed",
      branch: "fusion/rufu-465", dependencies: [], steps: [], currentStep: 0, log: [],
      mergeDetails: { mergeConfirmed: true, commitSha: "abc1234", baseBranch: "main", mergedAt: new Date(Date.now() - 3 * 60 * 60_000).toISOString() },
      enabledWorkflowSteps: ["post-merge-verification"],
      // The wedge this sweep exists to see: the required post-merge gate wrote nothing at all.
      workflowStepResults: [],
      createdAt: "2026-01-01T00:00:00Z", updatedAt: new Date().toISOString(),
    });

    it.each(hostileModes)("reports exactly one wedge with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const task = gateTask();
      const updateTask = vi.fn(async () => task);
      const store = {
        ...sink.host,
        listTasks: vi.fn(async () => [task]),
        getTask: vi.fn(async () => task),
        getSettings: vi.fn(async () => ({ globalPause: false, enginePaused: false })),
        updateTask,
        listWorkflowWorkItemsForTask: vi.fn(async () => []),
        getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "builtin:coding", stepIds: ["post-merge-verification"] })),
        getWorkflowDefinition: vi.fn(async () => ({
          ir: {
            nodes: [
              { id: "code-review", type: "prompt", column: "in-review" },
              { id: "merge", type: "merge", column: "in-review" },
              { id: "post-merge-verification", type: "prompt", column: "in-review" },
            ],
            edges: [{ from: "merge", to: "post-merge-verification" }],
          },
        })),
        /*
        FNXC:WorkflowIrEpoch 2026-12-02-04:35 (RUFU-465 Step 7, merge-fixture store surface):
        Same seam the sibling merge case above already carries: `batchWorkflowIrCache()` calls
        `store.workflowDefinitionEpoch()` EAGERLY, so without it the sweep dies inside its own catch and this
        matrix would report a hostile sink as the cause of a missing row. The count this sweep claims is derived
        over the resolved IR, so the read must be answerable rather than swallowed.
        */
        workflowDefinitionEpoch: vi.fn(() => 0),
        workflowSelectionEpoch: vi.fn(() => 0),
        on: vi.fn(), off: vi.fn(),
      };
      const manager = new SelfHealingManager(store as never, { rootDir: "/tmp/fn-9175" });
      await expect(settleBounded(sink, () => manager.reconcileUnreportedPostMergeGates())).resolves.toBe(1);
      expect(updateTask).not.toHaveBeenCalled();
      manager.stop();
    });
  });

  describe("scheduler.ts dispatch entry point", () => {
    it.each(hostileModes)("completes the owning-node handoff with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const task = {
        id: "FN-9175", description: "x", column: "todo", workflowStepResults: [{ workflowStepId: "plan-review", workflowStepName: "Plan Review", status: "passed", source: "node", phase: "pre-merge" }], dependencies: [], steps: [], currentStep: 0, log: [], createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", nodeId: "node-task", checkedOutBy: "agent-owner", checkoutNodeId: "node-owner",
      };
      const store = {
        ...sink.host, listTasks: vi.fn().mockResolvedValue([task]), getSettings: vi.fn().mockResolvedValue({ maxConcurrent: 1, maxWorktrees: 1, owningNodeHandoffPolicy: "block", unavailableNodePolicy: "block" }), getTask: vi.fn().mockResolvedValue(task), updateSettings: vi.fn().mockResolvedValue(undefined), updateTask: vi.fn().mockResolvedValue(undefined), moveTask: vi.fn().mockResolvedValue(undefined), parseFileScopeFromPrompt: vi.fn().mockResolvedValue([]), logEntry: vi.fn().mockResolvedValue(undefined), getRootDir: vi.fn(() => "/tmp/fn-9175"), getTasksDir: vi.fn(() => "/tmp/fn-9175/.fusion/tasks"), on: vi.fn(), off: vi.fn(),
      };
      const scheduler = new Scheduler(store as any, { nodeHealthMonitor: { getNodeHealth: vi.fn(() => "offline") } as any });
      (scheduler as any).running = true;
      await expect(settleBounded(sink, () => scheduler.schedule())).resolves.toBeUndefined();
      // The real scheduler branch returned after its post-audit dispatch bookkeeping.
      scheduler.stop();
    });
  });

  describe("project-engine.ts shadow dequeue audit", () => {
    it.each(hostileModes)("keeps shadow dequeue synchronous for %s", async (mode) => {
      const sink = sinkFor(mode);
      await expect(settleBounded(sink, () => {
        expect(() => emitMergeRequestShadowDequeueParityAudit(sink.host, "FN-9175", null)).not.toThrow();
      })).resolves.toBeUndefined();
    });
  });

  describe("merge/pr-reconcile.ts poller entry point", () => {
    it.each(hostileModes)("returns the unchanged reconcile outcome with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const entity = { id: "PR-9175", sourceType: "task", sourceId: "FN-9175", repo: "fusion/test", prNumber: 9175, state: "open", unverified: false };
      const reconciler = new PrReconciler({
        store: { ...sink.host, listActivePrEntities: vi.fn().mockResolvedValue([entity]) } as any,
        ops: { probe: vi.fn().mockResolvedValue({ changed: true }), fetchPrState: vi.fn().mockRejectedValue(new Error("GitHub unavailable")) },
      });
      await expect(settleBounded(sink, () => reconciler.reconcileRepoOnce(entity.repo))).resolves.toEqual([]);
      reconciler.stopAll();
    });
  });

  describe("missions/mission-execution-loop.ts validator reaper", () => {
    it.each(hostileModes)("retains reapedCount with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const missionStore = {
        listStaleRunningValidatorRuns: vi.fn().mockResolvedValue([{ id: "VR-9175", featureId: "F-9175", milestoneId: "MS-9175", triggerType: "manual", startedAt: new Date().toISOString() }]),
        reapValidatorRun: vi.fn().mockResolvedValue({ id: "VR-9175", featureId: "F-9175", milestoneId: "MS-9175", triggerType: "manual" }),
        getMilestone: vi.fn().mockResolvedValue({ missionId: "M-9175" }),
        getMission: vi.fn().mockResolvedValue({ id: "M-9175" }),
      };
      const loop = new MissionExecutionLoop({ taskStore: sink.host as any, missionStore: missionStore as any, rootDir: "/tmp/fn-9175" });
      await expect(settleBounded(sink, () => loop.reapStaleValidatorRuns(1))).resolves.toEqual({ reapedCount: 1 });
    });
  });

  describe("project-engine.ts promotion audit closure", () => {
    it.each(hostileModes)("keeps the public promotion callback resolving for a %s sink", async (mode) => {
      projectEngineAuditCapture.promotionOptions.length = 0;
      const sink = sinkFor(mode);
      const engine = new ProjectEngine({ projectId: `audit-${mode}`, workingDirectory: "/tmp/fn-9175", isolationMode: "in-process", maxConcurrent: 1, maxWorktrees: 1 } as any, { on: vi.fn(), off: vi.fn() } as any, { skipNotifier: true });
      // The runtime normally owns this field after start; this narrow injected store lets the
      // public promotion method reach the callback it hands to the coordinator.
      (engine as any).runtime = { getTaskStore: () => ({ ...sink.host, getSettings: vi.fn().mockResolvedValue({}) }) };
      await expect(engine.promoteBranchGroup("BG-9175")).resolves.toMatchObject({ ok: true });
      const recordAudit = projectEngineAuditCapture.promotionOptions.at(-1)?.recordAudit;
      expect(recordAudit).toBeTypeOf("function");
      await expect(settleBounded(sink, () => recordAudit!({ domain: "git", mutationType: "branch-group:promotion", target: "BG-9175", metadata: {} }))).resolves.toBeUndefined();
    });
  });

  describe("merge/merger-ai.ts fenced audit closure", () => {
    it.each(hostileModes)("returns a resolving fence audit promise with a %s sink", async (mode) => {
      mergerAiAuditCapture.fences.length = 0;
      const sink = sinkFor(mode);
      /* FNXC:RequiredPreMergeSteps 2026-08-23-00:40: this fixture must REACH runAiMerge's generation
         fence (see the note below), so it must clear the merge door first. An unspecified optional-step
         list makes the door refuse on the workflow's default-on Plan/Code Review groups before any
         fence is constructed, leaving `fences` empty and `recordAudit` undefined. */
      const task = { id: "FN-9175", title: "merge", description: "", column: "in-review", branch: "missing-fn-9175", baseCommitSha: "a".repeat(40), enabledWorkflowSteps: [], steps: [{ name: "Ship", status: "done" }], currentStep: 1, workflowStepResults: [], dependencies: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      const store = { getTask: vi.fn().mockResolvedValue(task), getSettings: vi.fn().mockResolvedValue({ integrationBranch: "main" }), getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined), getStaleReviewCallbackWaiverReceipts: vi.fn().mockResolvedValue([]), getProjectId: vi.fn(() => "audit-sink-health"), updateTask: vi.fn().mockResolvedValue(undefined), logEntry: vi.fn().mockResolvedValue(undefined), appendAgentLog: vi.fn().mockResolvedValue(undefined) };
      // The missing branch is intentional: runAiMerge constructs its real generation fence before
      // git rejects the branch, allowing this test to exercise the closure the production path gave it.
      /*
      FNXC:RunAudit 2026-10-19-00:01:
      Discover the production fence with telemetry absent, then attach the hostile sink before
      invoking its callback. Setup's unrelated git auditing must not pay real two-second waits;
      hostile fence emissions remain exercised below under the shared fake-clock harness.
      */
      const mergeError = await runAiMerge(store as any, process.cwd(), task.id).then(() => "resolved", (error) => String(error));
      expect(mergeError).not.toBe("resolved");
      Object.assign(store, sink.host);
      const recordAudit = mergerAiAuditCapture.fences.at(-1)?.recordAudit;
      expect(recordAudit).toBeTypeOf("function");
      await expect(settleBounded(sink, () => recordAudit!("orphan", "suppressed", 1))).resolves.toBeUndefined();
      if (sink.recordRunAuditEvent) {
        expect(sink.recordRunAuditEvent).toHaveBeenCalledWith(expect.objectContaining({
          mutationType: "merge:orphan-write-fenced",
          metadata: { taskId: task.id, category: "orphan", interaction: "suppressed", suppressedCount: 1 },
        }));
      }
    });

    it("rethrows an aborted PR sync before its production audit helper writes", () => {
      const recordRunAuditEvent = vi.fn();
      const abort = createMergeAbortedError("FN-9175");
      expect(() => recordBranchGroupPrSyncFailureAudit({ recordRunAuditEvent }, "FN-9175", "BG-9175", abort)).toThrow(abort);
      expect(recordRunAuditEvent).not.toHaveBeenCalled();
    });
  });

  describe("merger.ts finalized-task branch", () => {
    it.each(hostileModes)("returns the finalization outcome with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const task = { id: "FN-9175", title: "done", description: "", column: "done", steps: [], dependencies: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      const store = { ...sink.host, getTask: vi.fn().mockResolvedValue(task), getSettings: vi.fn().mockResolvedValue({}), getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
        // FNXC:MergeFixtureStoreSurface 2026-11-28-13:50 (RUFU-919): the merge door reads the waiver receipts and the project id unguarded (merger-ai.ts assertMergeGateStillOpen), so a fake without them throws inside the merge (docs/testing.md).
        getStaleReviewCallbackWaiverReceipts: vi.fn(async () => []),
        getProjectId: vi.fn(() => "test-project"),
      };
      await expect(settleBounded(sink, () => aiMergeTask(store as any, "/tmp/fn-9175", task.id))).resolves.toMatchObject({ reason: "already-finalized", noOp: true });
      expect(store.getTask).toHaveBeenCalledWith(task.id);
    });
  });

  describe("plugins/plugin-runner.ts forced workflow-extension degradation", () => {
    it.each(hostileModes)("returns degraded extensions with a %s audit sink", async (mode) => {
      const sink = sinkFor(mode);
      const pluginId = `sink-health-${mode}`;
      const extensionId = "move-policy";
      const registryId = workflowExtensionRegistryId(pluginId, extensionId);
      const loader = { getPluginWorkflowExtensions: vi.fn(() => [{ pluginId, extension: { extensionId, name: "Move policy", kind: "move-policy", schemaVersion: 1, fallback: "degradeToDefault" } }]) };
      const runner = new PluginRunner({ pluginLoader: loader, pluginStore: {} as any, taskStore: sink.host as any, rootDir: "/tmp/fn-9175" });
      runner.syncPluginWorkflowExtensions();
      try {
        await expect(settleBounded(sink, () => runner.disablePluginWorkflowExtensions(pluginId, { force: true }))).resolves.toEqual({ degraded: [registryId], dependents: [] });
      } finally {
        getWorkflowExtensionRegistry().unregister(registryId);
      }
    });
  });

  /*
  FNXC:WakeDeltaPhantomIds 2026-11-05-07:18 (RUFU-455):
  The wake-delta withhold reports itself through `emitBoundedRunAudit`, and the emission is
  fire-and-forget on a heartbeat cadence. That placement makes telemetry a potential gate on whether an
  agent gets woken at all, so this lane belongs in the canonical FN-9175 matrix rather than only in its
  own feature suite: the guard must withhold the same rows whether the audit sink is absent, throwing,
  rejecting, stalled, or settles late in either direction. `late-reject` is the case this file exists for
  — a rejected audit promise nobody awaits is an unhandled rejection, and `settleBounded` fails on one.
  */
  describe("heartbeat-wake-signals.ts assignment withhold", () => {
    const assigned = [
      { id: "FN-9175", column: "todo", assignedAgentId: "agent-9175" },
      { id: "FN-9176", column: "todo", assignedAgentId: "agent-9176" },
    ];

    /*
    FNXC:WakeDeltaPhantomIds 2026-11-05-23:20 (RUFU-455):
    The lane's report is bounded to one emission per (agentId, taskId, outcome) per process, and this matrix
    re-uses one phantom across every sink mode. Without a fresh episode register only the first mode would
    ever reach its sink and `late-reject` — the case this file exists for — would pass having exercised
    nothing. The register is reset per case and the sink call is asserted, so a suppressed emission fails
    loudly instead of quietly narrowing the matrix.
    */
    beforeEach(() => resetWakeDeltaWithholdReportsForTests());

    it.each(hostileModes)("withholds the unresolvable id identically with a %s sink", async (mode) => {
      const sink = sinkFor(mode);
      const taskStore = {
        ...sink.host,
        // Only the first id resolves; the second is the phantom the guard exists to withhold.
        getTaskPresence: vi.fn(async () => [{ id: "FN-9175", deletedAt: null }]),
      };
      const published = await settleBounded(sink, () => filterResolvableAssignedTasks(taskStore as any, "agent-9175", assigned as any));
      expect(published.map((task) => task.id)).toEqual(["FN-9175"]);
      expect(taskStore.getTaskPresence).toHaveBeenCalledOnce();
      if (mode !== "absent") expect(sink.recordRunAuditEvent).toHaveBeenCalledOnce();
    });
  });
});
