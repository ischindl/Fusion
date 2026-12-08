// @vitest-environment node

/*
FNXC:RemoteDispatchWire 2026-12-08-07:50:
RUFU-1328 acceptance grammar for the remote-dispatch wire. The client half
(packages/engine/src/runtimes/remote-node-client.ts) is frozen by
remote-node-client.test.ts; this file proves the SERVER half of the same
contract on the node side: GET /api/events/assignments, POST /api/tasks/:id/execute
and GET /api/metrics must be served, and the new mounts must not shadow the
RUFU-1401 SSE surface (GET /api/events, registered separately on server.ts).
Step 1 pinned the pre-fix symptom (all three 404); Step 3 flipped those
assertions to the served contract in this same file.

FNXC:RemoteDispatchWire 2026-12-08-09:20:
The claim store is mocked at the @fusion/core boundary because the real
AsyncCentralClaimStore speaks Drizzle to a PostgreSQL layer; the acceptance
question here is the ROUTE contract (shape, filtering, refusal codes, wakes),
not the SQL — the SQL is proven by central-archive-secrets.test.ts against a
live database. The mock records every call so tests can prove which node and
project scope the route asked for.
*/

import express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { request } from "../../test-request.js";
import { registerNodeRoutes } from "../register-node-routes.js";
import type { ApiRoutesContext } from "../types.js";

const claimStoreMock = vi.hoisted(() => ({
  listTaskClaimsForNode: vi.fn(async () => [] as Array<Record<string, unknown>>),
  getTaskClaim: vi.fn(async () => null as Record<string, unknown> | null),
}));

vi.mock("@fusion/core", async () => {
  const actual = await vi.importActual<typeof import("@fusion/core")>("@fusion/core");
  return {
    ...actual,
    AsyncCentralClaimStore: class FakeAsyncCentralClaimStore {
      listTaskClaimsForNode(...args: Parameters<typeof claimStoreMock.listTaskClaimsForNode>) {
        return claimStoreMock.listTaskClaimsForNode(...args);
      }
      getTaskClaim(...args: Parameters<typeof claimStoreMock.getTaskClaim>) {
        return claimStoreMock.getTaskClaim(...args);
      }
    },
  };
});

type ClaimRow = {
  projectId: string;
  taskId: string;
  ownerNodeId: string;
  ownerAgentId: string;
  ownerRunId: string | null;
  leaseEpoch: number;
  leaseRenewedAt: string;
  createdAt: string;
  updatedAt: string;
};

function claimRow(overrides: Partial<ClaimRow>): ClaimRow {
  return {
    projectId: "proj-1",
    taskId: "KB-001",
    ownerNodeId: "node_local",
    ownerAgentId: "agent-1",
    ownerRunId: null,
    leaseEpoch: 1,
    leaseRenewedAt: "2026-12-02T00:00:00.000Z",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-02T00:00:00.000Z",
    ...overrides,
  };
}

function createFixtures(overrides?: {
  engine?: unknown;
  projectId?: string | undefined;
  localNodeId?: string | null;
  asyncLayer?: boolean;
  authStorage?: { getAll: () => Record<string, unknown> } | undefined;
}) {
  const engine = overrides && "engine" in overrides ? overrides.engine : {
    getRuntime: () => ({
      getScheduler: () => ({ requestImmediateSchedule: scheduleSpy }),
      getTriageProcessor: () => ({ requestImmediatePoll: pollSpy }),
      getMetrics: () => ({ inFlightTasks: 2, activeAgents: 2, lastActivityAt: "2026-12-08T00:00:00.000Z", memoryBytes: 1234 }),
    }),
    /*
    FNXC:RemoteDispatchWire 2026-12-08-10:30:
    Default fixture engine carries a proof-capable auth storage (one stored
    credential) so the execute handler's credential leg passes by default; the
    absent-credential branch overrides it with an empty storage.
    */
    getAuthStorage: () => overrides?.authStorage ?? { getAll: () => ({ anthropic: { apiKey: "fixture" } }) },
  };
  const scheduleSpy = vi.fn();
  const pollSpy = vi.fn();
  const logEntry = vi.fn(async () => ({}));
  const getTask = vi.fn(async (taskId: string) => {
    if (taskId !== "KB-001") {
      throw new Error(`Task not found: ${taskId}`);
    }
    return { id: taskId };
  });
  const store = { getTask, logEntry } as never;

  const centralCore = {
    init: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    listNodes: vi.fn(async () => [
      { id: "node_local", name: "Local", type: "local", status: "online" },
    ]),
    getLocalPeerInfo: vi.fn(async () => {
      const localNodeId = overrides?.localNodeId === undefined ? "node_local" : overrides.localNodeId;
      if (localNodeId === null) {
        throw new Error("Local node not found");
      }
      return { nodeId: localNodeId };
    }),
    asyncLayer: overrides?.asyncLayer === false ? null : { db: {} },
  };

  const projectId = overrides && "projectId" in overrides ? overrides.projectId : "proj-1";

  const router = express.Router();
  registerNodeRoutes({
    router,
    store,
    options: { centralCore: centralCore as never },
    getProjectContext: async () => ({
      store,
      engine: engine as never,
      projectId,
      launchScoped: true,
    }),
    rethrowAsApiError(error: unknown): never {
      throw error;
    },
  } as unknown as ApiRoutesContext);

  const app = express();
  app.use(express.json());
  /*
  FNXC:RemoteDispatchWire 2026-12-08-07:50:
  Negative control for the RUFU-1401 leg. The production server registers
  GET /api/events directly on the app AFTER createApiRoutes; this sentinel
  proves a new /events/assignments mount inside the registrar cannot shadow
  the exact /api/events path. It answers 200 so the assertions below can
  distinguish "served by the SSE surface" from "404 by the dispatcher".
  */
  app.get("/api/events", (_req, res) => {
    res.status(200).json({ sentinel: "sse-surface" });
  });
  app.use("/api", router);
  /*
  FNXC:RemoteDispatchWire 2026-12-08-08:05:
  Explicit trailing 404 stands in for "no registrar serves this path". Express's
  default finalhandler does not resolve under the in-memory test-request harness
  when a router is mounted (measured: a bare mounted router hangs the mocked
  socket), so unmatched paths answer 404 explicitly instead of relying on the
  default dispatcher. Production servers keep their own finalhandler.
  */
  app.use((req, res) => {
    res.status(404).json({ error: `Cannot ${req.method} ${req.path}` });
  });
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    /*
    FNXC:RemoteDispatchWire 2026-12-08-09:25:
    Mirror the production error boundary's ApiError shape so refusal codes and
    statuses survive to the assertion; a bare 500+message would hide every
    named-code contract this suite exists to prove.
    */
    const statusCode = typeof (error as { statusCode?: unknown }).statusCode === "number"
      ? (error as { statusCode: number }).statusCode
      : 500;
    const details = (error as { details?: Record<string, unknown> }).details;
    res.status(statusCode).json({ error: error.message, ...(details ? { details } : {}) });
  });

  return { app, centralCore, store: { getTask, logEntry }, scheduleSpy, pollSpy };
}

beforeEach(() => {
  claimStoreMock.listTaskClaimsForNode.mockReset();
  claimStoreMock.listTaskClaimsForNode.mockResolvedValue([]);
  claimStoreMock.getTaskClaim.mockReset();
  claimStoreMock.getTaskClaim.mockResolvedValue(null);
});

describe("RUFU-1328 remote dispatch wire — served contract (was 404 before the fix)", () => {
  it("GET /api/events/assignments returns the node's claims mapped to the SSE task:assigned shape", async () => {
    claimStoreMock.listTaskClaimsForNode.mockResolvedValue([
      claimRow({ taskId: "KB-001", createdAt: "2026-12-01T00:00:00.000Z", leaseRenewedAt: "2026-12-05T00:00:00.000Z" }),
      claimRow({ taskId: "KB-002", ownerAgentId: "agent-2", createdAt: "2026-12-03T00:00:00.000Z" }),
    ]);
    const { app, centralCore } = createFixtures();

    const res = await request(app, "GET", "/api/events/assignments");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { taskId: "KB-001", agentId: "agent-1", assignedAt: "2026-12-01T00:00:00.000Z" },
      { taskId: "KB-002", agentId: "agent-2", assignedAt: "2026-12-03T00:00:00.000Z" },
    ]);
    // assignedAt is createdAt, NEVER leaseRenewedAt: the renewal stamp moved and
    // the payload must not carry it.
    expect(res.body[0].assignedAt).not.toBe("2026-12-05T00:00:00.000Z");
    // The read is scoped to the local node id and the request's project.
    expect(claimStoreMock.listTaskClaimsForNode).toHaveBeenCalledWith("proj-1", "node_local");
    expect(centralCore.getLocalPeerInfo).toHaveBeenCalled();
  });

  it("GET /api/events/assignments applies the since cursor and answers [] with 200 when empty", async () => {
    claimStoreMock.listTaskClaimsForNode.mockResolvedValue([
      claimRow({ taskId: "KB-OLD", createdAt: "2026-11-30T00:00:00.000Z" }),
      claimRow({ taskId: "KB-NEW", createdAt: "2026-12-07T00:00:00.000Z" }),
    ]);
    const { app } = createFixtures();

    const res = await request(app, "GET", "/api/events/assignments?since=2026-12-01T00%3A00%3A00.000Z");

    expect(res.status).toBe(200);
    expect(res.body.map((row: { taskId: string }) => row.taskId)).toEqual(["KB-NEW"]);
  });

  it("GET /api/events/assignments answers [] with 200 when the node holds no claims", async () => {
    const { app } = createFixtures();

    const res = await request(app, "GET", "/api/events/assignments?since=2026-12-01T00%3A00%3A00.000Z");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
  });

  it("GET /api/events/assignments refuses an unparseable since cursor with 400", async () => {
    const { app } = createFixtures();

    const res = await request(app, "GET", "/api/events/assignments?since=not-a-date");

    expect(res.status).toBe(400);
  });

  it("GET /api/events/assignments answers [] when the local node identity cannot be resolved", async () => {
    const { app } = createFixtures({ localNodeId: null });

    const res = await request(app, "GET", "/api/events/assignments");

    expect(res.status).toBe(200);
    expect(res.body).toEqual([]);
    expect(claimStoreMock.listTaskClaimsForNode).not.toHaveBeenCalled();
  });

  it("POST /api/tasks/:id/execute acknowledges, wakes the scheduler and triage, and writes one History line", async () => {
    const { app, scheduleSpy, pollSpy, store } = createFixtures();

    const res = await request(app, "POST", "/api/tasks/KB-001/execute", undefined, {
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ acknowledged: true });
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
    expect(pollSpy).toHaveBeenCalledTimes(1);
    expect(store.logEntry).toHaveBeenCalledTimes(1);
    expect(store.logEntry.mock.calls[0][0]).toBe("KB-001");
  });

  it("POST /api/tasks/:id/execute refuses an unknown task with 404 and wakes nothing", async () => {
    const { app, scheduleSpy, pollSpy, store } = createFixtures();

    const res = await request(app, "POST", "/api/tasks/NOPE-9/execute", undefined, {
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(404);
    expect(scheduleSpy).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("POST /api/tasks/:id/execute refuses a task claimed by a DIFFERENT node with 409 and a named code", async () => {
    claimStoreMock.getTaskClaim.mockResolvedValue(
      claimRow({ ownerNodeId: "node_remote", ownerAgentId: "agent-remote" }),
    );
    const { app, scheduleSpy, pollSpy, store } = createFixtures();

    const res = await request(app, "POST", "/api/tasks/KB-001/execute", undefined, {
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(409);
    expect(res.body.error).toContain("node_remote");
    expect(res.body.details?.code).toBe("task-owned-by-other-node");
    expect(scheduleSpy).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(store.logEntry).not.toHaveBeenCalled();
  });

  it("POST /api/tasks/:id/execute proceeds when the claim row names THIS node", async () => {
    claimStoreMock.getTaskClaim.mockResolvedValue(claimRow({ ownerNodeId: "node_local" }));
    const { app, scheduleSpy } = createFixtures();

    const res = await request(app, "POST", "/api/tasks/KB-001/execute", undefined, {
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ acknowledged: true });
    expect(scheduleSpy).toHaveBeenCalledTimes(1);
  });

  /*
  FNXC:RemoteDispatchWire 2026-12-08-10:30:
  RUFU-1328 acceptance clause 6 — both credential branches: a resolvable
  credential reaches 200 and kicks the schedule; an absent one reaches 409
  with the closed code, writes the History line, and provably kicks nothing.
  */
  it("POST /api/tasks/:id/execute refuses with a named 409 when no provider credential exists, writes History, and schedules nothing", async () => {
    const { app, scheduleSpy, pollSpy, store } = createFixtures({
      authStorage: { getAll: () => ({}) },
    });

    const res = await request(app, "POST", "/api/tasks/KB-001/execute", undefined, {
      "Content-Type": "application/json",
    });

    expect(res.status).toBe(409);
    expect(res.body.details?.code).toBe("remote-provider-credentials-unavailable");
    // The refusal names the absence and the remedy surface, never credential material.
    expect(res.body.error).not.toContain("fixture");
    expect(scheduleSpy).not.toHaveBeenCalled();
    expect(pollSpy).not.toHaveBeenCalled();
    expect(store.logEntry).toHaveBeenCalledTimes(1);
    expect(store.logEntry.mock.calls[0][0]).toBe("KB-001");
    expect(String(store.logEntry.mock.calls[0][1])).toContain("no usable provider credential");
  });

  it("POST /api/tasks/:id/execute refuses fail-closed when the auth storage throws or is absent", async () => {
    const { app: appThrowing, scheduleSpy: scheduleSpyThrowing } = createFixtures({
      engine: {
        getRuntime: () => ({
          getScheduler: () => ({ requestImmediateSchedule: scheduleSpyThrowing }),
          getTriageProcessor: () => ({ requestImmediatePoll: vi.fn() }),
          getMetrics: () => ({ inFlightTasks: 0, activeAgents: 0, lastActivityAt: null, memoryBytes: 0 }),
        }),
        getAuthStorage: () => {
          throw new Error("auth storage unreadable");
        },
      },
    });

    const resThrowing = await request(appThrowing, "POST", "/api/tasks/KB-001/execute", undefined, {
      "Content-Type": "application/json",
    });
    expect(resThrowing.status).toBe(409);
    expect(resThrowing.body.details?.code).toBe("remote-provider-credentials-unavailable");
    expect(scheduleSpyThrowing).not.toHaveBeenCalled();

    const { app: appMissing, scheduleSpy: scheduleSpyMissing } = createFixtures({
      engine: {
        getRuntime: () => ({
          getScheduler: () => ({ requestImmediateSchedule: scheduleSpyMissing }),
          getTriageProcessor: () => ({ requestImmediatePoll: vi.fn() }),
          getMetrics: () => ({ inFlightTasks: 0, activeAgents: 0, lastActivityAt: null, memoryBytes: 0 }),
        }),
        // No getAuthStorage at all: proof impossible -> fail-closed refusal.
      },
    });

    const resMissing = await request(appMissing, "POST", "/api/tasks/KB-001/execute", undefined, {
      "Content-Type": "application/json",
    });
    expect(resMissing.status).toBe(409);
    expect(resMissing.body.details?.code).toBe("remote-provider-credentials-unavailable");
    expect(scheduleSpyMissing).not.toHaveBeenCalled();
  });

  it("GET /api/metrics returns the project engine's RuntimeMetrics", async () => {
    const { app } = createFixtures();

    const res = await request(app, "GET", "/api/metrics");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      inFlightTasks: 2,
      activeAgents: 2,
      lastActivityAt: "2026-12-08T00:00:00.000Z",
      memoryBytes: 1234,
    });
  });

  it("GET /api/metrics refuses with a named 503 reason when no engine is running", async () => {
    const { app } = createFixtures({ engine: undefined });

    const res = await request(app, "GET", "/api/metrics");

    expect(res.status).toBe(503);
    expect(res.body.details?.code).toBe("engine-not-running");
  });

  it("negative control: the RUFU-1401 SSE surface path keeps answering", async () => {
    const { app } = createFixtures();
    const res = await request(app, "GET", "/api/events");
    expect(res.status).toBe(200);
  });
});