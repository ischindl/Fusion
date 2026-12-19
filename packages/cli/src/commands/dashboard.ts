import type { AddressInfo } from "node:net";
import { join, resolve as pathResolve } from "node:path";
import { execFile as execFileCb, spawn, type ChildProcess } from "node:child_process";
import { promisify } from "node:util";
import { stat, readdir, readFile as fsReadFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { launchUrl, secretForDisplay } from "./startup-secret.js";
import {
  type TaskStore,
  AutomationStore,
  CentralCore,
  AgentStore,
  PluginLoader,
  getTaskMergeBlocker,
  getEnabledPiExtensionPaths,
  DaemonTokenManager,
  GlobalSettingsStore,
  resolveGlobalDir,
  isWorkspaceTask,
  resolveColumnFlags,
  resolveDefaultWorkflowIr,
  parseWorkflowIr,
  MissionStore,
  type WorkflowIrColumn,
  type TraitFlags,
  createTaskStoreForBackend,
  buildConsumerId,
  FUSION_RESTART_EXIT_CODE,
  FUSION_NON_RETRYABLE_EXIT_CODE,
  /*
  FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
  The planned-recycle exit code and the re-attach env marker. The supervisor parent signals the child
  (SIGUSR2), the child exits with the recycle code through its guarded shutdown, and the loop records
  cause "recycle" (never a crash, never a budget consumer) and respawns with the marker so the child's
  engine skips the full batch-1 startup recovery sweep on the re-attach.
  */
  FUSION_RECYCLE_EXIT_CODE,
  FUSION_RECYCLE_RESTART_ENV,
  type DashboardRecycleSettings,
  isPostgresUniqueError,
  ProjectPartitionRekeyError,
  resolveTaskLifecycleColumns,
  DEFAULT_PROJECT_SETTINGS,
  resolveEffectiveConcurrency,
  resolveWorktreeCapacityLimit,
  hydrateGrokApiKeyFromUserSettings,
  projectPiXaiModelsToGrokCli,
  reportBuildProvenance,
  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  A startup refusal that happens while a store is already open records itself through the bounded core seam
  (the same one RUFU-462's boot-time heap-ceiling row uses), so telemetry can never alter or delay the boot
  it is reporting — and so the CLI never hand-rolls an unbounded `store.recordRunAuditEvent` call.
  */
  emitBoundedRunAudit,
  /*
  FNXC:BoundedShutdown 2026-12-13-03:20 (RUFU-928):
  The supervisor is the AUTHORITATIVE ceiling: an in-process timer cannot fire on a starved event loop, so
  the SIGTERM-to-SIGKILL escalation and the journal read that names the last recorded step live HERE, in the
  surviving parent, not in the child being killed. The budget pair resolves from the same knobs the child
  reads, so child ceiling and supervisor grace can never disagree.
  */
  resolveShutdownBudget,
  createShutdownJournal,
  readShutdownJournalTail,
  /*
  FNXC:VitestKillScopeAttribution 2026-12-04-01:07 (RUFU-1136):
  The TUI performs vitest kills but owns no store, so the host that opened the store records the
  degraded-attribution row on its behalf — the same shape as `onResolveWorktreesDir` above. The seam
  is the bounded FN-9177 one inside core and never rejects, so awaiting it here cannot fail a kill.
  */
  recordVitestKillAttribution,
  type VitestAttributionAuditRecord,
  type WorkflowIr,
  /*
  FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
  The durable child-exit record the supervisor parent writes at every recordable child death. The parent
  holds no TaskStore, so it writes ONE pending record file per death into the named project directory
  handoff; the next dashboard child boot drains the directory, emits the `dashboard:child-exit` audit row,
  and raises the one-shot mailbox notice for the first death of each crash episode.
  */
  buildDashboardChildExitRecord,
  readChildSelfSampleFile,
  readHostMemoryProbe,
  resolveChildHeapSample,
  writePendingChildExitRecord,
} from "@fusion/core";

export function mapTuiConcurrencySettings(settings: Record<string, unknown> | null | undefined): { maxConcurrent: number; maxWorktrees: number } {
  const capacity = resolveEffectiveConcurrency(settings);
  return {
    maxConcurrent: capacity.maxConcurrent,
    // FNXC:CapacityModel 2026-08-21-16:18: TUI settings display the configured worktree value even when its admission gate is off.
    maxWorktrees: resolveWorktreeCapacityLimit({ ...(settings ?? {}), worktreeLimitEnabled: true })!,
  };
}

/*
FNXC:WorkflowLifecycleColumns 2026-08-02-08:50 (fleet: CLI dashboard/serve stats):
"ACTIVE" IS THE BOARD'S WIP AND REVIEW LANES, counted once for a whole task list.

The same aggregation appears FOUR times in this file (the TUI stats refresh, the serve summary, the status
line and the agent-stats pass), each comparing the default lineage's two ids. On a renamed board every one of
them reported `active=0` while the board was plainly busy — and this number is the operator's first read of a
new project, so it is the surface most likely to be believed.

ONE resolution per WORKFLOW, not per task: the shared IR cache means a 500-card board costs one read per
distinct workflow. Extracted rather than inlined four times, because four copies of a lifecycle decision is
how copies drift — these four were identical by accident, not by construction.
*/
export async function countActiveTasks(
  store: unknown,
  tasks: Array<{ id: string; column: string }>,
): Promise<number> {
  const irCache = new Map<string, WorkflowIr>();
  let active = 0;
  for (const task of tasks) {
    const lifecycle = await resolveTaskLifecycleColumns(store as never, task.id, irCache);
    if (task.column === (lifecycle?.wip ?? "in-progress") || task.column === (lifecycle?.review ?? "in-review")) {
      active += 1;
    }
  }
  return active;
}
import {
  createServer,
  refreshAllCustomProviderModels,
  AttachTicketStore,
  CliInputAttributionLog,
  CliConfirmAdvanceRegistry,
  CliRelaunchRegistry,
  GitHubClient,
  createDashboardMissionForgeReader,
  resolveGitLabClient,
  createSkillsAdapter,
  getCliPackageVersion,
  isUnresolvedCliPackageVersion,
  getProjectSettingsPath,
  loadTlsCredentialsFromEnv,
  registerGithubTrackingHook,
  stopAllDevServers,
  type RuntimeLogger,
  // RUFU-462: the boot banner and the supervisor lines report the ceiling through the SAME resolver the
  // server publishes on /api/health, so a terminal line and a health payload cannot disagree about it.
  getBootHeapCeiling,
  MAX_OLD_SPACE_FLAG,
  formatHeapCeilingLine,
  formatHeapCeilingCompact,
  describeHeapCeilingRespawnCarry,
} from "@fusion/dashboard";
import {
  runAiMerge,
  landWorkspaceTask,
  withWorkspaceMergeDispatchLease,
  MissionAutopilot,
  MissionExecutionLoop,
  LandedValidationEvidenceProvider,
  HeartbeatTriggerScheduler,
  ProjectEngineManager,
  warmUpProjectEngine,
  PeerExchangeService,
  HybridExecutor,
  shouldUseHybridExecutor,
  setHostExtensionPaths,
  createFusionAuthStorage,
  createFusionModelRegistry,
  refreshFusionModelRegistry,
  setLocalDashboardPort,
  startCloudLinkPresence,
  stopCloudLinkPresence,
  reconcileUnownedStaleMergeStamp,
  installEnginePlatformTargetResolver,
} from "@fusion/engine";
import { setHostTaskStore, clearHostTaskStores } from "../extension.js";
import {
  wireShutdownCeiling,
  shutdownCensusProbes,
  describeActiveHandleCensus,
  type ShutdownCeilingWiring,
} from "../lib/shutdown-ceiling.js";
import type { ShutdownCeilingReason } from "@fusion/core";
import { DefaultPackageManager, SettingsManager, discoverAndLoadExtensions, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import {
  getMergeStrategy,
  getTaskBranchName,
  processPullRequestMergeTask,
  createGroupPrCallback,
  syncGroupPrCallback,
  createPrNodeGithubOps,
  createPrReconcileGithubOps,
} from "./task-lifecycle.js";
import { promptForPort } from "./port-prompt.js";
/*
FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
Port intent and holder resolution live in their own modules so every launch surface answers "was this
port promised?" and "who owns it?" the same way. See port-request.ts for the verdict table.
*/
import {
  assertExplicitPortFree,
  assertInspectorPortHealthy,
  ExplicitPortInUseError,
  InspectorPortUnavailableError,
  isExplicitFixedPort,
  parsePortIntent,
  resolvePortBindingPolicy,
  withPromptedPort,
  type AssertInspectorHealthyDeps,
  type AssertPortFreeDeps,
  type PortIntent,
} from "./port-request.js";
import { formatPortConflictMessage, resolvePortHolder } from "./port-holder.js";
import { startMigrationHoldingServer } from "./migration-holding-server.js";
import { ensureCwdProjectRegistered } from "./ensure-project-registered.js";
import { createReadOnlyProviderSettingsView } from "./provider-settings.js";
import { wrapAuthStorageWithApiKeyProviders } from "./provider-auth.js";
import { getPackageManagerAgentDir } from "./auth-paths.js";
import { createProjectScopedPackageManagerFactory } from "./skills-package-manager.js";
import { resolveHostRuntimeProjectPath } from "../project-context.js";
import {
  ensureClaudeSkillsForAllProjectsOnStartup,
  maybeInstallClaudeSkillForNewProject,
} from "./claude-skills-runner.js";
import {
  getCachedClaudeCliResolution,
  resolveClaudeCliExtensionPaths,
  setCachedClaudeCliResolution,
} from "./claude-cli-extension.js";
import {
  getCachedDroidCliResolution,
  resolveDroidCliExtensionPaths,
  setCachedDroidCliResolution,
} from "./droid-cli-extension.js";
import {
  getCachedLlamaCppResolution,
  resolveLlamaCppExtensionPaths,
  setCachedLlamaCppResolution,
} from "./llama-cpp-extension.js";
import { getCachedUpdateStatus, isUpdateCheckEnabled } from "../update-cache.js";
import { resolveSelfExtension } from "./self-extension.js";
import { ensureBundledCursorRuntimePluginInstalled, ensureBundledDependencyGraphPluginInstalled, ensureBundledGrokRuntimePluginInstalled, ensureBundledPluginInstalled, isBundledPluginId } from "../plugins/bundled-plugin-install.js";
import { registerCustomProviders, reregisterCustomProviders } from "./custom-provider-registry.js";
import { handleOpencodeGoApiKeySaved, syncStartupModels } from "./startup-model-sync.js";
import { DashboardTUI, DashboardLogSink, isTTYAvailable, type SystemInfo, type GitStatus, type GitCommit, type GitCommitDetail, type GitBranch, type GitWorktree, type FileEntry, type FileReadResult, type TaskStep as TUITaskStep, type TaskLogEntry as TUITaskLogEntry, type TaskDetailData, type TaskEvent } from "./dashboard-tui/index.js";
import { DASHBOARD_STARTUP_STATUS, runTuiStartupPrelude } from "./dashboard-startup-chain.js";
import { boundedPhaseTime, phaseTime, StartupPhaseTimeoutError } from "../startup-phase.js";
import {
  DEV_SERVER_LISTENING_MESSAGE,
  DEV_TUNNEL_READY_MESSAGE,
  DEV_SOURCE_RESTART_ARMED_MESSAGE,
  registerDevSourceRestart,
} from "./dev-source-restart.js";

// Re-export for backward compatibility with tests
export { promptForPort };


let processDiagnosticsRegistered = false;
let diagnosticIntervalHandle: ReturnType<typeof setInterval> | null = null;
const DIAGNOSTIC_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
let diagnosticStartTime = 0;
let diagnosticDbHealthCheck: (() => boolean) | null = null;
let diagnosticStoreListenerCheck: (() => Record<string, number>) | null = null;

const STREAM_LOG_FLUSH_IDLE_MS = 100;

/**
 * Wall-clock budget for `discoverAndLoadExtensions`.
 *
 * FNXC:FasterStartup 2026-09-06-05:22:
 * Sized to be unreachable by a healthy boot (the phase normally finishes in
 * seconds) while still capping the pathological one measured at 399,809ms. The
 * env override exists because the ceiling is a heuristic about someone else's
 * disk and extension set, not an invariant, and an operator with a genuinely slow
 * extension set must be able to raise it without a code change.
 */
const EXTENSION_DISCOVERY_TIMEOUT_MS = (() => {
  const raw = Number(process.env.FUSION_EXTENSION_DISCOVERY_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 120_000;
})();

function formatRuntimeContext(context: Record<string, unknown> | undefined): string {
  if (context === undefined) {
    return "";
  }

  try {
    return ` ${JSON.stringify(context)}`;
  } catch {
    return ` ${String(context)}`;
  }
}

function createDashboardRuntimeLogger(logSink: DashboardLogSink, scope: string): RuntimeLogger {
  return {
    scope,
    info(message, context) {
      logSink.log(`${message}${formatRuntimeContext(context)}`, scope);
    },
    warn(message, context) {
      logSink.warn(`${message}${formatRuntimeContext(context)}`, scope);
    },
    error(message, context) {
      logSink.error(`${message}${formatRuntimeContext(context)}`, scope);
    },
    child(childScope) {
      return createDashboardRuntimeLogger(logSink, `${scope}:${childScope}`);
    },
  };
}

type StartupUpdateStatus = {
  updateAvailable: true;
  latestVersion: string;
  currentVersion: string;
  channel?: "stable" | "beta";
};

async function resolveCachedStartupUpdateStatus(importMetaUrl: string): Promise<StartupUpdateStatus | null> {
  try {
    const updateCheckEnabled = await Promise.race<boolean>([
      isUpdateCheckEnabled(),
      new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), 3_000);
      }),
    ]);

    if (!updateCheckEnabled) {
      return null;
    }

    const currentVersion = getCliPackageVersion(importMetaUrl);
    const cachedUpdate = getCachedUpdateStatus(currentVersion);
    if (!cachedUpdate?.updateAvailable) {
      return null;
    }

    return {
      updateAvailable: true,
      currentVersion: cachedUpdate.currentVersion,
      latestVersion: cachedUpdate.latestVersion,
      channel: cachedUpdate.channel,
    };
  } catch {
    return null;
  }
}

function formatUpdateMessage(updateStatus: StartupUpdateStatus | null): string | null {
  if (!updateStatus) {
    return null;
  }

  // FNXC:UpdateChannels 2026-07-19-13:05: label beta-channel offers so an
  // operator can tell a prerelease notice from a stable one at a glance.
  const channelLabel = updateStatus.channel === "beta" ? " [beta channel]" : "";
  return `⬆ Update available: v${updateStatus.latestVersion}${channelLabel} (current: v${updateStatus.currentVersion}). Run \`fn update\` for an installed CLI, or pull the source checkout.`;
}

export class StreamedLogBuffer {
  private pending = "";
  private flushTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly emitLine: (line: string) => void,
    private readonly flushIdleMs: number = STREAM_LOG_FLUSH_IDLE_MS,
  ) {}

  push(delta: string): void {
    if (!delta) return;

    this.pending += delta;
    this.flushCompletedLines();
    this.scheduleFlush();
  }

  flush(): void {
    this.clearFlushTimer();
    const trailing = this.pending.trim();
    if (trailing.length > 0) {
      this.emitLine(trailing);
    }
    this.pending = "";
  }

  dispose(): void {
    this.clearFlushTimer();
    this.pending = "";
  }

  private flushCompletedLines(): void {
    if (!this.pending.includes("\n")) {
      return;
    }

    const splitLines = this.pending.split(/\r?\n/);
    const completeLines = splitLines.slice(0, -1);
    this.pending = splitLines[splitLines.length - 1] ?? "";

    for (const line of completeLines) {
      const normalized = line.trim();
      if (normalized.length > 0) {
        this.emitLine(normalized);
      }
    }
  }

  private scheduleFlush(): void {
    this.clearFlushTimer();
    this.flushTimer = setTimeout(() => {
      this.flush();
    }, this.flushIdleMs);
    this.flushTimer.unref?.();
  }

  private clearFlushTimer(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }
}

/**
 * Format bytes to human-readable string
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))}MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
}

/**
 * Format milliseconds to human-readable uptime string
 */
function formatUptime(ms: number): string {
  const seconds = Math.floor(ms / 1000);
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (days > 0) return `${days}d${hours % 24}h`;
  if (hours > 0) return `${hours}h${minutes % 60}m`;
  if (minutes > 0) return `${minutes}m${seconds % 60}s`;
  return `${seconds}s`;
}

/**
 * Get and log current process diagnostics (memory, handles, requests)
 * @param prefix - Log prefix (e.g., "dashboard", "serve")
 * @param startTime - Process start timestamp
 * @param dbHealthCheck - Optional function to check database health
 */
function logDiagnostics(logger: RuntimeLogger, prefix: string, startTime: number, dbHealthCheck?: () => boolean): void {
  const mem = process.memoryUsage();
  const uptime = Date.now() - startTime;

  // Get active handles/requests if available (Node.js internal)
  let handleCount = -1;
  let requestCount = -1;
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handleCount = (process as any)._getActiveHandles?.()?.length ?? -1;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    requestCount = (process as any)._getActiveRequests?.()?.length ?? -1;
  } catch {
    // Ignore errors if these internal APIs are not available
  }

  // Check database health if provided
  let dbHealth = "unknown";
  if (dbHealthCheck) {
    try {
      dbHealth = dbHealthCheck() ? "ok" : "failed";
    } catch {
      dbHealth = "error";
    }
  }

  // Get listener counts if provided
  let listenerInfo = "";
  if (diagnosticStoreListenerCheck) {
    try {
      const counts = diagnosticStoreListenerCheck();
      const listenerEntries = Object.entries(counts)
        .map(([event, count]) => `${event}:${count}`)
        .join(",");
      listenerInfo = ` listeners=${listenerEntries}`;
    } catch {
      // Ignore errors getting listener counts
    }
  }

  const logLine = `[${prefix}] diagnostics: uptime=${formatUptime(uptime)} ` +
    `rss=${formatBytes(mem.rss)} heap=${formatBytes(mem.heapUsed)}/${formatBytes(mem.heapTotal)} ` +
    `external=${formatBytes(mem.external)} arrayBuffers=${formatBytes(mem.arrayBuffers)} ` +
    `handles=${handleCount} requests=${requestCount} db=${dbHealth}${listenerInfo}`;

  logger.info(logLine);
}

/**
 * Register process lifecycle diagnostics for long-running process monitoring.
 * Logs memory usage, handle counts, and uptime at startup and every 30 minutes.
 * Also logs beforeExit and exit events for shutdown analysis.
 */
function ensureProcessDiagnostics(logger: RuntimeLogger): void {
  if (processDiagnosticsRegistered) {
    return;
  }
  processDiagnosticsRegistered = true;

  diagnosticStartTime = Date.now();

  // Log initial diagnostics at startup (before store is created)
  logDiagnostics(logger, "dashboard", diagnosticStartTime);

  // Register periodic diagnostics every 30 minutes
  diagnosticIntervalHandle = setInterval(() => {
    logDiagnostics(logger, "dashboard", diagnosticStartTime, diagnosticDbHealthCheck ?? undefined);
  }, DIAGNOSTIC_INTERVAL_MS);
  diagnosticIntervalHandle.unref?.(); // Don't prevent process exit

  // Log beforeExit when event loop drains naturally
  process.on("beforeExit", (code: number) => {
    const uptime = Date.now() - diagnosticStartTime;
    let handleCount = -1;
    let requestCount = -1;
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      handleCount = (process as any)._getActiveHandles?.()?.length ?? -1;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      requestCount = (process as any)._getActiveRequests?.()?.length ?? -1;
    } catch {
      // Ignore
    }
    logger.info(`[dashboard] beforeExit code=${code} uptime=${formatUptime(uptime)} handles=${handleCount} requests=${requestCount}`);
  });

  // Log exit event with exit code and uptime
  process.on("exit", (code: number) => {
    const uptime = Date.now() - diagnosticStartTime;
    logger.info(`[dashboard] exit code=${code} uptime=${formatUptime(uptime)}`);
  });

  // Log uncaught exceptions
  process.on("uncaughtExceptionMonitor", (error: Error) => {
    logger.error(`[dashboard] uncaught exception pid=${process.pid}: ${error.stack || error.message}`);
  });

  // Log unhandled rejections
  process.on("unhandledRejection", (reason: unknown) => {
    const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
    logger.error(`[dashboard] unhandled rejection pid=${process.pid}: ${message}`);
  });
}

/**
 * Stop the diagnostic interval timer. Call during shutdown.
 */
function stopDiagnosticInterval(): void {
  if (diagnosticIntervalHandle) {
    clearInterval(diagnosticIntervalHandle);
    diagnosticIntervalHandle = null;
  }
}

/**
 * Set the database health check function for diagnostics.
 * Call this after the TaskStore is created.
 */
function setDiagnosticDbHealthCheck(check: () => boolean): void {
  diagnosticDbHealthCheck = check;
}

/**
 * Set the store listener count check function for diagnostics.
 * Call this after the TaskStore is created.
 */
function setDiagnosticStoreListenerCheck(check: () => Record<string, number>): void {
  diagnosticStoreListenerCheck = check;
}

const execFileAsync = promisify(execFileCb);

async function gitExec(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: 4 * 1024 * 1024 });
  return stdout;
}

async function buildGitStatus(projectPath: string): Promise<GitStatus> {
  const [sbOut, remoteOut] = await Promise.allSettled([
    gitExec(projectPath, ["status", "-sb", "--porcelain=v1"]),
    gitExec(projectPath, ["remote", "get-url", "origin"]),
  ]);

  const sbRaw = sbOut.status === "fulfilled" ? sbOut.value : "";
  const remoteUrl = remoteOut.status === "fulfilled" ? remoteOut.value.trim() : "";

  const lines = sbRaw.split("\n");
  const header = lines[0] ?? "";

  let branch = "HEAD";
  let detached = false;
  let ahead = 0;
  let behind = 0;

  const noCommitMatch = header.match(/^## No commits yet on (.+)$/);
  if (noCommitMatch) {
    branch = noCommitMatch[1] ?? "HEAD";
  } else {
    const branchMatch = header.match(/^## ([^.]+?)(?:\.\.\.(\S+?)(?:\s+\[ahead (\d+)(?:, behind (\d+))?\]|\s+\[behind (\d+)\])?)?$/);
    if (branchMatch) {
      branch = branchMatch[1] ?? "HEAD";
      ahead = parseInt(branchMatch[3] ?? "0", 10);
      behind = parseInt(branchMatch[4] ?? branchMatch[5] ?? "0", 10);
    } else if (header.startsWith("## HEAD (no branch)")) {
      detached = true;
      branch = "HEAD";
    }
  }

  const staged: GitStatus["staged"] = [];
  const unstaged: GitStatus["unstaged"] = [];
  const untracked: GitStatus["untracked"] = [];

  for (const line of lines.slice(1)) {
    if (line.length < 3) continue;
    const x = line[0] ?? " ";
    const y = line[1] ?? " ";
    const path = line.slice(3);
    if (x === "?" && y === "?") {
      untracked.push({ path });
    } else {
      if (x !== " " && x !== "?") staged.push({ status: x, path });
      if (y !== " " && y !== "?") unstaged.push({ status: y, path });
    }
  }

  let lastFetchAt: number | null = null;
  try {
    const fetchHead = await stat(`${projectPath}/.git/FETCH_HEAD`);
    lastFetchAt = fetchHead.mtimeMs;
  } catch {
    // no fetch head yet
  }

  return { branch, detached, ahead, behind, staged, unstaged, untracked, remoteUrl, lastFetchAt };
}

async function buildGitCommits(projectPath: string, limit = 15): Promise<GitCommit[]> {
  const sep = "\x1f";
  const recSep = "\x1e";
  const fmt = [`%H`, `%h`, `%s`, `%an`, `%ar`, `%aI`].join(sep);
  let out = "";
  try {
    out = await gitExec(projectPath, ["log", `--max-count=${limit}`, `--format=${fmt}${recSep}`]);
  } catch {
    return [];
  }
  return out.split(recSep).flatMap((rec) => {
    const parts = rec.trim().split(sep);
    if (parts.length < 6 || !parts[0]) return [];
    return [{
      sha: parts[0] ?? "",
      shortSha: parts[1] ?? "",
      subject: parts[2] ?? "",
      authorName: parts[3] ?? "",
      relativeTime: parts[4] ?? "",
      isoTime: parts[5] ?? "",
    }];
  });
}

async function buildGitCommitDetail(projectPath: string, sha: string): Promise<GitCommitDetail> {
  const sep = "\x1f";
  const fmt = [`%H`, `%h`, `%s`, `%an`, `%ar`, `%aI`, `%b`].join(sep);
  const [showOut, statOut] = await Promise.allSettled([
    gitExec(projectPath, ["show", `--format=${fmt}`, "--no-patch", sha]),
    gitExec(projectPath, ["show", "--stat", "--format=", sha]),
  ]);
  const raw = showOut.status === "fulfilled" ? showOut.value.trim() : "";
  const parts = raw.split(sep);
  return {
    sha: parts[0] ?? sha,
    shortSha: parts[1] ?? sha.slice(0, 7),
    subject: parts[2] ?? "",
    authorName: parts[3] ?? "",
    relativeTime: parts[4] ?? "",
    isoTime: parts[5] ?? "",
    body: (parts[6] ?? "").trim(),
    stat: statOut.status === "fulfilled" ? statOut.value.trim() : "",
  };
}

async function buildGitBranches(projectPath: string): Promise<GitBranch[]> {
  let out = "";
  try {
    out = await gitExec(projectPath, [
      "for-each-ref",
      "--sort=-committerdate",
      "refs/heads",
      "--format=%(refname:short)|%(objectname:short)|%(committerdate:relative)|%(upstream:track)|%(HEAD)",
    ]);
  } catch {
    return [];
  }
  return out.trim().split("\n").flatMap((line) => {
    if (!line) return [];
    const parts = line.split("|");
    return [{
      name: parts[0] ?? "",
      shortSha: parts[1] ?? "",
      relativeTime: parts[2] ?? "",
      upstreamTrack: parts[3] ?? "",
      isCurrent: (parts[4] ?? "") === "*",
    }];
  });
}

async function buildGitWorktrees(projectPath: string): Promise<GitWorktree[]> {
  let out = "";
  try {
    out = await gitExec(projectPath, ["worktree", "list", "--porcelain"]);
  } catch {
    return [];
  }
  const worktrees: GitWorktree[] = [];
  let current: Partial<GitWorktree> & { rawPath?: string } = {};
  let isFirst = true;
  for (const line of out.split("\n")) {
    if (line.startsWith("worktree ")) {
      if (current.rawPath) {
        worktrees.push({
          path: current.rawPath,
          branch: current.branch ?? "HEAD",
          sha: current.sha ?? "",
          isCurrent: current.isCurrent ?? false,
          isLocked: current.isLocked ?? false,
        });
      }
      current = { rawPath: line.slice(9), isCurrent: isFirst };
      isFirst = false;
    } else if (line.startsWith("HEAD ")) {
      current.sha = line.slice(5);
    } else if (line.startsWith("branch ")) {
      current.branch = line.slice(7).replace("refs/heads/", "");
    } else if (line === "locked") {
      current.isLocked = true;
    } else if (line.startsWith("locked ")) {
      current.isLocked = true;
    }
  }
  if (current.rawPath) {
    worktrees.push({
      path: current.rawPath,
      branch: current.branch ?? "HEAD",
      sha: current.sha ?? "",
      isCurrent: current.isCurrent ?? false,
      isLocked: current.isLocked ?? false,
    });
  }
  return worktrees;
}

// Standard denylist applied to both listing and reads (defence-in-depth).
const FILES_DENYLIST = new Set(["node_modules", ".git", "dist", ".next", "target", "build"]);
const FILE_SIZE_LIMIT = 1024 * 1024; // 1 MB
const BINARY_CHECK_BYTES = 8 * 1024; // 8 KB
const MAX_PREVIEW_LINES = 2000;

function guardRelativePath(projectPath: string, relativePath: string): string {
  // Prevent path traversal: the resolved absolute path must start with projectPath.
  const resolved = pathResolve(projectPath, relativePath);
  const base = projectPath.endsWith("/") ? projectPath : projectPath + "/";
  if (resolved !== projectPath && !resolved.startsWith(base)) {
    throw new Error(`Path traversal denied: ${relativePath}`);
  }
  return resolved;
}

async function buildFileListDirectory(projectPath: string, relativePath: string): Promise<FileEntry[]> {
  const absDir = guardRelativePath(projectPath, relativePath);
  const dirents = await readdir(absDir, { withFileTypes: true });
  const entries: FileEntry[] = [];
  for (const d of dirents) {
    if (FILES_DENYLIST.has(d.name)) continue;
    const entryRelPath = relativePath ? `${relativePath}/${d.name}` : d.name;
    let size = 0;
    let modifiedAt = new Date(0).toISOString();
    try {
      const s = await stat(join(absDir, d.name));
      size = d.isDirectory() ? 0 : s.size;
      modifiedAt = s.mtime.toISOString();
    } catch {
      // Silently skip entries we can't stat (permission errors, broken symlinks)
    }
    entries.push({
      name: d.name,
      path: entryRelPath,
      isDirectory: d.isDirectory(),
      size,
      modifiedAt,
    });
  }
  // Sort: directories first, alphabetical within each group
  entries.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return entries;
}

async function buildFileReadFile(projectPath: string, relativePath: string): Promise<FileReadResult> {
  const absFile = guardRelativePath(projectPath, relativePath);
  const s = await stat(absFile);
  const modifiedAt = s.mtime.toISOString();
  const size = s.size;

  if (size > FILE_SIZE_LIMIT) {
    return { content: null, isBinary: false, tooLarge: true, size, modifiedAt, lineCount: 0 };
  }

  const buf = await fsReadFile(absFile);

  // Binary heuristic: look for null byte in the first BINARY_CHECK_BYTES
  const checkLen = Math.min(buf.length, BINARY_CHECK_BYTES);
  for (let i = 0; i < checkLen; i++) {
    if (buf[i] === 0) {
      return { content: null, isBinary: true, tooLarge: false, size, modifiedAt, lineCount: 0 };
    }
  }

  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const lineCount = lines.length;
  const content = lineCount > MAX_PREVIEW_LINES
    ? lines.slice(0, MAX_PREVIEW_LINES).join("\n")
    : text;

  return { content, isBinary: false, tooLarge: false, size, modifiedAt, lineCount };
}

/**
 * Resolve the project this host boots and binds, keeping the default-project boot binding.
 *
 * FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): this used to call `resolveProject(undefined)`,
 * which was fine only because that router consulted the stored default. It no longer does — a one-shot
 * command now targets cwd — and delegating here unchanged would have silently changed which project this
 * dashboard boots and auto-registers, i.e. which board the operator sees after a restart. The shared boot
 * helper keeps today's answer by name instead of by router accident: default project when registered, else
 * cwd discovery, else the raw cwd.
 */
async function resolveRuntimeProjectPath(): Promise<string> {
  return resolveHostRuntimeProjectPath();
}

async function resolveDashboardAuthToken(opts: { noAuth?: boolean; token?: string }): Promise<string | undefined> {
  if (opts.noAuth) {
    return undefined;
  }

  const explicitToken = opts.token
    ?? process.env.FUSION_DASHBOARD_TOKEN
    ?? process.env.FUSION_DAEMON_TOKEN;

  if (explicitToken) {
    return explicitToken;
  }

  const globalDir = resolveGlobalDir();
  const settingsStore = new GlobalSettingsStore(globalDir);
  const tokenManager = new DaemonTokenManager(settingsStore);

  if (typeof tokenManager.getOrCreateToken === "function") {
    return tokenManager.getOrCreateToken();
  }

  const existingToken = await tokenManager.getToken();
  if (existingToken) {
    return existingToken;
  }
  return tokenManager.generateToken();
}

/**
 * Build the process-long dashboard `AgentStore`.
 *
 * FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626):
 * The dashboard AgentStore must carry the project `TaskStore`. Every `AgentStore`
 * task-ownership operation the heartbeat/tool lanes reach — `handoffTaskToWorkflowExecutor`
 * (the documented lever that releases an executor-class card bound to a durable heartbeat
 * session back to Workflow Executor admission) and `claimTaskForAgent` (auto-claim) — is
 * bound to the constructor-only `taskStore` mount; no setter exists and none may be added.
 * When a mount is missing, those operations throw "TaskStore not configured for
 * task-handoff/task-claim operations", which surfaced as a raw `tool_error` on the
 * 2026-10-10 heartbeat lane while card RUFU-366 sat in `ready_todo` with no executable path.
 * Measured drift at implementation time: the UI-only `HeartbeatMonitor` composition this
 * card named as the broken root was since removed by the FNXC:HeartbeatOwnership
 * 2026-11-11-00:07 process-split rollback (an `--no-engine` host owns no agent runtime), so
 * the sole production monitor is the engine's, which mounts `taskStore` at its own root.
 * This factory keeps the invariant at the surviving dashboard root and makes it testable
 * (`packages/cli/src/commands/__tests__/dashboard-supervise.test.ts`).
 * Deliberately deferred parity: `claimStore`/`nodeId` (the cross-node checkout mutex) are
 * NOT mounted here; UI-only node-mutex parity is out of RUFU-626 scope.
 */
export function createDashboardAgentStore(options: {
  rootDir: string;
  asyncLayer: NonNullable<ReturnType<TaskStore["getAsyncLayer"]>>;
  taskStore: TaskStore;
}): AgentStore {
  return new AgentStore({
    rootDir: options.rootDir,
    asyncLayer: options.asyncLayer,
    taskStore: options.taskStore,
  });
}

export async function runDashboard(port: number, opts: { paused?: boolean; dev?: boolean; noEngine?: boolean; interactive?: boolean; open?: boolean; host?: string; noAuth?: boolean; token?: string; lang?: string; portIntent?: PortIntent; noEngineClaim?: boolean; allowMultipleEngines?: boolean; assertPortFreeDeps?: AssertPortFreeDeps; assertInspectorDeps?: AssertInspectorHealthyDeps } = {}) {
  // Default to localhost so the dashboard (and its shell-capable terminal API)
  // is not exposed on the LAN. Pass --host 0.0.0.0 explicitly to opt-in.
  const selectedHost = opts.host ?? "127.0.0.1";

  // ── Bearer-token auth ────────────────────────────────────────────────
  //
  // By default the dashboard API is gated by a bearer token so that when the
  // server is bound to a non-localhost interface (e.g. `pnpm dev dashboard`
  // which injects --host 0.0.0.0 for LAN testing) nearby users can't hit the
  // terminal or exec endpoints uninvited. Precedence:
  //   1. `opts.token`             — explicit override (mostly for tests)
  //   2. `FUSION_DASHBOARD_TOKEN` — user-provided env
  //   3. `FUSION_DAEMON_TOKEN`    — back-compat with daemon mode
  //   4. stored token in ~/.fusion/settings.json
  //   5. newly generated persisted token (first authenticated run only)
  // `--no-auth` skips the middleware entirely. The token is embedded in the
  // launch URL (as `?token=...`) so the user can click once and the browser
  // stores it to localStorage for subsequent loads.
  const dashboardAuthToken = await resolveDashboardAuthToken(opts);

  /*
  FNXC:DevTunnel 2026-08-19-04:30:
  Set by the dev wrapper's IPC hand-off (see DEV_TUNNEL_READY_MESSAGE) and rendered by the TUI.
  Declared at run scope because the two halves — receiving the URL and having a TUI to draw it on —
  complete in either order.
  */
  let devTunnelUrl: string | undefined;
  let remoteTunnelUrl: string | undefined;
  let applyTunnelUrl: (() => void) | undefined;

  // Single sink/logger pair for all dashboard command diagnostics.
  // In TTY mode this routes to DashboardTUI; in non-TTY mode it falls back to console.*.
  const logSink = new DashboardLogSink();
  const runtimeLogger = createDashboardRuntimeLogger(logSink, "dashboard");

  // Handle interactive port selection
  let selectedPort = port;
  if (opts.interactive) {
    try {
      selectedPort = await promptForPort(port);
    } catch (err) {
      if (err instanceof Error && err.message === "Interactive prompt cancelled") {
        console.log("Cancelled — exiting");
        process.exit(0);
      }
      throw err;
    }
  }

  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  An explicit `--port` is a promise, and the promise is checked HERE — before the migration holding
  page binds, before `createTaskStoreForBackend` opens a pool and stamps `store:open` provenance, and
  long before any engine lane exists. The measured defect was the opposite order: the bind failure was
  caught at `app.listen`, which rebound to `server.listen(0, host)` and kept booting, so a second
  scheduler/prover/memory-keeper/self-healing set wrote the same Postgres while `/api/health` answered
  ok and the operator believed their deploy had replaced the listener.

  A refusal therefore has no `store:open` row and no engine lanes; that is the point of the ordering,
  and it is what the port-guard smoke asserts. `--port 0` and the unnamed default (D1) reach no
  refusal here at all, and a restart-respawn child defers to RUFU-513's ladder (D6).
  */
  const portLaunchIntent = opts.portIntent
    ? (opts.interactive ? withPromptedPort(opts.portIntent, selectedPort) : opts.portIntent)
    : parsePortIntent({ promptValue: opts.interactive ? selectedPort : null, defaultValue: port, host: selectedHost });
  /*
  FNXC:PortPromise 2026-11-24-13:58 (RUFU-1166, code-review P1):
  `opts.assertPortFreeDeps` / `opts.assertInspectorDeps` are the test seams for the two guards below: each
  carries the injectable bind probe / socket-table reader / inspector-url reader its guard already accepts.
  Production passes nothing and behaviour is byte-identical; without a seam, a command-level test of the
  refuse arm has to occupy a real socket inside the vitest worker, and a collision there kills the worker
  via `process.exit` instead of reporting a failure.
  */
  const portPolicy = resolvePortBindingPolicy(portLaunchIntent);
  const explicitPortRequested = isExplicitFixedPort(portLaunchIntent);
  try {
    await assertExplicitPortFree(portLaunchIntent, opts.assertPortFreeDeps);
  } catch (error) {
    if (error instanceof ExplicitPortInUseError) {
      logSink.error(error.message, "dashboard");
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }

  const cwd = await resolveRuntimeProjectPath();

  // ── TTY Detection & TUI Initialization ─────────────────────────────
  //
  // When both stdout and stdin are TTY, we activate the interactive TUI
  // instead of plain console output. The TUI provides 5 sections:
  // system, logs, utilities, stats, settings with keyboard navigation.
  //
  // In non-TTY mode (CI, piped output), we fall back to plain console
  // output to maintain compatibility with automated workflows.
  //
  const isTTY = isTTYAvailable();
  let tui: DashboardTUI | undefined;
  const dashboardStartedAt = Date.now();
  const startupUpdateStatusPromise = resolveCachedStartupUpdateStatus(import.meta.url);

  // Declare store and agentStore early so callbacks can safely reference them
  // (they're assigned after initialization, but the variables exist from the start).
  // prefer-const disabled: callbacks close over these identifiers before the
  // single assignment below, which requires `let` even though no reassignment occurs.
  // eslint-disable-next-line prefer-const
  let store: TaskStore | undefined;
  // eslint-disable-next-line prefer-const
  let agentStore: AgentStore | undefined;

  if (isTTY) {
    tui = new DashboardTUI();
    tui.lang = opts.lang;
    void startupUpdateStatusPromise.then((updateStatus) => {
      tui?.setUpdateStatus(updateStatus);
    });
    // Set up callbacks for utility actions
    tui.setCallbacks({
      onRefreshStats: async () => {
        if (store && agentStore) {
          const tasks = await store.listTasks({ slim: true, includeArchived: false });
          const counts = new Map<string, number>();
          for (const task of tasks) {
            counts.set(task.column, (counts.get(task.column) ?? 0) + 1);
          }
          const active = await countActiveTasks(store, tasks);
          const agents = await agentStore.listAgents();
          const agentStats = { idle: 0, active: 0, running: 0, error: 0 };
          for (const agent of agents) {
            const state = agent.state as keyof typeof agentStats;
            if (state in agentStats) {
              agentStats[state]++;
            }
          }
          tui!.setTaskStats({
            total: tasks.length,
            byColumn: Object.fromEntries(counts),
            active,
            agents: agentStats,
          });
        }
      },
      onClearLogs: () => {
        // Logs are already cleared in TUI, this is for external notification
      },
      onTogglePause: async (paused: boolean) => {
        if (store) {
          await store.updateSettings({ enginePaused: paused });
          tui!.log(`Engine ${paused ? "paused" : "resumed"}`);
          const fullSettings = await store.getSettings();
          // Return SettingsValues subset for TUI
          return {
            ...mapTuiConcurrencySettings(fullSettings),
            autoMerge: fullSettings.autoMerge ?? false,
            mergeStrategy: fullSettings.mergeStrategy ?? "direct",
            pollIntervalMs: fullSettings.pollIntervalMs ?? 60_000,
            enginePaused: fullSettings.enginePaused ?? false,
            globalPause: fullSettings.globalPause ?? false,
            remoteActiveProvider: (fullSettings.remoteActiveProvider as "tailscale" | "cloudflare" | null) ?? null,
            remoteShortLivedEnabled: Boolean(fullSettings.remoteShortLivedEnabled),
            remoteShortLivedTtlMs: Number(fullSettings.remoteShortLivedTtlMs ?? 900_000),
          };
        }
        return {
          maxConcurrent: DEFAULT_PROJECT_SETTINGS.maxConcurrent,
          maxWorktrees: DEFAULT_PROJECT_SETTINGS.maxWorktrees,
          autoMerge: false,
          mergeStrategy: "direct",
          pollIntervalMs: 60_000,
          enginePaused: paused,
          globalPause: false,
          remoteActiveProvider: null,
          remoteShortLivedEnabled: false,
          remoteShortLivedTtlMs: 900_000,
        };
      },
      onPersistVitestKillSettings: async (partial) => {
        if (!store) return;
        const patch: Record<string, unknown> = {};
        if (typeof partial.enabled === "boolean") {
          patch.vitestAutoKillEnabled = partial.enabled;
        }
        if (typeof partial.thresholdPct === "number") {
          patch.vitestKillThresholdPct = partial.thresholdPct;
        }
        if (Object.keys(patch).length === 0) return;
        await store.getGlobalSettingsStore().updateSettings(patch);
      },
      /*
      FNXC:VitestKillScopeAttribution 2026-12-04-01:07 (RUFU-1136):
      One durable line for a vitest kill that went out while process attribution was unavailable, from
      either TUI path. The memory-pressure guard is the one that matters: it fires with nobody at the
      keyboard, so a log line that scrolls away is the only account there would otherwise be. An
      `attributed` kill writes nothing (the row marks an absent guarantee, not a held one), and no
      store means no row — a telemetry gap, never a reason to skip or fail the kill.
      */
      onRecordVitestKillAttribution: async (record: VitestAttributionAuditRecord) => {
        if (!store) return;
        await recordVitestKillAttribution(store, record);
      },
      /*
      FNXC:VitestKillScope 2026-11-21-02:14 (RUFU-760):
      The vitest kill scope needs the SAME per-project store cache the board's stats refresh uses
      (line ~1250), because `worktreesDir` is exclusive when configured: resolving it from the launch
      project would put the viewed project's own task-worktree workers out of scope while a different
      project's workers stayed inside it. A store that cannot be read simply reports no configured
      root, which leaves the default `<rootDir>/.fusion/worktrees` candidates in play.
      */
      onResolveWorktreesDir: async (projectPath: string) => {
        const scopedStore = projectPath === cwd ? store : await getProjectStore(projectPath);
        if (!scopedStore) return undefined;
        const projectSettings = await scopedStore.getSettings();
        const configured = projectSettings.worktreesDir;
        return typeof configured === "string" && configured.trim().length > 0 ? configured : undefined;
      },
    });
    // Start the TUI and yield once so Ink can paint before init work.
    await runTuiStartupPrelude(tui);

    // Wire the TUI into the log sink so all console output routes through TUI
    logSink.setTUI(tui);
    // Capture stdlib console.* so engine/scheduler/pi/etc. log lines (which
    // go straight to console.error via createLogger in @fusion/engine) land
    // in the TUI's ring buffer instead of being overwritten by the alt screen.
    logSink.captureConsole();
  }

  // Register long-running process diagnostics after TTY sink wiring so
  // startup/runtime lines flow into the TUI log buffer when interactive.
  ensureProcessDiagnostics(runtimeLogger);

  // FNXC:BackendFlip 2026-06-26-14:40:
  // Consult the startup factory to boot a PostgreSQL-backed TaskStore. Post
  // default-flip: the factory boots embedded PG by default when DATABASE_URL
  // is unset and external PG when DATABASE_URL is set. The
  // backend shutdown handle is captured so the dashboard teardown path can
  // release the pool / stop an embedded cluster; it is invoked via the
  // existing store.close() (which closes the AsyncDataLayer) plus the
  // dashboardBackendShutdown
  // registered below for embedded-cluster teardown.
  /*
  FNXC:FasterStartup 2026-07-14-23:55:
  Phase timing is permanent and cheap. Factory wall time (embedded PG, schema,
  optional SQLite migrate) is the first large bucket after the PostgreSQL cutover.
  */
  const logPhase = (message: string, scope = "dashboard") => logSink.log(message, scope);
  /*
  FNXC:MigrationHoldingPage 2026-07-17-12:30:
  The backend factory below performs the one-time SQLite→PostgreSQL migration
  BEFORE the real HTTP server binds, so browsers hitting the dashboard during
  that window previously saw "connection refused". Bind a temporary holding
  server on the selected port for the boot window: fresh navigations get a
  live "database migration in progress" page and already-open dashboard tabs
  see a "migrating" /api/health status they render as a banner. The port is
  released (awaited) right before the real app.listen(). Bind failure is soft for a request that may
  legally land on another port and fatal for a promised one; see `strict` below.
  */
  let migrationHoldingServer: Awaited<ReturnType<typeof startMigrationHoldingServer>> = null;
  try {
    migrationHoldingServer = await startMigrationHoldingServer({
      port: selectedPort,
      host: selectedHost,
      /*
      FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
      The holding page binds the requested port FIRST, so for an explicit request it is now the first
      process to learn the port is gone. Failing softly here would mean "continuing boot without it"
      and letting the real listener meet the same collision later, which is how the silent rebind class
      survived a previous fix; for a promised port the bind failure propagates as the same fatal error.
      The tolerant path stays for `--port 0` and the unnamed default.
      */
      strict: explicitPortRequested,
      portSource: portLaunchIntent.source,
      log: (message) => logSink.log(message, "dashboard"),
    });
  } catch (error) {
    if (error instanceof ExplicitPortInUseError) {
      logSink.error(error.message, "dashboard");
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }
  let dashboardBackendBoot: Awaited<ReturnType<typeof createTaskStoreForBackend>>;
  try {
    dashboardBackendBoot = await phaseTime(
      "backend.factory",
      () => createTaskStoreForBackend({
        rootDir: cwd,
        /* FNXC:CrossProcessDeleteObservation 2026-08-01-12:14: The dashboard store subscribes SSE, so it owns the restart-stable dashboard lifecycle consumer stream. */
        consumerId: buildConsumerId("dashboard"),
        onMigrationProgress: (event) => migrationHoldingServer?.setMigrationProgress(event),
      }),
      logPhase,
    );
  } catch (error) {
    const fatal = classifyDashboardFatalExit(error);
    if (fatal.nonRetryable) {
      console.error(`[dashboard] startup stopped: unique constraint or project partition reconciliation failure: ${error instanceof Error ? error.message : String(error)}`);
      process.exit(fatal.exitCode);
    }
    throw error;
  }
  // FNXC:PostgresFinalCutover 2026-07-14-17:20: Dashboard runtime storage is
  // PostgreSQL-only; factory failure is surfaced instead of creating a dead store.
  store = dashboardBackendBoot.taskStore;
  const dashboardBackendShutdown = dashboardBackendBoot.shutdown;
  /*
  FNXC:MergeQueue 2026-07-15-11:40:
  Share the dashboard TaskStore with the host pi extension so in-process agent fn_* tools never dual-boot a second createTaskStoreForBackend (FN-7956 hang class).
  */
  setHostTaskStore(cwd, store);
  const dashboardLayer = store.getAsyncLayer();
  if (!dashboardLayer) throw new Error("Dashboard runtime requires the project PostgreSQL AsyncDataLayer");

  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  The store is open; no lane has been constructed. This is the seam where "no engine lane runs in a process
  that does not hold this database's single engine claim" is enforced for the surface that produced the
  incident — a second `fn dashboard` that started its own lane set against the same database and never once
  complained, because each process health-checked only its own listener.

  `--no-engine` is exempt: a companion process running no lanes has nothing to claim, and refusing it would
  turn an HTTP-only helper into an outage. The claim releases on shutdown so a restart does not wait on its
  own predecessor's lease; a kill -9 self-releases through the lease TTL instead.
  */
  let engineClaimGuard: import("./engine-claim-guard.js").GuardOutcome | null = null;
  let claimLossShutdown: ((exitCode: number) => void) | undefined;
  let pendingClaimLossExitCode: number | null = null;
  const requestClaimLossShutdown = (exitCode: number) => {
    if (claimLossShutdown) {
      pendingClaimLossExitCode = null;
      claimLossShutdown(exitCode);
    } else {
      pendingClaimLossExitCode = exitCode;
    }
  };
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
  ONE named release for every way this process can leave with a lease in hand. The claim is a 90-second
  durable lease and the returned handle is the only way to shorten it, so a process that exits without
  calling it refuses its own successor with exit 87 for up to a minute and a half. Three exits after the
  claim is taken have to hand it back before they run: graceful shutdown, a promised port that vanished
  between the probe and the bind, and the inspector-port guard. A failure is tolerated (the lease expires
  by itself) and never aborts the path it sits on.
  */
  const releaseEngineClaim = async (): Promise<void> => {
    const guard = engineClaimGuard;
    if (!guard) return;
    const { releaseEngineClaimForExit } = await import("./engine-claim-guard.js");
    await releaseEngineClaimForExit(guard, {
      note: "database engine claim release failed (the lease expires on its own)",
      warn: (message) => logSink.warn(message, "dashboard"),
    });
  };
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-14:56 (RUFU-1166, code-review P1):
  The guard is now called unconditionally and answers the `--no-engine` question itself through
  `claimRequired`, so the engine-less exemption is one tested row of its disposition table instead of an
  `if` that only a full dashboard boot could reach.
  */
  {
    const { guardEngineDatabaseClaim, engineClaimRequired } = await import("./engine-claim-guard.js");
    engineClaimGuard = await guardEngineDatabaseClaim({
      store,
      role: "dashboard",
      claimRequired: engineClaimRequired({ noEngine: opts.noEngine }),
      allowMultipleEnginesFlag: opts.allowMultipleEngines === true || opts.noEngineClaim === true,
      log: { error: (message) => logSink.error(message, "dashboard"), warn: (message) => logSink.warn(message, "dashboard") },
      claimLostTeardown: (report) => {
        if (report.outcome === "lost-to-foreign-owner") {
          requestClaimLossShutdown(FUSION_NON_RETRYABLE_EXIT_CODE);
        }
      },
    });
  }

  // FNXC:PhysicalDeleteSqliteClass 2026-06-26-14:05:
  // Propagate the backend mode (asyncLayer) from the resolved TaskStore so
  // AutomationStore does not construct a SQLite file under PostgreSQL. The
  // `?? undefined` coerces `AsyncDataLayer | null` to the optional option
  // shape used by the other satellite stores.
  const automationStore = new AutomationStore(cwd, { asyncLayer: dashboardLayer });

  // CentralCore.init() is independent of store inits — start it early so it
  // overlaps with plugin loading and extension resolution instead of running
  // after them.
  const noEngine = opts.noEngine === true;

  // FNXC:CentralCoreBackendMode 2026-06-26-13:20:
  // CentralCore must receive the same AsyncDataLayer the resolved TaskStore
  // uses, otherwise registerProject/listProjects fall back to the deleted
  // SQLite CentralDatabase path and throw "Cannot read properties of null
  // (reading 'transaction')" in backend mode. This mirrors serve.ts:292 which
  // passes { asyncLayer: centralBootResult.asyncLayer } to the CentralCore
  // constructor. Without this, the dashboard boots but project registration
  // is completely broken (POST /api/projects returns 500), blocking the
  // kanban board and all dashboard UI flows.
  const centralCoreInitPromise = !noEngine
    ? (async () => {
        const core = new CentralCore(undefined, { asyncLayer: dashboardLayer });
        try { await core.init(); } catch { /* non-fatal — fallback defaults */ }
        return core;
      })()
    : undefined;

  // FNXC:PostgresFinalCutover 2026-07-14-17:20: Initialize the PostgreSQL-backed
  // store and satellite adapters so each receives the live AsyncDataLayer before
  // watchers and engines begin dispatching work.
  /*
  FNXC:FasterStartup 2026-07-14-23:55:
  After store.init(), automation / plugin / agent satellite inits are independent
  of each other and run in parallel. watch() still follows so filesystem events
  do not race half-initialized satellites.
  */
  await phaseTime("store.init", () => store.init(), logPhase);
  const pluginStore = store.getPluginStore();
  // FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626): task-capable by construction;
  // see `createDashboardAgentStore` for why `taskStore` must be mounted at this root.
  agentStore = createDashboardAgentStore({ rootDir: store.getFusionDir(), asyncLayer: dashboardLayer, taskStore: store });
  if (tui) tui.setLoadingStatus(DASHBOARD_STARTUP_STATUS.initializingAgentStore);
  await phaseTime("satellites.init", () => Promise.all([
    automationStore.init(),
    pluginStore.init(),
    agentStore!.init(),
  ]), logPhase);
  // store.watch() is filesystem-watcher setup — no DB schema work, safe to
  // overlap with anything coming after.
  await phaseTime("store.watch", () => store.watch(), logPhase);
  if (tui) tui.setLoadingStatus(DASHBOARD_STARTUP_STATUS.startingAgents);

  // Set up database health check for diagnostics
  setDiagnosticDbHealthCheck(() => store.healthCheck());

  // Set up store listener count check for diagnostics
  setDiagnosticStoreListenerCheck(() => ({
    "task:created": store.listenerCount("task:created"),
    "task:moved": store.listenerCount("task:moved"),
    "task:updated": store.listenerCount("task:updated"),
    "task:deleted": store.listenerCount("task:deleted"),
    "settings:updated": store.listenerCount("settings:updated"),
    "agent:log": store.listenerCount("agent:log"),
  }));

  // ── Reactive TUI Updates ─────────────────────────────────────────────
  //
  // Subscribe to store and agent events to keep the TUI Stats/Settings
  // panels in sync without manual refresh.
  //
  let tuiRefreshPending = false;
  let tuiRefreshDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  // Per-project task stores for the BoardView's scoped stats. Shared with the
  // interactiveData wiring below so we don't re-boot a backend on each refresh.
  // FNXC:PostgresCutover 2026-07-05-12:00: non-cwd project stores must boot
  // through the PostgreSQL startup factory; bare `new TaskStore` throws in
  // backend mode (SQLite runtime removed under VAL-REMOVAL-005). Stores are
  // cached for the dashboard process lifetime and explicitly closed during
  // dashboard disposal/shutdown.
  const projectStores = new Map<string, TaskStore>();
  const projectStoreShutdowns = new Map<string, () => Promise<void>>();
  let projectStoresClosePromise: Promise<void> | undefined;
  async function getProjectStore(projectPath: string): Promise<TaskStore> {
    const cached = projectStores.get(projectPath);
    if (cached) return cached;
    let projectStore: TaskStore;
    if (projectPath === cwd) {
      if (!store) throw new Error("cwd TaskStore not yet initialized");
      projectStore = store;
    } else {
      const boot = await createTaskStoreForBackend({
        rootDir: projectPath,
        /* FNXC:CrossProcessDeleteObservation 2026-08-01-12:14: Each dashboard project store uses the dashboard role, isolated by project id in durable consumer state. */
        consumerId: buildConsumerId("dashboard"),
      });
      projectStore = boot.taskStore;
      projectStoreShutdowns.set(projectPath, boot.shutdown);
      setHostTaskStore(projectPath, projectStore);
    }
    projectStores.set(projectPath, projectStore);
    return projectStore;
  }
  async function closeProjectStores(): Promise<void> {
    projectStoresClosePromise ??= (async () => {
      const stores = Array.from(projectStores.entries()).filter(([, projectStore]) => projectStore !== store);
      projectStores.clear();
      const shutdowns = new Map(projectStoreShutdowns);
      projectStoreShutdowns.clear();
      await Promise.allSettled(stores.map(async ([projectPath, projectStore]) => {
        const shutdown = shutdowns.get(projectPath);
        if (shutdown) {
          await shutdown();
        } else {
          await projectStore.close();
        }
      }));
    })();
    await projectStoresClosePromise;
  }

  // ── U11: resolve per-task workflow column flags for the TUI (flag-ON only) ──
  //
  // The CLI TUI degrades gracefully (R18): cards in workflow columns it can't
  // express must map by trait flags into its buckets or a read-only "other"
  // bucket, never silently disappear. So we enrich each slim task with its
  // resolved column's display name + merged trait flags. Self-contained: derives
  // everything from already-exposed store methods (workflow selection +
  // definition) + the core `resolveColumnFlags` export. An unresolvable workflow
  // returns undefineds and the TUI falls back to legacy column-id bucketing.
  type ResolvedColumnInfo = { columnName?: string; columnFlags?: TraitFlags };
  async function resolveTaskColumnInfo(
    projectStore: TaskStore,
    workflowIrCache: Map<string | undefined, WorkflowIrColumn[] | null>,
    task: { id: string; column: string },
  ): Promise<ResolvedColumnInfo> {
    /*
    FNXC:WorkflowColumns 2026-07-27-09:56 (U2 / R9):
    The `flagOn` parameter and its `if (!flagOn) return {}` early exit are gone.
    Its only caller derived it from `isWorkflowColumnsEnabled`, a literal `true`,
    so column enrichment was already unconditional — as was the settings read that
    fed it, now also removed.
    */
    try {
      /*
      FNXC:WorkflowSelection 2026-07-14-17:06:
      The dashboard TUI must resolve task workflow selections through the asynchronous store API so PostgreSQL-backed projects retain custom workflow column names and trait flags. The synchronous compatibility method has no backend result and is reserved for legacy test doubles.
      */
      const selection = await projectStore.getTaskWorkflowSelectionAsync(task.id);
      const workflowId = selection?.workflowId;
      let columns = workflowIrCache.get(workflowId);
      if (columns === undefined) {
        // Resolve the governing workflow IR. No selection → built-in default
        // (KTD-1), matching the store's own resolution order.
        const def = workflowId
          ? await projectStore.getWorkflowDefinition(workflowId)
          : undefined;
        /*
        FNXC:WorkflowResolvedColumns 2026-07-31-23:59:
        THE NO-SELECTION FALLBACK IS THE CURRENT DEFAULT, NOT THE LEGACY CONSTANT.

        `BUILTIN_CODING_WORKFLOW_IR` is the legacy monolithic IR (`builtin:legacy-coding`);
        `resolveDefaultWorkflowIr()` is the catalog's actual default. Post-U11 they DIFFER:

            default  todo, in-progress, in-review, done        (planning merged into todo)
            legacy   triage, todo, in-progress, in-review, done

        So a task with no selection row rendered a `triage` column the real default no longer
        declares — the TUI board showed a lane the board does not have.

        This is the same drift `builtin-workflows.ts` records as already fixed for the move-path
        resolvers: `prepareWorkflowMovePolicyPreflightImpl` resolved through the catalog while
        `resolveTaskWorkflowIrForMove` used the raw constant, and a no-selection task produced two
        different workflow signatures ("workflow move policy preflight is stale"). Both were routed
        through the shared helper so the default could not drift again; this surface was missed.
        */
        const ir = def?.ir ?? resolveDefaultWorkflowIr();
        columns = ir.version === "v2" ? ir.columns : [];
        workflowIrCache.set(workflowId, columns);
      }
      if (!columns) return {};
      // `task.column` is the IR column id (the store stores the column id).
      const column = columns.find((c) => c.id === task.column);
      if (!column) return {};
      return { columnName: column.name, columnFlags: resolveColumnFlags(column) };
    } catch {
      // Degrade silently: an unresolvable workflow must never drop a card, just
      // fall back to legacy column-id bucketing in the TUI.
      return {};
    }
  }

  /**
   * Debounced refresh of TUI stats - batches rapid task updates.
   * If the BoardView has a scoped project path set on the controller,
   * read tasks from that project's store instead of the launch cwd.
   */
  async function refreshTUIStats(): Promise<void> {
    if (!tui || !isTTY) return;
    if (!store || !agentStore) return;

    // Mark pending to prevent duplicate refreshes
    if (tuiRefreshPending) return;
    tuiRefreshPending = true;

    try {
      const scopedPath = tui.boardScopedProjectPath;
      const taskStore = scopedPath ? await getProjectStore(scopedPath) : store;
      const tasks = await taskStore.listTasks({ slim: true, includeArchived: false });
      const counts = new Map<string, number>();
      for (const task of tasks) {
        counts.set(task.column, (counts.get(task.column) ?? 0) + 1);
      }
      const active = await countActiveTasks(taskStore, tasks);
      const agents = await agentStore.listAgents();
      const agentStats = { idle: 0, active: 0, running: 0, error: 0 };
      for (const agent of agents) {
        const state = agent.state as keyof typeof agentStats;
        if (state in agentStats) {
          agentStats[state]++;
        }
      }
      tui.setTaskStats({
        total: tasks.length,
        byColumn: Object.fromEntries(counts),
        active,
        agents: agentStats,
      });
    } finally {
      tuiRefreshPending = false;
    }
  }

  /**
   * Debounced settings refresh
   */
  async function refreshTUISettings(): Promise<void> {
    if (!tui || !isTTY) return;
    if (!store) return;

    try {
      const settings = await store.getSettings();
      tui.setSettings({
        ...mapTuiConcurrencySettings(settings),
        autoMerge: settings.autoMerge ?? false,
        mergeStrategy: settings.mergeStrategy ?? "direct",
        pollIntervalMs: settings.pollIntervalMs ?? 60_000,
        enginePaused: settings.enginePaused ?? false,
        globalPause: settings.globalPause ?? false,
        remoteActiveProvider: (settings.remoteActiveProvider as "tailscale" | "cloudflare" | null) ?? null,
        remoteShortLivedEnabled: Boolean(settings.remoteShortLivedEnabled),
        remoteShortLivedTtlMs: Number(settings.remoteShortLivedTtlMs ?? 900_000),
      });
    } catch {
      // Ignore errors refreshing settings
    }
  }

  /**
   * Schedule a debounced stats refresh (batches rapid changes)
   */
  function scheduleStatsRefresh(): void {
    if (tuiRefreshDebounceTimer) {
      clearTimeout(tuiRefreshDebounceTimer);
    }
    tuiRefreshDebounceTimer = setTimeout(() => {
      void refreshTUIStats();
    }, 500); // 500ms debounce
  }

  // Refresh stats immediately when the BoardView changes its selected project
  // (so the Stats panel reflects the new project without waiting for an event).
  if (tui) {
    tui.onBoardScopeChange(() => {
      void refreshTUIStats();
    });
  }

  const handlers: Array<{
    target: NodeJS.EventEmitter;
    event: string | symbol;
    handler: (...args: any[]) => void;
  }> = [];
  const disposeCallbacks: Array<() => Promise<void> | void> = [];
  let disposed = false;
  let shutdownInProgress = false;

  /*
  FNXC:SystemPanel 2026-07-12-11:00:
  In-place restart support for the dashboard System panel. A restart request
  flips the shutdown exit code from 0 to FUSION_RESTART_EXIT_CODE so the
  graceful-shutdown path (including the hard-exit watchdog and second-signal
  escape hatch) exits with the restart code and a supervising parent
  (`--supervise` loop or scripts/dev-with-memory.mjs) respawns the process.
  `requestSelfRestart` is late-bound because createServer options are built
  before the shutdown closure exists.
  */
  let shutdownExitCode = 0;
  // Coalesce concurrent restart requests: without this, a second /system/restart
  // arriving inside the 300ms flush delay would return success and schedule a
  // second shutdown() whose timer hits the shutdownInProgress fast-path and
  // process.exit(86)s before the first (graceful) teardown finishes.
  let restartScheduled = false;
  let requestSelfRestart: ((reason: string) => boolean) | null = null;

/*
FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
The HTTP listener, published to the shutdown path. Declared here because the shutdown closures are defined
before `app.listen()` runs, and a restart-intended shutdown has to release the port before it exits. Stays
null for a shutdown that begins before the bind, which `closeDashboardListener` handles by doing nothing.
*/
let dashboardListener: import("node:http").Server | null = null;
  /*
  FNXC:SystemPanel 2026-11-13-02:10 (RUFU-513):
  Decided ONCE, at boot, from facts that cannot change while the process lives: is a parent
  supervising me, did the operator opt out of being respawned, and can a replacement command be built at
  all. Both `requestSelfRestart` closures below consult this instead of `supervised`, because "nobody
  else will relaunch me" was being answered as "I cannot restart" — which is what made every deploy on the
  default production launch end in a manual kill.

  There is deliberately NO second "restart is pending" boolean. The restart intent already has one honest
  single-writer signal, `shutdownExitCode === FUSION_RESTART_EXIT_CODE`, which only these two closures
  ever set and which `FNXC:RemoteAccess 2026-09-01-02:54` already documents as the local "a relaunch is
  coming" fact (the engine manager reads it the same way). A parallel latch would be a second source of
  truth for one fact and could drift from it on the watchdog or second-signal exit, which call
  `process.exit(shutdownExitCode)` rather than the shutdown body; the exit-choke seam below therefore reads
  this pair (`restartMode` + the exit code) instead.
  */
  const supervisedHost = hasLiveSupervisingParent();
  const selfRespawnCommand = resolveSelfRespawnCommand();
  const restartMode = resolveDashboardRestartMode({
    supervised: supervisedHost,
    cliArgs: process.argv,
    respawnAvailable: selfRespawnCommand !== null,
  });
  /*
  FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
  The ONLY place a replacement process is ever created for a restart: registered once, at boot, and only
  for a host nobody supervises. It is not registered for a supervised host (its parent owns the respawn) nor
  for `--no-supervise` (the operator asked not to be respawned), and even when registered it acts only on a
  restart-intended exit, so a plain SIGTERM spawns nothing. A supervised host that ALSO self-respawned would
  be the split-brain shape this host has already lived through, which is why the seam is mutually exclusive
  with `supervisor` by construction rather than by a check inside the handler.
  */
  if (restartMode === "self-respawn" && selfRespawnCommand) {
    registerSelfRespawnForMode(restartMode, {
      spawn,
      command: selfRespawnCommand,
      env: process.env,
      restartIntended: () => shutdownExitCode === FUSION_RESTART_EXIT_CODE,
      // Covers the exits that skip the graceful tail (hard-exit watchdog, second signal): the fd is
      // released by process teardown either way, this only narrows the window the replacement waits in.
      closeListener: () => { void closeDashboardListener(dashboardListener); },
      log: (message) => logSink.log(message, "dashboard"),
    });
  }
  const systemControlForServer = {
    // FNXC:SystemPanel 2026-07-25-10:05: proof of a LIVE supervising parent, not
    // just an inherited env flag — see hasLiveSupervisingParent.
    // FNXC:SystemPanel 2026-11-13-02:10 (RUFU-513): stays STRICTLY that proof. A self-respawn host reports
    // supervised:false; its effective capability is the separate `restartSupported` field, so advertising
    // restart capability never redefines what `supervised` proves.
    supervised: supervisedHost,
    /*
    FNXC:SystemPanel 2026-11-13-09:20 (RUFU-513):
    The effective capability advertised to the panel and to the auto-update lane. It is `mode !== "none"`,
    i.e. "a restart request will be accepted", which is exactly the question the Restart affordance asks —
    and it stays independent of `supervised` above so a self-respawn host never claims a parent it does not
    have. A refusal after this says true is only ever "already shutting down", never "I cannot restart".
    */
    restartSupported: restartMode !== "none",
    requestRestart: (reason: string) => (requestSelfRestart ? requestSelfRestart(reason) : false),
    sourceWorkspaceRoot: resolveFusionSourceWorkspaceRoot(),
  };
  // Built once and spread into both createServer() call sites (engine-mode and
  // UI-only) so the System panel log surface stays a single definition.
  const systemLogsForServer = {
    getRecent: (limit?: number) => logSink.getRecentEntries(limit),
    subscribe: (listener: (entry: import("./dashboard-tui/log-ring-buffer.js").LogEntry) => void) => logSink.subscribeEntries(listener),
  };
  const bindDevSourceRestart = (centralCore: CentralCore, beginDrain: () => void) => {
    disposeCallbacks.push(registerDevSourceRestart({
      enabled: process.env.FUSION_DEV_WATCH === "1"
        && systemControlForServer.supervised
        && Boolean(systemControlForServer.sourceWorkspaceRoot),
      beginDrain,
      notifyArmed: () => {
        process.send?.({ type: DEV_SOURCE_RESTART_ARMED_MESSAGE });
      },
      getLiveRunningAgentCounts: () => centralCore.getLiveRunningAgentCounts(),
      requestRestart: (reason) => requestSelfRestart?.(reason) ?? false,
      logger: {
        log: (message) => logSink.log(message, "dashboard"),
        warn: (message) => logSink.warn(message, "dashboard"),
      },
    }));
  };

  /*
   * FNXC:DashboardShutdown 2026-06-27-10:32:
   * Pressing `q`/Ctrl+C in the TUI routes through SIGINT so the graceful shutdown
   * runs (kills dev-server process groups, engines, mesh, central-core). That
   * shutdown awaits several teardown steps, so a single hung step (a dev-server
   * child that won't die, an in-flight engine merge, a stuck central-core close)
   * can keep `process.exit(0)` unreachable. The `shutdownInProgress` guard also
   * swallowed repeat signals, so mashing `q` could not escape.
   *
   * Guarantee exit two ways: (1) every teardown step runs under the shared bounded
   * shutdown ceiling (see the FNXC:BoundedShutdown note below), which force-exits
   * within the budget when a step refuses to finish, and (2) a second signal forces
   * an immediate exit.
   *
   * Instrumentation: each teardown step runs through timeShutdownStep, which bounds
   * the step, makes it idempotent per label, and records the in-flight step name so
   * a hang names the exact culprit in the durable journal and on stderr - pinpointing
   * the stall without a repro. Per-step timings are written to stderr when
   * FUSION_DEBUG_SHUTDOWN is set.
   * stderr is used (not logSink) so the lines are visible on the restored shell
   * after the TUI has been torn down.
   */
  /*
   * FNXC:BoundedShutdown 2026-11-23-08:40 (RUFU-928):
   * This block used to own two local shutdown authorities: `armHardExitWatchdog` (a fixed 3 s timer armed
   * the moment shutdown began) and `timeShutdownStep` (which only named the in-flight step). The watchdog
   * was the wrong shape twice over. Three seconds was a guess unrelated to any configured budget, so the
   * process could be killed for a step that needed four, and the pending list it printed was reachable
   * only under `FUSION_DEBUG_SHUTDOWN` - a flag that must be set BEFORE the hang it would diagnose, so on
   * the three measured production hangs (22 min, >150 s, >90 s on 2026-11-10) it printed nothing at all.
   * There was also no ceiling covering the sum of the steps: each await was individually instrumented and
   * the sequence as a whole was unbounded.
   *
   * Both are replaced by the one shared orchestrator in `@fusion/core`, wired identically for every launch
   * shape through `wireShutdownCeiling`. `timeShutdownStep` keeps its signature so the teardown sequence
   * below reads exactly as it did, and now delegates to `runStep`, which bounds the step, makes it
   * idempotent per label, and writes the ceiling record durably when the budget runs out. There is
   * deliberately no second timer here: two authorities in one process is the shape that reintroduces the
   * race this removed.
   *
   * What is unchanged: the teardown ORDER (engines and executors before the shared PostgreSQL backend,
   * the backend before the mesh/cloud tail), the second-signal immediate exit, and the restart contract -
   * the ceiling reads `shutdownExitCode` lazily, so a restart request still exits with
   * `FUSION_RESTART_EXIT_CODE` and the respawn paths keep working.
   *
   * `FUSION_DEBUG_SHUTDOWN` keeps its narrowed remaining use: per-step timing on stderr. It no longer
   * gates whether the pending list exists, because that is the record itself.
   */
  let shutdownCeiling: ShutdownCeilingWiring | null = null;

  /*
   * FNXC:BoundedShutdown 2026-11-23-10:05 (RUFU-928):
   * The census's `sessions` slot, as a slot rather than a direct read, because `engineManager` lives inside
   * the `!noEngine` block and the shutdown authority is built outside it. The default reads null, which is
   * the honest answer for UI-only mode - there is no engine to count there - and the engine block overwrites
   * it with the real map size once one exists. The probe stays SYNCHRONOUS: it is a `Map.size` read, which
   * is what makes it admissible on the ceiling path. `CentralCore.getLiveRunningAgentCounts()` is async and
   * DB-backed and is the trap this rule exists for - a ceiling that awaits its own diagnosis is not a
   * ceiling, and a saturated database would otherwise hold the exit open through the census.
   */
  let liveSessionCountProbe: () => number | null = () => null;

  /** Build the single shutdown authority for this process. Idempotent: the first shape seen wins. */
  function ensureShutdownCeiling(
    launchShape: "dashboard" | "dashboard-ui-only",
    plan: readonly string[],
    reason: ShutdownCeilingReason,
  ): ShutdownCeilingWiring {
    if (shutdownCeiling) return shutdownCeiling;
    shutdownCeiling = wireShutdownCeiling({
      launchShape,
      rootDir: cwd,
      // stderr, not logSink: tui.stop() has already restored the user's shell by the time a ceiling fires.
      writeOperatorLine: (line) => { process.stderr.write(`${line}\n`); },
      auditHost: store,
      // Which backend this process stands on, read off the boot that already happened. Fixed enum, and it
      // is what tells an embedded-cluster ceiling apart from an external-database stall.
      backendMode: dashboardBackendBoot.backend.mode,
      // Live engine count is a synchronous in-memory map size, which is what makes it admissible on the
      // ceiling path. The async DB-backed `getLiveRunningAgentCounts()` is not, and is the trap the
      // synchronous-probe rule exists for.
      probes: shutdownCensusProbes({ sessions: () => liveSessionCountProbe() }),
      exitCode: () => shutdownExitCode,
      plan,
      reason,
      stepTrace: (line) => { process.stderr.write(`fusion: ${line}\n`); },
    });
    return shutdownCeiling;
  }

  async function timeShutdownStep(label: string, fn: () => Promise<void> | void): Promise<void> {
    // A ceiling always exists before the first step (each shutdown closure calls ensureShutdownCeiling
    // first). The direct-call fallback keeps this helper total for a step reached outside a teardown.
    if (!shutdownCeiling) {
      await fn();
      return;
    }
    const result = await shutdownCeiling.orchestrator.runStep(label, fn);
    if (result.outcome === "threw") {
      // Same best-effort contract the old catch had: one failing step must not strand the process, and
      // only the error CLASS is kept, because a message can carry a connection string.
      logSink.warn(`Shutdown step failed: ${label} after ${result.elapsedMs}ms`, "dashboard");
    } else if (shutdownCeiling.orchestrator.ceilingReached() && result.outcome === "not-started") {
      logSink.warn(`Shutdown step skipped by the ceiling: ${label}`, "dashboard");
    }
  }

  async function logShutdownDiagnostics(reason: string): Promise<void> {
    const uptimeSeconds = Math.round((Date.now() - dashboardStartedAt) / 1000);
    let taskSummary = "tasks=unknown";
    try {
      if (!store) {
        taskSummary = "tasks=unavailable (store not initialized)";
        logSink.log(`shutdown requested reason=${reason} pid=${process.pid} ppid=${process.ppid} uptime=${uptimeSeconds}s ${taskSummary}`, "dashboard");
        return;
      }
      const tasks = await store.listTasks({ slim: true, includeArchived: false });
      const counts = new Map<string, number>();
      for (const task of tasks) {
        counts.set(task.column, (counts.get(task.column) ?? 0) + 1);
      }
      const active = await countActiveTasks(store, tasks);
      taskSummary = `tasks=${tasks.length} active=${active} columns=${Array.from(counts.entries())
        .map(([column, count]) => `${column}:${count}`)
        .join(",")}`;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      taskSummary = `tasks=unavailable (${message})`;
    }

    logSink.log(
      `shutdown requested reason=${reason} pid=${process.pid} ppid=${process.ppid} uptime=${uptimeSeconds}s ${taskSummary}`,
      "dashboard",
    );
  }

  async function closeCentralCoreBestEffort(core: CentralCore, context: string): Promise<void> {
    try {
      await core.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logSink.warn(`CentralCore.close() failed during ${context}: ${message}`, "dashboard");
    }
  }

  function registerHandler(
    target: NodeJS.EventEmitter,
    event: string | symbol,
    handler: (...args: any[]) => void,
  ): void {
    target.on(event, handler);
    handlers.push({ target, event, handler });
  }

  // automationStore already initialized in parallel phase above

  // ── AgentStore: agent lifecycle tracking ──────────────────────────
  //
  // Tracks spawned agents so they appear in the dashboard's Agents view
  // and are properly managed throughout their lifecycle (creation, state
  // transitions, termination). Passed to TaskExecutor for agent spawning.
  //
  // agentStore already initialized in parallel phase above

  // ── Reactive TUI Updates ─────────────────────────────────────────────
  //
  // Subscribe to store and agent events to keep the TUI Stats/Settings
  // panels in sync without manual refresh.
  //
  if (tui && isTTY) {
    // Subscribe to task events for reactive stats updates
    registerHandler(store, "task:created", scheduleStatsRefresh);
    registerHandler(store, "task:moved", scheduleStatsRefresh);
    registerHandler(store, "task:updated", scheduleStatsRefresh);
    registerHandler(store, "task:deleted", scheduleStatsRefresh);

    // Subscribe to settings updates
    registerHandler(store, "settings:updated", () => {
      void refreshTUISettings();
    });

    // Subscribe to agent events via agentStore
    registerHandler(agentStore, "agent:created", scheduleStatsRefresh);
    registerHandler(agentStore, "agent:updated", scheduleStatsRefresh);
    registerHandler(agentStore, "agent:deleted", scheduleStatsRefresh);
  }

  // ── PluginStore: plugin installation management ─────────────────────
  //
  // SQLite-backed plugin persistence for the Settings → Plugins experience.
  // Enables the PluginManager UI to list, install, enable, disable, and
  // configure plugins via the /api/plugins REST endpoints.
  //
  // pluginStore already initialized in parallel phase above

  // ── PluginLoader: plugin lifecycle management ───────────────────────
  //
  // Manages dynamic plugin loading, hot-reload, hook invocation, and
  // dependency resolution. The PluginLoader instance also serves as the
  // PluginRunner for the REST routes (provides getPluginRoutes and
  // reloadPlugin methods).
  //
  const pluginLoader = new PluginLoader({
    pluginStore,
    taskStore: store,
  });

  // Lazy-install hook for bundled runtime plugins (Hermes/OpenClaw/Paperclip).
  // Invoked by dashboard's PUT /api/plugins/:id/settings the first time the
  // user clicks Save in Settings. Returns true if the plugin is now registered.
  const ensureBundledPluginInstalledCallback = async (pluginId: string): Promise<boolean> => {
    if (!isBundledPluginId(pluginId)) {
      logSink.log(`ensureBundledPluginInstalled: unknown bundled plugin id "${pluginId}"`, "plugins");
      return false;
    }
    try {
      const status = await ensureBundledPluginInstalled(pluginStore, pluginLoader, pluginId);
      if (status === "missing-bundle") {
        logSink.log(`Bundled plugin "${pluginId}" was not found in this build`, "plugins");
        return false;
      }
      if (status === "installed") {
        logSink.log(`Installed bundled plugin "${pluginId}"`, "plugins");
      } else if (status === "updated") {
        logSink.log(`Updated bundled plugin "${pluginId}"`, "plugins");
      }
      return true;
    } catch (err) {
      logSink.log(
        `Failed to auto-install bundled plugin "${pluginId}": ${err instanceof Error ? err.message : err}`,
        "plugins",
      );
      throw err;
    }
  };

  // Auto-load all enabled plugins so runtime UI (NewAgentDialog, AgentDetailView)
  // can discover installed runtimes like Hermes and OpenClaw. Run as a
  // background promise so it overlaps with the heavyweight extension
  // resolution chain below — the two touch disjoint subsystems.
  const pluginLoadingPromise = (async () => {
    try {
      const installStatus = await ensureBundledDependencyGraphPluginInstalled(pluginStore, pluginLoader);
      if (installStatus === "installed") {
        logSink.log("Installed bundled Dependency Graph plugin", "plugins");
      } else if (installStatus === "missing-bundle") {
        logSink.log("Bundled Dependency Graph plugin was not found in this build", "plugins");
      }
    } catch (err) {
      logSink.log(
        `Failed to auto-install bundled Dependency Graph plugin: ${err instanceof Error ? err.message : err}`,
        "plugins",
      );
    }

    /*
     * FNXC:GrokCliRouting 2026-07-09-23:05:
     * FN-7761: packaged `fn dashboard` must make fusion-plugin-grok-runtime enabled and loadable before chat sends. Without this eager Grok-scoped bootstrap, grok-cli/no-key messages bypass the logged-in `grok` CLI and hit pi's direct endpoint missing-key path.
     */
    try {
      const installStatus = await ensureBundledGrokRuntimePluginInstalled(pluginStore, pluginLoader);
      if (installStatus === "installed") {
        logSink.log("Installed bundled Grok CLI runtime plugin", "plugins");
      } else if (installStatus === "missing-bundle") {
        logSink.log("Bundled Grok CLI runtime plugin was not found in this build", "plugins");
      }
    } catch (err) {
      logSink.log(
        `Failed to auto-install bundled Grok CLI runtime plugin: ${err instanceof Error ? err.message : err}`,
        "plugins",
      );
    }

    /*
     * FNXC:CursorCli 2026-08-16-04:05:
     * FN-9093: the Cursor provider card's Enable action only flips `useCursorCli` in settings and never
     * registers fusion-plugin-cursor-runtime, so `getRuntimeById("cursor")` missed and every cursor-cli
     * selection hit the fail-fast "install and enable the Cursor runtime plugin" error after enabling.
     * Mirror the FN-7761 Grok eager bootstrap so the Cursor runtime is loadable before chat sends.
     */
    try {
      const installStatus = await ensureBundledCursorRuntimePluginInstalled(pluginStore, pluginLoader);
      if (installStatus === "installed") {
        logSink.log("Installed bundled Cursor CLI runtime plugin", "plugins");
      } else if (installStatus === "missing-bundle") {
        logSink.log("Bundled Cursor CLI runtime plugin was not found in this build", "plugins");
      }
    } catch (err) {
      logSink.log(
        `Failed to auto-install bundled Cursor CLI runtime plugin: ${err instanceof Error ? err.message : err}`,
        "plugins",
      );
    }

    /* FNXC:AntigravityProvider 2026-09-20-18:32: Bootstrap the bundled agy runtime before dashboard chat or automated sessions resolve antigravity-cli. */
    try {
      const installStatus = await ensureBundledPluginInstalled(pluginStore, pluginLoader, "fusion-plugin-antigravity-runtime");
      if (installStatus === "installed") logSink.log("Installed bundled Antigravity runtime plugin", "plugins");
      else if (installStatus === "missing-bundle") logSink.log("Bundled Antigravity runtime plugin was not found in this build", "plugins");
    } catch (err) {
      logSink.log(`Failed to auto-install bundled Antigravity runtime plugin: ${err instanceof Error ? err.message : err}`, "plugins");
    }

    try {
      const { loaded, errors } = await pluginLoader.loadAllPlugins();
      logSink.log(`Loaded ${loaded} plugins (${errors} errors)`, "plugins");
      /* FNXC:PluginPostgresSchema 2026-07-14-23:31: PluginLoader executes each schema contract before onLoad; dashboard startup must not replay those PostgreSQL transactions after loadAllPlugins. */
    } catch (err) {
      logSink.log(
        `Failed to load plugins: ${err instanceof Error ? err.message : err}`,
        "plugins"
      );
    }
  })();

  // ── HeartbeatMonitor + HeartbeatTriggerScheduler ──────────────────────
  //
  // In engine mode: obtained from ProjectEngine after engine.start(), which
  // delegates to InProcessRuntime's already-initialized instances. This avoids
  // running duplicate heartbeat infrastructure alongside the engine's own.
  //
  // In UI-only mode: neither exists — see FNXC:HeartbeatOwnership 2026-11-11-00:07. A UI-only host must
  // not drive durable agents beside the process that owns the project's engine.
  //
  let triggerScheduler: HeartbeatTriggerScheduler | undefined;

  // Set enginePaused if starting in paused mode
  if (opts.paused) {
    await store.updateSettings({ enginePaused: true });
    logSink.log("Starting in paused mode — automation disabled", "engine");
  }

  // ── onMerge: AI-powered merge ─────────────────────────────────────
  //
  // FNXC:MergerUnification 2026-06-21-19:05: master-plan U0 unified all merge
  // entry points onto runAiMerge (the FN-5633 clean-room AI merge path);
  // aiMergeTask is soft-deprecated.
  //
  /*
  FNXC:GrokCliRouting 2026-07-15-10:17:
  Two doors, not a swap-at-runtime:
  - Engine mode: createServer is called WITHOUT onMerge so server.ts derives onMerge from engine.onMerge (semaphore + pluginRunner: this.getPluginRunner()).
  - UI-only (--no-engine): createServer receives uiOnlyOnMerge which calls runAiMerge/landWorkspaceTask with pluginRunner undefined — dual-remediation for grok-cli/no-key is correct because there is no ProjectEngine PluginRunner. Do not invent a bootstrap here and do not pass the bare PluginLoader (lacks getRuntimeById).
  */
  const uiOnlyOnMerge = async (taskId: string) => {
    // Authorization C: this dashboard has no exclusive process-level merge ownership proof.
    await reconcileUnownedStaleMergeStamp(store, taskId);
    // FNXC:Workspace 2026-06-21-23:40 (Phase C U1, KTD2):
    // Dashboard merge button (UI-only mode). A workspace-mode task routes through
    // the ENGINE per-repo merge loop `landWorkspaceTask` (each sub-repo lands on its
    // own LOCAL integration ref, no push) instead of throwing — manual merge works in
    // Phase C (user decision). U0's R7 throw is replaced here by routing; the engine
    // chokepoint + store.mergeTask/aiMergeTask keep throwing as defense-in-depth.
    const mergeTask = await store.getTask(taskId).catch(() => null);
    // FNXC:Workspace 2026-06-22-09:30 (Phase C review B10): use the exported `isWorkspaceTask`
    // (the engine/CLI canonical predicate) instead of re-inlining the workspaceWorktrees check.
    const isWorkspaceMerge = !!mergeTask && isWorkspaceTask(mergeTask);
    if (isWorkspaceMerge) {
      const workspaceResult = await withWorkspaceMergeDispatchLease(store, taskId, (workspaceDispatchFence) =>
        landWorkspaceTask(store, mergeTask!, cwd, {
          agentStore,
          workspaceDispatchFence,
          manual: true,
          // FNXC:GrokCliRouting 2026-07-15-10:17: UI-only has no engine PluginRunner.
          pluginRunner: undefined,
        }),
      );
      const latest = await store.getTask(taskId).catch(() => mergeTask!);
      /*
      FNXC:Workspace 2026-08-15-04:22:
      `finalized`, not `allLanded`, is the UI-only merge signal. A blocked finalize is already
      parked, so never return merged/confirmed metadata for it; expose its reason instead.
      */
      const landedSha = workspaceResult.repos.find((r) => r.status === "landed")?.landedSha;
      const workspaceMerged = workspaceResult.allLanded && workspaceResult.finalized;
      return {
        task: latest ?? mergeTask!,
        branch: getTaskBranchName(taskId),
        merged: workspaceMerged,
        mergeConfirmed: workspaceMerged || undefined,
        commitSha: workspaceMerged ? landedSha : undefined,
        worktreeRemoved: false,
        branchDeleted: false,
        error: workspaceMerged
          ? undefined
          : workspaceResult.finalizeBlockedReason ?? "partial workspace land — see task log",
      };
    }

    const settings = await store.getSettings();
    if (getMergeStrategy(settings) === "pull-request") {
      const githubClient = new GitHubClient();
      const outcome = await processPullRequestMergeTask(
        store,
        cwd,
        taskId,
        githubClient,
        getTaskMergeBlocker,
      );
      const task = await store.getTask(taskId);
      return {
        task,
        branch: getTaskBranchName(taskId),
        merged: outcome === "merged",
        worktreeRemoved: false,
        branchDeleted: false,
        error: outcome === "waiting" ? "pull request not ready" : undefined,
      };
    }

    const streamedMergeLog = new StreamedLogBuffer(
      (line) => logSink.log(line, "merge"),
      STREAM_LOG_FLUSH_IDLE_MS,
    );

    try {
      return await runAiMerge(store, cwd, taskId, {
        agentStore,
        onAgentText: (delta) => streamedMergeLog.push(delta),
        // FNXC:GrokCliRouting 2026-07-15-10:17: UI-only has no engine PluginRunner.
        pluginRunner: undefined,
      });
    } finally {
      streamedMergeLog.flush();
      streamedMergeLog.dispose();
    }
  };

  // ── MissionAutopilot + MissionExecutionLoop: mission lifecycle ────
  //
  // Created inline for UI-only mode (engine doesn't start with --no-engine).
  // In engine mode, the engine is passed to createServer which derives these.
  //
  /*
   * FNXC:SqliteFinalRemoval 2026-06-26-13:05:
   * In backend mode (PostgreSQL), store.getMissionStore() throws because
   * MissionStore has not been converted to the async path yet — it requires a
   * synchronous SQLite Database handle (store.db), which throws
   * "SQLite Database is not available in backend mode". This used to crash the
   * entire `fn dashboard` boot, blocking the UI entirely.
   *
   * Catch the error and degrade to undefined, mirroring InProcessRuntime's
   * graceful-degrade pattern (engine/src/runtimes/in-process-runtime.ts:401-413).
   * The proxy objects handed to createServer (below, around the UI-only-mode
   * createServer call) already route through `missionAutopilotImpl?` /
   * `missionExecutionLoopImpl?` optional chaining, so undefined disables
   * mission lifecycle features without breaking dashboard boot. Mission
   * autopilot / execution loop will re-enable once MissionStore is fully
   * converted to the async Drizzle path.
   */
  let missionStore: import("@fusion/core").MissionStore | undefined;
  try {
    // FNXC:MissionStore 2026-06-27-16:15:
    // MissionAutopilot + MissionExecutionLoop are coupled to the sync EventEmitter
    // MissionStore. In PG backend mode getMissionStore() returns the AsyncMissionStore
    // (CRUD-only); guard with instanceof and skip autopilot/loop init — mission
    // lifecycle stays degraded in PG (mirrors InProcessRuntime).
    const resolvedMissionStore = store.getMissionStore();
    missionStore = resolvedMissionStore instanceof MissionStore ? resolvedMissionStore : undefined;
  } catch (msErr) {
    if (store.isBackendMode()) {
      logSink.log(
        `MissionStore unavailable (backend mode); mission autopilot disabled: ${
          msErr instanceof Error ? msErr.message : msErr
        }`,
        "engine",
      );
    } else {
      // In SQLite mode, an unexpected failure here is a real bug — surface it
      // via the log sink but still degrade rather than crashing dashboard boot.
      logSink.log(
        `MissionStore init failed; mission autopilot disabled: ${
          msErr instanceof Error ? msErr.message : msErr
        }`,
        "engine",
      );
    }
    missionStore = undefined;
  }
  const missionAutopilotImpl: MissionAutopilot | undefined = missionStore
    ? new MissionAutopilot(store, missionStore)
    : undefined;
  const missionExecutionLoopImpl: MissionExecutionLoop | undefined = missionStore
    ? new MissionExecutionLoop({
        taskStore: store,
        missionStore,
        missionAutopilot: {
          notifyValidationComplete: async (
            featureId: string,
            _status: "passed" | "failed" | "blocked" | "error",
          ) => {
            if (missionAutopilotImpl) {
              const feature = missionStore?.getFeature(featureId);
              if (feature?.taskId) {
                await missionAutopilotImpl.handleTaskCompletion(feature.taskId);
              }
            }
          },
        },
        rootDir: cwd,
        // FNXC:MissionValidationEvidence 2026-10-04-22:32:
        // Dashboard-owned validation resolves GitLab from this task store, not
        // from a process-global client, preserving the project evidence fence.
        validationEvidenceProvider: new LandedValidationEvidenceProvider(undefined, createDashboardMissionForgeReader({
          githubClient: new GitHubClient(),
          getGitLabClient: async () => {
            const resolved = await resolveGitLabClient(store);
            return resolved.ok ? resolved.client : undefined;
          },
        })),
      })
    : undefined;

  // ── Auth & model wiring ────────────────────────────────────────────
  // AuthStorage manages OAuth/API-key credentials (stored in ~/.fusion/agent/auth.json).
  // ModelRegistry discovers available models from configured providers.
  // Passing these to createServer enables the dashboard's Authentication
  // tab (login/logout) and Model selector.
  /*
  FNXC:AuthRefresh 2026-06-13-22:46:
  Dashboard status polling, model discovery, and execution-facing auth reads must share the engine auth store so expired Claude OAuth credentials refresh once and legacy Claude/Codex credentials keep working.
  */
  const authStorage = createFusionAuthStorage();
  const modelRegistry = await createFusionModelRegistry(authStorage);
  hydrateGrokApiKeyFromUserSettings((message) => logSink.warn(message, "extensions"));
  const dashboardAuthStorage = wrapAuthStorageWithApiKeyProviders(authStorage, modelRegistry);

  // PackageManager may be used for skills adapter even if extension loading fails.
  // packageManager.resolve() walks installed npm/git/local pi packages and is
  // the slowest step in this section — show an accurate TUI status so users
  // don't think "starting agents" is stuck.
  if (tui) tui.setLoadingStatus(DASHBOARD_STARTUP_STATUS.loadingExtensions);
  let packageManager: DefaultPackageManager | undefined;
  try {
    // Resolve extension paths from pi settings packages (npm, git, local).
    // This picks up extensions like @howaboua/pi-glm-via-anthropic that
    // register custom providers (e.g. glm-5.1) via registerProvider().
    const agentDir = getPackageManagerAgentDir();
    packageManager = new DefaultPackageManager({
      cwd,
      agentDir,
      settingsManager: createReadOnlyProviderSettingsView(cwd, agentDir) as unknown as SettingsManager,
    });
    const resolvedPaths = await phaseTime("packageManager.resolve", () => packageManager!.resolve(), logPhase);
    const packageExtensionPaths = resolvedPaths.extensions
      .filter((r) => r.enabled)
      .map((r) => r.path);

    /*
    FNXC:FasterStartup 2026-07-14-23:55:
    Claude / Droid / Llama extension toggles all read the same global settings
    document. One getSettings() replaces three sequential store reads on the
    dashboard extension critical path.
    */
    let claudeCliPaths: string[] = [];
    let droidCliPaths: string[] = [];
    let llamaCppPaths: string[] = [];
    try {
      const globalSettings = await store.getGlobalSettingsStore().getSettings();
      const claude = resolveClaudeCliExtensionPaths(globalSettings);
      setCachedClaudeCliResolution(claude.resolution);
      if (claude.warning) {
        console.warn(`[extensions] pi-claude-cli: ${claude.warning}`);
      }
      claudeCliPaths = claude.paths;

      const droid = resolveDroidCliExtensionPaths(globalSettings);
      setCachedDroidCliResolution(droid.resolution);
      if (droid.warning) {
        console.warn(`[extensions] droid-cli: ${droid.warning}`);
      }
      droidCliPaths = droid.paths;

      const llama = resolveLlamaCppExtensionPaths(globalSettings);
      setCachedLlamaCppResolution(llama.resolution);
      if (llama.warning) {
        console.warn(`[extensions] llama-cpp: ${llama.warning}`);
      }
      llamaCppPaths = llama.paths;
    } catch (err) {
      console.warn(
        `[extensions] Unable to evaluate CLI extension settings: ${err instanceof Error ? err.message : String(err)}`,
      );
      setCachedClaudeCliResolution(null);
      setCachedDroidCliResolution(null);
      setCachedLlamaCppResolution(null);
    }

    // Always inject the cli's own extension (`@runfusion/fusion`) so its
    // `fn_*` tools register globally even when the user hasn't run
    // `pi install npm:@runfusion/fusion`. Without this, agent chat with
    // pi-claude-cli has no fn_* tools at all.
    const selfExtension = resolveSelfExtension();
    const selfExtensionPaths = selfExtension.status === "ok" ? [selfExtension.path] : [];
    if (selfExtension.status !== "ok") {
      logSink.warn(`[extensions] self: ${selfExtension.reason}`, "extensions");
    }
    // Propagate self-extension path to engine so createFnAgent sessions
    // (chat, refine, mission, etc.) also load fn_* tools, not just the
    // dashboard's extension runtime.
    setHostExtensionPaths(selfExtensionPaths);

    /*
    FNXC:FasterStartup 2026-09-06-05:22:
    Extension discovery loads third-party extension modules and awaits each factory
    SERIALLY (pi's loadExtensionsInternal loops `await factory(api)`), so one slow
    factory -- a CLI cold-start probe, a network call -- stalls every extension
    behind it, and the worst case is bounded by nothing this process controls.
    Measured 2026-09-06: this phase took 399,809ms (6m40s) under heavy disk
    contention while every other startup phase finished under 1.5s, leaving the
    dashboard pinned on "Loading extensions...". Bound it like the model-registry
    refresh below: on timeout the catch path builds an empty extension runtime and
    boot continues degraded (no extension-provided providers) rather than never
    reaching "Starting engine...".

    Scope of the fix, stated honestly: this covers an await-stalled phase. In the
    measured incident a 5s probe timeout inside that phase also failed to fire on
    schedule, which points at event-loop starvation (a large synchronous module
    compile) rather than an await -- and no timer, including this one, can preempt
    that. Root-causing the starvation is separate, still-open work; this bound is
    the floor that keeps an await-stalled boot from being unrecoverable.
    */
    // Load all enabled extensions: Fusion/Pi filesystem-discovered + package-resolved.
    const extensionsResult = await boundedPhaseTime("discoverAndLoadExtensions", () => discoverAndLoadExtensions(
      [
        ...selfExtensionPaths,
        ...getEnabledPiExtensionPaths(cwd),
        ...packageExtensionPaths,
        ...claudeCliPaths,
        ...droidCliPaths,
        ...llamaCppPaths,
      ],
      cwd,
      join(cwd, ".fusion", "disabled-auto-extension-discovery"),
    ), logPhase, EXTENSION_DISCOVERY_TIMEOUT_MS);

    for (const { path, error } of extensionsResult.errors) {
      logSink.log(`Failed to load ${path}: ${error}`, "extensions");
    }

    for (const { name, config, extensionPath } of extensionsResult.runtime.pendingProviderRegistrations) {
      try {
        modelRegistry.registerProvider(name, config);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logSink.log(`Failed to register provider from ${extensionPath}: ${message}`, "extensions");
      }
    }

    extensionsResult.runtime.pendingProviderRegistrations = [];
    /*
    FNXC:ModelRegistry 2026-07-21-17:15:
    Unbounded modelRegistry.refresh() left the TUI on "Loading extensions…" forever when a remote
    catalog fetch hung. Bound the post-extension refresh so dashboard startup always continues.
    */
    await refreshFusionModelRegistry(modelRegistry, {
      log: (message) => logSink.log(message, "extensions"),
    });
    projectPiXaiModelsToGrokCli(modelRegistry, (message) => logSink.warn(message, "extensions"));

    try {
      const globalSettings = await store.getGlobalSettingsStore().getSettings();
      await registerCustomProviders(
        modelRegistry,
        globalSettings.customProviders,
        (message) => logSink.log(message, "custom-providers"),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logSink.warn(`Failed to load custom providers from global settings: ${message}`, "custom-providers");
    }

  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logSink.log(`Failed to discover extensions: ${message}`, "extensions");
    if (error instanceof StartupPhaseTimeoutError) {
      // Say what was lost, not just that a timer fired: providers contributed by
      // extensions (Claude/Droid/llama.cpp CLI runtimes) are absent for this boot.
      logSink.warn(
        "Extension discovery exceeded its startup budget; continuing without extension-provided providers. Restart to retry.",
        "extensions",
      );
    }
    createExtensionRuntime();
    await refreshFusionModelRegistry(modelRegistry, {
      log: (message) => logSink.log(message, "extensions"),
    });
    projectPiXaiModelsToGrokCli(modelRegistry, (message) => logSink.warn(message, "extensions"));
  }

  void syncStartupModels({
    getSettings: () => store.getSettings(),
    authStorage: dashboardAuthStorage,
    modelRegistry,
    log: (scope, message) => logSink.log(message, scope),
  });

  registerHandler(store, "settings:updated", ({ settings, previous }) => {
    if (peerExchangeService) {
      void store.getGlobalSettingsStore().getSettings().then((globalSettings) => {
        peerExchangeService?.updateGlobalSettings(globalSettings);
      }).catch(() => undefined);
    }
    const currentProviders = settings.customProviders;
    const previousProviders = previous.customProviders;
    if (JSON.stringify(currentProviders ?? []) === JSON.stringify(previousProviders ?? [])) {
      return;
    }

    void reregisterCustomProviders(
      modelRegistry,
      previousProviders,
      currentProviders,
      (message) => logSink.log(message, "custom-providers"),
    ).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      logSink.log(`Failed to refresh custom providers: ${message}`, "custom-providers");
    });
  });

  // ── Skills adapter for skills discovery and execution toggling ─────────────
  //
  // Create the skills adapter using the same DefaultPackageManager instance
  // that was set up earlier for extension resolution.
  const pluginSkillCache = new Map<
    string,
    { enabledKey: string; skills: ReturnType<PluginLoader["getPluginSkills"]> }
  >();
  const getProjectScopedPluginSkills = async (rootDir: string, resolvedProjectStore?: TaskStore): Promise<ReturnType<PluginLoader["getPluginSkills"]>> => {
    const normalizedRootDir = pathResolve(rootDir);
    /*
     * FNXC:PluginSkillsPostgres 2026-07-14-23:45:
     * Skill discovery must use the backend-aware project store resolved by the
     * dashboard route. Direct PluginStore/TaskStore construction enters the
     * removed SQLite runtime under PostgreSQL (VAL-REMOVAL-005).
     */
    const targetStore = resolvedProjectStore ?? (normalizedRootDir === pathResolve(store.getRootDir()) ? store : undefined);
    if (!targetStore) return [];
    const stateStore = targetStore.getPluginStore();
    await stateStore.init();
      const enabledPlugins = await stateStore.listPlugins({ enabled: true });
      const enabledKey = enabledPlugins
        .map((plugin) => `${plugin.id}:${plugin.updatedAt}`)
        .sort()
        .join("\0");
      const cached = pluginSkillCache.get(normalizedRootDir);
      if (cached?.enabledKey === enabledKey) {
        return cached.skills;
      }
      if (enabledPlugins.length === 0) {
        const skills: ReturnType<PluginLoader["getPluginSkills"]> = [];
        pluginSkillCache.set(normalizedRootDir, { enabledKey, skills });
        return skills;
      }

      if (!store) {
        return [];
      }
      /*
       * FNXC:PluginSkills 2026-07-10-00:00:
       * Same-root skill discovery must reuse the dashboard daemon's active PluginLoader; request-scoped loaders are only for other project roots and are stopped after metadata collection to avoid leaking plugin side effects or SQLite handles.
       */
      if (normalizedRootDir === pathResolve(store.getRootDir())) {
        const enabledIds = new Set(enabledPlugins.map((plugin) => plugin.id));
        const skills = pluginLoader.getPluginSkills().filter((entry) => enabledIds.has(entry.pluginId));
        pluginSkillCache.set(normalizedRootDir, { enabledKey, skills });
        return skills;
      }

      const scopedPluginStore = targetStore.getPluginStore();
      const scopedPluginLoader = new PluginLoader({
        pluginStore: scopedPluginStore,
        taskStore: targetStore,
        persistRuntimeState: false,
      });
      try {
        await scopedPluginStore.init();
        const { errors } = await scopedPluginLoader.loadAllPlugins();
        if (errors > 0) {
          logSink.warn(`Project-scoped plugin skill loading for ${normalizedRootDir} had ${errors} error(s)`, "plugins");
        }
        const skills = scopedPluginLoader.getPluginSkills();
        pluginSkillCache.set(normalizedRootDir, { enabledKey, skills });
        return skills;
      } finally {
        await scopedPluginLoader.stopAllPlugins();
      }
  };

  const skillsAdapter = packageManager
    ? createSkillsAdapter({
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dashboard's resolve() uses a looser onMissing signature than pi's DefaultPackageManager
        packageManager: packageManager as any,
        getPackageManager: createProjectScopedPackageManagerFactory(getPackageManagerAgentDir()),
        getSettingsPath: (rootDir: string) => getProjectSettingsPath(rootDir),
        /*
         * FNXC:PluginSkills 2026-07-10-00:00:
         * `fn dashboard` can start outside the managed project whose Skills view is being served. Resolve plugin skill contributions with a PluginStore scoped to the requesting rootDir so project_plugin_states, not the daemon root, decides which plugin:<id> skills appear.
         */
        getPluginSkills: getProjectScopedPluginSkills,
      })
    : undefined;

  async function disposeAsync(): Promise<void> {
    if (disposed) return;
    disposed = true;
    /*
    FNXC:CloudLink 2026-08-24-00:05:
    Programmatic dispose() must stop Cloud Link presence so a Quick Tunnel and
    heartbeat timer cannot outlive the dashboard backend.
    */
    await stopCloudLinkPresence().catch(() => undefined);

    // Clear pending debounce timer
    if (tuiRefreshDebounceTimer) {
      clearTimeout(tuiRefreshDebounceTimer);
      tuiRefreshDebounceTimer = null;
    }

    // Stop TUI if active
    if (tui) {
      // FNXC:DashboardShutdown 2026-06-28-00:00:
      // Silence (do NOT releaseConsole) before stopping the TUI. tui.stop()
      // leaves the alt-screen and restores the user's shell prompt; releasing
      // console here would re-point console.* at that restored shell, so the
      // engine/mesh/dev-server logs emitted during the slow teardown that
      // follows painted over the recovered prompt — the "TUI keeps rendering
      // after q" regression. We are exiting; drop teardown output instead.
      // FUSION_DEBUG_SHUTDOWN still surfaces per-step timing on stderr.
      logSink.silence();
      await tui.stop();
    }

    for (const { target, event, handler } of handlers) {
      target.off(event, handler);
    }
    handlers.length = 0;
    /* FNXC:PostgresDashboardLifecycle 2026-07-14-19:10: Teardown runs in reverse ownership order and is fully awaited before process.exit, so engines stop before their shared PostgreSQL backend and no pool shutdown is fire-and-forget. */
    for (const callback of disposeCallbacks.splice(0).reverse()) {
      try {
        await callback();
      } catch (error) {
        logSink.warn(`Dashboard dispose callback failed: ${error instanceof Error ? error.message : String(error)}`, "dashboard");
      }
    }
  }

  const dispose = (): void => {
    void disposeAsync();
  };

  /*
  FNXC:PostgresDashboardLifecycle 2026-07-14-22:07:
  Dispose secondary stores first, explicitly close the cwd TaskStore so its watcher and timers stop, then invoke the startup factory shutdown that releases the remaining backend resources. The exported dispose path must await every stage.
  */
  disposeCallbacks.push(async () => {
    clearHostTaskStores();
    await closeProjectStores();
    await store?.close();
    if (dashboardBackendShutdown) {
      await dashboardBackendShutdown().catch(() => undefined);
    }
  });

  // ── createServer: deferred until engine is conditionally started ────
  //
  // In engine mode, pass the engine so createServer derives subsystem
  // options (onMerge, automationStore, missionAutopilot, etc.) automatically.
  // In UI-only mode, no engine — pass individual proxy objects instead.
  //
  let app: ReturnType<typeof createServer>;

  // ── Mesh networking: peer exchange + mDNS discovery ──────────────────
  //
  // peerExchangeService: periodically syncs peer info with connected nodes
  // centralCoreForMesh: CentralCore for discovery/node lifecycle (may differ from centralCoreForEngine)
  // localNodeIdForMesh: tracks the local node ID for cleanup on shutdown
  //
  let peerExchangeService: PeerExchangeService | null = null;
  let centralCoreForMesh: CentralCore | null = null;
  let localNodeIdForMesh: string | undefined;

  // Start the AI engine unless the caller explicitly requested a UI-only process.
  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  A requested `--inspect` that never bound is a fatal condition, not a warning. Measured on this host,
  Node logs `Starting inspector on <host>:<port> failed: address already in use` and then keeps running
  with exit code 0 and does NOT auto-increment, so a debug session that silently did not start is
  indistinguishable from a healthy boot. Detection keys on `inspector.url()`, never on a log scan.

  This sits below the store on purpose: unlike the port guard it has no `store:open` symptom to avoid,
  and a store is what lets the refusal leave a `dashboard:inspector-port-refused` run-audit row. It is
  still above every engine lane (`startAll()` is inside the `!noEngine` block below), and it runs for a
  `--no-engine` dashboard too.
  */
  try {
    await assertInspectorPortHealthy(opts.assertInspectorDeps);
  } catch (error) {
    if (error instanceof InspectorPortUnavailableError) {
      logSink.error(error.message, "dashboard");
      void emitBoundedRunAudit(store, {
        agentId: "dashboard-boot",
        runId: `dashboard-inspector-${process.pid}`,
        domain: "database",
        mutationType: "dashboard:inspector-port-refused",
        target: "dashboard",
        metadata: {
          port: error.requestedPort,
          host: error.host,
          holderPid: error.holder?.pid ?? null,
          outcome: "refused",
        },
      }, { log: { warn: (message) => logSink.warn(message, "dashboard") } });
      await releaseEngineClaim();
      engineClaimGuard = null;
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }

  if (tui) tui.setLoadingStatus(DASHBOARD_STARTUP_STATUS.startingEngine);
  /*
  FNXC:PlatformHandoff 2026-12-10-16:51 (RUFU-227):
  Dashboard-command install of the platform-defect target-store capability. The dashboard hosts
  the chat planning toolset regardless of engine state, so the resolver is installed even under
  --no-engine: a chat-session platformDefect create must reach the same cached resolver the
  engine lanes use, never boot one per call (FN-7956). InProcessRuntime.start() installs the
  same equivalently-cached resolver idempotently for engine-only processes.
  */
  installEnginePlatformTargetResolver();
  if (!noEngine) {
    // ── ProjectEngineManager: uniform engine lifecycle for all projects ──
    //
    // Every registered project gets an identical ProjectEngine with the
    // full subsystem set (Scheduler, Triage, Executor, auto-merge, PR
    // monitor, notifier, cron, settings listeners). No project is special.
    //
    const githubClient = new GitHubClient();

    const centralCoreForEngine = await phaseTime("centralCore.init (await)", () => centralCoreInitPromise!, logPhase);

    try {
      registerGithubTrackingHook?.();
    } catch {
      // Some tests partially mock @fusion/dashboard and omit this export.
    }

    const resolvedCliPackageVersion = getCliPackageVersion(import.meta.url);
    const cliPackageVersion = isUnresolvedCliPackageVersion(resolvedCliPackageVersion) ? undefined : resolvedCliPackageVersion;

    /*
    FNXC:FasterStartup 2026-07-14-23:55:
    Serve parity: inject the dashboard-booted TaskStore so ensureEngine(cwd)
    reuses the same PostgreSQL pool instead of factory-booting a second store.
    ProjectEngineManager only applies this store when the project's working
    directory matches the store root (multi-project safety).
    */
    const engineManager: ProjectEngineManager = new ProjectEngineManager(centralCoreForEngine, {
      cliPackageVersion,
      getMergeStrategy,
      processPullRequestMerge: (s, wd, taskId, signal) =>
        processPullRequestMergeTask(s, wd, taskId, githubClient, getTaskMergeBlocker, signal),
      createGroupPr: createGroupPrCallback(githubClient),
      syncGroupPr: syncGroupPrCallback(githubClient),
      /*
      FNXC:PrMergeAutoMerge 2026-08-09-10:59:
      Dashboard-managed engines bind this resolver to their own TaskStore; the
      dashboard boot store is not a safe proxy for every registered project.
      */
      createPrNodeGithubOps: (taskStore) => createPrNodeGithubOps(githubClient, {
        isNativeAutoMergeEnabled: async () => (await taskStore.getSettings()).githubNativeAutoMerge === true,
      }),
      prReconcileGithubOps: createPrReconcileGithubOps(githubClient),
      getTaskMergeBlocker,
      externalTaskStore: store,
    });

    /*
    FNXC:BoundedShutdown 2026-11-23-10:05 (RUFU-928):
    Hand the shutdown census its engine count here, at the point the manager exists. A `Map.size` read, so
    the ceiling can take it without awaiting; UI-only mode never reaches this line and keeps the null probe.
    */
    liveSessionCountProbe = () => engineManager.getAllEngines().size;

    // Start engines for all registered projects in the background. The
    // on-access fast path (server's onProjectFirstAccessed) and the
    // reconciliation loop below both cover correctness, so awaiting here
    // just blocks the TUI on the slowest project's git/state init.
    void engineManager.startAll().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      logSink.warn(`Background engine startup failed: ${message}`, "dashboard");
    });

    /*
    FNXC:BuildProvenance 2026-11-01-03:23 (RUFU-359):
    THIS is the boot surface the operator actually runs — the live deployment is started by the
    supervised watchdog as `bin.js dashboard --host 0.0.0.0`, not by `fusion daemon`. A fix that only
    landed on the daemon path would be invisible exactly where the staleness was measured.

    Same non-blocking contract as `runDaemon`: fire-and-forget, below the boot store (which is the
    audit sink), and measuring `import.meta.url` — the module actually loaded — never a cwd.
    Two dashboard-specific facts belong here:
    - In TTY mode the TUI repaints the console, so this line may be transient on screen; the
      `build:provenance-stale` audit row is the durable record. That is why no second UI surface
      (panel, badge, banner) was added.
    - `logSink` is the file's single diagnostic funnel (TUI in a terminal, `console.*` headless) and
      the adjacent engine-startup failure logs on the `"dashboard"` channel, so the provenance line
      joins the same stream the operator already reads instead of racing the TUI on raw stdout.
    A package-installed copy stays silent via core's installation-ownership guard; no override
    resolver is passed.
    */
    void reportBuildProvenance({
      artifactPath: fileURLToPath(import.meta.url),
      sink: store,
      log: { warn: (message) => logSink.warn(message, "dashboard") },
    }).catch(() => undefined);

    let hybridExecutor: HybridExecutor | undefined = undefined;

    engineManager.startReconciliation();

    // Backfill Claude Code skills for all registered projects. No-op when
    // pi-claude-cli isn't configured; non-blocking to protect startup latency.
    void (async () => {
      try {
        if (!centralCoreForEngine) return;
        const projects = await centralCoreForEngine.listProjects();
        ensureClaudeSkillsForAllProjectsOnStartup(
          projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
        );
      } catch (err) {
        logSink.log(
          `Claude skill reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
          "engine",
        );
      }
    })();

    peerExchangeService = new PeerExchangeService(centralCoreForEngine);
    centralCoreForMesh = centralCoreForEngine;

    // Hybrid gate, cwd project registration, and peer exchange settings are
    // independent — run them in parallel.
    const [hybridGate, cwdRegistered] = await phaseTime("engine: hybridGate + cwdRegister + peerExchange", () => Promise.all([
      shouldUseHybridExecutor(centralCoreForEngine),
      ensureCwdProjectRegistered({
        cwd,
        central: centralCoreForEngine,
        logPrefix: "dashboard",
        /*
         * FNXC:CliProjectOnboarding 2026-07-03-03:45:
         * Bare `fusion` / `fn` / `fn dashboard` / `fusion dashboard` must NOT auto-register the CWD as
         * a project. Auto-registration silently created a project for whatever directory the dashboard
         * happened to launch from. Instead: use the CWD project only if it is ALREADY registered,
         * otherwise start with no CWD project and let the dashboard prompt the operator through
         * onboarding (ProjectOverview "Add your first project" -> SetupWizard). Operators who want the
         * CWD registered can still run `fn init`.
         */
        autoRegister: false,
      }).catch(() => undefined as Awaited<ReturnType<typeof ensureCwdProjectRegistered>> | undefined),
      (async () => {
        try {
          peerExchangeService!.start();
          const globalSettings = await store.getGlobalSettingsStore().getSettings();
          peerExchangeService!.updateGlobalSettings(globalSettings);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logSink.warn(`Failed to start peer exchange service: ${message}`, "dashboard");
        }
      })(),
    ]), logPhase);

    logSink.log(
      `hybrid executor gate: enabled=${hybridGate.enabled} reason=${hybridGate.reason}`,
      "dashboard",
    );

    /*
    FNXC:HybridExecutorBoot 2026-09-26-02:49:
    RUFU-322: this awaited `initialize()` used to be the release blocker for the migration holding
    server. Its rationale — "only runs when hybridGate.enabled, which requires multi-node, so it is
    rare" — is false for an operator who force-enables the executor with FUSION_HYBRID_EXECUTOR=1:
    `initialize()` walks every registered project serially and boots a scoped TaskStore per project,
    and it sat above the `migrationHoldingServer.close()` + `app.listen()` boundary, so the holding
    server kept the operator's port and answered every `/api/` route with 503 "Fusion is starting
    (database migration may be in progress)" while no migration ran.

    Shipped shape: construct the executor synchronously and assign it here, so `createServer` wires it
    and the isolation-transition route can gate on readiness, then background the boot exactly like
    `engineManager.startAll()` above. Port release no longer depends on per-project runtime boot;
    `HybridExecutor.whenReady()` carries the one consumer that needs loaded runtimes.
    */
    if (hybridGate.enabled) {
      hybridExecutor = new HybridExecutor(centralCoreForEngine);
      const bootedExecutor = hybridExecutor;
      void (async () => {
        try {
          await phaseTime("engine: HybridExecutor.initialize (background)", async () => {
            await bootedExecutor.initialize();
          }, logPhase);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logSink.warn(`HybridExecutor initialization failed: ${message}`, "engine");
        }
      })();
    }

    // cwd engine warmup: must complete before createServer.
    //
    // server.ts derives a stack of subsystem defaults from `options.engine` —
    // onMerge, automationStore, missionAutopilot, missionExecutionLoop,
    // heartbeatMonitor, selfHealingManager, routineStore, routineRunner. These
    // defaults are captured at route-construction time (closure-bound), so we
    // cannot lazily fill them in after listen(). Unscoped HTTP/webhook traffic
    // (e.g. GitHub/Stripe routine webhooks, automation routes with scope=
    // global, mission autopilot recovery) depends on them.
    //
    // An earlier iteration race-d this against a 3s deadline; that traded
    // correctness for startup speed and meant slow cold-starts handed
    // undefined engine to createServer, silently degrading those endpoints
    // for the first multi-second window. We now await fully — the
    // duplicate-runtime issue that previously made this 7s+ is gone (see
    // hybrid-executor-gate change), so warmup typically runs in ~3-5s with
    // engineManager.startAll() already in flight in parallel.
    //
    // FNXC:FasterStartup 2026-07-14-23:55: Do not reintroduce Promise.race with
    // a deadline. Defer non-route-critical work inside ProjectEngine.start instead.
    const cwdEngine = cwdRegistered
      ? await phaseTime(
          "engine: ensureEngine(cwd)",
          () =>
            /*
             * FNXC:EngineStatusTruth 2026-11-07-14:20 (RUFU-496):
             * `fn dashboard` must always reach `listen()`. A cold start that threw used to be swallowed
             * here with only a log line, which left the host serving a board whose engine state could not
             * be explained afterwards. The shared helper keeps the soft failure, logs on this host's own
             * sink, and leaves the manager's attempt terminal with a named reason the status payload
             * reports as `start-failed`; `engineManager.startAll()` above already armed reconciliation to
             * retry the project under its capped backoff.
             */
            warmUpProjectEngine(engineManager, cwdRegistered.id, {
              host: "dashboard",
              onWarning: (message) => logSink.warn(message, "engine"),
            }),
          logPhase,
        )
      : undefined;

    /*
    FNXC:DevTunnel 2026-08-19-04:45:
    Surface the operator's own remote tunnel in the system panel too. Its URL previously existed only
    in the dashboard's Settings UI and the /remote/status route, so a terminal user running headless
    — the exact case a tunnel is for — had no way to read the address their Fusion was reachable at.
    Subscribing beats polling: the manager already pushes status, including the transition to null
    when the tunnel stops, which must clear the row rather than strand a dead URL on screen.
    */
    for (const engine of engineManager.getAllEngines().values()) {
      const tunnelManager = engine.getRemoteTunnelManager?.();
      if (!tunnelManager) continue;
      tunnelManager.subscribeStatus((status) => {
        const url = typeof status?.url === "string" && status.url.length > 0 ? status.url : undefined;
        if (url === remoteTunnelUrl) return;
        remoteTunnelUrl = url;
        applyTunnelUrl?.();
      });
    }

    // Get the trigger scheduler from any running engine
    for (const engine of engineManager.getAllEngines().values()) {
      const ts = engine.getHeartbeatTriggerScheduler();
      if (ts) {
        triggerScheduler = ts;
        break;
      }
    }

    // FNXC:ExtensionHostStoreWarmup 2026-07-18-19:20:
    // Pre-populate setHostTaskStore for all registered projects from already-
    // running ProjectEngine TaskStores, so extension API tools (fn_task_update,
    // fn_task_delete, etc.) find a cached store and never fall through to
    // createTaskStoreForBackend (which times out creating a second pool).
    // Reuses each engine's existing TaskStore directly — no new PG boot needed.
    void (async () => {
      try {
        const projects = await centralCoreForEngine.listProjects();
        // Skip cwd — its store is already injected at line 928.
        const nonCwd = projects.filter((p) => p.path !== cwd);
        for (const p of nonCwd) {
          try {
            const engine = engineManager.getEngine(p.id);
            if (!engine) continue;
            setHostTaskStore(p.path, engine.getTaskStore());
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            logSink.warn(`Failed to warm extension store for ${p.name} (${p.path}): ${msg}`, "extension");
          }
        }
        if (nonCwd.length > 0) {
          logSink.log(`Warmed extension host stores for ${nonCwd.length} project(s)`, "extension");
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logSink.warn(`Failed to list projects for store warmup: ${msg}`, "extension");
      }
    })();

    disposeCallbacks.push(async () => {
      if (hybridExecutor) {
        /*
        FNXC:HybridExecutorBoot 2026-09-26-02:49:
        RUFU-322: `shutdown()` self-bounds its wait for an in-flight project boot
        (`shutdownInitWaitTimeoutMs`, default 5s) and rejects when a boot is still running after that,
        so it can report an incomplete stop but never a hang. This callback must not forward that
        rejection: it would skip the engine and central-core teardown queued behind it.

        FNXC:BoundedShutdown 2026-11-23-09:15 (RUFU-928):
        Each of these three is now reached through `timeShutdownStep` under the SAME label the shutdown
        closure repeats it with, which is what makes "a step reachable from two call sites runs exactly
        once" true. Before this, this callback and the shutdown closure both ran all three, doubling their
        worst-case wall clock against a ceiling that had no idea they were the same work. The label the
        dispose path claims is also the precise name a ceiling record needs - `disposeAsync` timing out
        would say far less than `engineManager.stopAll` hanging.
        */
        await timeShutdownStep("hybridExecutor.shutdown", async () => {
          try {
            await hybridExecutor!.shutdown();
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            logSink.warn(`HybridExecutor shutdown incomplete: ${message}`, "engine");
          }
        });
      }
      /*
      FNXC:RemoteAccess 2026-09-01-02:54:
      shutdown() runs disposeAsync() BEFORE its own engineManager.stopAll(), so this is the call that
      actually reaches the tunnels first — the restart intent has to be threaded here too, or the
      handover never happens and the operator's public URL dies on every Restart anyway.

      FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
      A planned recycle (FUSION_RECYCLE_EXIT_CODE) is a supervised respawn exactly like a restart
      request: the tunnels are handed over, not killed.
      */
      await timeShutdownStep("engineManager.stopAll", () =>
        engineManager.stopAll({ supervisedRestart: shutdownExitCode === FUSION_RESTART_EXIT_CODE || shutdownExitCode === FUSION_RECYCLE_EXIT_CODE }),
      );
      await timeShutdownStep("closeCentralCore", () =>
        closeCentralCoreBestEffort(centralCoreForEngine, "dispose cleanup"),
      );
    });

    // Ensure plugin loading has completed before pluginLoader is handed off
    // to createServer — routes derived from getPluginRoutes() rely on it.
    await phaseTime("pluginLoadingPromise (await)", () => pluginLoadingPromise, logPhase);

    // ── CLI Agent Executor: hub resolver + session transport ─────────────
    //
    // The hook route validates a per-session token against the project's live
    // TelemetryHub; resolve it from that project's engine. The cli-sessions
    // transport (REST + WS attach) is supplied from the cwd project's runtime
    // (the canonical single-project surface) when the experimental flag is on.
    //
    const cliAgentHubResolver = (projectId: string | undefined, _sessionId: string) => {
      const engine = projectId ? engineManager.getEngine(projectId) : cwdEngine;
      return engine?.getCliAgentRuntime()?.bundle.hub;
    };
    /*
    FNXC:CliChatRecall 2026-08-19-11:08:
    Per-session memory-recall handle for the /api/cli-agent/memory-recall route
    (RUFU-128). Resolves to the engine runtime bundle's memoryRecall slice
    (token validation + session existence + recall service); undefined when the
    cli-agent executor feature is off or the recall wiring is absent.
    */
    const cliAgentMemoryRecallResolver = (projectId: string | undefined, _sessionId: string) => {
      const engine = projectId ? engineManager.getEngine(projectId) : cwdEngine;
      return engine?.getCliAgentRuntime()?.bundle.memoryRecall;
    };
    const cwdCliAgentRuntime = cwdEngine?.getCliAgentRuntime();
    const cliSessionTransport = cwdCliAgentRuntime
      ? {
          manager: cwdCliAgentRuntime.bundle.manager,
          store: cwdCliAgentRuntime.bundle.store,
          ticketStore: new AttachTicketStore(),
          attributionLog: new CliInputAttributionLog(),
          confirmAdvance: new CliConfirmAdvanceRegistry(),
          relaunch: new CliRelaunchRegistry(),
        }
      : undefined;

    /*
    FNXC:GrokCliRouting 2026-07-15-10:17:
    Pass the real engine PluginRunner (getRuntimeById) into createServer — never the bare PluginLoader. Chat, plugin setup/reload, workflow templates, and PR conflict resolution all read options.pluginRunner; the loader lacks getRuntimeById and historically produced the misleading "bundled Grok CLI runtime" error. Omit onMerge so server.ts derives engine.onMerge (semaphore + this.getPluginRunner()).
    */
    app = createServer(store, {
      engine: cwdEngine,
      engineManager,
      cliAgentHubResolver,
      cliAgentMemoryRecallResolver,
      cliSessionTransport,
      hybridExecutor,
      centralCore: centralCoreForEngine,
      authStorage: dashboardAuthStorage,
      modelRegistry,
      automationStore,
      pluginStore,
      pluginLoader,
      pluginRunner: cwdEngine?.getPluginRunner?.(),
      ensureBundledPluginInstalled: ensureBundledPluginInstalledCallback,
      onProjectFirstAccessed: (projectId: string) => engineManager.onProjectAccessed(projectId),
      onProjectRegistered: ({ path }) => {
        maybeInstallClaudeSkillForNewProject(path);
      },
      onApiKeySaved: async (providerId: string) => {
        if (providerId !== "opencode" && providerId !== "opencode-go") {
          return undefined;
        }
        return await handleOpencodeGoApiKeySaved(
          dashboardAuthStorage,
          store,
          modelRegistry,
          (scope, message) => logSink.log(message, scope),
        );
      },
      getClaudeCliExtensionStatus: () => {
        const r = getCachedClaudeCliResolution();
        if (!r) return null;
        if (r.status === "ok") {
          return { status: "ok", path: r.path, packageVersion: r.packageVersion };
        }
        if (r.status === "not-installed") {
          return { status: "not-installed" };
        }
        return { status: r.status, reason: r.reason };
      },
      getDroidCliExtensionStatus: () => {
        const r = getCachedDroidCliResolution();
        if (!r) return null;
        if (r.status === "ok") {
          return { status: "ok", path: r.path, packageVersion: r.packageVersion };
        }
        if (r.status === "not-installed") {
          return { status: "not-installed" };
        }
        return { status: r.status, reason: r.reason };
      },
      getLlamaCppExtensionStatus: () => {
        const r = getCachedLlamaCppResolution();
        if (!r) return null;
        if (r.status === "ok") {
          return { status: "ok", path: r.path, packageVersion: r.packageVersion };
        }
        if (r.status === "not-installed") {
          return { status: "not-installed" };
        }
        return { status: r.status, reason: r.reason };
      },
      onUseClaudeCliToggled: (_prev, next) => {
        if (!next) return;
        void (async () => {
          try {
            if (!centralCoreForEngine) return;
            const projects = await centralCoreForEngine.listProjects();
            ensureClaudeSkillsForAllProjectsOnStartup(
              projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
            );
          } catch (err) {
            logSink.log(
              `Claude skill backfill on toggle failed: ${err instanceof Error ? err.message : String(err)}`,
              "engine",
            );
          }
        })();
      },
      onUseDroidCliToggled: (_prev, next) => {
        if (next) {
          logSink.log("Droid CLI enabled — restart required for full effect", "extensions");
        }
      },
      skillsAdapter,
      https: loadTlsCredentialsFromEnv(),
      daemon: dashboardAuthToken ? { token: dashboardAuthToken } : undefined,
      noAuth: opts.noAuth,
      runtimeLogger,
      systemControl: systemControlForServer,
      systemLogs: systemLogsForServer,
    });

    const shutdown = async (signal: NodeJS.Signals) => {
      // Second signal (user mashing q/Ctrl+C because the first didn't exit) —
      // force an immediate exit rather than being swallowed by the guard.
      if (shutdownInProgress) process.exit(shutdownExitCode);
      shutdownInProgress = true;
      /*
      FNXC:BoundedShutdown 2026-11-23-08:55 (RUFU-928):
      The declared teardown sequence, so a ceiling that engages mid-sequence can name what it skipped.
      Only unconditional steps are declared: naming `closeDashboardListener` (a restart-only step) as
      abandoned on a plain SIGTERM would be a false claim about work that was never owed. `disposeAsync`
      is declared as the step it is, and the engine/executor/core teardown it performs is declared by the
      same labels the shutdown closure repeats, which is what makes those repeats no-ops.
      */
      const ceilingReason: ShutdownCeilingReason = signal === "SIGINT" ? "sigint" : "sigterm";
      const ceiling = ensureShutdownCeiling(
        "dashboard",
        [
          "logShutdownDiagnostics",
          "disposeAsync",
          "stopAllDevServers",
          "hybridExecutor.shutdown",
          "engineManager.stopAll",
          "peerExchangeService.stop",
          "mesh.stopDiscovery",
          "mesh.setNodeOffline",
          "stopCloudLinkPresence",
          "closeCentralCore",
        ],
        ceilingReason,
      );

      /*
      FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
      Release the database engine claim first, so a restart that follows a clean shutdown is not refused by
      the lease its own predecessor is still holding. A kill -9 never reaches this line and self-releases
      through the lease TTL instead.
      */
      try {
        await releaseEngineClaim();
      } finally {
        engineClaimGuard = null;
      }

      // FNXC:BoundedShutdown 2026-11-23-10:15 (RUFU-928): the shared census every launch shape now
      // uses; this used to be one copy-pasted block per shutdown closure.
      const handleCensus = describeActiveHandleCensus();
      if (handleCensus) logSink.log(`active handles at shutdown: ${handleCensus}`, "dashboard");

      /*
      FNXC:BoundedShutdown 2026-11-23-10:10 (RUFU-928):
      The diagnostics read is now a bounded step rather than a bare await. It queries the whole board
      (`listTasks` plus `countActiveTasks`), so before this it was the FIRST thing a shutdown did and a
      saturated database could hold the process open there, before a single teardown step had even started -
      the least informative shape a hang can have. Same read, same order, now inside its own budget and named
      in the journal, so a stall here is attributable to the diagnostics rather than to whatever came next.
      */
      await timeShutdownStep("logShutdownDiagnostics", () => logShutdownDiagnostics(signal));
      await timeShutdownStep("disposeAsync", () => disposeAsync());
      stopDiagnosticInterval();

      // Tear down user-project dev-server children (and their process groups)
      // before exiting. server.close() is not awaited on this exit path, so
      // its `close` listener that does the same cleanup may not run in time.
      await timeShutdownStep("stopAllDevServers", () => stopAllDevServers());

      /*
      FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
      Release the HTTP listener on a RESTART exit only. The port is the interface the restart contract is
      written against — `/api/system/restart` answers 202 and the browser reloads — so a replacement that
      cannot rebind the requested port turns a working restart into a manual kill. A plain shutdown keeps the
      behavior it has always had (the comment above is load-bearing there): nothing else about the teardown
      order changes.

      FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
      A planned recycle (FUSION_RECYCLE_EXIT_CODE) releases the listener for the same reason: the
      replacement child is spawned immediately and must be able to rebind the requested port.
      */
      if (shutdownExitCode === FUSION_RESTART_EXIT_CODE || shutdownExitCode === FUSION_RECYCLE_EXIT_CODE) {
        await timeShutdownStep("closeDashboardListener", async () => {
          const released = await closeDashboardListener(dashboardListener);
          if (!released) {
            logSink.warn(`Dashboard listener did not close within ${DASHBOARD_LISTENER_CLOSE_TIMEOUT_MS}ms — the replacement retries the bind until the port is free`, "dashboard");
          }
        });
      }

      if (hybridExecutor) {
        await timeShutdownStep("hybridExecutor.shutdown", () => hybridExecutor!.shutdown());
      }

      // Stop all project engines uniformly
      /*
      FNXC:RemoteAccess 2026-09-01-02:54:
      Tell the engine manager WHY we are exiting. `shutdownExitCode` is FUSION_RESTART_EXIT_CODE only
      when requestSelfRestart set it, so it is the honest local signal for "a supervisor will relaunch
      us" — unlike the inherited FUSION_RESTART_SUPERVISED env var. Remote tunnels are handed over
      instead of killed on that path; a real container stop still tears them down.

      FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
      FUSION_RECYCLE_EXIT_CODE is the same class of intent (a supervisor WILL relaunch, immediately),
      so the handover applies to it too.
      */
      await timeShutdownStep("engineManager.stopAll", () =>
        engineManager.stopAll({ supervisedRestart: shutdownExitCode === FUSION_RESTART_EXIT_CODE || shutdownExitCode === FUSION_RECYCLE_EXIT_CODE }),
      );

      // Stop peer exchange service
      if (peerExchangeService) {
        await timeShutdownStep("peerExchangeService.stop", () => peerExchangeService!.stop());
      }

      // Stop mDNS discovery and set local node offline
      if (centralCoreForMesh && localNodeIdForMesh) {
        await timeShutdownStep("mesh.stopDiscovery", () => {
          centralCoreForMesh!.stopDiscovery();
        });
        await timeShutdownStep("mesh.setNodeOffline", async () => {
          await centralCoreForMesh!.updateNode(localNodeIdForMesh!, { status: "offline" });
        });
      }

      await timeShutdownStep("stopCloudLinkPresence", () => stopCloudLinkPresence());

      await timeShutdownStep("closeCentralCore", () =>
        closeCentralCoreBestEffort(centralCoreForEngine, `shutdown (${signal})`),
      );

      /*
      FNXC:BoundedShutdown 2026-11-23-09:00 (RUFU-928):
      `finish` replaces the bare `process.exit(shutdownExitCode)`. On a clean teardown it exits with the
      same code through the same lazily-read `shutdownExitCode`, so the restart contract is untouched; on a
      teardown with anything still outstanding it engages the ceiling first, which writes the durable
      record and the operator's one line before exiting. Anything still awaiting below this point is a step
      the ceiling gave up on, and it is named there rather than being silently truncated.
      */
      await ceiling.orchestrator.finish(ceilingReason);
    };
    claimLossShutdown = (exitCode) => {
      shutdownExitCode = exitCode;
      void shutdown("SIGTERM");
    };
    if (pendingClaimLossExitCode !== null) {
      const exitCode = pendingClaimLossExitCode;
      pendingClaimLossExitCode = null;
      claimLossShutdown?.(exitCode);
    }
    /*
    FNXC:SystemPanel 2026-07-12-11:00:
    Bind the System panel restart request to the real graceful-shutdown path.
    The short delay lets the HTTP 202 response flush before teardown starts.

    FNXC:SystemPanel 2026-11-13-02:10 (RUFU-513):
    The refusal leg used to be `!supervised`, i.e. "a supervising parent will respawn us or the request is
    refused". It is now the boot-time `restartMode`, so a host nobody supervises still accepts the request
    and hands the restart to the exit-choke self-respawn. Coalescing (`restartScheduled`, plus the
    `shutdownInProgress` fast-path inside `shutdown`) and the `FUSION_RESTART_EXIT_CODE` contract are
    unchanged: one accepted request still schedules exactly one teardown.
    */
    requestSelfRestart = (reason: string) => {
      if (restartMode === "none" || shutdownInProgress || restartScheduled) return false;
      restartScheduled = true;
      const handOff = restartMode === "self-respawn" ? "self-restart re-exec" : "supervised respawn";
      logSink.log(`restart requested (${reason}) — shutting down for ${handOff}`, "dashboard");
      shutdownExitCode = FUSION_RESTART_EXIT_CODE;
      setTimeout(() => {
        void shutdown("SIGTERM");
      }, 300);
      return true;
    };
    bindDevSourceRestart(centralCoreForEngine, () => engineManager.beginDrain());
    registerHandler(process, "SIGINT", () => void shutdown("SIGINT"));
    registerHandler(process, "SIGTERM", () => void shutdown("SIGTERM"));
    /*
    FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
    The supervisor's planned-recycle request. SIGUSR2 flips the single-writer shutdown exit code to
    FUSION_RECYCLE_EXIT_CODE and runs the SAME guarded shutdown (hard-exit watchdog and the second-signal
    escape hatch are unchanged — a second signal still force-exits with whatever code is current), so
    the parent records a recycle rather than a crash and respawns with the re-attach marker. An
    unsupervised host ignores it: there is no parent to re-attach, and the self-respawn restart contract
    stays with FUSION_RESTART_EXIT_CODE alone.
    */
    registerHandler(process, "SIGUSR2", () => {
      if (shutdownInProgress) return;
      if (!supervisedHost) {
        logSink.log("recycle requested (SIGUSR2) but no live supervising parent — ignoring", "dashboard");
        return;
      }
      logSink.log("planned recycle requested by supervisor (SIGUSR2) — shutting down for a re-attach respawn", "dashboard");
      shutdownExitCode = FUSION_RECYCLE_EXIT_CODE;
      void shutdown("SIGUSR2");
    });

    // Ignore SIGHUP so the dashboard survives SSH session disconnects.
    // Without this, SIGHUP (sent when the controlling terminal closes) kills
    // the process silently — the exit handler tries to log to the now-dead
    // PTY and the write is lost.
    registerHandler(process, "SIGHUP", () => {
      logSink.log("Received SIGHUP (terminal disconnected) — ignoring", "dashboard");
    });
  } else {
    // UI-only mode: no engine, and no agent runtime either — see FNXC:HeartbeatOwnership 2026-11-11-00:07

    // ── Mesh networking for UI-only mode ─────────────────────────────────
    //
    // In UI-only mode we don't use the engine's CentralCore, so create a separate
    // instance for peer exchange and mDNS discovery.
    //
    try {
      centralCoreForMesh = new CentralCore(undefined, { asyncLayer: dashboardLayer });
      await centralCoreForMesh.init();

      peerExchangeService = new PeerExchangeService(centralCoreForMesh);
      peerExchangeService.start();
      const globalSettings = await store.getGlobalSettingsStore().getSettings();
      peerExchangeService.updateGlobalSettings(globalSettings);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logSink.warn(`Failed to initialize mesh networking: ${message}`, "dashboard");
    }

    /*
    FNXC:HeartbeatOwnership 2026-11-11-00:07 (step 0 of the process-split rollback):
    A `--no-engine` host used to build its own HeartbeatMonitor + HeartbeatTriggerScheduler for its cwd
    project. Driving agents does not need an in-process monitor: an assignment, a comment, and a schedule
    are all DATABASE rows, and the process that owns the project's engine (its per-machine singleton)
    consumes them. What the duplicate monitor actually did was fight the real owner. Measured on
    production 2026-11-10/11 with a `--no-engine` UI process beside a `fn serve` engine host on one
    PostgreSQL: six durable RunFusion agents were woken by BOTH processes in the same hour (agent-ce645ede
    5 runs from the engine, 7 from the UI), 10 of the UI process's 17 runs ended `terminated` because each
    host reaped the other's live run at the 120 s stale threshold, and each of those runs cost ~1M input
    tokens — on the process whose entire purpose was to keep its event loop free.

    The UI-only host therefore hosts no agent runtime. Three consequences a later reader must keep:
    - Agent CONFIGURATION is unaffected: cadence, prompt, procedure, and model live in the agent row,
      which the engine owner reads. Nothing about editing agents moves.
    - Agent CONTROL from this host must refuse by name (`agent-runtime-not-hosted-here`), not write a run
      row it cannot drive. `hasHeartbeatExecutor` in the dashboard already models a missing executor.
    - Removing this composition is not sufficient on its own: `heartbeat-run-ownership.ts` is what keeps
      any two hosts sharing one database from reaping each other's runs.
    */
    logSink.log(
      "UI-only host: durable-agent heartbeat runtime not started (engine-owned). Agent configuration still applies; wakes are driven by the process that owns the project's engine.",
      "engine",
    );

    // Ensure plugin loading has completed before pluginLoader is handed off
    // to createServer — routes derived from getPluginRoutes() rely on it.
    await phaseTime("pluginLoadingPromise (await)", () => pluginLoadingPromise, logPhase);

    // UI-only mode: no engine, pass individual proxy objects to createServer.
    //
    // FNXC:DashboardStartup 2026-06-20-23:39:
    // Dashboard development mode still needs a running engine by default; only the explicit `--no-engine` flag should produce a UI-only process so local and dev startup paths match user expectations.
    /*
    FNXC:GrokCliRouting 2026-07-15-10:17:
    UI-only mode has no ProjectEngine PluginRunner. Pass pluginRunner undefined (not pluginLoader) so Grok auto-derive surfaces dual-remediation instead of getRuntimeById TypeError. Plugin management routes that need reloadPlugin degrade via optional chaining on options.pluginRunner.

    FNXC:PluginRoutes 2026-07-22-09:55:
    createPluginRouter still mounts plugin-defined HTTP routes from pluginLoader when pluginRunner is undefined. Do not pass pluginLoader as pluginRunner here — that reintroduces the Grok getRuntimeById TypeError — and do not skip pluginLoadingPromise; CE /sessions and /artifacts depend on the loaded plugin route table.
    */
    /*
    FNXC:EngineAvailability 2026-11-12-16:14 (RUFU-938):
    This branch deliberately passes NO `engineManager`, and that is the correct half of the
    "UI-only dashboard says the engine is down" fix — not the bug. A `--no-engine` host owns no
    engine manager because it hosts no engine runtime at all (see the FNXC:HeartbeatOwnership note
    above: driving agents belongs to the process that holds the project's engine singleton). Handing
    it a manager would make `POST /api/engine/start` callable here, and a UI-only process starting a
    second engine for a project another process already owns is the exact destruction of a working
    split deployment this card exists to prevent.

    So the truthfulness is fixed on the read side instead: `createServer` answers `/api/health` and
    `/api/engine/status` from manager-free evidence (the engine singleton's loopback presence plus the
    running-agent count of already-open stores — see
    `packages/dashboard/src/engine-presence.ts`), and the start route keeps refusing.
    */
    app = createServer(store, {
      onMerge: uiOnlyOnMerge,
      centralCore: centralCoreForMesh ?? undefined,
      authStorage: dashboardAuthStorage,
      modelRegistry,
      automationStore,
      missionAutopilot: {
        watchMission: (missionId: string) => missionAutopilotImpl?.watchMission(missionId),
        unwatchMission: (missionId: string) => missionAutopilotImpl?.unwatchMission(missionId),
        isWatching: (missionId: string) => missionAutopilotImpl?.isWatching(missionId) ?? false,
        getAutopilotStatus: (missionId: string) => missionAutopilotImpl!.getAutopilotStatus(missionId),
        checkAndStartMission: (missionId: string) => missionAutopilotImpl?.checkAndStartMission(missionId) ?? Promise.resolve(),
        recoverStaleMission: (missionId: string) => missionAutopilotImpl?.recoverStaleMission(missionId) ?? Promise.resolve(),
        start: () => missionAutopilotImpl?.start(),
        stop: () => missionAutopilotImpl?.stop(),
      },
      missionExecutionLoop: {
        recoverActiveMissions: () => missionExecutionLoopImpl?.recoverActiveMissions() ?? Promise.resolve({ recoveredCount: 0 }),
        isRunning: () => missionExecutionLoopImpl?.isRunning() ?? false,
      },
      /*
      FNXC:HeartbeatOwnership 2026-11-11-00:07: no monitor is constructed here any more, so the proxy is
      absent rather than a wrapper around a reference that is never assigned — the old `!`-asserted proxy
      threw a TypeError the moment a route called it. Route handlers key off `hasHeartbeatExecutor`, which is
      exactly the "this host does not run agents" signal they are already built to handle.
      */
      heartbeatMonitor: undefined,
      pluginStore,
      pluginLoader,
      pluginRunner: undefined,
      ensureBundledPluginInstalled: ensureBundledPluginInstalledCallback,
      onProjectRegistered: ({ path }) => {
        maybeInstallClaudeSkillForNewProject(path);
      },
      onApiKeySaved: async (providerId: string) => {
        if (providerId !== "opencode" && providerId !== "opencode-go") {
          return undefined;
        }
        return await handleOpencodeGoApiKeySaved(
          dashboardAuthStorage,
          store,
          modelRegistry,
          (scope, message) => logSink.log(message, scope),
        );
      },
      getClaudeCliExtensionStatus: () => {
        const r = getCachedClaudeCliResolution();
        if (!r) return null;
        if (r.status === "ok") {
          return { status: "ok", path: r.path, packageVersion: r.packageVersion };
        }
        if (r.status === "not-installed") {
          return { status: "not-installed" };
        }
        return { status: r.status, reason: r.reason };
      },
      getDroidCliExtensionStatus: () => {
        const r = getCachedDroidCliResolution();
        if (!r) return null;
        if (r.status === "ok") {
          return { status: "ok", path: r.path, packageVersion: r.packageVersion };
        }
        if (r.status === "not-installed") {
          return { status: "not-installed" };
        }
        return { status: r.status, reason: r.reason };
      },
      getLlamaCppExtensionStatus: () => {
        const r = getCachedLlamaCppResolution();
        if (!r) return null;
        if (r.status === "ok") {
          return { status: "ok", path: r.path, packageVersion: r.packageVersion };
        }
        if (r.status === "not-installed") {
          return { status: "not-installed" };
        }
        return { status: r.status, reason: r.reason };
      },
      onUseClaudeCliToggled: (_prev, next) => {
        if (!next) return;
        void (async () => {
          try {
            if (!centralCoreForMesh) return;
            const projects = await centralCoreForMesh.listProjects();
            ensureClaudeSkillsForAllProjectsOnStartup(
              projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
            );
          } catch (err) {
            logSink.log(
              `Claude skill backfill on toggle failed: ${err instanceof Error ? err.message : String(err)}`,
              "engine",
            );
          }
        })();
      },
      onUseDroidCliToggled: (_prev, next) => {
        if (next) {
          logSink.log("Droid CLI enabled — restart required for full effect", "extensions");
        }
      },
      skillsAdapter,
      https: loadTlsCredentialsFromEnv(),
      daemon: dashboardAuthToken ? { token: dashboardAuthToken } : undefined,
      noAuth: opts.noAuth,
      runtimeLogger,
      systemControl: systemControlForServer,
      systemLogs: systemLogsForServer,
    });
  }

  // UI-only mode: simplified shutdown handlers (no engine components)
  if (noEngine) {
    const devShutdown = async (signal: NodeJS.Signals) => {
      // Second signal (user mashing q/Ctrl+C because the first didn't exit) —
      // force an immediate exit rather than being swallowed by the guard.
      if (shutdownInProgress) process.exit(shutdownExitCode);
      shutdownInProgress = true;
      // FNXC:BoundedShutdown 2026-11-23-09:05 (RUFU-928): the same single authority as engine mode, under
      // its own launch shape so a ceiling row says which shape hung. Only the steps this shape actually
      // runs are declared; there is no engine or executor to stop here.
      const ceilingReason: ShutdownCeilingReason = signal === "SIGINT" ? "sigint" : "sigterm";
      const ceiling = ensureShutdownCeiling(
        "dashboard-ui-only",
        [
          "logShutdownDiagnostics",
          "stopCloudLinkPresence",
          "disposeAsync",
          "stopAllDevServers",
          "peerExchangeService.stop",
          "mesh.stopDiscovery",
          "mesh.setNodeOffline",
          "closeCentralCore",
        ],
        ceilingReason,
      );

      // FNXC:BoundedShutdown 2026-11-23-10:15 (RUFU-928): the shared census every launch shape now
      // uses; this used to be one copy-pasted block per shutdown closure.
      const handleCensus = describeActiveHandleCensus();
      if (handleCensus) logSink.log(`active handles at shutdown: ${handleCensus}`, "dashboard");

      // FNXC:BoundedShutdown 2026-11-23-10:10 (RUFU-928): bounded like its engine-mode twin - the full-board
      // diagnostics read must not be the one unbounded await standing at the front of a shutdown.
      await timeShutdownStep("logShutdownDiagnostics", () => logShutdownDiagnostics(signal));
      await timeShutdownStep("stopCloudLinkPresence", () => stopCloudLinkPresence());
      await timeShutdownStep("disposeAsync", () => disposeAsync());
      stopDiagnosticInterval();
      if (triggerScheduler) triggerScheduler.stop();

      // Tear down user-project dev-server children (and their process groups)
      // before exiting. process.exit below skips server.close()'s cleanup hook.
      await timeShutdownStep("stopAllDevServers", () => stopAllDevServers());

      // FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513): same restart-gated listener release as the
      // engine-mode shutdown above, so a self-restart hands the port back on both listen shapes. A plain
      // UI-only shutdown is unchanged.
      if (shutdownExitCode === FUSION_RESTART_EXIT_CODE) {
        await timeShutdownStep("closeDashboardListener", async () => {
          const released = await closeDashboardListener(dashboardListener);
          if (!released) {
            logSink.warn(`Dashboard listener did not close within ${DASHBOARD_LISTENER_CLOSE_TIMEOUT_MS}ms — the replacement retries the bind until the port is free`, "dashboard");
          }
        });
      }

      // Stop peer exchange service
      if (peerExchangeService) {
        await timeShutdownStep("peerExchangeService.stop", () => peerExchangeService!.stop());
      }

      // Stop mDNS discovery and set local node offline
      if (centralCoreForMesh && localNodeIdForMesh) {
        await timeShutdownStep("mesh.stopDiscovery", () => {
          centralCoreForMesh!.stopDiscovery();
        });
        await timeShutdownStep("mesh.setNodeOffline", async () => {
          await centralCoreForMesh!.updateNode(localNodeIdForMesh!, { status: "offline" });
        });
      }

      if (centralCoreForMesh) {
        await timeShutdownStep("closeCentralCore", () =>
          closeCentralCoreBestEffort(centralCoreForMesh!, `dev shutdown (${signal})`),
        );
      }

      await ceiling.orchestrator.finish(ceilingReason);
    };
    /*
    FNXC:SystemPanel 2026-07-12-11:00: System panel restart binding for
    UI-only mode — same contract as the engine-mode shutdown above, including the
    RUFU-513 rule that the gate is `restartMode` (not `supervised`) so a
    self-respawn host in UI-only mode restarts exactly like an engine-mode one.
    */
    requestSelfRestart = (reason: string) => {
      if (restartMode === "none" || shutdownInProgress || restartScheduled) return false;
      restartScheduled = true;
      const handOff = restartMode === "self-respawn" ? "self-restart re-exec" : "supervised respawn";
      logSink.log(`restart requested (${reason}) — shutting down for ${handOff}`, "dashboard");
      shutdownExitCode = FUSION_RESTART_EXIT_CODE;
      setTimeout(() => {
        void devShutdown("SIGTERM");
      }, 300);
      return true;
    };
    if (centralCoreForMesh) {
      bindDevSourceRestart(centralCoreForMesh, () => {
        triggerScheduler?.stop();
      });
    }
    registerHandler(process, "SIGINT", () => void devShutdown("SIGINT"));
    registerHandler(process, "SIGTERM", () => void devShutdown("SIGTERM"));
    /*
    FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
    UI-only mode: same planned-recycle contract as the engine-mode handler above — SIGUSR2 sets the
    recycle exit code and runs the same guarded shutdown; an unsupervised host ignores it.
    */
    registerHandler(process, "SIGUSR2", () => {
      if (shutdownInProgress) return;
      if (!supervisedHost) {
        logSink.log("recycle requested (SIGUSR2) but no live supervising parent — ignoring", "dashboard");
        return;
      }
      logSink.log("planned recycle requested by supervisor (SIGUSR2) — shutting down for a re-attach respawn", "dashboard");
      shutdownExitCode = FUSION_RECYCLE_EXIT_CODE;
      void devShutdown("SIGUSR2");
    });

    // Ignore SIGHUP so the dashboard survives SSH session disconnects
    registerHandler(process, "SIGHUP", () => {
      logSink.log("Received SIGHUP (terminal disconnected) — ignoring", "dashboard");
    });
  }

  // ── Event-loop lag tracer (debug aid) ──
  // Polls every 50ms and logs whenever the loop was blocked by >150ms since
  // the previous tick. Pinpoints which synchronous operation is hogging the
  // event loop during startup. Disabled unless FUSION_TRACE_EL_LAG is set
  // to a file path (writes to that file with raw timestamps so log output
  // doesn't pollute the analysis).
  if (process.env.FUSION_TRACE_EL_LAG) {
    const lagPath = process.env.FUSION_TRACE_EL_LAG;
    const fs = await import("node:fs");
    const lagStream = fs.createWriteStream(lagPath, { flags: "w" });
    const LAG_THRESHOLD_MS = 150;
    const POLL_MS = 50;
    const traceStart = performance.now();
    let last = traceStart;
    setInterval(() => {
      const now = performance.now();
      const delta = now - last - POLL_MS;
      last = now;
      if (delta > LAG_THRESHOLD_MS) {
        const tSinceStart = Math.round(now - traceStart);
        lagStream.write(`t+${tSinceStart}ms: blocked ${Math.round(delta)}ms\n`);
      }
    }, POLL_MS).unref();
  }

  /*
  FNXC:MigrationHoldingPage 2026-07-17-12:30:
  Release the boot-window holding server before binding the real server on the
  same port. The close is awaited so the ports never race; the holding page
  keeps polling through the swap and reloads into the real dashboard.
  */
  if (migrationHoldingServer) {
    await migrationHoldingServer.close();
  }
  const server = app.listen(selectedPort, selectedHost);
  dashboardListener = server;

  /*
  FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
  Bind-collision policy depends on WHO this process is. An ordinary launch keeps the long-standing ephemeral
  rebind: a second dashboard on a busy port is a convenience case, and the warn line plus a changed URL is
  what an operator expects. A restart REPLACEMENT is different — the operator named that port by launching on
  it, its predecessor is releasing it at this very moment, and an `--inspect` flag means a second dashboard
  cannot even coexist on the same host. So a replacement defends the requested port with a bounded retry and
  then fails loudly; a silent rebind would leave a live dashboard on a port nobody configured while the
  requested port answers for something else. `dev-source-restart.ts` reached the same verdict about an
  inferred port ("a guess, not a fact") and that is why the marker env exists at all.
  */
  const isRestartRespawnChild = process.env[FUSION_RESTART_RESPAWN_CHILD_ENV] === "1";
  let bindRetries = 0;

  server.on("error", async (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      /*
      FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
      Second layer for a promised port. The pre-bind `assertExplicitPortFree` normally refuses earlier,
      so reaching here means the port was free at the probe and gone by the time `app.listen` ran - the
      probe-to-launch window. The old behaviour on exactly this branch was `server.listen(0, host)`, i.e.
      serve on a port nobody configured; for a promised port that is now fatal, and the holder is read
      from the OS socket table at this moment because the pre-bind answer may already be stale.

      A restart-respawn child is NOT in this arm: its probe was deferred (D6) precisely because its
      predecessor is releasing the port, and RUFU-513's bounded ladder below is the shipped fix.
      */
      if (portPolicy === "refuse") {
        const holder = await resolvePortHolder({ port: selectedPort, host: selectedHost });
        logSink.error(formatPortConflictMessage({
          port: selectedPort,
          host: selectedHost,
          source: portLaunchIntent.source,
          holder,
        }), "dashboard");
        void emitBoundedRunAudit(store, {
          agentId: "dashboard-boot",
          runId: `dashboard-explicit-port-${process.pid}`,
          domain: "database",
          mutationType: "dashboard:explicit-port-refused",
          target: "dashboard",
          metadata: {
            port: selectedPort,
            host: selectedHost,
            portSource: portLaunchIntent.source,
            holderPid: holder?.pid ?? null,
            outcome: "refused",
            stage: "listen",
          },
        }, { log: { warn: (message) => logSink.warn(message, "dashboard") } });
        /*
        FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
        The claim was taken further up this boot, and `process.exit` runs no teardown, so hand the lease back
        here: otherwise the operator's very next launch - once they have stopped the holder this message just
        named - is refused by the doomed boot that is still holding it.
        */
        await releaseEngineClaim();
        engineClaimGuard = null;
        process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
        return;
      }
      const action = resolveAddressInUseAction({
        isRespawnChild: isRestartRespawnChild,
        attempt: bindRetries,
        maxAttempts: RESTART_RESPAWN_BIND_MAX_ATTEMPTS,
      });
      if (action === "retry") {
        bindRetries += 1;
        logSink.warn(
          `Port ${selectedPort} is still held by the process being replaced — restart bind attempt ${bindRetries}/${RESTART_RESPAWN_BIND_MAX_ATTEMPTS} in ${RESTART_RESPAWN_BIND_RETRY_MS}ms`,
          "dashboard",
        );
        // Deliberately NOT unref'd: while a replacement waits for the port this timer is often its only
        // active handle, and an unref'd one would let the process exit without ever binding.
        setTimeout(() => server.listen(selectedPort, selectedHost), RESTART_RESPAWN_BIND_RETRY_MS);
        return;
      }
      if (action === "fail-loud") {
        logSink.error(
          `Port ${selectedPort} is still in use after ${RESTART_RESPAWN_BIND_MAX_ATTEMPTS} restart bind attempts — refusing to start on an ephemeral port. Stop whatever is holding ${selectedPort} and relaunch with: fn dashboard`,
          "dashboard",
        );
        await releaseEngineClaim();
        engineClaimGuard = null;
        process.exit(1);
        return;
      }
      server.listen(0, selectedHost);
    } else {
      logSink.error(`Failed to start server: ${err.message}`, "dashboard");
      await releaseEngineClaim();
      engineClaimGuard = null;
      process.exit(1);
    }
  });

  server.on("listening", async () => {
    const actualPort = (server.address() as AddressInfo).port;

    /*
    FNXC:CustomProviders 2026-06-30-00:00:
    Custom provider startup refresh probes user-configured endpoints and can wait on unreachable networks. Kick it off only after the HTTP server is listening so dashboard availability is not gated by per-provider /models timeouts; settings updates re-register refreshed models when the background write lands.
    */
    void refreshAllCustomProviderModels(store, (message) => logSink.log(message, "custom-providers")).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      logSink.warn(`Failed to refresh custom provider models from global settings: ${message}`, "custom-providers");
    });

    if (actualPort !== selectedPort) {
      /*
      FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
      For a promised port this line is an unreachable-invariant failure: every path that could have
      bound a different number now closes or exits before reaching `listening`. Reaching it means a
      future regression reintroduced the silent rebind, and a warn line is exactly how the original
      defect hid, so it is fatal here.
      */
      if (portPolicy === "refuse") {
        logSink.error(
          `Invariant failure: this process bound ${actualPort} although port ${selectedPort} was requested explicitly. Refusing to serve a port nobody configured.`,
          "dashboard",
        );
        await releaseEngineClaim();
        engineClaimGuard = null;
        process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
        return;
      }
      /*
      FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
      The unnamed default keeps its rebind (D1) - RUFU-513 shipped and pinned that verdict - but the
      sentence stops being anonymous. `Port 4040 in use, using 34325 instead` with no holder is the line
      that let four dashboard processes pile up on one database, because nothing in it said what to stop.
      */
      const holder = await resolvePortHolder({ port: selectedPort, host: selectedHost });
      logSink.warn(
        `Port ${selectedPort} in use, using ${actualPort} instead`
        + (holder
          ? ` (port ${selectedPort} is held by pid ${holder.pid}${holder.command ? ` (${holder.command})` : ""}; stop that process or pass --port explicitly to take it back)`
          : ` (holder unknown; run \`ss -ltnp\` to find who holds ${selectedPort})`),
        "dashboard",
      );
    }

    /*
    FNXC:RemoteAccess 2026-08-19-04:00:
    Publish the bound port to the engine so remote tunnels target THIS dashboard. Before this they
    pointed at a hardcoded localhost:4040, so a dashboard on any other port (explicit --port, PORT,
    or the EADDRINUSE rebind just above) tunnelled whatever else owned 4040.
    */
    setLocalDashboardPort(actualPort);
    /*
    FNXC:CloudLink 2026-08-22-00:40:
    Linked instances start a Cloudflare Quick Tunnel to this bound port and
    republish the URL to Cloud Link whenever cloudflared rotates it.
    */
    /*
    FNXC:CloudLink 2026-08-24-00:05:
    Do not publish an unauthenticated dashboard through a public Quick Tunnel.
    */
    if (dashboardAuthToken) {
      void startCloudLinkPresence(actualPort, (message) => logSink.log(message, "cloud-link")).catch((error) => {
        const message = error instanceof Error ? error.message : String(error);
        logSink.warn(`Cloud Link presence failed: ${message}`, "cloud-link");
      });
    } else {
      logSink.log("Skipping public tunnel because dashboard auth is off.", "cloud-link");
    }

    /*
    FNXC:DevTunnel 2026-08-19-04:30:
    Capture the dev tunnel URL as soon as it can arrive, not when the TUI happens to exist. The
    wrapper sends it once, whenever cloudflared publishes — which can land before or after the TUI
    is constructed, and a message with no listener attached is simply lost. Store it here and let
    whichever comes second do the rendering.
    */
    process.on("message", (message: unknown) => {
      const parsed = message as { type?: string; url?: string } | null;
      if (parsed?.type !== DEV_TUNNEL_READY_MESSAGE) return;
      if (typeof parsed.url !== "string" || parsed.url.length === 0) return;
      devTunnelUrl = parsed.url;
      applyTunnelUrl?.();
    });

    /*
    FNXC:DevTunnel 2026-08-19-02:05: report the REAL port to the dev supervisor (no-op without an
    IPC channel, i.e. every non-`pnpm dev` launch). See DEV_SERVER_LISTENING_MESSAGE.

    FNXC:DevTunnel 2026-08-19-03:00: report the resolved auth token too. The supervisor previously
    re-derived it by reading ~/.fusion/settings.json, which is simply the wrong source — the token
    is not necessarily stored there, so `--tunnel` printed "no token yet" while the dashboard's own
    banner printed a working one two lines above. This value IS the token the server installed, so
    there is nothing left to guess. IPC only, parent process only: never logged, never sent onward.
    */
    process.send?.({
      type: DEV_SERVER_LISTENING_MESSAGE,
      port: actualPort,
      host: selectedHost,
      token: dashboardAuthToken,
    });

    // ── mDNS discovery: broadcast presence and listen for other nodes ───────
    //
    // Advertises this node on the local network and discovers other Fusion nodes
    // without requiring manual configuration.
    //
    if (centralCoreForMesh) {
      try {
        const globalSettings = await store.getGlobalSettingsStore().getSettings();
        /*
         * FNXC:NodeDiscovery 2026-07-17-12:00:
         * FN-8202 requires dashboard boot to respect the global LAN discovery
         * opt-out. The explicit discovery API remains an operator override.
         */
        if (globalSettings.localNetworkDiscoveryEnabled === false) {
          logSink.warn("LAN discovery disabled by localNetworkDiscoveryEnabled setting", "dashboard");
        } else {
          await centralCoreForMesh.startDiscovery({
            broadcast: true,
            listen: true,
            serviceType: "_fusion._tcp",
            port: actualPort,
            staleTimeoutMs: 300_000,
          });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logSink.warn(`Failed to start mDNS discovery: ${message}`, "dashboard");
      }
    }

    // ── CentralCore: set local node online ─────────────────────────────────
    //
    // Find the local node and mark it as online now that we know the port.
    //
    if (centralCoreForMesh) {
      try {
        const nodes = await centralCoreForMesh.listNodes();
        const localNode = nodes.find((node) => node.type === "local");
        if (localNode) {
          localNodeIdForMesh = localNode.id;
          await centralCoreForMesh.updateNode(localNode.id, { status: "online" });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logSink.warn(`Failed to set local node online: ${message}`, "dashboard");
      }
    }

    // Compose the user-visible URL. When we're bound to a non-localhost
    // interface (LAN testing), surface the actual host so the URL is
    // usable from another device. Otherwise keep it as `localhost` for
    // the nicer click-to-open experience.
    const displayHost =
      selectedHost === "0.0.0.0" || selectedHost === "::" ? selectedHost : "localhost";
    const baseUrl = `http://${displayHost}:${actualPort}`;
    /*
    FNXC:BearerTokenSink 2026-11-23-10:40 (RUFU-687):
    The launch link used to be hand-built here by appending an encoded token query parameter to the base
    URL, which duplicated the sink rule in a second place: a token-bearing query is a working credential,
    so constructing one outside the sanctioned helper is exactly the shape that put 175 live credentials
    into a `/tmp` watchdog log. It now goes through `launchUrl`, so this site is raw only because `isTTY`
    is true here (the value feeds the interactive TUI system panel), and the guard in
    `scripts/check-bearer-token-sink.mjs` needs no exception for it.
    */
    const tokenizedUrl = launchUrl(baseUrl, dashboardAuthToken, isTTY);

    const updateMessage = formatUpdateMessage(await startupUpdateStatusPromise);

    // ── TTY Mode: Set system info on TUI ───────────────────────────────
    //
    // In TTY mode, we populate the TUI System panel instead of printing
    // the plain-text banner. The TUI provides navigation and real-time
    // log streaming.
    //
    if (isTTY && tui) {
      // Determine engine mode
      const settings = await store.getSettings();
      const engineMode = noEngine ? "no-engine" : settings.enginePaused ? "paused" : "active";
      const startupDurationMs = Date.now() - dashboardStartedAt;

      const systemInfo: SystemInfo = {
        host: displayHost,
        port: actualPort,
        baseUrl,
        authEnabled: Boolean(dashboardAuthToken),
        authToken: dashboardAuthToken,
        tokenizedUrl: dashboardAuthToken ? tokenizedUrl : undefined,
        engineMode,
        fileWatcher: true,
        startTimeMs: dashboardStartedAt,
        startupDurationMs,
      };
      /*
      FNXC:DevTunnel 2026-08-19-04:30:
      `pnpm dev --tunnel` prints its banner to stdout, which a TTY run hands to this TUI — the TUI
      paints over it, so the public URL (the entire point of the flag) was unreadable. Render it in
      the system panel instead, whether the URL arrived before this point or arrives later.
      */
      /*
      FNXC:DevTunnel 2026-08-19-04:45:
      A dev tunnel is the one the operator started by hand, so it wins when both exist; otherwise the
      remote tunnel's URL shows. Either way the panel is where a terminal user can actually read it.
      */
      applyTunnelUrl = () => tui.setSystemInfo({ ...systemInfo, tunnelUrl: devTunnelUrl ?? remoteTunnelUrl });
      applyTunnelUrl();
      tui.setReady(true);
      tui.setSettings({
        ...mapTuiConcurrencySettings(settings),
        autoMerge: settings.autoMerge ?? false,
        mergeStrategy: settings.mergeStrategy ?? "direct",
        pollIntervalMs: settings.pollIntervalMs ?? 60_000,
        enginePaused: settings.enginePaused ?? false,
        globalPause: settings.globalPause ?? false,
        remoteActiveProvider: (settings.remoteActiveProvider as "tailscale" | "cloudflare" | null) ?? null,
        remoteShortLivedEnabled: Boolean(settings.remoteShortLivedEnabled),
        remoteShortLivedTtlMs: Number(settings.remoteShortLivedTtlMs ?? 900_000),
      });

      // Hydrate the TUI memory guard from persisted global settings so the
      // user's previous toggle/threshold survives across dashboard restarts.
      try {
        const globalSettings = await store.getGlobalSettingsStore().getSettings();
        tui.hydrateVitestKillSettings({
          enabled: typeof globalSettings.vitestAutoKillEnabled === "boolean"
            ? globalSettings.vitestAutoKillEnabled
            : undefined,
          thresholdPct: typeof globalSettings.vitestKillThresholdPct === "number"
            ? globalSettings.vitestKillThresholdPct
            : undefined,
        });
      } catch {
        // Fall back to controller defaults if global settings can't be read.
      }

      // Populate initial stats
      const tasks = await store.listTasks({ slim: true, includeArchived: false });
      const counts = new Map<string, number>();
      for (const task of tasks) {
        counts.set(task.column, (counts.get(task.column) ?? 0) + 1);
      }
      const active = await countActiveTasks(store, tasks);
      const agents = await agentStore.listAgents();
      const agentStats = { idle: 0, active: 0, running: 0, error: 0 };
      for (const agent of agents) {
        const state = agent.state as keyof typeof agentStats;
        if (state in agentStats) {
          agentStats[state]++;
        }
      }
      tui.setTaskStats({
        total: tasks.length,
        byColumn: Object.fromEntries(counts),
        active,
        agents: agentStats,
      });

      // Wire interactive-mode data source. CentralCore is shared across
      // dev/non-dev branches via centralCoreForMesh. Per-project TaskStores
      // are cached so repeated panel switches don't re-init SQLite.
      if (centralCoreForMesh) {
        const centralCore = centralCoreForMesh;
        const buildAuthHeaders = (): Record<string, string> => {
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (dashboardAuthToken) {
            headers.Authorization = `Bearer ${dashboardAuthToken}`;
          }
          return headers;
        };
        tui.setInteractiveData({
          listProjects: async () => {
            const projects = await centralCore.listProjects();
            return projects.map((p) => ({ id: p.id, name: p.name, path: p.path }));
          },
          listTasks: async (projectPath: string) => {
            const projectStore = await getProjectStore(projectPath);
            const tasks = await projectStore.listTasks({ slim: true, includeArchived: false });
            // U11 (R18): enrich each task with its resolved column display name
            // + trait flags so the column-blind TUI can map non-legacy columns
            // into its buckets (or the read-only "other" bucket) instead of
            // silently dropping them. The IR cache keeps this O(workflows)
            // rather than O(tasks) DB reads.
            const workflowIrCache = new Map<string | undefined, WorkflowIrColumn[] | null>();
            return Promise.all(
              tasks.map(async (t) => {
                const info = await resolveTaskColumnInfo(projectStore, workflowIrCache, t);
                return {
                  id: t.id,
                  title: t.title,
                  description: t.description ?? "",
                  column: t.column,
                  agentState: (t as { agentState?: string }).agentState,
                  ...(info.columnName !== undefined ? { columnName: info.columnName } : {}),
                  ...(info.columnFlags !== undefined ? { columnFlags: info.columnFlags } : {}),
                };
              }),
            );
          },
          createTask: async (projectPath: string, input: { title: string; description?: string }) => {
            const projectStore = await getProjectStore(projectPath);
            const created = await projectStore.createTask({
              title: input.title,
              description: input.description ?? input.title,
            });
            return {
              id: created.id,
              title: created.title,
              description: created.description ?? "",
              column: created.column,
              agentState: (created as { agentState?: string }).agentState,
            };
          },
          listAgents: async () => {
            const list = await agentStore!.listAgents();
            return list.map((a) => ({
              id: a.id,
              name: a.name,
              state: a.state,
              role: a.role,
              taskId: a.taskId,
              lastHeartbeatAt: a.lastHeartbeatAt,
            }));
          },
          getAgentDetail: async (id: string) => {
            const d = await agentStore!.getAgentDetail(id, 10);
            if (!d) return null;
            return {
              id: d.id,
              name: d.name,
              state: d.state,
              role: d.role,
              taskId: d.taskId,
              lastHeartbeatAt: d.lastHeartbeatAt,
              title: d.title,
              capabilities: [d.role],
              recentRuns: d.completedRuns.slice(0, 10).map((r) => ({
                id: r.id,
                startedAt: r.startedAt,
                endedAt: r.endedAt,
                status: r.status,
                triggerDetail: r.triggerDetail,
                invocationSource: r.invocationSource,
                stdoutExcerpt: r.stdoutExcerpt,
                stderrExcerpt: r.stderrExcerpt,
                resultJson: r.resultJson,
              })),
            };
          },
          updateAgentState: async (id: string, state: string) => {
            await agentStore!.updateAgentState(id, state as Parameters<typeof agentStore.updateAgentState>[1]);
          },
          deleteAgent: async (id: string) => {
            await agentStore!.deleteAgent(id);
          },
          getSettings: async () => {
            const s = await store.getSettings();
            return {
              ...mapTuiConcurrencySettings(s),
              autoMerge: s.autoMerge ?? false,
              mergeStrategy: s.mergeStrategy ?? "direct",
              pollIntervalMs: s.pollIntervalMs ?? 60_000,
              enginePaused: s.enginePaused ?? false,
              globalPause: s.globalPause ?? false,
              remoteActiveProvider: (s.remoteActiveProvider as "tailscale" | "cloudflare" | null) ?? null,
              remoteShortLivedEnabled: Boolean(s.remoteShortLivedEnabled),
              remoteShortLivedTtlMs: Number(s.remoteShortLivedTtlMs ?? 900_000),
              remoteSettingsSnapshot: {
                activeProvider: (s.remoteActiveProvider as "tailscale" | "cloudflare" | null) ?? null,
                tailscaleEnabled: Boolean(s.remoteTailscaleEnabled),
                cloudflareEnabled: Boolean(s.remoteCloudflareEnabled),
                shortLivedEnabled: Boolean(s.remoteShortLivedEnabled),
                shortLivedTtlMs: Number(s.remoteShortLivedTtlMs ?? 900_000),
              },
            };
          },
          updateSettings: async (partial) => {
            // Map SettingsValues subset to the store's Settings type (avoid string->MergeStrategy mismatch).
            const mapped: Record<string, unknown> = {};
            if (partial.maxConcurrent !== undefined) mapped.maxConcurrent = partial.maxConcurrent;
            if (partial.maxWorktrees !== undefined) mapped.maxWorktrees = partial.maxWorktrees;
            if (partial.autoMerge !== undefined) mapped.autoMerge = partial.autoMerge;
            if (partial.mergeStrategy !== undefined) mapped.mergeStrategy = partial.mergeStrategy;
            if (partial.pollIntervalMs !== undefined) mapped.pollIntervalMs = partial.pollIntervalMs;
            if (partial.enginePaused !== undefined) mapped.enginePaused = partial.enginePaused;
            if (partial.globalPause !== undefined) mapped.globalPause = partial.globalPause;
            if (partial.remoteActiveProvider !== undefined) mapped.remoteActiveProvider = partial.remoteActiveProvider;
            if (partial.remoteShortLivedEnabled !== undefined) mapped.remoteShortLivedEnabled = partial.remoteShortLivedEnabled;
            if (partial.remoteShortLivedTtlMs !== undefined) mapped.remoteShortLivedTtlMs = partial.remoteShortLivedTtlMs;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            await store.updateSettings(mapped as any);
          },
          listModels: () => {
            return modelRegistry.getAll().map((m) => ({
              id: m.id,
              name: m.name,
              provider: (m as { provider?: string }).provider ?? "unknown",
              contextWindow: m.contextWindow ?? 0,
            }));
          },
          remote: {
            getSettings: async () => {
              const response = await fetch(`${baseUrl}/api/remote/settings`, { headers: buildAuthHeaders() });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Remote settings request failed: ${response.status}`;
                throw new Error(message);
              }
              const payload = await response.json();
              return {
                activeProvider: (payload?.settings?.remoteActiveProvider as "tailscale" | "cloudflare" | null) ?? null,
                tailscaleEnabled: Boolean(payload?.settings?.remoteTailscaleEnabled),
                cloudflareEnabled: Boolean(payload?.settings?.remoteCloudflareEnabled),
                shortLivedEnabled: Boolean(payload?.settings?.remoteShortLivedEnabled),
                shortLivedTtlMs: Number(payload?.settings?.remoteShortLivedTtlMs ?? 900_000),
              };
            },
            getStatus: async () => {
              const response = await fetch(`${baseUrl}/api/remote/status`, { headers: buildAuthHeaders() });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Remote status request failed: ${response.status}`;
                throw new Error(message);
              }
              return await response.json();
            },
            activateProvider: async (provider: "tailscale" | "cloudflare") => {
              const response = await fetch(`${baseUrl}/api/remote/provider/activate`, {
                method: "POST",
                headers: buildAuthHeaders(),
                body: JSON.stringify({ provider }),
              });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Remote provider activation failed: ${response.status}`;
                throw new Error(message);
              }
            },
            startTunnel: async () => {
              const response = await fetch(`${baseUrl}/api/remote/tunnel/start`, {
                method: "POST",
                headers: buildAuthHeaders(),
              });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Remote start failed: ${response.status}`;
                throw new Error(message);
              }
            },
            stopTunnel: async () => {
              const response = await fetch(`${baseUrl}/api/remote/tunnel/stop`, {
                method: "POST",
                headers: buildAuthHeaders(),
              });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Remote stop failed: ${response.status}`;
                throw new Error(message);
              }
            },
            regeneratePersistentToken: async () => {
              const response = await fetch(`${baseUrl}/api/remote/token/persistent/regenerate`, {
                method: "POST",
                headers: buildAuthHeaders(),
              });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Persistent token regeneration failed: ${response.status}`;
                throw new Error(message);
              }
              const payload = await response.json();
              return {
                token: typeof payload?.token === "string" ? payload.token : undefined,
                maskedToken: typeof payload?.maskedToken === "string" ? payload.maskedToken : undefined,
                tokenType: "persistent" as const,
                expiresAt: null,
              };
            },
            generateShortLivedToken: async (ttlMs: number) => {
              const response = await fetch(`${baseUrl}/api/remote/token/short-lived/generate`, {
                method: "POST",
                headers: buildAuthHeaders(),
                body: JSON.stringify({ ttlMs }),
              });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Short-lived token generation failed: ${response.status}`;
                throw new Error(message);
              }
              const payload = await response.json();
              return {
                token: typeof payload?.token === "string" ? payload.token : undefined,
                maskedToken: typeof payload?.maskedToken === "string" ? payload.maskedToken : undefined,
                tokenType: "short-lived" as const,
                expiresAt: typeof payload?.expiresAt === "string" ? payload.expiresAt : null,
              };
            },
            getRemoteUrl: async (tokenType: "persistent" | "short-lived", ttlMs?: number) => {
              const params = new URLSearchParams({ tokenType });
              if (typeof ttlMs === "number") params.set("ttlMs", String(ttlMs));
              const response = await fetch(`${baseUrl}/api/remote/url?${params.toString()}`, { headers: buildAuthHeaders() });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Remote URL request failed: ${response.status}`;
                throw new Error(message);
              }
              return await response.json();
            },
            getQrPayload: async (tokenType: "persistent" | "short-lived", ttlMs?: number, format?: "text" | "terminal" | "image/svg") => {
              const params = new URLSearchParams({ tokenType });
              if (typeof ttlMs === "number") params.set("ttlMs", String(ttlMs));
              if (format) params.set("format", format);
              const response = await fetch(`${baseUrl}/api/remote/qr?${params.toString()}`, { headers: buildAuthHeaders() });
              if (!response.ok) {
                const payload = await response.json().catch(() => null);
                const message = payload && typeof payload === "object" && "error" in payload
                  ? String((payload as { error: unknown }).error)
                  : `Remote QR request failed: ${response.status}`;
                throw new Error(message);
              }
              return await response.json();
            },
          },
          git: {
            getStatus: (projectPath: string) => buildGitStatus(projectPath),
            listCommits: (projectPath: string, limit?: number) => buildGitCommits(projectPath, limit),
            showCommit: (projectPath: string, sha: string) => buildGitCommitDetail(projectPath, sha),
            listBranches: (projectPath: string) => buildGitBranches(projectPath),
            listWorktrees: (projectPath: string) => buildGitWorktrees(projectPath),
            push: async (projectPath: string) => {
              try {
                const { stdout, stderr } = await execFileAsync("git", ["push"], { cwd: projectPath, maxBuffer: 4 * 1024 * 1024 });
                return { success: true, output: (stdout + stderr).trim() };
              } catch (err) {
                const msg = err instanceof Error ? (err as NodeJS.ErrnoException & { stderr?: string; stdout?: string }).stderr ?? err.message : String(err);
                return { success: false, output: msg.trim() };
              }
            },
            fetch: async (projectPath: string) => {
              try {
                const { stdout, stderr } = await execFileAsync("git", ["fetch"], { cwd: projectPath, maxBuffer: 4 * 1024 * 1024 });
                return { success: true, output: (stdout + stderr).trim() };
              } catch (err) {
                const msg = err instanceof Error ? (err as NodeJS.ErrnoException & { stderr?: string; stdout?: string }).stderr ?? err.message : String(err);
                return { success: false, output: msg.trim() };
              }
            },
          },
          files: {
            listDirectory: (projectPath: string, relativePath: string) =>
              buildFileListDirectory(projectPath, relativePath),
            readFile: (projectPath: string, relativePath: string) =>
              buildFileReadFile(projectPath, relativePath),
          },
          tasks: {
            getTaskDetail: async (projectPath: string, taskId: string): Promise<TaskDetailData | null> => {
              try {
                const projectStore = await getProjectStore(projectPath);
                // getTask loads full data: steps, log, branch, worktree.
                const t = await projectStore.getTask(taskId);
                // Map core StepStatus ("in-progress") → TUI status ("running").
                const steps: TUITaskStep[] = t.steps.map((s, idx) => ({
                  index: idx,
                  name: s.name,
                  status: s.status === "in-progress" ? "running" : (s.status as TUITaskStep["status"]),
                }));
                // Map task activity log entries (action + outcome text) → TUI log entries.
                // The core log has no severity level, so we emit them all as "info".
                const recentLogs: TUITaskLogEntry[] = t.log.slice(-200).map((entry) => ({
                  timestamp: entry.timestamp,
                  level: "info" as const,
                  text: entry.outcome ? `${entry.action} → ${entry.outcome}` : entry.action,
                  source: entry.runContext?.agentId ? "agent" : "executor",
                }));
                // Card-placed custom fields → read-only bracketed labels
                // (U13/KTD-14). Resolve the task's workflow IR, filter
                // card-placed field defs, and render any present values.
                // Best-effort: any resolution failure simply omits the chips.
                let customFields: Array<{ label: string; value: string }> | undefined;
                try {
                  const values = (t as { customFields?: Record<string, unknown> }).customFields;
                  if (values && Object.keys(values).length > 0) {
                    /*
                    FNXC:WorkflowSelection 2026-07-14-17:06:
                    Task-detail custom-field chips must use the asynchronous workflow-selection read so PostgreSQL tasks render fields declared by their selected workflow.
                    */
                    const selection = await projectStore.getTaskWorkflowSelectionAsync(t.id);
                    const def = selection?.workflowId
                      ? await projectStore.getWorkflowDefinition(selection.workflowId)
                      : undefined;
                    /* Same no-selection fallback as the column resolution above: the catalog default,
                       not the legacy constant. Here it decides which `fields` render as card chips,
                       so the legacy IR showed a different chip set for unselected tasks. */
                    const ir = def
                      ? (typeof def.ir === "string" ? parseWorkflowIr(def.ir) : def.ir)
                      : resolveDefaultWorkflowIr();
                    const fields = ir.version === "v2" ? (ir.fields ?? []) : [];
                    const chips: Array<{ label: string; value: string }> = [];
                    for (const field of fields) {
                      if (field.render?.placement !== "card") continue;
                      const raw = values[field.id];
                      if (raw === undefined || raw === null || raw === "") continue;
                      const optLabel = (v: string): string =>
                        field.options?.find((o) => o.value === v)?.label ?? v;
                      let display: string;
                      if (field.type === "boolean") {
                        if (raw !== true) continue;
                        display = field.name;
                      } else if (field.type === "multi-enum" && Array.isArray(raw)) {
                        if (raw.length === 0) continue;
                        display = raw.map((v) => optLabel(String(v))).join(", ");
                      } else if (field.type === "enum") {
                        display = optLabel(String(raw));
                      } else {
                        display = String(raw);
                      }
                      chips.push({ label: field.name, value: display });
                    }
                    if (chips.length > 0) customFields = chips;
                  }
                } catch {
                  customFields = undefined;
                }
                return {
                  id: t.id,
                  title: t.title,
                  description: t.description ?? "",
                  column: t.column,
                  agentState: (t as { agentState?: string }).agentState,
                  branch: t.branch,
                  worktree: t.worktree,
                  currentStepIndex: t.currentStep,
                  steps,
                  recentLogs,
                  ...(customFields ? { customFields } : {}),
                };
              } catch {
                // Task not found (deleted/archived between selection and fetch).
                return null;
              }
            },
            subscribeTaskEvents: (
              projectPath: string,
              taskId: string,
              handler: (event: TaskEvent) => void,
            ): (() => void) => {
              // Subscribe to the project store's task:updated event; filter by taskId.
              // Steps + log both land via task:updated whenever the engine writes a task.
              let projectStorePromise: Promise<typeof store> | null = null;
              // Track the last log length so we only emit new entries as log:appended.
              let lastLogLength = 0;

              const listener = (task: { id: string; steps: Array<{ name: string; status: string }>; currentStep: number; log: Array<{ timestamp: string; action: string; outcome?: string; runContext?: { agentId?: string } }>; column: string; title?: string; description: string; branch?: string; worktree?: string }) => {
                if (task.id !== taskId) return;

                // Emit step:updated events for any step whose status differs.
                task.steps.forEach((s, idx) => {
                  const status = s.status === "in-progress" ? "running" : s.status as TUITaskStep["status"];
                  handler({
                    kind: "step:updated",
                    step: { index: idx, name: s.name, status },
                  });
                });

                // Emit log:appended for each new log entry appended since last event.
                const newEntries = task.log.slice(lastLogLength);
                lastLogLength = task.log.length;
                for (const entry of newEntries) {
                  handler({
                    kind: "log:appended",
                    entry: {
                      timestamp: entry.timestamp,
                      level: "info" as const,
                      text: entry.outcome ? `${entry.action} → ${entry.outcome}` : entry.action,
                      source: entry.runContext?.agentId ? "agent" : "executor",
                    },
                  });
                }
              };

              // Resolve the project store and attach the listener asynchronously.
              projectStorePromise = getProjectStore(projectPath).then((ps) => {
                ps.on("task:updated", listener as Parameters<typeof ps.on>[1]);
                return ps;
              }).catch(() => null as unknown as typeof store);

              return () => {
                // Detach the listener once the store resolves (or immediately if already resolved).
                void projectStorePromise?.then((ps) => {
                  if (ps) ps.off("task:updated", listener as Parameters<typeof ps.off>[1]);
                });
              };
            },
          },
        });
      }

      // Log startup messages to TUI
      tui.log(`Dashboard started at ${baseUrl}`);
      if (engineMode === "active") {
        tui.log("AI engine active");
      } else if (engineMode === "no-engine") {
        tui.log("AI engine disabled (--no-engine)");
      } else {
        tui.log("AI engine paused");
      }
      tui.log("File watcher active");
      /*
      FNXC:HeapCeilingObservability 2026-10-01-12:44 (RUFU-462):
      The ceiling the process actually resolved belongs in the startup output, because the crash it explains
      is invisible otherwise: this host ran 28 supervisor restarts at a 4.09 GiB V8 default while its launch
      environment declared 16 GiB, and every log and health probe read normal. Rendered by the dashboard's
      single resolver so the terminal line and `/api/health` state the same number and the same site.
      */
      tui.log(formatHeapCeilingLine(getBootHeapCeiling()));
      if (updateMessage) {
        tui.log(updateMessage);
      }
    } else {
      // ── Non-TTY Mode: Print plain-text banner ───────────────────────────
      //
      // Preserve the original banner format for CI/automated workflows
      // and backward compatibility.
      //
      console.log();
      console.log(`  fn board`);
      console.log(`  ────────────────────────`);
      console.log(`  → ${baseUrl}`);
      if (dashboardAuthToken) {
        /*
        FNXC:StartupSecretDisplay 2026-10-15-21:25 (RUFU-687):
        Non-TTY branch, which is exactly the shape that leaked: `fn serve`/`fn dashboard` under a
        watchdog writes this block into a log file, and both the raw token and a working
        `?token=` URL ended up persisted there (measured: 175 credential-bearing occurrences in one
        production log, one of them replayed against the bypass-review route). The TTY branch above
        still hands the operator the raw value in the TUI panel, because there the destination is a
        terminal, not an archive.
        */
        console.log(`  Auth:    bearer token required`);
        console.log(`  Token:   ${secretForDisplay(dashboardAuthToken)}`);
        console.log(`  Open:    ${launchUrl(baseUrl, dashboardAuthToken)}`);
        console.log(`           (the browser stores the token so you only need to click once)`);
      } else {
        console.log(`  Auth:    disabled (--no-auth)`);
      }
      console.log();
      console.log(`  Tasks stored in .fusion/tasks/`);
      console.log(`  Merge:      AI-assisted (conflict resolution + commit messages)`);
      if (noEngine) {
        console.log(`  AI engine:  ✗ disabled (--no-engine)`);
      } else {
        console.log(`  AI engine:  ✓ active`);
        console.log(`    • planning: auto-planning tasks`);
        console.log(`    • scheduler: dependency-aware execution`);
        console.log(`    • cron: scheduled task execution`);
      }
      console.log(`  File watcher: ✓ active`);
      // RUFU-462: same fact, same renderer as the TUI branch above — a CI or headless boot is exactly where
      // a hand-started process loses its launch environment, so this branch must not be the silent one.
      console.log(`  Heap ceiling: ${formatHeapCeilingCompact(getBootHeapCeiling())}`);
      if (updateMessage) {
        console.log(`  ${updateMessage}`);
      }
      console.log(`  Press Ctrl+C to stop`);
      console.log();
    }
  });

  return { dispose };
}

// ── System Panel Support ─────────────────────────────────────────────────────

/*
FNXC:SystemPanel 2026-07-12-11:05:
"Rebuild & restart" in the dashboard System panel only makes sense when the
running CLI comes from a Fusion source checkout (where `pnpm build` /
scripts/*.mjs exist). Resolve the workspace root by walking up from this
module and requiring BOTH pnpm-workspace.yaml AND package.json name
"fusion-workspace" — the name guard prevents a globally-installed
@runfusion/fusion nested under some unrelated pnpm workspace from being
misdetected as a rebuildable checkout. Returns undefined for packaged
installs, which disables rebuild controls in the UI.
*/
export function resolveFusionSourceWorkspaceRoot(): string | undefined {
  try {
    let dir = pathResolve(fileURLToPath(import.meta.url), "..");
    for (let i = 0; i < 10; i++) {
      if (existsSync(join(dir, "pnpm-workspace.yaml"))) {
        try {
          const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { name?: string };
          return pkg?.name === "fusion-workspace" ? dir : undefined;
        } catch {
          return undefined;
        }
      }
      const parent = pathResolve(dir, "..");
      if (parent === dir) return undefined;
      dir = parent;
    }
  } catch {
    // Best-effort detection only — never let it break startup.
  }
  return undefined;
}

// ── Supervised Dashboard Mode ────────────────────────────────────────────────

const SUPERVISE_MAX_RESTARTS = 3;
const SUPERVISE_BASE_DELAY_MS = 2_000;
const SUPERVISE_MAX_DELAY_MS = 16_000;

/*
FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
The child-lifetime bound that decides whether a crash consumes the restart budget. A crash whose child
lived LESS than this bound counts against SUPERVISE_MAX_RESTARTS; a crash AFTER a child outlived the
bound resets the budget, because a process that served healthily for half an hour and then died is not
in a crash loop. This replaces SUPERVISE_STALE_RESET_MS, which compared EXIT TIMESTAMPS: any child that
lived longer than 60 s produced an exit gap over 60 s, so every such crash reset the counter and the
give-up branch was unreachable for exactly the shape that motivated this card (children living 8-22
minutes, 28 restarts, no terminal state). The bound is deliberately far above the observed 22-minute
child lifetime so minutes-lived crash children always consume budget.
*/
const SUPERVISE_HEALTHY_RUN_MS = 30 * 60_000;

/**
 * What the supervisor records about a child exit worth recording. Injected into `recordChildExit` so the
 * durable child-exit record (RUFU-460 Step 2) and its tests observe one shape; unknown fields stay
 * null/unknown and are never coerced to 0.
 */
export interface SupervisorChildExitRecordInput {
  /** The child's OS pid, null when the handle never reported one. */
  pid: number | null;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** How long the child lived, measured from its own attach to its exit. */
  uptimeMs: number;
  /** The crash budget consumed at the moment of this exit (0 before the first crash). */
  restartCount: number;
  /** True when the operator had already asked the parent to stop when the child died. */
  wasStopping: boolean;
  /**
   * Fixed classification: "crash" (unexpected death), "startup-error" (non-retryable 87),
   * "crash-loop-give-up" (the terminal parent event after the budget is exhausted), or
   * "recycle" (a planned, opt-in supervisor swap — never filed as a crash).
   */
  cause: "crash" | "startup-error" | "crash-loop-give-up" | "recycle";
}

/*
FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
The recycle decision is a PURE function of (policy, child age, pid-matched child RSS) so tests can
prove the bound without real children or real minutes. Bounds are conservative ceilings, not a
schedule: unset or unusable values fall back to the code-owned defaults, and the pressure reading is
null (never a fabricated 0) when no pid-matched sample exists — an unmeasured pressure reading can
never trigger a recycle.
*/
export const DASHBOARD_RECYCLE_DEFAULT_MAX_AGE_MS = 86_400_000;
export const DASHBOARD_RECYCLE_DEFAULT_MAX_RSS_BYTES = 10_737_418_240;

export interface SupervisorRecycleDecisionInput {
  settings: DashboardRecycleSettings | undefined;
  /** How long the CURRENT child has lived, measured from its own attach. */
  childUptimeMs: number;
  /** Pid-matched child RSS reading; null when no sample exists or the pid does not match. */
  childRssBytes: number | null;
}

export type SupervisorRecycleAction = "none" | "recycle-age" | "recycle-pressure";

function resolvePositiveBoundSetting(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

export function resolveSupervisorRecycleAction(input: SupervisorRecycleDecisionInput): SupervisorRecycleAction {
  if (input.settings?.enabled !== true) return "none";
  const maxAgeMs = resolvePositiveBoundSetting(input.settings.maxAgeMs) ?? DASHBOARD_RECYCLE_DEFAULT_MAX_AGE_MS;
  const maxRssBytes = resolvePositiveBoundSetting(input.settings.maxRssBytes) ?? DASHBOARD_RECYCLE_DEFAULT_MAX_RSS_BYTES;
  if (input.childUptimeMs >= maxAgeMs) return "recycle-age";
  if (input.childRssBytes !== null && input.childRssBytes >= maxRssBytes) return "recycle-pressure";
  return "none";
}

/*
FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
The supervisor parent is a thin process that never opens the project store, so its production opt-in
is the FUSION_DASHBOARD_RECYCLE env ("1"/"true" enables, or a JSON object to also set bounds).
The declared `dashboardRecycle` project setting is the canonical operator surface; any caller with
settings context injects it through SupervisedLoopDeps.dashboardRecycle. Malformed JSON is "not
opted in", never enabled.
*/
export function resolveDashboardRecycleSettingsFromEnv(env: Record<string, string | undefined> = process.env): DashboardRecycleSettings {
  const raw = env.FUSION_DASHBOARD_RECYCLE;
  if (raw === "1" || raw === "true") return { enabled: true };
  const trimmed = raw?.trim();
  if (trimmed && trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as DashboardRecycleSettings;
      }
    } catch {
      // Fall through: an unparseable opt-in is a closed opt-in.
    }
  }
  return {};
}

/** True when running inside a bun-compiled single-file `fn` binary. */
function isCompiledBinary(): boolean {
  const bun = (globalThis as { Bun?: { embeddedFiles?: unknown } }).Bun;
  return typeof bun !== "undefined" && Boolean(bun.embeddedFiles);
}

/*
FNXC:SystemPanel 2026-07-12-14:05:
How the supervisor respawns "itself", per install shape:
  - node script (npx / global npm install / `pnpm dev` source run): re-exec
    process.execPath with execArgv preserved (tsx loader flags under source
    runs) plus the argv[1] entry script.
  - bun-compiled packaged binary (`fn`/`fn.exe` from build:exe): the binary IS
    the program; argv[1] is Bun's virtual embedded path, so re-exec
    process.execPath alone.
Returns null when no respawn command can be determined (then supervision is
skipped and the dashboard runs unsupervised).

FNXC:HeapCeilingObservability 2026-10-01-12:44 (RUFU-462):
`execArgv` and `entryPoint` became injectable parameters (same shape as
`shouldSuperviseDashboard`) so a test can PROVE the rebuild keeps a `--max-old-space-size` flag ahead of the
entry script. That carry is the reason a supervisor restart must not change the ceiling an operator chose, and
it is a claim about argument order — a V8 flag after the script name is a program argument, not a flag — so it
needs an assertion, not a comment. Defaults are the values read here, so every production call site is
unchanged.
*/
export function resolveSupervisorRespawnCommand(
  execArgv: readonly string[] = process.execArgv,
  entryPoint: string | undefined = process.argv[1],
): { command: string; args: string[] } | null {
  if (isCompiledBinary()) {
    return { command: process.execPath, args: [] };
  }
  if (!entryPoint) return null;
  return { command: process.execPath, args: [...execArgv, entryPoint] };
}

/*
FNXC:SystemPanel 2026-07-25-10:05:
Is a supervising parent ACTUALLY there, right now?

FUSION_RESTART_SUPERVISED=1 alone is not proof. It is a plain environment
variable, so it is inherited by every process the dashboard spawns — agent
terminals, dev servers, shells. Running `fn dashboard` from inside one of those
made the new dashboard believe it was supervised: it advertised
restartSupported=true, and a restart request then exited the process with
FUSION_RESTART_EXIT_CODE with nobody listening for it. The dashboard just
disappeared — which is what "the restart button does nothing" looks like from a
browser tab that never comes back.

The supervisor now also stamps its own pid (FUSION_SUPERVISOR_PID). Supervision
counts only when that pid is our real parent: a leaked copy of the variable
names a process that is not our parent (or a dead one — we get reparented, so
ppid stops matching), and we correctly report unsupervised. A parent that
predates the stamp (older scripts/dev-with-memory.mjs) sets no pid, so the flag
alone still counts — no behavior change for it.
*/
export function hasLiveSupervisingParent(
  env: NodeJS.ProcessEnv = process.env,
  ppid: number = process.ppid,
): boolean {
  if (env.FUSION_RESTART_SUPERVISED !== "1") return false;
  const declaredPid = env.FUSION_SUPERVISOR_PID;
  if (!declaredPid) return true;
  const parsed = Number.parseInt(declaredPid, 10);
  return Number.isFinite(parsed) && parsed === ppid;
}

/*
FNXC:SystemPanel 2026-07-12-14:05:
Supervision decision for `fn dashboard` (and bare `fn`, which defaults to the
dashboard). Supervision is now the DEFAULT so every install shape — bare `fn`,
`fusion`, npx, packaged binary — supports the System panel's in-place restart
and gets crash recovery. Skipped when:
  - --no-supervise is passed (explicit opt-out; also the escape hatch for
    debugging the child directly),
  - a supervising parent is genuinely present (the supervisor's own child, or
    scripts/dev-with-memory.mjs under `pnpm dev` — never nest supervisors). A
    merely INHERITED FUSION_RESTART_SUPERVISED no longer counts; see
    hasLiveSupervisingParent above. This is what makes `fn dashboard` launched
    from a Fusion-spawned terminal supervise itself instead of silently losing
    restart support.
  - an inspector flag is active (the debugger must attach to the real app
    process, and a respawned child would fight over the inspector port),
  - no respawn command can be resolved.
*/
export function shouldSuperviseDashboard(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  execArgv: readonly string[] = process.execArgv,
  ppid: number = process.ppid,
): boolean {
  if (args.includes("--no-supervise")) return false;
  if (hasLiveSupervisingParent(env, ppid)) return false;
  if (execArgv.some((arg) => arg.startsWith("--inspect"))) return false;
  return resolveSupervisorRespawnCommand() !== null;
}

// ── Dashboard restart capability ─────────────────────────────────────────────

/**
 * How a dashboard host is able to come back after an operator-requested restart.
 *
 * - `"supervisor"` — a live supervising parent owns the respawn (exit 86 is enough).
 * - `"self-respawn"` — nobody else will relaunch this process, so the process owns its
 *   own replacement (graceful shutdown, listener release, re-exec at the exit choke).
 * - `"none"` — nothing may relaunch it; a restart request must be refused honestly.
 */
export type DashboardRestartMode = "supervisor" | "self-respawn" | "none";

/*
FNXC:SystemPanel 2026-11-13-02:10 (RUFU-513):
A restart request used to be refused unless `supervised` was true, so the measured production launch
`node --inspect=... packages/cli/bin.mjs dashboard --port 4040 --host 0.0.0.0` answered
`POST /api/system/restart` with 409 and no side effect, and every deploy fell back to killing the listener
— the one operation the project rules single out, and the step where this host's mandatory
`NODE_OPTIONS=--max-old-space-size=16384` / `FUSION_PG_POOL_MAX=20` pair can silently go missing.

Two options were on the table. Forcing supervision under `--inspect` was rejected because the supervisor's
own respawn path would have to keep carrying the inspector flag (the inspector is deliberately part of this
host's launch shape for OOM forensics), because `--supervise` is a documented compatibility no-op that
cannot override the skip anyway, and because the reported launch carries NO flag at all, so re-meaning the
flag would leave the reported shape broken regardless. Chosen option: accept a non-supervised launch as a
supported production shape and give it an in-process graceful self-restart.

The inspector skip in `shouldSuperviseDashboard` above is deliberately NOT relaxed: it answers a different
question (who may BECOME the supervisor, because a respawned child would fight the debugger for the
inspector port). This helper answers who will RESTART me, and it never redefines `supervised` — a
self-respawn host stays `supervised: false`, which is why capability advertising gained the separate
`restartSupported` signal instead of widening that field.
*/
export function resolveDashboardRestartMode(input: {
  /** Proof of a live supervising parent (`hasLiveSupervisingParent()`), not an inherited env flag. */
  supervised: boolean;
  /** The process argv, consulted only for the explicit `--no-supervise` opt-out. */
  cliArgs: readonly string[];
  /** Whether a replacement command can be resolved at all (`resolveSelfRespawnCommand`). */
  respawnAvailable: boolean;
}): DashboardRestartMode {
  if (input.supervised) return "supervisor";
  // An explicit opt-out is a request NOT to respawn me. It outranks the fact that a
  // replacement could be built, and the 409 must name it as the cause.
  if (input.cliArgs.includes("--no-supervise")) return "none";
  return input.respawnAvailable ? "self-respawn" : "none";
}

/*
FNXC:SystemPanel 2026-11-13-02:10 (RUFU-513):
Identity-preserving rebuild of THIS process for the self-respawn path, so a restart cannot quietly
change the launch an operator chose. `execArgv` rides ahead of the entry script for the reason
`resolveSupervisorRespawnCommand` documents (a V8 flag after the script name is a program argument, not a
flag): the inspector flag and any `--max-old-space-size` ceiling survive only in that position. `argv
.slice(1)` carries `dashboard --port 4040 --host 0.0.0.0` verbatim.

The bun-compiled branch mirrors `resolveSupervisorRespawnCommand`: the binary IS the program and argv[1] is
Bun's virtual embedded path, so the replacement is the binary plus the user arguments from index 2 —
passing the embedded path would hand the child an argument it cannot open.

Injectable for the same reason the supervisor resolver is: the claim is about argument ORDER, so it needs an
assertion rather than a comment. Returns null when no command can be built, which is what makes the restart
mode `"none"` rather than a spawn that is guaranteed to fail.
*/
export function resolveSelfRespawnCommand(
  execPath: string = process.execPath,
  argv: readonly string[] = process.argv,
  execArgv: readonly string[] = process.execArgv,
  compiled: boolean = isCompiledBinary(),
): { command: string; args: string[] } | null {
  if (compiled) {
    return { command: execPath, args: argv.slice(2) };
  }
  if (!argv[1]) return null;
  return { command: execPath, args: [...execArgv, ...argv.slice(1)] };
}

/**
 * The one environment addition a self-restart replacement is allowed to carry. It is an honest
 * statement of provenance ("I am a restart replacement"), NOT a supervision claim — the supervision
 * stamps are `FUSION_RESTART_SUPERVISED` / `FUSION_SUPERVISOR_PID` and a self-respawn host must never
 * wear them, or it would advertise `supervised: true` and exit 86 for a parent that does not exist.
 */
export const FUSION_RESTART_RESPAWN_CHILD_ENV = "FUSION_RESTART_RESPAWN_CHILD";

/** Bounded bind-retry budget for a restart replacement: 40 x 250 ms = 10 s. */
export const RESTART_RESPAWN_BIND_RETRY_MS = 250;
export const RESTART_RESPAWN_BIND_MAX_ATTEMPTS = 40;

export type AddressInUseAction = "retry" | "fail-loud" | "silent-rebind";

/*
FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
The bind-collision decision, extracted so the matrix is testable without real sockets.

`server.listen(0, selectedHost)` on EADDRINUSE is long-standing shipped behavior for an ordinary launch: a
developer starting a second dashboard gets an ephemeral port and a warn line, which is friendlier than
dying. For a RESTART replacement that same line is a defect — the operator asked for a restart of the
dashboard ON ITS PORT, and an ephemeral rebind produces a live process serving a port nobody configured
while the requested port answers for whatever replaced it. `dev-source-restart.ts` already treats the silent
rebind as a defect on a restart-ish path (its header records that the asked-for port "is a guess, not a
fact"); this is the same verdict applied to the self-restart path.

`attempt` counts retries ALREADY performed, so 0 is the first collision. A child that exhausts the budget
fails loudly: the parent has already released the fd at process exit, so a 10 s budget that still cannot
bind means something else deliberately holds the port, and a silently relocated dashboard is worse than a
dead one.

FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
This matrix is now reached only for a request that never promised a fixed port. RUFU-503 asked for a fatal
refusal on the *unspecified* default too, but RUFU-513 shipped and pinned the opposite verdict for that
shape after the spec was approved, so the `silent-rebind` leg stands for it and for `--port 0`; the
promise check lives in exactly one place, `resolvePortBindingPolicy` in `commands/port-request.ts`, and an
explicitly named port is refused before this handler is ever armed (D1/D6). Flipping the default's verdict
later is one line there plus one test here.
*/
export function resolveAddressInUseAction(input: {
  isRespawnChild: boolean;
  attempt: number;
  maxAttempts?: number;
}): AddressInUseAction {
  if (!input.isRespawnChild) return "silent-rebind";
  return input.attempt >= (input.maxAttempts ?? RESTART_RESPAWN_BIND_MAX_ATTEMPTS)
    ? "fail-loud"
    : "retry";
}

/** The subset of an HTTP listener the restart path releases. Structural so a fake can stand in. */
export interface ClosableListener {
  close: (callback?: (error?: Error) => void) => unknown;
  closeAllConnections?: () => unknown;
}

/** How long the restart-intent shutdown waits for the listener before proceeding to exit. */
export const DASHBOARD_LISTENER_CLOSE_TIMEOUT_MS = 1_000;

/*
FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
Release the HTTP listener so the port is actually free before this process exits.

Measured before this existed: neither shutdown body closed the listener (their own comments said so —
"server.close() is not awaited on this exit path" and "process.exit below skips server.close()'s cleanup
hook"), so the port was reclaimed only by process teardown and the replacement raced a dying parent for it.

The shape is the one `migration-holding-server.ts` proves race-free: `close()` alone does not finish while a
keep-alive or SSE socket is open, and the dashboard is exactly the kind of server that has both (SSE log
tails, websockets). `closeAllConnections()` is what makes `close()`'s callback arrive. The whole thing is
bounded by a timeout because a wedged socket must never hold shutdown open: on timeout the exit still
proceeds and the replacement's bounded bind-retry covers the gap.

Returns whether the listener closed inside the budget — a false is information for the log line, never a
failure that may stop shutdown.
*/
export async function closeDashboardListener(
  server: ClosableListener | null | undefined,
  deps: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (!server) return false;
  const timeoutMs = deps.timeoutMs ?? DASHBOARD_LISTENER_CLOSE_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const closed = new Promise<boolean>((resolve) => {
    try {
      server.close(() => resolve(true));
      server.closeAllConnections?.();
    } catch {
      resolve(false);
    }
  });
  const bounded = await Promise.race([
    closed,
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(false), timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
  return bounded;
}

export interface SelfRespawnHandle {
  /** The registered exit-handler body, exposed so each terminating route can be exercised in tests. */
  handleExit: () => void;
  /** True once a replacement has been spawned; a second terminating route must not spawn another. */
  spawned: () => boolean;
}

export interface SelfRespawnDeps {
  /** Injectable for the acceptance tests; production passes node's `spawn`. */
  spawn: (command: string, args: string[], options: {
    env: NodeJS.ProcessEnv;
    stdio: "inherit";
    detached: true;
  }) => { unref?: () => void } | undefined | null;
  command: { command: string; args: string[] };
  env: NodeJS.ProcessEnv;
  /** The single-writer restart intent: `shutdownExitCode === FUSION_RESTART_EXIT_CODE`. */
  restartIntended: () => boolean;
  /** Best-effort listener release immediately before the spawn, for exits that skipped the graceful tail. */
  closeListener?: () => void;
  log: (message: string) => void;
  /** Injectable so a test can capture the handler and fire each terminating route. */
  registerExitHandler?: (handler: () => void) => void;
}

/*
FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
The self-restart spawn, anchored at the process-exit choke point and nowhere else.

This host has already had a four-engine-process / two-listener incident, which is why the request handler is
forbidden from spawning a replacement: a handler that spawns races whatever the graceful path is already
doing, and every additional route into "start another dashboard" is another way to get split-brain. One
choke, reached by all three terminating paths of a restart-intended exit — the graceful tail, the hard-exit
watchdog, and the second-signal forced exit — is what makes "exactly one replacement" a property of the code
rather than a timing race.

Identity is the whole deliverable: same `execPath`, same `execArgv` (the inspector flag), same `argv` (the
port and host), same environment (`NODE_OPTIONS`, `FUSION_PG_POOL_MAX`) plus the one provenance marker. An
environment rebuilt from a template is how this host lost its memory ceiling once already, so `env` is
spread verbatim and nothing is filtered.

`detached` + `unref()` is what lets the replacement outlive this exit; `stdio: "inherit"` keeps the
operator's log redirection writing one continuous file across the hand-off.
*/
export function createSelfRespawnOnExit(deps: SelfRespawnDeps): SelfRespawnHandle {
  let hasSpawned = false;
  const spawnReplacement = (): void => {
    if (hasSpawned || !deps.restartIntended()) return;
    hasSpawned = true;
    const commandLine = [deps.command.command, ...deps.command.args].join(" ");
    deps.log(`[dashboard:self-restart] exiting for restart — spawning replacement ${commandLine}`);
    try {
      deps.closeListener?.();
    } catch (err) {
      // The listener is released by process teardown regardless; a failure here must not cost the restart.
      deps.log(`[dashboard:self-restart] listener release at the exit choke failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // Detached + unref is what lets the replacement outlive this exit.
      // Deliberately NOT superviseSpawn: that would install a supervisor for a host whose entire premise
      // is that nobody supervises it, and its detached process group is what made the supervised TUI unusable.
      // process-supervisor-allowlist: sanctioned user-facing daemon hand-off — this child IS the dashboard.
      const child = deps.spawn(deps.command.command, deps.command.args, {
        env: { ...deps.env, [FUSION_RESTART_RESPAWN_CHILD_ENV]: "1" },
        stdio: "inherit",
        detached: true,
      });
      child?.unref?.();
    } catch (err) {
      // A replacement that cannot start is the old behavior (a manual relaunch), not a reason to
      // fail the exit this process is already performing.
      deps.log(`[dashboard:self-restart] replacement spawn failed — relaunch manually: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const handleExit = (): void => { spawnReplacement(); };
  const register = deps.registerExitHandler ?? ((handler: () => void) => { process.on("exit", handler); });
  register(handleExit);
  return { handleExit, spawned: () => hasSpawned };
}

/*
FNXC:SystemPanel 2026-11-13-03:36 (RUFU-513):
Registration gate for the exit-choke spawn: only a host whose restart mode is `self-respawn` may register one.

This is the structural half of "exactly one replacement". A supervised host's parent owns the respawn and a
`--no-supervise` host's operator opted out of being respawned, so registering the spawn for either would
create a second starter for one port — the split-brain shape this host has already been a victim of. Keeping
the gate as a function (rather than an inline `if`) means the exclusion is asserted by a test instead of
resting on the shape of a call site.
*/
export function registerSelfRespawnForMode(
  mode: DashboardRestartMode,
  deps: SelfRespawnDeps,
): SelfRespawnHandle | null {
  if (mode !== "self-respawn") return null;
  return createSelfRespawnOnExit(deps);
}

/**
 * Run the dashboard under foreground process supervision with bounded restart
 * attempts and exponential backoff.
 *
 * FNXC:DashboardAvailability 2026-06-30-23:20:
 * Long-lived remote dashboard sessions need bounded crash recovery without
 * detaching from the operator terminal or terminating unrelated port listeners.
 *
 * Spawns the current CLI entry point as a child process (minus the --supervise
 * flag) and monitors for unexpected exits. If the child exits non-zero, the
 * supervisor restarts up to SUPERVISE_MAX_RESTARTS times with exponential
 * backoff. Clean exits (SIGINT/SIGTERM/exit 0) never restart, and since RUFU-513 they end the parent
 * as well: it exits with an honest code (`128 + signum`, or a failure code when `/api/health` on the
 * REQUESTED port answers nothing) rather than returning and lingering as a live pid over a service that
 * no longer exists. See `resolveSupervisorLivenessAction` (Invariant 7).
 *
 * FNXC:SystemPanel 2026-07-12-14:05:
 * The child is spawned ATTACHED (same foreground process group, stdio
 * inherited) — NOT via superviseSpawn's detached process group — because the
 * interactive TUI must own the terminal: a background-process-group child
 * reading a TTY gets SIGTTIN/SIGTTOU-stopped, which is why detached
 * supervision was headless-only. Attached means terminal Ctrl+C reaches the
 * child directly; when a child is alive the parent waits for its graceful exit
 * (and exits immediately on SIGINT during crash-backoff, when no child is alive
 * to receive Ctrl+C), and forwards direct SIGTERM kills to the child. A parent
 * signal latches `stopping` so an intentional shutdown never respawns. Exit code
 * FUSION_RESTART_EXIT_CODE is an operator-requested restart (System panel):
 * immediate respawn, no crash budget consumed.
 *
 * This does NOT use shell detachment wrappers, shell kill loops, or unbounded retries.
 * Port 4040 processes are never killed — the child binds its own port.
 */
export function classifyDashboardFatalExit(error: unknown): { exitCode: number; nonRetryable: boolean } {
  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  A promised port that cannot be bound is a misconfiguration, not a transient: retrying the same
  command against the same port produces the same collision, so it rides the non-retryable class the
  supervisor already honours (exit 87, no respawn loop).
  */
  if (error instanceof ExplicitPortInUseError || error instanceof InspectorPortUnavailableError) {
    return { exitCode: FUSION_NON_RETRYABLE_EXIT_CODE, nonRetryable: true };
  }
  if (isPostgresUniqueError(error) || error instanceof ProjectPartitionRekeyError) {
    return { exitCode: FUSION_NON_RETRYABLE_EXIT_CODE, nonRetryable: true };
  }
  return { exitCode: 1, nonRetryable: false };
}

// ── Supervisor liveness honesty (Invariant 7, RUFU-513) ─────────────────────

/**
 * The parent's honest exit code when its child is gone, nothing signalled the stop, and the
 * requested port never served. Deliberately an ordinary `1` rather than a new magic code: every
 * consumer of this process (docker-entrypoint, systemd, a shell `$?`) distinguishes only
 * `0` / `FUSION_RESTART_EXIT_CODE` / "not those", and a fresh code would be unreadable to all of
 * them while the `[dashboard:supervisor]` line already names the port that never served.
 */
export const SUPERVISOR_EXIT_CODE_NO_SERVICE = 1;

/** One bounded `/api/health` request is the witness. This is a probe, never a poll. */
export const SUPERVISOR_SERVICE_PROBE_TIMEOUT_MS = 1_500;

export type SupervisorLivenessAction =
  /** Operator-requested restart: the loop respawns and the crash budget stays untouched (unchanged leg). */
  | "respawn"
  /** The parent dies with a code that states what happened, instead of lingering as a live pid. */
  | "exit-honest"
  /** The child stopped cleanly AND the requested port verifiably serves elsewhere — service survives. */
  | "exit-clean";

export interface SupervisorLivenessDecision {
  action: SupervisorLivenessAction;
  /** Code describing the parent's OWN death; 0 only on `exit-clean`. */
  exitCode: number;
}

/** Signal → number for the `128 + n` convention the parent's own handlers already use (SIGINT → 130, SIGTERM → 143). */
const SIGNAL_EXIT_NUMBERS: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
  SIGBREAK: 21,
};

export function signalExitCode(signal: NodeJS.Signals): number {
  const number = SIGNAL_EXIT_NUMBERS[signal];
  return number ? 128 + number : 1;
}

/*
FNXC:SystemPanel 2026-11-13-08:45 (RUFU-513 Invariant 7):
A parent must not present as healthy while its child does not serve.

Measured on the production host (operator comment `1793982858607-oid7cq`, peer measurements
`1793983588459-y7of3l`): a manual `SIGTERM` to a supervised child hit the `stopping` latch and the
`SIGINT`/`SIGTERM`/`exitCode === 0` legs, both of which merely `return`ed. The parent kept a live pid
over a service that no longer existed, so a pid-based liveness check reported health across a ~90 s
invisible outage while whatever eventually appeared could not bind the port and silently took an
ephemeral one. "The child lives" is not "the child serves", and a live pid is exactly what an
external watchdog reads as health.

The criterion is therefore SERVICE — HTTP 200 from `/api/health` on the requested port, the same
endpoint and the same 127.0.0.1 address the operator's watchdog probes — never a pid and never an
ephemeral port. "Dying honestly" is the whole remedy: the stop contract ("never respawn after an
operator-requested stop") is preserved exactly, because this helper kills the parent rather than
restarting the child, and `128 + signum` is the same convention the parent's own SIGINT/SIGTERM
handlers already use, so an operator stop still reads as a stop and not as a crash.

The exit code is forced non-zero whenever the port does not verifiably serve, including the case
where the child exited `0` — a supervisor whose child is gone and whose port is dark has not
succeeded at anything, and an exit code of 0 would make the outage look like a clean shutdown.

`childExitedWithoutRestartIntent` is the caller's verdict AFTER the `stopping` precedence is applied:
the loop passes `true` from both stop legs, because an operator stop outranks a restart request that
races it (that precedence is pre-existing shipped behavior, and respawn-after-stop is the shape this
helper must never introduce).

FNXC:SystemPanel 2026-11-19-04:00 (RUFU-513, review finding 1-2):
Reachability is stated plainly so nobody reads the `"respawn"` arm as live behavior: every PRODUCTION
call site is a stop leg and therefore passes `true`, so today that arm is reached only from
`dashboard-supervise.test.ts`. It is kept as the helper's total function — the input names the restart
intent, and the arm pins the one disposition a future restart-intent caller must get — not as a live
respawn path. Deleting it would not change any shipped behavior; treating it as shipped behavior would
be the actual error.
*/
export function resolveSupervisorLivenessAction(input: {
  /** False only when the loop honoured `FUSION_RESTART_EXIT_CODE` as a restart request. */
  childExitedWithoutRestartIntent: boolean;
  /** Witness for the REQUESTED port: HTTP 200 from `/api/health`, nothing weaker. */
  servedRequestedPort: boolean;
  /** The signal the child died of, when it died of one. */
  childSignal: NodeJS.Signals | null;
  /** The child's numeric exit code (`0` = it stopped cleanly). */
  childExitCode: number;
  /** Signal the OPERATOR sent to the parent, latched by its own handlers; outranks a clean child exit. */
  operatorStopSignal?: NodeJS.Signals | null;
}): SupervisorLivenessDecision {
  if (!input.childExitedWithoutRestartIntent) return { action: "respawn", exitCode: 0 };
  const stopSignal = input.childSignal ?? input.operatorStopSignal ?? null;
  if (stopSignal) return { action: "exit-honest", exitCode: signalExitCode(stopSignal) };
  if (input.childExitCode !== 0) return { action: "exit-honest", exitCode: input.childExitCode };
  return input.servedRequestedPort
    ? { action: "exit-clean", exitCode: 0 }
    : { action: "exit-honest", exitCode: SUPERVISOR_EXIT_CODE_NO_SERVICE };
}

/*
FNXC:SystemPanel 2026-11-13-08:45 (RUFU-513 Invariant 7):
The service witness itself: ONE bounded `GET /api/health` on the requested port, answered `false` by
any error, timeout, or non-200. 127.0.0.1 is deliberate — it is the exact address the operator's
watchdog probes and the address the supervisor's own give-up message already prints, so the parent and
the watcher can never disagree about what "serving" meant. A single request at a decision point costs
nothing; a poll would be a new failure mode (a slow boot reads as a dead service), which is why the
probe is taken at the moment the parent is about to persist, not on a timer.
*/
export async function probeDashboardServiceOnPort(
  port: number,
  deps: { timeoutMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = deps.timeoutMs ?? SUPERVISOR_SERVICE_PROBE_TIMEOUT_MS;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
      cache: "no-store",
    });
    return response.status === 200;
  } catch {
    return false;
  }
}

/** What the supervisor needs to drive one child, structural so a test can hand it a fake close. */
export interface SupervisedChildHandle {
  /*
  FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
  `pid` is optional and nullable on the structural handle: the real attached ChildProcess always carries
  one, while a test fake may not, and a record whose pid is unknown stays null — never 0 or -1, which a
  consumer could mistake for a real pid.
  */
  child: { kill: (signal?: NodeJS.Signals | number) => unknown; pid?: number };
  waitExit: Promise<AttachedChildExit>;
}

export interface AttachedChildExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/**
 * Injectable seams for the supervisor loop. Production defaults are the real `spawnAttached`, a real
 * one-shot health probe, the real `process` handlers, and the real `process.exit`; tests inject fakes
 * so the post-child-exit decision can be driven per branch without processes, sockets, or real timers
 * (the no-slow-tests rule).
 */
export interface SupervisedLoopDeps {
  attachChild?: (command: string, args: string[], extraEnv?: Record<string, string>) => SupervisedChildHandle;
  probeService?: (port: number) => Promise<boolean>;
  registerSignal?: (signal: NodeJS.Signals, handler: () => void) => void;
  registerExitHandler?: (handler: () => void) => void;
  exit?: (code: number) => void;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  error?: (message: string) => void;
  /**
   * FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
   * Injectable clock so tests can advance a child's lifetime without waiting real minutes. Defaults to
   * Date.now; the loop measures child lifetime from this clock exclusively.
   */
  now?: () => number;
  /**
   * FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
   * Recording seam for child exits worth recording (crashes, non-retryable startup errors, and the
   * terminal give-up). Clean and intentional exits never reach it: an operator stop writes no crash
   * record, and a crash that races an operator stop is still recorded with wasStopping=true. The
   * default is a no-op; Step 2 wires the durable child-exit record behind this seam.
   */
  recordChildExit?: (input: SupervisorChildExitRecordInput) => void;
  /**
   * FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
   * The project directory that owns the child-exit handoff (`<fusionDir>/dashboard-child-exits/`).
   * Defaults to `<cwd>/.fusion`, which is where a supervised child's store resolves `getFusionDir()` to,
   * because the child inherits the parent's working directory. Injectable so tests drive the record
   * protocol against a temporary directory.
   */
  fusionDir?: string;
  /**
   * FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
   * Resolved recycle policy. The production default is the FUSION_DASHBOARD_RECYCLE env opt-in (the thin
   * supervisor never opens the project store); the declared project setting is the canonical operator
   * surface and callers with settings context inject it here. Default: disabled.
   */
  dashboardRecycle?: DashboardRecycleSettings;
  /**
   * FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
   * Pid-matched child RSS reading for the pressure bound (the child's own rolling self-sample). Default
   * reads the self-sample under the pid-match provenance rule; null when no sample exists or the pid
   * does not match — never a fabricated 0.
   */
  readChildRss?: (pid: number | null) => number | null;
  /**
   * FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
   * Interval of the concurrent recycle check (default 60 s). The check runs while the child is alive
   * and signals the child at most once per child.
   */
  recycleCheckIntervalMs?: number;
  /**
   * FNXC:BoundedShutdown 2026-12-13-03:20 (RUFU-928):
   * Liveness probe for the SIGKILL escalation: "is pid still alive?" The production default is a signal-0
   * probe; tests inject a fake so escalation is asserted against an injected child without real
   * processes. EPERM counts as alive (the process exists, owned by someone else).
   */
  probePidAlive?: (pid: number) => boolean;
}

export async function runDashboardSupervised(
  port: number,
  _opts: Parameters<typeof runDashboard>[1] = {},
  deps: SupervisedLoopDeps = {},
): Promise<void> {
  const attachChild = deps.attachChild ?? spawnAttached;
  const probeService = deps.probeService ?? ((targetPort: number) => probeDashboardServiceOnPort(targetPort));
  const registerSignal = deps.registerSignal ?? ((signal: NodeJS.Signals, handler: () => void) => { process.on(signal, handler); });
  const registerExitHandler = deps.registerExitHandler ?? ((handler: () => void) => { process.on("exit", handler); });
  const exitProcess = deps.exit ?? ((code: number) => { process.exit(code); });
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const logLine = deps.log ?? ((message: string) => { console.log(message); });
  const logError = deps.error ?? ((message: string) => { console.error(message); });
  // Reconstruct child args: same flags, minus the supervision flags.
  const childArgs = process.argv.slice(2).filter((a) => a !== "--supervise" && a !== "--no-supervise");
  // Ensure "dashboard" is present without duplicating it after global flags.
  if (!childArgs.includes("dashboard")) {
    const firstOptionIndex = childArgs.findIndex((arg) => arg.startsWith("-"));
    childArgs.splice(firstOptionIndex === -1 ? 0 : firstOptionIndex, 0, "dashboard");
  }

  const respawn = resolveSupervisorRespawnCommand();
  if (!respawn) {
    logError("[dashboard:supervisor] cannot determine entry point for child process");
    exitProcess(1);
    return;
  }

  const now = deps.now ?? (() => Date.now());
  /*
  FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
  Crash-episode identity. One episode spans a run of consecutive recorded deaths; the FIRST death of an
  episode carries the id that dedupes the mailbox notice, so a 28-death loop raises ONE operator notice,
  not 28. The episode ends when a healthy run outlives the bound, when the operator requests a restart,
  or when the loop ends (clean exit / stop); the next recorded death starts a new one. The terminal
  give-up record reuses the episode its preceding crash opened.
  */
  let currentEpisodeId: string | null = null;
  const fusionDir = deps.fusionDir ?? pathResolve(process.cwd(), ".fusion");
  /*
  FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
  Recycle policy defaults. The supervisor is a thin parent process that never opens the project store,
  so the production opt-in is the FUSION_DASHBOARD_RECYCLE env; callers with settings context inject
  the declared dashboardRecycle project setting via deps. Default remains disabled: a recycle replays
  the child's startup, and that tradeoff is the operator's to accept, not the loop's to assume.
  */
  const dashboardRecycle = deps.dashboardRecycle ?? resolveDashboardRecycleSettingsFromEnv();
  const readChildRss = deps.readChildRss ?? ((pid: number | null): number | null => {
    try {
      const sampleRead = readChildSelfSampleFile(fusionDir);
      const sample = resolveChildHeapSample(
        pid,
        sampleRead.raw,
        sampleRead.hasFile,
        sampleRead.readFailure,
        Date.now(),
      );
      // resolveChildHeapSample answers { sample, rejection }; the pressure reading is the sample's
      // own rssBytes, and an unattributable or unmeasured sample stays null - never a fabricated 0.
      return sample?.sample?.rssBytes ?? null;
    } catch {
      return null;
    }
  });
  const recycleCheckIntervalMs = deps.recycleCheckIntervalMs ?? 60_000;
  /*
  FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
  The production default recorder: build the durable record from the exit facts, the host-pressure probe
  read AT RECORD TIME, and the child's rolling self-sample under the pid-match provenance rule, then
  write it as one pending handoff file. Every step is best-effort: a record that cannot be written must
  never break the loop that observed the death, and an unmeasured quantity stays null (never 0/-1).
  */
  const recordChildExit = deps.recordChildExit ?? ((input: SupervisorChildExitRecordInput): void => {
    try {
      if (currentEpisodeId === null) {
        currentEpisodeId = `crash-${Date.now()}-${input.pid ?? "nopid"}`;
      }
      const sampleRead = readChildSelfSampleFile(fusionDir);
      const sample = resolveChildHeapSample(
        input.pid,
        sampleRead.raw,
        sampleRead.hasFile,
        sampleRead.readFailure,
        Date.now(),
      );
      const record = buildDashboardChildExitRecord(
        {
          pid: input.pid,
          exitCode: input.exitCode,
          signal: input.signal,
          uptimeMs: input.uptimeMs,
          restartCount: input.restartCount,
          wasStopping: input.wasStopping,
          cause: input.cause,
          episodeId: currentEpisodeId,
        },
        readHostMemoryProbe(),
        sample,
        Date.now(),
      );
      writePendingChildExitRecord(fusionDir, record);
    } catch {
      // The record machinery must never be the reason the supervisor loop fails.
    }
  });
  let restartCount = 0;
  /*
  FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
  When the CURRENT child was attached, so its lifetime at exit is a measurement of the child, not of the
  gap between two exits. Replaces lastExitTime, whose 60 s gap comparison reset the crash budget for any
  child that lived past a minute and made SUPERVISE_MAX_RESTARTS unreachable (the 28-restart shape).
  */
  let childSpawnedAt = 0;
  const restartCommand = formatSupervisorRestartCommand(respawn.command, respawn.args, childArgs);

  /*
  FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
  State the bound once, before the first attempt: an operator reading the log must be able to tell what
  consumes the budget and what does not without reading the source. Consuming: unexpected crashes of a
  child that lived under SUPERVISE_HEALTHY_RUN_MS, and non-retryable startup errors are recorded but do
  not consume. Not consuming: clean exits, operator restarts (FUSION_RESTART_EXIT_CODE), and a crash that
  follows a child that outlived the healthy-run bound.
  */
  logLine(
    `[dashboard:supervisor] crash budget: ${SUPERVISE_MAX_RESTARTS + 1} attempts before give-up; ` +
    `a crash consumes budget unless its child lived ${Math.round(SUPERVISE_HEALTHY_RUN_MS / 60_000)} min or more; ` +
    `operator restarts, clean exits, and planned recycles consume none`,
  );

  let activeChild: SupervisedChildHandle | null = null;
  /*
  FNXC:BoundedShutdown 2026-12-13-03:20 (RUFU-928):
  The authoritative SIGTERM-to-SIGKILL escalation. Measured on 2026-11-10: three SIGTERMs to a loaded
  dashboard (22 minutes, over 150 s, over 90 s) all needed an EXTERNAL SIGKILL, because the supervisor
  forwarded the signal and then awaited `activeChild.waitExit` with no deadline - an in-process ceiling
  in the child cannot be trusted (a starved event loop cannot fire timers), so the escalation must live
  in the surviving parent. The ladder mirrors terminateEntry() in packages/core/src/process/
  process-supervisor.ts: SIGTERM, killGraceMs, SIGKILL, then a bounded post-kill wait. The grace is the
  SAME resolved budget the child reads (resolveShutdownBudget), which is strictly greater than the
  child's own ceiling by construction, so a child inside its stated budget is never killed from outside.

  `stopping` is already latched when this runs, so an escalated (killed) child is never respawned, and
  the exit branch below still derives the honest exit code from the child's recorded exit facts -
  SIGKILL surfaces as a signal death, which the operator-stop leg handles without a crash record.
  */
  const killGraceMs = resolveShutdownBudget().killGraceMs;
  const probePidAlive = deps.probePidAlive ?? ((pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      // EPERM means the process exists but is not ours to signal: alive.
      return (err as NodeJS.ErrnoException).code === "EPERM";
    }
  });
  // Mirrors MAX_KILL_WAIT_MS in process-supervisor.ts: the post-kill wait is bounded too, so the
  // supervisor never outlives a child it already killed.
  const MAX_KILL_WAIT_MS = 1_000;
  // The child's journal is written under `<rootDir>/.fusion/logs/`; the supervisor resolves the same
  // root the child would, off its injected project directory.
  const journalRootDir = pathResolve(fusionDir, "..");
  /** One escalation per child: a second signal during the grace must not re-arm the ladder. */
  let escalationArmedFor: SupervisedChildHandle | null = null;

  /** The last step the child recorded in its shutdown journal, or null when there is none. */
  function readLastShutdownStep(): { label: string | null; path: string } {
    try {
      const tail = readShutdownJournalTail({ rootDir: journalRootDir });
      const last = tail.rows[tail.rows.length - 1];
      if (!last) return { label: null, path: tail.path };
      const label = last.step ?? last.inFlightStep ?? null;
      return { label: label === null ? null : `${last.phase} ${label}`, path: tail.path };
    } catch {
      return { label: null, path: shutdownJournalPathSafe() };
    }
  }
  function shutdownJournalPathSafe(): string {
    try {
      return createShutdownJournal({ rootDir: journalRootDir }).path;
    } catch {
      return "<shutdown journal unavailable>";
    }
  }

  /**
   * Arm the grace-and-escalate ladder for one attached child. Idempotent per child handle, so repeat
   * signals during the grace window forward their signal without arming a second ladder.
   */
  function armKillEscalation(child: SupervisedChildHandle, forwarded: NodeJS.Signals): void {
    if (escalationArmedFor === child) return;
    escalationArmedFor = child;
    void (async () => {
      const exitedWithinGrace = await Promise.race([
        child.waitExit.then(() => true),
        sleep(killGraceMs).then(() => false),
      ]);
      if (exitedWithinGrace) return;
      // Re-check the attachment and the pid: the child may have exited between the grace elapsing
      // and this probe resolving, and a stale child must never be signalled.
      if (activeChild !== child) return;
      const pid = child.child.pid ?? null;
      if (pid !== null && !probePidAlive(pid)) return;
      // Name what the child last recorded BEFORE the kill destroys the terminal context, so the
      // diagnosis is visible in the terminal that survived the kill.
      const lastStep = readLastShutdownStep();
      logError(
        `[dashboard:supervisor] child pid ${pid ?? "unknown"} did not exit within ${killGraceMs}ms of ${forwarded}; ` +
        `escalating to SIGKILL. Last recorded shutdown step: ${lastStep.label ?? "none"} (journal: ${lastStep.path})`,
      );
      try {
        child.child.kill("SIGKILL");
      } catch {
        // Child may already be gone; the waitExit race settles either way.
      }
      // The journal's `escalated` phase is written by the SURVIVING supervisor about the child it
      // killed (see ShutdownJournalRow), so the durable record of the kill outlives both processes.
      try {
        createShutdownJournal({ rootDir: journalRootDir }).append({
          phase: "escalated",
          launchShape: "dashboard",
          supervisorPid: process.pid,
          budgetMs: killGraceMs,
          reason: "supervisor-escalation",
          inFlightStep: lastStep.label,
        });
      } catch {
        // The journal never fails a shutdown; the stdout line above is the fallback record.
      }
      await Promise.race([child.waitExit, sleep(MAX_KILL_WAIT_MS)]);
    })();
  }

  /*
  FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
  One-shot respawn environment. Only the planned-recycle leg sets the re-attach marker; every other
  spawn (first boot, crash restart, operator restart) spawns without it, so a later crash always runs
  the full startup recovery.
  */
  let nextSpawnEnv: Record<string, string> | undefined;
  // `stopping` latches once the operator asks to quit so the restart loop never
  // respawns after an intentional shutdown, even if the child's post-signal
  // exit code is non-zero.
  let stopping = false;
  /*
  FNXC:SystemPanel 2026-11-13-08:45 (RUFU-513 Invariant 7):
  Which signal the OPERATOR sent, remembered so the parent's own death can state it. A child that
  handled a forwarded `SIGTERM` and exited `0` carries no signal of its own, and without this latch the
  parent's honest code would have to fall back to a generic failure — which reads as a crash to an
  operator who stopped it deliberately. The stop contract is unchanged: this latch still never respawns.
  */
  let stopSignal: NodeJS.Signals | null = null;
  // Parent lifecycle: terminal Ctrl+C (SIGINT) already reaches the attached
  // child via the shared foreground process group, so when a child is alive the
  // parent just waits for its graceful exit. But during crash-backoff (or
  // between spawns) there is NO child to receive the terminal SIGINT, so Ctrl+C
  // would hang for up to the backoff window — exit immediately in that case.
  registerSignal("SIGINT", () => {
    stopping = true;
    stopSignal = "SIGINT";
    if (!activeChild) {
      exitProcess(130);
      return;
    }
  });
  // A direct SIGTERM to the parent (process managers, `kill`) is forwarded so
  // the child shuts down too, then the loop stops. During crash-backoff there
  // is no child to forward to and the loop is parked in a sleep, so exit
  // immediately rather than waiting out the backoff. If the parent dies
  // unexpectedly, best-effort kill the child on exit.
  registerSignal("SIGTERM", () => {
    stopping = true;
    stopSignal = "SIGTERM";
    const child = activeChild;
    if (!child) {
      exitProcess(143);
      return;
    }
    try {
      child.child.kill("SIGTERM");
    } catch {
      // Child may already be gone.
    }
    // FNXC:BoundedShutdown 2026-12-13-03:20 (RUFU-928): forward, then enforce from outside. The grace
    // is the resolved kill grace; a child that does not exit within it is SIGKILLed, because the only
    // reliable exit on 2026-11-10 was SIGKILL from outside.
    armKillEscalation(child, "SIGTERM");
  });
  registerExitHandler(() => {
    try {
      activeChild?.child.kill("SIGTERM");
    } catch {
      // Child may already be gone.
    }
  });

  /*
  FNXC:HeapCeilingObservability 2026-10-01-12:44 (RUFU-462):
  Every supervisor line states the ceiling and WHICH launch site carries it, because the supervisor is where a
  lost ceiling becomes a body count. The respawn rebuilds the child from `process.execArgv` and passes the
  environment through (`resolveSupervisorRespawnCommand`), so an `execArgv` flag is rebuilt into every child
  while a `NODE_OPTIONS` ceiling is inherited — but a bun-compiled respawn rebuilds with NO execArgv flags at
  all. Naming the site on each attempt is what stops a restart from silently changing the picture, and names
  the first suspect when a card gets stuck at the same ceiling over and over (the 28-restart episode on this
  host died at 3.90-4.03 GiB under a V8 default while the host declared 16 GiB).
  */
  const ceiling = getBootHeapCeiling();
  // Semicolon joiner: the compact ceiling string already contains an em-dash for the default case, and two
  // em-dashes in one operator line read like a broken sentence.
  const ceilingCarry = `${formatHeapCeilingCompact(ceiling)}; ${describeHeapCeilingRespawnCarry(ceiling)}`;

  /*
  FNXC:SystemPanel 2026-11-13-08:45 (RUFU-513 Invariant 7):
  Every route that stops supervising now ENDS the parent, after asking the one question a pid cannot
  answer: does the requested port serve HTTP 200 from `/api/health`?

  Before this, both stop legs just `return`ed, and a parent could go on living — invisibly — over a
  child that no longer served anything, which is precisely the false-health shape an external pid-based
  watchdog scores as healthy. The probe is taken here and nowhere else (one request, at the decision),
  and a probe failure is treated as "not serving", never as "unknown but fine".
  */
  const stopSupervising = async (cause: "operator-stop" | "child-stopped", exitSignal: NodeJS.Signals | null, exitCode: number): Promise<void> => {
    const servedRequestedPort = await probeService(port).catch(() => false);
    const decision = resolveSupervisorLivenessAction({
      // Both callers are stop legs: an operator stop outranks a restart request that races it, so no
      // stop disposition may be re-read as a respawn.
      childExitedWithoutRestartIntent: true,
      servedRequestedPort,
      childSignal: exitSignal,
      childExitCode: exitCode,
      operatorStopSignal: stopSignal,
    });
    // The sentence must match the measurement: claiming "a service that does not exist" while the probe
    // answered 200 would be the same kind of false statement this whole branch exists to remove.
    const verdict = servedRequestedPort
      ? `http://127.0.0.1:${port}/api/health answers 200, so the service survives on another listener`
      : `nothing serves http://127.0.0.1:${port}/api/health, so this pid would be a false health signal `
        + `and the parent exits rather than persist over a service that does not exist`;
    logError(`[dashboard:supervisor] ${cause}: dashboard child is gone and ${verdict} · exiting (code ${decision.exitCode}).`);
    exitProcess(decision.exitCode);
  };

  while (true) {
    const attemptLabel = `${restartCount + 1}/${SUPERVISE_MAX_RESTARTS + 1}`;
    logLine(`[dashboard:supervisor] starting dashboard (attempt ${attemptLabel}) · heap ceiling ${ceilingCarry}`);

    try {
      activeChild = attachChild(respawn.command, [...respawn.args, ...childArgs], nextSpawnEnv);
      nextSpawnEnv = undefined;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logError(`[dashboard:supervisor] failed to spawn child: ${message}`);
      exitProcess(1);
      return;
    }
    childSpawnedAt = now();

    /*
    FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
    The concurrent recycle check. It runs while the child is alive (the loop itself is parked on
    waitExit), signals the child with SIGUSR2 at most ONCE per child when the opt-in bound is reached,
    and is cleared the moment the child exits. The signal is the whole trigger: the child exits with
    FUSION_RECYCLE_EXIT_CODE through its guarded shutdown, and the exit branch below records a recycle
    — never a crash — and re-attaches immediately with the re-attach marker.
    */
    let recycleSignalled = false;
    const recycleTimer = setInterval(() => {
      const child = activeChild;
      if (!child || recycleSignalled || stopping) return;
      const action = resolveSupervisorRecycleAction({
        settings: dashboardRecycle,
        childUptimeMs: Math.max(0, now() - childSpawnedAt),
        childRssBytes: readChildRss(child.child.pid ?? null),
      });
      if (action === "none") return;
      recycleSignalled = true;
      logLine(`[dashboard:supervisor] planned recycle (${action}) — signalling the child to re-attach`);
      try {
        child.child.kill("SIGUSR2");
      } catch {
        // The child may already be gone; the exit branch below records whatever actually happened.
      }
    }, recycleCheckIntervalMs);
    recycleTimer.unref();

    const exitResult = await activeChild.waitExit;
    clearInterval(recycleTimer);
    const childPid = activeChild.child.pid ?? null;
    activeChild = null;
    const exitCode = exitResult.code ?? 1;
    const exitSignal = exitResult.signal;
    const childUptimeMs = Math.max(0, now() - childSpawnedAt);

    /*
    FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
    A child that died UNEXPECTEDLY while the parent was already stopping is still a crash and is still
    recorded (wasStopping=true); only the intentional, clean outcome of an operator stop writes no
    record. The classification below mirrors the clean-exit leg so both legs agree on what "clean" means.
    */
    const exitedUnexpectedly =
      exitCode !== FUSION_NON_RETRYABLE_EXIT_CODE &&
      exitCode !== FUSION_RESTART_EXIT_CODE &&
      exitCode !== FUSION_RECYCLE_EXIT_CODE &&
      exitSignal !== "SIGINT" &&
      exitSignal !== "SIGTERM" &&
      exitCode !== 0;

    // Operator asked to stop (SIGINT/SIGTERM to the parent) — never respawn,
    // regardless of the child's post-signal exit code, and never linger either.
    if (stopping) {
      if (exitedUnexpectedly) {
        recordChildExit({
          pid: childPid,
          exitCode: exitResult.code,
          signal: exitResult.signal,
          uptimeMs: childUptimeMs,
          restartCount,
          wasStopping: true,
          cause: "crash",
        });
      }
      await stopSupervising("operator-stop", exitSignal, exitCode);
      return;
    }

    // Child stopped on its own (signal or clean exit) — no restart, but the parent
    // must not outlive its child's service (Invariant 7). An intentional clean exit
    // writes no crash record (RUFU-460).
    if (exitSignal === "SIGINT" || exitSignal === "SIGTERM" || exitCode === 0) {
      await stopSupervising("child-stopped", exitSignal, exitCode);
      return;
    }

    /*
    FNXC:SystemPanel 2026-07-12-10:50:
    Operator-requested restart (dashboard System panel). Respawn immediately
    and reset the crash budget — an intentional restart must never consume
    SUPERVISE_MAX_RESTARTS or incur crash backoff.
    */
    if (exitCode === FUSION_NON_RETRYABLE_EXIT_CODE) {
      /*
      FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
      A startup error is recorded (it is a child death an operator must be able to reconstruct) but it
      consumes NO crash budget: the existing pinned contract is that it stops the loop without spending
      attempts. RUFU-460 keeps that contract and adds only the record.
      */
      recordChildExit({
        pid: childPid,
        exitCode: exitResult.code,
        signal: exitResult.signal,
        uptimeMs: childUptimeMs,
        restartCount,
        wasStopping: false,
        cause: "startup-error",
      });
      logError("[dashboard:supervisor] dashboard stopped on a non-retryable condition: a unique constraint or project partition identity reconciliation failure, an explicitly requested port already held by another process, or a requested --inspect port that never bound; inspect the preceding startup error.");
      exitProcess(exitCode);
      return;
    }

    if (exitCode === FUSION_RESTART_EXIT_CODE) {
      logLine("[dashboard:supervisor] restart requested — restarting now");
      restartCount = 0;
      // FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460): an intentional restart ends the
      // crash episode; the next recorded death opens a new one.
      currentEpisodeId = null;
      continue;
    }

    /*
    FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
    A planned recycle (the parent signalled SIGUSR2, or the child exited with the recycle code on its
    own pressure reading): record cause "recycle" — never a crash — consume NO crash budget, leave the
    crash episode untouched (a planned swap is not a death), and respawn IMMEDIATELY with the re-attach
    marker so the child skips the full batch-1 startup recovery sweep. The marker is one-shot: a later
    crash respawns without it and the next boot runs the full startup recovery.
    */
    if (exitCode === FUSION_RECYCLE_EXIT_CODE) {
      logLine("[dashboard:supervisor] planned recycle — re-attaching a fresh child (no crash budget consumed)");
      recordChildExit({
        pid: childPid,
        exitCode: exitResult.code,
        signal: exitResult.signal,
        uptimeMs: childUptimeMs,
        restartCount,
        wasStopping: false,
        cause: "recycle",
      });
      nextSpawnEnv = { [FUSION_RECYCLE_RESTART_ENV]: "1" };
      continue;
    }

    /*
    FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
    The lifetime test the exit-timestamp reset was replaced with: a crash whose child outlived the
    healthy-run bound starts a fresh budget (a long healthy service that then died is not a crash loop),
    while a crash of a child that lived under the bound always consumes. Children living minutes consume
    budget — that is the shape that ran 28 times under the old 60 s exit-gap reset and never terminated.
    */
    if (childUptimeMs >= SUPERVISE_HEALTHY_RUN_MS) {
      restartCount = 0;
      // FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460): a child that outlived the healthy-run
      // bound ended its crash episode; a later crash opens a new one instead of extending the old notice.
      currentEpisodeId = null;
    }

    recordChildExit({
      pid: childPid,
      exitCode: exitResult.code,
      signal: exitResult.signal,
      uptimeMs: childUptimeMs,
      restartCount,
      wasStopping: false,
      cause: "crash",
    });

    restartCount++;
    if (restartCount > SUPERVISE_MAX_RESTARTS) {
      /*
      FNXC:SupervisorCrashBudget 2026-12-08-18:13 (RUFU-460):
      The terminal event itself is recorded so the give-up survives the death of this process: the next
      dashboard boot drains the pending record and reaches the operator mailbox through the one-shot
      notification seam. The parent holds no message store of its own, so a mailbox write cannot happen
      here by construction; the durable record is the honest ceiling of what this process can deliver.
      */
      recordChildExit({
        pid: childPid,
        exitCode: exitResult.code,
        signal: exitResult.signal,
        uptimeMs: childUptimeMs,
        restartCount: SUPERVISE_MAX_RESTARTS + 1,
        wasStopping: false,
        cause: "crash-loop-give-up",
      });
      logError(
        `\n[dashboard:supervisor] dashboard exited unexpectedly ${SUPERVISE_MAX_RESTARTS + 1} times.\n` +
        `Giving up. If using Tailscale Serve, the remote URL will return 502\n` +
        `until the dashboard is restarted manually:\n\n` +
        `  ${restartCommand}\n\n` +
        `Heap ceiling for this process group: ${ceilingCarry}.\n` +
        (ceiling.isV8Default
          ? `That is V8's own default: no ${MAX_OLD_SPACE_FLAG} appeared in execArgv or NODE_OPTIONS.\n` +
            `Verify and record the per-host value in docs/solutions/performance/dashboard-heap-growth-runbook.md.\n`
          : ``) +
        `To check if a listener is still active:\n` +
        `  curl http://127.0.0.1:${port}/api/health\n`,
      );
      exitProcess(1);
      return;
    }

    const delay = Math.min(
      SUPERVISE_BASE_DELAY_MS * Math.pow(2, restartCount - 1),
      SUPERVISE_MAX_DELAY_MS,
    );
    logLine(
      `[dashboard:supervisor] restarting in ${Math.round(delay / 1000)}s (attempt ${restartCount}/${SUPERVISE_MAX_RESTARTS}) · heap ceiling ${ceilingCarry}`,
    );
    await sleep(delay);
  }
}

/*
FNXC:SystemPanel 2026-07-12-14:05:
Attached (non-detached) supervised spawn: the child shares the parent's
foreground process group so the interactive TUI keeps terminal ownership.
Deliberately NOT superviseSpawn (its detached process group is what made the
supervised TUI unusable on a TTY); parent-death cleanup is handled by the
supervisor's own exit/SIGTERM handlers.
*/
function spawnAttached(command: string, args: string[], extraEnv?: Record<string, string>): { child: ChildProcess; waitExit: Promise<AttachedChildExit> } {
  const child = spawn(command, args, {
    stdio: "inherit",
    /*
    FNXC:SystemPanel 2026-07-25-10:05:
    FUSION_SUPERVISOR_PID lets the child verify this supervisor is its actual
    parent. Without it, any grandchild that inherits FUSION_RESTART_SUPERVISED
    (agent terminals, dev servers) would claim restart support it does not have.

    FNXC:DashboardRecycle 2026-12-08-19:26 (RUFU-460):
    extraEnv carries the one-shot re-attach marker on a planned recycle respawn; every other spawn
    passes undefined and the child inherits the plain supervised environment.
    */
    env: { ...process.env, FUSION_RESTART_SUPERVISED: "1", FUSION_SUPERVISOR_PID: String(process.pid), ...(extraEnv ?? {}) },
  });
  const waitExit = new Promise<AttachedChildExit>((resolve) => {
    child.on("close", (code, signal) => resolve({ code, signal }));
    child.on("error", () => resolve({ code: 1, signal: null }));
  });
  return { child, waitExit };
}

function formatSupervisorRestartCommand(command: string, respawnArgs: readonly string[], childArgs: readonly string[]): string {
  return [command, ...respawnArgs, ...childArgs].map(quoteShellArg).join(" ");
}

function quoteShellArg(value: string): string {
  if (/^[A-Za-z0-9_/:=.,+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replace(/'/g, "'\\''")}'`;
}
