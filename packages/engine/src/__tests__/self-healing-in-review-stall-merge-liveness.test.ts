/*
FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
The reported symptom is a LIVE clean-room AI merge - fresh merger agent-log rows and a live subprocess
under the merge's own worktree directory - carrying `status: "merging"` with an `updatedAt` older than
the stale-merge floor, and being classified `transient-merge-status-no-owner` because both owner inputs
the classifier could see (the in-process merge claim, the durable merge-queue row) are empty for the
whole merge body: the graph-owned dispatch claims the merge in volatile process memory and never
writes the durable queue row. Ten such observations then parked the card `paused` / `failed` at the
deadlock threshold, stranding every dependent card.

These fixtures drive the REAL `surfaceInReviewStalls` ladder (candidate signal -> isMergeLaneOwned
guard -> fenced observation writer -> deadlock park) so the claim under test is the ladder's own
behaviour, not the classifier unit seam alone:

  - a live merge (measured agent-log liveness, no claim, no queue row, `isMergePending` false or
    unanswered) produces ZERO stall observations across the full 10-cycle ladder and is never parked;
  - `isMergePending` true with a null claim and no queue row suppresses the signal (the pending leg);
  - the genuinely-dead shapes still signal and still park: merger activity older than the shared
    silence floor, an unreadable or absent agent-log read, and no liveness input at all.

The shared 45-minute floor is owned by core (`DEFAULT_MERGE_AGENT_LIVENESS_FLOOR_MS`); the drift pin
that the reclaim lane's floor stays aligned with it lives in merge-reclaim-policy.test.ts.
*/
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { SelfHealingManager } from "../self-healing.js";
import { applyStallObservationPatchFields } from "./_stall-observation-fence-fake.js";

interface AgentLogRow {
  timestamp: string;
  agent: string;
  lane?: string;
}

interface StallMergeFixture {
  store: TaskStore & EventEmitter;
  task: Task;
  agentLogCalls: Array<{ taskId: string; options: unknown }>;
}

/*
 FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052):
 The fake answers every seam `surfaceInReviewStalls` touches: settings, the review-lane list, the
 fenced observation writer (through the shared patch applier so `sourceMetadataPatch` semantics match
 the real store), the merge-queue peek, the workflow-IR epoch cache, and `getAgentLogs` - the reader
 the merger-liveness leg goes through. `getAgentLogs` records every call so the per-cycle read bound
 (only transient merge statuses, one read per pass) is assertable.
*/
function createStore(
  task: Task,
  settings: Record<string, unknown> = {},
  options: { agentLogRows?: AgentLogRow[]; agentLogThrows?: boolean; queue?: Array<{ taskId: string }> } = {},
): StallMergeFixture {
  const emitter = new EventEmitter() as TaskStore & EventEmitter;
  const auditEvents: Array<{ mutationType: string }> = [];
  const agentLogCalls: Array<{ taskId: string; options: unknown }> = [];

  (emitter as any).__auditEvents = auditEvents;
  (emitter as any).getSettings = vi.fn().mockResolvedValue({
    autoMerge: true,
    globalPause: false,
    enginePaused: false,
    taskStuckTimeoutMs: 60_000,
    ...settings,
  });
  (emitter as any).listTasks = vi.fn().mockImplementation(async () => [task]);
  (emitter as any).getTask = vi.fn().mockImplementation(async () => task);
  (emitter as any).logEntry = vi.fn().mockImplementation(async (_taskId: string, action: string) => {
    task.log = task.log ?? [];
    task.log.push({ timestamp: new Date(Date.now()).toISOString(), action });
  });
  (emitter as any).logEntryOnce = vi.fn().mockImplementation(async (_taskId: string, action: string) => {
    task.log = task.log ?? [];
    task.log.push({ timestamp: new Date(Date.now()).toISOString(), action });
  });
  (emitter as any).updateTask = vi.fn().mockImplementation(async (_taskId: string, updates: Partial<Task>) => {
    Object.assign(task, updates);
  });
  (emitter as any).updateTaskAtomic = vi.fn().mockImplementation(async (_taskId: string, updater: any) => {
    return (emitter as any).updateTask(task.id, await updater(task));
  });
  (emitter as any).applyInReviewStallObservationFenced = vi
    .fn()
    .mockImplementation(async (_taskId: string, compute: (current: Task) => any) => {
      const patch = compute(task);
      if (!patch) return { applied: false, reason: "refused" };
      await (emitter as any).logEntry(task.id, patch.logEntry.action);
      const { logEntry: _logEntry, ...fields } = patch;
      applyStallObservationPatchFields(task, fields);
      return { applied: true, task };
    });
  (emitter as any).recordRunAuditEvent = vi.fn().mockImplementation(async (event: any) => {
    auditEvents.push(event);
  });
  (emitter as any).moveTask = vi.fn().mockResolvedValue(undefined);
  (emitter as any).peekMergeQueue = vi.fn().mockResolvedValue(options.queue ?? []);
  (emitter as any).workflowDefinitionEpoch = vi.fn(() => 0);
  (emitter as any).workflowSelectionEpoch = vi.fn(() => 0);
  (emitter as any).getAgentLogs = vi.fn().mockImplementation(async (taskId: string, logOptions: unknown) => {
    agentLogCalls.push({ taskId, options: logOptions });
    if (options.agentLogThrows) throw new Error("agent-log store unavailable");
    return options.agentLogRows ?? [];
  });

  return { store: emitter, task, agentLogCalls };
}

function liveMergingTask(overrides: Record<string, unknown> = {}): Task {
  return {
    id: "FN-5110",
    column: "in-review",
    paused: false,
    userPaused: false,
    status: "merging",
    mergeRetries: 0,
    mergeDetails: {},
    worktree: "/tmp/FN-5110",
    branch: "fusion/fn-5110",
    updatedAt: "2026-01-01T00:00:00.000Z",
    steps: [{ name: "merge", status: "done" }],
    workflowStepResults: [],
    log: [],
    ...overrides,
  } as any satisfies Task;
}

function transientStallEntries(task: Task): string[] {
  return (task.log ?? [])
    .map((entry: { action: string }) => entry.action)
    .filter((action: string) => action.includes("In-review stall surfaced"));
}

const CYCLE_COUNT = 10;

async function runLadder(manager: SelfHealingManager): Promise<void> {
  for (let cycle = 0; cycle < CYCLE_COUNT; cycle += 1) {
    // Two minutes per cycle keeps every observation outside the previous cycle's
    // timeout window, so the fenced writer's identical-entry dedupe does not swallow
    // the ladder the way a same-instant re-run would.
    vi.setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 10 + cycle * 2, 0)));
    await manager.surfaceInReviewStalls();
  }
}

describe("RUFU-1052: in-review stall merge liveness", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a live clean-room merge (fresh merger log rows, no claim, no queue row) is never observed or parked across the full ladder", async () => {
    const NOW = Date.UTC(2026, 0, 1, 0, 10, 0);
    const freshRow: AgentLogRow = {
      timestamp: new Date(NOW - 60_000).toISOString(),
      agent: "merger",
      lane: "merger",
    };
    const fixture = createStore(liveMergingTask(), { taskStuckTimeoutMs: 60_000 }, {
      agentLogRows: [freshRow],
    });
    const manager = new SelfHealingManager(fixture.store, {
      rootDir: "/tmp/test-project",
      // The measured shape: the in-process claim is empty and the durable queue row was
      // never written, while `isMergePending` answers false for this card.
      getActiveMergeTaskId: () => null,
      isMergePending: async () => false,
    });

    await runLadder(manager);

    expect(transientStallEntries(fixture.task)).toHaveLength(0);
    expect((fixture.store as any).logEntry).not.toHaveBeenCalled();
    expect((fixture.store as any).updateTask).not.toHaveBeenCalled();
    expect(fixture.task.paused).toBe(false);
    expect(fixture.task.pausedReason).toBeUndefined();
    expect(fixture.task.status).toBe("merging");
    const disposeRows = ((fixture.store as any).__auditEvents as Array<{ mutationType: string }>).filter(
      (event) => event.mutationType === "task:in-review-stall-deadlock-disposed",
    );
    expect(disposeRows).toHaveLength(0);
    manager.stop();
  });

  it("a live merge with a null claim and no queue row is suppressed when isMergePending answers true", async () => {
    const NOW = Date.UTC(2026, 0, 1, 0, 10, 0);
    const freshRow: AgentLogRow = {
      timestamp: new Date(NOW - 60_000).toISOString(),
      agent: "merger",
    };
    const fixture = createStore(liveMergingTask(), { taskStuckTimeoutMs: 60_000 }, {
      agentLogRows: [freshRow],
    });
    const manager = new SelfHealingManager(fixture.store, {
      rootDir: "/tmp/test-project",
      getActiveMergeTaskId: () => null,
      isMergePending: async () => true,
    });

    await runLadder(manager);

    expect(transientStallEntries(fixture.task)).toHaveLength(0);
    expect(fixture.task.paused).toBe(false);
    expect(fixture.task.status).toBe("merging");
    manager.stop();
  });

  it("merger activity older than the shared silence floor still surfaces and parks at the threshold", async () => {
    const NOW = Date.UTC(2026, 0, 1, 0, 10, 0);
    // 50 minutes old: past the shared 45-minute floor the reclaim lane and the
    // classifier both consume.
    const staleRow: AgentLogRow = {
      timestamp: new Date(NOW - 50 * 60_000).toISOString(),
      agent: "merger",
      lane: "merger",
    };
    const fixture = createStore(liveMergingTask(), { taskStuckTimeoutMs: 60_000 }, {
      agentLogRows: [staleRow],
    });
    const manager = new SelfHealingManager(fixture.store, {
      rootDir: "/tmp/test-project",
      getActiveMergeTaskId: () => null,
      isMergePending: async () => false,
    });

    await runLadder(manager);

    const entries = transientStallEntries(fixture.task);
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.every((action) => action.includes("transient-merge-status-no-owner") || action.includes("merge-blocker"))).toBe(true);
    expect(fixture.task.paused).toBe(true);
    expect(fixture.task.pausedReason).toBe("in-review-stall-deadlock");
    expect(fixture.task.status).toBe("failed");
    manager.stop();
  });

  it("an unreadable agent-log read stays signal-producing (no liveness, never silence)", async () => {
    const fixture = createStore(liveMergingTask(), { taskStuckTimeoutMs: 60_000 }, {
      agentLogThrows: true,
    });
    const manager = new SelfHealingManager(fixture.store, {
      rootDir: "/tmp/test-project",
      getActiveMergeTaskId: () => null,
      isMergePending: async () => false,
    });

    await runLadder(manager);

    expect(transientStallEntries(fixture.task).length).toBeGreaterThan(0);
    expect(fixture.task.paused).toBe(true);
    expect(fixture.task.pausedReason).toBe("in-review-stall-deadlock");
    manager.stop();
  });

  it("no liveness input at all (no claim, no queue row, isMergePending unanswered) still surfaces", async () => {
    const fixture = createStore(liveMergingTask(), { taskStuckTimeoutMs: 60_000 }, {
      // getAgentLogs answers [] (unattributable) and isMergePending is not wired.
    });
    const manager = new SelfHealingManager(fixture.store, {
      rootDir: "/tmp/test-project",
      getActiveMergeTaskId: () => null,
    });

    await runLadder(manager);

    expect(transientStallEntries(fixture.task).length).toBeGreaterThan(0);
    expect(fixture.task.paused).toBe(true);
    expect(fixture.task.pausedReason).toBe("in-review-stall-deadlock");
    manager.stop();
  });

  it("reads the agent-log tail only for transient merge statuses (per-cycle read bound)", async () => {
    const fixture = createStore(liveMergingTask(), { taskStuckTimeoutMs: 60_000 }, {
      agentLogRows: [{ timestamp: new Date(Date.UTC(2026, 0, 1, 0, 9, 0)).toISOString(), agent: "merger", lane: "merger" }],
    });
    const manager = new SelfHealingManager(fixture.store, {
      rootDir: "/tmp/test-project",
      getActiveMergeTaskId: () => null,
      isMergePending: async () => false,
    });

    await manager.surfaceInReviewStalls();

    // Exactly one card-log read per pass for the one transient merge status card; the
    // read asks the shared lane reader's bounded window, never a whole-history read.
    const calls = fixture.agentLogCalls.filter((call) => call.taskId === "FN-5110");
    expect(calls.length).toBeLessThanOrEqual(1);
    expect(calls.every((call) => {
      const options = call.options as { limit?: number; excludeLane?: string };
      return typeof options?.limit === "number" && options.limit > 0 && options.limit <= 200 && options.excludeLane === "heartbeat";
    })).toBe(true);
    manager.stop();
  });
});