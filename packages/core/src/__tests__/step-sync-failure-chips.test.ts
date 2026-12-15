/*
FNXC:StepSyncDiagnostics 2026-12-15-10:25 (RUFU-577):
The chip-side invariants of the derived `stepSyncFailure` record, at the classifier seam (no store
required): the review-lane branch of `deriveTaskStallReason` must quote the merge door's OWN unparsable-
plan refusal under the EXISTING `merge-blocker` code (no new stall code is added - Step 6's wording
contract), suppression must still suppress, and a malformed card OUTSIDE the review lane must NOT grow
a `merge-blocker` chip it cannot honestly carry.

These are the pure half of the RUFU-577 invariant set; the store-read surfacing, opt-out and no-drift
halves live in postgres/step-sync-failure-surfaces.pg.test.ts.
*/
import { describe, expect, it } from "vitest";
import type { Task } from "../types.js";
import { deriveTaskStallReason } from "../tasks/task-stall-reason.js";
import { UNPARSABLE_STEP_PLAN_BLOCKER, getTaskMergeBlocker } from "../merge/task-merge.js";
import type { TaskStepSyncFailure } from "../tasks/step-sync-failure.js";

const FAILURE: TaskStepSyncFailure = {
  code: "out-of-range",
  message: "depends label 9 names no heading in this document",
  taskId: "RUFU-577",
  promptPath: "/repo/.fusion/tasks/RUFU-577/PROMPT.md",
  line: 42,
  heading: "### Step 2 (depends: 9): Two",
  stepPosition: 3,
  totalSteps: 4,
  recordedAt: new Date(0).toISOString(),
};

function reviewCandidate(): StallableTaskFixture {
  return {
    column: "in-review",
    paused: false,
    status: null,
    error: null,
    steps: [],
    workflowStepResults: [],
  } as never;
}

type StallableTaskFixture = Pick<Task, "column" | "paused" | "status" | "error" | "steps" | "workflowStepResults">;

describe("RUFU-577: the refused card's chip quotes the door (RUFU-577)", () => {
  it("answers merge-blocker with the door's own unparsable-plan sentence", async () => {
    const task = { ...reviewCandidate(), stepSyncFailure: FAILURE } as never;
    // The chip and the door are ONE authority: the same sentence, produced by the same classifier.
    const door = getTaskMergeBlocker(task);
    expect(door).toBe(UNPARSABLE_STEP_PLAN_BLOCKER);
    const chip = await deriveTaskStallReason(task);
    expect(chip).toBeDefined();
    expect(chip!.code).toBe("merge-blocker");
    expect(chip!.reason).toBe(UNPARSABLE_STEP_PLAN_BLOCKER);
    // Step 6 wording contract: the existing code is reused; no new stall code was added.
    expect(chip!.code).not.toBe("step-sync-failure");
  });

  it("stays silent when the call site suppresses (merge-queued or fresh activity)", async () => {
    const task = { ...reviewCandidate(), stepSyncFailure: FAILURE } as never;
    expect(await deriveTaskStallReason(task, { suppressed: true })).toBeUndefined();
  });

  it("gives a malformed card OUTSIDE the review lane no merge-blocker chip", async () => {
    /*
    The review-lane branch is the only consumer of the door's answer, so a refused card parked in a
    planning lane surfaces the derived field (the card face and the API row) and the escalated error,
    but NOT a merge-blocker chip. No test may claim otherwise - this case pins that boundary.
    */
    const task = { ...reviewCandidate(), column: "todo", stepSyncFailure: FAILURE } as never;
    const chip = await deriveTaskStallReason(task, { planningColumns: new Set(["todo", "triage"]) });
    expect(chip?.code).not.toBe("merge-blocker");
  });

  it("leaves a card without the derived record exactly as before", async () => {
    expect(await deriveTaskStallReason(reviewCandidate() as never)).toBeUndefined();
  });
});