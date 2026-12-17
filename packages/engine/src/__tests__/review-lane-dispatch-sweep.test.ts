import { describe, expect, it } from "vitest";
import { CODE_REVIEW_GROUP_ID, IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON, REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX, REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX, REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN, REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX, NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL, NO_USABLE_MODEL_REPROBE_BASE_MS, NO_USABLE_MODEL_REPROBE_CEILING_MS } from "@fusion/core";
import type { AgentHeartbeatRun, ReviewerRunRow, Task, WorkflowStepResult } from "@fusion/core";
import {
  countOptionalStepRevisionAttempts,
  optionalStepRevisionLogOutcome,
  optionalStepRevisionResetOutcome,
} from "../executor/optional-step-revision.js";
import {
  classifyReviewCard,
  decideReviewBudgetRevival,
  DEFAULT_REVIEW_BUDGET_REVIVALS,
  DEFAULT_REVIEW_GRACE_MS,
  DEFAULT_REVIEW_MAX_ATTEMPTS,
  DEFAULT_REVIEW_START_LATENCY_MS,
  DEFAULT_REVIEW_TICK_MS,
  REVIEW_DISPATCH_BUDGET_KEY,
  resolveNoUsableModelBackoff,
  ReviewDispatchSweep,
} from "../scheduling/review-dispatch-sweep.js";

const TASK_ID = "FN-SWEEP";
const REVIEWER_ID = "agent-reviewer";

/** A card already parked in the review lane; the sweep's clock is passed in, never read. */
const ENTERED_AT = "2026-01-01T00:00:00.000Z";
const NOW = Date.parse("2026-01-02T00:00:00.000Z");

function reviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    title: "Sweep fixture",
    column: "in-review",
    updatedAt: ENTERED_AT,
    ...overrides,
  } as unknown as Task;
}

function attempt(overrides: Partial<ReviewerRunRow> = {}): ReviewerRunRow {
  return {
    id: "revrun_fixture",
    taskId: TASK_ID,
    reviewerAgentId: REVIEWER_ID,
    status: "running",
    reworkRound: 1,
    startedAt: ENTERED_AT,
    completedAt: null,
    invalidatedAt: null,
    ...overrides,
  };
}

function finished(status: "approve" | "revise" | "skipped" | "failed"): ReviewerRunRow {
  return attempt({ status, completedAt: ENTERED_AT });
}

function heartbeatRun(taskId: string): AgentHeartbeatRun {
  return {
    agentId: REVIEWER_ID,
    taskId,
    status: "active",
    startedAt: ENTERED_AT,
  } as unknown as AgentHeartbeatRun;
}

function reviewResult(status: WorkflowStepResult["status"], supersededAt: string | null = null): WorkflowStepResult {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    status,
    supersededAt,
  };
}

/*
FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
The carrier exactly as the waiver transaction writes it (no verdict, `skipped`, carrying `priorAttempts` and the
waiver block). Presence is a CLAIM; every case below still has to say what the merge authority answered, which is
why the fixture is never enough on its own to make a card non-findable.
*/
function waivedReviewResult(patch: Record<string, unknown> = {}): WorkflowStepResult {
  return {
    ...reviewResult("skipped"),
    priorAttempts: [{ workflowStepId: CODE_REVIEW_GROUP_ID, status: "failed", startedAt: ENTERED_AT, completedAt: null }],
    automatedStaleCallbackWaiver: {
      receiptId: "receipt-1",
      policyVersion: "fn-9429-v1",
      actor: "system:stale-review-callback-waiver",
      reason: "proven-stale-code-review-callback",
      issuedAt: ENTERED_AT,
      priorStatus: "failed",
      attemptId: `failed:${ENTERED_AT}:`,
    },
    ...patch,
  } as unknown as WorkflowStepResult;
}

function decide(
  rows: ReviewerRunRow[],
  overrides: Partial<Task> = {},
  activeRun: AgentHeartbeatRun | null = null,
  extra: { reviewEnteredAt?: number | null; codeReviewWaiverSatisfied?: boolean } = {},
) {
  return classifyReviewCard({
    reviewEnteredAt: extra.reviewEnteredAt ?? null,
    task: reviewTask(overrides),
    reviewerFound: true,
    rows,
    activeRun,
    codeReviewWaiverSatisfied: extra.codeReviewWaiverSatisfied,
    now: NOW,
    graceMs: DEFAULT_REVIEW_GRACE_MS,
    startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
    maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
  });
}

describe("review-lane dispatch sweep classification", () => {
  it("dispatches a card nobody ever asked a reviewer about", () => {
    const decision = decide([]);
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
    expect(decision.supersedeFirst).toBe(false);
  });

  it("waits out the handoff grace window before calling an empty ledger a stall", () => {
    const decision = classifyReviewCard({
      task: reviewTask({ updatedAt: new Date(NOW - 1_000).toISOString() }),
      reviewerFound: true,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(decision.bucket).toBe("awaiting-handoff");
    expect(decision.dispatch).toBe(false);
  });

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-16:20 (#3619 review E):
  The handoff grace keys on the committed `task:entered-review` event, not `task.updatedAt`: an
  unrelated edit (a comment) advances updatedAt, so a `updatedAt`-keyed grace could defer reviewer
  work indefinitely on a card that keeps receiving edits. Pre-0082 cards have no event and still
  fall back to updatedAt.
  */
  it("grace keys on the entry event, not on a comment bumping updatedAt", () => {
    const bumpedRow = reviewTask({ updatedAt: new Date(NOW - 5_000).toISOString() });
    expect(decide([], bumpedRow, null, { reviewEnteredAt: NOW - 60_000 }).dispatch).toBe(true);
    const staleRow = reviewTask({ updatedAt: new Date(NOW - 60_000).toISOString() });
    expect(decide([], staleRow, null, { reviewEnteredAt: NOW - 5_000 }).bucket).toBe("awaiting-handoff");
    expect(decide([], staleRow, null, { reviewEnteredAt: null }).dispatch).toBe(true);
  });

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-16:20 (#3619 review D):
  Supersession marks history without completing it — an invalidated row keeps `completedAt = null`.
  The live-row predicate excludes it explicitly: with a corroborating session present the old
  predicate classified the card `review-in-flight` forever, pointing at an attempt that had
  already been replaced.
  */
  it("does not treat an invalidated attempt as live work", () => {
    const decision = decide([attempt({ invalidatedAt: ENTERED_AT })], {}, heartbeatRun(TASK_ID));
    expect(decision.bucket).toBe("stalled-attempt");
    expect(decision.dispatch).toBe(true);
  });

  it("leaves a corroborated live review alone however old its ledger row looks", () => {
    const decision = decide([attempt({ startedAt: "2025-01-01T00:00:00.000Z" })], {}, heartbeatRun(TASK_ID));
    expect(decision.bucket).toBe("review-in-flight");
    expect(decision.dispatch).toBe(false);
  });

  it("refuses to supersede when the reviewer is busy on a different card", () => {
    const decision = decide([attempt()], {}, heartbeatRun("FN-SOMEONE-ELSE"));
    expect(decision.bucket).toBe("reviewer-busy");
    expect(decision.dispatch).toBe(false);
  });

  it("supersedes a dispatched review whose session never started", () => {
    const startedLongAgo = new Date(NOW - DEFAULT_REVIEW_START_LATENCY_MS - 60_000).toISOString();
    const decision = decide([attempt({ startedAt: startedLongAgo })]);
    expect(decision.bucket).toBe("stalled-attempt");
    expect(decision.dispatch).toBe(true);
    expect(decision.supersedeFirst).toBe(true);
  });

  it("gives a just-dispatched attempt its start latency before blaming it", () => {
    const justStarted = new Date(NOW - 1_000).toISOString();
    const decision = decide([attempt({ startedAt: justStarted })]);
    expect(decision.bucket).toBe("awaiting-handoff");
    expect(decision.dispatch).toBe(false);
  });

  it("retries a failed attempt while the ledger-derived budget lasts", () => {
    const decision = decide([finished("failed")]);
    expect(decision.bucket).toBe("stalled-attempt");
    expect(decision.dispatch).toBe(true);
    expect(decision.nextRound).toBe(2);
  });

  /*
  FNXC:ReviewLaneDispatch 2026-10-05-00:30 (RUFU-559):
  An attempt the engine orphaned is not a review that was tried and failed, so it must not spend the budget. This
  is the counterpart that makes the reconcile safe to ship: without it, closing the zombie would move the card
  from "stranded, cannot dispatch" to "attempts exhausted, parked forever". The dispatch sweep's own
  `dispatch-failed:` refusals stay counted (asserted below) — those reached the point of failing.
  */
  it("does not spend the attempt budget on runs the engine orphaned", () => {
    const engineLost = [
      { ...finished("failed"), failureReasons: ["engine-lost: no live session behind the attempt at reconcile"] },
      { ...finished("failed"), failureReasons: ["engine-lost: no live session behind the attempt at reconcile"] },
      { ...finished("failed"), failureReasons: ["engine-lost: no live session behind the attempt at reconcile"] },
    ];
    const decision = decide(engineLost as never);
    expect(decision.bucket).not.toBe("parked");
  });

  /*
  FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
  The new close value inherits the exemption BY CONSTRUCTION: `isEngineLossReviewerRun` is a prefix
  `startsWith` on `REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX`, so any `engine-lost:`-prefixed reason is exempt.
  The new token is asserted at the dispatch layer anyway, because an exemption nobody asserts is an exemption
  a future refactor of the filter can silently delete. The reasons are composed from the exported constants,
  never re-typed.
  */
  it("does not spend the attempt budget on the checkout-unrecorded close value", () => {
    const checkoutUnrecordedReason = `${REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX}${REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN}: no live session behind the attempt at reconcile`;
    const mixed = [
      { ...finished("failed"), failureReasons: ["engine-lost: no live session behind the attempt at reconcile"] },
      { ...finished("failed"), failureReasons: [checkoutUnrecordedReason] },
      { ...finished("failed"), failureReasons: [checkoutUnrecordedReason] },
      { ...finished("failed"), failureReasons: [checkoutUnrecordedReason] },
    ];
    const decision = decide(mixed as never);
    expect(decision.bucket).not.toBe("parked");
  });

  /*
  FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
  The ROUND-COUNT branch: the exemption is unbounded, not merely present. Seven closed engine-lost rounds on
  ONE card - seven rounds the card paid nothing for, against a declared budget of
  DEFAULT_REVIEW_MAX_ATTEMPTS = 3 - still dispatch alongside one stranded live row, while the identical seven
  built from `dispatch-failed:` rows park. The assertion counts rounds attributed to that card; it deliberately
  reads neither the row's lease nor `claim_run_id`, because a lease-based case would prove the lease path and
  stay green if the budget exemption were deleted.
  */
  it("still dispatches past many engine-lost rounds and parks past the same count of dispatch failures", () => {
    const checkoutUnrecordedReason = `${REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX}${REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN}: no live session behind the attempt at reconcile`;
    const stranded = attempt();
    const engineLostRounds = Array.from({ length: 7 }, (_, i) => ({
      ...finished("failed"),
      id: `revrun_lost_${i}`,
      failureReasons: [i % 2 === 0 ? checkoutUnrecordedReason : "engine-lost: no live session behind the attempt at reconcile"],
    }));
    const dispatched = decide([...engineLostRounds, stranded] as never);
    expect(dispatched.bucket).toBe("stalled-attempt");
    expect(dispatched.dispatch).toBe(true);

    const dispatchFailedRounds = Array.from({ length: 7 }, (_, i) => ({
      ...finished("failed"),
      id: `revrun_refused_${i}`,
      failureReasons: ["dispatch-failed: reviewer agent unavailable"],
    }));
    const parked = decide([...dispatchFailedRounds, stranded] as never);
    expect(parked.bucket).toBe("parked");
    expect(parked.dispatch).toBe(false);
  });

  it("still counts a dispatch-failed refusal against the attempt budget", () => {
    const refused = [
      { ...finished("failed"), failureReasons: ["dispatch-failed: reviewer agent unavailable"] },
      { ...finished("failed"), failureReasons: ["dispatch-failed: reviewer agent unavailable"] },
      { ...finished("failed"), failureReasons: ["dispatch-failed: reviewer agent unavailable"] },
    ];
    const decision = decide(refused as never);
    expect(decision.bucket).toBe("parked");
  });

  /*
  FNXC:ReviewDispatchBudgetEpoch 2026-11-28-12:01 (RUFU-532):
  An operator Retry that discards the `code-review` gate row deletes the evidence that the gate is owed, while the
  ledger keeps counting the attempts that produced that evidence — the two records of the same budget then
  disagree, and the card sits in review with zero gate rows and no dispatcher. An invalidation that names the
  operator epoch closes the epoch: those attempts were made against an evidence set the board has since withdrawn.
  Invalidation ALONE must not exempt anything, because `dispatch()` supersedes the prior attempt on every
  re-dispatch — exempting all invalidated rows makes `maxAttempts` inert, which is RUFU-381's opposite polarity.
  */
  it("does not spend the attempt budget on attempts an operator epoch closed", () => {
    const epochClosed = [
      { ...finished("failed"), invalidatedAt: ENTERED_AT, failureReasons: [`${REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX} review restart from dashboard`] },
      { ...finished("failed"), invalidatedAt: ENTERED_AT, failureReasons: [`${REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX} review restart from dashboard`] },
      { ...finished("failed"), invalidatedAt: ENTERED_AT, failureReasons: [`${REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX} review restart from dashboard`] },
    ];
    const decision = decide(epochClosed as never);
    expect(decision.bucket).not.toBe("parked");
    expect(decision.dispatch).toBe(true);
  });

  it("still counts a superseded invalidation that carries no epoch reason", () => {
    const superseded = [
      { ...finished("failed"), invalidatedAt: ENTERED_AT, failureReasons: ["dispatch-failed: reviewer agent unavailable"] },
      { ...finished("failed"), invalidatedAt: ENTERED_AT, failureReasons: ["dispatch-failed: reviewer agent unavailable"] },
      { ...finished("failed"), invalidatedAt: ENTERED_AT, failureReasons: ["dispatch-failed: reviewer agent unavailable"] },
    ];
    const decision = decide(superseded as never);
    expect(decision.bucket).toBe("parked");
    expect(decision.dispatch).toBe(false);
  });

  it("still counts a bare invalidation with no reason text at all", () => {
    const decision = decide([finished("failed"), finished("failed"), { ...finished("failed"), invalidatedAt: ENTERED_AT }]);
    expect(decision.bucket).toBe("parked");
  });

  it("parks instead of retrying once the attempt budget is spent, including the live zombie", () => {
    const startedLongAgo = new Date(NOW - DEFAULT_REVIEW_START_LATENCY_MS - 60_000).toISOString();
    const spent = [finished("failed"), finished("failed"), attempt({ startedAt: startedLongAgo })];
    const decision = decide(spent);
    expect(decision.bucket).toBe("parked");
    expect(decision.dispatch).toBe(false);
  });

  /*
  FNXC:ReviewDispatchCapacityWait 2026-11-30-05:04 (review-attempt-accounting):
  The exhausted-ledger branch had no capacity arm, so "every reviewer is busy elsewhere" read as `parked` the
  moment the card's last attempt row closed — measured on RunFusion as 9 cards alternating `reviewer-busy` and
  `parked` on a pool of two reviewers. A wait may not spend the budget, but the budget must still bite when a
  reviewer IS free, so the pair is asserted together over one fixture.
  */
  it("reports a busy pool as the wait it is, even on a spent ledger", () => {
    const spent = [finished("failed"), finished("failed"), finished("failed")];
    const decision = decide(spent, {}, heartbeatRun("FN-SOMEONE-ELSE"));
    expect(decision.bucket).toBe("reviewer-busy");
    expect(decision.dispatch).toBe(false);
    // Same rows, capacity free: the charge still stands, and the card still parks.
    expect(decide(spent).bucket).toBe("parked");
  });

  it("keeps the exhausted-ledger park when the busy run belongs to this card", () => {
    // Not a capacity wait: the pool's occupied reviewer is holding THIS card, so the budget rules apply.
    const spent = [finished("failed"), finished("failed"), finished("failed")];
    expect(decide(spent, {}, heartbeatRun(TASK_ID)).bucket).toBe("parked");
  });

  it("never re-reviews a card whose verdict is already recorded, even over a failed attempt", () => {
    const decision = decide([finished("failed")], { workflowStepResults: [reviewResult("passed")] });
    expect(decision.bucket).toBe("verdict-recorded");
    expect(decision.dispatch).toBe(false);
  });

  /*
  FNXC:ReviewDispatch 2026-10-04-17:30 (RUFU-343):
  The invariant is stated across BOTH sides of the line, not as one reproduction. A code-review row counts as a
  recorded verdict only when it carries authored evidence; an evidence-free `failed` row (verdict null, no bypass,
  zero completed reviewer runs) is the wedge this sweep exists to rescue and must not hide the card from dispatch
  while the merge gate refuses it for the same reason.

  FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
  "for the same reason" was true of THIS shape and was never a general claim, and reading it as one is the premise
  this card removes. The two authorities do not answer the waiver question alike: since 2026-10-01 the merge door
  accepts a receipt-verified automatic waiver on a `skipped` row (`hasValidStaleReviewCallbackWaiver`), while the
  lane's predicate could not see it at all — core owns no store, no git, and no content descriptor. That asymmetry
  is what made a card the door was willing to release an eternal review candidate (RUFU-281, RUFU-343), and post-U10
  the waived gate has no surface left on which to record the verdict the lane was waiting for. So the parity is now
  carried by an explicit `codeReviewWaiverSatisfied` answer from the merge authority, never by a structural field
  read. An evidence-free `failed` row is unchanged by any of that and stays a candidate, which is what this test
  still pins.
  */
  it("does not call an evidence-free failed code-review row a recorded verdict", () => {
    const evidenceFreeFailure = reviewResult("failed");
    const decision = decide([finished("failed"), finished("failed")], { workflowStepResults: [evidenceFreeFailure] });
    expect(decision.bucket).not.toBe("verdict-recorded");
  });

  it("leaves an authored failing verdict to the remediation authority instead of re-dispatching", () => {
    const authored = { ...reviewResult("failed"), verdict: "REVISE" as const };
    const decision = decide([finished("failed")], { workflowStepResults: [authored] });
    expect(decision.bucket).toBe("verdict-recorded");
    expect(decision.dispatch).toBe(false);
  });

  it("leaves an operator-bypassed code-review row recorded rather than fresh", () => {
    const bypassed = { ...reviewResult("failed"), bypassedBy: "operator-1" as const };
    const decision = decide([finished("failed")], { workflowStepResults: [bypassed] });
    expect(decision.bucket).toBe("verdict-recorded");
  });

  it("counts an approve row as a verdict rather than a fresh dispatch", () => {
    const decision = decide([finished("approve")]);
    expect(decision.bucket).toBe("verdict-recorded");
    expect(decision.dispatch).toBe(false);
  });

  it("treats a dispatched-but-never-answered review step as missing work, not a verdict", () => {
    const decision = decide([], { workflowStepResults: [reviewResult("pending")] });
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
  });

  it("ignores a verdict a newer commit already superseded", () => {
    const decision = decide([], {
      workflowStepResults: [reviewResult("passed", "2026-01-01T12:00:00.000Z")],
    });
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
  });

  it("honours a reviewer-recorded nothing-reviewable outcome", () => {
    const decision = decide([finished("skipped")]);
    expect(decision.bucket).toBe("nothing-reviewable");
    expect(decision.dispatch).toBe(false);
  });

  /*
  FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
  The symptom this card exists for. Since 2026-10-01 the merge door accepts a proven stale-callback waiver, and
  since U10 a waived `code-review` gate has no surface left on which to record a verdict — so a card the door is
  already willing to release used to sit in this classifier forever, being handed reviewer session after reviewer
  session (RUFU-281, RUFU-343). It now reads as `verdict-recorded`, which is the lane's existing word for "this
  gate is settled; stop looking for a verdict". RUFU-369 closed the other three skip sites in 2026-11 and missed
  this fourth, so the drift it was filed against was not closed at this line.

  Skip ORDER is the contract, and these cases pin it: the verdict arm still outranks every ledger signal, so the
  waived card reports `verdict-recorded` where the same ledger alone would have said `nothing-reviewable`, and a
  skipped row with NO carrier still reports `nothing-reviewable` rather than being laundered into
  `verdict-recorded`.
  */
  it("reads a merge-accepted waiver as a recorded verdict, not as work the lane still owes", () => {
    const decision = decide(
      [finished("approve")],
      { workflowStepResults: [waivedReviewResult()] },
      null,
      { codeReviewWaiverSatisfied: true },
    );
    expect(decision.bucket).toBe("verdict-recorded");
    expect(decision.dispatch).toBe(false);
  });

  it("keeps a merge-accepted waiver's skip reason honest: `verdict-recorded`, never `nothing-reviewable`", () => {
    const waived = decide(
      [finished("skipped")],
      { workflowStepResults: [waivedReviewResult()] },
      null,
      { codeReviewWaiverSatisfied: true },
    );
    expect(waived.bucket).toBe("verdict-recorded");
    // The same ledger with no carrier on the live row keeps its original reason and its original findability.
    const unwaived = decide([finished("skipped")], { workflowStepResults: [reviewResult("skipped")] });
    expect(unwaived.bucket).toBe("nothing-reviewable");
  });

  /*
  The permission boundary, stated at the call site that could get it wrong: the carrier field is NOT evidence, so
  a card whose waiver the merge authority has not accepted (an unavailable content capture — RUFU-475's class — a
  missing or `revoked` receipt, a carrier copied onto a newer attempt) must stay exactly as findable as a card
  with no waiver at all. Getting this backwards hides real review work behind a field anyone with a row write
  could set, and every one of those cards stayed releasable through this lane.
  */
  it("still dispatches a waived-card the merge authority could not prove (the RUFU-475 negative control)", () => {
    const decision = decide(
      [finished("failed"), finished("failed")],
      { workflowStepResults: [waivedReviewResult()] },
      null,
      { codeReviewWaiverSatisfied: false },
    );
    expect(decision.bucket).not.toBe("verdict-recorded");
  });

  it("still dispatches a gate that was never dispatched (`notRunReason` skip) even when told a waiver exists", () => {
    // The forgery guard at THIS call site: `true` beside a carrier-less row must not close the lane.
    const neverDispatched = { ...reviewResult("skipped"), notRunReason: "gate never dispatched" };
    const decision = decide(
      [],
      { workflowStepResults: [neverDispatched] },
      null,
      { codeReviewWaiverSatisfied: true },
    );
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
  });

  it("skips a card that opted out of code review", () => {
    expect(decide([], { reviewLevel: 0 }).bucket).toBe("excluded-review-level");
    expect(
      decide([], { enabledWorkflowSteps: ["plan-review"] }).bucket,
    ).toBe("excluded-review-level");
  });

  it("still reviews a card whose enabled step list was never set", () => {
    expect(decide([], { enabledWorkflowSteps: undefined }).dispatch).toBe(true);
    expect(decide([], { enabledWorkflowSteps: [CODE_REVIEW_GROUP_ID] }).dispatch).toBe(true);
  });

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review G2):
  A `skipped` code-review step result is an authored decision only when a named authority skipped
  it (`bypassedBy`, FN-7720). A plain skipped result — the `notRunReason` shape — is the MISSING
  review the sweep exists to rescue, and the merge gate refuses to approve on it for the same
  reason. The earlier predicate counted every non-pending status as a verdict, hiding exactly these
  cards from both authorities at once.
  */
  it("dispatches the review a notRunReason skip left undone", () => {
    const notRun: WorkflowStepResult = {
      ...reviewResult("skipped"),
      notRunReason: "recovery-re-home" as WorkflowStepResult["notRunReason"],
    };
    const decision = decide([], { workflowStepResults: [notRun] });
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
  });

  it("treats an operator-bypassed skipped review as a recorded decision", () => {
    const bypassed: WorkflowStepResult = { ...reviewResult("skipped"), bypassedBy: "operator-a" };
    expect(decide([], { workflowStepResults: [bypassed] }).bucket).toBe("verdict-recorded");
  });

  /*
  FNXC:ReviewDispatch 2026-10-04-17:32 (RUFU-343):
  The fixture for this test never carried the thing its title claims ("an authored failed review"): it built a
  bare `failed` row with no verdict and no bypass. RUFU-343 made that shape count as un-recorded, because on
  production it is the wedge this sweep exists to rescue (SANE-406/468/504/531: `failed`, verdict null, zero
  completed reviewer runs). The test's intent is unchanged, so the fixture now states it: an authored failure
  carries its verdict, and remediation still owns the re-run.
  */
  it("counts an authored failed review as recorded — remediation, not a second dispatch, owns it", () => {
    const authoredFailure: WorkflowStepResult = { ...reviewResult("failed"), verdict: "REVISE" };
    const authoredAdvisory: WorkflowStepResult = { ...reviewResult("advisory_failure"), verdict: "UNAVAILABLE" };
    expect(decide([], { workflowStepResults: [authoredFailure] }).bucket).toBe("verdict-recorded");
    expect(decide([], { workflowStepResults: [authoredAdvisory] }).bucket).toBe("verdict-recorded");
  });

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review C6):
  Both pause authorities land in E2 before any dispatch logic — the engine's `paused` and the
  human's `userPaused` both mean "do not start reviewer work".
  */
  it("reports a user pause as a pause too, not just the engine pause", () => {
    const decision = classifyReviewCard({
      task: reviewTask({ userPaused: true }),
      reviewerFound: true,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(decision.bucket).toBe("excluded-paused");
    expect(decision.dispatch).toBe(false);
  });

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-13:22 (#3619 review C6):
  Global/engine pause suppresses the whole pass — reviewer sessions are engine work. The fake
  store makes any candidate scan a test failure (it throws), so a gate regression surfaces as a
  rejected tick rather than a silent dispatch.
  */
  for (const pauseKey of ["globalPause", "enginePaused"] as const) {
    it(`${pauseKey} suppresses the entire sweep pass`, async () => {
      const store = {
        getSettings: async () => ({ [pauseKey]: true }),
        listTasks: async () => {
          throw new Error(`${pauseKey} tick must not scan candidates`);
        },
      };
      const sweep = new ReviewDispatchSweep({
        store: store as never,
        agentStore: { listAgents: async () => [] } as never,
        heartbeatMonitor: { executeHeartbeat: async () => {} } as never,
      });
      const result = await sweep.tick(new Date(NOW));
      expect(result.dispatched).toEqual([]);
    });
  }

  /*
  FNXC:ListTasksDeriveOptOut 2026-10-09-20:25:
  The sweep runs every 15 s and decides routing from persisted columns only, so it must not pay
  for the board's derived badges or the `log` jsonb column (42.7% of live row bytes measured live,
  the single heaviest thing this read fetched). This pins the read shape at the call boundary the
  same way the pause tests above pin "do not scan at all": a regression that reintroduces
  derivation shows up here instead of as a slower board and a faster RSS climb.
  */
  it("asks the store for a zero-derivation list read", async () => {
    const seen: unknown[] = [];
    const store = {
      getSettings: async () => ({}),
      listTasks: async (options?: unknown) => {
        seen.push(options);
        return [];
      },
    };
    const sweep = new ReviewDispatchSweep({
      store: store as never,
      agentStore: { listAgents: async () => [] } as never,
      heartbeatMonitor: { executeHeartbeat: async () => {} } as never,
    });

    await sweep.tick(new Date(NOW));

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ slim: true, derive: false, includeArchived: false });
  });

  /*
  FNXC:ReviewLaneDispatch 2026-09-16-16:20 (#3619 review A / greptile P1):
  An unreadable settings row ABORTS the pass: the heartbeat source this sweep dispatches through
  does not re-check `enginePaused` downstream, so dispatching while pause state is unknown could
  start reviewer work against an operator pause. The old fail-open catch made a transient DB
  failure silently dispatch; the tick must now reject instead.
  */
  it("aborts the pass when the pause state cannot be read", async () => {
    const store = {
      getSettings: async () => {
        throw new Error("settings row unreachable");
      },
      listTasks: async () => {
        throw new Error("unverified pause state must not scan candidates");
      },
    };
    const sweep = new ReviewDispatchSweep({
      store: store as never,
      agentStore: { listAgents: async () => [] } as never,
      heartbeatMonitor: { executeHeartbeat: async () => {} } as never,
    });
    await expect(sweep.tick(new Date(NOW))).rejects.toThrow("settings row unreachable");
  });

  it("reports a pause as a pause even when no reviewer exists", () => {
    const decision = classifyReviewCard({
      task: reviewTask({ paused: true }),
      reviewerFound: false,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(decision.bucket).toBe("excluded-paused");
    expect(decision.dispatch).toBe(false);
  });

  it("names the no-reviewer exclusion without inventing a substitute", () => {
    const decision = classifyReviewCard({
      task: reviewTask(),
      reviewerFound: false,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(decision.bucket).toBe("no-reviewer");
    expect(decision.dispatch).toBe(false);
  });
});

describe("review-lane dispatch sweep timing", () => {
  it("ticks far inside the live reviewer's multi-hour patrol so a dispatch cannot arrive after it", () => {
    const PATROL_INTERVAL_MS = 21_600_000;
    expect(DEFAULT_REVIEW_TICK_MS).toBeLessThan(PATROL_INTERVAL_MS);
    expect(DEFAULT_REVIEW_START_LATENCY_MS).toBeLessThan(PATROL_INTERVAL_MS);
  });

  it("calls a stall well before the 24h observation runner would", () => {
    const OBSERVATION_THRESHOLD_MS = 86_400_000;
    expect(DEFAULT_REVIEW_GRACE_MS).toBeLessThan(OBSERVATION_THRESHOLD_MS);
    expect(DEFAULT_REVIEW_START_LATENCY_MS).toBeLessThan(OBSERVATION_THRESHOLD_MS);
  });

  it("keeps the anti-loop budget small enough to surface a wedge rather than burn sessions", () => {
    expect(DEFAULT_REVIEW_MAX_ATTEMPTS).toBeLessThanOrEqual(3);
  });
});

/*
FNXC:ReviewLaneDispatch 2026-09-28-08:06 (RUFU-380):
The engine's own in-review stall-deadlock park used to disqualify a card from the reviewer lane, so 27
saneca cards starved: `completed-review-status-none repeated 3× without progress` with a `NOT_REVIEWED`
Code Review row, and `[ReviewDispatchSweep] excluded-paused: SANE-509 — no reviewer work dispatched` on
every tick. A park the engine authored is not an operator stop; a human hold still is.
*/
describe("engine-authored stall park does not starve the reviewer lane (RUFU-380)", () => {
  it("keeps a stall-parked card with no verdict dispatchable", () => {
    const decision = classifyReviewCard({
      task: reviewTask({ paused: true, pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON }),
      reviewerFound: true,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(decision.bucket).toBe("never-dispatched");
    expect(decision.dispatch).toBe(true);
  });

  it("keeps every other pause authority excluded, including a user pause that also carries the stall reason", () => {
    const enginePause = classifyReviewCard({
      task: reviewTask({ paused: true, pausedReason: "operator-hold" }),
      reviewerFound: true,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(enginePause.bucket).toBe("excluded-paused");

    const humanHold = classifyReviewCard({
      task: reviewTask({ userPaused: true, pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON }),
      reviewerFound: true,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(humanHold.bucket).toBe("excluded-paused");
  });

  it("does not re-review a stall-parked card whose verdict already exists", () => {
    const decided = classifyReviewCard({
      task: reviewTask({
        paused: true,
        pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
        workflowStepResults: [{
          workflowStepId: CODE_REVIEW_GROUP_ID,
          workflowStepName: "Code Review",
          status: "passed",
          verdict: "APPROVE",
          completedAt: ENTERED_AT,
        }] as never,
      }),
      reviewerFound: true,
      rows: [],
      activeRun: null,
      now: NOW,
      graceMs: DEFAULT_REVIEW_GRACE_MS,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    });
    expect(decided.bucket).toBe("verdict-recorded");
    expect(decided.dispatch).toBe(false);
  });
});

/*
FNXC:ReviewDispatchBudgetEpoch 2026-11-28-13:40 (RUFU-532):
The bounded automatic revival is the half of this card that must be provable WITHOUT a database, because the
failure it prevents is a per-tick one: an arm that re-derives its own bound from a listing that does not fetch
`task.log` would grant a fresh epoch every 15 s forever and the anti-loop budget would be gone. Everything the
arm decides is therefore a pure function over (the re-read task, the attempts already spent).
*/
describe("review dispatch budget revival bound", () => {
  function revivalEntry(attempt: number, key = REVIEW_DISPATCH_BUDGET_KEY): NonNullable<Task["log"]>[number] {
    return {
      action: `Auto-reviving exhausted reviewer dispatch budget for 'code-review' (attempt ${attempt}/1)`,
      outcome: optionalStepRevisionLogOutcome("Reviewer run epoch retired; the gate still holds no verdict.", key),
    } as NonNullable<Task["log"]>[number];
  }

  it("grants the first revival to a parked card with no epoch spent", () => {
    const decided = decideReviewBudgetRevival({ freshTask: { log: [] }, attempts: 0, maxRevivals: DEFAULT_REVIEW_BUDGET_REVIVALS });
    expect(decided).toMatchObject({ action: "revive", attempt: 1, limit: 1 });
  });

  it("refuses the second revival: one epoch close per review episode is the whole bound", () => {
    const decided = decideReviewBudgetRevival({
      freshTask: { log: [revivalEntry(1)] },
      attempts: countOptionalStepRevisionAttempts({ log: [revivalEntry(1)] }, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID),
      maxRevivals: DEFAULT_REVIEW_BUDGET_REVIVALS,
    });
    expect(decided).toMatchObject({ action: "refuse", reason: "exhausted", attempt: 2, limit: 1 });
  });

  it("honours an explicit maxBudgetRevivals override without changing the default", () => {
    expect(DEFAULT_REVIEW_BUDGET_REVIVALS).toBe(1);
    const decided = decideReviewBudgetRevival({ freshTask: { log: [revivalEntry(1)] }, attempts: 1, maxRevivals: 2 });
    expect(decided.action).toBe("revive");
  });

  /*
  The bound is read from a RE-READ task, so an absent re-read is a refusal and never a zero. Deriving the
  bound from the candidate row — which the sweep lists with `excludeLog: true` — is exactly the shape that
  would read zero attempts forever.
  */
  for (const [label, freshTask] of [
    ["missing (the read failed)", null],
    ["a candidate row with no log field (excludeLog)", {}],
  ] as const) {
    it(`refuses when the re-read is ${label}`, () => {
      const decided = decideReviewBudgetRevival({
        freshTask: freshTask as never,
        attempts: countOptionalStepRevisionAttempts((freshTask ?? { log: [] }) as never, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID),
        maxRevivals: DEFAULT_REVIEW_BUDGET_REVIVALS,
      });
      expect(decided).toMatchObject({ action: "refuse", reason: "task-unreadable" });
    });
  }

  it("never revives either pause authority", () => {
    for (const paused of [{ userPaused: true }, { paused: true }] as const) {
      const decided = decideReviewBudgetRevival({ freshTask: { log: [], ...paused }, attempts: 0, maxRevivals: 1 });
      expect(decided).toMatchObject({ action: "refuse", reason: "paused" });
    }
  });

  /*
  RUFU-381 guard (design decision 3): the revival counter and the graph lane's step-revision counter must
  never open or close each other's epoch. The keys are distinct and the reader matches keys exactly, so a
  restart that re-arms the review budget leaves the `code-review` revision ledger untouched, and vice versa.
  */
  it("keeps the two revision ledgers unable to cross-talk through either marker", () => {
    const codeReviewKey = CODE_REVIEW_GROUP_ID;
    const graphAttempts = [1, 2, 3].map((n) => ({
      action: `Revising optional pre-merge step 'Code Review' (attempt ${n}/3)`,
      outcome: optionalStepRevisionLogOutcome("step: Code Review", codeReviewKey),
    })) as unknown as NonNullable<Task["log"]>;
    const before = countOptionalStepRevisionAttempts({ log: graphAttempts }, codeReviewKey, "Code Review");
    expect(before).toBe(3);

    const withReviewReset = [...graphAttempts, {
      action: `Reviewer dispatch budget reset for 'code-review' by operator retry (3 attempt(s) retired)`,
      outcome: optionalStepRevisionResetOutcome(REVIEW_DISPATCH_BUDGET_KEY),
    } as unknown as NonNullable<Task["log"]>[number]];

    expect(countOptionalStepRevisionAttempts({ log: withReviewReset }, codeReviewKey, "Code Review")).toBe(3);
    expect(countOptionalStepRevisionAttempts({ log: withReviewReset }, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID)).toBe(0);
    expect(countOptionalStepRevisionAttempts({ log: [...withReviewReset, revivalEntry(1)] }, REVIEW_DISPATCH_BUDGET_KEY, CODE_REVIEW_GROUP_ID)).toBe(1);
  });
});
/*
FNXC:ReviewLaneDispatch 2026-12-17-13:58 (RUFU-916):
The no-usable-model lane outage: the provider answered EVERY candidate model with the same 400
availability refusal (measured RUFU-540 / RUFU-366, 2026-11-08/09). The witnessed terminal ledger rows are
exempt from the dispatch attempt budget, the card waits on a durable ledger-derived backoff instead of
parking, and the wait is announced on the card. The budget cases above (plain `failed` charged,
`dispatch-failed:` counted, parking at the ceiling, engine-lost/epoch exemptions) stay green unweakened —
this block adds the new class beside them, never over them.
*/
describe("review lane: no-usable-model lane outage (RUFU-916)", () => {
  function witnessed(completedAt: string, index: number): ReviewerRunRow {
    return {
      ...finished("failed"),
      id: `revrun_num_${index}`,
      completedAt,
      failureReasons: [`${REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX} ${NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL}`],
    } as ReviewerRunRow;
  }

  const minutesBeforeNow = (minutes: number): string => new Date(NOW - minutes * 60_000).toISOString();

  it("does not spend the dispatch budget on witnessed outage rows, however many", () => {
    // Ten witnessed deaths against a declared budget of DEFAULT_REVIEW_MAX_ATTEMPTS = 3: the class is
    // exempt by construction, so the card can never reach `parked` through this cause.
    const rows = Array.from({ length: 10 }, (_, i) => witnessed(minutesBeforeNow(10 + i), i));
    const decision = decide(rows);
    expect(decision.bucket).toBe("no-usable-model-backoff");
    expect(decision.dispatch).toBe(false);
    expect(decision.bucket).not.toBe("parked");
  });

  it("holds the card in the named backoff while the window is open, derived from the row's own timestamp", () => {
    // One witnessed death 10 minutes ago: base backoff is 15 min, so the next re-probe is NOT yet eligible.
    const decision = decide([witnessed(minutesBeforeNow(10), 0)]);
    expect(decision.bucket).toBe("no-usable-model-backoff");
    expect(decision.dispatch).toBe(false);

    // 20 minutes ago the same single death is past the 15-min base window: the card falls through and
    // re-probes (unfinishedAttempts exempts the witnessed row, so this is a fresh dispatch, not parked).
    const reprobe = decide([witnessed(minutesBeforeNow(20), 0)]);
    expect(reprobe.bucket).toBe("stalled-attempt");
    expect(reprobe.dispatch).toBe(true);
  });

  it("re-probes at the ceiling past a long outage instead of parking, and never consumes the budget revival", () => {
    // Five witnessed attempts: backoff = min(15min * 2^4, 4h) = 4h (the ceiling).
    const rows = Array.from({ length: 5 }, (_, i) => witnessed(minutesBeforeNow(239 - i), i));
    const inside = decide(rows);
    expect(inside.bucket).toBe("no-usable-model-backoff");
    expect(inside.dispatch).toBe(false);

    // Past the ceiling window the card re-probes at the ceiling cadence — dispatch, never `parked`, so
    // RUFU-532's single budget revival (reachable ONLY from `parked`) stays unreachable for this class.
    const rowsPast = Array.from({ length: 5 }, (_, i) => witnessed(minutesBeforeNow(241 + i), i));
    const past = decide(rowsPast);
    expect(past.bucket).toBe("stalled-attempt");
    expect(past.dispatch).toBe(true);
    expect(past.bucket).not.toBe("parked");
  });

  it("still charges a plain failed row and still parks at the budget ceiling", () => {
    const plain = [
      { ...finished("failed") },
      { ...finished("failed") },
      { ...finished("failed") },
    ];
    const decision = decide(plain);
    expect(decision.bucket).toBe("parked");
    expect(decision.dispatch).toBe(false);
  });

  it("leaves a skipped row on its existing arm", () => {
    const decision = decide([finished("skipped")]);
    expect(decision.bucket).toBe("nothing-reviewable");
    expect(decision.dispatch).toBe(false);
  });

  it("treats a live row as a different fact from a witnessed terminal row", () => {
    // A witnessed terminal death followed by a NEW live attempt: the newest row is running, so the
    // backoff resolver must refuse and the ordinary live-row arms keep their dispositions.
    const rows = [witnessed(minutesBeforeNow(30), 0), attempt({ id: "revrun_live", startedAt: minutesBeforeNow(1) })];
    const decision = decide(rows);
    expect(decision.bucket).not.toBe("no-usable-model-backoff");
    expect(decision.bucket).not.toBe("parked");
  });

  it("resolves null for a no-ledger-row card, an unwitnessed history, and a newer non-witnessed terminal row", () => {
    expect(resolveNoUsableModelBackoff([])).toBeNull();
    expect(resolveNoUsableModelBackoff([finished("failed")])).toBeNull();
    // A witnessed death followed by a LATER non-witnessed terminal row: the newer fact wins and keeps
    // its existing disposition.
    const mixed = [witnessed(minutesBeforeNow(60), 0), { ...finished("failed"), id: "revrun_newer", completedAt: minutesBeforeNow(5) }];
    expect(resolveNoUsableModelBackoff(mixed)).toBeNull();
  });

  it("names the wait on the card once per episode window and counts it once in run-audit", async () => {
    const logOnceCalls: Array<{ action: string; outcome?: string; dedupeKey: string; windowMs: number }> = [];
    let announceAccepted = true;
    const auditEvents: Array<Record<string, unknown>> = [];
    const store = {
      logEntryOnce: async (_taskId: string, input: { action: string; outcome?: string; dedupeKey: string; windowMs: number }) => {
        logOnceCalls.push(input);
        return announceAccepted;
      },
      recordRunAuditEvent: (event: Record<string, unknown>) => {
        auditEvents.push(event);
      },
    };
    const sweep = new ReviewDispatchSweep({
      store: store as never,
      agentStore: { listAgents: async () => [] } as never,
      heartbeatMonitor: { executeHeartbeat: async () => {} } as never,
    });
    const announce = (sweep as unknown as {
      announceNoUsableModelBackoff(task: Task, rows: ReviewerRunRow[]): Promise<void>;
    }).announceNoUsableModelBackoff.bind(sweep);
    const rows = [witnessed(minutesBeforeNow(10), 0)];

    // First announcement in the window: the History line lands and the audit row follows it.
    announceAccepted = true;
    await announce(reviewTask(), rows);
    expect(logOnceCalls).toHaveLength(1);
    expect(logOnceCalls[0]!.dedupeKey).toBe(`review-no-usable-model-backoff:${TASK_ID}`);
    expect(logOnceCalls[0]!.action).toContain("no usable model");
    expect(logOnceCalls[0]!.action).toContain(new Date(NOW + 5 * 60_000).toISOString()); // next eligible instant (15-min base from the death 10 min ago)
    expect(auditEvents).toHaveLength(1);

    // Second announcement inside the same window: the store dedupes it, and NO second audit row is emitted.
    announceAccepted = false;
    await announce(reviewTask(), rows);
    expect(logOnceCalls).toHaveLength(2);
    expect(auditEvents).toHaveLength(1);

    // The audit metadata is ids/counts/fixed enums only: never a model identifier, never the cause sentence.
    const event = auditEvents[0]!;
    expect(event.mutationType).toBe("task:review-no-usable-model");
    const metadata = event.metadata as Record<string, unknown>;
    expect(Object.keys(metadata).sort()).toEqual(["backoffMs", "outcome", "source", "taskId", "witnessedAttempts"].sort());
    expect(metadata.source).toBe("dispatch-sweep-deferral");
    expect(metadata.outcome).toBe("deferred");
    expect(metadata.witnessedAttempts).toBe(1);
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain("Model is unavailable");
    expect(serialized).not.toContain("oc/");
  });

  it("keeps the backoff constants at the Step 1 probe values", () => {
    expect(NO_USABLE_MODEL_REPROBE_BASE_MS).toBe(15 * 60_000);
    expect(NO_USABLE_MODEL_REPROBE_CEILING_MS).toBe(4 * 60 * 60_000);
  });
});