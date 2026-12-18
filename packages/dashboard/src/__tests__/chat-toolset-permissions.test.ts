import { describe, it, expect, vi, beforeEach } from "vitest";
import type { TaskStore, AgentStore, ChatStore, MessageStore, Settings } from "@fusion/core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createChatFusionToolset } from "../chat.js";

function makeTool(name: string): ToolDefinition {
  return { name, label: name, description: "", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [], details: {} }) };
}

const baseTaskStore = () => ({
  getSettings: vi.fn(async () => ({})),
} as unknown as TaskStore);

const baseAgentStore = {} as unknown as AgentStore;

const baseChatStore = () => ({
  getSession: vi.fn(),
  getMessages: vi.fn(),
} as unknown as ChatStore);

const baseMessageStore = {} as unknown as MessageStore;

describe("createChatFusionToolset — permission-parity regression", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Task-lifecycle mutation tools that require an enforceable action-gate context.
  // These are only exposed when actionGateContext is present, because
  // wrapToolsWithActionGate is a pass-through without a gate (pi.ts) — advertising
  // them ungated would let archive/delete/retry/etc. run with no policy enforcement.
  //
  // FNXC:ForkedProductLine 2026-11-22-03:50 (RUFU-564): archive/unarchive are back in this list. Being listed
  // here is what makes the pair prove something in BOTH directions: the case below asserts each name appears
  // when a gate exists, and the following case asserts each one is withheld when it does not. Archiving is a
  // destructive lifecycle write, so it belongs on the same gate as delete — not outside the surface.
  const gatedMutationTools = [
    "fn_task_archive",
    "fn_task_unarchive",
    "fn_task_delete",
    "fn_task_retry",
    "fn_task_pause",
    "fn_task_unpause",
    "fn_task_duplicate",
    "fn_task_merge",
    /*
    FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
    The queue-rank lever is a mutation and rides the same gate as every other chat task mutation:
    `wrapToolsWithActionGate` is a pass-through without a gate, so advertising it ungated would
    expose a rank write with no task_agent_mutation policy enforcement. It is the UNBOUND instance
    (project chat has no ambient card), and it stays OUT of `ambientTaskTools`: those tools' whole
    contract is the ambient bound card, while boost's principal rule legitimately allows an unbound
    coordination principal to name any eligible card.
    */
    "fn_task_boost",
  ];

  // Tools that target the factory's ambient current-task id. Project-scoped chat has
  // no ambient task, so binding "" would make them operate on no task — they are
  // intentionally NOT part of the chat surface (executor/heartbeat bind them with a
  // concrete task id instead).
  const ambientTaskTools = ["fn_task_update", "fn_task_add_dep", "fn_task_promote"];

  it("exposes gated task-mutation surface when an action-gate context is present", async () => {
    const taskStore = baseTaskStore();
    const tools = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
      missionMutationGated: true,
      actionGateContext: {} as any,
    });
    const names = new Set(tools.map((t) => t.name));
    for (const name of gatedMutationTools) {
      expect(names.has(name), `missing gated mutation tool: ${name}`).toBe(true);
    }
  });

  it("withholds task-mutation tools when there is no enforceable action-gate context", async () => {
    const taskStore = baseTaskStore();
    const tools = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
      missionMutationGated: false,
      // no actionGateContext
    });
    const names = new Set(tools.map((t) => t.name));
    for (const name of gatedMutationTools) {
      expect(names.has(name), `mutation tool leaked without gate: ${name}`).toBe(false);
    }
  });

  it("keeps mission status mutations behind missionMutationGated", async () => {
    const taskStore = baseTaskStore();
    const ungated = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
      missionMutationGated: false,
    });
    const gated = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
      missionMutationGated: true,
    });
    const ungatedNames = new Set(ungated.map((tool) => tool.name));
    const gatedNames = new Set(gated.map((tool) => tool.name));
    for (const name of ["fn_feature_set_status", "fn_mission_set_status"]) {
      expect(ungatedNames.has(name), `mission mutation leaked without gate: ${name}`).toBe(false);
      expect(gatedNames.has(name), `missing gated mission mutation: ${name}`).toBe(true);
    }
  });

  it("never binds ambient-task tools in project-scoped chat (no ambient task id)", async () => {
    const taskStore = baseTaskStore();
    for (const gate of [undefined, {} as any]) {
      const tools = await createChatFusionToolset({
        taskStore,
        agentStore: baseAgentStore,
        rootDir: "/project",
        agentId: "agent-abc",
        missionMutationGated: gate ? true : false,
        ...(gate ? { actionGateContext: gate } : {}),
      });
      const names = new Set(tools.map((t) => t.name));
      for (const name of ambientTaskTools) {
        expect(names.has(name), `ambient-task tool must not be bound: ${name}`).toBe(false);
      }
    }
  });

  it("does not bind fn_reflect_on_performance in chat (no reflection service available)", async () => {
    const taskStore = baseTaskStore();
    const tools = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
      actionGateContext: {} as any,
    });
    const names = new Set(tools.map((t) => t.name));
    expect(names.has("fn_reflect_on_performance")).toBe(false);
    // read-only evaluations tool still present (degrades to ratings-only without a store)
    expect(names.has("fn_read_evaluations")).toBe(true);
  });

  it("registers conversation read tools only with a store and current Direct session", async () => {
    const tools = await createChatFusionToolset({
      rootDir: "/project",
      chatStore: baseChatStore(),
      currentChatSessionId: "chat-00000000",
      currentProjectId: "project-a",
    });
    const names = new Set(tools.map((tool) => tool.name));

    expect(names.has("fn_chat_conversation_read")).toBe(true);
    expect(names.has("fn_chat_conversation_search")).toBe(true);
  });

  it("withholds conversation tools when the chat store is absent", async () => {
    const tools = await createChatFusionToolset({
      rootDir: "/project",
      currentChatSessionId: "chat-00000000",
      currentProjectId: "project-a",
    });
    const names = new Set(tools.map((tool) => tool.name));

    expect(names.has("fn_chat_conversation_read")).toBe(false);
    expect(names.has("fn_chat_conversation_search")).toBe(false);
  });

  it("withholds conversation tools when the current session identity is absent", async () => {
    const tools = await createChatFusionToolset({
      rootDir: "/project",
      chatStore: baseChatStore(),
      currentProjectId: "project-a",
    });
    const names = new Set(tools.map((tool) => tool.name));

    expect(names.has("fn_chat_conversation_read")).toBe(false);
    expect(names.has("fn_chat_conversation_search")).toBe(false);
  });

  it("keeps room and mentioned-responder caller shapes free of conversation tools", async () => {
    for (const callerOptions of [
      { taskStore: baseTaskStore(), agentStore: baseAgentStore, agentId: "room-responder" },
      { taskStore: baseTaskStore(), agentStore: baseAgentStore, agentId: "mentioned-responder" },
    ]) {
      const tools = await createChatFusionToolset({ rootDir: "/project", ...callerOptions });
      const names = new Set(tools.map((tool) => tool.name));
      expect(names.has("fn_chat_conversation_read")).toBe(false);
      expect(names.has("fn_chat_conversation_search")).toBe(false);
    }
  });

  /*
  FNXC:TaskDeleteCallerSlot 2026-12-12-07:53 (RUFU-951):
  The chat host is the one sanctioned supplier of the delete caller slot: it forwards its OWN bound
  task id (actionGateContext.taskId) into createTaskDeleteTool, never the delete argument. A bound
  session therefore reaches the store's self-delete guard; an unbound session forwards nothing and
  the caller slot stays an absent key (honest `callerTaskId: null` downstream), not an own
  `taskId: undefined`.
  */
  it("forwards the session's bound task as the delete caller, never the delete target", async () => {
    const deleteTask = vi.fn(async (id: string) => ({ id }));
    const taskStore = { getSettings: vi.fn(async () => ({})), deleteTask } as unknown as TaskStore;
    const tools = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
      missionMutationGated: true,
      actionGateContext: { taskId: "RUFU-bound" } as any,
    });
    const deleteTool = tools.find((t) => t.name === "fn_task_delete");
    expect(deleteTool).toBeDefined();
    await deleteTool!.execute("call-1", { id: "RUFU-target" });
    expect(deleteTask).toHaveBeenCalledTimes(1);
    expect(deleteTask.mock.calls[0]![0]).toBe("RUFU-target");
    const auditContext = (deleteTask.mock.calls[0]![1] as { auditContext: Record<string, unknown> }).auditContext;
    expect(auditContext.taskId).toBe("RUFU-bound");
    // The target id never populates the caller slot.
    expect(auditContext.taskId).not.toBe("RUFU-target");
    expect(auditContext.agentId).toBe("chat");
    expect(auditContext.callerKind).toBe("agent-tool");
    expect(String(auditContext.runId)).toMatch(/^chat-delete-RUFU-target-\d+$/);
  });

  it("leaves the delete caller slot absent when the session has no bound task", async () => {
    const deleteTask = vi.fn(async (id: string) => ({ id }));
    const taskStore = { getSettings: vi.fn(async () => ({})), deleteTask } as unknown as TaskStore;
    const tools = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
      missionMutationGated: true,
      actionGateContext: {} as any,
    });
    const deleteTool = tools.find((t) => t.name === "fn_task_delete");
    expect(deleteTool).toBeDefined();
    await deleteTool!.execute("call-2", { id: "RUFU-target" });
    expect(deleteTask).toHaveBeenCalledTimes(1);
    const auditContext = (deleteTask.mock.calls[0]![1] as { auditContext: Record<string, unknown> }).auditContext;
    // Absence is the contract: an own `taskId: undefined` key would be a different persisted shape.
    expect(Object.prototype.hasOwnProperty.call(auditContext, "taskId")).toBe(false);
  });

  it("does not regress existing read-only tools", async () => {
    const taskStore = baseTaskStore();
    const tools = await createChatFusionToolset({
      taskStore,
      agentStore: baseAgentStore,
      rootDir: "/project",
      agentId: "agent-abc",
    });
    const names = new Set(tools.map((t) => t.name));
    expect(names.has("fn_task_list")).toBe(true);
    expect(names.has("fn_task_show")).toBe(true);
    expect(names.has("fn_task_search")).toBe(true);
    expect(names.has("fn_task_create")).toBe(true);
    expect(names.has("fn_task_assign")).toBe(true);
    expect(names.has("fn_list_agents")).toBe(true);
    expect(names.has("fn_web_fetch")).toBe(true);
    expect(names.has("fn_trait_list")).toBe(true);
    expect(names.has("fn_ask_question")).toBe(true);
    /*
    FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
    The standing read is a plain read (no store writer reachable through it), so it is present
    without an action-gate context, exactly like the other read-only discovery tools above.
    */
    expect(names.has("fn_task_queue_standing")).toBe(true);
  });
});
