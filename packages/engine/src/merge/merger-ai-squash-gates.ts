import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Task, TaskStore } from "@fusion/core";
import { resolveRepoDeclaredScope } from "../worktree/workspace-paths.js";
import { createCommitRangeFilesReader, enforceSquashFileScopeInvariant, FileScopeViolationError } from "./merger-file-scope.js";
import { classifyGitlinkEntries, UndeclaredGitlinkError } from "./merge-gitlink-discrimination.js";
import { mergerLog } from "../logger.js";
import type { RunAuditor } from "../util/run-audit.js";

const execFileAsync = promisify(execFile);

export function resolveRepoDeclaredScopeTransform({ repoRel, repoKeys }: { repoRel: string; repoKeys: readonly string[] }) {
  return {
    transform(scope: string[]): string[] {
      return resolveRepoDeclaredScope(scope, repoRel, repoKeys).scope;
    },
    describe(scope: string[]): "repo-subset" | "unprefixed-fallback" | "foreign-repo-only" {
      return resolveRepoDeclaredScope(scope, repoRel, repoKeys).source;
    },
  };
}

/*
FNXC:AIMerge 2026-08-16-05:28:
The pre-land diff-volume shrinkage gate (checkDiffVolume + merge:diff-volume-blocked audit)
was removed by operator decision: it blocked approved clean-room squashes whose review had
already accepted the diff, with no override path. File scope is the sole pre-land guard now;
the post-squash audit policy remains the shrinkage backstop.
*/
/** Apply the file-scope pre-land guard to the approved clean-room squash. */
export async function enforceAiMergeSquashGates(params: { store: TaskStore; task: Task; taskId: string; mergeRoot: string; branch: string; tipSha: string; squashSha: string; audit: RunAuditor; log: (message: string) => Promise<void>; repoRel?: string; repoKeys?: readonly string[] }): Promise<void> {
  const resolver = params.repoRel ? resolveRepoDeclaredScopeTransform({ repoRel: params.repoRel, repoKeys: params.repoKeys ?? [] }) : undefined;
  const transform = resolver ? (scope: string[]) => resolver.transform(scope) : undefined;
  /*
  FNXC:MergeLaneGitlink 2026-12-15-10:48 (RUFU-1365, operator decision A):
  The gitlink rule is unconditional - it is not a file-scope policy mode, so it runs
  regardless of the merge trait's fileScope setting. Declared (`.gitmodules`-named) entries
  pass through untouched with their member reachability logged; undeclared 160000 entries
  are a verdict on the candidate itself and raise the typed refusal. A gitlink carried by
  the branch is not repaired by rebuilding on a newer base, so - exactly like
  FileScopeViolationError - the throw leaves the tip-advance rebuild arm untouched and the
  clean room is reset here so a retry cannot re-select the rejected candidate.
  */
  try {
    const gitlinks = await classifyGitlinkEntries({ mergeRoot: params.mergeRoot, tipSha: params.tipSha, squashSha: params.squashSha, taskId: params.taskId });
    if (gitlinks.length > 0) {
      const undeclared = gitlinks.filter((entry) => !entry.declared);
      for (const entry of gitlinks.filter((item) => item.declared)) {
        // Declared entries are never refused on reachability: an uninitialized submodule in
        // a clean-room worktree reads `unknown`, and absence of evidence is not evidence of
        // absence. Report the measurement; land the entry.
        mergerLog.warn(`${params.taskId}: declared submodule gitlink "${entry.path}" recorded ${entry.sha.slice(0, 12)}; member reachability measured as "${entry.reachability}" (logged, not a refusal input)`);
      }
      if (undeclared.length > 0) {
        throw new UndeclaredGitlinkError(params.taskId, undeclared.map((entry) => entry.path));
      }
    }
  } catch (error) {
    if (!(error instanceof UndeclaredGitlinkError)) throw error;
    /*
    Same recovery contract as the FileScopeViolationError arm below: reset the clean room to
    the integration tip, clean it, and drop the durable reconciliation record - the refusal
    is a verdict on the candidate, and FN-090 made that record a second selector, so leaving
    it would make each retry re-enter the gate on the same rejected squash. No board surface
    reads run-audit, so the refusal is surfaced on the card through the existing logEntry seam.
    Best effort: the violation is the caller's answer and must not be masked by a store failure.
    */
    await execFileAsync("git", ["reset", "--hard", params.tipSha], { cwd: params.mergeRoot });
    await execFileAsync("git", ["clean", "-fd"], { cwd: params.mergeRoot });
    try {
      await params.store.updateTask(params.taskId, { aiMergeReviewReconciliation: null });
    } catch {
      // The clean-room reset already removed the HEAD-based selector; report the violation.
    }
    try {
      await params.store.logEntry(params.taskId, error.message, "AiMerge");
    } catch {
      // Log delivery is best effort; the typed refusal is the caller's answer.
    }
    mergerLog.warn(`${params.taskId}: ${error.message}`);
    throw error;
  }
  try {
    await enforceSquashFileScopeInvariant({
      store: params.store,
      taskId: params.taskId,
      rootDir: params.mergeRoot,
      task: params.task,
      resetLabel: "ai-merge file-scope invariant violation",
      auditor: params.audit,
      stagedFilesReader: createCommitRangeFilesReader(params.tipSha, params.squashSha),
      scopeTransform: transform,
      // FNXC:AIMerge 2026-08-15-05:50:
      // A foreign-only workspace declaration is an invariant violation, not an
      // empty scope: repo-b/`repo-a/feature.txt` must not borrow repo-a's scope.
      forceViolation: resolver ? (scope) => resolver.describe(scope) === "foreign-repo-only" : undefined,
    });
  } catch (error) {
    if (!(error instanceof FileScopeViolationError)) throw error;
    /*
    FNXC:AIMergeRecovery 2026-08-15-06:37:
    A rejected approved squash must reset its clean room to the integration tip.
    Preexisting-clean-room recovery discovers candidates by HEAD, so leaving the
    rejected commit in place would make each retry select and reject it again.
    */
    await execFileAsync("git", ["reset", "--hard", params.tipSha], { cwd: params.mergeRoot });
    await execFileAsync("git", ["clean", "-fd"], { cwd: params.mergeRoot });
    /*
    FNXC:AIMergeReviewReconciliation 2026-08-23-22:05:
    Resetting the clean room is no longer enough to stop a retry re-selecting the rejected squash.
    FN-090 made `aiMergeReviewReconciliation` a SECOND selector: `mergeAndReview` skips its merge
    agent entirely while the record still carries a `candidateSha`, and pre-existing clean-room
    recovery admits that same twice-confirmed candidate. A file-scope violation is a verdict on the
    candidate itself, so the durable record must be dropped with the commit — otherwise every retry
    re-enters the gate on a squash the invariant already rejected and never re-merges.
    Best effort: the violation is the caller's answer and must not be masked by a store failure.
    */
    try {
      await params.store.updateTask(params.taskId, { aiMergeReviewReconciliation: null });
    } catch {
      // The clean-room reset already removed the HEAD-based selector; report the violation.
    }
    throw error;
  }
}
