/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
The lane-card half of the merge-progress read: ONE mounted fanout owner, and a per-card reader that
takes its answer from the module store.

Why not props: `TaskCard` renders from six hosts — `Column`, `dashboard/MainContent`, `DockTaskList`,
`TaskSearchResultsPopover`, `WorktreeGroup` and `useRightDockController`. Prop drilling makes the
indicator correct only on the surfaces someone remembered to thread, which is the failure this card is
fixing. The reader below is the whole integration for every one of them.

Why the candidate set is narrow: each read is three `run_audit_events` queries, and `DEFAULT_POOL_MAX`
is 3. A card that is not merging issues no request, which is also what keeps a board of cards that have
never merged byte-identical to today.

The cadence is borrowed from the shared live-time ticker (one interval for the page, stopped while the
tab is hidden) rather than a new `setInterval`, and it opens no EventSource — `/api/events` keeps no
replay buffer, so a re-read is the only way this surface can stay true across a suspended socket.
*/
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import type { Task, TaskMergeProgress } from "@fusion/core";
// Browser-safe core leaf, the same import the board's own status counts use: the client bundle aliases
// `@fusion/core` to the types-only module, which cannot carry a value.
import { isActiveMergeStatus } from "../../../core/src/merge/active-merge-status";
import { isReviewColumnRole } from "../utils/columnRoles.js";
import {
  MERGE_PROGRESS_MAX_IDS_PER_REFRESH,
  readMergeProgress,
  refreshMergeProgress,
  subscribeMergeProgress,
} from "./mergeProgressStore.js";
import { useLiveTimeTicker } from "./useLiveTimeTicker.js";

/** Column traits this fanout needs; the shape `useBlockerFanout` already builds per task in `Board`. */
export interface MergeProgressColumnFlags {
  readonly mergeOrchestration?: boolean;
  readonly mergeBlocker?: boolean;
  readonly humanReview?: boolean;
}

export interface UseMergeProgressFanoutOptions {
  projectId?: string;
  /** Per-task traits resolved through each card's OWN workflow; empty during the pre-load window. */
  columnFlagsByTaskId?: ReadonlyMap<string, MergeProgressColumnFlags>;
  /** Set false to stop every read (a hidden board). */
  enabled?: boolean;
}

/*
Stall codes that name the merge itself. `held-human-review` and `dependency-blocker` are deliberately
absent: a card waiting on a person or on an edge is not in a merge phase, and reading audit rows for it
would put load on the pool for a card that cannot have any.
*/
const MERGE_STALL_CODES: ReadonlySet<string> = new Set<string>([
  "merge-blocker",
  "pre-merge-gate-pending",
  "awaiting-review-revision",
]);

/*
DELIBERATE-LITERAL — the unresolved-card fallback lives in `app/utils/columnRoles.ts`, the ONE place
that answers what role a column plays when its workflow traits have not resolved (the pre-load window,
or a card stranded in a column its workflow no longer declares). This hook must not carry a second copy
of a lane id: the lifecycle-column ratchet counts every copy, and a board whose fan-out disagrees with
the column renderer about "which lane is review" is the drift that rule exists to catch.
*/

/**
 * A card whose merge is worth reading: it is in a review-role lane, and either the merge lane owns it
 * right now, a merge-family stall names it, or an earlier read in this session already found merge
 * rows (which keeps a completed pass's rebuild count visible while the card is still in the lane).
 *
 * The lane test is the board's own review-role union — `mergeBlocker | humanReview` from the shared
 * helper, plus the `mergeOrchestration` trait `useBlockerFanout` also counts, because a card the merge
 * pump owns is merging even in a lane with no human gate in it.
 */
export function isMergeProgressCandidate(
  task: Task,
  flags: MergeProgressColumnFlags | undefined,
  projectId?: string,
): boolean {
  if (!isReviewColumnRole(flags, task.column) && flags?.mergeOrchestration !== true) return false;
  if (isActiveMergeStatus(task.status)) return true;
  const stallCode = (task as { stallReason?: { code?: string } }).stallReason?.code;
  if (typeof stallCode === "string" && MERGE_STALL_CODES.has(stallCode)) return true;
  const cached = readMergeProgress(task.id, projectId);
  return Boolean(cached && (cached.phases.length > 0 || cached.rebuilds.count > 0));
}

/** Mounted ONCE by `Board`. Every other surface reads the store through `useMergePhaseBadge`. */
export function useMergeProgressFanout(
  tasks: readonly Task[],
  options: UseMergeProgressFanoutOptions = {},
): void {
  const { projectId, columnFlagsByTaskId, enabled = true } = options;
  const candidateIds = useMemo(
    () =>
      tasks
        .filter((task) => isMergeProgressCandidate(task, columnFlagsByTaskId?.get(task.id), projectId))
        .map((task) => task.id)
        .slice(0, MERGE_PROGRESS_MAX_IDS_PER_REFRESH),
    [tasks, columnFlagsByTaskId, projectId],
  );

  const nowMs = useLiveTimeTicker(enabled && candidateIds.length > 0);

  useEffect(() => {
    if (!enabled || candidateIds.length === 0) return;
    void refreshMergeProgress(candidateIds, projectId);
  }, [enabled, candidateIds, projectId, nowMs]);
}

/** The projection for one card, or null when nothing has been read for it. Never fetches. */
export function useMergePhaseBadge(
  taskId: string,
  projectId?: string,
): TaskMergeProgress | null {
  const subscribe = useCallback(
    (listener: () => void) => subscribeMergeProgress(taskId, projectId, listener),
    [taskId, projectId],
  );
  const getSnapshot = useCallback(() => readMergeProgress(taskId, projectId) ?? null, [taskId, projectId]);
  /*
  The store hands back the exact object it cached and replaces it wholesale on a refresh, so the
  snapshot is referentially stable between writes — the precondition `useSyncExternalStore` checks.
  No local copy, no re-read, and two cards notifying in one batch cannot tear one card's render.
  */
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
