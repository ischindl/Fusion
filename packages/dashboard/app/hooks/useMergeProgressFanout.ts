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
  isMergeProgressLaneSweepDue,
  markMergeProgressLaneSweep,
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
 * `0` — the merge lane owns this card right now, a merge-family stall names it, or an earlier read in
 * this session already found merge rows. `1` — nothing about the row says merging, but it sits in a
 * review-role lane, so its audit is the only thing that can answer "is anything happening to it?".
 * `null` — not a lane this read serves.
 *
 * FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
 * This used to be a yes/no rule, and the no arm was "the row does not currently claim merging". That is
 * the shape of a merge that died early: `in-review`, `status: NULL`, `merge_retries: 0`, no stall code,
 * and an OPEN `merge:ai-clean-room` row in its audit holding a real `tipSha`. No read was issued, so the
 * card had no payload to render, and the operator's question — "why is this sitting in In Review?" — was
 * answered with silence. Priority is now split so the two classes can run on different clocks instead of
 * one rule deciding which cards are allowed to have an answer.
 *
 * The lane test is the board's own review-role union — `mergeBlocker | humanReview` from the shared
 * helper, plus the `mergeOrchestration` trait `useBlockerFanout` also counts, because a card the merge
 * pump owns is merging even in a lane with no human gate in it.
 */
export type MergeProgressFetchPriority = 0 | 1;

export function mergeProgressFetchPriority(
  task: Task,
  flags: MergeProgressColumnFlags | undefined,
  projectId?: string,
): MergeProgressFetchPriority | null {
  if (!isReviewColumnRole(flags, task.column) && flags?.mergeOrchestration !== true) return null;
  if (isActiveMergeStatus(task.status)) return 0;
  const stallCode = (task as { stallReason?: { code?: string } }).stallReason?.code;
  if (typeof stallCode === "string" && MERGE_STALL_CODES.has(stallCode)) return 0;
  const cached = readMergeProgress(task.id, projectId);
  if (cached && (cached.phases.length > 0 || cached.rebuilds.count > 0)) return 0;
  return 1;
}

/** A card whose merge is worth reading at some cadence: either class counts, only `null` is excluded. */
export function isMergeProgressCandidate(
  task: Task,
  flags: MergeProgressColumnFlags | undefined,
  projectId?: string,
): boolean {
  return mergeProgressFetchPriority(task, flags, projectId) !== null;
}

/** Lane cards with no recorded touch sort last, so a degenerate row cannot spend the sweep's first slot. */
function laneTouchKey(task: Task): string {
  const touched = (task as { updatedAt?: string | number | null }).updatedAt;
  return typeof touched === "string" && touched.length > 0 ? touched : "\uffff";
}

/**
 * The ids one pass reads, in dispatch order: lane-owned cards first, then — only when the lane sweep is
 * due — the rest of the review lane oldest-touched first. The cap is one number for both classes, so a
 * burst of active merges costs the sweep slots and not the other way round.
 */
export function selectMergeProgressFetchIds(
  tasks: readonly Task[],
  options: {
    columnFlagsByTaskId?: ReadonlyMap<string, MergeProgressColumnFlags>;
    projectId?: string;
    nowMs: number;
  },
): { ids: string[]; laneSweepDispatched: boolean } {
  const immediate: string[] = [];
  const lane: Task[] = [];
  for (const task of tasks) {
    const priority = mergeProgressFetchPriority(task, options.columnFlagsByTaskId?.get(task.id), options.projectId);
    if (priority === 0) immediate.push(task.id);
    else if (priority === 1) lane.push(task);
  }
  const laneIds = isMergeProgressLaneSweepDue(options.nowMs)
    ? [...lane].sort((a, b) => laneTouchKey(a).localeCompare(laneTouchKey(b))).map((task) => task.id)
    : [];
  const ids = [...new Set([...immediate, ...laneIds])].slice(0, MERGE_PROGRESS_MAX_IDS_PER_REFRESH);
  const dispatched = laneIds.length > 0 && ids.some((id) => laneIds.includes(id));
  return { ids, laneSweepDispatched: dispatched };
}

/** Mounted ONCE by `Board`. Every other surface reads the store through `useMergePhaseBadge`. */
export function useMergeProgressFanout(
  tasks: readonly Task[],
  options: UseMergeProgressFanoutOptions = {},
): void {
  const { projectId, columnFlagsByTaskId, enabled = true } = options;
  /*
  The ticker is gated on lane presence, not on the current dispatch set: the lane sweep is due only some
  passes, and a ticker that stopped while the sweep was waiting would never see the pass it is waiting for.
  */
  const laneCardCount = useMemo(
    () =>
      tasks.filter((task) => isMergeProgressCandidate(task, columnFlagsByTaskId?.get(task.id), projectId)).length,
    [tasks, columnFlagsByTaskId, projectId],
  );
  const nowMs = useLiveTimeTicker(enabled && laneCardCount > 0);
  const fetchSelection = useMemo(
    () => selectMergeProgressFetchIds(tasks, { columnFlagsByTaskId, projectId, nowMs }),
    [tasks, columnFlagsByTaskId, projectId, nowMs],
  );

  useEffect(() => {
    if (!enabled || fetchSelection.ids.length === 0) return;
    /* Claim the sweep slot BEFORE the read: a sweep that dispatched but never claimed would re-dispatch on
    every tick, which is the pool cost this interval exists to bound. */
    if (fetchSelection.laneSweepDispatched) markMergeProgressLaneSweep();
    void refreshMergeProgress(fetchSelection.ids, projectId);
  }, [enabled, fetchSelection, projectId, nowMs]);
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
