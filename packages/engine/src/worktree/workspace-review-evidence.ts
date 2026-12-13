import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { classifyWorkspaceMemberWorktreePath, type WorkspaceMemberWorktreePathDecision, type Settings, type Task } from "@fusion/core";
import { isSamePath } from "./lane-legs.js";
import { resolveWorkspaceRepoBaseBranch } from "./workspace-base-branch.js";
import {
  computeReviewDiffFingerprint,
  REVIEW_DIFF_GIT_MAX_BUFFER_BYTES,
  REVIEW_DIFF_GIT_TIMEOUT_MS,
} from "./review-diff-fingerprint.js";

const execFileAsync = promisify(execFile);

export interface WorkspaceRepositoryReviewEvidence {
  repository: string;
  baseCommitSha: string;
  branch: string;
  files: string[];
  qualifiedFiles: string[];
  fingerprint?: string;
  ahead: boolean;
  netZero: boolean;
}

export interface WorkspaceReviewEvidenceCapture {
  repositories: WorkspaceRepositoryReviewEvidence[];
  modifiedFiles: string[];
  modifiedRepositories: Set<string>;
  outOfScopeRepositories: Set<string>;
}

/*
FNXC:WorkspaceReviewEvidence 2026-10-03-00:57 (RUFU-519):
Every number in this file must be measured in the repository the entry names. When a member worktree
is deleted the entry path still resolves - to the enclosing ROOT worktree - so the probes silently read
the root repository, which carries the same `fusion/<id>` branch name. That is worse than a failure:
the diff and `netZero` would describe a different repository, and the commit-free proof built on them
could certify a delivery that was never made. Measured on saneca 2026-10-02: 12 review-lane cards lost
their member worktrees, the root branch existed, only the member base probe threw
(`git rev-parse --verify 927b482…` -> "Needed a single revision"), and it surfaced as a generic
`workspace-evidence-capture-failed` that left the cards owned by no lane at all.

So probe-repository identity is asserted before any measurement, and a mismatch is a named condition a
recovery lane can act on rather than a git error string.

FNXC:WorkspaceMemberRestore 2026-12-09-19:40 (RUFU-677 Step 3):
Recorded-base identity joins member identity in the vocabulary. `member-base-unrecorded` names the
one failure whose premise is an entry that carries NO recorded base and whose derived fallback also
could not resolve: "the checkout is fine, the base fact was never recorded". It is additive — the two
original codes and their classification bytes are unchanged, and the recovery matcher (RUFU-466) only
consumes the missing-member prefix.
*/
export type WorkspaceMemberEvidenceFailure =
  | "member-worktree-missing"
  | "member-base-unresolvable"
  | "member-base-unrecorded"
  /*
  FNXC:WorkspacePathMigration 2026-12-12-22:52 (RUFU-569):
  A project path migration leaves the persisted member path pointing into the abandoned root. That is a
  NAMED stale-project-path condition, never a live checkout, never a "missing member", and never a
  deletion target: the remedy is the next acquisition, which re-derives the member path from the current
  root and rewrites the entry. Today this shape surfaces as `member-worktree-missing`, which reads as a
  per-card git problem and sends an operator into hand-materialising directories in a doomed tree.
  */
  | "member-worktree-outside-project";

/*
FNXC:WorkspaceReviewEvidence 2026-11-24-00:05 (RUFU-466):
ONE literal for BOTH halves of this contract. The capture side authors this prefix into
`WorkspaceMemberEvidenceError#classification`, and the recovery side (RUFU-466: the dedicated
`isWorkspaceMemberCheckoutMissingFailure` matcher in `restart-recovery-coordinator.ts`) matches a parked
`task.error` against it. When the producer owned the string and the matcher repeated it as a second
literal, a reword on either side silently orphaned every parked card: no admission, no audit row, no
notification, which is exactly how SANE-538 sat terminalized with `merge_retries=0`.

Matched as a SUBSTRING by the consumer, because the parked sentence carries two wrappers over this
classification: `AUTO_MERGE_RETRY_REJECTED: ` (route-graph-merge-failure-to-retry) and
`Cannot capture fresh merge evidence for workspace task <id>: ` (merger-ai). The trailing colon is part
of the constant so a prefix test can never admit `...-unresolvable:<member>`.
*/
export const WORKSPACE_MEMBER_WORKTREE_MISSING_CLASSIFICATION_PREFIX =
  "workspace-member-worktree-missing:";

/*
FNXC:WorkspacePathMigration 2026-12-12-22:52 (RUFU-569):
One literal for both halves of the stale-project-path contract, exactly as the missing-member prefix
above is: the capture side authors it into `classification`, and the recovery matcher
(`isWorkspaceMemberCheckoutMissingFailure` in `restart-recovery-coordinator.ts`) matches a parked
`task.error` against THIS imported constant rather than restating it. Same wrapper shapes apply
(`AUTO_MERGE_RETRY_REJECTED: ` and the merger-ai sentence), matched as a SUBSTRING; the trailing colon
keeps a prefix test from admitting `...-outside-project-something`.
*/
export const WORKSPACE_MEMBER_WORKTREE_OUTSIDE_PROJECT_CLASSIFICATION_PREFIX =
  "workspace-member-worktree-outside-project:";

export class WorkspaceMemberEvidenceError extends Error {
  readonly repository: string;
  readonly worktreePath: string;
  readonly reasonCode: WorkspaceMemberEvidenceFailure;

  constructor(repository: string, worktreePath: string, reasonCode: WorkspaceMemberEvidenceFailure) {
    super(reasonCode === "member-worktree-missing"
      ? `Workspace repository "${repository}" has no worktree at ${worktreePath}; the path resolves to an enclosing repository, so its evidence cannot be measured there.`
      : reasonCode === "member-worktree-outside-project"
        ? `Workspace repository "${repository}" records a worktree at ${worktreePath}, outside the current project root: the persisted path is stale after a project path migration. The remedy is the next acquisition, which re-derives the member path from the current root and rewrites the entry; creating directories at the stale location is never the fix.`
        : reasonCode === "member-base-unrecorded"
          ? `Workspace repository "${repository}" has no recorded base, and the base derived from ${worktreePath} is unresolvable.`
          : `Workspace repository "${repository}" has no recorded base reachable from ${worktreePath}.`);
    this.name = "WorkspaceMemberEvidenceError";
    this.repository = repository;
    this.worktreePath = worktreePath;
    this.reasonCode = reasonCode;
  }

  /**
   * Stable classification consumed by the merge-content descriptor and by finalize reporting.
   *
   * FNXC:WorkspaceReviewEvidence 2026-11-24-00:05 (RUFU-466): the missing-member branch is DERIVED from
   * the shared constant rather than restated, so the value the recovery matcher hunts for cannot drift
   * away from the value this error emits. Output is byte-identical to the previous template form.
   */
  get classification(): string {
    if (this.reasonCode === "member-worktree-missing") {
      return `${WORKSPACE_MEMBER_WORKTREE_MISSING_CLASSIFICATION_PREFIX}${this.repository}`;
    }
    if (this.reasonCode === "member-worktree-outside-project") {
      return `${WORKSPACE_MEMBER_WORKTREE_OUTSIDE_PROJECT_CLASSIFICATION_PREFIX}${this.repository}`;
    }
    return `workspace-${this.reasonCode}:${this.repository}`;
  }}

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: REVIEW_DIFF_GIT_MAX_BUFFER_BYTES,
    timeout: REVIEW_DIFF_GIT_TIMEOUT_MS,
  });
  return stdout.trim();
}

/*
FNXC:WorkspaceReviewEvidence 2026-11-11-23:10 (RUFU-425):
Identity has to survive symlinks, and that rule is now owned once. This file was the origin of the
realpath-based comparison (RUFU-519, measured 2026-10-02: 12 review-lane cards lost their member
worktrees and every probe silently read the ROOT repository, which carries the same `fusion/<id>`
branch name). RUFU-425 lifted the same rule into `lane-legs.ts` for the two seams that had grown
their own half-guard, so keeping a private copy here would let the two equality rules drift apart —
and a drifted comparison is exactly how a member worktree starts reading as somebody else's.

FNXC:WorkspaceReviewEvidence 2026-10-03-01:20 (RUFU-519):
`resolve()` is purely lexical while git reports a resolved path, so under a symlinked workspace root (a
`/var` -> `/private/var` style link, or a linked checkout) a lexical comparison would declare a
perfectly good member worktree missing; realpath both sides and fall back to the lexical form only
when realpath cannot answer.
*/

/**
 * Name why a member could not be measured. An unresolvable path or an enclosing top-level is a missing
 * member worktree; a repository that is its own top-level but cannot reach a RECORDED base is a
 * genuinely unresolvable base; a repository that is its own top-level with NO recorded base and a
 * failing derived fallback never had the base fact to lose (RUFU-677 Step 3's recorded-base arm).
 * All three fail closed; only the wording and the classification differ.
 */
async function classifyMemberEvidenceFailure(
  repository: string,
  worktreePath: string,
  recordedBase: string | undefined,
  /*
  FNXC:WorkspacePathMigration 2026-12-12-22:52 (RUFU-569):
  The member-path decision computed at the top of the capture loop. An out-of-root failure prefers the
  named stale class over the base codes: a stale pointer says nothing about the base, and admitting a
  base code here would hand the recovery matcher a refusal whose remedy is not re-acquisition.
  */
  memberPathDecision?: WorkspaceMemberWorktreePathDecision,
): Promise<WorkspaceMemberEvidenceError> {
  if (memberPathDecision?.stale) {
    return new WorkspaceMemberEvidenceError(repository, worktreePath, "member-worktree-outside-project");
  }
  const toplevel = await git(["rev-parse", "--show-toplevel"], worktreePath).catch(() => "");
  if (!toplevel || !await isSamePath(toplevel, worktreePath)) {
    return new WorkspaceMemberEvidenceError(repository, worktreePath, "member-worktree-missing");
  }
  return recordedBase
    ? new WorkspaceMemberEvidenceError(repository, worktreePath, "member-base-unresolvable")
    : new WorkspaceMemberEvidenceError(repository, worktreePath, "member-base-unrecorded");
}

/**
 * Capture the immutable branch payload shared by workspace Code Review and landing.
 *
 * FNXC:WorkspaceReviewEvidence 2026-08-21-19:25:
 * FN-120 requires the review producer and landing consumer to measure the identical
 * base-to-task-branch binary diff. A linked worktree has HEAD at the task branch, so
 * ambient HEAD is never a valid comparison endpoint. Acquiring a clean repository is
 * reported as no obligation while any modified repository outside confirmed intent is
 * retained as a fail-closed observation.
 */
export async function captureWorkspaceReviewEvidence(options: {
  task: Task;
  workspaceRootDir: string;
  settings: Partial<Settings>;
}): Promise<WorkspaceReviewEvidenceCapture> {
  const { task, workspaceRootDir, settings } = options;
  const confirmedScope = task.repositoryScope?.state === "confirmed"
    ? new Set(task.repositoryScope.repositories)
    : new Set<string>();
  const repositories: WorkspaceRepositoryReviewEvidence[] = [];
  const modifiedFiles = new Set<string>();
  const modifiedRepositories = new Set<string>();
  const outOfScopeRepositories = new Set<string>();

  for (const [repository, entry] of Object.entries(task.workspaceWorktrees ?? {}).sort(([left], [right]) => left.localeCompare(right))) {
    if (!entry.branch) throw new Error(`Workspace repository ${repository} has no task branch for review evidence`);
    /*
    FNXC:WorkspacePathMigration 2026-12-12-22:52 (RUFU-569):
    Decide the persisted path against the CURRENT project root BEFORE the identity probe. A path outside
    the current root is a named stale-project-path condition, never a live checkout: today it falls into
    the `member-worktree-missing` throw below (when the path resolves to an enclosing repository) or is
    silently measured in the abandoned tree (when it still resolves to the old clone). Both read as a
    per-card git problem; the named class routes the card to its recovery owner, whose remedy is the next
    acquisition. The decision is core's ONE consumer of the RUFU-537 classifier (realpath-resolved, so a
    symlinked root never invents staleness).
    */
    const memberPathDecision = classifyWorkspaceMemberWorktreePath({
      rootDir: workspaceRootDir,
      taskId: task.id,
      repoRelPath: repository,
      persistedPath: entry.worktreePath,
      settings,
    });
    if (memberPathDecision?.stale) {
      throw new WorkspaceMemberEvidenceError(repository, entry.worktreePath, "member-worktree-outside-project");
    }
    /*
    FNXC:WorkspaceReviewEvidence 2026-10-03-00:57 (RUFU-519): identity before measurement.
    A member entry that is not its own repository top-level cannot be measured at all, and probing it
    would silently describe the enclosing repository instead. Checked before any branch or base read,
    because the enclosing root repo usually HAS a branch of the same name.
    */
    const probeTopLevel = await git(["rev-parse", "--show-toplevel"], entry.worktreePath).catch(() => "");
    if (!probeTopLevel || !await isSamePath(probeTopLevel, entry.worktreePath)) {
      throw new WorkspaceMemberEvidenceError(repository, entry.worktreePath, "member-worktree-missing");
    }
    /* FNXC:WorkspaceReviewEvidence 2026-08-21-19:25: Legacy rows can name a branch which no longer resolves while the linked checkout remains readable. Production acquisition records a resolvable branch; landing remains fail-closed through its later branch checks. */
    let branch = entry.branch;
    try {
      branch = await git(["rev-parse", "--verify", `${entry.branch}^{commit}`], entry.worktreePath);
    } catch {
      branch = await git(["rev-parse", "--verify", "HEAD"], entry.worktreePath);
    }
    let baseCommitSha: string;
    try {
      baseCommitSha = entry.baseCommitSha
      ? await git(["rev-parse", "--verify", `${entry.baseCommitSha}^{commit}`], entry.worktreePath)
      : await (async () => {
        const base = await resolveWorkspaceRepoBaseBranch({
          mode: "recorded",
          repoRootDir: join(workspaceRootDir, repository),
          repoRelPath: repository,
          task,
          settings,
          recordedBaseBranch: entry.baseBranch,
        });
        return git(["merge-base", base.branch, branch], entry.worktreePath);
      })();
    } catch {
      /*
      FNXC:WorkspaceReviewEvidence 2026-10-03-00:57 (RUFU-519): the base entry has no fail-soft path on
      purpose - unlike `entry.branch`, which may legitimately be a legacy row whose branch is gone while
      the checkout stays readable, an unmeasurable base means no diff can be computed at all. Report it
      as the named condition so the merge door, the sweep, and the operator read the same cause.
      */
      throw await classifyMemberEvidenceFailure(repository, entry.worktreePath, entry.baseCommitSha, memberPathDecision);
    }
    const range = `${baseCommitSha}..${branch}`;
    const names = await git(["diff", "--name-only", range], entry.worktreePath);
    const files = [...new Set(names.split("\n").map((file) => file.trim()).filter(Boolean))].sort();
    const ahead = Number(await git(["rev-list", "--count", range], entry.worktreePath)) > 0;
    const qualifiedFiles = files.map((file) => `${repository}/${file}`);
    const fingerprint = files.length > 0
      ? await computeReviewDiffFingerprint(entry.worktreePath, baseCommitSha, branch)
      : undefined;
    const netZero = ahead && files.length === 0;
    repositories.push({ repository, baseCommitSha, branch, files, qualifiedFiles, fingerprint, ahead, netZero });
    if (files.length > 0) {
      if (confirmedScope.has(repository)) {
        modifiedRepositories.add(repository);
        for (const file of qualifiedFiles) modifiedFiles.add(file);
      } else {
        outOfScopeRepositories.add(repository);
      }
    }
  }

  return {
    repositories,
    modifiedFiles: [...modifiedFiles].sort(),
    modifiedRepositories,
    outOfScopeRepositories,
  };
}
