import { describe, expect, it, vi } from "vitest";
import { computePlanApprovalFingerprint, type Task, type WorkflowStepResult } from "@fusion/core";
import { persistWorkflowStepResultWithOutcome } from "../executor/execute-workflow-graph.js";
import { MAX_UNCHANGED_PLAN_REVIEW_ROUNDS, nextPlanReviewAttemptCount } from "../plan-review-feedback-history.js";

/*
FNXC:PlanReviewArtifactIdentity 2026-11-21-19:21 (RUFU-954):
The invariant this card ships, stated once so every case below is a leg of it and not a
free-floating assertion:

  The durable Plan Review attempt counter advances on a terminal `REVISE` only when the plan
  artifact differs from the artifact of the last comparable Plan Review round in the same episode.

Three properties have to hold together, and each is a way the fix silently regresses if dropped:
  - an unchanged artifact does not bill  -> the eleven frozen cards stop being charged;
  - a changed artifact still bills       -> the ceiling stays a real ceiling, not "billing off";
  - an unknown identity still bills      -> an un-instrumented history cannot launder a budget.

The branch (`fusion/stas-400-plan-review-unchanged-artifact-charge`) pinned the predicate and the
node-hop plumbing. This file adds the two legs it did not reach: the DATA-STATE guarantee of the
digest authority it chose, asserted as that helper's real behavior rather than a hoped-for
property, and PRODUCTION REACHABILITY through the single caller that bills, so the invariant
cannot be true of a helper and false of the board.
*/

const PLAN_REVIEW = "plan-review";

function revise(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: PLAN_REVIEW,
    workflowStepName: "Plan Review",
    phase: "pre-merge",
    source: "optional-group",
    status: "failed",
    verdict: "REVISE",
    startedAt: "attempt-a",
    completedAt: "2026-11-11T10:00:00.000Z",
    ...overrides,
  } as WorkflowStepResult;
}

describe("Plan Review unchanged-artifact charge: data states of the chosen digest authority", () => {
  /*
   * RUFU-954 reuses `computePlanApprovalFingerprint` rather than inventing a third hash. That is a
   * commitment with observable consequences, so it is asserted as THIS helper's guarantee: it strips
   * per-line trailing whitespace and the two deterministically injected sections, and it does NOT
   * fold CRLF. A test that merely asserted "cosmetic differences are ignored" would pass against a
   * helper that normalizes far more than this one does, and would hide the case that legitimately
   * bills. Each test name states which side of that line it sits on.
   */
  const BASE_PROMPT = "# Task\n\n## Steps\n\n### Step 0: Preflight\n\n- measure it\n";

  it("treats a trailing-whitespace-only difference as the SAME artifact, so it does not bill", () => {
    const withTrailingSpace = BASE_PROMPT.replace("- measure it\n", "- measure it   \n") + "\n\n  ";
    expect(computePlanApprovalFingerprint(withTrailingSpace)).toBe(computePlanApprovalFingerprint(BASE_PROMPT));

    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: computePlanApprovalFingerprint(BASE_PROMPT), planReviewAttemptCount: 4 }),
      revise({ startedAt: "attempt-b", planReviewArtifactFingerprint: computePlanApprovalFingerprint(withTrailingSpace) }),
    )).toBe(4);
  });

  it("treats a generated-section-only difference as the SAME artifact, so the hygiene pass cannot bill a round", () => {
    // FN-8008 injects `## Original Description` after the planner writes the spec. If that injection
    // were part of the identity, the pipeline would spend one of the card's own turns on its own byte.
    const injected = `${BASE_PROMPT}\n## Original Description\n\n<!-- fusion-original-description:start -->\ntransferred by the operator\n<!-- fusion-original-description:end -->\n`;
    expect(computePlanApprovalFingerprint(injected)).toBe(computePlanApprovalFingerprint(BASE_PROMPT));

    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: computePlanApprovalFingerprint(BASE_PROMPT), planReviewAttemptCount: 4 }),
      revise({ startedAt: "attempt-b", planReviewArtifactFingerprint: computePlanApprovalFingerprint(injected) }),
    )).toBe(4);
  });

  it("treats a CRLF line-ending difference as a DIFFERENT artifact, so it does bill", () => {
    // Stated plainly because it is the opposite of the two cases above and is the honest cost of
    // reusing this authority: computePlanApprovalFingerprint strips trailing spaces and tabs only,
    // so a `\r` survives into the digest and is not the same plan under this rule.
    const crlf = BASE_PROMPT.replace(/\n/g, "\r\n");
    expect(computePlanApprovalFingerprint(crlf)).not.toBe(computePlanApprovalFingerprint(BASE_PROMPT));

    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: computePlanApprovalFingerprint(BASE_PROMPT), planReviewAttemptCount: 4 }),
      revise({ startedAt: "attempt-b", planReviewArtifactFingerprint: computePlanApprovalFingerprint(crlf) }),
    )).toBe(5);
  });

  it("bills when a real edit lands between two rounds, even though one reviewer position repeated", () => {
    // The comparison subject is artifact content, never reviewer prose: prose is not in the digest.
    const edited = BASE_PROMPT.replace("- measure it\n", "- measure it twice\n");
    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: computePlanApprovalFingerprint(BASE_PROMPT), planReviewAttemptCount: 2 }),
      revise({ startedAt: "attempt-b", planReviewArtifactFingerprint: computePlanApprovalFingerprint(edited) }),
    )).toBe(3);
  });
});

describe("Plan Review unchanged-artifact charge: verdict states keep their billing", () => {
  const ID = computePlanApprovalFingerprint("# same bytes\n");

  it("never advances on APPROVE, even over an artifact a previous REVISE already rejected", () => {
    const previous = revise({ planReviewArtifactFingerprint: ID, planReviewAttemptCount: 7 });
    expect(nextPlanReviewAttemptCount(previous, revise({
      startedAt: "attempt-b", status: "passed", verdict: "APPROVE", planReviewArtifactFingerprint: ID,
    }))).toBe(7);
  });

  it("never advances on APPROVE_WITH_NOTES", () => {
    const previous = revise({ planReviewArtifactFingerprint: ID, planReviewAttemptCount: 7 });
    expect(nextPlanReviewAttemptCount(previous, revise({
      startedAt: "attempt-b", status: "passed", verdict: "APPROVE_WITH_NOTES", planReviewArtifactFingerprint: ID,
    }))).toBe(7);
  });

  it("never advances on a provider or transport failure that authored no REVISE", () => {
    // FN-7977: a failed round with no verdict is not a revision the planner got to make.
    const previous = revise({ planReviewArtifactFingerprint: ID, planReviewAttemptCount: 7 });
    expect(nextPlanReviewAttemptCount(previous, revise({
      startedAt: "attempt-b", status: "failed", verdict: undefined, planReviewArtifactFingerprint: ID,
    }))).toBe(7);
  });

  it("bills a failed row that DID author a REVISE over changed bytes, which is what it does today", () => {
    const edited = computePlanApprovalFingerprint("# different bytes\n");
    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: ID, planReviewAttemptCount: 7 }),
      revise({ startedAt: "attempt-b", planReviewArtifactFingerprint: edited }),
    )).toBe(8);
  });

  it("stays idempotent when the same terminal attempt is written twice over identical bytes", () => {
    // Two independent reasons to hold the count: same startedAt (same attempt) and unchanged artifact.
    const row = revise({ planReviewArtifactFingerprint: ID, planReviewAttemptCount: 3 });
    expect(nextPlanReviewAttemptCount(row, revise({ planReviewArtifactFingerprint: ID }))).toBe(3);
  });

  it("bills nothing for a review that refused before it could see the artifact, and records no identity", () => {
    /*
     * A missing, unreadable, or whitespace-only PROMPT.md fails closed at execute-workflow-step.ts:411,
     * which sits BEFORE the identity line at :642, so a refused round provably carries no identity.
     * It also carries no `REVISE`, and a non-revision never bills: a card must not spend a turn on a
     * round the reviewer was not allowed to perform. The recorded-identity half is pinned by
     * `plan-review-artifact-fingerprint-plumbing.test.ts` ("omits an absent artifact identity").
     */
    const refused = {
      workflowStepId: PLAN_REVIEW, workflowStepName: "Plan Review", phase: "pre-merge" as const,
      source: "optional-group" as const, status: "failed" as const, startedAt: "attempt-b",
    } as WorkflowStepResult;
    expect(refused.planReviewArtifactFingerprint).toBeUndefined();
    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: ID, planReviewAttemptCount: 6 }), refused,
    )).toBe(6);
  });
});

/*
FNXC:PlanReviewUnbilledRound 2026-11-30-07:18 (RUFU-954):
The exemption this card adds is itself bounded, and these cases ARE that bound rather than a
restatement of it: the run lengths are derived from MAX_UNCHANGED_PLAN_REVIEW_ROUNDS, so widening the
constant cannot leave this suite green while quietly widening the exemption. Nothing else catches an
unbounded version of this shape today - the convergence ladder's `repeat-unchanged` rung is
Code-Review-only because its `reviewInputSignature` keys on `reviewInputFingerprint` (which a plan row
provably never carries) and on `repositoryReviewOutcomes` (which a plan row also has none of);
widening that signature is closed off because its values are stored remediation-claim witnesses that
outlive a deploy (`persisted-signatures-are-storable.test.ts`); and routing a plan round through the
ladder would author `awaitingApprovalReason: "code-review-non-convergence"` on a plan card. The bound
is therefore code-owned, exactly as RUFU-1100 made the tip-advance rebuild bound a constant rather
than a knob a wedged project could turn up.
*/
describe("Plan Review unchanged-artifact exemption is bounded by its own lapse ceiling", () => {
  const ID = computePlanApprovalFingerprint("# Task\n\n## Steps\n\n### Step 0: Preflight\n\n- one frozen artifact, refused round after round\n");
  const prior = (fingerprint: string) => revise({ planReviewArtifactFingerprint: fingerprint });
  // priorAttempts is stored newest-first, and the row itself carries the same identity, so `priors(n)`
  // means n earlier rounds rejected these bytes and the incoming round is the (n + 2)-th look at them.
  const priors = (n: number) => Array.from({ length: n }, () => prior(ID));

  it("holds the count on the LAST free round over one identical artifact", () => {
    const previous = revise({
      planReviewArtifactFingerprint: ID,
      planReviewAttemptCount: 3,
      priorAttempts: priors(MAX_UNCHANGED_PLAN_REVIEW_ROUNDS - 1),
    });
    expect(nextPlanReviewAttemptCount(previous, revise({ startedAt: "attempt-free", planReviewArtifactFingerprint: ID })))
      .toBe(3);
  });

  it("bills the round that passes the lapse ceiling, so a no-progress card still terminates", () => {
    const previous = revise({
      planReviewArtifactFingerprint: ID,
      planReviewAttemptCount: 3,
      priorAttempts: priors(MAX_UNCHANGED_PLAN_REVIEW_ROUNDS),
    });
    expect(nextPlanReviewAttemptCount(previous, revise({ startedAt: "attempt-lapsed", planReviewArtifactFingerprint: ID })))
      .toBe(4);
  });

  it("restarts the allowance when the artifact really moves, so the bound is per artifact and not per card", () => {
    const EDITED = computePlanApprovalFingerprint("# Task\n\n## Steps\n\n### Step 0: Preflight\n\n- measured differently\n");
    // The move itself bills: what the reviewer read is not what the last round rejected.
    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: ID, planReviewAttemptCount: 6, priorAttempts: priors(MAX_UNCHANGED_PLAN_REVIEW_ROUNDS) }),
      revise({ startedAt: "attempt-moved", planReviewArtifactFingerprint: EDITED }),
    )).toBe(7);
    // The round after the move is free again, because the run over the NEW bytes has only just begun.
    expect(nextPlanReviewAttemptCount(
      revise({ planReviewArtifactFingerprint: EDITED, planReviewAttemptCount: 7, priorAttempts: priors(MAX_UNCHANGED_PLAN_REVIEW_ROUNDS) }),
      revise({ startedAt: "attempt-after-move", planReviewArtifactFingerprint: EDITED }),
    )).toBe(7);
  });

  it("charges every round past the ceiling, so the free allowance is bounded and never laundering", () => {
    // Six rounds over one artifact, from a history that has been refusing them since before the field.
    let count = 0;
    let freeRounds = 0;
    for (let round = 1; round <= 6; round += 1) {
      const previous = revise({
        planReviewArtifactFingerprint: ID,
        planReviewAttemptCount: count,
        priorAttempts: priors(round - 1),
      });
      const next = nextPlanReviewAttemptCount(previous, revise({
        startedAt: `attempt-${round}`,
        planReviewArtifactFingerprint: ID,
      }));
      if (next === count) freeRounds += 1;
      expect(next).toBe(count + (next === count ? 0 : 1));
      count = next;
    }
    // Exactly the ceiling is free; the rest are billed, and none of them is ever a double charge.
    expect(freeRounds).toBe(MAX_UNCHANGED_PLAN_REVIEW_ROUNDS);
    expect(count).toBe(6 - MAX_UNCHANGED_PLAN_REVIEW_ROUNDS);
  });
});

describe("Plan Review unchanged-artifact charge is reachable through the single production caller", () => {
  /*
   * `nextPlanReviewAttemptCount` has exactly one production caller: buildWorkflowStepResultPatch,
   * reached only through persistWorkflowStepResultWithOutcome's fenced write. A helper-only suite
   * would stay green if that call were disconnected, so the persisted row is the assertion here.
   */
  function buildHarness(task: Task) {
    const store = {
      getTask: vi.fn(async () => task),
      updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch) as Task),
      updateTaskAtomic: vi.fn(async (_id: string, compute: (current: Task) => Partial<Task> | null) => {
        const patch = compute(task);
        if (patch) Object.assign(task, patch);
        return task;
      }),
      isBackendMode: vi.fn(() => false),
      recordAgentActivity: vi.fn(async () => undefined),
    };
    return {
      store,
      getRunContextFor: () => undefined,
      // Only reached when the result satisfies Plan Review on a backend store; these cases assert a
      // REVISE against a non-backend store, so the artifact read stays a declared no-op here.
      readTaskArtifact: async () => "# prompt\n",
    } as never;
  }

  function taskWith(results: WorkflowStepResult[]): Task {
    return { id: "RUFU-954", column: "in-review", workflowStepResults: results } as Task;
  }

  it("persists an unbilled count and the artifact identity when the round reviewed the same bytes", async () => {
    const identity = computePlanApprovalFingerprint("# the plan nobody edited\n");
    const task = taskWith([
      // This is what production actually hands the caller at the terminal write: this attempt's own
      // pending lease, which carries the previous terminal round's identity only through priorAttempts.
      {
        workflowStepId: PLAN_REVIEW, workflowStepName: "Plan Review", phase: "pre-merge",
        source: "optional-group", status: "pending", startedAt: "attempt-b", planReviewAttemptCount: 5,
        priorAttempts: [{
          workflowStepId: PLAN_REVIEW, workflowStepName: "Plan Review", status: "failed",
          verdict: "REVISE", startedAt: "attempt-a", planReviewArtifactFingerprint: identity,
        }],
      } as WorkflowStepResult,
    ]);

    const outcome = await persistWorkflowStepResultWithOutcome(buildHarness(task), task.id, revise({
      startedAt: "attempt-b", planReviewArtifactFingerprint: identity,
    }) as WorkflowStepResult);

    expect(outcome.disposition).toBe("applied");
    const persisted = task.workflowStepResults?.find((r) => r.workflowStepId === PLAN_REVIEW);
    expect(persisted?.planReviewAttemptCount).toBe(5);
    expect(persisted?.planReviewArtifactFingerprint).toBe(identity);
  });

  it("persists a count advanced by exactly one when the round reviewed different bytes", async () => {
    const seenBefore = computePlanApprovalFingerprint("# the plan as it was\n");
    const seenNow = computePlanApprovalFingerprint("# the plan the planner actually revised\n");
    const task = taskWith([{
      workflowStepId: PLAN_REVIEW, workflowStepName: "Plan Review", phase: "pre-merge",
      source: "optional-group", status: "pending", startedAt: "attempt-b", planReviewAttemptCount: 5,
      priorAttempts: [{
        workflowStepId: PLAN_REVIEW, workflowStepName: "Plan Review", status: "failed",
        verdict: "REVISE", startedAt: "attempt-a", planReviewArtifactFingerprint: seenBefore,
      }],
    } as WorkflowStepResult]);

    const outcome = await persistWorkflowStepResultWithOutcome(buildHarness(task), task.id, revise({
      startedAt: "attempt-b", planReviewArtifactFingerprint: seenNow,
    }) as WorkflowStepResult);

    expect(outcome.disposition).toBe("applied");
    expect(task.workflowStepResults?.find((r) => r.workflowStepId === PLAN_REVIEW)?.planReviewAttemptCount).toBe(6);
  });

  it("bills the first round of a card whose history predates the field entirely", async () => {
    // Every one of the eleven frozen cards is this shape. Absence of identity must never read as
    // equality, or an un-instrumented past would hand every card a free budget it never earned.
    const task = taskWith([{
      workflowStepId: PLAN_REVIEW, workflowStepName: "Plan Review", phase: "pre-merge",
      source: "optional-group", status: "pending", startedAt: "attempt-b", planReviewAttemptCount: 9,
    } as WorkflowStepResult]);

    await persistWorkflowStepResultWithOutcome(buildHarness(task), task.id, revise({
      startedAt: "attempt-b", planReviewArtifactFingerprint: computePlanApprovalFingerprint("# a plan\n"),
    }) as WorkflowStepResult);

    expect(task.workflowStepResults?.find((r) => r.workflowStepId === PLAN_REVIEW)?.planReviewAttemptCount).toBe(10);
  });
});
