/**
 * FNXC:CodeOrganization 2026-07-16-14:00:
 * Pure path/error/scope helpers peeled from self-healing.ts.
 */
import {
  isTaskNotFoundError as isCoreTaskNotFoundError,
  TaskDeletedError,
  type Task,
  type TaskStore,
} from "@fusion/core";

/*
FNXC:TaskIdGrammar 2026-11-18-06:30 (RUFU-730):
Both patterns below are DELIBERATELY still `FN-\d+`, and RUFU-730 reviewed them and chose not to widen them.
Every other `FN-\d+` parser in the product was generalized in this card because it only OBSERVES or REFUSES;
these two feed a DELETION, and the asymmetry is measured, not rhetorical:

- `extractTaskIdFromTempMergeDir` is the only thing that lets `isTempMergeEntryReleased` (self-healing.ts)
  answer "this clean-room's card is already gone", and that answer is what selects the early-release reap
  floor. `tempSweepReapAgeMs` then picks `DONE_TASK_TEMP_WORKTREE_GRACE_MS` (10 min) instead of
  `STALE_TEMP_MERGE_WORKTREE_MS` (2 h) before a forced `git worktree remove` plus directory deletion. A
  widened grammar therefore does not add information, it shortens the grace window 12x for cards whose
  scratch layout that sweep has never been observed against.
- `isTaskNotFoundError` is the `catch` arm of that same release decision: matching the sentence treats the
  card as gone and hands the scratch directory to the early floor. A broader match fires on any sentence
  shaped like `task X not found`, from any source, and the deletion it authorises is irreversible.

The failure direction is the reason to leave them alone. Under-matching here costs a scratch directory up to
2 extra hours of life, and the sweep still reaps it on the long floor. Over-matching deletes a live card's
merge clean-room after 10 minutes. A card may only widen these by carrying its own destructive-path proof,
exactly as RUFU-352 ruled for `deriveTaskIdFromFusionBranch` and `isForeignTaskPinnedBranch`.

Pinned behaviorally (not by source text) in
`packages/engine/src/__tests__/task-id-grammar-destructive-narrow.test.ts`.
*/
export function extractTaskIdFromTempMergeDir(dirname: string): string | null {
  const match = /^fusion-ai-merge-(fn-\d+)-[a-z0-9]+$/i.exec(dirname);
  return match?.[1]?.toUpperCase() ?? null;
}

export function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isTaskNotFoundError(err: unknown): boolean {
  return /\btask\s+fn-\d+\s+not found\b/i.test(getErrorMessage(err));
}

/*
FNXC:SelfHealing 2026-08-10-09:51:
Runfusion/Fusion#3397 requires durable-agent link recovery to treat PostgreSQL
`getTask` misses as ordinary stale-link input. The older FN-only regex above
must remain unchanged for temp-merge paths, because production ids also include
`ERR-024` and other prefixes. Archive snapshots are resolved tasks in a
terminal column, never misses, so this guard only normalizes thrown lookup
errors and not successful task reads.
*/
export function isMissingTaskLookupError(err: unknown): boolean {
  if (isCoreTaskNotFoundError(err) || err instanceof TaskDeletedError) return true;
  if (err && typeof err === "object" && (err as { name?: unknown }).name === "TaskDeletedError") return true;
  return err instanceof Error && /\btask\s+\S+\s+not found\b/i.test(err.message);
}

export async function readLinkedTaskOrUndefined(
  store: Pick<TaskStore, "getTask">,
  taskId: string,
): Promise<Task | undefined> {
  try {
    return (await store.getTask(taskId)) ?? undefined;
  } catch (err) {
    if (isMissingTaskLookupError(err)) return undefined;
    throw err;
  }
}

export function buildResumeLimboStepSignature(task: Task): string {
  return JSON.stringify({
    currentStep: task.currentStep ?? null,
    steps: Array.isArray(task.steps) ? task.steps.map((step) => step.status) : [],
  });
}

export function formatRecoveryTimestamp(date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}-${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

/*
FNXC:ScopePatternCompileCache 2026-12-02-19:44 (RUFU-595):
This used to be a byte-for-byte copy of `merge/merger-glob.ts`'s `matchGlob`, including its per-call
`new RegExp`. The clone is what makes a fix like the memoization above a half-fix: the merge lane gets it and
the self-healing lane keeps recompiling, and the two copies drift the first time only one is edited. The
import is kept as a local binding (not a bare `export { x } from` re-export) because `matchesScope` below
calls it in this file, while `self-healing.ts` and any test that imports it from here keep resolving the one
identical function object.

FNXC:ScopePatternCompileCache 2026-12-02-21:55 (RUFU-595):
One cache now serves both engine lanes. The profiled instance that motivated this class (`matchesScope` at
7.2 % self-time) was the planner matcher in `packages/core/src/planner/drift-report.ts`, already fixed by
commit `d1df7b7ed7 perf(RUFU-871)` and guarded by
`packages/core/src/__tests__/planner/spec-drift-scope-cost.test.ts` -- do not re-open that file looking for
the remaining cost; these two engine copies were it.
*/
import { matchGlob } from "../merge/merger-glob.js";

export { matchGlob };

/*
FNXC:ScopePatternCompileCache 2026-12-02-21:55 (RUFU-595):
`matchesScope` here and `matchesScope` in `merge/merger-file-scope.ts` stay two bodies ON PURPOSE. They are
the same seven lines, and the shared compile cache removes the cost that made the duplication worth
measuring, so the remaining duplication is text, not work. Unifying them was considered and rejected:
`merge/merger-file-scope.ts` pulls `@fusion/core`, `node:child_process`, `../logger.js` and `./merge-trait.js`
into scope, and `self-healing.ts` imports both modules -- importing that helper would drag the merge
subsystem's side-effecting imports onto the self-healing hot path to save nine lines. Guarded by a
`matchGlob` identity assertion (the clone is gone), deliberately NOT by a `matchesScope` identity assertion,
which would demand the forbidden import.
*/
export function matchesScope(filePath: string, scopePatterns: string[]): boolean {
  for (const pattern of scopePatterns) {
    if (matchGlob(filePath, pattern)) return true;
    const dirPattern = pattern.replace(/\/\*+$/, "");
    if (dirPattern !== pattern && filePath.startsWith(dirPattern + "/")) return true;
    if (pattern.endsWith("/") && filePath.startsWith(pattern)) return true;
    const patternDir = pattern.lastIndexOf("/") >= 0 ? pattern.slice(0, pattern.lastIndexOf("/")) : "";
    const fileDir = filePath.lastIndexOf("/") >= 0 ? filePath.slice(0, filePath.lastIndexOf("/")) : "";
    if (patternDir && fileDir === patternDir) return true;
  }
  return false;
}
