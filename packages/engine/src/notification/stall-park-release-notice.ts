/*
FNXC:StallParkReleaseBound 2026-11-23-04:05 (RUFU-877):
What a WITHHELD stall-park release must leave behind, in the shape this repo already uses twice for a repair
or a withheld repair that would otherwise be silent (RUFU-318's `unrun-gate-park-notice`, RUFU-283's
vanished-work notice).

THE PROBLEM THIS LIGHTS. Five automatic arms lift the engine's own `in-review-stall-deadlock` pause. Once
RUFU-877's register says "this card has re-parked twice with zero merge attempts", those arms withhold the
lift — and a withheld lift is by construction invisible on the board: the card stays exactly where it was,
with the same badge it already had. A bound with no voice is worse than no bound, because it converts a
loud, countable oscillation into a quiet freeze. So every refusal writes three things: one audit row, one
History line on the card the operator is already reading, and one mailbox notice per cooldown window.

WHY THE MAILBOX SEAM AND NOT A WEDGE: `claimTaskWedgeNotificationEpisode` keeps ONE active episode per task,
and a card reaching this refusal almost always already carries a wedge for the stall that parked it; the
second reason would lose the claim and be suppressed forever. RUFU-318 reached the same conclusion for the
same reason and this follows it. `NotificationService` stays the sole validation and dispatch authority for
everything it can represent.

BOUNDED, AND BOUNDED IN THE SAME SHAPE EACH TIME: the audit dedupe key carries the cooldown BUCKET (a key
without it is swallowed by the in-process Set for the rest of the process, which is how an 8-day refusal
produced one row and then silence); the History line's key carries NO bucket because `logEntryOnce` bounds
repeats by its own `windowMs` and a bucketed key would make that window inert; the notice key carries the
bucket, for one message per window. Nothing here moves a card, clears a pause, or changes a verdict.

TEXT DISCIPLINE: the stall reason sentence embeds blocker prose, so it never enters any of these surfaces.
The row takes the fixed `code` and the counts; the sentence is fixed text composed over those.
*/
import {
  DASHBOARD_USER_ID,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  type MessageStore,
  type Task,
} from "@fusion/core";
import { deliverMailboxMessageOnce, type MailboxNoticeOutcome } from "./mailbox-delivery.js";
import { resolveStallParkAgeMs } from "./review-escalation-notice.js";

/**
 * The refusal's own event. Declared in `DatabaseMutationType` (the stall family's other two rows are
 * declared there too) rather than cast into it, for the reason RUFU-263 records: a row written under a name
 * no schema lists cannot be queried with confidence.
 */
export const STALL_PARK_RELEASE_WITHHELD_EVENT = "task:stall-park-release-withheld";

/**
 * Which guarded automatic arm refused to lift the pause. A closed vocabulary, census-tested, so a sixth
 * arm cannot enter the row unlisted — and so a query can answer "which arm is holding this card" without
 * reading engine logs.
 */
export type StallParkReleaseWithheldArm =
  | "verdictless-gate-reroute"
  | "unrun-gate-reroute"
  | "recoverable-unrun-gate-clear"
  | "no-verdict-seed"
  | "stale-content-reseed";

export const STALL_PARK_RELEASE_WITHHELD_ARMS = [
  "verdictless-gate-reroute",
  "unrun-gate-reroute",
  "recoverable-unrun-gate-clear",
  "no-verdict-seed",
  "stale-content-reseed",
] as const satisfies readonly StallParkReleaseWithheldArm[];

/**
 * Dedupe key for the arm's in-process audit set: bucketed by the re-notify window, so a sustained refusal
 * stays countable (4 rows/day/card) instead of either flooding per pass or vanishing after the first.
 */
export function stallParkReleaseEpisodeKey(
  taskId: string,
  arm: StallParkReleaseWithheldArm,
  noAttemptParkCount: number,
  now: number,
): string {
  const bucket = Math.floor(now / WEDGE_RENOTIFY_COOLDOWN_MS);
  return `${taskId}:stall-park-release:${arm}:${noAttemptParkCount}:${bucket}`;
}

/**
 * History-line key. Deliberately unbucketed: `logEntryOnce` bounds repeats by its own window, and a bucketed
 * key would let each window append a byte-identical line while making that window inert.
 */
export function stallParkReleaseLogDedupeKey(taskId: string, arm: StallParkReleaseWithheldArm): string {
  return `stall-park-release-withheld:${taskId}:${arm}`;
}

/** Mailbox idempotency key: one notice per (card, cooldown window), across every arm. */
export function stallParkReleaseNoticeKey(taskId: string, now: number): string {
  const bucket = Math.floor(now / WEDGE_RENOTIFY_COOLDOWN_MS);
  return `system:stall-park-release-withheld:${taskId}:${bucket}`;
}

/** The operator sentence: what stopped, what it means, and the one action that re-arms the release. */
export function stallParkReleaseNoticeContent(input: {
  taskId: string;
  code: string;
  noAttemptParkCount: number;
  limit: number;
  arm: StallParkReleaseWithheldArm;
  withheldAgeMs?: number;
}): string {
  const ageHours = typeof input.withheldAgeMs === "number"
    ? Math.floor(input.withheldAgeMs / (60 * 60 * 1000))
    : undefined;
  return `Automatic release withheld on ${input.taskId}: it has re-parked ${input.noAttemptParkCount} times `
    + `(limit ${input.limit}) under stall '${input.code}' with no merge attempt between the parks, so the `
    + `${input.arm} recovery left the card parked${ageHours !== undefined ? ` (waiting ${ageHours} h)` : ""}. `
    + `This is the bound on a release / re-park loop, not a new failure. Retry the card to re-arm one release, `
    + `or fix the blocker the stall names — the disarm for the stall detector itself is the `
    + `inReviewStallDeadlockThreshold setting.`;
}

/** The card's own History sentence: the same measurement, addressed to whoever opens the card. */
export function stallParkReleaseLogLine(input: {
  taskId: string;
  code: string;
  noAttemptParkCount: number;
  limit: number;
  arm: StallParkReleaseWithheldArm;
}): string {
  return `Stall-park release withheld by ${input.arm}: ${input.noAttemptParkCount} parks under stall `
    + `'${input.code}' with no merge attempt between them (limit ${input.limit}). The card stays parked; `
    + `retry it to re-arm one automatic release.`;
}

/*
FNXC:MailboxNoticeOutcome 2026-11-27-22:20 (RUFU-408):
This signature arrived on `main` (RUFU-877) restating `"delivered" | "unavailable"` as its own literal union
AFTER RUFU-408 had retired that value from the shared helper, so it typechecked against a copy of a contract
the helper no longer implements. It now names the exported `MailboxNoticeOutcome`, which is the whole point of
exporting the union: a consumer added later cannot silently keep a stale private copy of the vocabulary.
The arm's own behaviour is unchanged — an absent, throwing, or stalled mailbox still cannot change the
withheld decision, and the caller records this value in the same audit row as the refusal.
*/
/**
 * Deliver one operator notice for a withheld stall-park release.
 *
 * Returns a `MailboxNoticeOutcome`: `inserted` when this pass created the mailbox row, `deduped` when the
 * window's idempotency key suppressed it, `unavailable` when the mailbox is absent, throwing, or stalled.
 * None of the three can change the arm's decision; the caller records the value in the same audit row as
 * the refusal, so the row states honestly whether a hand-off happened on this pass.
 */
export async function notifyStallParkReleaseWithheld(input: {
  messageStore?: Pick<MessageStore, "sendMessageOnce"> | null;
  task: Task;
  code: string;
  noAttemptParkCount: number;
  limit: number;
  arm: StallParkReleaseWithheldArm;
  /** Age of the park being held. Caller derives it from durable timestamps, never from this pass. */
  withheldAgeMs?: number;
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
      content: stallParkReleaseNoticeContent({
        taskId: input.task.id,
        code: input.code,
        noAttemptParkCount: input.noAttemptParkCount,
        limit: input.limit,
        arm: input.arm,
        ...(typeof input.withheldAgeMs === "number" ? { withheldAgeMs: input.withheldAgeMs } : {}),
      }),
      metadata: {
        kind: "stall-park-release-withheld",
        taskId: input.task.id,
        arm: input.arm,
        code: input.code,
        noAttemptParkCount: input.noAttemptParkCount,
        limit: input.limit,
      },
    },
    stallParkReleaseNoticeKey(input.task.id, now),
    input.timeoutMs,
  );
}

/**
 * Age of the held park in ms, from the most durable timestamp the row carries.
 *
 * `updatedAt` moves when the refusing arm itself writes, so the lane-entry timestamp wins when present — the
 * same lesson RUFU-371 recorded, where a three-day park ranked as brand new.
 */
export function resolveStallParkReleaseAgeMs(
  task: Pick<Task, "columnMovedAt" | "updatedAt">,
  now: number,
): number | undefined {
  return resolveStallParkAgeMs({ columnMovedAt: task.columnMovedAt, updatedAt: task.updatedAt, now });
}
