/**
 * Fusion Daemon command - API server with bearer token authentication.
 *
 * ⚠️ ARCHITECTURAL BOUNDARY: This module must NOT import from ./dashboard.js.
 *
 * The daemon command runs independently of the dashboard UI with secure
 * bearer token authentication. Shared task lifecycle helpers are imported
 * from ./task-lifecycle.js, and interactive port prompts from ./port-prompt.js.
 */

import type { AddressInfo } from "node:net";
import { join, resolve as pathResolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CentralCore,
  TaskStore,
  PluginLoader,
  getTaskMergeBlocker,
  INSIGHT_EXTRACTION_SCHEDULE_NAME,
  processAndAuditInsightExtraction,
  DaemonTokenManager,
  GlobalSettingsStore,
  resolveGlobalDir,
  getEnabledPiExtensionPaths,
  hydrateGrokApiKeyFromUserSettings,
  projectPiXaiModelsToGrokCli,
  reconcileClaudeCliPaths,
  reportBuildProvenance,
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
} from "@fusion/engine";
import { setHostTaskStore, clearHostTaskStores } from "../extension.js";
/*
FNXC:BearerTokenRotation 2026-11-23-09:05 (RUFU-687):
The rotation print reuses the ONE sink rule the startup banners already use rather than forking a
second masker, so "raw only at an interactive terminal" has a single definition across the CLI.
*/
import { maySurfaceSecret, secretForDisplay } from "./startup-secret.js";
import {
  wireShutdownCeiling,
  shutdownCensusProbes,
  inferBackendModeFromRegistry,
  type ShutdownCeilingWiring,
} from "../lib/shutdown-ceiling.js";
import type { ShutdownCeilingReason } from "@fusion/core";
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
`fn daemon` follows the same promise rule as the other two surfaces. Its DEFAULT stays `0` — a random
port is what the daemon has always asked for and what keeps a companion launch able to start beside a
running board — but a number the operator typed by hand is honoured exactly or the boot stops.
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
import { wrapAuthStorageWithApiKeyProviders } from "./provider-auth.js";
import { getPackageManagerAgentDir } from "./auth-paths.js";
import { createProjectScopedPackageManagerFactory } from "./skills-package-manager.js";
import { resolveHostRuntimeProjectPath } from "../project-context.js";
import { startMigrationHoldingServer } from "./migration-holding-server.js";
import { ensureBundledCursorRuntimePluginInstalled, ensureBundledDependencyGraphPluginInstalled, ensureBundledGrokRuntimePluginInstalled, ensureBundledPluginInstalled } from "../plugins/bundled-plugin-install.js";
import { handleOpencodeGoApiKeySaved, syncStartupModels } from "./startup-model-sync.js";
import { registerCustomProviders, reregisterCustomProviders } from "./custom-provider-registry.js";
import { ensureCwdProjectRegistered } from "./ensure-project-registered.js";

const DIAGNOSTIC_INTERVAL_MS = 30 * 60 * 1000; // 30 minutes
let daemonStartTime = 0;
let daemonDbHealthCheck: (() => boolean) | null = null;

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
 * @param dbHealthCheck - Optional function to check database health
 */
function logDiagnostics(dbHealthCheck?: () => boolean): void {
  const mem = process.memoryUsage();
  const uptime = Date.now() - daemonStartTime;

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

  let dbHealth = "unknown";
  if (dbHealthCheck) {
    try {
      dbHealth = dbHealthCheck() ? "ok" : "failed";
    } catch {
      dbHealth = "error";
    }
  }

  const logLine = `[daemon] diagnostics: uptime=${formatUptime(uptime)} ` +
    `rss=${formatBytes(mem.rss)} heap=${formatBytes(mem.heapUsed)}/${formatBytes(mem.heapTotal)} ` +
    `external=${formatBytes(mem.external)} arrayBuffers=${formatBytes(mem.arrayBuffers)} ` +
    `handles=${handleCount} requests=${requestCount} db=${dbHealth}`;

  console.log(logLine);
}

/**
 * Mask a token for display, showing only first 3 and last 4 characters.
 */
function maskToken(token: string): string {
  if (token.length <= 10) {
    return "***";
  }
  return `${token.slice(0, 6)}...${token.slice(-4)}`;
}

function isValidDaemonToken(token: string): boolean {
  // Accept generated tokens (fn_<32 hex>) and user-provided prefixed variants.
  return /^fn_[A-Za-z0-9_-]{8,}$/.test(token);
}

export interface DaemonOptions {
  /** Port to listen on (default: 0 for random port) */
  port?: number;
  /** Host to bind to (default: 127.0.0.1 — localhost only). Pass "0.0.0.0" to
   *  expose on all interfaces. */
  host?: string;
  /** Specific token to use (generated if not provided) */
  token?: string;
  /** Start with engine paused */
  paused?: boolean;
  /** Interactive port selection */
  interactive?: boolean;
  /** Just print/generate token without starting server */
  tokenOnly?: boolean;
  /*
  FNXC:BearerTokenRotation 2026-11-23-09:05 (RUFU-687):
  Replaces the stored global bearer credential with a freshly minted one, prints it under the same
  sink rule the startup banners use, and exits without starting a server. Required because the
  credential that authenticates every dashboard route sat in a `/tmp` watchdog log for days and
  masking the banner does not un-leak bytes already written: rotation is the only real remedy, and
  until now the shipped advice was hand-editing `~/.fusion/settings.json`.
  */
  rotateToken?: boolean;
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  Operator opt-out from the single-engine-per-database claim (`--allow-multiple-engines`), mirrored by
  `FUSION_ALLOW_MULTIPLE_ENGINES=1`. Taking it records `engine:database-claim-waived`, because the waiver has
  no visible symptom on a board that is already serving ok.
  */
  allowMultipleEngines?: boolean;
  /** Disable cwd auto-registration */
  noAutoRegister?: boolean;
  /** Preferred primary project (id or name). */
  project?: string;
  /**
   * FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
   * Threaded by `fn daemon` so a hand-typed `--port` is known to be hand-typed. Absent means the caller
   * is a harness that merely wants a free port, which keeps its tolerance.
   */
  portIntent?: PortIntent;
  /**
   * FNXC:PortPromise 2026-11-24-13:58 (RUFU-1166, code-review P1):
   * Test seam for the pre-bind promise check (injectable bind probe / socket-table reader). Production
   * leaves it unset, which keeps the real bind probe; a test that names a port must not occupy it for real.
   */
  assertPortFreeDeps?: AssertPortFreeDeps;
}

export async function runDaemon(opts: DaemonOptions = {}) {
  daemonStartTime = Date.now();

  // ── Token management ──────────────────────────────────────────────
  //
  // Token-only mode: just generate/print token and exit
  //
  /*
  FNXC:BearerTokenRotation 2026-11-23-09:05 (RUFU-687):
  Rotation runs BEFORE any server startup, exactly like `--token-only`, because its whole purpose is
  to retire a credential that a log file already carries: a running server would re-read nothing and
  the operator would reasonably believe the old value had stopped working. It is also the first caller
  of `DaemonTokenManager.rotateToken()`, which existed with no caller at all while `docs/cli-reference.md`
  told operators to hand-edit `~/.fusion/settings.json` instead.

  Two properties make this safe to expose as one flag:
  1. It mints rather than throwing when nothing is stored, so rotation works on a fresh install.
  2. The new value is printed under the shared sink rule (`secretForDisplay`): raw at an interactive
     terminal, masked plus a retrieval pointer when stdout is a pipe or a log file. Printing it raw
     here would reproduce the very defect being repaired — the value would land in the same kind of
     redirected stream the 175-occurrence `/tmp` log was.

  It does NOT revoke the leaked value on a live server: `resolveDashboardAuthToken` resolves once at
  boot, so an already-running dashboard keeps accepting the old token until it is restarted. That
  caveat is in the printed guidance, the flag help, and `docs/secrets.md` for the same reason.
  */
  if (opts.rotateToken) {
    const globalDir = resolveGlobalDir();
    const settingsStore = new GlobalSettingsStore(globalDir);
    const tokenManager = new DaemonTokenManager(settingsStore);

    try {
      const rotated = await tokenManager.rotateToken();
      console.log(`  Token rotated.`);
      console.log(`  New token: ${secretForDisplay(rotated)}`);
      console.log();
      console.log(`  A dashboard or daemon already running keeps accepting the OLD token until it is restarted.`);
      console.log(`  Reopen browsers and clients with the new launch URL, and re-supply this machine's key on`);
      console.log(`  any hub that registered it (fn node connect <name> … --api-key).`);
      if (!maySurfaceSecret()) {
        console.log(`  Run "fn daemon --token-only" in a terminal to retrieve the value.`);
      }
    } catch (err) {
      console.error(`Error rotating daemon token: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    process.exit(0);
    return;
  }

  if (opts.tokenOnly) {
    const globalDir = resolveGlobalDir();
    const settingsStore = new GlobalSettingsStore(globalDir);
    const tokenManager = new DaemonTokenManager(settingsStore);

    try {
      // Try to get existing token, or generate a new one
      let token = await tokenManager.getToken();
      if (!token) {
        token = await tokenManager.generateToken();
      }
      console.log(token);
    } catch (err) {
      console.error(`Error managing daemon token: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    process.exit(0);
    return;
  }

  // For server mode, we need to start the engine
  // Get or generate token
  let daemonToken: string;
  if (opts.token) {
    daemonToken = opts.token;
  } else {
    const globalDir = resolveGlobalDir();
    const settingsStore = new GlobalSettingsStore(globalDir);
    const tokenManager = new DaemonTokenManager(settingsStore);

    // Check for token in environment (fallback). Ignore legacy/invalid values
    // so daemon auth always uses the expected fn_* token format.
    const envToken = process.env.FUSION_DAEMON_TOKEN;
    if (envToken && isValidDaemonToken(envToken)) {
      daemonToken = envToken;
    } else {
      // Get or create token
      try {
        const existing = await tokenManager.getToken();
        daemonToken = existing ?? await tokenManager.generateToken();
      } catch (err) {
        console.error(`Error managing daemon token: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
        return;
      }
    }
  }

  const selectedHost = opts.host ?? "127.0.0.1";

  /*
  FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
  The promise check runs before the holding page, before CentralCore, and before any engine manager, so a
  refused daemon never opens a store and never starts a lane.
  */
  let portIntent = opts.portIntent ?? parsePortIntent({ defaultValue: opts.port ?? 0, host: selectedHost });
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
  try {
    await assertExplicitPortFree(portIntent, opts.assertPortFreeDeps);
  } catch (error) {
    if (error instanceof ExplicitPortInUseError) {
      console.error(`[daemon] ${error.message}`);
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }

  const cwd = await resolveRuntimeProjectPath();

  /*
  FNXC:MigrationHoldingPage 2026-11-24-11:13 (RUFU-1166):
  A daemon with an explicit port has an operator-reachable HTTP address while
  engine startup may run the SQLite→PostgreSQL cutover, so bind the holding
  server before starting engines and forward runtime progress. Port 0 is
  deliberately excluded: no browser can know the ephemeral URL before listen. For a
  promised port a bind failure is fatal rather than "continue without the page".
  */
  let migrationHoldingServer: Awaited<ReturnType<typeof startMigrationHoldingServer>> = null;
  if (selectedPort > 0) {
    try {
      migrationHoldingServer = await startMigrationHoldingServer({
        port: selectedPort,
        host: selectedHost,
        strict: isExplicitFixedPort(portIntent),
        portSource: portIntent.source,
        log: (message) => console.log(`[daemon] ${message}`),
      });
    } catch (error) {
      if (error instanceof ExplicitPortInUseError) {
        console.error(`[daemon] ${error.message}`);
        process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
      }
      throw error;
    }
  }

  // ── CentralCore: global coordination + ntfy project ID lookup ─────────
  let ntfyProjectId: string | undefined;
  let sharedCentralCore: CentralCore | null = null;
  try {
    sharedCentralCore = new CentralCore();
    await sharedCentralCore.init();
  } catch {
    // Central DB unavailable or project not registered — backward compatible
  }

  // ── ProjectEngineManager: uniform engine lifecycle for all projects ──
  const githubClient = new GitHubClient(process.env.GITHUB_TOKEN);

  // Post-run callback for memory insight extraction processing
  const onMemoryInsightRunProcessed = async (
    schedule: ScheduledTask,
    result: AutomationRunResult,
  ): Promise<void> => {
    if (schedule.name !== INSIGHT_EXTRACTION_SCHEDULE_NAME) {
      return;
    }

    const stepResults = result.stepResults ?? [];
    const aiStep = stepResults.find(
      (sr) => sr.stepName === "Extract Memory Insights and Prune" || sr.stepName === "Extract Memory Insights",
    );

    if (!aiStep) {
      return;
    }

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

  if (!sharedCentralCore) {
    sharedCentralCore = new CentralCore();
    try {
      await sharedCentralCore.init();
    } catch {
      // Non-fatal — engine uses fallback defaults
    }
  }

  if (sharedCentralCore) {
    const registered = await ensureCwdProjectRegistered({
      cwd,
      central: sharedCentralCore,
      logPrefix: "daemon",
      autoRegister: !opts.noAutoRegister,
    });
    ntfyProjectId = registered?.id;
  }

  try {
    registerGithubTrackingHook?.();
  } catch {
    // Some tests partially mock @fusion/dashboard and omit this export.
  }

  const resolvedCliPackageVersion = getCliPackageVersion(import.meta.url);
  const cliPackageVersion = isUnresolvedCliPackageVersion(resolvedCliPackageVersion) ? undefined : resolvedCliPackageVersion;

  const engineManager: ProjectEngineManager = new ProjectEngineManager(sharedCentralCore, {
    onMigrationProgress: (event) => migrationHoldingServer?.setMigrationProgress(event),
    cliPackageVersion,
    getMergeStrategy,
    processPullRequestMerge: (s, wd, taskId, signal) =>
      processPullRequestMergeTask(s, wd, taskId, githubClient, getTaskMergeBlocker, signal),
    createGroupPr: createGroupPrCallback(githubClient),
    syncGroupPr: syncGroupPrCallback(githubClient),
    /*
    FNXC:PrMergeAutoMerge 2026-08-09-10:59:
    Each daemon engine supplies its own TaskStore to this factory. Never infer
    the project from a task ID because IDs are only project-scoped.
    */
    createPrNodeGithubOps: (taskStore) => createPrNodeGithubOps(githubClient, {
      isNativeAutoMergeEnabled: async () => (await taskStore.getSettings()).githubNativeAutoMerge === true,
    }),
    prReconcileGithubOps: createPrReconcileGithubOps(githubClient),
    // FNXC:MissionValidationEvidence 2026-10-04-22:32:
    // Resolve GitLab credentials through each engine's project store so one
    // daemon never lets validation reuse another project's forge access.
    createMissionValidationEvidenceProvider: (taskStore) => new LandedValidationEvidenceProvider(undefined, createDashboardMissionForgeReader({
      githubClient,
      getGitLabClient: async () => {
        const resolved = await resolveGitLabClient(taskStore);
        return resolved.ok ? resolved.client : undefined;
      },
    })),
    getTaskMergeBlocker,
    onInsightRunProcessed: (s: unknown, r: unknown) => onMemoryInsightRunProcessed(s as ScheduledTask, r as AutomationRunResult),
  });

  await engineManager.startAll();

  let hybridExecutor: HybridExecutor | null = null;
  const hybridGate = await shouldUseHybridExecutor(sharedCentralCore);
  console.log(`[daemon] hybrid executor gate: enabled=${hybridGate.enabled} reason=${hybridGate.reason}`);
  /*
  FNXC:HybridExecutorBoot 2026-09-26-02:49:
  RUFU-322: this awaited `initialize()` was the same release blocker as in `fn dashboard` and
  `fn serve`: it boots a scoped TaskStore per registered project, and the holding server is only
  released at `migrationHoldingServer?.close()` just above `app.listen()`, so every `fn daemon` boot with
  FUSION_HYBRID_EXECUTOR=1 answered the operator's `/api/` calls with 503 "Fusion is starting" until
  the last runtime loaded. Project runtime construction must never gate the port, so the boot is
  backgrounded and `HybridExecutor.whenReady()` carries the isolation-transition gate instead.

  Recorded rather than changed here: `await engineManager.startAll()` above is still fully serial, so
  `fn daemon` keeps a separate pre-listen cost that this card does not touch.
  */
  if (hybridGate.enabled) {
    hybridExecutor = new HybridExecutor(sharedCentralCore);
    void hybridExecutor.initialize().catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[daemon] Background HybridExecutor.initialize failed: ${message}`);
    });
  }

  engineManager.startReconciliation();

  // Backfill Claude Code skills for all registered projects. No-op when
  // pi-claude-cli isn't configured; non-blocking to protect startup latency.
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
  let peerExchangeService: PeerExchangeService | null = null;
  if (sharedCentralCore) {
    peerExchangeService = new PeerExchangeService(sharedCentralCore);
    try {
      peerExchangeService.start();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(`[daemon] Failed to start peer exchange service: ${message}`);
    }
  }

  const startedEngines = [...engineManager.getAllEngines().values()];
  const projects = sharedCentralCore ? await sharedCentralCore.listProjects() : [];

  const resolvePrimaryEngine = async (): Promise<{
    engine: (typeof startedEngines)[number];
    source: "cli-flag" | "default-setting" | "cwd" | "fallback";
  } | null> => {
    if (opts.project) {
      const byId = startedEngines.find((engine) => engine.getProjectId() === opts.project);
      if (byId) {
        return { engine: byId, source: "cli-flag" };
      }

      const projectMatch = projects.find((project) => project.name === opts.project);
      if (projectMatch) {
        const byName = engineManager.getEngine(projectMatch.id);
        if (byName) {
          return { engine: byName, source: "cli-flag" };
        }
      }

      console.error(`[daemon] --project "${opts.project}" did not match any started engine`);
      process.exit(1);
      return null;
    }

    const defaultProjectId = await sharedCentralCore?.getDefaultProjectId?.();
    if (defaultProjectId) {
      const defaultEngine = engineManager.getEngine(defaultProjectId);
      if (defaultEngine) {
        return { engine: defaultEngine, source: "default-setting" };
      }
      console.warn(`[daemon] defaultProjectId ${defaultProjectId} is set but no engine started for it — falling through`);
    }

    const cwdEngine = ntfyProjectId ? engineManager.getEngine(ntfyProjectId) : undefined;
    if (cwdEngine) {
      return { engine: cwdEngine, source: "cwd" };
    }

    const fallback = startedEngines[0];
    if (!fallback) {
      return null;
    }

    return { engine: fallback, source: "fallback" };
  };

  const primarySelection = await resolvePrimaryEngine();
  if (!primarySelection) {
    console.error("[daemon] No engines started — registry empty or all engines failed to start. Exiting.");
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
    `[daemon] HTTP layer bound to project ${primaryProjectName} (${primaryProjectId}) [source: ${primarySelection.source}]`,
  );

  const store = primaryEngine.getTaskStore();
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  The daemon's claim is enforced at the first moment a TaskStore exists, which for this surface is after the
  primary engine booted (`fn daemon` has no shared store boot of its own — it opens stores through the engine
  manager). A process that is not the owner therefore tears every lane back down and exits non-retryable
  before the HTTP layer, the hybrid executor, or the notifier come up, rather than staying up as a second
  lane set. `fn serve --daemon` and `fn dashboard` take the claim BEFORE any lane is constructed; moving this
  seam earlier for standalone `fn daemon` needs a store boot of its own and is left as the follow-up named in
  the task record.

  FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
  The returned outcome is bound, not discarded. The claim is a durable lease (90 s, renewed every 30 s) and
  `claimDatabaseEngineExecution` releases it only through the handle it returns, so a daemon that dropped the
  outcome left its `symbol_locks` row `held` with up to 90 seconds still to run after a clean exit. The next
  `fn daemon` inside that window is refused with exit 87, so under a `Restart=always` process manager a
  deliberate `systemctl restart` became a refusal loop plus a real outage for up to a minute and a half — the
  opposite of what this card promises for its other two surfaces. `shutdown()` below therefore releases first,
  so a restart following a clean stop is never refused by the lease its own predecessor is still holding; a
  kill -9 never reaches that line and self-releases through the lease TTL instead.
  */
  let engineClaimGuard: import("./engine-claim-guard.js").GuardOutcome | null = null;
  const releaseEngineClaim = async (): Promise<void> => {
    const guard = engineClaimGuard;
    if (!guard) return;
    const { releaseEngineClaimForExit } = await import("./engine-claim-guard.js");
    await releaseEngineClaimForExit(guard, {
      note: "[daemon] database engine claim release failed (the lease expires on its own)",
      warn: (message) => console.warn(message),
    });
  };
  const exitWithEngineStop = (code: number): never => {
    void engineManager.stopAll().catch(() => undefined);
    process.exit(code);
  };
  {
    const { guardEngineDatabaseClaim } = await import("./engine-claim-guard.js");
    engineClaimGuard = await guardEngineDatabaseClaim({
      store,
      role: "daemon",
      allowMultipleEnginesFlag: opts.allowMultipleEngines === true,
      log: { error: (message) => console.error(message), warn: (message) => console.warn(message) },
      exit: exitWithEngineStop,
      claimLostTeardown: (report) => {
        if (report.outcome === "lost-to-foreign-owner") {
          exitWithEngineStop(FUSION_NON_RETRYABLE_EXIT_CODE);
        }
      },
    });
  }
  /*
  FNXC:MergeQueue 2026-07-15-11:40:
  Share the daemon primary TaskStore with the host pi extension so agent fn_* tools reuse the engine pool (no dual-boot).
  */
  setHostTaskStore(primaryCwd, store);

  /*
  FNXC:BuildProvenance 2026-11-01-03:23 (RUFU-359):
  An old `dist` silently defeats every fix investigation: "the fix landed on main and nothing
  changed" and "this deployment runs an old build" produce identical behaviour, so an operator or an
  agent spends a session hunting a defect that is not in the running code. Measured on the operator's
  live install the deploy branch sat 5 commits behind `main` with no build revision embedded in the
  bundle and no provenance line anywhere in an 80 MB boot log.

  Three deliberate constraints on this call site:
  - Fire-and-forget. Startup must never wait on a git subprocess for a diagnostic; `void` + `.catch`
    means the probe can only ever ADD a line, never delay or fail a boot.
  - It sits below the `store` binding, not above it, because the store is the audit sink — reporting
    before it exists would silently drop the machine-readable half of the signal.
  - `import.meta.url` is the artifact measured, never `process.cwd()` or `primaryCwd`: the thing whose
    age matters is the module actually loaded (`packages/cli/dist/bin.js`), and the operated-on
    project's working directory is a different repository entirely. A package-installed copy stays
    silent through core's installation-ownership guard, so no override resolver is passed here.
  */
  void reportBuildProvenance({
    artifactPath: fileURLToPath(import.meta.url),
    sink: store,
    log: { warn: (message) => console.log(`[engine] ${message}`) },
  }).catch(() => undefined);

  const getGlobalSettingsStore = () => {
    const candidate = store as { getGlobalSettingsStore?: () => { getSettings: () => Promise<unknown> } };
    return typeof candidate.getGlobalSettingsStore === "function"
      ? candidate.getGlobalSettingsStore()
      : null;
  };

  if (peerExchangeService) {
    const globalSettingsStore = getGlobalSettingsStore();
    if (globalSettingsStore) {
      void globalSettingsStore.getSettings().then((globalSettings) => {
        peerExchangeService?.updateGlobalSettings(
          globalSettings as Parameters<PeerExchangeService["updateGlobalSettings"]>[0],
        );
      }).catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(`[daemon] Failed to load initial peer exchange settings: ${message}`);
      });
    }
  }

  store.on("settings:updated", () => {
    if (!peerExchangeService) return;
    const globalSettingsStore = getGlobalSettingsStore();
    if (!globalSettingsStore) return;
    void globalSettingsStore.getSettings().then((globalSettings) => {
      peerExchangeService?.updateGlobalSettings(
        globalSettings as Parameters<PeerExchangeService["updateGlobalSettings"]>[0],
      );
    }).catch(() => undefined);
  });

  await store.watch();

  // Set up database health check for diagnostics
  daemonDbHealthCheck = () => store.healthCheck();

  if (opts.paused) {
    await store.updateSettings({ enginePaused: true });
    console.log("[engine] Starting in paused mode — automation disabled");
  }

  // ── PluginStore: plugin installation management ─────────────────────
  const pluginStore = store.getPluginStore();
  await pluginStore.init();

  // ── PluginLoader: plugin lifecycle management ───────────────────────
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
   * FN-7761: packaged daemon sessions must load the bundled Grok CLI runtime before executors/reviewers create sessions, so grok-cli/no-key routing uses the logged-in `grok` CLI instead of pi's key-requiring direct endpoint.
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
   * FN-9093: daemon executors/reviewers/mergers resolve `cursor-cli` through the fail-fast runtime route,
   * but nothing registered fusion-plugin-cursor-runtime (the provider Enable action only sets `useCursorCli`),
   * so Cursor sessions failed with the missing-runtime error. Mirror the FN-7761 Grok eager bootstrap so the
   * Cursor runtime is loaded before agent sessions are created.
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

  /*
   * FNXC:AntigravityProvider 2026-09-20-18:32:
   * The provider toggle only persists operator settings; register the bundled
   * non-ACP runtime before any daemon-owned session can resolve antigravity-cli.
   */
  try {
    const installStatus = await ensureBundledPluginInstalled(pluginStore, pluginLoader, "fusion-plugin-antigravity-runtime");
    if (installStatus === "installed") console.log("[plugins] Installed bundled Antigravity runtime plugin");
    else if (installStatus === "missing-bundle") console.warn("[plugins] Bundled Antigravity runtime plugin was not found in this build");
  } catch (err) {
    console.warn(`[plugins] Failed to auto-install bundled Antigravity runtime plugin: ${err instanceof Error ? err.message : err}`);
  }

  // Auto-load all enabled plugins so runtime UI (NewAgentDialog, AgentDetailView)
  // can discover installed runtimes like Hermes and OpenClaw.
  try {
    /*
    FNXC:PluginPostgresSchema 2026-07-14-21:48:
    PluginLoader initializes each plugin's schema before publishing that plugin as loaded. Daemon startup must not replay every loaded schema contract as a second batch after loadAllPlugins.
    */
    const { loaded, errors } = await pluginLoader.loadAllPlugins();
    console.log(`[plugins] Loaded ${loaded} plugins (${errors} errors)`);
  } catch (err) {
    console.error(
      `[plugins] Failed to load plugins: ${err instanceof Error ? err.message : err}`
    );
  }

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

    // Always prefer Fusion's vendored `@fusion/pi-claude-cli` over any
    // external `pi-claude-cli` install. Drops shadowing externals (e.g. a
    // global `npm install -g pi-claude-cli`) so the upstream's once-and-lock
    // MCP-config bug can't poison sessions.
    // Inject the cli's own extension (@runfusion/fusion) so fn_* tools
    // register globally without requiring `pi install npm:@runfusion/fusion`.
    const selfExtension = resolveSelfExtension();
    const selfExtensionPaths = selfExtension.status === "ok" ? [selfExtension.path] : [];
    if (selfExtension.status !== "ok") {
      console.warn(`[extensions] self: ${selfExtension.reason}`);
    }
    setHostExtensionPaths(selfExtensionPaths);

    const reconciledExtensionPaths = reconcileClaudeCliPaths(
      [...selfExtensionPaths, ...getEnabledPiExtensionPaths(primaryCwd), ...packageExtensionPaths, ...claudeCliPaths],
      claudeCliPaths[0] ?? null,
    );

    const extensionsResult = await discoverAndLoadExtensions(
      [...reconciledExtensionPaths, ...droidCliPaths, ...llamaCppPaths],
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
    Bound post-extension refresh so a hung remote catalog cannot leave daemon stuck before listen.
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

  // ── Skills adapter for skills discovery and execution toggling ─────────────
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
         * `fn daemon` serves managed projects independently from its startup root. Resolve plugin skills with a PluginStore scoped to the requesting rootDir so disabled daemon-root plugins do not suppress project-enabled plugin:<id> skills.
         */
        getPluginSkills: getProjectScopedPluginSkills,
      })
    : undefined;

  // Diagnostic interval
  setInterval(() => {
    logDiagnostics(daemonDbHealthCheck ?? undefined);
  }, DIAGNOSTIC_INTERVAL_MS).unref?.();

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
      if (!next) return;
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
    daemon: { token: daemonToken },
    skillsAdapter,
    https: loadTlsCredentialsFromEnv(),
  });

  // The holding server owns a fixed daemon port only through engine/store boot.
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
    Second layer for a promised port (the probe above normally refuses first; arriving here means the port
    was free at the probe and gone by the bind). The daemon had no fallback and no handler, so this used to
    end as an unhandled rejection; it now names the holder and exits non-retryable.
    */
    if ((error as NodeJS.ErrnoException | null)?.code === "EADDRINUSE") {
      const holder = await resolvePortHolder({ port: selectedPort, host: selectedHost });
      console.error(`[daemon] ${formatPortConflictMessage({
        port: selectedPort,
        host: selectedHost,
        source: portIntent.source,
        holder,
      })}`);
      /*
      FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
      Same release discipline as `shutdown()` above: this hard exit happens AFTER the engine claim was taken,
      so walking away without releasing it would leave the lease `held` for up to 90 s and refuse the very
      relaunch the operator makes once they have freed the port. Release first, tolerate any failure (the
      lease expires by itself), then exit non-retryable.
      */
      try {
        await releaseEngineClaim();
      } catch {
        // best-effort: the lease expires on its own
      }
      engineClaimGuard = null;
      process.exit(FUSION_NON_RETRYABLE_EXIT_CODE);
    }
    throw error;
  }

  const actualPort = (server.address() as AddressInfo).port;

  /*
  FNXC:CustomProviders 2026-06-30-00:00:
  Daemon startup must not wait on custom-provider model probes because offline provider endpoints can take one timeout each. Start the refresh after listen and let settings:updated reconcile the model registry when persisted models change.
  */
  void refreshAllCustomProviderModels(store, (message) => console.log(`[custom-providers] ${message}`)).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`[custom-providers] Failed to refresh custom provider models from global settings: ${message}`);
  });

  // ── CentralCore: node registration ────────────────────────────────────
  let centralCore: CentralCore | null = sharedCentralCore;
  if (!centralCore) {
    try {
      centralCore = new CentralCore();
      await centralCore.init();
    } catch {
      centralCore = null;
    }
  }
  try {
    if (centralCore) {
      const nodes = await centralCore.listNodes();
      const localNode = nodes.find((node) => node.type === "local");
      if (localNode) {
        await centralCore.updateNode(localNode.id, { status: "online" });
      }
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[daemon] Failed to set local node online: ${message}`);
  }

  // Print startup banner with a masked token. The full token is persisted in
  // global settings (~/.fusion/settings.json, chmod 0600) and can be retrieved
  // with `fn daemon --token-only` — printing it here would write the raw
  // secret to terminal scrollback, CI logs, and screen-capture tools.
  console.log();
  console.log(`  Fusion Daemon`);
  console.log(`  ────────────────────────`);
  console.log(`  → http://${selectedHost}:${actualPort}`);
  console.log();
  console.log(`  Token:      ${maskToken(daemonToken)} (run "fn daemon --token-only" to retrieve)`);
  console.log();
  console.log(`  Health:     GET /api/health`);
  console.log(`  API:        /api/* (bearer token required)`);
  console.log(`  AI engine:  ✓ active`);
  console.log(`  Press Ctrl+C to stop`);
  console.log();

  let shuttingDown = false;

  /*
  FNXC:DaemonSignalExit 2026-07-10-14:00:
  When the host terminates the daemon under memory pressure it sends SIGTERM, which
  this handler turns into a graceful shutdown. Exiting 0 on a signal made a
  memory-pressure kill indistinguishable from a clean operator stop, so a
  `Restart=on-failure` systemd unit treated it as success and left the daemon dead.
  Exit with the POSIX 128+signal convention (SIGINT=130, SIGTERM=143) so
  `Restart=on-failure` restarts an externally-killed daemon; a deliberate
  `systemctl stop` still won't restart (systemd honors the requested inactive
  state regardless of exit code). A non-signal shutdown() caller still exits 0.
  */
  const SIGNAL_EXIT_CODES: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };

  /*
   * FNXC:BoundedShutdown 2026-11-23-11:25 (RUFU-928):
   * The daemon's teardown was a chain of bare awaits with a `process.exit` only at the very end, so any one
   * of them - the offline write, the engine stop, `store.close()`, CentralCore's release of its retained
   * backend - could hold the process open forever with nothing said about which. One orchestrator now bounds
   * the sequence under launch shape `daemon`. Preserved exactly: the 128+signal exit contract that lets
   * `Restart=on-failure` see a memory-pressure kill as a failure, the `shuttingDown` re-entry guard, and the
   * ownership ORDER this file's own comments guard - the offline write while the adopted pool is live, engine
   * stores closed, and only then CentralCore's release, so the retained backend never terminates PostgreSQL
   * under a live engine. The ceiling cannot reorder that: it only stops starting steps and exits.
   */
  let daemonCeiling: ShutdownCeilingWiring | undefined;

  const shutdown = async (signal?: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;

    const reason: ShutdownCeilingReason = signal === "SIGINT" ? "sigint" : signal ? "sigterm" : "programmatic";
    daemonCeiling = wireShutdownCeiling({
      launchShape: "daemon",
      rootDir: cwd,
      // console.error: the daemon is a headless process whose operator reads its stdout/stderr (and systemd's
      // journal), and by ceiling time no log sink is guaranteed to still be draining.
      writeOperatorLine: (line) => { console.error(line); },
      auditHost: store,
      // Registry-inferred rather than boot-read: the daemon's backend boot lives inside CentralCore, so this
      // is the strongest synchronous statement this shape can make about which backend it stands on.
      backendMode: inferBackendModeFromRegistry(),
      probes: shutdownCensusProbes({ sessions: () => engineManager.getAllEngines().size }),
      exitCode: () => (signal ? (SIGNAL_EXIT_CODES[signal] ?? 128) : 0),
      plan: [
        "engine-claim-release",
        "mesh.setNodeOffline",
        "hybridExecutor.shutdown",
        "engineManager.stopAll",
        "clearHostTaskStores",
        "store.close",
        "peerExchangeService.stop",
        "closeCentralCore",
        "server.close",
      ],
      reason,
      stepTrace: (line) => { console.log(`[daemon] ${line}`); },
    });
    const step = (label: string, fn: () => Promise<void> | void): Promise<unknown> =>
      daemonCeiling!.orchestrator.runStep(label, fn);

    /*
    FNXC:DatabaseEngineClaim 2026-11-24-13:58 (RUFU-1166, code-review P0):
    Release the database engine claim FIRST, ahead of the executor, engine-manager, and store teardown, for
    two independent reasons. (1) Latency: every step below adds to the window in which the lease is still
    `held` while this process is going away, and that window is exactly what refuses the next `fn daemon`
    with exit 87. (2) Reachability: the claim lives in the primary engine's TaskStore, and
    `engineManager.stopAll()` below is what closes that store, so a release attempted after it would be
    writing a lease row into a closed store. A release failure stays a warning — the lease expires on its own
    — so telemetry and lease bookkeeping can never abort the shutdown that the operator asked for.

    FNXC:BoundedShutdown 2026-12-13-02:33 (RUFU-928):
    The release is the orchestrator's FIRST budgeted step, not a bare await in front of the sequence: the
    ceiling is only evaluated inside `runStep`/`finish`, so a bare await ahead of the first step is itself
    an unbounded await. Inside the step it keeps its position (first, ahead of any store-tearing step) and
    gains its own budget; `engineClaimGuard = null` stays outside the step so the guard is cleared even if
    the release was abandoned or threw.
    */
    await step("engine-claim-release", async () => {
      try {
        await releaseEngineClaim();
      } catch {
        // best-effort: a lease this process could not hand back still expires on its own
      }
    });
    engineClaimGuard = null;

    /*
    FNXC:PostgresResourceLifecycle 2026-07-14-21:48:
    CentralCore adopts an engine TaskStore layer but retains ownership of its original embedded backend lifecycle. Persist the local-node offline state while the adopted pool is live, then stop engine-owned stores, and only then close CentralCore so its retained backend lifecycle cannot terminate PostgreSQL under a live engine.
    */
    if (centralCore) {
      await step("mesh.setNodeOffline", async () => {
        try {
          await centralCore!.markLocalNodeOffline();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[daemon] Failed to set local node offline: ${message}`);
        }
      });
    }

    // Stop all project engines uniformly; their runtimes own their TaskStores.
    if (hybridExecutor) {
      /*
      FNXC:HybridExecutorBoot 2026-09-26-02:49:
      RUFU-322: this teardown had no catch at all, so any executor failure aborted the shutdown
      sequence behind it. `shutdown()` now self-bounds its wait for an in-flight project boot
      (`shutdownInitWaitTimeoutMs`, default 5s) and rejects on an incomplete stop — that must be a
      warning here, never a hang and never an aborted shutdown.
      */
      await step("hybridExecutor.shutdown", async () => {
        try {
          await hybridExecutor!.shutdown();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          console.warn(`[daemon] Hybrid executor shutdown incomplete: ${message}`);
        }
      });
    }

    await step("engineManager.stopAll", () => engineManager.stopAll());

    /*
    FNXC:PostgresResourceLifecycle 2026-07-14-22:07:
    Preserve the command-level TaskStore close barrier before CentralCore releases its retained backend. Runtime shutdown normally closes this store first; the idempotent explicit close also covers partial-start and test-owned runtimes.
    */
    await step("clearHostTaskStores", () => { clearHostTaskStores(); });
    // The awaited store close is unchanged in kind: the daemon owns its store's lifecycle, so it waits. What
    // is new is that the wait is now inside a budget, so an unreachable database cannot hold the daemon open
    // past the ceiling - it exits with the signal code and the journal says which step never finished.
    await step("store.close", () => store.close());

    // Stop peer exchange service
    if (peerExchangeService) {
      await step("peerExchangeService.stop", async () => {
        try {
          await peerExchangeService!.stop();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          console.warn(`[daemon] Failed to stop peer exchange service: ${message}`);
        }
      });
    }

    if (centralCore) {
      await step("closeCentralCore", async () => {
        await centralCore!.close().catch(() => {
          // best-effort
        });
        centralCore = null;
      });
    }

    await step("server.close", () => {
      try {
        server.close();
      } catch {
        // best-effort
      }
    });

    // Same code, reached through the ceiling: `finish` exits immediately on a clean teardown and writes the
    // durable record plus the operator's one line first when anything is still outstanding.
    await daemonCeiling.orchestrator.finish(reason);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });

  // Ignore SIGHUP so the daemon survives SSH session disconnects
  process.on("SIGHUP", () => {
    console.log("[daemon] Received SIGHUP (terminal disconnected) — ignoring");
  });
}
