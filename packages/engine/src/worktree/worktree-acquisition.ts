import { proveTaskWorktreeRebind } from "./prove-task-worktree-rebind.js";
import { existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { exec } from "node:child_process";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { acquireWorktreePathReservation, assertWorkspaceRepoRelPath, canonicalizeWorktreePath, classifyTaskBranchOrigin, classifyWorkspaceMemberWorktreePath, isLegacyWorkspaceWorktreeLayout, isTaskExternallyBlocked, isWorkspaceTask, resolveEngineIncarnationId, resolveEngineNodeId, resolveWorkspaceRepoWorktreePath, resolveWorkspaceTaskWorktreeDir, workspaceWorktreeGroupSegment, WORKSPACE_GROUP_MARKER_FILENAME, type RunMutationContext, type Settings, type Task, type TaskStore, type SecretsStore, type WorkspaceConfig, type WorkspaceLeaseHandle, type WorkspaceWorktreeContext } from "@fusion/core";
import { resolveTaskWorkingBranchWithOrigin } from "./worktree-names.js";
import { findWorktreeHoldingBranch, resolveWorkspaceRootMembership } from "./workspace-root-member.js";
import {
  assessGitlinkDrift,
  classifyWorkspaceMemberIdentity,
  memberSyncLaneIsProven,
  parkWorkspaceMemberBlock,
  resolveMemberReleaseTargets,
  resolveWorkspaceMemberIdentity,
  syncMemberToRecordedGitlink,
  type WorkspaceMemberBlockCode,
  type WorkspaceMemberIdentity,
} from "./workspace-member-identity.js";
import { resolveTaskWorktreePathForBackend, resolveWorktreesDir, WORKTREE_RECOVERY_DIRNAME } from "./worktree-paths.js";
import { describeTargetRepositoryRefusalWithCode, resolveProvisioningRepositoryRoot, TargetRepositoryUnavailableError } from "./worktree-repository.js";
import { hydrateWorktreeDb } from "./worktree-db-hydrate.js";
import { formatError } from "../logger.js";
import { classifyBootstrapMisbinding, extractAttributedTaskId, reanchorBranchToBase, TASK_ID_TOKEN_SOURCE } from "../execution/branch-conflicts.js";
import {
  canonicalizePath,
  classifyTaskWorktree,
  getRegisteredWorktreeBranches,
  probeWorktreeRemovalContent,
  pruneWorktreeAdminEntries,
  type DefensiveRemovalContentProbe,
  isInsideWorktreesDir,
  isRepoRootPath,
  removeWorktree,
  RemovalReason,
} from "./worktree-pool.js";
import { pinnedWorktreePathForTask } from "./worktree-pinning.js";
/*
 * FNXC:WorktreePointerState 2026-11-19-08:30 (RUFU-1054):
 * The shared pointer-state module is imported rather than re-implemented here so acquisition and the
 * self-healing sweep cannot hold two opinions of "stale": one definition of the three states, one bounded
 * registry read, one refusal vocabulary.
 */
import {
  classifyTaskWorktreeState,
  createWorktreePointerFactsCollector,
  type WorktreeRegistryRead,
} from "./worktree-pointer-state.js";
import { isMissingWorktreeSessionStartFailure, MERGE_ACTIVE_MISSING_WORKTREE_STATUSES } from "../healing/restart-recovery-coordinator.js";
import { isAcquisitionExhaustionError } from "./acquisition-conflict-revalidation.js";
import {
  NativeWorktreeBackend,
  WorktrunkOperationError,
  persistWorktreeBackendKind,
  readPersistedWorktreeBackendKind,
  resolveWorktreeBackend,
  type WorktreeBackend,
} from "./worktree-backend.js";
import {
  WorktrunkBinaryUnavailableError,
  WorktrunkInstallDeniedError,
  WorktrunkInstallFailedError,
} from "./worktrunk-installer.js";
import {
  handleWorktrunkOperationFailure,
  type WorktreeOperationResult,
  type WorktrunkOpName,
} from "./worktrunk-failure-handler.js";
import { resolveWorkspaceReviewRemediationRepository } from "../executor/workspace-review-remediation.js";
import { generateSyntheticRunId, type RunAuditor } from "../util/run-audit.js";
import { emitBoundedRunAudit } from "../util/emit-bounded-run-audit.js";
import { reconcileSecretsEnvFingerprint, writeSecretsEnvFile } from "./secrets-env-writer.js";
import { removeDesktopBuildArtifacts } from "./worktree-desktop-artifacts.js";
import { installTaskWorktreeIdentityGuard } from "./worktree-hooks.js";
// FNXC:CommitOwnership 2026-11-19-17:38 (RUFU-394): ask the store for its project id through the
// defensive leaf accessor, never `store.getProjectId()` directly. Acquisition runs against
// duck-typed store shapes (test doubles, partial picks) whose missing method would throw and take
// down a worktree acquisition that was only trying to label its commits; unknown identity means
// "omit the trailer", not "fail the checkout".
import { resolveProjectNamespace } from "../merge/commit-trailer-evidence.js";
import { copyConfiguredWorktreeFiles, type WorktreeCopyFileResult } from "./worktree-copy-files.js";
import { resolveCapturedBaseCommitSha } from "../execution/base-commit-capture.js";
import { resolveIntegrationBranch } from "../merge/integration-branch.js";
import {
  recordWorkspaceBaseBranchDecision,
  recordTaskBaseResolution,
  resolveWorkspaceRepoBaseBranch,
} from "./workspace-base-branch.js";
import {
  isTaskBranchBaseDivergedError,
  resolveTaskBranchBase,
  TaskBranchBaseDivergedError,
  type TaskBranchBaseResolution,
} from "./task-base-resolution.js";
import { acquireActiveSessionPath, activeSessionRegistry, executingTaskLock, type ActiveSessionRegistry } from "../agents/active-session-registry.js";
import { refreshReusedWorktreeBase, type WorktreeBaseRefreshResult } from "../worktree-base-refresh.js";
import { refreshWorkspaceRepoWorktreeBases } from "./workspace-base-refresh.js";
import { normalizeWorkspaceTaskRouting } from "../executor/workspace-config-resolver.js";
import { synchronizeOverlapWaitBeforeExecution } from "../executor/overlap-resume-gate.js";
import { readOverlapResumeContextDelivery, type OverlapResumeContextDelivery } from "../execution/overlap-resume-context.js";
import {
  ensureWorktreeDependencies,
  type DependencyCommandRunner,
  type DependencyCommandResult,
} from "./worktree-dependency-install.js";
import { getConfiguredWorktreeInitCommand } from "./dependency-bootstrap-inference.js";

const execAsync = promisify(exec);
/** The FN-7802 lanes: a merge-active card whose worktree vanished mid-merge is that sweep's candidate, not this repair's. */
const ACQUISITION_MERGE_ACTIVE_STATUSES = new Set<string>(MERGE_ACTIVE_MISSING_WORKTREE_STATUSES);
const PRESERVED_ORPHAN_RETENTION_COUNT = 10;
const PRESERVED_ORPHAN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Worktree acquisition contract:
 * - `runInitCommand=true` runs the dependency bootstrap for fresh and reusable task worktrees.
 * - Heartbeat task runs pass `runInitCommand=false` and never install dependencies.
 * - That rule is arm-independent: the workspace seam threads the caller's flag down to every
 *   per-repository leg, so a heartbeat workspace wake installs nothing either (RUFU-805).
 * - Native worktrees are task-id-pinned; Worktrunk owns its own directory layout.
 */
export interface AcquireTaskWorktreeOptions {
  task: Task;
  rootDir: string;
  store: TaskStore;
  settings: Partial<Settings>;
  logger?: { log: (m: string) => void; warn: (m: string) => void; debug?: (m: string) => void; error?: (m: string) => void };
  audit?: Pick<RunAuditor, "git" | "filesystem">;
  runContext?: RunMutationContext;
  runInitCommand?: boolean;
  secretsStore?: Pick<SecretsStore, "listEnvExportable">;
  createWorktree?: (
    branch: string,
    path: string,
    taskId: string,
    startPoint?: string,
    allowSiblingBranchRename?: boolean,
  ) => Promise<{ path: string; branch: string }>;
  /** Actual backend used by an injected creator when it differs from the configured backend. */
  createWorktreeBackendKind?: WorktreeBackend["kind"];
  runConfiguredCommand?: DependencyCommandRunner;
  /** Test seam for the durable multi-ecosystem dependency bootstrap. */
  ensureDependencyReadiness?: typeof ensureWorktreeDependencies;
  taskEnv?: NodeJS.ProcessEnv;
  backend?: WorktreeBackend;
  /** Test seam for filesystem-device recovery behavior. */
  renameWorktreeDirectory?: typeof rename;
  /** Execution callers opt in; planning, review, and merge reuse remain unchanged. */
  refreshStaleBase?: boolean;
  /*
   * FNXC:Workspace 2026-08-15-04:28:
   * Workspace sub-repo acquisition must never persist its per-repo path or branch in the task's
   * singular worktree columns. Only that caller opts in; all single-repo callers retain the
   * existing persistence contract.
   */
  /** Suppress singular `worktree` and `branch` persistence for workspace sub-repo acquisition. */
  suppressSingularWorktreePersist?: boolean;
  /** Workspace-only layout context; native git operations still use rootDir (the sub-repository). */
  workspaceContext?: WorkspaceWorktreeContext;
  /** A workspace task directory names the exact child destination and bypasses pinned-name derivation. */
  forceWorktreePath?: boolean;
  /*
   * FNXC:WorktreePointerState 2026-11-19-08:30 (RUFU-1054):
   * Test seam for the registry read the pointer repair needs, mirroring the identical seam on
   * `SelfHealingManager`. It exists so a test can state whether git ANSWERED (`ok` with entries) or
   * REFUSED (`unreadable`); production leaves it unset and gets `readWorktreeRegistrations`. Passing an
   * unreadable read must make the acquisition repair nothing — that is the assertion this seam buys.
   */
  readWorktreeRegistry?: (rootDir: string) => Promise<WorktreeRegistryRead>;
}

export interface AcquireTaskWorktreeResult {
  worktreePath: string;
  branch: string;
  source: "existing" | "fresh";
  hydrated: boolean;
  isResume: boolean;
  reclaimed?: {
    existingTipSha?: string;
    strandedCommitCount?: number;
  };
  baseRefresh?: WorktreeBaseRefreshResult;
  /** Durable context from a released overlap wait; prompt builders deliver it without consuming the episode. */
  overlapResumeContext?: string;
  /** Exact ready generations represented by overlapResumeContext, used for post-transport acknowledgement. */
  overlapResumeDelivery?: OverlapResumeContextDelivery;
}

/** A typed refresh refusal: callers must park before creating a coding session. */
export class WorkspaceWorktreeGroupConflictError extends Error {
  constructor(
    public readonly workspaceRootDir: string,
    public readonly existingWorkspaceRootDir: string,
    public readonly groupDir: string,
  ) {
    super(`Workspace worktree group conflict: ${workspaceRootDir} and ${existingWorkspaceRootDir} resolve to ${groupDir}. Configure a distinct worktreesDir for one of these projects, or rename one workspace directory.`);
    this.name = "WorkspaceWorktreeGroupConflictError";
  }
}

export class WorktreeBaseRefreshError extends Error {
  constructor(public readonly refresh: WorktreeBaseRefreshResult) {
    super(`Worktree base refresh blocked execution: ${refresh.kind}`);
    this.name = "WorktreeBaseRefreshError";
  }
}

type InitCommandResult = Awaited<ReturnType<NonNullable<AcquireTaskWorktreeOptions["runConfiguredCommand"]>>>;

export class RepoRootWorktreeError extends Error {
  constructor(public readonly taskId: string, public readonly rootDir: string, public readonly worktreePath: string, public readonly source: string) {
    super(`Refusing to return repo root as task worktree for ${taskId}: ${worktreePath} (${source}) canonicalizes to ${rootDir}`);
    this.name = "RepoRootWorktreeError";
  }
}

const INIT_OUTCOME_MAX_CHARS = 2_000;

async function ensureContainedDirectory(parentCanonicalPath: string, name: string): Promise<string> {
  const candidate = join(parentCanonicalPath, name);
  try {
    await mkdir(candidate);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const canonicalCandidate = await realpath(candidate);
  const candidateRelative = relative(parentCanonicalPath, canonicalCandidate);
  if (candidateRelative === "" || candidateRelative.startsWith("..") || isAbsolute(candidateRelative)) {
    throw new Error(`Refusing to use recovery directory outside ${parentCanonicalPath}: ${canonicalCandidate}`);
  }
  if (!(await stat(canonicalCandidate)).isDirectory()) {
    throw new Error(`Refusing to use non-directory recovery path: ${canonicalCandidate}`);
  }
  return canonicalCandidate;
}

interface PreservedOrphanCandidate {
  path: string;
  canonicalPath: string;
  mtimeMs: number;
}

async function inspectPreservedOrphanCandidate(
  canonicalRecoveryRoot: string,
  name: string,
): Promise<PreservedOrphanCandidate | null> {
  if (!PRESERVED_ORPHAN_NAME_PATTERN.test(name)) return null;
  const path = join(canonicalRecoveryRoot, name);
  try {
    const pathStat = await lstat(path);
    if (!pathStat.isDirectory() || pathStat.isSymbolicLink()) return null;
    const canonicalPath = await realpath(path);
    const candidateRelative = relative(canonicalRecoveryRoot, canonicalPath);
    if (candidateRelative !== name || candidateRelative.includes("/") || candidateRelative.includes("\\") || isAbsolute(candidateRelative)) {
      return null;
    }
    return { path, canonicalPath, mtimeMs: pathStat.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * FNXC:TaskPinnedWorktrees 2026-08-10-01:12:
 * Each actual orphan-recovery root retains its newest ten generated task-id-plus-UUID directories. Pruning is fail-soft and removes only direct canonical non-symlink directories after an immediate active-session check; unknown, unstatable, or active entries are preserved.
 */
async function prunePreservedOrphanDirectories(
  canonicalRecoveryRoot: string,
  logger?: { warn: (message: string) => void },
): Promise<void> {
  try {
    const entries = await readdir(canonicalRecoveryRoot, { withFileTypes: true });
    const candidates = (await Promise.all(entries.map((entry) =>
      inspectPreservedOrphanCandidate(canonicalRecoveryRoot, entry.name))))
      .filter((candidate): candidate is PreservedOrphanCandidate => candidate !== null)
      .sort((left, right) => right.mtimeMs - left.mtimeMs || right.path.localeCompare(left.path));

    for (const candidate of candidates.slice(PRESERVED_ORPHAN_RETENTION_COUNT)) {
      try {
        const current = await inspectPreservedOrphanCandidate(canonicalRecoveryRoot, candidate.path.slice(canonicalRecoveryRoot.length + 1));
        if (!current || current.canonicalPath !== candidate.canonicalPath) continue;
        if (activeSessionRegistry.isPathActive(current.path) || activeSessionRegistry.isPathActive(current.canonicalPath)) continue;
        await rm(current.path, { recursive: true, force: true });
      } catch (error) {
        logger?.warn(`Failed to prune preserved orphan directory ${candidate.path}: ${formatError(error).message}`);
      }
    }
  } catch (error) {
    logger?.warn(`Failed to inspect preserved orphan retention root ${canonicalRecoveryRoot}: ${formatError(error).message}`);
  }
}

function configuredCommandErrorMessage(result: { spawnError?: string | Error; timedOut?: boolean; exitCode?: number | null }): string {
  if (result.spawnError) return `Failed to start command: ${result.spawnError}`;
  if (result.timedOut) return "Command timed out";
  return `Command exited with code ${result.exitCode ?? "unknown"}`;
}

function truncateInitCommandOutput(output: string): string {
  if (output.length <= INIT_OUTCOME_MAX_CHARS) return output;
  return `... output truncated to last ${INIT_OUTCOME_MAX_CHARS} chars ...\n${output.slice(-INIT_OUTCOME_MAX_CHARS)}`;
}

function formatInitFailureOutcome(initResult: InitCommandResult | undefined, err: unknown): string {
  const stderr = initResult?.stderr?.trim();
  if (stderr) return truncateInitCommandOutput(stderr);

  const stdout = initResult?.stdout?.trim();
  if (stdout) return truncateInitCommandOutput(stdout);

  if (initResult?.spawnError) {
    return typeof initResult.spawnError === "string" ? initResult.spawnError : initResult.spawnError.message;
  }

  const parts: string[] = [];
  if (initResult?.timedOut) parts.push("Command timed out");
  if (initResult?.exitCode !== undefined && initResult.exitCode !== null) parts.push(`exit code: ${initResult.exitCode}`);
  if (initResult?.signal) parts.push(`signal: ${initResult.signal}`);
  if (parts.length > 0) return parts.join("; ");

  if (err instanceof Error && err.message.trim().length > 0) return err.message;

  const fallback = String(err).trim();
  return fallback.length > 0 ? fallback : "Command failed";
}

/*
FNXC:TaskIdAttribution 2026-10-18-13:53 (RUFU-352):
A task's own branch is `fusion/<taskId>`, so the start-point gate has to recognize the same id grammar
the rest of attribution uses. It previously tested `/^fusion\/fn-\d+$/i`, which meant a lane branched off
`fusion/rufu-274` or `fusion/sane-452` returned before ever probing the tip: no `logger.warn`, no
`store.logEntry`, and a misbound start point stayed invisible until a much later contamination refusal.
Composing the shared token keeps ONE grammar; the anchors are what stop it over-matching — `fusion/` plus
the complete token to end-of-string is one id and nothing else, so real non-task branch shapes
(`fusion/fn-252-0-code-review`, `fusion/step-3-build`, `fusion/revert-fn-123`) stay silent as before.

This widens OBSERVABILITY only. The `store.logEntry` call shape below is pinned byte-for-byte by
`fixtures/merge-orphan-durable-write-inventory.json`, and the sibling `isForeignTaskPinnedBranch` test —
which drives destructive reclaim — is deliberately left FN-only.
*/
const taskStartPointBranchPattern = new RegExp(`^fusion/${TASK_ID_TOKEN_SOURCE}$`, "i");

async function maybeWarnForeignTaskStartPoint(
  input: {
    baseBranch: string | null;
    rootDir: string;
    worktreePath: string;
    taskId: string;
    logger?: { warn: (m: string) => void };
    store: TaskStore;
    runContext?: RunMutationContext;
  },
): Promise<void> {
  const { baseBranch, rootDir, worktreePath, taskId, logger, store, runContext } = input;
  if (!baseBranch || !taskStartPointBranchPattern.test(baseBranch)) return;

  try {
    const tipSha = (await execAsync(`git rev-parse --verify ${JSON.stringify(`${baseBranch}^{commit}`)}`, { cwd: rootDir, encoding: "utf-8" })).stdout.trim();
    const details = (await execAsync(`git log -1 --format=%s%x1f%b ${JSON.stringify(tipSha)}`, { cwd: worktreePath, encoding: "utf-8" })).stdout.trim();
    const [subject = "", body = ""] = details.split("\u001f");
    // Trailer wins over subject and normalizes case; see `extractAttributedTaskId` for the grammar.
    const attributedTaskId = extractAttributedTaskId(subject, body);
    if (!attributedTaskId || attributedTaskId === taskId.toUpperCase()) return;

    const warning = `worktree acquired with foreign-task start point: ${baseBranch} (resolved tip ${tipSha.slice(0, 12)}) — bootstrap-misbinding recovery may engage on contamination check`;
    logger?.warn(`${taskId}: ${warning}`);
    await store.logEntry(taskId, warning, undefined, runContext);
  } catch {
    // best-effort observability only
  }
}

/*
FNXC:TaskPinnedWorktrees 2026-07-16-00:00:
Warm-reuse of a task-pinned worktree requires the on-disk directory to be checked out on the task's own
branch. Read the registered branch before choosing between ownership-proven renamed-branch adoption and
foreign-checkout reclamation, so pinned mode never hands a task another task's checkout.
*/
async function pinnedWorktreeBranchAtPath(rootDir: string, worktreePath: string): Promise<string | undefined> {
  const canonical = canonicalizePath(worktreePath);
  const entries = await getRegisteredWorktreeBranches(rootDir);
  /*
   * FNXC:TaskPinnedWorktrees 2026-07-16-12:30:
   * `false` (branch mismatch) drives DESTRUCTIVE reclaim, so it must mean a PROVEN mismatch — never a probe
   * failure. This function is only called after `classifyTaskWorktree` already proved the pinned path is a
   * registered, usable worktree, so a totally empty branch enumeration is an inconsistency: the underlying
   * `git worktree list` is failing transiently (it swallows errors and returns []). Treating that as
   * "foreign branch" would blow away a valid warm worktree. Throw so acquisition fails safe and retries with
   * a fresh probe, rather than reclaiming on a flaky signal. A non-empty list that simply omits this path
   * (detached HEAD / no branch line) is a genuine reclaim case and correctly returns false below.
   */
  if (entries.length === 0) {
    throw new Error(
      `pinned branch probe returned no registered worktrees for ${rootDir}; cannot confirm branch of ${worktreePath} (transient git failure) — refusing to prove ownership`,
    );
  }
  return entries.find((entry) => entry.worktreePath === canonical)?.branch;
}

/*
FNXC:TaskPinnedWorktrees 2026-10-04-19:31:
A distinct canonical task branch proves another task owns the registered checkout. Do not send it
through renamed-branch adoption, whose task-store snapshot is only valid for a potentially renamed
branch; reclaim the proven foreign checkout at the same pinned path instead.
*/
/*
FNXC:TaskIdGrammar 2026-11-18-06:30 (RUFU-730):
Still `fusion/fn-\d+` while the sibling `taskStartPointBranchPattern` above it was generalized by RUFU-352:
that one only warns, this one decides whether a checkout gets DESTROYED. When the probe says the pinned path
is a registered, usable worktree standing on a branch matching this pattern, acquisition concludes a FOREIGN
TASK owns it and reclaims by `removeWorktree` + recreate-in-place. When the pattern does not match, the same
directory takes the renamed-branch recovery path instead, which must first prove this task owns the
worktree (`proveTaskWorktreeRebind`) and refuses otherwise.

So widening the grammar converts a proof-gated path into an unproven deletion for every non-`FN` project:
`fusion/rufu-274` standing in `RUFU-730`'s pinned directory would be reclaimed on the word of a regex
instead of on ownership evidence. Under-matching costs a rename-recovery attempt that can fail closed; that
is the cheaper error, and per the RUFU-352 ruling this stays narrow until a card carries the destructive
proof. Measured falsification: widening this one line makes exactly one test in the file fail - the
non-`FN` case below - which is what makes the pair a real pin. It is pinned at the acquisition seam in
`packages/engine/src/__tests__/worktree-acquisition-pinned.test.ts`, and the three exported narrow grammars
are pinned together in `packages/engine/src/__tests__/task-id-grammar-destructive-narrow.test.ts`.
*/
function isForeignTaskPinnedBranch(branch: string | undefined, expectedBranch: string): boolean {
  return Boolean(branch && branch !== expectedBranch && /^fusion\/fn-\d+$/i.test(branch));
}

/*
FNXC:WorkspaceWorktree 2026-08-20-01:20:
A shared configured root needs an acquisition-time owner marker so equal workspace
basenames never share a derivable group. The marker rejects conflicts only; all path
resolution remains the pure core layout function and sweeps use marker presence only
as a deletion veto.
*/
async function ensureWorkspaceGroupOwnership(
  workspaceContext: WorkspaceWorktreeContext | undefined,
  settings: Partial<Settings>,
): Promise<void> {
  if (!workspaceContext || !settings.worktreesDir || settings.worktrunk?.enabled) return;
  const workspaceRootDir = resolve(workspaceContext.workspaceRootDir);
  const configuredRoot = resolveWorktreesDir(workspaceRootDir, settings);
  const rel = relative(workspaceRootDir, configuredRoot);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) return;
  const groupDir = join(configuredRoot, workspaceWorktreeGroupSegment(workspaceRootDir));
  await mkdir(groupDir, { recursive: true });
  const marker = join(groupDir, WORKSPACE_GROUP_MARKER_FILENAME);
  try {
    await writeFile(marker, workspaceRootDir, { flag: "wx" });
  } catch (error: unknown) {
    const errorCode = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (errorCode !== "EEXIST") throw error;
    try {
      const existingRoot = resolve((await readFile(marker, "utf8")).trim());
      if (existingRoot !== workspaceRootDir) throw new WorkspaceWorktreeGroupConflictError(workspaceRootDir, existingRoot, groupDir);
    } catch (readError: unknown) {
      if (readError instanceof WorkspaceWorktreeGroupConflictError) throw readError;
      const readErrorCode = readError && typeof readError === "object" && "code" in readError ? readError.code : undefined;
      if (readErrorCode !== "ENOENT") throw readError;
      await writeFile(marker, workspaceRootDir, { flag: "wx" });
    }
  }
}

export async function acquireTaskWorktree(opts: AcquireTaskWorktreeOptions): Promise<AcquireTaskWorktreeResult> {
  const { task, store, settings, logger, audit, runContext, createWorktree, runConfiguredCommand, runInitCommand, taskEnv, secretsStore, workspaceContext } = opts;
  const ensureDependencyReadiness = opts.ensureDependencyReadiness ?? ensureWorktreeDependencies;

  /*
   * STAS-286 — honor a card's declared target repository at the acquisition
   * chokepoint. When a card names a repository that is not the board project's
   * own checkout, the whole provisioning flow runs inside THAT repository: the
   * base, the branch, the lane path, and the persisted `task.worktree` all
   * resolve against it, so the scope files actually exist where the lane is
   * anchored. An undeclared card keeps provisioning in the project checkout
   * unchanged — a behavioral no-op on that path. A declared target that cannot
   * host the lane is recorded on the card and aborts acquisition; it never
   * silently falls back to anchoring into the project checkout, because that
   * fallback IS the STAS-259 symptom.
   */
  const rootDir = await (async () => {
    /*
     * FNXC:CrossRepoProvisioning 2026-12-13-07:40 (RUFU-847): both refusal classes of the declared
     * repository leave through ONE shape — a named prefix on the error, the refused path on the
     * card's History line, and one bounded `worktree:target-repository-refused` row carrying only
     * the closed reason code. The throw here is terminal for this dispatch: the acquisition created
     * no branch and no worktree in either repository, wrote no task.worktree/task.branch, and the
     * card parks failed with the named prefix instead of re-attempting the same doomed dispatch.
     */
    let resolved: string;
    try {
      resolved = resolveProvisioningRepositoryRoot(task, opts.rootDir, { workspaceContext, logger });
    } catch (err) {
      if (err instanceof TargetRepositoryUnavailableError) {
        await store.logEntry(task.id, `${err.message} No worktree was created for this run.`, undefined, runContext);
        await audit?.git?.({
          type: "worktree:target-repository-refused",
          target: task.id,
          metadata: { taskId: task.id, reason: err.refusalCode, outcome: "refused" },
        });
      }
      throw err;
    }
    if (resolved === opts.rootDir) return resolved;
    const refusal = await describeTargetRepositoryRefusalWithCode(resolved, settings);
    if (refusal) {
      const error = new TargetRepositoryUnavailableError(task.id, resolved, refusal.detail, refusal.code);
      await store.logEntry(
        task.id,
        `${error.message} No worktree was created for this run.`,
        undefined,
        runContext,
      );
      await audit?.git?.({
        type: "worktree:target-repository-refused",
        target: task.id,
        metadata: { taskId: task.id, reason: refusal.code, outcome: "refused" },
      });
      throw error;
    }
    return resolved;
  })();
  /*
   * FNXC:BranchWriteOrigin 2026-08-28-10:12:
   * #3523 review (Greptile P1): hardcoded `branchWriteOrigin: "engine"` stamps on branch-value
   * writes bypassed the classifier below, so operator-provided branches reaching fresh-create,
   * warm-reuse, pinned reuse, or merge-reuse persisted as Fusion-owned and became eligible for
   * engine cleanup of branches the operator supplied. Every branch-value write must derive its
   * origin through `classifyTaskBranchOrigin`; null clears keep explicit stamps because they
   * attribute the actor and cannot claim branch ownership.
   */
  const branchWriteOriginFor = (branch: string | null | undefined): "operator" | "engine" =>
    classifyTaskBranchOrigin(task, branch ?? undefined) === "operator-supplied" ? "operator" : "engine";
  /*
   * FNXC:BranchNaming 2026-08-21-09:09:
   * Singular assignment persistence is a real task-branch write. Derive its durable provenance
   * from the recorded operator override, never from a branch prefix; workspace writes strip both
   * singular fields and this transient provenance before publishing their per-repository entry.
   */
  const persistWorktreeAssignment = async (patch: Parameters<TaskStore["updateTask"]>[1]): Promise<void> => {
    const provenancePatch = patch.branch === undefined
      ? patch
      : {
          ...patch,
          branchWriteOrigin: patch.branchWriteOrigin ?? branchWriteOriginFor(patch.branch),
        };
    if (!opts.suppressSingularWorktreePersist) {
      await store.updateTask(task.id, provenancePatch);
      return;
    }
    const { worktree: _worktree, branch: _branch, branchWriteOrigin: _origin, ...nonSingularPatch } = provenancePatch;
    if (Object.keys(nonSingularPatch).length > 0) {
      await store.updateTask(task.id, nonSingularPatch);
    }
  };
  const renameWorktreeDirectory = opts.renameWorktreeDirectory ?? rename;
  const refreshExistingWorktree = async (
    path: string,
    backendKind: WorktreeBackend["kind"],
  ): Promise<WorktreeBaseRefreshResult | undefined> => {
    if (!opts.refreshStaleBase || backendKind === "worktrunk") return undefined;
    /*
     * FNXC:SecretsEnvMaterialization 2026-08-07-23:13:
     * Reconcile the v0.75.1 root record before strict porcelain checking. A malformed, conflicting, or
     * unresolvable record fails closed rather than hiding project dirt or authorizing unsafe secret cleanup.
     */
    let reconciliation: Awaited<ReturnType<typeof reconcileSecretsEnvFingerprint>>;
    try {
      reconciliation = await reconcileSecretsEnvFingerprint(path);
    } catch {
      // FNXC:SecretsEnvMaterialization 2026-08-08-02:00: A resolver I/O failure is an opaque but fixed
      // reconciliation outcome. Convert it to the same pre-refresh fail-closed path without recording OS
      // error text, paths, or any secret-derived value in the durable audit trail.
      reconciliation = { executionSafe: false, outcome: "git-dir-unavailable" };
    }
    if (!reconciliation.executionSafe) {
      const refresh: WorktreeBaseRefreshResult = { kind: "base-reconciliation-required", executionSafe: false, detail: reconciliation.outcome };
      await audit?.git?.({ type: "worktree:base-refresh-blocked", target: path, metadata: { taskId: task.id, outcome: refresh.kind, reconciliationOutcome: reconciliation.outcome } });
      await store.logEntry(task.id, `Worktree secrets record reconciliation blocked execution (${reconciliation.outcome})`, undefined, runContext);
      throw new WorktreeBaseRefreshError(refresh);
    }
    const refreshSettings = settings.worktrunk?.enabled === true
      ? { ...settings, worktrunk: { ...settings.worktrunk, enabled: false } }
      : settings;
    const refresh = await refreshReusedWorktreeBase({ task, rootDir, worktreePath: path, store, settings: refreshSettings, audit, logger });
    /*
    FNXC:WorktreeBaseRefresh 2026-08-09-23:49:
    A declined refresh is an unremarkable outcome, not an execution failure: the checkout is intact and the
    merge lane still rebases with conflict resolution before landing. Record it as a skip so the base staleness
    stays observable without parking the task or paging the operator.

    This matters more since the refresh was extended to freshly reacquired and pooled worktrees: that widened
    where a fail-closed refusal could fire, and every one of them reached the executor's terminal sink.
    */
    if (refresh.skipped) {
      await audit?.git({ type: refresh.kind === "stale-base-conflict" ? "worktree:base-refresh-conflict" : "worktree:base-refresh-skipped", target: path, metadata: { taskId: task.id, outcome: refresh.kind } });
      await store.logEntry(task.id, `Worktree base refresh skipped (${refresh.kind}) — kept local base; the merge-time rebase will retry with conflict resolution`, refresh.detail, runContext);
      return refresh;
    }
    if (!refresh.executionSafe) {
      await audit?.git({ type: "worktree:base-refresh-blocked", target: path, metadata: { taskId: task.id, outcome: refresh.kind } });
      await store.logEntry(task.id, `Worktree base refresh blocked execution (${refresh.kind})`, refresh.detail, runContext);
      throw new WorktreeBaseRefreshError(refresh);
    }
    return refresh;
  };
  const synchronizePreparedWorktree = async (path: string): Promise<OverlapResumeContextDelivery> => {
    /*
    FNXC:WorkspaceWorktree 2026-11-04-01:55 (RUFU-373):
    A workspace sub-repo acquisition runs inside the per-repository callback that already holds the task's
    non-reentrant advisory lock, and that restricted store hands out `undefined` for the three overlap
    persistence methods rather than dead-locking. Absence IS the signal: deferring persistence keeps the
    analysis and every refusal identical (the gate still throws on unmet delivered evidence, so it can never
    silently resume), and the durable receipt is written by the enforcement point outside the lock — the
    executor gate in `run-implementation.ts`. Before this, a workspace card with ANY pending episode failed
    with `Workspace acquisition cannot call unsupported TaskStore method reconcileTaskOverlapWaits` and never
    reached an analysis at all.
    */
    await synchronizeOverlapWaitBeforeExecution({
      task,
      store,
      worktreePath: path,
      owner: runContext?.runId ?? `worktree-acquire:${process.pid}:${task.id}`,
      checkoutEpoch: task.checkoutLeaseEpoch == null ? undefined : String(task.checkoutLeaseEpoch),
      repository: workspaceContext?.repoRelPath ?? ".",
      deferPersistence: typeof store.claimTaskOverlapWait !== "function",
      refresh: async () => refreshReusedWorktreeBase({ task, rootDir, worktreePath: path, store, settings, audit, logger }),
    });
    return readOverlapResumeContextDelivery(store, task.id);
  };

  const notifyFallback = async (op: WorktrunkOpName, stderr?: string) => {
    await store.logEntry(task.id, `Worktrunk ${op} failed; continuing with native worktree backend (${stderr ?? "no stderr"})`, undefined, runContext);
  };

  const handleWorktrunkFailure = async (
    op: WorktrunkOpName,
    error: Error,
    nativeFallback?: () => Promise<unknown>,
  ) => {
    const stderr = error instanceof WorktrunkOperationError ? error.stderr : undefined;
    const exitCode = error instanceof WorktrunkOperationError ? error.exitCode : null;
    const disposition = await handleWorktrunkOperationFailure({
      failure: {
        op,
        cause: error,
        stderr,
        exitCode,
        worktreePath,
      },
      task,
      settings: settings.worktrunk ?? {},
      store,
      runContext,
      runAudit: audit,
      notify: ({ op: failedOp, stderr: failedStderr }) => notifyFallback(failedOp, failedStderr),
      nativeFallback: nativeFallback as (() => Promise<WorktreeOperationResult>) | undefined,
    });
    if (disposition.kind === "fallback-native") {
      return disposition.result;
    }
    throw error;
  };

  let backend: WorktreeBackend;
  try {
    backend = opts.backend ?? resolveWorktreeBackend(settings, { logger, audit, projectId: resolveProjectNamespace(store) });
  } catch (error) {
    if (
      settings.worktrunk?.enabled
      && (error instanceof WorktrunkBinaryUnavailableError || error instanceof WorktrunkInstallFailedError || error instanceof WorktrunkInstallDeniedError)
    ) {
      await handleWorktrunkFailure("resolve-binary", error);
    }
    throw error;
  }
  await ensureWorkspaceGroupOwnership(workspaceContext, settings);
  const workingBranch = resolveTaskWorkingBranchWithOrigin(task);
  const branchName = workingBranch.branch;
  const resolveExistingWorktreeBackendKind = async (path: string): Promise<WorktreeBackend["kind"]> =>
    (await readPersistedWorktreeBackendKind(path)) ?? opts.createWorktreeBackendKind ?? backend.kind;
  /*
   * FNXC:Worktrees 2026-08-29-06:49:
   * Recycling is retired because a pooled directory necessarily carries a previous task's name.
   * Native task-id pinning is unconditional, so stale metadata can be repaired by derivation and
   * every completed worktree is removed after merge. Worktrunk retains ownership of its layout.
   */
  const pinned = backend.kind !== "worktrunk" && settings.worktrunk?.enabled !== true;
  const allowSiblingBranchRename = settings.executorAllowSiblingBranchRename === true;
  const baseBranch = task.executionStartBranch || null;
  /*
   * FNXC:WorktreeIsolation 2026-07-01-08:35:
   * Fresh task worktrees must never inherit the project root checkout's ambient HEAD. The root checkout can temporarily point at a sibling task branch/commit during merge or recovery work, so an omitted `git worktree add -b ... <startPoint>` contaminates new task branches with unrelated task commits. Use the task's explicit executionStartBranch when present; otherwise pin creation to the resolved integration branch.
   */
  const freshStartPoint = baseBranch ?? await resolveIntegrationBranch(rootDir, settings, { logger: logger ?? console });

  /*
   * FNXC:TaskBaseResolution 2026-09-16-02:35 (RUFU-245):
   * A fresh task branch is cut from the LOCAL integration ref. When that ref and its remote-tracking
   * counterpart have proven-diverged neither is a safe base — choosing push vs. pull is an operator
   * decision the engine must not guess — so every fresh-create choke point refuses BEFORE a branch,
   * worktree, or path reservation exists. The check lives in `assertFreshBaseNotDiverged`, called at
   * the top of `createWorktreeImpl`, which is the single funnel for all fresh creates (the injected
   * delegate, the native path, and the reservation path; every `createWorktreeImpl` call site is a
   * fresh create, including the workspace per-repo re-entry below). The verdict is cached per
   * acquisition so a retry inside one acquisition does not re-probe, and the workspace per-repo call
   * re-enters this function with `rootDir` = that sub-repository, so each repo proves its OWN
   * divergence and the refusal names the offending `repoRelPath`. Reuse of an already-created
   * worktree never reaches this gate, and the resolver itself never fetches.
   */
  let freshBaseResolution: TaskBranchBaseResolution | undefined;
  const assertFreshBaseNotDiverged = async (): Promise<void> => {
    const repoRelPath = workspaceContext?.repoRelPath;
    freshBaseResolution ??= await resolveTaskBranchBase({ rootDir, settings, taskId: task.id, logger });
    const resolution = freshBaseResolution;
    if (!resolution.refusal) {
      await recordTaskBaseResolution({
        audit,
        task,
        rootDir,
        repoRelPath,
        outcome: resolution.outcome,
        fallbackReason: resolution.fallbackReason,
      });
      return;
    }
    const refusal = new TaskBranchBaseDivergedError({
      localRef: resolution.integrationBranch,
      remoteRef: resolution.remoteRef ?? "",
      aheadCount: resolution.aheadCount ?? 0,
      behindCount: resolution.behindCount ?? 0,
      repoRelPath,
    });
    await recordTaskBaseResolution({ audit, task, rootDir, repoRelPath, outcome: "refused-diverged" });
    // The operator-visible record: refs, both counts, and the remedy ride the task log (run-audit is ids/outcomes only).
    await store.logEntry(task.id, refusal.message, undefined, runContext);
    logger?.log(`${task.id}: ${refusal.message}`);
    throw refusal;
  };

  /*
   * FNXC:WorktreePointerState 2026-11-19-08:30 (RUFU-1054):
   * THE ACQUISITION LANE REPAIRS THE POINTER DURABLY; IT NO LONGER ONLY TOLERATES IT.
   *
   * `project.tasks.worktree` is a cache of where a checkout lives. Two executor seams already noticed a dead
   * one — `prepare-graph-node-execution.ts` and `run-graph-custom-node.ts` each build
   * `{ ...live, worktree: undefined, sessionFile: undefined }` for the duration of one dispatch and append a
   * History line — and because neither ever wrote the row, the column stayed wrong for the whole life of the
   * card: RUFU-243 re-announced the same missing directory on every dispatch while the card face, the cleanup
   * ledger, and every `hasWorktree` reader kept describing a path with nothing behind it. Acquisition is the
   * lane that holds the pointer AND can ask git, so this is where the clear becomes durable: a card whose row
   * enters here with a gone pointer leaves with the persisted column matching reality, in the same dispatch.
   *
   * Four rules bound it, all load-bearing:
   * - The gate is `!existsSync(recorded)`, state B's own precondition (`stale-pointer` is only ever the
   *   directory-absent shape). A pointer whose directory exists is never classified, so the warm state-A
   *   dispatch of a healthy card pays ZERO extra `git worktree list --porcelain` — the read budget this card
   *   was filed with, and the reason the shared facts collector is lazy rather than a resolved argument.
   * - Only `stale-pointer` writes. `unclaimed-live-tree` is left to `reconcileTaskWorktreeMetadata`'s rebind
   *   arm (two writers of one adopted path is how a repair becomes a race) and every `unknown` refusal —
   *   `registry-unreadable` above all — repairs nothing. A `consistent` verdict and every `unknown` refusal
   *   reach the reservation exactly as they did before this code existed.
   * - The write is `{ worktree: null }` and nothing else: never `branch`, never `sessionFile`, never a
   *   counter, never a column move. The non-pinned resume arm below is deliberately NOT reused for this — it
   *   clears `branch` too, which strands a ref git still holds. `branch` says where the work is; the pointer
   *   only says where a checkout is.
   * - One candidate-gate list decides both whether to ask git and whether to write, so the read and the write
   *   cannot disagree about who owns the row.
   *
   * Returns the pointer acquisition must treat as persisted: `null` after a durable clear (the row now
   * matches git), or the recorded value UNCHANGED for every refusal, every non-repairing verdict, and every
   * write the live row refused. An un-persisted repair deliberately does NOT steer this dispatch either: a
   * lane that diverges from the row it read while another writer is still moving that row is how a metadata
   * repair becomes a race, so the card keeps behaving exactly as it did before this code existed.
   *
   * FNXC:WorktreePointerState 2026-11-28-03:20 (RUFU-1111):
   * RUFU-1054 authored this explanation twice in one commit — two near-identical blocks stacked above the
   * one function they document — so every future correction had to be written twice and the shorter copy
   * would silently rot. Collapsed into this block, the superset; the single fact the deleted copy carried
   * alone is now the closing sentence of rule two.
   */
  const reconcileStaleWorktreePointer = async (recorded: string | null): Promise<string | null> => {
    if (!recorded) return null;
    /*
     * A workspace row holds one pointer per repository and the shared FN-5256 guard exists because clearing
     * one lane's metadata mid-operation stranded the operation. `workspaceContext` (a per-repo re-entry),
     * `suppressSingularWorktreePersist` (the same lane's write restriction), and `forceWorktreePath` (a
     * workspace task dir that dictates the child destination) are the three shapes where the singular
     * column is not this acquisition's to write, so the classifier is not even consulted — the classifier
     * refuses a workspace row anyway, and asking git first would only spend a subprocess on a foregone
     * answer.
     */
    if (workspaceContext || opts.forceWorktreePath || opts.suppressSingularWorktreePersist || isWorkspaceTask(task)) return recorded;
    /*
     * State B's own precondition: `stale-pointer` is only ever the directory-absent shape. A pointer whose
     * directory exists is therefore never classified, which is what keeps a warm state-A dispatch of a
     * healthy card free of any new `git worktree list --porcelain`.
     */
    if (existsSync(recorded)) return recorded;

    const verdict = classifyTaskWorktreeState(
      { worktree: recorded, branch: branchName, workspaceWorktrees: task.workspaceWorktrees },
      await createWorktreePointerFactsCollector(rootDir, opts.readWorktreeRegistry).facts(),
    );
    // `consistent`, `unclaimed-live-tree`, and every `unknown` refusal (including `registry-unreadable`)
    // reach the reservation unchanged, exactly as they did before this function existed.
    if (verdict.state !== "stale-pointer") return recorded;

    const buildPatch = (live: Task): Parameters<TaskStore["updateTask"]>[1] | null => {
      if (live.deletedAt != null) return null;
      // The pointer that was judged stale is the only pointer this repair may clear. If another writer
      // re-derived it in the meantime, the row is no longer the one the classifier answered on.
      if ((live.worktree ?? null) !== recorded) return null;
      if ((live.branch ?? null) !== (task.branch ?? null)) return null;
      if (live.column !== task.column) return null;
      if (live.userPaused === true || live.paused === true) return null;
      if (isTaskExternallyBlocked(live)) return null;
      if (isWorkspaceTask(live)) return null;
      // FN-7802 owns a merge-active card whose worktree vanished mid-merge; RUFU-356 owns a card parked on
      // its own acquisition conflict. Both re-derive from more evidence than a pointer check can carry.
      if (typeof live.status === "string" && ACQUISITION_MERGE_ACTIVE_STATUSES.has(live.status)) return null;
      if (isMissingWorktreeSessionStartFailure(live.error ?? undefined)) return null;
      if (isAcquisitionExhaustionError(live.error ?? undefined)) return null;
      // FN-5256, kept: a session can still be running with its cwd under a directory that has been deleted.
      if (activeSessionRegistry.isPathActive(recorded)) return null;
      // Exactly one field. No `branch`, no `sessionFile`, no counters, no move.
      return { worktree: null };
    };

    let cleared = false;
    try {
      if (typeof store.updateTaskAtomic === "function") {
        await store.updateTaskAtomic(
          task.id,
          (live) => {
            const patch = buildPatch(live);
            if (patch) cleared = true;
            return patch;
          },
          runContext,
          () => !activeSessionRegistry.isPathActive(recorded),
        );
      } else {
        // Compatibility only for structural test/extension stores; production TaskStore is atomic.
        const live = typeof store.getTask === "function" ? await store.getTask(task.id).catch(() => null) : null;
        const patch = live ? buildPatch(live) : null;
        if (patch) {
          await persistWorktreeAssignment(patch);
          cleared = true;
        }
      }
    } catch (error) {
      // A metadata repair never fails an acquisition: the card is no worse off than it was a moment ago.
      logger?.warn(`${task.id}: stale worktree pointer repair threw: ${formatError(error)}`);
      return recorded;
    }

    if (!cleared) {
      if (logger?.debug) logger.debug(`${task.id}: stale worktree pointer left in place — the live row no longer matches the pointer that was classified`);
      return recorded;
    }

    await audit?.git({
      type: "worktree:incomplete-detected",
      target: recorded,
      metadata: {
        classification: "stale-pointer",
        reason: "Recorded working directory is absent and git registers no checkout at that path or for this branch; the pointer column was cleared so this acquisition derives its own path.",
        source: "pointer-state",
        taskId: task.id,
      },
    });
    /*
    The card's own sentence, in operator language and carrying no absolute path or branch name: run-audit has
    no board surface, and the two executor strips already taught agents that a History line here means the
    column is still wrong. Shares the sweep's dedupe key so one card gets one line per day for this class
    however many lanes repaired it.
    */
    const marker = "[worktree-pointer] The recorded working directory no longer exists and git registers no checkout for this branch, so the pointer was cleared. This run creates a fresh checkout; the branch and its commits were left untouched.";
    if (typeof store.logEntryOnce === "function") {
      await store.logEntryOnce(task.id, {
        action: marker,
        outcome: "stale-pointer",
        dedupeKey: `worktree-pointer:${task.id}:cleared`,
        windowMs: 24 * 60 * 60 * 1000,
      }).catch(() => undefined);
    } else {
      await store.logEntry(task.id, marker, undefined, runContext).catch(() => undefined);
    }
    return null;
  };

  /*
   * FNXC:WorktreePointerState 2026-11-19-08:30 (RUFU-1054): the pointer this acquisition may act on, after
   * the durable repair above. Every path decision downstream — `worktreePath`, `isResume`, the pinned
   * flow's `persistedPathIsManaged`/`pin-rederived` arm, and the registered-tree adoption arm — reads this
   * value instead of `task.worktree`, so a pointer that was cleared on the ROW also stops steering this
   * dispatch instead of being re-derived from a string the row no longer holds.
   */
  const persistedPointer: string | null = await reconcileStaleWorktreePointer(task.worktree ?? null);

  let worktreePath: string = persistedPointer || await resolveTaskWorktreePathForBackend(
    rootDir,
    task.id.toLowerCase(),
    settings,
    backend,
    branchName,
    workspaceContext,
  );

  // Grouped workspace paths have two container levels; native git requires the immediate parent to exist.
  if (workspaceContext && backend.kind !== "worktrunk") await mkdir(dirname(worktreePath), { recursive: true });
  let isResume = Boolean(persistedPointer && existsSync(worktreePath));
  // Worktrunk owns its own layout; native task-id pinning runs its derive→validate→reuse-or-recreate path below.
  if (!pinned && persistedPointer && isResume) {
    const resumeClassification = await classifyTaskWorktree(rootDir, worktreePath);
    /*
     * FNXC:WorktreeLiveness 2026-06-21-11:10:
     * A resumed task can carry a stale or recovered `task.worktree` that points at the repository root. Treat every non-usable classification, including repo-root, as self-healable metadata so acquisition clears the assignment and creates a fresh task worktree instead of feeding the executor's defensive gate forever.
     */
    if (!resumeClassification.ok) {
      await audit?.git({
        type: "worktree:incomplete-detected",
        target: worktreePath,
        metadata: { classification: resumeClassification.classification, reason: resumeClassification.reason, source: "resume", taskId: task.id },
      });
      logger?.log(`${task.id}: assigned worktree is not usable; creating a fresh worktree instead: ${worktreePath}`);
      await store.logEntry(task.id, "Assigned worktree is not a registered, usable git worktree; creating a fresh worktree instead", worktreePath, runContext);
      await persistWorktreeAssignment({ worktree: null, branch: null, branchWriteOrigin: "engine" as const, sessionFile: null });
      worktreePath = await resolveTaskWorktreePathForBackend(
        rootDir,
        task.id.toLowerCase(),
        settings,
        backend,
        branchName,
        workspaceContext,
      );
      isResume = false;
    }
  }

  let branch = branchName;

  const hydrate = async (path: string): Promise<boolean> => {
    if (rootDir === path) return false;
    try {
      const hydration = await hydrateWorktreeDb({ rootDir, worktreePath: path, taskId: task.id, store, logger: logger ?? { warn: () => {} } });
      if (hydration.degraded) {
        await store.logEntry(task.id, `Worktree DB hydration degraded: ${hydration.reason ?? "unknown"}`, undefined, runContext);
      } else if (hydration.reason === "postgres_shared_store") {
        // FNXC:PostgresWorktreeStorage 2026-07-14-18:35:
        // Worktrees use the authoritative project-scoped PostgreSQL store; record readiness without implying that a local SQLite database was copied.
        await store.logEntry(task.id, "Worktree uses shared PostgreSQL task storage", undefined, runContext);
      } else {
        await store.logEntry(task.id, `Hydrated worktree DB: ${hydration.tasksCopied} tasks, ${hydration.documentsCopied} task_documents, ${hydration.artifactsCopied} artifacts`, undefined, runContext);
      }
      return true;
    } catch (error) {
      logger?.warn(`${task.id}: worktree DB hydration failed: ${formatError(error)}`);
      return false;
    }
  };

  /*
  FNXC:Worktrees 2026-07-19-15:47:
  Acquisition delegates branch creation to the isolated-worktree primitive. The project root remains
  on its current branch; task branch selection must never use a root-checkout `git checkout` or `git switch`.
  */
  const createWorktreeWithoutReservation = async (
    createBranch: string,
    createPath: string,
    createTaskId: string,
    startPoint?: string,
    allowRename?: boolean,
    branchOrigin?: "engine-canonical" | "group-derived" | "operator-supplied",
  ): Promise<{ path: string; branch: string; backendKind: WorktreeBackend["kind"] }> => {
    try {
      const created = await backend.create({
        rootDir,
        branch: createBranch,
        worktreePath: createPath,
        startPoint,
        taskId: createTaskId,
        branchOrigin,
        allowSiblingBranchRename: allowRename,
      });
      if (backend.kind === "worktrunk") {
        await audit?.git({
          type: "worktree:worktrunk-create",
          target: created.path,
          metadata: { branch: created.branch },
        });
      }
      await persistWorktreeBackendKind(created.path, backend.kind);
      return { ...created, backendKind: backend.kind };
    } catch (error) {
      if (backend.kind !== "worktrunk" || !(error instanceof WorktrunkOperationError)) throw error;
      // FNXC:WorktreeAcquisition 2026-07-16-00:00: FN-8132 requires native fallback collision dispositions to be audited just like direct native acquisition.
      const nativeBackend = new NativeWorktreeBackend({ logger: logger ?? undefined, audit, projectId: resolveProjectNamespace(store) });
      const fallback = () => nativeBackend.create({
        rootDir,
        branch: createBranch,
        worktreePath: createPath,
        startPoint,
        taskId: createTaskId,
        branchOrigin,
        allowSiblingBranchRename: allowRename,
      });
      const created = await handleWorktrunkFailure("create", error, fallback) as { path: string; branch: string };
      await persistWorktreeBackendKind(created.path, "native");
      return { ...created, backendKind: "native" };
    }
  };

  const createWorktreeImpl = async (
    createBranch: string,
    createPath: string,
    createTaskId: string,
    startPoint?: string,
    allowRename?: boolean,
    reservationHeld = false,
    branchOrigin?: "engine-canonical" | "group-derived" | "operator-supplied",
  ): Promise<{ path: string; branch: string; backendKind: WorktreeBackend["kind"] }> => {
    /*
     * FNXC:TaskBaseResolution 2026-09-16-02:35 (RUFU-245):
     * Divergence refusal is checked here, before the injected delegate or the native create can make
     * a branch, a worktree, or a path reservation. `createWorktreeImpl` is the only funnel to fresh
     * creation, so this one call site gates the injected-delegate path, the native path, the
     * return-guard fresh create, the pinned-path create, and the workspace per-repo create alike.
     */
    await assertFreshBaseNotDiverged();
    if (createWorktree) {
      const created = await createWorktree(createBranch, createPath, createTaskId, startPoint, allowRename);
      return { ...created, backendKind: opts.createWorktreeBackendKind ?? backend.kind };
    }
    if (reservationHeld) return createWorktreeWithoutReservation(createBranch, createPath, createTaskId, startPoint, allowRename, branchOrigin);
    const reservation = await acquireWorktreePathReservation({
      canonicalPath: await canonicalizeWorktreePath(createPath),
      worktreesDir: resolveWorktreesDir(rootDir, settings, workspaceContext),
      rootDir,
      /*
      FNXC:WorkflowLifecycle 2026-07-16-10:00:
      A failed archive removal leaves a durable quarantine record. The next
      owner must reconcile that old pinned path while it exclusively holds
      the reservation, rather than colliding with it during creation.
      */
      reconcileQuarantined: async () => {
        await removeWorktree({
          worktreePath: createPath,
          rootDir,
          settings,
          taskId: createTaskId,
          reason: RemovalReason.ExecutorDispose,
          force: true,
        });
      },
    });
    try {
      return await createWorktreeWithoutReservation(createBranch, createPath, createTaskId, startPoint, allowRename, branchOrigin);
    } finally {
      if (reservation.state === "held") await reservation.release();
    }
  };

  const logConfiguredCopyFileResults = async (results: WorktreeCopyFileResult[], source: "fresh") => {
    if (results.length === 0) return;
    const copied = results.filter((result) => result.outcome === "copied");
    const skipped = results.filter((result) => result.outcome === "skipped" && result.reason !== "blank" && result.reason !== "duplicate");
    if (copied.length > 0) {
      await store.logEntry(task.id, `Copied configured worktree files into ${source} worktree: ${copied.map((result) => result.path).join(", ")}`, undefined, runContext);
    }
    for (const result of skipped) {
      await store.logEntry(task.id, `Skipped configured worktree copy file ${result.path}: ${result.reason ?? "unknown"}`, undefined, runContext);
    }
  };

  const copyConfiguredFilesForPreparedWorktree = async (source: "fresh") => {
    const preparedWorktreePath = worktreePath;
    if (!preparedWorktreePath) return;
    const results = await copyConfiguredWorktreeFiles({
      rootDir,
      worktreePath: preparedWorktreePath,
      paths: settings.worktreeCopyFiles,
      taskId: task.id,
      logger,
      audit,
    });
    await logConfiguredCopyFileResults(results, source);
  };

  const resolveDependencyReadinessForPreparedWorktree = async (
    preparedWorktreePath: string,
    configuredInitResult?: DependencyCommandResult,
  ): Promise<void> => {
    if (!runInitCommand) return;
    try {
      const readiness = await ensureDependencyReadiness({
        worktreePath: preparedWorktreePath,
        settings,
        taskId: task.id,
        store,
        runContext,
        logger,
        runConfiguredCommand,
        taskEnv,
        configuredInitResult,
      });
      await store.logEntry(
        task.id,
        `Worktree dependency readiness${workspaceContext?.repoRelPath ? ` [${workspaceContext.repoRelPath}]` : ""}: ${readiness.readiness}`,
        undefined,
        runContext,
      );
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") throw err;
      const message = err instanceof Error ? err.message : String(err);
      logger?.error?.(`${task.id}: worktree dependency readiness probe failed (non-fatal): ${message}`);
      await store.logEntry(
        task.id,
        `Worktree dependency readiness could not be determined${workspaceContext?.repoRelPath ? ` [${workspaceContext.repoRelPath}]` : ""}`,
        message,
        runContext,
      );
    }
  };

  const emitRepoRootReturnGuardAudit = async (guardedPath: string, source: string) => {
    await audit?.git({ 
      type: "worktree:incomplete-detected",
      target: guardedPath,
      metadata: {
        classification: "repo-root",
        reason: "acquireTaskWorktree return path canonicalizes to the project root",
        source: "acquire-return-guard",
        returnSource: source,
        taskId: task.id,
      },
    });
  };

  const finalizeCreatedWorktree = async (
    created: { path: string; branch: string; backendKind: WorktreeBackend["kind"] },
    source: "fresh",
    logOrigin: "normal" | "return-guard",
  ): Promise<AcquireTaskWorktreeResult> => {
    /*
     * FNXC:WorktreeLiveness 2026-06-22-18:30:
     * FN-6861 fixed the resume classifier path, but FN-6888 showed the repo root can still reach the executor through another acquisition return branch. FN-6922 makes acquisition itself enforce a return-value invariant: no resume, pool, or fresh branch may return the repo root, so the executor's realpath_matches_repo_root gate remains defense-in-depth instead of a requeue loop source.
     */
    if (isRepoRootPath(rootDir, created.path)) {
      await emitRepoRootReturnGuardAudit(created.path, source);
      await persistWorktreeAssignment({ worktree: null, branch: null, branchWriteOrigin: "engine" as const, sessionFile: null });
      throw new RepoRootWorktreeError(task.id, rootDir, created.path, `fresh-create:${logOrigin}`);
    }

    worktreePath = created.path;
    branch = created.branch;
    /*
     * FNXC:BranchWriteOrigin 2026-08-20-14:40: FN-9161's store validation requires an explicit write origin on every branch write.
     * FNXC:BranchWriteOrigin 2026-08-28-10:12: the stamp derives from the classifier — an operator override branch reaching
     * fresh-create finalize must persist "operator" provenance, not engine ownership.
     */
    try {
      await persistWorktreeAssignment({ worktree: created.path, branch: created.branch, branchWriteOrigin: branchWriteOriginFor(created.branch) });
    } catch (error) {
      /*
       * FNXC:WorktreeAcquisition 2026-08-21-09:09:
       * Git creation precedes the PostgreSQL assignment. Compensate only the checkout created by
       * this attempt via the backend-aware remover; never invoke conflict cleanup or delete its branch.
       */
      try {
        await removeWorktree({
          worktreePath: created.path,
          rootDir,
          settings,
          taskId: task.id,
          reason: RemovalReason.ExecutorDispose,
        });
      } catch (cleanupError) {
        logger?.warn(`${task.id}: failed to compensate unpersisted worktree ${created.path}: ${formatError(cleanupError)}`);
      }
      throw error;
    }
    await audit?.git({ type: "worktree:create", target: created.path, metadata: { branch: created.branch, source: logOrigin === "return-guard" ? "acquire-return-guard" : undefined } });
    await audit?.git({ type: "branch:create", target: created.branch });
    if (created.branch !== branchName) {
      logger?.log(`Branch conflict resolved: using ${created.branch} instead of ${branchName}`);
      await store.logEntry(task.id, `Worktree created at ${worktreePath} (branch conflict: using ${created.branch})`, undefined, runContext);
    } else if (freshStartPoint) {
      await store.logEntry(task.id, `Worktree created at ${worktreePath} (based on ${freshStartPoint})`, undefined, runContext);
    } else {
      await store.logEntry(task.id, `Worktree created at ${worktreePath}`, undefined, runContext);
    }

    /*
    FNXC:BranchBaseIdentity 2026-09-13-00:15:
    RUFU-231 (Mission defect 1): a default-based card previously persisted NONE of
    `baseBranch` / `executionStartBranch` / `baseCommitSha`, and the singular path recorded
    no post-rebase identity at all, so after `rebaseNewWorktreeOntoRemote` moved the branch
    onto `<remote>/<integrationBranch>` the row stayed blank while the branch tip became a
    foreign lineage's landed commit (the RUFU-217 wedge — the intended base was un-auditable
    and every zero-loss proof fell back to a mis-trusted local identity). Record the identity
    the branch actually sits on at create time: the resolved fork SHA (measured with the
    descendant-aware fork-point rule) plus the identity ref name. `executionStartBranch` is
    taken from the LIVE row so FN-2165's clear-on-unresolvable-ref inside createWorktree is
    never resurrected — a cleared base falls back to the integration name, which is exactly
    what the branch then starts from on retry. Non-fatal: an identity-capture failure must
    never fail an otherwise-successful acquisition.
    */
    if (!workspaceContext && !opts.suppressSingularWorktreePersist) {
      try {
        /*
        FNXC:WorktreeAcquisition 2026-09-13-01:10:
        Best-effort LIVE read (production TaskStore always provides getTask; injected
        minimal fakes may not). `?.` short-circuits the whole chain when the method is
        absent, so a reduced store degrades to the acquisition-snapshot fallback instead
        of failing the identity record.
        */
        const live = await store.getTask?.(task.id).catch(() => undefined);
        const liveRecordedBase = live ? live.executionStartBranch ?? null : task.executionStartBranch ?? null;
        /*
        FNXC:WorktreeAcquisition 2026-09-13-01:30:
        FN-2165 resurrection guard: when a REQUESTED base was cleared as unresolvable
        during createWorktree, the vanished ref must not be written back — the branch
        actually sits on the integration branch, so resolve that identity now. Otherwise
        reuse `freshStartPoint` (requested base, or the integration name already resolved
        for the start point) to avoid re-resolving and re-warning.
        */
        let identityRef = liveRecordedBase;
        if (!identityRef) {
          identityRef = live && baseBranch
            ? await resolveIntegrationBranch(rootDir, settings, { logger: logger ?? console })
            : freshStartPoint;
        }
        // Measurement keeps the existing captureBaseCommitSha semantics: measure against
        // the integration branch (default "main") for requested-base cards; for default-
        // base cards the cut identity IS the integration branch name.
        const measuredBaseSha = await resolveCapturedBaseCommitSha(created.path, {
          warn: (msg) => logger?.warn(`${task.id}: base-identity capture: ${msg}`),
        }, baseBranch ? undefined : freshStartPoint);
        await persistWorktreeAssignment({
          ...(measuredBaseSha ? { baseCommitSha: measuredBaseSha } : {}),
          baseBranch: identityRef,
          executionStartBranch: identityRef,
        });
        await store.logEntry(
          task.id,
          `[acquire] recorded base identity ref=${identityRef} sha=${measuredBaseSha?.slice(0, 12) ?? "unresolved"}`,
          undefined,
          runContext,
        );
      } catch (identityErr: unknown) {
        const message = identityErr instanceof Error ? identityErr.message : String(identityErr);
        logger?.warn(`${task.id}: base identity record failed (non-fatal): ${message}`);
      }
    }

    // FNXC:WorktreeBaseRefresh 2026-08-09-03:30: Execution can recreate an existing task branch after its
    // dependency branch was merged and deleted. Refresh fresh acquisitions too so that branch cannot resume
    // from its stale pre-dependency tip.
    const baseRefresh = await refreshExistingWorktree(worktreePath, created.backendKind);
    const overlapResumeDelivery = await synchronizePreparedWorktree(worktreePath);
    const overlapResumeContext = overlapResumeDelivery.context;

    const cleanup = await removeDesktopBuildArtifacts(worktreePath, logger);
    if (cleanup.removed.length > 0) {
      await store.logEntry(task.id, `Removed desktop build artifacts from worktree: ${cleanup.removed.join(", ")}`, undefined, runContext);
    }

    await copyConfiguredFilesForPreparedWorktree(source);

    let configuredInitResult: InitCommandResult | undefined;
    const configuredWorktreeInitCommand = getConfiguredWorktreeInitCommand(settings);
    if (runInitCommand && configuredWorktreeInitCommand && runConfiguredCommand) {
      const initStartedAt = Date.now();
      try {
        configuredInitResult = await runConfiguredCommand(configuredWorktreeInitCommand, worktreePath, 300_000, taskEnv);
        if (configuredInitResult.spawnError || configuredInitResult.timedOut || configuredInitResult.exitCode !== 0) {
          throw new Error(configuredCommandErrorMessage(configuredInitResult));
        }
        await store.logEntry(task.id, `[timing] Worktree init command completed in ${Date.now() - initStartedAt}ms`, configuredWorktreeInitCommand, runContext);
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          throw err;
        }
        configuredInitResult ??= {
          spawnError: err instanceof Error ? err : new Error(String(err)),
          exitCode: null,
          stdout: "",
          stderr: "",
          signal: null,
          bufferExceeded: false,
          timedOut: false,
        };
        await store.logEntry(task.id, `[timing] Worktree init command failed after ${Date.now() - initStartedAt}ms`, undefined, runContext);
        const message = err instanceof Error ? err.message : String(err);
        const outcome = formatInitFailureOutcome(configuredInitResult, err);
        logger?.error?.(`${task.id}: worktree init command failed: ${message} (stderr captured in task log outcome)`);
        await store.logEntry(task.id, `Worktree init command failed: ${message}`, outcome, runContext);
      }
    }

    /*
    FNXC:WorktreeDependencies 2026-08-29-06:59:
    The existing configured init command remains at this fresh-worktree point and its exact
    engine-observed result is passed to the durable readiness writer. The deterministic matrix is
    non-fatal here: missing toolchains, command failures, and unfamiliar manifests are logged for
    the planner; only the Plan Review gate may hold the card.
    */
    await resolveDependencyReadinessForPreparedWorktree(worktreePath, configuredInitResult);

    await maybeWarnForeignTaskStartPoint({
      baseBranch,
      rootDir,
      worktreePath,
      taskId: task.id,
      logger,
      store,
      runContext,
    });
    const hydrated = await hydrate(worktreePath);
    try {
      await writeSecretsEnvFile({
        rootDir,
        worktreePath,
        taskId: task.id,
        settings,
        worktreeSource: "fresh",
        secretsStore,
        audit,
        logger,
      });
    } catch (err) {
      logger?.warn?.(`${task.id}: secrets-env write failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
    }
    return { worktreePath, branch, source, hydrated, isResume: false, baseRefresh, overlapResumeContext, overlapResumeDelivery };
  };

  const createFreshWorktreeFromReturnGuard = async (guardedPath: string, source: string): Promise<AcquireTaskWorktreeResult> => {
    await emitRepoRootReturnGuardAudit(guardedPath, source);
    logger?.warn(`${task.id}: acquisition ${source} returned repo root; clearing assignment and creating a fresh worktree`);
    await store.logEntry(task.id, "Acquisition attempted to return the project root as a task worktree; creating a fresh worktree instead", guardedPath, runContext);
    await persistWorktreeAssignment({ worktree: null, branch: null, branchWriteOrigin: "engine" as const, sessionFile: null });
    const fallbackPath = await resolveTaskWorktreePathForBackend(
      rootDir,
      task.id.toLowerCase(),
      settings,
      backend,
      branchName,
      workspaceContext,
    );
    const created = await createWorktreeImpl(branchName, fallbackPath, task.id, freshStartPoint, allowSiblingBranchRename, false, workingBranch.origin);
    return finalizeCreatedWorktree(created, "fresh", "return-guard");
  };

  const guardAcquisitionReturn = async (result: AcquireTaskWorktreeResult): Promise<AcquireTaskWorktreeResult> => {
    if (isRepoRootPath(rootDir, result.worktreePath)) {
      return createFreshWorktreeFromReturnGuard(result.worktreePath, result.source);
    }
    // Every reusable path receives the same bounded bootstrap as a fresh checkout. Matching
    // successful records short-circuit, while unresolved rows deliberately retry for Plan Review.
    await resolveDependencyReadinessForPreparedWorktree(result.worktreePath);
    return result;
  };

  /** Warm-reuse an existing, usable, branch-matched worktree (mirrors the resume path). */
  const reuseWarmWorktree = async (path: string, resumedBranch: string, source: "existing"): Promise<AcquireTaskWorktreeResult> => {
    // FNXC:EngineDiagnostics 2026-08-03-05:54: warm reuse is the common healthy path; Worktree created stays info.
    if (logger?.debug) logger.debug(`Reusing existing worktree: ${path}`);
    await verifyResumeBranchNotMisbound({
      worktreePath: path,
      branchName: resumedBranch,
      taskId: task.id,
      rootDir,
      store,
      audit,
      logger,
      runContext,
    });
    const baseRefresh = await refreshExistingWorktree(path, await resolveExistingWorktreeBackendKind(path));
    const overlapResumeDelivery = await synchronizePreparedWorktree(path);
    const overlapResumeContext = overlapResumeDelivery.context;
    const cleanup = await removeDesktopBuildArtifacts(path, logger);
    if (cleanup.removed.length > 0) {
      await store.logEntry(task.id, `Removed desktop build artifacts from worktree: ${cleanup.removed.join(", ")}`, undefined, runContext);
    }
    const hydrated = await hydrate(path);
    return guardAcquisitionReturn({ worktreePath: path, branch: resumedBranch, source, hydrated, isResume: true, baseRefresh, overlapResumeContext, overlapResumeDelivery });
  };

  /*
   * FNXC:TaskPinnedWorktrees 2026-08-30-15:06:
   * Pinned acquisition uses the current `.fusion/worktrees` default for new tasks, but a
   * persisted path under the legacy root remains authoritative while that root is accepted.
   * Recreating an invalid legacy checkout in place avoids silently migrating user work; only
   * an external or no-longer-configured pointer is re-derived to the canonical task-ID path.
   */
  const acquirePinnedWorktree = async (): Promise<AcquireTaskWorktreeResult> => {
    const derivedPinnedPath = pinnedWorktreePathForTask(task.id, settings, rootDir, workspaceContext);
    /*
     * FNXC:WorktreePointerState 2026-11-19-08:30 (RUFU-1054): every path decision below reads
     * `persistedPointer`, the value the pointer reconcile above left standing, rather than `task.worktree`.
     * A pointer that was cleared DURABLY must also stop steering this dispatch — otherwise the row and the
     * run disagree for the remainder of the acquisition, which is the disagreement this card exists to end.
     * When nothing was repaired (state A, state C, any `unknown`, or a refused write) the two are identical.
     */
    const persistedPathIsManaged = persistedPointer
      && basename(canonicalizePath(persistedPointer)) === task.id.toLowerCase()
      && canonicalizePath(persistedPointer) !== canonicalizePath(rootDir)
      && isInsideWorktreesDir(rootDir, persistedPointer, settings, workspaceContext);
    const pinnedPath = persistedPathIsManaged ? persistedPointer! : derivedPinnedPath;
    const resumedBranch = task.branch ?? branchName;

    if (persistedPointer && canonicalizePath(persistedPointer) !== canonicalizePath(pinnedPath)) {
      await audit?.git({
        type: "worktree:pin-rederived",
        target: pinnedPath,
        metadata: { taskId: task.id, previous: persistedPointer, derived: pinnedPath, source: "acquire" },
      });
      await store.logEntry(task.id, "Re-derived task-pinned worktree path from task id", `${persistedPointer} -> ${pinnedPath}`, runContext);
      await persistWorktreeAssignment({ worktree: pinnedPath });
    }

    const reservation = await acquireWorktreePathReservation({
      canonicalPath: await canonicalizeWorktreePath(pinnedPath),
      worktreesDir: resolveWorktreesDir(rootDir, settings, workspaceContext),
      rootDir,
      isLiveWorktree: async () => {
        if (activeSessionRegistry.isPathActive(pinnedPath)) return true;
        return (await classifyTaskWorktree(rootDir, pinnedPath)).ok;
      },
      /*
       * FNXC:TaskPinnedWorktrees 2026-08-10-01:12:
       * Pinned acquisition owns the reservation through classification, orphan preservation, quarantine reconciliation, and recreation. Preserve an existing directory for classification; for an absent path, fail closed on containment or active in-process ownership before reusing the guarded backend removal path.
       */
      reconcileQuarantined: async () => {
        if (existsSync(pinnedPath)) return;
        if (!isInsideWorktreesDir(rootDir, pinnedPath, settings, workspaceContext)) {
          throw new Error(`Refusing to reconcile quarantined task-pinned worktree outside configured worktrees directory: ${pinnedPath}`);
        }
        if (activeSessionRegistry.isPathActive(pinnedPath)) {
          throw new Error(`Refusing to reconcile absent task-pinned worktree owned by an active session: ${pinnedPath}`);
        }
        await removeWorktree({
          worktreePath: pinnedPath,
          rootDir,
          settings,
          taskId: task.id,
          reason: RemovalReason.ExecutorDispose,
          force: true,
        });
      },
    });
    try {
      worktreePath = pinnedPath;
      branch = branchName;

    if (existsSync(pinnedPath)) {
      const classification = await classifyTaskWorktree(rootDir, pinnedPath);
      const registeredBranch = classification.ok
        ? await pinnedWorktreeBranchAtPath(rootDir, pinnedPath)
        : undefined;
      const branchMatches = registeredBranch === resumedBranch;
      if (classification.ok && branchMatches) {
        /*
         * FNXC:TaskPinnedWorktrees 2026-07-16-12:30:
         * Warm reuse can ADOPT an orphaned pinned directory (dir exists on its own branch while `task.worktree`
         * is null — first dispatch onto a leftover dir, or a recovery path that cleared the pointer). Persist
         * the derived worktree/branch before returning so the acquisition leaves the task assigned; otherwise
         * later lifecycle steps see a successful acquisition on an unassigned task. Idempotent when the cache
         * was already correct.
         */
        if (persistedPointer !== pinnedPath || task.branch !== resumedBranch) {
          // FNXC:BranchWriteOrigin 2026-08-28-10:12: warm reuse can adopt an operator-override branch; derive origin (#3523 Greptile P1).
          await persistWorktreeAssignment({ worktree: pinnedPath, branch: resumedBranch, branchWriteOrigin: branchWriteOriginFor(resumedBranch) });
        }
        return reuseWarmWorktree(pinnedPath, resumedBranch, "existing");
      }
      if (classification.ok && !isForeignTaskPinnedBranch(registeredBranch, resumedBranch)) {
        /*
         * FNXC:WorktreeRebindAdoption 2026-11-17-16:20:
         * FN-9442 (32fb16778b) made an unprovable renamed-branch rebind TERMINAL. The snapshot read, its guard,
         * and `proveTaskWorktreeRebind` all threw inside the reservation `try`, whose only exit is a `finally`,
         * so nothing between those throws and the end of `acquirePinnedWorktree` could absorb them. A pinned
         * checkout that git names no branch for (the detached crash-recovery / archive-restore shape RUFU-298
         * documents) therefore terminalized the card exactly as RUFU-298 killed RUFU-260: "Worktree acquisition
         * failed after 3 heartbeat attempts". The prover's own refusal sentence begins with "preserving", so a
         * refused rebind was always meant to lead into preservation, never into a dead card.
         * The attempt is now bounded, and a refusal that carries NO ownership verdict is ADVISORY: it logs one
         * warning and falls through to the classification-driven reclaim below — the pre-FN-9442 flow RUFU-298's
         * real-git assertions were authored green against. Only a PROVEN rebind keeps its write path, and the
         * ownership-drift CAS rejection stays terminal (asserted in worktree-acquisition.test.ts): a checkout
         * another task owns must never be adopted silently. The catch writes no durable row, so the reclaim
         * path owns the record.
         *
         * FNXC:WorktreeRebindAdoption 2026-11-18-14:53 (RUFU-730 boundary, found by this card's own suite):
         * "No ownership verdict" holds ONLY for a checkout git names no branch for. RUFU-730 deliberately left
         * `isForeignTaskPinnedBranch` on the `fusion/fn-\d+` grammar, so a pinned checkout on e.g.
         * `fusion/rufu-0000` is neither a recognized foreign owner nor this task's branch, and the prover's
         * refusal is the ONLY thing standing between acquisition and a `git worktree remove` on another
         * project's checkout. Falling through there would destroy provably unattributable work, so a refusal
         * where `registeredBranch` is set keeps throwing, unchanged from FN-9442. A branchless (detached)
         * checkout offers no branch to attribute: the path is derived from this task's id, so the content
         * classification owns the decision — preserve the evidence aside, or prune only the proven-regenerable
         * class. Pinned by worktree-acquisition-pinned.test.ts (named branch refuses, nothing removed) and
         * worktree-acquisition.test.ts (branchless falls through to the preserve-rename reclaim).
         */
        let rebind: { proof: { branch: string; head: string }; snapshot: Awaited<ReturnType<TaskStore["getTask"]>> } | null = null;
        try {
          const snapshot = await store.getTask(task.id);
          if (!snapshot.updatedAt) throw new Error("Task snapshot unavailable for branch rebind");
          const proof = await proveTaskWorktreeRebind({
            rootDir, worktreePath: pinnedPath, task, store,
            integrationBranch: await resolveIntegrationBranch(rootDir, settings, { logger: logger ?? console }),
          });
          if (opts.suppressSingularWorktreePersist) throw new Error("Renamed branch recovery requires a singular task assignment");
          rebind = { proof, snapshot };
        } catch (rebindError: unknown) {
          // A branch git can name is an ownership claim the prover could not clear: terminal, per RUFU-730.
          if (registeredBranch) throw rebindError;
          logger?.warn(`${task.id}: task-owned branch rebind at ${pinnedPath} was not proven (${formatError(rebindError).message}); deferring to the classification-driven reclaim decision`);
        }
        if (rebind) {
          const { proof, snapshot } = rebind;
          let rebound = false;
          const persisted = await store.updateTaskAtomic(task.id, (live) => {
            const identityFields = ["branch", "worktree", "column", "status", "paused", "userPaused", "checkedOutBy", "workflowIrPinNodeId", "lineageId"] as const;
            if (live.paused || live.userPaused || live.deletedAt || live.updatedAt !== snapshot.updatedAt || identityFields.some((key) => (live[key] ?? null) !== (task[key] ?? null))) return null;
            if (activeSessionRegistry.isPathActive(pinnedPath)) return null;
            rebound = true;
            return { worktree: pinnedPath, branch: proof.branch, branchWriteOrigin: branchWriteOriginFor(proof.branch) };
          }, runContext, () => !activeSessionRegistry.isPathActive(pinnedPath), {
            expectedUpdatedAt: snapshot.updatedAt,
            expectedCheckedOutBy: snapshot.checkedOutBy ?? null,
            expectedCheckoutNodeId: snapshot.checkoutNodeId ?? null,
            expectedCheckoutLeaseEpoch: snapshot.checkoutLeaseEpoch ?? 0,
          });
          if (!rebound || persisted.branch !== proof.branch || persisted.worktree !== pinnedPath)
            throw new Error(`preserving ${pinnedPath}: task ownership changed during branch rebind`);
          await installTaskWorktreeIdentityGuard({
            worktreePath: pinnedPath, taskId: task.id, expectedBranch: proof.branch,
            projectId: resolveProjectNamespace(store),
            commitMsgHookEnabled: settings.commitMsgHookEnabled, taskPrefix: settings.taskPrefix,
            taskAttributionTrailerName: settings.taskAttributionTrailerNames?.[0],
            commitAuthorEnabled: settings.commitAuthorEnabled, commitAuthorName: settings.commitAuthorName,
            commitAuthorEmail: settings.commitAuthorEmail,
          });
          await store.logEntry(task.id, "Rebound task-pinned checkout to its ownership-proven renamed branch", proof.branch, runContext);
          // This is identity repair, not a base refresh: preserve HEAD, dirty files and ignored evidence.
          return guardAcquisitionReturn({ worktreePath: pinnedPath, branch: proof.branch, source: "existing", hydrated: false, isResume: true });
        }
      }
      // Invalid / foreign-branch / stale (crash leftover, archive→restore) → reclaim in place: remove the
      // registered worktree (owner probe via removeWorktree) then recreate fresh at the SAME path — never suffix.
      await audit?.git({
        type: "worktree:incomplete-detected",
        target: pinnedPath,
        metadata: {
          classification: classification.ok ? "foreign-branch" : classification.classification,
          reason: classification.ok ? `branch mismatch (expected ${resumedBranch})` : classification.reason,
          source: "pinned-acquire",
          taskId: task.id,
        },
      });
      await store.logEntry(
        task.id,
        classification.ok
          ? `Task-pinned worktree ${pinnedPath} is checked out on a foreign branch; reclaiming in place`
          : `Task-pinned worktree ${pinnedPath} is ${classification.classification} (${classification.reason}); reclaiming in place`,
        undefined,
        runContext,
      );
      if (isInsideWorktreesDir(rootDir, pinnedPath, settings, workspaceContext)) {
        try {
          const preserveAsOrphanDirectory = !classification.ok
            && (classification.classification === "incomplete" || classification.classification === "unregistered")
            && !activeSessionRegistry.isPathActive(pinnedPath);
          /*
           * FNXC:WorktreeCleanup 2026-09-25-19:30:
           * RUFU-278: the reclaim used to have exactly two outcomes — remove the stale checkout, or throw and
           * terminalize the card. When the content-preservation policy refused the removal, throwing was the only
           * remaining action, so a policy no-op decided the card's life: RUFU-260 parked with
           * "preserving <path>: uncommitted or ignored content present" over two generated directories and its
           * retained checkout head-of-line blocked 14 RunFusion cards at the file-scope dispatch gate. The pinned
           * path must still be vacated (recreation happens at the SAME path and `git worktree add` rejects an
           * occupied one after sessionFile is cleared), so the third outcome is the orphan preserve this branch
           * already implements: move the checkout aside under the recovery root, delete nothing, keep the card.
           * The liveness recheck stays inside the preserve routine, so a newly registered owner still fails closed.
           */
          /*
           * FNXC:WorktreeCleanup 2026-10-02-15:56:
           * RUFU-298: the preserve-vs-remove choice now DECIDES from the FN-9233 classification instead of
           * asking a boolean whether removal would refuse. `clean`/`regenerable-ignored` take the ordinary
           * PoolPrune removal — same call site, same `audit: undefined` suppression of the removal-side
           * FN-9233 rows as before this change; `ignored-only`/`deliverable` take the preserve-rename aside (RUFU-278's
           * non-terminal third outcome, now reached by every surface through the shared probe rather than only
           * where a `WorktreeContentPreservationError` happened to surface).
           * RUFU-274's shipped probe is non-throwing and reports a failed `git status` as
           * `status: "probe-failed"` with an `ignored-only` classification, so `unverifiable` is recognised here by
           * STATUS plus the root-checkout guard rather than by a rejection: an unreadable tree (or the project
           * root itself) nulls the result, the reclaim preserves NOTHING and falls through to `removeWorktree`,
           * whose own `assertCleanForDefensiveRemoval` re-probe raises the same fail-closed sentence, keeping that
           * path byte-identical. A failed probe is deliberately not coerced to `deliverable` or trusted as
           * `ignored-only`: preserving aside would move a checkout whose contents nobody can enumerate.
           * After the rename the old registration still points at the vacated path; `git worktree add` refuses
           * a "missing but already registered" path and the collision ladder's plain attach only survives
           * because it happens to prune incidentally. The reclaim prunes its own bookkeeping explicitly —
           * determinism, and an audit row naming the recreation — rather than depending on a sibling
           * module's side effect.
           */
          let removalContent: DefensiveRemovalContentProbe | null = null;
          if (!preserveAsOrphanDirectory && !isRepoRootPath(rootDir, pinnedPath)) {
            removalContent = await probeWorktreeRemovalContent(pinnedPath).catch((probeError: unknown) => {
              // FNXC:WorktreeCleanup 2026-09-26-02:10: RUFU-298 — an `unverifiable` probe preserves NOTHING and moves
              // NOTHING; nulling routes the reclaim to `removeWorktree`, whose re-probe raises the same fail-closed
              // sentence. The warning exists because a swallowed reason would otherwise disappear: without it an
              // operator sees only the downstream refusal, never why it was expected.
              logger?.warn(`${task.id}: pinned worktree ${pinnedPath} content probe failed (${formatError(probeError).message}); deferring to the removal guard's re-probe`);
              return null;
            });
            if (removalContent?.status === "probe-failed") {
              logger?.warn(`${task.id}: pinned worktree ${pinnedPath} content probe was unreadable (${removalContent.probeError}); deferring to the removal guard's re-probe`);
              removalContent = null;
            }
          }
          const preserveForContentPolicy = !preserveAsOrphanDirectory
            && (removalContent?.classification === "ignored-only" || removalContent?.classification === "deliverable")
            && !activeSessionRegistry.isPathActive(pinnedPath);
          if (preserveForContentPolicy) {
            logger?.warn(`${task.id}: pinned worktree ${pinnedPath} holds ${removalContent?.classification} content the preservation policy will not delete; preserving it aside to reclaim the path`);
          }
          if (preserveAsOrphanDirectory || preserveForContentPolicy) {
            const canonicalRoot = await realpath(rootDir);
            /*
             * FNXC:TaskPinnedWorktrees 2026-08-10-01:12:
             * Recovery directory components must resolve inside their canonical parent. A symlinked ancestor or container fails closed before orphan contents move.
             */
            const fusionRoot = await ensureContainedDirectory(canonicalRoot, ".fusion");
            const recoveryRoot = await ensureContainedDirectory(fusionRoot, "recovery");
            let actualRecoveryRoot = await ensureContainedDirectory(recoveryRoot, "worktrees");
            // FNXC:TaskPinnedWorktrees 2026-08-10-01:12: The reservation serializes cross-process recovery; recheck in-process liveness immediately before the rename so a newly registered owner is never displaced.
            if (activeSessionRegistry.isPathActive(pinnedPath)) {
              throw new Error(`Task-pinned worktree ${pinnedPath} became active during orphan recovery`);
            }
            let preservedPath = join(actualRecoveryRoot, `${task.id.toLowerCase()}-${randomUUID()}`);
            try {
              await renameWorktreeDirectory(pinnedPath, preservedPath);
            } catch (renameError) {
              if ((renameError as NodeJS.ErrnoException).code !== "EXDEV") throw renameError;
              /*
               * FNXC:TaskPinnedWorktrees 2026-08-09-03:20:
               * Configured worktrees may live on another filesystem. Preserve atomically beside the
               * configured worktree root instead of weakening recovery to recursive copy-and-delete.
               */
              const canonicalWorktreesRoot = await realpath(resolveWorktreesDir(rootDir, settings, workspaceContext));
              const localRecoveryRoot = await ensureContainedDirectory(canonicalWorktreesRoot, WORKTREE_RECOVERY_DIRNAME);
              const localRecoveryWorktrees = await ensureContainedDirectory(localRecoveryRoot, "worktrees");
              actualRecoveryRoot = localRecoveryWorktrees;
              preservedPath = join(localRecoveryWorktrees, `${task.id.toLowerCase()}-${randomUUID()}`);
              await renameWorktreeDirectory(pinnedPath, preservedPath);
            }
            // FNXC:WorktreeCleanup 2026-09-26-01:29: RUFU-298 — the preserve rename vacated the path but left
            // the admin registration; prune it explicitly so the recreation's `git worktree add` is never
            // hostage to the collision ladder's incidental prune. `pruneWorktreeAdminEntries` never throws and
            // records its own success/failure audit row.
            await pruneWorktreeAdminEntries({
              rootDir,
              auditor: audit,
              reason: "task-pinned-preserving-reclaim",
              target: pinnedPath,
              logger,
            });
            /*
             * FNXC:TaskPinnedWorktrees 2026-08-10-01:12:
             * Once rename has preserved the orphan, audit, task-log, and retention work are independent best-effort observability/housekeeping. Their failures must not strand the pinned path or block recreation, and warnings must retain the concrete formatted failure message.
             */
            try {
              await audit?.filesystem({
                type: "file:write",
                target: preservedPath,
                metadata: {
                  taskId: task.id,
                  // RUFU-298: the content-policy branch now carries the concrete FN-9233 class that preserved
                  // the checkout (`ignored-only`/`deliverable`); the "content-preservation" fallback is
                  // unreachable because preserveForContentPolicy requires a non-null probe. "not-applicable"
                  // likewise: the orphan branch requires !classification.ok.
                  classification: preserveForContentPolicy
                    ? removalContent?.classification ?? "content-preservation"
                    : classification.ok
                      ? "not-applicable"
                      : classification.classification,
                  reason: preserveForContentPolicy ? "task-pinned-content-preserved" : "task-pinned-orphan-preserved",
                  sourcePath: pinnedPath,
                },
              });
            } catch (error) {
              logger?.warn(`${task.id}: failed to audit preserved orphan ${preservedPath}: ${formatError(error).message}`);
            }
            try {
              await store.logEntry(
                task.id,
                `Preserved orphaned task-pinned directory ${pinnedPath} before recreation${
                  preserveForContentPolicy
                    ? ` — the checkout holds ${removalContent?.classification} content the removal policy will not delete; moved aside, not deleted`
                    : ""
                }`,
                preservedPath,
                runContext,
              );
            } catch (error) {
              logger?.warn(`${task.id}: failed to log preserved orphan ${preservedPath}: ${formatError(error).message}`);
            }
            await prunePreservedOrphanDirectories(actualRecoveryRoot, logger);
          } else {
            await removeWorktree({
              rootDir,
              worktreePath: pinnedPath,
              settings,
              reason: RemovalReason.PoolPrune,
              taskId: task.id,
              audit: undefined,
            });
          }
        } catch (removeErr) {
          /*
           * FNXC:TaskPinnedWorktrees 2026-07-16-12:30:
           * Reclaim-in-place must FAIL LOUD when removal fails, not swallow-and-recreate. If removeWorktree
           * rejected (e.g. ActiveSessionWorktreeRemovalError — a live session still owns the path) or otherwise
           * left the stale checkout registered, the path is still occupied: proceeding would clobber a live
           * session, and `git worktree add` would then reject the occupied path AFTER we cleared sessionFile —
           * stranding the task with no worktree and no resume metadata. Rethrow before the sessionFile clear so
           * sessionFile is preserved and the executor's retry/self-healing owns recovery.
           */
          logger?.warn(`${task.id}: failed to remove stale pinned worktree ${pinnedPath}: ${formatError(removeErr)}`);
          await store.logEntry(task.id, `Failed to reclaim task-pinned worktree ${pinnedPath}; leaving resume metadata intact for retry`, formatError(removeErr).detail ?? undefined, runContext);
          throw removeErr;
        }
      }
      // The removed worktree's session cannot resume into a fresh checkout — clear it so the executor starts clean.
      await store.updateTask(task.id, { sessionFile: null });
    }

      const created = await createWorktreeImpl(branchName, pinnedPath, task.id, freshStartPoint, allowSiblingBranchRename, true, workingBranch.origin);
      return await finalizeCreatedWorktree(created, "fresh", "normal");
    } finally {
      if (reservation.state === "held") await reservation.release();
    }
  };

  if (pinned && !opts.forceWorktreePath) {
    return acquirePinnedWorktree();
  }

  if (!workspaceContext && !persistedPointer) {
    const registeredMatches = (await getRegisteredWorktreeBranches(rootDir))
      .filter((entry) => entry.branch === branchName);
    if (registeredMatches.length === 1) {
      const registeredPath = registeredMatches[0].worktreePath;
      const classification = await classifyTaskWorktree(rootDir, registeredPath);
      if (classification.ok) {
        /*
         * FNXC:WorktreeAcquisition 2026-08-21-09:36:
         * FN-107 repairs installations that created a Git checkout before the former task-row
         * provenance validation rejected its assignment. Adopt the one registered checkout already
         * on this task's selected branch before attempting `git worktree add`; this preserves its
         * commits and avoids treating a recoverable registration as a branch conflict. Workspace
         * members remain map-owned and never enter the singular adoption path.
         */
        await persistWorktreeAssignment({ worktree: registeredPath, branch: branchName });
        return reuseWarmWorktree(registeredPath, branchName, "existing");
      }
    }
  }

  if (persistedPointer && isResume) {
    // FNXC:EngineDiagnostics 2026-08-03-05:54: resume reuses the pinned path — expected, not a default-visible event.
    if (logger?.debug) logger.debug(`Reusing existing worktree: ${worktreePath}`);
    const resumedBranch = task.branch ?? branchName;
    await verifyResumeBranchNotMisbound({
      worktreePath,
      branchName: resumedBranch,
      taskId: task.id,
      rootDir,
      store,
      audit,
      logger,
      runContext,
    });
    // FN-4912: resume path reuses the prior on-disk .env (and its fingerprint sidecar). Rewrite is owned by the next fresh acquisition.
    const baseRefresh = await refreshExistingWorktree(worktreePath, await resolveExistingWorktreeBackendKind(worktreePath));
    const overlapResumeDelivery = await synchronizePreparedWorktree(worktreePath);
    const overlapResumeContext = overlapResumeDelivery.context;
    const cleanup = await removeDesktopBuildArtifacts(worktreePath, logger);
    if (cleanup.removed.length > 0) {
      await store.logEntry(task.id, `Removed desktop build artifacts from worktree: ${cleanup.removed.join(", ")}`, undefined, runContext);
    }
    const hydrated = await hydrate(worktreePath);
    return guardAcquisitionReturn({ worktreePath, branch: resumedBranch, source: "existing", hydrated, isResume: true, baseRefresh, overlapResumeContext, overlapResumeDelivery });
  }

  // Fresh native acquisition always creates the task-ID-derived path; removal is backend-mediated.
  const created = await createWorktreeImpl(
    branchName,
    worktreePath,
    task.id,
    freshStartPoint,
    allowSiblingBranchRename,
    false,
    workingBranch.origin,
  );
  return finalizeCreatedWorktree(created, "fresh", "normal");
}

/**
 * Resume-path safety check: before handing a reused worktree back to the
 * executor, verify that its branch contains only this task's own commits
 * since `main`. If the branch was created from a poisoned local-main tip
 * (a sibling task's commit, observed in the FN-5475 cascade) the only
 * commits between merge-base and HEAD are foreign-attributed and zero
 * are this task's — the bootstrap-misbinding shape. Re-anchor inline so
 * downstream checks see a clean branch.
 *
 * Mixed contamination (own + foreign, or non-attributed commits) is
 * intentionally not handled here — those cases need richer adjudication
 * and continue to flow through the executor's primary contamination
 * path at `tryBootstrapMisbindingRecovery` / `classifyForeignCommits`.
 */
async function verifyResumeBranchNotMisbound(input: {
  worktreePath: string;
  branchName: string;
  taskId: string;
  rootDir: string;
  store: TaskStore;
  audit?: Pick<RunAuditor, "git" | "filesystem">;
  logger?: { log?: (msg: string) => void; warn?: (msg: string) => void };
  runContext: RunMutationContext | undefined;
}): Promise<void> {
  const { worktreePath, branchName, taskId, rootDir, store, audit, logger, runContext } = input;

  let baseSha = "";
  try {
    const { stdout } = await execAsync(
      "git merge-base HEAD main 2>/dev/null || git merge-base HEAD origin/main",
      { cwd: worktreePath, encoding: "utf-8" },
    );
    baseSha = stdout.trim();
  } catch {
    // Can't resolve a base — let executor's primary contamination path handle it.
    return;
  }
  if (!baseSha) return;

  let classification;
  try {
    classification = await classifyBootstrapMisbinding({
      repoDir: rootDir,
      branchName,
      baseSha,
      taskId,
    });
  } catch (err) {
    logger?.warn?.(`${taskId}: resume misbinding check failed: ${formatError(err)}`);
    return;
  }

  if (!classification.isBootstrapMisbinding) return;

  await store.logEntry(
    taskId,
    `[recovery] resume-path bootstrap misbinding detected on ${branchName}: 0 own commits, ${classification.foreignCommitCount} foreign — re-anchoring to ${baseSha.slice(0, 12)}`,
    undefined,
    runContext,
  );

  try {
    const reanchor = await reanchorBranchToBase({
      repoDir: rootDir,
      worktreePath,
      branchName,
      baseSha,
      taskId,
    });
    await audit?.git({
      type: "branch:reanchor",
      target: branchName,
      metadata: {
        taskId,
        baseSha,
        previousTipSha: reanchor.previousTipSha,
        newTipSha: reanchor.newTipSha,
        trigger: "resume-misbinding",
      },
    });
  } catch (err) {
    logger?.warn?.(`${taskId}: resume re-anchor failed (continuing — executor preflight will handle): ${formatError(err)}`);
  }
}

export interface AcquireWorkspaceTaskWorktreesOptions {
  workspaceConfig: Pick<WorkspaceConfig, "repos">;
  workspaceRootDir: string;
  task: Task;
  store: TaskStore;
  settings: Partial<Settings>;
  logger?: AcquireWorkspaceRepoWorktreeOptions["logger"];
  secretsStore?: AcquireWorkspaceRepoWorktreeOptions["secretsStore"];
  audit?: AcquireWorkspaceRepoWorktreeOptions["audit"];
  runContext?: RunMutationContext;
  registry?: ActiveSessionRegistry;
  runConfiguredCommand?: AcquireTaskWorktreeOptions["runConfiguredCommand"];
  ensureDependencyReadiness?: AcquireTaskWorktreeOptions["ensureDependencyReadiness"];
  taskEnv?: NodeJS.ProcessEnv;
  addActiveWorktree?: (taskId: string, path: string) => void;
  holderLiveProbe?: AcquireWorkspaceRepoWorktreeOptions["holderLiveProbe"];
  /** Execution callers opt in after repository acquisition; planning, review, and merge remain unchanged. */
  refreshStaleBase?: boolean;
  /**
   * FNXC:Worktree 2026-10-29-11:28 (RUFU-805):
   * Forwarded to every per-repository leg. Omitting it preserves the historical `true`, so the
   * executor and the graph custom-node seam keep running the dependency bootstrap. Heartbeat
   * passes `false` because the acquisition contract forbids a heartbeat wake from installing.
   */
  runInitCommand?: boolean;
}

export interface AcquireWorkspaceRepoWorktreeOptions {
  repoRelPath: string;
  workspaceRootDir: string;
  task: Task;
  store: TaskStore;
  settings: Partial<Settings>;
  logger?: { log: (m: string) => void; warn: (m: string) => void; error?: (m: string) => void };
  secretsStore?: Pick<SecretsStore, "listEnvExportable">;
  audit?: Pick<RunAuditor, "git" | "filesystem">;
  runContext?: RunMutationContext;
  /** Test seam: inject the path-keyed exclusivity registry (defaults to the process singleton). */
  registry?: ActiveSessionRegistry;
  /**
   * Proves a foreign acquisition holder is still alive. Ambiguous/throwing probes
   * deliberately read live so a cache reclaim never steals a real critical section.
   */
  holderLiveProbe?: (holderTaskId: string, path: string) => boolean;
  runConfiguredCommand?: AcquireTaskWorktreeOptions["runConfiguredCommand"];
  ensureDependencyReadiness?: AcquireTaskWorktreeOptions["ensureDependencyReadiness"];
  taskEnv?: NodeJS.ProcessEnv;
  /**
   * FNXC:WorkspaceWorktree 2026-08-20-06:26:34: Revalidate caller-owned admission policy immediately
   * before worktree creation. The callback runs under the TaskStore's local mutex and durable task
   * advisory transaction lock.
   */
  validateTaskBeforeCreate?: (freshTask: Task) => Promise<void>;
  /** Explicit destination used by a workspace task-directory acquisition. */
  worktreePath?: string;
  /** Per-repository dependency-bootstrap gate; defaults to `true` when omitted. */
  runInitCommand?: boolean;
}

/*
FNXC:WorkspaceWorktree 2026-06-22-00:00:
`repoRelPath` is an exported, caller-trusted parameter that is joined onto `workspaceRootDir`.
An absolute path or a `..` escape (`../outside`) would resolve a worktree outside the workspace
root. Validate it is a normalized, relative, in-root path before resolving the absolute path.
*/
function assertInRootRepoRelPath(repoRelPath: string): void {
  assertWorkspaceRepoRelPath(repoRelPath);
}

/*
FNXC:WorkspaceWorktree 2026-08-20-07:02:
Both the caller snapshot and the task-locked re-read must apply the same remembered-worktree
liveness contract. Path existence alone is insufficient because a pruned or interrupted checkout
can leave a directory that is no longer a registered, usable git worktree.

FNXC:WorkspaceMemberRestore 2026-12-09-19:40 (RUFU-677 Step 3):
Exported so the restoration fence (SelfHealingManager.restoreWorkspaceMemberWorktrees) proves
"dead" with the SAME predicate acquisition uses to decide "re-acquiring". A second copy of this
rule is how a restore lane would start calling a live checkout dead — or the reverse.
*/
export async function isRememberedWorkspaceWorktreeLive(repoRootDir: string, worktreePath: string): Promise<boolean> {
  if (!existsSync(worktreePath)) return false;
  try {
    return (await classifyTaskWorktree(repoRootDir, worktreePath)).ok;
  } catch {
    return false;
  }
}

/**
 * Why a remembered workspace member checkout was or was not reusable, from a closed vocabulary the
 * card's History line, the log sentence, and the audit row all quote.
 */
export type RememberedMemberOutcome =
  | "usable"
  /** Drift was repaired by syncing the member to the recorded gitlink; the checkout is reused. */
  | "gitlink-synced"
  /**
   * The checkout holds commits the recorded gitlink lacks, or sits on a branch that must not be moved, so
   * the engine reuses it exactly where it stands. A reuse, never a failure: nothing was changed.
   */
  | "gitlink-drift-preserved"
  | "missing"
  | "unreadable"
  /** A gitlink with no checkout in it. Materializing belongs to RUFU-519 / RUFU-425, not to us. */
  | "member-uninitialized"
  /** The drift could not be repaired; re-acquiring would loop, so this names the terminal state. */
  | "gitlink-sync-failed"
  /** Ownership or readability could not be established: neither usable nor missing. */
  | "indeterminate";

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
The old probe asked one question of one repository and got the wrong answer for a gitlink member:
`classifyTaskWorktree(repoAbsPath, <taskWorktree>/<member>)`, where `repoAbsPath` is the member in the
ROOT checkout. Measured against real git, that administration (`<root>/.git/modules/<member>`) lists
exactly one entry, its own admin directory, and can NEVER list the task's member checkout, whose `.git`
points at `<root>/.git/worktrees/<worktree>/modules/<member>`. So a populated directory whose `git
status` is clean was reported `is missing/unusable`, the card re-acquired, `git worktree add` refused
because the SUPERPROJECT's own list does hold the task worktree on `fusion/<id>`, and the card looped -
measured twelve times for one card between 2026-09-26T18:47Z and 2026-09-27T21:21Z.

The probe now asks the member-identity seam WHO owns the checkout and only then what it is:
- `member-administration` keeps the pre-existing classifier call verbatim, so today's supported shape is
  byte-identical and RUFU-390's root-member reuse arm is untouched;
- `root-administration` is judged as a submodule checkout, and a HEAD that merely disagrees with the
  recorded gitlink is SYNCED rather than declared unusable - the checkout is populated and clean, and
  re-acquisition could never replace it anyway;
- a directory that walks up without a gitlink, an unreadable administration, or an uninitialized gitlink
  are named, never folded into "missing": each has a different remedy and none of them is a re-acquire.
*/
async function inspectRememberedWorkspaceMember(input: {
  repoRelPath: string;
  workspaceRootDir: string;
  repoAbsPath: string;
  worktreePath: string;
  /**
   * The lane directories the TASK says are its own, for the destructive-write proof. Never derived from
   * `worktreePath` - see `memberSyncLaneIsProven`.
   */
  taskLaneDirs: readonly string[];
}): Promise<{ outcome: RememberedMemberOutcome; identity: WorkspaceMemberIdentity; syncFromSha?: string }> {
  const resolveIdentity = () =>
    resolveWorkspaceMemberIdentity({
      memberPath: input.worktreePath,
      workspaceRootDir: input.workspaceRootDir,
      taskWorktreeDir: dirname(input.worktreePath),
    });
  let identity = await resolveIdentity();
  const verdict = classifyWorkspaceMemberIdentity(identity);
  const wrap = (outcome: RememberedMemberOutcome): { outcome: RememberedMemberOutcome; identity: WorkspaceMemberIdentity } => ({ outcome, identity });

  if (verdict.kind === "identity-settled") {
    if (!existsSync(input.worktreePath)) return wrap("missing");
    try {
      return wrap((await classifyTaskWorktree(input.repoAbsPath, input.worktreePath)).ok ? "usable" : "unreadable");
    } catch {
      return wrap("unreadable");
    }
  }
  if (verdict.kind === "usable") return wrap("usable");
  if (verdict.kind === "unusable") return wrap(verdict.detail);
  if (verdict.kind === "member-uninitialized") return wrap("member-uninitialized");
  if (verdict.kind === "indeterminate") return wrap("indeterminate");

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:24 (RUFU-379, code-review P0):
  A `gitlink`/HEAD disagreement is judged by DIRECTION before anything may move. `ahead` and `diverged`
  hold commits the recorded gitlink lacks, which is the NORMAL condition of a card that has committed
  inside a gitlink member (the merger refuses to stage a `160000` entry, RUFU-528's subject), and an
  attached HEAD names a branch that must not be moved out from under anyone. Those states are reused
  exactly where they stand; only a detached checkout that is purely BEHIND is synced, and the sync
  primitive refuses anything else a second time from inside itself. The pre-fix code synced on any
  inequality, so every dispatch after a task's first member commit checked that commit back out.

  The lane proof is asked against the lane directories the TASK says are its own (`taskLaneDirs`), not a
  directory derived from the stored `worktreePath`. Deriving it there was self-referential - the proof
  then asked "is this path inside the directory its own path claims it is in?", which a stored path
  pointing at the PRIMARY checkout (`<workspaceRoot>/<member>`) answers yes to, and the engine would have
  run `submodule update` in the developer's own checkout.
  */
  const gitlinkSha = identity.gitlinkSha;
  if (!gitlinkSha) return wrap("indeterminate");
  // The sha the sync is about to move the checkout away from, captured before anything can move it.
  const syncFromSha = identity.headSha;
  if (!(await memberSyncLaneIsProven({ memberPath: input.worktreePath, taskLaneDirs: input.taskLaneDirs, workspaceRootDir: input.workspaceRootDir }))) {
    return wrap("indeterminate");
  }
  const drift = await assessGitlinkDrift(input.worktreePath, gitlinkSha);
  if (!drift.syncSafe) return wrap("gitlink-drift-preserved");
  const synced = await syncMemberToRecordedGitlink({
    superprojectWorktreeDir: identity.repoDir,
    memberRelPath: identity.memberRelPath,
    memberPath: input.worktreePath,
    gitlinkSha,
    drift,
  });
  if (!synced.ok) return wrap("gitlink-sync-failed");
  // Post-condition: the repair only counts if the member now reports agreement, re-asked from disk.
  identity = await resolveIdentity();
  if (classifyWorkspaceMemberIdentity(identity).kind !== "usable") return wrap("gitlink-sync-failed");
  // The row names the sha the sync moved FROM, which the post-sync identity can no longer tell anyone.
  return { outcome: "gitlink-synced", identity, ...(syncFromSha ? { syncFromSha } : {}) };
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
The outcomes that have no automatic remedy, mapped to the code the card and the audit row carry. `missing`
and `unreadable` are absent from this map on purpose: they still re-acquire, because for those two the
re-acquire genuinely can succeed. The three below can never succeed by re-acquiring - that is exactly
what made the loop endless - so they terminate instead.
*/
const MEMBER_BLOCK_CODE: Partial<Record<RememberedMemberOutcome, WorkspaceMemberBlockCode>> = {
  "member-uninitialized": "workspace-member-uninitialized",
  indeterminate: "workspace-member-identity-indeterminate",
  "gitlink-sync-failed": "workspace-member-gitlink-sync-failed",
};

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-04:24 (RUFU-379, code-review P2):
`gitlink-drift-preserved` is absent from that map on purpose. A member whose checkout carries commits the
recorded gitlink lacks is not stuck - it is a submodule card doing its job while the recorded gitlink
lags behind it, the condition RUFU-528 exists to report at landing. Parking it would trade the P0 (a
rewind) for a new stall, and one audit row per dispatch per card would be exactly the per-dispatch noise
this card removes. Where the divergence actually lives is git; what the card must NOT do is keep
reporting a populated directory as missing.
*/

/*
FNXC:Workspace 2026-06-21-20:10:
Acquisition-time exclusivity owner key for the same-sub-repo lock (U2/KTD4). The
registry record is keyed by the sub-repo ABSOLUTE path and carries this distinct
ownerKey so it never collides with the executor's later "executor"/"step-session"
registration on the produced WORKTREE path.
*/
const WORKSPACE_REPO_ACQUIRE_OWNER_KEY = "workspace-repo-acquire";

export async function acquireWorkspaceRepoWorktree(
  opts: AcquireWorkspaceRepoWorktreeOptions,
): Promise<{ worktreePath: string; branch: string; baseCommitSha?: string; alreadyAcquired: boolean }> {
  const { repoRelPath, workspaceRootDir, task, store, settings, logger, secretsStore, audit, runContext, runConfiguredCommand, ensureDependencyReadiness, taskEnv, validateTaskBeforeCreate } = opts;
  const registry = opts.registry ?? activeSessionRegistry;
  const { join } = await import("node:path");

  // FNXC:WorkspaceWorktree 2026-06-22-00:00: reject absolute / `..`-escaping repo paths before resolving.
  assertInRootRepoRelPath(repoRelPath);
  const repoAbsPath = join(workspaceRootDir, repoRelPath);

  /*
  FNXC:WorkspaceMemberIdentity 2026-11-12-04:22 (RUFU-379, code-review P2):
  The lane roots a destructive member write has to prove itself against, taken from the task row and the
  layout rule - never from the stored member path. Both are offered because a legacy-layout card's members
  genuinely sit outside the canonical directory; `memberSyncLaneIsProven` refuses the workspace root
  itself, so the primary checkout can never be its own lane.
  */
  const taskLaneDirs = [
    ...new Set([resolveWorkspaceTaskWorktreeDir(workspaceRootDir, settings, task.id), ...(task.worktree ? [task.worktree] : [])]),
  ];

  let durableAcquireLease: WorkspaceLeaseHandle | undefined;
  let acquireLeaseLost = false;
  let acquireLeaseRenewalInFlight: Promise<void> | undefined;
  let acquireLeaseRenewalTimer: ReturnType<typeof setInterval> | undefined;

  const assertAcquireLeaseLive = (): void => {
    if (acquireLeaseLost) {
      throw new WorkspacePreparationError(repoRelPath, "acquire", "durable workspace acquire lease renewal was lost");
    }
  };

  /*
  FNXC:WorkspaceWorktree 2026-06-22-00:00:
  A remembered per-repo worktree is only reusable if it still exists and is a registered git
  worktree. A pruned/deleted worktree path would otherwise be reported as "ready" without the
  resume/classification checks that `acquireTaskWorktree` runs on the singular path. Verify the
  remembered path passes the same liveness check (existence + git work-tree classification);
  if it is dead, drop it and fall through to re-acquire a fresh worktree.
  */
  const existing = task.workspaceWorktrees?.[repoRelPath];
  /*
  FNXC:WorkspacePathMigration 2026-12-12-22:59 (RUFU-569):
  A project path migration leaves the persisted member path pointing into the abandoned root while the
  project record answers for the new one. The ONE decision core owns (RUFU-537's classifier through the
  RUFU-569 facts builder) decides it HERE, before any reuse: a stale entry is never reused
  (`alreadyAcquired`), never honoured as a location, and never deleted — the next acquisition
  re-derives the member path from the current root and rewrites the entry inside the acquiring
  transaction. `repo-root-missing` is deliberately NOT stale (RUFU-567's class; RUFU-379 forbids an
  acquire loop over a clone that is not there), and an entry with no persisted path at all is
  "never acquired", which the ordinary creation path already handles.
  */
  const memberPathDecision = existing
    ? classifyWorkspaceMemberWorktreePath({
        rootDir: workspaceRootDir,
        taskId: task.id,
        repoRelPath,
        persistedPath: existing.worktreePath,
        settings,
      })
    : undefined;
  const staleMemberRepair = memberPathDecision?.stale ? memberPathDecision : undefined;
  /*
  The repair destination: the classifier's re-anchor target when the current root already derives a real
  checkout, otherwise the current-root-derived member path. Nothing is created or adopted at the stale
  path itself, and nothing under the OLD root is ever removed, moved, or pruned by this code — deleting
  the old workspace is an operator decision taken after the rows are repointed.
  */
  const staleRepairTargetPath = staleMemberRepair
    ? staleMemberRepair.verdict.anchorPath
      ?? resolveWorkspaceRepoWorktreePath(resolveWorkspaceTaskWorktreeDir(workspaceRootDir, settings, task.id), repoRelPath)
    : undefined;
  /*
  The effective destination for creation/adoption: the stale repair destination wins over the caller's
  `opts.worktreePath`, which a legacy-layout caller may legitimately leave undefined (the layout gate in
  `acquireWorkspaceTaskWorktrees` also derives the current-root path per stale entry, so both sites agree).
  */
  const effectiveWorktreePath = staleMemberRepair ? staleRepairTargetPath : opts.worktreePath;
  if (existing && staleMemberRepair) {
    await store.logEntry(
      task.id,
      `Workspace member ${repoRelPath} records a worktree outside the current project root (stale project-path migration): re-acquiring at the current-root-derived location instead of honouring the stored path`,
      `${existing.worktreePath} -> ${staleRepairTargetPath}`,
      runContext,
    );
  } else if (existing) {
    /*
    FNXC:Workspace 2026-06-21-20:10:
    Idempotency across (taskId, repo): a re-acquire of an already-acquired sub-repo
    returns the persisted entry verbatim — no second identity-guard install, no
    re-capture of the base SHA, no second exclusivity registration.
    */
    const remembered = await inspectRememberedWorkspaceMember({
      repoRelPath,
      workspaceRootDir,
      repoAbsPath,
      worktreePath: existing.worktreePath,
      taskLaneDirs,
    });
    if (remembered.outcome === "usable" || remembered.outcome === "gitlink-synced" || remembered.outcome === "gitlink-drift-preserved") {
      if (remembered.outcome === "gitlink-synced") {
        // The repair that replaced the false "unusable" verdict, so the fix's success is countable and
        // not only its failure. Best-effort: telemetry must never be what fails an acquisition, and the
        // row carries shas and the configured member name only - never paths and never git stderr.
        try {
          await emitBoundedRunAudit(store, {
            taskId: task.id,
            agentId: "workspace-acquire",
            runId: runContext?.runId ?? generateSyntheticRunId("workspace-acquire", task.id),
            domain: "git",
            mutationType: "worktree:workspace-member-gitlink-synced",
            target: repoRelPath,
            metadata: {
              taskId: task.id,
              repoRelPath,
              from: remembered.syncFromSha ?? remembered.identity.headSha ?? "unknown",
              to: remembered.identity.gitlinkSha ?? "unknown",
            },
          });
        } catch (auditErr) {
          logger?.warn(`${task.id}: failed to audit gitlink sync for ${repoRelPath}: ${formatError(auditErr).message}`);
        }
      }
      return { ...existing, alreadyAcquired: true };
    }
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
    The `is missing/unusable` sentence is reserved for the two states that name it. It previously fired
    for a gitlink member that was populated and status-clean, which is how a card spent twelve dispatches
    chasing a directory that was never missing.
    */
    if (remembered.outcome === "missing" || remembered.outcome === "unreadable") {
      logger?.warn(`${task.id}: remembered workspace worktree for ${repoRelPath} is missing/unusable (${existing.worktreePath}); re-acquiring`);
      await store.logEntry(task.id, `Remembered workspace worktree for ${repoRelPath} is no longer usable; re-acquiring`, existing.worktreePath, runContext);
    } else {
      /*
      FNXC:WorkspaceRootMember 2026-12-12-05:37 (RUFU-379 merge, RUFU-568 reconciliation):
      A non-re-acquirable outcome is still a REUSE when a LIVE registered worktree already holds the
      task's working branch in the registry the member resolves through: the creation path's reuse
      arms below repoint the member entry there with no `git worktree add`, which is exactly the
      state this park exists NOT to freeze (RUFU-568's SANE-480 shape: an uninitialized member
      resolves through the parent, and the parent's registry holds the lane). The probe mirrors the
      two creation-path arms — the root arm asks the workspace root's registry, the member-claim
      arm asks the member's resolved registry and requires the holder to exist on disk — so this
      escape only opens when one of those arms would actually repoint. When no live claim exists
      the park below runs byte-identically, which is RUFU-379's bounded terminal state.
      */
      const workingBranch = resolveTaskWorkingBranchWithOrigin(task).branch;
      const membership = await resolveWorkspaceRootMembership(repoAbsPath, workspaceRootDir);
      let liveClaimHolder: string | undefined;
      if (membership.kind === "workspace-root-repository") {
        liveClaimHolder = await findWorktreeHoldingBranch(workspaceRootDir, workingBranch);
      }
      if (
        !liveClaimHolder &&
        (membership.kind === "member-repository" ||
          (membership.kind === "workspace-root-repository" && membership.sharesRootCommonDir))
      ) {
        const holderPath = await findWorktreeHoldingBranch(repoAbsPath, workingBranch);
        if (holderPath && existsSync(holderPath)) liveClaimHolder = holderPath;
      }
      if (!liveClaimHolder) {
        /*
         * One bounded, named, audited terminal state replaces the silent per-dispatch loop. The freeze
         * keeps column, steps, worktree, and branch so Retry resumes instead of restarting, and the throw
         * afterwards tells the caller preparation genuinely failed — in that order, so the card is frozen
         * whatever the caller does with the error.
         */
        const code = MEMBER_BLOCK_CODE[remembered.outcome] ?? "workspace-member-identity-indeterminate";
        const blockMessage = await parkWorkspaceMemberBlock(store, {
          taskId: task.id,
          repoRelPath,
          code,
          identity: remembered.identity,
          runContext,
        });
        logger?.warn(`${task.id}: workspace member ${repoRelPath} blocked (${code}); ${blockMessage}`);
        throw new WorkspaceMemberBlockedError(repoRelPath, code, blockMessage);
      }
    }
  }

  /*
  FNXC:WorkspaceWorktree 2026-08-23-06:25:
  The durable acquire lease is the sole cross-process admission authority. It is
  renewed while legitimate preparation runs; the local registry is only a derived
  same-process guard and must never outlive a lost or released lease.
  */
  try {
    const acquireWorkspaceLease = (store as Partial<TaskStore>).acquireWorkspaceLease;
    /*
    FNXC:Workspace 2026-08-15-08:47:
    Production TaskStore instances always expose the durable API. Structural
    in-memory test stores predate it and remain single-process fixtures, so they
    retain the registry fast path; a present API that errors still fails closed.
    */
    if (typeof acquireWorkspaceLease === "function") {
      const claim = await acquireWorkspaceLease.call(store, {
        leaseKey: `repo:${repoRelPath}`,
        kind: "acquire",
        owner: { taskId: task.id, nodeId: resolveEngineNodeId(), incarnationId: resolveEngineIncarnationId() },
        leaseMs: 5 * 60_000,
      });
      if (claim.outcome === "conflict") {
        throw new WorkspaceRepoAcquireBusyError(repoRelPath, claim.conflict.taskId, task.id);
      }
      durableAcquireLease = claim.handle;
      const renewWorkspaceLease = (store as Partial<TaskStore>).renewWorkspaceLease;
      if (typeof renewWorkspaceLease === "function") {
        const renew = async (): Promise<void> => {
          if (!durableAcquireLease || acquireLeaseLost) return;
          try {
            const renewed = await renewWorkspaceLease.call(store, durableAcquireLease, 5 * 60_000);
            if (!renewed) throw new Error("Workspace acquire lease renewal was refused");
            durableAcquireLease = renewed;
          } catch {
            acquireLeaseLost = true;
          }
        };
        acquireLeaseRenewalTimer = setInterval(() => {
          if (!acquireLeaseRenewalInFlight) {
            acquireLeaseRenewalInFlight = renew().finally(() => { acquireLeaseRenewalInFlight = undefined; });
          }
        }, 60_000);
        acquireLeaseRenewalTimer.unref?.();
      }
    }
  } catch (error) {
    if (error instanceof WorkspaceRepoAcquireBusyError) throw error;
    // The database is authoritative for cross-node claims; unknown must never degrade to no holder.
    throw new WorkspaceRepoAcquireBusyError(repoRelPath, "durable-workspace-lease", task.id);
  }

  /*
  FNXC:Workspace 2026-06-22-09:00:
  Run best-effort observability (task log + audit) for the NON-FATAL post-acquire
  steps without letting their own awaited writes escape. logEntry/audit can throw
  (DB hiccup, audit sink failure); an unsuppressed throw inside a non-fatal catch
  would re-escalate guard/base-capture failures into fatal acquisition errors that
  strand the already-created worktree. Mirrors the busy-path swallow above.
  */
  const safeObserve = async (fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (obsErr) {
      logger?.warn(
        `${task.id}: workspace acquisition observability failed (suppressed): ${obsErr instanceof Error ? obsErr.message : String(obsErr)}`,
      );
    }
  };

  /*
  FNXC:Workspace 2026-06-21-20:10:
  Same-sub-repo exclusivity (KTD4): register the sub-repo absolute path in the
  path-keyed activeSessionRegistry BEFORE acquiring so two concurrent workspace
  tasks contending for the SAME sub-repo are serialized. This is not a task-lifetime
  reservation: it protects only `git worktree add`, so independent task worktrees remain
  concurrent after acquisition. The entry is keyed by
  the sub-repo path with a distinct ownerKey so it does not collide with the
  executor's later session registration on the produced worktree path. We release
  it once acquisition completes (success or failure) — it guards the acquisition
  critical section, not the whole task lifetime.
  */
  /*
  FNXC:WorkspaceWorktree 2026-08-23-06:25:
  Keep the local check/register decision synchronous (F9), but make it a derived
  cache gate. The durable lease has already decided cross-process admission; this
  guard only prevents two same-process calls interleaving in this JavaScript turn.
  A missing or throwing liveness probe is deliberately live/fail-closed.
  */
  const holderLiveProbe = (holderTaskId: string, path: string): boolean => {
    try {
      return opts.holderLiveProbe?.(holderTaskId, path) ?? executingTaskLock.has(holderTaskId);
    } catch {
      return true;
    }
  };
  let registryClaim = acquireActiveSessionPath(registry, repoAbsPath, {
    taskId: task.id,
    kind: "workspace-repo-acquire",
    ownerKey: WORKSPACE_REPO_ACQUIRE_OWNER_KEY,
  }, {
    holderLiveProbe,
    restrictReclaimToKind: "workspace-repo-acquire",
  });

  /*
  FNXC:WorkspaceWorktree 2026-08-23-06:51 (FN-179):
  A successful durable acquire lease proves that any same-kind local entry is a
  stale cache, even when its liveness probe is conservatively LIVE. Never let the
  cache veto the authority; retain the cross-kind land fence so acquire cannot
  clobber a live merge claim on the same repository path.
  */
  if (durableAcquireLease && registryClaim.action === "contended" && registryClaim.holderKind === "workspace-repo-acquire") {
    const staleHolderTaskId = registryClaim.holderTaskId;
    const staleAgeMs = registryClaim.ageMs;
    registry.unregisterPath(repoAbsPath);
    registryClaim = acquireActiveSessionPath(registry, repoAbsPath, {
      taskId: task.id,
      kind: "workspace-repo-acquire",
      ownerKey: WORKSPACE_REPO_ACQUIRE_OWNER_KEY,
    }, {
      holderLiveProbe,
      restrictReclaimToKind: "workspace-repo-acquire",
    });
    void emitBoundedRunAudit(store, {
      taskId: task.id,
      agentId: runContext?.agentId ?? "workspace-acquire",
      runId: runContext?.runId ?? generateSyntheticRunId("workspace-acquire", task.id),
      domain: "git",
      mutationType: "worktree:workspace-repo-acquire-reclaimed",
      target: repoRelPath,
      metadata: { taskId: task.id, repoRelPath, holderTaskId: staleHolderTaskId, ageMs: staleAgeMs, outcome: "lease-authority" },
    });
  }
  if (registryClaim.action === "contended") {
    const err = new WorkspaceRepoAcquireBusyError(repoRelPath, registryClaim.holderTaskId, task.id);
    try {
      const message = `sub-repo ${repoRelPath} is being acquired by ${registryClaim.holderTaskId}; serializing concurrent workspace acquisition`;
      logger?.warn(`${task.id}: ${message}`);
      await store.logEntry(task.id, message, undefined, runContext);
      await audit?.git({
        type: "worktree:workspace-repo-acquire-busy",
        target: repoAbsPath,
        metadata: { repoRelPath, holderTaskId: registryClaim.holderTaskId, requestingTaskId: task.id },
      });
    } catch {
      // best-effort observability only — never mask the busy error
    }
    if (durableAcquireLease) await store.releaseWorkspaceLease(durableAcquireLease).catch(() => undefined);
    throw err;
  }

  try {
    /*
    FNXC:Workspace 2026-08-15-04:28:
    No persisted intermediate state may make a workspace task read as single-repo. Dashboard
    `isWorkspaceTask`, self-healing sweeps, and executor `hadAssignedWorktree` all read this row,
    so suppress singular persistence as well as stripping the helper's in-memory task copy.

    FNXC:WorkspaceWorktree 2026-06-21-19:05:
    Workspace mode acquires one worktree per sub-repo for a single task. `acquireTaskWorktree`
    is single-repo: it reads `task.worktree`/`task.branch` to decide resume-vs-fresh. Passing the
    live task through means a later repo can reuse the first repo's worktree. Clear singular fields
    on the copy so every sub-repo acquires freshly; per-repo state is `task.workspaceWorktrees`.
    */
    /*
    FNXC:Workspace 2026-08-20-00:56:
    executionStartBranch belongs to the root-repository dependency chain and can be a fusion/fn-*
    sibling absent from this sub-repo. Resolve task.baseBranch per repo instead, then overwrite the
    copied task's start point so acquireTaskWorktree never forwards that sibling ref to git worktree add.
    */
    let acquisitionResult: { worktreePath: string; branch: string; baseCommitSha?: string; alreadyAcquired: boolean } | undefined;
    let baseResolution: Awaited<ReturnType<typeof resolveWorkspaceRepoBaseBranch>> | undefined;
    const deferredTaskMutations: Array<() => Promise<unknown>> = [];
    let mergeError: unknown;
    try {
      /*
      FNXC:WorkspaceRootMember 2026-09-28-08:41 (RUFU-390):
      A member that resolves to the WORKSPACE ROOT repository is not a sub-repository: git walked up
      from `<root>/<member>` to `<root>`, so creating this member's worktree would ask the root
      repository for a SECOND worktree on `fusion/<id>` — the branch the task already occupies. Git
      refuses that (`Branch fusion/<id> is already checked out at <path>`) and every workspace lane
      then fails identically: 42 saneca cards carry `Workspace repository preparation failed for
      saneca during acquire`, 26 sit `in-review` with a verdict-less Code Review row plus an
      `in-review-stall-deadlock` park, and the board moved once per 40 minutes.

      One branch can live in exactly one worktree, so the member entry is repointed at the registered
      worktree that already holds the branch — an idempotent reuse with no `git worktree add`, which is
      also what landing already expected: root-repo work has always landed from the task's own
      root-repository worktree (measured: `workspaceWorktrees.saneca.landedSha` on landed cards).
      When NOTHING holds the branch the ordinary creation path below runs untouched, and every member
      that is its own repository takes neither branch — byte-identical to today.
      */
      /*
      FNXC:WorkspaceRootMember 2026-12-10-23:50 (RUFU-568):
      The membership probe is now awaited once and shared by both reuse arms below: the RUFU-390
      root arm and the new member-claim arm classify the same member, so one probe keeps them from
      disagreeing and costs the creation path nothing extra.
      */
      const membership = await resolveWorkspaceRootMembership(repoAbsPath, workspaceRootDir);
      if (membership.kind === "workspace-root-repository") {
        const workingBranch = resolveTaskWorkingBranchWithOrigin(task).branch;
        const holderPath = await findWorktreeHoldingBranch(workspaceRootDir, workingBranch);
        if (holderPath) {
          await store.mergeWorkspaceWorktreeEntry(task.id, repoRelPath, {
            worktreePath: holderPath,
            branch: workingBranch,
          });
          await safeObserve(async () => {
            await store.logEntry(
              task.id,
              `Workspace member ${repoRelPath} is the workspace root repository, not a sub-repository: reusing the registered worktree that already holds ${workingBranch} (${holderPath}) instead of creating a second worktree of the same branch`,
              undefined,
              runContext,
            );
            await emitBoundedRunAudit(store, {
              taskId: task.id,
              agentId: runContext?.agentId ?? "workspace-acquire",
              runId: runContext?.runId ?? generateSyntheticRunId("workspace-acquire", task.id),
              domain: "git",
              mutationType: "worktree:workspace-root-member-reused",
              target: repoRelPath,
              metadata: { taskId: task.id, repoRelPath, outcome: "reused-registered-worktree" },
            });
          });
          logger?.warn(
            `${task.id}: workspace member ${repoRelPath} resolves to the workspace root repository; reusing ${holderPath} (${workingBranch})`,
          );
          return {
            worktreePath: holderPath,
            branch: workingBranch,
            baseCommitSha: existing?.baseCommitSha,
            alreadyAcquired: true,
          };
        }
      }
      /*
      FNXC:WorkspaceRootMember 2026-12-10-23:50 (RUFU-568):
      A member that is a submodule (or otherwise carries a gitdir pointer) can hold the task's
      working branch as a LIVE registered worktree at the primary checkout's submodule path — the
      saneca SANE-480 evidence shows that claim carrying 22 task-attributed commits. RUFU-390's
      root arm cannot see it (the member is not the root repository), so `git worktree add` used
      to refuse with "Branch fusion/<id> is already checked out at <submodule path>" and the
      refusal framed the lane as unregistered foreign residue. One branch lives in exactly one
      worktree: ask the member's own resolved registry (the submodule's when initialized, the
      parent's when the member resolves through it) which live worktree already holds the branch,
      and repoint the member entry there — an idempotent reuse with no `git worktree add`.

      The existsSync filter is deliberate: a registered path that is gone is RUFU-561's stale-
      registration adoption case, never repointed here. When this arm declines (no holder, dead
      path, probe failure) the creation path below runs byte-identical to before.
      */
      if (
        membership.kind === "member-repository" ||
        (membership.kind === "workspace-root-repository" && membership.sharesRootCommonDir)
      ) {
        const workingBranch = resolveTaskWorkingBranchWithOrigin(task).branch;
        const holderPath = await findWorktreeHoldingBranch(repoAbsPath, workingBranch);
        if (holderPath && existsSync(holderPath)) {
          const supersededLanePath =
            opts.worktreePath ??
            resolveWorkspaceRepoWorktreePath(
              resolveWorkspaceTaskWorktreeDir(workspaceRootDir, settings, task.id),
              repoRelPath,
            );
          await store.mergeWorkspaceWorktreeEntry(task.id, repoRelPath, {
            worktreePath: holderPath,
            branch: workingBranch,
          });
          await safeObserve(async () => {
            await store.logEntry(
              task.id,
              `Workspace member ${repoRelPath} is a member repository whose task branch ${workingBranch} is already claimed by a live worktree (${holderPath}): repointing the member entry from the superseded lane path ${supersededLanePath} instead of refusing acquisition`,
              undefined,
              runContext,
            );
            await emitBoundedRunAudit(store, {
              taskId: task.id,
              agentId: runContext?.agentId ?? "workspace-acquire",
              runId: runContext?.runId ?? generateSyntheticRunId("workspace-acquire", task.id),
              domain: "git",
              mutationType: "worktree:workspace-root-member-reused",
              target: repoRelPath,
              metadata: { taskId: task.id, repoRelPath, outcome: "reused-member-claim" },
            });
          });
          logger?.warn(
            `${task.id}: workspace member ${repoRelPath} holds a live lane claim under a member repository; reusing ${holderPath} (${workingBranch})`,
          );
          return {
            worktreePath: holderPath,
            branch: workingBranch,
            baseCommitSha: existing?.baseCommitSha,
            alreadyAcquired: true,
          };
        }
      }
      await store.mergeWorkspaceWorktreeEntry(
        task.id,
        repoRelPath,
        async (freshTask) => {
          /*
          FNXC:WorkspaceWorktree 2026-08-20-06:26:34: The per-repository lock is already held.
          mergeWorkspaceWorktreeEntry adds the TaskStore's in-process mutex and PostgreSQL task
          advisory transaction lock, the same lock lifecycle moves use. Revalidate after both locks
          are held, then keep them through creation and persistence. The acquisition helper normally
          logs through TaskStore and may request metadata cleanup; defer those lock-taking mutations
          until this callback releases the non-reentrant task lock.
          */
          const callbackStore = new Proxy(store, {
            get(target, property) {
              if (property === "logEntry") {
                return async (...args: Parameters<TaskStore["logEntry"]>): Promise<void> => {
                  deferredTaskMutations.push(() => store.logEntry(...args));
                };
              }
              if (property === "updateTask") {
                return async (...args: Parameters<TaskStore["updateTask"]>): Promise<void> => {
                  const [id, patch] = args;
                  if (id !== task.id) throw new Error(`Workspace acquisition attempted to mutate unexpected task ${id}`);
                  deferredTaskMutations.push(() => store.updateTask(...args));
                  Object.assign(freshTask, patch);
                };
              }
              if (property === "pauseTask") {
                return async (...args: Parameters<TaskStore["pauseTask"]>): Promise<Task> => {
                  const [id, paused] = args;
                  if (id !== task.id) throw new Error(`Workspace acquisition attempted to pause unexpected task ${id}`);
                  deferredTaskMutations.push(() => store.pauseTask(...args));
                  Object.assign(freshTask, { paused });
                  return freshTask;
                };
              }
              const value = Reflect.get(target, property, target);
              if (typeof value !== "function") return value;
              if (property === "getTask") return value.bind(target);
              // FN-9295: listTaskOverlapWaits is a read-only method needed by the overlap resume
              // context during worktree acquisition. It does not mutate state, so it is safe to
              // forward while the task lock is held.
              if (property === "listTaskOverlapWaits") return value.bind(target);
              /*
              FNXC:WorkspaceWorktree 2026-11-04-01:55 (RUFU-373):
              The three overlap-wait PERSISTENCE methods are the restricted seam's known-unsupported set: each
              takes the same-task advisory lock this callback already holds. Handing out `undefined` instead of a
              throwing stub is deliberate — it is the honest absence signal the overlap gate reads to choose
              deferred persistence, so the per-repository analysis and its refusals run exactly as the singular
              lane's do. A throwing stub made the workspace lane fail before it could analyse anything.
              */
              if (property === "reconcileTaskOverlapWaits" || property === "claimTaskOverlapWait" || property === "completeTaskOverlapWait") {
                return undefined;
              }
              /*
              FNXC:WorkspaceWorktree 2026-08-20-07:02:
              The acquisition callback holds a non-reentrant task lock. Forwarding a newly added
              TaskStore method by default could silently reintroduce same-task deadlock, so only the
              audited read seam is forwarded and every other method fails closed until classified.
              */
              return async (): Promise<never> => {
                throw new Error(`Workspace acquisition cannot call unsupported TaskStore method ${String(property)} while the task lock is held`);
              };
            },
          }) as TaskStore;

          const concurrentExisting = freshTask.workspaceWorktrees?.[repoRelPath];
          if (concurrentExisting) {
            /*
            FNXC:WorkspacePathMigration 2026-12-12-22:59 (RUFU-569):
            The same stale decision, re-asked under the transaction lock. A concurrent writer that left a
            stale pointer gets the repair, never the reuse; a concurrent writer that already repaired the
            entry (now in-root) takes the ordinary reuse path, which is what makes the repair idempotent.
            */
            const concurrentDecision = classifyWorkspaceMemberWorktreePath({
              rootDir: workspaceRootDir,
              taskId: freshTask.id,
              repoRelPath,
              persistedPath: concurrentExisting.worktreePath,
              settings,
            });
            if (!concurrentDecision?.stale) {
              const concurrentRemembered = await inspectRememberedWorkspaceMember({
                repoRelPath,
                workspaceRootDir,
                repoAbsPath,
                worktreePath: concurrentExisting.worktreePath,
                taskLaneDirs,
              });
              if (concurrentRemembered.outcome === "usable" || concurrentRemembered.outcome === "gitlink-synced" || concurrentRemembered.outcome === "gitlink-drift-preserved") {
                acquisitionResult = { ...concurrentExisting, alreadyAcquired: true };
                return concurrentExisting;
              }
            }
          }

          await validateTaskBeforeCreate?.(freshTask);
        const resolvedBase = await resolveWorkspaceRepoBaseBranch({
      mode: "acquire",
      repoRootDir: repoAbsPath,
      repoRelPath,
      task: freshTask,
      settings,
      logger,
    });
        baseResolution = resolvedBase;
    /*
    FNXC:WorkspaceBranches 2026-08-20-03:38:
    FN-9161 uses one explicit operator branch in every workspace repository.
    Keep only that branch through the singular-worktree isolation copy; derived
    and canonical assignments retain the existing per-repository behavior.
    */
    const workspaceWorkingBranch = resolveTaskWorkingBranchWithOrigin(freshTask);
    /*
    FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
    Release the stale holder from the administration that OWNS its registration, before the create.

    `git worktree prune` reconciles only the store it runs in, so pruning the root checkout's member
    directory can never clear a registration held by the enclosing superproject's per-worktree
    administration - and that is the registration blocking `git worktree add` for a gitlink member with
    `Branch fusion/<id> is already checked out at <path>`. Every resolved administration is pruned
    explicitly; indeterminate ownership refuses the release outright, because a release that cannot name
    its owner cannot prove it is not destroying another lane.

    Prune is the chosen primitive, not a forced `worktree remove`: prune only drops registrations whose
    working tree is genuinely gone, so a member that still holds content keeps it and the create refusal
    stays honest instead of becoming silent data loss.
    */
    const releaseMemberPath = effectiveWorktreePath
      ?? resolveWorkspaceRepoWorktreePath(resolveWorkspaceTaskWorktreeDir(workspaceRootDir, settings, freshTask.id), repoRelPath);
    const releaseTargets = await resolveMemberReleaseTargets({
      memberPath: releaseMemberPath,
      workspaceRootDir,
      taskWorktreeDir: taskLaneDirs.find((laneDir) => existsSync(laneDir)) ?? dirname(releaseMemberPath),
    });
    if (!releaseTargets.ok) {
      throw new WorkspaceMemberReleaseRefusedError(repoRelPath, releaseMemberPath, releaseTargets.reason);
    }
    for (const target of releaseTargets.targets) {
      await pruneWorktreeAdminEntries({
        rootDir: target.adminRepoDir,
        auditor: audit,
        reason: "workspace-member-release",
        target: target.worktreePath,
        logger,
      });
    }
    const result = await acquireTaskWorktree({
      task: {
        ...freshTask,
        worktree: effectiveWorktreePath,
        branch: workspaceWorkingBranch.origin === "operator-supplied" ? workspaceWorkingBranch.branch : undefined,
        executionStartBranch: resolvedBase.branch,
      },
      suppressSingularWorktreePersist: true,
      workspaceContext: { workspaceRootDir, repoRelPath },
      forceWorktreePath: Boolean(effectiveWorktreePath),
      rootDir: repoAbsPath,
      store: callbackStore,
      // FNXC:Workspace 2026-07-07-08:40 (FN-7360 regression — strip shared branch overrides for per-repo start-point):
      // FN-7360 pinned fresh task worktree creation to `resolveIntegrationBranch(rootDir, settings)`
      // when no executionStartBranch is present, so new branches never inherit an ambient root HEAD.
      // For a workspace sub-repo, `settings` carries the SHARED project integrationBranch/baseBranch;
      // honoring it resolves a branch absent from this sub-repo and fails `git worktree add` with
      // "invalid reference". Keep both overrides stripped: the per-repository resolver above
      // has already verified this repo's base and supplies it as executionStartBranch.
      settings: { ...settings, integrationBranch: undefined, baseBranch: undefined },
      logger,
      secretsStore,
      audit,
      runContext,
      runConfiguredCommand,
      ensureDependencyReadiness,
      taskEnv,
      /*
      FNXC:Worktree 2026-10-29-11:28 (RUFU-805):
      This was hardcoded `true`, so the only workspace callers were execution-shaped ones and the flag
      never mattered. A heartbeat wake is the first workspace caller that must NOT install, and it
      supplies no `ensureDependencyReadiness` — with the constant in place the workspace arm would
      have run dependency readiness per leg (real install commands, a 600 s budget each) against the
      documented contract that heartbeat runs never install. `?? true` keeps every existing caller
      byte-identical.
      */
      runInitCommand: opts.runInitCommand ?? true,
    });

    /*
    FNXC:Workspace 2026-06-21-22:30:
    F3 — post-acquire steps are NON-FATAL. Once acquireTaskWorktree has created the
    on-disk worktree, a failure of the identity-guard install or the base-SHA capture
    must NOT strand that worktree (the previous catch re-threw, leaving the worktree
    orphaned while the exclusivity entry released). The worktree is usable without the
    identity guard, and an undefined baseCommitSha is already an accepted state. Only a
    failure of acquireTaskWorktree ITSELF fails the acquisition. Each step is wrapped to
    log a warning (and emit the existing failure audit event) but CONTINUE.
    */

    /*
    FNXC:Workspace 2026-06-21-20:10:
    Identity guard (single-repo parity): acquireTaskWorktree above runs WITHOUT a
    createWorktree override, so the default native backend installs NO identity
    hooks for a sub-repo worktree. Install the same guard the executor installs for
    single-repo tasks (executor.ts identity-guard call), passing the SAME settings
    args (commitMsgHookEnabled / taskPrefix / first taskAttributionTrailerName) so a
    commit on a non-fusion/<id> branch is refused inside every sub-repo worktree too.
    */
    try {
      await installTaskWorktreeIdentityGuard({
        worktreePath: result.worktreePath,
        taskId: task.id,
        expectedBranch: result.branch,
        projectId: resolveProjectNamespace(store),
        commitMsgHookEnabled: settings.commitMsgHookEnabled,
        taskPrefix: settings.taskPrefix,
        taskAttributionTrailerName: settings.taskAttributionTrailerNames?.[0],
        commitAuthorEnabled: settings.commitAuthorEnabled,
        commitAuthorName: settings.commitAuthorName,
        commitAuthorEmail: settings.commitAuthorEmail,
      });
    } catch (guardErr) {
      // FNXC:Workspace 2026-06-21-22:30: F3 — identity-guard install is non-fatal; worktree is usable without it.
      // FNXC:Workspace 2026-06-22-00:00: the non-fatal logEntry/audit are themselves best-effort — if either throws
      // (e.g. a DB write hiccup) it must NOT promote this non-fatal guard failure into a fatal acquisition failure.
      // Swallow logging errors so acquisition continues (matching the F6 busy-path defensive wrap above).
      const message = guardErr instanceof Error ? guardErr.message : String(guardErr);
      logger?.warn(`${task.id}: identity-guard install failed for sub-repo ${repoRelPath} (non-fatal): ${message}`);
      // FNXC:Workspace 2026-06-22-09:00: the observability writes (store.logEntry / audit.git)
      // are themselves awaited and can throw; an unwrapped throw here would escape the catch
      // and re-escalate this deliberately NON-FATAL step into a fatal acquisition error,
      // stranding the already-created worktree. Suppress observability failures via safeObserve.
      await safeObserve(async () => {
        await callbackStore.logEntry(task.id, `Workspace sub-repo identity-guard install failed for ${repoRelPath} (non-fatal): ${message}`, undefined, runContext);
        await audit?.git({
          type: "worktree:workspace-repo-acquire-failed",
          target: repoAbsPath,
          metadata: { repoRelPath, taskId: task.id, error: message, stage: "identity-guard" },
        });
      });
    }

    /*
    FNXC:Workspace 2026-06-21-20:10:
    Per-repo base SHA (KTD3): capture against the same verified per-repository base used to
    create this worktree. This keeps the fork point and contamination anchor aligned while the
    resolver retains the FN-7360 fallback to this repo's own integration branch.
    */
    let baseCommitSha: string | undefined;
    try {
      baseCommitSha = await resolveCapturedBaseCommitSha(result.worktreePath, logger, resolvedBase.branch);
    } catch (baseErr) {
      // FNXC:Workspace 2026-06-21-22:30: F3 — base-SHA capture is non-fatal; an undefined baseCommitSha is an accepted state.
      // FNXC:Workspace 2026-06-22-00:00: guard the best-effort logEntry/audit so a logging throw cannot promote this
      // non-fatal capture failure into a fatal acquisition failure (parity with the F6 busy-path defensive wrap).
      const message = baseErr instanceof Error ? baseErr.message : String(baseErr);
      logger?.warn(`${task.id}: base-SHA capture failed for sub-repo ${repoRelPath} (non-fatal): ${message}`);
      // FNXC:Workspace 2026-06-22-09:00: same non-fatal contract as the identity-guard catch —
      // the awaited observability writes must not re-escalate a non-fatal base-capture failure.
      await safeObserve(async () => {
        await callbackStore.logEntry(task.id, `Workspace sub-repo base-SHA capture failed for ${repoRelPath} (non-fatal): ${message}`, undefined, runContext);
        await audit?.git({
          type: "worktree:workspace-repo-acquire-failed",
          target: repoAbsPath,
          metadata: { repoRelPath, taskId: task.id, error: message, stage: "base-sha-capture" },
        });
      });
    }

    /*
    FNXC:Workspace 2026-08-15-07:51:
    F5 Phase B is implemented by mergeWorkspaceWorktreeEntry: its advisory-locked,
    per-key database merge retains sibling sub-repo entries across concurrent processes.
    Do not restore a wholesale workspaceWorktrees update here; that reopens the silent
    sibling-clobber race which leaves an on-disk worktree invisible to workspace landing.
    */
    /*
    FNXC:Workspace 2026-08-15-04:28:
    F10 — this is the one durable acquisition-state write. The helper suppresses every earlier
    singular assignment, so null worktree/branch are an idempotent defensive re-assertion rather
    than cleanup after a visible pollution window. A failed write leaves the row unchanged and
    never makes dashboard workspace rendering, self-healing, or executor dispatch read it as
    single-repo.
    */
        assertAcquireLeaseLive();
        /*
        FNXC:WorkspacePathMigration 2026-12-12-22:59 (RUFU-569):
        The stale-pointer repair rewrites the LOCATION only. `branch` and `baseCommitSha` are pinned to
        the recorded values and `landedSha` is never in the patch, so the key-merging entry write keeps
        them byte-identical: a stale path says nothing about the branch's history (SANE-480 — zero commits
        over a parent in ONE member proves nothing about siblings), and a base that is genuinely gone
        from the new clone is the evidence lane's honest `member-base-unresolvable` floor, not a reason
        to overwrite the recorded fact here.
        */
        const effectiveBaseCommitSha = staleMemberRepair && existing?.baseCommitSha !== undefined
          ? existing.baseCommitSha
          : baseCommitSha;
        acquisitionResult = {
          worktreePath: result.worktreePath,
          branch: result.branch,
          baseCommitSha: effectiveBaseCommitSha,
          alreadyAcquired: false,
        };
        return {
          worktreePath: result.worktreePath,
          branch: result.branch,
          baseCommitSha: effectiveBaseCommitSha,
          /*
          FNXC:BranchBaseIdentity 2026-09-13-00:20:
          RUFU-231 (Mission defect 1): the per-repository entry previously recorded
          `baseBranch` only when a base was explicitly REQUESTED, leaving default-based
          workspace cards without any recorded base identity — the same un-auditable wedge
          state that made the RUFU-217 zero-own-commit card undiagnosable. Record the
          RESOLVED per-repo base ref on every acquisition; `baseBranchFallbackFrom` keeps
          the parity field that names the original requested ref when the resolver fell back.
          */
          baseBranch: resolvedBase.branch,
          ...(resolvedBase.fallbackReason && resolvedBase.requested
            ? { baseBranchFallbackFrom: resolvedBase.requested }
            : {}),
        };
        },
        {
          clearSingularWorktree: true,
          /*
          FNXC:WorkspaceWorktree 2026-08-23-08:12:
          The callback's earlier check cannot fence an interval renewal that loses its lease
          while the persist transaction awaits I/O. Re-check at the transaction's existing
          lifecycle-validation seam immediately before the fresh-row update publishes this entry.
          */
          validateBeforePersist: async (current) => {
            assertAcquireLeaseLive();
            await validateTaskBeforeCreate?.(current);
          },
        },
      );
    } catch (error) {
      mergeError = error;
    }
    let deferredMutationError: unknown;
    try {
      for (const mutation of deferredTaskMutations) await mutation();
    } catch (error) {
      deferredMutationError = error;
    }
    if (mergeError) {
      /*
      FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
      A release that refused because no administration could be named as the owner is the same terminal
      class as an unresolvable identity, and it is parked HERE rather than inside the creation callback:
      that callback holds a non-reentrant task lock and forwards only audited read seams, so a park that
      writes `updateTask` from in there would deadlock the very acquisition it is trying to end.
      */
      if (mergeError instanceof WorkspaceMemberReleaseRefusedError) {
        const blockMessage = await parkWorkspaceMemberBlock(store, {
          taskId: task.id,
          repoRelPath,
          code: "workspace-member-release-refused",
          identity: await resolveWorkspaceMemberIdentity({
            memberPath: mergeError.memberPath,
            workspaceRootDir,
            taskWorktreeDir: dirname(mergeError.memberPath),
          }),
          runContext,
        });
        logger?.warn(`${task.id}: workspace member ${repoRelPath} release refused; ${blockMessage}`);
      }
      if (acquisitionResult && !acquisitionResult.alreadyAcquired) {
        await removeWorktree({
          rootDir: repoAbsPath,
          worktreePath: acquisitionResult.worktreePath,
          settings,
          reason: RemovalReason.WorkspaceAcquireRollback,
          taskId: task.id,
          force: true,
        }).catch((cleanupError: unknown) => {
          logger?.warn(`${task.id}: failed to roll back rejected workspace acquisition at ${acquisitionResult?.worktreePath}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`);
        });
      }
      throw mergeError;
    }
    if (deferredMutationError) throw deferredMutationError;
    if (!acquisitionResult) {
      throw new Error(`Workspace sub-repo acquisition for ${repoRelPath} completed without a durable result`);
    }
    if (acquisitionResult.alreadyAcquired) return acquisitionResult;
    if (!baseResolution) {
      throw new Error(`Workspace sub-repo acquisition for ${repoRelPath} completed without a base resolution`);
    }
    /*
    FNXC:WorkspacePathMigration 2026-12-12-22:59 (RUFU-569):
    One audit row per repaired entry, through the EXISTING `worktree:pin-rederived` event with the new
    closed `workspace-member-acquire` source (vocabulary declared beside the union in util/run-audit.ts).
    No new mutationType, no docs/run-audit.md table row, no extra metadata keys, and no paths in the row —
    the old and derived paths live on the task log line written above. Best-effort: a dead or hanging
    audit sink must never fail an acquisition that already succeeded.
    */
    if (staleMemberRepair && existing && acquisitionResult.worktreePath !== existing.worktreePath) {
      await safeObserve(async () => {
        await emitBoundedRunAudit(store, {
          taskId: task.id,
          agentId: runContext?.agentId ?? "workspace-acquire",
          runId: runContext?.runId ?? generateSyntheticRunId("workspace-acquire", task.id),
          domain: "git",
          mutationType: "worktree:pin-rederived",
          target: repoRelPath,
          metadata: { taskId: task.id, source: "workspace-member-acquire" },
        });
      });
    }
    await recordWorkspaceBaseBranchDecision({
      store,
      audit,
      task,
      repoRelPath,
      repoAbsPath,
      resolution: baseResolution,
      stage: "acquire",
      runContext,
    });

    assertAcquireLeaseLive();
    return acquisitionResult;
  } catch (err) {
    /*
    FNXC:Workspace 2026-06-21-20:10:
    Acquisition failure must surface an error and leave an audit trail (no swallowed
    stall): persist the failure as an audit event + task log, then re-throw so the
    caller observes the failure rather than silently proceeding with an unacquired
    sub-repo.
    */
    if (!(err instanceof WorkspaceRepoAcquireBusyError)) {
      // FNXC:Workspace 2026-06-22-00:00: wrap the failure logEntry/audit so a throw here cannot replace the ORIGINAL
      // acquisition `err` the caller must observe — losing it would mask the real cause and the re-throw below would
      // surface a logging error instead. Best-effort observability; `err` is always re-thrown.
      const message = err instanceof Error ? err.message : String(err);
      logger?.error?.(`${task.id}: workspace sub-repo acquisition failed for ${repoRelPath}: ${message}`);
      // FNXC:Workspace 2026-06-22-09:30: the fatal-path observability writes must use safeObserve
      // for the same reason as the non-fatal catches — an unsuppressed throw from logEntry/audit
      // would replace `err` as the propagated rejection, so a store/audit hiccup could surface a
      // non-WorkspaceRepoAcquireBusyError to callers whose `instanceof` type checks then misfire.
      // The original acquisition `err` (line below) is the contract; observability is best-effort.
      await safeObserve(async () => {
        await store.logEntry(task.id, `Workspace sub-repo acquisition failed for ${repoRelPath}: ${message}`, undefined, runContext);
        await audit?.git({
          type: "worktree:workspace-repo-acquire-failed",
          target: repoAbsPath,
          metadata: { repoRelPath, taskId: task.id, error: message },
        });
      });
    }
    if (err instanceof WorkspaceRepoAcquireBusyError || err instanceof WorkspacePreparationError) throw err;
    /*
    FNXC:TaskBaseResolution 2026-09-16-02:35 (RUFU-245):
    A diverged-base refusal is an operator decision, not a broken sub-repo. It must reach the
    executor/heartbeat classifiers as its own type (they key the no-budget-refusal branch on it), so it
    passes through unwrapped; the generic `WorkspacePreparationError` wrap below would leave only its
    message text for callers to pattern-match. The repo is already named in the message, the log entry
    above, and the audit row's `repoRelPath`.
    */
    if (isTaskBranchBaseDivergedError(err)) throw err;
    throw new WorkspacePreparationError(
      repoRelPath,
      "acquire",
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    if (acquireLeaseRenewalTimer) clearInterval(acquireLeaseRenewalTimer);
    await acquireLeaseRenewalInFlight?.catch(() => undefined);
    /*
    FNXC:Workspace 2026-06-21-20:10:
    Release the acquisition-time exclusivity entry only when WE hold it. The busy-path
    throw above does NOT enter this try (it short-circuits before registerPath), so a
    serialized loser never unregisters the winner's entry.
    */
    const held = registry.lookupByPath(repoAbsPath);
    if (held && held.taskId === task.id && held.ownerKey === WORKSPACE_REPO_ACQUIRE_OWNER_KEY) {
      registry.unregisterPath(repoAbsPath);
    }
    if (durableAcquireLease) {
      await store.releaseWorkspaceLease(durableAcquireLease).catch((releaseError: unknown) => {
        logger?.warn(`${task.id}: durable workspace acquire lease release refused: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`);
      });
    }
  }
}

/*
FNXC:Workspace 2026-06-21-20:10:
Thrown when a second workspace task tries to acquire a sub-repo already inside
another task's acquisition critical section (KTD4). Distinct from generic
acquisition failures so the caller (and tests) can tell "serialized, retry later"
apart from "this sub-repo is broken".
*/
/*
 * FNXC:WorkspacePreparation 2026-08-21-19:39:
 * A Git/base-ref failure while acquiring a workspace repository is environment preparation,
 * not a reviewer/provider failure. Preserve the repository and original Git cause so graph
 * routing can recover without spending a model retry budget.
 */
export class WorkspacePreparationError extends Error {
  constructor(
    public readonly repoRelPath: string,
    public readonly stage: "acquire",
    public readonly causeMessage: string,
  ) {
    super(`Workspace repository preparation failed for ${repoRelPath} during ${stage}: ${causeMessage}`);
    this.name = "WorkspacePreparationError";
  }
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
A release whose owning administration cannot be named is REFUSED, never attempted. Guessing a store for
`worktree prune`/`worktree remove` either no-ops (and the create refusal returns next dispatch) or
releases a registration belonging to someone else. It extends WorkspacePreparationError so every caller
that already understands a failed workspace preparation keeps understanding this one, and carries the
machine-readable reason the bounded terminal state and the audit row quote.
*/
export class WorkspaceMemberReleaseRefusedError extends WorkspacePreparationError {
  constructor(
    repoRelPath: string,
    public readonly memberPath: string,
    public readonly refusalReason: "indeterminate-ownership",
  ) {
    super(repoRelPath, "acquire", `member checkout ${memberPath} release refused: ${refusalReason}`);
    this.name = "WorkspaceMemberReleaseRefusedError";
  }
}

/*
FNXC:WorkspaceMemberIdentity 2026-11-12-03:26 (RUFU-379):
Thrown only AFTER the card has already been parked, so the freeze survives whatever the caller does with
the error. This is the named, bounded end of the loop: the same state produces the same code, and the
card is paused rather than re-dispatched, so one terminal row replaces the twelve identical lines.
*/
export class WorkspaceMemberBlockedError extends WorkspacePreparationError {
  constructor(
    repoRelPath: string,
    public readonly blockCode: WorkspaceMemberBlockCode,
    causeMessage: string,
  ) {
    super(repoRelPath, "acquire", causeMessage);
    this.name = "WorkspaceMemberBlockedError";
  }
}

export class WorkspaceRepoAcquireBusyError extends Error {
  constructor(
    public readonly repoRelPath: string,
    public readonly holderTaskId: string,
    public readonly requestingTaskId: string,
  ) {
    super(`workspace sub-repo ${repoRelPath} acquisition is in progress for task ${holderTaskId}`);
    this.name = "WorkspaceRepoAcquireBusyError";
  }
}

/**
 * FNXC:WorkspaceRootRouting 2026-08-19-12:15:
 * A workspace task needs a complete durable per-repository worktree set before any planning,
 * execution, or review session starts. Acquire/reuse only the declared repositories, register each
 * real sub-repository path, and return one deterministic coordinator cwd; never synthesize a root
 * worktree or use the non-Git workspace directory as a session fallback.
 */
export async function acquireWorkspaceTaskWorktrees(
  opts: AcquireWorkspaceTaskWorktreesOptions,
): Promise<{ task: Task; taskWorktreeDir: string }> {
  const repoRelPaths = [...new Set(opts.workspaceConfig.repos.map((repo) => repo.trim()).filter(Boolean))].sort();
  if (repoRelPaths.length === 0) {
    throw new Error(`Workspace task ${opts.task.id} has no configured repositories`);
  }

  let current = await normalizeWorkspaceTaskRouting(opts.store, opts.task.id);
  const hasLandedRepository = Object.values(current.workspaceWorktrees ?? {}).some((entry) => Boolean(entry.landedSha));
  const currentRepositories = [...new Set((current.repositoryScope?.repositories ?? []).map((repo) => repo.trim()).filter(Boolean))].sort();
  const needsScopeSync = JSON.stringify(currentRepositories) !== JSON.stringify(repoRelPaths)
    || current.repositoryScope?.state !== "confirmed"
    || current.repositoryScope?.confirmedBy !== "workspace";
  if (!hasLandedRepository && needsScopeSync) {
    const replacement = {
      repositories: repoRelPaths,
      state: "confirmed" as const,
      confirmedBy: "workspace" as const,
      confirmedAt: new Date().toISOString(),
      revision: Math.max(1, current.repositoryScope?.revision ?? 1),
    };
    const updateScope = (opts.store as Partial<TaskStore>).updateTaskRepositoryScope;
    // Production stores always expose the durable replacement writer. Structural test stores from
    // pre-FN-258 keep acquisition routing observable by carrying the derived scope in memory.
    current = typeof updateScope === "function"
      ? await updateScope.call(opts.store, current.id, replacement)
      : { ...current, repositoryScope: replacement };
  }
  // Validate a durable remediation target without allowing it to choose session cwd.
  resolveWorkspaceReviewRemediationRepository(current, repoRelPaths);
  const taskWorktreeDir = resolveWorkspaceTaskWorktreeDir(opts.workspaceRootDir, opts.settings, current.id);
  const legacyLayout = isLegacyWorkspaceWorktreeLayout(current, taskWorktreeDir);
  if (!legacyLayout) await mkdir(taskWorktreeDir, { recursive: true });

  for (const repoRelPath of repoRelPaths) {
    /*
    FNXC:WorkspacePathMigration 2026-12-12-22:59 (RUFU-569):
    Per-entry layout truth. `legacyLayout` is a task-level `.some()`, so a task carrying one out-of-root
    entry would otherwise hand EVERY member `worktreePath: undefined` + `forceWorktreePath: false` and
    derive the `<member>/.fusion/worktrees/<task>` shape RUFU-561 records as "178 member branch refs
    carrying no checkout". A stale entry gets the current-root-derived path here; `acquireWorkspaceRepoWorktree`
    applies the same decision for callers that reach it directly, and prefers the classifier's re-anchor
    target when the current root already derives a real checkout.
    */
    const persistedMemberPath = current.workspaceWorktrees?.[repoRelPath]?.worktreePath;
    const memberPathDecision = persistedMemberPath
      ? classifyWorkspaceMemberWorktreePath({
          rootDir: opts.workspaceRootDir,
          taskId: current.id,
          repoRelPath,
          persistedPath: persistedMemberPath,
          settings: opts.settings,
        })
      : undefined;
    const acquired = await acquireWorkspaceRepoWorktree({
      repoRelPath,
      workspaceRootDir: opts.workspaceRootDir,
      task: current,
      store: opts.store,
      settings: opts.settings,
      logger: opts.logger,
      secretsStore: opts.secretsStore,
      audit: opts.audit,
      runContext: opts.runContext,
      registry: opts.registry,
      holderLiveProbe: opts.holderLiveProbe,
      runConfiguredCommand: opts.runConfiguredCommand,
      ensureDependencyReadiness: opts.ensureDependencyReadiness,
      taskEnv: opts.taskEnv,
      worktreePath: (!legacyLayout || memberPathDecision?.stale)
        ? resolveWorkspaceRepoWorktreePath(taskWorktreeDir, repoRelPath)
        : undefined,
      runInitCommand: opts.runInitCommand,
    });
    opts.addActiveWorktree?.(opts.task.id, acquired.worktreePath);
    current = await opts.store.getTask(opts.task.id);
  }

  if (opts.refreshStaleBase) {
    const refreshed = await refreshWorkspaceRepoWorktreeBases({
      task: current,
      workspaceRootDir: opts.workspaceRootDir,
      repoRelPaths,
      store: opts.store,
      settings: opts.settings,
      logger: opts.logger,
      audit: opts.audit,
      runContext: opts.runContext,
    });
    current = refreshed.task;
  }

  if (legacyLayout) {
    // FNXC:WorkspaceWorktree 2026-08-22-22:05: In-flight legacy tasks keep their
    // persisted positional session root so one task never straddles layouts.
    const legacySessionRoot = opts.workspaceConfig.repos
      .map((repoRelPath) => current.workspaceWorktrees?.[repoRelPath]?.worktreePath)
      .find((path): path is string => typeof path === "string" && path.length > 0);
    if (!legacySessionRoot) throw new Error(`Legacy workspace task ${current.id} has no acquired repository worktree`);
    return { task: current, taskWorktreeDir: legacySessionRoot };
  }
  return { task: current, taskWorktreeDir };
}
