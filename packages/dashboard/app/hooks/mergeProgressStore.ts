/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
Module-level store for the lane-card merge indicator.

Why a module store and not props: `TaskCard` is rendered from six unrelated hosts — `Column`,
`dashboard/MainContent`, `DockTaskList`, `TaskSearchResultsPopover`, `WorktreeGroup` and
`useRightDockController`. Threading a per-card merge projection through all of them means every one of
those surfaces has to remember to forward it, and the ones that forget simply never show the indicator —
the exact "half the board shows it" failure this card exists to avoid. One store, one owner of the fetch
(the Board-mounted fanout), and any card reads by id.

Why the fanout is the only fetcher: a per-card fetch would be one request per visible merging card with
no shared bound. The fanout caps the id set per refresh and re-uses one in-flight read per card.

The store is CACHE, never truth. The truth is `run_audit_events` behind
`GET /api/tasks/:id/merge-progress`; nothing here is authoritative for the merge itself.
*/
import type { TaskMergeProgress } from "@fusion/core";
import { fetchTaskMergeProgress } from "../api/tasks/merge-progress.js";

/** Hard ceiling on cards per refresh. A board with more than this many live merges is not one read pass. */
export const MERGE_PROGRESS_MAX_IDS_PER_REFRESH = 8;

/** Fresh-cache window, matched to `useBatchBadgeFetch`'s so the two lane reads coalesce on one clock. */
const CACHE_MAX_AGE_MS = 5_000;

interface MergeProgressEntry {
  progress: TaskMergeProgress;
  fetchedAt: number;
}

const entries = new Map<string, MergeProgressEntry>();
const inFlight = new Map<string, Promise<void>>();
const listeners = new Map<string, Set<() => void>>();

function scopedKey(taskId: string, projectId?: string): string {
  return `${projectId ?? ""}::${taskId}`;
}

function notify(taskId: string, projectId?: string): void {
  const subs = listeners.get(scopedKey(taskId, projectId));
  if (!subs) return;
  for (const listener of [...subs]) listener();
}

/**
 * A read that could not be made. Built client-side so a network failure renders the same sentence as
 * the server's own `audit-store-unavailable`, and never as "no merge activity".
 */
export function unavailableMergeProgress(taskId: string): TaskMergeProgress {
  return {
    taskId,
    availability: "audit-store-unavailable",
    windowBasis: "row-limit",
    windowStartedAt: null,
    phases: [],
    currentPhaseId: null,
    tip: {
      basis: "no-merge-rows",
      reviewRanAgainstSha: null,
      reviewedCandidateSha: null,
      priorTipSha: null,
      liveTipSha: null,
      tipMovedAfterReview: false,
    },
    rebuilds: { count: 0, entries: [] },
    reviewInvalidations: [],
    landed: null,
  };
}

/** Current cached projection, or undefined when this card has never been read this session. */
export function readMergeProgress(taskId: string, projectId?: string): TaskMergeProgress | undefined {
  return entries.get(scopedKey(taskId, projectId))?.progress;
}

export function subscribeMergeProgress(taskId: string, projectId: string | undefined, listener: () => void): () => void {
  const key = scopedKey(taskId, projectId);
  const subs = listeners.get(key) ?? new Set<() => void>();
  subs.add(listener);
  listeners.set(key, subs);
  return () => {
    subs.delete(listener);
    if (subs.size === 0) listeners.delete(key);
  };
}

/** True when a cached entry is fresh enough that a refresh would be a duplicate read. */
export function hasFreshMergeProgress(taskId: string, projectId?: string, nowMs = Date.now()): boolean {
  const entry = entries.get(scopedKey(taskId, projectId));
  return entry !== undefined && nowMs - entry.fetchedAt < CACHE_MAX_AGE_MS;
}

async function loadOne(taskId: string, projectId?: string): Promise<void> {
  const key = scopedKey(taskId, projectId);
  const existing = inFlight.get(key);
  if (existing) {
    await existing;
    return;
  }
  const load = (async () => {
    try {
      const progress = await fetchTaskMergeProgress(taskId, projectId);
      entries.set(key, { progress, fetchedAt: Date.now() });
    } catch {
      /*
      A failed read is recorded as unavailable rather than left absent. Absence reads as "this card has
      no merge to show" and renders nothing; the operator would then watch a card that looks idle while
      the read has been failing for an hour.
      */
      entries.set(key, { progress: unavailableMergeProgress(taskId), fetchedAt: Date.now() });
    } finally {
      inFlight.delete(key);
      notify(taskId, projectId);
    }
  })();
  inFlight.set(key, load);
  await load;
}

/** Refresh the given cards, bounded to `MERGE_PROGRESS_MAX_IDS_PER_REFRESH`, skipping fresh cache. */
export async function refreshMergeProgress(taskIds: readonly string[], projectId?: string): Promise<void> {
  const now = Date.now();
  const targets = [...new Set(taskIds)]
    .filter((taskId) => taskId.length > 0)
    .filter((taskId) => !hasFreshMergeProgress(taskId, projectId, now))
    .slice(0, MERGE_PROGRESS_MAX_IDS_PER_REFRESH);
  if (targets.length === 0) return;
  await Promise.all(targets.map((taskId) => loadOne(taskId, projectId)));
}

/** Drop everything cached (test isolation; the store is a module singleton). */
export function __resetMergeProgressStoreForTests(): void {
  entries.clear();
  inFlight.clear();
  listeners.clear();
}

/** Test-only: how many cards are cached right now. */
export function __mergeProgressCacheSizeForTests(): number {
  return entries.size;
}
