/*
 * FNXC:CodeOrganization 2026-07-22-14:00:
 * After peels moved Task (and its signal field types) out of this barrel, the prior
 * `import type { …Signal }` lines became unused and failed eslint. Keep type-only
 * re-exports instead so the dashboard vite alias (`@fusion/core` → types.ts) still
 * resolves stall/staleness/overseer types for browser-safe pure helpers.
 */
// FNXC:PlannerOversight 2026-07-04-18:00: FN-7563 needs `PlannerOverseerState`/
// `PlannerOverseerRuntimeSnapshot` as TYPE-ONLY imports in the dashboard's pure
// `plannerOverseerBadge.ts` helper. The dashboard's vite alias for "@fusion/core"
// resolves only to this file (types.ts), not the package barrel, so the types must
// be re-exported here (type-only — no engine/runtime code crosses into the browser
// bundle) rather than requiring dashboard code to import the source module path.
export type { PlannerOverseerState, PlannerOverseerRuntimeSnapshot } from "./planner/planner-overseer-state.js";
export type { ExecutorEscalationTarget, InReviewStallCode, InReviewStallSignal, ProviderErrorClassification } from "./tasks/in-review-stall.js";
export type { InReviewStalledCode, InReviewStalledSignal } from "./tasks/in-review-stalled.js";
export type { ReviewBypassDecision, ReviewBypassDecline, ReviewBypassDeclineReason, ReviewBypassTarget, ReviewBypassTargetKind } from "./merge/review-bypass-target.js";
export type { StalePausedReviewCode, StalePausedReviewSignal } from "./tasks/stale-paused-review.js";
export type { StalePausedTodoCode, StalePausedTodoSignal } from "./tasks/stale-paused-todo.js";
export type { StalledReviewSignal } from "./tasks/stalled-review-detector.js";
export type { TaskAgeStalenessLevel, TaskAgeStalenessSignal } from "./tasks/task-age-staleness.js";
// FNXC:UpdateChannels 2026-07-19-12:30: re-export type-only so browser-side
// dashboard code (whose "@fusion/core" vite alias resolves to types.ts, not the
// package barrel) can name the update channel union.
export type { UpdateChannel } from "./i18n/app-version.js";
/*
FNXC:BranchNaming 2026-08-20-03:54:
TaskForm needs the same browser-safe validator as the task store so operator feedback matches the shell-adjacent write boundary.
*/
export { isValidTaskBranchName } from "./branch/branch-assignment.js";

/*
FNXC:AgentStallDiagnostics 2026-11-19-06:23 (RUFU-247):
A durable agent that goes `paused` stops every card assigned to it, and the human words for WHY were
born in the dashboard's `stallReason.ts`. Moving them to a core leaf is only usable by the dashboard if
THIS file re-exports them: the browser bundle aliases `@fusion/core` to types.ts (see
`packages/dashboard/vite.config.ts`), so a symbol added to `index.ts` alone builds green under vitest
(whose root alias points at the real index) and resolves `undefined` in `vite build` — the RUFU-220 trap
recorded beside that alias. The Node-side half (`agent-diagnostic-projection.ts`, which needs a store)
is deliberately NOT here.
*/
export {
  AGENT_STALL_REASON_UNKNOWN,
  AGENT_STALL_REASON_UNKNOWN_LABEL,
  AGENT_STOPPED_STATES,
  PAUSE_REASON_LABELS,
  agentPauseReasonLabel,
  classifyAgentStall,
  isAgentStateStopped,
  isOperatorActionablePauseReason,
} from "./agents/agent-pause-reasons.js";
export type { AgentPauseReasonRecord } from "./agents/agent-pause-reasons.js";

/*
FNXC:AgentLaneState 2026-11-28-06:29 (RUFU-1224):
The lane verdict is re-exported through the browser leaf for the same reason the pause-reason registry is:
it reads nothing but that registry, so the dashboard's fleet verdict and the CLI's roster line resolve the
SAME function. A lane-state authority that lived only in `index.ts` would build green under vitest and
resolve `undefined` in `vite build` - the RUFU-220 alias trap recorded in the note above. The Node-side
projection stays out of this file.
*/
export {
  AGENT_LANE_DOWN_LINE_PREFIX,
  AGENT_LANE_UP_LINE,
  classifyAgentLaneState,
  formatAgentLaneStateLine,
  isAgentLaneDown,
} from "./agents/agent-lane-state.js";
export type { AgentLaneState } from "./agents/agent-lane-state.js";

export {
  computeCapacityRisk,
  DEFAULT_CAPACITY_RISK_TODO_THRESHOLD,
} from "./board/capacity.js";
export type { CapacityRiskSignal } from "./board/capacity.js";

// FNXC:McpConfig 2026-06-26-02:10: The dashboard Vite build aliases @fusion/core to this browser-safe module, so the pure MCP config helpers are re-exported here for Settings UI import/export, validation, and project-over-global resolution without pulling Node-only stores into the client bundle.
export { exportMcpServersJson, importMcpServersJson, mapPluginMcpServerContribution, resolveEffectiveMcpServers } from "./config/mcp-config.js";
export {
  DEFAULT_GITLAB_API_BASE_URL,
  DEFAULT_GITLAB_INSTANCE_URL,
  resolveGitlabConfig,
  resolveGitlabEnabled,
} from "./git/gitlab-config.js";
export type { GitlabConfigSettingsSource, ResolvedGitlabConfig, ResolveGitlabConfigInput } from "./git/gitlab-config.js";
export { validateMcpServerDefinitionDetailed, validateMcpServerDefinitionsDetailed } from "./config/settings-validation.js";

/*
FNXC:PrMergeRequiredChecks 2026-08-09-07:48:
The dashboard aliases @fusion/core to this browser-safe barrel. Re-export the pure shared normalizer here so Settings cannot fork name-trimming semantics from the CLI and server merge gates.
*/
export { resolveRequiredCheckNames } from "./config/required-checks.js";
export { mergeIngestedCheckStates } from "./config/ingested-checks.js";
export type { IngestedCheckState, IngestedCheckStateValue, MergeablePrCheck } from "./config/ingested-checks.js";

/*
 * FNXC:WorkflowDeprecation 2026-07-15-16:35:
 * Keep deprecated IDs browser-safe because Settings loads the management list
 * (including disabled built-ins) but must not re-offer deprecated workflows for new
 * work. FN-7970 preserves direct resolution for pre-existing Brainstorming selections
 * while hiding that definition from ordinary selection lists.
 */
/*
FNXC:WorkflowDeprecation 2026-08-25-14:40:
builtin:review-gated-coding is DELETED, not deprecated. It shipped with a success path that could
never complete: `code-review -> documentation-delivery` put a write-capable node after a passed
review, which `execute-workflow-graph` refuses with `workspace-review-seal-required`, and its plan
node declared a seam `resolveSeamName` throws on. builtin:coding-ideas replaces it.
It was briefly kept as a deprecated id so an existing selection still resolved. That is no longer
worth its cost: it SHARED the documentation-delivery node with V2, so changing that node for V2
silently changed this workflow too — a second consumer nobody was maintaining. A task that selected
it now falls back to the project default workflow, which is the same outcome its own graph could
never reach.
*/
export const DEPRECATED_BUILTIN_WORKFLOW_IDS: ReadonlySet<string> = new Set([
  "builtin:brainstorming",
]);

/*
FNXC:WorkflowIdentity 2026-09-14-19:06:
A built-in revision retains its original identity. Migration 0079 converges persisted references before catalog reads, so selection, configuration and capacity use the same raw workflow id without redirects.
*/


/*
FNXC:CodeOrganization 2026-07-15-00:00:
Domain peels live under types/*.ts. Import locally so residual interfaces in this
barrel can reference them, then re-export so the Vite @fusion/core alias and
package consumers keep stable import paths.
*/
import {
  THINKING_LEVELS,
  COLUMNS,
  DEFAULT_COLUMN,
  isColumn,
  normalizeColumnId,
} from "./types/board/board.js";
import type { ThinkingLevel, Column, ColumnId } from "./types/board/board.js";
export {
  THINKING_LEVELS,
  COLUMNS,
  DEFAULT_COLUMN,
  isColumn,
  normalizeColumnId,
};
export type { ThinkingLevel, Column, ColumnId };
/* FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6): the occupancy-read option types
the engine's claim reads consume. Direct re-export so the read path imports them from `@fusion/core`. */
export type { WorkItemClaimLapseWindows, WorkItemClaimOccupancyReadOptions } from "./types/merge/merge-queue.js";
export type {
  PatchnodeEntryKind,
  PatchnodeEntry,
  PatchnodeDay,
  PatchnodeFeed,
  PatchnodeQuery,
} from "./types/task/patchnode.js";

import {
  MERGE_REQUEST_STATES,
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  WORKFLOW_WORK_ITEM_KINDS,
  WORKFLOW_WORK_ITEM_STATES,
} from "./types/merge/merge-queue.js";
import type {
  MergeRequestState,
  WorkflowWorkItemKind,
  WorkflowWorkItemState,
  WorkflowWorkItem,
  WorkflowWorkItemUpsertInput,
  WorkflowWorkItemTransitionPatch,
  WorkflowWorkItemDueFilter,
  MergeRequestWorkflowProjectionOptions,
  MergeQueueEntry,
  MergeRequestRecord,
  CompletionHandoffMarker,
  MergeQueueEnqueueOptions,
  MergeQueueAcquireOptions,
  MergeQueueReleaseOutcome,
  HandoffEvidence,
  HandoffToReviewOptions,
} from "./types/merge/merge-queue.js";
export {
  MERGE_REQUEST_STATES,
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  WORKFLOW_WORK_ITEM_KINDS,
  WORKFLOW_WORK_ITEM_STATES,
};
export type {
  MergeRequestState,
  WorkflowWorkItemKind,
  WorkflowWorkItemState,
  WorkflowWorkItem,
  WorkflowWorkItemUpsertInput,
  WorkflowWorkItemTransitionPatch,
  WorkflowWorkItemDueFilter,
  MergeRequestWorkflowProjectionOptions,
  MergeQueueEntry,
  MergeRequestRecord,
  CompletionHandoffMarker,
  MergeQueueEnqueueOptions,
  MergeQueueAcquireOptions,
  MergeQueueReleaseOutcome,
  HandoffEvidence,
  HandoffToReviewOptions,
};

import {
  HIGH_FANOUT_BLOCKER_TODO_THRESHOLD,
  STALE_HIGH_FANOUT_BLOCKER_AGE_THRESHOLD_MS,
  EXECUTION_MODES,
  DEFAULT_EXECUTION_MODE,
  PLANNER_OVERSIGHT_LEVELS,
  DEFAULT_PLANNER_OVERSIGHT_LEVEL,
  COMPLETION_DOCUMENTATION_MODES,
  REVIEW_ARTIFACTS_MODES,
  ANTHROPIC_AUTH_PREFERENCES,
  THEME_MODES,
  COLOR_THEMES,
  UI_STYLES,
  DEFAULT_UI_STYLE,
  isUiStyle,
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  isLocale,
} from "./types/ui/execution-and-ui.js";
import type {
  ExecutionMode,
  PlannerOversightLevel,
  CompletionDocumentationMode,
  ReviewArtifactsMode,
  AnthropicAuthPreference,
  ThemeMode,
  ColorTheme,
  UiStyle,
  Locale,
} from "./types/ui/execution-and-ui.js";
export {
  HIGH_FANOUT_BLOCKER_TODO_THRESHOLD,
  STALE_HIGH_FANOUT_BLOCKER_AGE_THRESHOLD_MS,
  EXECUTION_MODES,
  DEFAULT_EXECUTION_MODE,
  PLANNER_OVERSIGHT_LEVELS,
  DEFAULT_PLANNER_OVERSIGHT_LEVEL,
  COMPLETION_DOCUMENTATION_MODES,
  REVIEW_ARTIFACTS_MODES,
  ANTHROPIC_AUTH_PREFERENCES,
  THEME_MODES,
  COLOR_THEMES,
  UI_STYLES,
  DEFAULT_UI_STYLE,
  isUiStyle,
  SUPPORTED_LOCALES,
  DEFAULT_LOCALE,
  isLocale,
};
export type {
  ExecutionMode,
  PlannerOversightLevel,
  CompletionDocumentationMode,
  ReviewArtifactsMode,
  AnthropicAuthPreference,
  ThemeMode,
  ColorTheme,
  UiStyle,
  Locale,
};

import {
  __resetLegacyCwdMainWarningForTests,
  normalizeMergeIntegrationWorktreeMode,
  DIRECT_MERGE_COMMIT_STRATEGIES,
  normalizeMergeConflictStrategy,
  MERGE_STRATEGY_OVERLAP_BEHAVIORS,
  normalizeMergeStrategyOverlapBehavior,
  POST_MERGE_AUDIT_MODES,
  normalizePostMergeAuditMode,
  MERGE_AUDIT_AUTO_RECOVERY_MODES,
  normalizeMergeAuditAutoRecovery,
  MERGER_MODES,
  normalizeMergerMode,
  AUTO_RECOVERY_MODES,
  normalizeAutoRecovery,
} from "./types/merge/merge-policy.js";
import type {
  PrStatus,
  MergeStrategy,
  MergeIntegrationWorktreeMode,
  DirectMergeCommitStrategy,
  MergeConflictStrategy,
  CanonicalMergeConflictStrategy,
  MergeStrategyOverlapBehavior,
  PostMergeAuditMode,
  MergeAuditAutoRecoveryMode,
  MergerMode,
  MergerSettings,
  AutoRecoveryMode,
  AutoRecoveryFailureClass,
  AutoRecoverySettings,
  UnavailableNodePolicy,
  OwningNodeHandoffPolicy,
} from "./types/merge/merge-policy.js";
export {
  __resetLegacyCwdMainWarningForTests,
  normalizeMergeIntegrationWorktreeMode,
  DIRECT_MERGE_COMMIT_STRATEGIES,
  normalizeMergeConflictStrategy,
  MERGE_STRATEGY_OVERLAP_BEHAVIORS,
  normalizeMergeStrategyOverlapBehavior,
  POST_MERGE_AUDIT_MODES,
  normalizePostMergeAuditMode,
  MERGE_AUDIT_AUTO_RECOVERY_MODES,
  normalizeMergeAuditAutoRecovery,
  MERGER_MODES,
  normalizeMergerMode,
  AUTO_RECOVERY_MODES,
  normalizeAutoRecovery,
};
export type {
  PrStatus,
  MergeStrategy,
  MergeIntegrationWorktreeMode,
  DirectMergeCommitStrategy,
  MergeConflictStrategy,
  CanonicalMergeConflictStrategy,
  MergeStrategyOverlapBehavior,
  PostMergeAuditMode,
  MergeAuditAutoRecoveryMode,
  MergerMode,
  MergerSettings,
  AutoRecoveryMode,
  AutoRecoveryFailureClass,
  AutoRecoverySettings,
  UnavailableNodePolicy,
  OwningNodeHandoffPolicy,
};

/*
FNXC:CustomProviderThinking 2026-08-21-10:19:
RUFU-143 re-exports the per-model thinking flags from the workflow-steps core type so the
dashboard route validator and the app form share the pi-ai `thinkingFormat` literal union
and the `CUSTOM_PROVIDER_THINKING_FORMATS` runtime list with the canonical declaration.
*/
import { NOTIFICATION_EVENTS, CUSTOM_PROVIDER_THINKING_FORMATS } from "./types/workflow/workflow-steps.js";
import type {
  ModelPreset,
  WorkflowStepMode,
  WorkflowStepToolMode,
  WorkflowStepGateMode,
  WorkflowStepPhase,
  WorkflowReviewKind,
  WorkflowReviewFindingSeverity,
  WorkflowReviewFindingResolution,
  WorkflowReviewFinding,
  WorkflowRepositoryReviewOutcome,
  WorkflowStep,
  NtfyNotificationEvent,
  NotificationEvent,
  NotificationPayload,
  NotificationProviderConfig,
  CustomProvider,
  CustomProviderThinkingFormat,
  WorkflowStepInput,
  WorkflowStepResult,
  WorkflowRunStepInstanceStatus,
  WorkflowRunStepInstance,
  WorkflowStepTemplate,
} from "./types/workflow/workflow-steps.js";
export { NOTIFICATION_EVENTS, CUSTOM_PROVIDER_THINKING_FORMATS };
export type {
  ModelPreset,
  WorkflowStepMode,
  WorkflowStepToolMode,
  WorkflowStepGateMode,
  WorkflowStepPhase,
  WorkflowReviewKind,
  WorkflowReviewFindingSeverity,
  WorkflowReviewFindingResolution,
  WorkflowReviewFinding,
  WorkflowRepositoryReviewOutcome,
  WorkflowStep,
  NtfyNotificationEvent,
  NotificationEvent,
  NotificationPayload,
  NotificationProviderConfig,
  CustomProvider,
  CustomProviderThinkingFormat,
  WorkflowStepInput,
  WorkflowStepResult,
  WorkflowRunStepInstanceStatus,
  WorkflowRunStepInstance,
  WorkflowStepTemplate,
};


import type {
  PrConflictState,
  PrConflictDiagnostics,
  PrInfo,
  IssueState,
  IssueInfo,
  TaskGithubTrackedIssue,
  GithubIssueAction,
  GitLabTrackedItemKind,
  TaskGitLabTrackedItem,
  TaskGitLabTracking,
  TaskGithubTracking,
  TaskSourceIssue,
} from "./types/task/task-tracking.js";
export type {
  PrConflictState,
  PrConflictDiagnostics,
  PrInfo,
  IssueState,
  IssueInfo,
  TaskGithubTrackedIssue,
  GithubIssueAction,
  GitLabTrackedItemKind,
  TaskGitLabTrackedItem,
  TaskGitLabTracking,
  TaskGithubTracking,
  TaskSourceIssue,
};


export interface BatchStatusRequest {
  taskIds: string[];
}

export interface BatchStatusEntry {
  issueInfo?: IssueInfo;
  prInfo?: PrInfo;
  prInfos?: PrInfo[];
  stale: boolean;
  error?: string;
}

export type BatchStatusResult = Record<string, BatchStatusEntry>;

export interface BatchStatusResponse {
  results: BatchStatusResult;
}

/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
Response types for `GET /api/tasks/:id/merge-progress`, declared here rather than in the dashboard
because the server projection and the browser client must agree on one shape (the `BatchStatusResult`
precedent directly above). Type-only and purely additive: no column, no migration, no writer.

Every value is a PROJECTION of rows already in `project.run_audit_events` — the card's merge phase, the
tip a review actually ran against, and the rebuilds that discarded in-flight review work. Nothing here
is authoritative for the merge itself: `Task.mergeDetails` stays the sole record of what landed, and a
null here means "no row carried it", never "zero" or a guess.
*/

/**
 * Closed vocabulary of merge phases. Derivable only from a `mutationType` that carries a `taskId`,
 * which is why there is no `evidence` member: `merge:post-merge-evidence-contract` is emitted per
 * (project root, reason) with no `taskId`, so rendering it per card would claim an attribution the
 * row cannot support.
 */
export type MergeProgressPhaseId =
  | "queued"
  | "worktree-state"
  | "clean-room"
  | "deps-sync"
  | "local-sync"
  | "review"
  | "tip-rebuild"
  | "ref-advance"
  | "landed"
  | "cleanup";

/** One phase, with the span its rows actually cover. */
export interface MergeProgressPhase {
  phaseId: MergeProgressPhaseId;
  /** Timestamp of this phase's earliest row. */
  firstAt: string;
  /** Timestamp of this phase's newest row. */
  lastAt: string;
  /**
   * Start of the earliest FOLLOWING phase that is not `tip-rebuild` or `cleanup`, or null when there
   * is none — null is the statement "the card is in this phase right now", which is what lets the UI
   * age it against a live clock instead of freezing a number.
   */
  endedAt: string | null;
  /** Rows seen for this phase in the window; more than one is normal (a re-seeded gate, several cleanup legs). */
  rowCount: number;
}

/** One discarded review pass: the integration tip moved and the in-flight candidate was rebuilt. */
export interface MergeProgressRebuild {
  at: string;
  priorTipSha: string | null;
  liveTipSha: string | null;
  /** The merge lane's own episode counter as the row carried it; null when the row carried none. */
  rebuildCount: number | null;
  /** Fixed `reason` enum from the row (`tip-advanced` | `ceiling-reached`), null when absent. */
  reason: string | null;
  /** Fixed `outcome` enum from the row (`episode-carried` | `parked`), null when absent. */
  outcome: string | null;
}

/**
 * Which rows the tip comparison could actually be made from. `no-verdict-row` is the honest
 * "nothing was guessed" arm: with no `merge:ai-review-verdict` row there is no reference point, so
 * `tipMovedAfterReview` is false by declaration rather than by measurement.
 */

/*
FNXC:MergePhasePoints 2026-12-07-01:26 (RUFU-1341, found on RUFU-1380):
`no-merge-rows` used to be the answer for TWO different states: the store returned nothing, AND a pass
that had written phase rows but never reached a verdict or a tip advance. Measured on RUFU-1380: one
`merge:ai-clean-room` row carrying a real `tipSha`, no verdict, no rebuild, and the projection called
that "no merge rows". A reader that hides tip output whenever it sees that value therefore hides the tip
a row DID record, and a reader that asks "is there phase evidence" of this field gets the wrong answer.
`phase-rows-only` is now that second state's own name, so `no-merge-rows` means exactly one thing: no
merge-family row was read at all.
*/
export type MergeProgressTipBasis =
  | "verdict-and-tip-advance-row"
  | "no-verdict-row"
  | "no-tip-advance-row"
  | "phase-rows-only"
  | "no-merge-rows";

export interface MergeProgressTip {
  basis: MergeProgressTipBasis;
  /** `tipSha` of the newest `merge:ai-clean-room` row — the tip the candidate was built on. */
  reviewRanAgainstSha: string | null;
  /** `squashSha` of the newest `merge:ai-review-verdict` row — what the verdict actually reviewed. */
  reviewedCandidateSha: string | null;
  /** `priorTipSha` of the newest `merge:ai-tip-advance-rebuild` row. */
  priorTipSha: string | null;
  /** `liveTipSha` of the newest `merge:ai-tip-advance-rebuild` row — the tip the card must rebase onto. */
  liveTipSha: string | null;
  /** True only when a tip-advance row is NEWER than the newest verdict row. */
  tipMovedAfterReview: boolean;
}

/** An approval that aged out against current content and has to be re-run. */
export interface MergeProgressReviewInvalidation {
  at: string;
  /** Fixed `reason` code from the row, null when the row carried none. */
  reason: string | null;
  workflowStepId: string | null;
  nodeId: string | null;
}

export interface MergeProgressLanding {
  at: string;
  /** `landedSha` when the `merge:ai-landed` row carried one. */
  landedSha: string | null;
}

/**
 * `audit-store-unavailable` covers both a store with no async audit reader and a reader that threw.
 * It is deliberately not an empty `phases` array: "could not read" and "nothing happened" are
 * different sentences to an operator and must not collapse into one render.
 */
export type MergeProgressAvailability = "available" | "audit-store-unavailable";

/**
 * How the read window was chosen. `row-limit` says the earliest rows may have been cut — either
 * because no `mergeQueue:enqueue` row anchored the window, or because the phase read returned a full
 * page. Silence about truncation is what would make a 40-minute window look complete.
 */
export type MergeProgressWindowBasis = "enqueue-row" | "row-limit";

export interface TaskMergeProgress {
  taskId: string;
  availability: MergeProgressAvailability;
  windowBasis: MergeProgressWindowBasis;
  /** The `mergeQueue:enqueue` timestamp the window was anchored to; null when nothing anchored it. */
  windowStartedAt: string | null;
  /** Ascending by `firstAt`. */
  phases: MergeProgressPhase[];
  /** Phase of the newest mapped row — the one whose `endedAt` is null. */
  currentPhaseId: MergeProgressPhaseId | null;
  tip: MergeProgressTip;
  rebuilds: { count: number; entries: MergeProgressRebuild[] };
  reviewInvalidations: MergeProgressReviewInvalidation[];
  landed: MergeProgressLanding | null;
}

// ── task-log ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-14:00: Peels live in types/task-log.ts

// FNXC:WorkflowLifecycleColumns 2026-07-30-10:55: a VALUE re-export (not a type) — the
// planner AGENT ROLE name, so role comparisons stop reading as column guards.
export { PLANNER_AGENT_ROLE } from "./types/task/task-log.js";
export {
  TASK_COMMENT_ORIGINS,
  OPERATOR_COMMENT_ORIGINS,
  isOperatorAuthenticatedCommentOrigin,
  resolveTaskCommentOrigin,
} from "./types/task/task-log.js";

/*
FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
VALUES, not just types: the two lane predicates are the single attribution rule every consumer of agent-log
content must call. Exported as values so a dashboard module or CLI can import the same function the engine
calls instead of hand-rolling role matching that mis-scores every unattributed legacy row.
*/
export { AGENT_LOG_LANES, agentLogRowCreditsForLane, agentLogRowCreditsTaskLane, agentLogLaneForAgentRole } from "./types/task/task-log.js";

import type {
  StepStatus,
  WorkflowTransitionNotificationKind,
  ActivityEventType,
  AgentRole,
  AgentLogType,
  AgentLogLane,
  TaskAgentLogLane,
  ArchiveAgentLogMode,
  TaskStep,
  TaskStepReport,
  RunMutationContext,
  TaskLogEntry,
  WorkflowTransitionNotificationMarker,
  ActivityLogEntry,
  AgentLogEntry,
  AgentLogDetailSpill,
  TaskAttachment,
  SteeringComment,
  TaskComment,
  TaskCommentInput,
  TaskCommentOrigin,
} from "./types/task/task-log.js";
export type {
  StepStatus,
  WorkflowTransitionNotificationKind,
  ActivityEventType,
  AgentRole,
  AgentLogType,
  AgentLogLane,
  TaskAgentLogLane,
  ArchiveAgentLogMode,
  TaskStep,
  TaskStepReport,
  RunMutationContext,
  TaskLogEntry,
  WorkflowTransitionNotificationMarker,
  ActivityLogEntry,
  AgentLogEntry,
  AgentLogDetailSpill,
  TaskAttachment,
  SteeringComment,
  TaskComment,
  TaskCommentInput,
  TaskCommentOrigin,
};

// ── task-review ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-21-12:00: Peels live in types/task-review.ts

import type {
  TaskReviewMode,
  TaskReviewSource,
  TaskReviewDecision,
  TaskReviewVerdict,
  TaskReviewerType,
  TaskReviewItemStatus,
  PrCheckState,
  ReviewAddressingStatus,
  TaskReviewRefreshSource,
  TaskReviewRefreshStatus,
  TaskReviewItem,
  LegacyTaskReviewItem,
  TaskReview,
  PrCheckStatus,
  TaskReviewAuthor,
  PrTaskReviewSummaryReviewer,
  PrTaskReviewSummary,
  TaskReviewStateItem,
  ReviewAddressingSnapshot,
  ReviewAddressingRecord,
  ReviewerTaskReviewSummary,
  TaskReviewState,
  TaskReviewSummary,
  TaskReviewDataItem,
  TaskReviewData,
} from "./types/task/task-review.js";
export type {
  TaskReviewMode,
  TaskReviewSource,
  TaskReviewDecision,
  TaskReviewVerdict,
  TaskReviewerType,
  TaskReviewItemStatus,
  PrCheckState,
  ReviewAddressingStatus,
  TaskReviewRefreshSource,
  TaskReviewRefreshStatus,
  TaskReviewItem,
  LegacyTaskReviewItem,
  TaskReview,
  PrCheckStatus,
  TaskReviewAuthor,
  PrTaskReviewSummaryReviewer,
  PrTaskReviewSummary,
  TaskReviewStateItem,
  ReviewAddressingSnapshot,
  ReviewAddressingRecord,
  ReviewerTaskReviewSummary,
  TaskReviewState,
  TaskReviewSummary,
  TaskReviewDataItem,
  TaskReviewData,
};

// ── documents-artifacts ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-21-12:00: Peels live in types/documents-artifacts.ts

import {
  isReviewArtifact,
  parseReviewArtifactsModeOverride,
  resolveReviewArtifactsMode,
  classifyReviewArtifactTask,
  isReviewArtifactGenerationEligible,
  validateDocumentKey,
  buildResearchDocumentKey,
  REPORT_ATTACHMENT_SOURCE,
  LIVE_DEMO_ARTIFACT_MIME_TYPE,
  DOCUMENT_KEY_RE,
  REPO_OVERRIDE_RE,
} from "./types/task/documents-artifacts.js";
export {
  isReviewArtifact,
  parseReviewArtifactsModeOverride,
  resolveReviewArtifactsMode,
  classifyReviewArtifactTask,
  isReviewArtifactGenerationEligible,
  validateDocumentKey,
  buildResearchDocumentKey,
  REPORT_ATTACHMENT_SOURCE,
  LIVE_DEMO_ARTIFACT_MIME_TYPE,
  DOCUMENT_KEY_RE,
  REPO_OVERRIDE_RE,
};

import type {
  ArtifactType,
  ReviewArtifactTaskClassification,
  NativeStructurePreviewResult,
  GoalCitationSurface,
  TaskDocument,
  TaskDocumentRevision,
  TaskDocumentCreateInput,
  TaskDocumentWithTask,
  Artifact,
  ArtifactCreateInput,
  ArtifactWithTask,
  NativeStructureRef,
  NativeStructureOpenTarget,
  NativeStructurePreviewPayload,
  NativeStructureUnavailablePayload,
  GoalCitationMatch,
  GoalCitationInput,
  GoalCitation,
  GoalCitationFilter,
} from "./types/task/documents-artifacts.js";
export type {
  ArtifactType,
  ReviewArtifactTaskClassification,
  NativeStructurePreviewResult,
  GoalCitationSurface,
  TaskDocument,
  TaskDocumentRevision,
  TaskDocumentCreateInput,
  TaskDocumentWithTask,
  Artifact,
  ArtifactCreateInput,
  ArtifactWithTask,
  NativeStructureRef,
  NativeStructureOpenTarget,
  NativeStructurePreviewPayload,
  NativeStructureUnavailablePayload,
  GoalCitationMatch,
  GoalCitationInput,
  GoalCitation,
  GoalCitationFilter,
};

export {
  EXTERNAL_BLOCK_STATUS,
  EXTERNAL_BLOCK_PAUSE_REASON,
  isTaskExternallyBlocked,
  buildTaskExternalBlockPatch,
  buildTaskExternalBlockClearPatch,
  buildTaskExternalBlockReport,
  formatTaskExternalBlockReason,
  /*
  FNXC:OperatorClosurePark 2026-11-21-00:40 (RUFU-648 step 8):
  The dashboard's browser bundle aliases `@fusion/core` to THIS leaf (vite.config.ts) so Node-only deps stay
  out of the client, which makes this list the only surface the app may import from core: when `stallReason.ts`
  and `TaskCard.tsx` began reading a closure park from the fence, the values they imported existed in the root
  barrel and typechecked, while `vite build` failed the whole dashboard bundle on
  `"OPERATOR_CLOSURE_MESSAGE" is not exported by ../core/src/types.ts`. A name the app imports must be
  re-exported here, not just declared in the module - the typecheck lane cannot catch the omission because it
  resolves the root barrel.
  */
  OPERATOR_CLOSE_REQUIRED,
  OPERATOR_CLOSURE_MESSAGE,
  OPERATOR_CLOSURE_CLEAR_ACTION,
  isOperatorClosureDisposition,
  isTaskParkedAgainstRediscovery,
} from "./tasks/task-external-block.js";
export type { TaskExternalBlock, TaskExternalBlockOrigin, TaskExternalBlockReport } from "./tasks/task-external-block.js";

/*
FNXC:WipAdmissionPark 2026-11-02-08:20 (RUFU-393):
The dashboard's card face states how long a planned card has been refused a work-in-progress slot, and the
dashboard's `@fusion/core` vite alias resolves ONLY to this file — so the wait formatter has to be re-exported
here or the browser bundle cannot see it (`pnpm build` fails the rollup trace while typecheck and vitest stay
green, because both of those resolve the package barrel). It is a pure `ms -> "2 h 4 m"` formatter over its own
argument, so nothing engine- or store-shaped crosses into the browser graph; deliberately NOT the derivation
module, which reaches `merge/task-merge.js` and would pull `node:crypto` into the bundle (see the hazard note
there).
*/
/*
FNXC:CapacityGateFacts 2026-11-02-23:55 (RUFU-372 second revision):
`readWipAdmissionStallEpisode` joins the formatter here for the same reason and the same reason only: the
dashboard's card face reads the capacity facts (pool, fill, holders) straight off the card's own
`sourceMetadata`, because no board surface can read run-audit. It is a pure reader over a JSON blob it is
handed — validation, no I/O — so nothing store-shaped crosses into the browser graph, while the derivation
module that reads a whole Task stays out (it reaches `merge/task-merge.js` and `node:crypto`).
*/
/*
FNXC:WipAdmissionSampleConsistency 2026-11-25-03:12 (RUFU-942):
`wipAdmissionCountsDisproveFullness` joins the two above for the same reason and the same reason only: the
card-face facts sentence says "is full", and the renderer must be able to ask whether the two numbers on the
row leave that reading open (RUFU-524 rendered "The WF-001 limit of 4 is full (1 in use)"). It re-uses the
WRITER's arithmetic rather than restating `occupants < limit` a second time, so the chip and the durable
episode can never disagree about what the counts mean. It is a pure predicate over two numbers it is handed
— no gate, no store, no I/O — so nothing engine- or store-shaped crosses into the browser graph.
Omitting it here is invisible to typecheck and vitest (both resolve the package barrel) and fails only
`pnpm build`, which is the trap the note above records.
*/
/*
FNXC:WipAdmissionReadinessArm 2026-11-28-04:42 (RUFU-1110):
`wipAdmissionEpisodeIsReadiness` joins those two for the same reason and the same reason only: the refusal CLASS
is one verdict with one owner, and the card face has to read it from that owner. Deriving it in core from the
gate label is what makes a card parked before this shipped classify correctly on its next render, and a
dashboard-local copy of the code test would put a second authority over the same label — the same reason
`wipAdmissionCountsDisproveFullness` re-uses the writer's arithmetic instead of restating it. It is a pure
predicate over a string it is handed — no gate, no store, no I/O — so nothing engine- or store-shaped crosses
into the browser graph. Omitting it here is invisible to typecheck and vitest and fails only `pnpm build`.
*/
export {
  formatWipAdmissionStallWait,
  readWipAdmissionStallEpisode,
  wipAdmissionCountsDisproveFullness,
  wipAdmissionEpisodeIsReadiness,
} from "./tasks/wip-admission-park.js";

/*
FNXC:MergeWindowPhaseBrowserLeaf 2026-12-09-21:20 (RUFU-1392):
The merge-window phase read trio joins `readWipAdmissionStallEpisode` here for the same reason and the
same reason only: the dashboard's card face reads the phase episode straight off the card's own
`sourceMetadata`, because no board surface can read run-audit, and the chip must render from the durable
episode. All three are pure over the JSON blob they are handed — code validation and age arithmetic,
no gate, no store, no I/O — so nothing engine- or store-shaped crosses into the browser graph. The
AUTHORING half (`packages/engine/src/merge/merge-window-phase.ts`) stays engine-side; this leaf carries
the read side only, and the module's single import edge is back to this file, the exact cycle shape
`wip-admission-park.js` already proves safe. Omitting these is invisible to typecheck and vitest (both
resolve the package barrel) and fails only `pnpm build` — the trap the note above records, measured on
this task's own first full build.
*/
export {
  isMergeWindowPhaseCode,
  mergeWindowPhaseAgeMs,
  readMergeWindowPhase,
} from "./tasks/merge-window-phase.js";

export type { OverlapWaitPhase, OverlapWaitDecision, OverlapWaitFreshness, OverlapWaitLandedPath, OverlapWaitDeliverySnapshot, OverlapWaitDeliveryProof, OverlapWaitReceipt, TaskOverlapWait, OverlapWaitClaim, OverlapWaitExecutionIdentity } from "./types/task/task-overlap-wait.js";

/*
FNXC:StaleContentParkCopy 2026-12-13-14:01 (RUFU-1066):
The dashboard card face recognizes the engine's stale-content stall park and must read the park's
pause reason and the canonical blocker sentence as VALUES. The production bundle aliases the
`@fusion/core` root to this leaf, so the two browser-safe leaves that define them are re-exported
here; both defining modules (merge/task-merge.ts, tasks/manual-retry-reset.ts) re-export the same
bindings, so index.ts and every engine/CLI consumer are untouched by this addition.
*/
export { STALE_CONTENT_APPROVAL_BLOCKER, isStaleContentApprovalBlocker } from "./merge/stale-content-blocker.js";
export { IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON } from "./tasks/task-pause-reasons.js";

/*
FNXC:StepSyncDiagnostics 2026-12-15-11:00 (RUFU-577):
The dashboard's stall-chip copy names the plan repair for an unparsable-plan merge-blocker refusal,
and the production bundle aliases the `@fusion/core` root to this leaf - so the browser-safe leaf
merge/unparsable-plan-blocker.ts (the stale-content-blocker.ts precedent: a value the app imports must
be re-exported HERE or `vite build` fails the whole bundle while typecheck and vitest stay green)
is re-exported here. Omitting this line is invisible to typecheck and fails only `pnpm build`.
*/
export { UNPARSABLE_STEP_PLAN_BLOCKER, isUnparsableStepPlanBlocker } from "./merge/unparsable-plan-blocker.js";

// ── task-core ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-14:00: Peels live in types/task-core.ts

import {
  assertNotWorkspaceTaskMerge,
  isWorkspaceTask,
  CheckoutConflictError,
  WorkspaceTaskMergeError,
  DUPLICATE_OF_METADATA_KEY,
  HANDOFF_FROM_METADATA_KEY,
  TRANSFERRED_TO_METADATA_KEY,
  PLAN_PREMISE_REJECTION_METADATA_KEY,
  PLAN_ADMISSION_STALL_METADATA_KEY,
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  DETERMINISTIC_SPEC_REJECTION_METADATA_KEY,
  PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY,
  WIP_ADMISSION_STALL_METADATA_KEY,
  MERGE_WINDOW_PHASE_METADATA_KEY,
  TASK_WIP_REFUSAL_GATES,
  isWipRefusalGate,
  TASK_WIP_ADMISSION_READINESS_REASONS,
  isTaskWipAdmissionReadinessReason,
  TASK_WIP_ADMISSION_REFUSAL_CLASSES,
  isTaskWipAdmissionRefusalClass,
  type TaskWipAdmissionRefusalClass,
  BRANCH_CONFLICT_RECOVERY_EPISODE_METADATA_KEY,
  STRANDED_CONTINUATION_RECLAIM_METADATA_KEY,
  STALL_PARK_EPISODE_METADATA_KEY,
  EXECUTION_REARM_EPISODE_METADATA_KEY,
  MERGE_NO_PROGRESS_METADATA_KEY,
  UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY,
  MERGE_REARM_EPISODE_METADATA_KEY,
  MERGE_GATE_REROUTE_EPISODE_METADATA_KEY,
  MAX_MERGE_GATE_REROUTES_PER_WINDOW,
  MERGE_GATE_REROUTE_WINDOW_MS,
  WORKSPACE_TEARDOWN_STALL_METADATA_KEY,
  WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY,
  PLANNER_OVERSIGHT_STEERING_METADATA_KEY,
  WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY,
  MAX_WORKFLOW_DRIFT_PARK_CLEARS,
  WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  SPEC_SHAPE_REPAIR_METADATA_KEY,
} from "./types/task/task-core.js";
export {
  assertNotWorkspaceTaskMerge,
  isWorkspaceTask,
  CheckoutConflictError,
  WorkspaceTaskMergeError,
  DUPLICATE_OF_METADATA_KEY,
  HANDOFF_FROM_METADATA_KEY,
  TRANSFERRED_TO_METADATA_KEY,
  PLAN_PREMISE_REJECTION_METADATA_KEY,
  PLAN_ADMISSION_STALL_METADATA_KEY,
  HOLD_RELEASE_STARVATION_METADATA_KEY,
  DETERMINISTIC_SPEC_REJECTION_METADATA_KEY,
  PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY,
  WIP_ADMISSION_STALL_METADATA_KEY,
  MERGE_WINDOW_PHASE_METADATA_KEY,
  TASK_WIP_REFUSAL_GATES,
  isWipRefusalGate,
  TASK_WIP_ADMISSION_READINESS_REASONS,
  isTaskWipAdmissionReadinessReason,
  TASK_WIP_ADMISSION_REFUSAL_CLASSES,
  isTaskWipAdmissionRefusalClass,
  type TaskWipAdmissionRefusalClass,
  BRANCH_CONFLICT_RECOVERY_EPISODE_METADATA_KEY,
  STRANDED_CONTINUATION_RECLAIM_METADATA_KEY,
  STALL_PARK_EPISODE_METADATA_KEY,
  EXECUTION_REARM_EPISODE_METADATA_KEY,
  MERGE_NO_PROGRESS_METADATA_KEY,
  UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY,
  MERGE_REARM_EPISODE_METADATA_KEY,
  MERGE_GATE_REROUTE_EPISODE_METADATA_KEY,
  MAX_MERGE_GATE_REROUTES_PER_WINDOW,
  MERGE_GATE_REROUTE_WINDOW_MS,
  WORKSPACE_TEARDOWN_STALL_METADATA_KEY,
  WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY,
  PLANNER_OVERSIGHT_STEERING_METADATA_KEY,
  WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY,
  MAX_WORKFLOW_DRIFT_PARK_CLEARS,
  WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  SPEC_SHAPE_REPAIR_METADATA_KEY,
};
export type { PlanPremiseRejectionEpisode } from "./types/task/task-core.js";
export type { TaskPlanAdmissionStallCode, TaskPlanAdmissionStallEpisode } from "./types/task/task-core.js";
/* FNXC:HoldReleaseArmedPriority 2026-11-21-06:40 (RUFU-807 Step 3): the starvation episode's own pair, in
 * every barrel that enumerates its twin by name — the engine's sweep writes the episode and core's
 * operator-reset patch clears it, so both lanes must resolve the same declared type. */
export type { TaskHoldReleaseStarvationCode, TaskHoldReleaseStarvationEpisode } from "./types/task/task-core.js";
export type { TaskDeterministicSpecRejectionEpisode } from "./types/task/task-core.js";
/* FNXC:SpecShapeRepair 2026-12-16-17:55 (RUFU-752): the spec-shape repair episode the planning lane writes and names from every barrel that enumerates its sibling episodes. */
export type { TaskSpecShapeRepairEpisode } from "./types/task/task-core.js";
/* FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067): the episode the planning lane writes and core's operator-reset patch clears, declared once and named from every barrel that names its sibling. */
export type { TaskPromptWriteOutputBudgetEpisode } from "./types/task/task-core.js";
export type { TaskWipAdmissionStallCode, TaskWipAdmissionStallEpisode, TaskWipRefusalGate } from "./types/task/task-core.js";
/* FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392): the merge-window phase episode and its two closed
 * vocabularies, declared once and named from every barrel that enumerates them — the engine's authoring
 * seam writes the episode, the read side derives the phase from it, and the dashboard renders copy keyed
 * on the code, so all three lanes must resolve the same declared vocabulary. */
export type { MergeWindowPhaseCode, MergeWindowPhaseProvenance, TaskMergeWindowPhaseEpisode } from "./types/task/task-core.js";
/* FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110): the readiness arm's own pair, in the barrels
 * that enumerate `TaskWipRefusalGate` by name - the engine's publish site writes the arm, core's episode
 * reader degrades it, and the dashboard renders copy keyed on it, so all three must resolve one vocabulary. */
export type { TaskWipAdmissionReadinessReason } from "./types/task/task-core.js";
/* FNXC:StallParkReleaseBound 2026-11-23-03:52 (RUFU-877): the stall-park release episode and its two
 * pure halves, in the barrels that enumerate their siblings by name — the engine's stall disposition
 * writes the episode, every guarded release arm reads it, and core's operator-reset patch nulls it, so
 * all three lanes must resolve the same declared key and type. The functions are listed explicitly
 * rather than by `export *` for the reason `readWipAdmissionStallEpisode` above states: the key constant
 * is exported by name from task-core, and a star export of a module that imports it would make the two
 * export sites ambiguous. */
export type { StallParkReleaseEpisode } from "./types/task/task-core.js";
/*
FNXC:WorkflowDriftPark 2026-11-29-18:19 (RUFU-1252):
The drift-park discharge register's episode type and its arithmetic, exported the way `stall-park-release-
episode` and `workspace-teardown-episode` are: the engine's recovery sweep calls these, and an operator-
facing surface may need to read the same register, so the counting has one spelling rather than one per
lane. `WorkflowDriftPinClass` is re-declared in `tasks/workflow-drift-park.ts` and exported from there,
not duplicated here.
*/
export type { WorkflowDriftParkClearEpisode } from "./types/task/task-core.js";
export {
  STALL_PARK_NO_ATTEMPT_PARK_LIMIT,
  stallParkEpisodeSignature,
  readStallParkReleaseEpisode,
  computeStallParkEpisode,
  evaluateStallParkReleaseAdmission,
} from "./tasks/stall-park-release-episode.js";
export type { StallParkReleaseAdmission } from "./tasks/stall-park-release-episode.js";
/*
FNXC:WorkspaceTeardownPath 2026-11-27-19:05 (RUFU-537):
The workspace-teardown register and announcement arithmetic, exported the way `stall-park-release-episode` is:
the engine's reclaim sweep calls these and core owns the operator door over the same keys, so the arithmetic
has one spelling rather than one per lane.
*/
export {
  WORKSPACE_TEARDOWN_PARK_AFTER_ATTEMPTS,
  WORKSPACE_TEARDOWN_DIRECTORY_SURFACE,
  workspaceTeardownSignature,
  readWorkspaceTeardownStallRepos,
  readWorkspaceTeardownStallEpisode,
  computeWorkspaceTeardownStall,
  computeWorkspaceTeardownStallClear,
  workspaceTeardownStallIsParked,
  readWorkspaceTeardownNotice,
  computeWorkspaceTeardownNotice,
} from "./tasks/workspace-teardown-episode.js";
export type { TaskBranchConflictRecoveryEpisode } from "./types/task/task-core.js";
/*
FNXC:MergeRerouteBound 2026-11-29-22:16 (RUFU-588):
The merge-gate re-route register record: the engine lane owns the arithmetic, core owns the operator Retry
key-clear, and both must resolve one declaration.
*/
export type { MergeGateRerouteEpisode } from "./types/task/task-core.js";
export type { StrandedContinuationReclaimEpisode, StrandedContinuationReclaimAnnouncement } from "./types/task/task-core.js";
export type { TaskUnclaimedGraphWorkEpisode } from "./types/task/task-core.js";
/*
FNXC:WorkspaceTeardownPath 2026-11-27-19:05 (RUFU-537):
The two workspace-teardown records, exported by name the way every other episode interface in this file is:
the engine's reclaim sweep writes them and core's operator-retry patch nulls them, so both lanes must
resolve one declared shape rather than each inventing its own.
*/
export type { TaskWorkspaceTeardownStallEpisode, TaskWorkspaceTeardownStallRegister, TaskWorkspaceTeardownNoticeRecord } from "./types/task/task-core.js";
export type { PlannerOversightSteeringEpisode, PlannerSteeringBudgetEntry } from "./types/task/task-core.js";

import type {
  SourceType,
  TaskHandoffPointer,
  TaskBranchGroupSource,
  TaskBranchAssignmentMode,
  BranchGroupPrState,
  BranchGroupStatus,
  PrEntitySourceType,
  PrEntityState,
  PrReviewDecision,
  PrChecksRollup,
  PrReadinessCapability,
  PrReadinessCapabilityState,
  PrReadinessSnapshot,
  PrRequiredCheck,
  PrRequiredCheckState,
  PrThreadOutcome,
  RetrySummary,
  TaskVerificationStatus,
  TaskVerificationProfile,
  MergeDetails,
  MergeSessionPointer,
  UncommittedWorkHold,
  HumanPlanApprovalState,
  HumanPlanApprovalDecision,
  HumanPlanApprovalDecisionKind,
  HumanMergeApprovalState,
  HumanMergeApprovalDecision,
  HumanMergeCandidateIdentity,
  HumanMergeDecisionAction,
  HumanMergeDecisionReceipt,
  HumanMergeDeliveryAction,
  HumanMergeRejection,
  HumanMergeRejectionState,
  CheckoutLease,
  CheckoutClaimContext,
  CheckoutClaimPrecondition,
  TaskClaimRow,
  CentralClaimStore,
  TaskTokenUsagePerModel,
  TaskTokenUsage,
  TaskTokenBudget,
  TaskTokenBudgetOverride,
  TaskSource,
  TaskBranchContext,
  BranchGroup,
  BranchGroupCreateInput,
  BranchGroupUpdate,
  PrEntity,
  PrEntityCreateInput,
  PrEntityUpdate,
  PrThreadState,
  ExecutorOverseerSignalMemory,
  TaskWedgeNotificationState,
  TaskRecommendation,
  TaskRecommendationCategory,
  TaskRecommendationListItem,
  TaskRecommendationListPage,
  WorkspaceLandFailure,
  WorkspaceWorktreeEntry,
  TaskRepositoryScope,
  TaskPlanningFailureState,
  TaskPlanningFenceRequirement,
  Task,
  TaskReleaseGateVerdict,
  TaskVerificationResultSummary,
  TaskVerificationRequest,
  TaskDetail,
  InboxTask,
  TaskCreateInput,
} from "./types/task/task-core.js";
export type {
  SourceType,
  TaskHandoffPointer,
  TaskBranchGroupSource,
  TaskBranchAssignmentMode,
  BranchGroupPrState,
  BranchGroupStatus,
  PrEntitySourceType,
  PrEntityState,
  PrReviewDecision,
  PrChecksRollup,
  PrReadinessCapability,
  PrReadinessCapabilityState,
  PrReadinessSnapshot,
  PrRequiredCheck,
  PrRequiredCheckState,
  PrThreadOutcome,
  RetrySummary,
  TaskVerificationStatus,
  TaskVerificationProfile,
  MergeDetails,
  MergeSessionPointer,
  UncommittedWorkHold,
  HumanPlanApprovalState,
  HumanPlanApprovalDecision,
  HumanPlanApprovalDecisionKind,
  HumanMergeApprovalState,
  HumanMergeApprovalDecision,
  HumanMergeCandidateIdentity,
  HumanMergeDecisionAction,
  HumanMergeDecisionReceipt,
  HumanMergeDeliveryAction,
  HumanMergeRejection,
  HumanMergeRejectionState,
  CheckoutLease,
  CheckoutClaimContext,
  CheckoutClaimPrecondition,
  TaskClaimRow,
  CentralClaimStore,
  TaskTokenUsagePerModel,
  TaskTokenUsage,
  TaskTokenBudget,
  TaskTokenBudgetOverride,
  TaskSource,
  TaskBranchContext,
  BranchGroup,
  BranchGroupCreateInput,
  BranchGroupUpdate,
  PrEntity,
  PrEntityCreateInput,
  PrEntityUpdate,
  PrThreadState,
  ExecutorOverseerSignalMemory,
  TaskWedgeNotificationState,
  TaskRecommendation,
  TaskRecommendationCategory,
  TaskRecommendationListItem,
  TaskRecommendationListPage,
  WorkspaceLandFailure,
  WorkspaceWorktreeEntry,
  TaskRepositoryScope,
  TaskPlanningFailureState,
  TaskPlanningFenceRequirement,
  Task,
  TaskReleaseGateVerdict,
  TaskVerificationResultSummary,
  TaskVerificationRequest,
  TaskDetail,
  InboxTask,
  TaskCreateInput,
};

// ── todo-list ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-14:00: Peels live in types/todo-list.ts

import {
  SHARED_STATE_SNAPSHOT_VERSION,
} from "./types/task/todo-list.js";
export {
  SHARED_STATE_SNAPSHOT_VERSION,
};

import type {
  TodoList,
  TodoItem,
  TodoListCreateInput,
  TodoListUpdateInput,
  TodoItemCreateInput,
  TodoItemUpdateInput,
  TodoListWithItems,
} from "./types/task/todo-list.js";
export type {
  TodoList,
  TodoItem,
  TodoListCreateInput,
  TodoListUpdateInput,
  TodoItemCreateInput,
  TodoItemUpdateInput,
  TodoListWithItems,
};

// ── settings-scope ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-12:00: Peels live in types/settings-scope.ts

import {
  isMcpSecretRef,
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PROJECT_SETTINGS,
  DEFAULT_SETTINGS,
  GLOBAL_SETTINGS_KEYS,
  PROJECT_SETTINGS_KEYS,
  NON_VERSIONED_SETTINGS_KEYS,
  isNonVersionedSettingsKey,
  mergeRestoredProjectSettings,
  isGlobalOnlySettingsKey,
  isGlobalSettingsKey,
  isProjectSettingsKey,
  isMergeRequestContractShadowEnabled,
  resolvePersistAgentThinkingLog,
  sanitizeCliAgentSettings,
  sanitizeCliAgentsSettings,
  normalizeChatSnippetName,
  normalizeChatSnippets,
  readChatSnippets,
  CHAT_SNIPPET_RESERVED_NAMES,
  CHAT_SNIPPET_MAX_ENTRIES,
  CHAT_SNIPPET_MAX_NAME_LENGTH,
  CHAT_SNIPPET_MAX_PROMPT_LENGTH,
  sanitizeMcpServers,
  CLI_AGENT_ADAPTER_IDS,
  CLI_AGENT_AUTONOMY_MODES,
} from "./types/settings/settings-scope.js";
export {
  isMcpSecretRef,
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_PROJECT_SETTINGS,
  DEFAULT_SETTINGS,
  GLOBAL_SETTINGS_KEYS,
  PROJECT_SETTINGS_KEYS,
  NON_VERSIONED_SETTINGS_KEYS,
  isNonVersionedSettingsKey,
  mergeRestoredProjectSettings,
  isGlobalOnlySettingsKey,
  isGlobalSettingsKey,
  isProjectSettingsKey,
  isMergeRequestContractShadowEnabled,
  resolvePersistAgentThinkingLog,
  sanitizeCliAgentSettings,
  sanitizeCliAgentsSettings,
  normalizeChatSnippetName,
  normalizeChatSnippets,
  readChatSnippets,
  CHAT_SNIPPET_RESERVED_NAMES,
  CHAT_SNIPPET_MAX_ENTRIES,
  CHAT_SNIPPET_MAX_NAME_LENGTH,
  CHAT_SNIPPET_MAX_PROMPT_LENGTH,
  sanitizeMcpServers,
  CLI_AGENT_ADAPTER_IDS,
  CLI_AGENT_AUTONOMY_MODES,
};

import type {
  SettingsScope,
  WebSearchBackend,
  SandboxBackendName,
  SandboxFailureMode,
  EvalFollowUpPolicy,
  AgentMemoryInclusionMode,
  HeartbeatScopeDisciplineMode,
  HeartbeatPromptTemplate,
  WorktrunkOnFailure,
  McpSensitiveValue,
  McpTransport,
  McpServerDefinition,
  RemoteAccessProvider,
  GithubAuthMode,
  GitlabAuthTokenType,
  SecretsEnvConfig,
  ReportMode,
  ReportActionType,
  ReportTarget,
  DaemonTokenSettings,
  ResearchEnabledSources,
  ResearchGlobalDefaults,
  ResearchProjectLimits,
  ResearchProjectSettings,
  SandboxPolicy,
  SandboxProjectSettings,
  EvalProjectSettings,
  DashboardRecycleSettings,
  ResolvedEvalSettings,
  OpenRouterModelFilters,
  OpenRouterProviderPreferences,
  WorktrunkSettings,
  McpSecretRef,
  McpStdioTransport,
  McpSseTransport,
  McpStreamableHttpTransport,
  McpServersSettings,
  DashboardKeyboardShortcuts,
  BackupSettingsMigrationCandidate,
  BackupSettingsMigrationConflict,
  ChatSnippet,
  GlobalSettings,
  CliAgentSettings,
  RemoteAccessProvidersConfig,
  RemoteAccessTokenStrategyConfig,
  RemoteAccessLifecycleConfig,
  RemoteAccessProjectSettings,
  SecretsEnvSettings,
  VoiceInputSettings,
  ProjectSettings,
  Settings,
} from "./types/settings/settings-scope.js";
export type {
  SettingsScope,
  WebSearchBackend,
  SandboxBackendName,
  SandboxFailureMode,
  EvalFollowUpPolicy,
  AgentMemoryInclusionMode,
  HeartbeatScopeDisciplineMode,
  HeartbeatPromptTemplate,
  WorktrunkOnFailure,
  McpSensitiveValue,
  McpTransport,
  McpServerDefinition,
  RemoteAccessProvider,
  GithubAuthMode,
  GitlabAuthTokenType,
  SecretsEnvConfig,
  ReportMode,
  ReportActionType,
  ReportTarget,
  DaemonTokenSettings,
  ResearchEnabledSources,
  ResearchGlobalDefaults,
  ResearchProjectLimits,
  ResearchProjectSettings,
  SandboxPolicy,
  SandboxProjectSettings,
  EvalProjectSettings,
  DashboardRecycleSettings,
  ResolvedEvalSettings,
  OpenRouterModelFilters,
  OpenRouterProviderPreferences,
  WorktrunkSettings,
  McpSecretRef,
  McpStdioTransport,
  McpSseTransport,
  McpStreamableHttpTransport,
  McpServersSettings,
  DashboardKeyboardShortcuts,
  BackupSettingsMigrationCandidate,
  BackupSettingsMigrationConflict,
  ChatSnippet,
  GlobalSettings,
  CliAgentSettings,
  RemoteAccessProvidersConfig,
  RemoteAccessTokenStrategyConfig,
  RemoteAccessLifecycleConfig,
  RemoteAccessProjectSettings,
  SecretsEnvSettings,
  VoiceInputSettings,
  ProjectSettings,
  Settings,
};

// ── board-config ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-14:00: Peels live in types/board-config.ts

import {
  COLUMN_LABELS,
  COLUMN_DESCRIPTIONS,
  VALID_TRANSITIONS,
} from "./types/board/board-config.js";
export {
  COLUMN_LABELS,
  COLUMN_DESCRIPTIONS,
  VALID_TRANSITIONS,
};

import type {
  AutostashOutcome,
  TaskCommitAssociationMatchSource,
  TaskCommitAssociationConfidence,
  BoardConfig,
  DistributedTaskIdReserveInput,
  DistributedTaskIdReserveResult,
  DistributedTaskIdCommitInput,
  DistributedTaskIdCommitResult,
  DistributedTaskIdAbortInput,
  DistributedTaskIdAbortResult,
  DistributedTaskIdStateInput,
  DistributedTaskIdStateResult,
  AutostashOrphanRecord,
  MergeResult,
  DeliveryUnprovenMarker,
  TaskCommitAssociation,
  CommitAssociationDiffBackfillReport,
} from "./types/board/board-config.js";
export type {
  AutostashOutcome,
  TaskCommitAssociationMatchSource,
  TaskCommitAssociationConfidence,
  BoardConfig,
  DistributedTaskIdReserveInput,
  DistributedTaskIdReserveResult,
  DistributedTaskIdCommitInput,
  DistributedTaskIdCommitResult,
  DistributedTaskIdAbortInput,
  DistributedTaskIdAbortResult,
  DistributedTaskIdStateInput,
  DistributedTaskIdStateResult,
  AutostashOrphanRecord,
  MergeResult,
  DeliveryUnprovenMarker,
  TaskCommitAssociation,
  CommitAssociationDiffBackfillReport,
};

// ── archive-planning ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-12:00: Peels live in types/archive-planning.ts

import {
  formatPlanningPlanMd,
  validateDockerNodeConfig,
  sanitizeDockerNodeConfigForResponse,
} from "./types/mesh/archive-planning.js";
export {
  formatPlanningPlanMd,
  validateDockerNodeConfig,
  sanitizeDockerNodeConfigForResponse,
};

import type {
  PlanningQuestionType,
  IsolationMode,
  ProjectStatus,
  NodeStatus,
  NodeDiscoveryEvent,
  MeshWriteQueueStatus,
  PluginSyncAction,
  VersionCompatibilityStatus,
  ProjectInfo,
  PlanningResponse,
  ArchivedTaskEntry,
  DiscoveredNode,
  DiscoveryConfig,
  SystemMetrics,
  PeerNode,
  NodeMeshState,
  MeshClusterSnapshot,
  MeshDiscovery,
  PeerInfo,
  SnapshotBase,
  MeshSnapshotQuery,
  MeshSnapshotRecordInput,
  MeshSnapshotRecord,
  MeshWriteQueueInput,
  MeshWriteQueueFilter,
  MeshWriteQueueEntry,
  MeshWriteApplyResult,
  MeshWriteFailureResult,
  MeshWriteReplaySummary,
  MeshDegradedReadState,
  SharedMeshStatePayload,
  PeerSyncRequest,
  PeerSyncResponse,
  ProviderAuthEntry,
  SettingsSyncPayload,
  SettingsSyncState,
  SettingsSyncResult,
  NodeConfig,
  MeshConfigResult,
  PluginVersionEntry,
  PluginSyncEntry,
  PluginSyncResult,
  VersionCompatibilityResult,
  RegisteredProject,
  ProjectNodePathMapping,
  ProjectNodePathMappingUpsertInput,
  ProjectNodePathMappingDeleteInput,
  ProjectHealth,
  CentralActivityLogEntry,
  GlobalConcurrencyState,
  PlanningQuestion,
  PlanningSummary,
  PlanningSession,
  DockerNodeConfig,
  DockerNodeVolumeMount,
  DockerNodeContainerResourceConfig,
  DockerNodeHostConfig,
  DockerNodePersistenceConfig,
  NodeVersionInfo,
  NodeVersionInfoInput,
  DockerNodeStatus,
  DockerHostConfig,
  DockerResourceSizing,
  DockerVolumeMount,
  DockerExtraCli,
  ManagedDockerNode,
  ManagedDockerNodeInput,
  ManagedDockerNodeUpdate,
  MeshConfigGeneratorInput,
  FullProvisioningInput,
  MeshConnectionConfig,
  DockerContextInfo,
  DockerConnectivityResult,
  DockerContainerInspectResult,
  DockerNodeImageConfig,
  DockerNodeResourceConfig,
  DockerProvisionInput,
  DockerProvisionResult,
} from "./types/mesh/archive-planning.js";
export type {
  PlanningQuestionType,
  IsolationMode,
  ProjectStatus,
  NodeStatus,
  NodeDiscoveryEvent,
  MeshWriteQueueStatus,
  PluginSyncAction,
  VersionCompatibilityStatus,
  ProjectInfo,
  PlanningResponse,
  ArchivedTaskEntry,
  DiscoveredNode,
  DiscoveryConfig,
  SystemMetrics,
  PeerNode,
  NodeMeshState,
  MeshClusterSnapshot,
  MeshDiscovery,
  PeerInfo,
  SnapshotBase,
  MeshSnapshotQuery,
  MeshSnapshotRecordInput,
  MeshSnapshotRecord,
  MeshWriteQueueInput,
  MeshWriteQueueFilter,
  MeshWriteQueueEntry,
  MeshWriteApplyResult,
  MeshWriteFailureResult,
  MeshWriteReplaySummary,
  MeshDegradedReadState,
  SharedMeshStatePayload,
  PeerSyncRequest,
  PeerSyncResponse,
  ProviderAuthEntry,
  SettingsSyncPayload,
  SettingsSyncState,
  SettingsSyncResult,
  NodeConfig,
  MeshConfigResult,
  PluginVersionEntry,
  PluginSyncEntry,
  PluginSyncResult,
  VersionCompatibilityResult,
  RegisteredProject,
  ProjectNodePathMapping,
  ProjectNodePathMappingUpsertInput,
  ProjectNodePathMappingDeleteInput,
  ProjectHealth,
  CentralActivityLogEntry,
  GlobalConcurrencyState,
  PlanningQuestion,
  PlanningSummary,
  PlanningSession,
  DockerNodeConfig,
  DockerNodeVolumeMount,
  DockerNodeContainerResourceConfig,
  DockerNodeHostConfig,
  DockerNodePersistenceConfig,
  NodeVersionInfo,
  NodeVersionInfoInput,
  DockerNodeStatus,
  DockerHostConfig,
  DockerResourceSizing,
  DockerVolumeMount,
  DockerExtraCli,
  ManagedDockerNode,
  ManagedDockerNodeInput,
  ManagedDockerNodeUpdate,
  MeshConfigGeneratorInput,
  FullProvisioningInput,
  MeshConnectionConfig,
  DockerContextInfo,
  DockerConnectivityResult,
  DockerContainerInspectResult,
  DockerNodeImageConfig,
  DockerNodeResourceConfig,
  DockerProvisionInput,
  DockerProvisionResult,
};

// ── Agent Types ────────────────────────────────────────────────────────────


import {
  AGENT_STATES,
  AGENT_VALID_TRANSITIONS,
  isEphemeralAgent,
  hasAgentIdentity,
} from "./types/agents/agent-state.js";
import type { AgentState } from "./types/agents/agent-state.js";
export {
  AGENT_STATES,
  AGENT_VALID_TRANSITIONS,
  isEphemeralAgent,
  hasAgentIdentity,
};
export type { AgentState };

/** Heartbeat event/run types peeled into types/agents.ts */
import type { AgentHeartbeatEvent, AgentHeartbeatRun, HeartbeatInvocationSource, AgentHeartbeatRunStats, AgentHeartbeatRunStatsByStatus, AgentHeartbeatTerminatedDurations } from "./types/agents/agents.js";
export type { AgentHeartbeatEvent, AgentHeartbeatRun, HeartbeatInvocationSource, AgentHeartbeatRunStats, AgentHeartbeatRunStatsByStatus, AgentHeartbeatTerminatedDurations };

/*
FNXC:AutomationTools 2026-06-26-00:00:
Dashboard source-checkout builds alias @fusion/core to this frontend-safe module, so mirror the automation AI-step tool catalog here as a runtime export for UI selectors.
*/
export const AUTOMATION_SELECTABLE_TOOLS = ["Read", "Bash", "Edit", "Write", "Grep", "Find", "Ls"] as const;

/*
FNXC:TaskMessageLength 2026-08-29-08:02:
Operator-authored task text for steering comments, task comments, refinement, and spec-revision feedback must not be capped below direct chat, which has no character limit and is bounded by its 2 MiB JSON envelope. This 100,000-character limit matches the task-document content cap and stays inside that envelope even for worst-case multibyte, JSON-escaped input.
*/
export const MAX_TASK_MESSAGE_LENGTH = 100_000;

/** Snapshot of the last blocked state for a task, used for dedup comparison. */
export interface BlockedStateSnapshot {
  /** The task ID that was blocked */
  taskId: string;
  /** What the task was blocked by (dependency IDs, overlapping task ID) */
  blockedBy: string;
  /** ISO-8601 timestamp when this blocked state was recorded */
  recordedAt: string;
  /** Hash of relevant context at the time (comment count, last comment ID) */
  contextHash: string;
}

/** Capabilities/roles an agent can have */
/*
FNXC:BuiltinAgentOwnership 2026-12-03-03:31 (RUFU-701):
`BuiltinAgentRole` is the closed vocabulary of the durable `agents.builtin_role` column (RUFU-701) and
reaches the engine/dashboard through the stable barrel exactly like its sibling `AgentCapability`.
It is re-exported HERE rather than declared in agents/workflow-role-agent-defaults.ts because that
module already imports from this barrel — declaring it there and reading it from `Agent` would make
`types` and `agents` import each other.
*/
import type { AgentCapability, BuiltinAgentRole } from "./types/agents/agents.js";
export type { AgentCapability, BuiltinAgentRole };

/** A configurable agent role prompt template. */
export interface AgentPromptTemplate {
  /** Unique identifier (e.g., "default-executor", "senior-engineer") */
  id: string;
  /** Human-readable name */
  name: string;
  /** Description of this template's behavioral style */
  description: string;
  /** The agent role this template applies to */
  role: AgentCapability;
  /** The system prompt content for this template */
  prompt: string;
  /** Whether this is a built-in template (true) or user-created (false) */
  builtIn?: boolean;
}

/** Configuration for per-agent prompts stored in project settings. */
export interface AgentPromptsConfig {
  /** Custom prompt templates. Built-in templates are always available. */
  templates?: AgentPromptTemplate[];
  /** Mapping from agent role to template ID.
   *  When set, overrides the default built-in prompt for that role.
   *  Key is the AgentCapability string, value is a template ID. */
  roleAssignments?: Partial<Record<AgentCapability, string>>;
}

// ── plugin-activation ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-14:00: Peels live in types/plugin-activation.ts

import type {
  PluginActivation,
  PluginActivationInput,
} from "./types/plugins/plugin-activation.js";
export type {
  PluginActivation,
  PluginActivationInput,
};

// ── run-audit ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-20-10:00: Peels live in types/run-audit.ts

import type {
  AuditReadPartialMarker,
  AuditReadPartialResultListener,
  RunAuditDomain,
  RunAuditEvent,
  RunAuditEventFilter,
  RunAuditEventInput,
  RunAuditMutationType,
} from "./types/audit/run-audit.js";
export type {
  AuditReadPartialMarker,
  AuditReadPartialResultListener,
  RunAuditDomain,
  RunAuditEvent,
  RunAuditEventFilter,
  RunAuditEventInput,
  RunAuditMutationType,
};

// ── planner-intervention ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-20-10:00: Peels live in types/planner-intervention.ts

import {
  OVERSEER_INTERVENTION_MUTATION,
} from "./types/audit/planner-intervention.js";
export {
  OVERSEER_INTERVENTION_MUTATION,
};
import type {
  PlannerInterventionAction,
  PlannerInterventionEntry,
  PlannerInterventionOutcome,
  PlannerInterventionSourceLink,
  PlannerOversightStage,
} from "./types/audit/planner-intervention.js";
export type {
  PlannerInterventionAction,
  PlannerInterventionEntry,
  PlannerInterventionOutcome,
  PlannerInterventionSourceLink,
  PlannerOversightStage,
};

// ── Agent Permission / Entity Types ─────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-18-14:00: Peels live in types/agents.ts; keep stable re-exports here.

import {
  AGENT_CONFIG_ACTOR_CORE_INTERNAL,
  AGENT_CONFIG_ACTOR_DASHBOARD,
  AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT,
  AGENT_CONFIG_ACTOR_ENGINE_RECOVERY,
  AGENT_CONFIG_ACTOR_SEED,
  AGENT_CONFIG_ACTOR_UNKNOWN,
  AGENT_PERMISSIONS,
  AGENT_PERMISSION_POLICY_ACTION_CATEGORIES,
  AGENT_PERMISSION_POLICY_CATEGORY_TOOL_EXAMPLES,
  AGENT_PERMISSION_POLICY_EXEMPT_TOOL_EXAMPLES,
  AGENT_PERMISSION_POLICY_PRESET_IDS,
  AGENT_PROVISIONING_APPROVAL_MODES,
  APPROVAL_REQUEST_AUDIT_EVENT_TYPES,
  APPROVAL_REQUEST_STATUSES,
  DEFAULT_HEARTBEAT_PROCEDURE_PATH,
  LEGACY_AGENT_PERMISSION_POLICY_ACTION_CATEGORY_ALIASES,
  PERMANENT_AGENT_ACTION_CATEGORIES,
  SANDBOX_PROVISIONING_APPROVAL_MODES,
  SECRET_ACCESS_POLICIES,
  agentToConfigSnapshot,
  diffConfigSnapshots,
  getCanonicalAgentAssetDirectoryName,
  getCanonicalAgentInstructionsBundleDirName,
  getDefaultHeartbeatProcedurePath,
  getLegacyAgentAssetDirectoryName,
  getLegacyAgentInstructionsBundleDirName,
  getSafeAgentAssetIdSegment,
  // FNXC:ApprovalLifecycleSecurity 2026-07-26-14:20: lazy approval TTLs must reach the engine gate + dashboard via the stable barrel.
  APPROVAL_REQUEST_PENDING_TTL_MS,
  APPROVAL_REQUEST_GRANT_TTL_MS,
  getApprovalRequestGrantTtlMs,
  configureApprovalRequestTtls,
  isApprovalRequestExpired,
  isValidApprovalRequestTransition,
  normalizeApprovalRequestActionCategory,
  normalizeAgentRoles,
  agentConfigActorForAgentTool,
  deriveAgentConfigSource,
} from "./types/agents/agents.js";
export {
  AGENT_CONFIG_ACTOR_CORE_INTERNAL,
  AGENT_CONFIG_ACTOR_DASHBOARD,
  AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT,
  AGENT_CONFIG_ACTOR_ENGINE_RECOVERY,
  AGENT_CONFIG_ACTOR_SEED,
  AGENT_CONFIG_ACTOR_UNKNOWN,
  AGENT_PERMISSIONS,
  AGENT_PERMISSION_POLICY_ACTION_CATEGORIES,
  AGENT_PERMISSION_POLICY_CATEGORY_TOOL_EXAMPLES,
  AGENT_PERMISSION_POLICY_EXEMPT_TOOL_EXAMPLES,
  AGENT_PERMISSION_POLICY_PRESET_IDS,
  AGENT_PROVISIONING_APPROVAL_MODES,
  APPROVAL_REQUEST_AUDIT_EVENT_TYPES,
  APPROVAL_REQUEST_STATUSES,
  DEFAULT_HEARTBEAT_PROCEDURE_PATH,
  LEGACY_AGENT_PERMISSION_POLICY_ACTION_CATEGORY_ALIASES,
  PERMANENT_AGENT_ACTION_CATEGORIES,
  SANDBOX_PROVISIONING_APPROVAL_MODES,
  SECRET_ACCESS_POLICIES,
  agentToConfigSnapshot,
  diffConfigSnapshots,
  getCanonicalAgentAssetDirectoryName,
  getCanonicalAgentInstructionsBundleDirName,
  getDefaultHeartbeatProcedurePath,
  getLegacyAgentAssetDirectoryName,
  getLegacyAgentInstructionsBundleDirName,
  getSafeAgentAssetIdSegment,
  APPROVAL_REQUEST_PENDING_TTL_MS,
  APPROVAL_REQUEST_GRANT_TTL_MS,
  getApprovalRequestGrantTtlMs,
  configureApprovalRequestTtls,
  isApprovalRequestExpired,
  isValidApprovalRequestTransition,
  normalizeApprovalRequestActionCategory,
  normalizeAgentRoles,
  agentConfigActorForAgentTool,
  deriveAgentConfigSource,
};
import type {
  Agent,
  AgentAccessState,
  AgentApiKey,
  AgentApiKeyCreateResult,
  AgentBudgetConfig,
  AgentBudgetStatus,
  AgentConfigActor,
  AgentConfigMutationSurface,
  AgentConfigRevision,
  AgentConfigSnapshot,
  AgentCreateInput,
  AgentDetail,
  AgentHeartbeatConfig,
  AgentPerformanceSummary,
  AgentPermission,
  AgentPermissionPolicy,
  AgentPermissionPolicyActionCategory,
  AgentPermissionPolicyDisposition,
  AgentPermissionPolicyPresetId,
  AgentPermissionPolicyRules,
  AgentPermissionPolicyToolRules,
  AgentProvisioningApprovalMode,
  AgentRating,
  AgentRatingInput,
  AgentRatingSummary,
  AgentReflection,
  AgentStats,
  AgentTaskSession,
  AgentUpdateInput,
  ApprovalRequest,
  ApprovalRequestActionCategory,
  ApprovalRequestActionCategoryInput,
  ApprovalRequestActorSnapshot,
  ApprovalRequestAuditEvent,
  ApprovalRequestAuditEventType,
  ApprovalRequestCompletionInput,
  ApprovalRequestCreateInput,
  ApprovalRequestDecisionInput,
  ApprovalRequestListInput,
  ApprovalRequestStatus,
  ApprovalRequestTargetAction,
  ConfigChangedBy,
  ConfigKind,
  ConfigurationOwnerScope,
  ConfigurationRevision,
  ConfigurationTarget,
  InstructionsBundleConfig,
  LegacyAgentPermissionPolicyActionCategory,
  MessageResponseMode,
  OrgTreeNode,
  PermanentAgentActionCategory,
  PermanentAgentGatingContext,
  PermanentAgentSensitiveActionCategory,
  ReflectionMetrics,
  ReflectionTrigger,
  RevisionFieldDiff,
  SandboxProvisioningApprovalMode,
  SecretAccessPolicy,
  TaskAssignSource,
} from "./types/agents/agents.js";
export type {
  Agent,
  AgentAccessState,
  AgentApiKey,
  AgentApiKeyCreateResult,
  AgentBudgetConfig,
  AgentBudgetStatus,
  AgentConfigActor,
  AgentConfigMutationSurface,
  AgentConfigRevision,
  AgentConfigSnapshot,
  AgentCreateInput,
  AgentDetail,
  AgentHeartbeatConfig,
  AgentPerformanceSummary,
  AgentPermission,
  AgentPermissionPolicy,
  AgentPermissionPolicyActionCategory,
  AgentPermissionPolicyDisposition,
  AgentPermissionPolicyPresetId,
  AgentPermissionPolicyRules,
  AgentPermissionPolicyToolRules,
  AgentProvisioningApprovalMode,
  AgentRating,
  AgentRatingInput,
  AgentRatingSummary,
  AgentReflection,
  AgentStats,
  AgentTaskSession,
  AgentUpdateInput,
  ApprovalRequest,
  ApprovalRequestActionCategory,
  ApprovalRequestActionCategoryInput,
  ApprovalRequestActorSnapshot,
  ApprovalRequestAuditEvent,
  ApprovalRequestAuditEventType,
  ApprovalRequestCompletionInput,
  ApprovalRequestCreateInput,
  ApprovalRequestDecisionInput,
  ApprovalRequestListInput,
  ApprovalRequestStatus,
  ApprovalRequestTargetAction,
  ConfigChangedBy,
  ConfigKind,
  ConfigurationOwnerScope,
  ConfigurationRevision,
  ConfigurationTarget,
  InstructionsBundleConfig,
  LegacyAgentPermissionPolicyActionCategory,
  MessageResponseMode,
  OrgTreeNode,
  PermanentAgentActionCategory,
  PermanentAgentGatingContext,
  PermanentAgentSensitiveActionCategory,
  ReflectionMetrics,
  ReflectionTrigger,
  RevisionFieldDiff,
  SandboxProvisioningApprovalMode,
  SecretAccessPolicy,
  TaskAssignSource,
};

// ── multiproject-setup ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-22-14:00: Peels live in types/multiproject-setup.ts

import type {
  DetectedProject,
  SetupState,
  ProjectSetupInput,
  SetupCompletionResult,
  MigrationOptions,
  MigrationResult,
} from "./types/mesh/multiproject-setup.js";
export type {
  DetectedProject,
  SetupState,
  ProjectSetupInput,
  SetupCompletionResult,
  MigrationOptions,
  MigrationResult,
};

// ── Messaging Types ──────────────────────────────────────────────────────────
// FNXC:CodeOrganization 2026-07-18-00:35: Keep stable re-exports after main
// landed task-proposal metadata + ephemeral policy on the mailbox contract.

import {
  DASHBOARD_USER_ID,
  normalizeMessageParticipant,
  resolveEphemeralTaskCreationPolicy,
} from "./types/messaging/messages.js";
import {
  ARTIFACT_NOTICE_METADATA_KEY,
  DASHBOARD_INBOX_CATEGORIES,
  TASK_RECOMMENDATION_NOTICE_KIND,
  classifyDashboardInboxMessage,
  isDashboardInboxCategory,
} from "./messaging/inbox-categories.js";
export {
  DASHBOARD_USER_ID,
  normalizeMessageParticipant,
  resolveEphemeralTaskCreationPolicy,
  ARTIFACT_NOTICE_METADATA_KEY,
  DASHBOARD_INBOX_CATEGORIES,
  TASK_RECOMMENDATION_NOTICE_KIND,
  classifyDashboardInboxMessage,
  isDashboardInboxCategory,
};
import type { DashboardInboxCategory } from "./messaging/inbox-categories.js";
import { parseRecommendationSnapshot } from "./tasks/recommendation-validation.js";
import type {
  ParticipantType,
  MessageType,
  MessageReplyReference,
  EphemeralTaskCreationPolicy,
  ProposedTaskMetadata,
  NativeStructureEmbed,
  MailKind,
  MailReportSection,
  MailReport,
  MessageMetadata,
  MessageWakeDisposition,
  MessageWakeDispositionInput,
  Message,
  MessageCreateInput,
  MessageFilter,
} from "./types/messaging/messages.js";
export type {
  DashboardInboxCategory,
  ParticipantType,
  MessageType,
  MessageReplyReference,
  EphemeralTaskCreationPolicy,
  ProposedTaskMetadata,
  NativeStructureEmbed,
  MailKind,
  MailReportSection,
  MailReport,
  MessageMetadata,
  MessageWakeDisposition,
  MessageWakeDispositionInput,
  Message,
  MessageCreateInput,
  MessageFilter,
};

/** Validate mailbox metadata, including reply-link contract when present. */
export function validateMessageMetadata(metadata: MessageMetadata | undefined): void {
  if (!metadata) {
    return;
  }

  if (metadata.replyTo !== undefined) {
    if (typeof metadata.replyTo !== "object" || metadata.replyTo === null || Array.isArray(metadata.replyTo)) {
      throw new Error("metadata.replyTo must be an object");
    }

    if (typeof metadata.replyTo.messageId !== "string" || metadata.replyTo.messageId.trim().length === 0) {
      throw new Error("metadata.replyTo.messageId must be a non-empty string");
    }
  }

  if (metadata.wakeRecipient !== undefined && typeof metadata.wakeRecipient !== "boolean") {
    throw new Error("metadata.wakeRecipient must be a boolean");
  }

  /*
  FNXC:MailboxWakeDisposition 2026-12-08-11:17:
  RUFU-785: a malformed wake disposition would silently re-flood the wake log (an unreadable
  decisionInput can never equal today's fingerprint, so the row would be re-decided forever),
  so every key is rejected loudly at the send boundary. Only the two terminal recordable
  outcomes exist; `mode`/`state` are diagnostics and stay optional strings.
  */
  if (metadata.wakeDisposition !== undefined) {
    const disposition = metadata.wakeDisposition as unknown;
    if (typeof disposition !== "object" || disposition === null || Array.isArray(disposition)) {
      throw new Error("metadata.wakeDisposition must be an object");
    }
    const record = disposition as Record<string, unknown>;
    if (record.outcome !== "deferred-on-heartbeat" && record.outcome !== "deferred-ineligible-state") {
      throw new Error("metadata.wakeDisposition.outcome must be deferred-on-heartbeat or deferred-ineligible-state");
    }
    if (typeof record.agentId !== "string" || record.agentId.trim().length === 0) {
      throw new Error("metadata.wakeDisposition.agentId must be a non-empty string");
    }
    if (typeof record.decisionInput !== "string" || record.decisionInput.trim().length === 0) {
      throw new Error("metadata.wakeDisposition.decisionInput must be a non-empty string");
    }
    if (typeof record.at !== "string" || Number.isNaN(Date.parse(record.at))) {
      throw new Error("metadata.wakeDisposition.at must be an ISO timestamp");
    }
    if (record.mode !== undefined && typeof record.mode !== "string") {
      throw new Error("metadata.wakeDisposition.mode must be a string");
    }
    if (record.state !== undefined && typeof record.state !== "string") {
      throw new Error("metadata.wakeDisposition.state must be a string");
    }
  }

  /*
  FNXC:MailboxSubject 2026-09-15-04:40:
  A declared subject must be a real subject: blank strings would render an empty mailbox subject
  line, so they are rejected rather than silently stored. Absence stays valid for backward
  compatibility — the dashboard derives a display subject for legacy rows and system notices.
  */
  if (metadata.subject !== undefined) {
    if (typeof metadata.subject !== "string" || metadata.subject.trim().length === 0) {
      throw new Error("metadata.subject must be a non-empty string");
    }
    if (metadata.subject.trim().length > 200) {
      throw new Error("metadata.subject must be at most 200 characters");
    }
  }

  /*
  FNXC:TaskRecommendations 2026-10-04-08:33:
  New completion notices retain a bounded display snapshot so later task edits cannot erase mailbox
  history. Snapshot entries are informational only; dashboard creation continues to resolve live rows.
  */
  if (metadata.recommendationSnapshot !== undefined) {
    if (metadata.kind !== "task-recommendation-notice") throw new Error("metadata.recommendationSnapshot is only valid for task recommendation notices");
    const snapshot = parseRecommendationSnapshot(metadata.recommendationSnapshot);
    if (!snapshot) throw new Error("metadata.recommendationSnapshot is invalid");
    if (metadata.recommendationCount !== snapshot.length) throw new Error("metadata.recommendationCount must match recommendationSnapshot");
    if (!Array.isArray(metadata.recommendationIds) || !Array.isArray(metadata.categories)) throw new Error("metadata recommendation snapshot companions are invalid");
    if (metadata.recommendationIds.length !== snapshot.length || metadata.categories.length !== snapshot.length) throw new Error("metadata recommendation snapshot companions must match recommendationSnapshot");
    for (let index = 0; index < snapshot.length; index++) {
      if (metadata.recommendationIds[index] !== snapshot[index].id || metadata.categories[index] !== snapshot[index].category) {
        throw new Error("metadata recommendation snapshot companions must match recommendationSnapshot order");
      }
    }
  }

  /*
  FNXC:NativeStructureEmbed 2026-07-19-12:30:
  Mail accepts only the shared six-kind NativeStructureRef union. The roadmap item uses the
  plugin-owned read adapter at render time, so attachment metadata remains a ref rather than a
  duplicated persistence snapshot; labels are optional attach-time fallbacks.
  */
  /*
  FNXC:StructuralMail 2026-08-09-07:16:
  Report sections are required: an empty report is a quick message wearing a report label and
  would render as an empty shell for the structural-mail consumer.
  */
  if (metadata.mailKind !== undefined && !["message", "report", "approval"].includes(metadata.mailKind)) {
    throw new Error("metadata.mailKind is invalid");
  }
  if (metadata.report !== undefined) {
    const report = metadata.report;
    if (typeof report !== "object" || report === null || Array.isArray(report)) throw new Error("metadata.report must be an object");
    if (typeof report.title !== "string" || !report.title.trim()) throw new Error("metadata.report.title must be a non-empty string");
    if (!Array.isArray(report.sections)) throw new Error("metadata.report.sections must be an array");
    if (report.sections.length === 0) throw new Error("metadata.report.sections must not be empty");
    for (const section of report.sections) {
      if (typeof section !== "object" || section === null || Array.isArray(section)) throw new Error("metadata.report.sections entries must be objects");
      if (typeof section.heading !== "string" || !section.heading.trim()) throw new Error("metadata.report.sections[].heading must be a non-empty string");
      if (typeof section.body !== "string" || !section.body.trim()) throw new Error("metadata.report.sections[].body must be a non-empty string");
    }
  }
  if (metadata.approvalRequestId !== undefined && (typeof metadata.approvalRequestId !== "string" || !metadata.approvalRequestId.trim())) {
    throw new Error("metadata.approvalRequestId must be a non-empty string");
  }

  if (metadata.nativeStructures !== undefined) {
    if (!Array.isArray(metadata.nativeStructures)) {
      throw new Error("metadata.nativeStructures must be an array");
    }
    const supportedKinds: NativeStructureRef["kind"][] = ["mission", "milestone", "research-finding", "eval-result", "goal", "roadmap-item"];
    for (const embed of metadata.nativeStructures) {
      if (typeof embed !== "object" || embed === null || Array.isArray(embed)) {
        throw new Error("metadata.nativeStructures entries must be objects");
      }
      if (!supportedKinds.includes(embed.kind)) {
        throw new Error("metadata.nativeStructures.kind is invalid");
      }
      if (typeof embed.id !== "string" || embed.id.trim().length === 0) {
        throw new Error("metadata.nativeStructures.id must be a non-empty string");
      }
      if (embed.projectId !== undefined && (typeof embed.projectId !== "string" || embed.projectId.trim().length === 0)) {
        throw new Error("metadata.nativeStructures.projectId must be a non-empty string");
      }
      if (embed.label !== undefined && typeof embed.label !== "string") {
        throw new Error("metadata.nativeStructures.label must be a string");
      }
    }
  }

  const proposalFieldsPresent = metadata.proposalStatus !== undefined || metadata.createdTaskId !== undefined || metadata.proposalIdempotencyKey !== undefined || metadata.claimOwnerToken !== undefined || metadata.claimStartedAt !== undefined;
  if (metadata.kind === "task-proposal" || proposalFieldsPresent || metadata.proposedTask !== undefined) {
    if (metadata.kind !== "task-proposal" || !metadata.proposedTask) throw new Error("task proposal metadata requires kind and proposedTask");
    const proposal = metadata.proposedTask;
    if (typeof proposal.title !== "string" || !proposal.title.trim() || typeof proposal.description !== "string" || !proposal.description.trim()) throw new Error("metadata.proposedTask requires non-empty title and description");
    if (proposal.dependencies !== undefined && (!Array.isArray(proposal.dependencies) || proposal.dependencies.some((id) => typeof id !== "string"))) throw new Error("metadata.proposedTask.dependencies must be string[]");
    if (metadata.proposalStatus !== undefined && !["pending", "creating", "created", "dismissed"].includes(metadata.proposalStatus)) throw new Error("metadata.proposalStatus is invalid");
    if (typeof metadata.proposalIdempotencyKey !== "string" || !metadata.proposalIdempotencyKey.trim()) throw new Error("task proposal requires proposalIdempotencyKey");
    if (metadata.claimStartedAt !== undefined && (typeof metadata.claimStartedAt !== "string" || Number.isNaN(Date.parse(metadata.claimStartedAt)))) throw new Error("metadata.claimStartedAt must be an ISO timestamp");
    if (metadata.proposalStatus === "pending" && (metadata.claimOwnerToken !== undefined || metadata.claimStartedAt !== undefined)) throw new Error("pending proposal cannot have a creation lease");
  }
}

/** Mailbox summary for a participant */
export interface Mailbox {
  /** Owner identifier */
  ownerId: string;
  /** Owner type */
  ownerType: ParticipantType;
  /** Number of unread messages */
  unreadCount: number;
  /** Most recent message (if any) */
  lastMessage?: Message;
}


// Re-export PROMPT_KEY_CATALOG for backward compatibility with vite alias
export { PROMPT_KEY_CATALOG } from "./tasks/prompt-overrides.js";

// Re-exported here so the dashboard's `@fusion/core` → types.ts alias resolves
// client-side consumers (see packages/dashboard/vite.config.ts).
export { getErrorMessage } from "./process/error-message.js";

/*
FNXC:CommentPlannerContext 2026-12-17-19:40 (RUFU-1105):
The dashboard app (TaskChatTab) value-imports the shared operator-comment predicate, and the browser
bundle aliases `@fusion/core` to this types-only leaf (vite.config.ts). The predicate module is a
pure leaf - no I/O, no env reads - so it is browser-safe and re-exported here rather than widened
into the client alias, matching the getErrorMessage / column-roles pattern above.
*/
export { OPERATOR_COMMENT_AUTHOR, isOperatorCommentAuthor, describeOperatorCommentAuthor } from "./tasks/comment-author.js";
export type { OperatorCommentAuthorClass } from "./tasks/comment-author.js";

/*
FNXC:ChatMemoryFocus 2026-08-24-04:21:
Dashboard client imports resolve @fusion/core to this browser-safe leaf, so expose the pure
experimental flag reader here. Its Settings dependency is type-only and introduces no browser runtime cycle.
*/
export { isExperimentalFeatureEnabled, CHAT_FOCUS_FLAG, WHITEBOARD_VIEW_FLAG } from "./config/experimental-features.js";
export { createEmptyWhiteboardDocument, validateWhiteboardDocument, validateWhiteboardTitle, WhiteboardValidationError, WhiteboardRevisionConflictError, WhiteboardNotFoundError } from "./whiteboards/whiteboard-types.js";
export type { WhiteboardDocumentV1, WhiteboardDocument, WhiteboardFrame, WhiteboardText, WhiteboardRelation, WhiteboardRelationBranch, ProjectWhiteboard, ProjectWhiteboardSummary, WhiteboardRevision } from "./whiteboards/whiteboard-types.js";
/*
FNXC:ModelResolution 2026-09-15-08:46:
FN-410: the dashboard client resolves `@fusion/core` to this browser-safe leaf
(`packages/dashboard/vite.config.ts`), so the shared lane thinking-level precedence has to be
re-exported here for Task Detail to display the effort a run actually used instead of re-deriving
it. `./ai/model-resolution.js` is already imported by this module, so this adds no new browser
module surface.
*/
export {
  resolvePhaseThinkingLevel,
  resolveExecutionSettingsModel,
  resolvePlanningSettingsModel,
  resolveProjectDefaultModel,
  resolveTaskExecutionModel,
  resolveTaskMergerModel,
  resolveTaskPlanningModel,
  resolveTaskValidatorModel,
  resolveTitleSummarizerSettingsModel,
  resolveValidatorSettingsModel,
} from "./ai/model-resolution.js";
export type { ResolvedModelSelection, ModelThinkingPhase } from "./ai/model-resolution.js";
export { resolveResearchSettings } from "./research/research-settings.js";
export { resolveResearchFindingId } from "./research/research-types.js";
export type { ResolvedResearchSettings } from "./research/research-settings.js";

/*
FNXC:WorkflowLifecycleAutofix 2026-07-12-13:00:
The workflow editor recomputes lifecycle warnings client-side as the graph is
edited (so the banner clears without a save round-trip) and offers one-click
fixes that insert the canonical completion-summary node. Both helpers are
pure (types + string constants only), so they are safe to re-export through
this browser-safe alias entry.
*/
export { analyzeWorkflowLifecycle } from "./workflows/workflow-lifecycle-validation.js";
export type { WorkflowLifecycleWarning, WorkflowLifecycleWarningCode } from "./workflows/workflow-lifecycle-validation.js";
/*
FNXC:PostMergeEvidenceContract 2026-11-05-05:39 (RUFU-456):
The dashboard app aliases `@fusion/core` to this types.ts barrel (vite.config.ts), so the workflow editor's
post-merge evidence inspector and the Settings → Merge reporter row need these runtime + type exports here,
not just in index.ts: the vocabulary consts (rendered, never hand-copied), the parser the settings inputs
round-trip through, and the kind resolvers the shared status renderer consumes. Node/CLI-only exports of the
same module (derive/audit paths) deliberately stay out of this browser-safe surface.
*/
export { parseDeclaredPostMergeEvidence, POST_MERGE_EVIDENCE_PROVIDERS } from "./merge/post-merge-evidence-contract.js";
export type { DeclaredPostMergeEvidence, PostMergeEvidenceContract, PostMergeEvidenceProvider, PostMergeEvidenceReason, PostMergeEvidenceSource } from "./merge/post-merge-evidence-contract.js";
export { authoredPostMergeEvidenceKindOf, resolvePostMergeEvidenceKind, POST_MERGE_EVIDENCE_KINDS } from "./workflows/builtin-post-merge-group.js";
export type { PostMergeEvidenceKind } from "./workflows/builtin-post-merge-group.js";
export {
  completionSummaryNode,
  isCompletionSummaryNode,
  COMPLETION_SUMMARY_NODE_ID,
} from "./workflows/builtin-completion-summary-node.js";

/*
FNXC:TaskDisplaySorting 2026-08-03-22:53:
The dashboard's package-root core alias resolves to this browser-safe leaf. Re-export the canonical
sorter here so Board, Lane, and ListView share core policy without importing a Node-heavy core barrel.
The sorter and its transitive role/merge helpers are browser-safe.

FNXC:TaskQueueOrder 2026-09-17-12:07:
FN-509 moved the sorter to the queue-order module and deleted the per-column sort MODES with the
column "..." menu. Board, Lane and ListView now share one non-configurable order.
*/
export {
  sortTasksForDisplayColumn,
  sortTasksByQueueOrder,
  compareTasksByQueueOrder,
  compareTasksByIntakeDisplayOrder,
  compareTasksByCompleteArrival,
  compareTaskIdNumeric,
  resolveEffectiveQueueBoost,
  resolveTaskColumnEntryAt,
  resolveQueuePresence,
} from "./tasks/task-queue-order.js";
export type {
  DisplayColumnOrderOptions,
  TaskQueueBoost,
  TaskQueueSortable,
  QueuePresenceInput,
  QueuePresenceVerdict,
  QueueUnavailableReason,
} from "./tasks/task-queue-order.js";
/*
FNXC:BoardOrdering 2026-11-13-09:30:
RUFU-526's attention ladder ranks a lane's waiting queue by "needs attention" inside the display
order. It is re-exported in this browser leaf beside the sorter it feeds so a dashboard surface
cannot fork a second ladder; the classifier reads the already-loaded row and mutates nothing.
*/
export {
  ATTENTION_TIER_IDLE,
  resolveAttentionTier,
  sqlAttentionTier,
} from "./tasks/task-attention.js";
export type { AttentionTier, AttentionTask, ResolveAttentionTierOptions } from "./tasks/task-attention.js";

/*
FNXC:TaskFollowUp 2026-09-17-15:55:
FN-513's follow-up sub-type test and eligibility rule are ONE definition shared by the context menu,
the store mode, the HTTP route, and the planner. The module is pure (types + browser-safe column-role
predicates only), so it is safe in this browser leaf and the dashboard cannot fork the rule.
*/
export {
  FOLLOW_UP_METADATA_KEY,
  FOLLOW_UP_METADATA_VERSION,
  buildFollowUpSourceMetadata,
  evaluateFollowUpEligibility,
  isFollowUpEligible,
  isFollowUpTask,
} from "./tasks/task-follow-up.js";
export type {
  FollowUpColumnFlags,
  FollowUpEligibility,
  FollowUpEligibilityInput,
  FollowUpIneligibleReason,
  FollowUpProvenanceInput,
  FollowUpReviewResultInput,
  FollowUpSourceMarker,
} from "./tasks/task-follow-up.js";

/*
FNXC:MissionValidationRepair 2026-08-11-00:10:
The dashboard aliases `@fusion/core` to this browser-safe leaf, so expose the pure repair
eligibility rule here. Every visible repair control must consult the same policy as the store.
*/
export { featureValidationRepairEligibility, MISSION_BLOCKER_DESCRIPTOR_SCHEMA_VERSION } from "./missions/mission-types.js";
export type { MissionBlockerDescriptor } from "./missions/mission-types.js";
export { dedupeMissionBlockerDescriptors, isMissionBlockerDescriptor } from "./missions/mission-blockers.js";

export { CONFIG_CHANGED_BY_SYSTEM, CONFIG_CHANGED_BY_API_VERIFIED_TOKEN, CONFIG_CHANGED_BY_API_UNVERIFIED, CONFIG_CHANGED_BY_API_VERIFIED_NODE_KEY } from "./types/agents/agents.js";
export type { AgentActivityEventType, AgentActivityAttribution, AgentActivityIdProvenance, AgentActivityIdCandidate, AgentActivityAttributionClaim, AgentActivityMetadataValueSpec, AgentActivityEvent, AgentActivityEventInput, AgentActivityQuery } from "./types/agents/agents.js";

/* FNXC:AgentModelInheritance 2026-08-09-22:38: The dashboard aliases @fusion/core to this browser-safe leaf, so expose pure agent identity model resolution here rather than importing the Node-heavy barrel. */
export {
  getPrimaryWorkflowRole,
  resolvePermanentAgentEffectiveModel,
  resolvePermanentAgentEffectiveThinkingLevel,
} from "./ai/agent-effective-model.js";
export { AGENT_ACTIVITY_EVENT_TYPES, AGENT_ACTIVITY_ATTRIBUTIONS, AGENT_ACTIVITY_LANE_SENTINELS, AGENT_ACTIVITY_GENERATED_ID_PATTERNS, AGENT_ACTIVITY_HANDOFF_REASONS, AGENT_ACTIVITY_TOOL_NAMES, AGENT_ACTIVITY_WORKFLOW_STEP_IDS, AGENT_ACTIVITY_METADATA_SCHEMA, AGENT_ACTIVITY_METADATA_KEYS, isAgentActivityEventType } from "./types/agents/agents.js";

/*
FNXC:HeartbeatIdleBackoff 2026-10-31-23:54 (RUFU-268):
The dashboard aliases @fusion/core to this browser-safe leaf, and an agent's health pill must stretch its
Unresponsive threshold by exactly the idle-ladder step the engine is deferring that agent for. Two copies
of that arithmetic would let one surface call a laddered agent stale while the other stays quiet, so the
ladder lives once in `heartbeat-idle-backoff.ts` — a module with no imports at all, which is what keeps
this leaf's value graph Node-free (core-types-browser-leaf.test.ts walks it).
*/
export {
  HEARTBEAT_IDLE_BACKOFF_DEFAULT_CAP_MS,
  resolveHeartbeatIdleDeferralMs,
  resolveHeartbeatIdleDelayMs,
  resolveHeartbeatSilenceBudgetMs,
} from "./heartbeat-idle-backoff.js";

/* FNXC:MemoryMcp 2026-08-10-20:05: The dashboard aliases @fusion/core to this browser-safe leaf, so expose only the pure built-in descriptor and shared toggle policy here. */
export {
  applyBuiltInMcpToggle,
  FUSION_MEMORY_MCP_DESCRIPTION,
  FUSION_MEMORY_MCP_LABEL,
  FUSION_MEMORY_MCP_SERVER_NAME,
  FUSION_MEMORY_MCP_TOOL_IDS,
  isBuiltInMcpServerName,
} from "./config/mcp-builtin-descriptor.js";
