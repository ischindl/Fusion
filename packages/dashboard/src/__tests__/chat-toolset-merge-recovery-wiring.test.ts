import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { createChatFusionToolset } from "../chat.js";

/*
FNXC:ChatMergeRecoveryWiring 2026-12-16-03:30 (RUFU-1102):
The mentioned-agent responder and the room/direct toolset builders each hand-picked which of the three
merge-recovery providers to forward, and one dropped two — so a Retry issued from that chat answered the
wiring-deficit class for a card the engine could have reset. This suite proves the wiring at the seam:
the toolset built WITH providers registers a `fn_task_retry` that consults the reset provider, and a
code-construct scan pins that every `createChatFusionToolset({` call in chat.ts spreads the manager's own
provider triple so no internal path can drop a provider it already holds.
*/

function completedReviewTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-718",
    description: "Delivered card stuck in review",
    dependencies: [],
    column: "in-review",
    steps: [{ id: "step-1", title: "Implement", status: "done" }],
    currentStep: 0,
    log: [],
    createdAt: "2026-11-18T00:00:00.000Z",
    updatedAt: "2026-11-18T00:00:00.000Z",
    status: null,
    mergeRetries: 0,
    ...overrides,
  } as Task;
}

function retryStore(task: Task) {
  const logEntry = vi.fn(async () => {});
  const updateTask = vi.fn(async () => task);
  const updateTaskAtomic = vi.fn(async () => task);
  const moveTask = vi.fn(async () => task);
  const store = {
    getTask: vi.fn(async () => task),
    getTaskWorkflowSelection: vi.fn().mockReturnValue(undefined),
    getSettings: vi.fn().mockResolvedValue({ autoMerge: true }),
    logEntry,
    updateTask,
    updateTaskAtomic,
    moveTask,
  };
  return { store: store as unknown as TaskStore, logEntry, updateTask, updateTaskAtomic, moveTask };
}

async function buildRetryTool(taskStore: TaskStore, providers: {
  isMergePending?: (taskId: string) => boolean | Promise<boolean>;
  resetInReviewMergeRetry?: (task: Task) => Promise<"reset" | "pending" | "changed" | "unavailable">;
  rerouteFailedNoVerdictPreMergeReview?: (task: Task) => Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable">;
}) {
  const tools = await createChatFusionToolset({
    taskStore,
    agentStore: {} as never,
    rootDir: "/project",
    agentId: "agent-abc",
    missionMutationGated: true,
    actionGateContext: {} as never,
    ...providers,
  });
  const retryTool = tools.find((t) => t.name === "fn_task_retry");
  return retryTool;
}

describe("createChatFusionToolset — merge-recovery wiring (RUFU-1102)", () => {
  it("registers fn_task_retry that consults the reset provider when the toolset is built with providers", async () => {
    const task = completedReviewTask();
    const { store, updateTask, updateTaskAtomic, moveTask } = retryStore(task);
    const resetInReviewMergeRetry = vi.fn(async () => "reset" as const);
    const rerouteFailedNoVerdictPreMergeReview = vi.fn(async () => "not-applicable" as const);
    const isMergePending = vi.fn(async () => false);

    const retryTool = await buildRetryTool(store, { isMergePending, resetInReviewMergeRetry, rerouteFailedNoVerdictPreMergeReview });
    expect(retryTool, "fn_task_retry is not registered on a gated chat toolset").toBeDefined();

    const result = await retryTool!.execute("run", { id: task.id }, undefined as never, undefined as never, undefined as never);
    const text = (result.content[0] as { text: string }).text;

    // The reset provider was consulted — the host wired it — so the answer is the real recovery, not the
    // wiring-deficit sentence.
    expect(resetInReviewMergeRetry).toHaveBeenCalledWith(task);
    expect(text).toContain("Retried RUFU-718 in review");
    expect(text).not.toContain("wiring gap");
    expect(text.toLowerCase()).not.toContain("authoritative");
    // A successful in-review merge retry resets state in place; it moves nothing.
    expect(updateTask).not.toHaveBeenCalled();
    expect(updateTaskAtomic).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
  });

  it("answers the wiring class only when the host genuinely wired no reset provider", async () => {
    const task = completedReviewTask();
    const { store } = retryStore(task);

    // No providers at all — the honest all-absent shape. The retry tool must answer the named wiring
    // class, never a merge-authority verdict.
    const retryTool = await buildRetryTool(store, {});
    const result = await retryTool!.execute("run", { id: task.id }, undefined as never, undefined as never, undefined as never);
    const text = (result.content[0] as { text: string }).text;

    expect(result.isError).toBe(true);
    expect(text).toContain("wiring gap");
    expect(text.toLowerCase()).not.toContain("authoritative");
  });

  it("spreads the manager provider triple at every createChatFusionToolset call in chat.ts", () => {
    /*
    FNXC:ChatMergeRecoveryWiring 2026-12-16-03:30 (RUFU-1102):
    Code-construct scan. Each `createChatFusionToolset({` call site must spread the manager's own provider
    triple (`...this.mergeRecoveryProviders()`); a call that hand-picks providers is the defect this task
    removes. The scan brace-matches each call's argument object so a multi-line call is judged whole.
    */
    const source = readFileSync(join(__dirname, "..", "chat.ts"), "utf8");
    const callToken = "createChatFusionToolset({";
    const offenders: number[] = [];
    let searchFrom = 0;
    let callCount = 0;
    for (;;) {
      const start = source.indexOf(callToken, searchFrom);
      if (start === -1) break;
      callCount += 1;
      // Brace-match the argument object starting at the `{` right after the open paren.
      const objStart = start + callToken.length - 1;
      let depth = 0;
      let end = -1;
      for (let i = objStart; i < source.length; i += 1) {
        const ch = source[i];
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (depth === 0) { end = i; break; }
        }
      }
      const callBody = end === -1 ? "" : source.slice(objStart, end + 1);
      if (!callBody.includes("mergeRecoveryProviders")) {
        offenders.push(source.slice(0, start).split("\n").length);
      }
      searchFrom = end === -1 ? start + callToken.length : end + 1;
    }
    // The scan must actually find the call sites; a zero count would make the assertion vacuous.
    expect(callCount).toBe(3);
    expect(offenders).toEqual([]);
  });
});