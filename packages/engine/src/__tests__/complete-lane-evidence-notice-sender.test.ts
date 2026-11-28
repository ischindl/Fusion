/*
FNXC:MailboxNoticeOutcome 2026-11-24-20:24 (RUFU-408):
The complete-lane notice sender is the sixth consumer of `deliverMailboxMessageOnce` and the one RUFU-408's
own surface enumeration missed, so this file exists to keep it from silently drifting again. The sender
answers a yes/no question for its caller — "is an operator-visible notice row on the mailbox for this
finding?" — and RUFU-408 replaced the helper's single collapsed `delivered` answer with `inserted` /
`deduped` / `unavailable`. A caller that compares to the retired value is not merely stale typing (TS2367,
no overlap): under a naive widening it answers NO on the very pass that wrote the row, so a report whose
alarming half cannot fire reappears — the RUFU-349 P2 defect this module's own header already names.

These are behaviour assertions, not source-text assertions: the fake mailbox is a real key-suppressing
`sendMessageOnce`, and what is asserted is the boolean plus the row count it describes.
*/
import { describe, expect, it } from "vitest";
import type { Message, MessageCreateInput } from "@fusion/core";
import {
  createCompleteLaneEvidenceNoticeSender,
  type CompleteLaneEvidenceMailbox,
} from "../notification/complete-lane-evidence-notice.js";
import type { CompleteLaneEvidenceFinding } from "../notification/complete-lane-evidence-detection.js";

/** A mailbox that behaves like `sendMessageOnce`: the idempotency key suppresses the SECOND write. */
function keySuppressingMailbox(): CompleteLaneEvidenceMailbox & { rows: Message[] } {
  const seen = new Set<string>();
  const rows: Message[] = [];
  return {
    rows,
    async sendMessageOnce(input: MessageCreateInput, key: string) {
      const already = seen.has(key);
      seen.add(key);
      if (already) return { message: rows[0]! as Message, inserted: false };
      const created = { ...input } as unknown as Message;
      rows.push(created);
      return { message: created, inserted: true };
    },
  };
}

function finding(now = Date.parse("2026-11-24T00:00:00.000Z")): CompleteLaneEvidenceFinding {
  return {
    taskId: "SANE-452",
    column: "done",
    workflowId: "builtin:coding",
    signature: "gate-evidence-missing",
    now,
    findings: [
      {
        gateId: "post-merge-verification",
        lane: "post-merge",
        state: "missing",
        columnId: "done",
        workflowStepId: "post-merge-verification",
      } as CompleteLaneEvidenceFinding["findings"][number],
    ],
  };
}

describe("complete-lane evidence notice sender", () => {
  it("reports the notice on the mailbox for the pass that inserted the row", async () => {
    const mailbox = keySuppressingMailbox();
    const send = createCompleteLaneEvidenceNoticeSender(mailbox);

    await expect(send(finding())).resolves.toBe(true);
    expect(mailbox.rows).toHaveLength(1);
  });

  it("still reports the notice on the mailbox when the day-keyed idempotency key suppressed the write", async () => {
    const mailbox = keySuppressingMailbox();
    const send = createCompleteLaneEvidenceNoticeSender(mailbox);
    const base = Date.parse("2026-11-24T00:00:00.000Z");

    await expect(send(finding(base))).resolves.toBe(true);
    // Same UTC day, same finding: the durable row from the first pass is still what the operator sees,
    // so a suppressed repeat is NOT "nobody was told" — and it must not become one.
    await expect(send(finding(base + 60_000))).resolves.toBe(true);
    expect(mailbox.rows).toHaveLength(1);
  });

  it("reports no mailbox row when no mailbox is wired, and never claims a hand-off", async () => {
    await expect(createCompleteLaneEvidenceNoticeSender(null)(finding())).resolves.toBe(false);
    await expect(createCompleteLaneEvidenceNoticeSender(undefined)(finding())).resolves.toBe(false);

    const throwing: CompleteLaneEvidenceMailbox = {
      async sendMessageOnce() {
        throw new Error("mailbox store is down");
      },
    };
    await expect(createCompleteLaneEvidenceNoticeSender(throwing)(finding())).resolves.toBe(false);
  });
});
