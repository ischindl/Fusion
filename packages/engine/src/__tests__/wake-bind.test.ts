/*
FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369):
Pins the reviewer-wake admission seam: a reviewer-only lane is never woken on a card whose lifecycle cannot hold
an open `code-review` gate, and every exclusion it names is a durable board fact rather than an inference from
the wake's own wording. The four measured wakes this replaces all asserted a gate the card never had:

  RUFU-350  column `done`, status `done`, content landed, `code-review` row APPROVED 19 min before the wake
            (the only open row was `post-merge-verification` REVISE — not a code-review gate).
  RUFU-365  column `todo`, 0 of 8 steps, `**No commits expected:** true` — never executed, so no review subject.
  RUFU-366  column `todo`, 0 of 8 steps, same declaration.

The opposite half matters just as much and is pinned here too: an automation wake and a fresh-comment wake are
never swallowed by candidacy (RUFU-682/SANE-484 measured 24 re-dispatches caused by refusing a lane at a seam
that then re-offered the same card), and a lane that can execute implementation work is not making a review
claim by holding a `todo` card.
*/
import { describe, expect, it } from "vitest";
import type { Agent, ReviewerRunRow, Task } from "@fusion/core";
import {
  REVIEW_CANDIDACY_DECLINE_CODE,
  evaluateWakeTaskBind,
  hasReviewableWork,
  isReviewWakeCandidate,
  resolveWakeCommentIds,
  wakeLaneIsReviewerOnly,
  type WakeReviewCandidacyContext,
} from "../agents/wake-bind.js";
import {
  classifyReviewCard,
  DEFAULT_REVIEW_MAX_ATTEMPTS,
  DEFAULT_REVIEW_START_LATENCY_MS,
} from "../scheduling/review-dispatch-sweep.js";

const REVIEW_LANES: WakeReviewCandidacyContext = {
  reviewColumns: new Set(["assessing", "shipped-nope"]),
  resolvable: true,
};

/** Reviewer-only lane — the shape every reviewer lane on the host actually has. */
function lane(roles: string[], patch: Record<string, unknown> = {}): Agent {
  return { id: "agent-lane", name: "lane", role: roles[0], roles, runtimeConfig: { enabled: true }, ...patch } as unknown as Agent;
}

function card(patch: Record<string, unknown> = {}) {
  return {
    id: "RUFU-369",
    column: "assessing",
    noCommitsExpected: false,
    reviewLevel: 2,
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [],
    executionMode: null,
    humanPlanApproval: null,
    /*
    FNXC:ReviewNothingToReview 2026-12-16-04:54 (RUFU-1263): the two fields the delivery legs read. The branch
    is the canonical ref the census probes; the empty workspace record keeps the shape singular, which is the
    side the delivery class is allowed to answer for.
    */
    branch: "fusion/rufu-369",
    workspaceWorktrees: {},
    ...patch,
  } as unknown as Parameters<typeof evaluateWakeTaskBind>[1];
}

describe("wakeLaneIsReviewerOnly: the lane question, not the card question", () => {
  it("treats a reviewer-tagged lane with no execution role as review-only", () => {
    expect(wakeLaneIsReviewerOnly(lane(["reviewer"]))).toBe(true);
  });

  it("never treats an executor or engineer lane as review-only, even when it also reviews", () => {
    // Refusing these lanes on an implementation lane card is the RUFU-682 over-refusal class.
    expect(wakeLaneIsReviewerOnly(lane(["reviewer", "executor"]))).toBe(false);
    expect(wakeLaneIsReviewerOnly(lane(["engineer"]))).toBe(false);
    expect(wakeLaneIsReviewerOnly(lane(["reviewer", "engineer"]))).toBe(false);
  });

  it("treats an assignment policy that forbids implementation work as review-only", () => {
    expect(wakeLaneIsReviewerOnly(lane(["reviewer", "executor"], { runtimeConfig: { enabled: true, assignmentPolicy: "none" } }))).toBe(true);
  });
});

describe("isReviewWakeCandidate: only durable lifecycle facts", () => {
  it("accepts a card sitting in a review-class lane with no recorded verdict", () => {
    expect(isReviewWakeCandidate(card(), REVIEW_LANES)).toEqual({ known: true, candidate: true });
  });

  it("declines a card parked in a lane its own workflow does not call review-class", () => {
    const verdict = isReviewWakeCandidate(card({ column: "done" }), REVIEW_LANES);
    expect(verdict.known).toBe(true);
    expect(verdict.candidate).toBe(false);
    expect(verdict.facts.join("; ")).toContain('lane "done" is not a review-class lane');
  });

  it("declines a card that already carries a code-review verdict, including an authored REVISE", () => {
    const verdict = isReviewWakeCandidate(
      card({ workflowStepResults: [{ workflowStepId: "code-review", status: "failed", verdict: "REVISE" }] }),
      REVIEW_LANES,
    );
    expect(verdict.known && !verdict.candidate).toBe(true);
    expect(verdict.facts.join("; ")).toContain("a code-review verdict is already recorded");
  });

  it("does not mistake a post-merge verification row for a code-review verdict", () => {
    // RUFU-350's real shape: the open row was `post-merge-verification`, which is not the code-review gate.
    const verdict = isReviewWakeCandidate(
      card({ workflowStepResults: [{ workflowStepId: "post-merge-verification", status: "advisory_failure", verdict: "REVISE" }] }),
      REVIEW_LANES,
    );
    expect(verdict).toEqual({ known: true, candidate: true });
  });

  it("does not mistake an unrun or superseded code-review row for a verdict", () => {
    for (const result of [
      { workflowStepId: "code-review", status: "pending" },
      { workflowStepId: "code-review", status: "skipped", notRunReason: "gate never dispatched" },
      { workflowStepId: "code-review", status: "passed", verdict: "APPROVE", supersededAt: "2026-10-18T00:00:00.000Z" },
    ]) {
      expect(isReviewWakeCandidate(card({ workflowStepResults: [result] }), REVIEW_LANES)).toEqual({ known: true, candidate: true });
    }
  });

  /*
  FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
  The wake is the lane that re-finds work the board has stopped noticing, and it was the lane waking reviewers
  forever over a gate the merge door had already accepted — post-U10 a waived `code-review` gate has no surface
  left on which to record the verdict the wake was waiting for. The two cases below are the whole permission:
  the merge authority's answer declines the wake, and the step-result field on its own does not. Reading that
  field directly is the forgery this must never allow, because it is writable by anything that can write a row,
  and a wake that declined on it would hide a card whose review nobody has actually accepted from the one
  authority that can still rescue it.
  */
  const waivedRow = {
    workflowStepId: "code-review",
    status: "skipped",
    priorAttempts: [{ workflowStepId: "code-review", status: "failed", startedAt: "2026-10-18T00:00:00.000Z", completedAt: null }],
    automatedStaleCallbackWaiver: {
      receiptId: "receipt-1",
      policyVersion: "fn-9429-v1",
      actor: "system:stale-review-callback-waiver",
      reason: "proven-stale-code-review-callback",
      issuedAt: "2026-10-18T00:00:00.000Z",
      priorStatus: "failed",
      attemptId: "failed:2026-10-18T00:00:00.000Z:",
    },
  };

  it("declines the wake only when the merge authority accepts the automatic waiver", () => {
    const verdict = isReviewWakeCandidate(
      card({ workflowStepResults: [waivedRow] }),
      { ...REVIEW_LANES, codeReviewWaiverSatisfied: true },
    );
    expect(verdict.known && !verdict.candidate).toBe(true);
    expect(verdict.facts.join("; ")).toContain("the merge authority accepts this card's automatic stale-callback waiver");
  });

  it("still wakes for a carrier the merge authority has not accepted (the RUFU-475 negative control)", () => {
    // An unavailable content capture, a missing or revoked receipt, or a carrier copied onto a newer attempt all
    // resolve to the merge authority refusing, which is exactly the card this lane exists to keep findingable.
    expect(isReviewWakeCandidate(card({ workflowStepResults: [waivedRow] }), REVIEW_LANES)).toEqual({ known: true, candidate: true });
    expect(isReviewWakeCandidate(
      card({ workflowStepResults: [waivedRow] }),
      { ...REVIEW_LANES, codeReviewWaiverSatisfied: false },
    )).toEqual({ known: true, candidate: true });
  });

  it("declines a card whose plan declared zero commits — it has no diff to review", () => {
    const verdict = isReviewWakeCandidate(card({ noCommitsExpected: true }), REVIEW_LANES);
    expect(verdict.known && !verdict.candidate).toBe(true);
    expect(verdict.facts.join("; ")).toContain("No commits expected");
    expect(hasReviewableWork({ noCommitsExpected: true })).toBe(false);
    expect(hasReviewableWork({})).toBe(true);
  });

  it("declines a card that excluded the code-review group, and stays open when the list is unset", () => {
    const excluded = isReviewWakeCandidate(card({ enabledWorkflowSteps: ["plan-review"] }), REVIEW_LANES);
    expect(excluded.known && !excluded.candidate).toBe(true);
    expect(isReviewWakeCandidate(card({ enabledWorkflowSteps: undefined }), REVIEW_LANES)).toEqual({ known: true, candidate: true });
    expect(isReviewWakeCandidate(card({ reviewLevel: 0 }), REVIEW_LANES).known).toBe(true);
  });

  it("reports an unreadable workflow as UNKNOWN, never as a decline", () => {
    expect(isReviewWakeCandidate(card({ column: "done" }), { reviewColumns: new Set(), resolvable: false })).toEqual({ known: false });
  });
});

describe("evaluateWakeTaskBind: candidacy before the implementation verdict", () => {
  const reviewerOnly = lane(["reviewer"]);
  const declined = { known: true as const, candidate: false as const, facts: ['lane "done" is not a review-class lane of this card\'s workflow'] };

  it("withholds the wake and names the verified facts, without touching the binding", () => {
    const verdict = evaluateWakeTaskBind(reviewerOnly, card({ column: "done" }), { reviewCandidacy: declined });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) {
      expect(verdict.code).toBe(REVIEW_CANDIDACY_DECLINE_CODE);
      expect(verdict.reason).toContain("no open code-review gate");
      expect(verdict.reason).toContain('lane "done" is not a review-class lane');
    }
  });

  it("never lets candidacy swallow an automation wake — the sweep already adjudicated it", () => {
    expect(evaluateWakeTaskBind(reviewerOnly, card({ column: "done" }), { reviewCandidacy: declined, automationCorroborated: true }).allowed).toBe(true);
  });

  it("never lets candidacy swallow a fresh comment wake — the operator asked", () => {
    expect(evaluateWakeTaskBind(reviewerOnly, card({ column: "done" }), { reviewCandidacy: declined, freshCommentWake: true }).allowed).toBe(true);
  });

  it("leaves a legitimate review candidate and an unknown candidacy exactly as they were", () => {
    expect(evaluateWakeTaskBind(reviewerOnly, card(), { reviewCandidacy: { known: true, candidate: true } }).allowed).toBe(true);
    expect(evaluateWakeTaskBind(reviewerOnly, card({ column: "done" }), { reviewCandidacy: { known: false } }).allowed).toBe(true);
  });

  it("keeps the pre-existing lane-capability refusal and its code for a review-only lane holding an implementation card", () => {
    // Candidacy is unknown/allowed here, so the wake must still fall through to the untouched bind verdict.
    const verdict = evaluateWakeTaskBind(lane(["reviewer"]), card({ column: "building" }), {
      reviewCandidacy: { known: true, candidate: true },
      implementationColumns: new Set(["building"]),
    });
    expect(verdict.allowed).toBe(false);
    if (!verdict.allowed) expect(verdict.code).toBe("lane-capability-mismatch");
  });
});

describe("resolveWakeCommentIds: a carried id is never re-advertised as new", () => {
  it("prefers this wake's own delivery", () => {
    expect(resolveWakeCommentIds({ paramIds: ["c-2"], snapshotIds: ["c-1"] })).toEqual({ ids: ["c-2"], origin: "fresh" });
  });

  it("labels the previous wake's ids as carried instead of promoting them", () => {
    expect(resolveWakeCommentIds({ paramIds: undefined, snapshotIds: ["c-1"] })).toEqual({ ids: ["c-1"], origin: "carried" });
  });

  it("treats an empty or malformed list as no comment evidence at all", () => {
    for (const ids of [undefined, [], [""] as string[]]) {
      expect(resolveWakeCommentIds({ paramIds: ids, snapshotIds: ids }).origin).toBe("none");
    }
  });
});

describe("review-candidacy decline survives the task fields it reads", () => {
  it("reads every fact from the durable card row", () => {
    const fields: Array<keyof Task> = ["column", "noCommitsExpected", "reviewLevel", "enabledWorkflowSteps", "workflowStepResults", "branch", "workspaceWorktrees"];
    const task = card({ column: "done" }) as unknown as Task;
    for (const field of fields) expect(task).toHaveProperty(field);
  });
});

/*
FNXC:ReviewNothingToReview 2026-12-16-04:56 (RUFU-1263):
The wake-side half of the delivery class. Measured instance (RUFU-1242, 2026-11-30): the card sat in-review
with its branch at the main tip, zero commits ever authored and zero recorded step results, and the bound
reviewer lane kept waking on it. The wake declines on the SAME composed answer the dispatch sweep consumes;
an unanswerable census pushes no fact and keeps the pre-existing wake behaviour.
*/
describe("isReviewWakeCandidate: the nothing-to-review delivery class", () => {
  const nothingToReview = {
    code: "nothing-to-review" as const,
    owner: "execution-reentry" as const,
    census: "proven-zero" as const,
    stepCensus: 0,
    branchPresence: "present" as const,
  };

  it("declines a zero-delivery card and names the class in facts", () => {
    const verdict = isReviewWakeCandidate(card(), { ...REVIEW_LANES, reviewDelivery: nothingToReview });
    expect(verdict.known && !verdict.candidate).toBe(true);
    expect(verdict.facts.join("; ")).toContain("there is nothing to review");
  });

  it("still wakes a one-commit-ahead card (POSITIVE CONTROL)", () => {
    expect(isReviewWakeCandidate(card(), {
      ...REVIEW_LANES,
      reviewDelivery: { code: "has-delivery", owner: "nobody", census: "has-delivery", stepCensus: 0, branchPresence: "present" },
    })).toEqual({ known: true, candidate: true });
  });

  it("still wakes when the census cannot be answered (POSITIVE CONTROL)", () => {
    // Absent census, and an explicit unknown, both keep the pre-existing wake behaviour.
    expect(isReviewWakeCandidate(card(), REVIEW_LANES)).toEqual({ known: true, candidate: true });
    expect(isReviewWakeCandidate(card(), {
      ...REVIEW_LANES,
      reviewDelivery: { code: "unknown", owner: "nobody", census: "unknown", stepCensus: 0 },
    })).toEqual({ known: true, candidate: true });
  });

  it("never lets the delivery class swallow an automation or fresh-comment wake", () => {
    const declined = { known: true as const, candidate: false as const, facts: ["the card delivered zero commits over its integration branch and recorded zero step results, so there is nothing to review"] };
    const reviewerOnly = lane(["reviewer"]);
    expect(evaluateWakeTaskBind(reviewerOnly, card(), { reviewCandidacy: declined, automationCorroborated: true }).allowed).toBe(true);
    expect(evaluateWakeTaskBind(reviewerOnly, card(), { reviewCandidacy: declined, freshCommentWake: true }).allowed).toBe(true);
    const withheld = evaluateWakeTaskBind(reviewerOnly, card(), { reviewCandidacy: declined });
    expect(withheld.allowed).toBe(false);
    if (!withheld.allowed) expect(withheld.reason).toContain("nothing to review");
  });

  /*
  THE PARITY CASE: the dispatch authority (`classifyReviewCard`) and the wake seam (`isReviewWakeCandidate`)
  must answer the SAME injected state the same way. The sweep counts the withheld class; the wake declines.
  The divergent control shows both sides keeping the card findable.
  */
  it("answers identically to the dispatch authority for the same injected state", () => {
    const task = card() as unknown as Task;
    const base = {
      task,
      rows: [] as ReviewerRunRow[],
      activeRun: null,
      reviewerFound: true,
      now: Date.parse("2026-11-30T12:00:00.000Z"),
      graceMs: 0,
      startLatencyMs: DEFAULT_REVIEW_START_LATENCY_MS,
      maxAttempts: DEFAULT_REVIEW_MAX_ATTEMPTS,
    };

    const withheld = classifyReviewCard({ ...base, reviewDeliveryCensus: "proven-zero" });
    const wakeWithheld = isReviewWakeCandidate(card(), { ...REVIEW_LANES, reviewDelivery: nothingToReview });
    expect(withheld.bucket).toBe("nothing-to-review");
    expect(withheld.dispatch).toBe(false);
    expect(wakeWithheld.known && !wakeWithheld.candidate).toBe(true);

    const delivered = classifyReviewCard({ ...base, reviewDeliveryCensus: "has-delivery" });
    const wakeDelivered = isReviewWakeCandidate(card(), {
      ...REVIEW_LANES,
      reviewDelivery: { code: "has-delivery", owner: "nobody", census: "has-delivery", stepCensus: 0, branchPresence: "present" },
    });
    expect(delivered.dispatch).toBe(true);
    expect(wakeDelivered).toEqual({ known: true, candidate: true });
  });
});
