/*
FNXC:WipAdmissionPark 2026-12-19-18:54 (RUFU-1131):
The RUFU-625 measured sequence ended with the card parked by its OWN withheld crossing: the scheduler seam
refused `todo -> in-progress` (gate `scheduler-seam`), wrote `sourceMetadata.wipAdmissionStall =
{code: "scheduler-seam", stallCount: 1}`, and from that marker on nobody re-attempted the crossing — the
only rescue was a human drag, the single lever the product forbids itself from needing. This file asserts
the re-attempt, which no prior suite made observable for THIS shape:

1. A card carrying exactly the measured episode (`code: "scheduler-seam"`, `stallCount: 1`, boundary
   `todo -> in-progress`) is re-attempted by a later `runHoldReleaseSweep` pass in the first pass a slot
   frees. `stallCount: 1` with no later attempt is therefore unrepresentable for this shape: the episode
   is the state record of the wait, never a gate that decides it. The skip RUFU-558 added for the one
   refusal class with no cheap live re-check (`move-rejected-or-no-slot`) cannot swallow this card —
   the sweep's own held reason while the lane is full is `downstream-full`, which re-derives from the
   in-memory lane sample every pass for free.
2. While no slot is free the card stays withheld and the episode stays on the card as the state record —
   the negative control that keeps (1) from being an over-admission licence.

The release sweep remains the only mover: the harness exposes no other move surface, and the single
recorded `moveTaskIf` call is the crossing itself. Clearing the episode on the real column change is the
core move seam's contract (moves.ts), not this harness's business, so the fake move does not simulate it.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { WIP_ADMISSION_STALL_METADATA_KEY } from "@fusion/core";

import { runHoldReleaseSweep, resetHoldReleaseInstrumentation } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:rufu-1131-pool";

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

function singleWipIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [],
    edges: [],
    columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

/**
 * The measured RUFU-625 episode shape: the crossing was refused at the scheduler seam with
 * `stallCount: 1` and no later attempt was ever recorded against it.
 */
function schedulerSeamEpisode(nowIso: string): Record<string, unknown> {
  return {
    code: "scheduler-seam",
    signature: "capacity|todo->in-progress",
    nodeId: "steps",
    fromColumn: "todo",
    toColumn: "in-progress",
    firstAt: nowIso,
    lastAt: nowIso,
    stallCount: 1,
  };
}

interface Harness {
  store: TaskStore;
  tasks: Task[];
  moveCalls: Array<[string, string]>;
}

function storeWith(tasks: Task[], settings: Record<string, unknown>): Harness {
  const moveCalls: Array<[string, string]> = [];
  const ir = singleWipIr();
  const store = {
    getSettings: vi.fn(async () => settings),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      moveCalls.push([id, column]);
      const cur = tasks.find((t) => t.id === id)!;
      cur.column = column;
      return { task: cur, moved: true };
    }),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
      const cur = tasks.find((t) => t.id === id);
      if (!cur) return undefined;
      const metaPatch = patch.sourceMetadataPatch as Record<string, unknown> | undefined;
      if (metaPatch) {
        cur.sourceMetadata = { ...(cur.sourceMetadata ?? {}) };
        for (const [key, value] of Object.entries(metaPatch)) {
          if (value === null || value === undefined) delete cur.sourceMetadata[key];
          else cur.sourceMetadata[key] = value;
        }
      }
      return undefined;
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: WF, stepIds: [] })),
    getTaskWorkflowSelectionAsync: vi.fn(async () => ({ workflowId: WF, stepIds: [] })),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
  } as unknown as TaskStore;
  return { store, tasks, moveCalls };
}

function clock(startMs: number) {
  let t = startMs;
  return { now: () => t, advance: (ms: number) => { t += ms; } };
}

describe("withheld scheduler-seam crossing is retried (RUFU-625 measured shape)", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
  });

  it("re-attempts the todo -> in-progress crossing in the first pass a slot frees, so stallCount 1 with no later attempt is unrepresentable", async () => {
    // The measured marker time on RUFU-625 (22:09:39): the episode is fresh, inside every refresh floor.
    const t0 = Date.parse("2026-11-20T22:09:39.000Z");
    const time = clock(t0);
    const ready = task({
      id: "READY",
      column: "todo",
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: schedulerSeamEpisode(new Date(t0).toISOString()) },
    });
    const live = task({ id: "LIVE", column: "in-progress" });
    const h = storeWith([ready, live], { maxConcurrent: 1 });

    // Pass 1: the lane is full, so the withheld card stays put and the episode remains the state record.
    const first = await runHoldReleaseSweep(h.store, { now: time.now });
    expect(first.released).not.toContain("READY");
    expect(ready.column).toBe("todo");
    expect(h.moveCalls).toHaveLength(0);
    expect(ready.sourceMetadata?.[WIP_ADMISSION_STALL_METADATA_KEY]).toMatchObject({ code: "scheduler-seam" });

    // The occupant finishes. The next pass must re-attempt the crossing — not remember stallCount 1.
    live.column = "done";
    const second = await runHoldReleaseSweep(h.store, { now: time.now });

    expect(second.released).toContain("READY");
    expect(ready.column).toBe("in-progress");
    // The release sweep is the only mover: exactly one crossing attempt, todo -> in-progress.
    expect(h.moveCalls).toEqual([["READY", "in-progress"]]);
  });

  it("keeps the card withheld and the episode as the state record while no slot is free", async () => {
    const t0 = Date.parse("2026-11-20T22:09:39.000Z");
    const time = clock(t0);
    const ready = task({
      id: "READY",
      column: "todo",
      sourceMetadata: { [WIP_ADMISSION_STALL_METADATA_KEY]: schedulerSeamEpisode(new Date(t0).toISOString()) },
    });
    const live = task({ id: "LIVE", column: "in-progress" });
    const h = storeWith([ready, live], { maxConcurrent: 1 });

    const first = await runHoldReleaseSweep(h.store, { now: time.now });
    time.advance(60_000);
    const second = await runHoldReleaseSweep(h.store, { now: time.now });

    expect(first.released).not.toContain("READY");
    expect(second.released).not.toContain("READY");
    expect(ready.column).toBe("todo");
    expect(h.moveCalls).toHaveLength(0);
    expect(ready.sourceMetadata?.[WIP_ADMISSION_STALL_METADATA_KEY]).toMatchObject({
      code: "scheduler-seam",
      fromColumn: "todo",
      toColumn: "in-progress",
    });
  });
});
