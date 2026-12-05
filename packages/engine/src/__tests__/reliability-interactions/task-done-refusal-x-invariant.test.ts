import { beforeEach, describe, expect, it, vi } from "vitest";
import "../executor-test-helpers.js";
import { TaskExecutor } from "../../executor.js";
import { reviewStep } from "../../execution/reviewer.js";
import * as worktreePool from "../../worktree/worktree-pool.js";
import { createMockStore, createWorkflowRoutingAgentStore, mockedCreateFnAgent, mockedExecSync, resetExecutorMocks } from "../executor-test-helpers.js";

function createTask(overrides: Record<string, unknown> = {}) {
  return {
    id: "FN-4851",
    title: "Reliability ordering",
    description: "",
    column: "in-progress",
    /*
    FNXC:ExecutorToolCapture 2026-09-24-16:50:
    Begin without a persisted checkout so the graph reaches its fresh implementation session and
    writes the task-pinned worktree that the completion-tool invariant subsequently observes.
    */
    taskDoneRetryCount: 0,
    enabledWorkflowSteps: [],
    dependencies: [],
    steps: [{ name: "Step 1", status: "in-progress" as const }, { name: "Step 2", status: "pending" as const }],
    currentStep: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

async function setup(overrides: Record<string, unknown> = {}) {
  const store = createMockStore();
  let task: any = createTask(overrides);
  let doneTool: any;

  store.getTask.mockImplementation(async () => ({ ...task, steps: task.steps.map((s: any) => ({ ...s })) }));
  store.updateTask.mockImplementation(async (_id: string, patch: any) => {
    task = { ...task, ...patch };
    return { ...task, steps: task.steps.map((s: any) => ({ ...s })) };
  });
  store.moveTask.mockImplementation(async (_id: string, column: string) => {
    task = { ...task, column };
  });

  mockedCreateFnAgent.mockImplementation(async ({ customTools }: any) => {
    doneTool = customTools.find((tool: any) => tool.name === "fn_task_done") ?? doneTool;
    return { session: { prompt: vi.fn().mockResolvedValue(undefined), dispose: vi.fn() } } as any;
  });

  const executor = new TaskExecutor(store as any, "/tmp/test", {
    agentStore: createWorkflowRoutingAgentStore(store).agentStore,
  });
  await executor.execute(createTask() as any);
  expect(doneTool, "TaskExecutor should open an implementation session with fn_task_done").toBeDefined();

  return { store, doneTool, getTask: () => task };
}

describe("FN-4851 reliability interactions: task-done refusals x invariant", () => {
  beforeEach(() => {
    resetExecutorMocks();
    vi.spyOn(worktreePool, "isUsableTaskWorktree").mockResolvedValue(true);
    mockedExecSync.mockImplementation((cmd: string) => {
      // FNXC:ExecutorToolCapture 2026-09-24-16:50: The real graph only creates implementation tools after its Git-root probe succeeds.
      if (cmd.includes("rev-parse --is-inside-work-tree")) return Buffer.from("true\n");
      if (cmd.includes("rev-parse --show-toplevel")) return Buffer.from("/tmp/test/.fusion/worktrees/fn-4851\n");
      if (cmd.includes("rev-parse --abbrev-ref HEAD")) return Buffer.from("fusion/fn-4851\n");
      if (cmd.includes("rev-list --count")) return Buffer.from("1\n");
      if (cmd.includes("rev-parse HEAD")) return Buffer.from("def456\n");
      return Buffer.from("");
    });
    vi.mocked(reviewStep).mockResolvedValue({ verdict: "REVISE", summary: "needs work", review: "fix" } as any);
  });

  it("lets invariant refusal win over summary dissent", async () => {
    const invariantSpy = vi.spyOn(TaskExecutor.prototype as any, "verifyWorktreeInvariants").mockResolvedValue({
      ok: false,
      reason: "wrong_branch",
      observed: "main",
      expected: "fusion/fn-4851",
    });
    const { doneTool } = await setup();

    const result = await doneTool.execute("done", { summary: "Task is not complete and I am blocked." });

    expect(result.content[0].text).toContain("fn_task_done refused: wrong_branch");
    expect(result.details.refusalClass).toBeUndefined();
    invariantSpy.mockRestore();
  });

  it("does not let summary prose prevent the scope-leak guard from running", async () => {
    const invariantSpy = vi.spyOn(TaskExecutor.prototype as any, "verifyWorktreeInvariants").mockResolvedValue({ ok: true });
    const scopeSpy = vi.spyOn(TaskExecutor.prototype as any, "evaluateTaskDoneScopeLeak");
    /*
    FNXC:ResumePlacement 2026-11-03-13:46 (RUFU-300 Step 5 fixture repair):
    This leg asserts ONE thing: uncooperative `summary` prose must not short-circuit the scope-leak
    guard. It always needed "no OTHER refusal class fires" to be true, and it used to get that for free
    from the graph re-parsing the ledger on re-entry — which replaced this file's literal two-step list
    with a single parsed step, so the bulk-step-completion guard (which needs ≥2 unfinished steps)
    could not fire. RUFU-300 removed that accidental reset: a ledger that already carries progress
    survives re-entry instead of being rebuilt (`ledger-progress` placement in
    `packages/engine/src/workflows/resume-placement.ts`), so the two unfinished literal steps now reach
    `fn_task_done` intact and the guard refuses for a reason this leg never intended to test.
    Staged honestly at the fixture seam: a ledger with exactly one unfinished step states the
    precondition outright instead of inheriting it from a progress-destroying re-parse. Nothing is
    weakened — the scope-leak assertion below is unchanged, and the refusal class must still be absent.
    */
    const { doneTool } = await setup({
      steps: [{ name: "Step 1", status: "done" as const }, { name: "Step 2", status: "in-progress" as const }],
    });

    const result = await doneTool.execute("done", { summary: "To unblock, land FN-4789 first." });

    expect(result.details.refusalClass).toBeUndefined();
    expect(scopeSpy).toHaveBeenCalled();
    scopeSpy.mockRestore();
    invariantSpy.mockRestore();
  });

  it("shares one retry budget across repeated structural refusals", async () => {
    const { doneTool, store, getTask } = await setup({ steps: [{ name: "S1", status: "in-progress" }, { name: "S2", status: "pending" }] });

    // FNXC:WorkflowLifecycle 2026-07-01-21:20: setup()'s execute() drives a bare mock agent through the
    // default-on workflow graph; the agent never calls fn_task_done, so the graph's no-fn_task_done requeue
    // pre-bumps taskDoneRetryCount by one before the refusal sequence under test begins. Reset the shared
    // budget to zero so this test measures ONLY the mixed-refusal-class budget sharing it is asserting.
    getTask().taskDoneRetryCount = 0;

    /*
    FNXC:EngineTests 2026-07-19-03:36 (U10b):
    Requirement unchanged: every fn_task_done refusal class draws from ONE shared retry budget.
    What changed: the graph now owns the run and PERSISTS its own step list, so the step shape a
    refusal class reads is whatever the executor last wrote — not the literal this file handed to
    `setup()`. Staging the incomplete-step precondition through `store._setRow` (a simulated
    external mutation that outranks the executor's own writes) is the only way to hold the
    bulk-step-completion precondition true at the moment each refusal is evaluated.
    */
    const stageIncompleteSteps = () =>
      store._setRow("FN-4851", {
        steps: [{ name: "S1", status: "in-progress" }, { name: "S2", status: "pending" }],
      });

    stageIncompleteSteps();
    await doneTool.execute("1", { summary: "Completed implementation and tests." });
    expect(getTask().taskDoneRetryCount).toBe(1);

    stageIncompleteSteps();
    await doneTool.execute("2", { summary: "Completed implementation and tests." });
    expect(getTask().taskDoneRetryCount).toBe(2);

    stageIncompleteSteps();
    const third = await doneTool.execute("3", { summary: "Completed implementation and tests." });
    expect(third.details.refusalClass).toBe("bulk-step-completion-without-review");
    expect(getTask().taskDoneRetryCount).toBe(3);

    stageIncompleteSteps();
    const fourth = await doneTool.execute("4", { summary: "Completed implementation and tests." });
    expect(fourth.details.refusalClass).toBe("bulk-step-completion-without-review");
    // FNXC:WorkflowLifecycle 2026-07-01-21:20: The shared retry budget is exhausted on the 4th refusal
    // (count already 3). Exhaustion is terminal and now parks the task `status: "failed"` in place under
    // the workflow-graph failure model (superseding FN-1284's move-to-in-review escalation); the invariant
    // proven here is that a SINGLE budget is shared across mixed refusal classes and its exhaustion is
    // terminal, not that the terminal state is in-review.
    expect(store.updateTask).toHaveBeenCalledWith("FN-4851", expect.objectContaining({ status: "failed" }));
    expect(store.moveTask).not.toHaveBeenCalledWith("FN-4851", "in-review");
  });

  /*
  FNXC:WorkspaceFinalization 2026-12-04-05:55 (RUFU-653):
  The already-landed proof is an OBSERVATION, not a verdict, and this is the interaction that proves it.
  SANE-400's fix must not become a new way to complete a card that has unfinished steps: the episode is
  recorded for what git measured, and every structural refusal class still runs and still owns the
  status/error write. The other half of the pin is that the episode is written exactly once per accepted
  invariant check, so a retry storm cannot accumulate landed "proofs" on one card.
  */
  it("records an already-landed acceptance without suppressing a structural refusal", async () => {
    const proof = {
      repos: ["lager-2026"], repoCount: 1, commitCount: 1, checkoutSource: "git-registration",
      members: [{
        repo: "lager-2026", commits: ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
        branchTip: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", mainHead: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        checkoutSource: "git-registration", checkoutPath: "/ws/lager-2026",
      }],
    };
    const invariantSpy = vi.spyOn(TaskExecutor.prototype as any, "verifyWorktreeInvariants")
      .mockResolvedValue({ ok: true, mainCheckoutLanded: proof });
    const { doneTool, store, getTask } = await setup({ steps: [{ name: "S1", status: "in-progress" }, { name: "S2", status: "pending" }] });
    getTask().taskDoneRetryCount = 0;
    store._setRow("FN-4851", { steps: [{ name: "S1", status: "in-progress" }, { name: "S2", status: "pending" }] });

    const result = await doneTool.execute("done", { summary: "The main checkout already holds the delivery." });

    // The refusal class is unchanged by the proof: landing is not step completion.
    expect(result.details.refusalClass).toBe("bulk-step-completion-without-review");
    const landedWrites = store.updateTask.mock.calls
      .filter(([, patch]) => (patch as Record<string, unknown>).sourceMetadataPatch);
    expect(landedWrites).toHaveLength(1);
    expect((landedWrites[0]![1] as Record<string, unknown>).sourceMetadataPatch).toEqual({
      mainCheckoutLanded: expect.objectContaining({ repos: ["lager-2026"], commitCount: 1, checkoutSource: "git-registration" }),
    });
    // The refusal arm still owns the lifecycle write; the episode never carries one.
    for (const [, patch] of landedWrites) {
      expect((patch as Record<string, unknown>).status).toBeUndefined();
      expect((patch as Record<string, unknown>).column).toBeUndefined();
    }
    expect(store.updateTask).toHaveBeenCalledWith("FN-4851", expect.objectContaining({ status: "queued" }));
    invariantSpy.mockRestore();
  });
});
