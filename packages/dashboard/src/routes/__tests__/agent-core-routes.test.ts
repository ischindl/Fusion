// @vitest-environment node

import express from "express";
import { describe, expect, it, vi } from "vitest";
import type { TaskStore } from "@fusion/core";
import { AGENT_CONFIG_ACTOR_DASHBOARD } from "@fusion/core";
import { createApiRoutes } from "../../routes.js";
import { request } from "../../test-request.js";

const updateAgent = vi.fn();
const getAgentDeletionImpact = vi.fn();
const deleteAgent = vi.fn();

vi.mock("@fusion/core", async () => {
  const actual = await vi.importActual<typeof import("@fusion/core")>("@fusion/core");
  class MockAgentStore {
    async init() {}
    updateAgent = updateAgent;
    getAgentDeletionImpact = getAgentDeletionImpact;
    deleteAgent = deleteAgent;
  }
  return {
    ...actual,
    AgentStore: MockAgentStore,
    normalizeAgentRoles: (roles: readonly string[] | undefined, role?: string) => {
      const values = roles?.length ? roles : role ? [role] : [];
      const order = ["triage", "executor", "reviewer", "merger", "scheduler", "engineer", "custom"];
      if (values.length === 0 || values.some((value) => !order.includes(value))) throw new Error("Agent roles contain an unknown capability");
      return order.filter((value) => values.includes(value));
    },
  };
});

function createStore(): TaskStore {
  return {
    getRootDir: vi.fn().mockReturnValue("/fake/project"),
    getFusionDir: vi.fn().mockReturnValue("/fake/project/.fusion"),
    getAsyncLayer: vi.fn().mockReturnValue(undefined),
    getSettings: vi.fn().mockResolvedValue({}),
    getSettingsFast: vi.fn().mockResolvedValue({}),
    getSettingsByScope: vi.fn().mockResolvedValue({ global: {}, project: {} }),
    getSettingsByScopeFast: vi.fn().mockResolvedValue({ global: {}, project: {} }),
    getGlobalSettingsStore: vi.fn(),
    getPluginStore: vi.fn().mockReturnValue({ init: vi.fn().mockResolvedValue(undefined), listPlugins: vi.fn().mockResolvedValue([]) }),
    listTasks: vi.fn().mockResolvedValue([]),
    searchTasks: vi.fn().mockResolvedValue([]),
    getAgentLogs: vi.fn().mockResolvedValue([]),
    getAgentLogCount: vi.fn().mockResolvedValue(0),
    getAgentLogsByTimeRange: vi.fn().mockResolvedValue([]),
    getTaskDocuments: vi.fn().mockResolvedValue([]),
    getTaskDocument: vi.fn().mockResolvedValue(null),
    getTaskDocumentRevisions: vi.fn().mockResolvedValue([]),
    getAllDocuments: vi.fn().mockResolvedValue([]),
    listWorkflowSteps: vi.fn().mockResolvedValue([]),
    getMissionStore: vi.fn(),
  } as unknown as TaskStore;
}

describe("agent core PATCH route", () => {
  it("normalizes multi-role PATCH payloads before persisting them", async () => {
    updateAgent.mockResolvedValue({ id: "agent-roles", roles: ["executor", "reviewer"] });
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(createStore()));

    const response = await request(app, "PATCH", "/api/agents/agent-roles", JSON.stringify({ roles: ["reviewer", "executor", "reviewer"] }), { "Content-Type": "application/json" });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // RUFU-1116: the dashboard surface is derived from the receiving route, passed as the
    // store's third actor argument - never from the request body.
    expect(updateAgent).toHaveBeenCalledWith("agent-roles", { roles: ["executor", "reviewer"] }, AGENT_CONFIG_ACTOR_DASHBOARD);
  });

  it("passes a complete heartbeat runtime config to the project-scoped agent store without lifecycle transitions", async () => {
    updateAgent.mockResolvedValue({ id: "agent-1" });
    const store = createStore();
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(store));
    const runtimeConfig = {
      enabled: false,
      heartbeatIntervalMs: 30_000,
      heartbeatTimeoutMs: 10_000,
      maxConcurrentRuns: 2,
      assignmentMode: "shared",
      skipHeartbeatWhenIdle: true,
      model: "provider/model",
      unknownFutureKey: "preserved",
    };

    const response = await request(app, "PATCH", "/api/agents/agent-1", JSON.stringify({ runtimeConfig }), { "Content-Type": "application/json" });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(updateAgent).toHaveBeenCalledWith("agent-1", { runtimeConfig }, AGENT_CONFIG_ACTOR_DASHBOARD);
    expect(store.getFusionDir).toHaveBeenCalled();
  });

  it("ignores a client-supplied actor or surface key in the PATCH body (RUFU-1116)", async () => {
    updateAgent.mockResolvedValue({ id: "agent-actor" });
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(createStore()));

    const body = {
      runtimeConfig: { enabled: true },
      actor: { surface: "engine-heartbeat" },
      surface: "engine-heartbeat",
      source: "system",
    };
    const response = await request(app, "PATCH", "/api/agents/agent-actor", JSON.stringify(body), { "Content-Type": "application/json" });

    expect(response.status, JSON.stringify(response.body)).toBe(200);
    // The route derives its own dashboard actor; a body-carried author is not a store argument.
    expect(updateAgent).toHaveBeenCalledWith("agent-actor", { runtimeConfig: { enabled: true } }, AGENT_CONFIG_ACTOR_DASHBOARD);
  });
});

/*
FNXC:BuiltinAgentOwnership 2026-12-03-05:30 (RUFU-701):
The delete surface is where an operator cleans up a duplicate built-in set, and it is the one place a
mistake is unrecoverable: the cascade-owned tables vanish while `run_audit_events`, `usage_events`,
`agent_activity_events`, `goal_citations`, `workflow_work_items.principal_agent_id` and
`tasks.assigned_agent_id` keep pointing at the deleted id. The saneca cleanup separated 70 safe deletes
from 5 unsafe ones by hand-counting references first; this route now answers that per row.
*/
describe("agent DELETE route built-in ownership guard", () => {
  const impact = (over: Record<string, unknown> = {}) => ({
    agentId: "agent-reviewer",
    cascadeOwnedCounts: { agent_heartbeats: 12, agent_runs: 3 },
    assignedTaskIds: [],
    heldCheckoutTaskIds: [],
    openContinuationIds: [],
    leaseHeldContinuationIds: [],
    danglingEventCounts: { runAuditEvents: 41, agentRatings: 0, agentActivityEvents: 7 },
    ...over,
  });

  const buildApp = () => {
    const app = express();
    app.use(express.json());
    app.use("/api", createApiRoutes(createStore()));
    return app;
  };

  it("refuses the sole built-in owner with 409 and the impact payload, deleting nothing", async () => {
    getAgentDeletionImpact.mockResolvedValue(impact({ builtinRole: "reviewer", soleBuiltinOwner: true }));
    deleteAgent.mockResolvedValue(undefined);

    const response = await request(buildApp(), "DELETE", "/api/agents/agent-sole-owner");

    // A 409, not a 400: the request is well-formed and the conflict is with the project's current state.
    expect(response.status, JSON.stringify(response.body)).toBe(409);
    expect(response.body.code).toBe("builtin-role-sole-owner");
    expect(response.body.role).toBe("reviewer");
    /*
    The payload must state BOTH sides of the damage: what disappears with the row (cascade-owned) and what
    survives it pointing at nothing. An operator deciding between "re-own the role" and "force" needs the
    dangling count, not just a refusal sentence.
    */
    expect(response.body.impact.cascadeOwned.agent_heartbeats).toBe(12);
    expect(response.body.impact.danglingEvents.runAuditEvents).toBe(41);
    expect(response.body.remedy).toContain("force=true");
    // Asserted by id: this mock is shared across the file's tests, so a total call count proves nothing.
    expect(deleteAgent.mock.calls.map((call) => call[0])).not.toContain("agent-sole-owner");
  });

  it("deletes on an explicit force, which is the operator acknowledging the dangling references", async () => {
    getAgentDeletionImpact.mockResolvedValue(impact({ builtinRole: "reviewer", soleBuiltinOwner: true }));
    deleteAgent.mockResolvedValue(undefined);

    const response = await request(buildApp(), "DELETE", "/api/agents/agent-forced-owner?force=true");

    expect(response.status, JSON.stringify(response.body)).toBe(204);
    expect(deleteAgent).toHaveBeenCalledWith("agent-forced-owner");
  });

  it("deletes an ordinary agent and a superseded duplicate owner without a prompt", async () => {
    /*
    The guard must not become a general delete tax. An ordinary agent owns no role at all, and a DUPLICATE
    owner (a second row that also claims the role) is exactly the row the cleanup exists to remove - the
    project keeps its owner, so refusing here would make the sanctioned cleanup impossible.
    */
    getAgentDeletionImpact.mockResolvedValue(impact({}));
    deleteAgent.mockResolvedValue(undefined);
    const ordinary = await request(buildApp(), "DELETE", "/api/agents/agent-plain");
    expect(ordinary.status, JSON.stringify(ordinary.body)).toBe(204);

    getAgentDeletionImpact.mockResolvedValue(impact({ builtinRole: "reviewer", soleBuiltinOwner: false }));
    const duplicate = await request(buildApp(), "DELETE", "/api/agents/agent-duplicate");
    expect(duplicate.status, JSON.stringify(duplicate.body)).toBe(204);
    // Asserted by argument, not by a call count: this mock is shared across the file's tests.
    expect(deleteAgent.mock.calls.map((call) => call[0])).toEqual(
      expect.arrayContaining(["agent-plain", "agent-duplicate"]),
    );
  });
});
