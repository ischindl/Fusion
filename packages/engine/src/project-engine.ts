/* eslint-disable @typescript-eslint/no-explicit-any */
import type {
  WorkflowIr,
  TaskStore,
  Task,
  CentralCore,
  Settings,
  MergeResult,
  AutostashOrphanRecord,
  AutomationStore as AutomationStoreType,
  ScheduledTask,
  AutomationRunResult,
  ResearchModelSettings,
  ResearchSynthesisRequest,
  ResearchSynthesisResult,
  PlannerOverseerRuntimeSnapshot,
  PlannerInterventionSourceLink,
  PlannerOversightStage,
  TaskListReadField,
  AgentLogLane,
} from "@fusion/core";
import {
  agentLogRowCreditsTaskLane,
  deriveRequiredPreMergeStepIds,
  computeWorkflowIrPin,
  resolveProjectColumnsForRoles,
  REVIEW_ROLES,
  WEDGE_RENOTIFY_COOLDOWN_MS,
  resolveWorkflowIrForTask,
  resolveWorkflowIrForTaskWithProvenance,
  /*
  FNXC:WorkflowResolutionReadAmplification 2026-11-29-21:25 (RUFU-588):
  The batch-resolution entry point and the shared bounded fan-out, used by the merge-admission snapshot, the
  auto-merge sweep, and the planner-overseer poll in this file.
  */
  createWorkflowResolutionPass,
  prefetchWorkflowSelections,
  mapWithConcurrency,
  type WorkflowSelectionCache,
  type WorkflowResolutionPass,
  resolveColumnFlags,
  type TraitFlags,
  allowsAutoMergeProcessing,
  resolveEffectiveAutoMerge,
  clearMergeWindowPhasePatch,
  isOpenWorkflowReviewFinding,
  hasSharedBranchMemberAutoMergeHold,
  compareTasksByQueueOrder,
  emitOverseerConfirmation,
  emitOverseerEscalation,
  emitOverseerObservation,
  emitOverseerRecoveryAttempt,
  emitOverseerRetry,
  emitOverseerSteering,
  getPostMergeFinalizeBlocker,
  planConfirmedMergeChecklistReconciliation,
  PreMergeStepsNotRunError,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  isStaleContentApprovalBlocker,
  namesVerdictLessFailedGate,
  classifyMergeSweepAdmission,
  classifyWorkflowNodeMergeRegion,
  isActiveMergeStatus,
  resolveRequiredPreMergeStepIds,
  ACTIVE_WORKFLOW_WORK_ITEM_STATES,
  type MergeRegionPosition,
  type MergeSweepAdmission,
  isLiveSharedBranchGroupMemberIntegration,
  isSharedBranchGroupMemberIntegration,
  isWorkspaceTask,
  normalizeMergerMode,
  resolveEffectivePlannerOversightLevel,
  resolveEffectiveSettings,
  resolveMaxAutoMergeRetries,
  resolveTaskLifecycleColumns,
  resolveTaskSessionAdvisorEnabled,
  sortTasksByQueueOrder,
  resolveWipTargetForTask,
  clearMergeConfirmedTransientStatus,
  classifyGhError,
  createRecallCaptureWriter,
  resolveEngineIncarnationId,
  resolveEngineNodeId,
  type WorkspaceLeaseHandle,
  type PreMergeAdmissionDecision,
  getTaskMergeBlocker,
  isUncommittedWorkHold,
  evaluatePreMergeAdmissionDecision,
  resolvePreMergeGateForTask,
  buildManualRetryResetPatch,
  isWorkflowDriftParkError,
  resolveWorkflowDriftGraph,
  workflowDriftRetryPinClear,
  getRequiredPostMergeEvidenceDecision,
  getRequiredPostMergeEvidenceBlocker,
  collectLaneReferencedProviderIds,
  isProviderLaneReferenced,
  resolveTaskMergeTarget,
  /* FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635): the auto-heal predicate's verification signal —
     the kind type plus the three marker literals the projection derives it from, so the retained
     single-row helper and the projected reader share ONE vocabulary. */
  type VerificationBufferFailureKind,
  VERIFICATION_TEST_EXIT0_MARKER,
  VERIFICATION_BUILD_EXIT0_MARKER,
  VERIFICATION_BUFFER_OVERFLOW_MARKER,
  readTaskLogMarkerSignals,
  taskLogProjectId,
} from "@fusion/core";
import type { WorkflowGateReadFailure } from "@fusion/core";
import { assemblePlannerOverseerRuntimeSnapshot } from "./overseer/planner-overseer-runtime-snapshot.js";
import { activeSessionRegistry, executingTaskLock } from "./agents/active-session-registry.js";
import { isTaskExecutionLive } from "./merge/merge-execution-exclusion.js";
import { isMergeActiveStatus } from "./merge/merge-active-status.js";
/*
FNXC:MergeWindowPhase 2026-12-09-10:20 (RUFU-1392):
The scheduler's two merge-window arms — the integration-land contention wait and the retry-cap
cooldown hold — author their episodes through the SAME module the merge lane uses, so one spelling
of the write, one refresh floor, and one read guard serve every producer.
*/
import { authorMergeWindowPhase } from "./merge/merge-window-phase.js";
import { captureMergeContentDescriptor } from "./merge/merge-content-capture.js";
import { resolveIntegrationBranch } from "./merge/integration-branch.js";
/*
FNXC:MergeLandedRefVerdict 2026-11-28-05:10 (RUFU-1112): the one verdict for "this merge-lane failure
arrived after the delivery had already superseded the ref it names", shared by the pump's writer and
`fn task stale-verdict-census` so the two can never disagree about which rows are the false verdict.
*/
import { readLandedRefVanishedVerdict } from "./merge/landed-ref-vanished-verdict.js";
import { resolveProjectNamespace } from "./merge/commit-trailer-evidence.js";
import {
  MERGE_BODY_SENTINEL_ID,
  resolveMergeDrainBudgetMs,
  waitForMergeSettle,
} from "./merge/merge-drain-wait.js";
import { shouldEmitUnrunPreMergeGateNotice } from "./merge/finalization-refusal-notice.js";
import { recoverConfirmedMergePush } from "./merge/recover-confirmed-merge-push.js";
import { resumeMissingPostMergeGate, isPostMergeGateRecoveryDue, isTerminalPostMergeReseedRefusal } from "./merge/post-merge-gate-reseed.js";
import { resolvePostMergeEvidenceContract } from "./merge/post-merge-evidence-contract.js";
/*
FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450): resolved once per merge-pump pass beside the
evidence contract and threaded into the decision, the re-seed, and the blocker below.
*/
import { resolvePostMergeProducerSurface } from "./merge/post-merge-producer-surface.js";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { InProcessRuntime } from "./runtimes/in-process-runtime.js";
import { isProjectRuntimeEnabled, RuntimeLaneGate } from "./runtime-lane-gate.js";
import { createStoreSpecDriftRepository, SpecDriftReconciler } from "./spec-drift-reconciler.js";
import { publishPersistedMissionFeatureAlignment } from "./missions/mission-feature-sync.js";
import type { ProjectRuntimeConfig, RuntimeStopOptions } from "./project/project-runtime.js";
import { PrMonitor } from "./merge/pr-monitor.js";
import { PlannerOverseerMonitor, resolveExecutorStuckAfterMs } from "./overseer/planner-overseer.js";
import { PlannerRecoveryController, type PlannerRecoveryHandlers } from "./overseer/planner-recovery-controller.js";
import { TaskStorePlannerSteeringLedger } from "./overseer/planner-steering-ledger.js";
import { evaluateOverseerHumanControl } from "./overseer/overseer-human-control-policy.js";
import {
  OverseerAdvisorService,
  createParsingOverseerAgent,
} from "./overseer/overseer-advisor-service.js";
import { extractAdvisorAssistantText } from "./overseer/overseer-advise-tool.js";
import { createResolvedAgentSession } from "./agents/agent-session-helpers.js";
import type { PrNodeGithubOps } from "./merge/pr-nodes.js";
/* FNXC:PlannerOversight 2026-10-05-08:52 (merge origin/main): upstream deleted this import with its own containment call site, but this fork's FN-429 refusal handling still calls the helper at the stranded-recovery seam. Re-added deliberately; see the FN-9359 ∪ FN-429 union below. */
/* FNXC:PlannerRecoveryResume 2026-11-18-01:40 (RUFU-563): a later sync from the same upstream met the paired deletion of upstream's pin-seed block and REFUSED it at the seam — read `FNXC:PlannerRecoveryResume` in `retryStep` before re-applying either half of that upstream change. This import is containment, not sync debris. */
import { moveTaskToContainedBackwardTarget } from "./execution/lifecycle-move.js";
/*
FNXC:ExecutionReArm 2026-10-07-15:22 (RUFU-308 Step 3):
One re-entry authority, two callers: the graph-failure router (Step 1) and this stranded fallback share
`attemptExecutionRearm`, so a card that was already stranded before any graph run existed to report its
failed node can no longer be resumed by a different, weaker rule.
*/
import { attemptExecutionRearm, resolveStrandedStepExecuteNode } from "./executor/execution-rearm.js";
import { PrReconciler, type PrReconcileFetchResult, type PrReconcileGithubOps } from "./merge/pr-reconcile.js";
import { PrCommentHandler } from "./merge/pr-comment-handler.js";
import { NtfyNotifier } from "./util/notifier.js";
import { NotificationService, OAuthAlertStateStore, OAuthExpiryMonitor, OAuthRefreshScheduler, OAuthValidityLogger } from "./notification/index.js";
import type { NotificationChatStore } from "./notification/notification-service.js";
import { GridlockDetector } from "./healing/gridlock-detector.js";
import { createFusionAuthStorage, getFusionOAuthAlertStatePath } from "./auth/auth-storage.js";
import { CronRunner, createAiPromptExecutor } from "./scheduling/cron-runner.js";
import type { RoutineRunner } from "./scheduling/routine-runner.js";
import { sweepStaleAutostashes, VerificationError } from "./merger.js";
import {
  runAiMerge,
  AiMergeBlockedError,
  AiMergeIntegrationTipAdvanceExhaustedError,
  landWorkspaceTask,
  WorkspaceFinalizeBlockedError,
  WorkspaceReviewRequiredError,
  WorkspaceMergeDispatchSupersededError,
  WorkspaceMergeTechnicalError,
  WorkspacePartialLandError,
  WorkspaceRepoLandBusyError,
} from "./merge/merger-ai.js";
import { promoteBranchGroup, type BranchGroupPromotionResult, type CreateGroupPrFn, type SyncGroupPrFn } from "./merge/group-merge-coordinator.js";
import { rerouteWorkspaceReviewToCodeReview } from "./merge/workspace-review-reroute.js";
import { rerouteSingularStaleContentToReview } from "./merge/stale-content-review-reroute.js";
import {
  rerouteFailedNoVerdictPreMergeGateToReview,
  rerouteUnrunPreMergeGateToReview,
  stampGateReseedAnnouncedPass,
} from "./merge/pre-merge-gate-reseed.js";
/*
FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
The shared refusal sentence, so the ProjectEngine fence and the self-healing sweep cannot grow two
spellings of the same narrated refusal.
*/
import { strandedBudgetExhaustedHistoryLine } from "./scheduling/review-continuation-stranding.js";
import { surfaceUnrunGateDeferral } from "./merge/unrun-gate-deferral-escalation.js";
/*
FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452):
the merge lane's slave-scope deferral vocabulary. The drain arm below recognizes the typed error and
DEFERS it (no status, no error, no mergeRetries — the RUFU-276 arm's contract verbatim); the merge
sweep early-returns on the predicate so a slave never enqueues a merge it will only defer.
*/
import { MergeDeferredToOwnerNodeError } from "./merge/merge-node-deferral.js";
import { canMergeLocallyOnThisNode } from "./node-task-scope.js";
import { WorkspaceEnvironmentError } from "./merge/workspace-integration-target.js";
import {
  formatAdmissionCapacityQueuedReason,
  projectAdmissionCoordinator,
  resolveAgentCapacityLimit,
  type CapacityEmptinessProof,
} from "./concurrency/concurrency.js";
import { openCapacityAdmissionPass } from "./concurrency/capacity-admission-snapshot.js";
import { canStartNextMergeBody } from "./merge/merge-reclaim-policy.js";
import { clearOwnedMergeStamp } from "./merge/clear-orphaned-merge-stamp.js";
import {
  registerProjectVerificationLimit,
  unregisterProjectVerificationLimit,
} from "./concurrency/verification-concurrency.js";
/*
FNXC:VerificationResourceBound 2026-09-10-12:13:
The CPU/IO/memory envelope for verification children is the resource twin of the count cap, so
it registers/unregisters at the SAME lifecycle points (engine start, settings update, engine stop)
and shares the same cross-project min-composition registry — both shared limits cannot drift.
*/
import {
  getHostCoreCount,
  registerProjectVerificationResourceProfile,
  unregisterProjectVerificationResourceProfile,
  verificationResourceProfileFromMergedSettings,
  type VerificationResourceBoundConfig,
} from "./execution/verification-resource-bound.js";
import { runtimeLog } from "./logger.js";
/*
FNXC:MergeSingleFlight 2026-11-21-18:20 (RUFU-1148 Step 3):
The busy class the durable integration-landing claim throws, recognised HERE by class. A busy class the
merge pump does not name becomes an ordinary merge failure, which is the exact defect this card removes:
the losing card burned a `mergeRetries` unit on another card's queue depth.
*/
import { IntegrationLandClaimBusyError } from "./merge/integration-land-claim.js";
/*
FNXC:MergeWaitRefusal 2026-11-27-11:52: the enqueue-decline sentence is exported from the wait-class leaf
because the retry router has to recognize it as a WAIT (see `classifyMergeWaitRefusal`).
*/
import { MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX } from "./merge/merge-wait-refusal.js";

/*
FNXC:MergeSingleFlight 2026-11-21-18:20 (RUFU-1148 Step 3):
Contention predicate for the integration-landing claim. `instanceof` first, then a duck-type on `name`
plus the holder id, because a bundled-module boundary can lose `instanceof` identity and an
unrecognised busy class is how a wait silently becomes a failure. Same reasoning as the
`WorkspaceMergeDispatchBusyError` handling below.
*/
function isIntegrationLandContention(error: unknown): boolean {
  return error instanceof IntegrationLandClaimBusyError
    || (typeof error === "object" && error !== null
      && (error as { name?: unknown }).name === "IntegrationLandClaimBusyError"
      && typeof (error as { holderTaskId?: unknown }).holderTaskId === "string");
}
import { emitBoundedRunAudit, type RunAuditSinkHost } from "./util/emit-bounded-run-audit.js";

class WorkspaceMergeDispatchBusyError extends Error {
  readonly retryable = true;

  constructor(
    readonly holderTaskId: string,
    readonly requestingTaskId: string,
  ) {
    super(`workspace merge dispatch is in progress for task ${holderTaskId}`);
    this.name = "WorkspaceMergeDispatchBusyError";
  }
}
import type { HeartbeatTriggerScheduler } from "./agent-heartbeat.js";
import { ResearchOrchestrator } from "./research/research-orchestrator.js";
import { ResearchRunDispatcher } from "./research/research-dispatcher.js";
import { ResearchStepRunner } from "./research/research-step-runner.js";
import { ResearchProviderRegistry } from "./research/provider-registry.js";
import { createRunAuditor, generateSyntheticRunId } from "./util/run-audit.js";
import { finalizeProvenAutoMergeTask, notifyUnreachablePostMergeGate, unreachablePostMergeGateReason } from "./merge/auto-merge-finalization.js";
import { noteFinalizationPass } from "./merge/finalization-refusal-notice.js";
import { diagnosticSignature, logDiagnosticOnce } from "./util/durable-diagnostic-log.js";
import { createSingleFlightGuard, type GuardHandle } from "./util/single-flight-guard.js";
import { runGuardedPass } from "./util/pump-deadline.js";
import { isTransientError } from "./errors/transient-error-detector.js";
import { classifyTransientMergeError, MAX_AUTO_MERGE_TRANSIENT_RETRIES } from "./errors/transient-merge-error-classifier.js";
import { TunnelProcessManager } from "./remote-access/tunnel-process-manager.js";
import {
  getRemoteTunnelService,
  preserveRemoteTunnelForSupervisedRestart,
  remoteTunnelScopeKey,
  shutdownRemoteTunnelService,
  type RemoteTunnelService,
} from "./remote-access/remote-tunnel-service.js";
import {
  deliverPostgresMigrationCompleteNoticeIfNeeded,
  deliverPostgresMigrationNoticeIfNeeded,
} from "./project/postgres-migration-notice.js";
import type {
  ExternalTunnelInfo,
  TunnelRestoreDiagnostics,
  TunnelStatusSnapshot,
} from "./remote-access/types.js";

/**
 * FNXC:RunAudit 2026-08-20-05:22:
 * FN-9175 keeps shadow-dequeue telemetry synchronous and isolated from queue ownership. Exporting
 * this production helper lets its no-throw contract be exercised without fabricating a class host.
 */
export function emitMergeRequestShadowDequeueParityAudit(
  store: RunAuditSinkHost,
  legacyTaskId: string,
  shadowTaskId: string | null,
): void {
  const agree = shadowTaskId === legacyTaskId;
  void emitBoundedRunAudit(store, {
    taskId: legacyTaskId,
    agentId: "merger",
    runId: generateSyntheticRunId("merger-shadow-dequeue", legacyTaskId),
    domain: "database",
    mutationType: "merge:request-dequeued-shadow",
    target: legacyTaskId,
    metadata: { legacyTaskId, shadowTaskId, agree },
  }, { log: runtimeLog });
}

/**
 * Callback for processing pull-request merge strategy.
 * Injected from the CLI layer since it depends on GitHubClient.
 */
export type ProcessPullRequestMergeFn = (
  store: TaskStore,
  cwd: string,
  taskId: string,
  /** Propagates merge-queue cancellation into refresh git mutations. */
  signal?: AbortSignal,
) => Promise<"merged" | "waiting" | "skipped">;

const execFileAsync = promisify(execFile);

/**
 * Delay between a task moving to in-review and auto-merge being enqueued.
 * Gives the executor's finally block time to complete session disposal,
 * child-agent termination, and any in-flight reviewer teardown so the merger
 * doesn't start emitting logs while the executor is still cleaning up. See
 * FN-2910 for the observed overlap symptom.
 */
const MERGE_HANDOFF_GRACE_MS = 300;

/*
FNXC:BoundedFanout 2026-11-29-21:25 (RUFU-588):
How many merge-sweep candidates may be classified at once. The classification itself is dominated by reads,
and the resolution those reads take is now batched, so this bound is not about protecting the database — it
is about the JS side: every concurrently-classified candidate is a live frame holding that card, and the auto-
merge sweep runs over the whole review lane. Eight is the number the neighbouring sweeps in this file already
use, so the sweep's footprint does not become a second, larger opinion about the same question.
*/
const MERGE_SWEEP_CLASSIFICATION_CONCURRENCY = 8;

/* FNXC:MergeAuthority 2026-08-23-20:05: sweep-wide batched reads for merge-sweep admission. */
interface MergeSweepBatch {
  continuations?: Map<string, Array<{ taskId: string; nodeId: string; state: string }>>;
  mergeRequests?: Map<string, { state: string }>;
  /** False when the batched continuation read failed — treated as unreadable, never as empty. */
  continuationsReadable: boolean;
}

/** A merge request the graph is actively driving; either state proves an interrupted attempt. */
function isActiveMergeRequestState(state: string | undefined): boolean {
  return state === "running" || state === "retrying";
}

const PR_MERGE_RETRY_BACKOFF_BASE_MS = 5_000;

/**
 * Derive the PR retry not-before instant from the atomic task update timestamp.
 * `customFields` is user/workflow-owned and validates unknown keys, so it cannot
 * safely carry engine lifecycle metadata.
 */
function getPrMergeRetryNotBefore(task: { mergeRetries?: number | null; updatedAt?: string | null }): number | null {
  const retries = task.mergeRetries ?? 0;
  const updatedAt = task.updatedAt ? Date.parse(task.updatedAt) : NaN;
  if (!Number.isInteger(retries) || retries <= 0 || !Number.isFinite(updatedAt)) return null;
  const delayMs = PR_MERGE_RETRY_BACKOFF_BASE_MS * Math.pow(2, retries - 1);
  const notBefore = updatedAt + delayMs;
  return Number.isFinite(notBefore) ? notBefore : null;
}

/**
 * FNXC:PullRequestMerge 2026-08-09-05:07:
 * GitHub's structured network, timeout, and rate-limit outcomes are transport
 * failures even when their human-readable message has no legacy transient token.
 * They must use the fenced transient budget, not the PR retry budget.
 */
function isStructuredTransientGhOutcome(code: unknown): boolean {
  return code === "network" || code === "timeout" || code === "rate-limited";
}

/*
FNXC:MergerUnification 2026-06-21-19:05:
Master-plan U0 made `runAiMerge` the SOLE merge path; `merger.mode` is now inert
(the type/field are retained as published surface — see types.ts MergerMode). When a
project still resolves `merger.mode === "deterministic"` we WARN (never error) once
per project per process and proceed via `runAiMerge` anyway. The warning is keyed by
project root so EACH project with the stale setting warns once — a single module-level
boolean would suppress the warning for all other projects after the first emission.
*/
const deterministicMergerModeDeprecationWarnedProjects = new Set<string>();

/*
FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452): once-per-project ledger for the merge-sweep
slave-hold log line, so a held lane announces itself once per process instead of every ~15s poll.
*/
const mergeSlaveSweepHeldProjectsLogged = new Set<string>();

/**
 * Test-only: clears the per-project deprecation-warning ledger so a test can assert
 * the warning fires exactly once per project per process. Not used by production code.
 */
export function __resetDeterministicMergerModeDeprecationWarned(): void {
  deterministicMergerModeDeprecationWarnedProjects.clear();
}

function formatErrorDetails(error: unknown): { message: string; detail: string } {
  if (error instanceof Error) {
    return {
      message: error.message || error.name,
      detail: error.stack ?? `${error.name}: ${error.message}`,
    };
  }
  const detail = String(error);
  return { message: detail, detail };
}

/*
FNXC:Workspace 2026-06-22-05:10 (Phase C review B6 — unify partial-land retry seam):
The workspace PARTIAL-land retry decision (some sub-repos landed, one failed) is the SAME
arithmetic as the conflict-retry decision MINUS the `autoResolveConflicts` gate (a partial
land is retryable regardless of conflict-resolution settings, because the landed repos'
`landedSha` is persisted and a re-run skips them — U2 idempotency). To keep the
`resolveMaxAutoMergeRetries(settings)` arithmetic in ONE place we collapse the former
`shouldRetryWorkspacePartialLand` into this function via `skipAutoResolveCheck`. When set,
the `autoResolveConflicts` gate is bypassed; otherwise behavior is byte-identical to before.
`currentRetries + 1 < MAX` keeps the LAST attempt's failure parking in the same tick rather
than scheduling an Nth timer that a restart could strand.
*/
export function shouldRetryAutoMergeConflict(
  currentRetries: number,
  settings: { autoResolveConflicts?: boolean; maxAutoMergeRetries?: unknown } | null | undefined,
  opts?: { skipAutoResolveCheck?: boolean },
): { shouldRetry: boolean; maxAutoMergeRetries: number; nextRetryCount: number } {
  const maxAutoMergeRetries = resolveMaxAutoMergeRetries(settings);
  const autoResolveOk = opts?.skipAutoResolveCheck === true || settings?.autoResolveConflicts !== false;
  return {
    shouldRetry: autoResolveOk && currentRetries + 1 < maxAutoMergeRetries,
    maxAutoMergeRetries,
    nextRetryCount: currentRetries + 1,
  };
}

/**
 * FN-5627: Defense-in-depth gate for the auto-merge "merge already confirmed"
 * fast-path. Verifies the task's recorded `mergeDetails.commitSha` is actually
 * reachable from the integration branch tip before promoting in-review → done.
 *
 * Returns:
 *  - { reachable: true } when commitSha is an ancestor of integrationBranch.
 *  - { reachable: false, reason } when it is NOT reachable (the merger poisoned
 *    the row with mergeConfirmed=true before ref-advance succeeded, OR a self-
 *    healing path set the flag prematurely). Caller must refuse the fast-path.
 *  - { reachable: true, skipped: "no-commit-sha" } when commitSha is unset —
 *    legacy/no-op finalize paths and verified-no-op merges legitimately have
 *    no commitSha; the fast-path must remain functional for those.
 */
async function verifyMergeConfirmedReachability(args: {
  commitSha: string | undefined;
  integrationBranch: string | undefined;
  cwd: string;
}): Promise<
  | { reachable: true; skipped?: "no-commit-sha" | "no-integration-branch" }
  | { reachable: false; reason: "not-ancestor" | "commit-missing" | "git-error"; diagnostic: string }
> {
  const { commitSha, integrationBranch, cwd } = args;
  // No commit sha = legitimate no-op/verified-short-circuit/early-recovery case.
  if (!commitSha || !commitSha.trim()) {
    return { reachable: true, skipped: "no-commit-sha" };
  }
  // No integration branch resolvable = degrade safely (caller continues fast-path);
  // this keeps the gate from breaking ancient tasks missing mergeTargetBranch.
  if (!integrationBranch || !integrationBranch.trim()) {
    return { reachable: true, skipped: "no-integration-branch" };
  }
  // Verify the commit exists locally before testing ancestry — git
  // merge-base --is-ancestor returns exit 128 for missing commits, which we
  // want to surface as "commit-missing" rather than "not-ancestor".
  try {
    await execFileAsync("git", ["cat-file", "-e", `${commitSha}^{commit}`], {
      cwd,
      timeout: 10_000,
    });
  } catch (error: unknown) {
    const diagnostic = error instanceof Error ? error.message : String(error);
    return { reachable: false, reason: "commit-missing", diagnostic };
  }
  try {
    await execFileAsync(
      "git",
      ["merge-base", "--is-ancestor", commitSha, `refs/heads/${integrationBranch}`],
      { cwd, timeout: 10_000 },
    );
    return { reachable: true };
  } catch (error: unknown) {
    // Exit code 1 = not an ancestor. Other non-zero = git error.
    const err = error as { code?: number; message?: string };
    const code = typeof err.code === "number" ? err.code : undefined;
    const diagnostic = err.message ?? String(error);
    if (code === 1) {
      return { reachable: false, reason: "not-ancestor", diagnostic };
    }
    return { reachable: false, reason: "git-error", diagnostic };
  }
}

export interface AutomationSubsystemHealth {
  status: "not-initialized" | "initializing" | "ready" | "degraded";
  message: string;
  updatedAt: string;
}

export interface ProjectEngineOptions {
  /** Project identifier for notification deep links */
  projectId?: string;
  /** Base URL for ntfy.sh notifications */
  ntfyBaseUrl?: string;
  /**
   * FNXC:StorageMigrationNotice 2026-07-12-00:00:
   * The CLI layer injects the resolved published @runfusion/fusion version so startup-only operator notices can be gated to release lines without importing dashboard/CLI code into the engine. When absent or unresolved, the Postgres-migration inbox notice is skipped safely.
   */
  cliPackageVersion?: string;
  /**
   * An already-initialized TaskStore to use instead of creating a new one.
   * When provided, InProcessRuntime will skip TaskStore construction and init().
   * Useful when the caller (e.g. dashboard.ts) owns and watches the store.
   */
  externalTaskStore?: TaskStore;
  /**
   * Returns the merge strategy for the current settings.
   * If not provided, defaults to "direct".
   */
  getMergeStrategy?: (settings: Settings) => "direct" | "pull-request";
  /**
   * Processes a pull-request merge flow. Required when merge strategy
   * can be "pull-request". Injected from CLI layer.
   */
  processPullRequestMerge?: ProcessPullRequestMergeFn;
  /**
   * Creates (or reuses) the single managed GitHub PR for a branch group during
   * promotion (KTD7). Injected from the CLI layer because it depends on the
   * dashboard `GitHubClient`; the engine must not statically import it. Mirrors
   * the `processPullRequestMerge` seam. When absent, PR-mode promotion flips
   * `prState` to "open" without creating a real PR (legacy behaviour).
   */
  createGroupPr?: CreateGroupPrFn;
  /**
   * Pushes an updated body onto the single managed group PR as members land
   * (KTD7, U6). Injected from the CLI layer alongside `createGroupPr`; closes
   * over the dashboard `GitHubClient`. When absent, member landings do not sync
   * the PR body.
   */
  syncGroupPr?: SyncGroupPrFn;
  /**
   * PR-entity node GitHub ops (U3): the injected `createPr`/`mergePr`/`respond`
   * callbacks (+ source resolver + audit) that back the `pr-create`/`pr-respond`/
   * `pr-merge` workflow nodes. Injected from the CLI layer because they close
   * over the dashboard `GitHubClient`; the engine must not statically import it
   * (FN-3049). Mirrors `createGroupPr`/`syncGroupPr`. When absent, the pr-* node
   * kinds fail closed (value:"pr-nodes-unwired").
   */
  prNodeGithubOps?: PrNodeGithubOps;
  /**
   * Factory evaluated by the runtime after it owns its project TaskStore.
   * Use this for callbacks that need project-scoped settings.
   */
  createPrNodeGithubOps?: (store: TaskStore) => PrNodeGithubOps;
  /** Builds project-scoped, read-only Mission validation evidence without importing host clients into engine. */
  createMissionValidationEvidenceProvider?: (store: TaskStore) => import("./missions/mission-validation-evidence.js").MissionValidationEvidenceProvider;
  /**
   * Node-agnostic GitHub reconcile ops (U4): the injected ETag-probe +
   * deep-fetch callbacks backing {@link PrReconciler}. Injected from the CLI
   * layer for the same FN-3049 reason as {@link prNodeGithubOps}. When present,
   * the runtime layer (this engine, NOT the scheduler) starts a per-repo
   * reconcile that fires the generic external-event hold releases advancing
   * PR-await cards. When absent, no reconcile runs.
   */
  prReconcileGithubOps?: PrReconcileGithubOps;
  /**
   * Returns the merge blocker reason for a task, or null/undefined if
   * the task is eligible for merge. Imported from @fusion/core.
   */
  getTaskMergeBlocker?: (
    task: Task,
    options?: { reviewColumns?: ReadonlySet<string> },
  ) => string | null | undefined;
  /**
   * Callback for insight extraction run processing.
   * Invoked after CronRunner completes a memory insight extraction schedule.
   */
  onInsightRunProcessed?: (schedule: unknown, result: unknown) => void | Promise<void>;
  /**
   * Whether to skip starting NtfyNotifier. Useful when the caller manages
   * notifications independently. Defaults to false (notifier is started).
   */
  skipNotifier?: boolean;
}

/**
 * ProjectEngine composes an InProcessRuntime with the higher-level
 * subsystems that were previously wired inline in serve.ts / dashboard.ts:
 *
 * - **Auto-merge queue** — serialized merge with conflict retry, semaphore gating
 * - **PrMonitor + PrCommentHandler** — GitHub PR feedback loop
 * - **NotificationService** — provider-driven push notifications
 * - **CronRunner + AutomationStore** — scheduled automations
 * - **Settings event listeners** — dynamic reconfiguration
 *
 * This ensures every InProcessRuntime (single-project CLI or multi-project
 * via ProjectManager) gets the full subsystem set, eliminating the class of
 * bugs where a subsystem is forgotten in one code path.
 */
type MergeResolver = {
  resolve: (result: MergeResult) => void;
  reject: (err: Error) => void;
  graphOwnedPostMergeTraversal?: boolean;
};

/**
 * Map merged engine settings onto the resource-bound config keys.
 *
 * FNXC:VerificationResourceBound 2026-09-10-12:13:
 * Single mapping point so the start registration and the settings:updated re-registration
 * cannot extract the three dual-scope keys differently; `undefined` stays `undefined` (inherit),
 * the resolver owns defaults/clamping.
 */
function verificationResourceBoundFromSettings(settings: Settings): VerificationResourceBoundConfig {
  return {
    cpuQuotaPercent: settings.verificationCpuQuotaPercent,
    cpuIoWeight: settings.verificationCpuIoWeight,
    memoryMaxMb: settings.verificationMemoryMaxMb,
  };
}


const EXTERNAL_MERGE_REGION_KINDS = new Set([
  "merge-gate", "merge-attempt", "manual-merge-hold", "retry-backoff",
  "recovery-router", "branch-group-member-integration", "branch-group-promotion",
]);

/** Return the first success-reachable graph-native post-merge boundary for an external landing. */
export function resolveExternalMergeCloseoutNode(ir: WorkflowIr): string | undefined {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node]));
  const successors = new Map<string, string[]>();
  for (const edge of ir.edges) {
    if (edge.kind === "rework" || (edge.condition && edge.condition !== "success")) continue;
    const values = successors.get(edge.from) ?? [];
    values.push(edge.to);
    successors.set(edge.from, values);
  }

  const queue = ir.nodes
    .filter((node) => EXTERNAL_MERGE_REGION_KINDS.has(node.kind))
    .map((node) => node.id);
  const visited = new Set<string>();
  const postMergeNodes: string[] = [];
  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    const node = nodes.get(nodeId);
    if (!node) continue;
    if (node.kind === "optional-group" && node.config?.phase === "post-merge") {
      postMergeNodes.push(nodeId);
      continue;
    }
    for (const successor of successors.get(nodeId) ?? []) queue.push(successor);
  }
  return postMergeNodes.sort()[0];
}

/*
FNXC:ExternalPrCloseout 2026-10-05-04:07:
A runnable continuation is superseded only when its success path still enters the
pre-merge region. Unknown and post-merge work retains its existing owner.
*/
function isConclusivePreMergeContinuation(ir: WorkflowIr, nodeId: string): boolean {
  const nodes = new Map(ir.nodes.map((node) => [node.id, node]));
  const node = nodes.get(nodeId);
  if (!node || (node.kind === "optional-group" && node.config?.phase === "post-merge")) return false;
  const successors = new Map<string, string[]>();
  for (const edge of ir.edges) {
    if (edge.kind === "rework" || (edge.condition && edge.condition !== "success")) continue;
    successors.set(edge.from, [...(successors.get(edge.from) ?? []), edge.to]);
  }
  const pending = [nodeId];
  const visited = new Set<string>();
  while (pending.length > 0) {
    const current = pending.shift()!;
    if (visited.has(current)) continue;
    visited.add(current);
    const currentNode = nodes.get(current);
    if (currentNode && EXTERNAL_MERGE_REGION_KINDS.has(currentNode.kind)) return true;
    pending.push(...(successors.get(current) ?? []));
  }
  return false;
}

export class ProjectEngine {
  private readonly staleContentRerouteAuditKeys = new Set<string>();
  private runtime: InProcessRuntime;
  private started = false;
  private specDriftReconciler?: SpecDriftReconciler;
  private prMonitor?: PrMonitor;
  /**
   * FNXC:PlannerOversight 2026-07-04-00:00:
   * FN-7511 records-only planner-overseer monitor. Watches in-flight tasks
   * (in-progress/in-review) across the executor/reviewer/merger/pull-request/
   * workflow-gate stages, gated by the task's effective planner oversight
   * level (`resolveEffectivePlannerOversightLevel`). No lifecycle mutation —
   * steering/recovery land in FN-7512+.
   */
  private plannerOverseer?: PlannerOverseerMonitor;
  private plannerOverseerPollTimer: ReturnType<typeof setInterval> | null = null;
  /** Conservative poll cadence for the records-only planner-overseer monitor (45s). */
  private static readonly PLANNER_OVERSEER_POLL_INTERVAL_MS = 45 * 1000;
  /**
   * FNXC:PlannerOversight 2026-07-04-12:00:
   * FN-7512 bounded autonomous-recovery dispatcher. Consumes the FN-7511
   * `plannerOverseer`'s recorded observations and, ONLY when the task's
   * effective planner oversight level resolves to `"autonomous"`, dispatches
   * one bounded action per poll tick (inject guidance / retry the step /
   * request a targeted fix) through handlers wired to the existing
   * steering-comment API and store retry/re-enqueue path. Never merge/PR or
   * destructive actions (FN-7513 owns those); comprehensive human-control
   * safeguards beyond the userPaused skip are FN-7514's responsibility.
   */
  private plannerRecoveryController?: PlannerRecoveryController;
  /*
  FNXC:PlannerOversight 2026-07-13-23:05:
  Session-advisor service (OMP advisor parity). Soft-disabled until workflow
  plannerOverseerAdvisorProvider + plannerOverseerAdvisorModelId are both set.
  */
  private sessionAdvisor?: OverseerAdvisorService;
  /** Per-task agent-log cursor for poll-fed session-advisor deltas. */
  private readonly sessionAdvisorLogCursor = new Map<string, number>();
  /**
   * FNXC:PlannerOversight 2026-07-04-19:45:
   * FN-7551 requirement: real overseer decision points (observation,
   * steering/retry/targeted-fix, confirmation request+resolution, and
   * bounded-recovery escalation) must emit exactly one `overseer:intervention`
   * run-audit entry through the FN-7520 `emitOverseer*` façade with the real
   * `TaskStore`, so the dashboard intervention timeline reflects live engine
   * activity instead of only synthetic unit-test entries. Emission must be
   * deduped so the 45s poll does not flood the timeline: this map tracks the
   * last emitted `"stage:signal"` per taskId for observations, mirroring
   * FN-7514's `lastWithheldReason` dedup pattern. Cleared alongside the
   * monitor/controller ring buffers whenever a task leaves the in-flight set.
   */
  private readonly plannerObservationEmitDedup = new Map<string, string>();
  /**
   * FNXC:PlannerOversight 2026-07-04-19:45:
   * FN-7551: tracks `(taskId, stage)` pairs that have already had a bounded-
   * recovery escalation emitted so a stage that stays exhausted across many
   * subsequent polls emits exactly one `escalate` entry, not one per poll.
   */
  private readonly plannerEscalationEmitDedup = new Set<string>();
  /**
   * FNXC:PlannerOversight 2026-07-21-22:56:
   * Dedup keys for durable "retry_step skipped — live session" task-log lines so
   * the 45s overseer poll does not flood FN-8471-class live-skip conditions.
   */
  private readonly plannerLiveRetrySkipLogDedup = new Set<string>();
  private prReconciler?: PrReconciler;
  private prCommentHandler?: PrCommentHandler;
  private notifier?: NtfyNotifier;
  private notificationService?: NotificationService;
  private oauthExpiryMonitor?: OAuthExpiryMonitor;
  private oauthRefreshScheduler?: OAuthRefreshScheduler;
  private oauthValidityLogger?: OAuthValidityLogger;
  /*
  FNXC:ProviderAuth 2026-07-09-00:00:
  FN-7747: hold the OAuth subsystem's raw createFusionAuthStorage() instance so createServer
  can derive a persistence fallback (see getAuthStorage() below) instead of silently regressing
  the "desktop provider API keys don't persist" bug (#1948) if a host wires this engine but
  forgets to pass its own authStorage.
  */
  private authStorage?: ReturnType<typeof createFusionAuthStorage>;
  private gridlockDetector?: GridlockDetector;
  private cronRunner?: CronRunner;
  private automationStore?: AutomationStoreType;
  private researchOrchestrator?: ResearchOrchestrator;
  private researchDispatcher?: ResearchRunDispatcher;
  private automationSubsystemHealth: AutomationSubsystemHealth = {
    status: "not-initialized",
    message: "Automation subsystem has not been initialized",
    updatedAt: new Date().toISOString(),
  };

  /*
  ── Auto-merge state ──

  FNXC:MergeSingleFlight 2026-11-21-17:13 (RUFU-1148):
  EVERY field in this block is per-process. `mergeQueue` orders one Node process's cards, `mergeActive`
  and `activeMergeTaskId` are this process's witnesses of what it is itself doing, and the merge-pump
  latch below cannot be seen by a second daemon sharing the same board. Measured on main `e1cfe1961f`
  that was not a theoretical gap: RUFU-893's pass advanced `main` while RUFU-702 sat inside its own pass
  on the same branch, and RUFU-702 lost an already-approved squash.

  What this block still owns: queue order, admission, capacity, and the local "am I already doing this?"
  question. What it no longer owns: the right to write an integration ref. That right is a durable row
  (`merge/integration-land-claim.ts`, key `integration-land:<repo>:<branch>`) that both processes
  contend for, and the git-mutating section of a landing runs only while that row is held. So do not
  read `activeMergeTaskId` as "the project's merge" — it is "this process's merge".
  */
  private mergeQueue: string[] = [];
  /* FNXC:MergeAuthority 2026-08-23-18:05: last logged sweep-hold reason per task, so a held card is
     reported once per reason change instead of every 15s poll. In-memory by design — it is a log
     de-duplicator, not state anything reads back. Pruned each sweep to the current candidate set
     (review finding #11), so a card that leaves review by ANY route drops out; admission and
     soft-delete also clear their entry directly. */
  private readonly mergeSweepHoldReasons = new Map<string, string>();
  private mergeActive = new Set<string>();
  /**
   * FNXC:MergeRetryAdmission 2026-09-20-04:31:
   * Chat's status-none reset and queue admission share this process-local fence. A merge
   * request that arrives while the reset is committing is deferred, never silently clobbered.
   */
  private readonly mergeRetryResetTaskIds = new Set<string>();
  private readonly mergeEnqueueDeferredByRetryReset = new Set<string>();
  /** Capacity-deferred ids stay out of the runnable queue until their retry timer fires. */
  private readonly capacityDeferredMergeTaskIds = new Set<string>();
  /** Last persisted live-cap reason per merge; avoids rewriting the task log each poll. */
  private readonly capacityDeferredMergeReasons = new Map<string, string>();
  private readonly capacityDeferredMerges = new Map<string, {
    timer: ReturnType<typeof setTimeout>;
    resolvers: MergeResolver[];
    generation: number;
    manual: boolean;
  }>();
  /** Merge ids selected by the shared coordinator but not yet handed to rawMerge. */
  private readonly coordinatorAdmittedMergeTaskIds = new Set<string>();
  private unregisterMergeAdmissionProvider?: () => void;
  private pausedReviewTaskIds = new Set<string>();
  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  `mergeRunning` / `mergeRunningSince` were a bare boolean and a clock with no generation, and the merge
  pump's only automatic release was the 30-minute watchdog. The merge lane already owned the hard half of
  the problem — `createMergeWriteFence()`, `trackMergeBody()`, `awaitPriorMergeBodySettle()` and
  `raceMergeWithAbort()` are why an aborted merge cannot keep writing — so the guard is layered on those
  unchanged rather than replacing them: the marker becomes generation-owned, and the pass deadline pulls
  the lane's EXISTING lever (`abortActiveMerge()`) instead of inventing a second abort path.
  */
  private readonly mergeDrainGuard = createSingleFlightGuard();
  private activeMergeSession: { dispose: () => void } | null = null;
  private activeMergeTaskId: string | null = null;
  /** Wall-clock when `activeMergeTaskId` was claimed; self-healing uses this when agent logs are silent. */
  private activeMergeStartedAtMs: number | null = null;
  /*
  FNXC:MergeQueue 2026-07-15-10:05:
  Tracks the underlying merge body promise (not the abort race). After force-abort the race rejects so drain can continue, but the orphan body may still be mid-tool. The next claim waits for this latch so two runAiMerge/land paths cannot advance main concurrently.
  */
  private mergeBodyInFlight: Promise<unknown> | null = null;
  private mergeAbortController: AbortController | null = null;
  private mergeRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** One durable PR-retry wake per task; admission can safely re-request it after restart/races. */
  private readonly prMergeRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private autostashSweepTimer: ReturnType<typeof setTimeout> | null = null;
  private mergeActiveReconcileTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * Gate over the periodic drivers ProjectEngine owns directly (planner overseer poll, merge
   * retry, merge-active reconcile, autostash sweep, gridlock detector, deferred startup work).
   * The runtime owns scheduler/triage/self-healing/heartbeat on its own gate instance; both
   * apply the one `runtimeEnabled` setting, so `runtimeOff` projects stop all engine work from
   * the next pass onward while still serving reads. Off does not abort a running pass.
   */
  private readonly laneGate = new RuntimeLaneGate(true);

  /*
  FNXC:Workspace 2026-08-15-08:19:
  Workspace dispatch now needs one funnel for process-local merge activity so durable
  dispatch-lease cleanup can be attached without leaving a raw Set mutation behind.
  Direct `mergeActive.add` or `mergeActive.delete` outside these helpers is a defect.
  */
  private markMergeActive(taskId: string): void {
    this.mergeActive.add(taskId);
  }

  private clearMergeActive(taskId: string): void {
    this.mergeActive.delete(taskId);
  }

  /*
  FNXC:Workspace 2026-06-22-05:10 (Phase C review B4 — separate busy-retry quota):
  Transient sub-repo land-lease contention (WorkspaceRepoLandBusyError) must NOT burn the
  persisted `mergeRetries` quota — two tasks contending for the same sub-repo could otherwise
  exhaust all retries on pure busy-errors before a single real land attempt, then park a
  never-failed task. We track busy re-enqueues in this in-memory, per-task counter (transient
  contention need not survive a restart) and CAP it separately from `mergeRetries`. A real
  partial land (WorkspacePartialLandError) still consumes `mergeRetries` up to MAX, then parks.
  Cleared on the first non-busy outcome (success path resets it).
  */
  private workspaceBusyReenqueues = new Map<string, number>();
  private readonly workspaceBusyReenqueueTimers = new Set<ReturnType<typeof setTimeout>>();
  private static readonly WORKSPACE_BUSY_MAX_REENQUEUES = 10;

  /*
  FNXC:MergeSingleFlight 2026-11-21-18:20 (RUFU-1148 Step 3):
  How many deferred passes one card may spend waiting behind another card's integration-landing claim
  before the wait is named a wedge. Deliberately NOT `WORKSPACE_BUSY_MAX_REENQUEUES`: that ceiling
  belongs to the sub-repo land lease and its exhaustion arm writes that lease's failure sentence. The
  cadence here is the shared 5 s doubling to 60 s, so 20 passes is about a quarter of an hour against
  claim bursts that contain no agent latency at all. The counter itself is durable
  (`mergeTransientRetryCount`) so a restarted engine cannot restart the same livelock episode, and it
  is never `mergeRetries` — a wait spent no attempt, and a longer queue must not age a card into the
  merge-failure lane, which is the invariant RUFU-887 states for technical transients and this card
  extends to contention.
  */
  private static readonly INTEGRATION_LAND_BUSY_MAX_DEFERRALS = 20;

  /*
  FNXC:WorkspaceMergeDispatch 2026-08-05-23:56:
  Workspace lease-contention retries are engine-owned lifecycle work, not detached callbacks.
  Track only these busy re-enqueue timers so stop() can cancel them and tests can measure the
  capped workspace ladder without confusing it with merge-body or maintenance timers.
  */
  private scheduleWorkspaceBusyReenqueue(taskId: string, delayMs: number): void {
    const timer = setTimeout(() => {
      this.workspaceBusyReenqueueTimers.delete(timer);
      if (!this.shuttingDown) this.internalEnqueueMerge(taskId);
    }, delayMs);
    this.workspaceBusyReenqueueTimers.add(timer);
  }

  /**
   * FNXC:WorkspaceMergeDispatch 2026-08-15-08:56:
   * A workspace merge body is claimed only after dequeue, so another engine may
   * retain an ordinary queued card but cannot begin a competing land sequence.
   * Legacy structural stores intentionally lack this API; a present durable API
   * that fails is fail-closed because its holder state is then unknown.
   */
  private async withWorkspaceMergeDispatchLease<T>(
    store: TaskStore,
    taskId: string,
    cwd: string,
    body: (dispatchFence?: WorkspaceLeaseHandle) => Promise<T>,
  ): Promise<T> {
    const acquire = (store as Partial<TaskStore>).acquireWorkspaceLease;
    if (typeof acquire !== "function") return body();

    let claim: Awaited<ReturnType<NonNullable<TaskStore["acquireWorkspaceLease"]>>>;
    try {
      claim = await acquire.call(store, {
        leaseKey: `merge-dispatch:${taskId}`,
        kind: "merge-dispatch",
        owner: {
          taskId,
          nodeId: resolveEngineNodeId(),
          incarnationId: resolveEngineIncarnationId(),
        },
        leaseMs: 5 * 60_000,
      });
    } catch {
      throw new WorkspaceMergeDispatchBusyError("durable-workspace-lease", taskId);
    }
    if (claim.outcome === "conflict") {
      throw new WorkspaceMergeDispatchBusyError(claim.conflict.taskId, taskId);
    }

    let handle: WorkspaceLeaseHandle = claim.handle;
    /*
    FNXC:WorkspaceMergeDispatch 2026-08-15-09:46:
    Workspace roots may be non-git directories and each sub-repo has its own remote. The body
    publishes this tenancy's deterministic dispatch pin at each target remote immediately before
    its fenced write; publishing here would pin only an unrelated root origin and is not a fence.
    */
    let leaseLost = false;
    const renew = (store as Partial<TaskStore>).renewWorkspaceLease;
    const timer = typeof renew === "function"
      ? setInterval(() => {
        void renew.call(store, handle, 5 * 60_000).then((renewed) => {
          if (renewed) {
            handle = renewed;
          } else {
            leaseLost = true;
            this.abortActiveMerge(taskId, "workspace-merge-dispatch-lease-lost");
          }
        }).catch(() => {
          leaseLost = true;
          this.abortActiveMerge(taskId, "workspace-merge-dispatch-lease-renewal-failed");
        });
      }, 60_000)
      : undefined;
    timer?.unref?.();

    try {
      const result = await body(handle);
      if (leaseLost) {
        throw new WorkspaceMergeDispatchBusyError("durable-workspace-lease", taskId);
      }
      return result;
    } finally {
      if (timer) clearInterval(timer);
      const release = (store as Partial<TaskStore>).releaseWorkspaceLease;
      if (typeof release === "function") {
        await release.call(store, handle).catch(() => undefined);
      }
    }
  }

  /**
   * Pending manual merge resolvers — keyed by taskId.
   * When `onMerge` is called, the task is enqueued like auto-merge but a
   * Promise is stored here so the caller can await the result.
   */
  // Per-task LIST of waiters, not a single resolver: both the dashboard "merge
  // now" path and the workflow interpreter's merge seam call onMerge, so a task
  // can have more than one caller awaiting the same merge. A single-entry map
  // would let a second caller overwrite the first, stranding its promise.
  private manualMergeResolvers = new Map<string, Array<MergeResolver>>();
  private shuttingDown = false;
  /**
   * FNXC:FasterStartup 2026-07-15-00:20:
   * stop() clears shuttingDown so the engine can restart, which would otherwise
   * let in-flight deferred startup work resume after stop. Bump this generation
   * on stop (and capture it when scheduling deferred work) so post-stop tails abort.
   */
  private startupGeneration = 0;

  private addMergeResolver(taskId: string, r: MergeResolver): void {
    const list = this.manualMergeResolvers.get(taskId);
    if (list) list.push(r);
    else this.manualMergeResolvers.set(taskId, [r]);
  }

  private removeMergeResolver(taskId: string, resolver: MergeResolver): void {
    const list = this.manualMergeResolvers.get(taskId);
    if (!list) return;
    const next = list.filter((candidate) => candidate !== resolver);
    if (next.length > 0) this.manualMergeResolvers.set(taskId, next);
    else this.manualMergeResolvers.delete(taskId);
  }

  /** Remove and return all waiters for a task (empty array if none). */
  private takeMergeResolvers(taskId: string): MergeResolver[] {
    const list = this.manualMergeResolvers.get(taskId);
    this.manualMergeResolvers.delete(taskId);
    return list ?? [];
  }

  private hasMergeResolvers(taskId: string): boolean {
    return (this.manualMergeResolvers.get(taskId)?.length ?? 0) > 0;
  }

  /** Resolve every waiter for a task with the same result, then clear them. */
  private resolveMergeResolvers(taskId: string, result: MergeResult): void {
    for (const r of this.takeMergeResolvers(taskId)) r.resolve(result);
  }

  /** Reject every waiter for a task with the same error, then clear them. */
  private rejectMergeResolvers(taskId: string, err: Error): void {
    for (const r of this.takeMergeResolvers(taskId)) r.reject(err);
  }

  /*
  FNXC:MergeQueue 2026-08-09-22:35:
  An aborted merge owns its transient stamp and must clear it before its resolver rejection starts
  issue #3395's bounded retry. The abort-signal fence in runAiMerge makes this clear durable even
  when the body outlives the settle latch. Keep lane release in the drain finally: it is already
  synchronous before resolver continuations, and moving task-id keyed cleanup would tear down a
  successor attempt.
  */
  private async clearAbortedMergeStamp(taskId: string): Promise<void> {
    await clearOwnedMergeStamp(this.runtime.getTaskStore(), taskId, "MergeAborted");
  }

  /*
  FNXC:MergeQueue 2026-08-09-22:35:
  Reconcile only after the serialized pump has claimed its generation, never at enqueue entry
  points. The closed writer set is the current drain holder plus stale self-healing: `mergeDrainGuard`
  (RUFU-593; the bare `mergeRunning` boolean before it) excludes sibling iterations and the abort-signal
  fence excludes bodies that outlived the bounded
  settle latch. A claim alone is not enough. This choke point covers onMerge/requestInterpreterMerge
  and synchronous internalEnqueueMerge callers; pre-enqueue blockers remain self-healing's job.
  */
  private async reconcileClaimedMergeStamp(taskId: string): Promise<void> {
    await clearOwnedMergeStamp(this.runtime.getTaskStore(), taskId, "MergeQueue");
  }

  /** FN-5697/FN-5674: cap transient provider/network abort retries in auto-merge.
   *  Examples: "This operation was aborted", "socket hang up", `server_error`,
   *  and (FN-8004) ACP provider turn failures such as `acp rpc code -32603`.
   *  After this cap, the task is parked failed for human visibility.
   *
   *  FNXC:MergeReliability 2026-07-15-18:50 (FN-8004):
   *  Raised 3 → 5. Applies only to errors already classified transient, and each retry
   *  is spaced by exponential backoff (5s/10s/20s/40s/80s — ~2.5 min total), so the
   *  widened budget rides out provider incidents lasting minutes rather than seconds
   *  without meaningfully delaying a genuinely broken merge's park.
   *
   *  Readable (not private) so tests derive the cap from this single source of truth rather
   *  than hardcoding it — the FN-8004 bump broke two suites that had baked in the old `3`. */
  static readonly MAX_AUTO_MERGE_TRANSIENT_RETRIES = MAX_AUTO_MERGE_TRANSIENT_RETRIES;
  private static readonly MERGE_REQUEST_RETRY_EXHAUSTED_AGE_MS = 30 * 60 * 1000;
  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  The merge pump's two bounds, kept deliberately apart. The watchdog is the historical fuse and stays at
  30 minutes with its existing sentence, because a legitimate merge runs many minutes (rebase,
  verification, land). The pass deadline sits 5 minutes under it: a drain past the deadline has its write
  authority revoked and the in-flight merge aborted through the lane's own `abortActiveMerge()`, so the
  deterministic path pre-empts the fuse instead of the fuse being the only release. Folding the two into
  one number would either abort honest merges early or leave the pump with no deterministic exit at all.

  FNXC:PumpGuardOwnership 2026-12-15-10:44 (RUFU-1481):
  Both bounds are now measured as PROGRESS STALENESS for this lane. The pass deadline is the drain's
  opt-in `deadlineProgressAware` mode (staleness re-evaluated on a tick, not one-shot elapsed time):
  an actively merging card — tool calls and timing lines seconds old — is deferred, and the abort fires
  only when the pass has been silent for the full 25-minute window. Measured defect: RUFU-847 aborted
  three times while actively merging; RUFU-1392's second attempt was killed 51 s after its code gate
  approved. The VALUES are unchanged (this is admission logic, not a latency knob), the abort
  vocabulary is unchanged, and the ordering invariant holds: the progress-aware deadline (25-min
  staleness) still fires before the fuse (30-min staleness), so the deterministic lever still
  pre-empts the fuse exactly as RUFU-593 documented.
  */
  private static readonly MERGE_DRAIN_WATCHDOG_MS = 1_800_000;
  private static readonly MERGE_DRAIN_PASS_DEADLINE_MS = 1_500_000;
  /** Cap on outer in-review→in-progress bounces caused by deterministic
   *  verification failures during auto-merge. After this many failed merges
   *  for the same task, we stop bouncing it back, mark it failed, and create
   *  a follow-up triage task so a fresh agent (or human) can investigate
   *  the underlying flake/regression instead of looping forever. */
  private static readonly MAX_VERIFICATION_FAILURE_BOUNCES = 3;
  /** Cap on outer in-review→in-progress bounces caused by auto-merge conflict
   *  retries being exhausted. After this many bounces the task is parked in
   *  in-review with status=failed and a follow-up task is created, so the
   *  30-minute cooldown sweep cannot loop forever on a merge that requires
   *  human intervention. */
  private static readonly MAX_MERGE_CONFLICT_BOUNCES = 2;
  /** 30-minute cooldown before a retry-exhausted task gets another sweep attempt */
  private static readonly AUTO_MERGE_COOLDOWN_MS = 30 * 60 * 1000;

  // Event handler references for cleanup
  private settingsHandlers: Array<(...args: any[]) => void> = [];
  private taskMovedHandler?: (...args: any[]) => void;
  private taskUpdatedHandler?: (...args: any[]) => void;
  private taskDeletedHandler?: (...args: any[]) => void;
  private specDriftTaskMutationHandler?: (...args: any[]) => void;
  private autostashOrphansHandler?: (...args: any[]) => void;
  private legacyAutoMergeStampAdvisoryEmitted = false;

  constructor(
    private config: ProjectRuntimeConfig,
    centralCore: CentralCore,
    private options: ProjectEngineOptions = {},
  ) {
    // Pass through externalTaskStore + PR node GitHub ops (U3) to the runtime
    // config. The runtime binds the engine-owned store and hands the assembled
    // PrNodeDeps to the executor's workflow-graph runner.
    const runtimeConfig: ProjectRuntimeConfig = {
      ...config,
      ...(options.externalTaskStore ? { externalTaskStore: options.externalTaskStore } : {}),
      ...(options.prNodeGithubOps ? { prNodeGithubOps: options.prNodeGithubOps } : {}),
      ...(options.createPrNodeGithubOps ? { createPrNodeGithubOps: options.createPrNodeGithubOps } : {}),
      ...(options.createMissionValidationEvidenceProvider ? { createMissionValidationEvidenceProvider: options.createMissionValidationEvidenceProvider } : {}),
    };
    this.runtime = new InProcessRuntime(runtimeConfig, centralCore);
    // Let the runtime's SelfHealingManager re-enqueue tasks directly into our
    // auto-merge queue when it clears a stale `merging` status, instead of
    // relying on the 15s polling sweep to eventually catch them.
    //
    // Critically: clear the in-memory `mergeActive` entry before re-enqueueing.
    // A stale-merge recovery means the prior merge attempt is dead — but its
    // `try/finally` may never have fired (e.g. an AI provider call is wedged
    // mid-await), so the entry is still in `mergeActive` and would otherwise
    // cause `internalEnqueueMerge` to silently no-op.
    //
    // Tests substitute a minimal runtime mock that may not implement this hook.
    this.runtime.setActiveMergeTaskIdProvider?.(() => this.getActiveMergeTaskId());
    this.runtime.setActiveMergeStartedAtMsProvider?.(() => this.activeMergeStartedAtMs);
    this.runtime.setActiveMergeAborter?.((taskId, reason) => this.abortActiveMerge(taskId, reason));
    this.runtime.setMergeEnqueuer?.((taskId) => {
      // If the wedged attempt was the active one, abort its in-flight signal
      // and dispose its session so subsequent code paths can release file
      // handles / child processes promptly.
      if (this.activeMergeTaskId === taskId) {
        this.abortActiveMerge(taskId, "merge-enqueuer-reclaim");
      }
      this.clearMergeActive(taskId);
      return this.internalEnqueueMerge(taskId);
    });
    this.runtime.setMergeActiveClearer?.((taskId) => {
      this.clearMergeActive(taskId);
    });
    // FNXC:Workspace 2026-06-22-16:40 (Phase D P1 TOCTOU): expose the in-memory merge pipeline
    // (mergeQueue + mergeActive) to the workspace self-healing reconcilers so they don't
    // re-dispatch / reclaim a task that is mid-dequeue→rawMerge.
    this.runtime.setMergePendingProvider?.((taskId) => this.isMergePending(taskId));
    /*
    FNXC:NoVerdictReviewRecovery 2026-09-23-20:52:
    Automatic self-healing and graph-failure paths must share the same admission fence as manual
    retry. Wiring this before runtime start keeps a queued merge from appearing between their final
    ownership check and the idle continuation insert.
    */
    this.runtime.setFailedNoVerdictPreMergeReviewRerouter?.((task) => this.rerouteFailedNoVerdictPreMergeReview(task));
    // Workflow-graph interpreter merge seam: routes through the auto-merge
    // eligibility gate (requestInterpreterMerge), NOT the human "merge now"
    // bypass, so a graph merge node can't override an autoMerge-off project.
    this.runtime.setMergeRequester?.((taskId, options) => this.requestInterpreterMerge(taskId, options));

    /*
    FNXC:ConcurrencyAdmission 2026-07-21-17:35:
    FN-8453 registered merge admission in the constructor using
    runtime.getTaskStore(), but the TaskStore is only created in runtime.start().
    That threw "TaskStore not initialized" during ensureEngine, left the singleton
    lock held, and every later start failed with "blocked by lockfile". Use the
    constructor config id (store is still read later inside refresh once started).
    */
    const projectId = this.config.projectId || this.config.workingDirectory;
    /*
    FNXC:ConcurrencyAdmission 2026-08-03-16:20:
    FN-8453/#2359 requires the actual durable merge queue to refresh on every
    project admission pass. A one-shot candidate only exists after this pump
    dequeues it, which lets a newer planning/execute candidate overtake an older
    queued merge. Keep at most one selected merge reservation because this pump
    remains intentionally single-flight.
    */
    this.unregisterMergeAdmissionProvider = projectAdmissionCoordinator.registerProvider(`merge:${projectId}`, {
      projectId,
      refresh: async () => {
        if (this.shuttingDown || !this.started || this.coordinatorAdmittedMergeTaskIds.size > 0) return [];
        const store = this.runtime.getTaskStore();
        const queuedTaskIds = [...this.mergeQueue];
        /*
        FNXC:BoundedFanout 2026-11-29-21:05 (RUFU-588): the queue read is an item-shaped await, so it runs
        through the shared bound instead of `Promise.all` over every queued id. The merge queue is bounded
        today, which is exactly why the bound costs nothing here; what it buys is that a queue that grows
        cannot turn this admission refresh — which runs on every project admission pass — into one parked
        frame per queued card.
        */
        const tasks = await mapWithConcurrency(queuedTaskIds, 8, async (taskId) =>
          await store.getTask(taskId).catch(() => null));
        /*
        FNXC:WorkflowLifecycleColumns 2026-08-01-19:10 (fleet: project-engine.ts merge lane):
        THE MERGE LANE IS THE TASK'S OWN, resolved through core's canonical lane resolver — the canonical
        helper, so no new abstraction here. Every guard in this file spelled it `in-review`, and on a renamed
        board that means the merge machinery does not recognise its own queue: this snapshot returned an EMPTY
        list for a queue full of review cards, so the coordinator saw nothing to admit.

        FNXC:WorkflowResolutionReadAmplification 2026-11-29-21:05 (RUFU-588): resolved per task rather than
        once, because a merge queue can hold cards from different workflows. It used to share only an `irCache`,
        which bounds DEFINITION reads; the SELECT stayed one-per-card and each await parked a frame. One batch
        pass now answers the whole queue from a single read.
        */
        const resolutionPass = await createWorkflowResolutionPass(
          store,
          tasks.flatMap((task) => (task ? [task.id] : [])),
        );
        const lifecycleByTaskId = new Map<string, string>();
        for (const task of tasks) {
          if (!task) continue;
          const lifecycle = await resolutionPass.lanesFor(task.id);
          lifecycleByTaskId.set(task.id, lifecycle?.review ?? "in-review");
        }
        return tasks.flatMap((task) => {
          if (!task || task.paused || task.userPaused
            || task.column !== (lifecycleByTaskId.get(task.id) ?? "in-review")) return [];
          return [{
            taskId: task.id,
            projectId,
            lane: "review",
            consumesWorktree: false,
            createdAt: task.createdAt,
            // FNXC:TaskQueueOrder 2026-09-17-12:07: Boost scope travels with the candidate.
            column: task.column,
            ...(task.columnMovedAt ? { columnMovedAt: task.columnMovedAt } : {}),
            ...(task.queueBoost ? { queueBoost: task.queueBoost } : {}),
            start: async () => {
              // Do not run merge work in the coordinator; hand the exact queued
              // id back to the single-flight pump, which will consume this marker.
              if (!this.mergeQueue.includes(task.id) || this.shuttingDown) return false;
              this.coordinatorAdmittedMergeTaskIds.add(task.id);
              void this.drainMergeQueue().catch((error: unknown) => {
                runtimeLog.error(`Coordinator-admitted merge drain failed: ${error instanceof Error ? error.message : String(error)}`);
              });
            },
          }];
        });
      },
    });
  }

  /**
   * Reconcile a dashboard-observed PR through the same owner as the background
   * provider poller. The caller supplies fresh provider evidence; this method
   * deliberately declines when the observation cannot be bound to an active PR entity.
   */
  async reconcileDashboardMergedPr(taskId: string, result: PrReconcileFetchResult): Promise<boolean> {
    const store = this.runtime.getTaskStore();
    const task = await store.getTask(taskId);
    if (!task?.prInfo?.number || !task.prInfo.headOid || result.prNumber !== task.prInfo.number) return false;
    const entity = await store.getActivePrEntityBySource?.("task", taskId);
    if (!entity) return false;
    return this.reconcileExternallyMergedCurrentHead(entity, result);
  }

  /*
  FNXC:ExternalPrCloseout 2026-10-05-04:10:
  Fresh current-head proof may outrank stale retry selection, but never an
  operator pause or a live executor/merge owner. Re-read under the task fence
  before retiring a stale continuation so an external landing cannot steal
  active work or resume a deliberately paused card.
  */
  private async reconcileExternallyMergedCurrentHead(
    entity: import("@fusion/core").PrEntity,
    result: PrReconcileFetchResult,
  ): Promise<boolean> {
    const readiness = result.readiness;
    if (entity.sourceType !== "task" || readiness?.state !== "merged") return false;
    const store = this.runtime.getTaskStore();
    let accepted = false;
    let closeoutTask: Task | undefined;
    await store.withPlanningLifecycleLock(entity.sourceId, async () => {
      const task = await store.getTask(entity.sourceId);
      if (!task?.prInfo || task.prInfo.number !== entity.prNumber
        || task.prInfo.headOid !== entity.headOid
        || readiness.observedHeadOid !== task.prInfo.headOid
        || result.headOid !== task.prInfo.headOid
        || !readiness.mergeCommitSha
        || readiness.mergeCommitIncludesHead !== true
        || task.paused || task.userPaused || task.deletedAt
        || isTaskExecutionLive(task.id, { activeSessionRegistry, executingTaskLock })
        || await this.isMergePending(task.id)) return;
      const ir = await resolveWorkflowIrForTask(store, task.id);
      const closeoutNodeId = resolveExternalMergeCloseoutNode(ir);
      const active = (await store.listWorkflowWorkItemsForTask(task.id, { kinds: ["task"] }))
        .filter((item) => ACTIVE_WORKFLOW_WORK_ITEM_STATES.includes(item.state));
      if (active.some((item) => item.state === "running" || item.state === "held")) return;
      /*
      FNXC:ExternalPrCloseout 2026-10-05-04:07:
      Unknown or post-merge continuations have their own owner; only a graph-proven
      predecessor may be retired by an external-landing handoff.
      */
      if (active.some((item) => item.nodeId !== closeoutNodeId && !isConclusivePreMergeContinuation(ir, item.nodeId))) return;
      const prInfo = {
        ...task.prInfo,
        status: "merged" as const,
        mergeCommitSha: readiness.mergeCommitSha,
        lastCheckedAt: readiness.observedAt,
      };
      await store.updatePrInfo(task.id, prInfo);
      if (!closeoutNodeId) {
        const finalized = await store.applyPrMergedTransition(task.id, {
          agentId: "pr-reconcile",
          runId: `external-pr-current-head:${entity.id}:${readiness.observedHeadOid}`,
          externallyLanded: true,
          lifecycleLockHeld: true,
        });
        accepted = finalized.moved;
        return;
      }
      if (active.some((item) => item.nodeId === closeoutNodeId)) return;
      const live = await store.updateTask(task.id, {
        status: null,
        error: null,
        mergeDetails: {
          ...task.mergeDetails,
          mergeConfirmed: true,
          commitSha: readiness.mergeCommitSha,
          prNumber: task.prInfo.number,
        },
      });
      await store.replaceActiveTaskWorkflowContinuation({
        runId: `external-pr-current-head:${entity.id}:${readiness.observedHeadOid}`,
        taskId: task.id,
        nodeId: closeoutNodeId,
        kind: "task",
        state: "runnable",
        stableWorkflowRunId: `${task.id}:${ir.name}`,
        continuationSequence: 0,
        waitReason: null,
        sourceColumn: live.column,
        targetColumn: live.column,
        irHash: computeWorkflowIrPin(ir, closeoutNodeId).irHash,
      });
      closeoutTask = live;
      accepted = true;
    }, { holderLabel: "pr-closeout" });
    /*
    FNXC:ExternalPrCloseout 2026-10-05-04:07:
    Execute after releasing the cross-process lifecycle fence: the durable
    continuation is the handoff, and graph execution may acquire that fence itself.
    */
    if (closeoutTask) await this.runtime.getExecutor?.()?.execute(closeoutTask);
    return accepted;
  }

  getActiveMergeTaskId(): string | null {
    return this.activeMergeTaskId;
  }

  getActiveMergeStartedAtMs(): number | null {
    return this.activeMergeStartedAtMs;
  }

  /*
  FNXC:MergeQueue 2026-07-15-09:50:
  Self-healing reclaim path for a wedged single-flight merge. Always abort + dispose + clear identity so raceMergeWithAbort can settle drainMergeQueue even when the agent ignores cooperative abort.
  */
  abortActiveMerge(taskId: string, reason: string): boolean {
    if (this.activeMergeTaskId !== taskId) return false;
    runtimeLog.log(`Aborting active merge for ${taskId} (${reason})`);
    this.mergeAbortController?.abort();
    this.mergeAbortController = null;
    if (this.activeMergeSession) {
      this.activeMergeSession.dispose();
      this.activeMergeSession = null;
    }
    this.clearMergeActive(taskId);
    this.activeMergeTaskId = null;
    this.activeMergeStartedAtMs = null;
    return true;
  }

  private claimActiveMerge(taskId: string): AbortSignal {
    this.activeMergeTaskId = taskId;
    this.activeMergeStartedAtMs = Date.now();
    this.mergeAbortController = new AbortController();
    return this.mergeAbortController.signal;
  }

  private clearActiveMergeClaim(taskId: string): void {
    if (this.activeMergeTaskId === taskId) {
      this.activeMergeTaskId = null;
      this.activeMergeStartedAtMs = null;
    }
  }

  /*
  FNXC:MergeQueue 2026-07-15-10:05:
  Bound how long drain waits for an orphan body after abort. If the agent ignores abort forever, a hard settle timeout releases the latch so the board does not stay permanently blocked — last-resort only; prefer clean body settle. Overridable in tests via mergeBodySettleTimeoutMs.
  */
  private mergeBodySettleTimeoutMs = 60_000;

  private trackMergeBody<T>(body: Promise<T>): Promise<T> {
    const tracked = body.finally(() => {
      if (this.mergeBodyInFlight === tracked) {
        this.mergeBodyInFlight = null;
      }
    });
    this.mergeBodyInFlight = tracked;
    return tracked;
  }

  /*
  FNXC:MergeReliability 2026-08-10-19:27:
  FN-8923 documents that this bounded latch can release while an aborted body still runs. The
  durable-write inventory is complete only over its pinned closure and writer surface; additions
  there are checked by engine affected/full-suite lanes, not asserted to block the curated gate.
  */
  private async awaitPriorMergeBodySettle(): Promise<void> {
    const prior = this.mergeBodyInFlight;
    if (canStartNextMergeBody(prior)) return;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const timeoutMs = this.mergeBodySettleTimeoutMs;
    const timeout = new Promise<"timeout">((resolve) => {
      timeoutHandle = setTimeout(() => resolve("timeout"), timeoutMs);
      timeoutHandle.unref?.();
    });
    try {
      const winner = await Promise.race([
        prior!.then(() => "settled" as const).catch(() => "settled" as const),
        timeout,
      ]);
      if (winner === "timeout") {
        runtimeLog.warn(
          `Prior merge body did not settle within ${timeoutMs}ms after abort — releasing latch for next generation`,
        );
        if (this.mergeBodyInFlight === prior) {
          this.mergeBodyInFlight = null;
        }
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }
  }

  /**
   * Race a merge body with abort, while tracking the underlying body so the next
   * generation cannot start until the orphan work settles.
   */
  private runAbortableMergeBody<T>(bodyFactory: () => Promise<T>, signal: AbortSignal, taskId: string): Promise<T> {
    // FNXC:MergeQueue 2026-08-09-23:45: Pump-side stamp reconciliation awaits store I/O after
    // claiming the generation. If cancellation arrives in that window, do not instantiate a body:
    // `raceMergeWithAbort` checks too late (after bodyFactory), and an aborted runAiMerge can still
    // reach unrelated finalization paths before its later cooperative abort check.
    if (signal.aborted) return Promise.reject(this.createMergeAbortedError(taskId));
    const body = this.trackMergeBody(bodyFactory());
    return this.raceMergeWithAbort(body, signal, taskId);
  }

  /*
  FNXC:Workspace 2026-06-22-16:40 (Phase D P1 TOCTOU — merge-queue dispatch blind spot):
  A workspace task is "merge-pending" if it sits ANYWHERE in this engine's in-memory merge
  pipeline: still queued in `mergeQueue`, OR already dequeued-and-dispatching / actively merging
  (tracked by `mergeActive`). `mergeActive.add(taskId)` happens at enqueue time and is only removed
  when the merge fully settles (try/finally, stale-merge recovery, or stop()), so it — unlike the
  liveness signals the workspace reconcilers consult (session registry, executingTaskLock,
  isTaskActive, getActiveMergeTaskId, setStatus("merging"), the workspace-repo-land lease) — covers
  the WHOLE dequeue→rawMerge window. In that window `pickNextMergeTaskId` has shifted the id out of
  `mergeQueue` but `activeMergeTaskId` / `merging` status / the land lease are not yet set (they fire
  later inside the post-semaphore `landWorkspaceTask`). The workspace self-healing reconcilers
  (reconcileWorkspacePartialLands / reclaimPhantomWorkspaceLandLeases) call this as a guard so they
  never re-dispatch (double-squash) or reclaim the not-yet-registered land lease of a task that is
  legitimately mid-dispatch. Because `mergeActive` lingers across the entire dequeue→rawMerge
  window, checking it in addition to `mergeQueue` closes that TOCTOU gap.
  */
  /**
   * Atomically reset a stalled review card only while this engine has no merge owner.
   * Queue admission defers behind the fence, so its later claim cannot be overwritten by
   * the TaskStore-only compare-and-set used for the manual reset.
   */
  /**
   * FNXC:NoVerdictReviewRecovery 2026-09-23-19:58:
   * A failed review with no verdict needs the same ProjectEngine ownership fence as a stalled
   * merge, but must not first reset merge state. Holding queue admission while the exact review
   * continuation is atomically seeded prevents a newly queued merger from racing that re-review.
   */
  async rerouteFailedNoVerdictPreMergeReview(task: Task): Promise<"rerouted" | "pending" | "changed" | "unavailable" | "not-applicable"> {
    const store = this.runtime.getTaskStore();
    if (typeof store.updateTaskAtomic !== "function") return "unavailable";
    if (this.mergeRetryResetTaskIds.has(task.id)) return "pending";

    this.mergeRetryResetTaskIds.add(task.id);
    try {
      if (await this.isMergePending(task.id)) return "pending";
      const live = await store.getTask(task.id);
      if (live.column !== task.column
        || live.status !== task.status
        || (live.mergeRetries ?? 0) !== (task.mergeRetries ?? 0)
        || live.paused !== task.paused
        || live.userPaused !== task.userPaused) return "changed";
      const gate = await resolvePreMergeGateForTask(store, live.id, live.enabledWorkflowSteps, live);
      const settings = await store.getSettings();
      const mergeContent = await captureMergeContentDescriptor(live, { workspaceRootDir: store.getRootDir(), settings });
      const reroute = await rerouteFailedNoVerdictPreMergeGateToReview(store, live, {
        requiredPreMergeStepIds: gate.requiredPreMergeStepIds,
        mergeContent,
        expectedWorkflowSelection: gate.expectedWorkflowSelection,
      });
      if (reroute.rerouted) return "rerouted";
      /*
      FNXC:NoVerdictReviewRecovery 2026-09-23-20:36:
      A workflow-selection change is a refusal, not evidence that the failed review
      disappeared. Keep chat retry inside this engine fence so its generic merge-reset
      path cannot later seed an old review node after queue admission resumes.
      */
      if (reroute.reason === "workflow-selection-changed") return "changed";
      /*
      FNXC:ContinuationHoldBudget 2026-11-11-09:52 (RUFU-490):
      The exhausted hold ledger names the SAME standing holder as `active-continuation`, so it maps to
      the SAME verdict here. This matters beyond tidiness: any other value falls through to
      `"not-applicable"`, which releases the card to the generic merge-reset path — the exact
      automatic re-seed of a gate whose hold budget was just refused. The refusal changes what the
      re-seed lane does, not what the retry fence owes the card.
      */
      if (reroute.reason === "active-continuation" || reroute.reason === "continuation-hold-budget-exhausted") return "pending";
      /*
      FNXC:ReviewContinuationStranding 2026-12-07-19:10 (RUFU-1294):
      A budget exhaustion no longer maps to a SILENT "not-applicable": the card gets one windowed
      History line naming the refusal and both sanctioned exits before the fence releases it. The return
      value is unchanged — the defect was the silence, not the mapping, and every consumer of this fence
      (chat retry, self-healing) keeps its existing semantics.
      */
      if (reroute.reason === "rerun-budget-exhausted") {
        const gateId = reroute.workflowStepId ?? "unknown";
        const action = strandedBudgetExhaustedHistoryLine(gateId, "rerun-budget-exhausted");
        try {
          const logOnce = (store as Partial<TaskStore>).logEntryOnce;
          if (typeof logOnce === "function") {
            await logOnce.call(store, live.id, {
              action,
              outcome: "refused (rerun-budget-exhausted)",
              dedupeKey: `review-stranding-budget-exhausted:${live.id}:${gateId}:rerun-budget-exhausted`,
              windowMs: WEDGE_RENOTIFY_COOLDOWN_MS,
            });
          } else {
            await store.logEntry(live.id, action);
          }
        } catch {
          // Narration is bounded telemetry on a refusal path; a refused write changes no disposition.
        }
      }
      return "not-applicable";
    } catch {
      return "unavailable";
    } finally {
      this.mergeRetryResetTaskIds.delete(task.id);
      if (this.mergeEnqueueDeferredByRetryReset.delete(task.id)) {
        queueMicrotask(() => {
          if (!this.shuttingDown) this.internalEnqueueMerge(task.id);
        });
      }
    }
  }

  async resetInReviewMergeRetry(task: Task): Promise<"reset" | "pending" | "changed" | "unavailable"> {
    const store = this.runtime.getTaskStore();
    if (typeof store.updateTaskAtomic !== "function") return "unavailable";
    if (this.mergeRetryResetTaskIds.has(task.id)) return "pending";

    this.mergeRetryResetTaskIds.add(task.id);
    let outcome: "reset" | "pending" | "changed" | "unavailable" = "changed";
    try {
      if (await this.isMergePending(task.id)) return "pending";
      await store.updateTaskAtomic(task.id, async (current) => {
        if (await this.isMergePending(task.id)) {
          outcome = "pending";
          return null;
        }
        if (current.column !== task.column
          || current.status !== task.status
          || (current.mergeRetries ?? 0) !== (task.mergeRetries ?? 0)
          || current.paused !== task.paused
          || current.userPaused !== task.userPaused) return null;
        outcome = "reset";
        /*
        FNXC:WorkflowDriftPark 2026-11-29-22:25 (RUFU-1252):
        The chat tool's Retry reaches this write through `resetInReviewMergeRetry`, so it is the fifth surface
        a drift-parked card can be retried from (dashboard route, `fn task retry`, `fn_task_retry`, chat tool,
        plus the recovery sweep) and the only one that mutates inside `updateTaskAtomic`. It therefore classifies
        the pin against `current` - the row the transaction just re-read - rather than the stale `task` the
        caller handed in, and still asks core's `resolveWorkflowDriftGraph` for the graph, so no surface can
        answer the pin question from the degraded default graph. Clearing `status`/`error` alone re-fires
        `detectDrift()` on the next entry and the card re-parks itself with the sentence that promises the clear
        it just received.
        */
        return {
          status: null,
          error: null,
          /*
          The graph is read only for a card that actually carries the drift badge. `workflowDriftRetryPinClear`
          would discard the answer for any other class anyway, and an unnecessary two-read lookup does not
          belong inside an `updateTaskAtomic` transaction, whose window is the one place this engine is not
          willing to add latency on someone else's behalf.
          */
          ...workflowDriftRetryPinClear(
            current,
            isWorkflowDriftParkError(current.error)
              ? await resolveWorkflowDriftGraph(store, task.id).catch(() => undefined)
              : undefined,
          ),
          ...buildManualRetryResetPatch({ resetMergeRetries: true, reopenGateReseedEpisode: true }),
        };
      });
      return outcome;
    } catch {
      return "unavailable";
    } finally {
      this.mergeRetryResetTaskIds.delete(task.id);
      if (this.mergeEnqueueDeferredByRetryReset.delete(task.id)) {
        queueMicrotask(() => {
          if (!this.shuttingDown) this.internalEnqueueMerge(task.id);
        });
      }
      /*
      FNXC:StatusNoneIdleReviewRearm 2026-12-14-17:54 (RUFU-1466 AC4):
      An engine-backed reset of a status-none idle review card re-arms it IMMEDIATELY instead of
      waiting for the next maintenance pass: the reset above clears status/error and keeps the card in
      review, but nothing in this method schedules the merge — for the missing-worktree class the
      re-enqueue alone would land at the merge door, which refuses `unprovable-content` until a
      checkout exists. The self-healing manager's single-card hook restores the checkout and
      re-enqueues; the sweep remains the drain of record. The hook re-derives the whole class itself
      (and refuses every card outside it), so firing it for ANY successful reset is safe.
      */
      // The assignment happens inside the updateTaskAtomic callback, which control-flow analysis
      // does not track, so `outcome` is narrowed to its initializer here; the widened read is the
      // honest comparison (the runtime value is the one the callback set).
      if ((outcome as string) === "reset") {
        queueMicrotask(() => {
          if (this.shuttingDown) return;
          void this.getSelfHealingManager()?.recoverStatusNoneIdleReviewTaskById(task.id);
        });
      }
    }
  }

  async isMergePending(taskId: string): Promise<boolean> {
    if (this.mergeActive.has(taskId)
      || this.mergeQueue.includes(taskId)
      || this.capacityDeferredMergeTaskIds.has(taskId)) return true;

    /*
    FNXC:WorkspaceMergeDispatch 2026-08-15-12:00:
    A remote engine's dispatch lease is invisible to queue-local state. An
    unreadable durable probe is conservatively pending, never permission to
    re-enqueue or reclaim workspace work that another node may be landing.
    */
    const inspect = (this.runtime.getTaskStore() as Partial<TaskStore>).inspectWorkspaceLeases;
    if (typeof inspect !== "function") return false;
    try {
      const leases = await inspect.call(this.runtime.getTaskStore(), { taskId });
      const now = new Date().toISOString();
      return leases.some((lease) => lease.kind === "merge-dispatch" && lease.status === "held" && lease.expiresAt > now);
    } catch {
      return true;
    }
  }

  /**
   * Start the engine: initialize the runtime and all auxiliary subsystems.
   */
  async start(): Promise<void> {
    if (this.started) {
      return;
    }

    /*
    FNXC:EngineShutdown 2026-07-17-16:35:
    stop() is a hard lifecycle boundary: public merge requests must remain
    rejected after it settles. Reset the shutdown guard only when a subsequent
    start begins a new lifecycle, never at the end of stop().
    */
    this.shuttingDown = false;

    // 1. Start the core runtime (TaskStore, Scheduler, Executor, Triage, etc.)
    await this.runtime.start();

    await deliverPostgresMigrationNoticeIfNeeded({
      messageStore: this.runtime.getMessageStore(),
      version: this.options.cliPackageVersion,
      log: runtimeLog,
    });

    const store = this.runtime.getTaskStore();
    /*
    FNXC:ProjectRuntimeOff 2026-11-07-15:56:
    First act after the TaskStore exists: resolve the persisted runtime gate and push it into the
    runtime, so a disabled project never arms a lane and this engine never runs the startup board
    replay below. One extra settings read at boot is the price of a gate that precedes every read.
    */
    this.laneGate.apply(isProjectRuntimeEnabled(await store.getSettings()));
    /*
    FNXC:ProjectRuntimeOff 2026-11-07-15:56:
    Pushed to the runtime so ONE decision governs both lane registries. Reached as an optional call
    for the same reason `getExecutor?.()?.setOnExecutorLogFlushed?.()` already is: the engine binds a
    runtime built by a host that may predate the method, and a duck-typed runtime shim must not turn a
    telemetry/lifecycle handoff into a startup crash. A real `InProcessRuntime` always answers.
    */
    this.runtime.setRuntimeEnabled?.(this.laneGate.isEnabled());
    /*
    FNXC:SpecDrift 2026-08-10-09:36:
    The startup and live-event reconciler must receive the shared store repository rather than an
    inline latest-report snapshot. Full append-only history preserves re-locked divergence, while
    the report identity fence intentionally cannot detect an incorrect alignment value.
    */
    this.specDriftReconciler = new SpecDriftReconciler(createStoreSpecDriftRepository(store, async (taskId, report) => { await publishPersistedMissionFeatureAlignment(store, taskId, report); }));
    /*
    FNXC:SpecDrift 2026-08-09-18:32:
    Startup repair alone leaves a long-running engine blind to direct task mutations and workflow
    moves. Subscribe once at the runtime boundary; the reconciler coalesces bursts and its report
    insert fence prevents this listener from turning task:updated into a feedback loop.
    */
    this.specDriftTaskMutationHandler = (event: Task | { task?: Task }) => {
      const task = "id" in event ? event : event.task;
      if (task?.id) this.specDriftReconciler?.enqueue(task.id);
    };
    store.on("task:created", this.specDriftTaskMutationHandler);
    store.on("task:updated", this.specDriftTaskMutationHandler);
    store.on("task:moved", this.specDriftTaskMutationHandler);
    /*
    FNXC:SpecDrift 2026-08-23-06:25:
    Startup replay is live-task-only. Deleted/historical cards cannot act on drift, and
    replaying them consumes planning-lock sessions during restart; unarchive emits
    task:updated, so a returning card still enters through the subscriptions above.
    */
    /*
    FNXC:AdmissionClaimReadLogFree 2026-10-12-08:05 (memory: the read behind the supervised restarts):
    Startup replay enqueues task IDS only, but `slim` with derivation left on still SELECTs `log` — so the
    boot path paid a full 125 MB / ~496 000-entry parse of a column it never reads, on a path that runs on
    every supervised restart. Derivation is off and the column is dropped, which is exactly what a
    id-only consumer should ask for.
    */
    /*
    FNXC:ProjectRuntimeOff 2026-11-07-15:56:
    The startup replay is a whole-board read, so it stays behind the runtime gate. An operator who
    switches the runtime back on re-arms it through `applyRuntimeGate`.
    */
    if (this.laneGate.isEnabled()) {
      for (const task of await store.listTasks({ slim: true, derive: false, excludeLog: true })) {
        this.specDriftReconciler.enqueue(task.id);
      }
    }
    const cwd = this.config.workingDirectory;
    /*
    FNXC:ProjectRuntimeOff 2026-11-07-15:56:
    The gate was already resolved (and pushed into the runtime) directly after the TaskStore
    appeared; this is the settings object the rest of startup consumes.
    */
    const settings = await store.getSettings();
    const migrationNotice = settings.sqliteMigrationNotice;
    void deliverPostgresMigrationCompleteNoticeIfNeeded({
      messageStore: this.runtime.getMessageStore(),
      notice: migrationNotice,
      projectId: this.config.projectId,
      deliveredAt: settings.postgresMigrationInboxMessageSentAt,
      markDelivered: migrationNotice
        ? async (inboxMessageSentAt) => {
            await store.updateSettings({ postgresMigrationInboxMessageSentAt: inboxMessageSentAt });
          }
        : undefined,
      log: runtimeLog,
    });

    /*
     * FNXC:BackendFlip 2026-06-26-15:30:
     * Wrap the research subsystem init in try/catch so the engine degrades
     * gracefully (no research dispatcher) if getResearchStore() genuinely fails,
     * instead of failing the whole engine start — the same pattern used for
     * MissionStore in InProcessRuntime.start(). Keeps `fn serve` / boot smoke
     * booting even when the research store is unavailable.
     *
     * FNXC:ResearchStore 2026-06-28-11:30:
     * Research run EXECUTION now runs in BOTH backends. getResearchStore() returns
     * the sync EventEmitter ResearchStore (SQLite) or the PG-backed AsyncResearchStore;
     * the orchestrator/dispatcher take the `ResearchStore | AsyncResearchStore` union
     * and await every store call, so a queued run advances queued→running→
     * completed/failed and persists in PG mode. The prior instanceof gate that
     * disabled the orchestrator in PG mode is removed.
     */
    if (typeof (store as { getResearchStore?: () => unknown }).getResearchStore === "function") {
      try {
        const researchStore = store.getResearchStore();
        const registry = new ResearchProviderRegistry(settings, cwd);
        const providers = registry.getAvailableProviders()
          .map((type) => registry.getProvider(type))
          .filter((provider): provider is NonNullable<typeof provider> => Boolean(provider));
        const synthesisProvider = registry.getProvider("llm-synthesis") as ({
          synthesize?: (
            request: ResearchSynthesisRequest,
            modelSelection: { provider?: string; modelId?: string },
            signal?: AbortSignal,
          ) => Promise<ResearchSynthesisResult>;
        } | undefined);
        const synthesisRunner = typeof synthesisProvider?.synthesize === "function"
          ? (request: ResearchSynthesisRequest, _modelSettings: ResearchModelSettings, signal?: AbortSignal) => synthesisProvider.synthesize!(request, {
            provider: settings.researchGlobalDefaults?.synthesisProvider ?? settings.defaultProvider,
            modelId: settings.researchGlobalDefaults?.synthesisModelId ?? settings.defaultModelId,
          }, signal)
          : undefined;
        const layer = store.getAsyncLayer();
        this.researchOrchestrator = new ResearchOrchestrator({
          store: researchStore,
          stepRunner: new ResearchStepRunner({ providers, synthesisRunner }),
          maxConcurrentRuns: settings.researchMaxConcurrentRuns ?? 3,
          ...(layer ? { recallCaptureWriter: createRecallCaptureWriter({ layer, logger: runtimeLog }) } : {}),
        });
        this.researchDispatcher = new ResearchRunDispatcher({
          store: researchStore,
          orchestrator: this.researchOrchestrator,
        });
        this.laneGate.register({
          name: "research-dispatcher",
          arm: () => this.researchDispatcher?.start(),
          disarm: () => this.researchDispatcher?.stop(),
        });
      } catch (rsErr) {
        runtimeLog.warn(
          `Research subsystem unavailable (${
            store.isBackendMode?.() ? "backend mode" : "init error"
          }); research dispatcher disabled:`,
          rsErr instanceof Error ? rsErr.message : rsErr,
        );
      }
    }

    /*
    FNXC:RemoteAccess 2026-08-31-07:08:
    The tunnel is NOT owned here any more (see remote-tunnel-service.ts). The engine only asks the
    process-lifetime service to restore one if the persisted lifecycle markers say a tunnel was up;
    when the tunnel is already running — the normal case after an engine restart — that is a no-op.
    */
    try {
      await this.remoteTunnelService().restoreIfNeeded(store);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.remoteTunnelService().setRestoreDiagnostics("failed", "restore_start_failed", null, message);
      runtimeLog.warn(`Remote tunnel restore evaluation failed (continuing startup): ${message}`);
    }

    // FN-7511: Initialize the records-only planner-overseer monitor and start
    // its bounded, gated poll over in-flight tasks.
    this.plannerOverseer = new PlannerOverseerMonitor({
      store,
      // FN-7551: emit one deduped `overseer:intervention` observation entry
      // through the FN-7520 façade for each real observation the monitor
      // records, using the real TaskStore. Best-effort — never throws (the
      // monitor already swallows callback errors around `onObservation`).
      onObservation: (observation) => this.emitOverseerObservationDeduped(store, observation),
    });
    // FN-7512: bounded autonomous-recovery dispatcher, wired to the existing
    // steering-comment API + store retry/re-enqueue path only — no new
    // session/tool/merge channel. Ticked from the same poll as the FN-7511
    // observer, guarded to the "autonomous" effective level there.
    this.plannerRecoveryController = new PlannerRecoveryController({
      snapshotProvider: this.plannerOverseer,
      handlers: this.buildPlannerRecoveryHandlers(store),
      // RUFU-586: the durable per-reason steering budget. Wired here and nowhere else, so the one dispatcher
      // that posts instructions is the one that asks permission first.
      steeringLedger: new TaskStorePlannerSteeringLedger(store),
    });
    // FNXC:PlannerOversight 2026-07-13-23:05: session advisor (transcript review) alongside lifecycle supervisor.
    this.sessionAdvisor = this.buildSessionAdvisorService(store);
    try {
      this.runtime.getExecutor?.()?.setOnExecutorLogFlushed?.((taskId, entries) => {
        this.notifySessionAdvisorLogDelta(taskId, entries);
      });
    } catch {
      /* executor may not expose the setter on older shims */
    }
    this.laneGate.register({
      name: "planner-overseer-poll",
      arm: () => this.startPlannerOverseerPoll(store),
      disarm: () => this.stopPlannerOverseerPoll(),
    });

    // 2. Initialize PrMonitor + PrCommentHandler
    this.prMonitor = new PrMonitor();
    this.prCommentHandler = new PrCommentHandler(store);
    this.prMonitor.onNewComments((taskId, prInfo, comments) =>
      this.prCommentHandler!.handleNewComments(taskId, prInfo, comments),
    );
    this.runtime.configurePrMonitoring({
      prMonitor: this.prMonitor,
      onClosedPrFeedback: (taskId, prInfo, comments) =>
        this.prCommentHandler!.createFollowUpTask(taskId, prInfo, comments),
    });

    // 2b. Node-agnostic GitHub reconcile (U4). Started HERE in the runtime layer,
    // NOT in scheduler.ts (R20 invariant: the scheduler stays PR-ignorant). The
    // reconciler keys on active PR entities, fires generic external-event hold
    // releases, and persists audit on error. Only runs when the CLI injected the
    // probe/deep-fetch ops.
    if (this.options.prReconcileGithubOps) {
      this.prReconciler = new PrReconciler({
        store,
        ops: this.options.prReconcileGithubOps,
        releaseAwaitingChecks: async (taskId, prEntityId, expectedHeadOid) => {
          await store.releaseAwaitingPrChecksIfCurrentHead(taskId, prEntityId, expectedHeadOid);
        },
        onMergedCurrentHead: async (entity, result) =>
          this.reconcileExternallyMergedCurrentHead(entity, result),
      });
      this.runtime.getSelfHealingManager()?.setFreshExternalPrReconciler(async () =>
        (await this.prReconciler?.reconcileAllOnce() ?? []).length,
      );
      this.laneGate.register({
        name: "pr-reconciler",
        arm: () => this.prReconciler?.start(),
        disarm: () => this.prReconciler?.stopAll(),
      });
    }

    /*
    FNXC:FasterStartup 2026-07-14-23:55:
    Route-critical path constructs AutomationStore/CronRunner and wires merge
    listeners so createServer closures bind real subsystems. Notifiers, OAuth
    (refresh-before-monitor order preserved), automation schedule syncs, and
    startupMergeSweep run in the background so ensureEngine returns sooner.
    Do not reintroduce a timed race that hands createServer an undefined engine.
    */
    const engineStartT0 = Date.now();

    // 3. Construct notification services (start deferred — see startDeferredStartupWork)
    let deferredAgentNameResolver: ((agentId: string) => Promise<string | null>) | undefined;
    if (!this.options.skipNotifier) {
      const agentStore = this.runtime.getAgentStore();
      deferredAgentNameResolver = agentStore
        ? async (agentId: string): Promise<string | null> => {
          const agent = await agentStore.getAgent(agentId);
          const name = typeof agent?.name === "string" ? agent.name.trim() : "";
          return name.length > 0 ? name : null;
        }
        : undefined;

      this.notificationService = new NotificationService(store, {
        projectId: this.options.projectId,
        ntfyBaseUrl: this.options.ntfyBaseUrl,
        messageStore: this.runtime.getMessageStore(),
        agentNameResolver: deferredAgentNameResolver,
      });
      const authStorage = createFusionAuthStorage();
      this.authStorage = authStorage;
      // Backward-compatibility shim for gridlock notifications (started in deferred work).
      this.notifier = new NtfyNotifier(
        store,
        {
          projectId: this.options.projectId,
          ntfyBaseUrl: this.options.ntfyBaseUrl,
          agentNameResolver: deferredAgentNameResolver,
        },
        this.notificationService,
      );
    }

    this.gridlockDetector = new GridlockDetector(store, {
      agentStore: this.runtime.getAgentStore(),
      onGridlock: (event) => this.notifier?.notifyGridlock(event),
      onGridlockCleared: () => this.notifier?.notifyGridlock(null),
    });
    this.laneGate.register({
      name: "gridlock-detector",
      arm: () => this.gridlockDetector?.start(),
      disarm: () => this.gridlockDetector?.stop(),
    });

    // 4. Initialize AutomationStore + CronRunner (syncs deferred)
    this.setAutomationSubsystemHealth(
      "initializing",
      "Initializing AutomationStore and CronRunner",
    );
    let coreAutomationModule: typeof import("@fusion/core") | undefined;
    try {
      coreAutomationModule = await import("@fusion/core");
      const { AutomationStore } = coreAutomationModule;
      // FNXC:PhysicalDeleteSqliteClass 2026-06-26-14:05:
      // Propagate the backend mode (asyncLayer) from the owning TaskStore so
      // AutomationStore does not construct a SQLite file under PostgreSQL. The
      // `?? undefined` coerces the `AsyncDataLayer | null` to the optional
      // option shape (null would be a type error; undefined = "not provided").
      const automationLayer = store.getAsyncLayer();
      if (!automationLayer) throw new Error("ProjectEngine AutomationStore requires the project PostgreSQL AsyncDataLayer");
      /* FNXC:PostgresSatelliteCutover 2026-07-14-17:30: Engine automation schedules share the authoritative project PostgreSQL layer. */
      this.automationStore = new AutomationStore(cwd, { asyncLayer: automationLayer });
      await this.automationStore.init();

      const aiPromptExecutor = await createAiPromptExecutor(cwd, store);
      this.cronRunner = new CronRunner(store, this.automationStore, {
        aiPromptExecutor,
        onScheduleRunProcessed: this.buildInsightRunHandler(cwd),
        workingDirectory: cwd,
        projectId: this.config.projectId,
        scope: "project", // Project-scoped execution — global schedules run separately
      });

      /*
      FNXC:FasterStartup 2026-07-15-00:40:
      Do not start CronRunner until deferred automation schedule syncs finish.
      start() ticks immediately; running it before sync can fire one overdue
      schedule with stale settings from the previous process (Greptile P1).
      */
      this.setAutomationSubsystemHealth(
        "initializing",
        "AutomationStore ready; CronRunner starts after schedule sync",
      );
      runtimeLog.log("AutomationStore initialized; CronRunner start deferred until schedule sync");
    } catch (err) {
      // Non-fatal — automations are optional
      const { message, detail } = formatErrorDetails(err);
      this.cronRunner = undefined;
      this.automationStore = undefined;
      this.setAutomationSubsystemHealth(
        "degraded",
        `AutomationStore/CronRunner initialization failed: ${message}`,
      );
      runtimeLog.error(
        `AutomationStore/CronRunner initialization failed (continuing without automations):\n${detail}`,
      );
    }

    // 5. Wire settings event listeners
    this.wireSettingsListeners(store);
    /*
    FNXC:VerificationConcurrency 2026-07-15-08:20:
    Apply maxConcurrentVerifications once at start (and on settings:updated) so verification
    slots do not re-race last-writer-wins on every fn_run_verification / merge command.

    FNXC:VerificationConcurrency 2026-07-15-09:05:
    Register per-project so multi-engine hosts take the MIN of all caps (most restrictive wins).
    */
    registerProjectVerificationLimit(this.config.projectId, settings.maxConcurrentVerifications ?? 1);
    /*
    FNXC:VerificationResourceBound 2026-09-10-12:13:
    Register this project's resource-bound profile beside the count cap so a shared host resolves
    the most conservative bound across all in-process projects, and a project that DISABLES its
    bound never unbinds a sibling project that asked for one (a bound only holds while every
    concurrent heavy spawn is bound).
    */
    registerProjectVerificationResourceProfile(
      this.config.projectId,
      verificationResourceProfileFromMergedSettings(verificationResourceBoundFromSettings(settings), getHostCoreCount()),
    );

    // 6. Wire auto-merge on task:moved and task:updated pause interruptions
    this.wireAutoMerge(store, cwd);
    this.wireTaskPauseMergeInterruption(store);
    this.wireAutostashOrphanRecovery(store);

    /*
    FNXC:FasterStartup 2026-07-15-00:20:
    Clear crash-leftover merging/merging-pr statuses on the critical path so
    manual merge is not blocked while deferred work finishes. Auto-merge enqueue
    stays deferred (pause-aware) after the engine handle is returnable.
    */
    const statusClearT0 = Date.now();
    await this.clearStaleMergingStatuses(store);
    runtimeLog.log(`ProjectEngine stale merging status clear: ${Date.now() - statusClearT0}ms`);

    // 7–9. Deferred: notifiers/OAuth (ordered), automation syncs, merge enqueue
    const deferredGeneration = this.startupGeneration;
    this.laneGate.register({
      name: "deferred-startup-work",
      arm: () => {
        void this.startDeferredStartupWork(store, coreAutomationModule, deferredGeneration).catch((err) => {
          if (this.shuttingDown || this.startupGeneration !== deferredGeneration) return;
          const message = err instanceof Error ? err.message : String(err);
          runtimeLog.error(`Deferred ProjectEngine startup work failed: ${message}`);
        });
      },
      // Deferred work is a one-shot startup pass; it has nothing to unwind.
      disarm: () => undefined,
    });

    // 8. Start periodic merge retry sweep (does not require merge enqueue to have finished)
    this.laneGate.register({
      name: "merge-retry-sweep",
      arm: () => this.scheduleMergeRetry(store),
      disarm: () => {
        if (this.mergeRetryTimer) clearTimeout(this.mergeRetryTimer);
        this.mergeRetryTimer = null;
      },
    });
    this.laneGate.register({
      name: "merge-active-reconcile",
      arm: () => this.scheduleMergeActiveReconciliation(settings.maintenanceIntervalMs ?? 900_000),
      disarm: () => {
        if (this.mergeActiveReconcileTimer) clearInterval(this.mergeActiveReconcileTimer);
        this.mergeActiveReconcileTimer = null;
      },
    });

    // 9. Startup + periodic stale autostash sweeps (independent of autoMerge)
    this.laneGate.register({
      name: "stale-autostash-sweep",
      arm: () => {
        void this.runStaleAutostashSweep(store, "startup");
        this.scheduleStaleAutostashSweep(store);
      },
      disarm: () => {
        if (this.autostashSweepTimer) clearTimeout(this.autostashSweepTimer);
        this.autostashSweepTimer = null;
      },
    });

    this.started = true;
    runtimeLog.log(
      `ProjectEngine started for ${this.config.projectId} (critical path ${Date.now() - engineStartT0}ms; deferred work in background)`,
    );
  }

  /**
   * Non-route-critical startup work. Runs after the engine handle is returnable.
   * OAuth refresh must still complete before the expiry monitor's first check.
   * Aborts cleanly when stop() sets shuttingDown.
   */
  private deferredStartupAborted(generation: number): boolean {
    return this.shuttingDown || this.startupGeneration !== generation;
  }

  private async startDeferredStartupWork(
    store: TaskStore,
    coreAutomationModule: typeof import("@fusion/core") | undefined,
    generation: number,
  ): Promise<void> {
    if (this.deferredStartupAborted(generation)) return;
    const t0 = Date.now();

    /*
    FNXC:FasterStartup 2026-07-15-00:40:
    Isolate notifier/OAuth failures so automation schedule sync and merge
    enqueue still run (Greptile: one reject must not skip reconciliation).
    OAuth refresh still precedes expiry monitor inside the try block.
    */
    if (!this.options.skipNotifier && this.notificationService && this.authStorage) {
      try {
        const notifiersT0 = Date.now();
        await this.notificationService.start();
        if (this.deferredStartupAborted(generation)) return;
        const oauthAlertState = new OAuthAlertStateStore({
          statePath: getFusionOAuthAlertStatePath(),
        });
        /*
        FNXC:ClaudeOAuth 2026-07-05-00:00 / 2026-07-08-12:10 / FNXC:FasterStartup 2026-07-14-23:55:
        FN-7574: proactively refresh OAuth before expiry. Refresh scheduler still
        starts BEFORE OAuthExpiryMonitor so a stale-but-refreshable token does not
        fire a false "OAuth token expired" ntfy on restart. Only the await moved
        off the ensureEngine critical path — relative order is unchanged.
        */
        this.oauthRefreshScheduler = new OAuthRefreshScheduler({ authStorage: this.authStorage });
        await this.oauthRefreshScheduler.start();
        if (this.deferredStartupAborted(generation)) return;
        this.oauthExpiryMonitor = new OAuthExpiryMonitor({
          authStorage: this.authStorage,
          notificationService: this.notificationService,
          alertState: oauthAlertState,
          /*
          FNXC:OAuthAlarmEvidence 2026-11-08-01:02 (RUFU-498):
          The expiry monitor may only notify for a provider some resolvable model lane still
          uses: an expired leftover credential of a retired provider (measured:
          `anthropic-subscription` on a 24-project host with zero anthropic selections) fired
          recurring `oauth-token-expired` pushes forever and helped produce a false diagnosis
          (RUFU-497). Per-engine gate = global settings UNION this project's tiers (settings,
          durable agents, non-terminal task lane fields, workflow lane values) through the one
          core collector. On a multi-project host the union across engines carries the
          host-wide invariant: the engine of the referencing project still alerts the shared
          channel, and a provider referenced nowhere silences every engine. Cached at the
          monitor interval (default 5 min, so at most one scan per tick); any scan error
          caches null and the predicate answers true (fail-open = today's always-notify).
          */
          isProviderReferenced: this.createLaneReferencedPredicate(),
        });
        await this.oauthExpiryMonitor.start();
        if (this.deferredStartupAborted(generation)) return;
        this.oauthValidityLogger = new OAuthValidityLogger({
          authStorage: this.authStorage,
          alertState: oauthAlertState,
        });
        await this.oauthValidityLogger.start();
        if (this.deferredStartupAborted(generation)) return;
        if (this.notifier) {
          await this.notifier.start();
        }
        runtimeLog.log(`ProjectEngine deferred notifiers+oauth: ${Date.now() - notifiersT0}ms`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        runtimeLog.error(`Deferred notifiers/OAuth failed (continuing automation/merge startup): ${message}`);
      }
    }

    if (this.deferredStartupAborted(generation)) return;

    if (this.automationStore && coreAutomationModule) {
      const syncT0 = Date.now();
      const settings = await store.getSettings();
      if (this.deferredStartupAborted(generation)) return;
      const startupSyncFailures: string[] = [];

      if (typeof coreAutomationModule.syncInsightExtractionAutomation === "function") {
        try {
          await coreAutomationModule.syncInsightExtractionAutomation(this.automationStore, settings);
        } catch (err) {
          const { message, detail } = formatErrorDetails(err);
          startupSyncFailures.push(`insight extraction: ${message}`);
          runtimeLog.warn(`Insight extraction automation startup sync failed:\n${detail}`);
        }
      } else {
        runtimeLog.warn("syncInsightExtractionAutomation is unavailable; skipping startup sync");
      }

      if (this.deferredStartupAborted(generation)) return;

      if (typeof coreAutomationModule.syncAutoSummarizeAutomation === "function") {
        try {
          await coreAutomationModule.syncAutoSummarizeAutomation(this.automationStore, settings);
        } catch (err) {
          const { message, detail } = formatErrorDetails(err);
          startupSyncFailures.push(`auto-summarize: ${message}`);
          runtimeLog.warn(`Auto-summarize automation startup sync failed:\n${detail}`);
        }
      } else {
        runtimeLog.warn("syncAutoSummarizeAutomation is unavailable; skipping startup sync");
      }

      if (this.deferredStartupAborted(generation)) return;

      if (typeof coreAutomationModule.syncMemoryDreamsAutomation === "function") {
        try {
          await coreAutomationModule.syncMemoryDreamsAutomation(this.automationStore, settings);
        } catch (err) {
          const { message, detail } = formatErrorDetails(err);
          startupSyncFailures.push(`memory dreams: ${message}`);
          runtimeLog.warn(`Memory dreams automation startup sync failed:\n${detail}`);
        }
      } else {
        runtimeLog.warn("syncMemoryDreamsAutomation is unavailable; skipping startup sync");
      }

      if (this.deferredStartupAborted(generation)) return;

      if (typeof coreAutomationModule.syncScheduledEvalBatchAutomation === "function") {
        try {
          await coreAutomationModule.syncScheduledEvalBatchAutomation(this.automationStore, settings);
        } catch (err) {
          const { message, detail } = formatErrorDetails(err);
          startupSyncFailures.push(`scheduled eval: ${message}`);
          runtimeLog.warn(`Scheduled eval automation startup sync failed:\n${detail}`);
        }
      } else {
        runtimeLog.warn("syncScheduledEvalBatchAutomation is unavailable; skipping startup sync");
      }

      if (this.deferredStartupAborted(generation)) return;

      // Start CronRunner only after schedule sync so the first tick is not stale.
      if (this.cronRunner && !this.deferredStartupAborted(generation)) {
        this.cronRunner.start();
        runtimeLog.log("CronRunner started after schedule sync");
      }

      if (startupSyncFailures.length > 0) {
        this.setAutomationSubsystemHealth(
          "degraded",
          `CronRunner started with startup sync warnings: ${startupSyncFailures.join("; ")}`,
        );
      } else {
        this.setAutomationSubsystemHealth(
          "ready",
          "CronRunner initialized and startup automation sync completed",
        );
      }
      runtimeLog.log(`ProjectEngine deferred automation syncs: ${Date.now() - syncT0}ms`);
    } else if (this.cronRunner && !this.deferredStartupAborted(generation)) {
      // No sync module/store — still start the runner so schedules are not stuck offline.
      this.cronRunner.start();
      this.setAutomationSubsystemHealth("ready", "CronRunner started without schedule sync module");
    }

    if (this.deferredStartupAborted(generation)) return;

    const mergeT0 = Date.now();
    await this.startupMergeEnqueue(store);
    if (this.deferredStartupAborted(generation)) return;
    runtimeLog.log(
      `ProjectEngine deferred mergeEnqueue: ${Date.now() - mergeT0}ms (total deferred ${Date.now() - t0}ms)`,
    );
  }

  /*
  FNXC:MergeDrainOnStop 2026-11-27-21:05:
  Witnesses of a merge pass this process is still running. Three fields carry the fact and none of them
  alone is the whole truth: `mergeBodyInFlight` is the merge body promise itself (cleared at its settle),
  `activeMergeTaskId` is this process's own merge, and `coordinatorAdmittedMergeTaskIds` is the set the
  coordinator admitted. Only the PROMISE is something a stop can actually wait for, so it is the sole
  gate on the drain: a caller that set the id fields without launching a body has no async work to
  settle, and an unconditional wait there would park every `engine.stop()` in a unit test for the whole
  budget. The id witnesses stay for naming what was abandoned.
  */
  private inFlightMergeTaskIds(): string[] {
    const ids = new Set<string>(this.coordinatorAdmittedMergeTaskIds);
    if (this.activeMergeTaskId) ids.add(this.activeMergeTaskId);
    return [...ids];
  }

  /**
   * Gracefully stop the engine and all subsystems.
   *
   * If a merge is currently running, its abort signal is triggered before the
   * active merge session is disposed so merge pipeline checkpoints can exit
   * promptly without continuing git/verification work after shutdown starts.
   */
  async stop(options?: RuntimeStopOptions): Promise<void> {
    /*
    FNXC:IsolationTransitionBlockers 2026-10-15-00:02 (RUFU-328):
    `options` exists so a child process asked to stop by an isolation transition can forward the drain
    budget that transition already paid for. The budget has to travel through THIS method rather than
    straight to the runtime: `stop()` aborts merges, releases deferred merges, and stops every subsystem
    before it reaches `runtime.stop()`, and a worker that skipped straight to the runtime would tear the
    process down in a different order than every other stop path.
    */
    /*
    FNXC:FasterStartup 2026-07-15-00:20:
    Always raise shuttingDown first so deferred startup work (OAuth, automation
    sync, merge enqueue) observes the flag even if start() has not flipped
    started yet — prevents unhandled post-stop side effects on fast recycle.
    */
    this.shuttingDown = true;
    this.startupGeneration += 1;
    this.specDriftReconciler?.stop();
    this.specDriftReconciler = undefined;

    // FNXC:VerificationConcurrency 2026-07-15-09:05: Drop this project's cap so it no longer pins process min.
    unregisterProjectVerificationLimit(this.config.projectId);
    // FNXC:VerificationResourceBound 2026-09-10-12:13: Drop this project's resource profile so it no longer constrains sibling projects.
    unregisterProjectVerificationResourceProfile(this.config.projectId);
    this.unregisterMergeAdmissionProvider?.();
    this.unregisterMergeAdmissionProvider = undefined;
    // Stop merge retry timer
    if (this.mergeRetryTimer) {
      clearTimeout(this.mergeRetryTimer);
      this.mergeRetryTimer = null;
    }
    for (const timer of this.prMergeRetryTimers.values()) clearTimeout(timer);
    this.prMergeRetryTimers.clear();
    if (this.autostashSweepTimer) {
      clearTimeout(this.autostashSweepTimer);
      this.autostashSweepTimer = null;
    }
    if (this.mergeActiveReconcileTimer) {
      clearInterval(this.mergeActiveReconcileTimer);
      this.mergeActiveReconcileTimer = null;
    }
    for (const timer of this.workspaceBusyReenqueueTimers) {
      clearTimeout(timer);
    }
    this.workspaceBusyReenqueueTimers.clear();
    for (const [taskId, deferred] of this.capacityDeferredMerges) {
      clearTimeout(deferred.timer);
      for (const resolver of deferred.resolvers) {
        resolver.reject(new Error(`Engine shutting down — deferred merge for ${taskId} aborted`));
      }
    }
    this.capacityDeferredMerges.clear();
    this.capacityDeferredMergeTaskIds.clear();
    this.capacityDeferredMergeReasons.clear();
    /*
    FNXC:PumpGuardOwnership 2026-12-02-10:40 (RUFU-593):
    The merge drain's claim must not survive the lifecycle boundary either. `reset()` aborts the active
    handle first — consistent with everything else `stop()` already does to in-flight merges — so a drain
    wedged on an await the abort cannot reach loses its write authority along with the guard, and the first
    drain after a restart is not silently dropped by an owner this stop() abandoned. Same repair as the
    triage poll and the schedule pass: the guard's `reset()` existed and no production path called it.
    */
    this.mergeDrainGuard.reset();
    this.stopPlannerOverseerPoll();

    /*
    FNXC:FasterStartup 2026-07-15-00:40:
    Even when start() never flipped started (partial/failed start), stop any
    critical-path timers already running (gridlock, cron) so abandon/stop does
    not leak intervals (Greptile partial-start cleanup).
    */
    if (!this.started) {
      try {
        this.gridlockDetector?.stop();
        this.cronRunner?.stop();
        this.oauthExpiryMonitor?.stop();
        this.oauthRefreshScheduler?.stop();
        this.oauthValidityLogger?.stop();
        this.notificationService?.stop();
        this.notifier?.stop();
        this.setAutomationSubsystemHealth("not-initialized", "Automation subsystem stopped (partial start)");
      } catch {
        // Best-effort partial cleanup
      }
      return;
    }

    /*
    FNXC:MergeDrainOnStop 2026-11-27-21:05 (operator-approved 2026-11-27):
    Give an in-flight merge pass a bounded chance to settle BEFORE its abort signal exists, so a
    redeploy stops destroying reviewed merge work. A stop on this host lands 58 times in 14 days and
    reaches `Stopped` in 1-3 s, while a merge pass takes p50 ~39 min; the only episode resumer needs
    two recorded approvals on an unmoved trunk, so a pass killed at its first approval lost it.

    `options.drainMs` is authoritative when the caller already charged a budget (RUFU-328), including
    `0`, so an isolation transition that has already spent its grace is never made to wait twice.
    Anything still in flight when the budget is spent is aborted exactly as before — the drain may
    delay the abort, it may never cancel it, and `MAX_MERGE_DRAIN_BUDGET_MS` keeps the whole wait
    inside the unit's `TimeoutStopUSec` so a slow drain can never become a SIGKILL.
    */
    const mergeDrainBudgetMs =
      options?.drainMs !== undefined
        ? resolveMergeDrainBudgetMs(options.drainMs)
        : resolveMergeDrainBudgetMs(process.env.FUSION_MERGE_DRAIN_BUDGET_MS);
    if (mergeDrainBudgetMs > 0) {
      const drained = await waitForMergeSettle({
        budgetMs: mergeDrainBudgetMs,
        /*
        One predicate decides both whether there is anything to wait for and what it is called, so the
        gate and the name can never disagree. A body promise with no id witness still counts as work:
        it is named by a sentinel rather than reported as an empty, already-settled lane.
        */
        inFlightTaskIds: () => {
          if (this.mergeBodyInFlight === null) return [];
          const ids = this.inFlightMergeTaskIds();
          return ids.length ? ids : [MERGE_BODY_SENTINEL_ID];
        },
      });
      const observed = drained.observedTaskIds.join(", ") || MERGE_BODY_SENTINEL_ID;
      if (drained.settled) {
        runtimeLog.log(
          `[merge] stop: in-flight merge ${observed} settled after ${drained.waitedMs}ms of ${drained.budgetMs}ms budget`,
        );
      } else {
        runtimeLog.warn(
          `[merge] stop: in-flight merge ${drained.abandonedTaskIds.join(", ") || observed} did not settle within ${drained.budgetMs}ms (waited ${drained.waitedMs}ms) — aborting it as before`,
        );
      }
    }

    // Abort active/pending merge work before tearing down sessions.
    this.mergeAbortController?.abort();
    this.mergeAbortController = null;
    this.activeMergeTaskId = null;
    this.activeMergeStartedAtMs = null;
    this.mergeBodyInFlight = null;
    this.pausedReviewTaskIds.clear();

    const queuedTaskIds = [...this.mergeQueue];
    this.mergeQueue.length = 0;
    for (const queuedTaskId of queuedTaskIds) {
      this.clearMergeActive(queuedTaskId);
    }

    // Terminate active merge session
    if (this.activeMergeSession) {
      this.activeMergeSession.dispose();
      this.activeMergeSession = null;
    }

    // Reject any pending manual merge promises (every waiter per task)
    for (const [taskId, resolvers] of this.manualMergeResolvers) {
      for (const resolver of resolvers) {
        resolver.reject(new Error(`Engine shutting down — merge for ${taskId} aborted`));
      }
    }
    this.manualMergeResolvers.clear();

    // Remove event listeners
    try {
      const store = this.runtime.getTaskStore();
      for (const handler of this.settingsHandlers) {
        store.off("settings:updated", handler);
      }
      if (this.taskMovedHandler) {
        store.off("task:moved", this.taskMovedHandler);
      }
      if (this.taskUpdatedHandler) {
        store.off("task:updated", this.taskUpdatedHandler);
      }
      if (this.taskDeletedHandler) {
        store.off("task:deleted", this.taskDeletedHandler);
      }
      if (this.specDriftTaskMutationHandler) {
        store.off("task:created", this.specDriftTaskMutationHandler);
        store.off("task:updated", this.specDriftTaskMutationHandler);
        store.off("task:moved", this.specDriftTaskMutationHandler);
      }
      if (this.autostashOrphansHandler) {
        store.off("merger:autostashOrphans", this.autostashOrphansHandler as any);
      }
    } catch {
      // Store may not be initialized if start() failed partway
    }

    // Stop auxiliary subsystems
    this.prReconciler?.stopAll();
    this.prReconciler = undefined;
    this.oauthExpiryMonitor?.stop();
    this.oauthRefreshScheduler?.stop();
    this.oauthValidityLogger?.stop();
    this.notificationService?.stop();
    this.notifier?.stop();
    this.gridlockDetector?.stop();
    this.cronRunner?.stop();
    this.setAutomationSubsystemHealth("not-initialized", "Automation subsystem stopped");
    await this.researchDispatcher?.stop();
    this.researchDispatcher = undefined;
    this.researchOrchestrator = undefined;

    /*
    FNXC:RemoteAccess 2026-08-31-07:08:
    DELIBERATELY NO TUNNEL TEARDOWN HERE. This method runs for "Stop engine", "Restart engine" and
    ProjectEngineManager.pauseProject — operator actions that must leave remote access up, because the
    tunnel is how the operator reaches this box to undo them. Real process shutdown stops the tunnel
    from ProjectEngineManager.stopAll() instead, via shutdownRemoteTunnelService().
    */

    // Stop the core runtime (Triage, Scheduler, Executor, etc.)
    await this.runtime.stop(options);

    this.started = false;
    runtimeLog.log(`ProjectEngine stopped for ${this.config.projectId}`);
  }

  /** Stop new lifecycle admission while allowing active work to finish. */
  beginDrain(): void {
    this.shuttingDown = true;
    this.runtime.beginDrain();
  }

  // ── Public accessors ──

  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * Whether this project's engine runtime is loaded. Dashboard READ routes never consult it:
   * the TaskStore behind `getTaskStore()` serves board, card, and history reads either way.
   */
  isRuntimeEnabled(): boolean {
    return this.laneGate.isEnabled();
  }

  /**
   * FNXC:ProjectRuntimeOff 2026-11-07-15:56:
   * Apply the runtime switch to the live engine. Off ⇒ every registered lane is disarmed and the
   * scheduler stops polling, so the project does no work and is never woken from the NEXT pass on;
   * on ⇒ the same lanes re-arm. No abort, cancel, or session kill happens here — a pass already in
   * flight finishes normally.
   */
  async applyRuntimeGate(enabled: boolean): Promise<void> {
    const moved = this.laneGate.apply(enabled);
    this.runtime.setRuntimeEnabled(enabled);
    runtimeLog.log(
      `Project runtime ${enabled ? "loaded" : "unloaded"} (${this.config.projectId})`
      + `${moved.disarmed.length ? ` — disarmed ${moved.disarmed.length} lane(s)` : ""}`
      + `${moved.armed.length ? ` — armed ${moved.armed.length} lane(s)` : ""}`,
    );
  }

  /** Get the underlying InProcessRuntime. */
  getRuntime(): InProcessRuntime {
    return this.runtime;
  }

  /** Get the TaskStore. Throws if not started. */
  getTaskStore(): TaskStore {
    return this.runtime.getTaskStore();
  }

  /** Get the AgentStore (if initialized). Returns undefined before start(). */
  getAgentStore(): import("@fusion/core").AgentStore | undefined {
    return this.runtime.getAgentStore();
  }

  /*
  FNXC:OAuthAlarmEvidence 2026-11-08-01:02 (RUFU-498):
  Per-engine lane-reference predicate for the OAuth expiry monitor (see the construction site
  in the deferred-startup block). One TTL-cached scan per monitor tick over the tiers this
  engine can read without host fan-out: global settings UNION this project's settings,
  durable agents, non-terminal task lane fields, and workflow lane values. Any read error or
  missing store yields a cached `null` set, and the predicate answers true — the gate may
  only silence notification for a provider proven unreferenced, never for one it could not
  read (fail-open = the pre-gate always-notify behavior).

  FNXC:OAuthAlarmEvidence 2026-11-13-10:22 (RUFU-498 code-review P0):
  "workflow lane values" are read from the persisted `workflow_settings` rows, not from the
  workflow IR declarations or the runtime-only `selectedWorkflowModelLanes` overlay key. Model
  resolution takes the `selected workflow` tier from values saved per (workflow, project) by
  Settings → Workflow (`PATCH /workflows/:id/setting-values`), and `getSettings()` never
  contains them — so before this read, a project whose Executor lane ALONE named an expired
  provider was proven "unreferenced" and its engine stopped pushing `oauth-token-expired`
  while every executor task failed on that credential. This predicate is the one that decides
  the push, so the omission silenced the exact alarm the card exists to keep.
  */
  createLaneReferencedPredicate(): (providerId: string) => Promise<boolean> {
    const scanTtlMs = 5 * 60_000;
    let cache: { atMs: number; referenced: Set<string> | null } | null = null;
    let inFlight: Promise<Set<string> | null> | null = null;
    const scanOnce = async (): Promise<Set<string> | null> => {
      const now = Date.now();
      if (cache && now - cache.atMs < scanTtlMs) return cache.referenced;
      if (inFlight) return inFlight;
      inFlight = (async (): Promise<Set<string> | null> => {
        let referenced: Set<string> | null = null;
        try {
          const store = this.runtime.getTaskStore();
          const agentStore = this.runtime.getAgentStore();
          if (!agentStore) throw new Error("agent store unavailable");
          /*
          FNXC:OAuthAlarmEvidence 2026-11-09-13:31 (RUFU-498):
          Same async-thunk rule as the dashboard's `/auth/status` scan: an element that throws
          SYNCHRONOUSLY while the `Promise.all` array is being built abandons any promise an
          earlier element already rejected, and that orphan surfaces as an unhandled rejection
          instead of this scan's own fail-open catch. An async call can only reject, so wrapping
          every tier read leaves `Promise.all` owning each element's settlement.
          */
          const [globalSettings, settings, tasks, workflows, agents, workflowSettingValues] = await Promise.all([
            (async () => store.getGlobalSettingsStore().getSettings())(),
            (async () => store.getSettings())(),
            (async () => store.listTasks({ slim: true, excludeColumns: ["done"] }))(),
            (async () => store.listWorkflowDefinitions())(),
            (async () => agentStore.listAgents())(),
            (async () => store.listWorkflowSettingValuesForProject())(),
          ]);
          referenced = collectLaneReferencedProviderIds({
            // Each per-workflow stored values map is a settings object of the shape the
            // collector's `*Provider` suffix sweep already reaches (executionProvider, …).
            settingsObjects: [globalSettings, settings, ...Object.values(workflowSettingValues ?? {})],
            tasks,
            agents,
            workflowDefinitions: workflows,
          });
        } catch {
          referenced = null;
        }
        cache = { atMs: Date.now(), referenced };
        return referenced;
      })().finally(() => {
        inFlight = null;
      });
      return inFlight;
    };
    return async (providerId: string): Promise<boolean> => {
      const referenced = await scanOnce();
      if (referenced === null) return true;
      return isProviderLaneReferenced(providerId, referenced);
    };
  }

  clearTaskPauseAbortState(taskId: string): void {
    this.runtime.clearTaskPauseAbortState?.(taskId);
  }

  /** Get the MessageStore (if initialized). Returns undefined before start(). */
  getMessageStore(): import("@fusion/core").MessageStore | undefined {
    return this.runtime.getMessageStore();
  }

  /** Get the ChatStore (if initialized). Returns undefined before start(). */
  getChatStore(): import("@fusion/core").ChatStore | undefined {
    return this.runtime.getChatStore();
  }

  /** Get the project-scoped PluginRunner (if initialized). */
  getPluginRunner() {
    return this.runtime.getPluginRunner();
  }

  attachChatStore(chatStore: NotificationChatStore): void {
    this.notificationService?.attachChatStore(chatStore);
  }

  /** Get the HeartbeatMonitor (if initialized). */
  getHeartbeatMonitor() {
    return this.runtime.getHeartbeatMonitor();
  }

  getSelfHealingManager() {
    return this.runtime.getSelfHealingManager();
  }

  /**
   * Get the bootstrapped CLI Agent Executor runtime (PTY manager + telemetry hub
   * + adapter registry + resume coordinator), or undefined when the experimental
   * flag is off. The dashboard reads this to resolve the project's TelemetryHub
   * (hook route) and supply the cli-session transport dependency.
   */
  getCliAgentRuntime() {
    return this.runtime.getCliAgentRuntime();
  }

  /** Get the project working directory. */
  getWorkingDirectory(): string {
    return this.config.workingDirectory;
  }

  /** Get the project id. */
  getProjectId(): string {
    return this.config.projectId;
  }

  /** Get the PrMonitor (if initialized). */
  getPrMonitor(): PrMonitor | undefined {
    return this.prMonitor;
  }

  /*
  FNXC:WorkflowLifecycleColumns 2026-07-31-00:20:
  The flags for a task's OWN column, for the planner-overseer stage classification.

  `resolveWatchedStage` is pure and sync with no store, so the answer has to be resolved here and
  passed in. Keyed on the id it returned null for every card on a renamed board, and `observeTask`
  returns early on a null stage — so no observation, no `overseer:intervention`, and nothing for
  `PlannerRecoveryController` to act on. The oversight loop was inert and silent about it.

  The IR cache is what makes this affordable: the poll below already awaits `resolveEffectiveSettings`
  per task, so it is a per-task async loop regardless, and caching by workflow means the added work is
  (distinct workflows) resolutions rather than (cards). The cache is per-poll on purpose — a longer
  lifetime would serve stale lanes after a workflow edit, which is the failure this program exists to
  remove wearing a different hat.

  Fail-soft: an unresolvable workflow returns undefined and the callee falls back to the legacy ids,
  which is exactly today's behaviour.
  */
  private async resolveTaskColumnFlags(
    store: TaskStore,
    task: Pick<Task, "id" | "column">,
    irCache: Map<string, WorkflowIr>,
    /*
    FNXC:WorkflowResolutionReadAmplification 2026-11-29-21:10 (RUFU-588):
    The OPTIONAL selection cache is what separates a threaded helper from a half-threaded one. This helper
    took an `irCache` — keyed by WORKFLOW, so it bounds DEFINITION reads — and nothing else, so every card in
    the overseer poll paid its own `task_workflow_selection` SELECT while the comment above claimed the added
    work was "(distinct workflows) resolutions rather than (cards)". That claim is only true for BOTH caches.
    */
    selectionCache?: WorkflowSelectionCache,
  ): Promise<TraitFlags | undefined> {
    try {
      const ir = await resolveWorkflowIrForTask(store, task.id, irCache, selectionCache);
      /* `WorkflowIr` is a union and the v1 arm declares no columns — a v1 graph has no lane
         vocabulary to read, so undefined (legacy ids) is the correct answer for it. */
      const columns = (ir as { columns?: Array<{ id: string }> }).columns;
      const declared = columns?.find((column) => column.id === task.column);
      return declared ? resolveColumnFlags(declared as never) : undefined;
    } catch {
      return undefined;
    }
  }

  /** Get the records-only PlannerOverseerMonitor (if initialized). See FN-7511. */
  getPlannerOverseer(): PlannerOverseerMonitor | undefined {
    return this.plannerOverseer;
  }

  /** Get the bounded PlannerRecoveryController (if initialized). See FN-7512. */
  getPlannerRecoveryController(): PlannerRecoveryController | undefined {
    return this.plannerRecoveryController;
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-00:00:
   * FN-7531 read-only accessor assembling the transient, serializable
   * `PlannerOverseerRuntimeSnapshot` for one task from the FN-7511
   * `PlannerOverseerMonitor`'s latest observation plus the FN-7512/FN-7513
   * `PlannerRecoveryController`'s attempt/pending-confirmation registries.
   * Never mutates either subsystem, never throws (any failure degrades to
   * `null` so a hot request path like `GET /api/tasks` is never put at
   * risk), and returns `null` when there is no active observation for the
   * task (nothing to show on the card).
   */
  getPlannerOverseerRuntimeSnapshot(taskId: string): PlannerOverseerRuntimeSnapshot | null {
    const base = assemblePlannerOverseerRuntimeSnapshot(taskId, this.plannerOverseer, this.plannerRecoveryController);
    if (!base) return null;
    const advisor = this.sessionAdvisor?.getTaskAdvisorSnapshot(taskId);
    if (!advisor?.active) return base;
    return {
      ...base,
      advisorActive: true,
      advisorBacklog: advisor.backlog,
      lastAdviceSeverity: advisor.lastAdviceSeverity,
    };
  }

  /**
   * FNXC:PlannerOversight 2026-07-13-23:05:
   * Feed executor agent-log entries into the session advisor (AgentLogger hook).
   * Fail-soft; never throws into the logger.
   *
   * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
   * This is a live ingest seam, and a live ingest seam may not ACCEPT the row at all: a heartbeat row reaching
   * the advisor runtime would grow its feed cursor and land in the rendered delta before any filter downstream
   * could undo the fact that it was consumed. So the row is refused HERE, before the advisor runtime's own
   * cursor advances, rather than filtered after. `hasRepetitiveToolPattern` reads the advisor's feed, so a
   * poll accepted here reads as a repetitive executor pattern to the advisor there.
   *
   * The parameter type widens `lane` as an optional field rather than narrowing the signature, so an existing
   * caller that passes no lane keeps its behavior: an unattributed row is not a heartbeat row.
   */
  notifySessionAdvisorLogDelta(taskId: string, entries: Array<{ type?: string; text?: string; detail?: string; agent?: string; lane?: AgentLogLane }>): void {
    try {
      const taskLaneEntries = entries.filter((entry) => agentLogRowCreditsTaskLane(entry));
      // Nothing of the card's own lane arrived: the advisor must not be woken, and its cursor must not move.
      if (entries.length > 0 && taskLaneEntries.length === 0) return;
      // FNXC:PlannerOversight 2026-07-14-14:00: CodeRabbit — attach .catch so async rejections cannot become unhandled rejections (sync try/catch is not enough).
      void this.sessionAdvisor?.onExecutorLogDelta(taskId, taskLaneEntries)?.catch((err) => {
        runtimeLog.warn(
          `session advisor log-delta notification failed for ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    } catch {
      /* ignore */
    }
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-17:00:
   * FN-7517 manual nudge control: injects one planner-authored steering
   * comment into the task's currently watched stage RIGHT NOW, via the same
   * `store.addSteeringComment` guidance channel FN-7512's `injectGuidance`
   * handler already uses — guidance-only, never a merge/PR/destructive side
   * effect (those remain FN-7513's confirmation-gated executeMergePrAction/
   * executeDestructiveExternalAction, never invoked here). Returns
   * `{applied:false, reason:...}` without mutating anything when: the task
   * does not exist, the human-control guard withholds oversight (user-paused
   * or autoMerge:false/human-review), the effective oversight level is
   * "off", or there is no currently monitorable watched stage.
   */
  async nudgeOverseerTask(taskId: string): Promise<{ applied: boolean; reason: string; task?: Task }> {
    try {
      const store = this.runtime.getTaskStore();
      const task = await store.getTask(taskId).catch(() => undefined);
      if (!task) {
        return { applied: false, reason: "task-not-found" };
      }

      const settings = await store.getSettings().catch(() => undefined);
      const humanControl = evaluateOverseerHumanControl(task, settings);
      if (humanControl.withhold) {
        return { applied: false, reason: `withheld:${humanControl.reason}`, task };
      }

      const workflowEffective = await resolveEffectiveSettings(store, { id: task.id }).catch(() => ({}) as Record<string, unknown>);
      const level = resolveEffectivePlannerOversightLevel(task.plannerOversightLevel, workflowEffective.plannerOversightLevel as string | undefined);
      if (level === "off") {
        return { applied: false, reason: "oversight-off", task };
      }

      let observation = this.plannerOverseer ? this.plannerOverseer.getObservations(taskId).slice(-1)[0] : undefined;
      if (!observation && this.plannerOverseer) {
        /* FNXC:WorkflowLifecycleColumns 2026-07-31-00:20: the manual nudge classifies the same way the
           poll does, or a renamed board answers `no-active-stage` to an operator pressing the button. */
        const columnFlags = await this.resolveTaskColumnFlags(store, task, new Map());
        observation = (await this.plannerOverseer.observeTask(task, level, { columnFlags })) ?? undefined;
      }
      if (!observation) {
        return { applied: false, reason: "no-active-stage", task };
      }

      const text = `[planner-oversight] manual nudge (${observation.stage}): ${observation.reason}`;
      // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
      await store.addSteeringComment(taskId, text, "user", undefined, { charsetOrigin: "engine-automation" });
      this.plannerRecoveryController?.recordManualAction(taskId, observation.stage, "manual_nudge");

      const updatedTask = await store.getTask(taskId).catch(() => undefined);
      return { applied: true, reason: "nudged", task: updatedTask ?? task };
    } catch (err) {
      void err;
      return { applied: false, reason: "error" };
    }
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-17:00:
   * FN-7517 stop-oversight control: disables active planner oversight for
   * this task by writing the per-task override `plannerOversightLevel:
   * "off"` (the same FN-7509 scalar-override field/plumbing the quick
   * level-change control writes) and releasing the in-memory monitor/
   * recovery-controller ring buffers for this task (mirrors the poll's
   * leave-in-flight cleanup). This is a user action; it never mutates task
   * lifecycle/column and never performs a merge/PR/destructive side effect.
   *
   * FNXC:PlannerOversight 2026-07-18-12:00:
   * FN-8247 requires Stop to disable BOTH lifecycle oversight and the
   * independently-gated session advisor. Persisting explicit false wins over
   * project/workflow defaults, then immediate runtime teardown prevents a
   * live advisor from spending or injecting after the operator stops it.
   */
  async stopOverseerTask(taskId: string): Promise<{ applied: boolean; reason: string; task?: Task }> {
    try {
      const store = this.runtime.getTaskStore();
      const task = await store.getTask(taskId).catch(() => undefined);
      if (!task) {
        return { applied: false, reason: "task-not-found" };
      }

      const observation = this.plannerOverseer ? this.plannerOverseer.getObservations(taskId).slice(-1)[0] : undefined;
      if (observation) {
        this.plannerRecoveryController?.recordManualAction(taskId, observation.stage, "manual_stop");
      }

      const updatedTask = await store.updateTask(taskId, {
        plannerOversightLevel: "off",
        sessionAdvisorEnabled: false,
      });
      this.plannerOverseer?.clear(taskId);
      this.plannerRecoveryController?.clear(taskId);
      this.sessionAdvisor?.clear(taskId);
      this.sessionAdvisorLogCursor.delete(taskId);
      // FN-7551: release the observation/escalation emission-dedup state too,
      // so if oversight is later re-enabled for this task, the first new
      // observation/escalation emits rather than staying suppressed by stale
      // dedup keys from before the stop.
      this.plannerObservationEmitDedup.delete(taskId);
      this.clearPlannerEscalationDedup(taskId);
      this.clearPlannerLiveRetrySkipLogDedup(taskId);

      return { applied: true, reason: "stopped", task: updatedTask };
    } catch (err) {
      void err;
      return { applied: false, reason: "error" };
    }
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-17:00:
   * FN-7517 explain-current-action control: a READ of the current overseer
   * runtime state — watched stage, reason, last action taken, and attempt
   * count/limit — assembled from the exact same FN-7511/FN-7512/FN-7531
   * sources as `getPlannerOverseerRuntimeSnapshot`, plus the human-readable
   * `reason`/`lastAction` fields FN-7517 added to `PlannerOverseerRuntimeSnapshot`.
   * Never mutates anything. Returns `null` when there is no active
   * observation for the task (nothing to explain).
   */
  explainOverseerTask(taskId: string): PlannerOverseerRuntimeSnapshot | null {
    return this.getPlannerOverseerRuntimeSnapshot(taskId);
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-19:45:
   * FN-7551 mapping helper: converts the `{kind, ref, url?}` source-link shape
   * shared by `OverseerSourceLink` (FN-7511 observations) and
   * `PlannerRecoverySourceLink` (FN-7512/FN-7513 decisions) into the FN-7520
   * façade's `PlannerInterventionSourceLink` shape (`{kind, label, target, url}`),
   * using `ref` as both `label` and `target` when no richer label exists.
   * Never throws; an empty/undefined input yields `undefined` so callers can
   * omit `sourceLinks` entirely rather than pass an empty array.
   */
  private toInterventionSourceLinks(
    links: ReadonlyArray<{ kind: string; ref: string; url?: string }> | undefined,
  ): PlannerInterventionSourceLink[] | undefined {
    if (!links || links.length === 0) return undefined;
    return links.map((link) => ({
      kind: link.kind as PlannerInterventionSourceLink["kind"],
      label: link.ref || link.kind,
      target: link.ref,
      url: link.url,
    }));
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-19:45:
   * FN-7551: best-effort wrapper shared by every non-observation emission
   * call-site (steering/retry/targeted-fix/confirmation/escalation) —
   * swallows and logs any façade/store failure so an audit-emission error
   * never breaks the dispatching handler or the poll (mirrors the
   * try/catch-degrade-to-no-op contract every FN-7512/FN-7513/FN-7514
   * handler already follows).
   */
  private async emitOverseerInterventionSafe(fn: () => unknown | Promise<unknown>, taskId?: string): Promise<void> {
    /*
    FNXC:RunAuditRequiredColumns 2026-12-18-13:04 (RUFU-765):
    The host adapter consumes the callback, not the event, but the narrowed seam demands the full event
    shape: a bare `{ mutationType }` is the object that reached the run_audit_events table with NULL
    identity columns. The synthetic identity is the established engine convention for lanes without a
    natural run id; every caller supplies its taskId so the row stays attributable.
    */
    await emitBoundedRunAudit(
      { recordRunAuditEvent: () => fn() },
      {
        agentId: "planner-overseer",
        runId: generateSyntheticRunId("overseer-intervention", taskId ?? "unscoped"),
        ...(taskId ? { taskId } : {}),
        domain: "database",
        mutationType: "overseer:intervention",
        target: taskId ?? "unscoped",
      },
      { log: runtimeLog },
    );
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-19:45:
   * FN-7551: emits one `overseer:intervention` `observe` entry through
   * `emitOverseerObservation` for a real `OverseerStageObservation`, deduped
   * per `(taskId, stage:signal)` so a 45s poll of an unchanged watched stage
   * does not append a new observation entry every cycle — only a changed
   * `(stage, signal)` pair emits. Best-effort: any store/façade failure is
   * swallowed so it never breaks `PlannerOverseerMonitor#observeTask`/the poll.
   */
  private async emitOverseerObservationDeduped(store: TaskStore, observation: import("./overseer/planner-overseer.js").OverseerStageObservation): Promise<void> {
    try {
      const dedupKey = `${observation.stage}:${observation.signal}`;
      const last = this.plannerObservationEmitDedup.get(observation.taskId);
      if (last === dedupKey) {
        return;
      }
      this.plannerObservationEmitDedup.set(observation.taskId, dedupKey);
      await emitOverseerObservation({
        store,
        taskId: observation.taskId,
        stage: observation.stage,
        reason: observation.reason,
        sourceLinks: this.toInterventionSourceLinks(observation.sources),
      });
    } catch (err) {
      runtimeLog.warn(
        `Failed to emit overseer observation intervention for ${observation.taskId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-19:45:
   * FN-7551: emits one `overseer:intervention` `escalate` entry through
   * `emitOverseerEscalation` when a `(taskId, stage)` pair's bounded-recovery
   * budget is exhausted, deduped so it is emitted exactly once while the
   * stage stays exhausted across subsequent polls (a stage that later
   * un-exhausts — e.g. cleared via `clear(taskId)` on terminal transition —
   * clears the dedup entry and may escalate again in a future exhaustion).
   * Best-effort; never throws out of the poll.
   */
  private async emitOverseerEscalationDeduped(
    store: TaskStore,
    taskId: string,
    decision: { watchedStage: PlannerOversightStage | null; reason: string; attemptCount: number; attemptLimit: number; sourceLinks: ReadonlyArray<{ kind: string; ref: string; url?: string }> },
  ): Promise<void> {
    if (!decision.watchedStage) return;
    const dedupKey = `${taskId}::${decision.watchedStage}`;
    if (this.plannerEscalationEmitDedup.has(dedupKey)) {
      return;
    }
    this.plannerEscalationEmitDedup.add(dedupKey);
    await this.emitOverseerInterventionSafe(() =>
      emitOverseerEscalation({
        store,
        taskId,
        stage: decision.watchedStage as PlannerOversightStage,
        reason: decision.reason,
        attemptCount: decision.attemptCount,
        attemptLimit: decision.attemptLimit,
        sourceLinks: this.toInterventionSourceLinks(decision.sourceLinks),
      }), taskId
    );
  }

  /** FN-7551: clears any escalation-dedup entries for `taskId` across every watched stage. */
  private clearPlannerEscalationDedup(taskId: string): void {
    const prefix = `${taskId}::`;
    for (const key of [...this.plannerEscalationEmitDedup]) {
      if (key.startsWith(prefix)) {
        this.plannerEscalationEmitDedup.delete(key);
      }
    }
  }

  /**
   * FNXC:PlannerOversight 2026-07-21-23:20:
   * Clear live-retry skip-log dedup keys when oversight stops, is disabled, or the
   * task leaves the in-flight set — same lifetime as observation/escalation dedup.
   * Without this, a later live-skip episode on the same (taskId, stage) would never
   * emit its durable log (Greptile/CodeRabbit on #2393).
   */
  private clearPlannerLiveRetrySkipLogDedup(taskId: string): void {
    const prefix = `${taskId}::`;
    for (const key of [...this.plannerLiveRetrySkipLogDedup]) {
      if (key.startsWith(prefix)) {
        this.plannerLiveRetrySkipLogDedup.delete(key);
      }
    }
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-12:00:
   * Concrete FN-7512 handler wiring — ONLY reuses existing mechanisms:
   * `injectGuidance`/`requestTargetedFix` post a planner-authored steering
   * comment via `store.addSteeringComment` (the same channel the executor's
   * real-time injection listener already watches); `retryStep` calls the
   * durable idle continuation seam in the current WIP column. Recovery preserves
   * progress and never claims revision authority to move a card backward.
   */
  private buildPlannerRecoveryHandlers(store: TaskStore): PlannerRecoveryHandlers {
    return {
      injectGuidance: async (task, decision) => {
        const text = `[planner-oversight] ${decision.reason}`;
        // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
        await store.addSteeringComment(task.id, text, "agent", undefined, { charsetOrigin: "engine-automation" });
        // FN-7551: emit the steering intervention entry AFTER the steering
        // comment succeeds, through the real store, so the timeline reflects
        // the same guidance the agent actually saw.
        // FNXC:PlannerOversight 2026-07-13-23:05: tag lifecycle source for timeline vs session-advisor.
        await this.emitOverseerInterventionSafe(() =>
          emitOverseerSteering({
            store,
            taskId: task.id,
            stage: (decision.watchedStage ?? "executor") as PlannerOversightStage,
            reason: decision.reason,
            sourceLinks: this.toInterventionSourceLinks(decision.sourceLinks),
            source: "lifecycle",
          }), task.id
        );
      },
      retryStep: async (task, decision) => {
        /*
        FNXC:PlannerOversight 2026-07-21-22:56:
        Never hard-cancel a live executor to "retry" incomplete work (FN-8471).
        moveTask(in-progress→todo) aborts agent/graph sessions via task:moved.
        When a coding/step/CLI session or graph claim is still live, skip the bounce
        and return false so PlannerRecoveryController does not burn the attempt
        budget. Mirror self-healing FN-7566 live-session refusal before reclaim.
        Durable skip log is deduped per (taskId, stage) so 45s polls do not flood the task log.
        */
        const executor = this.runtime.getExecutor?.();
        if (executor?.isTaskLiveForOverseerRetry?.(task.id) === true) {
          const stage = (decision.watchedStage ?? "executor") as string;
          const skipKey = `${task.id}::${stage}`;
          if (!this.plannerLiveRetrySkipLogDedup.has(skipKey)) {
            this.plannerLiveRetrySkipLogDedup.add(skipKey);
            runtimeLog.log(
              `[planner-oversight] retry_step skipped for ${task.id} — live executor/session still active (refusing hard-cancel thrash)`,
            );
            await store.logEntry(
              task.id,
              `[planner] stage=${stage} signal=retry-skipped: live session active — not bouncing to todo`,
            ).catch(() => undefined);
          }
          return false;
        }
        // Live surface cleared — allow a fresh skip log if work goes live again later.
        this.plannerLiveRetrySkipLogDedup.delete(`${task.id}::${decision.watchedStage ?? "executor"}`);
        /* FNXC:WorkflowResolvedColumns 2026-07-30-22:20: census-invisible moveTask DESTINATION — a call argument, not a comparison. */
        const contained = await moveTaskToContainedBackwardTarget(store, task.id, "self-healing-stranded-recovery", {
          preserveProgress: true,
          moveSource: "engine",
        }, task.column);
        if (!contained.moved) {
          const stage = (decision.watchedStage ?? "executor") as string;
          /*
          FNXC:PlannerOversight 2026-09-15-19:20:
          FN-429. This callback used to discard the containment result and `return true` unconditionally, so a
          refusal — `in-place-recovery` (this reason has no backward-move authority), `no-contained-target`, or a
          capacity deferral — was reported to PlannerRecoveryController as a successful retry. On FN-428 that
          produced a "retry" claim roughly every 45 seconds while `lifecycle-move` logged the same refusal and
          nothing moved. A refusal now returns false (the attempt is not consumed as progress) and writes one
          durable diagnostic per (taskId, stage, reason), reusing the dedup set the existing
          `clearPlannerLiveRetrySkipLogDedup` helper clears. No backward-move authority is added anywhere.
          */
          const outcome = "reason" in contained ? contained.reason : `deferred-${contained.deferred}`;
          /*
          FNXC:PlannerOversight 2026-09-21 (FN-9359 upstream ∪ FN-429 ours):
          A `failed` card whose containment stayed in place may still be resumed IN PLACE
          (queued, error cleared) under an atomic fence — upstream's teardown-watchdog
          recovery. Every other refusal reason keeps FN-429 semantics: log one durable
          diagnostic per (taskId, stage, reason) and return false without consuming the
          attempt. A successful in-place resume falls through to the attempt-count emit.
          */
          /*
          FNXC:PlannerRecoveryResume 2026-11-18-01:40 (RUFU-563 — deliberate refusal; do not re-port blind):
          Upstream `8b4f2f7fac` rewrote this `status === "failed"` fence so that it ALSO seeds a runnable
          continuation at the persisted pin (`task.workflowIrPinNodeId`, validated only against
          `candidate.column === task.column`) via `store.seedWorkspaceCodeReviewContinuationIfIdle`, fenced on
          `irHash` + `expectedWorkflowSelection` + `expectedTaskUpdatedAt`. The sync dropped that block. It
          was re-measured at this HEAD against the shipped ladder and stays dropped. Full side-by-side with
          its measurements: task document `decision` on RUFU-563.

          WHY IT WAS REFUSED — three measured reasons, none a style preference:
          1. It is not a new capability. The primitive is already ours and already has classified engine
             callers (`merge/pre-merge-gate-reseed.ts` x2, `merge/workspace-review-reroute.ts`,
             `merge/post-merge-gate-reseed.ts`, `merge/stale-content-review-reroute.ts`), each building the
             same `computeWorkflowIrPin(ir, node.id).irHash` seed. The shape it looks like it fills — a
             stranded workspace card whose review gate never ran — is owned by those lanes, and
             `post-merge-gate-reseed.ts` refuses workspace cards on purpose: seeding a post-merge reviewer
             onto a lane whose repos are already cleaned makes it re-acquire against a moved base and burn
             the rerun budget (the SANE-507 loop). A fifth caller here competes with those owners for the ONE
             active `kind:"task"` continuation rather than covering a new shape.
          2. It cannot fire on the shape this seam exists for. Upstream gates the seed on
             `status === "failed"`, while the stuck-session-disposal shape (RUFU-291) clears `status` before
             anyone finds the card stranded — exactly what the re-arm block below was built to resume.
          3. It drops both guards this fork has incidents for and upstream has none of: `hasStepWorkEvidence`
             (re-entry requires measured work, not a persisted pointer) and the declared re-arm ceiling with
             its terminal park (RUFU-1027 / RUFU-1028). Upstream resumes every pass with no evidence gate and
             no budget.

          The divergence is observable, not theoretical. `__tests__/planner-retry-step-contained-recovery.test.ts`
          asserts that a card whose workflow declares no executable step owner stays a plain refusal with
          `attemptExecutionRearm` never called; upstream's pin-based seed passes that same card and returns
          `true`. That test is the ratchet: if it starts failing, this refusal was reversed and owes a fresh
          argument, not a silent accept.

          REOPEN ONLY IF one of these is observed: (a) a stranded card whose pin names a node that is neither
          an executable step owner nor a pre-/post-merge or workspace/stale-content review gate, so no owner
          above can reach it; (b) a WIP-lane `failed` card whose `workflowIrPinNodeId` is provably correct
          while `resolveStepExecuteOwner` refuses, making graph-derived node authority the blocker rather than
          the safety; (c) `hasStepWorkEvidence` shown to block a card with real unmerged work its probes
          cannot see — the fix then is a wider evidence predicate inside the budget, not a bypass; (d) a
          stranded card leased to a live durable agent that is not yet an in-process session needs recovery
          here — the fix is an additive `hasFreshCheckoutLease`-style fence on the re-arm.

          Cost of refusing, honoured: the `moveTaskToContainedBackwardTarget` import and its call site above
          are load-bearing containment, not sync debris. Lifecycle containment has no other mover at this
          seam, and upstream's zero references to it are a call-site deletion in a module that still exists in
          their tree — an absence, not a design.
          */
          let resumedInPlace = false;
          if ("reason" in contained && contained.reason === "in-place-recovery"
            && task.status === "failed"
            && (await this.resolveTaskColumnFlags(store, task, new Map()))?.countsTowardWip === true) {
            await store.updateTaskAtomic(task.id, (current) => {
              if (current.column !== task.column || current.status !== "failed"
                || current.error !== task.error || current.updatedAt !== task.updatedAt
                || current.paused || current.userPaused || current.deletedAt
                || executor?.isTaskLiveForOverseerRetry?.(task.id) === true) return null;
              resumedInPlace = true;
              return { status: "queued", error: null, sessionFile: null };
            });
          }
          /*
          FNXC:ExecutionReArm 2026-10-07-15:22 (RUFU-308 Step 3):
          WHICH RECOVERY OWNS WHICH SHAPE — the split this card exists to make explicit:
          • FN-9359's `status === "failed"` fence above is the **failed-badge** path: the card shows a
            failure, containment stayed in place, and the recovery is to hand the lane back (`queued`).
          • This block is the **re-arm** path: an executor-stage card whose graph run is already over —
            the shape a stuck-session disposal leaves, where `status` was cleared first so the fence
            above cannot fire and containment will refuse the WIP→todo move forever by design. It
            re-enters the SAME node and SAME step by installing the durable runnable continuation the
            scheduler due-poll reads, because a status clear alone is exactly what produced RUFU-291's
            dead-but-unmovable card. Neither path may come to depend on the other: the fence grants no
            continuation, and this path never touches `status`/`error` unless the seed succeeded.
          • FN-8471 still holds on both: no live executor is ever hard-cancelled (re-proved below), and
            a containment refusal that yields no re-entry consumes no attempt budget.
          A refusal that does NOT lead to re-entry keeps FN-429 semantics exactly as before.
          */
          let reenteredInPlace = false;
          if (!resumedInPlace && "reason" in contained && contained.reason === "in-place-recovery"
            && (decision.watchedStage ?? "executor") === "executor") {
            const strandedNode = await resolveStrandedStepExecuteNode(store, task).catch(() => null);
            if (strandedNode && executor?.isTaskLiveForOverseerRetry?.(task.id) !== true) {
              const rearm = await attemptExecutionRearm(
                { store, hasLiveExecutionSurface: (taskId) => executor?.isTaskLiveForOverseerRetry?.(taskId) === true },
                { taskId: task.id, failedNode: strandedNode, wipColumn: task.column, reason: "self-healing-stranded-recovery" },
              ).catch(() => null);
              reenteredInPlace = rearm?.outcome === "rearmed" || rearm?.outcome === "already-owned";
              runtimeLog.log(`[planner-oversight] retry_step re-arm for ${task.id} @ ${strandedNode}: ${rearm?.outcome ?? "attempt-failed"} — ${rearm?.detail ?? "re-arm attempt threw"}`);
            }
          }
          if (!resumedInPlace && !reenteredInPlace) {
            const refusalKey = `${task.id}::${stage}::${outcome}`;
            if (!this.plannerLiveRetrySkipLogDedup.has(refusalKey)) {
              this.plannerLiveRetrySkipLogDedup.add(refusalKey);
              runtimeLog.log(`[planner-oversight] retry_step not dispatched for ${task.id} — lifecycle recovery stayed in place (${outcome})`);
              await store.logEntry(
                task.id,
                `[planner] stage=${stage} signal=retry-not-dispatched: lifecycle recovery contained in place (${outcome})`,
              ).catch(() => undefined);
            }
            return false;
          }
        }
        // FN-7551: the attempt just dispatched — record it as attemptCount + 1
        // (decision.attemptCount is the count BEFORE this dispatch).
        await this.emitOverseerInterventionSafe(() =>
          emitOverseerRetry({
            store,
            taskId: task.id,
            stage: (decision.watchedStage ?? "executor") as PlannerOversightStage,
            reason: decision.reason,
            attemptCount: decision.attemptCount + 1,
            attemptLimit: decision.attemptLimit,
            sourceLinks: this.toInterventionSourceLinks(decision.sourceLinks),
          }), task.id
        );
        return true;
      },
      requestTargetedFix: async (task, decision) => {
        const sourceRef = decision.sourceLinks[0]?.ref;
        const text = sourceRef
          ? `[planner-oversight] targeted-fix requested: ${decision.reason} (source: ${sourceRef})`
          : `[planner-oversight] targeted-fix requested: ${decision.reason}`;
        // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
        await store.addSteeringComment(task.id, text, "agent", undefined, { charsetOrigin: "engine-automation" });
        await this.emitOverseerInterventionSafe(() =>
          emitOverseerRecoveryAttempt({
            store,
            taskId: task.id,
            stage: (decision.watchedStage ?? "executor") as PlannerOversightStage,
            reason: decision.reason,
            attemptCount: decision.attemptCount + 1,
            attemptLimit: decision.attemptLimit,
            sourceLinks: this.toInterventionSourceLinks(decision.sourceLinks),
          }), task.id
        );
      },
      // FNXC:PlannerOversight 2026-07-04-13:00:
      // FN-7513 requirement: merge/PR actions beyond guidance/retry, and any
      // destructive/external-service side effect, must never run
      // autonomously — `requestConfirmation` ONLY records a pending
      // `PlannerConfirmationRequest` via a planner-authored steering comment
      // (reusing the same `addSteeringComment` channel as bounded recovery)
      // so a human sees it; it never performs the side effect itself. The
      // dashboard confirmation UI/badge that lets a human act on this is
      // owned by FN-7515+/FN-7517.
      // FNXC:PlannerOversight 2026-07-08-00:00:
      // FN-7692 fix: this prefix previously read "confirmation required"
      // unconditionally, which contradicted `request.reason` once FN-7692
      // made that reason accurately advisory under an active auto-merge
      // policy. "checkpoint" is neutral and consistent whether the trailing
      // `reason` describes an advisory (auto-merge will proceed) or a
      // genuine block (human approval required) — messaging-only, no change
      // to the `addSteeringComment` channel/timing or `emitOverseerConfirmation`
      // below.
      requestConfirmation: async (task, request) => {
        const text = `[planner-oversight] merge checkpoint (${request.sideEffectClass}): ${request.reason}`;
        // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
        await store.addSteeringComment(task.id, text, "agent", undefined, { charsetOrigin: "engine-automation" });
        await this.emitOverseerInterventionSafe(() =>
          emitOverseerConfirmation({
            store,
            taskId: task.id,
            stage: request.watchedStage as PlannerOversightStage,
            reason: request.reason,
            sourceLinks: this.toInterventionSourceLinks(request.sourceLinks),
          }), task.id
        );
      },
      // FNXC:PlannerOversight 2026-07-04-19:45:
      // FN-7551: audit-only confirmation-RESOLUTION emission. Invoked from
      // `PlannerRecoveryController.resolveConfirmation` for both "approved"
      // and "denied" outcomes, mirroring the request-path emission above so
      // the timeline shows both the request and its resolution. Never touches
      // the approve/deny execution path itself.
      onConfirmationResolved: async (taskId, request, resolution) => {
        await this.emitOverseerInterventionSafe(() =>
          emitOverseerConfirmation({
            store,
            taskId,
            stage: request.watchedStage as PlannerOversightStage,
            reason: request.reason,
            outcome: resolution === "approved" ? "succeeded" : "skipped",
            sourceLinks: this.toInterventionSourceLinks(request.sourceLinks),
          }), taskId
        );
      },
      // FNXC:PlannerOversight 2026-07-04-14:30:
      // FN-7513 code-review fix: a `"merge_pr"`-classified confirmation covers
      // TWO distinct proposed actions (`decidePlannerRecovery` sets
      // `proposedAction: "advance_merge"` for the `merger` stage and
      // `"advance_pull_request"` for the `pull-request` stage) — they must NOT
      // share one handler. Calling `store.mergeTask` unconditionally on every
      // approved merge_pr request would let an approved PR-stage confirmation
      // perform a direct task merge/cleanup instead of a PR-specific action,
      // bypassing the PR workflow entirely. Branch on `request.proposedAction`
      // (falling back to `request.watchedStage` defensively) and ONLY reuse
      // the existing `store.mergeTask` merge-advance mechanism for
      // `"advance_merge"` / the `merger` stage. `"advance_pull_request"` has
      // no existing PR-advance mechanism to reuse yet (FN-7515+/FN-7517 own
      // the PR-specific execution wiring) — it is intentionally a no-op here
      // so an approved PR confirmation never falls through to a merge.
      executeMergePrAction: async (taskId, request) => {
        const proposedAction = request.proposedAction;
        const isMergeAdvance = proposedAction === "advance_merge" || (!proposedAction && request.watchedStage === "merger");
        if (!isMergeAdvance) {
          // PR-stage (or any other non-merge-advance) approval: no reusable
          // PR-advance mechanism exists yet — deliberately do nothing rather
          // than fall back to a task merge.
          return;
        }
        await store.mergeTask(taskId);
      },
      // FN-7513: no destructive/external execution handler is wired yet —
      // `decidePlannerRecovery` does not currently produce a
      // `destructive_external` action (FN-7511 has no destructive-action
      // signal), so this is intentionally left unset; a future task can wire
      // a concrete handler using existing safe helpers when one is needed.
      // FNXC:PlannerOverseer 2026-07-04-15:00:
      // FN-7514 requirement: when the human-control guard (user-paused, or
      // autoMerge:false/human-review) withholds ALL oversight for a task,
      // record a bounded `overseer:oversight-withheld-human-control` no-action
      // run-audit event (metadata: taskId/reason/stage/oversightLevel) so the
      // withholding is observable, mirroring the `*-no-action` self-healing
      // convention. Audit-only — this handler performs no lifecycle mutation.
      recordHumanControlWithheld: async (task, decision, ctx) => {
        try {
          const auditor = createRunAuditor(store, {
            runId: generateSyntheticRunId("planner-overseer-human-control", task.id),
            agentId: "planner-overseer",
            taskId: task.id,
            phase: "planner-overseer-poll",
          });
          await auditor.database({
            type: "overseer:oversight-withheld-human-control",
            target: task.id,
            metadata: {
              taskId: task.id,
              reason: decision.reason,
              stage: (ctx as { stage?: string }).stage,
              oversightLevel: (ctx as { oversightLevel?: string }).oversightLevel,
            },
          });
        } catch (err: unknown) {
          runtimeLog.warn(
            `Failed to record overseer:oversight-withheld-human-control for ${task.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      },
    };
  }

  /** Get the CronRunner (if initialized). */
  getCronRunner(): CronRunner | undefined {
    return this.cronRunner;
  }

  /** Get the AutomationStore (if initialized). */
  getAutomationStore(): AutomationStoreType | undefined {
    return this.automationStore;
  }

  /**
   * Get the engine's raw createFusionAuthStorage() instance (if the OAuth subsystem has
   * started; undefined when skipNotifier suppressed it).
   *
   * FNXC:ProviderAuth 2026-07-09-00:00:
   * FN-7747 / #1948: createServer() derives a fallback `authStorage` from this getter when a
   * host wires an engine but forgets to pass its own `authStorage`, so credential persistence
   * degrades gracefully instead of throwing "Authentication is not configured". This is the
   * RAW storage (no API-key/custom-provider wrapping) — hosts needing the full wrapped
   * provider catalog (e.g. desktop's seedDashboardProviders() output) must still pass their
   * own wrapped authStorage explicitly, exactly as packages/desktop already does.
   */
  getAuthStorage(): ReturnType<typeof createFusionAuthStorage> | undefined {
    return this.authStorage;
  }

  /**
   * Get the automation subsystem health for diagnostics and status reporting.
   */
  getAutomationSubsystemHealth(): AutomationSubsystemHealth {
    return { ...this.automationSubsystemHealth };
  }

  /** Get the RoutineStore (if initialized). */
  getRoutineStore(): import("@fusion/core").RoutineStore | undefined {
    return this.runtime.getRoutineStore();
  }

  /** Get the ResearchOrchestrator (if initialized). Returns undefined before start(). */
  getResearchOrchestrator(): ResearchOrchestrator | undefined {
    return this.researchOrchestrator;
  }

  /** Get the ResearchRunDispatcher (if initialized). Returns undefined before start(). */
  getResearchDispatcher(): ResearchRunDispatcher | undefined {
    return this.researchDispatcher;
  }

  /**
   * FNXC:RemoteAccess 2026-08-31-07:08:
   * Scope key for this engine's tunnel. Shared derivation with the engine-less dashboard route so both
   * resolve the SAME service — two keys would mean two tunnels for one project.
   */
  private remoteTunnelScopeKey(): string {
    let rootDir: string | null = null;
    try {
      rootDir = this.runtime.getTaskStore().getRootDir?.() ?? null;
    } catch {
      rootDir = null;
    }
    return remoteTunnelScopeKey({
      projectId: this.config.projectId,
      rootDir: rootDir ?? this.config.workingDirectory,
    });
  }

  /**
   * FNXC:RemoteAccess 2026-08-31-07:08:
   * Process-exit only — call from ProjectEngineManager.stopAll() BEFORE engine.stop(), while the
   * TaskStore is still open, so the "was running" marker lands and restore-on-start can revive the
   * tunnel. Never call this from stop()/pause: those must leave remote access up.
   *
   * FNXC:RemoteAccess 2026-09-01-02:54: `supervisedRestart` distinguishes the operator's Restart /
   * "Update from source" relaunch from a genuine container shutdown; only the latter stops the tunnel.
   */
  async shutdownRemoteTunnelForProcessExit(
    options: { supervisedRestart?: boolean } = {},
  ): Promise<void> {
    let store: TaskStore | null = null;
    try {
      store = this.runtime.getTaskStore();
    } catch {
      store = null;
    }
    /*
    FNXC:RemoteAccess 2026-09-01-02:54:
    A supervised restart exits this process but NOT the machine, so remote access is handed over rather
    than torn down. See RemoteTunnelService.preserveForSupervisedRestart for the incident.
    */
    if (options.supervisedRestart) {
      await preserveRemoteTunnelForSupervisedRestart(this.remoteTunnelScopeKey(), store);
      return;
    }
    await shutdownRemoteTunnelService(this.remoteTunnelScopeKey(), store);
  }

  /** The process-lifetime tunnel service for this project. Survives engine stop/start. */
  remoteTunnelService(): RemoteTunnelService {
    return getRemoteTunnelService(this.remoteTunnelScopeKey());
  }

  /** Get the remote tunnel manager. Present regardless of engine lifecycle state. */
  getRemoteTunnelManager(): TunnelProcessManager | undefined {
    return this.remoteTunnelService().getManager();
  }

  getRemoteTunnelRestoreDiagnostics(): TunnelRestoreDiagnostics {
    return this.remoteTunnelService().getRestoreDiagnostics();
  }

  async startRemoteTunnel(): Promise<TunnelStatusSnapshot> {
    return this.remoteTunnelService().start(this.runtime.getTaskStore());
  }

  async stopRemoteTunnel(): Promise<TunnelStatusSnapshot> {
    return this.remoteTunnelService().stop(this.runtime.getTaskStore());
  }

  async detectExternalTunnel(): Promise<ExternalTunnelInfo | null> {
    return this.remoteTunnelService().detectExternal(this.runtime.getTaskStore());
  }

  async killExternalTunnel(): Promise<void> {
    await this.remoteTunnelService().killExternal(this.runtime.getTaskStore());
  }

  /** Get the RoutineRunner (if initialized). */
  getRoutineRunner(): RoutineRunner | undefined {
    return this.runtime.getRoutineRunner();
  }

  /** Get the HeartbeatTriggerScheduler from the underlying runtime, if initialized. */
  getHeartbeatTriggerScheduler(): HeartbeatTriggerScheduler | undefined {
    return this.runtime.getTriggerScheduler();
  }

  /**
   * Enqueue a task ID for auto-merge if it is not already queued or active.
   * Exposed publicly so callers can integrate the engine's merge queue with
   * an external `onMerge` callback (e.g. dashboard's createServer call).
   */
  enqueueMerge(taskId: string): boolean {
    return this.internalEnqueueMerge(taskId);
  }

  /**
   * Promote a shared branch group: merge the group branch into the integration
   * branch and reconcile `prState` (completion-gated, idempotent).
   *
   * This is the single engine bridge method (KTD5) that the dashboard promote
   * route reaches via the `promoteBranchGroup` option callback in
   * `register-integrated-routers.ts`. It resolves the same store / rootDir /
   * settings context the internal auto-promotion path (`attemptBranchGroupPromotion`)
   * uses and delegates to the standalone coordinator function — no logic is
   * duplicated here.
   */
  async promoteBranchGroup(groupId: string): Promise<BranchGroupPromotionResult> {
    const store = this.runtime.getTaskStore();
    const cwd = this.config.workingDirectory;
    const settings = await store.getSettings();
    const promotionSettings = {
      autoMerge: settings.autoMerge,
      globalPause: settings.globalPause,
      enginePaused: settings.enginePaused,
      mergeStrategy: settings.mergeStrategy,
      integrationBranch: settings.integrationBranch,
      baseBranch: settings.baseBranch,
      worktreeRebaseRemote: settings.worktreeRebaseRemote,
    };
    return await promoteBranchGroup({
      store,
      rootDir: cwd,
      groupId,
      settings: promotionSettings,
      createGroupPr: this.options.createGroupPr,
      recordAudit: async (event) => {
        await emitBoundedRunAudit(store, {
          domain: event.domain as any,
          mutationType: event.mutationType,
          target: event.target,
          metadata: event.metadata,
        } as any, { log: runtimeLog });
      },
    });
  }

  /**
   * Perform an AI-powered merge for a task, serialized through the merge queue.
   * This is the manual "merge now" path — it shares the same queue as auto-merge.
   *
   * FNXC:MergeSingleFlight 2026-11-21-17:13 (RUFU-1148):
   * This comment used to promise "only one merge runs at a time per project", and that promise was
   * false in exactly the way this card was filed for: the queue and `activeMergeTaskId` live in ONE
   * Node process, so a second daemon on the same shared board, a manual merge started from the
   * dashboard, or a re-dispatch after the 30-minute graph merge timeout could each sit mid-pass on the
   * same integration branch while this process believed it was alone.
   * What the queue still provides is per-process serialization. What is now true across processes is
   * the durable integration-landing claim, which the landing path acquires for its git-mutating bursts:
   * a manual merge that arrives while another process is inside its landing burst meets
   * `IntegrationLandClaimBusyError` naming the holder, instead of racing it to `refs/heads/main`.
   * Returns the full MergeResult so it can be used as the `onMerge` callback
   * in createServer().
   */
  async onMerge(taskId: string, options: { signal?: AbortSignal; graphOwnedPostMergeTraversal?: boolean } = {}): Promise<MergeResult> {
    const signal = options.signal;
    if (signal?.aborted) {
      throw new Error(`Merge request for ${taskId} aborted`);
    }

    const store = this.runtime.getTaskStore();
    // FNXC:PullRequestMerge 2026-08-09-04:18: A manual merge supersedes a pending
    // PR backoff wakeup. Cancel it before admitting the manual attempt so a later
    // stale callback cannot repeat a merge that the operator already completed.
    this.clearPrMergeRetryTimer(taskId);
    const existing = await store.getTask(taskId);
    if (existing?.status === "awaiting-approval") {
      /*
      FNXC:PullRequestMerge 2026-08-09-02:39:
      A branch-policy hold is operator-resumable only through this manual merge
      entry point. Clear its durable wait marker before enqueueing so the normal
      single-flight pump performs one fresh PR merge without consuming either retry budget.
      */
      await store.updateTask(taskId, {
        status: null,
        error: null,
        awaitingApprovalReason: null,
      });
    }

    return new Promise<MergeResult>((resolve, reject) => {
      let settled = false;
      let abort: () => void = () => undefined;
      const cleanup = () => {
        signal?.removeEventListener("abort", abort);
      };
      const resolver: MergeResolver = {
        graphOwnedPostMergeTraversal: options.graphOwnedPostMergeTraversal === true,
        resolve: (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      };
      abort = () => {
        this.removeMergeResolver(taskId, resolver);
        const deferred = this.capacityDeferredMerges.get(taskId);
        if (deferred) {
          deferred.resolvers = deferred.resolvers.filter((candidate) => candidate !== resolver);
          if (deferred.manual && deferred.resolvers.length === 0 && !this.hasMergeResolvers(taskId)) {
            clearTimeout(deferred.timer);
            this.capacityDeferredMerges.delete(taskId);
            this.capacityDeferredMergeTaskIds.delete(taskId);
          }
        }
        if (this.activeMergeTaskId === taskId) {
          this.mergeAbortController?.abort();
          this.mergeAbortController = null;
          this.activeMergeSession?.dispose();
          this.activeMergeSession = null;
        } else if (!this.hasMergeResolvers(taskId)) {
          this.mergeQueue = this.mergeQueue.filter((queuedTaskId) => queuedTaskId !== taskId);
          this.clearMergeActive(taskId);
        }
        resolver.reject(new Error(`Merge request for ${taskId} aborted`));
      };

      signal?.addEventListener("abort", abort, { once: true });
      this.addMergeResolver(taskId, resolver);

      // If this task is already queued or actively merging, wait for the
      // existing merge to finish rather than starting a second one.
      if (this.mergeActive.has(taskId) || this.capacityDeferredMergeTaskIds.has(taskId)) return;

      if (!this.internalEnqueueMerge(taskId)) {
        this.removeMergeResolver(taskId, resolver);
        /*
        FNXC:MergeWaitRefusal 2026-11-27-11:52 (RUFU-670):
        `internalEnqueueMerge` declines for two reasons and both are waits: the card is already
        merge-active in this process's single-flight pump, or it sits in the capacity-deferred set. This
        rejection is therefore the wait class the retry router now defers instead of parking; the
        literal lives in the shared leaf so the router reads what this line writes.
        */
        resolver.reject(new Error(`${MERGE_ENQUEUE_REJECTED_MESSAGE_PREFIX}${taskId}`));
      }
    });
  }

  /**
   * Merge entry point for the workflow graph interpreter's `merge` seam. Unlike
   * onMerge (the human "merge now" bypass), this honors the project's auto-merge
   * eligibility: when autoMerge is off (or the task isn't merge-eligible), it
   * does NOT force the merge. It resolves with `merged: false` so the seam treats
   * it as "manual merge required" and parks the task in review — preserving the
   * contract that autoMerge-off leaves in-review terminal until a human merges.
   */
  async requestInterpreterMerge(taskId: string, options: { signal?: AbortSignal; graphOwnedPostMergeTraversal?: boolean } = {}): Promise<MergeResult> {
    let task: Task | null = null;
    let settings: Settings | undefined;
    const store = this.runtime.getTaskStore();
    try {
      settings = await store.getSettings();
      task = await store.getTask(taskId);
    } catch {
      // Fall through to the not-eligible response below.
    }
    /* FNXC:WorkflowLifecycleColumns 2026-08-01-19:15 (fleet): merge eligibility asks whether the card is in
       ITS board's merge lane. With the literal, no card on a renamed board was ever eligible — auto-merge
       did not fail, it declined every card, which is why this class of defect has no error signature. */
    const eligibleReviewColumn = task
      ? (await resolveTaskLifecycleColumns(store, task.id))?.review ?? "in-review"
      : "in-review";
    const eligible = !!task && !!settings
      && task.column === eligibleReviewColumn
      && !settings.globalPause && !settings.enginePaused
      && (await this.allowInReviewMergeProcessing(task, settings, store))
      && !(task.paused && !task.mergeDetails?.mergeConfirmed);
    if (!eligible) {
      // A null task means the lookup failed or the task was deleted; never hand
      // back a MergeResult with `task` cast from null — callers dereference
      // result.task. Throw so the merge seam (which converts seam throws into a
      // clean "failure" outcome) parks the task for human review.
      if (!task) {
        throw new Error(`Interpreter merge for ${taskId} aborted: task not found (deleted or lookup failed)`);
      }
      runtimeLog.log(`Interpreter merge for ${taskId} not auto-eligible (autoMerge off / not ready) — manual merge required`);
      return {
        task,
        branch: task.branch ?? "",
        merged: false,
        // noOp signals "parked cleanly in review, awaiting human merge" so the
        // merge seam treats this as success rather than a graph failure.
        noOp: true,
        worktreeRemoved: false,
        branchDeleted: false,
      } as MergeResult;
    }
    // Eligible: route through the normal serialized merge path.
    return this.onMerge(taskId, { ...options, graphOwnedPostMergeTraversal: true });
  }

  private setAutomationSubsystemHealth(
    status: AutomationSubsystemHealth["status"],
    message: string,
  ): void {
    this.automationSubsystemHealth = {
      status,
      message,
      updatedAt: new Date().toISOString(),
    };
  }

  // ── Merge eligibility helpers (richer logic from dashboard.ts) ──

  /*
  FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
  RETAINED single-row log-content read — the ONLY place this file still greps log entries for the
  auto-heal predicate, and it runs exclusively on a task hydrated by a single-row fetch (the merge-queue
  drain), never on a board read. It answers the same truth table the predicate's removed log clause
  answered: ANY entry carrying ANY of the three literals. The literals are the projection module's own
  constants (imported, never re-spelled), and the kind priority matches the projection's: one entry
  carrying several literals reports the first (test, then build, then buffer).
  */
  private verificationFailureKindOfLog(log: ReadonlyArray<{ action?: string }> | undefined | null): VerificationBufferFailureKind | null {
    for (const entry of log ?? []) {
      if (typeof entry.action !== "string") continue;
      if (entry.action.includes(VERIFICATION_TEST_EXIT0_MARKER)) return "test";
      if (entry.action.includes(VERIFICATION_BUILD_EXIT0_MARKER)) return "build";
      if (entry.action.includes(VERIFICATION_BUFFER_OVERFLOW_MARKER)) return "buffer";
    }
    return null;
  }

  /*
  FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
  Batched projected verification kinds for the ids a caller names. Cost rule: the merge-enqueue path
  passes ONLY its retry-exhausted subset (usually zero ids → zero statements); the drain path never
  calls this (its rows are hydrated and answer through `verificationFailureKindOfLog`). Never throws:
  an in-memory project has no async layer, and a failed projection read must not take the merge sweep
  down — an absent kind answers null, which is the conservative "do not auto-heal" direction the
  retry-cooldown arm already covers.
  */
  private async readVerificationFailureKinds(taskIds: readonly string[]): Promise<Map<string, VerificationBufferFailureKind>> {
    const kinds = new Map<string, VerificationBufferFailureKind>();
    if (taskIds.length === 0) return kinds;
    const store = this.runtime.getTaskStore();
    const layer = store.asyncLayer;
    if (!layer) return kinds;
    try {
      const signals = await readTaskLogMarkerSignals(layer.db, taskLogProjectId(layer), taskIds);
      for (const [taskId, signal] of signals) {
        if (signal.status === "known" && signal.signals?.verificationBufferFailure) {
          kinds.set(taskId, signal.signals.verificationBufferFailure);
        }
      }
    } catch {
      return new Map();
    }
    return kinds;
  }

  /**
   * True when a retry-exhausted task in "in-review" has a verification buffer
   * failure that can be auto-healed by resetting mergeRetries and re-running.
   *
   * FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
   * The verification clause no longer greps `task.log`. It answers from the projected
   * verification signal (`verificationFailure`, REQUIRED): the merge-enqueue path passes the kind from
   * `readTaskLogMarkerSignals` (its rows carry no log column), and the merge-queue drain passes the kind
   * its single-row helper computed from the hydrated log. The error-side substrings, the retry budget,
   * and the resolved-lane parameter are untouched, so the predicate's truth table is byte-identical for
   * any caller that feeds it the same evidence the log scan used to see.
   */
  private hasAutoHealableVerificationBufferFailure(task: {
    mergeRetries?: number | null;
    column: string;
    error?: string | null;
  }, maxAutoMergeRetries: number, isReviewColumn?: boolean, verificationFailure: VerificationBufferFailureKind | null = null): boolean {
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-30-21:40:
    The review-lane question is a parameter with a documented literal default, the shape
    `shouldHoldActiveFileScopeLease` already uses in scheduler.ts. Both call sites pass the resolved
    answer; the default exists so an unconverted caller keeps exactly today's behaviour rather than
    silently changing meaning.

    Keyed on the literal, this returned false for every card on a renamed board, so a task whose
    merge verification died on a buffer-overflow error was never auto-healed — it sat retry-exhausted
    until a human reset it. The failure is invisible because "no auto-heal" looks identical to
    "nothing to heal".

    DELIBERATE-LITERAL — the unconverted-caller default, reviewed 2026-07-30-21:40.
    */
    const inReviewLane = isReviewColumn ?? task.column === "in-review";
    if (!inReviewLane) return false;
    if ((task.mergeRetries ?? 0) < maxAutoMergeRetries) return false;
    const err = task.error ?? "";
    const matchesVerificationError =
      err.includes("Deterministic test verification failed") ||
      err.includes("Deterministic build verification failed") ||
      err.includes("Build verification failed") ||
      err.includes("Test verification failed");
    if (!matchesVerificationError) return false;

    /*
    FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
    The projected signal replaces the log scan. `null` means "no verification failure" — the same answer
    the scan gave a log without any of the three literals, and the answer an `unknown`/`absent` envelope
    must give: an unprovable signal is never treated as a healable failure. Truncation caps the surfacing
    CODE slots only, never this kind, so a truncated envelope still answers from its stored kind.
    */
    return verificationFailure !== null;
  }

  /**
   * True when a retry-exhausted task has been idle long enough for a
   * 30-minute cooldown merge attempt.
   */
  private isRetryCooldownElapsed(task: { updatedAt?: string | null }): boolean {
    if (!task.updatedAt) return false;
    const updated = Date.parse(task.updatedAt);
    if (Number.isNaN(updated)) return false;
    return Date.now() - updated >= ProjectEngine.AUTO_MERGE_COOLDOWN_MS;
  }

  /**
   * Returns true if the task is eligible for auto-merge. Uses richer eligibility
   * checks: merge blocker, retry limit, auto-heal patterns, cooldown elapsed.
   */
  private canMergeTask(task: {
    id?: string;
    mergeRetries?: number | null;
    column: string;
    paused?: boolean;
    status?: string | null;
    error?: string | null;
    steps?: Array<{ status: string }>;
    workflowStepResults?: Array<{ status: string }>;
    log?: Array<{ action?: string }>;
    updatedAt?: string | null;
    mergeDetails?: { mergeConfirmed?: boolean } | null;
  }, maxAutoMergeRetries: number, reviewColumns?: ReadonlySet<string>, enforcePrRetryBackoff = false, resolvedMergeBlocker?: string | null, verificationFailure?: VerificationBufferFailureKind | null): boolean {
    /*
    FNXC:PostMergeEvidenceHold 2026-10-03-23:32:
    Landing proof bypasses pre-merge checks, not the resolved post-merge evidence hold. Re-admitting
    a rejected or pending gate every sweep only repeats finalization; it cannot produce new evidence.
    */
    /*
    FNXC:PostMergeEvidenceHold 2026-10-08-02:58 (RUFU-319):
    Second half of the `origin/main` block that the `origin-sync 2026-10-05` merge (9ecab8cae6) dropped: it kept
    the origin test and took the fork parent's unconditional `return true`. `resolveMergeGateBlocker` above is
    the one place that resolves this card's post-merge evidence requirement (contract-aware, one IR read per
    card), so honouring its answer here is what keeps a landed card whose required gate reported REVISE, PENDING
    or SKIPPED out of the merge pump instead of re-running finalization every tick to produce the same refusal.
    An absent gate still returns `true`: `getRequiredPostMergeEvidenceDecision` calls that outcome `resumable`
    precisely so the graph-resume lane can seed the gate, and the exemption for a board with no evidence
    reporter (RUFU-430) arrives as `undefined` blocker through the same argument.
    */
    if (task.mergeDetails?.mergeConfirmed) {
      return !resolvedMergeBlocker;
    }
    /*
    FNXC:MergeExecutionExclusion 2026-08-23-06:52:
    FN-180 closes the review-independent FN-175 race at the shared admission
    point. A live executor defers every queue feed; it is never turned into a
    failed task and merge-confirmed finalization remains above this guard.

    FNXC:MergeReadiness 2026-08-23-18:49:
    Forward resolved review lanes into the fallback blocker so custom workflow columns do not
    regress to the literal `in-review` after surrounding admission accepted the card.
    */
    if (task.id && isTaskExecutionLive(task.id, { activeSessionRegistry, executingTaskLock })) return false;
    if (resolvedMergeBlocker ?? this.options.getTaskMergeBlocker?.(task as Task, { reviewColumns })) return false;
    // Terminal failure: don't let the cooldown sweep re-attempt a merge that
    // already gave up (verification cap, conflict-bounce cap, or non-conflict
    // error). The task is parked for human/follow-up intervention.
    // A PR check wait is released solely by PrReconciler after a SHA-fenced
    // readiness observation. Sweeps must not turn ordinary CI latency into a
    // fresh merge attempt or consume its retry budget.
    if (task.status === "failed" || task.status === "awaiting-approval" || task.status === "awaiting-user-review" || task.status === "awaiting-pr-checks") return false;
    /*
    FNXC:AutoMergeRetries 2026-08-09-03:02:
    Retry backoff must be enforced at this shared admission point, not only by
    its timer: periodic sweeps, duplicate enqueue calls, and a restarted engine
    all reach canMergeTask. The retry update's timestamp is the durable anchor;
    absent, invalid, or elapsed timestamps fail open for legacy rows.
    */
    if (enforcePrRetryBackoff) {
      const notBefore = getPrMergeRetryNotBefore(task);
      if (notBefore !== null && notBefore > Date.now()) return false;
    }
    return (
      (task.mergeRetries ?? 0) < maxAutoMergeRetries ||
      this.hasAutoHealableVerificationBufferFailure(
        task,
        maxAutoMergeRetries,
        reviewColumns === undefined ? undefined : reviewColumns.has(task.column),
        /*
        FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
        The caller that has the verification evidence passes it: the enqueue sweep passes the projected
        kind (its rows carry no log column), the drain passes the kind it computed from the hydrated log.
        An absent argument answers null — the same "no verification failure" the log scan answered for a
        log without the three literals.
        */
        verificationFailure ?? null,
      ) ||
      this.isRetryCooldownElapsed(task)
    );
  }

  /*
  FNXC:MergeGateAuthority 2026-08-23-08:16:
  FN-180 requires queue admission to use the same selected-workflow, content-bound
  proof as direct merge doors. Capture is asynchronous because workspace evidence
  probes each repository; a failure becomes an unprovable descriptor and defers.
  */
  /**
   * FNXC:PreMergeAdmission 2026-10-12-18:20:
   * Dashboard Workflow Results and every merge door must evaluate the same current content proof.
   * Keep descriptor capture and stale-callback waiver resolution in this engine-owned boundary so a
   * displayed approval cannot silently omit the fingerprint evidence that closes merge admission.
   */
  async getPreMergeAdmissionDecision(taskId: string): Promise<{
    /*
    FNXC:WorkflowAdmissionReadCause 2026-12-03-15:20 (RUFU-1322 item 3):
    This return type used to hand the route two gate facts and drop everything else, so the cause the core
    helper had already classified could not reach the operator even once the helper started classifying it.
    `readFailure` is optional and enum-only: it says which read failed and what kind, never the error text.
    */
    gate: { requiredPreMergeStepIds: ReadonlySet<string>; resolution: string; readFailure?: WorkflowGateReadFailure };
    decision: PreMergeAdmissionDecision;
  }> {
    const store = this.runtime.getTaskStore();
    const task = await store.getTask(taskId);
    const settings = await store.getSettings();
    const admission = await this.resolvePreMergeAdmissionDecision(store, task, settings);
    return {
      gate: {
        requiredPreMergeStepIds: admission.gate.requiredPreMergeStepIds,
        resolution: admission.gate.resolution,
        ...(admission.gate.readFailure ? { readFailure: admission.gate.readFailure } : {}),
      },
      decision: admission.decision,
    };
  }

  private async resolvePreMergeAdmissionDecision(store: TaskStore, task: Task, settings: Settings) {
    const gate = await resolvePreMergeGateForTask(store, task.id, task.enabledWorkflowSteps, task);
    const mergeContent = await captureMergeContentDescriptor(task, {
      workspaceRootDir: this.config.workingDirectory,
      settings,
    });
    const staleReviewCallbackWaiver = {
      projectId: store.getProjectId() ?? "",
      effectiveAutoMerge: allowsAutoMergeProcessing(task, settings) && resolveEffectiveAutoMerge(task, settings),
      hasOpenFindings: task.workflowStepResults?.some((result) => result.findings?.some(isOpenWorkflowReviewFinding)) === true,
      receipts: await store.getStaleReviewCallbackWaiverReceipts(task.id),
    };
    return {
      gate,
      mergeContent,
      staleReviewCallbackWaiver,
      decision: evaluatePreMergeAdmissionDecision(task, {
        requiredPreMergeStepIds: gate.requiredPreMergeStepIds,
        mergeContent,
        staleReviewCallbackWaiver,
      }),
    };
  }

  private async resolveMergeGateBlocker(store: TaskStore, task: Task, settings: Settings): Promise<string | undefined> {
    /*
    FNXC:PostMergeEvidenceHold 2026-10-03-23:32:
    Confirmed work still bypasses pre-merge capture. An absent post-merge gate may be resumed by
    finalization, but an existing pending/rejected result must wait for its evidence owner instead
    of monopolizing the merge pump. Once approved, this read automatically admits finalization again.
    */
    /*
    FNXC:PostMergeEvidenceHold 2026-10-08-02:58 (RUFU-319):
    This block is `origin/main`'s, restored. The `origin-sync 2026-10-05` merge (9ecab8cae6) kept the
    origin TEST (`project-engine-post-merge-hold.test.ts`, same FNXC stamp) while taking the fork parent's
    one-line `if (mergeConfirmed) return undefined;`, so 14 of that file's cases went deterministically red
    with `expected true to be false`: a landed card whose required post-merge gate reported REVISE was
    admitted to the merge pump again every tick. Two corroborations that the production half — not the test
    — was the discarded side: `recoverConfirmedMergePush` had ZERO production callers left anywhere in
    `packages/engine/src` after the merge (its only call site was this block), and the surviving test spies
    it. Ported to the fork's shipped APIs rather than copied verbatim, because two of the three seams this
    block calls changed shape underneath it:
      1. the evidence requirement is now contract-dependent (RUFU-430/429/457), so the contract resolved here
         is threaded into all three calls — a board with no evidence reporter keeps its `not-applicable`
         exemption here exactly as the finalizer honors it, instead of this read resurrecting the
         waiver-per-landing refusal on every reporter-less board;
      2. `resumeMissingPostMergeGate` now takes the task plus `{ source, contract }` (RUFU-502/FN-9502) and is
         routed `auto-merge`, this being the auto-merge pump;
      3. the stale-merge-activity clear stays `updateTaskAtomic`-guarded on the same signature, so a card that
         moved under this read is left alone.
    */
    if (task.mergeDetails?.mergeConfirmed) {
      const evidenceContract = await resolvePostMergeEvidenceContract(store, { auditHost: store });
      /*
      FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450):
      The merge pump asks the same delivery-surface question the finalizer asks, from the same single
      resolution, so a landed card whose ref is gone cannot be told at the pump that it owes evidence the
      finalizer already agreed it cannot produce — and cannot be released at the pump while the finalizer
      still demands it.
      */
      const producerSurface = await resolvePostMergeProducerSurface(store, task);
      if (!await this.isMergePending(task.id)) await recoverConfirmedMergePush(store, task, settings);
      const decision = await getRequiredPostMergeEvidenceDecision(store, task, evidenceContract, producerSurface);
      if (decision.outcome !== "blocked") return undefined;
      /*
      FNXC:TerminalReseedSurface 2026-11-29-04:05 (RUFU-610 step 4):
      The pump used to discard the seam's return value. With the re-seed clamp now charging dispatches that
      never produced a report, a terminal refusal becomes reachable from this lane too, and a lane that
      cannot report it recreates the silent steady state RUFU-370 fixed for one lane: the card keeps its
      review hold, its worktree, and its file-scope lease while the pump that runs every tick keeps
      dispatching attempts the seam has already refused. So the terminal arm raises the SHARED idempotent
      operator notice the finalizer raises (keyed per card + gate + refusal + cooldown bucket) and returns the
      blocker sentence with the machine-readable terminal marker appended.

      Two boundaries this respects. The lane still performs no lifecycle move: the card stays in its review
      lane, nothing is paused, failed, or completed, and the merge blocker keeps standing so auto-merge
      defers rather than force-merging with the gate unanswered — which is what keeps this card off the
      publish-target candidate list exactly as before, only now with the reason visible. And only a TERMINAL
      refusal gets the marker: a seeded pass, or any transient refusal (an active continuation, a live
      checkout lease, a lease-renew race) keeps the plain unsuffixed blocker sentence, so the transient defer
      path stays byte-identical to what it was. `terminalBlocker` is hoisted above the stale-merge-activity
      clear below rather than returned early, so the housekeeping that clears a stale merge-active status while
      the gate stays unapproved is unchanged.
      */
      let terminalBlocker: string | undefined;
      if (isPostMergeGateRecoveryDue(task, decision) && !await this.isMergePending(task.id)) {
        const reseed = await resumeMissingPostMergeGate(store, task, { source: "auto-merge", contract: evidenceContract, producerSurface });
        if (isTerminalPostMergeReseedRefusal(reseed.reason)) {
          const evidenceBlocker = await getRequiredPostMergeEvidenceBlocker(store, task, evidenceContract, producerSurface)
            ?? `required post-merge evidence gate '${decision.gateId}' is not approved`;
          await notifyUnreachablePostMergeGate({
            store,
            messageStore: this.getMessageStore(),
            taskId: task.id,
            gateId: reseed.workflowStepId ?? decision.gateId,
            refusal: reseed.reason,
            evidenceBlocker,
          });
          terminalBlocker = unreachablePostMergeGateReason(evidenceBlocker, reseed.reason);
          await store.logEntry(task.id,
            `[post-merge] The merge pump cannot re-seed '${reseed.workflowStepId ?? decision.gateId}' ` 
            + `(${reseed.reason}); the card stays in review pending a human decision.`);
        }
      }
      if (!task.paused && !task.userPaused && !task.deletedAt && task.autoMerge !== false
        && !settings.globalPause && !settings.enginePaused && isMergeActiveStatus(task.status)
        && !isTaskExecutionLive(task.id, { activeSessionRegistry, executingTaskLock })
        && !await this.isMergePending(task.id)) {
        const cleared = await store.updateTaskAtomic(task.id, (current) => {
          if (current.updatedAt !== task.updatedAt || current.status !== task.status
            || this.mergeActive.has(task.id) || this.mergeQueue.includes(task.id)
            || this.capacityDeferredMergeTaskIds.has(task.id)
            || current.paused || current.userPaused || current.deletedAt
            || !current.mergeDetails?.mergeConfirmed
            || isTaskExecutionLive(task.id, { activeSessionRegistry, executingTaskLock })) return null;
          return { status: null };
        });
        if (cleared) await store.logEntry(task.id,
          `[post-merge] Landing is complete; cleared stale merge activity while '${decision.gateId}' remains ${decision.reason}. Verification evidence is unchanged.`);
      }
      return terminalBlocker
        ?? await getRequiredPostMergeEvidenceBlocker(store, task, evidenceContract, producerSurface)
        ?? `required post-merge evidence gate '${decision.gateId}' is not approved`;
    }
    const injected = this.options.getTaskMergeBlocker?.(task);
    if (injected || !Array.isArray(task.steps)) return injected ?? undefined;
    let admission;
    try {
      admission = await this.resolvePreMergeAdmissionDecision(store, task, settings);
    } catch {
      return "merge gate could not resolve the task workflow";
    }
    const { gate: mergeGate, mergeContent, staleReviewCallbackWaiver } = admission;
    if (mergeGate.provenance === "default" && !mergeGate.selectionAbsent) {
      return "merge gate could not resolve the task workflow";
    }
    const blocker = getTaskMergeBlocker(task, {
      reviewColumns: mergeGate.reviewColumns.size > 0 ? mergeGate.reviewColumns : new Set(["in-review"]),
      requiredPreMergeStepIds: deriveRequiredPreMergeStepIds(mergeGate),
      mergeContent,
      staleReviewCallbackWaiver,
    });
    /*
    FNXC:SyncMerge0924 2026-09-24-06:55 (merge origin/main 67c7d80531 → main):
    FN-9373 also added a queue-admission no-verdict re-seed here. Dropped: this line owns verdict-less
    gate re-seeding through the RUFU-217 sink lane (persisted three-strike budget + fixed-marker
    counting) and the deferral arm below; an unbudgeted queue seed would restart a crashed gate forever.
    The human-initiated routes (dashboard Retry → rerouteFailedNoVerdictPreMergeReview) stay: an
    operator click intentionally outranks the automatic budget.
    */
    /*
    FNXC:VerdictlessFailedGate 2026-09-14-13:32 (RUFU-217, AC2):
    The queue's in-place re-seed deferral widens from the literal not-run sentence to
    `not-run ∪ namesVerdictLessFailedGate`, read from the SAME blocker/gate/content resolution the
    queue already performed — one resolution per card, no second opinion. Without this arm a
    verdict-less gate refusal made the queue reject the card three times before self-healing noticed;
    now the queue itself keeps re-seeding until the rerun budget is spent. The stale-content and
    unprovable refusals fail the gate-name parse inside `namesVerdictLessFailedGate`, so the
    stale-lane branch below stays unreachable from this condition and keeps its exclusive routing.
    */
    if ((blocker === PRE_MERGE_STEPS_NOT_RUN_BLOCKER
      || namesVerdictLessFailedGate(task, blocker, { requiredPreMergeStepIds: mergeGate.requiredPreMergeStepIds, mergeContent }))
      && mergeContent.kind === "singular") {
      const reroute = await rerouteUnrunPreMergeGateToReview(store, task, {
        requiredPreMergeStepIds: mergeGate.requiredPreMergeStepIds,
        mergeContent,
        reseedLane: "merge-door",
      }).catch(() => ({ rerouted: false, reason: "no-unrun-gate" as const, nodeId: undefined, workflowStepId: undefined }));
      if (reroute.rerouted) {
        await store.logEntry(task.id, reroute.reason === "verdictless-seeded"
          ? "[pre-merge] The workflow graph was re-seeded at a required pre-merge gate whose last run died without a verdict."
          // FNXC:OwedVerdictSkipSeedable 2026-12-02-08:52 (RUFU-1212): the skipped row ran and reported
          // nothing; saying "never ran" here would send the operator looking for a missing row that exists.
          : reroute.reason === "owed-verdict-skip-seeded"
            ? "[pre-merge] The workflow graph was re-seeded at a required pre-merge gate whose terminal `skipped` row recorded no verdict and no operator waiver."
            : "[pre-merge] The workflow graph was re-seeded at an enabled pre-merge gate that never ran.");
        /*
        FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
        The third and last site where a re-seed pass announces itself with a History line, so the third floor
        stamp. Idempotent: the seam already charged the attempt, so this write is normally nothing.
        */
        if (reroute.nodeId) {
          await stampGateReseedAnnouncedPass({
            store,
            taskId: task.id,
            gateId: reroute.nodeId,
            lane: "merge-door",
            attempt: reroute.reseedAttempt,
          });
        }
      }
      /*
      FNXC:UnrunGateRefusalBounded 2026-11-03-16:08 (RUFU-655):
      This arm runs on every merge-lane pass, so an unguarded emit restates the same refusal forever:
      measured 23 rows in 12 minutes for one card whose review attempt was still `running` while the merge
      door kept re-evaluating it. A seed is a state change and always writes; a refusal writes on the
      transition into it (reason, named gate, or required-gate count changed). The durable task-log line
      above stays untouched because it is only written for a real seed.
      */
      if (shouldEmitUnrunPreMergeGateNotice({
        taskId: task.id,
        rerouted: reroute.rerouted,
        reason: reroute.reason,
        workflowStepId: reroute.workflowStepId,
        requiredGateCount: mergeGate.requiredPreMergeStepIds.size,
      })) {
        await emitBoundedRunAudit(store, {
          taskId: task.id, agentId: "merge-gate", runId: `${task.id}:merge-gate`, domain: "database",
          mutationType: "task:merge-unrun-pre-merge-gate-rerouted", target: task.id,
          metadata: { taskId: task.id, nodeId: reroute.nodeId, workflowStepId: reroute.workflowStepId, reason: reroute.reason, source: "merge-gate", missingGateCount: mergeGate.requiredPreMergeStepIds.size },
        });
      }
      /*
      FNXC:OwnerlessDeferralEscalation 2026-12-04-07:30 (RUFU-499):
      THIS is the arm the measured episode lived in. The drain refuses the card here (`canMergeTask` sees
      the returned blocker and never dispatches), so no `runAiMerge` call and no typed deferral arm ever
      ran - the card just stayed `status: null` in review while this lane re-refused it every pass and the
      seed lane wrote its bounded patience line. Bounded noise was RUFU-490's deliverable; OWNERSHIP was
      not, and RUFU-452 spent ~29 h with no status, no error, and no notification.

      Escalating here rather than only at the typed door is also the honest ordering: the seed lane's own
      refusal is already in hand (`reroute.reason`), so the operator-facing line says which recovery gave
      up, and the escalation re-proves it from live rows before it can park anything.
      */
      if (blocker === PRE_MERGE_STEPS_NOT_RUN_BLOCKER) {
        await surfaceUnrunGateDeferral(store, task.id, {
          requiredPreMergeStepIds: mergeGate.requiredPreMergeStepIds,
          seedRefusal: reroute.rerouted ? undefined : reroute.reason,
        });
      }
    }
    if (isStaleContentApprovalBlocker(blocker) && mergeContent.kind === "singular") {
      const reroute = await rerouteSingularStaleContentToReview(store, task, {
        requiredPreMergeStepIds: mergeGate.requiredPreMergeStepIds,
        mergeContent,
      }).catch(() => ({
        rerouted: false,
        reason: "no-progress" as const,
        nodeId: undefined,
        workflowStepId: undefined,
      }));
      await store.logEntry(
        task.id,
        `[pre-merge] Review lane '${reroute.nodeId ?? "unknown"}' approved older content; re-review is owned by the workflow graph (${reroute.reason}).`,
      );
      const auditKey = `${task.id}:${reroute.reason}`;
      if (!this.staleContentRerouteAuditKeys.has(auditKey)) {
        this.staleContentRerouteAuditKeys.add(auditKey);
        await emitBoundedRunAudit(store, {
          taskId: task.id,
          agentId: "merge-gate",
          runId: `${task.id}:merge-gate`,
          domain: "database",
          mutationType: "task:merge-stale-content-review-rerouted",
          target: task.id,
          metadata: {
            taskId: task.id,
            nodeId: reroute.nodeId,
            workflowStepId: reroute.workflowStepId,
            reason: reroute.reason,
          },
        });
      }
    }
    return blocker;
  }

  /**
   * Remove and return the highest-priority taskId from the merge queue.
   * Ordering: priority (urgent→low), then createdAt ASC, then id ASC — matching
   * the triage and scheduler comparators. Manual merges (onMerge resolvers) are
   * preferred over auto-merges so awaited callers aren't starved by a flood of
   * higher-priority auto-enqueues. IDs whose tasks can't be loaded fall back to
   * FIFO order so they still drain.
   */
  private async pickNextMergeTaskId(store: TaskStore): Promise<string | undefined> {
    if (this.mergeQueue.length === 0) return undefined;
    // A coordinator-selected merge must be dispatched before this queue's local
    // priority policy; otherwise the provider would reserve the old task but
    // this pump could start a newer one first.
    const admittedIndex = this.mergeQueue.findIndex((taskId) => this.coordinatorAdmittedMergeTaskIds.has(taskId));
    if (admittedIndex !== -1) return this.mergeQueue.splice(admittedIndex, 1)[0];
    // Fast path: with a single queued task there's nothing to reorder. Avoid an
    // extra getTask round-trip (and keep callers that mock getTask once happy).
    if (this.mergeQueue.length === 1) {
      return this.mergeQueue.shift();
    }

    // Snapshot the queue before awaiting. While we await store.getTask for
    // each id, stop() may clear mergeQueue and pause-handling may filter
    // entries out — so we never trust positional indices afterwards.
    const queueSnapshot = [...this.mergeQueue];
    const entries: Array<{ taskId: string; task: Task | undefined; manual: boolean; order: number }> = [];
    for (let i = 0; i < queueSnapshot.length; i++) {
      const taskId = queueSnapshot[i]!;
      const task = (await store.getTask(taskId).catch(() => undefined)) as Task | undefined;
      entries.push({
        taskId,
        task,
        manual: this.manualMergeResolvers.has(taskId),
        order: i,
      });
    }

    if (this.shuttingDown) return undefined;

    entries.sort((a, b) => {
      if (a.manual !== b.manual) return a.manual ? -1 : 1;
      if (a.task && b.task) return compareTasksByQueueOrder(a.task, b.task);
      if (a.task) return -1;
      if (b.task) return 1;
      return a.order - b.order;
    });

    // Find the highest-priority entry that is still in the live queue.
    // Concurrent mutations (pause filter, stop) may have removed entries.
    for (const entry of entries) {
      const liveIndex = this.mergeQueue.indexOf(entry.taskId);
      if (liveIndex !== -1) {
        this.mergeQueue.splice(liveIndex, 1);
        return entry.taskId;
      }
    }
    return undefined;
  }

  // FNXC:PostgresCutover 2026-07-04-00:00:
  // Async-cascaded to use getMergeRequestRecordAsync (the PG-backed read) so
  // shadow-dequeue parity works in backend mode. The single caller (the merge
  // loop at line ~1868) already runs in an async while-loop.
  private async getShadowMergeRequestCandidateId(): Promise<string | null> {
    const store = this.runtime.getTaskStore() as TaskStore & {
      getMergeRequestRecordAsync?: (taskId: string) => Promise<{ state: string } | null>;
    };
    if (typeof store.getMergeRequestRecordAsync !== "function") {
      return null;
    }

    for (const queuedTaskId of this.mergeQueue) {
      const record = await store.getMergeRequestRecordAsync(queuedTaskId);
      if (!record) continue;
      if (record.state === "manual-required") continue;
      if (record.state === "queued" || record.state === "retrying" || record.state === "running") {
        return queuedTaskId;
      }
    }
    return null;
  }

  private emitMergeRequestShadowDequeueParity(legacyTaskId: string, shadowTaskId: string | null): void {
    emitMergeRequestShadowDequeueParityAudit(this.runtime.getTaskStore(), legacyTaskId, shadowTaskId);
  }

  /*
  FNXC:PullRequestMerge 2026-08-09-04:05:
  PR retry backoff is persisted through the retry update timestamp, but its wakeup
  is process-local. Keep one shutdown-safe timer per task and allow an admission
  rejection to restore that wakeup, so a restart or duplicate enqueue cannot drop
  a real retry until the cooldown sweep happens to notice it.
  */
  private clearPrMergeRetryTimer(taskId: string): void {
    const timer = this.prMergeRetryTimers.get(taskId);
    if (!timer) return;
    clearTimeout(timer);
    this.prMergeRetryTimers.delete(taskId);
  }

  private schedulePrMergeRetry(taskId: string, notBefore: number): void {
    if (this.shuttingDown || this.prMergeRetryTimers.has(taskId)) return;
    const delayMs = Math.max(0, notBefore - Date.now());
    const timer = setTimeout(() => {
      this.prMergeRetryTimers.delete(taskId);
      if (!this.shuttingDown) this.internalEnqueueMerge(taskId);
    }, delayMs);
    timer.unref?.();
    this.prMergeRetryTimers.set(taskId, timer);
  }

  private internalEnqueueMerge(taskId: string): boolean {
    if (this.shuttingDown || !this.started) return false;
    if (this.mergeRetryResetTaskIds.has(taskId)) {
      this.mergeEnqueueDeferredByRetryReset.add(taskId);
      return true;
    }
    if (this.capacityDeferredMergeTaskIds.has(taskId)) return false;
    if (this.mergeActive.has(taskId)) {
      // Distinguish "actually being processed" (queued or active) from a
      // leaked entry. Reconcile leaks immediately so recovery paths and fresh
      // in-review handoffs can make forward progress without waiting for the
      // periodic maintenance sweep.
      const isActuallyLive =
        this.mergeQueue.includes(taskId) || this.activeMergeTaskId === taskId;
      if (!isActuallyLive) {
        runtimeLog.warn(
          `internalEnqueueMerge(${taskId}): skipped — mergeActive entry is leaked (not queued, not active). Reconciling stale entry and retrying enqueue now.`,
        );
        this.clearMergeActive(taskId);
      } else {
        return false;
      }
    }
    this.markMergeActive(taskId);
    this.mergeQueue.push(taskId);
    void this.drainMergeQueue().catch((err: unknown) => {
      runtimeLog.error(
        `Merge queue drain failed unexpectedly: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
    return true;
  }

  /*
  FNXC:MergeQueue 2026-07-15-09:41:
  Operator-visible hang: pause/cancel aborted the merge AbortController and disposed the session, but runAiMerge/promptWithFallback often keeps awaiting a wedged agent tool (e.g. fn_task_show) that never observes the signal. drainMergeQueue stayed parked on that await with mergeRunning=true, so no card got a merging badge and later enqueues no-op'd. Race the merge work with the abort signal so pause always unblocks the single-flight pump even when the agent ignores abort; dispose remains best-effort cleanup for the orphan session.
  */
  private createMergeAbortedError(taskId: string): Error {
    // Name-tagged Error (not a class import) so test mocks of merger.js stay compatible and catch paths that match err.name === "MergeAbortedError" keep working.
    const err = new Error(`Merge aborted for ${taskId}: pause or cancel requested`);
    err.name = "MergeAbortedError";
    return err;
  }

  private raceMergeWithAbort<T>(work: Promise<T>, signal: AbortSignal, taskId: string): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(this.createMergeAbortedError(taskId));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        reject(this.createMergeAbortedError(taskId));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      work.then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  /**
   * Filter a sweep's listTasks() result to merge-eligible tasks, sort by
   * priority (urgent → low, then createdAt ASC, then id ASC), and enqueue.
   * Sorting before enqueue matters because each enqueue may immediately
   * trigger drainMergeQueue's single-item fast path, so the first task
   * pushed wins. listTasks returns createdAt ASC — without this sort an
   * older low-priority task would start before a later urgent one.
   */
  private async allowInReviewMergeProcessing(task: Pick<Task, "branchContext" | "autoMerge" | "autoMergeProvenance">, settings: Pick<Settings, "autoMerge">, store: Partial<Pick<TaskStore, "getBranchGroup">> = this.runtime.getTaskStore()): Promise<boolean> {
    // FNXC:SharedBranchMemberHold 2026-08-08-01:58: project Off is operator
    // consent for every non-opted-in member, so evaluate it before liveness.
    if (hasSharedBranchMemberAutoMergeHold(task, settings)) return false;

    const groupId = task.branchContext?.groupId?.trim();
    const branchGroup = groupId ? await store.getBranchGroup?.(groupId) : null;
    const projectDefaultBranch = await resolveIntegrationBranch(this.config.workingDirectory, settings as Settings);
    if (isLiveSharedBranchGroupMemberIntegration(task, branchGroup, projectDefaultBranch)) {
      return true;
    }

    /*
    FNXC:AutoMergeHold 2026-08-05-23:35:
    A shared member with a missing, closed, or default-branch group is no longer
    an intermediate integration. Its false task value must use the standalone
    manual-release path even when project auto-merge is enabled.
    */
    if (task.autoMerge === false && groupId) return false;
    return allowsAutoMergeProcessing(task, settings);
  }

  private async emitLegacyAutoMergeStampAdvisory(store: TaskStore): Promise<void> {
    if (this.legacyAutoMergeStampAdvisoryEmitted) {
      return;
    }
    this.legacyAutoMergeStampAdvisoryEmitted = true;

    try {
      const candidates = (await this.listTasksInLaneRoles(store, REVIEW_ROLES))
        .filter((task) => task.autoMerge === true && task.autoMergeProvenance !== "user");
      if (candidates.length === 0) {
        return;
      }

      const taskIds = candidates.map((task) => task.id);
      runtimeLog.warn(
        `Global auto-merge was turned off, but ${taskIds.length} legacy in-review task(s) still have task.autoMerge=true without user provenance and may continue to auto-merge: ${taskIds.join(", ")}. Run reconcileLegacyAutoMergeStamps({ apply: true }) to clear these legacy stamps after review.`,
      );
      void emitBoundedRunAudit(store, {
        agentId: "system",
        runId: `legacy-auto-merge-stamp-advisory-${Date.now()}`,
        domain: "database",
        mutationType: "task:auto-merge-legacy-stamp-advisory",
        target: "settings.autoMerge",
        metadata: {
          taskIds,
          candidateCount: taskIds.length,
          recommendation: "Run reconcileLegacyAutoMergeStamps({ apply: true }) to clear legacy stamps after operator review.",
          changedTaskState: false,
        },
      }, { log: runtimeLog });
    } catch (err: unknown) {
      runtimeLog.warn(
        `Legacy auto-merge stamp advisory failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async enqueueEligibleInReviewTasks(tasks: readonly Task[], settings: Pick<Settings, "autoMerge" | "maxAutoMergeRetries">): Promise<number> {    const maxAutoMergeRetries = resolveMaxAutoMergeRetries(settings);
    /*
    FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452):
    A positively-known slave never ENQUEUES a merge — the chokepoint guards in `runAiMerge` /
    `landWorkspaceTask` would only defer it, so enqueuing first is pointless enqueue/defer churn.
    The early return stops the sweep BEFORE the chokepoint (the only path that does); the owner
    engine's sweep is unchanged and re-admits deferred cards through `classifyMergeSweepAdmission`.
    ONE visible log line per project per process (the
    `deterministicMergerModeDeprecationWarnedProjects` once-per-key pattern) so a silently-held
    lane never contradicts the codebase's own anti-silence rule.
    */
    if (!canMergeLocallyOnThisNode()) {
      const sweepHoldKey = this.options.projectId ?? this.config.workingDirectory;
      if (!mergeSlaveSweepHeldProjectsLogged.has(sweepHoldKey)) {
        mergeSlaveSweepHeldProjectsLogged.add(sweepHoldKey);
        runtimeLog.log(
          `[merge-sweep] project ${sweepHoldKey}: slave scope installed — merge sweep held; the project owner's engine owns merges for this project (RUFU-1452)`,
        );
      }
      return 0;
    }
    const enforcePrRetryBackoff = (this.options.getMergeStrategy?.(settings as Settings) ?? "direct") === "pull-request";
    // FNXC:PostgresCutover 2026-07-10: allowInReviewMergeProcessing awaits the
    // async getBranchGroup read on the PG branch, so eligibility resolves per
    // task before the sync priority sort.
    /*
    FNXC:WorkflowLifecycleColumns 2026-07-30-21:40:
    Resolve each unpaused card's review lane BEFORE the sync filter, sharing ONE cache set across the sweep
    per the caller-owned-cache contract — a board spanning three workflows must read three IRs, not one per
    card.

    Resolution is restricted to cards that survive the `paused` check so a paused backlog cannot make this
    sweep resolve an IR per card for nothing.

    FNXC:WorkflowResolutionReadAmplification 2026-11-29-21:00 (RUFU-588):
    This loop is the sweep that parks the auto-merge queue, and it used to `await` a per-card resolution
    serially over every unpaused card. The shared IR cache bounded DEFINITION reads only, so each iteration
    still suspended on its own `task_workflow_selection` SELECT — one parked frame per card, each pinning the
    task list it was iterating, which is the retention shape the OOM heap named. One batch pass now covers the
    set; the per-card lane answer is unchanged.
    */
    const unpaused = tasks.filter((t) => !t.paused);
    const resolutionPass = await createWorkflowResolutionPass(
      this.runtime.getTaskStore(),
      unpaused.map((t) => t.id),
    );
    const reviewLaneByTaskId = new Map<string, string | undefined>();
    for (const t of unpaused) {
      reviewLaneByTaskId.set(t.id, (await resolutionPass.lanesFor(t.id))?.review);
    }
    const mergeBlockerByTaskId = new Map<string, string | undefined>();
    for (const task of unpaused) {
      mergeBlockerByTaskId.set(task.id, await this.resolveMergeGateBlocker(this.runtime.getTaskStore(), task, settings as Settings));
    }
    /*
    FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
    These rows come from `listTasksInLaneRoles`, whose read is ALREADY log-free — so the auto-heal
    clause's old log scan answered `false` on every row here (the measured dead clause; the retry
    cooldown arm rescued the cards). The verification evidence now arrives as the projected signal, read
    ONCE per pass for the retry-exhausted subset only (the predicate's auto-heal arm is unreachable
    below the retry cap, so the subset is usually empty → zero statements). A row that DOES carry log
    content (a caller that supplied hydrated tasks) keeps answering from its log through the retained
    single-row helper, so a directly-supplied task is byte-identical to the pre-flip behaviour. A
    log-free row arrives as `log: []`, never `undefined` — the discriminator is emptiness, not
    `Array.isArray`.
    */
    const carriesLogContent = (t: Task): boolean => Array.isArray(t.log) && t.log.length > 0;
    const projectedVerificationIds = unpaused
      .filter((t) => (t.mergeRetries ?? 0) >= maxAutoMergeRetries && !carriesLogContent(t))
      .map((t) => t.id);
    const projectedVerificationKinds = projectedVerificationIds.length > 0
      ? await this.readVerificationFailureKinds(projectedVerificationIds)
      : new Map<string, VerificationBufferFailureKind>();
    const candidates = unpaused.filter((t) => {
      const reviewLane = reviewLaneByTaskId.get(t.id);
      return this.canMergeTask(
        t as any,
        maxAutoMergeRetries,
        reviewLane === undefined ? undefined : new Set([reviewLane]),
        enforcePrRetryBackoff,
        mergeBlockerByTaskId.get(t.id),
        carriesLogContent(t)
          ? this.verificationFailureKindOfLog(t.log)
          : projectedVerificationKinds.get(t.id) ?? null,
      );
    }) as Task[];
    const allowFlags = await Promise.all(candidates.map((t) => this.allowInReviewMergeProcessing(t, settings, this.runtime.getTaskStore())));
    /*
    FNXC:MergeAuthority 2026-08-23-18:05 (FN-9191 + FN-9193 wedges):
    THIS SWEEP NO LONGER INITIATES MERGES. The workflow graph owns the decision — its `merge-attempt`
    node calls `requestInterpreterMerge` directly — and this sweep is demoted to servicing merges the
    graph already authorized (see `classifyMergeSweepAdmission`). Everything it used to judge on
    (column, steps, status, retry budget) is still applied above by `canMergeTask`; this gate is the
    additional proof of graph authority that column/step state cannot supply.

    Refusals are logged per card, once per (task, reason), because a card silently held out of the
    merge queue is the exact failure mode this whole area keeps producing: no error, no event, just a
    card that never merges. `mergeSweepHoldReasons` is in-memory and cleared when the card is admitted
    or leaves the sweep, so a genuine long hold does not re-log every 15s.
    */
    const sweepBatch = await this.loadMergeSweepBatch(candidates);
    const admissions = await mapWithConcurrency(
      candidates,
      MERGE_SWEEP_CLASSIFICATION_CONCURRENCY,
      (t) => this.classifyMergeSweepCandidate(t, resolutionPass.irCache, sweepBatch, {}, resolutionPass),
    );
    /* Prune the log de-duplicator to this sweep's candidates (review finding #11): a card that left
       review by ANY route — merged, rebounded, paused, replanned — drops its entry here, so the
       map cannot accumulate ids for cards this sweep no longer sees. */
    const candidateIds = new Set(candidates.map((t) => t.id));
    for (const heldTaskId of [...this.mergeSweepHoldReasons.keys()]) {
      if (!candidateIds.has(heldTaskId)) this.mergeSweepHoldReasons.delete(heldTaskId);
    }
    const eligible = sortTasksByQueueOrder(
      candidates.filter((t, i) => {
        if (!allowFlags[i]) return false;
        const admission = admissions[i]!;
        if (!admission.admit) {
          const previous = this.mergeSweepHoldReasons.get(t.id);
          if (previous !== admission.reason) {
            this.mergeSweepHoldReasons.set(t.id, admission.reason);
            runtimeLog.log(`Auto-merge sweep holding ${t.id}: ${admission.reason} (graph owns the merge decision)`);
          }
          return false;
        }
        this.mergeSweepHoldReasons.delete(t.id);
        return true;
      }),
    );
    for (const t of eligible) {
      this.internalEnqueueMerge(t.id);
    }
    return eligible.length;
  }

  /*
  FNXC:MergeAuthority 2026-08-23-18:05 (FN-9191 + FN-9193 wedges):
  Gather the sweep-admission inputs for one candidate. Probes are best-effort, but they do NOT all
  degrade in the same direction — the direction is chosen per probe by what a wrong answer costs:

    - liveness, continuations: a throw must not wedge the whole lane, and the classifier's other
      fences still hold, so they degrade toward "not live" / "unreadable" (the latter refuses
      initiation on its own — see `continuationsReadable`).
    - `gatesSatisfied`: the ONE deliberate fail-CLOSED probe (review finding #8). If we cannot prove
      the pre-merge gates are satisfied we must not start a merge; withholding costs a delay, while
      admitting costs an unreviewed branch on the target. The real door re-checks authoritatively.

  MULTI-REPO / WORKSPACE (and shared-branch groups) resolve through the SAME rules, deliberately:
    - `branch-group-member-integration` and `branch-group-promotion` are merge-region kinds, so a
      shared-branch member parked at either is admitted like any other merge-region card.
    - A workspace sub-repo land registers `workspace-repo-land` / `workspace-repo-acquire` paths in
      `activeSessionRegistry`, so a task mid-land reads as live and is held — this is what stops a
      second dispatch racing a partial land.
    - A workspace partial land re-enqueues through `internalEnqueueMerge` directly (the error path
      below), which never consults this gate; the merging status it leaves also satisfies
      `interruptedMergeAttempt` so a restarted engine re-drives the same land.
    - `isMergePending` covers the cross-node case: another engine holding a durable merge-dispatch
      lease reads as live here, so two nodes on one central DB cannot both dispatch the same land.
      NOTE it answers `true` from its OWN catch on an unreadable lease probe (see its FNXC note), so
      a persistently broken lease read holds every card in this lane rather than racing another
      node. That is the intended conservative direction; it is not a silent no-op.

  `batch` carries the sweep-wide batched reads (review finding #10) so this runs at O(1) queries per
  poll instead of O(cards). It is optional: single-card callers (the column-entry handoff, the
  unpause re-enqueue, the pre-dispatch re-check) pass nothing and fall back to per-task reads.
  */
  private async classifyMergeSweepCandidate(
    task: Task,
    irCache: Map<string, WorkflowIr>,
    batch?: MergeSweepBatch,
    opts: { ignoreOwnMergePipeline?: boolean } = {},
    /*
    FNXC:WorkflowResolutionReadAmplification 2026-11-29-21:20 (RUFU-588):
    The merge sweep classifies every candidate through this method in one `Promise.all`, and the resolution
    below carried only the IR cache — so the fan-out issued one `task_workflow_selection` SELECT per candidate
    and parked a frame per card over the whole review lane. A caller that owns a batch pass hands it in here;
    a one-off caller (the FN-3900 rescue on column entry) keeps the uncached path, where a single read for a
    single card is the honest cost.
    */
    pass?: WorkflowResolutionPass,
  ): Promise<MergeSweepAdmission> {
    const store = this.runtime.getTaskStore();

    /*
    WHOSE GRAPH IS THIS? (review finding #5) `resolveWorkflowIrForTask` never returns null — it
    degrades to `builtin:coding` — so `!!ir` was always true and a card on a missing/malformed
    workflow was judged against a graph that is not its own. `selectionAbsent` separates "no
    selection stored, so the project default IS this card's workflow" (trustworthy) from "a named
    selection that failed to resolve" (not this card's graph; positions unusable).
    */
    let irTrust: "cards-own" | "effective-default" | "unresolved-selection" = "unresolved-selection";
    let ir: WorkflowIr | null = null;
    try {
      const resolved = pass
        ? await pass.provenanceFor(task.id)
        : await resolveWorkflowIrForTaskWithProvenance(store, task.id, irCache);
      if (!resolved) throw new Error("resolution-pass-miss");
      ir = resolved.ir;
      irTrust = resolved.source === "selection"
        ? "cards-own"
        : resolved.selectionAbsent === true ? "effective-default" : "unresolved-selection";
    } catch {
      ir = null;
      irTrust = "unresolved-selection";
    }

    /* Any live surface owned by this task, plus the pump's own in-flight window and the durable
       cross-node merge-dispatch lease. Probe failures read as NOT live: a broken probe must not
       wedge every card, and the graph-position checks below still carry the invariant. */
    let hasLiveSession = false;
    try {
      /*
      FNXC:MergeAuthority 2026-08-23-20:05 (FN-3900 interaction):
      TWO DIFFERENT QUESTIONS wear the word "live". Session liveness — an executor remediating, a
      review step running, a workspace sub-repo land — means SOMEONE ELSE owns this card, and that
      is the FN-9193 window; it always defers. This engine's own merge pipeline state
      (`activeMergeTaskId` / `isMergePending`) means only "this card's merge is already queued or
      running", which is queue DEDUPE — and `internalEnqueueMerge` already reconciles that. Callers
      whose whole job is to (re-)enqueue a card the pump may already hold, like the FN-3900 leaked
      `mergeActive` rescue on column entry, pass `ignoreOwnMergePipeline` so pipeline state does not
      read as someone else's work. Authority and session liveness still apply to them.
      */
      hasLiveSession = executingTaskLock.has(task.id)
        || activeSessionRegistry.pathsForTask(task.id).length > 0
        || (!opts.ignoreOwnMergePipeline
          && (this.activeMergeTaskId === task.id || await this.isMergePending(task.id)));
    } catch {
      hasLiveSession = false;
    }

    /* ACTIVE `kind:"task"` continuations only. A cancelled/exhausted row is finished work, not a
       live wait — the same reading `onSuspend` uses when it decides whether to seed a successor.
       An unreadable read is reported as such (review finding #4), never as "none scheduled". */
    let continuationPositions: MergeRegionPosition[] = [];
    let continuationsReadable = true;
    try {
      /* A store with no continuation API cannot HAVE continuations — that is an empty answer, not
         an unreadable one. Only a throw from a method that exists means "we could not find out". */
      const readContinuations = (store as Partial<TaskStore>).listWorkflowWorkItemsForTask;
      const items = batch?.continuations
        ? batch.continuations.get(task.id) ?? []
        : typeof readContinuations === "function"
          ? await readContinuations.call(store, task.id, { kinds: ["task"] })
          : [];
      continuationPositions = items
        .filter((item) => (ACTIVE_WORKFLOW_WORK_ITEM_STATES as readonly string[]).includes(item.state))
        .map((item) => (ir ? classifyWorkflowNodeMergeRegion(ir, item.nodeId) : "unknown"));
    } catch {
      continuationsReadable = false;
      continuationPositions = [];
    }
    if (batch && !batch.continuationsReadable) continuationsReadable = false;

    /* Only consulted when the task's own status is not already merge-active, since either proves
       the same thing and the status needs no query. */
    let mergeRequestActive = false;
    if (!isActiveMergeStatus(task.status)) {
      try {
        mergeRequestActive = batch?.mergeRequests
          ? isActiveMergeRequestState(batch.mergeRequests.get(task.id)?.state)
          : isActiveMergeRequestState((await store.getMergeRequestRecordAsync?.(task.id))?.state);
      } catch {
        mergeRequestActive = false;
      }
    }

    let gatesSatisfied = true;
    try {
      const settings = await store.getSettings();
      const mergeContent = await captureMergeContentDescriptor(task, {
        workspaceRootDir: this.config.workingDirectory,
        settings,
      });
      const receipts = await store.getStaleReviewCallbackWaiverReceipts(task.id);
      const reviewColumns = new Set<string>([task.column]);
      /* `steps` is optional on partially-hydrated rows; the door dereferences it unconditionally. */
      gatesSatisfied = !getTaskMergeBlocker({ ...task, steps: task.steps ?? [] }, {
        reviewColumns,
        requiredPreMergeStepIds: ir ? resolveRequiredPreMergeStepIds(ir, task.enabledWorkflowSteps) : undefined,
        mergeContent,
        staleReviewCallbackWaiver: {
          projectId: store.getProjectId() ?? "",
          effectiveAutoMerge: allowsAutoMergeProcessing(task, settings) && resolveEffectiveAutoMerge(task, settings),
          hasOpenFindings: task.workflowStepResults?.some((result) => result.findings?.some(isOpenWorkflowReviewFinding)) === true,
          receipts,
        },
      });
    } catch {
      gatesSatisfied = false;
    }

    const updatedAtMs = Date.parse(task.updatedAt ?? "");
    const quiescentMs = Number.isFinite(updatedAtMs) ? Math.max(0, Date.now() - updatedAtMs) : Number.POSITIVE_INFINITY;

    return classifyMergeSweepAdmission({
      irTrust,
      continuationPositions,
      continuationsReadable,
      mergeConfirmed: task.mergeDetails?.mergeConfirmed === true,
      hasLiveSession,
      interruptedMergeAttempt: isActiveMergeStatus(task.status) || mergeRequestActive,
      quiescentMs,
      gatesSatisfied,
    });
  }

  /*
  FNXC:MergeAuthority 2026-08-23-20:05 (review finding #10):
  One batched read per sweep instead of one per card. The sweep asks the same two questions of every
  review-lane card on every 15s poll; per-task reads made that 2N queries. A failed batch read is
  reported as unreadable rather than as empty, so it refuses initiation exactly like the per-task
  failure path does.
  */
  /*
  FNXC:MergeAuthority 2026-08-23-20:05 (review finding #2):
  Position-only dispatch guard. Answers ONE question — "do this card's active continuations still
  place it inside its workflow's merge region?" — and fails OPEN on every uncertainty (unreadable
  continuations, an unresolvable workflow, no continuation at all), because the merge door behind it
  is the authority on everything else. A card with NO active continuation is authorized here by
  design: that is the shape of the interrupted-merge and quiescent-stall recoveries.
  */
  private async isDispatchStillGraphAuthorized(task: Task): Promise<boolean> {
    const store = this.runtime.getTaskStore() as Partial<TaskStore>;
    try {
      const readContinuations = store.listWorkflowWorkItemsForTask;
      if (typeof readContinuations !== "function") return true;
      const items = await readContinuations.call(this.runtime.getTaskStore(), task.id, { kinds: ["task"] });
      const active = items.filter((item) => (ACTIVE_WORKFLOW_WORK_ITEM_STATES as readonly string[]).includes(item.state));
      if (active.length === 0) return true;
      const resolved = await resolveWorkflowIrForTaskWithProvenance(this.runtime.getTaskStore(), task.id);
      if (resolved.source !== "selection" && resolved.selectionAbsent !== true) return true;
      return active.some((item) => classifyWorkflowNodeMergeRegion(resolved.ir, item.nodeId) !== "outside-merge-region");
    } catch {
      return true;
    }
  }

  private async loadMergeSweepBatch(candidates: readonly Task[]): Promise<MergeSweepBatch> {
    const store = this.runtime.getTaskStore() as Partial<TaskStore>;
    const ids = candidates.map((t) => t.id);
    const batch: MergeSweepBatch = { continuationsReadable: true };
    if (ids.length === 0) return batch;
    try {
      batch.continuations = typeof store.listWorkflowWorkItemsForTasks === "function"
        ? await store.listWorkflowWorkItemsForTasks.call(this.runtime.getTaskStore(), ids, { kinds: ["task"] })
        : undefined;
    } catch {
      batch.continuations = undefined;
      batch.continuationsReadable = false;
    }
    /* A merge-request read failure only costs the `interrupted-merge-attempt` reason, which the
       merging status also proves, so it degrades to "no record" rather than to unreadable. */
    try {
      batch.mergeRequests = typeof store.getMergeRequestRecordsAsync === "function"
        ? await store.getMergeRequestRecordsAsync.call(this.runtime.getTaskStore(), ids)
        : undefined;
    } catch {
      batch.mergeRequests = undefined;
    }
    return batch;
  }

  private reconcileStaleMergeActive(): number {
    let cleared = 0;
    for (const taskId of [...this.mergeActive]) {
      if (taskId === this.activeMergeTaskId) continue;
      if (this.mergeQueue.includes(taskId)) continue;
      this.clearMergeActive(taskId);
      cleared++;
    }
    return cleared;
  }

  /**
   * FNXC:PlannerOversight 2026-07-04-00:00:
   * Bounded, gated poll over in-flight tasks (in-progress/in-review). For
   * each task, resolves the effective planner oversight level and, unless it
   * is "off" or the task resolves to no watched stage, records one
   * `OverseerStageObservation` via `PlannerOverseerMonitor#observeTask`.
   * Records-only: no lifecycle mutation, retry, or notification here.
   * Cleared on `stop()`. Never an unbounded loop — a single bounded
   * `setInterval` at a conservative cadence.
   */
  private startPlannerOverseerPoll(store: TaskStore): void {
    if (this.plannerOverseerPollTimer) {
      return;
    }
    this.plannerOverseerPollTimer = setInterval(() => {
      void this.pollPlannerOverseer(store);
    }, ProjectEngine.PLANNER_OVERSEER_POLL_INTERVAL_MS);
  }

  private async pollPlannerOverseer(store: TaskStore): Promise<void> {
    if (!this.plannerOverseer || this.shuttingDown) {
      return;
    }
    const overseer = this.plannerOverseer;
    try {
      /*
      FNXC:LaneRoleReadLogProjection 2026-11-05-16:50 (RUFU-756):
      This sweep observes stages. It reads `task.id` and the effective settings, and it is the single
      most frequent whole-board read in the process (45 s cadence x one engine per project). No part of
      the overseer/planner path reads `task.log`, so this pass opts out of the column that makes up 90 %
      of the board's text.

      FNXC:LaneRoleReadLogProjection 2026-11-06-01:34 (RUFU-584):
      The two explicit `excludeLog: true` arguments that this comment used to require are gone, because
      `listTasksInLaneRoles` now excludes the column unless a caller asks for it. This sweep remains the
      consumer that most needed the narrowing; it is no longer the only one holding it.
      */
      /*
      FNXC:HeapRetention 2026-12-15-23:10:
      RUFU-1438: the poll consumer declares its AUDITED read set, not the shared lane-role default.
      The full function body plus every file under engine/src/overseer were read for wide-field access:
      the poll path reads `workflowStepResults` (planner-overseer.ts reviewGateStallReason +
      latestExecutionEvidenceMs, FN-7743/RUFU-308) and `source` (planner-steering-ledger.ts readEpisode,
      the RUFU-586 durable budget), plus only always-selected narrow columns (id, column, status, prInfo,
      reviewState, paused, pausedReason, workflowTransitionNotification, updatedAt, columnMovedAt,
      plannerOversightLevel, stepReports, error, worktree, mergeDetails, branch). It never reads
      description, summary, steps, or attachments - those were pure supply on the hottest whole-board
      read in the process. The measured heap multiplicities (139k steering strings, 132k/134k node-id
      strings) ride the workflowStepResults/comments families; this narrowing drops the never-read text
      payloads while keeping the two families the consumer reads. Pinned by the retention bound test.
      */
      const pollFields: readonly TaskListReadField[] = ["workflowStepResults", "source"];
      const [inProgress, inReview] = await Promise.all([
        this.listTasksInLaneRoles(store, ["countsTowardWip"], { fields: pollFields }).catch(() => [] as Task[]),
        this.listTasksInLaneRoles(store, REVIEW_ROLES, { fields: pollFields }).catch(() => [] as Task[]),
      ]);
      const inFlight = [...inProgress, ...inReview];
      const inFlightIds = new Set(inFlight.map((t) => t.id));
      // FN-7514: fetch global engine Settings ONCE per poll cycle (not per
      // task) so `PlannerRecoveryController.tick`'s human-control guard can
      // consult `allowsAutoMergeProcessing(task, settings)` — the same
      // FN-5147 predicate `self-healing.ts` gates lifecycle mutation on.
      const engineSettings = await store.getSettings().catch(() => undefined);
      // FNXC:PlannerOversight 2026-07-14-00:10: keep session-advisor human-control on live settings.
      this.sessionAdvisor?.setSettings(engineSettings);

      /* One IR cache for the whole sweep: (distinct workflows) resolutions, not (cards). */
      const overseerIrCache = new Map<string, WorkflowIr>();
      /*
      FNXC:WorkflowResolutionReadAmplification 2026-11-29-21:10 (RUFU-588): the per-poll companion to the IR
      cache above, seeded with ONE plural read for the cards this poll is about to walk. Per-poll on purpose,
      for the same reason the IR cache is: a longer lifetime would serve a stale lane after a workflow edit.
      */
      const overseerSelectionCache: WorkflowSelectionCache = new Map();
      if (inFlight.length > 0) {
        await prefetchWorkflowSelections(store, inFlight.map((task) => task.id), overseerSelectionCache);
      }
      /*
      FNXC:PlannerOversight 2026-09-18-02:03:
      Hand the observation the SAME liveness predicate the retry handler below already gates on
      (`isTaskLiveForOverseerRetry`, FN-8471), resolved once per sweep. Without it a card whose
      executor session died reports `progressing` ("actively executing") until the FN-7743 proxy
      fires 2h after column entry, so autonomous recovery never engages. A missing runtime/executor
      wiring leaves this `undefined`, which preserves the previous behaviour exactly.
      */
      const executorLiveness = this.runtime.getExecutor?.();
      const probeTaskLive = executorLiveness?.isTaskLiveForOverseerRetry?.bind(executorLiveness);
      for (const task of inFlight) {
        try {
          const workflowEffective = await resolveEffectiveSettings(store, { id: task.id }).catch(() => ({}) as Record<string, unknown>);
          const level = resolveEffectivePlannerOversightLevel(
            task.plannerOversightLevel,
            workflowEffective.plannerOversightLevel as string | undefined,
          );
          if (level === "off") {
            /*
             * FNXC:PlannerOversight 2026-07-17-00:00:
             * FN-8221 requires tasks whose effective oversight resolves to off to discard retained
             * observations plus recovery/advisor runtime. This makes getPlannerOverseerRuntimeSnapshot
             * return null and prevents the TaskCard eye badge on oversight-off in-progress/in-review tasks.
             */
            overseer.clear(task.id);
            this.plannerRecoveryController?.clear(task.id);
            this.sessionAdvisor?.clear(task.id);
            this.sessionAdvisorLogCursor.delete(task.id);
            this.plannerObservationEmitDedup.delete(task.id);
            this.clearPlannerEscalationDedup(task.id);
            this.clearPlannerLiveRetrySkipLogDedup(task.id);
            continue;
          }
          // FN-7743: resolve the executor-stall threshold from the task's
          // effective workflow settings (same `workflowEffective` fetch used
          // for `plannerOversightLevel` above — no extra store round-trip) and
          // pass it into `observeTask` so a genuinely idle non-paused
          // in-progress task reports `signal: "stuck"` instead of always
          // `progressing` (the FN-7732 symptom).
          const executorStuckAfterMs = resolveExecutorStuckAfterMs(workflowEffective.plannerOverseerExecutorStuckAfterMs);
          /* FNXC:WorkflowLifecycleColumns 2026-07-31-00:20: without this the stage is resolved from
             the legacy ids and every card on a renamed board classifies as null — see
             `resolveTaskColumnFlags`. The cache is per-poll so a workflow edit is picked up next tick. */
          const columnFlags = await this.resolveTaskColumnFlags(store, task, overseerIrCache, overseerSelectionCache);
          await overseer.observeTask(task, level, { executorStuckAfterMs, columnFlags, isTaskLive: probeTaskLive });

          // FN-7512: one guarded, autonomous-only bounded recovery tick at the
          // same passive seam FN-7511 uses for observation. Inert for every
          // other effective level ("off"/"observe"/"steer" already `continue`d
          // above). FN-7514: `PlannerRecoveryController.tick` now consults the
          // full human-control guard (user-paused OR autoMerge:false/
          // human-review) BEFORE any action/confirmation classification —
          // never throws.
          if (level === "autonomous" && this.plannerRecoveryController) {
            const decision = await this.plannerRecoveryController.tick(task, { settings: engineSettings });
            // FN-7551: bounded-recovery exhaustion is an escalation-worthy
            // event — emit exactly one `escalate` entry per (taskId, stage)
            // while the stage remains exhausted across subsequent polls.
            if (decision?.exhausted && decision.watchedStage) {
              await this.emitOverseerEscalationDeduped(store, task.id, decision);
            }
          }

          /*
          FNXC:PlannerOversight 2026-07-14-18:11:
          Session-advisor log feed when effective enable resolves true for the task
          (task override → project default → workflow flag → off). Still needs model.
          */
          /* FNXC:WorkflowLifecycleColumns 2026-08-01-19:30 (fleet): the wip lane — the advisor feed exists
             for cards that are executing, and the literal silenced it on every renamed board. */
          if (task.column === ((await resolveTaskLifecycleColumns(store, task.id))?.wip ?? "in-progress")
            && this.sessionAdvisor) {
            const advisorEnabled = resolveTaskSessionAdvisorEnabled(
              task,
              engineSettings,
              workflowEffective.plannerOverseerAdvisorEnabled === true,
            ).enabled;
            if (advisorEnabled) {
              await this.feedSessionAdvisorFromAgentLogs(store, task);
            } else if (this.sessionAdvisor.getTaskAdvisorSnapshot(task.id).active) {
              // Operator turned it off mid-flight — drop runtime so no further model spend.
              this.sessionAdvisor.clear(task.id);
              this.sessionAdvisorLogCursor.delete(task.id);
            }
          }
        } catch {
          // Best-effort per-task — never let one task's failure block the poll.
        }
      }

      // Drop retained observations for tasks that have left the in-flight set
      // (moved to Complete/failed/etc.) so the ring buffers don't leak.
      for (const taskId of overseer.getObservedTaskIds()) {
        if (!inFlightIds.has(taskId)) {
          overseer.clear(taskId);
          this.plannerRecoveryController?.clear(taskId);
          this.sessionAdvisor?.clear(taskId);
          this.sessionAdvisorLogCursor.delete(taskId);
          this.plannerObservationEmitDedup.delete(taskId);
          this.clearPlannerEscalationDedup(taskId);
          this.clearPlannerLiveRetrySkipLogDedup(taskId);
        }
      }
    } catch {
      // Best-effort poll — degrade silently, never throw out of the interval.
    }
  }

  private stopPlannerOverseerPoll(): void {
    if (this.plannerOverseerPollTimer) {
      clearInterval(this.plannerOverseerPollTimer);
      this.plannerOverseerPollTimer = null;
    }
    this.sessionAdvisor?.clearAll();
    this.sessionAdvisorLogCursor.clear();
  }

  /**
   * FNXC:PlannerOversight 2026-07-13-23:05:
   * Construct the session-advisor service with model gate + LLM complete path
   * via createResolvedAgentSession (mock-safe under testMode).
   */
  private buildSessionAdvisorService(store: TaskStore): OverseerAdvisorService {
    /*
    FNXC:PlannerOversight 2026-07-14-00:10:
    Greptile P1: pass live engine settings into the advisor so
    evaluateOverseerHumanControl honors autoMerge:false / human-review
    (undefined settings previously defaulted autoMerge:true).
    */
    /*
    FNXC:PlannerOversight 2026-07-14-14:00:
    Shared per-task workflow settings loader for session-advisor resolve*
    callbacks (avoids three independent resolveEffectiveSettings shapes with
    diverging fallbacks). Still one store round-trip per callback invocation.
    */
    const loadWorkflowForTask = async (task: Task): Promise<Record<string, unknown>> =>
      resolveEffectiveSettings(store, { id: task.id }).catch(() => ({}) as Record<string, unknown>);

    const resolveAdvisorCwd = (task: Task | undefined): string => {
      if (task && typeof task.worktree === "string" && task.worktree.length > 0) return task.worktree;
      return this.config?.workingDirectory ?? process.cwd();
    };

    const service = new OverseerAdvisorService({
      store: store as ConstructorParameters<typeof OverseerAdvisorService>[0]["store"],
      /*
      FNXC:PlannerOversight 2026-07-14-18:11:
      Session LLM advisor enable: task.sessionAdvisorEnabled → project
      sessionAdvisorEnabledByDefault → workflow plannerOverseerAdvisorEnabled → false.
      Model still requires provider + model id from workflow settings.
      */
      resolveEnabled: async (task) => {
        const workflowEffective = await loadWorkflowForTask(task);
        const projectSettings = await store.getSettings().catch(() => undefined);
        return resolveTaskSessionAdvisorEnabled(
          task,
          projectSettings,
          workflowEffective.plannerOverseerAdvisorEnabled === true,
        ).enabled;
      },
      resolveLevel: async (task) => {
        const workflowEffective = await loadWorkflowForTask(task);
        return resolveEffectivePlannerOversightLevel(
          task.plannerOversightLevel,
          workflowEffective.plannerOversightLevel as string | undefined,
        );
      },
      resolveModel: async (task) => {
        const workflowEffective = await loadWorkflowForTask(task);
        const projectSettings = await store.getSettings().catch(() => undefined);
        const enabled = resolveTaskSessionAdvisorEnabled(
          task,
          projectSettings,
          workflowEffective.plannerOverseerAdvisorEnabled === true,
        ).enabled;
        if (!enabled) return null;
        const provider = String(workflowEffective.plannerOverseerAdvisorProvider ?? "").trim();
        const modelId = String(workflowEffective.plannerOverseerAdvisorModelId ?? "").trim();
        if (!provider || !modelId) return null;
        return { provider, modelId };
      },
      resolveCwd: (task) => resolveAdvisorCwd(task),
      agentFactory: async ({ taskId, model, systemPrompt, onAdvice }) => {
        const task = await store.getTask(taskId).catch(() => undefined);
        const cwd = resolveAdvisorCwd(task);
        return createParsingOverseerAgent({
          systemPrompt,
          onAdvice,
          complete: async (sys, user) => {
            try {
              const settings = await store.getSettings().catch(() => undefined);
              /*
              FNXC:PlannerOversight 2026-07-14-00:10 / 2026-07-14-14:00:
              CodeRabbit critical: do not use sessionPurpose "executor" (coding
              tool surface). Use "reviewer" + tools:"readonly" so the advisor is
              investigative-only; systemPrompt is the advisor contract; user
              batch is the session-update delta only.
              */
              /*
              FNXC:GrokCliRouting 2026-07-15-09:58:
              Session-advisor createResolvedAgentSession must forward the engine PluginRunner so grok-cli advisor models use the same no-visible-key CLI runtime path as chat/executor/merge.
              */
              const { session } = await createResolvedAgentSession({
                sessionPurpose: "reviewer",
                cwd: String(cwd),
                systemPrompt: sys,
                tools: "readonly",
                defaultProvider: model.provider,
                defaultModelId: model.modelId,
                settings,
                pluginRunner: this.getPluginRunner(),
              });
              try {
                await session.prompt(user);
                // FNXC:PlannerOversight 2026-07-14-14:00: runtime-agnostic assistant text extraction.
                return extractAdvisorAssistantText(session);
              } finally {
                try {
                  (session as { dispose?: () => void }).dispose?.();
                } catch {
                  /* ignore */
                }
              }
            } catch (err) {
              runtimeLog.warn(
                `session advisor complete failed for ${taskId}: ${err instanceof Error ? err.message : String(err)}`,
              );
              return '{"silence":true}';
            }
          },
        });
      },
    });

    // Best-effort initial settings; poll refreshes each cycle.
    void store.getSettings().then((s) => service.setSettings(s)).catch(() => undefined);
    return service;
  }

  /**
   * FNXC:PlannerOversight 2026-07-13-23:05:
   * Poll-backed log cursor: push only new agent-log rows into the session advisor.
   *
   * FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
   * This is a durable position over the log, so the heartbeat must be excluded from BOTH halves of the pair —
   * the count that advances the cursor and the page that is fed — or the cursor advances past rows the advisor
   * was never shown and silently skips the executor rows that sat behind them. Measured shape: 34,200
   * heartbeat rows in a 12 h window against 626 executor rows, so the `limit: need` page below could be filled
   * entirely by polls while the advisor sat watching what it believed was current activity.
   *
   * The exclusion may not be retrofitted by widening the page. `cursor` is a count of rows in ONE row set; the
   * only safe change is to name that set — `excludeLane` on the count and on the read, one vocabulary — so
   * cursor arithmetic and page slicing stay over the same rows. A cursor's durable position is only ever
   * re-seeded or excluded, never widened, exactly because a widened cursor silently skips the rows that sat
   * behind the ones it started counting.
   */
  private async feedSessionAdvisorFromAgentLogs(store: TaskStore, task: Task): Promise<void> {
    if (!this.sessionAdvisor) return;
    if (typeof store.getAgentLogs !== "function") return;
    try {
      await this.sessionAdvisor.ensureTask(task);
      // FNXC:PlannerOversight 2026-07-13-23:20:
      // getAgentLogs returns chronological entries (oldest→newest within the
      // trailing window). Cursor tracks durable log count so we only feed
      // new rows and never reverse/replay a sliding window incorrectly.
      const total =
        typeof store.getAgentLogCount === "function"
          ? await store.getAgentLogCount(task.id, { excludeLane: "heartbeat" }).catch(() => 0)
          : 0;
      if (!Number.isFinite(total) || total <= 0) return;

      const cursor = this.sessionAdvisorLogCursor.get(task.id);
      if (cursor === undefined) {
        // First observation: seed without replaying history (OMP seedTo parity).
        this.sessionAdvisorLogCursor.set(task.id, total);
        return;
      }
      if (total <= cursor) return;

      const need = Math.min(80, total - cursor);
      const logs = await store.getAgentLogs(task.id, { limit: need, excludeLane: "heartbeat" }).catch(() => [] as Array<{ type?: string; text?: string; detail?: string; agent?: string }>);
      if (!Array.isArray(logs) || logs.length === 0) {
        this.sessionAdvisorLogCursor.set(task.id, total);
        return;
      }
      this.sessionAdvisorLogCursor.set(task.id, total);
      await this.sessionAdvisor.onExecutorLogDelta(task.id, logs, task);
    } catch {
      /* best-effort */
    }
  }

  private scheduleMergeActiveReconciliation(intervalMs: number): void {
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      return;
    }
    this.mergeActiveReconcileTimer = setInterval(() => {
      const cleared = this.reconcileStaleMergeActive();
      if (cleared > 0) {
        runtimeLog.warn(`Reconciled ${cleared} stale mergeActive entr${cleared === 1 ? "y" : "ies"}`);
      }
    }, intervalMs);
  }

  /*
  FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
  The drain now runs as a guarded pass, and its deadline is DETERMINISTIC recovery: at 25 minutes the
  claim machinery revokes this drain's write authority and the lane's own abort lever is pulled, which
  makes `raceMergeWithAbort` reject so the drain unwinds through its own `finally` and releases the guard.
  The 30-minute watchdog sentence below is unchanged and stays reachable as the fuse for a drain wedged on
  an await the abort cannot reach — it is no longer the only way out.

  FNXC:PumpWatchdog 2026-08-01-02:00: one hung pass leaves the guard closed forever and every later
  tick/wake drops SILENTLY (the triage-poll death, 00769fad7c/e51ebff381). A legitimate merge runs many
  minutes (rebase, verification, land), so the threshold is 30min — past it the merge is wedged (stale-merge
  sweeps own the TASK, this owns the PUMP flag).

  FNXC:PumpGuardOwnership 2026-12-15-10:44 (RUFU-1481):
  The deadline is ACTIVITY-AWARE: `deadlineProgressAware: true` measures it as progress staleness, fed
  by the merge pass's own observable seams (agent tool calls via `onAgentTool`, durable log/timing lines
  via `onProgress`, and the queue-item boundary). An actively progressing pass is deferred with one
  operator-visible line; the abort fires only for a pass silent for the full window, with today's exact
  disposition vocabulary. The 25-min staleness bound still fires before the 30-min fuse.
  */
  private async drainMergeQueue(): Promise<void> {
    await runGuardedPass<void>({
      guard: this.mergeDrainGuard,
      ownerLabel: "merge-drain",
      deadlineMs: ProjectEngine.MERGE_DRAIN_PASS_DEADLINE_MS,
      deadlineProgressAware: true,
      watchdogMs: ProjectEngine.MERGE_DRAIN_WATCHDOG_MS,
      onFuse: ({ stuckMs }) => runtimeLog.warn(`merge-queue watchdog: previous drain still marked in-flight after ${Math.round(stuckMs / 1000)}s — forcing the guard open so merging resumes`),
      /*
      The merge lane's deterministic release, reused exactly as it already behaves: abort + dispose +
      clear identity, which is the shape self-healing's reclaim path documents at `abortActiveMerge`.
      No new abort mechanism is introduced here, and no guard state is touched — releasing the guard is
      this drain's own exit, and only this drain.
      */
      onDeadline: () => {
        const wedgedTaskId = this.activeMergeTaskId;
        if (!wedgedTaskId) return;
        runtimeLog.warn(
          `merge-queue pass deadline: aborting the in-flight merge of ${wedgedTaskId} so the drain can settle and the next pass can own the lane`,
        );
        this.abortActiveMerge(wedgedTaskId, "merge-drain-pass-deadline");
      },
      warn: (message) => runtimeLog.warn(message),
      body: (handle) => this.runMergeDrainPass(handle),
    });
  }

  /** One merge-queue drain. `handle` carries this drain's write authority and cancellation signal. */
  private async runMergeDrainPass(handle: GuardHandle): Promise<void> {
    try {
      this.reconcileStaleMergeActive();
      const store = this.runtime.getTaskStore();
      /*
      FNXC:AutoMergeLifecycle 2026-07-10 (fork review, TrinaryCompute/postgres-v057):
      Root the merge git operations at the STORE's project root, not the engine
      config's workingDirectory. In the in-process dashboard the config value
      resolved to process.cwd() (the dashboard dir), so
      `git rev-parse --verify refs/heads/fusion/<task>` ran in the wrong repo and
      every merge aborted with `branch "fusion/<task>" is missing — work appears
      lost`. The store is project-rooted (see startup-factory Step 7); the
      config fallback keeps engine test fakes (no getRootDir) green and is a
      no-op in deployments where the two already agree.
      */
      const cwd = store.getRootDir?.() ?? this.config.workingDirectory;

      while (this.mergeQueue.length > 0 && !this.shuttingDown) {
        /*
        FNXC:PumpGuardOwnership 2026-12-15-10:44 (RUFU-1481):
        The queue-item boundary is also a PROGRESS mark: a drain that dequeues and starts working has
        demonstrated liveness, so the activity-aware deadline measures staleness from here too. Marked
        BEFORE the cancellation checkpoint so a boundary that is also the last activity still counts.

        FNXC:PumpGuardOwnership 2026-12-02-07:20 (RUFU-593):
        The queue-item boundary is where a cancelled drain EXITS, never where it enters another land. A
        drain whose deadline revoked its authority has already aborted the merge it was holding; starting
        the next task's merge from it would put two drains' work on the board at once, which is the failure
        Design lock A exists to prevent. This is also the checkpoint that makes the deadline honest on a
        drain parked between two merges rather than inside one.
        */
        this.mergeDrainGuard.markProgress(handle, "dequeue");
        if (handle.isCancelled()) {
          runtimeLog.warn("merge drain stopping at a queue-item boundary: its pass deadline revoked this drain's authority");
          break;
        }
        const shadowCandidateTaskId = await this.getShadowMergeRequestCandidateId();
        const taskId = await this.pickNextMergeTaskId(store);
        if (!taskId) break;
        const shadowSettings = await store.getSettings();
        if (shadowSettings.mergeRequestContractShadowEnabled === true) {
          this.emitMergeRequestShadowDequeueParity(taskId, shadowCandidateTaskId);
          const mergeRequest = await store.getMergeRequestRecordAsync(taskId);
          if (mergeRequest?.state === "manual-required" || mergeRequest?.state === "cancelled" || mergeRequest?.state === "succeeded" || mergeRequest?.state === "exhausted") {
            continue;
          }
          if (mergeRequest && (mergeRequest.state === "queued" || mergeRequest.state === "retrying")) {
            if (mergeRequest.state === "retrying") {
              await store.transitionMergeRequestState(taskId, "queued", { attemptCount: mergeRequest.attemptCount, lastError: mergeRequest.lastError });
            }
            await store.transitionMergeRequestState(taskId, "running", { attemptCount: mergeRequest.attemptCount, lastError: mergeRequest.lastError });
          }
          if (mergeRequest?.state === "running") {
            const ageMs = Date.now() - Date.parse(mergeRequest.updatedAt);
            if ((mergeRequest.attemptCount ?? 0) >= ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES && ageMs >= ProjectEngine.MERGE_REQUEST_RETRY_EXHAUSTED_AGE_MS) {
              await store.transitionMergeRequestState(taskId, "exhausted", {
                attemptCount: mergeRequest.attemptCount,
                lastError: mergeRequest.lastError ?? "merge-request-running-age-cap-exhausted",
              });
              await store.logEntry(taskId, "Merge-request retry cap reached in running state; marked merge request exhausted without executor rebound");
              continue;
            }
          }
        }
        // pickNextMergeTaskId awaits store.getTask; re-check shutdown so we
        // don't start a merge whose queue entry was cleared by stop().
        if (this.shuttingDown) break;
        const hasManualResolver = this.hasMergeResolvers(taskId);
        const graphOwnedPostMergeTraversal = this.manualMergeResolvers.get(taskId)
          ?.some((resolver) => resolver.graphOwnedPostMergeTraversal === true) === true;
        /*
        FNXC:MergeQueue 2026-08-28-09:29:
        Waiting-caller dispatches deliberately skip the merge-confirmed fast path in the automatic
        lane below. FN-219 traced a duplicate full merge to that gap after a landing completed but
        its finalization did not. Keep this lane structure intact: runAiMerge's proof-gated
        already-landed check is the load-bearing protection shared by onMerge, interpreter merge,
        direct CLI callers, and automatic retries.
        */
        try {
          // Manual merges (onMerge) skip auto-merge eligibility checks
          if (!hasManualResolver) {
            // Re-check autoMerge and pause before each merge
            const settings = await store.getSettings();
            const maxAutoMergeRetries = resolveMaxAutoMergeRetries(settings);
            if (settings.globalPause || settings.enginePaused) {
              runtimeLog.log(
                `Auto-merge skipping ${taskId} — ${settings.globalPause ? "global pause" : "engine paused"} active`,
              );
              continue;
            }
            const task = await store.getTask(taskId);
            if (!task || task.column !== ((await resolveTaskLifecycleColumns(store, taskId))?.review ?? "in-review")) {
              continue;
            }
            if (!(await this.allowInReviewMergeProcessing(task, settings, store))) {
              runtimeLog.log(`Auto-merge skipping ${taskId} — autoMerge disabled`);
              continue;
            }
            if (task.paused && !task.mergeDetails?.mergeConfirmed) {
              runtimeLog.log(`Auto-merge skipping ${taskId} — task is paused`);
              continue;
            }

            // Intentional cast to access Task properties needed by merge validation

            /*
            FNXC:WorkflowLifecycleColumns 2026-07-30-21:40:
            The merge worker's own review-lane answer, resolved from this task's workflow. Same
            undefined-vs-false distinction as the sweep above: an unresolvable board passes
            `undefined` so the predicate keeps its documented literal default rather than being told
            "not in review", which would disable auto-heal outright.
            */
            const mergeLoopReviewLane = (await resolveTaskLifecycleColumns(store, taskId).catch(() => undefined))?.review;
            const pullRequestMerge = (this.options.getMergeStrategy?.(settings) ?? "direct") === "pull-request";
            const mergeBlocker = await this.resolveMergeGateBlocker(store, task, settings);
            if (!this.canMergeTask(
              task as any,
              maxAutoMergeRetries,
              mergeLoopReviewLane === undefined ? undefined : new Set([mergeLoopReviewLane]),
              pullRequestMerge,
              mergeBlocker,
              /*
              FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
              RETAINED single-row verification read: this task was hydrated by the per-task
              `store.getTask(taskId)` fetch above, so its log is the card's own full log — the same
              evidence the predicate's removed log clause scanned. One row, never a board read.
              */
              this.verificationFailureKindOfLog(task.log),
            )) {
              /*
              FNXC:MergeWindowPhase 2026-12-09-10:25 (RUFU-1392):
              The retry-cap/cooldown poll arm. A card at the retry cap whose cooldown has NOT
              elapsed is refused here every pass, and that refusal is exactly the `merge-cooldown-
              hold` phase — so the card face learns it from the arm that observes it. The cap is
              recorded by many failure arms (each writes `mergeRetries: <cap>` with its own error
              text), so no single first-recording write exists to author beside; this read-guarded
              poll arm is the sanctioned fallback. The authoring module owns the read guard: a live
              episode with a future `untilAt` is skipped ENTIRELY, because every accepted write
              bumps `updatedAt` — the clock `isRetryCooldownElapsed` measures from — and a refresh
              would restart the cooldown it describes. `untilAt` is the cooldown's own end: the
              row clock at authoring time plus `AUTO_MERGE_COOLDOWN_MS` (the constant is read, not
              restated). Best-effort: the authoring module never throws, so a store hiccup here
              cannot change the merge decision this branch is about to make.
              */
              if (
                (task.mergeRetries ?? 0) >= maxAutoMergeRetries
                && !this.isRetryCooldownElapsed(task)
              ) {
                const cooldownStartMs = task.updatedAt ? Date.parse(task.updatedAt) : Number.NaN;
                if (Number.isFinite(cooldownStartMs)) {
                  await authorMergeWindowPhase(store, task, {
                    code: "merge-cooldown-hold",
                    provenance: "retry-cooldown",
                    untilAt: new Date(cooldownStartMs + ProjectEngine.AUTO_MERGE_COOLDOWN_MS).toISOString(),
                  });
                }
              }
              // A queued retry can be rejected after an engine restart or a racing
              // task update. Reinstall the single-flight wake instead of dropping it.
              if (pullRequestMerge) {
                const notBefore = getPrMergeRetryNotBefore(task);
                if (notBefore !== null && notBefore > Date.now()) {
                  this.schedulePrMergeRetry(taskId, notBefore);
                }
              }
              continue;
            }

            /*
            FNXC:MergeAuthority 2026-08-23-20:05 (review finding #2 — TOCTOU AT DISPATCH):
            Graph POSITION is re-proved here, not only at enqueue. The queue is single-flight and can
            be minutes deep, so a card admitted while parked at `merge-gate` can be bounced back to a
            revision node before its turn arrives — same column, same null status, so the
            `canMergeTask` re-check above cannot see the difference. That is FN-9193's shape: an
            authorized merge that stops being authorized while it waits.

            Deliberately NARROWER than the sweep's admission: position is the only question the merge
            door itself cannot answer. The door re-reads the task and re-checks gates, blockers, and
            lane identity authoritatively (returning the FN-9191 typed deferral for an unrun gate), so
            re-imposing those here would only duplicate it — and would wrongly refuse the interrupted
            and merge-confirmed recoveries that legitimately have no continuation at all.
            */
            if (!task.mergeDetails?.mergeConfirmed && !(await this.isDispatchStillGraphAuthorized(task as Task))) {
              runtimeLog.log(`Auto-merge dispatch skipped for ${taskId}: graph moved the card out of its merge region while it was queued`);
              this.clearMergeActive(taskId);
              continue;
            }

            // Fast path: merge already confirmed (e.g. task was moved back to
            // in-review by auto-recovery after a successful merge) — just
            // complete the task without re-running the merge process.
            if (task.mergeDetails?.mergeConfirmed) {
              /*
              FNXC:Workspace 2026-06-22-05:10 (Phase C review B2 — fast-path must skip workspace tasks):
              The FN-5627 reachability gate below runs `git cat-file -e <commitSha>` in cwd = the
              project/workspace ROOT. For a WORKSPACE task, `finalizeWorkspaceTask` records
              `mergeDetails.commitSha` = the FIRST sorted sub-repo's squash sha, which lives in
              `join(workspaceRoot, <repo>)`, NOT in the workspace root (which is not even a git repo).
              So `cat-file -e` against the root cwd ALWAYS reports commit-missing → the gate would
              clear `mergeConfirmed` and demote/park a FULLY-MERGED workspace task. Workspace tasks
              are merge-verified by each sub-repo's persisted `landedSha`, not a single root-cwd
              commitSha, so the root-cwd reachability gate does not apply to them. SKIP the gate for
              workspace tasks and take the fast-path. (Per-sub-repo cwd reachability verification is a
              larger change deferred past Phase C; skipping here is the correct minimal fix.)
              */
              // FN-5627: Reachability defense-in-depth. The merger has a TOCTOU
              // window where `mergeConfirmed: true` can be persisted to the task
              // row before `git update-ref refs/heads/<integration>` actually
              // advances the integration branch. If ref-advance then fails for any
              // reason (lock contention, hook rejection, misclassified errors via
              // merger-ref-update-advance.ts string heuristic), the task row is
              // poisoned. Without this gate, the next auto-merge tick would
              // silently promote the poisoned row to `done` — exactly the
              // false-positive completion class that lost FN-5612/5613/5614/5616/
              // 5623/5625 work on 2026-05-27/28.
              const branchGroupForFastPathCandidate = isSharedBranchGroupMemberIntegration(task)
                ? (store as any).getBranchGroup?.(task.branchContext?.groupId)
                : null;
              /*
              FNXC:AutoMergeHold 2026-07-09-16:58:
              FN-7750: merge-confirmed fast-path rerouting to a branch-group integration branch is safe only for a live/open group. A missing or terminal group must leave the row on its stored standalone target instead of reviving a stale group route that could bypass the manual merge hold.
              */
              const fastPathDefaultBranch = await resolveIntegrationBranch(this.config.workingDirectory, settings);
              const branchGroupForFastPath = isLiveSharedBranchGroupMemberIntegration(task, branchGroupForFastPathCandidate, fastPathDefaultBranch)
                ? branchGroupForFastPathCandidate
                : null;
              const routedFastPathTarget = branchGroupForFastPath?.branchName?.trim();
              const integrationBranchForGate =
                routedFastPathTarget || task.mergeDetails.mergeTargetBranch || task.baseBranch || "main";
              const expectedFastPathTargetSource = routedFastPathTarget
                ? "branch-group-integration"
                : task.mergeDetails.mergeTargetSource;
              if (routedFastPathTarget && task.mergeDetails.mergeTargetBranch && task.mergeDetails.mergeTargetBranch !== routedFastPathTarget) {
                runtimeLog.warn(
                  `Auto-merge: ${taskId} merge-confirmed fast-path rerouting shared-group member from ${task.mergeDetails.mergeTargetBranch} to ${routedFastPathTarget}`,
                );
              }
              if (!isWorkspaceTask(task)) {
              const reachability = await verifyMergeConfirmedReachability({
                commitSha: task.mergeDetails.commitSha,
                integrationBranch: integrationBranchForGate,
                cwd,
              });
              if (!reachability.reachable) {
                /*
                 * FNXC:AutoMergeRetries 2026-06-17-04:20:
                 * Fast-path recovery must consume the resolved project retry cap, not a class constant, because poisoned merge-confirmed rows otherwise park or retry at the old fixed value after operators tune maxAutoMergeRetries.
                 */
                const sha = task.mergeDetails.commitSha || "";
                const shortSha = sha ? sha.slice(0, 8) : "<no-sha>";
                const currentRetries = task.mergeRetries ?? 0;
                const budgetExhausted = currentRetries >= maxAutoMergeRetries;

                // Clear poisoned mergeDetails fields. These persisted before
                // the integration ref-advance actually succeeded (pre-FN-5627
                // optimistic-write TOCTOU). Drop the lies but keep diagnostic
                // context (mergeTargetBranch, attemptsMade, etc.).
                const cleanedMergeDetails = {
                  ...task.mergeDetails,
                  mergeConfirmed: false,
                  commitSha: undefined,
                  mergedAt: undefined,
                  landedFiles: undefined,
                  filesChanged: undefined,
                  insertions: undefined,
                  deletions: undefined,
                  noOpVerifiedShortCircuit: undefined,
                  landedFilesAttributionRestricted: undefined,
                };

                if (budgetExhausted) {
                  /*
                  FNXC:RecoveryEscalation 2026-10-06-15:13:
                  A rejected merge-confirmed proof is recoverable work, not a human-only terminal
                  park. Exhaustion clears only the poisoned proof and resets this fast-path budget
                  before the normal merger owns a fresh, fenced attempt; no diagnostic text or git
                  evidence is persisted in audit metadata.
                  */
                  runtimeLog.warn(
                    `Auto-merge: ${taskId} fast-path budget exhausted; escalating to a fresh merge attempt (${reachability.reason})`,
                  );
                  await store.logEntry(
                    taskId,
                    "Auto-recovered: fast-path retry budget exhausted — cleared stale merge proof and reseeded a fresh merge attempt.",
                  );
                  await store.updateTask(taskId, {
                    mergeDetails: cleanedMergeDetails,
                    mergeRetries: 0,
                    status: null,
                    error: null,
                  });
                  await emitBoundedRunAudit(store, {
                    taskId,
                    agentId: "merger",
                    runId: generateSyntheticRunId("merger-fast-path-escalated", taskId),
                    domain: "database",
                    mutationType: "merger:fast-path-recovery-escalated",
                    target: taskId,
                    metadata: {
                      taskId,
                      reason: reachability.reason,
                      priorRetryCount: currentRetries,
                      outcome: "fresh-merge-reseeded",
                    },
                  }, { log: runtimeLog });
                  this.internalEnqueueMerge(taskId);
                  continue;
                }

                // FN-5627 auto-recovery: clear the poisoned mergeDetails,
                // increment the merge retry counter, and re-enqueue. The next
                // dequeue runs a fresh `runAiMerge` against the task branch —
                // because the merger's TOCTOU is now fixed, the redo either
                // lands cleanly or fails with a real merger error that surfaces
                // through normal lifecycle. We don't need an executor to be
                // re-engaged for this kind of recovery; the branch already
                // has the work, it just needs to be re-applied to the
                // integration tip.
                const nextRetries = currentRetries + 1;
                runtimeLog.warn(
                  `Auto-merge: ${taskId} fast-path REFUSED — auto-recovering (attempt ${nextRetries}/${maxAutoMergeRetries}): ${reachability.reason}: ${reachability.diagnostic}`,
                );
                // Prefix MUST be "Auto-recovered:" so NotificationService's
                // maybeSuppressTransientFailedNotification cancels the pending
                // ntfy fired off the underlying task:failed event.
                await store.logEntry(
                  taskId,
                  `Auto-recovered: fast-path refused — cleared poisoned mergeDetails (commit ${shortSha} not reachable from ${integrationBranchForGate}, ${reachability.reason}). Re-enqueueing for fresh merge attempt ${nextRetries}/${maxAutoMergeRetries} [FN-5627].`,
                );
                await store.updateTask(taskId, {
                  mergeDetails: cleanedMergeDetails,
                  mergeRetries: nextRetries,
                  status: null,
                  error: null,
                });
                try {
                  const auditor = createRunAuditor(store, {
                    runId: generateSyntheticRunId("merger-fast-path-auto-recovered", taskId),
                    agentId: "merger",
                    taskId,
                    phase: "auto-merge-fast-path-gate",
                  });
                  await auditor.database({
                    type: "merger:fast-path-auto-recovered",
                    target: taskId,
                    metadata: {
                      taskId,
                      commitSha: sha,
                      integrationBranch: integrationBranchForGate,
                      reason: reachability.reason,
                      diagnostic: reachability.diagnostic,
                      mergeRetries: nextRetries,
                      maxRetries: maxAutoMergeRetries,
                    },
                  });
                } catch (auditErr) {
                  runtimeLog.warn(
                    `Auto-merge: ${taskId} fast-path audit emit failed: ${
                      auditErr instanceof Error ? auditErr.message : String(auditErr)
                    }`,
                  );
                }
                // Re-enqueue this task for the next cycle. We continue past
                // the current iteration because `task` is a stale snapshot;
                // the re-enqueued tick reads fresh state with mergeConfirmed=false
                // and falls through to the normal `runAiMerge` path.
                this.internalEnqueueMerge(taskId);
                continue;
              }
              } // end !isWorkspaceTask reachability gate (B2): workspace tasks skip the root-cwd commitSha check
              /*
              FNXC:ConfirmedMergeFinalization 2026-08-23-07:32:
              FN-180 makes durable merge proof terminal: stale execution steps and
              review results are reconciled rather than allowed to park landed work.
              Only independent status blockers defer this fast path.
              */
              const blockerReason = getPostMergeFinalizeBlocker({
                status: clearMergeConfirmedTransientStatus(task.status),
                error: undefined,
              });
              if (blockerReason) {
                await store.logEntry(taskId, `Merge-confirmed finalization deferred — ${blockerReason}.`);
                runtimeLog.warn(`Auto-merge: ${taskId} merge-confirmed finalization deferred — ${blockerReason}`);
                continue;
              }
              const checklist = planConfirmedMergeChecklistReconciliation(task as Task);
              if (checklist.skippedStepIndexes.length > 0 || checklist.reconciledWorkflowStepIds.length > 0) {
                // FNXC:ConfirmedMergeFinalization 2026-09-01-05:49: same absent-`steps` tolerance as the
                // reconciliation planner above — a landed merge must not be abandoned by a TypeError.
                const steps = (task.steps ?? []).map((step, index) => checklist.skippedStepIndexes.includes(index)
                  ? { ...step, status: "skipped" as const }
                  : step);
                const workflowStepResults = (task.workflowStepResults ?? []).map((result) =>
                  checklist.reconciledWorkflowStepIds.includes(result.workflowStepId)
                    ? { ...result, status: "skipped" as const }
                    : result);
                await store.updateTask(taskId, { steps, workflowStepResults });
                task.steps = steps;
                task.workflowStepResults = workflowStepResults;
              }

              if (routedFastPathTarget && (
                task.mergeDetails.mergeTargetBranch !== routedFastPathTarget ||
                task.mergeDetails.mergeTargetSource !== "branch-group-integration"
              )) {
                await store.updateTask(taskId, {
                  mergeDetails: {
                    ...task.mergeDetails,
                    mergeTargetBranch: routedFastPathTarget,
                    mergeTargetSource: expectedFastPathTargetSource,
                  },
                });
                task.mergeDetails = {
                  ...task.mergeDetails,
                  mergeTargetBranch: routedFastPathTarget,
                  mergeTargetSource: expectedFastPathTargetSource,
                } as typeof task.mergeDetails;
              }
              if (routedFastPathTarget && branchGroupForFastPath?.id) {
                try {
                  await Promise.resolve((store as any).recordBranchGroupMemberLanded?.(branchGroupForFastPath.id, {
                    taskId,
                    branchName: routedFastPathTarget,
                    worktreePath: task.worktree ?? null,
                    status: "open",
                  }));
                } catch (landingErr) {
                  runtimeLog.warn(
                    `Auto-merge: ${taskId} failed to record shared-group member landing: ${
                      landingErr instanceof Error ? landingErr.message : String(landingErr)
                    }`,
                  );
                }
              }

              /*
              FNXC:FinalizationRefusalBounded 2026-10-07-09:10 (RUFU-431):
              This pair of `store.logEntry` calls ran once per auto-merge pass. The per-task activity log
              retains only its most recent 1,000 entries, so restating a known state scrolled real
              delivery history off the row AND disarmed RUFU-452's verdict-less-gate re-run budget, which
              counts its strikes as markers in that same log (measured: SANE-507 held 0 markers against
              ~30 real re-runs). The durable log is now written on the transition only; the repeated pass
              still leaves a `debug()` line for `FUSION_DEBUG`.

              FNXC:DiagnosticLogDedupe 2026-10-11-22:51 (RUFU-643):
              That bound was necessary but not sufficient, because `noteFinalizationPass` remembers sightings
              in a process map. Measured on the live board 2026-10-11, these two writes still carried 14,059
              and 9,942 rows: every supervised-dashboard restart (every ~14-27 min while RUFU-642 is open)
              emptied the map, so the first auto-merge pass after each restart re-announced every stuck card.
              The durable append now rides `logDiagnosticOnce`, keyed on the same transition the in-process
              gate uses, so the bound holds across restarts and across processes. The gate itself stays: it is
              what keeps a hot sweep from issuing a database transaction per pass.
              */
              if (noteFinalizationPass(
                runtimeLog,
                taskId,
                "fast-path-attempt",
                "attempted",
                `Auto-merge: ${taskId} already has mergeConfirmed — refreshing row and finalizing to done`,
              )) {
                await logDiagnosticOnce(store, taskId, {
                  action: "Merge already confirmed; refreshing row and completing task (recovered from post-merge state inconsistency)",
                  dedupeKey: "merge-finalize:fast-path-attempt:attempted",
                });
              }
              const auditor = createRunAuditor(store, {
                runId: generateSyntheticRunId("merger-fast-path-finalize", taskId),
                agentId: "merger",
                taskId,
                phase: "auto-merge-fast-path-finalize",
              });
              /*
              FNXC:AutoMergeFinalization 2026-06-23-03:29:
              The merge-confirmed fast path must pass its in-memory merge proof into the shared finalizer because test stores can return stale rows without commit evidence. Reusing the proven task/result keeps landed rows from being parked as missing merge confirmation.
              */
              const finalization = await finalizeProvenAutoMergeTask({
                store,
                taskId,
                result: {
                  task,
                  ok: true,
                  merged: true,
                  commitSha: task.mergeDetails?.commitSha,
                  noOp: task.mergeDetails?.noOpMerge === true,
                  reason: task.mergeDetails?.noOpReason,
                  mergeConfirmed: task.mergeDetails?.mergeConfirmed === true,
                } as MergeResult,
                rootDir: cwd,
                audit: auditor,
                auditAgentId: "merger",
                auditPhase: "auto-merge-fast-path-finalize",
                source: "merge-confirmed-fast-path",
                // RUFU-370: this is the fast path that produced the production deferral loop; hand the
                // unreachable gate to the operator instead of re-warning on every pass.
                messageStore: this.getMessageStore(),
                log: (message) => runtimeLog.warn(message),
              });
              if (finalization.outcome === "blocked") {
                const blockedSignature = finalization.reason ?? "unknown";
                if (noteFinalizationPass(
                  runtimeLog,
                  taskId,
                  "fast-path-outcome",
                  blockedSignature,
                  `Auto-merge: ${taskId} merge-confirmed finalize blocked — ${finalization.reason ?? "unknown"}`,
                  "warn",
                )) {
                  await logDiagnosticOnce(store, taskId, {
                    action: finalization.resumedPostMergeEvidence
                      ? `Merge confirmed; resumed graph-owned post-merge verification — ${finalization.reason}.`
                      : finalization.deferredPostMergeEvidence
                        ? `Merge confirmed; awaiting graph-owned post-merge verification — ${finalization.reason}.`
                        : `Merge confirmed finalization blocked — ${finalization.reason ?? "unknown"}.`,
                    dedupeKey: `merge-finalize:fast-path-outcome:${diagnosticSignature(blockedSignature)}`,
                  });
                }
                continue;
              }
              const mergedTask = finalization.task ?? (await store.getTask(taskId).catch(() => null)) ?? task;
              store.emit("task:merged", {
                task: mergedTask,
                branch: mergedTask.branch ?? task.branch ?? "",
                merged: true,
                worktreeRemoved: false,
                branchDeleted: false,
                mergeConfirmed: true,
                mergedAt: mergedTask.mergeDetails?.mergedAt,
                mergeTargetBranch: mergedTask.mergeDetails?.mergeTargetBranch,
                mergeTargetSource: mergedTask.mergeDetails?.mergeTargetSource,
              } as MergeResult);
              continue;
            }

            // Auto-heal verification buffer failures by resetting retry counter

            /*
            FNXC:TaskLogProjections 2026-12-16-20:30 (RUFU-635):
            RETAINED single-row verification read: the drain's hydrated task carries its own full log.
            The review-lane answer stays the unconverted literal default (this site has always resolved
            no lane); the verification evidence now arrives as the projected kind computed from that log
            through the retained helper — the same truth table the predicate's removed log clause had.
            */
            if (this.hasAutoHealableVerificationBufferFailure(task as any, maxAutoMergeRetries, undefined, this.verificationFailureKindOfLog(task.log))) {
              await store.logEntry(
                taskId,
                "Auto-healing stale deterministic verification buffer failure; retrying merge verification",
              );
              await store.updateTask(taskId, { mergeRetries: 0, error: null, status: null });
            } else if (
              (task.mergeRetries ?? 0) >= maxAutoMergeRetries &&

              this.isRetryCooldownElapsed(task as any)
            ) {
              await store.logEntry(
                taskId,
                `Auto-merge retry cooldown elapsed (${Math.round(ProjectEngine.AUTO_MERGE_COOLDOWN_MS / 60000)}m idle); resetting retries for another attempt`,
              );
              /*
              FNXC:MergeWindowPhase 2026-12-09-10:30 (RUFU-1392):
              The cooldown ended and the retry counter resets — the window's hold is over, so the
              clear folds into the SAME `updateTask` call that already resets `mergeRetries`.
              No new write, and no instant where a card that just started a fresh attempt still
              renders the previous cooldown hold.
              */
              await store.updateTask(taskId, { mergeRetries: 0, sourceMetadataPatch: clearMergeWindowPhasePatch() });
            }
          }

          const settings = await store.getSettings();

          // Cross-process guard: check if another process is already merging a
          // task for this project. The in-memory mergeQueue serializes within
          // this process, but multiple processes (e.g. dashboard + serve) share
          // the same SQLite database and can race.
          const activeMergingTask = await store.getActiveMergingTask(taskId);
          if (activeMergingTask) {
            const retryMs = settings.pollIntervalMs ?? 15_000;
            runtimeLog.log(
              `Merge deferred for ${taskId} — ${activeMergingTask} is already merging (cross-process guard, retry in ${retryMs / 1000}s)`,
            );
            // Temporarily stash the waiters so the finally block doesn't
            // prematurely resolve them. The re-enqueue restores them.
            const stashedResolvers = this.takeMergeResolvers(taskId);
            // Re-queue after the poll interval so we retry once the other merge finishes
            setTimeout(() => {
              if (this.shuttingDown) {
                for (const r of stashedResolvers) r.reject(new Error("Engine shutting down"));
                return;
              }
              for (const r of stashedResolvers) this.addMergeResolver(taskId, r);
              this.internalEnqueueMerge(taskId);
            }, retryMs);
            continue;
          }

          const mergeStrategy = this.options.getMergeStrategy?.(settings) ?? "direct";
          const promotionSettings = {
            autoMerge: settings.autoMerge,
            globalPause: settings.globalPause,
            enginePaused: settings.enginePaused,
            mergeStrategy: settings.mergeStrategy,
            integrationBranch: settings.integrationBranch,
            baseBranch: settings.baseBranch,
            worktreeRebaseRemote: settings.worktreeRebaseRemote,
          };
          /*
          FNXC:PullRequestFreshness 2026-08-09-03:02:
          Branch-group promotion is an automated PR producer after a member merge.
          Preserve the merge claim's cancellation signal through the coordinator so
          a cancelled refresh cannot proceed to GitHub PR creation.
          */
          const attemptBranchGroupPromotion = async (taskForPromotion: Task | null, signal?: AbortSignal): Promise<void> => {
            // groupId is optional on TaskBranchContext (non-shared members carry none);
            // isSharedBranchGroupMemberIntegration guarantees it semantically, but capture
            // it explicitly so TypeScript narrows.
            const promotionGroupId = taskForPromotion?.branchContext?.groupId;
            if (!taskForPromotion || !promotionGroupId || !isSharedBranchGroupMemberIntegration(taskForPromotion)) {
              return;
            }
            try {
              await promoteBranchGroup({
                store,
                rootDir: cwd,
                groupId: promotionGroupId,
                settings: promotionSettings,
                createGroupPr: this.options.createGroupPr,
                signal,
                recordAudit: async (event) => {
                  await emitBoundedRunAudit(store, {
                    domain: event.domain as any,
                    mutationType: event.mutationType,
                    target: event.target,
                    metadata: event.metadata,
                  } as any, { log: runtimeLog });
                },
              });
            } catch (promotionError) {
              const message =
                promotionError instanceof Error ? promotionError.message : String(promotionError);
              runtimeLog.warn(
                `Branch-group promotion evaluation failed for ${taskId}: ${message}`,
              );
              // Fix #4 (1): a promotion failure here (e.g. createGroupPr throwing
              // after the local integration merge) must NOT be swallowed silently —
              // the group stays active/prState:none and is only recoverable via an
              // explicit re-promote. Record an audit event so the failure is
              // observable and operators/the dashboard can drive recovery.
              try {
                await emitBoundedRunAudit(store, {
                  taskId,
                  agentId: "merger",
                  runId: `merge-${taskId}`,
                  domain: "git",
                  mutationType: "merge:branch-group-promotion-failed",
                  target: promotionGroupId,
                  metadata: {
                    groupId: promotionGroupId,
                    taskId,
                    error: message,
                  },
                }, { log: runtimeLog });
              } catch {
                // best-effort audit
              }
            }
          };

          // FNXC:Workspace 2026-07-05-00:00 (FN-7610):
          // The PR-merge branch previously had NO isWorkspaceTask guard, so a
          // workspace-mode task (non-empty task.workspaceWorktrees) reaching
          // auto-merge under project mergeStrategy:"pull-request" would
          // unconditionally call processPullRequestMerge -> getCurrentRepo(cwd),
          // which throws "could not determine repository" because the workspace
          // root is a plain container of independent git sub-repos, not itself a
          // git repo. That looped in-review <-> failed until retries exhausted.
          // Hoist the workspace check here so workspace tasks ALWAYS fall through
          // to the existing direct/else `rawMerge` branch below, whose
          // isWorkspaceTask(mergeTask) routing already calls landWorkspaceTask
          // correctly, regardless of the configured mergeStrategy. PR-based
          // workspace landing remains outside this direct workspace land path.
          const mergeCandidate = await store.getTask(taskId).catch(() => null);
          const routeWorkspaceDirect = !!mergeCandidate && isWorkspaceTask(mergeCandidate);

          // FNXC:MergeQueue 2026-07-15-10:05: Wait for any orphan body from a prior abort race before claiming the next generation.
          await this.awaitPriorMergeBodySettle();

          const coordinatorReservedMerge = this.coordinatorAdmittedMergeTaskIds.delete(taskId);
          /*
          FNXC:ConcurrencyAdmission 2026-08-07-10:30:
          FN-8453/#2359 applies the same top-level slot reservation to direct and
          pull-request merge bodies. The current queue item is passed as a
          one-shot candidate after dequeue because durable merge providers only
          see remaining queue entries; without it a sole merge endlessly defers.
          */
          /*
          FNXC:CapacityModel 2026-07-28-20:40 (drop the cross-project cap):
          The `if (!semaphore) return await start()` early-return is DELETED, not
          left to fire. It was unreachable while a global semaphore always existed;
          with the semaphore gone it would have fired on EVERY merge and skipped
          project admission altogether — silently stopping merges from counting
          against the per-project agent count. That is the opposite of the intent:
          a merge IS an agent, so it still consumes one of the project's slots; it
          just no longer consumes a machine-wide slot too.

          `admitNext` already takes `semaphore` as optional and enforces
          `maxConcurrent` independently of it (see its `claimed() + reservations >=
          maxConcurrent` check), so dropping the argument keeps per-project
          admission and oldest-first fairness exactly as they were.
          */
          const runWithMergeAdmission = async <T>(start: () => Promise<T>): Promise<T | undefined> => {
            if (coordinatorReservedMerge) {
              try {
                return await start();
              } finally {
                projectAdmissionCoordinator.releaseReservation(taskId);
              }
            }
            let selected = false;
            const admissionSettings = await store.getSettings();
            /*
            FNXC:ExternalBlock 2026-10-19-20:28 (RUFU-374):
            The merge lane shares this pass's one checkout proof with the agent-dimension claim it
            feeds, so a card frozen with no checkout behind it cannot keep the merge queue waiting on
            a slot that protects nothing. `store.getRootDir?.()` keeps the existing fallback shape
            used elsewhere in this file for a store without a resolvable root.
            */
            const mergeEmptinessProof: CapacityEmptinessProof = {
              rootDir: () => store.getRootDir?.() ?? this.config.workingDirectory,
              settings: admissionSettings,
            };
            let mergeClaimSnapshot: Promise<{ count: number; ids: string[] }> | undefined;
            const getMergeClaimSnapshot = () => mergeClaimSnapshot ??= (async () => {
              // Full rows preserve pending optional workflow-step leases, which may be the only
              // live-agent signal for a task while its ordinary status is null.
              /*
              FNXC:AdmissionClaimReadLogFree 2026-10-12-07:58 (memory: the read behind the supervised restarts):
              The merge lane shared the triage poll's shape: a `slim: false` board read whose only consumer is
              `capacity-admission-snapshot.ts` (which delegates to `persistedTopLevelAgentTaskIdsFromStore`),
              i.e. `id`/`status`/`workflowStepResults`. `log` was
              therefore SELECTed (125 MB across 2 417 live rows), parsed by `rowToTask`, and thrown away. The
              predicate chain in `@fusion/core/agents/live-agent-count.ts` contains no `task.log` read, so the
              claim count cannot depend on the column; see the matching block in `triage.ts`.
              */
              /*
              FNXC:HeapRetention 2026-12-15-23:10:
              RUFU-1438: this periodic whole-board read now declares its AUDITED consumer set. The chain
              (openCapacityAdmissionPass -> persistedTopLevelAgentTaskHoldsFromStore ->
              enrichedTopLevelAgentTasksFromStore -> runningAgentTaskHoldReasons in core's
              live-agent-count.ts) reads id, column, status, userPaused, paused, error and
              workflowStepResults only - the comment pair, description, summary, steps, attachments and
              source were supply, not consumption. The undeclared shape re-hydrated the unbounded
              `comments` family (every steering write appends there with no cap) for every card every
              admission pass; that is the steering-string supply the measured heap multiplicities
              represent. `workflowStepResults` stays named: the pending optional workflow-step lease is
              the live-agent signal this consumer exists to read. Pinned by the retention bound test.
              */
              const tasks = await store.listTasks({ slim: false, includeArchived: false, excludeLog: true, fields: ["workflowStepResults"] });
              /*
              FNXC:CapacityAdmissionSnapshot 2026-10-25-20:41 (RUFU-627 Step 3):
              Same engine-side reuse as the triage lane: this memoized claim snapshot fans out over the whole
              board, so its workflow identities resolve through one pass-scoped cache pair instead of one
              selection read per card. It is opened inside the memoized arm on purpose — a second call after
              a selection write must re-derive, not reuse (RUFU-073).
              */
              const admissionPass = await openCapacityAdmissionPass(store, tasks);
              const ids = (await admissionPass.runningAgentTaskIds(tasks, mergeEmptinessProof)).agentTaskIds;
              return { count: ids.length, ids };
            })();
            /*
            FNXC:ConcurrencyAdmission 2026-08-01-01:50 (ROOT CAUSE — triage admission died during every merge):
            This lane previously ran `value = await start()` INSIDE its admission `start()` callback —
            i.e. the ENTIRE merge (git rebase, verification, landing: minutes, or forever when the
            merge wedges) executed inside `admitNext`'s single-flight drain. The coordinator is a
            project-wide singleton and every caller awaits the previous drain, so triage's poll parked
            at `await existing` for the whole merge window, its `polling` re-entrance guard stayed
            closed, and every 15s tick + task:created wake dropped silently. Observed twice on the
            live board as "queued to plan with open capacity" (5m50s behind FN-8627's merge; ~10min
            behind FN-8635's adoption-paused landing), each ending in a batch admission the second
            the merge finished. With merge pinned at 1, every merge was a planning outage.

            The lane start now only CLAIMS the admission and returns; the merge body runs after
            `admitNext` settles, outside the drain. Capacity stays honest: the merge row's own
            merging/landing status is what `claimed()` counts, and at-most-once merging is enforced
            by the merge lease, not by this drain. The transient admit→status-write gap is the same
            one every other lane (triage `void specifyTask`, scheduler `void schedule`) already has.
            */
            await projectAdmissionCoordinator.admitNext({
              projectId: cwd,
              maxConcurrent: resolveAgentCapacityLimit({
                maxConcurrent: admissionSettings.maxConcurrent,
              }),
              claimed: async () => (await getMergeClaimSnapshot()).count,
              claimedTaskIds: async () => (await getMergeClaimSnapshot()).ids,
              refresh: async () => [{
                taskId,
                projectId: cwd,
                lane: "review",
                consumesWorktree: false,
                createdAt: mergeCandidate?.createdAt,
                // FNXC:TaskQueueOrder 2026-09-17-12:07: Boost scope travels with the candidate.
                ...(mergeCandidate?.column !== undefined ? { column: mergeCandidate.column } : {}),
                ...(mergeCandidate?.columnMovedAt ? { columnMovedAt: mergeCandidate.columnMovedAt } : {}),
                ...(mergeCandidate?.queueBoost ? { queueBoost: mergeCandidate.queueBoost } : {}),
                start: async () => {
                  selected = true;
                  return true;
                },
              }],
            });
            if (!selected) {
              const snapshot = await getMergeClaimSnapshot();
              const limit = resolveAgentCapacityLimit({
                maxConcurrent: admissionSettings.maxConcurrent,
              });
              if (snapshot.count >= limit) {
                /*
                FNXC:ConcurrencyAdmission 2026-08-08-04:27:
                A merge capacity defer used to be invisible because its queue is internal. Persist
                the shared live-cap reason on the task itself, but only when the fresh serialized
                snapshot proves exhaustion rather than a higher-priority candidate winning.
                */
                const reason = formatAdmissionCapacityQueuedReason({
                  gate: "maxConcurrent",
                  limit,
                  claimed: snapshot.count,
                  holderTaskIds: snapshot.ids,
                });
                if (this.capacityDeferredMergeReasons.get(taskId) !== reason) {
                  this.capacityDeferredMergeReasons.set(taskId, reason);
                  await store.logEntry(taskId, reason);
                }
              }
              return undefined;
            }
            this.capacityDeferredMergeReasons.delete(taskId);
            try {
              return await start();
            } finally {
              projectAdmissionCoordinator.releaseReservation(taskId);
            }
          };
          const deferMergeForCapacity = (): void => {
            const retryMs = settings.pollIntervalMs ?? 15_000;
            const stashedResolvers = this.takeMergeResolvers(taskId);
            const generation = this.startupGeneration;
            this.clearMergeActive(taskId);
            this.capacityDeferredMergeTaskIds.add(taskId);
            const timer = setTimeout(() => {
              const deferred = this.capacityDeferredMerges.get(taskId);
              if (!deferred || deferred.timer !== timer) return;
              this.capacityDeferredMerges.delete(taskId);
              this.capacityDeferredMergeTaskIds.delete(taskId);
              if (this.shuttingDown || deferred.generation !== this.startupGeneration) {
                for (const resolver of deferred.resolvers) resolver.reject(new Error("Engine shutting down"));
                return;
              }
              for (const resolver of deferred.resolvers) this.addMergeResolver(taskId, resolver);
              if (!this.internalEnqueueMerge(taskId)) {
                for (const resolver of this.takeMergeResolvers(taskId)) {
                  resolver.reject(new Error(`Deferred merge enqueue rejected for ${taskId}`));
                }
              }
            }, retryMs);
            timer.unref?.();
            this.capacityDeferredMerges.set(taskId, {
              timer,
              resolvers: stashedResolvers,
              generation,
              manual: stashedResolvers.length > 0,
            });
          };

          if (mergeStrategy === "pull-request" && this.options.processPullRequestMerge && !routeWorkspaceDirect) {
            /*
            FNXC:MergeQueue 2026-07-15-10:05:
            PR merge dispatch shares the single-flight pump. Race the PR body with abort so pause/reclaim unblocks drainMergeQueue even when processPullRequestMerge ignores cooperative abort.
            */
            const result = await runWithMergeAdmission(async () => {
              const abortSignal = this.claimActiveMerge(taskId);
              await this.reconcileClaimedMergeStamp(taskId);
              runtimeLog.log(`${hasManualResolver ? "Manual" : "Auto"}-merge processing PR flow for ${taskId}...`);
              return await this.runAbortableMergeBody(
                () =>
                  this.options.processPullRequestMerge!(
                    store,
                    cwd,
                    taskId,
                    abortSignal,
                  ),
                abortSignal,
                taskId,
              );
            });
            if (result === undefined) {
              // Another older lane won the shared capacity pass. Re-queue rather
              // than treating this deferral as a pull-request merge failure. End
              // this drain: continuing would dequeue the same item immediately
              // and spin at full speed while capacity remains unavailable.
              deferMergeForCapacity();
              break;
            }
            if (result === "merged") {
              runtimeLog.log(`${hasManualResolver ? "Manual" : "Auto"}-merge PR merged: ${taskId}`);
              const mergedTask = await store.getTask(taskId).catch(() => null);
              if (mergedTask) {
                store.emit("task:merged", {
                  task: mergedTask,
                  branch: mergedTask.branch ?? "",
                  merged: true,
                  worktreeRemoved: false,
                  branchDeleted: false,
                  mergeConfirmed: mergedTask.mergeDetails?.mergeConfirmed,
                  mergedAt: mergedTask.mergeDetails?.mergedAt,
                  mergeTargetBranch: mergedTask.mergeDetails?.mergeTargetBranch,
                } as MergeResult);
              }
              /*
              FNXC:PullRequestMerge 2026-08-09-03:32:
              A successful PR merge ends the retry episode. Reset both independent
              counters so persisted completed work never carries stale retry exhaustion
              or a derived backoff anchor into a later recovery/finalization read.
              */
              this.clearPrMergeRetryTimer(taskId);
              if (mergedTask && ((mergedTask.mergeRetries ?? 0) > 0 || (mergedTask.mergeTransientRetryCount ?? 0) > 0)) {
                await store.updateTask(taskId, {
                  mergeRetries: 0,
                  mergeTransientRetryCount: 0,
                });
              }
              await attemptBranchGroupPromotion(mergedTask, this.mergeAbortController?.signal);
            } else if (result === "waiting") {
              runtimeLog.log(`${hasManualResolver ? "Manual" : "Auto"}-merge PR waiting: ${taskId}`);
            }
            if (hasManualResolver) {
              // PR merge path doesn't produce a full MergeResult — fetch the task
              // and construct one so the dashboard endpoint can respond.
              const prTask = await store.getTask(taskId).catch(() => null);
              this.resolveMergeResolvers(taskId, {
                task: prTask!,
                branch: prTask?.branch ?? "",
                merged: result === "merged",
                worktreeRemoved: false,
                branchDeleted: false,
              } as MergeResult);
            }
          } else {
            // Direct merge via AI agent, gated by semaphore
            runtimeLog.log(`${hasManualResolver ? "Manual" : "Auto"}-merge merging ${taskId}...`);

            const agentStore = (this.runtime as any).agentStore;

            const usageLimitPauser = (this.runtime as any).usageLimitPauser;
            // FNXC:CredentialInstanceRotation 2026-08-01-11:05:
            // Preserve the runtime-owned rotator identity in downstream option bags;
            // merger does not opt into rotation, so this is forwarding only.
            const credentialRotator = (this.runtime as any).credentialRotator;

            const rawMerge = async () => {
              const abortSignal = this.claimActiveMerge(taskId);
              await this.reconcileClaimedMergeStamp(taskId);
              /*
              FNXC:GrokCliRouting 2026-07-15-09:45:
              AI merge creates sessions via createResolvedAgentSession with the same Grok CLI no-visible-key auto-derive seam as chat/executor. Without pluginRunner, getRuntimeById("grok") is unavailable and grok-cli merger/fallback selections throw "Grok CLI models require the bundled Grok CLI runtime" even when chat works (ChatManager already receives engine.getPluginRunner()). Forward the engine PluginRunner so merge can route to the logged-in grok CLI like every other lane.
              */
              const mergerOptions = {
                manual: hasManualResolver,
                usageLimitPauser,
                credentialRotator,
                agentStore,
                pluginRunner: this.getPluginRunner(),
                signal: abortSignal,
                graphOwnedPostMergeTraversal,
                syncGroupPr: this.options.syncGroupPr,
                onSession: (session: { dispose: () => void }) => {
                  this.activeMergeSession = session;
                },
                /*
                FNXC:PumpGuardOwnership 2026-12-15-10:44 (RUFU-1481):
                The drain builds its OWN options object, so these liveness callbacks cannot conflict
                with dashboard-set callbacks. Both feed the guarded pass's progress mark: `onAgentTool`
                from the merge session's tool-event wiring, `onProgress` from runAiMerge's durable
                log/timing seam (which also covers the dependency-sync phase entry). The drain's
                deadline measures staleness from the last mark, so an actively merging card is never
                aborted on elapsed time alone.
                */
                onAgentTool: () => this.mergeDrainGuard.markProgress(handle, "merge-agent-tool"),
                onProgress: () => this.mergeDrainGuard.markProgress(handle, "merge-activity"),
              };
              /*
              FNXC:MergeQueue 2026-07-15-09:41:
              Always race the merge body with the pause/cancel abort signal. Cooperative abort inside runAiMerge is best-effort; without this outer race a wedged agent tool parks drainMergeQueue forever (no merging badge board-wide).
              FNXC:MergeQueue 2026-07-15-10:05:
              Track the underlying body so abort-race reject does not allow a concurrent second generation while orphan work still runs.
              */
              return this.runAbortableMergeBody(async () => {
              // FNXC:Workspace 2026-06-21-23:40 (Phase C U1, KTD2):
              // Engine merge dispatch door. A workspace-mode task (non-empty
              // `workspaceWorktrees`) routes to the per-repo merge loop
              // `landWorkspaceTask` (Phase C U1) instead of the singular runAiMerge —
              // each sub-repo lands on its own LOCAL integration ref, no push. The
              // U0 R7 throw is REPLACED by this routing (the runAiMerge chokepoint
              // + store.mergeTask/aiMergeTask keep throwing as defense-in-depth).
              // FAST-FAIL note preserved: a getTask failure is swallowed to null and
              // routing falls through to runAiMerge, whose chokepoint guard re-reads
              // the task and is the authoritative workspace enforcement.
              const mergeTask = await store.getTask(taskId).catch(() => null);
              const isWorkspaceMerge = !!mergeTask && isWorkspaceTask(mergeTask);
              if (isWorkspaceMerge) {
                return this.withWorkspaceMergeDispatchLease(store, taskId, cwd, async (dispatchFence) => {
                // FNXC:Workspace 2026-06-22-00:30 (Phase C U2, KTD3):
                // Land each acquired sub-repo on its own local integration ref;
                // `landWorkspaceTask` records each landed `landedSha`, skips
                // already-landed repos on a retry (idempotent), and on full success
                // finalizes the task to `done` EXACTLY ONCE. On a PARTIAL land it does
                // NOT finalize — it returns `allLanded:false`, which we surface as a
                // WorkspacePartialLandError so the catch-block auto-retry consumes a
                // mergeRetry and re-runs (skipping landed repos) up to MAX, then parks.
                const settings = await store.getSettings().catch(() => ({}) as Settings);
                const workspaceResult = await landWorkspaceTask(
                  store,
                  mergeTask!,
                  cwd,
                  {
                    ...mergerOptions,
                    allowDirtyLocalCheckoutSync: settings.merger?.allowDirtyLocalCheckoutSync === true,
                    // FNXC:WorkspaceMergeDispatch 2026-08-15-22:55:
                    // Admission is not a licence to write: the per-task dispatch pin travels to
                    // every workspace ref advance so git rejects an expired predecessor even if
                    // renewal never ran and the target tip has not moved.
                    workspaceDispatchFence: dispatchFence,
                  },
                );
                if (!workspaceResult.allLanded) {
                  // FNXC:Workspace 2026-06-22-05:10 (Phase C review B7):
                  // Throw the real exported WorkspacePartialLandError class (not a bare Error with
                  // a patched `.name`) so the catch below can match via `instanceof` and read the
                  // typed payload (landedCount, failedRepos).
                  const failed = workspaceResult.repos.filter((r) => r.status === "failed");
                  const landedCount = workspaceResult.repos.filter((r) => r.status === "landed").length;
                  const detail = failed.map((r) => `${r.repo}: ${r.error ?? "land failed"}`).join("; ");
                  throw new WorkspacePartialLandError(
                    landedCount,
                    failed.map((r) => r.repo),
                    `Workspace partial land for ${taskId}: ${landedCount} repo(s) landed, ${failed.length} failed — ${detail}`,
                  );
                }
                /*
                FNXC:Workspace 2026-08-15-04:22:
                `allLanded` only proves no sub-repo failed; `finalized` proves the task reached
                `done`. A blocked finalize is already parked and non-retryable, so never let it
                reach the success path that resets retries, resolves manual waiters, or promotes
                a branch group.
                */
                if (!workspaceResult.finalized) {
                  throw new WorkspaceFinalizeBlockedError(
                    taskId,
                    workspaceResult.finalizeBlockedReason
                      ?? "workspace finalize was blocked after all sub-repos landed; task progress was preserved",
                  );
                }
                // Finalized to done by landWorkspaceTask; report the merge as merged so
                // the success path (retry reset + branch-group promotion) runs normally.
                const latest = await store.getTask(taskId).catch(() => mergeTask!);
                const anyLanded = workspaceResult.repos.some((r) => r.status === "landed");
                return {
                  task: latest ?? mergeTask!,
                  branch: mergeTask!.branch ?? "",
                  merged: anyLanded,
                  noOp: !anyLanded,
                  ok: true,
                  commitSha: workspaceResult.repos.find((r) => r.status === "landed")?.landedSha,
                  mergeConfirmed: anyLanded,
                  worktreeRemoved: false,
                  branchDeleted: false,
                } as MergeResult;
                });
              }

              // FNXC:MergerUnification 2026-06-21-19:05:
              // Master-plan U0 collapsed the merge dispatch: `runAiMerge` (the
              // FN-5633 clean-room AI merge path) is the SOLE merge path. The
              // `merger.mode` setting is inert — we no longer branch on it. A
              // resolved "deterministic" value only triggers a once-per-project
              // deprecation warning (warn, never error) before proceeding via
              // `runAiMerge`; the warning is keyed by project root (cwd) so each
              // stale project warns once rather than just the first project seen.
              const settings = await store.getSettings().catch(() => ({}) as Settings);
              if (
                normalizeMergerMode(settings.merger?.mode) === "deterministic"
                && !deterministicMergerModeDeprecationWarnedProjects.has(cwd)
              ) {
                deterministicMergerModeDeprecationWarnedProjects.add(cwd);
                runtimeLog.warn(
                  'merger.mode "deterministic" is deprecated and inert: all merges now use the unified AI merge path (runAiMerge). Remove the setting; the legacy aiMergeTask pipeline is soft-deprecated.',
                );
              }
              const mergeOptionsWithSettings = {
                ...mergerOptions,
                allowDirtyLocalCheckoutSync: settings.merger?.allowDirtyLocalCheckoutSync === true,
              };
              return runAiMerge(store, cwd, taskId, mergeOptionsWithSettings);
              }, abortSignal, taskId);
            };

            const result = await runWithMergeAdmission(rawMerge);

            if (!result) {
              // An older lane won this admission pass. Keep this merge queued;
              // treating the deferral as a merge failure would consume retries.
              // Exit this drain so the queued item waits for a normal future wake
              // instead of retrying the same denied admission in a tight loop.
              deferMergeForCapacity();
              break;
            }

            this.activeMergeSession = null;

            /*
            FNXC:MergeJournalProof 2026-12-08-07:53 (RUFU-1219):
            The runtime success word ("-merge merged") is a delivery claim, so it is emitted ONLY when a
            landing proof exists: a non-empty `result.commitSha` or a recorded `mergeDetails.commitSha` on
            the re-read row. Measured 2026-11-25 (RUFU-981): the journal printed "Manual-merge merged" for
            a pass that landed nothing while the card row read status=failed and the empty-land guard had
            recorded an EMPTY_LAND_CONTRADICTION_REASON refusal — the journal was the single surface that
            disagreed with the card. Every refusal episode now prints a refusal line naming the guard's
            reason and takes NO success side effect (no mergeRetries reset, no branch-group promotion).
            A proven zero-land (noOp) prints a neutral line with no success word but keeps the finalize
            side effects, because a verified no-op is delivery evidence (RUFU-274). A merged:true result
            without any landing proof is anomalous: it gets a conservative line with no success word while
            its downstream side effects stay unchanged — this card owns the journal lie, not a re-audit of
            finalized real landings.
            The PR-merge emit site ("-merge PR merged") is deliberately EXCLUDED: its verdict comes from the
            injected processPullRequestMerge processor, not from these MergeResult fields.
            */
            const latestTask = await store.getTask(taskId).catch(() => null);

            /*
            FNXC:ZeroCommitDeliveryProof 2026-09-26-08:20 (RUFU-274):
            A delivery-unproven refusal is a WAIT, not a merge and not a merge failure. The merge body came
            back without landing anything because the work exists only as uncommitted files in a tree, and it
            left a durable `mergeDetails.uncommittedWorkHold` marker plus a `manual-required` queue record
            behind. This arm exists so the pump cannot treat that shape as an ordinary result: the "merged"
            log line would be a lie, and `attemptBranchGroupPromotion` below would promote a shared branch
            group whose member never delivered. Retry budget stays untouched — nothing about the refusal is
            fixed by trying the same branch again — and no `status`/`error` is written, because a `failed`
            card invites Retry/Bypass while the actual remedy is a human looking at the worktree. The next
            drain pass never reaches here at all: `resolveMergeGateBlocker` now refuses any row carrying the
            hold, which is the durable de-admission.

            FNXC:MergeJournalProof 2026-12-08-07:53 (RUFU-1219):
            The deliveryUnproven disjunct is widened: it routes to the held arm even when `noOp` is truthy.
            `noOp` describes the LAND, not the DELIVERY (graph primitives, create-authoritative-workflow-
            primitives.ts RUFU-274 comment) — a refusal shape carrying a truthy `noOp` must never fall
            through to a success-side path. The isUncommittedWorkHold disjunct keeps its existing `!noOp`
            predicate unchanged.
            */
            if (!result.merged && (result.deliveryUnproven || (!result.noOp && isUncommittedWorkHold(latestTask?.mergeDetails)))) {
              runtimeLog.log(
                `${hasManualResolver ? "Manual" : "Auto"}-merge held for ${taskId}: ${result.reason ?? "delivery unproven"} — durable manual hold in place, merge retries untouched`,
              );
              if (hasManualResolver) this.resolveMergeResolvers(taskId, result);
              continue;
            }

            /*
            FNXC:MergeJournalProof 2026-12-08-07:53 (RUFU-1219):
            Landing proof: the result's own commitSha, else the recorded mergeDetails.commitSha on the
            re-read row. Empty means no proof anywhere — the success word is unreachable without it.
            */
            const landingProofSha = typeof result.commitSha === "string" && result.commitSha
              ? result.commitSha
              : (latestTask?.mergeDetails?.commitSha ?? "");

            /*
            FNXC:MergeJournalProof 2026-12-08-07:53 (RUFU-1219):
            Refusal episode (every guard refusal shape: EMPTY_LAND_CONTRADICTION_REASON,
            EMPTY_MERGE_NO_LANDED_PROOF_REASON, the RUFU-702 landingUnproven refusal, the FN-6461
            step-evidence guard): name the refusing guard, resolve manual waiters with the refusal result
            (these are ok:true guard verdicts — resolve, never reject), and skip the mergeRetries reset and
            branch-group promotion so the pump agrees with each guard's own "retries untouched" contract.
            */
            if (result.merged !== true && result.noOp !== true) {
              runtimeLog.log(
                `${hasManualResolver ? "Manual" : "Auto"}-merge refused for ${taskId}: ${result.reason ?? "no landing proof recorded"} — refusal recorded on card history; merge retries untouched`,
              );
              if (hasManualResolver) this.resolveMergeResolvers(taskId, result);
              this.workspaceBusyReenqueues.delete(taskId);
              continue;
            }

            if (result.merged === true) {
              if (landingProofSha) {
                // Genuine landing: byte-identical to the pre-RUFU-1219 success line so operator journal greps keep working.
                runtimeLog.log(`${hasManualResolver ? "Manual" : "Auto"}-merge merged: ${taskId}`);
              } else {
                // Anomalous shape: merged without any recorded proof. No success word; side effects unchanged.
                runtimeLog.log(
                  `${hasManualResolver ? "Manual" : "Auto"}-merge completed without recorded landing proof for ${taskId} - mergeDetails.commitSha absent; do not treat as delivered until the integration branch is verified`,
                );
              }
            } else {
              // FNXC:MergeJournalProof 2026-12-08-07:53 (RUFU-1219):
              // Proven zero-land (merged:false, noOp:true, not delivery-unproven): neutral line, no success
              // word, finalize side effects unchanged — a verified no-op is delivery evidence (RUFU-274).
              runtimeLog.log(
                `${hasManualResolver ? "Manual" : "Auto"}-merge no-op for ${taskId}: ${result.reason ?? "no-net-changes"} — branch proven already integrated, nothing to land`,
              );
            }

            if (hasManualResolver) {
              this.resolveMergeResolvers(taskId, result);
            }

            // Reset retries on success
            if (latestTask && (latestTask.mergeRetries ?? 0) > 0) {
              await store.updateTask(taskId, { mergeRetries: 0 });
            }
            // FNXC:Workspace 2026-06-22-05:10 (Phase C review B4): clear the in-memory busy
            // re-enqueue counter once the merge succeeds so a later unrelated contention starts fresh.
            this.workspaceBusyReenqueues.delete(taskId);

            await attemptBranchGroupPromotion(latestTask);
          }
        } catch (err: unknown) {
          this.activeMergeSession = null;
          const errorMsg = err instanceof Error ? err.message : String(err);
          const mergeWasAborted = err instanceof Error && err.name === "MergeAbortedError";

          if (mergeWasAborted) {
            runtimeLog.log(`${hasManualResolver ? "Manual" : "Auto"}-merge aborted for ${taskId}: ${errorMsg}`);
            this.mergeAbortController = null;
            await this.clearAbortedMergeStamp(taskId);
            if (hasManualResolver) {
              this.rejectMergeResolvers(taskId, err instanceof Error ? err : new Error(errorMsg));
            }
            continue;
          }

          if (err instanceof Error && err.name === "MergeGateRevokedError") {
            /*
            FNXC:MergeInFlightRevoke 2026-08-23-08:20:
            FN-180 treats a last-moment review-gate loss as a review deferral.
            Do not spend merge retries or park an unchanged branch as failed; a
            fresh graph review is the only exit that can reopen this fence.
            */
            runtimeLog.log(`${hasManualResolver ? "Manual" : "Auto"}-merge gate revoked for ${taskId}: ${errorMsg}`);
            this.mergeAbortController = null;
            await this.clearAbortedMergeStamp(taskId);
            if (hasManualResolver) this.rejectMergeResolvers(taskId, err);
            continue;
          }

          // FNXC:Workspace 2026-08-15-04:54:
          // `landWorkspaceTask` owns the workspace per-repository land path. A
          // WorkspaceTaskMergeError means a workspace task reached this single-repository
          // merge door despite that routing, not a transient merge failure. Park with
          // status:"failed" so the auto-merge cooldown sweep stops re-attempting:
          // `canMergeTask` short-circuits on status==="failed". (Parking with status:null +
          // mergeRetries:0 passes every eligibility gate, so the sweep re-enqueues every tick
          // → tight WorkspaceTaskMergeError re-throw/re-park loop.) Keep mergeRetries:0 (not
          // the cap) so a human's manual merge after the routing is addressed is not blocked by
          // exhausted retries — and manual merge flows through the manual-resolver branch
          // (rejectMergeResolvers), which bypasses canMergeTask, so "failed" never blocks it.
          // Detect by err.name (matches the VerificationError/MergeAbortedError convention and
          // is robust across the @fusion/core→@fusion/engine package boundary).
          const isWorkspaceMergeError =
            err instanceof Error && err.name === "WorkspaceTaskMergeError";
          if (err instanceof WorkspaceReviewRequiredError) {
            /*
            FNXC:WorkspaceReviewReroute 2026-08-21-19:25:
            Evidence rejection is a review obligation, not a non-conflict merge failure. Preserve
            completed work and retry counters while exposing a distinct durable state for the graph
            continuation/recovery owner; manual callers receive the same actionable diagnosis.
            */
            const reviewTask = await store.getTask(taskId).catch(() => null);
            const reroute = reviewTask
              ? await rerouteWorkspaceReviewToCodeReview(store, reviewTask).catch(() => ({ rerouted: false, reason: "no-code-review-route" as const }))
              : { rerouted: false, reason: "no-code-review-route" as const };
            const graphOwnsReentry = reroute.rerouted
              || reroute.reason === "active-continuation"
              /*
              FNXC:ContinuationHoldBudget 2026-11-11-09:52 (RUFU-490):
              A spent hold ledger refuses to seed a NEW continuation; it does not move the rework edge.
              The card's slot is still held by a real continuation, so the graph still owns re-entry and
              the existing sentence plus the cleared error stay true. Flipping this to false would
              instead print "configure or enable Code Review, then choose Retry" — a wrong diagnosis for
              a route that exists, and the failure mode where a new refusal class invents an operator
              action that was never the remedy.
              */
              || reroute.reason === "continuation-hold-budget-exhausted";
            /*
            FNXC:WorkspaceReviewReroute 2026-08-22-22:30:
            An active continuation already owns the graph rework edge. It is a
            neutral routing state, not an operator configuration error.
            */
            await store.logEntry(
              taskId,
              `Workspace Code Review required: ${errorMsg}${graphOwnsReentry ? " — Code Review re-entry is owned by the workflow graph" : " — configure or enable Code Review, then choose Retry"}`,
              "WorkspaceReviewRequired",
            ).catch(() => undefined);
            await store.updateTask(taskId, {
              status: "workspace-review-required",
              error: graphOwnsReentry ? null : errorMsg,
            }).catch(() => undefined);
            if (hasManualResolver) {
              if ((reroute.reason === "active-continuation" || reroute.reason === "continuation-hold-budget-exhausted") && reviewTask) {
                /*
                FNXC:WorkspaceReviewReroute 2026-08-21-20:11:
                The active graph already owns the only continuation slot. Resolve its merge
                requester with a typed rework value rather than rejecting into generic graph
                exception handling; the merge-attempt outcome edge then returns to Code Review.
                */
                this.resolveMergeResolvers(taskId, {
                  task: reviewTask,
                  branch: reviewTask.branch ?? "",
                  merged: false,
                  noOp: false,
                  worktreeRemoved: false,
                  branchDeleted: false,
                  reason: "workspace-review-required",
                  error: errorMsg,
                } as MergeResult);
              } else {
                this.rejectMergeResolvers(taskId, err);
              }
            }
            continue;
          }

          if (isWorkspaceMergeError) {
            runtimeLog.error(
              `${hasManualResolver ? "Manual" : "Auto"}-merge blocked for ${taskId}: workspace task reached a single-repo merge path and must land per-repo via landWorkspaceTask; parking as failed (manual retry still works) without exhausting mergeRetries: ${errorMsg}`,
            );
            await store
              .logEntry(taskId, `Merge blocked: ${errorMsg}`, "WorkspaceTaskMergeError")
              .catch(() => undefined);
            if (hasManualResolver) {
              this.rejectMergeResolvers(taskId, err instanceof Error ? err : new Error(errorMsg));
            } else {
              await store
                .updateTask(taskId, { status: "failed", mergeRetries: 0, error: errorMsg })
                .catch(() => undefined);
            }
            continue;
          }

          /*
          FNXC:MergeNoProgressBound 2026-12-16-11:40 (RUFU-1289):
          The merge lane's bounded no-progress terminal park was ALREADY written at runAiMerge's entry
          gate (status failed + the `task:merge-no-progress-terminalized` audit row + History line), so
          this arm only keeps the drain from spending retries or re-enqueuing a card that a failed status
          already excludes: `canMergeTask` short-circuits on status==="failed", and Manual Retry is the
          only door out — which is exactly what the episode reset in the manual-retry patch provides.
          Detect by err.name (the WorkspaceTaskMergeError convention, robust across the package boundary).
          */
          if (err instanceof Error && err.name === "MergeNoProgressExhaustedError") {
            runtimeLog.error(
              `${hasManualResolver ? "Manual" : "Auto"}-merge terminalized for ${taskId}: no forward progress across consecutive merge attempts (MERGE_NO_PROGRESS_EXHAUSTED); parked as failed without consuming mergeRetries: ${errorMsg}`,
            );
            if (hasManualResolver) {
              this.rejectMergeResolvers(taskId, err);
            }
            continue;
          }

          /*
          FNXC:Workspace 2026-06-22-05:10 (Phase C review B4/B7 — busy contention split from real partial land):
          A `WorkspaceRepoLandBusyError` (a second task holds the same sub-repo's land lease) is
          TRANSIENT contention, not a land failure: re-enqueue it with backoff WITHOUT consuming the
          persisted `mergeRetries` quota, bounded separately by `workspaceBusyReenqueues`
          (WORKSPACE_BUSY_MAX_REENQUEUES). This stops two contending tasks from exhausting all merge
          retries on busy-errors before either makes a real land attempt, then parking a never-failed
          task. Detect via `instanceof` now that both are exported classes (B7).
          */
          /*
          FNXC:Workspace 2026-06-22-09:30 (Phase C review B7b — manual-merge busy must NOT burn mergeRetries):
          A manual merge (hasManualResolver) that hits sub-repo land contention is the SAME transient
          lease contention as the auto path, NOT a real land failure. Without this branch it falls
          through to the generic handler below, which increments the persisted `mergeRetries` quota —
          so a user mashing the merge button during contention could exhaust retries before any real
          land attempt. Reject the resolver so the busy error surfaces to the user (they can retry),
          WITHOUT consuming a mergeRetry. No re-enqueue: manual merges are user-driven, not engine-timed.
          */
          /*
          FNXC:WorkspaceFinalization 2026-08-21-08:46:
          Technical fence/lease failures retain their real category and consume the durable transient
          retry budget. They must never enter the contention branch, which is reserved for a concrete
          repository lease conflict naming a real holder task.
          */
          if (err instanceof WorkspaceEnvironmentError) {
            /*
            FNXC:WorkspaceIntegration 2026-08-21-21:46:
            A missing or ambiguous remote is an environment repair, not a merge failure. Keep the
            repository/resource/action message safe for operators and preserve both merge budgets
            so Retry resumes only after the configured remote is corrected.
            */
            const operatorMessage = `Workspace repository ${err.repository} needs ${err.resource}: ${err.action}.`;
            const dedupeKey = `workspace-environment:${err.repository}:${err.resource}:${err.action}`;
            const logOnce = (store as Partial<TaskStore>).logEntryOnce;
            if (typeof logOnce === "function") {
              await logOnce.call(store, taskId, { action: operatorMessage, outcome: "WorkspaceEnvironmentRequired", dedupeKey, windowMs: 5 * 60_000 }).catch(() => undefined);
            } else {
              await store.logEntry(taskId, operatorMessage, "WorkspaceEnvironmentRequired").catch(() => undefined);
            }
            await store.updateTask(taskId, {
              // Keep the card in its review lane; Retry owns the next attempt after repair.
              status: null,
              error: operatorMessage,
            }).catch(() => undefined);
            if (hasManualResolver) this.rejectMergeResolvers(taskId, new Error(operatorMessage));
            continue;
          }

          if (err instanceof WorkspaceMergeTechnicalError) {
            await store.logEntry(taskId, `Workspace merge technical failure (${err.kind}): ${err.message}`, "WorkspaceMergeTechnicalFailure").catch(() => undefined);
            if (hasManualResolver) {
              this.rejectMergeResolvers(taskId, err);
            } else if (!(await this.maybeRetryTransientMerge(store, taskId, await store.getTask(taskId).catch(() => null), err.message, true))) {
              await store.updateTask(taskId, { status: "failed", error: err.message }).catch(() => undefined);
            }
            continue;
          }

          /*
          FNXC:MergeSingleFlight 2026-11-21-18:20 (RUFU-1148 Step 3 — AC2):
          Another card currently owns the integration-landing claim for this repository and branch. That
          is a WAIT, not a merge failure, so this arm deliberately differs from every failure arm below:
          it consumes no `mergeRetries`, writes neither `status` nor `error`, and parks no badge — it
          advances the durable `mergeTransientRetryCount` (the same restart-safe counter the sub-repo
          land-lease contention arm uses two blocks down, cleared to zero on a successful landing at
          `resetMergeRetryCounters`) and re-arms the merge queue on the same exponential cadence.
          Why it does not join `isWorkspaceBusyError` below: that arm writes `status: null` and, on
          exhaustion, parks `status: "failed"` with the sub-repo sentence. A card whose only crime was
          arriving second must not be relabelled by another card's queue depth — RUFU-702's card sat
          `failed` behind an in-process `mergeQueue` of one, and the whole point of the durable claim is
          that the wait is now a named, budget-neutral state instead of a failure.
          The bound still has to exist: 20 passes at the doubling cadence is about eighteen minutes
          against claim bursts that are git plumbing with no agent inside them, so a pass that exhausts
          it is facing a wedged claim row and gets its OWN named terminal
          sentence rather than an unbounded spin or the generic merge-failure text.
          */
          if (isIntegrationLandContention(err)) {
            const holderTaskId = (err as { holderTaskId?: string }).holderTaskId ?? "unknown";
            /*
            FNXC:MergeSingleFlight 2026-11-21-21:40 (RUFU-1148 Step 3 — the History line is deduped):
            ONE line per (holder, ref) inside a refresh window, through `logEntryOnce` when the store has it
            and plain `logEntry` when it does not — the same seam the workspace-environment arm above this
            one uses. The deferral ladder is up to twenty passes: a card waiting behind one holder says so
            once, while a NEW holder or a different ref is new information and narrates again. A line per
            pass would bury the card's own History in twenty copies of the same wait.
            */
            const waitLine =
              `Merge deferred: ${holderTaskId} is inside its integration-landing burst` +
              (err instanceof IntegrationLandClaimBusyError
                ? ` on \`${err.leaseKey}\``
                : "") +
              " — waiting for the branch to be released (no merge retry consumed)";
            const landWaitLogOnce = (store as Partial<TaskStore>).logEntryOnce;
            if (typeof landWaitLogOnce === "function") {
              await landWaitLogOnce
                .call(store, taskId, {
                  action: waitLine,
                  outcome: "IntegrationLandClaimWait",
                  // Keys are already per-card (`logEntryOnce` probes inside the card's own rows), so the
                  // key names only what makes a wait new information: the holder and the ref it holds.
                  dedupeKey: `integration-land-wait:${holderTaskId}:${err instanceof IntegrationLandClaimBusyError ? err.leaseKey : "unknown"}`,
                  windowMs: 5 * 60_000,
                })
                .catch(() => undefined);
            } else {
              await store
                .logEntry(taskId, waitLine, "IntegrationLandClaimWait")
                .catch(() => undefined);
            }
            /*
            FNXC:MergeWindowPhase 2026-12-09-10:35 (RUFU-1392):
            Author the wait episode from the measured contention fact: the holder id the claim
            probe named, and the lease key the wait line already quotes. The dedupe key is the wait
            line's OWN key (`integration-land-wait:<holder>:<leaseKey>`, same 5-minute window), so
            both writers land on the SAME once-seam and the card gets exactly one History line for
            the wait — this module's announcement is deduped against the line just written, never
            a second sentence. Best-effort: the authoring module never throws, so an outage here
            cannot turn a budget-neutral wait into a merge failure.
            */
            await authorMergeWindowPhase(
              store,
              taskId,
              {
                code: "merge-land-claim-queued",
                provenance: "land-claim-contention",
                holderTaskId,
              },
              {
                dedupeKey: `integration-land-wait:${holderTaskId}:${err instanceof IntegrationLandClaimBusyError ? err.leaseKey : "unknown"}`,
                announceWindowMs: 5 * 60_000,
              },
            );
            if (hasManualResolver) {
              // A human-triggered merge waits inside its own call like the other busy classes: the
              // caller learns who holds the branch instead of hanging on a queue it cannot see.
              this.rejectMergeResolvers(taskId, err instanceof Error ? err : new Error(errorMsg));
              continue;
            }
            const waitingTask = await store.getTask(taskId).catch(() => null);
            const waited = waitingTask?.mergeTransientRetryCount ?? 0;
            if (waited < ProjectEngine.INTEGRATION_LAND_BUSY_MAX_DEFERRALS) {
              await store.updateTask(taskId, { mergeTransientRetryCount: waited + 1 }).catch(() => undefined);
              const delayMs = Math.min(5_000 * Math.pow(2, waited), 60_000);
              runtimeLog.log(
                `Integration-landing claim busy for ${taskId}: deferred pass ${waited + 1}/${ProjectEngine.INTEGRATION_LAND_BUSY_MAX_DEFERRALS} in ${delayMs / 1_000}s behind ${holderTaskId} (mergeRetries untouched)`,
              );
              this.scheduleWorkspaceBusyReenqueue(taskId, delayMs);
            } else {
              const stuckMessage = `INTEGRATION_LAND_CLAIM_STUCK: waited ${ProjectEngine.INTEGRATION_LAND_BUSY_MAX_DEFERRALS} passes for the integration-landing claim held by ${holderTaskId}; the claim row is wedged and needs a lease reconcile`;
              await store.updateTask(taskId, { status: "failed", error: stuckMessage }).catch(() => undefined);
              runtimeLog.error(`Auto-merge: ${taskId} ${stuckMessage}`);
            }
            continue;
          }

          const isWorkspaceBusyError = err instanceof WorkspaceRepoLandBusyError
            || err instanceof WorkspaceMergeDispatchBusyError
            // FNXC:WorkspaceMergeDispatch 2026-08-15-09:37: a stale generation that pushed
            // before losing its lease must yield to durable recovery without failing the task.
            || err instanceof WorkspaceMergeDispatchSupersededError;
          if (isWorkspaceBusyError && hasManualResolver) {
            await store
              .logEntry(taskId, `Workspace sub-repo land busy (contention): ${errorMsg}`, "WorkspaceRepoLandBusy")
              .catch(() => undefined);
            this.rejectMergeResolvers(taskId, err instanceof Error ? err : new Error(errorMsg));
            continue;
          }

          if (isWorkspaceBusyError && !hasManualResolver) {
            /*
            FNXC:WorkspaceFinalization 2026-08-21-09:09:
            Lease contention is restart-safe only when its ceiling is task state. The local timer
            map may coalesce callbacks but must never decide the retry count; persist before
            scheduling so a recreated engine cannot restart the same livelock episode. Legacy rows
            with no counter begin their first durable contention episode at zero.
            */
            const liveTask = await store.getTask(taskId).catch(() => null);
            const busyCount = liveTask?.mergeTransientRetryCount ?? 0;
            await store
              .logEntry(taskId, `Workspace sub-repo land busy (contention): ${errorMsg}`, "WorkspaceRepoLandBusy")
              .catch(() => undefined);
            if (busyCount < ProjectEngine.WORKSPACE_BUSY_MAX_REENQUEUES) {
              const nextCount = busyCount + 1;
              const delayMs = Math.min(5000 * Math.pow(2, busyCount), 60_000);
              await store.updateTask(taskId, { status: null, mergeTransientRetryCount: nextCount }).catch(() => undefined);
              runtimeLog.log(
                `Workspace land busy re-enqueue ${nextCount}/${ProjectEngine.WORKSPACE_BUSY_MAX_REENQUEUES} for ${taskId} in ${delayMs / 1000}s (durable transient retry)`,
              );
              this.scheduleWorkspaceBusyReenqueue(taskId, delayMs);
            } else {
              await store
                .updateTask(taskId, { status: "failed", error: errorMsg })
                .catch(() => undefined);
              runtimeLog.error(
                `Auto-merge: ${taskId} workspace land busy ${ProjectEngine.WORKSPACE_BUSY_MAX_REENQUEUES} times — parked as failed (sustained sub-repo lease contention)`,
              );
            }
            continue;
          }

          /*
          FNXC:Workspace 2026-08-15-04:22:
          A workspace finalize blocked after all repos landed is NOT merge success and is NOT
          retryable: the producer already parked it with task.error. Do not reset or consume
          mergeRetries, double-park it as failed, resolve a manual waiter with ok:true, or promote
          a branch group. Clear transient busy bookkeeping and surface the real blocked reason.
          */
          if (err instanceof WorkspaceFinalizeBlockedError) {
            runtimeLog.error(
              `${hasManualResolver ? "Manual" : "Auto"}-merge blocked for ${taskId}: ${err.reason}`,
            );
            await store.logEntry(taskId, `Workspace finalize blocked: ${err.reason}`, "WorkspaceFinalizeBlocked")
              .catch(() => undefined);
            if (hasManualResolver) {
              this.rejectMergeResolvers(taskId, err);
            }
            this.workspaceBusyReenqueues.delete(taskId);
            continue;
          }

          // FNXC:Workspace 2026-06-22-00:30 (Phase C U2, KTD3):
          // Workspace PARTIAL-LAND auto-retry-then-park (user decision). Unlike the R7
          // WorkspaceTaskMergeError above (a permanent config error that must NOT burn
          // retries), a partial land — repo A landed, repo B failed — is RETRYABLE: the
          // landed repos' `landedSha` is persisted, so a re-run of `landWorkspaceTask`
          // skips them and re-attempts only the failed repo (idempotent). So this CONSUMES
          // a `mergeRetry` and re-enqueues the merge with capped exponential backoff up to the
          // existing MAX (resolveMaxAutoMergeRetries), then OPERATOR-PARKS (status:"failed")
          // — reusing the unified shouldRetryAutoMergeConflict seam with skipAutoResolveCheck
          // (B6). Detect via `instanceof` (B7). Manual merges fall through to
          // rejectMergeResolvers at the hasManualResolver early-return below.
          if (err instanceof WorkspacePartialLandError && !hasManualResolver) {
            /*
            FNXC:Workspace 2026-06-22-09:30 (Phase C review B8 — clear stale busy quota on real outcome):
            Reaching a REAL partial land means the prior transient busy contention is over. The
            `workspaceBusyReenqueues` counter is otherwise only cleared on success or busy-cap
            exhaustion, so a few transient busy failures followed by a real partial land would leave
            a stale count — later UNRELATED contention would then resume from it and park the task
            early. Clear it here so each fresh contention episode gets the full busy budget.
            */
            this.workspaceBusyReenqueues.delete(taskId);
            const wsSettings = await store.getSettings().catch(() => null);
            const wsTask = await store.getTask(taskId).catch(() => null);
            /*
            FNXC:Workspace 2026-06-22-05:10 (Phase C review B1 — fail closed on getTask null):
            If getTask returns null (DB outage), we CANNOT read `mergeRetries`. Defaulting to 0
            would make `shouldRetry` always true while the increment updateTask also fails against
            the non-responsive DB → an indefinite setTimeout retry storm against a dead DB. FAIL
            CLOSED: do not schedule a retry. Attempt a best-effort park to `failed`; if that write
            also fails it throws away cleanly and the cooldown sweep (canMergeTask) will re-evaluate
            once the DB recovers, rather than hammering it on a tight timer.
            */
            if (!wsTask) {
              runtimeLog.error(
                `Auto-merge: ${taskId} workspace partial land but getTask failed (DB outage?) — failing closed, NOT scheduling a retry storm: ${errorMsg}`,
              );
              await store
                .logEntry(
                  taskId,
                  `Workspace partial land — task state unreadable (DB error); parking as failed instead of scheduling a retry storm: ${errorMsg}`,
                  "WorkspacePartialLand",
                )
                .catch(() => undefined);
              await store
                .updateTask(taskId, { status: "failed", error: errorMsg })
                .catch(() => undefined);
              continue;
            }
            const wsRetries = wsTask.mergeRetries ?? 0;
            const decision = shouldRetryAutoMergeConflict(
              wsRetries,
              wsSettings as { autoResolveConflicts?: boolean; maxAutoMergeRetries?: unknown } | null,
              { skipAutoResolveCheck: true },
            );
            await store
              .logEntry(taskId, `Workspace partial land: ${errorMsg}`, "WorkspacePartialLand")
              .catch(() => undefined);
            if (decision.shouldRetry) {
              /*
              FNXC:Workspace 2026-06-22-09:30 (Phase C review B9 — persist retry count BEFORE arming the timer):
              The retry-count write must succeed before we schedule the retry. A swallowed
              `.catch(() => undefined)` here armed the timer even when the `mergeRetries` increment
              never landed — so the next attempt re-read the OLD `mergeRetries` and could loop without
              consuming budget, defeating the fail-closed DB-outage guard above. FAIL CLOSED: if the
              write throws, park as failed (best-effort) and do NOT schedule a retry storm against a
              non-responsive DB; the cooldown sweep re-evaluates once the DB recovers.
              */
              try {
                await store.updateTask(taskId, { mergeRetries: decision.nextRetryCount, status: null });
              } catch (persistErr: unknown) {
                const pmsg = persistErr instanceof Error ? persistErr.message : String(persistErr);
                runtimeLog.error(
                  `Auto-merge: ${taskId} workspace partial land retry NOT scheduled — mergeRetries could not be persisted (DB outage?), failing closed instead of a retry storm: ${pmsg}`,
                );
                await store
                  .updateTask(taskId, { status: "failed", error: errorMsg })
                  .catch(() => undefined);
                continue;
              }
              // Capped exponential backoff (B5): cap at 60s so a tuned maxAutoMergeRetries doesn't
              // push the delay toward ~85 minutes at the ceiling.
              const delayMs = Math.min(5000 * Math.pow(2, wsRetries), 60_000);
              runtimeLog.log(
                `Workspace partial-land retry ${decision.nextRetryCount}/${decision.maxAutoMergeRetries} for ${taskId} in ${delayMs / 1000}s (re-runs skipping landed repos)`,
              );
              setTimeout(() => {
                if (!this.shuttingDown) this.internalEnqueueMerge(taskId);
              }, delayMs);
            } else {
              await store
                .updateTask(taskId, { status: "failed", mergeRetries: decision.maxAutoMergeRetries, error: errorMsg })
                .catch(() => undefined);
              await store
                .logEntry(
                  taskId,
                  `Workspace partial land exhausted ${decision.maxAutoMergeRetries} retries — parking as failed for operator intervention (landed repos remain landed locally): ${errorMsg}`,
                  "WorkspacePartialLand",
                )
                .catch(() => undefined);
              runtimeLog.error(
                `Auto-merge: ${taskId} workspace partial land exhausted ${decision.maxAutoMergeRetries} retries — parked as failed`,
              );
            }
            continue;
          }

          runtimeLog.error(`${hasManualResolver ? "Manual" : "Auto"}-merge failed for ${taskId}: ${errorMsg}`);

          // Surface every merge failure on the task log so the dashboard shows
          // *why* a merge didn't complete instead of silently looping.
          await store
            .logEntry(
              taskId,
              `${hasManualResolver ? "Manual" : "Auto"}-merge failed: ${errorMsg}`,
              err instanceof Error ? err.name : undefined,
            )
            .catch((logErr: unknown) => {
              runtimeLog.warn(
                `Auto-merge: failed to log merge-failure entry on ${taskId}: ${logErr instanceof Error ? logErr.message : String(logErr)}`,
              );
            });

          /*
          FNXC:RequiredPreMergeSteps 2026-08-22-22:40 (FN-9191 wedge):
          A merge door that refused ONLY because an enabled pre-merge gate has not reported yet
          is a NOT-YET answer, so it must not park the card. FN-9191: this sweep enqueued the
          card ~2s after `fn_task_done` and ~18s before the graph started its own Code Review
          node; the door refused correctly, the generic non-conflict branch below wrote
          `status:"failed"`, and when Code Review APPROVED two minutes later every remaining
          merge — including the graph's own merge node — died on `task is marked 'failed'`.

          Deferral semantics: no status write, no `mergeRetries` burn, no operator handoff. The
          card stays merge-eligible, and it cannot spin because `classifyMergeSweepAdmission` fences
          EVERY initiation on `gatesSatisfied` (2026-08-23-20:05, review finding #6) — the same
          unrun-gate condition that produced this deferral also refuses the next admission, at every
          door, until the gate actually reports. An earlier version fenced only the quiescent path,
          which left this re-enqueueing every sweep forever.

          FNXC:OwnerlessDeferralEscalation 2026-12-04-07:30 (RUFU-499):
          "It cannot spin" was true of the RETRY BUDGET and false of OWNERSHIP, and the measured card ran
          ~29 hours without either an owner or a trace. Two changes here, neither of which touches the
          not-yet semantics above:
          1. the per-attempt append becomes ONE bounded durable line per (card, missing-gate-set) episode
             through `logDiagnosticOnce` - the sentence the operator reads is unchanged in substance and
             now names the gates, which the parked `error` deliberately cannot;
          2. when the seed lane's own durable hold ledger is provably spent, the deferral escalates ONCE to
             a visible failed park ending in the canonical not-run sentence, which is the shape
             `classifyUnrunGatePark` + `isRecoverableUnrunGatePark` already admit and which the shipped
             withheld-repair notice then reports. Never on `autoMerge:false`, paused, soft-deleted,
             workspace-shaped, already-statused, or ledger-unspent cards.

          Why the 2026-10-01T09:50:36Z re-seed never started the gate (measured, not assumed): the seed
          DID land and installed a `runnable` continuation with no lease, and no lane ever claimed it. The
          card's own agent log holds its newest 2026-10-01 entry at 03:36:13.570Z (a reviewer `grep`) and
          its next entry at 2026-10-02T08:58:21.731Z, so no session of any lane ran for the whole window
          that contains the deferral loop; a claimed row always leaves a session start. A restart is
          excluded because the seed row and the deferral lines both kept arriving every ~7-9 min after it,
          and the retry-ladder reading is excluded because the row carried no `retryAfter` - which is
          precisely the abandoned-holder shape RUFU-490 later measured and bounded, and why THIS arm keys
          on that ledger rather than on elapsed time. Full evidence and the excluded candidates: the
          `reseed-diagnosis` document on this card.
          */
          if (err instanceof PreMergeStepsNotRunError) {
            await surfaceUnrunGateDeferral(store, taskId);
            if (hasManualResolver) {
              this.rejectMergeResolvers(taskId, err);
            }
            continue;
          }

          /*
          FNXC:SlaveLaneScope 2026-12-13-10:15 (RUFU-1452):
          A positively-known slave never lands a merge (divergent-main class, measured 2026-12-12 on
          WH-01/RUFU-1392: the slave merged against its own /workspace checkout). This is a WAIT,
          never a failure: no status write, no `error`, no `mergeRetries` burn, no terminal park —
          the card stays review-lane and status-null, the shape the OWNER engine's periodic merge
          sweep (`classifyMergeSweepAdmission`) re-admits against the owner's integration checkout.
          The History line is bounded per (card, window) so a repeated deferral cannot spam it, and
          a resolver request is rejected with the typed error so the graph rejection router
          classifies it through the existing wait arm (no `AUTO_MERGE_RETRY_REJECTED:` park).
          */
          if (err instanceof MergeDeferredToOwnerNodeError) {
            await logDiagnosticOnce(store, taskId, {
              action: `Merge deferred to owning node: ${taskId} — this engine runs with an installed slave scope; the project owner's engine merges this card against its integration checkout.`,
              outcome: "MergeDeferredToOwnerNode",
              dedupeKey: `merge-node-deferral:${taskId}`,
            }).catch(() => false);
            if (hasManualResolver) {
              this.rejectMergeResolvers(taskId, err);
            }
            continue;
          }

          // A manual policy-resume attempt must re-park through the same durable
          // handoff path; other manual merge failures still reject their caller.
          const isPolicyBlock = (err as { code?: unknown })?.code === "merge-blocked-by-policy";
          if (hasManualResolver && !isPolicyBlock) {
            this.rejectMergeResolvers(taskId, err instanceof Error ? err : new Error(errorMsg));
            continue;
          }

          const settingsOnErr = await store
            .getSettings()
            .catch(() => ({ autoResolveConflicts: true }));
          const maxAutoMergeRetriesOnErr = resolveMaxAutoMergeRetries(settingsOnErr as { maxAutoMergeRetries?: unknown });
          const taskOnErr = await store.getTask(taskId).catch(() => null);
          const mergeStrategyOnErr =
            this.options.getMergeStrategy?.(settingsOnErr as Settings) ?? "direct";
          /*
          FNXC:WorkflowLifecycleColumns 2026-07-30-21:40:
          "Did this task already land?" resolved from the task's OWN workflow, ONCE for this whole
          error path — the three checks below must agree with each other, and re-resolving per check
          is how two of them end up on different answers.

          All three ask `column === "done" && mergeDetails.mergeConfirmed`. That pair is the
          already-finalized fast path: the merge DID land, so the verification error being handled is
          post-finalize noise and the task must be left alone. Keyed on the literal, a renamed
          complete column made every one of them false, so a task that had genuinely merged took the
          bounce-back path instead — re-queued, retry-counted, and in the capped branch parked
          `failed` with a merge sitting on main. The visible symptom is a card that merged and then
          reports a verification failure it cannot recover from.

          `null` is deliberate and is NOT the same as "not complete": it means this board declares no
          complete lane, so the question is unanswerable. Each site below then falls through to the
          bounce path, which is the pre-existing behaviour for an unresolvable board — the fast path
          is an optimisation that may be skipped, never a claim that may be invented.
          */
          const completeColumnOnErr = (await resolveTaskLifecycleColumns(store, taskId).catch(() => undefined))?.complete ?? null;
          const isConfirmedLandedOnErr = (candidate: Task | null | undefined): boolean =>
            completeColumnOnErr !== null
            && candidate?.column === completeColumnOnErr
            && candidate.mergeDetails?.mergeConfirmed === true;

          // Deterministic verification failure: move back to in-progress
          const isVerificationError =
            err instanceof Error && err.name === "VerificationError" ||
            errorMsg.includes("Deterministic test verification failed") ||
            errorMsg.includes("Deterministic build verification failed");

          if (taskOnErr && isVerificationError) {
            const refreshedTaskOnVerificationError = await store.getTask(taskId).catch(() => null);
            if (isConfirmedLandedOnErr(refreshedTaskOnVerificationError)) {
              const commitSha = refreshedTaskOnVerificationError!.mergeDetails!.commitSha;
              const shortSha = typeof commitSha === "string" && commitSha.length > 0
                ? commitSha.slice(0, 8)
                : "unknown";
              const failedCommand = err instanceof VerificationError
                ? err.verificationResult?.testResult?.command ?? err.verificationResult?.buildResult?.command ?? null
                : null;
              const exitCode = err instanceof VerificationError
                ? err.verificationResult?.testResult?.exitCode ?? err.verificationResult?.buildResult?.exitCode ?? null
                : null;
              const errorTail = errorMsg.length > 200 ? `${errorMsg.slice(0, 200)}…` : errorMsg;
              const message = `[verification] post-finalize verification failed for already-on-main fast-path; no action (commit=${shortSha}, error=${errorTail})`;
              await store.logEntry(taskId, message, "VerificationError").catch(() => undefined);
              runtimeLog.log(`Auto-merge: ${taskId} ${message}`);
              const auditor = createRunAuditor(store, {
                runId: generateSyntheticRunId("auto-merge", taskId),
                agentId: "auto-merge",
                taskId,
                phase: "merge",
              });
              await auditor.database({
                type: "task:post-finalize-verification-no-op",
                target: taskId,
                metadata: {
                  taskId,
                  commitSha,
                  failedCommand,
                  exitCode,
                  errorTail,
                },
              }).catch(() => undefined);
              continue;
            }

            if (
              err instanceof VerificationError
              && err.verificationResult?.environmentFault?.kind === "missing-workspace-entry"
              && err.verificationResult.environmentFault.recovered === false
            ) {
              const packageName = err.verificationResult.environmentFault.packageName;
              const message = `${taskId}: verification failed with environment fault (missing-workspace-entry: ${packageName}) — leaving in-review for next sweep, not incrementing verificationFailureCount`;
              await store.logEntry(taskId, message, "VerificationError").catch(() => undefined);
              runtimeLog.log(`Auto-merge: ${message}`);
              continue;
            }

            const failedKind = errorMsg.includes("build verification") ? "build" : "test";
            const previousBounces = taskOnErr.verificationFailureCount ?? 0;
            const nextBounces = previousBounces + 1;
            const cap = ProjectEngine.MAX_VERIFICATION_FAILURE_BOUNCES;

            if (nextBounces >= cap) {
              /*
              FNXC:AutoMergeLifecycle 2026-07-26-00:00:
              Cap reached — stop bouncing the task. The task stays in in-review with status=failed
              and a descriptive `error` so a human can inspect. This used to also file an automated
              recovery follow-up card; that machinery was deleted because the card only restated
              context already on this task (the [verification] log entries carry the failing command
              and output). The park + error + log entry ARE the surface now, so the error text must
              stand on its own and must not point at a follow-up that will never exist.
              */
              try {
                const checkBeforeWrite = await store.getTask(taskId).catch(() => null);
                if (isConfirmedLandedOnErr(checkBeforeWrite)) {
                  const commitSha = checkBeforeWrite!.mergeDetails!.commitSha;
                  const shortSha = typeof commitSha === "string" && commitSha.length > 0
                    ? commitSha.slice(0, 8)
                    : "unknown";
                  const failedCommand = err instanceof VerificationError
                    ? err.verificationResult?.testResult?.command ?? err.verificationResult?.buildResult?.command ?? null
                    : null;
                  const exitCode = err instanceof VerificationError
                    ? err.verificationResult?.testResult?.exitCode ?? err.verificationResult?.buildResult?.exitCode ?? null
                    : null;
                  const errorTail = errorMsg.length > 200 ? `${errorMsg.slice(0, 200)}…` : errorMsg;
                  const message = `[verification] post-finalize VerificationError on already-done task — no action (commit=${shortSha}, cmd=${failedCommand ?? "unknown"}, exit=${exitCode ?? "unknown"}, error=${errorTail})`;
                  await store.logEntry(taskId, message, "VerificationError").catch(() => undefined);
                  runtimeLog.log(`Auto-merge: ${taskId} ${message}`);
                  const auditor = createRunAuditor(store, {
                    runId: generateSyntheticRunId("auto-merge", taskId),
                    agentId: "auto-merge",
                    taskId,
                    phase: "merge",
                  });
                  await auditor.database({
                    type: "task:post-finalize-verification-no-op",
                    target: taskId,
                    metadata: {
                      taskId,
                      commitSha,
                      failedCommand,
                      exitCode,
                      errorTail,
                    },
                  }).catch(() => undefined);
                  continue;
                }
                await store.updateTask(taskId, {
                  status: "failed",
                  verificationFailureCount: nextBounces,
                  error: `Deterministic ${failedKind} verification failed ${nextBounces}× — auto-merge giving up to avoid infinite retry loop. Likely a flaky test or an unrelated regression rather than a fix this task can produce on its own; see the most recent [verification] log entries on this task for the failing command and output.`,
                });
                await store.addTaskComment(
                  taskId,
                  `Auto-merge giving up after ${nextBounces} verification-failure bounces. ` +
                    `Review the most recent [verification] log entries on this task for the failing command and output, ` +
                    `then either fix the underlying issue or quarantine the flake.`,
                  "agent",
                  // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
                  { charsetOrigin: "engine-automation" },
                );
                await store.logEntry(
                  taskId,
                  `Auto-merge gave up after ${nextBounces} verification-failure bounces — task parked for human intervention`,
                  "VerificationError",
                );
                runtimeLog.warn(
                  `Auto-merge: ${taskId} hit verification-failure cap (${nextBounces}/${cap}) — failed task and parked for human intervention`,
                );
              } catch (parkErr) {
                runtimeLog.error(
                  `Auto-merge: failed to park ${taskId} after verification cap: ${parkErr instanceof Error ? parkErr.message : String(parkErr)}`,
                );
              }
              continue;
            }

            // Under cap — bounce back as before, but record the increment.
            try {
              const checkBeforeWrite = await store.getTask(taskId).catch(() => null);
              if (isConfirmedLandedOnErr(checkBeforeWrite)) {
                const commitSha = checkBeforeWrite!.mergeDetails!.commitSha;
                const shortSha = typeof commitSha === "string" && commitSha.length > 0
                  ? commitSha.slice(0, 8)
                  : "unknown";
                const failedCommand = err instanceof VerificationError
                  ? err.verificationResult?.testResult?.command ?? err.verificationResult?.buildResult?.command ?? null
                  : null;
                const exitCode = err instanceof VerificationError
                  ? err.verificationResult?.testResult?.exitCode ?? err.verificationResult?.buildResult?.exitCode ?? null
                  : null;
                const errorTail = errorMsg.length > 200 ? `${errorMsg.slice(0, 200)}…` : errorMsg;
                const message = `[verification] post-finalize VerificationError on already-done task — no action (commit=${shortSha}, cmd=${failedCommand ?? "unknown"}, exit=${exitCode ?? "unknown"}, error=${errorTail})`;
                await store.logEntry(taskId, message, "VerificationError").catch(() => undefined);
                runtimeLog.log(`Auto-merge: ${taskId} ${message}`);
                const auditor = createRunAuditor(store, {
                  runId: generateSyntheticRunId("auto-merge", taskId),
                  agentId: "auto-merge",
                  taskId,
                  phase: "merge",
                });
                await auditor.database({
                  type: "task:post-finalize-verification-no-op",
                  target: taskId,
                  metadata: {
                    taskId,
                    commitSha,
                    failedCommand,
                    exitCode,
                    errorTail,
                  },
                }).catch(() => undefined);
                continue;
              }
              await store.addTaskComment(
                taskId,
                `Deterministic ${failedKind} verification failed during merge (attempt ${nextBounces}/${cap}). ` +
                  `See the prior [verification] log entry for the truncated command output. ` +
                  `Please fix the failing ${failedKind} and push the update so the merge can retry.`,
                "agent",
                // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
                { charsetOrigin: "engine-automation" },
              );
              await store.updateTask(taskId, {
                status: "merging-fix",
                mergeRetries: 0,
                error: null,
                verificationFailureCount: nextBounces,
              });
              /* FNXC:WorkflowResolvedColumns 2026-07-30-21:40: census-invisible moveTask DESTINATION — a call argument, not a comparison. */
              await store.moveTask(taskId, await resolveWipTargetForTask(store, taskId));
              await store.logEntry(
                taskId,
                `Deterministic ${failedKind} verification failed (${nextBounces}/${cap}) — moved back to in-progress with status=merging-fix for remediation`,
              );
              runtimeLog.log(
                `Auto-merge: ${taskId} deterministic ${failedKind} verification failed (${nextBounces}/${cap}) — moved to in-progress with status=merging-fix`,
              );
            } catch {
              runtimeLog.error(
                `Auto-merge: failed to return ${taskId} to in-progress after verification failure`,
              );
            }
            continue;
          }

          if (mergeStrategyOnErr === "direct") {
            /*
            FNXC:AIMergeReviewRecovery 2026-08-20-02:02:
            An exhausted AI review is terminal operator work, not a git conflict.
            Its message includes reviewer prose, so classify the typed error before
            any text sniffing can turn a natural-language "conflicts" finding into
            a retry/bounce/cooldown livelock.
            */
            if (err instanceof AiMergeBlockedError) {
              try {
                await store.updateTask(taskId, {
                  status: "failed",
                  mergeRetries: maxAutoMergeRetriesOnErr,
                  error: `AI merge review blocked landing at ${taskOnErr?.aiMergeReviewReconciliation?.candidateSha ?? "the reviewed candidate"}: ${err.reasons.join("; ")}. Rebase/re-push, dismiss a finding with a reason, or land manually.`,
                });
                await store.logEntry(
                  taskId,
                  `AI merge review exhausted its corrective budget at ${taskOnErr?.aiMergeReviewReconciliation?.candidateSha ?? "the reviewed candidate"}; rebase/re-push, dismiss a finding with justification, or land manually (${Math.min(err.reasons.length, 8)} current blocking finding(s))`,
                  "AiMergeReviewBlocked",
                );
              } catch (recoveryErr) {
                runtimeLog.error(
                  `Auto-merge: failed to park ${taskId} after AI review block: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`,
                );
              }
              continue;
            }
            /*
            FNXC:AIMergeTipAdvance 2026-11-21-16:15 (RUFU-1100):
            The tip-advance ceiling is the SAME shape of terminal operator work as an exhausted AI
            review, and it is classified in this same typed-before-text arm for the same reason: its
            sentence names the integration branch and both tip SHAs, so any text sniffing after this
            point could read it as a conflict and bounce the card back for a re-rebase that will lose
            the same race again. The park spends the retry race exactly once, here, which is the only
            place cause (b) is ever allowed to touch `mergeRetries`; the rebuild path itself never does.
            A PR-strategy project keeps today's generic handling below, unchanged, because that lane owns
            its own retry budget and PR branch bookkeeping.
            */
            if (err instanceof AiMergeIntegrationTipAdvanceExhaustedError) {
              try {
                await store.updateTask(taskId, {
                  status: "failed",
                  mergeRetries: maxAutoMergeRetriesOnErr,
                  error: err.message,
                });
                await store.logEntry(
                  taskId,
                  `AI merge stopped after ${String(err.rebuildCount)} consecutive integration-tip rebuilds (limit ${String(err.ceiling)}): the branch could not be replayed onto a trunk that kept moving. Rebase or merge onto the current integration head and request merge again, or land it by hand.`,
                  "AiMergeTipAdvanceExhausted",
                );
              } catch (recoveryErr) {
                runtimeLog.error(
                  `Auto-merge: failed to park ${taskId} after tip-advance exhaustion: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`,
                );
              }
              continue;
            }
            const isConflictError =
              errorMsg.includes("conflict") || errorMsg.includes("Conflict");

            if (taskOnErr && isConflictError) {
              const currentRetries = taskOnErr.mergeRetries ?? 0;

              /*
               * FNXC:AutoMergeRetries 2026-06-17-04:20:
               * The conflict retry loop resolves maxAutoMergeRetries from settings on every caught merge failure so changed project policy affects the next retry/bounce decision without changing the historical default of 3.
               */
              // Use `currentRetries + 1 < MAX` (not `currentRetries < MAX`) so
              // the LAST retry's failure goes straight to the bounce code in
              // this same engine tick. The previous condition scheduled a
              // separate Nth setTimeout attempt — if the engine restarted
              // before that timer fired (common during dev), the task was
              // stranded with mergeRetries=MAX and only the cooldown sweep
              // could ever try again (silent loop).
              const retryDecision = shouldRetryAutoMergeConflict(currentRetries, settingsOnErr);
              if (retryDecision.shouldRetry) {
                const newRetryCount = retryDecision.nextRetryCount;
                await store.updateTask(taskId, { mergeRetries: newRetryCount, status: null });

                // Exponential backoff: 5s, 10s, 20s
                const delayMs = 5000 * Math.pow(2, currentRetries);
                runtimeLog.log(
                  `Auto-merge conflict retry ${newRetryCount}/${maxAutoMergeRetriesOnErr} for ${taskId} in ${delayMs / 1000}s`,
                );
                setTimeout(() => {
                  if (!this.shuttingDown) this.internalEnqueueMerge(taskId);
                }, delayMs);
              } else {
                // Conflict retries exhausted (or auto-resolve disabled).
                // Previous behavior: silently clear status, leaving the task in
                // in-review with mergeRetries=MAX. The 30-min cooldown sweep
                // would then reset retries and re-attempt the same impossible
                // merge forever, with no error surface for the user.
                //
                // New behavior: bounce the task back to in-progress so the
                // executor can rebase against the latest main and retry. Cap
                // bounces at MAX_MERGE_CONFLICT_BOUNCES — past that, park in
                // in-review with status=failed so a human can resolve the
                // conflict manually.
                //
                /*
                FNXC:AutoMergeLifecycle 2026-07-26-00:00:
                The park used to also file an automated recovery follow-up card (only when we capped
                on bounces, not when autoResolveConflicts was merely off). That machinery was deleted
                because the card restated facts already on this task: the `error`, the operator
                comment naming the branch to resolve, and the MergeConflictGiveUp log entry all carry
                the branch, the reason, and the last merge error. The park itself is the surface now.
                */
                const previousBounces = taskOnErr.mergeConflictBounceCount ?? 0;
                const nextBounces = previousBounces + 1;
                const bounceCap = ProjectEngine.MAX_MERGE_CONFLICT_BOUNCES;
                const autoResolveDisabled =
                  (settingsOnErr as Settings).autoResolveConflicts === false;

                if (autoResolveDisabled || nextBounces > bounceCap) {
                  // Park for human intervention.
                  const reason = autoResolveDisabled
                    ? "autoResolveConflicts is disabled"
                    : `merge-conflict bounce cap reached (${nextBounces - 1}/${bounceCap})`;
                  try {
                    await store.updateTask(taskId, {
                      status: "failed",
                      mergeRetries: maxAutoMergeRetriesOnErr,
                      error: `Auto-merge gave up: ${reason}. ${errorMsg}`,
                    });
                    await store.addTaskComment(
                      taskId,
                      `Auto-merge gave up after ${maxAutoMergeRetriesOnErr} conflict-resolution retries (${reason}). ` +
                        `Resolve the conflict on branch \`${taskOnErr.branch ?? "?"}\` manually, then unpause/retry.`,
                      "agent",
                      // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
                      { charsetOrigin: "engine-automation" },
                    );
                    await store.logEntry(
                      taskId,
                      `Auto-merge gave up after conflict retries exhausted (${reason}); task parked for human intervention`,
                      "MergeConflictGiveUp",
                    );
                  } catch (recoveryErr) {
                    runtimeLog.error(
                      `Auto-merge: failed to park ${taskId} after conflict-bounce cap: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`,
                    );
                  }
                } else {
                  // Bounce to in-progress for a fresh rebase + retry pass.
                  try {
                    await store.addTaskComment(
                      taskId,
                      `Auto-merge could not resolve conflicts within ${maxAutoMergeRetriesOnErr} retries (bounce ${nextBounces}/${bounceCap}). ` +
                        `Bouncing back to in-progress for a fresh rebase against main; the executor will re-run quality gates and re-attempt the merge.`,
                      "agent",
                      // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
                      { charsetOrigin: "engine-automation" },
                    );
                    await store.updateTask(taskId, {
                      status: null,
                      mergeRetries: 0,
                      error: null,
                      mergeConflictBounceCount: nextBounces,
                    });
                    /* FNXC:WorkflowResolvedColumns 2026-07-30-21:40: census-invisible moveTask DESTINATION — a call argument, not a comparison. */
                    await store.moveTask(taskId, await resolveWipTargetForTask(store, taskId));
                    await store.logEntry(
                      taskId,
                      `Auto-merge conflicts unresolved (${maxAutoMergeRetriesOnErr}/${maxAutoMergeRetriesOnErr}) — bounced to in-progress for re-rebase (bounce ${nextBounces}/${bounceCap})`,
                      "MergeConflictBounce",
                    );
                    runtimeLog.log(
                      `Auto-merge: ${taskId} conflict retries exhausted — bounced to in-progress (${nextBounces}/${bounceCap})`,
                    );
                  } catch (recoveryErr) {
                    runtimeLog.error(
                      `Auto-merge: failed to bounce ${taskId} after conflict exhaustion: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`,
                    );
                  }
                }
              }
            } else {
              // Non-conflict error — stop retrying until user intervenes.
              // Mark status=failed so the cooldown sweep won't silently
              // re-attempt; the catch-block-top logEntry already recorded the
              // failure on the task log.
              try {
                if (await this.maybeRetryTransientMerge(store, taskId, taskOnErr, errorMsg)) {
                  continue;
                }
                if (this.isTransientMergeRetryExhausted(taskOnErr, errorMsg)) {
                  const settings = await store.getSettings().catch(() => null);
                  const useMergeRequestContract = settings?.mergeRequestContractShadowEnabled === true;
                  if (useMergeRequestContract) {
                    const record = await store.getMergeRequestRecordAsync(taskId);
                    if (record && record.state !== "exhausted" && record.state !== "cancelled" && record.state !== "succeeded") {
                      if (record.state === "running") {
                        await store.transitionMergeRequestState(taskId, "retrying", {
                          attemptCount: record.attemptCount,
                          lastError: errorMsg,
                        });
                      }
                      const refreshed = await store.getMergeRequestRecordAsync(taskId);
                      if (refreshed && refreshed.state === "retrying") {
                        await store.transitionMergeRequestState(taskId, "exhausted", {
                          attemptCount: refreshed.attemptCount,
                          lastError: errorMsg,
                        });
                      }
                    }
                    await store.logEntry(
                      taskId,
                      `Auto-merge transient retries exhausted (${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}/${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}); marked merge request exhausted without column rebound: ${errorMsg}`,
                      "MergeTransientRetryExhausted",
                    );
                    continue;
                  }
                  await store.logEntry(
                    taskId,
                    `Auto-merge transient retries exhausted (${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}/${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}); parking task as failed: ${errorMsg}`,
                    "MergeTransientRetryExhausted",
                  );
                }
                /*
                FNXC:MergeLandedRefVerdict 2026-11-28-05:10 (RUFU-1112):
                THIS IS THE WRITE THAT MADE A DELIVERED CARD READ AS FAILED. RUFU-535 was finalized to its
                complete column at 14:18:34; a second merge pass then read the already-deleted task branch
                by name at 14:29:15, and this arm wrote `status:"failed"` plus git's raw `Needed a single
                revision` sentence onto the row — without moving it, so the card was `done` AND `failed`
                for over two hours with no sweep owning that shape (reclaimSelfOwnedBranchConflicts reads
                only hold/WIP/review lanes; reconcile-stale-acquisition-conflict refuses wrong-lane cards;
                reconcileTerminalBranchConflictParks needs pausedReason=branch-conflict-unrecoverable).

                The guard asks the one verdict the repo already owns, over three measured facts: the
                tri-state branch probe (absent is a proof, unknown is a holder), `classifyOwnedLandedEvidence`
                for STRUCTURAL attribution on the integration branch (no message matching, no fourth
                parser, no `rev-parse` presence test), and the card's own workflow complete-role column.
                Only all three together withhold the verdict, and each unreadable fact keeps this write
                exactly as it is today — the guard exists to stop a false failure and must never become a
                way to hide a real one (AC3). It writes no column and no status: a withheld verdict is not
                a completion claim, it is the absence of a false one.
                */
                const landedRefVerdictRoot = cwd;
                const landedRefVerdictDefaultBranch = await resolveIntegrationBranch(landedRefVerdictRoot, settingsOnErr as Settings).catch(() => null);
                const landedRefVerdictBranch = landedRefVerdictDefaultBranch
                  ? resolveTaskMergeTarget(taskOnErr ?? ({} as Task), { projectDefaultBranch: landedRefVerdictDefaultBranch }).branch
                  : taskOnErr?.baseBranch?.trim() || "main";
                const landedRefVerdict = await readLandedRefVanishedVerdict({
                  task: taskOnErr,
                  rootDir: landedRefVerdictRoot,
                  integrationBranch: landedRefVerdictBranch,
                  completeColumnId: completeColumnOnErr,
                  projectNamespace: resolveProjectNamespace(store),
                });
                if (landedRefVerdict.outcome === "landed-ref-vanished") {
                  await store.logEntry(
                    taskId,
                    `Auto-merge: the merge pass failed with: ${errorMsg} — that failure was NOT recorded, because the delivery is already proven on ${landedRefVerdictBranch} and this card's task branch is proven gone. No failure status was written and the card stays in ${taskOnErr?.column ?? "its current column"}.`,
                    "MergeLandedRefVerdictWithheld",
                  ).catch(() => undefined);
                  void emitBoundedRunAudit(store, {
                    taskId,
                    agentId: "merger",
                    runId: `merge-landed-ref-verdict:${taskId}`,
                    domain: "database",
                    mutationType: "merge:landed-ref-verdict-withheld",
                    target: taskId,
                    metadata: {
                      taskId,
                      outcome: "withheld" as const,
                      branchPresence: landedRefVerdict.facts.branchPresence,
                      landedEvidence: landedRefVerdict.facts.landedEvidence,
                      column: landedRefVerdict.facts.taskColumn,
                    },
                  });
                  continue;
                }
                await store.updateTask(taskId, {
                  status: "failed",
                  mergeRetries: maxAutoMergeRetriesOnErr,
                  error: errorMsg,
                });
                await store.logEntry(
                  taskId,
                  `Auto-merge failed with a non-conflict error and stopped retrying: ${errorMsg}`,
                  "MergeNonConflictFailure",
                );
              } catch (recoveryErr) {
                runtimeLog.error(
                  `Auto-merge: failed to update ${taskId} after non-conflict error: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`,
                );
              }
            }
          } else {
            /*
            FNXC:AutoMergeRetries 2026-08-09-03:02:
            PR failures have four mutually-exclusive dispositions: policy holds wait for
            an operator, transient ownership uses its separate counter, non-retryable gh
            outcomes park honestly, and only retryable failures consume mergeRetries.
            The atomic retry update timestamp is the durable backoff anchor because sweeps
            and restarts can outrun a timer; workflow custom fields reject engine metadata.
            */
            try {
              const classified = classifyGhError(err);
              const structuredCode = (err as { code?: unknown })?.code;
              const isStructuredNonRetryable = structuredCode === "merge-conflict"
                || structuredCode === "validation"
                || structuredCode === "permission"
                || structuredCode === "not-found"
                || structuredCode === "not-installed";
              const diagnosis = isPolicyBlock
                ? { ...classified, code: "merge-blocked-by-policy" as const, retryable: false }
                : isStructuredNonRetryable
                  ? { ...classified, code: structuredCode, retryable: false }
                  : classified;
              if (diagnosis.code === "merge-blocked-by-policy") {
                this.clearPrMergeRetryTimer(taskId);
                await store.updateTask(taskId, {
                  status: "awaiting-approval",
                  error: diagnosis.message,
                  awaitingApprovalReason: "merge-blocked-by-policy",
                });
                await store.logEntry(taskId, `Pull-request merge blocked by policy; awaiting operator resume: ${diagnosis.message}`, "MergePolicyBlocked");
                continue;
              }
              const structuredTransient = isStructuredTransientGhOutcome(diagnosis.code);
              if (await this.maybeRetryTransientMerge(store, taskId, taskOnErr, errorMsg, structuredTransient)) {
                continue;
              }
              /*
              FNXC:PullRequestMerge 2026-08-09-05:07:
              A transient failure has a separately owned retry budget. Structured
              GitHub transport results join the legacy text classifier here, so
              neither form can fall through and consume mergeRetries.
              */
              if (this.isTransientMergeRetryExhausted(taskOnErr, errorMsg, structuredTransient)) {
                this.clearPrMergeRetryTimer(taskId);
                // FNXC:PullRequestMerge 2026-08-09-04:18: The shadow merge-request
                // contract owns transient exhaustion independently of task status.
                // Keep its retrying -> exhausted transition intact; only non-shadow
                // tasks park failed, and neither path spends mergeRetries.
                const settings = await store.getSettings().catch(() => null);
                if (settings?.mergeRequestContractShadowEnabled === true) {
                  const record = await store.getMergeRequestRecordAsync(taskId);
                  if (record && record.state !== "exhausted" && record.state !== "cancelled" && record.state !== "succeeded") {
                    if (record.state === "running") {
                      await store.transitionMergeRequestState(taskId, "retrying", {
                        attemptCount: record.attemptCount,
                        lastError: errorMsg,
                      });
                    }
                    const refreshed = await store.getMergeRequestRecordAsync(taskId);
                    if (refreshed && refreshed.state === "retrying") {
                      await store.transitionMergeRequestState(taskId, "exhausted", {
                        attemptCount: refreshed.attemptCount,
                        lastError: errorMsg,
                      });
                    }
                  }
                  await store.logEntry(taskId, `Pull-request transient retries exhausted (${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}/${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}); marked merge request exhausted without consuming merge retries: ${errorMsg}`, "MergeTransientRetryExhausted");
                  continue;
                }
                await store.updateTask(taskId, {
                  status: "failed",
                  error: errorMsg,
                });
                await store.logEntry(taskId, `Pull-request transient retries exhausted (${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}/${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES}); task parked without consuming merge retries: ${errorMsg}`, "MergeTransientRetryExhausted");
                continue;
              }
              if (!diagnosis.retryable) {
                this.clearPrMergeRetryTimer(taskId);
                await store.updateTask(taskId, {
                  status: "failed",
                  error: diagnosis.message,
                });
                await store.logEntry(taskId, `Pull-request merge failed without retry (${diagnosis.code}): ${diagnosis.message}`, "MergeNonRetryableFailure");
                continue;
              }
              const currentRetries = taskOnErr?.mergeRetries ?? 0;
              const nextRetries = currentRetries + 1;
              if (nextRetries >= maxAutoMergeRetriesOnErr) {
                this.clearPrMergeRetryTimer(taskId);
                await store.updateTask(taskId, {
                  status: "failed",
                  mergeRetries: nextRetries,
                  error: errorMsg,
                });
                await store.logEntry(taskId, `Pull-request merge retries exhausted after ${nextRetries}/${maxAutoMergeRetriesOnErr} actual failures: ${errorMsg}`, "MergeRetriesExhausted");
                continue;
              }
              const delayMs = PR_MERGE_RETRY_BACKOFF_BASE_MS * Math.pow(2, currentRetries);
              /*
              FNXC:AutoMergeRetries 2026-08-09-03:11:
              The retry log must precede the atomic retry patch. `updatedAt` on
              that patch is the durable not-before anchor; logging afterwards can
              advance it past the timer deadline and make the queue reject its own
              scheduled retry as still early.
              */
              await store.logEntry(taskId, `Pull-request merge retry ${nextRetries}/${maxAutoMergeRetriesOnErr} scheduled in ${delayMs / 1000}s: ${errorMsg}`, "MergeRetry");
              await store.updateTask(taskId, {
                mergeRetries: nextRetries,
                status: null,
                error: null,
              });
              this.schedulePrMergeRetry(taskId, Date.now() + delayMs);
            } catch (recoveryErr) {
              runtimeLog.error(
                `Auto-merge: failed to update ${taskId} after merge strategy error: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}`,
              );
            }
          }
        } finally {
          // A selected queue entry can fail eligibility before reaching rawMerge.
          // Return its coordinator reservation rather than pinning a top-level slot.
          if (this.coordinatorAdmittedMergeTaskIds.delete(taskId)) {
            projectAdmissionCoordinator.releaseReservation(taskId);
          }
          this.clearActiveMergeClaim(taskId);
          this.mergeAbortController = null;
          this.clearMergeActive(taskId);
          // If a manual merge was requested while this task was already in-flight,
          // the waiter(s) were set but not consumed above. Resolve them now.
          if (this.hasMergeResolvers(taskId)) {
            const finalTask = await store.getTask(taskId).catch(() => null);
            /*
            FNXC:WorkflowLifecycleColumns 2026-07-30-21:40:
            The `merged` a manual-merge caller awaits, resolved from the task's own workflow. On a
            renamed board `column === "done"` was false for a card that HAD merged, so `fn task merge`
            and the dashboard's merge button reported failure on a successful merge — the merge is
            already committed at this point, so the report is the only thing that was wrong.

            An unresolvable complete lane yields `false`, matching the pre-existing answer for a board
            this code cannot read. `false` is the safe direction: it under-claims a merge that
            happened rather than claiming one that did not.
            */
            const finalCompleteColumn = (await resolveTaskLifecycleColumns(store, taskId).catch(() => undefined))?.complete;
            this.resolveMergeResolvers(taskId, {
              task: finalTask!,
              branch: finalTask?.branch ?? "",
              merged: finalCompleteColumn !== undefined && finalTask?.column === finalCompleteColumn,
              worktreeRemoved: false,
              branchDeleted: false,
            } as MergeResult);
          }
        }
      }
    } finally {
      // RUFU-593: the guard is released by `runGuardedPass`'s own exit, generation-checked. The drain
      // body keeps its `finally` for the lane state it owns and nothing else.
    }
  }

  private isTransientMergeRetryExhausted(
    task: Task | null,
    errorMsg: string,
    structuredTransient = false,
  ): boolean {
    if (!task || (!structuredTransient && !isTransientError(errorMsg) && classifyTransientMergeError(errorMsg) === null)) {
      return false;
    }
    const current = task.mergeTransientRetryCount ?? 0;
    return current >= ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES;
  }

  private async maybeRetryTransientMerge(
    store: TaskStore,
    taskId: string,
    taskOnErr: Task | null,
    errorMsg: string,
    structuredTransient = false,
  ): Promise<boolean> {
    if (!taskOnErr || (!structuredTransient && !isTransientError(errorMsg) && classifyTransientMergeError(errorMsg) === null)) {
      return false;
    }

    const currentRetries = taskOnErr.mergeTransientRetryCount ?? 0;
    if (currentRetries >= ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES) {
      return false;
    }

    const nextRetryCount = currentRetries + 1;
    const delayMs = 5000 * Math.pow(2, currentRetries);
    const settings = await store.getSettings().catch(() => null);
    const useMergeRequestContract = settings?.mergeRequestContractShadowEnabled === true;
    if (useMergeRequestContract) {
      const record = await store.getMergeRequestRecordAsync(taskId);
      if (record && record.state !== "manual-required" && record.state !== "cancelled" && record.state !== "succeeded" && record.state !== "exhausted") {
        if (record.state === "running") {
          await store.transitionMergeRequestState(taskId, "retrying", {
            attemptCount: nextRetryCount,
            lastError: errorMsg,
          });
        }
        if ((await store.getMergeRequestRecordAsync(taskId))?.state === "retrying") {
          await store.transitionMergeRequestState(taskId, "queued", {
            attemptCount: nextRetryCount,
            lastError: errorMsg,
          });
        }
      }
    }
    await store.updateTask(taskId, {
      mergeTransientRetryCount: nextRetryCount,
      status: null,
    });
    await store.logEntry(
      taskId,
      `Auto-merge transient retry ${nextRetryCount}/${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES} scheduled in ${delayMs / 1000}s: ${errorMsg}`,
      "MergeTransientRetry",
    );
    runtimeLog.log(
      `Auto-merge transient retry ${nextRetryCount}/${ProjectEngine.MAX_AUTO_MERGE_TRANSIENT_RETRIES} for ${taskId} in ${delayMs / 1000}s`,
    );
    setTimeout(() => {
      if (!this.shuttingDown) this.internalEnqueueMerge(taskId);
    }, delayMs);
    return true;
  }

  private wireAutoMerge(store: TaskStore, _cwd: string): void {
    this.taskMovedHandler = async ({ task, to }: { task: Task; to: string }) => {
      const handoffLifecycleColumns = await resolveTaskLifecycleColumns(store, task.id);
      const handoffReviewColumn = handoffLifecycleColumns?.review ?? "in-review";
      /*
      FNXC:MergeInFlightRevoke 2026-08-26-13:05:
      A SUCCESSFUL merge moves its own card to the complete lane, and that move must not read as the
      card abandoning the merge.

      This is the column half of the defect FN-184 fixed for the status half, in this same file:
      "this fence re-reads the task from the store, so by construction it observes the `status:
      \"merging\"` stamp `runAiMerge` wrote for THIS merge — without neutralization the fence revokes
      the very merge it is guarding". The status was neutralized; the column was not.

      Measured on a live multi-repository card: `all 2 sub-repo(s) landed — task → done` at
      19:58:00.762 was immediately followed by `Aborting active merge (left-review-lane-during-merge)`.
      Both repositories were already on the integration branch, so the abort cancelled nothing — but
      it tore down the merge primitive after the fact, which is why the card's journal carried
      `Workflow node merge requested merge` twice, 132ms apart, for one merge. The same fence firing a
      few hundred milliseconds earlier would abort a merge that is genuinely mid-flight.

      The guard's real subject is a card the GRAPH pulled BACK — a REVISE returning it to
      implementation — which must take ownership away from an in-flight merge. Reaching the terminal
      lane is the opposite: it is the merge's own completion.
      */
      const handoffCompleteColumns = new Set<string>(["done"]);
      if (handoffLifecycleColumns?.complete) handoffCompleteColumns.add(handoffLifecycleColumns.complete);
      /*
      FNXC:MergeInFlightRevoke 2026-08-23-07:24:
      FN-180 requires an active merge to lose ownership as soon as its card leaves
      the resolved review lane. This is a cancellation, not a failure: preserve the
      branch and worktree so the graph can route the task through its current gate.
      */
      if (this.activeMergeTaskId === task.id && to !== handoffReviewColumn && !handoffCompleteColumns.has(to)) {
        this.mergeQueue = this.mergeQueue.filter((queuedTaskId) => queuedTaskId !== task.id);
        this.abortActiveMerge(task.id, "left-review-lane-during-merge");
        return;
      }
      /*
      FNXC:WorkflowLifecycleColumns 2026-08-01-19:20 (fleet): ONE snapshot for the handoff and its
      post-grace recheck below. The two are halves of one decision — "did this card just enter the merge
      lane, and is it still there?" — and with the literal neither half fired on a renamed board, so
      auto-merge was never handed a card at all.
      */
      if (to !== handoffReviewColumn) return;
      if (task.paused) return;
      if (this.options.getTaskMergeBlocker?.(task, { reviewColumns: new Set([handoffReviewColumn]) })) return;

      // Grace period before handing off to the merger. The executor's finally
      // block (session disposal, child-agent termination, in-flight reviewer
      // teardown) runs *after* the moveTask("in-review") that fires this
      // event. Without a delay, the merger's session can start emitting logs
      // while the executor is still cleaning up — observed in FN-2910 as
      // overlapping [reviewer]/[merger] log streams. The delay is also a
      // belt-and-braces guard against any in-flight reviewer that the
      // executor spawned just before transitioning.
      setTimeout(async () => {
        try {
          // Re-validate eligibility after the grace period — the task may
          // have been paused, moved, or had its merge blocked.
          const latestTask = await store.getTask(task.id).catch(() => null);
          if (!latestTask) {
            runtimeLog.warn(`Auto-merge handoff (${task.id}): task disappeared during grace period`);
            return;
          }
          if (latestTask.column !== handoffReviewColumn) {
            runtimeLog.log(`Auto-merge handoff (${task.id}) skipped: column changed to ${latestTask.column}`);
            return;
          }
          if (latestTask.paused) {
            runtimeLog.log(`Auto-merge handoff (${task.id}) skipped: task paused`);
            return;
          }
          const blockerReason = this.options.getTaskMergeBlocker?.(latestTask, {
            reviewColumns: new Set([handoffReviewColumn]),
          });
          if (blockerReason) {
            runtimeLog.log(`Auto-merge handoff (${task.id}) skipped: ${blockerReason}`);
            return;
          }
          const settings = await store.getSettings();
          if (settings.globalPause || settings.enginePaused) {
            runtimeLog.log(`Auto-merge handoff (${task.id}) skipped: ${settings.globalPause ? "globalPause" : "enginePaused"} active`);
            return;
          }
          if (!(await this.allowInReviewMergeProcessing(latestTask, settings, store))) {
            runtimeLog.log(`Auto-merge handoff (${task.id}) skipped: autoMerge disabled`);
            return;
          }
          // Belt-and-braces: eager handoff still clears a stale mergeActive
          // entry before enqueue so freshly completed review tasks do not wait
          // for a later queue reconciliation pass before their merge starts.
          if (
            this.mergeActive.has(task.id) &&
            !this.mergeQueue.includes(task.id) &&
            this.activeMergeTaskId !== task.id
          ) {
            runtimeLog.warn(`Auto-merge handoff (${task.id}): clearing stale mergeActive before enqueue`);
            this.clearMergeActive(task.id);
          }
          /*
          FNXC:MergeAuthority 2026-08-23-20:05 (review finding #1 — THE FASTER DOOR):
          This handoff, not the 15s sweep, is the door FN-9191 actually came through: it fires
          MERGE_HANDOFF_GRACE_MS (300ms) after the card enters the review column, which matches that
          task's "merge attempted ~2s after fn_task_done" far better than any sweep tick. Gating only
          `enqueueEligibleInReviewTasks` would have left the faster path wide open — the graph would
          still not be the single merge authority. Its pre-existing `options.getTaskMergeBlocker`
          check is the RESULT-ROWS-ONLY blocker that cannot see a gate which has not started.
          */
          const handoffAdmission = await this.classifyMergeSweepCandidate(latestTask, new Map(), undefined, { ignoreOwnMergePipeline: true });
          if (!handoffAdmission.admit) {
            runtimeLog.log(`Auto-merge handoff (${task.id}) skipped: ${handoffAdmission.reason} (graph owns the merge decision)`);
            return;
          }
          this.internalEnqueueMerge(task.id);
        } catch (err: unknown) {
          runtimeLog.warn(
            `Auto-merge handoff (${task.id}) failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }, MERGE_HANDOFF_GRACE_MS);
    };
    store.on("task:moved", this.taskMovedHandler);
  }

  private wireAutostashOrphanRecovery(store: TaskStore): void {
    this.autostashOrphansHandler = async ({ records }: { rootDir: string; records: AutostashOrphanRecord[] }) => {
      const liveRecords = records.filter((record) => record.classification === "live");
      for (const record of liveRecords) {
        const parentTaskId = record.sourceTaskId;
        if (!parentTaskId) continue;
        try {
          const sourcePhase = record.sourcePhase ?? "unknown";
          const shortSha = record.sha.slice(0, 7);
          const detectedBy = record.detectedByTaskId ?? "merge sweep";

          /*
          FNXC:AutostashRecovery 2026-07-26-00:00:
          A `live`-classified autostash orphan is a merger stash that still holds REAL UNCOMMITTED
          WORK stranded by a merge pass. This used to file an automated recovery follow-up card via
          the shared follow-up engine; that engine was deleted, but unlike the verification-cap and
          merge-conflict paths this site has NO parked parent to carry the notice — the parent task
          may already be `done` and merged, so if we say nothing here the stash becomes invisible and
          the work is silently lost. So the card is replaced by a durable log entry AND an operator
          comment on the parent, both of which must keep every fact the old description carried:
          the sha, the detecting task, the source phase, and above all `record.label` — that stash
          label is the handle `git stash` recovery needs, so it must never be dropped from the
          message or truncated. A comment (not only a log entry) because the parent may be closed and
          the log is not what an operator reads on a done card.
          */
          await store.logEntry(
            parentTaskId,
            `Auto-detected live autostash orphan ${shortSha} holding uncommitted work — preserved for manual recovery (stash label: ${record.label})`,
            `detectedBy=${record.detectedByTaskId ?? "unknown"}; phase=${sourcePhase}; stash=${record.label}`,
          ).catch(() => undefined);

          await store.addTaskComment(
            parentTaskId,
            `Preserved merger autostash leftover from this task (${shortSha}) still holds uncommitted work. ` +
              `Detected by ${detectedBy} during ${sourcePhase}. ` +
              `Stash label: \`${record.label}\` — recover it via stash-recovery before dropping the stash.`,
            "agent",
            // FNXC:StoredTextCharset 2026-12-15-14:05 (RUFU-1098): engine lifecycle notice — REPORT, never refuse.
            { charsetOrigin: "engine-automation" },
          ).catch(() => undefined);

          const auditor = createRunAuditor(store, {
            runId: generateSyntheticRunId("auto-merge", parentTaskId),
            agentId: "auto-merge",
            taskId: parentTaskId,
            phase: "merge",
          });
          await auditor.database({
            type: "task:autostash-orphan-live-detected",
            target: parentTaskId,
            metadata: {
              taskId: parentTaskId,
              sha: record.sha,
              stashLabel: record.label,
              detectedByTaskId: record.detectedByTaskId ?? null,
              sourcePhase,
            },
          }).catch(() => undefined);
        } catch (err: unknown) {
          runtimeLog.warn(`Autostash orphan recovery notice failed for ${parentTaskId}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    };

    store.on("merger:autostashOrphans", this.autostashOrphansHandler as any);
  }

  private wireTaskPauseMergeInterruption(store: TaskStore): void {
    this.taskUpdatedHandler = async (task: Task) => {
      /* FNXC:WorkflowLifecycleColumns 2026-08-01-19:25 (fleet): on a renamed board this dropped EVERY card
         from the paused-review set on its next update, so a merge paused mid-flight was never interrupted. */
      const taskReviewColumn = (await resolveTaskLifecycleColumns(store, task.id))?.review ?? "in-review";
      if (task.column !== taskReviewColumn) {
        this.pausedReviewTaskIds.delete(task.id);
        return;
      }

      /*
      FNXC:MergeInFlightRevoke 2026-08-24-04:35:
      FN-184: read the blocker against a VERDICT view, not the raw row. `runAiMerge` stamps
      `status:"merging"` on the task it is merging (merger.ts), that write emits `task:updated`,
      and `merging`/`merging-pr` are members of HARD_BLOCKING_TASK_STATUSES — so the unoptioned
      `getTaskMergeBlocker` the CLI entry points wire (daemon/dashboard/serve) reported the merge's
      OWN execution bookkeeping as a blocking verdict. The merge aborted itself within the same
      second, the drain catch cleared the stamp, and the periodic sweep re-admitted the task every
      `pollIntervalMs` forever. The abort branch deliberately spends no `mergeRetries` (a lost gate
      is a deferral, not a failure), which removed the only bound on that loop: nothing merged, on
      any project, and the card was never parked.
      This engine OWNS the merge it is asking about, so a merge-active stamp on that task is by
      definition its own writing and can never be a reviewer verdict. Neutralize only that field,
      only for the owned task. Genuine verdicts still abort: failed/pending pre-merge step results,
      `paused`, and non-merge blocking statuses (`needs-replan`, `queued`, ...) all survive the view
      untouched, and a merge-active stamp on a DIFFERENT task is never reached by this branch.
      Do NOT widen this to MERGE_CONFIRMED_TRANSIENT_STATUSES: that set also clears `queued`, a
      scheduler status this handler must keep honoring.
      */
      const mergeVerdictView: Task = isMergeActiveStatus(task.status) ? { ...task, status: undefined } : task;
      if (this.activeMergeTaskId === task.id && this.options.getTaskMergeBlocker?.(mergeVerdictView)) {
        /*
        FNXC:MergeInFlightRevoke 2026-08-23-07:24:
        A persisted blocking review result closes a merge already in flight. The
        worker's later ref-advance fence remains authoritative; this prompt abort
        releases the single-flight lane without parking the card as failed.
        */
        this.mergeQueue = this.mergeQueue.filter((queuedTaskId) => queuedTaskId !== task.id);
        this.abortActiveMerge(task.id, "blocking-pre-merge-verdict-during-merge");
        return;
      }

      if (task.paused) {
        this.pausedReviewTaskIds.add(task.id);

        const queueLengthBefore = this.mergeQueue.length;
        this.mergeQueue = this.mergeQueue.filter((queuedTaskId) => queuedTaskId !== task.id);
        const removedFromQueue = this.mergeQueue.length !== queueLengthBefore;

        if (removedFromQueue) {
          this.clearMergeActive(task.id);
          runtimeLog.log(`Paused in-review task removed from merge queue: ${task.id}`);
        }

        if (this.activeMergeTaskId !== task.id) {
          return;
        }

        /*
        FNXC:MergeQueue 2026-07-15-09:41:
        Pause of the active merge must free the single-flight lane the same way soft-delete does. Abort + dispose alone left activeMergeTaskId set and, when the agent ignored abort, drainMergeQueue wedged with mergeRunning=true (no merging badge on any card). Clear identity now; raceMergeWithAbort rejects the parked await so the drain finally settles and later enqueues can start.
        */
        this.abortActiveMerge(task.id, "task-paused");
        return;
      }

      const wasPaused = this.pausedReviewTaskIds.delete(task.id);
      if (!wasPaused) {
        return;
      }

      try {
        const settings = await store.getSettings();
        if (settings.globalPause || settings.enginePaused || !(await this.allowInReviewMergeProcessing(task, settings, store))) {
          return;
        }
        if (this.options.getTaskMergeBlocker?.(task, { reviewColumns: new Set([taskReviewColumn]) })) {
          return;
        }

        /* FNXC:MergeAuthority 2026-08-23-20:05 (review finding #9): same authority proof as the
           sweep and the column-entry handoff — unpausing resumes a card, it does not authorize a
           merge the graph never reached. The periodic sweep picks it up once the graph does. */
        const unpauseAdmission = await this.classifyMergeSweepCandidate(task, new Map(), undefined, { ignoreOwnMergePipeline: true });
        if (!unpauseAdmission.admit) {
          runtimeLog.log(`In-review unpause: ${task.id} not re-enqueued: ${unpauseAdmission.reason} (graph owns the merge decision)`);
          return;
        }
        runtimeLog.log(`Unpaused in-review task re-enqueued for auto-merge: ${task.id}`);
        this.internalEnqueueMerge(task.id);
      } catch (err: unknown) {
        runtimeLog.warn(
          `In-review unpause: failed to re-enqueue ${task.id} for auto-merge: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    this.taskDeletedHandler = (task: Task) => {
      this.pausedReviewTaskIds.delete(task.id);
      this.mergeSweepHoldReasons.delete(task.id);

      const queueLengthBefore = this.mergeQueue.length;
      this.mergeQueue = this.mergeQueue.filter((queuedTaskId) => queuedTaskId !== task.id);
      const removedFromQueue = this.mergeQueue.length !== queueLengthBefore;

      if (removedFromQueue) {
        if (this.activeMergeTaskId !== task.id) {
          this.clearMergeActive(task.id);
        }
        runtimeLog.log(`Soft-deleted task removed from merge queue: ${task.id}`);
      }

      if (this.activeMergeTaskId !== task.id) {
        return;
      }

      this.abortActiveMerge(task.id, "task-soft-deleted");
    };

    store.on("task:updated", this.taskUpdatedHandler);
    store.on("task:deleted", this.taskDeletedHandler);
  }

  /**
   * Clear crash-leftover merging statuses so manual merge is unblocked.
   * Unconditional (not gated on autoMerge). Safe to run on the critical path.
   */
  /*
  FNXC:WorkflowLifecycleColumns 2026-08-01-00:20:
  ONE lane-aware read for this class's six `listTasks({ column: "<literal>" })` sites.

  `listTasks`' `column` option filters in the STORE, so on a board whose lanes are renamed each of
  those reads returned an EMPTY array and the machinery behind it did nothing. The census cannot see
  any of them — it scores comparisons, and a query filter is not a comparison — so this file reads as
  fully converted (0 column guards) while the whole auto-merge path was inert on a custom board:

    - `clearStaleMergingStatuses` never cleared a crash-leftover `merging` status, so MANUAL MERGE
      stayed blocked after an engine crash — the one that costs an operator directly;
    - the three `enqueueEligibleInReviewTasks` feeds never enqueued anything, so auto-merge never ran;
    - the legacy auto-merge stamp advisory never warned;
    - the planner overseer never saw an in-progress or in-review card.

  Project-level resolution, because a read has no task in hand to resolve from, and the legacy ids are
  always unioned so a board mid-rename still finds rows stored under the old ones. Deduped by id
  because one column can carry two roles.
  */
  /*
  FNXC:ListTasksDeriveOptOut 2026-09-08-23:08 (RUFU-201 — lane-role board reads):
  Per-consumer audit of the rows this helper returns, since four engine lanes share them:
  `emitLegacyAutoMergeStampAdvisory` reads id, autoMerge, autoMergeProvenance;
  `pollPlannerOverseer` reads id, column, status, prInfo, reviewState, paused, pausedReason,
  workflowTransitionNotification, updatedAt, columnMovedAt, plannerOversightLevel (its
  `resolveTaskColumnFlags` is typed `Pick<Task, "id" | "column">` and `OverseerTaskRef` is a Pick of
  persisted fields); `clearStaleMergingStatuses` reads id and status — and since
  FNXC:ManualMergeDeadlock no longer shares this helper at all, because it must see EVERY live lane rather
  than the review roles; the merge-enqueue feeds go
  through `enqueueEligibleInReviewTasks`, which reads id, paused, column, status, error, steps,
  workflowStepResults, enabledWorkflowSteps, mergeRetries, mergeDetails, updatedAt, repositoryScope,
  branchContext, autoMerge, autoMergeProvenance. (It no longer reads `log`: RUFU-635 moved the
  verification-failure evidence behind `hasAutoHealableVerificationBufferFailure` into the projected
  marker signal.) Review/WIP lanes are always resolved by id
  through `resolveTaskLifecycleColumns`, never taken off a row field, and greps for the derived badge
  fields over this file return nothing — so `derive: false` cannot lose a signal here.

  FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6):
  The two retention reasons that used to sit here are both retired, and neither was ever true of the
  code below it after RUFU-584 inverted the default:
  - "stays NON-SLIM because the auto-heal predicate inspects `task.log`": the predicate answers from
    the projected verification signal now. The single-row merge-queue DRAIN still hydrates per task and
    computes the kind through the retained `verificationFailureKindOfLog` helper over its hydrated log,
    but that is a single-row fetch, not this lane read, and its verdicts are byte-identical.
  - "deliberately does NOT take `excludeLog: true`": this read HAS taken it since RUFU-584
    (`const excludeLog = opts.includeLog !== true;` — log-free by default, zero callers opt back in,
    pinned by `lane-role-read-log-projection.test.ts`). The RUFU-615/RUFU-756 blocks below are kept as
    the measurement record they are, with the stale present-tense claims corrected in place.

  Stays NON-SLIM (the shape claim, which IS still true): slim would re-sync `steps` from PROMPT.md, and
  a card with empty persisted steps would gain parsed steps and could newly trip the "task has
  incomplete steps" merge blocker. The log column is what the read drops, not the steps.

  FNXC:TaskLogProjections 2026-10-10-20:15 (RUFU-615): and it deliberately does NOT take
  `excludeLog: true`. That option is now cheap and correct for every consumer that only needs the five
  log-derived figures, because they are read from `timing_total_ms` + `log_recent` — but this lane read
  feeds a consumer that pattern-matches the log's CONTENT (a verification-failure reason in the trailing
  entries), which no bounded envelope carries. Dropping the column here would trade a milliseconds
  saving for an auto-heal that silently stops happening, which is the failure mode this task exists to
  remove. Consumers like this one are why `excludeLog` stays opt-in per call site.

  FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6) — SUPERSEDED IN PLACE:
  every sentence above this line was false of the code it describes ever since RUFU-584 inverted the
  default (this read has been log-free since; zero callers opt back in), and the last true content —
  the log-CONTENT consumer — moved to the projected marker signal in RUFU-635. Kept as the record of
  what RUFU-615 believed at the time; the operative shape is `excludeLog = opts.includeLog !== true`.
  */
  /*
  FNXC:LaneRoleReadLogProjection 2026-11-05-16:50 (RUFU-756, measured on the deployed board):
  The heap pile behind the ~2-hourly dashboard restarts is string text, not objects: a snapshot taken
  AT the ceiling (96.2M nodes, 19.72 GiB of self_size) held 16.0 GiB of `string` nodes — 81 % of the
  live heap — generated from only 102 MiB of unique text. The board's whole text payload is 154 MiB
  and `log` alone is 139 MiB of it (90 %), so the heap was carrying roughly 90 simultaneous full
  materialisations of the board's text (three independent estimates of the multiplicity: 86x by
  occurrences, 104x by bytes, 121x by one sentence's node count).

  This reader was the supply for the hottest of those materialisations: `listTasks({ column, derive:
  false })` selects every wide column, and it is called per COLUMN, twice per pass, every 45 s, from
  `pollPlannerOverseer` — inside a process that hosts one ProjectEngine+TaskStore per project.

  `excludeLog` is therefore an opt-IN per consumer rather than a default: the merge-buffer lane-role
  consumer pattern-matches log CONTENT, so narrowing it here would silently break it. A consumer that
  provably never reads the column is what opts in, and the proof for the overseer sweep is that no
  file under `engine/src/overseer`, `engine/src/planner`, or `core/src/planner` touches `task.log`.

  FNXC:TaskLogProjections 2026-12-16-21:30 (RUFU-635 Step 6) — SUPERSEDED IN PLACE:
  the "opt-IN rather than a default" sentence describes RUFU-756's design, and RUFU-584 inverted it two
  days later (this read is log-free by default). The "merge-buffer lane-role consumer pattern-matches
  log CONTENT" claim was already false of the enqueue consumers when it was written (the RUFU-584
  block below enumerates them with zero log reads), and the one predicate that did match log content
  moved to the projected marker signal in RUFU-635. Kept as the measurement record; the operative
  shape is `excludeLog = opts.includeLog !== true`.
  */
    /*
    FNXC:LaneRoleReadLogProjection 2026-11-06-01:34 (RUFU-584):
    The DEFAULT is now the cheap shape and a consumer must ask for `log` by name. RUFU-756 made the
    projection opt-in; this inverts it, because the opt-in turned out to be requested by exactly one of
    five consumers while the default was paid by all of them.

    Measured on production, two independent ways. Read attribution (`store:read-attribution-window`,
    decoded stacks): `_ProjectEngine.listTasksInLaneRoles` is 71 % of this process's `listTasks` samples
    over the current lifetime and 65 % over the whole log — the single most frequent whole-board reader.
    The allocation sampler then names what that read costs: `listTasksImpl -> rowToTask` is 62 % of all
    allocation in a 90 s sampling window, and `fromJson` + `parse` inside it is 214 of those 457 MiB, so
    roughly two fifths of the process's entire allocation is parsing this table's JSON columns — of which
    `log` is 139.1 of 154 MiB of board text, 90 %.

    The safety half is the enumeration, not the volume. Every consumer of the log-bearing shape was read
    to its closing brace and pattern-matched for `.log`: `resumeAfterUnpauseAndSweepInReview` (59 lines),
    `enqueueEligibleInReviewTasks` (84 lines, the actual sink of the read at 7180), `startupMergeEnqueue`,
    `scheduleMergeRetry`, `emitLegacyAutoMergeStampAdvisory` — zero reads each, alongside the overseer
    sweep proven the same way in RUFU-756. A consumer that never reads the column cannot notice its
    absence, which is what makes the narrowing safe and also what makes it invisible to behavioural
    tests, so `lane-role-read-log-projection.test.ts` pins the shape and the empty opt-in list.
    */
  /*
  FNXC:LaneRoleReadCommentProjection 2026-11-07-09:13 (RUFU-871):
  This read is the process's hottest whole-board reader (read attribution: 71 % of `listTasks` samples), and
  the heap snapshot names what it costs. After RUFU-584 dropped `log`, the retained mass moved to the comment
  pair: the retainer walk found 5,821 `comments` and 5,810 `steeringComments` properties on ~5.8k hydrated
  Task rows, versus only 89 `log` edges, and 84.6 % of the whole heap was string nodes — the comment bodies.
  So the comment pair is now dropped from this read by the same mechanism RUFU-883 made declarable, and the
  declaration is written as "everything wide except comments" rather than `fields: []` because these
  consumers do need `workflowStepResults`, `source` (branch provenance) and `steps`.

  Safety is the enumeration, not the volume: all five consumers of this shape were read for comment access —
  `resumeAfterUnpauseAndSweepInReview` (3777), the WIP/review pair (4156/4157), and the review-lane readers
  (7055, 7127, 7207) — and none reads `.comments` or `.steeringComments`. The engine's only comment readers
  are fed a single hydrated task, never a list row: `wire-executor-lifecycle.ts:701/719` and
  `execute-workflow-step.ts:1264` take the session's own task, and `run-implementation.ts:1577` passes
  `detail` from a `getTask`. Narrowing is therefore invisible to behaviour and must stay pinned by a shape
  test (`lane-role-read-comment-projection.test.ts`). A consumer that genuinely needs comments opts in.
  */
  private async listTasksInLaneRoles(
    store: TaskStore,
    roles: Parameters<typeof resolveProjectColumnsForRoles>[1],
    /*
    FNXC:HeapRetention 2026-12-15-23:10:
    RUFU-1438: a per-consumer `fields` override. The shared default declaration below is what the
    MERGE-ENQUEUE consumers need (they read steps, source and step results); a consumer whose audited
    read set is narrower must not pay for the others' payloads on the process's hottest whole-board
    read (71 % of listTasks samples per the RUFU-588 attribution). A declared read is a strict subset
    of the row (RUFU-627), so an override can only ever drop payload the caller provably does not read.
    */
    opts: { includeLog?: boolean; includeComments?: boolean; fields?: readonly TaskListReadField[] } = {},
  ): Promise<Task[]> {
    /*
    FNXC:LaneVocabularyMemo 2026-12-15-14:19 (RUFU-1359):
    The process's hottest whole-board reader (71 % of `listTasks` samples) resolved the lane vocabulary
    from scratch on every call: three pool checkouts plus a full IR parse per custom definition, for a
    `Set<string>` identical between calls. The columns here only SCOPE a read - every consumer decides
    per card downstream - so the answer takes the epoch-bound memo. Write guards that decide a row move
    stay live and are pinned by `lane-vocabulary-consumer-split.test.ts`.
    */
    const columnSet = await resolveProjectColumnsForRoles(store, roles, { memo: "epoch-bound" });
    // The resolver answers a Set; the collapsed read below needs the lane group as ONE array argument.
    const columns = [...columnSet];
    const excludeLog = opts.includeLog !== true;
    // A declared read-set is a strict subset of today's row: naming every wide member except `comments`
    // removes exactly the comment columns and changes nothing else. `undefined` keeps today's shape
    // byte-for-byte, which is what the comment opt-in means. A per-consumer override (RUFU-1438) wins
    // when the caller proves a narrower audited read set than the shared default.
    const fields: readonly TaskListReadField[] | undefined = opts.fields !== undefined
      ? opts.fields
      : opts.includeComments === true
        ? undefined
        : ["description", "summary", "steps", "attachments", "workflowStepResults", "source"];
    /*
    FNXC:LaneRoleReadColumnCollapse 2026-12-16-20:57 (RUFU-1396):
    This method was the process's dominant `listTasks` fan-out: one read PER resolved column, awaited
    serially, from the 45 s planner-overseer poll, the WIP/review poll pair and the review-dispatch
    candidates — measured 2112 `listTasks` calls per 5-minute attribution window with this helper as the
    top caller (14/66 stack samples, `store:read-attribution-window`). Every wall-bound gate downstream
    (planning lifecycle lock 5 s, admission drains 30 s, triage poll watchdog) expired on the event loop
    those reads saturated, which is why the board's todo→WIP admission admitted nothing for hours.

    The store's list read already accepts a plural `columns` scope (one `column IN (...)` predicate), so
    the whole lane group is ONE read. Parity is preserved exactly, not approximately: the single query
    carries the same default ORDER BY (created-asc, id) as every per-column read had, and the rows are
    re-grouped column-major in the resolved column order below, so the returned array is byte-identical
    to the concatenation of the old per-column reads. A card lives in exactly one column, so the old
    `byId` dedup could never fire across columns; the `seen` guard keeps that property defensive-only.
    An empty resolved column list returns [] without a read — the store refuses an empty `columns`
    scope anyway, and the old loop produced [] the same way.
    */
    if (columns.length === 0) return [];
    const rows = await store.listTasks({ columns, derive: false, excludeLog, fields });
    const byColumn = new Map<string, Task[]>();
    for (const row of rows) {
      const bucket = byColumn.get(row.column);
      if (bucket) bucket.push(row as Task);
      else byColumn.set(row.column, [row as Task]);
    }
    const collapsed: Task[] = [];
    const seen = new Set<string>();
    for (const column of columns) {
      for (const task of byColumn.get(column) ?? []) {
        if (seen.has(task.id)) continue;
        seen.add(task.id);
        collapsed.push(task);
      }
    }
    // A row whose column is absent from the resolved list cannot come from the IN(...) scope; the guard
    // keeps the old "every returned row is emitted exactly once" contract if the vocabulary ever drifts.
    for (const row of rows) {
      if (seen.has((row as Task).id)) continue;
      seen.add((row as Task).id);
      collapsed.push(row as Task);
    }
    return collapsed;
  }

  /*
  FNXC:TaskReadImmutability 2026-11-23-13:03 (RUFU-1004 — a row from `listTasks` is read-only):
  Rows handed out by `store.listTasks` may be ONE FROZEN SHARED SNAPSHOT, not a private copy. Two seams
  freeze them in `packages/core/src/task-store/reads.ts`: the startup slim-list memo (`Object.freeze(memoTask)`,
  RUFU-201) and the in-flight read coalescing (`for (const row of rows) Object.freeze(row)`, RUFU-627). This
  read reaches the SECOND one: `isCoalescableListRead` is `coalesce ?? true` with no limit/offset/cursor, so
  this method's own `{ derive: false, excludeLog: true }` is coalescable, and the caller that STARTS the fetch
  receives the frozen array too — no joiner is required, so the throw is deterministic whenever a stale row
  exists. The memo seam does not apply here because it requires `slim`, which this shape does not set.

  The freeze is deliberate and must not be relaxed: N consumers share one materialisation, so a consumer that
  patched a row in place would silently corrupt every other consumer's view of the same board. Freezing is
  what turns that corruption into a loud failure.

  The contract this method now honours: persist the clear through `updateTask`, then return CLEARED COPIES.
  Never assign through a returned row, and never `sort`/`push`/`splice` the returned array — it is frozen as
  well. Measured cost of violating it: `cleared.push(t)` after `(t as any).status = null` threw
  `TypeError: Cannot assign to read only property 'status'` in strict ESM, and because this method is awaited
  UNWRAPPED on the critical startup path (`FNXC:FasterStartup`), the TypeError aborted `engine.start()` for
  every project holding a leftover `merging` / `merging-pr` row — no scheduler, no heartbeats, no merge
  enqueue, while `agent_runs` kept reading `status = 'active'`. The reported attribution to RUFU-496 was
  wrong: the assignment is from 0690c9ee84 (2026-04-13) and what made it fatal was RUFU-627's freeze
  (5507da7d58, 2026-10-23).

  `undefined` (not `null`) is the cleared value because `Task["status"]` is `status?: string`; the `as any`
  existed only because `null` is not assignable. `undefined` is also what the repo's existing cleared-view
  helper returns (`clearMergeConfirmedTransientStatus` in `core/src/merge/task-merge.ts`). The PERSISTED clear
  stays `null` at the store call, which is what `updateTask` has always written.
  */
  private async clearStaleMergingStatuses(store: TaskStore): Promise<Task[]> {
    // No merge is actually running at startup, so any task still marked
    // as merging is a leftover from a previous engine lifecycle.
    const staleStatuses = new Set(["merging", "merging-pr"]);
    /*
    FNXC:ManualMergeDeadlock 2026-10-12-09:43 (operator-authorized, found while auditing what the restarts stranded):
    This clear used to read the review-role lanes only, and that lane restriction was never part of the
    invariant it states above: if NO merge is running at startup, a `merging` / `merging-pr` row is a crash
    leftover WHEREVER it sits. Measured cost of the restriction: `ALFA-007` reached `done` still carrying
    `status: "merging"` and went uncleared for 33 days, through four engine restarts, because a `done` lane
    card is not in `REVIEW_ROLES`. `getTaskMergeBlocker` treats that status as merge-active and
    `isMergePending` refuses finalization on it, so the same leftover on a card that stayed in a review lane
    would have blocked its manual merge forever with no auto-recovery path.

    Read shape follows every other startup read (see `FNXC:EngineStartupReadBudget`): `derive: false` +
    `excludeLog: true`, because this consumer reads `id` and `status` only. It therefore no longer goes
    through `listTasksInLaneRoles`, whose default shape was log-bearing when this note was written and
    is log-free since RUFU-584 (`excludeLog = opts.includeLog !== true`; the merge-buffer consumer that
    pattern-matched log CONTENT moved to the projected marker signal in RUFU-635) — callers that
    provably never read the column opt out per call (see `FNXC:LaneRoleReadLogProjection` at the helper).
    */
    const staleRows = await store.listTasks({ derive: false, excludeLog: true });
    const cleared: Task[] = [];
    for (const t of staleRows) {
      if (t.status && staleStatuses.has(t.status)) {
        runtimeLog.log(`Startup sweep: clearing stale '${t.status}' status on ${t.id}`);
        await store.updateTask(t.id, { status: null });
        // Return a cleared COPY: `t` belongs to a frozen shared snapshot and patching it would throw
        // (RUFU-1004) while corrupting every other consumer's view. Consumers of the cleared status
        // (`getTaskMergeBlocker`, `isMergePending`, `canMergeTask`) read the PERSISTED row on next access,
        // which is what the replaced comment wrongly claimed this in-memory patch was for.
        cleared.push({ ...t, status: undefined });
      }
    }
    return cleared;
  }

  /**
   * Enqueue auto-merge-eligible in-review tasks. Pause-aware; deferred after
   * status clear so ensureEngine is not blocked by enqueue work.
   */
  private async startupMergeEnqueue(store: TaskStore): Promise<void> {
    if (this.shuttingDown) return;
    try {
      const settings = await store.getSettings();
      if (settings.globalPause || settings.enginePaused) {
        runtimeLog.log("Auto-merge startup enqueue skipped: pause active");
        return;
      }
      const tasks = await this.listTasksInLaneRoles(store, REVIEW_ROLES);
      if (this.shuttingDown) return;
      const enqueued = await this.enqueueEligibleInReviewTasks(tasks as Task[], settings);
      if (enqueued > 0) {
        runtimeLog.log(`Auto-merge startup sweep: enqueueing ${enqueued} task(s)`);
      }
    } catch (err: unknown) {
      runtimeLog.warn(
        `Auto-merge startup enqueue failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** Full startup merge sweep (status clear + enqueue). Kept for tests/callers. */
  private async startupMergeSweep(store: TaskStore): Promise<void> {
    try {
      await this.clearStaleMergingStatuses(store);
      await this.startupMergeEnqueue(store);
    } catch (err: unknown) {
      runtimeLog.warn(
        `Auto-merge startup sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private resolveAutostashMaxAgeMs(settings: Settings): number {
    const hours = Math.max(1, Math.trunc(settings.mergerAutostashMaxAgeHours ?? 24));
    return hours * 60 * 60 * 1000;
  }

  private async runStaleAutostashSweep(store: TaskStore, reason: "startup" | "periodic"): Promise<void> {
    try {
      const settings = await store.getSettings();
      if (settings.globalPause || settings.enginePaused) return;
      const maxAgeMs = this.resolveAutostashMaxAgeMs(settings);
      const result = await sweepStaleAutostashes(this.config.workingDirectory, {
        maxAgeMs,
        taskStore: store,
      });
      if (result.dropped > 0) {
        runtimeLog.log(`${reason === "startup" ? "Startup" : "Periodic"} stale autostash sweep dropped ${result.dropped} stash(es)`);
      }
    } catch (err: unknown) {
      runtimeLog.warn(`Stale autostash ${reason} sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private scheduleStaleAutostashSweep(store: TaskStore): void {
    if (this.shuttingDown) return;
    const schedule = async () => {
      if (this.shuttingDown) return;
      try {
        await this.runStaleAutostashSweep(store, "periodic");
      } finally {
        if (!this.shuttingDown) {
          this.autostashSweepTimer = setTimeout(() => void schedule(), 60 * 60 * 1000);
        }
      }
    };

    this.autostashSweepTimer = setTimeout(() => void schedule(), 60 * 60 * 1000);
  }

  private scheduleMergeRetry(store: TaskStore): void {
    if (this.shuttingDown) return;

    const schedule = async () => {
      if (this.shuttingDown) return;

      try {
        const settings = await store.getSettings();
        if (!settings.globalPause && !settings.enginePaused) {
          const tasks = await this.listTasksInLaneRoles(store, REVIEW_ROLES);
          await this.enqueueEligibleInReviewTasks(tasks as Task[], settings);
        }
      } catch (err: unknown) {
        runtimeLog.warn(
          `Auto-merge periodic sweep failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      } finally {
        if (!this.shuttingDown) {
          let interval = 15_000;
          try {
            const settings = await store.getSettings();
            interval = settings.pollIntervalMs ?? 15_000;
          } catch (err: unknown) {
            runtimeLog.warn(
              `Auto-merge retry: failed to read pollIntervalMs, using default 15s: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          this.mergeRetryTimer = setTimeout(() => void schedule(), interval);
        }
      }
    };

    // Kick off the first sweep after a delay
    this.mergeRetryTimer = setTimeout(() => void schedule(), 15_000);
  }

  // ── Settings event listeners ──

  private async resumeAfterUnpauseAndSweepInReview(
    store: TaskStore,
    settings: Settings,
    source: "Global unpause" | "Engine unpause",
    engineLastActiveAtOverride?: string,
  ): Promise<void> {
    /*
    FNXC:TaskTiming 2026-07-15-00:00:
    Reconcile paused wall-clock before resuming agentic work or sweeping tasks.
    Settings listeners do not await one another, so a detached reconcile lets a
    task leave in-progress before its anchor shifts and incorrectly accrues the
    paused span. The captured heartbeat preserves the FN-7011 downtime proof
    even if the scheduler writes a fresh heartbeat during this await.
    */
    try {
      await this.getSelfHealingManager()?.reconcileEngineDowntimeActiveTiming({
        engineLastActiveAtOverride,
      });
    } catch (err: unknown) {
      runtimeLog.warn(
        `${source}: failed to reconcile engine downtime active timing: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      const runtime = this.runtime as any;
      runtime.resumeAfterUnpause?.().catch((err: Error) =>
        runtimeLog.error(
          `Failed to resume agentic activity on ${source.toLowerCase()}:`,
          err,
        ),
      );
    } catch (err: unknown) {
      runtimeLog.warn(
        `${source}: failed to dispatch resumeAfterUnpause: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    try {
      await store.updateSettings({ engineActiveSinceMs: Date.now() });
    } catch (err: unknown) {
      runtimeLog.warn(
        `${source}: failed to stamp engineActiveSinceMs: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    if (settings.globalPause || settings.enginePaused) {
      return;
    }

    try {
      const tasks = await this.listTasksInLaneRoles(store, REVIEW_ROLES);
      await this.enqueueEligibleInReviewTasks(tasks as Task[], settings);
    } catch (err: unknown) {
      runtimeLog.warn(
        `${source}: failed to scan in-review tasks for auto-merge: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private wireSettingsListeners(store: TaskStore): void {
    const applyDetectorPauseLifecycle = (paused: boolean, source: string): void => {
      try {
        const detector = (this.runtime as any).stuckTaskDetector;
        if (paused) {
          detector?.pause?.();
        } else {
          detector?.resume?.();
        }
      } catch (err: unknown) {
        runtimeLog.warn(
          `${source}: stuck detector ${paused ? "pause" : "resume"} hook failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    /*
    FNXC:ProjectRuntimeOff 2026-11-07-15:56:
    The runtime switch is the one settings change that reconfigures the live engine instead of
    waiting for the next restart, because waiting is what the operator is asking us to stop paying
    for. Off disarms every registered lane (interval + LISTEN wake) and makes the scheduler's next
    pass return before its first read; on re-arms them. Neither direction aborts anything: a pass
    already in flight settles normally, which is the operator's stated no-data-corruption condition.
    A same-value write (every settings update re-asserts `runtimeEnabled`) is therefore a no-op.
    */
    const onRuntimeGateTransition = async ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      const wasEnabled = isProjectRuntimeEnabled(prev);
      const isEnabled = isProjectRuntimeEnabled(s);
      if (wasEnabled === isEnabled) return;
      await this.applyRuntimeGate(isEnabled);
    };
    store.on("settings:updated", onRuntimeGateTransition);
    this.settingsHandlers.push(onRuntimeGateTransition);

    // 1. Unified pause lifecycle — detector only resumes once BOTH pause sources
    // are clear, and pauses when either source engages.
    const onPauseLifecycleTransition = async ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      const wasPaused = prev.globalPause || prev.enginePaused;
      const isPaused = s.globalPause || s.enginePaused;

      if (!wasPaused && isPaused) {
        const source = s.globalPause && !prev.globalPause ? "Global pause" : "Engine pause";
        applyDetectorPauseLifecycle(true, source);
      }

      if (wasPaused && !isPaused) {
        const source = prev.globalPause && !s.globalPause ? "Global unpause" : "Engine unpause";
        runtimeLog.log(`${source} — resuming agentic activity`);
        await this.resumeAfterUnpauseAndSweepInReview(
          store,
          s,
          source,
          prev.engineLastActiveAt,
        );
        applyDetectorPauseLifecycle(false, source);
      }
    };
    store.on("settings:updated", onPauseLifecycleTransition);
    this.settingsHandlers.push(onPauseLifecycleTransition);

    // 2. Global pause — terminate active merge session AND abort any running
    // deterministic verification (pnpm test/build). The abort controller gates
    // both the AI merge agent and the spawned child processes; without it,
    // verification commands keep churning until they finish naturally.
    const onGlobalPause = ({ settings, previous }: { settings: Settings; previous: Settings }) => {
      if (settings.globalPause && !previous.globalPause) {
        if (this.mergeAbortController) {
          runtimeLog.log("Global pause — aborting in-flight merge verification");
          this.mergeAbortController.abort();
          this.mergeAbortController = null;
        }
        if (this.activeMergeSession) {
          runtimeLog.log("Global pause — terminating active merge session");
          this.activeMergeSession.dispose();
          this.activeMergeSession = null;
        }
      }
    };
    store.on("settings:updated", onGlobalPause);
    this.settingsHandlers.push(onGlobalPause);

    // 3. Auto-merge OFF — legacy pre-provenance stamps are ambiguous, so only
    // advise operators about clearable candidates; do not mutate task state.
    const onAutoMergeDisabled = async ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      if (prev.autoMerge !== false && s.autoMerge === false) {
        await this.emitLegacyAutoMergeStampAdvisory(store);
      }
    };
    store.on("settings:updated", onAutoMergeDisabled);
    this.settingsHandlers.push(onAutoMergeDisabled);

    // 4. The unified lifecycle listener above owns unpause. It waits for timing
    // reconciliation before any agentic resume, avoiding duplicate work when
    // globalPause and enginePaused clear in one settings update.

    // 5. Maintenance interval change — reschedule mergeActive reconciliation
    const onMaintenanceIntervalChange = ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      if (s.maintenanceIntervalMs === prev.maintenanceIntervalMs) {
        return;
      }
      if (this.mergeActiveReconcileTimer) {
        clearInterval(this.mergeActiveReconcileTimer);
        this.mergeActiveReconcileTimer = null;
      }
      this.scheduleMergeActiveReconciliation(s.maintenanceIntervalMs ?? 900_000);
    };
    store.on("settings:updated", onMaintenanceIntervalChange);
    this.settingsHandlers.push(onMaintenanceIntervalChange);

    // 7. Stuck task timeout change — trigger immediate check
    const onStuckTimeoutChange = async ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      if (s.taskStuckTimeoutMs !== prev.taskStuckTimeoutMs) {
        runtimeLog.log(
          `Stuck task timeout changed to ${s.taskStuckTimeoutMs}ms — running immediate check`,
        );
        try {

          const detector = (this.runtime as any).stuckTaskDetector;
          await detector?.checkNow?.();
        } catch (err: unknown) {
          runtimeLog.warn(
            `Stuck-timeout change: detector.checkNow() failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    };
    store.on("settings:updated", onStuckTimeoutChange);
    this.settingsHandlers.push(onStuckTimeoutChange);

    // 7b. Verification concurrency — process-wide slot cap (clamped 1–8, min across projects)
    const onVerificationConcurrencyChange = ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      if (s.maxConcurrentVerifications === prev.maxConcurrentVerifications) return;
      registerProjectVerificationLimit(this.config.projectId, s.maxConcurrentVerifications ?? 1);
      runtimeLog.log(
        `maxConcurrentVerifications updated for ${this.config.projectId} to ${s.maxConcurrentVerifications ?? 1}`,
      );
    };
    store.on("settings:updated", onVerificationConcurrencyChange);
    this.settingsHandlers.push(onVerificationConcurrencyChange);

    /*
    FNXC:VerificationResourceBound 2026-09-10-12:13:
    Resource-bound settings are dual-scope, so the merged values in `s` already reflect the
    project-over-global resolution the resolver expects. Re-register on any of the three keys
    changing; the same lifecycle as the count cap keeps both limits coherent.
    */
    const onVerificationResourceBoundChange = ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      if (
        s.verificationCpuQuotaPercent === prev.verificationCpuQuotaPercent
        && s.verificationCpuIoWeight === prev.verificationCpuIoWeight
        && s.verificationMemoryMaxMb === prev.verificationMemoryMaxMb
      ) return;
      registerProjectVerificationResourceProfile(
        this.config.projectId,
        verificationResourceProfileFromMergedSettings(verificationResourceBoundFromSettings(s), getHostCoreCount()),
      );
      runtimeLog.log(
        `verification resource bound updated for ${this.config.projectId} (quota=${s.verificationCpuQuotaPercent ?? "auto"}%, weight=${s.verificationCpuIoWeight ?? "auto"}, mem=${s.verificationMemoryMaxMb ?? "off"}MB)`,
      );
    };
    store.on("settings:updated", onVerificationResourceBoundChange);
    this.settingsHandlers.push(onVerificationResourceBoundChange);

    // 8. Memory maintenance settings change — sync automations
    const onInsightSettingsChange = async ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      const insightKeys = [
        "insightExtractionEnabled",
        "insightExtractionSchedule",
        "insightExtractionMinIntervalMs",
      ] as const;
      const dreamKeys = [
        "memoryDreamsEnabled",
        "memoryDreamsSchedule",
      ] as const;


      const changed = insightKeys.some((key) => (s as any)[key] !== (prev as any)[key]);

      const dreamsChanged = dreamKeys.some((key) => (s as any)[key] !== (prev as any)[key]);
      if ((!changed && !dreamsChanged) || !this.automationStore) return;

      try {
        const { syncInsightExtractionAutomation, syncMemoryDreamsAutomation } = await import("@fusion/core");
        if (changed && typeof syncInsightExtractionAutomation === "function") {
          await syncInsightExtractionAutomation(this.automationStore, s);
          runtimeLog.log("Insight extraction automation synced with settings");
        }
        if (dreamsChanged && typeof syncMemoryDreamsAutomation === "function") {
          await syncMemoryDreamsAutomation(this.automationStore, s);
          runtimeLog.log("Memory dreams automation synced with settings");
        }
      } catch (err) {
        const { message, detail } = formatErrorDetails(err);
        this.setAutomationSubsystemHealth(
          "degraded",
          `Failed to sync memory maintenance automation: ${message}`,
        );
        runtimeLog.warn(`Failed to sync memory maintenance automation:\n${detail}`);
      }
    };
    store.on("settings:updated", onInsightSettingsChange);
    this.settingsHandlers.push(onInsightSettingsChange);

    // 9. Auto-summarize settings change — sync automation
    const onAutoSummarizeSettingsChange = async ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      const autoSummarizeKeys = [
        "memoryAutoSummarizeEnabled",
        "memoryAutoSummarizeThresholdChars",
        "memoryAutoSummarizeSchedule",
      ] as const;


      const changed = autoSummarizeKeys.some((key) => (s as any)[key] !== (prev as any)[key]);
      if (!changed || !this.automationStore) return;

      try {
        const { syncAutoSummarizeAutomation } = await import("@fusion/core");
        if (typeof syncAutoSummarizeAutomation === "function") {
          await syncAutoSummarizeAutomation(this.automationStore, s);
          runtimeLog.log("Auto-summarize automation synced with settings");
        }
      } catch (err) {
        const { message, detail } = formatErrorDetails(err);
        this.setAutomationSubsystemHealth(
          "degraded",
          `Failed to sync auto-summarize automation: ${message}`,
        );
        runtimeLog.warn(`Failed to sync auto-summarize automation:\n${detail}`);
      }
    };
    store.on("settings:updated", onAutoSummarizeSettingsChange);
    this.settingsHandlers.push(onAutoSummarizeSettingsChange);

    // 10. Scheduled eval settings change — sync automation
    const onScheduledEvalSettingsChange = async ({
      settings: s,
      previous: prev,
    }: {
      settings: Settings;
      previous: Settings;
    }) => {
      const evalKeys = [
        "taskEvaluationEnabled",
        "taskEvaluationSchedule",
      ] as const;

      const changed = evalKeys.some((key) => (s as any)[key] !== (prev as any)[key]);
      if (!changed || !this.automationStore) return;

      try {
        const { syncScheduledEvalBatchAutomation } = await import("@fusion/core");
        if (typeof syncScheduledEvalBatchAutomation === "function") {
          await syncScheduledEvalBatchAutomation(this.automationStore, s);
          runtimeLog.log("Scheduled eval automation synced with settings");
        }
      } catch (err) {
        const { message, detail } = formatErrorDetails(err);
        this.setAutomationSubsystemHealth(
          "degraded",
          `Failed to sync scheduled eval automation: ${message}`,
        );
        runtimeLog.warn(`Failed to sync scheduled eval automation:\n${detail}`);
      }
    };
    store.on("settings:updated", onScheduledEvalSettingsChange);
    this.settingsHandlers.push(onScheduledEvalSettingsChange);
  }

  /**
   * Build the onScheduleRunProcessed callback for CronRunner.
   * Chains the built-in processAndAuditInsightExtraction with any
   * caller-provided onInsightRunProcessed callback.
   */
  private buildInsightRunHandler(
    cwd: string,
  ): (schedule: ScheduledTask, result: AutomationRunResult) => Promise<void> {
    const callerCallback = this.options.onInsightRunProcessed;

    return async (schedule: ScheduledTask, result: AutomationRunResult): Promise<void> => {
      // Invoke caller-provided callback first (e.g. for test hooks)
      if (callerCallback) {
        try {
          await callerCallback(schedule, result);
        } catch (err) {
          runtimeLog.warn(
            "onInsightRunProcessed callback error:",
            err instanceof Error ? err.message : err,
          );
        }
      }

      // Run built-in processAndAuditInsightExtraction
      try {
        const { INSIGHT_EXTRACTION_SCHEDULE_NAME, processAndAuditInsightExtraction } =
          await import("@fusion/core");

        if (
          typeof INSIGHT_EXTRACTION_SCHEDULE_NAME !== "string" ||
          typeof processAndAuditInsightExtraction !== "function"
        ) {
          return;
        }

        if (schedule.name !== INSIGHT_EXTRACTION_SCHEDULE_NAME) {
          return;
        }

        const stepResults = result.stepResults ?? [];
        const aiStep = stepResults.find(
          (sr) =>
            sr.stepName === "Extract Memory Insights and Prune" ||
            sr.stepName === "Extract Memory Insights",
        );

        if (!aiStep) {
          runtimeLog.log(`No insight extraction step found in ${schedule.name} result`);
          return;
        }

        runtimeLog.log("Processing memory insight extraction run...");

        const auditReport = await processAndAuditInsightExtraction(cwd, {
          rawResponse: aiStep.output ?? "",
          stepSuccess: aiStep.success,
          runAt: result.startedAt,
          error: aiStep.error,
        });

        const pruneStatus = auditReport.pruning.applied
          ? ` | Pruned: ${auditReport.pruning.originalSize} -> ${auditReport.pruning.newSize} chars`
          : ` | Pruning: ${auditReport.pruning.reason}`;

        runtimeLog.log(
          `Memory audit complete — Health: ${auditReport.health}, ` +
            `Insights: ${auditReport.insightsMemory.insightCount}${pruneStatus}`,
        );
      } catch (err) {
        runtimeLog.warn(
          "Failed to process insight extraction:",
          err instanceof Error ? err.message : err,
        );
      }
    };
  }
}
