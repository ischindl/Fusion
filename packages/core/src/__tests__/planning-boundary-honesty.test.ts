/**
 * RUFU-792 — the planning lane must declare one honest marker when it cannot measure a verification baseline.
 *
 * FNXC:PlanningBoundaryHonesty 2026-11-24-23:50:
 * Measured on two planning sessions: RUFU-790 delivered a 313-line PROMPT.md whose verification step stayed
 * unmeasured and unlabelled, and RUFU-791 ended with its own note that tests could not be verified. Neither
 * was lying; both simply had no sanctioned way to say "this lane could not measure it", so Plan Review could
 * not tell an environment limit from planner laziness — which is the distinction review exists to make. The
 * neighbouring `upstream-pending-verification` marker in AGENTS.md covers external-integration evidence only
 * and says nothing about a test baseline, so there was genuinely no vocabulary to reuse.
 *
 * These tests pin the SINGLE source of that phrase. It lives in `@fusion/core` rather than in the engine
 * because two lanes read it: planning writes it, Plan Review adjudicates it. On either side alone the other
 * would paraphrase it, and a paraphrase is exactly the failure this card removes — hence the exact-string and
 * occurs-once assertions below rather than a looser "mentions the baseline" check.
 */
import { describe, expect, it } from "vitest";
import {
  PLANNING_COMPLETENESS_POLICY,
  PLANNING_READ_ONLY_BOUNDARY_CONTRACT,
  PLAN_REVIEW_COMPLETENESS_POLICY,
  UNVERIFIED_VERIFICATION_BASELINE_MARKER,
  formatPlanningWorkspaceBoundarySection,
} from "../agents/planning-review-policy.js";

/** The literal the operator, the planner, and Plan Review all match on. Pinned, not derived. */
const MARKER_LITERAL = "Verification baseline: unverified (planning lane, read-only boundary)";
/** The phrase `triage-planning-prompt-single-source.test.ts` refuses anywhere in a planning request. */
const FORBIDDEN_PROMPT_PHRASE = "exactly once";

/**
 * Lengths of the two policy strings on the pre-RUFU-792 commit, read with
 * `git show HEAD:packages/core/src/agents/planning-review-policy.ts` and measured as 1 944 and 3 180
 * characters. They are floors, so an appended clause cannot quietly have been traded for an older one.
 */
const PRE_RUFU_792_LENGTHS = { planning: 1944, planReview: 3180 } as const;

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("UNVERIFIED_VERIFICATION_BASELINE_MARKER", () => {
  it("is the literal the operator named, with no trailing punctuation to break a grep", () => {
    expect(UNVERIFIED_VERIFICATION_BASELINE_MARKER).toBe(MARKER_LITERAL);
  });

  it("is read by both completeness policies, once each, so planner and reviewer cannot drift", () => {
    for (const [name, policy] of [
      ["PLANNING_COMPLETENESS_POLICY", PLANNING_COMPLETENESS_POLICY],
      ["PLAN_REVIEW_COMPLETENESS_POLICY", PLAN_REVIEW_COMPLETENESS_POLICY],
    ] as const) {
      expect(policy, `${name} must carry the marker`).toContain(MARKER_LITERAL);
      expect(countOccurrences(policy, MARKER_LITERAL), `${name} must not restate the marker`).toBe(1);
    }
  });
});

describe("PLANNING_READ_ONLY_BOUNDARY_CONTRACT", () => {
  it("names both refused arms, the five usable readers, and the publication surfaces", () => {
    expect(PLANNING_READ_ONLY_BOUNDARY_CONTRACT.refusedTools).toEqual(["bash", "fn_run_verification"]);
    expect(PLANNING_READ_ONLY_BOUNDARY_CONTRACT.usableTools).toEqual(["read", "grep", "find", "ls", "glob"]);
    expect(PLANNING_READ_ONLY_BOUNDARY_CONTRACT.publicationSurfaces).toEqual([
      "fn_task_prompt_write",
      "fn_task_document_write",
    ]);
  });

  it("binds its consequence to the marker, so the contract cannot describe a different remedy", () => {
    expect(PLANNING_READ_ONLY_BOUNDARY_CONTRACT.consequence).toContain(MARKER_LITERAL);
    expect(PLANNING_READ_ONLY_BOUNDARY_CONTRACT.consequence).toContain("can be measured in this lane");
  });
});

describe("formatPlanningWorkspaceBoundarySection", () => {
  const section = formatPlanningWorkspaceBoundarySection();

  it("declares the boundary under its own heading", () => {
    expect(section).toContain("## Planning Workspace Boundary");
  });

  it("names every tool the lane refuses and every tool the lane keeps", () => {
    for (const refused of PLANNING_READ_ONLY_BOUNDARY_CONTRACT.refusedTools) {
      expect(section, `refused arm ${refused} must be declared`).toContain(refused);
    }
    for (const usable of PLANNING_READ_ONLY_BOUNDARY_CONTRACT.usableTools) {
      expect(section, `usable tool ${usable} must be declared`).toContain(usable);
    }
    for (const surface of PLANNING_READ_ONLY_BOUNDARY_CONTRACT.publicationSurfaces) {
      expect(section, `publication surface ${surface} must be declared`).toContain(surface);
    }
  });

  it("carries the marker literally, on its own line, so the declaration and the promise are one string", () => {
    expect(section).toContain(MARKER_LITERAL);
    expect(section.split("\n")).toContain(MARKER_LITERAL);
  });

  it("stays clear of the phrase the planning request forbids", () => {
    expect(section).not.toContain(FORBIDDEN_PROMPT_PHRASE);
  });

  it("still demands concrete commands, so honesty never becomes vagueness", () => {
    expect(section).toContain("observable result");
    expect(section).toContain("Do not write that a command passed");
  });

  it("takes no input, so it can never become per-request prompt-volatile state", () => {
    expect(formatPlanningWorkspaceBoundarySection.length).toBe(0);
    expect(section).toBe(formatPlanningWorkspaceBoundarySection());
  });
});

describe("completeness policies still carry what they carried", () => {
  /*
   * The premise-kind census (`plan-premises.test.ts`) reads clause 6 of the planning policy and clause 3 of
   * the review policy, and `agent-prompts.test.ts` caps the FAST prompt by comparing it to the standard one.
   * This card appends clauses only, so the pre-existing anchors below must survive: if one of them ever
   * fails, an append turned into a rewrite of text another guard depends on.
   */
  it("keeps the anchors the premise-kind census and the fast-prompt cap depend on", () => {
    expect(PLANNING_COMPLETENESS_POLICY).toContain("## Mandatory Planning Completeness Procedure");
    expect(PLANNING_COMPLETENESS_POLICY).toContain("Add a mandatory `## Plan Premises` section");
    expect(PLANNING_COMPLETENESS_POLICY).toContain("On a revision, treat the cumulative revision ledger");
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("## Mandatory Plan Review Procedure");
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("Validate `## Plan Premises`");
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("APPROVE when the plan is executable");
  });

  it("grew rather than swapped: both procedures cleared their pre-card length", () => {
    expect(PLANNING_COMPLETENESS_POLICY.length).toBeGreaterThan(PRE_RUFU_792_LENGTHS.planning);
    expect(PLAN_REVIEW_COMPLETENESS_POLICY.length).toBeGreaterThan(PRE_RUFU_792_LENGTHS.planReview);
  });

  it("states the boundary clause in the words this card owes: unverified, do not, and REVISE", () => {
    for (const keyword of ["unverified", "do not", "REVISE"]) {
      expect(PLANNING_COMPLETENESS_POLICY.toLowerCase(), `planning clause names ${keyword}`)
        .toContain(keyword.toLowerCase());
      expect(PLAN_REVIEW_COMPLETENESS_POLICY.toLowerCase(), `review clause names ${keyword}`)
        .toContain(keyword.toLowerCase());
    }
    expect(PLANNING_COMPLETENESS_POLICY).toContain("read-only workspace boundary as deliberate");
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("honest documentation of a lane limit");
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("Do not REVISE merely because a baseline is unverified");
    // The three cases that still earn a REVISE, named rather than implied.
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("asserts measured results it cannot substantiate");
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("omitting that marker");
    expect(PLAN_REVIEW_COMPLETENESS_POLICY).toContain("without concrete commands and expected results");
  });
});
