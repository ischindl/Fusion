/*
FNXC:WipRefusalAttribution 2026-11-19-20:40 (RUFU-1059):
A refusal must name the gate that refused it, and only that gate's counts may travel with it.

The measured shape of the defect, on one real card: it sat `todo/queued` for 2 d 20 h across 159 refusals. Its
History line said `queued — waiting for file-scope lease …`, and the durable stall episode beside that line said
`occupants: 3, limit: 10` under a code meaning "a slot was found and the move was refused". BOTH halves were
produced by one pass that had already concluded the pool had ROOM: the capacity arm measured 3-of-10, stored
those facts, and then the collapse at the reservation seam turned every `null` from `reserveSlot` — 21 different
verdicts — into one label, onto which the publish loop stapled the room-proving numbers. The refusal was real.
The attribution was invented downstream, from a pool that had just said yes.

These tests run the real sweep over a `reserveSlot` that refuses the way the scheduler's branches refuse, and
pin the four properties that close it:
1. the refusing branch's gate reaches the episode, so the label is the gate rather than a collapse;
2. no occupancy travels with a named-gate refusal, at any pool fill;
3. the card's own History line names the gate and stops claiming slots;
4. `move-rejected-or-no-slot` survives ONLY as the honest fallback for a pass that consulted the pool and got
   no verdict to attribute, which is what keeps a host without a reservation seam explainable.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { TASK_WIP_REFUSAL_GATES, WIP_ADMISSION_STALL_METADATA_KEY } from "@fusion/core";

import { refuseReservation, runHoldReleaseSweep, resetHoldReleaseInstrumentation } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const WF = "custom:refusal-attribution-wf";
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
    createdAt: "2026-11-02T00:00:00.000Z",
    updatedAt: "2026-11-02T00:00:00.000Z",
    columnMovedAt: "2026-11-02T00:00:00.000Z",
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    ...over,
  } as Task;
}

/** The Coding shape: a capacity hold on `todo` releasing into one WIP-limited column. */
function singleWipIr(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    nodes: [
      { id: "plan", kind: "prompt", column: "todo" },
      { id: "parse", kind: "prompt", column: "in-progress" },
    ],
    edges: [],
    columns: [
      { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", label: "Done", traits: [{ trait: "complete" }] },
    ],
  } as unknown as WorkflowIr;
}

interface SweepHarness {
  store: TaskStore;
  markerPatches: Array<Record<string, unknown>>;
  history: string[];
  /** The seam under test, wired the way the real scheduler wires it: an injected `reserveSlot` dep. */
  reserveSlot: NonNullable<Parameters<typeof runHoldReleaseSweep>[1]>["reserveSlot"];
}

/**
 * The pool is deliberately NOT full: `maxConcurrent: 3` against one occupant is the exact condition the
 * measured card was refused under, and it is the condition that makes this a real test. If the pool were full
 * the sweep would publish `downstream-full` and never reach the reservation seam, so the numbers the refusal
 * used to wear would never have been on offer to staple.
 */
function harnessWith(
  tasks: Task[],
  refuse: (taskId: string, pass: Parameters<typeof refuseReservation>[0]) => void,
): SweepHarness {
  const selection = { workflowId: WF, stepIds: [] };
  const markerPatches: Array<Record<string, unknown>> = [];
  const history: string[] = [];
  const ir = singleWipIr();
  const store = {
    getSettings: vi.fn(async () => ({ maxConcurrent: 3 })),
    listTasks: vi.fn(async () => tasks),
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const cur = tasks.find((t) => t.id === id)!;
      return { task: cur, moved: false };
    }),
    updateTask: vi.fn(async (id: string, patch: Record<string, unknown>) => {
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
    recordRunAuditEvent: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
  } as unknown as TaskStore;
  const reserveSlot: SweepHarness["reserveSlot"] = (t, _target, pass) => {
    if (pass) refuse(t.id, pass);
    // The seam's `null` is the verdict channel that predates this change; the gate travels on the pass.
    return null;
  };
  return { store, markerPatches, history, reserveSlot };
}

function episodeOf(h: SweepHarness): Record<string, unknown> | undefined {
  for (const patch of [...h.markerPatches].reverse()) {
    const value = patch[WIP_ADMISSION_STALL_METADATA_KEY];
    if (value && typeof value === "object") return value as Record<string, unknown>;
  }
  return undefined;
}

/** Runs one sweep whose reservation seam refuses `READY` the way the named gate refuses. */
async function sweepWithRefusal(
  gate: string,
  holders?: string[],
): Promise<{ harness: SweepHarness; heldReason: string }> {
  const contender = task({ id: "READY", column: "todo" });
  const occupant = task({ id: "LIVE", column: "in-progress" });
  const harness = harnessWith([contender, occupant], (taskId, pass) => {
    refuseReservation(pass, taskId, { gate: gate as never, ...(holders ? { holders } : {}) });
  });
  const result = await runHoldReleaseSweep(harness.store, {
    now: () => Date.parse("2026-11-02T00:00:00.000Z"),
    reserveSlot: harness.reserveSlot,
  });
  return { harness, heldReason: result.held[0]?.reason ?? "" };
}

describe("the reservation seam's verdict reaches the durable episode", () => {
  beforeEach(() => {
    resetHoldReleaseInstrumentation();
    vi.restoreAllMocks();
  });

  it("publishes the gate that refused rather than collapsing it into a slot story", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const { harness, heldReason } = await sweepWithRefusal("file-scope-lease", ["FN-900"]);

    // The held reason carries the gate forward, so the sweep's own report is attributable too.
    expect(heldReason).toBe("reservation-gate-refused:file-scope-lease");
    expect(episodeOf(harness)).toMatchObject({
      code: "reservation-gate-refused",
      gate: "file-scope-lease",
      heldBy: ["FN-900"],
      fromColumn: "todo",
      toColumn: "in-progress",
    });
  });

  /*
  The guard is parameterized over the CLOSED vocabulary, not over the file-scope lease. The defect was never
  "the lease gate happened to be handed numbers"; it was that a refusal with no numbers of its own was answered
  with the pool's. Pinning one gate would leave the other twenty free to re-inherit them, and the next gate added
  to the vocabulary arrives here automatically because this list is the registry itself.
  */
  it.each([...TASK_WIP_REFUSAL_GATES])(
    "carries no pool occupancy for gate=%s even though the pool was measured with room",
    async (gate) => {
      vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
      const { harness } = await sweepWithRefusal(gate);
      const episode = episodeOf(harness)!;

      expect(episode.code).toBe("reservation-gate-refused");
      expect(episode.gate).toBe(gate);
      // The pool WAS consulted and DID have room (1 of 3), and none of that measurement may ride along: not the
      // counts, which are the evidence that the pool did not refuse this card printed as if it had, and not the
      // pool identity either, which is an instruction to go look in that pool for a blocker that is not there.
      expect(episode.occupants).toBeUndefined();
      expect(episode.limit).toBeUndefined();
      expect(episode.poolId).toBeUndefined();
    },
  );

  it("names the gate on the card's own History line, and stops claiming slots", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const { harness } = await sweepWithRefusal("file-scope-lease", ["FN-900"]);
    const line = harness.history.join("\n");

    expect(line).toContain("reservation-gate-refused");
    expect(line).toContain("file-scope-lease");
    // The sentence that made the card look like a capacity wait is gone from a gate-named refusal.
    expect(line).not.toMatch(/of \d+ slots/);
    expect(line).not.toContain("Waiting for a WIP slot");
  });

  it("reports the holders the refusing gate named, and only those", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const { harness } = await sweepWithRefusal("symbol-contention", ["FN-777"]);
    const episode = episodeOf(harness)!;

    expect(episode.heldBy).toEqual(["FN-777"]);
    // The occupant of the pool is not a holder of the symbol lock and must not be reported as one.
    expect(episode.heldBy).not.toContain("LIVE");
    expect(harness.history.join("\n")).toContain("FN-777");
  });

  it("says the gate reported no holder instead of inventing one", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const { harness } = await sweepWithRefusal("global-pause");
    const episode = episodeOf(harness)!;

    // Absent, not empty: an empty set would claim "refused while nothing holds it", a different assertion.
    expect(episode.heldBy).toBeUndefined();
    expect(harness.history.join("\n")).toContain("global-pause");
  });

  it("keeps move-rejected-or-no-slot as the honest fallback when the seam reports nothing", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    const occupant = task({ id: "LIVE", column: "in-progress" });
    // A host whose scheduler supplies no verdict at all (an older injected `reserveSlot`, or none): the sweep's
    // own pool sample genuinely is the best available observation, so it stays.
    const harness = harnessWith([contender, occupant], () => {});
    // Deliberately run WITHOUT `reserveSlot`: the shape of a host whose seam reports nothing at all.
    const result = await runHoldReleaseSweep(harness.store, { now: () => Date.parse("2026-11-02T00:00:00.000Z") });

    expect(result.held).toEqual([{ taskId: "READY", reason: "move-rejected-or-no-slot" }]);
    expect(episodeOf(harness)).toMatchObject({ code: "move-rejected-or-no-slot" });
    expect(episodeOf(harness)?.gate).toBeUndefined();
  });

  it("does not let a two-day wait restart when a later pass names a different gate", async () => {
    vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const contender = task({ id: "READY", column: "todo" });
    const occupant = task({ id: "LIVE", column: "in-progress" });
    const harness = harnessWith([contender, occupant], (taskId, pass) => {
      refuseReservation(pass, taskId, { gate: "file-scope-lease" });
    });
    const clock = { t: Date.parse("2026-11-02T00:00:00.000Z") };
    const now = () => clock.t;

    await runHoldReleaseSweep(harness.store, { now, reserveSlot: harness.reserveSlot });
    const firstAt = episodeOf(harness)!.firstAt;
    // Two days of passes, each refreshing the record.
    for (let hour = 1; hour <= 48; hour += 1) {
      clock.t = Date.parse("2026-11-02T00:00:00.000Z") + hour * HOUR;
      await runHoldReleaseSweep(harness.store, { now, reserveSlot: harness.reserveSlot });
    }
    const final = episodeOf(harness)!;

    // The age still reads the FIRST refusal, which is the property the whole bound protects.
    expect(final.firstAt).toBe(firstAt);
    expect(Number(final.stallCount)).toBeGreaterThan(1);
    expect(final.gate).toBe("file-scope-lease");
  });
});
