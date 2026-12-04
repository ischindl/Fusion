import { describe, expect, it } from "vitest";
import { findPlanPremisesContractViolation, parsePlanPremises, PLAN_PREMISE_KINDS, PLAN_PREMISES_BULLETS_ONLY_RULE } from "../planner/plan-premises.js";
import { ORIGINAL_DESCRIPTION_END_MARKER, ORIGINAL_DESCRIPTION_START_MARKER } from "../tasks/original-description-policy.js";
import { PLANNING_COMPLETENESS_POLICY, PLAN_REVIEW_COMPLETENESS_POLICY } from "../agents/planning-review-policy.js";
import { BUILTIN_AGENT_PROMPTS } from "../agents/agent-prompts.js";

describe("parsePlanPremises", () => {
  it("parses every closed premise kind and preserves unicode literals", () => {
    const result = parsePlanPremises(`# Task\n\n## Plan Premises\n\n- {"kind":"file-exists","path":"src/a.ts"}\n- {"kind":"file-absent","path":"src/old.ts"}\n- {"kind":"text-present","path":"src/a.ts","literal":"réglage réglage"}\n- {"kind":"text-absent","path":"src/a.ts","literal":"removed"}\n\n## Steps\n`);
    expect(result).toEqual({ ok: true, premises: [
      { kind: "file-exists", path: "src/a.ts" },
      { kind: "file-absent", path: "src/old.ts" },
      { kind: "text-present", path: "src/a.ts", literal: "réglage réglage" },
      { kind: "text-absent", path: "src/a.ts", literal: "removed" },
    ] });
  });

  /*
  FNXC:PlanPremises 2026-09-16-02:49:
  RUFU-246 extends the rejection table with a detail expectation: the release door surfaces the
  `invalid-contract` detail verbatim as the refusal reason, so each line-level failure must name
  the offending line — an unlocated detail is what let the STAS-208 loop re-emit the identical
  rejected line every replan pass. The HTML-comment rows pin the spec-authoring hazard that
  blocked RUFU-246 revision 4: a "tolerated annotation" line inside `## Plan Premises` is a
  release veto, not a nit — the grammar admits only `- {json}` bullets.
  */
  it.each([
    ["missing section", "# Task\n## Steps", "missing-section", "PROMPT.md is missing ## Plan Premises"],
    ["empty section", "## Plan Premises\n\n## Steps", "empty-section", "## Plan Premises must contain at least one premise"],
    ["free prose", "## Plan Premises\nRun grep now", "invalid-line", "Plan Premises line 2 must be one JSON object bullet"],
    ["command bullet", "## Plan Premises\n- grep -q token src/a.ts", "invalid-line", "Plan Premises line 2 must be one JSON object bullet"],
    ["invalid JSON", "## Plan Premises\n- {kind:file-exists}", "invalid-json", "Plan Premises line 2 is not valid JSON"],
    ["HTML comment before a valid bullet", "## Plan Premises\n<!-- verify: run grep -q token src/a.ts -->\n- {\"kind\":\"file-exists\",\"path\":\"src/a.ts\"}", "invalid-line", "Plan Premises line 2 must be one JSON object bullet"],
    ["HTML comment after a valid bullet", "## Plan Premises\n- {\"kind\":\"file-exists\",\"path\":\"src/a.ts\"}\n<!-- note -->", "invalid-line", "Plan Premises line 3 must be one JSON object bullet"],
    ["unknown kind", "## Plan Premises\n- {\"kind\":\"shell\",\"path\":\"src/a.ts\"}", "invalid-premise", "Plan Premises line 2 is not an allowed atomic premise"],
    ["extra key", "## Plan Premises\n- {\"kind\":\"file-exists\",\"path\":\"src/a.ts\",\"command\":\"rm -rf .\"}", "invalid-premise", undefined],
    ["empty literal", "## Plan Premises\n- {\"kind\":\"text-present\",\"path\":\"src/a.ts\",\"literal\":\"\"}", "invalid-premise", undefined],
    ["absolute path", "## Plan Premises\n- {\"kind\":\"file-exists\",\"path\":\"/etc/passwd\"}", "invalid-premise", undefined],
    ["traversal", "## Plan Premises\n- {\"kind\":\"file-exists\",\"path\":\"src/../secret\"}", "invalid-premise", undefined],
    ["glob", "## Plan Premises\n- {\"kind\":\"file-exists\",\"path\":\"src/*.ts\"}", "invalid-premise", undefined],
  ] as Array<[string, string, string, string | undefined]>)("rejects %s", (_name, prompt, reason, detail) => {
    const result = parsePlanPremises(prompt);
    expect(result).toMatchObject({ ok: false, reason });
    if (!result.ok && detail) expect(result.detail).toBe(detail);
  });
});

/*
FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
The parser reads the section the planner authored, never the copy of the operator's request.
`## Plan Premises` is a known generated-plan section, and a generated spec repeats the operator's request
verbatim inside the `<!-- fusion-original-description:start -->` ... `:end -->` region, so an operator who
pastes a plan-like document puts a second `## Plan Premises` heading above the authored one. Before this
change first-match scanning read only that quoted copy: RUFU-679 carried two `- {"premise":...}` bullets at
line 60 inside its intake block while its real section sat at line 90 with four valid bullets, and the card
was refused `invalid-premise` forever because its own `text-absent` premises re-verified each pass that the
quoted defect was still unrepaired. `## What This Delivers` is the accepted marker successor the region
resolver terminates on, so the fixture below resolves the same way a generated spec does.
*/
describe("parsePlanPremises reads the authored section, not the verbatim intake block", () => {
  /** The two intake bullets RUFU-679 measured, in the foreign `premise`/`confidence`/`verification` shape. */
  const INTAKE_SHADOW_BULLETS = [
    '- {"premise":"every pass installs a new continuation row, so deferring the previous one cannot stop the loop","confidence":"high","verification":"46 ghost rows after restart"}',
    '- {"premise":"listDueWorkflowWorkItems is the only reader of retry_after","confidence":"high","verification":"no next_check_at column in the schema"}',
  ].join("\n");

  /** A generated spec whose intake block quotes a plan-like document, authored section below the marker. */
  function specWithIntakeShadow(authoredSection: string, intakeBullets = INTAKE_SHADOW_BULLETS): string {
    return [
      "# Fix the capacity re-dispatch loop",
      "",
      "## Original Description",
      ORIGINAL_DESCRIPTION_START_MARKER,
      "",
      "Pasted from the previous attempt's spec:",
      "",
      "## Plan Premises",
      "",
      intakeBullets,
      "",
      ORIGINAL_DESCRIPTION_END_MARKER,
      "",
      "## What This Delivers",
      "",
      "A card waiting for a slot stops restarting its workflow every pass.",
      "",
      authoredSection,
      "",
      "## Steps",
      "",
      "### Step 0: Preflight",
      "",
      "Read the touched files.",
    ].join("\n");
  }

  const VALID_AUTHORED_SECTION = [
    "## Plan Premises",
    "",
    '- {"kind":"text-present","path":"packages/engine/src/workflow-column-boundary-hooks.ts","literal":"waitReason"}',
    '- {"kind":"text-present","path":"packages/core/src/task-store/workflow-workitems-ops-2.ts","literal":"workflow-role-pool-%"}',
    '- {"kind":"file-exists","path":"packages/engine/src/workflows/stranded-continuation-reclaim.ts"}',
  ].join("\n");

  it("reads the authored bullets when the intake block quotes its own Plan Premises section", () => {
    const result = parsePlanPremises(specWithIntakeShadow(VALID_AUTHORED_SECTION));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Only the authored facts survive; neither quoted intake bullet is in the list.
    expect(result.premises).toEqual([
      { kind: "text-present", path: "packages/engine/src/workflow-column-boundary-hooks.ts", literal: "waitReason" },
      { kind: "text-present", path: "packages/core/src/task-store/workflow-workitems-ops-2.ts", literal: "workflow-role-pool-%" },
      { kind: "file-exists", path: "packages/engine/src/workflows/stranded-continuation-reclaim.ts" },
    ]);
    expect(JSON.stringify(result.premises)).not.toContain("confidence");
  });

  it("refuses a malformed AUTHORED section even when the quoted intake copy is well formed", () => {
    // The sibling direction: the intake block quotes a VALID-looking section, so a parser that still took
    // the first match would release this card on the operator's quoted facts while its own contract is broken.
    const prompt = specWithIntakeShadow(
      ["## Plan Premises", "", "- the loop is caused by the reclaim sweep"].join("\n"),
      '- {"kind":"file-exists","path":"packages/engine/src/self-healing.ts"}',
    );
    const result = parsePlanPremises(prompt);
    expect(result).toMatchObject({ ok: false, reason: "invalid-line" });
    if (result.ok) return;
    // Masking (not stripping) is what keeps this number true: the authored bullet sits on line 20 of the
    // file an operator opens, which is the line the refusal must send the planner to.
    expect(result.detail).toBe("Plan Premises line 20 must be one JSON object bullet");
  });

  it("keeps naming the authored line number for a foreign-shaped bullet inside a marked region", () => {
    const prompt = specWithIntakeShadow([
      "## Plan Premises",
      "",
      '- {"premise":"the reclaim sweep re-queues the hold","confidence":"high"}',
    ].join("\n"));
    const result = parsePlanPremises(prompt);
    expect(result).toMatchObject({ ok: false, reason: "invalid-premise" });
    if (result.ok) return;
    expect(result.detail).toBe("Plan Premises line 21 is not an allowed atomic premise");
  });

  it("reports missing and empty authored sections as vacuous even when the intake block has bullets", () => {
    // RUFU-727 keeps these vacuous: they release rather than refuse, and masking must not turn a quoted
    // intake section into an authored one.
    const noAuthoredSection = specWithIntakeShadow("## Completion Criteria\n\n- The loop stops.");
    expect(parsePlanPremises(noAuthoredSection)).toMatchObject({ ok: false, reason: "missing-section" });
    expect(parsePlanPremises(specWithIntakeShadow("## Plan Premises\n\n## Completion Criteria")))
      .toMatchObject({ ok: false, reason: "empty-section" });
  });

  it("stays byte-identical for a document with no resolvable intake region", () => {
    const unmarked = "## Plan Premises\nRun grep now\n";
    expect(parsePlanPremises(unmarked)).toEqual(parsePlanPremises(unmarked));
    expect(parsePlanPremises(unmarked)).toMatchObject({ ok: false, reason: "invalid-line", detail: "Plan Premises line 2 must be one JSON object bullet" });
  });

  it("masks the intake region under CRLF line endings too", () => {
    const lf = specWithIntakeShadow(VALID_AUTHORED_SECTION).replace(/\n/g, "\r\n");
    const result = parsePlanPremises(lf);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.premises).toHaveLength(3);
  });

  it("exposes one contract predicate that refuses the authored defect and stays quiet when vacuous", () => {
    expect(findPlanPremisesContractViolation(specWithIntakeShadow(VALID_AUTHORED_SECTION))).toBeNull();
    expect(findPlanPremisesContractViolation(specWithIntakeShadow("## Plan Premises\n\n## Steps"))).toBeNull();
    expect(findPlanPremisesContractViolation("# no premises here")).toBeNull();
    const violation = findPlanPremisesContractViolation(specWithIntakeShadow([
      "## Plan Premises",
      "",
      "- note: check the sweep",
    ].join("\n")));
    expect(violation).toEqual({ reason: "invalid-line", detail: "Plan Premises line 21 must be one JSON object bullet" });
  });
});

/*
FNXC:PlanPremises 2026-09-16-02:49:
RUFU-246 Step 1 requires the premise-kind lists to agree: the parser's PLAN_PREMISE_KINDS is the
grammar the release-door checker enforces, while the planning/plan-review policy prompts and the
default triage prompt are what authors actually see. A kind offered by a prompt but unenforced
(or enforced but unlisted) is a silent contract break, so the exported policy text must enumerate
every parser kind. The fast-triage lane is intentionally excluded: it skips specification planning,
and cards without premises release through the premise-free path.
*/
describe("plan-premise authoring surfaces", () => {
  it("state the bullets-only rule through one shared exported string", () => {
    /*
    RUFU-651's failure mode was three hand-maintained copies of one rule drifting apart, and RUFU-894 is the same
    defect at a different section: the planner wrote a note inside `## Plan Premises` because nothing that teaches
    the section's shape had ever said a note is not a bullet. Every surface that teaches the shape now interpolates
    `PLAN_PREMISES_BULLETS_ONLY_RULE`, so the wording cannot fork and this assertion fails the fork.
    */
    const defaultTriage = BUILTIN_AGENT_PROMPTS.find((template) => template.id === "default-triage");
    expect(defaultTriage).toBeDefined();
    const surfaces: Array<[string, string]> = [
      ["PLANNING_COMPLETENESS_POLICY", PLANNING_COMPLETENESS_POLICY],
      ["PLAN_REVIEW_COMPLETENESS_POLICY", PLAN_REVIEW_COMPLETENESS_POLICY],
      ["default-triage PROMPT.md template", defaultTriage?.prompt ?? ""],
    ];
    for (const [name, text] of surfaces) {
      expect(text, `${name} must state the bullets-only rule`).toContain(PLAN_PREMISES_BULLETS_ONLY_RULE);
    }
    /*
    The fast lane carries none of it and must not: its resolved prompt sits close to the character budget that
    keeps fast planning from growing back into full planning, so the rule reaches that lane through the
    refusal channels (`spec-validation/plan-premise-grammar.ts` and the `invalid-plan-premises` write guidance,
    both pinned in `packages/engine/src/__tests__/spec-validation-plan-premise-grammar.test.ts`).

    FNXC:FastPlanningPrompt 2026-12-04-01:14 (RUFU-1320): this guard asserted 7500 while the budget the repo
    actually adopted is 7600. RUFU-564 moved `agent-prompts.test.ts` to 7600 and recorded the reason (an
    upstream-matching duplicate-check sentence cost 35 bytes over a round number, and "the budget is the
    thing that was wrong, not the sentence"), but this second guard of the same quantity was left behind, so
    it measured RED on `main` at 7535 characters before this card changed anything. Two guards on one
    quantity disagreeing is the drift, not the prompt: 7500 is corrected to the adopted 7600 here. The
    semantic cap is untouched and lives next door - `agent-prompts.test.ts` also asserts the fast prompt is
    under a third of the standard one, which is what actually keeps the lane compact. Measured after
    RUFU-1320's dangling-reference reword (+11 characters): 7546.
    */
    const fastTriage = BUILTIN_AGENT_PROMPTS.find((template) => template.id === "default-triage-fast");
    expect(fastTriage?.prompt ?? "").not.toContain(PLAN_PREMISES_BULLETS_ONLY_RULE);
    expect(fastTriage?.prompt.length ?? 0).toBeLessThan(7600);
  });

  it("enumerate exactly the premise kinds the parser and checker accept", () => {
    expect([...PLAN_PREMISE_KINDS].sort()).toEqual(["file-absent", "file-exists", "text-absent", "text-present"]);
    const defaultTriage = BUILTIN_AGENT_PROMPTS.find((template) => template.id === "default-triage");
    expect(defaultTriage).toBeDefined();
    const surfaces: Array<[string, string]> = [
      ["PLANNING_COMPLETENESS_POLICY", PLANNING_COMPLETENESS_POLICY],
      ["PLAN_REVIEW_COMPLETENESS_POLICY", PLAN_REVIEW_COMPLETENESS_POLICY],
      ["default-triage prompt", defaultTriage?.prompt ?? ""],
    ];
    for (const [name, text] of surfaces) {
      for (const kind of PLAN_PREMISE_KINDS) {
        expect(text, `${name} must enumerate the ${kind} premise kind`).toContain(kind);
      }
    }
  });
});
