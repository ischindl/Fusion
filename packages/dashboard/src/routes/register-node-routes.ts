import { AsyncCentralClaimStore, CentralCore, sanitizeDockerNodeConfigForResponse, validateDockerNodeConfig } from "@fusion/core";
import type { NodeConfig, NodeStatus } from "@fusion/core";
import { ApiError, badRequest, notFound } from "../api-error.js";
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): the /work route reads per-project stores. */
import { getOrCreateProjectStore } from "../project-store-resolver.js";
import type { ApiRouteRegistrar } from "./types.js";

const REMOTE_DISCOVERY_TIMEOUT_MS = 5000;

type DiscoveredRemoteProject = {
  id: string;
  name: string;
  path: string;
  status: "active" | "paused" | "errored" | "initializing";
  isolationMode: "in-process" | "child-process";
};

function normalizeNodeUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw badRequest("url is required and must be a non-empty string");
  }

  const withProtocol = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withProtocol);
  } catch {
    throw badRequest("url must be a valid HTTP(S) URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw badRequest("url must use http or https");
  }

  return parsed.toString().replace(/\/$/, "");
}

function isDiscoveredRemoteProject(value: unknown): value is DiscoveredRemoteProject {
  if (!value || typeof value !== "object") return false;
  const project = value as Record<string, unknown>;

  return typeof project.id === "string"
    && typeof project.name === "string"
    && typeof project.path === "string"
    && ["active", "paused", "errored", "initializing"].includes(String(project.status))
    && ["in-process", "child-process"].includes(String(project.isolationMode));
}

export const registerNodeRoutes: ApiRouteRegistrar = (ctx) => {
  const { router, options, getProjectContext, rethrowAsApiError } = ctx;

  /*
  FNXC:NodeRegistry 2026-07-15-00:00:
  Every node route needs a CentralCore authority to read/write the node registry.
  When the server injects a shared authority (`options.centralCore`), its lifecycle is owned by the
  server: the route must NEVER call `init()`/`close()` on it. When no shared authority is injected the
  route owns a fallback: construct once, `init()` once, and guarantee `close()` on EVERY exit path
  (success and error). A prior version closed the fallback only on success branches, so any handler that
  threw (validation, not-found, upstream failure) leaked the fallback connection. `withCentralCore`
  centralizes this so no handler can forget the finally-close, and closes best-effort if `init()` itself
  throws so a partially-opened fallback never leaks.
  */
  const withCentralCore = async <T>(fn: (central: CentralCore) => T | Promise<T>): Promise<T> => {
    const shared = options?.centralCore;
    if (shared) {
      // Shared authority: server-owned lifecycle — do not init/close here.
      return await fn(shared);
    }

    const central = new CentralCore();
    try {
      await central.init();
    } catch (initErr) {
      // init failed → close best-effort so a partially-opened fallback does not leak.
      await central.close().catch(() => {});
      throw initErr;
    }

    try {
      return await fn(central);
    } finally {
      await central.close();
    }
  };

  // ── Node Management Routes (Multi-Node Support) ───────────────────────────

  /**
   * GET /api/nodes
   * List all registered nodes.
   * Returns: NodeConfig[]
   */
  router.get("/nodes", async (_req, res) => {
    try {
      const nodes = await withCentralCore((central) => central.listNodes());

      nodes.sort((a, b) => a.name.localeCompare(b.name));
      res.json(nodes);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * POST /api/nodes
   * Register a new node.
   * Body: { name, type, url?, apiKey?, maxConcurrent?, maxPlanningConcurrency?, capabilities? }
   */
  router.post("/nodes", async (req, res) => {
    try {
      const { name, type, url, apiKey, maxConcurrent, maxPlanningConcurrency, capabilities, dockerConfig } = req.body;

      if (!name || typeof name !== "string" || !name.trim()) {
        throw badRequest("name is required and must be a non-empty string");
      }

      // Default to "remote" for backward compatibility with frontend API calls
      const nodeType = type === "local" || type === "remote" ? type : "remote";

      if (nodeType === "remote" && (!url || typeof url !== "string" || !url.trim())) {
        throw badRequest("url is required for remote nodes");
      }

      if (
        maxConcurrent !== undefined
        && (typeof maxConcurrent !== "number" || !Number.isFinite(maxConcurrent) || maxConcurrent < 1)
      ) {
        throw badRequest("maxConcurrent must be a number >= 1");
      }

      /*
      FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
      Same positive-integer shape as maxConcurrent, but OPTIONAL: undefined = "not configured here"
      (the engine resolves the project-setting fallback). A non-integer or < 1 is refused here AND
      by the core seam, so the API can never accept a value the resolver would silently drop.
      */
      if (
        maxPlanningConcurrency !== undefined
        && (typeof maxPlanningConcurrency !== "number" || !Number.isInteger(maxPlanningConcurrency) || maxPlanningConcurrency < 1)
      ) {
        throw badRequest("maxPlanningConcurrency must be an integer >= 1");
      }

      if (
        capabilities !== undefined
        && (!Array.isArray(capabilities) || capabilities.some((capability) => typeof capability !== "string"))
      ) {
        throw badRequest("capabilities must be an array of strings");
      }

      const node = await withCentralCore((central) => central.registerNode({
        name: name.trim(),
        type: nodeType,
        url: typeof url === "string" ? url.trim() : undefined,
        apiKey: typeof apiKey === "string" ? apiKey : undefined,
        maxConcurrent,
        /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): per-node planning cap at registration. */
        maxPlanningConcurrency,
        capabilities,
        dockerConfig,
      }));

      res.status(201).json(node);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("already exists")
        ? 409
        : (err instanceof Error ? err.message : String(err)).includes("must")
          ? 400
          : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * POST /api/nodes/discover-projects
   * Discover projects from a remote node before registration.
   * Body: { url: string; apiKey?: string }
   */
  router.post("/nodes/discover-projects", async (req, res) => {
    try {
      const { url, apiKey } = req.body as { url?: unknown; apiKey?: unknown };
      if (typeof url !== "string") {
        throw badRequest("url is required and must be a non-empty string");
      }
      if (apiKey !== undefined && typeof apiKey !== "string") {
        throw badRequest("apiKey must be a string when provided");
      }

      const normalizedUrl = normalizeNodeUrl(url);
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), REMOTE_DISCOVERY_TIMEOUT_MS);

      try {
        const response = await fetch(`${normalizedUrl}/api/projects`, {
          method: "GET",
          headers: apiKey && apiKey.trim().length > 0 ? { Authorization: `Bearer ${apiKey}` } : undefined,
          signal: controller.signal,
        });

        if (!response.ok) {
          let upstreamMessage = `Remote node returned ${response.status} ${response.statusText}`;
          try {
            const payload = await response.json() as { error?: unknown };
            if (typeof payload?.error === "string" && payload.error.trim()) {
              upstreamMessage = payload.error.trim();
            }
          } catch {
            // keep generic upstream message
          }
          throw new ApiError(response.status, upstreamMessage);
        }

        const rawBody = await response.json() as unknown;
        if (!Array.isArray(rawBody) || !rawBody.every(isDiscoveredRemoteProject)) {
          throw new ApiError(502, "Remote node returned malformed project discovery payload");
        }

        res.json({ projects: rawBody });
      } catch (error) {
        if (error instanceof ApiError) {
          throw error;
        }
        if (error instanceof Error && error.name === "AbortError") {
          throw new ApiError(504, "Remote node discovery request timed out");
        }
        throw new ApiError(502, `Unable to reach remote node: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        clearTimeout(timeoutId);
      }
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/nodes/:id/path-mappings
   * List all project path mappings for a node.
   */
  router.get("/nodes/:id/path-mappings", async (req, res) => {
    try {
      const mappings = await withCentralCore((central) =>
        central.listProjectNodePathMappingsForNode(req.params.id),
      );
      res.json(mappings);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes("Node not found") ? 404 : 500;
      throw new ApiError(status, message);
    }
  });

  /**
   * GET /api/nodes/:id
   * Get node details by ID.
   */
  router.get("/nodes/:id", async (req, res) => {
    try {
      const node = await withCentralCore((central) => central.getNode(req.params.id));

      if (!node) {
        throw notFound("Node not found");
      }

      res.json(node);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /*
  FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
  GET /api/nodes/:id/work — the node-scoped view the operator asked for: "select a node and see its
  parameters AND its work". Acceptance example: `local` -> RunFusion NOT shown; `workhorse-01` ->
  RunFusion shown with exactly its pinned task.

  THE READING, stated because the spec flagged it as an open point: "this node's work" is
  OWNED ∪ MAPPED — projects whose `central.projects.node_id` is this node (owner) OR that hold a
  `central.project_node_path_mappings` row for it (a working directory on this node). Owned-only
  would fail the acceptance example on the mapped side (workhorse-01 does not OWN RunFusion), and
  mapped-only would fail it on the owner side; the union is the only reading under which one node
  sees both kinds and `local` still shows nothing it is responsible for. A stray mapping (e.g. a
  central->RunFusion path row) therefore DOES make the project appear — that is the mapping's
  declared meaning, and removing a stray is a data decision for the operator, surfaced here by the
  `role` field ("owner" vs "mapped") rather than hidden by the route.

  Tasks are the rows the node is RESPONSIBLE for: the rows PINNED to it (`tasks.node_id` or the
  derived `effective_node_id`) UNION the rows this node actually EXECUTED or PLANNED
  (`tasks.executed_node_id` / `tasks.planned_node_id`, stamped by the engine at its admission seams
  — RUFU-1458). Pinning alone was the measured defect: 3 of ~1120 RunFusion cards carried a pin and
  the done column of a node view was structurally empty, because pin is a routing input, not an
  execution record. The response carries `columnCounts` computed over the WHOLE responsible set
  (the counts are the truth even when the list truncates) and the list itself capped at
  NODE_WORK_TASKS_PER_PROJECT_CAP per project with an explicit `tasksTruncated` flag — a view that
  silently truncates is how a board reads as empty. Attribution is live-only: no backfill exists,
  so cards delivered before RUFU-1458 carry no attribution and appear only when pinned.
  A project whose store cannot be opened reports `tasksError: true` and never fails the whole view:
  the node's parameters and its other projects are still answerable.
  */
  const NODE_WORK_TASKS_PER_PROJECT_CAP = 200;

  router.get("/nodes/:id/work", async (req, res) => {
    try {
      const nodeId = req.params.id;
      const node = await withCentralCore((central) => central.getNode(nodeId));
      if (!node) {
        throw notFound("Node not found");
      }

      const { projects, mappings } = await withCentralCore(async (central) => {
        const [allProjects, nodeMappings] = await Promise.all([
          central.listProjects(),
          central.listProjectNodePathMappingsForNode(nodeId),
        ]);
        return { projects: allProjects, mappings: nodeMappings };
      });

      const mappedIds = new Set(mappings.map((mapping) => mapping.projectId));
      const responsible = projects
        .filter((project) => project.nodeId === nodeId || mappedIds.has(project.id))
        .map((project) => ({
          id: project.id,
          name: project.name,
          path: project.path,
          status: project.status,
          role: (project.nodeId === nodeId ? "owner" : "mapped") as "owner" | "mapped",
        }));

      const results: Array<{
        id: string;
        name: string;
        path: string;
        status: string;
        role: "owner" | "mapped";
        tasks: Array<{ id: string; title: string; column: string; status: string | null }>;
        columnCounts: Record<string, number>;
        tasksTruncated: boolean;
        tasksError: boolean;
      }> = [];
      for (const project of responsible) {
        let tasks: Array<{ id: string; title: string; column: string; status: string | null }> = [];
        const columnCounts: Record<string, number> = {};
        let tasksTruncated = false;
        let tasksError = false;
        try {
          const store = await getOrCreateProjectStore(project.id);
          const rows = await store.listTasks({ slim: true, includeArchived: false, derive: false, excludeLog: true });
          /*
          FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
          responsible = pinned ∪ executed ∪ planned. The counts run over the FULL responsible set
          before the list cap, so the done number the operator asked for is exact even when the
          done LIST truncates (done >> 200 on a busy node is the normal shape, not the exception).
          */
          const responsibleTasks = rows.filter((task) =>
            task.nodeId === nodeId
            || task.effectiveNodeId === nodeId
            || task.executedNodeId === nodeId
            || task.plannedNodeId === nodeId);
          for (const task of responsibleTasks) {
            columnCounts[task.column] = (columnCounts[task.column] ?? 0) + 1;
          }
          tasksTruncated = responsibleTasks.length > NODE_WORK_TASKS_PER_PROJECT_CAP;
          tasks = responsibleTasks.slice(0, NODE_WORK_TASKS_PER_PROJECT_CAP).map((task) => ({
            id: task.id,
            /* The slim view types `title` as optional; the id is the honest fallback. */
            title: task.title ?? task.id,
            column: task.column,
            status: task.status ?? null,
          }));
        } catch {
          // A project whose store cannot be opened here reports the error flag; the view survives.
          tasksError = true;
        }
        results.push({ ...project, tasks, columnCounts, tasksTruncated, tasksError });
      }

      res.json({
        node: {
          id: node.id,
          name: node.name,
          type: node.type,
          status: node.status,
          maxConcurrent: node.maxConcurrent,
          maxPlanningConcurrency: node.maxPlanningConcurrency ?? null,
        },
        projects: results,
      });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes("Node not found") ? 404 : 500;
      throw new ApiError(status, message);
    }
  });

  /**
   * PATCH /api/nodes/:id
   * Update node config.
   */
  router.patch("/nodes/:id", async (req, res) => {
    try {
      const { name, url, apiKey, maxConcurrent, maxPlanningConcurrency, status, capabilities, dockerConfig } = req.body;

      const updates: Partial<Omit<NodeConfig, "id" | "createdAt">> = {};
      if (name !== undefined) updates.name = name;
      if (url !== undefined) updates.url = url;
      if (apiKey !== undefined) updates.apiKey = apiKey;
      if (maxConcurrent !== undefined) updates.maxConcurrent = maxConcurrent;
      /*
      FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
      `null` CLEARS the per-node parameter (back to the project-setting fallback); a set value must
      be a positive integer. Central-core validation is the backstop for every shape below.
      */
      if (maxPlanningConcurrency !== undefined) {
        if (
          maxPlanningConcurrency !== null
          && (typeof maxPlanningConcurrency !== "number" || !Number.isInteger(maxPlanningConcurrency) || maxPlanningConcurrency < 1)
        ) {
          throw badRequest("maxPlanningConcurrency must be an integer >= 1 or null");
        }
        updates.maxPlanningConcurrency = maxPlanningConcurrency;
      }
      if (status !== undefined) updates.status = status as NodeStatus;
      if (capabilities !== undefined) updates.capabilities = capabilities;
      if (dockerConfig !== undefined) updates.dockerConfig = dockerConfig;

      const node = await withCentralCore((central) => central.updateNode(req.params.id, updates));

      res.json(node);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("not found")
        ? 404
        : (err instanceof Error ? err.message : String(err)).includes("must")
          ? 400
          : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * GET /api/nodes/:id/docker-config
   * Return sanitized Docker config for a node.
   */
  router.get("/nodes/:id/docker-config", async (req, res) => {
    try {
      const node = await withCentralCore((central) => central.getNode(req.params.id));
      if (!node) throw notFound("Node not found");
      res.json(node.dockerConfig ? sanitizeDockerNodeConfigForResponse(node.dockerConfig) : null);
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  /**
   * PUT /api/nodes/:id/docker-config
   * Replace full Docker config for a node.
   */
  router.put("/nodes/:id/docker-config", async (req, res) => {
    try {
      const validation = validateDockerNodeConfig(req.body);
      if (!validation.valid || !validation.config) {
        throw new ApiError(400, "Invalid Docker config", { errors: validation.errors ?? [] });
      }
      const updated = await withCentralCore(async (central) => {
        const node = await central.getNode(req.params.id);
        if (!node) {
          throw notFound("Node not found");
        }
        return central.updateNode(req.params.id, { dockerConfig: validation.config });
      });
      res.json(sanitizeDockerNodeConfigForResponse(updated.dockerConfig!));
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  router.patch("/nodes/:id/docker-config", async (req, res) => {
    try {
      const updated = await withCentralCore(async (central) => {
        const node = await central.getNode(req.params.id);
        if (!node) {
          throw notFound("Node not found");
        }
        const existing = node.dockerConfig;
        if (!existing) {
          throw badRequest("Node has no existing Docker config; use PUT first");
        }

        const patch = req.body as Record<string, unknown>;
        const mergedEnvironment: Record<string, string> = { ...existing.environment };
        if (patch.environment && typeof patch.environment === "object" && !Array.isArray(patch.environment)) {
          for (const [key, value] of Object.entries(patch.environment as Record<string, unknown>)) {
            if (value === null) {
              delete mergedEnvironment[key];
            } else if (typeof value === "string") {
              mergedEnvironment[key] = value;
            }
          }
        }

        const merged = {
          ...existing,
          ...patch,
          environment: mergedEnvironment,
          volumeMounts: patch.volumeMounts !== undefined ? patch.volumeMounts : existing.volumeMounts,
        };

        const validation = validateDockerNodeConfig(merged);
        if (!validation.valid || !validation.config) {
          throw new ApiError(400, "Invalid Docker config", { errors: validation.errors ?? [] });
        }

        return central.updateNode(req.params.id, { dockerConfig: validation.config });
      });
      res.json(sanitizeDockerNodeConfigForResponse(updated.dockerConfig!));
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  router.get("/nodes/:id/docker-config/diff", async (req, res) => {
    try {
      const node = await withCentralCore((central) => central.getNode(req.params.id));
      if (!node) throw notFound("Node not found");
      if (!node.dockerConfig) {
        res.json({ config: null });
        return;
      }
      res.json({
        persistedVersion: node.dockerConfig.configVersion,
        deployedVersion: null,
        needsRecreate: false,
      });
    } catch (err: unknown) {
      if (err instanceof ApiError) throw err;
      rethrowAsApiError(err);
    }
  });

  /**
   * DELETE /api/nodes/:id
   * Unregister a node.
   */
  router.delete("/nodes/:id", async (req, res) => {
    try {
      await withCentralCore(async (central) => {
        const existing = await central.getNode(req.params.id);
        if (!existing) {
          throw notFound("Node not found");
        }

        await central.unregisterNode(req.params.id);
      });

      res.status(204).end();
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * POST /api/nodes/:id/health-check
   * Trigger health check for a node.
   */
  router.post("/nodes/:id/health-check", async (req, res) => {
    try {
      const healthStatus = await withCentralCore((central) => central.checkNodeHealth(req.params.id));

      res.json({ status: healthStatus });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      const status = (err instanceof Error ? err.message : String(err)).includes("not found") ? 404 : 500;
      throw new ApiError(status, err instanceof Error ? err.message : String(err));
    }
  });

  /**
   * GET /api/nodes/:id/metrics
   * Get node runtime metrics (SystemMetrics from node's systemMetrics field).
   */
  router.get("/nodes/:id/metrics", async (req, res) => {
    try {
      const node = await withCentralCore((central) => central.getNode(req.params.id));

      if (!node) {
        throw notFound("Node not found");
      }

      // Return the systemMetrics field which contains SystemMetrics or null
      res.json(node.systemMetrics ?? null);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/nodes/:id/version
   * Get version information for a node.
   * Returns NodeVersionInfo when present, null when no version info has been stored yet.
   */
  router.get("/nodes/:id/version", async (req, res) => {
    try {
      const node = await withCentralCore((central) => central.getNode(req.params.id));

      if (!node) {
        throw notFound("Node not found");
      }

      // Return versionInfo if present, null if not yet stored
      res.json(node.versionInfo ?? null);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * POST /api/nodes/:id/sync-plugins
   * Compare plugin versions between the local node and a remote node.
   * Returns PluginSyncResult with recommendations for each plugin.
   */
  router.post("/nodes/:id/sync-plugins", async (req, res) => {
    try {
      const result = await withCentralCore(async (central) => {
        // Validate target node exists
        const targetNode = await central.getNode(req.params.id);
        if (!targetNode) {
          throw notFound("Node not found");
        }

        // Reject local target nodes - sync-plugins is for remote nodes only
        if (targetNode.type === "local") {
          throw badRequest("Cannot sync plugins to a local node - sync-plugins is for remote nodes only");
        }

        // Find the local node
        const nodes = await central.listNodes();
        const localNode = nodes.find((n) => n.type === "local");
        if (!localNode) {
          throw badRequest("Local node not registered - cannot perform sync");
        }

        // Perform plugin sync comparison
        return central.syncPlugins(localNode.id, targetNode.id);
      });

      res.json(result);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/nodes/:id/compatibility
   * Check version compatibility between the local node and a target node.
   * Returns VersionCompatibilityResult based on app version comparison.
   */
  router.get("/nodes/:id/compatibility", async (req, res) => {
    try {
      const result = await withCentralCore(async (central) => {
        // Validate target node exists
        const targetNode = await central.getNode(req.params.id);
        if (!targetNode) {
          throw notFound("Node not found");
        }

        // Find the local node
        const nodes = await central.listNodes();
        const localNode = nodes.find((n) => n.type === "local");
        if (!localNode) {
          throw badRequest("Local node not registered - cannot check compatibility");
        }

        // Get version info for both nodes
        const localVersionInfo = await central.getNodeVersionInfo(localNode.id);
        const targetVersionInfo = await central.getNodeVersionInfo(targetNode.id);

        // Validate both have version info
        if (!localVersionInfo) {
          throw badRequest("Local node has no version info yet");
        }
        if (!targetVersionInfo) {
          throw badRequest("Target node has no version info yet");
        }

        // Check compatibility using version strings
        return central.checkVersionCompatibility(
          localVersionInfo.appVersion,
          targetVersionInfo.appVersion,
        );
      });

      res.json(result);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /*
  FNXC:RemoteDispatchWire 2026-12-08-09:15:
  RUFU-1328 Scope A — the node-side half of the remote-dispatch wire that
  packages/engine/src/runtimes/remote-node-client.ts already calls. All three
  routes inherit the server-wide daemon bearer-token middleware (Mission decision
  3); none builds per-node-key validation. The claim row in the central database is
  the durable assignment record: assignments are read through the SAME conjunctive
  (projectId, ownerNodeId) filter the table's owner index serves, so another node's
  or another project's claims are unrepresentable in a response.
  */

  /** Resolve the project scope for a dispatch route: request projectId, then the store's own. */
  function resolveDispatchProjectId(
    contextProjectId: string | undefined,
    scopedStore: { getProjectId?: () => string | null },
  ): string | undefined {
    return contextProjectId ?? scopedStore.getProjectId?.() ?? undefined;
  }

  /**
   * GET /api/events/assignments
   * Durable assignment poll for THIS node: every task claim the central database
   * records as owned by the local node, oldest-first (the client dedupes by taskId
   * and advances its `since` cursor). Payload shape is the SSE task:assigned shape
   * ({taskId, agentId, assignedAt}) with assignedAt = the claim's createdAt — never
   * leaseRenewedAt, which moves on renewal and would replay or skip assignments.
   */
  router.get("/events/assignments", async (req, res) => {
    try {
      const sinceRaw = typeof req.query.since === "string" ? req.query.since.trim() : "";
      let sinceMs: number | null = null;
      if (sinceRaw) {
        const parsed = Date.parse(sinceRaw);
        if (Number.isNaN(parsed)) {
          throw badRequest("since must be an ISO-8601 timestamp");
        }
        sinceMs = parsed;
      }

      const { store: scopedStore, projectId: contextProjectId } = await getProjectContext(req);

      const assignments = await withCentralCore(async (central) => {
        let localNodeId: string;
        try {
          localNodeId = (await central.getLocalPeerInfo()).nodeId;
        } catch {
          /*
          FNXC:RemoteDispatchWire 2026-12-08-09:15:
          No local identity means this process owns no node-registry entry and
          therefore owns no claims. [] is the honest answer — never a guess at
          another node's rows.
          */
          return [];
        }
        const layer = central.asyncLayer;
        if (!layer) {
          // The claim table lives in the central async layer; without one there is
          // nothing to read, and "empty" would be a fabricated green answer.
          throw new ApiError(
            503,
            "Central claim store unavailable: the central authority has no async data layer attached",
            { code: "central-claims-unavailable" },
          );
        }
        const projectId = resolveDispatchProjectId(contextProjectId, scopedStore);
        if (!projectId) {
          // Claims are scoped by (projectId, taskId); with no resolvable project
          // there is no scoping key, so no claim can be proven to belong to this node.
          return [];
        }
        const claimStore = new AsyncCentralClaimStore(layer);
        const claims = await claimStore.listTaskClaimsForNode(projectId, localNodeId);
        return claims
          .filter((claim) => sinceMs === null || Date.parse(claim.createdAt) > sinceMs)
          .map((claim) => ({
            taskId: claim.taskId,
            agentId: claim.ownerAgentId,
            assignedAt: claim.createdAt,
          }));
      });

      res.json(assignments);
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * POST /api/tasks/:id/execute
   * Acknowledge a remote execute request: prove the task exists, refuse when the
   * durable claim names a DIFFERENT owning node, then wake this node's scheduler
   * and triage poller. It moves no column and no status — the hold-to-WIP crossing
   * is owned by hold-release.ts alone, so this handler only schedules.
   */
  router.post("/tasks/:id/execute", async (req, res) => {
    try {
      const { store: scopedStore, engine, projectId: contextProjectId } = await getProjectContext(req);
      const taskId = req.params.id;

      try {
        await scopedStore.getTask(taskId);
      } catch (err: unknown) {
        if ((err instanceof Error ? err.message : String(err)).includes("not found")) {
          throw notFound(`Task ${taskId} not found`);
        }
        throw err;
      }

      await withCentralCore(async (central) => {
        const layer = central.asyncLayer;
        if (!layer) {
          /*
          FNXC:RemoteDispatchWire 2026-12-08-09:15:
          Claim infrastructure absent (no async layer) means no claim row can
          contradict this request; the scheduler-side node-routing refusal and the
          claim mutex remain the other guards, so proceed rather than 503.
          */
          return;
        }
        let localNodeId: string | null = null;
        try {
          localNodeId = (await central.getLocalPeerInfo()).nodeId;
        } catch {
          // Identity unresolvable: the mismatch cannot be proven, so the guard
          // stays silent (fail-open on identity, never on a KNOWN mismatch).
          return;
        }
        const projectId = resolveDispatchProjectId(contextProjectId, scopedStore);
        if (!projectId) {
          return;
        }
        const claim = await new AsyncCentralClaimStore(layer).getTaskClaim(projectId, taskId);
        if (claim && claim.ownerNodeId !== localNodeId) {
          throw new ApiError(
            409,
            `Task ${taskId} is assigned to node ${claim.ownerNodeId}, not this node`,
            { code: "task-owned-by-other-node", ownerNodeId: claim.ownerNodeId },
          );
        }
      });

      if (!engine) {
        throw new ApiError(
          503,
          "No engine is running for this project; execute cannot wake a scheduler",
          { code: "engine-not-running" },
        );
      }

      /*
      FNXC:RemoteDispatchWire 2026-12-08-10:30:
      RUFU-1328 acceptance clause 6 — a credential gap on the target must produce a NAMED
      refusal (409), never a silent in-progress hang. The proof is existence-only: the auth
      storage is asked WHETHER a credential exists, never what it is; no credential material
      enters the response, the details, or the History line. Fail-closed on proof: no auth
      storage, an unreadable storage, or zero stored credentials all refuse, because the
      contract forbids acknowledging a dispatch this node cannot run. The refusal writes one
      History line, schedules nothing, and returns within the request budget.
      */
      let credentialProof = false;
      try {
        const authStorage = typeof engine.getAuthStorage === "function" ? engine.getAuthStorage() : undefined;
        credentialProof = !!authStorage && Object.keys(authStorage.getAll() ?? {}).length > 0;
      } catch {
        credentialProof = false;
      }
      if (!credentialProof) {
        await scopedStore.logEntry(
          taskId,
          "Remote dispatch: execute refused — this node has no usable provider credential; configure one before dispatching work to it",
        );
        throw new ApiError(
          409,
          `Task ${taskId} cannot execute on this node: no provider credential is available. Configure a provider credential for this node (Settings → Providers) before dispatching work to it.`,
          { code: "remote-provider-credentials-unavailable" },
        );
      }

      try {
        const runtime = engine.getRuntime();
        runtime.getScheduler().requestImmediateSchedule();
        runtime.getTriageProcessor()?.requestImmediatePoll();
      } catch (err: unknown) {
        throw new ApiError(
          503,
          `Engine runtime could not be woken: ${err instanceof Error ? err.message : String(err)}`,
          { code: "engine-not-started" },
        );
      }

      // One History line per acknowledgement — the durable trace that THIS node
      // was told to execute, separate from whatever the scheduler does next.
      await scopedStore.logEntry(taskId, "Remote dispatch: execute acknowledged; scheduler wake requested");

      res.json({ acknowledged: true });
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });

  /**
   * GET /api/metrics
   * RuntimeMetrics snapshot for the request's project engine. 503 with a named
   * reason when no engine is running — the client must never read a fabricated
   * zero-load snapshot as a live measurement.
   */
  router.get("/metrics", async (req, res) => {
    try {
      const { engine } = await getProjectContext(req);
      if (!engine) {
        throw new ApiError(
          503,
          "No engine is running for this project; runtime metrics are unavailable",
          { code: "engine-not-running" },
        );
      }
      res.json(engine.getRuntime().getMetrics());
    } catch (err: unknown) {
      if (err instanceof ApiError) {
        throw err;
      }
      rethrowAsApiError(err);
    }
  });
};
