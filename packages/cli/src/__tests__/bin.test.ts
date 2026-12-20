import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const commandMocks = vi.hoisted(() => ({
  runDashboard: vi.fn(),
  runDashboardSupervised: vi.fn(),
  runServe: vi.fn(),
  runDaemon: vi.fn(),
  runDesktop: vi.fn(),
  runInit: vi.fn(),
  runOnboard: vi.fn(),

  runTaskCreate: vi.fn(),
  runTaskList: vi.fn(),
  /*
  FNXC:CliDispatcherMock 2026-11-22-04:30 (RUFU-564):
  `runTaskLockCensus` was missing from BOTH the hoisted spies and the `../commands/task.js` mock, while `bin.ts`
  destructures it. The mock factory is exhaustive, so the missing key made `loadCommandHandlers()` throw for every
  case in this file — 72 routing tests red on one absent line, including the archive/unarchive dispatch asserted
  below. `runTaskArchive`/`runTaskUnarchive` are registered dispatch targets again (RUFU-564), so their spies here
  are live coverage rather than inert scaffolding.
  */
  runTaskLockCensus: vi.fn(),
  /*
  FNXC:CliDispatcherMock 2026-11-22-04:40 (RUFU-564):
  `fn task reconcile` parses its argv through this pure helper before dispatching, so the mock returns the
  `{ id, reopen }` shape the dispatcher destructures — a bare `vi.fn()` would return undefined and throw at that
  destructure instead of reaching the routing assertion the case is about. The `../commands/task.js` mock mirrors
  the same shape with its own pure implementation further down, which is the value production observes there.
  */
  parseTaskReconcileArgs: vi.fn(() => ({ id: "FN-1", reopen: false })),
  runTaskMove: vi.fn(),
  runTaskRename: vi.fn(),
  runTaskMerge: vi.fn(),
  runTaskReconcile: vi.fn(),
  /*
  FNXC:CliTests 2026-12-10-12:15 (RUFU-677 merge reconciliation):
  The task branch's `bin.ts` destructures `runTaskWorkspaceRestore` (the `fn task workspace-restore` verb);
  squashing it onto this branch left the mock table one name short, so `loadCommandHandlers` would throw
  "No export is defined on the mock" and every routing case in the file would die. Same invariant as the
  notes above: the mock must name every symbol `bin.ts` destructures.
  */
  runTaskWorkspaceRestore: vi.fn(),
  // runTaskLockCensus is declared once above (the RUFU-564 note); a second bare key here was a dead duplicate.
  runTaskUntitled: vi.fn(),
  runTaskStaleVerdictCensus: vi.fn(),
  runTaskCloseOutside: vi.fn(),
  runTaskUpdate: vi.fn(),
  runTaskDeps: vi.fn(),
  runTaskLog: vi.fn(),
  runTaskLogs: vi.fn(),
  runTaskShow: vi.fn(),
  runTaskAttach: vi.fn(),
  runTaskPause: vi.fn(),
  runTaskUnpause: vi.fn(),
  runTaskBoost: vi.fn(),
  runTaskImportFromGitHub: vi.fn(),
  runTaskImportGitHubInteractive: vi.fn(),
  runTaskImportFromGitLab: vi.fn(),
  runTaskDuplicate: vi.fn(),
  runTaskArchive: vi.fn(),
  runTaskUnarchive: vi.fn(),
  runTaskRefine: vi.fn(),
  runTaskPlan: vi.fn(),
  runTaskDelete: vi.fn(),
  runTaskRetry: vi.fn(),
  runTaskComment: vi.fn(),
  runTaskComments: vi.fn(),
  runTaskSteer: vi.fn(),
  runTaskSetNode: vi.fn(),
  runTaskClearNode: vi.fn(),

  runPrCreate: vi.fn(),
  runPrShow: vi.fn(),
  runPrList: vi.fn(),
  runPrRespond: vi.fn(),
  runPrApprove: vi.fn(),
  runPrRetry: vi.fn(),
  runPrMerge: vi.fn(),
  runPrClose: vi.fn(),
  runPrAutomerge: vi.fn(),
  runPrAutomergeCleanup: vi.fn(),
  runPrMergeability: vi.fn(),

  runSettingsShow: vi.fn(),
  runSettingsSet: vi.fn(),
  runSettingsExport: vi.fn(),
  runSettingsImport: vi.fn(),
  runOrgExport: vi.fn(),
  runOrgImport: vi.fn(),

  runGitStatus: vi.fn(),
  runGitFetch: vi.fn(),
  runGitPull: vi.fn(),
  runGitPush: vi.fn(),

  runBackupCreate: vi.fn(),
  runBackupList: vi.fn(),
  runBackupRestore: vi.fn(),
  runBackupCleanup: vi.fn(),
  runDbVacuum: vi.fn(),
  runDbMigrate: vi.fn(),
  runDbSchema: vi.fn(),
  runDbNeutralizeRunIds: vi.fn(),

  runMissionCreate: vi.fn(),
  runMissionList: vi.fn(),
  runMissionShow: vi.fn(),
  runMissionDelete: vi.fn(),
  runMissionActivateSlice: vi.fn(),
  runMissionLinkGoal: vi.fn(),
  runMissionUnlinkGoal: vi.fn(),
  runMissionGoals: vi.fn(),
  runGoalsList: vi.fn(),
  runGoalsCreate: vi.fn(),
  runGoalsArchive: vi.fn(),
  runGoalsCitations: vi.fn(),

  runProjectList: vi.fn(),
  runProjectAdd: vi.fn(),
  runProjectRemove: vi.fn(),
  runProjectShow: vi.fn(),
  runProjectInfo: vi.fn(),
  runProjectSetDefault: vi.fn(),
  runProjectClearDefault: vi.fn(),
  /*
  FNXC:ProjectNodeAssignment 2026-12-08-10:37 (RUFU-1328): bin.ts now destructures
  runProjectSetNode from ./commands/project.js, so the mock-completeness gate
  requires this factory to name it too — an absent name throws inside
  loadCommandHandlers and kills every test in the file.
  */
  runProjectSetNode: vi.fn(),
  /*
  FNXC:WorkspaceRenameCli 2026-12-17-16:10 (RUFU-590): bin.ts now destructures
  runProjectRenameWorkspace from ./commands/project.js, so the mock-completeness gate
  requires this factory to name it too — an absent name throws inside
  loadCommandHandlers and kills every test in the file.
  */
  runProjectRenameWorkspace: vi.fn(),
  runProjectDetect: vi.fn(),

  runNodeList: vi.fn(),
  runNodeConnect: vi.fn(),
  runNodeDisconnect: vi.fn(),
  runNodeShow: vi.fn(),
  runNodeHealth: vi.fn(),
  runMeshStatus: vi.fn(),
  runCloudPairStart: vi.fn(),
  runCloudPairComplete: vi.fn(),
  runCloudHeartbeat: vi.fn(),
  runCloudStatus: vi.fn(),
  runCloudUnlink: vi.fn(),
  // Legacy aliases
  runNodeAdd: vi.fn(),
  runNodeRemove: vi.fn(),

  runAgentStop: vi.fn(),
  runAgentStart: vi.fn(),
  runAgentShow: vi.fn(),
  runAgentList: vi.fn(),
  runAgentImport: vi.fn(),

  runMessageInbox: vi.fn(),
  runMessageOutbox: vi.fn(),
  runMessageSend: vi.fn(),
  runMessageRead: vi.fn(),
  runMessageDelete: vi.fn(),
  runAgentMailbox: vi.fn(),

  runPluginList: vi.fn(),
  runPluginInstall: vi.fn(),
  runPluginUninstall: vi.fn(),
  runPluginEnable: vi.fn(),
  runPluginDisable: vi.fn(),
  runPluginSetupStatus: vi.fn(),
  runPluginSetup: vi.fn(),
  runPluginAvailable: vi.fn(),
  runPluginSettings: vi.fn(),
  runPluginRescan: vi.fn(),
  runPluginCreate: vi.fn(),
  runPluginNew: vi.fn(),
  runPluginDev: vi.fn(),

}));

const onboardEnv = vi.hoisted(() => ({
  centralDbPath: "/tmp/fusion-central.db",
}));

const ttyState = vi.hoisted(() => ({
  isTTYAvailable: true,
}));

/*
FNXC:CliTests 2026-09-04-12:55: RUFU-185 quarantine rescue — the previous factory
spread `...await vi.importActual("@fusion/core")`, which pulled the real core barrel
(packages/core/src/index.ts, ~3.2k lines re-exporting ~550 modules) through the Vite
transform on first dispatching test. Measured: ~9.6-10.6s of transform per cold lane,
so the first `runBin()` routinely exceeded the 15s per-test budget under a loaded
8-worker lane (quarantine row: 15.39s wall, transform 10.59s, zero failures).

The spread is replaced by the named surface the mocked graph actually reaches:
- `getDefaultCentralDbPath` + `GlobalSettingsStore`: onboard-autolaunch.ts (imported by
  bin.ts's auto-launch probe) touches only these; the completion marker itself is read
  through the already-mocked onboard.js `isCliOnboardingComplete`, and a store probe
  failure is caught as "incomplete", so a no-op store keeps that fallback semantics.
- `isPostgresUniqueError` + `ProjectPartitionRekeyError` + `FUSION_NON_RETRYABLE_EXIT_CODE`:
  bin.ts's main() catch destructures these dynamically on every rejected exit path. No
  case here rejects with a PG unique violation or rekey error, so the classifiers return
  false and the exit code mirrors the real sysexits EX_TEMPFAIL (75).

A test that starts reaching another core export fails with a clear
`No "X" export is defined on the "@fusion/core" mock` instead of silently inheriting
real core behavior — the narrowing is visible, not hidden.
*/
vi.mock("@fusion/core", async () => {
  /*
  FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
  The `.env` loader now consumes the real backend-key policy (isBackendEnvKey, isDotenvBackendOptIn,
  ignoredBackendEnvNotice) through this barrel, so the mock names them with their REAL
  implementation - a fake would test the mock, not the quarantine. It is imported by relative
  source path instead of spreading importOriginal of the whole barrel: the measured cost of the
  importOriginal spread was the actual @fusion/core barrel being evaluated inside every
  runBin() module reset, which pushed the 5s-budget routing tests over the line. The remaining
  overrides stay exactly the names this file's assertions care about.
  */
  const policy = await import("../../../core/src/postgres/backend-env-policy.js");
  return {
    ...policy,
    getDefaultCentralDbPath: vi.fn(() => onboardEnv.centralDbPath),
    GlobalSettingsStore: class {
      async init() {}
      async getSettings() { return {}; }
      async saveSettings() {}
    },
    isPostgresUniqueError: () => false,
    ProjectPartitionRekeyError: class extends Error {},
    FUSION_NON_RETRYABLE_EXIT_CODE: 75,
  };
});

/*
FNXC:CliTests 2026-09-04-12:55: RUFU-185 — bin.ts's `loadCommandHandlers()` eagerly
imports every command module before dispatch, and the unmocked ones (chat, branch-group,
workflow, experiment-finalize, update, plugin-publish, …) statically import the real
@fusion/engine and @fusion/dashboard barrels — engine/src/index.ts alone re-exports a
5k-line agent-tools module that accesses @fusion/core at evaluation time. No test in
this file asserts engine or dashboard behavior (they arrive only as incidental routing
deps), and the mock-completeness guard's required surface is what this file's sources
import (bin.ts imports neither barrel), so empty barrel mocks keep the routing contract
intact while keeping ~10s of incidental transform out of every cold lane. If a future
test starts exercising a command that uses these barrels, it will fail loudly on a
missing export and the name gets added here deliberately.
*/
vi.mock("@fusion/engine", () => ({}));
vi.mock("@fusion/dashboard", () => ({}));

vi.mock("../commands/dashboard-tui/index.js", () => ({
  isTTYAvailable: vi.fn(() => ttyState.isTTYAvailable),
}));

vi.mock("../commands/onboard.js", () => ({ runOnboard: commandMocks.runOnboard }));

vi.mock("../commands/dashboard.js", () => ({
  runDashboard: commandMocks.runDashboard,
  // FNXC:CliTests 2026-07-13-08:20: bin.ts now imports shouldSuperviseDashboard (supervision is the default) and runDashboardSupervised from dashboard.js; mock must surface both so the no-args dashboard launch test reaches runDashboard instead of failing on an undefined import.
  shouldSuperviseDashboard: vi.fn(() => false),
  runDashboardSupervised: commandMocks.runDashboardSupervised,
}));
vi.mock("../commands/serve.js", () => ({ runServe: commandMocks.runServe }));
vi.mock("../commands/daemon.js", () => ({ runDaemon: commandMocks.runDaemon }));
vi.mock("../commands/desktop.js", () => ({ runDesktop: commandMocks.runDesktop }));
vi.mock("../commands/init.js", () => ({ runInit: commandMocks.runInit }));

vi.mock("../commands/task.js", () => ({
  runTaskCreate: commandMocks.runTaskCreate,
  runTaskList: commandMocks.runTaskList,
  // RUFU-564 re-added `runTaskLockCensus`/`parseTaskReconcileArgs` here and found both already named further
  // down (the RUFU-821 block and the pure arg-parser mirror). A last-key-wins duplicate is dead configuration,
  // so each stays declared exactly once; `bin.ts` destructuring both is covered by the case at the file's end.
  runTaskMove: commandMocks.runTaskMove,
  runTaskRename: commandMocks.runTaskRename,
  runTaskMerge: commandMocks.runTaskMerge,
  runTaskReconcile: commandMocks.runTaskReconcile,
  // FNXC:CliTests 2026-12-10-12:15 (RUFU-677): named here because `bin.ts` destructures it (see the mock-table note).
  runTaskWorkspaceRestore: commandMocks.runTaskWorkspaceRestore,
  /*
  FNXC:CliTests 2026-11-23-03:55 (RUFU-821):
  `bin.ts` reached `runTaskLockCensus` and `parseTaskReconcileArgs` (and, on the agent lane, `runAgentShow`
  and `runAgentList`) without this mock ever naming them, so every routing test in the file died at
  `loadCommandHandlers` with "No export is defined on the mock" — the suite that exists to cover `fn`
  dispatch had been describing nothing at all. A mock substitute must list every name `bin.ts` destructures;
  `bin.test.ts` now carries a case that fails if that invariant slips again.
  */
  runTaskLockCensus: commandMocks.runTaskLockCensus,
  runTaskUntitled: commandMocks.runTaskUntitled,
  /*
  FNXC:CliTests 2026-12-01-01:37 (RUFU-864 merge reconciliation):
  `bin.ts` destructures `runTaskStaleVerdictCensus` and `runTaskCloseOutside` — names that landed on the
  integration branch after this table was last rewritten — while this branch extended the same table with
  `runTaskUntitled`. Squashing both sides together left the table two names short, so `loadCommandHandlers`
  threw "No export is defined on the mock" and every routing case in the file went dark. Same invariant as
  the note above: the mock must name every symbol `bin.ts` destructures.
  */
  runTaskStaleVerdictCensus: commandMocks.runTaskStaleVerdictCensus,
  runTaskCloseOutside: commandMocks.runTaskCloseOutside,
  // Pure arg parser, mirrored rather than importActual'd: loading the real task.js pulls the CLI+core
  // barrel this suite deliberately keeps out (see the FNXC:CliTests note above).
  parseTaskReconcileArgs: (args: string[]) => ({
    id: args[0]?.trim() || null,
    reopen: args.slice(1).includes("--reopen"),
  }),
  runTaskUpdate: commandMocks.runTaskUpdate,
  runTaskDeps: commandMocks.runTaskDeps,
  runTaskLog: commandMocks.runTaskLog,
  runTaskLogs: commandMocks.runTaskLogs,
  runTaskShow: commandMocks.runTaskShow,
  runTaskAttach: commandMocks.runTaskAttach,
  runTaskPause: commandMocks.runTaskPause,
  runTaskUnpause: commandMocks.runTaskUnpause,
  runTaskBoost: commandMocks.runTaskBoost,
  runTaskImportFromGitHub: commandMocks.runTaskImportFromGitHub,
  runTaskImportGitHubInteractive: commandMocks.runTaskImportGitHubInteractive,
  runTaskImportFromGitLab: commandMocks.runTaskImportFromGitLab,
  runTaskDuplicate: commandMocks.runTaskDuplicate,
  runTaskArchive: commandMocks.runTaskArchive,
  runTaskUnarchive: commandMocks.runTaskUnarchive,
  runTaskRefine: commandMocks.runTaskRefine,
  runTaskPlan: commandMocks.runTaskPlan,
  runTaskDelete: commandMocks.runTaskDelete,
  runTaskRetry: commandMocks.runTaskRetry,
  runTaskComment: commandMocks.runTaskComment,
  runTaskComments: commandMocks.runTaskComments,
  runTaskSteer: commandMocks.runTaskSteer,
  runTaskSetNode: commandMocks.runTaskSetNode,
  runTaskClearNode: commandMocks.runTaskClearNode,
}));

vi.mock("../commands/pr.js", () => ({
  runPrCreate: commandMocks.runPrCreate,
  runPrShow: commandMocks.runPrShow,
  runPrList: commandMocks.runPrList,
  runPrRespond: commandMocks.runPrRespond,
  runPrApprove: commandMocks.runPrApprove,
  runPrRetry: commandMocks.runPrRetry,
  runPrMerge: commandMocks.runPrMerge,
  runPrClose: commandMocks.runPrClose,
  runPrAutomerge: commandMocks.runPrAutomerge,
  runPrAutomergeCleanup: commandMocks.runPrAutomergeCleanup,
  runPrMergeability: commandMocks.runPrMergeability,
}));

vi.mock("../commands/settings.js", () => ({
  runSettingsShow: commandMocks.runSettingsShow,
  runSettingsSet: commandMocks.runSettingsSet,
}));
vi.mock("../commands/settings-export.js", () => ({ runSettingsExport: commandMocks.runSettingsExport }));
vi.mock("../commands/settings-import.js", () => ({ runSettingsImport: commandMocks.runSettingsImport }));
vi.mock("../commands/org-export.js", () => ({ runOrgExport: commandMocks.runOrgExport }));
vi.mock("../commands/org-import.js", () => ({ runOrgImport: commandMocks.runOrgImport }));

vi.mock("../commands/git.js", () => ({
  runGitStatus: commandMocks.runGitStatus,
  runGitFetch: commandMocks.runGitFetch,
  runGitPull: commandMocks.runGitPull,
  runGitPush: commandMocks.runGitPush,
}));

vi.mock("../commands/backup.js", () => ({
  runBackupCreate: commandMocks.runBackupCreate,
  runBackupList: commandMocks.runBackupList,
  runBackupRestore: commandMocks.runBackupRestore,
  runBackupCleanup: commandMocks.runBackupCleanup,
}));

/*
FNXC:SchemaDriftRepair 2026-11-23-03:55 (RUFU-821):
`fn db schema` is routed from bin.ts, so the db module is mocked here the way backup.js is. Before this
the file never mocked db.js at all, which meant the real `fn db vacuum`/`migrate` code would have run
against a real store had any routing case ever reached it.
*/
vi.mock("../commands/db.js", () => ({
  runDbVacuum: commandMocks.runDbVacuum,
  runDbMigrate: commandMocks.runDbMigrate,
  runDbSchema: commandMocks.runDbSchema,
  runDbNeutralizeRunIds: commandMocks.runDbNeutralizeRunIds,
}));

vi.mock("../commands/mission.js", () => ({
  runMissionCreate: commandMocks.runMissionCreate,
  runMissionList: commandMocks.runMissionList,
  runMissionShow: commandMocks.runMissionShow,
  runMissionDelete: commandMocks.runMissionDelete,
  runMissionActivateSlice: commandMocks.runMissionActivateSlice,
  runMissionLinkGoal: commandMocks.runMissionLinkGoal,
  runMissionUnlinkGoal: commandMocks.runMissionUnlinkGoal,
  runMissionGoals: commandMocks.runMissionGoals,
}));

vi.mock("../commands/goals.js", () => ({
  runGoalsList: commandMocks.runGoalsList,
  runGoalsCreate: commandMocks.runGoalsCreate,
  runGoalsArchive: commandMocks.runGoalsArchive,
  runGoalsCitations: commandMocks.runGoalsCitations,
}));

vi.mock("../commands/project.js", () => ({
  runProjectList: commandMocks.runProjectList,
  runProjectAdd: commandMocks.runProjectAdd,
  runProjectRemove: commandMocks.runProjectRemove,
  runProjectShow: commandMocks.runProjectShow,
  runProjectInfo: commandMocks.runProjectInfo,
  runProjectSetDefault: commandMocks.runProjectSetDefault,
  runProjectClearDefault: commandMocks.runProjectClearDefault,
  runProjectSetNode: commandMocks.runProjectSetNode,
  runProjectRenameWorkspace: commandMocks.runProjectRenameWorkspace,
  runProjectDetect: commandMocks.runProjectDetect,
}));

vi.mock("../commands/node.js", () => ({
  runNodeList: commandMocks.runNodeList,
  runNodeConnect: commandMocks.runNodeConnect,
  runNodeDisconnect: commandMocks.runNodeDisconnect,
  runNodeShow: commandMocks.runNodeShow,
  runNodeHealth: commandMocks.runNodeHealth,
  runMeshStatus: commandMocks.runMeshStatus,
  // Legacy aliases
  runNodeAdd: commandMocks.runNodeAdd,
  runNodeRemove: commandMocks.runNodeRemove,
}));

vi.mock("../commands/cloud.js", () => ({
  runCloudPairStart: commandMocks.runCloudPairStart,
  runCloudPairComplete: commandMocks.runCloudPairComplete,
  runCloudHeartbeat: commandMocks.runCloudHeartbeat,
  runCloudStatus: commandMocks.runCloudStatus,
  runCloudUnlink: commandMocks.runCloudUnlink,
}));

vi.mock("../commands/agent.js", () => ({
  runAgentStop: commandMocks.runAgentStop,
  runAgentStart: commandMocks.runAgentStart,
  runAgentShow: commandMocks.runAgentShow,
  runAgentList: commandMocks.runAgentList,
}));

vi.mock("../commands/agent-import.js", () => ({
  runAgentImport: commandMocks.runAgentImport,
}));

vi.mock("../commands/message.js", () => ({
  runMessageInbox: commandMocks.runMessageInbox,
  runMessageOutbox: commandMocks.runMessageOutbox,
  runMessageSend: commandMocks.runMessageSend,
  runMessageRead: commandMocks.runMessageRead,
  runMessageDelete: commandMocks.runMessageDelete,
  runAgentMailbox: commandMocks.runAgentMailbox,
}));

vi.mock("../commands/plugin.js", () => ({
  runPluginList: commandMocks.runPluginList,
  runPluginInstall: commandMocks.runPluginInstall,
  runPluginUninstall: commandMocks.runPluginUninstall,
  runPluginEnable: commandMocks.runPluginEnable,
  runPluginDisable: commandMocks.runPluginDisable,
  runPluginSetupStatus: commandMocks.runPluginSetupStatus,
  runPluginSetup: commandMocks.runPluginSetup,
  runPluginAvailable: commandMocks.runPluginAvailable,
  runPluginSettings: commandMocks.runPluginSettings,
  runPluginRescan: commandMocks.runPluginRescan,
}));

vi.mock("../commands/plugin-scaffold.js", () => ({
  runPluginCreate: commandMocks.runPluginCreate,
  runPluginNew: commandMocks.runPluginNew,
}));

vi.mock("../commands/plugin-dev.js", () => ({
  runPluginDev: commandMocks.runPluginDev,
}));


const originalArgv = process.argv;
const originalExit = process.exit;
const originalPiPackageDir = process.env.PI_PACKAGE_DIR;
const originalSkipOnboardingEnv = process.env.FUSION_SKIP_ONBOARDING;

/*
FNXC:CliTests 2026-09-04-12:55: RUFU-185 — module freshness now comes from
`vi.resetModules()` + a plain `await import("../bin.ts")` instead of the
`?test=${importCounter}` cache-bust query. The query gave every runBin() call a new
module id, so Vite re-transformed bin.ts (~2500 lines, plus its per-import import
graph revalidation) on each of the ~103 instantiations and charged that wall-clock to
whichever test happened to bear the call — the scaling this quarantine row blames.
resetModules clears the module registry (bin.ts re-evaluates, `main()` re-runs, top-level
side effects re-execute) while the stable specifier lets Vite serve bin.ts from its
transform cache, so freshness is kept and the per-instantiation transform work is gone.
This also supersedes the FN-8093/FN-6839 history below: the module-graph imports those
comments describe are no longer static imports in this file.
*/
async function runBin(args: string[]) {
  process.argv = ["node", "bin.ts", ...args];
  vi.resetModules();
  await import("../bin.ts");
}

/*
 * FNXC:CloudLink 2026-09-04-03:44:
 * Synthesize fixture credentials so code scanning does not treat test data as a
 * hardcoded credential and a real value cannot be pasted in as a fixture.
 *
 * FNXC:SyncMergeRepair 2026-09-23-00:12 (RUFU-269 verification): this declaration existed TWICE,
 * byte-identical, after the 2026-09-21 cross-lineage sync merge 2c09516986 kept both parents' copies.
 * A duplicate `function` in one module scope is a parse error, so esbuild refused the whole file and
 * every test in it silently stopped running — including the global-flag parser cases RUFU-269 needed as
 * evidence. Repaired because it blocks verification of this change, not as cleanup; delete one copy only.
 */
function fixtureSecret(label: string): string {
  return ["fixture", label, "value"].join("-");
}

describe("bin command routing and fallbacks", () => {
  it("keeps an absent quiet flag undefined while stripping either quiet spelling", async () => {
    const previous = process.env.FUSION_CLI_SKIP_MAIN;
    process.env.FUSION_CLI_SKIP_MAIN = "1";
    try {
      vi.resetModules();
      const { extractGlobalProjectFlag } = await import("../bin.ts");
      expect(extractGlobalProjectFlag(["task", "list"]).quiet).toBeUndefined();
      expect(extractGlobalProjectFlag(["task", "--quiet", "list"]).cleanedArgs).toEqual(["task", "list"]);
      expect(extractGlobalProjectFlag(["serve", "-q", "--port", "0"]).cleanedArgs).toEqual(["serve", "--port", "0"]);
      expect(extractGlobalProjectFlag(["--quiet", "serve", "--project", "name"]).cleanedArgs).toEqual(["serve", "--project", "name"]);
    } finally {
      if (previous === undefined) delete process.env.FUSION_CLI_SKIP_MAIN;
      else process.env.FUSION_CLI_SKIP_MAIN = previous;
    }
  });

  const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.PI_PACKAGE_DIR;
    delete process.env.FUSION_SKIP_ONBOARDING;
    ttyState.isTTYAvailable = true;
    onboardEnv.centralDbPath = join(mkdtempSync(join(tmpdir(), "fn-bin-onboard-")), "fusion-central.db");
    process.exit = vi.fn(((code?: number) => {
      throw new Error(`process.exit:${code ?? 0}`);
    }) as typeof process.exit);
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exit = originalExit;

    if (originalPiPackageDir === undefined) {
      delete process.env.PI_PACKAGE_DIR;
    } else {
      process.env.PI_PACKAGE_DIR = originalPiPackageDir;
    }

    if (originalSkipOnboardingEnv === undefined) {
      delete process.env.FUSION_SKIP_ONBOARDING;
    } else {
      process.env.FUSION_SKIP_ONBOARDING = originalSkipOnboardingEnv;
    }
  });

  it("configures pi to use .fusion as its project config directory", async () => {
    await expect(runBin(["--help"])).rejects.toThrow("process.exit:0");

    const piPackageDir = process.env.PI_PACKAGE_DIR;
    expect(piPackageDir).toBeTruthy();
    const pkg = JSON.parse(readFileSync(join(piPackageDir!, "package.json"), "utf-8")) as {
      piConfig?: { configDir?: string };
    };
    expect(pkg.piConfig?.configDir).toBe(".fusion");
  });

  it("preserves an existing Pi package directory for help", async () => {
    process.env.PI_PACKAGE_DIR = "already-configured";

    await expect(runBin(["--help"])).rejects.toThrow("process.exit:0");

    expect(process.env.PI_PACKAGE_DIR).toBe("already-configured");
  });

  it("shows help with --help and exits 0", async () => {
    await expect(runBin(["--help"])).rejects.toThrow("process.exit:0");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("fn — AI-orchestrated task board"));
  });

  it("includes worktrunk settings keys in help output", async () => {
    await expect(runBin(["--help"])).rejects.toThrow("process.exit:0");
    const output = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(output).toContain("worktrunk.enabled");
    expect(output).toContain("worktrunk.onFailure");
  });

  it(
    "launches dashboard when no args are provided",
    async () => {
      commandMocks.runDashboard.mockResolvedValue({ dispose: vi.fn() });
      await runBin([]);
      expect(commandMocks.runDashboard).toHaveBeenCalled();

      const piPackageDir = process.env.PI_PACKAGE_DIR;
      expect(piPackageDir).toBeTruthy();
      const pkg = JSON.parse(readFileSync(join(piPackageDir!, "package.json"), "utf-8")) as {
        piConfig?: { configDir?: string };
      };
      expect(pkg.piConfig?.configDir).toBe(".fusion");
    },
    15000,
  );

  it(
    "prints an error for unknown top-level command",
    async () => {
      await expect(runBin(["unknown-cmd"])).rejects.toThrow("process.exit:1");
      expect(errorSpy).toHaveBeenCalledWith("Unknown command: unknown-cmd");
    },
    15000,
  );

  it("keeps skills get outside Pi and cwd environment bootstrap", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "fn-bin-skills-get-"));
    const originalCwd = process.cwd();
    const originalMarker = process.env.FN_SKILLS_GET_CWD_MARKER;
    const originalExitCode = process.exitCode;
    writeFileSync(join(cwd, ".env"), "FN_SKILLS_GET_CWD_MARKER=loaded\n");

    try {
      process.chdir(cwd);
      for (const [args, expectedExitCode] of [
        [["skills", "get", "computer-use"], 0],
        [["skills", "get", "not-a-built-in"], 1],
        [["skills", "get"], 1],
      ] as const) {
        delete process.env.PI_PACKAGE_DIR;
        delete process.env.FN_SKILLS_GET_CWD_MARKER;
        process.exitCode = undefined;

        await runBin(args);

        expect(process.exitCode).toBe(expectedExitCode);
        expect(process.env.PI_PACKAGE_DIR).toBeUndefined();
        expect(process.env.FN_SKILLS_GET_CWD_MARKER).toBeUndefined();
      }
    } finally {
      process.chdir(originalCwd);
      if (originalMarker === undefined) delete process.env.FN_SKILLS_GET_CWD_MARKER;
      else process.env.FN_SKILLS_GET_CWD_MARKER = originalMarker;
      process.exitCode = originalExitCode;
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("errors on duplicate --project flags", async () => {
    await expect(runBin(["task", "list", "--project", "alpha", "-P", "beta"])).rejects.toThrow(
      "Duplicate --project flag",
    );
  });

  it("errors when --project is missing a value", async () => {
    await expect(runBin(["task", "list", "--project"])).rejects.toThrow("Usage: --project <name>");
  });

  it("routes settings export with scope/output/project", async () => {
    await runBin(["settings", "export", "--scope", "global", "--output", "./out.json", "-P", "demo"]);

    expect(commandMocks.runSettingsExport).toHaveBeenCalledWith({
      scope: "global",
      output: "./out.json",
      projectName: "demo",
    });
  });

  it("routes organization export and import flags", async () => {
    await runBin(["org-export", "bundle.json", "-P", "demo"]);
    await runBin(["org-import", "bundle.json", "--dry-run", "--collision-mode", "suffix", "-P", "demo"]);

    expect(commandMocks.runOrgExport).toHaveBeenCalledWith("bundle.json", { project: "demo" });
    expect(commandMocks.runOrgImport).toHaveBeenCalledWith("bundle.json", { project: "demo", dryRun: true, collisionMode: "suffix" });
  });

  it("rejects an invalid organization import collision mode", async () => {
    await expect(runBin(["org-import", "bundle.json", "--collision-mode", "replace"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("--collision-mode must be skip or suffix");
  });

  it("routes settings import with file and flags", async () => {
    await runBin(["settings", "import", "file.json", "--scope", "global", "--merge", "--yes", "-P", "demo"]);

    expect(commandMocks.runSettingsImport).toHaveBeenCalledWith("file.json", {
      scope: "global",
      merge: true,
      yes: true,
      projectName: "demo",
    });
  });

  it("dispatches every cloud subcommand", async () => {
    await runBin(["cloud", "pair-start", "--http", "https://cloud.example.convex.site", "--name", "studio"]);
    expect(commandMocks.runCloudPairStart).toHaveBeenCalledWith({
      http: "https://cloud.example.convex.site",
      name: "studio",
    });

    await runBin(["cloud", "pair-complete"]);
    expect(commandMocks.runCloudPairComplete).toHaveBeenCalledWith({
      http: undefined,
      code: undefined,
      pendingSecret: undefined,
    });

    const pairCompleteBase = [
      "cloud",
      "pair-complete",
      "--http",
      "https://cloud.example.convex.site",
      "--code",
      "ABCD-EFGH",
    ];
    for (const pendingSecretArgs of [
      ["--pending-secret", "argv-value"],
      ["--pending-secret=argv-value"],
      ["--pending-secret="],
      ["--pending-secret"],
    ]) {
      const callsBeforeRefusal = commandMocks.runCloudPairComplete.mock.calls.length;
      await expect(runBin([...pairCompleteBase, ...pendingSecretArgs])).rejects.toThrow("process.exit:1");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Do not pass --pending-secret"));
      expect(commandMocks.runCloudPairComplete).toHaveBeenCalledTimes(callsBeforeRefusal);
    }

    const previousSecret = process.env.FUSION_CLOUD_PENDING_SECRET;
    const environmentValue = fixtureSecret("environment");
    process.env.FUSION_CLOUD_PENDING_SECRET = environmentValue;
    try {
      await runBin(pairCompleteBase);
      expect(commandMocks.runCloudPairComplete).toHaveBeenLastCalledWith({
        http: "https://cloud.example.convex.site",
        code: "ABCD-EFGH",
        pendingSecret: environmentValue,
      });
    } finally {
      if (previousSecret === undefined) delete process.env.FUSION_CLOUD_PENDING_SECRET;
      else process.env.FUSION_CLOUD_PENDING_SECRET = previousSecret;
    }

    await runBin(pairCompleteBase);
    expect(commandMocks.runCloudPairComplete).toHaveBeenLastCalledWith({
      http: "https://cloud.example.convex.site",
      code: "ABCD-EFGH",
      pendingSecret: undefined,
    });

    await runBin([...pairCompleteBase, "--pending-secret-ish"]);
    expect(commandMocks.runCloudPairComplete).toHaveBeenLastCalledWith({
      http: "https://cloud.example.convex.site",
      code: "ABCD-EFGH",
      pendingSecret: undefined,
    });

    await runBin(["cloud", "heartbeat", "--url", "https://abc.trycloudflare.com", "--port", "51234"]);
    expect(commandMocks.runCloudHeartbeat).toHaveBeenCalledWith({
      url: "https://abc.trycloudflare.com",
      port: 51234,
      tunnel: true,
    });

    await runBin(["cloud", "heartbeat", "--no-tunnel", "--port", "51234"]);
    expect(commandMocks.runCloudHeartbeat).toHaveBeenLastCalledWith({
      url: undefined,
      port: 51234,
      tunnel: false,
    });

    await runBin(["cloud", "status", "--json"]);
    expect(commandMocks.runCloudStatus).toHaveBeenCalledWith({ json: true });

    await runBin(["cloud", "unlink"]);
    expect(commandMocks.runCloudUnlink).toHaveBeenCalled();
  });

  it("errors when settings import file is missing", async () => {
    await expect(runBin(["settings", "import"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith(
      "Usage: fn settings import <file> [--scope global|project|both] [--merge] [--yes]",
    );
  });

  it("errors on unknown settings subcommand", async () => {
    await expect(runBin(["settings", "oops"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Unknown settings subcommand: oops");
  });

  it("routes git fetch/pull/push with expected options", async () => {
    await runBin(["git", "fetch", "origin", "-P", "demo"]);
    await runBin(["git", "pull", "--yes", "-P", "demo"]);
    await runBin(["git", "push", "--yes", "-P", "demo"]);

    expect(commandMocks.runGitFetch).toHaveBeenCalledWith("origin", "demo");
    expect(commandMocks.runGitPull).toHaveBeenCalledWith({ skipConfirm: true, projectName: "demo" });
    expect(commandMocks.runGitPush).toHaveBeenCalledWith({ skipConfirm: true, projectName: "demo" });
  });

  it("errors on unknown git subcommand", async () => {
    await expect(runBin(["git", "rebase"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Unknown subcommand: git rebase");
  });

  it("routes backup create/list/cleanup/restore", async () => {
    await runBin(["backup", "--create", "-P", "demo"]);
    await runBin(["backup", "--list", "-P", "demo"]);
    await runBin(["backup", "--cleanup", "-P", "demo"]);
    await runBin(["backup", "--restore", "backup.db", "-P", "demo"]);

    expect(commandMocks.runBackupCreate).toHaveBeenCalledWith("demo");
    expect(commandMocks.runBackupList).toHaveBeenCalledWith("demo");
    expect(commandMocks.runBackupCleanup).toHaveBeenCalledWith("demo");
    expect(commandMocks.runBackupRestore).toHaveBeenCalledWith("backup.db", "demo");
  });

  it("errors when backup flags are missing", async () => {
    await expect(runBin(["backup"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith(
      "Usage: fn backup --create | --list | --cleanup | --restore <filename>",
    );
  });


  it("routes task dependency replacement", async () => {
    await runBin(["task", "deps", "replace", "FN-155", "FN-191", "FN-195", "--project", "atlas-notes"]);
    expect(commandMocks.runTaskDeps).toHaveBeenCalledWith(
      "replace",
      "FN-155",
      ["FN-191", "FN-195"],
      "atlas-notes",
    );
  });

  it("routes task dependency add", async () => {
    await runBin(["task", "deps", "add", "FN-155", "FN-191", "--project", "atlas-notes"]);
    expect(commandMocks.runTaskDeps).toHaveBeenCalledWith(
      "add",
      "FN-155",
      ["FN-191"],
      "atlas-notes",
    );
  });

  /*
  FNXC:TaskTitleHygiene 2026-09-26-04:45 (RUFU-295): `fn task rename` is the agent-reachable rename edge —
  the CLI process is where a fixer session lives, and until now renaming required either the operator or a
  card deletion the card's own creator is refused. These two cases pin that the subcommand actually
  dispatches (a `case` added to the wrong switch would otherwise fall through to "Unknown subcommand") and
  that an argument-less call exits non-zero instead of renaming nothing silently.
  */
  it("routes task rename with the joined title and project", async () => {
    await runBin(["task", "rename", "FN-155", "Authored", "REVISE", "must", "not", "deadlock", "--project", "atlas-notes"]);
    expect(commandMocks.runTaskRename).toHaveBeenCalledWith(
      "FN-155",
      "Authored REVISE must not deadlock",
      "atlas-notes",
    );
  });

  it("errors for task rename without a title", async () => {
    await expect(runBin(["task", "rename", "FN-155"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith('Usage: fn task rename <id> "<one-line title>"');
  });

  it("errors for task deps missing operation", async () => {
    await expect(runBin(["task", "deps"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Usage: fn task deps add <id> <dependency>");
  });

  it("errors for task move missing arguments", async () => {
    await expect(runBin(["task", "move"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Usage: fn task move <id> <column>");
  });

  /*
  FNXC:PostCommitReadHonesty 2026-12-18-07:00 (RUFU-1005):
  The bin-level half of the symptom: a saved-but-degraded move resolves the command normally, so the
  top-level catch that turns an escaped throw into `Error: ...` plus a NON-ZERO exit never fires. The
  dispatcher either resolves or reaches the exit-0 door; a non-zero exit here would mean the degraded
  read still decides the exit code of a committed mutation.
  */
  it("exits 0 for a saved move whose post-commit History read degraded", async () => {
    commandMocks.runTaskMove.mockResolvedValue(undefined);
    const outcome = await runBin(["task", "move", "FN-1", "planning"]).then(
      () => "resolved",
      (err: unknown) => `rejected:${err instanceof Error ? err.message : String(err)}`,
    );
    expect(outcome === "resolved" || outcome === "rejected:process.exit:0").toBe(true);
    expect(commandMocks.runTaskMove).toHaveBeenCalledWith("FN-1", "planning", undefined);
    const errors = errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
    expect(errors).not.toContain("Error:");
  });

  it("errors for task show missing id", async () => {
    await expect(runBin(["task", "show"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Usage: fn task show <id>");
  });

  /*
  FNXC:TaskQueueOrder 2026-12-07-23:22:
  The CLI transport for the FN-509 Boost lever dispatches `fn task boost <id>` and refuses a missing id
  the same way every other task subcommand does.
  */
  it("errors for task boost missing id", async () => {
    await expect(runBin(["task", "boost"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Usage: fn task boost <id>");
  });

  it("dispatches task boost with the card id", async () => {
    await runBin(["task", "boost", "RUFU-1", "--project", "atlas-notes"]);
    expect(commandMocks.runTaskBoost).toHaveBeenCalledWith("RUFU-1", "atlas-notes");
  });





  it("routes agent subcommands stop/start/import/mailbox", async () => {
    await runBin(["agent", "stop", "agent-1", "-P", "demo"]);
    await runBin(["agent", "start", "agent-1", "-P", "demo"]);
    await runBin(["agent", "import", "company.md", "--dry-run", "-P", "demo"]);
    await runBin(["agent", "mailbox", "agent-1", "-P", "demo"]);

    expect(commandMocks.runAgentStop).toHaveBeenCalledWith("agent-1", "demo");
    expect(commandMocks.runAgentStart).toHaveBeenCalledWith("agent-1", "demo");
    expect(commandMocks.runAgentImport).toHaveBeenCalledWith("company.md", {
      dryRun: true,
      skipExisting: false,
      project: "demo",
    });
    expect(commandMocks.runAgentMailbox).toHaveBeenCalledWith("agent-1", "demo");
  });

  it("routes message subcommands send/read/delete/inbox/outbox", async () => {
    await runBin(["message", "send", "agent-7", "hello", "there", "-P", "demo"]);
    await runBin(["message", "read", "msg-1", "-P", "demo"]);
    await runBin(["message", "delete", "msg-1", "-P", "demo"]);
    await runBin(["message", "inbox", "-P", "demo"]);
    await runBin(["message", "inbox", "--user", "dashboard", "-P", "demo"]);
    await runBin(["message", "outbox", "-P", "demo"]);

    expect(commandMocks.runMessageSend).toHaveBeenCalledWith("agent-7", "hello there", "demo");
    expect(commandMocks.runMessageRead).toHaveBeenCalledWith("msg-1", "demo");
    expect(commandMocks.runMessageDelete).toHaveBeenCalledWith("msg-1", "demo");
    // FN-8424: `fn message inbox` gained `--user <cli|dashboard>`; without the
    // flag routing passes undefined so runMessageInbox defaults to the CLI mailbox.
    expect(commandMocks.runMessageInbox).toHaveBeenNthCalledWith(1, "demo", undefined);
    expect(commandMocks.runMessageInbox).toHaveBeenNthCalledWith(2, "demo", "dashboard");
    expect(commandMocks.runMessageOutbox).toHaveBeenCalledWith("demo");
  });

  it("routes plugin install and add alias to the same install handler", async () => {
    await runBin(["plugin", "install", "fusion-plugin-hermes-runtime", "-P", "demo"]);
    await runBin(["plugin", "add", "fusion-plugin-hermes-runtime", "-P", "demo"]);

    expect(commandMocks.runPluginInstall).toHaveBeenNthCalledWith(1, "fusion-plugin-hermes-runtime", {
      projectName: "demo",
      aiScan: false,
    });
    expect(commandMocks.runPluginInstall).toHaveBeenNthCalledWith(2, "fusion-plugin-hermes-runtime", {
      projectName: "demo",
      aiScan: false,
    });
  });

  it("routes plugin available and settings", async () => {
    await runBin(["plugin", "available"]);
    await runBin(["plugin", "settings", "fusion-plugin-hermes-runtime", "enabled", "true", "-P", "demo"]);

    expect(commandMocks.runPluginAvailable).toHaveBeenCalledWith();
    expect(commandMocks.runPluginSettings).toHaveBeenCalledWith(
      "fusion-plugin-hermes-runtime",
      "enabled",
      "true",
      { projectName: "demo" },
    );
  });

  it("errors when plugin install source is missing", async () => {
    await expect(runBin(["plugin", "add"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith(
      "Usage: fn plugin install <path-or-package> [--ai-scan] (alias: fn plugin add <path-or-package>)",
    );
  });

  it("routes plugin new with scope and output flags", async () => {
    await runBin(["plugin", "new", "hello-plugin", "--scope", "acme", "--output", "./hello-plugin"]);
    expect(commandMocks.runPluginNew).toHaveBeenCalledWith("hello-plugin", {
      scope: "acme",
      output: "./hello-plugin",
    });
  });

  it("routes plugin dev with once and ai-scan flags", async () => {
    await runBin(["plugin", "dev", "./hello-plugin", "--once", "--ai-scan", "-P", "demo"]);
    expect(commandMocks.runPluginDev).toHaveBeenCalledWith("./hello-plugin", {
      once: true,
      aiScan: true,
      projectName: "demo",
    });
  });

  it("shows plugin help guidance with install/add alias on unknown plugin subcommand", async () => {
    await expect(runBin(["plugin", "oops"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Unknown subcommand: plugin oops");
    expect(logSpy).toHaveBeenCalledWith(
      "Try: fn plugin list | install | add (alias for install) | uninstall | enable | disable | available | settings | rescan | setup-status | setup | create | new | dev | publish",
    );
  });

  it("routes node add with typed option parsing", async () => {
    await runBin([
      "node",
      "add",
      "worker-a",
      "--url",
      "http://x",
      "--api-key",
      "key",
      "--max-concurrent",
      "4",
    ]);

    expect(commandMocks.runNodeConnect).toHaveBeenCalledWith("worker-a", {
      url: "http://x",
      apiKey: "key",
      maxConcurrent: 4,
    });
  });

  it("passes extracted --project into command handlers", async () => {
    await runBin(["task", "list", "--project", "alpha"]);
    await runBin(["settings", "show", "-P", "alpha"]);

    expect(commandMocks.runTaskList).toHaveBeenCalledWith("alpha");
    expect(commandMocks.runSettingsShow).toHaveBeenCalledWith("alpha");
  });

  it("routes mission create with multi-word description and project flag", async () => {
    await runBin(["mission", "create", "Test Mission", "Detailed", "mission", "description", "--project", "demo"]);

    expect(commandMocks.runMissionCreate).toHaveBeenCalledWith(
      "Test Mission",
      "Detailed mission description",
      "demo",
      undefined,
      [],
    );
  });

  it("routes mission create with repeated --goal flags", async () => {
    await runBin([
      "mission",
      "create",
      "Test Mission",
      "Detailed",
      "mission",
      "description",
      "--goal",
      "G-001",
      "--goal",
      "G-002",
      "--base-branch",
      "feature/mission",
    ]);

    expect(commandMocks.runMissionCreate).toHaveBeenCalledWith(
      "Test Mission",
      "Detailed mission description",
      undefined,
      "feature/mission",
      ["G-001", "G-002"],
    );
  });

  it("surfaces non-zero exit from mission create goal validation failures", async () => {
    commandMocks.runMissionCreate.mockImplementationOnce(() => {
      throw new Error("process.exit:1");
    });

    await expect(runBin(["mission", "create", "Test Mission", "--goal", "G-ARCHIVED"])).rejects.toThrow("process.exit:1");
  });

  it.each([
    { args: ["mission", "ls"], includeDrafts: true },
    { args: ["mission", "list", "--no-drafts"], includeDrafts: false },
  ])("routes mission list variants %#", async ({ args, includeDrafts }) => {
    await runBin(args);
    expect(commandMocks.runMissionList).toHaveBeenCalledWith(undefined, { includeDrafts });
  });

  it("routes mission show alias", async () => {
    await runBin(["mission", "info", "M-001"]);
    expect(commandMocks.runMissionShow).toHaveBeenCalledWith("M-001", undefined);
  });

  it("routes mission delete with force flag", async () => {
    await runBin(["mission", "delete", "M-001", "--force"]);
    expect(commandMocks.runMissionDelete).toHaveBeenCalledWith("M-001", true, undefined);
  });

  it("routes mission activate-slice", async () => {
    await runBin(["mission", "activate-slice", "SL-001"]);
    expect(commandMocks.runMissionActivateSlice).toHaveBeenCalledWith("SL-001", undefined);
  });

  it("routes mission goals", async () => {
    await runBin(["mission", "goals", "M-001"]);
    expect(commandMocks.runMissionGoals).toHaveBeenCalledWith("M-001", undefined);
  });

  it("routes mission link-goal", async () => {
    await runBin(["mission", "link-goal", "M-001", "G-001", "--project", "demo"]);
    expect(commandMocks.runMissionLinkGoal).toHaveBeenCalledWith("M-001", "G-001", "demo");
  });

  it("routes mission unlink-goal", async () => {
    await runBin(["mission", "unlink-goal", "M-001", "G-001"]);
    expect(commandMocks.runMissionUnlinkGoal).toHaveBeenCalledWith("M-001", "G-001", undefined);
  });

  it("routes goals list with default status", async () => {
    await runBin(["goals", "list"]);
    expect(commandMocks.runGoalsList).toHaveBeenCalledWith(undefined, { status: "active" });
  });

  it("routes goals ls with explicit status", async () => {
    await runBin(["goals", "ls", "--status", "all"]);
    expect(commandMocks.runGoalsList).toHaveBeenCalledWith(undefined, { status: "all" });
  });

  it("routes goals list with project and archived status", async () => {
    await runBin(["goals", "list", "--status", "archived", "--project", "demo"]);
    expect(commandMocks.runGoalsList).toHaveBeenCalledWith("demo", { status: "archived" });
  });

  it("routes goals create with multi-word description", async () => {
    await runBin(["goals", "create", "Title", "Long", "desc"]);
    expect(commandMocks.runGoalsCreate).toHaveBeenCalledWith("Title", "Long desc", undefined);
  });

  it("routes goals archive with project", async () => {
    await runBin(["goals", "archive", "G-001", "--project", "demo"]);
    expect(commandMocks.runGoalsArchive).toHaveBeenCalledWith("G-001", "demo");
  });

  it("exits on unknown goals subcommand", async () => {
    await expect(runBin(["goals", "bogus"])).rejects.toThrow("process.exit:1");
  });

  it("auto-launches onboarding for interactive commands when central DB is missing", async () => {
    await runBin(["task", "list"]);

    expect(commandMocks.runOnboard).toHaveBeenCalledTimes(1);
    expect(commandMocks.runTaskList).toHaveBeenCalledTimes(1);
  });

  it("does not auto-launch onboarding for non-TTY invocations", async () => {
    ttyState.isTTYAvailable = false;

    await runBin(["task", "list"]);

    expect(commandMocks.runOnboard).not.toHaveBeenCalled();
    expect(commandMocks.runTaskList).toHaveBeenCalledTimes(1);
  });

  it.each(["serve", "daemon"])("skips auto-launch for %s command", async (command) => {
    await runBin([command]);

    expect(commandMocks.runOnboard).not.toHaveBeenCalled();
  });

  it("does not auto-launch when central DB and project DB already exist", async () => {
    const projectDbPath = join(process.cwd(), ".fusion", "fusion.db");
    mkdirSync(join(process.cwd(), ".fusion"), { recursive: true });
    writeFileSync(onboardEnv.centralDbPath, "db");
    writeFileSync(projectDbPath, "project-db");

    await runBin(["task", "list"]);

    expect(existsSync(onboardEnv.centralDbPath)).toBe(true);
    expect(commandMocks.runOnboard).not.toHaveBeenCalled();
  });

  it("honors --skip-onboarding flag", async () => {
    await runBin(["task", "list", "--skip-onboarding"]);

    expect(commandMocks.runOnboard).not.toHaveBeenCalled();
    expect(commandMocks.runTaskList).toHaveBeenCalledTimes(1);
  });

  it("honors FUSION_SKIP_ONBOARDING env var", async () => {
    process.env.FUSION_SKIP_ONBOARDING = "1";

    await runBin(["task", "list"]);

    expect(commandMocks.runOnboard).not.toHaveBeenCalled();
  });

  it("passes --force to explicit onboard command and keeps marker semantics covered in onboard.test.ts", async () => {
    await runBin(["onboard", "--force"]);

    expect(commandMocks.runOnboard).toHaveBeenCalledWith({ force: true });
  });

  it("auto-launch decision keys on central-DB existence, not the completion marker (single-fire is covered in onboard.test.ts)", async () => {
    writeFileSync(onboardEnv.centralDbPath, "db");

    await runBin(["task", "list"]);

    // shouldAutoLaunchOnboarding does not consult the completion marker; runOnboard covers marker single-fire behavior.
    expect(commandMocks.runOnboard).not.toHaveBeenCalled();
    expect(commandMocks.runTaskList).toHaveBeenCalledTimes(1);
  });

  /*
  FNXC:CliDaemonRouting 2026-11-25-15:30 (RUFU-864):
  PRE-EXISTING stale fixture, repaired here because `bin.ts` is inside this card's declared scope and the
  package suite has to be green. The daemon router forwards two more fields than these assertions listed:
  `portIntent` - the provenance of the port choice (`source: "flag"` when `--port` was passed, `"default"`
  otherwise, with the probe/fallback policy the server will act on) - and `allowMultipleEngines`. Neither
  field appears in any diff of this card: `portIntent` was already on `main` at this branch's base while
  the fixture still listed seven keys, so both cases were red before RUFU-864 started. Restating the full
  forwarded object is the honest repair; the assertions stay exact.
  */
  it("routes untitled census flags to runTaskUntitled", async () => {
    await runBin(["task", "untitled", "--fix", "--json", "--all", "--project", "atlas-notes"]);

    expect(commandMocks.runTaskUntitled).toHaveBeenCalledWith({ json: true, fix: true, all: true }, "atlas-notes");
  });

  it("routes a bare untitled census as a query with every flag false", async () => {
    await runBin(["task", "untitled"]);

    expect(commandMocks.runTaskUntitled).toHaveBeenCalledWith({ json: false, fix: false, all: false }, undefined);
  });

  it("refuses an unknown flag on the untitled census instead of reading it as a value", async () => {
    await expect(runBin(["task", "untitled", "--fix-titled-only"])).rejects.toThrow("process.exit:1");

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('unknown flag "--fix-titled-only"'));
    expect(commandMocks.runTaskUntitled).not.toHaveBeenCalled();
  });

  it("refuses a positional argument on the untitled census", async () => {
    await expect(runBin(["task", "untitled", "FN-155"])).rejects.toThrow("process.exit:1");

    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('unexpected argument "FN-155"'));
    expect(commandMocks.runTaskUntitled).not.toHaveBeenCalled();
  });

  it("routes daemon command with all flags", async () => {
    const daemonToken = fixtureSecret("daemon-token");
    await runBin(["daemon", "--port", "5055", "--host", "127.0.0.1", "--token", daemonToken, "--paused", "--token-only"]);

    expect(commandMocks.runDaemon).toHaveBeenCalledWith({
      port: 5055,
      paused: true,
      interactive: false,
      host: "127.0.0.1",
      token: daemonToken,
      tokenOnly: true,
      rotateToken: false,
      noAutoRegister: false,
      allowMultipleEngines: false,
      project: undefined,
      portIntent: {
        requested: 5055,
        source: "flag",
        host: "127.0.0.1",
        fallbackAllowed: false,
        probeDeferred: false,
      },
    });
  });

  it("routes daemon command with defaults", async () => {
    await runBin(["daemon"]);

    expect(commandMocks.runDaemon).toHaveBeenCalledWith({
      port: 0,
      paused: false,
      interactive: false,
      host: undefined,
      token: undefined,
      tokenOnly: false,
      rotateToken: false,
      noAutoRegister: false,
      allowMultipleEngines: false,
      project: undefined,
      portIntent: {
        requested: 0,
        source: "default",
        host: "127.0.0.1",
        fallbackAllowed: true,
        probeDeferred: false,
      },
    });
  });

  it("rejects retired research commands through the top-level unknown-command path", async () => {
    await expect(runBin(["research", "create", "--query", "x"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Unknown command: research");
    expect(commandMocks).not.toHaveProperty("runResearchCreate");
    const output = logSpy.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(output).not.toContain("fn research");
  });

  it.each([
    {
      args: ["pr", "create", "FN-001", "--draft", "--no-ai", "--reviewer", "alice", "--reviewer", "bob"],
      expected: { draft: true, ai: false, reviewers: ["alice", "bob"] },
    },
    {
      args: ["pr", "create", "FN-001", "--draft"],
      expected: { draft: true, ai: true },
    },
  ])("routes PR creation variants %#", async ({ args, expected }) => {
    await runBin(args);
    expect(commandMocks.runPrCreate).toHaveBeenCalledWith(
      "FN-001",
      expect.objectContaining(expected),
      undefined,
    );
  });

  it("no longer dispatches the retired `fn task pr-create`", async () => {
    await expect(runBin(["task", "pr-create", "FN-001"])).rejects.toThrow("process.exit:1");
    expect(commandMocks.runPrCreate).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Unknown subcommand: task pr-create"));
  });

  /*
  FNXC:BypassReviewNotOnCLI 2026-12-20-02:19 (RUFU-1171, D1/D2):
  The audited bypass waiver is deliberately NOT a CLI subcommand. It is the one escape hatch that must
  stay off the shell surface an agent can reach: the in-process principal gate cannot cross a process
  boundary (a separate `fn` process resolves as operator), so registering it would let an agent shell
  stamp an arbitrary `bypassedBy`. The waiver stays reachable only through the operator-only
  `fn_task_bypass_review` pi-extension tool and the HTTP route.
  */
  it("never registers the audited bypass waiver as a task subcommand", async () => {
    await expect(runBin(["task", "bypass-review", "FN-001"])).rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Unknown subcommand: task bypass-review"));
  });

  it("errors on missing pr subcommand", async () => {
    await expect(runBin(["pr"]))
      .rejects.toThrow("process.exit:1");
    expect(errorSpy).toHaveBeenCalledWith("Unknown subcommand: pr ");
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Try: fn pr create <task-id>"));
  });

  it("routes pr automerge-cleanup flags", async () => {
    await runBin(["pr", "automerge-cleanup", "--apply", "--json", "--project", "ops"]);
    expect(commandMocks.runPrAutomergeCleanup).toHaveBeenCalledWith(
      { apply: true, json: true },
      "ops",
    );
  });

  /*
  FNXC:PrMergeability 2026-10-14-23:56:
  RUFU-468's monitor automation invokes this subcommand from a scheduled step, so the
  router — not an interactive human — is the caller that must be proven. The pin is the
  whole flag surface: `--repo`/`--prs` carry values while `--merge-tree`/`--json` are
  booleans, and a silently-dropped flag would make a scheduled sweep classify the wrong
  repository or the wrong PR set without any visible failure.
  */
  it("routes pr mergeability flags", async () => {
    await runBin(["pr", "mergeability", "--repo", "acme/widgets", "--prs", "3619,3628", "--merge-tree", "--json", "--project", "ops"]);
    expect(commandMocks.runPrMergeability).toHaveBeenCalledWith(
      { repo: "acme/widgets", prs: "3619,3628", mergeTree: true, json: true },
      "ops",
    );
  });

  it("routes pr mergeability with defaults when no flags are given", async () => {
    await runBin(["pr", "mergeability"]);
    expect(commandMocks.runPrMergeability).toHaveBeenCalledWith(
      { repo: undefined, prs: undefined, mergeTree: false, json: false },
      undefined,
    );
  });

  it("routes task delete with allow-resurrection flag", async () => {
    await runBin(["task", "delete", "FN-1", "--force", "--allow-resurrection"]);
    // FNXC:TaskDeletion 2026-12-10-22:00 (RUFU-866): the fifth argument carries the per-class
    // reference-clearing authorization; --force authorizes both classes, the explicit flags
    // authorize exactly their own.
    expect(commandMocks.runTaskDelete).toHaveBeenCalledWith("FN-1", true, true, undefined, {
      clearLineageReferences: false,
      clearDependencyReferences: false,
    });
  });

  it("routes task delete default allow-resurrection=false", async () => {
    await runBin(["task", "delete", "FN-1", "--force"]);
    expect(commandMocks.runTaskDelete).toHaveBeenCalledWith("FN-1", true, false, undefined, {
      clearLineageReferences: false,
      clearDependencyReferences: false,
    });
  });

  it("routes task delete with per-class reference-clearing flags", async () => {
    await runBin(["task", "delete", "FN-1", "--clear-lineage-references", "--clear-dependency-references"]);
    expect(commandMocks.runTaskDelete).toHaveBeenCalledWith("FN-1", false, false, undefined, {
      clearLineageReferences: true,
      clearDependencyReferences: true,
    });
  });

  it("routes task delete with only --clear-lineage-references", async () => {
    await runBin(["task", "delete", "FN-1", "--clear-lineage-references"]);
    expect(commandMocks.runTaskDelete).toHaveBeenCalledWith("FN-1", false, false, undefined, {
      clearLineageReferences: true,
      clearDependencyReferences: false,
    });
  });

  it("routes desktop flags to runDesktop", async () => {
    await runBin(["desktop", "--dev", "--paused", "--interactive"]);
    expect(commandMocks.runDesktop).toHaveBeenCalledWith({
      paused: true,
      dev: true,
      interactive: true,
      noAuth: false,
    });
  });

  it.each([
    {
      args: ["desktop", "--no-auth"],
      expected: { paused: false, dev: false, interactive: false, noAuth: true },
    },
    {
      args: ["desktop", "--no-auth", "--paused"],
      expected: { paused: true, dev: false, interactive: false, noAuth: true },
    },
    {
      args: ["desktop", "--dev", "--no-auth"],
      expected: { paused: false, dev: true, interactive: false, noAuth: true },
    },
  ])("routes desktop --no-auth variants %#", async ({ args, expected }) => {
    await runBin(args);
    expect(commandMocks.runDesktop).toHaveBeenCalledWith(expected);
  });

  /*
  FNXC:SchemaDriftRepair 2026-11-23-03:55 (RUFU-821):
  `fn db schema` is the discoverable repair path for a database newer than the installed build, and its
  routing is the half an operator actually reaches: the subcommand name and the `--json` switch. The usage
  refusal is asserted too because a missing subcommand is the most likely typo for a command nobody has
  typed before, and its exit code is what a script would read.
  */
  it("routes db schema to the read-only drift report", async () => {
    await runBin(["db", "schema"]);
    expect(commandMocks.runDbSchema).toHaveBeenCalledWith({ json: false });
  });

  it("routes db schema --json to machine output", async () => {
    await runBin(["db", "schema", "--json"]);
    expect(commandMocks.runDbSchema).toHaveBeenCalledWith({ json: true });
  });

  it("routes db neutralize-run-ids with confirmation and max rows", async () => {
    await runBin(["db", "neutralize-run-ids", "--yes", "--max-rows=500"]);
    expect(commandMocks.runDbNeutralizeRunIds).toHaveBeenCalledTimes(1);
    expect(commandMocks.runDbNeutralizeRunIds).toHaveBeenCalledWith(undefined, {
      yes: true,
      json: false,
      maxRows: "500",
    });
  });

  it("routes db neutralize-run-ids without confirmation", async () => {
    await runBin(["db", "neutralize-run-ids"]);
    expect(commandMocks.runDbNeutralizeRunIds).toHaveBeenCalledTimes(1);
    expect(commandMocks.runDbNeutralizeRunIds).toHaveBeenCalledWith(undefined, {
      yes: false,
      json: false,
      maxRows: undefined,
    });
  });

  it("prints db usage naming schema, and exits 1 for an unknown db subcommand", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(runBin(["db", "nope"])).rejects.toThrow("process.exit:1");
      const printed = errorSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(printed).toContain("fn db vacuum | migrate | schema");
      expect(printed).toContain("neutralize-run-ids");
      expect(printed).toContain("2 database ahead");
    } finally {
      errorSpy.mockRestore();
    }
  });

  /*
  FNXC:CliTests 2026-11-23-03:55 (RUFU-821):
  This suite had been 100% red for reasons unrelated to any change under test: `bin.ts` destructured
  `runTaskLockCensus`, `parseTaskReconcileArgs`, `runAgentShow` and `runAgentList` from modules this file
  mocks, and a missing name on a `vi.mock` substitute throws the moment `loadCommandHandlers` runs — so
  every routing case died before reaching a single assertion, and nothing noticed because a suite nobody
  runs cannot report its own silence. The invariant is structural and cheap to hold: every name `bin.ts`
  destructures from a mocked command module must be named by that mock.
  */
  it("names every command symbol bin.ts destructures, so routing coverage cannot go silently dark", async () => {
    const binSource = readFileSync(fileURLToPath(new URL("../bin.ts", import.meta.url)), "utf8");
    const specSource = readFileSync(fileURLToPath(new URL("./bin.test.ts", import.meta.url)), "utf8");
    const destructures = [
      ...binSource.matchAll(/const \{([^}]+)\} = await import\("\.\/commands\/([^"]+)\.js"\)/g),
    ];
    expect(destructures.length).toBeGreaterThan(10);
    const violations: string[] = [];
    for (const match of destructures) {
      const module = match[2];
      const names = match[1]
        .split(",")
        .map((raw) => raw.trim().split(":")[0].split(" as ")[0].trim())
        .filter(Boolean);
      const mockStart = specSource.indexOf(`vi.mock("../commands/${module}.js"`);
      // A module this file never mocks loads for real, so every name resolves by construction.
      if (mockStart === -1) continue;
      const mockBody = specSource.slice(mockStart, specSource.indexOf("}));", mockStart));
      for (const name of names) {
        if (!mockBody.includes(name)) violations.push(`${module}.js -> ${name}`);
      }
    }
    expect(violations).toEqual([]);
  });
/*
FNXC:HostDotenvBackendGuard 2026-12-07-21:03 (RUFU-795):
Dispatcher-level proof for the cwd `.env` loader quarantine: the measured RUFU-795 hijack ran the
BUILT binary in a host directory, but the policy itself lives in `loadLocalEnv`/`loadEnvFile` and
is only observable through this file's module-instantiation harness (every `runBin` re-evaluates
`bin.ts`, so the opt-in capture and the ignored-key record are per-run, like production). The
process-level sentence (real spawned CLI, refused URL, exit code + stderr content) lives in
`cli-exit-code.test.ts`; neither surface substitutes for the other.
*/
describe("cwd .env loader backend-key policy", () => {
  const BACKEND_KEY = "DATABASE_URL";
  const HOST_VALUE = "postgresql://hostowner:secret-value@127.0.0.1:1/hostdb";
  const originalCwd = process.cwd();
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [BACKEND_KEY, "DATABASE_MIGRATION_URL", "FUSION_DOTENV_BACKEND", "FUSION_TEST_DATABASE_URL"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    process.chdir(originalCwd);
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function makeCwd(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), "fn-bin-dotenv-"));
    for (const [name, contents] of Object.entries(files)) {
      writeFileSync(join(dir, name), contents);
    }
    process.chdir(dir);
    return dir;
  }

  it("quarantines DATABASE_URL from a host .env, announces it on stderr, and keeps other keys loading", async () => {
    const dir = makeCwd({
      ".env": [
        `DATABASE_URL=${HOST_VALUE}`,
        "FUSION_TEST_DATABASE_URL=postgresql://testlane:1@127.0.0.1:54331/testdb",
      ].join("\n"),
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await runBin(["task", "list"]);
      expect(process.env.DATABASE_URL).toBeUndefined();
      expect(process.env.FUSION_TEST_DATABASE_URL).toBe("postgresql://testlane:1@127.0.0.1:54331/testdb");
      const stderr = errorSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(stderr).toContain(join(dir, ".env"));
      expect(stderr).toContain(BACKEND_KEY);
      expect(stderr).toContain("FUSION_DOTENV_BACKEND=1");
      expect(stderr).not.toContain("hostowner");
      expect(stderr).not.toContain("secret-value");
      expect(stderr).not.toContain(HOST_VALUE);
    } finally {
      errorSpy.mockRestore();
    }
  }, 30000);

  it("quarantines the same key in .env.local and names that file", async () => {
    const dir = makeCwd({ ".env.local": `DATABASE_URL=${HOST_VALUE}\n` });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await runBin(["task", "list"]);
      expect(process.env.DATABASE_URL).toBeUndefined();
      const stderr = errorSpy.mock.calls.map((args) => args.join(" ")).join("\n");
      expect(stderr).toContain(join(dir, ".env.local"));
    } finally {
      errorSpy.mockRestore();
    }
  }, 30000);

  it("lets a shell-exported DATABASE_URL keep winning over the file", async () => {
    makeCwd({ ".env": `DATABASE_URL=${HOST_VALUE}\n` });
    process.env.DATABASE_URL = "postgresql://shellowner:1@127.0.0.1:54321/shelldb";
    await runBin(["task", "list"]);
    expect(process.env.DATABASE_URL).toBe("postgresql://shellowner:1@127.0.0.1:54321/shelldb");
  }, 30000);

  it("loads the key when FUSION_DOTENV_BACKEND was set in the shell before the loader ran", async () => {
    makeCwd({ ".env": `DATABASE_URL=${HOST_VALUE}\n` });
    process.env.FUSION_DOTENV_BACKEND = "1";
    await runBin(["task", "list"]);
    expect(process.env.DATABASE_URL).toBe(HOST_VALUE);
  }, 30000);

  it("never lets FUSION_DOTENV_BACKEND inside the .env authorize itself", async () => {
    makeCwd({
      ".env": `FUSION_DOTENV_BACKEND=1\nDATABASE_URL=${HOST_VALUE}\n`,
    });
    await runBin(["task", "list"]);
    expect(process.env.DATABASE_URL).toBeUndefined();
  }, 30000);
});

/*
FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
Dispatcher-level proofs for the fail-open text intake. Only three cases live here, because every branch belongs
to `task-text-intake.test.ts`; what only THIS file can prove is that a refusal stops before the handler, i.e.
before any comment, steering text, inbox row, or agent wake exists, and that an accepted body arrives byte for
byte. `commands/__tests__/task.test.ts` proves the payload reaches the store unchanged, so neither surface
substitutes for the other. Three details are asserted on purpose. The refusal names `--body-file`, because a
refusal printing a stale Usage line teaches the wrong remedy. The handler is never called on a refusal, because
reaching it would mean the text was already delivered and an agent already woken. And the delivered text equals
the file bytes UNTRIMMED, because that equality is the RUFU-259 guarantee - the payload below carries an
apostrophe, a backticked command and a newline, and nothing in it may be interpreted. Each case installs its own
console.error spy and restores it in a finally: this late in the file the describe-scoped spy is no longer
attached to console.error, so reading it would assert against an empty list.
*/
describe("fn task text commands refuse invalid argv before any write", () => {
  it("refuses an unknown flag on comment, says nothing was written, and never reaches the handler", async () => {
    const refusal: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      refusal.push(args.map(String).join(" "));
    });
    try {
      await expect(runBin(["task", "comment", "RUFU-677", "--body", "./notes.md"])).rejects.toThrow("process.exit:1");
      await expect(runBin(["task", "comment", "--author"])).rejects.toThrow("process.exit:1");
    } finally {
      spy.mockRestore();
    }

    const printed = refusal.join("\n");
    expect(printed).toContain("--body");
    expect(printed).toContain("Nothing was written.");
    expect(printed).toContain("--body-file");
    expect(commandMocks.runTaskComment).not.toHaveBeenCalled();
  });

  it("delivers a --body-file comment verbatim: apostrophes, backticks and newlines reach the handler as text", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fn-cli-body-"));
    const path = join(dir, "note.md");
    const payload = "It is done - run `pnpm test` and note the fix.\ndruhy riadok s diacritikou\n";
    writeFileSync(path, payload);
    const noise: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      noise.push(args.map(String).join(" "));
    });
    try {
      await runBin(["task", "comment", "FN-1", "--body-file", path]);
    } finally {
      spy.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }

    expect(commandMocks.runTaskComment).toHaveBeenCalledTimes(1);
    const [id, text, , , source] = commandMocks.runTaskComment.mock.calls[0];
    expect(id).toBe("FN-1");
    expect(text).toBe(payload);
    expect(source).toContain("--body-file");
    // Unrelated onboarding noise reaches console.error in this harness, so the assertion names what must be absent.
    expect(noise.filter((line) => line.includes("Nothing was written."))).toEqual([]);
  });

  it("refuses a misplaced flag on steer before the steering text exists", async () => {
    const refusal: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      refusal.push(args.map(String).join(" "));
    });
    try {
      await expect(runBin(["task", "steer", "FN-1", "--feedbaack", "typoed"])).rejects.toThrow("process.exit:1");
    } finally {
      spy.mockRestore();
    }

    const printed = refusal.join("\n");
    expect(printed).toContain("--feedbaack");
    expect(printed).toContain("Nothing was written.");
    expect(commandMocks.runTaskSteer).not.toHaveBeenCalled();
  });

  /*
  FNXC:CommentAuthor 2026-12-16-01:38 (RUFU-920):
  The steer dispatch now forwards the RAW intake author as the new TRAILING argument (runTaskSteer's 4th
  parameter is RUFU-780's bodySource). The intake parser owns excluding the flag and its value from the
  message; this case pins that the dispatch forwards the author and the message stays clean.
  */
  it("forwards the steer --author value as the trailing argument and keeps it out of the message", async () => {
    await runBin(["task", "steer", "FN-1", "--author", "agent-x", "focus here"]);

    expect(commandMocks.runTaskSteer).toHaveBeenCalledTimes(1);
    const call = commandMocks.runTaskSteer.mock.calls[0];
    expect(call[0]).toBe("FN-1");
    expect(call[1]).toBe("focus here");
    // The 4th parameter is bodySource; the author is the 5th and trailing.
    expect(call[4]).toBe("agent-x");
    expect(String(call[1])).not.toContain("--author");
    expect(String(call[1])).not.toContain("agent-x");
  });

  /*
  FNXC:CliOperatorIdentity 2026-12-17-19:20 (RUFU-1105):
  The dispatcher forwards the RAW intake author and nothing else - the resolver in runTaskComment owns
  the default. These cases pin the forwarded value at the dispatcher boundary even with the ambient
  USER set to an OS username: a comment with no --author forwards undefined (the resolver resolves the
  canonical operator identity), and an explicit --author forwards verbatim. Asserting the forwarded
  value (not a username) is the point: the old dispatcher-level $USER read is gone and must not return.
  */
  describe("fn task comment/steer author forwarding (RUFU-1105)", () => {
    const savedUser = process.env.USER;
    const savedLogname = process.env.LOGNAME;

    beforeEach(() => {
      process.env.USER = "schindler";
      process.env.LOGNAME = "schindler";
    });

    afterEach(() => {
      if (savedUser === undefined) delete process.env.USER;
      else process.env.USER = savedUser;
      if (savedLogname === undefined) delete process.env.LOGNAME;
      else process.env.LOGNAME = savedLogname;
    });

    it("forwards undefined as the author when no --author is given, even with USER set", async () => {
      await runBin(["task", "comment", "FN-1", "operator correction"]);

      expect(commandMocks.runTaskComment).toHaveBeenCalledTimes(1);
      const call = commandMocks.runTaskComment.mock.calls[0];
      expect(call[0]).toBe("FN-1");
      expect(call[1]).toBe("operator correction");
      // The 3rd parameter is the RAW intake author; the resolver (not the dispatcher) owns the default.
      expect(call[2]).toBeUndefined();
      // Never an OS username: that default was the defect this card removes.
      expect(call[2]).not.toBe("schindler");
    });

    it("forwards an explicit --author verbatim, including agent and attribution values", async () => {
      await runBin(["task", "comment", "FN-1", "note", "--author", "alex"]);
      expect(commandMocks.runTaskComment.mock.calls[0][2]).toBe("alex");

      await runBin(["task", "comment", "FN-1", "note", "--author", "agent"]);
      expect(commandMocks.runTaskComment.mock.calls[1][2]).toBe("agent");
    });

    it("steer forwards the same raw-author intake shape", async () => {
      await runBin(["task", "steer", "FN-1", "steer text"]);
      expect(commandMocks.runTaskSteer.mock.calls[0][4]).toBeUndefined();

      await runBin(["task", "steer", "FN-1", "steer text", "--author", "alex"]);
      expect(commandMocks.runTaskSteer.mock.calls[1][4]).toBe("alex");
    });
  });

  /*
  FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
  One case for the log/rename pair, which is the whole dispatcher-level budget this card allows itself.
  `log` had the same fail-open slice as comment and steer, so a misspelt switch became the log entry; `rename`
  deliberately offers no body source, so its refusal must name the commands that DO take one - that hint is the
  remedy, without it the operator is left guessing which command they meant. The third block is the RUFU-613
  non-regression: a value beginning with a hash is a title for a card that has no name, not argv, and strict
  argv must keep handing it to the handler that refuses markdown headings. The over-limit suffix assertion lives
  in task-steer.test.ts; `rename` has no body source to name, so its own bound stays described by
  describeTaskTitleRejection alone and is not duplicated here.
  */
  it("guards log and rename: a misplaced switch never becomes the entry, the title, or a silent no-op", async () => {
    const refusal: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      refusal.push(args.map(String).join(" "));
    });
    try {
      await expect(runBin(["task", "log", "FN-1", "--messge", "typoed"])).rejects.toThrow("process.exit:1");
      await expect(runBin(["task", "rename", "FN-1", "--body-file", "notes/title.md"])).rejects.toThrow("process.exit:1");
      await runBin(["task", "rename", "FN-1", "## Fix lockfile drift in plugin workspaces"]);
    } finally {
      spy.mockRestore();
    }

    const printed = refusal.join("\n");
    expect(printed).toContain("--messge");
    expect(printed).toContain("Nothing was written.");
    expect(printed).toContain("fn task comment");
    expect(commandMocks.runTaskLog).not.toHaveBeenCalled();
    expect(commandMocks.runTaskRename).toHaveBeenCalledTimes(1);
    expect(commandMocks.runTaskRename.mock.calls[0][1]).toBe("## Fix lockfile drift in plugin workspaces");
  });

  /*
  FNXC:CliTextIntake 2026-12-05-01:30 (RUFU-780):
  `create`, `plan` and `refine` are the three commands that MINT a card, so a swallowed switch there does not
  just lose a comment - it authors a permanent artifact out of the typo. RUFU-864 made the first two strict;
  `refine` kept the `args.indexOf` shape until this card. The accepted half matters equally: `--body-file` is
  how a multi-line description reaches `create` at all, and those bytes must arrive unmodified.
  */
  it("refuses a bad switch on all three card-minting commands and mints nothing", async () => {
    const refusal: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      refusal.push(args.map(String).join(" "));
    });
    try {
      await expect(runBin(["task", "create", "--descriptio", "typoed"])).rejects.toThrow("process.exit:1");
      await expect(runBin(["task", "plan", "--base-branch"])).rejects.toThrow("process.exit:1");
      await expect(runBin(["task", "refine", "FN-1", "--feedbaack", "typoed"])).rejects.toThrow("process.exit:1");
    } finally {
      spy.mockRestore();
    }

    const printed = refusal.join("\n");
    expect(printed).toContain("--descriptio");
    expect(printed).toContain("Nothing was written.");
    expect(commandMocks.runTaskCreate).not.toHaveBeenCalled();
    expect(commandMocks.runTaskPlan).not.toHaveBeenCalled();
    expect(commandMocks.runTaskRefine).not.toHaveBeenCalled();
  });

  it("hands a --body-file payload to create verbatim and keeps refine accepting --feedback", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fn-cli-body-create-"));
    const path = join(dir, "desc.md");
    const payload = "Prva veta popisu.\n\nDruha veta s `backtickom` a diacritikou.\n";
    writeFileSync(path, payload, "utf8");
    try {
      await runBin(["task", "create", "--body-file", path]);
      await runBin(["task", "refine", "FN-9", "--feedback", "Split the migration step"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    expect(commandMocks.runTaskCreate).toHaveBeenCalledTimes(1);
    expect(commandMocks.runTaskCreate.mock.calls[0][0]).toBe(payload);
    expect(commandMocks.runTaskRefine).toHaveBeenCalledTimes(1);
    expect(commandMocks.runTaskRefine.mock.calls[0][1]).toBe("Split the migration step");
  });
});
});

/*
FNXC:PartitionRekeyCauseWalk 2026-12-18-10:55 (RUFU-1208):
The CLI exit classifier must see a partition-reconciliation refusal through `cause`, because
`startup-factory.ts` throws a GENERIC Error whose message is the composed refusal sentence and
whose `cause` carries the real `ProjectPartitionRekeyError`. A top-level-only `instanceof` check
answered retryable (1) for a refusal the operator must never retry. These cases pin the bounded
walk and, through the REAL refusal composer and error class imported from core source (bypassing
this file's `@fusion/core` mock, the pattern backend-env-policy already uses), prove the
classifier and the refusal shape agree — the same shape both startup-factory throw sites build.
*/
describe("isPartitionRekeyRefusal cause walk (RUFU-1208)", () => {
  /*
  FNXC:PartitionRekeyCauseWalk 2026-12-18-11:20 (RUFU-1208):
  The skip-main env flag is scoped to THIS describe's execution via beforeAll/afterAll, never a
  collection-time statement: a collection-time write would still be in force while the file's
  earlier routing tests run, and those tests REQUIRE main() to execute (their runBin calls
  reject through the mocked process.exit). Setting it at collection time resolved their promises
  with undefined and failed 100 routing cases — the exact shape this comment now forbids.
  */
  const previousSkipMain = { value: process.env.FUSION_CLI_SKIP_MAIN };

  beforeAll(() => {
    process.env.FUSION_CLI_SKIP_MAIN = "1";
  });

  afterAll(() => {
    if (previousSkipMain.value === undefined) delete process.env.FUSION_CLI_SKIP_MAIN;
    else process.env.FUSION_CLI_SKIP_MAIN = previousSkipMain.value;
  });

  async function loadClassifier() {
    vi.resetModules();
    const binModule = await import("../bin.ts");
    const stamping = await import("../../../core/src/postgres/migration-stamping.js");
    return { isPartitionRekeyRefusal: binModule.isPartitionRekeyRefusal, stamping };
  }

  function makeRekey(stamping: { ProjectPartitionRekeyError: new (reason: never, ownership: never, details: string) => Error }) {
    return new stamping.ProjectPartitionRekeyError(
      "unknown" as never,
      {
        fallbackProjectId: "local-fixture",
        registeredProjectId: "proj-fixture",
        fallbackOwnedRows: true,
        registeredOwnedRows: false,
        ownershipByRelation: {},
      } as never,
      "fixture details",
    );
  }

  it("sees a direct rekey error and the generic refusal wrapper startup-factory throws", async () => {
    const { isPartitionRekeyRefusal, stamping } = await loadClassifier();
    const rekey = makeRekey(stamping);
    expect(isPartitionRekeyRefusal(rekey, stamping.ProjectPartitionRekeyError)).toBe(true);

    /* The exact shape BOTH startup-factory throw sites build: a generic Error with the composed
       refusal sentence and the real rekey error as `cause`. */
    const wrapped = new Error(
      stamping.describePartitionReconciliationRefusal({
        rootDir: "/fixture/root",
        fallbackProjectId: "local-fixture",
        registeredProjectId: "proj-fixture",
        decision: { target: "refuse", causeKind: "unknown", fallbackRows: "held" },
      }),
      { cause: rekey },
    );
    expect(wrapped.message).toContain("refusing project");
    expect(isPartitionRekeyRefusal(wrapped, stamping.ProjectPartitionRekeyError)).toBe(true);
  });

  it("walks causes up to the depth-5 bound and never past it", async () => {
    const { isPartitionRekeyRefusal, stamping } = await loadClassifier();
    const rekey = makeRekey(stamping);

    /* depth 1 wrapper -> true */
    expect(isPartitionRekeyRefusal(new Error("w1", { cause: rekey }), stamping.ProjectPartitionRekeyError)).toBe(true);

    /* depth 5 wrappers -> the rekey sits at depth 6 from the top: outside the bound -> false */
    let deep: Error = rekey;
    for (let i = 0; i < 5; i++) deep = new Error(`deep-${i}`, { cause: deep });
    expect(isPartitionRekeyRefusal(deep, stamping.ProjectPartitionRekeyError)).toBe(false);

    /* depth 4 wrappers -> the rekey sits at depth 5: inside the bound -> true */
    let inside: Error = rekey;
    for (let i = 0; i < 4; i++) inside = new Error(`inside-${i}`, { cause: inside });
    expect(isPartitionRekeyRefusal(inside, stamping.ProjectPartitionRekeyError)).toBe(true);
  });

  it("terminates on a cyclic cause chain and refuses unrelated errors", async () => {
    const { isPartitionRekeyRefusal, stamping } = await loadClassifier();
    const cycleA: Error = new Error("cycle-a");
    const cycleB: Error = new Error("cycle-b", { cause: cycleA });
    (cycleA as { cause?: unknown }).cause = cycleB;
    expect(isPartitionRekeyRefusal(cycleA, stamping.ProjectPartitionRekeyError)).toBe(false);

    expect(isPartitionRekeyRefusal(new Error("unrelated"), stamping.ProjectPartitionRekeyError)).toBe(false);
    expect(isPartitionRekeyRefusal(new Error("unrelated", { cause: "string cause" }), stamping.ProjectPartitionRekeyError)).toBe(false);
    /* A non-class argument never matches, whatever the error chain holds. */
    expect(isPartitionRekeyRefusal(new Error("x"), undefined)).toBe(false);
  });
});
