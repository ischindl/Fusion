/*
FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
WHY A NEW FILE: this module is the single projection five agent surfaces render (four `fn_task_show`
registrations plus the CLI), so its wording contract lives here rather than being asserted five times from
five guesses. Every case asserts WHICH field came back (an exact rendered line), never merely that the call
returned - RUFU-606's defect was precisely a surface that answered successfully while withholding the two
fields that decide retry / handoff / bypass.
*/
import { describe, expect, it } from "vitest";
import type { Task, WorkflowStepResult } from "@fusion/core";
import {
  MAX_GATE_EVIDENCE_LINES,
  projectTaskGateEvidence,
  renderTaskGateEvidenceSection,
} from "../task-gate-evidence.js";

/*
The fixtures are typed `Task` with NO cast on every merge-bearing case. `Task` declares no flat
`mergedAt` / `mergeConfirmed` / `commitSha` / `noOpMerge` at all, so an uncast fixture physically cannot
put merge facts anywhere but `mergeDetails` — the projection cannot pass a pinned merge assertion by
reading a key it should never consult. The one deliberate exception is the anti-cast guard case below.
*/
function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-326",
    description: "Verify gate and merge evidence from an agent lane",
    column: "in-review",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-10-08T17:00:00.000Z",
    updatedAt: "2026-10-08T17:40:00.000Z",
    ...overrides,
  };
}

function row(overrides: Partial<WorkflowStepResult> & { workflowStepId: string }): WorkflowStepResult {
  return {
    workflowStepName: overrides.workflowStepId,
    status: "passed",
    ...overrides,
  } as WorkflowStepResult;
}

/** The gate lines only — the header, merge and enabledGates lines are asserted separately. */
function gateLines(rendered: string): string[] {
  return rendered.split("\n").filter((line) => line.startsWith("gate ") || line.startsWith("... and "));
}

function lineFor(rendered: string, workflowStepId: string): string {
  const match = gateLines(rendered).filter((line) => line.startsWith(`gate ${workflowStepId}: `));
  expect(match, `a gate line for ${workflowStepId} must be rendered`).toHaveLength(1);
  return match[0];
}

/** The RUFU-326 shape exactly as its disk record read: two passed gates, one enabled with zero rows. */
function rufu326Card(overrides: Partial<Task> = {}): Task {
  return card({
    prompt: "# Task: RUFU-326\n" + "spec body ".repeat(1_000),
    enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
    workflowStepResults: [
      row({
        workflowStepId: "plan-review",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T12:00:00.000Z",
      }),
      row({
        workflowStepId: "code-review",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T13:00:00.000Z",
      }),
    ],
    mergeDetails: {
      mergedAt: "2026-10-08T13:09:46.501Z",
      mergeConfirmed: true,
      commitSha: "2b14f9b0972a",
    },
    ...overrides,
  });
}

describe("projectTaskGateEvidence / renderTaskGateEvidenceSection", () => {
  it("names each gate row AND the enabled gate that produced zero result rows", () => {
    const rendered = renderTaskGateEvidenceSection(rufu326Card());

    expect(rendered).toContain(
      "Gate & merge evidence (canonical bounded projection):",
    );
    expect(rendered).toContain("enabledGates: plan-review, code-review, post-merge-verification");
    expect(lineFor(rendered, "plan-review")).toBe(
      "gate plan-review: status=passed phase=pre-merge verdict=APPROVE_WITH_NOTES completedAt=2026-10-08T12:00:00.000Z",
    );
    expect(lineFor(rendered, "code-review")).toBe(
      "gate code-review: status=passed phase=pre-merge verdict=APPROVE_WITH_NOTES completedAt=2026-10-08T13:00:00.000Z",
    );
    // The half of the RUFU-326 lie: a required gate with no row was invisible on every surface.
    expect(lineFor(rendered, "post-merge-verification")).toBe(
      "gate post-merge-verification: enabled, no-result (zero result rows - gate has not run)",
    );
    expect(rendered).toContain(
      "merge: mergedAt=2026-10-08T13:09:46.501Z mergeConfirmed=true commitSha=2b14f9b0972a",
    );
  });

  it("distinguishes an absent enablement list from a proven zero-gate card", () => {
    const unknown = renderTaskGateEvidenceSection(card({ workflowStepResults: [] }));
    expect(unknown).toContain(
      "enabledGates: unknown (enabledWorkflowSteps absent - zero gates NOT proven)",
    );
    expect(unknown).not.toContain("no-result");

    // An explicit empty set is a DIFFERENT answer and must not borrow the unknown wording.
    const provenEmpty = renderTaskGateEvidenceSection(card({ enabledWorkflowSteps: [] }));
    expect(provenEmpty).toContain(
      "enabledGates: none (enabledWorkflowSteps is an empty set - zero gates proven)",
    );
    expect(provenEmpty).not.toContain("zero gates NOT proven");
  });

  it("states merge keys explicitly on a fresh card instead of omitting the block", () => {
    const rendered = renderTaskGateEvidenceSection(card());
    expect(rendered).toContain("merge: mergedAt=null mergeConfirmed=false commitSha=null");
    expect(rendered).not.toContain("noOpMerge");
  });

  it("reads every merge key from mergeDetails and appends noOpMerge only when the record says so", () => {
    const landed = renderTaskGateEvidenceSection(card({
      mergeDetails: {
        mergedAt: "2026-11-30T09:00:00.000Z",
        mergeConfirmed: true,
        commitSha: "abc123def456",
      },
    }));
    expect(landed).toContain("merge: mergedAt=2026-11-30T09:00:00.000Z mergeConfirmed=true commitSha=abc123def456");
    expect(landed).not.toContain("noOpMerge");

    const noOp = renderTaskGateEvidenceSection(card({
      mergeDetails: { mergedAt: "2026-11-30T09:00:00.000Z", mergeConfirmed: true, noOpMerge: true },
    }));
    expect(noOp).toContain("merge: mergedAt=2026-11-30T09:00:00.000Z mergeConfirmed=true commitSha=null noOpMerge=true");

    // Branch evidence is not a landing: landedBranchTipSha must never be projected as commitSha.
    const branchOnly = renderTaskGateEvidenceSection(card({
      mergeDetails: { landedBranchTipSha: "deadbeefcafe" },
    }));
    expect(branchOnly).toContain("merge: mergedAt=null mergeConfirmed=false commitSha=null");
  });

  it("cannot be fooled by a flat-key lookalike record: merge evidence comes from mergeDetails only", () => {
    /*
    One explicit double cast, and only here: `Task` has no flat merge field, so a fixture that carries
    them is NOT a Task. It is the shape a careless projection would still print as `mergeConfirmed=true`,
    which is exactly how a landed-card assertion could pass by accident. It must render all-null instead.
    */
    const lookalike = {
      ...card(),
      mergedAt: "2026-10-08T13:09:46.501Z",
      mergeConfirmed: true,
      commitSha: "2b14f9b0972a",
      noOpMerge: true,
    } as unknown as Task;

    expect(renderTaskGateEvidenceSection(lookalike)).toContain(
      "merge: mergedAt=null mergeConfirmed=false commitSha=null",
    );
    expect(renderTaskGateEvidenceSection(lookalike)).not.toContain("noOpMerge");
    expect(projectTaskGateEvidence(lookalike).merge).toEqual({
      mergedAt: null,
      mergeConfirmed: false,
      commitSha: null,
      noOpMerge: false,
    });
  });

  it("prints the bypass tokens on a bypassed row and nowhere else on any other card", () => {
    const bypassed = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [row({
        workflowStepId: "code-review",
        status: "skipped",
        bypassedAt: "2026-10-08T14:00:00.000Z",
        bypassedBy: "operator",
        bypassedFromStatus: "failed",
        // Free-text operator prose is deliberately NOT projected.
        bypassReason: "reviewer lane died twice, merged on operator judgement",
      })],
    }));
    expect(lineFor(bypassed, "code-review")).toBe(
      "gate code-review: status=skipped phase=unset bypassedAt=2026-10-08T14:00:00.000Z bypassedBy=operator bypassedFrom=failed",
    );
    expect(bypassed).not.toContain("reviewer lane died");

    const clean = renderTaskGateEvidenceSection(rufu326Card());
    expect(clean).not.toMatch(/bypassed(At|By|From)=/);
  });

  it("renders a remediation archive as archivedAt, never as an operator bypass", () => {
    const archived = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [row({
        workflowStepId: "code-review",
        status: "skipped",
        remediationArchivedAt: "2026-10-08T15:00:00.000Z",
        remediationArchivedFromStatus: "failed",
      })],
    }));
    expect(lineFor(archived, "code-review")).toContain("archivedAt=2026-10-08T15:00:00.000Z");
    expect(archived).not.toMatch(/bypassed(At|By|From)=/);
  });

  it("marks a retired planning episode NOT current evidence ahead of its approving status", () => {
    /*
    `supersedePlanReviewResults` STAMPS the existing row rather than deleting it, so this passed/APPROVE
    row is still the ONLY row for `plan-review`. Rendered raw it would hand a lane an approval the durable
    record already retired — every gate authority (`isPlanReviewSatisfied`, `hasRecordedCodeReviewVerdict`,
    `getLatestFailedPreMergeReviewStep`, the operator bypass) treats it as non-current.
    */
    const retired = rufu326Card({
      workflowStepResults: [
        row({
          workflowStepId: "plan-review",
          status: "passed",
          verdict: "APPROVE",
          verdictRequired: true,
          completedAt: "2026-10-01T10:00:00.000Z",
          supersededAt: "2026-10-05T11:00:00.000Z",
          supersededReason: "respecify",
        }),
        row({ workflowStepId: "code-review", verdict: "APPROVE_WITH_NOTES" }),
      ],
    });
    const rendered = renderTaskGateEvidenceSection(retired);
    const line = lineFor(rendered, "plan-review");

    expect(line.startsWith("gate plan-review: superseded (not current evidence) status=passed")).toBe(true);
    expect(line).toContain("supersededAt=2026-10-05T11:00:00.000Z supersededReason=respecify");
    // Left-to-right reads must not see an approval first.
    expect(line.indexOf("superseded (not current evidence)")).toBeLessThan(line.indexOf("status="));
    // A row that ran is never reported as never having run.
    expect(rendered).not.toContain("gate plan-review: enabled, no-result");

    const projection = projectTaskGateEvidence(retired);
    expect(projection.gates.find((gate) => gate.workflowStepId === "plan-review")?.superseded).toBe(true);
    expect(projection.gates.find((gate) => gate.workflowStepId === "code-review")?.superseded).toBeUndefined();
  });

  it("reports a supersededReason outside the declared enum as unknown, and never lets it decide alone", () => {
    const oddReason = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["plan-review"],
      workflowStepResults: [row({
        workflowStepId: "plan-review",
        supersededAt: "2026-10-05T11:00:00.000Z",
        supersededReason: "replaced" as unknown as WorkflowStepResult["supersededReason"],
      })],
    }));
    expect(lineFor(oddReason, "plan-review")).toContain("superseded (not current evidence)");
    expect(oddReason).toContain("supersededReason=unknown");

    // A reason with no stamp is not a retirement: `supersededAt != null` is the sole authority.
    const reasonOnly = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["plan-review"],
      workflowStepResults: [row({ workflowStepId: "plan-review", supersededReason: "respecify" })],
    }));
    expect(lineFor(reasonOnly, "plan-review")).toBe("gate plan-review: status=passed phase=unset");
    expect(reasonOnly).not.toContain("superseded");
  });

  it("bounds the block at MAX_GATE_EVIDENCE_LINES gate lines and says how many it omitted", () => {
    const many = card({
      enabledWorkflowSteps: Array.from({ length: MAX_GATE_EVIDENCE_LINES + 5 }, (_unused, index) => `gate-${index}`),
    });
    const rendered = renderTaskGateEvidenceSection(many);

    expect(gateLines(rendered).filter((line) => line.startsWith("gate "))).toHaveLength(MAX_GATE_EVIDENCE_LINES);
    expect(rendered).toContain("... and 5 more gate line(s) (bounded projection)");

    const projection = projectTaskGateEvidence(many);
    expect(projection.truncated).toBe(true);
    expect(projection.omittedCount).toBe(5);
    expect(projection.gates).toHaveLength(MAX_GATE_EVIDENCE_LINES);
  });

  it("keeps evidence visible for a row whose id is not in the enabled set", () => {
    const rendered = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["plan-review"],
      workflowStepResults: [
        row({ workflowStepId: "plan-review" }),
        row({ workflowStepId: "post-merge-verification", phase: "post-merge", status: "skipped", notRunReason: "tooling-unavailable" }),
      ],
    }));
    expect(lineFor(rendered, "post-merge-verification")).toBe(
      "gate post-merge-verification: result-only (not in enabledWorkflowSteps): status=skipped phase=post-merge notRunReason=tooling-unavailable",
    );
    expect(projectTaskGateEvidence(card()) // no enablement list at all
      .gates.every((gate) => gate.inEnabledSet === false)).toBe(true);
  });

  it("treats the LAST entry for one workflowStepId as the current row", () => {
    const rendered = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [
        row({ workflowStepId: "code-review", status: "failed", verdict: "REVISE" }),
        row({ workflowStepId: "code-review", status: "passed", verdict: "APPROVE", completedAt: "2026-10-09T08:00:00.000Z" }),
      ],
    }));
    expect(lineFor(rendered, "code-review")).toBe(
      "gate code-review: status=passed phase=unset verdict=APPROVE completedAt=2026-10-09T08:00:00.000Z",
    );
  });

  it("names a gate that owed a verdict and reported none", () => {
    const rendered = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [row({ workflowStepId: "code-review", status: "pending", verdictRequired: true })],
    }));
    expect(lineFor(rendered, "code-review")).toBe(
      "gate code-review: status=pending phase=unset verdict=absent verdictRequired=true",
    );
  });

  it("renders phase=unset rather than inventing a phase, and stays non-empty for a null record", () => {
    const rendered = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["plan-review"],
      workflowStepResults: [row({ workflowStepId: "plan-review" })],
    }));
    expect(lineFor(rendered, "plan-review")).toContain("phase=unset");
    expect(renderTaskGateEvidenceSection(null)).toContain(
      "Gate & merge evidence (canonical bounded projection):",
    );
    expect(renderTaskGateEvidenceSection(undefined)).toContain(
      "merge: mergedAt=null mergeConfirmed=false commitSha=null",
    );
  });

  it("never renders payload prose", () => {
    const rendered = renderTaskGateEvidenceSection(card({
      enabledWorkflowSteps: ["code-review"],
      workflowStepResults: [row({
        workflowStepId: "code-review",
        output: "SECRET_OUTPUT_SENTINEL",
        notes: "SECRET_NOTES_SENTINEL",
        arbitrationNotes: "SECRET_ARBITRATION_SENTINEL",
        findings: [{ id: "f-1", severity: "critical", detail: "SECRET_FINDING_SENTINEL" }],
      })],
    }));
    for (const sentinel of ["SECRET_OUTPUT_SENTINEL", "SECRET_NOTES_SENTINEL", "SECRET_ARBITRATION_SENTINEL", "SECRET_FINDING_SENTINEL"]) {
      expect(rendered).not.toContain(sentinel);
    }
  });
});
