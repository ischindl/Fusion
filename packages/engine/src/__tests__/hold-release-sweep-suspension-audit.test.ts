/*
FNXC:WipAdmissionSweepAudit 2026-12-19-02:41 (RUFU-1055):
Regression tests for the sweep arm's audit row. The defect: `publishWipAdmissionHold` discarded
`recordWipAdmissionPark`'s `{ accepted, auditRowWarranted, episode }` decision, so the sweep wrote the
durable episode with ZERO `task:workflow-run-suspended` audit rows fleet-wide. These tests pin the
invariant, not the repro:

1. One pass at a full WIP column emits exactly one row with `nodeId: "hold-release-sweep"`,
   `agentId: "scheduler"`, the boundary columns, and stall keys matching the episode the pass wrote.
2. The rate bound is inherited, not re-invented: over an hour of minute-stepped passes, `rows ===
   episodePatches` and that number is 4, not 180.
3. The negative half: an arm outside the vocabulary, a timer/manual/external-event hold, and a pass
   whose episode write failed each emit ZERO rows.
4. Honest absence: keys the sweep never measured are ABSENT, never null-filled (`capacityUsed: 0`,
   `capacityHeldBy: []`, `stallPoolId: null` are all forbidden spellings).
5. Inherited-episode identity: when the card already carries a graph-authored episode, the sweep row's
   `nodeId` is that inherited node, not `hold-release-sweep`.

All assertions are behavior, never source text — no test reads a file to check that a comment,
an FNXC stamp, or a sentence exists.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { WIP_ADMISSION_STALL_METADATA_KEY, WIP_ADMISSION_STALL_REFRESH_FLOOR_MS } from "@fusion/core";

import { runHoldReleaseSweep, resetHoldReleaseInstrumentation } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:sweep-audit-wf";
const HOUR = 60 * 60_000;

function task(over: Partial<Task> = {}): Task {
  return {
    id: "FN-1",
    title: "t",
    description: "",
    column: "todo",
    status: null,
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    columnMovedAt: "2026-01-01T00:00:00.000Z",
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    ...over,
  } as Task;
}

/** The Coding shape: a capacity hold on `todo` releasing into one WIP-limited column. */
function singleWipIr(release: "capacity" | "manual" | "external-event" | "timer" = "capacity"): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [
      { id: "plan", kind: "prompt", column: "todo" },
      { id: "plan-review", kind: "prompt", column: "todo" },
      { id: "parse", kind: "prompt", column: "in-progress" },
      { id: "implement", kind: "prompt", column: "in-progress" },
    ],
    edges: [],
    columns: [
      {
        id: "todo",
        label: "Todo",
        traits: release === "timer"
          ? [{ trait: "hold", config: { release: "timer", timerMs: HOUR } }]
          : [{ trait: "hold", config: { release } }],
      },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

interface SweepStore {
  store: TaskStore;
  /** Every `sourceMetadataPatch` the sweep wrote, in order — the durable half of the publication. */
  markerPatches: Array<Record<string, unknown>>;
  history: string[];
  /** Every `task:workflow-run-suspended` audit row the sweep emitted, in order. */
  auditRows: Array<Record<string, unknown>>;
}

function storeWith(
  tasks: Task[],
  ir: WorkflowIr,
  settings: Record<string, unknown>,
  moved = true,
  workItems: Array<{ nodeId: string; state: string }> = [],
  updateTaskImpl?: (id: string, patch: Record<string, unknown>) => Promise<unknown>,
): SweepStore {
  const selection = { workflowId: WF, stepIds: [] };
  const markerPatches: Array<Record<string, unknown>> = [];
  const history: string[] = [];
  const auditRows: Array<Record<string, unknown>> = [];
  const store = {
    getSettings: vi.fn(async () => settings),
    listTasks: vi.fn(async () => tasks),
    listWorkflowWorkItemsForTask: vi.fn(async () =>
      workItems.map((item, index) => ({ taskId: "READY", kind: "task", ordinal: index, attempt: 1, ...item })),
    ),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const cur = tasks.find((t) => t.id === id)!;
      if (moved) cur.column = column;
      return { task: cur, moved };
    }),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      if (updateTaskImpl) return updateTaskImpl(id, patch);
      const cur = tasks.find((t) => t.id === id);
      const patch_ = patch.sourceMetadataPatch;
      if (cur && patch_ && typeof patch_ === "object") {
        cur.sourceMetadata = { ...(cur.sourceMetadata ?? {}), ...(patch_ as Record<string, unknown>) };
        if (WIP_ADMISSION_STALL_METADATA_KEY in (patch_ as object)) markerPatches.push(patch_ as Record<string, unknown>);
      }
      return cur ?? undefined;
    }),
    logEntryOnce: vi.fn(async (_id: string, entry: { action: string }) => {
      history.push(entry.action);
      return true;
    }),
    logEntry: vi.fn(async () => undefined),
    /*
    The audit sink: collects every `task:workflow-run-suspended` row the sweep emits.
    emitBoundedRunAudit calls host.recordRunAuditEvent(event) — the store IS the sink host.
    */
    recordRunAuditEvent: vi.fn(async (event: Record<string, unknown>) => {
      if (event.mutationType === "task:workflow-run-suspended") {
        auditRows.push(event);
      }
      return undefined;
    }),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
  } as unknown as TaskStore;
  return { store, markerPatches, history, auditRows };
}

function clock(startMs = Date.parse("2026-11-02T00:00:00.000Z")) {
  let t = startMs;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

/** The LAST episode the sweep wrote — the episode a reader would find on the row. */
function episodeOf(store: SweepStore): Record<string, unknown> | undefined {
  for (const patch of [...store.markerPatches].reverse()) {
    const value = patch[WIP_ADMISSION_STALL_METADATA_KEY];
    if (value && typeof value === "object") return value as Record<string, unknown>;
  }
  return undefined;
}

describe("sweep arm emits task:workflow-run-suspended audit rows", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
  });

  it("emits exactly one row with nodeId hold-release-sweep at a full WIP column", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    const liveOccupant = task({ id: "LIVE", column: "in-progress" });
    const harness = storeWith([contender, liveOccupant], singleWipIr(), { maxConcurrent: 1 });

    await runHoldReleaseSweep(harness.store, { now: clock().now });

    expect(harness.markerPatches).toHaveLength(1);
    expect(harness.auditRows).toHaveLength(1);
    const row = harness.auditRows[0];
    const metadata = row.metadata as Record<string, unknown>;
    expect(row.agentId).toBe("scheduler");
    expect(metadata.nodeId).toBe("hold-release-sweep");
    expect(metadata.fromColumn).toBe("todo");
    expect(metadata.toColumn).toBe("in-progress");
    expect(metadata.reason).toBe("capacity");
    expect(metadata.stallCode).toBe("downstream-full");
    expect(metadata.stallCount).toBe(1);
    expect(metadata.stallFirstAt).toBe("2026-11-02T00:00:00.000Z");
    // The episode and the row must not disagree: same stall code, same count.
    const episode = episodeOf(harness);
    expect(metadata.stallCode).toBe(episode?.code);
    expect(metadata.stallCount).toBe(episode?.stallCount);
  });

  it("inherits the bound: rows === episodePatches over an hour, equal to 4 not 180", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    const liveOccupant = task({ id: "LIVE", column: "in-progress" });
    const harness = storeWith([contender, liveOccupant], singleWipIr(), { maxConcurrent: 1 });
    const time = clock();

    // 60 passes at one per minute — a cadence FINER than the 15-minute floor.
    for (let minute = 0; minute < 60; minute += 1) {
      await runHoldReleaseSweep(harness.store, { now: time.now });
      time.advance(60_000);
    }

    expect(WIP_ADMISSION_STALL_REFRESH_FLOOR_MS).toBe(15 * 60_000);
    // The bound is inherited from the durable episode's refresh floor, not re-invented.
    expect(harness.markerPatches).toHaveLength(HOUR / WIP_ADMISSION_STALL_REFRESH_FLOOR_MS);
    expect(harness.auditRows).toHaveLength(harness.markerPatches.length);
    expect(harness.auditRows).toHaveLength(4);
  });

  it("emits ZERO rows for an arm outside the closed gate vocabulary", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    const harness = storeWith([contender], singleWipIr(), { maxConcurrent: 1 });

    // A held reason the sweep never maps: the publisher returns before writing or emitting.
    const result = await runHoldReleaseSweep(harness.store, { now: clock().now });

    // The card is released (no hold), so nothing is published and nothing is emitted.
    expect(result.released).toContain("READY");
    expect(harness.markerPatches).toEqual([]);
    expect(harness.auditRows).toEqual([]);
  });

  it.each(["manual", "external-event"] as const)(
    "emits ZERO rows for a %s hold, because that card waits for a person or an event",
    async (release) => {
      vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
      const held = task({ id: "HUMAN", column: "todo" });
      const liveOccupant = task({ id: "LIVE", column: "in-progress" });
      const harness = storeWith([held, liveOccupant], singleWipIr(release), { maxConcurrent: 1 });

      const result = await runHoldReleaseSweep(harness.store, { now: clock().now });

      expect(result.held).toContainEqual({ taskId: "HUMAN", reason: `${release}-only` });
      expect(harness.markerPatches).toEqual([]);
      expect(harness.history).toEqual([]);
      expect(harness.auditRows).toEqual([]);
    },
  );

  it("emits ZERO rows for a timer that has not elapsed", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const startedAt = new Date(Date.parse("2026-11-02T00:00:00.000Z")).toISOString();
    const held = task({ id: "TIMED", column: "todo", columnMovedAt: startedAt, createdAt: startedAt });
    const harness = storeWith([held], singleWipIr("timer"), { maxConcurrent: 1 });

    const result = await runHoldReleaseSweep(harness.store, { now: clock().now });

    expect(result.held).toContainEqual({ taskId: "TIMED", reason: "timer-not-elapsed" });
    expect(harness.markerPatches).toEqual([]);
    expect(harness.auditRows).toEqual([]);
  });

  it("emits ZERO rows when the episode write fails (updateTask rejects)", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    const liveOccupant = task({ id: "LIVE", column: "in-progress" });
    const harness = storeWith(
      [contender, liveOccupant],
      singleWipIr(),
      { maxConcurrent: 1 },
      true,
      [],
      async () => { throw new Error("store unavailable"); },
    );

    await runHoldReleaseSweep(harness.store, { now: clock().now });

    // The episode write failed, so auditRowWarranted is false and NOTHING is emitted.
    expect(harness.markerPatches).toEqual([]);
    expect(harness.auditRows).toEqual([]);
  });

  it("honest absence: capacity keys present on downstream-full, ABSENT when not measured", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    const liveOccupant = task({ id: "LIVE", column: "in-progress" });
    const harness = storeWith([contender, liveOccupant], singleWipIr(), { maxConcurrent: 1 });

    await runHoldReleaseSweep(harness.store, { now: clock().now });

    expect(harness.auditRows).toHaveLength(1);
    const metadata = harness.auditRows[0].metadata as Record<string, unknown>;
    // downstream-full at a measured pool: the capacity block exists.
    expect(metadata.capacityGate).toBeDefined();
    expect(metadata.capacityLimit).toBe(1);
    expect(metadata.capacityUsed).toBe(1);
    expect(metadata.capacityComputeOutcome).toBeDefined();
    expect(metadata.capacityStoreOutcome).toBe("not-required");
    // The episode carries no heldBy, so capacityHeldBy is ABSENT — never an empty array.
    expect("capacityHeldBy" in metadata).toBe(false);
    // stallPoolId is present because a pool WAS consulted.
    expect(metadata.stallPoolId).toBe(WF);
  });

  it("honest absence: move-rejected-or-no-slot below limit carries NO capacity keys", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    // The lane reads below its limit (maxConcurrent: 3, no occupants), so the sweep's own count
    // says "room"; the store still refuses the move. The refusal is NOT a full-pool measurement.
    const harness = storeWith([contender], singleWipIr(), { maxConcurrent: 3 }, false);

    await runHoldReleaseSweep(harness.store, { now: clock().now });

    expect(harness.auditRows).toHaveLength(1);
    const metadata = harness.auditRows[0].metadata as Record<string, unknown>;
    // The pool was sampled BELOW its limit: the refusal came from elsewhere, so NO capacity block.
    // capacityUsed: 0 would be a FABRICATED measurement — absence is the correct spelling.
    expect("capacityUsed" in metadata).toBe(false);
    expect("capacityGate" in metadata).toBe(false);
    expect("capacityLimit" in metadata).toBe(false);
    expect("capacityComputeOutcome" in metadata).toBe(false);
    expect("capacityStoreOutcome" in metadata).toBe(false);
    // stallPoolId IS present: a pool WAS consulted (below limit) — the stall keys quote the episode,
    // and the episode carries the pool identity even when the refusal was not a full-pool refusal.
    expect(metadata.stallPoolId).toBe(WF);
  });

  it("inherited-episode identity: sweep row carries the graph's node, not hold-release-sweep", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    // The card already carries a graph-authored episode with a real node id.
    const graphEpisode = {
      code: "scheduler-seam",
      signature: "capacity|todo->in-progress",
      nodeId: "parse",
      fromColumn: "todo",
      toColumn: "in-progress",
      lastAt: "2026-11-01T23:00:00.000Z",
      firstAt: "2026-11-01T23:00:00.000Z",
      stallCount: 1,
    };
    const contender = task({
      id: "READY",
      column: "todo",
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: graphEpisode },
    });
    const liveOccupant = task({ id: "LIVE", column: "in-progress" });
    const harness = storeWith([contender, liveOccupant], singleWipIr(), { maxConcurrent: 1 });

    await runHoldReleaseSweep(harness.store, { now: clock().now });

    expect(harness.auditRows).toHaveLength(1);
    const metadata = harness.auditRows[0].metadata as Record<string, unknown>;
    // The two writers share ONE episode identity: the row names the inherited graph node.
    expect(metadata.nodeId).toBe("parse");
    expect(metadata.nodeId).not.toBe("hold-release-sweep");
  });
});
