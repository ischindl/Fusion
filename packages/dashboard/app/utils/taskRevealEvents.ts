/*
FNXC:TaskReveal 2026-12-03-19:05:
RUFU-1233 — one-shot "reveal this card" command across the board, shaped by
`boardWorkflowSelectionEvents.ts` on purpose: listeners scoped per project, publication only after
commit, a throwing subscriber that cannot break the operator's action, and no shared cache.

This module is NOT the same kind of seam as the workflow-selection one, and the difference is the
reason it is a separate file rather than another event name on that bus. `boardWorkflowSelectionEvents`
broadcasts a durable VALUE that every consumer must converge on. A reveal is a transient COMMAND that
exactly one consumer — the lane which owns that (column, workflow) pair — is able to carry out, and the
issuer has to learn the result. So the payload is a request object with a one-shot `onOutcome`, and a
listener answers whether it took the job. No state is stored here: nothing in this module outlives the
dispatch, and a reveal that nobody is watching simply never fires.

Invariants:
- `notifyTaskRevealRequested` returns how many lanes accepted. A caller that gets 0 must report an
  honest failure; treating "nobody owned the lane" as success is the silent no-op this card forbids.
- A subscriber accepts only for the lane it renders, and only when it can actually act (its own scroller
  is mounted). Accepting and then never calling `onOutcome` would leave the issuer waiting, so a lane
  that accepts owes exactly one outcome call.
- `onOutcome` is called at most once per request and is invoked outside the dispatch loop's try/catch by
  the lane, never re-thrown into the issuer's own stack.
- Two projects — and the no-project context — are strictly isolated, exactly like the selection seam.
*/

import type { TaskRevealOutcome } from "./taskReveal";

export interface TaskRevealRequest {
  requestId: string;
  taskId: string;
  /** Lane the card lives in, as the board names it. */
  column: string;
  /**
   * Owning workflow view, or null when the issuer does not know it.
   *
   * Null is the NORMAL case for a reveal started from a search result: the row a header search returns
   * carries no `workflowId` (measured against the running board). Lanes must therefore treat null as
   * "any lane of this column may own it", never as "the lane whose `data-workflow-id` is empty".
   */
  workflowId: string | null;
  /**
   * True when this column contributes exactly one mounted lane, so a lane that has to page its backlog
   * to find the card is paging the only possible owner. With several lanes of the same column name an
   * unnamed request may not page: each lane would walk its own backlog on a hunch and the first one to
   * reach its end would answer `not-loaded` while another lane was holding the card.
   */
  soleLaneForColumn: boolean;
  onOutcome: (outcome: TaskRevealOutcome) => void;
}

/** Returns true when this subscriber owns the request and will answer through `onOutcome`. */
type TaskRevealListener = (request: TaskRevealRequest) => boolean;

const NO_PROJECT_SCOPE = "__no_project__";

const listenersByScope = new Map<string, Set<TaskRevealListener>>();

export function getTaskRevealScope(projectId?: string): string {
  return projectId ?? NO_PROJECT_SCOPE;
}

/**
 * Subscribe a lane to reveal requests for its project. Returns the unsubscribe function; a lane
 * unmount or a project change must call it, or a dead lane keeps accepting requests it cannot serve.
 */
export function subscribeTaskReveal(projectId: string | undefined, listener: TaskRevealListener): () => void {
  const scope = getTaskRevealScope(projectId);
  const listeners = listenersByScope.get(scope) ?? new Set<TaskRevealListener>();
  listeners.add(listener);
  listenersByScope.set(scope, listeners);
  return () => {
    const current = listenersByScope.get(scope);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByScope.delete(scope);
  };
}

/**
 * Dispatch one reveal request to the mounted lanes of `projectId`.
 *
 * Returns the accepting-lane count. A subscriber that throws is skipped rather than allowed to fail the
 * operator's click, and its failure must not stop a healthy lane further along from taking the job.
 */
export function notifyTaskRevealRequested(projectId: string | undefined, request: TaskRevealRequest): number {
  const listeners = listenersByScope.get(getTaskRevealScope(projectId));
  if (!listeners || listeners.size === 0) return 0;
  let accepted = 0;
  for (const listener of [...listeners]) {
    try {
      if (listener(request)) accepted += 1;
    } catch {
      // Best-effort command delivery: a broken lane cannot break the operator's reveal.
    }
  }
  return accepted;
}

/** @internal Test helper */
export function __test_clearTaskRevealListeners(): void {
  listenersByScope.clear();
}
