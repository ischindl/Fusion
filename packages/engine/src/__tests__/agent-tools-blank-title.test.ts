/**
 * FNXC:TaskTitleCreationFloor 2026-11-25-16:50 (RUFU-864):
 * The agent-reachable create edges of RULING A. An agent that passes `title` and gives it no text is
 * refused in the same sentence every other surface uses, with zero writes; an agent that omits `title`
 * is not refused and the store's create floor names the row.
 *
 * Before this change both tool factories did `params.title?.trim() ? { title } : {}`, so a blank title
 * was quietly DISCARDED: the tool reported success and the card was named from its description, which is
 * how a card reaches a listing looking like every other card while its creator believed it had been given
 * a name. These cases pin the pair that distinguishes the two: blank -> refusal + zero writes; absent ->
 * accepted + no `title` key in the create input (one naming owner, the store).
 *
 * Driven through each surface's real `execute`, not the guard's unit, so a factory that was never wired
 * cannot pass.
 */
import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import {
  createAgentTask,
  createDelegateTaskTool,
  createTaskCreateTool,
  TASK_TITLE_BLANK_CODE,
} from "../agent-tools.js";
import { TriageProcessor } from "../triage.js";

const DESCRIPTION = "Zmense pocet kariem bez nazvu, ktore sa nedaju rozlisit vo vypise.";

function createCapableStore() {
  const createTask = vi.fn(async (input: { title?: string }) => ({
    id: "RUFU-864",
    title: input?.title ?? "Karta pomenovana create seamom",
    description: DESCRIPTION,
    dependencies: [],
    column: "triage",
    steps: [],
    currentStep: 0,
    log: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  const store = {
    isBackendMode: () => false,
    on: vi.fn(),
    getSettings: vi.fn(async () => ({ autoSummarizeTitles: false })),
    getDefaultWorkflowId: vi.fn(async () => undefined),
    getWorkflowDefinition: vi.fn(async () => undefined),
    getRootDir: vi.fn(() => "/project"),
    getMissionStore: vi.fn(() => ({
      getFeature: vi.fn(async () => null),
      getSlice: vi.fn(async () => null),
      getMilestone: vi.fn(async () => null),
      getMission: vi.fn(async () => null),
      getFeatureByTaskId: vi.fn(async () => null),
    })),
    searchTasks: vi.fn(async () => []),
    findRecentTasksBySourceParentTaskId: vi.fn(async () => []),
    findRecentTasksByContentFingerprint: vi.fn(async () => []),
    updateTask: vi.fn(async () => ({})),
    createTask,
  } as unknown as TaskStore;
  return { store, createTask };
}

function text(result: { content?: Array<{ type: string; text?: string }> }): string {
  const first = result?.content?.[0];
  return first?.type === "text" ? (first.text ?? "") : "";
}

/** One sentence on every edge, so nobody has to learn a per-surface vocabulary for the same defect. */
function expectBlankTitleRefusal(message: string) {
  expect(message).toMatch(/^ERROR:/);
  expect(message).toContain("cannot create this task without a title");
}

describe("RUFU-864 blank-title refusal on agent create edges", () => {
  it.each([{ title: "" }, { title: "   " }, { title: "     " }])(
    "createAgentTask refuses a title with no text and never reaches createTask: %o",
    async ({ title }) => {
      const { store, createTask } = createCapableStore();
      const failure = await createAgentTask(store, { title, description: DESCRIPTION }).then(
        () => null,
        (err: unknown) => err as Error & { code?: string },
      );

      expect(failure).toBeInstanceOf(Error);
      expect(failure!.message).toContain("cannot create this task without a title");
      expect(failure!.code).toBe(TASK_TITLE_BLANK_CODE);
      expect(createTask).not.toHaveBeenCalled();
    },
  );

  /*
  FNXC:TaskTitleCreationFloor 2026-11-25-17:00 (RUFU-864):
  Precedence is asserted, not assumed. A control character inside a title hits the charset guard first,
  because that guard runs before the naming guard at the same chokepoint. What matters for identifiability
  is the invariant both refusals share - the card is not created - so this case asserts the invariant and
  the ordering, rather than quietly keeping a whitespace fixture that would fail for a reason other than
  the one it claims to test.
  */
  it("a control character in a title is refused by the charset guard first, still with zero writes", async () => {
    const { store, createTask } = createCapableStore();
    const failure = await createAgentTask(store, { title: "\t", description: DESCRIPTION }).then(
      () => null,
      (err: unknown) => err as Error & { code?: string; field?: string },
    );

    expect(failure).toBeInstanceOf(Error);
    expect(failure!.field).toBe("title");
    expect(failure!.code).not.toBe(TASK_TITLE_BLANK_CODE);
    expect(createTask).not.toHaveBeenCalled();
  });

  it("createAgentTask accepts an absent title and lets the store name the row", async () => {
    const { store, createTask } = createCapableStore();
    const { task } = await createAgentTask(store, { description: DESCRIPTION });

    expect(createTask).toHaveBeenCalledTimes(1);
    const [createInput] = createTask.mock.calls[0] as [{ title?: string }];
    expect(createInput.title).toBeUndefined();
    expect(task.id).toBe("RUFU-864");
  });

  it("fn_task_create returns ERROR text and writes nothing for a blank title", async () => {
    const { store, createTask } = createCapableStore();
    const result = await createTaskCreateTool(store).execute("c1", {
      title: "   ",
      description: DESCRIPTION,
    } as never);

    expect(result.isError).toBe(true);
    expectBlankTitleRefusal(text(result));
    expect(result.details).toMatchObject({ code: TASK_TITLE_BLANK_CODE });
    expect(createTask).not.toHaveBeenCalled();
  });

  it("fn_task_create still accepts an omitted title", async () => {
    const { store, createTask } = createCapableStore();
    const result = await createTaskCreateTool(store).execute("c2", { description: DESCRIPTION } as never);

    expect(result.isError).not.toBe(true);
    expect(createTask).toHaveBeenCalledTimes(1);
  });

  it("fn_delegate_task refuses a blank title instead of naming the delegated card itself", async () => {
    const { store, createTask } = createCapableStore();
    const agentStore = {
      getAgent: vi.fn(async () => ({ id: "agent-x", name: "X", role: "executor", state: "idle" })),
      listAgents: vi.fn(async () => []),
    };
    const result = await createDelegateTaskTool(agentStore as never, store).execute("c3", {
      agent_id: "agent-x",
      title: "  ",
      description: DESCRIPTION,
    } as never);

    expect(result.isError).toBe(true);
    expectBlankTitleRefusal(text(result));
    expect(createTask).not.toHaveBeenCalled();
  });

  it("triage's fn_task_create reports the refusal as the planner's own text, not a store outage", async () => {
    const { store, createTask } = createCapableStore();
    const processor = new TriageProcessor(store, "/tmp/rufu-864");
    const tools = (processor as unknown as {
      createTriageTools(options: { parentTaskId: string }): Array<{ name: string; execute: (...args: never[]) => Promise<never> }>;
    }).createTriageTools({ parentTaskId: "RUFU-864" });
    const create = tools.find((tool) => tool.name === "fn_task_create")!;

    const result = await create.execute("c4", { title: "", description: DESCRIPTION } as never);

    expectBlankTitleRefusal(text(result));
    // A refusal must not be dressed as an outage: that invites a retry of the identical bytes.
    expect(text(result)).not.toMatch(/outage|unavailable|retry later/i);
    expect(createTask).not.toHaveBeenCalled();
  });
});
