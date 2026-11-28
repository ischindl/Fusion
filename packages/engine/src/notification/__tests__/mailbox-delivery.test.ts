/*
FNXC:MailboxNoticeOutcome 2026-11-06-09:34 (RUFU-408):
The helper used to answer `delivered` for a fresh insert and for a key-suppressed no-op alike, so a
consumer could not bound its own announcement volume and an audit row could claim a hand-off that never
happened. These tests pin the three distinct answers and the unchanged FN-9175 hostile-store contract:
nothing but a completed store call is ever reported as a hand-off.
*/
import { describe, expect, it, vi } from "vitest";
import { deliverMailboxMessageOnce, type MailboxDeliveryStore } from "../mailbox-delivery.js";

const message = {
  fromId: "system", fromType: "system" as const, toId: "dashboard-user", toType: "user" as const,
  type: "system" as const, content: "Safe blocker report", metadata: { taskId: "FN-9346", kind: "task-wedge" },
};

describe("mailbox delivery", () => {
  it("reports inserted when the store created the row", async () => {
    const sendMessageOnce = vi.fn(async () => ({ message: {} as any, inserted: true }));
    await expect(deliverMailboxMessageOnce({ sendMessageOnce }, message, "task-wedge:episode", 50)).resolves.toBe("inserted");
    expect(sendMessageOnce).toHaveBeenCalledWith(message, "task-wedge:episode");
  });

  it("reports deduped when the idempotency key suppressed the write", async () => {
    const seen = new Set<string>();
    const sendMessageOnce = vi.fn(async (_input: unknown, key: string) => {
      const already = seen.has(key);
      seen.add(key);
      return { message: {} as any, inserted: !already };
    });
    await expect(deliverMailboxMessageOnce({ sendMessageOnce }, message, "task-wedge:episode", 50)).resolves.toBe("inserted");
    await expect(deliverMailboxMessageOnce({ sendMessageOnce }, message, "task-wedge:episode", 50)).resolves.toBe("deduped");
    // A different key is a different announcement, so it inserts again rather than reporting a dedupe.
    await expect(deliverMailboxMessageOnce({ sendMessageOnce }, message, "task-wedge:other", 50)).resolves.toBe("inserted");
    expect(sendMessageOnce).toHaveBeenCalledTimes(3);
  });

  it("reports deduped, never inserted, for a store that resolves without answering the question", async () => {
    // A loose fake or a store predating the flag: it completed, but it did not claim a fresh row, and
    // claiming a hand-off is the claim that must stay honest.
    const sendMessageOnce = vi.fn(async () => ({ message: {} as any }) as any);
    await expect(deliverMailboxMessageOnce({ sendMessageOnce }, message, "task-wedge:unanswered", 50)).resolves.toBe("deduped");
  });

  it("absorbs unavailable, throwing, rejecting, and hanging stores", async () => {
    vi.useFakeTimers();
    await expect(deliverMailboxMessageOnce(undefined, message, "missing", 50)).resolves.toBe("unavailable");
    await expect(deliverMailboxMessageOnce({ sendMessageOnce: () => { throw new Error("unavailable"); } }, message, "throws", 50)).resolves.toBe("unavailable");
    await expect(deliverMailboxMessageOnce({ sendMessageOnce: async () => { throw new Error("rejected"); } }, message, "rejects", 50)).resolves.toBe("unavailable");
    const hanging = deliverMailboxMessageOnce({ sendMessageOnce: () => new Promise(() => undefined) }, message, "hangs", 50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(hanging).resolves.toBe("unavailable");
    vi.useRealTimers();
  });

  it("reports unavailable when a stalled store settles only after the bound", async () => {
    vi.useFakeTimers();
    let release!: (value: unknown) => void;
    const stalledStore = {
      sendMessageOnce: () => new Promise<unknown>((resolve) => { release = resolve; }),
    } as unknown as MailboxDeliveryStore;
    const stalled = deliverMailboxMessageOnce(stalledStore, message, "task-wedge:late", 50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(stalled).resolves.toBe("unavailable");
    // The late settlement must not resurrect the notice nor escape as an unhandled rejection.
    release({ message: {}, inserted: true });
    await expect(deliverMailboxMessageOnce(undefined, message, "after-late", 50)).resolves.toBe("unavailable");
    vi.useRealTimers();
  });
});
