import { describe, expect, it, vi } from "vitest";
import { MAX_TASK_LIST_TEXT_CHARS, TaskNotFoundError, renderTaskGateEvidenceSection, deriveTaskOwnership, formatTaskOwnershipToken, type Task, type TaskStore } from "@fusion/core";
import { createPlanningBoardTools, resolveTaskListFormatter } from "../planning-board-tools.js";

function createStoreMock(overrides?: {
  listTasks?: TaskStore["listTasks"];
  getTask?: TaskStore["getTask"];
}): TaskStore {
  return {
    listTasks: overrides?.listTasks ?? vi.fn(async () => []),
    getTask: overrides?.getTask ?? vi.fn(async (id: string) => {
      // A genuine miss surfaces as the store's typed not-found, not a generic throw.
      throw new TaskNotFoundError(id);
    }),
  } as unknown as TaskStore;
}


describe("fn_task_list resilience (FN-6573)", () => {
  it("returns bounded text when formatter exports are unavailable", () => {
    const boardLines = [
      `FN-1 (todo): Dashboard duplicate check ${"x".repeat(6_000)}`,
      `FN-2 (triage): Dashboard duplicate check ${"x".repeat(6_000)}`,
    ];

    /*
    FNXC:TaskListOutput 2026-06-17-07:38:
    FN-6573 drives the dashboard formatter resolver seam because the tool closure imports the live @fusion/core namespace at module load. The seam reproduces stale dist namespaces where formatTaskListText, or both task-list helpers, are absent and must still produce one bounded text block.
    */
    for (const coreNamespace of [
      { formatTaskListText: undefined, clampTaskListText: () => "unused" },
      { formatTaskListText: undefined, clampTaskListText: undefined },
    ]) {
      const formatter = resolveTaskListFormatter(coreNamespace);
      const text = formatter(boardLines, { clamp: coreNamespace.clampTaskListText }).trimEnd();
      expect(text).toBeTruthy();
      expect(text.length).toBeLessThanOrEqual(MAX_TASK_LIST_TEXT_CHARS);
    }
  });
});


describe("createPlanningBoardTools", () => {
  it("fn_task_list does not throw TypeError on happy path and excludes done tasks", async () => {
    const store = createStoreMock({
      listTasks: vi.fn(async () => [
        {
          id: "FN-1",
          column: "todo",
          title: "Task one",
          description: "Task one description",
          dependencies: ["FN-0"],
        },
        {
          id: "FN-2",
          column: "done",
          title: "Done",
          description: "Done description",
          dependencies: [],
        },
      ]) as TaskStore["listTasks"],
    });

    const taskList = createPlanningBoardTools(store).find((tool) => tool.name === "fn_task_list");
    expect(taskList).toBeDefined();
    await expect(taskList!.execute("c1", {})).resolves.not.toThrow();
    const result = await taskList!.execute("c1", {});
    /*
    FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): the row now carries the derived owner token;
    these fixtures name no holder, so the answer is the explicit `owner:none`.
    */
    expect(result.content[0]?.text).toBe("FN-1 (todo): Task one [deps: FN-0] owner:none");

    const emptyStore = createStoreMock({ listTasks: vi.fn(async () => []) as TaskStore["listTasks"] });
    const emptyResult = await createPlanningBoardTools(emptyStore)
      .find((tool) => tool.name === "fn_task_list")!
      .execute("c2", {});
    expect(emptyResult.content[0]?.text).toBe("No active tasks.");
  });

  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-06:25 (batch-core):
  THE DUPLICATE CHECK MUST NOT LIST FINISHED WORK AS ACTIVE.

  `fn_task_list` exists so the planner can check for duplicates against work still in flight. Keyed on
  `column !== "done"`, a renamed board listed every FINISHED task as active — the planner was told to
  avoid duplicating work that was already complete, which is the opposite of the tool's purpose.

  It degrades quietly, which is why it needs a test rather than a bug report: the list is merely wrong,
  not empty, so nothing looks broken. The case above pins the default board; this one pins a board
  whose complete lane is `shipped` and which declares no `done` at all.
  */
  it("excludes a task finished in a RENAMED complete lane", async () => {
    const renamedIr = {
      version: "v2", id: "wf-renamed", name: "renamed", nodes: [], edges: [],
      columns: [
        { id: "building", name: "Building", traits: [{ trait: "wip" }] },
        { id: "shipped", name: "Shipped", traits: [{ trait: "complete" }] },
      ],
    };
    const selection = { workflowId: "wf-renamed", stepIds: [] };
    const store = {
      listTasks: vi.fn(async () => [
        { id: "FN-1", column: "building", title: "Live", description: "Live description", dependencies: [] },
        { id: "FN-2", column: "shipped", title: "Finished", description: "Finished description", dependencies: [] },
      ]),
      getTask: vi.fn(async () => { throw new Error("not found"); }),
      getTaskWorkflowSelection: () => selection,
      getTaskWorkflowSelectionAsync: async () => selection,
      getWorkflowDefinition: async () => ({ id: "wf-renamed", ir: renamedIr }),
    } as unknown as TaskStore;

    const result = await createPlanningBoardTools(store)
      .find((tool) => tool.name === "fn_task_list")!
      .execute("c1", {});

    /*
    Asserting the exact line rather than just "does not contain FN-2": a filter that dropped
    everything would also satisfy the negative on its own.

    FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 code-review remediation B3): the "building"
    lane is a WIP (non-planner) column and this row-fields-only list read carries no execution stamp
    and no agent field, so a live hold cannot be ruled out — the gap rule answers `owner:unknown`,
    never `owner:none`. The card is not claimed unowned on a surface that cannot consult the lane.
    */
    expect(result.content[0]?.text).toBe("FN-1 (building): Live owner:unknown");
  });

  /*
  FNXC:TaskListNarrowingHonesty 2026-12-15-01:15 (RUFU-1338):
  The planning-board copy printed the shared "narrow with column/limit" hint while declaring an empty
  parameter object and reading none. These cases pin the four shared behaviours plus the schema itself:
  filter, cap, unchanged-when-omitted, non-empty named empty state.
  */
  it("fn_task_list declares column and limit and executes them", async () => {
    const store = createStoreMock({
      listTasks: vi.fn(async () => [
        { id: "FN-1", column: "todo", title: "Todo one", description: "One", dependencies: [] },
        { id: "FN-2", column: "todo", title: "Todo two", description: "Two", dependencies: [] },
        { id: "FN-3", column: "todo", title: "Todo three", description: "Three", dependencies: [] },
        { id: "R-1", column: "in-review", title: "Review one", description: "R1", dependencies: [] },
      ]) as TaskStore["listTasks"],
    });
    const taskList = createPlanningBoardTools(store).find((tool) => tool.name === "fn_task_list")!;

    const schema = taskList.parameters as unknown as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toEqual(expect.arrayContaining(["column", "limit"]));

    const filtered = await taskList.execute("c-col", { column: "in-review" });
    expect(filtered.content[0]?.text).toContain("R-1 (in-review): Review one");
    expect(filtered.content[0]?.text).not.toContain("FN-1");
    expect(filtered.content[0]?.text).toContain("Active tasks in in-review (1 of 4):");
    expect(filtered.details).toMatchObject({ totalActive: 4, column: "in-review" });

    const capped = await taskList.execute("c-lim", { column: "todo", limit: 2 });
    expect(capped.content[0]?.text).toContain("Active tasks in todo (3 of 4):");
    expect(capped.content[0]?.text).toContain("FN-2 (todo): Todo two");
    expect(capped.content[0]?.text).not.toContain("FN-3");
    expect(capped.details).toMatchObject({ totalActive: 4, column: "todo", limit: 2 });
  });

  it("fn_task_list stays byte-identical when neither parameter is passed", async () => {
    const store = createStoreMock({
      listTasks: vi.fn(async () => [
        { id: "FN-1", column: "todo", title: "Task one", description: "Task one description", dependencies: ["FN-0"] },
      ]) as TaskStore["listTasks"],
    });
    const taskList = createPlanningBoardTools(store).find((tool) => tool.name === "fn_task_list")!;
    const result = await taskList.execute("c-plain", {});
    /* Exactly what the un-narrowed surface returned before this card, plus the RUFU-1096 owner token:
       no header, no totals keys, and the explicit `owner:none` for a holder-free fixture. */
    expect(result.content[0]?.text).toBe("FN-1 (todo): Task one [deps: FN-0] owner:none");
    expect(result.details).toEqual({});
  });

  it("fn_task_list names a filter that matched nothing instead of returning empty text", async () => {
    const store = createStoreMock({
      listTasks: vi.fn(async () => [
        { id: "FN-1", column: "todo", title: "Todo one", description: "One", dependencies: [] },
      ]) as TaskStore["listTasks"],
    });
    const taskList = createPlanningBoardTools(store).find((tool) => tool.name === "fn_task_list")!;
    const result = await taskList.execute("c-miss", { column: "nowhere" });
    const text = result.content[0]?.text ?? "";
    expect(text.trim().length).toBeGreaterThan(0);
    expect(text).toContain("No active tasks in nowhere.");
    expect(text).toContain("1 active task(s)");
  });

  it("fn_task_show returns full details and not-found fallback", async () => {
    const store = createStoreMock({
      getTask: vi.fn(async (id: string) => ({
        id,
        column: "in-progress",
        description: "Detailed task",
        dependencies: ["FN-5", "FN-6"],
        prompt: "# Prompt body",
      })) as TaskStore["getTask"],
    });

    const taskGet = createPlanningBoardTools(store).find((tool) => tool.name === "fn_task_show");
    expect(taskGet).toBeDefined();
    const result = await taskGet!.execute("c3", { id: "FN-10" });
    expect(result.content[0]?.text).toContain("ID: FN-10");
    expect(result.content[0]?.text).toContain("Column: in-progress");
    expect(result.content[0]?.text).toContain("Description: Detailed task");
    expect(result.content[0]?.text).toContain("Dependencies: FN-5, FN-6");
    expect(result.content[0]?.text).toContain("PROMPT.md:");
    expect(result.content[0]?.text).toContain("# Prompt body");

    const notFoundStore = createStoreMock();
    const missingResult = await createPlanningBoardTools(notFoundStore)
      .find((tool) => tool.name === "fn_task_show")!
      .execute("c4", { id: "FN-404" });
    expect(missingResult.content[0]?.text).toBe("Task FN-404 not found.");
  });

  it("fn_task_show reports a store outage as a tool error, not a missing card (STAS-256)", async () => {
    /*
    A store that could not answer must fail the tool boundary (isError) so the planner's own
    log records tool_error, and must never claim the card does not exist — the mistake that
    once made an agent rebuild a card that was actually still there.
    */
    const outageStore = createStoreMock({
      getTask: vi.fn(async () => {
        throw new Error("connection terminated unexpectedly");
      }) as TaskStore["getTask"],
    });
    const result = await createPlanningBoardTools(outageStore)
      .find((tool) => tool.name === "fn_task_show")!
      .execute("c5", { id: "FN-500" });
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("connection terminated unexpectedly");
    expect(result.content[0]?.text).not.toContain("not found");
  });
});

/*
FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
The planning board is the surface a planner interview reads to decide whether work already exists, and it
printed ID/Column/Description/PROMPT.md only - so "is this card already done?" had no answer here at all.
These cases pin this surface against the SHARED core renderer's exact string, which is what stops the five
`fn_task_show` surfaces from each inventing their own wording of the same facts.
*/
describe("fn_task_show canonical gate/merge evidence (RUFU-606)", () => {
  function gateCard(overrides: Record<string, unknown> = {}): Task {
    return {
      id: "RUFU-326",
      column: "in-review",
      description: "Verify gate and merge evidence from an agent lane",
      dependencies: ["RUFU-300"],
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

  async function showBoardText(task: Task): Promise<string> {
    const store = createStoreMock({ getTask: vi.fn(async () => task) as TaskStore["getTask"] });
    const result = await createPlanningBoardTools(store)
      .find((tool) => tool.name === "fn_task_show")!
      .execute("c-gate", { id: task.id });
    return result.content[0]?.text ?? "";
  }

  it("renders the shared projection, the zero-row gate, and explicit merge keys", async () => {
    const task = gateCard();
    const text = await showBoardText(task);

    expect(text).toContain(renderTaskGateEvidenceSection(task));
    expect(text).toContain(
      "gate post-merge-verification: enabled, no-result (zero result rows - gate has not run)",
    );
    expect(text).toContain(
      "merge: mergedAt=2026-10-08T13:09:46.501Z mergeConfirmed=true commitSha=2b14f9b0972a",
    );
    // Evidence precedes the prompt body, which this surface renders untruncated but very large.
    expect(text.indexOf("Gate & merge evidence")).toBeLessThan(text.indexOf("PROMPT.md:"));
    expect(text).not.toMatch(/bypassed(At|By|From)=/);
  });

  it("marks a retired planning episode as not current evidence on this surface too", async () => {
    const text = await showBoardText(gateCard({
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
    }));
    const line = text.split("\n").find((entry) => entry.startsWith("gate plan-review: "))!;

    expect(line.indexOf("superseded (not current evidence)")).toBeLessThan(line.indexOf("status="));
    expect(text).toContain("supersededReason=respecify");
  });
});

/*
FNXC:SpecRenderFallback 2026-12-11-03:14 (RUFU-1422):
Renderer-surface assertion for the planning-board `fn_task_show`, the third render site printing
`task.prompt || "(not yet specified)"`. The hydration fallback lives in core's `getTaskImpl` (proven
end-to-end in the core pg harness); this pins this surface's half of the invariant: a
fallback-hydrated approved plan renders its body, and the placeholder stays reachable only in the
genuinely-unplanned state.
*/
describe("planning-board fn_task_show renders a fallback-hydrated approved plan (RUFU-1422)", () => {
  function boardCard(overrides: Partial<Task> = {}): Task {
    return {
      id: "RUFU-T",
      description: "Spec-render fallback surface check",
      column: "todo",
      dependencies: [],
      prompt: "",
      enabledWorkflowSteps: ["plan-review"],
      workflowStepResults: [],
      ...overrides,
    } as Task;
  }

  async function showBoardText(task: Task): Promise<string> {
    const store = createStoreMock({ getTask: vi.fn(async () => task) as TaskStore["getTask"] });
    const result = await createPlanningBoardTools(store)
      .find((tool) => tool.name === "fn_task_show")!
      .execute("c-render", { id: task.id });
    return result.content[0]?.text ?? "";
  }

  it("prints the plan body recovered from the plan document, never the placeholder", async () => {
    const text = await showBoardText(boardCard({
      prompt: "# Task: RUFU-T - Approved plan\n\nThe full approved plan body.\n",
    }));
    expect(text).toContain("The full approved plan body.");
    expect(text).not.toContain("(not yet specified)");
  });

  it("negative control: a genuinely unplanned card (empty prompt) still prints the placeholder", async () => {
    const text = await showBoardText(boardCard());
    expect(text).toContain("(not yet specified)");
  });
});

/*
FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096):
The dashboard half of AC2: this surface's list row and show output carry the byte-identical
`formatTaskOwnershipToken` value the engine factory and the core derivation compute. The lane-held
fixture is the RUFU-454 shape (execution lane + branch + worktree + execution stamp, no agent field);
the planner-scratch fixture is the same branch + worktree with NO stamp and must answer the explicit
`owner:none`, never the lane token.
*/
describe("planning-board ownership read (RUFU-1096)", () => {
  const STAMP = "2026-11-18T19:00:00.000Z";

  function laneHeldCard(): Task {
    return {
      id: "RUFU-454",
      title: "Held by the lane",
      description: "Execution-lane card after its assignment was cleared by the handoff.",
      column: "in-progress",
      dependencies: [],
      branch: "fusion/rufu-454",
      worktree: ".fusion/worktrees/rufu-454",
      firstExecutionAt: STAMP,
    } as Task;
  }

  function plannerScratchCard(): Task {
    return {
      id: "RUFU-500",
      title: "Planner scratch",
      description: "Intake card carrying a planning-time worktree.",
      column: "todo",
      dependencies: [],
      branch: "fusion/rufu-500",
      worktree: ".fusion/worktrees/rufu-500",
    } as Task;
  }

  function expectedToken(card: Task): string {
    return formatTaskOwnershipToken(deriveTaskOwnership({
      assignedAgentId: card.assignedAgentId,
      checkedOutBy: card.checkedOutBy,
      column: card.column,
      status: card.status,
      firstExecutionAt: card.firstExecutionAt,
      executionStartedAt: card.executionStartedAt,
    }));
  }

  function tokenIn(line: string): string | undefined {
    return line.match(/owner:\S+/)?.[0];
  }

  it("fn_task_list rows carry the core-derived owner token", async () => {
    const held = laneHeldCard();
    const scratch = plannerScratchCard();
    const store = createStoreMock({
      listTasks: vi.fn(async () => [held, scratch]) as TaskStore["listTasks"],
      listWorkflowWorkItemsForTask: vi.fn(async () => []) as unknown as TaskStore["listWorkflowWorkItemsForTask"],
    });
    const text = (await createPlanningBoardTools(store)
      .find((tool) => tool.name === "fn_task_list")!
      .execute("own-list", {})).content[0]?.text ?? "";
    const heldLine = text.split("\n").find((line) => line.includes("RUFU-454"))!;
    const scratchLine = text.split("\n").find((line) => line.includes("RUFU-500"))!;
    expect(tokenIn(heldLine)).toBe(expectedToken(held));
    expect(tokenIn(heldLine)).toBe("owner:lane(executor)");
    expect(tokenIn(scratchLine)).toBe(expectedToken(scratch));
    expect(tokenIn(scratchLine)).toBe("owner:none");
    // The regression pair: the two shapes must never share an answer.
    expect(tokenIn(heldLine)).not.toBe(tokenIn(scratchLine));
  });

  it("fn_task_show prints the identical token as the row", async () => {
    for (const card of [laneHeldCard(), plannerScratchCard()]) {
      // A store WITH a working work-item read: an unavailable read would honestly answer `unknown`
      // (createStoreMock only merges listTasks/getTask, so this store is built directly).
      const store = {
        getTask: vi.fn(async () => card),
        listWorkflowWorkItemsForTask: vi.fn(async () => []),
      } as unknown as TaskStore;
      const text = (await createPlanningBoardTools(store)
        .find((tool) => tool.name === "fn_task_show")!
        .execute("own-show", { id: card.id })).content[0]?.text ?? "";
      expect(text).toContain("Owner:");
      expect(tokenIn(text)).toBe(expectedToken(card));
    }
  });
});
