/*
FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
The triage/planner lane reads other people's cards to decide whether work already exists, so a planner
that cannot see gate state re-plans landed work. Its `fn_task_show` is a bespoke registration, and the
only thing that keeps a bespoke surface honest is a pure formatter that can be asserted against the same
core renderer the other four surfaces print.
*/
import { describe, expect, it } from "vitest";
import { renderTaskGateEvidenceSection, type Task } from "@fusion/core";
import { formatTriageTaskShowText } from "../triage.js";

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-326",
    description: "Verify gate and merge evidence from an agent lane",
    column: "in-review",
    dependencies: ["RUFU-300"],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-10-08T17:00:00.000Z",
    updatedAt: "2026-10-08T17:40:00.000Z",
    prompt: `# Task: RUFU-326\n${"specification body\n".repeat(4_000)}`,
    enabledWorkflowSteps: ["plan-review", "code-review", "post-merge-verification"],
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T12:00:00.000Z",
      },
      {
        workflowStepId: "code-review",
        workflowStepName: "Code Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-10-08T13:00:00.000Z",
      },
    ],
    mergeDetails: {
      mergedAt: "2026-10-08T13:09:46.501Z",
      mergeConfirmed: true,
      commitSha: "2b14f9b0972a",
    },
    ...overrides,
  } as Task;
}

describe("triage fn_task_show gate/merge evidence", () => {
  it("renders the core projection verbatim on a card with a very large spec", () => {
    const task = card();
    const text = formatTriageTaskShowText(task);

    expect(text).toContain(renderTaskGateEvidenceSection(task));
    expect(text).toContain(
      "gate post-merge-verification: enabled, no-result (zero result rows - gate has not run)",
    );
    expect(text).toContain(
      "merge: mergedAt=2026-10-08T13:09:46.501Z mergeConfirmed=true commitSha=2b14f9b0972a",
    );
  });

  it("renders the evidence before the PROMPT.md body, never after it", () => {
    const text = formatTriageTaskShowText(card());
    expect(text.indexOf("Gate & merge evidence")).toBeLessThan(text.indexOf("PROMPT.md:"));
  });

  it("keeps comment bodies reachable after the block was added", () => {
    const task = card({
      comments: [{ id: "c-1", text: "check the gate rows first", author: "user", createdAt: "2026-10-08T18:00:00.000Z" }],
    });
    const text = formatTriageTaskShowText(task, ["c-1"]);
    expect(text).toContain("[c-1] comment by user at");
    expect(text).toContain("check the gate rows first");
  });

  it("marks a retired planning episode as not current evidence", () => {
    const retired = card({
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          status: "passed",
          phase: "pre-merge",
          verdict: "APPROVE",
          verdictRequired: true,
          supersededAt: "2026-10-05T11:00:00.000Z",
          supersededReason: "respecify",
        },
      ],
    });
    const text = formatTriageTaskShowText(retired);
    const line = text.split("\n").find((entry) => entry.startsWith("gate plan-review: "))!;

    expect(line.indexOf("superseded (not current evidence)")).toBeLessThan(line.indexOf("status="));
    expect(text).not.toContain("gate plan-review: enabled, no-result");
  });

  it("says the enablement is unknown rather than implying zero gates", () => {
    const text = formatTriageTaskShowText(card({ enabledWorkflowSteps: undefined, workflowStepResults: undefined }));
    expect(text).toContain("enabledGates: unknown (enabledWorkflowSteps absent - zero gates NOT proven)");
    expect(text).not.toMatch(/bypassed(At|By|From)=/);
  });
});
