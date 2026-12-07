/*
FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
The pure half of the stranding owner's decision. Every branch of the classifier is asserted here
against structured fields — never against prose — and every refusal arm names its closed code, so the
vocabulary cannot grow a value no branch produces.

The measured shape these tests stand in for: 26 review-lane cards held only terminal workflow-work-item
rows, engine silent for two days, only an operator Retry ever moved one. A card with ANY runnable
continuation must be invisible to this lane, and a park must be the last automatic word.
*/
import { describe, expect, it } from "vitest";
import { REVIEW_STRANDING_PARK_PAUSE_REASON, type Task, type WorkflowStepResult, type WorkflowWorkItem } from "@fusion/core";
import {
  MAX_AUTO_STRANDING_EPISODE_REVIVALS,
  REVIEW_STRANDING_EPISODE_MARKER_PREFIX,
  REVIEW_STRANDING_METADATA_KEY,
  classifyReviewContinuationStranding,
  isReviewStrandingPark,
  readReviewStrandingEpisode,
  reviewStrandingParkHistoryLine,
  reviewStrandingRevivalPatch,
  reviewStrandingReviveHistoryLine,
  strandedBudgetExhaustedHistoryLine,
} from "../scheduling/review-continuation-stranding.js";

const NOW = Date.parse("2026-12-07T19:10:00.000Z");

const verdictLessFailure = (): WorkflowStepResult => ({
  workflowStepId: "code-review",
  workflowStepName: "Code Review",
  status: "failed",
  reviewKind: "code",
  startedAt: "2026-11-30T12:00:00.000Z",
  completedAt: "2026-11-30T12:03:00.000Z",
});

const terminalItem = (state: "completed" | "failed" = "completed"): WorkflowWorkItem => ({
  id: `wi-${state}`,
  state,
  kind: "task",
  nodeId: "code-review",
} as unknown as WorkflowWorkItem);

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1294-T",
    column: "in-review",
    status: null,
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [verdictLessFailure()],
    sourceMetadata: {},
    ...overrides,
  } as unknown as Task;
}

function input(overrides: {
  workItems?: readonly WorkflowWorkItem[];
  task?: Partial<Task>;
  inReviewLane?: boolean;
  hasLiveSession?: boolean;
} = {}) {
  return {
    inReviewLane: overrides.inReviewLane ?? true,
    workItems: overrides.workItems ?? [terminalItem(), terminalItem("failed")],
    hasLiveSession: overrides.hasLiveSession ?? false,
    task: card(overrides.task),
    autoMergeProcessingAllowed: true,
    requiredPreMergeStepIds: ["code-review"],
    workflowStepResults: card(overrides.task).workflowStepResults,
  };
}

describe("S1/S3: the ladder is revive-once then park, never both and never neither", () => {
  it("revives a verdict-less failed gate with no revival spent yet", () => {
    const decision = classifyReviewContinuationStranding(input(), NOW);
    expect(decision).toEqual({
      action: "revive",
      gateId: "code-review",
      revivalAttempt: 1,
      revivalLimit: MAX_AUTO_STRANDING_EPISODE_REVIVALS,
    });
  });

  it("parks once the single automatic reopening is spent inside the current episode", () => {
    const patch = reviewStrandingRevivalPatch("code-review", NOW - 60_000);
    const task = card({
      sourceMetadata: { [REVIEW_STRANDING_METADATA_KEY]: patch.sourceMetadataPatch[REVIEW_STRANDING_METADATA_KEY] },
    });
    const decision = classifyReviewContinuationStranding(input({ task }), NOW);
    expect(decision).toEqual({ action: "park", gateId: "code-review", revivalCount: 1 });
  });

  it("the revival patch charges per gate and preserves sibling gates", () => {
    const first = reviewStrandingRevivalPatch("code-review", NOW - 120_000);
    const episode = { gates: (first.sourceMetadataPatch as Record<string, any>)[REVIEW_STRANDING_METADATA_KEY].gates };
    const second = reviewStrandingRevivalPatch(
      "plan-review",
      NOW,
      readReviewStrandingEpisode({ sourceMetadata: { [REVIEW_STRANDING_METADATA_KEY]: episode } } as unknown as Task),
    );
    const gates = (second.sourceMetadataPatch as Record<string, any>)[REVIEW_STRANDING_METADATA_KEY].gates;
    expect(gates["code-review"].revivals).toBe(1);
    expect(gates["code-review"].firstAt).toBe(new Date(NOW - 120_000).toISOString());
    expect(gates["plan-review"].revivals).toBe(1);
  });

  it("an operator re-arm boundary ends the episode: a prior revival does not deny the next one", () => {
    const patch = reviewStrandingRevivalPatch("code-review", NOW - 120_000);
    const task = card({
      sourceMetadata: { [REVIEW_STRANDING_METADATA_KEY]: patch.sourceMetadataPatch[REVIEW_STRANDING_METADATA_KEY] },
    });
    const decision = classifyReviewContinuationStranding(
      { ...input({ task }), operatorEpisodeFloorMs: NOW - 60_000 },
      NOW,
    );
    expect(decision).toEqual({
      action: "revive",
      gateId: "code-review",
      revivalAttempt: 1,
      revivalLimit: MAX_AUTO_STRANDING_EPISODE_REVIVALS,
    });
  });
});

describe("S4: every suppression is a named refusal, and the card is untouched", () => {
  it.each([
    ["an operator hold", { task: { userPaused: true } }, "user-paused"],
    ["any standing pause (already dispositioned)", { task: { paused: true, pausedReason: REVIEW_STRANDING_PARK_PAUSE_REASON } }, "paused-other-owner"],
    ["a live executing session", { hasLiveSession: true }, "live-session"],
    ["a live work-item lease", { workItems: [{ ...terminalItem(), leaseOwner: "agent-1", leaseExpiresAt: new Date(NOW + 60_000).toISOString() } as WorkflowWorkItem] }, "live-lease"],
    ["outside every review lane", { inReviewLane: false }, "not-review-lane"],
    ["auto-merge withheld", { task: { autoMerge: false } }, "auto-merge-off"],
    ["already landed", { task: { mergeDetails: { mergeConfirmed: true } as Task["mergeDetails"] } }, "already-landed"],
    ["soft-deleted", { task: { deletedAt: new Date(NOW).toISOString() } }, "deleted"],
  ])("refuses %s with its own code", (_label, overrides, code) => {
    const decision = classifyReviewContinuationStranding(input(overrides as never), NOW);
    expect(decision).toEqual({ action: "none", code });
  });

  it("refuses a card with a runnable continuation — work in flight is this lane's blind spot by design", () => {
    const runnable = { ...terminalItem(), state: "runnable" } as WorkflowWorkItem;
    const decision = classifyReviewContinuationStranding(
      input({ workItems: [terminalItem(), runnable] }),
      NOW,
    );
    expect(decision).toEqual({ action: "none", code: "active-continuation" });
  });

  it.each([
    ["a satisfied gate", [{ ...verdictLessFailure(), workflowStepId: "code-review", status: "passed", verdict: "APPROVE" }], "gate-satisfied"],
    ["an audited bypass waiver", [{ ...verdictLessFailure(), status: "skipped", bypassedBy: "operator-1" }], "gate-bypassed"],
    ["a verdict-bearing refusal (the remediation lane owns it)", [{ ...verdictLessFailure(), verdict: "REVISE" }], "gate-verdict-bearing"],
    ["an absent gate row (the FN-9243 lanes own it)", [], "gate-row-missing"],
    ["an unrelated latest-row shape", [{ ...verdictLessFailure(), status: "pending", verdict: undefined }], "gate-not-verdictless-failed"],
  ])("refuses %s with its own code", (_label, rows, code) => {
    const task = card({ workflowStepResults: rows as WorkflowStepResult[] });
    const decision = classifyReviewContinuationStranding(
      { ...input({ task }), workflowStepResults: task.workflowStepResults },
      NOW,
    );
    expect(decision).toMatchObject({ action: "none", code });
  });

  it("refuses a card that holds no required gate at all", () => {
    const decision = classifyReviewContinuationStranding(
      { ...input(), requiredPreMergeStepIds: [] },
      NOW,
    );
    expect(decision).toEqual({ action: "none", code: "no-required-gate" });
  });
});

describe("episode reads are tolerant in the one safe direction", () => {
  it("an absent, null, or malformed episode reads as 'no revival spent'", () => {
    expect(readReviewStrandingEpisode(card())).toBeUndefined();
    expect(readReviewStrandingEpisode(card({ sourceMetadata: { [REVIEW_STRANDING_METADATA_KEY]: null } }))).toBeUndefined();
    expect(readReviewStrandingEpisode(card({ sourceMetadata: { [REVIEW_STRANDING_METADATA_KEY]: { gates: "nope" } } }))).toBeUndefined();
  });
});

describe("the durable sentences name both sanctioned exits", () => {
  it("the revival line is the lane-owned marker, not the operator marker", () => {
    const line = reviewStrandingReviveHistoryLine("code-review", 1, 1);
    expect(line.startsWith(REVIEW_STRANDING_EPISODE_MARKER_PREFIX)).toBe(true);
    expect(line).not.toContain("[verdictless-gate-episode]");
    expect(line).toContain("Retry");
    expect(line).toContain("review bypass");
  });

  it("the park line names the pause reason and both exits", () => {
    const line = reviewStrandingParkHistoryLine("code-review", 1);
    expect(line).toContain(REVIEW_STRANDING_PARK_PAUSE_REASON);
    expect(line).toContain("Retry");
    expect(line).toContain("review bypass");
  });

  it("the budget-exhausted narration names the refusal code and both exits", () => {
    const line = strandedBudgetExhaustedHistoryLine("code-review", "rerun-budget-exhausted");
    expect(line).toContain("rerun-budget-exhausted");
    expect(line).toContain("Retry");
  });

  it("only this lane's own authored park reads as a stranding park", () => {
    expect(isReviewStrandingPark({ paused: true, userPaused: false, pausedReason: REVIEW_STRANDING_PARK_PAUSE_REASON })).toBe(true);
    expect(isReviewStrandingPark({ paused: true, userPaused: true, pausedReason: REVIEW_STRANDING_PARK_PAUSE_REASON })).toBe(false);
    expect(isReviewStrandingPark({ paused: true, userPaused: false, pausedReason: "external-block" })).toBe(false);
  });
});