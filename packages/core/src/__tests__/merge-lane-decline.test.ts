/*
FNXC:MergeLaneDecline 2026-11-24-20:29 (RUFU-604):
The decline record is the thing that makes a refusal survive contact with a green, so these tests are the
card's own measurements written as assertions.

The pair being reproduced: RUFU-558's merge lane refused `pre-merge approval recorded against different
content` at 2026-11-21T23:48:08Z and its review work item closed `succeeded` at 23:48:12; RUFU-760 refused at
00:00:45 and went green at 00:00:49. Six greens, zero reviewer sessions recorded, every following merge item
`failed`. A refusal that exists only as a log line cannot contradict any of that, because by the time anyone
reads the card the green has already overwritten the silence.

The split between `stale-content` and `history-diverged` is also pinned here, from the two victims' real
topologies: RUFU-558's reviewed `9d51254ead` IS an ancestor of tip `df1f59956a`, RUFU-760's `5e173f47ba` is
NOT an ancestor of `0034d0cb97`. Same refusal, different remedy, so different code - and the code, never the
sentence, is what a surface and a query read.
*/
import { describe, expect, it } from "vitest";
import {
  MERGE_LANE_DECLINE_METADATA_KEY,
  clearedMergeLaneDeclinePatch,
  declineContradictsRecordedGreen,
  declineFromGateRelease,
  evaluateGateRelease,
  mergeLaneDeclineEpisodeId,
  mergeLaneDeclineLabelKey,
  mergeLaneDeclineRemedy,
  mergeLaneDeclineState,
  readMergeLaneDecline,
  staleContentApprovalBlockerFor,
  withMergeLaneDecline,
  type GateReleaseDecision,
  type MergeLaneDecline,
} from "../index.js";

const row = {
  workflowStepId: "code-review",
  startedAt: "2026-11-21T23:40:00.000Z",
  status: "passed",
  verdict: "APPROVE",
};

function subject(over: Record<string, unknown> = {}) {
  return {
    id: "RUFU-558",
    workflowStepResults: [row],
    ...over,
  } as never;
}

function decision(reasonCode: GateReleaseDecision["reasonCode"], releases = false): GateReleaseDecision {
  return { workflowStepId: "code-review", releases, state: releases ? "approved" : "stale-content", reasonCode };
}

const declineFor = (reasonCode: GateReleaseDecision["reasonCode"], taskId = "RUFU-558") =>
  declineFromGateRelease(decision(reasonCode), {
    taskId,
    at: "2026-11-21T23:48:08.000Z",
    row: { startedAt: row.startedAt, status: row.status },
    topology: "singular",
    lastVerdict: "APPROVE",
  });

describe("RUFU-604 - a refusal becomes a record with a reason code", () => {
  it("records the git shape the refusal was about", () => {
    // One door sentence, two topologies, two remedies.
    expect(declineFor("content-mismatch-tip-advanced")?.code).toBe("stale-content");
    expect(declineFor("content-mismatch-history-diverged")?.code).toBe("history-diverged");
    // An approval with no content identity is its own class: nothing was ever proven about it.
    expect(declineFor("content-unprovable")?.code).toBe("unprovable-content");
    expect(declineFor("row-not-approved")?.code).toBe("gate-not-approved");
  });

  it("names the gate, the row, the instant, and the last verdict it is refusing", () => {
    const decline = declineFor("content-mismatch-tip-advanced")!;
    expect(decline.gate).toBe("code-review");
    expect(decline.row).toEqual({ startedAt: row.startedAt, status: "passed" });
    expect(decline.at).toBe("2026-11-21T23:48:08.000Z");
    expect(decline.lastVerdict).toBe("APPROVE");
    expect(decline.topology).toBe("singular");
  });

  it("refuses to record a decline for a release", () => {
    // Writing a decline beside a release would manufacture the disagreement this record exists to detect.
    expect(declineFromGateRelease(decision("evidence-and-content", true), { taskId: "RUFU-558", at: "now" })).toBeUndefined();
  });

  it("keeps the episode stable while the refusal stands", () => {
    const first = declineFor("content-mismatch-tip-advanced")!;
    const later = declineFromGateRelease(decision("content-mismatch-tip-advanced"), {
      taskId: "RUFU-558",
      // A later clock must not start a new episode: a bound whose key moves every cycle is not a bound.
      at: "2026-11-22T09:00:00.000Z",
      row: { startedAt: row.startedAt, status: row.status },
    })!;
    expect(later.episodeId).toBe(first.episodeId);
    expect(mergeLaneDeclineEpisodeId({ taskId: "RUFU-558", code: "stale-content", gate: "code-review", rowStartedAt: row.startedAt }))
      .toBe(first.episodeId);
    // A newly authored row IS a new episode: the refusal was about the old one.
    expect(later.episodeId).not.toBe(mergeLaneDeclineEpisodeId({
      taskId: "RUFU-558", code: "stale-content", gate: "code-review", rowStartedAt: "2026-11-22T07:15:54.000Z",
    }));
  });

  it("is idempotent for the same episode and rewrites only when the refusal changed", () => {
    const decline = declineFor("content-mismatch-tip-advanced")!;
    const card = subject({ sourceMetadata: { [MERGE_LANE_DECLINE_METADATA_KEY]: decline } });
    expect(withMergeLaneDecline(card as never, decline)).toBeUndefined();
    const moved = declineFor("content-mismatch-history-diverged")!;
    const patch = withMergeLaneDecline(card as never, moved);
    expect(patch?.sourceMetadataPatch[MERGE_LANE_DECLINE_METADATA_KEY]).toMatchObject({ code: "history-diverged" });
  });

  it("writes a key-level patch that cannot disturb sibling episodes", () => {
    const patch = withMergeLaneDecline(subject() as never, declineFor("stale-content" as never) ?? declineFor("content-mismatch-tip-advanced")!);
    expect(Object.keys(patch!.sourceMetadataPatch)).toEqual([MERGE_LANE_DECLINE_METADATA_KEY]);
  });
});

describe("RUFU-604 - the record is a current state, not a transcript", () => {
  const decline = declineFor("content-mismatch-tip-advanced")!;
  const declined = subject({ sourceMetadata: { [MERGE_LANE_DECLINE_METADATA_KEY]: decline } });

  it("stays open while the gate still carries the refused row", () => {
    expect(mergeLaneDeclineState(declined as never)).toMatchObject({ open: true });
    expect(readMergeLaneDecline(declined as never)?.code).toBe("stale-content");
  });

  it("closes the moment a reviewer actually authors a row", () => {
    const reReviewed = subject({
      sourceMetadata: { [MERGE_LANE_DECLINE_METADATA_KEY]: decline },
      workflowStepResults: [{ ...row, startedAt: "2026-11-22T07:15:54.000Z", status: "in-progress" }],
    });
    expect(mergeLaneDeclineState(reReviewed as never)?.open).toBe(false);
  });

  it("reads a card that went green by another route as the refusal of that green", () => {
    // The measured shape: refused at 23:48:08, `succeeded` at 23:48:12, same row, no session.
    const greenOverRefusal = subject({
      column: "in-review",
      sourceMetadata: { [MERGE_LANE_DECLINE_METADATA_KEY]: decline },
    });
    expect(declineContradictsRecordedGreen(greenOverRefusal as never)).toBe(true);
    const earned = subject({
      column: "in-review",
      sourceMetadata: { [MERGE_LANE_DECLINE_METADATA_KEY]: decline },
      workflowStepResults: [{ ...row, startedAt: "2026-11-22T07:16:26.000Z" }],
    });
    expect(declineContradictsRecordedGreen(earned as never)).toBe(false);
  });

  it("clears to a null at the same key, never to an absent sibling", () => {
    const patch = clearedMergeLaneDeclinePatch(declined as never);
    expect(patch).toEqual({ sourceMetadataPatch: { [MERGE_LANE_DECLINE_METADATA_KEY]: null } });
    expect(clearedMergeLaneDeclinePatch(subject() as never)).toBeUndefined();
  });

  it("ignores a malformed record instead of inventing a refusal", () => {
    expect(readMergeLaneDecline(subject({ sourceMetadata: { [MERGE_LANE_DECLINE_METADATA_KEY]: "stale" } }) as never)).toBeUndefined();
    expect(readMergeLaneDecline(subject({ sourceMetadata: { [MERGE_LANE_DECLINE_METADATA_KEY]: { code: "stale-content" } } }) as never)).toBeUndefined();
  });
});

describe("RUFU-604 - an unnamed gate stays unnamed", () => {
  it("does not guess a gate the refusal cannot name", () => {
    const decline = declineFromGateRelease(decision("content-mismatch-tip-advanced"), {
      taskId: "RUFU-760",
      at: "2026-11-22T00:00:45.000Z",
    })!;
    // The gate comes from the decision's own id, never from a plausible default.
    expect(decline.gate).toBe("code-review");
    expect(decline.row).toBeUndefined();
    expect(decline.topology).toBeUndefined();
  });

  it("names the failing repository of a workspace card when the descriptor did", () => {
    const decline = declineFromGateRelease(decision("content-mismatch-history-diverged"), {
      taskId: "RUFU-760",
      at: "2026-11-22T00:00:45.000Z",
      topology: "workspace",
      repository: "packages/engine",
    })!;
    // Flattening a multi-repository refusal into one word is what made the workspace case unreadable.
    expect(decline.repository).toBe("packages/engine");
    expect(decline.topology).toBe("workspace");
  });
});

describe("RUFU-604 - a surface can render the code without any lane composing prose", () => {
  const codes = [
    "gate-not-approved",
    "stale-content",
    "history-diverged",
    "unprovable-content",
    "waiver-unverified",
    "reroute-declined",
    "revision-budget-zero-or-invalid",
    "revision-budget-exhausted",
  ] as const;

  it("gives every code a label key and a remedy", () => {
    for (const code of codes) {
      expect(mergeLaneDeclineLabelKey(code)).toBe(`mergeLaneDecline.${code}.label`);
      expect(mergeLaneDeclineRemedy(code).length).toBeGreaterThan(10);
    }
  });

  it("names the remedy that differs between the two git shapes", () => {
    // The whole reason the codes are split: the operator's next action is not the same.
    expect(mergeLaneDeclineRemedy("stale-content")).toContain("re-review");
    expect(mergeLaneDeclineRemedy("history-diverged")).toContain("reconcile");
    expect(mergeLaneDeclineRemedy("stale-content")).not.toBe(mergeLaneDeclineRemedy("history-diverged"));
  });
});

describe("RUFU-604 - the blocker wording keeps the classifiable tail intact", () => {
  it("names the gate, the code, and the remedy ahead of the canonical sentence", () => {
    const blocker = staleContentApprovalBlockerFor("code-review", "stale-content");
    expect(blocker).toContain("(stale-content)");
    expect(blocker).toContain("Gate 'code-review'");
    // `isStaleContentApprovalBlocker` matches on endsWith; four sites and three doors depend on that tail.
    expect(blocker.trim().endsWith("task has a pre-merge approval recorded against different content")).toBe(true);
  });

  it("agrees with the shared authority about which gate is refused", () => {
    const card = subject() as never;
    const release = evaluateGateRelease(card, { workflowStepId: "code-review" });
    const decline = declineFromGateRelease(release, { taskId: "RUFU-558", at: "2026-11-21T23:48:08.000Z" });
    // Evidence-only questions release, so no decline is authored - and no gate is invented either.
    expect(decline ?? (release.releases ? "released" : "refused")).toBe("released");
  });
});
