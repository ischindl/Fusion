import { describe, expect, it, vi } from "vitest";
import type { Task, TaskStore } from "@fusion/core";
import { createTaskDoneTool } from "../executor/create-task-done-tool.js";
import { handleImplicitTaskDoneRefusal } from "../executor/task-done-refusal-handler.js";
import { evaluateTaskDoneRefusal } from "../executor/task-done-refusal.js";

/*
FNXC:LifecycleContainment 2026-11-27-03:01 (RUFU-670):
Both exports of this module are pinned, not just the resolver. RUFU-670 moved this site's rebound
through `moveTaskToReboundLane`, and a factory that lists only `resolveReboundColumnFor` makes the
caller die with "No moveTaskToReboundLane export is defined on the mock".

Spreading the real module is NOT enough: the seam resolves its destination through this module's own
internal binding, which a mock of the module's export cannot intercept — the pinned `in-progress`
answer would be bypassed and the seam would ask a half-populated store for a board it cannot read.
So the seam is pinned to the same destination the resolver was always pinned to, and this test keeps
testing what it always tested: that a refused completion preserves the checkout, the steps, and the
retry ladder. What the seam does with a destination — containment, retention, the deduped refusal
line — is owned by review-lane-recovery-keeps-delivery-pending-card.test.ts. In production this hop
is legal anyway: a WIP card steps back to its hold lane, which is exactly the one backward move
containment permits.
*/
vi.mock("../executor/lifecycle-columns.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../executor/lifecycle-columns.js")>()),
  resolveReboundColumnFor: async () => "in-progress",
  moveTaskToReboundLane: async (store: TaskStore, taskId: string, options?: unknown) => {
    await store.moveTask(taskId, "in-progress", options);
    return { reboundColumn: "in-progress", moved: true, column: "in-progress", disposition: "moved" as const };
  },
}));

describe("completion refusal preserves recoverable checkout", () => {
  it.each(["explicit", "implicit"] as const)("preserves checkout and pending work through %s retry exhaustion", async (surface) => {
    const task = {
      id: "FN-9349", column: "in-progress", taskDoneRetryCount: 0,
      worktree: "/repo/.worktrees/repair", branch: "fusion/fn-9349",
      steps: [{ name: "Required evidence", status: "in-progress" }, { name: "Verification", status: "pending" }],
    } as Task;
    const originalSteps = structuredClone(task.steps);
    const store = {
      getTask: vi.fn(async () => task),
      updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
      logEntry: vi.fn(),
      moveTask: vi.fn(async (_id: string, column: string) => { task.column = column; }),
    } as unknown as TaskStore;
    const onDone = vi.fn();
    const deps = {
      store, getRunContextFor: () => undefined, persistTokenUsage: vi.fn(),
      markGraphExecuteSelfRequeued: vi.fn(), deleteActiveSession: vi.fn(), clearTokenUsageBaseline: vi.fn(),
      workflowLifecycleMovesInFlight: new Set<string>(), getTaskCompletionBlocker: async () => undefined,
      evaluateTaskVerdictProviders: async () => ({ ok: true as const }),
      verifyWorktreeInvariants: async () => ({ ok: true as const }),
      evaluateTaskDoneScopeLeak: async () => ({ blocked: false as const }),
      scheduleCompletedTaskWatchdog: vi.fn(), finalizeAcceptedNoOpCompletion: vi.fn(),
    };
    const tool = createTaskDoneTool(deps, task.id, task.worktree!, "", new Map(), onDone);
    for (let attempt = 0; attempt < 4; attempt++) {
      if (surface === "explicit") {
        await tool.execute("done", { summary: "Pending evidence" });
      } else {
        const refusal = evaluateTaskDoneRefusal(task, {}, new Map());
        if (refusal.ok) throw new Error("Expected pending-step refusal");
        await handleImplicitTaskDoneRefusal(deps, task, refusal);
      }
      expect(task.worktree).toBe("/repo/.worktrees/repair");
      expect(task.branch).toBe("fusion/fn-9349");
      expect(task.steps).toEqual(originalSteps);
      expect(task.status).toBe(attempt < 3 ? "queued" : "failed");
      expect(task.taskDoneRetryCount).toBe(Math.min(attempt + 1, 3));
    }
    expect(onDone).not.toHaveBeenCalled();
    expect(store.moveTask).toHaveBeenCalledTimes(3);
    expect(task.error).toContain("bulk-step-completion-without-review");
  });
});

/*
FNXC:WorkspaceFinalization 2026-12-04-05:40 (RUFU-653):
SANE-400's other half lives here. The guard proving containment is worth nothing if the completion tool
still parks the card, and the acceptance is worth nothing if a human cannot see afterward WHY a commit in
the shared main checkout was let through. So this pins three things at the one surface that writes them:
- an already-landed proof ACCEPTS: no `status:"failed"`, no `error`, and the episode + History line are
  the only new writes (`blocked.reason` stays the refusal arm's producer surface, RUFU-450's rule);
- the proof never smuggles landing provenance: no `landedSha`, no `mergeDetails`, no `workspaceLandedShas`
  leaves this tool, because the merge lane owns those and the reconcile fence reads them as delivery;
- the refusal that was the bug is not weakened: a `main_checkout_edit` answer still writes exactly the
  old status/error pair and no episode of any kind.
*/
describe("already-landed main checkout is accepted and recorded", () => {
  const proof = {
    repos: ["lager-2026"],
    repoCount: 1,
    commitCount: 2,
    checkoutSource: "git-registration" as const,
    members: [{
      repo: "lager-2026",
      commits: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
      branchTip: "cccccccccccccccccccccccccccccccccccccccc",
      mainHead: "cccccccccccccccccccccccccccccccccccccccc",
      checkoutSource: "git-registration" as const,
      checkoutPath: "/ws/lager-2026",
    }],
  };

  function acceptedDeps(task: Task) {
    const store = {
      getTask: vi.fn(async () => task),
      updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(task, patch)),
      logEntry: vi.fn(async () => undefined),
      logEntryOnce: vi.fn(async () => true),
      moveTask: vi.fn(async () => undefined),
      getSettings: vi.fn(async () => ({})),
      getProject: vi.fn(async () => ({})),
      getTaskWorkflowSelection: vi.fn(async () => undefined),
      getWorkflowSettingValues: vi.fn(async () => new Map()),
    } as unknown as TaskStore;
    const deps = {
      store, getRunContextFor: () => undefined, persistTokenUsage: vi.fn(),
      markGraphExecuteSelfRequeued: vi.fn(), deleteActiveSession: vi.fn(), clearTokenUsageBaseline: vi.fn(),
      workflowLifecycleMovesInFlight: new Set<string>(), getTaskCompletionBlocker: async () => undefined,
      evaluateTaskVerdictProviders: async () => ({ ok: true as const }),
      evaluateTaskDoneScopeLeak: async () => ({ blocked: false as const }),
      scheduleCompletedTaskWatchdog: vi.fn(), finalizeAcceptedNoOpCompletion: vi.fn(),
    };
    return { store, deps };
  }

  function landedTask() {
    return {
      id: "SANE-400", column: "in-progress", taskDoneRetryCount: 0,
      worktree: "/ws/.fusion/worktrees/sane-400/lager-2026", branch: "fusion/sane-400",
      workspaceWorktrees: { "lager-2026": { worktreePath: "/ws/.fusion/worktrees/sane-400/lager-2026", branch: "fusion/sane-400", baseCommitSha: "dddddddddddddddddddddddddddddddddddddddd" } },
      steps: [{ name: "Implementation", status: "done" as const }],
    } as Task;
  }

  it("accepts a landed-only guard, records one episode and one History line, and writes no provenance", async () => {
    const task = landedTask();
    const { store, deps } = acceptedDeps(task);
    (deps as { verifyWorktreeInvariants?: unknown }).verifyWorktreeInvariants = async () => ({ ok: true as const, mainCheckoutLanded: proof });
    const onDone = vi.fn();
    const tool = createTaskDoneTool(deps as never, task.id, task.worktree!, "", new Map(), onDone);

    const result = await tool.execute("done", { summary: "Work is already on the branch and in main." });

    expect(result.details?.error).toBeUndefined();
    expect(task.status).not.toBe("failed");
    expect(task.error).toBeFalsy();

    const writes = store.updateTask.mock.calls.map(([, patch]) => patch as Record<string, unknown>);
    const episodes = writes.filter((patch) => (patch.sourceMetadataPatch as Record<string, unknown> | undefined)?.mainCheckoutLanded);
    expect(episodes).toHaveLength(1);
    expect(episodes[0]!.sourceMetadataPatch).toEqual({
      mainCheckoutLanded: expect.objectContaining({
        repos: ["lager-2026"], repoCount: 1, commitCount: 2, checkoutSource: "git-registration",
        // An episode with no author cannot be attributed later; this token is how a reader tells the guard's
        // containment measurement apart from a landing the merge lane recorded.
        source: "main_checkout_landed",
      }),
    });
    // An episode that reaches for the merge lane's fields would read as a delivery the merge lane never made.
    for (const patch of writes) {
      expect(patch.landedSha).toBeUndefined();
      expect(patch.mergeDetails).toBeUndefined();
      expect(patch.column).toBeUndefined();
      expect(patch.paused).not.toBe(true);
    }
    // Whole-object sourceMetadata writes would clobber other lanes' episodes: only the key-level patch shape.
    expect(writes.some((patch) => "sourceMetadata" in patch)).toBe(false);

    // The History seam prefers the deduped once-capable writer, so the narration is counted across both.
    const narrated = [
      ...store.logEntry.mock.calls.map(([message]) => String(message)),
      ...(store as unknown as { logEntryOnce: { mock: { calls: unknown[][] } } }).logEntryOnce.mock.calls
        .map(([, options]) => String((options as { action?: string })?.action ?? "")),
    ].filter((message) => message.includes("already held this delivery"));
    expect(narrated).toHaveLength(1);
    expect(narrated[0]).toContain("lager-2026");
    expect(narrated[0]).toContain("git's registered main checkout");
  });

  it("still writes the byte-identical refusal for a bypass, with no landed episode beside it", async () => {
    const task = landedTask();
    const { store, deps } = acceptedDeps(task);
    (deps as { verifyWorktreeInvariants?: unknown }).verifyWorktreeInvariants = async () => ({
      ok: false as const,
      reason: "main_checkout_edit" as const,
      observed: "task-attributed-commit: aaaaaaaaaaaa",
      expected: "no task-attributed commit in the lager-2026 main checkout",
      repo: "lager-2026",
    });
    const onDone = vi.fn();
    const tool = createTaskDoneTool(deps as never, task.id, task.worktree!, "", new Map(), onDone);

    const result = await tool.execute("done", { summary: "Done." });

    expect(String(result.content[0].text)).toContain("main_checkout_edit");
    expect(task.status).toBe("failed");
    expect(task.error).toContain("main_checkout_edit");
    const writes = store.updateTask.mock.calls.map(([, patch]) => patch as Record<string, unknown>);
    expect(writes.some((patch) => (patch.sourceMetadataPatch as Record<string, unknown> | undefined)?.mainCheckoutLanded)).toBe(false);
    expect(onDone).not.toHaveBeenCalled();
  });
});
