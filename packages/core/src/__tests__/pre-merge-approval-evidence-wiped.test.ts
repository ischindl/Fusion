import { describe, it, expect } from "vitest";
import {
  evaluatePreMergeAdmissionDecision,
  evaluatePreMergeApprovals,
  findGateEvidenceWipedRequiredStepIds,
  findUnrunRequiredPreMergeStepIds,
} from "../merge/pre-merge-approval.js";
import { GATE_EVIDENCE_WITNESS_METADATA_KEY, type GateEvidenceWitness } from "../workflows/gate-evidence-witness.js";
import { getTaskMergeBlocker, PRE_MERGE_STEPS_NOT_RUN_BLOCKER } from "../merge/task-merge.js";

/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908, Step 2):
The classifier contract for the destruction witness: `gateEvidenceWiped` is PRESENT-TRUE only, only
in the singular `missing` arm, only where the VALIDATED witness names THIS gate - and the merge door's
refusal shape stays byte-identical for every un-witnessed card. The finder mirrors
`findUnrunRequiredPreMergeStepIds` option-for-option and never disagrees with it about which gate is
live (a wiped gate is also an unrun gate; the finder names WHY).
*/

const required = new Set(["plan-review", "code-review"]);

const witness = (overrides: Partial<GateEvidenceWitness> = {}): GateEvidenceWitness => ({
  wipedAt: "2026-12-11T00:00:00.000Z",
  movedFrom: "in-review",
  movedTo: "todo",
  moveSource: "user",
  priorSatisfied: [
    { gateId: "plan-review", status: "passed", verdict: "APPROVE", completedAt: "2026-09-16T14:22:53.000Z" },
    { gateId: "code-review", status: "passed", verdict: "APPROVE_WITH_NOTES", completedAt: "2026-09-17T13:20:31.000Z" },
  ],
  ...overrides,
});

const witnessedTask = (gateIds: string[], overrides: Partial<GateEvidenceWitness> = {}) => ({
  repositoryScope: undefined,
  workflowStepResults: undefined,
  sourceMetadata: {
    [GATE_EVIDENCE_WITNESS_METADATA_KEY]: witness({
      ...overrides,
      priorSatisfied: gateIds.map((gateId) => ({ gateId, status: "passed" as const, completedAt: "2026-09-17T00:00:00.000Z" })),
    }),
  },
});

describe("gateEvidenceWiped classification (RUFU-908)", () => {
  it("names a wiped required gate when the validated witness names it", () => {
    const approvals = evaluatePreMergeApprovals(witnessedTask(["plan-review"]), { requiredPreMergeStepIds: required });
    const plan = approvals.find((approval) => approval.workflowStepId === "plan-review");
    const code = approvals.find((approval) => approval.workflowStepId === "code-review");
    expect(plan).toMatchObject({ state: "missing", gateEvidenceWiped: true });
    // The witness names ONE gate; the other missing gate stays byte-identical to today's shape.
    expect(code).toEqual({ workflowStepId: "code-review", state: "missing" });
  });

  it("never claims for a witness naming a different gate", () => {
    const approvals = evaluatePreMergeApprovals(witnessedTask(["other-gate"]), { requiredPreMergeStepIds: required });
    for (const approval of approvals) {
      expect(approval).toEqual({ workflowStepId: approval.workflowStepId, state: "missing" });
    }
  });

  it("a pending-only priorSatisfied (empty) never reads as repairable", () => {
    const approvals = evaluatePreMergeApprovals(witnessedTask([]), { requiredPreMergeStepIds: required });
    for (const approval of approvals) {
      expect(approval.gateEvidenceWiped).toBeUndefined();
      expect(approval.state).toBe("missing");
    }
  });

  it("a malformed witness payload degrades to the never-ran class", () => {
    const task = {
      repositoryScope: undefined,
      workflowStepResults: undefined,
      sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: { wipedAt: 42, priorSatisfied: "nope" } },
    };
    const approvals = evaluatePreMergeApprovals(task, { requiredPreMergeStepIds: required });
    for (const approval of approvals) {
      expect(approval.gateEvidenceWiped).toBeUndefined();
    }
  });

  it("no witness at all leaves the missing shape byte-identical", () => {
    const task = { repositoryScope: undefined, workflowStepResults: undefined, sourceMetadata: { duplicateOf: [] } };
    const approvals = evaluatePreMergeApprovals(task, { requiredPreMergeStepIds: required });
    expect(approvals).toEqual([
      { workflowStepId: "plan-review", state: "missing" },
      { workflowStepId: "code-review", state: "missing" },
    ]);
  });

  it("a gate re-run after the wipe answers from its row, not the witness", () => {
    const task = {
      ...witnessedTask(["plan-review", "code-review"]),
      workflowStepResults: [{
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        phase: "pre-merge" as const,
        status: "passed" as const,
        verdict: "APPROVE" as const,
        reviewKind: "plan" as const,
        startedAt: "2026-12-10T00:00:00.000Z",
        completedAt: "2026-12-10T01:00:00.000Z",
      }],
    };
    const approvals = evaluatePreMergeApprovals(task, { requiredPreMergeStepIds: required });
    const plan = approvals.find((approval) => approval.workflowStepId === "plan-review")!;
    expect(plan.gateEvidenceWiped).toBeUndefined();
    expect(plan.state).not.toBe("missing");
  });

  it("the workspace missing arm never carries the claim", () => {
    const task = {
      ...witnessedTask(["code-review"]),
      repositoryScope: { state: "confirmed", revision: 1 } as never,
    };
    const approvals = evaluatePreMergeApprovals(task, {
      requiredPreMergeStepIds: new Set(["code-review"]),
      mergeContent: {
        kind: "workspace",
        repositories: { state: "captured", fingerprints: { "repo-a": "fp-1" }, inScopeModified: ["repo-a"] },
      },
    });
    expect(approvals[0]).toMatchObject({ state: "missing", repositories: ["repo-a"] });
    expect(approvals[0]!.gateEvidenceWiped).toBeUndefined();
  });

  it("the admission decision carries the claim and no selectedResult for the wiped gate", () => {
    const decision = evaluatePreMergeAdmissionDecision(witnessedTask(["plan-review"]), { requiredPreMergeStepIds: required });
    const gate = decision.gates.find((entry) => entry.workflowStepId === "plan-review")!;
    expect(gate.gateEvidenceWiped).toBe(true);
    expect(gate.selectedResult).toBeUndefined();
    expect(decision.allApproved).toBe(false);
  });
});

describe("findGateEvidenceWipedRequiredStepIds (RUFU-908)", () => {
  it("an empty required set resolves none (mirrors the finder family's short-circuit)", () => {
    expect(findGateEvidenceWipedRequiredStepIds(witnessedTask(["plan-review"]))).toEqual([]);
    expect(findGateEvidenceWipedRequiredStepIds(witnessedTask(["plan-review"]), { requiredPreMergeStepIds: new Set() })).toEqual([]);
  });

  it("names exactly the wiped required gates", () => {
    const ids = findGateEvidenceWipedRequiredStepIds(witnessedTask(["code-review"]), { requiredPreMergeStepIds: required });
    expect(ids).toEqual(["code-review"]);
  });

  it("is a subset of the unrun finder and never disagrees about which gate is live", () => {
    const task = witnessedTask(["plan-review"]);
    const wiped = findGateEvidenceWipedRequiredStepIds(task, { requiredPreMergeStepIds: required });
    const unrun = findUnrunRequiredPreMergeStepIds(task, { requiredPreMergeStepIds: required });
    expect(wiped).toEqual(["plan-review"]);
    expect(unrun).toEqual(["plan-review", "code-review"]);
    expect(wiped.every((id) => unrun.includes(id))).toBe(true);
  });

  it("a task without sourceMetadata resolves the never-ran class", () => {
    const ids = findGateEvidenceWipedRequiredStepIds(
      { repositoryScope: undefined, workflowStepResults: undefined },
      { requiredPreMergeStepIds: required },
    );
    expect(ids).toEqual([]);
  });
});

describe("the merge door is unchanged by the witness (RUFU-908, D3)", () => {
  it("refuses a witnessed card with the canonical not-run sentence, byte-for-byte", () => {
    // The witness is a REPORTING key: the door's answer for a wiped card is exactly the sentence it
    // answered for a never-ran card before this card existed.
    const task = {
      column: "in-review", paused: false, steps: [], repositoryScope: undefined,
      ...witnessedTask(["plan-review", "code-review"]),
    } as never;
    expect(getTaskMergeBlocker(task, { requiredPreMergeStepIds: required })).toBe(PRE_MERGE_STEPS_NOT_RUN_BLOCKER);
  });
});