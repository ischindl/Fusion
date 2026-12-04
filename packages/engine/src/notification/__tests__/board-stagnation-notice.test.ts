import { describe, expect, it, vi } from "vitest";
import {
  boardStagnationNoticeContent,
  boardStagnationNoticeKey,
  createBoardStagnationNoticeSender,
  type BoardStagnationMailbox,
  type BoardStagnationNoticeFacts,
} from "../board-stagnation-notice.js";

/*
FNXC:BoardStagnationAlert 2026-12-03-12:10 (RUFU-1203 Step 4):
The key's wait identity is (project id, UTC calendar day). RUFU-574's lesson, restated for this family: a
bound whose key moves every pass is not a bound, and here the moving part is the clock, so the identity must be
a DAY BUCKET rather than an instant. RUFU-365 is the failure this shape exists to prevent: a notice that looked
delivered while nothing reached a human, which is why the seam reports `unavailable` (never a swallowed success)
when no mailbox exists or the write threw, and why the sweep passes `this.options.messageStore` rather than a
duck-typed store (RUFU-349 P2).
*/

const UTC_MORNING = Date.parse("2026-01-15T01:00:00.000Z");
const UTC_EVENING = Date.parse("2026-01-15T23:30:00.000Z");
const NEXT_DAY = Date.parse("2026-01-16T00:10:00.000Z");

function facts(overrides: Partial<BoardStagnationNoticeFacts> = {}): BoardStagnationNoticeFacts {
  return {
    projectId: "proj-a",
    nowMs: UTC_MORNING,
    episodeKinds: ["wip-admission", "hold-release-starved"],
    withheldTaskIds: ["RUFU-408", "RUFU-393"],
    withheldCount: 42,
    strandedTaskIds: ["RUFU-408"],
    strandedCount: 1,
    longestWaitHours: 31,
    completionHours: 24,
    advanceHours: 72,
    ...overrides,
  };
}

describe("the aggregate notice's wait identity", () => {
  it("is keyed by project id plus the UTC calendar day, not by an instant", () => {
    expect(boardStagnationNoticeKey("proj-a", UTC_MORNING)).toBe("board-stagnation:v1:proj-a:2026-01-15");
    expect(boardStagnationNoticeKey("proj-a", UTC_EVENING)).toBe(boardStagnationNoticeKey("proj-a", UTC_MORNING));
    expect(boardStagnationNoticeKey("proj-a", NEXT_DAY)).not.toBe(boardStagnationNoticeKey("proj-a", UTC_EVENING));
  });

  it("separates projects, so a fleet member's silence cannot mute its sibling", () => {
    expect(boardStagnationNoticeKey("proj-a", UTC_MORNING)).not.toBe(boardStagnationNoticeKey("proj-b", UTC_MORNING));
  });

  it("refuses to build a key for a blank or absent project id", () => {
    expect(boardStagnationNoticeKey(undefined, UTC_MORNING)).toBeUndefined();
    expect(boardStagnationNoticeKey("   ", UTC_MORNING)).toBeUndefined();
  });
});

describe("the aggregate notice's body", () => {
  it("states the aggregate, both windows, the longest wait, and the binding gate kinds", () => {
    const body = boardStagnationNoticeContent(facts());
    expect(body).toContain("42");
    expect(body).toContain("24h");
    expect(body).toContain("72h");
    expect(body).toContain("longest wait is 31 h");
    expect(body).toContain("wip-admission");
    expect(body).toContain("hold-release-starved");
    expect(body).toContain("RUFU-408");
  });

  it("names stranded delivery only when the probe proved it, and stays silent on an unproven pass", () => {
    expect(boardStagnationNoticeContent(facts())).toContain("committed work sitting on a task branch");
    const clean = boardStagnationNoticeContent(facts({ strandedCount: 0, strandedTaskIds: [] }));
    expect(clean).not.toContain("committed work sitting on a task branch");
  });

  it("carries the no-automatic-action sentence: RUFU-246 deleted the boost mechanism", () => {
    expect(boardStagnationNoticeContent(facts())).toContain("No boost, move, retry, or lease was performed");
  });
});

describe("the aggregate notice's send seam", () => {
  it("hands the durable idempotent write the day key, so a re-run inside the day cannot double-send", async () => {
    const messageStore = { sendMessageOnce: vi.fn(async () => ({ message: {} as never, inserted: true })) };
    await expect(createBoardStagnationNoticeSender(messageStore)(facts())).resolves.toBe("delivered");
    expect(messageStore.sendMessageOnce).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: expect.objectContaining({ kind: "board-stagnation-notice", withheldCount: 42 }),
      }),
      "board-stagnation:v1:proj-a:2026-01-15",
    );
  });

  it("reports unavailable when no message store exists at all, so the audit row cannot read as delivered", async () => {
    await expect(createBoardStagnationNoticeSender(null)(facts())).resolves.toBe("unavailable");
  });

  it("reports unavailable when the write threw, and refused when the project id made the key unusable", async () => {
    await expect(createBoardStagnationNoticeSender({
      sendMessageOnce: vi.fn(async () => { throw new Error("mailbox down"); }),
    })(facts())).resolves.toBe("unavailable");
    await expect(createBoardStagnationNoticeSender({ sendMessageOnce: vi.fn() })({ ...facts(), projectId: "  " }))
      .resolves.toBe("refused");
  });

  it("reports the day's already-held key as suppressed, never as a fresh delivery", async () => {
    /*
     * FNXC:BoardStagnationAlert 2026-12-03-20:40 (RUFU-1203 code-review remediation):
     * `deliverMailboxMessageOnce` reports `inserted | deduped | unavailable` (RUFU-408 widened it off the single
     * `delivered` literal so a consumer could bound its own volume). Passing that answer straight through made the
     * notice row claim `delivered` for a message nobody was re-notified about - the exact lie the widening exists
     * to prevent - and a key that resolved without naming its arm would have claimed a delivery the seam never
     * confirmed. Both shapes are pinned here so the mapping cannot quietly collapse back into one word.
     */
    const held = { sendMessageOnce: vi.fn(async () => ({ message: {} as never, inserted: false })) };
    await expect(createBoardStagnationNoticeSender(held)(facts())).resolves.toBe("suppressed");

    // A store that resolved without naming its arm is reported `deduped` by the seam, never `inserted`
    // (`mailbox-delivery.ts`'s own rule for a store predating the flag), so the notice may claim a delivery
    // for it either.
    const loose = {
      sendMessageOnce: vi.fn(async () => ({ message: {} as never })),
    } as unknown as BoardStagnationMailbox;
    await expect(createBoardStagnationNoticeSender(loose)(facts())).resolves.toBe("suppressed");
  });
});
