/*
FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315):
The engine asked "does this task have live work?" with a STATE-only scope in three places, while the
durable constraint that makes the question matter is `WHERE kind = 'task' AND state IN (…)`. A `runnable`
row of another kind therefore occupied a slot it can never occupy at the database level, and — because
`isWorkItemClaimProvenNonLive` can only ever judge `running` rows — no bound on that wait was reachable.

Measured 2026-12-03T04:00Z on STAS-511 (project stash): `kind='merge'`, `state='runnable'`,
`run_id = completion-handoff:STAS-511:f7f89802-…`, lease/retry_after NULL, `created_at = updated_at =
2026-12-01T11:16:57Z`. It produced `active-continuation` at the seed's advisory pre-check for ~40 h (7
planning runs installed nothing), `active-continuation` at the stranded classifier — which is why the sweep
that exists to seed this exact card never seeded it — and `plan-review-pending` on every release surface
(59 stalled passes).

Surface enumeration for the invariant (one predicate, three engine consumers, asserted here):
1. `seedPreReleasePlanReviewContinuation`'s advisory pre-check — reaches the store op despite an orphan and
   still bails on a live task claim;
2. `evaluateStrandedHoldContinuation` — the same row is not `active-continuation`, for EVERY foreign kind,
   while a task row of any active state still is;
3. `evaluateUnplannedForExecution`'s GRANTING read (`readyAtCapacityBoundary`) — the opposite polarity, so
   it is guarded structurally: it must consume the same predicate and must not keep a state-only spelling.
   Narrowing a grant is fail-closed; a `merge` row must never release a card into execution.
*/
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  PLAN_REVIEW_GROUP_ID,
  WORKFLOW_WORK_ITEM_KINDS,
  type Task,
  type TaskStore,
  type WorkflowIr,
  type WorkflowWorkItem,
} from "@fusion/core";

import {
  evaluateStrandedHoldContinuation,
  seedPreReleasePlanReviewContinuation,
} from "../plan-review-continuation.js";

const FOREIGN_KINDS = WORKFLOW_WORK_ITEM_KINDS.filter((kind) => kind !== "task");
const PLANNED_PROMPT = "# Planned\n\n## Mission\nLand the slot scope.\n\n## Steps\n\n- 1. Ask the slot question.\n";

function workflowIr(): WorkflowIr {
  return {
    version: "v2",
    id: "custom:rufu-1315",
    name: "RUFU-1315 slot scope",
    columns: [
      { id: "todo", name: "Planning", traits: [{ trait: "intake" }, { trait: "hold", config: { release: "capacity" } }] },
      { id: "in-progress", name: "In Progress", traits: [{ trait: "wip", config: { limitSetting: "maxConcurrent" } }] },
      { id: "in-review", name: "Review", traits: [{ trait: "review" }] },
      { id: "done", name: "Done", traits: [{ trait: "complete" }] },
    ],
    nodes: [
      { id: "start", kind: "start", column: "todo" },
      { id: PLAN_REVIEW_GROUP_ID, name: "Plan Review", kind: "optional-group", column: "todo", config: { defaultOn: true, template: { nodes: [], edges: [] } } },
      { id: "execute", kind: "prompt", column: "in-progress", config: { prompt: "execute" } },
      { id: "end", kind: "end", column: "done" },
    ],
    edges: [],
  } as unknown as WorkflowIr;
}

function task(over: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1315",
    title: "Scope the continuation slot",
    description: "A foreign-kind row must not occupy the task slot.",
    column: "todo",
    status: null,
    executionMode: "normal",
    paused: false,
    userPaused: false,
    pausedReason: null,
    approvedPlanFingerprint: "fp-1315",
    awaitingApprovalReason: null,
    workflowStepResults: [],
    updatedAt: "2026-12-01T00:00:00.000Z",
    steps: [{ id: "s1", description: "Ask the slot question", status: "pending" }],
    worktree: null,
    firstExecutionAt: null,
    executionStartedAt: null,
    ...over,
  } as Task;
}

/** The STAS-511 row: active state, no lease, no retry budget, a row clock that never moved. */
function orphan(kind: string, over: Partial<WorkflowWorkItem> = {}): WorkflowWorkItem {
  return {
    id: `WI-${kind}-orphan`,
    runId: `completion-handoff:RUFU-1315:f7f89802`,
    taskId: "RUFU-1315",
    nodeId: "merge-gate",
    kind: kind as WorkflowWorkItem["kind"],
    state: "runnable",
    attempt: 0,
    retryAfter: null,
    deferredSince: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    waitReason: null,
    sourceColumn: "in-review",
    targetColumn: "in-review",
    blockedReason: null,
    lastError: null,
    createdAt: "2026-12-01T11:16:57.654Z",
    updatedAt: "2026-12-01T11:16:57.654Z",
    ...over,
  } as WorkflowWorkItem;
}

function liveTaskClaim(): WorkflowWorkItem {
  return orphan("task", {
    id: "WI-task-live",
    nodeId: PLAN_REVIEW_GROUP_ID,
    state: "running",
    leaseOwner: "executor:run-1315",
    // Comfortably inside the lease bound: this row is defending itself and must block.
    leaseExpiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    sourceColumn: "todo",
    targetColumn: "todo",
  });
}

function classifierInput(continuations: WorkflowWorkItem[]) {
  return {
    task: task(),
    columnFlags: { hold: true },
    ir: workflowIr(),
    continuations,
    stepResults: [] as Task["workflowStepResults"],
    effectiveSettings: { autoMerge: true },
    enginePaused: false,
    promptContent: PLANNED_PROMPT,
    live: false,
    stalenessMs: 60 * 60_000,
    graceMs: 60_000,
    now: Date.parse("2026-12-03T04:00:00.000Z"),
  };
}

describe("the stranded classifier asks the slot question", () => {
  it("an unleased foreign-kind row is not live work — for every foreign kind", () => {
    for (const kind of FOREIGN_KINDS) {
      expect(evaluateStrandedHoldContinuation(classifierInput([orphan(kind)])).reason).not.toBe("active-continuation");
    }
  });

  it("the measured STAS-511 shape is a candidate the sweep can seed", () => {
    // Before the fix this returned `active-continuation` forever, so the sweep that exists to seed the card
    // refused it and the only remaining door was a human Retry that destroys the plan.
    expect(evaluateStrandedHoldContinuation(classifierInput([orphan("merge")]))).toMatchObject({
      stranded: true,
      candidate: true,
      reason: "ready",
    });
  });

  it("an active task row of every active state still is live work", () => {
    for (const state of ACTIVE_WORKFLOW_WORK_ITEM_STATES) {
      expect(evaluateStrandedHoldContinuation(classifierInput([orphan("task", { state })]))).toMatchObject({
        candidate: false,
        reason: "active-continuation",
      });
    }
  });

  it("an armed unleased TASK row keeps its place in the front — the fix never un-counts the armed queue", () => {
    expect(evaluateStrandedHoldContinuation(classifierInput([orphan("task", { state: "runnable", updatedAt: "2026-01-01T00:00:00.000Z" })])))
      .toMatchObject({ reason: "active-continuation" });
  });

  it("an orphan does not launder a live task claim sitting beside it", () => {
    expect(evaluateStrandedHoldContinuation(classifierInput([orphan("merge"), liveTaskClaim()])))
      .toMatchObject({ candidate: false, reason: "active-continuation" });
  });
});

describe("the seed's advisory pre-check asks the slot question", () => {
  it("reaches the conditional store op when the only active row is a foreign orphan", async () => {
    const seed = vi.fn(async () => ({ seeded: true as const, workItemId: "WI-PLAN" }));
    const store = {
      listWorkflowWorkItemsForTask: async () => [orphan("merge")],
      seedStrandedPlanReviewContinuation: seed,
    } as unknown as TaskStore;

    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), { atomic: true });
    expect(result).toMatchObject({ seeded: true, workItemId: "WI-PLAN" });
    expect(seed).toHaveBeenCalledTimes(1);
    // The row it installs is the task continuation the index constrains.
    expect(seed.mock.calls[0][0]).toMatchObject({ kind: "task", state: "runnable", nodeId: PLAN_REVIEW_GROUP_ID });
  });

  it("still refuses the seed on a live task claim, and the refusal carries its honest token", async () => {
    const seed = vi.fn(async () => ({ seeded: true as const, workItemId: "WI-PLAN" }));
    const store = {
      listWorkflowWorkItemsForTask: async () => [liveTaskClaim()],
      seedStrandedPlanReviewContinuation: seed,
    } as unknown as TaskStore;

    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), { atomic: true });
    expect(result).toMatchObject({ seeded: false, reason: "active-continuation" });
    expect(seed).not.toHaveBeenCalled();
  });

  it("refuses nothing that the store would refuse differently — pre-check and store consume one predicate", async () => {
    // The pre-check is advisory and returns BEFORE the store, so a second opinion here is the RUFU-466 drift
    // shape. Asserted by parity: the pre-check's decision for each foreign kind equals the classifier's.
    for (const kind of FOREIGN_KINDS) {
      const seed = vi.fn(async () => ({ seeded: true as const, workItemId: "WI-PLAN" }));
      const store = {
        listWorkflowWorkItemsForTask: async () => [orphan(kind)],
        seedStrandedPlanReviewContinuation: seed,
      } as unknown as TaskStore;
      const seeded = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), { atomic: true });
      const classified = evaluateStrandedHoldContinuation(classifierInput([orphan(kind)]));
      expect(seeded.seeded).toBe(classified.reason === "ready");
    }
  });
});

describe("the release gate's granting read consumes the same predicate", () => {
  /*
  This read has the OPPOSITE polarity — a matching row GRANTS a hold→WIP release — so it is guarded
  structurally rather than by a full gate fixture: what must not come back is a state-only spelling that
  lets a foreign-kind row authorize execution for a card whose Plan Review never ran.
  */
  const source = readFileSync(new URL("../execution/hold-release.ts", import.meta.url), "utf8");
  const seedSource = readFileSync(new URL("../plan-review-continuation.ts", import.meta.url), "utf8");

  it("the granting read filters through the slot predicate", () => {
    expect(source).toContain("occupiesTaskContinuationSlot");
    expect(source).toMatch(/const active = \(await listWorkItemsObs\(pass, store, task\.id\) \?\? \[\]\)\.filter\(\(item\) => occupiesTaskContinuationSlot\(item\)\)/);
  });

  it("neither engine consumer keeps a state-only active-row spelling", () => {
    expect(source).not.toContain("ACTIVE_WORKFLOW_WORK_ITEM_STATES");
    expect(seedSource).not.toContain("ACTIVE_WORKFLOW_WORK_ITEM_STATES");
  });

  it("the predicate is imported, not re-spelled at either seam", () => {
    // A locally rebuilt `kind === "task"` test is a second opinion about the same row.
    expect(seedSource).not.toMatch(/kind === "task"/);
    expect(source).not.toMatch(/item\.kind === "task"/);
  });
});
/*
FNXC:PlannerLogLiveness 2026-12-15-21:16 (RUFU-1325):
The (alive planner, dead lease) shape at the seed surface. MEASURED TRUTH, recorded honestly: the advisory
pre-check excludes a proven-non-live running row (RUFU-1222 clause 6) and the store's in-transaction
partition then retires that row and installs a successor - so WITHOUT a freshness leg the seed WOULD dispose
of a live planner's claim (the second-planner hazard). The optional injected freshness leg closes that: fresh
or unprovable refuses with the existing `active-continuation` token (the bail union is type-linked to consumer
mappings; a new token would be a consumer compile change this card does not ask for), silent past the shared
floor proceeds unchanged, and the caller's own retirePredecessorId is never guarded.
*/
describe("the seed's freshness guard for the (alive planner, dead lease) shape (RUFU-1325)", () => {
  /** The RUFU-1154 row shape at the seed seam: running, triage-owned, lease expired. */
  function lapsedPlannerClaim(): WorkflowWorkItem {
    return orphan("task", {
      id: "WI-task-planner",
      nodeId: PLAN_REVIEW_GROUP_ID,
      state: "running",
      leaseOwner: "triage:RUFU-1315:triage-RUFU-1315-1796297849235-mwnw",
      leaseExpiresAt: new Date(Date.now() - 60 * 60_000).toISOString(),
      sourceColumn: "todo",
      targetColumn: "todo",
    });
  }

  function recordingStore(items: WorkflowWorkItem[]) {
    const seed = vi.fn(async () => ({ seeded: true as const, workItemId: "WI-PLAN" }));
    const store = {
      listWorkflowWorkItemsForTask: async () => items,
      seedStrandedPlanReviewContinuation: seed,
    } as unknown as TaskStore;
    return { store, seed };
  }

  it("without the leg the seed reaches the store op: the hazard is real, measured, and left as today's behavior", async () => {
    const { store, seed } = recordingStore([lapsedPlannerClaim()]);
    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), { atomic: true });
    // Measured: the pre-check excludes the proven-non-live row, so the conditional store op is reached and
    // the in-transaction partition disposes of the row. Default (leg absent) is today's behavior by design.
    expect(result).toMatchObject({ seeded: true });
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it("fresh planner log: the seed refuses with the honest named bail and installs nothing", async () => {
    const { store, seed } = recordingStore([lapsedPlannerClaim()]);
    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), {
      atomic: true,
      plannerLogFreshness: async () => Date.now() - 60_000,
    });
    expect(result).toMatchObject({ seeded: false, reason: "active-continuation" });
    expect(seed).not.toHaveBeenCalled();
  });

  it("unprovable planner log: refuse too - unprovable is never a disposed claim", async () => {
    const { store, seed } = recordingStore([lapsedPlannerClaim()]);
    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), {
      atomic: true,
      plannerLogFreshness: async () => undefined,
    });
    expect(result).toMatchObject({ seeded: false, reason: "active-continuation" });
    expect(seed).not.toHaveBeenCalled();
  });

  it("silent past the shared floor: a genuinely abandoned planner is still recovered", async () => {
    const { store, seed } = recordingStore([lapsedPlannerClaim()]);
    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), {
      atomic: true,
      plannerLogFreshness: async () => Date.now() - 41 * 60_000,
    });
    expect(result).toMatchObject({ seeded: true });
    expect(seed).toHaveBeenCalledTimes(1);
  });

  it("a non-planning owner is never guarded by the triage log (discriminator excludes it)", async () => {
    // Executor-owned lapsed row: the freshness leg is not consulted, and the seed behaves as today.
    const { store, seed } = recordingStore([orphan("task", {
      id: "WI-task-exec",
      nodeId: PLAN_REVIEW_GROUP_ID,
      state: "running",
      leaseOwner: "executor:run-1315",
      leaseExpiresAt: new Date(Date.now() - 60 * 60_000).toISOString(),
    })]);
    const freshness = vi.fn(async () => Date.now() - 60_000);
    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), {
      atomic: true,
      plannerLogFreshness: freshness,
    });
    expect(freshness).not.toHaveBeenCalled();
    expect(result).toMatchObject({ seeded: true });
  });

  it("the caller's own predecessor is retired by the handoff, never guarded", async () => {
    const { store, seed } = recordingStore([lapsedPlannerClaim()]);
    const result = await seedPreReleasePlanReviewContinuation(store, task(), workflowIr(), {
      atomic: true,
      retirePredecessorId: "WI-task-planner",
      plannerLogFreshness: async () => Date.now() - 60_000,
    });
    // The spec-complete handoff retires its OWN row; a fresh log must not block the designed transition.
    expect(result).toMatchObject({ seeded: true });
    expect(seed).toHaveBeenCalledTimes(1);
  });
});