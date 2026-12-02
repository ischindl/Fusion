import { describe, expect, it } from "vitest";
import {
  UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS,
  overlapTerminalObligationDischarge,
} from "../tasks/overlap-wait-release.js";

/*
FNXC:OverlapWaitRelease 2026-12-02-01:53 (RUFU-1232 — a holder that can never answer a wait must stop being its subject):
The invariant is general, not the reported card: for every terminal face crossed with every delivery-evidence
state, the predicate answers either a discharge phase or a refusal, and it refuses whenever anything still holds a
claim. Measured need: 66 holders in `done` holding 1031 `observed` waits over 193 cards (oldest observation
2026-09-12) plus 11 deleted holders, while reconciliation could only cancel a terminal obligation with no delivery
to name and retire one whose delivery was concrete AND settled — the shapes between those two arms wrote nothing
at all, so the wait had no possible future writer.

The refusal block is the half that matters. A complete-lane holder with a concrete-but-unsettled delivery is
deliberately NOT discharged here: whether the waiter's own branch predates the landed work is answered by the
waiter's checkout through real git ancestry at the execution gate (RUFU-1079's `terminalBlockersWithoutEvidence`),
and this pass has no checkout to probe. Releasing from here would undo what that card bought for 27 cards.
*/
const terminalHolder = { column: "done", worktree: undefined, workspaceWorktrees: undefined } as never;
const holderKeepingCheckout = { column: "done", worktree: "/tmp/wt-held", workspaceWorktrees: undefined } as never;
const holderKeepingWorkspaceCheckout = {
  column: "done",
  worktree: undefined,
  workspaceWorktrees: { "pkg/a": { worktreePath: "/tmp/wt-a" } },
} as never;

function decide(over: Partial<Parameters<typeof overlapTerminalObligationDischarge>[0]> = {}) {
  return overlapTerminalObligationDischarge({
    release: "complete",
    blocker: terminalHolder,
    hasLiveWorkItem: false,
    deliveryUnproven: true,
    hasConcreteDelivery: false,
    hasUnattributedReceiptProof: false,
    revalidationRequested: false,
    ...over,
  });
}

describe("terminal-holder discharge — the two forever-pending classes it closes", () => {
  it("discharges a holder that no longer exists, because no lane can publish its work a second time", () => {
    expect(decide({ release: "deleted" })).toBe("cancelled");
    expect(decide({ release: "missing", blocker: undefined })).toBe("cancelled");
  });

  it("retains concrete-but-unsettled evidence for a gone holder as `ready`, so a wiped waiter branch still re-arms", () => {
    expect(decide({ release: "deleted", hasConcreteDelivery: true })).toBe("ready");
    expect(decide({ release: "missing", blocker: undefined, hasConcreteDelivery: true })).toBe("ready");
  });

  it("discharges the complete-lane obligation held open only by an unattributed legacy receipt", () => {
    // The cancel arm refuses to act on that receipt (it carries no predecessor identity, so it may be neither
    // attributed nor fabricated into a snapshot) and the retirement arm needs an attributed concrete delivery.
    // Nothing else in the pass can ever settle it — that is the hole, and `cancelled` is its honest end.
    expect(decide({ hasUnattributedReceiptProof: true })).toBe("cancelled");
  });

  it("leaves the complete-lane case the cancel arm already handles to that arm", () => {
    expect(decide()).toBeUndefined();
  });
});

describe("terminal-holder discharge — what stays a live claim", () => {
  it("refuses a complete-lane holder with concrete-but-unsettled evidence: that question needs the waiter's own ancestry", () => {
    // RUFU-1079 answers it at the execution gate against real git. This pass has no checkout to probe, so a
    // discharge here would release a waiter whose branch may predate the holder's landed work.
    expect(decide({ hasConcreteDelivery: true })).toBeUndefined();
    expect(decide({ hasConcreteDelivery: true, hasUnattributedReceiptProof: true })).toBeUndefined();
  });

  it("refuses while the holder has a live work item, so a running card is never discharged from a stale read", () => {
    expect(decide({ release: "deleted", hasLiveWorkItem: true })).toBeUndefined();
    expect(decide({ release: "missing", blocker: undefined, hasLiveWorkItem: true })).toBeUndefined();
  });

  it("refuses while the holder retains a checkout, single-repo or per workspace member — the checkout, not the row, protects the files", () => {
    expect(decide({ blocker: holderKeepingCheckout })).toBeUndefined();
    expect(decide({ blocker: holderKeepingWorkspaceCheckout })).toBeUndefined();
  });

  it("refuses while a reviewer revalidation demand is outstanding, because a terminal lane answers no re-check", () => {
    expect(decide({ release: "deleted", revalidationRequested: true })).toBeUndefined();
  });

  it("refuses when the delivery is actually settled — that is the existing retirement arm, not this one", () => {
    expect(decide({ release: "deleted", deliveryUnproven: false })).toBeUndefined();
    expect(decide({ release: "deleted", deliveryUnproven: false, hasConcreteDelivery: true })).toBeUndefined();
  });

  it("refuses every non-terminal face, including a Reset, which is a new wait rather than a dead one", () => {
    for (const release of ["reset", "delivered", "vacant", undefined] as const) {
      expect(decide({ release })).toBeUndefined();
    }
  });
});

describe("unclaimed observation horizon", () => {
  it("is a planning horizon, not a lifetime — the naming arm must fire long before a day", () => {
    // The bound's purpose is that an unowned wait is resolved or named inside one planning window. A value past a
    // day would make the arm a no-op on the measured population (oldest unowned observation: 2026-09-12).
    expect(UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS).toBeGreaterThan(0);
    expect(UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });
});
