/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 2):
A `write CONNECTION_ENDED 127.0.0.1:54321` inside the hold/release pass used to abort the whole sweep. The
throw escaped the candidate loop and the pass `try` (which carried only a `finally`), and landed in the
scheduler's single sweep catch — whose `for (const taskId of result.released)` dispatch sits AFTER that catch,
so releases the pass had already committed were never dispatched. On the board this read as "the queue is
stuck and nothing says why".

What is asserted here is the reachable shape and its opposite:
- `store.getSettings()` is the sweep's first UNGUARDED store read — every per-candidate read in the loop is
  individually guarded, which is precisely why the production abort came from the pass level, not from a
  candidate. A drop there now returns the PARTIAL RESULT instead of throwing, so the scheduler still has a
  value to dispatch from.
- A lock cancellation (`55P03`) still fails the pass. That negative half is why the classifier is a typed
  predicate and not `message.includes("ECONNRESET")`: a cancelled advisory-lock wait reached the server, its
  transport was alive, and its owner is `SchemaMutationLockTimeoutError` (RUFU-1235/RUFU-496). Folding the two
  classes together would make every lock refusal look like an outage and hide the holder being hunted.
- A pass that saw no drop returns the byte-identical result and summary line, so every existing assertion over
  `HoldReleaseResult` (RUFU-442, RUFU-807, RUFU-1064) keeps testing the old contract.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";

import { resetHoldReleaseInstrumentation, runHoldReleaseSweep } from "../execution/hold-release.js";
import { schedulerLog } from "../logger.js";

const ir = {
  version: "v2",
  id: "custom:wf-a",
  // A pre-release Plan Review node parked on the hold column: a card that OPTS the group in reaches the
  // unplanned gate's work-item read, which is one of the few UNGUARDED store reads inside the candidate
  // body (the guard census in the candidate catch's FNXC comment). That is the drop seam this test drives.
  nodes: [{ id: "plan-review", column: "todo" }],
  edges: [],
  columns: [
    { id: "todo", label: "Todo", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "in-progress", label: "In Progress", traits: [{ trait: "wip", config: { limit: 5 } }] },
    { id: "done", label: "Done", traits: [{ trait: "complete" }] },
  ],
} as unknown as WorkflowIr;

function task(id: string, patch: Record<string, unknown> = {}): Task {
  return {
    id, title: id, description: "", column: "todo", status: null, dependencies: [], steps: [], currentStep: 0, log: [],
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", columnMovedAt: "2026-01-01T00:00:00.000Z",
    // A premise-free planned spec satisfies the plan-premise gate vacuously (the fixture note in
    // hold-release-sweep-bounded-db-work.test.ts records the same gap). The unit under test is the drop arm.
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
    // The opt-in default keeps every pre-existing case out of the Plan Review branch (empty array =
    // explicitly disabled); the drop test opts H-2 in per task.
    enabledWorkflowSteps: [],
    ...patch,
  } as Task;
}

/** The verbatim shape the production engine log carried at 2026-12-02T17:31:33Z. */
function transportDrop(): Error & { syscall: string } {
  return Object.assign(new Error("write CONNECTION_ENDED 127.0.0.1:54321"), { syscall: "write" });
}

/** Class B: the statement reached the server and the server cancelled the wait. */
function lockCancellation(): Error & { code: string } {
  return Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
}

function buildStore(
  tasks: Task[],
  failing: { seam: "settings" | "none"; error: () => unknown },
  dropWorkItemsFor?: Set<string>,
): TaskStore {
  const selections = new Map(tasks.map((item) => [item.id, { workflowId: "custom:wf-a", stepIds: [] }]));
  return {
    getWorkflowSettingsProjectId: () => "project-a",
    getRootDir: () => "/test/project-a",
    on: vi.fn(),
    getSettings: vi.fn(async () => {
      if (failing.seam === "settings") throw failing.error();
      return {};
    }),
    listTasks: vi.fn(async () => tasks),
    getTaskWorkflowSelectionsAsync: vi.fn(async (ids: string[]) => new Map(ids.flatMap((id) => {
      const selection = selections.get(id);
      return selection ? [[id, selection] as const] : [];
    }))),
    getTaskWorkflowSelectionAsync: vi.fn(async (id: string) => selections.get(id)),
    getTaskWorkflowSelection: vi.fn((id: string) => selections.get(id)),
    getWorkflowDefinition: vi.fn(async () => ({ ir })),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    recordRunAuditEvent: vi.fn(async () => undefined),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const item = tasks.find((candidate) => candidate.id === id)!;
      item.column = column;
      return { task: item, moved: true };
    }),
    // The unplanned gate's work-item read: guarded nowhere between here and the candidate catch, so a
    // drop on the named card is exactly the per-candidate transport failure the loop must degrade.
    listWorkflowWorkItemsForTask: vi.fn(async (taskId: string) => {
      if (dropWorkItemsFor?.has(taskId)) throw transportDrop();
      return [];
    }),
  } as unknown as TaskStore;
}

const deps = { now: () => Date.now(), logger: { warn: () => {} } };

describe("hold/release sweep against a dropped store connection (RUFU-1196)", () => {
  beforeEach(() => resetHoldReleaseInstrumentation());

  it("returns the partial result instead of throwing when the pass-level read dies on a drop", async () => {
    const store = buildStore([task("H-1")], { seam: "settings", error: transportDrop });
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});

    const result = await runHoldReleaseSweep(store, deps);

    expect(result.released).toEqual([]);
    expect(result.storeDegradedCount).toBe(1);
    expect(result.storeDropToken).toBe("CONNECTION_ENDED");
    // Resolving with a VALUE is the deliverable: `scheduler.ts` dispatches `for (const taskId of
    // result.released)` after its single sweep catch, so a throw here discards whatever the pass committed and
    // the board waits a full poll for releases it had already made.
    expect(warn.mock.calls.map((call) => String(call[0])).join("\n"))
      .toMatch(/pass aborted by a store transport drop \(CONNECTION_ENDED\/write, burst 1\) with 0 committed release\(s\)/);
    warn.mockRestore();
  });

  it("still fails the pass for a lock cancellation", async () => {
    const store = buildStore([task("H-1")], { seam: "settings", error: lockCancellation });
    await expect(runHoldReleaseSweep(store, deps)).rejects.toThrow(/canceling statement due to lock timeout/);
  });

  it("degrades one candidate on a drop, still releases the sibling, and prints store-degraded=1", async () => {
    /*
    FNXC:StoreTransportFailure 2026-12-14-01:52 (RUFU-1196 Code Review):
    The summary field's own production path: the candidate catch increments the LOCAL counter, and the
    summary line is built from that same local. Reading `result.storeDegradedCount` here would be a dead
    field — the result fields are assigned by `withStoreDropFields` at the RETURN, after the summary is
    already printed — so this assertion is the one that catches the read-before-assign shape.
    The drop seam is the unplanned gate's work-item read: H-2 opts the Plan Review group in, so its
    readiness evaluation reads work items and that read dies with a drop; H-1 never enters the branch
    and keeps its committed release.
    */
    const tasks = [task("H-1"), task("H-2", { enabledWorkflowSteps: ["plan-review"] })];
    const store = buildStore(tasks, { seam: "none", error: () => new Error("unused") }, new Set(["H-2"]));
    const log = vi.spyOn(schedulerLog, "log").mockImplementation(() => {});
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});

    const result = await runHoldReleaseSweep(store, deps);

    // The drop cost ONE candidate; the sibling's committed release still reaches the caller.
    expect(result.released).toContain("H-1");
    expect(result.held.some((held) => held.taskId === "H-2" && held.reason === "store-transport-drop")).toBe(true);
    expect(result.storeDegradedCount).toBe(1);
    expect(result.storeDropToken).toBe("CONNECTION_ENDED");
    // The summary line carries the field, placed outside the reconciling parenthesis list.
    const printed = [...warn.mock.calls, ...log.mock.calls].map((call) => String(call[0])).join("\n");
    expect(printed).toContain(", store-degraded=1,");
    expect(printed).toContain("candidate H-2 hit a store transport drop");
    warn.mockRestore();
    log.mockRestore();
  });

  it("leaves the result and the summary line untouched when no drop happened", async () => {
    const tasks = [task("H-1")];
    const store = buildStore(tasks, { seam: "none", error: () => new Error("unused") });
    const warn = vi.spyOn(schedulerLog, "warn").mockImplementation(() => {});
    const debug = vi.spyOn(schedulerLog, "debug").mockImplementation(() => {});
    const log = vi.spyOn(schedulerLog, "log").mockImplementation(() => {});

    const result = await runHoldReleaseSweep(store, deps);

    expect(result.released).toEqual(["H-1"]);
    expect(result.storeDegradedCount).toBeUndefined();
    expect(result.storeDropToken).toBeUndefined();
    const printed = [warn, debug, log].flatMap((spy) => spy.mock.calls.map((call) => String(call[0])));
    expect(printed.join("\n")).not.toContain("store-degraded");
    for (const spy of [warn, debug, log]) spy.mockRestore();
  });
});
