import { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON, isStaleContentApprovalBlocker, isWorkspaceTask } from "@fusion/core";
import type { Task } from "@fusion/core";

/*
FNXC:StaleContentParkCopy 2026-12-13-13:33 (RUFU-1066, rescued from RUFU-342 tag 188fe08674):
The card face of the engine's own stale-content stall park.

A card the in-review stall ladder parked for a stale-content approval refusal used to read on every
surface as an ordinary pause: badge "paused", headline "Paused — in-review-stall-deadlock", action
"Resume the card". That copy was wrong in both directions. It named no condition anyone could check,
and its action told the operator to do by hand what a recovery lane either does on its own or refuses
for a reason the operator cannot see. Measured on RUFU-301: the card sat badged as a plain pause while
its real state was "the approval on record was made against different content, and the review gate has
not looked at the current content since".

The copy therefore states the recorded condition and names its owner, and it distinguishes the two
shapes the board can actually observe from the card's own fields:

- `auto-recheck`: singular content with auto-merge consent. `recoverMergeableReviewTasks` re-reads the
  blocker on every startup and maintenance pass. When the condition no longer applies the pause is
  lifted and the merge door re-evaluates the card; while it applies, the review gate is re-seeded as
  pending. Either way no verdict is authored for the card, so the copy must not read as "approved" and
  must not read as awaiting a human.
- `operator-held`: a workspace card or a card the project's human-review hold covers
  (`autoMerge: false`). The automatic lane refuses both by contract, so promising a re-check here would
  be the false hope this change exists to remove. The operator is the owner.

Anything that is not this park returns `undefined` so unrelated parks keep their existing copy
byte-for-byte: this module narrows copy, it never replaces it.

The two dispositions mirror the release lane's own consent gate on trunk (RUFU-343 admission +
RUFU-413 widening): a workspace delivery and a human-review hold are refused there, so they must not
be described as automatic here.

FNXC:StaleContentParkCopyDrift 2026-12-13-13:33 (RUFU-1066):
The tag's original disposition check read `Array.isArray(subject.workspaceWorktrees)`, but the field
has been `Record<string, WorkspaceWorktreeEntry>` since the tag's own merge base - the array check
could never fire on a real card, so workspace deliveries silently read as automatic re-checks. The
port consumes core's canonical `isWorkspaceTask` predicate (the same one the mergeable filter and the
release lane read) instead of re-deriving the shape locally, so the card face and the lane that owns
the park agree on what a workspace delivery is.
*/

/** The two dispositions a stale-content stall park can have, decided by the release lane's own contract. */
export type StaleContentParkDisposition = "auto-recheck" | "operator-held";

export interface StaleContentParkCopy {
  disposition: StaleContentParkDisposition;
  badgeLabel: string;
  headline: string;
  description: string;
  suggestedAction: string;
}

/** What this module needs to read a card; kept as a `Pick` so any surface can pass its own view. */
export type StaleContentParkSubject = Pick<
  Task,
  "paused" | "pausedReason" | "userPaused" | "error" | "autoMerge"
> & Partial<Pick<Task, "workspaceWorktrees" | "column">>;

const COPY_BY_DISPOSITION: Record<StaleContentParkDisposition, Omit<StaleContentParkCopy, "disposition">> = {
  "auto-recheck": {
    badgeLabel: "Review re-check",
    headline: "Waiting for a review of the current content",
    description:
      "The engine paused this card in review because the approval on record was made against different content. Self-healing re-reads that condition on every pass: when it no longer applies, the pause lifts and the merge door evaluates the card again; while it still applies, the review gate is queued to run against the current content. No verdict is written on the card's behalf.",
    suggestedAction:
      "Nothing is needed from you. Open the Review tab to run the review now, or Retry to have the merge door evaluated immediately. The card's History records the pass that lifted the pause.",
  },
  "operator-held": {
    badgeLabel: "Paused stall",
    headline: "Paused: the approval on record covers different content",
    description:
      "The engine paused this card in review because the approval on record was made against different content. This card is not one the automatic re-check serves: a workspace delivery, or a card under the project's human-review hold. It stays paused exactly as it is until a person acts.",
    suggestedAction:
      "Run the review again against the current content from the Review tab, then Retry or resume the card so the merge door can evaluate it.",
  },
};

/**
 * True only for the park this copy describes: the engine's own review-lane stall pause whose recorded
 * blocker sentence is the canonical stale-content approval refusal. An operator or agent pause with
 * the same sentence is a different party's decision and keeps the generic paused copy — including an
 * operator pause laid over this park (`userPaused`), which is precisely the hold the release lane
 * stands down for, so describing that card as awaiting an automatic re-check would be false.
 */
export function isStaleContentStallPark(subject: StaleContentParkSubject): boolean {
  return (
    subject.paused === true
    && subject.userPaused !== true
    && subject.pausedReason === IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON
    && isStaleContentApprovalBlocker(subject.error ?? null)
  );
}

/**
 * Which disposition owns the park. Mirrors the release lane's own admission: a workspace card and a
 * card the human-review hold covers are refused there, so they must not be described as automatic
 * here. `autoMerge: true` on the card is the per-task opt-in that satisfies the same consent gate.
 */
export function resolveStaleContentParkDisposition(subject: StaleContentParkSubject): StaleContentParkDisposition {
  const workspaceDelivery = isWorkspaceTask(subject);
  const humanReviewHold = subject.autoMerge === false;
  return workspaceDelivery || humanReviewHold ? "operator-held" : "auto-recheck";
}

/** Copy for the stale-content stall park, or `undefined` for any other card. */
export function getStaleContentParkCopy(subject: StaleContentParkSubject): StaleContentParkCopy | undefined {
  if (!isStaleContentStallPark(subject)) return undefined;
  const disposition = resolveStaleContentParkDisposition(subject);
  return { disposition, ...COPY_BY_DISPOSITION[disposition] };
}