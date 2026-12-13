import { ViewHeader } from "./ViewHeader";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Activity,
  ChevronDown,
  Download,
  Eye,
  EyeOff,
  FileText,
  Pencil,
  Play,
  RotateCcw,
  Save,
  Shield,
  Square,
  Upload,
  X,
} from "lucide-react";
import type { Agent, ContainerStatusInfo, DockerNodeConfigInfo, ManagedDockerNodeInfo, NodeInfo, NodeUpdateInput, NodeWorkView, ProjectInfo } from "../api";
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): the node-scoped work view reader. */
import { fetchNodeWork } from "../api";
import type { ToastType } from "../hooks/useToast";
import { getOwnedProjectsForNode } from "../utils/nodeProjectAssignment";
import { formatBytes } from "../utils/formatBytes";
import { fetchRemoteNodeAgents, fetchRemoteNodeMetrics, type RemoteNodeMetrics } from "../api-node";
import type { ComputedNodeSyncStatus } from "../hooks/useNodeSettingsSync";
import { formatRelativeTime } from "../hooks/useNodeSettingsSync";
import { SettingsSyncLog } from "./SettingsSyncLog";
import type { SyncLogEntry } from "./SettingsSyncLog";
import { SettingsSyncConflictModal } from "./SettingsSyncConflictModal";
import type { SettingsConflictEntry, ConflictResolutionResult } from "./SettingsSyncConflictModal";
import "./NodeDetailModal.css";

const DOCKER_MOUNT_LABELS = {
  readWrite: "rw",
  readOnly: "ro",
  volume: "volume",
  bind: "bind",
} as const;

/*
FNXC:NodeRuntimePanel 2026-12-10-10:05:
The remote node's runtime is node-local truth that no master-board surface rendered:
AgentsView shows the SHARED agent roster (the `agents` table has no node column), and
Command Center → Nodes shows membership/health/Docker/settings-sync only. This panel
polls the remote node's own engine through the master wildcard proxy while its modal is
open. 15 s is the refresh floor: long enough that a human-readable panel never hammers
the node, short enough that "is workhorse executing anything right now?" stays current.
The interval exists ONLY while the modal is open and is torn down on close/unmount.
*/
const NODE_RUNTIME_REFRESH_MS = 15_000;

import { FloatingWindow } from "./FloatingWindow";
interface NodeDetailModalProps {
  isOpen: boolean;
  onClose: () => void;
  node: NodeInfo | null;
  projects: ProjectInfo[];
  onUpdate: (id: string, updates: NodeUpdateInput) => Promise<void>;
  onHealthCheck: (id: string) => Promise<void>;
  addToast: (message: string, type?: ToastType) => void;
  syncStatus?: ComputedNodeSyncStatus;
  onPushSettings?: (nodeId: string) => Promise<unknown>;
  onPullSettings?: (nodeId: string) => Promise<unknown>;
  onSyncAuth?: (nodeId: string) => Promise<unknown>;
  syncHistory?: SyncLogEntry[];
  onResolveConflicts?: (resolutions: ConflictResolutionResult[]) => Promise<void>;
  managedDockerNode?: ManagedDockerNodeInfo;
  containerStatus?: ContainerStatusInfo;
  onFetchContainerStatus?: (managedId: string) => Promise<ContainerStatusInfo>;
  onFetchLogs?: (managedId: string) => Promise<string>;
  onUpdateDockerConfig?: (nodeId: string, config: Partial<DockerNodeConfigInfo>) => Promise<DockerNodeConfigInfo>;
  onFetchDockerConfigDiff?: (nodeId: string) => Promise<{ persistedVersion: number; deployedVersion: number | null; needsRecreate: boolean }>;
}

const SENSITIVE_ENV_KEY_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD)/i;

function formatTimestamp(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleString();
}

function formatDockerUptime(startedAt?: string): string {
  if (!startedAt) return "—";
  const started = new Date(startedAt);
  const now = Date.now();
  if (Number.isNaN(started.getTime()) || started.getTime() > now) return "—";
  const seconds = Math.floor((now - started.getTime()) / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

function getSyncStateDotClass(syncState: ComputedNodeSyncStatus["syncState"]): string {
  switch (syncState) {
    case "synced":
      return "node-detail-modal__sync-dot--synced";
    case "diff":
      return "node-detail-modal__sync-dot--diff";
    case "error":
      return "node-detail-modal__sync-dot--error";
    case "pending":
      return "node-detail-modal__sync-dot--pending";
    case "never-synced":
    default:
      return "node-detail-modal__sync-dot--never";
  }
}

function getDockerStatusTone(status?: string): "success" | "warning" | "error" {
  if (status === "running") return "success";
  if (status === "creating" || status === "recreating" || status === "restarting") return "warning";
  return "error";
}

function getDockerStatusLabel(status?: string): string {
  if (!status) return "Unknown";
  return `${status.charAt(0).toUpperCase()}${status.slice(1)}`;
}

function parsePortFromReachableUrl(url?: string): string {
  if (!url) return "—";
  try {
    const parsed = new URL(url);
    if (parsed.port) return parsed.port;
    return parsed.protocol === "https:" ? "443" : parsed.protocol === "http:" ? "80" : "—";
  } catch {
    return "—";
  }
}

function maskEnvValue(key: string, value: string): string {
  return SENSITIVE_ENV_KEY_PATTERN.test(key) ? "••••••••" : value;
}

export function NodeDetailModal({
  isOpen,
  onClose,
  node,
  projects,
  onUpdate,
  onHealthCheck,
  addToast,
  syncStatus,
  onPushSettings,
  onPullSettings,
  onSyncAuth,
  syncHistory = [],
  onResolveConflicts,
  managedDockerNode,
  containerStatus,
  onFetchContainerStatus,
  onFetchLogs,
  onUpdateDockerConfig,
  onFetchDockerConfigDiff,
}: NodeDetailModalProps) {
  const { t } = useTranslation("app");
  const isMountedRef = useRef(true);
  const [editMode, setEditMode] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [maxConcurrent, setMaxConcurrent] = useState(2);
  /*
  FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
  Per-node planning cap draft. `null` = "not configured here" (empty input clears the column, the
  engine falls back to the project setting). Number input yields "" for empty — mapped to null at
  the change handler, never stored as NaN.
  */
  const [maxPlanningConcurrency, setMaxPlanningConcurrency] = useState<number | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [nodeWork, setNodeWork] = useState<NodeWorkView | null>(null);
  const [nodeWorkLoading, setNodeWorkLoading] = useState(false);
  const [nodeWorkError, setNodeWorkError] = useState<string | null>(null);

  const [isPushing, setIsPushing] = useState(false);
  const [isPulling, setIsPulling] = useState(false);
  const [isSyncingAuth, setIsSyncingAuth] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const [showConflictModal, setShowConflictModal] = useState(false);
  const [conflicts] = useState<SettingsConflictEntry[]>([]);

  const [liveContainerStatus, setLiveContainerStatus] = useState<ContainerStatusInfo | undefined>(containerStatus);
  const [isRefreshingContainerStatus, setIsRefreshingContainerStatus] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const [logs, setLogs] = useState("");
  const [logsLoading, setLogsLoading] = useState(false);
  const [dockerConfigExpanded, setDockerConfigExpanded] = useState(false);
  const [dockerConfigDraft, setDockerConfigDraft] = useState<DockerNodeConfigInfo | null>(node?.dockerConfig ?? null);
  const [dockerEnvReveal, setDockerEnvReveal] = useState<Record<string, boolean>>({});
  const [dockerConfigSaving, setDockerConfigSaving] = useState(false);
  const [dockerConfigNeedsRecreate, setDockerConfigNeedsRecreate] = useState(false);

  const [runtimeMetrics, setRuntimeMetrics] = useState<RemoteNodeMetrics | null>(null);
  const [runtimeAgents, setRuntimeAgents] = useState<Agent[] | null>(null);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [runtimeLoading, setRuntimeLoading] = useState(false);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setLiveContainerStatus(containerStatus);
  }, [containerStatus]);

  useEffect(() => {
    if (!node || !isOpen) {
      setEditMode(false);
      setLogsOpen(false);
      setLogs("");
      return;
    }

    setName(node.name);
    setUrl(node.url ?? "");
    setApiKey(node.apiKey ?? "");
    setMaxConcurrent(node.maxConcurrent);
    /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): undefined persists as "not configured". */
    setMaxPlanningConcurrency(node.maxPlanningConcurrency ?? null);
    setEditMode(false);
    setDockerConfigDraft(node.dockerConfig ?? null);
    setDockerConfigExpanded(false);
    setDockerEnvReveal({});
  }, [isOpen, node]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  /*
  FNXC:NodeOwnershipMetric 2026-12-13-20:21:
  The Projects section lists the node's OWNED rows (projects.node_id === node.id), same projection
  as the card metric. Folded availability (a shared-DB mirror reporting the whole registry) must not
  inflate this list; owned ∪ mapped responsibility stays in the "Node Work" section above.
  */
  const assignedProjects = useMemo(() => {
    if (!node) return [];
    return getOwnedProjectsForNode(projects, node);
  }, [node, projects]);

  const runtimeProjectId = assignedProjects[0]?.id;

  /*
  FNXC:NodeRuntimePanel 2026-12-10-10:05:
  Promise.allSettled on purpose: the two halves have independent failure modes
  (metrics answers 503 `engine-not-running` while the agents route can still serve
  the shared roster), and one half's refusal must not erase the other's data.
  A rejection is rendered verbatim as the error line - never swallowed, never
  replaced by a fabricated zero-load snapshot.
  */
  const refreshNodeRuntime = useCallback(async () => {
    if (!node || node.type === "local") return;
    setRuntimeLoading(true);
    setRuntimeError(null);
    try {
      const [metricsResult, agentsResult] = await Promise.allSettled([
        fetchRemoteNodeMetrics(node.id, runtimeProjectId),
        fetchRemoteNodeAgents(node.id, runtimeProjectId),
      ]);
      if (!isMountedRef.current) return;
      setRuntimeMetrics(metricsResult.status === "fulfilled" ? metricsResult.value : null);
      setRuntimeAgents(agentsResult.status === "fulfilled" ? agentsResult.value : null);
      const failures = [metricsResult, agentsResult]
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => (result.reason instanceof Error ? result.reason.message : String(result.reason)));
      setRuntimeError(failures.length > 0 ? failures.join("; ") : null);
    } finally {
      if (isMountedRef.current) setRuntimeLoading(false);
    }
  }, [node, runtimeProjectId]);

  useEffect(() => {
    if (!isOpen || !node || node.type === "local") return;
    void refreshNodeRuntime();
    const timer = setInterval(() => {
      void refreshNodeRuntime();
    }, NODE_RUNTIME_REFRESH_MS);
    return () => clearInterval(timer);
  }, [isOpen, node, refreshNodeRuntime]);

  useEffect(() => {
    if (isOpen) return;
    // Clear on close so a later open never flashes the previous node's runtime.
    setRuntimeMetrics(null);
    setRuntimeAgents(null);
    setRuntimeError(null);
  }, [isOpen]);

  /*
  FNXC:NodeRuntimePanel 2026-12-10-10:05:
  The roster list shows the agents that are NOT idle on that node (running first,
  then paused, then errored) with their current task. "active" is the registered-and-
  heartbeat-alive state, not "working now", so listing it would render hundreds of
  rows that say nothing about the node; the metrics tile above carries the node's
  own active-agent COUNT.
  */
  const runtimeRoster = useMemo(() => {
    if (!runtimeAgents) return [];
    const stateOrder: Record<string, number> = { running: 0, paused: 1, error: 2 };
    return runtimeAgents
      .filter((agent) => agent.state === "running" || agent.state === "paused" || agent.state === "error")
      .sort((a, b) => (stateOrder[a.state] ?? 9) - (stateOrder[b.state] ?? 9) || a.name.localeCompare(b.name));
  }, [runtimeAgents]);

  const dockerHost = useMemo(() => {
    if (!managedDockerNode) return "—";
    return managedDockerNode.hostConfig.type === "remote" ? managedDockerNode.hostConfig.host ?? "—" : t("nodes.localDocker", "Local Docker");
  }, [managedDockerNode, t]);

  const dockerResourceSizing = useMemo(() => {
    if (!managedDockerNode?.resourceSizing?.cpuLimit && !managedDockerNode?.resourceSizing?.memoryLimit) {
      return t("nodes.dockerResourceDefault", "Default");
    }
    return `${managedDockerNode.resourceSizing?.cpuLimit ?? t("nodes.dockerDefaultCpu", "Default CPU")} / ${managedDockerNode.resourceSizing?.memoryLimit ?? t("nodes.dockerDefaultMemory", "Default memory")}`;
  }, [managedDockerNode, t]);

  const handleHealthCheck = useCallback(async () => {
    if (!node) return;

    try {
      await onHealthCheck(node.id);
      if (!isMountedRef.current) return;
      addToast(t("nodes.healthCheckSuccess", "Health check completed for {{name}}", { name: node.name }), "success");
    } catch (error) {
      if (!isMountedRef.current) return;
      const message = error instanceof Error ? error.message : t("nodes.healthCheckFailed", "Health check failed");
      addToast(message, "error");
    }
  }, [addToast, node, onHealthCheck]);

  const handlePushSettings = useCallback(async () => {
    if (!node || !onPushSettings) return;
    setSyncError(null);
    setIsPushing(true);
    try {
      await onPushSettings(node.id);
      if (!isMountedRef.current) return;
      addToast(t("nodes.pushSettingsSuccess", "Settings pushed successfully"), "success");
    } catch (error) {
      if (!isMountedRef.current) return;
      const message = error instanceof Error ? error.message : t("nodes.pushSettingsFailed", "Push settings failed");
      setSyncError(message);
      addToast(message, "error");
    } finally {
      if (isMountedRef.current) {
        setIsPushing(false);
      }
    }
  }, [addToast, node, onPushSettings]);

  const handlePullSettings = useCallback(async () => {
    if (!node || !onPullSettings) return;
    setSyncError(null);
    setIsPulling(true);
    try {
      await onPullSettings(node.id);
      if (!isMountedRef.current) return;
      addToast(t("nodes.pullSettingsSuccess", "Settings pulled successfully"), "success");
    } catch (error) {
      if (!isMountedRef.current) return;
      const message = error instanceof Error ? error.message : t("nodes.pullSettingsFailed", "Pull settings failed");
      setSyncError(message);
      addToast(message, "error");
    } finally {
      if (isMountedRef.current) {
        setIsPulling(false);
      }
    }
  }, [addToast, node, onPullSettings]);

  const handleSyncAuth = useCallback(async () => {
    if (!node || !onSyncAuth) return;
    setSyncError(null);
    setIsSyncingAuth(true);
    try {
      await onSyncAuth(node.id);
      if (!isMountedRef.current) return;
      addToast(t("nodes.syncAuthSuccess", "Auth credentials synced successfully"), "success");
    } catch (error) {
      if (!isMountedRef.current) return;
      const message = error instanceof Error ? error.message : t("nodes.syncAuthFailed", "Auth sync failed");
      setSyncError(message);
      addToast(message, "error");
    } finally {
      if (isMountedRef.current) {
        setIsSyncingAuth(false);
      }
    }
  }, [addToast, node, onSyncAuth]);

  const handleDismissSyncError = useCallback(() => {
    setSyncError(null);
  }, []);

  const handleRefreshContainerStatus = useCallback(async () => {
    if (!managedDockerNode || !onFetchContainerStatus) return;
    setIsRefreshingContainerStatus(true);
    try {
      const result = await onFetchContainerStatus(managedDockerNode.id);
      if (!isMountedRef.current) return;
      setLiveContainerStatus(result);
    } catch (error) {
      const message = error instanceof Error ? error.message : t("nodes.fetchContainerStatusFailed", "Failed to fetch container status");
      addToast(message, "error");
    } finally {
      if (isMountedRef.current) {
        setIsRefreshingContainerStatus(false);
      }
    }
  }, [addToast, managedDockerNode, onFetchContainerStatus]);

  const handleFetchLogs = useCallback(async () => {
    if (!managedDockerNode || !onFetchLogs) return;
    setLogsOpen(true);
    setLogsLoading(true);
    try {
      const result = await onFetchLogs(managedDockerNode.id);
      if (!isMountedRef.current) return;
      setLogs(result);
    } catch (error) {
      if (!isMountedRef.current) return;
      setLogs("");
      const message = error instanceof Error ? error.message : t("nodes.fetchContainerLogsFailed", "Failed to fetch container logs");
      addToast(message, "error");
    } finally {
      if (isMountedRef.current) {
        setLogsLoading(false);
      }
    }
  }, [addToast, managedDockerNode, onFetchLogs]);

  const handleSave = useCallback(async () => {
    if (!node || isSaving) return;

    const trimmedName = name.trim();
    if (!trimmedName) {
      addToast(t("nodes.nameRequired", "Name is required"), "error");
      return;
    }

    if (node.type === "remote" && !url.trim()) {
      addToast(t("nodes.urlRequired", "URL is required for remote nodes"), "error");
      return;
    }

    if (!Number.isFinite(maxConcurrent) || maxConcurrent < 1) {
      addToast(t("nodes.concurrencyMin", "Concurrency must be at least 1"), "error");
      return;
    }

    /*
    FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
    The optional parameter keeps the API's shape at the form: a set value must be a positive
    integer, empty (null) clears it. The server validates the same rule; this check exists so the
    toast names the field before a round-trip.
    */
    if (
      maxPlanningConcurrency !== null
      && (!Number.isInteger(maxPlanningConcurrency) || maxPlanningConcurrency < 1)
    ) {
      addToast(t("nodes.planningCapInvalid", "Planning cap must be an integer >= 1 or empty (project default)"), "error");
      return;
    }

    setIsSaving(true);
    try {
      await onUpdate(node.id, {
        name: trimmedName,
        url: node.type === "remote" ? url.trim() || undefined : undefined,
        apiKey: node.type === "remote" ? apiKey || undefined : undefined,
        maxConcurrent,
        maxPlanningConcurrency,
      });
      addToast(t("nodes.updateSuccess", "Updated {{name}}", { name: trimmedName }), "success");
      setEditMode(false);
    } catch (error) {
      const message = error instanceof Error ? error.message : t("nodes.updateFailed", "Failed to update node");
      addToast(message, "error");
    } finally {
      setIsSaving(false);
    }
  }, [addToast, apiKey, isSaving, maxConcurrent, maxPlanningConcurrency, name, node, onUpdate, url]);

  /*
  FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
  The node-scoped work view loader. One fetch per modal open + an explicit Refresh button: the view
  answers "what is this node responsible for", and a stale answer is worse than a manual reload —
  the operator edits node rows and mappings in this same modal. Failure renders an error line and
  never breaks the rest of the modal (the parameters section above is prop-driven and stays live).
  */
  const refreshNodeWork = useCallback(() => {
    if (!node) return;
    let cancelled = false;
    setNodeWorkLoading(true);
    setNodeWorkError(null);
    fetchNodeWork(node.id)
      .then((view) => {
        if (!cancelled && isMountedRef.current) setNodeWork(view);
      })
      .catch((error: unknown) => {
        if (!cancelled && isMountedRef.current) {
          setNodeWorkError(error instanceof Error ? error.message : String(error));
          setNodeWork(null);
        }
      })
      .finally(() => {
        if (!cancelled && isMountedRef.current) setNodeWorkLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [node]);

  useEffect(() => {
    if (!isOpen || !node) {
      setNodeWork(null);
      setNodeWorkError(null);
      setNodeWorkLoading(false);
      return;
    }
    return refreshNodeWork();
  }, [isOpen, node, refreshNodeWork]);

  useEffect(() => {
    if (!node?.dockerConfig || !onFetchDockerConfigDiff || !isOpen) return;
    void onFetchDockerConfigDiff(node.id)
      .then((diff) => {
        if (!isMountedRef.current) return;
        setDockerConfigNeedsRecreate(diff.needsRecreate);
      })
      .catch(() => {
        if (!isMountedRef.current) return;
        setDockerConfigNeedsRecreate(false);
      });
  }, [isOpen, node, onFetchDockerConfigDiff]);

  const handleDockerConfigSave = useCallback(async () => {
    if (!node || !dockerConfigDraft || !onUpdateDockerConfig || dockerConfigSaving) return;
    setDockerConfigSaving(true);
    try {
      const result = await onUpdateDockerConfig(node.id, {
        image: dockerConfigDraft.image,
        volumeMounts: dockerConfigDraft.volumeMounts,
        environment: dockerConfigDraft.environment,
        resources: dockerConfigDraft.resources,
        host: dockerConfigDraft.host,
        extraClis: dockerConfigDraft.extraClis,
        persistence: dockerConfigDraft.persistence,
        containerName: dockerConfigDraft.containerName,
      });
      if (!isMountedRef.current) return;
      setDockerConfigDraft(result);
      addToast(t("nodes.dockerConfigSaveSuccess", "Docker config saved"), "success");
    } catch (error) {
      if (!isMountedRef.current) return;
      const message = error instanceof Error ? error.message : t("nodes.dockerConfigSaveFailed", "Failed to save Docker config");
      addToast(message, "error");
    } finally {
      if (isMountedRef.current) setDockerConfigSaving(false);
    }
  }, [addToast, dockerConfigDraft, dockerConfigSaving, node, onUpdateDockerConfig]);

  const handleCancelEdit = useCallback(() => {
    if (!node) return;
    setName(node.name);
    setUrl(node.url ?? "");
    setApiKey(node.apiKey ?? "");
    setMaxConcurrent(node.maxConcurrent);
    /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): cancel restores the persisted parameter too. */
    setMaxPlanningConcurrency(node.maxPlanningConcurrency ?? null);
    setEditMode(false);
  }, [node]);

  if (!isOpen || !node) return null;

  const effectiveDockerStatus = liveContainerStatus?.status ?? managedDockerNode?.status;
  const dockerStatusTone = getDockerStatusTone(effectiveDockerStatus);

  return (
    /* FNXC:ModalTouchGeometry 2026-07-26-13:15: Shared FloatingWindow owns this modal's touch drag, resize, clamping, and persistence while phone and short viewports retain their sheet behavior. */
    <FloatingWindow windowKey="node-detail" title={t("nodes.modalTitle", "Node Details")} ariaLabel={t("nodes.modalAriaLabel", "Node details for {{name}}", { name: node.name })} onClose={onClose} hideHeader dragHandleSelector=".modal-header" className="floating-window--node-detail" defaultSize={{ width: 720, height: 560 }} minSize={{ width: 360, height: 280 }} suspendGeometryPersistenceOnMobile suspendGeometryPersistenceOnShortViewport closeOnOutsidePointerDown>
      <div
        className="modal modal-lg node-detail-modal"
      >
        {/* FNXC:StandardizedViewLayout 2026-09-13-21:49: Shared dialog chrome; `.modal-header` stays for the drag handle selector. */}
        <ViewHeader
          className="modal-header"
          headingLevel={3}
          title={t("nodes.modalTitle", "Node Details")}
          onClose={onClose}
          closeButtonProps={{ "aria-label": t("nodes.closeModalAriaLabel", "Close node detail modal") }}
        />

        <div className="modal-body node-detail-modal__body">
          <section className="node-detail-modal__section">
            <div className="node-detail-modal__section-header">
              <h4>{t("nodes.sectionOverview", "Overview")}</h4>
              {!editMode && (
                <button className="btn btn-sm" onClick={() => setEditMode(true)}>
                  <Pencil size={14} />
                  {t("nodes.editButton", "Edit")}
                </button>
              )}
            </div>

            <div className="node-detail-modal__grid">
              <label className="node-detail-modal__field">
                <span>{t("nodes.fieldName", "Name")}</span>
                {editMode ? (
                  <input className="input" value={name} onChange={(event) => setName(event.target.value)} disabled={isSaving} />
                ) : (
                  <strong>{node.name}</strong>
                )}
              </label>

              <div className="node-detail-modal__field">
                <span>{t("nodes.fieldType", "Type")}</span>
                <strong>{node.type === "local" ? t("nodes.typeLocal", "Local") : t("nodes.typeRemote", "Remote")}</strong>
              </div>

              <div className="node-detail-modal__field">
                <span>{t("nodes.fieldStatus", "Status")}</span>
                <strong>{node.status}</strong>
              </div>

              <label className="node-detail-modal__field">
                <span>{t("nodes.fieldMaxConcurrent", "Max Concurrent")}</span>
                {editMode ? (
                  <input
                    className="input"
                    type="number"
                    min={1}
                    max={10}
                    value={maxConcurrent}
                    onChange={(event) => setMaxConcurrent(Number(event.target.value))}
                    disabled={isSaving}
                  />
                ) : (
                  <strong>{node.maxConcurrent}</strong>
                )}
              </label>

              {/*
              FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
              The per-node planning cap. Empty = "not configured here" — the engine's ladder then
              resolves the project setting and the shipped default, so the read-only view says what
              the gate will actually do instead of showing a bare dash.
              */}
              <label className="node-detail-modal__field">
                <span>{t("nodes.fieldMaxPlanningConcurrency", "Planning Cap (node)")}</span>
                {editMode ? (
                  <input
                    className="input"
                    type="number"
                    min={1}
                    value={maxPlanningConcurrency ?? ""}
                    onChange={(event) => {
                      const raw = event.target.value;
                      setMaxPlanningConcurrency(raw === "" ? null : Number(raw));
                    }}
                    placeholder={t("nodes.planningCapPlaceholder", "empty = project default")}
                    disabled={isSaving}
                  />
                ) : (
                  <strong>
                    {node.maxPlanningConcurrency ?? t("nodes.planningCapUnset", "not set (project default)")}
                  </strong>
                )}
              </label>

              {node.type === "remote" && (
                <>
                  <label className="node-detail-modal__field node-detail-modal__field--full">
                    <span>{t("nodes.fieldUrl", "URL")}</span>
                    {editMode ? (
                      <input className="input" value={url} onChange={(event) => setUrl(event.target.value)} disabled={isSaving} />
                    ) : (
                      <strong>{node.url ?? "—"}</strong>
                    )}
                  </label>

                  <label className="node-detail-modal__field node-detail-modal__field--full">
                    <span>{t("nodes.fieldApiKey", "API Key")}</span>
                    {editMode ? (
                      <input
                        className="input"
                        type="password"
                        value={apiKey}
                        onChange={(event) => setApiKey(event.target.value)}
                        placeholder={t("nodes.apiKeyPlaceholder", "Leave blank to keep unchanged")}
                        disabled={isSaving}
                      />
                    ) : (
                      <strong>{node.apiKey ? "••••••••" : t("nodes.apiKeyNotConfigured", "Not configured")}</strong>
                    )}
                  </label>
                </>
              )}

              <div className="node-detail-modal__field">
                <span>{t("nodes.fieldCreated", "Created")}</span>
                <strong>{formatTimestamp(node.createdAt)}</strong>
              </div>

              <div className="node-detail-modal__field">
                <span>{t("nodes.fieldUpdated", "Updated")}</span>
                <strong>{formatTimestamp(node.updatedAt)}</strong>
              </div>
            </div>

            {editMode && (
              <div className="node-detail-modal__edit-actions">
                <button className="btn btn-primary btn-sm" onClick={handleSave} disabled={isSaving}>
                  <Save size={14} />
                  {isSaving ? t("nodes.saving", "Saving...") : t("nodes.saveButton", "Save")}
                </button>
                <button className="btn btn-sm" onClick={handleCancelEdit} disabled={isSaving}>
                  <X size={14} />
                  {t("nodes.cancelButton", "Cancel")}
                </button>
              </div>
            )}
          </section>

          <section className="node-detail-modal__section">
            <h4>{node.type === "local" ? t("nodes.sectionProjects", "Projects") : t("nodes.sectionAssignedProjects", "Assigned Projects")} ({assignedProjects.length})</h4>
            {assignedProjects.length === 0 ? (
              <p className="node-detail-modal__empty">
                {node.type === "local"
                  ? t("nodes.noProjectsRunning", "No projects are running on this node.")
                  : t("nodes.noProjectsAssigned", "No projects are assigned to this node.")}
              </p>
            ) : (
              <ul className="node-detail-modal__project-list">
                {assignedProjects.map((project) => (
                  <li key={project.id} className="node-detail-modal__project-item">
                    <span>{project.name}</span>
                    <code>{project.id}</code>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/*
          FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
          The node-scoped work view: projects this node is RESPONSIBLE for and the tasks pinned to
          it. `role` names the leg (owner vs mapped) because "this node's work" is owned ∪ mapped:
          a stray path mapping makes a project visible here, and removing it is the operator's data
          decision — the view surfaces the leg instead of hiding it.
          */}
          <section className="node-detail-modal__section node-detail-modal__work">
            <div className="node-detail-modal__section-header">
              <h4>{t("nodes.sectionWork", "Node Work")}</h4>
              <button className="btn btn-sm" onClick={() => void refreshNodeWork()} disabled={nodeWorkLoading}>
                <RotateCcw size={14} />
                {nodeWorkLoading ? t("nodes.workLoading", "Loading...") : t("nodes.workRefresh", "Refresh")}
              </button>
            </div>
            {nodeWorkError && (
              <p className="node-detail-modal__empty">
                {t("nodes.workFailed", "Failed to load node work")}: {nodeWorkError}
              </p>
            )}
            {!nodeWorkError && nodeWorkLoading && !nodeWork && (
              <p className="node-detail-modal__empty">{t("nodes.workLoading", "Loading...")}</p>
            )}
            {nodeWork && nodeWork.projects.length === 0 && (
              <p className="node-detail-modal__empty">
                {t("nodes.noWork", "This node is not responsible for any project.")}
              </p>
            )}
            {nodeWork?.projects.map((project) => (
              <div key={project.id} className="node-detail-modal__work-project">
                <div className="node-detail-modal__work-project-header">
                  <strong>{project.name}</strong>
                  <span className="node-detail-modal__work-role" data-role={project.role}>
                    {project.role === "owner"
                      ? t("nodes.roleOwner", "owner")
                      : t("nodes.roleMapped", "mapped")}
                  </span>
                </div>
                <code className="node-detail-modal__work-path">{project.path}</code>
                {project.tasksError ? (
                  <p className="node-detail-modal__empty">
                    {t("nodes.tasksFailed", "Tasks unavailable for this project.")}
                  </p>
                ) : (
                  <>
                    {/*
                    FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
                    per-column counts over pinned ∪ executed ∪ planned — the DONE count is the one
                    the operator asked for and it renders even when the truncated list shows none.
                    */}
                    {project.columnCounts && Object.keys(project.columnCounts).length > 0 && (
                      <div className="node-detail-modal__work-counts">
                        {Object.entries(project.columnCounts).map(([columnName, count]) => (
                          <span key={columnName} className="node-detail-modal__work-count" data-column={columnName}>
                            {columnName}: {count}
                          </span>
                        ))}
                      </div>
                    )}
                    {project.tasks.length === 0 ? (
                      <p className="node-detail-modal__empty">
                        {t("nodes.noPinnedTasks", "No tasks for this node.")}
                      </p>
                    ) : (
                      <ul className="node-detail-modal__project-list">
                        {project.tasks.map((task) => (
                          <li key={task.id} className="node-detail-modal__project-item">
                            <span>{task.title}</span>
                            <code>
                              {task.id} · {task.column}{task.status ? ` · ${task.status}` : ""}
                            </code>
                          </li>
                        ))}
                      </ul>
                    )}
                  </>
                )}
                {project.tasksTruncated && (
                  <p className="node-detail-modal__empty">
                    {t("nodes.tasksTruncated", "Task list truncated at 200.")}
                  </p>
                )}
              </div>
            ))}
          </section>

          {/* FNXC:NodeRuntimePanel 2026-12-10-10:05: Node-local runtime, rendered only for remote nodes — the wildcard proxy refuses `type: "local"` ("Cannot proxy to local node"), so a local section would be a permanent error line. */}
          {node.type !== "local" && (
            <section className="node-detail-modal__section node-detail-modal__runtime">
              <div className="node-detail-modal__section-header">
                <h4>{t("nodes.sectionRuntime", "Node Runtime (live)")}</h4>
                <button
                  className="btn btn-sm"
                  onClick={() => {
                    void refreshNodeRuntime();
                  }}
                  disabled={runtimeLoading}
                  aria-label={t("nodes.runtimeRefresh", "Refresh node runtime")}
                >
                  <RotateCcw size={14} />
                  {t("nodes.runtimeRefreshLabel", "Refresh")}
                </button>
              </div>

              {runtimeError && (
                <p className="node-detail-modal__runtime-error" role="alert">
                  {runtimeError}
                </p>
              )}

              {!runtimeError && !runtimeMetrics && !runtimeAgents && runtimeLoading && (
                <p className="node-detail-modal__empty">{t("nodes.runtimeLoading", "Loading node runtime…")}</p>
              )}

              {runtimeMetrics && (
                <div className="node-detail-modal__grid">
                  <div className="node-detail-modal__field">
                    <span>{t("nodes.runtimeInFlight", "In-flight tasks")}</span>
                    <strong data-testid="node-runtime-inflight">{runtimeMetrics.inFlightTasks}</strong>
                  </div>
                  <div className="node-detail-modal__field">
                    <span>{t("nodes.runtimeActiveAgents", "Active agents")}</span>
                    <strong data-testid="node-runtime-active">{runtimeMetrics.activeAgents}</strong>
                  </div>
                  <div className="node-detail-modal__field">
                    <span>{t("nodes.runtimeLastActivity", "Last activity")}</span>
                    <strong>{formatTimestamp(runtimeMetrics.lastActivityAt)}</strong>
                  </div>
                  <div className="node-detail-modal__field">
                    <span>{t("nodes.runtimeMemory", "Memory")}</span>
                    <strong>{runtimeMetrics.memoryBytes != null ? formatBytes(runtimeMetrics.memoryBytes) : "—"}</strong>
                  </div>
                </div>
              )}

              {runtimeAgents && (
                <>
                  <h5 className="node-detail-modal__runtime-roster-title">
                    {t("nodes.runtimeRoster", "Agents on this node (shared roster)")}
                  </h5>
                  {runtimeRoster.length === 0 ? (
                    <p className="node-detail-modal__empty">
                      {t("nodes.runtimeNoActive", "No agents are running, paused, or errored on this node right now.")}
                    </p>
                  ) : (
                    <ul className="node-detail-modal__project-list">
                      {runtimeRoster.map((agent) => (
                        <li key={agent.id} className="node-detail-modal__project-item">
                          <span>
                            {agent.name}
                            {" · "}
                            {agent.roles.length > 0 ? agent.roles.join(", ") : agent.role}
                            {" · "}
                            <strong data-testid={`node-runtime-state-${agent.id}`}>{agent.state}</strong>
                            {agent.taskId && (
                              <>
                                {" · "}
                                <code>{agent.taskId}</code>
                              </>
                            )}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              )}
            </section>
          )}

          <section className="node-detail-modal__section">
            <h4>{t("nodes.sectionHealth", "Health")}</h4>
            <div className="node-detail-modal__health-row">
              <span>{t("nodes.healthStatus", "Status:")} <strong>{node.status}</strong></span>
              <span>{t("nodes.healthLastCheck", "Last check:")} <strong>{formatTimestamp(node.updatedAt)}</strong></span>
            </div>
          </section>

          {dockerConfigDraft && (
            <section className="node-detail-modal__section node-detail-modal__docker-config">
              <button
                className="btn btn-sm node-detail-modal__docker-toggle"
                onClick={() => setDockerConfigExpanded((prev) => !prev)}
                aria-expanded={dockerConfigExpanded}
              >
                <ChevronDown size={14} className={dockerConfigExpanded ? "node-detail-modal__docker-toggle-icon--expanded" : ""} />
                {t("nodes.dockerConfiguration", "Docker Configuration")}
              </button>

              {dockerConfigExpanded && (
                <div className="node-detail-modal__docker-config-content">
                  <div className="node-detail-modal__grid">
                    <label className="node-detail-modal__field node-detail-modal__field--full">
                      <span>{t("nodes.dockerFieldImage", "Image")}</span>
                      <input className="input" value={dockerConfigDraft.image} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, image: event.target.value })} />
                    </label>
                  </div>

                  <details>
                    <summary>{t("nodes.dockerVolumeMounts", "Volume Mounts")}</summary>
                    <div className="node-detail-modal__docker-list">
                      {dockerConfigDraft.volumeMounts.map((mount: DockerNodeConfigInfo["volumeMounts"][number], index: number) => (
                        <div key={`${mount.hostPath}-${mount.containerPath}-${index}`} className="node-detail-modal__docker-row">
                          <input className="input" value={mount.hostPath} placeholder={t("nodes.dockerHostPath", "Host path")} onChange={(event) => {
                            const next = [...dockerConfigDraft.volumeMounts];
                            next[index] = { ...next[index], hostPath: event.target.value };
                            setDockerConfigDraft({ ...dockerConfigDraft, volumeMounts: next });
                          }} />
                          <input className="input" value={mount.containerPath} placeholder={t("nodes.dockerContainerPath", "Container path")} onChange={(event) => {
                            const next = [...dockerConfigDraft.volumeMounts];
                            next[index] = { ...next[index], containerPath: event.target.value };
                            setDockerConfigDraft({ ...dockerConfigDraft, volumeMounts: next });
                          }} />
                          <select className="input" value={mount.mode ?? "rw"} onChange={(event) => {
                            const next = [...dockerConfigDraft.volumeMounts];
                            next[index] = { ...next[index], mode: event.target.value as "rw" | "ro" };
                            setDockerConfigDraft({ ...dockerConfigDraft, volumeMounts: next });
                          }}>
                            <option value="rw">{DOCKER_MOUNT_LABELS.readWrite}</option>
                            <option value="ro">{DOCKER_MOUNT_LABELS.readOnly}</option>
                          </select>
                          <select className="input" value={mount.type ?? "volume"} onChange={(event) => {
                            const next = [...dockerConfigDraft.volumeMounts];
                            next[index] = { ...next[index], type: event.target.value as "volume" | "bind" };
                            setDockerConfigDraft({ ...dockerConfigDraft, volumeMounts: next });
                          }}>
                            <option value="volume">{DOCKER_MOUNT_LABELS.volume}</option>
                            <option value="bind">{DOCKER_MOUNT_LABELS.bind}</option>
                          </select>
                          <button className="btn btn-sm" onClick={() => setDockerConfigDraft({ ...dockerConfigDraft, volumeMounts: dockerConfigDraft.volumeMounts.filter((_, i: number) => i !== index) })}>{t("nodes.removeButton", "Remove")}</button>
                        </div>
                      ))}
                      <button className="btn btn-sm" onClick={() => setDockerConfigDraft({ ...dockerConfigDraft, volumeMounts: [...dockerConfigDraft.volumeMounts, { hostPath: "", containerPath: "", mode: "rw", type: "volume" }] })}>{t("nodes.addMountButton", "Add Mount")}</button>
                    </div>
                  </details>

                  <details>
                    <summary>{t("nodes.dockerEnvVars", "Environment Variables")}</summary>
                    <div className="node-detail-modal__docker-list">
                      {Object.entries(dockerConfigDraft.environment as Record<string, string>).map(([key, value]: [string, string]) => {
                        const masked = SENSITIVE_ENV_KEY_PATTERN.test(key) && !dockerEnvReveal[key];
                        return (
                          <div key={key} className="node-detail-modal__docker-row">
                            <input className="input" value={key} onChange={(event) => {
                              const next = { ...dockerConfigDraft.environment };
                              delete next[key];
                              next[event.target.value] = value;
                              setDockerConfigDraft({ ...dockerConfigDraft, environment: next });
                            }} />
                            <input className="input" value={masked ? "***" : String(value)} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, environment: { ...dockerConfigDraft.environment, [key]: event.target.value } })} />
                            <button className="btn btn-sm" onClick={() => setDockerEnvReveal((prev) => ({ ...prev, [key]: !prev[key] }))}>
                              {dockerEnvReveal[key] ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                            <button className="btn btn-sm" onClick={() => {
                              const next = { ...dockerConfigDraft.environment };
                              delete next[key];
                              setDockerConfigDraft({ ...dockerConfigDraft, environment: next });
                            }}>{t("nodes.removeButton", "Remove")}</button>
                          </div>
                        );
                      })}
                      <button className="btn btn-sm" onClick={() => {
                        const nextKey = `NEW_VAR_${Object.keys(dockerConfigDraft.environment).length + 1}`;
                        setDockerConfigDraft({ ...dockerConfigDraft, environment: { ...dockerConfigDraft.environment, [nextKey]: "" } });
                      }}>{t("nodes.addVariableButton", "Add Variable")}</button>
                    </div>
                  </details>

                  <details>
                    <summary>{t("nodes.dockerResources", "Resources")}</summary>
                    <div className="node-detail-modal__docker-stack">
                      <input className="input" type="number" placeholder={t("nodes.dockerMemoryBytes", "Memory bytes (2 GB = 2147483648)")} value={dockerConfigDraft.resources?.memoryBytes ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, resources: { ...dockerConfigDraft.resources, memoryBytes: event.target.value ? Number(event.target.value) : undefined } })} />
                      <input className="input" type="number" placeholder={t("nodes.dockerCpuCount", "CPU count")} value={dockerConfigDraft.resources?.cpuCount ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, resources: { ...dockerConfigDraft.resources, cpuCount: event.target.value ? Number(event.target.value) : undefined } })} />
                      <input className="input" type="number" placeholder={t("nodes.dockerPidsLimit", "PIDs limit")} value={dockerConfigDraft.resources?.pidsLimit ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, resources: { ...dockerConfigDraft.resources, pidsLimit: event.target.value ? Number(event.target.value) : undefined } })} />
                    </div>
                  </details>

                  <details>
                    <summary>{t("nodes.dockerHostConfig", "Host Config")}</summary>
                    <div className="node-detail-modal__docker-stack">
                      <input className="input" placeholder={t("nodes.dockerContextName", "Context name")} value={dockerConfigDraft.host?.contextName ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, host: { ...dockerConfigDraft.host, contextName: event.target.value } })} />
                      <input className="input" placeholder={t("nodes.dockerHostUrl", "Docker host URL")} value={dockerConfigDraft.host?.dockerHost ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, host: { ...dockerConfigDraft.host, dockerHost: event.target.value } })} />
                      <input className="input" placeholder={t("nodes.dockerTlsCaCert", "TLS CA cert path")} value={dockerConfigDraft.host?.tlsCaCert ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, host: { ...dockerConfigDraft.host, tlsCaCert: event.target.value } })} />
                      <input className="input" placeholder={t("nodes.dockerTlsCert", "TLS cert path")} value={dockerConfigDraft.host?.tlsCert ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, host: { ...dockerConfigDraft.host, tlsCert: event.target.value } })} />
                      <input className="input" placeholder={t("nodes.dockerTlsKey", "TLS key path")} value={dockerConfigDraft.host?.tlsKey ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, host: { ...dockerConfigDraft.host, tlsKey: event.target.value } })} />
                      <label className="node-detail-modal__checkbox"><input type="checkbox" checked={dockerConfigDraft.host?.tlsVerify ?? true} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, host: { ...dockerConfigDraft.host, tlsVerify: event.target.checked } })} />{t("nodes.dockerTlsVerify", "TLS verify")}</label>
                    </div>
                  </details>

                  <details>
                    <summary>{t("nodes.dockerExtraClis", "Extra CLIs")}</summary>
                    <div className="node-detail-modal__docker-list">
                      {(dockerConfigDraft.extraClis ?? []).map((cli: string, index: number) => (
                        <div key={`${cli}-${index}`} className="node-detail-modal__docker-row">
                          <input className="input" value={cli} onChange={(event) => {
                            const next = [...(dockerConfigDraft.extraClis ?? [])];
                            next[index] = event.target.value;
                            setDockerConfigDraft({ ...dockerConfigDraft, extraClis: next });
                          }} />
                          <button className="btn btn-sm" onClick={() => setDockerConfigDraft({ ...dockerConfigDraft, extraClis: (dockerConfigDraft.extraClis ?? []).filter((_, i: number) => i !== index) })}>{t("nodes.removeButton", "Remove")}</button>
                        </div>
                      ))}
                      <button className="btn btn-sm" onClick={() => setDockerConfigDraft({ ...dockerConfigDraft, extraClis: [...(dockerConfigDraft.extraClis ?? []), ""] })}>{t("nodes.addCliButton", "Add CLI")}</button>
                    </div>
                  </details>

                  <details>
                    <summary>{t("nodes.dockerPersistence", "Persistence")}</summary>
                    <div className="node-detail-modal__docker-stack">
                      <input className="input" placeholder={t("nodes.dockerVolumeName", "Volume name")} value={dockerConfigDraft.persistence?.volumeName ?? ""} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, persistence: { ...dockerConfigDraft.persistence, volumeName: event.target.value } })} />
                      <label className="node-detail-modal__checkbox"><input type="checkbox" checked={dockerConfigDraft.persistence?.retainOnDelete ?? false} onChange={(event) => setDockerConfigDraft({ ...dockerConfigDraft, persistence: { ...dockerConfigDraft.persistence, retainOnDelete: event.target.checked } })} />{t("nodes.dockerRetainOnDelete", "Retain on delete")}</label>
                    </div>
                  </details>

                  <div className="node-detail-modal__docker-meta">
                    <span>{t("nodes.dockerConfigMeta", "Config v{{version}} • Updated {{updated}}", { version: dockerConfigDraft.configVersion, updated: formatRelativeTime(dockerConfigDraft.lastUpdated ?? node.updatedAt) })}</span>
                    {dockerConfigNeedsRecreate && <span className="node-detail-modal__docker-recreate">{t("nodes.dockerNeedsRecreate", "Needs Recreate")}</span>}
                  </div>

                  <button className="btn btn-primary btn-sm" onClick={() => void handleDockerConfigSave()} disabled={dockerConfigSaving}>
                    <Save size={14} />
                    {dockerConfigSaving ? t("nodes.saving", "Saving...") : t("nodes.saveDockerConfig", "Save Docker Config")}
                  </button>
                </div>
              )}
            </section>
          )}

          {managedDockerNode && (
            <section className="node-detail-modal__section docker-management">
              <h4>{t("nodes.sectionDockerManagement", "Docker Management")}</h4>

              <div className="docker-management__status-card">
                <div className="docker-management__status-row">
                  <span className={`docker-management__status-dot docker-management__status-dot--${dockerStatusTone}`} aria-hidden />
                  <strong>{effectiveDockerStatus ? getDockerStatusLabel(effectiveDockerStatus) : t("nodes.dockerStatusUnknown", "Unknown")}</strong>
                  {(effectiveDockerStatus === "creating" || effectiveDockerStatus === "recreating" || effectiveDockerStatus === "restarting") && (
                    <RotateCcw size={14} className="spin" aria-hidden />
                  )}
                </div>
                <div className="docker-management__status-meta">
                  {effectiveDockerStatus === "running" && <span>{t("nodes.dockerUptime", "Uptime:")} {formatDockerUptime(liveContainerStatus?.startedAt)}</span>}
                  {effectiveDockerStatus !== "running" && liveContainerStatus?.exitCode !== undefined && (
                    <span>{t("nodes.dockerExitCode", "Exit code:")} {liveContainerStatus.exitCode}</span>
                  )}
                  {(liveContainerStatus?.error || managedDockerNode.errorMessage) && (
                    <span>{liveContainerStatus?.error ?? managedDockerNode.errorMessage}</span>
                  )}
                </div>
                <button className="btn btn-sm" onClick={() => void handleRefreshContainerStatus()} disabled={!onFetchContainerStatus || isRefreshingContainerStatus}>
                  {isRefreshingContainerStatus ? t("nodes.refreshing", "Refreshing...") : t("nodes.refreshStatus", "Refresh Status")}
                </button>
              </div>

              <div className="node-detail-modal__grid docker-management__info-grid">
                <div className="node-detail-modal__field"><span>{t("nodes.dockerFieldImage", "Image")}</span><strong><code>{managedDockerNode.imageName}:{managedDockerNode.imageTag}</code></strong></div>
                <div className="node-detail-modal__field"><span>{t("nodes.dockerContainerId", "Container ID")}</span><strong><code>{managedDockerNode.containerId ? managedDockerNode.containerId.slice(0, 12) : "—"}</code></strong></div>
                {/* FNXC:Nodes 2026-07-01-00:00: `nodes.dockerHost` is a nested object (local/remote); read the `nodes.dockerHostLabel` leaf so i18next returns a string instead of crashing (issue #1863 bug class). */}
                <div className="node-detail-modal__field"><span>{t("nodes.dockerHostLabel", "Host")}</span><strong>{dockerHost}</strong></div>
                <div className="node-detail-modal__field"><span>{t("nodes.dockerPersistentStorage", "Persistent Storage")}</span><strong>{managedDockerNode.persistentStorage ? t("nodes.yes", "Yes") : t("nodes.no", "No")}</strong></div>
                <div className="node-detail-modal__field"><span>{t("nodes.dockerPort", "Port")}</span><strong>{parsePortFromReachableUrl(managedDockerNode.reachableUrl)}</strong></div>
                <div className="node-detail-modal__field"><span>{t("nodes.dockerResourceSizing", "Resource Sizing")}</span><strong>{dockerResourceSizing}</strong></div>
              </div>

              <div className="docker-management__actions">
                <button className="btn btn-sm" disabled title={t("nodes.availableSoon", "Available after FN-3113")}><Play size={14} />{t("nodes.startButton", "Start")}</button>
                <button className="btn btn-sm" disabled title={t("nodes.availableSoon", "Available after FN-3113")}><Square size={14} />{t("nodes.stopButton", "Stop")}</button>
                <button className="btn btn-sm" disabled title={t("nodes.availableSoon", "Available after FN-3113")}><RotateCcw size={14} />{t("nodes.restartButton", "Restart")}</button>
                <button className="btn btn-sm" onClick={() => void handleFetchLogs()} disabled={!onFetchLogs}><FileText size={14} />{t("nodes.viewLogsButton", "View Logs")}</button>
              </div>

              {logsOpen && (
                <div className="docker-management__log-viewer">
                  <div className="docker-management__log-viewer-header">
                    <strong>{t("nodes.containerLogs", "Container Logs")}</strong>
                    <button className="btn-icon" onClick={() => setLogsOpen(false)} aria-label={t("nodes.closeLogsAriaLabel", "Close logs")}><X size={14} /></button>
                  </div>
                  {logsLoading ? (
                    <p>{t("nodes.fetchingLogs", "Fetching logs...")}</p>
                  ) : (
                    <pre>{logs.trim() || t("nodes.noLogsAvailable", "No logs available")}</pre>
                  )}
                </div>
              )}

              <details>
                <summary>{t("nodes.dockerEnvVars", "Environment Variables")}</summary>
                <dl className="docker-management__env-list">
                  {Object.entries(managedDockerNode.envVars).map(([key, value]) => (
                    <div key={key}>
                      <dt>{key}</dt>
                      <dd>{maskEnvValue(key, value)}</dd>
                    </div>
                  ))}
                </dl>
              </details>

              <details>
                <summary>{t("nodes.dockerVolumeMounts", "Volume Mounts")}</summary>
                <ul className="docker-management__mounts-list">
                  {managedDockerNode.volumeMounts.map((mount) => (
                    <li key={`${mount.hostPath}:${mount.containerPath}`}>
                      <span>{mount.hostPath} → {mount.containerPath}</span>
                      {mount.readOnly && <span className="node-card__type-badge">{t("nodes.readOnly", "Read-only")}</span>}
                    </li>
                  ))}
                </ul>
              </details>
            </section>
          )}

          {node.type === "remote" && (
            <section className="node-detail-modal__section">
              <h4>{t("nodes.sectionSettingsSync", "Settings Sync")}</h4>

              {syncStatus && (
                <div className="node-detail-modal__sync-status">
                  <span
                    className={`node-detail-modal__sync-dot ${getSyncStateDotClass(syncStatus.syncState)}`}
                    aria-hidden
                  />
                  <span>
                    {t("nodes.syncLastSync", "Last sync:")} <strong>{syncStatus.lastSyncAt ? formatRelativeTime(syncStatus.lastSyncAt) : t("nodes.syncNeverSynced", "Never synced")}</strong>
                  </span>
                  {syncStatus.diffCount > 0 && (
                    <span className="node-detail-modal__sync-diff">
                      {t("nodes.syncDifferences", "Differences:")} <strong>{syncStatus.diffCount}</strong>
                    </span>
                  )}
                </div>
              )}

              <div className="node-detail-modal__sync-actions">
                <button className="btn btn-sm" onClick={handlePushSettings} disabled={isPushing || !onPushSettings}>
                  <Upload size={14} />
                  {isPushing ? t("nodes.pushing", "Pushing...") : t("nodes.pushSettings", "Push Settings")}
                </button>

                <button className="btn btn-sm" onClick={handlePullSettings} disabled={isPulling || !onPullSettings}>
                  <Download size={14} />
                  {isPulling ? t("nodes.pulling", "Pulling...") : t("nodes.pullSettings", "Pull Settings")}
                </button>

                <button className="btn btn-sm" onClick={handleSyncAuth} disabled={isSyncingAuth || !onSyncAuth}>
                  <Shield size={14} />
                  {isSyncingAuth ? t("nodes.syncing", "Syncing...") : t("nodes.syncAuth", "Sync Auth")}
                </button>
              </div>

              {syncError && (
                <div className="node-detail-modal__sync-error">
                  <span>{syncError}</span>
                  <button className="node-detail-modal__sync-error-dismiss" onClick={handleDismissSyncError} aria-label={t("nodes.dismissError", "Dismiss error")}>
                    <X size={14} />
                  </button>
                </div>
              )}
            </section>
          )}

          {node.type === "remote" && (
            <section className="node-detail-modal__section">
              <h4>{t("nodes.sectionSyncHistory", "Sync History")}</h4>
              <SettingsSyncLog nodeId={node.id} entries={syncHistory} singleNode={true} />
            </section>
          )}
        </div>

        <div className="modal-actions node-detail-modal__actions">
          <button className="btn btn-sm" onClick={handleHealthCheck}>
            <Activity size={14} />
            {t("nodes.healthCheckButton", "Health Check")}
          </button>
          <button className="btn btn-sm" onClick={onClose}>{t("nodes.closeButton", "Close")}</button>
        </div>
      </div>

      {node.type === "remote" && (
        <SettingsSyncConflictModal
          isOpen={showConflictModal}
          onClose={() => setShowConflictModal(false)}
          onResolve={onResolveConflicts ?? (async () => {})}
          conflicts={conflicts}
          localNodeName={t("nodes.localNodeName", "Local")}
          remoteNodeName={node.name}
          addToast={addToast}
        />
      )}
    </FloatingWindow>
  );
}
