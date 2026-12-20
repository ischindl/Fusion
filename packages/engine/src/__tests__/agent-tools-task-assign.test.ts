import { beforeEach, describe, expect, it, vi } from "vitest";
import { TaskNotFoundError, type Agent, type AgentStore, Task, TaskStore } from "@fusion/core";
import { createTaskAssignTool } from "../agent-tools.js";

function agent(overrides: Partial<Agent> = {}): Agent {
  const now = "2026-07-29T00:00:00.000Z";
  return {
    id: "agent-001", name: "Ari", role: "executor", state: "idle",
    createdAt: now, updatedAt: now, metadata: {}, ...overrides,
  };
}

function task(overrides: Partial<Task> = {}): Task {
  return {
    id: "FN-001", description: "Implement fix", dependencies: [], column: "todo",
    steps: [], currentStep: 0, log: [], createdAt: "2026-07-29T00:00:00.000Z",
    updatedAt: "2026-07-29T00:00:00.000Z", ...overrides,
  };
}

describe("createTaskAssignTool", () => {
  let agentStore: AgentStore;
  let taskStore: TaskStore;

  beforeEach(() => {
    agentStore = { getAgent: vi.fn().mockResolvedValue(null) } as unknown as AgentStore;
    taskStore = {
      getTask: vi.fn().mockResolvedValue(task()),
      updateTask: vi.fn().mockImplementation(async (id, updates) => task({ id, ...updates })),
      /*
      FNXC:TaskOwnershipRead 2026-12-18-22:32 (RUFU-1096 remediation): a WORKING (empty) work-item read,
      so the fixture card answers the measured `unassigned` rather than the honest `unknown` an unavailable
      read produces. The guard refuses `unknown` without takeOwnership (code-review B1), so every fixture
      that expects a bind needs this working read.
      */
      listWorkflowWorkItemsForTask: vi.fn().mockResolvedValue([]),
    } as unknown as TaskStore;
  });

  it("assigns an existing task and truthfully confirms its owner", async () => {
    vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-002", name: "Bea" }));
    const result = await createTaskAssignTool(agentStore, taskStore).execute("run", {
      task_id: "FN-001", agent_id: "agent-002",
    }, undefined as never, undefined as never, undefined as never);

    expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-002" });
    /*
    FNXC:TaskOwnershipRead 2026-12-18-20:20 (RUFU-1096): the success text now quotes the ownership answer
    it acted on, so the caller learns the read exists. The fixture is an unassigned fresh card.
    FNXC:AssignedAgentLaneDown 2026-12-20-03:20 (RUFU-1224): the response also carries the shared lane
    verdict line — an explicit assign onto a downed lane is never taken silently.
    */
    expect((result.content[0] as { text: string }).text).toBe("Assigned FN-001 to Bea (agent-002). Ownership answer acted on: owner:none.\nLane: up");
  });

  it("reports missing tasks and agents", async () => {
    const tool = createTaskAssignTool(agentStore, taskStore);
    let result = await tool.execute("run", { task_id: "FN-missing", agent_id: "agent-missing" }, undefined as never, undefined as never, undefined as never);
    expect((result.content[0] as { text: string }).text).toContain("Agent agent-missing not found");

    vi.mocked(agentStore.getAgent).mockResolvedValue(agent());
    /* The store signals an absent card with its typed not-found; anything else means the board
       could not answer, and the tool must not call that a missing task (STAS-251). */
    vi.mocked(taskStore.getTask).mockRejectedValue(new TaskNotFoundError("FN-missing"));
    result = await tool.execute("run", { task_id: "FN-missing", agent_id: "agent-001" }, undefined as never, undefined as never, undefined as never);
    expect((result.content[0] as { text: string }).text).toContain("Task FN-missing not found");
  });

  /*
  FNXC:AgentCharter 2026-12-05-17:12 (RUFU-353):
  The mirror of the fix on the surface a HUMAN drives. `fn_task_assign` is the tool a CEO heartbeat used to
  rescue each of the four mis-bound cards (RUFU-350/351/352), and it binds through
  `evaluateImplementationTaskBind(..., explicitRouting: true)`, so a charter lane must still be assignable.
  If this ever starts refusing, the operator's rescue route is gone and the only remaining lever is editing
  the agent's own configuration - the wrong door to reach for in the middle of a starved card.
  */
  it("assigns an explicitly named audit-only agent (RUFU-353 explicit routing stays open)", async () => {
    vi.mocked(agentStore.getAgent).mockResolvedValue(agent({
      id: "agent-audit",
      name: "Audit Executor",
      runtimeConfig: { auditOnly: true },
    }));

    const result = await createTaskAssignTool(agentStore, taskStore).execute("run", {
      task_id: "FN-001", agent_id: "agent-audit",
    }, undefined as never, undefined as never, undefined as never);

    expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-audit" });
    /*
    FNXC:AssignedAgentLaneDown 2026-12-20-03:20 (RUFU-1224): the success text carries the shared lane
    verdict line after the ownership answer (the audit-only agent fixture is active, so `Lane: up`).
    */
    expect((result.content[0] as { text: string }).text).toBe("Assigned FN-001 to Audit Executor (agent-audit). Ownership answer acted on: owner:none.\nLane: up");
  });

  it("rejects ephemeral and assignmentPolicy none agents", async () => {
    const tool = createTaskAssignTool(agentStore, taskStore);
    vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "executor-FN-1", metadata: { agentKind: "task-worker" } }));
    let result = await tool.execute("run", { task_id: "FN-001", agent_id: "executor-FN-1" }, undefined as never, undefined as never, undefined as never);
    expect((result.content[0] as { text: string }).text).toContain("Cannot assign to ephemeral/runtime agent");

    vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ runtimeConfig: { assignmentPolicy: "none" } }));
    result = await tool.execute("run", { task_id: "FN-001", agent_id: "agent-001", override: true }, undefined as never, undefined as never, undefined as never);
    expect((result.content[0] as { text: string }).text).toContain('assignmentPolicy "none"');
    expect(taskStore.updateTask).not.toHaveBeenCalled();
  });

  it("requires override for a reviewer target", async () => {
    vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ role: "reviewer" }));
    const tool = createTaskAssignTool(agentStore, taskStore);
    let result = await tool.execute("run", { task_id: "FN-001", agent_id: "agent-001" }, undefined as never, undefined as never, undefined as never);
    expect((result.content[0] as { text: string }).text).toContain("Pass override=true");

    result = await tool.execute("run", { task_id: "FN-001", agent_id: "agent-001", override: true }, undefined as never, undefined as never, undefined as never);
    expect((result.content[0] as { text: string }).text).toContain("Assigned FN-001");
  });

  /*
  FNXC:TaskOwnershipRead 2026-12-18-20:20 (RUFU-1096):
  The re-bind guard. A card an execution lane holds (the RUFU-454 shape: branch + worktree + execution
  stamp, both agent columns NULL) or a lease another agent holds is refused WITHOUT a store write, and
  the refusal names the holder and the evidence field names. The inverse must hold just as hard: the
  planner-scratch shape (branch + worktree, NO execution stamp — the measured `todo`-backlog population)
  and a fresh stampless intake card both reach updateTask with NO takeOwnership, because refusing them
  would break the coordination flow this card exists to serve.
  */
  describe("re-bind guard (RUFU-1096)", () => {
    const STAMP = "2026-11-18T19:00:00.000Z";

    it("refuses a lane-held card (RUFU-454 shape) without a store write, naming the lane", async () => {
      vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-002", name: "Bea" }));
      vi.mocked(taskStore.getTask).mockResolvedValue(task({
        column: "in-progress",
        branch: "fusion/rufu-454",
        worktree: ".fusion/worktrees/rufu-454",
        firstExecutionAt: STAMP,
      }));
      const result = await createTaskAssignTool(agentStore, taskStore).execute("run", {
        task_id: "FN-001", agent_id: "agent-002",
      }, undefined as never, undefined as never, undefined as never);

      expect(taskStore.updateTask).not.toHaveBeenCalled();
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain("ERROR:");
      expect(text).toContain("already owned");
      expect(text).toContain("workflow lane");
      expect(text).toContain("firstExecutionAt");
      expect(result.isError).toBe(true);
    });

    it("refuses a lease held by a different agent and allows takeOwnership", async () => {
      vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-002", name: "Bea" }));
      vi.mocked(taskStore.getTask).mockResolvedValue(task({
        column: "in-review",
        checkedOutBy: "agent-other",
      }));
      const tool = createTaskAssignTool(agentStore, taskStore);

      const refused = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002",
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).not.toHaveBeenCalled();
      expect((refused.content[0] as { text: string }).text).toContain("checkout lease holder agent-other");

      const taken = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002", takeOwnership: true,
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-002" });
      expect((taken.content[0] as { text: string }).text).toContain("Ownership before the bind: owner:lease(agent-other)");
    });

    it("refuses a re-bind of another agent's durable assignment and allows takeOwnership", async () => {
      vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-002", name: "Bea" }));
      vi.mocked(taskStore.getTask).mockResolvedValue(task({
        column: "in-progress",
        assignedAgentId: "agent-owner",
      }));
      const tool = createTaskAssignTool(agentStore, taskStore);

      const refused = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002",
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).not.toHaveBeenCalled();
      expect((refused.content[0] as { text: string }).text).toContain("durable assignee agent-owner");

      const taken = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002", takeOwnership: true,
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-002" });
    });

    it("re-assigning the CURRENT holder is not a takeover", async () => {
      vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-owner", name: "Owner" }));
      vi.mocked(taskStore.getTask).mockResolvedValue(task({
        column: "in-progress",
        assignedAgentId: "agent-owner",
      }));
      const result = await createTaskAssignTool(agentStore, taskStore).execute("run", {
        task_id: "FN-001", agent_id: "agent-owner",
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-owner" });
      expect((result.content[0] as { text: string }).text).toContain("Assigned FN-001");
    });

    it("the planner-scratch and fresh-intake shapes bind WITHOUT takeOwnership", async () => {
      vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-002", name: "Bea" }));
      const tool = createTaskAssignTool(agentStore, taskStore);

      // Planner scratch: branch + worktree, NO execution stamp — never holder evidence.
      vi.mocked(taskStore.getTask).mockResolvedValue(task({
        column: "todo",
        branch: "fusion/rufu-500",
        worktree: ".fusion/worktrees/rufu-500",
      }));
      const scratch = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002",
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-002" });
      expect((scratch.content[0] as { text: string }).text).toContain("Ownership answer acted on: owner:none.");

      // Fresh stampless intake card.
      vi.mocked(taskStore.updateTask).mockClear();
      vi.mocked(taskStore.getTask).mockResolvedValue(task());
      const fresh = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002",
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-002" });
      expect((fresh.content[0] as { text: string }).text).toContain("Ownership answer acted on: owner:none.");
    });

    it("refuses a re-bind when the work-item read is UNAVAILABLE (B1: unknown is never a re-bind invitation)", async () => {
      vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-002", name: "Bea" }));
      vi.mocked(taskStore.getTask).mockResolvedValue(task());
      vi.mocked(taskStore.listWorkflowWorkItemsForTask).mockRejectedValue(new Error("read failed"));
      const tool = createTaskAssignTool(agentStore, taskStore);

      const refused = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002",
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).not.toHaveBeenCalled();
      const text = (refused.content[0] as { text: string }).text;
      expect(text).toContain("ERROR:");
      expect(text).toContain("could not be read for ownership");
      expect(text).toContain("NOT \"nobody owns it\"");
      expect(refused.isError).toBe(true);

      // The explicit opt-in still takes over an unreadable card.
      const taken = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-002", takeOwnership: true,
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-002" });
      expect((taken.content[0] as { text: string }).text).toContain("Ownership before the bind: owner:unknown.");
    });

    it("refuses a request from the lease holder when a DIFFERENT durable assignee exists (B2)", async () => {
      /* The derivation keeps lease precedence for the READ answer (holder = the lease holder), but the
         re-bind must still refuse: the requester would overwrite the OTHER agent's durable assignment. */
      vi.mocked(agentStore.getAgent).mockResolvedValue(agent({ id: "agent-b", name: "Bee" }));
      vi.mocked(taskStore.getTask).mockResolvedValue(task({
        column: "in-review",
        assignedAgentId: "agent-a",
        checkedOutBy: "agent-b",
      }));
      const tool = createTaskAssignTool(agentStore, taskStore);

      const refused = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-b",
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).not.toHaveBeenCalled();
      const text = (refused.content[0] as { text: string }).text;
      expect(text).toContain("durable assignee agent-a");
      expect(text).toContain("assignedAgentId");

      const taken = await tool.execute("run", {
        task_id: "FN-001", agent_id: "agent-b", takeOwnership: true,
      }, undefined as never, undefined as never, undefined as never);
      expect(taskStore.updateTask).toHaveBeenCalledWith("FN-001", { assignedAgentId: "agent-b" });
    });
  });
});
