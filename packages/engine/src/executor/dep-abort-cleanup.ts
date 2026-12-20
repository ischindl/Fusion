/**
 * FNXC:CodeOrganization 2026-08-03-18:20:
 * handleDepAbortCleanup peeled from TaskExecutor (U4).
 * After mid-execution fn_task_add_dep: remove worktree, delete branch, rebound for replan.
 */
import { exec } from "node:child_process";
import { promisify } from "node:util";
import { isFusionDeletableBranch, type Settings, type TaskStore } from "@fusion/core";
import { resolveTaskWorkingBranch } from "../worktree/worktree-names.js";
import { RemovalReason } from "../worktree/worktree-pool.js";
import { proveNoCommitsOverBase, type UnmergedWorkProof } from "../worktree/unmerged-work-proof.js";
import { executorLog } from "../logger.js";
import { resolveExternalExecutionCheckoutRoute } from "../execution/external-execution-checkout.js";
import {moveTaskToReboundLane} from "./lifecycle-columns.js";

const execAsync = promisify(exec);

export type DepAbortCleanupDeps = {
  rootDir: string;
  store: TaskStore;
  activeWorktrees: Map<string, unknown>;
  removeOwnWorktreeWithReconcile: (input: {
    worktreePath: string;
    settings: Settings;
    taskId: string;
    reason: RemovalReason;
  }) => Promise<void>;
};

export async function handleDepAbortCleanup(
  deps: DepAbortCleanupDeps,
  taskId: string,
  worktreePath: string,
): Promise<void> {
  const task = await deps.store.getTask(taskId);
  const externalExecutionRoute = await resolveExternalExecutionCheckoutRoute(task);
  const branch = resolveTaskWorkingBranch(task);

  if (!externalExecutionRoute.configured) {
    /*
    FNXC:LifecycleContainment 2026-12-19-18:23 (RUFU-1131):
    Teardown gate: this cleanup used to remove the worktree, `git branch -D` the task branch and null
    the row's worktree pointer unconditionally — the exact destructive unwind that erased the identity
    of a checkout whose branch still held the card's commits (RUFU-625). The whole teardown (worktree
    removal under the force reason ExecutorDispose, branch deletion, pointer wipe) now runs only on a
    proven-zero unmerged-work proof; `has-work` and `unknown` withhold ALL destruction and narrate the
    withhold on the card. The proof is computed for every branch origin, not only Fusion-owned ones:
    the worktree removal is a force-discard teardown too, and an operator-owned branch keeps its
    checkout while its ref is unproven. A branch this cleanup does not own is still never deleted —
    the gate only ever withholds, never authorizes beyond the existing Fusion-deletable check.
    */
    const proof: UnmergedWorkProof = task.baseCommitSha
      ? await proveNoCommitsOverBase({ rootDir: deps.rootDir, branch, baseRef: task.baseCommitSha })
      : "unknown";
    if (proof !== "proven-zero") {
      const reason = proof === "has-work"
        ? "holds commits over its recorded base"
        : "could not be proven empty against its recorded base";
      executorLog.log(`${taskId} dependency added — teardown withheld: '${branch}' ${reason} [RUFU-1131]`);
      await deps.store.logEntry(
        taskId,
        `Dependency-abort teardown withheld — '${branch}' ${reason}; the checkout, branch and row pointers are preserved [RUFU-1131]`,
        undefined,
      );
      return;
    }
  }

  executorLog.log(`${taskId} dependency added — work discarded; the rebound to the planner lane is refused by the move authority (RUFU-1131), card retained in its lane`);

  /*
  FNXC:ExternalExecutionCheckout 2026-08-09-22:43:
  Persisted external execution routes are operator-owned checkouts. Executor cleanup may clear Fusion's managed task pointers, but it must never remove the routed directory or delete its branch during dependency abort, retry, pause, stuck-kill, or remediation recovery.
  */
  /*
  FNXC:WorktreePreservation 2026-12-19-18:23 (RUFU-1131):
  The worktree pointer is cleared only when the removal call actually released the path (RUFU-278's
  worktreeCheckoutIsReleased discipline, adapted to this dep's void return: a fulfilled call means the
  path holds no checkout; a thrown refusal means it may still exist and the pointer must stay). The
  external-route arm keeps its deliberate pointer clear.
  */
  let worktreeRemoved = false;
  if (!externalExecutionRoute.configured) {
    try {
      const settings = await deps.store.getSettings() as Settings;
      await deps.removeOwnWorktreeWithReconcile({
        worktreePath,
        settings,
        taskId,
        reason: RemovalReason.ExecutorDispose,
      });
      worktreeRemoved = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      executorLog.warn(`${taskId}: failed to remove worktree during dep-abort cleanup (${worktreePath}): ${msg}`);
    }
  }

  // Delete only a Fusion-managed branch. External routes remain operator-owned.
  let branchDeleted = false;
  if (!externalExecutionRoute.configured && isFusionDeletableBranch(task, branch)) {
    try {
      await execAsync(`git branch -D "${branch}"`, { cwd: deps.rootDir });
      branchDeleted = true;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      executorLog.warn(`${taskId}: failed to delete branch during dep-abort cleanup (${branch}): ${msg}`);
    }
  }
  if (branchDeleted) {
    // FN-2165 regression guard: null baseBranch on any task that stored this branch
    try { await deps.store.clearStaleExecutionStartBranchReferences([branch], taskId); } catch { /* best-effort */ }
  }

  // Clear worktree tracking
  deps.activeWorktrees.delete(taskId);

  // Update task: clear the worktree pointer only when the path was released (or the route is
  // external, where the pointer clear is deliberate); status always clears for the rebound.
  const clearWorktreePointer = externalExecutionRoute.configured || worktreeRemoved;
  await deps.store.updateTask(taskId, {
    ...(clearWorktreePointer ? { worktree: null } : {}),
    status: null,
  });
  /*
  FNXC:WorkflowLifecycleColumns 2026-07-29-15:10 (P0 audit after the Planning-column merge):
  This wrote the LITERAL `triage`. The default coding lineage no longer declares that column —
  it has one pre-implementation column, id `todo` — so a card that gained a dependency
  mid-execution had its work discarded and was then parked in a column its own workflow does
  not define. Nothing in the graph routes a card out of an undeclared column, and the only
  rescue is `reconcileUndeclaredTaskColumns` on the NEXT ENGINE START, so between the abort and
  a restart the card is stalled with no automatic recovery. It does not throw, which is why it
  would have surfaced as a user report rather than a red test.

  Resolve the rebound target from the task's own workflow (hold -> intake -> first declared
  column), the same helper the other ~16 executor rebounds already use.
  */
  await moveTaskToReboundLane(deps.store, taskId);
  /*
  FNXC:LifecycleContainment 2026-12-19-18:23 (RUFU-1131):
  For a governed (WIP/review) source the rebound seam retains the card in place — the move authority
  refuses the undeclared automatic step to the planner lane (F5) and the seam converts the refusal into
  the retained disposition. The sentence below therefore must not narrate a re-queue that no longer
  happens.
  */
  await deps.store.logEntry(taskId, "Execution stopped — work discarded; rebound to the planner lane refused by the move authority, card retained in its lane [RUFU-1131]");
}
