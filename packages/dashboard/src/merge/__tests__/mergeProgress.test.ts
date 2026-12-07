// @vitest-environment node
/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
The reported symptom this projection removes is "a card in the review lane shows nothing about its
merge". These cases pin the reading the UI is built on, using the measured RUFU-1104 row family — two
`merge:ai-tip-advance-rebuild` rows at 12:39 and 13:18, i.e. two discarded review passes inside one
pass — rather than a hand-checked screenshot.

Two fixtures, because the card was measured in two different states: mid-merge (the tip had moved and
review had to be rebuilt twice) and landed. A single fixture cannot assert both `endedAt: null` for the
running phase and a complete finished ordering.
*/
import { describe, expect, it, vi } from "vitest";
import type { RunAuditEvent } from "@fusion/core";
import { projectTaskMergeProgress, readTaskMergeProgress } from "../mergeProgress.js";

/** `queryRunAuditEvents` answers `ORDER BY timestamp DESC`, so fixtures are authored newest-first. */
function row(
  overrides: Partial<RunAuditEvent> & { mutationType: RunAuditEvent["mutationType"]; timestamp: string },
): RunAuditEvent {
  return {
    id: `row-${Math.random().toString(36).slice(2)}`,
    taskId: "RUFU-1104",
    agentId: "merger",
    runId: "merge-RUFU-1104",
    domain: "git",
    target: "main",
    metadata: {},
    ...overrides,
  };
}

/**
 * RUFU-1104 as observed: review approved at 12:30, the tip advanced at 12:39 (rebuild 2), review
 * approved again at 12:50, the tip advanced again at 13:18 (rebuild 3). Nothing newer than 13:18, so
 * the card is standing in review against a tip it never ran against.
 */
const MID_MERGE_ROWS: RunAuditEvent[] = [
  row({
    mutationType: "merge:ai-tip-advance-rebuild",
    timestamp: "2026-12-04T13:18:00.000Z",
    metadata: { taskId: "RUFU-1104", priorTipSha: "1111aaaa", liveTipSha: "2222bbbb", rebuildCount: 3, reason: "tip-advanced", outcome: "episode-carried" },
  }),
  row({
    mutationType: "merge:ai-review-verdict",
    timestamp: "2026-12-04T12:50:00.000Z",
    metadata: { taskId: "RUFU-1104", verdict: "APPROVE", squashSha: "candidate-on-1111aaaa" },
  }),
  row({
    mutationType: "merge:ai-tip-advance-rebuild",
    timestamp: "2026-12-04T12:39:00.000Z",
    metadata: { taskId: "RUFU-1104", priorTipSha: "9999cccc", liveTipSha: "1111aaaa", rebuildCount: 2, reason: "tip-advanced", outcome: "episode-carried" },
  }),
  row({
    mutationType: "merge:ai-review-verdict",
    timestamp: "2026-12-04T12:30:00.000Z",
    metadata: { taskId: "RUFU-1104", verdict: "APPROVE", squashSha: "candidate-on-9999cccc" },
  }),
  row({ mutationType: "merge:ai-local-sync", timestamp: "2026-12-04T12:20:00.000Z", metadata: { taskId: "RUFU-1104", outcome: "synced" } }),
  row({ mutationType: "merge:ai-deps-sync", timestamp: "2026-12-04T12:15:00.000Z", metadata: { taskId: "RUFU-1104", outcome: "installed" } }),
  row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T12:10:00.000Z", metadata: { taskId: "RUFU-1104", tipSha: "9999cccc", mergeRoot: "/tmp/x" } }),
  row({
    mutationType: "mergeQueue:enqueue",
    timestamp: "2026-12-04T12:00:00.000Z",
    domain: "database",
    metadata: { taskId: "RUFU-1104", enqueuedAt: "2026-12-04T12:00:00.000Z" },
  }),
];

/** The same card after it finished: the phases that follow review, in landing order. */
const LANDED_ROWS: RunAuditEvent[] = [
  row({ mutationType: "merge:ai-worktree-cleanup", timestamp: "2026-12-04T13:30:00.000Z", metadata: { taskId: "RUFU-1104", phase: "fs-rm", success: true } }),
  row({ mutationType: "merge:ai-landed", timestamp: "2026-12-04T13:25:00.000Z", metadata: { taskId: "RUFU-1104", landedSha: "cafe1234abcd", empty: false } }),
  row({ mutationType: "merge:integration-ref-advance", timestamp: "2026-12-04T13:20:00.000Z", metadata: { taskId: "RUFU-1104", integrationBranch: "main", toSha: "deadbeef1111" } }),
  ...MID_MERGE_ROWS,
];

describe("projectTaskMergeProgress", () => {
  it("orders phases ascending from DESC rows and leaves the running phase open", () => {
    const projected = projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" });

    expect(projected.phases.map((phase) => phase.phaseId)).toEqual([
      "queued",
      "clean-room",
      "deps-sync",
      "local-sync",
      "review",
      "tip-rebuild",
    ]);
    expect(projected.currentPhaseId).toBe("tip-rebuild");
    expect(projected.phases.find((phase) => phase.phaseId === "queued")?.endedAt).toBe("2026-12-04T12:10:00.000Z");
    expect(projected.phases.find((phase) => phase.phaseId === "deps-sync")?.endedAt).toBe("2026-12-04T12:20:00.000Z");
    // Both verdicts are ONE review phase spanning 12:30 -> 12:50.
    expect(projected.phases.find((phase) => phase.phaseId === "review")).toMatchObject({
      firstAt: "2026-12-04T12:30:00.000Z",
      lastAt: "2026-12-04T12:50:00.000Z",
      rowCount: 2,
      // The review is what is still owed: nothing after it started, so it ages live.
      endedAt: null,
    });
    expect(projected.landed).toBeNull();
  });

  it("closes review at the first real phase that follows it, once the card lands", () => {
    const projected = projectTaskMergeProgress(LANDED_ROWS, { taskId: "RUFU-1104" });
    expect(projected.phases.map((phase) => phase.phaseId)).toEqual([
      "queued",
      "clean-room",
      "deps-sync",
      "local-sync",
      "review",
      "tip-rebuild",
      "ref-advance",
      "landed",
      "cleanup",
    ]);
    expect(projected.phases.find((phase) => phase.phaseId === "review")?.endedAt).toBe("2026-12-04T13:20:00.000Z");
    expect(projected.phases.find((phase) => phase.phaseId === "landed")?.endedAt).toBeNull();
    expect(projected.currentPhaseId).toBe("cleanup");
    expect(projected.landed).toEqual({ at: "2026-12-04T13:25:00.000Z", landedSha: "cafe1234abcd" });
  });

  it("does not let tip-rebuild or cleanup end a phase", () => {
    const projected = projectTaskMergeProgress([
      row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T10:00:00.000Z", metadata: { tipSha: "aaa" } }),
      row({ mutationType: "merge:ai-review-verdict", timestamp: "2026-12-04T10:10:00.000Z", metadata: { squashSha: "bbb" } }),
      row({ mutationType: "merge:ai-tip-advance-rebuild", timestamp: "2026-12-04T10:20:00.000Z", metadata: { priorTipSha: "aaa", liveTipSha: "ccc", rebuildCount: 1 } }),
    ]);
    // A rebuild carried the episode forward; review is still the open phase, not "ended at 10:20".
    expect(projected.phases.find((phase) => phase.phaseId === "review")?.endedAt).toBeNull();
    expect(projected.currentPhaseId).toBe("tip-rebuild");
  });

  it("reports two discarded review passes for the RUFU-1104 row pair, with both tips", () => {
    const projected = projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" });
    expect(projected.rebuilds.count).toBe(2);
    expect(projected.rebuilds.entries).toEqual([
      { at: "2026-12-04T12:39:00.000Z", priorTipSha: "9999cccc", liveTipSha: "1111aaaa", rebuildCount: 2, reason: "tip-advanced", outcome: "episode-carried" },
      { at: "2026-12-04T13:18:00.000Z", priorTipSha: "1111aaaa", liveTipSha: "2222bbbb", rebuildCount: 3, reason: "tip-advanced", outcome: "episode-carried" },
    ]);
  });

  it("says the review ran against a tip that has since moved", () => {
    const projected = projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" });
    expect(projected.tip).toEqual({
      basis: "verdict-and-tip-advance-row",
      reviewRanAgainstSha: "9999cccc",
      reviewedCandidateSha: "candidate-on-1111aaaa",
      priorTipSha: "1111aaaa",
      liveTipSha: "2222bbbb",
      tipMovedAfterReview: true,
    });
  });

  it("keeps tipMovedAfterReview false when every rebuild predates the newest verdict", () => {
    const projected = projectTaskMergeProgress([
      row({ mutationType: "merge:ai-tip-advance-rebuild", timestamp: "2026-12-04T10:00:00.000Z", metadata: { priorTipSha: "a", liveTipSha: "b" } }),
      row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T10:05:00.000Z", metadata: { tipSha: "b" } }),
      row({ mutationType: "merge:ai-review-verdict", timestamp: "2026-12-04T10:10:00.000Z", metadata: { squashSha: "candidate-sha" } }),
    ]);
    expect(projected.tip.tipMovedAfterReview).toBe(false);
    expect(projected.tip.basis).toBe("verdict-and-tip-advance-row");
  });

  it("declares no-verdict-row instead of guessing when no verdict row exists", () => {
    const projected = projectTaskMergeProgress([
      row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-04T10:00:00.000Z", metadata: { tipSha: "ran-against-me" } }),
      row({ mutationType: "merge:ai-tip-advance-rebuild", timestamp: "2026-12-04T10:30:00.000Z", metadata: { priorTipSha: "ran-against-me", liveTipSha: "live-tip-now" } }),
    ]);
    expect(projected.tip.tipMovedAfterReview).toBe(false);
    expect(projected.tip.basis).toBe("no-verdict-row");
    expect(projected.tip.reviewedCandidateSha).toBeNull();
  });

  /*
  FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
  The value `no-merge-rows` used to cover two states, and the card face could not tell them apart. A pass
  that wrote a clean-room row and never reached a verdict is NOT an empty read — it recorded the tip it
  built the candidate on — so it now answers with its own name.
  */
  it("names a pass that wrote phase rows but never reached a verdict by what it actually read", () => {
    const projected = projectTaskMergeProgress(
      [row({ mutationType: "merge:ai-clean-room", timestamp: "2026-12-06T23:52:23.995Z", metadata: { tipSha: "14bb8f6946e6581d" } })],
      { taskId: "RUFU-1380" },
    );
    expect(projected.tip.basis).toBe("phase-rows-only");
    expect(projected.phases.map((phase) => phase.phaseId)).toEqual(["clean-room"]);
    expect(projected.tip.reviewRanAgainstSha).toBe("14bb8f6946e6581d");
    expect(projected.tip.liveTipSha).toBeNull();
  });

  it("reserves the empty answer for a card that wrote no phase-bearing row", () => {
    expect(projectTaskMergeProgress([], { taskId: "RUFU-1380" }).tip.basis).toBe("no-merge-rows");
    const nonMergeRow = row({ mutationType: "task:log", timestamp: "2026-12-06T23:52:23.995Z", metadata: { message: "x" } });
    expect(projectTaskMergeProgress([nonMergeRow], { taskId: "RUFU-1380" }).tip.basis).toBe("no-merge-rows");
  });

  it("answers null for a tip it never saw, for an older pass with no clean-room row", () => {
    const projected = projectTaskMergeProgress([
      row({ mutationType: "merge:ai-review-verdict", timestamp: "2026-12-04T10:10:00.000Z", metadata: { squashSha: "candidate-sha" } }),
    ]);
    expect(projected.tip.reviewRanAgainstSha).toBeNull();
    expect(projected.tip.priorTipSha).toBeNull();
    expect(projected.tip.liveTipSha).toBeNull();
    expect(projected.tip.basis).toBe("no-tip-advance-row");
  });

  it("reports a review invalidation as its own category, not a phase", () => {
    const projected = projectTaskMergeProgress([
      row({
        mutationType: "task:merge-stale-content-review-rerouted",
        timestamp: "2026-12-04T11:00:00.000Z",
        domain: "database",
        metadata: { taskId: "RUFU-1104", nodeId: "review-node", workflowStepId: "code-review", reason: "stale-content" },
      }),
    ]);
    expect(projected.reviewInvalidations).toEqual([
      { at: "2026-12-04T11:00:00.000Z", reason: "stale-content", workflowStepId: "code-review", nodeId: "review-node" },
    ]);
    expect(projected.phases).toHaveLength(0);
  });

  it("never renders the post-merge evidence contract as a per-card phase", () => {
    const projected = projectTaskMergeProgress([
      row({
        mutationType: "merge:post-merge-evidence-contract",
        timestamp: "2026-12-04T10:00:00.000Z",
        taskId: undefined,
        metadata: { provider: "github", reason: "no-remote" },
      }),
    ]);
    expect(projected.phases).toEqual([]);
  });

  it("falls back to a trimmed window when the enqueue row is gone", () => {
    const anchored = projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104" });
    expect(anchored.windowBasis).toBe("enqueue-row");
    expect(anchored.windowStartedAt).toBe("2026-12-04T12:00:00.000Z");

    const unanchored = projectTaskMergeProgress(
      MID_MERGE_ROWS.filter((r) => r.mutationType !== "mergeQueue:enqueue"),
      { taskId: "RUFU-1104" },
    );
    expect(unanchored.windowBasis).toBe("row-limit");
    expect(unanchored.windowStartedAt).toBeNull();
    // Still renders what it saw — a trimmed front is not an empty merge.
    expect(unanchored.phases.length).toBeGreaterThan(0);
  });

  it("says the window was trimmed when the phase read came back a full page", () => {
    const projected = projectTaskMergeProgress(MID_MERGE_ROWS, { taskId: "RUFU-1104", phaseRowsTruncated: true });
    expect(projected.windowBasis).toBe("row-limit");
    // The anchor itself survives; only the guarantee that nothing older was cut is lost.
    expect(projected.windowStartedAt).toBe("2026-12-04T12:00:00.000Z");
  });

  it("reports no merge activity as no phases, never a zero-minute phase", () => {
    const projected = projectTaskMergeProgress([], { taskId: "RUFU-1104" });
    // "Has not merged" is NOT "could not read": the panel renders nothing, not a failure notice.
    expect(projected.availability).toBe("available");
    expect(projected.phases).toEqual([]);
    expect(projected.currentPhaseId).toBeNull();
    expect(projected.taskId).toBe("RUFU-1104");
  });
});

describe("readTaskMergeProgress", () => {
  function midMergeStore() {
    return vi.fn(async (filter: { mutationType?: string }) => {
      if (filter.mutationType === "mergeQueue:enqueue") {
        return MID_MERGE_ROWS.filter((r) => r.mutationType === "mergeQueue:enqueue");
      }
      if (filter.mutationType === "task:merge-stale-content-review-rerouted") return [];
      return MID_MERGE_ROWS.filter(
        (r) => r.mutationType !== "mergeQueue:enqueue" && r.mutationType !== "task:merge-stale-content-review-rerouted",
      );
    });
  }

  it("reads exactly three times and projects the RUFU-1104 symptom", async () => {
    const getRunAuditEventsAsync = midMergeStore();
    const projected = await readTaskMergeProgress({ getRunAuditEventsAsync }, "RUFU-1104");

    expect(getRunAuditEventsAsync).toHaveBeenCalledTimes(3);
    expect(projected.rebuilds.count).toBe(2);
    expect(projected.tip.tipMovedAfterReview).toBe(true);
    expect(projected.phases.find((phase) => phase.phaseId === "review")?.endedAt).toBeNull();
    // The window was anchored, so the phase read carried startTime.
    expect(getRunAuditEventsAsync.mock.calls[1]?.[0]).toMatchObject({
      taskId: "RUFU-1104",
      domain: "git",
      startTime: "2026-12-04T12:00:00.000Z",
    });
  });

  it("drops the window anchor when no enqueue row came back", async () => {
    const getRunAuditEventsAsync = vi.fn(async (filter: { mutationType?: string }) => {
      if (filter.mutationType === "mergeQueue:enqueue") return [];
      if (filter.mutationType === "task:merge-stale-content-review-rerouted") return [];
      return MID_MERGE_ROWS.filter((r) => r.mutationType === "merge:ai-clean-room");
    });
    const projected = await readTaskMergeProgress({ getRunAuditEventsAsync }, "RUFU-1104");
    expect(getRunAuditEventsAsync.mock.calls[1]?.[0]).not.toHaveProperty("startTime");
    expect(projected.windowBasis).toBe("row-limit");
  });

  it("answers a card that has not merged at all with available-and-empty, not a read failure", async () => {
    const getRunAuditEventsAsync = vi.fn(async () => []);
    const projected = await readTaskMergeProgress({ getRunAuditEventsAsync }, "RUFU-1104");
    expect(projected.availability).toBe("available");
    expect(projected.phases).toEqual([]);
    expect(projected.rebuilds.count).toBe(0);
  });

  it("reports audit-store-unavailable when the store throws, without losing the card", async () => {
    const getRunAuditEventsAsync = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const projected = await readTaskMergeProgress({ getRunAuditEventsAsync }, "RUFU-1104");
    expect(projected.availability).toBe("audit-store-unavailable");
    expect(projected.phases).toEqual([]);
    expect(projected.taskId).toBe("RUFU-1104");
  });

  it("reports audit-store-unavailable when the store has no async audit reader", async () => {
    const projected = await readTaskMergeProgress({}, "RUFU-1104");
    expect(projected.availability).toBe("audit-store-unavailable");
    expect(projected.taskId).toBe("RUFU-1104");
  });
});
