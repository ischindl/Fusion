import { leaseAwareClaimOccupancy } from "./claim-occupancy-test-helpers.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908, Step 3):
The seed lane's evidence-class contract. A wiped required gate is ALREADY seedable (its `missing`
approval joined the seedable set with FN-9243), so this suite changes no admission: it proves the
seed names the OWNING node through the sanctioned path for a witnessed card, that an un-witnessed
card resolves `never-ran` byte-identically, that a gate re-run AFTER the wipe is answered by its live
row and never claimed, and that `classifyUnrunGatePark` reports the class beside an unchanged shape.
The finder used here is the REAL core implementation (the module mock overrides only the evaluator
the inner seed chain consumes); the real evaluator is what a production row would produce.
*/

const core = vi.hoisted(() => ({
  evaluatePreMergeApprovals: vi.fn(),
  resolveWorkflowIrForTask: vi.fn(),
}));

vi.mock("@fusion/core", async (importOriginal) => ({
  ...((await importOriginal() as typeof import("@fusion/core"))),
  ...core,
}));

import { classifyUnrunGatePark, rerouteUnrunPreMergeGateToReview } from "../merge/pre-merge-gate-reseed.js";
import {
  GATE_EVIDENCE_WITNESS_METADATA_KEY,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  type Task,
} from "@fusion/core";
import { AUTO_MERGE_RETRY_REJECTED_PREFIX } from "../merge/stale-content-park.js";

const singular = { kind: "singular", diff: { state: "fingerprint", fingerprint: "current" } } as any;
const required = new Set(["code-review"]);

/** RUFU-225's terminal sentence: the retry rejection wrapping the canonical never-ran blocker. */
const RETRY_REJECTED = `${AUTO_MERGE_RETRY_REJECTED_PREFIX} Cannot merge RUFU-908FIX: ${PRE_MERGE_STEPS_NOT_RUN_BLOCKER}`;

function witness(gateIds: string[]) {
  return {
    wipedAt: "2026-12-11T00:00:00.000Z",
    movedFrom: "in-review",
    movedTo: "todo",
    moveSource: "user",
    priorSatisfied: gateIds.map((gateId) => ({ gateId, status: "passed" as const, completedAt: "2026-09-17T00:00:00.000Z" })),
  };
}

/**
 * The wiped card: the destroyed gate answers `missing` from the real evaluator (zero rows), and the
 * validated witness on `sourceMetadata` names it. The mocked approvals below mirror what the real
 * evaluator produces for this shape, because the inner seed chain consumes the mock.
 */
function wipedTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "RUFU-908FIX",
    column: "in-review",
    autoMerge: true,
    repositoryScope: undefined,
    workflowStepResults: undefined,
    sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: witness(["code-review"]) },
    ...overrides,
  } as any;
}

function store() {
  return {
    listWorkflowWorkItemsForTask: vi.fn(async () => []),
    seedWorkspaceCodeReviewContinuationIfIdle: vi.fn(async () => ({ seeded: true })),
    getTask: vi.fn(async () => null),
    logEntry: vi.fn(async () => undefined),
    moveTask: vi.fn(),
  } as any;
}

function parkedTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "RUFU-908FIX",
    column: "in-review",
    autoMerge: true,
    status: "failed",
    error: RETRY_REJECTED,
    repositoryScope: undefined,
    workflowStepResults: undefined,
    sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: witness(["code-review"]) },
    steps: [],
    ...overrides,
  } as unknown as Task;
}

beforeEach(() => {
  core.evaluatePreMergeApprovals.mockReturnValue([
    { workflowStepId: "code-review", state: "missing" },
  ]);
  core.resolveWorkflowIrForTask.mockResolvedValue({
    name: "Review",
    columns: [
      { id: "in-review", name: "Review", traits: [{ trait: "merge-blocker" }, { trait: "human-review" }] },
    ],
    nodes: [
      { id: "code-review", kind: "step-review", column: "in-review", config: {} },
    ],
  });
});

describe("seed lane evidence class (RUFU-908)", () => {
  it("seeds a wiped gate at its OWNING node and reports evidence-wiped", async () => {
    const fake = store();
    const result = await rerouteUnrunPreMergeGateToReview(fake, wipedTask(), {
      requiredPreMergeStepIds: required, mergeContent: singular,
    });
    expect(result).toMatchObject({
      rerouted: true, reason: "seeded", nodeId: "code-review", workflowStepId: "code-review",
      evidenceState: "evidence-wiped",
    });
    // The sanctioned path: the seed names the gate's owning IR node and moves no card.
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "RUFU-908FIX", nodeId: "code-review", state: "runnable",
      sourceColumn: "in-review", targetColumn: "in-review",
    }), leaseAwareClaimOccupancy);
    expect(fake.moveTask).not.toHaveBeenCalled();
  });

  it("an un-witnessed card resolves never-ran and seeds byte-identically", async () => {
    const fake = store();
    const task = { ...wipedTask(), sourceMetadata: undefined };
    const result = await rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    });
    expect(result).toMatchObject({ rerouted: true, reason: "seeded", nodeId: "code-review", evidenceState: "never-ran" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).toHaveBeenCalledWith(expect.objectContaining({
      taskId: "RUFU-908FIX", nodeId: "code-review",
    }), leaseAwareClaimOccupancy);
    expect(fake.moveTask).not.toHaveBeenCalled();
  });

  it("a refusal arm still carries the class: a witnessed card refused operator-held reports evidence-wiped", async () => {
    const fake = store();
    const result = await rerouteUnrunPreMergeGateToReview(fake, wipedTask({ userPaused: true }), {
      requiredPreMergeStepIds: required, mergeContent: singular,
    });
    expect(result).toMatchObject({ rerouted: false, reason: "operator-held", evidenceState: "evidence-wiped" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("a gate re-run after the wipe answers from its live row and is never claimed", async () => {
    // The row exists again: the real evaluator answers from it, so the wiped class must not transfer.
    const task = {
      ...wipedTask(),
      workflowStepResults: [{ workflowStepId: "code-review", status: "failed", reviewKind: "code", completedAt: "2026-12-01T00:00:00.000Z" }],
    };
    // The inner chain sees a non-missing row too (the mocked evaluator mirrors the real one here).
    core.evaluatePreMergeApprovals.mockReturnValue([
      { workflowStepId: "code-review", state: "not-approved" },
    ]);
    const fake = store();
    const result = await rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    });
    expect(result).toMatchObject({ rerouted: false, reason: "no-unrun-gate", evidenceState: "never-ran" });
    expect(fake.seedWorkspaceCodeReviewContinuationIfIdle).not.toHaveBeenCalled();
  });

  it("a witness naming a different gate does not transfer to this required gate", async () => {
    const task = {
      ...wipedTask(),
      sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: witness(["other-gate"]) },
    };
    const fake = store();
    const result = await rerouteUnrunPreMergeGateToReview(fake, task, {
      requiredPreMergeStepIds: required, mergeContent: singular,
    });
    // The seed still runs (a missing gate is missing), but the class stays the un-witnessed default.
    expect(result).toMatchObject({ rerouted: true, reason: "seeded", evidenceState: "never-ran" });
  });
});

describe("park classifier evidence class (RUFU-908)", () => {
  it("classifies a wiped park with the class beside an unchanged shape and gate list", () => {
    // The bare canonical blocker (no retry prefix) is the raw-blocker shape; the class is beside it.
    expect(classifyUnrunGatePark(parkedTask({ error: PRE_MERGE_STEPS_NOT_RUN_BLOCKER }), required))
      .toEqual({ shape: "raw-blocker", missingGateIds: ["code-review"], evidenceState: "evidence-wiped" });
  });

  it("classifies a retry-rejected wiped park with the retry shape and the same class", () => {
    expect(classifyUnrunGatePark(parkedTask(), required))
      .toEqual({ shape: "retry-rejected", missingGateIds: ["code-review"], evidenceState: "evidence-wiped" });
  });

  it("classifies an un-witnessed park as never-ran", () => {
    expect(classifyUnrunGatePark(parkedTask({ sourceMetadata: undefined }), required))
      .toEqual({ shape: "retry-rejected", missingGateIds: ["code-review"], evidenceState: "never-ran" });
  });

  it("does not claim the wiped class when the gate has a live row", () => {
    // The parked error still refuses, but the missing-gate list is empty, so nothing classifies at all.
    const task = parkedTask({
      workflowStepResults: [{ workflowStepId: "code-review", status: "passed", verdict: "APPROVE", completedAt: "2026-12-01T00:00:00.000Z" }],
    });
    expect(classifyUnrunGatePark(task, required)).toBeUndefined();
  });
});