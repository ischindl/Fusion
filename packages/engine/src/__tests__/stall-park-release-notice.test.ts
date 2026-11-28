import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { WEDGE_RENOTIFY_COOLDOWN_MS, type MessageStore, type Task } from "@fusion/core";
import {
  STALL_PARK_RELEASE_WITHHELD_ARMS,
  STALL_PARK_RELEASE_WITHHELD_EVENT,
  notifyStallParkReleaseWithheld,
  resolveStallParkReleaseAgeMs,
  stallParkReleaseEpisodeKey,
  stallParkReleaseLogDedupeKey,
  stallParkReleaseLogLine,
  stallParkReleaseNoticeContent,
  stallParkReleaseNoticeKey,
} from "../notification/stall-park-release-notice.js";

/*
FNXC:StallParkReleaseBound 2026-11-23-04:05 (RUFU-877):
A refusal that says nothing is worse than no refusal: it turns a countable oscillation into a quiet freeze.
This file owns the three surfaces of the withheld release - the audit row's name and dedupe key, the card's
History line, and the mailbox notice - and the census that keeps a sixth guarded arm from entering them
unlisted. The lifecycle half (which arm refuses when) is in `stall-park-release-guard.test.ts`.
*/

const HOUR = 60 * 60 * 1000;

describe("stall-park release withheld notice", () => {
  it("keeps the arm vocabulary closed and consistent with the type", () => {
    // The census exists so a new guarded arm cannot report itself under someone else's name.
    expect([...STALL_PARK_RELEASE_WITHHELD_ARMS].sort()).toEqual([
      "no-verdict-seed",
      "recoverable-unrun-gate-clear",
      "stale-content-reseed",
      "unrun-gate-reroute",
      "verdictless-gate-reroute",
    ]);
  });

  it("names every arm the guarded code paths actually use", () => {
    /*
    Same lesson as the stranded-family census in `stranded-continuation-owner-routing.test.ts`: an arm string
    passed at a call site but missing from the declared vocabulary would typecheck only because both sides
    are string literals, and a query for "which arm is holding this card" would then silently under-report.
    Scanning the release arms' own source is what makes the vocabulary and the wiring one fact.
    */
    const emitted = readFileSync(new URL("../self-healing.ts", import.meta.url), "utf8");
    const used = new Set(
      [...emitted.matchAll(/stallParkReleaseIsWithheld\(\s*\w+,\s*"([a-z-]+)"\s*\)/g)].map((match) => match[1]),
    );
    expect(used.size).toBe(STALL_PARK_RELEASE_WITHHELD_ARMS.length);
    for (const arm of used) expect(STALL_PARK_RELEASE_WITHHELD_ARMS, arm).toContain(arm);
    for (const arm of STALL_PARK_RELEASE_WITHHELD_ARMS) expect(used, arm).toContain(arm);
  });

  it("declares its event in DatabaseMutationType instead of casting it in", () => {
    const declared = readFileSync(new URL("../util/run-audit.ts", import.meta.url), "utf8");
    const unionStart = declared.indexOf("export type DatabaseMutationType");
    expect(unionStart).toBeGreaterThan(-1);
    const names = new Set(
      (declared.slice(unionStart).match(/"([a-zA-Z]+:[a-zA-Z0-9:_-]+)"/g) ?? []).map((raw) => raw.slice(1, -1)),
    );
    expect(names.has(STALL_PARK_RELEASE_WITHHELD_EVENT), STALL_PARK_RELEASE_WITHHELD_EVENT).toBe(true);
  });

  it("buckets the audit and notice keys by the re-notify window, and never the History key", () => {
    const t0 = 0;
    const t1 = WEDGE_RENOTIFY_COOLDOWN_MS;
    expect(stallParkReleaseEpisodeKey("RUFU-1", "no-verdict-seed", 2, t0))
      .toBe(stallParkReleaseEpisodeKey("RUFU-1", "no-verdict-seed", 2, t0 + HOUR));
    expect(stallParkReleaseEpisodeKey("RUFU-1", "no-verdict-seed", 2, t0))
      .not.toBe(stallParkReleaseEpisodeKey("RUFU-1", "no-verdict-seed", 2, t1));
    // A grown count is a new measurement, so it is not swallowed by the previous one inside the window.
    expect(stallParkReleaseEpisodeKey("RUFU-1", "no-verdict-seed", 2, t0))
      .not.toBe(stallParkReleaseEpisodeKey("RUFU-1", "no-verdict-seed", 3, t0));

    expect(stallParkReleaseNoticeKey("RUFU-1", t0)).toBe(stallParkReleaseNoticeKey("RUFU-1", t0 + HOUR));
    expect(stallParkReleaseNoticeKey("RUFU-1", t0)).not.toBe(stallParkReleaseNoticeKey("RUFU-1", t1));
    expect(stallParkReleaseNoticeKey("RUFU-1", t0)).toBe(
      `system:stall-park-release-withheld:RUFU-1:${Math.floor(t0 / WEDGE_RENOTIFY_COOLDOWN_MS)}`,
    );

    // logEntryOnce owns the History cadence; a bucket here would make its window inert and duplicate lines.
    expect(stallParkReleaseLogDedupeKey("RUFU-1", "no-verdict-seed"))
      .toBe(stallParkReleaseLogDedupeKey("RUFU-1", "no-verdict-seed"));
    // Structure, not substring: `RUFU-1` legitimately contains a digit, so "does not contain 1" proves nothing.
    expect(stallParkReleaseLogDedupeKey("RUFU-1", "no-verdict-seed").split(":")).toHaveLength(3);
  });

  it("writes a sentence that names the count, the limit, and the one door that re-arms a release", () => {
    const content = stallParkReleaseNoticeContent({
      taskId: "RUFU-877",
      code: "merge-blocker",
      noAttemptParkCount: 2,
      limit: 2,
      arm: "stale-content-reseed",
      withheldAgeMs: 26 * HOUR,
    });
    expect(content).toContain("RUFU-877");
    expect(content).toContain("2 times");
    expect(content).toContain("limit 2");
    expect(content).toContain("'merge-blocker'");
    expect(content).toContain("waiting 26 h");
    expect(content).toContain("Retry the card");
    expect(content).toContain("inReviewStallDeadlockThreshold");
    // A bound on a loop is not a new failure, and the sentence must not imply one.
    expect(content).toContain("not a new failure");
  });

  it("keeps the card's History line shorter than the notice but over the same measurement", () => {
    const line = stallParkReleaseLogLine({
      taskId: "RUFU-877", code: "merge-blocker", noAttemptParkCount: 3, limit: 2, arm: "unrun-gate-reroute",
    });
    expect(line).toContain("unrun-gate-reroute");
    expect(line).toContain("3 parks");
    expect(line).toContain("limit 2");
    expect(line).toContain("retry it");
  });

  it("prefers the lane-entry timestamp over the row clock the refusal itself moves", () => {
    const now = Date.parse("2026-11-23T12:00:00.000Z");
    expect(resolveStallParkReleaseAgeMs({
      columnMovedAt: "2026-11-21T12:00:00.000Z",
      updatedAt: "2026-11-23T11:59:00.000Z",
    }, now)).toBe(48 * HOUR);
    expect(resolveStallParkReleaseAgeMs({ columnMovedAt: null, updatedAt: "not a date" }, now)).toBeUndefined();
  });

  describe("mailbox delivery cannot change the refusal", () => {
    const task = { id: "RUFU-877" } as Task;
    const args = { task, code: "merge-blocker", noAttemptParkCount: 2, limit: 2, arm: "no-verdict-seed" } as const;

    it("reports unavailable for an absent store", async () => {
      await expect(notifyStallParkReleaseWithheld({ ...args, messageStore: null })).resolves.toBe("unavailable");
      await expect(notifyStallParkReleaseWithheld({ ...args })).resolves.toBe("unavailable");
    });

    it("reports unavailable for a throwing store instead of rejecting", async () => {
      const store = { sendMessageOnce: vi.fn(() => { throw new Error("mailbox down"); }) } as unknown as Pick<MessageStore, "sendMessageOnce">;
      await expect(notifyStallParkReleaseWithheld({ ...args, messageStore: store })).resolves.toBe("unavailable");
    });

    it("reports unavailable for a hanging store within its bound", async () => {
      const store = { sendMessageOnce: vi.fn(() => new Promise(() => {})) } as unknown as Pick<MessageStore, "sendMessageOnce">;
      await expect(notifyStallParkReleaseWithheld({ ...args, messageStore: store, timeoutMs: 25 }))
        .resolves.toBe("unavailable");
    });

    it("delivers once per window, with ids and counts only in the metadata", async () => {
      const calls: Array<{ input: Record<string, unknown>; key: string }> = [];
      /*
      FNXC:MailboxNoticeOutcome 2026-11-27-22:20 (RUFU-408):
      Model the real per-key conflict-ignored insert. A store that answers nothing used to be enough,
      because the helper reported the same value either way; now `inserted` is the answer the helper
      forwards, so the fake has to say what a real store would say — a new idempotency key is a fresh
      row, a repeated key is a suppressed one.
      */
      const seenKeys = new Set<string>();
      const store = {
        sendMessageOnce: vi.fn(async (input: Record<string, unknown>, key: string) => {
          calls.push({ input, key });
          const inserted = !seenKeys.has(key);
          seenKeys.add(key);
          return { message: { id: `MSG-${calls.length}` } as never, inserted };
        }),
      } as unknown as Pick<MessageStore, "sendMessageOnce">;
      const now = Date.parse("2026-11-23T12:00:00.000Z");

      // The first pass in a window created the row; the second, same-window pass was suppressed.
      await expect(notifyStallParkReleaseWithheld({ ...args, messageStore: store, now })).resolves.toBe("inserted");
      await expect(notifyStallParkReleaseWithheld({ ...args, messageStore: store, now: now + HOUR })).resolves.toBe("deduped");

      expect(calls).toHaveLength(2);
      expect(calls[0]!.key).toBe(stallParkReleaseNoticeKey("RUFU-877", now));
      // Same window: the second call reuses the key, which is what makes sendMessageOnce idempotent.
      expect(calls[1]!.key).toBe(calls[0]!.key);
      expect(calls[0]!.input.metadata).toEqual({
        kind: "stall-park-release-withheld",
        taskId: "RUFU-877",
        arm: "no-verdict-seed",
        code: "merge-blocker",
        noAttemptParkCount: 2,
        limit: 2,
      });
    });
  });
});
