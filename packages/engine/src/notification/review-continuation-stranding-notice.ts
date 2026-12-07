/*
FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
The operator half of the stranding park. A card parked under `review-continuation-stranding` stops burning
capacity, but nothing about the park reaches the operator unless they query the row: that invisibility is
the filed defect (26 cards, engine silent, two days), so the park owes exactly one mailbox notice per card
per window over the shared idempotent seam, carrying the same ids-only payload discipline as
`unrun-gate-park-notice.ts`. This is NOT a `NotificationService` wedge: the stall notifier stays the sole
validation/dispatch authority for everything it can represent, and this lane deliberately adds no
stall-reason code (the card's `paused` park is not a stall code), so no surface can announce the same
episode twice.
*/
import {
  DASHBOARD_USER_ID,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  type MessageStore,
} from "@fusion/core";
import { deliverMailboxMessageOnce, type MailboxNoticeOutcome } from "./mailbox-delivery.js";

/**
 * Idempotency key: one notice per (task, gate, disposition, cooldown window). The bucket is imported, never
 * copied — RUFU-276's rule that a window literal restated at a second site drifts.
 */
export function reviewStrandingNoticeKey(
  taskId: string,
  gateId: string,
  disposition: "parked",
  now: number,
): string {
  const bucket = Math.floor(now / WEDGE_RENOTIFY_COOLDOWN_MS);
  return `system:review-continuation-stranding:${taskId}:${gateId}:${disposition}:${bucket}`;
}

/** The notice sentence is fixed text over ids and counts; blocker prose, verdicts, and paths never reach it. */
export function reviewStrandingNoticeContent(input: {
  taskId: string;
  gateId: string;
  revivalCount: number;
}): string {
  return `Self-healing parked ${input.taskId} under 'review-continuation-stranding': the card had no runnable `
    + `workflow continuation and required pre-merge gate '${input.gateId}' died without a verdict after `
    + `${input.revivalCount} automatic reopening(s). Operator exits: Retry the card (reopens the budget and `
    + `lifts the park), or run the audited review bypass if its review is known to be non-blocking.`;
}

/**
 * Deliver one operator notice for a stranding park. Returns the shared `MailboxNoticeOutcome`
 * (`inserted` / `deduped` / `unavailable`); a missing, throwing, or stalled mailbox cannot alter the park,
 * and the caller records the returned value in the same audit row as the park.
 */
export async function notifyReviewContinuationStrandingParked(input: {
  messageStore?: Pick<MessageStore, "sendMessageOnce"> | null;
  taskId: string;
  gateId: string;
  revivalCount: number;
  now?: number;
  timeoutMs?: number;
}): Promise<MailboxNoticeOutcome> {
  const now = input.now ?? Date.now();
  return deliverMailboxMessageOnce(
    input.messageStore ?? undefined,
    {
      fromId: "system",
      fromType: "system",
      toId: DASHBOARD_USER_ID,
      toType: "user",
      type: "system",
      content: reviewStrandingNoticeContent({
        taskId: input.taskId,
        gateId: input.gateId,
        revivalCount: input.revivalCount,
      }),
      metadata: {
        kind: "review-continuation-stranding",
        taskId: input.taskId,
        gateId: input.gateId,
        revivalCount: input.revivalCount,
      },
    },
    reviewStrandingNoticeKey(input.taskId, input.gateId, "parked", now),
    input.timeoutMs,
  );
}