import { useSyncExternalStore } from "react";

/*
FNXC:PlanningSessionGlow 2026-12-12-18:20 (RUFU-1445):
The executor footer counts running planning sessions into its Running numerator (RUFU-1441), but the
board's blue agent-active outline is computed per task row and never saw those sessions — the operator
counted 8/27 and found only 4 outlined cards. This module store carries the holding task ids from the
stats hook (the single writer family: every useExecutorStats consumer feeds the same durable read) to
every card-glow consumer (TaskCard, ListView rows, Board column headers) without prop-drilling the set
through Board/ListView/App, the same decoupling useMergeProgressFanout and agentActivityStore use.

Referential stability is the contract: the Set identity changes ONLY when the content changed, so
useSyncExternalStore never tears and a re-render with an unchanged population reuses the same object.
The server snapshot is the same initial Set — glow is a client-only affordance and an SSR pass renders
no glow rather than throwing.
*/

let currentIds: readonly string[] = [];
let currentSet: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();

/** Write the planning-session glow population. Idempotent: identical content notifies nobody. */
export function setPlanningSessionTaskIds(ids: readonly string[]): void {
  if (
    ids.length === currentIds.length &&
    ids.every((id, index) => id === currentIds[index])
  ) {
    return;
  }
  currentIds = [...ids];
  currentSet = new Set(currentIds);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): ReadonlySet<string> {
  return currentSet;
}

/** The task ids currently holding a counted planning session; empty when unknown or unreadable. */
export function usePlanningSessionTaskIds(): ReadonlySet<string> {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/* Test seam: reset between cases without importing internals. */
export function __resetPlanningSessionTaskIdsForTests(): void {
  setPlanningSessionTaskIds([]);
}
