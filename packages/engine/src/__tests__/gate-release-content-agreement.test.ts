/*
FNXC:GateReleaseAuthority 2026-11-24-19:51 (RUFU-604):
The agreement contract for RUFU-604. Two questions had been answered by two codepaths: the graph's
`isGateReleased` read `row.status === "passed"` and the merge door's `evaluateStep` compared
`reviewInputFingerprint`. A `passed` row the door refused as `stale-content` therefore released its gate,
the run was placed on the node AFTER the review, the review node was never re-entered, and the review WORK
ITEM closed `succeeded` on zero reviewer sessions.

Measured on the live pair, in their own words: RUFU-558 refused `AUTO_MERGE_RETRY_REJECTED: pre-merge
approval recorded against different content` at 2026-11-21T23:48:08Z and four seconds later (23:48:12) its
review work item went `succeeded`; RUFU-760 shows the same sentence at 00:00:45 and 00:00:49 with the skip
announcement "resume skipped released gate(s): plan-review, code-review" at 00:00:53. Six such greens
across the two cards, zero reviewer sessions, every following merge item `failed`.

These tests pin the two halves agreeing. The git topology comes from the same card-shape fixtures the core
suite uses (`content-mismatch-tip-advanced` for a moved tip, `content-mismatch-history-diverged` for a
rebase), and the plan-domain case proves the FN-9234 exclusion is still honoured: a plan gate releases on
evidence alone, because a plan fingerprint binds plan text and never a diff.
*/
import { describe, expect, it } from "vitest";
import {
  STALE_CONTENT_APPROVAL_BLOCKER,
  getBuiltinWorkflow,
  parseWorkflowIr,
  type TaskDetail,
  type WorkflowStepResult,
} from "@fusion/core";

import {
  gateEvidenceIdentity,
  isGateReleased,
  mergeContentRefusalFor,
  reentryWithoutNewEvidence,
  resolveResumePlacement,
  reviewRerunLacksNewEvidence,
  withheldContentGates,
} from "../workflows/resume-placement.js";
import type { GateReleaseContentInput } from "@fusion/core";

const codingIr = parseWorkflowIr(getBuiltinWorkflow("builtin:coding")!.ir as never);

/** The refusal the door itself writes, so the fixture carries a real record and not a invented flag. */
const DOOR_REFUSAL = `AUTO_MERGE_RETRY_REJECTED: Cannot merge RUFU-604-T: ${STALE_CONTENT_APPROVAL_BLOCKER}`;

function task(over: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: "RUFU-604-T",
    title: "agreement",
    description: "",
    column: "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    workflowStepResults: [],
    createdAt: "2026-11-21T00:00:00.000Z",
    updatedAt: "2026-11-21T00:00:00.000Z",
    ...over,
  } as unknown as TaskDetail;
}

function row(stepId: string, over: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: stepId,
    workflowStepName: stepId,
    status: "pending",
    startedAt: "2026-11-21T23:40:00.000Z",
    completedAt: "2026-11-21T23:40:30.000Z",
    ...over,
  } as unknown as WorkflowStepResult;
}

/** An approval earned over one content, with the shipped code's own identity fields. */
const approvedCodeRow = (over: Partial<WorkflowStepResult> = {}) => row("code-review", {
  status: "passed",
  verdict: "APPROVE",
  reviewKind: "code",
  reviewInputFingerprint: "sha256:approved-content",
  reviewedCommitSha: "9d51254ead",
  ...over,
});

const approvedPlanRow = () => row("plan-review", {
  status: "passed",
  verdict: "APPROVE",
  reviewKind: "plan",
  reviewInputFingerprint: "sha256:approved-plan-text",
});

const STALE = "content-mismatch-tip-advanced" as const;
const DIVERGED = "content-mismatch-history-diverged" as const;

describe("RUFU-604 — the graph and the merge door give one answer", () => {
  it("refuses to release a code gate the door refused, in both git shapes", () => {
    const refused = approvedCodeRow();
    expect(isGateReleased(refused)).toBe(true); // the pre-fix behaviour, kept visible
    expect(isGateReleased(refused, STALE)).toBe(false);
    expect(isGateReleased(refused, DIVERGED)).toBe(false);
    // An approval that recorded no content identity is refused by the same leg: no facts, no release.
    expect(isGateReleased(refused, "content-unprovable")).toBe(false);
    expect(isGateReleased(refused, "content-mismatch-ancestry-unprobed")).toBe(false);
  });

  it("releases a plan gate on evidence alone, whatever content the door is looking at", () => {
    // FN-9234's exclusion, restated: a plan fingerprint binds PLAN TEXT and a code fingerprint binds a
    // DIFF, so a plan-domain gate must not answer a question the door cannot ask of it.
    expect(isGateReleased(approvedPlanRow(), STALE)).toBe(true);
    expect(isGateReleased(approvedPlanRow(), DIVERGED)).toBe(true);
  });

  it("cannot release a row the four status legs already refused, whichever way the content leg reads", () => {
    // Additive only: the content leg turns a release into a refusal, never the reverse. Reordering these
    // legs is how RUFU-599 reproduction 3 (an accepted close resumed forward) would come back.
    expect(isGateReleased(undefined, STALE)).toBe(false);
    expect(isGateReleased(row("code-review", { status: "REVISE", reviewKind: "code" }), STALE)).toBe(false);
    expect(isGateReleased(row("code-review", { status: "skipped", reviewKind: "code", remediationArchivedAt: "2026-11-21T23:41:00.000Z" }), STALE)).toBe(false);
    expect(isGateReleased(row("plan-review", {
      status: "passed", reviewKind: "plan", verdict: "CLOSE_NO_OP",
      notes: "NO-OP: the guard this card asks for already ships on main",
    }), STALE)).toBe(false);
    expect(isGateReleased(row("code-review", { status: "passed", reviewKind: "code", supersededAt: "2026-11-21T23:41:00.000Z" }), "evidence-and-content")).toBe(false);
  });

  it("places the run back AT the refused review gate instead of past it", () => {
    const results = [approvedPlanRow(), approvedCodeRow()];
    const withRefusal = task({ workflowStepResults: results, error: DOOR_REFUSAL });
    const without = task({ workflowStepResults: results });

    const placed = resolveResumePlacement({ ir: codingIr, task: withRefusal });
    const unrefused = resolveResumePlacement({ ir: codingIr, task: without });

    // One field differs between the two cards: the door's recorded refusal.
    expect(placed.releasedNodeIds).not.toContain("code-review");
    expect(placed.withheldNodeIds).toContain("code-review");
    expect(placed.nodeId).toBe("code-review");
    // The control: identical evidence with no refusal advances past the gate, exactly as it always did.
    expect(unrefused.releasedNodeIds).toContain("code-review");
    expect(unrefused.withheldNodeIds ?? []).toEqual([]);
    expect(unrefused.nodeId).not.toBe("code-review");
  });

  it("keeps the plan gate released while withholding only the content gate", () => {
    const placement = resolveResumePlacement({
      ir: codingIr,
      task: task({ workflowStepResults: [approvedPlanRow(), approvedCodeRow()], error: DOOR_REFUSAL }),
    });
    expect(placement.releasedNodeIds).toContain("plan-review");
    expect(placement.withheldNodeIds).toEqual(["code-review"]);
  });

  it("the plan-only card is untouched by a content refusal at all", () => {
    const placement = resolveResumePlacement({
      ir: codingIr,
      task: task({ workflowStepResults: [approvedPlanRow()], error: DOOR_REFUSAL }),
    });
    expect(placement.withheldNodeIds ?? []).toEqual([]);
    expect(placement.releasedNodeIds).toContain("plan-review");
  });
});

describe("RUFU-604 — the fresh route and the recorded route defer identically", () => {
  /*
   * The card's requirement, stated as a test: the resolver may not know HOW it learned that the content was
   * refused. A caller that measured the content (the graph's entry, which can shell out) and a caller that
   * only has the door's own recorded sentence must place the run at the same node, withhold the same gates,
   * and refuse the same release. Anything else reintroduces two answers to one question, one step apart in
   * time - which is precisely how RUFU-558 answered `succeeded` four seconds after answering `stale`.
   */
  const results = [approvedPlanRow(), approvedCodeRow()];
  const liveDescriptor = {
    kind: "singular" as const,
    diff: { state: "fingerprint" as const, fingerprint: "sha256:content-now-in-front-of-the-door" },
  };

  const placedFresh = (reviewedCommitAncestry: "ancestor" | "diverged" | "unknown") =>
    resolveResumePlacement({
      ir: codingIr,
      task: task({ workflowStepResults: results }),
      content: { descriptor: liveDescriptor, reviewedCommitAncestry },
    });

  it("withholds the same gate and places the same node in all three knowledge states", () => {
    const recorded = resolveResumePlacement({
      ir: codingIr,
      task: task({ workflowStepResults: results, error: DOOR_REFUSAL }),
    });
    const tipAdvanced = placedFresh("ancestor");
    const diverged = placedFresh("diverged");
    const unprobed = placedFresh("unknown");

    for (const placement of [recorded, tipAdvanced, diverged, unprobed]) {
      expect(placement.nodeId).toBe("code-review");
      expect(placement.withheldNodeIds).toEqual(["code-review"]);
      expect(placement.releasedNodeIds).toContain("plan-review");
    }
  });

  it("names the git shape when it measured it, and admits the gap when it did not", () => {
    // The two live victims were one sentence in two git shapes; the remedy differs, so the code differs.
    expect(mergeRefusalOf(tipAdvancedShape())).toBe("content-mismatch-tip-advanced");
    expect(mergeRefusalOf(divergedShape())).toBe("content-mismatch-history-diverged");
    expect(mergeRefusalOf(recordedShape())).toBe("content-mismatch-ancestry-unprobed");
  });

  function tipAdvancedShape() {
    return { task: task({ workflowStepResults: results }), content: { descriptor: liveDescriptor, reviewedCommitAncestry: "ancestor" as const } };
  }
  function divergedShape() {
    return { task: task({ workflowStepResults: results }), content: { descriptor: liveDescriptor, reviewedCommitAncestry: "diverged" as const } };
  }
  function recordedShape() {
    return { task: task({ workflowStepResults: results, error: DOOR_REFUSAL }), content: undefined };
  }
  function mergeRefusalOf(shape: { task: TaskDetail; content?: GateReleaseContentInput }) {
    return mergeContentRefusalFor(shape.task, "code-review", approvedCodeRow(), shape.content);
  }
});

describe("RUFU-604 — a re-entry that authored nothing cannot settle succeeded", () => {
  const before = [approvedPlanRow(), approvedCodeRow()];

  it("refuses the green when the gate's evidence is byte-identical across the run", () => {
    const placement = resolveResumePlacement({
      ir: codingIr,
      task: task({ workflowStepResults: before, error: DOOR_REFUSAL }),
    });
    expect(reviewRerunLacksNewEvidence({
      placedNodeId: placement.nodeId,
      withheldNodeIds: placement.withheldNodeIds,
      gateIdentityBeforeRun: gateEvidenceIdentity(before, "code-review"),
      gateIdentityAfterRun: gateEvidenceIdentity(before, "code-review"),
    })).toBe(true);
  });

  it("allows the green once a reviewer actually authored a row", () => {
    const placement = resolveResumePlacement({
      ir: codingIr,
      task: task({ workflowStepResults: before, error: DOOR_REFUSAL }),
    });
    const after = [approvedPlanRow(), approvedCodeRow({
      startedAt: "2026-11-22T07:15:54.000Z",
      completedAt: "2026-11-22T07:16:26.000Z",
      reviewInputFingerprint: "sha256:content-now-in-front",
    })];
    expect(reviewRerunLacksNewEvidence({
      placedNodeId: placement.nodeId,
      withheldNodeIds: placement.withheldNodeIds,
      gateIdentityBeforeRun: gateEvidenceIdentity(before, "code-review"),
      gateIdentityAfterRun: gateEvidenceIdentity(after, "code-review"),
    })).toBe(false);
  });

  it("says nothing about a run that was not placed at a withheld gate", () => {
    // A card with no refusal has no deferral to police; the guard must stay silent, never veto.
    expect(reviewRerunLacksNewEvidence({
      placedNodeId: "code-review",
      withheldNodeIds: undefined,
      gateIdentityBeforeRun: "a|b|passed",
      gateIdentityAfterRun: "a|b|passed",
    })).toBe(false);
    expect(reviewRerunLacksNewEvidence({
      placedNodeId: "execute",
      withheldNodeIds: ["code-review"],
      gateIdentityBeforeRun: "a|b|passed",
      gateIdentityAfterRun: "a|b|passed",
    })).toBe(false);
  });
});

describe("RUFU-604 — the pin claim asks the same question the placement asks", () => {
  it("a pin past a withheld gate is still contradicted by the gate evidence", async () => {
    const { pinContradictedByGateEvidence } = await import("../workflows/resume-placement.js");
    const results = [approvedPlanRow(), approvedCodeRow()];
    const pinned = task({ workflowStepResults: results, error: DOOR_REFUSAL });
    expect(pinContradictedByGateEvidence({
      ir: codingIr, task: pinned, pinnedNodeId: "merge-gate",
    })).toBe("code-review");
    // Without the refusal the same pin is consistent: only the door's record changed.
    expect(pinContradictedByGateEvidence({
      ir: codingIr, task: task({ workflowStepResults: results }), pinnedNodeId: "merge-gate",
    })).toBeUndefined();
  });
});

/*
FNXC:GateReleaseAgreement 2026-11-24-19:52 (RUFU-604 review F-1/F-2):
The executor does not compute these answers itself; it calls `withheldContentGates` for placement and
`reentryWithoutNewEvidence` for the completed disposition. These tests drive THAT entry pair, with the IR the
executor passes, so a withheld gate and a refused green are proven through the function production runs rather
than through a re-derivation of the rule beside it.
*/
describe("RUFU-604 - the executor's entry pair withholds and refuses the green", () => {
  // The content now in front of the door: NOT the fingerprint the standing row recorded.
  const doorDescriptor = {
    kind: "singular" as const,
    diff: { state: "fingerprint" as const, fingerprint: "sha256:content-now-in-front-of-the-door" },
  };
  const refused = task({ workflowStepResults: [approvedPlanRow(), approvedCodeRow()], error: DOOR_REFUSAL });
  const placed = resolveResumePlacement({ ir: codingIr, task: refused });

  it("names the withheld gate through the same helper the placement asks", () => {
    const withheld = withheldContentGates({
      ir: codingIr,
      startNodeId: placed.nodeId ?? "",
      task: refused,
      content: { descriptor: doorDescriptor, reviewedCommitAncestry: "ancestor" },
    });
    expect(withheld).toEqual(["code-review"]);
    // The fresh route and the recorded route agree, which is the point of one authority.
    expect(withheldContentGates({ ir: codingIr, startNodeId: placed.nodeId ?? "", task: refused })).toEqual(["code-review"]);
  });

  it("refuses the green through the composition the disposition guard calls", () => {
    expect(reentryWithoutNewEvidence({
      ir: codingIr,
      task: refused,
      placement: { placedNodeId: placed.nodeId, withheldNodeIds: placed.withheldNodeIds },
      gateIdentityBeforeRun: gateEvidenceIdentity(refused.workflowStepResults, "code-review"),
      gateIdentityAfterRun: gateEvidenceIdentity(refused.workflowStepResults, "code-review"),
    })).toBe(true);
    const reReviewed = task({
      workflowStepResults: [approvedPlanRow(), approvedCodeRow({
        startedAt: "2026-11-22T07:15:54.000Z",
        completedAt: "2026-11-22T07:16:26.000Z",
        reviewInputFingerprint: "sha256:content-now-in-front",
      })],
      error: DOOR_REFUSAL,
    });
    expect(reentryWithoutNewEvidence({
      ir: codingIr,
      task: reReviewed,
      placement: { placedNodeId: placed.nodeId, withheldNodeIds: placed.withheldNodeIds },
      gateIdentityBeforeRun: gateEvidenceIdentity(refused.workflowStepResults, "code-review"),
      gateIdentityAfterRun: gateEvidenceIdentity(reReviewed.workflowStepResults, "code-review"),
    })).toBe(false);
  });

  it("asks nothing of a card with no gate evidence to compare", () => {
    expect(withheldContentGates({ ir: codingIr, startNodeId: "code-review", task: undefined })).toEqual([]);
    expect(reentryWithoutNewEvidence({
      ir: codingIr,
      task: undefined,
      placement: { placedNodeId: "code-review" },
      gateIdentityBeforeRun: undefined,
      gateIdentityAfterRun: undefined,
    })).toBe(false);
  });
});
