/**
 * STAS-286 — which git repository a card's lane belongs to, and what the
 * executor must conclude about that lane, in one place.
 *
 * A card may declare `targetRepository`: an absolute path to a repository that
 * is NOT the board project's own checkout, where the card's scope files
 * actually live. Three decisions must then agree, or a correctly provisioned
 * lane is destroyed downstream:
 *
 *   1. provisioning anchors the lane inside the declared repository;
 *   2. the executor's worktree-liveness gate measures containment against it;
 *   3. the finish-time workspace invariant measures against it.
 *
 * Measuring 2 or 3 against the board checkout instead is exactly STAS-259's
 * symptom: the lane lands in the declared repository, containment says
 * "outside the worktrees dir", the gate nulls `worktree`/`branch`/`sessionFile`
 * and requeues, and the card loops. So the containment/gate readers below take
 * the PROJECT ROOT plus the TASK and resolve the effective root themselves — a
 * caller structurally cannot hand them a pre-resolved root and re-introduce the
 * mismatch. When a card declares nothing, the effective root is the project
 * checkout verbatim and every reader here is a behavioral no-op.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import type { Settings, Task, TaskStore } from "@fusion/core";
import { canonicalizePath, classifyTaskWorktree, describeRegisteredWorktrees, detectNestedWorktreeRoot, detectGitRepository, isInsideWorktreesDir } from "./worktree-pool.js";
import { resolveWorktreesDir } from "./worktree-paths.js";
import type { GitAuditInput } from "../util/run-audit.js";

type TaskUpdatePatch = Parameters<TaskStore["updateTask"]>[1];

/** The only task fields this module reads; keeps the seam usable from gate, executor, and tests. */
export type TargetRepositoryDeclaration = {
  readonly id?: string;
  readonly targetRepository?: string | null;
};

/** A workspace-shaped task owns its own routing, so a declaration must not steer it. */
export type TargetRepositoryRoutingContext = {
  readonly workspaceContext?: unknown;
  readonly logger?: { warn?: (message: string) => void };
};

/**
 * The effective repository root for a card: the declared target when there is
 * one, the board project's checkout otherwise.
 *
 * Pure path arithmetic — no `git rev-parse --show-toplevel`, no filesystem
 * probe — so the hot undeclared path costs nothing and a gate can never hang on
 * a vanished target: a dead declared repository makes the lane's own git
 * commands fail, and the gate reports THAT rather than substituting the project
 * root. Availability is proven (loudly) once, at provisioning.
 */
export function resolveTaskRepositoryRoot(
  task: TargetRepositoryDeclaration,
  projectRootDir: string,
): string {
  return declaredTargetRepository(task, projectRootDir) ?? projectRootDir;
}

/**
 * The declaration that actually changes routing. A blank declaration and a
 * declaration equal to the project root are both no-ops (the latter would
 * otherwise make a plain single-repo card look cross-repo purely because the
 * operator typed the path it already had).
 */
function declaredTargetRepository(
  task: TargetRepositoryDeclaration,
  projectRootDir: string,
): string | null {
  const declared = task.targetRepository?.trim();
  if (!declared) return null;
  if (withoutTrailingSeparator(declared) === withoutTrailingSeparator(projectRootDir.trim())) return null;
  return declared;
}

function withoutTrailingSeparator(path: string): string {
  return path.length > 1 ? path.replace(/[/\\]+$/, "") : path;
}

/**
 * The root acquisition must provision into, plus the fail-loud refusals that
 * belong at the provisioning boundary rather than in a gate.
 *
 * A relative or home-relative declaration is refused instead of being silently
 * joined onto the project root: that silent join is the STAS-259 symptom
 * re-disguised (a lane in the board checkout while a different path sits on the
 * card). A workspace task is routed by its own per-repository map, so a
 * declaration there is ignored with a warning rather than honoured halfway.
 *
 * Returns the project root for the undeclared case — the unchanged behavior.
 */
export function resolveProvisioningRepositoryRoot(
  task: TargetRepositoryDeclaration,
  projectRootDir: string,
  context: TargetRepositoryRoutingContext = {},
): string {
  const declared = declaredTargetRepository(task, projectRootDir);
  if (!declared) return projectRootDir;
  if (context.workspaceContext) {
    context.logger?.warn?.(
      `${task.id ?? "task"}: targetRepository ${JSON.stringify(declared)} is ignored for a workspace task — workspace routing owns per-repository lanes (STAS-286).`,
    );
    return projectRootDir;
  }
  if (!isAbsolute(declared) || declared.includes("~")) {
    /*
     * FNXC:CrossRepoProvisioning 2026-12-13-07:30 (RUFU-847): the relative-declaration refusal is
     * the same class as the unusable-target refusals — it carries the closed code so the
     * acquisition chokepoint can log it on the card and emit the bounded audit row identically,
     * and the named `TARGET_REPOSITORY_REFUSED:` prefix so the lane can recognize the park class
     * (the TASK_BASE_DIVERGED: / BLOCKED: convention). The message keeps the "absolute path"
     * phrase its callers and tests match on.
     */
    throw new TargetRepositoryUnavailableError(
      task.id ?? "task",
      declared,
      `the declaration must be an absolute path (got ${JSON.stringify(declared)}); refusing to provision the lane in the project checkout while a different path is declared on the card`,
      "relative-declaration",
    );
  }
  return declared;
}

/**
 * The closed refusal vocabulary of the cross-repo declaration. Each value names WHY the declared
 * repository cannot host the lane; the refused path itself never rides the audit row (it lives on
 * the card's History line, where the operator reads it).
 */
export type TargetRepositoryRefusalCode =
  | "worktrees-dir-escapes-target"
  | "missing-directory"
  | "not-a-git-repository"
  | "git-probe-unknown"
  | "relative-declaration";

/** Raised when a declared target cannot host the lane. Never falls back to the project checkout. */
export class TargetRepositoryUnavailableError extends Error {
  constructor(
    readonly taskId: string,
    readonly declaredPath: string,
    readonly reason: string,
    /** The closed refusal code carried on the bounded audit row. */
    readonly refusalCode: TargetRepositoryRefusalCode = "not-a-git-repository",
  ) {
    super(
      `TARGET_REPOSITORY_REFUSED: Task ${taskId} declares targetRepository ${JSON.stringify(declaredPath)} which cannot host its lane: ${reason}. Refusing to anchor the lane in the project checkout instead.`,
    );
    this.name = "TargetRepositoryUnavailableError";
  }
}

/** A refusal with both its closed code and its operator-facing detail sentence. */
export type TargetRepositoryRefusal = {
  readonly code: TargetRepositoryRefusalCode;
  readonly detail: string;
};

/**
 * Why a declared cross-repo target cannot host the lane, or null when it can.
 *
 * Two refusals: the target itself (missing directory, not a git repository or
 * worktree, or an environmental git failure such as a dubious-ownership abort),
 * and the mixed-ownership layout — a configured `worktreesDir` that expands to
 * an absolute path would put a cross-repo lane's LANE directory under the board
 * project while its `.git` administration lives in the declared target, which
 * is a lane no cleanup, containment, or reservation path owns coherently. The
 * default relative layout (and every `{repo}` expansion) follows the target and
 * stays consistent, so it is not refused.
 */
export async function describeTargetRepositoryRefusal(
  declaredPath: string,
  settings: Pick<Settings, "worktreesDir"> | undefined,
): Promise<string | null> {
  const refusal = await describeTargetRepositoryRefusalWithCode(declaredPath, settings);
  return refusal?.detail ?? null;
}

/*
 * FNXC:CrossRepoProvisioning 2026-12-13-07:30 (RUFU-847): the same decision WITH its closed code.
 * The audit row may carry only the fixed enum (ids/fixed-enums-only contract), while the card's
 * History line carries the detail sentence with the refused path named in it — one decision, two
 * carriers, and the code can never drift from the sentence because both come from this one reader.
 */
export async function describeTargetRepositoryRefusalWithCode(
  declaredPath: string,
  settings: Pick<Settings, "worktreesDir"> | undefined,
): Promise<TargetRepositoryRefusal | null> {
  if (configuredWorktreesDirEscapesRepository(settings)) {
    return {
      code: "worktrees-dir-escapes-target",
      detail:
        `settings.worktreesDir is configured as ${JSON.stringify(settings?.worktreesDir)}, which expands to an absolute path outside the declared target — ` +
        "a cross-repo card would get a lane directory in one repository and git administration in another. Use a project-relative worktreesDir (or leave it unset) for cards that declare targetRepository.",
    };
  }
  if (!existsSync(declaredPath)) return { code: "missing-directory", detail: "the directory does not exist" };
  const detection = await detectGitRepository(declaredPath);
  if (detection.status === "repo") return null;
  if (detection.status === "not-repo") return { code: "not-a-git-repository", detail: `the directory is not a git repository or worktree (${detection.stderr})` };
  return { code: "git-probe-unknown", detail: `git could not confirm it is a repository (${detection.reason})` };
}

/** True when the CONFIGURED value expands to an absolute path (literal or `~`-rooted). */
function configuredWorktreesDirEscapesRepository(settings: Pick<Settings, "worktreesDir"> | undefined): boolean {
  const configured = settings?.worktreesDir?.trim();
  if (!configured) return false;
  return isAbsolute(configured.replace(/^~(?=$|[\\/])/, homedir()));
}

/* -------------------------------------------------------------------------- */
/* Executor worktree-liveness gate                                            */
/* -------------------------------------------------------------------------- */

/** What the liveness gate concluded about a lane. Writes are the caller's, driven by this. */
export type WorktreeLivenessVerdict =
  | { ok: true; observedWorktreeRealpath: string; reanchorRoot?: string }
  | {
      ok: false;
      failure: string;
      failureReason: string | null;
      classification: string | null;
      observedWorktreeRealpath: string;
      expected: string;
      registeredPaths: string[];
    };

/**
 * Decide whether a provisioned lane is real and usable, measured against the
 * repository the lane was provisioned IN.
 *
 * This is the read side of the executor's preflight gate. The failure it
 * prevents is specific: containment keyed to the board project's checkout
 * reports a correctly anchored cross-repo lane as `outside_worktrees_dir`, and
 * the executor's response to that verdict destroys a good lane and requeues the
 * card. So the evaluator resolves the effective root from (project root, task)
 * itself, exactly like the containment readers it shares with acquisition and
 * the completion invariant.
 *
 * A lane that is genuinely missing, a repository root, outside the managed
 * worktrees directory, or an unregistered/incomplete checkout still fails: the
 * measurement point moves, the verdicts do not get softer.
 */
export async function evaluateTaskWorktreeLiveness(input: {
  task: TargetRepositoryDeclaration & { id?: string };
  projectRootDir: string;
  settings: Pick<Settings, "worktreesDir"> | undefined;
  worktreePath: string;
  /** Resuming a session in an existing lane: its shape must be re-verified. */
  isResume: boolean;
  /** The lane pre-existed this run without a session file: its shape must be verified. */
  shouldGate: boolean;
}): Promise<WorktreeLivenessVerdict> {
  const repoRoot = resolveTaskRepositoryRoot(input.task, input.projectRootDir);
  const expectedRoot = canonicalizePath(repoRoot);

  let observedWorktreeRealpath: string;
  let failure: string | null = null;
  try {
    observedWorktreeRealpath = canonicalizePath(input.worktreePath);
    if (observedWorktreeRealpath === expectedRoot) failure = "realpath_matches_repo_root";
  } catch (error) {
    observedWorktreeRealpath = `unresolvable:${input.worktreePath}`;
    failure = `unresolvable_worktree:${error instanceof Error ? error.message : String(error)}`;
  }

  if (!failure && !isInsideWorktreesDir(repoRoot, input.worktreePath, input.settings)) failure = "outside_worktrees_dir";

  let failureReason: string | null = null;
  let classification: string | null = null;
  let reanchorRoot: string | undefined;
  if (!failure && (input.isResume || input.shouldGate)) {
    const shape = await classifyTaskWorktree(repoRoot, input.worktreePath);
    if (!shape.ok) {
      const reanchor = await detectNestedWorktreeRoot(repoRoot, input.worktreePath, input.settings);
      if (reanchor.reanchored) {
        reanchorRoot = reanchor.root;
      } else {
        classification = shape.classification;
        failureReason = shape.reason;
        failure = `not_usable_task_worktree:${shape.classification}`;
      }
    }
  }

  if (!failure) return { ok: true, observedWorktreeRealpath, ...(reanchorRoot ? { reanchorRoot } : {}) };

  const expected = `${resolveWorktreesDir(repoRoot, input.settings)}/* (usable, registered)`;
  let registeredPaths: string[] = [];
  try {
    registeredPaths = (await describeRegisteredWorktrees(repoRoot)).canonicalized;
  } catch {
    registeredPaths = [];
  }
  return { ok: false, failure, failureReason, classification, observedWorktreeRealpath, expected, registeredPaths };
}

/* -------------------------------------------------------------------------- */
/* Executor worktree-liveness failure effects                                 */
/* -------------------------------------------------------------------------- */

/** A liveness verdict that destroys the lane reference and requeues or fails the card. */
type LivenessFailureVerdict = Extract<WorktreeLivenessVerdict, { ok: false }>;

/** Every durable/observable consequence the failure path produces, injected so a test can record them. */
export type WorktreeLivenessFailureSinks = {
  updateTask: (taskId: string, patch: TaskUpdatePatch) => Promise<unknown>;
  logEntry: (message: string) => Promise<unknown>;
  moveTask: (taskId: string, column: string) => Promise<unknown>;
  resolveRequeueColumn: () => Promise<string>;
  markSelfRequeued: (taskId: string) => void;
  persistTokenUsage: (taskId: string) => Promise<void>;
  recordGitAudit: (event: GitAuditInput) => Promise<void>;
  onError?: (task: Task, error: Error) => void;
  logError: (message: string) => void;
  logInfo: (message: string) => void;
};

/**
 * Apply the executor's response to a failed liveness verdict: log it loudly,
 * record structured evidence when the classification says why, then either
 * null the lane references and requeue to the ready lane, or — once the requeue
 * budget is spent — fail the card. Re-anchor persistence and its audit stay
 * with the executor because they only happen on the success path.
 *
 * This is the write side of the same gate. It lives beside the verdict
 * evaluator for one reason: a test must be able to drive the real writes and
 * record their ABSENCE for a lane the gate should have accepted. Verdict-only
 * coverage of this branch proves nothing about the null-and-requeue that made
 * STAS-259 loop.
 */
export async function applyTaskWorktreeLivenessFailure(
  input: {
    task: Task;
    verdict: LivenessFailureVerdict;
    /** The lane path as persisted on the card when the gate rejected it. */
    worktreePath: string;
    maxRequeues: number;
    sinks: WorktreeLivenessFailureSinks;
  },
): Promise<void> {
  const { task, verdict, worktreePath, maxRequeues, sinks } = input;

  const visibleRegistered = verdict.registeredPaths.slice(0, 10);
  const registeredSuffix = verdict.registeredPaths.length > 10
    ? `, … +${verdict.registeredPaths.length - 10} more`
    : "";
  const registeredSection = ` — registered=[${visibleRegistered.join(", ")}${registeredSuffix}]`;
  const reasonSection = verdict.failureReason ? ` (${verdict.failureReason})` : "";
  const failureMessage = `worktree liveness assertion failed: ${verdict.failure}${reasonSection} — observed=${worktreePath} (${verdict.observedWorktreeRealpath}), expected=${verdict.expected}${registeredSection}`;

  sinks.logError(`${task.id}: ${failureMessage}`);
  await sinks.logEntry(failureMessage);

  const priorRequeues = task.taskDoneRetryCount ?? 0;
  const nextRequeueCount = priorRequeues + 1;
  const terminalAction = priorRequeues < maxRequeues ? "requeue-todo" : "park-in-review";
  const isRepoRootCollision = verdict.failure === "realpath_matches_repo_root";
  const auditClassification = verdict.classification ?? (isRepoRootCollision ? "repo-root" : null);
  const auditReason = verdict.failureReason ?? (isRepoRootCollision ? "worktree path realpath matches the project root, not a task worktree" : null);

  /*
   * FNXC:WorktreeLiveness 2026-06-21-11:10:
   * Defense in depth: if provisioning ever hands the repository root to this
   * gate, emit evidence that separates the invalid checkout path from the
   * normal git registered-worktree snapshot and the configured pattern.
   */
  if (auditClassification) {
    await sinks.recordGitAudit({
      type: "worktree:incomplete-detected",
      target: worktreePath,
      metadata: {
        classification: auditClassification,
        reason: auditReason ?? undefined,
        source: "executor-liveness-gate",
        taskId: task.id,
        retryCount: nextRequeueCount,
        maxRetries: maxRequeues,
        terminalAction,
        observed: worktreePath,
        observedRealpath: verdict.observedWorktreeRealpath,
        expected: verdict.expected,
        registered: visibleRegistered,
        registeredTotal: verdict.registeredPaths.length,
        registeredContainsObserved: verdict.registeredPaths.includes(verdict.observedWorktreeRealpath),
        invalidCheckoutPath: isRepoRootCollision ? "repo-root" : undefined,
        expectedPatternExcludesRepoRoot: isRepoRootCollision,
      },
    });
  }

  if (priorRequeues < maxRequeues) {
    /*
    RUFU-1131 (2026-12-19, Step 3 target): this patch nulls the checkout pointers ahead of the
    rebound. Production routes the requeue through the containment seam, which now RETAINS a
    governed card in its own lane — so nulling `worktree`/`branch` here destroys the identity of a
    checkout whose branch may still hold unlanded commits. Step 3 gates this wipe behind the
    tri-state unmerged-work proof; until then it stays visible here as a named target, not a
    silent one.
    */
    await sinks.updateTask(task.id, {
      status: "queued",
      error: null,
      worktree: null,
      branch: null, branchWriteOrigin: "engine" as const,
      sessionFile: null,
      taskDoneRetryCount: nextRequeueCount,
      paused: false,
      pausedByAgentId: null,
    });
    await sinks.logEntry(
      /*
      RUFU-1131 (2026-12-19): the rebound seam retains a governed card in its own lane, so this
      narration claims a fresh execution session, not a move to todo.
      */
      `${failureMessage} — requeued for a fresh execution session immediately (${nextRequeueCount}/${maxRequeues})`,
    );
    sinks.markSelfRequeued(task.id);
    await sinks.moveTask(task.id, await sinks.resolveRequeueColumn());
    sinks.logInfo(`✗ ${task.id} worktree liveness failed — requeued for a fresh execution session (${nextRequeueCount}/${maxRequeues})`);
  } else {
    await sinks.updateTask(task.id, {
      status: "failed",
      error: failureMessage,
      worktree: null,
      branch: null, branchWriteOrigin: "engine" as const,
      sessionFile: null,
      paused: false,
      pausedByAgentId: null,
    });
    await sinks.logEntry(`${failureMessage} — execution failed after worktree liveness retry budget was exhausted`);
    await sinks.persistTokenUsage(task.id);
    sinks.logInfo(`✗ ${task.id} worktree liveness failed`);
  }

  sinks.onError?.(task, new Error(failureMessage));
}
