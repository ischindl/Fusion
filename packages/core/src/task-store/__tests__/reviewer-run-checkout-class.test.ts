/*
FNXC:ReviewLaneDispatch 2026-12-12-10:42 (RUFU-559):
The checkout-unrecorded close class, asserted as the INVARIANT rather than the single reported repro. The
stranded-run sweep names a proven-dead attempt on a card carrying neither `worktree` nor `branch` with
`engine-lost:checkout-unrecorded:` instead of the generic `engine-lost:` sentence, so the class is countable
in `failure_reasons` without prose entering run-audit. Three contracts are pinned here:

1. The predicate is true ONLY for both-unset, and an empty or whitespace-only string counts as unset - every
   partial state (worktree only, branch only, both set) takes the generic reason. The name may claim only
   "the row records no checkout", never "the checkout was removed": nothing proves who cleared the fields.
2. The derivation maps those facts onto the CLOSED enum, and the composition keeps the generic sentence
   byte-identical while namespacing the checkout token under the shared `engine-lost:` prefix.
3. `isEngineLossReviewerRun` (the dispatch-budget exemption's matcher) answers true for the new value, so
   the exemption is proven to apply by construction rather than assumed.

No PostgreSQL: every surface under test is pure. The count reader's SQL lives behind the PG-gated
`reviewer-run-stranded-count.pg.test.ts`.
*/
import { describe, expect, it } from "vitest";

import {
  composeEngineLossReviewerRunCloseReason,
  deriveReviewerRunCloseReason,
  isEngineLossReviewerRun,
  isReviewerCheckoutUnrecorded,
  REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN,
  REVIEWER_RUN_CLOSE_REASONS,
  REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX,
} from "../reviewer-run-ledger.js";

describe("isReviewerCheckoutUnrecorded (RUFU-559 close-class predicate)", () => {
  it("is true only when BOTH checkout fields are unset", () => {
    expect(isReviewerCheckoutUnrecorded({ worktree: null, branch: null })).toBe(true);
    expect(isReviewerCheckoutUnrecorded({})).toBe(true);
    expect(isReviewerCheckoutUnrecorded({ worktree: undefined, branch: undefined })).toBe(true);
  });

  it("treats an empty or whitespace-only field as unset", () => {
    expect(isReviewerCheckoutUnrecorded({ worktree: "", branch: "" })).toBe(true);
    expect(isReviewerCheckoutUnrecorded({ worktree: "   ", branch: "\t" })).toBe(true);
    // One populated field is a checkout record; whitespace does not erase it.
    expect(isReviewerCheckoutUnrecorded({ worktree: "  ", branch: "/wt/card" })).toBe(false);
    expect(isReviewerCheckoutUnrecorded({ worktree: "/wt/card", branch: "  " })).toBe(false);
  });

  it("is false for every partial state (the invariant, not the single repro)", () => {
    expect(isReviewerCheckoutUnrecorded({ worktree: "/wt/card", branch: null })).toBe(false);
    expect(isReviewerCheckoutUnrecorded({ worktree: null, branch: "fusion/card" })).toBe(false);
    expect(isReviewerCheckoutUnrecorded({ worktree: "/wt/card", branch: "fusion/card" })).toBe(false);
  });
});

describe("deriveReviewerRunCloseReason (the closed enum)", () => {
  it("maps both-unset to checkout-unrecorded and every other state to engine-lost", () => {
    expect(deriveReviewerRunCloseReason({ worktree: null, branch: null })).toBe(
      REVIEWER_RUN_CLOSE_REASONS.checkoutUnrecorded,
    );
    expect(deriveReviewerRunCloseReason({ worktree: "  ", branch: "" })).toBe(
      REVIEWER_RUN_CLOSE_REASONS.checkoutUnrecorded,
    );
    expect(deriveReviewerRunCloseReason({ worktree: "/wt/card", branch: null })).toBe(
      REVIEWER_RUN_CLOSE_REASONS.engineLost,
    );
    expect(deriveReviewerRunCloseReason({ worktree: null, branch: "fusion/card" })).toBe(
      REVIEWER_RUN_CLOSE_REASONS.engineLost,
    );
    expect(deriveReviewerRunCloseReason({ worktree: "/wt/card", branch: "fusion/card" })).toBe(
      REVIEWER_RUN_CLOSE_REASONS.engineLost,
    );
  });
});

describe("composeEngineLossReviewerRunCloseReason", () => {
  const detail = "no live session behind the attempt at reconcile";

  it("keeps the generic sentence byte-identical for the engine-lost class", () => {
    expect(composeEngineLossReviewerRunCloseReason(REVIEWER_RUN_CLOSE_REASONS.engineLost, detail)).toBe(
      `engine-lost: ${detail}`,
    );
  });

  it("namespaces the checkout token under the shared prefix", () => {
    const composed = composeEngineLossReviewerRunCloseReason(
      REVIEWER_RUN_CLOSE_REASONS.checkoutUnrecorded,
      detail,
    );
    expect(composed).toBe(`${REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX}${REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN}: ${detail}`);
    expect(composed.startsWith(REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX)).toBe(true);
  });
});

describe("isEngineLossReviewerRun inherits the exemption by construction", () => {
  it("answers true for a checkout-unrecorded close reason", () => {
    expect(isEngineLossReviewerRun({
      failureReasons: ["engine-lost:checkout-unrecorded: no live session behind the attempt at reconcile"],
    })).toBe(true);
  });

  it("still answers true for the generic sentence and false for other classes", () => {
    expect(isEngineLossReviewerRun({
      failureReasons: ["engine-lost: no live session behind the attempt at reconcile"],
    })).toBe(true);
    expect(isEngineLossReviewerRun({
      failureReasons: ["dispatch-failed: the wake threw"],
    })).toBe(false);
    expect(isEngineLossReviewerRun({ failureReasons: [] })).toBe(false);
    expect(isEngineLossReviewerRun({})).toBe(false);
  });
});