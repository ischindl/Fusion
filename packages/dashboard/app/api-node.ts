/**
 * Remote Node API functions for fetching data from remote nodes via the proxy.
 * All functions route through /api/proxy/:nodeId/... when a remote node is targeted.
 */

import type { NodeProjectMappingInput, ProjectInfo } from "./api";
import type { Agent, ProjectHealth, ProjectNodePathMapping, Task } from "@fusion/core";
import { api, proxyApi, upsertProjectPathMapping } from "./api";

/** Health information for a remote node */
export interface RemoteNodeHealth {
  status: string;
  version: string;
  nodeId: string;
  database: {
    healthy: boolean;
    lastCheckedAt: string | null;
  };
}

/** Fetch health information from a remote node */
export async function fetchRemoteNodeHealth(nodeId: string): Promise<RemoteNodeHealth> {
  return proxyApi<RemoteNodeHealth>("/health", { nodeId });
}

/** Fetch all projects from a remote node */
export async function fetchRemoteNodeProjects(nodeId: string): Promise<ProjectInfo[]> {
  return proxyApi<ProjectInfo[]>("/projects", { nodeId });
}

/** Fetch tasks from a specific project on a remote node */
export async function fetchRemoteNodeTasks(
  nodeId: string,
  projectId: string,
  searchQuery?: string,
): Promise<Task[]> {
  const params = new URLSearchParams({ projectId });
  if (searchQuery && searchQuery.trim()) {
    params.set("q", searchQuery.trim());
  }
  return proxyApi<Task[]>(`/tasks?${params.toString()}`, { nodeId });
}

/** Fetch project health from a remote node */
export async function fetchRemoteNodeProjectHealth(
  nodeId: string,
  projectId: string,
): Promise<ProjectHealth> {
  return proxyApi<ProjectHealth>(`/project-health?projectId=${encodeURIComponent(projectId)}`, {
    nodeId,
  });
}

// ── Node Runtime (live, node-local) ─────────────────────────────────────────────

/**
 * RuntimeMetrics snapshot of the project engine running on a remote node
 * (the RUFU-1328 wire). Every key is node-local: it counts what THAT node's
 * engine is running right now, never the shared-DB state.
 */
export interface RemoteNodeMetrics {
  inFlightTasks: number;
  activeAgents: number;
  lastActivityAt: string;
  memoryBytes?: number;
}

/*
FNXC:NodeRuntimePanel 2026-12-10-10:05:
These two fetchers go through the master's GENERIC wildcard proxy
(`register-proxy-routes.ts` → `/api/proxy/:nodeId/{*splat}`, which forwards
`<node.url>/<splat>` with the registered node API key attached). The wildcard
builds its target WITHOUT an `/api` prefix, so the remote path must carry its
own — and that is exactly why they are built on `api()` instead of `proxyApi()`:
`proxyApi`'s `withNodeId` strips a leading `/api`, which would turn
`/api/metrics` into the remote `/metrics` (a 404). The specific
`/proxy/:nodeId/*` routes (health/projects/tasks/project-health/events) keep
precedence over the wildcard; none of them claims `metrics` or `agents`.
*/
function runtimeProxyPath(nodeId: string, remotePath: string, projectId?: string): string {
  const params = new URLSearchParams();
  if (projectId) {
    params.set("projectId", projectId);
  }
  const query = params.toString();
  return `/proxy/${encodeURIComponent(nodeId)}/api${remotePath}${query ? `?${query}` : ""}`;
}

/**
 * Live runtime metrics of a remote node's engine. A node whose engine is not
 * running answers 503 `engine-not-running` — that rejection is the honest
 * signal and must not be rendered as a fabricated zero-load snapshot.
 */
export async function fetchRemoteNodeMetrics(nodeId: string, projectId?: string): Promise<RemoteNodeMetrics> {
  return api<RemoteNodeMetrics>(runtimeProxyPath(nodeId, "/metrics", projectId));
}

/**
 * The agent roster as seen from a remote node. The rows are the SHARED
 * `project.agents` records (both engines drive one roster); `state`/`taskId`
 * reflect the latest writer, so this list is a roster view, while the metrics
 * above are the node's own truth.
 */
export async function fetchRemoteNodeAgents(nodeId: string, projectId?: string): Promise<Agent[]> {
  return api<Agent[]>(runtimeProxyPath(nodeId, "/agents", projectId));
}

// ── Node Settings Sync API ──────────────────────────────────────────────────────

/** Settings scopes returned by GET /api/nodes/:id/settings */
export interface NodeSettingsScopes {
  global: Record<string, unknown>;
  project: Record<string, unknown>;
  workflowSettings?: Record<string, Record<string, unknown>>;
}

/** Result from settings push/pull operations */
export interface NodeSettingsSyncResult {
  success: boolean;
  syncedFields?: string[];
  appliedFields?: string[];
  skippedFields?: string[];
  workflowSettingsCount?: number;
  error?: string;
}

/** Sync status returned by GET /api/nodes/:id/settings/sync-status */
export interface NodeSettingsSyncStatus {
  lastSyncAt: string | null;
  lastSyncDirection: string | null;
  localUpdatedAt: string;
  remoteReachable: boolean;
  diff: {
    global: string[];
    project: string[];
    workflowSettings: Record<string, string[]>;
  };
  /** Overall auth credential sync state: "match" if credentials match between local and remote,
   *  "differs" if they differ, "not-synced" if auth sync has never been performed. */
  authMatch?: "match" | "differs" | "not-synced";
  /** Per-provider auth match details. Map of provider name to match status. */
  authDiff?: Record<string, "match" | "differs">;
}

/** Result from auth sync operation */
export interface NodeAuthSyncResult {
  success: boolean;
  syncedProviders: string[];
}

/** Fetch settings from a remote node */
export async function fetchNodeSettings(nodeId: string): Promise<NodeSettingsScopes> {
  return api<NodeSettingsScopes>(`/nodes/${encodeURIComponent(nodeId)}/settings`);
}

/** Push local settings to a remote node */
export async function pushNodeSettings(nodeId: string): Promise<NodeSettingsSyncResult> {
  return api<NodeSettingsSyncResult>(`/nodes/${encodeURIComponent(nodeId)}/settings/push`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** Pull settings from a remote node and apply locally */
export async function pullNodeSettings(nodeId: string): Promise<NodeSettingsSyncResult> {
  return api<NodeSettingsSyncResult>(`/nodes/${encodeURIComponent(nodeId)}/settings/pull`, {
    method: "POST",
    body: JSON.stringify({ conflictResolution: "last-write-wins" }),
  });
}

/** Get the sync status for a node (last sync time, diff summary, etc.) */
export async function fetchNodeSettingsSyncStatus(nodeId: string): Promise<NodeSettingsSyncStatus> {
  return api<NodeSettingsSyncStatus>(`/nodes/${encodeURIComponent(nodeId)}/settings/sync-status`);
}

/** Synchronize model auth credentials with a remote node */
export async function syncNodeAuth(nodeId: string): Promise<NodeAuthSyncResult> {
  return api<NodeAuthSyncResult>(`/nodes/${encodeURIComponent(nodeId)}/auth/sync`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

/** Fetch all project path mappings for a node */
export async function fetchNodeProjectPathMappings(nodeId: string): Promise<ProjectNodePathMapping[]> {
  return api<ProjectNodePathMapping[]>(`/nodes/${encodeURIComponent(nodeId)}/path-mappings`);
}

/** Persist one mapping per selected project for a newly-created node. */
export async function persistNodeProjectPathMappings(
  nodeId: string,
  projectMappings: NodeProjectMappingInput[],
): Promise<ProjectNodePathMapping[]> {
  return Promise.all(
    projectMappings.map(({ projectId, path }) => upsertProjectPathMapping(projectId, nodeId, path)),
  );
}

