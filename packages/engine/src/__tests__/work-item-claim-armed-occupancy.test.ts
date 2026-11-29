/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:23 (RUFU-1222 clause 6):
What a dead claim still wins, measured at the two engine reads the CEO's 2026-11-28 addendum names.

The ledger/classifier/sweep half of this card retires a dead claim at a cadence and says so in the card's
History line. That half cannot stop the claim from *occupying an admission slot in the meantime*, and the
slot is where the damage is: armed membership is the front of a budget-limited release pass
(`MAX_ARMED_PRIORITY_IDS = 200`), so a card whose only active row is a dead claim takes a seat there and
the cards behind it go unevaluated. Both engine halves resolve the lease at the claim read, and both
consume ONE exported core decision rather than a second opinion. This file proves the *consumptions* are
wired: a green unit test over the pure predicate in `@fusion/core` proves the decision, not that these
lanes ask it.

Every lease shape comes from `claim-liveness-matrix`, the same matrix the core occupancy read walks, so an
engine file cannot keep an easier case set than the decision it consumes.
*/
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskStore, WorkflowIr } from "@fusion/core";
import { isWorkItemClaimProvenNonLive } from "@fusion/core";
import {
  CLAIM_LIVENESS_MATRIX,
  CLAIM_MATRIX_NOW,
  type ClaimLivenessShape,
} from "../../../core/src/__test-utils__/claim-liveness-matrix.js";

import { runHoldReleaseSweep } from "../execution/hold-release.js";
import { wipAdmissionInLaneWorkProbe } from "../execution/wip-admission-park.js";
import {
  WORK_ITEM_CLAIM_LAPSE_GRACE_MS,
  WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS,
  workItemClaimOccupancyWindows,
} from "../workflows/claim-liveness.js";

const WF = "custom:claim-occupancy-wf";
/** The card whose ONLY active row is a claim whose liveness is the variable under test. */
const CLAIMED = "A-CLAIMED";
/** The card behind it in queue order, holding no claim at all — the clean card the CEO names. */
const CLEAN = "B-CLEAN";

const NOW_MS = CLAIM_MATRIX_NOW;

/*
The matrix rows are anchored to `CLAIM_MATRIX_NOW`, and the engine derives its windows from `new Date()`
(the default argument of `workItemClaimOccupancyWindows`). Without pinning `Date`, every fixture row is
hours old against the real wall clock, so even the `live` shapes read as dead and BOTH directions of the
assertion collapse into the same answer — a guard that cannot fail. Only `Date` is faked: the sweep's own
budget clock arrives through `deps.now`, and no timer is ever advanced.
*/
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(CLAIM_MATRIX_NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

/** One matrix row per liveness class, selected by the verdict the matrix itself declares. */
const shape = (find: (s: ClaimLivenessShape) => boolean): ClaimLivenessShape => {
  const found = CLAIM_LIVENESS_MATRIX.find(find);
  if (!found) throw new Error("the shared matrix lost a shape this guard depends on");
  return found;
};
const LIVE_LEASE = shape((s) => s.state === "running" && s.expected === "live" && s.leaseExpiresAt !== null);
const LAPSED = shape((s) => s.state === "running" && s.expected === "lapsed" && s.leaseOwner !== null);
const LAPSED_NO_OWNER = shape((s) => s.state === "running" && s.expected === "lapsed" && s.leaseOwner === null);
const UNATTRIBUTED_AGED = shape((s) => s.state === "running" && s.expected === "unattributed" && s.leaseExpiresAt === null);
/** The live-executor control: no expiry ever written, clock fresh. Measured 6 such rows in the field. */
const FRESH_NO_EXPIRY = shape((s) => s.state === "running" && s.expected === "live" && s.leaseExpiresAt === null && s.updatedAt !== null);
/** Fail-open control: an unparseable expiry beside an old clock stays live. */
const CORRUPT_EXPIRY = shape((s) => s.state === "running" && s.expected === "live" && s.leaseExpiresAt === "not-a-timestamp");

const DEAD_SHAPES = [LAPSED, LAPSED_NO_OWNER, UNATTRIBUTED_AGED];

function card(id: string, movedAt: string): Task {
  return {
    id,
    title: `Card ${id}`,
    description: "planned card",
    column: "todo",
    status: null,
    projectId: "proj-claim-occupancy-test",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: movedAt,
    updatedAt: movedAt,
    columnMovedAt: movedAt,
    prompt: "# Planned\n\n## Mission\nImplement the approved work.\n",
  } as Task;
}

/** A capacity-bearing hold releasing into a WIP column of one; the review group is absent, so the only
 *  question left in play is whose turn the pass takes first. */
function ir(): WorkflowIr {
  return {
    version: "v2",
    id: WF,
    name: "Claim occupancy",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      { id: "hold-node", kind: "prompt", column: "todo", config: { prompt: "hold" } },
      { id: "execute", kind: "prompt", column: "in-progress", config: { prompt: "execute" } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [],
    artifacts: [],
  } as unknown as WorkflowIr;
}

/**
 * The board: both cards wait in one capacity hold and `CLAIMED` arrived LAST, so queue order alone puts it
 * behind `CLEAN`. Exactly one slot exists for the whole pass, which makes the release answer an ordering
 * answer, and the only variable between runs is the lease on `CLAIMED`'s single row.
 *
 * The armed reader is a faithful second consumption of the ONE core decision: given `claimLiveness` it asks
 * `isWorkItemClaimProvenNonLive` — the same predicate the store's SQL fragment is the SQL form of — and
 * without it the lease is ignored entirely, which is how every pre-existing caller keeps behaving.
 */
function boardFor(row: ClaimLivenessShape | null) {
  const tasks = [card(CLEAN, "2026-11-20T00:00:00.000Z"), card(CLAIMED, "2026-11-21T00:00:00.000Z")];
  const selection = { workflowId: WF, stepIds: [] };
  const armedCalls: Array<{ ids: readonly string[]; options: unknown }> = [];
  let slotGranted = false;

  const claimRow = (taskId: string) => (row && taskId === CLAIMED
    ? { kind: "task", state: row.state, leaseOwner: row.leaseOwner, leaseExpiresAt: row.leaseExpiresAt, updatedAt: row.updatedAt, createdAt: row.createdAt }
    : null);

  const store = {
    getSettings: vi.fn(async () => ({ maxConcurrent: 1 })),
    listTasks: vi.fn(async () => tasks),
    moveTaskIf: vi.fn(async (id: string, column: string) => {
      const cur = tasks.find((t) => t.id === id)!;
      cur.column = column;
      return { task: cur, moved: true };
    }),
    logEntry: vi.fn(async () => undefined),
    recordRunAuditEvent: vi.fn(async () => undefined),
    updateTask: vi.fn(async () => undefined),
    getCompletionHandoffAcceptedMarker: vi.fn(async () => null),
    getTaskWorkflowSelection: vi.fn(() => selection),
    getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
    getWorkflowDefinition: vi.fn(async () => ({ ir: ir() })),
    listWorkflowWorkItemsForTask: vi.fn(async (taskId: string) => {
      const item = claimRow(taskId);
      return item ? [{ ...item, taskId, nodeId: "hold-node" }] : [];
    }),
    listActiveTaskContinuationTaskIds: vi.fn(async (ids: readonly string[], options?: unknown) => {
      armedCalls.push({ ids, options });
      if (!row) return new Set<string>();
      const windows = (options as { claimLiveness?: Parameters<typeof isWorkItemClaimProvenNonLive>[1] } | undefined)?.claimLiveness;
      const occupying = windows === undefined || !isWorkItemClaimProvenNonLive(claimRow(CLAIMED)!, windows);
      return new Set(occupying ? ids.filter((id) => id === CLAIMED) : []);
    }),
  } as unknown as TaskStore & Record<string, unknown>;

  const deps = {
    now: () => NOW_MS,
    budgetMs: 5_000,
    reserveSlot: async () => {
      if (slotGranted) return null;
      slotGranted = true;
      return { release: () => { slotGranted = false; } };
    },
  };

  return { store, deps, armedCalls, tasks };
}

describe("the armed read: a dead claim takes no seat at the front of the pass", () => {
  it("asks the claim-liveness question with the windows the engine owns", async () => {
    const { store, deps, armedCalls } = boardFor(LIVE_LEASE);
    await runHoldReleaseSweep(store, deps as never);

    expect(armedCalls).toHaveLength(1);
    const windows = (armedCalls[0].options as { claimLiveness: ReturnType<typeof workItemClaimOccupancyWindows> }).claimLiveness;
    // Imported, never copied: a test that re-typed 300000 / 540000000 would survive a budget change.
    expect(windows.lapseGraceMs).toBe(WORK_ITEM_CLAIM_LAPSE_GRACE_MS);
    expect(windows.unattributedFloorMs).toBe(WORK_ITEM_CLAIM_UNATTRIBUTED_FLOOR_MS);
    expect(Number.isFinite(Date.parse(windows.now))).toBe(true);
    // The windows the read carries are anchored to the same instant the matrix rows are.
    expect(Date.parse(windows.now)).toBe(CLAIM_MATRIX_NOW);
  });

  it("a live claim still arms its card, and the armed card is the one that takes the only slot", async () => {
    const { store, deps, tasks } = boardFor(LIVE_LEASE);
    const result = await runHoldReleaseSweep(store, deps as never);

    expect(result.released).toEqual([CLAIMED]);
    expect(tasks.find((t) => t.id === CLEAN)!.column).toBe("todo");
  });

  it.each(DEAD_SHAPES.map((s) => [s.name, s] as const))(
    "%s: no arm, so the clean card behind it takes the slot in the SAME pass",
    async (_name, shapeValue) => {
      const { store, deps, tasks } = boardFor(shapeValue);
      const result = await runHoldReleaseSweep(store, deps as never);

      expect(result.released).toEqual([CLEAN]);
      const claimed = tasks.find((t) => t.id === CLAIMED)!;
      expect(claimed.column).toBe("todo");
      // Occupancy only: the dead row itself is the reconciler's to dispose of, never this read's.
      expect(claimed.status).toBeNull();
    },
  );

  it("a fresh claim with no expiry written keeps its seat (the live-executor control the census shows)", async () => {
    // Measured 2026-11-28 on the live board: 6 `running` rows sit on in-progress cards with NO expiry at
    // all and a fresh row clock — clause 1's unwritten-lease defect. De-counting those would stop counting
    // a slot a real run is holding, the one failure this read must never add.
    const { store, deps } = boardFor(FRESH_NO_EXPIRY);
    await expect(runHoldReleaseSweep(store, deps as never).then((r) => r.released)).resolves.toEqual([CLAIMED]);
  });

  it("a corrupt expiry beside an old clock keeps its seat too (fail-open is not a verdict)", async () => {
    const { store, deps } = boardFor(CORRUPT_EXPIRY);
    await expect(runHoldReleaseSweep(store, deps as never).then((r) => r.released)).resolves.toEqual([CLAIMED]);
  });

  it("a caller that passes no windows is answered exactly as before this option existed (opt-in)", async () => {
    // Same board, same dead lease, asked WITHOUT `claimLiveness`: the row still counts. This is the control
    // that keeps the widening honest — every pre-existing caller of this read (RUFU-986's board feed,
    // RUFU-616's reclaim) keeps its old answer, so a claim can only stop occupying where the caller
    // explicitly asked the lease question.
    const { store, armedCalls } = boardFor(LAPSED);
    const read = store.listActiveTaskContinuationTaskIds as unknown as (
      ids: readonly string[], options?: unknown) => Promise<Set<string>>;

    await expect(read([CLAIMED])).resolves.toEqual(new Set([CLAIMED]));
    await expect(read([CLAIMED], { claimLiveness: workItemClaimOccupancyWindows() })).resolves.toEqual(new Set());
    // The reader itself saw exactly these two asks, and the difference between them is only the option.
    expect(armedCalls.map((call) => call.options)).toEqual([
      undefined,
      { claimLiveness: expect.objectContaining({ lapseGraceMs: WORK_ITEM_CLAIM_LAPSE_GRACE_MS }) },
    ]);
  });
});

describe("wipAdmissionInLaneWork: the claim that exempted a card from its own deferral", () => {
  function probeStoreFor(claimShape: ClaimLivenessShape | null) {
    const selection = { workflowId: WF, stepIds: [] };
    return {
      getTaskWorkflowSelection: vi.fn(() => selection),
      getTaskWorkflowSelectionAsync: vi.fn(async () => selection),
      getWorkflowDefinition: vi.fn(async () => ({ ir: ir() })),
      listWorkflowWorkItemsForTask: vi.fn(async () => (claimShape
        ? [{
          kind: "task",
          state: claimShape.state,
          leaseOwner: claimShape.leaseOwner,
          leaseExpiresAt: claimShape.leaseExpiresAt,
          updatedAt: claimShape.updatedAt,
          createdAt: claimShape.createdAt,
          taskId: CLAIMED,
          nodeId: "hold-node",
        }]
        : [])),
    } as unknown as TaskStore;
  }

  it("a live claim is in-lane work, so the crossing still refuses", async () => {
    const probe = wipAdmissionInLaneWorkProbe(probeStoreFor(LIVE_LEASE));
    await expect(probe({ id: CLAIMED, column: "todo" })).resolves.toBe(true);
  });

  it.each(DEAD_SHAPES.map((s) => [s.name, s] as const))(
    "%s: not in-lane work, so the card is no longer exempted by a claim that defends nothing",
    async (_name, shapeValue) => {
      const probe = wipAdmissionInLaneWorkProbe(probeStoreFor(shapeValue));
      await expect(probe({ id: CLAIMED, column: "todo" })).resolves.toBe(false);
    },
  );

  it("a fresh claim with no expiry is in-lane work (fail-open never becomes an exemption)", async () => {
    const probe = wipAdmissionInLaneWorkProbe(probeStoreFor(FRESH_NO_EXPIRY));
    await expect(probe({ id: CLAIMED, column: "todo" })).resolves.toBe(true);
  });

  it("a non-running row is untouched by the exclusion: its state already answers the question", async () => {
    const held = shape((s) => s.state === "held");
    const probe = wipAdmissionInLaneWorkProbe(probeStoreFor(held));
    await expect(probe({ id: CLAIMED, column: "todo" })).resolves.toBe(true);
  });

  it("a store without the reader still answers true, so the probe never widens its own vocabulary", async () => {
    const probe = wipAdmissionInLaneWorkProbe({} as unknown as TaskStore);
    await expect(probe({ id: CLAIMED, column: "todo" })).resolves.toBe(true);
  });
});
