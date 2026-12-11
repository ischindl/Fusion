/*
FNXC:SpecRenderFallback 2026-12-11-03:14 (RUFU-1422):
Renderer-surface assertions for the RUFU-367 incident, per the card's Surface Enumeration:
`createTaskShowTool` (agent `fn_task_show`) and `formatTriageTaskShowText` (triage lane) are two of
the three render sites printing `task.prompt || "(not yet specified)"`. The hydration fallback lives
in core's `getTaskImpl` (proven end-to-end in the core pg harness); these tests pin each renderer's
half of the invariant: a task whose hydration recovered the approved plan text from the `plan` task
document renders the plan body, and the placeholder is reachable ONLY in the truthful
genuinely-unplanned state (empty prompt, no document).
*/
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { createTaskShowTool } from "../agent-tools.js";
import { formatTriageTaskShowText } from "../triage.js";

const PLAN_BODY = "# Task: RUFU-T - Approved plan\n\n## Mission\n\nThe full approved plan body.\n";

function card(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-T",
    description: "Spec-render fallback surface check",
    column: "todo",
    dependencies: [],
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-12-10T09:00:00.000Z",
    updatedAt: "2026-12-10T21:00:00.000Z",
    enabledWorkflowSteps: ["plan-review", "code-review"],
    workflowStepResults: [
      {
        workflowStepId: "plan-review",
        workflowStepName: "Plan Review",
        status: "passed",
        phase: "pre-merge",
        verdict: "APPROVE_WITH_NOTES",
        verdictRequired: true,
        completedAt: "2026-12-10T09:43:43.992Z",
      },
    ],
    ...overrides,
  } as Task;
}

async function showViaAgentTool(task: Task): Promise<string> {
  const store = {
    getTask: vi.fn(async () => task),
  } as unknown as TaskStore;
  const result = await createTaskShowTool(store).execute("call", { id: task.id });
  const content = (result as { content: Array<{ text?: string }> }).content;
  return content.map((part) => part.text ?? "").join("\n");
}

describe("fn_task_show (agent lane) renders a fallback-hydrated approved plan (RUFU-1422)", () => {
  it("prints the plan body recovered from the plan document, never the placeholder", async () => {
    const text = await showViaAgentTool(card({ prompt: PLAN_BODY }));
    expect(text).toContain("The full approved plan body.");
    expect(text).not.toContain("(not yet specified)");
  });

  it("negative control: a genuinely unplanned card (empty prompt) still prints the placeholder", async () => {
    const text = await showViaAgentTool(card({ prompt: "" }));
    expect(text).toContain("(not yet specified)");
  });
});

describe("formatTriageTaskShowText renders a fallback-hydrated approved plan (RUFU-1422)", () => {
  it("prints the plan body recovered from the plan document, never the placeholder", () => {
    const text = formatTriageTaskShowText(card({ prompt: PLAN_BODY }));
    expect(text).toContain("The full approved plan body.");
    expect(text).not.toContain("(not yet specified)");
  });

  it("negative control: a genuinely unplanned card (empty prompt) still prints the placeholder", () => {
    const text = formatTriageTaskShowText(card({ prompt: "" }));
    expect(text).toContain("(not yet specified)");
  });
});