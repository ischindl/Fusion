import { readFile } from "node:fs/promises";

import { type RunMutationContext, type TaskStore } from "@fusion/core";
import { describe, expect, it, vi } from "vitest";
import { createTaskPromptWriteTool as createTriagePromptWriteTool } from "../agent-tools.js";
import { createTaskPromptWriteTool as createPlanReviewPromptWriteTool } from "../executor/shared-worker-tools.js";

const TASK_ID = "FN-142";
const CONTENT = "# Verified plan";

async function runTool(tool: { execute: (...args: any[]) => Promise<any> }, content = CONTENT) {
  return tool.execute("call-prompt", { content }, undefined, undefined, undefined);
}

function getText(result: any): string {
  const first = result?.content?.[0];
  return first?.type === "text" ? first.text : "";
}

function createProductionShapedStore() {
  const updateTask = vi.fn().mockResolvedValue({ id: TASK_ID });
  const getTask = vi.fn().mockResolvedValue({ id: TASK_ID, prompt: CONTENT });
  return {
    store: { updateTask, getTask } as unknown as TaskStore,
    updateTask,
    getTask,
  };
}

describe("planning prompt-write surfaces", () => {
  /*
  FNXC:PlanArtifactPersistence 2026-08-22-03:37:
  Initial planning, replanning, Plan Review repair, and reviewer inline repair must all retain the
  same fail-closed PROMPT.md read-back. Their task-row mutation result intentionally has no prompt.
  */
  it("confirms initial triage and replanning writes through the production factory with its run context", async () => {
    const { store, updateTask } = createProductionShapedStore();
    const runContext = { agentId: "triage-agent", runId: "run-142" } as RunMutationContext;

    const result = await runTool(createTriagePromptWriteTool(store, TASK_ID, runContext));

    expect(updateTask).toHaveBeenCalledWith(TASK_ID, { prompt: CONTENT }, runContext);
    expect(getText(result)).toBe(`Updated PROMPT.md for ${TASK_ID}.`);
  });

  it("rejects an invalid Markdown dependency before either prompt-write surface mutates", async () => {
    // RUFU-545: the `zero` class belongs to a document whose headings run 1..n, where `0` names no
    // heading. Headings numbered 12 / 8 used to be legal display text and now refuse as unreadable
    // numbering, so the two classes are asserted separately below - both still gate the write.
    const invalid = "### Step 1: First\n### Step 2 (depends: 0): Second";
    const triage = createProductionShapedStore();
    const review = createProductionShapedStore();
    const triageResult = await runTool(createTriagePromptWriteTool(triage.store, TASK_ID), invalid);
    const reviewResult = await runTool(createPlanReviewPromptWriteTool({ store: review.store, getRunContextFor: vi.fn() } as any, TASK_ID), invalid);
    expect(getText(triageResult)).toContain("step 2 depends on invalid step 0 (zero)");
    expect(getText(reviewResult)).toContain("step 2 depends on invalid step 0 (zero)");
    expect(triage.updateTask).not.toHaveBeenCalled();
    expect(review.updateTask).not.toHaveBeenCalled();

    const unreadable = "### Step 12: First\n### Step 8 (depends: 0): Second";
    const gatedTriage = createProductionShapedStore();
    const gatedReview = createProductionShapedStore();
    expect(getText(await runTool(createTriagePromptWriteTool(gatedTriage.store, TASK_ID), unreadable)))
      .toContain("depends on unreadable heading numbering");
    expect(getText(await runTool(createPlanReviewPromptWriteTool({ store: gatedReview.store, getRunContextFor: vi.fn() } as any, TASK_ID), unreadable)))
      .toContain("depends on unreadable heading numbering");
    expect(gatedTriage.updateTask).not.toHaveBeenCalled();
    expect(gatedReview.updateTask).not.toHaveBeenCalled();
  });

  it("confirms Plan Review repair writes through the shared worker registration", async () => {
    const { store, updateTask } = createProductionShapedStore();
    const runContext = { agentId: "review-agent", runId: "run-143" } as RunMutationContext;
    const deps = { store, getRunContextFor: vi.fn().mockReturnValue(runContext) } as any;

    const result = await runTool(createPlanReviewPromptWriteTool(deps, TASK_ID));

    expect(deps.getRunContextFor).toHaveBeenCalledWith(TASK_ID);
    expect(updateTask).toHaveBeenCalledWith(TASK_ID, { prompt: CONTENT }, runContext);
    expect(getText(result)).toBe(`Updated PROMPT.md for ${TASK_ID}.`);
  });

  it("keeps reviewer inline repair wired to the same production prompt-write factory", async () => {
    const reviewerSource = await readFile(new URL("../execution/reviewer.ts", import.meta.url), "utf8");
    const { store } = createProductionShapedStore();

    expect(reviewerSource).toContain("createTaskPromptWriteTool(options.store, options.taskId)");
    expect(getText(await runTool(createTriagePromptWriteTool(store, TASK_ID)))).toBe(`Updated PROMPT.md for ${TASK_ID}.`);
  });

  it("never treats a promptless updateTask row as verification evidence", async () => {
    const updateTask = vi.fn().mockResolvedValue({ id: TASK_ID });
    const getTask = vi.fn().mockResolvedValue(null);
    const store = { updateTask, getTask } as unknown as TaskStore;

    const result = await runTool(createTriagePromptWriteTool(store, TASK_ID));

    expect(updateTask).toHaveBeenCalledTimes(1);
    /*
    FNXC:PlanArtifactPersistence 2026-09-24-00:45:
    The authoritative read-back is the LAST of these reads. This assertion originally counted ONE
    `store.getTask`; FN-258 (14babc48fb) deleted a pre-write scope read and the count was never updated,
    and RUFU-693's step-shape guard (`submissionRequiresExecutableSteps`, 2026-11-13) then added its own
    pre-write row read, so the case sat red at main tip with a 2-vs-1 failure that described nothing but
    its own staleness. Measured and re-pinned 2026-11-24 (RUFU-1151): the count is TWO reads — the shape
    guard's row read before the write, then the authoritative read-back after it — and the grammar guard
    added by RUFU-1151 reads the row ONLY when a `## Plan Premises` section actually breaks its grammar,
    which a premises-free document like this one never does, so this fixture's count is unchanged by that
    card. Asserting the count still earns its keep: an added unconditional pre-read would be exactly the
    regression a census catches.

    The invariant this case owns is unchanged: the write must be verified by reading the task back, and a
    promptless read-back must reject rather than report success.
    */
    expect(getTask).toHaveBeenCalledTimes(2);
    expect(getTask).toHaveBeenNthCalledWith(2, TASK_ID);
    expect(getTask).toHaveBeenCalledWith(TASK_ID);
    expect(getText(result)).toContain("could not be verified");
  });
});
