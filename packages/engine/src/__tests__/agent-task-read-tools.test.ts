import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { MAX_TASK_LIST_TEXT_CHARS, type AgentPermissionPolicy, type Task, type TaskDetail, type TaskStore } from "@fusion/core";
import { createPlanningBoardTools } from "../../../dashboard/src/planning-board-tools.js";
import { createTaskReadTools } from "../agent-tools.js";
import { HeartbeatMonitor } from "../agent-heartbeat.js";
import { evaluateAgentActionGate } from "../agents/agent-action-gate.js";
import { COORDINATION_EXEMPT_TOOLS, READONLY_FN_TOOLS } from "../execution/gating-classifications.js";
import { classifyPermanentAgentToolCall } from "../agents/permanent-agent-gating.js";
import { TriageProcessor } from "../triage.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

const lockedDownPolicy: AgentPermissionPolicy = {
  presetId: "locked-down",
  rules: {
    git_write: "block",
    file_write_delete: "block",
    command_execution: "block",
    network_api: "block",
    task_agent_mutation: "block",
  },
};

type TaskReadResult = Awaited<ReturnType<ReturnType<typeof createTaskReadTools>[number]["execute"]>>;

function textOf(result: TaskReadResult): string {
  expect(result.content).toHaveLength(1);
  expect(result.content[0]).toMatchObject({ type: "text" });
  const text = result.content[0]?.text ?? "";
  expect(text.trim().length).toBeGreaterThan(0);
  return text;
}

function task(overrides: Partial<Task> & Pick<Task, "id">): Task {
  return {
    id: overrides.id,
    title: overrides.title,
    description: overrides.description ?? `Description for ${overrides.id}`,
    column: overrides.column ?? "todo",
    dependencies: overrides.dependencies ?? [],
    steps: overrides.steps ?? [],
    currentStep: overrides.currentStep ?? 0,
    ...overrides,
  } as Task;
}

function taskDetail(overrides: Partial<TaskDetail> & Pick<TaskDetail, "id">): TaskDetail {
  return {
    ...task(overrides),
    prompt: overrides.prompt ?? "# Prompt body",
  } as TaskDetail;
}

function createStore(overrides: Partial<TaskStore> = {}): TaskStore {
  return {
    listTasks: vi.fn(async () => []),
    searchTasks: vi.fn(async () => []),
    getTask: vi.fn(async (id: string) => taskDetail({ id })),
    getSettings: vi.fn(async () => ({})),
    on: vi.fn(),
    off: vi.fn(),
    ...overrides,
  } as unknown as TaskStore;
}

function toolNames(tools: Array<{ name: string }>): string[] {
  return tools.map((tool) => tool.name);
}

function extractRegisteredCliTaskReadNames(): string[] {
  const source = readFileSync(resolve(__dirname, "../../../cli/src/extension.ts"), "utf8");
  return [...source.matchAll(/name:\s*"(fn_task_(?:list|show|search|get))"/g)].map((match) => match[1]!);
}

describe("shared task read tools", () => {
  it("returns the canonical heartbeat task-read names in order", () => {
    /*
    FNXC:StallFactsToolRead 2026-12-18-09:33 (RUFU-1205):
    `fn_task_stall_facts` joins the shared factory's read set; the other lanes (triage, planning
    board, CLI extension) are deliberately NOT widened in this card, so only this surface gains a
    fourth name.
    */
    expect(toolNames(createTaskReadTools(createStore()))).toEqual([
      "fn_task_list",
      "fn_task_show",
      "fn_task_search",
      "fn_task_stall_facts",
    ]);
  });

  it("returns non-empty bounded text for empty, populated, no-match, and oversized boards", async () => {
    const emptyTools = createTaskReadTools(createStore());
    expect(textOf(await emptyTools[0]!.execute("list-empty", {}))).toBe("No active tasks.");
    expect(textOf(await emptyTools[2]!.execute("search-empty", { query: "missing" }))).toBe("No tasks matched.");

    const populatedStore = createStore({
      listTasks: vi.fn(async () => [
        task({ id: "FN-001", title: "Active task", column: "todo", dependencies: ["FN-000"] }),
        task({ id: "FN-002", title: "Done task", column: "done" }),
      ]),
      searchTasks: vi.fn(async () => [task({ id: "FN-003", title: "Search hit", column: "done" })]),
      getTask: vi.fn(async () => taskDetail({ id: "FN-004", title: "Show me", prompt: "# Prompt" })),
    });
    const populatedTools = createTaskReadTools(populatedStore);
    const listText = textOf(await populatedTools[0]!.execute("list-populated", {}));
    expect(listText).toContain("FN-001 (todo): Active task [deps: FN-000]");
    expect(listText).not.toContain("FN-002");
    expect(textOf(await populatedTools[1]!.execute("show-populated", { id: "FN-004" }))).toContain("PROMPT.md:");
    expect(textOf(await populatedTools[2]!.execute("search-populated", { query: "search", includeDone: true }))).toContain("FN-003 (done): Search hit");

    const oversizedTasks = Array.from({ length: 120 }, (_, index) => task({
      id: `FN-${String(index + 100).padStart(3, "0")}`,
      title: `Oversized ${index} ${"x".repeat(120)}`,
      column: "todo",
    }));
    const oversizedStore = createStore({
      listTasks: vi.fn(async () => oversizedTasks),
      searchTasks: vi.fn(async () => oversizedTasks),
    });
    const oversizedTools = createTaskReadTools(oversizedStore);
    const oversizedListText = textOf(await oversizedTools[0]!.execute("list-oversized", {}));
    const oversizedSearchText = textOf(await oversizedTools[2]!.execute("search-oversized", { query: "oversized" }));
    expect(oversizedListText.length).toBeLessThanOrEqual(MAX_TASK_LIST_TEXT_CHARS);
    expect(oversizedSearchText.length).toBeLessThanOrEqual(MAX_TASK_LIST_TEXT_CHARS);
    expect(oversizedListText).toContain("truncated to fit");
    /*
    FNXC:TaskListNarrowingHonesty 2026-12-15-01:20 (RUFU-1338):
    No oversized output may name a parameter its own surface does not accept. The search surface takes
    `query` and `limit` only, so its marker says `query` and never `column`; the list surface keeps the
    existing default literal.
    */
    expect(oversizedSearchText).toContain("narrow with query/limit");
    expect(oversizedSearchText).not.toContain("column");
    expect(oversizedListText).toContain("truncated to fit; narrow with column/limit");
  });

  it("exposes task reads through the shared heartbeat helper and task-scoped heartbeat tools", () => {
    const monitor = new HeartbeatMonitor({ store: {} as never, taskStore: createStore(), rootDir: "/tmp/fn-test" });
    const sharedNames = toolNames((monitor as unknown as { createSharedHeartbeatWorkTools: (store: TaskStore) => Array<{ name: string }> }).createSharedHeartbeatWorkTools(createStore()));
    /* FNXC:StallFactsToolRead 2026-12-18-09:33 (RUFU-1205): the stall-facts read reaches the coordinator lane. */
    expect(sharedNames.slice(0, 4)).toEqual(["fn_task_list", "fn_task_show", "fn_task_search", "fn_task_stall_facts"]);

    const taskScopedNames = toolNames(monitor.createHeartbeatTools("agent-1", createStore(), "FN-001"));
    expect(taskScopedNames).toEqual(expect.arrayContaining(["fn_task_list", "fn_task_show", "fn_task_search"]));
  });

  it("positively classifies all task-read names as read-only", () => {
    for (const toolName of ["fn_task_search", "fn_task_get", "fn_task_list", "fn_task_show", "fn_task_stall_facts"] as const) {
      expect(READONLY_FN_TOOLS.has(toolName)).toBe(true);
      expect((COORDINATION_EXEMPT_TOOLS as readonly string[]).includes(toolName)).toBe(true);
      expect(classifyPermanentAgentToolCall(toolName)).toEqual({ category: "none", recognized: true });
      const decision = evaluateAgentActionGate({ agentId: "agent-1", toolName, args: {}, permissionPolicy: lockedDownPolicy });
      expect(decision).toMatchObject({ disposition: "allow", category: "exempt", operation: toolName });
    }
  });

  it("pins per-surface task-read tool name parity on canonical fn_task_show", () => {
    const triageProcessor = new TriageProcessor(createStore() as never, "/tmp/fn-test");
    const triageNames = toolNames((triageProcessor as unknown as { createTriageTools: (opts: unknown) => Array<{ name: string }> }).createTriageTools({
      parentTaskId: "FN-TRIAGE",
      allowTaskCreate: true,
    })).filter((name) => name.startsWith("fn_task_") && name !== "fn_task_create");

    const surfaces = {
      triage: triageNames,
      planningBoard: toolNames(createPlanningBoardTools(createStore())).filter((name) => name.startsWith("fn_task_")),
      cliExtension: extractRegisteredCliTaskReadNames(),
      sharedFactory: toolNames(createTaskReadTools(createStore())),
    };

    expect(surfaces).toEqual({
      triage: ["fn_task_list", "fn_task_search", "fn_task_show"],
      planningBoard: ["fn_task_list", "fn_task_show"],
      cliExtension: ["fn_task_list", "fn_task_show"],
      /*
      FNXC:StallFactsToolRead 2026-12-18-09:33 (RUFU-1205): only the shared factory gained the
      stall-facts read; triage, the planning board, and the CLI extension intentionally keep their
      narrower surfaces, so the asymmetry is the expected truth, not a drift to fix.
      */
      sharedFactory: ["fn_task_list", "fn_task_show", "fn_task_search", "fn_task_stall_facts"],
    });
    const deprecatedGetName = ["fn_task", "get"].join("_");
    for (const names of Object.values(surfaces)) {
      expect(names).toContain("fn_task_show");
      expect(names).not.toContain(deprecatedGetName);
    }
  });
});

/*
FNXC:TaskListNarrowingHonesty 2026-12-15-01:10 (RUFU-1338):
The heartbeat surface advertised "narrow with column/limit" while declaring no parameters and reading
none, so a heartbeat agent got a 454-row wall of text it could not narrow. These cases pin that the
shared factory AND the triage copy now declare both parameters and EXECUTE them, that the un-narrowed
call is unchanged, and that a filter which matched nothing still returns non-empty named text
(FN-6630: an agent tool never returns empty or whitespace-only text).
*/
describe("fn_task_list narrowing on the engine heartbeat and triage surfaces (RUFU-1338)", () => {
  function narrowingStore(): TaskStore {
    return createStore({
      listTasks: vi.fn(async () => [
        task({ id: "FN-1", title: "Todo one", column: "todo" }),
        task({ id: "FN-2", title: "Todo two", column: "todo" }),
        task({ id: "FN-3", title: "Todo three", column: "todo" }),
        task({ id: "R-1", title: "Review one", column: "in-review" }),
        task({ id: "R-2", title: "Review two", column: "in-review" }),
      ]),
    });
  }

  it("the shared factory declares and executes column and limit", async () => {
    const tool = createTaskReadTools(narrowingStore())[0]!;

    /* The schema actually carries the parameters the hint promises. */
    const schema = tool.parameters as unknown as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toEqual(expect.arrayContaining(["column", "limit"]));

    const filtered = await tool.execute("list-column", { column: "in-review" } as never);
    const filteredText = textOf(filtered);
    expect(filteredText).not.toContain("FN-1 (todo)");
    expect(filteredText).toContain("R-1 (in-review): Review one");
    expect(filteredText).toContain("R-2 (in-review): Review two");
    expect(filteredText).toContain("Active tasks in in-review (2 of 5):");
    expect(filtered.details).toMatchObject({ count: 2, totalActive: 5, column: "in-review" });

    const capped = await tool.execute("list-limit", { limit: 2 } as never);
    const cappedText = textOf(capped);
    /* matchedTotal counts before the cap, so the header is honest about the board's size. */
    expect(cappedText).toContain("Active tasks (5 of 5):");
    expect(cappedText).toContain("FN-1 (todo): Todo one");
    expect(cappedText).toContain("FN-2 (todo): Todo two");
    expect(cappedText).not.toContain("FN-3");
    expect(capped.details).toMatchObject({ count: 2, totalActive: 5, limit: 2 });
  });

  it("the un-narrowed call stays byte-identical and the empty state holds", async () => {
    const tool = createTaskReadTools(narrowingStore())[0]!;
    const plain = await tool.execute("list-plain", {} as never);
    const plainText = textOf(plain);
    expect(plainText).not.toContain("Active tasks");
    expect(plainText).toContain("FN-1 (todo): Todo one");
    expect(plainText).toContain("R-2 (in-review): Review two");
    /* No narrowing requested: details keep the old shape, no narrowing keys. */
    expect((plain.details as Record<string, unknown>).totalActive).toBeUndefined();

    const emptyStore = createStore();
    const emptyResult = await createTaskReadTools(emptyStore)[0]!.execute("list-empty", {} as never);
    expect(textOf(emptyResult)).toBe("No active tasks.");
  });

  it("a filter that matched nothing returns non-empty text naming the column", async () => {
    const tool = createTaskReadTools(narrowingStore())[0]!;
    const result = await tool.execute("list-miss", { column: "nowhere" } as never);
    const text = textOf(result);
    expect(text).toContain("No active tasks in nowhere.");
    expect(text).toContain("5 active task(s)");
    expect(result.details).toMatchObject({ count: 0, totalActive: 5, column: "nowhere" });
  });

  it("the triage copy declares and executes the same parameters", async () => {
    const triageProcessor = new TriageProcessor(narrowingStore() as never, "/tmp/fn-test");
    const tools = (triageProcessor as unknown as { createTriageTools: (opts: unknown) => Array<{ name: string; parameters: unknown; execute: (id: string, params: unknown) => Promise<TaskReadResult> }> })
      .createTriageTools({ parentTaskId: "FN-TRIAGE", allowTaskCreate: true });
    const taskList = tools.find((entry) => entry.name === "fn_task_list")!;

    const schema = taskList.parameters as unknown as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toEqual(expect.arrayContaining(["column", "limit"]));

    const result = await taskList.execute("triage-column", { column: "in-review" });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("R-1 (in-review): Review one");
    expect(text).not.toContain("FN-1 (todo)");
    expect(text).toContain("Active tasks in in-review (2 of 5):");
    expect(result.details).toMatchObject({ totalActive: 5, column: "in-review" });
  });
});
