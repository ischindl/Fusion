/**
 * FNXC:CodeOrganization 2026-08-03-13:45:
 * Pure workflow remediation scope-guard builder peeled from TaskExecutor (U4).
 */
import type { Task } from "@fusion/core";
/*
 * FNXC:ReviewInputTypeSafety 2026-11-29-06:25 (RUFU-771): shared tolerant parser for a persisted JSON
 * string list (see json-string-list.ts for why the typed `string[]` cannot be trusted).
 */
import { parseTrimmedStringList } from "./json-string-list.js";
import {
  extractPromptListEntries,
  extractPromptSection,
} from "./prompt-derived-eligibility.js";

export function buildWorkflowFailureScopeGuard(task: Task, promptContent: string): string {
  const promptScopeEntries = extractPromptListEntries(extractPromptSection(promptContent, "File Scope"));
  const metadataScope = Array.isArray(task.sourceMetadata?.fileScope)
    ? task.sourceMetadata.fileScope.filter((entry): entry is string => typeof entry === "string")
    : [];
  /*
   * FNXC:ReviewInputTypeSafety 2026-11-29-06:25 (RUFU-771):
   * The filter above already prevented the TypeError, but it prevented it by SILENTLY DROPPING entries,
   * which is the other half of the defect: a remediation run reading
   * `**Declared File Scope:** <shorter list>` is being handed a boundary that looks complete and is not.
   * The count is therefore measured and named in the emitted guard, and a malformed metadata list may
   * not contribute a partial list at all — the generic (scope-free) guard is emitted instead, which
   * widens no authority and states why nothing was listed.
   *
   * Well-formed metadata keeps producing the byte-identical guard this function shipped before: the
   * untrimmed `metadataScope` values still feed `declaredScope` exactly as they did.
   */
  const malformedMetadataScopeCount = parseTrimmedStringList(task.sourceMetadata?.fileScope).rejectedCount;
  const declaredScope = Array.from(new Set([
    ...promptScopeEntries,
    ...(malformedMetadataScopeCount > 0 ? [] : metadataScope),
  ].map((entry) => entry.trim()).filter(Boolean)));
  /*
   * FNXC:WorkflowRemediationScope 2026-06-29-13:56:
   * Review remediation must not let one task silently implement unrelated behavior. If reviewer feedback points outside the declared File Scope, the executor should remove/split the unrelated work instead of expanding the task, while still allowing already-scoped fixes to proceed automatically.
   */
  if (declaredScope.length === 0) {
    return [
      "**Scope Guard:** Keep remediation limited to this task's stated mission and existing implementation surface. If the feedback requires unrelated behavior, remove or split that work instead of implementing it here.",
      ...(malformedMetadataScopeCount > 0
        ? [`Malformed task metadata: "sourceMetadata.fileScope" carries ${malformedMetadataScopeCount} element(s) that are not strings, so no declared scope could be listed here. Operator repair is required.`]
        : []),
    ].join("\n");
  }
  return [
    "**Scope Guard:** Treat the declared File Scope as the remediation boundary. Fix only the scoped files unless PROMPT.md already authorizes a scope expansion. If the feedback requires unrelated behavior outside this scope, remove those unrelated changes or split them into a separate task instead of implementing them here.",
    "",
    "**Declared File Scope:**",
    ...declaredScope.map((entry) => `- ${entry}`),
  ].join("\n");
}
