/**
 * FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
 *
 * RUFU-670 — a card awaiting delivery is never relocated out of the lane that owns its delivery.
 *
 * Original symptom (board card SANE-489, reproduced at HEAD aebafbc6f4):
 * an approved card sat in its review column with its merge retry burning against the merge boundary.
 * A recovery pass deposited it into the ready lane, and from the ready lane its OWN merge retry
 * cannot legally leave — a hold column's only exits are the work lane (the scheduler's alone) and
 * intake — so the store refused every next attempt with `Invalid transition` and the retry laundered
 * that refusal into `AUTO_MERGE_RETRY_FAILED`, parking an approved card as failed.
 *
 * Exact reproduction (asserted below, both halves):
 *  1. `moveTaskToReboundLane` for a card whose live column is the review column, with the approved
 *     code-review gate its spec describes → the card must stay in the review column.
 *  2. `ensureWorkflowMergeBoundaryTask` for a card whose live column carries the `hold` trait, with
 *     the merge node resolving to the review column → it must NOT move the card and must answer with
 *     the `ready-lane-merge-retry` deferral, which the merge-retry router treats as a deferral: no
 *     failed status, no burned merge-retry budget, no merge requested.
 *
 * Assertion that the symptom is gone: neither surface moves the card out of its lane, the card
 * carries no `status: "failed"`, and each refusal writes ONE deduplicated card-history line naming
 * the rule. Renamed boards (`queued` / `checking`) are asserted beside the default vocabulary so the
 * rule cannot be a column-name literal, and every refusal is paired with a positive case that still
 * moves, so "never moves" cannot pass for "refuses correctly".
 *
 * The unresolved-workflow degradation (a board whose definition cannot be read keeps the
 * pre-conversion destination) is owned by `executor-rebound-already-there.test.ts`, which drives the
 * same seam with an unreadable definition; it is not restated here.
 */
import { describe, expect, it, vi } from "vitest";
import "../executor-test-helpers.js";
import { createMockStore } from "../executor-test-helpers.js";
import type { TaskDetail, WorkflowIr } from "@fusion/core";
import { moveTaskToReboundLane } from "../../executor/lifecycle-columns.js";
import {
  ensureWorkflowMergeBoundaryTask,
  type WorkflowMergeBoundaryProof,
} from "../../executor/workflow-merge-boundary.js";
import { routeGraphMergeFailureToRetry } from "../../executor/route-graph-merge-failure-to-retry.js";
import { READY_LANE_MERGE_RETRY_VALUE } from "../../workflows/workflow-merge-nodes.js";

/**
 * A board with none of the default column names, standard traits. Every role is renamed, including
 * the ready lane and the merge column, so any rule that still keys on `in-review` or `todo` answers
 * differently here.
 */
const RENAMED_IR = {
  version: "v2",
  id: "wf-renamed",
  name: "renamed",
  nodes: [],
  edges: [],
  columns: [
    { id: "backlog", name: "Backlog", traits: [{ trait: "intake" }] },
    { id: "queued", name: "Queued", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "checking", name: "Checking", traits: [{ trait: "merge" }, { trait: "human-review" }] },
    { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
  ],
} as unknown as WorkflowIr;

/**
 * The same roles split across TWO review-class lanes: a merge-orchestration column distinct from
 * the human-review column. The governed-source test must cover both, because a card in either one
 * reaches its terminal lane through a finalization, never through a lane move.
 */
const SPLIT_REVIEW_IR = {
  version: "v2",
  id: "wf-split",
  name: "split",
  nodes: [],
  edges: [],
  columns: [
    { id: "backlog", name: "Backlog", traits: [{ trait: "intake" }] },
    { id: "queued", name: "Queued", traits: [{ trait: "hold", config: { release: "capacity" } }] },
    { id: "building", name: "Building", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
    { id: "checking", name: "Checking", traits: [{ trait: "human-review" }] },
    { id: "landing", name: "Landing", traits: [{ trait: "merge" }] },
    { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
  ],
} as unknown as WorkflowIr;

type HarnessOptions = {
  column: string;
  ir?: WorkflowIr;
  id?: string;
};

/**
 * The narrowest store that can answer what these seams ask: the live lane, the move, and one
 * history line. `createMockStore` writes through, so a move is readable back from `getTask` exactly
 * as it would be on a real board.
 */
function harness({ column, ir, id = "SANE-489" }: HarnessOptions) {
  const store = createMockStore();
  const moves: Array<{ id: string; column: string; options: unknown }> = [];
  const logged: Array<{ id: string; action: string; outcome?: string; dedupeKey?: string }> = [];
  const task = {
    id,
    title: "card awaiting delivery",
    description: "",
    column,
    status: null,
    steps: [{ name: "Implement", status: "done" as const }],
    currentStep: 0,
    dependencies: [],
    log: [],
    workflowStepResults: [{ workflowStepId: "code-review", status: "passed", verdict: "APPROVE" }],
    createdAt: "2026-11-27T00:00:00.000Z",
    updatedAt: "2026-11-27T00:00:00.000Z",
    columnMovedAt: "2026-11-27T00:00:00.000Z",
  };

  const widened = store as unknown as Record<string, unknown>;
  const selection = ir ? { workflowId: (ir as unknown as { id: string }).id, stepIds: [] as string[] } : undefined;
  widened.getTaskWorkflowSelection = () => selection;
  widened.getTaskWorkflowSelectionAsync = async () => selection;
  widened.getWorkflowDefinition = async () => (ir ? { ir } : undefined);
  widened.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
  // The durable once-seam is what production has; asserting against it proves the refusal is bounded
  // per episode rather than merely quiet inside one process.
  widened.logEntryOnce = vi.fn(async (taskId: string, input: { action: string; outcome?: string; dedupeKey: string }) => {
    logged.push({ id: taskId, action: input.action, outcome: input.outcome, dedupeKey: input.dedupeKey });
    return true;
  });

  store.getTask.mockImplementation(async () => ({ ...task }));
  store.moveTask.mockImplementation(async (taskId: string, to: string, options?: unknown) => {
    moves.push({ id: taskId, column: to, options });
    Object.assign(task, { column: to });
    return { ...task };
  });
  const baseLogEntry = store.logEntry as unknown as ReturnType<typeof vi.fn>;
  baseLogEntry.mockImplementation(async (taskId: string, action: string, outcome?: string) => {
    logged.push({ id: taskId, action, outcome });
    return undefined;
  });

  return {
    store,
    moves,
    logged,
    liveRow: () => ({ ...task }) as unknown as TaskDetail,
    movedColumns: () => moves.map((m) => m.column),
  };
}

describe("RUFU-670 half one: a recovery rebound asks containment for its destination", () => {
  it("refuses to move an approved card from the review lane into the ready lane", async () => {
    // The SANE-489 fixture: approved code review, merge retry burning, card still in review.
    const h = harness({ column: "in-review", id: "SANE-489" });

    const result = await moveTaskToReboundLane(h.store as never, "SANE-489", { preserveProgress: true });

    expect(h.moves).toEqual([]);
    expect(result).toMatchObject({ moved: false, disposition: "retained", column: "in-review", reboundColumn: "todo" });
    // One deduplicated card-history line, naming the rule and the recovery seam it refused.
    expect(h.logged).toHaveLength(1);
    expect(h.logged[0]!.id).toBe("SANE-489");
    expect(h.logged[0]!.action).toContain("Lifecycle rebound retained in 'in-review'");
    expect(h.logged[0]!.action).toContain("RUFU-670");
    expect(h.logged[0]!.dedupeKey).toContain("lifecycle-containment:rebound-retained");
    // No lifecycle write besides the history line: the lane, status, and gate are untouched.
    expect(h.store.updateTask).not.toHaveBeenCalled();
    expect(h.store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(h.liveRow().column).toBe("in-review");
  });

  it("keeps the same rule on a board whose columns carry none of the default names", async () => {
    const h = harness({ column: "checking", ir: RENAMED_IR, id: "SANE-500" });

    const result = await moveTaskToReboundLane(h.store as never, "SANE-500", { preserveProgress: true });

    expect(h.moves).toEqual([]);
    expect(result).toMatchObject({ disposition: "retained", column: "checking", reboundColumn: "queued" });
  });

  it("refuses the same relocation from a merge-orchestration lane", async () => {
    // A split review lane: the merge-orchestration column is governed too, because from there the
    // card reaches its terminal lane through a merge finalization, never through a move.
    const h = harness({ column: "landing", ir: SPLIT_REVIEW_IR, id: "SANE-503" });

    await expect(moveTaskToReboundLane(h.store as never, "SANE-503", { preserveProgress: true })).resolves.toMatchObject({
      moved: false,
      disposition: "retained",
      column: "landing",
    });
    expect(h.moves).toEqual([]);
  });

  it("retains a work-lane card in place on both boards (the RUFU-1131 positive pair)", async () => {
    /*
    RUFU-1131 (2026-12-19) removed the positive half of the RUFU-670 pair: a WIP-lane card rebounded
    to the ready lane used to move (the option-less backward rebound measured on RUFU-625). The move
    authority now refuses the undeclared automatic WIP -> hold step (F5) and this seam converts the
    refusal into the retained disposition, so the work-lane card stays where its work is on both the
    default and the renamed board. The review-lane and merge-lane refusals above are unchanged.
    */
    const defaultBoard = harness({ column: "in-progress", id: "FN-WIP" });
    await expect(moveTaskToReboundLane(defaultBoard.store as never, "FN-WIP", { preserveProgress: true })).resolves.toMatchObject({
      moved: false,
      disposition: "retained",
      column: "in-progress",
    });
    expect(defaultBoard.movedColumns()).toEqual([]);
    expect(defaultBoard.logged).toHaveLength(1);
    expect(defaultBoard.logged[0]!.action).toContain("Lifecycle rebound retained in 'in-progress'");

    const renamedBoard = harness({ column: "building", ir: RENAMED_IR, id: "SANE-501" });
    await expect(moveTaskToReboundLane(renamedBoard.store as never, "SANE-501", { preserveProgress: true })).resolves.toMatchObject({
      moved: false,
      disposition: "retained",
      column: "building",
    });
    expect(renamedBoard.movedColumns()).toEqual([]);
    expect(renamedBoard.logged).toHaveLength(1);
  });

  it("answers already-there without moving, so no reset-on-entry runs twice", async () => {
    const h = harness({ column: "todo", id: "FN-READY" });

    await expect(moveTaskToReboundLane(h.store as never, "FN-READY", { preserveProgress: true })).resolves.toMatchObject({
      moved: false,
      disposition: "already-there",
      column: "todo",
    });
    expect(h.moves).toEqual([]);
    expect(h.logged).toEqual([]);
  });

  it("preserves today's behavior for a source lane containment does not govern", async () => {
    // An intake-lane card has no delivery at stake; containment has no opinion, so the rebound
    // proceeds to the ready lane exactly as it did before this rule existed.
    const h = harness({ column: "backlog", ir: RENAMED_IR, id: "SANE-502" });

    await expect(moveTaskToReboundLane(h.store as never, "SANE-502", { preserveProgress: true })).resolves.toMatchObject({
      moved: true,
      column: "queued",
    });
    expect(h.logged).toEqual([]);
  });

  it("declares the engine source and carries the caller's options when an ungoverned card moves", async () => {
    /*
    RUFU-1131 (2026-12-19): the only moves this seam still performs are ungoverned-source moves
    (intake or role-less lanes). Those now declare `moveSource: "engine"` explicitly — the
    option-less fail-open route the move authority closed — and carry the caller's options through
    alongside the declaration. A governed (WIP/review) card never reaches this move.
    */
    const h = harness({ column: "backlog", ir: RENAMED_IR, id: "FN-OPTS" });

    await moveTaskToReboundLane(h.store as never, "FN-OPTS", {
      preserveProgress: true,
      lifecycleReason: "self-healing-stranded-recovery",
    });

    expect(h.moves[0]!.options).toMatchObject({
      preserveProgress: true,
      moveSource: "engine",
      lifecycleReason: "self-healing-stranded-recovery",
    });
  });

  /*
   * FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
   * The degrade contract, in two directions, because "the row could not be read" is two different facts.
   *
   * - Containment could not judge, the board could. A store that answers the resolver but not the
   *   row read (a partial double, a store variant) still gets the move it got before this change:
   *   judging an unreadable row would strand recovery work behind a read that is not its own
   *   business — the same fail-open discipline `task-creation.ts` names for admission ("a guard that
   *   turns a broken read into a refused card makes intake hostage to the store under repair").
   *   Containment degrades; it does not invert into a refusal.
   * - The board itself is down. The row read is not a new failure surface for the recovery path: the
   *   seam absorbs ONLY that read, and a move which does not land is re-raised for the caller whose
   *   recovery handling owns it. The failure it refuses to invent is the quiet success — a rebound
   *   that never happened, reported as done.
   */
  it("degrades to the pre-conversion move when containment cannot read the row, judging nothing", async () => {
    // A partial store: it answers enough to resolve the rebound lane, and does not implement the row
    // read containment would need. This is the shape that used to reach `store.moveTask` directly.
    const moves: Array<{ id: string; column: string; options: unknown }> = [];
    const store = {
      moveTask: async (id: string, column: string, options?: unknown) => {
        moves.push({ id, column, options });
      },
    };

    const result = await moveTaskToReboundLane(store as never, "FN-PARTIAL", { preserveProgress: true });

    expect(result.moved).toBe(true);
    expect(moves).toEqual([{ id: "FN-PARTIAL", column: "todo", options: { preserveProgress: true, moveSource: "engine" } }]);
  });

  it("propagates a failed move instead of reporting a rebound that never happened", async () => {
    /*
    RUFU-1131 (2026-12-19): only a TransitionRejectionError from the move authority is converted into
    the retained disposition; any other move failure is still re-raised for the caller whose recovery
    handling owns it. The source must be ungoverned (an intake lane) for the seam to reach the move
    at all — a governed card is retained before any move is attempted.
    */
    const h = harness({ column: "backlog", ir: RENAMED_IR, id: "FN-OUTAGE" });
    (h.store as unknown as { moveTask: ReturnType<typeof vi.fn> }).moveTask.mockImplementation(async () => {
      throw new Error("store unavailable");
    });

    await expect(moveTaskToReboundLane(h.store as never, "FN-OUTAGE", { preserveProgress: true })).rejects.toThrow("store unavailable");
  });
});

const completeProof: WorkflowMergeBoundaryProof = {
  hasForeachStepExecute: false,
  complete: true,
  hasRelevantNodeResult: true,
  allResultsTerminal: true,
  hasLiveStepImplementationProof: true,
  missingInstanceIds: [],
};

function boundaryDeps(store: unknown, mergeColumn: string) {
  return {
    store,
    getRunContextFor: () => undefined,
    resolveMergeBoundaryColumn: async () => mergeColumn,
    evaluateWorkflowMergeBoundary: async () => completeProof,
    shouldCompleteChecklistAtWorkflowMerge: () => false,
  } as never;
}

const mergeMetadata = { reason: "automatic merge", nodeId: "merge", workflowId: "builtin:coding", runId: "run-1" };

describe("RUFU-670 half two: the merge boundary refuses the ready-lane hop", () => {
  it("refuses to move a hold-lane card to the merge column and names the deferral", async () => {
    const h = harness({ column: "todo", id: "SANE-490" });

    const result = await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "in-review"), h.liveRow(), mergeMetadata);

    // The card never leaves the ready lane, and nothing else about it is written.
    expect(h.moves).toEqual([]);
    expect(h.store.updateTask).not.toHaveBeenCalled();
    // A deferral the retry loop can tell apart from a terminal block.
    expect(result.seamDeferred).toMatchObject({ reason: READY_LANE_MERGE_RETRY_VALUE, fromColumn: "todo", targetColumn: "in-review" });
    expect(result.blocked).toBeUndefined();
    // One deduplicated card-history line naming the rule and the owner of the next attempt.
    const refusal = h.logged.find((entry) => entry.action.includes("Workflow merge boundary deferred"));
    expect(refusal).toBeDefined();
    expect(refusal!.action).toContain(READY_LANE_MERGE_RETRY_VALUE);
    expect(refusal!.dedupeKey).toContain("lifecycle-containment:merge-boundary");
    expect(h.logged.filter((entry) => entry.action.includes("Workflow merge boundary deferred"))).toHaveLength(1);
  });

  /**
   * The boundary's legacy write path — a store that exposes no `moveTask` and would therefore take
   * the raw `updateTask({ column })` hop that bypasses the transition table — must sit strictly
   * BEHIND the deferral. This pins the ordering: a ready-lane card on such a store is deferred, and
   * no column patch is written at all. Hoist the fallback above the gate and this test goes red.
   */
  it("never falls back to the raw column write for the refused hop", async () => {
    const h = harness({ column: "todo", id: "SANE-511" });
    delete (h.store as unknown as Record<string, unknown>).moveTask;

    const result = await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "in-review"), h.liveRow(), mergeMetadata);

    expect(result.seamDeferred).toMatchObject({ reason: READY_LANE_MERGE_RETRY_VALUE, fromColumn: "todo", targetColumn: "in-review" });
    expect(h.store.updateTask).not.toHaveBeenCalled();
    expect(h.store.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it("refuses on a renamed board whose ready lane is not called todo", async () => {
    const h = harness({ column: "queued", ir: RENAMED_IR, id: "SANE-510" });

    const result = await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "checking"), h.liveRow(), mergeMetadata);

    expect(h.moves).toEqual([]);
    expect(result.seamDeferred).toMatchObject({ reason: READY_LANE_MERGE_RETRY_VALUE, fromColumn: "queued" });
  });

  it("announces a standing refusal once, not once per retry attempt", async () => {
    const h = harness({ column: "todo", id: "SANE-511" });

    await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "in-review"), h.liveRow(), mergeMetadata);
    await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "in-review"), h.liveRow(), mergeMetadata);
    await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "in-review"), h.liveRow(), mergeMetadata);

    // The refusal line goes through the once-seam behind the containment sighting gate, so a
    // sustained refusal stays one row per episode window instead of one row per retry attempt.
    expect(h.logged.filter((entry) => entry.action.includes("Workflow merge boundary deferred"))).toHaveLength(1);
    expect(h.moves).toEqual([]);
  });

  it("still moves a work-lane card onto the merge column (the positive pair)", async () => {
    const h = harness({ column: "in-progress", id: "FN-WIP-MERGE" });

    const result = await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "in-review"), h.liveRow(), mergeMetadata);

    expect(h.movedColumns()).toEqual(["in-review"]);
    expect(result.seamDeferred).toBeUndefined();
    expect(result.task.column).toBe("in-review");
    expect(h.logged.filter((entry) => entry.action.includes("deferred"))).toEqual([]);
  });

  it("leaves a card already standing on the merge column untouched", async () => {
    const h = harness({ column: "in-review", id: "FN-AT-MERGE" });

    const result = await ensureWorkflowMergeBoundaryTask(boundaryDeps(h.store, "in-review"), h.liveRow(), mergeMetadata);

    expect(h.moves).toEqual([]);
    expect(result.seamDeferred).toBeUndefined();
  });
});

describe("RUFU-670 half two: the merge-retry router defers instead of laundering the refusal", () => {
  /**
   * The laundering chain: the boundary's `Invalid transition` used to escape
   * `ensureWorkflowMergeBoundaryTask`, get retried four times as if transient, and land on the
   * `AUTO_MERGE_RETRY_FAILED:` park. With the seam refusing before the hop, the router must neither
   * burn the merge-retry budget nor write a failed status.
   */
  it("burns no merge-retry budget and records no failure for the ready-lane deferral", async () => {
    const h = harness({ column: "todo", id: "SANE-491" });
    const mergeRequester = vi.fn(async () => {
      throw new Error("Refusing to move task SANE-491: Invalid transition todo -> in-review");
    });
    const persisted: string[] = [];

    const handled = await routeGraphMergeFailureToRetry(
      {
        store: h.store,
        getRunContextFor: () => undefined,
        mergeRequester,
        ensureWorkflowMergeBoundaryTask: async () => ({
          task: h.liveRow(),
          seamDeferred: { reason: READY_LANE_MERGE_RETRY_VALUE, fromColumn: "todo", targetColumn: "in-review" },
        }),
        persistTokenUsage: async (taskId: string) => { persisted.push(taskId); },
      } as never,
      h.liveRow(),
      {
        disposition: "failure",
        visitedNodeIds: ["merge"],
        context: { "workflow:id": "builtin:coding", "node:merge:value": READY_LANE_MERGE_RETRY_VALUE },
      } as never,
      undefined,
    );

    expect(handled).toBe(true);
    // The merge is never requested: there is no hop left to refuse.
    expect(mergeRequester).not.toHaveBeenCalled();
    // No failed park, no retry-budget burn, no worktree-ownership release.
    expect(h.store.updateTaskAtomic).not.toHaveBeenCalled();
    expect(h.store.updateTask).not.toHaveBeenCalled();
    expect(persisted).toEqual(["SANE-491"]);
  });

  it("still parks a genuine merge-retry rejection (the positive pair)", async () => {
    const h = harness({ column: "in-review", id: "FN-RETRY" });

    const handled = await routeGraphMergeFailureToRetry(
      {
        store: h.store,
        getRunContextFor: () => undefined,
        mergeRequester: async () => {
          throw new Error("hosted gate has not reported against this branch yet");
        },
        ensureWorkflowMergeBoundaryTask: async () => ({ task: h.liveRow() }),
        persistTokenUsage: async () => {},
        getSettings: async () => ({}),
      } as never,
      h.liveRow(),
      {
        disposition: "failure",
        visitedNodeIds: ["merge"],
        context: { "workflow:id": "builtin:coding", "node:merge:value": "merge-retry" },
      } as never,
      undefined,
    );

    expect(handled).toBe(true);
    expect(h.store.updateTaskAtomic).toHaveBeenCalled();
    // The park reducer must still author the failed status: the deferral must not have swallowed
    // the legitimate terminal path.
    const reducer = (h.store.updateTaskAtomic as unknown as { mock: { calls: Array<[string, (current: unknown) => unknown]> } }).mock.calls
      .map(([, fn]) => fn)
      .find((fn) => typeof fn === "function");
    expect(reducer).toBeDefined();
    const patch = reducer!(h.liveRow()) as { status?: string; error?: string } | null;
    expect(patch).not.toBeNull();
    expect(patch!.status).toBe("failed");
    expect(patch!.error).toContain("AUTO_MERGE_RETRY_REJECTED");
  });
});
