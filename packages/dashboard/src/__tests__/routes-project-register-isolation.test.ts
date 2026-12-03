// @vitest-environment node

/*
  RUFU-595: a project may not be REGISTERED into an isolation mode this host cannot honor.

  `POST /api/projects` accepted `isolationMode: "child-process"`, persisted it, and answered 201 while
  `ProjectEngineManager` started the engine in-process anyway: the write succeeded and nothing honored it, which
  is the registration half of the reported symptom. The refusal therefore lands before any side effect, because
  everything below the check runs git and persists a row.

  Sibling of routes-project-isolation-transition.test.ts, which covers the PATCH (transition) surface of the
  same host limitation and is where the PATCH body's guidance text is asserted.
*/

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import { createApiRoutes } from "../routes.js";
import { request } from "../test-request.js";
import type { TaskStore } from "@fusion/core";

const project = {
  id: "proj_1",
  name: "Project",
  path: "/tmp/project",
  status: "active",
  isolationMode: "in-process" as const,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

const central = {
  isInitialized: () => true,
  getProject: vi.fn(),
  getProjectByPath: vi.fn(),
  updateProject: vi.fn(),
  ensureProjectForPath: vi.fn(),
  unassignProjectFromNode: vi.fn(),
  assignProjectToNode: vi.fn(),
  /*
  FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P1:
  The refusal now asks the real `shouldUseHybridExecutor` predicate, whose only registry input is `listNodes()`.
  The double therefore answers it, and the answer it gives by default — an empty registry — is the honest shape
  of a local-only single-node install, so a refusal in these tests happens for `single-node-local-only` and not
  for a missing method. A test that means "a capable host" hands it a remote node.
  */
  listNodes: vi.fn(),
};

function createStore(): TaskStore {
  return {
    listTasks: vi.fn().mockResolvedValue([]),
    getSettings: vi.fn().mockResolvedValue({}),
    getSettingsFast: vi.fn().mockResolvedValue({}),
    getRootDir: vi.fn().mockReturnValue("/tmp/test"),
    getFusionDir: vi.fn().mockReturnValue("/tmp/test/.fusion"),
    getPluginStore: vi.fn().mockReturnValue({ listPlugins: vi.fn().mockResolvedValue([]) }),
    getMissionStore: vi.fn().mockReturnValue({ listMissions: vi.fn().mockResolvedValue([]) }),
    getRoutineStore: vi.fn().mockReturnValue({ listRoutines: vi.fn().mockResolvedValue([]) }),
    getAutomationStore: vi.fn().mockReturnValue({ listScheduledTasks: vi.fn().mockResolvedValue([]) }),
  } as unknown as TaskStore;
}

/** The sibling suite's `readyExecutor()` shape plus the readiness the gate itself consults. */
function readyExecutor() {
  return {
    transitionProjectIsolation: vi.fn().mockResolvedValue({ ok: true }),
    whenReady: vi.fn().mockResolvedValue(undefined),
    isExecutorReady: () => true,
    hasActiveTasks: () => false,
    hasActiveTasksInProject: () => false,
    hasQueuedTasksInProject: () => false,
  };
}

function createApp(options?: Parameters<typeof createApiRoutes>[1]) {
  const app = express();
  app.use(express.json());
  app.use("/api", createApiRoutes(createStore(), { ...options, centralCore: central as never }));
  return app;
}

/** An existing checkout, because existing-directory registration mode requires the path to be on disk. */
let checkoutDir = "";

/*
  FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P1:
  `shouldUseHybridExecutor` reads `FUSION_HYBRID_EXECUTOR` from the ambient environment before it looks at any
  node. These are claims about a host, so the suite pins that variable: a developer shell or a service unit that
  exports it would otherwise flip "refused" into "accepted" without a single line of the code changing, which is
  precisely the unmeasured-verdict shape the card is removing.
*/
const priorHybridExecutorEnv = process.env.FUSION_HYBRID_EXECUTOR;

async function message(res: { body: unknown }): Promise<string> {
  const body = res.body as { details?: { message?: string } };
  return body?.details?.message ?? "";
}

/** The gate's own reason token a refusal body carries, so the WHY is machine-readable, not just confident. */
function gateReason(res: { body: unknown }): string {
  return (res.body as { details?: { gateReason?: string } })?.details?.gateReason ?? "";
}

describe("POST /api/projects isolation mode registration", () => {
  beforeEach(async () => {
    delete process.env.FUSION_HYBRID_EXECUTOR;
    vi.clearAllMocks();
    central.getProject.mockResolvedValue(null);
    central.getProjectByPath.mockResolvedValue(null);
    central.updateProject.mockResolvedValue(project);
    central.ensureProjectForPath.mockResolvedValue({ project, outcome: "created" });
    // The local-only default: no remote node registered, which is the host that cannot honor the mode.
    central.listNodes.mockResolvedValue([]);
    checkoutDir = await mkdtemp(path.join(tmpdir(), "rufu595reg"));
    await mkdir(path.join(checkoutDir, ".fusion"), { recursive: true });
  });

  afterAll(() => {
    if (priorHybridExecutorEnv === undefined) delete process.env.FUSION_HYBRID_EXECUTOR;
    else process.env.FUSION_HYBRID_EXECUTOR = priorHybridExecutorEnv;
  });

  it("refuses child-process with 503 and the shared code before any side effect", async () => {
    const res = await request(
      createApp(),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Project", path: checkoutDir, isolationMode: "child-process" }),
      { "content-type": "application/json" },
    );

    // The same status and one-word cause the PATCH surface uses for this identical host limitation.
    expect(res.status).toBe(503);
    expect((res.body as { error?: string }).error).toBe("isolation_mode_unsupported_on_host");
    expect(await message(res)).toContain("child-process");
    expect(await message(res)).toContain("in-process");
    /*
    The refusal names WHY the host cannot honor it, in the gate's own vocabulary rather than in a word this
    route invented. An empty registry on a single-node install is `single-node-local-only`; a body that
    answered `central-unavailable` here would mean the route could not read the registry, which is a different
    failure and must not be able to masquerade as this one.
    */
    expect(gateReason(res)).toBe("single-node-local-only");

    // The refusal is up-front: the row-writing call below it must never have been reached.
    expect(central.ensureProjectForPath).not.toHaveBeenCalled();
    expect(central.updateProject).not.toHaveBeenCalled();
  });

  it("still registers an in-process project", async () => {
    const res = await request(
      createApp(),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Project", path: checkoutDir, isolationMode: "in-process" }),
      { "content-type": "application/json" },
    );

    expect(res.status).not.toBe(503);
    expect(central.ensureProjectForPath).toHaveBeenCalledTimes(1);
    expect(central.ensureProjectForPath).toHaveBeenCalledWith(
      expect.objectContaining({ path: checkoutDir, isolationMode: "in-process" }),
    );
  });

  it("still registers an omitted isolationMode", async () => {
    // Every registration surface that omits the field lands on the default the 24 live projects use today.
    const res = await request(
      createApp(),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Project", path: checkoutDir }),
      { "content-type": "application/json" },
    );

    expect(res.status).not.toBe(503);
    expect(central.ensureProjectForPath).toHaveBeenCalledTimes(1);
    expect(central.ensureProjectForPath).toHaveBeenCalledWith(
      expect.objectContaining({ path: checkoutDir, isolationMode: "in-process" }),
    );
  });

  it("does not refuse child-process when the host can run the executor", async () => {
    /*
      The inert-behind-the-gate control for a route that was handed the executor itself. A host with a live
      handle is the strongest capability evidence there is, so the branch must stay silent behind it — otherwise
      this fix would make a supported host strictly worse off than the broken host it replaced.
    */
    const res = await request(
      createApp({ hybridExecutor: readyExecutor() as never }),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Project", path: checkoutDir, isolationMode: "child-process" }),
      { "content-type": "application/json" },
    );

    expect(res.status).not.toBe(503);
    expect(central.ensureProjectForPath).toHaveBeenCalledWith(
      expect.objectContaining({ path: checkoutDir, isolationMode: "child-process" }),
    );
  });

  /*
  FNXC:IsolationHonesty 2026-12-03-00:34 (RUFU-595) — code-review P1:
  The capability case the first cut could not express. `fn serve` and `fn daemon` construct a real
  `HybridExecutor` behind `shouldUseHybridExecutor` and never pass it into `createServer`, so on two of the
  three boot paths the injected option is absent on a host where the mode genuinely runs. Deriving the verdict
  from the gate instead of from that one argument is what makes the refusal sentence true where it is spoken;
  this case is the acceptance half of that claim, and it is reached with NO injected executor on purpose.
  */
  it("accepts child-process when the capability comes from the gate, not from an injected executor", async () => {
    central.listNodes.mockResolvedValue([{ id: "node_remote", type: "remote" }]);

    const res = await request(
      createApp(),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Project", path: checkoutDir, isolationMode: "child-process" }),
      { "content-type": "application/json" },
    );

    expect(res.status).not.toBe(503);
    // A multi-node host is accepted because the gate said so, and the body path proves which arm answered.
    expect(central.ensureProjectForPath).toHaveBeenCalledWith(
      expect.objectContaining({ path: checkoutDir, isolationMode: "child-process" }),
    );
  });

  it("accepts child-process for an operator who force-enables the executor", async () => {
    /*
      The gate's other route to `enabled`, asserted separately: the env override answers without reading the
      registry at all, so a suite that only tested the remote-node arm would still pass against a route that
      hardcoded "a registry row exists". The override is the remedy the refusal sentence itself names.
    */
    process.env.FUSION_HYBRID_EXECUTOR = "1";

    const res = await request(
      createApp(),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Project", path: checkoutDir, isolationMode: "child-process" }),
      { "content-type": "application/json" },
    );

    expect(res.status).not.toBe(503);
    expect(central.ensureProjectForPath).toHaveBeenCalledWith(
      expect.objectContaining({ path: checkoutDir, isolationMode: "child-process" }),
    );
  });

  it("keeps rejecting a value outside the mode vocabulary with the pre-existing 400", async () => {
    const res = await request(
      createApp(),
      "POST",
      "/api/projects",
      JSON.stringify({ name: "Project", path: checkoutDir, isolationMode: "weird" }),
      { "content-type": "application/json" },
    );

    expect(res.status).toBe(400);
    expect(central.ensureProjectForPath).not.toHaveBeenCalled();
  });
});
