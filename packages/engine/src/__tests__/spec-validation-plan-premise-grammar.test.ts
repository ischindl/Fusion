import { describe, expect, it } from "vitest";
import {
  PLAN_PREMISE_GRAMMAR_FAILURE_REASONS,
  detectUnparseablePlanPremises,
  formatPlanPremiseGrammarDiagnostic,
} from "../spec-validation/plan-premise-grammar.js";
import { PLAN_PREMISES_BULLETS_ONLY_RULE } from "@fusion/core";

/*
FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
The three shapes below are the measured corpus. RUFU-1100 and RUFU-1148 were refused by the RELEASE
door on 2026-11-21 (line 116 and line 90 respectively) for shapes the planner itself emitted, and the
HTML-comment shape has been a core unit case (`plan-premises.test.ts`, "HTML comment before a valid
bullet") with no planning-level equivalent until now. The vacuous-pass rows matter as much as the
refusal rows: they are the RUFU-246 discipline that keeps ~445 premises-free specs releasable.
*/

const VALID_BULLET = '{"kind":"file-exists","path":"packages/core/src/planner/plan-premises.ts"}';

/** Shape (a): RUFU-1100 — a non-blank prose sentence directly after the heading. */
const PROSE_INTRO = [
  "# Task",
  "",
  "## Plan Premises",
  "",
  "These facts were verified against the repository before planning.",
  `- ${VALID_BULLET}`,
  "",
  "## Steps",
  "",
].join("\n");

/** Shape (b): RUFU-1148 — every premise wrapped in backticks. */
const BACKTICK_WRAPPED = [
  "# Task",
  "",
  "## Plan Premises",
  "",
  "- `{\"kind\":\"file-exists\",\"path\":\"packages/core/src/planner/plan-premises.ts\"}`",
  "- `{\"kind\":\"text-present\",\"path\":\"packages/core/src/planner/plan-premises.ts\",\"literal\":\"export function parsePlanPremises\"}`",
  "",
  "## Steps",
  "",
].join("\n");

/** Shape (c): an HTML comment inside the section beside a valid bullet. */
const HTML_COMMENT = [
  "# Task",
  "",
  "## Plan Premises",
  "",
  "<!-- verified with grep on 2026-11-21 -->",
  `- ${VALID_BULLET}`,
  "",
  "## Steps",
  "",
].join("\n");

const WELL_FORMED = [
  "# Task",
  "",
  "## Mission",
  "",
  "Do the thing.",
  "",
  "## Plan Premises",
  "",
  `- ${VALID_BULLET}`,
  `- {"kind":"text-present","path":"packages/core/src/planner/plan-premises.ts","literal":"export function parsePlanPremises"}`,
  "",
  "## Steps",
  "",
].join("\n");

describe("detectUnparseablePlanPremises", () => {
  it.each([
    ["prose sentence after the heading (RUFU-1100's shape)", PROSE_INTRO, "invalid-line"],
    ["backtick-wrapped bullets (RUFU-1148's shape)", BACKTICK_WRAPPED, "invalid-line"],
    ["an HTML comment inside the section", HTML_COMMENT, "invalid-line"],
    ["a bullet that is not valid JSON", "## Plan Premises\n- {kind:file-exists}\n\n## Steps\n", "invalid-json"],
    ["a disallowed premise kind", '## Plan Premises\n- {"kind":"shell","path":"App.tsx"}\n\n## Steps\n', "invalid-premise"],
    ["an extra key on an otherwise valid premise", '## Plan Premises\n- {"kind":"file-exists","path":"a.ts","command":"rm -rf ."}\n\n## Steps\n', "invalid-premise"],
    ["a glob path", '## Plan Premises\n- {"kind":"file-exists","path":"src/*.ts"}\n\n## Steps\n', "invalid-premise"],
  ] as const)("refuses %s", (_label, prompt, reason) => {
    const finding = detectUnparseablePlanPremises(prompt);
    expect(finding).not.toBeNull();
    expect(finding!.reason).toBe(reason);
    expect(finding!.detail).toMatch(/line \d+/);
    expect(PLAN_PREMISE_GRAMMAR_FAILURE_REASONS).toContain(finding!.reason);
  });

  it.each([
    ["a well-formed section", WELL_FORMED],
    ["no `## Plan Premises` heading at all", "# Task\n\n## Mission\n\nDo it.\n\n## Steps\n"],
    ["an empty section (heading, next heading, nothing between)", "## Plan Premises\n\n## Steps\n"],
    ["a section holding only blank lines", "## Plan Premises\n\n\n   \n## Steps\n"],
    ["an empty section that is the last section", "# Task\n\n## Plan Premises\n"],
  ] as const)("releases %s with no refusal", (_label, prompt) => {
    expect(detectUnparseablePlanPremises(prompt)).toBeNull();
  });

  it("answers synchronously, so a seam can call it inline in a validation path", () => {
    const answer = detectUnparseablePlanPremises(PROSE_INTRO);
    expect(answer).not.toBeInstanceOf(Promise);
    expect(typeof answer).toBe("object");
  });

  it("reports the absolute document line, the same number the release door reports", () => {
    const finding = detectUnparseablePlanPremises(PROSE_INTRO);
    // Line 5 of the document is the prose sentence, counted from the top of PROMPT.md and not
    // from the heading, which is what makes the number actionable in the file the planner holds.
    expect(finding!.detail).toBe("Plan Premises line 5 must be one JSON object bullet");
    expect(detectUnparseablePlanPremises(BACKTICK_WRAPPED)!.detail).toContain("line 5");
  });

  it("is byte-stable for identical bytes, because the RUFU-485 episode identity is the diagnostic", () => {
    const first = formatPlanPremiseGrammarDiagnostic(detectUnparseablePlanPremises(HTML_COMMENT)!);
    const second = formatPlanPremiseGrammarDiagnostic(detectUnparseablePlanPremises(HTML_COMMENT)!);
    expect(first).toBe(second);
  });
});

describe("formatPlanPremiseGrammarDiagnostic", () => {
  it("carries the parser reason, the parser sentence, and the bullets-only remedy", () => {
    const finding = detectUnparseablePlanPremises(BACKTICK_WRAPPED)!;
    const diagnostic = formatPlanPremiseGrammarDiagnostic(finding);
    expect(diagnostic).toContain(finding.reason);
    expect(diagnostic).toContain(finding.detail);
    expect(diagnostic).toMatch(/line \d+/);
    expect(diagnostic).toContain("`- {");
    expect(diagnostic).toContain("backticks");
    expect(diagnostic).toContain("paragraph BEFORE the heading");
  });

  it("quotes the shared rule string, which is the only channel the fast-planning lane has for it", () => {
    /*
    FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
    `FAST_PLANNING_COMPLETENESS_POLICY` sits five characters under its 7 500-character cap, so it cannot state
    the bullets-only rule the way the standard planning prompt, the Plan Review criterion, and the PROMPT.md
    template do (all three pin that in `packages/core/src/__tests__/plan-premises.test.ts`). The fast lane
    therefore learns the rule here, at refusal time - and this assertion is what keeps that channel from
    drifting into a fourth hand-worded copy of the rule.
    */
    const finding = detectUnparseablePlanPremises(PROSE_INTRO)!;
    expect(formatPlanPremiseGrammarDiagnostic(finding)).toContain(PLAN_PREMISES_BULLETS_ONLY_RULE);
  });

  it("echoes no plan prose beyond the parser's own sentence", () => {
    const contaminated = [
      "## Plan Premises",
      "",
      "SECRET-INTAKE-SENTENCE that must never be reproduced by a diagnostic",
      "",
      "## Steps",
    ].join("\n");
    const diagnostic = formatPlanPremiseGrammarDiagnostic(detectUnparseablePlanPremises(contaminated)!);
    expect(diagnostic).not.toContain("SECRET-INTAKE-SENTENCE");
    expect(diagnostic).toContain("Plan Premises line 3");
  });
});
