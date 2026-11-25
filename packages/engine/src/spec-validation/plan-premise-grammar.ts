import { findPlanPremisesContractViolation, PLAN_PREMISES_BULLETS_ONLY_RULE, PLAN_PREMISES_CONTRACT_REASONS } from "@fusion/core";
import type { PlanPremisesContractReason } from "@fusion/core";

/*
FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
`## Plan Premises` has one grammar and one reader: `BULLET` in
`packages/core/src/planner/plan-premises.ts` (`^- (\{.*\})$`), Before this card, nothing that could tell a PLANNER asked that grammar whether it was satisfied: the only
two engine callers were the release door `checkPlanPremises`
(`packages/engine/src/execution/plan-premise-check.ts`), which refuses a card that is already planned, and
`plan-premise-shape.ts`, which DISCARDS an unparseable result (`detectSelfConsumingPremises` answers "no
findings" when `!parsed.ok`). Measured 2026-11-21 on two cards authored by
the planner in the same tick: RUFU-1100 carried a prose sentence directly after the section heading and
was refused at `Plan Premises line 116`; RUFU-1148 wrapped all seven premises in backticks and was
refused at line 90. Both specs were content-correct, both published as ready-looking `todo` cards with
`status` null and no `error`, and the only record of the cause was one History sentence the release door
wrote hours after the bytes were authored. The operator's remedy was shape-only.

This module is the missing planner-facing caller. It answers exactly one question — "can this premise
section be parsed at all?" — and is consulted by both seams the intake names: `fn_task_prompt_write`
(refuses while the planner still holds the turn, at zero budget cost) and
`TriageProcessor.validateGeneratedPrompt` (withholds the release for an artifact that reached disk by
finalization's raw write path). One detector, one verdict, so the two seams can never disagree.

What it must NOT refuse, and this is the rule that decides every premise seam: `parsePlanPremises` is
strict — it reports `missing-section` and `empty-section` as failures — while the release door passes
exactly those two reasons vacuously (RUFU-246, the pass-through at `plan-premise-check.ts:135`). A
planning seam that copied the PARSER instead of the door's pass-through would refuse the ~445 live
specs that state no premises and every writer fixture that submits a premises-free plan. The checker's
pass-through, not the parser's strictness, is therefore the contract copied here, and it lives here so
the door can stay byte-identical as defence in depth.
*/

/**
 * The parse reasons that mean "the section is written, but not in the bullet grammar".
 *
 * FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894): this is core's exported contract list, not a copy of it. The
 * list used to be typed out here beside a local re-call of `parsePlanPremises`, which is how a second gate
 * acquires a second opinion; the verdict now comes from `findPlanPremisesContractViolation`, the same predicate
 * the publication gate (`tasks/prompt-document-integrity.ts`) and the release door agree on.
 */
export const PLAN_PREMISE_GRAMMAR_FAILURE_REASONS = PLAN_PREMISES_CONTRACT_REASONS;

export type PlanPremiseGrammarFailureReason = PlanPremisesContractReason;

/** One grammar refusal: the parser's own reason plus its own `Plan Premises line N ...` sentence. */
export interface PlanPremiseGrammarFinding {
  readonly reason: PlanPremiseGrammarFailureReason;
  readonly detail: string;
}

/**
 * Can the `## Plan Premises` section be parsed at all?
 *
 * Returns `null` — nothing to refuse — for a well-formed section, for a MISSING heading, and for a
 * heading with no bullets: all three release as vacuously satisfied at every seam, per the note above.
 * Returns the parser's own `reason` and `detail` for the three grammar reasons.
 *
 * Synchronous, no IO, no git, no model, mirroring the sibling detectors in this directory, so any seam
 * can call it inline in a validation path. Blank lines inside the section are skipped by the parser, so
 * a blank-only "paragraph" is not a refusal — a stray-note repro must use a NON-blank line.
 */
export function detectUnparseablePlanPremises(promptContent: string): PlanPremiseGrammarFinding | null {
  const violation = findPlanPremisesContractViolation(promptContent);
  return violation ? { reason: violation.reason, detail: violation.detail } : null;
}

/**
 * The planner-facing sentence for one grammar refusal.
 *
 * It carries the parser's `reason` and its verbatim `Plan Premises line N ...` detail — the two facts
 * that make the refusal fixable — and names the shape to rewrite to. It echoes NOTHING else: no plan
 * prose, no section content, no offending line text. The parser's own sentence already names the line
 * number and nothing else does, so a diagnostic built here cannot leak spec content into a History
 * line, and a byte-stable answer for byte-stable input is what makes the RUFU-485 deterministic-rejection
 * episode identity (which IS the diagnostic) actually converge.
 *
 * FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151) — the two seams and the boundary between their
 * guidance. This sentence is TOOL-NEUTRAL on purpose, and the two seams wrap it with different advice
 * because they stand in different places:
 *
 * - `fn_task_prompt_write` (see `PLAN_PROMPT_WRITE_REFUSAL_GUIDANCE["invalid-plan-premises"]`) adds that
 *   NOTHING was persisted and that the fix is to call THIS TOOL again with the complete document, never a
 *   generic file write. It can say that because the planner still holds the turn, a retry is cheap, and the
 *   dangerous wrong move from inside a turn is reaching for a raw file write while the planning fence is up.
 * - `TriageProcessor.validateGeneratedPrompt` returns this string as-is. It must NOT name a tool: at that
 *   point the artifact already reached disk through finalization's raw write path, the planner turn is over,
 *   and the returned diagnostic is reused as the RUFU-485 rejection identity and as Plan Review repair
 *   feedback — a sentence telling a repair loop to call a tool it is not holding would be wrong for both.
 *
 * Do not consolidate the two into one sentence: the tool-specific half is wrong at the validator and the
 * validator's silence about the write surface would leave a turn-holding planner to guess it.
 */
export function formatPlanPremiseGrammarDiagnostic(finding: PlanPremiseGrammarFinding): string {
  return [
    `REVISE — malformed \`## Plan Premises\` section (${finding.reason}): ${finding.detail}.`,
    "Fix the SHAPE, not the facts: every non-blank line between the `## Plan Premises` heading and the next `##` heading must be exactly one bullet of the form `- {\"kind\":\"file-exists\",\"path\":\"src/a.ts\"}` — the dash, one space, then a bare JSON object.",
    /*
    FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
    The rule sentence is the shared `PLAN_PREMISES_BULLETS_ONLY_RULE`, not a fourth hand-written copy of it.
    This is also the ONLY channel that teaches the rule to the fast-planning lane, whose prompt is five
    characters from its own 7 500 cap and therefore cannot hold it (see the note on
    `FAST_PLANNING_COMPLETENESS_POLICY`): the fast lane learns the shape at the moment a refusal makes it
    actionable.
    */
    `Do not wrap a bullet in backticks or put a shell command inside the section; ${PLAN_PREMISES_BULLETS_ONLY_RULE}. Re-emit the complete PROMPT.md after the fix.`,
  ].join(" ");
}
