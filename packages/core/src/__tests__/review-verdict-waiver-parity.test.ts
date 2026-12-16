/*
FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
Two authorities on this board answer one question — "is this card's `code-review` gate already
satisfied?" — and until this card they disagreed on exactly one shape: the row the SYSTEM waived
automatically after a proven-stale review callback (`status: "skipped"` + `automatedStaleCallbackWaiver`).

  The merge door accepted it: `merge/pre-merge-approval.ts` `hasValidStaleReviewCallbackWaiver` verifies the
  store's receipt row and the `approved` expression in `evaluateStep` counts a `skipped` carrying it.
  The lane's own predicate did not: `hasRecordedCodeReviewVerdict` required `bypassedBy`, and its
  structural row type did not even declare the waiver field, so it could not see the shape at all.

The cost of that disagreement is the review lane re-offering a card forever. `wake-bind.ts` and
`scheduling/review-dispatch-sweep.ts` both read the lane predicate, so a waived card stayed a dispatching
bucket and a `candidate: true` wake while the merge door already considered the gate closed — and after
U10 a heartbeat reviewer session has no surface on which to record a verdict, so every one of those wakes
burned a whole AI session producing nothing. Measured cards: RUFU-281 and RUFU-343, both carrying exactly
the row this file fixtures.

What this file pins is the boundary that makes the fix a SHARING of authority rather than a widening. The
waiver's truth is a store receipt plus a content binding over the card's current diff, and neither exists
in `@fusion/core` — so core receives the merge authority's ANSWER (`waivedGateApproved`) and decides only
whether the row is even eligible to receive it (`hasCodeReviewWaiverCarrier`). Every fail-closed half of
that split is a case below: an answer that was never given, a carrier on a row a newer commit superseded,
and — the operator's own negative control — a `notRunReason` skip that must stay a rescue candidate even
when a caller claims a waiver, because that row never read the change. Deleting any of those rows is what
re-enables an unreviewed merge (RUFU-475) or makes a card permanently unreleasable (RUFU-645).
*/
import { describe, expect, it } from "vitest";
import {
  carriesAuthoredReviewOutcome,
  hasCodeReviewWaiverCarrier,
  hasRecordedCodeReviewVerdict,
  latestCodeReviewStepResult,
} from "../workflows/review-verdict-state.js";
import { CODE_REVIEW_GROUP_ID } from "../workflows/builtin-code-review-group.js";
import {
  hasCodeReviewWaiverCarrier as hasCodeReviewWaiverCarrierBarrel,
  hasRecordedCodeReviewVerdict as hasRecordedCodeReviewVerdictBarrel,
  latestCodeReviewStepResult as latestCodeReviewStepResultBarrel,
} from "../index.js";
import {
  hasCodeReviewWaiverCarrier as hasCodeReviewWaiverCarrierGate,
  hasRecordedCodeReviewVerdict as hasRecordedCodeReviewVerdictGate,
  latestCodeReviewStepResult as latestCodeReviewStepResultGate,
  hasValidStaleReviewCallbackWaiver as hasValidStaleReviewCallbackWaiverGate,
} from "../index.gate.js";
import { hasReviewInputCaptureFailure } from "../workflows/workflow-step-results.js";
import * as coreBarrel from "../index.js";
import * as gateBarrel from "../index.gate.js";

const RECEIPT_ID = "waiver-receipt-1";
const ISSUED_AT = "2026-11-30T00:00:00.000Z";

/** The carrier exactly as `task-mutation-ops.ts` writes it: no verdict, and the attempt it replaced. */
function waivedRow(patch: Record<string, unknown> = {}) {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    phase: "pre-merge",
    reviewKind: "code",
    status: "skipped",
    supersededAt: null,
    startedAt: "2026-11-29T23:00:00.000Z",
    priorAttempts: [{ workflowStepId: CODE_REVIEW_GROUP_ID, status: "failed", startedAt: "2026-11-29T22:00:00.000Z", completedAt: null }],
    automatedStaleCallbackWaiver: {
      receiptId: RECEIPT_ID,
      policyVersion: "fn-9429-v1",
      actor: "system:stale-review-callback-waiver",
      reason: "proven-stale-code-review-callback",
      issuedAt: ISSUED_AT,
      priorStatus: "failed",
      attemptId: "failed:2026-11-29T22:00:00.000Z:",
    },
    ...patch,
  } as never;
}

/** The shape this sweep exists to rescue: a check that could not run, no authority behind it. */
function notRunRow() {
  return {
    workflowStepId: CODE_REVIEW_GROUP_ID,
    workflowStepName: "Code Review",
    phase: "pre-merge",
    reviewKind: "code",
    status: "skipped",
    supersededAt: null,
    notRunReason: "gate never dispatched",
  } as never;
}

const card = (...results: unknown[]) => ({ workflowStepResults: results as never });

describe("hasRecordedCodeReviewVerdict: the waiver arm counts only on the merge authority's answer", () => {
  it("records the verdict for a waived row once the merge authority says the gate is approved", () => {
    // The symptom case: RUFU-281 / RUFU-343's exact row. Before RUFU-872 this was false.
    expect(hasRecordedCodeReviewVerdict(card(waivedRow()), true)).toBe(true);
  });

  it("does NOT record it when nobody consulted the merge authority (fail-closed default = today's behavior)", () => {
    const waived = card(waivedRow());
    expect(hasRecordedCodeReviewVerdict(waived)).toBe(false);
    expect(hasRecordedCodeReviewVerdict(waived, false)).toBe(false);
  });

  it("does NOT record it when a newer commit superseded the waived row", () => {
    const superseded = card(waivedRow({ supersededAt: "2026-11-30T01:00:00.000Z" }));
    expect(hasRecordedCodeReviewVerdict(superseded, true)).toBe(false);
  });

  it("refuses a caller's `true` for a notRunReason skip that carries no carrier (core-side forgery guard)", () => {
    // The operator's negative control. Without the carrier requirement inside core, a caller could hand
    // `true` to any `skipped` row and erase the rescue layer that owns this card.
    const notRun = card(notRunRow());
    expect(hasCodeReviewWaiverCarrier(notRun)).toBe(false);
    expect(hasRecordedCodeReviewVerdict(notRun, true)).toBe(false);
  });

  it("still counts an operator bypass without asking the merge authority anything", () => {
    const bypassed = card({
      workflowStepId: CODE_REVIEW_GROUP_ID,
      status: "skipped",
      supersededAt: null,
      bypassedBy: "operator-1",
    });
    expect(hasRecordedCodeReviewVerdict(bypassed)).toBe(true);
  });

  it("keeps every pre-existing arm intact: passed, and an authored failing outcome", () => {
    expect(hasRecordedCodeReviewVerdict(card({
      workflowStepId: CODE_REVIEW_GROUP_ID, status: "passed", supersededAt: null, verdict: "APPROVE",
    }))).toBe(true);
    const authored = {
      workflowStepId: CODE_REVIEW_GROUP_ID, status: "failed", supersededAt: null, verdict: "REVISE",
    };
    expect(hasRecordedCodeReviewVerdict(card(authored))).toBe(true);
    expect(carriesAuthoredReviewOutcome(authored)).toBe(true);
    expect(carriesAuthoredReviewOutcome({ status: "failed" })).toBe(false);
  });

  it("does not honour a carrier on a row that a newer live row replaced", () => {
    // `latestCodeReviewStepResult` mirrors the merge door's array-last rule, so the OLD carrier is no
    // longer this gate's evidence and the caller's answer has nothing to attach to.
    const replaced = card(
      waivedRow(),
      { workflowStepId: CODE_REVIEW_GROUP_ID, status: "pending", supersededAt: null },
    );
    expect(hasCodeReviewWaiverCarrier(replaced)).toBe(false);
    expect(hasRecordedCodeReviewVerdict(replaced, true)).toBe(false);
  });

  it("reads the live row the same way the merge door does, and ignores other gates", () => {
    expect(latestCodeReviewStepResult(card(waivedRow()))?.status).toBe("skipped");
    expect(latestCodeReviewStepResult(card(
      waivedRow(),
      { workflowStepId: "post-merge-verification", status: "passed" },
    ))?.workflowStepId).toBe(CODE_REVIEW_GROUP_ID);
    expect(latestCodeReviewStepResult(card({ workflowStepId: "plan-review", status: "passed" }))).toBeUndefined();
    expect(latestCodeReviewStepResult({ workflowStepResults: null })).toBeUndefined();
    expect(hasCodeReviewWaiverCarrier({ workflowStepResults: null })).toBe(false);
    expect(hasCodeReviewWaiverCarrier({ workflowStepResults: [] })).toBe(false);
  });

  it("treats a waived row that also carries an operator bypass as bypass-owned, not waiver-owned", () => {
    // Two authorities must never both claim one row; the bypass arm already counts it.
    const both = card(waivedRow({ bypassedBy: "operator-9" }));
    expect(hasCodeReviewWaiverCarrier(both)).toBe(false);
    expect(hasRecordedCodeReviewVerdict(both)).toBe(true);
  });
});

describe("both core barrels expose the parity symbols (index.gate.ts is the engine-core gate closure)", () => {
  /*
  FNXC:MergeGatePolicy 2026-11-30-04:04 (RUFU-872):
  `review-lane-dispatch-sweep.test.ts` is an `engine-core` gate file and that vitest project resolves
  `@fusion/core` to the bundle built from `index.gate.ts`. A value export added only to `index.ts` therefore
  compiles, passes every package-scoped run, and goes red ONLY in `pnpm test:gate` — the FN-8651 class this
  pin exists to make local. Same both-barrels shape `agent-log-read-guard.test.ts` establishes.
  */
  it("exports hasCodeReviewWaiverCarrier / latestCodeReviewStepResult / hasRecordedCodeReviewVerdict from both", () => {
    expect(typeof hasCodeReviewWaiverCarrierBarrel).toBe("function");
    expect(typeof latestCodeReviewStepResultBarrel).toBe("function");
    expect(hasCodeReviewWaiverCarrierGate).toBe(hasCodeReviewWaiverCarrier);
    expect(latestCodeReviewStepResultGate).toBe(latestCodeReviewStepResult);
    expect(hasRecordedCodeReviewVerdictGate).toBe(hasRecordedCodeReviewVerdict);
    expect(hasCodeReviewWaiverCarrierBarrel).toBe(hasCodeReviewWaiverCarrier);
  });

  it("exposes the merge authority's receipt-verified waiver predicate from the gate barrel too", () => {
    // The engine's parity resolver consumes it through the gate closure; an unmirrored value import
    // resolves as `undefined` at gate-bundle runtime rather than at compile time.
    expect(typeof gateBarrel.hasValidStaleReviewCallbackWaiver).toBe("function");
    expect(gateBarrel.hasValidStaleReviewCallbackWaiver).toBe(hasValidStaleReviewCallbackWaiverGate);
    expect(coreBarrel.hasValidStaleReviewCallbackWaiver).toBe(hasValidStaleReviewCallbackWaiverGate);
  });

  /*
  FNXC:StaleReviewCallbackWaiver 2026-12-16-02:51 (RUFU-475):
  The narrowing's ONE shared predicate is consumed as a VALUE by the engine sweep and the store choke
  point, and the gate bundle resolves @fusion/core to index.gate.ts - so an export present only in the
  main barrel compiles, passes every package-scoped run, and resolves to `undefined` ONLY under
  engine-core. Same both-barrels shape as the predicate above.
  */
  it("exposes the capture-failure refusal predicate from both barrels identically", () => {
    expect(typeof gateBarrel.hasReviewInputCaptureFailure).toBe("function");
    expect(typeof coreBarrel.hasReviewInputCaptureFailure).toBe("function");
    expect(gateBarrel.hasReviewInputCaptureFailure).toBe(hasReviewInputCaptureFailure);
    expect(coreBarrel.hasReviewInputCaptureFailure).toBe(hasReviewInputCaptureFailure);
    // Behaviour over the persisted shape the sweep reads: a cause on the row or a preserved prior selects.
    expect(gateBarrel.hasReviewInputCaptureFailure({ reviewInputProofReason: "git-diff-too-large" } as never)).toBe(true);
    expect(gateBarrel.hasReviewInputCaptureFailure({
      priorAttempts: [{ reviewInputProofReason: "no-diff-base" } as never],
    } as never)).toBe(true);
    expect(gateBarrel.hasReviewInputCaptureFailure({} as never)).toBe(false);
  });

  it("behaves identically through the gate barrel on the symptom row and on its negative control", () => {
    expect(hasRecordedCodeReviewVerdictGate(card(waivedRow()), true)).toBe(true);
    expect(hasRecordedCodeReviewVerdictGate(card(notRunRow()), true)).toBe(false);
    expect(hasCodeReviewWaiverCarrierGate(card(notRunRow()))).toBe(false);
  });
});
