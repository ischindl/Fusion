/**
 * HeartbeatMonitor - Runtime monitoring and execution for agents
 * 
 * Monitors agents via periodic polling, detects missed heartbeats,
 * and provides the Paperclip-style heartbeat execution engine:
 * 
 *   wake → check inbox → work → exit
 * 
 * When `executeHeartbeat()` is called (via API, timer, or assignment),
 * the system wakes the agent, checks its assigned task from AgentStore,
 * executes work in a lightweight agent session with `fn_task_create` capability,
 * records results, and transitions the run to completed.
 * 
 * Callback pattern (not EventEmitter):
 * - onMissed: Called when an agent misses its heartbeat
 * - onRecovered: Called when an agent recovers after a missed heartbeat
 * - onTerminated: Called when a heartbeat run is terminated
 */

import { DEFAULT_PROVIDER_INSTANCE_ID, deriveTaskLabelFromDescription, resolveAdvertisedCommentIds, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT, HEARTBEAT_IDLE_BACKOFF_DEFAULT_CAP_MS, resolveHeartbeatIdleDeferralMs, resolveHeartbeatIdleDelayMs, resolveHeartbeatSilenceBudgetMs, type AgentStore, type AgentHeartbeatRun, type HeartbeatInvocationSource, type AgentHeartbeatConfig, type AgentBudgetStatus, type Message, type MessageStore, type TaskStore, type TaskDetail, type AgentRole, type Agent, type InboxTask, type RunMutationContext, type Settings, type AgentConfigRevision, type AgentConfigActor, type ReflectionStore, type ChatStore, type ChatRoom, type ChatRoomMessage, type AgentMemoryInclusionMode } from "@fusion/core";
import { AutoClaimSnapshotManager, resolveFreshAutoClaimCandidates, type AutoClaimCandidate } from "./scheduling/auto-claim-snapshot.js";
import {
  ASSIGNMENT_WAKE_SUPPRESSION_WINDOW_MS,
  buildAssignmentWakeSignature,
  isAssignmentWakeSuppressed,
  type AssignmentWakeDelta,
  type AssignmentWakeRecord,
} from "./scheduling/assignment-wake-signature.js";
import {
  collectBoardSignal,
  classifyFresherWakeSignal,
  collectInboxSignal,
  collectRoomSignal,
  collectWakeSignals,
  filterResolvableAssignedTasks,
  hasAcceptedHeartbeatDone,
  isIdleLadderEligibleWakeSignal,
  parseHeartbeatWakeCursor,
  HEARTBEAT_DONE_ACCEPTED_FIELD,
  HEARTBEAT_DONE_AT_FIELD,
  type WakeRoomSignal,
  type WakeSignalKind,
} from "./heartbeat-wake-signals.js";
import {
  IDLE_PREFLIGHT_SYSTEM_PROMPT,
  buildIdlePreflightRequest,
  parseIdlePreflightVerdict,
  type IdlePreflightVerdict,
} from "./heartbeat-idle-preflight.js";
import { emitBoundedRunAudit } from "./util/emit-bounded-run-audit.js";
/*
FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
Reused for the durable-write-unavailable fallback so a lost observation costs one line per
(recipient, message, verdict) instead of one per pass.
*/
import { createRepeatSuppressedLog, type RepeatSuppressedLog } from "./util/repeat-suppressed-log.js";
/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
The heartbeat lane shares the ONE store-drop classifier with the scheduler sweep and the review dispatcher, so
a `write CONNECTION_ENDED` means the same thing in all three and emits the same event shape.
*/
import { reportStoreDrop, type StoreDropVerdict } from "./observability/store-drop-observation.js";
import {
  ApprovalRequestStore,
  buildExecutionMemoryInstructions,
  buildMemoryPreSteeringNudge,
  isEphemeralAgent,
  hasAgentIdentity,
  resolveEffectiveAgentPermissionPolicy,
  canAgentTakeImplementationTask,
  evaluateImplementationTaskBind,
  isReviewOwnedTask,
  describeLaneCapabilityDecline,
  type WakePurpose,
  resolveTaskImplementationColumns,
  laneCapabilityDeclinePolicy,
  declineReviewerRunForLane,
  type WorkflowIr,
  resolvePersistAgentThinkingLog,
  resolveAgentMemoryInclusionMode,
  resolvePermanentAgentEffectiveThinkingLevel,
  AWAITING_APPROVAL_PAUSE_REASON,
  rankAssignedTasksForWakeDelta,
  formatAssignedTasksWakeDeltaSection,
  resolveEffectiveSettingsById,
  resolveEffectivePlannerHeartbeatPatrolEnabled,
  resolveEffectiveMemoryConsolidationEnabled,
  resolveWorkflowIrForTask,
  columnsWithFlag,
  resolveTaskLifecycleColumns,
  /*
   * FNXC:OperatorClosurePark 2026-11-23-00:17 (RUFU-648): the wake path needs both halves of the
   * disposition: the predicate to refuse the wake, and the one canonical sentence naming the operator
   * action that clears it, so the heartbeat log cannot invent a third remedy the five transports already
   * contradict. `isTaskParkedAgainstRediscovery` stays for the ceremony-suppression term, which must keep
   * answering for the FN-209 family too - the `status === "blocked"` conjunction cannot answer for a card
   * whose status mirror was cleared, the exact RUFU-292 shape.
   */
  isTaskParkedAgainstRediscovery,
  isOperatorClosureDisposition,
  OPERATOR_CLOSURE_CLEAR_ACTION,
  buildOperatorLanguageDirective,
  resolveColumnFlags,
  isReviewColumnRole,
  isTerminalColumnRole,
  readHeartbeatRecoveryState,
  loadWorkspaceConfig,
} from "@fusion/core";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "@earendil-works/pi-ai";
import { createHash } from "node:crypto";
import { createTaskCreateTool, createTaskLogToolWithContext, createTaskLogsReadTool, createTaskDocumentWriteTool, createTaskDocumentReadTool, createTaskReadTools, createArtifactRegisterTool, createArtifactListTool, createArtifactRetractTool, createArtifactViewTool, createListAgentsTool, createDelegateTaskTool, createTaskAssignTool, createGetAgentConfigTool, createUpdateAgentConfigTool, createAgentCreateTool, createAgentDeleteTool, createSendMessageTool, createReadMessagesTool, createAckMessagesTool, createPostRoomMessageTool, createMemoryTools, createGoalRetrievalTools, createMissionTools, createIdeationTools, createReadEvaluationsTool, createUpdateIdentityTool, createReflectOnPerformanceTool, createWebFetchTool, createWorkflowListTool, createWorkflowGetTool, createWorkflowValidateTool, createWorkflowSelectTool, createTaskPromoteTool, createTaskBoostTool, createTaskQueueStandingTool, createRecordReviewVerdictTool, createWorkflowCreateTool, createWorkflowUpdateTool, createWorkflowDeleteTool, createWorkflowSettingsTool, createTraitListTool, createAskQuestionTool, createResearchTools, readAgentMemoryWorkspaceLongTerm, taskCreateParams } from "./agent-tools.js";
/*
FNXC:HeartbeatReviewVerdict 2026-11-12-21:10 (RUFU-531): the injection gate is ASKED of the verdict seam, never
reimplemented here; the seam stays the single place review-lane candidacy is decided.
*/
import { classifyReviewVerdictSurface } from "./review/review-verdict-surface.js";
import { recordWithheldReviewVerdictSurface } from "./review/review-verdict-surface-notice.js";
import { AgentLogger } from "./agents/agent-logger.js";
import { HEARTBEAT_PRE_SESSION_DECLINE_REASONS } from "./agents/heartbeat-session-decline.js";
import { isTaskPlanningOrExecutionLive } from "./agents/planning-execution-liveness.js";
/*
FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369):
Wake-time bind admission (reviewer candidacy + comment-id provenance) lives in `agents/wake-bind.ts` so the
wake seam, the review-dispatch sweep, and the merge door read ONE set of predicates over card state.
*/
import {
  REVIEW_CANDIDACY_DECLINE_CODE,
  evaluateWakeTaskBind,
  isReviewWakeCandidate,
  resolveWakeReviewCandidacyContext,
  resolveWakeCommentIds,
  wakeLaneIsReviewerOnly,
} from "./agents/wake-bind.js";
import { attachAgentUsageTelemetry, emitAgentSessionStart } from "./agents/agent-usage-telemetry.js";
import { emitLaneTokenUsage } from "./agents/prompt-telemetry.js";
import { emitApprovalMail } from "./agents/approval-mail.js";
import {
  resolveAgentInstructionPartsWithRatings,
  buildPluginPromptSection,
  resolveAgentHeartbeatProcedure,
  ensureDefaultHeartbeatProcedureFile,
  type AgentInstructionClampInventory,
  type InstructionClampReport,
  type InstructionFileClampReport,
  type PerformanceFeedbackClampReport,
} from "./agents/agent-instructions.js";
import { resolveSessionMemoryIdentity } from "./agents/session-memory-identity.js";
import { resolveHeartbeatPromptTemplate, resolveHeartbeatScopeDisciplineMode, selectHeartbeatProcedure } from "./agents/heartbeat-procedure-resolver.js";
import { buildPromptLayers, collapsePromptLayers, buildRequestVolatileContext, appendRequestVolatileContext, type RequestVolatileInput } from "./execution/prompt-layers.js";
import { resolveAndEmitGoalContext } from "./goals/goal-injection-diagnostics.js";
import type { EventEmitter } from "node:events";
import { createLogger, heartbeatLog, formatError } from "./logger.js";
import { awaitTaskDisposalBarrier } from "./executor/task-disposal-barrier.js";
import { mergeEffectiveSettings } from "./project/effective-settings.js";
import {
  extractConcurrentSoftDeleteRaceDetails,
  isConcurrentSoftDeleteRaceError,
  isStaleWorktreeModuleResolutionError,
} from "./errors/transient-error-detector.js";

/**
 * FNXC:WorktreeAcquisition 2026-07-09-00:00:
 * Bounds how many consecutive heartbeat cycles may retry a task's worktree
 * acquisition before the task is terminally failed instead of being requeued
 * to "todo" forever. Mirrors `Executor.MAX_WORKTREE_RETRIES` (3): unlike the
 * executor's in-call retry loop (which caps attempts within a single
 * `tryCreateWorktree` invocation, bounded by exponential backoff of at most a
 * few seconds), a durable agent's heartbeat re-runs `acquireTaskWorktree` from
 * scratch on every heartbeat interval with no shared counter — a persistently
 * failing acquisition (e.g. branch genuinely owned by a live foreign task with
 * sibling-rename disabled) could requeue indefinitely across hours of
 * heartbeat cycles (observed: ~16.2h across 4 distinct worktree directories,
 * FN-7721). `Task.recoveryRetryCount` is reused here (no schema migration)
 * as the cross-heartbeat counter.
 */
const MAX_HEARTBEAT_WORKTREE_ACQUISITION_RETRIES = 3;

/*
FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268):
The heartbeat cadence for an agent that never set `heartbeatIntervalMs`. Hoisted to module scope because
the idle ladder needs the same fallback the scheduler registers its timer with: if the two disagreed, the
ladder's steps would be measured against a period nobody schedules, and a `heartbeatMultiplier`-free agent
would defer on one clock while firing on another.
*/
const DEFAULT_HEARTBEAT_INTERVAL_MS = 3_600_000;

/*
FNXC:AgentHeartbeat 2026-10-23-06:14:
CLI MessageStore instances persist mail through PostgreSQL but their process-local hooks cannot wake the engine-owned monitor. Reconcile the durable unread inbox on a bounded monitor-owned cadence, while retaining the hook as the same-process fast path.
*/
const MAILBOX_WAKE_RECONCILIATION_INTERVAL_MS = 1_000;
const MAILBOX_WAKE_RECONCILIATION_INBOX_LIMIT = 10;
/** Bound one scan while rotating its inbox page on later monitor ticks. */
const MAILBOX_WAKE_RECONCILIATION_MAX_PAGES = 10;

/*
FNXC:MailboxWakeDeferral 2026-11-11-08:43:
The durable inbox reconciliation walked a backlog that provably cannot drain. An `on-heartbeat` recipient
keeps its mail unread until a real heartbeat RUN consumes the inbox, so a card whose agent never runs (the
measured production board: live_exec=0, 21 operator holds) leaves the unread set permanent, and every 1 s
pass re-delivered the same rows: 100 883 `outcome=on-heartbeat` lines in one hour, the SAME messageId
reconciled 1 663 times, and one `configStore.getAgent` round trip per message per pass against an arrival
rate of 7 messages per 30 minutes (a ~7 000:1 amplification).
So a reconciliation pass must cost what it DECIDES, not what the backlog CONTAINS. A message the monitor has
already classified as "deferred to the recipient's own heartbeat run, nothing for the wake path to do" is
recorded once and skipped silently afterwards. Only two verdicts are recordable, because only they rest on a
decision input the monitor can observe changing: `on-heartbeat` (recipient's `messageResponseMode`) and
`ineligible-state` (recipient `state`). `recipient-missing` is deliberately NOT remembered — an id that
resolves on no read today can be created a minute later and has no decision input to invalidate against —
and a forced user wake is never suppressed, because `wakeRecipient` is re-derived from the message row on
every pass rather than remembered.
Validity is what makes the memo safe, so it has three independent invalidators: the episode carries the
recipient's decision fingerprint and is discarded the moment that fingerprint differs; a persisted
`agent:updated` drops that recipient's episode immediately (an edit to `messageResponseMode` or `state`
must re-derive at once, not on some later TTL); and monitor start/stop clears the whole map, so a restart
never inherits a verdict it did not itself observe.
Telemetry that grows with the backlog is the same class of bug this is fixing, so the remembered ids are
capped per recipient and the recipients themselves are capped, both FIFO. The durable record of the backlog
is `project.messages` itself, which is why no run-audit row is added: a pre-fix row would have been ~28 per
second, and the bounded per-recipient summary line below carries the counts an operator can act on.
*/
const MAILBOX_WAKE_DEFERRAL_MAX_IDS_PER_AGENT = 256;
const MAILBOX_WAKE_DEFERRAL_MAX_AGENTS = 64;
/** Floor for the per-recipient deferred-backlog summary so the deferral stays visible without re-logging per message. */
const MAILBOX_WAKE_DEFERRAL_SUMMARY_INTERVAL_MS = 60_000;

/*
FNXC:MailboxWakeDisposition 2026-12-08-11:43:
RUFU-785: the memo above is process-local, so a monitor restart re-decided and re-logged the entire
unread backlog it had already deferred, and any recipient whose episode was evicted (FIFO cap, the
64-recipient bound) re-logged too. The durable answer is a per-message `metadata.wakeDisposition`
stamp written by `MessageStore.recordWakeDisposition` under the SAME fingerprint the memo keys on,
so the reconciliation query itself can exclude decided mail (`MessageFilter.wakeDeferredInput`) and
a pass costs what it decides even across a restart. The memo is layered UNDER the stamp, never
replaced by it: it stays the fast path, the cap bound, and the summary counter's carrier.

The bounded backlog probe reads the mailbox's unread count at most once per minute per recipient,
and only when the candidate set is empty while unread mail remains: the durable exclusion makes the
backlog invisible to the query, and this is the one bounded observation that keeps it visible.
*/
const MAILBOX_WAKE_BACKLOG_PROBE_INTERVAL_MS = 60_000;

/** Remembered no-action verdicts for one recipient, valid only for the fingerprint they were decided under. */
type MailboxWakeDeferralEpisode = {
  fingerprint: string;
  deferredMessageIds: Set<string>;
  deferredSinceMs: number;
  lastSummaryAtMs: number;
  skippedSinceSummary: number;
};

/**
 * The states a mailbox wake may deliver into. Shared with the fingerprint so the memo class and the wake
 * decision cannot drift: a fingerprint that is coarser than the decision would serve a stale verdict.
 */
const WAKE_ELIGIBLE_AGENT_STATES: readonly Agent["state"][] = ["active", "idle", "running"];

/*
FNXC:MailboxWakeDeferral 2026-11-11-10:29: the complement of the states `reconcileUnreadMailboxWakes` skips
before any verdict (`paused`, `error`). `AGENT_STATES` has exactly five values, so via the durable sweep the
eligibility half of the fingerprint can never move — only the same-process send hook can hand this decision
an ineligible recipient. That is why the key below reads eligibility for `immediate` and nothing broader.
*/
function agentWakeEligibility(state: Agent["state"]): "eligible" | "ineligible" {
  return WAKE_ELIGIBLE_AGENT_STATES.includes(state) ? "eligible" : "ineligible";
}

/*
FNXC:MailboxWakeDeferral 2026-11-11-10:29:
The fingerprint keys on the inputs the verdict actually reaches, never on the row. Two shipped mistakes are
encoded here, both measured on the deployed engine:

1. The first version hashed `${agent.state}|${mode}`. The decision reads eligibility, not the state, so the
   ordinary lifecycle of an `on-heartbeat` recipient — a heartbeat run moving it `idle -> running -> idle`,
   which cannot change the verdict — evicted its own episode and the next pass re-decided and re-logged the
   whole backlog. Measured over 60 minutes after the 09:32 deploy: 19 388 `outcome=on-heartbeat` lines
   (5.4/s) across 22 recipients, with zero `deferral-cap-reached`, so it was eviction-by-state-flip, not the
   cap.
2. Eligibility is hashed only for `immediate`, because the mode gate in `deliverMessageToAgent` returns
   before the state gate for every other mode. Hashing eligibility for an `on-heartbeat` recipient would
   invalidate a verdict that provably does not read it — the same defect one level smaller.

So: `mode` always, plus eligibility exactly when the decision can reach the state gate. A real reversal still
invalidates at once — a mode edit changes the key, eligibility changes it for `immediate`, and `agent:updated`
drops the recipient outright (see the listener in `start`).
*/
function mailboxWakeDecisionFingerprint(agent: Agent): string {
  const mode = (agent.runtimeConfig as AgentHeartbeatConfig | undefined)?.messageResponseMode ?? "unset";
  return mode === "immediate" ? `${mode}|${agentWakeEligibility(agent.state)}` : mode;
}

/*
FNXC:HeartbeatTerminalBoundary 2026-10-13-02:14:
A heartbeat completion is a user-visible terminal boundary, not a suggestion for the provider. Pi only honors a tool batch's terminate hint when every result opts in, so the monitor owns a completion latch and aborts the session after the completion tool settles. This prevents mixed batches or a non-cooperative provider from buying another turn after fn_heartbeat_done.
*/
const MAX_HEARTBEAT_TOOL_CALLS = 100;

/*
FNXC:HeartbeatTerminalBoundary 2026-11-20-01:50 (RUFU-783):
The sentinel identity `HeartbeatTriggerScheduler.start()` tests to announce that its in-process session
guard is dead. A module-level sentinel rather than `undefined`, because an unwired seam has to be
distinguishable from a wired one at runtime: this program has been bitten five times by a function nobody
called or a parameter nobody passed, and each behaved exactly like the feature being absent.
*/
const UNWIRED_IN_PROCESS_SESSION_GUARD = (): boolean => false;

/*
FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
Same sentinel shape as the reclaim guard above. Unwired it refuses nothing, so every existing construction
(a hundred-odd test schedulers among them) keeps today's behaviour.

FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P2):
The shipped cut deliberately skipped the `start()` warning its sibling earns. A code review of that cut
retired the reasoning: the card's own test comment names the failure mode an unwired seam leaves open —
"an unwired seam keeps the guard from firing while the accessor stays in place and the defect keeps
shipping" — and the guard against it is a source scan of the ONE construction site that exists today. A
second production construction added later would ship the original defect with a green gate suite and no
runtime signal at all. A warn per `start()` is the cheap sibling cost: the reclaim sentinel already pays
it, unwired test constructions only reach a mocked logger, and the line names the option an integrator
must pass.
*/
const UNWIRED_LIVE_SESSION_ADMISSION = (): boolean => false;

/**
 * Move a persisted `running` badge to `active` once the run behind it is closed.
 *
 * FNXC:HeartbeatTerminalBoundary 2026-11-20-01:50 (RUFU-783):
 * Shared by the done boundary, the orphan reconcile, and the scheduler's reclaim because all three now
 * close the same shape of row, and a badge that only SOME closers settle is the RUFU-783 symptom itself:
 * `running` with nothing running. It refuses rather than guesses — no agent row, or any state other than
 * `running`, leaves the row untouched, which is what keeps every pause out of reach from here.
 */
async function settleRunningBadgeAfterRunClose(store: AgentStore, agentId: string): Promise<void> {
  const agent = await store.getAgent(agentId);
  if (!agent || agent.state !== "running") return;
  if (typeof store.updateAgentState !== "function") return;
  await store.updateAgentState(agentId, "active");
  heartbeatLog.log(
    `Heartbeat done settle agentId=${agentId} running -> active source=heartbeat-done`,
  );
}

/**
 * Close a run whose agent reported finished, as the completed run the evidence says it was.
 *
 * FNXC:HeartbeatTerminalBoundary 2026-11-20-01:50 (RUFU-783):
 * `completed`, never `terminated`: `endHeartbeatRun` records a `missed` heartbeat for a terminated close,
 * so closing finished work that way would trade one false signal (a lane stuck at `running`) for another
 * (a lane that missed its beat). Module-level rather than a monitor method because the scheduler reclaims
 * rows too and owns no session ledger — two copies of the closing rule is how a boundary drifts.
 *
 * The settle step is injected: only a caller that can see whether THIS process still holds the lane may
 * decide the badge is safe to move.
 */
async function closePersistedRunAtDoneBoundary(
  store: AgentStore,
  agentId: string,
  runId: string,
  settleAgentState: (agentId: string, runId: string) => Promise<void>,
): Promise<void> {
  const run = await store.getRunDetail(agentId, runId);
  if (!run) {
    heartbeatLog.warn(`Heartbeat done close refused reason=no-run-detail agentId=${agentId} runId=${runId}`);
    return;
  }
  if (run.status !== "active") {
    /*
    Close-once, in both directions: an operator `stopRun`, a competing close, or a duplicate
    `fn_heartbeat_done` under one runId must never turn a recorded terminal boundary into a second success
    story.
    */
    heartbeatLog.log(
      `Heartbeat done close skipped reason=already-terminal status=${run.status} agentId=${agentId} runId=${runId}`,
    );
    return;
  }
  await store.endHeartbeatRun(runId, "completed");
  await settleAgentState(agentId, runId);
  heartbeatLog.log(
    `Heartbeat run closed at done boundary agentId=${agentId} runId=${runId} source=heartbeat-done`,
  );
}


/*
FNXC:HeartbeatRecovery 2026-07-11-00:00:
FN-7835 requires durable heartbeat-managed agents in error state to retry on their next heartbeat instead of staying stranded. Recovery is intentionally bounded by a consecutive-attempt budget so persistent failures park the agent instead of forming an infinite retry loop.

FNXC:HeartbeatRecovery 2026-07-11-00:00:
FN-7672 requires durable agent error recovery to stay classification-gated: only transient, non-operator-actionable lastError values may be retried automatically. Credential, quota, model-access, and permanent configuration failures must remain parked for operator action instead of burning heartbeat retries.

FNXC:HeartbeatRecovery 2026-07-15-08:50:
heartbeat-model-unavailable parks from assignment/on-demand runs were terminal until a human Retry, even when the next attempt succeeds with unchanged credentials (false "model unavailable" / registry / credential-probe blips). Admit those parks to the same bounded heartbeatErrorRecovery budget as error-state recovery so the engine auto-retries like operator Retry, while genuine missing credentials re-park after the budget exhausts.
*/
import { acquireTaskWorktree, acquireWorkspaceTaskWorktrees, WorktreeBaseRefreshError } from "./worktree/worktree-acquisition.js";
import { isTaskBranchBaseDivergedError } from "./worktree/task-base-resolution.js";
import { OverlapResumeSynchronizationError } from "./executor/overlap-resume-gate.js";
import { holdRefusedAcquisition, recordOverlapAcquisitionPark, attributeOverlapBlockers, type OverlapHoldWrite } from "./executor/overlap-acquisition-park.js";
import { moveTaskToReboundLane } from "./executor/lifecycle-columns.js";
import { isRecoverableOverlapWaitFailure } from "@fusion/core";
/* RUFU-200: the phantom re-arm guard reuses the scheduler's dependency-satisfaction verdict rather
   than writing a second one — `getUnmetSchedulingDependencies` is the authority the scheduler, the
   dispatch gate, and self-healing all use to answer "is this card still blocked?". */
import { getUnmetSchedulingDependencies } from "./scheduler.js";
import { acknowledgeOverlapResumeContext, type OverlapResumeContextDelivery } from "./execution/overlap-resume-context.js";

import { createRunAuditor, generateSyntheticRunId, type DatabaseMutationType, type EngineRunContext } from "./util/run-audit.js";
import { createAssistantStreamCapture } from "./execution/assistant-text-capture.js";
import { promptWithFallback } from "./pi.js";
import { withRateLimitRetry } from "./errors/rate-limit-retry.js";
import type { CredentialInstanceRotator } from "./credential-instance-rotation.js";
import { buildAgentGatedActionSummary } from "./agents/permanent-agent-gating.js";
import { createResolvedAgentSession, extractRuntimeHint, resolveHeartbeatSessionModels, resolveExecutorFallbackThinkingLevel } from "./agents/agent-session-helpers.js";
import { resolveMcpServersForStore } from "./mcp/mcp-resolution.js";
import type { AgentActionGateContext } from "./agents/agent-action-gate.js";
import { buildSessionSkillContextSync } from "./cli-runtime/session-skill-context.js";
import type { AgentReflectionService } from "./agents/agent-reflection.js";
import { trimPromptMd, trimTaskDescription, trimTriggeringComments } from "./agents/heartbeat-prompt-trim.js";
import { detectDeicticReference, extractAntecedentCandidates, renderAmbiguityPromptBlock, scoreReferentConfidence } from "./triage-domain/room-ambiguity.js";
import { countActiveAgentMembers, decideRoomCoordination, detectTaskFilingIntent, renderRoomCoordinationPromptBlock } from "./triage-domain/room-coordination.js";
import { evaluateParkedAgentTaskLink, isParkedTaskColumn, type AgentTaskLinkExecutionProof } from "./agents/task-agent-sync.js";
import { MemoryConsolidationError, MemoryConsolidationService, resolveMemoryConsolidationPorts } from "./memory/index.js";

export async function dispatchHeartbeatTransportWithOverlapAck(input: {
  send: () => Promise<void>;
  store: Pick<TaskStore, "completeTaskOverlapWait">;
  taskId?: string;
  delivery?: OverlapResumeContextDelivery;
}): Promise<void> {
  await input.send();
  if (input.taskId && input.delivery) await acknowledgeOverlapResumeContext(input.store, input.taskId, input.delivery);
}

import { classifyReportHealth } from "./reports-health.js";
/*
FNXC:AgentLaneState 2026-11-28-09:30 (RUFU-1224): the mailbox-wake reconcile loop asks the shared
stopped-lane predicate instead of spelling `state === "paused" || state === "error"`, so a state the
RUFU-247 registry grows is skipped here without a second edit.
*/
import { describeHeartbeatThrottle, formatAgentTimestamp, isAgentStateStopped } from "@fusion/core";
import { accumulateSessionTokenUsage, captureSessionTokenBaseline } from "./execution/session-token-usage.js";

const promptSizeLog = createLogger("prompt-size");

/*
FNXC:MemoryPreSteering 2026-08-11-11:13:
FN-8934 treats the heartbeat primer as an injection surface: off removes both
memory boundaries and their nudge, while index replaces them with the bounded terse form.
*/
function adjustHeartbeatMemoryPrimer(basePrompt: string, mode: AgentMemoryInclusionMode): string {
  if (mode === "full") return basePrompt;
  const memoryPrimer = /\nYou may receive an Agent Memory section and a Project Memory section\.[\s\S]*?- Project Memory examples:[^\n]*\n(?:- Memory-first: query memory before re-reading raw sources; search with fn_memory_search, then open relevant excerpts with fn_memory_get\n)?/;
  if (mode === "off") return basePrompt.replace(memoryPrimer, "\n");
  return basePrompt.replace(
    memoryPrimer,
    `\n${buildMemoryPreSteeringNudge("index")}\n`,
  );
}

async function resolveNoTaskHeartbeatPatrolEnabled(
  taskStore: TaskStore,
  settings: Settings | undefined,
): Promise<boolean> {
  try {
    const projectId = typeof taskStore.getWorkflowSettingsProjectId === "function"
      ? taskStore.getWorkflowSettingsProjectId()
      : "default";
    const workflowId = settings?.defaultWorkflowId || "builtin:coding";
    /*
    FNXC:HeartbeatPatrol 2026-07-15-00:10:
    No-task heartbeats have no task-selected workflow, so idle patrol policy resolves through the project default workflow. If a project has not selected one, built-in coding supplies the compatibility default (`plannerHeartbeatPatrolEnabled: true`). This keeps idle-agent patrol separate from per-task planner oversight recovery.
    */
    const effective = await resolveEffectiveSettingsById(taskStore, workflowId, projectId);
    return resolveEffectivePlannerHeartbeatPatrolEnabled(effective);
  } catch (error: unknown) {
    heartbeatLog.warn(`Failed to resolve no-task heartbeat patrol setting: ${error instanceof Error ? error.message : String(error)} — defaulting enabled`);
    return true;
  }
}

async function resolveMemoryConsolidationEnabledForHeartbeat(taskStore: TaskStore, settings: Settings | undefined): Promise<boolean> {
  try {
    const projectId = typeof taskStore.getWorkflowSettingsProjectId === "function" ? taskStore.getWorkflowSettingsProjectId() : "default";
    const effective = await resolveEffectiveSettingsById(taskStore, settings?.defaultWorkflowId || "builtin:coding", projectId);
    return resolveEffectiveMemoryConsolidationEnabled(effective);
  } catch { return resolveEffectiveMemoryConsolidationEnabled(undefined); }
}

interface SelfImproveServiceLike {
  shouldRunSelfImprove(agentId: string): Promise<boolean>;
  getSelfImprovePrompt(agentId: string): Promise<string>;
  recordSelfImprove(agentId: string): Promise<void>;
}

export async function resolveHeartbeatMcpForAgent(
  taskStore: TaskStore | undefined,
  agentId: string,
) {
  if (!taskStore) return { servers: [], errors: [] };
  return resolveMcpServersForStore(taskStore, { agentId });
}

/** Resolved per-agent heartbeat config after validation and fallback */
interface ResolvedHeartbeatConfig {
  pollIntervalMs: number;
  heartbeatTimeoutMs: number;
  maxConcurrentRuns: number;
}

/** Options for HeartbeatMonitor constructor */
export interface HeartbeatMonitorOptions {
  /** AgentStore instance for persistence */
  store: AgentStore;
  /** Optional separate AgentStore reference for reading per-agent runtimeConfig.
   *  If not provided, falls back to `store`. */
  agentStore?: AgentStore;
  /** Optional MessageStore for wake-on-message behavior */
  messageStore?: MessageStore;
  /** Optional ChatStore for room-message visibility during heartbeats */
  chatStore?: ChatStore;
  /** Polling interval in milliseconds (default: 3600000) */
  pollIntervalMs?: number;
  /** Heartbeat timeout in milliseconds (default: 60000) */
  heartbeatTimeoutMs?: number;
  /** Max concurrent runs per agent (default: 1) */
  maxConcurrentRuns?: number;
  /** Callback when an agent misses its heartbeat */
  onMissed?: (agentId: string, reason: string) => void;
  /** Callback when an agent recovers after a missed heartbeat */
  onRecovered?: (agentId: string) => void;
  /** Callback when a heartbeat run is terminated (run status only; agent state is handled separately). */
  onTerminated?: (agentId: string, reason: string) => void;
  /** Callback when a run starts */
  onRunStarted?: (agentId: string, run: AgentHeartbeatRun) => void;
  /** Callback when a run completes */
  onRunCompleted?: (agentId: string, run: AgentHeartbeatRun) => void;
  /** Project-wide auto-claim snapshot manager. */
  snapshotManager?: AutoClaimSnapshotManager;
  /** TaskStore for fn_task_create and fn_task_log tools during heartbeat execution.
   *  When not provided, executeHeartbeat() will throw. */
  taskStore?: TaskStore;
  /** Project root directory for agent session CWD.
   *  When not provided, executeHeartbeat() will throw. */
  rootDir?: string;
  /** Plugin runner for runtime selection. When provided, enables plugin runtime lookup. */
  pluginRunner?: import("./plugins/plugin-runner.js").PluginRunner;
  /** Optional ReflectionStore for evaluation-reading tools */
  reflectionStore?: ReflectionStore;
  /** Optional AgentReflectionService for fn_reflect_on_performance tool */
  reflectionService?: AgentReflectionService;
  /** Optional self-improvement service for periodic self-improve injection */
  selfImproveService?: SelfImproveServiceLike;
  /** Runtime-owned coordinator shared with executor retries and pauser recovery. */
  credentialRotator?: CredentialInstanceRotator;
  secretsStore?: Pick<import("@fusion/core").SecretsStore, "listEnvExportable">;
  /**
   * FNXC:WorktreeAcquisition 2026-07-09-00:00:
   * Callback invoked when a task's worktree acquisition has failed
   * `MAX_HEARTBEAT_WORKTREE_ACQUISITION_RETRIES` consecutive times across heartbeat
   * cycles and the task has been terminally marked `status: "failed"`. Lets the
   * owning runtime (in-process-runtime.ts) route the failure into
   * `CentralCore.recordTaskCompletion` the same way `Executor`'s `onError` does,
   * so `performanceSummary.totalTasksFailed` is not silently starved of a real
   * failure (FN-7721).
   */
  onTaskAcquisitionExhausted?: (taskId: string, detail: string) => void;
  /**
   * FNXC:HeartbeatRunOwnership 2026-11-11-00:07: owner-liveness deps for the stale-run reconciliation.
   * Production passes nothing; tests inject a fake process table so "a live peer owns this run" is a
   * reachable branch instead of an untestable claim.
   */
  runOwnerDeps?: HeartbeatRunOwnershipDeps;
}

/** Options for waking up an agent */
export interface WakeupOptions {
  /** What triggered the wakeup */
  source: HeartbeatInvocationSource;
  /** Detail about the trigger (manual, ping, scheduler, system) */
  triggerDetail?: string;
  /** Context snapshot for the run */
  contextSnapshot?: Record<string, unknown>;
}

/** Options for executing a heartbeat run */
export interface WakeMessageContext {
  messageId: string;
  fromType: string;
  fromId: string;
  forced: boolean;
  createdAt: string;
}

/*
FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
A wake that took the `(agentId, taskId)` goal slot. `runId` is filled once the claimant's run opens, so
a refused wake can name the session it stood in for; `opened` is how it waits for that identity without
fabricating a run row of its own.
*/
interface HeartbeatWakeClaim {
  taskId: string;
  runId?: string;
  /** Resolves with the claimant's run, or `undefined` when the claimant never opened one. */
  opened: Promise<AgentHeartbeatRun | undefined>;
  settle(run: AgentHeartbeatRun | undefined): void;
}

export interface HeartbeatExecutionOptions {
  /** Agent ID to execute heartbeat for */
  agentId: string;
  /** What triggered this heartbeat */
  source: HeartbeatInvocationSource;
  /** Human-readable trigger detail */
  triggerDetail?: string;
  /** Optional task ID override (uses agent.taskId if not set) */
  taskId?: string;
  /** IDs of comments that triggered this wake (if any) */
  triggeringCommentIds?: string[];
  /** Type of comment that triggered this wake */
  triggeringCommentType?: "steering" | "task" | "pr";
  /** Wake-on-message triggering message metadata for diagnostics */
  wakeMessage?: WakeMessageContext;
  /** Optional structured context persisted on the run record */
  contextSnapshot?: Record<string, unknown>;
  /*
  FNXC:LaneCapabilityWake 2026-10-22-15:47 (RUFU-766):
  Which capability BAR scores the bound card — never which card is bound, never the routing decision. Omitting
  it means `"implementation"`, i.e. the pre-existing verdict byte-for-byte. The review dispatch sweep passes
  `"review"` because a review-lane card is implementation-class by lane vocabulary
  (`IMPLEMENTATION_TASK_COLUMNS` includes `in-review` on purpose, so a liaison lane can never claim it), and
  scoring the review with the implementation bar refused every reviewer-only lane for the review it was woken
  to perform — then RUFU-682 made that self-inflicted refusal binding.
  */
  wakePurpose?: WakePurpose;
  /*
  FNXC:HeartbeatIdlePreflight 2026-11-01-01:05 (RUFU-268):
  Which wake population the scheduler's gate proved was fresher, forwarded on the tick that gate let
  through. The compact idle pre-flight may run ONLY on `"board-candidates"`: a message, room entry, or
  steering comment carries content the compact turn was never given, and a tick whose gate could not
  classify it (manual wake, no prior cursor, a probe that failed, or a caller that is not the scheduler at
  all) arrives here with the field absent, which means "do not attempt the cheap turn". Forwarding the
  scheduler's own verdict is also what stops executeHeartbeat from re-probing the board and reaching a
  different answer a few milliseconds later.
  */
  fresherSignal?: WakeSignalKind;
}

/*
FNXC:AgentLifecyclePause 2026-07-19-00:00:
FN-8362: Agent lifecycle is not task lifecycle. Pausing, sleeping, or stopping
an agent (including CLI and pi-extension stop/start bridges) must never pause
its assigned tasks, even when legacy callers supply cascadeToTasks. Ordinary
pauses are user-owned; approval, token-budget, worktrunk, and dispatch guards
are separate reason-specific task safety pauses.
*/
export interface PauseAgentOptions {
  pauseReason?: string;
  stopActiveRun?: boolean;
  /** Deprecated/ignored for pause; retained only for source compatibility. */
  cascadeToTasks?: boolean;
}

/*
FNXC:AgentLifecyclePause 2026-07-19-00:00:
Ordinary agent resume is non-cascading. The explicit legacy cleanup escape
hatch may unpause only a task marked pausedByAgentId for this same agent, and
must never clear userPaused task intent.
*/
export interface ResumeAgentOptions {
  triggerDetail?: string;
  triggerSource?: string;
  clearPauseReason?: boolean;
  cascadeToTasks?: boolean;
}

/** Session interface for disposing agent resources */
export interface AgentSession {
  /** Dispose the agent session (stop execution, cleanup resources). */
  dispose(): void | Promise<void>;
  /** Await provider-loop quiescence before terminal heartbeat persistence when supported. */
  abort?(): void | Promise<void>;
}

/** In-memory tracking data for a monitored agent */
interface PendingHeartbeatRun {
  runId: string;
  /** Set synchronously by stopRun before any persistence await. */
  cancellationRequested: boolean;
}

/**
 * Per-agent unresponsive-recovery ledger. `stuckRunId` and `stuckRunStartedAtMs` record which tick
 * recovery was summoned for, so the wake that episode queues can re-check the same evidence at the
 * moment it actually fires (STAS-308).
 */
interface RecoveryEpisode {
  /** Recovery episodes taken without a clean completion in between; drives the doubling cooldown. */
  attempts: number;
  /** Epoch ms before which no new recovery episode may start for this agent. */
  backoffUntilMs: number;
  stuckRunId: string;
  /** The stuck tick's `startedAt`, when run history could resolve it. */
  stuckRunStartedAtMs?: number;
}

/*
FNXC:HeartbeatDoneDrainGrace 2026-11-25-14:22 (RUFU-524):
Code-owned bounds on a session that will not stop declaring a heartbeat done. Measured on
`agent-3ac88b82`: 8,826 empty `fn_heartbeat_done` cycles across 174 episodes (worst single run 922, `run-451c5d7b`),
all after the run row was already terminal, and 36 episodes still growing inside 24 h. The refusal answer and
`dispose()` are requests to a runaway loop, so the engine stops paying for the loop instead.

The grace is deliberately far below the 2× -timeout recovery window: a run that declared done and then hangs
must be stopped by the completion path, not by recovery authoring a `terminated` row for work that only
failed to stop talking.
*/
const HEARTBEAT_DONE_DRAIN_GRACE_MS = 10_000;
/** Repeat calls tolerated after the accepted one before the emitting session is force-stopped. */
const HEARTBEAT_DONE_REPEAT_CAP = 3;
/*
FNXC:HeartbeatRecoverySettleProof 2026-11-25-14:22 (RUFU-524):
How long recovery waits for the execution it just terminated to settle before HOLDING its dispatch. The wait
is short on purpose: the hold is the safe disposition and it costs nothing to wait out — the one-shot armed
at the hold dispatches the moment the execution settles — so a longer grace would only delay a card that is
already known to be paused. Must stay well inside the 2× -timeout recovery window.
*/
const RECOVERY_SETTLE_GRACE_MS = 1_000;

/*
FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
How many provider callbacks a run may still have admitted AFTER its row is closed terminal: exactly one, and
it is the accepted `fn_heartbeat_done`'s own result callback.

RUFU-783 (`64329e1de0`) moved the healthy close INSIDE that tool's execute (`closePersistedRunAtDoneBoundary`
-> `endHeartbeatRun(runId, "completed")`), and RUFU-355/FN-9544 latches completion inside the same execute, so
the callback carrying the tool's result — which pi fires once the execute returns — arrives after both
refusals have armed themselves. Refuse it and the log of every HEALTHY heartbeat run ends on the `tool` row
with no paired `tool_result`: the pairing the Activity view renders and the census that counted 8,826 empty
cycles across 174 episodes both read that pair.

One callback, not a window of them: a wider allowance would reopen the post-completion event fence RUFU-355
exists to close, and a looping session would spend it on its own repeat cycles instead of on its boundary.
The closing assistant text needs no admission here — `AgentLogger` buffers text (`FLUSH_INTERVAL_MS = 500`,
`FLUSH_SIZE_BYTES = 1024`) and flushes straight into `store.appendRunLog`, past this gate — so the bound on
the ARTIFACT is `RUN_LOG_TERMINAL_TAIL_ROWS` in `packages/core/src/agents/agent-store.ts`, which is where
both the boundary tail and any stray flush are finally counted.
*/
export const RUN_LOG_TERMINAL_TAIL_CALLBACKS = 1;

/** One in-flight execution body's settle witness: resolved by that body's `finally`, never by run status. */
interface HeartbeatRunSettleSignal {
  settled: boolean;
  promise: Promise<void>;
  resolve: () => void;
}

interface TrackedAgent {
  agentId: string;
  session: AgentSession;
  /** Cancels retry backoff when this tracked heartbeat is stopped or untracked. */
  abortController?: AbortController;
  runId: string;
  /*
  FNXC:HeartbeatTerminalBoundary 2026-10-13-02:40:
  An operator pause must synchronously close the run's event boundary before
  disposal awaits. Late provider callbacks must not append activity after the
  operator has requested cancellation or normal completion has persisted.
  */
  eventFenceClosed: boolean;
  cancellationRequested: boolean;
  lastSeen: number; // timestamp from Date.now()
  missedHeartbeatReported: boolean;
  /** Session ID before this execution started */
  sessionIdBefore?: string;
}

/**
 * A direct report is flagged stale only when its last heartbeat is older than
 * 1.5 × its configured `heartbeatIntervalMs`. This matches the human CEO's
 * manual rule (see FN-4295) and avoids false positives for long-cadence
 * reports (e.g. 180-minute PM/CTO agents).
 */
const REPORTS_STALE_INTERVAL_MULTIPLIER = 1.5;

/**
 * Minimum staleness threshold floor for very short heartbeat intervals.
 * 10 minutes: long-running but legitimately-busy agents (e.g. a verification
 * step running a multi-minute test command, during which the agent does not
 * tick/heartbeat) must not be misread as dead and reclaimed mid-run.
 */
const MIN_HEARTBEAT_STALENESS_MS = 10 * 60_000;

/*
FNXC:RecoveryCompletionFreshnessGate 2026-10-15-08:46 (STAS-308):
A tracked heartbeat that stops ticking is a symptom, not proof of death. The only durable record that
the agent is alive again is its run history: a run that closed `status: "completed"` with a non-null
`endedAt`. `terminated` and `failed` rows do not qualify — recovery itself writes `terminated` for the
run it kills, so counting them would let a recovery episode certify its own victim as proof of life.
Both halves of recovery (episode start, and the queued wake's fire time) consult one bounded run page
before spending a session; see `findPostStuckCompletion`.
*/
const RECOVERY_RECENT_RUNS_LIMIT = 50;
/** The pre-existing unresponsive window: a tick must go silent for 2x the configured timeout. */
const RECOVERY_WINDOW_MULTIPLIER = 2;
/** A first recovery episode earns 2x the recovery window before an identical one may repeat. */
const RECOVERY_BACKOFF_BASE_MULTIPLIER = 2;
/** Ceiling of the doubling ladder: a permanently stuck agent is re-woken at most every 6 hours. */
const RECOVERY_BACKOFF_MAX_COOLDOWN_MS = 6 * 60 * 60_000;

/** What one bounded run page can and cannot prove about a tick that stopped ticking. */
type RecoveryLifeEvidence =
  /** The page does not contain the stuck run, so nothing can be compared against it. */
  | { kind: "unknown-baseline"; stuckRunStartedAtMs?: undefined }
  /** A run past the stuck tick closed `status: "completed"` — the agent is alive. */
  | { kind: "alive"; completingRun: AgentHeartbeatRun; stuckRunStartedAtMs: number }
  /** No clean completion past the stuck tick: recovery must proceed. */
  | { kind: "proceed"; stuckRunStartedAtMs?: number };

/** Cooldown earned after `attempts` recovery episodes (`attempts` >= 1), doubling to a ceiling. */
function recoveryBackoffCooldownMs(attempts: number, heartbeatTimeoutMs: number): number {
  const recoveryWindowMs = RECOVERY_WINDOW_MULTIPLIER * heartbeatTimeoutMs;
  const doubled = RECOVERY_BACKOFF_BASE_MULTIPLIER * recoveryWindowMs * 2 ** (attempts - 1);
  return Math.min(doubled, RECOVERY_BACKOFF_MAX_COOLDOWN_MS);
}

/** Format milliseconds into a human-readable duration string (e.g. "5m", "1h 20m", "2h"). */
export function formatDuration(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return "<1m";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  return `${minutes}m`;
}

function formatRelativeTime(iso?: string | null): string {
  if (!iso) return "never";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return "unknown";
  const elapsed = Date.now() - parsed;
  if (elapsed < 0) return "just now";
  return `${formatDuration(elapsed)} ago`;
}

function getHeartbeatAgeMs(agent: Agent, now: number = Date.now()): number {
  const lastTs = agent.lastHeartbeatAt ? Date.parse(agent.lastHeartbeatAt) : Number.NaN;
  return Number.isFinite(lastTs) ? Math.max(0, now - lastTs) : Number.NaN;
}

function resolveHeartbeatMultiplier(rawMultiplier: unknown): number {
  if (typeof rawMultiplier !== "number" || !Number.isFinite(rawMultiplier) || rawMultiplier <= 0) {
    return 1;
  }
  return rawMultiplier;
}

/**
 * FNXC:AgentHeartbeat 2026-07-16-12:00:
 * FN-8184 requires every heartbeat timing consumer to apply heartbeatMultiplier
 * exactly once. Scheduler cadence, repair thresholds, and reports health must
 * derive their interval through this shared calculation.
 */
function computeEffectiveIntervalMs(baseIntervalMs: number, multiplier: number): number {
  return Math.max(1000, Math.round(baseIntervalMs * resolveHeartbeatMultiplier(multiplier)));
}

async function terminatePersistedHeartbeatRun(
  store: AgentStore,
  agentId: string,
  runId: string,
  stderrExcerpt: string,
): Promise<boolean> {
  const detail = await store.getRunDetail(agentId, runId);
  if (detail && detail.status !== "completed" && detail.status !== "failed" && detail.status !== "terminated") {
    await store.saveRun({
      ...detail,
      endedAt: new Date().toISOString(),
      status: "terminated",
      stderrExcerpt,
    });
  }
  await store.endHeartbeatRun(runId, "terminated");
  return true;
}

function isAutoClaimRelevantTasksEnabled(agent: Agent): boolean {
  const runtimeConfig = (agent.runtimeConfig ?? {}) as Record<string, unknown>;
  return runtimeConfig.autoClaimRelevantTasks !== false;
}

function resolveAutoClaimCandidatesInPromptLimit(agent: Agent, settings?: Settings): number {
  const runtimeConfig = (agent.runtimeConfig ?? {}) as AgentHeartbeatConfig;
  const perAgent = runtimeConfig.autoClaimCandidatesInPrompt;
  const projectValue = settings?.autoClaimCandidatesInPrompt;
  const raw = typeof perAgent === "number" ? perAgent : (typeof projectValue === "number" ? projectValue : 5);
  const integer = Number.isFinite(raw) ? Math.trunc(raw) : 5;
  return Math.max(0, Math.min(10, integer));
}

/*
FNXC:AutoClaim 2026-07-19-00:00:
FN-8362 keeps automatic backlog pickup executor-only by default. An engineer
may opt in per-agent (runtimeConfig.engineerBacklogAutoClaim), which overrides
the project setting; neither value changes explicit assignment/delegation.
*/
function resolveEngineerBacklogAutoClaim(agent: Agent, settings?: Settings): boolean {
  const runtimeConfig = (agent.runtimeConfig ?? {}) as AgentHeartbeatConfig;
  const perAgent = runtimeConfig.engineerBacklogAutoClaim;
  const projectValue = settings?.engineerBacklogAutoClaim;
  return typeof perAgent === "boolean" ? perAgent : (typeof projectValue === "boolean" ? projectValue : false);
}

function formatBacklogAutoClaimRoleStatus(agent: Agent, allowEngineer: boolean): string {
  if (agent.role === "engineer") {
    return allowEngineer
      ? "enabled"
      : "enabled (compatible backlog blocked; engineerBacklogAutoClaim disabled)";
  }
  return allowEngineer
    ? "enabled (no role-compatible candidates; executor or opted-in engineer role required)"
    : "enabled (no role-compatible candidates; executor role required)";
}

/**
 * FNXC:AgentRouting 2026-06-17-18:56:
 * Engineer-role no-task wakes can see compatible backlog that remains unclaimable because backlog auto-claim is executor-only by default.
 * Preserve that safety boundary while surfacing an actionable opt-in or delegation path so the agent does not treat the board as empty.
 */
function formatBacklogAutoClaimRoleGuidance(agent: Agent, allowEngineer: boolean, candidateCount: number): string[] {
  if (agent.role === "engineer" && !allowEngineer) {
    return [
      `- Snapshot found ${candidateCount} eligible Todo task(s), but this engineer-role agent is not opted into backlog auto-claim.`,
      "- Backlog auto-claim is executor-only by default; opt in at Settings → Scheduling & Capacity → \"Let engineer agents auto-claim backlog tasks\" (settings.engineerBacklogAutoClaim) or per agent at Agents → Agent Detail → Settings → Heartbeat Settings → \"Engineer Backlog Auto-Claim\" (runtimeConfig.engineerBacklogAutoClaim).",
      "- Next action: delegate one of the listed tasks to an executor/opted-in engineer or create a coordination follow-up instead of treating the board as empty.",
    ];
  }
  return [
    `- Snapshot found ${candidateCount} eligible Todo task(s), but this agent role cannot auto-claim implementation work.`,
    allowEngineer
      ? "- Backlog auto-claim allows executor-role agents and engineer-role agents with engineerBacklogAutoClaim enabled; use delegation or create coordination follow-up instead of assuming the board is empty."
      : "- Backlog auto-claim is restricted to executor-role agents by default; use delegation or create coordination follow-up instead of assuming the board is empty.",
  ];
}

type RelevanceScorableTask = { title?: string | null; description: string };

const agentSoulWordsCache = new Map<string, { soulSnapshot: string; words: readonly string[] }>();

export function getAgentSoulWords(agent: Pick<Agent, "id" | "soul">): readonly string[] {
  const soulSnapshot = agent.soul ?? "";
  const existing = agentSoulWordsCache.get(agent.id);
  if (existing && existing.soulSnapshot === soulSnapshot) {
    return existing.words;
  }

  const words = soulSnapshot
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 4)
    .slice(0, 8);

  agentSoulWordsCache.set(agent.id, { soulSnapshot, words });
  return words;
}

export function taskRelevanceScore(agent: Agent, task: RelevanceScorableTask): number {
  const haystack = `${task.title ?? ""} ${task.description}`.toLowerCase();
  let score = 0;

  const role = agent.role.toLowerCase();
  if (haystack.includes(role)) {
    score += 3;
  }

  const soulWords = getAgentSoulWords(agent);

  for (const word of soulWords) {
    if (haystack.includes(word)) {
      score += 1;
    }
  }

  return score;
}

/**
 * System prompt for heartbeat agent sessions.
 * This is an ambient heartbeat: task implementation runs in a separate executor path.
 * The heartbeat handles coordination, communication, memory, and routing only.
 */
/*
FNXC:AgentPauseGuidance 2026-06-28-00:05:
Coordination agents must not pause tasks to handle failures or blockers because a pause suppresses scheduler and self-healing recovery.
Only use task pause when the user explicitly requests manual control; otherwise log blockers, route follow-up work, or let the task surface as failed.

FNXC:HeartbeatCriticalRules 2026-07-13-12:00:
Permanent-agent heartbeats need durable operating law that survives custom HEARTBEAT.md overrides.
Critical rules live in the system prompt (not only procedure text) so checkout no-retry, blocked dedup, one-action, and implement-from-executor stay in force for every wake.
*/
/**
 * Always-on critical rules for permanent-agent heartbeats.
 * Injected into both task-scoped and no-task system prompts so custom HEARTBEAT.md cannot erase them.
 */
export {
  HEARTBEAT_CRITICAL_RULES,
  HEARTBEAT_BOARD_STATE_RULE,
  HEARTBEAT_SYSTEM_PROMPT,
  HEARTBEAT_NO_TASK_SYSTEM_PROMPT,
  HEARTBEAT_SYSTEM_PROMPT_NO_TASK,
  HEARTBEAT_PROCEDURE_STRICT,
  HEARTBEAT_PROCEDURE_LITE,
  HEARTBEAT_PROCEDURE_OFF,
  HEARTBEAT_PROCEDURE,
  HEARTBEAT_NO_TASK_PROCEDURE_STRICT,
  HEARTBEAT_NO_TASK_PROCEDURE_LITE,
  HEARTBEAT_NO_TASK_PROCEDURE_OFF,
  HEARTBEAT_NO_TASK_PROCEDURE,
} from "./agents/agent-heartbeat-prompts.js";
import {
  HEARTBEAT_SYSTEM_PROMPT,
  HEARTBEAT_PROCEDURE_STRICT,
  HEARTBEAT_PROCEDURE_LITE,
  HEARTBEAT_PROCEDURE_OFF,
  HEARTBEAT_NO_TASK_PROCEDURE_STRICT,
  HEARTBEAT_NO_TASK_PROCEDURE_LITE,
  HEARTBEAT_NO_TASK_PROCEDURE_OFF,
  renderHeartbeatNoTaskProcedure,
  renderHeartbeatNoTaskSystemPrompt,
  PENDING_MESSAGES_ACK_HINT,
} from "./agents/agent-heartbeat-prompts.js";

/* FNXC:AgentHeartbeat 2026-07-15-13:25: Keep recovery exports here so existing engine consumers retain the legacy public API after the extraction. */
export {
  MAX_HEARTBEAT_ERROR_RECOVERY_ATTEMPTS,
  HEARTBEAT_ERROR_RECOVERY_METADATA_KEY,
  HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON,
  HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON,
  HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
  resolveErrorRecoveryLimit,
  readHeartbeatErrorRetryCount,
  buildHeartbeatErrorRecoveryMetadata,
  incrementHeartbeatErrorRecoveryMetadata,
  resetHeartbeatErrorRecoveryMetadata,
  armHeartbeatThrottleCooldown,
  buildHeartbeatErrorRecoveryMetadataPreservingThrottle,
  buildHeartbeatThrottleExhaustionMetadata,
  isHeartbeatThrottleCooldownActive,
  isHeartbeatErrorRecoverable,
  isModelUnavailablePark,
  isModelUnavailableParkRecoveryEligible,
  isErrorRecoveryEligible,
} from "./agents/agent-heartbeat-error-recovery.js";
import {
  MAX_HEARTBEAT_ERROR_RECOVERY_ATTEMPTS,
  HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON,
  HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON,
  HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
  resolveErrorRecoveryLimit,
  readHeartbeatErrorRetryCount,
  buildHeartbeatErrorRecoveryMetadata,
  incrementHeartbeatErrorRecoveryMetadata,
  resetHeartbeatErrorRecoveryMetadata,
  armHeartbeatThrottleCooldown,
  buildHeartbeatThrottleExhaustionMetadata,
  isHeartbeatThrottleCooldownActive,
  isHeartbeatErrorRecoverable,
  isModelUnavailablePark,
  isErrorRecoveryEligible,
  isHeartbeatManaged,
} from "./agents/agent-heartbeat-error-recovery.js";
import { isProviderThrottleEnvelopeError } from "./errors/transient-error-detector.js";
import {
  classifyHeartbeatRunOwner,
  heartbeatRunOwnerReasonCode,
  isHeartbeatRunReapAllowedForOwner,
  type HeartbeatRunOwnershipDeps,
  type HeartbeatRunOwnerVerdict,
} from "./agents/heartbeat-run-ownership.js";

/*
FNXC:ReportsHealth 2026-11-18-14:27 (RUFU-716):
The scheduler is the ONLY writer of the "timer fired, delivery withheld" row, and it writes the shape
the ONE shared browser-safe reader consumes — so the health pill, the fleet strip, and the reports-health
classifier all agree with the scheduler's own zombie audit about what a frozen `lastHeartbeatAt` means.
Imported from the subpath barrel (not a local copy) for the same reason RUFU-286 imports the throttle
reader from there: a second projection of this fact is the defect being removed.
*/
import {
  HEARTBEAT_TIMER_LIVENESS_METADATA_KEY,
  heartbeatTimerFireAgeMs,
  describeHeartbeatDeliverySkip,
  type HeartbeatTimerSkipReason,
} from "@fusion/core";


/** Parameter schema for the fn_heartbeat_done tool */
const heartbeatDoneParams = Type.Object({
  summary: Type.Optional(Type.String({ description: "Summary of what was accomplished this heartbeat" })),
});

const heartbeatHandoffParams = Type.Object({});

/**
 * Truncate a string to `maxChars`, appending a marker so callers can see
 * content was clipped.  Returns the original string unchanged when it fits.
 */
function truncatePrompt(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n... (truncated, ${text.length} chars)`;
}

/*
FNXC:HeartbeatIdlePromptObservability 2026-11-27-16:34 (RUFU-737):
THE COST OF AN IDLE WAKE HAS TO BE READABLE WHERE THE OPERATOR ALREADY LOOKS.

RUFU-268 made an admissible idle tick cost one question instead of a briefing, but it never recorded what
that question weighed. `GET /api/agents/:id/prompt-sizes` derives every number it shows from
`length(data->>'systemPrompt') + length(data->>'executionPrompt')` on the run row
(`register-agent-runtime-routes.ts`), and the `NOOP` branch returned upstream of the block that writes
those two fields. So the population this card exists to prove cheap was reported as free: the chart drew
`0` chars for a turn that in fact sent the preflight head plus the id list, the operator's acceptance
median was uncomputable, and a `0` sits in the mean of every neighbouring agent's chart. Measured red
before this change: `expected undefined to be 'You are one turn in a scheduled heart…'`, and
`expected 0 to be greater than 0` from the route's own derivation.

The rule this shape encodes: the sizes are the bytes, never a number. A `size-only` record (lengths with
no bodies) would read `length(NULL) = 0` through the same route and re-ship the same false green, so the
observation is written into the two fields the surface already reads, under the same `truncatePrompt
(..., 100_000)` bound and the same `prompt-size` log vocabulary the full path uses. What the idle turn
sent is `IDLE_PREFLIGHT_SYSTEM_PROMPT` plus exactly the request the caller passed to the model, so the
caller reports them from the send site rather than re-deriving them.

`template` names the turn that produced the bytes (`idle-preflight`), not the briefing template the
compact turn never assembled — a size recorded beside a template that was not used is a second, wrong
definition of a prompt size.
*/

/** The `template` label for the compact idle turn's `prompt-size` record. */
const IDLE_PREFLIGHT_PROMPT_TEMPLATE = "idle-preflight";

/** The exact bytes one compact idle turn put on the wire. */
interface IdlePreflightSentPrompts {
  systemPrompt: string;
  executionPrompt: string;
}

/**
 * The compact turn's outcome: the verdict plus, when the turn actually reached the model, the bytes it
 * sent. The verdict vocabulary is RUFU-268's unchanged (`noop` / `work` / `unavailable`); only the result
 * shape grew, so every existing consumer of the verdict reads the same three words.
 */
interface IdlePreflightTurnResult {
  verdict: IdlePreflightVerdict;
  /** Absent when the turn died before any bytes were sent — nothing honest can be reported then. */
  sent?: IdlePreflightSentPrompts;
}

/**
 * Build the per-tick **Identity Snapshot** block injected into every
 * heartbeat execution prompt.
 *
 * Why inline (not just a tool): plugin runtimes (openclaw, hermes, paperclip)
 * wrap external CLIs and may not propagate JS `customTools` callbacks to the
 * underlying agent. Embedding the snapshot in the prompt body guarantees the
 * agent always sees its identity regardless of runtime tool support.
 *
 * The full soul/instructions/memory content is already loaded in the system
 * prompt's Custom Instructions section. The snapshot intentionally carries
 * only presence flags + 8-char content hashes — enough to detect drift or
 * misload, without paying a multi-KB preview tax on every tick.
 */
function shortContentHash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 8);
}

type SnapshotFieldStatus = "loaded" | "unset" | "empty" | "load-error";

type SnapshotFieldState = {
  status: SnapshotFieldStatus;
  value?: string;
};

export function buildIdentitySnapshot(args: {
  agent: Agent;
  resolvedInstructions: SnapshotFieldState;
  workspaceMemory: SnapshotFieldState;
  /*
  FNXC:IdentitySnapshotPerObject 2026-12-13-23:55 (RUFU-1218):
  The producer's per-object clamp inventory. When present, the snapshot renders one line per clamp
  subject with that object's own measured size and ceiling; when absent (whole-resolution load-error
  or a caller that did not measure), no instruction-family count is printed at all — a size claim may
  only ever describe an object the producer actually measured.
  */
  clampInventory?: AgentInstructionClampInventory;
}): string {
  const { agent, resolvedInstructions, workspaceMemory, clampInventory } = args;

  const toSnapshotState = (value: unknown): SnapshotFieldState => {
    if (value === undefined || value === null) {
      return { status: "unset" };
    }
    const normalized = typeof value === "string" ? value.trim() : String(value).trim();
    if (!normalized) {
      return { status: "empty" };
    }
    return { status: "loaded", value: normalized };
  };

  const formatField = (
    field: SnapshotFieldState,
    source?: "inline" | "workspace",
  ): string => {
    if (field.status !== "loaded") {
      return field.status;
    }
    const sourceLabel = source ? `, source: ${source}` : "";
    return `loaded (${field.value!.length} chars, sha256:${shortContentHash(field.value!)}${sourceLabel})`;
  };

  /*
  FNXC:IdentitySnapshotPerObject 2026-12-13-23:55 (RUFU-1218):
  The instruction-family lines are rendered ONLY from the producer's per-object clamp inventory
  (agents/agent-instructions.ts), never from a size re-derived from the joined instructions string:
  one line per clamp subject, each carrying that object's own measured chars, its own ceiling and its
  hash, and a real trim is disclosed on the same line the size is claimed (rendered / source /
  overflow) so the agent never has to read engine stderr to learn its directives were cut. An
  unset/empty/rejected/absent/unreadable object renders its state and NEVER a character count — a
  failed read must not read as `0 chars`. The old merged `- instructions: loaded (N chars)` line is
  gone; `- instructions: load-error` survives as the whole-resolution failure state. The memory line
  keeps its pre-existing field-size claim: its render-truth contract belongs to RUFU-876 (never
  landed) and re-deriving it here would write the memory claim twice.
  */
  const formatInstructionClampReport = (
    label: string,
    report: InstructionClampReport | InstructionFileClampReport,
  ): string => {
    const { state } = report;
    if (
      state === "unset" ||
      state === "empty" ||
      state === "rejected" ||
      state === "absent" ||
      state === "unreadable"
    ) {
      return `- ${label}: ${state}`;
    }
    if (state === "loaded") {
      return `- ${label}: loaded (${report.renderedChars} chars of ${report.maxChars} max, sha256:${report.renderedHash})`;
    }
    return `- ${label}: clamped (rendered ${report.renderedChars} of ${report.sourceChars} source chars, ${report.clampedChars} over the ${report.maxChars} max, sha256:${report.renderedHash})`;
  };

  const formatPerformanceFeedbackReport = (
    label: string,
    report: PerformanceFeedbackClampReport,
  ): string => {
    if (report.state !== "loaded") {
      return `- ${label}: ${report.state}`;
    }
    return `- ${label}: loaded (${report.renderedChars} chars, sha256:${report.renderedHash})`;
  };

  const soulState = toSnapshotState(agent.soul);
  const inlineMemoryState = toSnapshotState(agent.memory);
  const memoryState = inlineMemoryState.status === "loaded"
    ? inlineMemoryState
    : workspaceMemory;
  const memorySource = inlineMemoryState.status === "loaded"
    ? "inline"
    : memoryState.status === "loaded" ? "workspace" : undefined;

  const instructionLines: string[] = [];
  if (clampInventory) {
    instructionLines.push(
      formatInstructionClampReport("instructionsText", clampInventory.instructionsText),
      formatInstructionClampReport("instructionsFile", clampInventory.instructionsFile),
      formatPerformanceFeedbackReport("performanceFeedback", clampInventory.performanceFeedback),
    );
  } else if (resolvedInstructions.status === "load-error") {
    instructionLines.push("- instructions: load-error");
  } else if (resolvedInstructions.status === "unset" || resolvedInstructions.status === "empty") {
    instructionLines.push(`- instructions: ${resolvedInstructions.status}`);
  }
  // loaded-without-inventory renders no line: no honest per-object count exists for the joined string.

  return [
    "## Identity Snapshot",
    "",
    "Full content is in the Custom Instructions section of your system prompt. Surface anomalies in your first text output before acting.",
    "",
    `- agentId: ${agent.id}`,
    `- name: ${agent.name}`,
    `- role: ${agent.role}`,
    clampInventory
      ? formatInstructionClampReport("soul", clampInventory.soul)
      : `- soul: ${formatField(soulState)}`,
    ...instructionLines,
    `- memory: ${formatField(memoryState, memorySource)}`,
  ].join("\n");
}

async function getHeartbeatMemorySettings(taskStore: TaskStore): Promise<Settings | undefined> {
  const maybeGetSettings = (taskStore as { getSettings?: () => Promise<Settings> }).getSettings;
  if (!maybeGetSettings) {
    return undefined;
  }
  return maybeGetSettings.call(taskStore);
}

/**
 * HeartbeatMonitor monitors agents via periodic polling.
 * Detects missed heartbeats, auto-terminates unresponsive agents,
 * and provides the Paperclip-style execution engine via executeHeartbeat().
 */
/**
 * FNXC:WorkflowLifecycleColumns 2026-08-01-07:20 (fleet — heartbeat terminal checks):
 * Is this task finished — resting in its own board's Complete lane?
 *
 * Both heartbeat call sites once used hardcoded terminal ids. Neither is cosmetic:
 *
 *   - the linked-task check clears an agent's assignment once its card is finished. Keyed on the
 *     literals, an agent on a renamed board stayed bound to a completed card indefinitely, so every
 *     later heartbeat ran with stale task context instead of picking up new work.
 *   - the worktree-acquisition retry gate runs its failure bookkeeping only for a NON-terminal task.
 *     A card resting in a renamed complete lane read as non-terminal, so an acquisition failure
 *     could stamp `status: "failed"` and an error onto work that was already done.
 *
 * Fail-soft to Done: an unresolvable workflow keeps the built-in answer rather than
 * treating every card as unfinished, which is the expensive direction here (the second site WRITES).
 */
export async function isTaskInTerminalLane(
  taskStore: TaskStore,
  task: { id: string; column: string },
  cache?: Map<string, import("@fusion/core").WorkflowIr>,
): Promise<boolean> {
  const columns = await resolveTaskLifecycleColumns(taskStore, task.id, cache).catch(() => undefined);
  /* DELIBERATE-LITERAL — the no-metadata fallback. Deleting it makes an unresolvable workflow read
     as NEVER terminal, which is the direction that writes: the second call site would then run its
     failure bookkeeping against finished work. Strictly worse than the legacy answer. */
  if (!columns) return task.column === "done";
  return task.column === columns.complete;
}

/*
FNXC:OverlapScheduling 2026-09-08-23:45 (RUFU-200):
Why a heartbeat must NOT acquire a worktree for a dependency-blocked planning-lane card.

The scheduler classifies a task with a retained `task.worktree` as a dormant file-scope lease holder,
which blocks any overlapping peer's admission. RUFU-198 sat in `todo` behind a paused, unparseable
RUFU-196: it could never dispatch, so it never reached any dispatch-time metadata recovery, and every
~15-minute heartbeat patrol called `acquireTaskWorktree` for it (RUFU-198 logged acquisition at 16:29,
16:44, 16:51 while parked `todo`/`queued`). Each patrol re-armed the very lease that blocked RUFU-199,
so the phantom outlived any sweep that cleared it — the deadlock was self-rearming.

RUFU-200 fixes the classification (a provably empty checkout is not a holder) and the reclaim
 candidacy (a blocked planning-lane holder is now recoverable). This guard closes the third door:
 a card that CANNOT dispatch must not be handed a checkout at all. A planning-lane card with unmet
 scheduling dependencies is precisely the shape that generates the phantom, so its patrol skips the
 acquisition and the session runs from the project root instead.

FNXC:OverlapScheduling 2026-09-09-05:31 (RUFU-200, CEO ruling 2026-09-08T19:30Z):
Unmet dependency edges are only ONE reason a planning-lane card is admitted-blocked. The dispatch
 gate also marks a card blocked by its OWN overlap signal — `task.overlapBlockedBy` (written at
 `executor/file-scope-lease-dispatch-gate.ts:163`) — which is the deps=[] variant of the identical
 self-rearming shape: the card has no dependency edges, but its retained checkout is the dormant
 lease refusing an overlapping peer's admission, and the card itself is held from dispatch by that
 same overlap episode. Handing it a checkout re-arms the lease it is supposed to be waiting out,
 so a planning-lane card with `overlapBlockedBy` set is admitted-blocked and MUST NOT acquire.
 `getUnmetSchedulingDependencies` returns [] for such a card — the block lives on the row, not on
 an edge — so the overlap signal is checked explicitly rather than through the dependency helper.

Scope kept deliberately narrow, per the task's constraints:
- WIP-lane cards keep acquiring: a card already executing owns its checkout regardless of deps.
- Planning cards with neither unmet deps nor an overlap block keep acquiring: their next patrol may
  legitimately dispatch.
- `isNoTaskRun` patrols never enter this path (they had no task checkout to begin with).
- The check is READ-ONLY. The guard clears nothing; only `reclaimSelfOwnedBranchConflicts` remains
  the writer of `worktree`/`branch`/`baseCommitSha` for this shape.

Returns the blocking ids (unmet dependency ids, or the overlap blocker id when the card has no
unmet deps) when the acquisition must be skipped, else null. Fail-soft to NOT skipping: if the
lane or the task list cannot be resolved, today's acquisition happens unchanged — withholding a
checkout on an unproven reading would break a card that is legitimately ready.
*/
/*
FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
Is an assignment wake's goal still live, i.e. is this agent still the one that should run this card?

An `assignment` wake is created at the moment `agent:assigned` fires, but the session it opens runs
minutes later — after the per-agent start lock and (since this task) after the task disposal
barrier. A transfer that lands inside that window makes the wake's goal stale: the previous owner
would open a session for a card it no longer owns and re-acquire a checkout the handoff just handed
over. That is the RUFU-260 signature (FN-2027 and FN-2029 in one run: two agents, two worktrees).

The executable lane is decided from workflow TRAIT FLAGS, not column literals, mirroring
`resolveLeaseRoles` in `executor/file-scope-lease-dispatch-gate.ts`: a review-role card is awaiting a
verdict its assignee cannot produce, and a complete/terminal card is finished work. Everything else
(ready/hold/intake/WIP) stays wakeable, because the engine's own resume sweep
(`executor/resume-task-for-agent.ts`) dispatches from those lanes too. The one literal is the
no-metadata fallback, which is the documented no-flags branch of each role helper — restating board
ids here would raise the lifecycle-column census ratchet.

Returns `undefined` when the wake is still live. Callers fail OPEN on an unreadable card or board:
withholding a legitimately-owned wake on an unproven reading strands the card with no owner, which
is the expensive direction.
*/
export async function resolveStaleAssignmentWakeReason(
  taskStore: TaskStore,
  agentId: string,
  taskId: string,
): Promise<"task-gone" | "assignee-transferred" | "lane-not-executable" | undefined> {
  let fresh: Awaited<ReturnType<TaskStore["getTask"]>> | undefined;
  try {
    // The wake carries a goal read BEFORE the wait; trust only the post-wait read.
    fresh = await taskStore.getTask(taskId);
  } catch {
    return undefined;
  }
  if (!fresh || fresh.deletedAt) return "task-gone";
  /*
  Only an AFFIRMATIVE other owner proves the card moved. `AgentStore.assignTask` binds the wake's
  provenance on the agent side (`agent.taskId`) and never writes `task.assignedAgentId`, so a row
  with no assignee is consistent with a live assignment wake — treating absence as a transfer would
  drop every wake whose card was bound through that primitive. A row naming somebody else is the
  RUFU-251 signature: the board moved the card while this wake was still carrying the old goal.
  */
  if (fresh.assignedAgentId && fresh.assignedAgentId !== agentId) return "assignee-transferred";
  try {
    const ir = await resolveWorkflowIrForTask(taskStore, fresh.id);
    const column = (ir as { columns?: Array<{ id: string; traits?: unknown }> } | undefined)
      ?.columns?.find((candidate) => candidate.id === fresh.column);
    const flags = column ? resolveColumnFlags(column as never) : undefined;
    if (isReviewColumnRole(flags, fresh.column) || isTerminalColumnRole(flags, fresh.column)) {
      return "lane-not-executable";
    }
  } catch {
    /* The board could not be read: keep the wake. See the fail-open note above. */
  }
  return undefined;
}

export async function heartbeatPlanningLaneAcquisitionSkip(
  taskStore: TaskStore,
  task: TaskDetail,
): Promise<string[] | null> {
  /* Two independent reasons a planning-lane card is admitted-blocked: unmet dependency edges, or
     its own overlap lease on a peer (CEO ruling 2026-09-08T19:30Z). Neither ⇒ today's acquire. */
  if (task.dependencies.length === 0 && !task.overlapBlockedBy) return null;
  const columns = await resolveTaskLifecycleColumns(taskStore, task.id).catch(() => undefined);
  const inPlanningLane = columns
    ? task.column === columns.hold || task.column === columns.intake
    /* DELIBERATE-LITERAL — the no-metadata fallback, the same fail-soft convention as
       `isTaskInTerminalLane` above: an unresolvable workflow keeps the built-in answer rather than
       silently disabling the guard (or, worse, disabling acquisition board-wide). */
    : task.column === "todo" || task.column === "triage";
  if (!inPlanningLane) return null;
  /* A card with no dependency edges provably has no unmet ones — `getUnmetSchedulingDependencies`
     filters `task.dependencies` — so the board read cannot change its verdict and this path does
     not depend on it. The overlap signal is the whole answer, and it lives on the row. */
  if (task.dependencies.length === 0) {
    return task.overlapBlockedBy ? [task.overlapBlockedBy] : null;
  }
  // FNXC:ListTasksExcludeLog 2026-10-12-16:20 (RUFU-615 tranche 4): this scan never reads task log or markers (no non-logger `.log` token in the file), so `slim` must not pay for hydrating the whole board's log. See list-tasks-slim-excludes-log.test.ts.
  const tasks = await taskStore.listTasks({ includeArchived: false, slim: true, excludeLog: true }).catch(() => null);
  if (!tasks) return null;
  const unmet = getUnmetSchedulingDependencies(task, tasks);
  if (unmet.length > 0) return unmet;
  /* Deps are all satisfied but the card's own dormant lease is blocking an overlapping peer: the
     overlap blocker id is the skip marker. Unmet deps win the label when both are present. */
  return task.overlapBlockedBy ? [task.overlapBlockedBy] : null;
}

/**
 * FNXC:HeartbeatReviewVerdict 2026-11-12-21:10 (RUFU-531):
 * The wake-side injection of `fn_record_review_verdict`, split out of the wake so the injection rule is a
 * tested seam rather than eleven hundred lines of `executeHeartbeatRun` with no honest caller-site test.
 *
 * Candidacy is ASKED of the verdict seam (`classifyReviewVerdictSurface`), never answered here, so it
 * keeps one authority: a workspace card, a missing/superseded `code-review` gate, FN-295's archived
 * remediation carrier, and a row that already carries `reviewInputFingerprint` all get NO tool. Handing the
 * agent an affordance that can only answer `no-live-gate` spends a turn on a refusal and invites it to
 * report a verdict that was never written - the silent-nondelivery class RUFU-531 exists to remove (RUFU-259:
 * six finished reviews, zero verdict rows, three dispatch attempts parked).
 *
 * A task read that fails withholds the tool. That is fail-closed in the only safe direction: the verdict was
 * not going to be writable either way, and a refusal the agent can read beats a tool over a row nobody can.
 *
 * FNXC:ReviewVerdictSurface 2026-11-28-07:05 (RUFU-1243):
 * The withheld branch now NARRATES ITSELF. RUFU-531 shipped the candidacy gate and stopped there, so a wake
 * that was refused the surface left no record of why: 26 owed-verdict wakes on 2026-11-27 produced a task
 * document plus self-authored prose and nothing attributable, and the three-attempt park could not be
 * explained from any board state. Candidacy is still asked of the seam and answered nowhere here — this call
 * site only reports which class the seam named, so the two authorities cannot drift. Narration is bounded to
 * one History line per (card, class, reviewer) per `WEDGE_RENOTIFY_COOLDOWN_MS`, writes no lifecycle state,
 * and cannot fail the wake: a refusal to assemble tools over a dead log sink would be the RUFU-1028 defect
 * re-imported through the notification path.
 */
export async function appendHeartbeatReviewVerdictTool(deps: {
  tools: ToolDefinition[];
  taskStore: TaskStore;
  agentId: string;
  taskId: string;
  runContext?: RunMutationContext;
}): Promise<void> {
  let live: Awaited<ReturnType<TaskStore["getTask"]>> | null = null;
  try {
    live = await deps.taskStore.getTask(deps.taskId);
  } catch {
    return;
  }
  if (!live) return;
  const decision = classifyReviewVerdictSurface(live);
  if (decision.writable) {
    deps.tools.push(
      createRecordReviewVerdictTool({
        store: deps.taskStore,
        agentId: deps.agentId,
        currentTaskId: deps.taskId,
        getRunContextFor: () => deps.runContext,
      }),
    );
    return;
  }
  /*
  Withheld. Announce it when the class says it must be announced, and stay silent when the card's own plan
  contract excluded the gate (AC4) or the row could not be read. Never allowed to throw: this is tool
  assembly on the heartbeat critical path.

  FNXC:ReviewVerdictSurface 2026-11-28-09:42 (RUFU-1243): this call sits in the task-scoped branch that runs
  for EVERY durable lane's wake — executor, triage, reviewer alike — so it is a reporter, never a decider of
  whether this wake was a review wake at all. `recordWithheldReviewVerdictSurface` answers that from the
  reviewer-run ledger or, failing that, from every conjunct of the shipped wake candidacy including the
  review-class-lane one; an executor wake bound to a `todo` card therefore writes nothing. Announcing here
  would have put "this card stays in review" onto cards that never entered review.
  */
  try {
    await recordWithheldReviewVerdictSurface({
      store: deps.taskStore,
      task: live,
      decision,
      reviewerAgentId: deps.agentId,
      runId: deps.runContext?.runId,
    });
  } catch {
    /* A dead board cannot be narrated; the wake proceeds and the withheld surface stays withheld. */
  }
}

/*
FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626):
The `AgentStore` task-ownership guards are constructor-mount checks. When a composition root
built the `AgentStore` without its constructor-only `taskStore`, these throws are an
environment configuration defect of the host process, not a verdict about the card, and they
must never surface as an unbounded `tool_error` or an ambiguous auto-claim warning. Measured:
on 2026-10-10 the heartbeat lane of agent-5683bf15 got
`{"text":"TaskStore not configured for task-handoff operations"}` twice while card RUFU-366
sat in `ready_todo` with no executable path. The predicate is the ONE classifier shared by
the handoff tool and the auto-claim catch; a new guard in this family must be added here, and
the non-matching errors stay loud (rethrow / plain warning), so a meaningful failure is never
silenced into "no candidates".
*/
const AGENT_STORE_TASK_MOUNT_GUARD =
  /TaskStore not configured for task-handoff operations|TaskStore not configured for task-claim operations|TaskStore handoff requires PostgreSQL persistence/;

/*
FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
The typed refusal `startRun` raises when the active row belongs to a dispatch this process must not
replace: the closed ownership verdict says a live peer owns it (`live-peer`), or liveness cannot be
proven either way (`unprovable` — and "cannot tell" withholds here exactly as it withholds in the
reapers). The caller's contract is to hand `liveRun` back as the wake's returned identity and open
nothing; swallowing this error into "continuing with new run" would re-create the clobber the card
exists to stop.
*/
export class HeartbeatDispatchRefusedError extends Error {
  /** The live run's row — the identity the refusing wake hands back. Never a synthetic row. */
  readonly liveRun: AgentHeartbeatRun;
  /** Closed set from `HeartbeatRunOwnerVerdict`: only the two withholding kinds reach this error. */
  readonly refusal: "live-peer" | "unprovable";

  constructor(liveRun: AgentHeartbeatRun, refusal: "live-peer" | "unprovable") {
    super(`Heartbeat dispatch refused for ${liveRun.agentId}: active run ${liveRun.id} is owned by a live process (${refusal})`);
    this.name = "HeartbeatDispatchRefusedError";
    this.liveRun = liveRun;
    this.refusal = refusal;
  }
}

/*
FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
The two closed vocabularies of the dispatch-contention record. `overlapAgeBucket` is a fixed age
band of the live run at the decision instant — `unknown` whenever the row could not be read — so the
count stays readable without any prose or timestamp formatting in the row.
*/
export type HeartbeatDispatchContentionOutcome = "refused" | "overlap-admitted";
export type HeartbeatDispatchOverlapAgeBucket = "lt-1m" | "1m-10m" | "10m-60m" | "gt-60m" | "unknown";

/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
Named because a DEFERRED closure has to carry the caller's exact terminal result to the retry. Inlining the
shape at `completeRunInner` left the retry with no type to hold, and re-deriving it from `Parameters<...>`
would let a future field be dropped from a pending closure silently.
*/
export interface HeartbeatRunCompletion {
      status: "completed" | "failed" | "terminated";
      exitCode?: number;
      sessionIdAfter?: string;
      usageJson?: { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens: number };
      resultJson?: Record<string, unknown>;
      stdoutExcerpt?: string;
      stderrExcerpt?: string;
      /*
      FNXC:AgentHeartbeat 2026-07-12-20:10:
      Failure classification (recoverable vs unrecoverable park, FN-7835/FN-7859) must run on the provider error MESSAGE, never on a stack-bearing detail string: stack frames contain classifier-triggering identifiers — e.g. `at withRateLimitRetry (.../rate-limit-retry.ts)` matches the usage-limit /rate[_\s]?limit/ pattern and would misclassify EVERY failed heartbeat as usage-limit/unrecoverable. `stderrExcerpt` keeps the full detail for run-detail observability; `errorMessage` (message-only) drives classification and `agent.lastError`.
      */
      /** Message-only failure text used for error classification and agent.lastError; falls back to stderrExcerpt. */
      errorMessage?: string;
      /** When true, preserve current agent state instead of forcing a terminal transition. */
      skipStateTransition?: boolean;
    }

export class HeartbeatMonitor {
  private store: AgentStore;
  private configStore: AgentStore;
  private pollIntervalMs: number;
  private heartbeatTimeoutMs: number;
  private maxConcurrentRuns: number;
  private onMissed?: (agentId: string, reason: string) => void;
  private onRecovered?: (agentId: string) => void;
  private onTerminated?: (agentId: string, reason: string) => void;
  private onRunStarted?: (agentId: string, run: AgentHeartbeatRun) => void;
  private onRunCompleted?: (agentId: string, run: AgentHeartbeatRun) => void;
  private onTaskAcquisitionExhausted?: (taskId: string, detail: string) => void;
  private taskStore?: TaskStore;
  private rootDir?: string;
  private messageStore?: MessageStore;
  private chatStore?: ChatStore;
  private pluginRunner?: import("./plugins/plugin-runner.js").PluginRunner;
  private reflectionStore?: ReflectionStore;
  private reflectionService?: AgentReflectionService;
  private selfImproveService?: SelfImproveServiceLike;
  private approvalRequestStore?: ApprovalRequestStore;
  private snapshotManager?: AutoClaimSnapshotManager;
  private secretsStore?: Pick<import("@fusion/core").SecretsStore, "listEnvExportable">;
  /*
  FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
  Per-(agent, outcome) episode dedupe for the dispatch-contention record, mirroring the
  `agent:assignment-wake-suppressed` precedent: at most one row per (agent, outcome) per floor window,
  with the episode's first sample counted, a 512-entry cap, and oldest-first eviction. A sustained
  contention at wake cadence must not flood the audit store — the bound is the window, not the wake.
  */
  private static readonly DISPATCH_CONTENTION_AUDIT_FLOOR_MS = 5 * 60 * 1000;
  private dispatchContentionEpisodes: Map<
    string,
    { outcome: HeartbeatDispatchContentionOutcome; emittedAtMs: number; contentionCount: number }
  > = new Map();

  private trackedAgents: Map<string, TrackedAgent> = new Map();
  /*
  FNXC:HeartbeatPreTrackCancellation 2026-10-13-03:07:
  A pause can arrive after durable run creation but before session tracking.
  Retain a run-owned cancellation fence across that setup interval so a
  persisted terminal row cannot be followed by a new provider prompt.
  */
  private pendingHeartbeatRuns: Map<string, PendingHeartbeatRun> = new Map();
  /*
  FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524):
  Engine-side mirror of the core write fence, one level up: a run whose row is terminal gets NO further
  rows offered at all.

  `acceptsRunEvent()` admits a provider callback while the tracked entry OR the pending-run ledger names the
  run, and `recoverUnresponsiveAgent` untracked the agent BEFORE it persisted `terminated` — after the
  untrack the run matched only the pending-ledger branch (cleared in `executeHeartbeat`'s `finally`, which
  a hung prompt never reaches), so a disposed-but-still-emitting session kept writing under the terminated
  runId. That is the mechanism behind 8,826 empty `fn_heartbeat_done` cycles in 174 episodes (worst file 922,
  `run-451c5d7b`), 36 of them still growing inside 24 h, all of them while the run row read `terminated`.

  `session.dispose()` is not the guarantee: pi exposes no in-repo API to interrupt an in-flight prompt loop
  (`packages/engine/src/pi.ts` dispose wrapper), which the harness in
  `heartbeat-unresponsive-recovery-bound.test.ts` reproduces by keeping callbacks firing after dispose.
  Bounded set — the fence is a brake on a live leak, not a ledger; an evicted runId can only re-open a log
  that is already proven closed, and core's own fence still refuses those rows.

  What eviction drops, and what it costs: 2,048 runIds is ~60 KB of strings at the ~30-byte id shape, and
  at a measured production rate of ~2.5 heartbeat runs/hour (20 743 run-log files spanning 2026-08-24 ->
  2026-11-22) one process would have to run ~34 days without a restart to reach it, so an eviction here is
  effectively unreachable. Were it reached, the dropped entry is the OLDEST closed runId, and the only
  consequence is that a callback for that long-dead run is offered to core once more — where core's own fence
  (or its one lazy terminality proof) refuses it. The bound is a memory cap, never a correctness property.
  FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta)
  */
  private readonly closedRunLogIds: Set<string> = new Set();
  private static readonly CLOSED_RUN_LOG_MAX = 2048;
  /*
  FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
  Post-terminal callback allowance per closed runId — the boundary's own result row, see
  {@link RUN_LOG_TERMINAL_TAIL_CALLBACKS}. A runId absent from this map is hard-closed, which is what every
  `terminated`/`failed` close asks for. Same FIFO bound and same insertion order as `closedRunLogIds` (the
  eviction above drops both keys together), so the two never disagree about what is closed; an evicted runId
  loses only its unspent allowance, which refuses a row rather than admitting one.
  */
  private readonly closedRunLogTails: Map<string, number> = new Map();
  /**
   * Settle signal per in-flight execution body, keyed by runId and resolved in `executeHeartbeat`'s
   * `finally`. Recovery may run when no tracked entry exists, so it cannot carry this.
   */
  private readonly runSettleSignals: Map<string, HeartbeatRunSettleSignal> = new Map();
  private agentStartLocks: Map<string, Promise<unknown>> = new Map();
  private pollInterval: NodeJS.Timeout | null = null;
  private mailboxWakeInterval: NodeJS.Timeout | null = null;
  private mailboxWakeReconciling = false;
  /** Invalidates reconciliation continuations that outlive a monitor lifecycle. */
  private mailboxWakeGeneration = 0;
  /*
  FNXC:AgentHeartbeat 2026-10-23-06:39:
  New unread rows can shift a newest-first offset forward forever, leaving an
  older forced CLI wake behind an advancing positional page. Retain the last
  inspected `(createdAt, id)` instead so each bounded scan resumes below a
  stable durable row regardless of later inbox inserts.
  */
  private mailboxWakePageCursors: Map<string, { createdAt: string; id: string }> = new Map();
  /*
  FNXC:AgentHeartbeat 2026-10-23-06:49:
  A stable older-page cursor cannot see mail inserted above it while backlog traversal
  is in progress. Retain the newest observed watermark too, so each bounded scan
  checks the newly inserted interval before resuming the older cursor without
  returning to moving offset pagination.
  */
  private mailboxWakeNewestCursors: Map<string, { createdAt: string; id: string }> = new Map();
  /*
  FNXC:AgentHeartbeat 2026-10-23-07:03:
  An above-watermark interval can itself exceed one bounded page. Keep a stable
  upper head and a descending page cursor so ordinary mail cannot indefinitely
  hide a forced CLI wake behind the first full page.
  */
  private mailboxWakeAbovePageCursors: Map<string, { createdAt: string; id: string }> = new Map();
  private mailboxWakeAboveHeads: Map<string, { createdAt: string; id: string }> = new Map();
  /*
  FNXC:MailboxWakeDeferral 2026-11-11-08:43:
  Per-recipient no-action verdicts, so a pass over an undrainable unread backlog costs a Set lookup per
  already-decided row instead of a recipient read plus a log line. See the constant block for the full
  contract (what may be remembered, what invalidates it, what bounds it).
  */
  private mailboxWakeDeferrals: Map<string, MailboxWakeDeferralEpisode> = new Map();
  /*
  FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
  Lifecycle-bound state for the durable layering: the backlog-probe throttle (one read per recipient
  per minute) and the fallback suppressor for the durable-write-unavailable case. Both are
  process-local by contract and cleared on start/stop; see `probeMailboxWakeBacklog` and
  `recordMailboxWakeDisposition`. The probe map is keyed by live agent ids from `listAgents()`, so
  it is bounded by the agent population, never by the backlog.
  */
  private mailboxWakeBacklogProbes: Map<string, number> = new Map();
  private mailboxWakeFallbackLog: RepeatSuppressedLog = createRepeatSuppressedLog();
  /** One serialized wake per recipient coalesces hook and durable observations. */
  private pendingMailboxWakes: Map<string, Message> = new Map();
  private isRunning = false;
  private agentUpdatedListener?: (agent: Agent) => void;
  /**
   * FNXC:AgentHeartbeat 2026-07-16-12:00:
   * FN-8184 keeps the last settings-derived multiplier warm for synchronous
   * config resolution and reports-health so each applies it exactly once.
   */
  private credentialRotator?: CredentialInstanceRotator;
  private cachedHeartbeatMultiplier = 1;
  private cachedHeartbeatMultiplierAt = 0;

  /** Tasks created per agent during heartbeat runs (keyed by agentId) */
  private runCreatedTasks: Map<string, Array<{ id: string; description: string }>> = new Map();

  /*
  FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
  One in-flight session per (agent, goal). `agentStartLocks` serializes run starts, which is exactly
  why it cannot prevent the duplicate: a second wake for a card the agent is already working queues
  behind the first, then opens a fresh session for the same goal (and `startRun` fails the active run
  on the way in). The claim is therefore keyed by GOAL, not by agent, and is taken synchronously in
  `executeHeartbeat` before the lock is queued on, so a wake arriving mid-session is refused instead of
  queued.

  `opened` exists so the refused wake can return the identity of the session it stood in for instead of
  fabricating a run row: the claimant resolves it once `startRun` returns. If the claimant never opens
  a run (it failed before that point), `opened` resolves undefined and the refused wake falls through
  and runs normally — a goal nobody is working on must not be swallowed.

  FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
  This claim is one layer of three, and it is not the one that covers a task-less timer tick. Above it, the
  scheduler's admission guards now refuse a wake while `HeartbeatMonitor.hasLiveHeartbeatSession` names the
  agent, which is the layer that catches the "row already closed at the done boundary, session not yet
  released" window; a timer tick carries no wake-goal task id, so neither this map nor `agentStartLocks` says
  anything about it. Below it, `withAgentStartLock` still serialises starts. Each layer answers a different
  question — is the lane busy here, is this goal already claimed, may two starts interleave — and no one of
  them may be read as the reason a duplicate did not happen.
  */
  private wakeGoalClaims: Map<string, HeartbeatWakeClaim> = new Map();

  /**
   * Per-agent unresponsive-recovery ledger — see `RecoveryEpisode` (STAS-308). Records the cooldown an
   * agent earns per recovery episode plus the tick that summoned it, so identical episodes are spaced
   * and a queued recovery wake can re-check the evidence it was dispatched on.
   */
  private recoveryEpisodes: Map<string, RecoveryEpisode> = new Map();
  /** FNXC:HeartbeatRunOwnership 2026-11-11-00:07: see `HeartbeatMonitorOptions.runOwnerDeps`. */
  private runOwnerDeps?: HeartbeatRunOwnershipDeps;

  constructor(options: HeartbeatMonitorOptions) {
    this.store = options.store;
    this.configStore = options.agentStore ?? options.store;
    this.pollIntervalMs = options.pollIntervalMs ?? 3_600_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 60000;
    this.maxConcurrentRuns = options.maxConcurrentRuns ?? 1;
    this.onMissed = options.onMissed;
    this.onRecovered = options.onRecovered;
    this.onTerminated = options.onTerminated;
    this.onRunStarted = options.onRunStarted;
    this.onRunCompleted = options.onRunCompleted;
    this.onTaskAcquisitionExhausted = options.onTaskAcquisitionExhausted;
    this.runOwnerDeps = options.runOwnerDeps;
    this.taskStore = options.taskStore;
    this.rootDir = options.rootDir;
    this.messageStore = options.messageStore;
    this.chatStore = options.chatStore;
    this.pluginRunner = options.pluginRunner;
    this.reflectionStore = options.reflectionStore;
    this.reflectionService = options.reflectionService;
    this.selfImproveService = options.selfImproveService;
    this.credentialRotator = options.credentialRotator;
    this.snapshotManager = options.snapshotManager ?? (this.taskStore ? new AutoClaimSnapshotManager({ taskStore: this.taskStore }) : undefined);
    this.secretsStore = options.secretsStore;
  }

  getChatStore(): ChatStore | undefined {
    return this.chatStore;
  }

  /**
   * Record that a heartbeat was ACKNOWLEDGED: persist the wake-signal cursor its board read covers, and
   * advance or clear the idle ladder that acknowledgement earned.
   *
   * FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268):
   * An acknowledged no-work heartbeat is the only evidence in the system that an agent asked "anything for
   * me?" and got "no", so it is the only thing allowed to buy that agent a longer wait. The cursor, the
   * ladder, and the audit row are therefore written by ONE function, called by both paths that can earn an
   * acknowledgement: the full session's completion tail and the compact idle pre-flight's NOOP. That
   * sharing is the point — the two paths' acknowledgement is then identical by construction rather than by
   * duplicated code, which is the failure RUFU-267 recorded for every pair of paths that each persisted
   * "what the agent last saw" in its own words.
   *
   * A run that was NOT acknowledged never reaches this function, so a failed or unacknowledged heartbeat
   * cannot advance the ladder. A run that FOUND work clears the ladder, because an agent that did
   * something is not idling — including a run that started with a task and handed it off mid-session, so
   * `isNoTaskRun` was true by the end: callers pass `startedUnassigned`, captured before the handoff and
   * terminal-lane-clear paths can rewrite it, precisely so a run that did real work cannot be scored idle.
   *
   * Metadata stays ids/counts/fixed enums: the step is a duration, never a sentence.
   */
  async recordAcknowledgedCompletion(params: {
    agent: Agent;
    runId: string;
    /**
     * False = this tick acknowledged that it found nothing to do, which advances the ladder.
     * True = work was found (or a probe said so), which clears it.
     */
    foundWork: boolean;
    /** Compute and persist the wake cursor. False for a WORK verdict whose full run writes its own. */
    withWakeCursor?: boolean;
    consumedMessageIds?: string[];
    roomEntryIds?: string[];
  }): Promise<{ heartbeatDoneAccepted?: true; wakeCursor?: Record<string, unknown> }> {
    const { agent, runId, foundWork } = params;
    const withWakeCursor = params.withWakeCursor !== false;
    const acknowledgement: { heartbeatDoneAccepted?: true; wakeCursor?: Record<string, unknown> } = {};

    if (withWakeCursor && this.taskStore) {
      try {
        acknowledgement.wakeCursor = {
          consumedMessageIds: params.consumedMessageIds ?? [],
          roomEntryIds: params.roomEntryIds ?? [],
          boardState: await collectBoardSignal({
            taskStore: this.taskStore,
            agent,
            autoClaimSnapshotManager: this.snapshotManager,
          }),
        };
      } catch (cursorErr) {
        // No cursor means the next tick has nothing to prove its silence against, so it dispatches. The
        // ladder must NOT advance either: an unproven read may not buy a deferral. Returning here keeps
        // that invariant structural instead of a rule a later edit has to remember.
        heartbeatLog.warn(`wake-cursor-unavailable for ${agent.id}: ${cursorErr instanceof Error ? cursorErr.message : String(cursorErr)}`);
        return acknowledgement;
      }
      acknowledgement.heartbeatDoneAccepted = true;
    }

    await this.applyIdleLadderTransition(agent, runId, foundWork);
    return acknowledgement;
  }

  /**
   * The only place that increments or clears `heartbeatIdleStreak`. Private on purpose: every other
   * caller goes through {@link recordAcknowledgedCompletion}, which is what keeps the streak, the sliding
   * anchor and the cursor a single episode instead of three fields that can disagree.
   */
  private async applyIdleLadderTransition(agent: Agent, runId: string, foundWork: boolean): Promise<void> {
    try {
      const prior = (agent.runtimeConfig ?? {}) as AgentHeartbeatConfig;
      const rawPrior = prior.heartbeatIdleStreak;
      const priorStreak = typeof rawPrior === "number" && Number.isFinite(rawPrior) && rawPrior > 0 ? Math.floor(rawPrior) : 0;
      if (foundWork && priorStreak === 0 && prior.heartbeatLastNoWorkAt === undefined) {
        // Nothing to clear: the overwhelmingly common task-heartbeat path writes no row and no agent row.
        return;
      }

      // The persisted streak is the TRUE run count; `resolveHeartbeatIdleDelayMs` clamps the ladder step.
      // Capping what we store would throw away "how long has this agent actually been idle", which is the
      // one number an operator asks when a card sat unclaimed.
      const nextStreak = foundWork ? 0 : priorStreak + 1;
      const runtimeConfig: Record<string, unknown> = { ...(agent.runtimeConfig ?? {}) };
      if (foundWork) {
        delete runtimeConfig.heartbeatIdleStreak;
        delete runtimeConfig.heartbeatLastNoWorkAt;
      } else {
        runtimeConfig.heartbeatIdleStreak = nextStreak;
        // The anchor SLIDES: it is the last acknowledged no-work tick, not the episode start. Anchored at
        // the start, elapsed time only grows, so from step 2 on every tick would already be past its own
        // deadline and the ladder would stop biting exactly when the backoff should be strongest.
        runtimeConfig.heartbeatLastNoWorkAt = new Date().toISOString();
      }
      /*
      FNXC:AgentConfigActorAttribution 2026-12-13-19:57 (RUFU-1116):
      The idle-ladder write is the measured revision-f7554fcf shape (heartbeatIdleStreak +
      heartbeatLastNoWorkAt). It must read source "engine", never the legacy human stamp, and
      carry the run id as its session so the persisted row names what moved and who touched it.
      */
      await this.store.updateAgent(agent.id, { runtimeConfig }, { ...AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT, sessionId: runId });

      const baseIntervalMs = typeof prior.heartbeatIntervalMs === "number" && Number.isFinite(prior.heartbeatIntervalMs) && prior.heartbeatIntervalMs > 0
        ? prior.heartbeatIntervalMs
        : DEFAULT_HEARTBEAT_INTERVAL_MS;
      const stepMs = foundWork ? 0 : resolveHeartbeatIdleDelayMs({ streak: nextStreak, baseIntervalMs });
      heartbeatLog.debug(
        `idle-ladder ${foundWork ? "cleared" : "advanced"} for ${agent.id}: streak ${priorStreak} -> ${nextStreak}${foundWork ? "" : ` step=${stepMs}ms`}`,
      );
      await emitBoundedRunAudit(this.taskStore, {
        agentId: agent.id,
        runId,
        domain: "database",
        mutationType: "agent:heartbeat-idle-ladder",
        target: agent.id,
        // ids / counts / a duration only. One row per ladder CHANGE (not per deferred tick), so an idle
        // episode costs a handful of rows instead of one per tick.
        metadata: {
          agentId: agent.id,
          outcome: foundWork ? "cleared" : "advanced",
          priorStreak,
          streak: nextStreak,
          stepMs,
        },
      });
    } catch (ladderErr) {
      // Losing the ladder costs one extra heartbeat, never a missed dispatch, so this cannot fail the run.
      heartbeatLog.warn(`idle-ladder-write-failed for ${agent.id}: ${ladderErr instanceof Error ? ladderErr.message : String(ladderErr)}`);
    }
  }

  /**
   * How much longer this agent's own ladder says a timer tick should wait, or 0 to dispatch now.
   *
   * FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268):
   * Every guard here refuses to defer rather than refusing to dispatch, because the asymmetry is the whole
   * safety argument: a wrongly-deferred tick is invisible to the operator, while one extra heartbeat is
   * merely the thing the ladder was supposed to save. So an assigned agent, an agent in error recovery, an
   * agent that never idled (no streak — the shape of every row written before RUFU-268), a missing or
   * corrupt anchor, or an unreadable cap setting all answer 0.
   */
  private async resolveIdleDeferralMs(
    agent: Agent,
    options: { intervalMs?: number; nowMs?: number } = {},
  ): Promise<number> {
    try {
      if (agent.taskId) return 0;
      if (agent.state === "error") return 0;

      const runtimeConfig = (agent.runtimeConfig ?? {}) as AgentHeartbeatConfig;
      const streak = runtimeConfig.heartbeatIdleStreak;
      if (typeof streak !== "number" || !Number.isFinite(streak) || streak <= 0) return 0;

      const capMs = await this.resolveIdleBackoffCapMs();

      return resolveHeartbeatIdleDeferralMs({
        streak,
        baseIntervalMs: options.intervalMs ?? runtimeConfig.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS,
        capMs,
        lastNoWorkAt: runtimeConfig.heartbeatLastNoWorkAt,
        nowMs: options.nowMs ?? Date.now(),
      });
    } catch (deferralErr) {
      heartbeatLog.warn(`idle-ladder-deferral-probe-failed for ${agent.id}: ${deferralErr instanceof Error ? deferralErr.message : String(deferralErr)}`);
      return 0;
    }
  }

  /**
   * The idle ladder's ceiling as configured: `settings.heartbeatIdleBackoffCapMs`, or the code-owned
   * 30-minute default when it is absent, non-positive, or unreadable.
   *
   * FNXC:HeartbeatIdleBackoff 2026-11-01-11:55 (RUFU-268):
   * Shared by the dispatch gate and the reports-health prompt so the two cannot disagree about how long
   * an agent is allowed to be silent: a cap the scheduler honours that the manager's own briefing does
   * not would have a manager nagging an agent the engine is deliberately leaving alone. A non-positive or
   * non-finite entry falls back to the default rather than 0 — a cap that read as zero would clamp every
   * ladder step away, which is a silent way of switching the feature off from a form field.
   */
  private async resolveIdleBackoffCapMs(): Promise<number> {
    if (!this.taskStore) return HEARTBEAT_IDLE_BACKOFF_DEFAULT_CAP_MS;
    try {
      const rawCap = (await this.taskStore.getSettings())?.heartbeatIdleBackoffCapMs;
      return typeof rawCap === "number" && Number.isFinite(rawCap) && rawCap > 0
        ? rawCap
        : HEARTBEAT_IDLE_BACKOFF_DEFAULT_CAP_MS;
    } catch (settingsErr) {
      heartbeatLog.debug(`idle-ladder-settings-unreadable: ${settingsErr instanceof Error ? settingsErr.message : String(settingsErr)}`);
      return HEARTBEAT_IDLE_BACKOFF_DEFAULT_CAP_MS;
    }
  }

  /**
   * Ask the one-line question. Tool-less in behaviour (`tools: "readonly"` is the narrowest set the
   * runtime seam offers, and the contract permits no action), with a constant head and a request that is
   * nothing but candidate ids.
   *
   * FNXC:HeartbeatIdlePreflight 2026-11-01-12:20 (RUFU-268):
   * The answer is read from `session.subscribe()` through the shared assistant-text capture rather than the
   * `onText` option, because `onText` is only wired by the pi runtime's own session creation
   * (`pi.ts createAssistantStreamCapture`); a CLI-adapter runtime would stream nothing into it and every
   * tick would silently fall back to the full path — the same class of one-runtime-only wiring that the
   * ladder's two scheduler sites had. One capture path, one text accumulator, so a reply can never be
   * counted twice into `NOOPNOOP`.
   *
   * Anything other than a clean answer — a provider error, a session that reported a state error, an empty
   * or ambiguous reply — returns `unavailable`, which the caller treats as "take the full path". That is the
   * direction this lane is required to fail in: a wasted session is a cost, a wrongly-skipped dispatch is a
   * stalled card, and only one of those is invisible to the operator.
   */
  private async runIdlePreflightTurn(
    agent: Agent,
    runId: string,
    settings: Settings | undefined,
    candidateIds: string[],
  ): Promise<IdlePreflightTurnResult> {
    let responseText = "";
    let sent: IdlePreflightSentPrompts | undefined;
    try {
      const models = resolveHeartbeatSessionModels(settings, agent.runtimeConfig, agent);
      const created = await createResolvedAgentSession({
        ...(this.taskStore ? { promptTelemetry: { store: this.taskStore, lane: "heartbeat" as const, agentId: agent.id } } : {}),
        sessionPurpose: "heartbeat",
        runtimeHint: extractRuntimeHint(agent.runtimeConfig),
        pluginRunner: this.pluginRunner,
        cwd: this.requireHeartbeatRootDir("idle-preflight"),
        systemPrompt: IDLE_PREFLIGHT_SYSTEM_PROMPT,
        tools: "readonly",
        customTools: [],
        fusionTools: [],
        mcpServers: [],
        ...(models.defaultProvider && models.defaultModelId
          ? { defaultProvider: models.defaultProvider, defaultModelId: models.defaultModelId }
          : {}),
        settings,
      });
      try {
        // agent-log-fidelity-allowlist: RUFU-268's preflight verdict is read into `responseText` and parsed in
        // memory — this capture writes no agent-log row, so it has no streamed-text fidelity to preserve.
        const capture = createAssistantStreamCapture({ onText: (delta: string) => { responseText += delta; } });
        const unsubscribe = created.session.subscribe?.((event: unknown) => { capture.handleAgentEvent(event); });
        /*
        FNXC:HeartbeatIdlePromptObservability 2026-11-27-16:34 (RUFU-737):
        Captured BEFORE the send, not after it: if the provider fails mid-call the bytes still went out,
        and a turn that cost them must not report that it cost nothing. This is the only site in the
        heartbeat that can see both halves of the compact turn — the head is the module constant and the
        request is built here — so the caller's prompt-size record is derived from these two strings and
        never from a re-derivation elsewhere.
        */
        const executionPrompt = buildIdlePreflightRequest(candidateIds);
        sent = { systemPrompt: IDLE_PREFLIGHT_SYSTEM_PROMPT, executionPrompt };
        try {
          await promptWithFallback(created.session, executionPrompt);
        } finally {
          if (typeof unsubscribe === "function") unsubscribe();
        }
        const stateError = created.session.state as { errorMessage?: string; error?: string } | undefined;
        const message = stateError?.errorMessage ?? stateError?.error;
        if (message) throw new Error(message);
      } finally {
        try { created.session.dispose(); } catch { /* best-effort cleanup */ }
      }
      return { verdict: parseIdlePreflightVerdict(responseText), sent };
    } catch (preflightErr) {
      heartbeatLog.debug(`idle-preflight-unavailable for ${agent.id} (${runId}): ${preflightErr instanceof Error ? preflightErr.message : String(preflightErr)}`);
      return { verdict: "unavailable", sent };
    }
  }

  /**
   * Write what the compact idle turn sent onto its own run row, so the prompt-size surface reports the
   * real cost of an idle wake instead of `0`.
   *
   * FNXC:HeartbeatIdlePromptObservability 2026-11-27-16:34 (RUFU-737):
   * The write reuses the full path's mechanism verbatim — `saveRun` with `truncatePrompt(..., 100_000)`
   * plus the same `prompt-size` log fields — because two call sites are acceptable and two definitions
   * of a prompt size are not. It re-reads the row rather than spreading the caller's in-memory copy,
   * because `recordAcknowledgedCompletion` has already persisted the acknowledgement onto it and a stale
   * local spread would silently erase `heartbeatDoneAccepted`, which is the field the NEXT tick's
   * suppression reads. Never throws: an observation that cannot be written must not turn an answered
   * idle tick into a failed run.
   */
  private async persistIdlePreflightPromptObservation(
    agent: Agent,
    run: AgentHeartbeatRun,
    sent: IdlePreflightSentPrompts | undefined,
  ): Promise<void> {
    if (!sent) return;
    try {
      const detail = (await this.store.getRunDetail(agent.id, run.id)) ?? run;
      const systemPrompt = truncatePrompt(sent.systemPrompt, 100_000);
      const executionPrompt = truncatePrompt(sent.executionPrompt, 100_000);
      await this.store.saveRun({
        ...detail,
        systemPrompt,
        executionPrompt,
      });
      promptSizeLog.log("prompt-size", {
        agentId: agent.id,
        role: agent.role,
        runId: run.id,
        template: IDLE_PREFLIGHT_PROMPT_TEMPLATE,
        systemChars: sent.systemPrompt.length,
        execChars: sent.executionPrompt.length,
        totalChars: sent.systemPrompt.length + sent.executionPrompt.length,
        // Structural, not measured: the only caller sits inside the no-task branch's `isNoTaskRun` guard.
        isNoTaskRun: true,
      });
      // Keep the caller's reference faithful for whichever reader returns the run afterwards.
      Object.assign(run, { systemPrompt, executionPrompt });
    } catch (promptPersistErr) {
      heartbeatLog.warn(`Failed to persist idle preflight prompts for ${agent.id}/${run.id}: ${promptPersistErr instanceof Error ? promptPersistErr.message : String(promptPersistErr)}`);
    }
  }

  /**
   * Decide whether a timer tick may spend an agent session, or has nothing newer to offer.
   *
   * FNXC:HeartbeatWakeDiscipline 2026-10-13 (STAS-300): the tick that follows an acknowledged,
   * completed heartbeat re-ran verbatim until the inbox happened to change — the acknowledgement was
   * never persisted, so nothing proved the previous run had already seen what the next one would
   * advertise. Suppression is the exception here, not the default: every uncertainty in this
   * decision (no prior run, a run that failed or never called `fn_heartbeat_done`, a cursor shape
   * this build does not recognise, a probe that cannot read the store) dispatches. An agent over
   * budget or over its budget threshold also dispatches, because that run record is the operator's
   * only evidence of the overspend.
   */
  async decideTimerWake(
    agent: Agent,
    options?: { source?: HeartbeatExecutionOptions["source"]; triggerDetail?: string; intervalMs?: number; nowMs?: number },
  ): Promise<TimerWakeDecision> {
    const source = options?.source ?? "timer";
    if (source !== "timer") {
      return { suppress: false, reason: `non-timer-source:${source}` };
    }
    if (options?.triggerDetail === "manual" || options?.triggerDetail === "ping") {
      return { suppress: false, reason: `explicit-wake:${options.triggerDetail}` };
    }
    if (!this.taskStore) {
      return { suppress: false, reason: "no-task-store" };
    }

    try {
      const budget = await this.store.getBudgetStatus(agent.id);
      if (budget?.isOverBudget) {
        return { suppress: false, reason: "budget-exhausted-observability" };
      }
      if (budget?.isOverThreshold) {
        return { suppress: false, reason: "budget-threshold-observability" };
      }

      const priorRuns = await this.store.getRecentRuns(agent.id, 5);
      const newestRun = priorRuns[0];
      if (!newestRun) {
        return { suppress: false, reason: "no-prior-run" };
      }
      if (newestRun.status !== "completed") {
        return { suppress: false, reason: `prior-run-${newestRun.status}` };
      }

      const cursor = parseHeartbeatWakeCursor(newestRun.resultJson);
      if (cursor.kind === "absent") {
        return { suppress: false, reason: "prior-run-unacknowledged" };
      }
      if (cursor.kind === "unsupported") {
        return { suppress: false, reason: "unrecognised-wake-cursor" };
      }

      const sinceIso = await this.resolveRoomMessageSinceIso(agent);
      const signals = await collectWakeSignals({
        taskStore: this.taskStore,
        agent,
        chatStore: this.chatStore,
        messageStore: this.messageStore,
        autoClaimSnapshotManager: this.snapshotManager,
        sinceIso,
      });

      // ONE definition of freshness for the whole gate: classify once, and let the kind decide both
      // whether this tick earns a session and which cost the agent is allowed to skip.
      const signalKind = classifyFresherWakeSignal(cursor.cursor, signals);

      if (signalKind === "none") {
        return { suppress: true, reason: "no-fresher-signal" };
      }

      /*
      FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268):
      A board-candidate reshuffle is the ONE kind of new signal an idle agent may be asked about later,
      or not asked about at all for a while. STAS-300 already made a tick whose signals are all at or
      behind the acknowledged cursor free, so the residual cost this ladder targets is exactly this branch:
      a card moved, appeared, or changed column, the agent looked and declined, and every following tick
      now spends a full briefing to re-learn nothing. Waiting that agent's ladder step is therefore the
      operator's explicit ask, and it is bounded twice over — only this branch, and never past the cap.

      Any other kind dispatches immediately. A message, a room entry, or a steering comment carries content
      the agent has not seen, so delaying it would trade an operator's expectation for a token saving.

      Why the ladder lives here rather than in a second scheduler gate: this decision is already reached
      from both scheduler wiring sites, so the ladder cannot be wired to one and forgotten on the other —
      which is the defect this step exists to prevent. A deferred tick is still distinguishable from a
      suppressed one by its reason code (`idle-backoff:<stepMs>` vs `no-fresher-signal`) in the log, and
      `agent:heartbeat-idle-ladder` is its durable row.
      */
      if (isIdleLadderEligibleWakeSignal(signalKind)) {
        const idleDeferralMs = await this.resolveIdleDeferralMs(agent, { intervalMs: options?.intervalMs, nowMs: options?.nowMs });
        if (idleDeferralMs > 0) {
          return { suppress: true, reason: `idle-backoff:${idleDeferralMs}` };
        }
      }

      // Any other kind of delta — content that arrived rather than a board that rearranged — dispatches.
      return { suppress: false, reason: "fresher-signal", fresherSignal: signalKind };
    } catch (error) {
      heartbeatLog.warn(`wake-signal-probe-failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
      return { suppress: false, reason: "probe-failed" };
    }
  }

  private async resolveRoomMessageSinceIso(agent: Agent, activeRunId?: string): Promise<string> {
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    try {
      const recentRuns = await this.store.getRecentRuns(agent.id, 10);
      const previousCompletedRun = recentRuns.find((candidate) => candidate.id !== activeRunId && candidate.endedAt);
      const candidateIso = previousCompletedRun?.endedAt ?? agent.lastHeartbeatAt ?? twentyFourHoursAgo;
      const candidateTime = Date.parse(candidateIso);
      if (!Number.isFinite(candidateTime)) {
        return twentyFourHoursAgo;
      }
      return new Date(Math.max(candidateTime, Date.now() - 24 * 60 * 60 * 1000)).toISOString();
    } catch (error) {
      heartbeatLog.warn(`Failed to resolve room-message lookback for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
      const fallbackTime = Date.parse(agent.lastHeartbeatAt ?? twentyFourHoursAgo);
      if (!Number.isFinite(fallbackTime)) {
        return twentyFourHoursAgo;
      }
      return new Date(Math.max(fallbackTime, Date.now() - 24 * 60 * 60 * 1000)).toISOString();
    }
  }

  private getPendingRoomMessagesSection(entries: Array<{ room: ChatRoom; messages: ChatRoomMessage[] }>, truncatedCount: number): string[] {
    if (entries.length === 0) {
      return [];
    }

    const lines = ["", "Pending Room Messages:"];
    for (const entry of entries) {
      lines.push(`- [room: ${entry.room.name} (${entry.room.id})]`);
      for (const message of entry.messages) {
        const normalized = message.content.replace(/\s+/g, " ").trim();
        const truncatedContent = normalized.length > 180 ? `${normalized.slice(0, 179)}…` : normalized;
        lines.push(`  - [from: ${message.senderAgentId ?? "user"}] [${message.id}] ${truncatedContent}`);
      }
    }
    if (truncatedCount > 0) {
      lines.push(`  - (${truncatedCount} more truncated)`);
    }
    return lines;
  }

  private async getRoomAmbiguityNoticesSection(
    agent: Agent,
    runId: string,
    entries: Array<{ room: ChatRoom; messages: ChatRoomMessage[] }>,
    audit: ReturnType<typeof createRunAuditor>,
  ): Promise<string[]> {
    if (!this.chatStore || entries.length === 0) {
      return [];
    }

    const lines: string[] = [];

    for (const entry of entries) {
      for (const message of entry.messages) {
        const detection = detectDeicticReference(message.content);
        if (!detection.isDeictic) {
          continue;
        }

        const roomTimeline = await this.chatStore.getRoomMessages(entry.room.id, { limit: 100 });
        const messageIndex = roomTimeline.findIndex((roomMessage) => roomMessage.id === message.id);
        if (messageIndex <= 0) {
          continue;
        }
        const recentMessages = roomTimeline.slice(Math.max(0, messageIndex - 15), messageIndex);
        const candidates = extractAntecedentCandidates(recentMessages);
        const decision = scoreReferentConfidence(candidates);
        const branch = decision.confidence === "high" ? "resolved" : "clarification";
        const promptBlock = renderAmbiguityPromptBlock({ ...decision, candidates }, message);

        if (lines.length === 0) {
          lines.push("", "Room Ambiguity Notices:");
        }

        lines.push(
          `- [room: ${entry.room.name} (${entry.room.id})] [message: ${message.id}] [branch: ${branch}]`,
          ...promptBlock.map((line) => `  - ${line}`),
        );

        await audit.database({
          type: "room:ambiguity:branch",
          target: message.id,
          metadata: {
            roomId: entry.room.id,
            agentId: agent.id,
            branch,
            candidateCount: candidates.length,
            cues: detection.cues,
          },
        });

        heartbeatLog.log(
          `[room-ambiguity] agent=${agent.id} run=${runId} room=${entry.room.id} messageId=${message.id} branch=${branch} candidates=${candidates.length}`,
        );
      }
    }

    return lines;
  }

  private async getRoomCoordinationNoticesSection(
    agent: Agent,
    runId: string,
    entries: Array<{ room: ChatRoom; messages: ChatRoomMessage[] }>,
    audit: ReturnType<typeof createRunAuditor>,
  ): Promise<string[]> {
    if (!this.chatStore || entries.length === 0) {
      return [];
    }

    const lines: string[] = [];

    for (const entry of entries) {
      for (const message of entry.messages) {
        try {
          const detection = detectTaskFilingIntent(message.content);
          if (!detection.isTaskFilingIntent) {
            continue;
          }

          const members = await this.chatStore.listRoomMembers(entry.room.id);
          if (countActiveAgentMembers(members) < 2) {
            continue;
          }

          const roomTimeline = await this.chatStore.getRoomMessages(entry.room.id, { limit: 100 });
          const messageIndex = roomTimeline.findIndex((roomMessage) => roomMessage.id === message.id);
          if (messageIndex < 0) {
            continue;
          }
          // messageIndex === 0 means no prior messages; coordination correctly defaults to claim.
          const recentMessages = messageIndex === 0
            ? []
            : roomTimeline.slice(Math.max(0, messageIndex - 15), messageIndex);

          const decision = decideRoomCoordination({
            detection,
            members,
            recentMessages,
            pendingSenderAgentId: message.senderAgentId ?? agent.id,
          });
          if (!decision) {
            continue;
          }

          if (lines.length === 0) {
            lines.push("", "Room Coordination Notices:");
          }

          lines.push(
            `- [room: ${entry.room.name} (${entry.room.id})] [message: ${message.id}] [branch: ${decision.branch}]`,
            ...renderRoomCoordinationPromptBlock(decision, message).map((line) => `  - ${line}`),
          );

          await audit.database({
            type: "room:coordination:branch",
            target: message.id,
            metadata: {
              roomId: entry.room.id,
              agentId: agent.id,
              branch: decision.branch,
              memberCount: decision.memberCount,
              intentCue: detection.cues[0] ?? null,
              priorClaimMessageId: decision.priorClaimMessageId ?? null,
              priorTaskId: decision.priorTaskId ?? null,
            },
          });

          heartbeatLog.log(
            `[room-coordination] agent=${agent.id} run=${runId} room=${entry.room.id} messageId=${message.id} branch=${decision.branch} members=${decision.memberCount}`,
          );
        } catch (err) {
          heartbeatLog.warn(`Room coordination notice failed for ${message.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    return lines;
  }

  private async getPendingRoomMessages(agent: Agent, sinceIso: string): Promise<WakeRoomSignal> {
    try {
      return await collectRoomSignal(this.chatStore, agent.id, sinceIso);
    } catch (error) {
      heartbeatLog.warn(`Failed to fetch room messages for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
      return { entries: [], total: 0, truncatedCount: 0 };
    }
  }

  private getApprovalRequestStore(): ApprovalRequestStore {
    if (!this.approvalRequestStore) {
      if (!this.taskStore) {
        throw new Error("HeartbeatMonitor missing taskStore for approval request persistence");
      }
      const layer = this.taskStore.getAsyncLayer();
      if (!layer) throw new Error("HeartbeatMonitor TaskStore is missing its PostgreSQL AsyncDataLayer");
      /* FNXC:PostgresSatelliteCutover 2026-07-14-17:30: Heartbeat approval requests share the authoritative project PostgreSQL layer; missing wiring fails clearly instead of falling back to SQLite. */
      this.approvalRequestStore = new ApprovalRequestStore(null, { asyncLayer: layer });
    }
    return this.approvalRequestStore;
  }

  /*
  FNXC:AgentProvisioningGate 2026-07-26-13:15:
  fn_agent_create / fn_agent_delete previously received no options here, which made the
  factory synthesize approvalMode "never" and disabled the provisioning approval gate for
  every production heartbeat lane. Always pass a real settingsProvider (guarded — lightweight
  test TaskStores may lack getSettings) plus the shared PostgreSQL-backed ApprovalRequestStore
  when the async layer is available. When no layer exists we deliberately pass no approval
  store: the factory then fails CLOSED (require-approval => DENY), never silently allows.
  */
  private buildAgentProvisioningToolOptions(taskStore: TaskStore): import("./agent-tools.js").AgentProvisioningToolOptions {
    const maybeGetSettings = (taskStore as { getSettings?: () => Promise<Settings> }).getSettings;
    const options: import("./agent-tools.js").AgentProvisioningToolOptions = {};
    if (typeof maybeGetSettings === "function") {
      options.settingsProvider = () => maybeGetSettings.call(taskStore);
    }
    const layer = typeof taskStore.getAsyncLayer === "function" ? taskStore.getAsyncLayer() : null;
    if (layer) {
      options.approvalRequestStore = new ApprovalRequestStore(null, { asyncLayer: layer });
    }
    return options;
  }

  private buildActionGateContext(agent: Agent, taskId?: string, runId?: string, projectDefaultPolicy?: { rules?: Partial<import("@fusion/core").AgentPermissionPolicy["rules"]>; toolRules?: import("@fusion/core").AgentPermissionPolicyToolRules }): AgentActionGateContext | undefined {
    const policy = resolveEffectiveAgentPermissionPolicy(agent.permissionPolicy, projectDefaultPolicy);
    return {
      agentId: agent.id,
      agentName: agent.name,
      isEphemeral: isEphemeralAgent(agent),
      taskId,
      runId,
      permissionPolicy: policy,
      createApprovalRequest: async (decision, args) => await this.getApprovalRequestStore().create({
        requester: { actorId: agent.id, actorType: "agent", actorName: agent.name },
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
        const latest = await this.getApprovalRequestStore().findLatestByDedupeKey({ requesterActorId: agent.id, taskId, dedupeKey });
        // FNXC:ApprovalRedemption 2026-07-26-14:30: decidedAt lets resolveGateOutcome apply the approval-grant TTL at redemption.
        return latest ? { id: latest.id, status: latest.status, decidedAt: latest.decidedAt } : null;
      },
      findPendingApprovalByDedupeKey: async (dedupeKey) => {
        const latest = await this.getApprovalRequestStore().findLatestByDedupeKey({ requesterActorId: agent.id, taskId, dedupeKey });
        return latest?.status === "pending" ? { id: latest.id } : null;
      },
      /*
      FNXC:AgentGating 2026-07-05-00:15:
      FN-7608: unlike TaskExecutor.buildActionGateContext, HeartbeatMonitor has
      no `activeSessions`/session-abort surface of its own -- permanent-agent
      heartbeat ticks are short stateless request/response cycles (each tick
      runs one bounded pi turn and returns; there is no long-lived in-flight
      session object to synchronously abort mid-turn). Pausing the task and
      agent here already prevents the NEXT heartbeat tick from running (the
      scheduler skips paused agents/tasks), so there is nothing further to
      suspend -- this closure intentionally has no session-abort call. If
      HeartbeatMonitor ever grows a persistent in-flight session surface, wire
      awaitAbortInFlightTaskWork-equivalent suspension here too.
      */
      pauseForApproval: async ({ approvalRequestId, decision }) => {
        if (taskId && this.taskStore) {
          // FNXC:ApprovalHold 2026-07-09-00:10: FN-7736 -- mirror executor.ts's
          // stamping of the canonical AWAITING_APPROVAL_PAUSE_REASON so
          // recovery/oversight code recognizes this hold on the task, not just
          // the agent's `pauseReason`.
          await this.taskStore.pauseTask(taskId, true, undefined, { pausedByAgentId: agent.id, pausedReason: AWAITING_APPROVAL_PAUSE_REASON });
          await this.taskStore.logEntry(
            taskId,
            `Approval required for ${decision.toolName}. Request ${approvalRequestId} created; task and agent paused awaiting decision.`,
          );
        }
        void emitApprovalMail({ messageStore: this.messageStore, approvalRequestId, toolName: decision.toolName, taskId, agentId: agent.id, agentName: agent.name });
        await this.store.updateAgentState(agent.id, "paused");
        await this.store.updateAgent(agent.id, { pauseReason: "awaiting-approval" });
      },
      markApprovalCompleted: async (approvalRequestId) => {
        await this.getApprovalRequestStore().markCompleted(approvalRequestId, {
          actor: { actorId: agent.id, actorType: "agent", actorName: agent.name },
          note: "Tool executed after approval",
          // FNXC:ApprovalRedemption 2026-07-26-14:35: ownership guard — an agent must not be able to burn another agent's approval by id.
          expectedRequesterActorId: agent.id,
        });
      },
    };
  }

  private buildPermanentAgentGatingContext(agent: Agent, taskId?: string, runId?: string, projectDefaultPolicy?: { rules?: Partial<import("@fusion/core").AgentPermissionPolicy["rules"]>; toolRules?: import("@fusion/core").AgentPermissionPolicyToolRules }): import("@fusion/core").PermanentAgentGatingContext | undefined {
    return {
      permissionPolicy: resolveEffectiveAgentPermissionPolicy(agent.permissionPolicy, projectDefaultPolicy),
      requester: { actorId: agent.id, actorType: "agent", actorName: agent.name },
      taskId,
      runId,
      // FNXC:AgentGating 2026-07-05-00:00:
      // FN-7609: operators approving a gated action need the real command/args,
      // and a stateless heartbeat retrying the same command must reuse a single
      // pending approval instead of minting duplicates. `summary` is now
      // payload-bearing (shared helper) and `approvalDedupeKey`/`command`/`cwd`
      // are persisted into targetAction.context so findPendingApprovalRequest
      // can match and the UI can render the payload without re-parsing.
      createApprovalRequest: async ({ category, toolName, args, approvalDedupeKey }) => await this.getApprovalRequestStore().create({
        requester: { actorId: agent.id, actorType: "agent", actorName: agent.name },
        taskId,
        runId,
        targetAction: {
          category,
          action: toolName,
          summary: buildAgentGatedActionSummary(toolName, args),
          resourceType: "tool",
          resourceId: toolName,
          context: {
            toolName,
            toolArgs: args,
            source: "agent-gating",
            ...(approvalDedupeKey ? { approvalDedupeKey } : {}),
            ...(typeof (args as Record<string, unknown> | undefined)?.command === "string"
              ? { command: (args as Record<string, unknown>).command }
              : {}),
            ...(typeof (args as Record<string, unknown> | undefined)?.cwd === "string"
              ? { cwd: (args as Record<string, unknown>).cwd }
              : {}),
          },
        },
      }),
      findPendingApprovalRequest: async (dedupeKey) => {
        const pending = await this.getApprovalRequestStore().list({ status: "pending", requesterActorId: agent.id, taskId, limit: 100 });
        return pending.find((request) => request.targetAction.context?.approvalDedupeKey === dedupeKey) ?? null;
      },
      /*
      FNXC:OutsideWorkflowClosure 2026-12-02-01:24:
      Status-aware read for the heartbeat's permanent gate, matching this monitor's own action-gate lookup.
      A pending-only read made an approved row invisible here, so a retried heartbeat tick minted a second
      approval for the decision the operator had already made — operator requirement (verbatim, 2026-12-02,
      direct chat): "ty ho posles ako fusion email na approve ale uz si ho neprecitas".
      */
      findApprovalRequestByDedupeKey: async (dedupeKey) => await this.getApprovalRequestStore().findLatestByDedupeKey({ requesterActorId: agent.id, taskId, dedupeKey }),
      markApprovalCompleted: async (approvalRequestId) => {
        await this.getApprovalRequestStore().markCompleted(approvalRequestId, {
          actor: { actorId: agent.id, actorType: "agent", actorName: agent.name },
          note: "Tool executed after approval",
          expectedRequesterActorId: agent.id,
        });
      },
      /*
      FNXC:AgentGating 2026-07-26-14:50:
      Gate-path parity (audit): the permanent gate now pauses on a pending
      approval exactly like this monitor's action-gate pauseForApproval —
      task-level AWAITING_APPROVAL_PAUSE_REASON hold plus agent pause — so a
      gated heartbeat agent stops instead of hunting for ungated workarounds.
      */
      pauseForApproval: async ({ approvalRequestId, toolName }) => {
        if (taskId && this.taskStore) {
          await this.taskStore.pauseTask(taskId, true, undefined, { pausedByAgentId: agent.id, pausedReason: AWAITING_APPROVAL_PAUSE_REASON });
          await this.taskStore.logEntry(
            taskId,
            `Approval required for ${toolName}. Request ${approvalRequestId} created; task and agent paused awaiting decision.`,
          );
        }
        await this.store.updateAgentState(agent.id, "paused");
        await this.store.updateAgent(agent.id, { pauseReason: "awaiting-approval" });
        void emitApprovalMail({ messageStore: this.messageStore, approvalRequestId, toolName, taskId, agentId: agent.id, agentName: agent.name });
      },
    };
  }

  /**
   * Start the heartbeat monitoring loop.
   * Safe to call multiple times - no-op if already running.
   */
  start(): void {
    if (this.isRunning) return;

    this.isRunning = true;
    /*
    FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626):
    Fail loudly at the boundary instead of letting the defect surface later as a raw
    `tool_error` on a lane that has no way to repair it. The monitor can hold a task-capable
    `taskStore` while the `AgentStore` it was handed was constructed without one (the mount
    is constructor-only and has no setter), which is exactly the composition-root shape that
    stranded executor-class cards behind `fn_task_handoff_to_workflow_executor` on 2026-10-10.
    One warn per start; it names the composition root as the owner of the repair.
    */
    if (this.taskStore && (this.store as AgentStore).taskStoreConfigured === false) {
      heartbeatLog.warn(
        "HeartbeatMonitor started with a task-capable TaskStore but an AgentStore constructed WITHOUT a TaskStore mount: fn_task_handoff_to_workflow_executor and auto-claim will fail with 'TaskStore not configured…'. This is a composition-root defect — the process that constructed this AgentStore must pass { taskStore } in its constructor (no setter exists).",
      );
    }
    const mailboxWakeGeneration = ++this.mailboxWakeGeneration;
    /*
    FNXC:MailboxWakeDeferral 2026-11-11-08:43:
    A deferral is a decision THIS monitor made from a recipient row it read. A new lifecycle re-reads those
    rows and must be free to reach its own verdict, so remembered verdicts never cross a start boundary.
    */
    this.mailboxWakeDeferrals.clear();
    /*
    FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
    The probe throttle and the fallback suppressor are lifecycle state like the memo: a new lifecycle
    must be free to observe and announce afresh, so neither crosses a start boundary. The durable stamp
    is deliberately NOT cleared here - it lives in the message row, and clearing it would defeat the
    convergence the stamp exists for.
    */
    this.mailboxWakeBacklogProbes.clear();
    this.mailboxWakeFallbackLog.reset();
    /*
    FNXC:HeartbeatTerminalBoundary 2026-10-13-02:14:
    CLI and extension processes can only persist a pause intent. The runtime
    that owns a live session consumes its project-scoped AgentStore update and
    performs cancellation; a row mutation must never impersonate cancellation.
    */
    this.agentUpdatedListener = (agent) => {
      // A run can be between startRun and trackAgent while session setup awaits.
      // Its pending fence is also monitor-owned and must consume a persisted pause.
      if (agent.state === "paused" && (this.trackedAgents.has(agent.id) || this.pendingHeartbeatRuns.has(agent.id))) {
        void this.stopRun(agent.id, { preservePausedState: true });
      }
      /*
      FNXC:MailboxWakeDeferral 2026-11-11-08:43:
      `state` and `messageResponseMode` are the inputs every remembered wake verdict rests on, and both
      arrive here. Dropping the recipient's episode on any persisted update means an operator who switches
      an agent to `immediate` is honored on the next pass rather than after some TTL lapses.
      */
      this.mailboxWakeDeferrals.delete(agent.id);
    };
    const eventStore = this.store as AgentStore & { on?: (event: string, listener: (agent: Agent) => void) => void };
    eventStore.on?.("agent:updated", this.agentUpdatedListener);
    if (this.messageStore) {
      this.messageStore.setMessageToAgentHook(this.handleMessageToAgent.bind(this));
      void this.reconcileUnreadMailboxWakes(mailboxWakeGeneration);
      this.mailboxWakeInterval = setInterval(() => {
        void this.reconcileUnreadMailboxWakes(mailboxWakeGeneration);
      }, MAILBOX_WAKE_RECONCILIATION_INTERVAL_MS);
    }
    // Warm heartbeat multiplier cache for sync health paths before reconcile.
    void this.warmHeartbeatMultiplierCache();
    // Reconcile any agents stuck in `state="running"` with no active run.
    // Past versions of governance-skip paths (budget/global-pause) called
    // completeRun with skipStateTransition=true after startRun had already
    // moved the agent to "running", leaving the row stuck. New runs no
    // longer leak this way, but pre-existing rows need a one-shot fix.
    void this.reconcileOrphanedRunningAgents();
    this.pollInterval = setInterval(() => {
      void this.checkMissedHeartbeats();
    }, this.pollIntervalMs);
  }

  private async emitStaleAgentAssignmentAudit(options: {
    agent: Pick<Agent, "id" | "state">;
    taskId: string;
    linkedTask: TaskDetail | null;
    hadFreshRun: boolean;
    hadActiveExecution: boolean;
    reason: string;
  }): Promise<void> {
    if (!this.taskStore) return;
    try {
      await createRunAuditor(this.taskStore, {
        runId: generateSyntheticRunId("heartbeat-stale-agent-assignment", options.taskId),
        agentId: "heartbeat-monitor",
        taskId: options.taskId,
        taskLineageId: options.linkedTask?.lineageId,
        phase: "reconcile-stale-agent-assignment",
      }).database({
        type: "task:reconcile-stale-agent-assignment" as DatabaseMutationType,
        target: options.agent.id,
        metadata: {
          agentId: options.agent.id,
          taskId: options.taskId,
          taskColumn: options.linkedTask?.column ?? null,
          agentState: options.agent.state,
          status: options.linkedTask?.status ?? null,
          blockedBy: options.linkedTask?.blockedBy ?? null,
          overlapBlockedBy: options.linkedTask?.overlapBlockedBy ?? null,
          hadFreshRun: options.hadFreshRun,
          hadActiveExecution: options.hadActiveExecution,
          reason: options.reason,
        },
      });
    } catch (error) {
      heartbeatLog.warn(
        `Failed to emit stale agent assignment audit for ${options.agent.id}/${options.taskId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Find agents in `state="running"` that are not actually running and flip
   * them to `"active"`. An agent is considered orphaned when either:
   *   (a) it has no active heartbeat run record, or
   *   (b) it is not in this monitor's in-memory tracked set AND its
   *       lastHeartbeatAt is older than 3× the configured timeout.
   *
   * Case (a) covers historical bypass paths (governance-skip, supersede-on-
   * startRun, safety-net run termination) that ended the run record but
   * never propagated the agent-state transition. Case (b) covers a process
   * that crashed mid-run, leaving both the run row and the agent row stuck.
   *
   * Called on monitor start AND periodically from the polling loop to keep
   * the system self-healing across versions. Best-effort — failures are
   * logged but do not block the caller.
   *
   * Complements SelfHealingManager.recoverAgentsRunningOnInactiveTasks():
   * heartbeat reconciliation handles stale/no-run conditions and the prompt-critical
   * parked todo/triage assignment drift before Reports Health Check renders.
   */
  private async reconcileOrphanedRunningAgents(): Promise<void> {
    try {
      const runningAgents = await this.store.listAgents({ state: "running", includeEphemeral: true });
      const now = Date.now();
      for (const agent of runningAgents) {
        let reason: string | null = null;
        let clearTaskLink = false;
        let taskIdToClear: string | null = null;
        let parkedProof: AgentTaskLinkExecutionProof | null = null;
        let linkedTask: TaskDetail | null = null;
        const activeRun = await this.store.getActiveHeartbeatRun(agent.id);
        if (!isEphemeralAgent(agent) && agent.taskId && this.taskStore) {
          linkedTask = await this.taskStore.getTask(agent.taskId);
          parkedProof = evaluateParkedAgentTaskLink({
            agent,
            linkedTask,
            activeRun,
            hasActiveAgentExecution: (agentId) => this.trackedAgents.has(agentId),
            now,
          });
          /*
          FNXC:AgentTaskStateDrift 2026-06-23-09:02:
          Reports Health Check must not render a durable direct report as running a parked todo/triage task unless a fresh heartbeat run or tracked executor signal proves live execution. Clearing Agent.taskId here preserves overlapBlockedBy on the task row; the file-scope lease remains the scheduler's source of truth.
          */
          /*
          FNXC:WorkflowResolvedColumns 2026-07-30-23:50 (unwired-parameter class, cf. #2803):
          `isParkedTaskColumn` has taken a resolved `parkedColumns` since its own conversion, but BOTH
          call sites here passed nothing and silently took the legacy `todo`/`triage` default. On a board
          whose hold and intake lanes are renamed the check returned false for every card, so this clear
          never fired: a durable agent kept its task link to a parked card with no live execution proof,
          and Reports Health Check went on rendering it as RUNNING.

          A resolved seam nobody wired is indistinguishable from no seam at all — which is exactly what
          the caller audit found five of.
          */
          /*
          FNXC:WorkflowResolvedColumns 2026-07-30-15:10 (#2820 review — greptile P1):
          MEMBERSHIP, not first-per-role. `resolveTaskLifecycleColumns` returns the FIRST column carrying
          each trait, so a workflow declaring TWO hold lanes (or a hold plus a second intake) had only one
          of them recognised as parked — a card in the secondary lane still read as live, and the stale
          link was never cleared for it. Same defect this fix exists to close, one degree narrower.

          `columnsWithFlag` returns EVERY column carrying the trait, so both halves are unions. This is the
          fifth time this program has hit first-per-role where it wanted membership; the two are not
          interchangeable and the compiler cannot tell them apart.
          */
          const parkedIr = await resolveWorkflowIrForTask(this.taskStore!, linkedTask.id).catch(() => undefined);
          const parkedColumns = parkedIr
            ? [...new Set([...columnsWithFlag(parkedIr, "hold"), ...columnsWithFlag(parkedIr, "intake")])]
            : [];
          if (isParkedTaskColumn(linkedTask, parkedColumns.length > 0 ? parkedColumns : undefined) && !parkedProof.shouldPreserveParkedLink) {
            reason = `parked ${linkedTask.column} task ${agent.taskId} without live execution proof`;
            clearTaskLink = true;
            taskIdToClear = agent.taskId;
          }
        }
        if (!reason && !activeRun) {
          reason = "no active run";
        } else if (!reason && activeRun && !this.trackedAgents.has(agent.id)) {
          const timeoutMs = this.resolveAgentConfig(agent.id).heartbeatTimeoutMs;
          const heartbeatAgeMs = getHeartbeatAgeMs(agent, now);
          // NOTE(FN-4278): this stale gate intentionally uses a per-run work-budget
          // multiplier (`heartbeatTimeoutMs × 3`) because this path is only for
          // untracked persisted `state="running"` rows where an in-memory tracked
          // session is absent. It is not the direct-report freshness classifier.
          // Freshness/staleness for active+idle reports is interval-based in
          // `buildReportsHealthSection()` and dashboard `agentHealth.tsx` via
          // `max(heartbeatIntervalMs × 4, 5m)` (FN-4255).
          /*
          FNXC:HeartbeatRunOwnership 2026-11-11-00:07: `!trackedAgents.has(agent.id)` proves only that
          THIS process has no session for the agent, and the run row is shared — so with a second Fusion
          host on the same database (measured 2026-11-10/11: a `--no-engine` UI process beside a
          `fn serve` engine host) every live peer run reached this branch and was terminated as an
          orphan, 10 of 17 runs in one hour on the same six agents. Ownership outranks staleness.
          */
          const ownerVerdict = classifyHeartbeatRunOwner(activeRun, this.runOwnerDeps);
          if (!isHeartbeatRunReapAllowedForOwner(ownerVerdict)) {
            heartbeatLog.log(
              `Heartbeat stale-run reap withheld reason=${heartbeatRunOwnerReasonCode(ownerVerdict)} agentId=${agent.id} runId=${activeRun.id}`,
            );
          } else if (hasAcceptedHeartbeatDone(activeRun.resultJson)) {
            /*
            FNXC:HeartbeatTerminalBoundary 2026-11-20-01:07 (RUFU-783):
            Same rule as the scheduler's reap, in the sweep that settles persisted `running` rows: an
            accepted done is positive evidence of finished work, so the `heartbeatTimeoutMs × 3` work
            budget is not what decides this row's fate. Closing it as `completed` (not `terminated`) keeps
            the heartbeat event `ok`, and the reconcile below still settles the agent and logs its own
            line, so nothing about the operator-visible story of this card changes except the verdict.
            */
            await this.closeHeartbeatRunAtDoneBoundary(agent.id, activeRun.id);
            reason = "accepted done never closed the run";
          } else if (!Number.isFinite(heartbeatAgeMs) || heartbeatAgeMs > timeoutMs * 3) {
            try {
              await terminatePersistedHeartbeatRun(
                this.store,
                agent.id,
                activeRun.id,
                `Reconciled stale run (no heartbeat for ${Number.isFinite(heartbeatAgeMs) ? formatDuration(heartbeatAgeMs) : "unknown"}; threshold ${formatDuration(timeoutMs * 3)})`,
              );
            } catch (runEndErr) {
              heartbeatLog.warn(`Failed to terminate stale run ${activeRun.id} for ${agent.id}: ${runEndErr instanceof Error ? runEndErr.message : String(runEndErr)}`);
            }
            reason = `stale heartbeat (${Number.isFinite(heartbeatAgeMs) ? formatDuration(heartbeatAgeMs) : "unknown"} since lastHeartbeatAt)`;
          }
        }
        if (!reason) continue;
        try {
          const staleAgentState = agent.state;
          await this.store.updateAgentState(agent.id, "active");
          if (clearTaskLink) {
            await this.store.syncExecutionTaskLink(agent.id, undefined);
            await this.emitStaleAgentAssignmentAudit({
              agent: { id: agent.id, state: staleAgentState },
              taskId: taskIdToClear!,
              linkedTask,
              hadFreshRun: parkedProof?.hasFreshRun ?? false,
              hadActiveExecution: parkedProof?.hasActiveExecution ?? false,
              reason,
            });
          }
          this.clearRunState(agent.id);
          heartbeatLog.log(`Reconciled orphaned running agent ${agent.id} → active (${reason})${clearTaskLink ? "; stale task link cleared" : ""}`);
        } catch (err) {
          heartbeatLog.warn(`Failed to reconcile orphaned running agent ${agent.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    } catch (err) {
      heartbeatLog.warn(`reconcileOrphanedRunningAgents scan failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Stop the heartbeat monitoring loop.
   * Does not untrack agents - they remain in memory.
   */
  stop(): void {
    if (this.messageStore) {
      this.messageStore.setMessageToAgentHook(() => {});
    }
    if (this.agentUpdatedListener) {
      const eventStore = this.store as AgentStore & { off?: (event: string, listener: (agent: Agent) => void) => void };
      eventStore.off?.("agent:updated", this.agentUpdatedListener);
      this.agentUpdatedListener = undefined;
    }
    if (!this.isRunning) return;

    this.isRunning = false;
    ++this.mailboxWakeGeneration;
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
    if (this.mailboxWakeInterval) {
      clearInterval(this.mailboxWakeInterval);
      this.mailboxWakeInterval = null;
    }
    this.pendingMailboxWakes.clear();
    this.mailboxWakePageCursors.clear();
    this.mailboxWakeNewestCursors.clear();
    this.mailboxWakeAbovePageCursors.clear();
    this.mailboxWakeAboveHeads.clear();
    // FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785): lifecycle-bound, cleared at the start boundary too.
    this.mailboxWakeBacklogProbes.clear();
    this.mailboxWakeFallbackLog.reset();
  }

  /**
   * Check if the monitor is currently running.
   */
  isActive(): boolean {
    return this.isRunning;
  }

  /**
   * Get the project root directory this monitor is bound to.
   * Returns undefined when not configured for execution.
   */
  getRootDir(): string | undefined {
    return this.rootDir;
  }

  /*
  FNXC:AgentTooling 2026-12-07-22:30 (RUFU-731):
  The heartbeat lane's research tools and idle-preflight session must be rooted at the project root, never
  at the process working directory. A host without a configured `rootDir` used to inherit the directory the
  server was launched from (the RUFU-334 incident shape), so research silently read another project's docs
  and memory and ran its synthesis/preflight sessions in that directory. A missing or blank root is now the
  named refusal `HEARTBEAT_ROOT_MISSING`, logged at warn (the preflight catch logs at debug, so without
  the warn the refusal would be invisible to an operator), not a silent fallback.

  Correction to the intake's characterization: this root is the research providers' READ root and the cwd of
  the synthesis/preflight sessions (ResearchProviderRegistry passes it to LocalDocsProvider, which scans
  docs/README/AGENTS/memory under it, and to LLMSynthesisProvider and WebSearchProvider, which open sessions
  with it as cwd) — not an artifact-write root.

  The protected-checkout policy stays the single cwd authority at the pi session seam:
  `resolveSessionBoundaryRoot` (packages/engine/src/pi.ts) applies `assertAgentCwdAllowed` to every
  createFnAgent session's cwd, including the preflight session and the providers' synthesis sessions. That
  policy refuses only a checkout an operator declared; it never covered a root that was never chosen, which
  is the earlier gap this guard closes where the lane PICKS its root. No second `assertAgentCwdAllowed`
  call is added here on purpose.

  Trim only — no resolve(), no normalization — so the value handed downstream is byte-identical to what
  was configured and a control can assert equality with it.
  */
  private requireHeartbeatRootDir(lane: "research-tools" | "idle-preflight"): string {
    const configured = this.rootDir?.trim();
    if (!configured) {
      heartbeatLog.warn(
        `HEARTBEAT_ROOT_MISSING lane=${lane}: heartbeat monitor has no rootDir configured; refusing to root the ${lane} at the process working directory. Configure the heartbeat monitor's rootDir (the project root).`,
      );
      throw new Error(
        `HEARTBEAT_ROOT_MISSING: heartbeat ${lane} requires an explicit project rootDir; heartbeat research tools and the heartbeat preflight session may not inherit the process working directory (RUFU-731). Configure the heartbeat monitor's rootDir (the project root).`,
      );
    }
    return configured;
  }

  /**
   * Register an agent for monitoring with optional session context.
   * @param agentId - The agent ID
   * @param session - Session with dispose() for cleanup
   * @param runId - The heartbeat run ID
   * @param sessionIdBefore - Optional session ID from before execution
   */
  trackAgent(
    agentId: string,
    session: AgentSession,
    runId: string,
    sessionIdBefore?: string,
    abortController?: AbortController,
  ): void {
    const tracked: TrackedAgent = {
      agentId,
      session,
      abortController,
      runId,
      eventFenceClosed: false,
      cancellationRequested: false,
      lastSeen: Date.now(),
      missedHeartbeatReported: false,
      sessionIdBefore,
    };

    this.trackedAgents.set(agentId, tracked);

    // Record initial heartbeat
    void this.store.recordHeartbeat(agentId, "ok", runId);
  }

  /**
   * Serialize run starts per agent to prevent concurrent execution.
   * @param agentId - The agent ID
   * @param fn - Function to execute with the lock
   */
  async withAgentStartLock<T>(agentId: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.agentStartLocks.get(agentId) ?? Promise.resolve();
    const operation = existing.then(
      async () => {
        try {
          return await fn();
        } finally {
          // Clean up accumulated run state for this agent at end of each serialized run.
          // This guarantees cleanup even when the run path throws without calling completeRun
          // (e.g., execution error before completeRun is reached, or completeRun itself throws).
          // Because withAgentStartLock serializes runs per agent, the finally runs after each
          // run completes but before the next concurrent call's callback starts.
          this.clearRunState(agentId);
          this.pendingHeartbeatRuns.delete(agentId);
        }
      },
      async (err) => {
        try {
          throw err;
        } finally {
          this.clearRunState(agentId);
          this.pendingHeartbeatRuns.delete(agentId);
        }
      },
    );
    this.agentStartLocks.set(agentId, operation);
    return operation as Promise<T>;
  }

  /**
   * Start a rich heartbeat run with full context capture.
   * Creates a structured run record and saves it to the run store.
   * @param agentId - The agent ID
   * @param options - Wakeup options with trigger context
   * @returns The created run
   */
  async startRun(agentId: string, options?: WakeupOptions): Promise<AgentHeartbeatRun> {
    /*
    Safety net: fail any existing active runs for this agent before creating a new one.
    This prevents accumulation of zombie runs when startRun is called multiple times
    (e.g., concurrent timer + on-demand triggers, or retries after crashes).

    FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
    The net used to terminate ANY active row unconditionally — including a row another live host is
    streaming into, and including this process's own live row when a raised ceiling admits a
    coexisting dispatch. It now asks two questions before writing:
    1. The closed ownership verdict: `live-peer`/`unprovable` is positive proof the row belongs to a
       live dispatch somewhere — refuse with `HeartbeatDispatchRefusedError` and let the caller hand
       the identity back. "Cannot tell" withholds here exactly as it withholds in the reapers.
    2. This process's lane ledgers: a `self`-owned row whose runId the tracked session or pending
       fence still names is a live sibling under a raised ceiling — leave it in place and open the
       new run beside it.
    Everything else (owner-gone, pid-recycled, unrecorded, or a self orphan with no live lane) keeps
    the terminate-and-replace path BYTE-IDENTICALLY, including its `stderrExcerpt` writer text: that
    sentence is the census fingerprint the 24h terminated-row attribution groups by, and a reworded
    excerpt would silently orphan every historical reader.
    */
    try {
      const existingRun = await this.store.getActiveHeartbeatRun(agentId);
      if (existingRun) {
        const ownerVerdict = classifyHeartbeatRunOwner(existingRun, this.runOwnerDeps);
        if (ownerVerdict.kind === "live-peer" || ownerVerdict.kind === "unprovable") {
          throw new HeartbeatDispatchRefusedError(existingRun, ownerVerdict.kind);
        }
        const inProcessRunId = this.trackedAgents.get(agentId)?.runId ?? this.pendingHeartbeatRuns.get(agentId)?.runId;
        if (inProcessRunId !== undefined && inProcessRunId === existingRun.id) {
          heartbeatLog.log(
            `Heartbeat startRun leaving live run ${existingRun.id} in place for ${agentId} (lane live here at a raised ceiling) — opening a coexisting run instead of terminating`,
          );
        } else {
          heartbeatLog.warn(
            `Agent ${agentId} has active run ${existingRun.id} — marking failed before starting new run`,
          );
          try {
            const existingDetail = await this.store.getRunDetail(agentId, existingRun.id);
            if (existingDetail) {
              await this.store.saveRun({
                ...existingDetail,
                endedAt: new Date().toISOString(),
                status: "terminated",
                stderrExcerpt: "Superseded by new heartbeat run (previous run was stale)",
              });
            }
            await this.store.endHeartbeatRun(existingRun.id, "terminated");
            this.clearRunState(agentId);
          } catch (failErr) {
            const failErrMessage = failErr instanceof Error ? failErr.message : String(failErr);
            heartbeatLog.warn(
              `Failed to terminate stale active run ${existingRun.id} for ${agentId}: ${failErrMessage} — continuing anyway`,
            );
          }
        }
      }
    } catch (activeRunCheckErr) {
      // The typed refusal is the guard's answer, not a check failure: it must reach the caller, not
      // be swallowed into "continuing with new run" (which would re-create the clobber it exists to stop).
      if (activeRunCheckErr instanceof HeartbeatDispatchRefusedError) throw activeRunCheckErr;
      const msg = activeRunCheckErr instanceof Error ? activeRunCheckErr.message : String(activeRunCheckErr);
      heartbeatLog.warn(`Failed to check for existing active run for ${agentId}: ${msg} — continuing with new run`);
    }

    // Ownership must be part of the initial active-row write. A later
    // saveRun would leave a brief observable no-PID row that stale recovery
    // correctly classifies as a legacy orphan.
    const run = await this.store.startHeartbeatRun(agentId, {
      invocationSource: options?.source ?? "on_demand",
      triggerDetail: options?.triggerDetail ?? "manual",
      contextSnapshot: options?.contextSnapshot,
      processPid: process.pid,
    });
    // Install the fence before the next await: AgentStore update events may
    // request a stop while startRun is checking the durable row.
    this.pendingHeartbeatRuns.set(agentId, { runId: run.id, cancellationRequested: false });

    // A cross-process pause can terminate this record while the creation
    // write above is in flight. Do not revive that explicit operator intent.
    const pendingRun = this.pendingHeartbeatRuns.get(agentId);
    const persistedRun = await this.store.getRunDetail(agentId, run.id);
    if (pendingRun?.runId === run.id && (
      pendingRun.cancellationRequested
      || persistedRun?.status === "completed"
      || persistedRun?.status === "failed"
      || persistedRun?.status === "terminated"
    )) {
      pendingRun.cancellationRequested = true;
      return run;
    }

    // Transition agent to running state
    try {
      await this.store.updateAgentState(agentId, "running");
    } catch (startRunErr) {
      heartbeatLog.warn(`updateAgentState(running) failed for ${agentId}: ${startRunErr instanceof Error ? startRunErr.message : String(startRunErr)} — continuing`);
    }

    this.onRunStarted?.(agentId, run);
    return run;
  }

  /*
  FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
  The effective dispatch ceiling for one agent: `agent.runtimeConfig.maxConcurrentRuns` resolved
  through `applyAgentRuntimeConfig`, the SAME clamp (`Math.max(1, Math.round(...))`) and the SAME
  default chain (monitor option -> agent setting) every other config reader uses. There is exactly
  one named ceiling; a second derivation would be a second policy. Absent or invalid, it is 1.
  */
  private resolveDispatchCeiling(agent: Agent | null | undefined): number {
    const result: ResolvedHeartbeatConfig = {
      pollIntervalMs: this.pollIntervalMs,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      maxConcurrentRuns: this.maxConcurrentRuns,
    };
    this.applyAgentRuntimeConfig(agent, result);
    return result.maxConcurrentRuns;
  }

  /**
   * FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
   * The composed liveness answer the choke-point guard consumes. `count` is the number of live
   * dispatches for this agent across BOTH authorities (never double-counting one run both can see);
   * `handback` is the live run's persisted identity for the refusing wake to return, or null when it
   * could not be resolved (the guard then fails open with a warn). `verdictKind` and
   * `storeReadOutcome` are fixed enums for the contention record — never prose.
   */
  private async evaluateLiveDispatches(agentId: string): Promise<{
    count: number;
    handback: AgentHeartbeatRun | null;
    liveRunId?: string;
    verdictKind?: HeartbeatRunOwnerVerdict["kind"];
    storeReadOutcome: "ok" | "failed";
  }> {
    const tracked = this.trackedAgents.get(agentId);
    const pending = this.pendingHeartbeatRuns.get(agentId);
    const inProcessRunId = tracked?.runId ?? pending?.runId;
    const inProcessLive = inProcessRunId !== undefined;

    let activeRun: AgentHeartbeatRun | null = null;
    let storeReadOutcome: "ok" | "failed" = "ok";
    try {
      activeRun = await this.store.getActiveHeartbeatRun(agentId);
    } catch (err) {
      storeReadOutcome = "failed";
      heartbeatLog.warn(
        `Heartbeat dispatch guard could not read the active run for ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    let verdictKind: HeartbeatRunOwnerVerdict["kind"] | undefined;
    let durableLive = false;
    if (activeRun) {
      const verdict = classifyHeartbeatRunOwner(activeRun, this.runOwnerDeps);
      verdictKind = verdict.kind;
      // The two withholding kinds are the only positive proof of a live dispatch across processes.
      // `self` with nothing tracked is this process's own orphan (reaper-able); owner-gone,
      // pid-recycled, and unrecorded are not live dispatches either.
      durableLive = verdict.kind === "live-peer" || verdict.kind === "unprovable";
    }

    if (storeReadOutcome === "failed") {
      // The in-process authority alone still answers: a tracked lane is live regardless of the row.
      return { count: inProcessLive ? 1 : 0, handback: null, liveRunId: inProcessRunId, storeReadOutcome };
    }

    if (activeRun && inProcessLive && activeRun.id === inProcessRunId) {
      // Both authorities name the same run: one live dispatch, one identity.
      return {
        count: 1,
        handback: await this.resolveRunIdentity(agentId, activeRun.id, activeRun),
        liveRunId: inProcessRunId,
        verdictKind,
        storeReadOutcome,
      };
    }

    let count = inProcessLive ? 1 : 0;
    if (activeRun && durableLive) count += 1;
    if (count === 0) {
      return { count: 0, handback: null, verdictKind, storeReadOutcome };
    }
    if (activeRun && durableLive) {
      // Cross-host evidence outranks the local ledger for the hand-back identity: it is the row the
      // other host is streaming into.
      return {
        count,
        handback: await this.resolveRunIdentity(agentId, activeRun.id, activeRun),
        liveRunId: activeRun.id,
        verdictKind,
        storeReadOutcome,
      };
    }
    return {
      count,
      handback: await this.resolveRunIdentity(agentId, inProcessRunId as string, null),
      liveRunId: inProcessRunId,
      verdictKind,
      storeReadOutcome,
    };
  }

  /**
   * FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
   * Resolve a run's persisted identity for hand-back. The detail read wins; the row already in hand
   * is the fallback; a failed read yields null (the caller fails open), because inventing a run row
   * is exactly what the dedupe contract forbids.
   */
  private async resolveRunIdentity(
    agentId: string,
    runId: string,
    fallback: AgentHeartbeatRun | null,
  ): Promise<AgentHeartbeatRun | null> {
    try {
      const detail = await this.store.getRunDetail(agentId, runId);
      return detail ?? fallback;
    } catch (err) {
      heartbeatLog.warn(
        `Heartbeat dispatch guard could not resolve run ${runId} for ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return fallback;
    }
  }

  /**
   * FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
   * Fixed age band of the live run at the decision instant. Unparseable or absent start times are
   * `unknown`, never a fabricated band — a bucket is a measurement, not an inference.
   */
  private overlapAgeBucketFrom(startedAt: string | undefined): HeartbeatDispatchOverlapAgeBucket {
    if (!startedAt) return "unknown";
    const startedMs = Date.parse(startedAt);
    if (!Number.isFinite(startedMs)) return "unknown";
    const ageMs = Date.now() - startedMs;
    if (ageMs < 60_000) return "lt-1m";
    if (ageMs < 600_000) return "1m-10m";
    if (ageMs < 3_600_000) return "10m-60m";
    return "gt-60m";
  }

  /**
   * FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
   * One bounded contention record per (agent, outcome) episode, deduped by the floor window with the
   * episode's first sample counted — the `agent:assignment-wake-suppressed` shape, applied to the
   * dispatch lane. Metadata stays ids/counts/fixed enums only; run rows, agent names, and error prose
   * never enter it. The bounded seam means an absent, throwing, or hanging sink cannot alter the
   * refusal, the admission, or the hand-back this record reports.
   */
  private async recordDispatchContention(params: {
    agentId: string;
    outcome: HeartbeatDispatchContentionOutcome;
    ceiling: number;
    liveDispatchCount: number;
    liveRunId?: string;
    refusedSource?: HeartbeatInvocationSource;
    overlapAgeBucket: HeartbeatDispatchOverlapAgeBucket;
    overlapVerdict?: HeartbeatRunOwnerVerdict["kind"];
    storeReadOutcome: "ok" | "failed";
  }): Promise<void> {
    const key = `${params.agentId}:${params.outcome}`;
    const episode = this.dispatchContentionEpisodes.get(key);
    const nowMs = Date.now();
    const due = !episode || nowMs - episode.emittedAtMs >= HeartbeatMonitor.DISPATCH_CONTENTION_AUDIT_FLOOR_MS;
    const contentionCount = (episode?.contentionCount ?? 0) + 1;
    this.dispatchContentionEpisodes.set(key, {
      outcome: params.outcome,
      emittedAtMs: episode && !due ? episode.emittedAtMs : nowMs,
      contentionCount,
    });
    if (this.dispatchContentionEpisodes.size > 512) {
      for (const oldestKey of [...this.dispatchContentionEpisodes.keys()].slice(0, 256)) {
        this.dispatchContentionEpisodes.delete(oldestKey);
      }
    }
    if (!due) return;

    await emitBoundedRunAudit(this.taskStore, {
      agentId: params.agentId,
      runId: `heartbeat-dispatch-contention:${params.agentId}`,
      domain: "database",
      mutationType: "agent:heartbeat-dispatch-contention",
      target: params.agentId,
      // ids / counts / fixed enums only — see the declaration's FNXC note in @fusion/core run-audit.ts.
      metadata: {
        outcome: params.outcome,
        ceiling: params.ceiling,
        liveDispatchCount: params.liveDispatchCount,
        ...(params.liveRunId ? { liveRunId: params.liveRunId } : {}),
        ...(params.refusedSource ? { refusedSource: params.refusedSource } : {}),
        overlapAgeBucket: params.overlapAgeBucket,
        ...(params.overlapVerdict ? { overlapVerdict: params.overlapVerdict } : {}),
        storeReadOutcome: params.storeReadOutcome,
        contentionCount,
      },
    });
  }

  /*
  FNXC:HeartbeatTerminalBoundary 2026-11-20-01:07 (RUFU-783):

  WHY THE COMPLETION BOUNDARY OWNS ITS OWN CLOSER.

  `fn_heartbeat_done` is the heartbeat's terminal boundary: the agent said, in the run log, that its work
  is finished. Until now accepting that line changed only an in-process boolean (`heartbeatCompletionLatched`)
  and aborted the session, while every durable consequence — the acknowledgement on the run row, the
  terminal `saveRun`, the agent leaving `running` — sat AFTER the awaited provider prompt in
  `executeHeartbeat`. A session that never settles after the abort therefore loses all of it. Measured on
  `agent-3ac88b82` (Audit Executor, cadence 3 600 000 ms): the run log ended with `fn_heartbeat_done`, the
  row stayed `status: "active"` and the agent stayed `state: "running"`, and the only thing that ever
  closed them was the cadence reclaim — `reason=orphaned-run-reaped elapsedMs=1502675`, then a second reap
  at `elapsedMs=3600565` — while Reports Health rendered `**stuck**` and told a manager agent to file an
  investigation task against a healthy, idle lane.

  So the writes that express "this run is over" move to the boundary that proves it. The cadence sweeps
  stay, demoted to what a reclaim is for: a crash backstop, reached only when no boundary ran.

  Ordering inside the boundary is the contract:
  1. the acknowledgement FIRST, so any other reader (the reclaim, the classifier, a later wake gate) sees
     positive evidence of accepted work before it sees a terminal row;
  2. the row closed as `completed`, which records a healthy heartbeat rather than the `missed` event a
     `terminated` close would write;
  3. the agent settled out of `running`.
  Every step is refuse-don't-overwrite: a row that is already terminal (an operator `stopRun`, a competing
  close) is left exactly as it is, because the close-once fence is what keeps a late settle from laundering
  an operator-visible cancel into a success.
  */

  /**
   * Persist the accepted-done acknowledgement onto the run row without touching its status or `endedAt`.
   *
   * Read-modify-write on purpose: the completion path owns this `resultJson` and writes it wholesale much
   * later, so the boundary may only ADD its own keys. Never throws — an acknowledgement that cannot be
   * written must not turn an accepted completion into a failed tool call.
   *
   * FNXC:HeartbeatDoneSinglePredicate 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
   * It also ANSWERS, because the caller has to know whether it is standing at a boundary at all. A run whose
   * row already records an accepted done is finished, and the only authority on that is the durable
   * {@link hasAcceptedHeartbeatDone} — the in-process latch is the fast path in front of it and nothing more.
   * Without this verdict the latch was the whole answer, so a second execution body under one runId (the
   * credential-rotation lane builds a fresh session, with a fresh closure, under the same run) re-accepted a
   * done the row had already recorded and re-drove a boundary whose close the store refused.
   */
  private async persistHeartbeatDoneAcknowledgement(
    agentId: string,
    runId: string,
    summary?: string,
  ): Promise<"accepted" | "already-accepted"> {
    try {
      const run = await this.store.getRunDetail(agentId, runId);
      if (!run) {
        heartbeatLog.warn(`Heartbeat done ack refused reason=no-run-detail agentId=${agentId} runId=${runId}`);
        return "accepted";
      }
      if (hasAcceptedHeartbeatDone(run.resultJson)) {
        // Close-once: a repeat `fn_heartbeat_done` under one runId must not re-stamp the boundary instant.
        return "already-accepted";
      }
      const acceptedAt = new Date().toISOString();
      await this.store.saveRun({
        ...run,
        resultJson: {
          ...(run.resultJson ?? {}),
          [HEARTBEAT_DONE_ACCEPTED_FIELD]: true,
          [HEARTBEAT_DONE_AT_FIELD]: acceptedAt,
          ...(!run.resultJson?.summary && summary ? { summary } : {}),
        },
      });
      heartbeatLog.log(
        `Heartbeat done ack recorded agentId=${agentId} runId=${runId} acceptedAt=${acceptedAt} source=heartbeat-done`,
      );
      /*
      FNXC:HeartbeatDoneSinglePredicate 2026-11-27-12:12 (RUFU-524):
      The verdict is the caller's instruction: `accepted` is what seeds the boundary's post-terminal tail and
      what lets the tool answer `Heartbeat complete. Summary: …`. Falling off the end of this `try` returned
      `undefined`, which read as "not accepted" everywhere it mattered — the tail never armed, so the healthy
      run's own result row stayed refused.
      */
      return "accepted";
    } catch (ackErr) {
      heartbeatLog.warn(
        `Heartbeat done ack refused reason=write-failed agentId=${agentId} runId=${runId} error=${ackErr instanceof Error ? ackErr.message : String(ackErr)}`,
      );
    }
    /*
    A store that could not be asked is not evidence of a finished run: answering the bounded refusal here
    would tell the model its round was a repeat when the ack never landed, and the row stays `active` for
    recovery to settle. Claim the acceptance, as the missing-row branch above does.
    */
    return "accepted";
  }

  /**
   * Close the run whose agent declared the work finished, and settle the agent out of `running`.
   *
   * `completed`, never `terminated`: `endHeartbeatRun` records a `missed` heartbeat for a terminated
   * close, so closing finished work that way would replace one false signal (a lane stuck at `running`)
   * with another (a lane that missed its heartbeat). The accepted done is the evidence that this run
   * reported in on time.
   */
  private async closeHeartbeatRunAtDoneBoundary(agentId: string, runId: string, tailCallbacks = 0): Promise<void> {
    /*
    FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524):
    The done boundary closes the row, so it closes the log.

    FNXC:RunLogTerminalFence 2026-11-27-12:12 (RUFU-524, RUFU-783 delta):
    `tailCallbacks` says whether the caller is standing INSIDE that boundary. Only the accepted call is: its
    close runs from the tool's own execute, so pi's `onToolEnd` for it is still to come. A reaper closing a
    row whose acknowledgement it merely READS (the stale-run sweep, the cadence reclaim) is standing nowhere,
    and passes nothing — as does every `terminated` or `failed` close.
    */
    this.markRunLogClosed(runId, tailCallbacks);
    await closePersistedRunAtDoneBoundary(this.store, agentId, runId, (a, r) =>
      this.settleAgentStateAfterRunClose(a, r),
    );
  }

  /**
   * Settle a persisted `running` badge once its run is closed.
   *
   * Deliberately narrower than `reconcileOrphanedRunningAgents`: no `clearRunState`, because the session
   * that just finished may still be alive in this process, and clearing here would release the wake-goal
   * claim a live run owns. The run's own tail (or the next `startRun` cleanup) keeps that ownership.
   *
   * Refuses when a NEWER run owns the lane in this process — settling then would cancel the badge of work
   * that is genuinely in flight — and when the agent is not `running` at all, which covers every pause:
   * a paused agent's state is `paused`, so pause authority can never be stepped on from here.
   */
  private async settleAgentStateAfterRunClose(agentId: string, runId: string): Promise<void> {
    const tracked = this.trackedAgents.get(agentId);
    if (tracked && tracked.runId !== runId) {
      heartbeatLog.log(
        `Heartbeat done settle skipped reason=newer-run-in-flight agentId=${agentId} runId=${runId} trackedRunId=${tracked.runId}`,
      );
      return;
    }
    await settleRunningBadgeAfterRunClose(this.store, agentId);
  }

  /**
   * The done boundary in one call: acknowledge, close, settle — in that order, and never throwing.
   *
   * The ordering is the contract every other reader depends on: the reclaim and the health classifier
   * both ask the row for positive evidence of accepted work, and evidence that appears only after the
   * row is terminal is a window in which a healthy lane is still reaped or still called `stuck`.
   *
   * FNXC:HeartbeatDoneSinglePredicate 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
   * It also REPORTS whether it stood at a boundary, because the caller must answer from that and not from its
   * own memory. A row that already carried the acknowledgement names a finished run — the only authority on
   * that is {@link hasAcceptedHeartbeatDone} — and a caller that answered "Heartbeat complete" anyway was
   * telling the model its round was fresh while the store refused the close.
   */
  private async settleRunAtDoneBoundary(
    agentId: string,
    runId: string,
    summary?: string,
  ): Promise<"accepted" | "already-accepted"> {
    try {
      const acknowledgement = await this.persistHeartbeatDoneAcknowledgement(agentId, runId, summary);
      /*
      The close runs either way. `closePersistedRunAtDoneBoundary` is refuse-don't-overwrite, so re-driving it
      on a terminal row changes nothing, while skipping it here would strand a row that carries the
      acknowledgement but never got its close (an earlier boundary whose close write failed).
      */
      await this.closeHeartbeatRunAtDoneBoundary(
        agentId,
        runId,
        acknowledgement === "accepted" ? RUN_LOG_TERMINAL_TAIL_CALLBACKS : 0,
      );
      return acknowledgement;
    } catch (settleErr) {
      // The completion tool call itself succeeded; a boundary that cannot persist must not fail it.
      heartbeatLog.warn(
        `Heartbeat done boundary refused reason=settle-threw agentId=${agentId} runId=${runId} error=${settleErr instanceof Error ? settleErr.message : String(settleErr)}`,
      );
      // Unknown verdict: never refuse a completion the store could not be asked about.
      return "accepted";
    }
  }

  /**
   * A prompt that settles AFTER its row is already terminal still owes the row what the closed row cannot
   * know about itself — usage, the session id, and the wake-cursor acknowledgement.
   *
   * Before this, `completeRun` returned at the first sight of a terminal status, which is how an
   * operator cancel or a cadence reclaim silently erased the run's accounting: the row kept no usage, no
   * summary and no `wakeCursor`, so the next timer tick had nothing to compare its silence against and
   * spent a full session re-deriving a board state that had not moved. Settling is also what this method
   * does — the badge, not the status.
   *
   * What it must never do is relabel the boundary: `status`, `endedAt`, `stderrExcerpt` and the operator's
   * `skipStateTransition` decision all stay exactly as the closing writer left them.
   */
  private async settleLateCompletionOnClosedRun(
    agentId: string,
    run: AgentHeartbeatRun,
    result: {
      usageJson?: { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens: number };
      sessionIdAfter?: string;
      resultJson?: Record<string, unknown>;
    },
    ownsAgentSlot: boolean,
  ): Promise<void> {
    if (ownsAgentSlot) {
      try {
        await this.store.saveRun({
          ...run,
          sessionIdAfter: run.sessionIdAfter ?? result.sessionIdAfter,
          usageJson: run.usageJson ?? result.usageJson,
          // The closed row wins every collision: this pass may add facts, never revise recorded ones.
          resultJson: { ...(result.resultJson ?? {}), ...(run.resultJson ?? {}) },
        });
      } catch (enrichErr) {
        heartbeatLog.warn(
          `Heartbeat late enrich refused reason=write-failed agentId=${agentId} runId=${run.id} error=${enrichErr instanceof Error ? enrichErr.message : String(enrichErr)}`,
        );
      }
      this.clearRunState(agentId);

      if (result.usageJson) {
        try {
          const agent = await this.store.getAgent(agentId);
          if (agent) {
            await this.store.updateAgent(agentId, {
              totalInputTokens: (agent.totalInputTokens ?? 0) + result.usageJson.inputTokens,
              totalOutputTokens: (agent.totalOutputTokens ?? 0) + result.usageJson.outputTokens,
            });
          }
        } catch (usageErr) {
          heartbeatLog.warn(
            `Agent ${agentId} usage update failed: ${usageErr instanceof Error ? usageErr.message : String(usageErr)} — continuing`,
          );
        }
      }
    }

    await this.settleAgentStateAfterRunClose(agentId, run.id);
    heartbeatLog.log(
      `Heartbeat late completion settled on closed run reason=already-terminal status=${run.status} agentId=${agentId} runId=${run.id} enriched=${ownsAgentSlot}`,
    );
  }

  /**
   * Remember that a run's row is terminal, so no engine path offers it another run-log row.
   *
   * The optional `tailCallbacks` is this run's post-terminal allowance — see
   * {@link RUN_LOG_TERMINAL_TAIL_CALLBACKS}. First writer wins and no closer ever re-seeds it: a run that
   * reached its boundary already owns exactly one boundary tail.
   *
   * @see HeartbeatMonitor.closedRunLogIds
   * FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524)
   * FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta)
   */
  private markRunLogClosed(runId: string, tailCallbacks = 0): void {
    if (!runId || this.closedRunLogIds.has(runId)) return;
    if (this.closedRunLogIds.size >= HeartbeatMonitor.CLOSED_RUN_LOG_MAX) {
      const oldest = this.closedRunLogIds.values().next().value;
      if (oldest !== undefined) {
        this.closedRunLogIds.delete(oldest);
        this.closedRunLogTails.delete(oldest);
      }
    }
    this.closedRunLogIds.add(runId);
    if (tailCallbacks > 0) this.closedRunLogTails.set(runId, tailCallbacks);
  }

  /** True once this process persisted (or is persisting) a terminal status for `runId`. */
  private isRunLogClosed(runId: string): boolean {
    return this.closedRunLogIds.has(runId);
  }

  /**
   * Spend one post-terminal callback for `runId`, answering whether this run's boundary is still owed a
   * row. A runId with no entry — every `terminated`/`failed` close and every spend — answers `false`.
   * FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta)
   */
  private consumeRunLogTerminalTail(runId: string): boolean {
    const owed = this.closedRunLogTails.get(runId);
    if (owed === undefined || owed <= 0) return false;
    if (owed === 1) this.closedRunLogTails.delete(runId);
    else this.closedRunLogTails.set(runId, owed - 1);
    return true;
  }

  /**
   * Arm the settle signal for one in-flight execution body.
   *
   * Recovery needs to ask "has the execution I just terminated actually finished?" and the only honest
   * witness is that body's own `finally`: the run row goes terminal at the `fn_heartbeat_done` boundary
   * long before the awaited provider prompt settles, so a row read can never answer it.
   * FNXC:HeartbeatRecoverySettleProof 2026-11-25-14:22 (RUFU-524)
   */
  private registerRunSettleSignal(runId: string): void {
    if (this.runSettleSignals.has(runId)) return;
    let resolve: () => void = () => {};
    const promise = new Promise<void>((r) => { resolve = r; });
    this.runSettleSignals.set(runId, { settled: false, promise, resolve });
  }

  /** Resolve the settle signal for a run whose execution body has finished, whatever its status is. */
  private settleRunExecution(runId: string): void {
    const signal = this.runSettleSignals.get(runId);
    if (!signal) return;
    signal.settled = true;
    this.runSettleSignals.delete(runId);
    signal.resolve();
  }

  /**
   * Has this run's execution body finished? Unknown (no signal, e.g. after a restart) counts as settled:
   * recovery must not hold a card forever on a run this process never ran.
   */
  private async waitForRunSettle(runId: string, graceMs: number): Promise<"settled" | "grace-elapsed" | "unknown"> {
    const signal = this.runSettleSignals.get(runId);
    if (!signal) return "unknown";
    if (signal.settled) return "settled";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const grace = new Promise<"grace-elapsed">((resolve) => {
      timer = setTimeout(() => resolve("grace-elapsed"), graceMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([signal.promise.then(() => "settled" as const), grace]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * When recovery held its dispatch, install the one-shot that makes the card runnable the moment the
   * execution it terminated settles. No second audit row: the hold is the event, this is its completion.
   */
  private dispatchHeldRecovery(agentId: string, runId: string): void {
    const signal = this.runSettleSignals.get(runId);
    // Already settled (or never seen by this process): release now rather than wait for the next cadence.
    if (!signal || signal.settled) {
      void this.releaseHeldRecovery(agentId, runId);
      return;
    }
    signal.promise
      .then(() => this.releaseHeldRecovery(agentId, runId))
      .catch((err: unknown) => {
        heartbeatLog.warn(`Held recovery release failed for ${agentId}/${runId}: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  /** Clear the pause recovery authored, so the agent becomes runnable again. Keeps the audit row singular. */
  private async releaseHeldRecovery(agentId: string, runId: string): Promise<void> {
    try {
      await this.resumeAgent(agentId, {
        triggerDetail: "unresponsive-recovery",
        triggerSource: "heartbeat-unresponsive",
        clearPauseReason: true,
        cascadeToTasks: false,
      });
      heartbeatLog.log(`Held unresponsive-recovery dispatched for ${agentId} after run ${runId} settled`);
    } catch (err) {
      heartbeatLog.warn(`Error resuming held agent ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Complete a heartbeat run with results.
   * @param agentId - The agent ID
   * @param runId - The run ID to complete
   * @param result - Execution results
   */
  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Steps 3-4):
  The terminal close of a heartbeat run is the write that DECIDES whether a reviewer lane looks busy. Before
  this card a `write CONNECTION_ENDED` during that close propagated out of `completeRun`, and the caller's
  safety net — `getRunDetail` + a second `completeRun` — died on the same dead connection, so the `agent_runs`
  row kept `ended_at IS NULL` and every later reader kept calling the lane busy. Measured: 134 such rows over
  four days, oldest 3.7 days, all of them `source = "timer"` and `result_json = {}` (created and never
  reached); 61 reviewer ticks in one 24 h window, at most one live.

  The closure is now DEFERRED, not lost: the same result the caller asked for is retried a bounded number of
  times, and the row is not touched again by anyone but the retry and the existing stuck-run sweeper. A
  transport drop returns normally here because the caller's `getRunDetail` would only read the same stale row
  and could not act on it; a non-transport error is rethrown untouched.
  */
  async completeRun(
    agentId: string,
    runId: string,
    result: HeartbeatRunCompletion,
  ): Promise<void> {
    try {
      await this.completeRunInner(agentId, runId, result);
    } catch (error) {
      const drop = reportStoreDrop({ store: this.taskStore ?? null, lane: "heartbeat-close", error, target: agentId });
      if (!drop.isTransport) throw error;
      this.deferRunClosure(agentId, runId, result, drop);
    }
  }

  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
  A terminal close whose write died on a dropped connection is owed, not forgiven. The pending registry holds
  the CALLER'S OWN result so a retry closes the row with what was decided then, never with something invented
  later. Bounded by `RUN_CLOSURE_MAX_ATTEMPTS`: past that the entry is released and the existing stuck-run
  sweeper owns the row — an unbounded retry would make this lane a second reaper that never admits defeat.
  */
  private readonly pendingRunClosures = new Map<string, {
    agentId: string;
    runId: string;
    result: HeartbeatRunCompletion;
    attempts: number;
    firstAtMs: number;
    timer?: ReturnType<typeof setTimeout>;
  }>();
  static readonly RUN_CLOSURE_MAX_ATTEMPTS = 3;
  static readonly RUN_CLOSURE_RETRY_MS = 5_000;

  /** Records a deferred closure, emits the one row that proves it was deferred, and arms the bounded retry. */
  private deferRunClosure(agentId: string, runId: string, result: HeartbeatRunCompletion, drop: StoreDropVerdict): void {
    const existing = this.pendingRunClosures.get(runId);
    const entry = existing
      ? { ...existing, attempts: existing.attempts + 1 }
      : { agentId, runId, result, attempts: 1, firstAtMs: Date.now() };
    this.pendingRunClosures.set(runId, entry);
    const exhausted = entry.attempts >= HeartbeatMonitor.RUN_CLOSURE_MAX_ATTEMPTS;
    heartbeatLog.warn(
      `heartbeat-run-closure-deferred agentId=${agentId} runId=${runId} attempt=${entry.attempts}`
      + ` maxAttempts=${HeartbeatMonitor.RUN_CLOSURE_MAX_ATTEMPTS} token=${drop.dropToken ?? "unknown"}`
      + ` burst=${drop.dropBurstCount}`
      + (exhausted ? " — retry budget spent, leaving the row to the stuck-run sweeper" : ""),
    );
    void emitBoundedRunAudit(this.taskStore ?? null, {
      agentId: "agent-heartbeat",
      runId: generateSyntheticRunId("heartbeat-run-closure", `${agentId}:${runId}`),
      domain: "database",
      mutationType: "agent:heartbeat-run-closure-deferred",
      target: agentId,
      metadata: {
        agentId,
        runId,
        attempt: entry.attempts,
        ageMs: Date.now() - entry.firstAtMs,
        outcome: "deferred",
      },
    });
    if (exhausted) {
      // The bound is spent: release the entry so this lane stops retrying, and say so above. The row stays
      // exactly as it is, which is what the existing stuck-run sweeper is for.
      this.forgetRunClosure(runId);
      return;
    }
    if (entry.timer) return; // a retry is already armed for this debt
    const timer = setTimeout(() => {
      void this.retryPendingRunClosure(runId, "timer");
    }, HeartbeatMonitor.RUN_CLOSURE_RETRY_MS);
    timer.unref?.();
    entry.timer = timer;
  }

  /**
   * Re-issues a deferred closure. Three verdicts, all recorded: the row was already terminal by someone else
   * (`dropped-already-terminal`), this retry closed it (`drained`), or the write died again and the entry stays
   * pending until its bound is spent (`deferred`, from `deferRunClosure`).
   */
  async retryPendingRunClosure(runId: string, source: "timer" | "reap"): Promise<void> {
    const entry = this.pendingRunClosures.get(runId);
    if (!entry) return;
    try {
      const detail = await this.store.getRunDetail(entry.agentId, runId);
      if (detail && (detail.status === "completed" || detail.status === "failed" || detail.status === "terminated")) {
        this.forgetRunClosure(runId);
        void emitBoundedRunAudit(this.taskStore ?? null, {
          agentId: "agent-heartbeat",
          runId: generateSyntheticRunId("heartbeat-run-closure", `${entry.agentId}:${runId}`),
          domain: "database",
          mutationType: "agent:heartbeat-run-closure-deferred",
          target: entry.agentId,
          metadata: {
            agentId: entry.agentId,
            runId,
            attempt: entry.attempts,
            ageMs: Date.now() - entry.firstAtMs,
            outcome: "dropped-already-terminal",
          },
        });
        return;
      }
      await this.completeRunInner(entry.agentId, runId, entry.result);
      this.forgetRunClosure(runId);
      void emitBoundedRunAudit(this.taskStore ?? null, {
        agentId: "agent-heartbeat",
        runId: generateSyntheticRunId("heartbeat-run-closure", `${entry.agentId}:${runId}`),
        domain: "database",
        mutationType: "agent:heartbeat-run-closure-deferred",
        target: entry.agentId,
        metadata: {
          agentId: entry.agentId,
          runId,
          attempt: entry.attempts,
          ageMs: Date.now() - entry.firstAtMs,
          outcome: "drained",
        },
      });
    } catch (error) {
      const drop = reportStoreDrop({
        store: this.taskStore ?? null,
        lane: "heartbeat-close",
        error,
        target: entry.agentId,
      });
      if (!drop.isTransport) {
        // Not a transport failure: the retry cannot fix it, and the lane must stay loud.
        heartbeatLog.warn(`heartbeat-run-closure-retry failed agentId=${entry.agentId} runId=${runId} source=${source}: ${error instanceof Error ? error.message : String(error)}`);
        this.forgetRunClosure(runId);
        return;
      }
      this.deferRunClosure(entry.agentId, runId, entry.result, drop);
    }
  }

  /** Number of closures this process currently owes. Exposed for the liveness test and the reap hook. */
  get pendingRunClosureCount(): number {
    return this.pendingRunClosures.size;
  }

  /*
  FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
  The two halves of a deferred closure live in two classes: the close is authored by `HeartbeatMonitor`, while
  the stale-run reap that would otherwise race it lives in `HeartbeatTriggerScheduler`. The scheduler therefore
  reads the registry through THIS interface rather than a second map — a second map is how two owners end up
  writing one run row.
  */
  hasPendingRunClosure(runId: string): boolean {
    return this.pendingRunClosures.has(runId);
  }

  /** Drain an owed closure before the reap decides anything. No-op when nothing is owed for that run. */
  async drainPendingRunClosure(runId: string): Promise<void> {
    if (!this.pendingRunClosures.has(runId)) return;
    await this.retryPendingRunClosure(runId, "reap");
  }

  private forgetRunClosure(runId: string): void {
    const entry = this.pendingRunClosures.get(runId);
    if (entry?.timer) clearTimeout(entry.timer);
    this.pendingRunClosures.delete(runId);
  }

  private async completeRunInner(
    agentId: string,
    runId: string,
    result: HeartbeatRunCompletion,
  ): Promise<void> {
    /*
    FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524):
    Every status `completeRun` writes is terminal, so from this line the run owes the log nothing. Marking
    BEFORE the persistence awaits is the point: the leak was the window in which the row was being closed
    while callbacks were still admitted.

    FNXC:RunLogTerminalFence 2026-11-27-12:12 (RUFU-524, RUFU-783 delta):
    Zero allowance for every close this method authors, including `completed`: the healthy boundary seeds its
    own tail from inside the tool execute (see `closeHeartbeatRunAtDoneBoundary`), and a run completed by the
    completion path has no accepted call whose result callback is still in flight. When the boundary already
    closed this run, the first-write-wins rule keeps that boundary's single tail.
    */
    this.markRunLogClosed(runId);
    const tracked = this.trackedAgents.get(agentId);
    const ownsTrackedRun = tracked?.runId === runId;
    // Close the callback boundary before any persistence await. A provider may
    // settle concurrently with this terminal transition.
    if (ownsTrackedRun && tracked) {
      tracked.eventFenceClosed = true;
    }
    if (ownsTrackedRun && tracked?.cancellationRequested) {
      result = {
        ...result,
        status: "terminated",
        stderrExcerpt: result.stderrExcerpt ?? "Run stopped by user",
      };
    }

    // Load and update the run
    const run = await this.store.getRunDetail(agentId, runId);
    if (!run) return;
    /*
    A late prompt can settle after stopRun or the cadence reclaim has persisted a terminal boundary.
    Never let its normal completion path overwrite that operator-visible result — but never let it walk
    away either. The early `return` this replaced also skipped `clearRunState` and the state transition,
    which is the second half of RUFU-783: a row closed by anyone other than the run's own tail left the
    agent persisted as `running` with no live run behind it, and the only thing that ever noticed was the
    once-an-hour reconcile that logged `(no active run)`. So the terminal case now settles what is
    unsettled and enriches what is missing, while status, endedAt and stderr stay untouched.
    */
    if (run.status === "completed" || run.status === "failed" || run.status === "terminated") {
      await this.settleLateCompletionOnClosedRun(agentId, run, result, !tracked || ownsTrackedRun);
      return;
    }

    let completionResult = result;

    // Merge accumulated task creations into resultJson
    const createdTasks = this.runCreatedTasks.get(agentId);
    const enrichedResultJson = createdTasks?.length
      ? { ...completionResult.resultJson, tasksCreated: createdTasks }
      : completionResult.resultJson;

    const completedRun: AgentHeartbeatRun = {
      ...run,
      endedAt: new Date().toISOString(),
      status: completionResult.status,
      exitCode: completionResult.exitCode,
      sessionIdBefore: tracked?.sessionIdBefore,
      sessionIdAfter: completionResult.sessionIdAfter,
      usageJson: completionResult.usageJson,
      resultJson: enrichedResultJson,
      stdoutExcerpt: completionResult.stdoutExcerpt,
      stderrExcerpt: completionResult.stderrExcerpt,
    };

    await this.store.saveRun(completedRun);

    // Clear accumulated run state for this agent.
    // Safe to call even when runCreatedTasks was already cleared by withAgentStartLock's
    // finally block (idempotent Map.delete), and necessary for direct completeRun calls
    // that bypass the lock (e.g., test scenarios, edge-case error paths).
    this.clearRunState(agentId);

    // Update cumulative usage on agent
    if (completionResult.usageJson) {
      try {
        const agent = await this.store.getAgent(agentId);
        if (agent) {
          await this.store.updateAgent(agentId, {
            totalInputTokens: (agent.totalInputTokens ?? 0) + completionResult.usageJson.inputTokens,
            totalOutputTokens: (agent.totalOutputTokens ?? 0) + completionResult.usageJson.outputTokens,
          });
        }
      } catch (usageUpdateErr) {
        heartbeatLog.warn(`Agent ${agentId} usage update failed: ${usageUpdateErr instanceof Error ? usageUpdateErr.message : String(usageUpdateErr)} — continuing`);
      }
    }

    // Budget governance: pause agent if over budget after usage update
    if (completionResult.usageJson && completionResult.status !== "failed" && completionResult.status !== "terminated") {
      try {
        const budgetStatus = await this.store.getBudgetStatus(agentId);
        if (budgetStatus.isOverBudget) {
          heartbeatLog.log(`Agent ${agentId} is over budget — pausing with reason "budget-exhausted"`);
          await this.store.updateAgentState(agentId, "paused");
          await this.store.updateAgent(agentId, { pauseReason: "budget-exhausted" });
          // Skip the normal state transition below since we already set the correct state
          completionResult = { ...completionResult, skipStateTransition: true };
        }
      } catch (budgetCheckErr) {
        heartbeatLog.warn(`Agent ${agentId} budget check failed: ${budgetCheckErr instanceof Error ? budgetCheckErr.message : String(budgetCheckErr)} — proceeding with normal state transition`);
      }
    }

    // Transition agent state based on result
    if (!completionResult.skipStateTransition) {
      try {
        if (completionResult.status === "failed") {
          const latestAgent = await this.store.getAgent(agentId);
          const errorRecoveryLimit = this.taskStore
            ? resolveErrorRecoveryLimit(await this.taskStore.getSettings().catch((settingsErr) => {
              heartbeatLog.warn(`Agent ${agentId} error-recovery limit lookup failed: ${settingsErr instanceof Error ? settingsErr.message : String(settingsErr)} — using default limit`);
              return undefined;
            }))
            : MAX_HEARTBEAT_ERROR_RECOVERY_ATTEMPTS;
          const retryCount = latestAgent ? readHeartbeatErrorRetryCount(latestAgent) : 0;
          const failedError = completionResult.errorMessage ?? completionResult.stderrExcerpt ?? "Run failed";
          const failedWithRecoverableError = isHeartbeatErrorRecoverable({ lastError: failedError });
          const failedWithUnrecoverableError = !failedWithRecoverableError && !isStaleWorktreeModuleResolutionError(failedError);
          /*
          FNXC:HeartbeatRecovery 2026-07-15-00:00:
          FN-8004 requires a typed TaskDeletedError from a heartbeat move racing soft-delete to bypass every error, exhaustion, and unrecoverable branch below. The task is already intentionally gone, so keep the durable agent active, clear stale recovery state, and retain only structured audit evidence.
          */
          if (isConcurrentSoftDeleteRaceError(failedError)) {
            const raceDetails = extractConcurrentSoftDeleteRaceDetails(failedError);
            const runWithSource = run as unknown as { source?: unknown };
            const runSource = typeof runWithSource.source === "string" ? runWithSource.source : undefined;
            const moveAttemptedAt = new Date().toISOString();

            await this.store.updateAgentState(agentId, "active");
            await this.store.updateAgent(agentId, {
              lastError: undefined,
              ...(latestAgent ? { metadata: resetHeartbeatErrorRecoveryMetadata(latestAgent) } : {}),
            }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
            heartbeatLog.log(`Agent ${agentId} heartbeat move skipped because task ${raceDetails?.taskId ?? "unknown"} was soft-deleted concurrently`);

            if (this.taskStore) {
              try {
                const audit = createRunAuditor(this.taskStore, {
                  runId,
                  agentId,
                  phase: "heartbeat",
                  source: runSource,
                });
                await audit.database({
                  type: "agent:heartbeat-move-skipped-soft-delete",
                  target: agentId,
                  metadata: {
                    agentId,
                    taskId: raceDetails?.taskId,
                    deletedAt: raceDetails?.deletedAt,
                    moveAttemptedAt,
                    source: runSource,
                  },
                });
              } catch (auditErr) {
                heartbeatLog.warn(`Agent ${agentId} soft-delete race audit failed: ${auditErr instanceof Error ? auditErr.message : String(auditErr)} — continuing`);
              }
            }
          } else {
          /*
          FNXC:HeartbeatRecovery 2026-07-11-19:57:
          FN-7835's primary timer path cannot rely on a future heartbeat to perform exhaustion bookkeeping: once retryCount reaches the limit, timer eligibility intentionally stops dispatching error-state agents. Park the agent paused on the failing boundary run so the bounded retry contract is reachable in production.
          */
          if (
            latestAgent
            && isHeartbeatManaged(latestAgent)
            && latestAgent.runtimeConfig?.enabled !== false
            && retryCount >= errorRecoveryLimit
            && retryCount > 0
            && failedWithRecoverableError
          ) {
            /*
            FNXC:ProviderThrottleIsTransient 2026-09-30-13:37 (RUFU-286):
            Exhaustion is what ends a throttle episode's WAIT: the park drops any still-unexpired
            `cooldownUntilAt`, because a `paused` card that advertised a re-probe instant would promise a
            retry nothing owns (the timer stops dispatching paused agents) and surfaces would read a live
            throttle pill off a durably parked agent. What keeps this card parked is the shared budget,
            never the wait, and it gets the same `error-retry-exhausted` park every other recoverable
            class gets — the fleet-wide throttle fix stays "more recoverable", never a coordinator-specific
            park reason.

            FNXC:ProviderThrottleIsTransient 2026-09-30-16:26 (RUFU-286 code review P0):
            The write is the exhaustion-specific builder, not the clearing one: `throttleStreak` stays on
            the row so the shared reader can classify this park `throttle-exhausted` ("the retries ran out
            while the provider kept throttling") instead of an unattributable exhausted park. The clearing
            builder used to erase that evidence on the most common exhaustion route (a failed run at the
            budget cap), while the run-entry exhaustion route — which writes no metadata at all — kept it,
            so the same park read differently depending on which lane noticed.
            */
            await this.store.updateAgentState(agentId, "paused");
            await this.store.updateAgent(agentId, {
              lastError: failedError,
              pauseReason: HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON,
              ...(latestAgent ? { metadata: buildHeartbeatThrottleExhaustionMetadata(latestAgent, retryCount) } : {}),
            }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
            heartbeatLog.warn(`Agent ${agentId} error recovery exhausted after ${retryCount}/${errorRecoveryLimit} attempts — pausing`);
            if (this.taskStore) {
              try {
                const runWithSource = run as unknown as { source?: unknown };
                const runSource = typeof runWithSource.source === "string" ? runWithSource.source : undefined;
                const audit = createRunAuditor(this.taskStore, {
                  runId,
                  agentId,
                  phase: "heartbeat",
                  source: runSource,
                });
                await audit.database({
                  type: "agent:error-retry-exhausted",
                  target: agentId,
                  metadata: { agentId, attempts: retryCount, limit: errorRecoveryLimit, source: runSource },
                });
              } catch (auditErr) {
                heartbeatLog.warn(`Agent ${agentId} error-retry exhaustion audit failed: ${auditErr instanceof Error ? auditErr.message : String(auditErr)} — continuing`);
              }
            }
          } else if (
            latestAgent
            && isHeartbeatManaged(latestAgent)
            && latestAgent.runtimeConfig?.enabled !== false
            && failedWithUnrecoverableError
          ) {
            /*
            FNXC:AgentHeartbeat 2026-07-12-18:34:
            FN-7859 keeps non-recoverable durable heartbeat failures from restart-looping, but parks them paused with an operator-visible reason instead of leaving them indefinitely in bare error.
            */
            await this.store.updateAgentState(agentId, "paused");
            await this.store.updateAgent(agentId, {
              lastError: failedError,
              pauseReason: HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON,
            });
            heartbeatLog.warn(`Agent ${agentId} heartbeat failed with unrecoverable error — pausing for operator action`);
            if (this.taskStore) {
              try {
                const runWithSource = run as unknown as { source?: unknown };
                const runSource = typeof runWithSource.source === "string" ? runWithSource.source : undefined;
                const audit = createRunAuditor(this.taskStore, {
                  runId,
                  agentId,
                  phase: "heartbeat",
                  source: runSource,
                });
                await audit.database({
                  type: "agent:error-parked-unrecoverable",
                  target: agentId,
                  metadata: { agentId, source: runSource },
                });
              } catch (auditErr) {
                heartbeatLog.warn(`Agent ${agentId} unrecoverable-error park audit failed: ${auditErr instanceof Error ? auditErr.message : String(auditErr)} — continuing`);
              }
            }
          } else {
            /*
            FNXC:ProviderThrottleIsTransient 2026-09-30-13:37 (RUFU-286):
            A provider throttle envelope (a 429 carrying `rate_limit_error` / `rate_limit_exceeded`, or an
            unambiguous request-rate code like AWS `ThrottlingException`) is a self-clearing accounting
            window, not an operator-actionable durable failure, so this recoverable branch arms the bounded
            re-probe instead of leaving the card in bare `error`

            FNXC:ProviderThrottleIsTransient 2026-10-01-06:20 (RUFU-286 code review P2):
            The example list names only tokens `isProviderThrottleEnvelopeError` actually carries. Google
            `RESOURCE_EXHAUSTED` is NOT one of them — Vertex/Gemini use that single code for both a
            per-minute request rate and a hard per-project quota, so classing it as a wait could backoff
            forever against a dead account; it keeps the ordinary bounded budget and parks
            `error-retry-exhausted`, which is visible. Listing it here promised a wait the code refuses.
            with only the plain heartbeat interval to wake it. The wait is written on THIS state write
            (`throttleStreak` + `cooldownUntilAt` in `metadata.heartbeatErrorRecovery`) so there is one
            durable record of "we are waiting, and until when"; the run-entry gate reads it back and
            defers until the horizon. Arming burns no budget unit — the failed re-probe at the horizon
            does, through the normal increment at run entry — and only the budget cap ends the episode,
            via the exhaustion park above (`error-retry-exhausted`). No arm on the durable park branch
            and none once the budget is exhausted: both would schedule a re-probe nothing owns.
            */
            const throttleArm = latestAgent && failedWithRecoverableError && isProviderThrottleEnvelopeError(failedError)
              ? armHeartbeatThrottleCooldown(latestAgent)
              : null;
            /*
            FNXC:ProviderThrottleIsTransient 2026-09-30-16:26 (RUFU-286 code review P0):
            A recoverable failure that is NOT a throttle envelope ends the throttle episode: the streak
            counted consecutive provider rate-limits, so carrying it past a socket hang-up or a model error
            would let a much later exhaustion park claim credit for a throttle that stopped happening. Only
            the stale attribution is cleared here — the clearing builder keeps the shared budget counter —
            and only when the row actually carries a streak, so ordinary non-throttle failures keep writing
            exactly the metadata they wrote before this change.
            */
            const staleThrottleEpisode = !throttleArm
              && latestAgent
              && readHeartbeatRecoveryState(latestAgent).throttleStreak > 0;
            await this.store.updateAgentState(agentId, "error");
            await this.store.updateAgent(agentId, {
              lastError: failedError,
              ...(throttleArm
                ? { metadata: throttleArm.metadata }
                : staleThrottleEpisode
                  ? { metadata: buildHeartbeatErrorRecoveryMetadata(latestAgent, readHeartbeatErrorRetryCount(latestAgent)) }
                  : {}),
            }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
            if (throttleArm && this.taskStore) {
              // IDs/counts/outcomes only: the provider envelope stays on `agent.lastError`, never in run-audit.
              await emitBoundedRunAudit(this.taskStore, {
                agentId,
                runId,
                domain: "database",
                mutationType: "agent:throttle-cooldown-armed",
                target: agentId,
                metadata: {
                  agentId,
                  attempt: retryCount,
                  limit: errorRecoveryLimit,
                  backoffMs: throttleArm.backoffMs,
                  source: "run-failure",
                },
              });
              heartbeatLog.debug(`Agent ${agentId} provider throttle: re-probe scheduled in ${throttleArm.backoffMs}ms (streak ${throttleArm.throttleStreak})`);
            }
          }
          }
        } else if (completionResult.status === "terminated") {
          await this.store.updateAgentState(agentId, "paused");
        } else {
          // Completed successfully - back to active and clear any stale failure marker.
          await this.store.updateAgentState(agentId, "active");
          const latestAgent = await this.store.getAgent(agentId);
          await this.store.updateAgent(agentId, {
            lastError: undefined,
            ...(latestAgent ? { metadata: resetHeartbeatErrorRecoveryMetadata(latestAgent) } : {}),
          }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
        }
      } catch (stateTransErr) {
        heartbeatLog.warn(`Agent ${agentId} state transition failed: ${stateTransErr instanceof Error ? stateTransErr.message : String(stateTransErr)} — continuing`);
      }
    }

    // End the heartbeat run tracking
    await this.store.endHeartbeatRun(runId, completionResult.status === "completed" ? "completed" : "terminated");

    if (completionResult.status === "terminated") {
      this.onTerminated?.(agentId, completionResult.stderrExcerpt ?? "Run terminated");
    }
    this.onRunCompleted?.(agentId, completedRun);
  }

  /**
   * Stop an active heartbeat run for an agent.
   *
   * If an in-memory tracked session exists, dispose it and complete the run as terminated.
   * If no tracked session exists, fall back to persisted active-run state and terminate that run record.
   *
   * No-op when no active run exists.
   */
  async stopRun(agentId: string, options: { preservePausedState?: boolean } = {}): Promise<void> {
    const { preservePausedState = false } = options;
    const tracked = this.trackedAgents.get(agentId);
    const pendingRun = this.pendingHeartbeatRuns.get(agentId);
    // Set this synchronously, before reading persistence. executeHeartbeat can
    // be between setup awaits and must observe the operator stop immediately.
    if (pendingRun) {
      pendingRun.cancellationRequested = true;
    }

    if (tracked) {
      heartbeatLog.log(`Stopping tracked run ${tracked.runId} for ${agentId}`);

      // Fence callbacks synchronously: session disposal is asynchronous and a
      // non-cooperative provider can otherwise emit after pause was requested.
      tracked.cancellationRequested = true;
      tracked.eventFenceClosed = true;
      tracked.abortController?.abort();
      /*
      FNXC:HeartbeatStopSettlement 2026-10-13-02:58:
      An operator-visible terminal run must follow the owned provider loop reaching
      its abort boundary. Pi dispose initiates abort synchronously but does not wait
      for idle, so await the optional session abort before cleanup and persistence.
      */
      try {
        await Promise.resolve(tracked.session.abort?.());
      } catch (error) {
        heartbeatLog.warn(`Failed to abort tracked session while stopping run for ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await Promise.resolve(tracked.session.dispose());
      } catch (error) {
        heartbeatLog.warn(`Failed to dispose tracked session while stopping run for ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
      }

      this.untrackAgent(agentId);

      await this.completeRun(agentId, tracked.runId, {
        status: "terminated",
        stderrExcerpt: "Run stopped by user",
      });

      if (!preservePausedState) {
        try {
          await this.store.updateAgentState(agentId, "active");
        } catch (stopStateErr) {
          heartbeatLog.warn(`Agent ${agentId} updateAgentState(active) failed during stop: ${stopStateErr instanceof Error ? stopStateErr.message : String(stopStateErr)}`);
        }
      }

      this.clearRunState(agentId);
      return;
    }

    const activeRun = await this.store.getActiveHeartbeatRun(agentId);
    if (!activeRun) {
      this.clearRunState(agentId);
      return;
    }

    heartbeatLog.log(`Stopping persisted run ${activeRun.id} for ${agentId} (no tracked session)`);

    const existingRun = await this.store.getRunDetail(agentId, activeRun.id);
    if (existingRun) {
      await this.store.saveRun({
        ...existingRun,
        endedAt: new Date().toISOString(),
        status: "terminated",
        stderrExcerpt: existingRun.stderrExcerpt ?? "Run stopped by user",
      });
    }

    await this.store.endHeartbeatRun(activeRun.id, "terminated");

    if (!preservePausedState) {
      try {
        await this.store.updateAgentState(agentId, "active");
      } catch (stopPersistErr) {
        heartbeatLog.warn(`Agent ${agentId} updateAgentState(active) failed during persisted-run stop: ${stopPersistErr instanceof Error ? stopPersistErr.message : String(stopPersistErr)}`);
      }
    }

    this.clearRunState(agentId);
  }

  /*
  FNXC:AgentLifecyclePause 2026-07-19-00:00:
  This intentionally mutates only the agent row. Do not cascade a pause to
  assigned tasks: agent stop/sleep is scheduling control, while task pause
  ownership and system safety reasons are independent.
  */
  async pauseAgent(agentId: string, options: PauseAgentOptions = {}): Promise<Agent> {
    const { pauseReason, stopActiveRun = false } = options;

    if (stopActiveRun) {
      try {
        await this.stopRun(agentId, { preservePausedState: true });
      } catch (error) {
        heartbeatLog.warn(`pauseAgent(${agentId}) stopRun failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const current = await this.store.getAgent(agentId);
    if (!current) {
      throw new Error(`Agent ${agentId} not found`);
    }

    let updated = current;
    if (current.state !== "paused") {
      updated = await this.store.updateAgentState(agentId, "paused");
    }

    if (pauseReason !== undefined && updated.pauseReason !== pauseReason) {
      updated = await this.store.updateAgent(agentId, { pauseReason });
    }

    return updated;
  }

  /*
  FNXC:AgentLifecyclePause 2026-07-19-00:00:
  Normal resume must leave assigned tasks untouched. The compatibility-only
  cascade below is deliberately narrow: same-agent non-user pauses only.
  */
  async resumeAgent(agentId: string, options: ResumeAgentOptions = {}): Promise<Agent> {
    const {
      triggerDetail = "Triggered from state resume",
      triggerSource = "state-resume",
      clearPauseReason = true,
      cascadeToTasks = false,
    } = options;

    const current = await this.store.getAgent(agentId);
    if (!current) {
      throw new Error(`Agent ${agentId} not found`);
    }

    let updated = current;
    if (current.state !== "active") {
      updated = await this.store.updateAgentState(agentId, "active");
    }

    if (clearPauseReason && updated.pauseReason !== undefined) {
      updated = await this.store.updateAgent(agentId, { pauseReason: undefined });
    }

    if (this.taskStore && cascadeToTasks) {
      const pausedTasks = await this.taskStore.getTasksByAssignedAgent(agentId, {
        pausedOnly: true,
      });
      const toUnpause = pausedTasks.filter((task) => task.pausedByAgentId === agentId && !task.userPaused);
      const results = await Promise.allSettled(toUnpause.map((task) => this.taskStore!.pauseTask(task.id, false)));
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          heartbeatLog.warn(`resumeAgent(${agentId}) failed to unpause assigned task ${toUnpause[index]?.id}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`);
        }
      });
    }

    const latest = await this.store.getAgent(agentId);
    const isHeartbeatEnabled = latest?.runtimeConfig?.enabled !== false;
    if (isHeartbeatEnabled) {
      try {
        await this.executeHeartbeat({
          agentId,
          source: "on_demand",
          triggerDetail,
          contextSnapshot: {
            wakeReason: "on_demand",
            triggerDetail,
            triggerSource,
          },
        });
      } catch (error) {
        heartbeatLog.warn(`resumeAgent(${agentId}) executeHeartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    return (await this.store.getAgent(agentId)) ?? updated;
  }

  /**
   * Remove an agent from monitoring.
   * Does NOT end the heartbeat run - caller's responsibility.
   * @param agentId - The agent ID
   */
  untrackAgent(agentId: string): void {
    const tracked = this.trackedAgents.get(agentId);
    tracked?.abortController?.abort();
    this.trackedAgents.delete(agentId);
  }

  /**
   * Record a heartbeat for a tracked agent.
   * @param agentId - The agent ID
   */
  recordHeartbeat(agentId: string): void {
    const tracked = this.trackedAgents.get(agentId);
    if (!tracked) return;

    tracked.lastSeen = Date.now();

    // If recovering from a missed heartbeat
    if (tracked.missedHeartbeatReported) {
      tracked.missedHeartbeatReported = false;
      void this.store.recordHeartbeat(agentId, "recovered", tracked.runId);
      this.onRecovered?.(agentId);
    } else {
      void this.store.recordHeartbeat(agentId, "ok", tracked.runId);
    }
  }

  /**
   * Check if an agent is healthy (heartbeat within timeout window).
   * Uses per-agent heartbeatTimeoutMs from runtimeConfig if available,
   * otherwise falls back to the monitor-level default.
   * @param agentId - The agent ID
   * @returns true if healthy, false if missed heartbeat or not tracked
   */
  isAgentHealthy(agentId: string): boolean {
    const tracked = this.trackedAgents.get(agentId);
    if (!tracked) return false;

    const config = this.resolveAgentConfig(agentId);
    const elapsed = Date.now() - tracked.lastSeen;
    return elapsed < config.heartbeatTimeoutMs;
  }

  /**
   * Get list of currently tracked agent IDs.
   * Useful for testing and debugging.
   */
  getTrackedAgents(): string[] {
    return Array.from(this.trackedAgents.keys());
  }

  /**
   * Does THIS process hold a heartbeat run in flight for exactly this runId?
   *
   * FNXC:HeartbeatTerminalBoundary 2026-11-20-01:50 (RUFU-783):
   * The in-process witness no persisted row can supply. `state === "running"` is a badge, and a session
   * that finished its last tool call without reaching its own `fn_heartbeat_done` leaves that badge set
   * while nothing runs; the row's age says only that the owner stopped reporting. The pending-run ledger is
   * the opposite kind of fact: written when this process creates the run, released by the start-lock's
   * finally when that run's own promise settles — so it reads true for a session still streaming or hung
   * mid-prompt, and false for a process that died.
   *
   * Run identity is what makes it safe to act on. A predicate on the agent id alone would withhold every
   * stale reclaim forever, because the ledger is cleared by exactly the tail a reaper exists to work
   * around. Exposed rather than private because the reclaim and the Reports Health classifier ask the same
   * question, and two slightly different answers to "is this lane actually working?" is the defect here.
   */
  hasInProcessHeartbeatRun(agentId: string, runId: string): boolean {
    return this.pendingHeartbeatRuns.get(agentId)?.runId === runId;
  }

  /**
   * Does THIS process hold a heartbeat SESSION for this agent, whatever run row it belongs to?
   *
   * FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
   * The lane-scoped half of the two-signal shape documented in `agents/heartbeat-run-ownership.ts`: the
   * durable row answers "is this lane open somewhere?" across processes, and these two ledgers answer
   * "is this lane busy HERE?" and only inside the process that owns the session. A session owned by
   * another host is invisible here, which is why cross-process liveness stays with
   * `classifyHeartbeatRunOwner` and never with this predicate.
   *
   * It exists because RUFU-783 moved run closure to the accepted `fn_heartbeat_done` boundary: the row is
   * now terminal while the session that wrote the acknowledgement may still be alive in this process
   * (`settleAgentStateAfterRunClose` says so outright), so a scheduler admission guard that reads only
   * `getActiveHeartbeatRun` sees a free lane and dispatches a second round that re-reads the same board.
   * `hasInProcessHeartbeatRun` cannot answer that question — with the row closed there is no runId left to
   * compare — hence the agent-scoped form.
   *
   * BOTH ledgers count, and neither alone is enough, for the same reason the pause listener at the
   * `agentUpdatedListener` consults them together: `startRun` installs the pending fence before its next
   * await, so between durable run creation and `trackAgent` the lane is live and named only by
   * `pendingHeartbeatRuns`. `getTrackedAgents()` reports the tracked map alone and is therefore the wrong
   * witness for an admission decision.
   *
   * Deliberately NOT a witness for a reclaim. A session is proof of liveness, never of health: a hung
   * prompt keeps this true forever, which is why `maybeReapStaleActiveRun` asks the run-scoped question it
   * asks and why `checkMissedHeartbeats` -> `recoverUnresponsiveAgent` remains the owner that disposes the
   * session and untracks the agent at twice `heartbeatTimeoutMs`. Anything that refuses a wake on this
   * predicate is bounded by that disposal, never by a new timeout.
   *
   * FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1):
   * `exceptRunId` answers the one question the agent-scoped form cannot answer alone: WHOSE completion edge
   * is asking. `completeRun` fires `onRunCompleted` as its LAST statement, while the round releases its
   * ledger entry only later (the outer `finally` untracks after one awaited `recordSelfImprove`), so a drain
   * fired from that edge would otherwise race the round's own ledger release — three store round-trips
   * inside the drain versus one await outside it, both orderings reachable. Passing the settling run id
   * makes the answer deterministic: an entry naming THAT run is the round that just closed, and it must not
   * refuse the very drain its completion fires — that re-fire is what `drainPendingAssignment` exists to
   * serve, and `withAgentStartLock` still queues any dispatch it makes behind the settling round, so no two
   * sessions stream into one agent. An entry naming any OTHER run (a next round already tracked, a pending
   * fence under a different id) still refuses: the exclusion is scoped to the settling round, never to the
   * lane.
   */
  hasLiveHeartbeatSession(agentId: string, exceptRunId?: string): boolean {
    const tracked = this.trackedAgents.get(agentId);
    if (tracked && tracked.runId !== exceptRunId) return true;
    const pending = this.pendingHeartbeatRuns.get(agentId);
    return !!pending && pending.runId !== exceptRunId;
  }

  /**
   * Get the last seen timestamp for a tracked agent.
   * @param agentId - The agent ID
   * @returns Last seen timestamp, or undefined if not tracked
   */
  getLastSeen(agentId: string): number | undefined {
    return this.trackedAgents.get(agentId)?.lastSeen;
  }

  /**
   * STAS-308: how many unresponsive-recovery episodes an agent has consumed and the instant the next
   * one may start. This is the operator-visible half of the backoff — without it, a deferred recovery
   * on a genuinely stuck agent is indistinguishable from a lost one.
   */
  getRecoveryBackoff(agentId: string): { attempts: number; backoffUntilMs: number } | undefined {
    const episode = this.recoveryEpisodes.get(agentId);
    if (!episode) return undefined;
    return { attempts: episode.attempts, backoffUntilMs: episode.backoffUntilMs };
  }

  /**
   * FNXC:PostgresBackend 2026-06-28-10:20:
   * Wake-on-message delivery hook fired by MessageStore on an agent-directed send.
   * Now async + PG-capable: it reads the recipient agent via the AgentStore's async
   * `getAgent` (the previous sync `getCachedAgent`/`readAgent` threw in PG backend
   * mode, leaving the agent un-woken even though the send succeeded). Self-catching:
   * this is a fire-and-forget hook the send does not depend on, so any rejection is
   * logged and swallowed here (MessageStore also awaits inside its own try/catch),
   * guaranteeing a wake failure can neither fail the send nor surface as an
   * unhandledRejection. Wake/skip semantics (response-mode gate, forced-wake rule,
   * valid-state gate) are unchanged.
   */
  private async handleMessageToAgent(message: Message): Promise<void> {
    try {
      await this.deliverMessageToAgent(message);
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      heartbeatLog.warn(`Wake-on-message delivery failed for ${message.toId}: ${errorMessage}`);
    }
  }

  /*
  FNXC:MailboxWakeDeferral 2026-11-11-08:43:
  `knownAgent` is the row the durable-inbox sweep already loaded from the same store in the same pass. The
  reconciliation calls this once per unread message, so resolving the recipient again per message was one
  `getAgent` round trip per row per pass; the same-process send hook still resolves the recipient itself.
  */
  private async deliverMessageToAgent(message: Message, knownAgent?: Agent): Promise<void> {
    if (!this.isRunning || message.toType !== "agent") return;

    const agent = knownAgent ?? await this.configStore.getAgent(message.toId);
    if (!this.isRunning || !agent) {
      /*
      FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785): `recipient-missing` is deliberately
      NOT durably stamped. The memo rule ("an id that resolves on no read today can be created a
      minute later and has no decision input to invalidate against") applies with even more force to
      a durable record: a stamp would exclude this row from every future candidate set, permanently,
      for a recipient that may not exist yet. The row stays a candidate until a recipient resolves
      and the ordinary verdicts stamp it.
      */
      heartbeatLog.log(`[mailbox-wake-reconciliation] messageId=${message.id} agentId=${message.toId} outcome=recipient-missing`);
      return;
    }

    const runtimeConfig = agent.runtimeConfig as AgentHeartbeatConfig | undefined;
    // Only human-originated (user) messages may override an agent's
    // messageResponseMode setting. Agent-to-agent traffic must respect the
    // recipient's configured behavior to prevent agents from forcing wakes
    // on each other.
    const senderForcedWake = message.metadata?.wakeRecipient === true && message.fromType === "user";

    /*
    FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
    Layer 1 - the durable decision. A stamp written under the CURRENT fingerprint means this exact
    row was already decided for this exact recipient configuration; the wake path has nothing left
    to do and says nothing per message. This is the layer that survives a restart: the query-side
    `wakeDeferredInput` exclusion normally keeps such rows out of the candidate set entirely, and
    this check is the second, per-row guard for a row that reaches delivery anyway. Forced user
    wakes are never suppressed, so the check is skipped for them.
    */
    if (!senderForcedWake) {
      const fingerprint = mailboxWakeDecisionFingerprint(agent);
      const recorded = message.metadata?.wakeDisposition;
      if (recorded && recorded.agentId === agent.id && recorded.decisionInput === fingerprint) {
        heartbeatLog.debug(`[mailbox-wake-reconciliation] messageId=${message.id} agentId=${agent.id} outcome=${recorded.outcome} durable=true`);
        this.noteDurableDeferral(agent.id, fingerprint);
        return;
      }
    }

    // Layer 2 - the process-local memo: silent by design, the summary line reports the count.
    const alreadyDeferred = this.recallMailboxWakeDeferral(agent, message.id);
    if (alreadyDeferred) {
      // Silent by design: the verdict is remembered, the summary line reports the count.
      return;
    }

    // Layer 3 - decide, stamp durably, log once.
    if (!senderForcedWake && runtimeConfig?.messageResponseMode !== "immediate") {
      await this.recordMailboxWakeDisposition(message, agent, "on-heartbeat");
      return;
    }

    /*
    FNXC:MailboxWakeDeferral 2026-11-11-10:29: the eligibility predicate is the SAME function the
    fingerprint hashes, which is what keeps the memo honest — an inline `new Set([...])` here and a
    different list at the key would let a state change be both invisible and decisive.
    */
    if (agentWakeEligibility(agent.state) === "ineligible") {
      await this.recordMailboxWakeDisposition(message, agent, "ineligible-state");
      return;
    }

    this.scheduleMailboxWake(message, senderForcedWake);
  }

  /**
   * True when this recipient was already told to pick this message up on its own heartbeat run, in which
   * case the wake path has nothing left to do and must not re-decide it. An episode decided under a
   * different state/mode fingerprint is discarded before the lookup, so a config edit is never swallowed.
   */
  private recallMailboxWakeDeferral(agent: Agent, messageId: string): boolean {
    const fingerprint = mailboxWakeDecisionFingerprint(agent);
    const episode = this.mailboxWakeDeferrals.get(agent.id);
    if (!episode) return false;
    if (episode.fingerprint !== fingerprint) {
      this.mailboxWakeDeferrals.delete(agent.id);
      return false;
    }
    if (!episode.deferredMessageIds.has(messageId)) return false;
    episode.skippedSinceSummary += 1;
    this.summarizeMailboxWakeDeferrals(agent.id, episode);
    return true;
  }

  /**
   * The memo's episode lifecycle, shared by the record path and the durable-recognition path so both
   * honour the same fingerprint check and the same FIFO recipient bound.
   */
  private ensureMailboxWakeDeferralEpisode(agentId: string, fingerprint: string): MailboxWakeDeferralEpisode {
    let episode = this.mailboxWakeDeferrals.get(agentId);
    if (episode && episode.fingerprint !== fingerprint) {
      episode = undefined;
      this.mailboxWakeDeferrals.delete(agentId);
    }
    if (!episode) {
      // Recipients are few and the map is process-local, but an unbounded key space here is exactly the
      // mistake being repaired, so the oldest recipient's verdicts are dropped rather than stored forever.
      if (this.mailboxWakeDeferrals.size >= MAILBOX_WAKE_DEFERRAL_MAX_AGENTS) {
        const oldest = this.mailboxWakeDeferrals.keys().next();
        if (!oldest.done) this.mailboxWakeDeferrals.delete(oldest.value);
      }
      const now = Date.now();
      episode = {
        fingerprint,
        deferredMessageIds: new Set(),
        deferredSinceMs: now,
        lastSummaryAtMs: now,
        skippedSinceSummary: 0,
      };
      this.mailboxWakeDeferrals.set(agentId, episode);
    }
    return episode;
  }

  /**
   * Remembers a no-action verdict. Returns true when the message was not yet known, which is the only pass
   * allowed to log it. Returns false past the cap: the cap bounds memo memory, never correctness — past
   * the cap the durable stamp written by `recordMailboxWakeDisposition` is the record.
   */
  private recordMailboxWakeDeferral(agent: Agent, messageId: string): boolean {
    const fingerprint = mailboxWakeDecisionFingerprint(agent);
    const episode = this.ensureMailboxWakeDeferralEpisode(agent.id, fingerprint);
    if (episode.deferredMessageIds.has(messageId)) return false;
    if (episode.deferredMessageIds.size >= MAILBOX_WAKE_DEFERRAL_MAX_IDS_PER_AGENT) {
      /*
      FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785): the per-message
      `deferral-cap-reached` emission is removed. The cap is a memory bound, not a correctness
      bound: past it the durable stamp is the record, and `recordMailboxWakeDisposition` decides
      whether a fallback line is still owed when that write was unavailable.
      */
      return false;
    }
    episode.deferredMessageIds.add(messageId);
    this.summarizeMailboxWakeDeferrals(agent.id, episode);
    return true;
  }

  /*
  FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
  A durably-recognized verdict is silent per message but must still feed the bounded per-recipient
  summary counter, so a permanent backlog stays visible at the summary cadence even when every row
  is decided durably. It reuses the same episode lifecycle — and therefore the same fingerprint
  check and FIFO bound — as the memo path.
  */
  private noteDurableDeferral(agentId: string, fingerprint: string): void {
    const episode = this.ensureMailboxWakeDeferralEpisode(agentId, fingerprint);
    episode.skippedSinceSummary += 1;
    this.summarizeMailboxWakeDeferrals(agentId, episode);
  }

  /*
  FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
  Decide + stamp + log-once — the single path both deferral verdicts share.

  The durable stamp is the record that survives a restart; the memo stays the fast path and the cap
  bound. The per-message line fires when the memo recorded the verdict (the first decision for this
  message) OR when the durable stamp's decisionInput changed — re-deciding under a new fingerprint
  is news and carries ` transition=true`. An over-cap row that stamped cleanly emits nothing per
  message: the durable record IS the observation.

  Layer 4 - the fallback: when the durable write was unavailable (it threw, or the store does not
  carry `recordWakeDisposition`) AND the memo did not record the verdict, the observation would
  otherwise be lost. A `RepeatSuppressedLog` keeps that fallback to one line per
  (recipient, message, verdict) instead of one per pass. A `null` write result is NOT a failure:
  it means the row was already gone (retention raced the stamp) and the observation is moot.
  */
  private async recordMailboxWakeDisposition(
    message: Message,
    agent: Agent,
    reason: "on-heartbeat" | "ineligible-state",
  ): Promise<void> {
    const fingerprint = mailboxWakeDecisionFingerprint(agent);
    const prior = message.metadata?.wakeDisposition;
    const transition = Boolean(prior && prior.agentId === agent.id && prior.decisionInput !== fingerprint);
    const memoRecorded = this.recordMailboxWakeDeferral(agent, message.id);

    let durableRecorded = false;
    if (this.messageStore) {
      try {
        const stamped = await this.messageStore.recordWakeDisposition?.(message.id, {
          outcome: reason === "on-heartbeat" ? "deferred-on-heartbeat" : "deferred-ineligible-state",
          agentId: agent.id,
          decisionInput: fingerprint,
          ...(reason === "on-heartbeat"
            ? { mode: (agent.runtimeConfig as AgentHeartbeatConfig | undefined)?.messageResponseMode ?? "unset" }
            : { state: agent.state }),
        });
        durableRecorded = stamped !== null && stamped !== undefined;
      } catch {
        durableRecorded = false;
      }
    }

    const detail = reason === "on-heartbeat"
      ? "outcome=on-heartbeat"
      : `outcome=ineligible-state state=${agent.state}`;
    if (memoRecorded) {
      heartbeatLog.log(`[mailbox-wake-reconciliation] messageId=${message.id} agentId=${agent.id} ${detail}${transition ? " transition=true" : ""}`);
      return;
    }
    if (durableRecorded) return;
    // Layer 4: the durable write is unavailable and the memo did not record — keep the observation
    // visible once per (recipient, message, verdict) instead of losing it or re-logging it per pass.
    this.mailboxWakeFallbackLog.logOnce(
      heartbeatLog,
      `${agent.id}|${message.id}`,
      reason,
      `[mailbox-wake-reconciliation] messageId=${message.id} agentId=${agent.id} ${detail} durable-write-unavailable`,
    );
  }

  /*
  FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
  Bounded backlog probe. When a recipient's candidate set is empty — every unread row is durably
  excluded — but the mailbox still reports unread mail, the unread set is a durable backlog the wake
  path cannot drain by design. The existing `outcome=deferred-backlog` needle is emitted at most
  once per minute per recipient with ` unread=N`, so the backlog stays visible without per-message
  lines. An `immediate` recipient is exempt: its unread mail is a missed wake (retryable), not a
  deferred backlog. Duck-typed and throw-swallowing: the probe is an observation and must never
  fail the pass, and a store without `getMailbox` simply gets no probe.
  */
  private async probeMailboxWakeBacklog(agent: Agent): Promise<void> {
    const mode = (agent.runtimeConfig as AgentHeartbeatConfig | undefined)?.messageResponseMode ?? "unset";
    if (mode === "immediate") return;
    const now = Date.now();
    const last = this.mailboxWakeBacklogProbes.get(agent.id);
    if (last !== undefined && now - last < MAILBOX_WAKE_BACKLOG_PROBE_INTERVAL_MS) return;
    // Stamp the cadence BEFORE the read: a throwing store must still respect the interval.
    this.mailboxWakeBacklogProbes.set(agent.id, now);
    try {
      const store = this.messageStore;
      if (!store) return;
      const getMailbox = (store as { getMailbox?: (ownerId: string, ownerType: "agent" | "user") => Promise<{ unreadCount: number } | undefined> }).getMailbox;
      if (typeof getMailbox !== "function") return;
      const mailbox = await getMailbox.call(store, agent.id, "agent");
      if (mailbox && mailbox.unreadCount > 0) {
        heartbeatLog.log(`[mailbox-wake-reconciliation] agentId=${agent.id} outcome=deferred-backlog unread=${mailbox.unreadCount}`);
      }
    } catch {
      // An observation must never fail the pass.
    }
  }

  /**
   * The bounded surface that keeps a permanent unread backlog visible: counts only, per recipient, at most
   * once per summary interval. Without it the fix would trade a 28-line-per-second flood for silence.
   */
  private summarizeMailboxWakeDeferrals(agentId: string, episode: MailboxWakeDeferralEpisode): void {
    const now = Date.now();
    if (now - episode.lastSummaryAtMs < MAILBOX_WAKE_DEFERRAL_SUMMARY_INTERVAL_MS) return;
    episode.lastSummaryAtMs = now;
    const skipped = episode.skippedSinceSummary;
    episode.skippedSinceSummary = 0;
    heartbeatLog.log(
      `[mailbox-wake-reconciliation] agentId=${agentId} outcome=deferred-backlog deferred=${episode.deferredMessageIds.size} skipped=${skipped} deferredSince=${new Date(episode.deferredSinceMs).toISOString()}`,
    );
  }

  /** Reconcile durable mail written by a CLI or another process without its local hook. */
  private async reconcileUnreadMailboxWakes(generation = this.mailboxWakeGeneration): Promise<void> {
    if (!this.isRunning || generation !== this.mailboxWakeGeneration || !this.messageStore || this.mailboxWakeReconciling) return;
    this.mailboxWakeReconciling = true;
    try {
      const agents = await this.configStore.listAgents();
      for (const agent of agents) {
        /*
        FNXC:AgentLaneState 2026-11-28-09:30 (RUFU-1224): a stopped lane must not be woken by a mailbox
        reconcile, which is the shared stopped-lane question rather than a local pair of state literals —
        RUFU-247's registry owns that set, and a state it grows must reach this loop without a second edit.
        */
        if (!this.isRunning || generation !== this.mailboxWakeGeneration || isAgentStateStopped(agent.state)) continue;
        try {
          /*
          FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
          The exclusion key is computed once per recipient per pass from the SAME fingerprint
          function the memo and the durable stamp key on, and handed to every inbox query below.
          A recipient whose mail is all decided under this exact configuration is excluded at the
          query, so a pass over a permanent backlog costs zero rows instead of re-deciding them.
          */
          const wakeDeferredInput = mailboxWakeDecisionFingerprint(agent);
          let before = this.mailboxWakePageCursors.get(agent.id);
          const newest = this.mailboxWakeNewestCursors.get(agent.id);
          if (before && newest) {
            let aboveBefore = this.mailboxWakeAbovePageCursors.get(agent.id);
            const newlyArrived = await this.messageStore.getInbox(agent.id, "agent", {
              read: false,
              limit: MAILBOX_WAKE_RECONCILIATION_INBOX_LIMIT,
              wakeDeferredInput,
              after: newest,
              ...(aboveBefore ? { before: aboveBefore } : {}),
            });
            if (!this.isRunning || generation !== this.mailboxWakeGeneration) return;
            if (!this.mailboxWakeAboveHeads.has(agent.id) && newlyArrived[0]) {
              this.mailboxWakeAboveHeads.set(agent.id, {
                createdAt: newlyArrived[0].createdAt,
                id: newlyArrived[0].id,
              });
            }
            for (const message of newlyArrived) {
              await this.deliverMessageToAgent(message, agent);
              aboveBefore = { createdAt: message.createdAt, id: message.id };
              this.mailboxWakeAbovePageCursors.set(agent.id, aboveBefore);
              if (!this.isRunning || generation !== this.mailboxWakeGeneration || this.pendingMailboxWakes.has(agent.id)) break;
            }
            if (newlyArrived.length < MAILBOX_WAKE_RECONCILIATION_INBOX_LIMIT && !this.pendingMailboxWakes.has(agent.id)) {
              const aboveHead = this.mailboxWakeAboveHeads.get(agent.id);
              if (aboveHead) this.mailboxWakeNewestCursors.set(agent.id, aboveHead);
              this.mailboxWakeAbovePageCursors.delete(agent.id);
              this.mailboxWakeAboveHeads.delete(agent.id);
            }
            if (this.pendingMailboxWakes.has(agent.id)) continue;
          }
          for (let page = 0; page < MAILBOX_WAKE_RECONCILIATION_MAX_PAGES; page += 1) {
            const unread = await this.messageStore.getInbox(agent.id, "agent", {
              read: false,
              limit: MAILBOX_WAKE_RECONCILIATION_INBOX_LIMIT,
              wakeDeferredInput,
              ...(before ? { before } : {}),
            });
            if (!this.isRunning || generation !== this.mailboxWakeGeneration) return;
            if (unread.length === 0) {
              /*
              FNXC:MailboxWakeDisposition 2026-12-08-11:43 (RUFU-785):
              An empty first page is the converged shape — every candidate is durably decided — but
              the durable exclusion also makes the backlog invisible, so the bounded probe below is
              the one observation that keeps an undrainable unread set visible.
              */
              if (page === 0) await this.probeMailboxWakeBacklog(agent);
              this.mailboxWakePageCursors.delete(agent.id);
              this.mailboxWakeNewestCursors.delete(agent.id);
              break;
            }
            if (!this.mailboxWakeNewestCursors.has(agent.id)) {
              this.mailboxWakeNewestCursors.set(agent.id, {
                createdAt: unread[0].createdAt,
                id: unread[0].id,
              });
            }
            for (const message of unread) {
              await this.deliverMessageToAgent(message, agent);
              before = { createdAt: message.createdAt, id: message.id };
              this.mailboxWakePageCursors.set(agent.id, before);
              if (!this.isRunning || generation !== this.mailboxWakeGeneration || this.pendingMailboxWakes.has(agent.id)) break;
            }
            if (!this.isRunning || generation !== this.mailboxWakeGeneration || this.pendingMailboxWakes.has(agent.id) || unread.length < MAILBOX_WAKE_RECONCILIATION_INBOX_LIMIT) {
              if (unread.length < MAILBOX_WAKE_RECONCILIATION_INBOX_LIMIT && !this.pendingMailboxWakes.has(agent.id)) {
                this.mailboxWakePageCursors.delete(agent.id);
                this.mailboxWakeNewestCursors.delete(agent.id);
              }
              break;
            }
          }
        } catch (error) {
          heartbeatLog.warn(`Durable mailbox wake reconciliation failed for ${agent.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    } catch (error) {
      heartbeatLog.warn(`Durable mailbox wake reconciliation scan failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.mailboxWakeReconciling = false;
    }
  }

  private scheduleMailboxWake(message: Message, forced: boolean): void {
    if (!this.isRunning) return;
    const existing = this.pendingMailboxWakes.get(message.toId);
    if (existing) {
      heartbeatLog.log(`[mailbox-wake-reconciliation] messageId=${message.id} agentId=${message.toId} outcome=coalesced pendingMessageId=${existing.id}`);
      return;
    }
    this.pendingMailboxWakes.set(message.toId, message);
    heartbeatLog.log(`[mailbox-wake-reconciliation] messageId=${message.id} agentId=${message.toId} outcome=scheduled forced=${forced}`);
    void this.executeHeartbeat({
      agentId: message.toId,
      source: "on_demand",
      triggerDetail: forced ? "wake-on-message-forced" : "wake-on-message",
      wakeMessage: {
        messageId: message.id,
        fromType: message.fromType,
        fromId: message.fromId,
        forced,
        createdAt: message.createdAt,
      },
    }).catch((error) => {
      const errorMessage = error instanceof Error ? error.message : String(error);
      heartbeatLog.warn(`Wake-on-message heartbeat failed for ${message.toId}: ${errorMessage}`);
    }).finally(() => {
      if (this.pendingMailboxWakes.get(message.toId)?.id === message.id) {
        this.pendingMailboxWakes.delete(message.toId);
      }
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Heartbeat execution (Paperclip wake → check → work → exit)
  // ─────────────────────────────────────────────────────────────────────────

  /*
  FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
  Wait out the card's live teardowns, then decide whether this wake's goal is still live.

  Fail-soft by construction: everything it does is an OBSERVATION, so a throw inside it (a logger
  regression, an unreadable board) must never surface as a worktree-acquisition failure — that arm
  charges a strike against the card and rebounds it. On any error it reports "not superseded" and the
  acquisition proceeds exactly as before this task.

  Only `assignment` provenance is revalidated. A review-dispatch (`automation`) wake legitimately
  targets a card its agent is not assigned to, and message/routine wakes make no ownership claim.
  */
  private async observeDisposalBarrierForWake(
    taskStore: TaskStore,
    agentId: string,
    taskId: string,
    source: HeartbeatInvocationSource,
  ): Promise<{ reason: string; taskId: string } | undefined> {
    try {
      await awaitTaskDisposalBarrier(taskId);
      if (source !== "assignment") return undefined;
      const staleReason = await resolveStaleAssignmentWakeReason(taskStore, agentId, taskId);
      return staleReason ? { reason: staleReason, taskId } : undefined;
    } catch (observationErr) {
      heartbeatLog.warn(`Disposal-barrier observation for ${agentId} on ${taskId} failed: ${observationErr instanceof Error ? observationErr.message : String(observationErr)} — proceeding with acquisition`);
      return undefined;
    }
  }


  /**
   * Execute a heartbeat run for an agent.
   * 
   * Implements the Paperclip-style execution model:
   * 1. Wake — start a heartbeat run record
   * 2. Check inbox — resolve the agent's assigned task
   * 3. Work — run a lightweight agent session with coding-capable tools + fn_task_create/fn_task_log
   * 4. Exit — record results and complete the run
   * 
   * Budget governance:
   * - Skip all triggers when the agent is over budget (`isOverBudget`)
   * - Skip timer triggers when over the warning threshold (`isOverThreshold`)
   * - Continue normal execution for critical triggers (assignment/on_demand) when only over threshold
   * 
   * Per-agent execution is serialized via `withAgentStartLock` — concurrent calls
   * for the same agent wait for the previous run to complete.
   * 
   * @param options - Execution options (agent ID, source, optional task override)
   * @returns The completed heartbeat run, or null if the monitor isn't configured for execution
   * @throws Error if taskStore or rootDir are not configured
   */
  async executeHeartbeat(options: HeartbeatExecutionOptions): Promise<AgentHeartbeatRun> {
    const {
      agentId,
      source,
      triggerDetail,
      taskId: explicitTaskId,
      contextSnapshot,
      triggeringCommentIds,
      triggeringCommentType,
      wakeMessage,
      wakePurpose,
      fresherSignal,
    } = options;

    // Validate execution dependencies
    if (!this.taskStore || !this.rootDir) {
      throw new Error("HeartbeatMonitor not configured for execution (missing taskStore/rootDir)");
    }
    const taskStore = this.taskStore;
    const rootDir = this.rootDir;

    /*
    FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
    One in-flight session per (agent, goal): the goal is resolved and its claim taken BEFORE the per-agent
    start lock, on every backend.

    The lock serializes run starts, which is exactly why it cannot host this guard. A claim taken inside it
    is invisible to the queued caller that has to be deduped — `clearRunState` runs in the lock's `finally`
    before the next queued callback begins — and the queued wake then opens a second session for a goal
    that was just being worked on, with `startRun` terminating the run it is deduping against on the way
    in. `getCachedAgent` is the synchronous goal hint and returns null on PostgreSQL, so a wake that
    inherits the agent's bound task reads the agent once here too; the hint is deliberately NOT reused as
    the body's agent read, so the session still runs against a freshly-read agent if the assignment moved
    while this wake was queued.

    The `runId` hand-back stays truthful because a refused wake awaits the claimant's opened run instead
    of inventing a run row, and a claim whose owner never opened a run resolves `undefined` so the refused
    wake falls through and runs — a goal nobody is working on is never swallowed.
    */
    let wakeGoalTaskId = explicitTaskId ?? this.store.getCachedAgent?.(agentId)?.taskId ?? undefined;
    /*
    FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
    The dispatch-ceiling guard below reads the agent's `runtimeConfig.maxConcurrentRuns`, so the goal
    block's agent read is captured here instead of discarded: one read serves both questions whenever
    the goal hint missed. When the hint hit (or an explicit task was passed) and the sync hint is
    null — the PostgreSQL mode shape — a single extra read resolves the ceiling; a failed read
    degrades to the monitor default ceiling, never to an unbounded lane.
    */
    let ceilingAgent: Agent | null | undefined = this.store.getCachedAgent?.(agentId);
    if (!wakeGoalTaskId) {
      try {
        const preloaded = await this.store.getAgent(agentId);
        ceilingAgent = preloaded;
        wakeGoalTaskId = preloaded?.taskId ?? undefined;
      } catch (preloadErr) {
        heartbeatLog.warn(`Agent ${agentId} wake-goal agent read failed: ${preloadErr instanceof Error ? preloadErr.message : String(preloadErr)} — skipping wake dedupe`);
      }
    }
    if (!ceilingAgent) {
      try {
        ceilingAgent = await this.store.getAgent(agentId);
      } catch (ceilingErr) {
        heartbeatLog.warn(`Agent ${agentId} dispatch-ceiling agent read failed: ${ceilingErr instanceof Error ? ceilingErr.message : String(ceilingErr)} — using the monitor default ceiling`);
      }
    }

    let wakeClaim: HeartbeatWakeClaim | undefined;
    if (wakeGoalTaskId) {
      const duplicate = await this.findDuplicateInFlightRun(agentId, wakeGoalTaskId, source);
      if (duplicate) {
        return duplicate;
      }
      wakeClaim = this.claimWakeGoal(agentId, wakeGoalTaskId);
    }

    /*
    FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
    ONE live dispatch per agent, enforced at the choke point every producer crosses. The scheduler
    guards (RUFU-1119) only see wakes arriving through `HeartbeatTriggerScheduler`; `executeHeartbeat`
    is also called directly by the mailbox detached fire, `resumeAgent`, the routine runner, the
    review-dispatch sweep, and the dashboard manual-run delegate — none of which asked whether the
    agent already had a live dispatch, and the `startRun` safety net terminated whatever row it found
    on the way in (the supersede writer — the largest terminated-row producer in the 24h census at
    46 rows, avg ~19.5 min).

    The guard sits BEFORE `withAgentStartLock` on purpose: the lock serializes run starts, so a wake
    that queues behind a live body is served only after that body returns — the refusal must not
    inherit the lock's queueing. Liveness is composed from two authorities and neither alone suffices:
    this process's lane ledgers (tracked session ?? pending fence, the R3 pre-track window) and the
    durable row under the closed ownership verdict set (`live-peer`/`unprovable` are positive proof of
    a live dispatch; `self` with nothing tracked is this process's own orphan and stays reaper-able).

    On refusal the wake hands back the live run's identity and never invents a row — the same
    contract `findDuplicateInFlightRun` established. If the identity cannot be resolved (the durable
    read failed and no row exists to hand back), the guard fails OPEN with a warn: the scheduler
    guards remain the safety net, and a guard that turns a broken read into a refused dispatch makes
    intake hostage to the store under repair.

    FNXC:HeartbeatSingleDispatch 2026-12-09-20:59 (RUFU-941 code-review P2):
    Reading the fail-open episode in the durable rows. A fail-open wake still writes its contention
    row with outcome "refused", so the outcome value alone does NOT mean the wake was refused: the
    row that actually refused always carries the live run's `liveRunId`, while a row with
    `storeReadOutcome: "failed"` and NO `liveRunId` means "attempted refusal, dispatched anyway" —
    the wake fell through the guard and opened a run beside whatever the durable read could not
    prove. An operator counting refusals over a window must exclude those rows (or the
    `storeReadOutcome: "failed"` rows wholesale), or every store outage over-counts refusals.

    The ceiling is `agent.runtimeConfig.maxConcurrentRuns` resolved through the SAME clamp as
    `applyAgentRuntimeConfig` (single source: monitor default -> agent setting -> >=1). Absent, it is
    1. A ceiling above 1 admits a second dispatch and records it as an overlap episode — raising the
    ceiling makes overlaps countable, never silent.
    */
    const dispatchCeiling = this.resolveDispatchCeiling(ceilingAgent);
    const liveDispatches = await this.evaluateLiveDispatches(agentId);
    if (liveDispatches.count >= dispatchCeiling) {
      // This wake is leaving without opening a run; hand its goal claim back so a later wake for the
      // same goal is not refused against a session that will never arrive.
      this.releaseWakeGoalClaim(agentId, wakeClaim);
      if (liveDispatches.handback) {
        heartbeatLog.debug(
          `Heartbeat wake refused for ${agentId} (source=${source}): ${liveDispatches.count} live dispatch(es) at ceiling ${dispatchCeiling} — handing back run ${liveDispatches.handback.id}`,
        );
        await this.recordDispatchContention({
          agentId,
          outcome: "refused",
          ceiling: dispatchCeiling,
          liveDispatchCount: liveDispatches.count,
          liveRunId: liveDispatches.handback.id,
          refusedSource: source,
          overlapAgeBucket: this.overlapAgeBucketFrom(liveDispatches.handback.startedAt),
          overlapVerdict: liveDispatches.verdictKind,
          storeReadOutcome: liveDispatches.storeReadOutcome,
        });
        return liveDispatches.handback;
      }
      heartbeatLog.warn(
        `Heartbeat dispatch guard for ${agentId} (source=${source}) could not resolve the live run's identity — failing open; the scheduler guards remain the safety net`,
      );
      await this.recordDispatchContention({
        agentId,
        outcome: "refused",
        ceiling: dispatchCeiling,
        liveDispatchCount: liveDispatches.count,
        ...(liveDispatches.liveRunId ? { liveRunId: liveDispatches.liveRunId } : {}),
        refusedSource: source,
        overlapAgeBucket: "unknown",
        overlapVerdict: liveDispatches.verdictKind,
        storeReadOutcome: liveDispatches.storeReadOutcome,
      });
    } else if (liveDispatches.count > 0) {
      /*
      A raised ceiling admitted a second dispatch while one lane was live. Recording it is the point:
      the card's contract is that raising the ceiling makes overlaps countable, never silent.
      */
      await this.recordDispatchContention({
        agentId,
        outcome: "overlap-admitted",
        ceiling: dispatchCeiling,
        liveDispatchCount: liveDispatches.count,
        ...(liveDispatches.handback ? { liveRunId: liveDispatches.handback.id } : {}),
        overlapAgeBucket: liveDispatches.handback
          ? this.overlapAgeBucketFrom(liveDispatches.handback.startedAt)
          : "unknown",
        overlapVerdict: liveDispatches.verdictKind,
        storeReadOutcome: liveDispatches.storeReadOutcome,
      });
    }

    // Serialize per-agent
    return this.withAgentStartLock(agentId, async () => {
      heartbeatLog.log(`Executing heartbeat for ${agentId} (source=${source})`);

      let preloadedAgent: Agent | null = null;
      try {
        preloadedAgent = await this.store.getAgent(agentId);
      } catch (preloadErr) {
        heartbeatLog.warn(`Agent ${agentId} agent preloading failed: ${preloadErr instanceof Error ? preloadErr.message : String(preloadErr)} — will resolve in execution path`);
      }

      const resolvedTaskId = explicitTaskId ?? preloadedAgent?.taskId;

      /*
      FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
      The goal can differ from the pre-lock hint (the assignment moved while this wake was queued, or the
      hint read failed). Re-check against the fresh goal — still before `startRun`, never after, because
      `startRun` terminates a run it finds active. `wakeClaim` is passed so a wake never dedupes against
      its own claim; the claim is retargeted when the goal turned out different.
      */
      if (resolvedTaskId && wakeClaim?.taskId !== resolvedTaskId) {
        const duplicate = await this.findDuplicateInFlightRun(agentId, resolvedTaskId, source, wakeClaim);
        if (duplicate) {
          // This wake is leaving without opening a run; hand back its own claim so a later wake for that
          // goal is not refused against a session that will never arrive.
          this.releaseWakeGoalClaim(agentId, wakeClaim);
          return duplicate;
        }
        wakeClaim = this.claimWakeGoal(agentId, resolvedTaskId);
      }

      /*
      FNXC:RecoveryCompletionFreshnessGate 2026-10-15-08:46 (STAS-308): second half of the gate, at the
      wake's FIRE time. STAS-270 measured that about half of recovery dispatches queue behind this very
      lock and run only when the holder drains, so the evidence that justified the episode can be minutes
      stale by the time the wake gets here. A clean completion that landed while we waited means this
      session would wake an agent that is already working: cancel the wake, release the goal claim it
      reserved (a claim whose owner never opens a run must not refuse later wakes), and hand back the run
      that proves the agent is alive — the same identity-as-proof shape as the dedupe arm above. No run
      row is opened, so nothing gets terminated on the way in.
      */
      const recoveryEpisode = this.recoveryEpisodes.get(agentId);
      if (recoveryEpisode && contextSnapshot?.triggerSource === "heartbeat-unresponsive") {
        const evidence = await this.findPostStuckCompletion(
          agentId,
          recoveryEpisode.stuckRunId,
          recoveryEpisode.stuckRunStartedAtMs,
        );
        if (evidence.kind === "alive") {
          this.releaseWakeGoalClaim(agentId, wakeClaim);
          heartbeatLog.warn(
            `Recovery wake cancelled for ${agentId}: run ${evidence.completingRun.id} completed at ${evidence.completingRun.endedAt} while this wake waited for the start lock — no session opened`,
          );
          await this.recordRecoveryCancellation(agentId, recoveryEpisode.stuckRunId, evidence.completingRun, "queued-wake-fire-time");
          return evidence.completingRun;
        }
      }

      const contextTriggeringCommentIds = Array.isArray(contextSnapshot?.triggeringCommentIds)
        ? contextSnapshot.triggeringCommentIds.filter((id): id is string => typeof id === "string" && id.length > 0)
        : undefined;
      const contextTriggeringCommentType =
        contextSnapshot?.triggeringCommentType === "steering"
        || contextSnapshot?.triggeringCommentType === "task"
        || contextSnapshot?.triggeringCommentType === "pr"
          ? contextSnapshot.triggeringCommentType
          : undefined;
      /*
      FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369):
      The `??` merge below used to be invisible to everything downstream: a comment id that arrived only in the
      caller's `contextSnapshot` — a PREVIOUS wake's delivery — became `effectiveTriggeringCommentIds`, which
      `deriveWakeReason()` turned into `comment_task`, which the wake delta titled "New comments since last run",
      and which this run then re-published as its own `triggeringCommentIds`. A carried id could therefore never
      stop being fresh: the count and the heading could not fall, and a wake that was not caused by a comment
      announced one. The provenance is now resolved once here and carried, so every consumer states what it
      actually observed. A carried id is still readable (its body is looked up live against the card), it is
      just never advertised as new.
      */
      const wakeCommentIds = resolveWakeCommentIds({
        paramIds: triggeringCommentIds,
        snapshotIds: contextTriggeringCommentIds,
      });
      const effectiveTriggeringCommentIds = wakeCommentIds.ids;
      /*
      A `wake-on-comment` delivery is itself proof that this wake was caused by comments, even when the caller
      passed no ids; a carried id without that trigger is not.
      */
      const wakeHasFreshCommentEvidence =
        wakeCommentIds.origin === "fresh" || triggerDetail === "wake-on-comment";
      const effectiveTriggeringCommentType = triggeringCommentType ?? contextTriggeringCommentType;

      const runContextSnapshot: Record<string, unknown> = {
        ...(contextSnapshot ?? {}),
        ...(resolvedTaskId ? { taskId: resolvedTaskId } : {}),
      };
      /*
      FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369):
      A FRESH wake re-publishes its own ids. A wake carrying only an inherited id does NOT stamp it into the new
      run's `triggeringCommentIds` — it records it under `carriedTriggeringCommentIds` and marks the origin, so
      the run is still diagnosable but the next wake cannot read it back as this run's delivery.
      */
      if (effectiveTriggeringCommentIds?.length) {
        if (wakeCommentIds.origin === "fresh") {
          runContextSnapshot.triggeringCommentIds = effectiveTriggeringCommentIds;
        } else {
          runContextSnapshot.carriedTriggeringCommentIds = effectiveTriggeringCommentIds;
          runContextSnapshot.triggeringCommentIdsOrigin = "carried";
        }
      }
      /*
      FNXC:ReviewerWakeCandidacy 2026-10-19-15:05 (RUFU-369):
      The spread above copies the INCOMING snapshot, so a wake that only inherited ids would otherwise re-publish
      the previous wake's `triggeringCommentIds` under THIS run. The next wake reads that key as this run's own
      delivery, which is the exact loop that made a carried id unable to stop being fresh. Only a fresh delivery
      may own the key; a carried one is stored under its provenance name and stripped from here.
      */
      if (wakeCommentIds.origin !== "fresh") delete runContextSnapshot.triggeringCommentIds;
      if (effectiveTriggeringCommentType) {
        runContextSnapshot.triggeringCommentType = effectiveTriggeringCommentType;
      }

      // Start run
      /*
      FNXC:HeartbeatSingleDispatch 2026-12-09-11:46 (RUFU-941):
      The pre-lock guard can be raced: a foreign host may open its run between the guard's durable read
      and this body's `startRun`. `startRun` refuses that row with `HeartbeatDispatchRefusedError`
      instead of terminating it; this catch is the hand-back half of the same contract — release the
      claim, return the live run's identity, open nothing.
      */
      let run: AgentHeartbeatRun;
      try {
        run = await this.startRun(agentId, {
          source,
          triggerDetail,
          contextSnapshot: Object.keys(runContextSnapshot).length > 0 ? runContextSnapshot : undefined,
        });
      } catch (startRunErr) {
        if (startRunErr instanceof HeartbeatDispatchRefusedError) {
          this.releaseWakeGoalClaim(agentId, wakeClaim);
          heartbeatLog.debug(
            `Heartbeat wake refused for ${agentId} at startRun: run ${startRunErr.liveRun.id} is owned by a live process (${startRunErr.refusal}) — handing it back`,
          );
          await this.recordDispatchContention({
            agentId,
            outcome: "refused",
            ceiling: dispatchCeiling,
            liveDispatchCount: 1,
            liveRunId: startRunErr.liveRun.id,
            refusedSource: source,
            overlapAgeBucket: this.overlapAgeBucketFrom(startRunErr.liveRun.startedAt),
            overlapVerdict: startRunErr.refusal,
            storeReadOutcome: "ok",
          });
          return startRunErr.liveRun;
        }
        throw startRunErr;
      }
      const isRunCancellationRequested = (): boolean => {
        const pending = this.pendingHeartbeatRuns.get(agentId);
        return pending?.runId === run.id && pending.cancellationRequested;
      };
      // startRun can observe a stop while its own durable enrichment is in
      // flight. Return its terminal row before performing any setup or prompt.
      if (isRunCancellationRequested()) {
        return (await this.store.getRunDetail(agentId, run.id))!;
      }

      // Hand the opened run's identity to any wake that deduped against this goal.
      this.settleWakeGoalClaim(agentId, run);

      // Build run context for mutation correlation
      const runContext: RunMutationContext = {
        runId: run.id,
        agentId,
        source,
      };

      // Build engine run context for audit instrumentation
      const engineRunContext: EngineRunContext = {
        runId: run.id,
        agentId,
        source,
        phase: "heartbeat",
      };

      // Create run auditor for audit trail (FN-1404)
      // Uses TaskStore.recordRunAuditEvent when available; no-ops otherwise
      const audit = createRunAuditor(taskStore, engineRunContext);

      let agentLogger: AgentLogger | null = null;
      const flushAgentLogger = async (): Promise<void> => {
        if (!agentLogger) {
          return;
        }
        try {
          await agentLogger.flush();
        } catch (error) {
          heartbeatLog.warn(`Failed to flush heartbeat logs for ${agentId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };

      try {
        // Budget governance: check if agent can run
        try {
          const budgetStatus = await this.store.getBudgetStatus(agentId);
          if (budgetStatus.isOverBudget) {
            // FNXC:EngineDiagnostics 2026-07-26-08:17: timer-path skips complete a run record every interval; debug keeps TUI free of repeated budget/pause no-ops.
            heartbeatLog.debug(`Agent ${agentId} budget exhausted — heartbeat skipped`);
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.budgetExhausted, budgetStatus },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
          // Above threshold: only allow critical triggers (assignment, on_demand)
          if (budgetStatus.isOverThreshold && source === "timer") {
            heartbeatLog.debug(`Agent ${agentId} over budget threshold (${budgetStatus.usagePercent}%) — timer heartbeat skipped`);
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: "budget_threshold_exceeded", budgetStatus },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
        } catch (budgetErr) {
          heartbeatLog.warn(`Agent ${agentId} budget status check failed: ${budgetErr instanceof Error ? budgetErr.message : String(budgetErr)} — proceeding without budget check`);
        }

        // Pause governance: globalPause blocks all heartbeat sources;
        // enginePaused is a soft pause that only blocks timer ticks.
        let heartbeatModelSettings: Settings | undefined;
        try {
          heartbeatModelSettings = await taskStore.getSettings();
          const settings = heartbeatModelSettings;
          if (settings.globalPause) {
            heartbeatLog.debug(`Agent ${agentId} heartbeat skipped — global pause active (source=${source})`);
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.globalPause, source },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
          if (settings.enginePaused && source === "timer") {
            heartbeatLog.debug(`Agent ${agentId} timer heartbeat skipped — engine paused (soft pause)`);
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: "engine_paused", source },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
        } catch (pauseErr) {
          heartbeatLog.warn(`Pause status check failed for ${agentId}: ${pauseErr instanceof Error ? pauseErr.message : String(pauseErr)} — proceeding`);
        }

        // Resolve agent
        let agent = preloadedAgent ?? await this.store.getAgent(agentId);
        if (!agent) {
          heartbeatLog.warn(`Agent ${agentId} not found — completing run as failed`);
          await this.completeRun(agentId, run.id, {
            status: "failed",
            stderrExcerpt: `Agent ${agentId} not found`,
          });
          return (await this.store.getRunDetail(agentId, run.id))!;
        }

        /*
        FNXC:HeartbeatRecovery 2026-07-15-08:50:
        Include paused/heartbeat-model-unavailable in the same run-entry recovery gate as bare error. Assignment/on-demand model-unavailable parks previously never re-entered the timer path, so false positives stayed parked until a human Retry even though the next session start would succeed.
        */
        if (agent.state === "error" || isModelUnavailablePark(agent)) {
          /*
          FNXC:ProviderThrottleIsTransient 2026-09-30-13:37 (RUFU-286):
          A provider throttle armed a cooldown on the failing run, so until that horizon the agent must not
          dispatch at all. The gate sits INSIDE this recovery block and BEFORE `canAttemptErrorRecovery` so a
          deferred tick burns no budget unit — deferral is not an attempt, and if it were, a throttle episode
          would exhaust the shared budget while merely waiting. The tick completes as a skipped run
          (`status:"completed"`, `skipStateTransition:true`, reason `throttle-cooldown`) shaped like the
          `global_pause` / `engine_paused` / budget skips above, so the interval stays armed and the card
          never re-enters `running`.

          Once the horizon passes, the NEXT tick falls through to the ordinary recovery ladder: it consumes
          one shared-budget attempt, emits `agent:auto-recover-error-state`, and clears `error` for a probe
          run. If the budget is already spent, the ladder's exhausted branch parks
          `pauseReason:"error-retry-exhausted"` — NOT `error-unrecoverable` — deliberately:
          `error-unrecoverable` means "a human must fix credentials/quota/model access", is excluded from
          FN-7884 startup recovery, and is re-parked on every restart, so a throttle parked that way re-arms
          the sweep-rejection loop this change removes and a fleet-wide throttle would end the day with N
          cards demanding an operator action that was never needed. `error-retry-exhausted` is the park every
          other recoverable class already gets — restart clears it, `fn_agent_start` clears it, and the
          invariant stays "a throttle is more recoverable", never coordinator-specific special-casing.
          */
          if (agent.state === "error" && isHeartbeatThrottleCooldownActive(agent)) {
            const throttleCooldown = readHeartbeatRecoveryState(agent);
            heartbeatLog.debug(`Agent ${agentId} heartbeat deferred — provider throttle cooldown active until ${throttleCooldown.cooldownUntilAt} (source=${source})`);
            /*
            FNXC:ProviderThrottleIsTransient 2026-09-30-13:37 (RUFU-286):
            `startRun` already flipped the row to `running`, and a `skipStateTransition` completion leaves it
            there — which would erase the very condition this gate reads. `reconcileOrphanedRunningAgents`
            (every `checkMissedHeartbeats` poll) flips a running row with no active run back to `active`, so
            the SECOND deferred tick would find a healthy-looking agent and dispatch straight into the same
            429. Restoring the state the tick arrived in is therefore part of the deferral, not a state
            change: this branch is only reachable when the preloaded row was `error`, so the write can never
            lift an operator pause, and it is the same explicit-state-then-skip pattern the budget-park and
            exhausted-park branches use.
            */
            await this.store.updateAgentState(agentId, "error");
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: {
                reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.throttleCooldown,
                source,
                cooldownUntilAt: throttleCooldown.cooldownUntilAt,
                throttleStreak: throttleCooldown.throttleStreak,
              },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }

          const errorRecoveryLimit = resolveErrorRecoveryLimit(heartbeatModelSettings);
          const currentRetryCount = readHeartbeatErrorRetryCount(agent);
          const canAttemptErrorRecovery = isErrorRecoveryEligible(agent, errorRecoveryLimit);
          const recoveryBudgetExhausted = isHeartbeatManaged(agent)
            && agent.runtimeConfig?.enabled !== false
            && currentRetryCount >= errorRecoveryLimit
            && (isHeartbeatErrorRecoverable(agent) || isModelUnavailablePark(agent));

          if (canAttemptErrorRecovery) {
            const attempt = currentRetryCount + 1;
            const metadata = incrementHeartbeatErrorRecoveryMetadata(agent);
            try {
              await this.store.updateAgentState(agentId, "active");
              await this.store.updateAgent(agentId, {
                lastError: undefined,
                pauseReason: undefined,
                metadata,
              }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
              heartbeatLog.log(`Agent ${agentId} auto-recovered from ${agent.state === "error" ? "error state" : "heartbeat-model-unavailable park"} for heartbeat retry attempt ${attempt}/${errorRecoveryLimit}`);
              await audit.database({
                type: "agent:auto-recover-error-state",
                target: agentId,
                metadata: { agentId, attempt, limit: errorRecoveryLimit, source },
              });
              agent = (await this.store.getAgent(agentId)) ?? {
                ...agent,
                state: "active",
                lastError: undefined,
                pauseReason: undefined,
                metadata,
              };
            } catch (recoveryErr) {
              heartbeatLog.warn(`Agent ${agentId} error-state recovery bookkeeping failed: ${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)} — continuing with existing state`);
            }
          } else if (recoveryBudgetExhausted) {
            try {
              // startRun may have flipped the agent to "running"; restore a parked terminal state.
              // Exhausted model-unavailable parks keep their pause reason so the UI still
              // points at credentials/model config rather than a generic retry-exhausted label.
              await this.store.updateAgentState(agentId, "paused");
              await this.store.updateAgent(agentId, {
                pauseReason: isModelUnavailablePark(agent)
                  ? HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON
                  : HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON,
              });
              heartbeatLog.warn(`Agent ${agentId} error recovery exhausted after ${currentRetryCount}/${errorRecoveryLimit} attempts — pausing`);
              await audit.database({
                type: "agent:error-retry-exhausted",
                target: agentId,
                metadata: { agentId, attempts: currentRetryCount, limit: errorRecoveryLimit, source },
              });
            } catch (exhaustionErr) {
              heartbeatLog.warn(`Agent ${agentId} error-retry exhaustion bookkeeping failed: ${exhaustionErr instanceof Error ? exhaustionErr.message : String(exhaustionErr)} — completing run without retry`);
            }
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: {
                reason: isModelUnavailablePark(agent)
                  ? HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON
                  : HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON,
                attempts: currentRetryCount,
                limit: errorRecoveryLimit,
              },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          } else if (
            agent.state === "error"
            && isHeartbeatManaged(agent)
            && agent.runtimeConfig?.enabled !== false
            && !isStaleWorktreeModuleResolutionError(agent.lastError ?? "")
          ) {
            /*
            FNXC:AgentHeartbeat 2026-07-12-18:34:
            FN-7859 treats a durable non-recoverable error as terminal-until-operator-action. The heartbeat run-entry path must park it before the timer unregisters so the agent is inspectable and not stranded in bare error.
            */
            try {
              await this.store.updateAgentState(agentId, "paused");
              await this.store.updateAgent(agentId, { pauseReason: HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON });
              heartbeatLog.warn(`Agent ${agentId} has unrecoverable heartbeat error — pausing for operator action`);
              await audit.database({
                type: "agent:error-parked-unrecoverable",
                target: agentId,
                metadata: { agentId, source },
              });
            } catch (parkErr) {
              heartbeatLog.warn(`Agent ${agentId} unrecoverable error-state park failed: ${parkErr instanceof Error ? parkErr.message : String(parkErr)} — preserving run completion`);
            }
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_ERROR_UNRECOVERABLE_PAUSE_REASON, state: agent.state, recoveryEligible: false },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          } else {
            heartbeatLog.log(`Agent ${agentId} state is "${agent.state}" but is not eligible for heartbeat recovery — graceful exit`);
            try {
              if (agent.state === "error") {
                await this.store.updateAgentState(agentId, "error");
              }
            } catch (restoreErr) {
              heartbeatLog.warn(`Agent ${agentId} non-recoverable error-state restore failed: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)} — preserving run completion`);
            }
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.invalidState, state: agent.state, recoveryEligible: false },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
        }

        /*
        FNXC:MemoryAgent 2026-08-11-09:41:
        Memory Keeper runs before task/session assembly so 4a consumes no model quota. Provenance,
        not its name, identifies fallback-named owners. Disabled or unavailable environments are
        successful skips; runtime errors remain failed runs so completeRun owns shared recovery.
        */
        if (agent.metadata?.builtInMemoryAgent === true) {
          const emit = async (type: "memory:consolidation-completed" | "memory:consolidation-skipped" | "memory:consolidation-failed" | "memory:semantics-inferred" | "memory:semantics-skipped", metadata: Record<string, unknown>) => {
            try { await audit.database({ type, target: agentId, metadata }); } catch { /* audit is best effort */ }
          };
          /* FNXC:MemoryAgent 2026-08-11-10:17: Procedure seeding preserves operator edits and is best-effort, so a filesystem failure cannot prevent deterministic upkeep. */
          try {
            await ensureDefaultHeartbeatProcedureFile(rootDir, agent.heartbeatProcedurePath ?? `.fusion/agents/${agentId}/HEARTBEAT.md`, "# Memory Keeper\n\nRun deterministic graph refresh, recall consolidation, and graph-reference merging. Merge graph references without dropping existing ids. Do not use an LLM. Unchanged inputs write nothing.");
          } catch (error) {
            heartbeatLog.warn(`Unable to seed Memory Keeper heartbeat procedure: ${error instanceof Error ? error.message : String(error)}`);
          }
          if (!await resolveMemoryConsolidationEnabledForHeartbeat(taskStore, heartbeatModelSettings)) {
            await emit("memory:consolidation-skipped", { agentId, reason: "disabled" });
            await this.completeRun(agentId, run.id, { status: "completed", resultJson: { reason: "memory_consolidation_disabled" }, skipStateTransition: true });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
          const resolution = await resolveMemoryConsolidationPorts({ taskStore, rootDir, agentId, settings: heartbeatModelSettings });
          if (resolution.status === "unavailable") {
            await emit("memory:consolidation-skipped", { agentId, reason: "unavailable", unavailableReason: resolution.reason });
            await this.completeRun(agentId, run.id, { status: "completed", resultJson: { reason: "memory_consolidation_unavailable", unavailableReason: resolution.reason }, skipStateTransition: true });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
          try {
            const outcome = await new MemoryConsolidationService(resolution.ports).runConsolidationTick({ agentId, projectId: resolution.projectId });
            if (outcome.skipped) await emit("memory:consolidation-skipped", { agentId, reason: outcome.skipped });
            else {
              if (outcome.semanticsWritten > 0) await emit("memory:semantics-inferred", { agentId, edgesWritten: outcome.semanticsWritten, edgesDeduped: outcome.semanticsDeduped, edgesDroppedUnresolved: outcome.semanticsDroppedUnresolved });
              if (outcome.semanticsSkipped) await emit("memory:semantics-skipped", { agentId, reason: outcome.semanticsSkipped });
              if (outcome.changed) {
                // `changed` drives emission but is not part of the published audit metadata contract.
                const { changed: _changed, skipped: _skipped, ...metadata } = outcome;
                await emit("memory:consolidation-completed", { agentId, ...metadata });
              }
            }
            await this.completeRun(agentId, run.id, { status: "completed", resultJson: { reason: "memory_consolidation", ...outcome }, skipStateTransition: true });
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            await emit("memory:consolidation-failed", { agentId, stage: error instanceof MemoryConsolidationError ? error.stage : "unknown", recoverable: isHeartbeatErrorRecoverable({ lastError: message }), priorRetryCount: readHeartbeatErrorRetryCount(agent), retryLimit: resolveErrorRecoveryLimit(heartbeatModelSettings) });
            await this.completeRun(agentId, run.id, { status: "failed", stderrExcerpt: message, errorMessage: message });
          }
          return (await this.store.getRunDetail(agentId, run.id))!;
        }

        // Check if agent has identity (used later for no-task run decisions)
        const agentHasIdentity = hasAgentIdentity(agent);
        const isAgentEphemeral = isEphemeralAgent(agent);
        const canRunNoTaskHeartbeat = agentHasIdentity && !isAgentEphemeral;

        // Resolve task assignment (explicit override → existing assignment → inbox-lite selection)
        let taskId = explicitTaskId ?? agent.taskId;
        let inboxSelection: InboxTask | null = null;

        /*
        FNXC:LaneCapabilityRevalidation 2026-09-26-19:40 (RUFU-272 Step 2):
        A wake on `explicitTaskId ?? agent.taskId` never re-ran the bind policy, so an
        implementation-class card bound to a capability-ineligible lane (audit-only roles, or
        `assignmentPolicy: "none"`/`"explicit-only"` without the durable-owner witness) executed on
        that lane every heartbeat forever — the RUFU-222/254/256/257 wedge, with no named decline
        anywhere. The claim-time gates (`claimTaskForAgent` witness, auto-claim filter) were right;
        the wake path simply re-trusted the stored binding.

        The revalidation now runs the SAME verdict as every bind surface, with the durable-owner
        witness (`task.assignedAgentId === agent.id`, not the presence of an explicitTaskId) and the
        card's workflow-resolved implementation lanes. A refusal declines ONLY for this wake: the
        binding is never mutated here (the `reconcile-lane-capability-misbind` sweep is the single
        mutation owner), and the wake falls through to inbox/auto-claim exactly as an unbound lane
        does, so the lane stays useful. Suppressions are absolute: paused/user-paused cards
        (RUFU-260 pause constraint), cards carried by a live session or a live heartbeat run other
        than this tick (a running card is never declined out from under itself), and any unreadable
        or absent task row — the gate fails OPEN to the pre-existing behavior.
        */
        if (taskId) {
          const wakeTaskId = taskId;
          // Fail-open: an unreadable (or absent, in reduced fakes) bound row keeps the pre-existing
          // wake behavior; the deeper task_not_found handling stays the authority for missing cards.
          const boundTask = await Promise.resolve().then(() => taskStore.getTask(wakeTaskId)).catch(() => null);

          /*
          FNXC:OperatorClosurePark 2026-11-23-00:17 (RUFU-648 step 8 - this arm replaces an inverted one):
          A terminal-until-human park is refused THE WAKE here, by dropping `taskId` before any ceremony
          runs, and the card then falls through to the inbox/auto-claim path below exactly as an unbound
          wake does. Three properties decide this shape, and each is the negation of an alternative:

          - It is NOT expressed as an entry in `declineable` beneath it. That list is a list of
            SUPPRESSIONS, so adding a predicate there means "do not evaluate a capability decline", which
            falls back to the pre-existing wake and still runs the card. An earlier revision of this line
            did precisely that, and `operator-closure-wake-decline.test.ts` measured the result: the
            parked card was handed a session anyway. Naming the arm after what it must do (not wake) is
            what keeps the next reader from re-inventing the same inversion.
          - It runs NO decline ceremony. `recordLaneCapabilityDecline` writes an operator line, an audit
            row and a ledger witness all claiming the LANE is unable, and its implementation branch then
            tries to release the card into Workflow Executor admission. Both claims are false for a park -
            the lane is fine, the card is finished - and the release is a second door into admission
            around a disposition whose entire purpose is that only an operator opens it.
          - It writes NOTHING per wake: no History line, no audit row, no move, no unbind. A no-op that
            costs a board write on every heartbeat would reintroduce churn through the observability arm,
            and the binding must stay put - `reconcile-lane-capability-misbind` is the only mutation owner.
          - It keys on `isOperatorClosureDisposition`, not `isTaskParkedAgainstRediscovery`. FN-209's six
            environment origins are a self-clearing hold whose recovery is `resumeExternallyBlockedTask`,
            and changing when they wake is not this card's contract; the pre-existing half-clear that can
            leave one of them frozen-but-admissible is recorded separately.

          A fresh operator comment on a parked card therefore also gets no session, which is the point:
          the disposition says no agent may act until a human does, and the operator's two doors (Retry on
          the Blocked panel, or closing the card) both clear or retire the fence first.
          */
          if (boundTask && isOperatorClosureDisposition(boundTask)) {
            heartbeatLog.log(
              `Wake on ${wakeTaskId} refused: terminal-until-human closure park stands - ${OPERATOR_CLOSURE_CLEAR_ACTION}`,
            );
            taskId = undefined;
          }
          const declineable = boundTask
            && !boundTask.paused && !boundTask.userPaused
            /*
            FNXC:OperatorClosurePark 2026-11-23-00:17 (RUFU-648): what this term does, stated exactly.
            It SUPPRESSES the capability-decline ceremony for a frozen card; it does not stop the wake,
            and it must never be read as doing so. A frozen card is not capability-ineligible, and letting
            the ceremony run against one would mint a lane-capability witness and an admission release for
            a card whose own disposition says nobody may run it. The closure half of the predicate is
            handled strictly above, which is where the wake is actually refused.
            */
            && !isTaskParkedAgainstRediscovery(boundTask)
            && !isTaskPlanningOrExecutionLive(wakeTaskId);
          // A card this block has already refused to wake is never declined either - see the arm above.
          if (declineable && taskId) {
            // Liveness of the carrying run: an active heartbeat run OTHER than this tick whose
            // snapshot names this card. This tick's own run may hold a stale snapshot from the
            // previous wake, so its id is explicitly excluded — otherwise the first decline would
            // erase itself on the second wake.
            const activeRun = await Promise.resolve().then(() => this.store.getActiveHeartbeatRun(agentId)).catch(() => null);
            const liveCarried = Boolean(activeRun)
              && activeRun!.id !== run.id
              && activeRun!.contextSnapshot?.taskId === wakeTaskId;
            if (!liveCarried) {
              /*
              FNXC:LaneCapabilityWake 2026-10-22-15:47 (RUFU-766):
              The revalidation now scores the bound card with the bar that matches the wake's PURPOSE, resolved
              through the single core entry point so this call site and every bind surface cannot drift apart.
              `reviewColumn` comes from the card's own workflow and fails closed: an unresolvable vocabulary
              leaves `undefined`, which routes back to the implementation bar exactly as before.
              */
              const reviewColumn = (await resolveTaskLifecycleColumns(taskStore, wakeTaskId).catch(() => undefined))?.review;
              /*
              FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369):
              Candidacy is resolved before the bind verdict and for EVERY wake that resolves a card, because the
              lane this catches is the one the capability bar waves through: a `done` or `todo` lane is not
              implementation-class, so `evaluateWakeCapabilityBind` returns allowed whatever role the lane holds
              and the reviewer session ran on a card that cannot hold the gate it was told to clear.
              An unreadable workflow yields `{known:false}`, which performs no decline — the wake keeps the
              pre-existing behavior rather than being refused on an unknown.

              FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
              The call now also hands the resolver its `workspaceRootDir`, because the merge authority's waiver
              question is answered over the card's CURRENT content and that capture needs the repo root. Nothing
              else about this seam changes: the `rootDir` guard at the top of `executeHeartbeat` already proved it,
              the whole chain still resolves inside the existing `.catch(() => ({known:false}))`, so a settings read
              or capture that fails yields an unknown and no decline; and `automationCorroborated` /
              `freshCommentWake` keep their exact meaning. The waiver answer can only ever REMOVE this card from
              candidacy, and only when the merge authority itself has accepted it.
              */
              const reviewCandidacy = wakeLaneIsReviewerOnly(agent)
                ? await Promise.resolve()
                  .then(async () => resolveWakeReviewCandidacyContext(taskStore, boundTask, { workspaceRootDir: rootDir }))
                  .then((ctx) => isReviewWakeCandidate(boundTask, ctx))
                  .catch(() => ({ known: false as const }))
                : ({ known: false as const });
              const wakeBindVerdict = evaluateWakeTaskBind(agent, boundTask, {
                purpose: wakePurpose ?? "implementation",
                reviewColumn,
                explicitRouting: boundTask.assignedAgentId === agent.id,
                executorRoleOverride: boundTask.sourceMetadata?.executorRoleOverride === true,
                implementationColumns: await resolveTaskImplementationColumns(taskStore, wakeTaskId),
                reviewCandidacy,
                automationCorroborated: source === "automation",
                freshCommentWake: wakeHasFreshCommentEvidence,
              });
              if (!wakeBindVerdict.allowed) {
                /*
                FNXC:LaneCapabilityWake 2026-10-22-15:48 (RUFU-766):
                A refusal on a review-owned card by a wake that was NOT dispatched to review is a routing fact, not
                a capability mismatch, and the decline ceremony must not run for it: the sentence, the audit row,
                the ledger witness and the executor hand-off are all claims that the lane is unable, and a timer,
                a manual wake, or a comment wake proves nothing about ability. Measured on rtm3, that ceremony is
                what minted the witnesses now holding KUBE-027/182/185/187 out of review.

                The card still must not execute here — a wake that did not ask for a review may not start or
                re-start one — so the arm falls through to inbox/auto-claim exactly as a decline does, minus the
                ceremony. A review-purpose refusal keeps the full ceremony: that one is a lane genuinely unable
                to review, and it is the only thing that may write a review witness.
                */
                const declinePurpose: WakePurpose = wakePurpose ?? "implementation";
                const reviewOwnedCard = isReviewOwnedTask(boundTask, reviewColumn);
                if (declinePurpose === "review" || !reviewOwnedCard) {
                  /*
                  FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369):
                  A wake withheld on reviewer candidacy is a second refusal at the SAME seam, so it reuses the SAME
                  ceremony (operator line, bounded deduped audit row, review-ledger witness) and differs only in the
                  named code and the operator sentence. Forking a parallel decline path is what produced the
                  pre-RUFU-682 split where the log, the audit row, and the ledger disagreed about one refusal. A
                  role/policy mismatch keeps RUFU-766's purpose-selected descriptor verbatim.
                  */
                  const candidacyDecline = wakeBindVerdict.code === REVIEW_CANDIDACY_DECLINE_CODE;
                  await this.recordLaneCapabilityDecline(
                    agent,
                    boundTask,
                    run.id,
                    declinePurpose,
                    candidacyDecline
                      ? { code: wakeBindVerdict.code, reason: wakeBindVerdict.reason }
                      : undefined,
                  );
                  if (declinePurpose === "review") {
                    /*
                    FNXC:LaneCapabilityWake 2026-10-22-15:48 (RUFU-766):
                    No Workflow Executor hand-off on a review refusal. The release seam only accepts
                    queued/hold-lane cards (`not_queered` otherwise), so for a card sitting in its review lane it
                    can only refuse — and an attempt that could someday succeed would move the card away from the
                    pool that owns the review, leaving a review-lane card with no owner. Asserted as behavior in
                    `review-lane-capability-refusal.test.ts`: owner, column, branch, worktree, externalBlock and
                    pause state all unchanged after a review-purpose decline.
                    */
                    heartbeatLog.log(`Lane-capability decline for ${agentId}/${wakeTaskId} kept the review binding — the review lane owns this card's routing`);
                  } else {
                    /*
                    FNXC:LaneCapabilityReviewRefusal 2026-10-15-21:15 (RUFU-685):
                    A declined binding still has to be dealt with, or the card is assigned to an agent that will
                    never run it: the decline named the mismatch and stopped the session, and nothing released the
                    assignment, so a queued card could sit claimed-by-nobody-forever while every later wake took the
                    same decline. The sanctioned release is the same durable seam the model used to be trusted with
                    (`fn_task_handoff_to_workflow_executor` → `handoffTaskToWorkflowExecutor`), which is why this path
                    now calls it directly instead of asking a session to do it: the refusal means the session must not
                    run at all, so a tool the run never opens cannot be the cure. Measured on the failing heartbeat
                    suite: the wake ended `status: completed, resultJson.reason: "no_assignment"` with zero sessions and
                    zero releases — the handoff invariant the suite encodes ('release durably, do not log ready') had
                    become unreachable.

                    The seam is its own authority on what may be released: it refuses `paused`, `checkout_held`,
                    `assigned_to_other`, and any card outside the queued/hold lane (`not_queued`) — so an RUFU-682
                    review-lane refusal stays bound and keeps its review routing, exactly as before. The attempt is
                    best-effort and outcome-logged: an AgentStore without the method, or a refusal, leaves the decline
                    behaving exactly as it did one commit ago.
                    */
                    const released = await Promise.resolve(
                      this.store.handoffTaskToWorkflowExecutor?.(agentId, wakeTaskId, runContext),
                    ).catch((handoffErr: unknown) => {
                      heartbeatLog.warn(`Lane-capability decline release failed for ${agentId}/${wakeTaskId}: ${handoffErr instanceof Error ? handoffErr.message : String(handoffErr)}`);
                      return null;
                    });
                    // FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369): the line names WHICH refusal spoke.
                    if (released && !released.ok) {
                      heartbeatLog.log(`${candidacyDecline ? "Reviewer-candidacy" : "Lane-capability"} decline for ${agentId}/${wakeTaskId} kept the binding — Workflow Executor release refused (${released.reason})`);
                    } else if (released) {
                      heartbeatLog.log(`${candidacyDecline ? "Reviewer-candidacy" : "Lane-capability"} decline for ${agentId}/${wakeTaskId} released the queued card to Workflow Executor admission`);
                    }
                  }
                } else {
                  heartbeatLog.log(`Wake on ${wakeTaskId} is not review-purpose and the card sits in its review lane; the wake neither runs it nor declines the lane`);
                }
                // Decline ≠ unbind by raw write: the release above is the only thing that may drop the binding.
                taskId = undefined;
              }
            }
          }
        }

        if (!taskId) {
          /*
          FNXC:AgentRouting 2026-07-12-12:10: pass runtimeConfig so the inbox selector can enforce per-agent assignmentPolicy (issue #2015).

          FNXC:LaneCapabilityVocabulary 2026-09-26-19:40 (RUFU-272 Step 2):
          The projection carried only the deprecated singular `role`, so a multi-role lane (e.g.
          ["reviewer","executor"]) read to the selector's bind evaluator as reviewer-only and its
          implementation work vanished from the offer list. `agentRoles()` prefers the full `roles`
          array — project it and every tag becomes visible; the singular field stays for legacy lanes.
          */
          inboxSelection = await taskStore.selectNextTaskForAgent(agentId, { id: agent.id, role: agent.role, roles: agent.roles, runtimeConfig: agent.runtimeConfig });
          if (inboxSelection) {
            // Defense-in-depth re-check with the shared evaluator: executorRoleOverride bypasses the role
            // check only — assignmentPolicy "none" is never overridable (issue #2015).
            const bindVerdict = evaluateImplementationTaskBind(agent, inboxSelection.task, {
              explicitRouting: true,
              executorRoleOverride: inboxSelection.task.sourceMetadata?.executorRoleOverride === true,
              implementationColumns: await resolveTaskImplementationColumns(taskStore, inboxSelection.task.id),
            });
            if (!bindVerdict.allowed) {
              heartbeatLog.log(
                `Agent ${agentId} (role=${agent.role}) skipped inbox-selected task ${inboxSelection.task.id} due to executor-role assignment policy`,
              );
              inboxSelection = null;
            }
          }
          if (inboxSelection) {
            taskId = inboxSelection.task.id;
            heartbeatLog.log(`Inbox selected task ${taskId} (priority: ${inboxSelection.priority}) for agent ${agentId}`);

            // Persist assignment to AgentStore so subsequent runs retain linkage.
            if (agent.taskId !== taskId) {
              await this.store.assignTask(agentId, taskId, runContext);
              // Audit trail: record assignment mutation (FN-1404)
              await audit.database({ type: "task:assign", target: taskId });
            }

            // FN-1253 compatibility: if checkout API is available on TaskStore,
            // try to claim the lease. On conflict, skip this task gracefully.
            const checkoutTask = (taskStore as TaskStore & {
              checkoutTask?: (taskId: string, agentId: string, runContext?: RunMutationContext) => Promise<unknown>;
            }).checkoutTask;
            if (typeof checkoutTask === "function") {
              try {
                await checkoutTask.call(taskStore, taskId, agentId, runContext);
                // Audit trail: record checkout mutation (FN-1404)
                await audit.database({ type: "task:checkout", target: taskId });
              } catch (checkoutErr) {
                heartbeatLog.warn(`Task ${taskId} checkout failed: ${checkoutErr instanceof Error ? checkoutErr.message : String(checkoutErr)} — skipping`);
                taskId = undefined;
                inboxSelection = null;
              }
            }
          }
        }

        if (taskId && run.contextSnapshot?.taskId !== taskId) {
          const updatedRun: AgentHeartbeatRun = {
            ...run,
            contextSnapshot: {
              ...(run.contextSnapshot ?? {}),
              taskId,
            },
          };
          await this.store.saveRun(updatedRun);

          // Update engine run context with resolved taskId for audit trail (FN-1404)
          engineRunContext.taskId = taskId;
        }

        let autoClaimCandidates: AutoClaimCandidate[] = [];
        let autoClaimPromptCandidates: readonly AutoClaimCandidate[] = [];
        let autoClaimSnapshotCandidateCount = 0;
        let autoClaimRoleFilteredCount = 0;
        const autoClaimEnabled = isAutoClaimRelevantTasksEnabled(agent);
        const engineerBacklogAutoClaim = resolveEngineerBacklogAutoClaim(agent, heartbeatModelSettings);
        if (!taskId && canRunNoTaskHeartbeat && autoClaimEnabled && this.snapshotManager) {
          try {
            const snapshot = await this.snapshotManager.getSnapshot();
            /*
            FNXC:AutoClaim 2026-06-21-10:35:
            FN-6850 requires the heartbeat consumer to re-resolve cached auto-claim candidates against canonical task rows before both ranking and prompt rendering, preventing superseded FN-6812-style triage tasks from being surfaced or claimed within the snapshot TTL.
            */
            const freshCandidates = await resolveFreshAutoClaimCandidates(taskStore, snapshot.tasks);
            autoClaimSnapshotCandidateCount = freshCandidates.length;
            autoClaimPromptCandidates = freshCandidates;
            /*
            FNXC:LaneCapabilityVocabulary 2026-09-26-19:40 (RUFU-272 Step 2):
            The auto-claim filter judged candidates with the LEGACY column vocabulary, so on a
            renamed board no candidate ever read as implementation work — the filter vacuously
            passed (harmless) while the wake gate and dispatcher disagreed about what implementation
            work IS. Candidates are now evaluated over legacy ∪ workflow-resolved lanes, with ONE
            shared IR cache across the whole candidate list (resolution dedupes per workflow).
            */
            const autoClaimIrCache = new Map<string, WorkflowIr>();
            const roleCompatibleCandidates: AutoClaimCandidate[] = [];
            for (const candidate of freshCandidates) {
              const implementationColumns = await resolveTaskImplementationColumns(taskStore, candidate.id, autoClaimIrCache);
              if (canAgentTakeImplementationTask(agent, candidate, { allowEngineer: engineerBacklogAutoClaim, implementationColumns })) {
                roleCompatibleCandidates.push(candidate);
              }
            }
            const skippedIncompatibleCount = freshCandidates.length - roleCompatibleCandidates.length;
            autoClaimRoleFilteredCount = skippedIncompatibleCount;
            if (skippedIncompatibleCount > 0) {
              heartbeatLog.log(
                `Agent ${agentId} (role=${agent.role}) skipped auto-claim of ${skippedIncompatibleCount} implementation task(s) — ${engineerBacklogAutoClaim ? "only executor agents or engineer agents opted into engineerBacklogAutoClaim may claim implementation work" : "only executor agents may claim implementation work by default"}`,
              );
            }

            autoClaimCandidates = roleCompatibleCandidates;
            const ranked = roleCompatibleCandidates
              .map((candidate) => ({ candidate, score: candidate.baseScore + taskRelevanceScore(agent, candidate) }))
              .filter((entry) => entry.score > 0)
              .sort((a, b) => b.score - a.score || (a.candidate.columnMovedAt ?? a.candidate.createdAt).localeCompare(b.candidate.columnMovedAt ?? b.candidate.createdAt));

            if (ranked.length > 0) {
              const winnerId = ranked[0].candidate.id;
              const winner = await taskStore.getTask(winnerId);
              const claimResult = await this.store.claimTaskForAgent(agentId, winner.id, runContext);
              if (claimResult.ok) {
                taskId = winner.id;
                heartbeatLog.log(`Agent ${agentId} auto-claimed relevant task ${taskId}`);
              } else {
                heartbeatLog.log(`Agent ${agentId} auto-claim skipped (${claimResult.reason})`);
              }
            }
          } catch (autoClaimError) {
            const autoClaimMessage = autoClaimError instanceof Error ? autoClaimError.message : String(autoClaimError);
            /*
            FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626):
            The claim guard throw is the same composition-root class as the handoff tool's;
            naming it keeps "the host has no TaskStore mount" distinguishable from every
            other scan error. Non-matching errors keep the exact prior warning shape.
            */
            heartbeatLog.warn(
              AGENT_STORE_TASK_MOUNT_GUARD.test(autoClaimMessage)
                ? `Auto-claim scan failed for ${agentId}: the AgentStore in this host was constructed without a TaskStore mount (${autoClaimMessage}) — a composition-root configuration error, not a candidate-filter result`
                : `Auto-claim scan failed for ${agentId}: ${autoClaimMessage}`,
            );
          }
        }
        if (!taskId) {
          // Agents with identity (soul, instructions, memory) should run a full heartbeat
          // session even without a task, so they can do ambient work like messaging,
          // memory management, task creation, and delegation.
          // Ephemeral agents and agents without identity still exit gracefully.
          if (!canRunNoTaskHeartbeat) {
            heartbeatLog.log(`Agent ${agentId} has no task assignment — graceful exit`);
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.noAssignment },
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
          heartbeatLog.log(`Agent ${agentId} has no task but has identity — running no-task heartbeat`);
        }
        let isNoTaskRun = !taskId;
        /*
        FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268):
        The idle ladder is scored on how the run BEGAN, not on how `isNoTaskRun` happens to read at the
        completion tail. Two in-session paths flip that flag to true after real work: the terminal-lane
        clear that drops an assignment to a card that already finished, and `fn_task_handoff_to_workflow_executor`
        releasing a queued task. Either leaves the tail looking like an unassigned heartbeat while the run
        consumed a task, so this early snapshot is what `foundWork` is derived from.
        */
        const runStartedUnassigned = !taskId;

        // Validate agent state (only for task-scoped runs)
        if (!isNoTaskRun) {
          const validStates = ["active", "running", "idle"];
          if (!validStates.includes(agent.state)) {
            heartbeatLog.log(`Agent ${agentId} state is "${agent.state}" — graceful exit`);
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.invalidState, state: agent.state },
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
        }

        // Fetch task context (only for task-scoped runs)
        let taskDetail: TaskDetail | undefined;
        if (!isNoTaskRun) {
          // taskId is guaranteed to be defined here because isNoTaskRun = !taskId
          const resolvedTaskId = taskId!;
          try {
            taskDetail = await taskStore.getTask(resolvedTaskId);
          } catch (taskDetailErr) {
            heartbeatLog.warn(`Task ${resolvedTaskId} fetch failed: ${taskDetailErr instanceof Error ? taskDetailErr.message : String(taskDetailErr)} — graceful exit`);
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.taskNotFound, taskId: resolvedTaskId },
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }

          if (await isTaskInTerminalLane(taskStore, taskDetail)) {
            if (agent.taskId === resolvedTaskId) {
              heartbeatLog.log(
                `Agent ${agentId} linked task ${resolvedTaskId} is ${taskDetail.column} — clearing assignment and running heartbeat without task context`,
              );
              try {
                await this.store.assignTask(agentId, undefined, runContext);
              } catch (clearErr) {
                heartbeatLog.warn(
                  `Failed to clear terminal task assignment ${resolvedTaskId} for ${agentId}: ${clearErr instanceof Error ? clearErr.message : String(clearErr)}`,
                );
              }

              taskId = undefined;
              taskDetail = undefined;
              isNoTaskRun = true;

              if (!canRunNoTaskHeartbeat) {
                await this.completeRun(agentId, run.id, {
                  status: "completed",
                  resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.noAssignment },
                });
                return (await this.store.getRunDetail(agentId, run.id))!;
              }
            } else {
              heartbeatLog.log(
                `Heartbeat for ${agentId} targeted terminal task ${resolvedTaskId} (${taskDetail.column}) — graceful exit`,
              );
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.terminalTask, taskId: resolvedTaskId, column: taskDetail.column },
              });
              return (await this.store.getRunDetail(agentId, run.id))!;
            }
          }

          if (isNoTaskRun) {
            heartbeatLog.log(`Agent ${agentId} terminal task assignment resolved into no-task heartbeat`);
          } else {
            const liveTaskDetail = taskDetail;
            if (!liveTaskDetail) {
              heartbeatLog.warn(`Task ${resolvedTaskId} lost detail after terminal-assignment handling — graceful exit`);
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.taskNotFound, taskId: resolvedTaskId },
              });
              return (await this.store.getRunDetail(agentId, run.id))!;
            }

            // Checkout enforcement: agent must hold the lease to work on this task.
            // The heartbeat only validates existing checkout state — it does NOT attempt
            // to acquire a checkout itself. The calling system (scheduler, API trigger)
            // is responsible for checking out the task before the heartbeat starts.
            if (liveTaskDetail.checkedOutBy && liveTaskDetail.checkedOutBy !== agentId) {
              heartbeatLog.warn(
                `Agent ${agentId} does not hold checkout for ${resolvedTaskId} (held by ${liveTaskDetail.checkedOutBy}) — graceful exit`
              );
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: {
                  reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.checkoutConflict,
                  taskId: resolvedTaskId,
                  checkedOutBy: liveTaskDetail.checkedOutBy,
                },
              });
              return (await this.store.getRunDetail(agentId, run.id))!;
            }

          }
        }

        // Track usage via callbacks
        const STDOUT_EXCERPT_LIMIT = 4000;
        let outputLength = 0;
        let toolCallCount = 0;
        let heartbeatSummary: string | undefined;
        let heartbeatCompletionLatched = false;
        let heartbeatProgressBudgetExhausted = false;
        let heartbeatSession: { abort?: () => void | Promise<void>; dispose?: () => void } | undefined;
        let stdoutExcerpt = "";
        /*
        FNXC:HeartbeatDoneDrainGrace 2026-11-25-14:22 (RUFU-524):
        Bounded `fn_heartbeat_done`. The refusal of a repeat call and `session.dispose()` are both requests to
        a loop that is not obliged to honor them: on `agent-3ac88b82` the session called done hundreds of
        times across one episode and kept emitting provider callbacks afterwards. The run must END.

        Two bounds, both code-owned, both per run:
        - a repeat cap: the (cap+1)-th call force-stops the emitting session;
        - a drain grace: a session that declared done and then hangs is force-stopped this long after the
          accepted call, well inside the 2× -timeout recovery window so recovery never has to author a
          `terminated` row for work that only failed to stop talking.
        Neither may cost a healthy round anything: the finally clears the grace the moment the execution
        settles, so a run that finishes pays no extra dispose, no extra run, and no terminal rewrite.
        */
        let heartbeatDoneCallCount = 0;
        let runExecutionSettled = false;
        let drainGraceTimer: ReturnType<typeof setTimeout> | undefined;
        const forceStopHeartbeatSession = (reason: string): void => {
          if (drainGraceTimer) {
            clearTimeout(drainGraceTimer);
            drainGraceTimer = undefined;
          }
          heartbeatLog.warn(`Heartbeat force-stopped reason=${reason} agentId=${agentId} runId=${run.id}`);
          stopHeartbeatSession();
          try {
            heartbeatSession?.dispose?.();
          } catch (disposeErr) {
            heartbeatLog.warn(`Heartbeat force-stop dispose failed agentId=${agentId} runId=${run.id}: ${disposeErr instanceof Error ? disposeErr.message : String(disposeErr)}`);
          }
        };
        const armHeartbeatDrainGrace = (): void => {
          if (drainGraceTimer) clearTimeout(drainGraceTimer);
          drainGraceTimer = setTimeout(() => {
            drainGraceTimer = undefined;
            if (runExecutionSettled) return;
            /*
            FNXC:HeartbeatDoneDrainGrace 2026-11-25-15:58 (RUFU-524):
            A grace that outlives its monitor is a stray timer pointed at a session nobody owns any more. The
            monitor stops (tests tear it down, the engine shuts a lane down) while the armed handle is still
            due; firing then aborts and disposes into a run whose host has already moved on, which measured
            as two `heartbeat-done-boundary-closure` cases going red only inside a multi-file run and green
            alone. Stopping the monitor is the owner saying it no longer wants the force-stop, so disarm here
            rather than relying on the run's `finally` — a hung run is exactly the case that never reaches it.
            */
            if (!this.isRunning) return;
            forceStopHeartbeatSession("done-drain-grace-elapsed");
          }, HEARTBEAT_DONE_DRAIN_GRACE_MS);
          drainGraceTimer.unref?.();
        };

        /*
        FNXC:HeartbeatDoneTermination 2026-10-12-10:44:
        RUFU-355: `fn_heartbeat_done` used to be a plain recorder that returned a sentence, so pi's turn
        loop handed the model another turn after it had already declared the heartbeat finished. On
        RUFU-354's `engineer` lane the tool was called eight times inside 361 s, twice in a row 2.603 s
        apart with no tool call between them, and every repeat re-stamped `heartbeatSummary` and re-ran
        the read-marker bookkeeping while the tool stream continued seamlessly across each boundary.
        Done is now terminal for the heartbeat run: the first call claims the run's summary and keeps its
        exact result text, and every call returns pi's `AgentToolResult.terminate` hint so the tool batch
        ends the agent run rather than continuing it. A repeat records nothing — the first summary wins,
        and the single `completeRun("completed")` reached after the awaited prompt stays the run's only
        completion, so one wake still produces exactly one completed heartbeat run.
        */
        let heartbeatDoneRecorded = false;

        /*
        FNXC:HeartbeatTelemetry 2026-10-13-08:05:
        Runtime construction may synchronously report tool activity before trackAgent owns the
        session. Admit only that exact pending run while its pre-track cancellation fence is open;
        after tracking, every terminal fence remains mandatory for provider callbacks.
        */
        const acceptsRunEvent = (toolResultName?: string): boolean => {
          /*
          FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524):
          A run whose row is terminal answers nothing. This is the gate the zombie walked through: after
          recovery untracked the agent the run matched only the pending-ledger branch below, and that entry
          is cleared in the `finally` a hung prompt never reaches.

          FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
          One callback is excepted: the accepted `fn_heartbeat_done`'s OWN result callback. RUFU-783 closes
          the healthy row inside that tool's execute and RUFU-355 latches completion in the same execute, so
          pi's `onToolEnd` for it arrives behind both refusals and the log lost the `tool_result` half of the
          pair the Activity view and the census read. The allowance is spent here, before the row is written,
          so a callback that is refused cannot have spent it, and a callback that spends it cannot be refused
          by the fence that just armed. Nothing else qualifies: a repeat call's result, a sibling tool's
          result, and every text/thinking delta keep the refusal — and the ARTIFACT bound stays core's
          `RUN_LOG_TERMINAL_TAIL_ROWS`, because the closing text reaches that store through the AgentLogger's
          own buffered flush without ever passing this gate.
          */
          const closedForTerminal = this.isRunLogClosed(run.id);
          const boundaryResult =
            closedForTerminal
            && toolResultName === "fn_heartbeat_done"
            && this.consumeRunLogTerminalTail(run.id);
          if (closedForTerminal && !boundaryResult) return false;
          /*
          FNXC:HeartbeatLivenessTruth 2026-11-25-14:22 (RUFU-524):
          Liveness is an event that happened, not a field a run path remembers to update. The watchdog's
          `isAgentUnresponsive` reads `lastSeen`, and `touchRunLiveness` was called only from tool-result
          handling — so an agent streaming text and tool calls for 40 minutes (149 such agents, worst silent
          18.7 h) was declared unresponsive at 2× its timeout, terminated, and re-dispatched every window.
          Every admitted callback is proof of life, so proof of life is taken HERE, at the gate every
          callback must pass, rather than in each of the eight call sites that could forget it.
          */
          const live = this.trackedAgents.get(agentId);
          if (live?.runId === run.id) live.lastSeen = Date.now();
          const tracked = live;
          if (tracked?.runId === run.id) {
            return !tracked.eventFenceClosed
              && !tracked.cancellationRequested
              && (boundaryResult || !heartbeatCompletionLatched)
              && !heartbeatProgressBudgetExhausted;
          }
          const pending = this.pendingHeartbeatRuns.get(agentId);
          return pending?.runId === run.id
            && !pending.cancellationRequested
            && (boundaryResult || !heartbeatCompletionLatched)
            && !heartbeatProgressBudgetExhausted;
        };
        const stopHeartbeatSession = (): void => {
          // AgentSession.abort is the supported Pi cancellation entry point. It is
          // intentionally best effort: completeRun still fences any late settlement.
          void Promise.resolve(heartbeatSession?.abort?.()).catch((error: unknown) => {
            heartbeatLog.warn(`Failed to abort completed heartbeat ${agentId}/${run.id}: ${error instanceof Error ? error.message : String(error)}`);
          });
        };
        const appendStdoutExcerpt = (delta: string): void => {
          if (stdoutExcerpt.length >= STDOUT_EXCERPT_LIMIT) {
            return;
          }
          const remaining = STDOUT_EXCERPT_LIMIT - stdoutExcerpt.length;
          stdoutExcerpt += delta.slice(0, remaining);
        };

        this.registerRunSettleSignal(run.id);

        // Create fn_heartbeat_done tool
        /*
        FNXC:HeartbeatDoneSinglePredicate 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
        One answer for "this run is already finished", written once and returned from either way of learning
        it: the in-process latch (the call after the accepted one) or the durable row (a second execution body
        under one runId — the credential-rotation lane builds a fresh session, with a fresh closure, under the
        same run — whose memory never saw the first call). Only the row is asked, because the whole defect this
        family is about was in-process truth and durable truth drifting apart; the latch is the fast path in
        front of it, never the authority.
        */
        const heartbeatAlreadyCompleteAnswer = () => ({
          content: [{
            type: "text" as const,
            text: "Heartbeat already complete for this run. Nothing further was recorded; this turn is ending.",
          }],
          details: { repeated: true },
          terminate: true,
        });
        const heartbeatDoneTool: ToolDefinition = {
          name: "fn_heartbeat_done",
          label: "Heartbeat Done",
          description: "Signal that the heartbeat execution is complete. Call when finished, as the only tool call in its batch: it ends this heartbeat run.",
          parameters: heartbeatDoneParams,
          execute: async (_id: string, params: Static<typeof heartbeatDoneParams>) => {
            /*
            FNXC:HeartbeatDoneTermination 2026-10-12-10:44:
            Repeat calls answer as a distinct terminal no-op instead of re-running completion bookkeeping,
            and still carry the termination hint: pi ends a tool batch only when every finalized result in
            it sets the hint, so a batch that bundled `fn_heartbeat_done` with another tool continues and
            the next (repeat) call ends the run on its own. `terminate` survives the whole pi wrapper chain
            because `fn_heartbeat_done` is in `GATE_BYPASS_TOOL_NAMES` (neither gate re-wraps it) and
            `wrapToolsWithOutputBudget` rebuilds the result with a spread.
            */
            if (heartbeatDoneRecorded) {
              /*
              FNXC:HeartbeatDoneDrainGrace 2026-11-25-14:22 (RUFU-524):
              The refusal is a request; the cap is the answer. Counted per run: past the cap the emitting
              session is force-stopped rather than refused again, which is what bounds the 922-cycle file
              (`run-451c5d7b`) instead of declining cycle 923 politely.
              */
              heartbeatDoneCallCount++;
              if (heartbeatDoneCallCount > HEARTBEAT_DONE_REPEAT_CAP) {
                forceStopHeartbeatSession("heartbeat-done-repeat-cap");
              }
              return heartbeatAlreadyCompleteAnswer();
            }
            heartbeatDoneRecorded = true;
            heartbeatDoneCallCount++;
            
            /*
            FNXC:HeartbeatTerminalBoundary 2026-10-13-07:18 (merge origin/main):
            Upstream FN-9544 latches completion and aborts the session; the RUFU-355 guard above keeps
            `fn_heartbeat_done` a one-record call. The latch keeps the run-level boundary, and the
            params.summary guard is RETAINED: upstream's shape assigns `heartbeatSummary = undefined`
            over a summary a mixed batch had already recorded.
            */
            if (!heartbeatCompletionLatched) {
              heartbeatCompletionLatched = true;
              if (params.summary) {
                heartbeatSummary = params.summary;
              }
              /*
              FNXC:HeartbeatTerminalBoundary 2026-11-20-01:07 (RUFU-783):
              Completion is a terminal boundary, so the boundary owns the durable consequences: the
              acknowledgement on the row, the row closed `completed`, and the agent settled out of
              `running`. None of that may wait for the awaited provider prompt to settle - measured on
              `agent-3ac88b82`, an aborted session that never settled meant none of it ever ran, the row
              stayed `active` and the lane stayed `running` until the cadence reclaim reaped it twice
              (elapsedMs=1502675, then elapsedMs=3600565 against thresholdMs=120000). `settleRunAtDoneBoundary`
              swallows its own failures, so awaiting it can neither fail the accepted tool call nor delay
              the abort by more than a couple of bounded store writes.
              */
              const boundary = await this.settleRunAtDoneBoundary(agentId, run.id, params.summary);
              /*
              FNXC:HeartbeatDoneSinglePredicate 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
              The row said this run had already been closed out, so this call is a repeat wearing the clothes
              of a first call. Answering it `Heartbeat complete. Summary: …` tells the model its round was
              accepted and its summary was taken, when nothing was recorded and the store refused the close —
              and it is exactly the text a runaway loop was reading hundreds of times.
              */
              if (boundary === "already-accepted") {
                heartbeatLog.log(
                  `Heartbeat done refused on acknowledged run agentId=${agentId} runId=${run.id} reason=row-already-acknowledged`,
                );
                return heartbeatAlreadyCompleteAnswer();
              }
              stopHeartbeatSession();
              /*
              FNXC:HeartbeatDoneDrainGrace 2026-11-25-14:22 (RUFU-524):
              The accepted call ends the run only if the loop stops. Arm the bounded drain check here —
              before the abort — so a session whose abort never settles is stopped by this boundary, not by
              recovery's 2× -timeout termination of work that had already declared itself done.
              */
              armHeartbeatDrainGrace();
            }
            return {
              content: [{
                type: "text" as const,
                text: `Heartbeat complete.${params.summary ? ` Summary: ${params.summary}` : ""}`,
              }],
              details: {},
              /*
              FNXC:HeartbeatTerminalBoundary 2026-10-13-07:18 (merge origin/main):
              One `terminate` serving both reasons: RUFU-355 ends the batch whose tool declared the
              heartbeat done, FN-9544 ends ordinary single-tool batches at the completion boundary.
              The latch/abort above additionally protects mixed batches, whose aggregate result cannot
              terminate.
              */
              terminate: true,
            };
          },
        };

        // Build tools with task creation tracking and run context for mutation correlation
        // For no-task runs, exclude fn_task_log and document tools (they require a taskId)
        /*
        FNXC:HeartbeatIdlePreflight 2026-11-01-01:05 (RUFU-268):
        An idle tick the scheduler could not skip is still allowed to cost a question rather than a
        briefing. Admissible only when the gate proved the delta is confined to the candidate table, the run
        BEGAN unassigned (a handoff or terminal-lane clear mid-session is work, not idleness), and the agent
        is an identity agent that would otherwise be sitting through the full prompt assembly below.

        Every non-`noop` outcome falls through to that full path untouched, so the cheapest turn in the
        heartbeat can never be the reason real work was skipped: `work` clears the ladder and proceeds, an
        unparsable reply or a failed session proceeds, and `noop` is the only answer that ends the run — and
        it ends it with the SAME acknowledgement and wake cursor the full path would have written, because it
        goes through `recordAcknowledgedCompletion` rather than a second copy of that block.
        */
        if (
          isNoTaskRun
          && runStartedUnassigned
          && canRunNoTaskHeartbeat
          && source === "timer"
          && isIdleLadderEligibleWakeSignal(fresherSignal)
          && this.taskStore
        ) {
          const boardSignal = await collectBoardSignal({
            taskStore: this.taskStore,
            agent,
            autoClaimSnapshotManager: this.snapshotManager,
          }).catch((boardErr) => {
            heartbeatLog.warn(`idle-preflight-board-probe-failed for ${agentId}: ${boardErr instanceof Error ? boardErr.message : String(boardErr)}`);
            return undefined;
          });

          if (boardSignal) {
            const preflight = await this.runIdlePreflightTurn(agent, run.id, heartbeatModelSettings, boardSignal.autoClaimCandidates);
            const verdict = preflight.verdict;
            if (verdict === "noop") {
              const acknowledgement = await this.recordAcknowledgedCompletion({
                agent,
                runId: run.id,
                foundWork: false,
                consumedMessageIds: [],
                roomEntryIds: [],
              });
              /*
              FNXC:HeartbeatIdlePromptObservability 2026-11-27-16:34 (RUFU-737):
              The run that spends no session is exactly the run the operator was told is cheap, and until
              now nothing on its row proved that. Recorded AFTER the acknowledgement so the re-read inside
              the helper carries the ack forward, and BEFORE `completeRun` so the terminal row it writes by
              spreading the stored detail keeps both prompt fields. `work` and `unavailable` deliberately get
              nothing here: they fall through to the full path, which persists its own (much larger) prompt
              pair, and a second or smaller write would overwrite the briefing the agent actually received.
              */
              await this.persistIdlePreflightPromptObservation(agent, run, preflight.sent);
              heartbeatLog.debug(`idle-preflight-noop for ${agentId}: no session spent, ladder advanced`);
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: { reason: "idle_preflight_noop", toolCallCount: 0, ...acknowledgement },
              });
              return (await this.store.getRunDetail(agentId, run.id))!;
            }
            if (verdict === "work") {
              // Fresh work means the agent is not idling; the ladder resets before the full run spends it.
              await this.applyIdleLadderTransition(agent, run.id, true);
            }
          }
        }

        let heartbeatTools: ToolDefinition[];
        if (isNoTaskRun) {
          // No-task runs: task creation/delegation, direct-report config + provisioning,
          // optional messaging/room + reflection, evaluation/identity, web fetch,
          // memory tools, and fn_heartbeat_done. Task-scoped tools are intentionally excluded.
          heartbeatTools = [];

          // fn_task_create tool
          /*
          FNXC:MissionAdmission 2026-09-20-05:15:
          Idle heartbeats may create ordinary tasks without forcing operators to maintain a Mission hierarchy. Explicit mission_lineage remains optional and is validated by the shared tool factory when supplied.
          */
          heartbeatTools.push(createTaskCreateTool(taskStore, {
            sourceType: "agent_heartbeat",
            sourceAgentId: agentId,
            sourceRunId: runContext?.runId,
          }, {
            rootDir: this.rootDir,
          }));

          /*
          FNXC:AgentTooling 2026-06-27-11:45:
          No-task permanent agents must keep artifact registry parity with task-scoped heartbeat agents; artifact registrations can remain agent-authored or explicitly include a taskId, so withholding these tools would violate the permission-policy governance model.
          */
          heartbeatTools.push(createArtifactRegisterTool(taskStore, agentId, this.messageStore));
          heartbeatTools.push(createArtifactListTool(taskStore));
          heartbeatTools.push(createArtifactViewTool(taskStore));
          /*
          FNXC:ArtifactRetraction 2026-11-11-12:23 (RUFU-433): the retract tool goes where the register tool
          already is, bound to the SAME author id, because authorship is the permission. A reviewer or
          executor that could publish merge-grade evidence but not withdraw it is the exact shape that left
          the motivating false artifact in the gallery with only "register another artifact" as a remedy.
          */
          heartbeatTools.push(createArtifactRetractTool(taskStore, agentId));

          // Agent delegation tools
          heartbeatTools.push(createListAgentsTool(this.store, taskStore));
          heartbeatTools.push(createDelegateTaskTool(this.store, taskStore, {
            rootDir: this.rootDir,
            sourceAgentId: agentId,
          }));
          heartbeatTools.push(createTaskAssignTool(this.store, taskStore));
          heartbeatTools.push(createGetAgentConfigTool(this.store, agentId));
          heartbeatTools.push(createUpdateAgentConfigTool(this.store, agentId));
          // FNXC:AgentProvisioningGate 2026-07-26-13:15: real settings + approval store so the provisioning policy actually gates idle-heartbeat lanes.
          const idleProvisioningOptions = this.buildAgentProvisioningToolOptions(taskStore);
          heartbeatTools.push(createAgentCreateTool(this.store, agentId, idleProvisioningOptions));
          heartbeatTools.push(createAgentDeleteTool(this.store, agentId, idleProvisioningOptions));

          // Messaging tools — when MessageStore is available
          if (this.messageStore) {
            heartbeatTools.push(createSendMessageTool(this.messageStore, agentId, { agentStore: this.store }));
            heartbeatTools.push(createReadMessagesTool(this.messageStore, agentId));
            // FNXC:HeartbeatMessageAck 2026-11-10-02:58 (RUFU-348): the read tool is deliberately read-only, so the
            // lane needs its own consumption writer. Without it a tick that handled a message but did not owe a
            // reply, or answered and then failed, re-advertised the same id every tick.
            heartbeatTools.push(createAckMessagesTool(this.messageStore, agentId));
          }
          if (this.chatStore) {
            heartbeatTools.push(createPostRoomMessageTool(this.chatStore, agentId));
          }

          heartbeatTools.push(...createMissionTools(taskStore, { agentId }));
          heartbeatTools.push(...createIdeationTools(taskStore));
          heartbeatTools.push(...createGoalRetrievalTools(taskStore, { runContext }));
          heartbeatTools.push(createReadEvaluationsTool(this.store, this.reflectionStore, agentId));
          heartbeatTools.push(createUpdateIdentityTool(this.store, agentId));
          if (this.reflectionService) {
            heartbeatTools.push(createReflectOnPerformanceTool(this.reflectionService, agentId));
          }

          heartbeatTools.push(...this.createSharedHeartbeatWorkTools(taskStore));
          /*
          FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
          The no-task coordination heartbeat gets the UNBOUND boost instance (boundTaskId ""): a
          coordination principal may boost any eligible card, and the shared service's principal rule
          is the only authorization path. The standing read arrives from the shared-helper push above.
          */
          heartbeatTools.push(createTaskBoostTool(taskStore, ""));
        } else {
          // Task-scoped runs: full tool set including fn_task_log and document tools
          // taskId is guaranteed to be defined here because isNoTaskRun = !taskId
          heartbeatTools = this.createHeartbeatTools(agentId, taskStore, taskId!, runContext, audit, this.messageStore);
          /*
          FNXC:HeartbeatReviewVerdict 2026-11-12-21:10 (RUFU-531):
          The reviewer lane's verdict surface, injected ONLY on a wake whose live row can take a verdict.
          The decision lives in `appendHeartbeatReviewVerdictTool`, which ASKS the seam for candidacy and
          answers nothing itself. Ownership and tip movement stay enforced inside the seam, so a wake that
          qualifies structurally can still be refused honestly.
          */
          await appendHeartbeatReviewVerdictTool({ tools: heartbeatTools, taskStore, agentId, taskId: taskId!, runContext });
        }

        if (!isNoTaskRun && taskId) {
          const handoffTaskId = taskId;
          heartbeatTools.push({
            name: "fn_task_handoff_to_workflow_executor",
            label: "Handoff to Workflow Executor",
            description: "Release this queued executor-class task from this durable heartbeat owner so normal Workflow Executor admission can claim it. It never overrides a pause, checkout, reassignment, or active work.",
            parameters: heartbeatHandoffParams,
            execute: async () => {
              /*
              FNXC:HeartbeatAgentStoreTaskStore 2026-11-19-19:38 (RUFU-626):
              The guard throws from `handoffTaskToWorkflowExecutor` are environment
              configuration defects (missing constructor mount), not card-state verdicts, so
              they are answered as a structured tool error naming the cause instead of
              escaping as an unbounded `tool_error`. Every other throw keeps its previous
              loud behavior. The refusal reasons stay distinguishable: `already_released`
              tells the model the ownership is already gone and admission owns the next
              step, so a tick never re-presses a released lever.
              */
              let result: Awaited<ReturnType<AgentStore["handoffTaskToWorkflowExecutor"]>>;
              try {
                result = await this.store.handoffTaskToWorkflowExecutor(agentId, handoffTaskId, runContext);
              } catch (handoffErr) {
                const handoffMessage = handoffErr instanceof Error ? handoffErr.message : String(handoffErr);
                if (AGENT_STORE_TASK_MOUNT_GUARD.test(handoffMessage)) {
                  heartbeatLog.warn(`fn_task_handoff_to_workflow_executor hit an environment configuration error for ${agentId}/${handoffTaskId} (not a card-state refusal): ${handoffMessage}`);
                  return {
                    content: [{ type: "text" as const, text: `Task handoff could not run: the AgentStore in this heartbeat's host process was constructed without a TaskStore mount (${handoffMessage}). This is a host composition error, not a refusal of this card's state, and retrying this tool cannot fix it; the host process must construct AgentStore with { taskStore }.` }],
                    details: { outcome: "infrastructure_unavailable", cause: handoffMessage },
                    isError: true,
                  };
                }
                throw handoffErr;
              }
              if (result.ok) {
                taskId = undefined;
                isNoTaskRun = true;
                return { content: [{ type: "text" as const, text: "Task ownership handed off to the Workflow Executor." }], details: { outcome: "handed_off" } };
              }
              const handoffText = result.reason === "already_released"
                ? "Task handoff was not applied: this card is already released from the heartbeat lane and no agent owns it (already_released). Normal Workflow Executor admission decides its next step; calling this tool again cannot change that."
                : result.reason === "assigned_to_other"
                  ? "Task handoff was not applied: another owner now holds this card (assigned_to_other). It is theirs to release, not this lane's."
                  : `Task handoff was not applied: ${result.reason}.`;
              return { content: [{ type: "text" as const, text: handoffText }], details: { outcome: "not_applied", reason: result.reason } };
            },
          });
        }

        heartbeatTools.push(createWebFetchTool());

        let memorySettings: Settings | undefined;
        try {
          memorySettings = await getHeartbeatMemorySettings(taskStore);
          /*
          FNXC:AgentMemoryIdentity 2026-12-18-12:12 (RUFU-1178):
          The heartbeat lane already reads and writes through the SAME waking agent, so its declared
          identity is produced the same way every other lane produces it: resolveSessionMemoryIdentity
          over that agent as principal. The prompt bytes are unchanged - this only names the write
          target the append seam validates against.
          */
          const heartbeatMemoryIdentity = await resolveSessionMemoryIdentity({
            rootDir,
            agentStore: this.store as never,
            settings: memorySettings,
            principalAgent: agent,
            provenance: "heartbeat-lane",
          });
          heartbeatTools.push(...createMemoryTools(rootDir, memorySettings, {
            agentMemory: {
              agentId: agent.id,
              agentName: agent.name,
              memory: agent.memory,
              declaredPromptAgentId: heartbeatMemoryIdentity.agentId,
              declaredPromptProvenance: "heartbeat-lane",
            },
            // FNXC:MemoryFocusEngine 2026-08-13-15:57 (RUFU-068): agent heartbeat
            // lanes are agent-scoped, not conversation-scoped; no /focus topic →
            // whole-project scope. The optional focus seam stays wired so a heartbeat
            // bound to a topic-scoped conversation can scope recall within the project.
            focus: undefined,
            /*
            FNXC:StashReadAuth 2026-11-12-20:26 (RUFU-994):
            Heartbeat recall needs the credential too. This lane already RESOLVED for its write path, so
            without the reader here it was the split-brain case: capture succeeded with 201 while recall
            401'd and reported nothing to find.
            */
            secretsReader: taskStore,
          }));
        } catch (memorySettingsError) {
          const message = memorySettingsError instanceof Error ? memorySettingsError.message : String(memorySettingsError);
          heartbeatLog.warn(`Failed to configure heartbeat memory tools for ${agentId}: ${message}`);
        }
        // Build skill selection context for heartbeat session (uses waking agent's skills, no role fallback)
        const skillContext = buildSessionSkillContextSync(agent, "heartbeat", rootDir, this.pluginRunner);

        const resolvedMemoryMode = resolveAgentMemoryInclusionMode({
          agent,
          globalSettings: memorySettings,
        });
        const priorMemoryMode = agent.runtimeConfig?.lastAgentMemoryInclusionMode;
        const plannerHeartbeatPatrolEnabled = isNoTaskRun
          ? await resolveNoTaskHeartbeatPatrolEnabled(taskStore, heartbeatModelSettings)
          : true;
        /*
        FNXC:OperatorLanguage 2026-09-15-07:18:
        Heartbeat lanes generate operator-facing prose (mailbox messages via fn_send_message,
        reports, task logs) with no operator message in the turn to mirror — that is why English
        maily arrived even while the operator chats in Slovak. The global operatorLanguage
        directive rides the same store settings this lane already loads (heartbeatModelSettings,
        which also carries globalPause), so an operator change takes effect on the next heartbeat
        tick without a restart. Unset/"auto" appends nothing — the prompt stays byte-identical.
        */
        const heartbeatLanguageDirective = buildOperatorLanguageDirective(heartbeatModelSettings);
        const baseHeartbeatSystemPrompt = [
          adjustHeartbeatMemoryPrimer(
            isNoTaskRun
              ? renderHeartbeatNoTaskSystemPrompt({ plannerHeartbeatPatrolEnabled })
              : HEARTBEAT_SYSTEM_PROMPT,
            resolvedMemoryMode.mode,
          ),
          heartbeatLanguageDirective,
        ].filter(Boolean).join("\n\n");
        let resolvedInstructionsText = "";
        let resolvedInstructionsForIdentity: SnapshotFieldState = { status: "unset" };
        let workspaceMemoryForIdentity: SnapshotFieldState = { status: "unset" };
        /*
        FNXC:IdentitySnapshotPerObject 2026-12-13-23:55 (RUFU-1218):
        The per-object clamp inventory comes from the SAME resolveAgentInstructionPartsWithRatings
        call whose output is rendered — no second resolution, no second clamp, no size re-derived from
        the joined string. It stays undefined when resolution throws, so the snapshot renders its
        `load-error` state instead of a measurement it does not have.
        */
        let identityClampInventory: AgentInstructionClampInventory | undefined;
        /*
        FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
        The heartbeat head previously received one string that mixed the agent's instruction file
        (config-time) with its memory bodies and the rating-summary block (both runtime-mutable), so
        every heartbeat tick diverged the serialized system prompt and missed the provider prefix cache.
        The parts API splits the same bytes: only `configTime` stays in the system prompt and the memory
        / feedback halves ride the request tail with this run's prompt.
        */
        let heartbeatVolatile: RequestVolatileInput = {};
        let heartbeatConfigInstructions = "";
        try {
          const resolvedParts = await resolveAgentInstructionPartsWithRatings(agent, rootDir, this.store, resolvedMemoryMode.mode);
          heartbeatConfigInstructions = resolvedParts.configTime;
          identityClampInventory = resolvedParts.clampInventory;
          resolvedInstructionsText = [resolvedParts.configTime, resolvedParts.memorySection, resolvedParts.performanceFeedback]
            .filter((part) => part?.trim())
            .join("\n\n");
          heartbeatVolatile = {
            memorySection: resolvedParts.memorySection,
            performanceFeedback: resolvedParts.performanceFeedback,
          };
          const trimmed = resolvedInstructionsText.trim();
          resolvedInstructionsForIdentity = trimmed
            ? { status: "loaded", value: trimmed }
            : { status: "empty" };
        } catch (instructionError) {
          const message = instructionError instanceof Error ? instructionError.message : String(instructionError);
          heartbeatLog.warn(`Failed to resolve agent instructions for heartbeat ${agentId}: ${message}`);
          resolvedInstructionsForIdentity = { status: "load-error" };
        }

        try {
          const workspaceMemory = await readAgentMemoryWorkspaceLongTerm(rootDir, agent.id);
          const trimmed = workspaceMemory.trim();
          workspaceMemoryForIdentity = trimmed
            ? { status: "loaded", value: trimmed }
            : { status: "empty" };
        } catch (memoryReadErr) {
          const message = memoryReadErr instanceof Error ? memoryReadErr.message : String(memoryReadErr);
          heartbeatLog.warn(`Failed to resolve workspace memory for heartbeat ${agentId}: ${message}`);
          workspaceMemoryForIdentity = { status: "load-error" };
        }

        let memoryInstructions = "";
        if (resolvedMemoryMode.mode !== "off" && memorySettings?.memoryEnabled !== false) {
          try {
            memoryInstructions = resolvedMemoryMode.mode === "index"
              ? `## Project Memory (Index Only)\n\n${buildMemoryPreSteeringNudge("index")}`
              : buildExecutionMemoryInstructions(rootDir, memorySettings, undefined, resolvedMemoryMode.mode);
          } catch (memoryInstructionErr) {
            const message = memoryInstructionErr instanceof Error ? memoryInstructionErr.message : String(memoryInstructionErr);
            heartbeatLog.warn(`Failed to resolve project memory instructions for heartbeat ${agentId}: ${message}`);
          }
        }

        let selfImprovePrompt = "";
        let shouldRecordSelfImprove = false;
        if (this.selfImproveService) {
          try {
            const shouldSelfImprove = await this.selfImproveService.shouldRunSelfImprove(agentId);
            if (shouldSelfImprove) {
              selfImprovePrompt = await this.selfImproveService.getSelfImprovePrompt(agentId);
              shouldRecordSelfImprove = true;
            }
          } catch (selfImproveErr) {
            heartbeatLog.warn(`Failed to resolve self-improvement prompt for ${agentId}: ${selfImproveErr instanceof Error ? selfImproveErr.message : String(selfImproveErr)}`);
          }
        }

        // Build structured layers for cross-session prompt caching.
        const heartbeatPluginContributions = await buildPluginPromptSection(
          "heartbeat",
          this.pluginRunner,
        );
        if (heartbeatPluginContributions) {
          heartbeatLog.log(`applied plugin prompt contributions for heartbeat surface`);
        }

        const heartbeatGoalResolution = await resolveAndEmitGoalContext({
          lane: "heartbeat",
          store: taskStore,
          audit,
          taskId,
          runContext: engineRunContext,
        });
        const heartbeatGoalContext = heartbeatGoalResolution.goalContext;

        /*
        FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
        Goal context is resolved from live goal rows and the self-improvement prompt embeds the
        "last self-improvement was at …" clock reading, so neither may enter the serialized system
        prompt any more. They join the run's request tail together with the memory and rating blocks
        split out above; the system prompt keeps only role text, memory *instructions*, config-time
        agent instructions and plugin contributions.
        */
        const heartbeatLayers = buildPromptLayers({
          basePrompt: baseHeartbeatSystemPrompt,
          agentInstructions: heartbeatConfigInstructions,
          memoryInstructions,
          pluginContributions: heartbeatPluginContributions,
        });

        const systemPromptFinal = collapsePromptLayers(heartbeatLayers);
        const heartbeatVolatileContext = buildRequestVolatileContext({
          ...heartbeatVolatile,
          goalContext: heartbeatGoalContext,
          selfImprovePrompt,
        });

        if (priorMemoryMode !== resolvedMemoryMode.mode) {
          const from = priorMemoryMode ? priorMemoryMode : "(initial)";
          try {
            await this.store.appendRunLog(agentId, run.id, {
              timestamp: new Date().toISOString(),
              taskId: taskId ?? "heartbeat",
              type: "text",
              text: `Agent memory inclusion mode: ${from} → ${resolvedMemoryMode.mode} (source: ${resolvedMemoryMode.source})`,
            });
          } catch (modeLogError) {
            heartbeatLog.warn(`Failed to append memory-mode transition run log for ${agentId}: ${modeLogError instanceof Error ? modeLogError.message : String(modeLogError)}`);
          }
          try {
            await this.store.updateAgent(agentId, {
              runtimeConfig: {
                ...(agent.runtimeConfig ?? {}),
                lastAgentMemoryInclusionMode: resolvedMemoryMode.mode,
              },
            }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
          } catch (modePersistError) {
            heartbeatLog.warn(`Failed to persist memory-mode transition for ${agentId}: ${modePersistError instanceof Error ? modePersistError.message : String(modePersistError)}`);
          }
        }

        // fn_heartbeat_done must be the last tool in the array (stable terminal signal)
        heartbeatTools.push(heartbeatDoneTool);

        // Always-on AgentLogger: no-task runs use the callback sink wired to run-scoped JSONL;
        // task-scoped runs write to both the task store AND the run-scoped JSONL.
        if (isNoTaskRun) {
          agentLogger = new AgentLogger({
            appendLog: (entry) => this.store.appendRunLog(agentId, run.id, entry),
            agent: agent.role as AgentRole,
            /*
            FNXC:AgentLogLaneAttribution 2026-12-05-17:22 (RUFU-215):
            `heartbeat` is declared HERE, at the call site, and never inferred. The line above passes
            `agent.role as AgentRole`, so an executor-role durable agent's idle poll would otherwise arrive at
            the bound card's log labelled `executor` — and every liveness, silence, and cursor reader would
            credit a heartbeat tick as that lane's work while the card's own session sat dead. The run-log-only
            sink is off-board (no task row to fool) but is labelled identically so one tick never produces two
            different truths about itself.
            */
            lane: "heartbeat",
            persistAgentToolOutput: memorySettings?.persistAgentToolOutput,
            persistAgentThinkingLog: resolvePersistAgentThinkingLog(memorySettings, { ephemeral: isAgentEphemeral }),
          });
          attachAgentUsageTelemetry(agentLogger, { store: taskStore, agentId, taskId: null, nodeId: null, lane: "heartbeat" });
        } else if (taskId) {
          agentLogger = new AgentLogger({
            store: taskStore,
            taskId,
            agent: agent.role as AgentRole,
            // Task-bound heartbeat: the row's `taskId` is correct-as-input, its LANE is `heartbeat`. See the
            // no-task sink above for why the label is declared here rather than derived from `agent.role`.
            lane: "heartbeat",
            appendLog: (entry) => this.store.appendRunLog(agentId, run.id, entry),
            persistAgentToolOutput: memorySettings?.persistAgentToolOutput,
            persistAgentThinkingLog: resolvePersistAgentThinkingLog(memorySettings, { ephemeral: isAgentEphemeral }),
          });
          attachAgentUsageTelemetry(agentLogger, { store: taskStore, agentId, taskId, nodeId: taskDetail?.effectiveNodeId ?? taskDetail?.nodeId ?? null, lane: "heartbeat" });
        }

        const isModelUnavailableError = (errorMessage: string): boolean => {
          const normalized = errorMessage.toLowerCase();
          return normalized.includes("no api key for provider")
            || normalized.includes("configured primary model")
            || normalized.includes("was not found in the pi model registry");
        };

        const extractUnavailableProvider = (errorMessage: string): string | undefined => {
          const providerMatch = /no api key for provider:\s*([^\s)]+)/i.exec(errorMessage);
          if (providerMatch?.[1]) return providerMatch[1];
          const modelMatch = /configured primary model\s+([^/\s]+)\//i.exec(errorMessage);
          if (modelMatch?.[1]) return modelMatch[1];
          return undefined;
        };

        const completeAsModelUnavailable = async (errorMessage: string): Promise<void> => {
          const provider = extractUnavailableProvider(errorMessage);
          const detail = provider
            ? `${errorMessage}. Configure credentials for provider "${provider}" in settings, then resume the agent.`
            : `${errorMessage}. Configure valid provider credentials in settings, then resume the agent.`;

          if (source === "timer") {
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: {
                reason: "heartbeat_model_unavailable",
                source,
                detail,
              },
              stderrExcerpt: detail,
              stdoutExcerpt: stdoutExcerpt || undefined,
            });
            return;
          }

          await this.completeRun(agentId, run.id, {
            status: "completed",
            resultJson: {
              reason: "heartbeat_model_unavailable",
              source,
              detail,
              actionRequired: true,
            },
            stderrExcerpt: detail,
            stdoutExcerpt: stdoutExcerpt || undefined,
            skipStateTransition: true,
          });

          await this.store.updateAgentState(agentId, "paused");
          await this.store.updateAgent(agentId, {
            pauseReason: HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
            lastError: detail,
          });
        };

        if (!heartbeatModelSettings) {
          try {
            heartbeatModelSettings = await taskStore.getSettings();
          } catch (settingsErr) {
            heartbeatLog.warn(`Failed to read heartbeat model settings for ${agentId}: ${settingsErr instanceof Error ? settingsErr.message : String(settingsErr)}`);
          }
        }

        let sessionCwd = rootDir;
        let overlapResumeDelivery: OverlapResumeContextDelivery | undefined;
        /*
        FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
        Set when the acquisition seam proved this wake's goal went stale while it waited on the task
        disposal barrier. Declared here (outside the `if`) so the drop check below can settle the run
        AFTER the acquisition try/catch: keeping it out of the `catch (worktreeErr)` arm is what stops
        a superseded wake from being miscounted as a broken checkout (strike, rebound move).
        */
        let wakeSuperseded: { reason: string; taskId: string } | undefined;
        if (!isNoTaskRun && taskDetail) {
          /*
          FNXC:OverlapScheduling 2026-09-09-05:31 (RUFU-200):
          A planning-lane card that cannot dispatch this patrol must not be handed a checkout: the
          retained worktree is what re-creates the dormant file-scope lease that blocks its
          overlapping peers. The phantom holder RUFU-198 was re-armed by exactly this call on every
          heartbeat while it sat `todo` behind a paused dependency. Two admission blocks reach this
          skip: unmet scheduling dependencies, and (CEO ruling 2026-09-08T19:30Z) the card's own
          `overlapBlockedBy` signal — the deps=[] variant where this card IS the lease blocking a
          peer. Skip either way and run the patrol from the project root; the log names which one so
          an overlap-only hold is never misread as a dependency wait.
          */
          const blockedPlanningReasons = await heartbeatPlanningLaneAcquisitionSkip(taskStore, taskDetail);
          if (blockedPlanningReasons) {
            const skipReason = taskDetail.dependencies.length === 0
              ? `blocked by its own file-scope lease on ${taskDetail.overlapBlockedBy}`
              : `with unmet dependencies [${blockedPlanningReasons.join(", ")}]`;
            heartbeatLog.debug(`Skipping heartbeat worktree acquisition for ${agentId} on ${taskDetail.id}: ${taskDetail.column} ${skipReason} (RUFU-200 phantom re-arm guard)`);
          } else try {
            /*
            FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
            Every task-bound heartbeat checkout waits for the card's live teardowns BEFORE acquiring,
            so a handoff cannot hand a worktree to a new owner while the previous owner's session is
            still writing to it. The barrier is published by `trackTaskDisposal` and never times out,
            so "wake after stopped" is enforced here rather than by ordering luck. Afterwards an
            `assignment`-provenance wake re-reads the card, because its goal was resolved BEFORE the
            wait and a transfer landing during it makes that goal stale.

            The observation runs through a fail-soft helper rather than inline: an exception raised by
            the observation itself must not reach the `catch (worktreeErr)` arm below, which would
            charge a stale-wake check against the three-strike broken-checkout budget and rebound a
            healthy card.
            */
            wakeSuperseded = await this.observeDisposalBarrierForWake(taskStore, agentId, taskDetail.id, source);
            if (!wakeSuperseded) {
              /*
              FNXC:Worktree 2026-10-29-11:28 (RUFU-805, routing decision from 2026-10-27-14:55 SANE-613):
              A workspace project's root is not a Git repository — the repositories are sibling members
              listed in `.fusion/workspace.json` — so the single-repo primitive below builds the
              aggregate `.fusion/worktrees/<task>` path with no repository leg under it. The session
              then dies on its first Git call with `fatal: not a git repository (or any parent up to
              mount point /)` and the card parks on the three-strike acquisition cap, which is how
              every workspace card in the saneca project came to stand still (SANE-485/486/586/593/
              595/601, and a fresh SANE-613 in 57 seconds with no leg in any repo). The executor and
              the graph custom-node seam already take the per-repository branch and root the session
              in the task directory that holds those legs (executor/run-implementation.ts), so this is
              the last full-task wake path that was missing it.
              Fail-soft: `loadWorkspaceConfig` returns null for a missing or malformed config, and an
              empty `repos` list is treated the same way — mirroring the executor's `hasWorkspaceRepos`
              guard — so single-repository projects keep the arm below byte-for-byte and never reach
              the "has no configured repositories" throw.
              Named limitations, deliberate and not accidental:
              1. `acquireWorkspaceTaskWorktrees` returns only `{ task, taskWorktreeDir }`, so the
                 workspace arm cannot forward `overlapResumeDelivery`. Do not "fix" this by inventing a
                 second return value without giving the workspace seam an overlap-resume owner.
              2. `addActiveWorktree` and an explicit `registry` are not passed: the heartbeat runtime
                 has no counterpart yet, so a heartbeat-held leg is not advertised to the executor's
                 holder-liveness bookkeeping (it still falls back to the process-wide registry).
              */
              const workspaceConfig = await loadWorkspaceConfig(rootDir);
              if (workspaceConfig && workspaceConfig.repos.length > 0) {
                const workspaceAcquisition = await acquireWorkspaceTaskWorktrees({
                  workspaceConfig,
                  workspaceRootDir: rootDir,
                  task: taskDetail,
                  store: taskStore,
                  settings: heartbeatModelSettings ?? {},
                  logger: heartbeatLog,
                  audit,
                  runContext,
                  secretsStore: this.secretsStore,
                  refreshStaleBase: true,
                  // Heartbeat wakes never install dependencies, on either arm (RUFU-805 Step 1).
                  runInitCommand: false,
                });
                sessionCwd = workspaceAcquisition.taskWorktreeDir;
              } else {
                const acquisition = await acquireTaskWorktree({
                  task: taskDetail,
                  rootDir,
                  store: taskStore,
                  settings: heartbeatModelSettings ?? {},
                  logger: heartbeatLog,
                  audit,
                  runContext,
                  runInitCommand: false,
                  secretsStore: this.secretsStore,
                  refreshStaleBase: true,
                });
                sessionCwd = acquisition.worktreePath;
                overlapResumeDelivery = acquisition.overlapResumeDelivery;
              }
            }
          } catch (worktreeErr) {
            const detail = worktreeErr instanceof Error ? worktreeErr.message : String(worktreeErr);
            const refreshKind = worktreeErr instanceof WorktreeBaseRefreshError
              ? worktreeErr.refresh.kind
              : undefined;
            heartbeatLog.warn(`Heartbeat worktree acquisition failed for ${agentId}: ${detail}`);

            /*
             * FNXC:WorktreeBaseRefresh 2026-08-01-16:33:
             * Refresh refusals are deliberately recoverable pre-session parks, distinct from a
             * broken acquisition. Their typed outcome remains in task/run records and is retried
             * only on a later heartbeat after git state can change; never consume the generic
             * three-strike acquisition budget or replace the reason with terminal failure.
             */
            if (refreshKind) {
              if (!(await isTaskInTerminalLane(taskStore, taskDetail))) {
                await taskStore.logEntry(
                  taskDetail.id,
                  `Worktree base refresh blocked heartbeat execution (${refreshKind})`,
                  detail,
                );
                /*
                FNXC:LifecycleContainment 2026-12-19-22:45 (RUFU-1131):
                The heartbeat acquisition rebound goes through the one sanctioned rebound seam
                (`moveTaskToReboundLane`), which resolves the same KTD-10 target as the deleted
                `resolveHeartbeatReboundColumn` helper. A card in a governed lane (WIP, review,
                merge-class) is RETAINED in place with a bounded History line — the move authority
                refuses an undeclared automatic WIP -> ready-lane step, and this recovery path must
                not throw it (the RUFU-625 class). A card already in the ready lane declines the
                redundant move, which would re-run reset-on-entry effects; only an ungoverned
                source keeps today's move, declared `moveSource: "engine"` by the seam.
                */
                await moveTaskToReboundLane(taskStore, taskDetail.id, { preserveProgress: true });
              }
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.worktreeBaseRefreshBlocked, refreshKind, detail },
                stderrExcerpt: detail,
                skipStateTransition: true,
              });
              return (await this.store.getRunDetail(agentId, run.id))!;
            }

            /*
             * FNXC:TaskBaseResolution 2026-09-16-02:57 (RUFU-245):
             * Proven divergence between local `main` and its remote-tracking counterpart is an operator
             * decision (push vs. pull), so no later heartbeat can repair it. Park `failed` with the
             * refusal sentence itself — the `TASK_BASE_DIVERGED:` prefix and remedy already live in
             * `detail`, which is the single operator-visible reason (the gate in acquisition already
             * wrote the task-log entry and the single `refused-diverged` audit row).
             *
             * Deliberately ahead of the generic three-strike budget below and OUTSIDE it: incrementing
             * `recoveryRetryCount` and calling `onTaskAcquisitionExhausted` would file a deterministic
             * base-policy refusal as an ordinary broken-checkout flake, and the requeue-to-rebound
             * re-dispatch it enables is the RUFU-231 wedge. The cap-exhausted `preserveStatus` move
             * IS reused, because without it moveTask's reopen semantics wipe the `failed` status just
             * written (see the FN-7721 note below).
             */
            if (isTaskBranchBaseDivergedError(worktreeErr)) {
              if (!(await isTaskInTerminalLane(taskStore, taskDetail))) {
                await taskStore.updateTask(taskDetail.id, {
                  status: "failed",
                  error: detail,
                });
                /*
                FNXC:LifecycleContainment 2026-12-19-22:45 (RUFU-1131): sanctioned rebound seam.
                A governed card is retained in place — the `failed` park stands and no move re-runs
                reopen semantics; an ungoverned source keeps the declared engine move with
                `preserveStatus` so the reopen wipe cannot clear the park (FN-7721).
                */
                await moveTaskToReboundLane(taskStore, taskDetail.id, { preserveProgress: true, preserveStatus: true });
              }
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.taskBaseDiverged, detail },
                stderrExcerpt: detail,
                skipStateTransition: true,
              });
              return (await this.store.getRunDetail(agentId, run.id))!;
            }

            /*
             * FNXC:OverlapAcquisitionPark 2026-11-04-01:40 (RUFU-373):
             * A file-scope episode whose predecessor has not LANDED yet is a deterministic WAIT, not a broken
             * checkout. SANE-436 and ROZV-197 prove what happened while this arm was missing: the refusal fell
             * into the three-strike budget below, so 7 856 / 7 855 todo<->in-progress bounces were produced by
             * charging a wait against a budget meant for a defect; the cap's composed wrapper
             * (`Worktree acquisition failed after N heartbeat attempts for branch "…": …`) is a sentence
             * `isRecoverableOverlapWaitFailure` could not match, so no sweep could resume it; and the
             * registration acquisition had already persisted survived the failure, leaving a dormant file-scope
             * lease that `reconcile-dependency-blocking-lease` (RUFU-200) rebounds the HOLDER for — the waiter
             * blocking the very predecessor it waits on.
             *
             * So: no strike is touched (neither incremented nor cleared — the budget must stay reserved for its
             * real purpose), `onTaskAcquisitionExhausted` is not called (it files a deterministic wait as a
             * broken-checkout flake in CentralCore stats), the operator-visible reason is the BARE recoverable
             * sentence, the leaked registration is released through the proof-gated defensive path, and exactly
             * one bounded audit row names the missing artifact and its owner. The cap-exhausted
             * `preserveStatus` move is reused for the same FN-7721 reason as the arm above.
             */
            if (worktreeErr instanceof OverlapResumeSynchronizationError) {
              const liveTask = await taskStore.getTask(taskDetail.id).catch(() => null) ?? taskDetail;
              const park = await recordOverlapAcquisitionPark({ store: taskStore, rootDir, task: liveTask, agentId, error: worktreeErr });
              /*
               * FNXC:OverlapAcquisitionPark 2026-11-14-11:52 (RUFU-896):
               * The refusal is now recorded as a HOLD (`status: "queued"` + `overlapBlockedBy` naming the
               * predecessor) instead of `status: "failed"` + the refusal sentence. Writing prose into `error`
               * was the loop's engine: `failed` makes the card re-admissible, the next heartbeat re-acquires a
               * worktree, the gate refuses again, and nothing bounded the cycle because no counter was involved
               * (RUFU-476: 17 cycles in 3 h, worktree rebuilt after a daemon restart). The hold also activates
               * the planning-lane acquisition skip, so later heartbeats never touch a checkout for this card.
               * The terminal write survives ONLY as the fallback for a store that cannot durably hold the card —
               * a card we cannot hold must not look runnable either.
               */
              let holdWrite: OverlapHoldWrite = "fallback-terminal";
              if (!(await isTaskInTerminalLane(taskStore, taskDetail))) {
                holdWrite = await holdRefusedAcquisition({
                  store: taskStore,
                  task: liveTask,
                  blockers: worktreeErr.artifacts.blockerTaskIds,
                  episodeIds: worktreeErr.artifacts.episodeIds,
                  reason: "typed-refusal",
                });
                if (holdWrite === "fallback-terminal") {
                  await taskStore.updateTask(taskDetail.id, {
                    status: "failed",
                    error: detail,
                  });
                  /*
                  FNXC:LifecycleContainment 2026-12-19-22:45 (RUFU-1131): sanctioned rebound seam —
                  a governed card is retained in place with its `failed` park; an ungoverned source
                  keeps the declared engine move with `preserveStatus` (FN-7721 reopen wipe).
                  */
                  await moveTaskToReboundLane(taskStore, taskDetail.id, { preserveProgress: true, preserveStatus: true });
                }
              }
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: {
                  reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.overlapAcquisitionParked,
                  detail,
                  missingEvidence: worktreeErr.artifacts.missingEvidence,
                  blockerTaskIds: worktreeErr.artifacts.blockerTaskIds,
                  registrationRelease: park.registrationRelease,
                  /*
                   * FNXC:OverlapReleaseRefusalCode 2026-11-15-02:30 (RUFU-1044 item A):
                   * The lane's own run result must carry the cause the daemon log carries, because the
                   * lane cannot read that log (the `fusion-global-dir` boundary). Absent unless the
                   * release was attempted AND failed, mirroring the audit-row contract exactly.
                   */
                  ...(park.registrationReleaseCode ? { registrationReleaseCode: park.registrationReleaseCode } : {}),
                  strikeBudgetConsumed: 0,
                  holdWrite,
                },
                stderrExcerpt: detail,
                skipStateTransition: true,
              });
              return (await this.store.getRunDetail(agentId, run.id))!;
            }

            /*
             * FNXC:WorktreeAcquisition 2026-07-09-00:00:
             * Bound consecutive cross-heartbeat acquisition failures for this task
             * (see MAX_HEARTBEAT_WORKTREE_ACQUISITION_RETRIES doc comment). On cap
             * exhaustion, terminally fail the task (matching the executor's
             * `status: "failed"` convention) instead of requeuing to "todo" again,
             * and surface the exhaustion via onTaskAcquisitionExhausted so the
             * owning runtime can record the failure in CentralCore stats (FN-7721).
             */
            const priorAttempts = taskDetail.recoveryRetryCount ?? 0;
            const attemptsSoFar = priorAttempts + 1;
            const retryCapExhausted = attemptsSoFar >= MAX_HEARTBEAT_WORKTREE_ACQUISITION_RETRIES;
            /*
             * FNXC:OverlapAcquisitionPark 2026-11-14-11:52 (RUFU-896):
             * The cap arm must ask the same question the typed arm asks, BEFORE composing its wrapper. RUFU-342
             * carried the second shape of this terminalization: a bare Error whose sentence is the overlap wait,
             * which the cap then wrapped in `Worktree acquisition failed after 3 heartbeat attempts for branch
             * "…": …`. Once wrapped, `isRecoverableOverlapWaitFailure` can only see it after the fact, so the
             * card was failed for waiting and no sweep could resume it. Testing the INNER sentence here keeps a
             * deterministic wait out of the broken-checkout cap entirely: same hold, no strike consumed, and
             * `onTaskAcquisitionExhausted` stays silent because CentralCore stats must not count a wait as a
             * broken checkout (the FN-7721 channel is for defects).
             */
            const overlapWaitBeforeCap = isRecoverableOverlapWaitFailure(detail);
            let capHoldWrite: OverlapHoldWrite = "fallback-terminal";

            if (!(await isTaskInTerminalLane(taskStore, taskDetail))) {
              if (overlapWaitBeforeCap) {
                // A bare sentence carries no predecessor id, so ask the episode table. Without attribution the
                // hold would name nobody, the planning-lane skip would not fire, and this arm would keep
                // re-acquiring — a hold that does not stop the loop is not a hold.
                const capBlockers = await attributeOverlapBlockers(taskStore, taskDetail.id);
                capHoldWrite = await holdRefusedAcquisition({
                  store: taskStore,
                  task: taskDetail,
                  blockers: capBlockers,
                  reason: "cap-composed",
                });
                if (capHoldWrite === "held") {
                  await this.completeRun(agentId, run.id, {
                    status: "completed",
                    resultJson: {
                      reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.overlapAcquisitionParked,
                      detail,
                      holdWrite: capHoldWrite,
                      holdSource: "cap-composed",
                      // The wait must not spend the broken-checkout budget it was never charged against.
                      strikeBudgetConsumed: 0,
                    },
                    stderrExcerpt: detail,
                    skipStateTransition: true,
                  });
                  return (await this.store.getRunDetail(agentId, run.id))!;
                }
              }
            }

            if (!(await isTaskInTerminalLane(taskStore, taskDetail))) {
              if (retryCapExhausted) {
                const exhaustionMessage = `Worktree acquisition failed after ${MAX_HEARTBEAT_WORKTREE_ACQUISITION_RETRIES} heartbeat attempts for branch "${taskDetail.branch ?? `fusion/${taskDetail.id.toLowerCase()}`}": ${detail}`;
                await taskStore.updateTask(taskDetail.id, {
                  status: "failed",
                  error: exhaustionMessage,
                  recoveryRetryCount: null,
                });
                await taskStore.logEntry(taskDetail.id, `Worktree acquisition retry cap reached (${MAX_HEARTBEAT_WORKTREE_ACQUISITION_RETRIES} attempts); task marked failed`, exhaustionMessage);
                /*
                 * FNXC:WorktreeAcquisition 2026-07-09-00:00:
                 * `moveTask(..., "todo", ...)` reopen-to-todo semantics clear
                 * task.status/task.error back to undefined unless `preserveStatus`
                 * is passed (see store.ts isReopenToTodoOrTriage clause and
                 * move-task-preserve-status.test.ts) — without this flag the
                 * `status: "failed"` just written above would be silently wiped,
                 * leaving the task looking like a normal todo task that gets
                 * reassigned and retried from scratch, defeating the terminal-
                 * failure intent of this fix (FN-7721).
                 */
                /*
                FNXC:LifecycleContainment 2026-12-19-22:45 (RUFU-1131): sanctioned rebound seam —
                a governed card is retained in place with its `failed` park (no move, so no reopen
                wipe); an ungoverned source keeps the declared engine move with `preserveStatus`.
                */
                await moveTaskToReboundLane(taskStore, taskDetail.id, { preserveProgress: true, preserveStatus: true });
                this.onTaskAcquisitionExhausted?.(taskDetail.id, exhaustionMessage);
              } else {
                await taskStore.updateTask(taskDetail.id, { recoveryRetryCount: attemptsSoFar });
                /*
                FNXC:LifecycleContainment 2026-12-19-22:45 (RUFU-1131): sanctioned rebound seam —
                a governed (WIP) card is retained in place with a bounded History line instead of
                being bounced to the ready lane; the strike budget keeps counting on the card's own
                row until the cap arm parks it. An ungoverned source keeps the declared engine move.
                */
                await moveTaskToReboundLane(taskStore, taskDetail.id, { preserveProgress: true });
              }
            }
            await this.completeRun(agentId, run.id, {
              status: "completed",
              resultJson: { reason: HEARTBEAT_PRE_SESSION_DECLINE_REASONS.worktreeAcquisitionFailed, detail, attempt: attemptsSoFar, retryCapExhausted, overlapWait: overlapWaitBeforeCap },
              stderrExcerpt: detail,
              skipStateTransition: true,
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
        }

        /*
        FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
        Graceful drop of a superseded wake, mirroring the budget-exhausted park above: settle the run
        as completed with the reason, then return. No `moveTask`, no `status: "failed"`, no strike —
        the new owner is doing the work this wake would have done, so the only honest outcome is a
        recorded no-op. Placed after the acquisition try/catch (see `wakeSuperseded`) so a store
        failure inside `completeRun` propagates as an ordinary run error instead of landing in the
        worktree-rebound arm.
        */
        if (wakeSuperseded) {
          heartbeatLog.log(`Stale ${source} wake dropped for ${agentId} on ${wakeSuperseded.taskId} (${wakeSuperseded.reason}) — goal revalidated after the disposal barrier`);
          await this.completeRun(agentId, run.id, {
            status: "completed",
            resultJson: {
              reason: "wake_superseded",
              detail: wakeSuperseded.reason,
              taskId: wakeSuperseded.taskId,
              source,
            },
            skipStateTransition: true,
          });
          return (await this.store.getRunDetail(agentId, run.id))!;
        }

        /*
        FNXC:ArtifactRegistry 2026-07-11-09:55:
        Task-scoped heartbeat tools are built before the worktree is acquired, so the initial
        fn_artifact_register binding has no baseDir and would reject relative artifact paths.
        Once the acquired worktree cwd is known, rebind the tool with `baseDir: sessionCwd` so
        relative `path` payloads resolve inside the heartbeat worktree (never process.cwd())
        and absolute paths are contained to that worktree or the OS temp directory.
        */
        if (!isNoTaskRun) {
          const registerToolIndex = heartbeatTools.findIndex((tool) => tool.name === "fn_artifact_register");
          if (registerToolIndex >= 0) {
            heartbeatTools[registerToolIndex] = createArtifactRegisterTool(taskStore, agentId, this.messageStore, { baseDir: sessionCwd, defaultTaskId: taskId! });
          }
        }

        const heartbeatBaseSettings = heartbeatModelSettings ?? ({} as Settings);
        /*
        FNXC:ModelResolution 2026-09-14-19:07:
        Idle heartbeats consume project role lanes directly from project settings. Only a heartbeat
        attached to a task overlays that task's selected workflow tier.
        */
        heartbeatModelSettings = taskDetail
          ? await mergeEffectiveSettings(taskStore, taskDetail, heartbeatBaseSettings)
          : heartbeatBaseSettings;
        /*
        FNXC:AgentModelInheritance 2026-08-09-22:38:
        A model-less durable workflow role agent inherits its own role lane rather than always
        taking the execution lane; complete runtime models remain authoritative in the helper.
        */
        const heartbeatSessionModels = resolveHeartbeatSessionModels(heartbeatModelSettings, agent.runtimeConfig, agent);
        const effectiveHeartbeatThinkingLevel = resolvePermanentAgentEffectiveThinkingLevel(agent, heartbeatModelSettings);
        // FNXC:CommandCenterActivity 2026-08-09-11:12: Heartbeat model selection happens after
        // logger construction, so refresh telemetry before the session boundary and tool callbacks.
        attachAgentUsageTelemetry(agentLogger, {
          store: taskStore,
          agentId,
          taskId: taskId ?? null,
          nodeId: taskDetail?.effectiveNodeId ?? taskDetail?.nodeId ?? null,
          model: heartbeatSessionModels.defaultModelId ?? null,
          provider: heartbeatSessionModels.defaultProvider ?? null,
          lane: "heartbeat",
          ephemeral: isAgentEphemeral,
          runId: run.id,
        });
        /*
         * FNXC:McpConfig 2026-06-26-00:00:
         * Heartbeat runs are coding-capable agent-work sessions, so configured MCP servers must be resolved with the waking agent identity and forwarded like executor/chat lanes. Log only server counts and resolution error counts; resolved env/header contents may contain materialized secrets.
         */
        const heartbeatMcp = await resolveHeartbeatMcpForAgent(taskStore, agentId);
        if (heartbeatMcp.errors.length > 0) {
          heartbeatLog.warn(`Heartbeat MCP resolution for ${agentId} produced ${heartbeatMcp.errors.length} error(s); forwarding ${heartbeatMcp.servers.length} server(s)`);
        }

        // Do not admit a provider session after a pause won the pre-track race.
        if (isRunCancellationRequested()) {
          return (await this.store.getRunDetail(agentId, run.id))!;
        }

        // Create agent session
        const heartbeatRetryAbortController = new AbortController();
        let { session } = await createResolvedAgentSession({
        promptTelemetry: { store: taskStore, lane: "heartbeat", taskId: taskId ?? null, agentId },
          sessionPurpose: "heartbeat",
          runtimeHint: extractRuntimeHint(agent.runtimeConfig),
          pluginRunner: this.pluginRunner,
          cwd: sessionCwd,
          systemPrompt: systemPromptFinal,
          systemPromptLayers: heartbeatLayers,
          tools: "coding",
          customTools: heartbeatTools,
          fusionTools: heartbeatTools,
          defaultProvider: heartbeatSessionModels.defaultProvider,
          defaultModelId: heartbeatSessionModels.defaultModelId,
          ...(heartbeatSessionModels.credentialInstanceId ? { credentialInstanceId: heartbeatSessionModels.credentialInstanceId } : {}),
          fallbackProvider: heartbeatSessionModels.fallbackProvider,
          fallbackModelId: heartbeatSessionModels.fallbackModelId,
          fallbackThinkingLevel: resolveExecutorFallbackThinkingLevel(undefined, heartbeatModelSettings),
          ...(effectiveHeartbeatThinkingLevel ? { defaultThinkingLevel: effectiveHeartbeatThinkingLevel } : {}),
          runAuditor: audit,
          settings: heartbeatModelSettings,
          mcpServers: heartbeatMcp.servers,
          onText: (delta) => {
            if (!acceptsRunEvent()) return;
            outputLength += delta.length;
            appendStdoutExcerpt(delta);
            agentLogger?.onText(delta);
          },
          onThinking: (delta) => {
            if (acceptsRunEvent()) agentLogger?.onThinking(delta);
          },
          onToolStart: (name, args) => {
            if (acceptsRunEvent()) agentLogger?.onToolStart(name, args);
          },
          onToolEnd: (name, isError, result) => {
            /*
            FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
            The tool name is the gate's only handle on "this callback is the boundary's own result row", so it
            is passed at the call site rather than re-derived downstream.
            */
            if (!acceptsRunEvent(name)) return;
            toolCallCount++;
            if (toolCallCount > MAX_HEARTBEAT_TOOL_CALLS) {
              heartbeatProgressBudgetExhausted = true;
              stopHeartbeatSession();
              return;
            }
            agentLogger?.onToolEnd(name, isError, result);
          },
          // FNXC:PluginSkills 2026-07-12-00:00: Heartbeat sessions forward plugin skill body dirs with waking-agent requested names so durable agents can use plugin-provided guidance.
          ...(skillContext.skillSelectionContext ? { skillSelection: skillContext.skillSelectionContext } : {}),
          ...(skillContext.additionalSkillPaths.length > 0 ? { additionalSkillPaths: skillContext.additionalSkillPaths } : {}),
          actionGateContext: this.buildActionGateContext(agent, taskId, run.id, heartbeatModelSettings?.defaultAgentPermissionPolicy),
          permanentAgentGating: this.buildPermanentAgentGatingContext(agent, taskId, run.id, heartbeatModelSettings?.defaultAgentPermissionPolicy),
        });
        heartbeatSession = session as unknown as { abort?: () => void | Promise<void> };
        // A pause can land during asynchronous session construction. Dispose
        // without tracking and never dispatch its first provider turn.
        if (isRunCancellationRequested()) {
          await Promise.resolve(session.dispose());
          return (await this.store.getRunDetail(agentId, run.id))!;
        }
        emitAgentSessionStart({
          store: taskStore,
          agentId,
          taskId: taskId ?? null,
          nodeId: taskDetail?.effectiveNodeId ?? taskDetail?.nodeId ?? null,
          model: heartbeatSessionModels.defaultModelId ?? null,
          provider: heartbeatSessionModels.defaultProvider ?? null,
          lane: "heartbeat",
          ephemeral: isAgentEphemeral,
          runId: run.id,
        });

        /*
         * FNXC:TokenAnalytics 2026-07-17-14:00:
         * Bind task-scoped heartbeat sessions to their cumulative-token baseline before the prompt runs. Capturing after promptWithFallback would include this heartbeat's tokens in the baseline and lose them; omitting it would attribute prior-task lifetime counters.
         */
        if (!isNoTaskRun && taskId) {
          captureSessionTokenBaseline(session);
        }

        // Track for monitoring
        this.trackAgent(
          agentId,
          {
            dispose: () => session.dispose(),
            abort: () => (session as unknown as { abort?: () => void | Promise<void> }).abort?.(),
          },
          run.id,
          undefined,
          heartbeatRetryAbortController,
        );

        try {
          // FNXC:HeartbeatTelemetry 2026-10-13-08:32: construction-time callbacks can exhaust
          // the progress budget, so do not dispatch the session's first provider turn afterward.
          if (heartbeatProgressBudgetExhausted) {
            await this.completeRun(agentId, run.id, {
              status: "terminated",
              stderrExcerpt: "Heartbeat progress budget exhausted",
              resultJson: { reason: "heartbeat_progress_budget_exhausted", limit: MAX_HEARTBEAT_TOOL_CALLS },
            });
            return (await this.store.getRunDetail(agentId, run.id))!;
          }

          // Build execution prompt
          let executionPrompt: string;

          const sinceIso = await this.resolveRoomMessageSinceIso(agent, run.id);
          const pendingRoomMessages = await this.getPendingRoomMessages(agent, sinceIso);
          const pendingRoomMessagesLines = this.getPendingRoomMessagesSection(
            pendingRoomMessages.entries,
            pendingRoomMessages.truncatedCount,
          );
          const roomAmbiguityNoticesLines = await this.getRoomAmbiguityNoticesSection(
            agent,
            run.id,
            pendingRoomMessages.entries,
            audit,
          );
          const roomCoordinationNoticesLines = await this.getRoomCoordinationNoticesSection(
            agent,
            run.id,
            pendingRoomMessages.entries,
            audit,
          );

          /*
          FNXC:HeartbeatWakeDiscipline 2026-10-13 (STAS-300):
          The number the agent can reproduce with `fn_read_messages` is the message store's own
          unread total, which is what `collectInboxSignal` returns. The `limit: 10` list is a
          preview of those rows, never a total: measuring the live run store found the rendered
          count pinned at 10 while the same inbox rows held up to 31 unread. A store we cannot
          count yields `null`, and every surface that would print a number says so instead.
          */
          const inboxSignal = await collectInboxSignal(this.messageStore, agentId).catch((inboxErr) => {
            heartbeatLog.warn(`pending-messages-count-unavailable for ${agentId}: ${inboxErr instanceof Error ? inboxErr.message : String(inboxErr)}`);
            return { unreadTotal: null, preview: [] as Message[] };
          });
          const pendingMessages = inboxSignal.preview;
          const unreadTotal = inboxSignal.unreadTotal;
          if (unreadTotal === null && !this.messageStore) {
            heartbeatLog.warn(`pending-messages-count-unavailable for ${agentId}: no authoritative message store is wired — the wake delta omits the pending-messages line rather than printing a number it cannot source`);
          }
          const pendingMessagesLine = unreadTotal === null ? null : `- pending messages: ${unreadTotal}`;

          const wakeInboxEmpty =
            unreadTotal === 0
            && pendingRoomMessages.total === 0
            // A carried comment id is not an unread delivery; counting it here would report a message-bearing
            // wake for a tick that nothing sent.
            && !(wakeHasFreshCommentEvidence && (effectiveTriggeringCommentIds?.length ?? 0) > 0);

          // Derive a stable wake reason from source, triggerDetail, and trigger
          // type so the agent can change its strategy based on *why* it woke up.
          // Mirrors paperclip's PAPERCLIP_WAKE_REASON (see plan: wake delta).
          const deriveWakeReason = (): string => {
            // FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369): only a wake this delivery caused is a
            // comment wake; an id inherited through the context snapshot names a timer/assignment wake instead.
            if (wakeHasFreshCommentEvidence) return `comment_${effectiveTriggeringCommentType ?? "task"}`;
            if (triggerDetail === "wake-on-message") {
              return wakeInboxEmpty ? "message_received_already_consumed" : "message_received";
            }
            if (triggerDetail === "wake-on-message-forced") {
              return wakeInboxEmpty ? "message_received_urgent_already_consumed" : "message_received_urgent";
            }
            if (triggerDetail === "wake-on-comment") return "comment_mention";
            if (triggerDetail === "task-assigned") return "task_assigned";
            if (source === "timer") return "timer";
            if (source === "assignment") return "task_assigned";
            if (source === "automation") return "automation";
            if (source === "routine") return "routine";
            return triggerDetail || source;
          };
          const wakeReason = deriveWakeReason();
          const isWakeOnMessageTrigger = triggerDetail?.startsWith("wake-on-message") ?? false;
          const wakeMessageStillUnread = wakeMessage
            ? pendingMessages.some((message) => message.id === wakeMessage.messageId)
            : undefined;

          if (wakeInboxEmpty && (triggerDetail === "wake-on-message" || triggerDetail === "wake-on-message-forced")) {
            heartbeatLog.log("wake-empty-inbox", {
              agentId,
              runId: run.id,
              triggerDetail,
              source,
            });
          }

          if (isWakeOnMessageTrigger) {
            heartbeatLog.log(
              `[wake-trigger-diagnostics] agent=${agentId} run=${run.id} triggerDetail=${triggerDetail} source=${source} messageId=${wakeMessage?.messageId ?? "none"} from=${wakeMessage ? `${wakeMessage.fromType}:${wakeMessage.fromId}` : "none"} forced=${wakeMessage?.forced ?? false} createdAt=${wakeMessage?.createdAt ?? "none"} inboxUnreadCount=${unreadTotal ?? "unknown"} wakeMessageStillUnread=${wakeMessageStillUnread ?? "unknown"} pendingRoomMessages=${pendingRoomMessages.total}`,
            );
          }

          /*
          FNXC:AgentTimestampFormat 2026-11-10-13:35 (RUFU-345):
          THE AGENT'S CLOCK OF RECORD. Every absolute stamp an agent sees in its prompt is an EVENT stamp
          (a message's createdAt), so before this change a wake prompt carried no statement of "now" at all.
          That gap is what made the operator's measurement harmful: an external component rendered Tick B's
          header as the host LOCAL wall clock (`So 26. september 2026, 00:04 AM UTC` while `date -u` read
          `2026-09-26T22:04:17Z`), and nothing in the prompt contradicted it, so the agent inferred a ~4 h
          gap between ticks ~8 minutes apart. Plan Review and this card's forensics confirmed no in-repo
          surface produces that header, so the writer is external and cannot be fixed from here — the
          remedy this repo CAN ship is a truthful clock inside the prompt, declared authoritative. Rendered
          by formatAgentTimestamp, i.e. the same UTC clock the agent's own log rows use.
          */
          const wakeExecutionTimeLine = `- execution time (authoritative, UTC): ${formatAgentTimestamp(new Date())} — this line, not any other stamp in this prompt or your runtime chrome, is the current time`;

          const wakeInboxSnapshotLine = unreadTotal === null
            ? "- inbox snapshot: count unavailable (no authoritative message store)"
            : wakeInboxEmpty
              ? "- inbox snapshot: empty (already consumed)"
              : `- inbox snapshot: ${unreadTotal} message(s)`;
          /*
          FNXC:CommentDelivery 2026-09-27-17:30 (RUFU-259):
          The consumed branch used to print the message id anyway. `fn_read_messages` defaults to unread
          rows, so an id the sender had already marked read names a row the recipient cannot fetch — the
          wake then spent the agent's first turns on a lookup that could not succeed (RUFU-251 observed the
          same shape for steering). A consumed trigger is therefore reported by origin WITHOUT an id, and
          says plainly that the body is not retrievable; only a still-unread id is advertised, because that
          one the agent can actually open.
          */
          const wakeTriggerSourceLine = isWakeOnMessageTrigger
            ? (`- wake trigger source: ${wakeMessage
              ? wakeMessageStillUnread
                ? `message ${wakeMessage.messageId} from ${wakeMessage.fromType}:${wakeMessage.fromId}${wakeMessage.forced ? " (forced)" : ""}, still unread — read it with fn_read_messages`
                : `a message from ${wakeMessage.fromType}:${wakeMessage.fromId}${wakeMessage.forced ? " (forced)" : ""} was already marked read before this snapshot — its body is NOT retrievable from fn_read_messages, so do not guess its content`
              : "no triggering-message metadata"}`)
            : null;

          /*
          FNXC:WakeDeltaMultiAssign 2026-07-13-12:20:
          Inject compact ranked multi-assignment inventory into Wake Delta so permanent agents see siblings beyond singular agent.taskId.
          Coordination inventory only — not an implement-from-heartbeat queue. Cap 8; fully unactionable blocked stay count-only.

          FNXC:WakeDeltaMultiAssign 2026-07-14-12:00:
          Skip getTasksByAssignedAgent for ephemeral agents — multi-assign inventory is permanent-agent coordination only.
          */
          let multiAssignWakeDeltaLines: string[] = [];
          if (!isAgentEphemeral && this.taskStore && typeof this.taskStore.getTasksByAssignedAgent === "function") {
            try {
              const assignedOpen = await filterResolvableAssignedTasks(
                this.taskStore,
                agentId,
                await this.taskStore.getTasksByAssignedAgent(agentId),
              );
              /*
              FNXC:WorkflowLifecycleColumns 2026-07-30-13:40:
              Pass the resolved lane flags so the ranking's terminal filter is not the literal pair.

              `rankAssignedTasksForWakeDelta` uses `flagsByColumnId` to keep workflow Complete rows out
              of open assignment inventory.

              FNXC:WakeDeltaPhantomIds 2026-11-05-07:18 (RUFU-455) CORRECTION:
              This block previously asserted, in this exact position, that `getTasksByAssignedAgent`
              "already reads the live task set, so soft-deleted and historical-sentinel rows never enter
              this ranking". That claim was unverifiable where it sat and false for an unbound data layer,
              where `taskProjectScope` no-ops and the read spans every project on the shared cluster —
              and task ids collide across projects (RUFU-380 measured `RUFU-010` live in two projects at
              once). The claim is replaced by the assertion above it: rows are filtered against the
              by-id presence predicate before ranking, so nothing owner-bearing is rendered for an id
              `fn_task_show` would refuse. See `filterResolvableAssignedTasks` for the invariant, the
              store-instance boundary, and the fail-open rule.

              FNXC:WakeDeltaMultiAssign 2026-09-23-21:35 (RUFU-264):
              `assignedOpen` is passed VERBATIM, which is the threading contract for park flags:
              both `paused` and `userPaused` ride on the store rows, and the core ranker now
              treats either flag as parked per `FNXC:TaskDispatch 2026-07-19-14:40`.
              If this call site ever reshapes rows field-by-field, it must forward BOTH flags —
              dropping `userPaused` re-creates the tick where 7 operator-parked Move-Task cards
              were offered to the agent as actionable `[ready_todo]` work (measured 2026-09-22T00:55Z).
              The filter above removes rows as a set and never reshapes one, so both flags survive it.
              */
              const wakeLaneFlags = new Map<string, { complete?: boolean }>();
              const wakeIrCache = new Map<string, Awaited<ReturnType<typeof resolveWorkflowIrForTask>>>();
              for (const assignedTask of assignedOpen) {
                const ir = await resolveWorkflowIrForTask(this.taskStore, assignedTask.id, wakeIrCache).catch(() => undefined);
                if (!ir) continue;
                for (const id of columnsWithFlag(ir, "complete")) wakeLaneFlags.set(id, { ...wakeLaneFlags.get(id), complete: true });
              }
              const ranked = rankAssignedTasksForWakeDelta(assignedOpen, {
                agentId,
                boundTaskId: isNoTaskRun ? null : taskId,
                ...(wakeLaneFlags.size > 0 ? { flagsByColumnId: wakeLaneFlags as never } : {}),
              });
              const section = formatAssignedTasksWakeDeltaSection(ranked, {
                boundTaskId: isNoTaskRun ? null : taskId,
              });
              if (section) {
                multiAssignWakeDeltaLines = section.split("\n");
              }
            } catch (err: unknown) {
              heartbeatLog.warn(
                `Failed to build multi-assign Wake Delta for ${agentId}: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }

          // Per-agent override of the default HEARTBEAT_PROCEDURE: if the agent
          // configured a heartbeatProcedurePath pointing to a markdown file in
          // the project, use that instead. Reloaded fresh each tick (matches the
          // existing instructionsPath/instructionsText reload contract) so an
          // operator can iterate on procedure text without restarting agents.
          const customProcedure = await resolveAgentHeartbeatProcedure(agent, rootDir);
          const customProcedureConfigured = Boolean(customProcedure);
          const shouldOverrideCustomProcedureForNoTaskRun = isNoTaskRun && customProcedureConfigured;
          if (shouldOverrideCustomProcedureForNoTaskRun) {
            heartbeatLog.log(
              `Agent ${agentId} no-task heartbeat bypassed configured heartbeatProcedurePath and used HEARTBEAT_NO_TASK_PROCEDURE to keep prompt guidance aligned with ambient tools`,
            );
          }
          const heartbeatScopeDiscipline = resolveHeartbeatScopeDisciplineMode(heartbeatModelSettings, agent);
          const promptTemplate = resolveHeartbeatPromptTemplate(heartbeatModelSettings, agent);
          const resolvedProcedureTemplate = selectHeartbeatProcedure(heartbeatScopeDiscipline, isNoTaskRun, {
            task: {
              strict: HEARTBEAT_PROCEDURE_STRICT,
              lite: HEARTBEAT_PROCEDURE_LITE,
              off: HEARTBEAT_PROCEDURE_OFF,
            },
            noTask: {
              strict: HEARTBEAT_NO_TASK_PROCEDURE_STRICT,
              lite: HEARTBEAT_NO_TASK_PROCEDURE_LITE,
              off: HEARTBEAT_NO_TASK_PROCEDURE_OFF,
            },
          });
          const rawHeartbeatProcedureText = shouldOverrideCustomProcedureForNoTaskRun
            ? resolvedProcedureTemplate
            : (customProcedure ?? resolvedProcedureTemplate);
          const heartbeatProcedureText = isNoTaskRun
            ? renderHeartbeatNoTaskProcedure(rawHeartbeatProcedureText, { plannerHeartbeatPatrolEnabled })
            : rawHeartbeatProcedureText;
          // Precedence: heartbeatProcedurePath (custom file) > resolved heartbeatScopeDiscipline template > strict default.
          const heartbeatProcedureSource = shouldOverrideCustomProcedureForNoTaskRun
            ? "default-no-task-override"
            : (customProcedure ? "custom" : "default");
          const reportsHealthSection = await this.buildReportsHealthSection(agent.id, this.store);
          const identitySnapshot = buildIdentitySnapshot({
            agent,
            resolvedInstructions: resolvedInstructionsForIdentity,
            workspaceMemory: workspaceMemoryForIdentity,
            clampInventory: identityClampInventory,
          });
          if (resolvedInstructionsForIdentity.status === "load-error" || workspaceMemoryForIdentity.status === "load-error") {
            heartbeatLog.warn(
              `Identity snapshot rendered with load-error status for ${agentId}: instructions=${resolvedInstructionsForIdentity.status}, memory=${workspaceMemoryForIdentity.status}`,
            );
          }

          if (isNoTaskRun) {
            // No-task heartbeat: agent has identity but no assigned task
            // Build pending messages section
            /*
            FNXC:HeartbeatMessageAck 2026-11-10-03:15 (RUFU-348):
            This list is rendered from unread rows, so any id still unread next tick appears again. The
            hint line names the two ways out at the point of decision; without it the only exit the prompt
            offered was to answer, which cost the agent a reply it did not owe.
            */
            /*
            FNXC:AgentTimestampFormat 2026-11-09-13:17 (RUFU-345):
            This stamp is read BY AN AGENT inside its own wake prompt, so it must be UTC-labelled truthfully.
            `toLocaleString()` rendered the host timezone's wall clock (Europe/Bratislava +02:00 measured) in a
            host-locale shape that flipped between `22:04:17` and `10:04:17 PM`, which is how an 8-minute inter-tick
            gap was read as ~4 hours. Same clock and shape as the agent-log rows: formatAgentTimestamp.
            */
            const pendingMessagesLines: string[] = [];
            if (pendingMessages.length > 0) {
              pendingMessagesLines.push(
                "",
                "Pending Messages:",
                ...pendingMessages.map((msg) => {
                  const timestamp = formatAgentTimestamp(msg.createdAt);
                  return `- [id: ${msg.id}] [from: ${msg.fromType}:${msg.fromId}] ${msg.content} (${timestamp})`;
                }),
                PENDING_MESSAGES_ACK_HINT,
              );
            }

            const promptCandidateLimit = resolveAutoClaimCandidatesInPromptLimit(agent, heartbeatModelSettings);
            const hasOnlyRoleIncompatibleAutoClaimCandidates = autoClaimCandidates.length === 0 && autoClaimSnapshotCandidateCount > 0 && autoClaimRoleFilteredCount > 0;
            const autoClaimStatus = autoClaimEnabled
              ? (promptCandidateLimit === 0
                ? "disabled (prompt-suppressed)"
                : (hasOnlyRoleIncompatibleAutoClaimCandidates
                  ? formatBacklogAutoClaimRoleStatus(agent, engineerBacklogAutoClaim)
                  : "enabled"))
              : "disabled";
            const noRoleCompatibleCandidateLines = hasOnlyRoleIncompatibleAutoClaimCandidates
              ? formatBacklogAutoClaimRoleGuidance(agent, engineerBacklogAutoClaim, autoClaimSnapshotCandidateCount)
              : [];
            const candidateLines = promptCandidateLimit > 0
              ? [
                "",
                "Open Task Candidates (auto-claim scan):",
                ...(
                  autoClaimCandidates.length > 0
                    ? autoClaimCandidates
                      .slice(0, promptCandidateLimit)
                      .map((candidate) => `- ${candidate.id}: ${candidate.title ?? candidate.descriptionFirstLine}`)
                    : [
                      ...noRoleCompatibleCandidateLines,
                      ...autoClaimPromptCandidates
                        .slice(0, promptCandidateLimit)
                        .map((candidate) => `- ${candidate.id}: ${candidate.title ?? candidate.descriptionFirstLine}`),
                    ]
                ),
              ]
              : [];
            const noTaskActionGuidanceLines = plannerHeartbeatPatrolEnabled
              ? [
                /*
                FNXC:MissionAdmission 2026-09-20-05:15:
                Idle patrol may capture ordinary work without mission setup, but it must still scan open tasks first and create only one focused task per heartbeat.
                */
                "2. **Create focused follow-up work** — Scan existing open tasks, then use fn_task_create when no task already covers the need.",
                "   mission_lineage is optional; include it only when the work genuinely belongs to an approved mission feature.",
                "",
              ]
              : [
                "2. **Idle patrol disabled** — Do not create new tasks during idle/no-task heartbeats.",
                "   Only handle assigned work, direct messages, explicit operator requests, and safe read-only/logging coordination.",
                "",
              ];
            const noTaskFlowGuidanceLines = plannerHeartbeatPatrolEnabled
              ? [
                "5. **Monitor project flow** — Review board/project signals and surface issues",
                "   by creating or delegating focused, non-duplicate follow-up work as appropriate.",
                "",
              ]
              : [
                "5. **Monitor project flow** — Review board/project signals only for safe coordination.",
                "   Do not spawn patrol tasks from idle observations; no-op with reason when no explicit action is needed.",
                "",
              ];

            executionPrompt = [
              `Heartbeat execution for agent "${agent.name}" (ID: ${agent.id})`,
              `Source: ${source}${triggerDetail ? ` (${triggerDetail})` : ""}`,
              "",
              identitySnapshot,
              "",
              "## Wake Delta",
              `- source: ${source}${triggerDetail ? ` (${triggerDetail})` : ""}`,
              `- wake reason: ${wakeReason}`,
              wakeExecutionTimeLine,
              `- assigned task: none`,
              ...multiAssignWakeDeltaLines,
              wakeInboxSnapshotLine,
              ...(wakeTriggerSourceLine ? [wakeTriggerSourceLine] : []),
              ...(pendingMessagesLine ? [pendingMessagesLine] : []),
              `- pending room messages: ${pendingRoomMessages.total}`,
              `- auto-claim relevant tasks: ${autoClaimStatus}`,
              "",
              "Treat this wake delta as the highest-priority change for this heartbeat.",
              "This is an autonomous heartbeat run (manual or automatic): re-anchor on",
              "identity, process wake context, then complete ONE concrete action.",
              "Run the Heartbeat Procedure (below) before doing anything else — even a",
              "timer-only wake should re-check messages, memory, and project state.",
              "",
              heartbeatProcedureText,
              "",
              "**No assigned task** — This heartbeat run has no task assignment.",
              "",
              "You have identity (soul, instructions, and/or memory) loaded, which means you can perform",
              "useful ambient work. Pick ONE high-value action and finish it clearly before ending:",
              "",
              "1. **Check your messages** — Use fn_read_messages to review pending messages.",
              "   If replying, use fn_send_message and include reply_to_message_id so threads stay linked.",
              "",
              ...noTaskActionGuidanceLines,
              "3. **Delegate focused work** — Use fn_list_agents to find available specialists, then",
              "   fn_delegate_task when ownership is clear; mission_lineage is optional.",
              "",
              "4. **Update memory** — Use fn_memory_append for durable, reusable learnings",
              "   (conventions, pitfalls, architecture constraints), not transient chatter.",
              "",
              ...noTaskFlowGuidanceLines,
              "When auto-claim relevant tasks is enabled, review Open Task Candidates above and",
              "prioritize existing work that aligns with your role and soul before creating tasks.",
              ...candidateLines,
              ...pendingMessagesLines,
              ...pendingRoomMessagesLines,
              ...roomAmbiguityNoticesLines,
              ...roomCoordinationNoticesLines,
              "",
              "Your soul, instructions, and memory are already loaded in the system prompt.",
              "Focus on work that benefits the project without requiring a specific task context.",
              ...(reportsHealthSection ? ["", reportsHealthSection] : []),
              "",
              "Call fn_heartbeat_done when finished.",
            ].join("\n");
            heartbeatLog.log(`[auto-claim-prompt] agent=${agentId} chars=${executionPrompt.length} count=${Math.min(promptCandidateLimit, autoClaimCandidates.length)}`);
          } else {
            // Task-scoped heartbeat: agent has an assigned task
            // FNXC:TaskTitleDerivation 2026-09-26-02:43: RUFU-295 — the heartbeat prompt header is a task
            // label, so a titleless card gets the canonical derived label rather than a raw 100-character
            // markdown prefix that reads as `## Pôvodný popis` to the agent.
            const taskTitle = taskDetail!.title?.trim() || deriveTaskLabelFromDescription(taskDetail!.description ?? "", 100);

            /*
            FNXC:CommentDelivery 2026-09-27-17:25 (RUFU-259):
            This block used to skip any id it could not resolve and print nothing about the skip, while the
            wake delta still counted that comment. An agent woken by a comment it could neither see nor name
            has no way to learn that its own steering is missing — that is the silent-drop behaviour this
            replaces. Now every advertised id gets a line: the body when the card holds it, an explicit
            "not on this card" when it does not, and the ids always travel with the line so
            `fn_task_show(id, commentIds=[…])` is a call the agent can actually make.
            */
            const triggeringCommentLines: string[] = [];
            let hiddenTriggeringCommentIds: string[] = [];
            const readableTriggeringCommentCount = resolveAdvertisedCommentIds(
              taskDetail,
              effectiveTriggeringCommentIds,
            ).length;
            if (effectiveTriggeringCommentIds && effectiveTriggeringCommentIds.length > 0) {
              const commentLookup = new Map<string, { author: string; text: string }>();
              for (const comment of taskDetail!.comments ?? []) {
                commentLookup.set(comment.id, { author: comment.author, text: comment.text });
              }
              for (const steeringComment of taskDetail!.steeringComments ?? []) {
                commentLookup.set(steeringComment.id, { author: steeringComment.author, text: steeringComment.text });
              }

              const formatCommentText = (text: string): string => text.replace(/\s+/g, " ").trim();
              const readableIds: string[] = [];
              const missingIds: string[] = [];
              const bodyLines: string[] = [];

              for (const commentId of effectiveTriggeringCommentIds) {
                const comment = commentLookup.get(commentId);
                if (comment) {
                  readableIds.push(commentId);
                  bodyLines.push(`- [${comment.author}] (commentId: ${commentId}): "${formatCommentText(comment.text)}"`);
                } else {
                  missingIds.push(commentId);
                }
              }

              hiddenTriggeringCommentIds = [...readableIds, ...missingIds];

              if (bodyLines.length > 0 || missingIds.length > 0) {
                triggeringCommentLines.push(
                  "",
                  // FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369): these ids were inherited from a
                  // previous wake, so the block must not claim this heartbeat was caused by new comments.
                  wakeHasFreshCommentEvidence
                    ? "You were woken because of new comments on this task. Review them and take appropriate action."
                    : "Comment ids from an earlier wake of this card are carried into this run's context. They are NOT new since your last pass — read their current bodies before acting on them.",
                  wakeHasFreshCommentEvidence
                    ? `Triggering comment type: ${effectiveTriggeringCommentType ?? "task"}`
                    : `Carried comment context${effectiveTriggeringCommentType ? ` (type: ${effectiveTriggeringCommentType})` : ""}.`,
                  wakeHasFreshCommentEvidence
                    ? "New comments since last run:"
                    : "Carried comment ids (bodies below are the card's current state, not a new delivery):",
                  ...bodyLines,
                );
                for (const commentId of missingIds) {
                  triggeringCommentLines.push(
                    `- [unknown] (commentId: ${commentId}): body is NOT on this card — do not guess its content`,
                  );
                }
                triggeringCommentLines.push(
                  `Re-read any of these bodies with fn_task_show(id: "${taskId}", commentIds: [...]) — that tool returns comment bodies by id.`,
                );
              }
            }

            // Build pending messages section
            const pendingMessagesLines: string[] = [];
            if (pendingMessages.length > 0) {
              pendingMessagesLines.push(
                "",
                "Pending Messages:",
                ...pendingMessages.map((msg) => {
                  /*
                  FNXC:AgentTimestampFormat 2026-11-09-13:17 (RUFU-345):
                  Task-assigned wake prompt, same invariant as the no-task builder: an agent-facing stamp is UTC
                  from UTC components (RUFU-345 measured host-local +02:00 under a "UTC" label).
                  */
                  const timestamp = formatAgentTimestamp(msg.createdAt);
                  return `- [id: ${msg.id}] [from: ${msg.fromType}:${msg.fromId}] ${msg.content} (${timestamp})`;
                }),
                PENDING_MESSAGES_ACK_HINT,
              );
            }

            executionPrompt = [
              `Heartbeat execution for agent "${agent.name}" (ID: ${agent.id})`,
              `Source: ${source}${triggerDetail ? ` (${triggerDetail})` : ""}`,
              `Assigned task: ${taskId} — ${taskTitle}`,
              "",
              identitySnapshot,
              "",
              "## Wake Delta",
              `- source: ${source}${triggerDetail ? ` (${triggerDetail})` : ""}`,
              `- wake reason: ${wakeReason}`,
              wakeExecutionTimeLine,
              `- assigned task: ${taskId}`,
              ...multiAssignWakeDeltaLines,
              wakeInboxSnapshotLine,
              ...(wakeTriggerSourceLine ? [wakeTriggerSourceLine] : []),
              ...(pendingMessagesLine ? [pendingMessagesLine] : []),
              `- pending room messages: ${pendingRoomMessages.total}`,
              `- triggering comments: ${readableTriggeringCommentCount} of ${(effectiveTriggeringCommentIds ?? []).length} readable on this card${wakeHasFreshCommentEvidence ? "" : " (carried from an earlier wake — not new)"}`,
              "",
              "Treat this wake delta as the highest-priority change for this heartbeat.",
              "This is an autonomous heartbeat run (manual or automatic): re-anchor on",
              "identity, process wake context, then complete ONE concrete action.",
              "Before resuming prior task work, run the Heartbeat Procedure (below) and",
              "decide what action this delta requires. Your assigned task is one input",
              "to the procedure — not the only thing to consider.",
              "",
              heartbeatProcedureText,
              "",
              "Task description:",
              trimTaskDescription(taskDetail!.description, promptTemplate),
              "",
              taskDetail!.prompt ? `PROMPT.md:\n${trimPromptMd(taskDetail!.prompt, promptTemplate)}` : "No PROMPT.md available.",
              ...trimTriggeringComments(triggeringCommentLines, promptTemplate, hiddenTriggeringCommentIds),
              ...pendingMessagesLines,
              ...pendingRoomMessagesLines,
              ...roomAmbiguityNoticesLines,
              ...roomCoordinationNoticesLines,
              ...(reportsHealthSection ? ["", reportsHealthSection] : []),
              "",
              "Run the Heartbeat Procedure above. Call fn_heartbeat_done when finished.",
            ].join("\n");
          }

          /*
          FNXC:PromptByteStability 2026-09-24-02:10 (RUFU-267):
          Single append point for this run's runtime-mutable context (memory bodies, goal rows, rating
          summary, self-improvement clock). It rides the end of the heartbeat request instead of the
          system prompt so the serialized system prompt is byte-identical between heartbeat ticks of the
          same agent, which is what lets the provider prefix cache actually cover it. Appending here —
          after both prompt branches and before the run-record capture — keeps the persisted prompt
          observation faithful to what is actually sent.
          */
          executionPrompt = appendRequestVolatileContext(executionPrompt, heartbeatVolatileContext);

          // Persist prompts on the run record before executing so they are
          // observable in the dashboard even if execution fails partway through.
          try {
            const runWithPrompts: AgentHeartbeatRun = {
              ...run,
              systemPrompt: truncatePrompt(systemPromptFinal, 100_000),
              executionPrompt: truncatePrompt(executionPrompt, 100_000),
              heartbeatProcedureSource,
              contextSnapshot: {
                ...(run.contextSnapshot ?? {}),
                heartbeatScopeDiscipline,
                heartbeatPromptTemplate: promptTemplate,
              },
            };
            promptSizeLog.log("prompt-size", {
              agentId: agent.id,
              role: agent.role,
              runId: run.id,
              template: promptTemplate,
              systemChars: systemPromptFinal.length,
              execChars: executionPrompt.length,
              totalChars: systemPromptFinal.length + executionPrompt.length,
              isNoTaskRun,
            });
            await this.store.saveRun(runWithPrompts);
            // Update local run reference so completeRun merges correctly
            Object.assign(run, {
              systemPrompt: runWithPrompts.systemPrompt,
              executionPrompt: runWithPrompts.executionPrompt,
              heartbeatProcedureSource: runWithPrompts.heartbeatProcedureSource,
              contextSnapshot: runWithPrompts.contextSnapshot,
            });
          } catch (promptPersistErr) {
            heartbeatLog.warn(`Failed to persist prompts for ${agentId}/${run.id}: ${promptPersistErr instanceof Error ? promptPersistErr.message : String(promptPersistErr)}`);
          }

          // Execute
          /*
          FNXC:AgentHeartbeat 2026-07-12-20:10:
          Heartbeat prompts must run under the same rate-limit + transient-auth retry wrapper as executor/triage/merger work. Claude Max OAuth tokens rotate mid-run (~8 h); the in-flight call 401s ("authentication_error: Invalid authentication credentials") even though refreshed credentials already exist, and the next attempt succeeds. Without this wrapper a routine token rotation failed the run, pushed every durable agent to `error`, and (via FN-7859 unrecoverable classification) parked them paused for operator action. Retrying in-run prevents the error state at the source; the durable-agent error-recovery budget stays the backstop for errors that escape.

          FNXC:AgentHeartbeat 2026-07-12-21:05:
          PR #2027 review (side-effect replay): the retry re-prompts the SAME session, whose transcript already contains any tool calls completed before the failure, so the model continues from its partial work rather than blindly re-executing it — the same continuation semantics executor/triage/merger rely on under this wrapper. A rotation 401 additionally fails on the turn's FIRST provider call (the stale token never reaches a tool call), so the dominant retry case has no partial work to duplicate.
          */
          let rotationEvent: import("./credential-instance-rotation.js").RotationEvent | undefined;
          let rotationDeclined = false;
          let activeInstanceId = heartbeatSessionModels.credentialInstanceId ?? DEFAULT_PROVIDER_INSTANCE_ID;
          /*
          FNXC:MergeRebuild0919 2026-09-19-21:45:
          Two vintages of the overlap-wait briefing reached this line: upstream resolved pending
          overlap waits inline here (`resolvePendingOverlapWaits` + a local `overlapResumeContext`),
          while this line carries the delivery out of `acquireTaskWorktree` and only acknowledges the
          episodes AFTER the prompt is actually sent (`dispatchHeartbeatTransportWithOverlapAck`).
          The acquisition-owned delivery wins: it is the newer seam, it keeps an unacked episode
          retryable when the send fails, and running both resolvers would append the briefing twice
          and claim the same episodes from two owners. Upstream's inline block is therefore dropped,
          not merged.
          */
          if (overlapResumeDelivery?.context) {
            executionPrompt = [executionPrompt, "", "## Overlap wait synchronization", overlapResumeDelivery.context].join("\n");
          }

          let dispatchedRotation = false;
          /*
          FNXC:CredentialInstanceRotation 2026-08-01-09:07:
          A heartbeat rotates only after the shared retry classifier has identified a usage
          limit. Read live task/settings state and use the tracked run's abort signal at every
          retry boundary: a pause arriving mid-run must decline before opening an event. A fresh
          session is then resolved for the offered instance rather than mutating credentials
          on the live session.
          */
          if (isRunCancellationRequested()) {
            return (await this.store.getRunDetail(agentId, run.id))!;
          }
          
          await dispatchHeartbeatTransportWithOverlapAck({
            store: taskStore,
            taskId,
            delivery: overlapResumeDelivery,
            send: () => withRateLimitRetry(async () => promptWithFallback(session, executionPrompt), {
            signal: heartbeatRetryAbortController.signal,
            rotation: this.credentialRotator && heartbeatSessionModels.defaultProvider ? {
              providerId: heartbeatSessionModels.defaultProvider,
              nextInstance: async () => {
                const [liveTask, liveSettings] = await Promise.all([
                  taskId ? taskStore.getTask(taskId).catch(() => undefined) : Promise.resolve(undefined),
                  taskStore.getSettings().catch(() => heartbeatModelSettings ?? ({} as Settings)),
                ]);
                if (rotationDeclined || heartbeatRetryAbortController.signal.aborted
                  || (taskId && (!liveTask || liveTask.userPaused === true || liveTask.autoMerge === false))
                  || liveSettings.globalPause === true || liveSettings.enginePaused === true) return undefined;
                rotationEvent ??= await this.credentialRotator!.beginEvent({
                  providerId: heartbeatSessionModels.defaultProvider!,
                  startingInstanceId: activeInstanceId,
                  lane: "agent-heartbeat",
                  taskId,
                  agentId,
                });
                if (!rotationEvent) { rotationDeclined = true; return undefined; }
                // FNXC:CredentialInstanceRotation 2026-08-01-11:34: Credential inventory may resolve after an operator pauses the task or engine. Re-read control state before cooldown/audit/dispatch side effects.
                const [postInventoryTask, postInventorySettings] = await Promise.all([
                  taskId ? taskStore.getTask(taskId).catch(() => undefined) : Promise.resolve(undefined),
                  taskStore.getSettings().catch(() => heartbeatModelSettings ?? ({} as Settings)),
                ]);
                if (heartbeatRetryAbortController.signal.aborted
                  || (taskId && (!postInventoryTask || postInventoryTask.userPaused === true || postInventoryTask.autoMerge === false))
                  || postInventorySettings.globalPause === true || postInventorySettings.enginePaused === true) return undefined;
                this.credentialRotator!.markLimited({ providerId: heartbeatSessionModels.defaultProvider!, instanceId: activeInstanceId });
                if (dispatchedRotation) rotationEvent.recordOutcome("rotation-failed-limit");
                const next = await rotationEvent.next();
                if (!next) { rotationEvent.finishExhausted(); return undefined; }
                activeInstanceId = next.instanceId;
                dispatchedRotation = true;
                session.dispose();
                const created = await createResolvedAgentSession({
                    promptTelemetry: { store: taskStore, lane: "heartbeat", taskId: taskId ?? null, agentId },
                  sessionPurpose: "heartbeat", runtimeHint: extractRuntimeHint(agent.runtimeConfig), pluginRunner: this.pluginRunner,
                  cwd: sessionCwd, systemPrompt: systemPromptFinal, systemPromptLayers: heartbeatLayers, tools: "coding", customTools: heartbeatTools, fusionTools: heartbeatTools,
                  defaultProvider: heartbeatSessionModels.defaultProvider, defaultModelId: heartbeatSessionModels.defaultModelId,
                  credentialInstanceId: activeInstanceId, fallbackProvider: heartbeatSessionModels.fallbackProvider,
                  fallbackModelId: heartbeatSessionModels.fallbackModelId,
                  fallbackThinkingLevel: resolveExecutorFallbackThinkingLevel(undefined, heartbeatModelSettings), runAuditor: audit, settings: heartbeatModelSettings,
                  mcpServers: heartbeatMcp.servers,
                  onText: (delta) => { if (acceptsRunEvent()) { outputLength += delta.length; appendStdoutExcerpt(delta); agentLogger?.onText(delta); } },
                  onThinking: (delta) => { if (acceptsRunEvent()) agentLogger?.onThinking(delta); },
                  onToolStart: (name, args) => { if (acceptsRunEvent()) agentLogger?.onToolStart(name, args); },
                  onToolEnd: (name, isError, result) => {
                    // FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta): the name names the boundary's own result row.
                    if (!acceptsRunEvent(name)) return;
                    toolCallCount++;
                    if (toolCallCount > MAX_HEARTBEAT_TOOL_CALLS) { heartbeatProgressBudgetExhausted = true; stopHeartbeatSession(); return; }
                    agentLogger?.onToolEnd(name, isError, result);
                  },
                  ...(skillContext.skillSelectionContext ? { skillSelection: skillContext.skillSelectionContext } : {}),
                  ...(skillContext.additionalSkillPaths.length > 0 ? { additionalSkillPaths: skillContext.additionalSkillPaths } : {}),
                  actionGateContext: this.buildActionGateContext(agent, taskId, run.id, heartbeatModelSettings?.defaultAgentPermissionPolicy),
                  permanentAgentGating: this.buildPermanentAgentGatingContext(agent, taskId, run.id, heartbeatModelSettings?.defaultAgentPermissionPolicy),
                });
                session = created.session;
                heartbeatSession = session as unknown as { abort?: () => void | Promise<void> };
                /*
                FNXC:CommandCenterActivity 2026-08-09-15:06:
                Credential rotation constructs a replacement AgentSession, so it owns a new
                boundary event rather than reusing the initial session's accounting.
                */
                emitAgentSessionStart({
                  store: taskStore,
                  agentId,
                  taskId: taskId ?? null,
                  nodeId: taskDetail?.effectiveNodeId ?? taskDetail?.nodeId ?? null,
                  model: heartbeatSessionModels.defaultModelId ?? null,
                  provider: heartbeatSessionModels.defaultProvider ?? null,
                  lane: "heartbeat",
                  ephemeral: isAgentEphemeral,
                  runId: run.id,
                });
                return next;
              },
            } : undefined,
            onRetry: (attempt, delayMs, retryError) => {
              const delaySec = Math.round(delayMs / 1000);
              heartbeatLog.warn(`Agent ${agentId} heartbeat prompt hit retryable provider error — retry ${attempt} in ${delaySec}s: ${retryError.message}`);
            },
          }),
          });
          if (dispatchedRotation) rotationEvent?.recordOutcome("rotation-succeeded");

          // Capture real per-session token counts from pi-coding-agent's
          // SessionStats. Falls back to a 4-chars-per-token estimate of output
          // when the runtime doesn't expose stats. When this heartbeat is
          // task-scoped, also accumulate the delta onto task.tokenUsage so the
          // stats panel reflects heartbeat-driven runs.
          let usageInput = 0;
          let usageOutput = Math.ceil(outputLength / 4);
          let usageCached = 0;
          let usageCacheWrite = 0;
          try {
            const sessionStats = (session as unknown as {
              getSessionStats?: () => { tokens?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number } };
            }).getSessionStats?.();
            const tokens = sessionStats?.tokens;
            if (tokens) {
              usageInput = tokens.input ?? 0;
              usageOutput = tokens.output ?? usageOutput;
              usageCached = tokens.cacheRead ?? 0;
              usageCacheWrite = tokens.cacheWrite ?? 0;
            }
          } catch (statsErr) {
            heartbeatLog.warn(`Agent ${agentId} session stats read failed: ${statsErr instanceof Error ? statsErr.message : String(statsErr)} — using estimated tokens`);
          }

          if (!isNoTaskRun && taskId) {
            try {
              await accumulateSessionTokenUsage(taskStore, taskId, session, { lane: "heartbeat" });
            } catch (accumulateErr) {
              heartbeatLog.warn(`Agent ${agentId} task token usage accumulate failed: ${accumulateErr instanceof Error ? accumulateErr.message : String(accumulateErr)}`);
            }
          } else {
            /*
            FNXC:LaneTelemetry 2026-11-04-05:09:
            An idle `isNoTaskRun` heartbeat still spends tokens — message triage, mailbox reads, the
            standing-instruction work — and until now none of it reached any surface: the task credit
            above is skipped for want of a task, and the run row stores only an estimated total plus
            cost. This is the lane's ONLY row for such a run, it is event-only, and the spend stays
            attributed to no task.
            */
            emitLaneTokenUsage(taskStore, "heartbeat", session, { agentId });
          }

          await flushAgentLogger();

          /*
          FNXC:HeartbeatWakeDiscipline 2026-10-13 (STAS-300):
          Consumption is scoped to the ids this run actually put in front of the agent. The blanket
          `markAllAsRead` this replaces retired every unread row: measured over the live run store,
          58 timer runs flipped more rows read than they advertised and 162 messages were consumed
          that the agent was never shown (worst run: rendered 10, swept 32). A message the agent
          never saw therefore stays unread, and `markInboxAsRead` reports only the rows the store
          confirmed read — a partial sweep cannot masquerade as a finished inbox.
          */
          const surfacedMessageIds = pendingMessages.map((message) => message.id);
          let consumedMessageIds: string[] = [];
          if (surfacedMessageIds.length > 0 && this.messageStore) {
            try {
              consumedMessageIds = await this.messageStore.markInboxAsRead(agentId, "agent", surfacedMessageIds);
            } catch (markReadErr) {
              heartbeatLog.warn(`heartbeat-inbox-consumption-failed for ${agentId}: ${markReadErr instanceof Error ? markReadErr.message : String(markReadErr)}`);
            }
          }

          // Complete run successfully
          const completionResultJson: Record<string, unknown> = {
            summary: heartbeatSummary,
            toolCallCount,
            ...(heartbeatProgressBudgetExhausted ? { reason: "heartbeat_progress_budget_exhausted", limit: MAX_HEARTBEAT_TOOL_CALLS } : {}),
          };
          if (isNoTaskRun) {
            // Identity agents without tasks get a special reason for observability
            completionResultJson.reason = "no_assignment_identity_run";
          } else if (inboxSelection) {
            completionResultJson.reason = "inbox_selected";
            completionResultJson.priority = inboxSelection.priority;
            completionResultJson.taskId = taskId;
          }

          /*
          FNXC:HeartbeatWakeDiscipline 2026-10-13 (STAS-300):
          An acknowledgement has to outlive the run that earned it. Measured in the live run store,
          agent-ff03cfcc produced streaks of 15, 16, 17, 18 and 30 consecutive timer runs whose
          persisted prompt hashed identically, because `fn_heartbeat_done` set only a local boolean
          and the next tick had nothing to compare itself against. The acknowledgement plus the
          signal cursors it covers are what a later timer tick proves its silence against; a board
          read that fails here leaves the run without a cursor, and a tick without a cursor dispatches.
          Every compared population comes from `collectBoardSignal`, which is the same read the next
          tick performs — persisting this run's triggering comments instead would compare a run
          trigger against durable board state and never satisfy the gate on a steered card.
          */
          if (heartbeatDoneRecorded && !heartbeatProgressBudgetExhausted && this.taskStore) {
            const acknowledgement = await this.recordAcknowledgedCompletion({
              agent,
              runId: run.id,
              // A run that started WITH an assignment did work, even when a handoff or a terminal-lane
              // clear left `isNoTaskRun` true by the end. Scoring that as idle would let a productive
              // heartbeat buy itself a longer wait and delay the next real dispatch.
              foundWork: !runStartedUnassigned,
              consumedMessageIds,
              roomEntryIds: pendingRoomMessages.entries.flatMap((entry) => entry.messages.map((message) => message.id)),
            });
            if (acknowledgement.wakeCursor) completionResultJson.wakeCursor = acknowledgement.wakeCursor;
            if (acknowledgement.heartbeatDoneAccepted) completionResultJson.heartbeatDoneAccepted = true;
          }

          await this.completeRun(agentId, run.id, {
            status: heartbeatProgressBudgetExhausted ? "terminated" : "completed",
            usageJson: { inputTokens: usageInput, outputTokens: usageOutput, cachedTokens: usageCached, cacheWriteTokens: usageCacheWrite },
            ...(heartbeatProgressBudgetExhausted ? { stderrExcerpt: "Heartbeat progress budget exhausted" } : {}),
            resultJson: completionResultJson,
            stdoutExcerpt: stdoutExcerpt || undefined,
          });

          if (shouldRecordSelfImprove && this.selfImproveService) {
            try {
              await this.selfImproveService.recordSelfImprove(agentId);
            } catch (selfImproveRecordErr) {
              heartbeatLog.warn(`Failed to record self-improvement checkpoint for ${agentId}: ${selfImproveRecordErr instanceof Error ? selfImproveRecordErr.message : String(selfImproveRecordErr)}`);
            }
          }

          heartbeatLog.log(`Heartbeat completed for ${agentId} (${toolCallCount} tool calls, ${usageInput} input + ${usageOutput} output + ${usageCached} cache-read + ${usageCacheWrite} cache-write tokens)`);
        } catch (err) {
          const { message: errorMessage, detail: errorDetail } = formatError(err);
          heartbeatLog.error(`Heartbeat execution failed for ${agentId}: ${errorDetail}`);
          await flushAgentLogger();

          if (isModelUnavailableError(errorDetail)) {
            await completeAsModelUnavailable(errorDetail);
          } else {
            await this.completeRun(agentId, run.id, {
              status: "failed",
              stderrExcerpt: errorDetail,
              errorMessage,
              stdoutExcerpt: stdoutExcerpt || undefined,
            });
          }
        } finally {
          /*
          FNXC:HeartbeatRecoverySettleProof / HeartbeatDoneDrainGrace 2026-11-25-14:22 (RUFU-524):
          The execution body has now finished, whatever its status. This single line discharges both bounds:
          the drain grace is cancelled (a healthy round pays nothing extra) and any recovery holding its
          dispatch on this run is released. The run's STATUS never answers the settle question — the row is
          closed `completed` at the done boundary long before this point — so this is the witness.
          */
          runExecutionSettled = true;
          if (drainGraceTimer) {
            clearTimeout(drainGraceTimer);
            drainGraceTimer = undefined;
          }
          this.settleRunExecution(run.id);
          await flushAgentLogger();
          // Defensively untrack the agent — wrap in try/catch to guarantee cleanup
          // can't be blocked by an exception in untrackAgent itself.
          try { this.untrackAgent(agentId); } catch (untrackErr) {
            heartbeatLog.warn(`untrackAgent failed for ${agentId}: ${untrackErr instanceof Error ? untrackErr.message : String(untrackErr)}`);
          }
          try {
            session.dispose();
          } catch (disposeErr: unknown) {
            const errorMessage = disposeErr instanceof Error ? disposeErr.message : String(disposeErr);
            heartbeatLog.warn(`session.dispose() failed for ${agentId}: ${errorMessage}`);
          }
        }

        return (await this.store.getRunDetail(agentId, run.id))!;
      } catch (err) {
        const errorDetail = formatError(err).detail;
        const errorMessage = err instanceof Error ? err.message : String(err);
        heartbeatLog.error(`Heartbeat execution error for ${agentId}: ${errorDetail}`);
        await flushAgentLogger();

        const normalizedError = errorDetail.toLowerCase();
        const isModelUnavailable = normalizedError.includes("no api key for provider")
          || normalizedError.includes("configured primary model")
          || normalizedError.includes("was not found in the pi model registry");

        // Attempt to complete the run if it's still active.
        // If completeRun also fails, fall back to a direct DB update to ensure
        // the run is not permanently stuck in "active" state.
        try {
          if (isModelUnavailable) {
            const providerMatch = /no api key for provider:\s*([^\s)]+)/i.exec(errorDetail);
            const modelMatch = /configured primary model\s+([^/\s]+)\//i.exec(errorDetail);
            const provider = providerMatch?.[1] ?? modelMatch?.[1];
            const detail = provider
              ? `${errorDetail}. Configure credentials for provider "${provider}" in settings, then resume the agent.`
              : `${errorDetail}. Configure valid provider credentials in settings, then resume the agent.`;

            if (source === "timer") {
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: {
                  reason: "heartbeat_model_unavailable",
                  source,
                  detail,
                },
                stderrExcerpt: detail,
              });
            } else {
              await this.completeRun(agentId, run.id, {
                status: "completed",
                resultJson: {
                  reason: "heartbeat_model_unavailable",
                  source,
                  detail,
                  actionRequired: true,
                },
                stderrExcerpt: detail,
                skipStateTransition: true,
              });
              await this.store.updateAgentState(agentId, "paused");
              await this.store.updateAgent(agentId, {
                pauseReason: HEARTBEAT_MODEL_UNAVAILABLE_PAUSE_REASON,
                lastError: detail,
              });
            }
          } else {
            await this.completeRun(agentId, run.id, {
              status: "failed",
              stderrExcerpt: errorDetail,
              errorMessage,
            });
          }
        } catch (completeRunErr) {
          const completeRunErrMsg = completeRunErr instanceof Error ? completeRunErr.message : String(completeRunErr);
          heartbeatLog.error(`completeRun failed for ${agentId}/${run.id}: ${completeRunErrMsg} — attempting safety-net completion`);

          // Safety net: directly update the run record to prevent zombie run state.
          // This runs only when completeRun itself threw, guaranteeing the run
          // doesn't remain permanently stuck in "active" state.
          try {
            const runDetail = await this.store.getRunDetail(agentId, run.id);
            if (runDetail && runDetail.status !== "completed" && runDetail.status !== "failed" && runDetail.status !== "terminated") {
              await this.store.saveRun({
                ...runDetail,
                endedAt: new Date().toISOString(),
                status: "failed",
                stderrExcerpt: `Heartbeat execution failed: ${errorMessage}. Run completion also failed: ${completeRunErrMsg}`,
              });
              await this.store.endHeartbeatRun(run.id, "terminated");
              // Also clean up run state accumulator
              this.clearRunState(agentId);
              heartbeatLog.log(`Safety-net run completion for ${agentId}/${run.id} — run terminated`);
            }
          } catch (safetyNetErr) {
            const safetyNetErrMsg = safetyNetErr instanceof Error ? safetyNetErr.message : String(safetyNetErr);
            heartbeatLog.error(`Safety-net run completion also failed for ${agentId}/${run.id}: ${safetyNetErrMsg} — run may be stuck permanently`);
          }
        }

        return (await this.store.getRunDetail(agentId, run.id))!;
      }
    });
  }

  private async buildReportsHealthSection(agentId: string, agentStore: AgentStore): Promise<string | null> {
    const storeWithReports = agentStore as AgentStore & {
      getAgentsByReportsTo?: (id: string) => Promise<Agent[]>;
      getAgent?: (id: string) => Promise<Agent | null>;
    };
    if (typeof storeWithReports.getAgentsByReportsTo !== "function") {
      return null;
    }

    let reports: Agent[];
    try {
      reports = await storeWithReports.getAgentsByReportsTo(agentId);
    } catch (err) {
      heartbeatLog.warn(`Failed to load reports for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
    if (reports.length === 0) {
      return null;
    }

    await this.warmHeartbeatMultiplierCache();
    const now = Date.now();
    /*
    FNXC:HeartbeatIdleBackoff 2026-11-01-11:55 (RUFU-268):
    The ceiling is read once for the whole section: it is a project setting, so asking per report row
    would multiply a single settings read by the size of the team for no new information.
    */
    const idleBackoffCapMs = await this.resolveIdleBackoffCapMs();
    const rows = await Promise.all(reports.map(async (report) => {
      const resolvedConfig = this.resolveAgentConfig(report.id);
      let pollIntervalMs = resolvedConfig.pollIntervalMs;
      let intervalSource: "runtimeConfig" | "persisted-agent" | "monitor-default" = "monitor-default";
      let idleStreak: unknown = (report.runtimeConfig as AgentHeartbeatConfig | undefined)?.heartbeatIdleStreak;

      try {
        // Async lookup — works in both SQLite and PG backend modes. Previously
        // tried sync getCachedAgent first (returns null in PG mode); the async
        // path is now the single source of truth.
        const agent = typeof storeWithReports.getAgent === "function"
          ? await storeWithReports.getAgent(report.id)
          : (this.configStore.getCachedAgent?.(report.id) ?? null);
        if (agent?.runtimeConfig && typeof agent.runtimeConfig.heartbeatIntervalMs === "number" && Number.isFinite(agent.runtimeConfig.heartbeatIntervalMs)) {
          /*
           * FNXC:AgentHeartbeat 2026-07-16-12:00:
           * FN-8184 keeps the runtimeConfig label while scaling its value once,
           * so reports-health evaluates the timer's effective cadence rather
           * than falsely marking multiplier-adjusted reports as stale.
           */
          pollIntervalMs = computeEffectiveIntervalMs(
            Math.max(1000, agent.runtimeConfig.heartbeatIntervalMs),
            this.getCachedHeartbeatMultiplier(),
          );
          intervalSource = "runtimeConfig";
          if (idleStreak === undefined) {
            idleStreak = agent.runtimeConfig.heartbeatIdleStreak;
          }
        }
      } catch (reportsHealthConfigErr) {
        heartbeatLog.warn(`[reports-health] failed to resolve interval for ${report.id}: ${reportsHealthConfigErr instanceof Error ? reportsHealthConfigErr.message : String(reportsHealthConfigErr)} — using monitor-default`);
      }

      const { heartbeatTimeoutMs } = resolvedConfig;
      /*
      FNXC:HeartbeatIdleBackoff 2026-11-01-11:55 (RUFU-268):
      A laddered agent is silent BECAUSE the engine decided so, and this prompt is the one place a
      manager is told which of its reports look stale. Measuring an idling report against the raw
      interval would have the manager chase an agent the scheduler is deliberately leaving alone — the
      same false accusation the dashboard's pill was fixed for, one surface earlier. The stretch comes
      from the SAME core ladder the scheduler and the dashboard read, and an agent that is not idling
      gets back `pollIntervalMs` byte-identically, so today's staleness line for working agents does not
      move.
      */
      const silenceBudgetMs = resolveHeartbeatSilenceBudgetMs({
        streak: idleStreak,
        baseIntervalMs: pollIntervalMs,
        capMs: idleBackoffCapMs,
      });
      const staleThresholdMs = Math.max(
        silenceBudgetMs * REPORTS_STALE_INTERVAL_MULTIPLIER,
        MIN_HEARTBEAT_STALENESS_MS,
      );
      const lastHeartbeatTs = report.lastHeartbeatAt ? Date.parse(report.lastHeartbeatAt) : NaN;
      const heartbeatAgeMs = Number.isFinite(lastHeartbeatTs) ? Math.max(0, now - lastHeartbeatTs) : Infinity;

      let renderedState = report.state;
      let renderedTask = report.taskId ?? "—";
      let staleParkedAssignment = false;
      if (report.state === "running" && !isEphemeralAgent(report) && report.taskId && this.taskStore) {
        try {
          const linkedTask = await this.taskStore.getTask(report.taskId);
          /* FNXC:WorkflowResolvedColumns 2026-07-30-23:50: same unwired parameter as above — the health
             report rendered a parked card as running on any board with renamed hold/intake lanes. */
          /* FNXC:WorkflowResolvedColumns 2026-07-30-15:10 (#2820 review — greptile P1): membership, not
             first-per-role — see the note on the sweep above. */
          const reportParkedIr = await resolveWorkflowIrForTask(this.taskStore, report.taskId).catch(() => undefined);
          const reportParkedColumns = reportParkedIr
            ? [...new Set([...columnsWithFlag(reportParkedIr, "hold"), ...columnsWithFlag(reportParkedIr, "intake")])]
            : [];
          if (isParkedTaskColumn(linkedTask, reportParkedColumns.length > 0 ? reportParkedColumns : undefined)) {
            const activeRun = await agentStore.getActiveHeartbeatRun(report.id);
            const proof = evaluateParkedAgentTaskLink({
              agent: report,
              linkedTask,
              activeRun,
              hasActiveAgentExecution: (candidateId) => this.trackedAgents.has(candidateId),
              now,
            });
            if (!proof.shouldPreserveParkedLink) {
              staleParkedAssignment = true;
              renderedState = "active";
              renderedTask = `${report.taskId} (queued/no live run)`;
            }
          }
        } catch (error) {
          heartbeatLog.warn(`[reports-health] failed to validate task link for ${report.id}/${report.taskId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }

      /*
      FNXC:ProviderThrottleIsTransient 2026-09-30-14:17 (RUFU-286):
      The health cell must not cry "needs operator repair" for a provider throttle the heartbeat
      timer is already scheduled to re-probe, so the deadline comes from the single shared reader
      rather than a second parse of `metadata.heartbeatErrorRecovery` here. Only the cooldown kind
      is forwarded: an exhausted throttle park still needs a human restart.
      */
      const throttleDisplay = describeHeartbeatThrottle(report);
      /*
      FNXC:ReportsHealth 2026-11-18-14:44 (RUFU-716):
      The withheld-delivery fact is resolved through the single shared reader, bounded by THIS row's own
      computed `staleThresholdMs` — the same per-row value the `stale` verdict uses — so the relief can
      never be shorter than the lane's effective interval plus its idle silence budget and no staleness
      threshold is moved anywhere. No `metadata` is parsed here: the classifier receives the derived
      value only, exactly as RUFU-286 arranged for the throttle deadline above.
      */
      const deliverySkip = describeHeartbeatDeliverySkip(report, { nowMs: now, withinMs: staleThresholdMs });
      /*
      FNXC:ReportsHealth 2026-11-20-02:16 (RUFU-783):
      The run evidence behind a `running` badge, read per row and only for a row that wears one. The
      classifier is a pure function over declared inputs, so the store read belongs here — but the ANSWER
      comes from the same two predicates every other surface uses (`getActiveHeartbeatRun` plus
      `hasAcceptedHeartbeatDone`, and the monitor's own pending-run ledger), because a health cell and a
      reclaim that disagree about whether work is open is the same defect wearing a different hat. A failed
      read reports unknown, and unknown withholds the verdict rather than inventing it.
      */
      let runEvidence: { hasUnclosedRun?: boolean; hasAcceptedDone?: boolean; hasLiveSession?: boolean } = {};
      if (report.state === "running") {
        let unclosedRun: { resultJson?: unknown } | null = null;
        try {
          unclosedRun = await agentStore.getActiveHeartbeatRun(report.id);
        } catch (runReadErr) {
          heartbeatLog.warn(
            `[reports-health] active-run read failed for ${report.id}: ${runReadErr instanceof Error ? runReadErr.message : String(runReadErr)}`,
          );
        }
        runEvidence = {
          hasUnclosedRun: unclosedRun !== null,
          hasAcceptedDone: unclosedRun === null ? false : hasAcceptedHeartbeatDone(unclosedRun.resultJson),
          hasLiveSession: this.pendingHeartbeatRuns.has(report.id) || this.trackedAgents.has(report.id),
        };
      }
      const classification = classifyReportHealth({
        state: report.state,
        pauseReason: report.pauseReason,
        heartbeatAgeMs,
        heartbeatTimeoutMs,
        staleThresholdMs,
        staleParkedAssignment,
        throttleCooldownUntilAt: throttleDisplay?.kind === "throttle-cooldown" ? throttleDisplay.retryingAt : null,
        deliverySkip,
        ...runEvidence,
      });
      if (classification.bucket === "stale") {
        heartbeatLog.log(`[reports-health] stale report ${report.id} intervalSource=${intervalSource} staleThresholdMs=${staleThresholdMs} heartbeatAgeMs=${heartbeatAgeMs}`);
      } else if (classification.bucket === "delivery-skipped") {
        /*
        FNXC:ReportsHealth 2026-11-18-14:44 (RUFU-716):
        The relief must stay observable, or an operator reading `[reports-health] stale report` in the
        log has no way to learn the classifier changed its mind and why. Distinct literal from the
        `stale` line, which stays byte-identical for a genuinely unexplained silence.
        */
        heartbeatLog.log(`[reports-health] delivery skipped ${report.id} reason=${deliverySkip?.reason} intervalSource=${intervalSource} staleThresholdMs=${staleThresholdMs} heartbeatAgeMs=${heartbeatAgeMs} timerFireAgeMs=${deliverySkip?.fireAgeMs}`);
      } else if (classification.bucket === "desynced") {
        /*
        FNXC:ReportsHealth 2026-11-20-02:17 (RUFU-783):
        The reclaim-pending verdict is logged, not announced. It names the evidence the verdict rested on,
        because "why does this lane say running with no run" is the question this card exists to make
        answerable without reading three tables. The lifecycle owns the repair, so there is no mailbox
        notice and no follow-up-task instruction — and the `stale` line above stays byte-identical.
        */
        heartbeatLog.log(
          `[reports-health] running badge with no open run ${report.id} hasUnclosedRun=${runEvidence.hasUnclosedRun ?? "unknown"} hasAcceptedDone=${runEvidence.hasAcceptedDone ?? "unknown"} hasLiveSession=${runEvidence.hasLiveSession ?? "unknown"} heartbeatAgeMs=${heartbeatAgeMs}`,
        );
      }

      const task = renderedTask;
      const state = renderedState;
      const heartbeat = formatRelativeTime(report.lastHeartbeatAt);
      return {
        classification,
        row: `| ${report.name} | ${state} | ${task} | ${heartbeat} | ${classification.cellText} |`,
      };
    }));

    const hasStuck = rows.some(({ classification }) => classification.bucket === "stuck");
    /*
    FNXC:ReportsHealth 2026-11-18-14:44 (RUFU-716):
    `hasStale` stays exactly the two buckets it was. The new `delivery-skipped` bucket is deliberately
    NOT added here and gets no action line of its own: a lane whose interval keeps firing while the
    engine withholds an empty delivery needs no intervention, and the AC is that such a lane contributes
    no line to this section at all. The row still appears in the table, with a health cell that states
    the withheld delivery and the age of the last fire, so nothing is hidden — only the instruction to
    go investigate a healthy lane is gone.
    */
    const hasStale = rows.some(({ classification }) => classification.bucket === "stale" || classification.bucket === "stale-assignment");
    const hasOperatorActionable = rows.some(({ classification }) => classification.bucket === "operator-actionable");

    const actionLines = ["### Actions for Unresponsive Reports"];
    if (hasStuck) {
      /*
      FNXC:ReportsHealthRecovery 2026-07-20-00:36:
      FN-8410 found that a durable engineer can remain `running` while a useful
      executor session advances its task without refreshing lastHeartbeatAt.
      Reports Health must preserve the stuck signal for genuinely orphaned runs,
      but its first action must require live-work proof before any reassignment
      so a manager does not terminate productive work to clear an optical alert.
      */
      actionLines.push("- For **stuck** reports: first check task-log/step progress, the active heartbeat run, and worktree/session liveness. If work is live, do not stop or reassign it; request status if needed. Reassign only after no live session and no forward progress are confirmed.");
    }
    if (hasStale) {
      actionLines.push("- For **stale** reports: the agent may have lost its heartbeat trigger — create a follow-up task to investigate.");
    }
    if (hasOperatorActionable) {
      actionLines.push("- For reports that **need operator repair**: notify the operator and create a follow-up task; do not reassign work until the parked agent's configuration or access issue is repaired.");
    }

    return [
      "## Reports Health Check",
      "",
      `You have ${reports.length} agent(s) reporting to you. Review their status and intervene if any are unresponsive.`, 
      "",
      "| Name | State | Task | Last Heartbeat | Health |",
      "|------|-------|------|----------------|--------|",
      ...rows.map(({ row }) => row),
      "",
      ...actionLines,
    ].join("\n");
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Heartbeat tools: createHeartbeatTools / clearRunState
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * FNXC:AgentTooling 2026-06-27-04:20:
   * Permanent/custom heartbeat agents should receive the full safe coordination and work-discovery surface they may need; risky actions are governed at call time by AgentPermissionPolicy through wrapToolsWithActionGate, not by hiding tools from the session. Only expose mutating factories here when their tool names are classified by the action gate or are intentional benign coordination primitives.
   *
   * FNXC:AgentTooling 2026-06-27-14:21:
   * Read-only task discovery tools are part of this shared heartbeat-safe surface so both no-task and task-scoped permanent/custom heartbeat runs can list, show, and search tasks for duplicate avoidance without bespoke tool copies.
   *
   * FNXC:AgentTooling 2026-06-27-15:30:
   * FN-7115 requires classified mutating workflow tools and governed research cancellation to be injected into the heartbeat lane instead of being withheld. Executor-only tools that need a task worktree or workspace task stay excluded because this ambient lane cannot supply that context safely.
   *
   * FNXC:AgentTooling 2026-06-27-23:04:
   * Heartbeat agents are autonomous and prompt-injectable, so workflow create/update tools must strip embedded approval-bypass flags before persisting IR. Permission policy governs whether the tool call may happen; stripApprovalFlags prevents the resulting workflow from weakening future approval gates.
   */
  private createSharedHeartbeatWorkTools(taskStore: TaskStore): ToolDefinition[] {
    const rootDir = this.requireHeartbeatRootDir("research-tools");
    const researchTools = createResearchTools({
      store: taskStore,
      rootDir,
      getSettings: () => taskStore.getSettings(),
    });

    return [
      /*
      FNXC:StallFactsToolRead 2026-12-18-09:33 (RUFU-1205):
      Pass the class's resolved project root so the stall-facts read can render its git-backed
      delivery section; the root comes from the heartbeat's explicit-root resolution (RUFU-731),
      never the process working directory.
      */
      ...createTaskReadTools(taskStore, { rootDir }),
      createWorkflowListTool(taskStore),
      createWorkflowGetTool(taskStore),
      createWorkflowValidateTool(taskStore),
      createWorkflowCreateTool(taskStore, { stripApprovalFlags: true }),
      createWorkflowUpdateTool(taskStore, { stripApprovalFlags: true }),
      createWorkflowDeleteTool(taskStore),
      createWorkflowSettingsTool(taskStore),
      createTraitListTool(),
      createAskQuestionTool(),
      ...researchTools,
      /*
      FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
      The queue-standing read rides the shared helper so BOTH heartbeat branches receive it from one
      push (the no-task coordination heartbeat and `createHeartbeatTools`). It is read-only and
      carries no bound id, so its `task_id` target is required.
      */
      createTaskQueueStandingTool(taskStore),
    ];
  }

  /**
   * Create the tool set for a heartbeat agent session.
   *
   * Returns tools with tracking wrappers that record task creations
   * so they can be included in the run's `resultJson.tasksCreated`.
   *
   * @param agentId - The agent ID (used for tracking and logging)
   * @param taskStore - TaskStore for task creation and logging
   * @param taskId - The assigned task ID (for fn_task_log context)
   * @param runContext - Optional run context for mutation correlation
   * @param audit - Optional run auditor for audit trail (FN-1404)
   * @param messageStore - Optional MessageStore for messaging tools
   * @returns Array of ToolDefinitions for the heartbeat session
   */
  createHeartbeatTools(
    agentId: string,
    taskStore: TaskStore,
    taskId: string,
    runContext?: RunMutationContext,
    audit?: ReturnType<typeof createRunAuditor>,
    messageStore?: MessageStore,
  ): ToolDefinition[] {
    const tools: ToolDefinition[] = [];

    // Wrap createTaskCreateTool with tracking and agent-link logging.
    // Stamp the parent task ID so sibling tasks spawned from the same parent
    // can be deduped even if the AI rewrites their titles during triage.
    const baseCreateTool = createTaskCreateTool(taskStore, {
      sourceType: "agent_heartbeat",
      sourceAgentId: agentId,
      sourceRunId: runContext?.runId,
      sourceParentTaskId: taskId,
    }, { rootDir: this.rootDir, sourceTaskId: taskId, sourceAgentId: agentId });
    const trackedCreateTool: ToolDefinition = {
      ...baseCreateTool,
      execute: async (id: string, params: Static<typeof taskCreateParams>, signal, onUpdate, ctx) => {
        const result = await baseCreateTool.execute(id, params, signal, onUpdate, ctx);

        const resultDetails = result.details as { taskId?: string; wasDuplicate?: boolean };
        if (!resultDetails.taskId) return result;
        const createdTaskId = resultDetails.taskId;
        const wasDuplicate = resultDetails.wasDuplicate === true;

        // Log agent link on the created task with run context for correlation
        try {
          await taskStore.logEntry(
            createdTaskId,
            `${wasDuplicate ? "Linked existing task" : "Created"} by agent ${agentId} during heartbeat run`,
            undefined,
            runContext,
          );
        } catch (taskCreateLogErr) {
          heartbeatLog.warn(`Task ${createdTaskId} agent-link log failed: ${taskCreateLogErr instanceof Error ? taskCreateLogErr.message : String(taskCreateLogErr)}`);
        }

        if (wasDuplicate) return result;

        // Audit trail: record task creation (FN-1404)
        await audit?.database({ type: "task:create", target: createdTaskId });

        // Accumulate for inclusion in run resultJson
        if (!this.runCreatedTasks.has(agentId)) {
          this.runCreatedTasks.set(agentId, []);
        }
        this.runCreatedTasks.get(agentId)!.push({
          id: createdTaskId,
          description: params.description,
        });

        return result;
      },
    };
    tools.push(trackedCreateTool);

    // fn_task_log tool (with run context for mutation correlation)
    /*
    FNXC:HeartbeatWriteTarget 2026-12-06-00:15 (RUFU-215):
    The lane is DECLARED here, beside the run context, exactly as the heartbeat's `AgentLogger` declares its
    lane above. Without it this tool resolves its target with the executor's cross-card write authority, so a
    timer tick could append a History line to any card the model names — the write-side twin of a heartbeat
    row answering a task-lane question. Refusing keeps the heartbeat's own card writable (omit `task_id`, or
    name this card) and leaves the executor lane's legitimate cross-card annotation untouched.
    */
    tools.push(createTaskLogToolWithContext(taskStore, taskId, runContext, { lane: "heartbeat" }));
    // Task-scoped only: no-task heartbeat runs have no safe agent-log target.
    tools.push(createTaskLogsReadTool(taskStore, taskId));

    // Document tools for persisting durable findings
    tools.push(createTaskDocumentWriteTool(taskStore, taskId));
    tools.push(createTaskDocumentReadTool(taskStore, taskId));
    // Artifact registry tools for cross-agent deliverable discovery and notification.
    // FNXC:ArtifactRegistry 2026-07-10-14:30: task-scoped heartbeat registrations default to the assigned task so agent-produced media lands in that task's Artifacts tab.
    tools.push(createArtifactRegisterTool(taskStore, agentId, messageStore, { defaultTaskId: taskId }));
    tools.push(createArtifactListTool(taskStore));
    tools.push(createArtifactViewTool(taskStore));
    /*
    FNXC:ArtifactRetraction 2026-11-11-12:23 (RUFU-433): task-scoped lane parity with the register tool
    above; the bound author is the same `agentId`, so a heartbeat can retract what this lane registered and
    nothing an agent merely discovered through `fn_artifact_list`.
    */
    tools.push(createArtifactRetractTool(taskStore, agentId));
    // Agent delegation tools — discover and delegate work to other agents
    tools.push(createListAgentsTool(this.store, taskStore));
    tools.push(createDelegateTaskTool(this.store, taskStore, { rootDir: this.rootDir, sourceTaskId: taskId, sourceAgentId: agentId }));
    tools.push(createTaskAssignTool(this.store, taskStore));
    tools.push(createGetAgentConfigTool(this.store, agentId));
    tools.push(createUpdateAgentConfigTool(this.store, agentId));
    // FNXC:AgentProvisioningGate 2026-07-26-13:15: real settings + approval store so the provisioning policy actually gates task-scoped heartbeat lanes.
    const taskProvisioningOptions = this.buildAgentProvisioningToolOptions(taskStore);
    tools.push(createAgentCreateTool(this.store, agentId, taskProvisioningOptions));
    tools.push(createAgentDeleteTool(this.store, agentId, taskProvisioningOptions));

    // Messaging tools — when MessageStore is available, agents can send and receive messages
    if (messageStore) {
      tools.push(createSendMessageTool(messageStore, agentId, { agentStore: this.store }));
      tools.push(createReadMessagesTool(messageStore, agentId));
      // FNXC:HeartbeatMessageAck 2026-11-10-02:58 (RUFU-348): parity with the idle lane — every lane that can
      // read its inbox can also consume it, so no lane is left with the post-run sweep as its only writer.
      tools.push(createAckMessagesTool(messageStore, agentId));
    }
    if (this.chatStore) {
      tools.push(createPostRoomMessageTool(this.chatStore, agentId));
    }

    tools.push(...createMissionTools(taskStore, { agentId }));
    tools.push(...createIdeationTools(taskStore));
    tools.push(...createGoalRetrievalTools(taskStore, { runContext, taskId }));
    tools.push(createReadEvaluationsTool(this.store, this.reflectionStore, agentId));
    tools.push(createUpdateIdentityTool(this.store, agentId));
    if (this.reflectionService) {
      tools.push(createReflectOnPerformanceTool(this.reflectionService, agentId));
    }

    tools.push(...this.createSharedHeartbeatWorkTools(taskStore));
    tools.push(createWorkflowSelectTool(taskStore, taskId));
    tools.push(createTaskPromoteTool(taskStore, taskId));
    /*
    FNXC:QueueBoostAgentTools 2026-12-18-05:18 (RUFU-1089):
    The task-scoped heartbeat gets the BOUND boost instance: the principal carries this card's id,
    so the shared service refuses a foreign-card rank with `foreign-card` and one audit row. The
    standing read arrives from the shared-helper push above.
    */
    tools.push(createTaskBoostTool(taskStore, taskId));
    /*
    FNXC:HeartbeatReviewVerdict 2026-11-12-21:10 (RUFU-531):
    `fn_record_review_verdict` is deliberately NOT pushed here. It is injected by the wake that assembles
    this set, and only after the seam's own candidacy decision says this card's live `code-review` row can
    still take a verdict - see the injection site in `executeHeartbeatRun`. A synchronous builder cannot ask
    that question, and pushing it unconditionally would advertise a tool that can only answer
    `no-live-gate` / `already-proven` / `workspace-unsupported` on most wakes.
    */

    return tools;
  }

  /**
   * Clear accumulated run state for an agent.
   * Called after completing a run to reset the `runCreatedTasks` accumulator.
   * @param agentId - The agent ID
   */
  clearRunState(agentId: string): void {
    this.runCreatedTasks.delete(agentId);
    /*
    FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
    The wake-goal claim lives and dies with the run state: releasing it here is what lets the NEXT wake
    for the same card open a session once the current one is genuinely over. Releasing settles `opened`
    so a wake that was refused against this claim is never left waiting on a run that will not arrive.

    `clearRunState` also runs inside `startRun`'s stale-run cleanup, which can therefore drop the claim a
    moment early — one tick of the wake it belongs to. That is accepted rather than threaded around, because
    the DB-backed active-run consult is the layer that refuses the duplicate in exactly that window (the
    run row exists by then, the in-flight session does not depend on the claim). Do not move this release
    later without re-checking that both layers still cover their own window.
    */
    this.releaseWakeGoalClaim(agentId);
  }

  /**
   * Claim `(agentId, taskId)` for the wake that is about to open a session.
   *
   * An existing claim for the SAME goal is left untouched — its owner releases it — while a claim for a
   * DIFFERENT goal is replaced, because the agent can only run one session at a time and the newer wake
   * is the goal it will actually work on.
   *
   * FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260)
   */
  private claimWakeGoal(agentId: string, taskId: string): HeartbeatWakeClaim {
    let settle!: (run: AgentHeartbeatRun | undefined) => void;
    const opened = new Promise<AgentHeartbeatRun | undefined>((resolve) => {
      settle = resolve;
    });
    const claim: HeartbeatWakeClaim = { taskId, opened, settle };
    /*
    FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
    A replaced claim must settle, not just disappear: whoever was waiting on the previous goal's identity
    would otherwise wait on a claim that can never open a run.
    */
    this.wakeGoalClaims.get(agentId)?.settle(undefined);
    this.wakeGoalClaims.set(agentId, claim);
    return claim;
  }

  /** Record the run the claimant opened and release any wake waiting for its identity. */
  private settleWakeGoalClaim(agentId: string, run: AgentHeartbeatRun): void {
    const claim = this.wakeGoalClaims.get(agentId);
    if (!claim) return;
    claim.runId = run.id;
    claim.settle(run);
  }

  /**
   * Drop the claim and resolve any pending identity wait as "no run arrived". Passing `claim` releases
   * only that exact claim, so a late release from an abandoned wake cannot evict a newer wake's slot.
   */
  private releaseWakeGoalClaim(agentId: string, claim?: HeartbeatWakeClaim): void {
    const current = this.wakeGoalClaims.get(agentId);
    if (!current) return;
    if (claim && current !== claim) return;
    this.wakeGoalClaims.delete(agentId);
    current.settle(undefined);
  }

  /**
   * Decide whether a wake for `(agentId, taskId)` would duplicate a session that is already running.
   *
   * Two sources, in order of trust:
   * 1. this monitor's own claim — proof a session for that exact goal is live in this process;
   * 2. the persisted active-run row, so a wake arriving through a different entry point (another
   *    monitor instance, another process) is deduped against the same goal.
   *
   * Source 2 is deliberately skipped for `source: "automation"`: the review-lane dispatch sweep is the
   * recovery path for a dispatch whose session never materialized, and its stalled-attempt buckets must
   * stay able to supersede a run row that merely looks active (a zombie left by a dead process). A
   * live in-process claim still dedupes it, because there the session really is running.
   *
   * FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260)
   */
  private async findDuplicateInFlightRun(
    agentId: string,
    taskId: string,
    source: HeartbeatInvocationSource,
    selfClaim?: HeartbeatWakeClaim,
  ): Promise<AgentHeartbeatRun | undefined> {
    const claim = this.wakeGoalClaims.get(agentId);
    // The wake's own claim is not a duplicate — awaiting it would await itself.
    if (selfClaim && claim === selfClaim) return undefined;
    if (claim && claim.taskId === taskId) {
      const inFlight = await claim.opened;
      if (inFlight) {
        await this.auditWakeDeduped(agentId, taskId, inFlight.id);
        return inFlight;
      }
      // The claimant never opened a run, so nothing is in flight for this goal; fall through and run.
      return undefined;
    }

    if (source === "automation") return undefined;

    try {
      const active = await this.store.getActiveHeartbeatRun(agentId);
      if (!active) return undefined;
      const detail = active.contextSnapshot?.taskId
        ? active
        : ((await this.store.getRunDetail?.(agentId, active.id)) ?? active);
      const boundTaskId = detail.taskId ?? detail.contextSnapshot?.taskId;
      if (boundTaskId !== taskId) return undefined;
      await this.auditWakeDeduped(agentId, taskId, detail.id);
      return detail;
    } catch (error) {
      /*
      FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
      Fail-open. A store that cannot answer the active-run question must not cost the agent its wake —
      the pre-existing scheduler guard still defers timer ticks, so the worst case is today's behavior.

      FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
      That safety net is now two layers deep and this sentence names both, because the row it just failed to
      read is the same row the done boundary closes: the scheduler's admission guards also refuse a wake while
      `HeartbeatMonitor.hasLiveHeartbeatSession` names the agent, and that answer needs no store at all. So a
      store outage here degrades to "the lane-ledger guard is still deciding", never to "nothing is
      deciding" — which is why falling through stays safe.
      */
      heartbeatLog.debug(`Heartbeat wake dedupe lookup failed for ${agentId}: ${error instanceof Error ? error.message : String(error)} — proceeding`);
      return undefined;
    }
  }

  /**
   * The dedup audit row: ids and a fixed outcome only — never the agent name, the trigger detail, or
   * any error prose, per the run-audit metadata rule.
   *
   * FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260)
   */
  /*
  FNXC:LaneCapabilityDecline 2026-09-26-19:40 (RUFU-272 Step 2):
  Wake declines repeat every heartbeat cadence while the misbind stands, so the audit row is
  deduped per (lane, card, policy-signature) on a cooldown — the operator sees the named decline
  once per episode, not every 30 seconds. The bounded seam keeps a stalled audit sink from ever
  turning the decline itself into a lifecycle failure (FN-9175).
  */
  private static readonly LANE_CAPABILITY_DECLINE_AUDIT_COOLDOWN_MS = 10 * 60 * 1000;
  private readonly laneCapabilityDeclineAuditAt = new Map<string, number>();

  /**
   * The named decline, in one place: the operator-visible sentence, the bounded deduped audit row (RUFU-272), and
   * the review-ledger refusal witness (RUFU-682).
   *
   * The third half exists because the first two could not stop a dispatch loop. `task:lane-capability-declined` said
   * a lane refused a card, but the review dispatch sweep reads the reviewer-run ledger, and a refused attempt stayed
   * `running` there until the stranded-run reconcile relabelled it `engine-lost:` — a reason class the anti-loop
   * budget deliberately exempts, so attempts grew without ever spending it (SANE-484: attempts 20-25 in one
   * afternoon, `reviewer-busy`/`parked` labels, no session, no merge row). The witness closes that same attempt with
   * the lane's policy signature so `ReviewDispatchSweep` can honour the refusal instead of re-asking.
   *
   * Order matters only in that the refusal must never depend on the ledger: the decline is decided by the bind
   * verdict above, and a ledger write that throws, is absent, or hangs cannot change the decline, the binding, or
   * this wake. It moves no column and writes no lifecycle state.
   */
  private async recordLaneCapabilityDecline(
    agent: Agent,
    task: Pick<TaskDetail, "id" | "column">,
    runId: string,
    purpose: WakePurpose,
    /*
    FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369):
    A wake withheld on reviewer candidacy is a second reason at the SAME seam, so it reuses the SAME mechanics —
    the operator-visible line, the cooldown-deduped bounded audit row, and the review-ledger refusal witness — and
    differs only in the named code and the sentence. Forking a parallel decline path is what produced the
    pre-RUFU-682 split where the log, the audit row, and the ledger disagreed about the same refusal. Omitting it
    keeps RUFU-766's purpose-selected descriptor byte-for-byte.
    */
    decline?: { code: string; reason: string },
  ): Promise<void> {
    const descriptor = describeLaneCapabilityDecline(agent, task, purpose);
    heartbeatLog.warn(`Agent ${agent.id} declined bound task ${task.id}: ${decline?.reason ?? descriptor.reason}`);
    await this.auditLaneCapabilityDecline(agent.id, task.id, task.column, agent, runId, purpose, decline?.code ?? descriptor.auditCode);
    if (!this.taskStore) return;
    try {
      const refused = await declineReviewerRunForLane(this.taskStore, {
        taskId: task.id,
        reviewerAgentId: agent.id,
        // The ledger reason stays the shared prefixed sentence for BOTH refusal reasons at this seam
        // (`descriptor.ledgerReason` is `reviewerRunLaneDeclineReason(agent)`): `reviewerRunLaneDeclineSignature`
        // dedups refusal witnesses on that prefix, so a candidacy decline must not write its own sentence here.
        reason: descriptor.ledgerReason,
        at: new Date().toISOString(),
      });
      if (refused) {
        heartbeatLog.warn(`Agent ${agent.id} refused the review attempt on ${task.id}; the review lane will not re-dispatch this binding until its lane capability changes`);
      }
    } catch (error) {
      heartbeatLog.debug(`Review-refusal witness for ${task.id} on ${agent.id} could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async auditLaneCapabilityDecline(
    agentId: string,
    taskId: string,
    column: string,
    agent: Agent,
    runId: string,
    purpose: WakePurpose,
    auditCode: string,
  ): Promise<void> {
    // FNXC:ReviewerWakeCandidacy 2026-10-19-12:40 (RUFU-369): the decline code joins the dedup key so a lane
    // whose refusal changes WHICH question it refused (capability vs candidacy) is announced again.
    const key = `${agentId}:${taskId}:${auditCode}:${laneCapabilityDeclinePolicy(agent)}`;
    const now = Date.now();
    const prior = this.laneCapabilityDeclineAuditAt.get(key);
    if (prior !== undefined && now - prior < HeartbeatMonitor.LANE_CAPABILITY_DECLINE_AUDIT_COOLDOWN_MS) return;
    this.laneCapabilityDeclineAuditAt.set(key, now);
    if (this.laneCapabilityDeclineAuditAt.size > 512) {
      for (const oldestKey of [...this.laneCapabilityDeclineAuditAt.keys()].slice(0, 256)) this.laneCapabilityDeclineAuditAt.delete(oldestKey);
    }
    await emitBoundedRunAudit(this.taskStore, {
      taskId,
      agentId,
      runId,
      domain: "database",
      mutationType: "task:lane-capability-declined",
      target: taskId,
      // ids / counts / fixed enums only: the sentence lives on the agent log and the card's History, never here.
      metadata: { outcome: "declined", taskId, agentId, column, code: auditCode, purpose },
    });
  }

  private async auditWakeDeduped(agentId: string, taskId: string, runId: string): Promise<void> {
    heartbeatLog.debug(`Heartbeat wake for ${agentId} deduped against in-flight run ${runId} on ${taskId}`);
    // The TaskStore is the run-audit sink; the AgentStore has no audit surface. An absent TaskStore is
    // absorbed by the bounded seam as `absent`, never as a failure of the wake.
    await emitBoundedRunAudit(this.taskStore, {
      taskId,
      agentId,
      runId,
      domain: "database",
      mutationType: "task:heartbeat-wake-deduped",
      target: taskId,
      metadata: { outcome: "deduped", taskId, runId },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Private methods
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Get the resolved heartbeat configuration for an agent.
   * Reads per-agent config from runtimeConfig with fallback to monitor defaults.
   * @param agentId - The agent ID
   * @returns Resolved config with validated values
   */
  async getAgentHeartbeatConfig(agentId: string): Promise<ResolvedHeartbeatConfig> {
    return this.getAgentConfig(agentId);
  }

  /**
   * Apply an agent's runtimeConfig overrides to a config result (pre-multiplier).
   * Shared between the sync resolveAgentConfig (SQLite getCachedAgent) and the
   * async getAgentConfig (PG-capable getAgent) paths.
   */
  private applyAgentRuntimeConfig(
    agent: { runtimeConfig?: Record<string, unknown> } | null | undefined,
    result: ResolvedHeartbeatConfig,
  ): void {
    if (!agent?.runtimeConfig) return;
    const rc = agent.runtimeConfig;
    if (typeof rc.heartbeatIntervalMs === "number" && Number.isFinite(rc.heartbeatIntervalMs)) {
      result.pollIntervalMs = Math.max(1000, rc.heartbeatIntervalMs);
    }
    if (typeof rc.heartbeatTimeoutMs === "number" && Number.isFinite(rc.heartbeatTimeoutMs)) {
      result.heartbeatTimeoutMs = Math.max(5000, rc.heartbeatTimeoutMs);
    }
    if (typeof rc.maxConcurrentRuns === "number" && Number.isFinite(rc.maxConcurrentRuns)) {
      result.maxConcurrentRuns = Math.max(1, Math.round(rc.maxConcurrentRuns));
    }
  }

  /**
   * Apply the cached heartbeat-memory multiplier to poll interval and timeout.
   * Used by both sync and async config resolvers so isAgentHealthy (sync) and
   * checkMissedHeartbeats (async) apply the same scaling.
   */
  private getCachedHeartbeatMultiplier(): number {
    return this.cachedHeartbeatMultiplierAt > 0 ? this.cachedHeartbeatMultiplier : 1;
  }

  private applyHeartbeatMultiplier(result: ResolvedHeartbeatConfig, multiplier: number): void {
    result.pollIntervalMs = computeEffectiveIntervalMs(result.pollIntervalMs, multiplier);
    result.heartbeatTimeoutMs = Math.max(5000, computeEffectiveIntervalMs(result.heartbeatTimeoutMs, multiplier));
  }

  private applyCachedMultiplier(result: ResolvedHeartbeatConfig): void {
    this.applyHeartbeatMultiplier(result, this.getCachedHeartbeatMultiplier());
  }

  /**
   * Resolve per-agent heartbeat config synchronously (SQLite fast-path).
   *
   * In PG backend mode getCachedAgent returns null (no sync DB handle), so this
   * degrades to monitor defaults — used only by sync callers like isAgentHealthy.
   * The async getAgentConfig() path does its own async getAgent() lookup and is
   * the authoritative source for per-agent runtimeConfig in PG mode.
   */
  private resolveAgentConfig(agentId: string): ResolvedHeartbeatConfig {
    const result: ResolvedHeartbeatConfig = {
      pollIntervalMs: this.pollIntervalMs,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      maxConcurrentRuns: this.maxConcurrentRuns,
    };

    try {
      // Sync SQLite read — null in PG backend mode. Sync callers safely degrade.
      this.applyAgentRuntimeConfig(this.configStore.getCachedAgent?.(agentId), result);
    } catch (agentLookupErr) {
      heartbeatLog.warn(`resolveAgentConfig(${agentId}) agent lookup failed: ${agentLookupErr instanceof Error ? agentLookupErr.message : String(agentLookupErr)} — using monitor defaults`);
    }

    this.applyCachedMultiplier(result);
    return result;
  }

  private async warmHeartbeatMultiplierCache(): Promise<void> {
    if (!this.taskStore) return;
    try {
      const settings = await getHeartbeatMemorySettings(this.taskStore);
      this.cachedHeartbeatMultiplier = resolveHeartbeatMultiplier(settings?.heartbeatMultiplier);
      this.cachedHeartbeatMultiplierAt = Date.now();
    } catch {
      // Keep existing cache value on warm failures.
    }
  }

  private async getAgentConfig(agentId: string): Promise<ResolvedHeartbeatConfig> {
    const result: ResolvedHeartbeatConfig = {
      pollIntervalMs: this.pollIntervalMs,
      heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      maxConcurrentRuns: this.maxConcurrentRuns,
    };

    // Async agent lookup — works in both SQLite and PG backend modes. This
    // replaces the previous reliance on the sync resolveAgentConfig() (whose
    // getCachedAgent returns null in PG mode, losing per-agent runtimeConfig).
    try {
      const agent = await this.configStore.getAgent?.(agentId);
      this.applyAgentRuntimeConfig(agent, result);
    } catch (agentLookupErr) {
      heartbeatLog.warn(`getAgentConfig(${agentId}) agent lookup failed: ${agentLookupErr instanceof Error ? agentLookupErr.message : String(agentLookupErr)} — using monitor defaults`);
    }

    let multiplier = this.getCachedHeartbeatMultiplier();
    if (this.taskStore) {
      try {
        const settings = await getHeartbeatMemorySettings(this.taskStore);
        multiplier = resolveHeartbeatMultiplier(settings?.heartbeatMultiplier);
        this.cachedHeartbeatMultiplier = multiplier;
        this.cachedHeartbeatMultiplierAt = Date.now();
      } catch (settingsErr) {
        heartbeatLog.warn(`getAgentConfig(${agentId}) settings lookup failed: ${settingsErr instanceof Error ? settingsErr.message : String(settingsErr)} — using cached multiplier`);
      }
    }

    // Apply the resolved multiplier only after settings lookup: applying the
    // cache before this step used to double-scale task-store-backed configs.
    this.applyHeartbeatMultiplier(result, multiplier);
    return result;
  }

  private async checkMissedHeartbeats(): Promise<void> {
    const now = Date.now();

    for (const tracked of this.trackedAgents.values()) {
      const config = await this.getAgentConfig(tracked.agentId);
      const elapsed = now - tracked.lastSeen;

      if (elapsed >= config.heartbeatTimeoutMs) {
        const reason = `No heartbeat for ${formatDuration(elapsed)} (threshold: ${formatDuration(config.heartbeatTimeoutMs)})`;
        // Missed heartbeat detected
        if (!tracked.missedHeartbeatReported) {
          tracked.missedHeartbeatReported = true;
          await this.handleMissedHeartbeat(tracked, reason);
        } else {
          // Already reported - check if we should terminate
          // Give 2x timeout for recovery before auto-terminate
          if (elapsed >= config.heartbeatTimeoutMs * 2) {
            await this.recoverUnresponsiveAgent(tracked, config.heartbeatTimeoutMs);
          }
        }
      }
    }

    // Periodically scan for orphaned `state="running"` rows so that a single
    // missed termination can't leave an agent permanently stuck. Cheap query
    // (indexed by state) so running it every poll is fine.
    await this.reconcileOrphanedRunningAgents();
  }

  private async handleMissedHeartbeat(tracked: TrackedAgent, reason: string): Promise<void> {
    // Record missed heartbeat
    await this.store.recordHeartbeat(tracked.agentId, "missed", tracked.runId);

    // Notify callback
    this.onMissed?.(tracked.agentId, reason);
  }

  /*
  FNXC:RecoveryCompletionFreshnessGate 2026-10-15-08:46 (STAS-308):
  One bounded run page answers both questions the gate has: when did the tick that stopped ticking
  start, and has any later run closed `status: "completed"` since. Reading it is what replaces the old
  zero-information decision — the episode previously could only ask "is this session still ticking?", a
  question a hung client answers forever, while the durable record of the agent working again sat one
  query away. A page that does not contain the stuck run proves nothing and says so: losing recovery is
  worse than spending a session on it.
  */
  private async findPostStuckCompletion(
    agentId: string,
    stuckRunId: string,
    stuckRunStartedAtMs?: number,
  ): Promise<RecoveryLifeEvidence> {
    let runs: AgentHeartbeatRun[];
    try {
      runs = await this.store.getRecentRuns(agentId, RECOVERY_RECENT_RUNS_LIMIT);
    } catch (err) {
      heartbeatLog.warn(
        `Recovery gate for ${agentId} could not read recent runs (${err instanceof Error ? err.message : String(err)}) — recovering without proof of life`,
      );
      return { kind: "proceed" };
    }

    const stuckRun = runs.find((run) => run.id === stuckRunId);
    const baselineMs = stuckRunStartedAtMs ?? (stuckRun ? Date.parse(stuckRun.startedAt) : Number.NaN);
    if (!Number.isFinite(baselineMs)) return { kind: "unknown-baseline" };

    const completingRun = runs.find(
      (run) =>
        run.id !== stuckRunId &&
        run.status === "completed" &&
        run.endedAt !== null &&
        Date.parse(run.endedAt) > baselineMs,
    );
    if (!completingRun) return { kind: "proceed", stuckRunStartedAtMs: baselineMs };
    return { kind: "alive", completingRun, stuckRunStartedAtMs: baselineMs };
  }

  /**
   * STAS-308: stand down a recovery episode that run history has already made unnecessary. The hung
   * session is still disposed and the entry untracked — that is the bookkeeping the poll loop needs —
   * but the run row is NOT terminated and the agent is not paused/resumed: the agent is alive, so its
   * own session still owns the tick, and a pause/resume pair would fire a wake nobody asked for.
   */
  private async cancelRecoveryEpisode(
    tracked: TrackedAgent,
    completingRun: AgentHeartbeatRun,
    heartbeatTimeoutMs: number,
  ): Promise<void> {
    const agentId = tracked.agentId;
    /*
    Proof of life ends the doubling streak, but one recovery window of cooldown is still armed so the
    poll loop cannot re-enter an episode for the same stale entry while the untrack settles.
    */
    this.recoveryEpisodes.set(agentId, {
      attempts: 0,
      backoffUntilMs: Date.now() + RECOVERY_WINDOW_MULTIPLIER * heartbeatTimeoutMs,
      stuckRunId: tracked.runId,
    });

    try {
      tracked.session.dispose();
    } catch (err) {
      heartbeatLog.warn(`Error disposing hung session for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
    this.untrackAgent(agentId);

    heartbeatLog.warn(
      `Recovery cancelled for ${agentId}: run ${tracked.runId} is superseded by completed run ${completingRun.id} (ended ${completingRun.endedAt}) — the agent is alive, no wake dispatched`,
    );
    await this.recordRecoveryCancellation(agentId, tracked.runId, completingRun, "episode-start");
  }

  /**
   * STAS-308: record the episode just taken and arm its cooldown, before `resumeAgent` queues the
   * recovery wake — the wake reads this entry back at its fire time.
   */
  private armRecoveryEpisode(
    agentId: string,
    attempts: number,
    stuckRunId: string,
    stuckRunStartedAtMs: number | undefined,
    heartbeatTimeoutMs: number,
  ): void {
    const cooldownMs = recoveryBackoffCooldownMs(attempts, heartbeatTimeoutMs);
    const backoffUntilMs = Date.now() + cooldownMs;
    this.recoveryEpisodes.set(agentId, { attempts, backoffUntilMs, stuckRunId, stuckRunStartedAtMs });
    heartbeatLog.warn(
      `Agent ${agentId} recovery attempt ${attempts}: no further recovery before ${new Date(backoffUntilMs).toISOString()} (${formatDuration(cooldownMs)}, doubling per consecutive episode up to ${formatDuration(RECOVERY_BACKOFF_MAX_COOLDOWN_MS)})`,
    );
  }

  /**
   * STAS-308: every recovery cancellation is durable telemetry, not just a log line — "recovery skipped
   * itself" must be as auditable as "recovery fired" or the defect it prevents is unfalsifiable.
   */
  private async recordRecoveryCancellation(
    agentId: string,
    stuckRunId: string,
    completingRun: AgentHeartbeatRun,
    reason: "episode-start" | "queued-wake-fire-time",
  ): Promise<void> {
    await emitBoundedRunAudit(this.taskStore, {
      agentId,
      runId: stuckRunId,
      domain: "database",
      mutationType: "agent:unresponsive-recovery-cancelled",
      target: agentId,
      metadata: {
        agentId,
        stuckRunId,
        completingRunId: completingRun.id,
        completedAt: completingRun.endedAt,
        reason,
      },
    });
  }

  private async recoverUnresponsiveAgent(tracked: TrackedAgent, heartbeatTimeoutMs: number): Promise<void> {
    const priorEpisode = this.recoveryEpisodes.get(tracked.agentId);
    if (priorEpisode && Date.now() < priorEpisode.backoffUntilMs) {
      heartbeatLog.debug(
        `Deferring unresponsive-recovery for ${tracked.agentId} until ${new Date(priorEpisode.backoffUntilMs).toISOString()} — recovery attempt ${priorEpisode.attempts} is still inside its backoff window`,
      );
      return;
    }

    /*
    FNXC:RecoveryCompletionFreshnessGate 2026-10-15-08:46 (STAS-308): first half of the gate, at episode
    START. STAS-270 measured 138 recovery wakes in a single day against one card, and STAS-308 traced the
    survivor path: a tick whose client stopped ticking while the agent kept completing later ticks
    cleanly. That agent is alive by its own durable record, so the episode is cancelled instead of
    terminating a live run and burning a fresh session on a zero-delta wake.
    */
    const evidence = await this.findPostStuckCompletion(tracked.agentId, tracked.runId);
    if (evidence.kind === "alive") {
      await this.cancelRecoveryEpisode(tracked, evidence.completingRun, heartbeatTimeoutMs);
      return;
    }
    if (evidence.kind === "unknown-baseline") {
      heartbeatLog.warn(
        `Recovery gate for ${tracked.agentId} cannot locate stuck run ${tracked.runId} on the recent run page — recovering without proof of life`,
      );
    }

    const now = Date.now();
    const elapsed = now - tracked.lastSeen;
    const reason = `No heartbeat for ${formatDuration(elapsed)} (2× timeout threshold: ${formatDuration(heartbeatTimeoutMs * 2)})`;

    heartbeatLog.warn(`Recovering unresponsive agent ${tracked.agentId}: ${reason}`);
    this.armRecoveryEpisode(
      tracked.agentId,
      (priorEpisode?.attempts ?? 0) + 1,
      tracked.runId,
      evidence.stuckRunStartedAtMs,
      heartbeatTimeoutMs,
    );

    const runIdToTerminate = tracked.runId;

    /*
    FNXC:RunLogTerminalFence 2026-11-25-14:22 (RUFU-524):
    Close the log for this run before touching the session. `dispose()` is not a stop: pi exposes no in-repo
    API to interrupt an in-flight prompt loop, and the harness in
    `heartbeat-unresponsive-recovery-bound.test.ts` reproduces callbacks that keep firing after dispose. The
    fence is what keeps those callbacks from writing under a runId that is about to read `terminated`.

    FNXC:RunLogTerminalFence 2026-11-25-11:55 (RUFU-524, RUFU-783 delta):
    No allowance, deliberately. Recovery authorises the ONLY terminal close that must be silent from its first
    refused row: the run it closes never reached a `fn_heartbeat_done` boundary, so it has no tail owed to the
    log — the 922-cycle artifact grew entirely from rows written after this close.
    */
    this.markRunLogClosed(runIdToTerminate);

    /*
    FNXC:HeartbeatTerminationProof 2026-11-25-14:22 (RUFU-524):
    Ask the loop to stop before asking whether it stopped. `dispose()` alone proves nothing — the measured
    production shape is a provider loop that ignores teardown and keeps emitting, and pi exposes no in-repo API
    to interrupt an in-flight prompt (`packages/engine/src/pi.ts` dispose wrapper). `abort()` is the supported
    Pi cancellation entry point, so recovery issues both: the abort is what a cooperative runtime honours (and
    what settles its prompt loop), the dispose is what releases the session either way. Neither is the proof;
    the settle witness below is.
    */
    try {
      await tracked.session.abort?.();
    } catch (err) {
      heartbeatLog.warn(`Error aborting session for ${tracked.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      tracked.session.dispose();
    } catch (err) {
      heartbeatLog.warn(`Error disposing session for ${tracked.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.untrackAgent(tracked.agentId);

    /*
    FNXC:HeartbeatRecoverySettleProof 2026-11-25-14:22 (RUFU-524):
    Prove termination BEFORE the verdict is authored, not before the re-dispatch only. `completeRun(terminated)`
    records that the run was given up on, not that the work finished — the awaited provider prompt can still be
    outstanding, and the row goes `completed` at the done boundary even earlier. Dispatching `unresponsive-recovery`
    beside an unsettled execution is what put two live heartbeat writers under one agent identity: `agent-9b1299d4`
    ran a terminal-cadence run concurrently with an unresponsive-recovery run, and `run-55fcf46c` (1,533 rows) /
    `run-55b78955` (1,627 rows) interleaved under one identity.

    The settle question is answered and recorded HERE — before the terminal row, the pause, and any dispatch —
    so the episode's own audit describes the state the engine actually observed at the moment it decided,
    rather than a second guess made after the record was already rewritten.
    */
    const settleOutcome = await this.waitForRunSettle(runIdToTerminate, RECOVERY_SETTLE_GRACE_MS);
    const settleDisposition: "resumed" | "held-unsettled" = settleOutcome === "grace-elapsed"
      ? "held-unsettled"
      : "resumed";
    await emitBoundedRunAudit(this.taskStore, {
      agentId: tracked.agentId,
      runId: runIdToTerminate,
      domain: "database",
      mutationType: "agent:unresponsive-recovery",
      target: tracked.agentId,
      metadata: {
        agentId: tracked.agentId,
        runId: runIdToTerminate,
        outcome: settleDisposition,
        elapsedMs: elapsed,
        timeoutMs: heartbeatTimeoutMs,
        graceMs: RECOVERY_SETTLE_GRACE_MS,
      },
    });

    // Canonically end the run record. Without this, dispose() relies on the
    // in-flight execution self-completing — which never happens when the run
    // is actually hung. completeRun also updates agent state, but we still
    // call pauseAgent below to set `pauseReason="heartbeat-unresponsive"`.
    // We pass cascadeToTasks:false on both pause and resume — this is an
    // internal recovery cycle, not a user-initiated pause, and shouldn't
    // visibly toggle the user's task pause state.
    try {
      await this.completeRun(tracked.agentId, runIdToTerminate, {
        status: "terminated",
        stderrExcerpt: reason,
      });
    } catch (err) {
      heartbeatLog.warn(`completeRun(terminated) failed for ${tracked.agentId}/${runIdToTerminate}: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await this.pauseAgent(tracked.agentId, {
        pauseReason: "heartbeat-unresponsive",
        stopActiveRun: false,
        cascadeToTasks: false,
      });
    } catch (err) {
      heartbeatLog.warn(`Error pausing unresponsive agent ${tracked.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }

    /*
    FNXC:HeartbeatRecoverySettleProof 2026-11-25-14:22 (RUFU-524):
    The consequence of the settle proof recorded above. The pause is unconditional — an agent whose session
    just died is not runnable — only the dispatch waits. A held episode is never a silent skip: it named
    itself once, and this one-shot makes the card runnable the moment the execution it terminated settles.
    */
    if (settleDisposition === "held-unsettled") {
      heartbeatLog.warn(
        `Unresponsive-recovery held for ${tracked.agentId}/${runIdToTerminate}: the terminated execution had not settled within ${RECOVERY_SETTLE_GRACE_MS}ms — dispatch deferred until it does`,
      );
      this.dispatchHeldRecovery(tracked.agentId, runIdToTerminate);
      return;
    }

    try {
      await this.resumeAgent(tracked.agentId, {
        triggerDetail: "unresponsive-recovery",
        triggerSource: "heartbeat-unresponsive",
        clearPauseReason: true,
        cascadeToTasks: false,
      });
    } catch (err) {
      heartbeatLog.warn(`Error resuming unresponsive agent ${tracked.agentId}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────
// HeartbeatTriggerScheduler — timer, assignment, and on-demand triggers
// ─────────────────────────────────────────────────────────────────────────

/** Structured context passed when a trigger fires. */
export interface WakeContext {
  /** Optional task ID associated with this trigger */
  taskId?: string;
  /** Why the agent was woken */
  wakeReason: string;
  /** Detail about the specific trigger */
  triggerDetail: string;
  /** IDs of comments that triggered this wake (if any) */
  triggeringCommentIds?: string[];
  /** Type of comment that triggered this wake */
  triggeringCommentType?: "steering" | "task" | "pr";
  /** Budget governance status for the agent at trigger time */
  budgetStatus?: AgentBudgetStatus;
  /** Additional context (intervalMs, etc.) */
  [key: string]: unknown;
}

/** Callback invoked when a trigger fires. */
export type TriggerCallback = (
  agentId: string,
  source: HeartbeatInvocationSource,
  context: WakeContext,
) => Promise<void>;

/** Per-agent timer state. The active handle is either the initial
 *  phase-aligned `setTimeout` waiting for the first overdue tick, or the
 *  steady-state `setInterval` installed once that first tick fires.
 */
interface AgentTimer {
  intervalMs: number;
  kind: "timeout" | "interval";
  handle: ReturnType<typeof setInterval>;
}

/** Optional context passed to registerAgent, used to phase-align the
 *  initial timer fire to the agent's persisted heartbeat history.
 */
export interface RegisterAgentOptions {
  /** ISO timestamp of the agent's last heartbeat. When set, the initial
   *  fire is scheduled at `lastHeartbeatAt + intervalMs` rather than
   *  `now + intervalMs`, so a process restart does not cost agents up to
   *  one full interval of silence.
   */
  lastHeartbeatAt?: string | null;
}

/** Maximum random jitter (ms) added to the initial fire when an agent's
 *  next tick is already overdue. Prevents a thundering herd when the
 *  scheduler boots and many agents want to fire immediately.
 */
const OVERDUE_FIRE_JITTER_MS = 5_000;

/**
 * True when an agent's state indicates it should be ticking right now.
 * Heartbeats track liveness while the agent is meant to be doing work.
 * 
 * States where timers should remain armed:
 * - "active" — Agent is working
 * - "running" — Agent has an active heartbeat run
 * - "idle" — Agent is between tasks, waiting for work (FN-2289 fix)
 * 
 * States where timers should be cleared:
 * - "paused" — Agent is paused by budget exhaustion or manual action
 * - "error" — Agent encountered an error
 */
function isTickableState(state: Agent["state"]): boolean {
  return state === "active" || state === "running" || state === "idle";
}

/**
 * HeartbeatTriggerScheduler manages timer-based heartbeat triggers for agents.
 *
 * Timers are armed only for durable agents where all of the following hold:
 * - `runtimeConfig.enabled !== false`
 * - `state ∈ {active, running, idle}`, or `state === "error"` / `paused`+`heartbeat-model-unavailable` with retry budget remaining
 *
 * Any other state, or any ephemeral/task-worker agent, clears the timer.
 * State changes and heartbeat config updates are observed via AgentStore
 * lifecycle events, while callers can still explicitly register existing
 * agents during startup bootstrap.
 *
 * Other config knobs still apply:
 * - `heartbeatIntervalMs`: Timer interval (default 1h)
 * - `maxConcurrentRuns`: Skip tick if agent already has an active run
 */
type HeartbeatTimerRepairMetadata = {
  repairedAt?: string;
  staleAtRepair?: boolean;
  staleRepairReason?: string;
  consecutiveNonAdvancingRearms?: number;
  nonAdvancingEscalated?: boolean;
};

function readHeartbeatTimerRepairMetadata(agent: Agent): HeartbeatTimerRepairMetadata {
  const metadata = (agent.metadata ?? {}) as Record<string, unknown>;
  const raw = metadata.heartbeatTimerRepair;
  if (!raw || typeof raw !== "object") {
    return {};
  }
  const candidate = raw as Record<string, unknown>;
  return {
    repairedAt: typeof candidate.repairedAt === "string" ? candidate.repairedAt : undefined,
    staleAtRepair: typeof candidate.staleAtRepair === "boolean" ? candidate.staleAtRepair : undefined,
    staleRepairReason: typeof candidate.staleRepairReason === "string" ? candidate.staleRepairReason : undefined,
    consecutiveNonAdvancingRearms: typeof candidate.consecutiveNonAdvancingRearms === "number" ? candidate.consecutiveNonAdvancingRearms : undefined,
    nonAdvancingEscalated: typeof candidate.nonAdvancingEscalated === "boolean" ? candidate.nonAdvancingEscalated : undefined,
  };
}

type PendingAssignment = {
  taskId: string;
  triggeringCommentIds?: string[];
  triggeringCommentType?: "steering" | "task" | "pr";
  budgetStatus?: AgentBudgetStatus;
};

/*
FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
Which arm of the assignment lane asked the suppression question. A fixed enum, never free text: the two
arms fail differently in the field — the immediate arm needs a fresh `agent:assigned` event, the drain arm
needs only a run-completion edge — so the 2026-09-29 storm could only be carried by the drain arm. An
operator reading one `agent:assignment-wake-suppressed` row must be able to tell them apart without
re-deriving the call stack.
*/
type AssignmentWakeArm = "immediate" | "drain";

/*
The audit ledger's episode key. One helper rather than two interpolated copies: a key written one way by the
recorder and read another way by the delivery path would either re-announce a closed episode or swallow a new
one, and the bug would show up only as a wrong row count. Built from ids and the delta digest only, so the
key itself carries no prose and stays a legal identifier.
*/
function assignmentWakeEpisodeKey(delta: AssignmentWakeDelta, signature: string): string {
  return `${delta.agentId}:${delta.taskId}:${signature}`;
}

/*
FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268):
The wake gate now also answers the idle-ladder question, so it takes the tick's effective interval as
context. That keeps the ladder's base equal to the timer period the scheduler is actually running (a
heartbeatMultiplier then stretches both together), instead of the ladder silently measuring against an
interval nobody schedules. Both wiring sites forward the context; neither constructs the decision, so
neither can drift from the other.
*/
export type TimerWakeContext = { intervalMs?: number };
export type TimerWakeDecision = { suppress: boolean; reason?: string; fresherSignal?: WakeSignalKind };

export class HeartbeatTriggerScheduler {
  private store: AgentStore;
  private callback: TriggerCallback;
  private taskStore?: TaskStore;
  private shouldSuppressTimerWake?: (agent: Agent, context?: TimerWakeContext) => Promise<TimerWakeDecision>;
  /**
   * FNXC:HeartbeatTerminalBoundary 2026-11-20-01:50 (RUFU-783): see the constructor option. A stale-run
   * reclaim is a terminal act against a run this very process may still be streaming into, and neither the
   * persisted badge nor the row's age can tell the two apart.
   */
  private hasInProcessHeartbeatSession: (agentId: string, runId: string) => boolean;
  /**
   * FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119): see the constructor option. Lane-scoped, not
   * run-scoped, and that distinction is the whole card: with the row closed at the accepted
   * `fn_heartbeat_done` there is no runId left for `hasInProcessHeartbeatSession` to compare, so a guard
   * built on the run-scoped witness is unreachable in exactly the window it would need to answer.
   */
  private hasLiveHeartbeatSession: (agentId: string, exceptRunId?: string) => boolean;
  /**
   * FNXC:HeartbeatRunOwnership 2026-11-11-00:07: decides whether THIS process may close a persisted
   * run. A run owned by another live Fusion host is not an orphan, and reaping it is what made two
   * hosts on one database fight over every agent (see the module's own note).
   */
  private classifyRunOwner: (run: AgentHeartbeatRun) => HeartbeatRunOwnerVerdict;
  private runClosures?: Pick<HeartbeatMonitor, "hasPendingRunClosure" | "drainPendingRunClosure">;
  private timers: Map<string, AgentTimer> = new Map();
  private errorRecoveryLimit = MAX_HEARTBEAT_ERROR_RECOVERY_ATTEMPTS;
  private pendingAssignments: Map<string, PendingAssignment> = new Map();
  /*
  FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
  The last assignment wake ACTUALLY DELIVERED per agent, keyed by agent id. `pendingAssignments` records
  what the lane owes; this records what it paid, which is the half that makes a repeat detectable. Without
  it the assignment lane is the only wake class with no memory of its own deliveries: steering comments
  dedupe through `commentId`, in-flight duplicate wakes dedupe through the goal claim (RUFU-260), and
  unread messages dedupe through read-marking (RUFU-348) — but a wake that already ran, exited as a no-op,
  and released its claim looked brand new to every later arrival, so the identical delta re-fired 109 times
  in 18 minutes on 2026-09-29 while the agent correctly no-op'd each time.

  Per-agent rather than per-(agent, task): the goal identity is inside the signature, and an agent can only
  be bound to one card, so one slot per agent cannot hide a pending goal. It also cannot leak.
  */
  private assignmentWakeHistory: Map<string, AssignmentWakeRecord> = new Map();
  /*
  Bounded per-episode audit ledger for suppressed assignment wakes, keyed by (agent, goal, delta).
  Same prior art as `laneCapabilityDeclineAuditAt` (a cooldown map with an eviction floor): the FIRST
  suppression of an episode always writes its row — nothing is ever suppressed silently — while 50 polls
  of the same unchanged delta announce once instead of flooding the audit store. `suppressedCount` is what
  makes the collapsed row still honest about how many arrivals it stood for.
  */
  private assignmentWakeSuppressionAudit: Map<string, { emittedAtMs: number; suppressedCount: number }> = new Map();
  private registrationEpochs: Map<string, number> = new Map();
  /*
   * FNXC:AgentHeartbeat 2026-07-17-18:15:
   * Per-ARM identity for timer callbacks. Each applyTimerRegistration call takes
   * the next `timerArmSeq` value and records it as the agent's current arm. Timer
   * callbacks carry their armId; onTimerTick rejects a tick whose armId is no
   * longer current, and a phase-alignment timeout only transitions to its steady
   * interval while its arm is still current. This is finer-grained than
   * `registrationEpochs` (bumped once per registerAgent): the base arm and the
   * async settings-multiplier re-arm share a single epoch, so only a per-arm id
   * can distinguish a superseded base arm from the live multiplier arm.
   */
  private timerArmSeq = 0;
  private currentTimerArm: Map<string, number> = new Map();
  private running = false;
  private assignedListener: ((agent: import("@fusion/core").Agent, taskId: string) => void) | null = null;
  /*
  FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
  TaskStore subscription that keeps a deferred (`pendingAssignments`) wake honest. A wake parked
  because the agent was busy encodes a goal — "you own this card" — that a transfer can invalidate
  while it waits. Without this listener the stale wake re-fires on the next run-completion edge and
  the previous owner opens a session for a card it no longer owns (the RUFU-260 double-worktree
  signature). The same event also carries the NEW owner, so the handoff wakes them here instead of
  waiting for an unrelated timer tick — but only after the previous owner's work has stopped, which
  the acquisition-side disposal barrier inside `executeHeartbeat` enforces.
  */
  private assigneeChangeListener: ((event: import("@fusion/core").TaskAssigneeChangedEvent) => void) | null = null;
  private createdListener: ((agent: import("@fusion/core").Agent) => void) | null = null;
  private updatedListener: ((agent: import("@fusion/core").Agent) => void) | null = null;
  private configRevisionListener: ((agentId: string, revision: AgentConfigRevision) => void) | null = null;
  private deletedListener: ((agentId: string) => void) | null = null;
  private isTaskExecuting?: (taskId: string) => boolean;
  /** Column-agent principal alignment (plan U5, R6). True when the agent is the
   *  EFFECTIVE column-agent principal of some currently-executing task — i.e. an
   *  override/defer-bound column staffs it, even though the agent is not that task's
   *  `assignedAgentId`. The reverse-direction parallel-execution guards consult this
   *  in addition to `isTaskExecuting(agent.taskId)` so an `allowParallelExecution=false`
   *  column agent does not heartbeat concurrently with its own override session.
   *  Absent (legacy/no executor wiring) → treated as never effectively executing. */
  private isAgentEffectivelyExecuting?: (agentId: string) => boolean;
  private timerAuditIntervalHandle: ReturnType<typeof setInterval> | null = null;
  private timerAuditWatchdogHandle: ReturnType<typeof setInterval> | null = null;
  private lastAuditRanAtMs = 0;
  private nonAdvancingRearmState: Map<string, { lastHeartbeatAt: string | null; count: number }> = new Map();
  /*
   * FNXC:AgentHeartbeat 2026-07-17-15:40:
   * Wall-clock (ms) of the last moment we had positive evidence each agent's
   * CURRENT timer is alive: stamped both when the timer is (re-)armed
   * (applyTimerRegistration) and every time it PHYSICALLY FIRES (onTimerTick
   * entered), independent of whether that tick actually delivered a heartbeat.
   * The zombie-timer audit must key liveness off "is the interval firing" — NOT
   * off `lastHeartbeatAt` (which only advances on a successful "ok" delivery).
   * A timer whose delivery is intentionally skipped or no-op'd
   * (over-budget, engine/global pause, idle-skip, no-assignment idle-agent runs)
   * leaves `lastHeartbeatAt` frozen while the interval keeps firing perfectly.
   * Keying zombie detection off `lastHeartbeatAt` misclassified those live
   * timers as dead, re-armed them every 60s forever, and emitted escalating
   * `heartbeat-rearm-nonadvancing-escalated` warnings that could never recover
   * anything (re-arming a live timer is a no-op). This map lets the audit tell a
   * genuinely dead interval (no fire within the stale window) apart from a live
   * timer whose delivery is being skipped, and only re-arm the former.
   */
  private lastTimerFireAtMs: Map<string, number> = new Map();
  /*
   * FNXC:ReportsHealth 2026-11-18-17:15 (RUFU-716 remediation):
   * Agents whose `metadata` the scheduler itself is writing, for the duration of that one write.
   *
   * Why this exists: the withheld-delivery row is written through `store.updateAgent`, and the core
   * agent store emits `agent:updated` for every `updateAgent` — which lands right back in
   * `syncTimerForAgent`, whose FN-7718 force-re-arm gate reads DELIVERY age (`lastHeartbeatAt`).
   * For the lanes this row exists for, delivery age is always past the repair threshold (that is the
   * whole premise), so the scheduler's own observability write would force-clear and re-arm a timer
   * that is physically firing, on its own cadence, forever — the exact registration churn and
   * phantom-warning pattern the 2026-07-17 zombie-audit relief removed one seam later. An
   * observability write must never change dispatch (that is this writer's own contract), so a
   * self-caused `agent:updated` is not treated as evidence about the timer.
   *
   * The set holds only the agent during its own awaited write, and only this caller is skipped:
   * a foreign `agent:updated` (an operator edit, a start/resume transition) still force-re-arms a
   * stale present entry exactly as FN-7718 requires, and a genuinely dead interval is still repaired
   * by the 60s audit, whose own gate keys off `lastTimerFireAtMs` above.
   */
  private schedulerOwnedMetadataWrite: Set<string> = new Set();
  /**
   * FNXC:AgentHeartbeat 2026-07-16-12:00:
   * FN-8184 caches the settings-derived multiplier for syncTimerForAgent,
   * which cannot perform settings I/O but must share repair timing with audit.
   */
  private lastKnownHeartbeatMultiplier = 1;

  private static readonly TIMER_AUDIT_INTERVAL_MS = 60_000;
  private static readonly TIMER_AUDIT_WATCHDOG_INTERVAL_MS = 60_000;
  private static readonly TIMER_AUDIT_WATCHDOG_STALE_MS = HeartbeatTriggerScheduler.TIMER_AUDIT_INTERVAL_MS * 3;
  private static readonly NON_ADVANCING_REARM_ESCALATION_THRESHOLD = 3;
  /*
  FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
  How often one ongoing suppression episode re-announces itself in run-audit. Deliberately the same bound
  as the delivery window: a card whose delta has not changed in one window is either genuinely parked (the
  row already says so) or has changed and will wake normally.
  */
  private static readonly ASSIGNMENT_WAKE_SUPPRESSION_AUDIT_FLOOR_MS = ASSIGNMENT_WAKE_SUPPRESSION_WINDOW_MS;
  private static readonly DEFAULT_REPAIR_STALE_MULTIPLIER = 2;
  private static readonly DEFAULT_HEARTBEAT_TIMEOUT_MS = 60_000;

  constructor(store: AgentStore, callback: TriggerCallback, taskStore?: TaskStore, options?: {
    isTaskExecuting?: (taskId: string) => boolean;
    isAgentEffectivelyExecuting?: (agentId: string) => boolean;
    shouldSuppressTimerWake?: (agent: Agent, context?: TimerWakeContext) => Promise<TimerWakeDecision>;
    /** FNXC:HeartbeatRunOwnership 2026-11-11-00:07: injectable owner classifier (tests only). */
    classifyRunOwner?: (run: AgentHeartbeatRun) => HeartbeatRunOwnerVerdict;
    /** Owner-liveness deps, injected by tests; production takes the real process table. */
    runOwnerDeps?: HeartbeatRunOwnershipDeps;
    /**
     * FNXC:HeartbeatTerminalBoundary 2026-11-20-01:50 (RUFU-783): can THIS process see a run it holds in
     * flight? Production wires this to `HeartbeatMonitor.hasInProcessHeartbeatRun`; tests inject an answer,
     * because a reclaim whose concurrency guarantee cannot be faked has one that cannot be tested. Left
     * unwired it withholds nothing, so `start()` says so — an invisible seam is indistinguishable from no
     * seam, which is the failure mode this program has hit five times.
     */
    hasInProcessHeartbeatSession?: (agentId: string, runId: string) => boolean;
    /**
     * FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119): is this lane busy IN THIS PROCESS, whatever run
     * row it belongs to? The durable row is the cross-process authority and stays the first question, but it
     * stopped being the only one: RUFU-783 closes the row at the accepted `fn_heartbeat_done`, and
     * `settleAgentStateAfterRunClose` says outright that the session which wrote that acknowledgement may
     * still be alive here. A tick or an assignment wake that asks only the row therefore dispatches a second
     * round for an agent that is still running. Production wires this to `HeartbeatMonitor
     * .hasLiveHeartbeatSession`; the answer is never inferred from the row's absence.
     *
     * It refuses wakes and nothing else. The reap and the audit timer re-arm keep asking their own
     * run-scoped question, because a session proves liveness, never health.
     *
     * FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1): the optional second argument is
     * the settling run id — the run whose completion edge is asking. `drainPendingAssignment` passes it so a
     * round never refuses its OWN completion-edge re-fire (the drain would otherwise race the round's ledger
     * release, whose ordering no store-side guard can settle); see the accessor's JSDoc for the shape.
     */
    hasLiveHeartbeatSession?: (agentId: string, exceptRunId?: string) => boolean;
    /*
    /*
    FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
    The monitor's deferred-closure registry, wired by `in-process-runtime`. Unwired in a test the reap simply
    has nothing to drain, which is the pre-RUFU-1196 behavior; the drain path itself is covered by
    `heartbeat-run-closure-deferral.test.ts`.
    */
    runClosures?: Pick<HeartbeatMonitor, "hasPendingRunClosure" | "drainPendingRunClosure">;
  }) {
    this.store = store;
    this.callback = callback;
    this.taskStore = taskStore;
    this.isTaskExecuting = options?.isTaskExecuting;
    this.isAgentEffectivelyExecuting = options?.isAgentEffectivelyExecuting;
    this.shouldSuppressTimerWake = options?.shouldSuppressTimerWake;
    this.hasInProcessHeartbeatSession = options?.hasInProcessHeartbeatSession ?? UNWIRED_IN_PROCESS_SESSION_GUARD;
    this.hasLiveHeartbeatSession = options?.hasLiveHeartbeatSession ?? UNWIRED_LIVE_SESSION_ADMISSION;
    this.classifyRunOwner = options?.classifyRunOwner
      ?? ((run) => classifyHeartbeatRunOwner(run, options?.runOwnerDeps));
    /*
    FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4): see the constructor option. */
    this.runClosures = options?.runClosures;

  }

  /**
   * Start the scheduler. Enables assignment watching.
   * Existing agents still need one startup bootstrap pass via registerAgent().
   */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.lastAuditRanAtMs = Date.now();
    this.watchAssignments();
    this.watchAgentLifecycle();
    if (this.hasInProcessHeartbeatSession === UNWIRED_IN_PROCESS_SESSION_GUARD) {
      heartbeatLog.warn(
        "Heartbeat stale-run concurrency guard unwired reason=no-in-process-session-predicate a reclaim here cannot see a run this process is holding; pass hasInProcessHeartbeatSession",
      );
    }
    /*
    FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P2): the admission sentinel announces
    itself for the reason the card's own wiring test states out loud — a source scan covers the construction
    site that exists TODAY, and a site added later would ship the second-round defect with a green gate
    suite and no runtime signal. One warn per start(), the same cost the reclaim sentinel already accepted.
    */
    if (this.hasLiveHeartbeatSession === UNWIRED_LIVE_SESSION_ADMISSION) {
      heartbeatLog.warn(
        "Heartbeat lane admission unwired reason=no-live-session-predicate a tick here cannot see a session this process is holding after the done boundary closed the row; pass hasLiveHeartbeatSession",
      );
    }
    void this.auditTimerRegistrations("start");
    this.armTimerAuditInterval();
    this.armTimerAuditWatchdog();
    heartbeatLog.log("HeartbeatTriggerScheduler started");
  }

  private armTimerAuditInterval(): void {
    if (this.timerAuditIntervalHandle) {
      clearInterval(this.timerAuditIntervalHandle);
      this.timerAuditIntervalHandle = null;
    }
    if (!this.running) {
      return;
    }
    this.timerAuditIntervalHandle = setInterval(() => {
      void this.auditTimerRegistrations("interval");
    }, HeartbeatTriggerScheduler.TIMER_AUDIT_INTERVAL_MS);
  }

  private armTimerAuditWatchdog(): void {
    if (this.timerAuditWatchdogHandle) {
      clearInterval(this.timerAuditWatchdogHandle);
      this.timerAuditWatchdogHandle = null;
    }
    if (!this.running) {
      return;
    }
    /*
     * FNXC:AgentHeartbeat 2026-07-13-07:38:
     * FN-7939 — FN-7645's per-agent zombie-timer repair and FN-7718's stop/start invalidation depend on the 60s audit setInterval, but that auditor is itself a live timer that can silently stop firing. Supervise the auditor with an independent liveness timer so a stalled audit driver is re-armed inside a bounded window instead of leaving active agents unrepaired for hours (observed: 62,348s with a timer entry still present).
     */
    this.timerAuditWatchdogHandle = setInterval(() => {
      void this.checkTimerAuditLiveness();
    }, HeartbeatTriggerScheduler.TIMER_AUDIT_WATCHDOG_INTERVAL_MS);
  }

  private async checkTimerAuditLiveness(): Promise<void> {
    if (!this.running) {
      return;
    }
    const now = Date.now();
    const elapsedMs = this.lastAuditRanAtMs > 0 ? now - this.lastAuditRanAtMs : Number.POSITIVE_INFINITY;
    if (elapsedMs <= HeartbeatTriggerScheduler.TIMER_AUDIT_WATCHDOG_STALE_MS) {
      return;
    }
    heartbeatLog.warn(
      `Heartbeat timer audit watchdog re-armed stalled auditor reason=heartbeat-audit-watchdog-rearmed elapsedMs=${elapsedMs} thresholdMs=${HeartbeatTriggerScheduler.TIMER_AUDIT_WATCHDOG_STALE_MS}`,
    );
    this.armTimerAuditInterval();
    await this.auditTimerRegistrations("interval");
  }

  /**
   * Stop the scheduler and clear all timers.
   */
  stop(): void {
    if (!this.running) return;
    this.running = false;

    // Unwatch assignments
    this.unwatchAssignments();
    this.unwatchAgentLifecycle();

    // Clear all timers (mix of phase-alignment timeouts and steady intervals).
    for (const [agentId, timer] of this.timers) {
      if (timer.kind === "timeout") {
        clearTimeout(timer.handle as unknown as ReturnType<typeof setTimeout>);
      } else {
        clearInterval(timer.handle);
      }
      heartbeatLog.log(`Cleared timer for ${agentId}`);
    }
    this.timers.clear();

    if (this.timerAuditIntervalHandle) {
      clearInterval(this.timerAuditIntervalHandle);
      this.timerAuditIntervalHandle = null;
    }
    if (this.timerAuditWatchdogHandle) {
      clearInterval(this.timerAuditWatchdogHandle);
      this.timerAuditWatchdogHandle = null;
    }
    this.lastAuditRanAtMs = 0;
    this.nonAdvancingRearmState.clear();
    // FNXC:AgentHeartbeat 2026-07-17-15:40: clear fire-liveness markers on stop so
    // a subsequent start()/re-registration re-derives liveness from real ticks.
    this.lastTimerFireAtMs.clear();
    // FNXC:AgentHeartbeat 2026-07-17-18:15: clear per-arm ids so any callback
    // that outlives stop() is rejected by onTimerTick's arm guard.
    this.currentTimerArm.clear();

    heartbeatLog.log("HeartbeatTriggerScheduler stopped");
  }

  /**
   * Check if the scheduler is running.
   */
  isActive(): boolean {
    return this.running;
  }

  /** Default heartbeat interval when not explicitly configured (3600 seconds / 1 hour) */
  private static readonly DEFAULT_HEARTBEAT_INTERVAL_MS = DEFAULT_HEARTBEAT_INTERVAL_MS;

  /**
   * Register an agent for timer-based heartbeat triggers.
   *
   * The first fire is phase-aligned to `options.lastHeartbeatAt + intervalMs`
   * when supplied. This means a process restart resumes each agent's
   * existing schedule rather than waiting up to a full interval before the
   * first tick — the previous behavior caused agents on long intervals
   * (e.g. 1h) to appear "overdue" in the UI for nearly a full interval after
   * every dashboard restart even though nothing was actually wrong with them.
   *
   * @param agentId - The agent ID
   * @param config - Per-agent heartbeat config
   * @param options - Optional registration context (e.g., lastHeartbeatAt)
   */
  registerAgent(agentId: string, config: AgentHeartbeatConfig, options?: RegisterAgentOptions): void {
    if (config.enabled === false) {
      this.unregisterAgent(agentId);
      return;
    }

    // Apply default interval if not explicitly configured
    // This ensures agents with heartbeat monitoring enabled but no explicit interval
    // still get periodic timer triggers (matching HeartbeatMonitor constructor default)
    let rawIntervalMs = config.heartbeatIntervalMs;
    let usingDefaultInterval = false;
    if (!rawIntervalMs || typeof rawIntervalMs !== "number" || !Number.isFinite(rawIntervalMs) || rawIntervalMs <= 0) {
      rawIntervalMs = HeartbeatTriggerScheduler.DEFAULT_HEARTBEAT_INTERVAL_MS;
      usingDefaultInterval = true;
    }

    const intervalMs = Math.max(1000, Math.round(rawIntervalMs));
    const registrationEpoch = (this.registrationEpochs.get(agentId) ?? 0) + 1;
    this.registrationEpochs.set(agentId, registrationEpoch);

    const lastHeartbeatAt = options?.lastHeartbeatAt ?? null;

    // Register immediately with multiplier=1 so agents don't wait for async settings I/O.
    this.applyTimerRegistration(agentId, intervalMs, 1, usingDefaultInterval, lastHeartbeatAt);

    // If project settings are available, refresh registration with the current multiplier.
    if (this.taskStore && typeof (this.taskStore as { getSettings?: () => Promise<Settings> }).getSettings === "function") {
      void this.applyProjectMultiplierRegistration(agentId, intervalMs, usingDefaultInterval, registrationEpoch, lastHeartbeatAt);
    }
  }

  private async applyProjectMultiplierRegistration(
    agentId: string,
    baseIntervalMs: number,
    usingDefaultInterval: boolean,
    expectedEpoch: number,
    lastHeartbeatAt: string | null,
  ): Promise<void> {
    let multiplier = 1;

    try {
      const settings = await getHeartbeatMemorySettings(this.taskStore!);
      multiplier = HeartbeatTriggerScheduler.resolveHeartbeatMultiplier(settings?.heartbeatMultiplier);
    } catch (settingsErr) {
      heartbeatLog.warn(
        `Failed to read heartbeatMultiplier for ${agentId}: ${settingsErr instanceof Error ? settingsErr.message : String(settingsErr)} — using 1x`,
      );
      multiplier = 1;
    }

    this.lastKnownHeartbeatMultiplier = multiplier;

    // Guard against stale async completions after subsequent register/unregister calls.
    if (this.registrationEpochs.get(agentId) !== expectedEpoch) {
      return;
    }

    this.applyTimerRegistration(agentId, baseIntervalMs, multiplier, usingDefaultInterval, lastHeartbeatAt);
  }

  /**
   * Compute the delay until the agent's next scheduled fire, given when it
   * last heartbeat. When `lastHeartbeatAt` is missing or unparseable, falls
   * back to a full-interval delay (matching the original behavior for
   * agents that have never ticked). When the next fire is already overdue,
   * returns a small randomized jitter to spread thundering herds at boot.
   */
  private static computeInitialDelayMs(
    intervalMs: number,
    lastHeartbeatAt: string | null,
    now: number = Date.now(),
  ): number {
    if (!lastHeartbeatAt) {
      return intervalMs;
    }
    const lastMs = Date.parse(lastHeartbeatAt);
    if (!Number.isFinite(lastMs)) {
      return intervalMs;
    }
    const remaining = lastMs + intervalMs - now;
    if (remaining <= 0) {
      return Math.floor(Math.random() * OVERDUE_FIRE_JITTER_MS);
    }
    return Math.min(remaining, intervalMs);
  }

  private applyTimerRegistration(
    agentId: string,
    baseIntervalMs: number,
    multiplier: number,
    usingDefaultInterval: boolean,
    lastHeartbeatAt: string | null,
  ): void {
    const effectiveIntervalMs = computeEffectiveIntervalMs(baseIntervalMs, multiplier);
    const initialDelayMs = HeartbeatTriggerScheduler.computeInitialDelayMs(
      effectiveIntervalMs,
      lastHeartbeatAt,
    );

    this.clearAgentTimer(agentId);

    /*
     * FNXC:AgentHeartbeat 2026-07-17-18:15:
     * Take this arm's unique identity and record it as the agent's current arm.
     * Every callback this arm schedules carries `armId`. onTimerTick rejects a
     * tick whose armId is no longer current (a superseded timer's already-queued
     * callback can then neither dispatch NOR record liveness for the replacement),
     * and the phase-alignment timeout below only transitions to its steady
     * interval while its arm is still current — otherwise a superseded timeout
     * would install an untracked interval over the live replacement in
     * `this.timers` and leak a duplicate-firing timer.
     */
    const armId = ++this.timerArmSeq;
    this.currentTimerArm.set(agentId, armId);

    /*
     * FNXC:AgentHeartbeat 2026-07-17-16:30:
     * Anchor the fire-liveness marker to the CURRENT timer at arm time. Arming a
     * fresh timer is itself positive evidence of liveness (setInterval/setTimeout
     * always schedule), so a just-registered timer is not a zombie even before
     * its first tick. Critically, re-stamping here OVERWRITES any marker left by
     * the previous timer: without this, a fire recorded under an old (shorter)
     * interval could vouch for a replacement timer against the new (larger) stale
     * window after an interval increase, masking a dead replacement until that
     * inflated window expired. Re-stamping restarts the staleness clock at every
     * (re-)registration, so liveness is only ever proven by the current timer.
     */
    this.lastTimerFireAtMs.set(agentId, Date.now());

    const armSteadyInterval = () => {
      // The setTimeout fired and was consumed; replace it with the long-lived
      // setInterval that drives every subsequent tick. Use the same
      // effectiveIntervalMs so the cadence remains correct.
      const intervalHandle = setInterval(() => {
        void this.onTimerTick(agentId, effectiveIntervalMs, armId);
      }, effectiveIntervalMs);
      this.timers.set(agentId, {
        intervalMs: effectiveIntervalMs,
        kind: "interval",
        handle: intervalHandle,
      });
    };

    if (initialDelayMs >= effectiveIntervalMs) {
      // No phase-shift needed (agent has never ticked, or the saved
      // lastHeartbeatAt is somehow in the future). Skip the timeout hop and
      // arm the steady-state interval directly so the behavior matches the
      // pre-phase-alignment scheduler.
      armSteadyInterval();
    } else {
      const timeoutHandle = setTimeout(() => {
        // Fire the overdue/phase-aligned tick first, then transition to the
        // steady cadence. The tick itself is armId-guarded inside onTimerTick.
        void this.onTimerTick(agentId, effectiveIntervalMs, armId);
        // FNXC:AgentHeartbeat 2026-07-17-18:15: only install the steady interval
        // if THIS arm is still current. A superseded timeout (its arm replaced by
        // a re-registration or the settings-multiplier re-arm) must not overwrite
        // the live replacement in this.timers, which would leak an untracked,
        // duplicate-firing interval that later clearAgentTimer never reaches.
        if (this.currentTimerArm.get(agentId) === armId) {
          armSteadyInterval();
        }
      }, initialDelayMs);
      this.timers.set(agentId, {
        intervalMs: effectiveIntervalMs,
        kind: "timeout",
        handle: timeoutHandle as unknown as ReturnType<typeof setInterval>,
      });
    }

    const phaseSuffix = lastHeartbeatAt
      ? `, first fire in ${initialDelayMs}ms (phase-aligned to lastHeartbeatAt)`
      : "";

    if (multiplier !== 1) {
      heartbeatLog.log(
        `Registered timer for ${agentId} (every ${baseIntervalMs}ms, multiplier ${multiplier} → ${effectiveIntervalMs}ms effective${phaseSuffix})`,
      );
      return;
    }

    heartbeatLog.log(
      usingDefaultInterval
        ? `Registered timer for ${agentId} (every ${effectiveIntervalMs}ms, default interval${phaseSuffix})`
        : `Registered timer for ${agentId} (every ${effectiveIntervalMs}ms${phaseSuffix})`,
    );
  }

  private clearAgentTimer(agentId: string): void {
    const timer = this.timers.get(agentId);
    if (!timer) {
      return;
    }
    // Both kinds share the same opaque handle type at runtime, but we route
    // through the matching clear function for clarity and to satisfy strict
    // type narrowing on platforms that distinguish the two.
    if (timer.kind === "timeout") {
      clearTimeout(timer.handle as unknown as ReturnType<typeof setTimeout>);
    } else {
      clearInterval(timer.handle);
    }
    this.timers.delete(agentId);
  }

  private static resolveHeartbeatMultiplier(rawMultiplier: unknown): number {
    return resolveHeartbeatMultiplier(rawMultiplier);
  }

  /**
   * Unregister an agent, clearing its timer.
   * @param agentId - The agent ID
   */
  unregisterAgent(agentId: string): void {
    this.registrationEpochs.set(agentId, (this.registrationEpochs.get(agentId) ?? 0) + 1);
    this.pendingAssignments.delete(agentId);
    this.nonAdvancingRearmState.delete(agentId);
    // FNXC:AgentHeartbeat 2026-07-17-15:40: drop the fire-liveness marker so it
    // cannot leak for deleted agents and a later re-registration starts fresh.
    this.lastTimerFireAtMs.delete(agentId);
    // FNXC:AgentHeartbeat 2026-07-17-18:15: clear the current-arm id so any
    // in-flight callback from this agent's last arm is rejected by onTimerTick.
    this.currentTimerArm.delete(agentId);
    /*
    FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
    A deregistered agent's delivery memory must die with its registration, exactly like `pendingAssignments`
    and `lastTimerFireAtMs` above: a re-registered (or re-transferred) agent starts cold and always gets its
    first wake. No entry may survive for an agent this scheduler no longer ticks.
    */
    this.clearAssignmentWakeRecord(agentId);
    if (this.timers.has(agentId)) {
      this.clearAgentTimer(agentId);
      heartbeatLog.log(`Unregistered timer for ${agentId}`);
    }
  }

  /**
   * Get the set of currently registered agent IDs.
   * Useful for testing.
   */
  getRegisteredAgents(): string[] {
    return Array.from(this.timers.keys());
  }

  /**
   * Subscribe to agent:assigned events on the AgentStore.
   * When a task is assigned to an agent, the trigger callback fires
   * with source "assignment" and the task ID in the context.
   */
  watchAssignments(): void {
    if (this.assignedListener) return; // Already watching

    this.assignedListener = (agent, taskId) => {
      void this.fireAssignmentTrigger(agent, taskId);
    };

    this.store.on("agent:assigned", this.assignedListener);
    heartbeatLog.log("Watching agent:assigned events");

    /*
    FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
    The handoff side of the same event. Guarded on `taskStore` because the scheduler is constructible
    with only an AgentStore (tests, standalone runtimes); without the task board there is no card to
    re-check, so the wake provenance stays as it was before this task.
    */
    const taskEvents = this.taskEventSurface();
    if (taskEvents && !this.assigneeChangeListener) {
      this.assigneeChangeListener = (event) => {
        void this.onTaskAssigneeChanged(event);
      };
      taskEvents.on("task:assignee-changed", this.assigneeChangeListener);
      heartbeatLog.log("Watching task:assignee-changed events");
    }
  }

  /*
  FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
  The TaskStore event surface, probed rather than assumed. The assignment-wake subscription is an
  enhancement layered on a scheduler whose timer lane is critical infrastructure: hosts that hand the
  scheduler a task-store view without `on`/`off` must keep their timers, they just lose the
  event-driven pruning (the drain-time re-read still catches a transferred card). This is the same
  capability-probe convention the graph uses for optional TaskStore seams.
  */
  private taskEventSurface(): Pick<EventEmitter, "on" | "off"> | undefined {
    const store = this.taskStore as unknown as { on?: unknown; off?: unknown } | undefined;
    if (!store) return undefined;
    if (typeof store.on !== "function" || typeof store.off !== "function") {
      heartbeatLog.debug("TaskStore has no event surface; assignee-change wake pruning relies on drain-time revalidation");
      return undefined;
    }
    return store as unknown as Pick<EventEmitter, "on" | "off">;
  }

  /*
  FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
  True when this arrival must NOT start a session, because the identical delta was already delivered to
  this agent inside the window. Shared by both delivery arms so the two cannot disagree about what
  "nothing changed" means; it never records anything, so a withheld wake leaves the marker pointing at the
  delivery that actually happened.
  */
  private async withholdUnchangedAssignmentWake(
    agentId: string,
    delta: AssignmentWakeDelta,
    arm: AssignmentWakeArm,
  ): Promise<boolean> {
    const nowMs = Date.now();
    const prior = this.assignmentWakeHistory.get(agentId) ?? null;
    if (!isAssignmentWakeSuppressed({ prior, delta, nowMs, windowMs: ASSIGNMENT_WAKE_SUPPRESSION_WINDOW_MS })) {
      return false;
    }
    const signature = buildAssignmentWakeSignature(delta);

    /*
    This is the ONLY suppression authority on the lane and it is called from both arms, immediately before
    the callback on each. The neighboring guard outcomes are deliberately NOT its business: `!isTickableState`,
    global/engine pause, and a new active run all PRESERVE the pending wake (a defer that will be honoured
    later), and budget exhaustion / a missing agent CLEAR it (terminal ineligibility). Those are eligibility
    verdicts about a wake still owed; this one is a verdict about a wake already paid for.
    */
    // The predicate fails open without a prior delivery, so a suppression always has one to name.
    if (prior) {
      heartbeatLog.debug(`Assignment wake withheld for ${agentId} (task: ${delta.taskId}, arm: ${arm}): identical delta delivered ${Math.round((nowMs - prior.firedAtMs) / 1000)}s ago`);
      await this.auditAssignmentWakeSuppressed(agentId, delta, signature, prior, arm, nowMs);
    }
    return true;
  }

  /**
   * Record the delta of a wake that was actually delivered, so the next identical arrival is measurable
   * against it. Called only on the delivery path and only for the delivered (agent, goal) pair — a wake
   * that was skipped, preserved, or withheld must not advance the marker, or a lane that delivered nothing
   * would start claiming it did.
   */
  private recordAssignmentWakeDelivery(delta: AssignmentWakeDelta): void {
    const signature = buildAssignmentWakeSignature(delta);
    this.assignmentWakeHistory.set(delta.agentId, { taskId: delta.taskId, signature, firedAtMs: Date.now() });
    // A delivery ends the suppression episode it may have followed, so a later episode announces again.
    this.assignmentWakeSuppressionAudit.delete(assignmentWakeEpisodeKey(delta, signature));
  }

  /**
   * One run-audit row per suppression EPISODE (never zero, never one per poll), through the mandatory
   * FN-9175 bounded seam so an absent, throwing, or hanging sink cannot alter dispatch — a telemetry
   * failure must never turn into the wake storm it is reporting.
   */
  private async auditAssignmentWakeSuppressed(
    agentId: string,
    delta: AssignmentWakeDelta,
    signature: string,
    prior: AssignmentWakeRecord,
    arm: AssignmentWakeArm,
    nowMs: number,
  ): Promise<void> {
    const key = assignmentWakeEpisodeKey(delta, signature);
    const episode = this.assignmentWakeSuppressionAudit.get(key);
    const due = !episode || nowMs - episode.emittedAtMs >= HeartbeatTriggerScheduler.ASSIGNMENT_WAKE_SUPPRESSION_AUDIT_FLOOR_MS;
    const suppressedCount = (episode?.suppressedCount ?? 0) + 1;
    this.assignmentWakeSuppressionAudit.set(key, {
      emittedAtMs: episode && !due ? episode.emittedAtMs : nowMs,
      suppressedCount,
    });
    if (this.assignmentWakeSuppressionAudit.size > 512) {
      for (const oldestKey of [...this.assignmentWakeSuppressionAudit.keys()].slice(0, 256)) {
        this.assignmentWakeSuppressionAudit.delete(oldestKey);
      }
    }
    if (!due) return;

    await emitBoundedRunAudit(this.taskStore, {
      taskId: delta.taskId,
      agentId,
      runId: `assignment-wake-suppressed:${agentId}:${delta.taskId}`,
      domain: "database",
      mutationType: "agent:assignment-wake-suppressed",
      target: delta.taskId,
      // ids / counts / fixed enums only: comment ids, task titles, prompt text, and the delta body never enter run-audit.
      metadata: {
        outcome: "unchanged-delta",
        taskId: delta.taskId,
        arm,
        priorFiredAt: new Date(prior.firedAtMs).toISOString(),
        suppressedCount,
      },
    });
  }

  /** Drop one agent's assignment-wake delivery memory and any open suppression episode (deregistration, transfer, unwatch). */
  private clearAssignmentWakeRecord(agentId: string): void {
    this.assignmentWakeHistory.delete(agentId);
    this.clearAssignmentWakeEpisodes(agentId);
  }

  /** Drop every suppression episode belonging to one agent (deregistration, transfer, unwatch). */
  private clearAssignmentWakeEpisodes(agentId: string): void {
    const prefix = `${agentId}:`;
    for (const key of Array.from(this.assignmentWakeSuppressionAudit.keys())) {
      if (key.startsWith(prefix)) this.assignmentWakeSuppressionAudit.delete(key);
    }
  }

  /*
  FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
  The single assignment-wake body, reached from `agent:assigned` AND from a transfer that names a new
  owner. Sharing one body is deliberate: the new owner must clear exactly the same gates the direct
  assignment clears (managed, enabled, active run → defer, parallel-execution, budget, steering
  comments), so a handoff can neither skip a guard nor invent a second wake path.
  */
  private async fireAssignmentTrigger(agent: import("@fusion/core").Agent, taskId: string): Promise<void> {
    if (!this.running) return;

    {
      try {
        if (!isHeartbeatManaged(agent)) {
          /*
          FNXC:EngineDiagnostics 2026-08-03-05:54:
          Ephemeral/internal, disabled, and active-run skips are expected guard outcomes on
          assignment events — not operator-actionable. Mirror timer-tick skip gates (debug).
          */
          heartbeatLog.debug(`Assignment trigger skipped for ${agent.id} (ephemeral/internal)`);
          return;
        }

        const runtimeConfig = (agent.runtimeConfig ?? {}) as { enabled?: boolean; allowParallelExecution?: boolean };
        if (runtimeConfig.enabled === false) {
          heartbeatLog.debug(`Assignment trigger skipped for ${agent.id} (disabled)`);
          return;
        }

        // Guard: skip if agent already has an active run. Preserve this
        // assignment for completion-driven re-fire so it is not stranded by
        // long/idle-skipped timer intervals.
        const activeRun = await this.store.getActiveHeartbeatRun(agent.id);
        if (activeRun) {
          this.pendingAssignments.set(agent.id, { taskId });
          heartbeatLog.debug(`Assignment trigger skipped for ${agent.id} (active run)`);
          return;
        }

        /*
        FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
        Same second question as the timer tick, and the row guard above cannot answer it: an explicit
        assignment event arriving after the done boundary closed the row finds an open lane here while this
        process still holds the session. The wake is PARKED, never dropped — an assignment is owed work, so
        it takes exactly the same `pendingAssignments` refuge the active-run arm uses and re-fires from the
        completion edge that `drainPendingAssignment` serves.

        FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1): that re-fire promise is made
        true by the drain's settling-run exclusion, not assumed: when the live session parked here closes,
        its completion edge drains with its own run id, so its ledger entry cannot refuse the drain it fired.
        */
        if (this.hasLiveHeartbeatSession(agent.id)) {
          this.pendingAssignments.set(agent.id, { taskId });
          heartbeatLog.debug(`Assignment trigger skipped for ${agent.id} (live session in this process)`);
          return;
        }

        // Guard: when parallel execution is disabled, skip if the bound task is
        // actively executing — OR (plan U5, R6, reverse direction) if this agent is
        // the EFFECTIVE column-agent principal of some other actively-executing task
        // it is not assigned to. Without the second check an override-column agent
        // would heartbeat concurrently with its own column-bound session.
        if (
          runtimeConfig.allowParallelExecution === false
          && (this.isTaskExecuting?.(taskId) || this.isAgentEffectivelyExecuting?.(agent.id))
        ) {
          heartbeatLog.debug(`Assignment tick skipped for ${agent.id} (parallel execution disabled, task ${taskId} or column-bound session executing)`);
          return;
        }

        let budgetStatus: AgentBudgetStatus | undefined;
        // Budget governance: block even critical triggers when budget is fully exhausted
        try {
          budgetStatus = await this.store.getBudgetStatus(agent.id);
          if (budgetStatus.isOverBudget) {
            heartbeatLog.log(`Agent ${agent.id} budget exhausted — assignment trigger skipped`);
            return;
          }
        } catch (budgetErr) {
          heartbeatLog.warn(`Assignment trigger budget check failed for ${agent.id}: ${budgetErr instanceof Error ? budgetErr.message : String(budgetErr)} — proceeding without budget check`);
        }

        let triggeringCommentIds: string[] | undefined;
        if (this.taskStore && typeof this.taskStore.getTask === "function") {
          try {
            const [task, recentRuns] = await Promise.all([
              this.taskStore.getTask(taskId),
              this.store.getRecentRuns(agent.id, 1),
            ]);

            const lastRunAt = recentRuns[0]?.startedAt;
            const newSteeringComments = (task.steeringComments ?? []).filter((comment) =>
              !lastRunAt || comment.createdAt > lastRunAt,
            );
            if (newSteeringComments.length > 0) {
              triggeringCommentIds = newSteeringComments.map((comment) => comment.id);
            }
          } catch (error) {
            heartbeatLog.warn(
              `Failed to resolve triggering steering comments for assignment wake (${agent.id}/${taskId}): ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }

        /*
        FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
        Immediate arm. The check sits here — after every eligibility guard and after steering-comment
        resolution — so it sees exactly what the session would have seen: same agent, same goal, same agent
        state, same binding, same comment ids. Anything else (a new steering comment, a different card, a
        rebind, a state transition) is a different delta and wakes instantly, in this same dispatch cycle.
        */
        const delta: AssignmentWakeDelta = {
          agentId: agent.id,
          taskId,
          agentState: agent.state,
          boundTaskId: agent.taskId ?? null,
          triggeringCommentIds,
          triggeringCommentType: triggeringCommentIds?.length ? "steering" : undefined,
        };
        if (await this.withholdUnchangedAssignmentWake(agent.id, delta, "immediate")) {
          return;
        }
        this.recordAssignmentWakeDelivery(delta);

        heartbeatLog.log(`Assignment trigger for ${agent.id} (task: ${taskId})`);
        await this.callback(agent.id, "assignment", {
          taskId,
          wakeReason: "assignment",
          triggerDetail: "task-assigned",
          ...(triggeringCommentIds?.length
            ? {
              triggeringCommentIds,
              triggeringCommentType: "steering" as const,
            }
            : {}),
          ...(budgetStatus && { budgetStatus }),
        });
      } catch (err) {
        heartbeatLog.error(`Assignment trigger error for ${agent.id}: ${err instanceof Error ? err.message : err}`);
      }
    };

  }

  /*
  FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
  React to a transferred card: drop wake goals that are no longer this agent's to run, then wake the
  new owner — but only for a card it can actually execute.

  Ordering guarantees live in `executeHeartbeat`, not here: this listener only *requests* the wake,
  and the requested session waits on the task disposal barrier before it touches a checkout. Keeping
  the wait there means every wake path (timer, message, transfer, drain) inherits it, rather than
  this one call site remembering to.
  */
  private async onTaskAssigneeChanged(event: import("@fusion/core").TaskAssigneeChangedEvent): Promise<void> {
    if (!this.running || !this.taskStore) return;
    const { taskId, previousOwnerId, newOwnerId } = event;

    /*
    FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
    A hand-off in EITHER direction is a deliberate act on the card, and both parties' next wake for it is a
    new fact about ownership rather than a repeat of what they already received. Clearing both named agents'
    delivery records here is what keeps the spec's promise that "a re-transfer can always wake": the RUFU-260
    transfer path re-enters through `fireAssignmentTrigger`, and a record written before the transfer would
    otherwise make the engine deaf to the card coming back for the rest of the window.
    */
    if (previousOwnerId) this.clearAssignmentWakeRecord(previousOwnerId);
    if (newOwnerId && newOwnerId !== previousOwnerId) this.clearAssignmentWakeRecord(newOwnerId);

    for (const [agentId, pending] of Array.from(this.pendingAssignments)) {
      if (pending.taskId !== taskId || newOwnerId === agentId) continue;
      this.pendingAssignments.delete(agentId);
      /*
      FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
      Dropping the owed wake also drops the delivery memory that would suppress its replacement, so the
      agent that is now supposed to act on this card is never held back by a wake it never received.
      */
      this.clearAssignmentWakeRecord(agentId);
      heartbeatLog.log(`Deferred assignment pruned for ${agentId} (task ${taskId} transferred to ${newOwnerId ?? "nobody"})`);
    }

    if (!newOwnerId) return;

    /*
    A transferred card is only actionable when its NEW owner can run it from where it sits. A card
    resting in a review or complete lane needs a verdict, not another implementation session, so it
    must not wake its new assignee at all — that wake would be the same stale-goal shape the pruning
    above removes. This gate is scoped to the transfer path; the legacy `agent:assigned` path keeps
    its pre-existing behavior byte-for-byte.
    */
    const staleReason = await resolveStaleAssignmentWakeReason(this.taskStore, newOwnerId, taskId);
    if (staleReason) {
      heartbeatLog.debug(`Transfer wake withheld for ${newOwnerId} on ${taskId} (${staleReason})`);
      return;
    }

    const agent = await this.store.getAgent(newOwnerId).catch(() => null);
    if (!agent) return;
    await this.fireAssignmentTrigger(agent, taskId);
  }

  /**
   * Re-evaluate and re-fire an assignment trigger that was deferred because
   * the agent already had an active heartbeat run. Transient ineligibility
   * keeps the pending entry so a later completion can retry; terminal
   * ineligibility clears it.
   *
   * FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1): `settlingRunId` names the run
   * whose completion fired this drain (the `onRunCompleted` payload). The lane guard below asks it so the
   * round that just closed cannot refuse the re-fire its own completion edge exists to serve; see the
   * guard's note for the race it removes.
   */
  async drainPendingAssignment(agentId: string, settlingRunId?: string): Promise<void> {
    if (!this.running) return;

    const pending = this.pendingAssignments.get(agentId);
    if (!pending) {
      return;
    }

    try {
      const agent = await this.store.getAgent(agentId);
      if (!agent) {
        this.pendingAssignments.delete(agentId);
        heartbeatLog.log(`Deferred assignment cleared for ${agentId} (agent missing)`);
        return;
      }

      if (!isHeartbeatManaged(agent)) {
        this.pendingAssignments.delete(agentId);
        heartbeatLog.log(`Deferred assignment cleared for ${agentId} (ephemeral/internal)`);
        return;
      }

      const runtimeConfig = (agent.runtimeConfig ?? {}) as { enabled?: boolean; allowParallelExecution?: boolean };
      if (runtimeConfig.enabled === false) {
        this.pendingAssignments.delete(agentId);
        heartbeatLog.log(`Deferred assignment cleared for ${agentId} (disabled)`);
        return;
      }

      if (!isTickableState(agent.state)) {
        heartbeatLog.log(`Deferred assignment preserved for ${agentId} (state=${agent.state})`);
        return;
      }

      const settings = this.taskStore ? await this.taskStore.getSettings() : null;
      if (settings?.globalPause) {
        heartbeatLog.log(`Deferred assignment preserved for ${agentId} (global pause active)`);
        return;
      }
      if (settings?.enginePaused) {
        heartbeatLog.log(`Deferred assignment preserved for ${agentId} (engine paused)`);
        return;
      }

      const activeRun = await this.store.getActiveHeartbeatRun(agentId);
      if (activeRun) {
        heartbeatLog.log(`Deferred assignment preserved for ${agentId} (active run)`);
        return;
      }

      /*
      FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
      The guard the new boundary makes the MOST likely trigger, and the one the original report did not name:
      `onRunCompleted` drains pending assignments at the instant the run closes, so the drain reads a null row
      and would re-fire straight into a session that has not yet released its ledger entry. Returning here —
      before the delta below consumes the entry — is what keeps an owed wake owed: consuming it on a refusal
      would make a lane that is merely busy look like one that was served.

      FNXC:HeartbeatAdmission 2026-12-04-05:35 (RUFU-1119, code-review P1):
      Asked without the settling run id, that guard raced the very round whose completion fired it:
      `completeRun` calls `onRunCompleted` as its LAST statement while the outer round releases the ledger
      only later (finally -> untrackAgent after one awaited recordSelfImprove), so the drain — three store
      round-trips to reach this line — could ask while the finishing round still names the lane, and the
      preserved entry would then wait on a completion edge that already passed. The exclusion settles the
      ordering by identity instead of by timing: an entry naming `settlingRunId` is the round that just
      closed, the drain proceeds, and `withAgentStartLock` keeps the dispatch queued until that round fully
      releases. An entry naming any OTHER run — a next round already tracked, a startRun fence under a
      different id — still preserves the entry, and that refusal now has a arriving remedy: the other
      round's own completion edge drains with ITS id, so the wake is served then, never re-refused by the
      same ledger.
      */
      if (this.hasLiveHeartbeatSession(agentId, settlingRunId)) {
        heartbeatLog.debug(`Deferred assignment preserved for ${agentId} (live session in this process)`);
        return;
      }

      if (
        runtimeConfig.allowParallelExecution === false
        && (this.isTaskExecuting?.(pending.taskId) || this.isAgentEffectivelyExecuting?.(agentId))
      ) {
        heartbeatLog.log(`Deferred assignment preserved for ${agentId} (parallel execution disabled, task ${pending.taskId} or column-bound session executing)`);
        return;
      }

      let budgetStatus: AgentBudgetStatus | undefined = pending.budgetStatus;
      try {
        budgetStatus = await this.store.getBudgetStatus(agentId);
        if (budgetStatus.isOverBudget) {
          this.pendingAssignments.delete(agentId);
          heartbeatLog.log(`Deferred assignment cleared for ${agentId} (budget exhausted)`);
          return;
        }
      } catch (budgetErr) {
        heartbeatLog.warn(`Deferred assignment budget check failed for ${agentId}: ${budgetErr instanceof Error ? budgetErr.message : String(budgetErr)} — proceeding without budget check`);
      }

      /*
      FNXC:AssigneeTransferAtomicity 2026-09-15-05:05 (RUFU-260):
      Last-chance provenance check. The event-side pruning covers transfers this process observed;
      this re-read covers the ones it did not (another process, a direct store write, or a card that
      simply moved lanes while its wake waited). A deferred wake is a claim about the future, so it
      is only honoured against the card as it is NOW.
      */
      if (this.taskStore) {
        const staleReason = await resolveStaleAssignmentWakeReason(this.taskStore, agentId, pending.taskId);
        if (staleReason) {
          this.pendingAssignments.delete(agentId);
          heartbeatLog.log(`Deferred assignment dropped for ${agentId} (task ${pending.taskId} ${staleReason})`);
          return;
        }
      }

      /*
      FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
      Deferred arm — the arm that carried the 2026-09-29 storm. Re-evaluated at the LAST point where the
      wake is still owed anything: every preserve/clear branch has passed and the RUFU-260 stale-goal
      revalidation has re-read the card, so the delta below is the one the session would actually receive.

      The pending entry is then consumed on BOTH outcomes. That is the load-bearing part of the fix: a
      delivered wake ends as a run whose completion is the next drain edge, so an entry retained across a
      delivery re-arms the lane forever — the self-sustaining shape the field data shows (109 exits against
      one card, ~8-17 s after each previous `fn_heartbeat_done`, still running with RUFU-409 untouched in
      `todo`). Consuming it makes the completion edge a one-shot edge, matching the terminal-clear precedent
      above; a genuinely new delta arrives as a new event and re-parks the entry.
      */
      const delta: AssignmentWakeDelta = {
        agentId,
        taskId: pending.taskId,
        agentState: agent.state,
        boundTaskId: agent.taskId ?? null,
        triggeringCommentIds: pending.triggeringCommentIds,
        triggeringCommentType: pending.triggeringCommentIds?.length
          ? pending.triggeringCommentType ?? "steering"
          : undefined,
      };
      const withheld = await this.withholdUnchangedAssignmentWake(agentId, delta, "drain");
      this.pendingAssignments.delete(agentId);
      if (withheld) {
        return;
      }
      this.recordAssignmentWakeDelivery(delta);

      heartbeatLog.log(`Deferred assignment re-fired for ${agentId} (task: ${pending.taskId})`);
      await this.callback(agentId, "assignment", {
        taskId: pending.taskId,
        wakeReason: "assignment",
        triggerDetail: "task-assigned",
        ...(pending.triggeringCommentIds?.length
          ? {
            triggeringCommentIds: pending.triggeringCommentIds,
            triggeringCommentType: pending.triggeringCommentType ?? "steering",
          }
          : {}),
        ...(budgetStatus && { budgetStatus }),
      });
    } catch (err) {
      heartbeatLog.error(`Deferred assignment drain error for ${agentId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Unsubscribe from agent:assigned events.
   */
  unwatchAssignments(): void {
    if (this.assignedListener) {
      this.store.off("agent:assigned", this.assignedListener);
      this.assignedListener = null;
      heartbeatLog.log("Stopped watching agent:assigned events");
    }
    if (this.assigneeChangeListener) {
      this.taskEventSurface()?.off("task:assignee-changed", this.assigneeChangeListener);
      this.assigneeChangeListener = null;
    }
    /*
    FNXC:AssignmentWakeDedup 2026-11-04-21:07 (RUFU-411):
    The assignment lane's memory is scoped to the lane being watched: once the subscription is gone the
    scheduler can no longer observe the deliveries it would otherwise be suppressing against, so a later
    `start()` must not inherit a suppression record it never earned. `stop()` reaches this through the
    existing `unwatchAssignments()` call.
    */
    this.assignmentWakeHistory.clear();
    this.assignmentWakeSuppressionAudit.clear();
  }

  private updateErrorRecoveryLimit(settings: Settings | null | undefined): number {
    this.errorRecoveryLimit = resolveErrorRecoveryLimit(settings);
    return this.errorRecoveryLimit;
  }

  private isTimerEligibleAgent(agent: Agent): boolean {
    return isHeartbeatManaged(agent)
      && agent.runtimeConfig?.enabled !== false
      && (isTickableState(agent.state) || isErrorRecoveryEligible(agent, this.errorRecoveryLimit));
  }

  private getAgentTimerConfig(agent: Agent): AgentHeartbeatConfig {
    const rc = (agent.runtimeConfig ?? {}) as {
      enabled?: boolean;
      heartbeatIntervalMs?: number;
      maxConcurrentRuns?: number;
    };
    return {
      enabled: rc.enabled,
      heartbeatIntervalMs: rc.heartbeatIntervalMs,
      maxConcurrentRuns: rc.maxConcurrentRuns,
    };
  }

  private syncTimerForAgent(agent: Agent, reason: string): void {
    if (!this.isTimerEligibleAgent(agent)) {
      this.unregisterAgent(agent.id);
      return;
    }

    if (this.timers.has(agent.id)) {
      /*
       * FNXC:AgentHeartbeat 2026-07-09-00:00:
       * FN-7718 — a bare "already ticking" return here used to no-op even when
       * the present timer entry was a stale/orphaned leftover (e.g. one that
       * survived a stop the audit had not yet reconciled, or a start transition
       * racing an in-flight registration). Reuse the same repair-stale gate the
       * audit uses (default multiplier, since this sync path has no access to
       * per-project settings) so a start transition force-clears+re-arms a
       * present-but-stale entry instead of inheriting it, while a healthy fresh
       * entry is still left alone — unrelated agent:updated events must never
       * reset a healthy cadence.
       */
      const staleThresholdMs = this.getRepairStaleThresholdMs(agent, HeartbeatTriggerScheduler.DEFAULT_REPAIR_STALE_MULTIPLIER);
      const elapsedMs = getHeartbeatAgeMs(agent);
      const staleAtSync = Number.isFinite(elapsedMs) && elapsedMs > staleThresholdMs;
      /*
       * FNXC:ReportsHealth 2026-11-18-17:15 (RUFU-716 remediation):
       * This gate measures DELIVERY age, which stays past the threshold for every lane whose
       * deliveries the engine is deliberately withholding — so a metadata write the scheduler
       * performed itself would re-arm the very timer it was writing about, every interval. Skip only
       * this scheduler's own in-flight write; every foreign `agent:updated` still re-arms.
       */
      if (!staleAtSync || this.schedulerOwnedMetadataWrite.has(agent.id)) {
        // Already ticking and fresh, or this touch is the scheduler's own metadata write — neither is
        // a reason to reset a healthy cadence.
        return;
      }
      heartbeatLog.warn(
        `Timer sync force re-armed stale present entry for ${agent.id} (${reason}): no heartbeat for ${Math.round(elapsedMs / 1000)}s (threshold ${Math.round(staleThresholdMs / 1000)}s)`,
      );
    }

    this.registerAgent(agent.id, this.getAgentTimerConfig(agent), {
      lastHeartbeatAt: agent.lastHeartbeatAt,
    });
    heartbeatLog.log(`Timer armed for ${agent.id} (${reason})`);
  }

  private async syncTimerForAgentFromStore(agentId: string, reason: string): Promise<void> {
    const agent = await this.store.getAgent(agentId);
    if (!agent) {
      this.unregisterAgent(agentId);
      return;
    }

    if (!this.isTimerEligibleAgent(agent)) {
      this.unregisterAgent(agentId);
      return;
    }

    this.registerAgent(agent.id, this.getAgentTimerConfig(agent), {
      lastHeartbeatAt: agent.lastHeartbeatAt,
    });
    heartbeatLog.log(`Timer refreshed for ${agent.id} (${reason})`);
  }

  private didHeartbeatScheduleChange(revision: AgentConfigRevision): boolean {
    const before = (revision.before.runtimeConfig ?? {}) as Record<string, unknown>;
    const after = (revision.after.runtimeConfig ?? {}) as Record<string, unknown>;

    const pickScheduleFields = (runtimeConfig: Record<string, unknown>) => ({
      enabled: runtimeConfig.enabled,
      heartbeatIntervalMs: runtimeConfig.heartbeatIntervalMs,
      maxConcurrentRuns: runtimeConfig.maxConcurrentRuns,
    });

    return JSON.stringify(pickScheduleFields(before)) !== JSON.stringify(pickScheduleFields(after));
  }

  private watchAgentLifecycle(): void {
    if (this.createdListener || this.updatedListener || this.configRevisionListener || this.deletedListener) return;

    this.createdListener = (agent) => {
      this.syncTimerForAgent(agent, `created:${agent.state}`);
    };

    // State-driven registration: when an agent transitions into a tickable
    // state arm the timer; transitioning out clears it. Existing timers are
    // left alone here so unrelated agent updates do not reset the interval.
    this.updatedListener = (agent) => {
      this.syncTimerForAgent(agent, `state:${agent.state}`);
    };
    this.configRevisionListener = (agentId, revision) => {
      if (!this.didHeartbeatScheduleChange(revision)) {
        return;
      }

      void this.syncTimerForAgentFromStore(agentId, "runtime-config-updated");
    };
    this.deletedListener = (agentId) => {
      this.unregisterAgent(agentId);
    };

    this.store.on("agent:created", this.createdListener);
    this.store.on("agent:updated", this.updatedListener);
    this.store.on("agent:configRevision", this.configRevisionListener);
    this.store.on("agent:deleted", this.deletedListener);
  }

  private unwatchAgentLifecycle(): void {
    if (this.createdListener) {
      this.store.off("agent:created", this.createdListener);
      this.createdListener = null;
    }
    if (this.updatedListener) {
      this.store.off("agent:updated", this.updatedListener);
      this.updatedListener = null;
    }
    if (this.configRevisionListener) {
      this.store.off("agent:configRevision", this.configRevisionListener);
      this.configRevisionListener = null;
    }
    if (this.deletedListener) {
      this.store.off("agent:deleted", this.deletedListener);
      this.deletedListener = null;
    }
  }

  private resolveRepairStaleMultiplier(settings: Settings | null | undefined): number {
    const value = (settings as Record<string, unknown> | undefined)?.heartbeatRepairStaleMultiplier;
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      return HeartbeatTriggerScheduler.DEFAULT_REPAIR_STALE_MULTIPLIER;
    }
    return value;
  }

  private getRepairStaleThresholdMs(
    agent: Agent,
    staleMultiplier: number,
    heartbeatMultiplier: number = this.lastKnownHeartbeatMultiplier,
  ): number {
    const config = this.getAgentTimerConfig(agent);
    let rawIntervalMs = config.heartbeatIntervalMs;
    if (!rawIntervalMs || typeof rawIntervalMs !== "number" || !Number.isFinite(rawIntervalMs) || rawIntervalMs <= 0) {
      rawIntervalMs = HeartbeatTriggerScheduler.DEFAULT_HEARTBEAT_INTERVAL_MS;
    }
    /*
     * FNXC:AgentHeartbeat 2026-07-16-12:00:
     * FN-8184 prevents healthy long-cadence timers from false-positive
     * zombie re-arms by measuring repair staleness from the same effective
     * interval that arms the timer, then applying only staleMultiplier here.
     */
    return Math.round(computeEffectiveIntervalMs(rawIntervalMs, heartbeatMultiplier) * staleMultiplier);
  }

  private getActiveRunStaleThresholdMs(agent: Agent, staleMultiplier: number): number {
    const runtimeConfig = (agent.runtimeConfig ?? {}) as { heartbeatTimeoutMs?: number };
    const rawTimeoutMs = runtimeConfig.heartbeatTimeoutMs;
    const timeoutMs = typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0
      ? Math.max(5000, Math.round(rawTimeoutMs))
      : HeartbeatTriggerScheduler.DEFAULT_HEARTBEAT_TIMEOUT_MS;
    return Math.round(timeoutMs * staleMultiplier);
  }

  private async maybeReapStaleActiveRun(
    agent: Agent,
    activeRun: AgentHeartbeatRun,
    reason: "audit" | "timer",
    staleMultiplier: number,
  ): Promise<{ reaped: boolean; elapsedMs: number; thresholdMs: number }> {
    if (!isHeartbeatManaged(agent)) {
      return { reaped: false, elapsedMs: Number.NaN, thresholdMs: Number.NaN };
    }

    /*
    FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 4):
    A run this process owes a deferred closure for is NOT an orphan to be reaped — the close is in flight, just
    not yet durable. Drain the owed closure BEFORE any reap decision is computed, so the reaper and the retry
    cannot both write the same row. If the drain lands, the caller's own staleness arithmetic no longer applies
    to a terminal row and no reap is issued; if it cannot land, the reap proceeds exactly as it did before, so a
    closure whose retry budget was spent is still reclaimed by the existing path.
    */
    if (this.runClosures?.hasPendingRunClosure(activeRun.id)) {
      await this.runClosures.drainPendingRunClosure(activeRun.id);
      if (!this.runClosures.hasPendingRunClosure(activeRun.id)) {
        const settled = await this.store.getRunDetail(agent.id, activeRun.id).catch(() => null);
        if (settled && (settled.status === "completed" || settled.status === "failed" || settled.status === "terminated")) {
          heartbeatLog.log(
            `Heartbeat stale-run reap skipped reason=pending-closure-drained agentId=${agent.id} runId=${activeRun.id} source=${reason}`,
          );
          return { reaped: false, elapsedMs: getHeartbeatAgeMs(agent), thresholdMs: this.getActiveRunStaleThresholdMs(agent, staleMultiplier) };
        }
      }
    }

    const thresholdMs = this.getActiveRunStaleThresholdMs(agent, staleMultiplier);
    const elapsedMs = getHeartbeatAgeMs(agent);
    /*
    FNXC:HeartbeatTerminalBoundary 2026-11-20-01:50 (RUFU-783):
    The concurrency guard a cadence cannot supply by itself, whatever number it carries. A run this process
    holds a live session for is not an orphan however old `lastHeartbeatAt` reads — and the first wake of a
    session that ends without a further report produces exactly that shape. Reaping it closes a row the same
    process is streaming into: the two-hosts-on-one-database failure reproduced inside one host. Withholding
    also keeps the health story honest, because the classifier reads the same witness and calls busy work
    `stuck` with a live session rather than describing it as crashed.
    */
    if (this.hasInProcessHeartbeatSession(agent.id, activeRun.id)) {
      heartbeatLog.log(
        `Heartbeat stale-run reap withheld reason=live-in-process-session agentId=${agent.id} runId=${activeRun.id} elapsedMs=${elapsedMs} thresholdMs=${thresholdMs} source=${reason}`,
      );
      return { reaped: false, elapsedMs, thresholdMs };
    }
    /*
    FNXC:HeartbeatTerminalBoundary 2026-11-20-01:07 (RUFU-783):
    A run whose row records an accepted `fn_heartbeat_done` is FINISHED WORK, and elapsed time has
    nothing to say about that. Reaching this branch at all means the run's own tail never ran (the done
    boundary above is the fix for that); the reclaim closes it here, immediately, rather than waiting for
    the lane's cadence. Measured on `agent-3ac88b82` this is the path that eventually closed the row -
    25 minutes late as `terminated`, then a second time an hour later - so the agent read `**stuck**` and
    a manager agent was told to open an investigation task against a healthy, idle lane.

    It closes as `completed` through the same closer the boundary uses, so the heartbeat event is `ok`
    and the `running` badge goes with it. The ownership gate stays in front of it: age and an ack both
    prove the OWNER stopped reporting, not that the run stopped running on another host.
    */
    if (hasAcceptedHeartbeatDone(activeRun.resultJson)) {
      const doneOwnerVerdict = this.classifyRunOwner(activeRun);
      if (!isHeartbeatRunReapAllowedForOwner(doneOwnerVerdict)) {
        heartbeatLog.log(
          `Heartbeat stale-run reap withheld reason=${heartbeatRunOwnerReasonCode(doneOwnerVerdict)} agentId=${agent.id} runId=${activeRun.id} source=${reason}`,
        );
        return { reaped: false, elapsedMs, thresholdMs };
      }
      /*
      The scheduler may settle the badge unconditionally here: the row it is closing is the one the store
      reports as the agent's only active run, and a live local session for it was refused above, so there
      is no in-flight work whose badge this move could cancel.
      */
      await closePersistedRunAtDoneBoundary(this.store, agent.id, activeRun.id, async (agentId) => {
        await settleRunningBadgeAfterRunClose(this.store, agentId);
      });
      heartbeatLog.log(
        `Heartbeat stale-run closed reason=orphaned-run-done-claimed agentId=${agent.id} runId=${activeRun.id} elapsedMs=${elapsedMs} thresholdMs=${thresholdMs} source=${reason}`,
      );
      return { reaped: true, elapsedMs, thresholdMs };
    }
    if (!Number.isFinite(elapsedMs) || elapsedMs <= thresholdMs) {
      return { reaped: false, elapsedMs, thresholdMs };
    }

    /*
    FNXC:HeartbeatRunOwnership 2026-11-11-00:07: this is the reaper that fired in production
    (`reason=orphaned-run-reaped source=timer thresholdMs=120000`) while another host was streaming the
    very run it closed. Age proves the OWNER stopped reporting, not that the run stopped running; a run
    whose owner pid is alive is running, and only its owner may close it. Withholding is also the correct
    wake decision — the peer's session really is busy, so the next tick must not open a second one.
    */
    const ownerVerdict = this.classifyRunOwner(activeRun);
    if (!isHeartbeatRunReapAllowedForOwner(ownerVerdict)) {
      heartbeatLog.log(
        `Heartbeat stale-run reap withheld reason=${heartbeatRunOwnerReasonCode(ownerVerdict)} agentId=${agent.id} runId=${activeRun.id} source=${reason}`,
      );
      return { reaped: false, elapsedMs, thresholdMs };
    }

    await terminatePersistedHeartbeatRun(
      this.store,
      agent.id,
      activeRun.id,
      `Reaped stale heartbeat run before next tick (no heartbeat for ${formatDuration(elapsedMs)}; threshold ${formatDuration(thresholdMs)})`,
    );
    heartbeatLog.warn(
      `Heartbeat stale-run reaped reason=orphaned-run-reaped agentId=${agent.id} runId=${activeRun.id} elapsedMs=${elapsedMs} thresholdMs=${thresholdMs} source=${reason}`,
    );
    return { reaped: true, elapsedMs, thresholdMs };
  }

  private async markRepairMetadata(
    agent: Agent,
    staleAtRepair: boolean,
    staleRepairReason?: string,
    options?: { consecutiveNonAdvancingRearms?: number; nonAdvancingEscalated?: boolean },
  ): Promise<void> {
    const updater = (this.store as { updateAgent?: (agentId: string, updates: { metadata: Record<string, unknown> }, actor?: AgentConfigActor) => Promise<unknown> }).updateAgent;
    if (typeof updater !== "function") {
      return;
    }

    const existing = readHeartbeatTimerRepairMetadata(agent);
    const repairedAt = new Date().toISOString();
    const nextRepair: HeartbeatTimerRepairMetadata = {
      repairedAt,
      staleAtRepair,
      ...(staleAtRepair && staleRepairReason ? { staleRepairReason } : {}),
      ...(typeof options?.consecutiveNonAdvancingRearms === "number" ? { consecutiveNonAdvancingRearms: options.consecutiveNonAdvancingRearms } : {}),
      ...(options?.nonAdvancingEscalated ? { nonAdvancingEscalated: true } : {}),
    };

    const didChange =
      existing.repairedAt !== nextRepair.repairedAt ||
      existing.staleAtRepair !== nextRepair.staleAtRepair ||
      existing.staleRepairReason !== nextRepair.staleRepairReason ||
      existing.consecutiveNonAdvancingRearms !== nextRepair.consecutiveNonAdvancingRearms ||
      existing.nonAdvancingEscalated !== nextRepair.nonAdvancingEscalated;
    if (!didChange) {
      return;
    }

    const metadata = { ...(agent.metadata ?? {}) } as Record<string, unknown>;
    metadata.heartbeatTimerRepair = nextRepair;
    await updater.call(this.store, agent.id, { metadata }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
  }

  /*
  FNXC:ReportsHealth 2026-11-18-14:27 (RUFU-716):
  Record the fire-and-skip fact where the health surfaces can reach it.

  The scheduler has always known a frozen `lastHeartbeatAt` is not evidence of a dead timer —
  `auditTimerRegistrations` refuses to re-arm a lane whose interval keeps firing, and says so in the
  log — but that proof lived only in this process's `lastTimerFireAtMs` map. The reports-health
  classifier and the dashboard pill read the delivery timestamp instead, so a durable lane whose ticks
  are intentionally suppressed (nothing new to say, idle-skip, parallel-execution gate) has been
  reported `**stale**` forever and every manager heartbeat prompt ordered it investigated, while the
  same daemon printed the counter-evidence one line earlier.

  Contract of this writer, each half load-bearing:
  - It runs ONLY on the three paths that withhold delivery while the trigger demonstrably fired. A
    pause, an engine/global pause, an existing active run, and an ineligible-state unregister write
    nothing: a lane nobody is scheduling has no liveness to prove, and a lane held by a live run can
    genuinely be wedged — that is the `stuck` story, not this one.
  - Bounded on BOTH sides: at most one write per effective interval, and a refresh that is guaranteed
    to happen whenever a suppressed lane fires on cadence. Only the floor keeps AC1 true, so the
    refresh bound is HALF the interval, not the whole interval. Fires are one period (P) apart, and a
    gate that demands a full P of recorded age can be missed by the arithmetic alone: consecutive
    fires sit P + L apart (L = callback lateness) while the row's age at the next fire is P + L - d
    (d = the store round-trip the stamp was taken after). Whenever d >= L the write is skipped, the
    row ages to ~2P, and every relief window between 1.5P (reports-health) and 2P goes dark — the
    false `**stale**` and its "create a follow-up task to investigate" line return periodically for
    the exact lane this card measured. A half-interval bound puts every on-cadence fire safely above
    the gate, so the row's age stays below P and no consumer window can lapse, while still collapsing
    any repeat tick inside half an interval to zero extra writes. The dedupe reads the row it is about
    to replace rather than a process-local map, so an engine restart cannot buy an extra write either.
  - It spreads the existing `metadata` (the `markRepairMetadata` shape) so sibling rows — notably
    `heartbeatTimerRepair` and `heartbeatErrorRecovery` — survive; dropping them would silently
    re-arm the false alarms this task is removing on the other surfaces.
  - Failure is invisible to dispatch. A store without `updateAgent`, a throwing write, or an
    unwritable row logs at debug and lets the tick return exactly as it did before: an observability
    write must never break, delay, or change heartbeat dispatch. That half is not just about
    exceptions: `updateAgent` emits `agent:updated`, and the FN-7718 sync gate reads delivery age, so
    a suppressed lane would otherwise re-arm its own live timer once per interval. The write is
    therefore bracketed by `schedulerOwnedMetadataWrite`, which `syncTimerForAgent` honours.
  - The whole metadata blob is rewritten, so a concurrent writer that lands between this tick's
    `getAgent` and this write loses its update. That is the store's shape, not a choice made here:
    `updateAgent` replaces `updates.metadata` wholesale and exposes no key-level patch (tasks have
    `sourceMetadataPatch`, agents do not), and the pre-existing `markRepairMetadata` writer has the
    identical shape — core itself documents that "independent updateAgent marker writes can recreate
    desync" (FN-8569). The sibling-preservation test pins that the KEYS this write knows about
    survive; it is NOT a concurrency guarantee, and no reader may treat it as one.
  - The row is deliberately never cleared when a delivery later lands. The age bound is the safety
    property; a leftover marker can only relieve inside one window, and a clear would be a second
    writer racing the surfaces that read it.
  */
  private async markDeliverySkipped(
    agent: Agent,
    reason: HeartbeatTimerSkipReason,
    intervalMs: number,
    /** The physical fire instant captured at the top of `onTimerTick`, never a fresh `Date.now()`. */
    firedAtMs: number,
  ): Promise<void> {
    const updater = (this.store as { updateAgent?: (agentId: string, updates: { metadata: Record<string, unknown> }, actor?: AgentConfigActor) => Promise<unknown> }).updateAgent;
    if (typeof updater !== "function") {
      return;
    }

    /*
     * Half the effective interval: strictly below the fire cadence, so a suppressed lane that keeps
     * firing keeps refreshing the row, and far below the smallest consumer window (reports-health
     * measures the fire against interval x 1.5). See the writer contract above for the d/L arithmetic
     * that makes a full-interval bound unbounded in practice.
     */
    const refreshBoundMs = Math.max(1000, Math.floor(intervalMs / 2));
    if (heartbeatTimerFireAgeMs(agent, firedAtMs) <= refreshBoundMs) {
      return;
    }

    const metadata = { ...(agent.metadata ?? {}) } as Record<string, unknown>;
    metadata[HEARTBEAT_TIMER_LIVENESS_METADATA_KEY] = {
      firedAt: new Date(firedAtMs).toISOString(),
      reason,
      intervalMs,
    };
    this.schedulerOwnedMetadataWrite.add(agent.id);
    try {
      await updater.call(this.store, agent.id, { metadata }, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT);
    } catch (err) {
      // Observability only: a failed liveness write must not change what this tick does.
      heartbeatLog.debug(`Timer liveness record skipped for ${agent.id}: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      // The store emits `agent:updated` synchronously inside `updateAgent`, so the listener that
      // would mistake this write for a foreign touch has already run by the time we clear the mark.
      this.schedulerOwnedMetadataWrite.delete(agent.id);
    }
  }

  async auditTimerRegistrations(reason: "start" | "interval" = "interval"): Promise<void> {
    if (!this.running) return;
    this.lastAuditRanAtMs = Date.now();

    try {
      const settings = this.taskStore && typeof this.taskStore.getSettings === "function"
        ? await this.taskStore.getSettings()
        : null;
      const staleMultiplier = this.resolveRepairStaleMultiplier(settings);
      this.lastKnownHeartbeatMultiplier = HeartbeatTriggerScheduler.resolveHeartbeatMultiplier(settings?.heartbeatMultiplier);
      this.updateErrorRecoveryLimit(settings);
      const agents = await this.store.listAgents();
      let rearmedCount = 0;
      let zombieRearmedCount = 0;
      for (const agent of agents) {
        /*
         * FNXC:AgentHeartbeat 2026-07-09-00:00:
         * FN-7718 — CLI-driven `fn agent stop`/`start` mutate the agent row from
         * a SEPARATE process, so the in-process `agent:updated` listener
         * (syncTimerForAgent -> unregisterAgent) never fires for those
         * transitions. This 60s audit is therefore the ONLY cross-process
         * reconciliation path. Previously this loop bare-`continue`d past every
         * non-eligible agent (stopped/paused, runtimeConfig.enabled===false, or
         * ephemeral/!isHeartbeatManaged), which meant a timer entry armed while
         * the agent was still running/eligible was never cleared — an orphaned
         * "zombie" registration that lingered until the FN-7645 stale-repair
         * path eventually fired minutes after a subsequent start (the recurring
         * `zombie-timer-rearmed` symptom). Fix: when an agent is no longer
         * timer-eligible but still has a present timer entry, unregister it here
         * so a later start begins from a completely clean scheduling state
         * instead of inheriting a stale/orphaned timer.
         */
        if (!this.isTimerEligibleAgent(agent)) {
          this.nonAdvancingRearmState.delete(agent.id);
          if (this.timers.has(agent.id)) {
            this.unregisterAgent(agent.id);
            heartbeatLog.log(`Timer audit cleared orphaned timer for non-eligible agent ${agent.id} (audit:${reason})`);
          }
          continue;
        }

        const hasTimerEntry = this.timers.has(agent.id);
        const staleThresholdMs = this.getRepairStaleThresholdMs(
          agent,
          staleMultiplier,
          this.lastKnownHeartbeatMultiplier,
        );
        const elapsedMs = getHeartbeatAgeMs(agent);
        const staleAtRepair = Number.isFinite(elapsedMs) && elapsedMs > staleThresholdMs;

        /*
         * FNXC:AgentHeartbeat 2026-07-07-00:00:
         * FN-7645 — the audit previously short-circuited on `if (this.timers.has(agent.id)) continue;`,
         * which only ever repaired MISSING registrations. A live setInterval can silently stop firing
         * (dropped/garbage-collected interval, transient scheduling failure that doesn't throw) while its
         * entry stays present in `this.timers` forever — a "zombie" registration. Long-interval (~1h)
         * agents were the ones that actually suffered from this because their sparse cadence meant a
         * single lost tick compounded into hours of silence before anyone noticed (short intervals
         * self-heal within minutes just by virtue of ticking often). Fix: when a timer entry IS present
         * but the agent's lastHeartbeatAt has gone stale beyond the same repair threshold used for
         * missing-registration repair, treat it as non-advancing and force a clear+re-register — while a
         * fresh (non-stale) present timer is left alone so healthy short-interval agents are never
         * force-re-armed or double-ticked.
         */
        if (hasTimerEntry && !staleAtRepair) {
          this.nonAdvancingRearmState.delete(agent.id);
          continue;
        }

        /*
         * FNXC:AgentHeartbeat 2026-07-17-15:40:
         * A present timer whose `lastHeartbeatAt` is stale is only a genuine
         * "zombie" (dead interval) when the interval has ALSO stopped firing.
         * Prior code inferred death solely from the frozen `lastHeartbeatAt`,
         * but that field advances only on a successful "ok" delivery — it stays
         * frozen whenever delivery is legitimately skipped or no-op'd
         * (over-budget, engine/global pause, idle-skip, or idle "org" agents
         * whose runs complete as `no_assignment_identity_run`). Those timers are
         * alive and firing on cadence; re-arming them every 60s recovers nothing
         * and only churns registrations while accruing phantom
         * `heartbeat-rearm-nonadvancing-escalated` warnings for hours.
         *
         * Fix the invariant: if the timer has PHYSICALLY FIRED within its stale
         * window (`lastTimerFireAtMs` newer than `staleThresholdMs`), it is not a
         * zombie — the frozen `lastHeartbeatAt` reflects intentionally-skipped
         * delivery, not a lost interval. Leave it alone and reset the
         * non-advancing counter. Only a present timer with NO recent fire (a
         * truly dead interval) falls through to the re-arm/escalation path below.
         */
        const lastFireAtMs = this.lastTimerFireAtMs.get(agent.id);
        // Sample the clock once so the gate decision and the logged age agree.
        const sinceLastFireMs = typeof lastFireAtMs === "number" ? Date.now() - lastFireAtMs : Number.POSITIVE_INFINITY;
        const timerFiredWithinStaleWindow = sinceLastFireMs <= staleThresholdMs;
        if (hasTimerEntry && staleAtRepair && timerFiredWithinStaleWindow) {
          this.nonAdvancingRearmState.delete(agent.id);
          heartbeatLog.log(
            `Timer audit left live-but-skipping timer for ${agent.id} untouched (audit:${reason}): interval fired ${Math.round(sinceLastFireMs / 1000)}s ago; frozen lastHeartbeatAt reflects skipped/no-op delivery, not a dead timer`,
          );
          continue;
        }

        const isZombieRearm = hasTimerEntry && staleAtRepair;

        const activeRun = await this.store.getActiveHeartbeatRun(agent.id);
        const activeRunId = activeRun?.id ?? null;
        let reapedActiveRun = false;
        let activeRunElapsedMs = Number.NaN;
        let activeRunThresholdMs = Number.NaN;
        if (activeRun) {
          if (settings?.globalPause || settings?.enginePaused) {
            this.nonAdvancingRearmState.delete(agent.id);
            heartbeatLog.debug(`Timer audit skipped re-arm for ${agent.id} (active run)`);
            continue;
          }
          const reapResult = await this.maybeReapStaleActiveRun(agent, activeRun, "audit", staleMultiplier);
          reapedActiveRun = reapResult.reaped;
          activeRunElapsedMs = reapResult.elapsedMs;
          activeRunThresholdMs = reapResult.thresholdMs;
          if (!reapedActiveRun) {
            this.nonAdvancingRearmState.delete(agent.id);
            heartbeatLog.debug(`Timer audit skipped re-arm for ${agent.id} (active run)`);
            continue;
          }
        }

        let consecutiveNonAdvancingRearms: number | undefined;
        let nonAdvancingEscalated = false;
        let escalationReason: string | undefined;
        if (isZombieRearm && !settings?.globalPause && !settings?.enginePaused) {
          const heartbeatMarker = typeof agent.lastHeartbeatAt === "string" ? agent.lastHeartbeatAt : null;
          const previous = this.nonAdvancingRearmState.get(agent.id);
          consecutiveNonAdvancingRearms = previous && previous.lastHeartbeatAt === heartbeatMarker
            ? previous.count + 1
            : 1;
          this.nonAdvancingRearmState.set(agent.id, { lastHeartbeatAt: heartbeatMarker, count: consecutiveNonAdvancingRearms });
          nonAdvancingEscalated = consecutiveNonAdvancingRearms >= HeartbeatTriggerScheduler.NON_ADVANCING_REARM_ESCALATION_THRESHOLD;
          if (nonAdvancingEscalated) {
            escalationReason = `heartbeat-rearm-nonadvancing-escalated: ${consecutiveNonAdvancingRearms} consecutive zombie re-arms without lastHeartbeatAt advancing`;
          }
        } else {
          this.nonAdvancingRearmState.delete(agent.id);
        }

        // registerAgent() clears any existing (including zombie) timer entry via
        // clearAgentTimer() before re-arming, so a present-but-dead interval handle
        // never leaks and the new registration phase-aligns via computeInitialDelayMs.
        this.registerAgent(agent.id, this.getAgentTimerConfig(agent), {
          lastHeartbeatAt: agent.lastHeartbeatAt,
        });

        const staleRepairReason = staleAtRepair
          ? escalationReason
            ? `${escalationReason}; zombie-timer-rearmed: no heartbeat for ${Math.round(elapsedMs / 1000)}s while a timer entry remained present (threshold ${Math.round(staleThresholdMs / 1000)}s)`
            : isZombieRearm
              ? `zombie-timer-rearmed: no heartbeat for ${Math.round(elapsedMs / 1000)}s while a timer entry remained present (threshold ${Math.round(staleThresholdMs / 1000)}s)`
              : `No heartbeat for ${Math.round(elapsedMs / 1000)}s before timer audit repair (threshold ${Math.round(staleThresholdMs / 1000)}s)`
          : undefined;
        await this.markRepairMetadata(agent, staleAtRepair, staleRepairReason, {
          consecutiveNonAdvancingRearms,
          nonAdvancingEscalated,
        });

        rearmedCount++;
        if (isZombieRearm) zombieRearmedCount++;
        if (reapedActiveRun && activeRunId) {
          heartbeatLog.log(
            `Timer audit re-armed after stale-run reap reason=timer-audit-rearmed agentId=${agent.id} runId=${activeRunId} elapsedMs=${activeRunElapsedMs} thresholdMs=${activeRunThresholdMs}`,
          );
        }
        if (nonAdvancingEscalated) {
          /*
           * FNXC:AgentHeartbeat 2026-07-13-07:39:
           * FN-7939 — a zombie-timer re-arm that never restores delivery must become visible after a bounded count.
           *
           * FNXC:AgentHeartbeat 2026-07-17-15:40:
           * This escalation now fires ONLY for a genuinely dead interval: the
           * `timerFiredWithinStaleWindow` guard above short-circuits any present
           * timer that is still physically firing (its delivery merely skipped by
           * budget/pause/idle-skip/no-assignment), so a live-but-skipping timer no
           * longer reaches this path. Previously it did — the audit rewrote
           * `zombie-timer-rearmed` metadata every 60s for hours and emitted this
           * escalation for agents whose timers were perfectly healthy, because
           * `lastHeartbeatAt` (delivery) was conflated with interval liveness.
           */
          heartbeatLog.warn(
            `Timer audit escalated non-advancing zombie re-arm reason=heartbeat-rearm-nonadvancing-escalated agentId=${agent.id} count=${consecutiveNonAdvancingRearms} threshold=${HeartbeatTriggerScheduler.NON_ADVANCING_REARM_ESCALATION_THRESHOLD} (audit:${reason}): ${staleRepairReason}`,
          );
        } else if (isZombieRearm) {
          heartbeatLog.warn(`Timer audit force re-armed non-advancing agent ${agent.id} reason=zombie-timer-rearmed (audit:${reason}): ${staleRepairReason}`);
        } else if (staleAtRepair) {
          heartbeatLog.warn(`Timer re-armed stale agent ${agent.id} (audit:${reason}): ${staleRepairReason ?? "heartbeat exceeded stale threshold before repair"}`);
        } else {
          heartbeatLog.log(`Timer re-armed for ${agent.id} (audit:${reason})`);
        }
      }

      if (rearmedCount > 0) {
        heartbeatLog.log(`Timer audit repaired ${rearmedCount} registration(s) (${zombieRearmedCount} zombie, ${rearmedCount - zombieRearmedCount} missing) (${reason})`);
      }
    } catch (error) {
      heartbeatLog.warn(`Timer audit failed (${reason}): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Handle a timer tick for an agent.
   * Checks for active runs before invoking the callback.
   */
  private async onTimerTick(agentId: string, intervalMs: number, armId?: number): Promise<void> {
    if (!this.running) return;

    /*
     * FNXC:AgentHeartbeat 2026-07-17-18:15:
     * Reject superseded ticks BEFORE recording liveness or dispatching. Timer
     * callbacks carry the per-arm identity they were scheduled under
     * (applyTimerRegistration); any re-arm — a re-registration, an unregister, or
     * the settings-multiplier re-arm — advances the agent's current arm, so a
     * stale/already-queued callback from a replaced timer no longer matches.
     * Without this, that old callback could stamp `lastTimerFireAtMs` for the
     * CURRENT (possibly dead) timer and mask a needed repair for a full stale
     * window. Legacy/direct callers pass no armId and are unaffected.
     */
    if (armId !== undefined && this.currentTimerArm.get(agentId) !== armId) {
      return;
    }

    /*
     * FNXC:AgentHeartbeat 2026-07-17-15:40:
     * Stamp the physical fire BEFORE any gate. This records that the interval is
     * alive regardless of whether delivery proceeds below (skip guards, active
     * run, budget/pause). The audit's zombie detection consumes this so a live
     * timer whose delivery is intentionally skipped is never re-armed as a dead
     * "zombie". Stamped even on the paths that `return` early — a fired-but-
     * skipped tick is still proof of liveness.
     *
     * FNXC:ReportsHealth 2026-11-18-17:15 (RUFU-716 remediation):
     * The instant is bound to a name and handed down to `markDeliverySkipped` instead of being
     * re-read where the durable row is composed. The row's contract is "the same instant the timer
     * physically fired", and a `Date.now()` taken after this point carries every store round-trip
     * below it (getAgent, getSettings) inside the interval the row claims rang. Consecutive fires
     * are one period plus callback lateness apart, so a stamp biased by latency makes the row age
     * SLOWER than the clock the relief is measured against, and the refresh gate misses.
     */
    const firedAtMs = Date.now();
    this.lastTimerFireAtMs.set(agentId, firedAtMs);

    try {
      const agent = await this.store.getAgent(agentId);
      /*
      FNXC:EngineDiagnostics 2026-07-26-08:17:
      Timer skip reasons (pause, idle, active run, ineligible state) fire on every interval for every registered agent. That is steady-state gating, not a lifecycle event — demote to debug (FUSION_DEBUG=heartbeat). Keep reap/re-arm and actual executeHeartbeat start/complete on log/warn.
      */
      if (!agent) {
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (agent missing)`);
        this.unregisterAgent(agentId);
        return;
      }
      if (!isHeartbeatManaged(agent) || (agent.state !== "error" && !isTickableState(agent.state))) {
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (state=${agent.state})`);
        this.unregisterAgent(agentId);
        return;
      }

      const settings = this.taskStore ? await this.taskStore.getSettings() : null;
      const errorRecoveryLimit = this.updateErrorRecoveryLimit(settings);
      if (agent.state === "error" && !isErrorRecoveryEligible(agent, errorRecoveryLimit)) {
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (state=${agent.state}, error recovery ineligible)`);
        this.unregisterAgent(agentId);
        return;
      }

      // Guard: skip timer ticks for idle agents when configured
      const timerRc = (agent.runtimeConfig ?? {}) as {
        allowParallelExecution?: boolean;
        skipHeartbeatWhenIdle?: boolean;
      };
      if (timerRc.skipHeartbeatWhenIdle === true && (!agent.taskId || agent.taskId.length === 0)) {
        /*
        FNXC:ReportsHealth 2026-11-18-14:27 (RUFU-716): the interval fired and the ENGINE chose not to
        deliver, so record that before returning. Without it this lane's frozen `lastHeartbeatAt` reads
        to every health surface exactly like a lost trigger, forever.
        */
        await this.markDeliverySkipped(agent, "idle-skip", intervalMs, firedAtMs);
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (skipHeartbeatWhenIdle, no task assigned)`);
        return;
      }

      // Guard: when parallel execution is disabled, skip if the agent's bound task is
      // actively executing — OR (plan U5, R6, reverse direction) if this agent is the
      // EFFECTIVE column-agent principal of some actively-executing task it is not
      // assigned to (override/defer column staffing). `agent.taskId` may be empty in
      // the column-bound case, so the effective check is independent of it.
      if (
        timerRc.allowParallelExecution === false
        && (
          (agent.taskId && this.isTaskExecuting?.(agent.taskId))
          || this.isAgentEffectivelyExecuting?.(agentId)
        )
      ) {
        // FNXC:ReportsHealth 2026-11-18-14:27 (RUFU-716): same fire-and-skip proof as the idle-skip gate.
        await this.markDeliverySkipped(agent, "parallel-execution", intervalMs, firedAtMs);
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (parallel execution disabled, bound task ${agent.taskId ?? "—"} or column-bound session executing)`);
        return;
      }

      // Global/engine pause guard: scheduler should not dispatch timer callbacks
      // while globally paused (hard stop) or engine paused (soft stop for timers).
      if (settings?.globalPause) {
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (global pause active)`);
        return;
      }
      if (settings?.enginePaused) {
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (engine paused)`);
        return;
      }

      /*
      FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
      The second question admission has to ask, asked BEFORE the row is read so that no row outcome can make
      it unreachable — that reachability is the defect: a row closed at the accepted `fn_heartbeat_done`
      never entered the old `if (activeRun)` branch at all, which is where the previous answer lived. The
      refusal is APPLIED below the row branch on purpose, because the reap behind that branch is not a wake:
      a live session must never veto a reclaim (see `maybeReapStaleActiveRun`), and refusing the tick early
      would silently disable the crash backstop RUFU-783 leaned on.
      */
      const laneBusyHere = this.hasLiveHeartbeatSession(agentId);

      // Check for active runs
      const activeRun = await this.store.getActiveHeartbeatRun(agentId);
      if (activeRun) {
        const staleMultiplier = this.resolveRepairStaleMultiplier(settings);
        const reapResult = await this.maybeReapStaleActiveRun(agent, activeRun, "timer", staleMultiplier);
        if (!reapResult.reaped) {
          heartbeatLog.debug(`Timer tick skipped for ${agentId} (active run)`);
          return;
        }
        heartbeatLog.log(
          `Heartbeat tick resumed after stale-run reap reason=tick-proceeded-after-reap agentId=${agentId} runId=${activeRun.id} elapsedMs=${reapResult.elapsedMs} thresholdMs=${reapResult.thresholdMs}`,
        );
      }

      /*
      FNXC:HeartbeatAdmission 2026-12-03-22:00 (RUFU-1119):
      A session of ours is still alive for this agent, so this tick would open a redundant second round that
      re-reads the same board and re-answers the same delta. Returns BEFORE the wake-suppression gate: STAS-300
      suppression means "the board said nothing new", and `markDeliverySkipped(agent, "wake-suppressed", …)`
      would record a verdict this tick never reached. No new skip reason is invented for this refusal either —
      a lane that is genuinely working needs no health excuse, and `checkMissedHeartbeats` ->
      `recoverUnresponsiveAgent` disposing and untracking the session at twice `heartbeatTimeoutMs` is what
      bounds how long this return can ever stand.
      */
      if (laneBusyHere) {
        heartbeatLog.debug(`Timer tick skipped for ${agentId} (live session in this process)`);
        return;
      }

      // Budget enforcement is handled in HeartbeatMonitor.executeHeartbeat() for timer sources.
      // The scheduler dispatches the callback regardless of budget status so that executeHeartbeat()
      // can create explicit run records with budget_exhausted/budget_threshold_exceeded reasons.
      // This makes timer budget skips observable rather than silent drops.

      /*
      FNXC:HeartbeatWakeDiscipline 2026-10-13 (STAS-300):
      Last gate before spending a session: a tick whose every wake source is at or behind what the
      last acknowledged heartbeat already consumed is answered here, with no run row, no session,
      and no token. It sits after the pause, state, and active-run guards, so pause authority and
      budget observability are untouched; a probe that cannot answer dispatches, because sleeping on
      an unproven silence is the failure mode this discipline exists to prevent.
      */
      let fresherSignal: WakeSignalKind | undefined;
      if (this.shouldSuppressTimerWake) {
        const decision: TimerWakeDecision = await this.shouldSuppressTimerWake(agent, { intervalMs }).catch((suppressErr) => {
          heartbeatLog.warn(`timer-wake-suppression-probe-failed for ${agentId}: ${suppressErr instanceof Error ? suppressErr.message : String(suppressErr)}`);
          return { suppress: false };
        });
        if (decision.suppress) {
          /*
          FNXC:HeartbeatIdleBackoff 2026-11-01-00:35 (RUFU-268):
          Two different decisions reach this return and an operator reading the log must not have to guess
          which one it was: `no-fresher-signal` means STAS-300 proved the board says nothing new, while
          `idle-backoff:<stepMs>` means the board DID change and this agent's own ladder chose to wait.
          The second one is the tick that would otherwise be mistaken for a stalled scheduler.
          */
          const reason = decision.reason ?? "unspecified";
          if (reason.startsWith("idle-backoff:")) {
            heartbeatLog.debug(`timer-heartbeat-idle-deferred agentId=${agentId} stepRemainingMs=${reason.slice("idle-backoff:".length)}`);
          } else {
            heartbeatLog.log(`timer-heartbeat-suppressed agentId=${agentId} reason=${reason}`);
          }
          /*
          FNXC:ReportsHealth 2026-11-18-14:27 (RUFU-716):
          This is the production shape that made the false alarm permanent: STAS-300 proved the board
          says nothing new (or the agent's own idle ladder chose the wait), the gate returned `suppress`,
          and `lastHeartbeatAt` therefore never advanced again — so after one stale window the reports
          table read `**stale**` for a lane whose interval was demonstrably still ringing. Both
          suppressing verdicts mean the same operator-facing fact ("the engine withheld this delivery on
          purpose"), so both record the same reason code; the log above already distinguishes them.
          */
          await this.markDeliverySkipped(agent, "wake-suppressed", intervalMs, firedAtMs);
          return;
        }

        /*
        FNXC:HeartbeatIdlePreflight 2026-11-01-01:05 (RUFU-268):
        Carry WHICH population the gate found fresher onto the tick it just authorised, so the run can ask
        the cheap question first instead of re-deriving freshness a few milliseconds later and possibly
        disagreeing with the gate that admitted it. A decision with no kind — an unwired gate, a probe that
        failed, a wake that was never a timer tick — carries nothing, and an unclassified tick always takes
        the full path.
        */
        fresherSignal = decision.fresherSignal;
      }

      await this.callback(agentId, "timer", {
        wakeReason: "timer",
        triggerDetail: "scheduled",
        intervalMs,
        ...(fresherSignal ? { fresherSignal } : {}),
      });
    } catch (err) {
      /*
      FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196 Step 3):
      This catch used to print one undifferentiated `Timer tick error` line, which is how a dropped database
      connection read as a broken lane: the 2026-12-02 17:31:33Z burst killed 60-second heartbeat runs for six
      agents at once, and each death left a `running` row with `ended_at IS NULL` that later readers counted as
      "the reviewer is busy". The tick now says which of the two it was. A transport drop is logged as a
      degraded tick — the lane is healthy, the store is not, and the next interval is a fresh attempt — because
      a transient connection state is not the durable `error` the RUFU-286 ladder parks on. Nothing here calls
      `completeRun`: a close issued over the same dead connection is the failure being removed. The run this
      tick created is closed by `executeHeartbeat`'s own tail, and if THAT close dropped, the pending-closure
      registry above already owes it.
      */
      const drop = reportStoreDrop({ store: this.taskStore ?? null, lane: "heartbeat-tick", error: err, target: agentId });
      if (drop.isTransport) {
        heartbeatLog.warn(
          `heartbeat-tick-degraded agentId=${agentId} token=${drop.dropToken ?? "unknown"}`
          + ` syscall=${drop.syscall ?? "unknown"} burst=${drop.dropBurstCount}`
          + ` lagMaxMs=${drop.lagMaxMs ?? "unmeasured"}`
          + ` — transient store drop, next interval is a fresh attempt`,
        );
        return;
      }
      heartbeatLog.error(`Timer tick error for ${agentId}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
