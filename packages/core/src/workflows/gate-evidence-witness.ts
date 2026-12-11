import type { Task, WorkflowStepResult } from "../types.js";

/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
A reopen move can DESTROY a required pre-merge gate's completion record: `applyReopenFieldClears`
sets `task.workflowStepResults = undefined` and stamps nothing, so the gate the workflow still
requires answers `state: "missing"` forever and the merge door's not-run refusal becomes the only
sentence an operator ever reads - identical to a gate that genuinely never ran. RUFU-225 froze 52
days on exactly that shape (approved `code-review` verdict, `plan-review` row destroyed by a
reopen, no claimant able to recreate it).

This module owns the durable STRUCTURAL witness of that destruction, written by the single move
seam that observes the hooks' effect (see `moves.ts`). Contract:
- The witness is a REPORTING key, never a decision key (RUFU-908 D3): the merge door, the park
  classifier, the bypass target and every seed predicate refuse exactly what they refuse today.
  Only which authority and which remedy a sentence names may change.
- The value carries ids, a fixed status enum, a verdict enum and timestamps ONLY. No row ids, no
  fingerprints, no prose, no free text: the value is read by engines and rendered on cards, and a
  reviewer's words must never travel through it.
- The reader DEGRADES A MALFORMED PAYLOAD TO `undefined`, never to a claim: a hand-edited or
  schema-drifted value reads as no witness, because a witness that cannot vouch for its own shape
  must not vouch for anything.
- The builder never overwrites a whole `sourceMetadata` field (`duplicateOf`, `handoffFrom` and
  the stall episodes share it) and a second wipe never clobbers the first witness - the first
  destruction is the fact the operator needs.
*/

/** The `sourceMetadata` key under which the destruction witness lives. */
export const GATE_EVIDENCE_WITNESS_METADATA_KEY = "gate-evidence-wiped" as const;

/** One gate the destroyed rows prove had completed before the move erased them. */
export type GateEvidenceWitnessPriorSatisfied = {
  gateId: string;
  status: WorkflowStepResult["status"];
  verdict?: WorkflowStepResult["verdict"];
  completedAt?: string;
};

/** The witness value: what was destroyed, when, and by which move. */
export type GateEvidenceWitness = {
  wipedAt: string;
  movedFrom: string;
  movedTo: string;
  moveSource: string;
  priorSatisfied: GateEvidenceWitnessPriorSatisfied[];
};

const WITNESS_STATUSES = new Set<WorkflowStepResult["status"]>([
  "passed",
  "failed",
  "advisory_failure",
  "skipped",
  "pending",
]);

const WITNESS_VERDICTS = new Set<NonNullable<WorkflowStepResult["verdict"]>>([
  "APPROVE",
  "APPROVE_WITH_NOTES",
  "REVISE",
  "CLOSE_NO_OP",
]);

/**
 * Capture the gates the destroyed rows prove were satisfied, for the witness value.
 *
 * A row qualifies ONLY where `typeof completedAt === "string"`: a `pending` row is PRESENT gate
 * evidence (the `review-bypass-target.ts` rule) that never completed, so a `pending`-only row set
 * yields an EMPTY `priorSatisfied` and the witness never reads as proof of prior satisfaction.
 * Where a gate has several qualifying rows the LAST one wins - the same array-last resolution the
 * merge door's `latestResultForStep` uses - so the witness quotes the row the door saw last.
 */
export function captureGateEvidencePriorSatisfied(
  results: readonly WorkflowStepResult[],
): GateEvidenceWitnessPriorSatisfied[] {
  const byGate = new Map<string, GateEvidenceWitnessPriorSatisfied>();
  for (const row of results) {
    if (typeof row.completedAt !== "string") continue;
    byGate.set(row.workflowStepId, {
      gateId: row.workflowStepId,
      status: row.status,
      ...(typeof row.verdict === "string" ? { verdict: row.verdict } : {}),
      ...(typeof row.completedAt === "string" ? { completedAt: row.completedAt } : {}),
    });
  }
  return [...byGate.values()];
}

/**
 * Fold a fresh witness into `sourceMetadata` as a NEW key-preserving object.
 *
 * An existing WELL-FORMED witness is preserved (first destruction wins); an existing MALFORMED
 * value is replaced by the fresh witness, because a payload that cannot vouch for its own shape
 * has no claim to be preserved. Every other `sourceMetadata` key survives untouched.
 */
export function buildGateEvidenceWipedSourceMetadata(
  sourceMetadata: Record<string, unknown> | undefined,
  witness: GateEvidenceWitness,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...(sourceMetadata ?? {}) };
  const existing = next[GATE_EVIDENCE_WITNESS_METADATA_KEY];
  if (existing !== undefined && readGateEvidenceWitnessValue(existing) !== undefined) {
    // A second wipe over an intact witness must not clobber the first destruction record.
    return next;
  }
  next[GATE_EVIDENCE_WITNESS_METADATA_KEY] = witness;
  return next;
}

/** Read and validate the stored payload. A malformed value reads as NO witness, never as a claim. */
function readGateEvidenceWitnessValue(value: unknown): GateEvidenceWitness | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  const { wipedAt, movedFrom, movedTo, moveSource, priorSatisfied } = candidate;
  if (typeof wipedAt !== "string" || wipedAt.length === 0) return undefined;
  if (typeof movedFrom !== "string" || movedFrom.length === 0) return undefined;
  if (typeof movedTo !== "string" || movedTo.length === 0) return undefined;
  if (typeof moveSource !== "string" || moveSource.length === 0) return undefined;
  if (!Array.isArray(priorSatisfied)) return undefined;
  const entries: GateEvidenceWitnessPriorSatisfied[] = [];
  for (const entry of priorSatisfied) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return undefined;
    const item = entry as Record<string, unknown>;
    if (typeof item.gateId !== "string" || item.gateId.length === 0) return undefined;
    if (typeof item.status !== "string" || !WITNESS_STATUSES.has(item.status as WorkflowStepResult["status"])) return undefined;
    if (item.verdict !== undefined && (typeof item.verdict !== "string" || !WITNESS_VERDICTS.has(item.verdict as NonNullable<GateEvidenceWitnessPriorSatisfied["verdict"]>))) return undefined;
    if (item.completedAt !== undefined && typeof item.completedAt !== "string") return undefined;
    entries.push({
      gateId: item.gateId,
      status: item.status as WorkflowStepResult["status"],
      ...(item.verdict !== undefined ? { verdict: item.verdict as GateEvidenceWitnessPriorSatisfied["verdict"] } : {}),
      ...(item.completedAt !== undefined ? { completedAt: item.completedAt } : {}),
    });
  }
  return { wipedAt, movedFrom, movedTo, moveSource, priorSatisfied: entries };
}

/** The card's destruction witness, or `undefined` when absent or malformed. */
export function readGateEvidenceWitness(
  task: Pick<Task, "sourceMetadata">,
): GateEvidenceWitness | undefined {
  const value = task.sourceMetadata?.[GATE_EVIDENCE_WITNESS_METADATA_KEY];
  if (value === undefined) return undefined;
  return readGateEvidenceWitnessValue(value);
}

/**
 * True when the card's witness proves THIS gate had completed before a move destroyed its row.
 * Reads key presence and the fixed enums only - never verdict text. A card whose gate was
 * re-run after the wipe carries a live row and is answered by the row, not here.
 */
export function hasWitnessedPriorSatisfaction(
  task: Pick<Task, "sourceMetadata">,
  gateId: string,
): boolean {
  const witness = readGateEvidenceWitness(task);
  return witness !== undefined
    && witness.priorSatisfied.some((entry) => entry.gateId === gateId);
}