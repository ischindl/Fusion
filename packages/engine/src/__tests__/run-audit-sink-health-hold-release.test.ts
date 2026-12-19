import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { WIP_ADMISSION_STALL_METADATA_KEY } from "@fusion/core";
import { releaseHeldTaskByEvent, runHoldReleaseSweep, resetHoldReleaseInstrumentation } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

type Sink = undefined | (() => unknown);
const hostileSinks: [string, Sink][] = [
  ["absent", undefined],
  ["throws", () => { throw new Error("sink down"); }],
  ["rejects", () => Promise.reject(new Error("sink down"))],
  ["hangs", () => new Promise<void>(() => {})],
];

function task(overrides: Partial<Task>): Task {
  return {
    id: "FN-1", title: "held", description: "", column: "todo", status: null,
    dependencies: [], steps: [], currentStep: 0, log: [],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    /*
    FNXC:PlanPremises 2026-09-16-05:35:
    A card released into processing passes the plan-premise gate (RUFU-145/RUFU-246). This fixture
    store exposes no getTasksDir, so the gate reads task.prompt; without one the card fails closed
    as `unavailable` and never releases. A planned prompt that STATES no premises mirrors the
    PLANNED_PROMPT the fs-backed sibling fixtures write: vacuously satisfied, nothing to falsify.
    */
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    columnMovedAt: "2026-01-01T00:00:00.000Z", ...overrides,
  } as Task;
}

function workflow(release: "dependency" | "capacity" | "external-event"): WorkflowIr {
  return {
    version: "v2", id: "wf", nodes: [], edges: [], columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release } }] },
      { id: "in-progress", label: "In progress", traits: [{ trait: "wip" }] },
      // Deliberately omit complete so legacy `done` and workflow completion disagree.
      { id: "done", label: "Done", traits: [] },
    ],
  } as unknown as WorkflowIr;
}

function storeFor(tasks: Task[], ir: WorkflowIr, recordRunAuditEvent: Sink) {
  const byId = new Map(tasks.map((item) => [item.id, item]));
  return {
    getSettings: vi.fn(async () => ({})), listTasks: vi.fn(async () => tasks),
    getTask: vi.fn(async (id: string) => byId.get(id)),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "wf", stepIds: [] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    updateTask: vi.fn(async () => undefined),
    moveTaskIf: vi.fn(async () => ({ moved: true })),
    recordRunAuditEvent,
  } as unknown as TaskStore;
}

describe("hold-release run-audit sink health", () => {
  it.each(hostileSinks)("keeps the real dependency-parity sweep result unchanged when audit sink %s", async (_name, sink) => {
    const held = task({ id: "FN-1", dependencies: ["FN-2"] });
    const completedLegacyOnly = task({ id: "FN-2", column: "done" });
    const audit = sink ? vi.fn(sink) : undefined;
    const result = await runHoldReleaseSweep(storeFor([held, completedLegacyOnly], workflow("dependency"), audit), { now: () => 1 });
    expect(result.released).toEqual(["FN-1"]);
    if (audit) expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "merge:dependency-parity-diff", taskId: "FN-2",
      metadata: { depId: "FN-2", completeFlagResult: false, legacyResult: true, source: "hold-release.dependency" },
    }));
  });

  it.each(hostileSinks)("keeps event release observable results unchanged when audit sink %s", async (_name, sink) => {
    const held = task({});
    const audit = sink ? vi.fn(sink) : undefined;
    const result = await releaseHeldTaskByEvent(storeFor([held], workflow("external-event"), audit), held.id, "webhook");
    expect(result).toEqual({ released: true, toColumn: "in-progress" });
    if (audit) expect(audit).toHaveBeenCalledWith(expect.objectContaining({
      mutationType: "task:hold-release-event", taskId: "FN-1", agentId: "scheduler", runId: "hold-release:event:FN-1",
    }));
  });

  it("pre-observes a late fire-and-forget rejection", async () => {
    let reject!: (error: Error) => void;
    const late = new Promise<void>((_resolve, rejectPromise) => { reject = rejectPromise; });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const held = task({});
      await releaseHeldTaskByEvent(storeFor([held], workflow("external-event"), () => late), held.id, "webhook");
      reject(new Error("late sink failure"));
      await Promise.resolve();
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off("unhandledRejection", unhandled); }
  });
});

/*
FNXC:WipAdmissionSweepAudit 2026-12-19-03:20 (RUFU-1055):
The sweep arm's NEW emit site (inside publishWipAdmissionHold) goes through the FN-9175 bounded seam,
so telemetry must never become a lifecycle dependency of the sweep. These four hostile sinks run one
pass that PARKS a card (accepted wipAdmissionStall episode write) and assert the sweep's observable
results — released/held, the episode patch, and the History line — are byte-identical in all four.
*/
describe("sweep park episode sink health", () => {
  /** The Coding shape: a capacity hold on `todo` releasing into one WIP-limited column. */
  function sweepWorkflow(): WorkflowIr {
    return {
      version: "v2", id: "wf", nodes: [], edges: [],
      columns: [
        { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
        { id: "in-progress", label: "In progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
        { id: "done", label: "Done", traits: [{ trait: "complete" }] },
      ],
    } as unknown as WorkflowIr;
  }

  function parkStore(tasks: Task[], recordRunAuditEvent: Sink) {
    const byId = new Map(tasks.map((item) => [item.id, item]));
    const patches: Array<Record<string, unknown>> = [];
    const history: string[] = [];
    const store = {
      getSettings: vi.fn(async () => ({ maxConcurrent: 1 })),
      listTasks: vi.fn(async () => tasks),
      getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: "wf", stepIds: [] })),
      getWorkflowDefinition: vi.fn(async () => ({ ir: sweepWorkflow() })),
      getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
      moveTaskIf: vi.fn(async (id: string, column: string) => {
        const cur = byId.get(id)!;
        cur.column = column;
        return { task: cur, moved: true };
      }),
      updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
        const cur = byId.get(id);
        const p = patch.sourceMetadataPatch;
        if (cur && p && typeof p === "object") {
          cur.sourceMetadata = { ...(cur.sourceMetadata ?? {}), ...(p as Record<string, unknown>) };
          patches.push(p as Record<string, unknown>);
        }
        return cur;
      }),
      logEntryOnce: vi.fn(async (_id: string, entry: { action: string }) => {
        history.push(entry.action);
        return true;
      }),
      logEntry: vi.fn(async () => undefined),
      recordRunAuditEvent,
    } as unknown as TaskStore;
    return { store, patches, history };
  }

  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
  });

  it.each(hostileSinks)(
    "keeps the parked sweep result, episode patch and History line identical when audit sink %s",
    async (_name, sink) => {
      vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
      const contender = task({ id: "FN-1", column: "todo" });
      const liveOccupant = task({ id: "FN-2", column: "in-progress" });
      const audit = sink ? vi.fn(sink) : undefined;
      const { store, patches, history } = parkStore([contender, liveOccupant], audit);

      const result = await runHoldReleaseSweep(store, { now: () => Date.parse("2026-11-02T00:00:00.000Z") });

      // The sweep's own verdict is untouched by the sink.
      expect(result.released).toEqual([]);
      expect(result.held).toContainEqual({ taskId: "FN-1", reason: "downstream-full" });
      // The durable episode patch landed exactly once, with the stall the pass measured.
      expect(patches).toHaveLength(1);
      const episode = patches[0][WIP_ADMISSION_STALL_METADATA_KEY] as Record<string, unknown>;
      expect(episode.code).toBe("downstream-full");
      expect(episode.stallCount).toBe(1);
      // The History mirror landed exactly once.
      expect(history).toHaveLength(1);
      expect(history[0]).toContain("downstream-full");
      // A present sink is still invoked (the emit is attempted, then absorbed by the bounded seam).
      if (audit) {
        await vi.waitFor(() => {
          expect(audit).toHaveBeenCalledWith(expect.objectContaining({
            mutationType: "task:workflow-run-suspended", taskId: "FN-1", agentId: "scheduler",
          }));
        });
      }
    },
  );
});
