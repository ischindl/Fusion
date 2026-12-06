/*
FNXC:MergePhasePoints 2026-12-06-00:55 (RUFU-1341 third half):
The arithmetic behind the In Review affordance, asserted on the board's OWN measured passes rather
than on synthetic round numbers.

Two cards carry the whole contract:
- RUFU-780 (landed 2026-12-05, 400-minute pass, review window 47 min) — the count, the window-vs-work
  distinction, and the settled tip arm.
- RUFU-1104 (3 tip-advance rebuilds in one pass, 11 cleanup rows in 4 teardowns) — the proof that a
  phase's ROW COUNT is not its REPEAT count, which is the specific misreading this card exists to kill.

The row fixtures below are transcriptions of real `run_audit_events` rows read from the board's
PostgreSQL (subqueries named in the RUFU-1341 handoff), trimmed to the fields the projection reads.
*/
import { describe, expect, it } from "vitest";
import type { RunAuditEvent } from "@fusion/core";
import { projectTaskMergeProgress } from "../../../src/merge/mergeProgress";
import {
  MAIN_TIP_CADENCE,
  formatExpectedTipMoves,
  projectMergePhaseProgress,
} from "../mergePhaseProgress";

const HOUR = 60 * 60_000;
const MINUTE = 60_000;

function row(
  mutationType: RunAuditEvent["mutationType"],
  timestamp: string,
  metadata: Record<string, unknown> = {},
  domain: RunAuditEvent["domain"] = "git",
): RunAuditEvent {
  return {
    id: `${mutationType}@${timestamp}`,
    mutationType,
    taskId: "RUFU-780",
    agentId: "merger",
    runId: "ai-merge-transcription",
    domain,
    target: "main",
    timestamp,
    metadata: { taskId: "RUFU-780", phase: "merge", ...metadata },
  } as RunAuditEvent;
}

/** RUFU-780's real pass, all 22 rows reduced to the ones that carry a phase. */
const RUFU_780_ROWS: RunAuditEvent[] = [
  row("merge:ai-clean-room", "2026-12-05T10:30:33.000Z", { tipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1" }),
  row("merge:ai-deps-sync", "2026-12-05T10:33:25.000Z", { tipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1" }),
  row("merge:ai-tip-advance-rebuild", "2026-12-05T11:05:59.000Z", {
    reason: "tip-advanced",
    outcome: "episode-carried",
    priorTipSha: "eddbfe5830ebc1c5d8c944b0eeb9f0c7b53d9fc1",
    liveTipSha: "5d2b636e68cde76f212e9f22c7af9e24e2fc2df0",
    rebuildCount: 1,
  }),
  row("merge:ai-worktree-cleanup", "2026-12-05T11:11:46.000Z", { phase: "git-remove", success: true }),
  row("merge:ai-worktree-cleanup", "2026-12-05T11:11:47.000Z", { phase: "fs-rm", success: true }),
  row("merge:ai-worktree-cleanup", "2026-12-05T11:11:47.000Z", { phase: "git-prune", success: true }),
  row("merge:ai-clean-room", "2026-12-05T11:12:37.000Z", { tipSha: "5d2b636e68cde76f212e9f22c7af9e24e2fc2df0" }),
  row("merge:ai-deps-sync", "2026-12-05T11:19:17.000Z", { tipSha: "5d2b636e68cde76f212e9f22c7af9e24e2fc2df0" }),
  row("merge:ai-review-verdict", "2026-12-05T12:28:05.000Z", { verdict: "approve", squashSha: "54be2cb4da7711b022d8bb8a724b6816cf761f8e" }),
  row("merge:ai-review-verdict", "2026-12-05T13:15:04.000Z", { verdict: "approve", squashSha: "54be2cb4da7711b022d8bb8a724b6816cf761f8e" }),
  row("merge:integration-ref-advance", "2026-12-05T13:42:02.000Z", { fromSha: "5d2b636e68", toSha: "54be2cb4da" }),
  row("merge:ai-local-sync", "2026-12-05T13:42:02.000Z", { outcome: "refreshed-worktree" }),
  row("merge:ai-worktree-cleanup", "2026-12-05T13:51:02.000Z", { phase: "git-remove", success: true }),
  row("merge:ai-worktree-cleanup", "2026-12-05T13:51:03.000Z", { phase: "fs-rm", success: true }),
  row("merge:ai-worktree-cleanup", "2026-12-05T13:51:04.000Z", { phase: "git-prune", success: true }),
  row("merge:ai-clean-room", "2026-12-05T17:08:02.000Z", { tipSha: "5f325b40b8986cb6bf587040657f61964db689ba" }),
  row("merge:ai-deps-sync", "2026-12-05T17:08:15.000Z", { tipSha: "5f325b40b8986cb6bf587040657f61964db689ba" }),
  row("merge:ai-worktree-cleanup", "2026-12-05T17:09:44.000Z", { phase: "git-remove", success: true }),
  row("merge:ai-landed", "2026-12-05T17:10:03.000Z", { landedSha: "5f325b40b8986cb6bf587040657f61964db689ba", empty: true }),
];

/** Frozen wall clock 90 minutes after the pass ended, so nothing here depends on the real now. */
const AFTER_PASS = Date.parse("2026-12-05T18:40:00.000Z");

function project(rows: RunAuditEvent[], nowMs = AFTER_PASS, taskId = "RUFU-780") {
  return projectMergePhaseProgress(projectTaskMergeProgress(rows, { taskId }), nowMs);
}

function point(view: NonNullable<ReturnType<typeof project>>, phaseId: string) {
  return view.phases.find((phase) => phase.phaseId === phaseId);
}

describe("merge phase points — the card's own pipeline", () => {
  it("counts the phases this card wrote and the ones a successor proved finished", () => {
    const view = project(RUFU_780_ROWS);
    expect(view).toBeTruthy();
    // Eight distinct phases in RUFU-780's pass: clean-room, deps-sync, tip-rebuild, cleanup,
    // review, ref-advance, local-sync, landed.
    expect(view?.pipelineCount).toBe(8);
    expect(view?.completedCount).toBe(7);
    // The card stands in `landed`: nothing was written after it, so nothing proves it ended.
    expect(view?.currentPhase?.phaseId).toBe("landed");
    expect(point(view!, "landed")?.isCurrent).toBe(true);
    // M is this card's pipeline, so the ratio never claims completion a row has not proved.
    expect(view?.percent).toBe(88);
  });

  it("never reads 100% off a pass whose only phase has just started", () => {
    const view = project([row("merge:ai-clean-room", "2026-12-05T10:00:00.000Z")], Date.parse("2026-12-05T10:01:00.000Z"));
    expect(view?.pipelineCount).toBe(1);
    expect(view?.completedCount).toBe(0);
    expect(view?.percent).toBe(0);
  });

  it("spans each phase's own records and ages only the phase the card stands in", () => {
    const view = project(RUFU_780_ROWS);
    // The review phase wrote verdict rows at 12:28:05 and 13:15:04: a 47-minute record span.
    expect(point(view!, "review")?.recordSpanMs).toBe(47 * MINUTE - 1_000);
    // `clean-room` and `deps-sync` each wrote three rows; their spans are their own first-to-last.
    expect(point(view!, "clean-room")?.recordSpanMs).toBe(6 * HOUR + 37 * MINUTE + 29_000);
    expect(point(view!, "deps-sync")?.recordSpanMs).toBe(6 * HOUR + 34 * MINUTE + 50_000);
    // A single-row phase has a zero span, which is "its length is not visible", never "it was instant".
    expect(point(view!, "landed")?.recordSpanMs).toBe(0);
    expect(point(view!, "landed")?.rowCount).toBe(1);
    // Only the current phase ages; every other point keeps its frozen span.
    const live = project(RUFU_780_ROWS, Date.parse("2026-12-05T17:25:03.000Z"));
    expect(point(live!, "landed")?.inFlightMs).toBe(15 * MINUTE);
    expect(point(live!, "review")?.inFlightMs).toBeNull();
    expect(point(live!, "landed")?.running).toBe(true);
    expect(point(view!, "landed")?.endedAt).toBeNull();
    expect(point(view!, "clean-room")?.finished).toBe(true);
    // An open phase is not aged by a later reader that froze the clock elsewhere.
    expect(point(view!, "landed")?.inFlightMs).toBe(89 * MINUTE + 57_000);
  });

  it("keeps a phase span far smaller than the pass it sits inside", () => {
    const view = project(RUFU_780_ROWS);
    const passSpanMs = Date.parse("2026-12-05T17:10:03.000Z") - Date.parse("2026-12-05T10:30:33.000Z");
    const reviewMs = point(view!, "review")?.recordSpanMs ?? 0;
    // 400 min of pass, 47 min of review record span: the operator's measured 12 %, and the reason a
    // phase duration may never be printed as "worked for".
    expect(passSpanMs).toBe(400 * MINUTE - 30_000);
    expect(reviewMs / passSpanMs).toBeLessThan(0.13);
    // `deps-sync` is the sharper case: three rows over 6h35m of spans it did not spend.
    expect((point(view!, "deps-sync")?.recordSpanMs ?? 0) / passSpanMs).toBeLessThan(0.99);
  });

  it("admits the front of the pass may be trimmed instead of presenting a cut record as complete", () => {
    // RUFU-780 has no `mergeQueue:enqueue` row — 412 of this board's 560 merged cards have none.
    expect(project(RUFU_780_ROWS)?.windowTrimmed).toBe(true);
    const anchored = project([
      row("mergeQueue:enqueue", "2026-12-05T10:00:00.000Z", { enqueuedAt: "2026-12-05T10:00:00.000Z" }, "database"),
      ...RUFU_780_ROWS,
    ]);
    expect(anchored?.windowTrimmed).toBe(false);
  });
});

describe("merge phase repeat marker — a row count is not a repeat count", () => {
  /*
  RUFU-1104's real sequence: five clean-room builds, three tip-advance rebuilds, and eleven cleanup
  rows written by four teardowns (each teardown is `git-remove`, `fs-rm`, `git-prune`). A marker built
  from `rowCount` would announce ×11 discards on a card that bounced three times.
  */
  const RUFU_1104_ROWS: RunAuditEvent[] = [
    row("merge:ai-clean-room", "2026-12-02T07:20:50.000Z", { tipSha: "061452aa08" }, "git"),
    row("merge:ai-deps-sync", "2026-12-02T07:23:06.000Z", { tipSha: "061452aa08" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T09:46:05.000Z", { phase: "pre-merge-prune" }),
    row("merge:ai-clean-room", "2026-12-02T09:46:47.000Z", { tipSha: "70f2e6895a" }),
    row("merge:ai-deps-sync", "2026-12-02T09:47:42.000Z", { tipSha: "70f2e6895a" }),
    row("merge:ai-tip-advance-rebuild", "2026-12-02T10:01:43.000Z", { rebuildCount: 1, reason: "tip-advanced", priorTipSha: "70f2e6895a", liveTipSha: "9621c7fb64" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T10:02:16.000Z", { phase: "git-remove" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T10:02:16.000Z", { phase: "fs-rm" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T10:02:16.000Z", { phase: "git-prune" }),
    row("merge:ai-clean-room", "2026-12-02T10:02:32.000Z", { tipSha: "9621c7fb64" }),
    row("merge:ai-deps-sync", "2026-12-02T10:03:59.000Z", { tipSha: "9621c7fb64" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T12:34:46.000Z", { phase: "pre-merge-prune" }),
    row("merge:ai-clean-room", "2026-12-02T12:35:48.000Z", { tipSha: "47046468d7" }),
    row("merge:ai-deps-sync", "2026-12-02T12:37:40.000Z", { tipSha: "47046468d7" }),
    row("merge:ai-tip-advance-rebuild", "2026-12-02T12:39:50.000Z", { rebuildCount: 2, reason: "tip-advanced", priorTipSha: "47046468d7", liveTipSha: "dcd86ca5e5" }),
    row("merge:ai-review-verdict", "2026-12-02T13:12:30.000Z", { verdict: "approve", squashSha: "1111aaaa" }),
    row("merge:ai-tip-advance-rebuild", "2026-12-02T13:17:34.000Z", { rebuildCount: 3, reason: "tip-advanced", priorTipSha: "dcd86ca5e5", liveTipSha: "2222bbbb" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T13:19:36.000Z", { phase: "git-remove" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T13:19:37.000Z", { phase: "fs-rm" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T13:19:38.000Z", { phase: "git-prune" }),
    row("merge:ai-clean-room", "2026-12-02T13:20:02.000Z", { tipSha: "dcd86ca5e5" }),
    row("merge:ai-deps-sync", "2026-12-02T13:21:19.000Z", { tipSha: "dcd86ca5e5" }),
    row("merge:ai-review-verdict", "2026-12-02T14:06:29.000Z", { verdict: "approve", squashSha: "3333cccc" }),
    row("merge:ai-local-sync", "2026-12-02T14:08:19.000Z", { outcome: "refreshed-worktree" }),
    row("merge:integration-ref-advance", "2026-12-02T14:08:19.000Z", { fromSha: "2222bbbb", toSha: "3333cccc" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T14:08:55.000Z", { phase: "git-remove" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T14:08:55.000Z", { phase: "fs-rm" }),
    row("merge:ai-worktree-cleanup", "2026-12-02T14:08:55.000Z", { phase: "git-prune" }),
    row("merge:ai-landed", "2026-12-02T14:10:20.000Z", { landedSha: "3333cccc" }),
  ];
  const AFTER_1104 = Date.parse("2026-12-02T15:00:00.000Z");

  it("marks a phase by the discards inside its window, never by its row count", () => {
    const view = project(RUFU_1104_ROWS, AFTER_1104, "RUFU-1104");
    const cleanup = point(view!, "cleanup");
    // Eleven rows, four teardowns, three rebuilds fell inside the cleanup window.
    expect(cleanup?.rowCount).toBe(11);
    expect(cleanup?.repeatCount).toBe(3);
    expect(cleanup?.runs).toBe(4);
    expect(point(view!, "clean-room")?.rowCount).toBe(5);
    expect(point(view!, "clean-room")?.repeatCount).toBe(3);
    // The rebuild account itself is unchanged and stays the headline loss number.
    expect(view?.rebuildCount).toBe(3);
  });

  it("marks review as repeated once, on the one bounce that fell between its two verdicts", () => {
    const view = project(RUFU_1104_ROWS, AFTER_1104, "RUFU-1104");
    const review = point(view!, "review");
    expect(review?.rowCount).toBe(2);
    expect(review?.repeatCount).toBe(1);
    // Landing never bounced: it has one row and no rebuild inside it.
    expect(point(view!, "landed")?.repeatCount).toBe(0);
  });

  it("ages a re-run phase from the return that restarted it, not from its first row", () => {
    // The card bounced back into `clean-room`: the phase's records run 13:30 -> 13:55, but the run it
    // is standing in began at the 13:50 return. Ageing it from 13:30 would bill 60 minutes to work the
    // bounce threw away, and the exposure figure would be a phantom hour of at-risk time.
    const bouncedBack = project([
      row("merge:ai-clean-room", "2026-12-04T13:30:00.000Z", { tipSha: "aaaabbbb" }),
      row("merge:ai-review-verdict", "2026-12-04T13:40:00.000Z", { verdict: "approve", squashSha: "cand1" }),
      row("merge:ai-tip-advance-rebuild", "2026-12-04T13:50:00.000Z", { rebuildCount: 1, reason: "tip-advanced", priorTipSha: "aaaabbbb", liveTipSha: "bbbbcccc" }),
      row("merge:ai-clean-room", "2026-12-04T13:55:00.000Z", { tipSha: "bbbbcccc" }),
    ], Date.parse("2026-12-04T14:30:00.000Z"));
    const cleanRoom = point(bouncedBack!, "clean-room");
    expect(cleanRoom?.recordSpanMs).toBe(25 * MINUTE);
    expect(cleanRoom?.repeatCount).toBe(1);
    expect(cleanRoom?.runStartedAt).toBe("2026-12-04T13:50:00.000Z");
    expect(cleanRoom?.inFlightMs).toBe(40 * MINUTE);
    // Exposure follows the same restart, so the loss statement is 40 minutes and not 60.
    expect(bouncedBack?.sensitivity).toMatchObject({ kind: "exposed", phaseId: "clean-room", exposureMs: 40 * MINUTE });
    if (bouncedBack?.sensitivity.kind !== "exposed") return;
    expect(formatExpectedTipMoves(bouncedBack.sensitivity.expectedMovesAtMedian)).toBe("0.7");
  });

  it("does not credit a bounce that happened after the phase's last row", () => {
    // Review approved 13:46, tip moved 13:55: the review has NOT run again yet, so it is not a repeat.
    const view = project([
      row("merge:ai-clean-room", "2026-12-04T13:30:00.000Z", { tipSha: "aaaabbbb" }),
      row("merge:ai-review-verdict", "2026-12-04T13:46:00.000Z", { verdict: "approve", squashSha: "cand1" }),
      row("merge:ai-tip-advance-rebuild", "2026-12-04T13:55:00.000Z", { rebuildCount: 3, reason: "tip-advanced", priorTipSha: "eeeeffff", liveTipSha: "ffff0000" }),
    ], Date.parse("2026-12-04T14:00:00.000Z"), "RUFU-1104");
    expect(point(view!, "review")?.repeatCount).toBe(0);
    expect(view?.tipMovedAfterReview).toBe(true);
    expect(view?.rebuildCount).toBe(1);
  });
});

describe("tip sensitivity — arithmetic on a named cadence, or nothing", () => {
  const REVIEW_OPEN_ROWS: RunAuditEvent[] = [
    row("merge:ai-clean-room", "2026-12-04T13:30:00.000Z", { tipSha: "aaaabbbb" }),
    row("merge:ai-review-verdict", "2026-12-04T14:00:00.000Z", { verdict: "approve", squashSha: "cand1" }),
  ];
  const NOW = Date.parse("2026-12-04T14:47:00.000Z");

  it("converts the open review window into expected moves at the measured cadence", () => {
    const sensitivity = project(REVIEW_OPEN_ROWS, NOW)?.sensitivity;
    expect(sensitivity?.kind).toBe("exposed");
    if (sensitivity?.kind !== "exposed") return;
    expect(sensitivity.phaseId).toBe("review");
    expect(sensitivity.exposureMs).toBe(47 * MINUTE);
    // The operator's own worked example: a 47-minute window at this cadence expects ~0.8 moves.
    expect(formatExpectedTipMoves(sensitivity.expectedMovesAtMedian)).toBe("0.8");
    // The fast quartile is the burst that actually discards work, and it is a bigger number.
    expect(sensitivity.expectedMovesAtFastQuartile).toBeGreaterThan(sensitivity.expectedMovesAtMedian);
    expect(MAIN_TIP_CADENCE.medianGapMs).toBeGreaterThan(MAIN_TIP_CADENCE.fastQuartileGapMs);
  });

  it("says a 90-minute window expects ~1.6 moves", () => {
    const sensitivity = project(REVIEW_OPEN_ROWS, Date.parse("2026-12-04T15:30:00.000Z"))?.sensitivity;
    if (sensitivity?.kind !== "exposed") throw new Error("expected an exposed review window");
    expect(formatExpectedTipMoves(sensitivity.expectedMovesAtMedian)).toBe("1.6");
  });

  it("settles to zero for a landed card, which is arithmetic and not a forecast", () => {
    const sensitivity = project(RUFU_780_ROWS)?.sensitivity;
    expect(sensitivity?.kind).toBe("settled");
    if (sensitivity?.kind !== "settled") return;
    expect(sensitivity.expectedMovesAtMedian).toBe(0);
  });

  it("shows no number when the card stands in a phase a tip move cannot destroy", () => {
    // The newest write is the rebuild itself: nothing is in flight to discard, and the drift badge is
    // what says so. `cleanup`, `local-sync`, `ref-advance` and `landed` are the other arms.
    const rebuilding = project([
      row("merge:ai-clean-room", "2026-12-04T13:30:00.000Z", { tipSha: "aaaabbbb" }),
      row("merge:ai-review-verdict", "2026-12-04T13:40:00.000Z", { verdict: "approve", squashSha: "cand1" }),
      row("merge:ai-tip-advance-rebuild", "2026-12-04T13:55:00.000Z", { rebuildCount: 1, reason: "tip-advanced", priorTipSha: "aaaabbbb", liveTipSha: "bbbbcccc" }),
    ], Date.parse("2026-12-04T14:20:00.000Z"));
    expect(rebuilding?.currentPhase?.phaseId).toBe("tip-rebuild");
    expect(rebuilding?.sensitivity).toEqual({ kind: "not-measurable", reason: "no-exposed-phase" });

    const cleaningUp = project([
      row("merge:ai-clean-room", "2026-12-04T13:30:00.000Z", { tipSha: "aaaabbbb" }),
      row("merge:integration-ref-advance", "2026-12-04T13:35:00.000Z", { fromSha: "aaaa", toSha: "bbbb" }),
      row("merge:ai-worktree-cleanup", "2026-12-04T13:40:00.000Z", { phase: "git-remove" }),
    ], Date.parse("2026-12-04T14:00:00.000Z"));
    expect(cleaningUp?.currentPhase?.phaseId).toBe("cleanup");
    expect(cleaningUp?.sensitivity).toEqual({ kind: "not-measurable", reason: "no-exposed-phase" });
  });

  it("builds no points when the store could not be read, so no number is invented", () => {
    // The unreadable sentence belongs to `MergeProgressPanel` and the lane strip's head line; this
    // projection must not answer "cannot read" with zero phases, which is a different claim.
    const view = projectMergePhaseProgress(
      { ...projectTaskMergeProgress(RUFU_780_ROWS, { taskId: "RUFU-780" }), availability: "audit-store-unavailable" },
      AFTER_PASS,
    );
    expect(view).toBeNull();
  });
});

describe("nothing to show", () => {
  it("renders no view for a card with no merge rows and no discards", () => {
    expect(project([])).toBeNull();
  });

  it("renders no view when nothing was read at all", () => {
    expect(projectMergePhaseProgress(null, AFTER_PASS)).toBeNull();
  });
});
