/**
 * Project command implementations for fn CLI.
 *
 * Provides commands for managing the project registry:
 * - list: List all registered projects
 * - add: Register a new project
 * - remove: Unregister a project
 * - show: Show project details
 * - set-default: Set default project
 * - clear-default: Clear the default project (idempotent)
 * - set-node: Set or clear the project's runtime node assignment
 * - detect: Detect project from current directory
 */

import {
  CentralCore,
  GlobalSettingsStore,
  createTaskStoreForBackend,
  hasProjectIdentity,
  isValidSqliteDatabaseFile,
  ensureMemoryFileWithBackend,
  type RegisteredProject,
  type IsolationMode,
  type ProjectHealth,
  COLUMNS,
  COLUMN_LABELS,
  type Column,
  countRunningAgentTasks,
  enrichRunningAgentTaskShape,
  prefetchWorkflowSelections,
  resolveWorkflowIrForTask,
  type WorkflowSelectionCache,
  readProjectIdentity,
  writeProjectIdentity,
  buildIsolationModeRequirementNotice,
  isolationModeLooksUnhonoredLocally,
  needsHonorBoundIsolationRuntime,
  renameWorkspaceRoot,
  WorkspaceRenameRefusedError,
  type WorkspaceRenameStoreHost,
  type EngineStartFailureRecord,
} from "@fusion/core";
import { readEngineHeartbeatFile } from "@fusion/engine";
import { evictCachedProjectStore } from "../project-context.js";
import { resolve, isAbsolute, relative, basename, join } from "node:path";
import { existsSync, statSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { promptOutputStream } from "../output.js";
import { detectProjectFromCwd, setDefaultProject, clearDefaultProject, DEFAULT_PROJECT_TOKEN } from "../project-context.js";
import { maybeInstallClaudeSkillForNewProject } from "./claude-skills-runner.js";
import { retryOnLock } from "../lock-retry.js";

const VALID_ISOLATION_MODES: IsolationMode[] = ["in-process", "child-process"];

/**
 * Options for project list command.
 */
export interface ProjectListOptions {
  /** Output as JSON instead of table */
  json?: boolean;
}

/**
 * Options for project add command.
 */
export interface ProjectAddOptions {
  /** Isolation mode for the project */
  isolation?: IsolationMode;
  /** Skip confirmation prompts */
  force?: boolean;
  /** Interactive mode */
  interactive?: boolean;
}

/**
 * Options for project remove command.
 */
export interface ProjectRemoveOptions {
  /** Skip confirmation prompts */
  force?: boolean;
}

/**
 * Project info data structure for JSON output.
 */
export interface ProjectInfoData {
  id: string;
  name: string;
  path: string;
  status: string;
  isolationMode: string;
  createdAt: string;
  updatedAt: string;
  lastActivityAt?: string;
  health?: {
    activeTaskCount: number;
    inFlightAgentCount: number;
    totalTasksCompleted: number;
    totalTasksFailed: number;
  };
  taskCounts: Record<string, number>;
  defaultProject: boolean;
}

interface TaskCountSummary {
  byColumn: Record<string, number>;
  runningAgentCount: number;
}

/**
 * Format a path for display, showing relative path when possible.
 */
function formatDisplayPath(projectPath: string): string {
  const rel = relative(process.cwd(), projectPath);
  if (rel && !rel.startsWith("..") && rel !== "") {
    return rel;
  }
  return basename(projectPath) || ".";
}

/*
FNXC:IntegrationBranchReadiness 2026-08-24-00:57:
FN-183 keeps `fn project add` transparent about the shared registration result. Only a root
single-repository entry has one project-level branch to report; a workspace's member entries are
intentionally not flattened into misleading root output, and unavailable actions stay visible.
*/
function logIntegrationBranchReconciliation(integrationBranches: unknown): void {
  if (!Array.isArray(integrationBranches) || integrationBranches.length !== 1) return;
  const [entry] = integrationBranches as Array<{ repoRelPath?: unknown; branch?: unknown; action?: unknown }>;
  if (
    entry?.repoRelPath !== "."
    || typeof entry.branch !== "string"
    || entry.branch.trim().length === 0
    || typeof entry.action !== "string"
    || entry.action.trim().length === 0
  ) return;
  console.log(`    ✓ Integration branch: ${entry.branch} (${entry.action})`);
}

/**
 * Format a timestamp for display (relative or absolute).
 */
function formatLastActivity(timestamp?: string | null): string {
  if (!timestamp) return "never";

  const date = new Date(timestamp);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);
  const diffHours = Math.floor(diffMs / 3600000);
  const diffDays = Math.floor(diffMs / 86400000);

  if (diffMins < 1) return "just now";
  if (diffMins < 60) return `${diffMins}m ago`;
  if (diffHours < 24) return `${diffHours}h ago`;
  if (diffDays < 7) return `${diffDays}d ago`;
  return date.toLocaleDateString();
}

/*
FNXC:EngineStartFailureSurfacing 2026-12-18-03:06 (RUFU-1268):
`fn project info` printed `Status: active` over a project whose engine never started, because the
failure record lived only in the failing process's memory. The durable per-project row in
`central.project_engine_start_failure` is readable from this process, so the health block now names
the last recorded start failure when one exists. Best-effort like every other consumer of the record:
absence, an unreadable central read, or a store missing the method all answer `null` and print
nothing - a healthy or merely idle project must be byte-identical to before.
*/
async function readEngineStartFailure(
  central: CentralCore,
  projectId: string,
): Promise<EngineStartFailureRecord | null> {
  try {
    if (typeof central.getEngineStartFailure !== "function") return null;
    return await central.getEngineStartFailure(projectId);
  } catch {
    return null;
  }
}

/** Render the durable start-failure line for the `fn project info` health block. */
function formatEngineStartFailureLine(failure: EngineStartFailureRecord): string {
  const bits: string[] = [`stage ${failure.stage}`];
  if (failure.timedOut) bits.push("timed out");
  bits.push(`${failure.failureCount} consecutive`);
  const message = failure.message ? ` - ${failure.message}` : "";
  return `    Engine start failure: ${formatLastActivity(failure.at)} (${bits.join(", ")})${message}`;
}

/**
 * FNXC:CliBoardMutation 2026-07-09-00:00:
 * FN-7740 audit finding: `getTaskCounts` builds an UNCACHED `new
 * TaskStore(projectPath)` per call and never closed it. `runProjectList`
 * calls this once per registered project in a `Promise.all` map, so an
 * N-project registry leaked N never-closed SQLite/WAL handles — each one
 * keeping the CLI event loop alive after `fn project list`'s real work was
 * done. Add an explicit `finally { store.close() }` so every call tears its
 * store down regardless of success/failure, keeping the existing outer
 * soft-catch (a genuinely unreadable project still reports empty counts
 * rather than failing the whole `list`/`show`). `listTasks` is additionally
 * wrapped in `retryOnLock` (FN-7731) so a momentary `database is locked`
 * from an active engine/agent writer does not silently masquerade as "zero
 * tasks" via the outer catch — it rides out the lock instead.
 */
async function getTaskCounts(projectPath: string): Promise<TaskCountSummary> {
  // FNXC:PostgresCutover 2026-07-04:
  // Route through createTaskStoreForBackend so the count works in PostgreSQL
  // backend mode. Previously this constructed `new TaskStore(projectPath)`,
  // which throws in backend mode (SQLite runtime removed under VAL-REMOVAL-005);
  // the surrounding try/catch swallowed it so project info/list silently showed
  // zero tasks. The boot result's shutdown() releases the connection pool (and
  // any embedded PostgreSQL process) so a one-shot CLI read leaks nothing.
  let backendShutdown: (() => Promise<void>) | undefined;
  try {
    const boot = await createTaskStoreForBackend({ rootDir: projectPath });
    backendShutdown = boot.shutdown;
    const resolvedStore = boot.taskStore;
    const tasks = await retryOnLock(
      () => resolvedStore.listTasks({ slim: true }),
      { id: projectPath, action: "count tasks" },
    );

    const counts: Record<string, number> = {};
    for (const col of COLUMNS) {
      counts[col] = 0;
    }
    for (const task of tasks) {
      counts[task.column] = (counts[task.column] || 0) + 1;
    }
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-30-12:20 (Phase B conversion — CLI project counts):
    ENRICH before counting. `isRunningAgentTask` reads trait-derived fields and falls back to
    the legacy `in-progress` / `in-review` literals when they are absent — so counting raw
    rows reported ZERO running agents for a board whose wip column is renamed, in `fn project`
    output an operator reads to decide whether the board is busy.

    The dashboard's `project-store-resolver` already enriches for exactly this reason
    (FN-8453). This was the remaining unenriched caller: same helper, same pure predicate, one
    of two call sites doing it correctly. The `irCache` keeps it one IR read per workflow
    rather than per task.
    */
    const irCache = new Map<string, Awaited<ReturnType<typeof resolveWorkflowIrForTask>>>();
    /*
    FNXC:RunningAgentCountSelectionBatch 2026-11-11-08:55:
    The CLI twin of `countRunningAgentsInStore` in `packages/dashboard/src/project-store-resolver.ts` —
    the same helper, the same pure predicate, and the same whole-board loop, so it carries the same read
    shape: `irCache` costs one IR per WORKFLOW, while each task still paid its own
    `task_workflow_selection` read. Batch the page's selections once so an operator running `fn project`
    pays one round trip instead of one per card. See the dashboard site for the measured production case
    and why a failed batch keeps today's per-task fallback unchanged.
    */
    const selectionCache: WorkflowSelectionCache = new Map();
    await prefetchWorkflowSelections(resolvedStore, tasks.map((task) => task.id), selectionCache);
    const enriched = await Promise.all(tasks.map(async (task) =>
      enrichRunningAgentTaskShape(task, await resolveWorkflowIrForTask(resolvedStore, task.id, irCache, selectionCache)),
    ));
    return { byColumn: counts, runningAgentCount: countRunningAgentTasks(enriched) };
  } catch {
    // Return empty counts if we can't read the project (not-found, corrupt
    // store, or lock-retry exhaustion — all fail soft here by design).
    return { byColumn: {}, runningAgentCount: 0 };
  } finally {
    if (backendShutdown) {
      await backendShutdown().catch(() => undefined);
    }
  }
}

/**
 * Get project health from CentralCore.
 */
async function getProjectHealth(central: CentralCore, projectId: string): Promise<ProjectHealth | undefined> {
  return central.getProjectHealth(projectId);
}

function getLiveInFlightAgentCount(taskCounts: TaskCountSummary): number {
  /*
   * FNXC:CLIProjectHealth 2026-06-26-23:46:
   * FN-7081 confirmed central projectHealth.inFlightAgentCount is slot/health bookkeeping that can be stale or zero in the default in-process runtime.
   * User-visible In-Flight Agents must mirror the dashboard read route and global running-agent count by deriving live agents from the shared top-level slot predicate, including active in-review reviewer/merger/fix agents, without mutating persisted health rows.
   */
  return taskCounts.runningAgentCount;
}

function buildDisplayHealth(
  taskCounts: TaskCountSummary,
  health?: ProjectHealth
): NonNullable<ProjectInfoData["health"]> {
  return {
    activeTaskCount: health?.activeTaskCount ?? 0,
    inFlightAgentCount: getLiveInFlightAgentCount(taskCounts),
    totalTasksCompleted: health?.totalTasksCompleted ?? 0,
    totalTasksFailed: health?.totalTasksFailed ?? 0,
  };
}

/**
 * List all registered projects.
 *
 * @param options - Options including json output flag
 */
export async function runProjectList(options: ProjectListOptions = {}): Promise<void> {
  const central = new CentralCore();
  await central.init();

  try {
    const projects = await central.listProjects();
    const defaultProject = await getDefaultProject();

    if (projects.length === 0) {
      if (options.json) {
        console.log(JSON.stringify([], null, 2));
      } else {
        console.log("\n  No projects registered.");
        console.log("  Register one with: fn project add <name> <path>\n");
      }
      return;
    }

    // Gather task counts and health for each project
    const projectData: ProjectInfoData[] = await Promise.all(
      projects.map(async (project) => {
        const [taskCounts, health] = await Promise.all([
          getTaskCounts(project.path),
          getProjectHealth(central, project.id),
        ]);

        const displayHealth = buildDisplayHealth(taskCounts, health);

        return {
          id: project.id,
          name: project.name,
          path: project.path,
          status: project.status,
          isolationMode: project.isolationMode,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          lastActivityAt: health?.lastActivityAt ?? project.lastActivityAt,
          health: displayHealth,
          taskCounts: taskCounts.byColumn,
          defaultProject: defaultProject?.id === project.id,
        };
      })
    );

    if (options.json) {
      console.log(JSON.stringify(projectData, null, 2));
      return;
    }

    // Table output
    console.log();
    console.log("  Registered Projects:");
    console.log();

    // Header
    console.log("  Name              Status      Isolation     Tasks  In-Flight  Last Activity");
    console.log("  " + "─".repeat(83));

    for (const project of projectData) {
      const totalTasks = Object.values(project.taskCounts).reduce((a, b) => a + b, 0);
      const statusDot = project.status === "active" ? "●" : project.status === "paused" ? "○" : "○";
      const defaultMarker = project.defaultProject ? " *" : "  ";

      const name = project.name.padEnd(16);
      const status = `${statusDot} ${project.status}`.padEnd(12);
      const isolation = project.isolationMode.padEnd(12);
      const tasks = String(totalTasks).padStart(5);
      const inFlightAgents = String(project.health?.inFlightAgentCount ?? 0).padStart(9);
      const lastActivity = formatLastActivity(project.lastActivityAt);

      console.log(`  ${defaultMarker}${name} ${status} ${isolation} ${tasks}  ${inFlightAgents}  ${lastActivity}`);
    }

    console.log();
    const activeCount = projects.filter((p) => p.status === "active").length;
    console.log(`  ${projects.length} project${projects.length === 1 ? "" : "s"} registered, ${activeCount} active`);
    if (defaultProject) {
      console.log(`  * indicates default project (${defaultProject.name})`);
    }
    console.log();
  } finally {
    await central.close();
  }
}

/**
 * Add a new project to the registry.
 *
 * @param name - Project name (optional in interactive mode)
 * @param path - Project path (optional in interactive mode)
 * @param options - Additional options
 */
export async function runProjectAdd(
  name?: string,
  path?: string,
  options: ProjectAddOptions = {}
): Promise<void> {
  const central = new CentralCore();
  await central.init();

  try {
    let projectName = name;
    let projectPath = path;

    // Interactive mode if name or path not provided
    if (!projectName || !projectPath || options.interactive) {
      const rl = createInterface({ input: process.stdin, /* FNXC:CliQuietMode 2026-07-16-00:00: Readline prompts bypass the quiet stdout gate so interactive questions remain visible. */
    output: promptOutputStream() });

      // Get path if not provided
      if (!projectPath) {
        const defaultPath = process.cwd();
        const pathInput = await rl.question(`  Project path [${defaultPath}]: `);
        projectPath = pathInput.trim() || defaultPath;
      }

      // Validate path
      const absolutePath = isAbsolute(projectPath) ? projectPath : resolve(process.cwd(), projectPath);

      if (!existsSync(absolutePath)) {
        console.error(`\n  ✗ Path does not exist: ${projectPath}`);
        rl.close();
        process.exit(1);
      }

      if (!statSync(absolutePath).isDirectory()) {
        console.error(`\n  ✗ Path is not a directory: ${projectPath}`);
        rl.close();
        process.exit(1);
      }

      // Check for .fusion directory
      const fusionDir = resolve(absolutePath, ".fusion");
      const legacyDbPath = resolve(fusionDir, "fusion.db");
      if (!hasProjectIdentity(fusionDir) && !isValidSqliteDatabaseFile(legacyDbPath) && !options.force) {
        console.log(`\n  No fn project found at ${formatDisplayPath(absolutePath)}`);
        const init = await rl.question("  Initialize fn here first? [Y/n] ");
        rl.close();

        if (init.trim().toLowerCase() !== "n") {
          // Initialize the project.
          // FNXC:PostgresCutover 2026-07-05-12:00: boot through the PostgreSQL
          // startup factory; bare `new TaskStore` throws in backend mode. The
          // boot shutdown releases the pool for this one-shot init.
          const boot = await createTaskStoreForBackend({ rootDir: absolutePath });
          try {
            await boot.taskStore.init();
          } finally {
            /* FNXC:PostgresCliLifecycle 2026-07-14-22:55: The startup factory shutdown is the sole owner for one-shot project initialization. It must run when init rejects and must not be paired with a second direct store.close that races the same pool. */
            await boot.shutdown().catch(() => undefined);
          }
          console.log(`  ✓ Initialized fn at ${absolutePath}`);
        } else {
          console.log("\n  Cancelled. Run `fn init` to initialize a project first.\n");
          process.exit(1);
        }
      }

      // Get name if not provided
      if (!projectName) {
        const suggested = basename(absolutePath);
        projectName = await rl.question(`  Project name [${suggested}]: `);
        projectName = projectName.trim() || suggested;
      }

      rl.close();
    }

    // Validate name
    if (!projectName) {
      console.error("\n  ✗ Project name is required\n");
      process.exit(1);
    }

    if (!isValidProjectName(projectName)) {
      console.error(`\n  ✗ Invalid project name '${projectName}'`);
      console.error("  Name must be 1-64 characters and contain only: a-z, A-Z, 0-9, _, -\n");
      process.exit(1);
    }

    // Validate path
    const absolutePath = isAbsolute(projectPath!) ? projectPath! : resolve(process.cwd(), projectPath!);

    if (!existsSync(absolutePath)) {
      console.error(`\n  ✗ Path does not exist: ${projectPath}\n`);
      process.exit(1);
    }

    if (!statSync(absolutePath).isDirectory()) {
      console.error(`\n  ✗ Path is not a directory: ${projectPath}\n`);
      process.exit(1);
    }

    // Check for .fusion directory
    const fusionDir = resolve(absolutePath, ".fusion");
    const legacyDbPath = resolve(fusionDir, "fusion.db");
    if (!hasProjectIdentity(fusionDir) && !isValidSqliteDatabaseFile(legacyDbPath) && !options.force) {
      console.error(`\n  ✗ No fn project found at ${formatDisplayPath(absolutePath)}`);
      console.error("  Run `fn init` first to initialize the project.\n");
      process.exit(1);
    }

    // Validate isolation mode
    const isolationMode = options.isolation ?? "in-process";
    if (!VALID_ISOLATION_MODES.includes(isolationMode)) {
      console.error(`\n  ✗ Invalid isolation mode '${isolationMode}'`);
      console.error(`  Valid options: ${VALID_ISOLATION_MODES.join(", ")}\n`);
      process.exit(1);
    }

    // Check for duplicate name
    const existing = await findProjectByName(central, projectName);
    if (existing) {
      console.error(`\n  ✗ Project '${projectName}' already registered.\n`);
      process.exit(1);
    }

    const identity = readProjectIdentity(fusionDir);
    /*
    FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
    Two defects closed at this call site. (1) `--isolation` was validated above and then DROPPED here — the flag
    never reached `ensureProjectForPath`, so the store kept its default and the command printed that default
    back as if the flag had worked. (2) A persisted `child-process` mode is not something every host runs: only
    `HybridExecutor` builds a `ChildProcessRuntime`, and the gate refuses that executor on a local-only
    single-node install. This command deliberately does NOT import the gate: `hybrid-executor-gate.ts` lives
    behind the engine barrel, and `fn project add` is a short-lived process that should not load the whole engine
    graph to print one line. It reads the two inputs the gate reads (registered remote nodes, the env override)
    while `central` is still open and states them as observations, never as the engine's verdict — the daemon
    re-derives the gate from its own service environment at start, which is where the verdict is logged.
    */
    const remoteNodeCount = needsHonorBoundIsolationRuntime(isolationMode)
      ? await countRegisteredRemoteNodes(central)
      : null;
    const ensured = await central.ensureProjectForPath({
      path: absolutePath,
      identity: identity ?? undefined,
      name: projectName,
      isolationMode,
    });

    const project = ensured.project;

    // Activate the project (registration sets it to 'initializing')
    await central.updateProject(project.id, { status: "active" });

    try {
      writeProjectIdentity(join(absolutePath, ".fusion"), {
        id: project.id,
        createdAt: project.createdAt,
      });
    } catch (identityError) {
      console.warn(`  ⚠ Warning: Could not persist project identity: ${identityError instanceof Error ? identityError.message : String(identityError)}`);
    }

    // Bootstrap memory files (non-fatal if it fails)
    let memoryInitialized = false;
    try {
      memoryInitialized = await ensureMemoryFileWithBackend(absolutePath);
    } catch (err) {
      console.warn(`  ⚠ Warning: Could not initialize project memory: ${err instanceof Error ? err.message : String(err)}`);
    }

    maybeInstallClaudeSkillForNewProject(absolutePath);

    console.log();
    console.log(`  ✓ Registered project '${projectName}'`);
    console.log(`    Location: ${formatDisplayPath(project.path)}`);
    console.log(`    ID: ${project.id}`);
    console.log(`    Isolation: ${project.isolationMode}`);
    /*
    FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
    The mode IS stored now, which is what the flag always claimed to do — but storing a mode a host cannot run
    is the silence this card removes, so the command says what it measured, on stderr, beside the success block.
    It deliberately does not claim the engine's verdict: the daemon re-derives the gate from ITS environment at
    start, so a service unit carrying `FUSION_HYBRID_EXECUTOR=1` can honor a mode this shell cannot see. The
    notice therefore names the requirement, the two inputs this process read, and where the verdict is stated
    (the engine's own start log plus its audit row).
    */
    const envOverride = process.env.FUSION_HYBRID_EXECUTOR;
    if (
      needsHonorBoundIsolationRuntime(isolationMode) &&
      isolationModeLooksUnhonoredLocally({ remoteNodeCount, envOverride })
    ) {
      console.error(
        `  ⚠ ${buildIsolationModeRequirementNotice({
          projectLabel: projectName,
          requestedMode: isolationMode,
          remoteNodeCount,
          envOverride,
        })}`,
      );
    }
    if (ensured.gitRepository === "initialized") {
      console.log(`    Git: initialized`);
    }
    logIntegrationBranchReconciliation(ensured.integrationBranches);
    if (memoryInitialized) {
      console.log(`    Memory: initialized`);
    }
    console.log();
  } finally {
    await central.close();
  }
}

/**
 * FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
 * Remote nodes this process can see, or `null` when the registry could not be read. The `null` is load-bearing:
 * collapsing an unreadable registry into `0` would let the CLI report "no remote nodes" as an observation when
 * what it actually observed was a failed read, and the notice would then state a fact it never measured.
 */
async function countRegisteredRemoteNodes(central: CentralCore): Promise<number | null> {
  try {
    const nodes = await central.listNodes();
    return nodes.filter((node) => node.type === "remote").length;
  } catch {
    return null;
  }
}

/**
 * Remove a project from the registry.
 *
 * @param name - Project name
 * @param options - Options including force flag
 */
export async function runProjectRemove(name: string, options: ProjectRemoveOptions = {}): Promise<void> {
  if (!name) {
    console.error("Usage: fn project remove <name> [--force]");
    process.exit(1);
  }

  const central = new CentralCore();
  await central.init();

  try {
    const project = await findProjectByNameOrId(central, name);
    if (!project) {
      console.error(`Error: Project '${name}' not found.`);
      process.exit(1);
    }

    if (!options.force) {
      const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
      const answer = await rl.question(`Unregister project '${project.name}'? [y/N] `);
      rl.close();

      if (answer.trim().toLowerCase() !== "y") {
        console.log("Cancelled.");
        return;
      }
    }

    await central.unregisterProject(project.id);
    console.log();
    console.log(`  ✓ Unregistered project '${project.name}'`);
    console.log(`    Location: ${formatDisplayPath(project.path)}`);
    console.log();
    console.log("  Note: Project data is preserved. You can re-register with:");
    console.log(`        fn project add ${project.name} ${project.path}`);
    console.log();
  } finally {
    await central.close();
  }
}

/**
 * Show detailed information about a project.
 *
 * @param name - Project name (optional, uses detection if not provided)
 */
export async function runProjectShow(name?: string): Promise<void> {
  const central = new CentralCore();
  await central.init();

  try {
    let project: RegisteredProject | undefined;

    if (name) {
      project = await findProjectByNameOrId(central, name);
    } else {
      // Auto-detect from cwd
      const detected = await detectProjectFromCwd(process.cwd(), central);
      if (detected) {
        // detected might be a full project or just path info
        if ("id" in detected && detected.id) {
          project = await central.getProject(detected.id);
        }
        if (!project) {
          // Unregistered project with .fusion
          console.log();
          console.log(`  Project: ${detected.name}`);
          console.log(`  Location: ${formatDisplayPath(detected.path)}`);
          console.log(`  Status: (not registered)`);
          console.log();
          const counts = await getTaskCounts(detected.path);
          const total = Object.values(counts.byColumn).reduce((a, b) => a + b, 0);
          if (total > 0) {
            console.log(`  Tasks: ${total} total`);
            for (const [col, count] of Object.entries(counts.byColumn)) {
              if (count > 0) {
                console.log(`    ${COLUMN_LABELS[col as Column]}: ${count}`);
              }
            }
          }
          console.log();
          console.log("  Run 'fn project add' to register this project.");
          console.log();
          return;
        }
      }
    }

    if (!project) {
      console.error(`Error: Project '${name || "current directory"}' not found.`);
      process.exit(1);
    }

    const defaultProject = await getDefaultProject();
    const isDefault = defaultProject?.id === project.id;
    const [health, taskCounts] = await Promise.all([
      getProjectHealth(central, project.id),
      getTaskCounts(project.path),
    ]);

    console.log();
    console.log(`  Project: ${project.name}${isDefault ? " (default)" : ""}`);
    console.log(`  ID: ${project.id}`);
    console.log(`  Location: ${formatDisplayPath(project.path)}`);
    console.log(`  Status: ${project.status}`);
    console.log(`  Isolation: ${project.isolationMode}`);
    console.log(`  Created: ${project.createdAt ?? "unknown"}`);
    console.log(`  Updated: ${project.updatedAt ?? "unknown"}`);

    const displayHealth = buildDisplayHealth(taskCounts, health);
    const lastHealthActivityAt = health?.lastActivityAt ?? project.lastActivityAt;

    console.log();
    console.log(`  Health:`);
    console.log(`    Active Tasks: ${displayHealth.activeTaskCount}`);
    console.log(`    In-Flight Agents: ${displayHealth.inFlightAgentCount}`);
    console.log(`    Completed: ${displayHealth.totalTasksCompleted}`);
    console.log(`    Failed: ${displayHealth.totalTasksFailed}`);
    if (lastHealthActivityAt) {
      console.log(`    Last Activity: ${formatLastActivity(lastHealthActivityAt)}`);
    }
    /*
    FNXC:EngineStartFailureSurfacing 2026-12-18-03:06 (RUFU-1268):
    The recorded engine-start failure outranks the cheerful health block: a project whose engine
    could not start must not read `Status: active` as "connected" on this surface. Print nothing
    when no record exists, so the honest case is unchanged.
    */
    const startFailure = await readEngineStartFailure(central, project.id);
    if (startFailure) {
      console.log(formatEngineStartFailureLine(startFailure));
    }

    console.log();
    console.log(`  Tasks:`);
    const total = Object.values(taskCounts.byColumn).reduce((a, b) => a + b, 0);
    console.log(`    Total: ${total}`);
    for (const col of COLUMNS) {
      const count = taskCounts.byColumn[col] || 0;
      if (count > 0) {
        console.log(`    ${COLUMN_LABELS[col]}: ${count}`);
      }
    }

    console.log();
  } finally {
    await central.close();
  }
}

/**
 * Alias for runProjectShow - shows project details.
 */
export const runProjectInfo = runProjectShow;

/**
 * Set the default project.
 *
 * @param name - Project name
 */
export async function runProjectSetDefault(name: string): Promise<void> {
  if (!name) {
    console.error("Usage: fn project set-default <name>");
    process.exit(1);
  }

  /*
  FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): `@default` is a reserved flag VALUE meaning
  "whatever project is set as default", so storing it as the default would make `--project @default` resolve to
  itself. Refuse it with the sentence that names its real use — and refuse it BEFORE opening the registry, since
  rejecting a reserved word needs no database and must not depend on one being reachable.
  */
  if (name === DEFAULT_PROJECT_TOKEN) {
    console.error(
      `Error: '${DEFAULT_PROJECT_TOKEN}' is not a project name — it is the flag value that stands for the ` +
      `default project. Name a real project instead: fn project set-default <name>.`,
    );
    process.exit(1);
  }

  const central = new CentralCore();
  await central.init();

  try {
    const project = await findProjectByNameOrId(central, name);
    if (!project) {
      console.error(`Error: Project '${name}' not found.`);
      process.exit(1);
    }

    await setDefaultProject(project.id);
    console.log();
    console.log(`  ✓ Set '${project.name}' as default project`);
    /*
    FNXC:DefaultProjectNotARouter 2026-10-20-19:46 (RUFU-572): the setting used to redirect every one-shot
    CLI command, which is the sentence an operator used to read without meaning it. It now names the project
    that `--project @default` expands to, plus the headless `fn serve`/`fn daemon`/`fn dashboard` boot
    binding. Say the real contract so nobody files work into the wrong project by surprise.
    */
    console.log(`    Used by: --project ${DEFAULT_PROJECT_TOKEN}, and the project headless hosts boot.`);
    console.log(`    Not used by: plain 'fn …' commands — those always target the folder you are standing in.`);
    console.log();
  } finally {
    await central.close();
  }
}

/*
FNXC:ProjectDefaultClear 2026-12-15-17:17:
The teardown half of `fn project set-default`. The clear is a real deletion (the
settings store's null-as-delete sentinel, not an empty write), "nothing set" is a
SUCCESS rather than an error, and the project that WAS the default is named in the
output so the action is auditable. The raw stored id is read BEFORE clearing so an
unregistered default can still be named by id. This command changes no resolution
precedence: the default remains reachable only through `--project @default` and the
boot-time host binding, and after the clear plain `fn …` commands keep targeting the
folder the operator stands in.
*/
export async function runProjectClearDefault(): Promise<void> {
  // Read the raw stored id first: `getDefaultProject()` returns undefined for an
  // unregistered id, and auditability requires naming the previous default even then.
  const globalStore = new GlobalSettingsStore();
  await globalStore.init();
  const priorDefaultId = (await globalStore.getSettings()).defaultProjectId;

  if (!priorDefaultId) {
    console.log();
    console.log(`  ✓ No default project set — nothing to clear`);
    console.log();
    return;
  }

  const central = new CentralCore();
  await central.init();
  try {
    const prior = await central.getProject(priorDefaultId);
    await clearDefaultProject();
    // Name the project when it is still registered; fall back to the raw id so a
    // default pointing at a deleted project is still auditable instead of crashing.
    const label = prior?.name ?? priorDefaultId;
    console.log();
    console.log(`  ✓ Cleared default project '${label}'`);
    console.log(`    --project ${DEFAULT_PROJECT_TOKEN} no longer has a target.`);
    console.log(`    Plain 'fn …' commands keep targeting the folder you are standing in.`);
    console.log();
  } finally {
    await central.close();
  }
}

/**
 * Options for project set-node command.
 */
export interface ProjectSetNodeOptions {
  /** Clear the assignment instead of setting one. */
  clear?: boolean;
  /** Allow assigning a REMOTE node despite the whole-project runtime consequence. */
  force?: boolean;
  /** Emit a stable JSON object instead of prose. */
  json?: boolean;
}

/**
 * Set or clear the project's runtime node assignment (`RegisteredProject.nodeId`).
 *
 * FNXC:ProjectNodeAssignment 2026-12-08-10:37 (RUFU-1328):
 * This command writes the SAME `RegisteredProject.nodeId` field the dashboard's Projects
 * settings surface writes. It exists so an operator (or script) can bind a project to a
 * mesh node without the database. A REMOTE target is refused without `--force` because
 * the consequence is whole-project, not per-task: on next start `project-manager` selects
 * `RemoteNodeRuntime` for the ENTIRE project, and its `getTaskStore()`/`getScheduler()`
 * throw by design. Per-task dispatch routing goes through `resolveEffectiveNode` and is
 * NOT what this command changes. The read-back after the write is what the operator
 * confirms without a database query.
 */
export async function runProjectSetNode(
  name: string,
  node: string | undefined,
  options: ProjectSetNodeOptions = {},
): Promise<void> {
  if (!name || (!node && !options.clear)) {
    console.error("Usage: fn project set-node <project> <node> [--clear] [--force] [--json]");
    process.exit(1);
  }

  const central = new CentralCore();
  await central.init();

  try {
    const project = await findProjectByNameOrId(central, name);
    if (!project) {
      console.error(`Error: Project '${name}' not found.`);
      process.exit(1);
    }

    if (options.clear) {
      await central.updateProject(project.id, { nodeId: undefined });
      const updated = await central.getProject(project.id);
      if (options.json) {
        console.log(JSON.stringify({
          ok: true,
          cleared: true,
          projectId: project.id,
          projectName: project.name,
          nodeId: null,
          nodeName: null,
          nodeType: null,
        }));
      } else {
        console.log();
        console.log(`  ✓ Cleared node assignment for '${project.name}'`);
        console.log(`    Read-back: node = ${updated?.nodeId ?? "(none)"}`);
        console.log();
      }
      return;
    }

    // Resolve by id first, then by name — the same order the task-level
    // `fn task set-node` uses, so both surfaces answer the same question alike.
    let target = await central.getNode(node!);
    if (!target) {
      target = await central.getNodeByName(node!);
    }
    if (!target) {
      console.error(`Error: Node '${node}' not found.`);
      process.exit(1);
    }

    if (target.type === "remote" && !options.force) {
      console.error(
        `Error: '${target.name}' (${target.id}) is a REMOTE node. Refusing without --force: the consequence is ` +
        `whole-project — on next start project-manager selects RemoteNodeRuntime for the ENTIRE project, and its ` +
        `getTaskStore()/getScheduler() throw by design. Per-task dispatch routing goes through ` +
        `resolveEffectiveNode and is NOT what this command changes. Re-run with --force to accept both consequences.`,
      );
      process.exit(1);
    }

    await central.updateProject(project.id, { nodeId: target.id });
    const updated = await central.getProject(project.id);
    if (options.json) {
      console.log(JSON.stringify({
        ok: true,
        cleared: false,
        projectId: project.id,
        projectName: project.name,
        nodeId: target.id,
        nodeName: target.name,
        nodeType: target.type,
      }));
    } else {
      console.log();
      console.log(`  ✓ Set node assignment for '${project.name}': ${target.name} (${target.id}, ${target.type})`);
      console.log(`    Read-back: node = ${updated?.nodeId ?? "(none)"}`);
      console.log();
    }
  } finally {
    await central.close();
  }
}

/**
 * Detect project from current directory.
 */
export async function runProjectDetect(): Promise<void> {
  const central = new CentralCore();
  await central.init();

  try {
    const project = await detectProjectFromCwd(process.cwd(), central);

    if (project) {
      console.log();
      console.log(`  Detected: ${project.name}`);
      console.log(`  Location: ${formatDisplayPath(project.path)}`);
      if ("id" in project && project.id) {
        console.log(`  ID: ${project.id}`);
        const health = await getProjectHealth(central, project.id);
        if (health) {
          console.log(`  Status: ${health.status}`);
        }
      } else {
        console.log(`  Status: (not registered)`);
      }
      console.log();
    } else {
      console.log();
      console.log("  No fn project detected from current directory.");
      console.log();
    }
  } finally {
    await central.close();
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────

async function getDefaultProject(): Promise<RegisteredProject | undefined> {
  const globalStore = new GlobalSettingsStore();
  await globalStore.init();

  const settings = await globalStore.getSettings();
  if (!settings.defaultProjectId) {
    return undefined;
  }

  const central = new CentralCore();
  await central.init();
  try {
    return await central.getProject(settings.defaultProjectId);
  } finally {
    await central.close();
  }
}

async function findProjectByName(central: CentralCore, name: string): Promise<RegisteredProject | undefined> {
  const allProjects = await central.listProjects();
  const lowerName = name.toLowerCase();
  return allProjects.find((p) => p.name.toLowerCase() === lowerName);
}

async function findProjectByNameOrId(central: CentralCore, nameOrId: string): Promise<RegisteredProject | undefined> {
  const byId = await central.getProject(nameOrId);
  if (byId) {
    return byId;
  }
  return findProjectByName(central, nameOrId);
}

function isValidProjectName(name: string): boolean {
  if (!name || name.length < 1 || name.length > 64) {
    return false;
  }
  return /^[a-zA-Z0-9_-]+$/.test(name);
}

/*
FNXC:WorkspaceRenameCli 2026-12-17-15:45 (RUFU-590):
The governed rename action's operator surface. The CLI never decides a refusal itself: it hands
the request to the core service, prints the typed refusal code and message, and changes nothing.
The engine-liveness probe reads the published heartbeat at the project's CURRENT root (the same
fail-closed record the dashboard's presence lane consumes) because a one-shot CLI command cannot
ask the serve process directly; a heartbeat-less machine answers "not proven live".
*/

/** Freshness bound for the CLI's engine-heartbeat probe; mirrors the dashboard presence lane. */
const CLI_ENGINE_HEARTBEAT_STALE_MS = 30_000;

/**
 * Options for the project rename-workspace command.
 */
export interface ProjectRenameWorkspaceOptions {
  /** Explicit project locator (name or id). Defaults to CWD detection. */
  project?: string;
  /** Skip the confirmation prompt. */
  yes?: boolean;
  /** Preview without changing anything. */
  dryRun?: boolean;
  /** Adopt a tree that was already moved in the shell. */
  reconcileExistingRoot?: boolean;
}

/**
 * Move a project's root under governed bookkeeping (RUFU-590).
 *
 * Prints the dry-run preview counts, requires explicit confirmation unless --yes, then performs
 * the rename through the core service. A refusal prints its typed code and exits non-zero with
 * the tree untouched. On success the cached project store for this process is evicted and the
 * operator is reminded to restart any serve process, whose engine still holds the old root.
 */
export async function runProjectRenameWorkspace(
  newPath: string,
  options: ProjectRenameWorkspaceOptions = {},
): Promise<void> {
  if (!newPath || !newPath.trim()) {
    console.error("Usage: fn project rename-workspace <new-path> [--project <name|id>] [--dry-run] [--yes] [--reconcile-existing-root]");
    process.exit(1);
  }
  const target = newPath.trim();

  const central = new CentralCore();
  await central.init();
  try {
    let project: RegisteredProject | undefined;
    if (options.project) {
      project = await findProjectByNameOrId(central, options.project);
      if (!project) {
        console.error(`Error: Project '${options.project}' not found.`);
        process.exit(1);
      }
    } else {
      const detected = await detectProjectFromCwd(process.cwd(), central);
      if (!detected || !("id" in detected) || !detected.id) {
        console.error("Error: No fn project found at the current directory. Pass --project <name|id>.");
        process.exit(1);
      }
      project = await central.getProject(detected.id);
      if (!project) {
        console.error(`Error: Project at ${formatDisplayPath(detected.path)} is not registered.`);
        process.exit(1);
      }
    }
    const resolved = project;

    // The published heartbeat proves a live engine holder on this machine; missing or stale
    // records answer "not proven live" (fail-closed reader, never a throw).
    const probeEngine = async (): Promise<boolean> => {
      try {
        const record = readEngineHeartbeatFile(resolved.path);
        if (record && record.projectId === resolved.id) {
          const atMs = Date.parse(record.at);
          if (Number.isFinite(atMs) && Date.now() - atMs <= CLI_ENGINE_HEARTBEAT_STALE_MS) {
            return true;
          }
        }
      } catch {
        // A failed probe proves nothing; the service's own refusal ladder still guards the move.
      }
      return false;
    };

    // In reconcile mode the tree already sits at the target; in move mode the store reads the
    // CURRENT (old) root, which is where the pointer rebase must run.
    /*
    FNXC:WorkspaceRenameCliProjectId 2026-12-17-16:10 (RUFU-590):
    The partition binding must be the REGISTERED project id, never a path-derived guess: in
    reconcile mode the registry still names the old root, so a rootDir-only boot would resolve
    lookup(newRoot) to undefined and bind the fallback partition local-<sha256(newRoot)> — an
    empty board that re-points nothing. options.projectId is the explicit binding; rootDir still
    scopes the filesystem (the new root in reconcile mode, the old root in move mode).
    */
    const bootRoot = options.reconcileExistingRoot === true ? target : resolved.path;
    const boot = await createTaskStoreForBackend({ rootDir: bootRoot, projectId: resolved.id });
    const store = boot.taskStore;
    const host: WorkspaceRenameStoreHost = {
      listTasks: (listOptions) => store.listTasks(listOptions),
      updateTaskAtomic: (id, updater) => store.updateTaskAtomic(id, updater as never),
      mergeWorkspaceWorktreeEntry: (id, repoRelPath, patch) =>
        store.mergeWorkspaceWorktreeEntry(id, repoRelPath, patch as never),
      taskDir: (id) => store.taskDir(id),
      writeTaskJsonFile: (dir, task) => store.writeTaskJsonFile(dir, task),
      recordRunAuditEvent: (input) => store.recordRunAuditEvent(input as never),
    };

    const request = {
      projectId: resolved.id,
      newPath: target,
      reconcileExistingRoot: options.reconcileExistingRoot === true,
      store: host,
      probeEngine,
      probeRunningAgentTasks: async () => countRunningAgentTasks(await store.listTasks()),
    };

    try {
      // 1. Preview: the service's read-only pass computes the same counts the dry run reports.
      const preview = await renameWorkspaceRoot(central, { ...request, dryRun: true });
      console.log();
      console.log(`  Project: ${resolved.name}`);
      console.log(`    ${formatDisplayPath(preview.oldPath)} -> ${formatDisplayPath(preview.newPath)} (${preview.mode})`);
      console.log(`    Cards to re-point: ${preview.movedTaskCount}`);
      console.log(`    Engine pointers to rebase: ${preview.rebasedPointerCount}`);
      console.log(`    Path mappings to rebase: ${preview.rebasedMappingCount}`);
      console.log(`    Worktree entries to repair: ${preview.repairedWorktreeCount}`);

      if (options.dryRun === true) {
        console.log();
        console.log("  Dry-run: nothing was changed. Re-run without --dry-run to apply.");
        console.log();
        return;
      }

      // 2. Confirmation: the runProjectRemove prompt pattern, unless --yes.
      if (!options.yes) {
        console.log();
        const rl = createInterface({ input: process.stdin, output: promptOutputStream() });
        const answer = await rl.question(
          `Move '${formatDisplayPath(preview.oldPath)}' to '${formatDisplayPath(preview.newPath)}'? [y/N] `,
        );
        rl.close();
        if (answer.trim().toLowerCase() !== "y") {
          console.log("Cancelled. Nothing was changed.");
          return;
        }
      }

      // 3. Apply: the service re-validates every gate at mutation time; a refusal changes nothing.
      const result = await renameWorkspaceRoot(central, { ...request, dryRun: false });
      console.log();
      console.log(`  ✓ Renamed project root for '${resolved.name}'`);
      console.log(`    ${formatDisplayPath(result.oldPath)} -> ${formatDisplayPath(result.newPath)}`);
      console.log(`    Cards re-pointed: ${result.movedTaskCount}`);
      console.log(`    Engine pointers rebased: ${result.rebasedPointerCount}`);
      console.log(`    Path mappings rebased: ${result.rebasedMappingCount}`);
      console.log(`    Worktree entries repaired: ${result.repairedWorktreeCount}`);
      console.log(`    Post-verified: ${result.postVerified ? "yes" : "no"}`);

      // This process holds no engine for the project, but a serve process on another shell does:
      // its runtime and cached store were rooted at the retired path.
      await evictCachedProjectStore(resolved.id);
      console.log();
      console.log("  Note: restart any running engine/serve process for this project so its runtime");
      console.log(`        and cached store re-read the registry at ${formatDisplayPath(result.newPath)}.`);
      console.log();
    } catch (error) {
      if (error instanceof WorkspaceRenameRefusedError) {
        console.error();
        console.error(`  ✗ Rename refused (${error.refusal.code})`);
        console.error(`    ${error.message}`);
        console.error("    Nothing was changed. Fix the condition above and retry.");
        process.exit(1);
      }
      throw error;
    } finally {
      await boot.shutdown();
    }
  } finally {
    await central.close();
  }
}
