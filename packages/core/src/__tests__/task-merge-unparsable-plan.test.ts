/*
FNXC:StepSyncDiagnostics 2026-12-15-09:50 (RUFU-577):
The pure-function ordering matrix for the fail-closed unparsable-plan arm of `getTaskMergeBlocker`.

WHY PURE AND NOT THROUGH A STORE: the record this arm keys on (`stepSyncFailure`) is established only
when a read attempt parses a card whose persisted `steps` are empty - which is exactly the shape the
`task has incomplete steps` arm (gated on `task.steps.length > 0`) cannot name. Production overlap is
therefore impossible BY CONSTRUCTION, and the ordering question "which arm wins when both facts are
present" is a property of this classifier's arm order, provable on fixtures alone. The store-level
surfacing tests (reads) pin the half the store CAN produce; this file pins the half it cannot.

WHAT IS PINNED:
  - the arm fires on the derived field alone and returns the exported constant (never a prose variant),
  - every arm that names a MORE SPECIFIC truth still wins (column identity, content holds, pause,
    blocking status), so the new arm cannot steal a refusal it knows nothing about,
  - the incomplete-steps arm wins in the pure-function shape (documented, not producible in production),
  - the sentence is DISTINCT from the pre-merge not-run family: neither the `===` classifier nor the
    wrap-aware `includes` classifier can mistake it for the deferrable gate sentence,
  - a card that parses fine is byte-identical to before this change (no field, no new refusal).
*/
import { describe, expect, it } from "vitest";
import type { Task } from "../types.js";
import {
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  UNPARSABLE_STEP_PLAN_BLOCKER,
  getTaskMergeBlocker,
  isPreMergeStepsNotRunBlocker,
  isUnparsableStepPlanBlocker,
} from "../merge/task-merge.js";
import type { TaskStepSyncFailure } from "../tasks/step-sync-failure.js";

/** A clean in-review merge candidate: the shape every arm below starts from. */
function mergeCandidate(column = "in-review"): Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults"> {
  return { column, paused: false, status: null, error: null, steps: [], workflowStepResults: [] } as never;
}

const FAILURE: TaskStepSyncFailure = {
  taskId: "RUFU-577",
  promptPath: "/repo/.fusion/tasks/RUFU-577/PROMPT.md",
  message: "step heading violates the numbering rule at line 42",
  code: "step-numbering",
  line: 42,
  heading: "### Step 9: Skipped numbers",
};

function withFailure(task: Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults">) {
  return { ...task, stepSyncFailure: FAILURE } as never;
}

describe("getTaskMergeBlocker: the unparsable-plan arm (RUFU-577)", () => {
  it("refuses a card whose derived record says its plan cannot be read", () => {
    expect(getTaskMergeBlocker(withFailure(mergeCandidate()))).toBe(UNPARSABLE_STEP_PLAN_BLOCKER);
  });

  it("leaves a card that parsed fine byte-identical (no field, no refusal)", () => {
    expect(getTaskMergeBlocker(mergeCandidate())).toBeUndefined();
  });

  it("returns the exported constant, so no consumer matches the sentence by literal", () => {
    const blocker = getTaskMergeBlocker(withFailure(mergeCandidate()));
    expect(blocker).toBe(UNPARSABLE_STEP_PLAN_BLOCKER);
    expect(isUnparsableStepPlanBlocker(blocker)).toBe(true);
    expect(isUnparsableStepPlanBlocker(undefined)).toBe(false);
    expect(isUnparsableStepPlanBlocker("task has incomplete steps")).toBe(false);
  });

  it("is DISTINCT from the pre-merge not-run family under both classifiers", () => {
    // The `===` classifier and the wrap-aware `includes` classifier must both keep answering false for
    // this sentence: the not-run family is deferrable/reseed-able, an unparsable plan never is.
    expect(isPreMergeStepsNotRunBlocker(UNPARSABLE_STEP_PLAN_BLOCKER)).toBe(false);
    expect(UNPARSABLE_STEP_PLAN_BLOCKER.includes(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)).toBe(false);
    expect(isPreMergeStepsNotRunBlocker(PRE_MERGE_STEPS_NOT_RUN_BLOCKER)).toBe(true);
  });

  it("pure-function shape: the incomplete-steps arm wins when both facts are present", () => {
    /*
    Documented, NOT producible through a store read: the record exists only for a card whose persisted
    `steps` are empty, and this arm is gated on `task.steps.length > 0`. The fixture states the
    classifier's order as a property of this function: incomplete steps is the older, more specific
    obligation arm and keeps answering.
    */
    const both = {
      ...(mergeCandidate() as object),
      steps: [{ id: "s1", label: "Step 1", status: "pending" }],
      stepSyncFailure: FAILURE,
    } as never;
    expect(getTaskMergeBlocker(both)).toBe("task has incomplete steps");
  });

  it("yields to the plan gate: a blocking `awaiting-approval` status names itself first", () => {
    const planGate = { ...(mergeCandidate() as object), status: "awaiting-approval", error: "spec awaiting user approval" } as never;
    const blocker = getTaskMergeBlocker(withFailure(planGate));
    expect(blocker).toContain("awaiting-approval");
    expect(blocker).not.toBe(UNPARSABLE_STEP_PLAN_BLOCKER);
  });

  it("yields to every more-specific arm: pause, column identity, content holds", () => {
    expect(getTaskMergeBlocker(withFailure({ ...(mergeCandidate() as object), paused: true } as never))).toBe("task is paused");
    expect(getTaskMergeBlocker(withFailure(mergeCandidate("todo")))).toContain("must be in 'in-review'");
    const crossRepo = { ...(mergeCandidate() as object), targetRepository: "other/repo" } as never;
    expect(getTaskMergeBlocker(withFailure(crossRepo))).toContain("targetRepository");
  });

  it("outranks the pre-merge approval block: an unreadable plan is refused before gate bookkeeping", () => {
    /*
    A card whose plan cannot be read never reaches the gate bookkeeping arms below: the not-run repair
    lane reseeds gates against a plan no gate, reviewer or scheduler has ever seen, so the parse
    refusal is the honest first answer. `awaiting-approval` (the plan gate) stays above it because a
    blocking status names a more specific truth than an unreadable plan.
    */
    const failedGate = {
      ...(mergeCandidate() as object),
      workflowStepResults: [
        { stepId: "code-review", status: "failed", verdict: "REVISE" },
      ],
    } as never;
    expect(getTaskMergeBlocker(withFailure(failedGate))).toBe(UNPARSABLE_STEP_PLAN_BLOCKER);
  });
});