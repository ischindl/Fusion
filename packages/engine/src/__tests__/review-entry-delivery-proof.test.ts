/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:09 (RUFU-516):
Acceptance suite for the review-entry delivery proof. The pure module is the decision surface, so
every breakout class is asserted there without a repository. The IO adapter's legs are controlled by
mocking the shipped evaluators and the own-commit probe, which is what lets the "a probe that cannot
answer is not a `0`" discipline be proven: each probe failure must surface as `proof-unavailable`,
never as a refusal.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
FNXC:ReviewEntryDeliveryProof 2026-12-07-21:09 (RUFU-516):
The mock specifiers are the test-file-relative forms of the SAME resolved modules the adapter
imports, so Vitest intercepts the adapter's real imports. Default answers are the degrade-open
shape: the probe answers nothing and no justification is accepted, so an unconfigured test is a
`proof-unavailable`, never a refusal.
*/
vi.mock("../healing/self-healing-branch.js", () => ({
  isBranchAheadOfBase: vi.fn(async () => null),
}));
vi.mock("../executor/no-commit-eligibility.js", () => ({
  getNoCommitEligibilityReason: vi.fn(() => null),
}));
vi.mock("../executor/prompt-derived-eligibility.js", () => ({
  evaluatePromptDerivedNoCommitEligibility: vi.fn(() => ({ eligible: false })),
}));
vi.mock("../executor/read-task-artifact.js", () => ({
  readTaskArtifact: vi.fn(async () => undefined),
}));

import { isBranchAheadOfBase } from "../healing/self-healing-branch.js";
import { getNoCommitEligibilityReason } from "../executor/no-commit-eligibility.js";
import { evaluatePromptDerivedNoCommitEligibility } from "../executor/prompt-derived-eligibility.js";
import { readTaskArtifact } from "../executor/read-task-artifact.js";
import {
  evaluateReviewEntryDeliveryProof,
  reviewEntryDeliveryRefusalText,
} from "../workflows/review-entry-delivery-proof.js";
import {
  collectReviewEntryDeliveryProofObservations,
  resolveReviewEntryDeliveryProof,
} from "../executor/review-entry-delivery-proof.js";
import type { Task, TaskStore } from "@fusion/core";

const isBranchAheadOfBaseMock = vi.mocked(isBranchAheadOfBase);
const getNoCommitEligibilityReasonMock = vi.mocked(getNoCommitEligibilityReason);
const evaluatePromptDerivedMock = vi.mocked(evaluatePromptDerivedNoCommitEligibility);
const readTaskArtifactMock = vi.mocked(readTaskArtifact);

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-516-T",
    worktree: "/recorded/task/worktree",
    workspaceWorktrees: undefined,
    ...overrides,
  } as unknown as Task;
}

function makeStore(): TaskStore {
  return {
    getTaskDocument: vi.fn(async () => undefined),
    getTask: vi.fn(async () => {
      throw new Error("store.getTask must not be reached in these tests");
    }),
  } as unknown as TaskStore;
}

beforeEach(() => {
  vi.clearAllMocks();
  isBranchAheadOfBaseMock.mockResolvedValue(null);
  getNoCommitEligibilityReasonMock.mockReturnValue(null);
  evaluatePromptDerivedMock.mockReturnValue({ eligible: false });
  readTaskArtifactMock.mockResolvedValue(undefined);
});

describe("evaluateReviewEntryDeliveryProof — the pure decision surface", () => {
  it("allows with own-commits when the branch carries a measured positive count", () => {
    expect(evaluateReviewEntryDeliveryProof({ ownCommitsAhead: 3, noCommitClaimAccepted: false }))
      .toEqual({ allowed: true, reason: "own-commits" });
  });

  it("lets a measured positive count win over an accepted justification", () => {
    expect(evaluateReviewEntryDeliveryProof({ ownCommitsAhead: 1, noCommitClaimAccepted: true }))
      .toEqual({ allowed: true, reason: "own-commits" });
  });

  it("allows with no-commit-claim on a measured zero plus an accepted justification", () => {
    expect(evaluateReviewEntryDeliveryProof({ ownCommitsAhead: 0, noCommitClaimAccepted: true }))
      .toEqual({ allowed: true, reason: "no-commit-claim" });
  });

  it("refuses no-commits-no-claim on a measured zero with no accepted justification", () => {
    expect(evaluateReviewEntryDeliveryProof({ ownCommitsAhead: 0, noCommitClaimAccepted: false }))
      .toEqual({ allowed: false, code: "no-commits-no-claim" });
  });

  it("degrades open to proof-unavailable when the probe did not answer, regardless of any claim", () => {
    expect(evaluateReviewEntryDeliveryProof({ ownCommitsAhead: null, noCommitClaimAccepted: false }))
      .toEqual({ allowed: true, reason: "proof-unavailable" });
    expect(evaluateReviewEntryDeliveryProof({ ownCommitsAhead: null, noCommitClaimAccepted: true }))
      .toEqual({ allowed: true, reason: "proof-unavailable" });
  });

  it("never refuses on an unmeasured count — the refusal requires a number", () => {
    // A null is not a 0: the only refusal path demands a measured zero.
    for (const claim of [true, false]) {
      const verdict = evaluateReviewEntryDeliveryProof({ ownCommitsAhead: null, noCommitClaimAccepted: claim });
      expect(verdict.allowed).toBe(true);
    }
  });
});

describe("reviewEntryDeliveryRefusalText — the one canonical refusal sentence", () => {
  it("names the gate, the code, the owner, and the retry path", () => {
    const text = reviewEntryDeliveryRefusalText({ gate: "code-review", code: "no-commits-no-claim" });
    expect(text.action).toContain("no-commits-no-claim");
    expect(text.outcome).toContain("code-review");
    expect(text.outcome).toContain("no-commits-no-claim");
    // Owner for a refusal: the executor of this card's own plan steps.
    expect(text.outcome).toContain("executor of this card's own plan steps");
    // Retry path: an operator holding the privileged review bypass.
    expect(text.outcome).toContain("privileged review bypass");
    // Remedy: land a commit or record the justification.
    expect(text.outcome).toContain("land at least one commit");
    expect(text.outcome).toContain("record the no-commit justification");
  });

  it("groups every refusal under one action string regardless of the gate", () => {
    const a = reviewEntryDeliveryRefusalText({ gate: "handoff-to-review", code: "no-commits-no-claim" });
    const b = reviewEntryDeliveryRefusalText({ gate: "code-review", code: "no-commits-no-claim" });
    expect(a.action).toBe(b.action);
  });
});

describe("resolveReviewEntryDeliveryProof — the IO adapter legs", () => {
  it("short-circuits to proof-unavailable when no checkout is recorded, before touching git", async () => {
    const verdict = await resolveReviewEntryDeliveryProof(makeTask({ worktree: undefined }), { store: makeStore() });
    expect(verdict).toEqual({ allowed: true, reason: "proof-unavailable" });
    expect(isBranchAheadOfBaseMock).not.toHaveBeenCalled();
    expect(readTaskArtifactMock).not.toHaveBeenCalled();
  });

  it("allows with own-commits when the shipped probe reports own commits", async () => {
    isBranchAheadOfBaseMock.mockResolvedValue({ aheadCount: 4, baseRef: "main" });
    const verdict = await resolveReviewEntryDeliveryProof(makeTask(), { store: makeStore() });
    expect(verdict).toEqual({ allowed: true, reason: "own-commits" });
  });

  it("degrades open to proof-unavailable when the shipped probe cannot answer", async () => {
    isBranchAheadOfBaseMock.mockResolvedValue(null);
    const verdict = await resolveReviewEntryDeliveryProof(makeTask(), { store: makeStore() });
    expect(verdict).toEqual({ allowed: true, reason: "proof-unavailable" });
  });

  it("allows with no-commit-claim on a measured zero plus an accepted task-field justification", async () => {
    isBranchAheadOfBaseMock.mockResolvedValue({ aheadCount: 0, baseRef: "main" });
    getNoCommitEligibilityReasonMock.mockReturnValue("explicit noCommitsExpected=true");
    const verdict = await resolveReviewEntryDeliveryProof(makeTask(), { store: makeStore() });
    expect(verdict).toEqual({ allowed: true, reason: "no-commit-claim" });
    // The prompt-derived leg is not spent when the cheap task-field source already accepts.
    expect(readTaskArtifactMock).not.toHaveBeenCalled();
  });

  it("allows with no-commit-claim when the prompt-derived evaluator accepts a zero-commit card", async () => {
    isBranchAheadOfBaseMock.mockResolvedValue({ aheadCount: 0, baseRef: "main" });
    getNoCommitEligibilityReasonMock.mockReturnValue(null);
    readTaskArtifactMock.mockResolvedValue("## Steps\nCoordinate only, no source changes.");
    evaluatePromptDerivedMock.mockReturnValue({ eligible: true, reason: "prompt-derived" });
    const verdict = await resolveReviewEntryDeliveryProof(makeTask(), { store: makeStore() });
    expect(verdict).toEqual({ allowed: true, reason: "no-commit-claim" });
  });

  it("refuses no-commits-no-claim on a measured zero with no accepted justification", async () => {
    isBranchAheadOfBaseMock.mockResolvedValue({ aheadCount: 0, baseRef: "main" });
    getNoCommitEligibilityReasonMock.mockReturnValue(null);
    readTaskArtifactMock.mockResolvedValue("## Steps\nImplement the feature.");
    evaluatePromptDerivedMock.mockReturnValue({ eligible: false });
    const verdict = await resolveReviewEntryDeliveryProof(makeTask(), { store: makeStore() });
    expect(verdict).toEqual({ allowed: false, code: "no-commits-no-claim" });
  });

  it("degrades open to proof-unavailable when the justification leg cannot be read", async () => {
    isBranchAheadOfBaseMock.mockResolvedValue({ aheadCount: 0, baseRef: "main" });
    getNoCommitEligibilityReasonMock.mockReturnValue(null);
    readTaskArtifactMock.mockRejectedValue(new Error("store unavailable"));
    const verdict = await resolveReviewEntryDeliveryProof(makeTask(), { store: makeStore() });
    // A refusal must rest on a completed measurement; an unreadable justification is not one.
    expect(verdict).toEqual({ allowed: true, reason: "proof-unavailable" });
  });

  it("does not spend the justification leg when the branch already carries commits", async () => {
    isBranchAheadOfBaseMock.mockResolvedValue({ aheadCount: 2, baseRef: "main" });
    const observations = await collectReviewEntryDeliveryProofObservations(makeTask(), { store: makeStore() });
    expect(observations).toEqual({ ownCommitsAhead: 2, noCommitClaimAccepted: false });
    expect(getNoCommitEligibilityReasonMock).not.toHaveBeenCalled();
    expect(readTaskArtifactMock).not.toHaveBeenCalled();
  });

  it("treats a workspace member that cannot be measured as proof-unavailable, never as 0 commits", async () => {
    // A member leg that is not its own repository (here: a path git cannot answer for) must not
    // collapse to a measured zero — that is the false-refusal shape this class exists to prevent.
    const task = makeTask({
      worktree: undefined,
      workspaceWorktrees: {
        "repo-a": { worktreePath: "/nonexistent/rufu-516-not-a-repo", branch: "fusion/rufu-516" },
      },
    });
    const observations = await collectReviewEntryDeliveryProofObservations(task, { store: makeStore() });
    expect(observations.ownCommitsAhead).toBeNull();
    const verdict = await resolveReviewEntryDeliveryProof(task, { store: makeStore() });
    expect(verdict).toEqual({ allowed: true, reason: "proof-unavailable" });
  });
});