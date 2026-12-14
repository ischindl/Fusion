import { memo, useMemo, useCallback, useRef } from "react";
import { UiButton, UiSurface } from "./ui";
import { useAutoPaginationSentinel } from "../hooks/useAutoPaginationSentinel";
/*
FNXC:TaskReveal 2026-12-03-19:18:
RUFU-1233 — the lane answers a "show me this card" request. The lane owns its scroll container and its own
paging, so the answer lives in a hook that is handed both rather than doing the work here: finding a
rendered row inside THIS lane's scroller, aligning a loaded-but-unpainted row through the virtualiser, and
fetching this lane's own next page. Never `scrollIntoView`, which would also move the board and fight the
phone snap.
*/
import { useColumnTaskReveal } from "../hooks/useColumnTaskReveal";
import { useVirtualizedList } from "../hooks/useVirtualizedList";
import { useTranslation } from "react-i18next";
import { useFlashOnIncrease } from "../hooks/useFlashOnIncrease";
import { COLUMN_LABELS, COLUMN_DESCRIPTIONS, type Task, type TaskDetail, type Column as ColumnType, type ColumnId, type TaskCreateInput, type GithubIssueAction, type MergeResult } from "@fusion/core";
import { isNearDuplicateCanonicalInactive } from "../../../core/src/duplicates/near-duplicate-canonical";
import { TaskCard } from "./TaskCard";
import { WorktreeGroup } from "./WorktreeGroup";
import { QuickEntryBox } from "./QuickEntryBox";
import { PluginSlot } from "./PluginSlot";
import { groupByWorktree } from "../utils/worktreeGrouping";
import {
  isArchivedColumnRole,
  isCompleteColumnRole,
  isWipColumnRole,
} from "../utils/columnRoles";
import type { ToastType } from "../hooks/useToast";
import type { TaskContextMenuColumnMetadata } from "./TaskContextMenu";
import { ChevronDown, ChevronUp, History } from "lucide-react";
import type { BoardWorkflowDefinition, ModelInfo, BoardWorkflowColumnFlags, RestoreTaskRevertOptions, RestoreTaskRevertResult, RevertTaskOptions, RevertTaskResult } from "../api";
import type { BlockerFanoutEntry } from "../hooks/useBlockerFanout";
import "./Column.css";

/** Shape of a structured transition rejection carried in a 409's `details`. */
interface TransitionRejectionDetail {
  code: string;
  messageKey: string;
  retryable: boolean;
}

/**
 * Pull a typed transition rejection out of an `ApiRequestError`'s `details`
 * (the structured 409 the move/promote endpoints emit under the workflowColumns
 * flag). Returns null for any other error shape (legacy errors are unchanged).
 */
export function extractTransitionRejection(err: unknown): TransitionRejectionDetail | null {
  const details = (err as { details?: Record<string, unknown> } | null)?.details;
  if (!details || typeof details !== "object") return null;
  const { code, messageKey, retryable } = details as Record<string, unknown>;
  if (typeof code === "string" && typeof messageKey === "string") {
    return { code, messageKey, retryable: retryable === true };
  }
  return null;
}

/**
 * Resolve a rejection (by stable code, falling back to its messageKey) to
 * user-facing copy. The static `t()` literals here are what the i18next
 * extractor sees, so the `board.rejection.*` keys persist in the catalog and
 * the surfaces show real copy rather than a raw key. The `messageKey` carried by
 * the rejection is still honored as the lookup so a server-chosen non-default
 * key resolves correctly.
 */
type TFn = (key: string, defaultValue: string) => string;

/*
FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
`unplanned-for-execution` is six different conditions and the refusal now names which one, so the
board resolves its copy from the carried `messageKey` rather than from the code alone. The wire code
is unchanged on purpose: FN-8471 shipped a new code with no client case and the board printed the raw
`board.rejection.unplannedForExecution` key at operators, so an unknown key here falls back to the
generic unplanned sentence — never to a raw key. Each sentence names the next action, and the
plan-review sentence stays observably different from the duplicate/seed sentences (different
subsystems, different remedies). Both public helpers below route through this one function, and
`Column`'s `rejectionCopy` anchor repeats the same literals for the i18next extractor.
*/
function unplannedRejectionCopy(t: TFn, messageKey: string): string {
  switch (messageKey) {
    case "board.rejection.unplannedForExecutionPlanReviewPending":
      return t(
        "board.rejection.unplannedForExecutionPlanReviewPending",
        "Plan Review hasn't reported a passing verdict for this plan yet — wait for Plan Review to finish, then move the card again.",
      );
    case "board.rejection.unplannedForExecutionHumanApprovalPending":
      return t(
        "board.rejection.unplannedForExecutionHumanApprovalPending",
        "This plan is waiting on your approval decision — approve it, or send it back for revision, to release the card.",
      );
    case "board.rejection.unplannedForExecutionPlanningInFlight":
      return t(
        "board.rejection.unplannedForExecutionPlanningInFlight",
        "A planner session is writing this plan right now — wait for it to finish, then move the card again.",
      );
    case "board.rejection.unplannedForExecutionNeedsReplan":
      return t(
        "board.rejection.unplannedForExecutionNeedsReplan",
        "This plan was rejected and needs replanning — run Replan on the card before it can be executed.",
      );
    case "board.rejection.unplannedForExecutionDuplicateRedirect":
      return t(
        "board.rejection.unplannedForExecutionDuplicateRedirect",
        "This card is only a duplicate redirect — resolve it against its canonical card before executing.",
      );
    case "board.rejection.unplannedForExecutionSeedPrompt":
      return t(
        "board.rejection.unplannedForExecutionSeedPrompt",
        "This card hasn't been planned yet — its plan is still just the original request. Plan it first.",
      );
    default:
      return t(
        "board.rejection.unplannedForExecution",
        "This task isn't ready for execution yet — planning or plan review is still outstanding.",
      );
  }
}

/*
FNXC:ReleaseAdmissionWire 2026-11-18-06:20 (RUFU-727 Step 4):
A release-admission refusal names WHICH check stopped the card, and each of these has a different remedy
in a different subsystem: a plan whose stated facts drifted (it gets re-planned), a plan whose Premises
section cannot be parsed (that section gets repaired), a probe that never answered (the repository gets
made readable, then the move is retried), a plan refused three times for the same violation (an operator
Retry, after the plan is fixed), a card that changed under the check (just move it again), a column that
is full (wait for a slot), and a declined attempt that asserted no refusal at all (the board retries by
itself).

`unplanned-for-execution` is the ONE code whose subject is planning readiness, and until now it was also
the fallback sentence for every other code — which is how a card whose own delivery had consumed its plan
premises came to be told, permanently, that plan review was still outstanding. So this group resolves its
own copy and its unknown-key fallback never points at the planning sentence again. Each sentence names the
one action that changes the outcome. Both public helpers below route through this one function, so the
board drag path (messageKey only) and the 409 path (code + messageKey) cannot print two sentences for one
refusal, and the static literals are what the i18next extractor sees — FN-8471's raw-key defect reproduces
exactly when a server code arrives here without a case.
*/
function releaseRejectionCopy(t: TFn, messageKey: string): string {
  switch (messageKey) {
    case "board.rejection.planPremiseStale":
      return t(
        "board.rejection.planPremiseStale",
        "The repository no longer matches a fact this plan states as given, so the card is being re-planned. Wait for the new plan, or amend its Plan Premises, before moving it.",
      );
    case "board.rejection.planPremiseInvalid":
      return t(
        "board.rejection.planPremiseInvalid",
        "This plan's Plan Premises section can't be checked — each premise must be one JSON object on its own bullet. Re-plan the card, or repair that section.",
      );
    case "board.rejection.planPremiseUnavailable":
      return t(
        "board.rejection.planPremiseUnavailable",
        "Git could not answer whether this plan's stated facts still hold, so the card stayed put. Make the repository readable, then move it again.",
      );
    case "board.rejection.planPremiseExhausted":
      return t(
        "board.rejection.planPremiseExhausted",
        "This plan was refused three times for the same premise violation and is parked. Fix the plan, then run Retry on the card to clear the refusal.",
      );
    /*
    FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975):
    Deliberately distinct from the stale and exhausted sentences above: the fact was consumed by
    ANOTHER card's delivery, so the card is not being re-planned and is not parked. The sentence names
    the consuming delivery and the one action that changes the outcome - amending the premises or
    re-scoping the card - because that is the only remedy the class has.
    */
    case "board.rejection.planPremiseForeignDelivery":
      return t(
        "board.rejection.planPremiseForeignDelivery",
        "Another card's delivery changed a fact this plan states as given, so the card stayed put - its plan is not at fault and will not be re-planned for it. Amend the Plan Premises (or re-scope the card) to match the delivered fact, then move it.",
      );
    case "board.rejection.sourceChanged":
      return t(
        "board.rejection.sourceChanged",
        "The card changed while this release was being checked, so nothing moved. Move it again — the check re-reads the card.",
      );
    case "board.rejection.capacityExhausted":
      return t(
        "board.rejection.capacityExhausted",
        "That column is at capacity. Try again when a slot frees up.",
      );
    case "board.rejection.releaseDeferred":
      return t(
        "board.rejection.releaseDeferred",
        "Nothing moved and no check is refusing this card — the board retries the release on its own. You can also move the card yourself.",
      );
    default:
      return t(
        "board.rejection.releaseRefused",
        "This card stayed where it is: the release did not pass its checks. Read the message above for the step to fix.",
      );
  }
}

export function translateRejection(t: TFn, rejection: TransitionRejectionDetail): string {
  switch (rejection.code) {
    case "guard-rejected": {
      /*
      FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
      The promote route's guard-rejected fallback carries `board.rejection.promoteRejected` in its
      messageKey, and routing two sentences under one code by code alone is exactly the drift
      RUFU-1083 measured: the operator of a refused release would read the generic MOVE refusal for a
      refusal that is about a release. The carried key decides which remedy sentence prints; the
      generic move refusal remains the answer for every other guard-rejected body.
      */
      if (rejection.messageKey === "board.rejection.promoteRejected") {
        return t(
          "board.rejection.promoteRejected",
          "The workflow guard still holds this card. Check its plan approval and the target lane's capacity, then try again.",
        );
      }
      return t("board.rejection.guardRejected", "This move is not allowed by the workflow.");
    }
    case "capacity-exhausted":
      return t("board.rejection.capacityExhausted", "That column is at capacity. Try again when a slot frees up.");
    case "unknown-column":
      return t("board.rejection.unknownColumn", "That column doesn't exist in this task's workflow.");
    case "workflow-mismatch":
      return t("board.rejection.workflowMismatch", "Drag can't move a card between workflows. Use the workflow switcher instead.");
    case "merge-blocked":
      return t("board.rejection.mergeBlocked", "This task is blocked from completing until its merge step finishes.");
    /*
    FNXC:CompleteColumnGateEvidence 2026-10-11-19:35 (RUFU-406):
    Copy for the gate-EVIDENCE refusal, deliberately distinct from `merge-blocked` above: that code reports
    missing MERGE evidence (an unlanded or unprovable merge), while this one reports that the card's own
    required workflow gates never reported approvingly — measured 2026-09-29, RUFU-389 reached the terminal
    lane holding a `plan-review` approval and ZERO `code-review` rows, so nothing about its merge diff was
    the problem. Spelled as a static literal because that is what the i18next extractor sees: FN-8471's
    `unplanned-for-execution` shipped as a server code with no client case and printed the raw key at
    operators, so a new rejection code without a case here reproduces that defect.
    */
    case "gate-evidence-missing":
      return t(
        "board.rejection.gateEvidenceMissing",
        "This task can't complete yet — a required workflow gate has not reported an approving verdict.",
      );
    /*
    FNXC:BoardRejections 2026-07-25-04:55:
    FN-8471 added this server-side code without a client case or catalog entry, so
    the default branch fell through to `t(messageKey, messageKey)` and the board
    printed the raw `board.rejection.unplannedForExecution` key at operators. The
    static literal here is also what the i18next extractor sees, so the key must
    be spelled out in the switch rather than resolved via the carried messageKey.

    FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
    One code, six reasons. Resolution now goes through `unplannedRejectionCopy`, which reads the
    carried messageKey for the reason-specific sentence and still cannot print a raw key: an
    unrecognised key lands on the generic unplanned sentence above.
    */
    case "unplanned-for-execution":
      return unplannedRejectionCopy(t, rejection.messageKey);
    /*
    FNXC:ReleaseAdmissionWire 2026-11-18-06:20 (RUFU-727 Step 4):
    Premise-, race-, capacity- and deferral-shaped release refusals. Each code is the engine's own
    rejection value, and the code `release-deferred` is the door declining an attempt without asserting a
    refusal. Every one of these keys resolves through `releaseRejectionCopy`; a code added at the door
    without a case here is FN-8471 again, which `Column.rejection-copy.test.tsx` now fails.

    FNXC:PlanPremiseForeignFalsifier 2026-12-12-07:20 (RUFU-975): the foreign-delivery refusal joins
    this premise-shaped group: it is the engine's own rejection value and resolves through
    `releaseRejectionCopy` like every other code here.
    */
    case "plan-premise-stale":
    case "plan-premise-invalid":
    case "plan-premise-unavailable":
    case "plan-premise-exhausted":
    case "plan-premise-foreign-delivery":
    case "capacity-exhausted-or-no-slot":
    case "source-changed":
    case "release-deferred":
      return releaseRejectionCopy(t, rejection.messageKey);
    case "stale-move-precondition":
      return t(
        "board.rejection.staleMovePrecondition",
        "This card already moved on. Refresh to see where it is now.",
      );
    default:
      return t(rejection.messageKey, rejection.messageKey);
  }
}

/** Translate a bare drag pre-check messageKey (R17 no-move) to copy. The same
 *  static literals as {@link translateRejection} so the extractor keeps them. */
export function translateRejectionKey(t: TFn, messageKey: string): string {
  switch (messageKey) {
    case "board.rejection.guardRejected":
      return t("board.rejection.guardRejected", "This move is not allowed by the workflow.");
    /*
    FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
    The promote route's guard-rejected fallback key resolves here byte-identically to the 409 path,
    so a bare pre-check and a refused release press never print two sentences for one refusal.
    */
    case "board.rejection.promoteRejected":
      return t(
        "board.rejection.promoteRejected",
        "The workflow guard still holds this card. Check its plan approval and the target lane's capacity, then try again.",
      );
    case "board.rejection.unknownColumn":
      return t("board.rejection.unknownColumn", "That column doesn't exist in this task's workflow.");
    case "board.rejection.workflowMismatch":
      return t("board.rejection.workflowMismatch", "Drag can't move a card between workflows. Use the workflow switcher instead.");
    case "board.rejection.mergeBlocked":
      return t("board.rejection.mergeBlocked", "This task is blocked from completing until its merge step finishes.");
    /*
    FNXC:ExecutionAdmissionReason 2026-10-18-09:40 (RUFU-718):
    A bare drag pre-check (R17 no-move) carries only a messageKey, so the reason-specific unplanned
    keys resolve here too — the same sentences as `translateRejection`, from the same function. The
    generic key shares the group rather than standing above it with its own body: an empty `case` is
    a fallthrough, and the shared helper answers the generic key with the generic sentence anyway.
    */
    case "board.rejection.unplannedForExecution":
    case "board.rejection.unplannedForExecutionPlanReviewPending":
    case "board.rejection.unplannedForExecutionHumanApprovalPending":
    case "board.rejection.unplannedForExecutionPlanningInFlight":
    case "board.rejection.unplannedForExecutionNeedsReplan":
    case "board.rejection.unplannedForExecutionDuplicateRedirect":
    case "board.rejection.unplannedForExecutionSeedPrompt":
      return unplannedRejectionCopy(t, messageKey);
    case "board.rejection.staleMovePrecondition":
      return t(
        "board.rejection.staleMovePrecondition",
        "This card already moved on. Refresh to see where it is now.",
      );
    /*
    FNXC:BoardRejections 2026-11-27-16:58 (RUFU-1083):
    A card dragged straight onto Done is refused by the engine's complete-column gate-evidence check with
    the server code `gate-evidence-missing`, and this drag pre-check must answer with the SAME sentence the
    409 path answers with. `translateRejection` had this case and this switch did not, so the bare drag fell
    to the `default` branch -- `t(messageKey, messageKey)` -- which re-renders the key as its own default
    value and prints `board.rejection.gateEvidenceMissing` on the card face even though the `en` catalog
    carries the sentence. The two switches had drifted to 21 keys vs 20 across five independent additions
    (RUFU-662, RUFU-692/RUFU-700, RUFU-708, RUFU-713, RUFU-727); this closes the one real gap. The literal is
    byte-identical to the `translateRejection` case, and `Column.rejection-copy-catalog.test.tsx` now
    compares the two resolvers' outputs for every listed key, so the parity is a test subject, not a
    coincidence.
    */
    case "board.rejection.gateEvidenceMissing":
      return t(
        "board.rejection.gateEvidenceMissing",
        "This task can't complete yet — a required workflow gate has not reported an approving verdict.",
      );
    /*
    FNXC:ReleaseAdmissionWire 2026-11-18-06:22 (RUFU-727 Step 4):
    The release-admission keys resolve here through the SAME helper the 409 path uses — including
    `capacityExhausted`, whose literal moved into the helper so the drag path and the HTTP path cannot
    drift into two sentences for one refusal.
    */
    case "board.rejection.capacityExhausted":
    case "board.rejection.planPremiseStale":
    case "board.rejection.planPremiseInvalid":
    case "board.rejection.planPremiseUnavailable":
    case "board.rejection.planPremiseExhausted":
    case "board.rejection.planPremiseForeignDelivery":
    case "board.rejection.sourceChanged":
    case "board.rejection.releaseDeferred":
    case "board.rejection.releaseRefused":
      return releaseRejectionCopy(t, messageKey);
    default:
      return t(messageKey, messageKey);
  }
}

interface ColumnProps {
  column: ColumnType;
  tasks: Task[];
  projectId?: string;
  maxConcurrent: number;
  /** Execution-worktree ceiling used for the Up Next preview. */
  maxWorktrees: number;
  showWorktreeGrouping: boolean;
  onMoveTask: (id: string, column: ColumnId, optionsOrPosition?: { preserveProgress?: boolean; expectedColumn?: string } | number) => Promise<Task>;
  /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 — every host that renders a LIVE card forwards Boost,
     so the affordance is not tied to one surface. Omitting it withholds the button. */
  onBoostTask?: (id: string, scope: { expectedColumn: string; expectedColumnEntryAt: string }) => Promise<Task>;
  /* FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999): the operator's manual release request, forwarded to every card this column renders. */
  onPromoteTask?: (id: string) => Promise<Task>;
  onPauseTask?: (id: string) => Promise<Task>;
  onUnpauseTask?: (id: string) => Promise<Task>;
  onArchiveTask?: (id: string, options?: { removeLineageReferences?: boolean }) => Promise<Task>;
  onUnarchiveTask?: (id: string) => Promise<Task>;
  onResetTask?: (id: string, options?: { description?: string }) => Promise<Task>;
  onDuplicateTask?: (id: string, options?: { workflowId?: string }) => Promise<Task>;
  onMergeTask?: (id: string) => Promise<MergeResult>;
  onOpenDetail: (task: Task | TaskDetail) => void;
  /** App-owned ingestion seam for a refinement created from a card's own Refine dialog. */
  onRefinementCreated?: (task: Task) => void;
  onOpenGroupModal?: (groupId: string) => void;
  addToast: (message: string, type?: ToastType) => void;
  onQuickCreate?: (input: TaskCreateInput) => Promise<Task | void>;
  autoMerge?: boolean;
  /** Project merge strategy for Task Detail-equivalent card context actions. */
  mergeStrategy?: string;
  /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 removed the header overflow menu's auto-approve
     shortcut along with that menu. The project approval setting itself is unchanged and still
     lives in Settings. */
  globalPaused?: boolean;
  onUpdateTask?: (
    id: string,
    updates: { title?: string; description?: string; dependencies?: string[]; githubTracking?: { enabled?: boolean } }
  ) => Promise<Task>;
  onRetryTask?: (id: string) => Promise<Task>;
  onOpenChatWithPrefill?: (prefillText: string) => void;
  onRevertTask?: (id: string, body?: RevertTaskOptions) => Promise<RevertTaskResult>;
  /*
  FNXC:TaskRevert 2026-09-15-10:00 (FN-416):
  Reverted work is identified by a card label in its own column. Its resolution action is now a
  single context-menu entry — restore the revert — so that is what must reach the in-column card;
  the former Delete/Revise button pair and its `onReviseTask` prop are gone.
  */
  onRestoreRevertTask?: (id: string, body?: RestoreTaskRevertOptions) => Promise<RestoreTaskRevertResult>;
  onDeleteTask?: (id: string, options?: {
    removeDependencyReferences?: boolean;
    removeLineageReferences?: boolean;
    githubIssueAction?: GithubIssueAction;
  }) => Promise<Task>;
  /*
  FNXC:TaskQueueOrder 2026-09-17-12:07:
  FN-509 removed the per-column display-order props with the "…" menu that offered them. Ordering is
  now a single non-configurable policy shared by Board, Lane, and ListView; do not reintroduce a
  sort prop here, because a lane whose visible order can diverge from the queue order is exactly the
  confusion this change removes.
  */
  /**
   * FNXC:BoardColumnCount 2026-09-16-21:24: FN-475 — exact task count for THIS column only, never a
   * board-wide or collection-wide total. Supplied when a server-paged lane knows its own exact count
   * (a complete lane outside search); otherwise omitted so the badge falls back to the loaded cards
   * of this column.
   */
  totalTaskCount?: number;
  serverHasMore?: boolean;
  serverLoadingMore?: boolean;
  serverPaginationError?: "timeout" | "invalid-continuation" | "request-failed" | null;
  serverProgressKey?: string;
  paginationCollectionKey?: string;
  paginationActive?: boolean;
  onLoadMoreServer?: () => Promise<void>;
  /*
  FNXC:ArchiveLane 2026-12-02-07:19 (RUFU-564):
  The archived lane is COLLAPSED BY DEFAULT and its rows are loaded lazily. Upstream's shape, and for a
  reason the board's read-cost guard exists to enforce: an archive is the one collection on the board
  that grows without bound, so a lane that renders it eagerly would pay for every retained card on every
  board paint. Only the archived lane receives these props; no other lane can collapse.
  */
  collapsed?: boolean;
  onToggleCollapse?: () => void;
  onRetryServer?: () => Promise<void>;
  allTasks?: Task[];
  availableModels?: ModelInfo[];
  /**
   * Called when the user clicks the "Plan" button in the inline create card.
   */
  onPlanningMode?: (initialPlan: string, workflowId?: string | null) => void;
  onOpenDetailWithTab?: (task: Task | TaskDetail, initialTab: "changes" | "retries" | "workflow") => void;
  favoriteProviders?: string[];
  favoriteModels?: string[];
  onToggleFavorite?: (provider: string) => void;
  onToggleModelFavorite?: (modelId: string) => void;
  /** When true, search is active — bypass pagination so all matching tasks are visible. */
  isSearchActive?: boolean;
  /** Called when user clicks a mission badge on a task card */
  onOpenMission?: (missionId: string) => void;
  /** Timestamp (ms) when task data was last confirmed fresh from the server. Used for freshness-aware stuck detection. */
  lastFetchTimeMs?: number;
  /** Per-task card-placed custom field definitions (U13/KTD-14). */
  taskCardFieldDefs?: ReadonlyMap<string, import("../api").WorkflowFieldDefinition[]>;
  /** Trusted aggregate-board workflow badges keyed by task id; omitted in per-workflow and non-board surfaces. */
  taskWorkflowBadges?: ReadonlyMap<string, { workflowId: string; workflowName: string; workflowIcon?: string }>;
  /** Precomputed blocker fanout keyed by blocker task ID. */
  blockerFanoutMap?: ReadonlyMap<string, BlockerFanoutEntry>;
  /** Whether GitHub CLI auth is available for creating PRs from task cards. */
  prAuthAvailable?: boolean;
  // ── U9 workflow-columns (flag-ON) additive props ─────────────────────────
  /** True when the board is in multi-lane workflow mode. Switches column behavior from legacy ids to trait flags. */
  /*
  FNXC:WorkflowResolvedColumns 2026-07-29-00:00 (U12 — R8 drift conversion):
  The ids of tasks whose own column is a hold lane in THEIR OWN workflow, for the worktree
  grouping's upcoming-work list. Task ids rather than column ids because column ids are
  namespaced per workflow and two workflows can disagree about the same name (PR #2625
  review). Board resolves it; Lane does not pass it and keeps the legacy-id fallback.
  */
  holdTaskIds?: ReadonlySet<string>;
  workflowMode?: boolean;
  /** Workflow id for column-aware task creation in workflow mode. */
  workflowId?: string;
  /** Real workflow choices for the quick-add selector in workflow mode. */
  workflowOptions?: BoardWorkflowDefinition[];
  /** Default workflow target for quick-add when the parent view is aggregate or stale. */
  defaultWorkflowId?: string | null;
  /** Display name for this column, from the workflow definition. */
  columnDisplayName?: string;
  /** Optional explanatory copy from the workflow definition. */
  columnDescription?: string;
  /** Resolved trait flags for this column (workflow mode). */
  columnFlags?: BoardWorkflowColumnFlags;
  /** Ordered workflow columns for deriving context-menu move targets in workflow mode. */
  workflowContextMenuColumns?: readonly TaskContextMenuColumnMetadata[];
  /** Per-task workflow columns for aggregate Board cards whose tasks come from different workflows. */
  taskContextMenuColumnsByTaskId?: ReadonlyMap<string, readonly TaskContextMenuColumnMetadata[]>;
  /** Opens the existing History route. */
  onOpenHistory?: () => void;
}

/*
FNXC:BoardLaneFailureNotEmpty 2026-11-09-14:38 (RUFU-907):
A lane whose read FAILED must not render the lane's EMPTY markup.

MEASURED SYMPTOM. A cold project load issued 178 `/api/` calls (72,5 s of accumulated API time); some
lane reads rejected inside that burst and the board showed `Done 0` for a project whose
`GET /api/tasks/page?columns=done&limit=50` answered `tasks=50 total=100`. The lane body rendered
`<div class="empty-column">No tasks</div>` — byte-identical to a lane the project genuinely has nothing
in — so the only contradiction was a small footer line about "Older tasks", whose copy names pagination
rather than the first page, and whose Retry had no automatic partner.

The invariant: an empty result and an unknown result are different claims, and the DOM must say which
one it is. This is `TaskLaneCache`'s "a miss is UNKNOWN, never EMPTY" rule at the render seam.

Authoring note: a lowercase render FUNCTION, not a component declared in here — a nested component
definition would be a new element type on every Column render and would remount the Retry button
(AGENTS.md "Never Declare A Component Inside Another Component").
*/
function renderLaneLoadFailure(
  t: (key: string, fallback: string) => string,
  onRetryServer: (() => Promise<void>) | undefined,
) {
  return (
    <div className="column-load-error" role="alert" data-testid="column-load-error">
      <span>{t("column.loadError", "Tasks in this lane could not be loaded.")}</span>
      <UiButton type="button" className="btn btn-sm" onClick={() => void onRetryServer?.()}>
        {t("common.retry", "Retry")}
      </UiButton>
    </div>
  );
}

function ColumnComponent({ column, tasks, projectId, maxWorktrees, showWorktreeGrouping, onOpenHistory, onMoveTask, onBoostTask, onPromoteTask, onPauseTask, onUnpauseTask, onArchiveTask, onUnarchiveTask, onResetTask, onDuplicateTask, onMergeTask, onOpenDetail, onRefinementCreated, onOpenGroupModal, addToast, onQuickCreate, autoMerge, mergeStrategy = "direct", globalPaused, onUpdateTask, onRetryTask, onOpenChatWithPrefill, onRevertTask, onRestoreRevertTask, onDeleteTask, totalTaskCount, serverHasMore, serverLoadingMore, serverPaginationError, serverProgressKey, paginationCollectionKey, paginationActive = true, onLoadMoreServer, onRetryServer, collapsed, onToggleCollapse, allTasks, availableModels, onPlanningMode, onOpenDetailWithTab, favoriteProviders, favoriteModels, onToggleFavorite, onToggleModelFavorite, isSearchActive, onOpenMission, lastFetchTimeMs, taskCardFieldDefs, taskWorkflowBadges, blockerFanoutMap, prAuthAvailable, holdTaskIds, workflowMode, workflowId, workflowOptions, defaultWorkflowId, columnDisplayName, columnDescription, columnFlags, workflowContextMenuColumns, taskContextMenuColumnsByTaskId }: ColumnProps) {
  const { t } = useTranslation("app");
  // Anchor the board.rejection.* catalog keys for the i18next extractor (it
  // scopes `t` to the useTranslation binding, so the shared translateRejection
  // helper's calls are not statically discovered). These resolve the same copy.
  const rejectionCopy = useMemo(() => ({
    guardRejected: t("board.rejection.guardRejected", "This move is not allowed by the workflow."),
    capacityExhausted: t("board.rejection.capacityExhausted", "That column is at capacity. Try again when a slot frees up."),
    unknownColumn: t("board.rejection.unknownColumn", "That column doesn't exist in this task's workflow."),
    workflowMismatch: t("board.rejection.workflowMismatch", "Drag can't move a card between workflows. Use the workflow switcher instead."),
    mergeBlocked: t("board.rejection.mergeBlocked", "This task is blocked from completing until its merge step finishes."),
    /*
    FNXC:BoardRejections 2026-11-27-16:58 (RUFU-1083):
    The anchor carried 13 entries while both resolvers resolved 21 keys, and the missing 8 were not random:
    the gate-evidence key plus the 7 release-admission keys were added to the resolvers and never to this
    object. `board.rejection.gateEvidenceMissing` was still in the `en` catalog only because RUFU-727 listed
    it by hand -- an entry nothing in the build discovers any more, so a catalog regeneration would drop it
    and the refusal would print its key at operators. Anchoring it here is what makes it extractor-visible.
    The 7 release keys are deliberately NOT anchored: RUFU-727 shipped them untranslated ON PURPOSE (its
    commit says "No locale JSON is edited: an unmapped key falls back to the shipped English literal"), so
    anchoring them would silently reverse that decision and inject machine-review prose into 7 locales.
    Column.rejection-copy-catalog.test.tsx states that split as an if-and-only-if instead of counting it.
    */
    gateEvidenceMissing: t("board.rejection.gateEvidenceMissing", "This task can't complete yet — a required workflow gate has not reported an approving verdict."),
    /*
    FNXC:ExecutionAdmissionReason 2026-10-18-09:12 (RUFU-718):
    The extractor scopes `t` to this `useTranslation("app")` binding, so the shared helpers' calls are
    not statically discovered and this anchor is what keeps the keys in the catalog. The generic
    `unplannedForExecution` anchor was missing entirely, and every reason-specific key would have been
    missing with it — the board would ship untranslated keys for a refusal it can now explain.
    */
    unplannedForExecution: t("board.rejection.unplannedForExecution", "This task isn't ready for execution yet — planning or plan review is still outstanding."),
    unplannedForExecutionPlanReviewPending: t("board.rejection.unplannedForExecutionPlanReviewPending", "Plan Review hasn't reported a passing verdict for this plan yet — wait for Plan Review to finish, then move the card again."),
    unplannedForExecutionHumanApprovalPending: t("board.rejection.unplannedForExecutionHumanApprovalPending", "This plan is waiting on your approval decision — approve it, or send it back for revision, to release the card."),
    unplannedForExecutionPlanningInFlight: t("board.rejection.unplannedForExecutionPlanningInFlight", "A planner session is writing this plan right now — wait for it to finish, then move the card again."),
    unplannedForExecutionNeedsReplan: t("board.rejection.unplannedForExecutionNeedsReplan", "This plan was rejected and needs replanning — run Replan on the card before it can be executed."),
    unplannedForExecutionDuplicateRedirect: t("board.rejection.unplannedForExecutionDuplicateRedirect", "This card is only a duplicate redirect — resolve it against its canonical card before executing."),
    unplannedForExecutionSeedPrompt: t("board.rejection.unplannedForExecutionSeedPrompt", "This card hasn't been planned yet — its plan is still just the original request. Plan it first."),
    staleMovePrecondition: t("board.rejection.staleMovePrecondition", "This card already moved on. Refresh to see where it is now."),
    /*
    FNXC:ReleaseAffordance 2026-12-14-10:30 (RUFU-999):
    The promote route's guard-rejected fallback is operator-facing refusal copy, so unlike RUFU-727's
    release-admission family (deliberately shipped untranslated) it IS anchored and shipped in all
    seven catalogs: an operator reading a refused release must read a translated sentence, and the
    extractor only sees keys anchored here.
    */
    promoteRejected: t("board.rejection.promoteRejected", "The workflow guard still holds this card. Check its plan approval and the target lane's capacity, then try again."),
  }), [t]);
  void rejectionCopy;
  /*
  FNXC:TaskQueueOrder 2026-09-17-12:07:
  FN-509 REMOVED the column "…" menu, so the menu-open flag, its outside-click/Escape listeners, its
  container ref, and the two bulk-action busy flags are gone with it. The display order is now fixed
  (see `sortTasksForDisplayColumn`), so there is nothing left for a per-column menu to configure.

  The individual task operations the menu used to batch — replan, pause — and their endpoints are
  untouched; only the column-level shortcuts are retired. History and the Auto-merge toggle were
  always independent header controls and stay exactly where they were.
  */
  /*
  FNXC:WorkflowColumnDescriptions 2026-07-22-12:30:
  Whitespace-only values can exist in pre-editor/custom IR. Treat them as
  absent so they retain lifecycle fallback rather than creating a blank shell.
  */
  const resolvedColumnDescription = columnDescription?.trim() ? columnDescription : COLUMN_DESCRIPTIONS[column];
  /*
  FNXC:WorkflowResolvedColumns 2026-09-07-18:19 (RUFU-195, replayed by RUFU-546 on 2026-11-08):
  This was the only role question in the file still asked as `trait || literal`. The OR is a split
  brain, not a fallback: with flags PRESENT and `complete` false, `column === "done"` could still
  answer complete, so a board that renamed its terminal lane kept showing the done-lane affordance on
  a legacy-id column that is no longer terminal. `isCompleteColumnRole` answers trait-first and reaches
  the legacy id only when flags are genuinely absent — the convention recorded above for WIP, which
  `column-role-degraded-flags.test.ts` pins for the other roles.

  Replay note: `main` independently answered the same question by gating the literal on
  `!workflowMode` and marking it DELIBERATE-LITERAL. That gate substitutes a BOARD-level boolean for
  the PER-COLUMN question, which is exactly what the note above at `isWipProcessingColumn` rejects —
  a workflow-mode board whose terminal column carries no resolved traits answered `false` for every
  role there. The helper is the convention's answer, so the replayed conversion wins and the literal
  (with its allowance) is gone rather than re-marked.

  FNXC:LifecycleColumnCensus 2026-11-12-15:57 (RUFU-546): why the conversion has THIS shape. Two
  ratchets reject a conversion that only looks wired, and neither runs in `pnpm lint`, `pnpm test` or
  `pnpm verify:fast` -- `check:inert-flag-seams` fails a conversion that adds a trailing OPTIONAL
  lane/flag parameter which no production call site supplies (a literal `undefined` does not count),
  and `check:inert-sync-lane-conversions` fails a guard fed by `store.resolveTaskWorkflowIrSync`, which
  answers the DEFAULT workflow in PostgreSQL and therefore behaves exactly like the literal it replaced.
  Adding a `columnFlags` parameter here would have tripped the first; this one adds none -- the
  metadata object `BoardView` already builds for the column is the argument -- and the answer is read
  from resolved traits, not from a sync resolver, which is why both checks stay at zero on this file.
  */
  const isCompleteColumn = isCompleteColumnRole(columnFlags, column);
  /*
  FNXC:ArchiveLane 2026-12-02-07:19 (RUFU-564):
  Trait-first with the legacy id fallback, the same resolved-role helper the action model and the store
  use — a renamed archive lane collapses and lazy-loads exactly like the built-in one.
  */
  const isArchived = isArchivedColumnRole(columnFlags, column);
  const isCollapsed = isArchived && collapsed === true;
  const displayedTaskCount = totalTaskCount ?? tasks.length;
  const countFlashing = useFlashOnIncrease(displayedTaskCount);
  const getTaskContextMenuColumns = useCallback((task: Task) => (
    taskContextMenuColumnsByTaskId?.get(task.id) ?? workflowContextMenuColumns
  ), [taskContextMenuColumnsByTaskId, workflowContextMenuColumns]);
  const getTaskColumnFlags = useCallback((task: Task) => (
    getTaskContextMenuColumns(task)?.find((candidate) => candidate.id === task.column)?.flags ?? (task.column === column ? columnFlags : undefined)
  ), [column, columnFlags, getTaskContextMenuColumns]);
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-23:55:
  HOISTED so `getTaskColumnFlags` can be a DEPENDENCY below, not merely a closed-over value.

  It previously sat after this callback, with a note observing that the body only runs during render
  so the const is initialised by then. That is true of the BODY and false of the dependency array,
  which evaluates eagerly — so the reference could not be listed, and the callback silently kept the
  closure built during the PRE-LOAD render, over an empty trait map. The note reasoned about
  declaration order and nothing about staleness, which is how it read as considered.

  Both callbacks close over props only, so the move is mechanical: no behaviour rides on it beyond
  making the dependency expressible.
  */
  const resolveNearDuplicateCanonicalInactive = useCallback((task: Task): boolean | undefined => {
    const nearDuplicateOf = task.sourceMetadata?.nearDuplicateOf;
    if (typeof nearDuplicateOf !== "string" || !allTasks) {
      return undefined;
    }
    const canonical = allTasks.find((candidate) => candidate.id === nearDuplicateOf);
    /* The canonical's OWN flags — a different task from the card being rendered, so this must not
       reuse the row's flags. */
    return isNearDuplicateCanonicalInactive(canonical, canonical ? getTaskColumnFlags(canonical) : undefined);
  }, [allTasks, getTaskColumnFlags]);

  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-00:10 (fleet — one role question, one answer):
  The shared role helpers replace the `workflowMode ? trait : literal` ternaries.

  They are NOT identical, and the difference is the point. `workflowMode` is a BOARD-level boolean
  (`Boolean(boardWorkflows?.workflows.length)`) standing in for a PER-COLUMN question, so when the
  board is in workflow mode but THIS column has no resolved traits — a column the workflow no longer
  declares, which is exactly what a mid-flight workflow edit leaves behind — the old form answered
  `false` for every role. Not "fall back to the id": no role at all, so promote and bulk
  affordances silently vanished from that column.

  The helpers ask per column and fall back to the legacy id only when the flags are genuinely absent,
  which also covers the pre-load window the old form handled via `workflowMode === false`. Deliberate
  behaviour change, documented rather than silent; covered by column-role-degraded-flags.test.ts.
  */
  const isWipProcessingColumn = isWipColumnRole(columnFlags, column);
  /*
  FNXC:WorktreeGroupingSetting 2026-06-27-22:30:
  The project setting is an explicit show/hide control: worktree grouping and labels render only when enabled and only for the board's WIP/processing column. Turning it off must leave plain task cards with no legacy group shell in either legacy or workflow-mode columns.
  */
  const showWorktreeGroups = showWorktreeGrouping === true && isWipProcessingColumn;
  /*
  FNXC:BoardColumnCount 2026-09-16-20:37:
  Operator requirement: the column header shows ONLY the number of tasks in that lane (e.g. `4`),
  never an `executing/total` ratio. The executing half was judged noisy — it duplicated signal that
  already reads better on the cards themselves — so every column role (complete, WIP, hold, intake,
  review, custom workflow lane) now renders the same single count with an `N tasks` aria-label.
  The former header↔card-glow agreement constraint no longer applies to the header: the card glow
  keeps its own shared predicate (`isTaskAgentActive` -> `isRunningAgentTask`) and the footer keeps
  the live-agent Running population, so neither surface loses its meaning.
  */
  /*
  FNXC:BoardColumnWindowing 2026-09-07-16:03:
  Every ordinary Board lane mounts only its measured viewport window, including search results. The result signature resets geometry when a different search collection arrives; worktree grouping remains exempt because its provider is already bounded by execution capacity.
  */
  const stableCollectionKey = paginationCollectionKey ?? `${projectId ?? "default"}:${column}:${isSearchActive ? "search" : "board"}`;

  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-20:10 (PR #2772 review — my own inert conversion):
  The dependency flags `groupByWorktree` needs, derived from the per-task column metadata this
  component already receives.

  I gave `groupByWorktree` a `dependencyColumnFlags` parameter and then left this — its only board
  caller — passing four arguments. So `depFlags` was always undefined, every dependency fell to the
  legacy-id branch, and the conversion changed nothing while the census counted it. Exactly the
  half-conversion I have been flagging in other people's work; caught here by review, not by me.

  Keyed by the DEPENDENCY's task id, holding the flags of the column that task is currently in —
  the same derivation ListView's `getTaskColumnFlags` uses, and per-task rather than per-column-id so
  two workflows reusing an id cannot answer for each other.
  */
  const dependencyColumnFlags = useMemo(() => {
    const index = new Map<string, TaskContextMenuColumnMetadata["flags"]>();
    if (!taskContextMenuColumnsByTaskId) return index;
    for (const candidate of allTasks ?? tasks) {
      const own = taskContextMenuColumnsByTaskId.get(candidate.id);
      if (!own) continue;
      index.set(candidate.id, own.find((entry) => entry.id === candidate.column)?.flags);
    }
    return index;
  }, [allTasks, tasks, taskContextMenuColumnsByTaskId]);

  /*
  FNXC:CapacityModel 2026-08-21-15:45:
  FN-282 requires the board's Up Next preview to use execution-worktree capacity rather than the independent AI-task ceiling.
  The configured max can be shadowed by an enabled worktree cap, so showing it here would promise slots the scheduler cannot grant.
  */
  const worktreeGroups = useMemo(() => {
    if (!showWorktreeGroups) return [];
    return groupByWorktree(tasks, allTasks ?? tasks, maxWorktrees, holdTaskIds, dependencyColumnFlags);
    // `holdTaskIds` IS a dependency: the board resolves it after the workflows fetch, so
    // omitting it would pin the first-paint value and the upcoming-work list would keep
    // using the legacy-id fallback for the rest of the session. This repo has no
    // react-hooks/exhaustive-deps rule, so nothing catches that but reading it.
  }, [showWorktreeGroups, tasks, allTasks, maxWorktrees, holdTaskIds, dependencyColumnFlags]);

  const columnBodyRef = useRef<HTMLDivElement | null>(null);
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  /*
  FNXC:BoardNavigation 2026-09-09-22:29:
  Every lane virtualizer starts at the first task. Board additionally replays a scroll event at each arrival boundary so a retained Column cannot keep terminal geometry, while later task refreshes leave user-owned scrolling untouched.
  */
  /*
  FNXC:BoardNavigation 2026-09-09-22:29:
  Board lanes always initialize their virtual window at the first task. Board's arrival boundary may also reset an already-mounted lane and dispatch scroll; keep this local alignment at start, while ordinary task refreshes remain free to preserve the user's later position.
  */
  /*
  FNXC:BoardOrdering 2026-11-13-13:30:
  RUFU-526 measured this in a real Chromium phone lane (`board-attention-viewport-browser.test.ts`):
  the lane-head read delivers the attention-ranked head, so the card that must be met first ARRIVES AT
  THE HEAD of a lane the operator is already looking at — which is a PREPEND to the virtualiser's key
  list. With `followStartOnPrepend` off, the hook's prepend compensation adds that unmeasured row's
  320 px estimate to `scrollTop`, so the card the ladder just promoted to rank zero is pushed above the
  fold (measured: lane body `scrollTop` 320, card top -218, i.e. exactly the "buried by 200 idle cards"
  symptom this card exists to remove, re-created by the client's own scroll bookkeeping).

  The hook already owns the correct rule and needs no change: "within one CSS pixel of the start stays
  at zero so the new row appears immediately; a user-owned position below that threshold keeps the
  existing height compensation and visible anchor". Only the OPT-IN was too narrow — it was written for
  the Complete lane, the one lane whose head was previously the only place rows arrived. Now every lane
  whose order runs the attention ladder has a head that arrives, so the opt-in follows the ladder's own
  lane roles: the same `manualIntake` flag `sortTasksForDisplayColumn` excludes by (newest-first by
  design, no waiting queue to rank) and the Complete branch it already covers.

  Surface check: this is Column-only on purpose. The List's phone branch (`.list-cards`) mounts no
  virtualiser scroll container at all — `listScrollRef` is attached only to `.list-table-container` — so
  the hook has no scroller to compensate there and the cards surface cannot exhibit the write. The table
  branch keeps its own user-chosen sort semantics, which the ladder does not own.
  */
  const attentionRankedColumn = columnFlags?.manualIntake !== true && !isCompleteColumn;
  const virtualList = useVirtualizedList({
    collectionKey: stableCollectionKey,
    keys: showWorktreeGroups ? [] : tasks.map((task) => task.id),
    scrollRef: columnBodyRef,
    estimateHeight: 320,
    maxRenderedRows: 40,
    initialAlign: "start",
    followStartOnPrepend: isCompleteColumn || attentionRankedColumn,
  });
  const visibleTasks = showWorktreeGroups
    ? tasks
    : virtualList.visibleKeys.flatMap((id) => {
        const task = taskById.get(id);
        return task ? [task] : [];
      });
  const autoPagination = useAutoPaginationSentinel({
    rootRef: columnBodyRef,
    hasMore: Boolean(serverHasMore),
    loading: Boolean(serverLoadingMore),
    onLoadMore: onLoadMoreServer ?? (() => undefined),
    direction: "end",
    enabled: paginationActive && !showWorktreeGroups && !serverPaginationError,
    progressKey: serverProgressKey,
    collectionKey: stableCollectionKey,
  });
  /*
  FNXC:TaskReveal 2026-12-03-19:26:
  RUFU-1233 — "locate this card" reaches the lane that owns it. The hook is called here rather than the
  logic living in this file: Column is effect-free by construction, and the reveal needs a subscription,
  a pending request and a bounded paging loop.
  */
  const loadedTaskIdSet = useMemo(() => new Set(taskById.keys()), [taskById]);
  useColumnTaskReveal({
    ...(projectId ? { projectId } : {}),
    column,
    ...(workflowId ? { workflowId } : {}),
    loadedTaskIds: loadedTaskIdSet,
    scrollerRef: columnBodyRef,
    // Worktree-grouped mode hands the virtualiser `keys: []`, so it has no row to align to and the
    // reveal must fall back to its own within-scroller movement instead of a bogus alignment.
    ...(showWorktreeGroups ? {} : { scrollToKey: virtualList.scrollToKey }),
    hasMore: Boolean(serverHasMore),
    loadingMore: Boolean(serverLoadingMore),
    paginationError: Boolean(serverPaginationError),
    ...(onLoadMoreServer ? { onLoadMore: onLoadMoreServer } : {}),
  });
  /*
  FNXC:WorkflowResolvedColumns 2026-07-30-19:45 (Phase B — third attempt, this time with the
  fixtures migrated instead of the arm defended):
  The `|| column === "triage"` arm was the LEGACY-board path: before workflow lanes, only the
  hardcoded intake column offered inline create. U12 deleted the legacy board, Board is Column's
  only consumer, and it passes `workflowMode` at all three render sites — so the arm is unreachable
  in production.

  I deleted it twice before and reverted both times, because four Column tests render without
  `workflowMode` and went red. That was the delete-only rule working: a behaviour change means the
  branch was not dead FOR THOSE CALLERS. The callers in question are fixtures, not production, so
  the honest fix is to migrate them to the shape Board actually uses rather than keep an arm alive
  to satisfy them. Done in Column.test.tsx alongside this.

  Deliberately NOT solved by defaulting `workflowMode` to true: role-dependent behavior shares that
  flag, so a global default would silently reinterpret every other fixture in the file.
  */
  const canCreateInColumn = Boolean(onQuickCreate && workflowMode);

  const handleQuickCreate = useCallback(
    (input: TaskCreateInput) => {
      if (!onQuickCreate) return Promise.resolve();
      if (workflowMode) {
        /*
        FNXC:QuickAddStart 2026-07-22-17:45:
        The Quick Add Start intent may carry a workflow-validated initial Todo column.
        Preserve that explicit create destination; ordinary Save has no column and continues
        to inherit this rendered intake column.
        */
        return onQuickCreate({
          ...input,
          column: input.column ?? column,
          ...(input.workflowId !== undefined ? { workflowId: input.workflowId } : (workflowId ? { workflowId } : {})),
        });
      }
      return onQuickCreate(input);
    },
    [column, onQuickCreate, workflowId, workflowMode],
  );

  /*
  FNXC:TaskQueueOrder 2026-09-17-12:07:
  FN-509 removed the column "…" menu and with it the column-level Replan All / Stop All shortcuts and
  the per-column sort control. The individual task operations and their endpoints are untouched —
  only the batch entry point is gone.

  FNXC:HumanMergeApproval 2026-09-17-18:09:
  FN-514 removed the review-lane merge control that used to live here, so this header no longer needs
  the review-lane role at all: nothing it renders is lane-conditional any more.
  */

  return (
    <UiSurface
      className={`column${isArchived ? " column-archived" : ""}${isCollapsed ? " column-collapsed" : ""}`}
      data-column={column}
      /*
      FNXC:TaskReveal 2026-12-03-19:18:
      RUFU-1233 — in the aggregate workflow view several lanes share one column name, so a reveal cannot
      address a lane by `data-column` alone: it would grab whichever workflow's lane happens to come
      first and scroll to the wrong card. The owning workflow is therefore part of the lane's identity.
      An empty string is the honest "no workflow" value — it is never confused with a real id.
      */
      data-workflow-id={workflowId ?? ""}
      /* FNXC:ArchiveLane 2026-12-02-07:19 (RUFU-564): The archived lane's collapsed state is observable, not merely a class name; only an archived lane renders the attribute. */
      data-collapsed={isArchived ? String(isCollapsed) : undefined}
    >
      <div className="column-header">
        <div className={`column-dot dot-${column}`} />
        <h2>{workflowMode ? (columnDisplayName ?? COLUMN_LABELS[column] ?? column) : (COLUMN_LABELS[column] ?? column)}</h2>
        <span
          className={`column-count${countFlashing ? " count-flash" : ""}`}
          aria-label={t("column.taskCount", "{{total}} tasks", { total: displayedTaskCount.toLocaleString() })}
        >
          <span>{displayedTaskCount.toLocaleString()}</span>
        </span>
        {/* FNXC:NativeShell 2026-09-09-18:24: Every resolved complete lane, including custom empty lanes, owns the sole History entry point. */}
        {isCompleteColumn && onOpenHistory && (
          <UiButton
            type="button"
            className="btn btn-icon btn-sm column-history-button"
            onClick={onOpenHistory}
            aria-label={t("column.openHistory", "Open History")}
            title={t("column.openHistory", "Open History")}
            data-testid={`column-history-${column}`}
          >
            <History />
          </UiButton>
        )}
        {/*
        FNXC:ArchiveLane 2026-12-02-07:19 (RUFU-564):
        The archived lane's expand/collapse control — re-adopted from upstream on the existing
        `btn btn-icon btn-sm` primitive, and NOT a column menu: FN-509 deleted this header's "…" menu on
        this line, and nothing here resurrects a popover. Directional chevrons stay explicit so the
        collapsed state is legible in a compact header.
        */}
        {isArchived && onToggleCollapse && (
          <UiButton
            type="button"
            className="btn btn-icon btn-sm column-collapse"
            onClick={onToggleCollapse}
            title={collapsed ? t("column.expandArchivedTitle", "Expand archived tasks") : t("column.collapseArchivedTitle", "Collapse archived tasks")}
            aria-label={collapsed ? t("column.expandArchivedLabel", "Expand archived tasks") : t("column.collapseArchivedLabel", "Collapse archived tasks")}
          >
            {collapsed ? <ChevronDown size={16} /> : <ChevronUp size={16} />}
          </UiButton>
        )}
        {/* FNXC:OfficialDashboardDesign 2026-09-13-00:38: The Header owns the sole New Task action, so column headers retain no duplicate button or click shell. */}
        {/*
        FNXC:HumanMergeApproval 2026-09-17-18:09:
        FN-514 REMOVED the review column's Auto-merge toggle. It was a project-wide switch sitting on a
        lane header, which could not answer the question an operator actually has about ONE card, and
        flipping it silently changed every other card's delivery. The per-task delivery lock replaces
        it: armed at creation or from the card's own menu, and decided in Task Detail with «Créer PR»,
        «Merger» or «Refuser».

        What was deliberately NOT removed: the project Auto-merge SETTING itself, the PR/branch-group
        policies, and existing per-task `autoMerge` overrides. They keep their meaning and are still
        edited in Settings; only this lane-header control is gone. No empty label, input, slider,
        title or aria-label survives it — the header now ends with the History button.

        The shared toggle styles remain in styles.css because the plan-approval control still uses
        them; deleting them would break an unrelated affordance.
        */}
        {/* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 removed the column "…" menu. No empty button
            shell, click target, popover container, or aria-label survives it. */}
      </div>
      {!isCollapsed && resolvedColumnDescription && (
        <p className="column-desc">{resolvedColumnDescription}</p>
      )}
      {!isCollapsed && (
      <div className="column-body" ref={columnBodyRef} onScroll={virtualList.onScroll}>
          {canCreateInColumn && (
            <QuickEntryBox 
              onCreate={handleQuickCreate}
              onMoveTask={onMoveTask}
              addToast={addToast} 
              tasks={allTasks ?? []}
              availableModels={availableModels}
              onPlanningMode={onPlanningMode}
                            workflowId={workflowMode ? workflowId : undefined}
              workflowOptions={workflowMode ? workflowOptions : undefined}
              defaultWorkflowId={workflowMode ? defaultWorkflowId : undefined}
              projectId={projectId}
              autoExpand={false}
              /*
              FNXC:NativeQuickEntry 2026-09-15-00:20:
              Board columns keep the compact composer: only the immediate-action row is visible and advanced
              routing options disclose on demand. This used to come from the presentation perimeter; it is now
              an explicit host choice, so the rendered result is identical without any feature flag.
              */
              defaultExpanded={false}
              favoriteProviders={favoriteProviders}
              favoriteModels={favoriteModels}
              onToggleFavorite={onToggleFavorite}
              onToggleModelFavorite={onToggleModelFavorite}
              onOpenTask={(taskId) => {
                const matchingTask = (allTasks ?? []).find((candidate) => candidate.id === taskId);
                if (matchingTask) {
                  onOpenDetail(matchingTask);
                  return;
                }
                if (typeof window !== "undefined") {
                  window.location.hash = `#/tasks/${taskId}`;
                }
              }}
            />
          )}
          {showWorktreeGroups ? (
            worktreeGroups.length === 0 ? (
              serverPaginationError
                ? renderLaneLoadFailure(t, onRetryServer)
                : <div className="empty-column">{t("column.noTasks", "No tasks")}</div>
            ) : (
              worktreeGroups.map((group) => (
                <WorktreeGroup
                  key={group.id}
                  kind={group.kind}
                  repoCount={group.repoCount}
                  label={group.label}
                  activeTasks={group.activeTasks}
                  queuedTasks={group.queuedTasks}
                  projectId={projectId}
                  onOpenDetail={onOpenDetail}
                  onRefinementCreated={onRefinementCreated}
                  workflowId={workflowMode ? workflowId : undefined}
                  onMoveTask={onMoveTask}
                  addToast={addToast}
                  globalPaused={globalPaused}
                  onUpdateTask={onUpdateTask}
                  onBoostTask={onBoostTask}
                  onPromoteTask={onPromoteTask}
                  onPauseTask={onPauseTask}
                  onRetryTask={onRetryTask}
                  onOpenChatWithPrefill={onOpenChatWithPrefill}
                  onUnpauseTask={onUnpauseTask}
                  onArchiveTask={onArchiveTask}
                  onUnarchiveTask={onUnarchiveTask}
                  onResetTask={onResetTask}
                  onDuplicateTask={onDuplicateTask}
                  onMergeTask={onMergeTask}
                  onRevertTask={onRevertTask}
                  onRestoreRevertTask={onRestoreRevertTask}
                  onDeleteTask={onDeleteTask}
                  onOpenDetailWithTab={onOpenDetailWithTab}
                  onOpenMission={onOpenMission}
                  lastFetchTimeMs={lastFetchTimeMs}
                  taskCardFieldDefs={taskCardFieldDefs}
                  taskWorkflowBadges={taskWorkflowBadges}
                  blockerFanoutMap={blockerFanoutMap}
                  prAuthAvailable={prAuthAvailable}
                  autoMergeEnabled={Boolean(autoMerge)}
                  mergeStrategy={mergeStrategy}
                  workflowContextMenuColumns={workflowContextMenuColumns}
                  taskContextMenuColumnsByTaskId={taskContextMenuColumnsByTaskId}
                  allTasks={allTasks}
                />
              ))
            )
          ) : tasks.length === 0 ? (
            serverPaginationError
              ? renderLaneLoadFailure(t, onRetryServer)
              : <div className="empty-column">{t("column.noTasks", "No tasks")}</div>
          ) : (
            <div className="column-virtual-content">
              {virtualList.topSpacerHeight > 0 ? <div className="column-virtual-spacer" aria-hidden="true" style={{ height: virtualList.topSpacerHeight }} /> : null}
              {visibleTasks.map((task) => (
                <div className="column-virtual-row" key={task.id} ref={virtualList.measureRow(task.id)} data-virtual-task-row={task.id}>
                <TaskCard
                  key={task.id}
                  task={task}
                  projectId={projectId}
                  onOpenDetail={onOpenDetail}
                  planningWorkflowId={workflowMode ? workflowId : taskWorkflowBadges?.get(task.id)?.workflowId ?? null}
                  onRefinementCreated={onRefinementCreated}
                  onOpenGroupModal={onOpenGroupModal}
                  addToast={addToast}
                  globalPaused={globalPaused}
                  onUpdateTask={onUpdateTask}
                  onBoostTask={onBoostTask}
                  onPromoteTask={onPromoteTask}
                  onPauseTask={onPauseTask}
                  onRetryTask={onRetryTask}
                  onOpenChatWithPrefill={onOpenChatWithPrefill}
                  onUnpauseTask={onUnpauseTask}
                  onArchiveTask={onArchiveTask}
                  onUnarchiveTask={onUnarchiveTask}
                  onResetTask={onResetTask}
                  onDuplicateTask={onDuplicateTask}
                  onMergeTask={onMergeTask}
                  onRevertTask={onRevertTask}
                  onRestoreRevertTask={onRestoreRevertTask}
                  onDeleteTask={onDeleteTask}
                  onOpenDetailWithTab={onOpenDetailWithTab}
                  onOpenMission={onOpenMission}
                  onMoveTask={onMoveTask}
                  taskColumnFlags={getTaskColumnFlags(task)}
                  taskMoveColumns={getTaskContextMenuColumns(task)}
                  lastFetchTimeMs={lastFetchTimeMs}
                  cardFieldDefs={taskCardFieldDefs?.get(task.id)}
                  workflowBadge={taskWorkflowBadges?.get(task.id)}
                  fanout={blockerFanoutMap?.get(task.id)}
                  prAuthAvailable={prAuthAvailable}
                  autoMergeEnabled={Boolean(autoMerge)}
                  mergeStrategy={mergeStrategy}
                  nearDuplicateCanonicalInactive={resolveNearDuplicateCanonicalInactive(task)}
                />
                </div>
              ))}
              {virtualList.bottomSpacerHeight > 0 ? <div className="column-virtual-spacer" aria-hidden="true" style={{ height: virtualList.bottomSpacerHeight }} /> : null}
            </div>
          )}
          {(serverHasMore || (serverPaginationError && tasks.length > 0)) ? (
            <div className="column-pagination-footer" ref={serverHasMore ? autoPagination.sentinelRef : undefined} role="status" aria-live="polite" data-testid="column-auto-pagination-sentinel">
              {serverLoadingMore ? t("column.loadMoreCompletedLoading", "Loading…") : null}
              {serverPaginationError ? (
                <div className="column-pagination-error">
                  <span>{t("column.paginationError", "Older tasks could not be loaded.")}</span>
                  <UiButton type="button" className="btn btn-sm" onClick={() => void onRetryServer?.()}>
                    {t("common.retry", "Retry")}
                  </UiButton>
                </div>
              ) : null}
            </div>
          ) : null}
          <PluginSlot slotId="board-column-footer" projectId={projectId} />
        </div>
      )}
    </UiSurface>
  );
}

export const Column = memo(ColumnComponent);
Column.displayName = "Column";
