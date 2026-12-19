/*
FNXC:WorkflowStepTimeoutLane 2026-11-18-02:25 (RUFU-684):
The lane vocabulary is the contract three consumers share — the executor's budget decision, the
`task:workflow-step-timeout` audit row, and the durable census. Each rule below is the lane a NAMED
surface must land in, taken from the card's Surface Enumeration, so a rename or a reordered rule that
silently moves a lane is caught here rather than in the middle of a review budget decision.
*/
import { describe, expect, it } from "vitest";
import {
  WORKFLOW_STEP_TIMEOUT_FLOOR_MS,
  WORKFLOW_STEP_TIMEOUT_LANES,
  asWorkflowStepTimeoutLane,
  classifyWorkflowPromptStepLane,
  isReviewTypePromptStep,
  resolveWorkflowStepTimeoutBudget,
} from "../workflows/workflow-step-timeout-lane.js";
import {
  DEFAULT_WORKFLOW_REVIEW_STEP_TIMEOUT_MS,
  DEFAULT_WORKFLOW_STEP_TIMEOUT_MS,
} from "../workflows/builtin-workflow-settings.js";
import {
  BROWSER_VERIFICATION_GROUP_ID,
  browserVerificationOptionalGroupNode,
} from "../workflows/builtin-browser-verification-group.js";

describe("classifyWorkflowPromptStepLane", () => {
  it("exposes the closed lane vocabulary the audit row and the census both spell", () => {
    expect(WORKFLOW_STEP_TIMEOUT_LANES).toEqual([
      "plan-review",
      "code-review",
      "browser-verification",
      "post-merge-verification",
      "completion-summary",
      "other-prompt-step",
    ]);
    expect(asWorkflowStepTimeoutLane("code-review")).toBe("code-review");
    expect(asWorkflowStepTimeoutLane("Code Review")).toBeNull();
    expect(asWorkflowStepTimeoutLane(undefined)).toBeNull();
  });

  it("resolves Plan Review from every shape a caller can hold", () => {
    expect(classifyWorkflowPromptStepLane({ nodeId: "graph:plan-review-step", name: "Plan Review" })).toBe("plan-review");
    expect(classifyWorkflowPromptStepLane({ name: "Plan Review" })).toBe("plan-review");
    expect(classifyWorkflowPromptStepLane({ stepId: "plan-review", name: "Spec Gate" })).toBe("plan-review");
    expect(classifyWorkflowPromptStepLane({ nodeId: "graph:plan-review-step", name: "Plan Review", phase: "pre-merge" })).toBe("plan-review");
  });

  it("resolves Code Review from group id, review kind, and authored name", () => {
    expect(classifyWorkflowPromptStepLane({ nodeId: "graph:code-review-step", name: "Code Review", optionalGroupId: "code-review" })).toBe("code-review");
    expect(classifyWorkflowPromptStepLane({ stepId: "code-review", name: "Code Review" })).toBe("code-review");
    expect(classifyWorkflowPromptStepLane({ stepId: "quality-gate", name: "Quality Gate", reviewKind: "code" })).toBe("code-review");
  });

  it("keeps the completion summary out of the review lanes", () => {
    expect(classifyWorkflowPromptStepLane({ nodeId: "graph:completion-summary", name: "Summarize the change" })).toBe("completion-summary");
    expect(classifyWorkflowPromptStepLane({ stepId: "completion-summary", name: "Completion summary" })).toBe("completion-summary");
    expect(classifyWorkflowPromptStepLane({ stepId: "completion-summary", name: "Completion Summary" })).toBe("completion-summary");
    expect(isReviewTypePromptStep({ stepId: "completion-summary", name: "Completion Summary" })).toBe(false);
  });

  it("names the post-merge validation surface from phase or from its authored name", () => {
    expect(classifyWorkflowPromptStepLane({ stepId: "post-merge-verification", name: "Post-merge verification", phase: "post-merge" })).toBe("post-merge-verification");
    // A History line carries a name and no phase; it must not become a different lane than the engine's verdict.
    expect(classifyWorkflowPromptStepLane({ name: "Post-merge verification" })).toBe("post-merge-verification");
    expect(classifyWorkflowPromptStepLane({ stepId: "verify-landed", name: "Landed build check", phase: "post-merge" })).toBe("other-prompt-step");
  });

  it("keeps every other prompt-mode step in the catch-all lane", () => {
    expect(classifyWorkflowPromptStepLane({ nodeId: "graph:docs-delivery", name: "Documentation & Delivery" })).toBe("other-prompt-step");
  });

  /*
   * FNXC:WorkflowStepTimeoutLane 2026-12-19-02:41 (RUFU-1107):
   * The pre-merge Browser Verification step is armed with the REVIEW budget (isReviewTypePromptStep
   * matches its group id, and its authored name matches REVIEW_TYPE_NAME_RE) but the classifier had no
   * branch for it, so its durable rows landed in other-prompt-step - the residual bucket RUFU-684
   * documents as non-review. These are the three shapes a caller actually holds: the engine's live
   * graph node, the census ledger row (stepId + name, no ids), and a History line (name only). Each
   * must resolve the lane whose budget was armed, not a residual label.
   */
  it("names the pre-merge Browser Verification lane in every caller shape and agrees with the armed knob", () => {
    const settings = { workflowStepTimeoutMs: 900_000, workflowReviewStepTimeoutMs: 1_800_000 };
    const shapes = [
      // Engine shape: live graph node with the owning optional group.
      { nodeId: "graph:browser-verification-step", stepId: "browser-verification", optionalGroupId: "browser-verification", name: "Browser Verification" },
      // Census ledger shape: persisted stepId + name, no nodeId/optionalGroupId.
      { stepId: "browser-verification", name: "Browser Verification" },
      // History-line shape: name only.
      { name: "Browser Verification" },
    ];
    for (const input of shapes) {
      expect(classifyWorkflowPromptStepLane(input)).toBe("browser-verification");
      expect(resolveWorkflowStepTimeoutBudget(settings, input)).toMatchObject({
        lane: "browser-verification",
        reviewType: true,
        knob: "workflowReviewStepTimeoutMs",
      });
    }
  });

  it("classifies the review-type predicate over the same surfaces, including author flags", () => {
    expect(isReviewTypePromptStep({ nodeId: "graph:code-review-step", name: "Code Review", optionalGroupId: "code-review" })).toBe(true);
    expect(isReviewTypePromptStep({ name: "Docs review" })).toBe(true);
    expect(isReviewTypePromptStep({ name: "Spec verification" })).toBe(true);
    expect(isReviewTypePromptStep({ name: "Ship it", reviewCanFixInline: true })).toBe(true);
    expect(isReviewTypePromptStep({ name: "Summarize the change" })).toBe(false);
  });

  /*
   * FNXC:WorkflowStepTimeoutLane 2026-12-19-02:41 (RUFU-1107):
   * The browser-verification branch sits AFTER the post-merge branch on purpose: a post-merge
   * validation surface is its own lane even if a custom author ever puts the browser-verification
   * group in a post-merge region.
   */
  it("keeps a post-merge validation surface in its own lane even when it carries the browser-verification group", () => {
    expect(classifyWorkflowPromptStepLane({ optionalGroupId: "browser-verification", name: "Browser Verification", phase: "post-merge" })).toBe("post-merge-verification");
  });

  /*
   * FNXC:WorkflowStepTimeoutLane 2026-12-19-02:41 (RUFU-1107):
   * The new branch matches the browser-verification name EXACTLY, never by prefix, so the built-in
   * remediation prompt nodes - whose names start with the same words - stay in the residual lane
   * and keep the budget they have today (review-ness there comes from the name predicate alone).
   */
  it("keeps the built-in remediation prompt nodes in the residual lane on the budget they have today", () => {
    const settings = { workflowStepTimeoutMs: 900_000, workflowReviewStepTimeoutMs: 1_800_000 };
    const cases = [
      { name: "Plan Replan", knob: "workflowStepTimeoutMs" },
      { name: "Browser Verification Remediation", knob: "workflowReviewStepTimeoutMs" },
      { name: "Verification remediation", knob: "workflowReviewStepTimeoutMs" },
      { name: "Code review remediation", knob: "workflowReviewStepTimeoutMs" },
      { name: "Code Review Remediation", knob: "workflowReviewStepTimeoutMs" },
    ];
    for (const { name, knob } of cases) {
      const input = { name };
      expect(classifyWorkflowPromptStepLane(input), name).toBe("other-prompt-step");
      expect(resolveWorkflowStepTimeoutBudget(settings, input).knob, name).toBe(knob);
    }
  });

  /*
   * FNXC:WorkflowStepTimeoutLane 2026-12-19-02:41 (RUFU-1107):
   * Drift guard: the classifier's DELIBERATE-LITERAL display name must equal the built-in's authored
   * node name, read from the authored node builder rather than from a second copy of the string.
   * A caller holding only the authored name (a History line) must land in the browser-verification
   * lane; if the module's literal drifts from the authored name, this classification fails. The
   * built-in is the parity oracle for its produced node bytes, so its name is pinned too.
   */
  it("drift guard: the classifier's name literal matches the built-in's authored node name", () => {
    const group = browserVerificationOptionalGroupNode("in-progress");
    const config = group.config ?? {};
    const authoredName = typeof config.name === "string" ? config.name : "";
    expect(authoredName).toBe("Browser Verification");
    const template = config.template as { nodes?: Array<{ config?: Record<string, unknown> }> } | undefined;
    expect(template?.nodes?.[0]?.config?.name).toBe(authoredName);
    expect(classifyWorkflowPromptStepLane({ name: authoredName })).toBe("browser-verification");
    expect(group.id).toBe(BROWSER_VERIFICATION_GROUP_ID);
    expect(WORKFLOW_STEP_TIMEOUT_LANES).toContain(BROWSER_VERIFICATION_GROUP_ID);
    expect(asWorkflowStepTimeoutLane(group.id)).toBe("browser-verification");
  });
});

describe("resolveWorkflowStepTimeoutBudget", () => {
  it("routes review lanes to the review knob and everything else to the shared knob", () => {
    const settings = { workflowStepTimeoutMs: 900_000, workflowReviewStepTimeoutMs: 1_800_000 };
    expect(resolveWorkflowStepTimeoutBudget(settings, { stepId: "code-review", name: "Code Review" })).toMatchObject({
      lane: "code-review",
      reviewType: true,
      knob: "workflowReviewStepTimeoutMs",
      timeoutMs: 1_800_000,
    });
    expect(resolveWorkflowStepTimeoutBudget(settings, { stepId: "completion-summary", name: "Completion Summary" })).toMatchObject({
      lane: "completion-summary",
      reviewType: false,
      knob: "workflowStepTimeoutMs",
      timeoutMs: 900_000,
    });
    expect(resolveWorkflowStepTimeoutBudget(settings, { nodeId: "graph:execute", name: "Implement" })).toMatchObject({
      lane: "other-prompt-step",
      timeoutMs: 900_000,
    });
  });

  it("falls back to each lane's code-owned default when nothing is stored", () => {
    expect(resolveWorkflowStepTimeoutBudget({}, { stepId: "plan-review", name: "Plan Review" })).toMatchObject({
      knob: "workflowReviewStepTimeoutMs",
      timeoutMs: DEFAULT_WORKFLOW_REVIEW_STEP_TIMEOUT_MS,
    });
    expect(resolveWorkflowStepTimeoutBudget({}, { nodeId: "graph:execute", name: "Implement" })).toMatchObject({
      knob: "workflowStepTimeoutMs",
      timeoutMs: DEFAULT_WORKFLOW_STEP_TIMEOUT_MS,
    });
    expect(resolveWorkflowStepTimeoutBudget(null, { stepId: "code-review", name: "Code Review" }).timeoutMs)
      .toBe(DEFAULT_WORKFLOW_REVIEW_STEP_TIMEOUT_MS);
  });

  /*
   * FNXC:WorkflowStepTimeoutLane 2026-11-19-07:10 (RUFU-684):
   * Not a hypothetical: the census re-run found two live boards that had already raised the SHARED knob to
   * rescue their reviews (2 700 s and 1 800 s). A review lane that read its own knob alone would arm those
   * cards at 1 800 s and shorten a review that today completes -- turning a shipped fix into a new source of
   * unreviewed merges. The review budget is therefore never below the shared budget.
   */
  it("never drops a review lane below a shared budget an operator already raised", () => {
    // Shared knob raised, review knob never configured: the shared value keeps bounding reviews.
    expect(resolveWorkflowStepTimeoutBudget({ workflowStepTimeoutMs: 2_700_000 }, { stepId: "code-review", name: "Code Review" }).timeoutMs)
      .toBe(2_700_000);
    // A review value smaller than an already-raised shared value does not shrink the lane.
    expect(resolveWorkflowStepTimeoutBudget(
      { workflowStepTimeoutMs: 2_700_000, workflowReviewStepTimeoutMs: 900_000 },
      { stepId: "plan-review", name: "Plan Review" },
    ).timeoutMs).toBe(2_700_000);
    // The rule is one-directional: non-review lanes keep the shared number exactly as configured.
    expect(resolveWorkflowStepTimeoutBudget({ workflowStepTimeoutMs: 2_700_000 }, { nodeId: "graph:execute", name: "Implement" }).timeoutMs)
      .toBe(2_700_000);
    // And it never invents slack for a lane that never asked: an unset shared knob leaves the review value.
    expect(resolveWorkflowStepTimeoutBudget({ workflowReviewStepTimeoutMs: 1_800_000 }, { stepId: "code-review", name: "Code Review" }).timeoutMs)
      .toBe(1_800_000);
  });

  it("keeps the 60 s floor under both knobs, whatever an operator stored", () => {
    expect(resolveWorkflowStepTimeoutBudget({ workflowStepTimeoutMs: 1, workflowReviewStepTimeoutMs: 1 }, { stepId: "code-review", name: "Code Review" }).timeoutMs)
      .toBe(WORKFLOW_STEP_TIMEOUT_FLOOR_MS);
    expect(resolveWorkflowStepTimeoutBudget({ workflowStepTimeoutMs: 1 }, { nodeId: "graph:execute", name: "Implement" }).timeoutMs)
      .toBe(WORKFLOW_STEP_TIMEOUT_FLOOR_MS);
  });

  /*
   * FNXC:WorkflowStepTimeoutLane 2026-12-19-02:41 (RUFU-1107):
   * The module's invariant - one row of the census and one budget decision must name the same
   * population - is pinned as a table over all six built-in surfaces: the lane the classifier
   * returns and the knob the budget resolver arms must agree for every one of them.
   */
  it("agrees the lane and the armed knob across all six built-in surfaces", () => {
    const settings = { workflowStepTimeoutMs: 900_000, workflowReviewStepTimeoutMs: 1_800_000 };
    const cases = [
      { input: { nodeId: "graph:plan-review-step", name: "Plan Review", optionalGroupId: "plan-review" }, lane: "plan-review", knob: "workflowReviewStepTimeoutMs" },
      { input: { nodeId: "graph:code-review-step", name: "Code Review", optionalGroupId: "code-review" }, lane: "code-review", knob: "workflowReviewStepTimeoutMs" },
      { input: { nodeId: "graph:browser-verification-step", name: "Browser Verification", optionalGroupId: "browser-verification" }, lane: "browser-verification", knob: "workflowReviewStepTimeoutMs" },
      { input: { nodeId: "graph:post-merge-verification-step", name: "Post-merge verification", optionalGroupId: "post-merge-verification", phase: "post-merge" }, lane: "post-merge-verification", knob: "workflowReviewStepTimeoutMs" },
      { input: { nodeId: "graph:completion-summary", name: "Completion Summary" }, lane: "completion-summary", knob: "workflowStepTimeoutMs" },
      { input: { nodeId: "graph:custom-decision", name: "Custom Decision" }, lane: "other-prompt-step", knob: "workflowStepTimeoutMs" },
    ];
    for (const { input, lane, knob } of cases) {
      const budget = resolveWorkflowStepTimeoutBudget(settings, input);
      expect(budget.lane, `lane for ${JSON.stringify(input)}`).toBe(lane);
      expect(budget.knob, `knob for ${JSON.stringify(input)}`).toBe(knob);
    }
  });

  /*
   * FNXC:WorkflowStepTimeoutLane 2026-12-19-02:41 (RUFU-1107):
   * The documented residual is intentional, not a gap: an author-declared review step with no
   * built-in identity keeps the residual lane AND the review budget its name predicate arms.
   */
  it("pins the documented residual: an author-declared review keeps the residual lane and the review knob", () => {
    const settings = { workflowStepTimeoutMs: 900_000, workflowReviewStepTimeoutMs: 1_800_000 };
    const input = { stepId: "custom-review", name: "Docs Review" };
    expect(classifyWorkflowPromptStepLane(input)).toBe("other-prompt-step");
    expect(resolveWorkflowStepTimeoutBudget(settings, input)).toMatchObject({
      reviewType: true,
      knob: "workflowReviewStepTimeoutMs",
    });
  });
});
