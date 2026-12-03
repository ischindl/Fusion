import { useCallback, useEffect, useRef } from "react";
import type { Task } from "@fusion/core";
import {
  TASK_REVEAL_HIGHLIGHT_MS,
  countTaskRevealLanesForColumn,
  findRenderedTaskElement,
  findTaskRevealLanes,
  taskRevealWorkflowId,
  waitForValue,
  type TaskRevealOutcome,
} from "../utils/taskReveal";
import { notifyTaskRevealRequested } from "../utils/taskRevealEvents";
import {
  ALL_WORKFLOWS_BOARD_VIEW_ID,
  readBoardWorkflowViewSelection,
  writeBoardWorkflowSelection,
} from "../utils/boardWorkflowSelection";
import { notifyBoardWorkflowSelectionChanged } from "../utils/boardWorkflowSelectionEvents";

/*
FNXC:TaskReveal 2026-12-03-19:08:
RUFU-1233 — the operator types an id and the board must show that card in the lane it really sits in.

This hook owns the ORDER of the view changes and nothing else:

1. be on the Board surface (List view has no lanes to scroll to),
2. make the owning lane exist (workflow view + active filter are the two things that can hide it),
3. hand the request to the lane that owns it and wait for its answer,
4. slide the board horizontally to that lane and wash the card.

Why the lane, not this hook, brings the card on screen: only `Column` owns its virtualiser
(`scrollToKey`) and its server pages, and the reveal must work for a card that the lane has not fetched
yet — the board's whole collection is server-paginated. A hook that paged lanes from outside would be a
second owner of lane paging, and the two would disagree about `hasMore`.

Why no `moveTask`, no status write, no tool call: revealing is a pure view action. Moving a card to make
it visible would be a defect wearing a feature's clothes.

Why the outcome is returned instead of toasted here: the caller owns the honest failure. The search
surface keeps its panel open on failure so the result row — which opens Task Detail — stays reachable;
that is the "offer to open the detail" the operator asked for, and only the caller knows the panel state.
*/

/** Poll cadence for React commits this hook does not own. Bounded, so a reveal cannot leak a timer. */
const REVEAL_ATTEMPTS = 12;
const REVEAL_INTERVAL_MS = 50;
/** A lane that accepted but never answered is a broken lane, not an infinite wait. */
const REVEAL_OUTCOME_TIMEOUT_MS = REVEAL_ATTEMPTS * REVEAL_INTERVAL_MS * 4;

export interface UseTaskRevealOptions {
  projectId?: string;
  /** Active Board/List surface; anything that is not "board" has no lanes to reveal inside. */
  taskView?: string;
  /** Switch the host to Board view. Without it a reveal from List view fails honestly. */
  onChangeToBoard?: () => void;
  /** Clear an active Board/List filter, which is the other way a card is hidden from the lanes. */
  onClearFilter?: () => void;
  addToast?: (message: string, type?: "success" | "error" | "info" | "warning") => void;
  /** @internal injected in tests to keep the wait off real clocks */
  sleep?: (ms: number) => Promise<void>;
  /** @internal i18n string supplier, injected so the hook stays testable without a provider */
  translate?: (key: string, fallback: string) => string;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

export function useTaskReveal({
  projectId,
  taskView,
  onChangeToBoard,
  onClearFilter,
  addToast,
  sleep = defaultSleep,
  translate,
}: UseTaskRevealOptions) {
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlightedElementRef = useRef<HTMLElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = null;
      highlightedElementRef.current?.classList.remove("card--located");
      highlightedElementRef.current = null;
    };
  }, []);

  const clearPreviousHighlight = useCallback(() => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = null;
    highlightedElementRef.current?.classList.remove("card--located");
    highlightedElementRef.current = null;
  }, []);

  const highlightCard = useCallback((element: HTMLElement) => {
    clearPreviousHighlight();
    // The class is applied imperatively rather than through React state on purpose: a state change
    // would re-render every card in the board twice per reveal, and `MailboxView`'s deep-link highlight
    // already established the imperative form for exactly this shape of one-shot attention.
    element.classList.add("card--located");
    highlightedElementRef.current = element;
    highlightTimerRef.current = setTimeout(() => {
      highlightTimerRef.current = null;
      element.classList.remove("card--located");
      if (highlightedElementRef.current === element) highlightedElementRef.current = null;
    }, TASK_REVEAL_HIGHLIGHT_MS);
  }, [clearPreviousHighlight]);

  /** Slide the board sideways by the minimum needed to bring `lane` into view. */
  const scrollBoardToLane = useCallback((board: HTMLElement, lane: HTMLElement) => {
    const laneRect = lane.getBoundingClientRect();
    const boardRect = board.getBoundingClientRect();
    if (!Number.isFinite(laneRect.width) || laneRect.width === 0) return;
    let delta = 0;
    if (laneRect.right > boardRect.right) delta = laneRect.right - boardRect.right;
    else if (laneRect.left < boardRect.left) delta = laneRect.left - boardRect.left;
    if (Math.abs(delta) < 1) return;
    // Instant assignment rather than a smooth scroll: on phones `useColumnScrollSnap` owns the
    // end-of-scroll magnet, and an animated board scroll has its own frames fought by that magnet
    // mid-flight. This also matches how the lane's own vertical reveal writes its scroller.
    board.scrollLeft = board.scrollLeft + delta;
  }, []);

  /**
   * Make the card's lane exist on screen.
   *
   * Two things hide a lane: the Board showing another workflow's lanes, and an active Board/List filter.
   * The aggregate view needs no change at all, because it renders every workflow's lanes and the reveal
   * addresses a lane by (column, workflow) rather than by "the lane called todo".
   */
  const ensureOwningLaneMounted = useCallback(async (column: string, workflowId: string | null) => {
    const findLane = () => findTaskRevealLanes(document, column, workflowId)[0] ?? null;
    const first = findLane();
    if (first) return first;

    const currentSelection = readBoardWorkflowViewSelection(projectId);
    const targetSelection = workflowId ?? ALL_WORKFLOWS_BOARD_VIEW_ID;
    if (currentSelection !== targetSelection) {
      // Same two writes an operator's own dropdown click produces: the durable preference and the
      // broadcast that every mounted consumer converges on. Publishing without the durable write would
      // leave a refresh putting the board back on the old view the operator never chose.
      writeBoardWorkflowSelection(projectId, targetSelection);
      notifyBoardWorkflowSelectionChanged(projectId, targetSelection);
    }
    onClearFilter?.();

    return waitForValue(findLane, { attempts: REVEAL_ATTEMPTS, intervalMs: REVEAL_INTERVAL_MS, sleep });
  }, [onClearFilter, projectId, sleep]);

  const revealTask = useCallback(async (task: Task): Promise<TaskRevealOutcome> => {
    if (typeof document === "undefined") return "no-lane";
    const column = task.column;
    if (!column) return "no-lane";
    const workflowId = taskRevealWorkflowId(task);

    if (taskView !== undefined && taskView !== "board") {
      if (!onChangeToBoard) return "no-lane";
      onChangeToBoard();
      const boardAppeared = await waitForValue(
        () => document.getElementById("board"),
        { attempts: REVEAL_ATTEMPTS, intervalMs: REVEAL_INTERVAL_MS, sleep },
      );
      if (!boardAppeared) return "no-lane";
    }

    const lane = await ensureOwningLaneMounted(column, workflowId);
    if (!lane) return "no-lane";

    /*
    FNXC:TaskReveal 2026-12-03-20:42 (production repro: `no-lane` for a card that was on screen):
    A search result names no workflow, so which lane owns the card is not knowable from the request — it
    is knowable from how many lanes the column contributes. One lane means that lane is the only possible
    owner and may page its backlog for the card; several means a lane may only answer when it already
    holds the id. Counted from the DOM rather than from this hook's own assumptions about the workflow
    list, because the DOM is what the lanes are actually mounted from.
    */
    const soleLaneForColumn = countTaskRevealLanesForColumn(document, column) <= 1;

    let settleOutcome: (outcome: TaskRevealOutcome) => void = () => undefined;
    const settled = new Promise<TaskRevealOutcome>((resolve) => { settleOutcome = resolve; });
    const accepted = notifyTaskRevealRequested(projectId, {
      requestId: `${task.id}:${Date.now()}`,
      taskId: task.id,
      column,
      workflowId,
      soleLaneForColumn,
      onOutcome: (outcome) => settleOutcome(outcome),
    });
    if (accepted === 0) return "no-lane";

    const raced = await Promise.race([
      settled,
      sleep(REVEAL_OUTCOME_TIMEOUT_MS).then(() => "timeout" as const),
    ]);
    if (raced === "timeout") return "not-renderable";
    if (raced !== "revealed") return raced;
    if (!mountedRef.current) return raced;

    const board = document.getElementById("board");
    /*
    The lane answers as soon as it has ISSUED the scroll, and a virtualised lane needs one more commit
    before the row it just scrolled to exists in the DOM — so the element is waited for, never assumed.
    And it is located across the whole board, with its lane read back from the element, rather than
    trusting the lane this hook picked before the request went out: with an unknown workflow that
    pre-pick could only be "the first lane of this column", and washing a card in lane B while sliding the
    board to lane A is exactly the wrong-card/wrong-place split this seam exists to prevent.
    */
    const card = await waitForValue(
      () => findRenderedTaskElement(board ?? document, task.id),
      { attempts: REVEAL_ATTEMPTS, intervalMs: REVEAL_INTERVAL_MS, sleep },
    );
    if (!card) return "not-renderable";
    if (board) {
      const owningLane = card.closest<HTMLElement>(".column") ?? lane;
      scrollBoardToLane(board, owningLane);
    }
    highlightCard(card);
    return "revealed";
  }, [ensureOwningLaneMounted, onChangeToBoard, projectId, scrollBoardToLane, sleep, taskView]);

  const reportRevealFailure = useCallback((task: Task, outcome: TaskRevealOutcome) => {
    if (!addToast) return;
    const t = translate ?? ((key, fallback) => { void key; return fallback; });
    if (outcome === "not-loaded") {
      addToast(t(
        "header.taskRevealNotLoaded",
        "{{id}} is not in its lane on this board — it is probably filtered out or archived.",
      ).replace("{{id}}", task.id), "warning");
      return;
    }
    addToast(t(
      "header.taskRevealNoLane",
      "{{id}} cannot be shown on the board. Open it from the search result instead.",
    ).replace("{{id}}", task.id), "warning");
  }, [addToast, translate]);

  return { revealTask, reportRevealFailure, clearPreviousHighlight };
}
