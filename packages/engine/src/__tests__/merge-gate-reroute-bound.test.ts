import { beforeEach, describe, expect, it, vi } from "vitest";

/*
FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
The merge lane re-ran one card's required pre-merge gate forever. Measured on RunFusion 2026-11-29:
`task:merge-unrun-pre-merge-gate-rerouted` fired 21 times that day, and card RUFU-588 — `in-review`,
`status: null`, no error — opened four reviewer attempt rows in five minutes (21:11:06, 21:13:40, 21:15:57Z)
with `task:column-transition` alongside every re-route row. The repeating trigger is the SEED: a gate with ZERO
result rows classifies as `missing`, and `missing` is the one seedable class FN-9243 deliberately left
unbudgeted, so each merge-lane pass re-installed a continuation and the reviewer dispatch dutifully consumed it.

Three obligations are pinned here, plus the boundary each one must not cross:
 (1) a re-route is WITHHELD while a live reviewer attempt (`running`, not invalidated, not completed) still
     holds the card's single live slot — and the withhold costs nothing: no seed, no budget charge, no line;
 (2) past the per-card rolling budget the card PARKS under a named `pausedReason`, the merge door still refuses,
     the lane never parks twice, and the park has a Retry door;
 (3) the park's audit metadata stays inside its closed key set — ids, counts, one fixed enum.
*/

const core = vi.hoisted(() => ({
  evaluatePreMergeApprovals: vi.fn(),
  resolveWorkflowIrForTask: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...((await importOriginal() as typeof import("@fusion/core"))),
  ...core,
}));

import {
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  buildAutoPauseClearPatch,
  buildManualRetryResetPatch,
  getTaskMergeBlocker,
  type Task,
} from "@fusion/core";
import { rerouteUnrunPreMergeGateToReview } from "../merge/pre-merge-gate-reseed.js";
import {
  MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON,
  MERGE_GATE_REROUTE_WINDOW_MS,
  MERGE_GATE_REROUTE_BUDGET_PARKED_EVENT,
  MAX_MERGE_GATE_REROUTES_PER_WINDOW,
  evaluateMergeGateRerouteBudget,
  isLiveReviewerAttempt,
  parkMergeGateRerouteBudget,
  readMergeGateRerouteEpisode,
} from "../merge/pre-merge-gate-reroute-bound.js";

const required = new Set(["security-review", "code-review"]);
const singular = { kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } } as any;

/** The live reviewer-attempt row shape the ledger hands back (only the three predicate fields matter). */
const liveAttempt = (overrides: Record<string, unknown> = {}) => ({
  id: "revrun_RUFU-588_r1",
  taskId: "RUFU-588",
  reviewerAgentId: "reviewer-1",
  status: "running",
  reworkRound: 1,
  startedAt: new Date(Date.now() - 60_000).toISOString(),
  completedAt: null,
  invalidatedAt: null,
  /*
  FNXC:MergeRerouteBoundLeaseLiveness 2026-12-08-18:18 (RUFU-1411):
  A live attempt is defended by its lease. The fixture states that intent explicitly: a row with NO lease (or
  an expired one) holds no slot, so every "is live" case below carries a future window.
  */
  leaseExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
  ...overrides,
}) as any;

/**
 * The durable row the lane must reason from. `updateTaskAtomic` applies the reducer to THIS row and merges
 * `sourceMetadataPatch` at KEY level, the way `updateTaskImpl` does, so the episode register behaves like the
 * column it stands in rather than being replaced wholesale.
 */
function storeFixture(options: { sourceMetadata?: Record<string, unknown> } = {}) {
  const row = {
    id: "RUFU-588",
    column: "in-review",
    status: null,
    error: null,
    paused: false,
    userPaused: false,
    autoMerge: true,
    steps: [],
    dependencies: [],
    createdAt: "2026-11-29T21:11:06.000Z",
    updatedAt: "2026-11-29T21:15:57.000Z",
    enabledWorkflowSteps: ["code-review"],
    workflowStepResults: [{ workflowStepId: "plan-review", status: "passed", reviewKind: "plan", verdict: "APPROVE" }],
    log: [] as Array<{ timestamp: string; action: string }>,
    sourceMetadata: { ...(options.sourceMetadata ?? {}) } as Record<string, unknown>,
  } as unknown as Task;
  const auditEvents: Array<{ mutationType: string; metadata: Record<string, unknown> }> = [];
  const seed = vi.fn(async () => ({ seeded: true as const }));
  const store = {
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle: seed,
    getTask: vi.fn(async () => row),
    getTaskWorkflowSelection: vi.fn(() => ({ workflowId: "wf-1", stepIds: ["code-review"] })),
    logEntry: vi.fn(async (_taskId: string, action: string) => {
      row.log.push({ timestamp: new Date().toISOString(), action });
    }),
    updateTaskAtomic: vi.fn(async (_taskId: string, reduce: (current: Task) => Partial<Task> | null) => {
      const patch = reduce(row);
      if (!patch) return null;
      const { sourceMetadataPatch, ...rest } = patch as Partial<Task> & { sourceMetadataPatch?: Record<string, unknown> };
      Object.assign(row, rest);
      if (sourceMetadataPatch) {
        for (const [key, value] of Object.entries(sourceMetadataPatch)) {
          if (value === null) delete row.sourceMetadata[key];
          else row.sourceMetadata[key] = value;
        }
      }
      return row;
    }),
    recordRunAuditEvent: vi.fn(async (event: { mutationType: string; metadata: Record<string, unknown> }) => {
      auditEvents.push(event);
    }),
  } as any;
  return { store, row, auditEvents, seed };
}

const lane = (store: unknown, task: Task, liveReviewerAttempt?: (taskId: string) => Promise<any>) =>
  rerouteUnrunPreMergeGateToReview(store as any, task, {
    requiredPreMergeStepIds: required,
    mergeContent: singular,
    ...(liveReviewerAttempt ? { liveReviewerAttempt } : {}),
  });

const episodeOf = (row: Task) => readMergeGateRerouteEpisode(row);
const parkLines = (row: Task) => row.log.filter((entry) => entry.action.startsWith("[merge-reroute-budget]"));
const parkRows = (auditEvents: Array<{ mutationType: string; metadata: Record<string, unknown> }>) =>
  auditEvents.filter((entry) => entry.mutationType === MERGE_GATE_REROUTE_BUDGET_PARKED_EVENT);

/** A register whose window is live and already at the ceiling — the state the park admits on. */
const spentEpisode = (ageMs = 0) => ({
  mergeGateRerouteEpisode: {
    windowStartedAt: new Date(Date.now() - ageMs).toISOString(),
    rerouteCount: MAX_MERGE_GATE_REROUTES_PER_WINDOW,
    lastGateId: "code-review",
    lastRerouteAt: new Date(Date.now() - ageMs).toISOString(),
  },
});

beforeEach(() => {
  core.evaluatePreMergeApprovals.mockReturnValue([
    { workflowStepId: "security-review", state: "passed" },
    { workflowStepId: "code-review", state: "missing" },
  ]);
  core.resolveWorkflowIrForTask.mockResolvedValue({
    name: "Review",
    nodes: [
      { id: "step-execute", kind: "step-execute", column: "in-progress", config: {} },
      { id: "security-review", kind: "step-review", column: "in-review", config: {} },
      { id: "code-review", kind: "step-review", column: "in-review", config: {} },
    ],
  });
});

describe("re-route withheld while a reviewer attempt holds the live slot", () => {
  it("refuses the seed and costs nothing when the attempt is live", async () => {
    const { store, row, seed, auditEvents } = storeFixture();
    const result = await lane(store, row, async () => liveAttempt());

    expect(result.rerouted).toBe(false);
    expect(result.reason).toBe("reviewer-attempt-live");
    expect(result.workflowStepId).toBe("code-review");
    // The whole point of the guard: no second continuation, no doomed dispatch.
    expect(seed).not.toHaveBeenCalled();
    // And the withhold is free — it charges no budget, writes no line, parks nothing, records nothing.
    expect(episodeOf(row)).toBeUndefined();
    expect(row.log).toHaveLength(0);
    expect(row.paused).toBe(false);
    expect(auditEvents).toHaveLength(0);
  });

  it("treats only `running AND NOT invalidated AND NOT completed AND lease-defended` as holding the slot", () => {
    expect(isLiveReviewerAttempt(liveAttempt())).toBe(true);
    // A settled attempt is history; the predicate reads all three columns because invalidation keeps
    // `completedAt = null` and must not be mistaken for the live attempt.
    expect(isLiveReviewerAttempt(liveAttempt({ status: "revise", completedAt: new Date().toISOString() }))).toBe(false);
    expect(isLiveReviewerAttempt(liveAttempt({ status: "failed", completedAt: new Date().toISOString() }))).toBe(false);
    expect(isLiveReviewerAttempt(liveAttempt({ invalidatedAt: new Date().toISOString() }))).toBe(false);
    expect(isLiveReviewerAttempt(null)).toBe(false);
    /*
    FNXC:MergeRerouteBoundLeaseLiveness 2026-12-08-18:18 (RUFU-1411):
    The invariant, not the reproduction: a phantom row whose lease has EXPIRED holds no slot even though all
    three legacy columns still read "running/untouched" — that exact shape withheld RUFU-402's re-seed for ~3 h.
    An absent or unparseable lease defends nothing either (the reaper's RUFU-1222 semantics, shared predicate).
    */
    const expired = Date.now() - 60 * 60_000;
    expect(isLiveReviewerAttempt(liveAttempt({ leaseExpiresAt: new Date(expired).toISOString() }))).toBe(false);
    expect(isLiveReviewerAttempt(liveAttempt({ leaseExpiresAt: null }))).toBe(false);
    expect(isLiveReviewerAttempt(liveAttempt({ leaseExpiresAt: "not-a-timestamp" }))).toBe(false);
    // The clock is injectable so the boundary is testable without waiting for it: a nowMs BEFORE the
    // deadline sees the same row as defended.
    expect(isLiveReviewerAttempt(liveAttempt({ leaseExpiresAt: new Date(expired).toISOString() }), expired - 1)).toBe(true);
  });

  it("seeds when no attempt holds the slot, and stays able to seed when the ledger cannot be read", async () => {
    // `null` = the read succeeded and the slot is free.
    const empty = storeFixture();
    expect(await lane(empty.store, empty.row, async () => null)).toMatchObject({ rerouted: true, reason: "seeded" });
    // `undefined` = the ledger is unreadable (no async data layer, or a failed read). The guard is inert for
    // the pass rather than refusing on an absence it cannot prove; the rolling budget below stays the bound,
    // and a SECOND live row is impossible regardless (partial unique index `task_reviewer_runs_live_unique`).
    const unreadable = storeFixture();
    expect(await lane(unreadable.store, unreadable.row, async () => undefined)).toMatchObject({ rerouted: true, reason: "seeded" });
  });

  it("does not consume the budget on a pass it refused for a live attempt", async () => {
    const { store, row } = storeFixture();
    await lane(store, row, async () => liveAttempt());
    expect(episodeOf(row)).toBeUndefined();
    // The next pass, with the attempt settled, gets a real seed and charges exactly one attempt.
    const settled = lane(store, row, async () => liveAttempt({ status: "approve", completedAt: new Date().toISOString() }));
    await expect(settled).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
    expect(episodeOf(row)?.rerouteCount).toBe(1);
  });
});

describe("per-card re-route budget parks with a named reason", () => {
  /*
  FNXC:MergeRerouteBoundFloorShadow 2026-12-08-18:24:
  RUFU-958 (3de517326a) inserted the absolute per-(card, gate) ceiling BETWEEN the live-attempt guard and
  RUFU-588's rolling-window guard, and both ceilings are 3 — so the hot-loop shape (3 accepted seeds) is now
  refused by the FLOOR on the next pass, and this lane's window park is no longer reachable from that fixture.
  The test below used to encode the pre-RUFU-958 routing and sat red on main ever since; the truth it must now
  assert is the one RUFU-958's own suite pins (`pre-merge-gate-reseed.test.ts`: "the ceiling is spent, and it
  STAYS spent — a re-arm is the operator's door alone", and "The ceiling refuses; it never moves the card").
  The RUFU-588 window park itself is still reachable and stays covered by the `spentEpisode()` tests below:
  when the episode register is spent while the floor register is not (a lost charge, or the slow shape the
  window cannot see), the lane parks with the named reason exactly as before.
  */
  it("seeds up to the shared ceiling, then refuses with the floor's named reason instead of looping", async () => {
    const { store, row, seed, auditEvents } = storeFixture();
    for (let pass = 0; pass < MAX_MERGE_GATE_REROUTES_PER_WINDOW; pass += 1) {
      await expect(lane(store, row)).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
      expect(episodeOf(row)?.rerouteCount).toBe(pass + 1);
    }
    expect(seed).toHaveBeenCalledTimes(MAX_MERGE_GATE_REROUTES_PER_WINDOW);

    // Pass 4: the absolute floor (RUFU-958) is consulted before the rolling-window guard and both ceilings
    // are 3, so the hot loop is refused BY NAME — no fourth seed, and no window park from this lane.
    const outcome = await lane(store, row);
    expect(outcome.rerouted).toBe(false);
    expect(outcome.reason).toBe("rerun-budget-exhausted");
    expect(seed).toHaveBeenCalledTimes(MAX_MERGE_GATE_REROUTES_PER_WINDOW);

    // The floor's refusal is inert on the row: no pause, no column move, no History line, no audit row from
    // this seam. The operator-actionable park for an exhausted re-seed is the FN-9243 sink's
    // (`authorGateReseedExhaustionPark`, on graph failure), and operator Retry is the re-arm door.
    expect(row.paused).toBe(false);
    expect(row.column).toBe("in-review");
    expect(parkLines(row)).toHaveLength(0);
    expect(parkRows(auditEvents)).toHaveLength(0);
  });

  it("still refuses at the merge door once parked, and never parks or charges twice", async () => {
    const { store, row, seed, auditEvents } = storeFixture({ sourceMetadata: spentEpisode() });
    const blockerBefore = getTaskMergeBlocker(row, {
      reviewColumns: new Set(["in-review"]),
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    });

    await expect(lane(store, row)).resolves.toMatchObject({ rerouted: false, reason: "reroute-budget-parked" });
    expect(row.paused).toBe(true);

    // The guarantee FN-9243 shipped and this bound must keep: an unrun required gate blocks merge. The park
    // touched no gate row, so the door still refuses after it — and it refuses for BOTH reasons, because the
    // pause is a merge blocker of its own while the gate row is still missing (the pre-park answer names the
    // gate, which is what the operator needs to act on).
    expect(blockerBefore).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
    const blockerAfter = getTaskMergeBlocker(row, {
      reviewColumns: new Set(["in-review"]),
      requiredPreMergeStepIds: required,
      mergeContent: singular,
    });
    expect(blockerAfter, "a parked card must not become mergeable").toBeTruthy();
    expect(blockerAfter).toContain("paused");

    // A second pass under the standing park: no re-seed, no second park row, no second History line, and it
    // names the park rather than mislabelling the engine's own disposition as an operator hold.
    await expect(lane(store, row)).resolves.toMatchObject({ rerouted: false, reason: "reroute-budget-parked" });
    expect(seed).not.toHaveBeenCalled();
    expect(parkRows(auditEvents)).toHaveLength(1);
    expect(parkLines(row)).toHaveLength(1);
  });

  it("rolls the window instead of sentencing the card, and never charges a seed that did not land", async () => {
    // Window arithmetic: an episode older than the window is gone, so a card that stopped re-routing is
    // released by time alone with no reset action and no writer.
    expect(evaluateMergeGateRerouteBudget(episodeOf({
      sourceMetadata: spentEpisode(MERGE_GATE_REROUTE_WINDOW_MS + 1_000),
    } as Task), Date.now()).spent).toBe(false);
    expect(evaluateMergeGateRerouteBudget(episodeOf({ sourceMetadata: spentEpisode() } as Task), Date.now()).spent).toBe(true);
    expect(evaluateMergeGateRerouteBudget(undefined, Date.now())).toEqual({ spent: false, countInWindow: 0 });

    // A refused seed never spends the budget.
    const { store, row } = storeFixture();
    store.seedWorkspaceCodeReviewContinuationIfIdle.mockResolvedValue({ seeded: false, reason: "active-continuation" });
    await expect(lane(store, row)).resolves.toMatchObject({ rerouted: false, reason: "active-continuation" });
    expect(episodeOf(row)).toBeUndefined();
  });

  it("lifts under operator Retry, which is the park's only door", async () => {
    const { store, row } = storeFixture({ sourceMetadata: spentEpisode() });
    await lane(store, row);
    expect(row.pausedReason).toBe(MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON);

    // The two halves core owns must both fire, or the Retry is a no-op: the pause clears, and the number the
    // park reads is nulled in the same statement (the RUFU-395 rule).
    const cleared = buildAutoPauseClearPatch(row);
    expect(cleared).toMatchObject({ paused: false });
    expect(buildManualRetryResetPatch().sourceMetadataPatch)
      .toHaveProperty("mergeGateRerouteEpisode", null);

    Object.assign(row, cleared, { sourceMetadata: {} });
    await expect(lane(store, row)).resolves.toMatchObject({ rerouted: true, reason: "seeded" });
  });

  it("declines the park rather than overriding an operator hold or a moved card", async () => {
    const held = storeFixture();
    held.row.userPaused = true;
    expect(await parkMergeGateRerouteBudget({
      store: held.store, task: held.row, gateId: "code-review", rerouteCount: 3, windowMinutes: 15,
    })).toBe("declined");
    expect(held.row.paused).toBe(false);
    expect(held.auditEvents).toHaveLength(0);

    const moved = storeFixture();
    const stale = { ...moved.row, column: "todo" } as Task;
    expect(await parkMergeGateRerouteBudget({
      store: moved.store, task: stale, gateId: "code-review", rerouteCount: 3, windowMinutes: 15,
    })).toBe("declined");
    expect(moved.row.paused).toBe(false);

    const parked = storeFixture();
    parked.row.paused = true;
    parked.row.pausedReason = "manual";
    expect(await parkMergeGateRerouteBudget({
      store: parked.store, task: parked.row, gateId: "code-review", rerouteCount: 3, windowMinutes: 15,
    })).toBe("already-parked");
    expect(parked.row.pausedReason).toBe("manual");
    expect(parked.auditEvents).toHaveLength(0);
  });
});

describe("park audit metadata stays inside its closed key set", () => {
  it("carries only ids, counts, and the fixed outcome — no blocker prose, verdict, or path", async () => {
    const { store, row, auditEvents } = storeFixture({ sourceMetadata: spentEpisode() });
    // A blocker sentence and a gate output exist on the card; neither may reach the row.
    row.error = PRE_MERGE_STEPS_NOT_RUN_BLOCKER;
    await lane(store, row);

    const rows = parkRows(auditEvents);
    expect(rows).toHaveLength(1);
    expect(Object.keys(rows[0]!.metadata).sort()).toEqual([
      "outcome", "rerouteCount", "taskId", "windowMinutes", "workflowStepId",
    ]);
    expect(rows[0]!.metadata).toEqual({
      taskId: "RUFU-588",
      workflowStepId: "code-review",
      rerouteCount: MAX_MERGE_GATE_REROUTES_PER_WINDOW,
      windowMinutes: Math.round(MERGE_GATE_REROUTE_WINDOW_MS / 60_000),
      outcome: "parked",
    });
    const serialised = JSON.stringify(rows[0]!.metadata);
    for (const forbidden of [PRE_MERGE_STEPS_NOT_RUN_BLOCKER, "verdict", "error", "blocker", "worktree", "/tmp"]) {
      expect(serialised, `metadata carries ${forbidden}`).not.toContain(forbidden);
    }
  });
});
