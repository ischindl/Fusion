import {
  READONLY_MCP_SERVERS_FIELD,
  workflowMetadataInvalidValue,
  type ReadonlyMcpAllowlistDecision,
} from "./json-string-list.js";
import type { WorkflowStepOutcome } from "./workflow-step-verdict.js";

/**
 * Fail-closed refusal for a review-type step whose persisted metadata is malformed.
 *
 * FNXC:ReviewInputTypeSafety 2026-11-29-04:45 (RUFU-771):
 * This is the reported crash. `readonlyMcpServers` is persisted workflow-step metadata, so an element can
 * arrive as null or undefined despite the `string[]` type, and the element `.trim()` at the call site raised
 * a bare `TypeError: Cannot read properties of undefined (reading 'trim')` inside the review dispatch. The
 * position was what made the death unreadable: it ran BEFORE the reviewer session existed and long before
 * `reviewInputFingerprint` was assigned, so the surviving step row carried no fingerprint at all — the
 * discriminator reported from rtm3 (10 of 10 crashed rows lacked it, 0 of 117 completed rows did).
 *
 * The guard refuses; it does not filter. Dropping the unusable entries would have removed the throw and left
 * a read-only reviewer running on an allowlist that silently lost servers — an invisible capability change —
 * and swallowing the error outright would mint an approval over review input that was never measured. So the
 * outcome carries the typed value naming the field and the refused count, no verdict, and no fingerprint, and
 * the graph-failure owner holds the card for operator repair.
 *
 * The condition is the same read-only tool-mode test the crash sat behind
 * (`toolMode === "readonly"`), so a step promoted to coding mode — which consumes no readonly MCP policy —
 * is behaviorally untouched by this refusal.
 *
 * FNXC:ReviewInputTypeSafety 2026-11-29-04:47 (RUFU-771):
 * This refusal is the sibling of the pre-existing empty/whitespace-only review-spec refusal in
 * `execute-workflow-step.ts` (`requiredArtifactMissingValue(["PROMPT.md"])`), and that rule stays the model
 * this one extends rather than duplicates: both stop a review-type step before any reviewer session exists
 * and before a review-input fingerprint is computed, so neither can mint an approval over input that was
 * never measured. They differ only in who owns the repair — a missing spec belongs to planning (hence a typed
 * REVISE), malformed step metadata belongs to the workflow definition or the persisted row (hence a hold) —
 * and that difference is why the empty-spec branch was left byte-identical.
 *
 * FNXC:CodeOrganization 2026-11-29-05:35 (RUFU-771):
 * The refusal lives here rather than inline because `execute-workflow-step.ts` sat at 1979 lines against the
 * 2000-line guardrail (`scripts/check-file-line-count.mjs`) before this task began: an inline 43-line block
 * would have been the change that pushed a clean file over the cap. The call site keeps the decision it owns
 * (whether the allowlist is live for this step) and this module owns the diagnostic, the card History line,
 * and the typed graph value.
 */
export async function refuseMalformedReviewMetadata(
  decision: ReadonlyMcpAllowlistDecision,
  params: {
    stepName: string;
    taskId: string;
    /** Card History writer; the refusal must not be lost to a silent drop, so a throwing sink propagates. */
    log: (message: string) => unknown;
  },
): Promise<WorkflowStepOutcome | null> {
  if (decision.rejectedCount === 0) return null;

  const field = decision.field ?? READONLY_MCP_SERVERS_FIELD;
  const diagnostic = `${params.stepName} refused: ${decision.diagnostic}.`
    + " Repair the workflow definition or this task's persisted step metadata; Fusion will not replan"
    + " or spend a retry budget on a refusal that only a data repair can clear.";
  await Promise.resolve(params.log(
    `[pre-merge] ${params.stepName} refused malformed persisted metadata: field ${field} carries `
    + `${decision.rejectedCount} unusable element(s); the card is held for operator repair`,
  ));
  return {
    success: false,
    error: diagnostic,
    output: diagnostic,
    notes: diagnostic,
    failureValue: workflowMetadataInvalidValue(field, decision.rejectedCount),
  };
}
