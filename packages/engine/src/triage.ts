/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fusionCore from "@fusion/core";
import { dependencyDomainRefusal, storeErrorResult } from "./tool-store-errors.js";
import type {
  TaskStore,
  Task,
  TaskDetail,
  TaskAttachment,
  Settings,
  Agent,
  WorkflowWorkItem,
  AgentPermissionPolicy,
  PermanentAgentGatingContext,
  WorkflowIr,
  TaskMoveLanes,
} from "@fusion/core";
import {
  DUPLICATE_OF_METADATA_KEY,
  hasConfiguredFallbackLane,
  PLAN_REVIEW_GROUP_ID,
  TaskDeletedError,
  /* FNXC:PlanningAdmissionStall 2026-09-25-18:20 (RUFU-273): the episode writers, shared with the
  reconciliation sweep so one rule decides what a sustained planning stall looks like on the row. */
  PLAN_ADMISSION_STALL_METADATA_KEY,
  /* FNXC:ConcurrencyAdmission 2026-10-11-00:37 (RUFU-382): the same refresh floor the episode uses now bounds
  the card's capacity mirror too, so one stalled card contributes one History row per floor rather than one per
  15 s poll — the card-side row is deduped by the store, not by an in-memory counter this lane could lose. */
  PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS,
  planAdmissionStallWrite,
  readPlanAdmissionStallEpisode,
  buildTriageMemoryInstructions,
  isUnplannedSeedPrompt,
  // FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527): the release door refuses a redirect-only
  // PROMPT.md with the SAME classifier hold-release and the badge use; never re-open-code it here.
  isDuplicateRedirectOnlyPrompt,
  // FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562): one spelling of the park reason, shared with the Retry allow-list that releases it.
  STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
  // FNXC:PlanningBoundaryHonesty 2026-11-24-23:50 (RUFU-792): the planning-lane boundary declaration is composed
  // in @fusion/core so the planner's promise and Plan Review's reading of the same marker cannot drift apart.
  formatPlanningWorkspaceBoundarySection,
  // FNXC:TaskFollowUp 2026-09-17-16:10: FN-513's shared sub-type test; never re-derived here.
  isFollowUpTask,
  // FNXC:DependencyProjection 2026-11-13-19:11 (RUFU-750): the one `## Dependencies` decision, shared with
  // the store parser so the finalizer and the parser cannot disagree about the same document.
  projectDependencyBindingsFromPromptText,
  isTaskAwaitingPlanning,
  isFastExecutionMode,
  getTaskDuplicateLineage,
  resolveExplicitDuplicateMarker,
  resolveAgentPrompt,
  buildPlanningDuplicatePolicyInstruction,
  builtinSeamPrompt,
  renderTriagePolicyPlaceholders,
  resolveEffectiveSettingsDetailed,
  resolveEffectivePlannerHeartbeatPatrolEnabled,
  resolveTaskPlanningPrompt,
  resolveTaskSeamPrompt,
  resolvePersistAgentThinkingLog,
  resolvePlanningFallbackModel,
  sortTasksByQueueOrder,
  resolveAgentMemoryInclusionMode,
  resolvePlanApprovalRequired,
  /* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408 per-card decision predicates. */
  isHumanPlanApprovalEnabled,
  resolveWorkflowIrForTask,
  resolveLifecycleColumns,
  prefetchWorkflowSelections,
  type WorkflowSelectionCache,
  type WorkflowSelectionReadTally,
  type WorkflowDefinitionReadTally,
  resolveWorkflowIrForTaskWithProvenance,
  createWorkflowResolutionPass,
  resolveProjectColumnsForRoles,
  isWorkflowAgentNodeForRole,
  workflowHasColumn,
  /* FNXC:PlanArtifactIntegrity 2026-11-13-01:05 (RUFU-693): both step-requirement predicates are
     consumed from @fusion/core, so triage and the plan-write tool cannot disagree about one plan. */
  promptDeclaresNoCommitsExpected,
  promptLacksRequiredImplementationSteps,
  computePlanApprovalFingerprint,
  extractIntentSignature,
  findNearDuplicates,
  isNearDuplicateCanonicalInactive,
  resolveNearDuplicateCanonicalFlags,
  detectImageMimeFromBytes,
  applyFrontendUxCriteria,
  applyOriginalDescription,
  applySpecCreatedHeader,
  /* FNXC:SpecShapeRepair 2026-12-16-17:44 (RUFU-752): the content-preserving duplicate-section repair shared by both repair seams. */
  collapseDuplicateSpecSections,
  /* FNXC:SpecShapeRepair 2026-12-16-19:30 (RUFU-752): the call-site re-proof of a granted repair consumes the parser's own verdict. */
  canonicalizePlan,
  utcDateOfStoreStamp,
  extractEffectiveWriteScopeFromPrompt,
  ApprovalRequestStore,
  AWAITING_APPROVAL_PAUSE_REASON,
  isEphemeralAgent,
  resolveEffectiveAgentPermissionPolicy,
  MAX_TASK_LIST_TEXT_CHARS,
  TASK_BOARD_READ_CAVEAT,
  /* FNXC:TaskListNarrowingHonesty 2026-12-15-01:10 (RUFU-1338): the shared narrowing helper the triage fn_task_list copy executes. */
  applyTaskListNarrowing,
  deriveFallbackTaskTitle,
  resolveTaskOutputLanguage,
  parsePlanningPlanMd,
  parseStepHeadings,
  /*
  FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536): planning finalization writes PROMPT.md with a
  raw writeFile, so the store's publication gate never sees it — triage runs the same report itself.
  */
  inspectPromptDocument,
  loadWorkspaceConfig,
  isUnavailablePlanLockError,
  /*
  FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752): Site B records the repaired arm's refusal marker
  with the hash of the REPAIRED bytes, computed the same way the funnel computes it (only prompt and
  bindings enter `sourceHash`), so the repeat guard below compares against the current bytes.
  */
  createCurrentPlanEvidence,
  specLockBindings,
  // FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the planner's own create refuses typed charset
  // findings; `storeErrorResult` would frame the planner's own text as a store outage.
  AgentTextCharsetError,
  /*
   * FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648): the admission screen reads the FENCE FIELD,
   * never `paused` - see `couldBeCandidate` for why the mirror is the thing that lied.
   */
  isOperatorClosureDisposition,
  /*
   * FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
   * The single strict operator-comment predicate. Every comment-author comparison in this file asks
   * this predicate instead of comparing against the literal "user", so a transport that stores a
   * different author string can never silently drop an operator instruction out of the planning prompt.
   */
  isOperatorCommentAuthor,
  type NearDuplicateCandidate,
} from "@fusion/core";


type TaskListClamp = (lines: string[], opts?: { maxChars?: number; hint?: string }) => string;
type TaskListFormatter = (
  lines: string[],
  /* FNXC:TaskListNarrowingHonesty 2026-12-15-01:20 (RUFU-1338): the search hint override reaches core's formatter through these opts. */
  opts?: { maxChars?: number; clamp?: TaskListClamp; hint?: string },
) => string;

/*
FNXC:TriageStuckKill 2026-11-11-01:05 (RUFU-562):
The minimum the draft readers need from a row to answer "is this artifact still an unplanned seed?":
`isUnplannedSeedPrompt` compares the file against BOTH seed shapes, which are built from the id, the title and
the description. Threading these three fields through the reader is what keeps the seed question answered by
ONE predicate — a call site that re-read the row itself would be a second opinion, which is exactly the shape
that parked 21 cards.
*/
type PlanningDraftSubject = Pick<Task, "id" | "description"> & { title?: string };

const TRIAGE_STUCK_RESUME_LOG_ACTION = "Triage stuck re-queue will resume existing planning draft";
const TRIAGE_STUCK_RESUME_FEEDBACK = "The previous triage session was killed by the stuck-task detector after writing a non-empty planning draft. Resume from the existing draft below: preserve useful structure and decisions, fill gaps, and continue toward review instead of restarting planning from scratch.";

/*
FNXC:WorkflowEvents 2026-08-01-07:21:
When a task:updated bridge omits lanes, planner membership is unknown and synchronous wake and
 evacuation handlers retain their historic builtin-board fallback. Keep those compatibility sets
separate from the PostgreSQL sync resolver, which would falsely claim default lanes for renamed
workflows; metadata is the only authoritative renamed-lane answer in this event tick.
*/
const LEGACY_PLANNER_WAKE_COLUMNS = new Set(["todo", "triage"]);
const LEGACY_PLANNER_COLUMNS = new Set([...LEGACY_PLANNER_WAKE_COLUMNS, "in-progress"]);

/*
FNXC:TriagePlanningState 2026-09-07-19:49:
FN-9273 stores planning retry evidence on Task.planningFailure because workflow customFields reject
planning.* identifiers on every workflow. That fail-fast rejection previously lost the retry hold.
*/
type PlanningSpecLockUnavailableFailure = NonNullable<NonNullable<Task["planningFailure"]>["specLockUnavailable"]>;

function getPlanningSpecLockUnavailableFailure(task: Task): PlanningSpecLockUnavailableFailure | null {
  const candidate = task.planningFailure?.specLockUnavailable;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const marker = candidate as Partial<PlanningSpecLockUnavailableFailure>;
  return typeof marker.sourceHash === "string" && typeof marker.reason === "string" && typeof marker.at === "string" && Array.isArray(marker.sections)
    && marker.sections.every((section) => typeof section === "string")
    ? { sourceHash: marker.sourceHash, reason: marker.reason, sections: marker.sections, at: marker.at, attempt: typeof marker.attempt === "number" ? marker.attempt : null }
    : null;
}

/*
FNXC:PlanningFenceRecovery 2026-10-02-01:20 (RUFU-288):
A third planning-infrastructure marker sits beside these two: `planningFailure.principalFence`, the
persisted proof that an attempt was refused by the workflow-principal fence rather than by the
planner. The spec-lock and lifecycle-lock getters above persist an unavailable `PROMPT.md` lock and a
broken lock transport; the fence class persisted nothing, so an exhausted fence park left no evidence
of which availability requirement refused and no selector for a later re-probe. Its shape,
validation, and park predicate live in `planning-handoff-recovery.ts` so triage, the wedge
classifier, and the self-healing sweep cannot drift apart on what a fence marker means.
*/

type PlanningLifecycleLockTransportFailure = NonNullable<NonNullable<Task["planningFailure"]>["lifecycleLockTransport"]>;

/*
FNXC:PlanningLifecycleLockContentionGrace 2026-12-16-21:20 (RUFU-1444):
The producer's PlanningLifecycleLockFailureReason closed set, spelled here so a reason the marker type
and the producer disagree on is never persisted. Membership is checked before the field is copied —
an unknown string stays absent rather than entering the marker.
*/
const PLANNING_LIFECYCLE_LOCK_TRANSPORT_REASONS: readonly PlanningLifecycleLockTransportFailure["reason"][] = [
  "contention",
  "transport-unavailable",
  "hold-exceeded",
  "teardown-unproven",
];

function getPlanningLifecycleLockTransportFailure(task: Task): PlanningLifecycleLockTransportFailure | null {
  const candidate = task.planningFailure?.lifecycleLockTransport;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const marker = candidate as Partial<PlanningLifecycleLockTransportFailure>;
  return typeof marker.message === "string" && typeof marker.at === "string"
    ? { message: marker.message, at: marker.at, attempt: typeof marker.attempt === "number" ? marker.attempt : null }
    : null;
}

/*
FNXC:PlanReviewReplan 2026-09-13-04:34 (TOMBSTONE — do not re-add):
`PLAN_REVIEW_GATE_REPLAN_CAP = 8` is DELETED. It belonged to the out-of-graph triage Plan Review gate
(`runPlanReviewBeforeExecution`, itself tombstoned in U10/R4), and it did not survive that deletion as
working code: nothing read it, and its companion counter `Task.planReviewReplanCount` was persisted,
serialized and reset but never incremented and never compared. A constant and a column that look like
a live safety ceiling while enforcing nothing are worse than no ceiling at all — they answer "is this
loop bounded?" with a confident yes.

The capability was NOT lost, only re-owned. U3 moved the cap-park into the graph, where
`requestPreMergeOptionalStepFix` enforces it against a per-step budget derived from the persisted
workflow-step results (`countPlanReviewRevisionAttempts`) rather than a task column. The lowest of an explicit budget, `planReviewReplanCap`, and the shared absolute review backstop is authoritative; `"unbounded"` cannot bypass it. Exhaustion calls `parkPlanReviewReplanCapExhausted`, which parks `awaiting-approval` with
`awaitingApprovalReason: "plan-review-replan-cap"` — the same reason string the dashboard badge,
detail banner and notifications already key on. That is the live owner; look there, not here.

Ratcheted by `packages/engine/src/__tests__/legacy-tombstones.test.ts`, which strips comments before
searching, so this note survives while the constant must not.

FNXC:PlanReviewReplanCap 2026-11-28-10:12 (RUFU-850 AC2): the companion column is now GONE, not merely
dead — migration 0099 drops `tasks.plan_review_replan_count` and the `Task` field with it, so the
half of this tombstone that had to be restated as "look at the graph instead" is no longer a lie a
reader could be fooled by. Its name is ratcheted in the same test.
*/

export function inlineTaskListFallback(
  lines: string[],
  opts: { maxChars?: number } = {},
): string {
  /*
  FNXC:TaskListOutput 2026-06-18-03:20:
  FN-6629 requires stale-runtime fallback formatting to mirror the shared host-safe task-list budget; otherwise missing @fusion/core formatter exports can re-emit imageified duplicate-check listings.
  */
  const maxChars = Math.max(1, Math.floor(opts.maxChars ?? MAX_TASK_LIST_TEXT_CHARS));
  try {
    const text = lines.join("\n");
    if (text.length <= maxChars) {
      return text;
    }
    return text.slice(0, Math.max(0, maxChars - 1)) + "…";
  } catch {
    return "";
  }
}

export function resolveTaskListFormatter(core: { formatTaskListText?: unknown }): TaskListFormatter {
  return typeof core.formatTaskListText === "function"
    ? (core.formatTaskListText as TaskListFormatter)
    : inlineTaskListFallback;
}

import type { ImageContent } from "@earendil-works/pi-ai";
import { Type, type Static } from "@earendil-works/pi-ai";
import type {
  ToolDefinition,
  AgentSession,
} from "@earendil-works/pi-coding-agent";
import { ModelFallbackExhaustedError, describeModel, formatModelMarkerDetails, promptWithFallback } from "./pi.js";
import { hasAdvancedPastPlanning, isTaskStillInPlanningStage, plannerLanesFromIr, resolvePlannerLanesForTaskAsync } from "./execution/replan-target.js";
import {
  classifyPersistedPlanHandoff,
  classifyWorkflowPrincipalFenceFailure,
  describeWorkflowPrincipalFenceRequirement,
  getPlanningPrincipalFenceFailure,
  isPlanningLifecycleLockTransportError,
  LEGACY_NULL_PLAN_HANDOFF_STALE_MS,
  PLANNING_FENCE_PARK_ERROR_PREFIX,
} from "./planning-handoff-recovery.js";
import {
  createResolvedAgentSession,
  extractRuntimeHint,
  resolveImplicitPlanningFallbackModel,
  resolvePlanningFallbackThinkingLevel,
  resolvePlanningSessionModel,
  resolvePlanningThinkingLevel,
} from "./agents/agent-session-helpers.js";
import { mergeEffectiveSettings } from "./project/effective-settings.js";
/* FNXC:PlanningAdmissionStall 2026-09-25-18:20 (RUFU-273): the shared planning-lane age rule, so the
throttle site and the reconciliation sweep cannot disagree about how old a waiting card is. */
import { planningAdmissionAgeMs } from "./planning-admission-stall.js";
import { detectDanglingTaskDocReferences, formatDanglingDiagnostic } from "./spec-validation/task-document-references.js";
// FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151): the same detector `fn_task_prompt_write` reports,
// imported from the module rather than the barrel so this planner file does not pull the fs-reading sibling.
import { detectUnparseablePlanPremises, formatPlanPremiseGrammarDiagnostic } from "./spec-validation/plan-premise-grammar.js";
import { buildSessionSkillContext } from "./cli-runtime/session-skill-context.js";
import {
  extractCommandBinaries,
  formatEnvironmentCapabilitiesSection,
  probeEnvironmentCapabilities,
  type EnvironmentCapabilityProbe,
} from "./environment/environment-capabilities.js";
import {
  PRIORITY_SPECIFY,
  computeTopLevelConcurrencyClaimedFromStore,
  countAgentHoldArms,
  formatAdmissionCapacityQueuedReason,
  dropPreHeldExecutorSlot,
  projectAdmissionCoordinator,
  registerPreHeldExecutorSlot,
  releasePreHeldAdmissionReservation,
  resolveAgentCapacityLimit,
  takePreHeldExecutorSlot,
  recoverIdleSemaphoreLeakCandidate,
  type AgentSemaphore,
  type CapacityEmptinessProof,
} from "./concurrency/concurrency.js";
/*
FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
The planning lane is the only caller that opts a project into the bounded newest-first partition, so the
resolver is imported here and nowhere else. See `concurrency/planning-recency-partition.ts` for why the
policy is applied at the coordinator seam and never inside FN-509's `compareTasksByQueueOrder`.
*/
import { resolvePlanningRecencyPolicy } from "./concurrency/planning-recency-partition.js";
import { openCapacityAdmissionPass } from "./concurrency/capacity-admission-snapshot.js";
import { createSingleFlightGuard, GuardSupersededError, type GuardHandle } from "./util/single-flight-guard.js";
import { listTasksAcrossColumns } from "./util/merged-column-read.js";
import { runGuardedPass } from "./util/pump-deadline.js";
/* FNXC:TaskFollowUp 2026-09-17-16:10: FN-513 — the bounded source-task context a follow-up's planning session receives. */
import {
  formatFollowUpContextUnavailableSection,
  formatFollowUpParentContextSection,
  loadFollowUpParentContext,
  type FollowUpContextStore,
} from "./triage-domain/follow-up-context.js";
import { AgentLogger } from "./agents/agent-logger.js";
import { attachAgentUsageTelemetry, emitAgentSessionStart } from "./agents/agent-usage-telemetry.js";
import { emitApprovalMail } from "./agents/approval-mail.js";
import { activeSessionRegistry } from "./agents/active-session-registry.js";
import { selectUserCommentsForAgentContext } from "./agents/agent-user-comments.js";
import { isPlanningResetHoldClearingUpdate, PlanningResetFence } from "./planning-reset-fence.js";
import { registerPlanningLivenessProbe, planningClaimIsLive, type PlanningClaimEvidence } from "./agents/planning-liveness.js";
import { isPlanningContinuationDispatchClaim, type TaskLivenessSignal } from "./agents/planning-execution-liveness.js";
import {
  resolveAgentInstructionParts,
  resolveAgentInstructionPartsWithRatings,
  buildPluginPromptSection,
} from "./agents/agent-instructions.js";
import { resolveSessionMemoryIdentity } from "./agents/session-memory-identity.js";
import { buildPromptLayers, collapsePromptLayers, buildRequestVolatileContext, appendRequestVolatileContext, type RequestVolatileInput, type SystemPromptLayers } from "./execution/prompt-layers.js";
import { createFallbackModelObserver } from "./auth/fallback-model-observer.js";
import { planLog, formatError } from "./logger.js";
import { isTaskRoutedToThisNode } from "./node-task-scope.js";
// FNXC:PlanArtifactPersistence 2026-07-26-03:55: worktree-stranded plans are copied back into the project
// .fusion folder and mirrored into the project DB before finalization reads the spec.
import { mirrorPlanToProjectDb, persistPlanArtifact, relativePromptPath } from "./plan-artifact-writeback.js";
import { resolveMcpServersForStore } from "./mcp/mcp-resolution.js";
import {
  isUsageLimitError,
  checkSessionError,
  type UsageLimitPauser,
} from "./errors/usage-limit-detector.js";
import { isOperatorActionableAgentError, isTransientError, isSilentTransientError } from "./errors/transient-error-detector.js";
import { withRateLimitRetry } from "./errors/rate-limit-retry.js";
import { computeRecoveryDecision, formatDelay, MAX_RECOVERY_RETRIES } from "./healing/recovery-policy.js";
/*
FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485):
The rejection-identity episode shared with the self-healing sweep that owns this park. One rule, one
identity function, one fingerprint normalization — the sweep re-derives "did the spec change?" from the
same bytes this lane refused, so the two lanes cannot disagree about when a park is stale.
*/
import {
  advanceDeterministicSpecRejectionEpisode,
  buildDeterministicSpecExhaustedError,
  deterministicSpecRejectionPatch,
  emitDeterministicSpecRejectionParkAudit,
  DETERMINISTIC_SPEC_PARK_HISTORY_WINDOW_MS,
  DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED,
} from "./healing/deterministic-spec-rejection.js";
/*
FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
The attempt that ended with the spec writer never reached, bounded. This is the charge point, and the
charge lives HERE rather than in the writer because the writer never runs: a body larger than one assistant
message's output budget is refused by the runtime, so `createTaskPromptWriteTool` has nothing to attribute.
Every lane that re-dispatches this card — todo discovery, `reconcileAbandonedPlanningSessions` (RUFU-470),
`reconcile-stranded-hold-continuation` (FN-8592), `reconcile-principal-held-planning` (FN-8923), the
owner sweeps for the two sibling parks, and the planner overseer's `tick` — arrives as a fresh
`specifyTask` pass through this verdict, which is why the count cannot live in any of them.
*/
import {
  classifyPlanArtifactChange,
} from "./healing/plan-artifact-change-evidence.js";
import {
  advancePromptWriteOutputBudgetEpisode,
  buildPromptWriteOutputBudgetError,
  detectPromptWriteOutputBudgetAttempt,
  emitPromptWriteOutputBudgetParkAudit,
  PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED,
  PROMPT_WRITE_OUTPUT_BUDGET_HISTORY_WINDOW_MS,
  PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
  promptWriteOutputBudgetPatch,
} from "./healing/prompt-write-output-budget.js";
/*
FNXC:SpecShapeRepair 2026-12-16-17:44 (RUFU-752):
the repair-episode ladder shared by Site A (finalization, this file) and Site B (the lock catch):
one fingerprint-keyed count, one cap, one park vocabulary. The episode is keyed on the PRE-repair
(defective) spec text so both seams count the same defect and a changed spec earns a fresh budget.
*/
import {
  advanceSpecShapeRepairEpisode,
  buildSpecShapeRepairExhaustedError,
  emitSpecShapeRepairAudit,
  isRepairEpisodeExhausted,
  readSpecShapeRepairEpisode,
  SPEC_SHAPE_REPAIR_CAP,
  specShapeRepairEpisodePatch,
} from "./healing/spec-shape-repair-episode.js";
import type { StuckTaskDetector } from "./healing/stuck-task-detector.js";
/*
*/
const STALE_PLANNING_STATUS_GRACE_MS = 20 * 60_000;
export const PLANNING_CONTINUATION_LEASE_MS = 10 * 60_000;

/*
FNXC:PlanPromptWriteRefusal 2026-10-14-10:04 (RUFU-651):
The unchanged-spec failure sentence is what an operator and every downstream test read, so it must
name the party that actually stopped the plan. With no recorded write refusal the sentence is exactly
what it always was — "Planner did not update the authoritative PROMPT.md" — because nothing proved
otherwise. Once the durable writer refused a write during this attempt, blaming the planner is a
misattribution: the card was blocked by its own spec-write guard (a reset fence, unparseable step
headings, a document that repeats a section outside the operator-request region, or a failed
read-back), which is the class of cause behind `STUCK_LOOP_EXHAUSTED` cards
that burned 6 planning attempts while running many sessions and leaving no artifact.
*/
export function describeUnwrittenPlanArtifact(
  attemptId: string,
  refusals: readonly PlanPromptWriteRefusalReason[] = [],
  /*
  FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
  Charged truncation attempts for this card, 0 when this shape was not the cause. The old sentence blamed
  the planner for "not updating PROMPT.md" on a card whose planner emitted the document perfectly and was
  refused by its own message budget — a misattribution RUFU-651 named for the writer-refusal case and which
  is worse here, because nobody could act on it: the planner cannot emit more tokens. A fixed token plus a
  count, never the runtime's sentence, which would make this error string vary with foreign text.
  */
  outputBudgetAttempts = 0,
): string {
  const base = `Planner did not update the authoritative PROMPT.md during attempt ${attemptId}`;
  if (outputBudgetAttempts > 0) {
    return `${base} — the spec writer was never reached because the response hit the author's output budget (promptWriteOutputBudget x${outputBudgetAttempts}); this is an oversized-document failure, not a planner that produced no plan`;
  }
  if (refusals.length === 0) return base;
  const tally = [...new Set(refusals)]
    .map((reason) => `${reason} x${refusals.filter((candidate) => candidate === reason).length}`)
    .join(", ");
  return `${base} — the durable spec writer REFUSED this attempt's write (${tally}); this is a write refusal, not a planner that produced no plan`;
}

/*
FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527):
A planner pass that changed nothing over a spec that is complete and deterministically valid on its
own merits is released through the ordinary handoff, and the operator reads this one sentence saying
so. It is a module-level constant rather than an inline literal because the release and its History
line must not drift: `triage-planner-noop-release.test.ts` asserts THIS symbol, so editing the copy
in a test can no longer hide a missing release notice on the card.

The wording deliberately names what was absent (a Plan Review revision request) and not a retry
number, for the same reason RUFU-251 gave for "turn" instead of "attempt N/": a marker that looks
like a consumed turn would be counted back out of the ledger as one.
*/
export const PLANNER_NOOP_RELEASE_NO_PROJECTION_LOG = "Complete specification found nothing to change — releasing the unchanged plan without a Plan Review revision request";

/*
FNXC:PlanningBudgetAttribution 2026-11-11-22:54 (RUFU-527):
An exhausted-counter message must say honestly what was exhausted. RUFU-519's card died on
"Planner did not update the authoritative PROMPT.md … exhausted its retry cadence" after its 10th
dispatch, and the sentence was misleading in two ways at once: the pass that wrote it consumed no new
unit of the cadence (the counter was already at its ceiling, so the arm only escalated), and the
ceiling that actually ended the card was the planning RESEED ceiling, not that cadence. The counter is
shared, so the sentence also cannot name who spent it: planner no-ops, lifecycle-lock transport
failures, workflow-principal fence refusals and generic planning failures all debit the same field.

This helper is the clarification the card gets beside that sentence. It returns null unless the
attribution is actually true — a pass that is escalating for a still-fresh counter has consumed its
own unit and must not be told otherwise — and it never rewrites the existing sentinel, so the
`describeUnwrittenPlanArtifact` base stays byte-identical and stays parseable for the tests and
recovery readers that key on it.
*/
export function describeExhaustedPlanningBudgetAttribution(
  task: Pick<Task, "recoveryRetryCount">,
  limits: { retryCadence: number; reseedCycleLimit: number; reseedCyclesGranted: number },
): string | null {
  const spent = task.recoveryRetryCount ?? 0;
  if (spent < limits.retryCadence) return null;
  return `Attribution of the exhausted retry count above: this pass consumed no new unit of it — the shared planning recovery counter was already at its ceiling of ${limits.retryCadence}. Planner no-ops, lifecycle-lock transport failures, workflow-principal fence refusals and generic planning failures all debit this one counter, so the sentence names the shape of the verdict, not who spent the budget. The bound that ends this card is the planning reseed ceiling: ${limits.reseedCyclesGranted} of ${limits.reseedCycleLimit} reseed cycles granted.`;
}

export interface PlanningDependencyInstructionTarget {
  repository: string;
  readiness: WorktreeDependencyReadiness;
}

/** Render only the exceptional dependency work that the planner must resolve before Plan Review. */
export function buildPlanningDependencyInstallationInstruction(
  targets: readonly PlanningDependencyInstructionTarget[],
): string {
  const blocking = targets.filter((target) =>
    target.readiness.readiness === "unresolved" || target.readiness.readiness === "unrecognized" || target.readiness.readiness === "config-blocked",
  );
  if (blocking.length === 0) return "";
  const lines = [
    "## Dependency installation",
    "",
    "This task already holds an execution checkout from prior work. Resolve unresolved installation items through `fn_install_worktree_dependencies`; configuration-blocked items require an operator configuration change and Retry. Fresh checkout-free planning defers dependency readiness to execution acquisition.",
  ];
  for (const target of blocking) {
    const { readiness } = target;
    if (readiness.readiness === "config-blocked" && readiness.deterministicStop) {
      const stop = readiness.deterministicStop;
      lines.push(`- \`${target.repository}\`: command \`${stop.command}\` is a proven-repeating configuration failure (${stop.failureCode}). The planner cannot fix it; correct \`worktreeInitCommand\` and use Retry after the environment or configuration changes.`);
    } else if (readiness.readiness === "unresolved") {
      for (const row of readiness.unresolvedRepos) {
        const entry = readiness.entries.find((candidate) => candidate.ecosystem === row.ecosystem);
        const outcome = entry?.outcome ?? "not yet installed";
        const reason = entry?.reason ?? entry?.rationale ?? outcome;
        lines.push(`- \`${target.repository}\`: ${row.manifests.join(", ") || row.ecosystem}; command \`${row.command}\`; ${outcome}: ${reason}.`);
        if (row.refusal === "configuration-required") lines.push("  Configure `worktreeInitCommand`, or call `fn_install_worktree_dependencies` with a command explicitly naming extras or groups. Re-running bare `uv sync --frozen` or recording `none` leaves this worktree unresolved.");
      }
    } else {
      lines.push(`- \`${target.repository}\`: Fusion has no built-in command for ${readiness.evidence.join(", ")}. Determine the package manager and run its install command through \`fn_install_worktree_dependencies\`, or use its \`none\` action with a reason if no install step is genuinely required.`);
    }
  }
  const configurationBlocked = blocking.some(({ readiness }) => readiness.unresolvedRepos.some((row) => row.refusal === "configuration-required" || row.refusal === "environment-incompatible"));
  lines.push("", configurationBlocked
    ? "Plan Review is held for project configuration and will not consume the replan budget. Configure `worktreeInitCommand` or record an engine-observed explicit resolution."
    : "Plan Review will return a REVISE beginning `Dependencies are not installed.` until these records are resolved.");
  return lines.join("\n");
}

async function resolvePlanningDependencyInstruction(input: {
  task: Task;
  rootDir: string;
  planningCwd: string;
  settings: Settings;
}): Promise<string> {
  /*
  FNXC:PlanningBoundary 2026-09-01-14:49:
  Planning runs against the dependency-installed main checkout without shell access. Dependency
  installation and readiness are execution-lane concerns handled by acquireTaskWorktree's init pass.
  */
  if (input.planningCwd === input.rootDir) return "";
  const workspace = await loadWorkspaceConfig(input.rootDir).catch(() => null);
  const targets: PlanningDependencyInstructionTarget[] = [];
  const inspect = (repository: string, worktreePath: string) => {
    if (!existsSync(worktreePath)) return;
    const plan = detectWorktreeDependencyPlan(worktreePath, input.settings);
    const evidence = detectUnrecognizedDependencyEvidence(worktreePath);
    targets.push({ repository, readiness: resolveWorktreeDependencyReadiness(worktreePath, plan, evidence) });
  };
  try {
    if (workspace?.repos.length) {
      for (const repository of workspace.repos) {
        const path = input.task.workspaceWorktrees?.[repository]?.worktreePath;
        if (path) inspect(repository, path);
      }
    } else if (input.planningCwd !== input.rootDir) {
      inspect("task worktree", input.planningCwd);
    }
  } catch {
    // A missing/unreadable probe is intentionally not dependency evidence. Plan Review will retain
    // its not-determined fallthrough rather than manufacture an unresolved worktree.
    return "";
  }
  return buildPlanningDependencyInstallationInstruction(targets);
}


import { execFile, type ExecFileOptions } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createAgentTask,
  TASK_TITLE_BLANK_CODE,
  createDelegateTaskTool,
  createTaskAssignTool,
  createListAgentsTool,
  createMemoryTools,
  createGoalRetrievalTools,
  createMissionTools,
  createIdeationTools,
  createResearchTools,
  createWebFetchTool,
  createTaskDocumentReadTool,
  createTaskDocumentWriteTool,
  createTaskPromptWriteTool,
  type PlanPromptWriteRefusalReason,
  createInstallWorktreeDependenciesTool,
  createWorkflowListTool,
  createWorkflowSelectTool,
  resolveTerminalColumnsForTasks,
  readBoardTaskRowsForAgent,
  taskListParams,
  taskListNarrowingRequested,
  renderNarrowedTaskListText,
  taskOwnershipCompactSuffix,
  taskOwnershipShowLine,
  readTaskOwnershipEnrichment,
} from "./agent-tools.js";
import {
  getResearchGuidanceForSurface,
  isResearchToolSurfaceEnabled,
} from "./execution/tool-availability.js";
/*
FNXC:PlatformHandoff 2026-12-10-17:30 (RUFU-227):
Shared wiring helper for the planner session's platform-defect branch. Import from the module,
not the barrel: one cached resolver per process, installed at the engine composition roots
(Step 4), and the triage planner reaches the core handoff service through it.
*/
import { runPlatformDefectHandoff } from "./util/platform-handoff-resolver.js";
import { runGhostBugPreflight, type ExecResult, type ProbeExec } from "./triage-domain/triage-preflight.js";
import { runConfiguredCommand } from "./executor/configured-command.js";
import {
  chargePlanReviewSessionFailureAttempt,
  emitPlanReviewSessionFailureBudgetAudit,
  isPlanReviewRevisionEpisode,
  resolvePlanReviewSessionFailureBudget,
} from "./executor/plan-review-session-failure-budget.js";
import {
  evaluatePlanningReseedCycle,
  planningReseedCycleExhaustedError,
  planningReseedCyclePatch,
  planningReseedCycleResetPatch,
  emitPlanningReseedCycleAudit,
  PLANNING_RESEED_CYCLE_LIMIT,
  readPlanningReseedCycleCount,
} from "./executor/planning-reseed-cycle-budget.js";
import { optionalStepRevisionLogOutcome } from "./executor/optional-step-revision.js";
import { parkPlanReviewReplanCapExhausted } from "./executor/park-plan-review-replan-cap.js";
import type { EngineRunContext } from "./util/run-audit.js";
import {
  clearPrincipalHoldBackoff,
  getActivePrincipalHoldCooldown,
  recordPrincipalHoldBackoff,
} from "./executor/execute-workflow-graph.js";
/*
FNXC:TriageStuckKill 2026-11-11-02:00 (RUFU-562):
The killed-card re-admission gate, imported as its own statement from the leaf module that owns it. Deliberately
NOT folded into the principal-hold import above: `execute-workflow-graph.ts` owns and re-exports the
principal-hold ladder, but it has never owned the stuck-kill cooldown, and importing these two names from there
resolves to `undefined` at runtime - `TypeError: isStuckRequeueCoolingDown is not a function` inside
`couldBeCandidate`, which runs on every triage poll for every board, so a wrong specifier there stops all
planning admission rather than just this branch. The cooldown lives in `./util/stuck-requeue-cooldown.ts` so
admission depends on a leaf instead of on the executor graph module.

Both ends are imported by name (no boolean wrapper) so the reader and the writer are each a visible reference -
the principal-hold ladder's history (a reader moved to a call site where its guard could never be true, leaving
the map written and never honored) is the cautionary tale for hiding one end behind a wrapper.
*/
import {
  isStuckRequeueCoolingDown,
  recordStuckRequeueCooldown,
} from "./util/stuck-requeue-cooldown.js";
import {
  detectUnrecognizedDependencyEvidence,
  detectWorktreeDependencyPlan,
  resolveWorktreeDependencyReadiness,
  type WorktreeDependencyReadiness,
} from "./worktree/worktree-dependency-install.js";
import { softDeleteAsGhostBug } from "./self-healing.js";
/*
FNXC:DuplicateKeepReplan 2026-12-18-16:40 (RUFU-709):
The pure marker-clear contract moved to @fusion/core (shared with the dashboard route); the
engine-dependent closure application moved to ./duplicate-closure.js. One contract, one home.
*/
import {
  TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION,
  duplicateMarkerPlannerColumns,
  buildInactiveDuplicateClearFeedback,
  buildKeepDuplicateClearFeedback,
  buildMarkerClearedReplanTaskPatch,
  buildMarkerExhaustedFailedTaskPatch,
  buildDuplicateReplanExhaustedError,
  isDuplicateClosedTask,
} from "@fusion/core";
import {
  applyLiveCanonicalDuplicateClosure,
  logDuplicateClosureRefusal,
} from "./duplicate-closure.js";
import { createRunAuditor, generateSyntheticRunId } from "./util/run-audit.js";
import { emitBoundedRunAudit } from "./util/emit-bounded-run-audit.js";
import { diagnosticSignature, logDiagnosticOnce } from "./util/durable-diagnostic-log.js";
import { resolveAndEmitGoalContext } from "./goals/goal-injection-diagnostics.js";
import { accumulateSessionTokenUsage } from "./execution/session-token-usage.js";
import { readPlanPremiseRejectionEpisode } from "./execution/plan-premise-ladder.js";
import { DEFAULT_PLANNING_TIMEOUT_MS, finalizePlanningSegment, startPlanningSegment } from "@fusion/core";
import { collectPlanReviewFeedbackHistory, isPlanReviewRevisionLog } from "./plan-review-feedback-history.js";
import type { AgentActionGateContext } from "./agents/agent-action-gate.js";
import { buildAgentGatedActionSummary } from "./agents/permanent-agent-gating.js";
import { routeWorkflowPrincipal } from "./agents/workflow-agent-router.js";
import { WorkflowAgentCapacity } from "./agents/workflow-agent-capacity.js";


export interface TriageProcessorOptions {
  pollIntervalMs?: number;
  semaphore?: AgentSemaphore;
  /**
   * FNXC:ProviderRateLimitIsolation 2026-07-21-18:00:
   * Parks only tasks routed through the provider whose API limit was detected.
   */
  usageLimitPauser?: UsageLimitPauser;
  /** Stuck task detector — monitors triage sessions for stagnation and triggers recovery. */
  stuckTaskDetector?: StuckTaskDetector;
  onSpecifyStart?: (task: Task) => void;
  /*
  FNXC:PlanningHandoffOutcome 2026-07-28-10:05 (U7 / R4, R5 — workflow-owned lifecycle):
  The reaction is told WHAT FINALIZE DID, not merely that specification stopped.
  It fired unconditionally before, so a card parked at the manual plan-approval
  gate — or one whose release move was refused — was announced as specified, and
  the subscriber logged "Specified X -> todo" and armed a Plan Review run for a
  card that had not moved.

  The event still fires on every outcome. Dropping it for a non-release would also
  drop the subscriber's activity/idle signal, and a reaction that silently does not
  happen is harder to reason about than one that happens with an accurate payload.
  R5's division of labour: the seam announces, the SUBSCRIBER decides what a given
  outcome licenses.
  */
  onSpecifyComplete?: (task: Task, report: PlanningHandoffReport) => void;
  onSpecifyError?: (task: Task, error: Error) => void;
  /**
   * Advisory execution-lane nudge after an admitted planning promise returns its slot.
   *
   * FNXC:EventDrivenDispatch 2026-09-18-00:40:
   * FN-519 — the finished card's id is carried because the subscriber's real job is to release
   * THAT card's `planner-live` continuation deferral: the Plan Review row is legitimately seeded
   * while the planner still owns the task, so the drain defers it by
   * PLANNER_LIVE_CONTINUATION_DEFER_MS (15 s) and a bare wake cannot help — the row is no longer
   * due. The id is optional so an existing zero-argument subscriber keeps compiling.
   */
  onPlanningSlotReleased?: (taskId?: string) => void;
  onAgentText?: (taskId: string, delta: string) => void;
  /** AgentStore for resolving per-agent custom instructions. */
  agentStore?: import("@fusion/core").AgentStore;
  /*
  FNXC:StructuralMail 2026-08-09-09:57:
  The triage approval gate receives this store solely to deliver its mailbox item. It remains optional so
  existing callers and tests stay compatible; without it, approval mail is a no-op rather than a failure.
  */
  messageStore?: import("@fusion/core").MessageStore;
  /** Plugin runner for runtime selection. When provided, enables plugin runtime lookup. */
  pluginRunner?: import("./plugins/plugin-runner.js").PluginRunner;
  /*
  FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
  Resolves THIS engine's planning-session cap from its own registry row (ladder: node parameter ->
  project setting -> shipped default, implemented by `resolveNodePlanningCap` in @fusion/core and
  supplied by the runtime that owns the central registry handle). Only a resolution with
  source "node" switches the poll gate to the per-engine numerator; every other answer keeps the
  RUFU-1440 project-wide path byte-identical. Absent option = the runtime cannot answer = same
  fallback. The resolver must never throw into the poll: poll() catches and treats a rejection as
  "no node answer".
  */
  resolveNodePlanningCap?: () => Promise<import("@fusion/core").NodePlanningCapResolution | undefined>;
  /*
  FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
  this engine's own central.nodes registry id, stamped onto `plannedNodeId` when this processor
  publishes a `status:"planning"` claim. Getter, not a value: the id is resolved in
  InProcessRuntime.start() after the async registry read. Absent/undefined = no attribution —
  a card claimed without an identity keeps no planning record rather than a guessed one.
  */
  getOwnNodeId?: () => string | undefined;
}


/**
 * Processes tasks in the triage column by running an AI agent to generate
 * a full PROMPT.md specification.
 *
 * **Dynamic poll interval:** On every `poll()` call the processor reads
 * `pollIntervalMs` from the persisted store settings (`store.getSettings()`).
 * If the value has changed since the last cycle the `setInterval` timer is
 * transparently restarted, so dashboard setting changes take effect without
 * an engine restart.
 */
/**
 * FNXC:PlanningHandoffOutcome 2026-07-28-09:20 (U7 / R4 — workflow-owned lifecycle):
 * What a finalize pass actually did with the card. Three states, because "did it
 * work?" is not a yes/no question here and collapsing it to one is what produced
 * the bugs this type exists to remove:
 *
 *   released — the card crossed into the hold column, or was already resting there
 *              (plan-in-place). It is the graph's now. This is the ONLY state that
 *              means "a specification handoff happened".
 *   parked   — finalize reached a deliberate disposition that is terminal for now:
 *              awaiting manual plan approval, a duplicate decision, an operator
 *              pause, a deleted duplicate. A human or a later event owns the card;
 *              an automated retry would fight that decision.
 *   withheld — finalize could not complete the handoff. The card still holds a
 *              finished spec in the planner column and nothing is waiting on a
 *              human, so the CALLER'S retry budget is the correct owner.
 *
 * The distinction that matters: `parked` and `withheld` both mean "not released",
 * but only `withheld` should be retried. Treating them alike either strands a card
 * that needed a retry or overwrites an operator's park with `needs-replan`.
 */
export type PlanningHandoffOutcome = "released" | "parked" | "withheld";

/** Mutable report threaded through finalize's many exits. See the rationale on
 *  `finalizeApprovedTask` for why this is a report object and not a return value. */
export interface PlanningHandoffReport {
  outcome: PlanningHandoffOutcome;
  /*
  FNXC:PlanningHandoffAtomicity 2026-08-13-03:49:
  The durable work item this planning session ran under. The runtime's
  specification-complete reaction passes it to the Plan Review seeder so the
  successor install can atomically retire this exact predecessor row instead of
  bailing on it: triage announces completion BEFORE its finally block transitions
  the row to succeeded, so without this id the seeder saw its own caller as an
  "active continuation" and silently stranded the card for self-healing to repair.
  */
  planningWorkItemId?: string;
}



/*
FNXC:WorkflowLifecycleColumns 2026-07-29-08:40 (U11 conversion — triage planner lanes):
The PLANNER LANES for a task: the columns where specification happens, resolved
from its own workflow.

Triage's eight column decisions are all one of two questions — "is this card in a
planner lane?" (hold or intake) and "where does a finished plan get released to?"
(hold) — and both were answered with literals. Under a renamed workflow every one
silently stops matching; after U11 deletes `todo` from the builtins, they stop
matching everywhere.

SYNCHRONOUS on purpose: several call sites are inside event listeners and pure
filter predicates, and introducing an `await` there would reorder handlers
relative to a synchronous emitter (see the scheduler conversion, where exactly
that broke five pre-existing tests).

Fail-soft to the legacy pair so an unresolvable or column-less workflow behaves
exactly as before.

NOTE FOR U11: once `triage` carries the capacity hold, `hold` and `intake` resolve
to the SAME column. Every `hold || intake` check below then collapses to one
column, and the release move becomes a no-op the guard already skips — which is
the intended end state, not a degenerate case.

MOVED to `replan-target.ts` (2026-07-30) so the executor's stranded-completed recovery and
planning-evacuation branches resolve the SAME lanes rather than growing a second copy. The
note above is kept here because this is where the eight decisions it describes live.
*/
/*
FNXC:WorkflowLifecycleColumns 2026-07-29-19:10 (U11 — STALL 3):
The pre-implementation column ids that shipped as the builtin lifecycle vocabulary,
and therefore the only ids a lineage change can leave a card stranded on. Used to
scope the undeclared-column rescue in `discoverReadyPlanningTasks`; deliberately not
derived from the IR, since the point is to recognise a column the CURRENT workflow
no longer has.
*/
const LEGACY_PLANNER_COLUMN_IDS: ReadonlySet<string> = new Set(["triage", "todo"]);

/*
FNXC:WorkflowResolvedColumns 2026-07-31-23:59 DELIBERATE-LITERAL: the migration arm, and only it.

A pre-U11 row can rest in `triage` on a board whose workflow no longer declares that column. The
condition is literally "this row sits in a column its workflow does not have", so there is no trait
to resolve and no IR that can answer it — the resolved half is `!declaresTriage`, which is what makes
this the ORPHAN case rather than a blanket acceptance of the name.

Same shape and same justification as `recoverApprovedTask`'s marked arm; retires with the U11
migration window, when no row can rest in `triage`. Hoisted into a declaration because the census
reads markers from leading comments — an inline one attaches to the wrong node and is ignored.
*/
function isOrphanedLegacyTriageRow(column: string, declaresTriage: boolean): boolean {
  return column === "triage" && !declaresTriage;
}

/**
 * The planner's serialized system prompt, composed from config-time inputs only.
 *
 * FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267): hoisted out of the planning method so the byte-identity
 * contract is testable against the production seam rather than a copy of the call. The signature is the
 * guarantee: it accepts the role head, the planner's own instructions, plugin contributions and settings,
 * and has no parameter for the per-card identity / duplicate-policy / dependency blocks or the live goal
 * rows that used to sit here — those ride the planning request via `buildRequestVolatileContext`. Two
 * consecutive planning requests therefore share a byte-identical system prompt and the provider prefix
 * cache covers the role head plus the planner instructions again.
 */
export function buildTriagePromptLayers(input: {
  basePrompt: string;
  settings: Settings;
  plannerInstructions: string;
  pluginContributions?: string;
}): SystemPromptLayers {
  return buildPromptLayers({
    basePrompt: input.basePrompt,
    operatorLanguageDirective: fusionCore.buildOperatorLanguageDirective(input.settings),
    agentInstructions: [
      input.plannerInstructions,
      isResearchToolSurfaceEnabled(input.settings)
        ? getResearchGuidanceForSurface("triage")
        : "",
    ].filter((section) => section?.trim()).join("\n\n"),
    pluginContributions: input.pluginContributions,
  });
}

/** Collapsed form of {@link buildTriagePromptLayers} for runtimes without structured caching. */
export function buildTriageSystemPrompt(input: Parameters<typeof buildTriagePromptLayers>[0]): string {
  return collapsePromptLayers(buildTriagePromptLayers(input));
}

/**
 * Config-time planner instructions plus the runtime-mutable halves that must NOT join them.
 *
 * FNXC:PromptByteStability 2026-09-24-06:40 (RUFU-267 code-review remediation):
 * The planner lane used to call the collapsed `resolveAgentInstructionsWithRatings` /
 * `resolveAgentInstructions` helpers, so the agent's live memory bodies and its store-read rating summary
 * landed inside `plannerInstructions` — and therefore inside the serialized planning system prompt — which
 * diverged on every dispatch for any planner that ever wrote a memory note. This seam resolves the parts
 * form once, hands back only the operator-config bytes as `plannerInstructions`, and keeps the memory and
 * rating halves as a request-tail payload.
 */
export interface TriagePlannerInstructions {
  plannerInstructions: string;
  instructionVolatile: RequestVolatileInput;
}

/** Resolve one planner agent's instructions into the head-safe / tail-required split. */
export async function resolveTriagePlannerInstructions(input: {
  agent: Agent;
  rootDir: string;
  settings: Settings;
  /** Ratings are fetched only for an explicitly assigned planner (matches the pre-split lane). */
  includeRatings?: boolean;
  agentStore?: import("@fusion/core").AgentStore;
}): Promise<TriagePlannerInstructions> {
  const memoryMode = resolveAgentMemoryInclusionMode({ agent: input.agent, globalSettings: input.settings }).mode;
  const parts = input.includeRatings
    ? await resolveAgentInstructionPartsWithRatings(input.agent, input.rootDir, input.agentStore, memoryMode)
    : await resolveAgentInstructionParts(input.agent, input.rootDir, undefined, memoryMode);
  return {
    plannerInstructions: parts.configTime,
    instructionVolatile: { memorySection: parts.memorySection, performanceFeedback: parts.performanceFeedback },
  };
}

/**
 * The planning dispatch's head and tail, composed by ONE production call.
 *
 * FNXC:PromptByteStability 2026-09-24-06:40 (RUFU-267 code-review remediation):
 * Splitting a planner's instructions into a stable head and a volatile tail is only durable while the
 * volatile halves have exactly one destination. Composing both halves here means a caller cannot adopt the
 * head split and silently drop the memory / rating / goal / policy bytes, and the byte-identity acceptance
 * test drives this seam instead of re-typing the call site (the previous test passed a literal
 * `plannerInstructions` string, so it stayed green over the planner memory leak this remediation fixes).
 */
export function buildTriagePromptContext(input: {
  basePrompt: string;
  settings: Settings;
  plannerInstructions: string;
  instructionVolatile?: RequestVolatileInput;
  pluginContributions?: string;
  goalContext?: string;
  identitySection?: string;
  policySections?: string;
}): { layers: SystemPromptLayers; systemPrompt: string; requestVolatileContext: string } {
  const layers = buildTriagePromptLayers({
    basePrompt: input.basePrompt,
    settings: input.settings,
    plannerInstructions: input.plannerInstructions,
    pluginContributions: input.pluginContributions,
  });
  return {
    layers,
    systemPrompt: collapsePromptLayers(layers),
    requestVolatileContext: buildRequestVolatileContext({
      memorySection: input.instructionVolatile?.memorySection,
      performanceFeedback: input.instructionVolatile?.performanceFeedback,
      goalContext: input.goalContext,
      identitySection: input.identitySection,
      policySections: input.policySections,
    }),
  };
}

export type GhostBugExecFile = (file: string, args: string[], options: ExecFileOptions) => Promise<{ stdout: string; stderr: string }>;

/**
 * FNXC:GhostBugPreflight 2026-09-17-00:00:
 * `promisify(exec)`'s command-STRING form silently required every cited construct to survive shell
 * interpolation (quoting, `||`, globbing) and could not report an exit code, so probe results were a
 * "did stdout come back non-empty" guess. This adapter runs `execFile` with `shell: false`, so plan
 * text reaches `git` only as argv data, and surfaces the real exit code for classifyProbe to use.
 */
export function createGhostBugProbeExec(
  runExecFile: GhostBugExecFile = async (file, args, options) => {
    const result = await promisify(execFile)(file, args, options);
    return { stdout: String(result.stdout), stderr: String(result.stderr) };
  },
): ProbeExec {
  return async (argv, options): Promise<ExecResult> => {
    try {
      const result = await runExecFile(argv[0]!, argv.slice(1), {
        cwd: options?.cwd,
        timeout: options?.timeoutMs,
        maxBuffer: 1024 * 1024,
        shell: false,
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    } catch (error) {
      const result = error as { code?: unknown; stdout?: unknown; stderr?: unknown };
      return {
        stdout: typeof result.stdout === "string" ? result.stdout : "",
        stderr: typeof result.stderr === "string" ? result.stderr : "",
        ...(typeof result.code === "number" ? { exitCode: result.code } : {}),
      };
    }
  };
}

/**
 * FNXC:AbandonedPlanningClaim 2026-11-06-03:02 (RUFU-470):
 * The verdict vocabulary of {@link TriageProcessor.releaseAbandonedPlanningClaim}.
 *
 * `retained-live` carries a reason because the two refusal classes are different facts for the
 * operator and for the caller's audit row: `abort-unproven` means a planner turn could not be
 * cancelled (a possibly-streaming session, so the card stays pinned exactly as it was), while
 * `finalize-in-flight` means a Plan Review / finalize handoff owns the card and this seam has no
 * authority over it at all. Collapsing them would make a permanent structural refusal
 * indistinguishable from a transient one.
 */
export type AbandonedPlanningRetentionReason =
  | "liveness-signal"
  | "finalize-in-flight"
  | "abort-unproven";

export type AbandonedPlanningClaimRelease =
  | { verdict: "released"; terminatedSessionCount: number }
  | { verdict: "retained-live"; reason: AbandonedPlanningRetentionReason }
  | { verdict: "not-claimed" };

/**
 * FNXC:AbandonedPlanningClaim 2026-11-06-03:02 (RUFU-470):
 * Await `abort()` with a wall-clock bound and report which of three things happened.
 *
 * The bound is the whole point: `AgentSession.abort()` is documented as "abort current operation
 * and wait for agent to become idle", so a turn blocked inside a hung await can keep that await
 * forever and `abort()` never settles. Without a bound, an awaiting caller inherits the hang —
 * which is exactly the RUFU-467 shape this seam exists to reclaim. `timed-out` is therefore an
 * answer, not a hang, and the caller treats it as "termination unproven".
 *
 * The returned promise never rejects: the inner completion catches, so a late rejection from an
 * `abort()` that settles after the bound cannot surface as an unhandled rejection.
 */
async function settleAbortWithinBound(
  abort: () => unknown,
  boundMs: number,
): Promise<"settled" | "rejected" | "timed-out"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), boundMs);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
  const completion = (async (): Promise<"settled" | "rejected"> => {
    try {
      await abort();
      return "settled";
    } catch {
      return "rejected";
    }
  })();
  try {
    return await Promise.race([completion, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
 * The triage lane's `fn_task_show` text, extracted to module scope as a pure function.
 *
 * The planner could not read which gates a card had already passed, so duplicate and dependency judgements
 * were made from a card's prose alone - and gate/merge facts reached this lane second-hand from another
 * agent's message, which is how a guess becomes a written-on-card fact (measured twice on RUFU-326). The
 * canonical bounded gate/merge evidence block is therefore rendered BEFORE the PROMPT.md body: on a card
 * whose spec runs to tens of kilobytes, anything placed after the prompt is the first thing a budgeted
 * read loses, which is the same defect in a new place.
 *
 * Exported and pure so the projection contract is testable without a planner session, and so this surface
 * cannot drift from the four other `fn_task_show` renderings - all five print the same
 * `@fusion/core` renderer's string verbatim.
 *
 * FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): the Owner line is an OPTIONAL argument rendered
 * beside Column. It is computed by the SAME core formatter the other four surfaces use, and the registration
 * supplies it from a single-card enrichment read; the pure function stays pure so its projection contract
 * remains testable without a store.
 */
export function formatTriageTaskShowText(
  task: Task,
  commentIds?: readonly string[],
  ownershipLine?: string,
): string {
  const parts = [
    `ID: ${task.id}`,
    `Column: ${task.column}`,
    ownershipLine ? ownershipLine : null,
    fusionCore.renderTaskGateEvidenceSection(task),
    `Description: ${task.description}`,
    task.dependencies.length
      ? `Dependencies: ${task.dependencies.join(", ")}`
      : null,
    "",
    "PROMPT.md:",
    task.prompt || "(not yet specified)",
    fusionCore.renderTaskCommentSection(task, commentIds) || null,
  ].filter(Boolean);
  return parts.join("\n");
}

export class TriageProcessor {
  private running = false;
  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  `polling` / `pollingSince` were a bare boolean and a clock with no generation, so any caller could
  clear a pass it did not author, and the only automatic release was the watchdog firing past
  POLL_WATCHDOG_MS — 113 force-opens in one production day, which is the fuse working, not the defect.
  The marker is now a SingleFlightGuard: a pass carries the generation it claimed, `release()` is
  ignored by any handle other than the live one, and a pass older than its DEADLINE is force-opened
  DETERMINISTICALLY — the claimer revokes the wedged pass's write authority and proceeds — while the
  watchdog sentence stays as the fuse for a pass that is old but still marking progress.

  The two reads the class used to make of `this.polling` became `pollInFlight`; nothing outside the
  owning pass can now put the marker up or take it down.
  */
  private readonly pollGuard = createSingleFlightGuard();

  /** Whether a poll pass currently owns the guard — the read-only half of the old `polling` flag. */
  private get pollInFlight(): boolean {
    return this.pollGuard.state.active;
  }
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  /** The interval (ms) of the currently active `setInterval` timer. */
  private activePollMs: number | null = null;
  /*
  FNXC:CodingIdeasWorkflow 2026-07-25-11:20:
  Event-wake state for requestImmediatePoll(). Planning discovery is timer-driven, so pressing
  Start on an Ideas card (which only writes a column change) used to wait out the remainder of the
  poll interval — up to pollIntervalMs, 15s by default — before anything even looked at the card.
  `nudgeDuringPoll` remembers a nudge that arrived while a poll was already in flight, since that
  poll may have snapshotted the task list before the move landed and would otherwise drop the wake
  entirely.

  FNXC:EventDrivenDispatch 2026-09-18-00:40:
  FN-519 — the burst coalescer is now a PENDING FLAG drained in a microtask, not a 150 ms time
  window. Coalescing only needs "at most one pass is pending", which a flag expresses exactly; the
  former `setTimeout(..., NUDGE_DEBOUNCE_MS)` additionally charged every single-card Start the full
  window, and that added wait is the latency operators actually see ("la carte reste en queue").
  The N-moves-to-one-pass property is preserved: every wake published before the microtask runs
  collapses into the same pending pass. `nudgeGeneration` fences a queued microtask against
  stop()/start(), so a wake published before shutdown can never open a pass afterwards.
  */
  private nudgePending = false;
  private nudgeGeneration = 0;
  private nudgeDuringPoll = false;
  private processing = new Set<string>();
  /** Synchronous ownership fence shared with advanced-triage self-healing. */
  private advancedRecoveryReservations = new Set<string>();
  /** Prevent a selected planner from reappearing before specifyTask claims it. */
  private readonly coordinatorAdmittedTaskIds = new Set<string>();
  /** One visible planning-bypass record per Fast card prevents discovery-poll log spam. */
  private readonly fastLanePlanningSkipLogged = new Set<string>();
  /** Durable planning provider keeps this lane visible to execute/merge polls. */
  private unregisterAdmissionProvider: (() => void) | null = null;
  /** Timestamps when tasks entered the `processing` set, for staleness detection. */
  private processingSince = new Map<string, number>();
  /** Monotonic provenance token for attempt-local planner fallback observation. */
  private planningAttemptSequence = 0;
  private wasGlobalPaused = false;
  private wasEnginePaused = false;
  private idleSemaphoreLeakCandidateSince: number | null = null;
  /**
   * FNXC:ConcurrencyAdmission 2026-07-26-09:30:
   * Signature of the last emitted `task:plan-admission-throttled` event, so a steady stall records
   * one row instead of one per poll. `null` means "not currently throttled" — the next throttle,
   * even with identical numbers, is a NEW stall and is emitted again.
   *
   * FNXC:ConcurrencyAdmission 2026-10-11-01:13 (RUFU-382):
   * The signature records a PROVEN emission, not a started one: it is assigned only after the
   * central run-audit row and EVERY named eligible card's mirrored History line are landed, so a
   * stalled write leaves it unset and the next poll re-announces. Silencing a stall the card never
   * received is what made the public board's 45 central rows unexplainable from any card.
   */
  private lastPlanThrottleSignature: string | null = null;
  /** Active agent sessions per task, used to terminate on pause. */
  private activeSessions = new Map<string, { dispose: () => void }>();
  private readonly resetFence = new PlanningResetFence();
  /** Captured attempt generations let a delayed finalizer reject a reset-fenced planner. */
  private readonly activePlanningGenerations = new Map<string, number>();
  private unregisterPlanningLiveness?: () => void;
  private unregisterResetDisposer?: () => void;
  /**
   * Reviewer subagent sessions per task. The spec reviewer (`reviewer.ts`)
   * creates its own AgentSession that isn't part of `activeSessions`, so
   * without this map it survives a global pause and continues producing
   * verdicts. Mirrors `TaskExecutor.activeSubagentSessions`.
   */
  private activeSubagentSessions = new Map<string, Set<AgentSession>>();
  /**
   * FNXC:TriageStuckKill 2026-07-18-21:05:
   * Tasks currently inside `finalizeApprovedTask` (PROMPT hygiene → Plan Review →
   * column handoff). The main planning session is often already untracked/disposed by
   * the time Plan Review runs, so without this set a stuck-kill + stale-processing
   * eviction can drop the card from `processing` and let a concurrent second planner
   * claim `status:"planning"` while the first finalize still moves triage→todo — the
   * move does not clear planning statuses, so the scheduler then holds the card as
   * unplanned until the second planner finishes (FN-1312: 6m+ idle after Plan Review
   * APPROVE). Finalizing tasks stay in getProcessingTaskIds and are not rediscovered.
   */
  private finalizing = new Set<string>();
  /*
  FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
  `finalizing` is the one planning claim that owns NO runtime handle — a Plan Review handoff is a queue of
  column writes, not a session — so before this stamp existed nothing whatsoever bounded how long the
  entry could own a card. `processing` already carries its own clock (`processingSince`) and
  `activeSubagentSessions` carries real handles; this map makes the third arm obey the same rule: the
  claim must state when it was taken so `planningClaimIsLive` can decide when it stopped being believed.
  Written and cleared with `finalizing` at the two helpers below, exactly like the `processing` pair.
  */
  private finalizingSince = new Map<string, number>();
  /*
  FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
  THE CONTRADICTION THIS MAP CLOSES. The planning-claim producer (`getPlanningTaskIds`) used to union
  three arms, and only two of them carried a timestamp: `processing` (stamped `processingSince`) and
  `finalizing` (stamped `finalizingSince`), while the per-card Plan Review subagent arm named a card
  from RAW membership alone. The capacity read answered "live planner" for that arm forever, while the
  claim-age reader (`getPlanningClaimStartedAt`, then `processingSince` only) answered NOTHING for the
  same cards, so `reconcileAbandonedPlanningSessions` refused every one as `triage-owned-unpinned`.
  Measured consequence (2026-11-29, project proj_9326d74a133b421a): `task:plan-admission-throttled`
  with `claimed == maxConcurrent` and `holderReasons.planning-live-probe` naming cards whose only claim
  was a retained subagent handle whose owning turn was gone — 27 slots of a 27-slot cap, the oldest
  claim 24 days old, and the queue head never dispatched. The owner of the cleanup refused the very
  cards it existed for, because it could not measure an age for them.

  THE RULE: every arm that can make the producer name a card stamps its acquisition here, and the stamp
  is cleared exactly where the arm entry is cleared (`unregisterSubagentSession` when the set empties,
  `disposeSubagentsForTask` when the entry is removed). A claim that cannot be aged may not be named.
  This map is the subagent arm's clock; it is the THIRD of the three arm clocks and is read by
  `planningClaimEvidence` (liveness) and `getPlanningClaimStartedAt` (claim age) — the same two
  consumers the other two arm clocks feed, so no consumer can disagree about which claim a card holds.

  WHAT THIS MAP IS NOT: not a heartbeat. A lease renewal is never liveness evidence (a renewal timer
  is process-scoped and outlives the turn it renews for), and the planner-lane agent-log silence clock
  (RUFU-470's 40-minute floor) stays a SEPARATE measurement that the reclaim sweep reads from the log,
  never merged into this stamp.
  */
  private subagentClaimSince = new Map<string, number>();
  /** Tasks aborted due to globalPause (to avoid reporting as errors). */
  private pauseAborted = new Set<string>();
  /** Tasks killed by the stuck task detector (to avoid reporting as errors). */
  private stuckAborted = new Set<string>();
  private taskDeletedHandler?: (task: Task) => void;
  private taskPausedHandler?: (task: Task) => void;
  /** FNXC:CodingIdeasWorkflow 2026-07-25-11:20: store-event wake for planning-eligible columns. */
  private taskColumnWakeHandler?: (task: Task, meta?: { lanes?: TaskMoveLanes }) => void;
  /** FNXC:PlanningEvacuation 2026-07-25-23:00: stops planning when a card leaves the planner lanes. */
  private taskEvacuatedFromPlanningHandler?: (task: Task, meta?: { lanes?: TaskMoveLanes }) => void;
  private _approvalRequestStore?: ApprovalRequestStore;
  /** Workflow planning uses its own durable budget, never heartbeat concurrency. */
  private readonly workflowAgentCapacity: WorkflowAgentCapacity;

  /**
   * @param store — Task store instance (also used to listen for `settings:updated` events)
   * @param rootDir — Project root directory
   * @param options — Processor configuration
   *
   * Listens for `settings:updated` events: when `globalPause` transitions from
   * `false` to `true`, all active triage specification sessions are immediately
   * terminated. When `enginePaused` transitions, only new work dispatch is
   * affected — running sessions continue to completion.
   */
  private get approvalRequestStore(): ApprovalRequestStore {
    if (!this._approvalRequestStore) {
      const layer = this.store.getAsyncLayer();
      if (!layer) throw new Error("Triage TaskStore is missing its PostgreSQL AsyncDataLayer");
      this._approvalRequestStore = new ApprovalRequestStore(null, { asyncLayer: layer });
    }
    return this._approvalRequestStore;
  }

  /*
  FNXC:TriageMissionGating 2026-07-30-10:25:
  Mission hierarchy mutations are available during triage, but must use the same
  policy and approval contexts as executor and heartbeat sessions. A planner is
  not a policy bypass: every non-read Mission tool remains action-gated and
  permanent-agent gated under the effective assigned-agent or project policy.
  */
  private buildActionGateContext(
    taskId: string,
    runId: string,
    agent: Agent | null,
    projectDefaultPolicy?: { rules?: Partial<AgentPermissionPolicy["rules"]>; toolRules?: AgentPermissionPolicy["toolRules"] },
    workflowAuthority?: { workItemId: string; nodeInstanceId: string; principalAgentId: string; kind: "task-assignee" | "review-node-override"; isLive: () => boolean | Promise<boolean> },
  ): AgentActionGateContext {
    const actorId = agent?.id ?? `triage-${taskId}`;
    const actorName = agent?.name ?? `Triage planner ${taskId}`;
    const permissionPolicy = resolveEffectiveAgentPermissionPolicy(agent?.permissionPolicy, projectDefaultPolicy);
    return {
      agentId: actorId,
      agentName: actorName,
      isEphemeral: !agent || isEphemeralAgent(agent),
      taskId,
      runId,
      permissionPolicy,
      ...(workflowAuthority ? { workflowAuthority: {
        projectId: this.options.agentStore?.workflowProjectId ?? this.rootDir,
        taskId,
        runId,
        workItemId: workflowAuthority.workItemId,
        nodeInstanceId: workflowAuthority.nodeInstanceId,
        principalAgentId: workflowAuthority.principalAgentId,
        kind: workflowAuthority.kind,
        isLive: workflowAuthority.isLive,
      } } : {}),
      createApprovalRequest: async (decision, args) => await this.approvalRequestStore.create({
        requester: { actorId, actorType: "agent", actorName },
        taskId,
        runId,
        targetAction: {
          category: decision.category === "exempt" ? "command_execution" : decision.category,
          action: decision.operation,
          summary: decision.summary,
          resourceType: decision.resourceType,
          resourceId: decision.resourceId ?? "",
          context: { ...decision.metadata, approvalDedupeKey: decision.approvalDedupeKey, toolName: decision.toolName, toolArgs: args },
        },
      }),
      findApprovalByDedupeKey: async (dedupeKey) => {
        const latest = await this.approvalRequestStore.findLatestByDedupeKey({ requesterActorId: actorId, taskId, dedupeKey });
        return latest ? { id: latest.id, status: latest.status } : null;
      },
      pauseForApproval: async ({ approvalRequestId, decision }) => {
        await this.store.pauseTask(taskId, true, { runId, agentId: actorId, source: "triage" }, { pausedByAgentId: actorId, pausedReason: AWAITING_APPROVAL_PAUSE_REASON });
        await this.store.logEntry(taskId, `Approval required for ${decision.toolName}. Request ${approvalRequestId} created; task and agent paused awaiting decision.`);
        if (agent && this.options.agentStore) {
          await this.options.agentStore.updateAgentState(agent.id, "paused");
          await this.options.agentStore.updateAgent(agent.id, { pauseReason: "awaiting-approval" });
        }
        /*
        FNXC:StructuralMail 2026-08-09-09:57:
        FN-8870 deliberately left triage out of its approval-mail coverage. The shared helper owns
        `approval-mail:<approvalRequestId>` idempotency and fail-soft behavior; do not recreate either here.
        Without a message store it is a silent no-op, preserving the approval-pause path.
        */
        void emitApprovalMail({ messageStore: this.options.messageStore, approvalRequestId, toolName: decision.toolName, taskId, agentId: agent?.id ?? actorId, agentName: agent?.name ?? actorName });
        queueMicrotask(() => this.activeSessions.get(taskId)?.dispose());
      },
      markApprovalCompleted: async (approvalRequestId) => {
        await this.approvalRequestStore.markCompleted(approvalRequestId, { actor: { actorId, actorType: "agent", actorName }, note: "Tool executed after approval" });
      },
    };
  }

  private buildPermanentAgentGatingContext(
    taskId: string,
    runId: string,
    agent: Agent | null,
    projectDefaultPolicy?: { rules?: Partial<AgentPermissionPolicy["rules"]>; toolRules?: AgentPermissionPolicy["toolRules"] },
  ): PermanentAgentGatingContext {
    const actorId = agent?.id ?? `triage-${taskId}`;
    const actorName = agent?.name ?? `Triage planner ${taskId}`;
    return {
      permissionPolicy: resolveEffectiveAgentPermissionPolicy(agent?.permissionPolicy, projectDefaultPolicy),
      requester: { actorId, actorType: "agent", actorName },
      taskId,
      runId,
      createApprovalRequest: async ({ category, toolName, args, approvalDedupeKey }) => await this.approvalRequestStore.create({
        requester: { actorId, actorType: "agent", actorName },
        taskId,
        runId,
        targetAction: {
          category,
          action: toolName,
          summary: buildAgentGatedActionSummary(toolName, args),
          resourceType: "tool",
          resourceId: toolName,
          context: { toolName, toolArgs: args, source: "agent-gating", ...(approvalDedupeKey ? { approvalDedupeKey } : {}) },
        },
      }),
      findPendingApprovalRequest: async (dedupeKey) => {
        const pending = await this.approvalRequestStore.list({ status: "pending", requesterActorId: actorId, taskId, limit: 100 });
        return pending.find((request) => request.targetAction.context?.approvalDedupeKey === dedupeKey) ?? null;
      },
      /*
      FNXC:OutsideWorkflowClosure 2026-12-02-01:24:
      Status-aware read so a decided request stays visible to the permanent gate. Reading only `pending` made
      an approved row invisible and the next gated call minted a duplicate approval for a decision already on
      record — operator requirement (verbatim, 2026-12-02, direct chat): "ty ho posles ako fusion email na
      approve ale uz si ho neprecitas".
      */
      findApprovalRequestByDedupeKey: async (dedupeKey) => await this.approvalRequestStore.findLatestByDedupeKey({ requesterActorId: actorId, taskId, dedupeKey }),
      markApprovalCompleted: async (approvalRequestId) => {
        await this.approvalRequestStore.markCompleted(approvalRequestId, { actor: { actorId, actorType: "agent", actorName }, note: "Tool executed after approval" });
      },
    };
  }

  /**
   * FNXC:TaskReset 2026-08-22-18:15:
   * Worktree-artifact recovery and duplicate-marker recovery are planner publications, not raw
   * filesystem cleanup. Reset holds this non-reentrant lifecycle lock while clearing its output,
   * so each write rechecks the captured generation inside the authoritative serialized mutation;
   * a pre-lock check alone can queue behind Reset and republish discarded planning output.
   */
  private async persistResetFencedPlanningArtifact(
    task: Task,
    planningGeneration: number,
    content: string,
    mirrorPlan: boolean,
    /** Authorize a shrink only for a proven deliberate replacement; the writeback/mirror arms pass false. */
    allowShrink = false,
  ): Promise<boolean> {
    let persisted = false;
    await this.store.withPlanningLifecycleLock(task.id, async () => {
      if (this.resetFence.isStale(task.id, planningGeneration)) return;
      const updated = await this.store.withTaskLock(task.id, () => this.store.updateTaskUnlocked(task.id, { prompt: content, promptShrinkAuthorized: allowShrink }));
      if (this.store.isBackendMode()) {
        await this.store.reconcileSpecDriftWhilePlanningLocked(updated).catch((error: unknown) => {
          planLog.warn(`[spec-lock] deferred drift reconciliation for ${updated.id}: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
      if (mirrorPlan) {
        await mirrorPlanToProjectDb(this.store, task.id, content, {
          author: "triage",
          logger: { log: (message: string) => planLog.log(message), warn: (message: string) => planLog.warn(message) },
        });
      }
      persisted = true;
    }, { holderLabel: "planning" });
    return persisted;
  }

  constructor(
    private store: TaskStore,
    private rootDir: string,
    private options: TriageProcessorOptions = {},
  ) {
    this.workflowAgentCapacity = new WorkflowAgentCapacity(this.options.agentStore);
    this.unregisterPlanningLiveness = registerPlanningLivenessProbe((taskId) => this.getPlanningTaskIds().has(taskId));
    this.unregisterResetDisposer = fusionCore.registerTaskResetDisposer(this.store, async (task) => {
      /*
      FNXC:TaskReset 2026-08-22-04:32:
      The route already holds the non-reentrant planning lock, so this disposer is synchronous/lock-free: waiting for finalize would deadlock reset against the planner being cancelled.
      */
      this.resetFence.cancelPlanning(task.id);
      this.abortAndDisposePlanningSessionForTask(task.id, "task reset");
      for (const path of activeSessionRegistry.pathsForTask(task.id)) {
        const record = activeSessionRegistry.lookupByPath(path);
        if (record?.ownerKey === `planning:${task.id}`) activeSessionRegistry.unregisterPath(path);
      }
    });
    this.unregisterAdmissionProvider = projectAdmissionCoordinator.registerProvider(`specify:${this.rootDir}`, {
      projectId: this.rootDir,
      refresh: async () => {
        const settings = await this.store.getSettings();
        // poll() supplies its own fresh candidates to the same admission pass;
        // do not duplicate them through this durable provider or a provider
        // handoff can bypass the poll's bounded refinement scheduling.
        if (!this.running || this.pollInFlight || settings.globalPause || settings.enginePaused) return [];
        const now = Date.now();
        // FNXC:ConcurrencyAdmission 2026-08-07-10:30:
        // FN-8453/#2359 requires coordinator refresh to use the identical
        // discovery predicate as poll(). A seed is ready before specifyTask
        // stamps status:"planning"; exposing only that durable status lets newer
        // execute/merge work overtake an older planner.
        /*
        FNXC:ListTasksDeriveOptOut 2026-09-08-23:08 (RUFU-201 — admission-provider refresh):
        A whole-board read whose only job is to find plannable cards, yet every tick paid nine
        UI-only derivations per row. `derive: false` is provably safe here: the entire consumer
        chain reads only id, column, status, paused, userPaused, nextRecoveryAt, createdAt, worktree,
        steps, firstExecutionAt, executionStartedAt, columnMovedAt, executionMode, title, description,
        sourceType, assignedAgentId, nodeId/effectiveNodeId and dependencies. Lifecycle lanes are NOT
        taken off the row — `discoverReadyPlanningTasks` resolves them itself per candidate via
        `resolveWorkflowIrForTask`, and `specifyTask` re-reads the full row before plan work.
        */
        /* FNXC:TaskLogProjections 2026-10-10-20:15 (RUFU-615): the enumerated chain above stops at
           `dependencies` and never reads `log`, and `specifyTask` re-reads the full row before it does
           plan work — so the planning-admission poll can drop the heaviest column outright. */
        const tasks = await this.discoverReadyPlanningTasks(
          await this.store.listTasks({ slim: true, includeArchived: false, derive: false, excludeLog: true }),
          now,
        );
        return tasks.filter((task) => !this.coordinatorAdmittedTaskIds.has(task.id)).map((task) => ({
          taskId: task.id, projectId: this.rootDir, lane: "planning", consumesWorktree: false, createdAt: task.createdAt,
          // FNXC:TaskQueueOrder 2026-09-17-12:07: Boost scope travels with the candidate.
          column: task.column, ...(task.columnMovedAt ? { columnMovedAt: task.columnMovedAt } : {}), ...(task.queueBoost ? { queueBoost: task.queueBoost } : {}),
          reserve: () => registerPreHeldExecutorSlot(task.id, this.options.semaphore !== undefined),
          start: async () => {
            this.coordinatorAdmittedTaskIds.add(task.id);
            this.startAdmittedPlanning(task);
          },
        }));
      },
    });
    // When globalPause transitions from false → true, terminate all active triage sessions.
    store.on("settings:updated", ({ settings, previous }) => {
      if (settings.globalPause && !previous.globalPause) {
        this.abortAndDisposeActiveSessions("global pause");
      }
    });

    /**
     * Immediate unpause resume: when `globalPause` transitions from `true`
     * to `false`, trigger a triage poll right away instead of waiting for
     * the next poll interval (up to 15 s). Only reacts to true→false
     * transitions — no-ops on false→false and true→true.
     *
     * The re-entrance guard (`pollGuard`, read as `pollInFlight`) inside `poll()` safely drops
     * the call if a poll-based pass is already in flight.
     */
    store.on("settings:updated", ({ settings, previous }) => {
      /*
      FNXC:EventDrivenDispatch 2026-09-18-00:40:
      FN-519 — route the resume through the coalescing pump instead of calling `poll()` directly.
      A direct call is DROPPED by `poll()`'s re-entrance guard when a pass is already in flight,
      and only `requestImmediatePoll()` records `nudgeDuringPoll`, so an unpause landing mid-pass
      previously had no effect until the next tick (up to pollIntervalMs).
      */
      if (previous.globalPause && !settings.globalPause && this.running) {
        this.requestImmediatePoll();
      }
    });

    /**
     * Immediate engine-unpause resume: when `enginePaused` transitions from
     * `true` to `false`, trigger a triage poll right away instead of
     * waiting for the next poll interval. Same pattern as the globalPause
     * unpause handler above.
     */
    store.on("settings:updated", ({ settings, previous }) => {
      // FNXC:EventDrivenDispatch 2026-09-18-00:40: same lossless pump as the globalPause resume above.
      if (previous.enginePaused && !settings.enginePaused && this.running) {
        this.requestImmediatePoll();
      }
    });

    this.taskDeletedHandler = (task: Task) => {
      if (this.activeSubagentSessions.has(task.id)) {
        this.disposeSubagentsForTask(task.id, "task soft-deleted");
      }
      if (this.activeSessions.has(task.id)) {
        const session = this.activeSessions.get(task.id)!;
        planLog.log(`task soft-deleted — terminating triage session for ${task.id}`);
        this.pauseAborted.add(task.id);
        this.options.stuckTaskDetector?.untrackTask(task.id);
        const sessionWithAbort = session as {
          abort?: () => Promise<void>;
          dispose: () => void;
        };
        if (typeof sessionWithAbort.abort === "function") {
          void sessionWithAbort.abort().catch((err) => {
            planLog.warn(`Failed to abort triage session for ${task.id}: ${err}`);
          });
        }
        /*
        FNXC:TokenAnalytics 2026-06-27-14:52:
        Task delete may dispose the live triage session before agentWork reaches its finally; fire a fail-soft delta snapshot now, with the finally call serving as a zero-delta backstop when it unwinds.
        */
        this.recordTriageSessionTokenUsageSoon(task.id, session as AgentSession, { agentId: task.assignedAgentId ?? "triage" });
        session.dispose();
        this.activeSessions.delete(task.id);
      }
    };

    this.taskPausedHandler = (task: Task) => {
      if (!task?.id || (task.paused !== true && task.userPaused !== true)) {
        return;
      }
      if (this.activeSubagentSessions.has(task.id)) {
        this.disposeSubagentsForTask(task.id, "task paused");
      }
      if (this.activeSessions.has(task.id)) {
        const session = this.activeSessions.get(task.id)!;
        planLog.log(`task paused — terminating triage session for ${task.id}`);
        this.pauseAborted.add(task.id);
        this.options.stuckTaskDetector?.untrackTask(task.id);
        const sessionWithAbort = session as {
          abort?: () => Promise<void>;
          dispose: () => void;
        };
        if (typeof sessionWithAbort.abort === "function") {
          void sessionWithAbort.abort().catch((err) => {
            planLog.warn(`Failed to abort triage session for ${task.id}: ${err}`);
          });
        }
        /*
        FNXC:TokenAnalytics 2026-06-27-14:52:
        Task pause can force resource disposal before the normal triage finally runs; record the current model token delta immediately and rely on delta baselines to avoid double-counting.
        */
        this.recordTriageSessionTokenUsageSoon(task.id, session as AgentSession, { agentId: task.assignedAgentId ?? "triage" });
        session.dispose();
        this.activeSessions.delete(task.id);
      }
    };

    /*
    FNXC:CodingIdeasWorkflow 2026-07-25-11:20:
    Wake planning discovery the moment a task lands in a planning-eligible column, instead of
    waiting out the poll timer. Symptom: pressing Start on a Coding (Ideas) card appeared to do
    nothing for up to pollIntervalMs (15s default) — the Start affordance performs a bare column
    move (TaskCard.handleStartClick -> onMoveTask) with no dispatch call, so the engine did not
    learn about the card until its next tick.

    Surface enumeration — the wake is bound to the STORE EVENT, not to the Start button, so every
    move surface is covered by construction: board drag, card context menu, task detail, List view,
    the CLI, agent tools, and POST /tasks/:id/move all funnel through store.moveTask, which emits
    task:updated. Both move sources (user and engine) and both intake shapes (Ideas -> Todo
    promotion and a plain triage-column create) go through the same emit.

    The handler is deliberately dumb: it filters on column only and delegates every real decision
    to the poll, so it cannot bypass a pause, dependency, seed-prompt, or concurrency gate.
    */
    this.taskColumnWakeHandler = (task: Task, meta?: { lanes?: TaskMoveLanes }) => {
      if (!task?.id) return;
      // Reset or graph-replan publication emits a durable clearing shape after its held lock commits, so a fresh planner is not delayed by the conservative reset TTL.
      if (isPlanningResetHoldClearingUpdate(task)) this.resetFence.clearHold(task.id);
      const isPlannerWakeColumn = meta?.lanes
        ? task.column === meta.lanes.hold || task.column === meta.lanes.intake
        : LEGACY_PLANNER_WAKE_COLUMNS.has(task.column);
      if (!isPlannerWakeColumn) return;
      if (task.paused === true || task.userPaused === true) return;
      // Already being planned (or mid-plan) — the running poll/session owns it.
      if (this.processing.has(task.id) || this.hasLivePlanningWork(task.id)) return;
      this.requestImmediatePoll();
    };

    /*
    FNXC:PlanningEvacuation 2026-07-25-23:00:
    Moving a card OUT of the planner lanes while it is being planned (the reported case: dragging a
    todo card back to Ideas) must stop the planning session immediately — the operator has withdrawn
    the card, and an agent that keeps streaming tokens and writing a spec for it is doing work nobody
    asked for. It must also stop LOOKING planned: the "planning" status badge is what the card shows,
    so the abort path clears it (`pauseAborted` + the existing restore-status unwind) and the card
    reads as a plain idea again.

    This reuses the pause/delete abort machinery verbatim — same abort(), same token-usage snapshot,
    same `pauseAborted` unwind that clears status without reporting an error — so evacuation cannot
    drift from the two paths that already work.

    Moving the card BACK to todo/triage needs no new code: `taskColumnWakeHandler` above wakes the
    poll on that move, and with the planning status cleared the card is an ordinary planning
    candidate again, so planning restarts.

    Columns are matched positively (todo/triage) rather than naming "ideas", so evacuation to ANY
    non-planner column stops the session. `in-progress` is excluded from the abort because a card
    that legitimately advances into execution is not an evacuation — its session is already
    unwinding on its own.
    */
    this.taskEvacuatedFromPlanningHandler = (task: Task, meta?: { lanes?: TaskMoveLanes }) => {
      if (!task?.id) return;
      /*
      Only an explicit, known destination column is evidence of evacuation. `task:updated` also
      carries PARTIAL payloads (a pause flag flip, a steering comment) with no `column` field at all,
      and treating an absent column as "not a planner lane" would abort a healthy planning session on
      an unrelated update.
      */
      if (typeof task.column !== "string") return;
      /*
      FNXC:WorkflowEvents 2026-08-01-06:57:
      `task:updated` now carries a cache-warmed lane answer for this synchronous evacuation guard.
      Metadata can be absent at cache misses and runtime bridges, so that case remains unknown and
      intentionally preserves the legacy planner-column fallback rather than consulting PostgreSQL's
      default-only sync workflow resolver.
      */
      const disposeLanes = meta?.lanes;
      if (disposeLanes
        ? task.column === disposeLanes.hold || task.column === disposeLanes.intake || task.column === disposeLanes.wip
        : LEGACY_PLANNER_COLUMNS.has(task.column)) return;
      if (this.activeSubagentSessions.has(task.id)) {
        this.disposeSubagentsForTask(task.id, `task moved to ${task.column}`);
      }
      const session = this.activeSessions.get(task.id);
      if (!session) return;
      planLog.log(`task moved out of planning to '${task.column}' — terminating triage session for ${task.id}`);
      this.pauseAborted.add(task.id);
      this.options.stuckTaskDetector?.untrackTask(task.id);
      const sessionWithAbort = session as { abort?: () => Promise<void>; dispose: () => void };
      if (typeof sessionWithAbort.abort === "function") {
        void sessionWithAbort.abort().catch((err) => {
          planLog.warn(`Failed to abort triage session for ${task.id}: ${err}`);
        });
      }
      this.recordTriageSessionTokenUsageSoon(task.id, session as AgentSession, { agentId: task.assignedAgentId ?? "triage" });
      session.dispose();
      this.activeSessions.delete(task.id);
      /*
      The `pauseAborted` unwind restores status only while the row is still in the planning stage; an
      evacuated card is not, so clear the badge directly here. Fail-soft: a status write must never
      break the abort.
      */
      if (task.status === "planning") {
        void Promise.resolve(this.store.updateTask(task.id, { status: null })).catch((err: unknown) => {
          planLog.warn(`${task.id}: failed to clear planning status after evacuation: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    if (this.taskDeletedHandler && typeof this.store.on === "function") {
      this.store.on("task:deleted", this.taskDeletedHandler);
    }
    if (this.taskPausedHandler && typeof this.store.on === "function") {
      this.store.on("task:updated", this.taskPausedHandler);
    }
    if (this.taskColumnWakeHandler && typeof this.store.on === "function") {
      this.store.on("task:updated", this.taskColumnWakeHandler);
      this.store.on("task:created", this.taskColumnWakeHandler);
    }
    if (this.taskEvacuatedFromPlanningHandler && typeof this.store.on === "function") {
      // `task:updated` is the single event every move surface emits (see the wake handler's
      // surface enumeration); `task:moved` carries a different payload shape and is not needed.
      this.store.on("task:updated", this.taskEvacuatedFromPlanningHandler);
    }

    // Clear stale "planning" statuses left by a prior crash/restart.
    // No triage agent is actually running at startup, so any task still
    // marked as "planning" is a leftover from a previous engine lifecycle.
    // Without this, stale statuses consume concurrency slots and block
    // new triage work indefinitely.
    this.clearStaleSpecifyingStatuses().catch((err) => {
      planLog.error("Failed to clear stale planning statuses:", err);
    });

    const interval = this.options.pollIntervalMs ?? 10_000;
    this.activePollMs = interval;
    this.pollInterval = setInterval(() => this.poll(), interval);
    this.poll();
    planLog.log("Processor started");
  }

  /*
  FNXC:TriageStalePlanning 2026-07-26-17:20:
  PERIODIC counterpart to `clearStaleSpecifyingStatuses`, which runs at STARTUP ONLY.
  Observed strand (FN-8596): a plan-review REVISE routed to `plan-replan`, triage claimed the card
  with `status:"planning"` and ran the revision session, the session wrote the revised PROMPT.md and
  then died WITHOUT finalizing. The card was left in `triage` with `status:"planning"`, a live
  worktree, and no workflow continuation. Nothing re-dispatched it: triage rediscovery skips cards
  already marked `planning` (they look claimed), and the only sweep that clears that status ran at
  startup — so the card sat stranded until an operator restarted the engine. The leaked-slot reaper
  then reclaimed its concurrency slot, which made the card look idle without making it runnable.

  Clearing the status is the whole repair: the card is back in triage with a real spec, so ordinary
  rediscovery re-picks it on the next poll. This does NOT move, pause, or fail the card.

  Two guards keep it from racing a healthy planner:
    - `this.processing` excludes sessions this process owns.
    - a staleness floor excludes cards touched recently, which covers planners owned by ANOTHER
      node/process that this process's `processing` set cannot see.
  User-paused cards are never touched (an operator park is authoritative).
  */
  private async sweepStalePlanningStatuses(allTasks: Task[], now: number): Promise<void> {
    try {
      /*
      FNXC:WorkflowResolvedColumns 2026-07-31-23:59 (SYNC -> ASYNC, same unblock as recoverApprovedTask):
      The lane test resolved through `resolvePlannerLanes`, which answers with the DEFAULT board under
      PostgreSQL — so on a renamed board no card matched and this sweep never cleared a stale
      `planning` status, which is the FN-8596 strand it exists to clear.

      `Array.filter` cannot await, so the predicate is an explicit loop; the sweep is already `async`
      and its next statement awaits per-row updates, so nothing relied on synchronous completion.

      CHEAP TESTS FIRST, deliberately: only rows already known to be `planning`, unprocessed, unpaused
      and past the staleness floor reach a resolution, so the awaits scale with the stale set rather
      than the board. A shared IR cache collapses repeats across the rows that do qualify.

      The legacy `triage` case is handled the same way as `recoverApprovedTask`: a stored pre-U11 row
      sits in a column its workflow does not declare, and `resolveTaskLifecycleColumns` answering
      honestly is safe now that the orphan case is explicit rather than resting on a resolver failing.
      */
      const stale: Task[] = [];
      /*
      FNXC:WorkflowResolutionReadAmplification 2026-11-29-22:10 (RUFU-588):
      THE SAME HALF-THREADED CACHE, TWICE PER CARD. The cheap tests above still left this line reading a
      `task_workflow_selection` SELECT twice per qualifying row — once for the lanes and once for the
      triage-column check — because `staleIrCache` bounds DEFINITION reads only and there was no selection
      cache to give. The prescreen is now its own loop and the resolution one batched pass, so the awaits
      scale with the stale set ONCE instead of twice per row.
      */
      const prescreened: Task[] = [];
      for (const t of allTasks) {
        if (t.status !== "planning") continue;
        if (this.processing.has(t.id)) continue;
        if (t.userPaused === true || t.paused === true) continue;
        const touchedAt = Date.parse(t.updatedAt ?? t.columnMovedAt ?? "");
        if (!Number.isFinite(touchedAt)) continue;
        if (now - touchedAt < STALE_PLANNING_STATUS_GRACE_MS) continue;
        prescreened.push(t);
      }
      const resolutionPass = await createWorkflowResolutionPass(
        this.store,
        prescreened.map((task) => task.id),
      );
      for (const t of prescreened) {
        const resolvedIr = await resolutionPass.irFor(t.id);
        const lanes = plannerLanesFromIr(resolvedIr);
        /*
        `irFor` answers `undefined` only when the resolution itself FAILED — the resolver otherwise degrades to
        the project default, which is what HEAD handed this check. Declaring nothing is the honest answer in
        that case: `isOrphanedLegacyTriageRow` then reads the stored column as not-declared-by-a-graph-I-cannot
        -read and the card is left alone, instead of the whole sweep aborting on an unthrown error.
        */
        const declaresTriage = resolvedIr ? workflowHasColumn(resolvedIr, "triage") : false;
        const inPlannerLane = t.column === lanes.intake
          || t.column === lanes.hold
          || isOrphanedLegacyTriageRow(t.column, declaresTriage);
        if (!inPlannerLane) continue;
        stale.push(t);
      }
      for (const t of stale) {
        planLog.warn(
          `Stale 'planning' status on ${t.id} (column=${t.column}, no live planner) — clearing so triage can re-pick it`,
        );
        await this.store.updateTask(t.id, { status: null });
        await this.store.logEntry(
          t.id,
          "Auto-recovered: cleared stale planning status left by a planner that never finished",
        ).catch(() => undefined);
      }
    } catch (err) {
      // Never let a housekeeping sweep break the poll.
      planLog.warn(`Stale planning-status sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async clearStaleSpecifyingStatuses(): Promise<void> {
    /*
    FNXC:CodingIdeasWorkflow 2026-07-04-12:00:
    In the merged planner/capacity "todo" column a task can carry status "planning" when the triage service is specifying it in place. A crash/restart before planning completes leaves that status set, so the startup sweep must clear it from BOTH triage and todo — otherwise a stale planning todo task permanently occupies a planning admission slot and blocks new triage work. (The separate maxTriageConcurrent pool AND its setting are both gone — FN-8453 removed the pool, the capacity simplification removed the dead key; planning shares the one agent count.)
    */
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-29-16:40 (U11 — self-review of this PR):
    A board-wide startup sweep has NO single task to resolve lanes against, so it
    queries the UNION of the legacy planner ids and the default workflow's resolved
    lanes rather than picking one answer.

    The union is load-bearing, not defensive. Resolving the two queries from the
    default workflow alone looked equivalent and was not: post-#2515 that workflow's
    `intake` and `hold` are the SAME merged column, so both queries collapsed onto
    `todo` and nothing ever swept `triage`. A legacy or Coding (Ideas) card left
    holding a stale `planning` status would then occupy a planning admission slot
    permanently — exactly the failure the 2026-07-04 note above describes. Caught by
    `triage.test.ts`'s rebounded-replan case.

    Querying extra columns is free here: the sweep only READS and every row is
    filtered on `status === "planning"` before anything is written.
    */
    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-23:59 (SYNC -> PROJECT-LEVEL, the last convertible site
    in this file):
    `resolvePlannerLanes(this.store, "")` was called with an EMPTY task id — there is no task here, so
    it could never resolve one and returned the DEFAULT board's lanes. The sweep therefore queried
    `{triage, todo}` on every board, and a stale `planning` card resting in a RENAMED planning column
    was never swept: it holds a planning admission slot permanently, which is the exact failure the
    note above describes.

    The right shape is PROJECT-level, not per-task: this sweep has no task to resolve against and
    wants every column that plays these roles anywhere in the project. `resolveProjectColumnsForRoles`
    is that resolver, already used for the same purpose in `self-healing.ts`.

    The legacy pair stays in the union deliberately — the note above explains why (`triage` and `todo`
    must both be swept for pre-U11 and Coding (Ideas) rows), and querying extra columns is free here
    because the sweep only READS and every row is filtered on `status === "planning"` first.
    */
    const projectPlannerColumns = await resolveProjectColumnsForRoles(this.store, ["intake", "hold"]);
    const sweepColumns = [...new Set(["triage", "todo", ...projectPlannerColumns])];
    /*
    FNXC:ListTasksDeriveOptOut 2026-09-08-23:08 (RUFU-201 — stale-planning sweep):
    This sweep filters on `status`, keys by `id`, and then calls `updateTask(id, { status: null })`.
    Two persisted fields, no board badge, so the derivation block is pure waste here.
    */
    /* FNXC:TaskLogProjections 2026-10-10-20:15 (RUFU-615): two persisted fields decide this sweep, so
       the log column is 100% of its read cost and 0% of its input. */
    // FNXC:LaneRoleReadColumnCollapse 2026-12-16-20:57 (RUFU-1396): one scoped read for the whole sweep
    // group replaces the per-column Promise.all fan-out; the helper's id-dedup subsumes the `seen` guard
    // the old flat().filter() carried.
    const swept = await listTasksAcrossColumns(this.store, sweepColumns, { slim: true, derive: false, excludeLog: true });
    const stale = swept.filter((t) => t.status === "planning" && !this.processing.has(t.id));
    for (const t of stale) {
      planLog.log(`Startup sweep: clearing stale 'planning' status on ${t.id}`);
      await this.store.updateTask(t.id, { status: null });
    }
    if (stale.length > 0) {
      planLog.log(`Startup sweep: cleared ${stale.length} stale planning task(s)`);
    }
  }

  stop(): void {
    this.running = false;
    this.unregisterAdmissionProvider?.();
    this.unregisterAdmissionProvider = null;
    /*
    FNXC:PumpGuardOwnership 2026-12-02-10:40 (RUFU-593):
    `reset()` was dead code for every real pump until this line. A poll that never settled — the wedge this
    task exists to remove — holds `polling` through a stop()/start() cycle: stop() cleared its timer and
    aborted its sessions but never dropped the claim, so the first pass after a restart found an owner,
    dropped silently, and planning admission stayed dark with the guard reading active forever. That is the
    same damage class as the production incident, reached by the restart instead of by a wedge. `reset()`
    aborts the abandoned handle first, so a resurrected body that finally wakes up still cannot write.
    */
    this.pollGuard.reset();
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
      this.activePollMs = null;
    }
    /*
    FNXC:CodingIdeasWorkflow 2026-07-25-11:20: a pending wake must not fire past shutdown.
    FNXC:EventDrivenDispatch 2026-09-18-00:40: bumping the generation fences an ALREADY QUEUED
    microtask, which (unlike the former timer handle) cannot be cleared.
    */
    this.nudgePending = false;
    this.nudgeGeneration += 1;
    this.nudgeDuringPoll = false;
    if (this.taskDeletedHandler && typeof this.store.off === "function") {
      this.store.off("task:deleted", this.taskDeletedHandler);
    }
    if (this.taskPausedHandler && typeof this.store.off === "function") {
      this.store.off("task:updated", this.taskPausedHandler);
    }
    if (this.taskColumnWakeHandler && typeof this.store.off === "function") {
      this.store.off("task:updated", this.taskColumnWakeHandler);
      this.store.off("task:created", this.taskColumnWakeHandler);
    }
    if (this.taskEvacuatedFromPlanningHandler && typeof this.store.off === "function") {
      this.store.off("task:updated", this.taskEvacuatedFromPlanningHandler);
    }
    // Tear down any in-flight specify sessions and reviewer subagents so they
    // don't keep streaming LLM tokens / tool calls past engine shutdown.
    this.abortAndDisposeActiveSessions("engine stop");
    this.unregisterPlanningLiveness?.();
    this.unregisterPlanningLiveness = undefined;
    this.unregisterResetDisposer?.();
    this.unregisterResetDisposer = undefined;
    planLog.log("Processor stopped");
  }

  /**
   * Abort and dispose every active specify session and reviewer subagent.
   * Used by the global-pause handler and by `stop()`.
   *
   * Reviewer subagents are torn down first so they don't keep streaming
   * verdicts while the main triage session is being disposed. abort()
   * interrupts any in-flight LLM stream / tool call; dispose() then
   * releases session resources.
   */
  private abortAndDisposePlanningSessionForTask(taskId: string, reason: string): void {
    try {
      this.disposeSubagentsForTask(taskId, reason);
    } catch (error) {
      planLog.warn(`${taskId}: failed to dispose planning subagents: ${error instanceof Error ? error.message : String(error)}`);
    }
    const session = this.activeSessions.get(taskId);
    if (!session) return;
    this.pauseAborted.add(taskId);
    this.options.stuckTaskDetector?.untrackTask(taskId);
    const abortable = session as { abort?: () => Promise<void>; dispose: () => void };
    try {
      if (typeof abortable.abort === "function") void Promise.resolve(abortable.abort()).catch(() => undefined);
      this.recordTriageSessionTokenUsageSoon(taskId, session as AgentSession);
      abortable.dispose();
    } catch (error) {
      /*
      FNXC:TaskReset 2026-08-22-18:10:
      Reset must finish fencing its own registry records even when an agent session's synchronous
      disposer is faulty. The route's cleanup remains guarded by ownership and staleness checks;
      this catch only prevents an already-cancelled planner from turning Reset into a raw failure.
      */
      planLog.warn(`${taskId}: failed to dispose planning session: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      // A failed disposer cannot retain an active-session bookkeeping claim past Reset.
      this.activeSessions.delete(taskId);
    }
  }

  private abortAndDisposeActiveSessions(reason: string): void {
    for (const taskId of [...this.activeSubagentSessions.keys()]) {
      this.disposeSubagentsForTask(taskId, reason);
    }
    for (const [taskId, session] of this.activeSessions) {
      planLog.log(`${reason} — terminating triage session for ${taskId}`);
      this.pauseAborted.add(taskId);
      this.options.stuckTaskDetector?.untrackTask(taskId);
      const sessionWithAbort = session as {
        abort?: () => Promise<void>;
        dispose: () => void;
      };
      if (typeof sessionWithAbort.abort === "function") {
        void sessionWithAbort.abort().catch((err) => {
          planLog.warn(`Failed to abort triage session for ${taskId}: ${err}`);
        });
      }
      /*
      FNXC:TokenAnalytics 2026-06-27-14:52:
      Engine stop/global pause force-disposes active triage sessions synchronously, so snapshot token deltas before disposal while preserving the existing non-blocking abort behavior.
      */
      this.recordTriageSessionTokenUsageSoon(taskId, session as AgentSession);
      session.dispose();
    }
  }

  /**
   * Mark a task as stuck-aborted so the catch block knows not to treat
   * the disposed session as a genuine failure.
   * Called by the stuck task detector's onStuck callback.
   */
  markStuckAborted(taskId: string): void {
    this.stuckAborted.add(taskId);
  }

  /**
   * Register a reviewer subagent session under its parent task. Used as the
   * `onSessionCreated` callback passed to `reviewStep`. Mirrors the
   * TaskExecutor implementation.
   */
  private registerSubagentSession(taskId: string, session: AgentSession): void {
    let set = this.activeSubagentSessions.get(taskId);
    if (!set) {
      set = new Set();
      this.activeSubagentSessions.set(taskId, set);
      /*
      FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
      The stamp is taken at FIRST acquisition of the arm, exactly where `processingSince` is taken at
      the `processing` arm's single add site. Re-registrations of an already-stamped arm never move the
      stamp: the claim's age is when the claim was TAKEN, not when its newest handle arrived.
      */
      if (!this.subagentClaimSince.has(taskId)) this.subagentClaimSince.set(taskId, Date.now());
    }
    set.add(session);
  }

  /**
   * FNXC:TokenAnalytics 2026-06-27-14:52:
   * Triage and spec-review subagent sessions are AI lanes that must snapshot the actually-used model before resource teardown so Command Center Tokens by model includes triage-only models such as Anthropic.
   * Use one shared recorder for normal completion, fallback swaps, and abort disposal; the token helper is delta-based and fail-soft, so repeated emergency/finally calls do not inflate totals.
   */
  private async recordTriageSessionTokenUsage(
    taskId: string,
    session: AgentSession,
    options?: { agentId?: string },
  ): Promise<void> {
    await accumulateSessionTokenUsage(this.store, taskId, session, {
      agentId: options?.agentId,
      role: "triage",
      /*
      RUFU-284 (R3): triage already credits task.tokenUsage through THIS call, so this call is also its
      single telemetry row. A second emit at the end of the planning run would credit the same session
      counters twice into the cache-read numbers RUFU-267 is verified against.
      */
      lane: "triage",
    });
  }

  private recordTriageSessionTokenUsageSoon(
    taskId: string,
    session: AgentSession,
    options?: { agentId?: string },
  ): void {
    void this.recordTriageSessionTokenUsage(taskId, session, options).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${taskId}: failed to record triage session token usage before disposal: ${msg}`);
    });
  }

  /** Deregister a reviewer subagent that finished naturally. */
  private unregisterSubagentSession(taskId: string, session: AgentSession): void {
    /*
    FNXC:TokenAnalytics 2026-06-27-14:52:
    The spec-review subagent disposes inside reviewer.ts before this callback; record its retained session stats here before dropping the reference so normal APPROVE/REVISE/RETHINK reviews count in per-model analytics.
    */
    this.recordTriageSessionTokenUsageSoon(taskId, session);
    const set = this.activeSubagentSessions.get(taskId);
    if (!set) return;
    set.delete(session);
    if (set.size === 0) {
      this.activeSubagentSessions.delete(taskId);
      /*
      FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
      The stamp is cleared exactly where the arm entry is cleared — a stamp outliving its set would let
      an unclaimed card keep answering the claim-age reader as claimed.
      */
      this.subagentClaimSince.delete(taskId);
    }
  }

  /** Dispose all reviewer subagents for a task and remove them from the map. */
  private disposeSubagentsForTask(taskId: string, reason: string): void {
    const set = this.activeSubagentSessions.get(taskId);
    if (!set || set.size === 0) return;
    planLog.log(`${taskId}: disposing ${set.size} subagent session(s) — ${reason}`);
    for (const session of set) {
      try {
        /*
        FNXC:TokenAnalytics 2026-06-27-14:52:
        Pause/delete/stop can force-dispose spec-review subagents outside the normal reviewer callback, so record their model token delta before disposal without blocking the synchronous abort path.
        */
        this.recordTriageSessionTokenUsageSoon(taskId, session);
        session.dispose();
      } catch (err) {
        planLog.warn(`${taskId}: failed to dispose subagent session: ${err}`);
      }
    }
    this.activeSubagentSessions.delete(taskId);
    /*
    FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
    Disposal removes the arm entry, so it removes the arm's clock with it. The reclaim path's leak arm
    reaches this helper only after it has proved the owning turn is gone; a leak disposed here must
    never leave a stamp behind that still answers the claim-age reader.
    */
    this.subagentClaimSince.delete(taskId);
  }

  /**
   * Return a snapshot of tasks currently being specified by this processor.
   * Used by self-healing maintenance to avoid recovering live sessions.
   *
   * FNXC:TriageStuckKill 2026-07-18-21:05:
   * Include Plan Review subagents and in-flight finalize handoffs so self-healing
   * and poll rediscovery cannot start a second planner while the first session is
   * still completing Plan Review → todo after a stuck-kill of the main session.
   */
  getProcessingTaskIds(): Set<string> {
    const ids = this.getPlanningTaskIds();
    for (const taskId of this.advancedRecoveryReservations) ids.add(taskId);
    return ids;
  }

  /**
   * Return tasks owned by actual planner work, excluding recovery reservations.
   * Recovery uses this narrower view when revalidating its own reserved task.
   *
   * FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
   * ONE AUTHORITY, ALL THREE ARMS. Every arm that can name a card now passes the same bounded proof
   * (`planningClaimIsLive` over `planningClaimEvidence`) before it names: the stamped `processing` arm,
   * the stamped `finalizing` arm, and the subagent arm, which used to add membership unconditionally.
   * A retained subagent handle whose owning turn is gone no longer names the card, so the capacity read
   * stops charging a slot for it AND the reclaim sweep can measure its age and repair it — the two
   * lanes can no longer disagree about the same row. The raw arm union stays nowhere: the producer IS
   * the authority's mouth, and every consumer (capacity probe, reclaim signal, drain skip) reads this
   * one answer.
   */
  getPlanningTaskIds(): Set<string> {
    const ids = new Set<string>();
    /*
    FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
    This set is the reclaim path's planning signal (`planning-execution-liveness.ts` asks it before an
    expired continuation is re-queued), so a leaked `finalizing` entry did double damage: it pinned the
    card's capacity slot AND shielded the card's dead work item from every reclaim sweep. It now reports
    the SAME bounded proof the capacity read uses, which is the whole point of one shared reading — two
    lanes disagreeing about "is this claim live" is how a card ends up both unrunnable and unreclaimable.
    */
    for (const taskId of this.processing) {
      if (planningClaimIsLive(this.planningClaimEvidence(taskId))) ids.add(taskId);
    }
    for (const taskId of this.finalizing) {
      if (planningClaimIsLive(this.planningClaimEvidence(taskId))) ids.add(taskId);
    }
    for (const taskId of this.activeSubagentSessions.keys()) {
      const sessions = this.activeSubagentSessions.get(taskId);
      if (!sessions || sessions.size === 0) continue;
      if (planningClaimIsLive(this.planningClaimEvidence(taskId))) ids.add(taskId);
    }
    return ids;
  }

  /**
   * FNXC:AbandonedPlanningClaim 2026-11-06-04:15 (RUFU-470):
   * Snapshot of when each claim was taken. `getPlanningTaskIds` reports WHETHER a planner
   * claims a card; an reclaim owner that must wait for a bounded ceiling needs HOW LONG, and the
   * arm maps are written and cleared together, so this is the same claim's own clock rather than a
   * second source of truth that could drift from it.
   *
   * FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
   * The snapshot now carries the EARLIEST stamp across EVERY arm that can name the card
   * (`processingSince`, `finalizingSince`, `subagentClaimSince`), not `processingSince` alone. Before
   * this the reader could not age a subagent-arm or finalizing-arm claim at all, so the reclaim sweep
   * refused exactly the population it existed for with `triage-owned-unpinned` while the capacity read
   * counted the same cards as live planners. The structural ratchet in
   * `planning-claim-liveness-authority.test.ts` pins the invariant this serves: every card the
   * producer names carries an age, so `triage-owned-unpinned` is unreachable from an unstamped arm.
   *
   * A snapshot is returned rather than the live map: a board scan spans awaits, and handing out the
   * mutable map would let one pass observe a claim it never raced.
   */
  getPlanningClaimStartedAt(): ReadonlyMap<string, number> {
    const out = new Map(this.processingSince);
    for (const [taskId, since] of this.finalizingSince) {
      const current = out.get(taskId);
      if (current === undefined || since < current) out.set(taskId, since);
    }
    for (const [taskId, since] of this.subagentClaimSince) {
      const current = out.get(taskId);
      if (current === undefined || since < current) out.set(taskId, since);
    }
    return out;
  }

  /**
   * Reserve a task for advanced-state recovery unless planning already owns it.
   * The check-and-add is synchronous, as is specifyTask's reciprocal guard, so
   * neither side can slip between ownership inspection and acquisition.
   */
  tryReserveAdvancedRecovery(taskId: string): (() => void) | undefined {
    if (
      this.advancedRecoveryReservations.has(taskId)
      || this.processing.has(taskId)
      || this.hasLivePlanningWork(taskId)
    ) {
      return undefined;
    }
    this.advancedRecoveryReservations.add(taskId);
    return () => this.advancedRecoveryReservations.delete(taskId);
  }

  /** True when this processor still owns live work for `taskId` (main, subagent, or finalize). */
  private hasLivePlanningWork(taskId: string): boolean {
    return planningClaimIsLive(this.planningClaimEvidence(taskId));
  }

  /*
  FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
  The owner states its claim as EVIDENCE (a stamp plus what backs it) instead of as set membership, so
  the bound lives in one exported predicate (`planningClaimIsLive`) that the capacity read and the
  reclaim classifier consume too. A live runtime handle keeps protecting a session that streams past the
  wall clock — the FN-1312 contract is untouched; only the handle-less handoff is bounded.
  */
  /** This processor's claim on `taskId`, stated as a proof of life rather than as membership. */
  /**
   * The ONE evidence set the bounded planning-claim proof reads, assembled from the containers that
   * actually own the claim. Both ownership questions — {@link hasLivePlanningWork} for eviction and
   * reset, and {@link getPlanningTaskIds} for the reclaim classifier — derive from this, so neither can
   * answer a planning question with a different definition of "planner".
   *
   * A registered session handle counts as live only while the card is not stuck-aborted — the shipped
   * `hasLivePlanningWork` reading, which RUFU-470's abandoned-turn authority sharpens further. What a
   * stuck-aborted card DOES contribute is `killRacedHandoff`, the one handoff the bound never expires.
   *
   * FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
   * A RETAINED SUBAGENT HANDLE IS NOT ITSELF A PROOF OF LIFE. Before this the evidence read
   * `(subagents?.size ?? 0) > 0` as `hasLiveHandle`, so a retained Plan Review handle whose owning
   * turn was gone read as a live planner forever — the exact leak RUFU-1253 measures. The handle is
   * proof only while the OWNING TURN is present (the main planning session registered and not
   * stuck-aborted): the subagent streams a verdict FOR that turn, so a turn that is gone has no
   * consumer for the verdict, and the handle is a leak to dispose, not a planner to protect
   * (FN-1312's protection is the finalize refusal in the release seam, which stays absolute).
   * `claimedSinceMs` gains the subagent stamp as the fallback for a card named by that arm alone, so
   * every named card states WHEN its claim was taken; the finalize arm keeps its own fresh stamp so a
   * handoff that starts after a long planning run is not aged out by the run's clock.
   */
  private planningClaimEvidence(taskId: string): PlanningClaimEvidence {
    const finalizeInFlight = this.finalizing.has(taskId);
    const owningTurnPresent = this.activeSessions.has(taskId) && !this.stuckAborted.has(taskId);
    return {
      claimedSinceMs: finalizeInFlight
        ? this.finalizingSince.get(taskId)
        : this.processingSince.get(taskId) ?? this.subagentClaimSince.get(taskId),
      hasLiveHandle: owningTurnPresent,
      finalizeInFlight,
      /*
      A stuck kill that raced the handoff is the card's own evidence, not the clock's. FN-1312 fires on
      this same 30-minute boundary and disposes the handle it was streaming on, so a raced handoff keeps
      unbounded retention while an un-raced one ages into the phantom RUFU-616 measures.
      */
      killRacedHandoff: this.stuckAborted.has(taskId),
    };
  }

  /** Take the finalize handoff claim, stamping its first acquisition. Idempotent across nested calls. */
  private markFinalizing(taskId: string): void {
    this.finalizing.add(taskId);
    if (!this.finalizingSince.has(taskId)) this.finalizingSince.set(taskId, Date.now());
  }

  /** Release the finalize handoff claim and its clock together — a half-release re-creates the leak. */
  private clearFinalizing(taskId: string): void {
    this.finalizing.delete(taskId);
    this.finalizingSince.delete(taskId);
  }

  /**
   * Maximum time a task can remain in the `processing` set before a hung,
   * non-live session is considered stale (30 minutes). A live session remains
   * protected regardless of elapsed time; a stuck-aborted session is still
   * reclaimable because its promise may never reach the cleanup `finally`.
   */
  private static readonly STALE_PROCESSING_THRESHOLD_MS = LEGACY_NULL_PLAN_HANDOFF_STALE_MS;

  /**
   * Evict stale tasks from `processing` only when their triage promise is no
   * longer live. This reclaims a stuck-killed/disposed session whose
   * `specifyTask` promise never settles, while preserving a session still
   * streaming past the normal wall-clock threshold.
   *
   * @returns the set of evicted task IDs
   */
  evictStaleProcessing(): Set<string> {
    const now = Date.now();
    const threshold = TriageProcessor.STALE_PROCESSING_THRESHOLD_MS;
    const evicted = new Set<string>();

    for (const [taskId, since] of this.processingSince) {
      if (now - since < threshold) continue;

      /*
      FNXC:Triage 2026-07-16-18:29:
      Stale-processing eviction must retain a task with a live, non-aborted triage session (`activeSessions.has(id) && !stuckAborted.has(id)`). Removing it would drop genuinely active planning from `getProcessingTaskIds()` and let self-healing prematurely finalize it to todo/awaiting-approval or clear planning status. Hung promises without a session and stuck-aborted/disposed sessions remain evictable.

      FNXC:TriageStuckKill 2026-07-18-21:05:
      Also retain Plan Review subagents and finalize handoffs after the main session is
      stuck-killed. Stuck kill often fires near the 30m threshold (same clock as this
      eviction), so without this guard the card is rediscovered while finalize is still
      moving triage→todo and a concurrent planner leaves `status:"planning"` on a
      todo card the scheduler refuses to release (FN-1312).
      */
      if (this.hasLivePlanningWork(taskId)) continue;

      planLog.warn(
        `${taskId} has been in processing for ${Math.round((now - since) / 60_000)}min ` +
        `(threshold: ${Math.round(threshold / 60_000)}min) — evicting (likely hung promise)`,
      );
      this.processing.delete(taskId);
      this.processingSince.delete(taskId);
      this.activeSessions.delete(taskId);
      this.stuckAborted.delete(taskId);
      this.clearFinalizing(taskId);
      /*
      FNXC:ConcurrencyAdmission 2026-07-26-14:20:
      Eviction must release EVERY admission-side claim the hung planner still holds, not just
      `processing`. Symptom this fixes: an operator reported a Todo card stuck on "Queued to plan"
      with free concurrency slots and NO explanation in either diagnostic — no "Plan throttled by"
      log line and no `task:plan-admission-throttled` run-audit row.

      Cause: `coordinatorAdmittedTaskIds` was only cleared by specifyTask's `finally` (and its
      duplicate-claim guard), so a promise that never settles — exactly the case this eviction
      exists for — left the id in the set permanently. Planning discovery does not consult that
      set, so the card stayed in `triageTasks` and `maxToStart` stayed positive, which means the
      throttle branch (the only thing that logs or emits) never fired; but `admitNext`'s
      `refresh()` filters on the set, so the coordinator saw no candidate. Silent stall until
      engine restart, and the badge (a pure client-side "unplanned + idle in Todo" inference) kept
      claiming the card was queued.

      The pre-held host slot is the second claim on the same path. A promise hung INSIDE
      retryableWork has already transferred ownership, so the drop is a no-op there by design; a
      promise hung BEFORE `takePreHeldExecutorSlot` still holds an untransferred registration, and
      returning it here is the difference between a reclaimed slot and one the semaphore's
      stale-excess valve cannot touch for 600s. If such a run later resumes, its take() returns
      false and it acquires through `semaphore.run` normally, so the register/take-or-drop pairing
      invariant holds either way.
      */
      this.coordinatorAdmittedTaskIds.delete(taskId);
      if (dropPreHeldExecutorSlot(taskId)) this.options.semaphore?.release();
      evicted.add(taskId);
    }

    return evicted;
  }

  /**
   * Wall-clock bound on awaiting a planner session's `abort()` inside
   * {@link releaseAbandonedPlanningClaim}. Five seconds is long enough for a session that is
   * merely finishing a tool call and short enough that one stuck planner cannot stall a whole
   * self-healing pass; a turn that does not quieten inside it is reported as unproven.
   */
  private static readonly PLANNING_ABORT_SETTLE_BOUND_MS = 5_000;

  /**
   * FNXC:AbandonedPlanningClaim 2026-11-06-03:20 (RUFU-470):
   * Terminate a dead planner turn, then release the admission claims it left behind.
   *
   * WHY THIS EXISTS AND `evictStaleProcessing` CANNOT COVER IT. That eviction is delete-only and
   * is sound ONLY because its retention guard (`hasLivePlanningWork`) has already excluded every
   * card holding a live session handle — it deletes entries it has proved empty. The population
   * this seam serves is defined by tolerating exactly the legs that eviction refuses: a planner
   * whose turn fell silent with its handle still in `activeSessions`, which is precisely the card
   * the poll sweep pins, the re-discovery refuses, and the eviction retains (RUFU-467: a planning
   * card frozen on `status:"planning"` while its bound agent kept planning its siblings, freed only
   * when the hung await happened to return 73 minutes later). Copying the deletes here would orphan
   * a possibly-streaming planner and let a second planner start on the same card — the FN-1312
   * double-planner. So the contract is TERMINATE, then RELEASE, then let the caller SIGNAL; never
   * delete, never in another order.
   *
   * The three refusal halves, each with zero mutation of anything a later turn could misread:
   * - any FN-8492 canonical-liveness leg named by `liveness` (`active-session`, `executing-lock`,
   *   `task-active`) is absolute, enforced HERE and not only at the call site;
   * - `finalizing` or a non-empty `activeSubagentSessions` means a Plan Review / finalize handoff is
   *   in flight and its liveness is not provable from agent-log silence — a stuck-kill mid-finalize
   *   destroyed an already-approved plan once (FN-1312, deferred at `handleStuckAbortRequeue`), so
   *   this seam's termination surface is the MAIN planner handle only;
   * - a handle with no `abort`, an `abort()` that rejects, or one that has not settled inside
   *   {@link PLANNING_ABORT_SETTLE_BOUND_MS} is an unproven termination.
   *
   * WHY THE STUCK DETECTOR IS UNTRACKED EVEN ON A REFUSAL. `killAndRetry` disposes but never
   * `abort()`s, so a turn hung in an await survives its own stuck kill (measured: 73 minutes of
   * continued silence after three kills). If the detector kept watching after our abort failed, its
   * next `markStuckAborted` would flip `hasLivePlanningWork` to false and hand the still-live handle
   * to the delete-only eviction — the exact orphan this seam refuses to create. Untracking is
   * therefore protective, on both paths.
   *
   * WHY `stuckAborted` AND NOT `pauseAborted`. `pauseAborted` schedules the catch branch that calls
   * `restoreStatusAfterInterruptedTriageWork`, which writes `null` from the captured pre-revision row
   * and would clobber the caller's re-drive. `stuckAborted` routes the late-settling turn to
   * `handleStuckAbortRequeue` instead, which preserves a `needs-replan` rather than nulling it. The
   * marker cannot re-pin the card once we release: `hasLivePlanningWork`'s only `stuckAborted`-relevant
   * leg is `activeSessions`, which this same statement clears.
   *
   * Runs INSIDE the caller's `withPlanningLifecycleLock`, because triage's own claim path takes that
   * same lock — releasing outside it lets a fresh claim interleave and get clobbered (FN-8923's lesson).
   */
  async releaseAbandonedPlanningClaim(
    taskId: string,
    deps: { liveness?: TaskLivenessSignal | undefined; abortSettleBoundMs?: number } = {},
  ): Promise<AbandonedPlanningClaimRelease> {
    /*
    FNXC:AbandonedPlanningClaim 2026-11-06-03:20 (RUFU-470):
    Canonical liveness is absolute. The triple is what FN-8492 proves a session behind, and a card
    with any leg positive is running work, not abandoned work.
    */
    const liveness = deps.liveness;
    if (liveness === "active-session" || liveness === "executing-lock" || liveness === "task-active") {
      return { verdict: "retained-live", reason: "liveness-signal" };
    }

    /*
    FNXC:AbandonedPlanningClaim 2026-11-06-03:20 (RUFU-470):
    An in-flight `finalizeApprovedTask` owns the handoff. Its liveness does
    not surface in the planner-lane agent log, so silence cannot prove it dead and terminating it is
    not this seam's authority. This refusal stays ABSOLUTE.

    FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
    A retained Plan Review subagent handle used to refuse this seam unconditionally, which is what made
    the leak unreclaimable: the abandoned-planning sweep could name the card but the one seam allowed
    to settle it refused the very handles it had to dispose. The refusal now distinguishes the two
    shapes: a subagent whose OWNING TURN is still present is a handoff in flight (refuse, FN-1312);
    a retained handle whose owning turn is gone has no consumer for its verdict — it is the leak, and
    the terminate phase below disposes it before any claim entry is dropped.
    */
    if (this.finalizing.has(taskId)) {
      return { verdict: "retained-live", reason: "finalize-in-flight" };
    }
    const owningTurnPresent = this.activeSessions.has(taskId) && !this.stuckAborted.has(taskId);
    if ((this.activeSubagentSessions.get(taskId)?.size ?? 0) > 0 && owningTurnPresent) {
      return { verdict: "retained-live", reason: "finalize-in-flight" };
    }

    /*
    FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
    The subagent arm counts as a claim: a card whose only remaining evidence is a retained (leaked)
    subagent handle is still claimed, and `not-claimed` must not answer for it — that verdict would
    route the sweep's repair into the `triage-owned-unpinned` refusal, re-creating the contradiction
    one gate later.
    */
    const claimed = this.processing.has(taskId)
      || this.processingSince.has(taskId)
      || this.activeSessions.has(taskId)
      || this.coordinatorAdmittedTaskIds.has(taskId)
      || (this.activeSubagentSessions.get(taskId)?.size ?? 0) > 0
      || this.subagentClaimSince.has(taskId);
    if (!claimed) return { verdict: "not-claimed" };

    let terminatedSessionCount = 0;
    const handle = this.activeSessions.get(taskId);
    if (handle) {
      const abortable = handle as { abort?: () => unknown; dispose: () => void };
      if (typeof abortable.abort !== "function") {
        /*
        FNXC:AbandonedPlanningClaim 2026-11-06-03:20 (RUFU-470):
        A dispose-only handle exposes no cancellation at all, so termination is unprovable by
        construction. `dispose()` alone is what the stuck detector already tried on RUFU-467 and it
        did not stop the turn, so disposing here and clearing the claim would be the orphan.
        */
        return { verdict: "retained-live", reason: "abort-unproven" };
      }

      const markedStuckHere = !this.stuckAborted.has(taskId);
      if (markedStuckHere) this.stuckAborted.add(taskId);
      this.options.stuckTaskDetector?.untrackTask(taskId);
      const settlement = await settleAbortWithinBound(
        () => abortable.abort!(),
        deps.abortSettleBoundMs ?? TriageProcessor.PLANNING_ABORT_SETTLE_BOUND_MS,
      );
      if (settlement !== "settled") {
        /*
        FNXC:AbandonedPlanningClaim 2026-11-06-03:20 (RUFU-470):
        Roll the marker back. Leaving `stuckAborted` set would make `hasLivePlanningWork` report this
        still-live handle as reclaimable, i.e. would license the delete-only eviction to drop the very
        handle we just failed to cancel. No claim clear, no semaphore release, no status write.
        */
        if (markedStuckHere) this.stuckAborted.delete(taskId);
        planLog.warn(`${taskId}: abandoned planning claim not released — abort ${settlement}`);
        return { verdict: "retained-live", reason: "abort-unproven" };
      }

      /*
      FNXC:AbandonedPlanningClaim 2026-11-06-03:20 (RUFU-470):
      The turn is now provably cancelled, so the snapshot-then-dispose sequence is safe. Mirrors
      `abortAndDisposePlanningSessionForTask`'s fail-soft shape deliberately WITHOUT reusing it: that
      helper adds to `pauseAborted` and deletes `activeSessions` in its own `finally` regardless of
      whether the abort settled, and this seam may do neither.
      */
      this.recordTriageSessionTokenUsageSoon(taskId, handle as AgentSession);
      try {
        abortable.dispose();
      } catch (error) {
        planLog.warn(`${taskId}: failed to dispose abandoned planning session: ${error instanceof Error ? error.message : String(error)}`);
      }
      terminatedSessionCount = 1;
    }

    /*
    FNXC:AbandonedPlanningClaim 2026-11-06-03:20 (RUFU-470):
    Only now may entries be dropped, and only the FULL claim set — the same list
    `evictStaleProcessing` clears (FNXC:ConcurrencyAdmission 2026-07-26-14:20). A partial release is
    worse than none: `coordinatorAdmittedTaskIds` alone keeps the admission coordinator from ever
    seeing the card, and a retained pre-held executor slot withholds a semaphore unit that the
    stale-excess valve cannot touch for 600s. `stuckAborted` is left marked on purpose — see the
    method note.

    FNXC:PlanningClaimAuthority 2026-12-17-21:40 (RUFU-1253):
    TERMINATE BEFORE RELEASE, for the subagent arm too: a retained handle whose owning turn is gone is
    disposed HERE — after the main turn's abort settled (or with no main turn to abort) and BEFORE any
    claim entry is dropped — so the caller's `needs-replan` signal can never land while a leaked
    handle still exists (FN-1312 ordering: handle disposed -> claim released -> signal written). The
    sweep reaches this seam under the shared planning lifecycle lock, so no competing claim can
    register between the refusal read above and this disposal.
    */
    const retainedSubagents = this.activeSubagentSessions.get(taskId);
    if (retainedSubagents && retainedSubagents.size > 0) {
      for (const session of retainedSubagents) {
        this.recordTriageSessionTokenUsageSoon(taskId, session);
        try {
          session.dispose();
        } catch (error) {
          planLog.warn(`${taskId}: failed to dispose leaked planning subagent: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      terminatedSessionCount += retainedSubagents.size;
      this.activeSubagentSessions.delete(taskId);
      this.subagentClaimSince.delete(taskId);
    }

    this.processing.delete(taskId);
    this.processingSince.delete(taskId);
    this.activeSessions.delete(taskId);
    this.clearFinalizing(taskId);
    this.subagentClaimSince.delete(taskId);
    if (this.activeSubagentSessions.get(taskId)?.size === 0) this.activeSubagentSessions.delete(taskId);
    this.coordinatorAdmittedTaskIds.delete(taskId);
    if (dropPreHeldExecutorSlot(taskId)) this.options.semaphore?.release();
    return { verdict: "released", terminatedSessionCount };
  }

  /**
   * Recover a triage task whose PROMPT.md was already written but the final
   * handoff out of planning never completed.
   *
   * FNXC:TriageStuckKill 2026-07-18-21:05:
   * Classic path: status is `planning`. Extended path: status is null after finalize's
   * early clear ONLY when Plan Review already passed — null alone must not promote an
   * unapproved draft (a lightly-edited seed can fail the exact seed equality check).
   * Do not recover `needs-replan` / `plan-review-unavailable`.
   */
  async recoverApprovedTask(task: Task): Promise<boolean> {
    if (isFastExecutionMode(task)) {
      await this.recordFastLanePlanningSkip(task);
      return false;
    }
    /*
    FNXC:PlanningDependencyReseed 2026-08-04-00:30:
    A dependency reseed from older writers could clear status after the planner
    persisted a valid PROMPT.md but before this handoff ran.  It has neither a
    fingerprint nor graph evidence, so ordinary discovery considers it planned
    while release considers it unplanned. Claim this narrow legacy shape here;
    the validation below still rejects seeds/partial plans and finalization
    evaluates manual approval before graph continuation.
    */
    /*
    FNXC:PlanningDependencyReseed 2026-08-04-01:04:
    Null status alone is not a planning handoff. Claim the legacy reseed hole
    only after its original planner is gone, its row has aged past the normal
    stuck-processing grace, and no approval or graph continuation evidence
    exists. This keeps ordinary null-status cards from being re-finalized.
    */
    const continuationReader = (this.store as Partial<Pick<TaskStore, "listWorkflowWorkItemsForTask">>).listWorkflowWorkItemsForTask;
    const stepInstanceReader = (this.store as Partial<Pick<TaskStore, "hasWorkflowRunStepInstancesForTask">>).hasWorkflowRunStepInstancesForTask;
    const handoffKind = classifyPersistedPlanHandoff(task, {
      now: Date.now(),
      hasLivePlanningWork: this.hasLivePlanningWork(task.id),
      // Legacy unit fixtures have no graph-work-item reader; production always
      // applies the real stuck-processing grace.
      legacyStaleMs: continuationReader ? TriageProcessor.STALE_PROCESSING_THRESHOLD_MS : 0,
    });
    const legacyNullStatusCandidate = handoffKind === "legacy-null"
      // FNXC:PlanningDependencyReseed 2026-08-04-01:04: Legacy unit fixtures
      // have no graph-work-item reader; production always applies this fence.
      && (!continuationReader || (
        (await continuationReader.call(this.store, task.id)).length === 0
        /*
        FNXC:PlanningDependencyReseed 2026-08-04-02:10:
        A graph run can persist foreach step-instance rows before it creates a
        result or continuation. That is still graph handoff evidence, so a
        legacy null-status repair must defer instead of duplicating finalization.
        Older narrow unit-store adapters lack this reader; production requires it.
        */
        && (!stepInstanceReader || !(await stepInstanceReader.call(this.store, task.id)))
      ));
    const recoverableStatus = handoffKind === "planning"
      || handoffKind === "approved-null"
      || legacyNullStatusCandidate;
    /* FNXC:WorkflowLifecycleColumns 2026-07-29-09:05 (U11): the INTAKE lane, not
       the literal. Converting only the `todo` sites left this one rejecting every
       card whose workflow renames its planner column, so the release below was
       unreachable for exactly the workflows the conversion was for. */
    /*
    FNXC:RecoverApprovedIntakePostU11 2026-07-29-23:10 (U11 #2515 audit):
    ADDITIVE: the resolved intake lane OR the legacy `triage` id.

    Resolving the lane (above) fixed recovery for renamed and merged workflows and
    silently broke it for cards still SITTING in `triage` — the migration population
    U11's re-homing has not reached yet. A default-workflow card there resolves
    intake to `todo`, fails this gate, and its approved spec is discarded: the
    stale-planning sweep clears the status, ordinary discovery re-plans from scratch,
    and a fresh LLM pass is burned on the path FN-1312 built to avoid exactly that.

    Trading "cannot recover post-U11 cards" for "cannot recover pre-U11 cards" is not
    a fix. `triage` stays a legal column id for stored rows (R11), so accepting both
    is compatibility, not a second source of truth — once a row is re-homed the
    resolved lane is what matches.
    */
    const lanes = await resolvePlannerLanesForTaskAsync(this.store, task.id);
    /*
    FNXC:RecoverApprovedIntakePostU11 2026-07-30-00:50 (PR #2593 review — greptile P1):
    The legacy acceptance is SCOPED to an ORPHANED `triage` row — one whose workflow
    does not declare a `triage` column at all. A custom workflow is free to name a
    non-intake lane `triage` (its review or wip column), and accepting a
    planning-status card from there would finalize its plan and move it to the hold
    lane, bypassing whatever transition that custom column represents.

    Unqualified `|| task.column === "triage"` could not tell those two apart. This
    can: the migration case is precisely "the row sits in a column its workflow no
    longer has", which is also exactly what `reconcileUndeclaredTaskColumns` is about
    to re-home. If the workflow DOES declare `triage`, its declared role governs and
    only the resolved intake lane is accepted.
    */
    /*
    FNXC:RecoverApprovedIntakePostU11 2026-07-30-00:20 (PR #2593 review — greptile, PG defaults):
    THE SYNC READER CANNOT BE USED HERE, and it is production that breaks. `resolveTaskWorkflowIrSync`
    returns `WorkflowIr`, never undefined: in backend/PostgreSQL mode it "cannot synchronously read
    PostgreSQL, so return undefined and let the sync readers fall back to their defaults"
    (`workflow-definitions.ts`). So the value arriving here was the DEFAULT coding IR, which post-U11
    declares no `triage` column — making `declaresLegacyTriage` false for every task under PG and the
    scoping this guard exists for unable to fire at all. A custom workflow that legitimately names a
    non-intake lane `triage` would have had its planning-status card accepted and finalized, which is
    the precise regression the earlier review asked me to prevent.

    The provenance API is the fix, not a bigger try/catch: `source: "selection"` is verified by IR
    identity, so it is only reported when the store really resolved the task's own workflow. Anything
    else — PG's sync gap, no selection, a missing or malformed definition, a throwing lookup — is
    `"default"`, and we then FAIL CLOSED by assuming the workflow declares `triage` and declining to
    widen. Declining costs a deferred recovery that the next sweep retries; widening wrongly
    finalizes a plan in someone's custom lane.
    */
    const resolved = await resolveWorkflowIrForTaskWithProvenance(this.store, task.id);
    const workflowIsKnown = resolved.source === "selection" || resolved.selectionAbsent === true;
    const declaresLegacyTriage = workflowIsKnown
      ? workflowHasColumn(resolved.ir, "triage")
      : true;
    /*
    FNXC:RecoverApprovedIntakePostU11 2026-07-29-23:55 DELIBERATE-LITERAL: the migration arm only.
    The census flagged this as a NEW guard, correctly — it is a literal, and it is new. It is also
    irreducible: the condition is "this row sits in a column its workflow no longer declares", so
    there is no trait to resolve and no IR that can answer it. Resolving `triage` from the workflow
    is what the `!declaresLegacyTriage` half already does, and it is what makes this the orphan case
    rather than a blanket acceptance. Same class as the markers in `replan-target.ts` and
    `hold-release.ts`; retires with the U11 migration window, when no row can rest in `triage`.
    */
    const inPlannerColumn = task.column === lanes.intake
      || (task.column === "triage" && !declaresLegacyTriage);
    if (!inPlannerColumn || !recoverableStatus) {
      return false;
    }

    if (task.paused === true || task.userPaused === true) {
      planLog.log(`${task.id} planning recovery skipped — task is paused`);
      return false;
    }

    /*
    FNXC:PlanApproval 2026-08-28-17:16:
    Recovery finalizes an already-written PROMPT.md with the same merged project/workflow settings
    as fresh triage. FN-234 removed task-level escalation, so only project planApprovalMode and the
    workflow requirePlanApproval value decide whether this recovery needs manual approval.
    */
    const settings = await mergeEffectiveSettings(this.store, task, await this.store.getSettings());
    const approvalRequired = resolvePlanApprovalRequired(settings);
    const promptPath = join(this.rootDir, ".fusion", "tasks", task.id, "PROMPT.md");
    const written = await readFile(promptPath, "utf-8").catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: failed to read PROMPT.md during planning recovery (${promptPath}): ${msg}`);
      return "";
    });

    if (!written.trim()) {
      planLog.warn(`${task.id} planning recovery skipped — PROMPT.md missing or empty`);
      return false;
    }

    // Bootstrap / refinement seeds are not approved specs — leave them for normal planning.
    if (isUnplannedSeedPrompt(written, task.id, task.title, task.description)) {
      planLog.warn(`${task.id} planning recovery skipped — PROMPT.md is still an unplanned seed`);
      return false;
    }

    const deterministicSpecFailure = await this.validateGeneratedPrompt(task.id, written);
    if (deterministicSpecFailure) {
      planLog.warn(`${task.id} planning recovery skipped — PROMPT.md failed deterministic validation (${deterministicSpecFailure})`);
      return false;
    }

    /*
    FNXC:TriageStuckRecovery 2026-07-20:
    A stuck planner may leave a partially edited seed that no longer matches the
    byte-exact unplanned-seed detector. For step-heading workflows, non-empty prose
    is not executable proof: require parsed steps unless the plan explicitly opts
    into the legitimate zero-work contract. Otherwise recovery would release the
    task to parse-steps, whose empty foreach could advance toward merge.

    FNXC:TriageStuckRecovery 2026-07-21-00:15:
    Explicit `DUPLICATE: FN-NNNN` markers are not implementation specs — they short-circuit
    to flag/delete/clear in finalizeApprovedTask. Requiring step headings for those markers
    withheld recovery forever (empty steps) so the marker path never ran.
    */
    const isExplicitDuplicateRedirect = Boolean(resolveExplicitDuplicateMarker(written, task.title).marker);
    const workflow = await resolveWorkflowIrForTask(this.store, task.id).catch(() => undefined);
    const requiresPromptImplementationSteps = workflow?.nodes.some((node) =>
      node.kind === "parse-steps"
      && (node.config?.artifact === undefined || node.config.artifact === "PROMPT.md")
      && node.config?.parser === "step-headings"
      && node.config?.requireStepsUnlessNoCommits === true
    ) === true;
    if (
      !isExplicitDuplicateRedirect
      && requiresPromptImplementationSteps
      && !promptDeclaresNoCommitsExpected(written)
    ) {
      if (promptLacksRequiredImplementationSteps(written)) {
        const message = "Planning recovery withheld: PROMPT.md has no executable steps and does not declare no commits expected";
        planLog.warn(`${task.id} ${message}`);
        await this.store.logEntry(task.id, message);
        return false;
      }
    }

    const report = await this.finalizeApprovedTask(task, written, settings, {
      recoveryLogAction: approvalRequired
        ? "Auto-recovered specified task stuck in planning — awaiting manual approval"
        : "Auto-recovered specified task stuck in planning — moved to todo",
    });

    /*
    FNXC:PlanningHandoffOutcome 2026-07-28-09:20 (U7 / R4):
    Report what finalize ACTUALLY did. This used to `return true` unconditionally,
    which meant a finalize that could not hand the card off still reported recovery
    as successful — and `handleStuckAbortRequeue` treats `true` as "done, stop here".
    So a card whose release move was refused by the planning-stage guard (FN-8361),
    or whose store could not perform the move at all, was left holding a finished
    spec in the planner column with its stuck-retry budget silently skipped: nothing
    re-planned it and nothing escalated it.

    `parked` still returns TRUE, and that is the whole reason this is three states
    rather than a boolean. An awaiting-approval park is a successful outcome of
    recovery — the card is exactly where the operator's pending decision put it.
    Returning false there would send the stuck handler down its draft path and stamp
    `needs-replan` over a plan a human is in the middle of reviewing.
    */
    return report.outcome !== "withheld";
  }

  /*
  FNXC:TriageStuckKill 2026-11-11-01:05 (RUFU-562):
  THE canonical "is there a resumable planning draft?" answer for the whole triage lane. It is the ONE raw
  PROMPT.md reader, and seed-awareness lives HERE rather than at any call site, because two lanes used to ask
  two different questions about the same artifact and each one's remedy was the other's precondition:
  `recoverPlannedTaskFromInterruptedPlanning` refused the card (`planning recovery skipped — PROMPT.md is
  still an unplanned seed`, which is `isUnplannedSeedPrompt`), while `handleStuckAbortRequeue` asked only
  "is the file non-empty?", so it logged "requeueing to resume existing PROMPT.md draft" for a card whose
  artifact was still the create-time bootstrap stub. The card was silently re-admitted with nothing to
  resume, went idle while holding one of the project's planning slots, and was killed again until the 6/6
  budget was spent — 21 cards parked `STUCK_LOOP_EXHAUSTED` that way across 5 projects (AIWO-150 was the
  newest). One predicate, one reader: a seed now reads as `undefined`, so the draft branch is unreachable
  for a seed and the two verdicts cannot disagree again.

  Call `isUnplannedSeedPrompt` DIRECTLY, never `isTaskAwaitingPlanning`: that helper's FastLane branch returns
  false for a fast card's bootstrap seed (a fast card never awaits a generated spec), so routing the guard
  through it would leave this exact bug in place for fast-lane cards while looking like it was fixed.

  `isDuplicateRedirectOnlyPrompt` is deliberately NOT part of this guard. It needs the resolved duplicate
  marker semantics (and for a title-only redirect, the title) that its owning callers already apply before
  this reader is consulted, and a duplicate redirect is a terminal finalize decision rather than a draft to
  resume, so widening the reader here would change finalize behavior this task does not own.
  */
  private async readNonEmptyPromptDraft(task: PlanningDraftSubject, context: string): Promise<string | undefined> {
    /*
    FNXC:Triage 2026-06-27-00:00:
    Stuck triage re-queues prefer a non-empty on-disk PROMPT.md draft. Match scheduler filesystem validation and approved recovery semantics (`trim().length > 0`) so empty or whitespace-only drafts cold-start safely instead of seeding a bogus revision.
    */
    const promptPath = join(this.rootDir, ".fusion", "tasks", task.id, "PROMPT.md");
    const written = await readFile(promptPath, "utf-8").catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : undefined;
      /*
      FNXC:EngineDiagnostics 2026-08-01-18:11:
      needs-replan revision seed commonly has no PROMPT.md yet (ENOENT) — that is an expected
      cold/fresh respec path, not operator degradation. Demote missing-file to debug
      (FUSION_DEBUG=plan); keep warn for unexpected I/O so real disk failures stay visible.
      */
      if (code === "ENOENT") {
        planLog.debug(`${task.id}: failed to read PROMPT.md during ${context} (${promptPath}): ${msg}`);
      } else {
        planLog.warn(`${task.id}: failed to read PROMPT.md during ${context} (${promptPath}): ${msg}`);
      }
      return "";
    });
    if (written.trim().length === 0) return undefined;
    if (isUnplannedSeedPrompt(written, task.id, task.title, task.description)) {
      /*
      FNXC:TriageStuckKill 2026-11-11-01:05 (RUFU-562):
      Debug, not warn: a seed here is the EXPECTED shape of a card whose planner was killed before it wrote
      anything, and the caller's cold-retry branch is the correct disposition, not a degradation.
      */
      planLog.debug(`${task.id}: PROMPT.md during ${context} is still an unplanned seed — no resumable draft`);
      return undefined;
    }
    return written;
  }

  /*
  FNXC:WorkflowPlanningArtifactProof 2026-12-19-09:25 (RUFU-651 Step 4):
  The on-disk PROMPT.md state for the stuck-exhaustion evidence record. This is a SEPARATE read
  from the shipped draft reader on purpose: readNonEmptyPromptDraft collapses "seed" and
  "missing/empty" into undefined (the RUFU-562 guard) and must stay byte-identical, while the
  exhaustion record needs the distinction — so it classifies the raw content with the same shared
  predicate (isUnplannedSeedPrompt) the guard uses. A read failure that is not ENOENT resolves to
  "unreadable": absence of evidence is never recorded as proof of absence.
  */
  private async readPromptArtifactStateForStuckExhaustion(
    task: Task,
  ): Promise<"seed" | "missing-or-empty" | "draft-present" | "unreadable"> {
    const promptPath = join(this.rootDir, ".fusion", "tasks", task.id, "PROMPT.md");
    const content = await readFile(promptPath, "utf-8").catch((err: unknown) => {
      const code = err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : undefined;
      return code === "ENOENT" ? "" : null;
    });
    if (content === null) return "unreadable";
    if (!content.trim()) return "missing-or-empty";
    return isUnplannedSeedPrompt(content, task.id, task.title, task.description) ? "seed" : "draft-present";
  }

  /*
  FNXC:TriageStuckKill 2026-11-11-01:05 (RUFU-562):
  Deliberately WITHOUT the seed guard that `readNonEmptyPromptDraft` now applies. A seed is only ever written
  to PROMPT.md — `createTask`'s bootstrap stub and `refineTask`'s seed both go through that file and neither
  ever touches the `plan` task document — so any non-empty plan document is content a planner actually
  authored, and treating it as "no draft" would discard real work on the cold-retry path.
  */
  private async readNonEmptyPlanDocument(taskId: string, context: string): Promise<string | undefined> {
    /*
    FNXC:Triage 2026-06-27-16:18:
    Some triage agents persist the draft through fn_task_document_write key="plan" before PROMPT.md exists. Stuck re-queue must still resume from that non-empty plan document when the file draft is absent, while preserving PROMPT.md as the preferred executable draft when both are present.
    */
    const readTaskDocument = (this.store as unknown as { getTaskDocument?: (taskId: string, key: string) => Promise<{ content?: unknown } | null> }).getTaskDocument;
    if (typeof readTaskDocument !== "function") {
      return undefined;
    }
    const document = await readTaskDocument.call(this.store, taskId, "plan").catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${taskId}: failed to read plan task document during ${context}: ${msg}`);
      return null;
    });
    const content = typeof document?.content === "string" ? document.content : "";
    return content.trim().length > 0 ? content : undefined;
  }

  private async readNonEmptyPlanningDraft(task: PlanningDraftSubject, context: string): Promise<{ content: string; source: "prompt" | "plan-document" } | undefined> {
    const promptDraft = await this.readNonEmptyPromptDraft(task, context);
    if (promptDraft) {
      return { content: promptDraft, source: "prompt" };
    }
    const planDocument = await this.readNonEmptyPlanDocument(task.id, context);
    return planDocument ? { content: planDocument, source: "plan-document" } : undefined;
  }

  private async handleStuckAbortRequeue(task: Task, context: "in-loop" | "catch"): Promise<void> {
    /*
    FNXC:Triage 2026-06-27-00:00:
    A stuck-killed planning session that already wrote a usable PROMPT.md or plan task document must resume in revision mode on the next poll, not re-triage from scratch. Reuse stuckKillCount and maxStuckKills for the triage retry budget so repeated stuck resumes escalate to manual intervention instead of looping forever.

    FNXC:TriageStuckKill 2026-07-18-21:05:
    Do not invalidate an already-approved plan. Finalize clears `status` to null before Plan
    Review, so a stuck-kill mid-review used to skip recoverApprovedTask (which required
    status:"planning") and force needs-replan — even when Plan Review had just APPROVEd and
    the card was about to move to todo. That left the scheduler holding an "unplanned" todo
    card until a second planner rewrote PROMPT.md (FN-1312). If Plan Review already passed
    or a valid draft exists after the early status clear, complete the handoff instead of
    replan-invalidating.

    FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
    The stuck-kill counter is CHARGED BY THE DETECTOR, ON EVERY LANE, BEFORE the stuck
    notification fires (chargeStuckKillBudget in healing/stuck-kill-budget.ts). Every branch here
    therefore READS the already-charged count instead of incrementing it: this function no longer
    writes stuckKillCount anywhere. The escalation point, the exhaustion sentence, and the
    triage-owned park are unchanged — one charge per kill on both lanes (no double-charge), the
    same escalation count, and a card that mixes planning and execution stalls now shares one
    streak. This is also what stops the planning-lane escalation from racing the detector's own
    execution-lane park: both consumers read one counter that only one seam writes.
    */
    const freshTask = await this.store.getTask(task.id).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: failed to refresh task during stuck-detector ${context} cleanup: ${msg}`);
      return task;
    });
    // The count this kill was charged with. The detector charged it before notifying, so this is
    // a read of the shared budget, never a second increment (RUFU-901).
    const chargedStuckKillCount = freshTask.stuckKillCount ?? task.stuckKillCount ?? 0;

    /*
    FNXC:TriageStuckKill 2026-07-18-21:05:
    If finalize is still running Plan Review after the main session was killed, leave the
    card alone — the in-flight finalize owns the handoff. Setting needs-replan here races
    the APPROVE path and strands the card unplanned in todo.
    */
    if (this.finalizing.has(task.id) || (this.activeSubagentSessions.get(task.id)?.size ?? 0) > 0) {
      planLog.log(
        `${task.id} killed by stuck detector during Plan Review/finalize — deferring requeue to the in-flight handoff (${context}, charged kill count ${chargedStuckKillCount})`,
      );
      return;
    }

    /*
    FNXC:TriageStuckKill 2026-07-18-22:30:
    Finalize can succeed (move to todo + clear status) and clear `finalizing` before the
    outer stuckAborted catch runs — e.g. dispose of an already-killed main session throws
    after handoff. Recovery then fails (column is no longer triage) and the draft path
    would write needs-replan, re-stranding an approved plan (Greptile P1 on PR #2326).

    FNXC:TriageStuckKill 2026-07-18-22:50:
    Do NOT treat every `todo` card as released. Plan-in-place workflows plan inside `todo`
    with status:"planning"/"needs-replan"; those must still requeue (CodeRabbit on PR #2326).
    hasAdvancedPastPlanning covers execution columns and released todo (steps/worktree).
    Released handoffs with status cleared but no steps yet are also preserved: todo without
    a planning-stage status means the scheduler can claim the card.
    */
    const planningStageStatus =
      freshTask.status === "planning"
      || freshTask.status === "needs-replan"
      || freshTask.status === "plan-review-unavailable";
    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-11:50 (fleet — replan-target cluster):
    RESOLVED ONCE, ASYNCHRONOUSLY, and fed to every lane question in this block.

    The previous line called `resolvePlannerLanes`, the SYNC twin, which reads
    `store.resolveTaskWorkflowIrSync` — and that returns the DEFAULT workflow IR for every task under
    PostgreSQL. So `releasedToTodo` compared against `todo` on every board regardless of vocabulary:
    a conversion in shape only. This method is already `async`, so the async resolver applies with no
    restructuring, and the same answer supplies `hasAdvancedPastPlanning`'s planner, merged-planning
    and forward-lane arguments rather than letting each fall back to its legacy default.
    */
    const plannerLanes = await resolvePlannerLanesForTaskAsync(this.store, freshTask.id);
    const releasedToTodo = freshTask.column === plannerLanes.hold && !planningStageStatus;
    if (
      hasAdvancedPastPlanning(freshTask, plannerLanes.intake, {
        mergedPlanningColumn: plannerLanes.hold,
        lanes: plannerLanes,
      })
      || releasedToTodo
    ) {
      planLog.log(
        `${task.id} killed by stuck detector after planning handoff completed (column=${freshTask.column}, status=${freshTask.status ?? "null"}) — preserving released state (${context}, charged kill count ${chargedStuckKillCount})`,
      );
      return;
    }

    const recovered = await this.recoverApprovedTask(freshTask).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: planning recovery failed during stuck-detector ${context} cleanup: ${msg}`);
      return false;
    });
    if (recovered) {
      return;
    }

    const maxStuckSettings = await this.store.getSettings().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: failed to read maxStuckKills during stuck-detector ${context} cleanup, using default 6: ${msg}`);
      return {} as Settings;
    });
    const maxKills = Math.max(1, maxStuckSettings.maxStuckKills ?? 6);
    const draft = await this.readNonEmptyPlanningDraft(freshTask, `stuck-detector ${context} cleanup`);

    if (chargedStuckKillCount >= maxKills) {
      /*
      FNXC:TriageStuckKill 2026-11-11-01:35 (RUFU-562):
      The sentence names its own remedy. Across 5 projects, 21 cards reached this park and the message told an
      operator nothing actionable - "paused for manual intervention" while the only action the board offers
      (Retry) silently failed to release them, because Retry zeroed `stuckKillCount` but the pause reason was
      not in `buildAutoPauseClearPatch`'s allow-list, and a paused card is inadmissible to planning.
      Naming Retry here is honest only because that allow-list entry landed in the same change.
      */
      const exhaustedError = `STUCK_LOOP_EXHAUSTED: triage stuck detector killed ${task.id} ${chargedStuckKillCount}/${maxKills} times without planning completion; the card is parked. Retry it (the board's Retry button, or the CLI "fn task retry ${task.id}") to clear the stuck-kill budget, lift this park, and re-seed planning.`;
      planLog.error(exhaustedError);
      await this.store.logEntry(task.id, exhaustedError).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        planLog.warn(`${task.id}: failed to log stuck-loop exhaustion: ${msg}`);
      });
      /*
      FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
      The park patch no longer carries stuckKillCount: the shared charge seam already wrote the
      charged value before the notification, and a second writer here would be the one path that
      could double-charge. Everything else — the sentence, the pause reason, and
      pausedByAgentId "triage" — is unchanged, so the planning lane keeps its own escalation
      authority and exactly one writer can park a planning card.
      */
      await this.store.updateTask(task.id, {
        status: "failed",
        error: exhaustedError,
        paused: true,
        pausedReason: STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
        pausedByAgentId: "triage",
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        planLog.warn(`${task.id}: failed to persist stuck-loop exhaustion during stuck-detector ${context} cleanup: ${msg}`);
      });
      /*
      FNXC:WorkflowPlanningArtifactProof 2026-12-19-09:25 (RUFU-651 Step 4):
      The park recorded ONLY the kill budget. The production cards behind this gap parked with
      PROMPT.md byte-identical to the create-time seed and no record naming the artifact, so the
      operator could not tell a specless card from a planner that kept dying on a real spec. The
      shipped seed guard above stays byte-identical; this arm adds the evidence the park was
      missing: when the on-disk artifact is provably a seed or missing/empty, one History line
      names PROMPT.md and the state (the card surface — no board surface reads run-audit), and one
      bounded task:required-artifact-missing row carries the ids/keys. The error sentence, the
      pause fields and the shipped guard are unchanged; a draft-present or unreadable artifact
      emits no record (absence of evidence is never proof of absence).
      */
      const artifactState = await this.readPromptArtifactStateForStuckExhaustion(freshTask);
      if (artifactState === "seed" || artifactState === "missing-or-empty") {
        const evidence = artifactState === "seed"
          ? "Stuck-loop exhaustion root cause: PROMPT.md is still the unplanned seed — the planner never wrote a specification."
          : "Stuck-loop exhaustion root cause: PROMPT.md is missing or empty — the planner never wrote a specification.";
        await this.store.logEntry(task.id, evidence).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          planLog.warn(`${task.id}: failed to log stuck-loop exhaustion artifact evidence: ${msg}`);
        });
        await emitBoundedRunAudit(this.store, {
          taskId: task.id,
          agentId: "triage",
          runId: generateSyntheticRunId("required-artifact-missing", task.id),
          domain: "database",
          mutationType: "task:required-artifact-missing",
          target: task.id,
          metadata: {
            taskId: task.id,
            artifactKeys: ["PROMPT.md"],
            owner: "planning",
            source: "stuck-detector-exhaustion",
            action: "parked-failed",
            attempt: chargedStuckKillCount,
            maxAttempts: maxKills,
            artifactState,
          },
        });
      }
      return;
    }

    if (draft) {
      const sourceLabel = draft.source === "prompt" ? "PROMPT.md draft" : "plan task document";
      planLog.log(`${task.id} killed by stuck detector — requeueing to resume existing ${sourceLabel} (${chargedStuckKillCount}/${maxKills})`);
      /*
      FNXC:TriageStuckKill 2026-11-11-02:00 (RUFU-562):
      Armed with the charged kill count (a read of the shared budget since RUFU-901, not a second
      increment), before the status write, so the slot is released on the same path that re-queues
      the card. The exhaustion park above deliberately arms nothing: a parked card is `paused`,
      which already counts zero toward the running-agent cap, and arming a cooldown on a card only
      an operator can release would hide it behind a timer nobody is waiting on.
      */
      recordStuckRequeueCooldown(task.id, chargedStuckKillCount);
      await this.store.logEntry(task.id, TRIAGE_STUCK_RESUME_LOG_ACTION, TRIAGE_STUCK_RESUME_FEEDBACK).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        planLog.warn(`${task.id}: failed to log stuck-resume feedback: ${msg}`);
      });
      await this.store.updateTask(task.id, {
        status: "needs-replan",
      }).catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        planLog.warn(`${task.id}: failed to restore status to 'needs-replan' during stuck-detector ${context} cleanup: ${msg}`);
      });
      return;
    }

    /*
    FNXC:TriageStuckKill 2026-11-11-01:30 (RUFU-562):
    One sentence for every non-resumable artifact shape, and it now states WHICH shapes it covers. The old
    wording said only "clearing status for cold retry", which was true but incomplete in the way that hid
    this bug: the shape that arrived here most often - a PROMPT.md still carrying the create-time seed - was
    indistinguishable in the log from a card whose file had never been written, while the neighbouring draft
    branch was busy claiming to resume that same seed. The sentence now names the seed explicitly so the log
    line matches the storage state this branch writes (status back to planning-pending, no pause, kill count
    advanced) and so a reader of the production log can tell the two shapes apart.
    */
    planLog.log(`${task.id} killed by stuck detector — no resumable draft (PROMPT.md missing, empty, or still an unplanned seed); clearing status for a fresh planning pass (${chargedStuckKillCount}/${maxKills})`);
    // FNXC:TriageStuckKill 2026-11-11-02:00 (RUFU-562): same release-the-slot rule as the draft branch above.
    recordStuckRequeueCooldown(task.id, chargedStuckKillCount);
    const restoreStatus = (freshTask.status ?? task.status) === "needs-replan" ? "needs-replan" : null;
    await this.store.updateTask(task.id, {
      status: restoreStatus,
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: failed to restore status to '${restoreStatus}' during stuck-detector ${context} cleanup: ${msg}`);
    });
  }

  /**
   * If `newIntervalMs` differs from the currently active timer, restart
   * the `setInterval` so the new cadence takes effect immediately.
   */
  private refreshPollInterval(newIntervalMs?: number): void {
    if (!this.running || !newIntervalMs) return;
    if (newIntervalMs === this.activePollMs) return;

    if (this.pollInterval) {
      clearInterval(this.pollInterval);
    }
    this.activePollMs = newIntervalMs;
    this.pollInterval = setInterval(() => this.poll(), newIntervalMs);
    planLog.log(`Poll interval updated to ${newIntervalMs}ms`);
  }

  /**
   * Discover triage tasks and dispatch `specifyTask()` for each one.
   *
   * **Concurrent dispatch:** `specifyTask()` calls are fired without awaiting,
   * so multiple triage tasks can be specified concurrently (bounded by the
   * shared `AgentSemaphore`). The `polling` re-entrance guard prevents
   * overlapping discovery cycles, but resets as soon as dispatch completes —
   * well before the dispatched tasks finish — so subsequent polls can discover
   * newly arrived triage tasks promptly.
   */
  /**
   * Discover planner-ready work for both direct triage polling and coordinator
   * refresh. Keeping the seed-prompt checks here makes the cross-lane admission
   * union include cards before their planner writes status:"planning".
   */
  private async discoverReadyPlanningTasks(allTasks: Task[], now: number): Promise<Task[]> {
    /*
    FNXC:MergedPlanningColumn 2026-07-28-15:10 (U11):
    Planning discovery has TWO admission rules, and they were selected by hardcoded column id:
    `triage` admitted any card still in the planning stage, `todo` admitted only a card whose
    PROMPT.md still reads as a seed (a planned card in the hold column is waiting for CAPACITY,
    not for planning, and re-specifying it would discard its approved spec).

    Both now select by TRAIT, so a workflow that renames or merges its pre-implementation columns
    keeps both rules. Deleting `triage` from the coding IRs — U11 — would otherwise leave the
    intake rule matching nothing while the hold rule silently became the only one.

    ORDER IS LOAD-BEARING. Under U11 one column carries BOTH `intake` and `hold`, so a card can
    satisfy both rules. Hold is tested FIRST and the branches are mutually exclusive, for two
    reasons: a card would otherwise appear in both lists and be dispatched twice for the same
    planning run, and the hold rule is the NARROWER of the two — applying the intake rule to a
    merged column would re-specify a card that has already been planned and is only waiting for a
    slot. Narrower wins; nothing is admitted that both rules would not admit.

    A card whose workflow cannot be resolved falls back to the legacy ids rather than being
    dropped from discovery entirely — an unplannable card is worse than a conservatively
    planned one, and R11 keeps `todo`/`triage` legal ids for stored rows and custom workflows.

    FNXC:MergedPlanningColumn 2026-07-29-09:20 (PR #2515 review — greptile + coderabbit):
    COST. Resolving a task's lifecycle columns needs its workflow-selection row, i.e. a store
    round-trip. The first cut of this conversion awaited one for EVERY task on the board,
    sequentially, before filtering anything — turning a pure in-memory filter into an O(board)
    serial scan on the triage poll, which is the engine's hottest loop. It scaled with total board
    size instead of with candidate count, so it was worst for exactly the operators with the
    biggest boards.

    Two changes, in order of importance:

    1. FILTER FIRST. Every predicate that needs no store read — processing/live-planning
       membership, pause, the terminal statuses, the recovery backoff, and each branch's own cheap
       precondition — is applied BEFORE any resolution. Only survivors are resolved, so the cost is
       O(candidates), and a board whose cards are overwhelmingly done/in-review/executing pays
       almost nothing.
    2. Resolve the survivors CONCURRENTLY under a bounded window rather than one await at a time,
       so a genuine backlog of candidates costs one bounded batch instead of N serial round-trips.
       Bounded rather than an unbounded Promise.all: this runs against the operator's live database
       and a board-sized fan-out is its own denial of service.

    The IR cache still collapses the parse cost — a board of 400 cards on three workflows reads
    three IRs — and is now shared across the concurrent resolutions rather than a serial loop.
    */
    const irCache = new Map<string, WorkflowIr>();

    /*
    The store-free half of both admission rules. A card failing this can never be admitted by
    EITHER branch, so it never justifies a workflow-selection read. Kept deliberately in sync with
    the two filters below — anything cheap that appears there should appear here.
    */
    const couldBeCandidate = (t: Task): boolean => {
      /*
      FNXC:SlaveLaneScope 2026-12-10-01:30 (RUFU-1412):
      A slave engine plans ONLY tasks explicitly routed to itself. Measured on the shared database
      2026-12-10 the slave's triage polled every planning-stage card on the board and fired
      planning claims at them every cycle ("Specifying RUFU-<unrouted>" + "planning claim skipped");
      the central's live-row guard stopped the double work, but the polls and claims were pure
      contention and DB load. The scheduler already defers an unrouted WIP crossing (slave scope);
      this is the planning lane's half of the same contract. Ownership is the first screen because
      it is store-free and the cheapest; a master keeps every candidate exactly as before.
      */
      if (!isTaskRoutedToThisNode(t)) return false;
      if (this.processing.has(t.id) || this.hasLivePlanningWork(t.id) || t.paused) return false;
      /*
      FNXC:OperatorClosurePark 2026-11-20-16:38 (RUFU-648):
      A terminal-until-human park is screened HERE, in the store-free half of both admission rules, so
      both eligible-column filters below inherit the gate from one line - the same precedent the two
      cooldown probes immediately beneath it follow.

      `t.paused` above already refuses this card, and that is exactly why it is not sufficient. The
      premise this card removes is a row whose pause mirror was cleared while its fence survived; on such
      a row `paused` answers false and planning re-admits a card whose work has already landed. Measured
      on the eight cards that motivated this: 1,744-2,038 agent-log rows each, and one of them was
      re-planned 63 times IN ADDITION to the 368 rows its branch already carried, because the replan
      agent ran after the spec had already landed. The fence field is the source of truth; the pause flag
      is a mirror of it, and a mirror is what the loop was reading.
      */
      if (isOperatorClosureDisposition(t)) return false;
      if (t.status === "awaiting-approval" || t.status === "failed" || t.status === "stuck-killed") return false;
      if (t.nextRecoveryAt && new Date(t.nextRecoveryAt).getTime() > now) return false;
      /*
      FNXC:WorkflowAgentRouting 2026-09-23-09:10:
      A planning hold (`role-pool-exhausted`, `named-principal-unavailable`, a capacity refusal) parks the card
      on `needs-replan`, and that status write wakes an immediate re-poll that re-admitted the card at once:
      observed as a card re-specified every ~3s for days, each pass appending a "Planning held" log entry and
      pinning the engine's main thread. Honor the same cooldown ladder the executor uses for graph-node holds,
      so a hold that only operator action can clear is re-checked at 15s doubling to 5min instead.
      */
      if (getActivePrincipalHoldCooldown(t.id)) return false;
      /*
      FNXC:TriageStuckKill 2026-11-11-02:00 (RUFU-562):
      A card the stuck watchdog just killed may not re-take a planning slot until its backoff lapses. This is
      the throughput half of the fix: the production measurement was a doomed card holding one of
      `maxConcurrent=2` slots for its whole ~53-minute kill window while `eligible=1 [AIWO-148]` waited
      behind it, and a kill that re-admits instantly releases the slot back to the very card it just killed.
      Consulted HERE, beside the principal-hold probe, so both eligible-column filters below inherit the gate
      from the single store-free screen - the same precedent one line above.

      FNXC:TriageStuckKill 2026-11-11-02:20 (RUFU-562):
      The card's own current kill count rides along, so an operator Retry (which zeroes it through the shared
      retry patch) releases the gate on the very next poll instead of waiting out a window the Retry had just
      made stale.
      */
      if (isStuckRequeueCoolingDown(t.id, t.stuckKillCount)) return false;
      const couldBeIntake = isTaskStillInPlanningStage(t) && !this.advancedRecoveryReservations.has(t.id);
      const couldBeHold = t.status !== "planning";
      return couldBeIntake || couldBeHold;
    };

    const candidates = allTasks.filter(couldBeCandidate);
    /*
    FNXC:TriageSelectionPrefill 2026-11-05-23:31 (RUFU-584 slice 2):
    The window loop below resolves each candidate's workflow IR, and an IR resolution starts by reading that
    card's `task_workflow_selection` row. Passing only `irCache` collapses the PARSE cost across cards that
    share a workflow, but the selection row is keyed by TASK, so it stayed one read per candidate per poll —
    on the engine's hottest loop, with the candidate set being exactly the planning backlog a throttled board
    grows (RunFusion carried 203 cards on `plan-no-admission` while measuring).

    Named by runtime stack samples, not inferred: after the review-sweep fix, the surviving selection reads
    resolved through `resolveWorkflowIrForTask < (anon)` at the window loop, and the read-attribution seam
    still reported ~100 000 singular reads per 5-minute window — the same band as before the sweep fix,
    which is how we learned the sweep was a layer on top of this rather than the demand itself.

    One batched read for the candidate ids, threaded through the same call, so the pass pays one round trip
    instead of N. This mirrors `listTasks`, which hoists its prefetch out of the lane-resolution block for the
    identical reason, and the review sweep's post-RUFU-584 prefill. `prefetchWorkflowSelections` tolerates a
    store without the batch API by reporting the ids as singles, so behavior is unchanged there.
    */
    const selectionCache: WorkflowSelectionCache = new Map();
    await prefetchWorkflowSelections(this.store, candidates.map((candidate) => candidate.id), selectionCache);
    for (const candidate of candidates) {
      if (isFastExecutionMode(candidate)) void this.recordFastLanePlanningSkip(candidate);
    }
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-29-18:40 (U11 — STALL 3):
    Resolves the IR ONCE per candidate and derives both the lifecycle roles and the
    DECLARED column ids from it. Previously this called `resolveTaskLifecycleColumns`,
    which returns roles only; the declared set is what the undeclared-column rescue
    below needs, and taking it from the same resolution keeps the cost identical
    (same call, same `irCache`, same bounded window) rather than adding a read.
    */
    const lifecycleByTaskId = new Map<string, { intake?: string; hold?: string; declared: ReadonlySet<string>; manualIntake?: boolean }>();
    const RESOLUTION_CONCURRENCY = 8;
    for (let offset = 0; offset < candidates.length; offset += RESOLUTION_CONCURRENCY) {
      const window = candidates.slice(offset, offset + RESOLUTION_CONCURRENCY);
      const resolved = await Promise.all(
        window.map(async (t) => {
          try {
            const ir = await resolveWorkflowIrForTask(this.store, t.id, irCache, selectionCache);
            const roles = resolveLifecycleColumns(ir);
            const columns = (ir as { columns?: Array<{ id: string; traits?: Array<{ trait: string; config?: Record<string, unknown> }> }> }).columns ?? [];
            /*
            FNXC:ManualIntakeAdmission 2026-07-31-04:20:
            The intake trait's `autoTriage: false` comes from the SAME resolution, not a second read —
            it is the only durable signal that separates a parked card from one an operator released.
            */
            const intakeTraitConfig = columns
              .find((column) => column.id === roles?.intake)
              ?.traits?.find((trait) => trait.trait === "intake")
              ?.config;
            return {
              ...roles,
              declared: new Set(columns.map((c) => c.id)),
              manualIntake: intakeTraitConfig?.autoTriage === false,
            };
          } catch {
            return undefined;
          }
        }),
      );
      window.forEach((t, index) => {
        lifecycleByTaskId.set(
          t.id,
          resolved[index] ?? { intake: "triage", hold: "todo", declared: new Set<string>() },
        );
      });
    }

    // An unresolved task id means the card was filtered out before resolution, so it is not a
    // candidate and both predicates are correctly false for it.
    const isAtHoldColumn = (t: Task): boolean => lifecycleByTaskId.get(t.id)?.hold === t.column;
    /*
    FNXC:ManualIntakeAdmission 2026-07-31-04:25 (live bug — FN-7596's rule was broken by the trait conversion):
    A MANUAL intake (`autoTriage: false`) is never auto-admitted. Coding (Ideas) exists so an operator
    can park a card without the engine planning it; the operator promotes it into Planning when ready.

    HOW IT BROKE. The rule used to be enforced accidentally, by this predicate naming `triage`: an
    `ideas` card matched no branch. Converting the predicate to resolve intake BY TRAIT made `ideas`
    the resolved intake column for that workflow — so discovery started specifying parked ideas. The
    conversion widened admission, which is the same shape as every other half-conversion in this
    program: the guard became correct in vocabulary and wrong in effect.

    ITS GUARDING TEST COULD NOT CATCH IT. `triage.test.ts`'s "excludes a parked ideas-column task"
    uses a mock store with no workflow readers, so lifecycle resolution falls back to
    `triage`/`todo` and an `ideas` card matches neither branch — it passes for a reason unrelated to
    the rule, and kept passing after the rule broke. Its own comment still describes the old
    mechanism ("which only matches column === triage"), which is the tell.

    The hold branch is deliberately NOT gated on this: a card in the hold column was RELEASED there,
    by an operator or by finalize, and a manual intake says nothing about a card that already left it.
    */
    const isAtIntakeColumn = (t: Task): boolean => {
      const lifecycle = lifecycleByTaskId.get(t.id);
      if (lifecycle?.intake !== t.column) return false;
      return lifecycle.manualIntake !== true;
    };
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-29-18:40 (U11 — STALL 3):
    A card in a column its OWN workflow does not declare is unowned by construction:
    no lane's rules apply to it, so no sweep claims it.

    #2515 created a population of exactly these. It removed `triage` from the default
    lineage while leaving the id legal for stored rows, and shipped no migration — so
    every project upgrading has cards sitting in a column their workflow no longer
    knows about. Both role checks above miss them (a default card's `intake` and
    `hold` are BOTH `todo`), and the rebound paths that could move them are all
    triggered by ACTIVE work, which a parked card has none of. Discovery admitted
    nothing and the card sat until an operator dragged it by hand.

    Admitting it to PLANNING heals it without a data migration: it gets planned, and
    finalize releases it to the workflow's hold column, re-homing the row as a side
    effect of ordinary work.

    An EMPTY declared set means the IR could not be resolved (or is column-less v1) —
    that is ignorance, not evidence of strandedness, so it must never trigger the
    rescue. Requiring a non-empty set keeps an unresolvable workflow behaving exactly
    as before.

    NARROWED to the LEGACY LIFECYCLE IDS, and this is the load-bearing half. "Any
    undeclared column" is too broad: a card can also sit in a column its workflow
    genuinely owns while the SELECTION fails to resolve, and then the resolved
    default IR does not declare that column either. The first version of this rescue
    re-specified a parked Coding (Ideas) `ideas` card for exactly that reason, which
    breaks FN-7596's manual-intake rule — an ideas card is promoted by an OPERATOR,
    never auto-planned. `triage.test.ts` caught it.

    So the rescue is scoped to the population a lineage change can actually strand: a
    card resting on a legacy PRE-IMPLEMENTATION id that its own workflow no longer
    declares. A workflow-specific column name is never rescued, which is the
    difference between healing #2515's orphans and second-guessing a workflow about
    its own board.
    */
    const isAtUndeclaredColumn = (t: Task): boolean => {
      const declared = lifecycleByTaskId.get(t.id)?.declared;
      if (declared === undefined || declared.size === 0) return false;
      return LEGACY_PLANNER_COLUMN_IDS.has(t.column) && !declared.has(t.column);
    };

    const eligibleTriageTasks = candidates.filter(
      // `!isAtHoldColumn` keeps the two branches disjoint for a merged intake+hold column.
      /* `isTaskStillInPlanningStage` is what keeps the rescue narrow: a card that
         advanced past planning in an undeclared column stays with self-healing's
         advanced-recovery sweep instead of being re-specified here. */
      /* `t.userPaused !== true` is explicit rather than inherited from `t.paused`.
         The ratified safeguard is that a user-paused card's lifecycle state is never
         MUTATED, and planning a card mutates it. `couldBeCandidate` screens only
         `paused`, so a row carrying `userPaused` without `paused` slipped through —
         invisible before this change (an undeclared-column card was admitted by
         nothing at all) and reachable the moment the rescue widens admission. */
      (t) => !isFastExecutionMode(t)
        && ((isAtIntakeColumn(t) && !isAtHoldColumn(t)) || isAtUndeclaredColumn(t))
        && t.userPaused !== true
        && isTaskStillInPlanningStage(t)
        && !this.advancedRecoveryReservations.has(t.id)
        && !this.processing.has(t.id) && !this.hasLivePlanningWork(t.id) && !t.paused
        && t.status !== "awaiting-approval" && t.status !== "failed" && t.status !== "stuck-killed"
        && !(t.nextRecoveryAt && new Date(t.nextRecoveryAt).getTime() > now),
    );
    const eligibleTodoTasksRaw = candidates.filter(
      (t) => !isFastExecutionMode(t)
        && isAtHoldColumn(t) && !this.processing.has(t.id) && !this.hasLivePlanningWork(t.id) && !t.paused
        && t.status !== "awaiting-approval" && t.status !== "failed" && t.status !== "stuck-killed"
        && t.status !== "planning"
        && !(t.nextRecoveryAt && new Date(t.nextRecoveryAt).getTime() > now),
    );
    const eligibleTodoTasks: Task[] = [];
    for (const todoTask of eligibleTodoTasksRaw) {
      if (todoTask.status === "needs-replan") {
        eligibleTodoTasks.push(todoTask);
        continue;
      }
      /*
      FNXC:CodingIdeasWorkflow 2026-07-25-11:20:
      A MISSING PROMPT.md means unplanned, so the card is admitted for planning rather than
      dropped. Previously any read failure hit a silent `catch {}` that deferred to "scheduler
      filesystem validation" — but the scheduler's filter KEEPS a candidate whose prompt it cannot
      read, so a card with no PROMPT.md was invisible to planning while still visible to dispatch,
      and produced no log line in either lane. Planning regenerates the spec, which is the correct
      recovery for both plan-in-place (Ideas) cards and a normal-workflow card whose spec vanished.
      Only ENOENT is treated as unplanned; a genuine read fault (permissions, a directory in the
      file's place) still skips the card, but now says so in the log instead of vanishing.
      */
      /*
      FNXC:CodingIdeasWorkflow 2026-07-26-15:30:
      Shared with the `GET /api/tasks` `awaitingPlanning` enrichment that drives the
      "Queued to plan" / "Ready" badge pair, so the board cannot label a card's wait differently
      from the lane that actually decides it. The three clauses of `isTaskAwaitingPlanning` are
      exactly this loop's three branches: the `needs-replan` early-continue above, this content
      check, and the ENOENT branch below (the helper's `null` case).
      */
      try {
        const promptPath = join(this.rootDir, ".fusion", "tasks", todoTask.id, "PROMPT.md");
        const content = await readFile(promptPath, "utf-8");
        if (isTaskAwaitingPlanning(todoTask, content)) {
          eligibleTodoTasks.push(todoTask);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          planLog.warn(
            `${todoTask.id}: PROMPT.md is missing — treating as unplanned and admitting it for planning`,
          );
          eligibleTodoTasks.push(todoTask);
        } else {
          planLog.warn(
            `${todoTask.id}: PROMPT.md unreadable (${(err as NodeJS.ErrnoException)?.code ?? "unknown"}) — ` +
            "skipping planning discovery for this poll",
          );
        }
      }
    }
    /*
    FNXC:TaskQueueOrder 2026-12-13-05:20 (RUFU-1042):
    Planning discovery had its OWN private ordering — raw `Date.parse(createdAt)` with a numeric-id
    tiebreak — while execution admission ranks the same cards through `compareAdmissionCandidates`
    (concurrency.ts), which delegates to the single queue authority `compareTasksByQueueOrder`.
    The asymmetry meant an operator Boost moved a card to the head of every reported surface except
    the one that decided: the `task:plan-admission-throttled` report, its History mirror and the
    stall episode are written from THIS list's order, so a boosted card could be first on the board
    and last in the engine's own answer to "who is waiting to be planned". core's invariant is one
    queue, one comparator, and a lane that grew a second one is a bug — this line was that bug.

    The substitution changes ONLY the ordering of the eligible set, never its membership: every
    filter and branch above is untouched, and the coordinator still re-ranks admitted candidates
    through `compareAdmissionCandidates` before dispatch. The RUFU-526 display ladder stays a
    presentation term and is deliberately NOT consulted here (see the engine guard, which forbids
    naming that ladder in this package's production code); no boost scope option is passed, so the
    workflow-identity clause of `resolveEffectiveQueueBoost` is skipped exactly as the admission
    mirror skips it — the two lanes agree by construction.
    */
    return sortTasksByQueueOrder([...eligibleTriageTasks, ...eligibleTodoTasks]);
  }

  /**
   * Run a planning-discovery poll now instead of waiting for the next timer tick.
   *
   * FNXC:CodingIdeasWorkflow 2026-07-25-11:20:
   * Requirement: starting a task must begin planning immediately, not "within 15 seconds".
   * The Start affordance on an intake (Ideas) card performs a bare column move — there is no
   * dispatch call in that path — so planning only began when the next `setInterval` tick happened
   * to fire. The store-event wake (taskColumnWakeHandler) is the primary caller.
   *
   * Contract: advisory and idempotent. It never plans a task by itself, it only advances WHEN the
   * existing poll runs — every pause, seed-prompt, dependency, and concurrency gate still applies,
   * so a nudge on a capacity-blocked card is a no-op rather than an admission bypass. Returns false
   * when the processor is not running.
   *
   * FNXC:EventDrivenDispatch 2026-09-18-00:40:
   * FN-519 — no time window. The pass is opened in a microtask so a burst of moves published in the
   * same turn still produces ONE pass, while a single Start is no longer charged a deliberate
   * 150 ms before anything looks at the card. The microtask (rather than a synchronous call) also
   * preserves the existing ordering contract: a caller inside a store emit or a release `finally`
   * finishes returning capacity before dispatch begins.
   */
  requestImmediatePoll(): boolean {
    if (!this.running) return false;
    // A poll is mid-flight: it may already have read the task list, so remember to re-poll after.
    if (this.pollInFlight) {
      this.nudgeDuringPoll = true;
      return true;
    }
    if (this.nudgePending) return true; // Already coalescing a burst of moves into one pass.
    this.nudgePending = true;
    const generation = this.nudgeGeneration;
    queueMicrotask(() => {
      // A stop() (or a restart) between publication and drain invalidates this wake outright.
      if (generation !== this.nudgeGeneration || !this.running) return;
      this.nudgePending = false;
      void this.poll();
    });
    return true;
  }

  /*
  FNXC:ConcurrencyAdmission 2026-08-28-21:44:
  Every admitted planning promise, including work selected through the durable coordinator provider, returns shared project capacity when it settles. Attach one common completion chain at both admission surfaces so success, rejection, and every pre-session early return immediately pull queued planning work and nudge execution rather than waiting for a timer.
  */
  /*
  FNXC:FastLane 2026-08-29-02:55:
  Fast tasks intentionally carry only the operator's bootstrap request, so planning discovery and
  direct planner admission must record one durable explanation instead of opening a specification
  session or producing a log entry on every poll.
  */
  private async recordFastLanePlanningSkip(task: Pick<Task, "id">): Promise<void> {
    if (this.fastLanePlanningSkipLogged.has(task.id)) return;
    this.fastLanePlanningSkipLogged.add(task.id);
    const message = "Fast mode intentionally skips specification planning";
    planLog.log(`${task.id}: ${message}`);
    await this.store.logEntry(task.id, message).catch(() => undefined);
  }

  /*
  FNXC:WorkflowAgentRouting 2026-09-23-09:10:
  Records a planning hold on the shared principal-hold ladder and logs it once per distinct reason. The ladder
  gates rediscovery (see `couldBeCandidate`); logging every repeat is what grew a held card's activity log by
  tens of thousands of identical entries, and every later read of that card paid for them.
  */
  private async recordPlanningHold(taskId: string, reason: string): Promise<void> {
    const { attempt, repeated } = recordPrincipalHoldBackoff(taskId, reason);
    if (repeated) {
      planLog.debug(`${taskId}: planning still held (${reason}), attempt ${attempt}`);
      return;
    }
    await this.store.logEntry(taskId, `Planning held: ${reason}`);
  }

  private startAdmittedPlanning(task: Task): void {
    void this.specifyTask(task)
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        planLog.error(`${task.id}: admitted planning promise rejected:`, error);
        /*
        FNXC:PlanningAdmission 2026-10-04-15:00:
        A rejected planner has already returned its concurrency slot. Wake waiting planning and
        execution immediately rather than serializing the wake behind a best-effort failure park;
        a slow or failing diagnostic write must not strand ready work. Contain that detached write
        so its own failure never becomes an unhandled rejection.
        */
        void this.parkPlanningRecoveryWriteFailure(task, message, error).catch((writeError: unknown) => {
          planLog.warn(`${task.id}: planning recovery write could not be parked: ${writeError instanceof Error ? writeError.message : String(writeError)}`);
        });
      })
      /*
      FNXC:EventDrivenDispatch 2026-09-18-00:40:
      FN-519 — this `finally` runs after `specifyTask` has fully settled, INCLUDING its own
      finally block: the planning work item is terminal, capacity is returned, and the task is out
      of `processing`/`coordinatorAdmittedTaskIds`. That ordering is what makes the release signal
      safe to act on — a subscriber that clears the `planner-live` deferral here cannot have the
      re-dispatched review meet the same live planner again. Rejections release too (a parked
      planner still returned its slot).
      */
      .finally(() => this.notifyPlanningSlotReleased(task.id));
  }

  /*
  FNXC:ConcurrencyAdmission 2026-08-28-21:24:
  A settled planning promise returns shared project capacity. Pull the next queued planning card immediately and nudge execution at that event rather than waiting for a timer; this is advisory only, so the next poll still applies pause, seed-prompt, dependency, worktree, and admission-coordinator gates.
  */
  private notifyPlanningSlotReleased(taskId?: string): void {
    if (!this.running) return;
    this.requestImmediatePoll();
    try {
      this.options.onPlanningSlotReleased?.(taskId);
    } catch (error) {
      planLog.warn(`Planning-slot release listener failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * FNXC:TriagePollWatchdog 2026-08-01-01:25: a poll whose progress has been frozen past this long is
   * treated as hung and the guard is forced open loudly. Kept as the FUSE, not the mechanism: the
   * deterministic release below pre-empts it whenever a pass stops marking progress at its own deadline.
   */
  private static readonly POLL_WATCHDOG_MS = 120_000;

  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  The pass deadline is the deterministic release: at this age the CLAIMER revokes the wedged pass's
  write authority and proceeds, instead of waiting to burn the watchdog. It sits deliberately between
  the two bounds that already exist: above the coordinator's 30 s bounded admission wait (a poll whose
  legs all time out honestly is still allowed to finish), and below POLL_WATCHDOG_MS so the fence fires
  before the fuse. A pass still marking progress is never revoked for being slow — see SingleFlightGuard.
  */
  private static readonly POLL_PASS_DEADLINE_MS = 75_000;

  /**
   * FNXC:DuplicateIntake 2026-07-26-10:40:
   * How much of the planner's visible reply is retained for duplicate-verdict recovery. The marker
   * convention places the verdict in the closing summary, so a tail is sufficient and keeps a long
   * planning run from accumulating every streamed token in memory.
   */
  private static readonly SESSION_TEXT_TAIL_CHARS = 4000;

  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  The re-entrance decision is now `runGuardedPass`'s, and it has three dispositions where the old guard
  had two. A pass with a live owner that is still making progress drops, exactly as before, because a
  poll genuinely in flight is normal for seconds. A pass whose PROGRESS has been frozen past
  POLL_WATCHDOG_MS logs the historical watchdog sentence and supersedes it — the fuse. And a pass older
  than its deadline is force-opened DETERMINISTICALLY with its write authority revoked, which is the
  recovery that previously did not exist: the wedged promise may still never settle, and that is now
  allowed.

  FNXC:TriagePollWatchdog 2026-08-01-01:25 (live incident — planning admission silently dead):
  The re-entrance guard made ONE hung poll a PERMANENT silent triage death: `polling` stayed true
  forever, every 15s tick and every task:created wake dropped here without a log line, and new tasks sat
  "Queued to plan" until an unrelated sweep rescued them (observed twice on the live board: 5m50s and
  ~10m admission delays with capacity wide open, both ending in a batch admission the moment something
  else poked the store). Recovering loudly is kept; what changed is that loud recovery is no longer the
  ONLY recovery.
  */
  private async poll(): Promise<void> {
    if (!this.running) return;
    let passRan = false;
    try {
      await runGuardedPass<void>({
        guard: this.pollGuard,
        ownerLabel: "triage-poll",
        deadlineMs: TriageProcessor.POLL_PASS_DEADLINE_MS,
        watchdogMs: TriageProcessor.POLL_WATCHDOG_MS,
        onFuse: ({ stuckMs }) => planLog.warn(
          `triage poll watchdog: previous poll still marked in-flight after ${Math.round(stuckMs / 1000)}s — forcing the guard open so planning admission resumes`,
        ),
        warn: (message) => planLog.warn(message),
        body: (handle) => {
          passRan = true;
          return this.runPollPass(handle);
        },
      });
    } finally {
      /*
      FNXC:CodingIdeasWorkflow 2026-07-25-11:20:
      Replay a nudge that arrived mid-poll. Without this, a move that lands microseconds after the
      poll's listTasks() snapshot is swallowed by the re-entry guard and the operator waits a full
      interval anyway — exactly the symptom the wake exists to remove. Re-entry is bounded: the flag is
      cleared when the replay poll starts, so a nudge storm during a slow poll produces at most one extra
      poll.

      RUFU-593 moved this out of the pass body's `finally` to AFTER the guard is released: replaying inside
      the body meant the replay's own claim saw this same pass still holding the guard, and the wake the
      replay exists to deliver was dropped. It stays a `finally`, and `passRan` is set by the body factory
      rather than read off the outcome, because `runGuardedPass` re-throws a failing poll: a poll that threw
      must still deliver a pending wake, as the pre-refactor `finally` did.
      */
      if (passRan && this.nudgeDuringPoll && this.running) {
        this.nudgeDuringPoll = false;
        this.requestImmediatePoll();
      }
    }
  }

  /** One triage discovery/dispatch pass. `handle` carries this pass's write authority. */
  private async runPollPass(handle: GuardHandle): Promise<void> {
    this.nudgeDuringPoll = false;

    try {
      const settings = await this.store.getSettings();
      this.refreshPollInterval(settings.pollIntervalMs);
      this.pollGuard.markProgress(handle, "settings");

      // Global pause (hard stop): halt all triage activity
      if (settings.globalPause) {
        if (!this.wasGlobalPaused) {
          planLog.log("Global pause active — triage halted");
          this.wasGlobalPaused = true;
        }
        return;
      }
      this.wasGlobalPaused = false;

      // Engine paused (soft pause): halt new triage work, but let agents finish
      if (settings.enginePaused) {
        if (!this.wasEnginePaused) {
          planLog.log(
            "Engine paused — triage halted (in-flight agents continue)",
          );
          this.wasEnginePaused = true;
        }
        return;
      }
      this.wasEnginePaused = false;

      /*
      FNXC:ListTasksDeriveOptOut 2026-09-08-23:08 (RUFU-201 — poll/discovery read):
      The engine's hottest board read. Its consumers are `sweepStalePlanningStatuses`
      (status, id, paused, userPaused, updatedAt, columnMovedAt, column), the live-agent counters
      (column plus `workflowStepResults`, a persisted column the slim projection keeps),
      `pendingSpecifyCount` (status), and `discoverReadyPlanningTasks` — whose audit is on the
      admission-provider refresh above, since it is the same predicate over the same rows. None of
      them reads a derived badge, so `derive: false`.
      */
      // Fetch all tasks (not just triage) to count active agents across columns.
      /* FNXC:TaskLogProjections 2026-10-10-20:15 (RUFU-615): the engine's hottest board read, and the
         audit above names every field its five consumers touch — `log` is not among them. */
      this.pollGuard.markProgress(handle, "board-read");
      const allTasks = await this.store.listTasks({ slim: true, includeArchived: false, derive: false, excludeLog: true });
      const now = Date.now();

      this.pollGuard.markProgress(handle, "stale-planning-sweep");
      await this.sweepStalePlanningStatuses(allTasks, now);

      if (this.options.semaphore) {
        const result = recoverIdleSemaphoreLeakCandidate({
          semaphore: this.options.semaphore,
          tasks: allTasks,
          candidateSinceMs: this.idleSemaphoreLeakCandidateSince,
          inFlightCount: this.processing.size,
          nowMs: now,
        });
        if (result.reconciliation?.changed) {
          planLog.warn(
            `triage: recovered stale semaphore active count ${result.reconciliation.before} -> ${result.reconciliation.after} ` +
            "(semaphore over-held vs persisted+in-flight top-level agent work)",
          );
        }
        this.idleSemaphoreLeakCandidateSince = result.candidateSinceMs;
      }

      this.pollGuard.markProgress(handle, "discovery");
      const triageTasks = await this.discoverReadyPlanningTasks(allTasks, now);

      /*
      FNXC:ConcurrencyAdmission 2026-08-03-12:00:
      FN-8453 removed the separate maxTriageConcurrent pool, and the capacity simplification deleted the orphaned setting it left behind. Planning uses the
      same maxConcurrent live-agent claim as execute/review so a project cannot
      exceed its operator-facing top-level capacity in a different lane.
      */
      const maxConcurrent = fusionCore.resolveMaxConcurrentSetting(settings);
      // processing entries that have not yet written status:"planning" still claim a future slot.
      let pendingSpecifyCount = 0;
      for (const id of this.processing) {
        const row = allTasks.find((t) => t.id === id);
        if (!row || row.status !== "planning") pendingSpecifyCount += 1;
      }
      /*
      FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374):
      ONE proof for this whole poll, shared by the claim, the throttle report's holder list, and the
      per-admission fresh snapshot below. Planning admission is the surface the 2026-09-27 freeze
      actually froze — `Plan throttled by running-agent cap: claimed=2/2, processing=0` repeated
      82 370 times over four cards that owned no checkout — so the planner must not keep charging a
      released slot. `rootDir` is the stable per-project identity this processor already holds.
      */
      const capacityEmptinessProof: CapacityEmptinessProof = { rootDir: this.rootDir, settings };
      /*
      FNXC:CapacityAdmissionSnapshot 2026-10-25-20:41 (RUFU-627 Step 3):
      This throttle evaluation is ONE admission decision over `allTasks`, so its two capacity facts — the
      claimed count and the holder id set the audit row names — now share one pass-scoped cache pair
      instead of each allocating a fresh IR cache and resolving every card's workflow identity per row.
      */
      const admissionPass = await openCapacityAdmissionPass(this.store, allTasks);
      const claimed = await computeTopLevelConcurrencyClaimedFromStore({
        store: admissionPass.store,
        tasks: allTasks,
        pendingSpecifyCount,
        emptinessProof: capacityEmptinessProof,
        caches: admissionPass.caches,
      });
      /*
      FNXC:CapacityModel 2026-07-31-11:10 (PR #2562 review — coderabbit; CORRECTED):
      Capacity is the PROJECT's agent count, full stop. The second term was the
      cross-project host semaphore's AVAILABILITY, which no longer constrains
      admission: permanently Infinity here, so `Math.min` was a no-op keeping a dead
      limiter visible in the arithmetic.

      REMOVED FROM THROTTLE ACCOUNTING, NOT DELETED. An earlier version of this note
      said "nothing wires `options.semaphore` any more", which is false and dangerous
      in a specific way: it reads as permission to delete live coordination code.
      `options.semaphore` is still wired at five call sites — pre-held slot
      registration (`reserve`), the release on drop, the leak-recovery path, and the
      two admission-reservation hand-offs. Only its use as an ADMISSION LIMIT is gone.
      */
      /*
      FNXC:CapacityModel 2026-09-01-14:49:
      Planning consumes provider capacity but no execution checkout. Its admission budget therefore
      uses only maxConcurrent; consulting maxWorktrees here would recreate the coupled FN-282 limit.
      */
      const projectRoom = Math.max(0, maxConcurrent - claimed);
      const activeTaskLimit = resolveAgentCapacityLimit(settings);
      /*
      FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
      Planning sessions share the `maxConcurrent` semaphore through `pendingSpecifyCount` above, so a
      planning front can consume the WHOLE project capacity and starve WIP releases to zero headroom
      (measured 2026-12-12: 23 planning continuations + 4 persisted holders = 27/27, "project capacity
      gate is full" for an hour while the board footer read 4/27). This cap bounds ONLY the planning
      lane: `admissionRoom` is the MIN of the project room and the planning-lane room, so the remainder
      of `maxConcurrent` stays reserved for WIP release and the review lane. The planning-session count
      mirrors the claim the engine already makes: in-memory specify calls not yet stamped
      (`pendingSpecifyCount`) plus durable `status:"planning"` rows that are not paused — the same two
      populations `computeTopLevelConcurrencyClaimedFromStore` charges, so the cap can never admit a
      session the claim predicate would not count.
      */
      /*
      FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
      The cap became a PARAMETER OF THE NODE. When this engine's own registry row carries
      `max_planning_concurrency` (source "node"), the gate switches BOTH halves at once:
      - the CAP is the node parameter (the ladder node -> project setting -> default lives in
        `resolveNodePlanningCap`, supplied by the runtime through `options.resolveNodePlanningCap`);
      - the NUMERATOR becomes this engine's OWN in-flight planning population (`this.processing`),
        because counting the project-wide durable population against a per-node cap would re-create
        the shared semaphore with extra steps: this node's own 4 sessions would be throttled by
        another node's 7 — the measured workhorse-01 starvation behind local-2's planning front.
        `this.processing` covers both stamped and unstamped sessions of THIS engine, so the cap still
        cannot be walked past by a long-running specify.
      Every other resolution (no resolver, read failure, unset parameter) keeps the RUFU-1440 path
      byte-identical: project cap + durable project-wide count. The project `maxConcurrent` room
      binds underneath in BOTH modes.
      */
      const nodePlanningCap = this.options.resolveNodePlanningCap
        ? await this.options.resolveNodePlanningCap().catch(() => undefined)
        : undefined;
      const nodePlanningMode = nodePlanningCap?.source === "node";
      const maxPlanningConcurrency = nodePlanningMode
        ? nodePlanningCap.cap
        : fusionCore.resolveMaxPlanningConcurrencySetting(settings);
      /*
      FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
      The durable population is the SAME one the continuation-admission cap counts (running planning
      work items via `countRunningPlanningSessions`), plus the in-memory specify calls not yet stamped
      (`pendingSpecifyCount`) — together they are the planning sessions this poll would add to or
      already owns. When the durable count cannot be read, fall back to the persisted-status population
      (fail-open for the cap; the project cap still binds underneath).
      */
      let planningConcurrency: number;
      if (nodePlanningMode) {
        planningConcurrency = this.processing.size;
      } else {
        planningConcurrency = pendingSpecifyCount;
        try {
          planningConcurrency += await fusionCore.countRunningPlanningSessions(this.store);
        } catch {
          for (const t of allTasks) {
            if (t.status === "planning" && t.paused !== true && t.userPaused !== true) planningConcurrency += 1;
          }
        }
      }
      const planningRoom = Math.max(0, maxPlanningConcurrency - planningConcurrency);
      const admissionRoom = Math.min(projectRoom, planningRoom);

      if (admissionRoom <= 0 && triageTasks.length > 0) {
        const processingIds = [...this.processing].slice(0, 5);
        const eligibleTasks = triageTasks.slice(0, 5);
        const eligibleIds = eligibleTasks.map((t) => t.id);
        /*
        FNXC:CapacityModel 2026-07-29-10:20 (drop the cross-project cap — throttle payload):
        `blockedBy` was a DISCRIMINATOR between two gates: "running-agent cap" and
        "global semaphore". With the machine-wide cap deleted there is only one gate
        left, so the field collapses to a constant. It is KEPT rather than dropped:
        the event's whole purpose (FN-8600) is answering "why did this card sit
        queued?", and a named reason answers it even when there is only one — while
        a payload with no reason field at all would read as "unknown".

        FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
        The constant gained ONE sibling value. When the project cap still has room but the planning-lane
        cap binds, the honest answer is the planning cap — naming the project cap would send the operator
        to the wrong knob (the same trap RUFU-393 documents for the WIP-admission label). The project cap
        keeps priority when BOTH bind: it is the harder gate. The value is part of the throttle signature
        below (via `blockedBy`), so a cap-induced stall never collapses into a project-cap stall identity.
        */
        /*
        FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446):
        A third sibling value. When the binding planning gate is the NODE parameter, naming
        "planning-concurrency-cap" would send the operator to the project setting — the wrong knob,
        the same trap RUFU-393 documents. The project cap keeps priority when BOTH bind: it is the
        harder gate. The value is part of the throttle signature below (via `blockedBy`), so a
        node-cap stall never collapses into a project-cap stall identity.
        */
        const blockedBy = projectRoom <= 0
          ? "running-agent cap"
          : nodePlanningMode ? "planning-node-cap" : "planning-concurrency-cap";
        /*
        FNXC:ConcurrencyAdmission 2026-11-28-09:55 (RUFU-616 Step 6):
        One read of the holder set for this stalled evaluation, and it now carries the ARMS as well as the
        ids. Until now the row could say `claimed == maxConcurrent` but never WHO held those slots or WHY,
        which is why a saturated cap read as "a number that matches nothing running"; the same gap made
        RUFU-365's operator audit unanswerable. Both facts come from the one admission pass this evaluation
        already opened (`holders` is derived in the same enrichment pass as `agentTaskIds`), so naming the
        holders costs no extra board read on the lane that is already waiting for a slot.
        */
        const admissionFacts = await admissionPass.runningAgentTaskIds(allTasks, capacityEmptinessProof);
        const holderTaskIds = admissionFacts.agentTaskIds;
        const capacityReason = formatAdmissionCapacityQueuedReason({
          /* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): the node cap names its own gate value. */
          gate: projectRoom <= 0
            ? "maxConcurrent"
            : nodePlanningMode ? "maxNodePlanningConcurrency" : "maxPlanningConcurrency",
          limit: projectRoom <= 0 ? maxConcurrent : maxPlanningConcurrency,
          claimed: projectRoom <= 0 ? claimed : planningConcurrency,
          holderTaskIds,
        });
        planLog.log(
          `Plan throttled by ${blockedBy}: eligible=${triageTasks.length} [${eligibleIds.join(", ")}], ` +
          `maxConcurrent=${maxConcurrent}, claimed=${claimed}, ` +
          `planning=${planningConcurrency}/${maxPlanningConcurrency}${nodePlanningMode ? " (node cap)" : ""}, ` +
          `processing=${this.processing.size}` +
          `${processingIds.length > 0 ? ` [${processingIds.join(", ")}]` : ""}`,
        );
        /*
        FNXC:PlanningAdmissionStall 2026-09-25-18:20 (RUFU-273):
        The row-side counterpart to the log line and the run-audit row above. FN-8600 made the gate
        answerable AFTER the fact; an operator standing at the board still saw a silent card, because
        every one of those three surfaces is a query the card itself never carries. Writing the episode
        here is what puts "waiting for a planner slot" on the card while it is waiting.

        Three boundaries keep this cheap enough to sit in a 15 s poll:
        - Population: exactly `eligibleTasks` — the same named set the audit row reports. A card the
          throttle did not refuse is never stamped, so the episode can never appear on an admitted card.
          Cards behind the 5-id reporting cap stay unnamed here; the reconciliation sweep names them.
        - Write cadence: `planAdmissionStallWrite` returns nothing inside the refresh floor for a
          same-code stall, so a sustained stall writes at most once per floor instead of once per poll,
          and the poll still never awaits these writes.
        - Telemetry is untouched: the audit event, its dedupe signature, and this log line stay exactly
          as they were. This adds a row field, it does not move or rename anything.
        */
        /*
        FNXC:PlanningAdmissionStall 2026-09-27-05:38 (RUFU-350):
        The pipe-joined composite below is this lane's OWNERSHIP MARKER, and the reconciliation sweep reads it that
        way. `retractPlanningAdmissionStallEpisodes` decides whether an episode is safe to delete by testing for
        the ABSENCE of its own `sweep:` signature prefix (`PLANNING_ADMISSION_STALL_SWEEP_SIGNATURE_PREFIX`):
        no prefix means a foreign writer — this throttle site — and a foreign episode inside
        `PLANNING_ADMISSION_STALL_TRIAGE_OWNERSHIP_MS` is left alone instead of being retracted by the sweep's
        whole-board clear pass. Keep this signature composite (never a bare code, and never `sweep:`-prefixed):
        flattening it to the code would read as sweep-owned and let the sweep erase a live throttle claim.
        */
        /*
        FNXC:PlanningAdmissionStall 2026-10-08-07:10 (RUFU-325):
        This write is a COMPETING WRITER on the same key, and the age claim it shares with the reconciliation sweep
        must survive it. `updateTask` bumps the row's `updatedAt` for every writer — a key-level
        `sourceMetadataPatch` included — so each throttle refresh here moves the clock the sweep would otherwise
        read as "how long has this card been waiting". That is why a refresh is not allowed to be evidence that the
        wait ended: the sweep measures a claim it owns from the episode's own reconstructed base
        (`planningAdmissionEffectiveAgeMs`), and a claim it does not own — this composite signature — is withheld
        from retraction inside the ownership window instead of being aged out by a raw clock this lane is moving.
        The two rules are complementary and both are required: the base makes this lane's refresh harmless to a
        sweep-named badge, the ownership floor makes the sweep harmless to this lane's live claim.
        */
        void Promise.all(eligibleTasks.map(async (task) => {
          const episode = planAdmissionStallWrite(readPlanAdmissionStallEpisode(task.sourceMetadata), {
            code: "plan-admission-throttled",
            signature: [blockedBy, maxConcurrent, claimed, triageTasks.length].join("|"),
            ageMs: planningAdmissionAgeMs(task),
          });
          if (!episode) return;
          // RUFU-593 Design lock A: a revoked pass may not name itself on cards it can no longer describe.
          await handle.fence.performWrite("audit", () => this.store.updateTask(task.id, {
            sourceMetadataPatch: { [PLAN_ADMISSION_STALL_METADATA_KEY]: episode },
          }));
        })).catch((episodeErr: unknown) => {
          planLog.warn(`Failed to record planning-admission stall episode: ${episodeErr instanceof Error ? episodeErr.message : String(episodeErr)}`);
        });
        /*
        FNXC:ConcurrencyAdmission 2026-07-26-09:30:
        Durable counterpart to the log line above. Requirement from a real incident (FN-8600,
        2026-07-26): an operator asked why a started card sat "Queued to plan" for seven minutes, and
        it was UNANSWERABLE after the fact — the binding gate existed only in this `planLog.log`,
        which lands in the TUI's in-memory pane (truncated to ~40 chars) and is persisted nowhere.
        Reconstructing it cost a full DB forensics pass and still could not separate "host semaphore
        exhausted" from "project cap consumed". Emitting the gate to run-audit makes it answerable at
        all. Caveat: today the only run-audit READ route resolves through a durable agent's heartbeat
        run, and this event carries a synthetic run id under agentId "triage", so it is reachable by
        direct DB query but not yet through any dashboard route or fn_* tool -- the same blind spot
        every synthetic-run self-healing/scheduler diagnostic shares. A task/type-scoped run-audit
        read surface would close it for all of them at once.

        Metadata stays ids/counts/outcomes-only per the run-audit contract: gate name, caps, counts,
        and at most five eligible/processing task IDs — never prompts, titles, or reasons prose.

        Deduped on the gate signature, not on time: while the gate and the cards behind it hold
        steady a long stall collapses to ONE row instead of ~28 at a 15s poll, which is what keeps
        operators reading the event. The signature deliberately includes the eligible task IDs --
        counts alone would let a NEW card's stall be swallowed whenever the numbers happened to land
        on the same tuple, and "why is THIS card queued" is the question the event exists to answer.
        Live counts still jitter as unrelated lanes cycle, so this bounds write volume rather than
        guaranteeing exactly one row.
        */
        /*
        FNXC:CapacityModel 2026-07-29-10:20: the two semaphore terms are dropped from
        the dedupe signature with the gate they described. `blockedBy` is now
        constant and contributes nothing, but stays for readability of the key; the
        eligible task IDs remain the term that keeps a NEW card's stall from being
        swallowed by an unchanged count tuple.
        */
        const throttleSignature = [
          blockedBy,
          maxConcurrent,
          claimed,
          triageTasks.length,
          this.processing.size,
          eligibleIds.join(","),
        ].join("|");
        if (this.lastPlanThrottleSignature !== throttleSignature) {
          const throttleAuditor = createRunAuditor(this.store, {
            taskId: eligibleIds[0],
            agentId: "triage",
            runId: generateSyntheticRunId("plan-admission-throttled", eligibleIds[0] ?? this.rootDir),
            phase: "triage",
            source: "triage",
          });
          /*
          FNXC:ConcurrencyAdmission 2026-07-26-10:45:
          Fire-and-forget. Awaiting a store write inside the 15s poll let a slow/hung write delay the
          NEXT poll's chance to notice freed capacity -- compounding the very stall being recorded.
          */
          /*
          FNXC:ConcurrencyAdmission 2026-08-23-18:30:
          Use the outcome-reporting seam. FN-9175 made `auditor.database` swallow sink failures, so
          its promise resolved even when the row never landed — the `.then()` below then set the
          dedupe marker on a FAILED write and suppressed the whole stall, silently reverting the
          FN-8600 retry guarantee this branch exists for. `absent` (a store with no audit sink) is
          treated as recorded because there is nothing to retry there.
          */
          /*
          FNXC:ConcurrencyAdmission 2026-10-11-00:37 (RUFU-382):
          The same "only on a write that landed" rule now governs the CARD-side half of this emission,
          and the marker moved to the END of the chain for that reason.

          Original symptom (RUFU-365 audit of the public board, 2026-09-28): 45 central
          `task:plan-admission-throttled` rows over six hours while the cards those rows NAMED carried
          nothing — the 03:00–16:00Z window recorded ZERO mirrored History lines (the sole surviving
          mirrored line, 18:45:47Z, sits outside the audited window, so a card-side line has never been
          soundly observed). Cause: the marker was assigned before `Promise.all` on the mirrors was even
          started, so a mirror that never landed still silenced every later attempt, and its rejection
          reached only an unpersisted `planLog.warn` — while the central row made the stall look reported.

          Accepted cost, stated deliberately: a mirror that keeps failing now repeats the CENTRAL row once
          per poll. That is write amplification bounded by the failure, the same shape as the audit-write
          retry FN-8600 already accepted above, and it is cheaper than silently dropping the operator-facing
          explanation. The card itself is protected from that amplification by the dedupe key below, so a
          retry never costs a card a second History row.

          Landing rule for the once-seam: any FULFILLED call proves the card's History is settled. `false`
          means the store deduped it inside the window (a duplicate is settled, not failed) and a throw is
          the only unproven outcome — proven against the real advisory-locked transaction in
          `packages/core/src/__tests__/postgres/task-log-dedupe.pg.test.ts`.
          */
          void (throttleAuditor.databaseWithOutcome ?? throttleAuditor.database)({
            type: "task:plan-admission-throttled",
            target: eligibleIds[0] ?? this.rootDir,
            metadata: {
              blockedBy,
              maxConcurrent,
              claimed,
              projectRoom,
              /*
              FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
              Counts-only additions to the FN-8600 payload: the planning-lane cap and the live planning
              session count the throttle measured. They answer the question the measured incident could
              not: "project room existed but planning was capped" vs "the project cap itself bound".
              */
              planningCap: maxPlanningConcurrency,
              planningConcurrency,
              eligibleCount: triageTasks.length,
              eligibleTaskIds: eligibleIds,
              processingCount: this.processing.size,
              processingTaskIds: processingIds,
              /*
              FNXC:ConcurrencyAdmission 2026-11-28-09:55 (RUFU-616 Step 6):
              Holder identity and arm counts, in the RUFU-372 vocabulary: ids capped at five, and a count
              per holding arm of `runningAgentTaskHoldReasons` (a closed six-value enum, so the object is
              bounded by construction and only nonzero arms are written). An ABSENT `holderReasons` key or
              an empty one means the arm census could not be read, never that no arm holds.

              The dedupe signature below is deliberately NOT widened to include either field. RUFU-442's
              measured failure was a bound whose key changed every cycle: holders rotate as lanes cycle
              while `claimed` holds steady, so folding holder identity into the wait identity would turn
              one sustained stall into a row per rotation and destroy the collapse FN-8600 exists for.
              The counts describe the FIRST sample of an ongoing wait.
              */
              holderTaskIds: holderTaskIds.slice(0, 5),
              holderReasons: countAgentHoldArms(admissionFacts.holders),
            },
          })
            .then(async (result: unknown) => {
              const outcome = (result as { outcome?: string } | undefined)?.outcome;
              if (outcome !== "recorded" && outcome !== "absent") return;
              /*
              FNXC:ConcurrencyAdmission 2026-08-08-04:27:
              Triage used to emit capacity only to synthetic run-audit rows, leaving the task's
              shared board/API log silent. Mirror genuine live-cap exhaustion onto each queued
              candidate without awaiting it in the poll; the signature prevents poll spam.

              FNXC:ConcurrencyAdmission 2026-10-11-00:37 (RUFU-382):
              The mirror prefers `logEntryOnce` over `logEntry` for two reasons. First, the durable deduped
              row is what the operator actually needs, and the store — not an in-memory counter this lane can
              lose across a restart — is the only thing that can bound it to one row per episode window; the
              window reuses RUFU-273's refresh floor so a card's History and its stall chip age at one rate.
              Second, `logEntry` carries an unconditional `task:updated` emit for a row it may not have
              written, so on this poll cadence it would broadcast a refresh every 15 s per throttled card for
              no new information. `logEntryOnceImpl` writes durably without that emit; the card's visible
              refresh in the same poll is carried by the RUFU-273 episode write above, which goes through
              `updateTask` and does emit `task:updated` on the polls where it writes.

              The once-seam is reached duck-typed with a runtime function check, as `project-engine.ts`,
              `execution/hold-release.ts`, and `task-execution-boundary.ts` already do for the same method:
              a store without it is a reachable shape, not a type error. Measured at this commit, 387 files
              under `packages/engine/src/__tests__` carry a TaskStore-shaped fixture and only 5 declare
              `logEntryOnce`, so the fallback is the common path, not the exotic one. A store without the
              once-seam keeps the legacy seam, but inside this same proof path — the fallback's promise is
              joined here too (`logEntry` returns `Promise<Task>`, which `allSettled` can wait for), so an
              unproven fallback write cannot commit the marker either.
              */
              /*
              FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593 Design lock A):
              These History mirrors are writes to cards this pass named, so a pass whose authority was
              revoked mid-flight must not add them: its own episode write was refused, and a mirror naming an
              episode that never landed is the false "reported" state RUFU-365 measured (45 central rows, zero
              mirrored lines). The fence skips the write and counts it; `allSettled` below still sees a settled
              promise, and the marker stays unassigned because the refused rows are not proofs.
              */
              const mirrorCapacityReason = (taskId: string): Promise<unknown> => handle.fence.performWrite<unknown>("audit", () => {
                const logOnce = (this.store as Partial<TaskStore>).logEntryOnce;
                if (typeof logOnce === "function") {
                  return logOnce.call(this.store, taskId, {
                    action: capacityReason,
                    dedupeKey: `plan-admission-throttled:${throttleSignature}`,
                    windowMs: PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS,
                  });
                }
                return this.store.logEntry(taskId, capacityReason);
              });
              /*
              `allSettled`, not `all`: one card's refused write must not cancel its siblings' mirrors, and
              the marker belongs to the whole named set — so it waits for every one of them to be proven.
              */
              const settled = await Promise.allSettled(eligibleIds.map((taskId) => mirrorCapacityReason(taskId)));
              const unproven = settled.filter((entry): entry is PromiseRejectedResult => entry.status === "rejected");
              if (unproven.length > 0) {
                planLog.warn(
                  `Failed to write planning capacity reason for ${unproven.length}/${eligibleIds.length} ` +
                  `queued card(s) [${eligibleIds.join(", ")}]: ` +
                  `${unproven[0]!.reason instanceof Error ? unproven[0]!.reason.message : String(unproven[0]!.reason)}`,
                );
                // Deliberately NOT swallowed and NOT marked: the next poll re-announces, as FN-8600 does
                // for a failed audit write. `lastPlanThrottleSignature` stays exactly where it was.
                return;
              }
              /*
              FNXC:ConcurrencyAdmission 2026-07-26-10:45:
              Mark the stall as recorded ONLY once the write lands. Setting the marker up front meant
              a failed write -- most likely exactly when the store is contended, the condition this
              event is meant to explain -- was swallowed for the whole stall with no retry, leaving
              the incident as unanswerable as before the event existed. On failure the marker stays
              put so the next poll retries.

              RUFU-382 extends "the write" to both writes: the central row AND every named card's mirror.
              */
              this.lastPlanThrottleSignature = throttleSignature;
            })
            .catch((err: unknown) => {
              planLog.warn(`Failed to write plan-admission-throttled run-audit event: ${err instanceof Error ? err.message : String(err)}`);
            });
        }
      } else {
        // Capacity is available again — the next distinct stall must re-announce itself.
        this.lastPlanThrottleSignature = null;
      }

      // Keep handoff reservations visible even when a test/runtime wrapper delays
      // the planner's synchronous processing claim until after this poll returns.
      const admittedThisPoll = new Set<string>();
      /*
      FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440):
      The per-pass dispatch budget is the MIN of the two rooms, so a planning-cap-bound poll never
      dispatches past the cap even when project room exists.
      */
      let agentBudget = admissionRoom;
      for (let i = 0; i < triageTasks.length; i++) {
        if (agentBudget <= 0) break;
        agentBudget -= 1;
        let freshClaimSnapshot: Promise<{ count: number; ids: string[] }> | undefined;
        const getFreshClaimSnapshot = () => freshClaimSnapshot ??= (async () => {
          // Full rows are required here: a pending optional workflow-step lease can be the task's
          // only live-agent signal, and slim rows intentionally omit workflowStepResults.
          /*
          FNXC:AdmissionClaimReadLogFree 2026-10-12-07:58 (memory: the read behind the supervised restarts):
          `excludeLog: true` is load-bearing, not cosmetic. This is the capacity-claim snapshot of a poll
          that ticks every 10 s, and `slim: false` meant the SELECT carried `log`: 2 417 rows whose stored
          `log` totals 125 MB on the live board, parsed by `rowToTask` into ~496 000 entry objects and then
          discarded — this consumer reads `id`, `status` and `workflowStepResults` and nothing else, and
          `live-agent-count.ts` (the predicate it feeds) contains ZERO `task.log` reads.

          Why not `slim: true`: this consumer's only signal is `workflowStepResults`, and `slim` re-syncs
          `steps` from PROMPT.md for every card whose persisted steps are empty — a per-card file read for a
          value this loop discards. (An earlier sentence here claimed `slim` OMITS `workflowStepResults`; it
          never did — the slim SQL projection keeps that column, as this file's own RUFU-201 note at the
          poll read records. Corrected rather than carried, because RUFU-627's `fields` declaration is now
          the way to drop that column deliberately, and a wrong reason for not using `slim` would point the
          next reader at the wrong lever.) Why dropping `log` is safe at all: the five log-derived board
          figures are read from `timing_total_ms` + `log_recent` (RUFU-615), so `excludeLog` cannot blank a
          badge even with derivation on.
          */
          /*
          FNXC:TriageClaimReadProjection 2026-12-18-20:50:
          `excludeLog` was already load-bearing; this narrowing drops the unread wide payloads
          `comments`/`steeringComments`, `description`, `summary`, `steps`, and `attachments`. The capacity
          chain still needs `id`, `column`, `status`, pause fields, and `workflowStepResults` (including a
          pending optional-step lease); the store always selects the scalar identity/lane/status fields, while
          declaring `workflowStepResults` keeps that lease signal. Do not hydrate every card's unbounded
          comment history on each poll.
          */
          const fresh = await this.store.listTasks({ slim: false, includeArchived: false, excludeLog: true, fields: ["workflowStepResults"] });
          let pending = 0;
          for (const id of this.processing) {
            const row = fresh.find((task) => task.id === id);
            if (!row || row.status !== "planning") pending++;
          }
          /*
          FNXC:CapacityAdmissionSnapshot 2026-10-25-20:41 (RUFU-627 Step 3):
          `getFreshClaimSnapshot` is re-invoked by the coordinator for `claimed` AND `claimedTaskIds`, so
          its fan-out cost is paid per call. Each invocation opens its OWN pass (never a shared one): the
          method exists precisely to observe a selection write committed since the previous claim read, and
          a cached pass would hide it (RUFU-073).
          */
          const ids = (await (await openCapacityAdmissionPass(this.store, fresh))
            .runningAgentTaskIds(fresh, capacityEmptinessProof)).agentTaskIds;
          return { count: ids.length + pending, ids: [...new Set([...ids, ...this.processing])] };
        })();
        this.pollGuard.markProgress(handle, "admission");
        await projectAdmissionCoordinator.admitNext({
          // rootDir is the stable per-project identity held by this processor.
          projectId: this.rootDir,
          maxConcurrent: activeTaskLimit,
          /*
          FNXC:PlanningRecencyAdmission 2026-11-23-00:13 (RUFU-1168):
          A card created in the last N hours is TRIED before the aged remainder when, and only when, the
          project opted in. `settings` is the same object this poll already resolved for `maxConcurrent`, so
          the policy and the capacity arithmetic can never disagree about which project they describe. With
          the setting off this evaluates to `null` and the coordinator's candidate order is byte-identical to
          yesterday's.
          */
          recencyPartition: resolvePlanningRecencyPolicy(settings),
          claimed: async () => (await getFreshClaimSnapshot()).count,
          claimedTaskIds: async () => (await getFreshClaimSnapshot()).ids,
          semaphore: this.options.semaphore,
          refresh: async () => triageTasks
            .filter((task) => !admittedThisPoll.has(task.id) && !this.coordinatorAdmittedTaskIds.has(task.id) && !this.processing.has(task.id) && !this.hasLivePlanningWork(task.id))
            .map((task) => ({
              taskId: task.id,
              projectId: this.rootDir,
              lane: "planning",
              consumesWorktree: false,
              createdAt: task.createdAt,
              // FNXC:TaskQueueOrder 2026-09-17-12:07: Boost scope travels with the candidate.
              column: task.column,
              ...(task.columnMovedAt ? { columnMovedAt: task.columnMovedAt } : {}),
              ...(task.queueBoost ? { queueBoost: task.queueBoost } : {}),
              // FNXC:ConcurrencyAdmission 2026-08-05-10:00: the planner must
              // own the coordinator's real host reservation before it starts;
              // deferring to semaphore.run would reintroduce lane overtaking.
              /*
              FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593 Design lock A):
              This is the triage pump's real mutation seam: `reserve` takes a WIP slot and `start` writes
              `status: "planning"` and launches a planner session. A poll whose deadline revoked its authority
              must not do either — its successor is the only pass entitled to admit, and admitting from the
              abandoned poll would register capacity against a pass that no longer exists to release it. The
              throw lands inside the coordinator's own try, which unwinds the reservation it already made.
              */
              reserve: () => {
                handle.fence.assertSideEffectsOwned("reservation");
                return registerPreHeldExecutorSlot(task.id, this.options.semaphore !== undefined);
              },
              start: async () => {
                handle.fence.assertSideEffectsOwned("dispatch");
                admittedThisPoll.add(task.id);
                this.coordinatorAdmittedTaskIds.add(task.id);
                this.startAdmittedPlanning(task);
              },
            })),
        });
      }
    } catch (err) {
      if (err instanceof GuardSupersededError) {
        planLog.warn("triage poll abandoned: its pass deadline had already revoked its write authority");
        return;
      }
      planLog.error("Poll error:", err);
    }
  }

  /*
  FNXC:TriageTitleFallback 2026-09-14-16:20:
  FN-391 deletes `backfillBlankTitleAfterTerminalTriageFailure`. A terminal planner failure must not
  invent a durable task title: the automatic title policy (`autoSummarizeTitles`) at create time is
  now the ONE writer of a generated title, and an untitled row is rendered from its description by
  the dashboard display projection (`getTaskTitleDisplay`, 220 exact characters). A deterministic
  backfill here produced a persisted title indistinguishable from an explicit one, so a later
  correct policy could never re-derive it. Rows stay visible because the display fallback, not the
  stored row, supplies the label.
  */

  /**
   * Specify a triage task by spawning an AI agent to generate a PROMPT.md.
   *
   * After the agent writes PROMPT.md, triage runs deterministic spec hygiene
   * checks and finalizes. Workflow Plan Review is the single optional AI plan
   * quality gate before execution; triage does not inject a separate review tool.
   */
  /*
  FNXC:ImportNearDuplicatePreCheck 2026-08-01-02:55 (live incident — five same-event imports planned as five tasks):
  The FN-5152 near-duplicate backstop runs POST-planning (triage→todo), so a batch of GitHub-issue
  imports for one underlying event (five issues auto-filed for the same red main) each burned a
  full planning session before any duplicate check ran — and racing concurrently, none saw the
  others. The comparator's inputs (title + description) exist BEFORE planning for an import, which
  carries the full issue body at create. Run the SAME comparator (same extractor, same
  findNearDuplicates, same 7-day window, same flag metadata shape) at specifyTask entry for
  import-sourced tasks; on an older-canonical hit, flag for the operator's duplicate decision and
  skip the planner entirely. Scoped to imports: dashboard/API creates keep the post-plan-only
  behavior, whose signature quality benefits from the planned PROMPT. Fail-open like the backstop —
  a comparator error must never block planning.
  */
  private async flagImportNearDuplicateBeforePlanning(task: Task): Promise<boolean> {
    if (task.sourceType !== "github_import") return false;
    try {
      const nowMs = Date.now();
      // Both near-duplicate comparators in this file map identity/title/description/column/createdAt only
      // (RUFU-615's projection contract is why `excludeLog` costs no signal). See FNXC:AdmissionClaimReadLogFree.
      /*
      FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627) — field-read audit, this read:
      `description` is the ONLY wide field this comparator touches. What it maps out of each row is
      `id`, `title`, `description`, `column`, `createdAt` (the `NearDuplicateCandidate` shape below);
      `resolveTerminalColumnsForTasks` adds `id` and `column`; `findNearDuplicates` reads the mapped
      candidate, never the row. So `steps`, `summary`, `attachments` and `workflowStepResults` are
      pure transfer cost here, and on the full (non-slim) shape they arrive for every card on the
      board on every imported-issue plan.

      What the declaration does change, and it is stated rather than hidden: derivation still runs
      (dropping derivation from this read is RUFU-201's decision, not this one's), and two derived
      badges are fed by `workflowStepResults` — `retrySummary` and `reviewBypass` — so they come out
      empty on THIS read's rows. Nothing downstream reads them: the comparator's output is the
      `NearDuplicateCandidate` list plus a `sourceMetadataPatch` write on the incoming task.
      */
      const listed = await this.store.listTasks({ slim: false, includeArchived: false, excludeLog: true, fields: ["description"] });
      const isTerminalCandidate = await resolveTerminalColumnsForTasks(this.store, listed);
      const candidates = listed
        .filter((candidate) => candidate.id !== task.id)
        .filter((candidate) => !isTerminalCandidate(candidate))
        .filter((candidate) => Date.parse(candidate.createdAt) >= nowMs - 7 * 24 * 60 * 60 * 1000)
        .map((candidate) => ({
          id: candidate.id,
          title: candidate.title ?? "",
          description: candidate.description ?? "",
          column: candidate.column,
          createdAt: Date.parse(candidate.createdAt),
        } satisfies NearDuplicateCandidate));
      const matches = findNearDuplicates(
        { title: task.title ?? "", description: task.description ?? "" },
        candidates,
        { windowMs: 7 * 24 * 60 * 60 * 1000, nowMs },
      );
      const canonical = matches[0];
      if (!canonical) return false;
      const canonicalRow = listed.find((candidate) => candidate.id === canonical.id);
      // Same tie rule as the backstop: only an older (or tie-canonical) row wins; and never flag
      // against an inactive canonical (FN-6439 defense-in-depth).
      if (!canonicalRow || Date.parse(canonicalRow.createdAt) > Date.parse(task.createdAt)) return false;
      await this.store.updateTask(task.id, {
        sourceMetadataPatch: {
          nearDuplicateOf: canonical.id,
          nearDuplicateScore: canonical.score,
          nearDuplicateSharedTokens: canonical.sharedTokens,
        },
      } as Parameters<typeof this.store.updateTask>[1]);
      await this.store.logEntry(
        task.id,
        `Flagged as near-duplicate of ${canonical.id} before planning (imported issue; awaiting user decision)`,
        `Shared tokens: ${canonical.sharedTokens.join(", ")}`,
      );
      await this.store.recordActivity({
        type: "task:near-duplicate-flagged",
        taskId: task.id,
        taskTitle: task.title ?? "",
        details: `Near-duplicate of ${canonical.id} (pre-planning import check)`,
        metadata: { canonicalTaskId: canonical.id, source: "import-pre-planning" },
      });
      return true;
    } catch (error: unknown) {
      planLog.warn(`${task.id}: import near-duplicate pre-check failed open: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  /**
   * Resolves an exact prompt/title redirect before this task claims any planning capacity.
   *
   * FNXC:DuplicateIntake 2026-08-09-01:31:
   * FN-8840 requires title redirects to take the same duplicate-decision route as prompt
   * redirects before `specifyTask()` can start a planner session. Reading the prompt here is
   * required only to detect a conflicting exact marker; a missing or unreadable prompt leaves
   * a title-only redirect actionable and never lets it consume an implementation session.
  *
   * FNXC:DuplicateIntake 2026-08-23-18:30:
   * This whole title-aware path (plus the `source: "prompt" | "title"` plumbing in
   * `clearExplicitDuplicateMarker` and the conflict guard in `finalizeApprovedTaskBody`) was
   * removed by accident in 1cf86baa1c ("refactor: package code organization wave 18"), which
   * reverted FN-8840 in triage.ts only — every other FN-8840 surface (dashboard task routes,
   * `handle-graph-failure.ts`, core `resolveExplicitDuplicateMarker`) kept it. A title-only
   * `DUPLICATE: <id>` card therefore consumed a full planner session again instead of taking the
   * duplicate-decision route. Restored here; do not "simplify" back to prompt-only parsing.
   */
  private async finalizeExplicitDuplicateBeforePlanning(task: Task): Promise<boolean> {
    try {
      const liveTask = await this.store.getTask(task.id).catch(() => null);
      if (!liveTask || liveTask.paused === true || liveTask.userPaused === true) return false;

      const promptPath = join(this.rootDir, ".fusion", "tasks", liveTask.id, "PROMPT.md");
      const written = await readFile(promptPath, "utf-8").catch(() => "");
      const duplicateResolution = resolveExplicitDuplicateMarker(written, liveTask.title);
      if (!duplicateResolution.marker && !duplicateResolution.conflict) return false;

      const settings = await mergeEffectiveSettings(this.store, liveTask, await this.store.getSettings());
      if (duplicateResolution.conflict) {
        await this.finalizeApprovedTask(liveTask, written, settings);
        return true;
      }

      return await this.tryFinalizeExplicitDuplicateMarker(liveTask, written, settings);
    } catch (error: unknown) {
      /*
      FNXC:DuplicateIntake 2026-08-09-01:49:
      Duplicate detection is an admission optimization, not a second source of planning failure.
      If settings or lifecycle finalization is unavailable, retain the existing fail-open planner
      path so a pre-held coordinator slot cannot leak before `specifyTask()` reaches its cleanup.
      */
      const message = error instanceof Error ? error.message : String(error);
      planLog.warn(`${task.id}: pre-planning duplicate resolution failed open: ${message}`);
      return false;
    }
  }

  async specifyTask(task: Task): Promise<void> {
    if (isFastExecutionMode(task)) {
      await this.recordFastLanePlanningSkip(task);
      if (dropPreHeldExecutorSlot(task.id)) this.options.semaphore?.release();
      this.coordinatorAdmittedTaskIds.delete(task.id);
      return;
    }
    if (this.resetFence.isResetHoldActive(task.id)) {
      if (dropPreHeldExecutorSlot(task.id)) this.options.semaphore?.release();
      return;
    }
    /*
    FNXC:PlanningAdmissionLiveRow 2026-12-09-18:26:
    The admission coordinator's `refresh` re-filters the poll's CAPTURED `triageTasks` snapshot on
    every slot release, and a long-lived `admitNext` (slots held by minutes-long planner sessions)
    can present a card whose row changed after the snapshot was taken: paused, operator-parked,
    terminally statused, or inside a recovery backoff the snapshot predates. This chokepoint used
    to check only in-process state, so the stale snapshot re-admitted exactly those cards past
    every discovery filter — measured 2026-12-09 on RUFU-743/RUFU-505: a `userPaused` card
    re-specified every ~5 minutes for 40+ minutes while `couldBeCandidate` refused paused rows on
    every fresh poll, and `fn task pause` could not stop the loop because the driver never
    re-read the row. The live row is the source of truth; the snapshot object is a mirror, and a
    mirror is what the loop was reading (the RUFU-648 lesson, one lane over). The predicate set
    mirrors `couldBeCandidate`'s cheap half — discoverReadyPlanningTasks documents that half as
    "kept deliberately in sync", and this guard is its admission-time twin. A vanished row refuses
    too: planning a card that no longer exists launders it back onto the board. An unreadable row
    refuses (fail-closed) — the next poll re-reads fresh and re-admits honestly, so a transient
    store fault costs one admission, never an unproven one.
    */
    let liveAdmissionRefusal: string;
    try {
      const liveRow = await this.store.getTask(task.id);
      liveAdmissionRefusal = !liveRow
        ? "row-gone"
        : liveRow.paused
          ? "paused"
          : liveRow.userPaused === true
            ? "user-paused"
            : isOperatorClosureDisposition(liveRow)
              ? "operator-closure"
              : liveRow.status === "awaiting-approval" || liveRow.status === "failed" || liveRow.status === "stuck-killed"
                ? `terminal-status:${liveRow.status}`
                : liveRow.nextRecoveryAt && new Date(liveRow.nextRecoveryAt).getTime() > Date.now()
                  ? "recovery-backoff"
                  : getActivePrincipalHoldCooldown(task.id)
                    ? "principal-hold-cooldown"
                    : ""
    } catch {
      liveAdmissionRefusal = "live-row-unreadable";
    }
    if (liveAdmissionRefusal) {
      planLog.warn(`${task.id}: planning admission refused at the live-row chokepoint (${liveAdmissionRefusal}) — releasing the pre-held slot and dropping the coordinator claim`);
      if (dropPreHeldExecutorSlot(task.id)) this.options.semaphore?.release();
      this.coordinatorAdmittedTaskIds.delete(task.id);
      return;
    }
    const planningGeneration = this.resetFence.currentGeneration(task.id);
    this.activePlanningGenerations.set(task.id, planningGeneration);
    /*
    FNXC:TriageStuckKill 2026-07-18-21:05:
    Refuse a second planner when finalize/Plan Review is still live even if
    `processing` was cleared by a stuck-kill eviction race. Concurrent claim is
    what leaves `status:"planning"` on a todo card after Plan Review APPROVE.
    */
    if (
      this.advancedRecoveryReservations.has(task.id)
      || this.processing.has(task.id)
      || this.hasLivePlanningWork(task.id)
    ) {
      // FNXC:ConcurrencyAdmission 2026-08-03-09:00:
      // A coordinator winner owns a real pre-held host slot. A duplicate/stale
      // planner handoff must return it instead of pinning max concurrency.
      if (dropPreHeldExecutorSlot(task.id)) this.options.semaphore?.release();
      this.coordinatorAdmittedTaskIds.delete(task.id);
      return;
    }

    if (await this.finalizeExplicitDuplicateBeforePlanning(task)) {
      if (dropPreHeldExecutorSlot(task.id)) this.options.semaphore?.release();
      this.coordinatorAdmittedTaskIds.delete(task.id);
      return;
    }

    if (await this.flagImportNearDuplicateBeforePlanning(task)) {
      if (dropPreHeldExecutorSlot(task.id)) this.options.semaphore?.release();
      return;
    }
    this.processing.add(task.id);
    this.processingSince.set(task.id, Date.now());

    let workflowCapacityAttemptId: string | undefined;
    let workflowCapacityProjectId: string | undefined;
    let planningWorkItemId: string | undefined;
    let planningWorkItemLeaseOwner: string | undefined;
    let planningWorkItemLeaseRenewal: ReturnType<typeof setInterval> | undefined;
    let planningAuthority: { workItemId: string; nodeInstanceId: string; principalAgentId: string; kind: "task-assignee" | "review-node-override"; isLive: () => Promise<boolean> } | undefined;
    let planningSessionCompleted = false;
    let planningStateClaimAcquired = false;

    /*
    FNXC:DuplicateIntake 2026-07-26-10:40:
    Bounded tail of the planner's visible reply, used only to recover a duplicate verdict the planner
    announced in prose instead of writing to PROMPT.md (FN-8600).
    */
    let sessionTextTail = "";

    planLog.log(
      // FNXC:TaskTitleDerivation 2026-09-26-02:43: RUFU-295 — plan-log lines name the card with the
      // canonical markdown-aware label, not a raw 60-character slice of its markdown body.
      `Specifying ${task.id}: ${task.title?.trim() || fusionCore.deriveTaskLabelFromDescription(task.description, 60)}`,
    );
    this.options.onSpecifyStart?.(task);

    let activePlanningProvider: string | undefined;
    try {
      const detail = await this.store.getTask(task.id);
      const currentTask = detail ?? task;
      // Merge per-task effective workflow settings (U3, KTD-3) over the base so the
      // planning-phase reads (requirePlanApproval, planning/validator model lanes)
      // pick up workflow values. Behavior-inert when nothing is customized.
      const settings = await mergeEffectiveSettings(this.store, currentTask, await this.store.getSettings());
      // FNXC:PlanArtifactPersistence 2026-07-26-03:55: one definition of the cwd-relative spec path, shared
      // with the worktree write-back so the rescue reads exactly the path the planner was handed.
      const promptPath = relativePromptPath(task.id);

      /*
      FNXC:PlanReview 2026-07-19-00:22 (U3):
      The triage-owned `plan-review-unavailable` reviewer-outage retry lane
      (retryUnavailablePlanReview) is deleted — the graph is the sole Plan Review
      owner and its plan-review node holds in place on a provider outage without
      rewriting PROMPT.md (PLAN_REVIEW_PROVIDER_FAILURE_HOLD_VALUE). A legacy row
      still carrying this status (until U9 adoption) simply re-plans through the
      normal path below; the graph re-runs Plan Review under a CAS lease.
      */
      const leanPlanning = settings.leanPlanning === true;

      const agentWork = async () => {
        // Set status only after the semaphore slot has been acquired, so
        // tasks waiting in the queue don't appear as "planning".
        /*
        FNXC:Triage 2026-07-16-05:35:
        A skip on this PRIMARY claim path is an anomaly, not a benign scheduler race: poll()
        already proved the card is an eligible planner candidate, so failing the guard here
        means it is re-claimed every poll, never planned, and holds a planning admission slot
        against healthy cards. Recovery-write skips stay silent by design (see
        updatePlanningStateIfStillCurrent); this one must be visible — the FN-7977 steps>0
        wedge stalled the whole planner for hours precisely because it logged nothing.
        */
        let planningClaimed = false;
        try {
          planningClaimed = await this.claimPlanningStateUnlessDispatchClaimed(task);
          planningStateClaimAcquired ||= planningClaimed;
        } finally {
          releasePreHeldAdmissionReservation(task.id);
        }
        if (!planningClaimed) {
          planLog.warn(
            `${task.id}: planning claim skipped — live row is no longer in the planning stage; `
            + "it will be re-claimed on the next poll",
          );
          return;
        }

        const stuckDetector = this.options.stuckTaskDetector;

        const agentLogger = new AgentLogger({
          store: this.store,
          taskId: task.id,
          agent: "triage",
          persistAgentToolOutput: settings.persistAgentToolOutput,
          // Triage runs in a task-scoped ephemeral worker session.
          persistAgentThinkingLog: resolvePersistAgentThinkingLog(settings, { ephemeral: true }),
          onAgentText: (id, delta) => {
            /*
            FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
            Text deltas are `producing` evidence: they close any open in-flight bracket and
            refresh liveness exactly as before.
            */
            stuckDetector?.recordActivity(task.id, { phase: "producing" });
            this.options.onAgentText?.(id, delta);
          },
          onAgentTool: (_id, _name) => {
            /*
            FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
            A tool start is `producing`: the model chose a tool, so any open in-flight bracket
            closes. Planning tool events are persisted via AgentLogger (tool/tool_result/
            tool_error) for fn task logs and agent log history — no stdout spam.
            */
            stuckDetector?.recordActivity(task.id, { phase: "producing" });
          },
        });
    { attachAgentUsageTelemetry(agentLogger, { store: this.store, agentId: task.assignedAgentId ?? "triage", taskId: task.id, nodeId: task.effectiveNodeId ?? task.nodeId ?? null, lane: "triage" }); }

        let assignedAgent = task.assignedAgentId && this.options.agentStore
          ? await this.options.agentStore.getAgent(task.assignedAgentId).catch(() => null)
          : null;

        const triageRunContext = {
          runId: generateSyntheticRunId("triage", task.id),
          agentId: assignedAgent?.id ?? "triage",
          taskId: task.id,
          taskLineageId: task.lineageId,
          phase: "plan",
          source: "triage",
        };

        /*
        FNXC:WorkflowAgentRouting 2026-08-07-06:27:
        The production planning session is an agent-executed workflow seam, so
        it must select and fence the same permanent principal as graph nodes.
        Do not fall back to the synthetic `triage` identity: a missing named
        owner or empty role pool leaves planning visibly recoverable instead of
        granting ambient authority to an ephemeral worker.
        */
        const planningIr = await resolveWorkflowIrForTask(this.store, task.id).catch(() => undefined);
        const planningNode = planningIr?.nodes.find((node) => isWorkflowAgentNodeForRole(node, "triage"));
        if (this.options.agentStore && planningIr && planningNode && typeof this.options.agentStore.listAgents === "function") {
          const agents = await this.options.agentStore.listAgents({ includeEphemeral: true });
          // Narrow test/runtime compatibility: an incomplete legacy AgentStore
          // seam cannot claim permanent routing authority, so retain its existing
          // non-production fallback instead of treating an absent list as a pool.
          if (!Array.isArray(agents)) {
            assignedAgent = assignedAgent ?? null;
          } else {
          // FNXC:WorkflowAgentRouting 2026-08-11-09:12: `const` since the capacity re-route loop that
          // used to reassign this is gone with the principal execution cap.
          const routed = routeWorkflowPrincipal({
            task: currentTask,
            ir: planningIr,
            node: planningNode,
            agents,
          });
          if (routed.status === "held") {
            /*
            FNXC:WorkflowAgentRouting 2026-08-07-06:40:
            An unavailable owner or exhausted role pool is durable workflow
            state, not a planner-only log. Record the held planning seam before
            returning so recovery and operator surfaces retain the fail-closed
            reason and no synthetic planner can silently retry around it.
            */
            /*
            FNXC:WorkflowAgentRouting 2026-08-07-23:50:
            Write the planning continuation through the ATOMIC replace, not a bare upsert.
            `idx_workflow_work_items_one_active_task_continuation` allows one active
            `kind:"task"` row per task, and the upsert's ON CONFLICT target is a different
            constraint — so an active continuation left at another node (a stranded resume, or
            a hold from a prior run) makes this write RAISE instead of upserting. In the
            executor that raise deadlocked the board; here it fails planning with
            `workflow-principal-fence-unavailable:triage`. Replace retires an ordinary predecessor
            and installs this row in one locked transaction; the shared installer below separately
            refuses a durable dispatch claim, so planning never takes an executing slot over.
            */
            const heldItem = await this.installPlanningContinuationUnlessDispatchClaimed({
              runId: triageRunContext.runId,
              taskId: task.id,
              nodeId: planningNode.id,
              nodeInstanceId: planningNode.id,
              kind: "task",
              state: "held",
              leaseOwner: null,
              leaseExpiresAt: null,
              blockedReason: `workflow-principal-${routed.reason}:${routed.role}`,
              principalAgentId: currentTask.assignedAgentId ?? null,
              workflowRole: routed.role,
              authorityKind: currentTask.assignedAgentId ? "task-assignee" : null,
            });
            if (!heldItem) return;
            await this.recordPlanningHold(task.id, `workflow-principal-${routed.reason}:${routed.role}`);
            await this.updatePlanningStateIfStillCurrent(task, { status: "needs-replan" });
            return;
          }
          if (routed.status === "routed") {
            assignedAgent = routed.route.agent;
            triageRunContext.agentId = assignedAgent.id;
            workflowCapacityAttemptId = `${triageRunContext.runId}:${planningNode.id}`;
            workflowCapacityProjectId = this.options.agentStore.workflowProjectId ?? this.rootDir;
            /*
            FNXC:WorkflowAgentRouting 2026-08-11-09:12:
            Capacity admission no longer refuses (see `WorkflowAgentCapacity.acquire`): workflow
            principals have no execution cap, so the lease is bookkeeping and the acquire always
            succeeds. The `agent-capacity` retry loop that used to re-route to another pool member on
            refusal is DELETED with the cap it existed to work around — with no refusal there is no
            contender to exclude. The `held` branch is kept as a fail-closed guard for a store-level
            refusal (a future caller that does pass limits, or a durable-store error path); it parks the
            card on `needs-replan`, which triage rediscovers, rather than dropping it.
            */
            const capacity = await this.workflowAgentCapacity.acquire({
              projectId: workflowCapacityProjectId,
              agent: assignedAgent,
              attemptId: workflowCapacityAttemptId,
            });
            if (capacity.status === "held") {
              await this.recordPlanningHold(task.id, `workflow-principal-${capacity.reason}:triage`);
              await this.updatePlanningStateIfStillCurrent(task, { status: "needs-replan" });
              return;
            }
            clearPrincipalHoldBackoff(task.id);
            try {
              // FNXC:WorkflowAgentRouting 2026-08-07-23:50: same atomic-replace contract as the
              // held write above — a predecessor continuation at another node must be retired,
              // not collided with.
              const planningLeaseOwner = `triage:${task.id}:${triageRunContext.runId}`;
              /*
              FNXC:PlanningContinuationLease 2026-09-06-00:29:
              `listDueWorkflowWorkItems` selects NULL or expired leases. A future durable expiry removes
              a live planner's row from recovery even in another process, while the in-memory liveness
              probe protects only this process. Renewal below half-life keeps long plans honest; after a
              crash the timer disappears and natural expiry restores the existing bounded recovery.

              FNXC:PlanningContinuationLease 2026-09-06-01:28:
              The lease owner identifies this planning attempt, not merely the task. Both renewal and
              finalization compare it atomically because a reclaimed row can be `running` again under a
              successor; a state-only CAS would let the old timer seize and later complete that new run.
              */
              /*
              FNXC:PlanningContinuationDispatch 2026-09-06-01:28:
              Planner ownership installation shares the planning lifecycle lock with the drain's
              last-moment continuation check. This serializes the only window where an admitted graph
              run and a newly starting planner could each believe it owns the next lifecycle action.
              Minimal legacy test stores retain the prior direct-write fallback.

              FNXC:PlanningContinuationDispatch 2026-09-06-01:58:
              Lock ordering alone does not survive release. The shared installer now inspects the
              durable dispatch claim while holding that lock and declines planning when graph dispatch
              won first, so a late planner cannot replace the active continuation after launch.
              */
              const item = await this.installPlanningContinuationUnlessDispatchClaimed({
                runId: triageRunContext.runId,
                taskId: task.id,
                nodeId: planningNode.id,
                nodeInstanceId: planningNode.id,
                kind: "task" as const,
                state: "running" as const,
                leaseOwner: planningLeaseOwner,
                leaseExpiresAt: new Date(Date.now() + PLANNING_CONTINUATION_LEASE_MS).toISOString(),
                principalAgentId: routed.route.agent.id,
                workflowRole: routed.route.role,
                authorityKind: routed.route.authority,
              });
              if (!item) return;
              planningWorkItemId = item.id;
              planningWorkItemLeaseOwner = planningLeaseOwner;
              planningWorkItemLeaseRenewal = setInterval(() => {
                void this.store.transitionWorkflowWorkItem(item.id, "running", {
                  expectedState: "running",
                  expectedLeaseOwner: planningLeaseOwner,
                  leaseOwner: planningLeaseOwner,
                  leaseExpiresAt: new Date(Date.now() + PLANNING_CONTINUATION_LEASE_MS).toISOString(),
                }).catch(() => undefined);
              }, PLANNING_CONTINUATION_LEASE_MS / 3);
              planningWorkItemLeaseRenewal.unref?.();
              if (routed.route.authority === "task-assignee") {
                const fencedPrincipal = routed.route.agent;
                /*
                FNXC:WorkflowAgentRouting 2026-08-07-06:40:
                Planning authority is valid only while this exact durable work
                item is actively leased by the assigned owner. Re-read both
                records on every gated call so reassignment, cancellation, or
                terminalization immediately restores the owner's normal policy.
                */
                planningAuthority = {
                  workItemId: item.id,
                  nodeInstanceId: planningNode.id,
                  principalAgentId: fencedPrincipal.id,
                  kind: "task-assignee",
                  isLive: async () => {
                    if (!this.activeSessions.has(task.id)) return false;
                    const liveItems = await this.store.listWorkflowWorkItemsForTask(task.id);
                    const liveItem = liveItems.find((candidate) => candidate.id === item.id);
                    if (liveItem?.state !== "running"
                      || liveItem.runId !== triageRunContext.runId
                      || liveItem.principalAgentId !== fencedPrincipal.id
                      || liveItem.authorityKind !== "task-assignee"
                      || liveItem.nodeInstanceId !== planningNode.id
                      || !liveItem.leaseOwner
                      || (liveItem.leaseExpiresAt !== null && Date.parse(liveItem.leaseExpiresAt) <= Date.now())) return false;
                    const liveTask = await this.store.getTask(task.id);
                    return liveTask.assignedAgentId === fencedPrincipal.id;
                  },
                };
              }
            } catch (error) {
              await this.workflowAgentCapacity.release(workflowCapacityAttemptId, workflowCapacityProjectId);
              workflowCapacityAttemptId = undefined;
              /*
              FNXC:WorkflowPrincipalFenceDiagnostics 2026-09-25-23:59:
              This wrapper swallowed WHY it failed. The guarded block installs the planning continuation
              under the per-task planning lifecycle lock (`installPlanningContinuationUnlessDispatchClaimed`
              -> `store.withPlanningLifecycleLock`, advisory-locks.ts
              DEFAULT_PLANNING_LIFECYCLE_LOCK_TIMEOUT_MS = 5_000), so a 5 s lock timeout surfaced as
              `workflow-principal-fence-unavailable` — a sentence about principal routing. Operators read
              it as a routing defect and could not triage it from the board, while the same lock timeout
              in the plan-review node surfaced under yet another name (`gate-persistence-unavailable`).
              Carrying the cause in the message keeps the stable `workflow-principal-fence-unavailable:triage`
              prefix greppable (prefix matchers and `startsWith` guards are unaffected) and makes the
              existing `[plan] planning failed:` line name the resource that actually failed. `cause` is
              preserved for programmatic consumers. RUFU-318 owns this naming side; RUFU-321 owns the
              bounded-reseed recovery side.
              */
              const fenceFailureDetail = error instanceof Error && error.message.trim().length > 0
                ? ` (${error.message.trim()})`
                : "";
              throw new Error(`workflow-principal-fence-unavailable:triage${fenceFailureDetail}`, { cause: error });
            }
          }
          }
        }

        /*
        FNXC:TriagePromptPersistence 2026-07-21-16:30:
        Planning sessions keep readonly built-in tools so they cannot mutate repository files, while the narrow TaskStore-backed prompt writer remains available as the only durable PROMPT.md creation and repair path.
        */
        /*
        FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178):
        The declared memory identity for this planning session, produced by the shared resolver over
        the assigned agent (the same agent the read path inlines). Consumed by the createMemoryTools
        declaration below; an unassigned planning session declares nothing and gets no agent-scope
        write seam.
        */
        const triageMemoryIdentity = await resolveSessionMemoryIdentity({
          rootDir: this.rootDir,
          agentStore: this.options.agentStore ?? null,
          settings,
          principalAgent: assignedAgent ?? null,
          provenance: "triage-lane",
        });
        const customTools = [
          ...this.createTriageTools({ parentTaskId: task.id }),
          createTaskDocumentWriteTool(this.store, task.id),
          createTaskDocumentReadTool(this.store, task.id),
          createTaskPromptWriteTool(
            this.store,
            task.id,
            triageRunContext,
            () => !this.resetFence.isStale(task.id, planningGeneration),
            (info) => planningAttempt.promptWriteRefusals.push(info.reason),
          ),
          createInstallWorktreeDependenciesTool(this.store, task.id, {
            rootDir: this.rootDir,
            runConfiguredCommand,
            getSettings: async () => this.store.getSettings(),
            runContext: triageRunContext,
          }),
          createWorkflowListTool(this.store),
          createWorkflowSelectTool(this.store, task.id),
          ...(isResearchToolSurfaceEnabled(settings)
            ? createResearchTools({
              store: this.store,
              rootDir: this.rootDir,
              getSettings: async () => this.store.getSettings(),
            })
            : []),
          ...createMissionTools(this.store, {
            agentId: triageRunContext.agentId,
            agentName: assignedAgent?.name,
          }),
          ...createIdeationTools(this.store),
          ...createGoalRetrievalTools(this.store, {
            runContext: {
              runId: triageRunContext.runId,
              agentId: triageRunContext.agentId,
            },
            taskId: task.id,
          }),
          ...createMemoryTools(this.rootDir, settings, {
            ...(assignedAgent
              ? {
                agentMemory: {
                  agentId: assignedAgent.id,
                  agentName: assignedAgent.name,
                  memory: assignedAgent.memory,
                  /*
                  FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178):
                  The triage lane already reads and writes through the SAME assigned agent, so its
                  declared identity is produced the same way every other lane produces it:
                  resolveSessionMemoryIdentity over that agent as principal. The prompt bytes are
                  unchanged - this only names the write target the append seam validates against.
                  */
                  declaredPromptAgentId: triageMemoryIdentity.agentId,
                  declaredPromptProvenance: "triage-lane",
                },
              }
              : {}),
              // FNXC:MemoryFocusEngine 2026-08-13-16:35 (RUFU-068): planning/triage
              // sessions carry no per-conversation /focus topic → whole-project scope
              // (project default). The optional focus seam stays wired so a planning
              // conversation that later acquires a topic can scope recall.
              focus: undefined,
              /*
              FNXC:StashReadAuth 2026-11-12-20:26 (RUFU-994):
              The planner's memory tools need the store for the same reason the executor's do: the Stash key
              lives in the global secrets store and only `resolveStashMemorySettings` can reach it.
              */
              secretsReader: this.store,
            }),
          createWebFetchTool(),
          // Agent delegation tools — discover and delegate work to other agents.
          ...(this.options.agentStore ? [
            createListAgentsTool(this.options.agentStore, this.store),
            createDelegateTaskTool(this.options.agentStore, this.store, { rootDir: this.rootDir, sourceTaskId: task.id, sourceAgentId: assignedAgent?.id }),
            createTaskAssignTool(this.options.agentStore, this.store),
          ] : []),
        ];

        let triageRuntimeHint = extractRuntimeHint(assignedAgent?.runtimeConfig);

        /*
        FNXC:PromptByteStability 2026-09-24-06:40 (RUFU-267 code-review remediation):
        This was the last lane still resolving planner instructions through the COLLAPSED helpers
        (`resolveAgentInstructionsWithRatings` / `resolveAgentInstructions`), which return
        `[configTime, memorySection, performanceFeedback].join("\n\n")`. The memory half is the agent's live
        memory bodies (full mode) or the file-mutation-bearing heading index (index mode) and the rating half
        is read from the store, so the string handed to `plannerInstructions` mutated on every planning
        dispatch: any planner agent that ever appended a memory note kept a system prompt that differed
        between consecutive same-role requests, i.e. the defect RUFU-267 removes stayed live for the planner.

        The parts API splits the same bytes: only `configTime` (instructionsText / instructionsPath / soul —
        operator-config-only writers) reaches `plannerInstructions`, while the memory and rating halves ride
        the planning request tail with the rest of this dispatch's runtime state, so nothing is dropped.
        */
        let triageInstructions = "";
        let triageInstructionVolatile: RequestVolatileInput = {};
        if (assignedAgent) {
          const resolved = await resolveTriagePlannerInstructions({
            agent: assignedAgent,
            rootDir: this.rootDir,
            settings,
            includeRatings: true,
            agentStore: this.options.agentStore,
          });
          triageInstructions = resolved.plannerInstructions;
          triageInstructionVolatile = resolved.instructionVolatile;
        } else if (this.options.agentStore) {
          try {
            const agents = await this.options.agentStore.listAgents({ role: "triage" });
            for (const agent of agents) {
              triageRuntimeHint ??= extractRuntimeHint(agent.runtimeConfig);
              if (agent.instructionsText || agent.instructionsPath || agent.soul || agent.memory) {
                const resolved = await resolveTriagePlannerInstructions({ agent, rootDir: this.rootDir, settings });
                triageInstructions = resolved.plannerInstructions;
                triageInstructionVolatile = resolved.instructionVolatile;
                break;
              }
            }
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            planLog.warn(`${task.id}: failed to resolve triage agent instructions, continuing with defaults: ${msg}`);
          }
        }
        /*
        FNXC:EngineDiagnostics 2026-08-01-18:11:
        Lean vs standard planning mode is config-derived setup and fires every planning attempt.
        Same flood class as demoted `using model` — keep on debug (FUSION_DEBUG=plan).
        */
        planLog.debug(`${task.id}: planning in ${leanPlanning ? "fast" : "standard"} mode`);
        const triageIdentitySection = assignedAgent
          ? `## Identity\n\nYou are ${assignedAgent.name}${assignedAgent.title?.trim() ? `, ${assignedAgent.title.trim()}` : ""} (agent ID: ${assignedAgent.id}, role: ${assignedAgent.role}).`
          : "";
        // Build structured layers for cross-session prompt caching.
        const triagePluginContributions = await buildPluginPromptSection(
          "triage",
          this.options.pluginRunner,
        );
        if (triagePluginContributions) {
          planLog.log(`${task.id}: applied plugin prompt contributions for triage surface`);
        }

        const runAuditor = createRunAuditor(this.store, triageRunContext);
        const triageGoalResolution = await resolveAndEmitGoalContext({
          lane: "planning",
          store: this.store,
          audit: runAuditor,
          taskId: task.id,
          runContext: triageRunContext,
        });

        const workflowPlanningPrompt = leanPlanning
          ? undefined
          : await resolveTaskPlanningPrompt(this.store, task.id).catch(() => undefined);
        const workflowFastPlanningPrompt = leanPlanning
          ? await resolveTaskSeamPrompt(this.store, task.id, "planning-fast").catch(() => undefined)
          : undefined;
        const resolvedWorkflowSettings = await resolveEffectiveSettingsDetailed(this.store, task).catch((): {
          effective: Record<string, unknown>;
          storedKeys: Set<string>;
        } => ({
          effective: {},
          storedKeys: new Set<string>(),
        }));
        const plannerHeartbeatPatrolEnabled = resolveEffectivePlannerHeartbeatPatrolEnabled(resolvedWorkflowSettings.effective);
        /*
         * FNXC:WorkflowRouting 2026-07-15-13:00:
         * Triage policy values are workflow-scoped, while defaultWorkflowId remains
         * project-scoped. Only an explicitly stored triageDefaultWorkflowId may
         * override the project settings; a declaration default must inherit the
         * project default and must not clobber legacy triage policy values.
         */
        const triageDefaultWorkflowId = resolvedWorkflowSettings.storedKeys.has("triageDefaultWorkflowId")
          ? resolvedWorkflowSettings.effective.triageDefaultWorkflowId
          : undefined;
        const triagePolicySettings = {
          ...settings,
          ...(triageDefaultWorkflowId === undefined ? {} : { triageDefaultWorkflowId }),
        } as Partial<Settings>;
        // FN-6232: standard-mode built-in triage policy is sourced from the workflow IR planning node; the former engine duplicate was removed.
        const userTriagePrompt = settings.agentPrompts?.roleAssignments?.triage
          ? resolveAgentPrompt("triage", settings.agentPrompts, { plannerHeartbeatPatrolEnabled })
          : "";
        const defaultTriagePrompt = resolveAgentPrompt("triage", undefined, { plannerHeartbeatPatrolEnabled });
        const resolvedBasePrompt = userTriagePrompt
          || (leanPlanning
            ? (workflowFastPlanningPrompt || builtinSeamPrompt("planning-fast") || defaultTriagePrompt)
            : (workflowPlanningPrompt || defaultTriagePrompt));
        // Apply the workflow-native triage policy renderer to both standard and
        // fast prompts. Fast mode currently has no policy placeholders, making
        // this a no-op there while still guaranteeing no dangling token leaks.
        const renderedBasePrompt = renderTriagePolicyPlaceholders(resolvedBasePrompt, triagePolicySettings);
        const duplicatePolicyInstruction = buildPlanningDuplicatePolicyInstruction();

        // Build skill selection context (assigned agent skills take precedence over role fallback)
        const skillContext = await buildSessionSkillContext({
          agentStore: this.options.agentStore!,
          task,
          sessionPurpose: "triage",
          projectRootDir: this.rootDir,
          pluginRunner: this.options.pluginRunner,
        });

        // Resolve planning model using executor-style precedence:
        // 1. Task planning override pair
        // 2. Planning/project/global fallbacks
        // 3. Assigned durable agent runtime model pair when no fresh model pair exists
        const planningModel = resolvePlanningSessionModel(
          task.planningModelProvider,
          task.planningModelId,
          settings,
          assignedAgent?.runtimeConfig,
          task.planningCredentialInstanceId,
        );
        activePlanningProvider = planningModel.provider;
        attachAgentUsageTelemetry(agentLogger, { store: this.store, agentId: task.assignedAgentId ?? "triage", taskId: task.id, nodeId: task.effectiveNodeId ?? task.nodeId ?? null, model: planningModel.modelId ?? null, provider: planningModel.provider ?? null, lane: "triage" });

        const planningSessionModelOptions = {
          defaultProvider: planningModel.provider,
          defaultModelId: planningModel.modelId,
          ...(planningModel.credentialInstanceId ? { credentialInstanceId: planningModel.credentialInstanceId } : {}),
        };

        /*
         * FNXC:TriageModelFallback 2026-07-09-00:00:
         * When neither `planningFallback*` nor global `fallback*` is configured,
         * derive an implicit fallback from the project/global default (execution)
         * model so a retryable primary-planner failure (e.g. provider 404/429)
         * recovers via one distinct swap instead of failing triage permanently
         * (FN-7719: nvidia/moonshotai/kimi-k2.6 404 wrapped in a 429 stalled a
         * whole board's triage with "no fallback configured"). Self-swap (implicit
         * fallback === primary) and test mode are excluded so the single-swap,
         * no-loop invariant and the mock lane stay unchanged.
         */
        const hasConfiguredPlanningFallback = hasConfiguredFallbackLane(settings, "planning");
        const planningFallback = hasConfiguredPlanningFallback
          ? resolvePlanningFallbackModel(settings)
          : { provider: undefined, modelId: undefined };
        const implicitPlanningFallback = !hasConfiguredPlanningFallback
          ? resolveImplicitPlanningFallbackModel(
            settings,
            planningModel.provider,
            planningModel.modelId,
            assignedAgent?.runtimeConfig,
          )
          : { provider: undefined, modelId: undefined };

        /*
        FNXC:TriagePromptPersistence 2026-09-01-14:49:
        Planning reads the dependency-installed main checkout while a declared read-only boundary
        refuses shell and verification commands and permits generic writes only under .fusion/.
        This is stronger concurrent-planner isolation than private writable worktrees because sessions
        that cannot modify source files cannot collide; plans publish through Fusion's durable writers.
        */
        const planningCwd = this.rootDir;
        const planningSessionBoundary = {
          kind: "read-only-root" as const,
          writableRoot: null,
          projectRoot: this.rootDir,
          writableAllowlist: [join(this.rootDir, ".fusion")],
        };

        const planningDependencyInstruction = await resolvePlanningDependencyInstruction({
          task: await this.store.getTask(task.id),
          rootDir: this.rootDir,
          planningCwd,
          settings,
        });
        /*
        FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
        The planner head used to carry three per-card blocks (assigned-agent identity, the board-derived
        duplicate policy, and the dependency instruction re-read from the store for this card) plus live
        goal rows. Those bytes differ between two consecutive planning requests of the same planner
        role, so the serialized system prompt diverged right after the role head and the provider prefix
        cache never covered the tail. The head keeps only role text, the planner's own instructions and
        settings-rendered guidance; the per-card blocks ride the planning request that needs them.
        The planner's own memory bodies and rating-summary block left the head in the same step (they were
        arriving inside `plannerInstructions` via the collapsed resolver), so the tail renders them here too.
        */
        const {
          layers: triageLayers,
          systemPrompt: triageSystemPromptFinal,
          requestVolatileContext: triageVolatileContext,
        } = buildTriagePromptContext({
          basePrompt: renderedBasePrompt,
          settings,
          plannerInstructions: triageInstructions,
          instructionVolatile: triageInstructionVolatile,
          pluginContributions: triagePluginContributions,
          goalContext: triageGoalResolution.goalContext,
          identitySection: triageIdentitySection,
          policySections: [duplicatePolicyInstruction, planningDependencyInstruction]
            .filter((section) => section?.trim())
            .join("\n\n"),
        });

        /*
        FNXC:TriagePlanningRetry 2026-08-03-00:02:
        Plan Review may only receive evidence from a clean planner attempt. Capture the root
        PROMPT.md before this attempt starts, and close the fallback callback over this record so a
        delayed runtime callback cannot authorize the artifact it helped write or contaminate a
        later retry. The post-prompt microtask checkpoint admits runtime/plugin callbacks already
        scheduled by the originating attempt; their observer promises settle before the handoff
        decision while the shared observer keeps its normal logs and notifications.
        */
        const authoritativePromptPath = join(this.rootDir, promptPath);
        // FNXC:TriagePlanningRetry 2026-08-03-00:02: absent artifacts have an explicit baseline;
        // avoid an asynchronous ENOENT probe so rate-limit retry scheduling remains synchronous.
        const planningAttemptBaseline = existsSync(authoritativePromptPath)
          ? await readFile(authoritativePromptPath, "utf-8").catch(() => undefined)
          : undefined;
        const planningAttempt = {
          id: `${task.id}:${++this.planningAttemptSequence}`,
          baseline: planningAttemptBaseline,
          /*
          FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
          The truncation rows are append-only agent-log entries, so "did THIS attempt end with the writer
          never reached" needs a start stamp or every later pass re-charges the same history. A count that
          grows by re-reading its own record is the RUFU-395 mistake in durable form.
          */
          startedAtIso: new Date().toISOString(),
          fallbackEngaged: false,
          fallbackSettlements: [] as Array<Promise<void>>,
          /*
          FNXC:PlanPromptWriteRefusal 2026-10-14-10:04 (RUFU-651):
          Every spec write this attempt tried that the durable writer REFUSED. Without this the only
          record of a refused write is a tool result inside a session transcript, so a card that was
          blocked by the writer looked identical to a planner that never produced a plan.
          */
          promptWriteRefusals: [] as PlanPromptWriteRefusalReason[],
        };
        const fallbackObserver = createFallbackModelObserver({
          agent: "triage",
          label: "triage",
          store: this.store,
          taskId: task.id,
          taskTitle: task.title,
        });
        const onFallbackModelUsed = (payload: Parameters<typeof fallbackObserver>[0]): Promise<void> => {
          planningAttempt.fallbackEngaged = true;
          const settlement = Promise.resolve(fallbackObserver(payload));
          planningAttempt.fallbackSettlements.push(settlement);
          return settlement;
        };

        const { session, settleFallbackDispatch, runtimeId } = await createResolvedAgentSession({
          promptTelemetry: { store: this.store, lane: "triage", taskId: task.id },
          sessionPurpose: "triage",
          runtimeHint: triageRuntimeHint,
          pluginRunner: this.options.pluginRunner,
          cwd: planningCwd,
          sessionBoundary: planningSessionBoundary,
          systemPrompt: triageSystemPromptFinal,
          systemPromptLayers: triageLayers,
          tools: "coding",
          customTools,
          onText: (text: string) => {
            /*
            FNXC:DuplicateIntake 2026-07-26-10:40:
            Tee the planner's visible text into a bounded tail so a duplicate verdict announced in the
            REPLY (rather than written to PROMPT.md) is still recoverable at finalize — see the
            recovery block below. AgentLogger flushes and clears its own buffer on a timer, so it
            cannot be read back for this; this tail is independent of it and never replaces it.
            Bounded to the last SESSION_TEXT_TAIL_CHARS characters because the marker convention puts
            the verdict in the closing summary, and an unbounded accumulator would grow with every
            streamed token of a long planning run.
            */
            sessionTextTail = `${sessionTextTail}${text}`.slice(-TriageProcessor.SESSION_TEXT_TAIL_CHARS);
            agentLogger.onText(text);
          },
          /*
          FNXC:ThinkingLiveness 2026-12-14-05:20 (RUFU-1242):
          The planning lane is where the death was measured: a reasoning-first model streaming only
          hidden thinking deltas past taskStuckTimeoutMs was terminated with reason=inactivity while
          the provider was healthy. The liveness touch lives HERE, not inside AgentLogger.onThinking,
          because that method's persistAgentThinkingLog early return is off by default on exactly the
          ephemeral lanes that were killed - a touch behind it would be inert in the production shape.
          Liveness only: recordLiveness refreshes lastActivity and closes the in-flight bracket; it
          never counts the delta toward activitySinceProgress (that counter feeds LOOP_ACTIVITY_THRESHOLD).
          Text/tool beats keep their existing semantics untouched.
          */
          onThinking: (delta: string) => {
            stuckDetector?.recordLiveness(task.id);
            agentLogger.onThinking(delta);
          },
          onToolStart: agentLogger.onToolStart,
          onToolEnd: agentLogger.onToolEnd,
          ...planningSessionModelOptions,
          fallbackProvider: planningFallback.provider ?? implicitPlanningFallback.provider,
          fallbackModelId: planningFallback.modelId ?? implicitPlanningFallback.modelId,
          fallbackThinkingLevel: resolvePlanningFallbackThinkingLevel(
            settings,
            task.planningThinkingLevel ?? task.thinkingLevel,
          ),
          /*
           * FNXC:Settings-ThinkingLevel 2026-07-13-00:27:
           * Planning sessions honor the per-task planning override before the shared task thinking level, then the project lane, global lane, selected-workflow lane, and default thinking settings.
           */
          defaultThinkingLevel: resolvePlanningThinkingLevel(settings, task.planningThinkingLevel ?? task.thinkingLevel),
          runAuditor,
          settings,
          // FNXC:McpConfig 2026-06-25-23:17: Primary triage planning is an AI lane, so it receives the store-resolved MCP set while the pi runtime-support guard decides whether to forward it without logging secret material.
          mcpServers: (await resolveMcpServersForStore(this.store)).servers,
          // FNXC:PluginSkills 2026-07-12-00:00: Triage sessions forward plugin skill body dirs with requested names so plugin-authored planning guidance is discoverable by the pi loader.
          ...(skillContext.skillSelectionContext ? { skillSelection: skillContext.skillSelectionContext } : {}),
          ...(skillContext.additionalSkillPaths.length > 0 ? { additionalSkillPaths: skillContext.additionalSkillPaths } : {}),
          taskId: task.id,
          taskTitle: task.title,
          actionGateContext: this.buildActionGateContext(
            task.id,
            triageRunContext.runId,
            assignedAgent,
            settings.defaultAgentPermissionPolicy,
            planningAuthority,
          ),
          permanentAgentGating: this.buildPermanentAgentGatingContext(task.id, triageRunContext.runId, assignedAgent, settings.defaultAgentPermissionPolicy),
          onFallbackModelUsed,
        });
        emitAgentSessionStart({ store: this.store, agentId: task.assignedAgentId ?? "triage", taskId: task.id, nodeId: task.effectiveNodeId ?? task.nodeId ?? null, model: planningModel.modelId ?? null, provider: planningModel.provider ?? null, lane: "triage" });

        const modelDesc = formatModelMarkerDetails(describeModel(session), resolvePlanningThinkingLevel(settings, task.planningThinkingLevel ?? task.thinkingLevel));
        /*
        FNXC:PlanningModelMarker 2026-07-21-12:00:
        Planning-lane provenance is operator-facing, so its task activity marker uses the board's Planning name while the persisted agent role remains the internal `triage` identifier.

        FNXC:EngineDiagnostics 2026-07-26-10:30:
        Engine TUI line `using model` fires on every planning session start and is steady-state — planLog.debug (FUSION_DEBUG=plan). Task activity (logEntry/appendAgentLog) stays so the board still shows which model planned.
        */
        planLog.debug(`${task.id}: using model ${modelDesc}`);
        await this.store.logEntry(task.id, `Planning using model: ${modelDesc}`);
        await this.store.appendAgentLog(
          task.id,
          `Planning using model: ${modelDesc}`,
          "status",
          undefined,
          "triage",
        );

        // FNXC:TaskTiming 2026-08-01-10:00: triage owns the initial planning lane;
        // first-start wins so a crash between ownership and persistence cannot open a second segment.
        const planningStart = startPlanningSegment(task);
        if (planningStart.planningStartedAt) await this.store.updateTask(task.id, planningStart);
        // Register session so the global pause listener can terminate it
        this.activeSessions.set(task.id, session);

        // Register with stuck task detector for heartbeat monitoring.
        /*
        FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
        Lane attribution: planning sessions are tracked as "planning" so the shared stuck-kill
        charge seam can attribute the kill and let triage keep its own escalation authority. The
        counter is shared across lanes; the discriminator never creates a second budget.
        */
        stuckDetector?.trackTask(task.id, session, task.id, "planning");
        stuckDetector?.recordActivity(task.id);

        try {
          // Read attachment contents for inlining in prompt
          const { attachmentContents, imageContents } =
            await readAttachmentContents(
              this.rootDir,
              detail.id,
              detail.attachments,
            );

          // Check if this is a re-planning request
          const isReplan = task.status === "needs-replan";
          let existingPrompt: string | undefined;
          let feedback: string | undefined;
          let planReviewFeedbackHistory: string[] | undefined;

          if (isReplan) {
            // Prefer explicit re-specification feedback logged by comment-triggered
            // and approval-invalidation flows; fall back to legacy revision logs.
            const feedbackLogEntry = [...task.log]
              .reverse()
              .find((entry) =>
                entry.action === "User comment requested re-specification of planned task"
                || entry.action === "User comment invalidated spec approval — task needs re-specification"
                || (entry.action === "AI spec revision requested" && !isPlanReviewRevisionLog(entry))
                || entry.action === TRIAGE_STUCK_RESUME_LOG_ACTION
                || entry.action === TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION
              );
            feedback = feedbackLogEntry?.outcome;

            /*
            FNXC:Triage 2026-06-27-16:18:
            Stuck-resume replans must load the existing PROMPT.md draft, or the saved plan task document when PROMPT.md is absent, into buildSpecificationPrompt so `isRevision` is reachable for either persisted planning surface.

            FNXC:PlanReviewReplan 2026-07-15-11:15:
            Load the rejected plan on EVERY needs-replan path, not only stuck-resume.
            Plan Review REVISE previously set feedback but left existingPrompt undefined, so
            buildSpecificationPrompt took the fresh-respecification branch ("Do not reuse
            stale PROMPT.md") and rewrote from title/description. That is the main
            non-convergence loop: surgical REVISE feedback without the rejected plan body
            causes the planner to invent a new spec, the reviewer finds new gaps, and the
            cycle repeats until the replan cap. Seed the draft whenever it exists so
            isRevision mode applies surgical edits against the actual PROMPT.md.
            */
            const replanSeedReason =
              feedbackLogEntry?.action === TRIAGE_STUCK_RESUME_LOG_ACTION
                ? "stuck-resume replan seed"
                : "needs-replan revision seed";
            const planningDraft = await this.readNonEmptyPlanningDraft(task, replanSeedReason);
            existingPrompt = planningDraft?.content;
            if (feedbackLogEntry?.action === TRIAGE_STUCK_RESUME_LOG_ACTION && !existingPrompt) {
              feedback = undefined;
            }

            /*
            FNXC:PlanPremises 2026-09-16-03:36:
            RUFU-246: when the release gate's premise-refusal ladder drove this card into
            needs-replan, the durable episode's `lastDetail` is the precise "what to fix" the
            planner must see (violated premise JSON, reason, evaluated root). It outranks stale
            comments and Plan Review verdicts because the refusal is the direct cause of this
            replan; an explicit comment-triggered re-specification (feedbackLogEntry) still wins.
            Freshness tie-break: a REVISE verdict recorded AFTER the last refusal is the fresher
            cause, so the episode only wins when its lastAt is at least as new — otherwise the
            REVISE fallback below owns the feedback and the planner never gets a stale premise
            complaint for someone else's replan. The `escalation === "replan"` gate additionally
            keeps hold-only and parked episodes (and post-drift resets, which rewrite the
            escalation to "hold") out of the replan feedback path entirely.
            */
            if (!feedback) {
              const premiseEpisode = readPlanPremiseRejectionEpisode(currentTask);
              if (premiseEpisode?.escalation === "replan") {
                const latestReviseAt = (currentTask.workflowStepResults || [])
                  .filter((result) =>
                    (result.workflowStepId === PLAN_REVIEW_GROUP_ID || result.workflowStepName === "Plan Review")
                    && result.verdict === "REVISE")
                  .map((result) => Date.parse(result.completedAt ?? result.startedAt ?? "") || 0)
                  .reduce((max, ts) => (ts > max ? ts : max), 0);
                if (Date.parse(premiseEpisode.lastAt) >= latestReviseAt) {
                  feedback = premiseEpisode.lastDetail;
                }
              }
            }

            // Ensure the latest user feedback is always actionable for re-plans.
            if (!feedback) {
              const latestUserComment = [...(detail.comments || [])]
                .reverse()
                .find((comment) => isOperatorCommentAuthor(comment.author));
              feedback = latestUserComment?.text;
            }

            /*
            FNXC:PlanReviewReplan 2026-08-04-06:35 (FN-8768):
            When re-planning and neither an explicit user/AI re-specification comment nor a
            user comment supplied feedback, fall back to the most recent Plan Review REVISE
            verdict recorded in `workflowStepResults`. The pre-execution Plan Review gate
            (runPlanReviewBeforeExecution) stores its rejection reasoning there authoritatively
            (it is upserted every cycle and never evicted by the activity-log cap), so this
            keeps the planner regenerating against the reviewer's actual objections instead of
            reproducing the same rejected plan with `feedback: undefined` and looping. Explicit
            comment-derived feedback still wins because this only runs when none was found.
            */
            if (!feedback) {
              const latestPlanReviewRevise = [...(currentTask.workflowStepResults || [])]
                .reverse()
                .find((result) =>
                  (result.workflowStepId === PLAN_REVIEW_GROUP_ID || result.workflowStepName === "Plan Review")
                  && result.verdict === "REVISE"
                  && Boolean((result.notes ?? result.output)?.trim()),
                );
              feedback = latestPlanReviewRevise?.notes ?? latestPlanReviewRevise?.output ?? feedback;
            }

            // FNXC:PlanReviewConvergence 2026-08-04-06:35 (FN-8768): Exclude
            // the latest feedback because it renders in Revision Feedback; retain
            // the bounded earlier decisions as a non-duplicated convergence ledger.
            planReviewFeedbackHistory = collectPlanReviewFeedbackHistory(currentTask.workflowStepResults, {
              exclude: feedback,
              includeCurrent: false,
            });

            planLog.log(
              `${task.id} re-planning with feedback: ${feedback?.slice(0, 100)}...`
              + (existingPrompt ? " (seeded existing PROMPT.md for surgical revision)" : " (no existing draft — fresh respec)"),
            );
          }

          const getTaskDocument = (this.store as unknown as { getTaskDocument?: (taskId: string, key: string) => Promise<{ content?: unknown } | null> }).getTaskDocument;
          const [planDocument, originalDescriptionDocument] = typeof getTaskDocument === "function"
            ? await Promise.all([getTaskDocument.call(this.store, task.id, "plan"), getTaskDocument.call(this.store, task.id, "original-description")])
            : [null, null];
          /*
          FNXC:EnvironmentCapabilities 2026-09-22-03:05:
          Planning probes the stable project root, not a task worktree or description. This preserves a root-flake Nix gate when command settings are intentionally unset.
          */
          const environmentCapabilities = await probeEnvironmentCapabilities({
            extraCommands: [
              ...extractCommandBinaries(settings?.testCommand),
              ...extractCommandBinaries(settings?.buildCommand),
            ],
            testCommand: settings?.testCommand,
            buildCommand: settings?.buildCommand,
            rootDir: this.rootDir,
            projectId: this.store.getProjectId?.() ?? this.rootDir,
          }).catch((): EnvironmentCapabilityProbe => ({ capabilities: [], degraded: true }));
          /*
          FNXC:TaskFollowUp 2026-09-17-16:10:
          FN-513 — a follow-up's planner must see what its SOURCE plans to deliver and what it has
          delivered so far, or B is designed from a one-line request and duplicates A.

          Loaded HERE, on the real planning entry, and re-read on EVERY attempt (including a replan):
          A is concurrently moving, so a cached parent snapshot is exactly the staleness this exists
          to prevent. A genuinely absent parent renders an explicit "unavailable" block; a transport
          FAILURE is deliberately not flattened into that — it is rethrown into triage's existing
          failure handling rather than planning B against silence.
          */
          let followUpParentContext: string | undefined;
          const followUpOutcome = await loadFollowUpParentContext(
            this.store as unknown as FollowUpContextStore,
            currentTask ?? task,
          );
          if (followUpOutcome.kind === "failed") throw followUpOutcome.error;
          if (followUpOutcome.kind === "loaded") {
            followUpParentContext = formatFollowUpParentContextSection(followUpOutcome.context);
          } else if (followUpOutcome.kind === "unavailable") {
            followUpParentContext = formatFollowUpContextUnavailableSection(
              (currentTask ?? task).sourceParentTaskId ?? "",
              followUpOutcome.reason,
            );
          }

          const agentPrompt = buildSpecificationPrompt(
            detail,
            promptPath,
            settings,
            attachmentContents,
            existingPrompt,
            feedback,
            {
              plan: typeof planDocument?.content === "string" ? planDocument.content : undefined,
              originalDescription: typeof originalDescriptionDocument?.content === "string" ? originalDescriptionDocument.content : undefined,
              planReviewFeedbackHistory,
              environmentCapabilities,
              ...(followUpParentContext ? { followUpParentContext } : {}),
            },
            assignedAgent,
          );
          /*
          FNXC:TriagePlanningTimeout 2026-08-10-18:32:
          Hard ceiling on the planning turn. Fusion previously set NO timeout here, and the only
          inherited one is the provider SDK's `APIConnectionTimeoutError` (300s) which caps
          TIME-TO-FIRST-BYTE only — it is cleared as soon as response headers arrive, after which the
          stream is uncapped. `configureHttpDispatcher` (which would install undici body/headers idle
          timeouts) is only called from pi's own CLI entrypoints, never in the in-process engine, so
          there was no idle timeout either. Measured consequence: single planning attempts ran to 126
          minutes, and failed-attempt durations showed a smooth 1-126 min spread with no clustering —
          the signature of nothing enforcing a bound.

          The stuck detector does not cover this: `recordActivity` fires on every streamed token, so a
          session that emits anything between provider stalls never trips its inactivity threshold.

          Default is deliberately GENEROUS (90 min) rather than tight. Successful planning work items
          measured over 7 days: p50 12.7 min, p90 39.5 min, p99 105.7 min. A tight ceiling would abort
          legitimate long plans and pay for the restart, which is the churn this work is removing. The
          ceiling exists to make a HUNG turn terminate at all, not to discipline slow ones. A timeout
          here is recoverable, not fatal: it surfaces as a transient error and consumes one attempt of
          the bounded planning budget below.
          */
          const planningTimeoutMs = Math.max(60_000, settings.planningTimeoutMs ?? DEFAULT_PLANNING_TIMEOUT_MS);
          let planningTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
          const planningTimeoutPromise = new Promise<"timeout">((resolveTimeout) => {
            planningTimeoutHandle = setTimeout(() => resolveTimeout("timeout"), planningTimeoutMs);
          });
          try {
            /*
            FNXC:StuckKillBudget 2026-12-09-23:21 (RUFU-901):
            Prompt start opens the in-flight bracket (`awaiting-model`): the planning request is
            with the model and silence is generation latency, not a stuck agent. The first text
            or tool delta closes it.
            */
            stuckDetector?.recordActivity(task.id, { phase: "awaiting-model" });
            const planningOutcome = await Promise.race([
              promptWithFallback(
                session,
                // FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267) — per-card planning context
                // rides the request tail, not the byte-stable system prompt.
                appendRequestVolatileContext(agentPrompt, triageVolatileContext),
                imageContents.length > 0 ? { images: imageContents } : undefined,
              ).then(() => "completed" as const),
              planningTimeoutPromise,
            ]);
            if (planningOutcome === "timeout") {
              planLog.warn(`${task.id}: planning turn exceeded ${planningTimeoutMs}ms — disposing session`);
              await this.store.logEntry(
                task.id,
                `Planning turn timed out after ${Math.round(planningTimeoutMs / 60_000)} min — aborting session`,
              ).catch(() => undefined);
              try { session.dispose(); } catch { /* best-effort */ }
              // Phrased to match the provider-timeout transient pattern so this routes into the
              // bounded planning retry budget instead of the unclassified-failure park.
              throw new Error(`Planning request timed out after ${planningTimeoutMs}ms`);
            }
          } finally {
            if (planningTimeoutHandle) clearTimeout(planningTimeoutHandle);
          }
          /*
          FNXC:TriagePlanningRetry 2026-08-03-01:01:
          Plan Review needs a finite runtime-owned admission-close signal, not a global async-hooks
          timer drain. Ordinary planner housekeeping can schedule arbitrary one-shot timers and must
          not delay a clean plan. The originating runtime explicitly settles its fallback-dispatch
          lifecycle; a runtime with no boundary fails closed into bounded planning recovery, then
          triage observes every callback it admitted before accepting this attempt.
          */
          const fallbackDispatchBoundaryMissing = typeof settleFallbackDispatch !== "function";
          if (!fallbackDispatchBoundaryMissing) {
            await settleFallbackDispatch();
          }

          // Re-raise errors that pi-coding-agent swallowed after exhausting retries.
          checkSessionError(session);
          planningSessionCompleted = true;

          if (this.pauseAborted.has(task.id)) {
            this.pauseAborted.delete(task.id);
            planLog.log(`${task.id} aborted by pause — clearing status`);
            const restoreStatus = this.restoreStatusAfterInterruptedTriageWork(task);
            await this.updatePlanningStateIfStillCurrent(task, { status: restoreStatus }).catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              planLog.warn(`${task.id}: failed to restore status to '${restoreStatus}' during pause-abort cleanup: ${msg}`);
            });
            return;
          }

          if (this.stuckAborted.has(task.id)) {
            this.stuckAborted.delete(task.id);
            await this.handleStuckAbortRequeue(task, "in-loop");
            return;
          }


          /*
          FNXC:PlanReview 2026-06-29-01:52:
          Workflow Plan Review is the single operator-controlled AI plan gate. Triage must not remind agents to call fn_review_spec or retry planning only because that legacy tool was not approved; after PROMPT.md is written, triage itself runs optional Plan Review before releasing the task to execution.
          */

          /*
          FNXC:PlanArtifactPersistence 2026-07-26-03:55:
          Planning ran with the coding tool surface inside the task worktree, so a planner that ignored
          `fn_task_prompt_write` and used the generic write tool resolved the relative spec path against
          the WORKTREE. Finalization reads `<rootDir>/<promptPath>`, so that spec would read as missing,
          fail deterministic validation, and then be destroyed with the worktree. Copy any worktree-local
          spec back into the project `.fusion/` folder BEFORE the finalize read, and mirror whatever is
          authoritative into the project database (PROMPT.md has no `tasks` column and is otherwise
          filesystem-only). Both halves are best-effort — validation below still owns the verdict.
          */
          /*
          FNXC:TaskReset 2026-08-22-04:49:
          Reset can commit while a planner session drains. Fence worktree artifact recovery before
          it writes the project-root PROMPT.md, otherwise a pre-reset generic-file write recreates
          planning output after the description-only publication.
          */
          if (this.resetFence.isStale(task.id, planningGeneration)) return;
          const planPersistence = await persistPlanArtifact({
            store: this.store,
            taskId: task.id,
            rootDir: this.rootDir,
            planningCwd,
            author: "triage",
            logger: { log: (m: string) => planLog.log(m), warn: (m: string) => planLog.warn(m) },
            writeAuthoritativePrompt: async (content) => await this.persistResetFencedPlanningArtifact(
              task,
              planningGeneration,
              content,
              false,
            ),
            /*
            FNXC:PlanArtifactPersistence 2026-08-23-19:24:
            The project-database mirror is BEST-EFFORT — the comment above says so and validation below
            owns the verdict. FN-151 (c1818ea819) routed it through the reset-fenced writer, which does
            not swallow, so an infrastructure failure inside the lifecycle lock (e.g. a
            PlanningLifecycleLockTransportError) aborted a planning attempt whose authoritative PROMPT.md
            had already been written, and pre-empted both the unchanged-PROMPT verdict and FN-8911's
            marker-consuming path. Degrade the mirror the way `mirrorPlanToProjectDb` always did; the
            authoritative `writeAuthoritativePrompt` half deliberately still throws, and only a
            lifecycle-lock TRANSPORT rejection is degraded here — every other mirror failure keeps
            aborting the attempt exactly as before.
            */
            mirrorAuthoritativePlan: async (content) => await this.persistResetFencedPlanningArtifact(
              task,
              planningGeneration,
              content,
              true,
            ).catch((error: unknown) => {
              if (!isPlanningLifecycleLockTransportError(error)) throw error;
              planLog.warn(`${task.id}: lifecycle-lock transport failure while mirroring the authoritative plan into the project database: ${error.message}`);
              return false;
            }),
          });
          if (planPersistence.outcome === "recovery-fenced") return;
          if (planPersistence.outcome === "recovered") {
            await this.store.logEntry(
              task.id,
              "Recovered the plan written inside the task worktree into the project .fusion folder",
            ).catch(() => undefined);
          }
          /*
          FNXC:PromptWriteIntegrity 2026-11-11-22:52 (RUFU-534):
          A worktree copy that materially shrank the accepted spec is NOT recovered and NOT `recovery-failed`;
          the writeback keeps the larger root copy and returns it, so the finalize read below recovers the
          good spec. Surface the rejection so the operator sees why the worktree draft was dropped instead of
          silently adopting a truncated plan. This is a detection point, not a retry trigger.
          */
          if (planPersistence.outcome === "recovery-shrunk") {
            await this.store.logEntry(
              task.id,
              "Rejected a worktree PROMPT.md that materially shrank the accepted spec; kept the larger authoritative copy as the recovery source",
            ).catch(() => undefined);
          }

          let written = await readFile(
            join(this.rootDir, promptPath),
            "utf-8",
          ).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            planLog.warn(`${task.id}: failed to read generated PROMPT.md before finalization (${promptPath}): ${msg}`);
            return "";
          });

          /*
          FNXC:DuplicateIntake 2026-07-26-10:40:
          Recover a duplicate verdict the planner reported in its REPLY instead of writing it to
          PROMPT.md. FN-8600: the planner found the duplicate, said `DUPLICATE: FN-8595`, and stated
          "No new PROMPT.md written" — a reasonable reading of an instruction that said not to write a
          spec. The engine reads the verdict only from the file, so it saw no plan at all, failed
          deterministic validation, retried, terminalized, self-healed to todo, and re-planned in a
          loop, never recording the operator's keep-or-delete decision.

          Recovery WRITES the canonical marker file rather than routing the verdict through a second
          code path, so everything downstream — marker parse, keep/delete resolution, the
          `nearDuplicateOf` metadata the dashboard decision renders from — runs unchanged and cannot
          drift from the file-based contract.

          Gated on a genuinely absent plan: only when the file read produced nothing does prose get a
          vote. A planner that wrote a real spec is never second-guessed by something it said, and the
          line-anchored parser ignores a marker merely mentioned mid-sentence.
          */
          if (!written.trim()) {
            const recoveredMarker = fusionCore.parseDuplicateMarkerFromSessionText(sessionTextTail);
            if (recoveredMarker) {
              const markerBody = `DUPLICATE: ${recoveredMarker.canonicalId}\n`;
              const recovered = await this.persistResetFencedPlanningArtifact(
                task,
                planningGeneration,
                markerBody,
                false,
                // FNXC:PromptWriteIntegrity 2026-11-11-22:52 (RUFU-534): the FN-8600 duplicate-marker body is
                // a deliberate ~20 B wholesale replacement of the spec; without this authorization, duplicate
                // intake is refused on any card whose spec is past the 4 096 B floor. The writeback and
                // mirror arms keep allowShrink=false because that arm is a detection point, not a waiver.
                true,
              ).catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                planLog.warn(`${task.id}: failed to persist recovered duplicate marker: ${msg}`);
                return false;
              });
              if (recovered) {
                written = markerBody;
                planLog.log(`${task.id}: recovered duplicate verdict ${recoveredMarker.canonicalId} from the planner's reply (no PROMPT.md was written)`);
                await this.store.logEntry(
                  task.id,
                  `Recovered duplicate verdict from the planning reply — the planner reported ${recoveredMarker.canonicalId} without writing PROMPT.md`,
                ).catch(() => undefined);
              }
            }
          }

          // The runtime-owned dispatch lifecycle above has closed this attempt's callback admission;
          // now await observer side effects registered by callbacks before the handoff decision.
          let settledFallbackCount = 0;
          while (settledFallbackCount < planningAttempt.fallbackSettlements.length) {
            const pendingSettlements = planningAttempt.fallbackSettlements.slice(settledFallbackCount);
            settledFallbackCount = planningAttempt.fallbackSettlements.length;
            await Promise.all(pendingSettlements);
          }
          /*
          FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533):
          The "Planner did not update the authoritative PROMPT.md" verdict may only be computed from
          the artifact itself. Measured cause of RUFU-519's false verdict: the flag used to compare the
          pre-session baseline string against ONE disposition read taken right after the session
          closed, so a write landing after that read (measured: 44 s before the verdict was written)
          was invisible and the card was terminalized for an update it demonstrably made. The evidence
          gate re-reads the authoritative file HERE — immediately before the verdict is used for any
          charge, park, retry hop, or attribution — through the single closed three-state classifier:
          `changed` suppresses the verdict and the pass continues on the actual fresh bytes, `unchanged`
          preserves today's sequence, and `unreadable` yields a verdict that names the unreadable
          artifact instead of claiming non-update (and never reads as a change — the old `undefined !== ""`
          pair did the inverse). The suppressed path stays bounded by the existing RUFU-768 re-seed
          ceiling; no new counter or ceiling is introduced here.
          */
          const artifactEvidence = await classifyPlanArtifactChange({
            promptPath: join(this.rootDir, promptPath),
            baseline: planningAttempt.baseline,
            startedAtIso: planningAttempt.startedAtIso,
          });
          if (artifactEvidence.verdict === "changed" && artifactEvidence.content !== null) {
            // Every consumer below (release door, RUFU-1067 output budget, RUFU-651 attribution,
            // RUFU-251 charge, retry hop, re-seed escalation) sees the fresh bytes, not the stale string.
            written = artifactEvidence.content;
          }
          const artifactChangedByAttempt = artifactEvidence.verdict === "changed";
          const artifactUnreadableAtDisposition = artifactEvidence.verdict === "unreadable";
          /*
          FNXC:PlanReplanSessionBudget 2026-09-21-10:45 (RUFU-251):
          "The planner left PROMPT.md alone" has two opposite meanings, and both used to be charged
          only to the filesystem-twin recovery budget (MAX_RECOVERY_RETRIES with backoff, cleared at
          exhaustion), so neither shape ever terminated while a Plan Review REVISE request was live:

          1. live REVISE episode + an unchanged spec that still passes deterministic validation → the
             planner was asked to revise a specification it considers already correct. Releasing the
             unchanged content through the normal handoff lets the Plan Review gate re-decide with a
             real verdict (never a fabricated one); the episode's replan budget bounds the loop.
          2. fallback-dispatch/transport failures, or an unchanged spec that fails deterministic
             validation → a planner-session failure, charged to the SAME revision-keyed Plan Review
             replan budget the graph consumes, so the shared ceiling stops the loop with the existing
             `plan-review-replan-cap` operator park.

          Outside a live REVISE episode the charge and the episode park are still inert, so no planner
          session is ever billed a Plan Review turn it did not spend. What the release itself needs
          changed under RUFU-527: a first-pass plan with no Plan Review verdict yet (or a superseded
          projection) is released on the merits of its own spec instead of rebounding — see
          `specReleasableUnchanged` below.
          */
          let generatedPromptValidation: { value: string | null } | undefined;
          const validateGeneratedPromptOnce = async (): Promise<string | null> => {
            generatedPromptValidation ??= { value: await this.validateGeneratedPrompt(task.id, written) };
            return generatedPromptValidation.value;
          };
          const inPlanReviewRevisionEpisode = isPlanReviewRevisionEpisode(task);
          // A fallback dispatch that never reported its settlement boundary, or a fallback that was
          // engaged at all, is a session failure whatever the artifact looks like, so it can never
          // qualify as "the planner finished the revision and found nothing to change".
          const sessionFailureByDispatchShape = fallbackDispatchBoundaryMissing || planningAttempt.fallbackEngaged;
          /*
          FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527):
          The release door is the SPEC, not the review history. RUFU-251 widened "the planner left
          PROMPT.md alone" into a release only for a card with a live Plan Review `REVISE` projection,
          and that conjunct is what wedged RUFU-519 and RUFU-479: a card whose spec was authored while
          `workflowStepResults` was still `[]` (Plan Review never ran, or recorded no row) could never
          satisfy the predicate, so the planner's CORRECT no-op was charged as a failed dispatch and
          the card burned the filesystem-twin recovery budget until it was parked `failed`. Measured on
          RUFU-519: 10 planner dispatches over ~6.5 h, attempt `:25`, ending in a retry-exhaustion
          verdict about a specification that was already complete, with 15 more non-terminal cards
          carrying the same empty-projection row.

          `specReleasableUnchanged` therefore asks only what the release can honestly be proved from:
          the pass changed nothing, no dispatch-shape veto, and the artifact the planner left behind is
          non-empty, passes the ONE deterministic validator (`validateGeneratedPromptOnce`, never
          re-run and never weakened here), and is neither the engine's own seed prompt nor a
          `DUPLICATE:`-only redirect — the same two classifications `hold-release` and the board badge
          use, so triage cannot create a state the admission door then refuses. An empty, seed-only,
          redirect-only, structurally invalid or dangling-reference spec is still withheld and still
          charges the ordinary unchanged-spec failure.

          What did NOT move: `inPlanReviewRevisionEpisode` still labels the release reason and still
          gates the recycled-budget audit and the charge branch below. The Plan Review session-failure
          budget stays strictly `REVISE`-episode scoped, so a no-projection release writes no budget row
          and consumes no turn, and release still runs through `tryFinalizeExplicitDuplicateMarker` ->
          `finalizeApprovedTask` with its human-approval, gate-ordering, fingerprint and spec-drift
          checks intact.
          */
          const specReleasableUnchanged = !sessionFailureByDispatchShape
            && !artifactChangedByAttempt
            && written.trim().length > 0
            && !(await validateGeneratedPromptOnce())
            && !isUnplannedSeedPrompt(written, task.id, task.title, task.description)
            && !isDuplicateRedirectOnlyPrompt(written, task.title);
          if (specReleasableUnchanged && inPlanReviewRevisionEpisode) {
            const budget = await resolvePlanReviewSessionFailureBudget({ store: this.store }, task, settings);
            await this.store.logEntry(
              task.id,
              "Plan Review revision request found nothing to change — releasing the unchanged specification back to the gate",
              optionalStepRevisionLogOutcome(
                `PROMPT.md is identical to its pre-session content and still passes deterministic validation, `
                + `so the Plan Review gate re-decides instead of this being a session failure. `
                // Wording says "turn", not "attempt N/", so the budget ledger never mistakes this
                // informational marker for a consumed turn.
                + `Plan Review replan budget: turn ${budget.attempt}/${budget.cap}, ${budget.remaining} remaining.`,
                budget.revisionKey,
              ),
            );
            await emitPlanReviewSessionFailureBudgetAudit(this.store, {
              taskId: task.id,
              runContext: triageRunContext,
              budget,
              outcome: "spec-complete-recycled",
            });
          } else if (specReleasableUnchanged) {
            // FNXC:PlannerNoopRelease 2026-11-11-22:54 (RUFU-527): no projection, no budget row —
            // this release is proved by the artifact alone, so nothing here may touch the revision-keyed
            // ledger. The card still gets the one History sentence that explains why it is moving.
            await this.store.logEntry(
              task.id,
              PLANNER_NOOP_RELEASE_NO_PROJECTION_LOG,
              "PROMPT.md is identical to its pre-session content and passes deterministic validation, so the plan releases on its own merits instead of being charged as a failed planner session.",
            );
          }
          if (sessionFailureByDispatchShape || (!artifactChangedByAttempt && !specReleasableUnchanged)) {
            const liveTask = await Promise.resolve(this.store.getTask(task.id)).catch(() => task) ?? task;
            const transportFailure = getPlanningLifecycleLockTransportFailure(liveTask);
            /*
            FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
            The release door wins, always. An unchanged spec that is releasable on its own merits, or whose
            durable bytes still hash to the fingerprint the operator approved, releases forward and is
            charged NOTHING — the card is done planning, and a writer-shaped failure beside a released plan
            is not a reason to park it. Only a closed release door charges the episode, because charging an
            attempt that released would let the bound park a card the lane was about to hand off.

            The durable content, not `task.approvedPlanFingerprint` alone, is what the fingerprint is taken
            over: this is the same `written` string `finalizeApprovedTask` compares when it decides whether
            to re-ask for approval, so the two lanes cannot disagree about "same approved document?".
            */
            const outputBudgetScan = artifactChangedByAttempt
              ? { hit: false, rowCount: 0 }
              : await detectPromptWriteOutputBudgetAttempt(this.store, task.id, planningAttempt.startedAtIso);
            const approvedFingerprintMatchesDurable = typeof liveTask.approvedPlanFingerprint === "string"
              && liveTask.approvedPlanFingerprint === computePlanApprovalFingerprint(written ?? "");
            const releaseDoorOpen = specReleasableUnchanged || approvedFingerprintMatchesDurable;
            const chargeOutputBudget = outputBudgetScan.hit && !releaseDoorOpen;
            const outputBudgetStep = chargeOutputBudget
              ? advancePromptWriteOutputBudgetEpisode(liveTask, { specContent: written ?? "" })
              : null;
            /*
            FNXC:PromptWriteOutputBudget 2026-11-30-09:15 (RUFU-1067):
            A dispatch of a card that is already parked over the same bytes is a TOTAL no-op on this lane's
            writes: no second sentinel, no second History line, no second audit row, no cadence increment,
            and no Plan Review turn. The card's own disposition already explains it, and the owner sweep
            (`reconcile-prompt-write-output-budget-parks`) is the only thing allowed to move it - it lifts
            the park when the spec changes, and `buildManualRetryResetPatch` clears the episode when an
            operator retries. Anything this attempt wrote here would be a duplicate of a verdict already on
            the card, at poll cadence (RUFU-442).
            */
            if (outputBudgetStep?.carriedParked) {
              planLog.warn(`${task.id} already parked on an un-emittable specification — this attempt changed nothing and the owner sweep is the only re-admission door.`);
              return;
            }
            const failure = transportFailure
              ? `Planning lifecycle lock transport failure recorded at ${transportFailure.at}: ${transportFailure.message}`
              : fallbackDispatchBoundaryMissing
                ? `Planner runtime ${runtimeId} did not provide a fallback-dispatch settlement boundary for attempt ${planningAttempt.id}`
                : planningAttempt.fallbackEngaged
                  ? `Planner fallback engaged during attempt ${planningAttempt.id}`
                  : artifactUnreadableAtDisposition
                  ? /*
                    FNXC:PlanArtifactEvidence 2026-12-18-07:15 (RUFU-533):
                    An unreadable artifact at disposition proves nothing either way, so the verdict
                    must name that honest state instead of claiming the planner did not update the
                    file — the RUFU-519 defect in its inverse form.
                    */
                  `Planner attempt ${planningAttempt.id} left the authoritative PROMPT.md unreadable at disposition — whether it was updated could not be proved from the artifact`
                  : describeUnwrittenPlanArtifact(
                    planningAttempt.id,
                    planningAttempt.promptWriteRefusals,
                    chargeOutputBudget ? outputBudgetStep?.episode.truncationCount ?? 1 : 0,
                  );
            /*
            FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067):
            The ceiling parks, and the park is the whole disposition: no `escalatePlanningReseed`, no
            cadence increment, no Plan Review turn (this attempt spent none of that ledger), no `column`
            write, and no pause — FN-207/FN-217 keep a planning-lane park inside the planning lane. The
            borrowed `recoveryRetryCount` is left EXACTLY as it is rather than cleared or advanced: four
            other owners write that field, and RUFU-395 settled that a lane which borrows a counter must
            not spend it. The episode is the only number this park reads, and `buildManualRetryResetPatch`
            nulls that key, so one operator Retry really does restart the budget.
            */
            if (outputBudgetStep && outputBudgetStep.episode.escalation === "park") {
              const parkedEpisode = outputBudgetStep.episode;
              const parkError = buildPromptWriteOutputBudgetError({
                attempts: parkedEpisode.truncationCount,
                specBytes: Buffer.byteLength(written ?? "", "utf8"),
                limit: PROMPT_WRITE_OUTPUT_BUDGET_LIMIT,
              });
              planLog.warn(`${task.id} ${parkError}`);
              const parkHistory = `Specification write stopped after ${parkedEpisode.truncationCount} attempts that never reached the writer — the document is larger than one assistant message can emit. Publish it with fn_task_prompt_write stage "start"/"append"/"commit", or Retry to restart the budget.`;
              if (typeof this.store.logEntryOnce === "function") {
                await this.store.logEntryOnce(task.id, {
                  action: parkHistory,
                  outcome: "parked",
                  dedupeKey: `${PROMPT_WRITE_OUTPUT_BUDGET_EXHAUSTED}park:${parkedEpisode.specFingerprint}`,
                  windowMs: PROMPT_WRITE_OUTPUT_BUDGET_HISTORY_WINDOW_MS,
                }).catch(() => undefined);
              } else {
                await this.store.logEntry(task.id, parkHistory).catch(() => undefined);
              }
              await this.updatePlanningStateIfStillCurrent(task, {
                status: "failed",
                error: parkError,
                /*
                FNXC:PromptWriteOutputBudget 2026-11-30-08:10 (RUFU-1067):
                `recoveryRetryCount` is not written at all (the borrowed-counter rule above). The stale
                SCHEDULED WAKE is: the attempt before this one left `nextRecoveryAt` pointing at a cadence
                retry the park now supersedes, and `describeTaskRecoveryOwner` treats that pair as a live
                owner, which is precisely the condition that withholds the wedge alert. A card parked at a
                ceiling nobody can raise, with its one alert suppressed by a wake that will never run, is
                RUFU-485's silence again — so the wake is cleared and the count is not.
                */
                nextRecoveryAt: null,
                ...promptWriteOutputBudgetPatch(parkedEpisode),
              });
              await emitPromptWriteOutputBudgetParkAudit(this.store, {
                taskId: task.id,
                runContext: triageRunContext,
                truncationCount: parkedEpisode.truncationCount,
                specFingerprint: parkedEpisode.specFingerprint,
              });
              return;
            }
            if (outputBudgetStep) {
              // Below the ceiling: record the episode on its own key-level write so the next attempt
              // recognises its own predecessor, then let today's cadence decide the rebound.
              await this.updatePlanningStateIfStillCurrent(
                task,
                promptWriteOutputBudgetPatch(outputBudgetStep.episode),
              ).catch(() => undefined);
            }
            /*
            FNXC:PlanReplanSessionBudget 2026-09-21-10:45 (RUFU-251):
            Inside a live Plan Review REVISE episode this is a planner-session failure, so it consumes
            a turn of the Plan Review replan budget in addition to the filesystem-twin retry budget.
            Once the shared ceiling is reached the card parks for the operator instead of rebounding.
            */
            if (inPlanReviewRevisionEpisode
              && await this.parkIfPlanReviewSessionBudgetExhausted(task, settings, failure, triageRunContext)) {
              return;
            }
            const decision = computeRecoveryDecision({
              recoveryRetryCount: task.recoveryRetryCount,
              nextRecoveryAt: task.nextRecoveryAt,
            });

            if (decision.shouldRetry) {
              const retryMessage = `${failure} — retry ${decision.nextState.recoveryRetryCount}/${MAX_RECOVERY_RETRIES} in ${formatDelay(decision.delayMs)}.`;
              planLog.warn(`${task.id} ${retryMessage}`);
              await this.store.logEntry(task.id, retryMessage);
              await this.updatePlanningStateIfStillCurrent(task, {
                status: await this.resolvePlanningRetryHoldStatus(task, written),
                error: null,
                recoveryRetryCount: decision.nextState.recoveryRetryCount,
                nextRecoveryAt: decision.nextState.nextRecoveryAt,
              });
              return;
            }

            /*
            FNXC:RecoveryOwnership 2026-10-06-15:28:
            Planning transport/fallback exhaustion must return to the existing replan owner.
            A failed card has no automatic planning claimant, whereas needs-replan is consumed
            by triage under the planning lifecycle lock on the next admission pass.
            */
            /*
            FNXC:PlanningReseedCycleBudget 2026-10-22-11:08 (RUFU-768): this escalation used to grant an
            unbounded number of fresh cadences, because it cleared recoveryRetryCount and returned the
            card to needs-replan, which triage always consumes. The shared seam now counts granted cycles.
            */
            await this.escalatePlanningReseed(task, written, {
              message: `${failure} exhausted its retry cadence; scheduling a fresh planning replan.`,
              warn: true,
              clearPlanningFailure: true,
            });
            /*
            FNXC:PlanningBudgetAttribution 2026-11-11-22:54 (RUFU-527): the sentence above is the shape
            of the verdict, not an accounting statement. Say plainly who could have spent the counter
            and which ceiling is really ending the card, so a reader is never sent to repair the wrong
            budget (RUFU-519's operator-facing symptom).
            */
            const attribution = describeExhaustedPlanningBudgetAttribution(task, {
              retryCadence: MAX_RECOVERY_RETRIES,
              reseedCycleLimit: PLANNING_RESEED_CYCLE_LIMIT,
              reseedCyclesGranted: readPlanningReseedCycleCount(task),
            });
            if (attribution) await this.store.logEntry(task.id, attribution).catch(() => undefined);
            return;
          }

          const deterministicSpecFailure = await validateGeneratedPromptOnce();
          if (deterministicSpecFailure) {
            /*
            FNXC:PlanReplanSessionBudget 2026-09-21-10:45 (RUFU-251):
            A generated spec that fails deterministic validation is a failed planner session, not a
            malformed file: inside a live REVISE episode it charges the same Plan Review replan budget
            and parks on exhaustion rather than rebounding without a bound.
            */
            if (inPlanReviewRevisionEpisode
              && await this.parkIfPlanReviewSessionBudgetExhausted(task, settings, deterministicSpecFailure, triageRunContext)) {
              return;
            }

            /*
            FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485):
            A deterministic verdict that is already on record has been answered. RUFU-482 measured the cost
            of not knowing that: three planner sessions (02:18Z, 02:39Z, 02:49Z) produced the same refused
            note line and all three died on the same dangling-reference diagnostic, then the cadence and -
            since FN-9512 routed exhaustion through the shared RUFU-768 seam - up to a whole re-seed cycle
            of further identical sessions were spent on input that cannot change by itself, ending in a
            `failed` badge with no reader.

            The ladder keys on the refusal's IDENTITY, which is the diagnostic (the checker's own statement
            of what it refused), not on the whole spec: this branch is only reachable when the planner
            rewrote the artifact (`artifactChangedByAttempt` compares the PROMPT.md read before the attempt
            against the one read after it), so a spec-wide hash in the identity would make every reachable
            refusal a new episode and this park unreachable over exactly the shape above. The measured
            version of this comment first shipped the wider identity and the board test refused it; see the
            core FNXC block on the episode key for the full reasoning.

            Same verdict twice -> park, with a sentence whose remedies are reachable from the card. A
            DIFFERENT verdict is a different defect and keeps the full cadence, so a legitimate replan is
            never short-circuited. `task.status` is never part of the identity - RUFU-246 proved a
            status-bearing key makes every repair look like a first failure.
            */
            const rejectionStep = advanceDeterministicSpecRejectionEpisode(task, {
              diagnostic: deterministicSpecFailure,
              specContent: written,
            });
            if (rejectionStep.identicalRejection) {
              const parkError = buildDeterministicSpecExhaustedError({
                attempts: rejectionStep.episode.rejectionCount,
                diagnostic: deterministicSpecFailure,
              });
              const parked = deterministicSpecRejectionPatch(rejectionStep.episode);
              planLog.warn(`${task.id} ${parkError}`);
              const parkHistory = `Deterministic spec validation refused the same deterministic defect twice — parking stopped instead of re-planning. ${deterministicSpecFailure}`;
              if (typeof this.store.logEntryOnce === "function") {
                await this.store.logEntryOnce(task.id, {
                  action: parkHistory,
                  outcome: "parked",
                  dedupeKey: `${DETERMINISTIC_SPEC_VALIDATION_EXHAUSTED}park:${rejectionStep.episode.rejectionIdentity}`,
                  windowMs: DETERMINISTIC_SPEC_PARK_HISTORY_WINDOW_MS,
                }).catch(() => undefined);
              } else {
                await this.store.logEntry(task.id, parkHistory).catch(() => undefined);
              }
              /*
              FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485):
              No `escalatePlanningReseed` call and no cadence increment: the terminal write IS the
              disposition, so the card stops inside TWO sessions instead of nine and consumes no re-seed
              cycle. The counter is cleared (not advanced) because the terminal verdict is now keyed by the
              episode, and Manual Retry clears that episode - an inherited counter would leave the retried
              card one refusal from the same park, which is the same defect RUFU-395 fixed for
              `recoveryRetryCount` by borrowing it from four other owners.
              */
              await this.updatePlanningStateIfStillCurrent(task, {
                status: "failed",
                error: parkError,
                recoveryRetryCount: null,
                nextRecoveryAt: null,
                ...parked,
              });
              await emitDeterministicSpecRejectionParkAudit(this.store, {
                taskId: task.id,
                runContext: triageRunContext,
                rejectionCount: rejectionStep.episode.rejectionCount,
                rejectionIdentity: rejectionStep.episode.rejectionIdentity,
              });
              return;
            }

            const decision = computeRecoveryDecision({
              recoveryRetryCount: task.recoveryRetryCount,
              nextRecoveryAt: task.nextRecoveryAt,
            });

            if (decision.shouldRetry) {
              const attempt = decision.nextState.recoveryRetryCount;
              const delay = formatDelay(decision.delayMs);
              const retryMessage =
                `Generated plan failed deterministic validation (${deterministicSpecFailure}) — retry ${attempt}/${MAX_RECOVERY_RETRIES} in ${delay}.`;
              planLog.warn(`${task.id} ${retryMessage}`);
              await this.store.logEntry(task.id, retryMessage);
              await this.store.logEntry(
                task.id,
                "AI spec revision requested",
                `Deterministic plan validation rejected the generated plan: ${deterministicSpecFailure}`,
              ).catch(() => undefined);
              await this.updatePlanningStateIfStillCurrent(task, {
                status: await this.resolvePlanningRetryHoldStatus(task, written),
                error: null,
                recoveryRetryCount: decision.nextState.recoveryRetryCount,
                nextRecoveryAt: decision.nextState.nextRecoveryAt,
                // FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485): the first refusal of an
                // identity is recorded on the SAME write that schedules the retry, so the next attempt
                // can recognise its own predecessor. Key-level patch only — `sourceMetadata` is shared
                // with four other markers and a whole-object write would clobber them.
                ...deterministicSpecRejectionPatch(rejectionStep.episode),
              });
              return;
            }

            /*
            FNXC:PlanningReseedCycleBudget 2026-10-22-11:08 (RUFU-768): same ceiling as the clean-attempt
            escalation; a deterministic spec failure is a dead planner session and must consume a cycle.
            */
            await this.escalatePlanningReseed(task, written, {
              message: `Specification validation exhausted its retry cadence; scheduling a fresh planning replan.`,
              warn: false,
            });
            /*
            FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485):
            Reaching the re-seed seam means the verdict CHANGED, so this is a different defect: stamp the
            fresh episode beside the escalation (key-level, no lifecycle write) because the escalation
            clears the cadence counter, and a later refusal of THIS verdict must park instead of paying
            three more sessions.
            */
            await this.updatePlanningStateIfStillCurrent(task, deterministicSpecRejectionPatch(rejectionStep.episode));
            return;
          }

          // FNXC:TriagePlanningRetry 2026-08-03-00:20: A duplicate remains a separate closure
          // path, but fallback-authored or inherited markers cannot bypass clean-attempt admission.
          const duplicateReport: PlanningHandoffReport = { outcome: "parked", planningWorkItemId };
          if (await this.tryFinalizeExplicitDuplicateMarker(task, written, settings, {
            isReplan,
            feedback,
          }, duplicateReport)) {
            this.options.onSpecifyComplete?.(task, duplicateReport);
            return;
          }

          // FNXC:TriagePlanningRetry 2026-08-03-00:02: a clean replacement consumed no
          // recovery budget; clear it only after the finalization preconditions have passed.
          // FNXC:PlanningReseedCycleBudget 2026-10-22-11:08 (RUFU-768): a clean handoff also untaxes the
          // card's reseed ceiling, so only a fresh episode can charge it again.
          if (
            task.recoveryRetryCount != null
            || task.nextRecoveryAt != null
            || readPlanningReseedCycleCount(task) > 0
          ) {
            await this.updatePlanningStateIfStillCurrent(task, {
              error: null,
              recoveryRetryCount: null,
              nextRecoveryAt: null,
              ...planningReseedCycleResetPatch(),
            });
          }

          const finalizeReport = await this.finalizeApprovedTask(task, written, settings, {
            isReplan,
            feedback,
          });
          finalizeReport.planningWorkItemId = planningWorkItemId;
          this.options.onSpecifyComplete?.(task, finalizeReport);
        } finally {
          this.activeSessions.delete(task.id);
          stuckDetector?.untrackTask(task.id);
          await agentLogger.flush();
          /*
          FNXC:TokenAnalytics 2026-06-27-14:52:
          Every triage planning exit path, including APPROVE, retry, pause/stuck abort, split/delete, and rate-limit wrapper attempts, records the active session's actual model before disposal so by-model analytics do not collapse triage usage to missing buckets.
          */
          await this.recordTriageSessionTokenUsage(task.id, session, { agentId: triageRunContext.agentId });
          const livePlanningTask = await this.store.getTask(task.id);
          if (livePlanningTask) {
            const planningEnd = finalizePlanningSegment(livePlanningTask);
            if (planningEnd.planningStartedAt === null) await this.store.updateTask(task.id, planningEnd);
          }
          session.dispose();
        }
      };

      const retryableWork = () => withRateLimitRetry(agentWork, {
        onRetry: (attempt, delayMs, error) => {
          const delaySec = Math.round(delayMs / 1000);
          planLog.warn(`⏳ ${task.id} rate limited — retry ${attempt} in ${delaySec}s: ${error.message}`);
          this.store.logEntry(task.id, `Rate limited — retry ${attempt} in ${delaySec}s`).catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            planLog.warn(`${task.id}: failed to log rate-limit retry entry: ${msg}`);
          });
        },
      });

      const heldHostSlot = takePreHeldExecutorSlot(task.id, true);
      if (this.options.semaphore && heldHostSlot) {
        // Coordinator already owns this top-level slot; run directly so it
        // cannot jump the arrival-ordered queue after age-based admission.
        try {
          await retryableWork();
        } finally {
          this.options.semaphore.release();
        }
      } else if (this.options.semaphore) {
        await this.options.semaphore.run(retryableWork, PRIORITY_SPECIFY);
      } else {
        await retryableWork();
      }
    } catch (err: unknown) {
      const { message: errorMessage, detail: errorDetail, stack: errorStack } = formatError(err);
      /*
      FNXC:PlanningFenceRecovery 2026-10-02-01:20 (RUFU-288):
      Classify the fence refusal once, up front, from BOTH the message and the cause chain. RUFU-287
      is the motivating loss: the same 5 s planning-lifecycle-lock grant timeout that the plan-capture
      seam classifies and retries with backoff was re-wrapped by the fence as
      `workflow-principal-fence-unavailable:triage`, matched no classifier, and burned all three
      authoring attempts into `PLANNING_FAILED_EXHAUSTED` — an authoring verdict on infrastructure.
      */
      const planningFenceFailure = classifyWorkflowPrincipalFenceFailure(err, errorMessage);
      /*
      FNXC:DependencyRefusal 2026-11-19-00:45 (RUFU-552):
      Classify a dependency-domain refusal up front, beside the fence classification, and key it on the
      error's stable `code` - never on message prose. Every tool boundary now refuses these in band, so a
      refusal that reaches this catch came from a producer that lane did not reach; attributing it is still
      required, because unclassified it falls to the generic path and a card whose ONLY defect was an
      impossible dependency proposal ends up reading as a specification that failed to be written.
      */
      const dependencyRefusal = dependencyDomainRefusal(err);
      /*
      FNXC:PlanningContinuationDispatch 2026-09-06-02:28:
      Recovery writes belong only to a planner that acquired the durable task-status claim. If the
      dispatch-claim read fails first, triage must fail closed and leave the dispatcher's running row
      and task state untouched; otherwise this losing attempt can mask the active graph with a retry
      or failed planning status. Keep this ownership proof outside `agentWork` so every outer catch
      branch is fenced, including transport and previously unclassified errors.
      */
      if (!planningStateClaimAcquired) {
        planLog.warn(
          `${task.id}: planning setup failed before status ownership was acquired; leaving task state unchanged: ${errorMessage}`,
        );
        return;
      }
      // Race condition: task was deleted (e.g. as a duplicate) between listTasks()
      // and specifyTask(). The file is gone, so just log and skip — no point retrying.
      if ((err as Record<string, unknown>).code === "ENOENT") {
        planLog.log(`${task.id} no longer exists — skipping`);
      } else if (err instanceof TaskDeletedError) {
        planLog.log(`[triage] ${task.id}: skipping spec write — task soft-deleted`);
        this.disposeSubagentsForTask(task.id, "task soft-deleted");
        return;
      } else if (this.pauseAborted.has(task.id)) {
        // Pause (global or engine) — clear planning status without reporting an error
        this.pauseAborted.delete(task.id);
        planLog.log(`${task.id} aborted by pause — clearing status`);
        // For interrupted recovery states, restore the original triage-held status;
        // otherwise clear to null so the next poll can re-pick ordinary tasks up.
        const restoreStatus = this.restoreStatusAfterInterruptedTriageWork(task);
        await this.updatePlanningStateIfStillCurrent(task, { status: restoreStatus }).catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          planLog.warn(`${task.id}: failed to restore status to '${restoreStatus}' during pause-abort error cleanup: ${msg}`);
        });
      } else if (this.stuckAborted.has(task.id)) {
        this.stuckAborted.delete(task.id);
        await this.handleStuckAbortRequeue(task, "catch");
      } else {
        // FNXC:ProviderRateLimitIsolation 2026-07-21-18:00: preserve the resolved
        // planning provider so health recovery can resume only its parked lane.
        if (this.options.usageLimitPauser && isUsageLimitError(errorMessage)) {
          await this.options.usageLimitPauser.onUsageLimitHit(
            "triage",
            task.id,
            errorMessage,
            activePlanningProvider,
          );
        } else if (err instanceof ModelFallbackExhaustedError) {
          /*
          FNXC:TriageModelFallback 2026-07-02-00:00:
          Exhausted planner model fallback is terminal and operator-actionable: clearing status lets the scheduler recreate the same primary/fallback pair forever, so triage persists a failed task error with the bounded attempt count and sanitized provider reason.
          */
          const failureMessage =
            `Triage failed: unable to select a usable model after ${err.attempts} attempt${err.attempts === 1 ? "" : "s"}. ${err.message}`;
          planLog.error(`✗ ${task.id} planner model fallback exhausted: ${failureMessage}`);
          await this.store.logEntry(task.id, failureMessage).catch((logErr: unknown) => {
            const msg = logErr instanceof Error ? logErr.message : String(logErr);
            planLog.warn(`${task.id}: failed to log planner fallback exhaustion: ${msg}`);
          });
          const persisted = await this.updatePlanningStateIfStillCurrent(task, {
            status: "failed",
            error: failureMessage,
            recoveryRetryCount: null,
            nextRecoveryAt: null,
          }).catch((updateErr: unknown) => {
            const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
            planLog.warn(`${task.id}: failed to persist planner fallback exhaustion: ${msg}`);
            return false;
          });
          if (!persisted) return;
          this.options.onSpecifyError?.(task, err);
          return;
        } else if (isOperatorActionableAgentError(errorMessage) && !isTransientError(errorMessage)) {
          /*
          FNXC:TriageAuth 2026-07-14-15:46:
          Provider credentials, OAuth grants, billing, and model-access failures require operator action. Triage must park the task as failed instead of restoring its claimable status, because the scheduler otherwise repeats the same specification attempt every poll while no external state has changed.

          FNXC:TriageAuth 2026-07-14-16:08:
          Transient infrastructure signals take precedence when an error also mentions credentials, such as a connection reset during refresh. Those mixed failures keep the bounded retry policy; only genuinely permanent authentication failures park immediately.
          */
          const failureMessage = `Specification failed: ${errorMessage}`;
          planLog.error(`✗ ${task.id} planning needs operator action: ${errorDetail}`);
          await this.store.logEntry(task.id, failureMessage, errorStack).catch((logErr: unknown) => {
            const msg = logErr instanceof Error ? logErr.message : String(logErr);
            planLog.warn(`${task.id}: failed to persist operator-actionable specification failure: ${msg}`);
          });
          const persisted = await this.updatePlanningStateIfStillCurrent(task, {
            status: "failed",
            error: failureMessage,
            recoveryRetryCount: null,
            nextRecoveryAt: null,
          }).catch((updateErr: unknown) => {
            const msg = updateErr instanceof Error ? updateErr.message : String(updateErr);
            planLog.warn(`${task.id}: failed to park operator-actionable specification failure: ${msg}`);
            return false;
          });
          if (!persisted) return;
          this.options.onSpecifyError?.(task, err instanceof Error ? err : new Error(errorMessage));
          return;
        } else if (isUnavailablePlanLockError(err)) {
          /*
          FNXC:SpecLock 2026-09-07-05:09:
          Parser failures are deterministic for a given source hash. Retrying that identical prompt
          burns the planning budget without changing its structural verdict; retain the hash so a
          changed prompt gets one ordinary recovery attempt while the repeat parks immediately.
          */
          /*
          FNXC:PromptWriteIntegrity 2026-11-11-22:52 (RUFU-534):
          Measure SIZE before any sentence exculpates operator heading shape. A model-side truncation
          (RUFU-519) can leave a spec too short to carry its lockable sections, so the lock reports the
          section as `unavailable` and the old path blamed heading shape and offered a retry that only
          re-truncates. When the live spec is a material shrink of the largest durable `plan` revision, park
          PLANNING_FAILED_SPEC_PROMPT_SHRUNK naming the recovery revision and RETURN — no heading-shape blame,
          no retry. A non-shrink or an unmeasurable verdict falls through, and `headingExculpation` below then
          states which of those two it was, so the residual path can never silently claim "headings are not
          the cause" over an unmeasured size.
          */
          const shrink = await this.evaluatePlanningPromptShrink(task);
          if (shrink.kind === "shrink") {
            const shrunkMessage = `PLANNING_FAILED_SPEC_PROMPT_SHRUNK: spec fell from ${shrink.fromBytes} B to ${shrink.toBytes} B; recover from task document "plan" revision ${shrink.revision}`;
            await this.store.logEntry(task.id, `${shrunkMessage}. The spec was truncated; do not retry the planner — recover the named revision.`).catch(() => undefined);
            const persisted = await this.updatePlanningStateIfStillCurrent(task, () => ({
              status: "failed", error: shrunkMessage, recoveryRetryCount: null, nextRecoveryAt: null, planningFailure: null,
            })).catch(async (writeError: unknown) => {
              await this.parkPlanningRecoveryWriteFailure(task, shrunkMessage, writeError);
              return false;
            });
            if (!persisted) return;
            return;
          }
          /*
          FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752):
          Site B - repair before refusal, at the spec lock's own refusal seam. RUFU-489's shape: the
          duplicate verdict was correct but nothing converged it, so the card parked `failed` on the
          shared budget with no owner for the defect itself. This seam runs the SAME core helper as
          Site A on the durable draft; a granted repair is written here and the card returns to the
          planning lane instead of parking. A spent episode is its own honest terminal BEFORE the
          shared-budget terminal. Whatever falls through keeps today's arms, but the heading
          exculpation is only honest where nothing was repaired: an engaged repair attempt replaces
          it with text naming the repair outcome and the operator's remedy.
          */
          const specShapeRepair = await this.attemptSpecShapeRepairAtSpecLock(task, err);
          if (specShapeRepair.disposition === "handled") return;
          const headingExculpation = specShapeRepair.exculpation ?? (shrink.kind === "unmeasurable"
            ? "Operator description headings are not the cause, and prompt size could not be measured against a durable copy"
            : `Operator description headings are not the cause, and prompt size was checked at ${shrink.liveBytes} B against a ${shrink.mirrorBytes} B durable copy with no material shrink`);
          const prior = getPlanningSpecLockUnavailableFailure(task);
          const sections = err.unavailableSections.join(", ") || "unknown section";
          const failureMessage = `PLANNING_FAILED_SPEC_LOCK_UNAVAILABLE: ${err.reason} (${sections})`;
          /*
          FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752):
          Every arm below that still parks names the operator's concrete remedy in History. The
          remedy is reachable by a human and is the same across arms: fix the duplicate at its
          source (the on-disk PROMPT.md or the card description that quotes a section heading),
          then Retry - a changed spec earns a fresh repair budget through the episode's
          `input-changed` door.
          */
          const operatorRemedy = "Operator remedy: edit the on-disk PROMPT.md so the required section appears exactly once, or fix the card description that quotes a section heading, then Retry - a changed spec earns a fresh repair budget";
          /*
          FNXC:SpecLockGuard 2026-11-19-10:15 (RUFU-535):
          The parked `task.error` above stays byte-exact — two fixtures pin it and the shrink suite
          asserts its own verdict never mentions `mission-missing` — so the named cause travels on the
          HISTORY LINE only, as one extra sentence beside RUFU-534's size clause. That ordering is the
          division of labour between the two cards: the neighbour's sentence says whether the spec was
          DAMAGED, this one says the spec's own authoring shape can never be approved, and a probe-less
          error (a replay, a diagnostic throw) keeps the legacy bytes unchanged because the sentence is
          empty then.
          */
          const namedCause = err.probe ? ` ${err.probe.summary}` : "";
          if (prior?.sourceHash === err.sourceHash) {
            await this.store.logEntry(task.id, `${failureMessage}; identical prompt parse verdict repeated. ${headingExculpation}.${namedCause} ${operatorRemedy}.`).catch(() => undefined);
            const persisted = await this.updatePlanningStateIfStillCurrent(task, () => ({
              status: "failed", error: failureMessage, recoveryRetryCount: null, nextRecoveryAt: null, planningFailure: null,
            })).catch(async (writeError: unknown) => {
              await this.parkPlanningRecoveryWriteFailure(task, failureMessage, writeError);
              return false;
            });
            if (!persisted) return;
            return;
          }
          const decision = computeRecoveryDecision({ recoveryRetryCount: task.recoveryRetryCount, nextRecoveryAt: task.nextRecoveryAt });
          /*
          FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752):
          Trace honesty: the "retrying once" line is written ONLY where a retry actually follows.
          It used to be logged before the `decision.shouldRetry` check, so the budget-spent arm
          below promised a retry while writing `status: "failed"` - the dishonest trace this card
          removes. The retry line's bytes are unchanged for the retry arm itself.
          */
          if (decision.shouldRetry) {
            const retryMessage = `${failureMessage}; recording deterministic parser evidence and retrying once for changed prompt text. ${headingExculpation}.${namedCause}`;
            await this.store.logEntry(task.id, retryMessage).catch(() => undefined);
            const retryHoldStatus = await this.resolvePlanningRetryHoldStatus(task);
            await this.updatePlanningStateIfStillCurrent(task, (live) => ({
              planningFailure: {
                ...(live.planningFailure ?? {}),
                specLockUnavailable: {
                  sourceHash: err.sourceHash,
                  reason: err.reason,
                  sections: err.unavailableSections,
                  at: new Date().toISOString(),
                  attempt: decision.nextState.recoveryRetryCount ?? null,
                },
              },
              status: retryHoldStatus,
              error: null,
              recoveryRetryCount: decision.nextState.recoveryRetryCount,
              nextRecoveryAt: decision.nextState.nextRecoveryAt,
            })).catch(async (writeError: unknown) => {
              await this.parkPlanningRecoveryWriteFailure(task, failureMessage, writeError);
            });
            return;
          }
          const parkMessage = `${failureMessage}; recovery budget spent without a converging spec. ${headingExculpation}.${namedCause} ${operatorRemedy}.`;
          await this.store.logEntry(task.id, parkMessage).catch(() => undefined);
          const persisted = await this.updatePlanningStateIfStillCurrent(task, () => ({
            status: "failed", error: failureMessage, recoveryRetryCount: null, nextRecoveryAt: null, planningFailure: null,
          })).catch(async (writeError: unknown) => {
            await this.parkPlanningRecoveryWriteFailure(task, failureMessage, writeError);
            return false;
          });
          if (!persisted) return;
          return;
        } else if (isPlanningLifecycleLockTransportError(err)) {
          /*
          FNXC:PlanningDependencyReseed 2026-08-09-21:53:
          A fail-closed lifecycle-lock transport rejection is infrastructure, not planner authoring.
          Issue #3394 showed retries could turn a complete spec into a false unchanged-PROMPT verdict;
          persist its marker because retry ownership can move across processes and restarts.

          FNXC:PlanningLifecycleLockContentionGrace 2026-12-16-21:20 (RUFU-1444):
          The refusal is now replayable: the producer's structured fields (reason class, holder label
          and pid, measured budget/waited) are copied DEFENSIVELY off the typed error — never parsed
          from prose — into the persisted marker and named on the retry/exhaustion log lines, so an
          operator can see which session blocked this card and for how long. The `error` string on
          exhaustion keeps its `Planning lifecycle lock transport failure: <message>` prefix shape so
          existing parks stay classifiable; the extra context rides the log lines, not the error.
          */
          const failureMessage = `Planning lifecycle lock transport failure: ${errorMessage}`;
          const errDetail = err as { reason?: unknown; holder?: { label?: unknown; pid?: unknown } | null; budgetMs?: unknown; waitedMs?: unknown };
          const reasonValue = typeof errDetail.reason === "string"
            && (PLANNING_LIFECYCLE_LOCK_TRANSPORT_REASONS as readonly string[]).includes(errDetail.reason)
            ? (errDetail.reason as PlanningLifecycleLockTransportFailure["reason"])
            : undefined;
          const holderLabel = typeof errDetail.holder?.label === "string" ? errDetail.holder.label : undefined;
          const holderPid = typeof errDetail.holder?.pid === "number" && Number.isFinite(errDetail.holder.pid) ? errDetail.holder.pid : undefined;
          const budgetMs = typeof errDetail.budgetMs === "number" && Number.isFinite(errDetail.budgetMs) ? errDetail.budgetMs : undefined;
          const waitedMs = typeof errDetail.waitedMs === "number" && Number.isFinite(errDetail.waitedMs) ? errDetail.waitedMs : undefined;
          const evidenceSuffix = [
            reasonValue ? `reason=${reasonValue}` : null,
            holderLabel ? `holder=${holderLabel}` : null,
            holderPid !== undefined ? `pid=${holderPid}` : null,
            budgetMs !== undefined ? `budget=${budgetMs}ms` : null,
            waitedMs !== undefined ? `waited=${waitedMs}ms` : null,
          ].filter((part): part is string => part !== null);
          const decision = computeRecoveryDecision({
            recoveryRetryCount: task.recoveryRetryCount,
            nextRecoveryAt: task.nextRecoveryAt,
          });
          const persistMarker = (live: Task) => ({
            planningFailure: {
              ...(live.planningFailure ?? {}),
              lifecycleLockTransport: {
                message: errorMessage,
                at: new Date().toISOString(),
                attempt: decision.nextState.recoveryRetryCount ?? null,
                ...(reasonValue !== undefined ? { reason: reasonValue } : {}),
                ...(holderLabel !== undefined ? { holderLabel } : {}),
                ...(holderPid !== undefined ? { holderPid } : {}),
                ...(budgetMs !== undefined ? { budgetMs } : {}),
                ...(waitedMs !== undefined ? { waitedMs } : {}),
              },
            },
          });
          if (decision.shouldRetry) {
            const retryMessage = `${failureMessage} — retry ${decision.nextState.recoveryRetryCount}/${MAX_RECOVERY_RETRIES} in ${formatDelay(decision.delayMs)}${evidenceSuffix.length > 0 ? ` [${evidenceSuffix.join(", ")}]` : ""}.`;
            planLog.warn(`${task.id} ${retryMessage}`);
            await this.store.logEntry(task.id, retryMessage).catch(() => undefined);
            const retryHoldStatus = await this.resolvePlanningRetryHoldStatus(task);
            await this.updatePlanningStateIfStillCurrent(task, (live) => ({
              ...persistMarker(live),
              status: retryHoldStatus,
              error: null,
              recoveryRetryCount: decision.nextState.recoveryRetryCount,
              nextRecoveryAt: decision.nextState.nextRecoveryAt,
            })).catch(async (writeError: unknown) => {
              await this.parkPlanningRecoveryWriteFailure(task, failureMessage, writeError);
            });
            return;
          }
          await this.store.logEntry(task.id, `${failureMessage}${evidenceSuffix.length > 0 ? ` [${evidenceSuffix.join(", ")}]` : ""}`).catch(() => undefined);
          const persisted = await this.updatePlanningStateIfStillCurrent(task, () => ({
            status: "failed", error: failureMessage, recoveryRetryCount: null, nextRecoveryAt: null, planningFailure: null,
          })).catch(async (writeError: unknown) => {
            await this.parkPlanningRecoveryWriteFailure(task, failureMessage, writeError);
            return false;
          });
          if (!persisted) return;
          return;
        } else if (planningFenceFailure) {
          /*
          FNXC:PlanningFenceRecovery 2026-10-02-01:20 (RUFU-288):
          A refusal from the durable planning-lane fence is planning infrastructure: it says nothing
          about whether this spec is writable, so it must not consume the authoring budget that triage
          otherwise parks terminally as `PLANNING_FAILED_EXHAUSTED` with the planner's reasoning
          attached. The card keeps a bounded retry with backoff on the shared `recoveryRetryCount` /
          `nextRecoveryAt` pair, `error` stays null so a retry hold never reads as a spec-authoring
          failure, and the fence marker persists which availability requirement refused plus the
          episode start. On exhaustion the park is named (`PLANNING_FENCE_UNAVAILABLE:`) and keeps its
          evidence: the same contract as the lifecycle-lock branch above, plus a durable selector the
          `reconcile-planning-fence-park` sweep can use once the fence recovers.
          */
          const fenceRequirementText = describeWorkflowPrincipalFenceRequirement(planningFenceFailure);
          const fenceFailureMessage = `${PLANNING_FENCE_PARK_ERROR_PREFIX} durable planning handoff refused by the workflow-principal fence (role=${planningFenceFailure.role}) — ${fenceRequirementText}`;
          const fenceDecision = computeRecoveryDecision({
            recoveryRetryCount: task.recoveryRetryCount,
            nextRecoveryAt: task.nextRecoveryAt,
          });
          const persistFenceEvidence = (live: Task) => {
            const prior = getPlanningPrincipalFenceFailure(live);
            const nowIso = new Date().toISOString();
            return {
              planningFailure: {
                ...(live.planningFailure ?? {}),
                principalFence: {
                  role: planningFenceFailure.role,
                  requirement: planningFenceFailure.requirement,
                  detail: planningFenceFailure.detail,
                  firstAt: prior?.firstAt ?? nowIso,
                  at: nowIso,
                  attempt: fenceDecision.nextState.recoveryRetryCount ?? null,
                  // The sweep owns this counter; a triage-side retry or park must not erase the
                  // evidence of how many automatic re-queues this episode already consumed.
                  requeueCount: prior?.requeueCount ?? null,
                },
              },
            };
          };
          if (fenceDecision.shouldRetry) {
            const retryMessage = `${fenceFailureMessage} — retry ${fenceDecision.nextState.recoveryRetryCount}/${MAX_RECOVERY_RETRIES} in ${formatDelay(fenceDecision.delayMs)}. Planning infrastructure, not spec authoring.`;
            planLog.warn(`⛓ ${task.id} ${retryMessage}`);
            await this.store.logEntry(task.id, retryMessage).catch((_err: unknown) => { /* best-effort visibility */ });
            const retryHoldStatus = await this.resolvePlanningRetryHoldStatus(task);
            await this.updatePlanningStateIfStillCurrent(task, (live) => ({
              ...persistFenceEvidence(live),
              status: retryHoldStatus,
              error: null,
              recoveryRetryCount: fenceDecision.nextState.recoveryRetryCount,
              nextRecoveryAt: fenceDecision.nextState.nextRecoveryAt,
            })).catch(async (writeError: unknown) => {
              await this.parkPlanningRecoveryWriteFailure(task, fenceFailureMessage, writeError);
            });
            return;
          }
          const fenceExhaustedMessage = `${fenceFailureMessage} — ${MAX_RECOVERY_RETRIES} attempts exhausted. Self-healing re-probes this card (reconcile-planning-fence-park); retry forces one now.`;
          planLog.error(`✗ ${task.id} ${fenceExhaustedMessage}`);
          await this.store.logEntry(task.id, fenceExhaustedMessage).catch((_err: unknown) => { /* best-effort visibility */ });
          const persistedFencePark = await this.updatePlanningStateIfStillCurrent(task, (live) => ({
            ...persistFenceEvidence(live),
            status: "failed",
            error: fenceExhaustedMessage,
            recoveryRetryCount: null,
            nextRecoveryAt: null,
          })).catch(async (writeError: unknown) => {
            await this.parkPlanningRecoveryWriteFailure(task, fenceFailureMessage, writeError);
            return false;
          });
          if (!persistedFencePark) return;
          return;
        } else if (dependencyRefusal) {
          /*
          FNXC:DependencyRefusal 2026-11-19-00:45 (RUFU-552):
          A refused dependency is a board rule, not planner authoring, and the recovery shape matters more
          here than the label. RUFU-768 measured why: a cadence budget that clears its own counter when it
          returns `needs-replan` re-admits forever, because `needs-replan` always has an automatic planning
          claimant, while the honest terminal shape is the SHARED re-seed ceiling - a `failed` card has no
          claimant at all. So this arm charges `escalatePlanningReseed` and nothing else: the existing
          `sourceMetadata.planningReseedCycles` counter, the existing `PLANNING_RESEED_CYCLE_EXHAUSTED:` park,
          the existing `task:planning-reseed-cycle` row. It writes no `recoveryRetryCount`, no `nextRecoveryAt`
          and no `error`, so an impossible dependency proposal can never spend the three authoring retries,
          and it authors no new error prefix: production has no writer of `PLANNING_FAILED_EXHAUSTED` any more
          and reviving one is the exact laundering this card removes. The refused edge rides the re-seed's
          History line, where the operator reads it.
          */
          await this.escalatePlanningReseed(task, undefined, {
            message: `Planning attempted a dependency the board refuses: ${dependencyRefusal.summary}`,
            warn: true,
          });
          return;
        } else if (isTransientError(errorMessage)) {
          // Transient network/infrastructure error — use bounded recovery policy
          const decision = computeRecoveryDecision({
            recoveryRetryCount: task.recoveryRetryCount,
            nextRecoveryAt: task.nextRecoveryAt,
          });

          if (decision.shouldRetry) {
            const attempt = decision.nextState.recoveryRetryCount;
            const delay = formatDelay(decision.delayMs);
            // Silent transient errors (e.g., "request was aborted") are noisy — skip logging
            if (!isSilentTransientError(errorMessage)) {
              planLog.warn(`⚡ ${task.id} transient error during triage — retry ${attempt}/${MAX_RECOVERY_RETRIES} in ${delay}: ${errorMessage}`);
              await this.store.logEntry(task.id, `Transient error during specification (retry ${attempt}/${MAX_RECOVERY_RETRIES} in ${delay}): ${errorMessage}`).catch((err: unknown) => {
                const msg = err instanceof Error ? err.message : String(err);
                planLog.warn(`${task.id}: failed to log transient-error retry entry: ${msg}`);
              });
            }
            const restoreStatus = await this.resolvePlanningRetryHoldStatus(task);
            await this.updatePlanningStateIfStillCurrent(task, {
              status: restoreStatus,
              recoveryRetryCount: decision.nextState.recoveryRetryCount,
              nextRecoveryAt: decision.nextState.nextRecoveryAt,
            }).catch((err: unknown) => {
              const msg = err instanceof Error ? err.message : String(err);
              planLog.warn(`${task.id}: failed to restore status to '${restoreStatus}' during transient-error retry scheduling: ${msg}`);
            });
            return;
          }

          planLog.warn(`⚡ ${task.id} transient error retry cadence exhausted; scheduling a fresh replan`);
          await this.store.logEntry(task.id, "Transient planning recovery exhausted its retry cadence; scheduling a fresh replan.").catch(() => undefined);
          await this.updatePlanningStateIfStillCurrent(task, {
            status: await this.resolvePlanningRetryHoldStatus(task),
            error: null,
            recoveryRetryCount: null,
            recoveryDisposition: "escalated-reseed",
            nextRecoveryAt: null,
          });
          /*
          FNXC:RecoveryOwnership 2026-10-08-13:32 (merge origin/main): this line's `onSpecifyError` notify hook was
          dropped HERE on purpose. Upstream FN-9512 turned this exit into a reseed and pinned the absence with
          `expect(onSpecifyError).not.toHaveBeenCalled()` — a card being handed back to the planning owner is not a
          triage failure, and the hook is a "Triage failed for X" runtime-log line an operator reads as terminal.
          The planner error is still carried by `planLog.warn` above and by the card's task-log entry.
          */
          return;
        }
        /*
        FNXC:TriagePlanningRetry 2026-08-10-18:32:
        UNCLASSIFIED planning failures are bounded. This branch is the catch-all for every error the
        classifiers above did not recognize, and it used to restore the card's claimable status and
        write NOTHING else — no counter, no `nextRecoveryAt`, no park. Triage rediscovery therefore
        re-admitted the card on the very next poll, forever, and `replaceActiveTaskWorkflowContinuation`
        replaced the terminal work item with a fresh one carrying no attempt count, so nothing anywhere
        recorded that the task had already failed N times.

        Measured cost of that hole: `"Request timed out."` (unrecognized until the companion fix to
        `transient-error-patterns.ts`) produced 48 failures across 10 tasks in 30 hours with zero
        backoff — FN-8950 burned 8 consecutive attempts over ~8 hours and never reached implementation.
        Classifying that ONE string fixes that ONE symptom; this budget is what makes the NEXT
        unrecognized error string fail safely instead of looping for a day.

        Deliberately reuses the `recoveryRetryCount`/`nextRecoveryAt` pair (and its 60s/120s/300s
        jittered backoff) that the transient branch above already uses, rather than adding a parallel
        counter: the budget answers "this task keeps failing to plan", which is true regardless of
        which classifier recognized the error, and sharing it avoids a schema migration for a counter
        that means the same thing.

        FNXC:RecoveryOwnership 2026-10-08-13:16 (merge origin/main): on exhaustion the card is reseeded
        into the planning lane's replan state, NOT parked `failed`. Upstream FN-9512 removed the
        `PLANNING_FAILED_EXHAUSTED:` terminal park because a failed row has no automatic planning
        claimant; `planning-handoff-recovery.ts` and the RUFU-288 fence sweep still READ that prefix for
        rows written by earlier builds, but no new row is written with it.
        */
        const genericDecision = computeRecoveryDecision({
          recoveryRetryCount: task.recoveryRetryCount,
          nextRecoveryAt: task.nextRecoveryAt,
        });
        planLog.error(`✗ ${task.id} planning failed:`, errorDetail);
        /*
        FNXC:DiagnosticLogDedupe 2026-10-11-22:51 (RUFU-643):
        This was the fattest writer on the live board: 7,942 `Specification failed: …` rows, 14.0 MB,
        because the sentence carries a JS stack and every unclassified planning failure re-stated it —
        including `Failed query: insert into "project"."workflow_work_items" (…)`, whose message IS the
        whole failed statement (3.7 KB per entry, 3,107 entries). The engine log still gets the full
        `errorDetail` on every pass through `planLog.error` above; the card needs the failure once per
        episode, not once per poll. Keyed on a fingerprint of the message, so a DIFFERENT fault is still
        news and the first sighting keeps its stack.
        */
        if (errorStack) {
          await logDiagnosticOnce(this.store, task.id, {
            action: `Specification failed: ${errorMessage}`,
            outcome: errorStack,
            dedupeKey: `specification-failure:${diagnosticSignature(errorMessage)}`,
            onWarn: (msg) => planLog.warn(`${task.id}: failed to persist specification-failure stack trace: ${msg}`),
          });
        }

        if (genericDecision.shouldRetry) {
          const attempt = genericDecision.nextState.recoveryRetryCount;
          const delay = formatDelay(genericDecision.delayMs);
          planLog.warn(`⚡ ${task.id} planning failed — retry ${attempt}/${MAX_RECOVERY_RETRIES} in ${delay}: ${errorMessage}`);
          /*
          FNXC:DiagnosticLogDedupe 2026-10-11-22:51 (RUFU-643):
          The attempt number stays in the key so the bounded 1/2/3 ladder still reads as a ladder on the
          card; only a re-entry into the SAME attempt (the usual shape after a restart, which is what
          RUFU-642 makes frequent) is suppressed.
          */
          await logDiagnosticOnce(this.store, task.id, {
            action: `Specification failed (retry ${attempt}/${MAX_RECOVERY_RETRIES} in ${delay}): ${errorMessage}`,
            dedupeKey: `specification-failure-retry:${attempt}:${diagnosticSignature(errorMessage)}`,
            onWarn: (msg) => planLog.warn(`${task.id}: failed to log planning-failure retry entry: ${msg}`),
          });
          // For interrupted recovery states, restore the original triage-held status;
          // otherwise clear to null so the next poll can re-pick ordinary tasks up.
          const restoreStatus = await this.resolvePlanningRetryHoldStatus(task);
          await this.updatePlanningStateIfStillCurrent(task, {
            status: restoreStatus,
            recoveryRetryCount: genericDecision.nextState.recoveryRetryCount,
            nextRecoveryAt: genericDecision.nextState.nextRecoveryAt,
          }).catch((restoreErr: unknown) => {
            const msg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
            planLog.warn(`${task.id}: failed to restore status to '${restoreStatus}' after planning error: ${msg}`);
          });
          this.options.onSpecifyError?.(task, err instanceof Error ? err : new Error(errorMessage));
          return;
        }

        /*
        FNXC:RecoveryOwnership 2026-10-06-15:28:
        Unknown planning faults still belong to triage after their bounded verification cadence.
        Reset to the existing replan admission state instead of leaving a failed row with no worker.
        */
        planLog.warn(`⚡ ${task.id} planning retries exhausted; scheduling a fresh replan`);
        await this.store.logEntry(task.id, "Planning recovery exhausted its retry cadence; scheduling a fresh replan.").catch(() => undefined);
        await this.updatePlanningStateIfStillCurrent(task, {
          status: await this.resolvePlanningRetryHoldStatus(task),
          error: null,
          recoveryRetryCount: null,
          recoveryDisposition: "escalated-reseed",
          nextRecoveryAt: null,
          /*
          FNXC:PlanningFenceRecovery 2026-10-02-01:20 (RUFU-288):
          An exhausted UNCLASSIFIED failure is an authoring terminal park, so any earlier
          infrastructure marker must leave with the transient fields. A surviving fence marker would
          show an operator an infrastructure badge on a card whose real problem was the spec, and
          would keep the episode evidence for a refusal this card is no longer waiting on. Every
          other planning park that clears its transient fields clears this field with them; this
          branch was the one that did not.
          */
          planningFailure: null,
        }).catch((restoreErr: unknown) => {
          const msg = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
          planLog.warn(`${task.id}: failed to schedule fresh planning replan: ${msg}`);
        });
        /*
        FNXC:RecoveryOwnership 2026-10-08-13:32 (merge origin/main): same arbitration as the transient-cadence exit —
        upstream FN-9512 replaced the `PLANNING_FAILED_EXHAUSTED:` park with a reseed, so this line's terminal-failure
        notify hook no longer belongs here. The underlying planner error stays in `planLog.error` above.
        */
      }
    } finally {
      this.activePlanningGenerations.delete(task.id);
      // FNXC:ConcurrencyAdmission 2026-08-03-10:00: a coordinator reservation
      // can exist before planner setup reaches takePreHeldExecutorSlot(). Every
      // early setup failure must return that untransferred host slot; after a
      // successful transfer this is intentionally a no-op.
      if (dropPreHeldExecutorSlot(task.id)) this.options.semaphore?.release();
      if (planningWorkItemLeaseRenewal) clearInterval(planningWorkItemLeaseRenewal);
      if (planningWorkItemId && planningWorkItemLeaseOwner) {
        /*
        FNXC:DeadPlanContinuationRetry 2026-12-03-14:01 (RUFU-1255):
        The literal moves to core's exported constant. `classifyPlanningStrandedRetry` matches this value by
        EQUALITY, so a producer-side spelling that drifts one character silently un-makes the admission for
        all four Retry surfaces while every test that only reads this file stays green — the standing rule
        that a matcher consumes the SAME exported literal its producer writes. Behavior is unchanged: an
        ended planning session still writes `planning-session-ended-before-completion`.
        */
        await this.store.transitionWorkflowWorkItem(planningWorkItemId, planningSessionCompleted ? "succeeded" : "failed", {
          expectedState: "running",
          expectedLeaseOwner: planningWorkItemLeaseOwner,
          leaseOwner: null,
          leaseExpiresAt: null,
          lastError: planningSessionCompleted ? null : fusionCore.PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
        }).catch(() => undefined);
      }
      if (workflowCapacityAttemptId) {
        await this.workflowAgentCapacity.release(workflowCapacityAttemptId, workflowCapacityProjectId);
      }
      this.processing.delete(task.id);
      this.processingSince.delete(task.id);
      this.coordinatorAdmittedTaskIds.delete(task.id);
    }
  }

  private createTriageTools(options: { parentTaskId: string }): ToolDefinition[] {
    const store = this.store;

    /*
    FNXC:CommentDelivery 2026-09-27-16:50 (RUFU-259):
    The planner lane carries the same optional comment-id read as the shared factory
    (`taskShowParams` in `agent-tools.ts`), because both surfaces are model-visible as
    `fn_task_show`. Two tools with one name must not disagree about whether an advertised comment id
    returns a body — the planner is a recipient of operator steering, so it is the lane least allowed
    to be the one that cannot read a comment.
    */
    const taskGetParams = Type.Object({
      id: Type.String({ description: "Task ID (e.g. KB-001)" }),
      commentIds: Type.Optional(Type.Array(Type.String(), {
        description: "Optional comment or steering-comment ids to return bodies for. Resolved against both `comments` and `steeringComments`.",
        maxItems: 20,
      })),
    });
    const taskSearchParams = Type.Object({
      query: Type.String({ minLength: 1, description: "Search query" }),
      limit: Type.Optional(Type.Number({ minimum: 1, maximum: 50, description: "Max results (default 20, max 50)" })),
      includeDone: Type.Optional(Type.Boolean({ description: "Include done tasks (default false)" })),
    });
    const taskCreateParams = Type.Object({
      title: Type.Optional(Type.String({ description: "Short child task title" })),
      description: Type.String({ description: "Child task description/mission" }),
      dependencies: Type.Optional(
        Type.Array(Type.String({ description: "Task ID dependency (e.g. KB-001)" })),
      ),
      /* FNXC:TaskQueueOrder 2026-09-17-12:07: FN-509 removed the `priority` parameter. */
      workflow_id: Type.Optional(
        Type.String({
          description: "Workflow ID to assign (e.g. 'builtin:coding', 'builtin:quick-fix'). Use fn_workflow_list to discover valid IDs.",
        }),
      ),
      noCommitsExpected: Type.Optional(
        Type.Boolean({
          description: "Set true for investigation/audit/decision tasks that produce no code changes.",
        }),
      ),
      /*
      FNXC:PlatformHandoff 2026-12-10-17:30 (RUFU-227):
      The planner session registers its OWN local `taskCreateParams` schema and its own execute
      (Surface Enumeration: the engine schema change does not reach this surface), so the
      platform-defect trigger must be declared here explicitly. Same contract as the shared
      factory: the flag only acts when the operator configured the global `platformProjectId`
      setting, takes NO project id (the destination comes only from the operator's setting), and
      every unreachable case refuses with a named code instead of reporting success.
      */
      platformDefect: Type.Optional(Type.Boolean({
        description:
          "Set when the defect being filed is in Fusion itself (the platform), not in the consuming " +
          "project. Only acts when the operator has configured a global platform project: the card is " +
          "filed there automatically and the local card is parked with a platform-handoff reason. " +
          "Never takes a project id — the destination comes only from the operator's setting. " +
          "Refuses with a named code when no platform project is configured.",
      })),
    });

    const taskList: ToolDefinition = {
      name: "fn_task_list",
      label: "List Tasks",
      description:
        "List all tasks that aren't done. Returns ID, label, column, " +
        "owner (the derived ownership answer: agent, lease, lane, none, or unknown), " +
        "and dependencies for each. Use to check for duplicates before planning. " +
        TASK_BOARD_READ_CAVEAT,
      /*
      FNXC:TaskListNarrowingHonesty 2026-12-15-01:10 (RUFU-1338):
      The triage copy declares the SAME parameters as the shared factory and executes them through the
      same core helper: converting one copy and not the other is the named Surface Enumeration failure.
      */
      parameters: taskListParams,
      execute: async (_callId: string, params: Static<typeof taskListParams>) => {
        /*
        FNXC:BoardReadPerCardCost 2026-12-05-14:49 (RUFU-803 — the two board copies are now one reader):
        This copy used to own its own `listTasks` option bag and terminal resolution, and it drifted: no field
        declaration, so it paid the per-card `PROMPT.md` sync that `createTaskListTool` also paid. Both
        surfaces now call the ONE reader, and each keeps its own formatter and clamp — the printed board is
        still this surface's to decide. `slim` implies `excludeLog` in the shared bag, which is why the
        omitted `excludeLog` here was never a real divergence.
        */
        const { rows: active, selectionReads, definitionReads } = await readBoardTaskRowsForAgent(store, {
          includeDone: false,
        });
        const readShape = {
          selectionReads: { ...selectionReads },
          definitionReads: { ...definitionReads },
        };
        const narrowingRequested = taskListNarrowingRequested(params);
        /*
        FNXC:TaskListNarrowingHonesty 2026-12-15-01:10 (RUFU-1338): the column/limit narrowing this surface
        advertises, executed through the one pure core helper after the terminal filter.
        */
        const narrowed = applyTaskListNarrowing(active, { column: params.column, limit: params.limit });
        if (active.length === 0 && !narrowingRequested) {
          return {
            content: [{ type: "text" as const, text: "No active tasks." }],
            details: { ...readShape },
          };
        }
        const lines = narrowed.rows.map((t) => {
          // RUFU-295: task-list tool output uses the canonical derived label (see formatTaskSummaryLine).
          const desc = t.title?.trim() || fusionCore.deriveTaskLabelFromDescription(t.description, 80);
          const deps = t.dependencies.length
            ? ` [deps: ${t.dependencies.join(", ")}]`
            : "";
          // FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): the same compact owner token every row carries.
          return `${t.id} (${t.column}): ${desc}${deps}${taskOwnershipCompactSuffix(t)}`;
        });
        /*
        FNXC:TaskListOutput 2026-06-16-17:47:
        FN-6492 keeps engine triage duplicate-detection listings bounded with the shared fn_task_list text clamp so large active boards never require attachment/image fallback.

        FNXC:TaskListOutput 2026-06-17-05:47:
        FN-6570 guards the triage fn_task_list formatter against stale @fusion/core runtime namespaces where clampTaskListText is absent, so duplicate-detection board reads degrade to bounded text instead of throwing.

        FNXC:TaskListOutput 2026-06-17-07:25:
        FN-6573 requires engine triage fn_task_list to resolve formatTaskListText from the runtime @fusion/core namespace with a typeof guard and a self-contained bounded fallback. A stale @fusion/core dist missing the FN-6570 formatter export crashed ambient heartbeat agents as `(0 , _core.formatTaskListText) is not a function`; duplicate detection must now return bounded text instead.
        */
        const narrowedText = renderNarrowedTaskListText(narrowed, lines);
        return {
          content: [{ type: "text" as const, text: narrowedText }],
          details: {
            ...readShape,
            ...(narrowingRequested
              ? {
                totalActive: narrowed.totalActive,
                column: narrowed.appliedColumn ?? null,
                limit: narrowed.appliedLimit ?? null,
              }
              : {}),
          },
        };
      },
    };

    const taskSearch: ToolDefinition = {
      name: "fn_task_search",
      label: "Search Tasks",
      description:
        "Keyword search across active tasks by default. " +
        "Done history is opt-in and must not be used for duplicate detection. " +
        TASK_BOARD_READ_CAVEAT,
      parameters: taskSearchParams,
      execute: async (
        _callId: string,
        params: Static<typeof taskSearchParams>,
      ) => {
        const query = params.query.trim();
        if (query.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No tasks matched." }],
            details: {},
          };
        }
        /* FNXC:BoardReadFieldDeclaration 2026-12-05-14:49 (RUFU-803): triage's own copy of the search read
           declares the same single wide field as `createTaskSearchTool`. Converting one copy and leaving the
           other is the Surface Enumeration failure this program keeps hitting. */
        const results = await store.searchTasks(query, {
          slim: true,
          includeArchived: false,
          limit: params.limit ?? 20,
          fields: ["description"],
        });
        const includeDone = params.includeDone ?? false;
        /* FNXC:BoardReadPerCardCost 2026-12-05-14:49: triage's own copy of the search read reports the same
           read shape as `createTaskSearchTool`. Two copies of a tool, one read shape, one measurement. */
        const selectionCache: WorkflowSelectionCache = new Map();
        const selectionReads: WorkflowSelectionReadTally = { batched: 0, singles: 0 };
        const definitionReads: WorkflowDefinitionReadTally = { definitions: 0 };
        const isTerminalResult = includeDone
          ? undefined
          : await resolveTerminalColumnsForTasks(store, results, {
            selectionCache,
            selectionReadTally: selectionReads,
            definitionReadTally: definitionReads,
          });
        const filtered = includeDone
          ? results
          : results.filter((t) => !isTerminalResult!(t));
        const readShape = {
          selectionReads: { ...selectionReads },
          definitionReads: { ...definitionReads },
        };
        if (filtered.length === 0) {
          return {
            content: [{ type: "text" as const, text: "No tasks matched." }],
            details: { ...readShape },
          };
        }
        const lines = filtered.map((t) => {
          // RUFU-295: same canonical derived label as the active-task list above.
          const desc = t.title?.trim() || fusionCore.deriveTaskLabelFromDescription(t.description, 80);
          const deps = t.dependencies.length
            ? ` [deps: ${t.dependencies.join(", ")}]`
            : "";
          // FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): same compact owner token as the list rows.
          return `${t.id} (${t.column}): ${desc}${deps}${taskOwnershipCompactSuffix(t)}`;
        });
        /*
        FNXC:TaskListNarrowingHonesty 2026-12-15-01:20 (RUFU-1338):
        Triage's search copy routes through the shared clamp with its OWN narrowing hint: this surface
        accepts `query` and `limit` and no `column`, so an oversized search output must never point at
        `column`.
        */
        const formatter = resolveTaskListFormatter(fusionCore);
        return {
          content: [{
            type: "text" as const,
            text: formatter(
              [`Search results for "${query}" (${filtered.length}):`, ...lines],
              { clamp: fusionCore.clampTaskListText, hint: fusionCore.TASK_SEARCH_TRUNCATION_HINT },
            ),
          }],
          details: { ...readShape },
        };
      },
    };

    /**
     * FNXC:AgentTooling 2026-06-27-00:00:
     * Triage must expose the task detail read tool as canonical `fn_task_show`, matching prompt text and the FN-7118 shared read-tool factory so every agent surface learns one model-visible show-tool name.
     */
    const taskShow: ToolDefinition = {
      name: "fn_task_show",
      label: "Get Task",
      description:
        "Get full details of a specific task including its PROMPT.md content and a canonical bounded block of gate and merge evidence (gate statuses, verdicts, an operator waiver, an automatic remediation archive, a retired planning episode marked as not current evidence, an enabled gate with zero result rows, and mergedAt/mergeConfirmed/commitSha). " +
        "Use to verify duplicates and to read dependency task specs before writing a new PROMPT.md. " +
        "Read the evidence block here rather than relying on another agent's account of what a gate said. " +
        "Pass commentIds to read the body of comment or steering comments by id (e.g. operator steering that woke this run).",
      parameters: taskGetParams,
      execute: async (
        _callId: string,
        params: Static<typeof taskGetParams>,
      ) => {
        try {
          const task = await store.getTask(params.id);
          // FNXC:TaskOwnershipRead 2026-12-18-20:03 (RUFU-1096): single-card enrichment, same as the engine factory.
          const ownershipEnrichment = await readTaskOwnershipEnrichment(store, task.id);
          return {
            content: [{ type: "text" as const, text: formatTriageTaskShowText(task, params.commentIds, taskOwnershipShowLine(task, ownershipEnrichment)) }],
            details: {},
          };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          planLog.warn(`${options.parentTaskId}: fn_task_show lookup failed for ${params.id}: ${msg}`);
          // A store outage is not a missing card: only the store's own not-found may say so.
          if (!fusionCore.isTaskNotFoundError(err)) {
            return storeErrorResult(`Task ${params.id} could not be read`, err);
          }
          return {
            content: [
              { type: "text" as const, text: `Task ${params.id} not found.` },
            ],
            details: {},
          };
        }
      },
    };

    const taskCreate: ToolDefinition = {
      name: "fn_task_create",
      label: "Create Independent Task",
      description: "Create genuinely independent follow-up work. Do not use this tool to split or replace the task currently being planned.",
      parameters: taskCreateParams,
      execute: async (_callId: string, params: Static<typeof taskCreateParams>) => {
        try {
          const requestedDeps = params.dependencies || [];
          for (const dependencyId of requestedDeps) await store.getTask(dependencyId);
          const { task: newTask, wasDuplicate } = await createAgentTask(store, {
            title: params.title,
            description: params.description,
            dependencies: requestedDeps,
            workflowId: params.workflow_id,
            noCommitsExpected: params.noCommitsExpected,
            source: { sourceType: "agent_heartbeat", sourceParentTaskId: options.parentTaskId },
          }, { rootDir: this.rootDir });
          /*
          FNXC:TaskTitleHygiene 2026-09-26-02:28 (RUFU-295): the planner's create confirmation echoed a raw
          60-character slice of the description, so a card whose description opens on a markdown heading was
          reported back to the planner as `## …` — the same junk the board would have shown. Echo the stored
          title when there is one, otherwise the shared derivation at this site's existing 60-char length.
          */
          /*
          FNXC:PlatformHandoff 2026-12-10-17:30 (RUFU-227):
          The platform-defect branch, mirroring the shared factory (`agent-tools.ts`): the local card
          already exists, so a refused handoff is reported HONESTLY — the card is in this project
          only, with the named refusal code; never a silent local-only success. On success the
          details keep `taskId` so downstream accounting stays correct, and a park failure after a
          successful copy is reported as copy-succeeded-plus-named-failure, never plain success.
          */
          if (params.platformDefect === true) {
            const outcome = await runPlatformDefectHandoff({
              sourceStore: store,
              sourceTask: newTask,
              auditAgentId: "triage",
            });
            if (outcome.status === "completed") {
              const parkNote = outcome.sourceParked
                ? "The local card is parked with reason platform-handoff and tracks the twin's live status."
                : `WARNING: the copy succeeded but parking the local card failed (${outcome.parkError ?? "unknown"}).`;
              return {
                content: [{
                  type: "text" as const,
                  text: outcome.response.deduped
                    ? `Platform handoff replayed: ${newTask.id} is already filed in platform project ${outcome.response.targetProjectName} as ${outcome.response.targetTaskId}. ${parkNote}`
                    : `Created ${newTask.id} and filed it to platform project ${outcome.response.targetProjectName} as ${outcome.response.targetTaskId}. ${parkNote}`,
                }],
                details: {
                  taskId: newTask.id,
                  wasDuplicate,
                  platformHandoff: {
                    status: "completed",
                    targetTaskId: outcome.response.targetTaskId,
                    targetProjectId: outcome.response.targetProjectId,
                    deduped: outcome.response.deduped,
                    sourceParked: outcome.sourceParked,
                  },
                },
              };
            }
            const detail = outcome.refusalDetail ? `: ${outcome.refusalDetail}` : "";
            return {
              content: [{
                type: "text" as const,
                text: `ERROR: Created ${newTask.id}, but the platform handoff was refused (${outcome.refusalCode})${detail}. The card exists in this project only; no cross-project copy was made.`,
              }],
              details: {
                taskId: newTask.id,
                wasDuplicate,
                platformHandoff: { status: "refused", refusalCode: outcome.refusalCode },
              },
              isError: true,
            };
          }
          const createdLabel = newTask.title?.trim()
            || fusionCore.deriveTaskLabelFromDescription(newTask.description, 60);
          return { content: [{ type: "text" as const, text: `${wasDuplicate ? "Linked existing task" : "Created independent task"} ${newTask.id}: ${createdLabel}` }], details: { taskId: newTask.id } };
        } catch (err: unknown) {
          /*
          FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): a charset refusal is the planner's own text,
          not an infrastructure failure, so it must not go through `storeErrorResult` — that reports an
          outage and invites a retry of the identical bytes. The planner hears the offending code points,
          replans the sentence, and the planning session continues.
          */
          if (err instanceof AgentTextCharsetError) {
            return {
              content: [{ type: "text" as const, text: `ERROR: ${err.rejection}` }],
              details: { field: err.field, code: "AGENT_TEXT_CHARSET" },
              isError: true,
            };
          }
          /*
          FNXC:TaskTitleCreationFloor 2026-11-25-16:40 (RUFU-864):
          Same argument as the charset branch directly above: a blank `--title` on the planner's own
          create is the planner's text, not an infrastructure failure, so it must not fall through to
          `storeErrorResult` - that reports an outage and invites a retry of the identical bytes. The
          planner hears that the card would have had no name and re-issues the call with one.
          */
          if (err instanceof Error && (err as { code?: string }).code === TASK_TITLE_BLANK_CODE) {
            return {
              content: [{ type: "text" as const, text: `ERROR: ${err.message}` }],
              details: { code: TASK_TITLE_BLANK_CODE },
              isError: true,
            };
          }
          return storeErrorResult("task creation", err);
        }
      },
    };

    return [taskList, taskSearch, taskShow, taskCreate];
  }

  /*
  FNXC:PlanningContinuationDispatch 2026-09-06-01:58:
  Both running planner rows and principal-routing holds pass through one admission boundary. Under
  the planning lifecycle lock, a durable dispatch claim wins over triage and is never replaced;
  without that point-of-use check, dispatch-first ordering could still launch the graph and then let
  a planner retire its claim. Minimal stores without the lock retain their compatibility behavior.

  FNXC:PlanningContinuationDispatch 2026-09-06-02:12:
  Triage must inspect that same durable claim before publishing `status:"planning"`, not only before
  installing its continuation later. A dispatch-first loser otherwise returns without a planning
  work item, so no cleanup owns the status it already wrote and the active graph is hidden behind a
  stale planning badge. Keep the inspection and status mutation inside one lifecycle-lock turn so a
  dispatch claim and a planner claim cannot both publish.
  */
  private async hasPlanningContinuationDispatchClaim(taskId: string): Promise<boolean> {
    const listItems = (this.store as Partial<TaskStore>).listWorkflowWorkItemsForTask;
    if (typeof listItems !== "function") return false;
    const items = await this.store.listWorkflowWorkItemsForTask(taskId, { kinds: ["task"] });
    return items.some(isPlanningContinuationDispatchClaim);
  }

  private async claimPlanningStateUnlessDispatchClaimed(task: Task): Promise<boolean> {
    const inspectAndClaim = async (): Promise<boolean> => {
      if (await this.hasPlanningContinuationDispatchClaim(task.id)) return false;
      /*
      FNXC:NodeExecutionAttribution 2026-12-13-12:30 (RUFU-1458):
      the planning claim records WHICH node claimed it — the only durable planning-side record a
      shared-database deployment has, and the half of the node view's answer that planning owns.
      */
      const ownPlanningNode = this.options.getOwnNodeId?.();
      return await this.updatePlanningStateIfStillCurrent(task, {
        status: "planning",
        ...(ownPlanningNode ? { plannedNodeId: ownPlanningNode } : {}),
      });
    };
    const lifecycleLock = (this.store as Partial<TaskStore>).withPlanningLifecycleLock;
    return typeof lifecycleLock === "function"
      ? await this.store.withPlanningLifecycleLock(task.id, inspectAndClaim, { holderLabel: "planning" })
      : await inspectAndClaim();
  }

  private async installPlanningContinuationUnlessDispatchClaimed(
    input: Parameters<NonNullable<TaskStore["upsertWorkflowWorkItem"]>>[0] & { kind: "task" },
  ): Promise<WorkflowWorkItem | null> {
    const inspectAndInstall = async (): Promise<WorkflowWorkItem | null> => {
      if (await this.hasPlanningContinuationDispatchClaim(input.taskId)) return null;
      return await this.writePlanningContinuation(input);
    };
    const lifecycleLock = (this.store as Partial<TaskStore>).withPlanningLifecycleLock;
    return typeof lifecycleLock === "function"
      ? await this.store.withPlanningLifecycleLock(input.taskId, inspectAndInstall, { holderLabel: "planning" })
      : await this.writePlanningContinuation(input);
  }

  /**
   * FNXC:WorkflowAgentRouting 2026-08-07-23:50:
   * Persist a planning continuation through the atomic replace primitive.
   *
   * A task may hold only ONE active (`runnable`/`running`/`held`/`retrying`) `kind:"task"`
   * work item — enforced by the partial unique index
   * `idx_workflow_work_items_one_active_task_continuation`, which is NOT the constraint a
   * plain upsert's ON CONFLICT targets. `replaceActiveTaskWorkflowContinuation` retires every
   * active row that is not this exact (runId, nodeId, kind) and installs the successor inside
   * one transaction holding the task's advisory lock, so the handover has no conflict to
   * recover from and no window with zero active rows.
   *
   * Falls back to a bare upsert only for a store without the primitive (minimal/legacy test
   * adapters), which preserves the pre-primitive behavior rather than failing the run.
   */
  private async writePlanningContinuation(
    input: Parameters<NonNullable<TaskStore["upsertWorkflowWorkItem"]>>[0] & { kind: "task" },
  ): Promise<WorkflowWorkItem> {
    if (typeof this.store.replaceActiveTaskWorkflowContinuation === "function") {
      return await this.store.replaceActiveTaskWorkflowContinuation(input);
    }
    return await this.store.upsertWorkflowWorkItem(input);
  }

  /*
  FNXC:PromptWriteIntegrity 2026-11-11-22:52 (RUFU-534):
  Measure whether the LIVE authoritative PROMPT.md is a material shrink of the largest durable `plan`
  document revision. Returns `shrink` (from/to bytes plus the recovery revision), `no-shrink`, or
  `unmeasurable` (unreadable live file, no durable revisions, or a fake store without
  `getTaskDocumentRevisions`). It never throws: an unmeasurable verdict must let the caller fall back to
  shape classification rather than invent a size claim it cannot support. The recovery target is the LARGEST
  stored revision, which a mirror-after-truncation can never overwrite (a shrink is refused before mirroring),
  so it is always the pre-truncation spec.
  */
  private async evaluatePlanningPromptShrink(
    task: Task,
  ): Promise<
    | { kind: "shrink"; fromBytes: number; toBytes: number; revision: number }
    | { kind: "no-shrink"; liveBytes: number; mirrorBytes: number }
    | { kind: "unmeasurable" }
  > {
    try {
      const live = await readFile(join(this.rootDir, relativePromptPath(task.id)), "utf-8").catch(() => null);
      if (live === null || live.trim().length === 0) return { kind: "unmeasurable" };
      if (typeof this.store.getTaskDocumentRevisions !== "function") return { kind: "unmeasurable" };
      const revisions = await this.store.getTaskDocumentRevisions(task.id, "plan", { limit: 50 }).catch(() => null);
      if (!revisions || revisions.length === 0) return { kind: "unmeasurable" };
      let largestBytes = 0;
      let largestRevision: number | null = null;
      for (const rev of revisions) {
        const bytes = fusionCore.promptByteLength(rev.content ?? "");
        if (bytes > largestBytes) {
          largestBytes = bytes;
          largestRevision = rev.revision;
        }
      }
      if (largestBytes === 0 || largestRevision === null) return { kind: "unmeasurable" };
      const liveBytes = fusionCore.promptByteLength(live);
      if (fusionCore.isMaterialPromptShrink(largestBytes, liveBytes)) {
        return { kind: "shrink", fromBytes: largestBytes, toBytes: liveBytes, revision: largestRevision };
      }
      return { kind: "no-shrink", liveBytes, mirrorBytes: largestBytes };
    } catch {
      return { kind: "unmeasurable" };
    }
  }

  /**
   * A recovery write must not leave a card presenting as actively planning. The first write can
   * fail for an unrelated store reason; preserve the original planning failure when parking it.
   */
  private async parkPlanningRecoveryWriteFailure(task: Task, failureMessage: string, writeError: unknown): Promise<void> {
    const detail = writeError instanceof Error ? writeError.message : String(writeError);
    planLog.warn(`${task.id}: planning recovery write failed: ${detail}`);
    await this.updatePlanningStateIfStillCurrent(task, {
      status: "failed",
      error: failureMessage,
      recoveryRetryCount: null,
      nextRecoveryAt: null,
    }).catch((secondaryError: unknown) => {
      planLog.warn(`${task.id}: failed to park planning recovery write failure: ${secondaryError instanceof Error ? secondaryError.message : String(secondaryError)}`);
    });
  }

  /*
  FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752):
  Site B - repair before refusal, at the spec lock's own refusal seam (the `isUnavailablePlanLockError`
  catch in `specifyTask`). RUFU-489's shape: the lock verdict `section-duplicate` was correct, but
  nothing converged it, so the card parked `failed` on the shared recovery budget with no owner for
  the defect itself. This seam runs the SAME core helper as Site A on the durable draft, so a
  converging repair is written here and the card returns to the planning lane instead of parking.

  Contract with the caller:
  - `handled` means the seam wrote a terminal disposition (a granted repair's retry hold, or the
    spent-episode park) and the caller must RETURN - no refusal arm may run over it.
  - `fell-through` means today's arms run unchanged; `exculpation` replaces the heading innocence
    sentence ONLY where a repair was actually engaged (attempted and not converged), because
    "Operator description headings are not the cause" is provably false for an unresolved
    duplicate. Where nothing was repaired (a healthy draft, a non-duplicate unavailability, no
    draft at all) `exculpation` is null and the original sentence stands.

  Hard rules (the same ones Site A encodes):
  - The operator body comes from the ONE authoritative ladder (`resolveOriginalDescriptionBody`);
    an empty result refuses the re-bind inside the helper. No second ladder.
  - `task.description` is never modified; the repair writes PROMPT.md only.
  - A granted repair never spends the shared `recoveryRetryCount` budget: the bound lives on
    `sourceMetadata.specShapeRepair` (cap `SPEC_SHAPE_REPAIR_CAP`), and the state patch below
    deliberately omits `recoveryRetryCount` and `nextRecoveryAt` so both stay untouched.
  - The refusal marker is never cleared on a repaired arm: it is re-recorded with the hash of the
    REPAIRED bytes (computed the way the funnel computes it - only prompt and bindings enter
    `sourceHash`), so the caller's repeat guard compares against the current bytes.
  - A spent episode parks BEFORE the shared-budget terminal with the operator-named remedy, and
    charges the shared budget nothing (it writes `recoveryRetryCount: null` like every terminal
    park - that is the park's own clearing, not a consumption).
  - Audit emission stays bounded to engaged outcomes, exactly as Site A's: healthy, off-defect,
    redirect and empty documents emit nothing; declined or unprovable repairs emit.
  */
  private async attemptSpecShapeRepairAtSpecLock(
    task: Task,
    lockError: { reason: string; unavailableSections: string[] },
  ): Promise<{ disposition: "handled" } | { disposition: "fell-through"; exculpation: string | null }> {
    const draft = await this.readNonEmptyPromptDraft(task, "spec-shape repair");
    if (draft === undefined) return { disposition: "fell-through", exculpation: null };

    /*
    FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752):
    The spent episode is its own honest terminal, checked BEFORE any repair attempt and before the
    caller's shared-budget terminal. The error sentence is the single writer's (`buildSpecShapeRepairExhaustedError`),
    and it names remedies every one of which is reachable by a human. A changed spec fingerprint is
    the episode's door: a genuinely fixed spec never reaches this park on a stale count.
    */
    if (isRepairEpisodeExhausted(task, draft)) {
      const episode = readSpecShapeRepairEpisode(task);
      const exhaustedMessage = buildSpecShapeRepairExhaustedError({
        attempts: episode?.repairCount ?? SPEC_SHAPE_REPAIR_CAP,
      });
      await this.store.logEntry(task.id, `${exhaustedMessage} The shared recovery budget was not consumed by this park.`).catch(() => undefined);
      await this.updatePlanningStateIfStillCurrent(task, () => ({
        status: "failed",
        error: exhaustedMessage,
        recoveryRetryCount: null,
        nextRecoveryAt: null,
        planningFailure: null,
      })).catch(async (writeError: unknown) => {
        await this.parkPlanningRecoveryWriteFailure(task, exhaustedMessage, writeError);
      });
      return { disposition: "handled" };
    }

    const ladderBody = await this.resolveOriginalDescriptionBody(task);
    const currentEpisode = readSpecShapeRepairEpisode(task);
    const repair = collapseDuplicateSpecSections(draft, ladderBody);

    if (repair.changed) {
      /*
      FNXC:SpecShapeRepair 2026-12-16-19:30 (RUFU-752):
      The plan mandates a call-site re-proof of a granted repair with BOTH consumers before the
      write. The helper's contract already requires `canonicalizePlan(repaired).available` AND
      `inspectPromptDocument(repaired).ok` to report `changed: true`, so under the current contract
      this arm is unreachable - it is a belt, not a second opinion: if a future helper change ever
      breaks that guarantee, an unverified text is never written, the episode is not charged, and
      the pass falls through to today's arms with the draft untouched.
      */
      const reproofOk = canonicalizePlan(repair.text).status === "available"
        && inspectPromptDocument(repair.text).ok;
      if (!reproofOk) {
        planLog.warn(`${task.id}: spec-shape repair declined at the lock-catch call-site re-proof; the unverified text was not written`);
        await emitSpecShapeRepairAudit(this.store, {
          taskId: task.id,
          site: "lock-catch",
          outcome: "no-op",
          mergedSectionCount: 0,
          mergedSectionNames: [],
          regionRebound: false,
          episodeCount: currentEpisode?.repairCount ?? 0,
        });
        return {
          disposition: "fell-through",
          exculpation: "The duplicate-section repair produced text that could not be re-proved and was NOT written, so the heading verdict stands unresolved; the operator owns the next step",
        };
      }
      const promptPath = join(this.rootDir, relativePromptPath(task.id));
      let writeError: string | null = null;
      try {
        if (!await this.runIfStillPlanningUnderTaskLock(task, async () => {
          await writeFile(promptPath, repair.text, "utf-8");
        })) {
          // The card left the planning stage mid-repair; the refusal is moot and nothing is claimed.
          return { disposition: "handled" };
        }
      } catch (error: unknown) {
        writeError = error instanceof Error ? error.message : String(error);
      }
      if (writeError !== null) {
        planLog.warn(`${task.id}: failed to write the repaired PROMPT.md at the spec lock (${writeError})`);
        await emitSpecShapeRepairAudit(this.store, {
          taskId: task.id,
          site: "lock-catch",
          outcome: "write-failed",
          mergedSectionCount: repair.mergedSectionNames.length,
          mergedSectionNames: repair.mergedSectionNames,
          regionRebound: repair.regionRebound,
          episodeCount: currentEpisode?.repairCount ?? 0,
        });
        return {
          disposition: "fell-through",
          exculpation: "The duplicate-section repair was granted but its write was lost and was NOT applied, so the heading verdict stands unresolved; the operator owns the next step",
        };
      }
      const repairStep = advanceSpecShapeRepairEpisode(task, { specContent: draft });
      await emitSpecShapeRepairAudit(this.store, {
        taskId: task.id,
        site: "lock-catch",
        outcome: "repaired",
        mergedSectionCount: repair.mergedSectionNames.length,
        mergedSectionNames: repair.mergedSectionNames,
        regionRebound: repair.regionRebound,
        episodeCount: repairStep.episode.repairCount,
      });
      const mergedNames = repair.mergedSectionNames.join(", ");
      const repairedWhat = repair.regionRebound
        ? (mergedNames
          ? `re-bound the operator region and merged the duplicated sections (${mergedNames})`
          : "re-bound the operator region so its copied headings stop being document structure")
        : `merged the duplicated spec sections (${mergedNames})`;
      await this.store.logEntry(task.id, `Repaired PROMPT.md before the spec lock could refuse again: ${repairedWhat}. The planning lane owns the next step; the shared recovery budget was not charged.`).catch(() => undefined);
      await mirrorPlanToProjectDb(this.store, task.id, repair.text, {
        author: "triage",
        logger: { warn: (m: string) => planLog.warn(m) },
      }).catch(() => undefined);
      /*
      FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752):
      The repaired arm re-records the refusal marker with the hash of the REPAIRED bytes and never
      clears it, so the caller's repeat guard compares against the current bytes. `recoveryRetryCount`
      and `nextRecoveryAt` are deliberately ABSENT from the patch: a granted repair spends no shared
      budget, and the omission (not an overwrite) is what keeps that true under a concurrent writer.
      */
      const retryHoldStatus = await this.resolvePlanningRetryHoldStatus(task, repair.text);
      const repairedSourceHash = createCurrentPlanEvidence({
        version: 1,
        sourceRevision: Date.now(),
        capturedAt: new Date().toISOString(),
        prompt: repair.text,
        bindings: specLockBindings(task),
      }).sourceHash;
      await this.updatePlanningStateIfStillCurrent(task, (live) => ({
        planningFailure: {
          ...(live.planningFailure ?? {}),
          specLockUnavailable: {
            sourceHash: repairedSourceHash,
            reason: lockError.reason,
            sections: lockError.unavailableSections,
            at: new Date().toISOString(),
            attempt: live.planningFailure?.specLockUnavailable?.attempt ?? null,
          },
        },
        status: retryHoldStatus,
        error: null,
        ...specShapeRepairEpisodePatch(repairStep.episode),
      })).catch(async (stateWriteError: unknown) => {
        await this.parkPlanningRecoveryWriteFailure(task, "spec-shape repair", stateWriteError);
      });
      return { disposition: "handled" };
    }

    /*
    FNXC:SpecShapeRepair 2026-12-16-18:45 (RUFU-752):
    Bounded emission, identical to Site A's: only a declined repair (`refused`) or a defect the lane
    could not merge/prove (`no-mergeable-duplicate`, `repair-not-provable`) is countable. A healthy
    draft, a non-duplicate unavailability, a duplicate redirect and an empty document are not this
    lane's defect and emit no row. An engaged failure replaces the heading innocence sentence: the
    duplicate IS a heading shape, and saying otherwise would be the dishonest trace this card removes.
    */
    const engaged = repair.outcome === "refused"
      || repair.reason === "no-mergeable-duplicate"
      || repair.reason === "repair-not-provable";
    if (engaged) {
      await emitSpecShapeRepairAudit(this.store, {
        taskId: task.id,
        site: "lock-catch",
        outcome: repair.outcome === "refused" ? "refused" : "no-op",
        mergedSectionCount: 0,
        mergedSectionNames: [],
        regionRebound: false,
        episodeCount: currentEpisode?.repairCount ?? 0,
      });
      return {
        disposition: "fell-through",
        exculpation: `The duplicate-section repair was attempted and could not converge (${repair.reason}), so the heading verdict stands unresolved; the operator owns the next step`,
      };
    }
    return { disposition: "fell-through", exculpation: null };
  }

  /**
   * Atomically preserve a task that advanced while this triage session awaited a
   * provider response. `updateTaskAtomic` holds the task lock across the live-row
   * predicate and patch, closing the scheduler-transition race.
   */
  private async updatePlanningStateIfStillCurrent(
    task: Task,
    patch: Parameters<TaskStore["updateTask"]>[1] | ((live: Task) => Parameters<TaskStore["updateTask"]>[1]),
  ): Promise<boolean> {
    if (typeof this.store.updateTaskAtomic !== "function") {
      // Compatibility adapters used by older embedded hosts do not expose the
      // core task lock; current TaskStore implementations always take the atomic path.
      const liveTask = await Promise.resolve(this.store.getTask(task.id)).catch(() => task) ?? task;
      if (!isTaskStillInPlanningStage(liveTask)) {
        return false;
      }
      await this.store.updateTask(task.id, typeof patch === "function" ? patch(liveTask) : patch);
      return true;
    }

    let persisted = false;
    await this.store.updateTaskAtomic(task.id, (liveTask) => {
      if (!isTaskStillInPlanningStage(liveTask)) {
        /*
         * FNXC:Triage 2026-07-15-16:35:
         * FN-7977: a provider or validation failure must never overwrite an
         * advanced task with planning/failed/retry state. Evaluate this predicate
         * under the task lock so scheduler advancement cannot race the recovery write.
         *
         * FNXC:Triage 2026-07-15-17:20:
         * FN-8024: skipping a stale recovery write is the expected outcome of a normal
         * scheduler advancement, not an anomaly — do not log it.
         */
        return null;
      }
      persisted = true;
      return typeof patch === "function" ? patch(liveTask) : patch;
    });
    return persisted;
  }

  /**
   * FNXC:Triage 2026-07-30-15:00:
   * FN-8361 requires filesystem recovery writes to keep the planning predicate and
   * mutation in one task-lock acquisition; row-only atomic patches cannot protect PROMPT.md.
   */
  private async runIfStillPlanningUnderTaskLock(task: Task, operation: () => Promise<void>): Promise<boolean> {
    /*
    FNXC:TriageFinalizeVisibility 2026-07-26-19:05 (FN-8596 follow-up):
    Every caller of this helper treats `false` as "skip silently and return". That is how the
    FN-8596 strand hid: the planning-stage predicate went false (stale execution stamps), each
    guarded write no-opped, and NOTHING anywhere said so. Skipping is a legitimate outcome when the
    scheduler genuinely advanced the card, but it must be OBSERVABLE, so log the reason with the
    live state that decided it. Logged here rather than at the four call sites so a future caller
    inherits the visibility instead of re-introducing a silent branch.
    */
    const store = this.store as TaskStore;
    if (typeof store.withTaskLock !== "function" || typeof store.readTaskForMove !== "function") {
      planLog.warn(
        `${task.id}: planning-guarded write skipped — store lacks withTaskLock/readTaskForMove; no recovery write performed`,
      );
      return false;
    }
    return store.withTaskLock(task.id, async () => {
      const live = await store.readTaskForMove(task.id);
      if (!isTaskStillInPlanningStage(live)) {
        planLog.warn(
          `${task.id}: planning-guarded write skipped — no longer in the planning stage `
          + `(column=${live?.column ?? "unknown"}, status=${live?.status ?? "null"}, `
          + `executionStartedAt=${live?.executionStartedAt ?? "null"})`,
        );
        return false;
      }
      await operation();
      return true;
    });
  }

  private restoreStatusAfterInterruptedTriageWork(task: Task): Task["status"] | null {
    /*
    FNXC:PlanReview 2026-06-29-16:56:
    Reviewer-outage retry is not an unplanned task. If a lifecycle write fails while rerunning Plan Review, preserve `plan-review-unavailable` so the next poll returns to the review-only retry path instead of clearing status and launching the planner.
    */
    if (task.status === "needs-replan" || task.status === "plan-review-unavailable") {
      return task.status;
    }
    return null;
  }

  /*
  FNXC:TriagePlanningRetry 2026-09-05-22:06:
  A retry over a finished-looking PROMPT.md must hold `needs-replan`, matching scheduler validation
  retries. Clearing status makes the card dispatchable and bypasses finalizeApprovedTask approval.
  */
  /*
  FNXC:PlanningReseedCycleBudget 2026-10-22-11:08 (RUFU-768):
  Single escalation seam for both planning cadence budgets. The old behaviour returned `needs-replan`
  and cleared `recoveryRetryCount` at every exhaustion, and `needs-replan` is consumed by triage's next
  admission pass, so the counter that was supposed to bound planning was zeroed by the escalation that
  used it: a card crashing at Plan Review before any verdict (outside the RUFU-251 REVISE-episode scope
  guard) therefore looped forever, which is what the rtm3 report measured as seven attempts with
  planReviewAttemptCount still 0. Each granted cycle is counted on sourceMetadata; on exhaustion the
  card is parked `failed` with a named error, because the RUFU-251 header records the asymmetry that
  makes this terminal: a failed card has no automatic planning claimant while `needs-replan` always has
  one. Neither arm approves, fabricates, or synthesizes a Plan Review verdict.
  */
  private async escalatePlanningReseed(
    task: Task,
    written: string | undefined,
    input: { message: string; warn: boolean; clearPlanningFailure?: boolean },
  ): Promise<void> {
    const decision = evaluatePlanningReseedCycle(task);
    if (decision.exhausted) {
      const error = planningReseedCycleExhaustedError(decision.granted, PLANNING_RESEED_CYCLE_LIMIT);
      if (input.warn) planLog.warn(`${task.id} ${error}`);
      else planLog.log(`${task.id} ${error}`);
      await this.store.logEntry(
        task.id,
        `${error}. The card is parked instead of re-seeded, so planning admission will not re-admit it; operator repair is required.`,
      );
      await this.updatePlanningStateIfStillCurrent(task, {
        status: "failed",
        error,
        recoveryRetryCount: null,
        nextRecoveryAt: null,
      });
      await emitPlanningReseedCycleAudit(this.store, {
        taskId: task.id,
        cycles: decision.granted,
        limit: PLANNING_RESEED_CYCLE_LIMIT,
        outcome: "parked",
      });
      return;
    }
    if (input.warn) planLog.warn(`${task.id} ${input.message}`);
    else planLog.log(`${task.id} ${input.message}`);
    await this.store.logEntry(task.id, input.message);
    await this.updatePlanningStateIfStillCurrent(task, {
      status: await this.resolvePlanningRetryHoldStatus(task, written),
      error: null,
      recoveryRetryCount: null,
      recoveryDisposition: "escalated-reseed",
      nextRecoveryAt: null,
      ...(input.clearPlanningFailure ? { planningFailure: null } : {}),
      ...planningReseedCyclePatch(decision.next),
    });
    await emitPlanningReseedCycleAudit(this.store, {
      taskId: task.id,
      cycles: decision.next,
      limit: PLANNING_RESEED_CYCLE_LIMIT,
      outcome: "re-seeded",
    });
  }

  private async resolvePlanningRetryHoldStatus(task: Task, knownPromptContent?: string): Promise<Task["status"] | null> {
    const restored = this.restoreStatusAfterInterruptedTriageWork(task);
    if (restored) return restored;
    const content = knownPromptContent ?? await this.readNonEmptyPromptDraft(task, "planning retry hold");
    return content && !isTaskAwaitingPlanning(task, content) ? "needs-replan" : null;
  }

  /*
  FNXC:PlanReplanSessionBudget 2026-09-21-10:45 (RUFU-251):
  Charge one failed planner session to the Plan Review replan budget while a Plan Review `REVISE`
  episode is live, and park through the existing cap-exhaustion seam once the shared ceiling the
  graph enforces is reached. Returns true only when the card is now parked, i.e. the caller must
  stop rebounding it into planning. Outside a live REVISE episode this is a no-op, so a first-pass
  plan failure keeps the filesystem-twin recovery behavior it had before; the write is additionally
  suppressed for a card that already advanced out of the planning stage.
  */
  private async parkIfPlanReviewSessionBudgetExhausted(
    task: Task,
    settings: Settings,
    failure: string,
    runContext: EngineRunContext | undefined,
  ): Promise<boolean> {
    const liveTask = await Promise.resolve(this.store.getTask(task.id)).catch(() => task) ?? task;
    if (!isTaskStillInPlanningStage(liveTask)) return false;
    const { budget } = await chargePlanReviewSessionFailureAttempt(
      { store: this.store },
      liveTask,
      settings,
      { runContext },
    );
    if (!budget.inRevisionEpisode || !budget.exhausted) return false;
    await parkPlanReviewReplanCapExhausted(
      { store: this.store, getRunContextFor: () => runContext },
      task.id,
      String(budget.cap),
      budget.attemptsConsumed,
      `The planner session for this Plan Review revision request never produced a specification update: ${failure}`,
    );
    planLog.warn(`${task.id} Plan Review replan budget exhausted by failed planner sessions (cap ${budget.cap}) — parked for operator`);
    return true;
  }

  /*
  FNXC:FileScopeOperatorQuote 2026-12-09-20:00 (RUFU-846):
  The ONE resolution of "the operator's verbatim body for this card": the stored
  `original-description` task document when present, else a plan-shaped description's body, else the
  raw description. Finalization's hygiene splice and the deterministic validator's proof input read
  the SAME chain, so the bytes `applyOriginalDescription` marks are the bytes the duplicate detector
  proves an unmarked region against. An empty result is returned as "" (hygiene still emits the empty
  section by contract); proof consumers treat "" as no proof, because an empty body cannot prove a
  non-empty region and guessing would widen the mask (no-guess rule).
  */
  private async resolveOriginalDescriptionBody(task: Task): Promise<string> {
    const getTaskDocument = (this.store as unknown as { getTaskDocument?: (taskId: string, key: string) => Promise<{ content?: unknown } | null> }).getTaskDocument;
    const originalDescriptionDocument = typeof getTaskDocument === "function"
      ? await getTaskDocument.call(this.store, task.id, "original-description").catch(() => null)
      : null;
    const storedOriginalDescription = typeof originalDescriptionDocument?.content === "string"
      ? originalDescriptionDocument.content.trim()
      : "";
    if (storedOriginalDescription) return storedOriginalDescription;
    const parsedDescriptionPlan = parsePlanningPlanMd(task.description ?? "");
    return parsedDescriptionPlan?.description || task.description || "";
  }

  private async validateGeneratedPrompt(taskId: string, promptContent: string): Promise<string | null> {
    /*
    FNXC:PlanReview 2026-06-29-01:52:
    Triage owns only deterministic PROMPT.md hygiene. AI plan quality review is graph-owned by the optional Plan Review step, so this helper must never call reviewer agents or require a fn_review_spec APPROVE verdict.

    FNXC:PlanValidation 2026-06-30-08:42:
    External-integration evidence is a planning/review expectation, not a deterministic triage blocker. Operators saw valid generated plans fail before Plan Review with "Generated plan failed deterministic validation"; keep this local validator limited to structural task-file references the engine can prove.
    */
    if (!promptContent.trim()) {
      return "PROMPT.md file not found or empty";
    }

    // FNXC:StepDependencyValidation 2026-10-01-01:59: Visible heading labels are prose;
    // parse-time positional validation is the one deterministic admission contract.
    try {
      parseStepHeadings(promptContent);
    } catch (error) {
      const diagnostic = error instanceof Error ? error.message : String(error);
      planLog.warn(`${taskId}: ${diagnostic}`);
      await this.store.logEntry(taskId, `Generated plan validation failed: ${diagnostic}`);
      return diagnostic;
    }

    /*
    FNXC:PlanPremiseGrammar 2026-11-24-02:29 (RUFU-1151):
    A `## Plan Premises` section that cannot be parsed is refused HERE, at planning time, instead of being
    published as a ready-looking card and refused hours later when `checkPlanPremises` gates its release.
    The two measured exemplars are RUFU-1100 (a prose sentence directly after the heading, `Plan Premises
    line 116`) and RUFU-1148 (every premise wrapped in backticks, line 90): both specs were content-correct,
    both sat in `todo` with `status` null and no `error`, and the only record of the cause was one History
    line the release door wrote after the fact.

    This is deliberately the SAME verdict `fn_task_prompt_write` reports — one detector
    (`spec-validation/plan-premise-grammar.ts`), one verdict — and it is reported as an ordinary deterministic
    spec failure so the existing planning-refusal recovery owns the outcome rather than a new owner being
    added here: inside a live Plan Review `REVISE` episode it charges the Plan Review replan budget and parks
    at the cap (RUFU-251), and the second byte-identical refusal parks through the RUFU-485 episode whose
    identity IS this diagnostic. That last fact is why the returned string comes straight from the formatter:
    a diagnostic that shifted between passes would silently reset the park and buy another session.

    It runs before `inspectPromptDocument` on purpose. Both can fire on one document and the premise
    diagnostic is the more actionable of the two: it names a line and a shape to rewrite, while a duplicated
    section names two sections to compare.

    Absence and emptiness are NOT refusals here — the detector answers null for `missing-section` and
    `empty-section`, copying the release door's RUFU-246 pass-through, because the majority of live specs
    state no premises and every premises-free validator fixture must keep resolving `null`.
    */
    const premiseGrammarFinding = detectUnparseablePlanPremises(promptContent);
    if (premiseGrammarFinding) {
      const premiseDiagnostic = formatPlanPremiseGrammarDiagnostic(premiseGrammarFinding);
      planLog.warn(`${taskId}: ${premiseDiagnostic}`);
      await this.store.logEntry(taskId, `Generated plan validation failed: unparseable ## Plan Premises (${premiseGrammarFinding.reason})`);
      return premiseDiagnostic;
    }

    /*
    FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
    One generation per lockable section, checked here as well as at the store boundary, because the
    planner's artifact reaches disk through finalization's raw write path and not through
    `updateTask({ prompt })` — the store gate alone would never see it. This is deliberately the SAME
    report the store throws on (one detector, one verdict), and it is reported as an ordinary
    deterministic spec failure so the existing planning refusal recovery owns the outcome: a failing
    spec charges the Plan Review replan budget and parks at the cap, exactly like a dangling-reference
    finding. Do not add a second recovery owner here.
    */
    /*
    FNXC:FileScopeOperatorQuote 2026-12-09-20:00 (RUFU-846):
    The validator is given the card's own operator body as proof input, so a planner artifact whose
    `## Original Description` verbatim region quotes a `## File Scope` heading (the RUFU-342 shape)
    publishes instead of dying on "PROMPT.md cannot be published as generated (section-duplicate
    "file-scope")". The body resolves through the same chain hygiene uses; an unresolvable or empty
    body passes no proof and the report degrades to the pre-RUFU-846 verdict (no-guess rule). The
    task read is best-effort: a card row that cannot be read simply proves nothing.
    */
    let operatorBody: string | undefined;
    try {
      const task = await this.store.getTask(taskId);
      if (task) {
        const body = await this.resolveOriginalDescriptionBody(task);
        if (body) operatorBody = body;
      }
    } catch {
      operatorBody = undefined;
    }
    const integrity = inspectPromptDocument(promptContent, operatorBody === undefined ? undefined : { originalDescription: operatorBody });
    if (!integrity.ok) {
      /*
      FNXC:TaskAdmission 2026-11-25-15:20 (RUFU-894):
      The diagnostic is derived from the issues, not from a duplication sentence. Naming every blocking
      finding as "repeats a section outside the operator-request block" told a planner to fold two
      generations together to fix a document that had one generation and a prose line inside
      `## Plan Premises`, and this string is reused as the RUFU-485 deterministic-rejection identity, so a
      misnamed cause also misdirects the repair loop that reads it. The kinds are printed, and each issue
      carries its own actionable detail.
      */
      const offending = integrity.blockingIssues
        .map((issue) => (issue.section ? `${issue.kind} "${issue.section}" (${issue.reason})` : issue.kind))
        .join(", ");
      const details = integrity.blockingIssues.map((issue) => issue.detail).join(" ");
      const diagnostic = `PROMPT.md cannot be published as generated (${offending}). ${details}`;
      planLog.warn(`${taskId}: ${diagnostic}`);
      await this.store.logEntry(taskId, `Generated plan validation failed: unpublishable PROMPT.md (${offending})`);
      return diagnostic;
    }

    const danglingRefs = await detectDanglingTaskDocReferences(promptContent, {
      rootDir: this.rootDir,
      taskId,
    });
    if (danglingRefs.length > 0) {
      const diagnostic = formatDanglingDiagnostic(danglingRefs);
      planLog.warn(`${taskId}: ${diagnostic}`);
      await this.store.logEntry(taskId, "Generated plan validation failed: dangling task-document references");
      return diagnostic;
    }

    return null;
  }

  private async tryFinalizeExplicitDuplicateMarker(
    task: Task,
    written: string,
    settings: Settings,
    options: {
      isReplan?: boolean;
      feedback?: string;
    } = {},
    /*
    FNXC:PlanningHandoffOutcome 2026-07-28-10:20 (U7):
    Finalize's outcome is reported through this ref rather than by widening the
    return type. The boolean return answers a DIFFERENT question — "was this a
    duplicate marker at all?" — and 16 existing tests assert it directly. Folding
    two questions into one return would have made every one of those an expectation
    edit, which is how a behavior change gets to travel disguised as churn.
    */
    report: PlanningHandoffReport = { outcome: "parked" },
  ): Promise<boolean> {
    try {
      /*
      FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
      Idempotency is the FIRST act, before any store read. A closed card still carries its marker in the
      spec - that is what the operator's override exit is - so re-deciding it on a later pass would undo
      the terminality this whole method exists to create. Returning true keeps the meaning this method's
      boolean has always had ("this was a duplicate marker, do not run the normal approval gate") while
      writing nothing, so an operator Retry over an unremoved marker costs no second closure, no second
      audit row, and no second planner session.
      */
      if (isDuplicateClosedTask(task)) return true;

      const duplicateResolution = resolveExplicitDuplicateMarker(written, task.title);
      if (!duplicateResolution.marker || duplicateResolution.conflict) {
        return false;
      }

      const canonicalId = duplicateResolution.marker.canonicalId;
      // A transient lookup failure must still fail open; only a genuine missing row is inactive.
      const canonicalTask = await this.store.getTask(canonicalId);
      if (canonicalTask?.id.toLowerCase() === task.id.toLowerCase()) {
        return false;
      }

      /*
      FNXC:NearDuplicateDetection 2026-07-17-20:10:
      FN-8356 requires missing, deleted, done, and archived duplicate canonicals to flow through
      marker cleanup instead of being rejected here. The detail banner cannot offer a decision for
      an inactive canonical, so parking the card would strand its Needs your decision badge.
      */
      const canonicalFlags = await resolveNearDuplicateCanonicalFlags(this.store, canonicalTask);
      if (isNearDuplicateCanonicalInactive(canonicalTask, canonicalFlags)) {
        planLog.log(`${task.id} explicit duplicate marker targets inactive ${canonicalId}; clearing marker for replanning`);
      } else {
        planLog.log(`${task.id} explicit duplicate marker detected — redirecting to ${canonicalId}`);
      }
      // FNXC:PlanningHandoffOutcome 2026-07-28-10:20: surface what finalize did to
      // the caller's reaction without changing what this method's boolean means.
      report.outcome = (await this.finalizeApprovedTask(task, written, settings, options)).outcome;
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: explicit duplicate marker short-circuit failed; proceeding with normal approval gate (${msg})`);
      return false;
    }
  }

  private async finalizeApprovedTask(
    task: Task,
    writtenInput: string,
    settings: Settings,
    options: {
      isReplan?: boolean;
      feedback?: string;
      recoveryLogAction?: string;
      preservePromptContent?: boolean;
    } = {},
  ): Promise<PlanningHandoffReport> {
    /*
    FNXC:TriageStuckKill 2026-07-18-21:05:
    Mark the card finalizing for the whole Plan Review → column handoff so stuck-kill
    eviction and poll rediscovery cannot start a concurrent planner (FN-1312).

    FNXC:PlanningClaimLiveness 2026-11-28-06:39 (RUFU-616 Step 2):
    Acquisition is where the claim's own clock starts. An owner that cannot say when it took the claim
    cannot bound it later, and the bound is what stops a handoff that died mid-flight from owning the
    card, its capacity slot, and its work item's reclaimability for the rest of the process lifetime.
    */
    this.markFinalizing(task.id);
    /*
    FNXC:PlanningHandoffOutcome 2026-07-28-09:20 (U7 / R4 — workflow-owned lifecycle):
    Finalize has ~25 exit points and previously returned `void`, so no caller could
    tell "the card was handed off" from "finalize gave up". Both callers then assumed
    success: `specifyTask` announced completion unconditionally, and
    `recoverApprovedTask` returned `true` unconditionally.

    A mutable report rather than a return value at each exit, deliberately: threading
    a return through every one of those exits is 25 chances to mis-classify a branch,
    and mis-classifying is what turns a truthfulness fix into a lifecycle bug. The
    default is `parked`, which is exactly today's observable behavior at every exit —
    so this plumbing is inert everywhere except the two sites explicitly marked
    below. Adding a state to an exit is then a deliberate, reviewable act.
    */
    const finalizeUnderLock = async () => {
      /*
      FNXC:PlanningDependencyReseed 2026-08-04-00:43:
      Finalization publishes approval and graph-continuation handoff state under
      the same cross-process advisory lock as dependency invalidation. A stale
      planner therefore cannot recreate approval evidence after a reseed.
      */
      const report: PlanningHandoffReport = { outcome: "parked" };
      this.markFinalizing(task.id);
      try {
        /*
        FNXC:PlanningDependencyReseed 2026-08-04-00:54:
        The snapshot held by a planner predates the outer lifecycle lock. Re-read
        after acquiring it so a dependency invalidation committed first fences this
        stale finalizer before it can restore approval or continuation handoff data.
        */
        // Reset owns this same non-reentrant lock; only after it releases may a finalizer enter, and its captured generation must then be fenced before any durable handoff.
        const planningGeneration = this.activePlanningGenerations.get(task.id);
        if (planningGeneration !== undefined && this.resetFence.isStale(task.id, planningGeneration)) return report;
        const reRead = await Promise.resolve(this.store.getTask(task.id)).catch(() => null);
        // Older pure unit-test adapters expose a no-op getTask; production returns
        // a Task or rejects. Preserve that fixture seam without treating a failed
        // production read as permission to publish a stale handoff.
        if (reRead === null) return report;
        const live = reRead ?? task;
        if (live.status === "needs-replan") return report;
        await this.finalizeApprovedTaskBody(live, writtenInput, settings, options, report);
      } finally {
        this.clearFinalizing(task.id);
      }
      return report;
    };
    // Minimal fixture stores predate the lifecycle-lock surface. Production
    // TaskStore always supplies it; retaining this compatibility seam keeps
    // pure triage unit tests from impersonating a PostgreSQL process.
    const lifecycleLock = (this.store as Partial<TaskStore>).withPlanningLifecycleLock as
      | (<T>(id: string, callback: () => Promise<T>) => Promise<T>)
      | undefined;
    /*
    FNXC:PlanningDependencyReseed 2026-08-04-01:18:
    A fail-closed direct-session transport can reject before it invokes the
    callback. Keep the outer finalizing marker exception-safe so that rejection
    remains diagnosable and retryable rather than permanently owning the task.
    */
    try {
      return lifecycleLock
        ? await this.store.withPlanningLifecycleLock(task.id, finalizeUnderLock, { holderLabel: "planning" })
        : await finalizeUnderLock();
    } finally {
      this.clearFinalizing(task.id);
    }
  }

  /*
  FNXC:WorkflowArtifacts 2026-07-21-17:00:
  Planning cannot release a task unless authoritative TaskStore read-back proves
  PROMPT.md survived persistence. Confirmed absence retries the planning owner
  within the shared recovery budget, then parks visibly when that budget expires.
  */
  private async recoverMissingPromptBeforeRelease(task: Task): Promise<boolean> {
    const live = await Promise.resolve(this.store.getTask(task.id)).catch(() => null);
    // Legacy/minimal stores may not expose prompt enrichment. Production TaskStore
    // always does; only enforce the read-back when the authoritative field exists.
    if (!live || !Object.prototype.hasOwnProperty.call(live, "prompt")) return false;
    if (typeof live.prompt === "string" && live.prompt.trim()) return false;

    const decision = computeRecoveryDecision({
      recoveryRetryCount: live.recoveryRetryCount ?? task.recoveryRetryCount,
      nextRecoveryAt: live.nextRecoveryAt ?? task.nextRecoveryAt,
    });
    const attempt = decision.nextState.recoveryRetryCount ?? MAX_RECOVERY_RETRIES;
    const auditor = createRunAuditor(this.store, {
      taskId: task.id,
      agentId: task.assignedAgentId ?? "triage",
      runId: generateSyntheticRunId("required-artifact-missing", task.id),
      phase: "triage",
      source: "triage",
    });
    await auditor.database({
      type: "task:required-artifact-missing",
      target: task.id,
      metadata: {
        taskId: task.id,
        artifactKeys: ["PROMPT.md"],
        owner: "planning",
        source: "planning-release",
        action: decision.shouldRetry ? "replan" : "escalated-replan",
        attempt,
        maxAttempts: MAX_RECOVERY_RETRIES,
      },
    });

    if (decision.shouldRetry) {
      const message = `PROMPT.md disappeared before planning release — retry ${attempt}/${MAX_RECOVERY_RETRIES} in ${formatDelay(decision.delayMs)}.`;
      await this.store.logEntry(task.id, message);
      await this.updatePlanningStateIfStillCurrent(task, {
        status: this.restoreStatusAfterInterruptedTriageWork(task),
        error: null,
        recoveryRetryCount: decision.nextState.recoveryRetryCount,
        nextRecoveryAt: decision.nextState.nextRecoveryAt,
      });
      return true;
    }

    /*
    FNXC:RecoveryOwnership 2026-10-06-15:51:
    Missing planning artifacts are verification failures, not terminal task failures. Once the
    bounded read-back cadence is spent, retain the planning role and request a fresh plan so the
    triage owner can recreate the authoritative artifact without an operator rescue.
    */
    const message = `PROMPT.md remained missing after ${MAX_RECOVERY_RETRIES} automatic planning retries; escalating to a fresh planning pass.`;
    await this.store.logEntry(task.id, message);
    await this.updatePlanningStateIfStillCurrent(task, {
      status: "needs-replan",
      error: null,
      recoveryRetryCount: null,
      recoveryDisposition: "escalated-reseed",
      nextRecoveryAt: null,
    });
    return true;
  }

  /*
  FNXC:NearDuplicateDetection 2026-08-01-18:47:
  Shared writer for every "delete the DUPLICATE marker and ask planning for a real plan"
  exit. Must leave status:needs-replan (not null), durable replan feedback, and
  nearDuplicateDismissed so (a) the scheduler's planning→null wake does not re-dispatch
  a prompt-less card, and (b) the next planner is told not to re-emit the same id.
  Outcome stays parked (default) — no Plan Review handoff until a real plan is written.

  FNXC:NearDuplicateDetection 2026-08-02-00:46:
  If this canonical was already dismissed for this card and the planner re-emits the same
  DUPLICATE, park failed (not needs-replan). needs-replan re-admits forever (FN-8704);
  status:failed is filtered out of triage eligibility.
  */
  private async clearDuplicateMarkerForReplan(
    task: Task,
    canonicalId: string,
    feedback: string,
    options?: { exhausted?: boolean; priorClearCount?: number; source?: "prompt" | "title" },
  ): Promise<boolean> {
    if (!await this.runIfStillPlanningUnderTaskLock(task, async () => {
      /*
      FNXC:DuplicateIntake 2026-08-09-02:14:
      A title-only redirect can coexist with a complete operator-authored PROMPT.md. Keep that
      plan when clearing the title source; deleting it would turn an acknowledged redirect into
      avoidable user-work loss. A prompt source (including same-ID dual sources) still clears the
      marker-only file, and the matching title is cleared with it.
      */
      if (options?.source !== "title") {
        await rm(join(this.rootDir, ".fusion", "tasks", task.id, "PROMPT.md"), { force: true });
      }
      // Same-ID dual-source redirects are one decision; clear both exact sources together.
      if (resolveExplicitDuplicateMarker(null, task.title).marker?.canonicalId === canonicalId) {
        await this.store.updateTask(task.id, { title: `Duplicate redirect cleared: ${canonicalId}` });
      }
    })) return false;

    const priorClearCount = options?.priorClearCount ?? 0;
    if (options?.exhausted) {
      const error = buildDuplicateReplanExhaustedError(canonicalId);
      try {
        await Promise.resolve(this.store.logEntry(task.id, error, feedback));
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        planLog.warn(`${task.id}: failed to log exhausted duplicate replan: ${msg}`);
      }
      planLog.warn(`${task.id}: ${error}`);
      return await this.updatePlanningStateIfStillCurrent(
        task,
        buildMarkerExhaustedFailedTaskPatch(canonicalId, priorClearCount),
      );
    }

    try {
      await Promise.resolve(this.store.logEntry(task.id, TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION, feedback));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: failed to log marker-clear replan feedback: ${msg}`);
    }

    return await this.updatePlanningStateIfStillCurrent(
      task,
      buildMarkerClearedReplanTaskPatch(canonicalId, priorClearCount),
    );
  }

  private async finalizeApprovedTaskBody(
    task: Task,
    writtenInput: string,
    settings: Settings,
    options: {
      isReplan?: boolean;
      feedback?: string;
      recoveryLogAction?: string;
      preservePromptContent?: boolean;
    } = {},
    report: PlanningHandoffReport = { outcome: "parked" },
  ): Promise<void> {
    let written = writtenInput;
    const duplicateResolution = resolveExplicitDuplicateMarker(written, task.title);
    if (duplicateResolution.conflict) {
      /*
      FNXC:DuplicateIntake 2026-08-09-01:02:
      Conflicting exact title and prompt redirects must never select a canonical implicitly.
      Keep the card in planning for operator correction rather than admitting it or inventing a
      duplicate decision.
      */
      await this.updatePlanningStateIfStillCurrent(task, { status: "needs-replan", error: null });
      await this.store.logEntry(task.id, "Duplicate redirect sources conflict", "PROMPT.md and task title name different canonical tasks; correct one exact redirect before planning.");
      return;
    }
    // A title-only redirect is authoritative even when there is no prompt file to recover.
    if (!duplicateResolution.marker && await this.recoverMissingPromptBeforeRelease(task)) return;
    const explicitDuplicateMarker = duplicateResolution.marker;

    /*
     * FNXC:DuplicateIntake 2026-07-16-13:00:
     * Issue #2225 makes triage marker deletion opt-in. Prompt parks a visible linked
     * near-duplicate decision; keep removes the marker before the next real plan.
     */
    if (explicitDuplicateMarker) {
      await this.updatePlanningStateIfStillCurrent(task, () => ({ planningFailure: null }));
      const canonicalId = explicitDuplicateMarker.canonicalId;
      const duplicateSource = duplicateResolution.source ?? "prompt";
      const canonicalTask = await this.store.getTask(canonicalId).catch(() => null);
      const canClearInactiveMarker = task.userPaused !== true
        && (task.paused !== true || task.pausedReason === "duplicate-decision-required")
        && (task.pausedReason == null || task.pausedReason === "duplicate-decision-required");

      /*
      FNXC:NearDuplicateDetection 2026-07-17-20:10:
      FN-8356 prevents an inactive duplicate canonical from creating a prompt pause. The detail
      view deliberately hides decisions for missing, deleted, done, or archived canonicals, so
      remove only the marker and return eligible work to planning instead of stranding its badge;
      explicit, implicit, and unrelated pauses are preserved.

      FNXC:NearDuplicateDetection 2026-08-01-18:47:
      Clearing must leave needs-replan + feedback + dismissal — never status:null. A prompt-less
      null status is the scheduler's "planning finished" wake signal and re-opens the FN-8704
      replan storm (schedule → missing PROMPT → needs-replan → re-emit inactive DUPLICATE).
      */
      const canonicalFlags = await resolveNearDuplicateCanonicalFlags(this.store, canonicalTask);
      // Prefer live metadata: the in-memory task snapshot may predate the first clear's dismissal.
      const liveMeta = (await this.store.getTask(task.id).catch(() => null))?.sourceMetadata ?? task.sourceMetadata;
      const priorClearCount = typeof liveMeta?.duplicateMarkerClearCount === "number"
        ? liveMeta.duplicateMarkerClearCount
        : 0;
      if (isNearDuplicateCanonicalInactive(canonicalTask ?? undefined, canonicalFlags)) {
        if (canClearInactiveMarker) {
          /*
          Completed or deleted work is historical context, never an accepted duplicate verdict.
          Clear the marker and require a fresh plan regardless of how the new task was created.
          */
          await this.clearDuplicateMarkerForReplan(
            task,
            canonicalId,
            buildInactiveDuplicateClearFeedback(canonicalId),
            { exhausted: false, priorClearCount, source: duplicateSource },
          );
        }
        return;
      }

      const resolution = settings.triageDuplicateResolution ?? "prompt";
      /*
      FNXC:DuplicateIntake 2026-07-20-12:00:
      FN-8440 requires a Keep decision to survive marker re-ingestion during replan. The
      acknowledgement is scoped to this canonical id, so a marker targeting a different active
      task still receives its own prompt; user and unrelated pauses remain untouched.
      */
      const keepAcknowledged = fusionCore.isTriageDuplicateKeepAcknowledged(liveMeta, canonicalId);
      if (resolution === "prompt" && keepAcknowledged) {
        if (canClearInactiveMarker) {
          // First Keep clear still gets one replan; a second DUPLICATE write exhausts.
          await this.clearDuplicateMarkerForReplan(
            task,
            canonicalId,
            buildKeepDuplicateClearFeedback(canonicalId),
            { exhausted: priorClearCount >= 1, priorClearCount, source: duplicateSource },
          );
        }
        return;
      }
      if (resolution === "delete") {
        const deleteTaskIf = (this.store as unknown as { deleteTaskIf?: TaskStore["deleteTaskIf"] }).deleteTaskIf;
        if (typeof deleteTaskIf !== "function") return;
        const result = await deleteTaskIf.call(this.store, task.id, isTaskStillInPlanningStage, {
          removeLineageReferences: true,
          // FNXC:TaskDeleteAttribution 2026-07-26-14:30: duplicate-resolution delete is engine-driven.
          auditContext: { agentId: task.assignedAgentId ?? "triage", runId: generateSyntheticRunId("triage-delete", task.id), callerKind: "engine" },
        });
        if (!result.deleted) return;
        return;
      }
      if (resolution === "prompt") {
        /*
        FNXC:DuplicateIntake 2026-11-25-15:38 (RUFU-1070):
        The terminal closure for an explicit marker whose canonical is still live work. The disposition
        this arm used to write - `paused: true` + `status: null` + the FN-8356 flag metadata, guarded by
        `updatePlanningStateIfStillCurrent` - could not land on the row shape finalize actually produces:
        `isTaskStillInPlanningStage` measures a null-status card with materialized `steps` in the merged
        planner column as "advanced", so the write was refused, `status: null` stayed in a planner lane,
        and triage's `couldBeHold` screen (`t.status !== "planning"`) re-admitted the same marker every
        poll. The closure therefore rides `applyLiveCanonicalDuplicateClosure`, whose admission predicate
        answers the same question without consulting `steps`, and it is NOT a pause: pausing a card whose
        canonical is live holds the card while its canonical continues without it, which is why the FN-8356
        banner for this shape says the duplicate "continues normally".

        The pause disposition survives only where it was always right - the reciprocal-marker pair, which
        the shared closure withholds rather than closing - and it now lands through the admitting predicate
        so the pair cannot re-open the loop either.
        */
        const plannerLanes = await resolvePlannerLanesForTaskAsync(this.store, task.id);
        const canonicalPromptPath = join(this.rootDir, ".fusion", "tasks", canonicalId, "PROMPT.md");
        const canonicalPromptText = existsSync(canonicalPromptPath)
          ? await readFile(canonicalPromptPath, "utf-8").catch(() => null)
          : null;
        const closure = await applyLiveCanonicalDuplicateClosure(this.store, {
          task,
          canonicalId,
          canonicalTask,
          canonicalInactive: false,
          canonicalPromptText,
          plannerColumns: duplicateMarkerPlannerColumns(plannerLanes),
          agentId: "triage",
          runId: generateSyntheticRunId("triage-duplicate-closure", task.id),
        });
        if (!closure.applied) {
          logDuplicateClosureRefusal(task.id, canonicalId, closure.refusal);
          return;
        }
        if (closure.outcome === "withheld") {
          // The FN-8356 decision banner is the surface an operator acts on for a reciprocal pair.
          await this.store.logEntry(task.id, "Flagged as triage duplicate", `Duplicate marker points to ${canonicalId}; awaiting operator decision`);
          await this.store.recordActivity({ type: "task:near-duplicate-flagged", taskId: task.id, details: "Flagged as triage-marker duplicate", metadata: { canonicalTaskId: canonicalId, source: "triage-marker-flagged" } });
        }
        return;
      }
      // resolution === "keep" (and any other non-prompt/delete policy that drops the marker)
      await this.clearDuplicateMarkerForReplan(
        task,
        canonicalId,
        buildKeepDuplicateClearFeedback(canonicalId),
        { source: duplicateSource },
      );
      return;
    }

    const parsedDeps = await this.store.parseDependenciesFromPrompt(task.id);

    /*
    FNXC:DependencyProjection 2026-11-13-19:11 (RUFU-750):
    Invariant: a dependency edge from `PROMPT.md` arises only from a bullet that expresses waiting. A
    bullet that denies the relationship ("not a dependency", "does not wait for") is a note, and it must
    create no edge and no re-seed.

    The old behaviour read the section with one prose-blind regex, so every `- **Task:** <ID>` bullet was
    an edge. A new edge is `hasNewDeps` in the store, which moves the lane and logs "Re-seeded for
    re-specification - new dependency added", so a card whose own specification denied the relationship
    threw itself back into planning on every pass (measured on RUFU-747: passes 17:07:31->17:07:48 and
    17:33:10->17:33:26 bought by two such bullets), and hand-deleting the edge on the row only made the
    next pass restore it.

    The denied ids come from the text this finalizer already holds (`written`), never from a second store
    call or a second copy of the regex, so the parser's `projected` list and this `negated` list are one
    reading of one document.

    The honest cost, stated so nobody "fixes" it: a card whose row already carries a false edge is
    converged by the shrink below, and a dependency-set change invalidates the approved plan by contract
    (`task-update.ts` Leg A: `dependenciesChanged` -> `planningInvalidatedAt` -> `needs-replan`, cleared
    `approvedPlanFingerprint`, superseded Plan Review evidence). That is the same consequence an
    operator-driven removal already has, it is paid ONCE per already-afflicted card, and it is what the
    alternative must never be: suppressing the invalidation would leave `approvedPlanFingerprint` bound to
    a dependency set the row no longer holds, which is exactly the drift spec-lock exists to detect. What
    this card forbids is Leg B (the lane move plus the "new dependency added" line) for a denied bullet,
    and any REPEAT of the invalidation on a stable specification - after the one shrink, the projection
    writes an identical set and invalidates nothing.
    */
    const negatedDeps = projectDependencyBindingsFromPromptText(written).negated;
    /** Captured inside the task lock, logged outside it: the lock callback must not do I/O. */
    let prunedNegatedDependencyIds: string[] = [];

    // Keep status in its planning state until the guarded release move; clearing it here
    // would make the finalizer's own later writes fail the planning-stage predicate.
    const taskUpdates: Record<string, any> = { error: null };

    if (parsedDeps.length > 0) {
      /*
      FNXC:TaskFollowUp 2026-09-17-16:10:
      FN-513 — a follow-up's edge on its SOURCE is the whole point of the relationship, and this
      write REPLACES the dependency list with whatever the planner happened to spell in PROMPT.md.
      A planner that documents the relationship in prose instead of the dependency list would
      therefore silently delete the edge, and B would dispatch against a parent that has not landed.

      The repair is a deduplicated UNION with the parent id, and only while that id is still present
      on the LIVE row: an operator (or an explicit unlink) who removed the edge on purpose must not
      have it restored here. Ordinary tasks and ordinary refinements are untouched.
      */
      const followUpParentId = isFollowUpTask(task) ? task.sourceParentTaskId : undefined;
      const parentEdgeStillLive = Boolean(followUpParentId)
        && (task.dependencies ?? []).some((dependencyId) => dependencyId === followUpParentId);
      taskUpdates.dependencies = parentEdgeStillLive && !parsedDeps.includes(followUpParentId!)
        ? [...new Set([followUpParentId!, ...parsedDeps])]
        : [...new Set(parsedDeps)];
      planLog.log(`${task.id} dependencies: ${(taskUpdates.dependencies as string[]).join(", ")}`);
    }

    const parsedSteps = await this.store.parseStepsFromPrompt(task.id);
    if (parsedSteps.length > 0) {
      taskUpdates.steps = parsedSteps;
    }
    const shouldClearWorkflowRunStepInstances =
      parsedSteps.length > 0
      && (options.isReplan === true || (task.steps?.length ?? 0) > 0);

    const duplicateLineage = getTaskDuplicateLineage({
      id: task.id,
      title: task.title,
      description: task.description,
      sourceType: task.sourceType,
      sourceParentTaskId: task.sourceParentTaskId,
      sourceMetadata: task.sourceMetadata,
      promptText: written,
    }).filter((candidateId) => {
      return !(task.sourceType === "task_duplicate" && task.sourceParentTaskId?.toUpperCase() === candidateId);
    });

    if (duplicateLineage.length > 0) {
      const existingMetadataIds = Array.isArray(task.sourceMetadata?.[DUPLICATE_OF_METADATA_KEY])
        ? task.sourceMetadata[DUPLICATE_OF_METADATA_KEY].filter((value): value is string => typeof value === "string")
        : [];
      const existingNormalized = existingMetadataIds.map((value) => value.toUpperCase());
      const matchesExisting =
        existingNormalized.length === duplicateLineage.length
        && existingNormalized.every((value, index) => value === duplicateLineage[index]);
      if (!matchesExisting) {
        taskUpdates.sourceMetadataPatch = { [DUPLICATE_OF_METADATA_KEY]: duplicateLineage };
      }
      planLog.log(`${task.id} duplicate-of lineage: ${duplicateLineage.join(", ")}`);
    }

    const sizeMatch = written.match(/^\*\*Size:\*\*\s+(S|M|L)\b/m);
    if (sizeMatch) {
      taskUpdates.size = sizeMatch[1] as "S" | "M" | "L";
    }

    /*
    FNXC:ReviewLevelPreset 2026-07-19-10:40 (U8 / R6):
    Removed the triage "## Review Level: N" parse-and-write. reviewLevel is now a
    CREATION-TIME preset (it writes enabledWorkflowSteps at create time, applied in
    task-creation.applyReviewLevelPreset); triage no longer re-derives or overrides
    the row's reviewLevel from the specified prompt.
    */

    if (promptDeclaresNoCommitsExpected(written)) {
      taskUpdates.noCommitsExpected = true;
    }

    let parsedFileScope = parseFileScopeFromPrompt(written);
    try {
      const persistedFileScope = await this.store.parseFileScopeFromPrompt(task.id);
      if (persistedFileScope.length > parsedFileScope.length) {
        parsedFileScope = persistedFileScope;
      }
    } catch {
      // Fail open on persisted PROMPT.md parsing and keep using the in-memory parse.
    }

    if (!options.preservePromptContent) {
      /*
      FNXC:PlanningMode 2026-07-20-12:00:
      FN-8441 keeps the operator request separate from plan.md. Finalization must inject
      original-description when present; a plan-shaped description falls back to its body.
      */
      // FNXC:FileScopeOperatorQuote 2026-12-09-20:00 (RUFU-846): the hygiene splice and the validator's
      // proof input resolve the body through ONE helper, so they can never disagree about what the
      // operator's verbatim text is.
      const originalDescription = await this.resolveOriginalDescriptionBody(task);
      let nextPrompt = applyOriginalDescription(written, originalDescription);
      nextPrompt = applyFrontendUxCriteria(nextPrompt, parsedFileScope);
      /*
      FNXC:SpecCreatedHeader 2026-12-10-23:07 (RUFU-910):
      The `**Created:**` header is a store-owned field. The hygiene chain rewrites the document
      outside `updateTask`, so the stamp runs here too: a planner that emitted a lying header
      (the measured board census found 158 future-dated cards, max +22 days) must not have its
      invention reach the final bytes. Idempotent, and a no-op for headerless documents.
      */
      nextPrompt = applySpecCreatedHeader(nextPrompt, task.createdAt);
      if (nextPrompt !== written) {
        /*
        FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
        Hygiene is itself a producer of the invariant it is supposed to protect. `applyOriginalDescription`
        splices the regenerated region and keeps the bytes after it, so a document whose operator text
        quoted an earlier generation can come back carrying that quoted generation as visible structure —
        which is how RUFU-519 got two `## Steps`, two `## Non-Goals`, and a board still listing the older
        generation's steps. So the POST-hygiene string, not the planner's artifact, is what gets reported:
        `validateGeneratedPrompt` ran on `written` earlier in this pass, and the bytes about to be spliced
        over it are the ones that must satisfy the single-generation contract.

        On a violation the rewrite is skipped and finalization proceeds with the document that already
        passed validation. Aborting finalization instead would leave a valid single-generation spec
        unclaimed and hand the same input back to the planner, which re-produces the same hygiene output —
        a loop that ends only at the reseed cap. The rejected bytes never reach disk, the operator sees
        the failure in the card's History (validateGeneratedPrompt logs it durably), and the missing
        injected section is the visible, bounded cost.
        */
        const hygieneDiagnostic = await this.validateGeneratedPrompt(task.id, nextPrompt);
        if (hygieneDiagnostic) {
          planLog.warn(`${task.id}: prompt hygiene rewrite skipped — post-hygiene PROMPT.md failed deterministic validation (${hygieneDiagnostic})`);
        } else {
          const promptPath = join(this.rootDir, ".fusion", "tasks", task.id, "PROMPT.md");
          try {
            if (!await this.runIfStillPlanningUnderTaskLock(task, async () => {
              await writeFile(promptPath, nextPrompt, "utf-8");
            })) return;
            written = nextPrompt;
          } catch (error: unknown) {
            const message = error instanceof Error ? error.message : String(error);
            planLog.warn(`${task.id}: failed to write prompt hygiene sections to PROMPT.md (${message})`);
          }
        }
      }
    }

    /*
    FNXC:SpecCreatedHeader 2026-12-10-23:07 (RUFU-910):
    Defensive stamp for every path that reaches the mirror/evidence capture WITHOUT the hygiene
    chain having stamped (the hygiene write failed, or `preservePromptContent` skipped it). The
    DB mirror and the spec-lock evidence must never see a header the disk does not keep, and a
    truthful header must never be withheld from them because an earlier write failed. When the
    hygiene chain already stamped and persisted, this is a no-op; when a preserved-content path
    forbids the disk rewrite, the in-memory copy is still corrected for mirror and evidence.
    */
    const stampedPrompt = applySpecCreatedHeader(written, task.createdAt);
    if (stampedPrompt !== written) {
      if (!options.preservePromptContent) {
        const promptPath = join(this.rootDir, ".fusion", "tasks", task.id, "PROMPT.md");
        try {
          if (!await this.runIfStillPlanningUnderTaskLock(task, async () => {
            await writeFile(promptPath, stampedPrompt, "utf-8");
          })) return;
        } catch (error: unknown) {
          const message = error instanceof Error ? error.message : String(error);
          planLog.warn(`${task.id}: failed to stamp Created header on PROMPT.md (${message})`);
        }
      }
      written = stampedPrompt;
    }

    /*
    FNXC:SpecShapeRepair 2026-12-16-17:44 (RUFU-752):
    Site A - repair before refusal, inside finalization, before the DB mirror and the evidence capture.
    The spec lock's duplicate verdict (`section-duplicate` / `mission-duplicate`) is correct, but a card
    whose only defect is a duplicated layout used to be refused at every release and parked `failed`
    with no recovery owner (RUFU-489). The SAME core helper Site B uses runs here first, so the
    repaired document lets the same pass complete: the mirror below, the evidence capture, and the
    approval lock all receive the repaired bytes.

    Hard rules this block encodes:
    - The operator body comes from the ONE authoritative ladder (`resolveOriginalDescriptionBody`); an
      empty (`""`) result proves nothing and the helper refuses the re-bind on it. No second ladder.
    - A spent episode (three granted repairs over this exact pre-repair fingerprint) stands Site A
      down: the document stays as-is, the lock below refuses, and Site B's cap park names the operator
      remedy. Site A never parks and never charges `recoveryRetryCount` - a repair costs no budget.
    - Audit emission stays bounded to engaged outcomes: a healthy document (`not-duplicated`), a
      non-duplicate unavailability, a duplicate redirect, and an empty document are not this lane's
      defect and emit no row; `refused` and the engaged no-op reasons (`no-mergeable-duplicate`,
      `repair-not-provable`) do emit, so a declined or unprovable repair stays countable.
    - The write runs under the planning task lock like every other finalization write; a write failure
      emits `write-failed` (never `repaired`) and falls through to today's paths with `written`
      untouched, so a lost write can never launder into a repair claim.
    */
    let specShapeRepairSourceMetadataPatch: Record<string, unknown> | null = null;
    if (!options.preservePromptContent) {
      const preRepairSpec = written;
      if (!isRepairEpisodeExhausted(task, preRepairSpec)) {
        const ladderBody = await this.resolveOriginalDescriptionBody(task);
        const currentEpisode = readSpecShapeRepairEpisode(task);
        const repair = collapseDuplicateSpecSections(preRepairSpec, ladderBody);
        if (repair.changed) {
          /*
          FNXC:SpecShapeRepair 2026-12-16-19:30 (RUFU-752):
          The plan mandates a call-site re-proof of a granted repair with BOTH consumers before the
          write. The helper's contract already requires `canonicalizePlan(repaired).available` AND
          `inspectPromptDocument(repaired).ok` to report `changed: true`, so under the current
          contract this arm is unreachable - it is a belt, not a second opinion: if a future helper
          change ever breaks that guarantee, an unverified text is never written, the episode is not
          charged, and the pass falls through to today's paths with `written` untouched.
          */
          const reproofOk = canonicalizePlan(repair.text).status === "available"
            && inspectPromptDocument(repair.text).ok;
          if (!reproofOk) {
            planLog.warn(`${task.id}: spec-shape repair declined at the call-site re-proof; the unverified text was not written`);
            await emitSpecShapeRepairAudit(this.store, {
              taskId: task.id,
              site: "finalization",
              outcome: "no-op",
              mergedSectionCount: 0,
              mergedSectionNames: [],
              regionRebound: false,
              episodeCount: currentEpisode?.repairCount ?? 0,
            });
          } else {
            const promptPath = join(this.rootDir, ".fusion", "tasks", task.id, "PROMPT.md");
            let writeError: string | null = null;
            try {
              if (!await this.runIfStillPlanningUnderTaskLock(task, async () => {
                await writeFile(promptPath, repair.text, "utf-8");
              })) return;
            } catch (error: unknown) {
              writeError = error instanceof Error ? error.message : String(error);
            }
            if (writeError !== null) {
              planLog.warn(`${task.id}: failed to write the repaired PROMPT.md (${writeError})`);
              await emitSpecShapeRepairAudit(this.store, {
                taskId: task.id,
                site: "finalization",
                outcome: "write-failed",
                mergedSectionCount: repair.mergedSectionNames.length,
                mergedSectionNames: repair.mergedSectionNames,
                regionRebound: repair.regionRebound,
                episodeCount: currentEpisode?.repairCount ?? 0,
              });
            } else {
              const repairStep = advanceSpecShapeRepairEpisode(task, { specContent: preRepairSpec });
              written = repair.text;
              specShapeRepairSourceMetadataPatch = specShapeRepairEpisodePatch(repairStep.episode).sourceMetadataPatch;
              await emitSpecShapeRepairAudit(this.store, {
                taskId: task.id,
                site: "finalization",
                outcome: "repaired",
                mergedSectionCount: repair.mergedSectionNames.length,
                mergedSectionNames: repair.mergedSectionNames,
                regionRebound: repair.regionRebound,
                episodeCount: repairStep.episode.repairCount,
              });
              const mergedNames = repair.mergedSectionNames.join(", ");
              const repairedWhat = repair.regionRebound
                ? (mergedNames
                  ? `re-bound the operator region and merged the duplicated sections (${mergedNames})`
                  : "re-bound the operator region so its copied headings stop being document structure")
                : `merged the duplicated spec sections (${mergedNames})`;
              await this.store.logEntry(task.id, `Repaired PROMPT.md before the spec lock: ${repairedWhat}. The planning lane owns the next step; the shared recovery budget was not charged.`).catch(() => undefined);
            }
          }
        } else {
          // Bounded emission: only a declined repair or a defect the lane could not merge/prove is
          // countable. Healthy and off-defect documents stay silent (see the block comment above).
          const engaged = repair.outcome === "refused"
            || repair.reason === "no-mergeable-duplicate"
            || repair.reason === "repair-not-provable";
          if (engaged) {
            await emitSpecShapeRepairAudit(this.store, {
              taskId: task.id,
              site: "finalization",
              outcome: repair.outcome === "refused" ? "refused" : "no-op",
              mergedSectionCount: 0,
              mergedSectionNames: [],
              regionRebound: false,
              episodeCount: currentEpisode?.repairCount ?? 0,
            });
          }
        }
      }
    }

    /*
    FNXC:PlanArtifactPersistence 2026-07-26-03:55:
    Finalization is where the ACCEPTED spec content is known (post hygiene rewrite), and it is the last
    writer that touches the root PROMPT.md on a planning pass. Mirror it into the project database here so
    the DB copy is the finalized plan, not the pre-hygiene draft. Identical content is skipped, so a pass
    whose hygiene rewrite was a no-op produces exactly one document revision.
    */
    await mirrorPlanToProjectDb(this.store, task.id, written, {
      author: "triage",
      logger: { warn: (m: string) => planLog.warn(m) },
    });

    /*
    FNXC:SpecLock 2026-08-09-07:36:
    Planning finalization writes PROMPT.md without going through updateTask({ prompt }), so it must
    capture the same canonical evidence before any approval path can release the task. This remains
    before the release boundary: a database/parser failure leaves the planning hold intact. The
    finalizer already owns the planning lifecycle lock, so evidence capture must use the lock-assuming
    seam instead of reacquiring the non-reentrant PostgreSQL advisory lock.
    */
    const supportsSpecLock = (this.store as unknown as { isBackendMode?: () => boolean }).isBackendMode?.() === true;
    if (supportsSpecLock) {
      await this.store.captureCurrentPlanEvidenceWhilePlanningLocked(task.id, written);
    }

    let taskIntentSignature: ReturnType<typeof extractIntentSignature> = {
      routePaths: [],
      filePaths: [],
      identifiers: [],
      titleTokens: [],
    };
    try {
      taskIntentSignature = extractIntentSignature({
        title: task.title ?? "",
        description: task.description ?? "",
        fileScope: parsedFileScope,
      });
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      planLog.warn(`${task.id}: near-duplicate signature extraction failed open: ${message}`);
    }
    if (parsedFileScope.length > 0 || taskIntentSignature.routePaths.length + taskIntentSignature.filePaths.length + taskIntentSignature.identifiers.length > 0) {
      taskUpdates.sourceMetadataPatch = {
        ...(taskUpdates.sourceMetadataPatch ?? {}),
        intentSignature: taskIntentSignature,
        ...(parsedFileScope.length > 0 ? { fileScope: parsedFileScope } : {}),
      };
    }

    /*
    FNXC:SpecShapeRepair 2026-12-16-17:44 (RUFU-752): the Site A episode rides the SAME finalization
    write as the intent signature - one key-level merge, so a repair never needs a second task-row
    write and never touches `recoveryRetryCount`.
    */
    if (specShapeRepairSourceMetadataPatch) {
      taskUpdates.sourceMetadataPatch = {
        ...(taskUpdates.sourceMetadataPatch ?? {}),
        ...specShapeRepairSourceMetadataPatch,
      };
    }

    /*
    FNXC:TriageTitleFallback 2026-09-14-16:20:
    FN-391: planning no longer copies the `# Task: FN-NNN - ...` heading of PROMPT.md onto the task
    row. That heading is documentary plan content authored by the planner in plan language; copying
    it silently replaced an operator-visible label after the card had already been created, and it
    competed with the create-time automatic title policy. `resolveSpecificationPromptTitle` still
    supplies deterministic CONTEXT to the planner prompt, but it is not a writer of the task row.
    */

    /*
    FNXC:Triage 2026-07-30-15:00:
    FN-8361 treats every delayed-finalization mutation as a live planning-stage
    transition. A normal scheduler advance skips and terminates this recovery body.
    */
    /*
    FNXC:TriageFinalizeVisibility 2026-07-26-18:20 (FN-8596 strand):
    This guard aborting used to be COMPLETELY silent — a bare `return` with no log, no audit and no
    requeue. That is how the FN-8596 strand stayed invisible: the planner wrote PROMPT.md (via the
    store tool, which bypasses the guard), the finalize refused here, and the card sat in triage
    with `status:"planning"` forever with nothing in any log explaining why. Skipping is a LEGITIMATE
    outcome when the scheduler genuinely advanced the card (FN-8024 deliberately does not log that
    case), but "the finalize declined to hand off" must be observable — so warn with the live state
    that made the decision. Cheap: it fires at most once per finalize attempt, not per poll.
    */
    /*
    FNXC:DependencyProjection 2026-11-13-19:11 (RUFU-750):
    The residual half of the invariant. The additive write above already shrinks a MIXED section (it
    REPLACES the list with the projected ids plus the FN-513 parent), but a wholly denied section has no
    ids to write, and the `parsedDeps.length > 0` gate exists precisely so that `- **None**` never sweeps
    an operator's edges. That left an edge an earlier prose-blind pass had already stamped on the row with
    no owner at all: the card stayed blocked behind a card it explicitly does not wait for, forever.

    So the shrink runs only when the section is empty of positives and non-empty of denials, and it
    removes EXACTLY the denied ids that are present on the row. Three properties decide the shape:

    1. It is a FUNCTION patch, evaluated by `updatePlanningStateIfStillCurrent` inside the task lock, so
       the kept list is computed from the LIVE row. Basing it on `task.dependencies` as captured before
       the provider call would delete any edge another writer legitimately added while the planner ran,
       which is the opposite of what the FN-513 union was for. The function form is already the house
       idiom in this file (`:5454`, `:5509`, `:5573`).
    2. It never touches the FN-513 follow-up parent edge: a follow-up's prose denial of its own source is
       weaker than the deliberate parent link the lineage carries.
    3. It returns `taskUpdates` untouched when nothing needs pruning, so a spec that merely mentions
       denial-free prose writes no `dependencies` key and invalidates no plan. That is the fixed point
       which ends the churn loop.
    */
    const finalizerPatch = parsedDeps.length === 0 && negatedDeps.length > 0
      ? (live: Task) => {
          const liveDependencies = live.dependencies ?? [];
          const liveFollowUpParentId = isFollowUpTask(live) ? live.sourceParentTaskId : undefined;
          const pruneIds = negatedDeps.filter((dependencyId) =>
            liveDependencies.includes(dependencyId) && dependencyId !== liveFollowUpParentId);
          if (pruneIds.length === 0) return taskUpdates;
          prunedNegatedDependencyIds = pruneIds;
          return {
            ...taskUpdates,
            dependencies: liveDependencies.filter((dependencyId) => !pruneIds.includes(dependencyId)),
          };
        }
      : taskUpdates;

    if (!await this.updatePlanningStateIfStillCurrent(task, finalizerPatch)) {
      const live = await this.store.getTask(task.id).catch(() => null);
      planLog.warn(
        `${task.id}: planning finalize skipped — task no longer in the planning stage `
        + `(column=${live?.column ?? "unknown"}, status=${live?.status ?? "null"}, `
        + `executionStartedAt=${live?.executionStartedAt ?? "null"}). Handoff NOT performed.`,
      );
      return;
    }
    if (prunedNegatedDependencyIds.length > 0) {
      // Outside the lock callback on purpose: the lock body computes, the finalizer narrates.
      planLog.log(`${task.id} dependencies: dropped negated ${prunedNegatedDependencyIds.join(", ")}`);
    }

    try {
      const preflightDecision = await Promise.race([
        runGhostBugPreflight(
          { title: task.title ?? "", description: task.description ?? "" },
          written,
          {
            cwd: this.rootDir,
            exec: createGhostBugProbeExec(),
          },
        ),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
      ]);

      if (preflightDecision && preflightDecision.decision === "delete") {
        await softDeleteAsGhostBug(this.store, task.id, preflightDecision, {
          messageStore: this.options.messageStore,
          taskTitle: task.title ?? undefined,
        });
        planLog.log(`${task.id} auto-deleted as ghost bug`);
        return;
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      planLog.warn(`${task.id}: ghost-bug preflight failed open: ${message}`);
    }

    // FN-5152: post-PROMPT near-duplicate backstop (fail-open, bounded) before triage→todo transition.
    try {
      const nearDuplicateResult = await Promise.race([
        (async () => {
          const signalCount = taskIntentSignature.routePaths.length + taskIntentSignature.filePaths.length + taskIntentSignature.identifiers.length;
          if (signalCount === 0 && parsedFileScope.length === 0) {
            return;
          }

          const nowMs = Date.now();
          // Log-free on purpose: the FN-5152 candidate shape is identity/title/description/column/createdAt/
          // fileScope. See FNXC:AdmissionClaimReadLogFree on this file's claim read.
          /*
          FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627) — field-read audit, this read:
          Same candidate shape as the import comparator above, PLUS `sourceMetadata.fileScope` (the
          shared-token score is joined by file scope here), which is why `source` is declared alongside
          `description`: `source` is the family `sourceMetadata` belongs to, and it is declared whole
          because `rowToTask` also derives `Task.branchContext` from that one column. `steps`,
          `summary` and `attachments` are not read by this comparator or by
          `resolveTerminalColumnsForTasks` (`id`, `column`) and stay undeclared. As above,
          `retrySummary` / `reviewBypass` come out empty on these rows and nothing reads them.
          */
          const listed = await this.store.listTasks({ slim: false, includeArchived: false, excludeLog: true, fields: ["description", "source"] });
          /* FNXC:WorkflowResolvedColumns 2026-07-30-11:30 (batch-engine tail): a FINISHED card passed this
             dedup filter on a renamed board, so completed work was offered as a duplicate candidate. */
          const isTerminalCandidate = await resolveTerminalColumnsForTasks(this.store, listed);
          const candidates = listed
            .filter((candidate) => candidate.id !== task.id)
            .filter((candidate) => !isTerminalCandidate(candidate))
            .filter((candidate) => Date.parse(candidate.createdAt) >= nowMs - 7 * 24 * 60 * 60 * 1000)
            .map((candidate) => ({
              id: candidate.id,
              title: candidate.title ?? "",
              description: candidate.description ?? "",
              column: candidate.column,
              createdAt: Date.parse(candidate.createdAt),
              fileScope: Array.isArray(candidate.sourceMetadata?.fileScope)
                ? candidate.sourceMetadata.fileScope.filter((entry): entry is string => typeof entry === "string")
                : undefined,
            } satisfies NearDuplicateCandidate));

          const matches = findNearDuplicates(
            { title: task.title ?? "", description: task.description ?? "", fileScope: parsedFileScope },
            candidates,
            { windowMs: 7 * 24 * 60 * 60 * 1000, nowMs },
          );
          if (matches.length === 0) {
            return;
          }

          const taskCreatedAt = Date.parse(task.createdAt);
          const candidatesById = new Map(candidates.map((candidate) => [candidate.id, candidate]));
          const isStrictlyOlderOrTieCanonical = (candidate: NearDuplicateCandidate): boolean => {
            const candidateCreatedAt =
              typeof candidate.createdAt === "number" ? candidate.createdAt : Number.NaN;
            if (Number.isNaN(candidateCreatedAt)) {
              return false;
            }
            if (candidateCreatedAt < taskCreatedAt) return true;
            if (candidateCreatedAt > taskCreatedAt) return false;
            return candidate.id.localeCompare(task.id, undefined, { numeric: true }) < 0;
          };
          const olderMatches = matches.filter((match) => {
            const candidate = candidatesById.get(match.id);
            return candidate ? isStrictlyOlderOrTieCanonical(candidate) : false;
          });
          const canonical = olderMatches[0] ?? matches[0];
          const canonicalTask = candidatesById.get(canonical.id);
          if (!canonicalTask) {
            return;
          }

          /**
           * FNXC:NearDuplicateDetection 2026-06-14-12:00:
           * FN-6439 makes the triage backstop defense-in-depth: never persist a user-decision duplicate flag when the canonical is inactive, even if candidate filtering regresses or a stale snapshot slips through.
           */
          const canonicalFlags = await resolveNearDuplicateCanonicalFlags(this.store, canonicalTask);
          if (isNearDuplicateCanonicalInactive(canonicalTask, canonicalFlags)) {
            planLog.log(`${task.id}: near-duplicate candidate ${canonical.id} is inactive; skipping near-duplicate flag`);
            return;
          }

          // FN-5152: when the candidate is older (or tie-canonical), flag for user confirmation.
          if (isStrictlyOlderOrTieCanonical(canonicalTask)) {
            if (!await this.updatePlanningStateIfStillCurrent(task, {
              sourceMetadataPatch: {
                nearDuplicateOf: canonical.id,
                nearDuplicateScore: canonical.score,
                nearDuplicateSharedTokens: canonical.sharedTokens,
                intentSignature: taskIntentSignature,
                ...(parsedFileScope.length > 0 ? { fileScope: parsedFileScope } : {}),
              },
            })) return;
            await this.store.logEntry(
              task.id,
              `Flagged as near-duplicate of ${canonical.id} (awaiting user decision)`,
              `Shared tokens: ${canonical.sharedTokens.join(", ")}`,
            );
            await this.store.recordActivity({
              type: "task:near-duplicate-flagged",
              taskId: task.id,
              taskTitle: task.title ?? "",
              details: `Near-duplicate of ${canonical.id}`,
              metadata: {
                canonicalTaskId: canonical.id,
                sharedTokens: canonical.sharedTokens,
                score: canonical.score,
              },
            });
            planLog.log(`${task.id} flagged as near-duplicate of ${canonical.id}; awaiting user decision`);
            return;
          }

          planLog.warn(`${task.id}: near-duplicate candidate ${canonical.id} is newer; skipping near-duplicate flag`);
        })(),
        new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000)),
      ]);
      if (nearDuplicateResult === "timeout") {
        planLog.warn(`${task.id}: near-duplicate backstop timed out; proceeding`);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      planLog.warn(`${task.id}: near-duplicate backstop failed open: ${message}`);
    }

    let latestTransitionTask: Task | undefined;
    try {
      latestTransitionTask = await this.store.getTask(task.id);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      planLog.warn(`${task.id}: failed to re-read task before planning transition (${message}); proceeding with original task snapshot`);
      latestTransitionTask = task;
    }
    /*
    FNXC:ReleaseAuthorizationGate 2026-07-09-00:00:
    Removed the triage release-authorization gate (FN-6481/FN-6469). It over-fired: AI-authored specs routinely mention release tooling (`scripts/release.mjs`, `pnpm release`) in disclaimers and file-scope notes, and every non-user source made the in-band authorization marker inert, so ordinary revert/UI/refactor tasks were stranded in awaiting-approval with no exit (see FN-7560, FN-7525, FN-7554, FN-7556). Releases are now kept out of Fusion by agent instruction (AGENTS.md → "Releasing") instead of an engine gate: agents must never run `pnpm release`/publish from inside a Fusion task.
    */
    if (latestTransitionTask?.paused === true || latestTransitionTask?.userPaused === true) {
      const restoreStatus = options.isReplan ? "needs-replan" : null;
      if (!await this.updatePlanningStateIfStillCurrent(task, { status: restoreStatus })) return;
      await this.store.logEntry(
        task.id,
        "Specification approved but task is paused — leaving in triage, will resume on unpause",
      );
      planLog.log(`${task.id} specified task paused — leaving in triage, will resume on unpause`);
      return;
    }

    /*
    FNXC:PlanReview 2026-07-19-00:20 (U3):
    Triage no longer runs Plan Review out-of-graph. The graph is the SOLE Plan
    Review owner (runPlanReviewBeforeExecution deleted); triage writes PROMPT.md and
    proceeds straight to the ordinary plan-approval gate. The graph's plan-review
    optional-group runs where the IR places it and owns REVISE→plan-replan, the
    replan-cap awaiting-approval park (re-owned in executor.requestPreMergeOptionalStepFix),
    and provider-outage holds — with a CAS lease making a duplicate reviewer impossible.
    */

    /*
    FNXC:PlanApproval 2026-06-26-00:00:
    Project planApprovalMode has precedence over the workflow-resolved requirePlanApproval value so operators can force auto-approval or manual approval for every task in this project.

    FNXC:PlanApproval 2026-08-28-17:16:
    This is the ordinary manual plan-approval gate only, after release authorization and Workflow Plan Review have already made their independent decisions. FN-234 removed task-level escalation; always resolve from the merged settings object so project auto-approve-all can override workflow requirePlanApproval without weakening non-plan safety gates.

    FNXC:PlanApproval 2026-07-04-12:15:
    FN-7526 re-verified this invariant end to end: every finalizeApprovedTask caller (specifyTask, recoverApprovedTask, retryUnavailablePlanReview, tryFinalizeExplicitDuplicateMarker) already derives `settings` from mergeEffectiveSettings so planApprovalMode (never a MOVED_SETTINGS_KEYS/workflow-owned key) survives any stored workflow requirePlanApproval overlay untouched. No production defect was found; regression tests were added across every surface to lock the invariant so a future bare-settings call site (e.g. `{ requirePlanApproval }` without planApprovalMode) is caught immediately instead of silently reintroducing the reported parking behavior.
    */
    /*
    FNXC:HumanPlanApproval 2026-09-15-06:24:
    FN-408 — a card carrying the per-card human requirement must NOT stop here. Its mandated order is
    plan -> Plan Review satisfied -> human decision -> execution, so triage finalizes normally and
    seeds Plan Review even under project `require-all`; the decision hold is published later, with the
    satisfied review result. Stopping pre-review would ask the operator to validate a plan the
    reviewer has not examined, and would leave the card unable to reach its own review node.
    */
    const humanPlanApprovalArmed = isHumanPlanApprovalEnabled(latestTransitionTask ?? task);
    if (resolvePlanApprovalRequired(settings) && !humanPlanApprovalArmed) {
      /*
       * FNXC:PlanApproval 2026-07-04-22:41:
       * FN-7569 — idempotency short-circuit. Compare the freshly written PROMPT.md against
       * the fingerprint recorded when the operator last approved a plan for this task
       * (POST /tasks/:id/approve-plan, packages/core/src/plan-approval.ts). If they match,
       * this is a re-specification of an already-approved, unchanged plan (replan,
       * plan-review reviewer-outage retry, self-healing rebound to triage, duplicate-marker
       * retry) and must proceed straight through like an approved task rather than re-parking
       * at awaiting-approval and asking the operator to re-approve. A genuinely changed plan
       * (or one whose approval was cleared by reject-plan) produces a different/absent
       * fingerprint and falls through to the ordinary park below. This check lives strictly
       * inside the manual-gate branch, after release authorization and Plan Review have
       * already made their independent decisions, so it never weakens either of those gates
       * or auto-approve-all (which never reaches this branch at all).
       */
      /*
       * FNXC:PlanApproval 2026-07-15-21:05:
       * FN-7569 / FN-8009 — compare the normalized as-approved fingerprint after deterministic
       * Original Description or Frontend UX hygiene. approve-plan fingerprints the on-disk
       * PROMPT.md, while recovery can receive pre-injection text; the shared hasher removes only
       * those generated sections so an unchanged plan does not re-park. A genuinely changed plan
       * still produces a different fingerprint and requires approval.
       */
      const priorFingerprint = latestTransitionTask?.approvedPlanFingerprint ?? task.approvedPlanFingerprint;
      // FNXC:PlanApproval 2026-07-15-20:45: The shared hasher strips deterministic
      // Original Description / Frontend UX hygiene, so approve-plan's on-disk fingerprint and
      // this post-injection recovery fingerprint represent the same operator-authored plan.
      const currentFingerprint = computePlanApprovalFingerprint(written);
      if (priorFingerprint && priorFingerprint === currentFingerprint) {
        await this.store.logEntry(
          task.id,
          "Plan unchanged since prior approval — proceeding without re-approval",
        );
        planLog.log(`${task.id} plan unchanged since prior approval — proceeding without re-approval`);
      } else {
        /*
         * FNXC:PlanApproval 2026-07-04-21:35:
         * FN-7559: explicitly clear awaitingApprovalReason on the manual gate's own
         * awaiting-approval write so a stale "release-authorization" reason left over
         * from an earlier pass on this same task (e.g. a replan after the release
         * gate parked it, now passing the release gate but still requiring manual
         * approval) never survives into this genuinely-manual hold.
         */
        const approvalUpdates: Record<string, unknown> = { status: "awaiting-approval", awaitingApprovalReason: null };
        if (!await this.updatePlanningStateIfStillCurrent(task, approvalUpdates)) return;
        await this.store.logEntry(
          task.id,
          options.recoveryLogAction ?? "Specification approved by AI — awaiting manual approval",
        );
        planLog.log(`✓ ${task.id} specified and awaiting manual approval`);
        return;
      }
    }

    /*
    FNXC:SpecLock 2026-08-09-07:36:
    Auto-approved finalization is an accepted-plan path too. Append/reuse its immutable lock before
    the scheduler-visible handoff, then persist the matching fingerprint; a crash between these
    writes leaves an inert historical lock rather than granting mutable prompt content approval.
    */
    if (supportsSpecLock) {
      const fingerprint = computePlanApprovalFingerprint(written);
      await this.store.lockCurrentPlanWhilePlanningLocked(task.id, fingerprint, written);
      if (!await this.updatePlanningStateIfStillCurrent(task, { approvedPlanFingerprint: fingerprint })) return;
      /*
      FNXC:SpecDrift 2026-08-09-07:36:
      Establish the first report while the planning lifecycle fence is still held. A release never
      races ahead of the deterministic comparison; later evidence updates can coalesce retries.
      */
      await this.store.reconcileSpecDriftWhilePlanningLocked({ ...task, approvedPlanFingerprint: fingerprint });
    }

    if (shouldClearWorkflowRunStepInstances) {
      /*
      FNXC:WorkflowReplan 2026-06-29-00:33:
      AI spec revision replaces the task's step-source PROMPT.md, so graph foreach instance pins from the previous plan must be discarded before execution reparses steps. Otherwise rebuilt tasks can fail at parse with a stale pin-mismatch even though the new plan is valid.

      FNXC:WorkflowReplan 2026-06-29-02:24:
      User-triggered spec rebuilds can race an old paused graph run that writes step-instance rows after the route cleared them. Clear again when triage accepts a fresh parsed plan over an existing step projection, even if the task snapshot no longer has status `needs-replan`.
      */
      const maybeStore = this.store as unknown as {
        clearWorkflowRunStepInstancesAsync?: (taskId: string) => Promise<void>;
        clearWorkflowRunStepInstances?: (taskId: string) => void;
      };
      try {
        await (maybeStore.clearWorkflowRunStepInstancesAsync?.(task.id)
          ?? maybeStore.clearWorkflowRunStepInstances?.(task.id));
      } catch {
        // Older stores may not persist graph step instances; replanning remains valid without cleanup.
      }
    }

    /*
    FNXC:CodingIdeasWorkflow 2026-07-04-10:35:
    A task planned in place inside the merged "todo" column (Coding (Ideas) and any workflow with a manual intake) is already where it needs to be. Skipping the move avoids a redundant same-column transition that would re-run reset-on-entry and capacity trait hooks on a card that never left the column. Legacy triage tasks (column "triage") still move to "todo" as before.
    */

    /*
    FNXC:WorkflowResolvedColumns 2026-07-31-23:59 (SYNC -> ASYNC — this one is a MOVE TARGET):
    `resolvePlannerLanes` answers with the DEFAULT board under PostgreSQL, so on a renamed board this
    released a finalized plan to the legacy `todo` — a column that board does not declare. The move
    below is the handoff, and `moveTaskInternal` REJECTS an undeclared target, so the card stayed in
    the planner lane with a finished spec. The note directly under this line says that failure must
    never be silent; it was not silent, it was just always failing off the default lineage.

    `finalizeApprovedTaskBody` is `async` and this is a plain statement in its body — the line above
    already awaits — so there is no ordering constraint here, unlike the two sync `task:*` handlers
    earlier in this file which stay literal for reasons written at those sites.
    */
    const releaseTarget = (await resolvePlannerLanesForTaskAsync(this.store, task.id)).hold;
    if (task.column !== releaseTarget) {
      const moveTaskIf = (this.store as unknown as { moveTaskIf?: TaskStore["moveTaskIf"] }).moveTaskIf;
      if (typeof moveTaskIf !== "function") {
        // FNXC:TriageFinalizeVisibility 2026-07-26-19:05: the release move is the handoff. If it
        // cannot even be attempted the card stays in the planner column with a finished spec, so
        // never let that be silent.
        planLog.warn(`${task.id}: planning handoff skipped — store does not expose moveTaskIf; card left in ${task.column}`);
        // FNXC:PlanningHandoffOutcome 2026-07-28-09:20: WITHHELD, not parked — the card
        // holds a finished spec in the planner column and nothing is waiting on a human,
        // so a caller's retry budget is the correct owner of what happens next.
        report.outcome = "withheld";
        return;
      }
      const release = await moveTaskIf.call(this.store, task.id, releaseTarget, isTaskStillInPlanningStage);
      if (!release.moved) {
        planLog.warn(
          `${task.id}: planning handoff to todo REFUSED by the planning-stage guard `
          + `(column=${release.task?.column ?? "unknown"}, status=${release.task?.status ?? "null"}). Card left in ${task.column}.`,
        );
        // FNXC:PlanningHandoffOutcome 2026-07-28-09:20: same class as above (FN-8361).
        report.outcome = "withheld";
        return;
      }
    }

    /*
    FNXC:PlanningHandoffOutcome 2026-07-28-09:20:
    The handoff is complete: the card either crossed into the hold column or was
    already resting there (plan-in-place). Set BEFORE the terminal status clear and
    the log lines, because the release is what makes the card the graph's — a failure
    in the bookkeeping that follows does not un-hand-off a card that has already moved.
    */
    report.outcome = "released";
    await this.updatePlanningStateIfStillCurrent(task, () => ({ planningFailure: null }));

    /*
    FNXC:TriageStuckKill 2026-07-18-21:05:
    Re-assert status:null after the release move. finalize clears status early (before Plan
    Review); triage→todo does not clear planning statuses; a concurrent stuck-kill requeue
    or rediscovered planner can stamp status:"planning" between those points. Without this
    terminal clear the scheduler holds the card as unplanned after Plan Review APPROVE
    (FN-1312).

    FNXC:TriageStuckKill 2026-07-18-22:30:
    Only clear planning-stage statuses under the task lock. Do not wipe a concurrent
    operator/engine write of failed, awaiting-approval, or a genuine later needs-replan
    that is not the mid-handoff planner race (Greptile P2 on PR #2326). Concurrent
    `status:"planning"` from a rediscovered second planner is still cleared.
    */
    if (typeof this.store.updateTaskAtomic === "function") {
      await this.store.updateTaskAtomic(task.id, (live) => {
        if (
          live.status === "planning"
          || live.status === "plan-review-unavailable"
          || live.status == null
        ) {
          return { status: null, error: null };
        }
        // Leave needs-replan/failed/awaiting-approval and other durable statuses alone.
        return null;
      });
    } else {
      const live = await Promise.resolve(this.store.getTask(task.id)).catch(() => null);
      if (
        live
        && (live.status === "planning" || live.status === "plan-review-unavailable" || live.status == null)
      ) {
        await this.store.updateTask(task.id, { status: null, error: null });
      } else if (!live) {
        // Minimal test stores often omit getTask; still clear the mid-handoff planning stamp.
        await this.store.updateTask(task.id, { status: null, error: null });
      }
    }

    if (options.recoveryLogAction) {
      await this.store.logEntry(task.id, options.recoveryLogAction);
      planLog.log(`✓ ${task.id} recovered and moved to todo`);
      return;
    }

    if (options.isReplan) {
      await this.store.logEntry(task.id, "Spec revised by AI", options.feedback);
      planLog.log(`✓ ${task.id} re-planned and moved to todo`);
    } else {
      planLog.log(`✓ ${task.id} specified and moved to todo`);
    }
  }
}

function parseFileScopeFromPrompt(text: string): string[] {
  return extractEffectiveWriteScopeFromPrompt(text);
}

/*
FNXC:PlanArtifactIntegrity 2026-11-13-01:05 (RUFU-693):
`promptDeclaresNoCommitsExpected` moved to `@fusion/core` (`tasks/step-parsers.ts`) with byte-identical
regex, because the plan-write refusal and the `parse-steps` node must answer the no-commits exemption
with the SAME predicate this file's recovery guard uses. A second local copy is what lets the writer-side
refusal and the graph-side failure disagree about one plan.
*/

/*
FNXC:TriageTitleFallback 2026-09-14-16:20:
FN-391 deleted `extractPromptDeclaredTitle`, `isMalformedTaskTitle`, and
`shouldReplaceTaskTitleFromPrompt` with their call sites. The PROMPT.md `# Task: FN-NNN - ...`
heading is documentary plan content, not the task row's label, so nothing reads it back as a
title writer any more. Re-adding a heading-derived title writer would restore the two-writer
race this task removed.
*/

/**
 * Resolve the title shown to the planner for a task that has not received a title yet.
 *
 * FNXC:TitleSummarization 2026-08-19-13:43:
 * Planning must provide one deterministic title fallback whenever an untitled task has non-empty
 * content, regardless of whether automatic project summarization was disabled or unavailable.
 * Use the shared sanitized first-line helper rather than interpolating raw multiline Markdown,
 * which could corrupt the prompt's `**Title:**` structure.
 */
function resolveSpecificationPromptTitle(task: Pick<TaskDetail, "title" | "description">): string {
  const existingTitle = task.title?.trim();
  if (existingTitle) return existingTitle;

  const description = task.description ?? "";
  if (description.trim()) {
    return deriveFallbackTaskTitle(description);
  }

  return "(none)";
}

/** Content read from an attachment file for inlining in the prompt. */
export interface AttachmentContent {
  originalName: string;
  mimeType: string;
  /** Text content for text files, null for images (handled via image content blocks). */
  text: string | null;
}

const IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const TEXT_INLINE_LIMIT = 50 * 1024; // 50KB

/**
 * Read attachment files from disk, returning text contents for inlining
 * and image contents for pi image content blocks.
 */
export async function readAttachmentContents(
  rootDir: string,
  taskId: string,
  attachments?: TaskAttachment[],
): Promise<{
  attachmentContents: AttachmentContent[];
  imageContents: ImageContent[];
}> {
  const attachmentContents: AttachmentContent[] = [];
  const imageContents: ImageContent[] = [];

  if (!attachments || attachments.length === 0) {
    return { attachmentContents, imageContents };
  }

  const { readFile } = await import("node:fs/promises");
  const { join } = await import("node:path");

  for (const att of attachments) {
    const filePath = join(
      rootDir,
      ".fusion",
      "tasks",
      taskId,
      "attachments",
      att.filename,
    );

    try {
      if (IMAGE_MIME_TYPES.has(att.mimeType)) {
        const data = await readFile(filePath);
        const detectedMimeType = detectImageMimeFromBytes(data);
        const imageMimeType = detectedMimeType ?? att.mimeType;
        if (detectedMimeType && detectedMimeType !== att.mimeType) {
          planLog.warn(`${taskId}: corrected image attachment media type for '${att.filename}' (${att.originalName}) from ${att.mimeType} to ${detectedMimeType}`);
        }
        imageContents.push({
          type: "image",
          data: data.toString("base64"),
          mimeType: imageMimeType,
        });
        attachmentContents.push({
          originalName: att.originalName,
          mimeType: att.mimeType,
          text: null,
        });
      } else {
        const data = await readFile(filePath, "utf-8");
        const text =
          data.length > TEXT_INLINE_LIMIT
            ? data.slice(0, TEXT_INLINE_LIMIT) + "\n... (truncated at 50KB)"
            : data;
        attachmentContents.push({
          originalName: att.originalName,
          mimeType: att.mimeType,
          text,
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      planLog.warn(`${taskId}: failed to read attachment '${att.filename}', skipping: ${msg}`);
      // Skip unreadable attachments
      continue;
    }
  }

  return { attachmentContents, imageContents };
}

/**
 * Compute a deterministic fingerprint from user comments on a task.
 * Returns a sorted, semicolon-joined string of comment IDs (user-authored only).
 * Used to detect whether user comments changed after spec approval.
 */
export function computeUserCommentFingerprint(
  comments?: import("@fusion/core").TaskComment[],
): string {
  if (!comments || comments.length === 0) return "";
  const userIds = comments
    .filter((c) => isOperatorCommentAuthor(c.author))
    .map((c) => c.id)
    .sort();
  return userIds.join(";");
}

export function buildSpecificationPrompt(
  task: TaskDetail,
  promptPath: string,
  settings?: Settings,
  attachmentContents?: AttachmentContent[],
  existingPrompt?: string,
  feedback?: string,
  planningContext?: {
    plan?: string;
    originalDescription?: string;
    planReviewFeedbackHistory?: string[];
    environmentCapabilities?: EnvironmentCapabilityProbe;
    /*
    FNXC:TaskFollowUp 2026-09-17-16:10:
    FN-513's rendered SOURCE-TASK block. Passed as its own field — never merged into `plan` or
    `originalDescription` — so the parent's plan can never be mistaken for this task's own
    specification input or for the operator's verbatim Original Description.
    */
    followUpParentContext?: string;
  },
  memoryAgent?: Agent | null,
): string {
  const hasFeedback = Boolean(feedback?.trim());
  const planDocument = planningContext?.plan?.trim();
  const descriptionIsPlan = Boolean(parsePlanningPlanMd(task.description ?? ""));
  const planInput = planDocument || (descriptionIsPlan ? task.description : undefined);
  const originalDescription = planningContext?.originalDescription?.trim()
    || (!descriptionIsPlan ? task.description : parsePlanningPlanMd(task.description ?? "")?.description || task.description);
  const isRevision = Boolean(existingPrompt && hasFeedback);
  const isFreshRespecification = Boolean(!existingPrompt && hasFeedback);

  let commandsSection = "";
  if (settings?.testCommand || settings?.buildCommand) {
    const lines = ["## Project Commands"];
    if (settings.testCommand)
      lines.push(`- **Test:** \`${settings.testCommand}\``);
    if (settings.buildCommand)
      lines.push(`- **Build:** \`${settings.buildCommand}\``);
    lines.push("Use these exact commands in testing/verification steps.");
    commandsSection = "\n\n" + lines.join("\n");
  }

  /*
  FNXC:PlanningBoundaryHonesty 2026-11-24-23:50 (RUFU-792):
  RUFU-790 discovered this boundary by hitting it — 14 refused `bash` calls, and the delivered spec still
  promised an unmeasured verification step. Declaring it ahead of `commandsSection` is what makes a refusal
  rare rather than merely shorter. It rides in the request, not in `execution/prompt-layers.ts` (RUFU-267
  byte-stable system prompt), and must also survive a workflow that overrides the default planner prompt.
  Emitted once per request; the text lives in `@fusion/core` beside Plan Review's reading of the same marker.
  */
  const planningWorkspaceBoundarySection = `\n\n${formatPlanningWorkspaceBoundarySection()}`;

  const environmentCapabilitiesSection = planningContext?.environmentCapabilities
    ? formatEnvironmentCapabilitiesSection(planningContext.environmentCapabilities)
    : "";

  const completionDocumentationMode = settings?.completionDocumentationMode ?? "off";
  let completionDocumentationSection = "";
  if (completionDocumentationMode !== "off") {
    const instruction = completionDocumentationMode === "changeset"
      ? "If the task changes published-package behavior, require a `.changeset/*.md` entry and call out the repository's changeset workflow."
      : "Require updating an existing changelog file as part of completion; do not invent a new changelog file when none exists.";
    completionDocumentationSection = `\n\n## Completion Documentation Preference\nProject setting \`completionDocumentationMode\` is set to \`${completionDocumentationMode}\`.

When writing PROMPT.md, add this as an explicit requirement under completion documentation/delivery expectations (not a side note):
- ${instruction}`;
  }

  // Build project memory section from settings.
  // When enabled, agents consult project memory for durable project learnings.
  // Backend-aware: instructions branch based on memoryBackendType (file, readonly, qmd)
  const memoryEnabled = settings?.memoryEnabled !== false;
  const memoryMode = resolveAgentMemoryInclusionMode({ agent: memoryAgent, globalSettings: settings }).mode;
  let memorySection = "";
  /*
  FNXC:MemoryPreSteering 2026-08-11-11:13:
  FN-8934 closes triage's mode gap: project-memory instructions must follow the
  same off/index/full policy as assigned-agent instructions, not always inject full memory.
  */
  if (memoryEnabled && memoryMode !== "off") {
    memorySection = "\n\n" + buildTriageMemoryInstructions("", settings, undefined, memoryMode);
  }

  /*
  FNXC:TaskOutputLanguage 2026-08-19-14:56:
  Triage snapshots one core-resolved target for fresh, revision, and re-specification prompts.
  Original Description and PROMPT.md grammar remain canonical while planner prose follows the mode.
  */
  const outputLanguage = resolveTaskOutputLanguage(settings, originalDescription ?? task.description);
  const taskDefinitionLanguageSection = `\n\n## Task Definition Language
${outputLanguage.instruction} This includes task title, Mission, Before → After bullets, review assessment, step prose, acceptance criteria, and recommendations.

Keep the verbatim \`## Original Description\` block and every \`##\`/\`###\` heading, machine marker, fenced and inline code, file path, \`fn_*\` tool name, and commit-message convention canonical and unchanged.`;

  let attachmentsSection = "";
  if (attachmentContents && attachmentContents.length > 0) {
    const parts = ["## Attachments", ""];
    for (const att of attachmentContents) {
      if (att.text === null) {
        // Image — will be passed via image content blocks
        parts.push(
          `- **${att.originalName}** (${att.mimeType}) — included as image below`,
        );
      } else {
        parts.push(
          `### ${att.originalName} (${att.mimeType})\n\n\`\`\`\n${att.text}\n\`\`\``,
        );
      }
    }
    attachmentsSection = "\n\n" + parts.join("\n");
  }

  // Include user comments as context for the triage agent
  /*
  FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
  The mandatory section is built from the CANONICAL selector, not an inline `task.comments` filter:
  the selector merges unified comments with steering comments, dedupes by id (steering rows are
  dual-written into both collections under one id, so they must render exactly once), and asks the
  shared strict operator predicate - so an operator comment written by ANY transport (CLI included)
  reaches the section that says "Address every comment", and agent/system rows stay out.
  The section's contract literals (heading, "Address every comment", "Missing comment coverage") and
  the `- **[${date}]** ${text}` bullet shape are kept byte-identical: pi.ts compactUserCommentsSectionBody
  parses the bullet shape, so the merger's blockquote renderer is deliberately NOT adopted here.
  The planner selection is UNCAPPED ({ limit: null }) - a card with more than the merger's default 20
  comments must not lose the oldest operator requirements.
  Bodies are collapsed to one line (\r, \n, and tab runs become single spaces, trimmed) so a CRLF or
  multi-line comment cannot inject raw lines into the section or confuse the compaction split.
  */
  let userCommentsSection = "";
  const userComments = selectUserCommentsForAgentContext(task, { limit: null });
  if (userComments.length > 0) {
    const parts = [
      "## User Comments",
      "",
      "The following user comments have been posted on this task. **Address every comment** in the specification — each comment represents explicit user feedback or requirements that must be reflected in the PROMPT.md.",
      "",
    ];
    for (const comment of userComments) {
      const date = comment.updatedAt || comment.createdAt;
      const body = comment.text.replace(/[\r\n\t]+/g, " ").trim();
      parts.push(
        `- **[${date}]** ${body}`,
      );
    }
    parts.push(
      "",
      "Ensure the specification addresses all of the above comments. Missing comment coverage is a spec quality failure.",
    );
    userCommentsSection = "\n\n" + parts.join("\n");
  }

  let revisionSection = "";
  if (isRevision) {
    // FNXC:PlanningPromptConvergence 2026-08-04-06:35 (FN-8768): Prior review
    // decisions are first-class revision input. Rendering them separately from
    // the latest feedback prevents resolved requirements from disappearing;
    // the full-spec completeness rerun below catches blockers beyond the delta.
    const cumulativeReviewLedger = (planningContext?.planReviewFeedbackHistory ?? [])
      .map((entry) => entry.trim())
      .filter(Boolean)
      .map((entry, index) => `### PR${index + 1}\n${entry}`)
      .join("\n\n");
    /*
    FNXC:PlanReviewReplan 2026-07-15-11:15:
    Plan Review REVISE and user re-spec feedback share this path. Label feedback generically
    (not "User Feedback" only) and force surgical edits: wholesale rewrites from title alone
    were the non-convergence failure mode (new plan → new reviewer findings → another REVISE).
    RETHINK-class feedback may still require structural change; REVISE must fix listed issues
    without inventing new scope.
    */
    revisionSection = `

## Revision Instructions
You are revising an existing task specification based on Plan Review or user feedback.

**Converge — do not rewrite from scratch.**
- Keep the same overall PROMPT.md structure (headings, sections, format) unless the feedback explicitly requires a fundamental rethink (RETHINK).
- Apply **surgical** edits that fully resolve every blocking issue in the revision feedback below.
- Preserve wording, steps, file scope, and acceptance criteria the feedback does not criticize.
- Do not expand scope, invent new deliverables, or churn File Scope to "improve" an otherwise approved plan.
- Treat every item in the cumulative ledger as a durable review decision unless a later entry explicitly supersedes it. Preserve resolved items, address every unresolved item, and do not regress an earlier correction while fixing the latest feedback.
- Header metadata is store-owned: keep \`**Created:**\` exactly as the Task block states it and never inherit the previous document's value (FNXC:SpecCreatedHeader, RUFU-910).
- After editing, rerun the full Mandatory Planning Completeness Procedure against the entire revised specification — not only the latest feedback — so a subsequent Plan Review can evaluate all remaining blockers in one pass.

## Existing Specification
\`\`\`markdown
${existingPrompt}
\`\`\`

## Revision Feedback
${feedback}

${cumulativeReviewLedger ? `## Cumulative Revision Decision Ledger\n${cumulativeReviewLedger}\n` : ""}

Revise the specification above to address this feedback. Persist the complete revised PROMPT.md with \`fn_task_prompt_write\`.`;
  } else if (isFreshRespecification) {
    revisionSection = `

## Re-specification Instructions
You are creating a fresh replacement specification based on Plan Review or user feedback (no usable prior PROMPT.md draft is available).

**Important:** Treat the current task title and description as required primary inputs, inspect the codebase, and write a complete new specification that addresses the feedback below. Do not invent requirements beyond the feedback and task description.

## Revision Feedback
${feedback}

Persist the complete fresh PROMPT.md with \`fn_task_prompt_write\`.`;
  }

  /*
  FNXC:SpecCreatedHeader 2026-12-10-23:07 (RUFU-910):
  The planner is never handed the card's creation date, which is why it invented one: the measured
  board census found 279 of 788 planned PROMPT.md headers disagreeing with their own task.json
  `createdAt` (158 future-dated, max +22 days), with the same wrong constant reappearing on cards
  created days apart. The truthful per-card value now rides in the user turn's `## Task` block —
  a per-card value, never the serialized system prompt (RUFU-267 byte-stability) — and the three
  triage templates instruct the planner to copy it verbatim instead of authoring a date.
  */
  const createdHeaderDate = utcDateOfStoreStamp(task.createdAt);

  const subtaskSection = "\n\n## One-task planning\nKeep this task intact regardless of complexity. Write a complete, detailed plan with focused implementation steps, realistic scope, risks, and quality gates; do not create tasks to decompose or replace it.";

  /*
  FNXC:OriginalDescriptionInPrompt 2026-07-14-23:35:
  Planning instructions require a top-of-PROMPT `## Original Description` with the
  operator description verbatim. Deterministic finalize injection enforces the same
  contract if the planner omits or rewrites it.
  */
  return `${isRevision ? "Revise" : isFreshRespecification ? "Re-specify" : "Specify"} this task and persist the result with \`fn_task_prompt_write\`.

The authoritative artifact will be stored at \`${promptPath}\`. Do not use the generic filesystem write tool for PROMPT.md; only \`fn_task_prompt_write\` durably synchronizes the task store and artifact.

## Task
- **ID:** ${task.id}
- **Title:** ${resolveSpecificationPromptTitle(task)}
- **Created (store, UTC date, copy verbatim):** ${createdHeaderDate ?? "(unknown — do not invent a Created date; the store will stamp it)"}
- **Description (current user context):** ${task.description}
${planInput ? `\n## Planning Mode plan.md\n\nTreat this validated lean plan as the primary specification input. Expand it into the full executor-ready PROMPT.md; plan.md is not PROMPT.md.\n\n\`\`\`markdown\n${planInput}\n\`\`\`\n` : ""}
## Original Request
\`\`\`text
${originalDescription}
\`\`\`
${task.dependencies.length > 0 ? `- **Dependencies:** ${task.dependencies.join(", ")}` : ""}${planningContext?.followUpParentContext ? `\n\n${planningContext.followUpParentContext}\n` : ""}${revisionSection}${subtaskSection}

## Instructions
${isRevision ? "1. Read the existing specification and revision feedback carefully\n2. Apply surgical PROMPT.md edits that fully resolve every blocking feedback item — do not rewrite from title/description alone\n3. Keep structure stable unless feedback requires rethink; preserve uncriticized content\n4. Keep `## Original Description` at the top (after title/metadata) with the operator description **verbatim**\n5. Ensure the revised specification is still detailed enough for an AI agent to execute" : isFreshRespecification ? "1. Read the project structure to understand context (package.json, source files, etc.)\n2. Treat the current task title and description as mandatory primary inputs for a new spec\n3. Produce a fresh complete PROMPT.md specification following the format in your system prompt\n4. Include `## Original Description` near the top with the exact Original Request text above (verbatim, never plan.md)\n5. Address the revision feedback without inventing extra scope\n6. Name actual files, functions, and patterns from the codebase — be specific" : "1. Read the project structure to understand context (package.json, source files, etc.)\n2. Produce a complete PROMPT.md specification following the format in your system prompt\n3. Include `## Original Description` immediately after title/`Created`/`Size` with the exact Original Request text above (verbatim — do not paraphrase; never use plan.md)\n4. The specification must be detailed enough for an autonomous AI agent to implement without asking questions\n5. Name actual files, functions, and patterns from the codebase — be specific"}

Call \`fn_task_prompt_write\` after the complete final specification is ready. If it returns an error, correct the problem and retry; do not finish planning until the tool confirms the authoritative PROMPT.md read-back. Do not use the generic filesystem write tool for PROMPT.md.${planningWorkspaceBoundarySection}${commandsSection}${environmentCapabilitiesSection ? `\n\n${environmentCapabilitiesSection}` : ""}${completionDocumentationSection}${memorySection}${taskDefinitionLanguageSection}${attachmentsSection}${userCommentsSection}`;
}
