import { DASHBOARD_USER_ID, type Message, type MessageCreateInput } from "@fusion/core";
import { deliverMailboxMessageOnce, type MailboxNoticeOutcome } from "./mailbox-delivery.js";

/*
FNXC:BoardStagnationAlert 2026-12-03-11:40 (RUFU-1203 Step 4); incident named 2026-12-03-12:10:
One Mailbox notice per project per UTC day for a board that has stopped making progress. Deliberately NOT a
`NotificationService` wedge: every per-card wedge authority needs a card its classifiers will name, and the
frozen population has none - `describeTaskWedge` refuses any card whose status is not `failed`,
`describeTaskWedgeFromStallReason` refuses any card carrying a status string at all, and the standing
review-stall discovery is review-lane-only. The measured incident (RUFU-408: `todo` + `status: "queued"` + a live
`wipAdmissionStall` episode, held across many admission passes while every wedge leg read the card as having moved)
produced zero operator-visible output; an earlier revision of this comment credited that silence to RUFU-1187, which
is the deploy-window engine freeze block and carries none of this shape.

THE DISPATCH INvariant, stated once because it is the reason the alert exists: the sender calls
`deliverMailboxMessageOnce` DIRECTLY. It never passes through `notifyTaskWedge`, `notifyTaskStallWedge`, or
`maybeNotifyTaskWedge`, so no `hasProgressed` leg, no `isTaskProgressing` leg, and no recovery-owner drop can
silence it - those four cancellers are what swallowed the per-card wedge for the whole frozen population, and
an aggregate alert routed through the same authority would have been swallowed by the same legs.

The mailbox is passed in, never duck-typed off a `TaskStore` (RUFU-349's P2 finding: no `TaskStore` has a
mailbox, so a duck-typed notice is unreachable in production while every injected-fake test stays green).
*/

/** One announcement per project per UTC day. A blank project id is refused rather than collapsed onto a shared key. */
export function boardStagnationNoticeKey(projectId: string | undefined, nowMs: number): string | undefined {
  const id = typeof projectId === "string" ? projectId.trim() : "";
  if (!id) return undefined;
  const dayBucket = new Date(nowMs).toISOString().slice(0, 10);
  return `board-stagnation:v1:${id}:${dayBucket}`;
}

export interface BoardStagnationNoticeFacts {
  projectId: string;
  nowMs: number;
  /** The binding gate kinds the withheld population is waiting on, most frequent first. */
  episodeKinds: string[];
  withheldTaskIds: string[];
  withheldCount: number;
  /** Cards whose branch is ahead of trunk with nothing landing it (enrichment only, never a premise gate). */
  strandedTaskIds: string[];
  strandedCount: number;
  /** The longest live withheld wait across the population, in hours (the operator needs the duration, not just the count). */
  longestWaitHours?: number;
  completionHours: number;
  advanceHours: number;
}

/** The notice copy. Counts and capped ids only - no card prose, no episode payload, no error text. */
export function boardStagnationNoticeContent(facts: BoardStagnationNoticeFacts): string {
  const withheldList = facts.withheldTaskIds.join(", ");
  const strandedLine = facts.strandedCount > 0
    ? ` ${facts.strandedCount} of them ${facts.strandedCount === 1 ? "has" : "have"} committed work sitting on a task branch that nothing is landing (${facts.strandedTaskIds.join(", ")}).`
    : "";
  const waitLine = typeof facts.longestWaitHours === "number" && facts.longestWaitHours > 0
    ? ` The longest wait is ${Math.round(facts.longestWaitHours)} h.`
    : "";
  /*
   * FNXC:BoardStagnationAlert 2026-12-03-12:10 (RUFU-1203): the `return (` form is load-bearing, not style.
   * A bare `return` followed by a newline is a silent `return undefined` to ASI, and neither typecheck nor lint
   * flagged it - three content assertions caught it because the notice body was the only thing that ever read
   * the string. Keep the parenthesis if this copy is ever reflowed.
   */
  return (
    `Board stagnation in project '${facts.projectId}': no card has been recorded entering a delivery lane in `
    + `${facts.completionHours}h and no non-held card has advanced a lane in ${facts.advanceHours}h, while `
    + `${facts.withheldCount} ${facts.withheldCount === 1 ? "card is" : "cards are"} held by an admission gate `
    + `(${facts.episodeKinds.join(", ") || "unclassified"}): ${withheldList}.${waitLine}${strandedLine}\n`
    + `No boost, move, retry, or lease was performed by this notice - it reports, an operator decides.`
  );
}

export interface BoardStagnationMailbox {
  sendMessageOnce?(input: MessageCreateInput, idempotencyKey: string): Promise<{ message: Message; inserted: boolean }>;
}

/*
FNXC:BoardStagnationAlert 2026-12-03-20:35 (RUFU-1203 code-review remediation):
THE SEAM ANSWERS THREE QUESTIONS, AND THIS NOTICE NAMES ALL THREE. `deliverMailboxMessageOnce` reports
`MailboxNoticeOutcome` = `inserted | deduped | unavailable` (RUFU-408 widened it off the old `delivered` literal
precisely so a consumer could tell a fresh hand-off from an already-held key). This notice therefore maps the seam
onto its own operator-facing set and does NOT re-declare the seam's members: the lookup is a `Record<MailboxNoticeOutcome, …>`,
so a future arm added to the shared union is a COMPILE ERROR here rather than a value that falls through to a
silent default — which is the exact drift `mailbox-delivery.ts`'s own FNXC block warns about (two consumers had
restated the union privately and kept typechecking against their own copies).

`suppressed` is distinct from `delivered` because the two are different operator facts: `inserted` means the
message reached the mailbox for the first time today, `deduped` means the day's row already exists and nobody was
re-notified. Reporting `deduped` as `delivered` is the lie RUFU-408's widening exists to prevent, and it would make
the notice row claim an announcement that never happened.
*/
export type BoardStagnationNoticeOutcome = "delivered" | "suppressed" | "unavailable" | "refused";

const NOTICE_OUTCOME_BY_SEAM: Record<MailboxNoticeOutcome, BoardStagnationNoticeOutcome> = {
  inserted: "delivered",
  deduped: "suppressed",
  unavailable: "unavailable",
};

/**
 * The sender. Returns `delivered` only when the mailbox really inserted the row; a day key the store already holds
 * is `suppressed`, never a second claim of delivery. A mailbox outage is `unavailable`, which RUFU-1050's rule
 * makes explicit - a refusal to deliver must not consume the day's slot, because a notice that never arrived and a
 * notice already sent would otherwise look identical to the operator the next day.
 */
export function createBoardStagnationNoticeSender(
  messageStore: BoardStagnationMailbox | null | undefined,
): (facts: BoardStagnationNoticeFacts) => Promise<BoardStagnationNoticeOutcome> {
  return async (facts) => {
    const key = boardStagnationNoticeKey(facts.projectId, facts.nowMs);
    if (!key) return "refused";
    const seam = await deliverMailboxMessageOnce(
      messageStore ?? undefined,
      {
        fromId: "system",
        fromType: "system",
        toId: DASHBOARD_USER_ID,
        toType: "user",
        type: "system",
        content: boardStagnationNoticeContent(facts),
        metadata: {
          kind: "board-stagnation-notice",
          projectId: facts.projectId,
          withheldCount: facts.withheldCount,
          withheldTaskIds: facts.withheldTaskIds.slice(0, 5),
          episodeKinds: facts.episodeKinds.slice(0, 5),
          strandedCount: facts.strandedCount,
          strandedTaskIds: facts.strandedTaskIds.slice(0, 5),
          completionHours: facts.completionHours,
          advanceHours: facts.advanceHours,
        },
      },
      key,
    );
    // A value outside the declared union is unreachable from a typed store but reachable from an untyped caller,
    // and it is NOT counted as a delivery: an unprovable announcement must stay re-deliverable tomorrow, the same
    // rule as an outage. (A store that resolved without naming its arm is already `deduped` at the seam.)
    return NOTICE_OUTCOME_BY_SEAM[seam] ?? "unavailable";
  };
}
