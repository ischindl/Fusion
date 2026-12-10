import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import {
  CompleteColumnGateEvidenceRejectionError,
  classifyEmptyRequiredPreMergeSet,
  classifyPreMergeGateEvidence,
  describeCompleteColumnGateFindings,
  findLatestWorkflowStepResult,
  resolveCompleteColumnGateEvidence,
  type CompleteColumnGateEvidenceState,
} from "../complete-column-gate-evidence.js";
import { isOperatorInitiatedMoveSource } from "../workflow-transition-policy.js";
import { BUILTIN_CODING_WORKFLOW_IR } from "../builtin-coding-workflow-ir.js";
import { evaluatePreMergeApprovals } from "../../merge/pre-merge-approval.js";
import { TransitionRejectionError } from "../../task-store/errors.js";
import type { WorkflowStepResult } from "../../types.js";
import type { WorkflowIr } from "../workflow-ir-types.js";

/*
FNXC:CompleteColumnGateEvidence 2026-10-11-19:20 (RUFU-406):
Characterization for the complete-column gate-evidence classifier. The motivating measurement is
RUFU-389: a card whose only `workflowStepResults` row was `plan-review / APPROVE_WITH_NOTES`, moved
`todo -> in-progress -> done` from an agent's `fn task move`, landing with zero Code Review evidence
and no merge. Every refusing case below is a shape a completion move must now refuse; every accepting
case is a shape that must keep working, because a guard that also refuses honest evidence just trains
operators and agents to reach for `--move-source engine`.
*/

const BOTH_GATES = ["plan-review", "code-review"];

function row(partial: Partial<WorkflowStepResult> & { workflowStepId: string }): WorkflowStepResult {
  return { status: "passed", completedAt: "2026-10-11T10:00:00.000Z", ...partial } as WorkflowStepResult;
}

function taskWith(results: WorkflowStepResult[], enabled: readonly string[] = BOTH_GATES) {
  return {
    enabledWorkflowSteps: [...enabled],
    workflowStepResults: results,
    executionMode: undefined,
    humanPlanApproval: undefined,
    workspaceWorktrees: undefined,
  };
}

const approvedPreMerge = [
  row({ workflowStepId: "plan-review", verdict: "APPROVE_WITH_NOTES" }),
  row({ workflowStepId: "code-review", verdict: "APPROVE" }),
];

/** Minimal v2 IR holding optional-group nodes, for the empty-required-set vocabulary. */
function irWithGroups(groups: Array<Record<string, unknown>>): WorkflowIr {
  return {
    version: "v2",
    nodes: groups.map((config, index) => ({ id: `gate-${index}`, kind: "optional-group", config })),
    edges: [],
    artifacts: [],
  } as unknown as WorkflowIr;
}

const EMPTY_SET_TASK = taskWith([], []);

describe("findLatestWorkflowStepResult", () => {
  it("reads the newest row per gate and ignores other gates", () => {
    const results = [
      row({ workflowStepId: "code-review", status: "failed" }),
      row({ workflowStepId: "code-review", verdict: "APPROVE" }),
      row({ workflowStepId: "plan-review", status: "failed" }),
    ];

    expect(findLatestWorkflowStepResult(results, "code-review")?.status).toBe("passed");
    expect(findLatestWorkflowStepResult(results, "browser-verification")).toBeUndefined();
    expect(findLatestWorkflowStepResult(undefined, "code-review")).toBeUndefined();
  });
});

describe("classifyPreMergeGateEvidence", () => {
  const refusing: Array<[string, WorkflowStepResult | undefined, CompleteColumnGateEvidenceState]> = [
    ["zero rows — the RUFU-389 shape", undefined, "missing"],
    ["a pending row", row({ workflowStepId: "code-review", status: "pending" }), "in-flight"],
    ["a failed row", row({ workflowStepId: "code-review", status: "failed" }), "not-approved"],
    ["passed with REVISE", row({ workflowStepId: "code-review", verdict: "REVISE" }), "not-approved"],
    ["passed with RETHINK", row({ workflowStepId: "code-review", verdict: "RETHINK" }), "not-approved"],
    ["passed with UNAVAILABLE", row({ workflowStepId: "code-review", verdict: "UNAVAILABLE" }), "not-approved"],
    ["status-only passed on a gate owing an authored verdict", row({ workflowStepId: "code-review" }), "not-approved"],
    ["a bare skipped row", row({ workflowStepId: "code-review", status: "skipped" }), "unwaived-skip"],
    [
      "a skipped-for-honest-tooling row on a gate owing an authored verdict",
      row({ workflowStepId: "code-review", status: "skipped", notRunReason: "tooling-unavailable" }),
      "unwaived-skip",
    ],
    [
      "a skipped row carried by a machine bypass actor",
      row({
        workflowStepId: "code-review",
        status: "skipped",
        bypassedBy: "fast-mode",
        bypassedAt: "2026-10-11T10:00:00.000Z",
        bypassReason: "fast lane",
      }),
      "unwaived-skip",
    ],
    ["an unknown status fails closed", row({ workflowStepId: "code-review", status: "done" as never }), "not-approved"],
    /*
    FNXC:GateRowRetirement 2026-12-03-17:42 (RUFU-1232):
    A row carrying `supersededAt` is retired by the engine and satisfies no gate — that is what the
    projection's own `superseded (not current evidence)` marker and `planner/plan-approval.ts` already
    claim. Before this case the classifier read such a row as a live `not-approved`, so the card could
    neither pass the gate on the retired verdict nor be closed over it. Retired is its own refusing
    state, never `not-approved`: the refusal sentence has to say the row was retired, because "did not
    approve" describes an opinion the engine itself withdrew. The STAMP alone decides — a row carrying
    only `supersededReason` never stopped governing.
    */
    [
      "a failed row the engine retired",
      row({
        workflowStepId: "code-review",
        status: "failed",
        supersededAt: "2026-11-29T10:23:15.326Z",
        supersededReason: "dependency-change",
      }),
      "retired",
    ],
    [
      "an APPROVE row the engine retired — a retired row satisfies nothing either way",
      row({ workflowStepId: "code-review", verdict: "APPROVE", supersededAt: "2026-11-29T10:23:15.326Z" }),
      "retired",
    ],
    [
      "a retired-looking row with a reason but no stamp is still current evidence",
      row({ workflowStepId: "code-review", status: "failed", supersededReason: "respecify" }),
      "not-approved",
    ],
  ];
  for (const [label, gateRow, state] of refusing) {
    it(`refuses ${label}`, () => {
      expect(classifyPreMergeGateEvidence("code-review", gateRow)).toBe(state);
    });
  }

  const accepting: Array<[string, WorkflowStepResult, CompleteColumnGateEvidenceState]> = [
    ["passed + APPROVE", row({ workflowStepId: "code-review", verdict: "APPROVE" }), "satisfied"],
    ["passed + APPROVE_WITH_NOTES", row({ workflowStepId: "code-review", verdict: "APPROVE_WITH_NOTES" }), "satisfied"],
    ["an advisory failure", row({ workflowStepId: "code-review", status: "advisory_failure" }), "advisory"],
    [
      "an audited operator bypass",
      row({
        workflowStepId: "code-review",
        status: "skipped",
        bypassedBy: "operator@digitalsystems.eu",
        bypassedAt: "2026-10-11T10:00:00.000Z",
        bypassReason: "hotfix, reviewed offline",
      }),
      "waived",
    ],
    ["a status-only passed row on a gate owing no verdict", row({ workflowStepId: "plan-review" }), "satisfied"],
    [
      "an honest not-run carrier on a non-review gate",
      row({ workflowStepId: "browser-verification", status: "skipped", notRunReason: "tooling-unavailable" }),
      "not-run",
    ],
  ];
  for (const [label, gateRow, state] of accepting) {
    it(`accepts ${label}`, () => {
      expect(classifyPreMergeGateEvidence(gateRow.workflowStepId, gateRow)).toBe(state);
    });
  }
});

describe("resolveCompleteColumnGateEvidence", () => {
  it("refuses the RUFU-389 shape: a required gate with zero rows while another gate approved", () => {
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([row({ workflowStepId: "plan-review", verdict: "APPROVE_WITH_NOTES" })]),
    });

    expect(evidence.refuse).toBe(true);
    expect(evidence.findings).toEqual([{ gateId: "code-review", lane: "pre-merge", state: "missing" }]);
    expect(evidence.emptyReason).toBeUndefined();
    expect(evidence.requiredPreMergeGateCount).toBe(2);
  });

  it("accepts a card whose required gates all approved", () => {
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith(approvedPreMerge),
    });

    expect(evidence).toMatchObject({ refuse: false, findings: [], requiredPreMergeGateCount: 2 });
  });

  /*
  FNXC:OrphanGateRowScope 2026-12-08-07:10 (RUFU-1198):
  The RUFU-406 complete-column face of the reported RUFU-1064 fixture. The guard is already
  required-set-scoped and supersededAt-aware; these pins prove the orphan fixture yields no finding
  (a dead plan-review row cannot hold a card out of `done`) while a live failed gate on a required
  set still refuses the move — the two sides of the invariant, on the verbatim row values.
  */
  it("yields no finding for the RUFU-1064 orphan fixture, while a live failed required gate still refuses", () => {
    const orphanRows = [
      row({ workflowStepId: "plan-review", status: "failed", verdict: "REVISE", completedAt: "2026-11-23T20:26:37.018Z" }),
      row({ workflowStepId: "code-review", verdict: "APPROVE_WITH_NOTES", reviewInputFingerprint: "16c4e4a2ff", completedAt: "2026-11-24T06:52:45.000Z" }),
    ];

    // The card runs Code Review only: the dead plan-review row is outside the required identity.
    const orphan = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith(orphanRows, ["code-review"]),
    });
    expect(orphan.refuse).toBe(false);
    expect(orphan.findings).toEqual([]);

    // The same rows with Plan Review required again: the failed row refuses the move into `done`.
    const live = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith(orphanRows, ["plan-review", "code-review"]),
    });
    expect(live.refuse).toBe(true);
    expect(live.findings).toEqual([{ gateId: "plan-review", lane: "pre-merge", state: "not-approved" }]);
  });

  it("orders findings pre-merge-first and by gate id so the refusal sentence is byte-stable", () => {
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([row({ workflowStepId: "plan-review", status: "failed" })], [...BOTH_GATES, "post-merge-verification"]),
    });

    expect(evidence.findings.map((finding) => finding.gateId)).toEqual(["code-review", "plan-review"]);
    expect(
      describeCompleteColumnGateFindings(evidence.findings, { taskId: "RUFU-406", toColumn: "done" }),
    ).toBe(
      "Required workflow gate evidence is missing for: code-review (pre-merge) has no result recorded, " +
        "plan-review (pre-merge) did not approve. A card may not enter 'done' until every required gate reports " +
        "— run the gate, or have an operator record the audited bypass with its reason (fn_task_bypass_review, or POST /tasks/RUFU-406/bypass-review).",
    );
  });

  it("names each silent gate and the audited remedy in the refusal sentence", () => {
    const sentence = describeCompleteColumnGateFindings(
      [
        { gateId: "code-review", lane: "pre-merge", state: "missing" },
        { gateId: "post-merge-verification", lane: "post-merge", state: "not-approved" },
      ],
      { taskId: "RUFU-389", toColumn: "done" },
    );

    expect(sentence).toContain("code-review (pre-merge) has no result recorded");
    expect(sentence).toContain("post-merge-verification (post-merge) did not approve");
    expect(sentence).toContain("fn_task_bypass_review");
    expect(sentence).toContain("POST /tasks/RUFU-389/bypass-review");
    // A remedy that does not exist is worse than none: there is no `fn task bypass-review` subcommand,
    // so a sentence naming one would leave the agent retrying the move instead of fetching a waiver.
    expect(sentence).not.toContain("fn task bypass-review");
  });

  it("reports an empty required set by its cause instead of guessing a verdict", () => {
    const fast = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: { ...EMPTY_SET_TASK, executionMode: "fast" },
    });
    const disabled = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: EMPTY_SET_TASK,
    });
    const noGroups = resolveCompleteColumnGateEvidence({
      ir: irWithGroups([]),
      task: EMPTY_SET_TASK,
    });

    expect(fast).toMatchObject({ refuse: false, requiredPreMergeGateCount: 0, emptyReason: "fast-lane-route" });
    expect(disabled).toMatchObject({ refuse: false, requiredPreMergeGateCount: 0, emptyReason: "all-pre-merge-gates-disabled" });
    expect(noGroups).toMatchObject({ refuse: false, requiredPreMergeGateCount: 0, emptyReason: "no-pre-merge-gates-declared" });
  });

  it("classifies a reporting-only pre-merge IR as owing nothing", () => {
    const ir = irWithGroups([{ name: "Docs report", defaultOn: true, reportingOnly: true, template: { nodes: [] } }]);

    expect(classifyEmptyRequiredPreMergeSet(ir, EMPTY_SET_TASK)).toBe("reporting-only-pre-merge-gates");
  });

  it("refuses only a durable negative post-merge report, never an absent one", () => {
    const enabled = [...BOTH_GATES, "post-merge-verification"];

    const notMergedYet = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith(approvedPreMerge, enabled),
    });
    expect(notMergedYet.requiredPostMergeGateCount).toBeGreaterThan(0);
    expect(notMergedYet.refuse).toBe(false);

    const negative = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith(
        [...approvedPreMerge, row({ workflowStepId: "post-merge-verification", status: "failed", verdict: "REVISE" })],
        enabled,
      ),
    });
    expect(negative.findings).toEqual([{ gateId: "post-merge-verification", lane: "post-merge", state: "not-approved" }]);
    expect(negative.refuse).toBe(true);
  });

  /*
  FNXC:PostMergeProducerSurface 2026-11-02-20:30 (RUFU-450):
  RUFU-450 adds a fourth reason a post-merge requirement can be `not-applicable`, and this consumer had to keep
  compiling UNTOUCHED: it refuses on `state === "not-approved"` only, so a new reason inside an existing
  non-demanding state cannot make it refuse a completion move. The workspace card below is the live proof of
  that shape — its gate resolves `not-applicable` for a reason the classifier never names, and the move still
  goes through. A future edit that reasons over `notApplicableReason` VALUES instead of the state turns this
  red, which is the point: the consumer must stay reason-blind.

  The second assertion is a code-construct guard, not a prose assertion: the exemption's authority is a git
  probe, and core never touches git. So this consumer must never name the observation at all — an exemption
  invented here would be a second, git-free authority over the same question, which is the failure this whole
  card is about.
  */
  it("never refuses a completion move for an inapplicable post-merge requirement, and never derives that exemption itself", () => {
    const readFileSync = require("node:fs").readFileSync as (path: string) => string;
    const consumerSource = readFileSync(new URL("../complete-column-gate-evidence.ts", import.meta.url), "utf8");
    expect(consumerSource).not.toMatch(/PostMergeProducerSurface|producerSurface|resolvePostMergeProducerSurface/);

    const enabled = [...BOTH_GATES, "post-merge-verification"];
    const landedWorkspaceCard = {
      ...taskWith(approvedPreMerge, enabled),
      workspaceWorktrees: { repo: { path: "/repo/sane-447/.fusion/worktrees/sane-447" } },
      mergeDetails: { mergeConfirmed: true },
    };

    const evidence = resolveCompleteColumnGateEvidence({ ir: BUILTIN_CODING_WORKFLOW_IR, task: landedWorkspaceCard });

    expect(evidence.refuse).toBe(false);
    expect(evidence.findings).toEqual([]);
  });

  it("lets an audited operator waiver satisfy a gate that never approved", () => {
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([
        row({ workflowStepId: "plan-review", verdict: "APPROVE" }),
        row({
          workflowStepId: "code-review",
          status: "skipped",
          bypassedBy: "operator@digitalsystems.eu",
          bypassedAt: "2026-10-11T10:00:00.000Z",
          bypassReason: "operator reviewed the diff in person",
        }),
      ]),
    });

    expect(evidence.refuse).toBe(false);
  });
});

describe("parity with the merge door", () => {
  /**
   * Whether the merge door refuses the same card. `evaluatePreMergeApprovals` returns one STATUS per
   * required gate — `approved` rows included — so a non-empty list is not a refusal; the refusal is any
   * status whose state is not `approved` (`missing`, `not-approved`, `stale-content`,
   * `unprovable-content`). Measured 2026-10-11 while writing this parity group: asserting on
   * `length > 0` reads as "the door refuses whenever gates exist", which is the same misreading that
   * makes a gate-status helper look like a blocker list.
   */
  const doorRefuses = (results: WorkflowStepResult[]) =>
    evaluatePreMergeApprovals(
      { id: "RUFU-406", enabledWorkflowSteps: [...BOTH_GATES], workflowStepResults: results } as never,
      { requiredPreMergeStepIds: new Set(BOTH_GATES), singularScope: true },
    ).some((approval) => approval.state !== "approved");

  const agreeing: Array<[string, WorkflowStepResult[], boolean]> = [
    ["a gate that never ran", [], true],
    ["a failed gate", [row({ workflowStepId: "code-review", status: "failed" })], true],
    ["a REVISE verdict", [row({ workflowStepId: "code-review", verdict: "REVISE" })], true],
    ["a bare skipped gate", [row({ workflowStepId: "code-review", status: "skipped" })], true],
    ["all gates approving", approvedPreMerge, false],
    [
      "an audited operator waiver",
      [
        row({ workflowStepId: "plan-review", verdict: "APPROVE" }),
        row({
          workflowStepId: "code-review",
          status: "skipped",
          bypassedBy: "operator@digitalsystems.eu",
          bypassedAt: "2026-10-11T10:00:00.000Z",
          bypassReason: "reviewed offline",
        }),
      ],
      false,
    ],
    [
      // Both authorities already refuse a retired row; only the NAME differs, and the classifier now
      // names it `retired` because the engine withdrew the opinion (RUFU-1232).
      "a verdict the engine retired",
      [
        row({ workflowStepId: "plan-review", verdict: "APPROVE" }),
        row({ workflowStepId: "code-review", status: "failed", supersededAt: "2026-11-29T10:23:15.326Z" }),
      ],
      true,
    ],
  ];
  for (const [label, results, refuses] of agreeing) {
    it(`agrees with the merge door on ${label}`, () => {
      expect(doorRefuses(results)).toBe(refuses);
      expect(
        resolveCompleteColumnGateEvidence({ ir: BUILTIN_CODING_WORKFLOW_IR, task: taskWith(results) }).refuse,
      ).toBe(refuses);
    });
  }

  it("diverges on advisory_failure only, and says so in both directions", () => {
    const results = [
      row({ workflowStepId: "plan-review", verdict: "APPROVE" }),
      row({ workflowStepId: "code-review", status: "advisory_failure" }),
    ];

    // Registered divergence: the move guard accepts an advisory outcome, the merge door will not
    // publish over one. The stricter authority stays the merge door, which owns content staleness.
    expect(doorRefuses(results)).toBe(true);
    expect(resolveCompleteColumnGateEvidence({ ir: BUILTIN_CODING_WORKFLOW_IR, task: taskWith(results) }).refuse).toBe(false);
  });

  it("refuses an enabled non-review gate that stayed silent and accepts its honest not-run carrier", () => {
    const enabled = [...BOTH_GATES, "browser-verification"];
    const silent = resolveCompleteColumnGateEvidence({ ir: BUILTIN_CODING_WORKFLOW_IR, task: taskWith(approvedPreMerge, enabled) });
    const honest = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith(
        [...approvedPreMerge, row({ workflowStepId: "browser-verification", status: "skipped", notRunReason: "tooling-unavailable" })],
        enabled,
      ),
    });

    expect(silent.findings).toEqual([{ gateId: "browser-verification", lane: "pre-merge", state: "missing" }]);
    expect(honest.refuse).toBe(false);
  });
});

describe("isOperatorInitiatedMoveSource — the one binding the guard depends on", () => {
  /*
   * The refusal exists to close an AGENT-reachable path, so this predicate's edges ARE the fix's blast
   * radius. Measured on the shipped vocabulary (`moveSource` has exactly three values, and the move seam
   * resolves an option-less call to the emitted `"engine"` default in `moves.ts`):
   * - `"user"` MUST refuse: it is what `fn task move` and the dashboard drag both send, and the shape
   *   RUFU-389 arrived in. Narrowing this to a hypothetical `"cli"` source would leave the real hole open.
   * - `"engine"` MUST stay exempt: the CLI merge finalizer (`task-lifecycle.ts`) moves to the complete
   *   target with NO options and resolves to `"engine"`; refusing it would strand a card whose merge
   *   already landed in the review lane with no remaining move that can finish it.
   */
  it("refuses the operator intent that every interactive surface sends", () => {
    expect(isOperatorInitiatedMoveSource("user")).toBe(true);
  });

  it("exempts engine and scheduler intent, including the option-less finalizer's resolved default", () => {
    expect(isOperatorInitiatedMoveSource("engine")).toBe(false);
    expect(isOperatorInitiatedMoveSource("scheduler")).toBe(false);
  });
});

describe("CompleteColumnGateEvidenceRejectionError", () => {
  it("is a TransitionRejectionError so every existing catcher keeps working", () => {
    const error = new CompleteColumnGateEvidenceRejectionError(
      { code: "gate-evidence-missing", messageKey: "transition.rejected.gateEvidenceMissing", retryable: true },
      "refused",
      [{ gateId: "code-review", lane: "pre-merge", state: "missing" }],
    );

    expect(error).toBeInstanceOf(TransitionRejectionError);
    expect(error.rejection.code).toBe("gate-evidence-missing");
    expect(error.gateFindings).toHaveLength(1);
    expect(error.message).toBe("refused");
  });
});

/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144), widened 2026-12-03 (RUFU-1232) and
2026-12-10 (RUFU-1405):
Characterization for the discharge a closure may perform. The premise is the opposite of RUFU-406's:
here the work WAS delivered (hand-edited, another tool, another machine) and the gate's evidence is
SILENT — zero rows (`missing`), a row the engine retired (`retired`, RUFU-1232), or an ownerless
verdict-less owed-verdict skip (RUFU-1405). Every case below that keeps refusing is a gate that DID
speak or a session that owns it, and overruling it would be the guard's whole purpose inverted. The
last cases pin that the default stays closed: no record, no discharge.
*/
describe("outside-workflow closure discharge (RUFU-1144)", () => {
  const closure = {
    kind: "delivered-outside-workflow",
    at: "2026-11-28T15:00:00.000Z",
    reason: "delivered by hand on the operator's laptop",
    authorizedBy: { principal: "agent-ce645ede", actorKind: "agent", agentId: "agent-ce645ede" },
    authorization: { operatorCommentId: "cmt-1" },
    proof: [{ surface: "worktree", verdict: "empty" }],
  } as const;

  const taskWithClosure = (results: WorkflowStepResult[]) => ({
    ...taskWith(results),
    sourceMetadata: { outsideWorkflowClosure: closure },
  });

  it("discharges a gate with zero rows, which is exactly the shape that refuses without a closure", () => {
    const without = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([row({ workflowStepId: "plan-review", verdict: "APPROVE_WITH_NOTES" })]),
    });
    const withClosure = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWithClosure([row({ workflowStepId: "plan-review", verdict: "APPROVE_WITH_NOTES" })]),
    });

    expect(without).toMatchObject({ refuse: true });
    expect(withClosure.refuse).toBe(false);
    expect(withClosure.findings).toEqual([]);
    expect(withClosure.closureDischargedGateIds).toEqual(["code-review"]);
  });

  it("classifies the discharged gate as its own state, never as `satisfied`", () => {
    // A discharge must not be labelable as approving evidence — no verdict was authored.
    expect(classifyPreMergeGateEvidence("code-review", undefined, closure)).toBe("closure-discharged");
    expect(classifyPreMergeGateEvidence("code-review", undefined, null)).toBe("missing");
    expect(describeCompleteColumnGateFindings(
      [{ gateId: "code-review", lane: "pre-merge", state: "closure-discharged" }],
      { taskId: "RUFU-1144", toColumn: "done" },
    )).toContain("was discharged by an operator-authorized outside-workflow closure");
  });

  /*
  FNXC:GateRowRetirement 2026-12-03-17:42 (RUFU-1232):
  The measured shape that motivated this change. RUFU-1232's work landed on main as f3939a1318 while the
  card sat in `todo` holding exactly ONE gate row: `plan-review / failed / REVISE` stamped
  `supersededAt=2026-11-29T10:23:15.326Z reason=dependency-change`. The dashboard printed that row as
  `superseded (not current evidence)` and the closure door refused with `plan-review (pre-merge) did not
  approve` — the same row, two answers, and the operator's typed instruction had no lawful path because
  the audited bypass admits only review-lane cards. A retired row is now the same question as an absent
  one, so an authorized closure discharges it and the move door without a closure still refuses.
  */
  it("discharges a gate whose only row the engine retired (the RUFU-1232 shape)", () => {
    const retiredPlanRow = row({
      workflowStepId: "plan-review",
      status: "failed",
      verdict: "REVISE",
      supersededAt: "2026-11-29T10:23:15.326Z",
      supersededReason: "dependency-change",
    });

    const without = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([retiredPlanRow]),
    });
    const withClosure = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWithClosure([retiredPlanRow]),
    });

    expect(without.findings).toEqual([
      { gateId: "code-review", lane: "pre-merge", state: "missing" },
      { gateId: "plan-review", lane: "pre-merge", state: "retired" },
    ]);
    expect(withClosure.refuse).toBe(false);
    expect(withClosure.closureDischargedGateIds).toEqual(["code-review", "plan-review"]);
    expect(describeCompleteColumnGateFindings(
      [{ gateId: "plan-review", lane: "pre-merge", state: "retired" }],
      { taskId: "RUFU-1232", toColumn: "done" },
    )).toContain("has only a RETIRED result row");
  });

  it("never resurrects an older approving row behind a retired latest row", () => {
    // Absence of current evidence is absence. Falling back through the retired row to the APPROVE beneath
    // it would let a card pass on a verdict the engine withdrew, which is the widening this change must not
    // smuggle in while opening the closure door.
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([
        row({ workflowStepId: "plan-review", verdict: "APPROVE_WITH_NOTES" }),
        row({ workflowStepId: "code-review", verdict: "APPROVE" }),
        row({ workflowStepId: "code-review", status: "failed", supersededAt: "2026-11-29T10:23:15.326Z" }),
      ]),
    });

    expect(evidence.refuse).toBe(true);
    expect(evidence.findings).toEqual([{ gateId: "code-review", lane: "pre-merge", state: "retired" }]);
  });

  it("reads a row that was retired and then re-approved as current evidence again", () => {
    // The retire stamp lives on the retired row, not on the gate, so a later verdict speaks normally.
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([
        row({ workflowStepId: "plan-review", verdict: "APPROVE_WITH_NOTES" }),
        row({ workflowStepId: "code-review", status: "failed", supersededAt: "2026-11-29T10:23:15.326Z" }),
        row({ workflowStepId: "code-review", verdict: "APPROVE" }),
      ]),
    });

    expect(evidence.refuse).toBe(false);
  });

  /*
  FNXC:CompleteColumnGateEvidence 2026-12-10-14:21 (RUFU-1405):
  The bare `skipped` case LEFT this list: an ownerless verdict-less owed-verdict skip is SILENT, not
  dissenting, and a validated closure record now discharges it (the RUFU-1405 measurement below). It
  still refuses without a record — pinned there — and every skip shape that carries a verdict, a
  waiver, an archive stamp, or an arbitration decision keeps refusing with one: the discharge is for
  silence only. The two cases below are unchanged and still refuse: a failed row spoke negatively,
  a pending row is owned by a live session.
  */
  it.each([
    ["a negative verdict", [row({ workflowStepId: "code-review", status: "failed" as const })], "not-approved"],
    ["an in-flight gate", [row({ workflowStepId: "code-review", status: "pending" as const })], "in-flight"],
  ])(
    "still refuses when %s exists — a gate that spoke is evidence a closure may not overrule",
    (_label, rows, expectedState) => {
      const evidence = resolveCompleteColumnGateEvidence({
        ir: BUILTIN_CODING_WORKFLOW_IR,
        task: taskWithClosure(rows as WorkflowStepResult[]),
      });

      expect(evidence.refuse).toBe(true);
      expect(evidence.findings).toEqual([{ gateId: "code-review", lane: "pre-merge", state: expectedState }]);
      // The honest half of the same measurement: the closure discharges the gate that is SILENT here
      // (plan-review carries no row in these fixtures) while the gate that spoke keeps refusing.
      // A card is closed by a closure only when NOTHING objected — never around one objection.
      expect(evidence.closureDischargedGateIds).toEqual(["plan-review"]);
    },
  );

  /*
  FNXC:CompleteColumnGateEvidence 2026-12-10-14:21 (RUFU-1405):
  The measured shape that motivated the third discharge. RUFU-1405's crashed reviewer (provider 402
  RESOURCE_EXHAUSTED, prepayment credits depleted) left the latest `code-review` row exactly here:
  `skipped`, no verdict, no `bypassedBy`, no honest `notRunReason`, no archive stamp, no arbitration.
  The merge door discharged it under the closure record (the `owedVerdictSkip` arm, 651d22354f) while
  this guard refused the SAME row under the SAME record, so the card was closeable by nobody — the
  closure ladder's refusal sentence named an operator bypass door that was unreachable from inside the
  class that printed it (RUFU-1327's rule). The positive pins the symmetry through the merge door's
  own exported predicate; the negatives pin that the discharge is for SILENCE only.
  */
  const verdictlessSkip = row({
    workflowStepId: "code-review",
    status: "skipped",
    completedAt: "2026-12-10T09:41:00.000Z",
    output: "Code Review failed before producing a verdict: 402 RESOURCE_EXHAUSTED - prepayment credits depleted",
  });

  it("discharges the ownerless verdict-less owed-verdict skip under a closure (the RUFU-1405 shape)", () => {
    const without = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWith([verdictlessSkip]),
    });
    const withClosure = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWithClosure([verdictlessSkip]),
    });

    // The default stays closed: without a record both gates refuse exactly as before.
    expect(without.refuse).toBe(true);
    expect(without.findings).toEqual([
      { gateId: "code-review", lane: "pre-merge", state: "unwaived-skip" },
      { gateId: "plan-review", lane: "pre-merge", state: "missing" },
    ]);
    expect(withClosure.refuse).toBe(false);
    expect(withClosure.findings).toEqual([]);
    expect(withClosure.closureDischargedGateIds).toEqual(["code-review", "plan-review"]);
    // The classifier-level answer, and the no-record refusal beside it.
    expect(classifyPreMergeGateEvidence("code-review", verdictlessSkip, closure)).toBe("closure-discharged");
    expect(classifyPreMergeGateEvidence("code-review", verdictlessSkip, null)).toBe("unwaived-skip");
  });

  const refusingSkipShapes: Array<[string, WorkflowStepResult]> = [
    ["a skip carrying a verdict", row({ workflowStepId: "code-review", status: "skipped", verdict: "REVISE" })],
    ["a skip carrying a waiver actor", row({ workflowStepId: "code-review", status: "skipped", bypassedBy: "some-actor" })],
    ["a skip carrying a remediation archive stamp", row({ workflowStepId: "code-review", status: "skipped", remediationArchivedAt: "2026-12-09T00:00:00.000Z" })],
    ["a skip carrying an arbitration decision", row({ workflowStepId: "code-review", status: "skipped", arbitrationDecision: "UPHOLD_REVIEW" })],
  ];
  it.each(refusingSkipShapes)("keeps refusing %s even with a closure present — the discharge is for silence only", (_label, skipRow) => {
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWithClosure([skipRow]),
    });

    expect(evidence.refuse).toBe(true);
    expect(evidence.findings).toEqual([{ gateId: "code-review", lane: "pre-merge", state: "unwaived-skip" }]);
  });

  it("leaves approved evidence classifying exactly as before with a closure present", () => {
    const evidence = resolveCompleteColumnGateEvidence({
      ir: BUILTIN_CODING_WORKFLOW_IR,
      task: taskWithClosure(approvedPreMerge as WorkflowStepResult[]),
    });

    expect(evidence).toMatchObject({ refuse: false, findings: [], requiredPreMergeGateCount: 2 });
    expect(evidence.closureDischargedGateIds).toBeUndefined();
  });

  it("refuses a malformed record: no authorization reference discharges nothing", () => {
    const unanchored = {
      ...taskWith([]),
      sourceMetadata: {
        outsideWorkflowClosure: {
          kind: "delivered-outside-workflow",
          at: "2026-11-28T15:00:00.000Z",
          reason: "trust me",
          authorizedBy: { principal: "someone", actorKind: "agent" },
          authorization: {},
          proof: [],
        },
      },
    };

    const evidence = resolveCompleteColumnGateEvidence({ ir: BUILTIN_CODING_WORKFLOW_IR, task: unanchored });
    expect(evidence.refuse).toBe(true);
    expect(evidence.findings.every((finding) => finding.state === "missing")).toBe(true);
  });

  it("keeps the RUFU-406 default closed when no record is present", () => {
    expect(resolveCompleteColumnGateEvidence({ ir: BUILTIN_CODING_WORKFLOW_IR, task: taskWith([]) }).refuse).toBe(true);
  });
});
