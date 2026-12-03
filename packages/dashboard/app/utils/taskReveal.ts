/*
FNXC:TaskReveal 2026-12-03-19:02:
RUFU-1233 — the pure half of "locate this card on the Board": name-matching, lane/card DOM anchors,
the bounded wait, and the local-scroller reveal math. Kept free of React so the Board, the List, the
phone branch and the search surface all share ONE definition of "found" instead of each inventing one.

Why an exact match and not a fuzzy one: the operator's stated need is "I type the number and the board
shows me the card". A prefix match would make a numeric input like `123` reveal some arbitrary card,
and a wrong reveal is worse than no reveal — the operator would trust the highlight and look at the
wrong lane. So a query reveals only when it equals a whole task id, compared case-insensitively because
ids are rendered upper-case while operators type them lower-case (`rufu-1233`).

Why the DOM anchors: the virtualised lane renders only the rows near the viewport, so a card the board
has not rendered has no element to scroll to. Reveal therefore addresses the LANE first (`data-column`
+ `data-workflow-id`) and lets the lane itself decide how to bring its own row on screen, because only
the lane owns its virtualiser and its server pages.
*/

import type { Task } from "@fusion/core";

/**
 * Attribute written on every rendered card so a reveal can find it.
 *
 * Reuses the card's existing `data-id` (TaskCard root, both the editing and the normal branch) instead
 * of adding a second identity attribute next to it: two attributes naming the same task drift, and the
 * drift is only noticed when a reveal highlights nothing.
 */
export const TASK_ID_ATTRIBUTE = "data-id";
/** Attribute written on every lane root so a reveal can name the lane it needs. */
export const WORKFLOW_ID_ATTRIBUTE = "data-workflow-id";

/**
 * Mirrors the `card--located` wash in TaskCard.css, which is `calc(var(--duration-slow) * 5)` = 1.5s
 * off the token. The class is removed when the wash finishes: pulling it earlier cuts the animation
 * mid-flight, leaving it longer lets a stale wash sit behind the operator's next action. A drift here
 * is invisible to lint and typecheck, which is why the number is stated next to the CSS it mirrors.
 */
export const TASK_REVEAL_HIGHLIGHT_MS = 1500;

/**
 * Closed outcome vocabulary for one reveal request.
 *
 * `not-loaded` and `no-lane` are different answers and must never be collapsed: the first says "this
 * lane is on screen and the card is not in it, even after the lane paged to its end", the second says
 * "no mounted lane owns that (column, workflow) pair at all" — e.g. the operator is looking at List
 * view, or the card belongs to a workflow the board is not showing.
 */
export type TaskRevealOutcome =
  | "revealed"
  | "not-loaded"
  | "no-lane"
  | "not-renderable";

/** A card is located only when the query equals its whole id, ignoring case and surrounding space. */
export function isExactTaskIdMatch(query: string, task: Task): boolean {
  const trimmed = query.trim();
  if (!trimmed) return false;
  return trimmed.toLowerCase() === task.id.toLowerCase();
}

/**
 * The task an exact-id query names, or null.
 *
 * Ambiguity is resolved by exactness, not by picking: several loaded rows can never match the same
 * exact id (ids are unique), so a null answer here means "the query is not an exact id" — a partial
 * or numeric input — and the caller must keep today's behaviour instead of guessing a card.
 */
export function findExactTaskIdMatch(query: string, tasks: readonly Task[]): Task | null {
  if (!query.trim()) return null;
  for (const task of tasks) {
    if (isExactTaskIdMatch(query, task)) return task;
  }
  return null;
}

/** The workflow view a card lives in, or null when the card carries no workflow of its own. */
export function taskRevealWorkflowId(task: Task): string | null {
  const workflowId = (task as Task & { workflowId?: string | null }).workflowId;
  return typeof workflowId === "string" && workflowId.trim() ? workflowId : null;
}

export function taskRevealLaneSelector(column: string, workflowId: string | null): string {
  const escapedColumn = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(column)
    : column.replace(/["\\]/g, "\\$&");
  // An unnamed workflow is addressed by the ABSENCE of the attribute's value, never by guessing one:
  // `data-workflow-id=""` is what Column writes when it has no workflow, so a missing-workflow card
  // cannot be matched against some other workflow's lane of the same column name.
  const workflowClause = workflowId === null
    ? `[${WORKFLOW_ID_ATTRIBUTE}=""]`
    : `[${WORKFLOW_ID_ATTRIBUTE}="${CSS && typeof CSS.escape === "function" ? CSS.escape(workflowId) : workflowId.replace(/["\\]/g, "\\$&")}"]`;
  return `[data-column="${escapedColumn}"]${workflowClause}`;
}

/** The rendered card element for a task id inside `scope`, or null when it is not rendered. */
export function findRenderedTaskElement(scope: ParentNode, taskId: string): HTMLElement | null {
  const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(taskId)
    : taskId.replace(/["\\]/g, "\\$&");
  const found = scope.querySelector<HTMLElement>(`[${TASK_ID_ATTRIBUTE}="${escaped}"]`);
  // A reveal must not wash something that is not a card: only `.card` roots qualify.
  return found?.classList.contains("card") ? found : null;
}

/**
 * Bring `element` fully inside `scroller` by the smallest movement that does it.
 *
 * This is deliberately NOT `element.scrollIntoView()`: that scrolls every scrollable ancestor up to the
 * document, so revealing one card inside a lane would also shift the whole board horizontally and
 * fight the phone lane-snap magnet (`useColumnScrollSnap`). `scrollFocusedControlWithin` already owns
 * the minimal-delta rule but refuses anything that is not the focused control, and a revealed card is
 * not focused — the operator must keep their keyboard focus where it was. So this variant takes an
 * explicit element and adds nothing else: no focus move, no ancestor scroll, no centring when the row
 * already fits.
 */
export function scrollElementWithinScroller(
  element: HTMLElement,
  scroller: HTMLElement,
  align: "nearest" | "center" = "nearest",
): "scrolled" | "already-visible" {
  const elementRect = element.getBoundingClientRect();
  const scrollerRect = scroller.getBoundingClientRect();
  if (!Number.isFinite(elementRect.height) || !Number.isFinite(scrollerRect.height)) return "already-visible";

  const fitsAbove = elementRect.top - scrollerRect.top;
  const fitsBelow = scrollerRect.bottom - elementRect.bottom;

  let delta = 0;
  if (align === "center") {
    const target = (scrollerRect.height - elementRect.height) / 2;
    delta = elementRect.top - scrollerRect.top - target;
  } else if (fitsBelow < 0) {
    delta = -fitsBelow;
  } else if (fitsAbove < 0) {
    delta = fitsAbove;
  }
  if (Math.abs(delta) < 1) return "already-visible";

  /*
  Clamp to the scroller's own travel range. Without it a reveal aimed at a row near the end of a long
  lane writes a scrollTop the browser then silently clamps anyway, so the caller's claim that it moved is
  about a position nothing can reach — and the test asserting the movement would be asserting a number
  that the platform never honoured.
  */
  const limit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = Math.max(0, Math.min(limit, scroller.scrollTop + delta));
  return "scrolled";
}

/**
 * Poll `read` until it answers with something, under a bounded number of attempts.
 *
 * The reveal waits on React commits it does not own — a workflow-view switch, a filter clear, a lane
 * page landing — so it must re-check rather than assume. Unbounded polling is how a board gets a
 * permanent timer loop, so both the attempt count and the interval are the caller's, and the caller
 * owns the honest failure when they run out.
 */
export async function waitForValue<T>(
  read: () => T | null,
  { attempts, intervalMs, sleep }: {
    attempts: number;
    intervalMs: number;
    sleep: (ms: number) => Promise<void>;
  },
): Promise<T | null> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const value = read();
    if (value !== null && value !== undefined) return value;
    if (attempt === attempts - 1) break;
    await sleep(intervalMs);
  }
  return null;
}
