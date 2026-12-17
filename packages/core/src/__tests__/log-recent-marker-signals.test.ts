/*
FNXC:TaskLogProjections 2026-12-16-19:20 (RUFU-635):
The v2 marker-signal unit suite the card requires per signal: empty log, one entry, out-of-order
timestamps, repeated markers with different codes, non-array log input, an old-version envelope, and a
marker whose timestamp is unparseable. These tests pin the DERIVATION contract only; the TS-equals-SQL
parity is proven by the pg suite (`postgres/task-log-projections.pg.test.ts`) and the consumer behavior
lives in the engine lane's tests (surfacing dedup, done-marker recovery, auto-heal predicate).

The invariants under test, in the words the card states them:
  - every signal is a pure max-style aggregate over the WHOLE entry array (never a tail slice), so a
    non-monotonic array still yields the newest-marker answer;
  - entries whose timestamp fails the shared strict parse rule are invisible to every signal and counted
    in `unparseableCount` — a corrupted entry can never silently erase a marker;
  - a stored surfacing code of `null` means "no candidate ever existed", which consumers read as today's
    "no matching entry" (re-surface); a code over the cap is stored capped AND flagged, never silent;
  - ties keep the first entry (the strict `>` convention of `latestAt`);
  - `parseTaskLogRecent` refuses a `v` it does not name: an old-version envelope parses as absent, so a
    mid-backfill reader answers "signal unknown", never "no marker".
*/
import { describe, expect, it } from "vitest";
import {
  deriveTaskLogProjections,
  emptyTaskLogRecent,
  parseTaskLogRecent,
  LOG_RECENT_SCHEMA_VERSION,
  SURFACING_PAUSED_TODO_MARKER,
  SURFACING_PAUSED_REVIEW_MARKER,
  SURFACING_IN_REVIEW_STALLED_MARKER,
  DONE_MARKER_ACTION,
  VERIFICATION_TEST_EXIT0_MARKER,
  VERIFICATION_BUILD_EXIT0_MARKER,
  VERIFICATION_BUFFER_OVERFLOW_MARKER,
  SURFACING_CODE_MAX_CHARS,
  type TaskLogRecentEnvelope,
} from "../task-store/task-log-projections.js";
import type { TaskLogEntry } from "../types.js";

const NOW = Date.now();
const MINUTE = 60_000;
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();

function entry(msAgo: number, action: string, outcome = ""): TaskLogEntry {
  return { timestamp: iso(msAgo), action, outcome };
}

function markers(log: unknown) {
  const env = deriveTaskLogProjections(log).logRecent;
  return {
    todoCode: env.surfacingPausedTodoCode,
    todoAt: env.surfacingPausedTodoAt,
    reviewCode: env.surfacingPausedReviewCode,
    reviewAt: env.surfacingPausedReviewAt,
    stalledCode: env.surfacingInReviewStalledCode,
    stalledAt: env.surfacingInReviewStalledAt,
    truncated: env.surfacingCodeTruncated,
    doneAt: env.doneMarkerAt,
    verification: env.verificationBufferFailure,
    unparseableCount: env.unparseableCount,
  };
}

describe("RUFU-635 marker signals: empty and degenerate inputs", () => {
  it("an empty log yields the all-null signal set", () => {
    const m = markers([]);
    expect(m).toMatchObject({
      todoCode: null, todoAt: null,
      reviewCode: null, reviewAt: null,
      stalledCode: null, stalledAt: null,
      truncated: false, doneAt: null, verification: null,
    });
  });

  it("a non-array log input yields a defined envelope with the all-null signal set, never a crash", () => {
    for (const bad of [null, undefined, 42, "not an array", { a: 1 }, true]) {
      const m = markers(bad);
      expect(m.todoCode).toBe(null);
      expect(m.doneAt).toBe(null);
      expect(m.verification).toBe(null);
    }
  });

  it("an array with non-object elements skips them and still derives real markers", () => {
    const m = markers([
      1, "two", null, {},
      entry(5 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} [merge-blocker]: stuck`),
    ] as unknown);
    expect(m.todoCode).toBe("merge-blocker");
  });

  it("the empty envelope carries the v2 signal fields at their no-candidate values", () => {
    const env = emptyTaskLogRecent();
    expect(env.v).toBe(LOG_RECENT_SCHEMA_VERSION);
    expect(env.surfacingCodeTruncated).toBe(false);
    expect(env.doneMarkerAt).toBe(null);
    expect(env.verificationBufferFailure).toBe(null);
  });
});

describe("RUFU-635 marker signals: one entry", () => {
  it("each of the three prefixes derives its own code and stamp independently", () => {
    const m = markers([
      entry(30 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} [todo-stale]: surfaced`),
      entry(20 * MINUTE, `${SURFACING_PAUSED_REVIEW_MARKER} [review-stale]: surfaced`),
      entry(10 * MINUTE, `${SURFACING_IN_REVIEW_STALLED_MARKER} [in-review-stall]: surfaced`),
    ]);
    expect(m.todoCode).toBe("todo-stale");
    expect(m.reviewCode).toBe("review-stale");
    expect(m.stalledCode).toBe("in-review-stall");
    expect(m.truncated).toBe(false);
  });

  it("the done marker is matched by EXACT action equality, never substring", () => {
    const m = markers([
      entry(30 * MINUTE, `${DONE_MARKER_ACTION} (earlier run)`),
      entry(20 * MINUTE, `not ${DONE_MARKER_ACTION}`),
    ]);
    expect(m.doneAt).toBe(null);
    const m2 = markers([entry(20 * MINUTE, DONE_MARKER_ACTION)]);
    expect(m2.doneAt).toBe(iso(20 * MINUTE));
  });

  it("each verification literal derives its own kind", () => {
    expect(markers([entry(10 * MINUTE, `[timing] ran ${VERIFICATION_TEST_EXIT0_MARKER} once`)]).verification).toBe("test");
    expect(markers([entry(10 * MINUTE, `runner: ${VERIFICATION_BUILD_EXIT0_MARKER}`)]).verification).toBe("build");
    expect(markers([entry(10 * MINUTE, `pnpm test: ${VERIFICATION_BUFFER_OVERFLOW_MARKER} (64 MiB)`)]).verification).toBe("buffer");
    expect(markers([entry(10 * MINUTE, "ordinary verification note")]).verification).toBe(null);
  });

  it("one entry carrying several literals reports the first in predicate order (test, build, buffer)", () => {
    const m = markers([
      entry(10 * MINUTE, `${VERIFICATION_BUFFER_OVERFLOW_MARKER} after ${VERIFICATION_BUILD_EXIT0_MARKER} after ${VERIFICATION_TEST_EXIT0_MARKER}`),
    ]);
    expect(m.verification).toBe("test");
  });
});

describe("RUFU-635 marker signals: ordering and repetition", () => {
  it("non-monotonic timestamps still yield the newest marker (max-style over the whole array)", () => {
    const m = markers([
      entry(MINUTE, `${SURFACING_PAUSED_TODO_MARKER} [newest-first]: surfaced`),
      entry(90 * 24 * 60 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} [ancient-middle]: surfaced`),
      entry(2 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} [middle]: surfaced`),
    ]);
    expect(m.todoCode).toBe("newest-first");
  });

  it("repeated markers with different codes keep the newest code, so a code change is visible", () => {
    const m = markers([
      entry(40 * MINUTE, `${SURFACING_IN_REVIEW_STALLED_MARKER} [code-a]: first`),
      entry(30 * MINUTE, `${SURFACING_IN_REVIEW_STALLED_MARKER} [code-b]: second`),
    ]);
    expect(m.stalledCode).toBe("code-b");
  });

  it("equal timestamps keep the first entry (the strict > convention of latestAt)", () => {
    const at = iso(10 * MINUTE);
    const m = markers([
      { timestamp: at, action: `${SURFACING_PAUSED_REVIEW_MARKER} [first]: surfaced`, outcome: "" },
      { timestamp: at, action: `${SURFACING_PAUSED_REVIEW_MARKER} [second]: surfaced`, outcome: "" },
    ]);
    expect(m.reviewCode).toBe("first");
  });

  it("the newest verification failure wins across entries, independent of literal order between entries", () => {
    const m = markers([
      entry(50 * MINUTE, VERIFICATION_BUFFER_OVERFLOW_MARKER),
      entry(10 * MINUTE, `[timing] ${VERIFICATION_BUILD_EXIT0_MARKER}`),
      entry(60 * MINUTE, VERIFICATION_TEST_EXIT0_MARKER),
    ]);
    expect(m.verification).toBe("build");
  });

  it("the newest done marker wins across entries", () => {
    const m = markers([
      entry(50 * MINUTE, DONE_MARKER_ACTION),
      entry(10 * MINUTE, "some work"),
      entry(70 * MINUTE, DONE_MARKER_ACTION),
    ]);
    expect(m.doneAt).toBe(iso(50 * MINUTE));
  });
});

describe("RUFU-635 marker signals: malformed shapes", () => {
  it("a prefix not followed by a bracket is not a candidate for that prefix", () => {
    const m = markers([entry(10 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} without brackets`)]);
    expect(m.todoCode).toBe(null);
    expect(m.todoAt).toBe(null);
  });

  it("a malformed or empty code bracket stores null (consumers read it as re-surface), not a crash", () => {
    const m = markers([
      entry(20 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} []: empty bracket`),
      entry(10 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} [unclosed: no close bracket`),
    ]);
    // newest candidate (10 min ago) has an unclosed bracket -> code null
    expect(m.todoCode).toBe(null);
    expect(m.todoAt).toBe(iso(10 * MINUTE));
  });

  it("a code over the cap is stored capped AND the truncation marker is raised", () => {
    const longCode = "c".repeat(SURFACING_CODE_MAX_CHARS + 20);
    const m = markers([entry(10 * MINUTE, `${SURFACING_PAUSED_REVIEW_MARKER} [${longCode}]: surfaced`)]);
    expect(m.reviewCode).toBe("c".repeat(SURFACING_CODE_MAX_CHARS));
    expect(m.truncated).toBe(true);
  });

  it("a marker whose timestamp is unparseable is invisible to every signal and counted", () => {
    const m = markers([
      { timestamp: "2026-12-16 19:00", action: `${SURFACING_PAUSED_TODO_MARKER} [legacy-clock]: surfaced`, outcome: "" },
      { timestamp: "not-a-timestamp", action: DONE_MARKER_ACTION, outcome: "" },
      { timestamp: "2026-13-45T00:00:00.000Z", action: VERIFICATION_BUFFER_OVERFLOW_MARKER, outcome: "" },
    ]);
    expect(m.todoCode).toBe(null);
    expect(m.doneAt).toBe(null);
    expect(m.verification).toBe(null);
    expect(m.unparseableCount).toBe(3);
  });

  it("an unparseable marker never erases a parseable one", () => {
    const m = markers([
      { timestamp: "garbage", action: `${SURFACING_IN_REVIEW_STALLED_MARKER} [ghost]: surfaced`, outcome: "" },
      entry(10 * MINUTE, `${SURFACING_IN_REVIEW_STALLED_MARKER} [real]: surfaced`),
    ]);
    expect(m.stalledCode).toBe("real");
  });
});

describe("RUFU-635 marker signals: envelope version contract", () => {
  it("an old-version envelope parses as absent, never as a partial truth", () => {
    const v1: TaskLogRecentEnvelope = { ...emptyTaskLogRecent(), v: 1 };
    // Hand-authored v1-shaped row: the parser must refuse it (signal unknown), not silently drop markers.
    expect(parseTaskLogRecent({ ...v1 })).toBe(null);
    expect(parseTaskLogRecent({ ...emptyTaskLogRecent(), v: LOG_RECENT_SCHEMA_VERSION + 1 })).toBe(null);
  });

  it("a current-version envelope missing the new fields defaults them to the no-candidate values", () => {
    const legacyV2Shape = {
      v: LOG_RECENT_SCHEMA_VERSION,
      latestAt: iso(MINUTE),
      stallSurfacedAt: null,
      unparseableCount: 0,
      reenqueueAt: [],
      reenqueueNewestDroppedAt: null,
      invalidTransitionAt: [],
      invalidTransitionNewestDroppedAt: null,
      tailCode: null,
      tailReason: null,
      tailReasonTruncated: false,
      tailCount: 0,
      tailAt: [],
      tailTruncated: false,
    };
    const parsed = parseTaskLogRecent(legacyV2Shape);
    expect(parsed).not.toBe(null);
    expect(parsed!.doneMarkerAt).toBe(null);
    expect(parsed!.verificationBufferFailure).toBe(null);
    expect(parsed!.surfacingPausedTodoCode).toBe(null);
    expect(parsed!.surfacingCodeTruncated).toBe(false);
  });

  it("round-trips every v2 signal field through the parser", () => {
    const env = deriveTaskLogProjections([
      entry(30 * MINUTE, `${SURFACING_PAUSED_TODO_MARKER} [todo-code]: surfaced`),
      entry(20 * MINUTE, DONE_MARKER_ACTION),
      entry(10 * MINUTE, VERIFICATION_BUFFER_OVERFLOW_MARKER),
    ]).logRecent;
    const parsed = parseTaskLogRecent(JSON.parse(JSON.stringify(env)));
    expect(parsed).toEqual(env);
  });
});