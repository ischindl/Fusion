import type { MessageCreateInput, Message } from "@fusion/core";

export interface MailboxDeliveryStore {
  sendMessageOnce?(input: MessageCreateInput, idempotencyKey: string): Promise<{ message: Message; inserted: boolean }>;
}

const MAILBOX_DELIVERY_TIMEOUT_MS = 5_000;

/*
FNXC:MailboxNoticeOutcome 2026-11-06-09:34 (RUFU-408):
The outcome vocabulary is exported so no consumer can re-declare a private copy of it. Two
consumers previously did (`unrun-gate-park-notice.ts` restated the literal union in its own
signature, `auto-merge-finalization.ts` restated it again for its `notice` renderer), and a stale
local copy is exactly how a widening silently fails to reach a call site: that file typechecked
against its own copy while the shared helper had already changed meaning.

FNXC:ExternalBlockMailbox 2026-09-22-02:24:
Mailbox delivery observes a durable wedge episode but never owns task lifecycle. Bound the
optional store call so a missing, throwing, rejecting, or stalled mailbox cannot delay recovery,
merge safety, or a future notification observation; late rejections remain handled.
*/
export type MailboxNoticeOutcome = "inserted" | "deduped" | "unavailable";

/*
FNXC:MailboxNoticeOutcome 2026-11-06-09:34 (RUFU-408):
`sendMessageOnce` already answers the only question a caller needs — did this call actually create
the row, or did the idempotency key suppress it? — but the helper collapsed both answers to
`"delivered"`, so no consumer could bound its own volume. RUFU-370's "one notice per cooldown
window" contract was therefore unenforceable downstream: `notifyUnreachablePostMergeGate` kept
emitting its `task:auto-merge-finalize-post-merge-gate-unreachable` run-audit row on every
auto-merge pass while only the mailbox row deduped, measured re-announced every ~28 s on SANE-452
with `notice: delivered` on every row. `inserted` is now reported separately from `deduped`, which
is what lets an announcement be bounded per window instead of per pass. The timeout/throw contract
is unchanged: anything but a completed store call is `unavailable`.
*/
export async function deliverMailboxMessageOnce(
  store: MailboxDeliveryStore | undefined,
  input: MessageCreateInput,
  idempotencyKey: string,
  timeoutMs = MAILBOX_DELIVERY_TIMEOUT_MS,
): Promise<MailboxNoticeOutcome> {
  if (!store?.sendMessageOnce) return "unavailable";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const delivery = Promise.resolve().then(() => store.sendMessageOnce!(input, idempotencyKey));
    // Attach a handler immediately so a timed-out late rejection never escapes.
    void delivery.catch(() => undefined);
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(1, timeoutMs));
      timer.unref?.();
    });
    /*
    FNXC:MailboxNoticeOutcome 2026-11-06-09:34 (RUFU-408):
    A store that resolved without saying which arm it took (a loose fake, or a store predating the
    `inserted` flag) is reported as `deduped`, never as `inserted`: claiming a fresh hand-off is the
    claim this task exists to make honest, and `deduped` asserts neither a new hand-off nor silence.
    */
    const outcome = await Promise.race([
      delivery.then(
        (result) => (result?.inserted === true ? ("inserted" as const) : ("deduped" as const)),
        () => "unavailable" as const,
      ),
      timedOut,
    ]);
    return outcome === "timeout" ? "unavailable" : outcome;
  } catch {
    return "unavailable";
  } finally {
    if (timer) clearTimeout(timer);
  }
}
