import { describe, expect, it } from "vitest";
import { resolveStallReason, stallReasonVisibleOnFace, isPausedFamilyCode, type StallContext } from "../stallReason";
import { shouldShowStalePausedReviewBadge } from "../stalePausedReviewCopy";

/*
FNXC:PausedBadgeInvariant 2026-12-02-02:18 (RUFU-465 Step 6):
The report was a card showing a PAUSED badge while nothing had ever paused it. The card's own payload was
measured first, as the plan required, and it carries no pause bytes at all — `paused`, `user_paused`,
`paused_reason`, `paused_by_agent_id`, `external_block` and `cumulative_paused_ms` are all empty/zero on
RUFU-457, SANE-480, SANE-482 and SANE-502 in the live database, and the card's retained history holds not
one pause or hold mutation. So the badge could not have come from a pause that the UI mis-rendered: the
render rule and the stall ladder both read those fields, and they were empty.

What the measurement DID expose is the one seam where paused-looking copy is derivable without a pause byte:
`stalePausedReview` is a READ-TIME derivation whose own predicate includes `paused === true`, yet the
ladder's `stale-paused-review` rung reads the derived signal and not the field it was derived from. A payload
that carried the derivation from an earlier read while the row's `paused` had already become false would
classify as `stale-paused-review` with the label "Paused stall" — and would clear on the next full read,
because the re-read drops the derivation. That matches the reported shape's transience exactly: the operator
observed the board showing the truth after a refresh, so any diagnosis predicting a badge that SURVIVES a
refresh was already wrong.

It is not currently reachable to the UI: `stallReasonVisibleOnFace` excludes that code (a dedicated review
affordance owns it), and both surfaces that render its copy pair it with `shouldShowStalePausedReviewBadge`,
which re-checks `paused`. So this change codes NO behavior fix — inventing one would have meant guessing at
dispositions from a payload that disproves them, which is the thing the payload-first gate exists to stop.

What ships instead is the invariant, so the unreachability stays true rather than becoming a coincidence:
- **No surface may render paused-family copy for a card the row itself disproves.** A derived signal is a
  claim about the fields it was derived from, never an independent fact.
- The two authorities over one fact must not diverge in a user-visible direction. The ladder may be broader
  than the badge ONLY while the face-visibility predicate closes the gap; the test names that pairing so a
  future edit that widens visibility silently is caught here rather than reported as a phantom badge.
*/

const t = ((_key: string, fallback: string) => fallback) as StallContext["t"];
const ctx = { t } as StallContext;

const stalePausedSignal = { code: "stale-paused-review", ageMs: 999, thresholdMs: 1 } as never;

/** A card the row itself says is NOT paused, carrying a stale read-time derivation of a pause. */
function disprovedPauseSubject() {
  return {
    id: "SANE-480",
    column: "in-review",
    status: null,
    paused: false,
    userPaused: false,
    pausedReason: undefined,
    pausedByAgentId: undefined,
    stalePausedReview: stalePausedSignal,
  } as never;
}

describe("paused-badge invariant: a card the row disproves cannot wear paused copy", () => {
  it("refuses the stale-paused-review badge for a card whose own `paused` is false", () => {
    // The badge authority that every rendering surface is gated on.
    expect(shouldShowStalePausedReviewBadge(disprovedPauseSubject() as never)).toBe(false);
  });

  it("withholds the generic face chip for a paused-looking code the badge authority refuses", () => {
    /*
    This is the load-bearing pairing. The ladder is deliberately broader than the badge, so if face
    visibility ever admitted `stale-paused-review`, the guard above stops existing and a stale derivation
    alone would put "Paused stall" on a card no one paused. This assertion is what makes that combination a
    test failure instead of an operator report.
    */
    const subject = disprovedPauseSubject();
    const stall = resolveStallReason(subject, ctx);
    expect(stall?.code).toBe("stale-paused-review");
    expect(stall?.badgeLabel).toBe("Paused stall");
    expect(stallReasonVisibleOnFace(subject, stall)).toBe(false);
  });

  it("keeps the resolver's paused-family codes behind an actual pause byte", () => {
    const pausedFamilySubjects: Array<Record<string, unknown>> = [
      // Each pause code needs its own byte; none may be reached from a derived signal alone.
      { column: "in-review", paused: false, userPaused: false, pausedByAgentId: "agent-x" },
      { column: "in-review", paused: false, userPaused: false, pausedReason: "duplicate-decision-required" },
      { column: "todo", paused: false, userPaused: false },
    ];
    for (const raw of pausedFamilySubjects) {
      const stall = resolveStallReason(raw as never, ctx);
      if (stall) {
        expect(isPausedFamilyCode(stall.code), `no pause byte -> ${stall.code}`).toBe(false);
      }
    }
  });

  it("still names a real pause, so the invariant costs no legitimate badge", () => {
    const engineParked = resolveStallReason({ column: "in-review", paused: true } as never, ctx);
    expect(engineParked?.code).toBe("engine-paused");
    expect(isPausedFamilyCode(engineParked!.code)).toBe(true);

    const operatorPaused = resolveStallReason({ column: "todo", userPaused: true } as never, ctx);
    expect(operatorPaused?.code).toBe("user-paused");

    const genuinelyStale = { column: "in-review", paused: true, stalePausedReview: stalePausedSignal } as never;
    expect(shouldShowStalePausedReviewBadge(genuinelyStale)).toBe(true);
    /*
    The resolver ranks the pause itself (`engine-paused`) ABOVE the stale-review derivation, so a genuinely
    paused card classifies as the pause while the dedicated `Paused stall` badge still renders from the badge
    authority. Asserting the ladder's precedence here keeps the next reader from "fixing" rung 14 into a
    rung-5 override and silently removing the pause cause from the detail banner's ordering.
    */
    expect(resolveStallReason(genuinelyStale, ctx)?.code).toBe("engine-paused");
  });

  it("prefers the external-block notice over paused copy it itself wrote", () => {
    /*
    An external block WRITES `paused: true` plus `pausedReason: "external-block"` onto the card, so a paused
    byte alone is not evidence of a pause a human should unwind. TaskCard renders Blocked, not Paused, and the
    classifier must agree or the card face and its notice name different causes.
    */
    const subject = {
      column: "in-review",
      // `buildTaskExternalBlockPatch` writes the status alongside the fence, and `isTaskExternallyBlocked`
      // reads that conjunction. RUFU-648 makes the FENCE the authority for recovery, but the classifier still
      // asks for the mirror, so the fixture states both rather than asserting a shape the code never writes.
      status: "blocked",
      paused: true,
      pausedReason: "external-block",
      externalBlock: { origin: "external-cause", code: "NETWORK", message: "Network unreachable", column: "in-review", pausedAt: new Date().toISOString() },
    } as never;
    const stall = resolveStallReason(subject, ctx);
    expect(stall?.code).toBe("external-block");
    // TaskCard's own predicate: blocked outranks paused, so the Paused badge must not also render.
    expect(stallReasonVisibleOnFace(subject, stall)).toBe(false);
  });

  /*
   * FNXC:PausedBadgeInvariant 2026-12-02-11:05 (RUFU-465 code-review P2):
   * The report's other half was "a badge on a card nobody paused, which a refresh fixed" — the shape a render
   * pass that carried one card's paused state onto its neighbour produces. Step 6's payload measurement could
   * not reproduce that mechanism (none of the reported cards carries pause bytes, and no shipped authority
   * reads a neighbour), so this leg does NOT claim to have found or fixed it; it refuses to leave the
   * mechanism unguarded either. What is cheap and mechanism-anchored is the ISOLATION half: every paused-copy
   * authority is a pure function of the one card it was handed, and this is the guard that keeps it that way.
   * A module-level memo keyed on anything but the card, or a shared mutable "last pause" used by a ladder rung,
   * fails here — with the sibling present, absent, and seen in the opposite call order, and with the quiet card
   * measured again after the sibling is gone.
   */
  it("computes one card's paused copy from that card alone, whatever its siblings look like", () => {
    const quiet = {
      id: "RUFU-457",
      column: "in-review",
      status: null,
      paused: false,
      userPaused: false,
      stalePausedReview: undefined,
    } as never;
    const pausedSibling = {
      id: "SANE-482",
      column: "in-review",
      status: null,
      // A REAL pause this time: the sibling must be capable of wearing the badge, or the isolation claim is
      // vacuous and a sibling-blind implementation passes for the wrong reason.
      paused: true,
      userPaused: true,
      stalePausedReview: stalePausedSignal,
    } as never;

    const quietAlone = { badge: shouldShowStalePausedReviewBadge(quiet), stall: resolveStallReason(quiet, ctx) };
    const siblingBadges = shouldShowStalePausedReviewBadge(pausedSibling);

    // The sibling really does badge — proof the two cards were not both built inert.
    expect(siblingBadges).toBe(true);

    // Present-first, present-last, and never-present: one verdict, so no render-pass ordering can move it.
    expect(shouldShowStalePausedReviewBadge(quiet)).toBe(quietAlone.badge);
    expect(resolveStallReason(quiet, ctx)?.code).toBe(quietAlone.stall?.code);
    // The sibling wears BOTH: the ladder ranks the human pause above the stale-review derivation (the rung
    // precedence pinned above), while the dedicated badge still renders from the badge authority. A leak would
    // show up as the quiet card's verdict moving toward either of these, which the assertions below measure.
    const siblingStall = resolveStallReason(pausedSibling, ctx);
    expect(siblingStall?.code).toBe("user-paused");
    expect(shouldShowStalePausedReviewBadge(quiet)).toBe(false);
    expect(resolveStallReason(quiet, ctx)?.code).toBe(quietAlone.stall?.code);
    // Measured again after the sibling is gone: a verdict that survives its input's removal is cached state.
    expect(shouldShowStalePausedReviewBadge(quiet)).toBe(false);
    expect(shouldShowStalePausedReviewBadge(pausedSibling)).toBe(true);
  });
});
