import { describe, expect, it } from "vitest";
import {
  UNOWNED_OVERLAP_OBSERVATION_HORIZON_MS,
  OVERLAP_DISCHARGE_PHASES,
  overlapTerminalObligationDischarge,
} from "../tasks/overlap-wait-release.js";

/*
FNXC:OverlapWaitRelease 2026-12-03-16:05 (RUFU-1232 — a holder that can never answer a wait must stop being its subject):
The invariant is general, not the reported card: for every terminal face crossed with every delivery-evidence
state and every phase, the predicate answers either a discharge or a refusal, and it refuses whenever anything
still holds a claim.

Measured need: 66 holders in `done` holding 1031 `observed` waits over 193 cards (oldest observation
2026-09-12), plus 11 deleted holders. Reconciliation could only cancel a terminal obligation with NO delivery to
name and retire one whose delivery was concrete AND settled, so the middle — a holder whose delivery is concrete
but unsettled (`landedFilesCaptureFallback: "attribution-failed"` with no landed sha; a workspace card that
named one repository of two) — wrote nothing on every pass, forever. This predicate is that middle.

This file also records a reversal. An earlier landing of the arm (landed as `ab6a511421`) discharged the
UNATTRIBUTED-RECEIPT shape and refused the concrete-but-unsettled one — precisely inverted from the card: it
cancelled the fail-closed case RUFU-469 chose deliberately ("an absence of proof may not become proof of
absence") and left the measured 66 holders untouched. The `hasConcreteDelivery` conjunct is what separates the
two now, and the two cases below that pin it are the anti-narrowing witnesses for that decision.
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
    phase: "observed",
    hasLiveWorkItem: false,
    hasConcreteDelivery: true,
    retirementClaimed: false,
    ...over,
  });
}

describe("terminal-holder discharge — the forever-pending bucket it closes", () => {
  it("discharges the measured shape: a complete-lane holder whose delivery is concrete but unsettled", () => {
    // `attribution-failed` with no landed sha, or a workspace holder that named one of its repositories:
    // `hasConcreteOverlapDelivery` true beside `overlapDeliveryIsSettled` false. Neither the cancel arm (a
    // delivery exists) nor the retirement arm (it is not settled) can ever write this row.
    expect(decide()).toBe("ready");
  });

  it("discharges a holder that no longer exists on the same terms — a tombstone cannot publish a second time", () => {
    expect(decide({ release: "deleted" })).toBe("ready");
    expect(decide({ release: "missing", blocker: undefined })).toBe("ready");
  });

  it("discharges on both durable phases a terminal wait can rest in, and only those", () => {
    expect(OVERLAP_DISCHARGE_PHASES).toEqual(["observed", "freshness-pending"]);
    for (const phase of OVERLAP_DISCHARGE_PHASES) expect(decide({ phase })).toBe("ready");
  });

  it("leaves the no-delivery case to the existing cancel vocabulary", () => {
    // That arm already writes `cancelled` + `releaseReason`; this one never competes with it.
    expect(decide({ hasConcreteDelivery: false })).toBeUndefined();
  });
});

describe("terminal-holder discharge — what stays a live claim or another arm's row", () => {
  it("refuses a wait whose only proof is an unattributed aggregate receipt: an absence of proof is not proof of absence", () => {
    // The episode names no predecessor-identified delivery, so the cancel arm may neither attribute it nor
    // fabricate a snapshot from it — and discharging it would erase RUFU-469's fail-closed choice. This row
    // stays withheld; that is the deliberate residue, not a bug.
    expect(decide({ hasConcreteDelivery: false })).toBeUndefined();
    expect(decide({ release: "deleted", hasConcreteDelivery: false })).toBeUndefined();
  });

  it("refuses a row the retirement arm already claims, so one write has one cause and one audit population", () => {
    expect(decide({ retirementClaimed: true })).toBeUndefined();
    expect(decide({ release: "deleted", retirementClaimed: true })).toBeUndefined();
  });

  it("refuses every phase outside the discharge pair, however terminal the holder", () => {
    // `analyzing` is a live claim; `revalidation-pending` / `repair-required` are FN-375's drain, whose row,
    // revision and owner belong to that drain alone.
    for (const phase of ["analyzing", "revalidation-pending", "repair-required", "ready", "delivered", "cancelled"]) {
      expect(decide({ phase }), phase).toBeUndefined();
    }
  });

  it("refuses while the holder has a live work item, so a running card is never discharged from a stale read", () => {
    expect(decide({ release: "deleted", hasLiveWorkItem: true })).toBeUndefined();
    expect(decide({ release: "missing", blocker: undefined, hasLiveWorkItem: true })).toBeUndefined();
  });

  it("refuses while the holder retains a checkout, single-repo or per workspace member — the checkout, not the row, protects the files", () => {
    expect(decide({ blocker: holderKeepingCheckout })).toBeUndefined();
    expect(decide({ blocker: holderKeepingWorkspaceCheckout })).toBeUndefined();
  });

  it("refuses every non-terminal face, including a Reset, which is a new wait rather than a dead one", () => {
    // `delivered` / `vacant` answer "did it deliver / is its lane vacant", not "can it ever deliver again",
    // so both keep their own conjuncts and their own vocabulary.
    for (const release of ["reset", "delivered", "vacant", undefined] as const) {
      expect(decide({ release }), String(release)).toBeUndefined();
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
