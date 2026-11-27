import { describe, expect, it } from "vitest";
import {
  countRunningAgentTasks,
  deriveRunningAgentCounts,
  enrichRunningAgentTaskShapeFromFlags,
  isFailedWipPark,
  isRunningAgentTask,
  isWaitingAgentTask,
  runningAgentTaskHoldReasons,
} from "../agents/live-agent-count.js";
import { isFailedWipPark as isFailedWipParkGate, isRunningAgentTask as isRunningAgentTaskGate, runningAgentTaskHoldReasons as runningAgentTaskHoldReasonsGate } from "../index.gate.js";
import { isFailedWipPark as isFailedWipParkFull, runningAgentTaskHoldReasons as runningAgentTaskHoldReasonsFull } from "../index.js";
import { PLAN_REVIEW_LEASE_STALENESS_MS } from "../workflows/workflow-step-results.js";
import type { RunningAgentTaskShape, RunningAgentHoldReason } from "../agents/live-agent-count.js";

function task(overrides: Partial<RunningAgentTaskShape> & Pick<RunningAgentTaskShape, "column">): RunningAgentTaskShape {
  return { columnTerminalKind: "none", ...overrides };
}

describe("live agent count predicates", () => {
  /*
  FNXC:CapacitySlotLeak 2026-09-19-04:07:
  A planning claim is a live agent only while a planner session is live. The lane is NOT the
  discriminator: planning is dispatched from the intake lane and from the hold lane alike, so lane
  membership cannot separate a running planner from the durable remains of a dead one. The flag-less
  case is the documented legacy fallback for callers that cannot observe planner sessions (dashboard
  footer, CLI, the synchronous semaphore leak valve). The incident this pins: orphaned
  `status:"planning"` rows held every project slot, so the planner throttled itself (677
  "Plan throttled by running-agent cap" lines; 258 with `claimed=2, processing=0`).
  */
  it("counts a planner in every non-terminal lane only while a planner session is live", () => {
    expect(isRunningAgentTask(task({ column: "todo", status: "planning", planningIsLive: true }))).toBe(true);
    expect(isRunningAgentTask(task({ column: "ideas", status: "planning", planningIsLive: true }))).toBe(true);
    // No planner session behind the status: the card must not hold a capacity slot in ANY lane.
    expect(isRunningAgentTask(task({ column: "todo", status: "planning", planningIsLive: false }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "ideas", status: "planning", planningIsLive: false }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, status: "planning", planningIsLive: false }))).toBe(false);
    expect(countRunningAgentTasks([
      task({ column: "todo", status: "planning", planningIsLive: false }),
      task({ column: "todo", status: "planning", planningIsLive: true }),
    ])).toBe(1);
    // Flag-less legacy callers keep the historical count; pause still excludes the card.
    expect(isRunningAgentTask(task({ column: "todo", status: "planning" }))).toBe(true);
    expect(isRunningAgentTask(task({ column: "ideas", status: "planning", paused: true }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "ideas", status: "planning", userPaused: true }))).toBe(false);
  });

  it("counts unpaused WIP cards as running without requiring sessionFile", () => {
    // sessionFile is not a DB/board field; WIP membership + not paused is the production signal.
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true }))).toBe(true);
    expect(isRunningAgentTask(task({ column: "working", columnCountsTowardWip: true }))).toBe(true);
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, sessionFile: "/tmp/run" }))).toBe(true);
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, checkedOutBy: "agent-a" }))).toBe(true);
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, paused: true }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, userPaused: true }))).toBe(false);
  });

  it("keeps an externally blocked non-terminal card as a holder but never as waiting work", () => {
    const externalBlock = {
      origin: "host-environment" as const,
      code: "ENOSPC",
      message: "no space left on device, write",
      source: "agent-declaration" as const,
      blockedAt: "2026-08-28T04:01:00.000Z",
      resume: { column: "in-progress", currentStep: 6, worktree: "/worktrees/fn-209", branch: "fusion/fn-209" },
    };
    const blockedWip = task({ column: "in-progress", columnCountsTowardWip: true, status: "blocked", paused: true, externalBlock });
    const blockedHold = task({ column: "todo", columnIsIntakeOrHold: true, status: "blocked", paused: true, externalBlock });

    expect(isRunningAgentTask(blockedWip)).toBe(true);
    expect(isRunningAgentTask(blockedHold)).toBe(true);
    expect(countRunningAgentTasks([blockedWip, blockedHold])).toBe(2);
    expect(isWaitingAgentTask(blockedWip)).toBe(false);
    expect(isWaitingAgentTask(blockedHold)).toBe(false);
  });

  /*
  FNXC:ExternalBlock 2026-10-19-20:18 (RUFU-374):
  The freeze keeps a `maxConcurrent` slot only while it protects a checkout Retry resumes into.
  Measured 2026-09-27T17:0xZ: AIWO-130/AIWO-132 (source `session-failure`) and BANKS-096/BANKS-097
  (source `agent-declaration`, one of them "STOP at Step 0 … with zero writes") all carried
  `checked_out_by=''`, no `worktree` value and no checkout lease, and their two slots froze both
  projects with `claimed=2, processing=0` printed 82 370 times.

  These four arms are the contract: the flagless shape still freezes a two-slot project (the
  negative proof, and the guarantee every dashboard/CLI/leak-valve caller keeps byte-identically);
  a card whose checkout could not be proven still holds; a card proven to own nothing protectable
  releases; and a released card never re-enters capacity as waiting work.
  */
  describe("an external block releases its running-agent slot only on checkout proof", () => {
    const freeze = (code: string, worktree?: string) => ({
      origin: "credentials" as const,
      code,
      message: `Unable to select a usable model (${code})`,
      source: "session-failure" as const,
      blockedAt: "2026-09-23T00:00:00.000Z",
      resume: { column: "in-progress", currentStep: 0, ...(worktree ? { worktree } : {}) },
    });
    /** The production shape: WIP lane, durable freeze patch applied, no checkout lease. */
    const blocked = (overrides: Partial<RunningAgentTaskShape> = {}): RunningAgentTaskShape => task({
      column: "in-progress",
      columnCountsTowardWip: true,
      status: "blocked",
      paused: true,
      externalBlock: freeze("CREDENTIALS"),
      ...overrides,
    });
    const eligible = () => task({ column: "todo", columnIsIntakeOrHold: true });
    const admits = (maxConcurrent: number, tasks: readonly RunningAgentTaskShape[]) =>
      countRunningAgentTasks(tasks) < maxConcurrent;

    it("negative proof: two unproven blocked cards freeze a two-slot project", () => {
      const maxConcurrent = 2;
      // Both cards own nothing on disk, yet the flagless predicate — the shape the dashboard
      // footer, the CLI and the synchronous leak valve use — counts them both.
      const frozen = [blocked(), blocked(), eligible()];
      expect(countRunningAgentTasks(frozen)).toBe(maxConcurrent);
      expect(admits(maxConcurrent, frozen)).toBe(false);
      // The eligible card is not what filled the slots: it is neither running nor waiting-blocked.
      expect(countRunningAgentTasks([blocked(), blocked()])).toBe(maxConcurrent);
      // With the proof the same project has both slots back, so the eligible card is admitted.
      expect(admits(maxConcurrent, [
        blocked({ checkoutProvenEmpty: true }),
        blocked({ checkoutProvenEmpty: true }),
        eligible(),
      ])).toBe(true);
    });

    it("keeps holding a blocked card whose checkout is live, dirty, ahead, or simply unproven", () => {
      // A retained checkout that was not proven empty: the FNXC:ExternalBlock 2026-08-28 contract.
      expect(isRunningAgentTask(blocked({ checkoutProvenEmpty: false }))).toBe(true);
      // No proof at all is the same answer — fail-closed, not "assume empty". This is also the
      // arm that forbids inferring checkout absence from a missing `worktree` field: this card has
      // no `worktree` key whatsoever and must STILL hold, because a serialized board row cannot
      // distinguish "no checkout" from "column not fetched".
      expect(isRunningAgentTask(blocked())).toBe(true);
      // The proof is the ONLY downgrade channel: the pure shape deliberately carries no `worktree`
      // field, so a card that really does retain a checkout reaches this arm as `false`/absent
      // (the engine proved it occupied) and can never be released by a missing serialized field.
      expect(isRunningAgentTask(blocked({ checkedOutBy: "agent-a" }))).toBe(true);
    });

    it("releases the slot of a blocked card proven to own no checkout, and only that card's slot", () => {
      expect(isRunningAgentTask(blocked({ checkoutProvenEmpty: true }))).toBe(false);
      // Only the proven card releases; its unproven sibling keeps its own slot.
      expect(countRunningAgentTasks([blocked({ checkoutProvenEmpty: true }), blocked()])).toBe(1);
      // The release is confined to the blocked card: an unblocked WIP card is untouched by the flag
      // plumbing, and a proven block does not make its siblings cheaper either.
      expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true }))).toBe(true);
    });

    it("resolves every blocked card through the blocked arm and never through waiting work", () => {
      // Ordering is load-bearing: the freeze sets `paused: true`, so falling through to the pause
      // arm would release every blocked card, proven or not.
      expect(isRunningAgentTask(blocked({ paused: true }))).toBe(true);
      expect(isRunningAgentTask(blocked({ userPaused: true }))).toBe(true);
      // The arm owns the whole answer: a live gate-session lease cannot re-charge a released slot,
      // because Retry resumes into the checkout, not into a step lease.
      const liveLease = { workflowStepResults: [{ workflowStepId: "code-review", workflowStepName: "Code Review", status: "pending" as const, startedAt: "2026-10-01T00:00:00.000Z" }] };
      expect(isRunningAgentTask(blocked({ ...liveLease }))).toBe(true);
      expect(isRunningAgentTask(blocked({ ...liveLease, checkoutProvenEmpty: true }))).toBe(false);
      // And the released card must not slip back in through the waiting door.
      expect(isWaitingAgentTask(blocked({ checkoutProvenEmpty: true }))).toBe(false);
      expect(isWaitingAgentTask(blocked({ column: "todo", columnIsIntakeOrHold: true, checkoutProvenEmpty: true }))).toBe(false);
    });
  });

  it("does not count failed WIP (or any failed row) as a live capacity holder", () => {
    // Failed parks remain in WIP until rebound/operator action but must free maxWorktrees/maxConcurrent.
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, status: "failed" }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "working", columnCountsTowardWip: true, status: "failed" }))).toBe(false);
    expect(isRunningAgentTask(task({
      column: "in-progress",
      columnCountsTowardWip: true,
      status: "failed",
      workflowStepResults: [{ workflowStepId: "code-review", workflowStepName: "Code Review", status: "pending" as const, startedAt: "2026-08-01T00:00:00.000Z" }],
    }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, status: "failed" }))).toBe(false);
    // Still Waiting only for intake/hold — failed WIP is neither running nor waiting.
    expect(isWaitingAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, status: "failed" }))).toBe(false);
  });

  it("counts only active review/merge statuses and excludes terminal columns", () => {
    for (const status of ["merging", "merging-pr", "merging-fix", "reviewing", "landing", "fixing"]) {
      expect(isRunningAgentTask(task({ column: "review", status, columnIsReviewOrMerge: true }))).toBe(true);
    }
    expect(isRunningAgentTask(task({ column: "review", status: "pending", columnIsReviewOrMerge: true }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "ideas", status: "merging", columnIsReviewOrMerge: false }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "shipped", sessionFile: "/tmp/stale", columnCountsTowardWip: true, columnTerminalKind: "complete" }))).toBe(false);
    expect(isRunningAgentTask(task({ column: "working", columnCountsTowardWip: true, columnTerminalKind: "none" }))).toBe(true);
  });

 it("counts a live pending workflow-step gate lease as running in any non-terminal lane", () => {
    /*
    FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616):
    This fixture used to be `{ status: "pending", startedAt: "2026-07-22T05:00:00.000Z" }` with no
    `leaseOwner` — a fixed date four months stale and nobody who claimed it. Under the old arm that
    counted as a live reviewer forever, which is the leak; the case was therefore asserting the bug
    while naming itself "live". It now states the two facts that make a gate lease live — an owner and
    a `startedAt` inside the staleness floor — against an injected clock, so the assertion is about the
    lease protocol and not about the wall clock on the machine running the test.
    */
    const now = Date.parse("2026-11-27T23:00:00.000Z");
    const fresh = new Date(now - 60_000).toISOString();
    const stale = new Date(now - PLAN_REVIEW_LEASE_STALENESS_MS - 60_000).toISOString();
    const lease = (overrides: Record<string, unknown> = {}) => [
      { workflowStepId: "code-review", workflowStepName: "Code Review", status: "pending" as const, leaseOwner: "run-code-review-1", startedAt: fresh, ...overrides },
    ];
    const pendingCodeReview = lease();
    // In Review: MERGING task + live CODE REVIEW gate must both count (was 1/2).
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: pendingCodeReview }), now)).toBe(true);
    // Planning-lane gate (plan-review) with status cleared to null also counts.
    const pendingPlanReview = [{ workflowStepId: "plan-review", workflowStepName: "Plan Review", status: "pending" as const, leaseOwner: "run-plan-review-1", startedAt: fresh }];
    expect(isRunningAgentTask(task({ column: "todo", columnIsIntakeOrHold: true, workflowStepResults: pendingPlanReview }), now)).toBe(true);
    // A running gate is never Waiting.
    expect(isWaitingAgentTask(task({ column: "todo", columnIsIntakeOrHold: true, workflowStepResults: pendingPlanReview }))).toBe(false);
    // Pause and terminal columns still dominate.
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: pendingCodeReview, paused: true }), now)).toBe(false);
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: pendingCodeReview, userPaused: true }), now)).toBe(false);
    expect(isRunningAgentTask(task({ column: "done", columnTerminalKind: "complete", workflowStepResults: pendingCodeReview }), now)).toBe(false);
    /*
    A `pending` row is only a lease while someone holds it inside the floor. These three shapes are the
    claim-left-behind class RUFU-616 measured: the reviewer died and left the word behind.
    */
    const aged = lease({ startedAt: stale });
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: aged }), now)).toBe(false);
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: lease({ leaseOwner: undefined }) }), now)).toBe(false);
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: lease({ startedAt: undefined }) }), now)).toBe(false);
    // Terminal step records are not live leases.
    const passed = [{ workflowStepId: "code-review", workflowStepName: "Code Review", status: "passed" as const, completedAt: "2026-07-22T05:10:00.000Z" }];
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: passed }), now)).toBe(false);
    const failed = [{ workflowStepId: "code-review", workflowStepName: "Code Review", status: "failed" as const, completedAt: "2026-07-22T05:10:00.000Z" }];
    expect(isRunningAgentTask(task({ column: "in-review", columnIsReviewOrMerge: true, workflowStepResults: failed }), now)).toBe(false);
    /*
    FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616): barrel parity.
    The `engine-core` merge-gate vitest project resolves `@fusion/core` to the REDUCED gate barrel, so
    an export added to `index.ts` but not to `index.gate.ts` is `undefined` inside the gate while lint,
    typecheck and build all stay green. Importing the classifier from both barrels and asserting they
    are the same function is the only cheap check that catches that drift.
    */
    expect(runningAgentTaskHoldReasonsGate).toBeDefined();
    expect(runningAgentTaskHoldReasonsGate).toBe(runningAgentTaskHoldReasonsFull);
    expect(runningAgentTaskHoldReasonsGate(task({ column: "in-progress", columnCountsTowardWip: true }), now)).toEqual(["wip-column-membership"]);
  });

  it("names the holding arm, and the boolean is never louder than the classifier", () => {
    /*
    FNXC:CapacityProofOrBound 2026-11-27-23:02 (RUFU-616):
    `isRunningAgentTask` is a projection over `runningAgentTaskHoldReasons`, and the audit vocabulary
    is only trustworthy while the two cannot disagree. This table is the drift guard: every shape gets
    both answers, and the assertion pins `reasons.length > 0 === isRunningAgentTask` on all of them.
    */
    const now = Date.parse("2026-11-27T23:00:00.000Z");
    const fresh = new Date(now - 60_000).toISOString();
    const cases: Array<{ shape: ReturnType<typeof task>; expected: RunningAgentHoldReason[] }> = [
      { shape: task({ column: "todo", status: "planning", planningIsLive: true }), expected: ["planning-live-probe"] },
      { shape: task({ column: "todo", status: "planning" }), expected: ["planning-no-proof"] },
      { shape: task({ column: "todo", status: "planning", planningIsLive: false }), expected: [] },
      {
        shape: task({
          column: "in-review",
          columnIsReviewOrMerge: true,
          workflowStepResults: [{ workflowStepId: "code-review", workflowStepName: "Code Review", status: "pending", leaseOwner: "run-1", startedAt: fresh }],
        }),
        expected: ["pending-workflow-step-lease"],
      },
      { shape: task({ column: "in-review", columnIsReviewOrMerge: true, status: "merging" }), expected: ["review-merge-lane"] },
      { shape: task({ column: "in-progress", columnCountsTowardWip: true }), expected: ["wip-column-membership"] },
      { shape: task({ column: "in-progress", columnCountsTowardWip: true, status: "failed" }), expected: [] },
      { shape: task({ column: "todo", paused: true, status: "planning", planningIsLive: true }), expected: [] },
    ];
    for (const { shape, expected } of cases) {
      const reasons = runningAgentTaskHoldReasons(shape, now);
      expect(reasons).toEqual(expected);
      expect(reasons.length > 0).toBe(isRunningAgentTask(shape, now));
    }
  });

  it("enriches terminal, waiting, and WIP traits from board flags", () => {
    const complete = enrichRunningAgentTaskShapeFromFlags(task({ column: "shipped", sessionFile: "/tmp/stale" }), { complete: true, countsTowardWip: true });
    expect(complete.columnTerminalKind).toBe("complete");
    expect(isRunningAgentTask(complete)).toBe(false);

    const intake = enrichRunningAgentTaskShapeFromFlags(task({ column: "ideas" }), { intake: true });
    expect(isWaitingAgentTask(intake)).toBe(true);
    expect(isWaitingAgentTask({ ...intake, status: "planning" })).toBe(false);
    expect(isWaitingAgentTask(enrichRunningAgentTaskShapeFromFlags(task({ column: "hold" }), { hold: true }))).toBe(true);
  });

  it("counts only the shared predicate", () => {
    expect(countRunningAgentTasks([
      task({ column: "in-progress", sessionFile: "/tmp/run" }),
      task({ column: "in-progress" }),
      task({ column: "triage", status: "planning" }),
      task({ column: "in-review", status: "merging", columnIsReviewOrMerge: true }),
      task({ column: "done", sessionFile: "/tmp/stale" }),
    ])).toBe(4);
  });

  it("normalizes aggregate display counts", () => {
    expect(deriveRunningAgentCounts({ proj_zero: 0, proj_one: 1, proj_nan: Number.NaN })).toEqual({
      currentlyActive: 1,
      projectsActive: { proj_one: 1 },
    });
  });
});

/*
FNXC:WorkflowLifecycleColumns 2026-07-30-10:30 (Phase C convergence — live-agent-count.ts):

The no-flags fallback is DELIBERATELY the legacy pair, and these cases exist so a future
"finish the conversion" pass cannot quietly change the answer. Running and Waiting are
complements over the same rows, so if the two former literal sites ever disagree a card
lands in both counts or in neither, and the footer's queued total misreports it.

What is pinned:
  - with NO flags, the legacy planner ids are Waiting (unchanged behavior);
  - with NO flags, a renamed planner column is NOT Waiting — the known gap, whose fix is at
    the caller (supply flags, or use the IR-based `enrichRunningAgentTaskShape`), not a guess
    about what an absent flag set means;
  - flags always WIN over the fallback, in both directions, which is what makes the caller
    fix effective.
*/
describe("the no-flags fallback keeps the legacy planner vocabulary", () => {
  const bare = (column: string) => ({ id: "FN-1", column } as Parameters<typeof isWaitingAgentTask>[0]);

  it("treats the legacy planner ids as waiting when no flags are supplied", () => {
    expect(isWaitingAgentTask(enrichRunningAgentTaskShapeFromFlags(bare("triage")))).toBe(true);
    expect(isWaitingAgentTask(enrichRunningAgentTaskShapeFromFlags(bare("todo")))).toBe(true);
    expect(isWaitingAgentTask(enrichRunningAgentTaskShapeFromFlags(bare("in-review")))).toBe(false);
  });

  it("answers identically whether the shape was enriched or read raw", () => {
    // The two former literal sites: `enrich...FromFlags` and `isWaitingAgentTask`'s own
    // `??` fallback. One rule, so one answer.
    for (const column of ["triage", "todo", "in-progress", "backlog"]) {
      expect(isWaitingAgentTask(enrichRunningAgentTaskShapeFromFlags(bare(column))))
        .toBe(isWaitingAgentTask(bare(column)));
    }
  });

  it("does NOT invent a planner lane for a renamed column with no flags", () => {
    expect(isWaitingAgentTask(enrichRunningAgentTaskShapeFromFlags(bare("backlog")))).toBe(false);
  });

  it("lets supplied flags override the legacy answer in both directions", () => {
    // A board that declares `todo` as a WIP column: flags win, so it is Running, not Waiting.
    const wipTodo = enrichRunningAgentTaskShapeFromFlags(bare("todo"), { countsTowardWip: true });
    expect(isWaitingAgentTask(wipTodo)).toBe(false);
    expect(isRunningAgentTask(wipTodo)).toBe(true);
    // And the renamed planner lane becomes Waiting as soon as its flags arrive.
    expect(isWaitingAgentTask(enrichRunningAgentTaskShapeFromFlags(bare("backlog"), { intake: true }))).toBe(true);
  });
});

/*
FNXC:ColumnCapacity 2026-10-10-19:34 (RUFU-362):
The failed-park atom moved out of `isRunningAgentTask`'s body because it turned out to answer a
SECOND question: does this row occupy a COLUMN WIP slot? Production project saneca proved the two
answers had drifted — `in-progress` held three rows and every one of them was status:"failed", so
the in-transaction capacity check reported the lane full, refused every todo→in-progress move with
`capacity-exhausted`, and the board froze (294 graph suspends on waitReason:"capacity" inside 30
minutes, zero board-wide moves). A dead row must never hold a slot in any dimension; a live row
must keep holding one in every dimension.

The truth table is pinned in BOTH directions. The `null` / `"merging"` / `"planning"` rows are the
control that stops the exclusion from widening into "ignore the lane": a counter that dropped
EVERY row would also clear the frozen-board symptom test while quietly deleting capacity.
*/
describe("isFailedWipPark — the single spelling of the failed-park rule", () => {
  const row = (status: string | null | undefined) =>
    isFailedWipPark({ status } as Parameters<typeof isFailedWipPark>[0]);

  it("is true only for a failed park, so live and non-failed rows keep their slot", () => {
    expect(row("failed")).toBe(true);
    // Controls: live, absent, and non-failed terminal statuses all still occupy a slot.
    expect(row(null)).toBe(false);
    expect(row(undefined)).toBe(false);
    expect(row("merging")).toBe(false);
    expect(row("planning")).toBe(false);
    expect(row("done")).toBe(false);
  });

  /*
  This is a PARITY PIN, honest about what it can catch. Production holds exactly one call site, so
  a re-literalized status check could only return as a SECOND rule beside this one — which is
  precisely how the column dimension drifted away from the agent dimension. Asserting that the atom
  implies not-running across every lane is what makes that drift fail loudly.
  */
  it("keeps isRunningAgentTask agreeing with the atom across every lane", () => {
    const lanes: Array<Partial<RunningAgentTaskShape> & Pick<RunningAgentTaskShape, "column">> = [
      { column: "in-progress", columnCountsTowardWip: true },
      { column: "working", columnCountsTowardWip: true },
      { column: "in-review", columnTerminalKind: "none", columnIsReviewOrMerge: true },
      { column: "todo", columnIsIntakeOrHold: true },
    ];
    for (const lane of lanes) {
      for (const status of ["failed", null, "planning", "merging", "done"] as const) {
        const shape = task({ ...lane, status });
        if (isFailedWipPark(shape)) expect(isRunningAgentTask(shape), `${lane.column}/${status}`).toBe(false);
      }
      // Non-vacuous control per lane: a live row's answer is not the atom's doing.
      expect(isFailedWipPark(task({ ...lane, status: null }))).toBe(false);
    }
    // And the live WIP row really does still hold its slot.
    expect(isRunningAgentTask(task({ column: "in-progress", columnCountsTowardWip: true, status: null }))).toBe(true);
  });
});

/*
FNXC:MergeGatePolicy 2026-10-10-19:34 (RUFU-362):
Same both-barrels pin as `file-scope-lease.test.ts` and `agent-log-read-guard.test.ts` establish,
and load-bearing for the same reason: the `engine-core` merge-gate vitest project aliases
`@fusion/core` to the gate bundle built from `index.gate.ts`, and `hold-release.ts` imports this
predicate through that specifier. A gate-barrel omission is not a type-only annoyance there — the
sweep would call `undefined` at runtime. RUFU-204's Code Review died mid-reasoning while checking
exactly this, which is why the pin is written the same way.
*/
describe("isFailedWipPark is exposed from BOTH core barrels (index + index.gate stay in sync)", () => {
  it("resolves the identical function through the full and gate barrels", () => {
    expect(typeof isFailedWipParkGate).toBe("function");
    // Re-export of the same module instance → the same function, so the barrels cannot drift.
    expect(isFailedWipParkGate).toBe(isFailedWipPark);
    expect(isFailedWipParkFull).toBe(isFailedWipPark);
    expect(isFailedWipParkGate({ status: "failed" })).toBe(true);
    expect(isFailedWipParkGate({ status: null })).toBe(false);
    // The neighbour the atom was extracted from is still published from both barrels too.
    expect(isRunningAgentTaskGate).toBe(isRunningAgentTask);
  });
});

/*
FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
A terminal-until-human park releases its running-agent slot, and this file is where that is pinned
because the count is ONE shared predicate (isRunningAgentTask -> countRunningAgentTasks) that the
scheduler, triage's admission notice, the dashboard footer and the semaphore leak valve all consume.
Excluding the card here is therefore one change with four effects; excluding it in a caller instead
would leave three of them still counting a card with no session.

The contrast that makes the arm correct rather than merely convenient is FN-209: an externally blocked
card deliberately KEEPS its slot, because Retry resumes into a checkout that still exists on disk. A
closure park owns no such resource - the work has landed or been withdrawn - so holding a slot protects
nothing while cards wait behind it. Measured 2026-10-12 across five projects: claimed=1, processing=0,
waiting=0 printed 496 / 35 / 506 times on three cards, with 40, 52, 67 and 90 cards queued behind a cap
of one, and one of the eight sat in done holding one of two slots with its working copy already gone.
*/
describe("a terminal-until-human closure park releases capacity (RUFU-648)", () => {
  const closurePark = (column: "todo" | "in-progress" | "in-review", over: Partial<RunningAgentTaskShape> = {}) => ({
    columnTerminalKind: "none" as const,
    column,
    columnCountsTowardWip: column !== "todo",
    columnIsIntakeOrHold: column === "todo",
    columnIsReviewOrMerge: column === "in-review",
    status: "blocked",
    paused: true,
    externalBlock: {
      origin: "operator-closure" as const,
      code: "OPERATOR_CLOSE_REQUIRED",
      message: "already delivered - operator close required",
      source: "agent-declaration" as const,
      blockedAt: "2026-11-20T16:38:00.000Z",
      resume: { column },
    },
    ...over,
  });

  it("releases the slot in the hold lane, the WIP lane and the review lane alike", () => {
    /*
    All three lanes, not just the reported one: the eight cards sat in three different lanes, and a
    lane-conditional exclusion would keep two of the three holding slots. The premise - nothing left to
    run - is lane-independent.
    */
    for (const column of ["todo", "in-progress", "in-review"] as const) {
      expect(isRunningAgentTask(closurePark(column))).toBe(false);
    }
  });

  it("releases even with no checkout proof, unlike an FN-209 freeze", () => {
    /*
    The FN-209 arm needs checkoutProvenEmpty to release, because its default (hold the slot) protects a
    real working copy. A closure park has nothing to protect, so it must not wait on a proof it may never
    be able to produce: one of the eight was a done card whose working copy had already been removed, so
    it could hold a slot forever while owning nothing.
    */
    expect(isRunningAgentTask(closurePark("in-progress"))).toBe(false);
    expect(isRunningAgentTask(closurePark("in-progress", { checkedOutBy: "agent-a" }))).toBe(false);
  });

  it("never re-enters the count as waiting work either", () => {
    // A card neither Running nor Waiting is simply out of the capacity arithmetic, which is the goal.
    expect(isWaitingAgentTask(closurePark("todo"))).toBe(false);
  });

  it("drops the shared count so a capped project admits again", () => {
    const parked = closurePark("in-progress");
    const holder = task({ column: "in-progress", columnCountsTowardWip: true });

    expect(countRunningAgentTasks([parked])).toBe(0);
    // The control that proves the fixture is otherwise a holder-shaped row.
    expect(countRunningAgentTasks([holder])).toBe(1);
    expect(countRunningAgentTasks([parked, holder])).toBe(1);
  });

  it("keeps the FN-209 freeze holding its slot (control - the exclusion is origin-scoped)", () => {
    const freeze = closurePark("in-progress");
    const fn209 = { ...freeze, externalBlock: { ...freeze.externalBlock, origin: "credentials" as const } };

    /*
    One word of origin is the whole difference, which is why the arm is keyed on origin and not on "is
    there a fence": a blanket release would strand every self-clearing freeze by taking away the
    checkout its Retry resumes onto.
    */
    expect(isRunningAgentTask(fn209)).toBe(true);
    expect(isRunningAgentTask(freeze)).toBe(false);
  });
});
