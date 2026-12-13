import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON, STALE_CONTENT_APPROVAL_BLOCKER, type StalePausedReviewSignal, type Task } from "@fusion/core";

import {
  getStaleContentParkCopy,
  isStaleContentStallPark,
  resolveStaleContentParkDisposition,
  type StaleContentParkSubject,
} from "../staleContentParkCopy";
import { getStalePausedReviewCopy } from "../stalePausedReviewCopy";
import { getInReviewStallDeadlockCopy } from "../inReviewStallCopy";
import { resolveStallReason, type StallContext, type StallSubject } from "../stallReason";

/*
FNXC:StaleContentParkCopy 2026-12-13-13:33 (RUFU-1066, rescued from RUFU-342 tag 188fe08674):
RUFU-301's card read on every surface as an ordinary pause: badge "paused", action "Resume the card",
and after the stale threshold "Disposition options: unpause, retry, archive". None of that named the
recorded condition (an approval made against different content) or the lane that re-reads it, and the
instruction it gave the operator would have produced a second park with the same sentence.

These cases pin the two dispositions the release lane actually distinguishes, and that the generic
copy is only replaced for THIS park. The engine park's error sentence is composed from core's canonical
blocker constant rather than a literal, because the classifier the release lane uses is
`isStaleContentApprovalBlocker` over that same constant — a local copy of the wording would let this
copy drift into promising a re-check for a card the lane will not touch.

The workspace fixture carries trunk's `Record<string, WorkspaceWorktreeEntry>` shape (the tag-era test
used an array, which the tag's own `Array.isArray` check never matched on a real card; the port
consumes core's canonical `isWorkspaceTask`, so the fixture states the shape the board actually holds).
*/

const PARK_ERROR = `In-review stall deadlock: merge-blocker repeated 3x without progress. ${STALE_CONTENT_APPROVAL_BLOCKER}`;
const STALE_PAUSED_SIGNAL: StalePausedReviewSignal = {
  code: "stale-paused-review",
  reason: "Task has remained paused in review beyond threshold",
  observedAt: "2026-05-14T00:00:00.000Z",
  ageMs: 86_400_000,
  thresholdMs: 86_400_000,
};

function park(overrides: Partial<StaleContentParkSubject> = {}): StaleContentParkSubject {
  return {
    paused: true,
    userPaused: false,
    pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
    error: PARK_ERROR,
    autoMerge: undefined,
    ...overrides,
  };
}

describe("staleContentParkCopy", () => {
  it("names the condition and its automatic owner for a singular card the re-check serves", () => {
    const copy = getStaleContentParkCopy(park());

    expect(copy?.disposition).toBe("auto-recheck");
    expect(copy?.badgeLabel).toBe("Review re-check");
    expect(copy?.headline).toBe("Waiting for a review of the current content");
    // The copy must say what is compared and what is NOT claimed: no verdict is authored for the card.
    expect(copy?.description).toContain("approval on record was made against different content");
    expect(copy?.description).toContain("No verdict is written on the card's behalf");
    expect(copy?.suggestedAction).toContain("Nothing is needed from you");
    // And it must not read as a fault needing a repair.
    expect(copy?.suggestedAction.toLowerCase()).not.toContain("unpause");
  });

  it.each([
    ["a workspace delivery the singular reroute cannot serve", { workspaceWorktrees: { "packages/core": { worktreePath: "/wt/core", branch: "fusion/rufu-342" } } }],
    ["a card under the project's human-review hold", { autoMerge: false }],
  ] as const)("names the operator as the owner for %s", (_label, overrides) => {
    const subject = park(overrides as Partial<StaleContentParkSubject>);
    expect(resolveStaleContentParkDisposition(subject)).toBe("operator-held");

    const copy = getStaleContentParkCopy(subject);
    expect(copy?.badgeLabel).toBe("Paused stall");
    expect(copy?.headline).toBe("Paused: the approval on record covers different content");
    // No promise of an automatic pass, and a real action for the person who owns it.
    expect(copy?.description).toContain("not one the automatic re-check serves");
    expect(copy?.suggestedAction).toContain("Run the review again against the current content");
  });

  it.each([
    ["not paused", park({ paused: false })],
    ["paused by an operator over the park", park({ userPaused: true })],
    ["paused for another reason", park({ pausedReason: "manual-review-hold" })],
    ["paused with no pause reason", park({ pausedReason: undefined })],
    ["an unrelated blocker sentence", park({ error: "AUTO_MERGE_RETRY_REJECTED: merge conflict in package.json" })],
    ["no error at all", park({ error: undefined })],
  ] as const)("leaves %s to the generic paused copy", (_label, subject) => {
    expect(isStaleContentStallPark(subject)).toBe(false);
    expect(getStaleContentParkCopy(subject)).toBeUndefined();
  });
});

describe("stalePausedReviewCopy", () => {
  it("reads the engine's stale-content park as that park instead of a generic threshold pause", () => {
    const copy = getStalePausedReviewCopy(STALE_PAUSED_SIGNAL, park());

    expect(copy.badgeLabel).toBe("Review re-check");
    expect(copy.headline).toBe("Waiting for a review of the current content");
    // The old instruction is exactly what must be gone: unpausing re-parks the card on the same sentence.
    expect(copy.suggestedAction).not.toContain("archive");
    // The code stays the signal's own so every surface keeps its existing behavior.
    expect(copy.code).toBe("stale-paused-review");
  });

  it("keeps the generic copy for a paused review card this park does not describe", () => {
    const ordinary = getStalePausedReviewCopy(STALE_PAUSED_SIGNAL, park({ error: "task is paused (human-plan-approval)" }));
    expect(ordinary.badgeLabel).toBe("Paused stall");
    expect(ordinary.headline).toBe("Paused in review beyond threshold");
    expect(ordinary.suggestedAction).toContain("unpause, retry, archive");

    const noSubject = getStalePausedReviewCopy(STALE_PAUSED_SIGNAL);
    expect(noSubject).toEqual(ordinary);
  });
});

describe("in-review deadlock copy", () => {
  it("replaces the manual-recovery instruction for the stale-content park only", () => {
    const parked = getInReviewStallDeadlockCopy({ ...park(), log: [] } as Pick<Task, "pausedReason" | "log"> & Partial<StaleContentParkSubject>);
    expect(parked?.headline).toBe("Waiting for a review of the current content");
    expect(parked?.nextAction).toContain("Nothing is needed from you");

    // A deadlock park whose blocker cannot be read keeps the existing generic instruction verbatim.
    const generic = getInReviewStallDeadlockCopy({
      pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
      log: [{ timestamp: "2026-05-14T00:00:00.000Z", action: "In-review stall auto-disposed [merge-blocker]" }],
    });
    expect(generic?.headline).toBe("In-review deadlock auto-disposed");
    expect(generic?.nextAction).toContain("unpause");
  });
});

describe("stall reason resolver", () => {
  function makeContext(): StallContext {
    const t = ((key: string, fallback?: unknown) => (typeof fallback === "string" ? fallback : key)) as unknown as TFunction<"app">;
    return { t, dataAsOfMs: Date.parse("2026-05-15T00:00:00.000Z") } as StallContext;
  }

  function stallSubject(over: Partial<StallSubject> = {}): StallSubject {
    return {
      column: "in-review",
      updatedAt: "2026-05-14T00:00:00.000Z",
      ...over,
    } as StallSubject;
  }

  const context = makeContext();

  it("resolves the engine's stale-content stall park to its own reason", () => {
    const reason = resolveStallReason(stallSubject({
      paused: true,
      pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
      status: "failed",
      error: PARK_ERROR,
    }), context);

    expect(reason?.headline).toBe("Waiting for a review of the current content");
    expect(reason?.suggestedAction).toContain("Nothing is needed from you");
    // The code stays in the pause family, so visibility and suppression behave as before.
    expect(reason?.code).toBe("engine-paused");
    expect(reason?.ageMs).toBe(86_400_000);
  });

  it("keeps the generic engine-pause copy for a park with a different blocker", () => {
    const reason = resolveStallReason(stallSubject({
      paused: true,
      pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
      status: "failed",
      error: "In-review stall deadlock: merge-blocker repeated 3x without progress. merge conflict in package.json",
    }), context);

    expect(reason?.code).toBe("engine-paused");
    expect(reason?.headline).not.toBe("Waiting for a review of the current content");
    expect(reason?.description).toBe("This card is paused and will not move until it is resumed.");
  });

  it("ranks the park copy above the stale-paused-review signal it also carries", () => {
    const reason = resolveStallReason(stallSubject({
      paused: true,
      pausedReason: IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
      status: "failed",
      error: PARK_ERROR,
      stalePausedReview: STALE_PAUSED_SIGNAL,
    }), context);

    expect(reason?.headline).toBe("Waiting for a review of the current content");
  });
});