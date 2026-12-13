import type { StalePausedReviewCode, StalePausedReviewSignal, Task } from "@fusion/core";
import { isReviewColumnRole } from "./columnRoles";
import { getStaleContentParkCopy, type StaleContentParkSubject } from "./staleContentParkCopy";

export interface StalePausedReviewCopy {
  badgeLabel: string;
  headline: string;
  description: string;
  suggestedAction: string;
  code: StalePausedReviewCode;
}

const BADGE_LABEL = "Paused stall";

/*
FNXC:StaleContentParkCopy 2026-12-13-13:33 (RUFU-1066, rescued from RUFU-342):
The stale-paused-review signal is what a parked review card eventually wears: after the configured
threshold every paused review card reads as "remained paused beyond threshold, disposition: unpause,
retry, archive". For the engine's stale-content stall park that instruction is wrong twice over - it
names no condition, and unpausing a card whose approval still does not match its content buys a second
park with the same sentence. When the pause IS that park, the card says what is waiting and who owns
it; the `code` stays the signal's own so every surface keeps its existing behavior, and any other
paused card gets this copy unchanged.
*/
export function getStalePausedReviewCopy(signal: StalePausedReviewSignal, subject?: StaleContentParkSubject): StalePausedReviewCopy {
  const park = subject ? getStaleContentParkCopy(subject) : undefined;
  if (park) {
    return {
      badgeLabel: park.badgeLabel,
      code: signal.code,
      headline: park.headline,
      description: park.description,
      suggestedAction: park.suggestedAction,
    };
  }
  return {
    badgeLabel: BADGE_LABEL,
    code: signal.code,
    headline: "Paused in review beyond threshold",
    description: "This task has remained paused in in-review beyond the configured stale paused review threshold.",
    suggestedAction: "Disposition options: unpause, retry, archive, or create follow-up task.",
  };
}

export function shouldShowStalePausedReviewBadge(
  task: Pick<Task, "column" | "paused" | "stalePausedReview">,
  columnFlags?: Parameters<typeof isReviewColumnRole>[0],
): boolean {
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-13:10 (batch-dashboard-app):
  Same gate as its sibling in inReviewStallCopy.ts, same failure: on a renamed board the
  stale-paused-review badge was computed and then discarded here, so a review paused for days
  looked healthy. `columnFlags` omitted -> the legacy id.
  */
  return isReviewColumnRole(columnFlags, task.column) && task.paused === true && task.stalePausedReview != null;
}
