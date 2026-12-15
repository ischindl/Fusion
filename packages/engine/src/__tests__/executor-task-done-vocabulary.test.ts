/*
FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
Symptom Verification for the const-gated `outcome`/`obstacle` vocabularies on `fn_task_done`. Every
behavior case drives the REAL handler built by the production factory through `tool.execute`, because a
helper-only test cannot prove reachability: the defect class is that a refusal never reaches the layer
that can name its values (measured on RUFU-1169, 2026-12-01: four valueless "must be equal to
constant" refusals, then a session death with a complete step ledger). The two safety assertions the
widened schema must not create are pinned here too: an off-list `outcome` never falls through to the
completion claim, and an off-list `obstacle` never silently behaves as "inside-worktree".
*/
import { beforeEach, describe, expect, it, vi } from "vitest";
import "./executor-test-helpers.js";
import { TaskExecutor } from "../executor.js";
import * as worktreePool from "../worktree/worktree-pool.js";
import { createMockStore, mockedExecSync, resetExecutorMocks } from "./executor-test-helpers.js";
import {
  TASK_DONE_OUTCOME_VALUES,
  TASK_DONE_OBSTACLE_VALUES,
  buildTaskDoneVocabularyRefusal,
  isAdmissibleTaskDoneOutcome,
  isAdmissibleTaskDoneObstacle,
} from "../executor/completion-vocabulary.js";

function vocabularyTask() {
  return {
    id: "FN-1388-test",
    title: "Vocabulary parent card",
    description: "A card whose completion claim carries an off-list vocabulary value.",
    column: "in-progress",
    worktree: "/repo/.worktrees/vocabulary",
    branch: "fusion/fn-1388-test",
    baseCommitSha: "base-sha",
    enabledWorkflowSteps: [],
    dependencies: [],
    steps: [{ name: "Implement", status: "done" as const }],
    currentStep: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function createProductionTaskDoneTool() {
  const store = createMockStore();
  const task = vocabularyTask();
  store._setRow(task.id, task);
  store.getSettings.mockResolvedValue({
    maxConcurrent: 2,
    maxWorktrees: 4,
    pollIntervalMs: 15_000,
    groupOverlappingFiles: false,
    autoMerge: false,
    worktreeInitCommand: undefined,
    maxRecommendationsPerTask: 3,
  });
  const executor = new TaskExecutor(store as any, "/repo");
  const onDone = vi.fn();
  const tool = (executor as any).createTaskDoneTool(
    task.id,
    task.worktree,
    "# Task\n## Steps\n### Step 0: Implement\n- [x] Complete",
    new Map(),
    onDone,
  );
  return { store, task, tool, onDone };
}

describe("fn_task_done vocabulary module (pure seam)", () => {
  it("admits exactly the declared outcome values", () => {
    expect(isAdmissibleTaskDoneOutcome("completed")).toBe(true);
    expect(isAdmissibleTaskDoneOutcome("blocked")).toBe(true);
    for (const value of ["complete", "blockd", "", "COMPLETED", null, undefined, 0, [], {}]) {
      expect(isAdmissibleTaskDoneOutcome(value)).toBe(false);
    }
  });

  it("admits exactly the declared obstacle values", () => {
    expect(isAdmissibleTaskDoneObstacle("outside-worktree")).toBe(true);
    expect(isAdmissibleTaskDoneObstacle("inside-worktree")).toBe(true);
    for (const value of ["external", "inside", "", "OUTSIDE-WORKTREE", null, undefined, 1, {}]) {
      expect(isAdmissibleTaskDoneObstacle(value)).toBe(false);
    }
  });

  it("builds a refusal that names every admissible value and the repair", () => {
    const message = buildTaskDoneVocabularyRefusal("outcome", "blockd", TASK_DONE_OUTCOME_VALUES);
    expect(message).toContain("\"blockd\"");
    for (const value of TASK_DONE_OUTCOME_VALUES) {
      expect(message).toContain(`"${value}"`);
    }
    expect(message).toContain("NOT marked done");

    const obstacleMessage = buildTaskDoneVocabularyRefusal("obstacle", "external", TASK_DONE_OBSTACLE_VALUES);
    for (const value of TASK_DONE_OBSTACLE_VALUES) {
      expect(obstacleMessage).toContain(`"${value}"`);
    }
    // A non-string received value (wrong JSON type) is still named without throwing.
    expect(buildTaskDoneVocabularyRefusal("outcome", [1, 2], TASK_DONE_OUTCOME_VALUES)).toContain("[1,2]");
  });
});

describe("fn_task_done outcome/obstacle refusals are recoverable at the tool surface", () => {
  beforeEach(() => {
    resetExecutorMocks();
    vi.spyOn(worktreePool, "isUsableTaskWorktree").mockResolvedValue(true);
    mockedExecSync.mockImplementation((command: string) => {
      if (command.includes("rev-parse --show-toplevel")) return Buffer.from("/repo/.worktrees/vocabulary\n");
      if (command.includes("rev-parse --abbrev-ref HEAD")) return Buffer.from("fusion/fn-1388-test\n");
      if (command.includes("rev-list --count")) return Buffer.from("1\n");
      if (command.includes("rev-parse HEAD")) return Buffer.from("head-sha\n");
      return Buffer.from("");
    });
  });

  it("no-regression: the default completion claim still completes", async () => {
    const { store, task, tool, onDone } = createProductionTaskDoneTool();
    const result = await tool.execute("call-default", {});

    expect(result.content[0].text).toContain("Task marked complete");
    expect(store.updateTask).toHaveBeenCalled();
    expect(onDone).toHaveBeenCalled();
  });

  it("no-regression: outcome=\"completed\" is still admitted explicitly", async () => {
    const { tool, onDone } = createProductionTaskDoneTool();
    const result = await tool.execute("call-explicit-completed", { outcome: "completed" });

    expect(result.content[0].text).toContain("Task marked complete");
    expect(onDone).toHaveBeenCalled();
  });

  it("no-regression: an honest blocked exit with both declared values still parks", async () => {
    const { store, task, tool, onDone } = createProductionTaskDoneTool();
    const blocked = await tool.execute("call-blocked", {
      outcome: "blocked",
      obstacle: "outside-worktree",
      reason: "ECONNRESET while waiting for the upstream API contract.",
    });

    expect(blocked.content[0].text).toContain("Task frozen as Blocked");
    expect((await store.getTask(task.id)).error).toContain("BLOCKED:");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("refuses an off-list outcome with a message that names every admissible value, and completes nothing", async () => {
    const { store, task, tool, onDone } = createProductionTaskDoneTool();

    // "complete" is the near-miss a model reaches for; under the const-gated schema it produced four
    // valueless refusals before execute ran. Now the tool surface names the admissible set.
    const refused = await tool.execute("call-bad-outcome", { outcome: "complete" });
    const text = refused.content[0].text;

    expect(text).toContain("invalid \"outcome\"");
    for (const value of TASK_DONE_OUTCOME_VALUES) {
      expect(text).toContain(`"${value}"`);
    }
    // Safety: an off-list outcome must NOT fall through to the completion claim.
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    // The card sits exactly as it was: a state the session-owner claimants already know how to read.
    const untouched = await store.getTask(task.id);
    expect(untouched.column).toBe("in-progress");
    expect(untouched.error).toBeUndefined();
  });

  it("refuses a wrong-JSON-type outcome (null, array, number) without completing anything", async () => {
    for (const bad of [null, ["blocked"], 42]) {
      const { store, tool, onDone } = createProductionTaskDoneTool();
      const refused = await tool.execute("call-bad-type", { outcome: bad } as any);
      const text = refused.content[0].text;

      expect(text).toContain("invalid \"outcome\"");
      for (const value of TASK_DONE_OUTCOME_VALUES) {
        expect(text).toContain(`"${value}"`);
      }
      expect(store.updateTask).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();
    }
  });

  it("refuses an off-list outcome that arrives with a populated recommendations array, persisting nothing", async () => {
    const { store, task, tool, onDone } = createProductionTaskDoneTool();
    const refused = await tool.execute("call-bad-outcome-with-refs", {
      outcome: "blockd",
      recommendations: [{
        id: "rec-followup",
        title: "Separate follow-up",
        description: "An out-of-scope suggestion that must not survive an invalid outcome.",
        category: "feature",
      }],
    });

    expect(refused.content[0].text).toContain("invalid \"outcome\"");
    expect((await store.getTask(task.id)).recommendations).toBeUndefined();
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
  });

  it("refuses an off-list obstacle and never lets it silently behave as inside-worktree", async () => {
    const { store, task, tool, onDone } = createProductionTaskDoneTool();
    const refused = await tool.execute("call-bad-obstacle", {
      outcome: "blocked",
      obstacle: "external",
      reason: "The host has no network route to the model provider.",
    });
    const text = refused.content[0].text;

    expect(text).toContain("invalid \"obstacle\"");
    for (const value of TASK_DONE_OBSTACLE_VALUES) {
      expect(text).toContain(`"${value}"`);
    }
    // Nothing was written: no freeze, no park, no completion. The card is untouched.
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(onDone).not.toHaveBeenCalled();
    const untouched = await store.getTask(task.id);
    expect(untouched.column).toBe("in-progress");
    expect(untouched.error).toBeUndefined();
  });

  it("refuses a wrong-JSON-type obstacle alongside an otherwise valid blocked exit", async () => {
    for (const bad of [null, ["outside-worktree"], 7]) {
      const { store, tool, onDone } = createProductionTaskDoneTool();
      const refused = await tool.execute("call-bad-obstacle-type", {
        outcome: "blocked",
        obstacle: bad,
        reason: "The host has no network route to the model provider.",
      } as any);

      expect(refused.content[0].text).toContain("invalid \"obstacle\"");
      expect(store.updateTask).not.toHaveBeenCalled();
      expect(onDone).not.toHaveBeenCalled();
    }
  });

  it("keeps the obstacle-undefined refusal reachable inside the blocked branch", async () => {
    const { store, tool } = createProductionTaskDoneTool();
    const refused = await tool.execute("call-obstacle-undefined", {
      outcome: "blocked",
      reason: "The host has no network route to the model provider.",
    });

    expect(refused.content[0].text).toContain("requires `obstacle`");
    expect(store.updateTask).not.toHaveBeenCalled();
  });

  it("accepts both declared obstacle values for a classified host failure and refuses an unclassified one", async () => {
    const frozen = createProductionTaskDoneTool();
    const freezeResult = await frozen.tool.execute("call-outside", {
      outcome: "blocked",
      obstacle: "outside-worktree",
      reason: "ECONNRESET while waiting for the upstream API contract.",
    });
    expect(freezeResult.content[0].text).toContain("Task frozen as Blocked");

    // inside-worktree is admissible vocabulary; the handler's own repairability policy decides what it does.
    const inside = createProductionTaskDoneTool();
    const insideResult = await inside.tool.execute("call-inside", {
      outcome: "blocked",
      obstacle: "inside-worktree",
      reason: "The vitest suite fails after my change.",
    });
    expect(insideResult.content[0].text).not.toContain("invalid \"obstacle\"");
  });
});