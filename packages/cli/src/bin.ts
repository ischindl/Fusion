#!/usr/bin/env node

/**
 * Bootstrap: pi-coding-agent reads package.json at module-init time (top-level
 * `readFileSync` in its config module) and uses `piConfig.configDir` to decide
 * where project-local resources live. Fusion wants those resources in `.fusion`
 * rather than `.pi`, so we provide pi with a package.json config before any
 * application imports can load pi.
 *
 * Node built-ins are safe to import statically — they have no side-effects
 * that depend on package.json. All application imports MUST be dynamic
 * (after the env is configured) so they resolve after PI_PACKAGE_DIR is set.
 */
import { existsSync, mkdtempSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import { Readable } from "node:stream";
import { readOwnCliVersion } from "./cli-version.js";
/*
FNXC:AgentLogLaneAttribution 2026-12-06-01:55 (RUFU-215): the lane vocabulary is imported, never restated, so
`fn task logs --exclude-lane` cannot accept a lane the store would not.
*/
import { AGENT_LOG_LANES, type AgentLogLane } from "@fusion/core";
/*
FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
The backend-key policy is consumed through the SAME static barrel import as the rest of core:
the loader must not grow a second copy of the key set, the opt-in name, or the notice sentence.
*/
import {
  isBackendEnvKey,
  isDotenvBackendOptIn,
  ignoredBackendEnvNotice,
} from "@fusion/core";
/*
FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
Static on purpose, beside the other leaf imports: `task-text-intake.ts` has no imports of its own, so it
cannot read package.json or pull pi in ahead of `configurePiPackage()`. It is pure argv in, verdict out.
*/
import {
  createCliFlagReader,
  describeBodySource,
  parseTaskTextIntake,
  resolveTaskTextBody,
  TASK_CREATE_BOOLEAN_FLAGS,
  TASK_CREATE_VALUE_FLAGS,
  TASK_PLAN_BOOLEAN_FLAGS,
  TASK_PLAN_VALUE_FLAGS,
  type TaskTextBodyIo,
  type TaskTextCommand,
  BODY_FILE_FLAG,
  BODY_STDIN_FLAG,
  type TaskTextBodySource,
} from "./commands/task-text-intake.js";
import { installQuietGate, resolveQuietMode, setQuietMode, uninstallQuietGate } from "./output.js";

// @ts-expect-error -- Bun-only global; undefined in Node
const isBunBinary = typeof Bun !== "undefined" && !!Bun.embeddedFiles;

function configurePiPackage(): void {
  if (process.env.PI_PACKAGE_DIR) {
    return;
  }

  const tmp = mkdtempSync(join(tmpdir(), "fn-pkg-"));
  let packageJson: Record<string, unknown> = {
    name: "pi",
    version: "0.1.0",
    type: "module",
  };

  try {
    const require = createRequire(import.meta.url);
    const piPackagePath = require.resolve("@earendil-works/pi-coding-agent/package.json");
    const piPackageDir = dirname(piPackagePath);
    packageJson = JSON.parse(readFileSync(piPackagePath, "utf-8")) as Record<string, unknown>;

    for (const entry of ["dist", "docs", "examples", "README.md", "CHANGELOG.md"]) {
      const source = join(piPackageDir, entry);
      if (existsSync(source)) {
        symlinkSync(source, join(tmp, entry));
      }
    }
  } catch {
    // A bundled binary may not expose pi's package.json. The config value is
    // the only part required by Fusion's non-interactive agent sessions.
  }

  packageJson.piConfig = {
    ...((packageJson.piConfig as Record<string, unknown> | undefined) ?? {}),
    configDir: ".fusion",
  };

  writeFileSync(join(tmp, "package.json"), JSON.stringify(packageJson, null, 2) + "\n");
  process.env.PI_PACKAGE_DIR = tmp;
}

/*
 * FNXC:DashboardTuiHeap 2026-06-23-12:08:
 * Live heap profiling showed the dashboard TUI can allocate tens of thousands of React/Ink user-timing entries between renders, pushing server heap near 1GB before GC. Drain the performance timeline frequently so execution memory reflects active work instead of retained dev-mode render diagnostics.
 */
setInterval(() => {
  performance.clearMeasures();
  performance.clearMarks();
  performance.clearResourceTimings();
}, 1_000).unref();

/**
 * Load `.env` (and `.env.local`) from the current working directory into
 * process.env so that secrets like FUSION_DAEMON_TOKEN can live in a local
 * gitignored file instead of being exported manually each session.
 *
 * Existing environment variables always win — this loader never clobbers
 * values the user set explicitly in their shell. `.env.local` overrides
 * `.env` when both are present.
 *
 * We deliberately hand-roll a minimal parser instead of pulling in dotenv:
 * the CLI ships as a single bundled binary and we want to keep it lean.
 */
function loadEnvFile(path: string): void {
  if (!existsSync(path)) return;
  const contents = readFileSync(path, "utf-8");
  for (const rawLine of contents.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    /*
    FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
    Backend-selection keys are quarantined from cwd `.env` files unless the operator opted in
    from the shell BEFORE any file was read (loadLocalEnv captures that state first). A host
    project's `.env` must not be able to choose which database Fusion treats as its own - the
    measured RUFU-795 hijack adopted the host DATABASE_URL, failed on its authentication, and
    read as a silent nil-effect. Skipped keys are announced on stderr naming file + key (never
    the value); shell values still win for every other key.
    */
    if (isBackendEnvKey(key) && !dotenvBackendOptIn) {
      recordIgnoredBackendEnvKey(path, key);
      continue;
    }
    if (process.env[key] !== undefined) continue; // Shell wins.
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}

/*
FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
Opt-in is captured ONCE, before the first `.env` file is read, so a `FUSION_DOTENV_BACKEND=1`
written inside a `.env` can never authorize itself (the file that would be authorized is the
same file that would grant the authorization). `getIgnoredBackendEnvKeys()` keeps the record
for diagnostics: which backend keys a cwd `.env` was refused to set.
*/
let dotenvBackendOptIn = false;
const ignoredBackendEnvKeys: Array<{ file: string; key: string }> = [];

function recordIgnoredBackendEnvKey(file: string, key: string): void {
  const entry = { file, key };
  ignoredBackendEnvKeys.push(entry);
  // One sentence per skipped key, on stderr: stdout is the result stream and quiet mode
  // keeps stderr visible (docs/cli-reference.md), so the refusal is always observable.
  console.error(ignoredBackendEnvNotice(entry));
}

/** Backend keys cwd `.env` files were refused to set (diagnostics; never values). */
export function getIgnoredBackendEnvKeys(): ReadonlyArray<{ file: string; key: string }> {
  return ignoredBackendEnvKeys;
}

function loadLocalEnv(): void {
  const cwd = process.cwd();
  // Captured BEFORE the first file read: a `.env` file must never self-authorize the opt-in.
  dotenvBackendOptIn = isDotenvBackendOptIn(process.env);
  loadEnvFile(join(cwd, ".env"));
  loadEnvFile(join(cwd, ".env.local"));
}

// Command handlers are loaded lazily so --help can return immediately
// without importing the full command graph.
async function loadCommandHandlers() {
  const { runDashboard } = await import("./commands/dashboard.js");
  const { runServe } = await import("./commands/serve.js");
  const { runDaemon } = await import("./commands/daemon.js");
  const { runDesktop } = await import("./commands/desktop.js");
  /*
  FNXC:MergeRebuild0919 2026-09-19-21:45:
  Both lines add `runTaskReconcile` here; only canonical still destructures `runTaskArchive`/`runTaskUnarchive`.
  This line retired task archiving (only `fn goals archive` remains), and `commands/task.ts` exports neither handler,
  so keeping canonical's names would destructure `undefined` and re-add a dead dispatch. Ours + canonical's addition.

  FNXC:ForkedProductLine 2026-11-22-03:15 (RUFU-564):
  `commands/task.ts` exports both handlers again and `fn task archive`/`fn task unarchive` dispatch to them below,
  so the two names are live here. The original objection — destructuring `undefined` into a dead dispatch — is the
  exact failure mode to avoid: a table entry that resolves to undefined fails only when an operator types the command.
  */
  const {runTaskCreate, runTaskList, runTaskLockCensus, runTaskUntitled, runTaskStaleVerdictCensus, runTaskMove, runTaskCloseOutside, runTaskRename, runTaskMerge, runTaskReconcile, parseTaskReconcileArgs, runTaskWorkspaceRestore, runTaskUpdate, runTaskDeps, runTaskLog, runTaskLogs, runTaskShow, runTaskAttach, runTaskPause, runTaskUnpause, runTaskBoost, runTaskImportFromGitHub, runTaskImportFromGitLab, runTaskDuplicate, runTaskArchive, runTaskUnarchive, runTaskRefine, runTaskPlan, runTaskDelete, runTaskRetry, runTaskComment, runTaskComments, runTaskSteer, runTaskSetNode, runTaskClearNode} = await import("./commands/task.js");
  const { runPrCreate, runPrShow, runPrList, runPrRespond, runPrApprove, runPrRetry, runPrMerge, runPrClose, runPrAutomerge, runPrAutomergeCleanup, runPrMergeability } = await import("./commands/pr.js");
  const { runSettingsShow, runSettingsSet } = await import("./commands/settings.js");
  const { runSettingsExport } = await import("./commands/settings-export.js");
  const { runSettingsImport } = await import("./commands/settings-import.js");
  const { runMcpList, runMcpAdd, runMcpEdit, runMcpRemove, runMcpEnable, runMcpDisable, runMcpImport, runMcpExport, runMcpValidate } = await import("./commands/mcp.js");
  const { runMcpMemoryServer } = await import("./commands/mcp-memory-server.js");
  const { runWorkflowValidate } = await import("./commands/workflow.js");
  const { runGitStatus, runGitFetch, runGitPull, runGitPush } = await import("./commands/git.js");
  const { runBranchGroupList, runBranchGroupShow, runBranchGroupPromote, runBranchGroupAbandon } = await import("./commands/branch-group.js");
  const { runBackupCreate, runBackupList, runBackupRestore, runBackupCleanup } = await import("./commands/backup.js");
  const { runDbVacuum, runDbMigrate, runDbSchema, runDbNeutralizeRunIds } = await import("./commands/db.js");
  const { runMemoryBackupCreate, runMemoryBackupList, runMemoryBackupRestore } = await import("./commands/memory-backup.js");
  const { runKnowledgeGraphBuild } = await import("./commands/knowledge-graph.js");
  const { runMissionCreate, runMissionList, runMissionShow, runMissionDelete, runMissionActivateSlice, runMissionLinkGoal, runMissionUnlinkGoal, runMissionGoals } = await import("./commands/mission.js");
  const { runGoalsList, runGoalsCreate, runGoalsArchive, runGoalsCitations } = await import("./commands/goals.js");
  const { runProjectList, runProjectAdd, runProjectRemove, runProjectShow, runProjectInfo, runProjectSetDefault, runProjectClearDefault, runProjectSetNode, runProjectRenameWorkspace, runProjectDetect } = await import("./commands/project.js");
  const { runNodeList, runNodeConnect, runNodeDisconnect, runNodeShow, runNodeHealth, runMeshStatus } = await import("./commands/node.js");
  const {
    runCloudPairStart,
    runCloudPairComplete,
    runCloudHeartbeat,
    runCloudStatus,
    runCloudUnlink,
  } = await import("./commands/cloud.js");
  const { runInit } = await import("./commands/init.js");
  const { runOnboard } = await import("./commands/onboard.js");
  const { runAgentStop, runAgentStart, runAgentShow, runAgentList } = await import("./commands/agent.js");
  const { runAgentImport } = await import("./commands/agent-import.js");
  const { runAgentExport } = await import("./commands/agent-export.js");
  const { runOrgExport } = await import("./commands/org-export.js");
  const { runOrgImport } = await import("./commands/org-import.js");
  const { runMessageInbox, runMessageOutbox, runMessageSend, runMessageRead, runMessageDelete, runAgentMailbox } = await import("./commands/message.js");
  const { runChatInteractive, parseChatCliArgs } = await import("./commands/chat.js");
  const { runPluginList, runPluginInstall, runPluginUninstall, runPluginEnable, runPluginDisable, runPluginSetupStatus, runPluginSetup, runPluginAvailable, runPluginSettings, runPluginRescan } = await import("./commands/plugin.js");
  const { runPluginCreate, runPluginNew } = await import("./commands/plugin-scaffold.js");
  const { runPluginDev } = await import("./commands/plugin-dev.js");
  const { runPluginPublish } = await import("./commands/plugin-publish.js");
  const { runSkillsSearch, runSkillsInstall } = await import("./commands/skills.js");
  const { runComputer } = await import("./commands/computer.js");
  const { runExperimentFinalize } = await import("./commands/experiment-finalize.js");
  const { dispatchUpdateCliArgs } = await import("./commands/update.js");

  return {
    runDashboard,
    runServe,
    runDaemon,
    runDesktop,
    runTaskCreate,
    runTaskList,
    runTaskLockCensus,
    runTaskStaleVerdictCensus,
    runTaskUntitled,
    runTaskMove,
    runTaskCloseOutside,
    runTaskRename,
    runTaskMerge,
    runTaskReconcile,
    parseTaskReconcileArgs,
    runTaskWorkspaceRestore,
    runTaskUpdate,
    runTaskDeps,
    runTaskLog,
    runTaskLogs,
    runTaskShow,
    runTaskAttach,
    runTaskPause,
    runTaskUnpause,
    runTaskBoost,
    runTaskImportFromGitHub,
    runTaskImportFromGitLab,
    runTaskDuplicate,
    runTaskArchive,
    runTaskUnarchive,
    runTaskRefine,
    runTaskPlan,
    runTaskDelete,
    runTaskRetry,
    runTaskComment,
    runTaskComments,
    runTaskSteer,
    runTaskSetNode,
    runTaskClearNode,
    runPrCreate,
    runPrShow,
    runPrList,
    runPrRespond,
    runPrApprove,
    runPrRetry,
    runPrMerge,
    runPrClose,
    runPrAutomerge,
    runPrAutomergeCleanup,
    runPrMergeability,
    runSettingsShow,
    runSettingsSet,
    runSettingsExport,
    runSettingsImport,
    runMcpList,
    runMcpAdd,
    runMcpEdit,
    runMcpRemove,
    runMcpEnable,
    runMcpDisable,
    runMcpImport,
    runMcpExport,
    runMcpValidate,
    runMcpMemoryServer,
    runWorkflowValidate,
    runGitStatus,
    runGitFetch,
    runGitPull,
    runGitPush,
    runBranchGroupList,
    runBranchGroupShow,
    runBranchGroupPromote,
    runBranchGroupAbandon,
    runBackupCreate,
    runBackupList,
    runBackupRestore,
    runBackupCleanup,
    runDbVacuum,
    runDbMigrate,
    runDbSchema,
    runDbNeutralizeRunIds,
    runMemoryBackupCreate,
    runMemoryBackupList,
    runMemoryBackupRestore,
    runKnowledgeGraphBuild,
    runMissionCreate,
    runMissionList,
    runMissionShow,
    runMissionDelete,
    runMissionActivateSlice,
    runMissionLinkGoal,
    runMissionUnlinkGoal,
    runMissionGoals,
    runGoalsList,
    runGoalsCreate,
    runGoalsArchive,
    runGoalsCitations,
    runProjectList,
    runProjectAdd,
    runProjectRemove,
    runProjectShow,
    runProjectInfo,
    runProjectSetDefault,
    runProjectClearDefault,
    runProjectSetNode,
    runProjectRenameWorkspace,
    runProjectDetect,
    runNodeList,
    runNodeConnect,
    runNodeDisconnect,
    runNodeShow,
    runNodeHealth,
    runMeshStatus,
    runCloudPairStart,
    runCloudPairComplete,
    runCloudHeartbeat,
    runCloudStatus,
    runCloudUnlink,
    runInit,
    runOnboard,
    runAgentStop,
    runAgentStart,
    runAgentShow,
    runAgentList,
    runAgentImport,
    runAgentExport,
    runOrgExport,
    runOrgImport,
    runMessageInbox,
    runMessageOutbox,
    runMessageSend,
    runMessageRead,
    runMessageDelete,
    runAgentMailbox,
    runPluginList,
    runPluginInstall,
    runPluginUninstall,
    runPluginEnable,
    runPluginDisable,
    runPluginSetupStatus,
    runPluginSetup,
    runPluginAvailable,
    runPluginSettings,
    runPluginRescan,
    runPluginCreate,
    runPluginNew,
    runPluginDev,
    runPluginPublish,
    runSkillsSearch,
    runSkillsInstall,
    runComputer,
    runExperimentFinalize,
    dispatchUpdateCliArgs,
    runChatInteractive,
    parseChatCliArgs,
  };
}

const HELP = `
fn — AI-orchestrated task board

Usage:
  fn                                  Launch the dashboard (same as fn dashboard)
  fn init [opts]                      Initialize a new fn project (--name, --path, --git)
  fn onboard [--force] [--skip-onboarding]
                                      Run onboarding on demand; auto-launch runs before interactive commands when central DB is missing,
                                      and auto-skips for serve/daemon, non-TTY, --skip-onboarding, and FUSION_SKIP_ONBOARDING
  fn dashboard                        Start the board web UI
  fn dashboard --paused               Start with automation paused
  fn dashboard --dev                  Start dashboard in development mode
  fn dashboard --no-engine            Start web UI only (no AI engine)
  fn dashboard --interactive          Start with interactive port selection
  fn serve [--port <port>] [--host <host>] [--paused] [--daemon] [--no-auth] [--project <id|name>] [--no-auto-register]
                                      Start Fusion as a headless node (API + engine, no UI)
                                      Auto-registers cwd project on first run (use --no-auto-register to disable)
  fn daemon [--port <port>] [--host <host>] [--token <token>] [--paused] [--token-only] [--rotate-token] [--project <id|name>] [--no-auto-register]
                                      Start Fusion daemon (API + engine, auth required)
                                      --token-only prints the stored bearer token and exits
                                      --rotate-token replaces the bearer token, prints the new one, and exits
                                      (an already-running server keeps accepting the old token until restarted)
  fn desktop                          Launch the installed Fusion desktop app (Electron)
  fn desktop --dev                    Launch source-checkout desktop with hot-reload (connects to Vite dev server)
  fn desktop --paused                 Launch with automation paused
  fn desktop --no-auth                Disable bearer-token auth for the embedded local dashboard
  fn update [--check] [--global] [--json] [--channel <stable|beta>] [--force]
                                       Update Fusion on the selected release channel
  fn upgrade                           Alias for fn update
  fn task create [desc] [opts]         Create a new task (goes to triage; supports --title <text>, --node <name>, --no-dedup, --yes; an unrecognised --flag is refused, pass "--" to end flag parsing)
  fn task plan [description] [opts]    Create task via AI-guided planning (--resume <sessionId> continues a plan to create another task)
  fn task list                        List all tasks
  fn task lock-census [--json]        Report live cards whose spec lock can never be approved (exit 1 when one needs a named recovery)
  fn task stale-verdict-census [--json]
                                      Report cards whose merge-failure write contradicts a proven delivery (read-only; exit 1 when one is found)
  fn task untitled [--fix] [--json] [--all]
                                      Count and list cards whose title column is blank; --fix names each one from its own body (exit 1 while any remain; --all includes deleted and archived cards)
  fn task show <id>                   Show task details, steps, log
  fn task logs <id> [--follow] [--limit <n>] [--type <type>] [--exclude-lane <lane>]
                                      Show task agent execution logs
  fn task move <id> <col>             Move a task to a column
  fn task rename <id> <title>         Rename a card's title (one line; markdown headings and multi-line text are refused)
  fn task update <id> <step> <status> Update step status (pending|in-progress|done|skipped)
  fn task deps <op> <id> ...        Add/remove/replace/set task dependencies
  fn task log <id> <message>          Add a log entry
  fn task merge <id>                  Merge an in-review task and close it
  fn task reconcile <id> [--reopen]   Reconcile a proven already-landed review task; --reopen reopens exactly this one card when its own default branch refuses its recorded delivery
  fn task workspace-restore <id>      Restore a workspace card's reclaimed member checkouts, attaching the existing fusion/<id> branch unchanged; prints one verdict per member
  fn task duplicate <id>              Duplicate a task (creates copy in triage)
  fn task refine <id> [opts]          Create a refinement task from done/in-review
  fn task archive <id> [--force]      Archive a task; --force permits live-worktree removal
  fn task unarchive <id>              Unarchive an archived task
  fn task delete <id> [--force] [--allow-resurrection] [--clear-lineage-references] [--clear-dependency-references]
                                      Delete a task (--force skips confirmation and clears only the
                                      reference class the store refused; --clear-lineage-references /
                                      --clear-dependency-references authorize exactly that class;
                                      --allow-resurrection permits intentional ID recreation)
  fn task attach <id> <file>          Attach a file to a task
  fn task pause <id>                  Pause a task (stops all automation)
  fn task unpause <id>                Unpause a task (resumes automation)
  fn task boost <id>                  Move a waiting task to the head of its queue (FN-509 Boost)
  fn task comment <id> [message]      Add task comment (default author: operator identity; --author = attribution)
  fn task comments <id>               List task comments (each row labelled with its author class)
  fn task steer <id> [message]        Add steering comment (default author: operator identity; --author = attribution)
  fn task set-node <id> <node-name-or-id>  Set a per-task node override
  fn task clear-node <id>                Clear a per-task node override
  fn task retry <id>                  Retry a failed task (clears error, moves to todo)
  fn task import <owner/repo> [opts]  Import GitHub issues as tasks
  fn task import-gitlab <project-or-group> [opts] Import GitLab project issues, group issues, or merge requests

PR:
  fn pr create <task-id> [--title <title>] [--base <branch>] [--body <body>] [--draft] [--no-ai] [--reviewer <login>]
                                      Create a GitHub PR for a task (default: AI-generated title/body)
  fn pr list | ls                     List active PR entities with state + auto-merge
  fn pr show <pr-id>                  Show a PR entity (state, checks, review, threads)
  fn pr approve <pr-id>               Release the PR's review gate (approve)
  fn pr respond <pr-id>               Request another review-response round
  fn pr retry <pr-id>                 Retry the PR (rework release)
  fn pr merge <pr-id>                 Force-merge the PR via its merge release
  fn pr close <pr-id>                 Close the PR terminally
  fn pr automerge <pr-id> [on|off]    Toggle auto-merge for the PR
  fn pr automerge-cleanup [--apply] [--json]
                                      Dry-run or apply legacy auto-merge stamp cleanup
  fn pr mergeability [--repo <owner/repo>] [--prs <n,n>] [--merge-tree] [--json]
                                      Classify PR mergeability (GitHub CONFLICTING is the only conflict authority)
  fn mission create [title] [desc] [--goal <id>] [--base-branch <branch>]
                                      Create a new mission (repeat --goal to link goals)
  fn mission list | ls                List missions
  fn mission show | info <id>         Show mission details
  fn mission goals <id>               List linked goals for a mission
  fn mission link-goal <mission-id> <goal-id>
                                      Link a goal to a mission
  fn mission unlink-goal <mission-id> <goal-id>
                                      Unlink a goal from a mission
  fn mission delete <id> [--force]    Delete a mission
  fn mission activate-slice <id>      Mark a slice active
  fn goals list [--status STATE]      List goals (default: active)
  fn goals create [title] [desc]      Create a new goal
  fn goals archive <id>               Archive a goal
  fn goals citations [flags]          List recorded goal-ID citations across agent logs and task documents (Slice 2 success signal)
  fn project list | ls [--json]       List all registered projects
  fn project add [name] [path] [opts]  Register a new project
  fn project remove | rm <name> [--force]
                                      Unregister a project
  fn project show <name>               Show project details with health
  fn project info [name]               Show project details (alias for show)
  fn project set-default | default <name>
                                      Set default project
  fn project clear-default | clear
                                      Clear the default project (idempotent)
  fn project set-node <project> <node> [--clear] [--force] [--json]
                                      Set or clear the project's runtime node assignment
                                      (RemoteNodeRuntime consequence applies whole-project; --force accepts it)
  fn project detect                    Detect project from current directory
  fn node list | ls [--json]          List all nodes with status and type
  fn node connect <name> --url <url> [--api-key <key>] [--max-concurrent <n>]
                                      Connect to a remote node
  fn node disconnect <name> [--force]  Remove a node connection
  fn node show | info [name] [--json] Show node details
  fn node health <name>               Health check a node
  fn mesh status [--json]              Show full mesh state
  fn cloud pair-start [--http <url>] [--name <name>]
                                      Start cloud-link pairing (prints code)
  fn cloud pair-complete [--http <url>] [--code <code>]
                                      Finish pairing after console claim (pending file, or FUSION_CLOUD_PENDING_SECRET)
  fn cloud heartbeat [--url <origin>] [--port <n>] [--no-tunnel]
                                      One-shot publish. Without --url, start a Cloudflare tunnel until Ctrl+C. --no-tunnel publishes LAN only.
  fn cloud status [--json]             Show local cloud-link state
  fn cloud unlink                      Clear ~/.fusion/cloud-link.json
  fn settings                          Show current Fusion configuration
  fn settings set <key> <value>        Update a configuration setting
  fn settings set defaultNodeId <node-id>
  fn settings set defaultWorkflowId <workflow-id|none> [--project <name>]
  fn settings set unavailableNodePolicy <block|fallback-local>
  fn settings set worktrunk.enabled <true|false>
  fn settings set worktrunk.onFailure <fail|fallback-native>
  fn settings export [opts]              Export settings to a JSON file
  fn settings import <file> [opts]       Import settings from a JSON file
  fn org-export <file> [--project <name>] Export one project plus global settings as a secret-scrubbed org bundle
  fn org-import <file> [--dry-run] [--collision-mode <skip|suffix>] [--project <name>]
                                      Import a portable org bundle
  fn mcp list [--project <name>] [--json] List MCP servers by scope and effective resolution
  fn mcp add <name> --scope <global|project> --transport <stdio|sse|http> [opts]
                                      Add an MCP server using secret references for env/header values
  fn mcp edit|remove|enable|disable <name> [--scope <global|project>]
                                      Update, remove, or toggle a scoped MCP server
  fn mcp import <file> [--scope <global|project>] [--yes]
                                      Import Claude Desktop mcpServers JSON and create Fusion secrets
  fn mcp export [--scope <global|project|effective>] [--output <file>]
                                      Export Fusion MCP JSON with secret references only
  fn mcp validate [--scope <global|project|effective>] [--json]
                                      Validate MCP definitions without revealing secrets
  fn workflow validate <id> | --file <path> [--json]
                                      Dry-run validate a workflow IR without creating or mutating it

  fn git status              Show current branch, commit, dirty state, ahead/behind
  fn git push                Push current branch
  fn git pull                Pull current branch
  fn git fetch [remote]      Fetch from remote (default: origin)
  fn branch-group list       List branch groups with completion + PR state
  fn branch-group show <id>  Show a branch group's members and completion gate
  fn branch-group promote <id>
                             Promote a complete group (opens/links the single managed PR)
  fn branch-group abandon <id>
                             Abandon a group (best-effort closes the managed PR)
  fn agent stop <id>                Stop a running agent (pause execution)
  fn agent start <id>               Start a stopped agent (resume execution)
  fn agent list [--json] [--all]    List agents: state, stall reason, last error, approvals, cards held
  fn agent show <id> [--json]       Why this agent stopped and which cards it is holding
                                    (--all also includes ephemeral agents)
  fn agent import <path> [--dry-run] [--skip-existing]
                                      Import agents from an Agent Companies package (directory, archive, or AGENTS.md file)
  fn agent export <dir> [--company-name <name>] [--company-slug <slug>]
                                      Export Fusion agents to an Agent Companies package directory
                                      (agent skills assigned via metadata.skills affect execution-time tools)
  fn agent mailbox <id>             View an agent's mailbox
  fn message inbox [--user <cli|dashboard>]
                                    List CLI or dashboard operator inbox messages
  fn message outbox                 List sent messages
  fn message send <agent-id> <msg>  Send a message to an agent
  fn message read <id>              Read a specific message
  fn message delete <id>            Delete a message
  fn chat <agent-id> [message…] [--once] [--non-interactive] [--poll-ms <n>] [--reply-timeout-ms <n>] [--conversation-id <id>]
                                    Named mailbox conversation with deadline-bounded inbox replies
  fn backup --create         Create a database backup immediately
  fn backup --list           List all database backups
  fn backup --restore <file> Restore database from a backup file
  fn backup --cleanup        Remove old backups exceeding retention limit
  fn memory-backup --create [--scope <project|agents|all>]
                             Create a memory backup immediately
  fn memory-backup --list    List all memory backups
  fn memory-backup --restore <dir>
                             Restore memory from a backup directory snapshot
  fn knowledge-graph build [--force] [--dir <path>] [--json]
                             Build the deterministic knowledge graph
  fn board health [--window-minutes <n>] [--json]
                             Report board health as one verdict plus every floor;
                             exits 0 only when the board is verifiably moving
  fn plugin list | ls                List installed plugins
  fn plugin install <path-or-package> [--ai-scan] Install a plugin from path or package
  fn plugin add <path-or-package>     Alias for plugin install
  fn plugin uninstall <id> [--force] Uninstall a plugin
  fn plugin enable <id>             Enable a plugin
  fn plugin disable <id>             Disable a plugin
  fn plugin available                List built-in plugin catalog entries
  fn plugin settings <id> [key] [value]
                                      Read/update installed plugin settings
  fn plugin rescan <id>              Rescan and reload a plugin
  fn plugin setup-status <id>        Check plugin setup binary/runtime status
  fn plugin setup <id> [--action install|uninstall]
                                      Install or uninstall plugin setup binaries/runtimes
  fn plugin create <name>           Scaffold a new plugin project
  fn plugin new <name>              Scaffold a standalone publishable plugin project
  fn plugin dev <path>              Build, install, and hot-reload a plugin locally
  fn plugin publish <path> [--dry-run] [--previous-version <semver>]
                                      Preflight a plugin before manual pack/publish
  fn skills search <query>            Search skills.sh for agent skills
  fn skills search <query> --limit 5  Limit results
  fn skills install <owner/repo>      Install skills from a source
  fn skills install <owner/repo> --skill <name>
                                      Install a specific skill
  fn skills get <skill-name>           Print a built-in version-matched guide
  fn computer <subcommand> [--json]  Inspect and automate supported desktop applications
                                      See fn computer --help for snapshot → act → snapshot commands

Options:
  --project, -P <name>       Target a specific project (bypasses CWD detection); the reserved
                             value @default targets the project named by fn project set-default
  --port, -p <port>          Dashboard/serve port (default: 4040). A port you name is a promise: if it is
                             already held, the launch stops with an error naming the holder instead of
                             silently serving another port. Use --port 0 to let the OS choose.
  --host <host>              Serve host (default: 127.0.0.1 — localhost only; pass 0.0.0.0 to expose)
  --token <token>            Dashboard/daemon bearer token. Default: $FUSION_DASHBOARD_TOKEN, $FUSION_DAEMON_TOKEN, or auto-generated.
  --no-auth                  Disable bearer-token auth for dashboard/desktop/serve (local-only; not recommended on 0.0.0.0)
  --interactive              Interactive mode (port selection for dashboard, issue selection for import)
  --paused                   Start with engine paused (automation disabled)
  --dev                      Start dashboard in development mode
  --no-engine                Start dashboard only (no AI engine)
  --allow-multiple-engines     Waive the one-engine-per-database guard on dashboard/serve/daemon. By
                             default a second engine-capable launch against a database another process
                             already owns stops with exit 87, because two lane sets mean two schedulers,
                             provers, memory keepers and self-healing sweeps writing one board. Use only
                             where that overlap is deliberate; it is recorded as
                             engine:database-claim-waived. Env equivalent: FUSION_ALLOW_MULTIPLE_ENGINES=1
  --supervise                (default) Run with auto-restart on crash and System-panel restart support
  --no-supervise             Run the dashboard without the supervising parent process
  --lang <locale>            Terminal-UI locale for this run (en, zh-CN, zh-TW, fr, es, ko, pt-BR); the browser dashboard resolves its own language
  --attach <file>            Attach file(s) on task create (repeatable)
  --depends <id>             Declare dependency on task create (repeatable)
  --title <text>             Card label on task create; a value that is empty or whitespace is refused
  --no-dedup                 Bypass deterministic duplicate guard on task create
  --github                   Enable GitHub issue tracking for the created task
  --no-github                Disable GitHub issue tracking (overrides project default)
  --github-repo <owner/repo> Repository override for the task's tracking issue
  --feedback <text>          Refinement feedback (non-interactive mode)
  --yes                      Skip confirmation prompts (planning mode; inert for task create since
                             RUFU-572 removed the cross-project routing prompt)
  --limit, -l <n>            Max issues to import (default: 30, max: 100)
  --labels, -L <labels>      Comma-separated label filter for import
  --interactive, -i          Interactive mode for issue selection
  --help, -h                 Show this help
  --quiet, -q                Suppress informational stdout output

Columns: triage, todo, in-progress, in-review, done
Supported file types: png, jpg, gif, webp, txt, log, json, yaml, yml, toml, csv, xml
`.trim();

export function extractGlobalProjectFlag(argv: string[]): {
  cleanedArgs: string[];
  projectName?: string;
  skipOnboarding: boolean;
  quiet?: boolean;
} {
  // FNXC:CliQuietMode 2026-07-16-01:00: Serve/daemon keep their legacy
  // pass-through argv contract even when a global quiet flag precedes them.
  const command = argv.find((arg) => arg !== "--quiet" && arg !== "-q");
  const isServeOrDaemon = command === "serve" || command === "daemon";
  const cleanedArgs: string[] = [];
  let projectName: string | undefined;
  let skipOnboarding = false;
  // FNXC:CliQuietMode 2026-07-16-00:00: `undefined` preserves flag absence so
  // FUSION_QUIET can participate in resolution; never collapse it to false.
  let quiet: boolean | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--quiet" || arg === "-q") {
      quiet = true;
      continue;
    }
    if (isServeOrDaemon) {
      cleanedArgs.push(arg);
      continue;
    }
    if (arg === "--project" || arg === "-P") {
      if (projectName) {
        throw new Error("Duplicate --project flag. Specify a project only once.");
      }
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("Usage: --project <name>");
      }
      projectName = value;
      i++;
      continue;
    }
    if (arg === "--skip-onboarding") {
      skipOnboarding = true;
      continue;
    }
    cleanedArgs.push(arg);
  }

  return { cleanedArgs, projectName, skipOnboarding, quiet };
}

function getFlagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1 || index + 1 >= args.length) {
    return undefined;
  }

  const value = args[index + 1];
  if (!value || value.startsWith("-")) {
    return undefined;
  }

  return value;
}

function getRepeatedFlagValues(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== flag) {
      continue;
    }
    const value = args[index + 1];
    if (!value || value.startsWith("-")) {
      continue;
    }
    values.push(value);
    index += 1;
  }
  return values;
}

function getFlagValueNumber(args: string[], flag: string): number | undefined {
  const value = getFlagValue(args, flag);
  if (value === undefined) {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Parsed `fn task create [opts] <description>` arguments (everything after `task create`).
 */
export interface TaskCreateArgs {
  /**
   * Positional description text joined with spaces; empty when only flags were given.
   *
   * FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): this key is misnamed — it has always carried
   * the *description* positional, and `runTaskCreate` receives it as `descriptionArg`. It is kept
   * under its historical name because `parseTaskCreateArgs`'s shape is a tested contract
   * (`project-routing.test.ts` asserts `args.title` is the joined positional). `--title` therefore
   * gets its OWN key (`explicitTitle`) below: routing `--title` into this field would make a short
   * title silently become the whole card description, which is the exact overload
   * RUFU-269's FNXC note at the parser warns about.
   */
  title: string;
  /**
   * `--title <text>` — an explicit card label that never touches the description.
   *
   * FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): before this flag the CLI could not name a
   * card at all; the label was whatever the shared derivation made of the first prose line, so a
   * card that began with `## Description` was titled with the heading text.
   */
  explicitTitle?: string;
  /** `--attach` values. */
  attachFiles: string[];
  /** `--depends` values. */
  depends: string[];
  /** `--node` value. */
  nodeName?: string;
  /** `--no-dedup` was passed. */
  /* Where `--body-file` / `--body-stdin` say the description bytes come from. */
  bodySource?: TaskTextBodySource;
  noDedup: boolean;
  /** `--github` / `--no-github`. */
  github?: boolean;
  /** `--github-repo` value. */
  githubRepo?: string;
  /** `--yes` was passed. Since RUFU-572 there is no cross-project routing prompt to answer, so this is
   *  forwarded for signature/parse compatibility and is inert on the card-minting path. */
  yes: boolean;
}

/*
FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
The flag tables and the strictness machinery that used to live here now sit in
`./commands/task-text-intake.ts`, which is where the text commands (`comment`, `steer`, `log`, `rename`,
`refine`) read theirs too. Keeping a second copy of the sentence builder in this file is what let `create`
gain RUFU-864's fix while `plan` kept swallowing `--body-file` into prompt text, so the one copy is imported
rather than duplicated: a flag cannot be advertised in a refusal the shared parser would accept. The intake
module imports nothing at all - the file/stdin seams below are injected into it - which is what lets `bin.ts`
satisfy its bootstrap rule that an application import must not pull in pi or `@fusion/*` at module scope.
*/

const TASK_FLAGS = createCliFlagReader({
  command: "task create",
  valueFlags: TASK_CREATE_VALUE_FLAGS,
  booleanFlags: TASK_CREATE_BOOLEAN_FLAGS,
});
const PLAN_FLAGS = createCliFlagReader({
  command: "task plan",
  valueFlags: TASK_PLAN_VALUE_FLAGS,
  booleanFlags: TASK_PLAN_BOOLEAN_FLAGS,
});

/*
FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
`describeUnknownTaskCreateFlag` stays the named seam RUFU-864 left; the sentence itself is built from the
imported table. Refusals reached from the dispatcher (`comment`, `steer`, `log`, `rename`, `refine`) exit
non-zero through `console.error` on their own - see the guards in the `case` blocks below - because a text
command that appears to succeed has already handed its body to the RUFU-259 delivery seam, and the caller must
be able to tell "the store refused" from "your text was never collected".
*/
function refuseTaskTextArgv(error: string): never {
  console.error(error);
  process.exit(1);
}

/**
 * The filesystem and stdin seams handed to the shared body resolver.
 *
 * FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
 * Built here, at the composition root, so the parser module stays free of `node:fs` and every one of its
 * branches stays injectable in a unit test. Bytes read through `readFileText` never pass a shell, which is
 * what makes the file path a security property and not a convenience: before it existed, every caller had to
 * shell-quote its text, and a comment containing an apostrophe plus backticks was executed instead of stored.
 * Exported so a test can assert the wiring, not just the resolver it feeds.
 */
export const cliTaskTextBodyIo: TaskTextBodyIo = {
  readFileText: (path) => readFileSync(path, "utf8"),
  readStdinToEnd: async () => {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks).toString("utf8");
  },
  isTty: () => Boolean(process.stdin.isTTY),
  assertReadableFile: (path) => {
    const status = statSync(path);
    if (status.isDirectory()) {
      throw Object.assign(new Error(`${path} is a directory`), { code: "EISDIR" });
    }
  },
};

/** Resolve one guarded subcommand's argv into (id, text, extras), refusing before any handler is reached. */
async function takeTaskTextArgs(sub: TaskTextCommand, argv: string[]): Promise<{
  id: string | undefined;
  text: string | undefined;
  author?: string;
  bodySource?: string;
  feedback?: string;
  /*
  FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
  The bare switches the table allowed and the operator passed (e.g. `--replan`), projected through so
  the dispatch cases can read the explicit intent without re-parsing argv.
  */
  switches: string[];
}> {
  const intake = parseTaskTextIntake(sub, argv);
  if ("error" in intake) refuseTaskTextArgv(intake.error);
  const body = await resolveTaskTextBody(sub, intake.bodySource, cliTaskTextBodyIo);
  if ("error" in body) refuseTaskTextArgv(body.error);
  return {
    id: intake.positionals[0],
    // A resolved body is passed through as-is; only the positional path keeps the pre-existing `|| undefined`
    // that lets an empty argument fall through to the interactive prompt.
    text: body.text ?? (intake.textPositionals.join(" ") || undefined),
    author: intake.author,
    bodySource: intake.bodySource ? describeBodySource(intake.bodySource) : undefined,
    // `--feedback` is refine's own pre-existing flag, named separately so it never overloads `text`.
    feedback: intake.flagValues["--feedback"],
    switches: intake.switches,
  };
}

/**
 * The refusal sentence for a token `fn task create` does not parse.
 *
 * FNXC:TaskCreateArgStrictness 2026-11-25-18:15 (RUFU-864 Code Review P1): kept as a named seam so
 * the create parser reads as prose; the sentence itself is built from the shared flag table above.
 */
function describeUnknownTaskCreateFlag(flag: string): string {
  return TASK_FLAGS.unknownRefusal(flag);
}

/**
 * FNXC:ProjectRoutingVisibility 2026-09-22-17:05 (RUFU-269): the create argument loop had no `--yes`
 * branch, so the flag — advertised in help as "Skip confirmation prompts (planning mode)" and already
 * honoured by `fn task plan` — fell through into the positional description. `fn task create "…" --yes`
 * therefore minted a card titled with the literal flag, and that polluted text became the fingerprint
 * every later create with the same real description was compared against. The loop is extracted as a
 * pure function so the flag is recognised, forwarded, and unit-testable, and `--yes` gains its second
 * meaning: answer the cross-project routing confirmation affirmatively (RUFU-242 — 10 cards lost silently).
 *
 * FNXC:TaskCreateArgStrictness 2026-11-25-15:20 (RUFU-864):
 * Recognising a flag is only half of it: RUFU-269 fixed one flag, and the loop's shape — every token
 * that is not recognised becomes the description — stayed. That shape is what lost RUFU-863, so the
 * fall-through is gone. `--flag <value>` and `--flag=<value>` are both accepted for a known value
 * flag; a known flag with no value, a known boolean flag given a value, and any unknown long token
 * now throw, and the top-level `main()` catch turns that into `Error: <sentence>` with exit 1. A
 * bare `--` ends flag parsing so a body that genuinely begins with a dash stays reachable.
 *
 * Ruling A of RUFU-864 decides the blank case: an ABSENT `--title` is not an error (the store derives
 * a label from the body), but `--title` given empty or whitespace text is the caller reaching for the
 * naming flag and sending nothing, so it is refused here, at the edge, rather than stored.
 *
 * @param {string[]} createArgs - argv after `task create`
 * @returns {TaskCreateArgs}
 * @throws {Error} naming the flag, when an argument cannot be parsed
 */
export function parseTaskCreateArgs(createArgs: string[]): TaskCreateArgs {
  const attachFiles: string[] = [];
  const dependsIds: string[] = [];
  const descParts: string[] = [];
  let nodeName: string | undefined;
  let noDedup = false;
  let github: boolean | undefined;
  let githubRepo: string | undefined;
  let explicitTitle: string | undefined;
  let yes = false;
  let bodySource: TaskTextBodySource | undefined;

  for (let i = 0; i < createArgs.length; i++) {
    const arg = createArgs[i]!;

    // A bare "--" ends flag parsing; the rest is the card body verbatim.
    if (arg === "--") {
      descParts.push(...createArgs.slice(i + 1));
      break;
    }

    const separator = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = separator === -1 ? arg : arg.slice(0, separator);
    const inlineValue = separator === -1 ? undefined : arg.slice(separator + 1);
    const isLongToken = arg.startsWith("--");

    if (isLongToken && TASK_FLAGS.isUnknown(flag)) throw new Error(describeUnknownTaskCreateFlag(flag));
    if (isLongToken && inlineValue !== undefined && TASK_FLAGS.booleanFlags.has(flag)) {
      throw new Error(TASK_FLAGS.booleanValueRefusal(flag, inlineValue));
    }

    // A value flag reads `--flag value` or `--flag=value`; neither form may silently become text.
    const takeValue = (): { value: string; consumed: boolean } => {
      if (inlineValue !== undefined) return { value: inlineValue, consumed: false };
      const next = createArgs[i + 1];
      if (next === undefined) {
        throw new Error(TASK_FLAGS.missingValueRefusal(flag));
      }
      return { value: next, consumed: true };
    };

    switch (flag) {
      case "--attach": {
        const { value, consumed } = takeValue();
        attachFiles.push(value);
        if (consumed) i++;
        break;
      }
      case "--depends": {
        const { value, consumed } = takeValue();
        dependsIds.push(value);
        if (consumed) i++;
        break;
      }
      case "--node": {
        const { value, consumed } = takeValue();
        nodeName = value;
        if (consumed) i++;
        break;
      }
      case "--github-repo": {
        const { value, consumed } = takeValue();
        githubRepo = value;
        if (consumed) i++;
        break;
      }
      case "--title": {
        const { value, consumed } = takeValue();
        if (!value.trim()) {
          throw new Error(
            'fn task create: "--title" was given no text. Omit the flag to let the card be named from '
              + 'its description, or pass one line of prose; passing "--" keeps dash-led text as the body.',
          );
        }
        explicitTitle = value.trim();
        if (consumed) i++;
        break;
      }
      case BODY_FILE_FLAG: {
        const { value, consumed } = takeValue();
        bodySource = { kind: "file", value };
        if (consumed) i++;
        break;
      }
      case BODY_STDIN_FLAG:
        bodySource = { kind: "stdin" };
        break;
      case "--no-dedup":
        noDedup = true;
        break;
      case "--github":
        github = true;
        break;
      case "--no-github":
        github = false;
        break;
      case "--yes":
        yes = true;
        break;
      default:
        // Short options and bare words are the description; only a `--`-led token can be a flag.
        descParts.push(arg);
    }
  }

  return {
    title: descParts.join(" "),
    ...(explicitTitle ? { explicitTitle } : {}),
    attachFiles,
    depends: dependsIds,
    nodeName,
    noDedup,
    github,
    githubRepo,
    ...(bodySource ? { bodySource } : {}),
    yes,
  };
}

/** What `fn task plan` parsed out of its argv. */
export interface TaskPlanArgs {
  /** Positional planning text (`--`-terminated body), joined by spaces. */
  text: string;
  /** `--yes` was passed. */
  yes: boolean;
  /** `--base-branch` value. */
  baseBranch?: string;
  /** `--resume` value. */
  /* Where `--body-file` / `--body-stdin` say the planning text comes from. */
  bodySource?: TaskTextBodySource;
  resumeSessionId?: string;
}

/**
 * Parse the argv after `fn task plan`.
 *
 * FNXC:TaskPlanArgStrictness 2026-11-25-18:15 (RUFU-864 Code Review P1):
 * This loop is the reason RUFU-864's Step 2 names two parsers, not one. Its old shape was
 * `if/else if/else { descParts.push(arg) }`, so `fn task plan --body-file /tmp/x build the thing`
 * seeded the planning session with the literal text `--body-file /tmp/x`, and `fn task plan
 * --base-branch` (value forgotten) planned with `--base-branch` inside the prompt and NO base branch
 * set — the same silent substitution that turned RUFU-863 into a card whose body was a flag. It is
 * extracted as a pure function and reads the shared flag table so `plan` cannot drift from `create`
 * again: an unknown `--flag`, a value flag with no value, and a switch given `=value` all throw a
 * sentence naming the flag, and a bare `--` ends flag parsing.
 *
 * @param {string[]} planArgs - argv after `task plan`
 * @returns {TaskPlanArgs}
 * @throws {Error} naming the flag, when an argument cannot be parsed
 */
export function parseTaskPlanArgs(planArgs: string[]): TaskPlanArgs {
  const descParts: string[] = [];
  let baseBranch: string | undefined;
  let bodySource: TaskTextBodySource | undefined;
  let resumeSessionId: string | undefined;
  let yes = false;

  for (let i = 0; i < planArgs.length; i++) {
    const arg = planArgs[i]!;

    // A bare "--" ends flag parsing; the rest is the planning text verbatim.
    if (arg === "--") {
      descParts.push(...planArgs.slice(i + 1));
      break;
    }

    const separator = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = separator === -1 ? arg : arg.slice(0, separator);
    const inlineValue = separator === -1 ? undefined : arg.slice(separator + 1);
    const isLongToken = arg.startsWith("--");

    if (isLongToken && PLAN_FLAGS.isUnknown(flag)) throw new Error(PLAN_FLAGS.unknownRefusal(flag));
    if (isLongToken && inlineValue !== undefined && PLAN_FLAGS.booleanFlags.has(flag)) {
      throw new Error(PLAN_FLAGS.booleanValueRefusal(flag, inlineValue));
    }

    const takeValue = (): { value: string; consumed: boolean } => {
      if (inlineValue !== undefined) return { value: inlineValue, consumed: false };
      const next = planArgs[i + 1];
      if (next === undefined) {
        throw new Error(PLAN_FLAGS.missingValueRefusal(flag));
      }
      return { value: next, consumed: true };
    };

    switch (flag) {
      case "--base-branch": {
        const { value, consumed } = takeValue();
        baseBranch = value;
        if (consumed) i++;
        break;
      }
      case "--resume": {
        // FNXC:PlanningMultiTask 2026-07-24-02:30: --resume reopens an existing planning session (even a
        // validated one whose task exists) to keep refining and create another task.
        const { value, consumed } = takeValue();
        resumeSessionId = value;
        if (consumed) i++;
        break;
      }
      case BODY_FILE_FLAG: {
        const { value, consumed } = takeValue();
        bodySource = { kind: "file", value };
        if (consumed) i++;
        break;
      }
      case BODY_STDIN_FLAG:
        bodySource = { kind: "stdin" };
        break;
      case "--yes":
        yes = true;
        break;
      case "--json":
        // Global output flag that survives into subcommand argv: consumed, inert for planning.
        break;
      default:
        // Short options and bare words are the planning text; only a `--`-led token can be a flag.
        descParts.push(arg);
    }
  }

  return {
    text: descParts.join(" "),
    yes,
    ...(baseBranch ? { baseBranch } : {}),
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(bodySource ? { bodySource } : {}),
  };
}

function parsePrCreateOptions(args: string[]) {
  const title = getFlagValue(args, "--title");
  const base = getFlagValue(args, "--base");
  const body = getFlagValue(args, "--body");
  const draft = args.includes("--draft");
  const ai = !args.includes("--no-ai");
  const reviewers: string[] = [];

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--reviewer" && i + 1 < args.length) {
      reviewers.push(args[i + 1]);
      i += 1;
    }
  }

  return {
    title,
    base,
    body,
    draft,
    ai,
    reviewers: reviewers.length > 0 ? reviewers : undefined,
  };
}

/**
 * FNXC:CliTestVelocity 2026-10-18-00:06:
 * Expose the existing dispatcher so routing tests can invoke it without reloading
 * the entrypoint and allocating another performance-cleanup interval per command.
 * Normal CLI startup still awaits this same function below.
 */
/*
FNXC:PartitionRekeyCauseWalk 2026-12-18-10:55 (RUFU-1208):
The CLI exit classifier must see a partition-reconciliation refusal through the `cause` chain, not
only at the top level. `startup-factory.ts` throws a GENERIC Error whose message is
`describePartitionReconciliationRefusal({...})` and whose `cause` is the real
`ProjectPartitionRekeyError`, so a top-level `instanceof` check alone answers 1 (retryable) for a
refusal the operator must never retry. The walk is bounded at depth 5, mirroring
`isPostgresUniqueError`'s own bounded cause walk in `packages/core/src/db/postgres-errors.ts`, so
a cyclic cause chain cannot hang the exit path. This is an ADDITIVE companion: the existing
top-level `instanceof` arm and the unique-violation arm are unchanged.
*/
export function isPartitionRekeyRefusal(err: unknown, RekeyError: unknown): boolean {
  if (!(RekeyError instanceof Function)) return false;
  let current: unknown = err;
  for (let depth = 0; depth < 5; depth++) {
    if (!(current instanceof Error)) return false;
    if (current instanceof RekeyError) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export async function main() {
  const { cleanedArgs: args, projectName, skipOnboarding, quiet } = extractGlobalProjectFlag(process.argv.slice(2));

  // Print version and exit before any application imports. The leaf resolver
  // keeps this static graph built-ins-only rather than importing the dashboard
  // resolver. This is what the dashboard's CLI Binary panel probes via
  // `<bin> --version`; without an early exit, the flag falls through to the
  // default `dashboard` command and boots the full server.
  if (args.includes("--version") || args.includes("-v")) {
    console.log(readOwnCliVersion(import.meta.url) ?? "unknown");
    process.exit(0);
  }

  /*
   * FNXC:PiBootstrapRouting 2026-09-25-08:17:
   * Help retains global precedence and normal startup's `.fusion` Pi package.
   * Built-in guide rendering follows it but bypasses Pi setup and cwd reads,
   * because it has no Pi consumer and must complete without generic bootstrap.
   */
  if (args.includes("--help") || args.includes("-h")) {
    configurePiPackage();
    console.log(HELP);
    process.exit(0);
  }

  if (args[0] === "skills" && args[1] === "get") {
    const { runSkillsGet } = await import("./commands/skills-get.js");
    process.exitCode = await runSkillsGet(args.slice(2));
    return;
  }

  configurePiPackage();

  // Generic commands load local environment values before application imports
  // that may resolve agent resources or credentials.
  loadLocalEnv();

  const hasJsonFlag = args.includes("--json");
  const hasHelpOrVersionFlag = args.some((arg) => ["--help", "-h", "--version", "-v"].includes(arg));
  const selectedCommand = !args[0] || args[0].startsWith("-") ? "dashboard" : args[0];
  const isExemptCommand = ["serve", "daemon", "dashboard", "desktop", "chat"].includes(selectedCommand);
  // FNXC:CliQuietMode 2026-07-16-00:00: Recompute effective state on every
  // invocation. JSON and help/version are requested results; live commands,
  // including the bare/dashboard Ink TUI path, must retain their UI output.
  const effectiveQuiet = resolveQuietMode({ flag: quiet, env: process.env.FUSION_QUIET })
    && !hasJsonFlag && !hasHelpOrVersionFlag && !isExemptCommand;
  setQuietMode(effectiveQuiet);
  if (effectiveQuiet) installQuietGate();
  else uninstallQuietGate();

  // No subcommand (or only flags) — default to the dashboard command so flags
  // like --no-auth, --port, --host, etc. work without typing `dashboard`.
  if (args.length === 0 || args[0]!.startsWith("-")) {
    args.unshift("dashboard");
  }

  const command = args[0];

  const { maybeAutoLaunchOnboarding } = await import("./commands/onboard-autolaunch.js");
  await maybeAutoLaunchOnboarding({ command, args, skipOnboarding });

  const {
    runDashboard,
    runServe,
    runDaemon,
    runDesktop,
    runTaskCreate,
    runTaskList,
    runTaskLockCensus,
    runTaskStaleVerdictCensus,
    runTaskUntitled,
    runTaskMove,
    runTaskCloseOutside,
    runTaskRename,
    runTaskMerge,
    runTaskReconcile,
    parseTaskReconcileArgs,
    runTaskWorkspaceRestore,
    runTaskUpdate,
    runTaskDeps,
    runTaskLog,
    runTaskLogs,
    runTaskShow,
    runTaskAttach,
    runTaskPause,
    runTaskUnpause,
    runTaskBoost,
    runTaskImportFromGitHub,
    runTaskImportFromGitLab,
    runTaskDuplicate,
    runTaskArchive,
    runTaskUnarchive,
    runTaskRefine,
    runTaskPlan,
    runTaskDelete,
    runTaskRetry,
    runTaskComment,
    runTaskComments,
    runTaskSteer,
    runTaskSetNode,
    runTaskClearNode,
    runPrCreate,
    runPrShow,
    runPrList,
    runPrRespond,
    runPrApprove,
    runPrRetry,
    runPrMerge,
    runPrClose,
    runPrAutomerge,
    runPrAutomergeCleanup,
    runPrMergeability,
    runSettingsShow,
    runSettingsSet,
    runSettingsExport,
    runSettingsImport,
    runMcpList,
    runMcpAdd,
    runMcpEdit,
    runMcpRemove,
    runMcpEnable,
    runMcpDisable,
    runMcpImport,
    runMcpExport,
    runMcpValidate,
    runMcpMemoryServer,
    runWorkflowValidate,
    runGitStatus,
    runGitFetch,
    runGitPull,
    runGitPush,
    runBranchGroupList,
    runBranchGroupShow,
    runBranchGroupPromote,
    runBranchGroupAbandon,
    runBackupCreate,
    runBackupList,
    runBackupRestore,
    runBackupCleanup,
    runDbVacuum,
    runDbMigrate,
    runDbSchema,
    runDbNeutralizeRunIds,
    runMemoryBackupCreate,
    runMemoryBackupList,
    runMemoryBackupRestore,
    runKnowledgeGraphBuild,
    runMissionCreate,
    runMissionList,
    runMissionShow,
    runMissionDelete,
    runMissionActivateSlice,
    runMissionLinkGoal,
    runMissionUnlinkGoal,
    runMissionGoals,
    runGoalsList,
    runGoalsCreate,
    runGoalsArchive,
    runGoalsCitations,
    runProjectList,
    runProjectAdd,
    runProjectRemove,
    runProjectShow,
    runProjectInfo,
    runProjectSetDefault,
    runProjectClearDefault,
    runProjectDetect,
    runProjectSetNode,
    runProjectRenameWorkspace,
    runNodeList,
    runNodeConnect,
    runNodeDisconnect,
    runNodeShow,
    runNodeHealth,
    runMeshStatus,
    runCloudPairStart,
    runCloudPairComplete,
    runCloudHeartbeat,
    runCloudStatus,
    runCloudUnlink,
    runInit,
    runOnboard,
    runAgentStop,
    runAgentStart,
    runAgentShow,
    runAgentList,
    runAgentImport,
    runAgentExport,
    runOrgExport,
    runOrgImport,
    runMessageInbox,
    runMessageOutbox,
    runMessageSend,
    runMessageRead,
    runMessageDelete,
    runAgentMailbox,
    runPluginList,
    runPluginInstall,
    runPluginUninstall,
    runPluginEnable,
    runPluginDisable,
    runPluginSetupStatus,
    runPluginSetup,
    runPluginAvailable,
    runPluginSettings,
    runPluginRescan,
    runPluginCreate,
    runPluginNew,
    runPluginDev,
    runPluginPublish,
    runSkillsSearch,
    runSkillsInstall,
    runComputer,
    runExperimentFinalize,
    dispatchUpdateCliArgs,
    runChatInteractive,
    parseChatCliArgs,
  } = await loadCommandHandlers();

  try {
    switch (command) {
      case "init": {
        // Parse init options
        const nameIdx = args.indexOf("--name");
        const name = nameIdx !== -1 && nameIdx + 1 < args.length ? args[nameIdx + 1] : undefined;
        const pathIdx = args.indexOf("--path");
        const path = pathIdx !== -1 && pathIdx + 1 < args.length ? args[pathIdx + 1] : undefined;
        const git = args.includes("--git");

        await runInit({ name, path, git });
        break;
      }

      case "onboard": {
        const force = args.includes("--force");
        await runOnboard({ force });
        break;
      }

      case "dashboard": {
        // Initialize native module resolution for Bun binary before starting dashboard
        // This sets up the paths so node-pty can find its native assets
        if (isBunBinary) {
          const { initNativePatch } = await import("./runtime/native-patch.js");
          initNativePatch();
        }

        /*
        FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
        This parse site used to collapse "the operator typed `--port 4040`" and "nobody typed anything"
        into the same number 4040, so the promise was unrecoverable by the time `runDashboard` bound. The
        intent is computed HERE - flag presence, `PORT`, the restart-respawn marker, the host - and
        threaded down; `port` is then derived from it so the two can never disagree, and a garbage flag
        value is refused instead of reaching `app.listen(NaN)`.
        */
        // FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166): Deliberate dynamic import: the port-intent table and
        // the holder read are only reached on the three engine-owning launch paths, and bin.ts stays lean for
        // every other `fn` invocation (RUFU-537's bundle rule). The await cost is one module load on a path
        // that is about to boot a server anyway. FNXC:PortPromise 2026-11-24-13:58: the argv read itself moved
        // into parseLaunchPortIntent so the wiring (respawn marker, flag-vs-default) is one testable function
        // shared by all three surfaces instead of three copies that can drift.
        const { parseLaunchPortIntent, rejectInvalidPortFlag } = await import("./commands/port-request.js");
        const { intent: dashPortIntent, rawFlagValue: dashPortFlag, host } = parseLaunchPortIntent("dashboard", args);
        rejectInvalidPortFlag("dashboard", dashPortFlag, dashPortIntent);
        const port = dashPortIntent.requested;
        const paused = args.includes("--paused");
        const dev = args.includes("--dev");
        const noEngine = args.includes("--no-engine");
        const interactive = args.includes("--interactive");
        const noAuth = args.includes("--no-auth");
        const dashTokenIdx = args.indexOf("--token");
        const token = dashTokenIdx !== -1 && dashTokenIdx + 1 < args.length ? args[dashTokenIdx + 1] : undefined;
        /*
        FNXC:SystemPanel 2026-07-12-14:10:
        Supervision is the default for the dashboard (bare `fn`, `fusion`,
        npx, packaged binary alike): a foreground parent respawns the child on
        crash and on the System panel's intentional-restart exit code.
        `--no-supervise` opts out; a child under an existing supervisor
        (FUSION_RESTART_SUPERVISED=1, incl. `pnpm dev`) and inspector runs
        never self-supervise. `--supervise` is kept as a no-op-compat flag.
        */
        const { shouldSuperviseDashboard } = await import("./commands/dashboard.js");
        const supervise = shouldSuperviseDashboard(args);
        const dashLangIdx = args.indexOf("--lang");
        const lang = dashLangIdx !== -1 && dashLangIdx + 1 < args.length ? args[dashLangIdx + 1] : undefined;
        if (lang !== undefined) {
          // Fail loudly on a bad explicit flag instead of silently falling back
          // to setting/env resolution inside the TUI.
          const { isLocale, SUPPORTED_LOCALES } = await import("@fusion/core");
          if (!isLocale(lang)) {
            console.error(`Invalid --lang "${lang}". Supported: ${SUPPORTED_LOCALES.join(", ")}`);
            process.exit(1);
          }
        }
        if (supervise) {
          const { runDashboardSupervised } = await import("./commands/dashboard.js");
          await runDashboardSupervised(port, { portIntent: dashPortIntent, paused, dev, noEngine, interactive, host, noAuth, token, lang, allowMultipleEngines: args.includes("--allow-multiple-engines") });
        } else {
          await runDashboard(port, { paused, dev, noEngine, interactive, host, noAuth, token, lang, portIntent: dashPortIntent, allowMultipleEngines: args.includes("--allow-multiple-engines") });
        }
        break;
      }

      case "serve": {
        /*
        FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
        Same rule as dashboard: `PORT` is an inbound request (it is how a container names its own listen
        port), so it makes the port a promise too, and the precedence flag > env > default is decided once
        in parsePortIntent instead of being re-derived inside `runServe`.
        */
        // FNXC:PortPromise 2026-11-24-13:58 (RUFU-1166): shared argv read, dynamically imported for the same
        // bundle-lean rule as the dashboard case above.
        const { parseLaunchPortIntent, rejectInvalidPortFlag } = await import("./commands/port-request.js");
        const { intent: servePortIntent, rawFlagValue: servePortFlag, host } = parseLaunchPortIntent("serve", args);
        rejectInvalidPortFlag("serve", servePortFlag, servePortIntent);
        const port = servePortIntent.requested;
        const paused = args.includes("--paused");
        const interactive = args.includes("--interactive");
        const daemon = args.includes("--daemon");
        // FNXC:ServeSecureByDefault 2026-07-26-17:00: `fn serve` is authenticated by
        // default; `--no-auth` is the explicit local-trust opt-out (mirrors dashboard).
        const noAuth = args.includes("--no-auth");
        const project = getFlagValue(args, "--project");
        const noAutoRegister = args.includes("--no-auto-register");
        await runServe(port, { paused, interactive, host, daemon, noAuth, project, noAutoRegister, portIntent: servePortIntent, allowMultipleEngines: args.includes("--allow-multiple-engines") });
        break;
      }

      case "daemon": {
        /*
        FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
        The daemon's default is 0 - deliberately ephemeral, and it stays ephemeral - but a number the
        operator typed by hand is a promise on this surface exactly as it is on the other two.
        */
        // FNXC:PortPromise 2026-11-24-13:58 (RUFU-1166): shared argv read, dynamically imported for the same
        // bundle-lean rule as the dashboard case above.
        const { parseLaunchPortIntent, rejectInvalidPortFlag } = await import("./commands/port-request.js");
        const { intent: daemonPortIntent, rawFlagValue: daemonPortFlag, host } = parseLaunchPortIntent("daemon", args);
        rejectInvalidPortFlag("daemon", daemonPortFlag, daemonPortIntent);
        const port = daemonPortIntent.requested;
        const paused = args.includes("--paused");
        const interactive = args.includes("--interactive");
        const tokenIdx = args.indexOf("--token");
        const token = tokenIdx !== -1 && tokenIdx + 1 < args.length ? args[tokenIdx + 1] : undefined;
        const tokenOnly = args.includes("--token-only");
        /*
        FNXC:BearerTokenRotation 2026-11-23-09:05 (RUFU-687):
        `--rotate-token` replaces the leaked global bearer credential with a fresh one. The flag exists
        because the shipped rotation advice was hand-editing `~/.fusion/settings.json`, and the code
        already had a `DaemonTokenManager.rotateToken()` with no caller at all. Parsing sits beside
        `--token-only` because the two are the retrieval/rotation pair: one reads the credential, the
        other replaces it, and neither starts a server.
        */
        const rotateToken = args.includes("--rotate-token");
        const project = getFlagValue(args, "--project");
        const noAutoRegister = args.includes("--no-auto-register");
        await runDaemon({ port, paused, interactive, host, token, tokenOnly, rotateToken, project, noAutoRegister, portIntent: daemonPortIntent, allowMultipleEngines: args.includes("--allow-multiple-engines") });
        break;
      }

      case "desktop": {
        const paused = args.includes("--paused");
        const dev = args.includes("--dev");
        const interactive = args.includes("--interactive");
        const noAuth = args.includes("--no-auth");
        await runDesktop({ paused, dev, interactive, noAuth });
        break;
      }

      case "update":
      case "upgrade": {
        await dispatchUpdateCliArgs(args.slice(1));
        break;
      }

      case "pr": {
        const subcommand = args[1];
        switch (subcommand) {
          case "create": {
            const id = args[2];
            if (!id) {
              console.error("Usage: fn pr create <task-id> [--title <title>] [--base <branch>] [--body <body>] [--draft] [--no-ai] [--reviewer <login>]");
              process.exit(1);
            }
            await runPrCreate(id, parsePrCreateOptions(args.slice(3)), projectName);
            break;
          }
          case "list":
          case "ls":
            await runPrList(projectName);
            break;
          case "show":
            await runPrShow(args[2], projectName);
            break;
          case "approve":
            await runPrApprove(args[2], projectName);
            break;
          case "respond":
            await runPrRespond(args[2], projectName);
            break;
          case "retry":
            await runPrRetry(args[2], projectName);
            break;
          case "merge":
            await runPrMerge(args[2], projectName);
            break;
          case "close":
            await runPrClose(args[2], projectName);
            break;
          case "automerge": {
            const toggle = args[3];
            const enabled =
              toggle === "on" || toggle === "true"
                ? true
                : toggle === "off" || toggle === "false"
                  ? false
                  : undefined;
            await runPrAutomerge(args[2], enabled, projectName);
            break;
          }
          case "automerge-cleanup":
            await runPrAutomergeCleanup({
              apply: args.includes("--apply"),
              json: args.includes("--json"),
            }, projectName);
            break;
          /*
          FNXC:PrMergeability 2026-10-14-23:56:
          `fn pr mergeability` is read-only and store-free, so the router forwards flags only — no task/PR entity id and no project store resolution.
          */
          case "mergeability":
            await runPrMergeability({
              repo: getFlagValue(args, "--repo"),
              prs: getFlagValue(args, "--prs"),
              mergeTree: args.includes("--merge-tree"),
              json: args.includes("--json"),
            }, projectName);
            break;
          default:
            console.error(`Unknown subcommand: pr ${subcommand || ""}`);
            console.error("Try: fn pr create <task-id> | list | show <id> | approve <id> | respond <id> | retry <id> | merge <id> | close <id> | automerge <id> [on|off] | automerge-cleanup [--apply] [--json] | mergeability [--repo <owner/repo>] [--prs <n,n>] [--merge-tree] [--json]");
            process.exit(1);
        }
        break;
      }

      case "project": {
        const subcommand = args[1];
        switch (subcommand) {
          case "list":
          case "ls":
            {
              const json = args.includes("--json");
              await runProjectList({ json });
            }
            break;
          case "add": {
            const name = args[2];
            const path = args[3];
            const isolationIdx = args.indexOf("--isolation");
            const isolation = isolationIdx !== -1 && isolationIdx + 1 < args.length
              ? args[isolationIdx + 1] as "in-process" | "child-process"
              : undefined;
            const force = args.includes("--force");
            const interactive = args.includes("--interactive");
            await runProjectAdd(name, path, { isolation, force, interactive });
            break;
          }
          case "info": {
            const name = args[2];
            await runProjectInfo(name);
            break;
          }
          case "remove":
          case "rm": {
            const name = args[2];
            const force = args.includes("--force");
            await runProjectRemove(name, { force });
            break;
          }
          case "show": {
            const name = args[2];
            await runProjectShow(name);
            break;
          }
          case "set-default":
          case "default": {
            const name = args[2];
            await runProjectSetDefault(name);
            break;
          }
          /*
          FNXC:ProjectDefaultClear 2026-12-15-17:17:
          Teardown of the stored default project. Idempotent by design: clearing with
          nothing set is a success that says so, never an error. The command changes no
          resolution precedence - the default is only ever reached through the
          `--project @default` token and the boot-time host binding.
          */
          case "clear-default":
          case "clear": {
            await runProjectClearDefault();
            break;
          }
          /*
          FNXC:ProjectNodeAssignment 2026-12-08-10:37 (RUFU-1328):
          `fn project set-node` writes RegisteredProject.nodeId — the same field the dashboard's
          Projects settings surface writes. --clear reverts to undefined; a remote target is
          refused without --force because RemoteNodeRuntime replaces the whole project runtime.
          */
          case "set-node": {
            const name = args[2];
            const clear = args.includes("--clear");
            const force = args.includes("--force");
            const json = args.includes("--json");
            const node = clear ? undefined : args[3];
            await runProjectSetNode(name, node, { clear, force, json });
            break;
          }
          case "detect":
            await runProjectDetect();
            break;
          /*
          FNXC:WorkspaceRenameCli 2026-12-17-15:50 (RUFU-590):
          The governed rename action's operator door. Preview counts print first, an explicit
          confirmation is required unless --yes, and a service refusal exits non-zero naming its
          typed code with the tree untouched.
          */
          case "rename-workspace": {
            const target = args[2];
            const projectFlagIndex = args.indexOf("--project");
            const projectFlag =
              projectFlagIndex !== -1 && projectFlagIndex !== 2 ? args[projectFlagIndex + 1] : undefined;
            await runProjectRenameWorkspace(target ?? "", {
              project: projectFlag,
              yes: args.includes("--yes"),
              dryRun: args.includes("--dry-run"),
              reconcileExistingRoot: args.includes("--reconcile-existing-root"),
            });
            break;
          }
          default:
            console.error(`Unknown subcommand: project ${subcommand || ""}`);
            console.log("Try: fn project list | add | remove | show | info | set-default | clear-default | set-node | rename-workspace | detect");
            process.exit(1);
        }
        break;
      }

      case "node": {
        const subcommand = args[1];
        switch (subcommand) {
          case "list":
          case "ls": {
            await runNodeList({ json: args.includes("--json") });
            break;
          }
          case "connect": {
            const name = args[2];
            const url = getFlagValue(args, "--url");
            if (!url) {
              console.error("Usage: fn node connect <name> --url <url> [--api-key <key>] [--max-concurrent <n>]");
              process.exit(1);
            }
            await runNodeConnect(name, {
              url,
              apiKey: getFlagValue(args, "--api-key"),
              maxConcurrent: getFlagValueNumber(args, "--max-concurrent"),
            });
            break;
          }
          case "disconnect": {
            const name = args[2];
            await runNodeDisconnect(name, { force: args.includes("--force") });
            break;
          }
          case "add": {
            // Legacy alias for connect
            const name = args[2];
            const url = getFlagValue(args, "--url");
            if (url) {
              await runNodeConnect(name, {
                url,
                apiKey: getFlagValue(args, "--api-key"),
                maxConcurrent: getFlagValueNumber(args, "--max-concurrent"),
              });
            } else {
              console.error("Usage: fn node add <name> --url <url> [--api-key <key>] [--max-concurrent <n>]");
              process.exit(1);
            }
            break;
          }
          case "remove":
          case "rm": {
            // Legacy alias for disconnect
            const name = args[2];
            await runNodeDisconnect(name, { force: args.includes("--force") });
            break;
          }
          case "show":
          case "info": {
            await runNodeShow(args[2], { json: args.includes("--json") });
            break;
          }
          case "health": {
            await runNodeHealth(args[2]);
            break;
          }
          default:
            console.error(`Unknown subcommand: node ${subcommand || ""}`);
            console.log("Try: fn node list | connect | disconnect | show | health");
            process.exit(1);
        }
        break;
      }

      case "mesh": {
        const subcommand = args[1];
        switch (subcommand) {
          case "status": {
            await runMeshStatus({ json: args.includes("--json") });
            break;
          }
          default:
            console.error(`Unknown subcommand: mesh ${subcommand || ""}`);
            console.log("Try: fn mesh status");
            process.exit(1);
        }
        break;
      }

      case "cloud": {
        /*
        FNXC:CloudLink 2026-08-24-02:17:
        Thin client for cloud-link Mode A pairing and presence. pair-complete
        takes the pending secret from the 0600 pending file or FUSION_CLOUD_PENDING_SECRET, never argv.
        */
        const subcommand = args[1];
        switch (subcommand) {
          case "pair-start": {
            await runCloudPairStart({
              http: getFlagValue(args, "--http"),
              name: getFlagValue(args, "--name"),
            });
            break;
          }
          case "pair-complete": {
            /*
             * FNXC:CloudLink 2026-09-04-03:44:
             * `--pending-secret` is a hard error in space and equals forms, so a copied
             * command cannot leak the credential through process listings or shell history.
             * getFlagValue is index-based and silently ignores --flag=value; without this
             * token-form guard, an equals-form credential would leak while appearing to work.
             */
            if (args.some((arg) => arg === "--pending-secret" || arg.startsWith("--pending-secret="))) {
              console.error(
                "Do not pass --pending-secret (it appears in process listings). Run fn cloud pair-start first, or set FUSION_CLOUD_PENDING_SECRET.",
              );
              process.exit(1);
            }
            const pendingFromEnv = process.env.FUSION_CLOUD_PENDING_SECRET?.trim();
            await runCloudPairComplete({
              http: getFlagValue(args, "--http"),
              code: getFlagValue(args, "--code"),
              pendingSecret: pendingFromEnv || undefined,
            });
            break;
          }
          case "heartbeat": {
            await runCloudHeartbeat({
              url: getFlagValue(args, "--url"),
              port: getFlagValueNumber(args, "--port"),
              tunnel: !args.includes("--no-tunnel"),
            });
            break;
          }
          case "status": {
            await runCloudStatus({ json: args.includes("--json") });
            break;
          }
          case "unlink": {
            await runCloudUnlink();
            break;
          }
          default:
            console.error(`Unknown subcommand: cloud ${subcommand || ""}`);
            console.log(
              "Try: fn cloud pair-start | pair-complete | heartbeat | status | unlink",
            );
            process.exit(1);
        }
        break;
      }

      case "experiment": {
        const subcommand = args[1];
        switch (subcommand) {
          case "finalize": {
            const sessionId = args[2];
            if (!sessionId) {
              console.error("Usage: fn experiment finalize <sessionId> [--integration-branch <name>] [--dry-run] [--json] [--summary <text>] [--plan-file <path>]");
              process.exit(1);
            }
            await runExperimentFinalize({
              sessionId,
              integrationBranch: getFlagValue(args, "--integration-branch") ?? "main",
              dryRun: args.includes("--dry-run"),
              json: args.includes("--json"),
              summary: getFlagValue(args, "--summary"),
              planFile: getFlagValue(args, "--plan-file"),
              projectName,
            });
            break;
          }
          default:
            console.error(`Unknown subcommand: experiment ${subcommand || ""}`);
            console.log("Try: fn experiment finalize <session-id>");
            process.exit(1);
        }
        break;
      }

      case "task": {
        const subcommand = args[1];
        switch (subcommand) {
          case "create": {
            const create = parseTaskCreateArgs(args.slice(2));
            const body = await resolveTaskTextBody("create", create.bodySource, cliTaskTextBodyIo);
            if ("error" in body) refuseTaskTextArgv(body.error);
            await runTaskCreate(
              body.text ?? (create.title || undefined),
              create.attachFiles.length > 0 ? create.attachFiles : undefined,
              create.depends.length > 0 ? create.depends : undefined,
              projectName,
              create.nodeName,
              create.noDedup,
              create.github !== undefined || create.githubRepo !== undefined
                ? { github: create.github, githubRepo: create.githubRepo }
                : undefined,
              create.yes,
              create.explicitTitle,
            );
            break;
          }
          case "plan": {
            // RUFU-864 P1: strict argv, shared table with `fn task create` — see parseTaskPlanArgs.
            const plan = parseTaskPlanArgs(args.slice(2));
            const body = await resolveTaskTextBody("plan", plan.bodySource, cliTaskTextBodyIo);
            if ("error" in body) refuseTaskTextArgv(body.error);
            await runTaskPlan(
              body.text ?? (plan.text || undefined),
              plan.yes,
              projectName,
              plan.baseBranch,
              plan.resumeSessionId,
            );
            break;
          }
          /*
          FNXC:SpecLockGuard 2026-11-19-10:15 (RUFU-535):
          Read-only census: it classifies every live card's spec lock and never moves, pauses, edits, or
          re-parks one. Exit 1 when a card needs a named recovery makes it usable as a CI pre-flight.
          */
          case "lock-census":
            await runTaskLockCensus({ json: args.includes("--json") }, projectName);
            break;
          /*
          FNXC:MergeLandedRefVerdict 2026-11-28-05:55 (RUFU-1112):
          Read-only census over the same verdict `drainMergeQueue` consults before it writes a merge
          failure, so the two surfaces cannot disagree about which rows are false. It never clears one:
          a `status`/`error` wipe would leave the card reading as delivered without its merge ever
          having been re-attempted, which is the same lie in the other direction.
          */
          case "stale-verdict-census":
            await runTaskStaleVerdictCensus({ json: args.includes("--json") }, projectName);
            break;
          /*
          FNXC:TaskTitleCensus 2026-11-25-15:45 (RUFU-864):
          The census of cards whose title column is blank, and the only bulk remediation for the 82 rows
          measured on 2026-11-02. Unknown flags are refused by the shared task-argument parser rather than
          silently read as a value, which is the same defect class this card removes on create.
          */
          case "untitled": {
            const censusArgs = args.slice(2);
            const knownFlags = new Set(["--json", "--fix", "--all"]);
            const flags = new Set<string>();
            for (const arg of censusArgs) {
              if (arg === "--") continue;
              if (arg.startsWith("-")) {
                if (!knownFlags.has(arg)) {
                  console.error(`untitled: unknown flag "${arg}" (usage: fn task untitled [--fix] [--json] [--all])`);
                  process.exit(1);
                }
                flags.add(arg);
              } else {
                console.error(`untitled: unexpected argument "${arg}" (usage: fn task untitled [--fix] [--json] [--all])`);
                process.exit(1);
              }
            }
            await runTaskUntitled(
              {
                json: flags.has("--json"),
                fix: flags.has("--fix"),
                all: flags.has("--all"),
              },
              projectName,
            );
            break;
          }
          case "list":
          case "ls":
            await runTaskList(projectName);
            break;
          case "move": {
            const id = args[2];
            const column = args[3];
            if (!id || !column) {
              console.error("Usage: fn task move <id> <column>");
              process.exit(1);
            }
            await runTaskMove(id, column, projectName);
            break;
          }
          /*
          FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
          The operator verb for a card whose work was delivered outside the workflow. It is NOT an alias of
          `move`: `move` writes a column and is refused by the complete-lane gate-evidence guard, while this
          verb runs the store's closure ladder and refuses with the same deterministic sentence as every
          other surface. The authorization flag is mandatory by contract — a reason alone is not a carry —
          so the usage line names it rather than leaving it discoverable only from a refusal.
          */
          case "close-outside": {
            const id = args[2];
            const rest = args.slice(3);
            const flagValue = (name: string) => {
              const index = rest.indexOf(name);
              return index >= 0 ? rest[index + 1] : undefined;
            };
            if (!id) {
              console.error("Usage: fn task close-outside <id> --reason <text> (--comment <operatorCommentId> | --approval <approvalRequestId> | --chat-carry) [--dry-run] [--delivery-probe <spec> ...]");
              console.error("       Closes a card whose work was delivered outside the Fusion workflow into its own Done lane.");
              console.error("       --dry-run answers the ladder's verdict (refusal sentence, or the lane it would land in) and writes nothing.");
              console.error("       --chat-carry carries the closure on the operator's own chat message naming this card (no id to type; the row is proved, not claimed).");
              console.error("       --delivery-probe <spec> names the deliverable for the content-probe tier of the delivery ladder (repeatable; specs: path:<p>, literal:<text>, doc:<key>).");
              process.exit(1);
            }
            /*
            FNXC:OutsideWorkflowClosure 2026-12-20-01:30 (RUFU-1279):
            `--delivery-probe <spec>` (repeatable) names the deliverable for the content-probe
            tier of the delivery ladder; the spec is `path:<p>`, `literal:<text>` or `doc:<key>`.
            The prefix names which measurement the seam runs (trunk tree existence, `git grep -l -F`,
            card document read) — a bare value could not be measured honestly, and a probe nobody
            named proves nothing.
            */
            const deliveryProbe: { trunkPath?: string; trunkLiteral?: string; cardDocumentKey?: string } = {};
            const probeArgs: string[] = [];
            for (let i = 0; i < rest.length; i++) {
              if (rest[i] === "--delivery-probe") {
                const value = rest[i + 1];
                if (value === undefined) {
                  console.error("  ✗ --delivery-probe needs a <spec> argument (path:<p>, literal:<text>, doc:<key>)");
                  process.exit(1);
                }
                probeArgs.push(value);
                i++;
              }
            }
            for (const raw of probeArgs) {
              const colon = raw.indexOf(":");
              const kind = colon >= 0 ? raw.slice(0, colon) : raw;
              const value = colon >= 0 ? raw.slice(colon + 1) : "";
              if (!value) {
                console.error(`  ✗ --delivery-probe ${kind || "(missing kind)"} needs a non-empty value after ":"`);
                process.exit(1);
              }
              if (kind === "path") deliveryProbe.trunkPath = value;
              else if (kind === "literal") deliveryProbe.trunkLiteral = value;
              else if (kind === "doc") deliveryProbe.cardDocumentKey = value;
              else {
                console.error(`  ✗ Unknown --delivery-probe spec "${raw}" — expected path:<p>, literal:<text>, or doc:<key>`);
                process.exit(1);
              }
            }
            await runTaskCloseOutside(id, {
              reason: flagValue("--reason"),
              comment: flagValue("--comment"),
              approval: flagValue("--approval"),
              chatCarry: rest.includes("--chat-carry"),
              dryRun: rest.includes("--dry-run"),
              ...(probeArgs.length > 0 ? { deliveryProbe } : {}),
              projectName,
            });
            break;
          }
          case "show": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task show <id>"); process.exit(1); }
            await runTaskShow(id, projectName);
            break;
          }
          case "update": {
            const id = args[2], step = args[3], status = args[4];
            if (!id || !step || !status) {
              console.error("Usage: fn task update <id> <step> <status>");
              console.error("Status: pending | in-progress | done | skipped");
              process.exit(1);
            }
            await runTaskUpdate(id, step, status, projectName);
            break;
          }
          case "deps": {
            const operation = args[2];
            const id = args[3];
            const dependencyArgs = args.slice(4);
            if (!operation || !id || !["add", "remove", "replace", "set"].includes(operation)) {
              console.error("Usage: fn task deps add <id> <dependency>");
              console.error("       fn task deps remove <id> <dependency>");
              console.error("       fn task deps replace <id> <old> <new>");
              console.error("       fn task deps set <id> [dependency ...]");
              process.exit(1);
            }
            await runTaskDeps(operation as "add" | "remove" | "replace" | "set", id, dependencyArgs, projectName);
            break;
          }
          case "log": {
            /*
            FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
            Same fail-open shape as comment and steer: `args.slice(3).join(" ")` made every switch a word of the
            log message, so `fn task task log FN-1 --messge typoed` recorded the misspelt flag as the entry the
            operator believed they had written. Validated first; a real multi-line entry goes through --body-file
            or --body-stdin.
            */
            const intake = await takeTaskTextArgs("log", args.slice(2));
            if (!intake.id || !intake.text) { console.error("Usage: fn task log <id> <message> [--body-file <path> | --body-stdin]"); process.exit(1); }
            await runTaskLog(intake.id, intake.text, undefined, projectName);
            break;
          }
          case "logs": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task logs <id> [--follow] [--limit <n>] [--type <type>] [--exclude-lane <lane>]"); process.exit(1); }
            
            // Parse flags
            const follow = args.includes("--follow");
            
            let limit: number | undefined;
            const limitIdx = args.indexOf("--limit");
            if (limitIdx !== -1 && limitIdx + 1 < args.length) {
              const parsed = parseInt(args[limitIdx + 1], 10);
              if (!isNaN(parsed)) {
                limit = parsed;
              }
            }
            
            let type: string | undefined;
            const typeIdx = args.indexOf("--type");
            if (typeIdx !== -1 && typeIdx + 1 < args.length) {
              type = args[typeIdx + 1];
            }

            /*
            FNXC:AgentLogLaneAttribution 2026-12-06-01:55 (RUFU-215): `--exclude-lane <lane>` is the operator
            counterpart of `exclude_lane` on `fn_task_logs_read`. A bad lane name is a REFUSAL, not a silent
            ignore: this flag exists only to subtract, so an accepted typo would print the very rows the
            operator asked to have removed while looking like it had filtered them. The vocabulary comes from
            core, so the CLI can never accept a lane the store would refuse.
            
            To keep this lane flag honest it is read as exact-lane equality, never as the crediting predicate:
            an UNATTRIBUTED row stays in the output under any exclusion, so no lane filter can empty a card whose
            logs were written before attribution existed.
            */
            let excludeLane: AgentLogLane | undefined;
            const excludeLaneIdx = args.indexOf("--exclude-lane");
            if (excludeLaneIdx !== -1) {
              const rawLane = args[excludeLaneIdx + 1];
              if (!rawLane || rawLane.startsWith("--")) {
                console.error(`--exclude-lane needs a lane value. Valid lanes: ${AGENT_LOG_LANES.join(", ")}`);
                process.exit(1);
                break;
              }
              if (!(AGENT_LOG_LANES as readonly string[]).includes(rawLane)) {
                console.error(`Unknown lane "${rawLane}". Valid lanes: ${AGENT_LOG_LANES.join(", ")}`);
                process.exit(1);
                break;
              }
              excludeLane = rawLane as AgentLogLane;
            }
            
            await runTaskLogs(id, { follow, limit, type: type as "text" | "thinking" | "tool" | "tool_result" | "tool_error" | undefined, excludeLane }, projectName);
            break;
          }
          case "merge": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task merge <id>"); process.exit(1); }
            await runTaskMerge(id, projectName);
            break;
          }
          case "reconcile": {
            const { id, reopen } = parseTaskReconcileArgs(args.slice(2));
            if (!id) { console.error("Usage: fn task reconcile <id> [--reopen]"); process.exit(1); }
            /*
            FNXC:LandedTruthReopen 2026-11-06-10:20 (RUFU-702):
            `--reopen` is the operator's hand on the landed-truth census, and it is deliberately opt-in and
            single-card. The automatic census may only report — lifecycle containment forbids an automatic move
            backward out of a terminal lane — so without this flag a card the repository says was never delivered
            would stay `done` with no way to put it back on a path. Absent the flag the command behaves exactly
            as it did before.
            */
            await runTaskReconcile(id, projectName, { reopen });
            break;
          }
          /*
          FNXC:WorkspaceMemberRestore 2026-12-09-19:40 (RUFU-677 Step 3):
          The named operator verb for the member-restore fence. It re-supplies reclaimed member
          checkouts by ATTACHING the card's existing fusion/<id> branch; it never creates a fresh
          branch, never moves the card, and exits non-zero when any member was refused.
          */
          case "workspace-restore": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task workspace-restore <id>"); process.exit(1); }
            await runTaskWorkspaceRestore(id, projectName);
            break;
          }
          case "duplicate": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task duplicate <id>"); process.exit(1); }
            await runTaskDuplicate(id, projectName);
            break;
          }
          case "refine": {
            /*
            FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
            The `args.indexOf("--feedback")` pair-removal arithmetic had the same hole as `comment` did: it knew
            one flag, so anything ELSE that looked like a switch was pushed into the feedback text and reached the
            refinement task as operator prose. argv is validated first; `--feedback` keeps working exactly as it
            did, and the two body sources are what make a multi-line correction reachable at all.
            */
            const intake = await takeTaskTextArgs("refine", args.slice(2));
            if (!intake.id) {
              console.error("Usage: fn task refine <id> [feedback] [--feedback <text>] [--body-file <path> | --body-stdin]");
              process.exit(1);
            }
            await runTaskRefine(
              intake.id,
              intake.text ?? intake.feedback ?? (intake.bodySource ? "" : undefined),
              projectName,
              intake.bodySource,
            );
            break;
          }
          /*
          FNXC:ForkedProductLine 2026-11-22-03:20 (RUFU-564):
          `fn task archive` / `fn task unarchive` return to the dispatcher. `--force` is the operator's explicit
          waiver for a worktree that still carries live work; without it the command refuses and prints the
          liveness verdict rather than destroying running work.
          */
          case "archive": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task archive <id> [--force]"); process.exit(1); }
            await runTaskArchive(id, projectName, {force: args.includes("--force")});
            break;
          }
          case "unarchive": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task unarchive <id>"); process.exit(1); }
            await runTaskUnarchive(id, projectName);
            break;
          }
          case "delete": {
            const id = args[2];
            if (!id) {
              console.error(
                "Usage: fn task delete <id> [--force] [--allow-resurrection] [--clear-lineage-references] [--clear-dependency-references]",
              );
              process.exit(1);
            }
            const force = args.includes("--force");
            const allowResurrection = args.includes("--allow-resurrection");
            /*
            FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866):
            The per-class flags authorize exactly one reference-clearing class each; --force
            authorizes both. They are forwarded to runTaskDelete, which applies them only when the
            store actually refuses that class (evidence-led, cumulative ladder).
            */
            const clearLineageReferences = args.includes("--clear-lineage-references");
            const clearDependencyReferences = args.includes("--clear-dependency-references");
            await runTaskDelete(id, force, allowResurrection, projectName, {
              clearLineageReferences,
              clearDependencyReferences,
            });
            break;
          }
          case "attach": {
            const id = args[2], file = args[3];
            if (!id || !file) {
              console.error("Usage: fn task attach <id> <file>");
              process.exit(1);
            }
            await runTaskAttach(id, file, projectName);
            break;
          }
          case "pause": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task pause <id>"); process.exit(1); }
            await runTaskPause(id, projectName);
            break;
          }
          case "unpause": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task unpause <id>"); process.exit(1); }
            await runTaskUnpause(id, projectName);
            break;
          }
          /*
          FNXC:TaskQueueOrder 2026-12-07-23:22:
          The CLI transport for the FN-509 Boost lever. The rank, the ordering comparator and every
          refusal live in core (`store.boostTask`); this dispatch only carries the id through.
          */
          case "boost": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task boost <id>"); process.exit(1); }
            await runTaskBoost(id, projectName);
            break;
          }
          case "comment": {
            /*
            FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
            The `args.indexOf("--author")` arithmetic this case used to carry is gone: it removed one
            flag/value pair and let everything ELSE that looked like a flag fall through into the comment body,
            which is how `fn task task comment RUFU-677 --body ./notes.md` published the literal string
            `--body ./notes.md` as an operator comment, woke an agent through the RUFU-259 delivery seam, and
            answered `Comment added`. argv is now validated by the shared allow-list before this call, so a
            misplaced switch cannot reach the store, and a real multi-line body arrives through --body-file or
            --body-stdin instead of being squeezed onto one shell word.
            */
            const intake = await takeTaskTextArgs("comment", args.slice(2));
            if (!intake.id) {
              /*
              FNXC:CliOperatorIdentity 2026-12-17-18:36 (RUFU-1105):
              Help text states the author contract: the default author is the canonical operator identity
              (which enters the planner's mandatory section), and --author records a third-party attribution
              that does not. The previous wording implied --author changed nothing observable.
              */
              console.error("Usage: fn task comment <id> [message] [--author <name>] [--replan] [--body-file <path> | --body-stdin]");
              console.error("  Default author: the canonical operator identity - such comments enter the planner's mandatory ## User Comments section.");
              console.error("  --author <name> records third-party attribution (e.g. a teammate or QA pass); it does NOT enter the planner's mandatory section.");
              process.exit(1);
            }
            /*
            FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
            The RAW intake author is forwarded; the `process.env.USER` fallback this case used to build here
            is gone. The author resolver (comment-author.ts) owns every default: an operator terminal keeps
            $USER, an agent session must name its own agent author or the write is refused.

            FNXC:CliOperatorIdentity 2026-12-17-19:20 (RUFU-1105): the "$USER" clause above is superseded -
            the operator arm no longer reads USER/LOGNAME; its default is the canonical operator identity
            (OPERATOR_COMMENT_AUTHOR). Forwarding the RAW intake author is unchanged; see comment-author.ts.
            */
            await runTaskComment(
              intake.id,
              intake.text,
              intake.author,
              projectName,
              intake.bodySource,
              /*
              FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
              The `--replan` switch is the operator's explicit declaration that this comment asks for the
              spec to change; it sets the delivery seam's intent. Without it the command is byte-identical
              to before.
              */
              intake.switches.includes("--replan"),
            );
            break;
          }
          case "comments": {
            const id = args[2];
            if (!id) { console.error("Usage: fn task comments <id>"); process.exit(1); }
            await runTaskComments(id, projectName);
            break;
          }
          case "steer": {
            /*
            FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
            `args.slice(3).join(" ")` gave every misplaced switch the same standing as the message, so
            `fn task task steer FN-1 --feedbaack ...` delivered a steering comment carrying the misspelt flag and
            returned `Message queued`. Validated before the store write, because steering text is what wakes a
            running executor.
            */
            const intake = await takeTaskTextArgs("steer", args.slice(2));
            if (!intake.id) {
              /*
              FNXC:CliOperatorIdentity 2026-12-17-18:36 (RUFU-1105):
              Same author contract as `fn task comment`, stated here too: steering rows are dual-written
              into the unified comments collection, so the default operator author reaches planning and
              an explicit --author records attribution only.
              */
              console.error("Usage: fn task steer <id> [message] [--author <name>] [--replan] [--body-file <path> | --body-stdin]");
              console.error("  Default author: the canonical operator identity - such steering reaches the planner's mandatory ## User Comments section.");
              console.error("  --author <name> records third-party attribution; it does NOT enter the planner's mandatory section.");
              process.exit(1);
            }
            /*
            FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
            The RAW intake author is forwarded as the new TRAILING argument; runTaskSteer's 4th parameter is
            RUFU-780's bodySource, not an author, so inserting the author earlier would silently reinterpret
            an existing argument. The resolver (comment-author.ts) owns every default: an operator terminal
            keeps storing "user", an agent session must name its own agent author or the write is refused.
            */
            await runTaskSteer(intake.id, intake.text, projectName, intake.bodySource, intake.author, intake.switches.includes("--replan"));
            break;
          }
          case "set-node": {
            const id = args[2];
            const nodeName = args[3];
            if (!id || !nodeName) {
              console.error("Usage: fn task set-node <id> <node-name-or-id>");
              process.exit(1);
            }
            await runTaskSetNode(id, nodeName, projectName);
            break;
          }
          case "clear-node": {
            const id = args[2];
            if (!id) {
              console.error("Usage: fn task clear-node <id>");
              process.exit(1);
            }
            await runTaskClearNode(id, projectName);
            break;
          }
          case "retry": {
            const id = args[2];
            if (!id) {
              console.error("Usage: fn task retry <id>");
              process.exit(1);
            }
            await runTaskRetry(id, projectName);
            break;
          }
          case "import-gitlab": {
            const target = args[2];
            if (!target) {
              console.error("Usage: fn task import-gitlab <project-path-or-id|group-path-or-id> [options]");
              console.error("Options: --resource <project-issues|group-issues|merge-requests>, --limit <n>, --labels <labels>");
              process.exit(1);
            }
            const limitIndex = args.findIndex((arg) => arg === "--limit" || arg === "-l");
            const limit = limitIndex >= 0 && args[limitIndex + 1] ? parseInt(args[limitIndex + 1], 10) : 30;
            const labelsIndex = args.findIndex((arg) => arg === "--labels" || arg === "-L");
            const labels = labelsIndex >= 0 && args[labelsIndex + 1] ? args[labelsIndex + 1].split(",").map((value) => value.trim()).filter(Boolean) : undefined;
            const resourceIndex = args.findIndex((arg) => arg === "--resource" || arg === "-r");
            const resourceValue = resourceIndex >= 0 && args[resourceIndex + 1] ? args[resourceIndex + 1] : "project-issues";
            if (resourceValue !== "project-issues" && resourceValue !== "group-issues" && resourceValue !== "merge-requests") {
              console.error("Invalid --resource. Expected project-issues, group-issues, or merge-requests.");
              process.exit(1);
            }
            await runTaskImportFromGitLab(target, { limit, labels, resource: resourceValue }, projectName);
            break;
          }
          case "import": {
            const ownerRepo = args[2];
            if (!ownerRepo) {
              console.error("Usage: fn task import <owner/repo> [options]");
              console.error("Options: --limit <n>, -l <n>  (default: 30, max: 100)");
              console.error("         --labels <labels>, -L <labels>  (comma-separated)");
              console.error("         --interactive, -i  (interactive mode)");
              process.exit(1);
            }

            // Parse options
            let limit = 30;
            const limitIdx = args.indexOf("--limit");
            const limitIdxShort = args.indexOf("-l");
            const li = limitIdx !== -1 ? limitIdx : limitIdxShort;
            if (li !== -1 && li + 1 < args.length) {
              const parsed = parseInt(args[li + 1], 10);
              if (!isNaN(parsed)) {
                limit = Math.min(Math.max(parsed, 1), 100);
              }
            }

            let labels: string[] | undefined;
            const labelsIdx = args.indexOf("--labels");
            const labelsIdxShort = args.indexOf("-L");
            const labi = labelsIdx !== -1 ? labelsIdx : labelsIdxShort;
            if (labi !== -1 && labi + 1 < args.length) {
              labels = args[labi + 1].split(",").map(l => l.trim()).filter(Boolean);
            }

            // Check for interactive mode
            const interactive = args.includes("--interactive") || args.includes("-i");

            if (interactive) {
              const { runTaskImportGitHubInteractive } = await import("./commands/task.js");
              await runTaskImportGitHubInteractive(ownerRepo, { limit, labels }, projectName);
            } else {
              await runTaskImportFromGitHub(ownerRepo, { limit, labels }, projectName);
            }
            break;
          }
          case "rename": {
            /*
            FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
            Guarded for argv only. A title is ONE line by contract, so `rename` deliberately offers no body source
            and the parser refuses `--body-file` here while naming the commands that do take it. What a title may
            look like stays `describeTaskTitleRejection`'s alone: a literal `## Heading` passed as the value is
            refused because it is a markdown heading, not because it looks like argv, and that refusal must not
            soften now that argv is strict.
            */
            const intake = await takeTaskTextArgs("rename", args.slice(2));
            const title = intake.text;
            if (!intake.id || !title?.trim()) {
              console.error("Usage: fn task rename <id> \"<one-line title>\"");
              process.exit(1);
            }
            await runTaskRename(intake.id, title, projectName);
            break;
          }
          default:
            console.error(`Unknown subcommand: task ${subcommand || ""}`);
            console.log("Try: fn task create | list | move | rename | set-node | clear-node");
            process.exit(1);
        }
        break;
      }

      case "mission": {
        const subcommand = args[1];
        switch (subcommand) {
          case "create": {
            const createArgs = args.slice(2);
            let baseBranch: string | undefined;
            const goalIds = getRepeatedFlagValues(createArgs, "--goal");
            const positional: string[] = [];
            for (let i = 0; i < createArgs.length; i++) {
              if (createArgs[i] === "--base-branch" && i + 1 < createArgs.length) {
                baseBranch = createArgs[i + 1];
                i++;
              } else if (createArgs[i] === "--goal" && i + 1 < createArgs.length) {
                i++;
              } else {
                positional.push(createArgs[i]);
              }
            }
            const title = positional[0];
            const description = positional.length > 1 ? positional.slice(1).join(" ") : undefined;
            await runMissionCreate(title, description, projectName, baseBranch, goalIds);
            break;
          }
          case "list":
          case "ls": {
            const includeDrafts = !args.includes("--no-drafts");
            await runMissionList(projectName, { includeDrafts });
            break;
          }
          case "show":
          case "info": {
            const id = args[2];
            await runMissionShow(id, projectName);
            break;
          }
          case "goals": {
            const id = args[2];
            await runMissionGoals(id, projectName);
            break;
          }
          case "link-goal": {
            const missionId = args[2];
            const goalId = args[3];
            await runMissionLinkGoal(missionId, goalId, projectName);
            break;
          }
          case "unlink-goal": {
            const missionId = args[2];
            const goalId = args[3];
            await runMissionUnlinkGoal(missionId, goalId, projectName);
            break;
          }
          case "delete": {
            const id = args[2];
            const force = args.includes("--force");
            await runMissionDelete(id, force, projectName);
            break;
          }
          case "activate-slice": {
            const id = args[2];
            await runMissionActivateSlice(id, projectName);
            break;
          }
          default:
            console.error(`Unknown subcommand: mission ${subcommand || ""}`);
            console.log("Try: fn mission create | list | show | goals | link-goal | unlink-goal | delete | activate-slice");
            process.exit(1);
        }
        break;
      }

      case "goals": {
        const subcommand = args[1];
        switch (subcommand) {
          case "list":
          case "ls": {
            const statusIdx = args.indexOf("--status");
            const status = statusIdx !== -1 && statusIdx + 1 < args.length
              ? args[statusIdx + 1] as "active" | "archived" | "all"
              : "active";
            await runGoalsList(projectName, { status });
            break;
          }
          case "create": {
            const title = args[2];
            const description = args.length > 3 ? args.slice(3).join(" ") : undefined;
            await runGoalsCreate(title, description, projectName);
            break;
          }
          case "archive": {
            const id = args[2];
            await runGoalsArchive(id, projectName);
            break;
          }
          case "citations": {
            const goalId = getFlagValue(args, "--goal");
            const agentId = getFlagValue(args, "--agent");
            const surface = getFlagValue(args, "--surface") as "agent_log" | "task_document" | undefined;
            const since = getFlagValue(args, "--since");
            const until = getFlagValue(args, "--until");
            const limitValue = getFlagValue(args, "--limit");
            const limit = limitValue ? Number(limitValue) : undefined;
            const json = args.includes("--json");
            await runGoalsCitations(projectName, { goalId, agentId, surface, since, until, limit, json });
            break;
          }
          default:
            console.error(`Unknown subcommand: goals ${subcommand || ""}`);
            console.log("Try: fn goals list | create | archive | citations");
            process.exit(1);
        }
        break;
      }

      case "org-export": {
        const output = args[1];
        if (!output) { console.error("Usage: fn org-export <file> [--project <name>]"); process.exit(1); }
        await runOrgExport(output, { project: projectName });
        break;
      }
      case "org-import": {
        const file = args[1];
        if (!file) { console.error("Usage: fn org-import <file> [--dry-run] [--collision-mode <skip|suffix>] [--project <name>]"); process.exit(1); }
        const collisionMode = getFlagValue(args.slice(2), "--collision-mode");
        if (collisionMode && collisionMode !== "skip" && collisionMode !== "suffix") { console.error("--collision-mode must be skip or suffix"); process.exit(1); }
        await runOrgImport(file, { project: projectName, dryRun: args.includes("--dry-run"), collisionMode: collisionMode as "skip" | "suffix" | undefined });
        break;
      }

      case "settings": {
        const subcommand = args[1];
        if (!subcommand || subcommand === "show") {
          await runSettingsShow(projectName);
          break;
        }
        if (subcommand === "set") {
          const key = args[2];
          const value = args.slice(3).join(" ");
          if (!key || value === undefined) {
            console.error("Usage: fn settings set <key> <value>");
            console.error("Example: fn settings set maxConcurrent 4");
            process.exit(1);
          }
          await runSettingsSet(key, value, projectName);
          break;
        }
        if (subcommand === "export") {
          // Parse export options
          const scopeIdx = args.indexOf("--scope");
          const scope = scopeIdx !== -1 && scopeIdx + 1 < args.length
            ? args[scopeIdx + 1] as "global" | "project" | "both"
            : "both";
          
          const outputIdx = args.indexOf("--output");
          const output = outputIdx !== -1 && outputIdx + 1 < args.length
            ? args[outputIdx + 1]
            : undefined;

          await runSettingsExport({ scope, output, projectName });
          break;
        }
        if (subcommand === "import") {
          const file = args[2];
          if (!file) {
            console.error("Usage: fn settings import <file> [--scope global|project|both] [--merge] [--yes]");
            console.error("Example: fn settings import fusion-settings-2026-03-31.json --yes");
            process.exit(1);
          }

          // Parse import options
          const scopeIdx = args.indexOf("--scope");
          const scope = scopeIdx !== -1 && scopeIdx + 1 < args.length
            ? args[scopeIdx + 1] as "global" | "project" | "both"
            : "both";

          const merge = args.includes("--merge");
          const yes = args.includes("--yes");

          await runSettingsImport(file, { scope, merge, yes, projectName });
          break;
        }
        console.error(`Unknown settings subcommand: ${subcommand}`);
        console.error("Try: fn settings | fn settings set <key> <value> | fn settings export | fn settings import <file>");
        process.exit(1);
        break;
      }

      case "mcp": {
        const subcommand = args[1] ?? "list";
        const scope = getFlagValue(args, "--scope") as "global" | "project" | "effective" | undefined;
        const secretScope = getFlagValue(args, "--secret-scope") as "global" | "project" | undefined;
        const commonSensitive = {
          env: getRepeatedFlagValues(args, "--env"),
          headers: getRepeatedFlagValues(args, "--header"),
          envRaw: getRepeatedFlagValues(args, "--env-raw"),
          headersRaw: getRepeatedFlagValues(args, "--header-raw"),
          createEnv: getRepeatedFlagValues(args, "--create-secret-env"),
          createHeaders: getRepeatedFlagValues(args, "--create-secret-header"),
          secretRef: getFlagValue(args, "--secret-ref"),
          secretScope,
        };
        switch (subcommand) {
          case "serve-memory":
            await runMcpMemoryServer(getFlagValue(args, "--project-root") ?? process.cwd());
            break;
          case "list":
          case "ls":
            await runMcpList({ projectName, json: args.includes("--json") });
            break;
          case "add": {
            const name = args[2];
            if (!name) { console.error("Usage: fn mcp add <name> --scope global|project --transport stdio|sse|http [--command <cmd>|--url <url>]"); process.exit(1); }
            const argValues = getRepeatedFlagValues(args, "--arg");
            const argsValue = argValues.length > 0 ? argValues : getFlagValue(args, "--args");
            await runMcpAdd(name, {
              projectName,
              scope: scope === "effective" ? undefined : scope,
              transport: getFlagValue(args, "--transport") as "stdio" | "sse" | "http" | "streamable-http" | undefined,
              command: getFlagValue(args, "--command"),
              args: argsValue,
              url: getFlagValue(args, "--url"),
              enabled: args.includes("--disabled") ? false : args.includes("--enabled") ? true : undefined,
              ...commonSensitive,
            });
            break;
          }
          case "edit": {
            const name = args[2];
            if (!name) { console.error("Usage: fn mcp edit <name> [--scope global|project] [opts]"); process.exit(1); }
            const argValues = getRepeatedFlagValues(args, "--arg");
            const argsValue = argValues.length > 0 ? argValues : getFlagValue(args, "--args");
            await runMcpEdit(name, {
              projectName,
              scope: scope === "effective" ? undefined : scope,
              transport: getFlagValue(args, "--transport") as "stdio" | "sse" | "http" | "streamable-http" | undefined,
              command: getFlagValue(args, "--command"),
              args: argsValue,
              url: getFlagValue(args, "--url"),
              enabled: args.includes("--disabled") ? false : args.includes("--enabled") ? true : undefined,
              ...commonSensitive,
            });
            break;
          }
          case "remove":
          case "rm": {
            const name = args[2];
            if (!name) { console.error("Usage: fn mcp remove <name> [--scope global|project]"); process.exit(1); }
            await runMcpRemove(name, { projectName, scope: scope === "effective" ? undefined : scope });
            break;
          }
          case "enable": {
            const name = args[2];
            if (!name) { console.error("Usage: fn mcp enable <name> [--scope global|project]"); process.exit(1); }
            await runMcpEnable(name, { projectName, scope: scope === "effective" ? undefined : scope });
            break;
          }
          case "disable": {
            const name = args[2];
            if (!name) { console.error("Usage: fn mcp disable <name> [--scope global|project]"); process.exit(1); }
            await runMcpDisable(name, { projectName, scope: scope === "effective" ? undefined : scope });
            break;
          }
          case "import": {
            const file = args[2];
            if (!file) { console.error("Usage: fn mcp import <file> [--scope global|project] [--yes]"); process.exit(1); }
            await runMcpImport(file, { projectName, scope: scope === "effective" ? undefined : scope, yes: args.includes("--yes") });
            break;
          }
          case "export":
            await runMcpExport({ projectName, scope, output: getFlagValue(args, "--output"), json: args.includes("--json") });
            break;
          case "validate":
          case "test":
            await runMcpValidate({ projectName, scope, json: args.includes("--json") });
            break;
          default:
            console.error(`Unknown subcommand: mcp ${subcommand || ""}`);
            console.log("Try: fn mcp list | add | edit | remove | enable | disable | import | export | validate");
            process.exit(1);
        }
        break;
      }

      case "workflow": {
        const subcommand = args[1];
        switch (subcommand) {
          case "validate": {
            const file = getFlagValue(args, "--file");
            const workflowId = file ? undefined : args[2];
            await runWorkflowValidate({ workflowId, file, projectName, json: args.includes("--json") });
            break;
          }
          default:
            console.error(`Unknown subcommand: workflow ${subcommand || ""}`);
            console.log("Try: fn workflow validate <id> | --file <path> [--json]");
            process.exit(1);
        }
        break;
      }


      case "git": {
        const subcommand = args[1];
        switch (subcommand) {
          case "status":
            await runGitStatus(projectName);
            break;
          // fallthrough - git commands need consistent project resolution
          case "fetch": {
            const remote = args[2];
            await runGitFetch(remote, projectName);
            break;
          }
          case "pull": {
            const skipConfirm = args.includes("--yes");
            await runGitPull({ skipConfirm, projectName });
            break;
          }
          case "push": {
            const skipConfirm = args.includes("--yes");
            await runGitPush({ skipConfirm, projectName });
            break;
          }
          default:
            console.error(`Unknown subcommand: git ${subcommand || ""}`);
            console.log("Try: fn git status | fetch | pull | push");
            process.exit(1);
        }
        break;
      }

      case "branch-group":
      case "bg": {
        const subcommand = args[1];
        switch (subcommand) {
          case "list":
          case "ls":
            await runBranchGroupList(projectName);
            break;
          case "show": {
            const id = args[2];
            if (!id) {
              console.error("Usage: fn branch-group show <group-id>");
              process.exit(1);
            }
            await runBranchGroupShow(id, projectName);
            break;
          }
          case "promote": {
            const id = args[2];
            if (!id) {
              console.error("Usage: fn branch-group promote <group-id>");
              process.exit(1);
            }
            await runBranchGroupPromote(id, projectName);
            break;
          }
          case "abandon": {
            const id = args[2];
            if (!id) {
              console.error("Usage: fn branch-group abandon <group-id>");
              process.exit(1);
            }
            await runBranchGroupAbandon(id, projectName);
            break;
          }
          default:
            console.error(`Unknown subcommand: branch-group ${subcommand || ""}`);
            console.log("Try: fn branch-group list | show <id> | promote <id> | abandon <id>");
            process.exit(1);
        }
        break;
      }

      /*
      FNXC:SqliteRemoval 2026-06-25-00:00:
      `fn db` subcommand: `vacuum` (compaction). The vacuum path branches
      between PostgreSQL (VACUUM/ANALYZE via DATABASE_URL) and legacy SQLite.
      The `parity` subcommand was removed with the dual-read harness — it was
      a transitional operator tool that should not ship to end users.

      FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821):
      `schema` is the read-only drift report and repair plan. It is dispatched here rather than being
      folded into `vacuum`/`migrate` because its exit code is a verdict an orchestrator branches on
      (0 aligned or behind, 2 database ahead, 1 unreadable), and because it must stay distinguishable
      from `migrate` — the command an operator must NOT reach for when the database is ahead.
      */
      case "db": {
        const subcommand = args[1];
        if (subcommand === "vacuum") {
          await runDbVacuum(projectName);
        } else if (subcommand === "migrate") {
          await runDbMigrate(projectName, { dryRun: args.includes("--dry-run") });
        } else if (subcommand === "neutralize-run-ids") {
          const maxRowsToken = args.find((arg) => arg.startsWith("--max-rows="));
          const maxRows = maxRowsToken
            ? maxRowsToken.slice("--max-rows=".length)
            : args.includes("--max-rows")
              ? true
              : undefined;
          await runDbNeutralizeRunIds(projectName, {
            yes: args.includes("--yes"),
            json: args.includes("--json"),
            maxRows,
          });
        } else if (subcommand === "schema") {
          await runDbSchema({ json: args.includes("--json") });
        } else {
          console.error("Usage: fn db vacuum | migrate | schema | neutralize-run-ids");
          console.error("  vacuum   — run VACUUM/ANALYZE (PostgreSQL) or VACUUM (legacy SQLite)");
          console.error("  migrate  — migrate legacy SQLite data into PostgreSQL (with pre-migration backup)");
          console.error("             options: --dry-run (report plan only, no writes)");
          console.error("  schema   — report schema drift between this build and the database, read-only,");
          console.error("             and print the repair command for this install method");
          console.error("             options: --json (machine-readable report)");
          console.error("             exits: 0 aligned/database behind, 2 database ahead, 1 cannot read");
          console.error("  neutralize-run-ids — rewrite over-cap run_audit_events.run_id values to the cap;");
          console.error("             project-scoped, one bounded pass per invocation (at most 5000 rows unless --max-rows says otherwise);");
          console.error("             requires --yes; options: --json, --max-rows=<positive integer>;");
          console.error("             exits: 0 pass ran, 1 pass could not run, 2 refused or bad flag;");
          console.error("             leaves dead tuples (no shrink until VACUUM, which this command never runs);");
          console.error("             never runs on a schedule");
          process.exit(1);
        }
        break;
      }

      case "backup": {
        const create = args.includes("--create");
        const list = args.includes("--list");
        const cleanup = args.includes("--cleanup");
        const restoreIdx = args.indexOf("--restore");
        const restoreFile = restoreIdx !== -1 && restoreIdx + 1 < args.length ? args[restoreIdx + 1] : undefined;

        if (create) {
          await runBackupCreate(projectName);
        } else if (list) {
          await runBackupList(projectName);
        } else if (cleanup) {
          await runBackupCleanup(projectName);
        } else if (restoreFile) {
          await runBackupRestore(restoreFile, projectName);
        } else {
          console.error("Usage: fn backup --create | --list | --cleanup | --restore <filename>");
          process.exit(1);
        }
        break;
      }

      case "board": {
        /*
        FNXC:BoardHealthVerdict 2026-12-01-03:40 (RUFU-578):
        The read-only board-health verb. Imported inline rather than in the eager command table because
        the whole point of the read is that it stays cheap enough to run on a schedule next to a cron
        check, and its exit code — 0 for `BOARD MOVING` and nothing else — is what makes it usable there.
        */
        if (args[1] !== "health") {
          console.error("Usage: fn board health [--window-minutes <minutes>] [--json]");
          process.exit(1);
        }
        const windowIdx = args.indexOf("--window-minutes");
        if (windowIdx >= 0 && !args[windowIdx + 1]) {
          console.error("--window-minutes requires a value");
          process.exit(1);
        }
        const windowRaw = windowIdx >= 0 ? Number(args[windowIdx + 1]) : undefined;
        if (windowRaw !== undefined && (!Number.isFinite(windowRaw) || windowRaw <= 0)) {
          console.error("--window-minutes must be a positive number of minutes");
          process.exit(1);
        }
        const unknown = args.slice(2).filter((arg) => arg !== "--json" && arg !== "--window-minutes" && arg !== args[windowIdx + 1]);
        if (unknown.length > 0) {
          console.error(`Unknown argument(s): ${unknown.join(", ")}`);
          console.error("Usage: fn board health [--window-minutes <minutes>] [--json]");
          process.exit(1);
        }
        const { runBoardHealth } = await import("./commands/board-health.js");
        process.exitCode = await runBoardHealth({
          projectName,
          windowMinutes: windowRaw,
          json: args.includes("--json"),
        });
        break;
      }

      case "knowledge-graph": {
        const usage = "Usage: fn knowledge-graph build [--force] [--dir <path>] [--json]";
        const dirIndex = args.indexOf("--dir");
        const allowed = new Set(["build", "--force", "--dir", "--json"]);
        const hasUnknownArgument = args.slice(1).some((arg, index) => !allowed.has(arg)
          && !(dirIndex >= 0 && index === dirIndex));
        if (args[1] !== "build" || hasUnknownArgument || (dirIndex >= 0 && !args[dirIndex + 1])) {
          console.error(usage);
          process.exit(1);
        }
        await runKnowledgeGraphBuild({ projectName, force: args.includes("--force"), json: args.includes("--json"), dir: dirIndex >= 0 ? args[dirIndex + 1] : undefined });
        break;
      }

      case "memory-backup": {
        const create = args.includes("--create");
        const list = args.includes("--list");
        const restoreIdx = args.indexOf("--restore");
        const restoreFile = restoreIdx !== -1 && restoreIdx + 1 < args.length ? args[restoreIdx + 1] : undefined;
        const scopeIdx = args.indexOf("--scope");
        const scope = scopeIdx !== -1 && scopeIdx + 1 < args.length ? args[scopeIdx + 1] : undefined;

        if (create) {
          if (scope && !["project", "agents", "all"].includes(scope)) {
            console.error("Usage: fn memory-backup --create [--scope <project|agents|all>]");
            process.exit(1);
          }
          await runMemoryBackupCreate({ projectName, scope: scope as "project" | "agents" | "all" | undefined });
        } else if (list) {
          await runMemoryBackupList(projectName);
        } else if (restoreFile) {
          await runMemoryBackupRestore(restoreFile, projectName);
        } else {
          console.error("Usage: fn memory-backup --create [--scope <project|agents|all>] | --list | --restore <filename>");
          process.exit(1);
        }
        break;
      }

      case "agent": {
        const subcommand = args[1];
        switch (subcommand) {
          case "stop": {
            const id = args[2];
            if (!id) { console.error("Usage: fn agent stop <id>"); process.exit(1); }
            await runAgentStop(id, projectName);
            break;
          }
          case "start": {
            const id = args[2];
            if (!id) { console.error("Usage: fn agent start <id>"); process.exit(1); }
            await runAgentStart(id, projectName);
            break;
          }
          /*
          FNXC:AgentStallDiagnostics 2026-11-19-06:23 (RUFU-247):
          The two read verbs an operator needs BEFORE reaching for stop/start: what state is this lane
          in, why did it stop, and which cards is it holding. --json exists because a recovery watcher
          parses it; list --all opts into ephemeral agents.
          */
          case "show": {
            const id = args[2];
            if (!id || id.startsWith("--")) {
              console.error("Usage: fn agent show <id> [--json]");
              process.exit(1);
            }
            await runAgentShow(id, projectName, { json: args.includes("--json") });
            break;
          }
          case "list": {
            await runAgentList(projectName, {
              json: args.includes("--json"),
              includeEphemeral: args.includes("--all"),
            });
            break;
          }
          case "mailbox": {
            const id = args[2];
            if (!id) { console.error("Usage: fn agent mailbox <id>"); process.exit(1); }
            await runAgentMailbox(id, projectName);
            break;
          }
          case "import": {
            const source = args[2];
            if (!source) { console.error("Usage: fn agent import <path> [--dry-run] [--skip-existing]"); process.exit(1); }
            const importArgs = args.slice(3);
            const dryRun = importArgs.includes("--dry-run");
            const skipExisting = importArgs.includes("--skip-existing");
            await runAgentImport(source, { dryRun, skipExisting, project: projectName });
            break;
          }
          case "export": {
            const outputDir = args[2];
            if (!outputDir) {
              console.error("Usage: fn agent export <dir> [--company-name <name>] [--company-slug <slug>]");
              process.exit(1);
            }

            const exportArgs = args.slice(3);
            const companyName = getFlagValue(exportArgs, "--company-name");
            const companySlug = getFlagValue(exportArgs, "--company-slug");
            await runAgentExport(outputDir, { project: projectName, companyName, companySlug });
            break;
          }
          default:
            console.error(`Unknown subcommand: agent ${subcommand || ""}`);
            console.log("Try: fn agent list | fn agent show <id> | fn agent stop <id> | fn agent start <id> | fn agent mailbox <id> | fn agent import <path> | fn agent export <dir>");
            process.exit(1);
        }
        break;
      }

      case "message": {
        const subcommand = args[1];
        switch (subcommand) {
          case "inbox": {
            const inboxUser = getFlagValue(args.slice(2), "--user");
            if (inboxUser !== undefined && inboxUser !== "cli" && inboxUser !== "dashboard") {
              console.error("Usage: fn message inbox [--user <cli|dashboard>]");
              process.exit(1);
            }
            await runMessageInbox(projectName, inboxUser);
            break;
          }
          case "outbox": {
            await runMessageOutbox(projectName);
            break;
          }
          case "send": {
            const toId = args[2];
            const content = args.slice(3).join(" ").trim();
            if (!toId || !content) {
              console.error("Usage: fn message send <agent-id> <content>");
              process.exit(1);
            }
            await runMessageSend(toId, content, projectName);
            break;
          }
          case "read": {
            const id = args[2];
            if (!id) { console.error("Usage: fn message read <id>"); process.exit(1); }
            await runMessageRead(id, projectName);
            break;
          }
          case "delete": {
            const id = args[2];
            if (!id) { console.error("Usage: fn message delete <id>"); process.exit(1); }
            await runMessageDelete(id, projectName);
            break;
          }
          default:
            console.error(`Unknown subcommand: message ${subcommand || ""}`);
            console.log("Try: fn message inbox | fn message outbox | fn message send | fn message read | fn message delete");
            process.exit(1);
        }
        break;
      }

      case "chat": {
        const parsed = parseChatCliArgs(args.slice(1));
        if ("error" in parsed) {
          console.error(parsed.error);
          process.exit(1);
        }

        const input = parsed.contentArg ? Readable.from(parsed.contentArg) : process.stdin;
        const code = await runChatInteractive(parsed.agentId, {
          project: projectName,
          once: parsed.once,
          nonInteractive: parsed.nonInteractive,
          pollIntervalMs: parsed.pollIntervalMs,
          replyTimeoutMs: parsed.replyTimeoutMs,
          conversationId: parsed.conversationId,
          input,
        });
        process.exit(code);
        break;
      }

      case "plugin": {
        const sub = args[1];
        switch (sub) {
          case "list":
          case "ls":
            await runPluginList(projectName);
            break;
          case "install":
          case "add": {
            const source = args[2];
            if (!source) {
              console.error("Usage: fn plugin install <path-or-package> [--ai-scan] (alias: fn plugin add <path-or-package>)");
              process.exit(1);
            }
            await runPluginInstall(source, { projectName, aiScan: args.includes("--ai-scan") });
            break;
          }
          case "uninstall": {
            const id = args[2];
            if (!id) { console.error("Usage: fn plugin uninstall <id> [--force]"); process.exit(1); }
            const force = args.includes("--force");
            await runPluginUninstall(id, { force, projectName });
            break;
          }
          case "enable": {
            const id = args[2];
            if (!id) { console.error("Usage: fn plugin enable <id>"); process.exit(1); }
            await runPluginEnable(id, { projectName });
            break;
          }
          case "disable": {
            const id = args[2];
            if (!id) { console.error("Usage: fn plugin disable <id>"); process.exit(1); }
            await runPluginDisable(id, { projectName });
            break;
          }
          case "available": {
            await runPluginAvailable();
            break;
          }
      case "settings": {
            const id = args[2];
            if (!id) { console.error("Usage: fn plugin settings <id> [key] [value]"); process.exit(1); }
            await runPluginSettings(id, args[3], args[4], { projectName });
            break;
          }
          case "rescan": {
            const id = args[2];
            if (!id) { console.error("Usage: fn plugin rescan <id>"); process.exit(1); }
            await runPluginRescan(id, { projectName });
            break;
          }
          case "setup-status": {
            const id = args[2];
            if (!id) { console.error("Usage: fn plugin setup-status <id>"); process.exit(1); }
            await runPluginSetupStatus(id, { projectName });
            break;
          }
          case "setup": {
            const id = args[2];
            if (!id) { console.error("Usage: fn plugin setup <id> [--action install|uninstall]"); process.exit(1); }
            const actionIndex = args.indexOf("--action");
            const action = actionIndex >= 0 ? args[actionIndex + 1] : "install";
            if (action !== "install" && action !== "uninstall") {
              console.error("--action must be install or uninstall");
              process.exit(1);
            }
            await runPluginSetup(id, { action, projectName });
            break;
          }
          case "create": {
            const pluginName = args[2];
            if (!pluginName) { console.error("Usage: fn plugin create <name>"); process.exit(1); }
            await runPluginCreate(pluginName, { output: getFlagValue(args.slice(3), "--output") });
            break;
          }
          case "new": {
            const pluginName = args[2];
            if (!pluginName) { console.error("Usage: fn plugin new <name> [--output <dir>] [--scope <scope>]"); process.exit(1); }
            await runPluginNew(pluginName, {
              output: getFlagValue(args.slice(3), "--output"),
              scope: getFlagValue(args.slice(3), "--scope"),
            });
            break;
          }
          case "dev": {
            const pluginPath = args[2];
            if (!pluginPath) { console.error("Usage: fn plugin dev <path> [--once] [--ai-scan]"); process.exit(1); }
            await runPluginDev(pluginPath, {
              once: args.includes("--once"),
              aiScan: args.includes("--ai-scan"),
              projectName,
            });
            break;
          }
          case "publish": {
            const publishArgs = args.slice(2);
            const previousVersion = getFlagValue(publishArgs, "--previous-version");
            const pluginPath = publishArgs.find((value, index) => {
              if (value.startsWith("--")) return false;
              return !(publishArgs[index - 1] === "--previous-version");
            });
            if (!pluginPath) { console.error("Usage: fn plugin publish <path> [--dry-run] [--previous-version <semver>]"); process.exit(1); }
            await runPluginPublish(pluginPath, {
              dryRun: args.includes("--dry-run"),
              previousVersion,
              projectName,
            });
            break;
          }
          default:
            console.error(`Unknown subcommand: plugin ${sub || ""}`);
            console.log("Try: fn plugin list | install | add (alias for install) | uninstall | enable | disable | available | settings | rescan | setup-status | setup | create | new | dev | publish");
            process.exit(1);
        }
        break;
      }

      case "computer": {
        const exitCode = await runComputer(args.slice(1), { projectRoot: process.cwd() });
        if (exitCode !== 0) process.exit(exitCode);
        break;
      }

      case "skills": {
        const subcommand = args[1];

        if (!subcommand || subcommand === "--help" || subcommand === "-h") {
          console.log("fn skills — Browse and install skills from skills.sh\n");
          console.log("Usage:");
          console.log("  fn skills search <query>            Search skills.sh for agent skills");
          console.log("  fn skills search <query> --limit 5  Limit results (default: 10, max: 50)");
          console.log("  fn skills install <owner/repo>      Install skills from a source");
          console.log("  fn skills install <owner/repo> --skill <name>");
          console.log("                                      Install a specific skill");
          console.log("  fn skills get <skill-name>           Print a built-in version-matched guide");
          console.log("\nExamples:");
          console.log("  fn skills search react");
          console.log("  fn skills search firebase --limit 5");
          console.log("  fn skills install firebase/agent-skills");
          console.log("  fn skills install firebase/agent-skills --skill firebase-basics");
          break;
        }

        if (subcommand === "search") {
          // Collect all remaining args as the query
          const queryArgs = args.slice(2);

          // Parse --limit option
          let limit = 10;
          const filteredArgs: string[] = [];
          for (let i = 0; i < queryArgs.length; i++) {
            if (queryArgs[i] === "--limit" && i + 1 < queryArgs.length) {
              const parsed = parseInt(queryArgs[i + 1], 10);
              if (!isNaN(parsed)) {
                limit = Math.min(Math.max(parsed, 1), 50);
              }
              i++; // skip the value
            } else {
              filteredArgs.push(queryArgs[i]!);
            }
          }

          await runSkillsSearch(filteredArgs, { limit });
          break;
        }

        if (subcommand === "install") {
          // Collect all remaining args as the source and options
          const installArgs = args.slice(2);

          // Parse --skill option
          let skill: string | undefined;
          const filteredArgs: string[] = [];
          for (let i = 0; i < installArgs.length; i++) {
            if (installArgs[i] === "--skill" && i + 1 < installArgs.length) {
              skill = installArgs[i + 1];
              i++; // skip the value
            } else {
              filteredArgs.push(installArgs[i]!);
            }
          }

          await runSkillsInstall(filteredArgs, { skill });
          break;
        }

        console.error(`Unknown subcommand: skills ${subcommand}`);
        console.log("Try: fn skills search | install | get");
        process.exit(1);
        break;
      }

      default:
        console.error(`Unknown command: ${command}`);
        console.log(HELP);
        process.exit(1);
    }
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
    const { isPostgresUniqueError, ProjectPartitionRekeyError, FUSION_NON_RETRYABLE_EXIT_CODE } = await import("@fusion/core");
    /*
    FNXC:PartitionRekeyCauseWalk 2026-12-18-10:55 (RUFU-1208):
    The rekey arm now also sees the refusal through `cause` (startup-factory wraps the real error
    in a generic refusal Error); the unique-violation arm and the exit codes are unchanged.
    */
    process.exit(isPostgresUniqueError(err) || err instanceof ProjectPartitionRekeyError || isPartitionRekeyRefusal(err, ProjectPartitionRekeyError)
      ? FUSION_NON_RETRYABLE_EXIT_CODE
      : 1);
  }
}

/*
 * FNXC:CliAwaitLiveness 2026-08-11-09:17:
 * Preserve this await and the skip-main build/test guard. A forced success exit
 * would mask a non-settling command promise and could terminate long-running
 * CLI modes before their intended shutdown path completes.
 */
if (process.env.FUSION_CLI_SKIP_MAIN !== "1") {
  await main();
}
