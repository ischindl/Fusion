import { describe, expect, it } from "vitest";
import type { WorkflowStepResult } from "../types.js";
import {
  AUTOMATED_BYPASS_ACTORS,
  isAuditedOperatorBypass,
  requiresContentReviewProof,
  resolveUnprovenReviewApproval,
  evaluateWorkspaceCarrierVerdict,
} from "../merge/pre-merge-approval.js";
import { FAST_MODE_BYPASS_ACTOR } from "../workflows/workflow-fast-lane.js";

function result(overrides: Partial<WorkflowStepResult> = {}): WorkflowStepResult {
  return {
    workflowStepId: "code-review",
    workflowStepName: "Code Review",
    phase: "pre-merge",
    status: "passed",
    verdict: "APPROVE",
    startedAt: "2026-09-01T00:00:00.000Z",
    completedAt: "2026-09-01T00:01:00.000Z",
    findings: [{ id: "finding-1", title: "Finding", body: "Body", severity: "high", resolution: "open" }],
    ...overrides,
  };
}

describe("requiresContentReviewProof", () => {
  it.each([
    ["code-review", undefined, true],
    ["code-review", "code", true],
    ["custom-review", "code", true],
    ["custom-review", undefined, false],
  ] as const)("classifies id=%s kind=%s", (workflowStepId, reviewKind, expected) => {
    expect(requiresContentReviewProof(workflowStepId, { reviewKind })).toBe(expected);
  });
});

describe("isAuditedOperatorBypass", () => {
  const audited = {
    status: "skipped" as const,
    bypassedBy: "operator-1",
    bypassedAt: "2026-09-01T00:02:00.000Z",
    bypassReason: "Reviewer transport failed",
  };

  it.each([
    ["failed target", { ...audited, bypassedFromStatus: "failed" }, true],
    ["absent gate", { ...audited, bypassedFromStatus: "absent" }, true],
    ["fast mode", { ...audited, bypassedBy: FAST_MODE_BYPASS_ACTOR, bypassedFromStatus: "absent" }, false],
    ["missing time", { ...audited, bypassedAt: undefined }, false],
    ["missing reason", { ...audited, bypassReason: undefined }, false],
    ["blank actor", { ...audited, bypassedBy: "   " }, false],
    ["passed carrier", { ...audited, status: "passed" }, false],
  ] as const)("classifies %s", (_name, candidate, expected) => {
    expect(isAuditedOperatorBypass(candidate)).toBe(expected);
  });

  it("shares the automated actor definition with fast mode", () => {
    expect(AUTOMATED_BYPASS_ACTORS).toEqual(new Set([FAST_MODE_BYPASS_ACTOR]));
  });
});

describe("resolveUnprovenReviewApproval", () => {
  it.each([
    ["kind and identity", result({ reviewKind: "code" })],
    ["kind only", result({ workflowStepId: "custom-review", reviewKind: "code", verdict: "APPROVE_WITH_NOTES" })],
    ["identity only", result({ reviewKind: undefined })],
  ])("downgrades a singular proofless approval by %s", (_name, candidate) => {
    const resolution = resolveUnprovenReviewApproval(candidate, { carrierVerdict: "not-workspace" });
    expect(resolution?.downgraded).toMatchObject({
      workflowStepId: candidate.workflowStepId,
      status: "failed",
      startedAt: candidate.startedAt,
      completedAt: candidate.completedAt,
      findings: candidate.findings,
    });
    expect(resolution?.downgraded).not.toHaveProperty("verdict");
    expect(resolution?.downgraded.output).toContain("reviewInputFingerprint");
    expect(resolution?.downgraded.notes).toBe(resolution?.reason);
  });

  it.each([
    ["plan review", result({ workflowStepId: "plan-review", reviewKind: "plan" }), { carrierVerdict: "not-workspace" }],
    ["non-review gate", result({ workflowStepId: "documentation-delivery", reviewKind: undefined }), { carrierVerdict: "not-workspace" }],
    ["post-merge", result({ phase: "post-merge" }), { carrierVerdict: "not-workspace" }],
    ["operator bypass", result({ status: "skipped", verdict: undefined, bypassedBy: "operator", bypassedAt: "now", bypassReason: "reason" }), { carrierVerdict: "not-workspace" }],
    ["fast bypass", result({ status: "skipped", verdict: undefined, bypassedBy: FAST_MODE_BYPASS_ACTOR, bypassedAt: "now", bypassReason: "reason" }), { carrierVerdict: "not-workspace" }],
    ["archived remediation", result({ remediationArchivedAt: "now" }), { carrierVerdict: "not-workspace" }],
    ["pending", result({ status: "pending", verdict: undefined }), { carrierVerdict: "not-workspace" }],
    ["failed", result({ status: "failed", verdict: undefined }), { carrierVerdict: "not-workspace" }],
    ["fingerprinted", result({ reviewInputFingerprint: "proof" }), { carrierVerdict: "not-workspace" }],
    ["stale fingerprint", result({ reviewInputFingerprint: "stale" }), { carrierVerdict: "not-workspace" }],
  ])("does not downgrade %s", (_name, candidate, options) => {
    expect(resolveUnprovenReviewApproval(candidate, options)).toBeUndefined();
  });

  /*
  FNXC:WorkspaceCarrierVerdict 2026-12-09-20:40 (RUFU-677):
  The workspace row is judged by its carrier, not by the bare word "workspace": a `proven` row is
  never downgraded (its approval binds the durable per-repository evidence, not a singular diff
  fingerprint), while an `unprovable` row — unbound, stale-bound, or evidence-less — is repaired
  exactly like a singular proofless row. This replaces the old `{ workspace: true }` veto case.
  */
  it("does not downgrade a carrier-proven workspace approval", () => {
    expect(resolveUnprovenReviewApproval(result(), { carrierVerdict: "proven" })).toBeUndefined();
  });

  it("downgrades an unprovable workspace approval like a singular proofless row", () => {
    const candidate = result();
    const resolution = resolveUnprovenReviewApproval(candidate, { carrierVerdict: "unprovable" });
    expect(resolution?.downgraded).toMatchObject({ workflowStepId: "code-review", status: "failed" });
    expect(resolution?.downgraded).not.toHaveProperty("verdict");
    expect(resolution?.reason).toContain("reviewInputFingerprint");
  });
});

/*
FNXC:WorkspaceCarrierVerdict 2026-12-09-20:40 (RUFU-677):
F3 of the symptom verification: the verdict is derived from durable row data alone — the scope
(state/revision/per-repo evidence) and the row's own repositoryScopeRevision — so the repair lane
and the graph's persistence seam read one predicate and cannot disagree.
*/
describe("evaluateWorkspaceCarrierVerdict", () => {
  const scope = {
    state: "confirmed" as const,
    revision: 3,
    repositories: ["api", "web"],
    reviewEvidence: {
      api: { fingerprint: "api-a", approvedAt: "2026-08-23" },
      web: { fingerprint: "web-a", approvedAt: "2026-08-23" },
    },
  };

  it("answers not-workspace when the task carries no repository scope", () => {
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: undefined }, { repositoryScopeRevision: 3 })).toBe("not-workspace");
  });

  it("answers proven when the row binds the current generation and every repository has evidence", () => {
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: scope }, { repositoryScopeRevision: 3 })).toBe("proven");
  });

  it("answers unprovable when the row carries no scope revision binding", () => {
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: scope }, { repositoryScopeRevision: undefined })).toBe("unprovable");
  });

  it("answers unprovable when the row's scope revision is stale", () => {
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: scope }, { repositoryScopeRevision: 2 })).toBe("unprovable");
  });

  it("answers unprovable when the scope itself records no revision", () => {
    // `undefined !== undefined` would compare equal; an unversioned scope must never read as bound.
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: { ...scope, revision: undefined } }, { repositoryScopeRevision: undefined })).toBe("unprovable");
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: { ...scope, revision: undefined } }, { repositoryScopeRevision: 3 })).toBe("unprovable");
  });

  it("answers unprovable when the evidence does not cover every scoped repository", () => {
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: { ...scope, reviewEvidence: { api: scope.reviewEvidence.api } } }, { repositoryScopeRevision: 3 })).toBe("unprovable");
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: { ...scope, reviewEvidence: undefined } }, { repositoryScopeRevision: 3 })).toBe("unprovable");
  });

  it("answers unprovable when the scope lists no repositories at all", () => {
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: { ...scope, repositories: [] } }, { repositoryScopeRevision: 3 })).toBe("unprovable");
    expect(evaluateWorkspaceCarrierVerdict({ repositoryScope: { ...scope, repositories: undefined } }, { repositoryScopeRevision: 3 })).toBe("unprovable");
  });
});
