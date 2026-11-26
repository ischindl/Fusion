/*
FNXC:MergeLaneDecline 2026-11-24-20:29 (RUFU-604):
The engine seam that turns a refusal into a card-visible record, proven against hostile sinks.

The reason the seam exists at all is RUFU-558/RUFU-760: the refusal was written to the engine log and
nowhere the operator reads, while the board reported greens. But a notice seam that can fail the refusal it
is reporting would be a new way to lose a card, so these tests pin both halves - the record and its History
line land once per episode, and a record store, log sink, or mailbox that throws, rejects, or never settles
changes nothing about the refusal the caller is about to write.
*/
import { describe, expect, it, vi } from "vitest";
import { MERGE_LANE_DECLINE_METADATA_KEY, type MergeLaneDecline, type Task } from "@fusion/core";
import {
  cardCarriesOpenDecline,
  declineCodeFromRefusal,
  recordMergeLaneDecline,
  recordMergeLaneRerouteDecline,
} from "../merge/merge-lane-decline-notice.js";
import { STALE_CONTENT_APPROVAL_BLOCKER } from "@fusion/core";
import { MERGE_LANE_DECLINE_NOTICE_BOUND_MS } from "../merge/merge-lane-decline-notice.js";

const refusedRow = {
  workflowStepId: "code-review",
  workflowStepName: "Code Review",
  status: "passed" as const,
  verdict: "APPROVE" as const,
  startedAt: "2026-11-21T23:40:00.000Z",
  completedAt: "2026-11-21T23:46:00.000Z",
  reviewKind: "code" as const,
  reviewInputFingerprint: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  mergeContentFingerprint: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  reviewedCommitSha: "9d51254ead000000000000000000000000000000",
};

function card(over: Partial<Task> = {}): Task {
  return {
    id: "RUFU-558",
    title: "card",
    column: "in-review",
    status: null,
    error: null,
    sourceMetadata: {},
    workflowStepResults: [refusedRow as never],
    ...over,
  } as unknown as Task;
}

function store(over: Record<string, unknown> = {}) {
  const writes: Array<Record<string, unknown>> = [];
  const logs: string[] = [];
  return {
    writes,
    logs,
    store: {
      updateTask: vi.fn(async (_id: string, patch: Record<string, unknown>) => { writes.push(patch); }),
      logEntry: vi.fn(async (_id: string, message: string) => { logs.push(message); }),
      ...over,
    } as never,
  };
}

const reason = `Gate 'code-review' is refused (stale-content) - re-review the current content to re-earn it: ${STALE_CONTENT_APPROVAL_BLOCKER}`;

describe("RUFU-604 - the refusal seam writes a record before anything else", () => {
  it("classifies the refusal from the door's own vocabulary", () => {
    expect(declineCodeFromRefusal(reason)).toBe("stale-content");
    expect(declineCodeFromRefusal(`x ${STALE_CONTENT_APPROVAL_BLOCKER}`)).toBe("stale-content");
    expect(declineCodeFromRefusal("task has no provable approval for the content being merged")).toBe("unprovable-content");
    // An unrelated failure is not a decline: writing one would claim a refusal the lane never made.
    expect(declineCodeFromRefusal("merge conflict in packages/engine")).toBeUndefined();
  });

  it("writes the record and one History line naming the remedy", async () => {
    const { store: s, writes, logs } = store();
    const decline = await recordMergeLaneDecline({ store: s, task: card(), reason });
    expect(decline?.code).toBe("stale-content");
    expect(decline?.gate).toBe("code-review");
    expect(writes[0]?.sourceMetadataPatch).toMatchObject({ [MERGE_LANE_DECLINE_METADATA_KEY]: { code: "stale-content" } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("[merge-lane-decline]");
    expect(logs[0]).toContain("re-review");
    expect(declineContradictionAfterWrite(decline!)).toBe(true);
  });

  /*
  FNXC:MergeLaneDecline 2026-11-25-16:25 (RUFU-604 Step 4):
  The distinct case from the replay above: here the CALLER holds a stale copy (it read the card before another
  lane wrote the refusal) and the store offers the atomic seam. Deciding from the copy would re-log and
  re-notice a refusal the board already carries, which is the exact noise this seam's episode identity exists
  to prevent, so the decision has to come off the live row.
  */
  it("decides from the live row when the caller's copy predates the record", async () => {
    const live = card();
    const seeded = await recordMergeLaneDecline({ store: store().store, task: live, reason });
    expect(seeded).toBeDefined();
    live.sourceMetadata = {
      [MERGE_LANE_DECLINE_METADATA_KEY]: seeded,
    } as never;

    const { store: s, writes, logs } = store({
      updateTask: vi.fn(async () => { throw new Error("the non-atomic seam must not be reached"); }),
      updateTaskAtomic: vi.fn(async (_id: string, reduce: (t: Task) => unknown) => reduce(live)),
    });
    // A caller whose copy never saw the record asks for the same refusal again.
    const again = await recordMergeLaneDecline({ store: s, task: card(), reason });

    expect(again).toBeUndefined();
    expect(writes).toHaveLength(0);
    expect(logs).toHaveLength(0);
  });

  it("is idempotent while the same refusal stands", async () => {
    const first = store();
    const written = await recordMergeLaneDecline({ store: first.store, task: card(), reason });
    expect(written).toBeDefined();
    // Replay the refusal against the card as the write left it - the real second pass, not a fixture.
    const declined = card();
    declined.sourceMetadata = {
      [MERGE_LANE_DECLINE_METADATA_KEY]: (first.writes[0]!.sourceMetadataPatch as Record<string, unknown>)[MERGE_LANE_DECLINE_METADATA_KEY],
    } as never;
    expect(cardCarriesOpenDecline(declined)?.episodeId).toBe(written!.episodeId);
    const second = store();
    expect(await recordMergeLaneDecline({ store: second.store, task: declined, reason })).toBeUndefined();
    expect(second.writes).toHaveLength(0);
  });

  it("notices the mailbox once per episode and never twice for the same refusal", async () => {
    const mailbox = { sendMessageOnce: vi.fn(async () => ({ inserted: true })) };
    const { store: s } = store();
    await recordMergeLaneDecline({ store: s, task: card(), reason, mailbox });
    expect(mailbox.sendMessageOnce).toHaveBeenCalledTimes(1);
    expect(mailbox.sendMessageOnce.mock.calls[0]![1]).toContain("system:merge-lane-decline:");
  });
});

describe("RUFU-604 - a hostile sink cannot change the refusal", () => {
  const hostile = {
    updateTask: vi.fn(async () => { throw new Error("db down"); }),
    logEntry: vi.fn(async () => { throw new Error("log down"); }),
  };

  it("swallows a throwing record store without claiming a record", async () => {
    await expect(recordMergeLaneDecline({ store: hostile as never, task: card(), reason })).resolves.toBeUndefined();
  });

  it("swallows a rejecting mailbox and still keeps the durable record", async () => {
    const { store: s, writes } = store();
    const mailbox = { sendMessageOnce: vi.fn(async () => { throw new Error("mailbox down"); }) };
    const decline = await recordMergeLaneDecline({ store: s, task: card(), reason, mailbox });
    expect(decline).toBeDefined();
    expect(writes).toHaveLength(1);
  });

  it("returns inside its own bound when a sink never settles", async () => {
    const hanging = {
      updateTask: vi.fn(() => new Promise<never>(() => {})),
      logEntry: vi.fn(async () => undefined),
    };
    // A record write that never settles must not hold up the refusal it describes: the caller's park is
    // what refuses the card, and the engine's retry clock is running while this is awaited.
    const started = Date.now();
    const outcome = await recordMergeLaneDecline({ store: hanging as never, task: card(), reason });
    expect(outcome).toBeUndefined();
    expect(Date.now() - started).toBeLessThanOrEqual(MERGE_LANE_DECLINE_NOTICE_BOUND_MS + 500);
  }, 5_000);

  it("reads back an open decline from the card alone", () => {
    const withDecline = card();
    withDecline.sourceMetadata = {
      [MERGE_LANE_DECLINE_METADATA_KEY]: {
        code: "history-diverged",
        gate: "code-review",
        at: "2026-11-22T00:00:45.000Z",
        episodeId: "merge-lane-decline:RUFU-760:history-diverged:code-review:2026-11-21T23:40:00.000Z",
      },
    } as never;
    expect(cardCarriesOpenDecline(withDecline)?.code).toBe("history-diverged");
    expect(cardCarriesOpenDecline(card())).toBeUndefined();
  });
});

// What a surface sees after the write: the record is readable from the card alone, with no store round-trip.
function declineContradictionAfterWrite(decline: MergeLaneDecline) {
  const after = card();
  after.sourceMetadata = { [MERGE_LANE_DECLINE_METADATA_KEY]: decline } as never;
  return cardCarriesOpenDecline(after)?.code === decline.code;
}

/*
FNXC:MergeLaneDecline 2026-11-25-15:55 (RUFU-604 Step 4):
The second authoring shape: a re-review the lane refused. RUFU-760's re-seed was refused
`active-continuation` and its card carried nothing, while the review work item closed `succeeded` seconds
later and 54 following merge items failed. This refusal has NO blocker sentence to classify, so the shape is
authoring from a structured reason — and the point of these tests is that the two shapes reach the same card
record, the same History line, and the same one-notice-per-episode bound.
*/
describe("RUFU-604 - a refused re-review is authored as a decline too", () => {
  it("records the refused gate under the reroute code, naming the row it refused", async () => {
    const s = store();
    const decline = await recordMergeLaneRerouteDecline({
      store: s.store,
      task: card(),
      gate: "code-review",
      refusal: "active-continuation",
    });

    expect(decline?.code).toBe("reroute-declined");
    expect(decline?.gate).toBe("code-review");
    expect(s.writes).toHaveLength(1);
    // The refused row is quoted so the record can close itself when a newer row is authored.
    expect(decline?.row?.startedAt).toBe(refusedRow.startedAt);
    expect(s.logs[0]).toContain("reroute-declined");
    expect(s.logs[0]).toContain("code-review");
  });

  it("reads back as an open decline, so every surface that shows a door refusal shows this one too", async () => {
    const s = store();
    const decline = await recordMergeLaneRerouteDecline({
      store: s.store,
      task: card(),
      gate: "code-review",
      refusal: "active-continuation",
    });
    const after = card();
    after.sourceMetadata = { [MERGE_LANE_DECLINE_METADATA_KEY]: decline } as never;

    expect(cardCarriesOpenDecline(after)?.code).toBe("reroute-declined");
  });

  it("notices once per episode, because a sweep that polls every pass must not mail every pass", async () => {
    const mailbox = { sendMessageOnce: vi.fn(async () => ({ id: "m" })) };
    const first = store();
    const decline = await recordMergeLaneRerouteDecline({
      store: first.store, task: card(), gate: "code-review", refusal: "active-continuation", mailbox,
    });
    expect(decline).toBeDefined();
    expect(mailbox.sendMessageOnce).toHaveBeenCalledTimes(1);

    // The NEXT pass sees the card the previous pass wrote, so the same episode re-authors nothing at all.
    const seen = card();
    seen.sourceMetadata = { [MERGE_LANE_DECLINE_METADATA_KEY]: decline } as never;
    const second = store();
    const repeated = await recordMergeLaneRerouteDecline({
      store: second.store, task: seen, gate: "code-review", refusal: "active-continuation", mailbox,
    });

    expect(repeated).toBeUndefined();
    expect(second.writes).toHaveLength(0);
    expect(mailbox.sendMessageOnce).toHaveBeenCalledTimes(1);
  });

  it("returns inside its own bound when a sink never settles, leaving the refusal standing", async () => {
    const hanging = {
      updateTask: vi.fn(() => new Promise<never>(() => {})),
      logEntry: vi.fn(async () => undefined),
    };
    const started = Date.now();
    const outcome = await recordMergeLaneRerouteDecline({
      store: hanging as never, task: card(), gate: "code-review", refusal: "active-continuation",
    });

    expect(outcome).toBeUndefined();
    expect(Date.now() - started).toBeLessThanOrEqual(MERGE_LANE_DECLINE_NOTICE_BOUND_MS + 500);
  }, 5_000);
});
