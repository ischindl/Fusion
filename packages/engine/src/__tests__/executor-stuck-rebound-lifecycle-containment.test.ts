/**
 * RUFU-1131 regression: the stuck-session rebound family must not move a WIP card back to the
 * hold/intake role or wipe its checkout pointers.
 *
 * Original symptom (board card RUFU-625, measured 2026-11-20): a card eight steps into real work,
 * with its own commits on `fusion/rufu-625`, was killed for inactivity and rebounded by an
 * unattributed automatic `in-progress -> todo` move; the row's `worktree` + `branch` pointers were
 * nulled; the graph then refused to move the card backward; and the withheld crossing into the WIP
 * lane was never re-attempted.
 *
 * Invariant asserted here:
 *  - a stuck-session kill recovers in place: column, effectiveNodeId, currentStep, steps, worktree
 *    and branch stay byte-identical and the same node/step is re-dispatched;
 *  - the rebound seam retains a governed (WIP) card instead of moving it to the ready lane, with
 *    one bounded History line naming the rule;
 *  - no path in this family produces an `unattributed automatic move` narration or an option-less
 *    backward moveTask call.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Task, TaskDetail, WorkflowIr } from "@fusion/core";
import "./executor-test-helpers.js";
import { activeSessionRegistry, executingTaskLock } from "../agents/active-session-registry.js";
import { markStuckAborted } from "../executor/mark-stuck-aborted.js";
import { moveTaskToReboundLane } from "../executor/lifecycle-columns.js";
import {
  createMockStore,
  resetExecutorMocks,
} from "./executor-test-helpers.js";

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "RUFU-1131-WIP",
    title: "Eight steps into real work",
    description: "",
    column: "in-progress",
    status: "failed",
    error: "Task terminated due to stuck agent session (reason=inactivity)",
    effectiveNodeId: "steps#7:step-execute",
    currentStep: 7,
    steps: [
      { name: "Step 0", status: "done" },
      { name: "Step 1", status: "done" },
      { name: "Step 2", status: "done" },
      { name: "Step 3", status: "done" },
      { name: "Step 4", status: "done" },
      { name: "Step 5", status: "done" },
      { name: "Step 6", status: "done" },
      { name: "Step 7", status: "in-progress" },
      { name: "Step 8", status: "pending" },
    ],
    worktree: "/tmp/fusion-worktrees/rufu-1131-wip",
    branch: "fusion/rufu-1131-wip",
    dependencies: [],
    log: [],
    createdAt: "2026-11-20T22:00:00.000Z",
    updatedAt: "2026-11-20T22:03:44.000Z",
    ...overrides,
  } as Task;
}

beforeEach(() => {
  resetExecutorMocks();
});

afterEach(() => {
  vi.useRealTimers();
  executingTaskLock._clearForTest();
  activeSessionRegistry._clearForTest?.();
});

describe("RUFU-1131 stuck-session rebound lifecycle containment", () => {
  it("keeps the WIP lane, step progress and checkout pointers byte-identical through the stuck kill", async () => {
    vi.useFakeTimers();
    const subject = task();
    const before = {
      column: subject.column,
      effectiveNodeId: subject.effectiveNodeId,
      currentStep: subject.currentStep,
      steps: structuredClone(subject.steps),
      worktree: subject.worktree,
      branch: subject.branch,
    };
    const reexecuteTaskInPlace = vi.fn(async () => undefined);
    const moveTask = vi.fn();
    const logEntry = vi.fn(async () => undefined);
    const store = {
      getTask: vi.fn(async () => subject),
      getSettings: vi.fn(async () => ({})),
      updateTask: vi.fn(async (_id: string, patch: Partial<Task>) => Object.assign(subject, patch)),
      logEntry,
      moveTask,
    };
    const deps = {
      store,
      activeStepExecutors: new Map(),
      stuckAborted: new Map<string, boolean>(),
      executing: new Set([subject.id]),
      loopRecoveryState: new Map(),
      terminateAllChildren: vi.fn(async () => undefined),
      prepareAbortInFlightTaskWork: vi.fn(() => ({ complete: vi.fn(async () => undefined) })),
      clearPausedAborted: vi.fn(),
      reexecuteTaskInPlace,
    };
    expect(executingTaskLock.claim(subject.id)).not.toBeNull();

    markStuckAborted(deps as never, subject.id);
    await vi.advanceTimersByTimeAsync(60_000);

    /*
    Symptom Verification (a): the card stayed in its WIP lane with its branch and working folder
    intact — the row snapshot is byte-identical to the pre-kill snapshot except the cleared
    status/error, and no moveTask call reached the store at all.
    */
    expect(subject).toMatchObject({ ...before, status: null, error: null });
    expect(moveTask).not.toHaveBeenCalled();
    expect(reexecuteTaskInPlace).toHaveBeenCalledOnce();
    expect(reexecuteTaskInPlace).toHaveBeenCalledWith(subject.id);

    /*
    Symptom Verification (g): no `unattributed automatic move` narration was producible — every
    History line this unwind wrote is an in-place recovery statement, and none names a lane move.
    */
    const narrated = logEntry.mock.calls.map((call) => String(call[1])).join("\n");
    expect(narrated).not.toContain("unattributed");
    expect(narrated).toContain("resuming the same node and step in place");
  });

  it("retains a governed WIP card at the rebound seam instead of moving it to the hold lane", async () => {
    const store = createMockStore();
    const subject = task({ status: null, error: null }) as unknown as TaskDetail;
    const moves: Array<{ id: string; column: string; options: unknown }> = [];
    const logged: Array<{ action: string; dedupeKey?: string }> = [];
    const widened = store as unknown as Record<string, unknown>;
    widened.getTaskWorkflowSelection = () => ({ workflowId: "builtin:coding", stepIds: [] });
    widened.getTaskWorkflowSelectionAsync = async () => ({ workflowId: "builtin:coding", stepIds: [] });
    widened.getWorkflowDefinition = async () => ({ ir: { id: "builtin:coding" } as unknown as WorkflowIr });
    widened.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    widened.logEntryOnce = vi.fn(async (_taskId: string, input: { action: string; dedupeKey: string }) => {
      logged.push({ action: input.action, dedupeKey: input.dedupeKey });
      return true;
    });
    store.getTask.mockImplementation(async () => ({ ...subject }));
    store.moveTask.mockImplementation(async (id: string, column: string, options?: unknown) => {
      moves.push({ id, column, options });
      return { ...subject, column } as TaskDetail;
    });

    const result = await moveTaskToReboundLane(store as never, subject.id, { preserveProgress: true });

    /*
    Symptom Verification (a): the card stayed in its WIP lane — the seam answered the retained
    disposition and no moveTask call reached the store.
    */
    expect(result).toMatchObject({
      moved: false,
      disposition: "retained",
      column: "in-progress",
    });
    expect(moves).toEqual([]);
    expect(logged).toHaveLength(1);
    expect(logged[0]!.action).toContain("Lifecycle rebound retained in 'in-progress'");
    expect(logged[0]!.dedupeKey).toContain("lifecycle-containment:rebound-retained");

    /*
    Symptom Verification (b): the row's checkout identity survived — worktree and branch are
    byte-identical after the refused rebound, and no lifecycle write besides the History line
    touched the card.
    */
    expect(subject.worktree).toBe("/tmp/fusion-worktrees/rufu-1131-wip");
    expect(subject.branch).toBe("fusion/rufu-1131-wip");
    expect(store.updateTask).not.toHaveBeenCalled();
    expect(store.updateTaskAtomic).not.toHaveBeenCalled();
  });

  it("produces no unattributed automatic backward move anywhere in the unwind family", async () => {
    /*
    Symptom Verification (c)+(d): drive the seam the way every automatic rebound site in the
    family drives it (option-less options object), on a governed card, and assert the only
    observable outcomes are the retained disposition and its bounded History line — never a
    moveTask call and never an `unattributed` narration.
    */
    const store = createMockStore();
    const subject = task({ status: null, error: null }) as unknown as TaskDetail;
    const widened = store as unknown as Record<string, unknown>;
    widened.getTaskWorkflowSelection = () => ({ workflowId: "builtin:coding", stepIds: [] });
    widened.getTaskWorkflowSelectionAsync = async () => ({ workflowId: "builtin:coding", stepIds: [] });
    widened.getWorkflowDefinition = async () => ({ ir: { id: "builtin:coding" } as unknown as WorkflowIr });
    widened.recordRunAuditEvent = vi.fn().mockResolvedValue(undefined);
    widened.logEntryOnce = vi.fn(async () => true);
    store.getTask.mockImplementation(async () => ({ ...subject }));

    const results = await Promise.all([
      moveTaskToReboundLane(store as never, subject.id, { preserveProgress: true }),
      moveTaskToReboundLane(store as never, subject.id, { preserveResumeState: true }),
      moveTaskToReboundLane(store as never, subject.id, { preserveProgress: false }),
    ]);

    for (const result of results) {
      expect(result).toMatchObject({ moved: false, disposition: "retained", column: "in-progress" });
    }
    expect(store.moveTask).not.toHaveBeenCalled();
    const narrated = (store.logEntryOnce as ReturnType<typeof vi.fn>).mock.calls
      .map((call) => String((call[1] as { action?: string })?.action ?? ""))
      .join("\n");
    expect(narrated).not.toContain("unattributed");
  });
});
