import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { subscribeTaskReveal, type TaskRevealRequest } from "../utils/taskRevealEvents";
import { findRenderedTaskElement, scrollElementWithinScroller, type TaskRevealOutcome } from "../utils/taskReveal";

/*
FNXC:TaskReveal 2026-12-03-19:24:
RUFU-1233 — a lane's own answer to "show me this card".

Lives in a hook rather than inline in `Column.tsx` because Column is a memoised, effect-free render
component (zero `useState`/`useEffect` in the file; every side effect it owns sits behind a `use*` hook
such as `useVirtualizedList` and `useAutoPaginationSentinel`). Dropping state and subscriptions into the
render body would have broken that shape for the whole file.

Why the lane is the one that answers:
- only the lane owns its virtualiser, and a card the lane has not rendered has no element to scroll to;
- only the lane owns its server pages, and the card may not be fetched yet — a card deep in a several
  hundred row backlog is the real case this card was written for;
- the board-level caller must not learn lane internals, so the answer is one closed outcome value.

Bounded by construction, because an unanswered reveal would otherwise leave the issuer waiting and a
lane page loop would fetch an entire backlog: at most `MAX_REVEAL_PAGES` page requests per reveal, and a
lane that accepts a request owes exactly one `onOutcome` call.
*/

/** Page fetches one reveal may trigger before it gives up honestly. */
const MAX_REVEAL_PAGES = 8;

export interface ColumnTaskRevealArgs {
  projectId?: string;
  column: string;
  /** This lane's workflow, or undefined when it renders without one. */
  workflowId?: string;
  /** Ids the lane currently holds, virtualised or not. */
  loadedTaskIds: ReadonlySet<string>;
  /** The lane's own scroll container (`.column-body`). */
  scrollerRef: RefObject<HTMLElement | null>;
  /** Virtualiser alignment. Absent in worktree-grouped mode, which mounts no virtualiser. */
  scrollToKey?: (key: string, align?: "start" | "center" | "end") => void;
  hasMore: boolean;
  loadingMore: boolean;
  paginationError: boolean;
  onLoadMore?: () => void;
}

export function useColumnTaskReveal({
  projectId,
  column,
  workflowId,
  loadedTaskIds,
  scrollerRef,
  scrollToKey,
  hasMore,
  loadingMore,
  paginationError,
  onLoadMore,
}: ColumnTaskRevealArgs): void {
  const [pending, setPending] = useState<TaskRevealRequest | null>(null);
  const settledRef = useRef(new Set<string>());
  const pageCountRef = useRef(new Map<string, number>());
  /** Latest values, read by the subscription so a long-lived listener never sees a stale closure. */
  const latestRef = useRef({ column, workflowId, loadedTaskIds, scrollerRef, scrollToKey, hasMore, loadingMore, paginationError, onLoadMore });
  latestRef.current = { column, workflowId, loadedTaskIds, scrollerRef, scrollToKey, hasMore, loadingMore, paginationError, onLoadMore };

  const settle = useCallback((request: TaskRevealRequest, outcome: TaskRevealOutcome) => {
    if (settledRef.current.has(request.requestId)) return;
    settledRef.current.add(request.requestId);
    pageCountRef.current.delete(request.requestId);
    if (pending?.requestId === request.requestId) setPending(null);
    // Never let a lane's answer travel back into the issuer's own stack: a throwing issuer must not
    // look like a broken lane.
    try {
      request.onOutcome(outcome);
    } catch {
      // The issuer owns its failure; the lane has already answered.
    }
  }, [pending]);

  const handleRequest = useCallback((request: TaskRevealRequest) => {
    const latest = latestRef.current;
    if (request.column !== latest.column) return false;
    if (!latest.scrollerRef.current) return false;

    /*
    FNXC:TaskReveal 2026-12-03-20:42 (production repro: every reveal from a search result answered `no-lane`):
    A request naming a workflow is an exact address, but a request naming NONE is the normal case — the
    task row a header search hands back has no `workflowId` at all. The previous line compared
    `request.workflowId ?? null` against this lane's own id, so on the deployed board (lane
    `[data-workflow-id="WF-001"]`, request `workflowId: null`) no lane accepted and the operator was told
    a card sitting in a mounted lane "cannot be shown on the board". Unknown is now "any lane of this
    column that actually has the card", and paging is only allowed for that answer when this column
    contributes a single lane — otherwise every lane of a shared column name would walk its own backlog
    on a hunch and the first to reach its end would report `not-loaded` over a card another lane holds.
    */
    const requestedWorkflow = request.workflowId ?? null;
    if (requestedWorkflow !== null) {
      if (requestedWorkflow !== (latest.workflowId ?? null)) return false;
    } else {
      const ownsTheCard = findRenderedTaskElement(latest.scrollerRef.current, request.taskId) !== null
        || latest.loadedTaskIds.has(request.taskId);
      if (!ownsTheCard && !request.soleLaneForColumn) return false;
    }

    setPending(request);
    return true;
  }, []);

  useEffect(() => subscribeTaskReveal(projectId, (request) => handleRequest(request)), [handleRequest, projectId]);

  useEffect(() => {
    if (!pending) return;
    const latest = latestRef.current;
    const scroller = latest.scrollerRef.current;
    if (!scroller) {
      settle(pending, "not-renderable");
      return;
    }

    const rendered = findRenderedTaskElement(scroller, pending.taskId);
    if (rendered) {
      // Align through the virtualiser when there is one: it owns measured offsets, so it can place a
      // row the viewport has never painted. The local-scroller call then keeps the row honestly inside
      // the visible box without touching any ancestor scroller.
      if (latest.scrollToKey) latest.scrollToKey(pending.taskId, "center");
      scrollElementWithinScroller(rendered, scroller, "nearest");
      settle(pending, "revealed");
      return;
    }

    if (latest.loadedTaskIds.has(pending.taskId)) {
      // Loaded but not painted: the virtualiser can still align to it, and the row mounts on the
      // resulting scroll commit.
      if (!latest.scrollToKey) {
        settle(pending, "not-renderable");
        return;
      }
      latest.scrollToKey(pending.taskId, "center");
      settle(pending, "revealed");
      return;
    }

    // Not in this lane's rows at all. Ask for the next page while one exists, and stop honestly when
    // the lane is at its end, mid-request, broken, or out of reveal budget.
    const pagesRequested = pageCountRef.current.get(pending.requestId) ?? 0;
    if (latest.hasMore && !latest.loadingMore && !latest.paginationError && pagesRequested < MAX_REVEAL_PAGES) {
      pageCountRef.current.set(pending.requestId, pagesRequested + 1);
      latest.onLoadMore?.();
      return;
    }
    if (latest.loadingMore && pagesRequested < MAX_REVEAL_PAGES) return;
    settle(pending, "not-loaded");
  });
}
