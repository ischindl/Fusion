/*
FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
Whether a card may be retried, handed off, bypassed, or left alone is decided by two fields of its
durable record — `workflowStepResults` (which gate is passed/failed/skipped, whether an operator waiver
is present) and `mergeDetails` (`mergedAt`, `mergeConfirmed`, `commitSha`). Before this module NO read
surface an agent lane actually holds returned either of them: `fn_task_show` printed ID/Column/Status/
Description/Steps/PROMPT.md and never mentioned a gate or a merge fact, the CLI did the same, and the
disk mirror `.fusion/tasks/<ID>/task.json` is one physical line — 57 of 319 non-terminal cards exceeded
the 50 KiB read-tool limit (largest 443 985 B), `grep` truncates a matched line at 500 characters, and
a byte-grep for the bypass tokens is actively misleading because the schema text matches before any gate
row does. Measured twice in the RUFU-326 lane: an agent that could not see these fields asked ANOTHER
agent for them and wrote the answer onto the card as fact.

This module is that single canonical read: one bounded, deliberate projection of gate and merge
evidence, rendered by one function so the four `fn_task_show` registrations (pi extension, engine shared
factory, triage, planning board) and the CLI `fn task show` cannot drift apart — the same "one shared
renderer so surfaces cannot diverge" shape RUFU-259's `tasks/task-comment-read.ts` proved.

Three properties every consumer depends on, because each was separately false before:
1. **Zero rows and unknown are different answers.** A gate that is enabled but has produced no result
   line prints `enabled, no-result (zero result rows - gate has not run)`; an absent
   `enabledWorkflowSteps` prints `enabledGates: unknown (enabledWorkflowSteps absent - zero gates NOT
   proven)`. RUFU-326 carried a required `post-merge-verification` gate with zero rows and no surface
   could say so.
2. **Merge evidence has exactly one home.** The keys are read ONLY from `task.mergeDetails`
   (`packages/core/src/types/task/task-core.ts` declares `Task.mergeDetails?: MergeDetails` and NO flat
   merge field), matching the repo-canonical read `task.mergeDetails?.mergeConfirmed === true`
   (`packages/core/src/merge/task-merge.ts`, `packages/core/src/tasks/in-review-stall.ts`). `Task` cannot
   carry a flat `mergeConfirmed` at all, so reading one would print `mergeConfirmed=false` on a landed
   card — the exact lie this module exists to kill. `MergeDetails.landedBranchTipSha` is BRANCH evidence
   and is never projected as a landing.
3. **A retired episode is never printed as a live approval.** `supersededAt` is the repo's single
   authority for "this row is no longer current" (`isPlanReviewSatisfied` returns false for it,
   `hasRecordedCodeReviewVerdict` requires it null, `getLatestFailedPreMergeReviewStep` skips it, the
   operator bypass refuses it), yet `supersedePlanReviewResults` STAMPS the existing row instead of
   deleting it, so a retired plan-review stays the ONLY row for its gate while still wearing an
   approving `status`/`verdict`. Such a line therefore carries the leading marker
   `superseded (not current evidence)` before `status=`, on every surface, so no left-to-right read can
   mistake it for today's verdict and no surface can invent an approval the durable record retired.

The block is always-on and hard-capped, never a by-product of truncation: it renders BEFORE the
PROMPT.md / description / steps content on every surface, because the engine read budget
(`trimSemanticToolRead`, 12 000 chars) tail-cuts and evidence placed after the prompt would be
re-truncated on exactly the large cards this card reports.
*/

import type { Task, WorkflowStepResult } from "../types.js";
import type { WorkflowStepNotRunReason } from "../workflows/workflow-step-results.js";
import { isSupersededStepResult } from "../workflows/workflow-step-results.js";

/** Hard cap on rendered gate lines. Beyond it the projection emits the first N plus an explicit
 *  omission line, so "bounded" is a property of the projection, not of the caller's discipline. */
export const MAX_GATE_EVIDENCE_LINES = 40;

/** The header every surface prints verbatim. Surface tests pin this module's output, so the wording
 *  is one string in one place. It deliberately carries none of the bypass tokens (decision 5). */
const SECTION_HEADER = "Gate & merge evidence (canonical bounded projection):";

/** Merge facts as an agent needs them to decide handoff / retry, sourced only from `mergeDetails`. */
export interface TaskGateEvidenceMergeFacts {
  mergedAt: string | null;
  mergeConfirmed: boolean;
  commitSha: string | null;
  /** True only when `mergeDetails.noOpMerge === true` — explains a confirmed merge with no sha. */
  noOpMerge: boolean;
}

/** One enumerated gate: either its current result row's evidence tokens, or the proof it has none. */
export interface TaskGateEvidenceRow {
  workflowStepId: string;
  /** The card carries a result row for this id (a superseded row still ran, so this stays true). */
  hasResult: boolean;
  /** The id is named in `enabledWorkflowSteps` (false when that field is absent — never guessed). */
  inEnabledSet: boolean;
  /** The row exists but its id is not in the enabled set: evidence is reported, never hidden. */
  resultOnly?: boolean;
  /** `supersededAt` is set: this row is NOT current evidence and satisfies no gate. */
  superseded?: boolean;
  status?: WorkflowStepResult["status"];
  /** Absent when the row omits `phase`; the renderer prints `phase=unset` rather than defaulting. */
  phase?: WorkflowStepResult["phase"];
  verdict?: WorkflowStepResult["verdict"];
  /** The row owed an authored verdict. Paired with an absent `verdict` it names the no-verdict wedge. */
  verdictRequired?: boolean;
  startedAt?: string;
  completedAt?: string;
  notRunReason?: WorkflowStepNotRunReason;
  /** Automatic remediation archive — reported as `archivedAt=`, and NEVER with bypass tokens. */
  remediationArchivedAt?: string;
  supersededAt?: string;
  /** The declared enum value, or `unknown` for anything outside it. Never decides the state alone. */
  supersededReason?: string;
  bypassedAt?: string;
  bypassedBy?: string;
  bypassedFromStatus?: NonNullable<WorkflowStepResult["bypassedFromStatus"]>;
}

/** The structured projection behind {@link renderTaskGateEvidenceSection}. */
export interface TaskGateEvidence {
  merge: TaskGateEvidenceMergeFacts;
  /** `null` means the card never said — "zero gates" is NOT proven. An empty array is a proven zero. */
  enabledWorkflowSteps: string[] | null;
  /** At most {@link MAX_GATE_EVIDENCE_LINES} entries in enumeration order. */
  gates: TaskGateEvidenceRow[];
  truncated: boolean;
  omittedCount: number;
}

type GateEvidenceCarrier = Pick<Task, "enabledWorkflowSteps" | "workflowStepResults" | "mergeDetails">;

/** The declared `supersededReason` vocabulary. A value outside it is reported, never interpreted. */
const SUPERSEDED_REASONS: ReadonlySet<string> = new Set(["dependency-change", "respecify"]);

/**
 * The one predicate that says a result row no longer governs its gate.
 *
 * FNXC:GateRowRetirement 2026-12-03-17:42 (RUFU-1232): this used to be a local re-expression, and the
 * sentence below justified it by `isSupersededPlanningEvidence` being module-private. That justification
 * is what let the projection and the complete-column door disagree about the SAME row — the projection
 * printed `superseded (not current evidence)` while the door read the row as a live `not-approved` and
 * refused an operator-authorized closure. The predicate is now exported ONCE from
 * `workflows/workflow-step-results.ts` (`isSupersededStepResult`) and both consumers delegate to it, so
 * no surface can again claim currentness on its own reading. Two inline copies remain in
 * `planner/plan-approval.ts:18` and `workflows/review-verdict-state.ts:61,96`; they read the same field
 * and are listed here rather than migrated in this change, because the failure mode being removed is two
 * AUTHORITIES disagreeing, not the text itself. The test stays `supersededAt` ALONE: a row carrying
 * `supersededReason` with no stamp is not retired, and the reason never decides the state on its own.
 */
function isSupersededResult(result: WorkflowStepResult): boolean {
  return isSupersededStepResult(result);
}

/** The current row for one id: the LAST matching entry, the same tie-break the merge door uses
 *  (`evaluateStep` reads `results.filter(...).at(-1)` in `merge/pre-merge-approval.ts`). */
function currentResultFor(
  results: readonly WorkflowStepResult[],
  workflowStepId: string,
): WorkflowStepResult | undefined {
  for (let index = results.length - 1; index >= 0; index -= 1) {
    if (results[index]?.workflowStepId === workflowStepId) return results[index];
  }
  return undefined;
}

/** Enumeration order: enabled ids in array order first, then result-only ids in result order. */
function enumerateGateIds(
  enabledWorkflowSteps: readonly string[] | null,
  results: readonly WorkflowStepResult[],
): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  const push = (id: string | undefined) => {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  for (const id of enabledWorkflowSteps ?? []) push(id);
  for (const result of results) push(result?.workflowStepId);
  return ids;
}

function projectResultRow(
  workflowStepId: string,
  result: WorkflowStepResult,
  inEnabledSet: boolean,
): TaskGateEvidenceRow {
  const row: TaskGateEvidenceRow = {
    workflowStepId,
    hasResult: true,
    inEnabledSet,
    // An id absent from `enabledWorkflowSteps` (cleared by a direct mutation, or a post-merge phase
    // row on a card whose enablement list predates it) still gets a line: the projection reports.
    ...(inEnabledSet ? {} : { resultOnly: true }),
  };
  if (isSupersededResult(result)) row.superseded = true;
  if (result.status) row.status = result.status;
  if (result.phase) row.phase = result.phase;
  if (result.verdict) row.verdict = result.verdict;
  if (result.verdictRequired === true) row.verdictRequired = true;
  if (result.startedAt) row.startedAt = result.startedAt;
  if (completedAt(result)) row.completedAt = result.completedAt;
  if (result.notRunReason) row.notRunReason = result.notRunReason;
  if (result.remediationArchivedAt) row.remediationArchivedAt = result.remediationArchivedAt;
  if (result.supersededAt) row.supersededAt = result.supersededAt;
  if (typeof result.supersededReason === "string" && result.supersededReason.length > 0) {
    row.supersededReason = SUPERSEDED_REASONS.has(result.supersededReason)
      ? result.supersededReason
      : "unknown";
  }
  if (result.bypassedAt) row.bypassedAt = result.bypassedAt;
  if (result.bypassedBy) row.bypassedBy = result.bypassedBy;
  if (result.bypassedFromStatus) row.bypassedFromStatus = result.bypassedFromStatus;
  return row;
}

function completedAt(result: WorkflowStepResult): boolean {
  return typeof result.completedAt === "string" && result.completedAt.length > 0;
}

/**
 * Build the structured gate + merge projection of one card. Pure: no store read, no lifecycle field
 * touched, and never throws — a card of any shape yields an answer rather than an omission.
 *
 * `enabledWorkflowSteps: null` is the not-determined signal and is distinct from an empty array, which
 * is a proven zero-gate card. Merge facts come from `task.mergeDetails` and nowhere else.
 */
export function projectTaskGateEvidence(task: GateEvidenceCarrier | null | undefined): TaskGateEvidence {
  const rawEnabled = task?.enabledWorkflowSteps;
  const enabledWorkflowSteps = Array.isArray(rawEnabled)
    ? rawEnabled.filter((id): id is string => typeof id === "string" && id.length > 0)
    : null;
  const enabledSet = enabledWorkflowSteps ? new Set(enabledWorkflowSteps) : null;
  const results = (task?.workflowStepResults ?? []).filter(
    (result): result is WorkflowStepResult => !!result && typeof result.workflowStepId === "string",
  );

  const mergeDetails = task?.mergeDetails;
  const merge: TaskGateEvidenceMergeFacts = {
    mergedAt: mergeDetails?.mergedAt ?? null,
    mergeConfirmed: mergeDetails?.mergeConfirmed === true,
    commitSha: mergeDetails?.commitSha ?? null,
    noOpMerge: mergeDetails?.noOpMerge === true,
  };

  const all = enumerateGateIds(enabledWorkflowSteps, results).map((workflowStepId) => {
    const result = currentResultFor(results, workflowStepId);
    const inEnabledSet = enabledSet ? enabledSet.has(workflowStepId) : false;
    return result
      ? projectResultRow(workflowStepId, result, inEnabledSet)
      : { workflowStepId, hasResult: false, inEnabledSet };
  });

  const gates = all.slice(0, MAX_GATE_EVIDENCE_LINES);
  return {
    merge,
    enabledWorkflowSteps,
    gates,
    truncated: all.length > gates.length,
    omittedCount: Math.max(0, all.length - gates.length),
  };
}

/** The evidence token group of one result row, in the fixed order every surface shares. */
function renderRowTokens(row: TaskGateEvidenceRow): string {
  const tokens: string[] = [`status=${row.status ?? "unknown"}`];
  tokens.push(`phase=${row.phase ?? "unset"}`);
  if (row.verdict) {
    tokens.push(`verdict=${row.verdict}`);
  } else if (row.verdictRequired) {
    /*
    FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
    A row that owed an authored verdict and carries none is the `(no feedback captured)` no-verdict wedge
    (Runfusion/Fusion#1946, the FN-7720 operator-bypass class). Naming it here is the difference between
    "the gate passed" and "the gate never answered" — the two read identically when the verdict is simply
    omitted from the line.
    */
    tokens.push("verdict=absent verdictRequired=true");
  }
  if (row.startedAt) tokens.push(`startedAt=${row.startedAt}`);
  if (row.completedAt) tokens.push(`completedAt=${row.completedAt}`);
  if (row.notRunReason) tokens.push(`notRunReason=${row.notRunReason}`);
  /*
   * A remediation archive is NOT an operator bypass: `remediationArchivedAt` is written by automatic
   * remediation, and the RUFU-463 misread is exactly a lane calling that archive a waiver. It therefore
   * renders its own token and never a `bypassed*` one.
   */
  if (row.remediationArchivedAt) tokens.push(`archivedAt=${row.remediationArchivedAt}`);
  if (row.supersededAt) {
    tokens.push(`supersededAt=${row.supersededAt}`);
    if (row.supersededReason) tokens.push(`supersededReason=${row.supersededReason}`);
  }
  // The bypass tokens appear on NO other line — header, descriptions, and non-bypassed rows included.
  if (row.bypassedAt) tokens.push(`bypassedAt=${row.bypassedAt}`);
  if (row.bypassedBy) tokens.push(`bypassedBy=${row.bypassedBy}`);
  if (row.bypassedFromStatus) tokens.push(`bypassedFrom=${row.bypassedFromStatus}`);
  return tokens.join(" ");
}

function renderGateLine(row: TaskGateEvidenceRow): string {
  const prefix = `gate ${row.workflowStepId}: `;
  if (!row.hasResult) {
    return `${prefix}enabled, no-result (zero result rows - gate has not run)`;
  }
  const retiredMarker = row.superseded ? "superseded (not current evidence) " : "";
  const resultOnlyPrefix = row.resultOnly ? "result-only (not in enabledWorkflowSteps): " : "";
  return `${prefix}${resultOnlyPrefix}${retiredMarker}${renderRowTokens(row)}`;
}

function renderEnabledGatesLine(enabledWorkflowSteps: string[] | null): string {
  if (enabledWorkflowSteps === null) {
    return "enabledGates: unknown (enabledWorkflowSteps absent - zero gates NOT proven)";
  }
  if (enabledWorkflowSteps.length === 0) {
    return "enabledGates: none (enabledWorkflowSteps is an empty set - zero gates proven)";
  }
  return `enabledGates: ${enabledWorkflowSteps.join(", ")}`;
}

/**
 * Render the canonical bounded gate/merge evidence block for one card.
 *
 * Never returns empty: the merge keys are emitted with explicit `null`/`false` even on a fresh card,
 * because an absent block cannot be distinguished from a surface that dropped it — which is the failure
 * this card reports. Payload prose (`output`, `notes`, `findings`, `arbitrationNotes`, `bypassReason`,
 * `noOpReason`) is deliberately never rendered, so the block stays bounded and cheap for heartbeat
 * lanes no matter how verbose the gate transcripts got.
 */
export function renderTaskGateEvidenceSection(
  task: GateEvidenceCarrier | null | undefined,
): string {
  const evidence = projectTaskGateEvidence(task);
  const mergeTokens = [
    `mergedAt=${evidence.merge.mergedAt ?? "null"}`,
    `mergeConfirmed=${evidence.merge.mergeConfirmed}`,
    `commitSha=${evidence.merge.commitSha ?? "null"}`,
  ];
  if (evidence.merge.noOpMerge) mergeTokens.push("noOpMerge=true");

  const lines: string[] = [SECTION_HEADER, `merge: ${mergeTokens.join(" ")}`, renderEnabledGatesLine(evidence.enabledWorkflowSteps)];
  for (const row of evidence.gates) lines.push(renderGateLine(row));
  if (evidence.omittedCount > 0) {
    lines.push(`... and ${evidence.omittedCount} more gate line(s) (bounded projection)`);
  }
  return lines.join("\n");
}
