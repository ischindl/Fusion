import { describe, it, expect } from "vitest";
import {
  GATE_EVIDENCE_WITNESS_METADATA_KEY,
  buildGateEvidenceWipedSourceMetadata,
  captureGateEvidencePriorSatisfied,
  hasWitnessedPriorSatisfaction,
  readGateEvidenceWitness,
  type GateEvidenceWitness,
} from "../workflows/gate-evidence-witness.js";
import type { WorkflowStepResult } from "../types.js";

/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908, Step 1):
Unit contract for the destruction witness value: the capture filter (completedAt-only), the
key-preserving builder (unrelated keys survive, first witness wins), and the readers' degradation
of a malformed stored payload to `undefined` - never to a claim.
*/

function row(overrides: Partial<WorkflowStepResult> & { workflowStepId: string }): WorkflowStepResult {
  return {
    workflowStepId: overrides.workflowStepId,
    workflowStepName: overrides.workflowStepId,
    status: "passed",
    ...overrides,
  } as WorkflowStepResult;
}

const witness = (overrides: Partial<GateEvidenceWitness> = {}): GateEvidenceWitness => ({
  wipedAt: "2026-12-11T00:00:00.000Z",
  movedFrom: "in-review",
  movedTo: "in-progress",
  moveSource: "user",
  priorSatisfied: [{ gateId: "plan-review", status: "passed", verdict: "APPROVE", completedAt: "2026-09-17T13:20:31.000Z" }],
  ...overrides,
});

describe("captureGateEvidencePriorSatisfied", () => {
  it("captures a completed row with its verdict and completedAt", () => {
    const captured = captureGateEvidencePriorSatisfied([
      row({ workflowStepId: "code-review", status: "passed", verdict: "APPROVE_WITH_NOTES", completedAt: "2026-09-17T13:20:31.000Z" }),
    ]);
    expect(captured).toEqual([
      { gateId: "code-review", status: "passed", verdict: "APPROVE_WITH_NOTES", completedAt: "2026-09-17T13:20:31.000Z" },
    ]);
  });

  it("a pending-only row yields an empty priorSatisfied and never reads as repairable", () => {
    // A `pending` row is PRESENT gate evidence that never completed: the capture filter keys on
    // `typeof completedAt === "string"`, so the witness carries nothing to vouch for.
    const captured = captureGateEvidencePriorSatisfied([
      row({ workflowStepId: "plan-review", status: "pending" }),
    ]);
    expect(captured).toEqual([]);
  });

  it("keeps the LAST qualifying row per gate, the door's own array-last resolution", () => {
    const captured = captureGateEvidencePriorSatisfied([
      row({ workflowStepId: "plan-review", status: "failed", verdict: "REVISE", completedAt: "2026-09-16T00:00:00.000Z" }),
      row({ workflowStepId: "plan-review", status: "pending" }),
      row({ workflowStepId: "plan-review", status: "passed", verdict: "APPROVE", completedAt: "2026-09-17T00:00:00.000Z" }),
    ]);
    expect(captured).toEqual([
      { gateId: "plan-review", status: "passed", verdict: "APPROVE", completedAt: "2026-09-17T00:00:00.000Z" },
    ]);
  });

  it("omits the verdict when the row carries none", () => {
    const captured = captureGateEvidencePriorSatisfied([
      row({ workflowStepId: "verification", status: "passed", completedAt: "2026-09-17T00:00:00.000Z" }),
    ]);
    expect(captured).toEqual([{ gateId: "verification", status: "passed", completedAt: "2026-09-17T00:00:00.000Z" }]);
    expect("verdict" in captured[0]!).toBe(false);
  });
});

describe("buildGateEvidenceWipedSourceMetadata", () => {
  it("returns a fresh key-preserving object and never mutates the input", () => {
    const source = { duplicateOf: ["RUFU-1"], handoffFrom: "RUFU-2", wipAdmissionStall: { code: "x" } };
    const next = buildGateEvidenceWipedSourceMetadata(source, witness());
    expect(next).not.toBe(source);
    expect(source[GATE_EVIDENCE_WITNESS_METADATA_KEY]).toBeUndefined();
    expect(next.duplicateOf).toEqual(["RUFU-1"]);
    expect(next.handoffFrom).toBe("RUFU-2");
    expect(next.wipAdmissionStall).toEqual({ code: "x" });
    expect(next[GATE_EVIDENCE_WITNESS_METADATA_KEY]).toBeDefined();
  });

  it("a second wipe does not clobber the first witness", () => {
    const first = buildGateEvidenceWipedSourceMetadata(undefined, witness());
    const second = buildGateEvidenceWipedSourceMetadata(first, witness({
      wipedAt: "2026-12-12T00:00:00.000Z",
      movedTo: "todo",
      moveSource: "engine",
      priorSatisfied: [],
    }));
    expect(second[GATE_EVIDENCE_WITNESS_METADATA_KEY]).toEqual(first[GATE_EVIDENCE_WITNESS_METADATA_KEY]);
  });

  it("replaces a malformed stored payload with the fresh witness", () => {
    const corrupted = { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: { wipedAt: 42 } };
    const next = buildGateEvidenceWipedSourceMetadata(corrupted, witness());
    expect(readGateEvidenceWitness({ sourceMetadata: next })).toBeDefined();
  });
});

describe("readGateEvidenceWitness", () => {
  it("absent key reads as no witness", () => {
    expect(readGateEvidenceWitness({ sourceMetadata: { duplicateOf: [] } })).toBeUndefined();
    expect(readGateEvidenceWitness({})).toBeUndefined();
  });

  it("degrades every malformed shape to undefined, never to a claim", () => {
    const malformed: unknown[] = [
      "gate-evidence-wiped",
      42,
      null,
      [],
      { wipedAt: "x" },
      { wipedAt: "", movedFrom: "a", movedTo: "b", moveSource: "user", priorSatisfied: [] },
      { wipedAt: "x", movedFrom: "a", movedTo: "b", moveSource: "user", priorSatisfied: "no" },
      { wipedAt: "x", movedFrom: "a", movedTo: "b", moveSource: "user", priorSatisfied: [null] },
      { wipedAt: "x", movedFrom: "a", movedTo: "b", moveSource: "user", priorSatisfied: [{ gateId: "", status: "passed" }] },
      { wipedAt: "x", movedFrom: "a", movedTo: "b", moveSource: "user", priorSatisfied: [{ gateId: "g", status: "not-a-status" }] },
      { wipedAt: "x", movedFrom: "a", movedTo: "b", moveSource: "user", priorSatisfied: [{ gateId: "g", status: "passed", verdict: "MAYBE" }] },
      { wipedAt: "x", movedFrom: "a", movedTo: "b", moveSource: "user", priorSatisfied: [{ gateId: "g", status: "passed", completedAt: 7 }] },
    ];
    for (const value of malformed) {
      expect(readGateEvidenceWitness({ sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: value } })).toBeUndefined();
    }
  });

  it("reads a well-formed payload back intact", () => {
    const stored = witness();
    const read = readGateEvidenceWitness({ sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: stored } });
    expect(read).toEqual(stored);
  });
});

describe("hasWitnessedPriorSatisfaction", () => {
  it("names only the gates the witness proves completed", () => {
    const task = { sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: witness() } };
    expect(hasWitnessedPriorSatisfaction(task, "plan-review")).toBe(true);
    // A witness naming a different gate never transfers the claim.
    expect(hasWitnessedPriorSatisfaction(task, "code-review")).toBe(false);
  });

  it("an empty priorSatisfied never reads as repairable, and no witness never reads as wiped", () => {
    const empty = { sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: witness({ priorSatisfied: [] }) } };
    expect(hasWitnessedPriorSatisfaction(empty, "plan-review")).toBe(false);
    expect(hasWitnessedPriorSatisfaction({ sourceMetadata: {} }, "plan-review")).toBe(false);
    const malformed = { sourceMetadata: { [GATE_EVIDENCE_WITNESS_METADATA_KEY]: "nope" } };
    expect(hasWitnessedPriorSatisfaction(malformed, "plan-review")).toBe(false);
  });
});