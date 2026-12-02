/*
FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
`createTaskShowTool` is the shared read factory behind the heartbeat read tools AND dashboard chat
(`packages/dashboard/src/chat.ts` passes it straight through), so this one surface serves more lanes than
any other. It is pinned here against the real factory with a fake store, on the card shape the report
measured: a 60 000-character PROMPT.md that exceeds `trimSemanticToolRead`'s 12 000-character budget.
Every assertion names WHICH field arrived — "the call succeeded" is exactly the green that hid the defect.
*/
import { describe, expect, it, vi } from "vitest";
import { renderTaskGateEvidenceSection, type Task, type TaskStore } from "@fusion/core";
import { createTaskShowTool } from "../agent-tools.js";

const MERGED_AT = "2026-10-08T13:09:46.501Z";
const COMMIT_SHA = "2b14f9b0972a";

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
    // Large enough that the tool-read budget tail-cuts the card body.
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
    mergeDetails: { mergedAt: MERGED_AT, mergeConfirmed: true, commitSha: COMMIT_SHA },
    ...overrides,
  } as Task;
}

async function show(task: Task): Promise<string> {
  const store = {
    getTask: vi.fn(async () => task),
  } as unknown as TaskStore;
  const result = await createTaskShowTool(store).execute("call", { id: task.id });
  const content = (result as { content: Array<{ text?: string }> }).content;
  return content.map((part) => part.text ?? "").join("\n");
}

describe("shared fn_task_show factory renders canonical gate/merge evidence", () => {
  it("returns the core projection verbatim on a card far past the read budget", async () => {
    const task = card();
    const text = await show(task);

    expect(task.prompt!.length).toBeGreaterThan(60_000);
    expect(text).toContain(renderTaskGateEvidenceSection(task));
    expect(text).toContain(
      "gate post-merge-verification: enabled, no-result (zero result rows - gate has not run)",
    );
    expect(text).toContain(`merge: mergedAt=${MERGED_AT} mergeConfirmed=true commitSha=${COMMIT_SHA}`);
    expect(text).toContain("gate code-review: status=passed phase=pre-merge verdict=APPROVE_WITH_NOTES");
  });

  it("places the evidence ahead of the truncation marker so a large spec cannot hide it", async () => {
    const text = await show(card());
    const evidenceAt = text.indexOf("Gate & merge evidence");
    const truncatedAt = text.indexOf("[Output truncated;");

    expect(evidenceAt).toBeGreaterThanOrEqual(0);
    // The card body IS cut by the 12 000-char budget — that is the pre-existing contract this keeps.
    expect(truncatedAt).toBeGreaterThan(evidenceAt);
    // And the cut never reaches the block: every enumerated gate is still named.
    expect(text.slice(0, truncatedAt)).toContain("gate post-merge-verification");
  });

  it("describes the block without ever spelling the bypass audit tokens", async () => {
    const description = createTaskShowTool({} as unknown as TaskStore).description ?? "";
    expect(description).toContain("gate and merge evidence");
    expect(description).not.toMatch(/bypassed(At|By|From)/);
    // A card with no waiver must not be able to produce the tokens from any other part of the surface.
    expect(await show(card())).not.toMatch(/bypassed(At|By|From)=/);
  });

  it("marks a retired planning episode as not current evidence instead of an approval", async () => {
    const retired = card({
      workflowStepResults: [
        {
          workflowStepId: "plan-review",
          workflowStepName: "Plan Review",
          status: "passed",
          phase: "pre-merge",
          verdict: "APPROVE",
          verdictRequired: true,
          completedAt: "2026-10-01T10:00:00.000Z",
          supersededAt: "2026-10-05T11:00:00.000Z",
          supersededReason: "respecify",
        },
      ],
    });
    const text = await show(retired);

    expect(text).toContain("gate plan-review: superseded (not current evidence) status=passed");
    const line = text.split("\n").find((entry) => entry.startsWith("gate plan-review: "))!;
    expect(line.indexOf("superseded (not current evidence)")).toBeLessThan(line.indexOf("status="));
    expect(text).toContain("supersededAt=2026-10-05T11:00:00.000Z supersededReason=respecify");
  });

  it("still answers for a card that never declared any gate", async () => {
    const bare = card({ enabledWorkflowSteps: undefined, workflowStepResults: undefined, mergeDetails: undefined });
    const text = await show(bare);

    expect(text).toContain("enabledGates: unknown (enabledWorkflowSteps absent - zero gates NOT proven)");
    expect(text).toContain("merge: mergedAt=null mergeConfirmed=false commitSha=null");
  });
});
