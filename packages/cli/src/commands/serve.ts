/**
 * Headless Fusion Node server command.
 *
 * ⚠️ ARCHITECTURAL BOUNDARY: This module must NOT import from ./dashboard.js.
 *
 * The headless command (runServe) runs independently of the dashboard UI.
 * Shared task lifecycle helpers are imported from ./task-lifecycle.js, and
 * interactive port prompts from ./port-prompt.js. This ensures clean separation
 * between the runtime (headless) and UI (dashboard) command paths.
 */

import type { AddressInfo } from "node:net";
import { join, resolve as pathResolve } from "node:path";
import { launchUrl, secretForDisplay } from "./startup-secret.js";
import {
  CentralCore,
  TaskStore,
  PluginLoader,
  getTaskMergeBlocker,
  INSIGHT_EXTRACTION_SCHEDULE_NAME,
  processAndAuditInsightExtraction,
  getEnabledPiExtensionPaths,
  hydrateGrokApiKeyFromUserSettings,
  projectPiXaiModelsToGrokCli,
  FUSION_NON_RETRYABLE_EXIT_CODE,
} from "@fusion/core";
import type { AutomationRunResult, ScheduledTask } from "@fusion/core";
import { createServer, GitHubClient, createDashboardMissionForgeReader, createSkillsAdapter, getCliPackageVersion, getProjectSettingsPath, isUnresolvedCliPackageVersion, loadTlsCredentialsFromEnv, refreshAllCustomProviderModels, registerGithubTrackingHook, resolveGitLabClient } from "@fusion/dashboard";
import {
  ProjectEngineManager,
  PeerExchangeService,
  HybridExecutor,
  shouldUseHybridExecutor,
  setHostExtensionPaths,
  createFusionAuthStorage,
  createFusionModelRegistry,
  refreshFusionModelRegistry,
  LandedValidationEvidenceProvider,
  setLocalDashboardPort,
  startCloudLinkPresence,
  stopCloudLinkPresence,
} from "@fusion/engine";
import { setHostTaskStore, clearHostTaskStores } from "../extension.js";
import {
  wireShutdownCeiling,
  shutdownCensusProbes,
  describeActiveHandleCensus,
  type ShutdownCeilingWiring,
} from "../lib/shutdown-ceiling.js";
import type { ShutdownCeilingReason } from "@fusion/core";
import { resolveServeDaemonToken } from "./serve-daemon-token.js";
import {
  DefaultPackageManager,
  SettingsManager,
  discoverAndLoadExtensions,
  createExtensionRuntime,
} from "@earendil-works/pi-coding-agent";
import {
  getMergeStrategy,
  processPullRequestMergeTask,
  createGroupPrCallback,
  syncGroupPrCallback,
  createPrNodeGithubOps,
  createPrReconcileGithubOps,
} from "./task-lifecycle.js";
import { promptForPort } from "./port-prompt.js";
/*
FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
`fn serve` and `fn daemon` honour the same promise as `fn dashboard`: a fixed port the operator named is
bound exactly or the boot stops. The verdict and the holder read come from the shared modules, so a
surface cannot invent a third answer.
*/
import {
  assertExplicitPortFree,
  ExplicitPortInUseError,
  isExplicitFixedPort,
  parsePortIntent,
  withPromptedPort,
  type AssertPortFreeDeps,
  type PortIntent,
} from "./port-request.js";
import { formatPortConflictMessage, resolvePortHolder } from "./port-holder.js";
import { createReadOnlyProviderSettingsView } from "./provider-settings.js";
import { wrapAuthStorageWithApiKeyProviders } from "./provider-auth.js";
import { getPackageManagerAgentDir } from "./auth-paths.js";
import { createProjectScopedPackageManagerFactory } from "./skills-package-manager.js";
import { resolveHostRuntimeProjectPath } from "../project-context.js";
import { startMigrationHoldingServer } from "./migration-holding-server.js";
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
import { resolveSelfExtension } from "./self-extension.js";
import { registerCustomProviders, reregisterCustomProviders } from "./custom-provider-registry.js";
import { handleOpencodeGoApiKeySaved, syncStartupModels } from "./startup-model-sync.js";
import { ensureBundledCursorRuntimePluginInstalled, ensureBundledDependencyGraphPluginInstalled, ensureBundledGrokRuntimePluginInstalled, ensureBundledPluginInstalled, isBundledPluginId } from "../plugins/bundled-plugin-install.js";
import { ensureCwdProjectRegistered } from "./ensure-project-registered.js";
import { phaseTime } from "../startup-phase.js";

const DIAGNOSTIC_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
let diagnosticIntervalHandle: ReturnType<typeof setInterval> | null = null;
let serveStartTime = 0;
let serveDbHealthCheck: (() => boolean) | null = null;

/**
 * Resolve the project this host boots and binds, keeping the default-project boot binding.
 *
 * FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): this used to call `resolveProject(undefined)`,
 * which was fine only because that router consulted the stored default. It no longer does — a one-shot
 * command now targets cwd — and delegating here unchanged would have silently changed which project this
 * headless host boots and auto-registers. The shared boot helper keeps today's answer by name instead of by
 * router accident: default project when registered, else cwd discovery, else the raw cwd.
 */
async function resolveRuntimeProjectPath(): Promise<string> {
  return resolveHostRuntimeProjectPath();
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
 * @param dbHealthCheck - Optional function to check database health
 */
function logDiagnostics(prefix: string, dbHealthCheck?: () => boolean): void {
  const mem = process.memoryUsage();
  const uptime = Date.now() - serveStartTime;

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
  if (serveDbHealthCheck) {
    try {
      // This would be for store listener counts - not applicable in serve without store
      listenerInfo = "";
    } catch {
      // Ignore errors getting listener counts
    }
  }

  const logLine = `[${prefix}] diagnostics: uptime=${formatUptime(uptime)} ` +
    `rss=${formatBytes(mem.rss)} heap=${formatBytes(mem.heapUsed)}/${formatBytes(mem.heapTotal)} ` +
    `external=${formatBytes(mem.external)} arrayBuffers=${formatBytes(mem.arrayBuffers)} ` +
    `handles=${handleCount} requests=${requestCount} db=${dbHealth}${listenerInfo}`;

  console.log(logLine);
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
function setServeDbHealthCheck(check: () => boolean): void {
  serveDbHealthCheck = check;
}

/**
 * Register process lifecycle diagnostics for long-running process monitoring.
 * Logs memory usage, handle counts, and uptime at startup and every 30 minutes.
 * Also logs beforeExit and exit events for shutdown analysis.
 */
function ensureProcessDiagnostics(): void {
  // Log initial diagnostics at startup (before store is created)
  logDiagnostics("serve");

  // Register periodic diagnostics every 30 minutes
  diagnosticIntervalHandle = setInterval(() => {
    logDiagnostics("serve", serveDbHealthCheck ?? undefined);
  }, DIAGNOSTIC_INTERVAL_MS);
  diagnosticIntervalHandle.unref?.(); // Don't prevent process exit

  // Log beforeExit when event loop drains naturally
  process.on("beforeExit", (code: number) => {
    const uptime = Date.now() - serveStartTime;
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
    console.log(`[serve] beforeExit code=${code} uptime=${formatUptime(uptime)} handles=${handleCount} requests=${requestCount}`);
  });

  // Log exit event with exit code and uptime
  process.on("exit", (code: number) => {
    const uptime = Date.now() - serveStartTime;
    console.log(`[serve] exit code=${code} uptime=${formatUptime(uptime)}`);
  });

  // Log uncaught exceptions
  process.on("uncaughtExceptionMonitor", (error: Error) => {
    console.error(`[serve] uncaught exception pid=${process.pid}: ${error.stack || error.message}`);
  });

  // Log unhandled rejections
  process.on("unhandledRejection", (reason: unknown) => {
    const message = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error(`[serve] unhandled rejection pid=${process.pid}: ${message}`);
  });
}

export async function runServe(
  port: number,
  // FNXC:ServeSecureByDefault 2026-07-26-16:55: `noAuth` is the explicit opt-out from
  // the always-on bearer-token default (mirrors `fn dashboard --no-auth`).
  opts: { interactive?: boolean; paused?: boolean; host?: string; daemon?: boolean; noAuth?: boolean; noAutoRegister?: boolean; project?: string; portIntent?: PortIntent; allowMultipleEngines?: boolean; assertPortFreeDeps?: AssertPortFreeDeps } = {},
) {
  serveStartTime = Date.now();
  ensureProcessDiagnostics();

  const selectedHost = opts.host ?? "127.0.0.1";

  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  Port precedence is flag > `PORT` > default — the same table `fn dashboard` uses. `PORT` is a request in
  its own right (it is how a container names its own listen port, and `runServe` already honoured it), so
  it makes the port a promise too; it just is not an `--interactive` prompt, which is why the legacy shape
  below never treated it as one.

  When no intent is threaded (a harness calling `runServe` directly), the legacy resolution is preserved
  unchanged and stays a non-promise.
  */
  const portLaunchIntent = opts.portIntent ?? parsePortIntent({
    envValue: !opts.interactive && (port === 4040 || port === 0) ? process.env.PORT ?? null : null,
    defaultValue: port,
    host: selectedHost,
  });
  let portIntent = portLaunchIntent;
  let selectedPort = portIntent.requested;
  if (opts.interactive) {
    try {
      selectedPort = await promptForPort(selectedPort);
      portIntent = withPromptedPort(portIntent, selectedPort);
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
  The promise is checked before the holding page binds and before the backend factory opens a store, so a
  refused boot never stamps `store:open` provenance and never starts an engine lane.
  */
  /*
  FNXC:PortPromise 2026-11-24-13:58 (RUFU-1166, code-review P1):
  `assertPortFreeDeps` is the test seam for this call. Without it a unit test whose fixture names a port
  (e.g. `process.env.PORT = "4041"`) performs a REAL bind of that port inside the vitest worker, and a
  collision there does not report a red test - it reaches `process.exit(87)` and kills the worker. The
  production default is unchanged: a real bind of exactly the address the server will use.
  */
  try {
    await assertExplicitPortFree(portIntent, opts.assertPortFreeDeps);
  } catch (error) {
    if (error instanceof ExplicitPortInUseError) {
      console.error(`[serve] ${error.message}`);
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }

  const cwd = await resolveRuntimeProjectPath();

  /*
  FNXC:MigrationHoldingPage 2026-11-24-11:13 (RUFU-1166):
  `fn serve` owns a known operator-facing port before its direct backend factory
  boot. Hold that port through SQLite→PostgreSQL cutover and forward progress,
  then release it immediately before the real listener binds. Bind failure is soft
  for a request that may land elsewhere and fatal for a promised port.
  */
  let migrationHoldingServer: Awaited<ReturnType<typeof startMigrationHoldingServer>> = null;
  try {
    migrationHoldingServer = await startMigrationHoldingServer({
      port: selectedPort,
      host: selectedHost,
      strict: isExplicitFixedPort(portIntent),
      portSource: portIntent.source,
      log: (message) => console.log(`[serve] ${message}`),
    });
  } catch (error) {
    if (error instanceof ExplicitPortInUseError) {
      console.error(`[serve] ${error.message}`);
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }

  // ── CentralCore: global coordination + ntfy project ID lookup ─────────
  //
  // Created once and reused for:
  //   1. Looking up the registered project ID for NtfyNotifier (via ProjectEngine)
  //   2. Passed to ProjectEngine/InProcessRuntime for concurrency coordination
  //   3. Node registration for cluster awareness
  //
  let ntfyProjectId: string | undefined;
  let sharedCentralCore: CentralCore | null = null;
  /*
   * FNXC:SqliteFinalRemoval 2026-06-26-11:10:
   * The SQLite CentralDatabase path is removed (VAL-REMOVAL-005). CentralCore
   * needs its AsyncDataLayer attached to function against PostgreSQL. We use
   * the same startup factory the engine uses to resolve the backend, extract
   * the asyncLayer for CentralCore, then pass the full boot result (including
   * the TaskStore) as the externalTaskStore for the cwd project's engine so
   * the connection pool is shared — no second embedded PG instance is started.
   */
  const { createTaskStoreForBackend, buildConsumerId } = await import("@fusion/core");
  /*
   * FNXC:PostgresFinalCutover 2026-07-14-17:20:
   * Serve must share one successfully booted PostgreSQL layer between CentralCore and the cwd engine. A backend boot error is fatal; constructing a layerless CentralCore would make project discovery appear empty and split control-plane state.
   *
   * FNXC:FasterStartup 2026-07-14-23:55:
   * Phase labels mirror dashboard so time-to-listen can be compared across surfaces.
   */
  const serveStartedAt = Date.now();
  const logPhase = (message: string, scope = "serve") => console.log(`[${scope}] ${message}`);
  const centralBootResult = await phaseTime(
    "backend.factory",
    () => createTaskStoreForBackend({
      rootDir: cwd,
      /*
      FNXC:CrossProcessDeleteObservation 2026-08-01-13:03:
      serve shares this store with the engine, whose runtime starts the durable consumer. Give the
      shared store the engine identity so its cursor survives restart and cross-process deletes reach
      runtime observers even though this headless path never calls dashboard watch().
      */
      consumerId: buildConsumerId("engine"),
      onMigrationProgress: (event) => migrationHoldingServer?.setMigrationProgress(event),
    }),
    logPhase,
  );
  /*
  FNXC:FasterStartup 2026-07-15-12:38:
  Preserve both the timed backend-factory phase and the host-store injection during rebases. The serve command must report its critical-path duration without allowing host fn_* tools to boot a second TaskStore pool.
  */
  setHostTaskStore(cwd, centralBootResult.taskStore);
  let centralBackendShutdownPromise: Promise<void> | undefined;
  const shutdownCentralBackendOnce = (): Promise<void> => {
    centralBackendShutdownPromise ??= centralBootResult.shutdown();
    return centralBackendShutdownPromise;
  };
  sharedCentralCore = new CentralCore(undefined, { asyncLayer: centralBootResult.asyncLayer });
  try {
    await phaseTime("centralCore.init", () => sharedCentralCore!.init(), logPhase);
  } catch (error) {
    /* FNXC:PostgresServeLifecycle 2026-07-14-18:03: A failed shared CentralCore boot occurs before serve installs signal teardown, so release the sole shared TaskStore pool and embedded lifecycle here. */
    await shutdownCentralBackendOnce().catch(() => undefined);
    throw error;
  }

  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  Same seam as `fn dashboard`: the store is open, the engine manager does not exist yet, so no lane has been
  constructed. A second `fn serve` against a database another process owns exits 87 here rather than adding a
  second scheduler/triage/executor/merge fleet beside the first — the half of the incident that made it more
  than cosmetic (double polling, double spend, a queue split across owners). The lease releases on shutdown.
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
  {
    const { guardEngineDatabaseClaim } = await import("./engine-claim-guard.js");
    engineClaimGuard = await guardEngineDatabaseClaim({
      store: centralBootResult.taskStore,
      role: "serve",
      allowMultipleEnginesFlag: opts.allowMultipleEngines === true,
      log: { error: (message) => console.error(message), warn: (message) => console.warn(message) },
      claimLostTeardown: (report) => {
        if (report.outcome === "lost-to-foreign-owner") {
          requestClaimLossShutdown(FUSION_NON_RETRYABLE_EXIT_CODE);
        }
      },
    });
  }

  let startupEngineManager: ProjectEngineManager | undefined;
  try {

  // ── ProjectEngineManager: uniform engine lifecycle for all projects ──
  //
  // Every registered project gets an identical ProjectEngine with the
  // full subsystem set (Scheduler, Triage, Executor, auto-merge, PR
  // monitor, notifier, cron, settings listeners). No project is special.
  //
  const githubClient = new GitHubClient(process.env.GITHUB_TOKEN);

  // Post-run callback for memory insight extraction processing
  const onMemoryInsightRunProcessed = async (
    schedule: ScheduledTask,
    result: AutomationRunResult,
  ): Promise<void> => {
    // Only process the memory insight extraction schedule
    if (schedule.name !== INSIGHT_EXTRACTION_SCHEDULE_NAME) {
      return;
    }

    // Extract the AI step output from the result
    const stepResults = result.stepResults ?? [];
    // Step name updated in FN-1477 to include pruning
    const aiStep = stepResults.find(
      (sr) => sr.stepName === "Extract Memory Insights and Prune" || sr.stepName === "Extract Memory Insights",
    );

    if (!aiStep) {
      console.log(`[memory-audit] No insight extraction step found in ${schedule.name} result`);
      return;
    }

    console.log(`[memory-audit] Processing memory insight extraction run...`);

    try {
      const auditReport = await processAndAuditInsightExtraction(cwd, {
        rawResponse: aiStep.output ?? "",
        stepSuccess: aiStep.success,
        runAt: result.startedAt,
        error: aiStep.error,
      });

      const pruneStatus = auditReport.pruning.applied
        ? ` | Pruned: ${auditReport.pruning.originalSize} → ${auditReport.pruning.newSize} chars`
        : ` | Pruning: ${auditReport.pruning.reason}`;

      console.log(
        `[memory-audit] ✓ Audit complete — Health: ${auditReport.health}, ` +
        `Insights: ${auditReport.insightsMemory.insightCount}${pruneStatus}`,
      );
    } catch (err) {
      console.error(
        `[memory-audit] ✗ Failed to process insight extraction: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };

  const registered = await ensureCwdProjectRegistered({
    cwd,
    central: sharedCentralCore,
    logPrefix: "serve",
    autoRegister: !opts.noAutoRegister,
  });
  ntfyProjectId = registered?.id;

  try {
    registerGithubTrackingHook?.();
  } catch {
    // Some tests partially mock @fusion/dashboard and omit this export.
  }

  const resolvedCliPackageVersion = getCliPackageVersion(import.meta.url);
  const cliPackageVersion = isUnresolvedCliPackageVersion(resolvedCliPackageVersion) ? undefined : resolvedCliPackageVersion;

  const engineManager: ProjectEngineManager = startupEngineManager = new ProjectEngineManager(sharedCentralCore, {
    cliPackageVersion,
    getMergeStrategy,
    processPullRequestMerge: (s, wd, taskId, signal) =>
      processPullRequestMergeTask(s, wd, taskId, githubClient, getTaskMergeBlocker, signal),
    createGroupPr: createGroupPrCallback(githubClient),
    syncGroupPr: syncGroupPrCallback(githubClient),
    /*
    FNXC:PrMergeAutoMerge 2026-08-09-10:59:
    Serve may own several engines. Bind native auto-merge policy to the runtime
    TaskStore instead of guessing task ownership from a project-scoped task ID.
    */
    createPrNodeGithubOps: (taskStore) => createPrNodeGithubOps(githubClient, {
      isNativeAutoMergeEnabled: async () => (await taskStore.getSettings()).githubNativeAutoMerge === true,
    }),
    prReconcileGithubOps: createPrReconcileGithubOps(githubClient),
    // FNXC:MissionValidationEvidence 2026-10-04-22:32:
    // The selected engine store resolves its own configured GitLab read client.
    // This keeps serve's multi-project validation evidence project-scoped.
    createMissionValidationEvidenceProvider: (taskStore) => new LandedValidationEvidenceProvider(undefined, createDashboardMissionForgeReader({
      githubClient,
      getGitLabClient: async () => {
        const resolved = await resolveGitLabClient(taskStore);
        return resolved.ok ? resolved.client : undefined;
      },
    })),
    getTaskMergeBlocker,
    onInsightRunProcessed: (s: unknown, r: unknown) => onMemoryInsightRunProcessed(s as ScheduledTask, r as AutomationRunResult),
    // FNXC:SqliteFinalRemoval 2026-06-26-11:15: share the central boot's TaskStore
    // as the externalTaskStore so the cwd engine reuses the same connection pool
    // (no second embedded PG).
    // FNXC:FasterStartup 2026-07-14-23:55: Manager only injects this store when
    // the project's working directory matches the store root (multi-project safe).
    externalTaskStore: centralBootResult.taskStore,
  });

  /*
  FNXC:FasterStartup 2026-07-15-00:20:
  Apply --paused before any ensureEngine/startAll so recovery, merge enqueue,
  and deferred OAuth side effects observe enginePaused on the shared factory
  store (cwd path). Idempotent re-apply on the primary store after ensure.
  Matches dashboard's pause-before-engine ordering.
  */
  if (opts.paused) {
    await centralBootResult.taskStore.updateSettings({ enginePaused: true });
    console.log("[engine] Starting in paused mode — automation disabled");
  }

  /*
  FNXC:FasterStartup 2026-07-14-23:55:
  Do not await startAll() before listen — multi-project count must not gate
  HTTP readiness. Warm the primary project (cwd / flag / default) fully so
  createServer receives a live engine; other projects continue via startAll
  + reconciliation in the background.
  */
  void engineManager.startAll().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[serve] Background startAll failed: ${message}`);
  });
  engineManager.startReconciliation();

  let hybridExecutor: HybridExecutor | null = null;
  const hybridGate = await shouldUseHybridExecutor(sharedCentralCore);
  console.log(`[serve] hybrid executor gate: enabled=${hybridGate.enabled} reason=${hybridGate.reason}`);
  /*
  FNXC:HybridExecutorBoot 2026-09-26-02:49:
  RUFU-322: `initialize()` used to be awaited here, between boot start and
  `migrationHoldingServer?.close()` + `app.listen()`. It walks every registered project serially,
  booting a scoped TaskStore per project for the concurrency settings read, and while it was pending
  the holding server still owned the operator's port and answered every `/api/` route — reads and
  mutations alike — with 503 "Fusion is starting (database migration may be in progress)", even though
  no migration was running. Port release no longer depends on it: the boot is backgrounded below and
  readiness for isolation transitions is carried separately by `whenReady()`.
  */
  if (hybridGate.enabled) {
    hybridExecutor = new HybridExecutor(sharedCentralCore);
    /*
    FNXC:HybridExecutorBoot 2026-09-26-02:26:
    RUFU-322: backgrounded on the same contract as `engineManager.startAll()` above — HTTP readiness
    must not depend on per-project runtime boot. A rejected boot is now a warning instead of a boot
    crash: one unreachable project's settings used to take `serve` down with it, and the isolation
    transition route already reports executor readiness honestly.
    */
    void hybridExecutor.initialize().catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[serve] Background HybridExecutor.initialize failed: ${message}`);
    });
  }

  // Backfill Claude Code skills for any registered project that's missing
  // `.claude/skills/fusion`. Runs only when pi-claude-cli is configured; for
  // users on the direct Anthropic provider this is a no-op and leaves no
  // trace in the project tree. Non-blocking — we don't want a slow FS to
  // delay server listen.
  void (async () => {
    try {
      if (!sharedCentralCore) return;
      const projects = await sharedCentralCore.listProjects();
      ensureClaudeSkillsForAllProjectsOnStartup(
        projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
      );
    } catch (err) {
      console.warn(
        `[fusion] Claude skill reconciliation failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  })();

  // ── PeerExchangeService: gossip protocol for mesh peer discovery ──────
  //
  // Periodically exchanges peer information with connected remote nodes
  // to keep the mesh state up-to-date across all nodes.
  // Uses sharedCentralCore since it's the CentralCore instance available at this point.
  //
  let peerExchangeService: PeerExchangeService | null = null;
  if (sharedCentralCore) {
    peerExchangeService = new PeerExchangeService(sharedCentralCore);
    try {
      peerExchangeService.start();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[serve] Failed to start peer exchange service: ${message}`);
    }
  }

  const projects = sharedCentralCore ? await sharedCentralCore.listProjects() : [];

  /*
   FNXC:ServeFallbackOwnership 2026-12-10-23:17:
   The fallback arm below must not select a project this node is forbidden to boot. Asking the
   engine manager for its own bootable set keeps the selection and the boot guard on ONE predicate,
   so they cannot disagree; measuring them apart is what took production down on 2026-12-10 (a
   project assigned to another registered node was both the cwd project and projects[0], both arms
   fell through, and serve exited 1 into systemd start-limit-hit).
   A failing filter never withholds the raw list: refusing to answer is not a reason to idle the
   host, and the manager's own fail-safe (orphan assignment boots, broken registry read boots
   everything) already covers the degraded cases.
   */
  let bootableProjects = projects;
  if (engineManager && projects.length > 0) {
    try {
      bootableProjects = await engineManager.listBootableProjects(projects);
    } catch (err) {
      console.warn(
        `[serve] bootable-project filter unavailable, falling back to the raw registry list: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  const resolvePrimaryEngine = async (): Promise<{
    engine: import("@fusion/engine").ProjectEngine;
    source: "cli-flag" | "default-setting" | "cwd" | "fallback";
  } | null> => {
    const ensure = async (projectId: string, source: "cli-flag" | "default-setting" | "cwd" | "fallback") => {
      const engine = await phaseTime(
        `engine: ensureEngine(${source})`,
        () => engineManager.ensureEngine(projectId),
        logPhase,
      );
      return { engine, source };
    };

    if (opts.project) {
      const byIdProject = projects.find((project) => project.id === opts.project);
      if (byIdProject) {
        return ensure(byIdProject.id, "cli-flag");
      }

      const projectMatch = projects.find((project) => project.name === opts.project);
      if (projectMatch) {
        return ensure(projectMatch.id, "cli-flag");
      }

      console.error(`[serve] --project "${opts.project}" did not match any registered project`);
      // FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0): hand the lease back before any
      // hard exit - `process.exit` runs no teardown, and a lease left `held` refuses the corrected relaunch.
      // A swallowed release is how a clean exit becomes a 90-second outage: name it, do not hide it.
      await engineClaimGuard?.release().catch((releaseError: unknown) => {
        console.warn(`[serve] database engine claim release failed: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`);
      });
      process.exit(1);
      return null;
    }

    const defaultProjectId = await sharedCentralCore?.getDefaultProjectId?.();
    if (defaultProjectId) {
      try {
        return await ensure(defaultProjectId, "default-setting");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[serve] defaultProjectId ${defaultProjectId} failed to start — falling through: ${message}`);
      }
    }

    if (ntfyProjectId) {
      try {
        return await ensure(ntfyProjectId, "cwd");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[serve] cwd project engine failed to start — falling through: ${message}`);
      }
    }

    // FNXC:ServeFallbackOwnership 2026-12-10-23:17: the raw list can lead with a project owned by
    // another registered node, which ensureEngine refuses; that refusal used to be the only thing
    // standing between this arm and a healthy servable project, so the arm must offer bootable ones.
    if (bootableProjects.length === 0) {
      return null;
    }
    /*
    FNXC:DelegationNodeIdentity 2026-12-10-01:16:
    This was the ONLY ensure() call in resolvePrimaryEngine without a catch. On the shared
    database the workhorse flip (2026-12-10) measured projects[0] failing working-directory
    resolution (no path mapping on this node), the raw error escaped serve, and the process
    exited 1 into a docker crash loop (10 restarts). One project's engine failing to start must
    never kill the serve process - the other two selection arms already fall through; so does
    this one. A null primary engine is a handled state (it is what "no registered projects"
    returns), so falling through here is safe.
    */
    /*
    FNXC:ServeFallbackIteration 2026-12-10-23:42:
    The fallback arm used to offer exactly ONE project and read its refusal as fatal. Measured
    2026-12-10 00:36:55 CET on production, one minute after the ownership filter landed:
    `[serve] fallback project proj_03d833f505c94f56 failed to start — falling through: Project … is
    paused` → `[serve] No engines started` → `exit code=1`. The project was bootable (not owned by
    another node) and merely paused, so a healthy servable project existed one position further down
    the list and the host still died.

    That is the shape the FNXC:DelegationNodeIdentity note above promises cannot happen — "one
    project's engine failing to start must never kill the serve process" — except that promise only
    covered a project whose ensure() THREW. A refusal is equally fatal when it is the last project
    offered, so the arm now walks the bootable list and returns the first engine that accepts, which
    is the same contract the cwd and default-setting arms already keep by falling through.
    A refusal that no longer applies is logged per candidate; exhausting the list still returns null,
    and "No engines started" remains the honest answer when there is genuinely nothing to serve.
    */
    for (const candidate of bootableProjects) {
      try {
        return await ensure(candidate.id, "fallback");
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[serve] fallback project ${candidate.id} failed to start — falling through: ${message}`);
      }
    }
    return null;
  };

  const primarySelection = await resolvePrimaryEngine();
  if (!primarySelection) {
    console.error("[serve] No engines started — registry empty or all engines failed to start. Exiting.");
    // FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0): see the release above; a boot
    // that never got its lanes must still not leave a 90 s lease standing between it and its retry.
    // FNXC:DatabaseEngineClaim 2026-11-26-17:02 (RUFU-1220): the failure is logged, never swallowed — a
    // release that silently failed is indistinguishable from one that never ran, and both cost a TTL.
    await engineClaimGuard?.release().catch((releaseError: unknown) => {
      console.warn(`[serve] database engine claim release failed: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`);
    });
    process.exit(1);
    return;
  }

  const primaryEngine = primarySelection.engine;
  const primaryProjectId = primaryEngine.getProjectId();
  ntfyProjectId = primaryProjectId;
  const primaryProject = projects.find((project) => project.id === primaryProjectId);
  const primaryProjectName = primaryProject?.name ?? primaryProjectId;
  const primaryCwd = primaryEngine.getWorkingDirectory();
  console.log(
    `[serve] HTTP layer bound to project ${primaryProjectName} (${primaryProjectId}) [source: ${primarySelection.source}]`,
  );

  const store = primaryEngine.getTaskStore();

  // InProcessRuntime does not call store.watch() — do it here so SSE events
  // and file-watcher triggers are active for the HTTP layer.
  await store.watch();

  // Set up database health check for diagnostics
  setServeDbHealthCheck(() => store.healthCheck());

  // Re-apply pause on the primary store when it is not the factory/cwd share
  // (non-cwd --project / fallback). No-op when already set on the shared store.
  if (opts.paused) {
    await store.updateSettings({ enginePaused: true });
  }

  // ── PluginStore: plugin installation management ─────────────────────
  //
  // SQLite-backed plugin persistence for the Settings → Plugins experience.
  // Enables the PluginManager UI to list, install, enable, disable, and
  // configure plugins via the /api/plugins REST endpoints.
  //
  // Note: InProcessRuntime creates its own PluginStore/PluginLoader/PluginRunner
  // internally for task-execution plugin hooks. These instances here serve the
  // HTTP plugin-management API routes and are intentionally separate.
  //
  const pluginStore = store.getPluginStore();
  await pluginStore.init();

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

  try {
    const installStatus = await ensureBundledDependencyGraphPluginInstalled(pluginStore, pluginLoader);
    if (installStatus === "installed") {
      console.log("[plugins] Installed bundled Dependency Graph plugin");
    } else if (installStatus === "missing-bundle") {
      console.warn("[plugins] Bundled Dependency Graph plugin was not found in this build");
    }
  } catch (err) {
    console.warn(`[plugins] Failed to auto-install bundled Dependency Graph plugin: ${err instanceof Error ? err.message : err}`);
  }

  /*
   * FNXC:GrokCliRouting 2026-07-09-23:05:
   * FN-7761: packaged `fn serve` must make the bundled Grok CLI runtime discoverable before any message-sending lane starts. Otherwise grok-cli/no-key selections fall through to the direct xAI endpoint and incorrectly ask for GROK_API_KEY even though the `grok` CLI owns auth.
   */
  try {
    const installStatus = await ensureBundledGrokRuntimePluginInstalled(pluginStore, pluginLoader);
    if (installStatus === "installed") {
      console.log("[plugins] Installed bundled Grok CLI runtime plugin");
    } else if (installStatus === "missing-bundle") {
      console.warn("[plugins] Bundled Grok CLI runtime plugin was not found in this build");
    }
  } catch (err) {
    console.warn(`[plugins] Failed to auto-install bundled Grok CLI runtime plugin: ${err instanceof Error ? err.message : err}`);
  }

  /*
   * FNXC:CursorCli 2026-08-16-04:05:
   * FN-9093: `cursor-cli` is runtime-routed with a fail-fast missing-runtime error, but the provider card's
   * Enable action only flips `useCursorCli` in settings — nothing registered fusion-plugin-cursor-runtime,
   * so every Cursor selection failed with "install and enable the Cursor runtime plugin" even after enabling.
   * Mirror the FN-7761 Grok eager bootstrap so the Cursor runtime is discoverable before any session lane starts.
   */
  try {
    const installStatus = await ensureBundledCursorRuntimePluginInstalled(pluginStore, pluginLoader);
    if (installStatus === "installed") {
      console.log("[plugins] Installed bundled Cursor CLI runtime plugin");
    } else if (installStatus === "missing-bundle") {
      console.warn("[plugins] Bundled Cursor CLI runtime plugin was not found in this build");
    }
  } catch (err) {
    console.warn(`[plugins] Failed to auto-install bundled Cursor CLI runtime plugin: ${err instanceof Error ? err.message : err}`);
  }

  /* FNXC:AntigravityProvider 2026-09-20-18:32: Register the agy runtime before serve-owned agent/chat sessions resolve their provider. */
  try {
    const installStatus = await ensureBundledPluginInstalled(pluginStore, pluginLoader, "fusion-plugin-antigravity-runtime");
    if (installStatus === "installed") console.log("[plugins] Installed bundled Antigravity runtime plugin");
    else if (installStatus === "missing-bundle") console.warn("[plugins] Bundled Antigravity runtime plugin was not found in this build");
  } catch (err) {
    console.warn(`[plugins] Failed to auto-install bundled Antigravity runtime plugin: ${err instanceof Error ? err.message : err}`);
  }

  // Lazy-install hook for bundled runtime plugins (Hermes/OpenClaw/Paperclip/Grok).
  const ensureBundledPluginInstalledCallback = async (pluginId: string): Promise<boolean> => {
    if (!isBundledPluginId(pluginId)) {
      console.warn(`[plugins] ensureBundledPluginInstalled: unknown bundled plugin id "${pluginId}"`);
      return false;
    }
    try {
      const status = await ensureBundledPluginInstalled(pluginStore, pluginLoader, pluginId);
      if (status === "missing-bundle") {
        console.warn(`[plugins] Bundled plugin "${pluginId}" was not found in this build`);
        return false;
      }
      if (status === "installed") {
        console.log(`[plugins] Installed bundled plugin "${pluginId}"`);
      } else if (status === "updated") {
        console.log(`[plugins] Updated bundled plugin "${pluginId}"`);
      }
      return true;
    } catch (err) {
      console.warn(`[plugins] Failed to auto-install bundled plugin "${pluginId}": ${err instanceof Error ? err.message : err}`);
      throw err;
    }
  };

  // Auto-load all enabled plugins so runtime UI (NewAgentDialog, AgentDetailView)
  // can discover installed runtimes like Hermes and OpenClaw.
  /*
  FNXC:PluginPostgresSchema 2026-07-14-21:48:
  Optional plugin module-load failures remain nonfatal for serve compatibility. A schema initialization failure from a loaded plugin is instead a fatal storage-integrity error and must escape startup rather than being swallowed by the module-load catch.
  */
  try {
    const { loaded, errors } = await pluginLoader.loadAllPlugins();
    console.log(`[plugins] Loaded ${loaded} plugins (${errors} errors)`);
  } catch (err) {
    console.error(
      `[plugins] Failed to load plugins: ${err instanceof Error ? err.message : err}`
    );
  }

  /*
  FNXC:PluginPostgresSchema 2026-07-14-23:31:
  PluginLoader owns schema execution before each plugin's onLoad hook. Hosts must not replay the collected contracts after loadAllPlugins because duplicate PostgreSQL transactions and advisory-lock acquisition add startup contention without strengthening the fail-closed contract.
  */

  // Get subsystems from the primary engine for the HTTP layer
  const heartbeatMonitor = primaryEngine.getRuntime().getHeartbeatMonitor();
  const missionAutopilot = primaryEngine.getRuntime().getMissionAutopilot();
  const missionExecutionLoop = primaryEngine.getRuntime().getMissionExecutionLoop();
  const automationStore = primaryEngine.getAutomationStore();

  const authStorage = createFusionAuthStorage();
  const modelRegistry = await createFusionModelRegistry(authStorage);
  hydrateGrokApiKeyFromUserSettings((message) => console.warn(`[extensions] ${message}`));
  const dashboardAuthStorage = wrapAuthStorageWithApiKeyProviders(authStorage, modelRegistry);

  // PackageManager may be used for skills adapter even if extension loading fails
  let packageManager: DefaultPackageManager | undefined;
  try {
    const agentDir = getPackageManagerAgentDir();
    packageManager = new DefaultPackageManager({
      cwd: primaryCwd,
      agentDir,
      settingsManager: createReadOnlyProviderSettingsView(primaryCwd, agentDir) as unknown as SettingsManager,
    });
    const resolvedPaths = await packageManager.resolve();
    const packageExtensionPaths = resolvedPaths.extensions
      .filter((r) => r.enabled)
      .map((r) => r.path);

    // Conditionally load the vendored pi-claude-cli extension so the user's
    // "Anthropic — via Claude CLI" provider routing takes effect without
    // requiring a manual `pi-claude-cli` install.
    const claudeCliPaths = await (async () => {
      try {
        const globalSettings = await store.getGlobalSettingsStore().getSettings();
        const result = resolveClaudeCliExtensionPaths(globalSettings);
        setCachedClaudeCliResolution(result.resolution);
        if (result.warning) {
          console.warn(`[extensions] pi-claude-cli: ${result.warning}`);
        }
        return result.paths;
      } catch (err) {
        console.warn(
          `[extensions] Unable to evaluate useClaudeCli setting: ${err instanceof Error ? err.message : String(err)}`,
        );
        setCachedClaudeCliResolution(null);
        return [];
      }
    })();

    const droidCliPaths = await (async () => {
      try {
        const globalSettings = await store.getGlobalSettingsStore().getSettings();
        const result = resolveDroidCliExtensionPaths(globalSettings);
        setCachedDroidCliResolution(result.resolution);
        if (result.warning) {
          console.warn(`[extensions] droid-cli: ${result.warning}`);
        }
        return result.paths;
      } catch (err) {
        console.warn(
          `[extensions] Unable to evaluate useDroidCli setting: ${err instanceof Error ? err.message : String(err)}`,
        );
        setCachedDroidCliResolution(null);
        return [];
      }
    })();

    const llamaCppPaths = await (async () => {
      try {
        const globalSettings = await store.getGlobalSettingsStore().getSettings();
        const result = resolveLlamaCppExtensionPaths(globalSettings);
        setCachedLlamaCppResolution(result.resolution);
        if (result.warning) {
          console.warn(`[extensions] llama-cpp: ${result.warning}`);
        }
        return result.paths;
      } catch (err) {
        console.warn(
          `[extensions] Unable to evaluate useLlamaCpp setting: ${err instanceof Error ? err.message : String(err)}`,
        );
        setCachedLlamaCppResolution(null);
        return [];
      }
    })();

    // Inject the cli's own extension so fn_* tools register globally without
    // requiring `pi install npm:@runfusion/fusion`.
    const selfExtension = resolveSelfExtension();
    const selfExtensionPaths = selfExtension.status === "ok" ? [selfExtension.path] : [];
    if (selfExtension.status !== "ok") {
      console.warn(`[extensions] self: ${selfExtension.reason}`);
    }
    setHostExtensionPaths(selfExtensionPaths);

    const extensionsResult = await discoverAndLoadExtensions(
      [
        ...selfExtensionPaths,
        ...getEnabledPiExtensionPaths(primaryCwd),
        ...packageExtensionPaths,
        ...claudeCliPaths,
        ...droidCliPaths,
        ...llamaCppPaths,
      ],
      primaryCwd,
      join(primaryCwd, ".fusion", "disabled-auto-extension-discovery"),
    );

    for (const { path, error } of extensionsResult.errors) {
      console.log(`[extensions] Failed to load ${path}: ${error}`);
    }

    for (const {
      name,
      config,
      extensionPath,
    } of extensionsResult.runtime.pendingProviderRegistrations) {
      try {
        modelRegistry.registerProvider(name, config);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.log(
          `[extensions] Failed to register provider from ${extensionPath}: ${message}`,
        );
      }
    }

    extensionsResult.runtime.pendingProviderRegistrations = [];
    /*
    FNXC:ModelRegistry 2026-07-21-17:15:
    Bound post-extension refresh so a hung remote catalog cannot leave serve stuck before listen.
    */
    await refreshFusionModelRegistry(modelRegistry, {
      log: (message) => console.log(`[extensions] ${message}`),
    });
    projectPiXaiModelsToGrokCli(modelRegistry, (message) => console.warn(`[extensions] ${message}`));

    try {
      const globalSettings = await store.getGlobalSettingsStore().getSettings();
      await registerCustomProviders(
        modelRegistry,
        globalSettings.customProviders,
        (message) => console.log(`[custom-providers] ${message}`),
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[custom-providers] Failed to load custom providers from global settings: ${message}`);
    }

  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`[extensions] Failed to discover extensions: ${message}`);
    createExtensionRuntime();
    await refreshFusionModelRegistry(modelRegistry, {
      log: (message) => console.log(`[extensions] ${message}`),
    });
    projectPiXaiModelsToGrokCli(modelRegistry, (message) => console.warn(`[extensions] ${message}`));
  }

  void syncStartupModels({
    getSettings: () => store.getSettings(),
    authStorage: dashboardAuthStorage,
    modelRegistry,
    log: (scope, message) => console.log(`[${scope}] ${message}`),
  });

  store.on("settings:updated", ({ settings, previous }) => {
    const currentProviders = settings.customProviders;
    const previousProviders = previous.customProviders;
    if (JSON.stringify(currentProviders ?? []) === JSON.stringify(previousProviders ?? [])) {
      return;
    }

    void reregisterCustomProviders(
      modelRegistry,
      previousProviders,
      currentProviders,
      (message) => console.log(`[custom-providers] ${message}`),
    ).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[custom-providers] Failed to refresh custom providers: ${message}`);
    });
  });

  // ── Daemon token resolution ─────────────────────────────────────────────
  /*
  FNXC:ServeSecureByDefault 2026-07-26-16:55:
  Token resolution is now UNCONDITIONAL, not gated on `--daemon`. Plain `fn serve`
  previously started with no token, so `createServer` installed no auth middleware and
  the whole API (including POST /api/approvals/:id/decision) was reachable
  unauthenticated — the hole an AI agent used to self-approve destructive actions.
  `fn serve` now always resolves/mints a persisted token (env > stored > generated,
  matching `fn daemon` and `fn dashboard`) unless the operator explicitly passes
  `--no-auth`. The resolved token/URL is printed after listen so operators can still
  connect (see the startup banner below).
  */
  const daemonToken = await resolveServeDaemonToken({ noAuth: opts.noAuth });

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
      if (cached?.enabledKey === enabledKey) return cached.skills;
      if (enabledPlugins.length === 0) {
        const skills: ReturnType<PluginLoader["getPluginSkills"]> = [];
        pluginSkillCache.set(normalizedRootDir, { enabledKey, skills });
        return skills;
      }

      /*
       * FNXC:PluginSkills 2026-07-10-00:00:
       * Same-root skill discovery must reuse the daemon's active PluginLoader; request-scoped loaders are only for other project roots and are stopped after metadata collection to avoid leaking plugin side effects or SQLite handles.
       */
      if (normalizedRootDir === pathResolve(store.getRootDir())) {
        const enabledIds = new Set(enabledPlugins.map((plugin) => plugin.id));
        const skills = pluginLoader.getPluginSkills().filter((entry) => enabledIds.has(entry.pluginId));
        pluginSkillCache.set(normalizedRootDir, { enabledKey, skills });
        return skills;
      }

      const scopedPluginStore = targetStore.getPluginStore();
      /*
       * FNXC:PluginSkillsPostgres 2026-07-14-17:47:
       * Request-scoped skill discovery is read-only across every CLI server surface. Loading and stopping plugins here must not rewrite durable runtime state for the target project.
       */
      const scopedPluginLoader = new PluginLoader({
        pluginStore: scopedPluginStore,
        taskStore: targetStore,
        persistRuntimeState: false,
      });
      try {
        await scopedPluginStore.init();
        const { errors } = await scopedPluginLoader.loadAllPlugins();
        if (errors > 0) {
          console.warn(`[plugins] Project-scoped plugin skill loading for ${normalizedRootDir} had ${errors} error(s)`);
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
         * `fn serve` may serve a project other than the daemon startup root. Resolve plugin skills through a requesting-root PluginStore so plugin:<id> catalog entries follow that project's enablement and cannot leak from the daemon root.
         */
        getPluginSkills: getProjectScopedPluginSkills,
      })
    : undefined;

  const app = createServer(store, {
    engine: primaryEngine,
    engineManager,
    centralCore: sharedCentralCore ?? undefined,
    onMerge: (taskId) => primaryEngine.onMerge(taskId),
    authStorage: dashboardAuthStorage,
    modelRegistry,
    automationStore,
    missionAutopilot,
    missionExecutionLoop,
    heartbeatMonitor: heartbeatMonitor
      ? {
          rootDir: primaryCwd,
          startRun: heartbeatMonitor.startRun.bind(heartbeatMonitor),
          executeHeartbeat: heartbeatMonitor.executeHeartbeat.bind(heartbeatMonitor),
          stopRun: heartbeatMonitor.stopRun.bind(heartbeatMonitor),
        }
      : undefined,
    pluginStore,
    pluginLoader,
    /*
    FNXC:GrokCliRouting 2026-07-15-10:17:
    Pass the engine PluginRunner (getRuntimeById), not the bare PluginLoader, so chat/merge/PR routes can resolve grok-cli/no-key via the Grok runtime. PluginLoader stays on pluginLoader for install/load APIs.
    */
    pluginRunner: primaryEngine.getPluginRunner?.(),
    ensureBundledPluginInstalled: ensureBundledPluginInstalledCallback,
    onProjectFirstAccessed: (projectId: string) => engineManager.onProjectAccessed(projectId),
    onProjectRegistered: ({ path }) => {
      // Fire-and-forget: install the fusion Claude-skill when pi-claude-cli
      // is configured. The runner logs its own outcome and swallows errors.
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
        (scope, message) => console.log(`[${scope}] ${message}`),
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
      if (!next) return; // Toggle-off leaves existing skill symlinks alone.
      void (async () => {
        try {
          if (!sharedCentralCore) return;
          const projects = await sharedCentralCore.listProjects();
          ensureClaudeSkillsForAllProjectsOnStartup(
            projects.map((p) => ({ id: p.id, name: p.name, path: p.path })),
          );
        } catch (err) {
          console.warn(
            `[fusion] Claude skill backfill on toggle failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      })();
    },
    onUseDroidCliToggled: (_prev, next) => {
      if (next) {
        console.log("[extensions] Droid CLI enabled — restart required for full effect");
      }
    },
    headless: true,
    skillsAdapter,
    daemon: daemonToken ? { token: daemonToken } : undefined,
    // FNXC:ServeSecureByDefault 2026-07-26-16:55: forward the explicit opt-out so a
    // stale FUSION_DAEMON_TOKEN env var cannot silently re-enable auth under --no-auth.
    noAuth: opts.noAuth === true ? true : undefined,
    https: loadTlsCredentialsFromEnv(),
  });

  // Release the temporary owner before the production listener claims this port.
  await migrationHoldingServer?.close();
  const server = app.listen(selectedPort, selectedHost);

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
    });
  } catch (error) {
    /*
    FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
    Second layer for a promised port (the pre-bind probe normally refuses earlier; reaching here means the
    port was free at the probe and gone by the bind). `fn serve` never had an ephemeral fallback, so a
    collision used to surface as an unhandled rejection and a stack trace; now it names the holder and
    exits non-retryable, because retrying the same command against the same port reproduces it.
    */
    if ((error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE") {
      const holder = await resolvePortHolder({ port: selectedPort, host: selectedHost });
      console.error(`[serve] ${formatPortConflictMessage({
        port: selectedPort,
        host: selectedHost,
        source: portIntent.source,
        holder,
      })}`);
      /*
      FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
      This fatal exit sits AFTER the engine claim was taken, so releasing first is what keeps the operator's
      next launch (once they have freed the port) from being refused by this process's own 90 s lease. The
      claim lives in the central store, which `process.exit` abandons without running any teardown, so this
      is the only place that can hand it back.
      */
      await engineClaimGuard?.release().catch((releaseError: unknown) => {
        console.warn(`[serve] database engine claim release failed: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`);
      });
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }

  const actualPort = (server.address() as AddressInfo).port;
  // FNXC:RemoteAccess 2026-08-19-04:00: headless serve must publish its bound port too, or a remote
  // tunnel started from it targets a hardcoded 4040. See local-dashboard-port.
  setLocalDashboardPort(actualPort);
  logPhase(`startup phase time-to-listen: ${Date.now() - serveStartedAt}ms`);
  /*
   * FNXC:CloudLink 2026-08-22-00:40:
   * After listen, a linked instance provisions a Cloudflare Quick Tunnel to this
   * bound port and heartbeats the live URL (including rotations) to Cloud Link.
   */
  /*
   * FNXC:CloudLink 2026-08-24-00:05:
   * Do not publish an unauthenticated dashboard through a public Quick Tunnel.
   */
  if (daemonToken) {
    void startCloudLinkPresence(actualPort, (message) => console.log(`[cloud-link] ${message}`)).catch((error) => {
      console.warn(`[cloud-link] Presence failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  } else {
    console.log("[cloud-link] Skipping public tunnel because dashboard auth is off.");
  }

  /*
  FNXC:CustomProviders 2026-06-30-00:00:
  Headless serve must become reachable before custom-provider /models probes run. Refresh in the background after listen, then rely on the settings:updated listener to re-register refreshed model lists without delaying startup on slow or unreachable endpoints.
  */
  void refreshAllCustomProviderModels(store, (message) => console.log(`[custom-providers] ${message}`)).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[custom-providers] Failed to refresh custom provider models from global settings: ${message}`);
  });

  // ── mDNS discovery: broadcast presence and listen for other nodes ───────
  //
  // Advertises this node on the local network and discovers other Fusion nodes
  // without requiring manual configuration.
  // Uses sharedCentralCore since it's the CentralCore instance available at this point.
  //
  if (sharedCentralCore) {
    try {
      const globalSettings = await store.getGlobalSettingsStore().getSettings();
      /*
       * FNXC:NodeDiscovery 2026-07-17-12:00:
       * FN-8202 makes automatic LAN discovery opt-outable at daemon boot;
       * explicit POST /api/discovery/start requests intentionally still work.
       */
      if (globalSettings.localNetworkDiscoveryEnabled === false) {
        console.warn("[serve] LAN discovery disabled by localNetworkDiscoveryEnabled setting");
      } else {
        await sharedCentralCore.startDiscovery({
          broadcast: true,
          listen: true,
          serviceType: "_fusion._tcp",
          port: actualPort,
          staleTimeoutMs: 300_000,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[serve] Failed to start mDNS discovery: ${message}`);
    }
  }

  // ── CentralCore: node registration ────────────────────────────────────
  //
  // Reuse the shared CentralCore instance created earlier (for ntfyProjectId).
  // If it wasn't initialized successfully, create a new one for node registration.
  //
  let centralCore: CentralCore | null = sharedCentralCore;
  let localNodeId: string | undefined;

  try {
    if (centralCore) {
      const nodes = await centralCore.listNodes();
      const localNode = nodes.find((node) => node.type === "local");
      if (localNode) {
        localNodeId = localNode.id;
        await centralCore.updateNode(localNode.id, { status: "online" });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[serve] Failed to set local node online: ${message}`);
  }

  // Import maskApiKey helper for token display
  const { maskApiKey } = await import("./node.js");

  console.log();
  /*
  FNXC:ServeSecureByDefault 2026-07-26-16:55:
  Auth is now the default for every `fn serve` (not just --daemon), so the banner must
  always surface the token and a click-through `?token=` launch URL — the same operator
  affordance `fn dashboard` provides — or a secure-by-default serve would lock the
  operator out of their own dashboard. The explicit `--no-auth` opt-out is called out
  loudly instead of silently printing an open endpoint.
  */
  if (daemonToken) {
    console.log(opts.daemon ? `  Fusion Node (daemon mode)` : `  Fusion Node`);
    console.log(`  ────────────────────────`);
    /*
    FNXC:StartupSecretDisplay 2026-10-15-21:25 (RUFU-687):
    This banner used to print the bearer token twice in the clear (the `?token=` launch URL and the
    `fn node connect --api-key …` example). The watchdog runs serve with stdout appended to a log
    file, so those lines persisted an operator dashboard credential 175 times in one production log,
    and one of them was replayed successfully against POST /api/tasks/:id/bypass-review. The sink now
    decides: an interactive terminal still gets the raw value (the operator needs it, and it is
    ephemeral), a redirected or piped stream gets a mask. See startup-secret.ts.
    */
    console.log(`  → ${launchUrl(`http://${selectedHost}:${actualPort}`, daemonToken)}`);
    console.log();
    console.log(`  Token: fn_${maskApiKey(daemonToken)}`);
    console.log();
    console.log(`  Connect from another machine:`);
    console.log(`    fn node connect <name> --url http://<host>:<port> --api-key ${secretForDisplay(daemonToken)}`);
    console.log();
    console.log(`  Health:     GET /api/health`);
    console.log(`  API:        /api/* (bearer token required)`);
    console.log(`  AI engine:  ✓ active`);
    console.log(`  Press Ctrl+C to stop`);
  } else {
    console.log(`  Fusion Node`);
    console.log(`  ────────────────────────`);
    console.log(`  → http://${selectedHost}:${actualPort}`);
    console.log();
    console.log(`  Health:     GET /api/health`);
    console.log(`  API:        /api/* (auth DISABLED via --no-auth — anyone who can reach this socket has full API access)`);
    console.log(`  AI engine:  ✓ active`);
    console.log(`  Press Ctrl+C to stop`);
  }
  console.log();

  let shutdownPromise: Promise<void> | undefined;
  let shutdownExitCodeOverride: number | undefined;

  /*
  FNXC:DaemonSignalExit 2026-07-10-14:00:
  Same invariant as `fn daemon`: a memory-pressure SIGTERM must exit non-zero so a
  `Restart=on-failure` supervisor restarts the server rather than treating the kill
  as a clean stop. Exit 128+signal (SIGINT=130, SIGTERM=143); a non-signal caller
  still exits 0. A deliberate `systemctl stop` won't restart regardless (systemd
  honors the requested inactive state).
  */
  const SIGNAL_EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

  /*
   * FNXC:BoundedShutdown 2026-11-23-11:05 (RUFU-928):
   * Serve is the launch shape whose own comment admitted it had no bound at all - the RUFU-322 note below
   * moved the wait off a hang by pushing it inside `HybridExecutor.shutdown()`, which bounded ONE step and
   * left the sequence behind it unbounded: `engineManager.stopAll()`, the mesh writes, `centralCore.close()`,
   * `server.close()`, and the backend release were each a bare await with no ceiling over the sum. This is
   * the shape that makes "a SIGTERM to a loaded `fn serve` ends within the configured budget" a claim with
   * no owner, and serve shares the embedded cluster with `fn dashboard`, so a wedged serve postmaster stop
   * is every other board's problem too.
   *
   * One orchestrator now owns this process's teardown. What is preserved verbatim: the signal exit-code
   * contract (128+signal, so a memory-pressure SIGTERM still reads as a failure to `Restart=on-failure`),
   * the once-only backend release (`shutdownCentralBackendOnce` keeps the shared promise, so neither a
   * repeated signal nor the ceiling can double-signal the postmaster), and the order - engines and executor
   * before the shared backend, backend last. The console output a human watching Ctrl+C expects is kept at
   * the same points, including the handle census, now via the shared helper.
   */
  let serveCeiling: ShutdownCeilingWiring | undefined;

  const shutdown = async (signal?: NodeJS.Signals) => {
    const reason: ShutdownCeilingReason = signal === "SIGINT" ? "sigint" : signal ? "sigterm" : "programmatic";
    const exitCodeForSignal = () => shutdownExitCodeOverride ?? (signal ? (SIGNAL_EXIT_CODES[signal] ?? 128) : 0);
    serveCeiling = wireShutdownCeiling({
      launchShape: "serve",
      rootDir: cwd,
      // console.error, not the log sink: serve is a headless foreground/server process and its operator
      // reads stdout/stderr, and by ceiling time nothing else is guaranteed to still be flushed.
      writeOperatorLine: (line) => { console.error(line); },
      auditHost: centralBootResult.taskStore,
      // Which backend this process stands on: the field that distinguishes a ceiling reached while
      // waiting on the shared embedded cluster from one reached on an external database.
      backendMode: centralBootResult.backend.mode,
      // Synchronous in-memory counts only: the ceiling path must never await its own diagnosis, and
      // `getAllEngines()` is a `Map` read while the DB-backed agent-count call is not.
      probes: shutdownCensusProbes({ sessions: () => engineManager.getAllEngines().size }),
      exitCode: exitCodeForSignal,
      plan: [
        "engine-claim-release",
        "hybridExecutor.shutdown",
        "engineManager.stopAll",
        "peerExchangeService.stop",
        "mesh.setNodeOffline",
        "mesh.stopDiscovery",
        "closeCentralCore",
        "stopCloudLinkPresence",
        "server.close",
        "stopDiagnosticInterval",
        "clearHostTaskStores",
        "backend.shutdown",
      ],
      reason,
      stepTrace: (line) => { console.log(`[serve] ${line}`); },
    });
    const step = (label: string, fn: () => Promise<void> | void): Promise<unknown> =>
      serveCeiling!.orchestrator.runStep(label, fn);

    // Log active handles at shutdown for diagnostics
    const handleCensus = describeActiveHandleCensus();
    if (handleCensus) console.log(`[serve] active handles at shutdown: ${handleCensus}`);

    /*
    FNXC:DatabaseEngineClaim 2026-11-26-17:02 (RUFU-1220):
    The claim is released as the FIRST awaited step of shutdown, ahead of every teardown that can be slow
    or can die. The lease is a 90-second row in the shared store and the only thing that shortens it is this
    handle, so wherever the release sits in the chain is how long a successor must wait to be admitted.

    Measured on this host, 2026-11-26: `fn serve` pid 2367910 accepted the stop at 17:30:12, printed its
    active-handle line, exited `code=0` at 17:30:14 — and its claim survived it. Five successor engine boots
    between 17:30:19 and 17:31:05 were each refused with `pid 2367910 (a running \`fn serve\`) holds the
    engine claim … expires in ~67s`, and the engine stayed down 17:30:14 → 17:32:42. Nothing logged a
    release failure, so the release never ran: the awaited step in front of it truncated the chain and the
    process was gone before this line. `fn daemon` already releases first for exactly this reason
    (`__tests__/daemon.test.ts` asserts `["claim-release", "engine-stop"]`); serve was the remaining lane.

    Ordering is the assertion, not the call: a failed release stays a warning (best-effort, idempotent) so it
    can never abort the rest of shutdown, and the lease TTL stays the backstop it already is.

    FNXC:BoundedShutdown 2026-12-13-02:33 (RUFU-928):
    The release runs INSIDE the orchestrator's first step, not as a bare await in front of it. The ceiling
    is only evaluated inside `runStep`/`finish`, so a bare await ahead of the first step is itself an
    unbounded await - the exact defect class this card removes - and a hung lease write would hang the
    process before any budget could be spent. Inside the step it keeps its position (first) and gains its
    own budget, and a release that never settles is named in the ceiling's pending list instead of
    silencing the whole teardown.
    */
    await step("engine-claim-release", () =>
      engineClaimGuard?.release().catch((error: unknown) => {
        console.warn(`[serve] database engine claim release failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    );

    /*
    FNXC:HybridExecutorBoot 2026-09-26-02:26:
    RUFU-322: serve has no shutdown-step timeout wrapper (unlike dashboard's `timeShutdownStep`), so the
    bound on waiting for an in-flight project boot lives inside `HybridExecutor.shutdown()`
    (`shutdownInitWaitTimeoutMs`, default 5s). It rejects rather than report a clean stop when a boot
    is still running; that is a warning here, never a hang.

    FNXC:BoundedShutdown 2026-11-23-11:05 (RUFU-928): that note is now half-history - serve DOES have a
    step wrapper, so the executor's internal bound is the inner of two bounds rather than the only one. The
    sentence is kept because it documents why `HybridExecutor.shutdown()` rejects instead of hanging, which
    is still the behavior this step sees.
    */
    if (hybridExecutor) await step("hybridExecutor.shutdown", () =>
      hybridExecutor!.shutdown().catch((error) => {
        console.warn(`[serve] Hybrid executor shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    );

    // Stop all project engines uniformly
    await step("engineManager.stopAll", () =>
      engineManager.stopAll().catch((error) => {
        console.warn(`[serve] Engine shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    );

    // Stop peer exchange service
    if (peerExchangeService) {
      await step("peerExchangeService.stop", async () => {
        try {
          await peerExchangeService!.stop();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[serve] Failed to stop peer exchange service: ${message}`);
        }
      });
    }

    if (centralCore && localNodeId) {
      await step("mesh.setNodeOffline", async () => {
        try {
          await centralCore!.updateNode(localNodeId, { status: "offline" });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[serve] Failed to set local node offline: ${message}`);
        }
      });
    }

    if (centralCore) {
      await step("mesh.stopDiscovery", () => {
        // Stop mDNS discovery
        try {
          centralCore!.stopDiscovery();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[serve] Failed to stop mDNS discovery: ${message}`);
        }
      });

      await step("closeCentralCore", async () => {
        await centralCore!.close().catch(() => {
          // best-effort
        });
        centralCore = null;
      });
    }

    await step("stopCloudLinkPresence", async () => {
      try {
        await stopCloudLinkPresence();
      } catch {
        // best-effort
      }
    });

    await step("server.close", () => {
      try {
        server.close();
      } catch {
        // best-effort
      }
    });

    await step("stopDiagnosticInterval", () => {
      try {
        stopDiagnosticInterval();
      } catch (error) {
        console.warn(`[serve] Diagnostic teardown failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    /*
     * FNXC:PostgresServeLifecycle 2026-07-14-18:08:
     * The serve bootstrap owns the TaskStore pool and any embedded PostgreSQL
     * process because its runtime receives that store externally. Release the
     * complete boot result after every engine and CentralCore user has stopped.
     */
    await step("clearHostTaskStores", () => { clearHostTaskStores(); });
    await step("backend.shutdown", () =>
      shutdownCentralBackendOnce().catch((error) => {
        console.warn(`[serve] PostgreSQL shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
      }),
    );
    // The ceiling's exit replaces the bare one: same code, reached through the same lazily-read
    // `exitCodeForSignal`, and on a clean teardown `finish` just exits exactly as this did.
    await serveCeiling.orchestrator.finish(reason);
  };

  /* FNXC:PostgresServeLifecycle 2026-07-14-19:10: Every shutdown request observes the same promise so repeated signals cannot duplicate pool/postmaster teardown and asynchronous failures are never left as unhandled rejections. */
  const requestShutdown = (signal?: NodeJS.Signals): void => {
    shutdownPromise ??= shutdown(signal);
    void shutdownPromise.catch((error) => {
      console.error(`[serve] Shutdown failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  };
  claimLossShutdown = (exitCode) => {
    shutdownExitCodeOverride = exitCode;
    requestShutdown("SIGTERM");
  };
  if (pendingClaimLossExitCode !== null) {
    const exitCode = pendingClaimLossExitCode;
    pendingClaimLossExitCode = null;
    claimLossShutdown?.(exitCode);
  }

  process.on("SIGINT", () => {
    requestShutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    requestShutdown("SIGTERM");
  });

  // Ignore SIGHUP so the server survives SSH session disconnects.
  // Without this, SIGHUP (sent when the controlling terminal closes) kills
  // the process silently — the exit handler tries to log to the now-dead
  // PTY and the write is lost.
  process.on("SIGHUP", () => {
    console.log("[serve] Received SIGHUP (terminal disconnected) — ignoring");
  });
  } catch (error) {
    /* FNXC:PostgresServeLifecycle 2026-07-14-19:10: Any startup failure after the shared PostgreSQL boot must unwind partially-started engines and CentralCore before releasing the sole backend owner exactly once. */
    await stopCloudLinkPresence().catch(() => undefined);
    await startupEngineManager?.stopAll().catch(() => undefined);
    await sharedCentralCore?.close().catch(() => undefined);
    await shutdownCentralBackendOnce().catch(() => undefined);
    throw error;
  }
}
