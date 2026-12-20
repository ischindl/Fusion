/*
FNXC:EngineTests 2026-07-08-03:00:
FN-7667: the `engine-core` merge-gate vitest project (its curated gate-file allow-list, one
OS-forked process each per `pool:"forks"`) previously aliased `@fusion/core` to the FULL package
barrel (`index.ts`). Every gate fork independently transformed+imported the entire barrel graph
even though the gate files never reach most of it — organic barrel growth (new feature re-exports)
silently inflated `pnpm test:gate` / `pnpm --filter @fusion/engine test:core` wall-time for every
gate file, not just tests that exercise the new code (FN-7666 bisected this: 10 new core modules
re-exported here since the 2026-W27 baseline pushed the gate from ~7.7s to ~20-31s warm).

This file is a byte-for-byte copy of `index.ts` MINUS the `export ... from` statements for those 10
modules added to the barrel since that baseline (builtin-coding-ideas-workflow-ir, git-cli-status,
gitlab-issue-analytics, gitlab-tracking, planner-confirmation, planner-intervention,
planner-overseer-events, planner-overseer-state, planner-recovery, plugins/bundled-plugin-install) —
none of which the curated engine-core gate files exercise (verified by tracing the full
relative-import closure of those files; see the task's `docs` document for the trace + rationale).
It is wired up via a project-scoped `resolve.alias` in
`packages/engine/vitest.config.ts`'s `engine-core` project ONLY — every other
vitest project (`engine-default`, `engine-reliability`, `engine-slow`) keeps
resolving `@fusion/core` to the full `index.ts` barrel, and all non-test
consumers of `@fusion/core` are unaffected (this file is not part of the
package's public `exports` map).

FNXC:MergeGatePolicy 2026-09-08-11:52: RUFU-197 dropped the gate-file counts FN-7667 cited. They
were measurements of one week, not a contract: the allow-list is now derived from the config
`include` by `scripts/__tests__/engine-vitest-gate-policy.test.mjs`, so a count restated here could
only rot.

Maintenance: this file intentionally re-exports EVERYTHING index.ts does,
except the modules above. When index.ts changes, mirror ordinary changes here
too (both files should stay near-identical) UNLESS the change adds a new
module the gate genuinely never touches — then exclude the new module's
export lines here the same way, and record the addition in the task history
so a future re-audit knows why this file has drifted from the full barrel.
Do NOT narrow this file down to a hand-picked symbol list: gate test files
reach many core symbols transitively through their own relative-import
production dependencies (merger.ts, hold-release.ts, scheduler.ts, etc.), not
just what the *.test.ts files import directly — a hand-picked list breaks
under the real transitive closure (see task docs for how the first, wrong
version of this file was falsified: 141/335 gate tests failed on missing
`WorkflowIrError`, `assertNotWorkspaceTaskMerge`, `resolveWorkflowIrForTask`,
etc. pulled in by production modules, not test files).
*/

export { resolveTaskOutputLanguage, isTaskOutputLanguage } from "./ai/ai-output-language.js";
export type { TaskOutputLanguage, ResolvedTaskOutputLanguage } from "./ai/ai-output-language.js";
export { COLUMNS, DEFAULT_COLUMN, isColumn, normalizeColumnId, COLUMN_LABELS, COLUMN_DESCRIPTIONS, VALID_TRANSITIONS, DEFAULT_SETTINGS, DEFAULT_GLOBAL_SETTINGS, DEFAULT_PROJECT_SETTINGS, GLOBAL_SETTINGS_KEYS, PROJECT_SETTINGS_KEYS, isGlobalSettingsKey, isProjectSettingsKey, isMergeRequestContractShadowEnabled, resolvePersistAgentThinkingLog, THINKING_LEVELS, ANTHROPIC_AUTH_PREFERENCES, THEME_MODES, COLOR_THEMES, UI_STYLES, DEFAULT_UI_STYLE, isUiStyle, SUPPORTED_LOCALES, DEFAULT_LOCALE, isLocale, AGENT_PERMISSIONS, PERMANENT_AGENT_ACTION_CATEGORIES, AGENT_PERMISSION_POLICY_ACTION_CATEGORIES, AGENT_PROVISIONING_APPROVAL_MODES, SANDBOX_PROVISIONING_APPROVAL_MODES, AGENT_PERMISSION_POLICY_PRESET_IDS, LEGACY_AGENT_PERMISSION_POLICY_ACTION_CATEGORY_ALIASES, APPROVAL_REQUEST_STATUSES, APPROVAL_REQUEST_AUDIT_EVENT_TYPES, normalizeApprovalRequestActionCategory, isValidApprovalRequestTransition, agentToConfigSnapshot, diffConfigSnapshots, isEphemeralAgent, hasAgentIdentity, CheckoutConflictError, DEFAULT_HEARTBEAT_PROCEDURE_PATH, getDefaultHeartbeatProcedurePath, EXECUTION_MODES, DEFAULT_EXECUTION_MODE, PLANNER_OVERSIGHT_LEVELS, DEFAULT_PLANNER_OVERSIGHT_LEVEL, WORKFLOW_WORK_ITEM_KINDS, WORKFLOW_WORK_ITEM_STATES, HIGH_FANOUT_BLOCKER_TODO_THRESHOLD, STALE_HIGH_FANOUT_BLOCKER_AGE_THRESHOLD_MS, DASHBOARD_USER_ID, normalizeMessageParticipant, validateMessageMetadata, resolveEphemeralTaskCreationPolicy, validateDockerNodeConfig, sanitizeDockerNodeConfigForResponse, normalizeMergeIntegrationWorktreeMode, DEFAULT_GITLAB_API_BASE_URL, DEFAULT_GITLAB_INSTANCE_URL, resolveGitlabConfig, resolveGitlabEnabled, normalizeMergeConflictStrategy, normalizeMergeStrategyOverlapBehavior, normalizePostMergeAuditMode, POST_MERGE_AUDIT_MODES, normalizeMergeAuditAutoRecovery, MERGE_AUDIT_AUTO_RECOVERY_MODES, normalizeMergerMode, MERGER_MODES, normalizeAutoRecovery, AUTO_RECOVERY_MODES, buildResearchDocumentKey, REPO_OVERRIDE_RE, SHARED_STATE_SNAPSHOT_VERSION, sanitizeCliAgentSettings, sanitizeCliAgentsSettings, normalizeChatSnippetName, normalizeChatSnippets, readChatSnippets, CHAT_SNIPPET_RESERVED_NAMES, CHAT_SNIPPET_MAX_ENTRIES, CHAT_SNIPPET_MAX_NAME_LENGTH, CHAT_SNIPPET_MAX_PROMPT_LENGTH, sanitizeMcpServers, CLI_AGENT_ADAPTER_IDS, CLI_AGENT_AUTONOMY_MODES, isMcpSecretRef, OVERSEER_INTERVENTION_MUTATION } from "./types.js";
export type { ChatSnippet, Column, ColumnId, IssueInfo, IssueState, TaskSourceIssue, TaskHandoffPointer, TaskGitLabTracking, TaskGitLabTrackedItem, GitLabTrackedItemKind, PrInfo, PrConflictState, PrConflictDiagnostics, PrCheckState, PrCheckStatus, PrStatus, BranchGroup, BranchGroupCreateInput, BranchGroupUpdate, BranchGroupPrState, Task, TaskReleaseGateVerdict, TaskTokenUsage, TaskTokenUsagePerModel, TaskAttachment, TaskComment, TaskCommentInput, TaskDocument, TaskDocumentRevision, TaskDocumentCreateInput, TaskDocumentWithTask, ArtifactType, Artifact, ArtifactCreateInput, ArtifactWithTask, NativeStructureRef, NativeStructureOpenTarget, NativeStructurePreviewPayload, NativeStructureUnavailablePayload, NativeStructurePreviewResult, TaskCreateInput, TaskSource, SourceType, TaskDetail, RetrySummary, InboxTask, TodoList, TodoItem, TodoListCreateInput, TodoListUpdateInput, TodoItemCreateInput, TodoItemUpdateInput, TodoListWithItems, AgentLogEntry, AgentLogType, AgentRole, AgentLogLane, TaskAgentLogLane, BoardConfig, DistributedTaskIdReserveInput, DistributedTaskIdReserveResult, DistributedTaskIdCommitInput, DistributedTaskIdCommitResult, DistributedTaskIdAbortInput, DistributedTaskIdAbortResult, DistributedTaskIdStateInput, DistributedTaskIdStateResult, AutostashOrphanRecord, AutostashOutcome, MergeDetails, MergeResult, MergeIntegrationWorktreeMode, MergeConflictStrategy, CanonicalMergeConflictStrategy, MergeStrategyOverlapBehavior, PostMergeAuditMode, MergeAuditAutoRecoveryMode, MergerMode, MergerSettings, AutoRecoveryMode, AutoRecoveryFailureClass, AutoRecoverySettings, DirectMergeCommitStrategy, Settings, GlobalSettings, ProjectSettings, ReportMode, ReportActionType, ReportTarget, SecretsEnvConfig, WebSearchBackend, ResearchEnabledSources, ResearchGlobalDefaults, ResearchProjectLimits, ResearchProjectSettings, SandboxBackendName, SandboxFailureMode, SandboxPolicy, SandboxProjectSettings, EvalFollowUpPolicy, EvalProjectSettings, DashboardRecycleSettings, ResolvedEvalSettings, SettingsScope, DaemonTokenSettings, TaskStep, TaskStepReport, StepStatus, TaskLogEntry, RunMutationContext, ActivityLogEntry, ActivityEventType, ThinkingLevel, AnthropicAuthPreference, ThemeMode, ColorTheme, UiStyle, Locale, ExecutionMode, PlannerOversightLevel, MergeQueueEntry, MergeQueueEnqueueOptions, MergeQueueAcquireOptions, MergeQueueReleaseOutcome, MergeRequestState, MergeRequestRecord, MergeRequestWorkflowProjectionOptions, CompletionHandoffMarker, WorkflowWorkItem, WorkflowWorkItemDueFilter, WorkflowWorkItemKind, WorkflowWorkItemState, WorkflowWorkItemTransitionPatch, WorkflowWorkItemUpsertInput, HandoffEvidence, HandoffToReviewOptions, UnavailableNodePolicy, OwningNodeHandoffPolicy, PlanningQuestion, PlanningSummary, PlanningResponse, PlanningQuestionType, ArchivedTaskEntry, BatchStatusRequest, BatchStatusResponse, BatchStatusEntry, BatchStatusResult, GithubIssueAction, ModelPreset, WorkflowStep, WorkflowStepMode, WorkflowStepGateMode, WorkflowStepPhase, WorkflowReviewKind, WorkflowStepInput, WorkflowStepResult, WorkflowStepTemplate, Agent, OrgTreeNode, AgentState, AgentDetail, AgentCreateInput, AgentUpdateInput, AgentApiKey, AgentApiKeyCreateResult, AgentCapability, AgentPromptTemplate, AgentPromptsConfig, AgentPermission, PermanentAgentActionCategory, PermanentAgentSensitiveActionCategory, PermanentAgentGatingContext, AgentPermissionPolicy, AgentPermissionPolicyRules, AgentPermissionPolicyToolRules, AgentPermissionPolicyActionCategory, AgentProvisioningApprovalMode, SandboxProvisioningApprovalMode, LegacyAgentPermissionPolicyActionCategory, ApprovalRequestActionCategoryInput, ApprovalRequestActionCategory, AgentPermissionPolicyDisposition, AgentPermissionPolicyPresetId, ApprovalRequestStatus, ApprovalRequestAuditEventType, ApprovalRequestActorSnapshot, ApprovalRequestTargetAction, ApprovalRequestAuditEvent, ApprovalRequest, ApprovalRequestCreateInput, ApprovalRequestDecisionInput, ApprovalRequestCompletionInput, ApprovalRequestListInput, TaskAssignSource, AgentAccessState, AgentHeartbeatConfig, AgentBudgetConfig, AgentBudgetStatus, InstructionsBundleConfig, MessageResponseMode, AgentHeartbeatEvent, AgentHeartbeatRun, AgentHeartbeatRunStats, AgentHeartbeatRunStatsByStatus, AgentHeartbeatTerminatedDurations, BlockedStateSnapshot, HeartbeatInvocationSource, AgentTaskSession, AgentRating, AgentRatingSummary, AgentRatingInput, AgentConfigActor, AgentConfigMutationSurface, AgentConfigSnapshot, RevisionFieldDiff, AgentConfigRevision, AgentStats, ReflectionTrigger, ReflectionMetrics, AgentReflection, AgentPerformanceSummary, NtfyNotificationEvent, NotificationEvent, NotificationPayload, NotificationProviderConfig, CustomProvider, SteeringComment, ParticipantType, MessageType, Message, MessageCreateInput, MessageFilter, MessageMetadata, MessageWakeDisposition, MessageWakeDispositionInput, ProposedTaskMetadata, EphemeralTaskCreationPolicy, MessageReplyReference, MailKind, MailReportSection, MailReport, Mailbox, CheckoutLease, CheckoutClaimPrecondition, TaskClaimRow, CentralClaimStore, AuditReadPartialMarker, AuditReadPartialResultListener, RunAuditDomain, RunAuditEvent, RunAuditEventInput, RunAuditEventFilter, AgentMemoryInclusionMode, HeartbeatPromptTemplate, HeartbeatScopeDisciplineMode, WorktrunkSettings, WorktrunkOnFailure, TaskBranchContext, CliAgentSettings, McpSecretRef, McpSensitiveValue, McpStdioTransport, McpSseTransport, McpStreamableHttpTransport, McpTransport, McpServerDefinition, McpServersSettings, GitlabConfigSettingsSource, ResolvedGitlabConfig, ResolveGitlabConfigInput, GitlabAuthTokenType, PlannerOversightStage, PlannerInterventionAction, PlannerInterventionOutcome, PlannerInterventionSourceLink, PlannerInterventionEntry, BackupSettingsMigrationCandidate, BackupSettingsMigrationConflict, WorkItemClaimLapseWindows, WorkItemClaimOccupancyReadOptions } from "./types.js";
export {
  TASK_COMMENT_ORIGINS,
  OPERATOR_COMMENT_ORIGINS,
  isOperatorAuthenticatedCommentOrigin,
  resolveTaskCommentOrigin,
} from "./types/task/task-log.js";
export type { TaskCommentOrigin } from "./types/task/task-log.js";
export { AGENT_LOG_LANES, agentLogRowCreditsForLane, agentLogRowCreditsTaskLane, agentLogLaneForAgentRole,
  AGENT_VALID_TRANSITIONS, DUPLICATE_OF_METADATA_KEY, HANDOFF_FROM_METADATA_KEY, TRANSFERRED_TO_METADATA_KEY, REPORT_ATTACHMENT_SOURCE, assertNotWorkspaceTaskMerge, isWorkspaceTask, WorkspaceTaskMergeError, normalizeAgentRoles } from "./types.js";
export { MAX_TASK_STEP_REPORTS, MAX_TASK_STEP_REPORT_SUMMARY_CHARS, appendTaskStepReport } from "./workflows/task-step-reports.js";
export {
  resolveEntryPointBranchAssignment,
  sanitizeBranchSegment,
  derivePerTaskBranchName,
  deriveAutoTaskBranchName,
  BranchWriteProvenanceError,
  isValidBranchGroupBranchName,
  validateBranchGroupBranchName,
  isValidTaskBranchName,
  validateTaskBranchName,
  classifyTaskBranchOrigin,
  isFusionDeletableBranch,
  isOperatorAttachEligibleBranch,
  resolveTaskPrHeadBranch,
  filterTasksByBranchGroup,
} from "./branch/branch-assignment.js";
export type {
  EntryPointAssignmentMode,
  EntryPointBranchAssignmentInput,
  EntryPointBranchAssignment,
  TaskBranchOrigin,
} from "./branch/branch-assignment.js";
export { customProviderRegistryKey } from "./ai/custom-provider-key.js";
export { ANTHROPIC_PROVIDER_ID, ANTHROPIC_API_KEY_PROVIDER_ID, toExecutionModelProviderId } from "./ai/anthropic-models.js";
export {
  ANTHROPIC_MODEL_MIN_CLAUDE_CODE_VERSION,
  buildAnthropicClaudeCodeIdentityHeaders,
  CLAUDE_CODE_CLIENT_VERSION_ENV,
  CLAUDE_CODE_IMPERSONATED_VERSION,
  compareClaudeCodeVersions,
  parseClaudeCodeVersion,
  resolveClaudeCodeClientVersion,
} from "./ai/claude-code-identity.js";
export { OPENAI_CODEX_PROVIDER_ID } from "./ai/openai-models.js";
export { detectImageMimeFromBytes } from "./i18n/image-mime.js";
export type { DetectedImageMime } from "./i18n/image-mime.js";
export { resolveUpdateAutomationSettings } from "./config/update-automation.js";
export {
  EXTERNALLY_MANAGED_UPDATES_ENV,
  EXTERNALLY_MANAGED_UPDATE_MESSAGE,
  resolveUpdatesExternallyManaged,
} from "./config/update-management.js";
/* FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821): mirrored from index.ts - see that block for why. */
export {
  classifySchemaDrift,
  describeSchemaDriftState,
  formatSchemaMarker,
  HOMEBREW_INSTALL_PREFIXES,
  HOMEBREW_PATH_MARKER,
  isHomebrewManagedPath,
  planSchemaRepair,
  resolveSchemaRepairInstallMethod,
  SCHEMA_REPAIR_BREW_UPGRADE,
  SCHEMA_REPAIR_INSTALL_METHODS,
  SCHEMA_REPAIR_PROHIBITIONS,
} from "./config/schema-repair.js";
export type {
  SchemaDriftInput,
  SchemaDriftState,
  SchemaDriftVerdict,
  SchemaRepairInstallMethod,
  SchemaRepairMethodInput,
  SchemaRepairPlan,
  SchemaRepairPlanInput,
  SchemaRepairStep,
} from "./config/schema-repair.js";
/* FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821): mirrored from index.ts - see that block for why. */
export { readEmbeddedClusterTarget } from "./postgres/embedded-coordinates.js";
export type { EmbeddedClusterTarget } from "./postgres/embedded-coordinates.js";
/*
FNXC:GateBarrelPlanLockPhrases 2026-12-12-02:42 (RUFU-1019 repair of RUFU-1430 drift):
The engine's planning-handoff-recovery classifier consumes the producer-exported lock phrase
vocabulary at MODULE SCOPE (it builds its anchored/contained refusal patterns from these arrays),
so the engine-core gate lane resolves them through THIS barrel. RUFU-1430 added the consumer side
without mirroring the exports here, and every engine-core test that transitively imports the
classifier died at import with `Cannot read properties of undefined (reading 'map')`. Mirrored from
index.ts; keep both in sync.

FNXC:GateBarrelPlanLockPhrases 2026-12-12-09:40 (RUFU-1162 merge reconciliation):
the standalone five-export block that carried these symbols was REMOVED during the RUFU-1162
squash merge: this branch's full postgres value-export mirror (mirrored below via
./postgres/index.js, which re-exports ./advisory-locks.js) carries the same five identifiers,
and a second root export of the same name is a duplicate-identifier error, not a shadow. The
RUFU-1019 repair remains satisfied by the full mirror.
*/
export { redactSecrets } from "./secrets/redact-secrets.js";
/*
FNXC:BearerTokenSink 2026-11-23-11:10 (RUFU-687):
The gate build resolves through `index.gate.ts`, so this line is not a copy of the one in `index.ts` --
omitting it breaks the merge gate and not the dev build. See secrets/redact-bearer-token.ts.
*/
export { redactBearerTokenArgs, redactBearerTokenMaterial } from "./secrets/redact-bearer-token.js";
export {
  evaluatePromptCondition,
  evaluatePromptConditionDetailed,
  resolveEffectivePluginSettings,
} from "./plugins/plugin-prompt-condition.js";
export type { PromptConditionEvaluationResult } from "./plugins/plugin-prompt-condition.js";
export { buildPreservedPlanRespecifyPatch, computePlanApprovalFingerprint, isPlanReviewSatisfied, resolvePlanApprovalRequired, supersedePlanReviewResults } from "./planner/plan-approval.js";
/* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408's per-card decision predicates are shared by the engine's release, execution-entry, and prompt seams. */
export {
  HUMAN_PLAN_APPROVAL_MESSAGE_MAX_LENGTH,
  HUMAN_PLAN_APPROVAL_REASON,
  HumanPlanApprovalMessageError,
  HumanPlanApprovalWorkflowError,
  HUMAN_PLAN_APPROVAL_NOTE_HEADING,
  formatApprovedHumanPlanNoteSection,
  resolveHumanPlanApprovalWorkflowSteps,
  /* FNXC:HumanPlanApproval 2026-09-15-07:30: FN-408 remediation — arming the requirement neutralizes Fast so the card can actually be planned, reviewed and decided. */
  resolveHumanPlanApprovalExecutionMode,
  buildHumanPlanApprovalCreationState,
  clearHumanPlanApprovalDecision,
  hasCurrentHumanPlanApproval,
  isHumanPlanApprovalDecidable,
  isHumanPlanApprovalEnabled,
  isHumanPlanApprovalPending,
  /* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408 execution-entry fence, deliberately separate from the planning-dispatch approval hold. */
  isTaskBlockedOnHumanPlanApproval,
  resolveApprovedHumanPlanNote,
  resolveCurrentHumanPlanApprovalDecision,
  resolvePlanReviewEpisodeId,
  sanitizeHumanPlanApprovalMessage,
} from "./planner/human-plan-approval.js";
/* FNXC:HumanMergeApproval 2026-09-17-18:09: FN-514's per-card DELIVERY predicates are shared by every merge door, the graph boundary, the operator routes and the browser bundle. */
export {
  HUMAN_MERGE_APPROVAL_BLOCKER,
  HUMAN_MERGE_APPROVAL_HOLD_MARKER,
  HUMAN_MERGE_APPROVAL_MESSAGE_MAX_LENGTH,
  HUMAN_MERGE_DECISION_ACTIONS,
  HUMAN_MERGE_DECISION_REVOKED,
  HUMAN_MERGE_REJECTION_BLOCKER,
  HUMAN_MERGE_REJECTION_HEADING,
  HumanMergeApprovalMessageError,
  buildDuplicatedHumanMergeApprovalState,
  buildHumanMergeApprovalCreationState,
  buildHumanMergeHoldMarker,
  clearHumanMergeApprovalDecision,
  describeHumanMergeContentSignature,
  describeHumanMergeHoldSignature,
  describeHumanMergeTargetSignature,
  encodeHumanMergeCandidateToken,
  formatHumanMergeRejectionSection,
  getHumanMergeApprovalBlocker,
  hasCurrentHumanMergeApproval,
  hasInFlightHumanMergeCreatePrIntent,
  isHumanMergeApprovalBlocker,
  isHumanMergeApprovalEnabled,
  isSameHumanMergeCandidate,
  isValidHumanMergeCandidate,
  nextHumanMergeRemediationGeneration,
  parseHumanMergeDecisionAction,
  readHumanMergeHoldSignature,
  resolveHumanMergeDecision,
  resolveHumanMergeLockGeneration,
  resolvePendingHumanMergeRejection,
  sanitizeHumanMergeInstruction,
  sanitizeHumanMergeNote,
  toggleHumanMergeApprovalState,
} from "./merge/human-merge-approval.js";
export type {
  HumanMergeApprovalDecision,
  HumanMergeApprovalEvidence,
  HumanMergeApprovalState,
  HumanMergeCandidateIdentity,
  HumanMergeDecisionAction,
  HumanMergeDecisionReceipt,
  HumanMergeDeliveryAction,
  HumanMergeRejection,
  HumanMergeRejectionState,
  HumanMergeTargetDescriptor,
  HumanMergeTargetRepository,
} from "./merge/human-merge-approval.js";
export { describeHumanMergeTaken } from "./task-store/human-merge-approval-ops.js";
export type { HumanMergeMutationRefusal, HumanMergeMutationResult, HumanMergeTakenEvidence, RecordHumanMergeDecisionInput, SetHumanMergeApprovalLockInput, UpdateHumanMergeReceiptInput, UpdateHumanMergeRejectionInput } from "./task-store/human-merge-approval-ops.js";
/*
FNXC:PlanPremiseAuthoring 2026-11-25-18:29 (RUFU-894):
Mirrored from index.ts for the same reason the integrity report below is: the engine's deterministic
spec-validation lane (`spec-validation/plan-premise-grammar.ts`) and the release door import the shared
premise predicate from `@fusion/core`, and under the gate bundle that import resolves here. A name missing
from this barrel is not a type error at the call site — it is a gate slice that fails to boot.
*/
export { PLAN_PREMISE_KINDS, PLAN_PREMISES_CONTRACT_REASONS, PLAN_PREMISES_BULLETS_ONLY_RULE, findPlanPremisesContractViolation, parsePlanPremises } from "./planner/plan-premises.js";
export type { PlanPremise, PlanPremiseKind, PlanPremisesContractReason, PlanPremisesParseResult } from "./planner/plan-premises.js";
/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
Mirrored from index.ts (RUFU-453 precedent: a symbol added to index.ts only binds undefined inside
the gate slice and nothing ordinary catches it). The engine's dangling checker
(task-document-references.ts) and premise-shape gate (plan-premise-shape.ts) consume this shared
marker definition, and under the engine-core gate bundle `@fusion/core` resolves here.
*/
export { ARTIFACT_MARKER_TOKEN, ARTIFACT_MARKER_COMPACT, ARTIFACT_MARKER_GRAMMAR, declaresNewArtifactMarker } from "./planner/artifact-marker-grammar.js";
export { canonicalizePlan, createCurrentPlanEvidence, diffSpecLocks, isSpecLockActive, isUnavailablePlanLockError, PLAN_LOCK_UNAVAILABLE_DIAGNOSTIC, SPEC_LOCK_H2_HEADING_PATTERN_SOURCE, SPEC_LOCK_PARSER_VERSION, SPEC_LOCK_SECTION_ALIASES, UnavailablePlanLockError } from "./planner/spec-lock.js";
export { evaluateSpecDrift, hasPriorLockDivergence, isCurrentSpecDriftReport } from "./planner/drift-report.js";
export type { CanonicalPlan, CanonicalPlanSection, CurrentPlanEvidence, PlanEvidenceBindings, SpecLock, SpecLockDiff, SpecLockSection, SpecLockSectionAlias, SpecParseReason } from "./planner/spec-lock.js";
/*
FNXC:SpecShapeRepair 2026-12-16-17:30 (RUFU-752):
Named exports in BOTH barrels (index.ts and index.gate.ts): the engine's repair seams and the
symptom harness consume `collapseDuplicateSpecSections` through the package surface, and the
barrel-parity guard refuses a one-sided export.
*/
export { collapseDuplicateSpecSections } from "./planner/spec-shape-repair.js";

export type { SpecShapeRepairChanged, SpecShapeRepairNoChange, SpecShapeRepairReason, SpecShapeRepairResult } from "./planner/spec-shape-repair.js";
/*
FNXC:SpecLockGuard 2026-11-19-10:15 (RUFU-535):
Mirrored from index.ts: the named-cause probe is core-owned so every lock-attempt surface and the
read-only census classify a spec the same way; `specLockBindings` and `readTaskPlanPrompt` travel with
it because a census that derives bindings or reads the spec by another route can disagree with the
real approval attempt. The engine-core merge gate aliases `@fusion/core` to THIS barrel, so a one-sided
edit binds `undefined` there and fails silently.
*/
export { classifyCanonicalPlan, probeSpecLockReadiness, SPEC_LOCK_EXPECTED_HEADINGS } from "./planner/spec-lock-probe.js";
export type { SpecLockClassificationContext, SpecLockDisposition, SpecLockLockableVerdict, SpecLockProbeInput, SpecLockRecoveryOwner, SpecLockUnavailableVerdict, SpecLockVerdict } from "./planner/spec-lock-probe.js";
export { specLockBindings } from "./store.js";
export { readTaskPlanPrompt } from "./task-store/patchnode-plan-source.js";
/*
FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
Mirrored from index.ts: the one-generation-per-section report and its publication refusal are reached
transitively by the gate files through task-update.ts and the planning write path, so the gate barrel
must name them the same way the full barrel does.
*/
export { assertPromptDocumentPublishable, inspectPromptDocument, isDuplicatedPromptSectionError, isPromptDocumentUnpublishableError, DuplicatedPromptSectionError, PromptDocumentUnpublishableError } from "./tasks/prompt-document-integrity.js";
export type { PromptDocumentIntegrityReport, PromptIntegrityIssue, PromptIntegrityIssueKind } from "./tasks/prompt-document-integrity.js";
export { mergeReDerivedSteps } from "./tasks/step-rederivation.js";
export type { StepReDerivationResult } from "./tasks/step-rederivation.js";
export type { DriftAlignment, DriftFinding, DriftFindingCategory, DriftFindingKind, DriftReport } from "./planner/drift-report.js";
export type { PlanApprovalMode } from "./planner/plan-approval.js";
export { isActiveNearDuplicateColumn, isNearDuplicateCanonicalInactive } from "./duplicates/near-duplicate-canonical.js";
export { resolveNearDuplicateCanonicalFlags } from "./duplicates/near-duplicate-canonical-flags.js";
export type { NearDuplicateCanonicalState } from "./duplicates/near-duplicate-canonical.js";
export * from "./tasks/frontend-ux-policy.js";
export * from "./tasks/terminal-failure-auto-recovery.js";
export * from "./tasks/original-description-policy.js";
export * from "./tasks/spec-header-policy.js";
export * from "./planner/planning-plan-md.js";
export * from "./tasks/file-scope-classification.js";
export {
  WAKE_DELTA_ASSIGNED_TASKS_CAP,
  rankAssignedTasksForWakeDelta,
  formatAssignedTasksWakeDeltaSection,
} from "./agents/assigned-task-ranking.js";
export type {
  AssignedTaskLike,
  AssignedTaskRankTier,
  RankedAssignedTaskLine,
  RankAssignedTasksForWakeDeltaResult,
} from "./agents/assigned-task-ranking.js";
/*
FNXC:AgentStallDiagnostics 2026-11-19-06:23 (RUFU-247):
Mirror of the `index.ts` exports above. Load-bearing, not cosmetic: the `engine-core` merge-gate vitest
project aliases `@fusion/core` to the gate bundle, and `agent-tools.ts` reads the agent-tool surface
through it, so a gate-barrel omission resolves `formatAgentDiagnosticLines` as `undefined` in that lane
while every ordinary run stays green. Same both-barrels rule RUFU-204 pins for `assertAgentLogTaskId`.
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
FNXC:AgentLaneState 2026-11-28-06:29 (RUFU-1224): mirrored from `index.ts`. A symbol exported by one
barrel and not the other makes an engine-lane import resolve under vitest and vanish in the gate build.
*/
export {
  AGENT_LANE_DOWN_LINE_PREFIX,
  AGENT_LANE_UP_LINE,
  classifyAgentLaneState,
  formatAgentLaneStateLine,
  isAgentLaneDown,
} from "./agents/agent-lane-state.js";
export type { AgentLaneState } from "./agents/agent-lane-state.js";
/*
FNXC:AssignedAgentLaneDown 2026-11-28-10:40 (RUFU-1224): mirrored from `index.ts`. The sweep that authors
the episode lives in engine and the derivation that reads it lives in core, so an export present in one
barrel and absent from this one makes the gate build fail to resolve the notice id the sweep is named for.
*/
export {
  ASSIGNED_AGENT_LANE_DOWN_HISTORY_PREFIX,
  ASSIGNED_AGENT_LANE_DOWN_METADATA_KEY,
  ASSIGNED_AGENT_LANE_DOWN_NOTICE_PREFIX,
  ASSIGNED_AGENT_LANE_DOWN_REFRESH_FLOOR_MS,
  ASSIGNED_AGENT_LANE_DOWN_STALL_CODE,
  ASSIGNED_AGENT_LANE_DOWN_STALL_SENTENCE,
  assignedAgentLaneDownEpisodeIsLive,
  assignedAgentLaneDownEpisodeMatches,
  assignedAgentLaneDownEpisodePatch,
  assignedAgentLaneDownEpisodeSignature,
  assignedAgentLaneDownNoticeBucket,
  assignedAgentLaneDownNoticeId,
  assignedAgentLaneDownSignature,
  assignedAgentLaneDownStallSentence,
  assignedAgentLaneDownRefreshDue,
  clearAssignedAgentLaneDownPatch,
  deriveAssignedAgentLaneDownStall,
  formatAssignedAgentLaneDownHistoryLine,
  formatAssignedAgentLaneDownNotice,
  laneOwnerReasonCode,
  readAssignedAgentLaneDownEpisode,
} from "./tasks/assigned-agent-lane-down.js";
export type {
  AssignedAgentLaneDownEpisode,
  LaneDownCard,
  LaneOwnerSnapshot,
} from "./tasks/assigned-agent-lane-down.js";
export {
  collectAgentAssignedCards,
  formatAgentAssignedCardLines,
  formatAgentAssignedCardsCompact,
  formatAgentDiagnosticLines,
  formatAgentErrorRecoveryLine,
  formatProjectAttributionLine,
  loadAgentPendingApprovalCounts,
  truncateAgentDiagnosticText,
  withAgentPendingApprovalCounts,
} from "./agents/agent-diagnostic-projection.js";
export type {
  AgentApprovalCountStore,
  AgentAssignedCardRow,
  AgentAssignedCardsResult,
  AgentAssignedCardStore,
  AgentDiagnosticProjectionInput,
  ProjectAttribution,
} from "./agents/agent-diagnostic-projection.js";
export { MAX_TASK_LIST_TEXT_CHARS, clampTaskListText, formatTaskListText } from "./tasks/task-list-format.js";
/* FNXC:TaskListNarrowingHonesty 2026-12-15-01:20 (RUFU-1338): the search surfaces' own narrowing hint. */
export { TASK_SEARCH_TRUNCATION_HINT } from "./tasks/task-list-format.js";
/*
FNXC:TaskOwnershipRead 2026-12-18-19:46 (RUFU-1096):
Mirrored from index.ts — the engine-core merge-gate project resolves @fusion/core through THIS
barrel, so the ownership derivation must be exported here too or every engine surface resolves
`undefined` in the gate project.
*/
export {
  deriveTaskOwnership,
  formatTaskOwnershipToken,
  formatTaskOwnershipLine,
  decideTaskOwnershipRebind,
  formatTaskOwnershipRebindRefusal,
  MAX_TASK_OWNERSHIP_TOKEN_CHARS,
  type TaskOwnership,
  type TaskOwnershipState,
  type TaskOwnershipUnknownReason,
  type TaskOwnershipInput,
  type TaskOwnershipWorkItem,
  type TaskOwnershipEnrichment,
  type TaskOwnershipRebindDecision,
  type DeriveTaskOwnershipOptions,
} from "./tasks/task-ownership.js";
/*
FNXC:TaskListNarrowingHonesty 2026-12-15-01:05 (RUFU-1338):
The engine-core merge-gate project resolves @fusion/core to this barrel, so an engine test that imports
applyTaskListNarrowing would fail here without this line (a red gate, not a missing symbol).
*/
export { applyTaskListNarrowing } from "./tasks/task-list-filter.js";
export type { TaskListNarrowingOptions, TaskListNarrowingResult } from "./tasks/task-list-filter.js";
export { TASK_BOARD_READ_CAVEAT } from "./agent-tool-descriptions.js";
export { collectTaskCommentEntries, renderTaskCommentSection, resolveAdvertisedCommentIds, MAX_COMMENT_LOOKUP_IDS } from "./tasks/task-comment-read.js";
export type { TaskCommentEntry } from "./tasks/task-comment-read.js";
/*
FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
Gate-barrel half of the strict operator-comment predicate export. The engine-core merge-gate vitest
project resolves @fusion/core through this barrel; an index.ts-only export binds undefined here.
*/
export { OPERATOR_COMMENT_AUTHOR, isOperatorCommentAuthor, describeOperatorCommentAuthor } from "./tasks/comment-author.js";
export type { OperatorCommentAuthorClass } from "./tasks/comment-author.js";
export {
  taskCommentLaneRole,
  taskCommentAuthorType,
  taskCommentDeliveryId,
  resolveTaskCommentRecipient,
  renderTaskCommentMessage,
  describeTaskCommentDelivery,
  deliverTaskComment,
} from "./tasks/task-comment-delivery.js";
export { deliverTaskCommentFromStore } from "./tasks/task-comment-delivery-host.js";
export type { TaskCommentTaskFacts, TaskCommentStoreHost, DeliverTaskCommentFromStoreInput } from "./tasks/task-comment-delivery-host.js";
/*
FNXC:SpecChangeReentry 2026-12-16-12:43 (RUFU-816):
Mirror of the `index.ts` export block — the engine-core merge-gate vitest project resolves
`@fusion/core` through THIS reduced barrel, so a one-barrel-only export binds `undefined` there. Keep
the two blocks in sync with the delivery-seam family.
*/
export { isPlanningRoleAgent } from "./tasks/task-comment-delivery.js";
export type { TaskCommentIntent } from "./tasks/task-comment-delivery.js";
export {
  SPEC_CHANGE_REPLAN_EPISODE_KEY,
  SPEC_CHANGE_REPLAN_ATTEMPT_BOUND,
  hasCurrentPlanEvidence,
  isSpecChangeRequestFulfilled,
  specChangeReplanDisposition,
  specChangeReentryRefusalFor,
  buildSpecChangeReentryPatch,
  applySpecChangeReentry,
  writeSpecChangeReentryHistoryLine,
  readSpecChangeReplanEpisode,
} from "./tasks/task-spec-change-reentry.js";
export type {
  SpecChangeReplanOutcome,
  SpecChangeReentryRefusal,
  SpecChangeReentryTaskFacts,
  SpecChangeReentryStoreHost,
  SpecChangeReentryLogSink,
  SpecChangeReentryResult,
  SpecChangeReplanEpisode,
} from "./tasks/task-spec-change-reentry.js";
export type {
  TaskCommentLane,
  TaskCommentRecipientVia,
  TaskCommentUnroutedReason,
  TaskCommentRungSkip,
  TaskCommentDeliveryOutcome,
  TaskCommentSource,
  TaskCommentColumnBinding,
  TaskCommentRecipientInput,
  TaskCommentRecipient,
  TaskCommentMessageSink,
  TaskCommentLogSink,
  TaskCommentDeliveryInput,
  TaskCommentDeliveryResult,
} from "./tasks/task-comment-delivery.js";
export {
  DEFAULT_TOOL_OUTPUT_MAX_CHARS,
  TOOL_OUTPUT_UNLIMITED_SETTING_VALUE,
  buildToolOutputTruncationMarker,
  clampToolOutputText,
  clampToolOutputBlocks,
  resolveAgentToolOutputMaxChars,
  resolveToolOutputBudget,
} from "./tool-output-budget.js";
export { MOCK_PROVIDER_ID } from "./ai/mock-provider-constants.js";
export type { MockProviderId, MockSessionPurpose } from "./ai/mock-provider-constants.js";
export { ZAI_PROVIDER_ID } from "./ai/zai-provider.js";
export { GROK_API_BASE_URL, GROK_CLI_PROVIDER_ID, XAI_PROVIDER_ID, hydrateGrokApiKeyFromUserSettings, isGrokApiKeyFusionVisible, projectPiXaiModelsToGrokCli } from "./ai/grok-provider.js";
export {
  resolveWorktrunkSettings,
  requiresWorktrunkInstallVerification,
  validateWorktrunkSettings,
  DEFAULT_WORKTRUNK_SETTINGS,
} from "./config/worktrunk-settings.js";
export {
  resolveEffectiveMcpServers,
  mapPluginMcpServerContribution,
  materializeMcpServerSecrets,
  materializeMcpServersSecrets,
  importMcpServersJson,
  exportMcpServersJson,
} from "./config/mcp-config.js";
export { createProjectScopedPluginMcpProvider } from "./plugin-mcp-servers.js";
export type {
  McpSecretReaderIdentity,
  McpSecretReader,
  ResolvedMcpStdioTransport,
  ResolvedMcpSseTransport,
  ResolvedMcpStreamableHttpTransport,
  ResolvedMcpServerDefinition,
  McpSecretResolutionError,
  McpSecretResolutionResult,
  McpSecretImportDescriptor,
  McpServersImportResult,
} from "./config/mcp-config.js";
export {
  getMcpDiscoverySources,
  parseDiscoveredMcpServersFromFile,
  type McpDiscoverySource,
  type McpDiscoverySourcesOptions,
  type DiscoveredMcpServer,
} from "./config/mcp-discovery.js";
export {
  resolveAgentMemoryInclusionMode,
  type AgentMemoryInclusionModeSource,
  type ResolveAgentMemoryInclusionModeInput,
  type ResolvedAgentMemoryInclusionMode,
} from "./agents/agent-memory-mode.js";
export type { TaskReviewData, TaskReviewSummary, TaskReviewItem, TaskReviewVerdict, TaskReviewerType } from "./types.js";
export type {
  TaskCommitAssociation,
  TaskCommitAssociationConfidence,
  TaskCommitAssociationMatchSource,
  CommitAssociationDiffBackfillReport,
  PluginActivation,
  PluginActivationInput,
} from "./types.js";
export * from "./mesh/mesh-replication-protocol.js";
export * from "./mesh/mesh-task-replication.js";
export * from "./mesh/shared-mesh-state.js";
export {
  BUILTIN_AGENT_PROMPTS,
  buildPlanningDuplicatePolicyInstruction,
  resolveAgentPrompt,
  buildTriageHeartbeatGuidance,
  buildConciseTriageHeartbeatGuidance,
  TRIAGE_HEARTBEAT_PATROL_DISABLED_INSTRUCTION,
  getAvailableTemplates,
  getTemplatesForRole,
} from "./agents/agent-prompts.js";
export {
  parseWorkflowIr,
  serializeWorkflowIr,
  stripApprovalBypassFlags,
  WorkflowIrError,
  DEFAULT_WORKFLOW_COLUMN_IDS,
  WORKFLOW_SETTING_TYPES,
  SETTING_RENDER_WIDGETS,
} from "./workflows/workflow-ir.js";
export {
  analyzeWorkflowLifecycle,
  type AnalyzeWorkflowLifecycleOptions,
  type WorkflowLifecycleWarning,
  type WorkflowLifecycleWarningCode,
} from "./workflows/workflow-lifecycle-validation.js";
export type {
  WorkflowIr,
  WorkflowIrV1,
  WorkflowIrV2,
  WorkflowIrNode,
  WorkflowIrEdge,
  WorkflowIrNodeKind,
  WorkflowIrColumn,
  WorkflowIrColumnTrait,
  WorkflowColumnAgent,
  WorkflowColumnRecovery,
  WorkflowColumnOnStale,
  WorkflowHoldRelease,
  WorkflowJoinMode,
  WorkflowJoinBranchFailure,
  // Step-inversion (KTD-3/12/13): foreach / artifacts / custom-field IR types.
  WorkflowForeachConfig,
  WorkflowLoopConfig,
  WorkflowLoopExitCondition,
  WorkflowOptionalGroupConfig,
  OptionalStepRevisionBudget,
  WorkflowIrArtifact,
  WorkflowFieldDefinition,
  WorkflowFieldType,
  WorkflowFieldOption,
  WorkflowFieldRender,
  // Workflow-settings (U1): typed setting declaration IR types.
  WorkflowSettingDefinition,
  WorkflowSettingType,
  WorkflowSettingOption,
  WorkflowSettingRender,
  // CLI Agent Executor (U7): node-config executor typing.
  WorkflowNodeExecutorKind,
  WorkflowNodeExecutorConfig,
} from "./workflows/workflow-ir-types.js";
export {
  DEFAULT_MAX_REWORK_CYCLES,
  MAX_REWORK_CYCLES_CAP,
  ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
  resolveMaxReworkCycles,
  resolveOptionalStepRevisionBudget,
} from "./workflows/workflow-ir-types.js";
export {
  instanceNodeId,
  parseInstanceNodeId,
  resolveColumnAgentBinding,
  resolveEffectiveAgent,
} from "./agents/column-agent-resolver.js";
export type {
  ParsedInstanceNodeId,
  EffectiveAgentInput,
  EffectiveAgentResult,
} from "./agents/column-agent-resolver.js";
export { BUILTIN_CODING_WORKFLOW_IR } from "./workflows/builtin-coding-workflow-ir.js";
export { PLAN_REVIEW_GROUP_ID } from "./workflows/builtin-plan-review-group.js";
export { BUILTIN_MARKETING_WORKFLOW_IR } from "./workflows/builtin-marketing-workflow-ir.js";
export { evaluateForeachMergeProof } from "./workflow-merge-proof.js";
export type { ForeachMergeProof, ForeachMergeProofInput } from "./workflow-merge-proof.js";
export {
  resolveWorkflowOptionalSteps,
  resolveDefaultOnOptionalGroupIds,
  isWorkflowOptionalGroupEnabled,
  isReportingOnlyOptionalGroup,
} from "./workflows/workflow-optional-steps.js";
export type { ResolvedWorkflowOptionalStep } from "./workflows/workflow-optional-steps.js";
export { resolveWorkflowStepVerdictRequirement } from "./workflows/review-verdict-authority.js";
export type { WorkflowStepVerdictRequirementInput } from "./workflows/review-verdict-authority.js";
export {
  FAST_LANE_STEP_NAME,
  FAST_LANE_SKIP_VALUE,
  FAST_MODE_BYPASS_ACTOR,
  FAST_LANE_STEP_REVIEW_ROUTE_VALUE,
  isFastExecutionMode,
  isFastLaneSkippableCustomNode,
  isFastLaneBypassedTemplateNode,
  resolveFastLaneRoute,
} from "./workflows/workflow-fast-lane.js";
export type { FastLaneRoute, FastLaneTask } from "./workflows/workflow-fast-lane.js";
export { deriveRequiredPreMergeStepIds, resolveRequiredPreMergeStepIds, resolvePreMergeGateForTask } from "./merge/required-pre-merge-steps.js";
export type { ResolvedPreMergeGate } from "./merge/required-pre-merge-steps.js";
export { resolveStepReopenPolicy } from "./workflows/workflow-step-reopen-policy.js";
/* FNXC:ReviewLaneRecommendations 2026-08-26-07:34: shared with the engine so a review-lane projection is screened by the same rule as the store boundary. */
export { normalizeTaskRecommendations } from "./tasks/recommendation-validation.js";
export type { StepReopenPolicy } from "./workflows/workflow-step-reopen-policy.js";
export {
  applyPromptOverridesToIr,
  enumeratePromptBearingWorkflowNodes,
  isPromptBearingWorkflowNode,
  normalizeWorkflowPromptOverrides,
} from "./workflows/workflow-prompt-overrides.js";
export type { WorkflowPromptDefault, WorkflowPromptOverrides } from "./workflows/workflow-prompt-overrides.js";
export { BUILTIN_STEPWISE_CODING_WORKFLOW_IR } from "./workflows/builtin-stepwise-coding-workflow-ir.js";
export { BUILTIN_STEPWISE_FINAL_REVIEW_CODING_WORKFLOW_IR } from "./workflows/builtin-stepwise-final-review-coding-workflow-ir.js";
export { BUILTIN_PR_WORKFLOW_IR } from "./workflows/builtin-pr-workflow-ir.js";
export { BUILTIN_LEAD_GENERATION_WORKFLOW_IR } from "./workflows/builtin-lead-generation-workflow-ir.js";
export {
  BUILTIN_WORKFLOW_SETTINGS,
  BUILTIN_MOVED_WORKFLOW_SETTINGS,
  BUILTIN_TRIAGE_POLICY_SETTINGS,
  BUILTIN_OVERSIGHT_SETTINGS,
  DEFAULT_PLANNER_OVERSEER_EXECUTOR_STUCK_AFTER_MS,
  DEFAULT_PLANNING_TIMEOUT_MS,
  DEFAULT_PLAN_REVIEW_REPLAN_CAP,
  DEFAULT_WORKFLOW_STEP_TIMEOUT_MS,
  DEFAULT_WORKFLOW_REVIEW_STEP_TIMEOUT_MS,
  PLANNER_HEARTBEAT_PATROL_ENABLED_SETTING_ID,
  MEMORY_CONSOLIDATION_ENABLED_SETTING_ID,
  renderTriagePolicyPlaceholders,
} from "./workflows/builtin-workflow-settings.js";
/*
FNXC:WorkflowStepTimeoutLane 2026-11-18-02:25 (RUFU-684):
Mirrored from index.ts per this file's maintenance rule. It must be mirrored, not skipped, because the
executor module that consumes it (`executor/execute-workflow-step.ts`) is reached transitively by graph
nodes, and RUFU-453 measured what an export the gate barrel lacks does to a statically-analyzable import:
the binding is `undefined` and the call throws inside whichever lane happened to load it.
*/
export {
  WORKFLOW_STEP_TIMEOUT_LANES,
  WORKFLOW_STEP_TIMEOUT_FLOOR_MS,
  asWorkflowStepTimeoutLane,
  isPlanReviewPromptStep,
  isReviewTypePromptStep,
  classifyWorkflowPromptStepLane,
  resolveWorkflowStepTimeoutBudget,
} from "./workflows/workflow-step-timeout-lane.js";
export type {
  WorkflowStepTimeoutLane,
  WorkflowStepTimeoutKnob,
  WorkflowStepTimeoutBudget,
  WorkflowPromptStepInput,
} from "./workflows/workflow-step-timeout-lane.js";
export {
  BUILTIN_SEAM_PROMPTS,
  builtinPromptConfig,
  builtinSeamPrompt,
} from "./workflows/builtin-workflow-prompts.js";
export {
  MOVED_SETTINGS_KEYS,
  SETTINGS_MIGRATION_VERSION,
  SETTINGS_MIGRATION_MARKER_KEY,
  isMovedSettingsKey,
  stripMovedSettingsKeys,
  patchContainsMovedKey,
} from "./config/moved-settings.js";
export {
  ensureGitRepositoryForProjectPath,
  ensureProjectGitReadiness,
  GitRepositoryInitializationError,
  WorkspaceRepoValidationError,
  detectWorkspaceRepos,
  isWorkspaceRootGitRepository,
  addWorkspaceRepo,
  loadWorkspaceConfig,
  saveWorkspaceConfig,
  removeWorkspaceConfig,
  setWorkspaceModeInConfig,
  applyWorkspaceModeToggle,
  withWorkspaceModeLock,
  WORKSPACE_ROOT_GIT_REPOSITORY_REASON,
  WORKSPACE_ROOT_GIT_REPOSITORY_REFUSAL,
} from "./git/git-repository.js";
export type {
  GitRepositoryCommandResult,
  GitRepositoryCommandRunner,
  GitRepositoryEnsureOutcome,
  EnsureGitRepositoryOptions,
  ProjectGitReadiness,
  WorkspaceConfig,
  WorkspaceRepoValidationReason,
  WorkspaceModeToggleOps,
  WorkspaceModeToggleResult,
} from "./git/git-repository.js";
export {
  WELL_KNOWN_INTEGRATION_BRANCHES,
  selectIntegrationBranch,
  ensureIntegrationBranchLocalRef,
} from "./git/integration-branch-readiness.js";
export type {
  IntegrationBranchSource,
  IntegrationBranchSelectionInput,
  IntegrationBranchSelection,
  IntegrationBranchReconciliation,
  EnsureIntegrationBranchLocalRefOptions,
} from "./git/integration-branch-readiness.js";

// ── Trait model (U2) ─────────────────────────────────────────────────
export type {
  TraitDefinition,
  TraitFlags,
  TraitConfigSchema,
  TraitConfigField,
  TraitHookDescriptors,
  TraitHookKind,
  TraitHookImpl,
  RestrictedTraitFlag,
} from "./workflows/trait-types.js";
export { RESTRICTED_TRAIT_FLAGS, traitHookKey } from "./workflows/trait-types.js";
export {
  TraitRegistry,
  TraitRegistrationError,
  getTraitRegistry,
  getTrait,
  listTraits,
  resolveColumnFlags,
  validateColumnTraits,
  assertColumnTraitsValid,
  ColumnTraitValidationError,
  registerTraitHookImpl,
  __resetTraitRegistryForTests,
} from "./workflows/trait-registry.js";
export type {
  TraitRegistrationReason,
  TraitViolation,
  TraitViolationCode,
  TraitViolationSeverity,
  TraitAuditWarning,
} from "./workflows/trait-registry.js";
/* FNXC:WorkflowResolvedColumns 2026-07-30-15:05: column-ROLE predicates must be in the GATE barrel
   too — the engine-core gate project resolves @fusion/core to the bundle built from THIS file, so an
   export present only in index.ts is undefined at runtime under the gate. */
export {
  isIntakeColumnRole,
  isPreImplementationColumnRole,
  isHoldColumnRole,
  isWipColumnRole,
  isReviewColumnRole,
  isCompleteColumnRole,
  isTerminalColumnRole,
  isArchivedColumnRole,
} from "./column-roles.js";
export type { ColumnRoleTraitFlags } from "./column-roles.js";
export {
  BUILTIN_TRAIT_IDS,
  BUILTIN_TRAIT_DEFINITIONS,
  registerBuiltinTraits,
} from "./workflows/builtin-traits.js";
export type { BuiltinTraitId } from "./workflows/builtin-traits.js";
// Step-inversion U12 (KTD-12): step-parser registry + built-ins.
export {
  StepParserRegistry,
  StepParserRegistrationError,
  getStepParserRegistry,
  registerStepParser,
  getStepParser,
  listStepParsers,
  unregisterStepParser,
  registerBuiltinStepParsers,
  parseStepHeadings,
  matchStepHeadings,
  parseJsonSteps,
  /* FNXC:StepNameIntegrity 2026-11-18-14:23 (RUFU-625): gate barrel mirror of the root barrel export -
     the step name-shape rule is one predicate and both barrels must carry it. */
  classifyStepName,
  isStepNamePersistable,
  describeStepNameViolation,
  StepNameValidationError,
  stepIntegrityDriftWarning,
  /* FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625): gate barrel mirror of the root barrel export. */
  auditStepListIntegrity,
  /* FNXC:StepNameIntegrity 2026-11-20-16:29 (RUFU-625): gate barrel mirror of the root barrel export - the
     stored-list drift inventory the operator audit counts must be reachable through both barrels. */
  auditStoredStepListIntegrity,
  describeStepIntegrityViolations,
  hasStepDuplicateProvenance,
  /* FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625): gate barrel mirror of the root barrel export - the
     one duplicate rule both barrels must carry. */
  isStepDuplicateJustified,
  /* FNXC:StepNameIntegrity 2026-12-04-07:10 (RUFU-625, code review P0): gate barrel mirror of the root barrel
     export. The remediation verification gate predicate is the delegate behind `isStepDuplicateJustified`
     and the operator audit calls it by name; a barrel that carries only the delegatee is the half-rule shape
     that made a remediation wave read as corruption. */
  isRemediationVerificationGateStep,
  validateStepDependencies,
  StepDependencyValidationError,
  resolveAuthoredStepHeadingOffset,
  /* FNXC:StepDependencyValidation 2026-11-11-08:26 (RUFU-545): gate barrel mirror of the root barrel
     export - the frame resolver is one rule and both barrels must carry it. */
  resolveStepHeadingLabelFrame,
  PROMPT_STEP_PARSER_ID,
  __resetStepParserRegistryForTests,
} from "./tasks/step-parsers.js";
export type {
  StepParser,
  StepHeadingMatch,
  StepParseResult,
  ParsedStep,
  StepParserRegistrationReason,
  StepDependencyCoordinate,
  StepDependencyValidationReason,
  StepHeadingLabelFrame,
  StepNameViolation,
  StepIntegrityViolation,
  StepIntegrityViolationKind,
  StepListIntegrityVerdict,
} from "./tasks/step-parsers.js";
export {
  registerDefaultWorkflowHooks,
  __resetDefaultWorkflowHooksForTests,
} from "./workflows/default-workflow-hooks.js";
// ── Typed transition contract + crash-safe marker (U3) ───────────────
export type {
  TransitionRejection,
  TransitionRejectionCode,
  TransitionResult,
  TransitionPending,
} from "./tasks/transition-types.js";
export {
  TRANSITION_REJECTION_CODES,
  makeTransitionRejection,
  makeTransitionPending,
  transitionOk,
  transitionRejected,
  serializeTransitionRejection,
  deserializeTransitionRejection,
  serializeTransitionPending,
  deserializeTransitionPending,
} from "./tasks/transition-types.js";
export type {
  TransitionPendingDbHandle,
  ReconcileHooksResult,
} from "./tasks/transition-pending.js";
// ── U4: workflow-resolved transition adjacency + flag accessor ───────────────
export {
  resolveColumnAdjacency,
  resolveAllowedColumns,
  workflowHasColumn,
} from "./workflows/workflow-transitions.js";
export type { ColumnAdjacency } from "./workflows/workflow-transitions.js";
// ── U8: pre-evaluated plugin gate verdicts (KTD-2) ───────────────────────────
export {
  findWorkflowColumn,
  resolveColumnPluginGates,
} from "./plugins/plugin-gate-verdict.js";
export type { PluginGateVerdict, ColumnPluginGate } from "./plugins/plugin-gate-verdict.js";
// ── U6: workflow capacity (WIP) resolution shared by store + sweep ───────────
export { resolveColumnCapacity, DEFAULT_WORKFLOW_POOL_ID, resolveCapacityPoolId, resolveWorktreeCapacityLimit, resolveMaxConcurrentSetting, resolveMaxPlanningConcurrencySetting, resolveEffectiveConcurrency, DEFAULT_MAX_CONCURRENT, DEFAULT_MAX_PLANNING_CONCURRENCY, DEFAULT_MAX_WORKTREES } from "./workflows/workflow-capacity.js";
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): per-node planning-cap ladder resolver. */
export { resolveNodePlanningCap, type NodePlanningCapResolution, type NodePlanningCapSource, type NodePlanningCapNodeInput } from "./workflows/node-planning-cap.js";
export type { ColumnCapacity } from "./workflows/workflow-capacity.js";
// ── U5: workflow lifecycle reconciliation (switch / edit / delete) ───────────
export {
  OccupiedColumnsError,
  InvalidRehomeTargetError,
  IncompatibleFieldChangeError,
  resolveEntryColumnId,
  resolveSwitchReconciliation,
  resolveSwitchContinuationReconciliation,
  computeRemovedOccupiedColumns,
  computeIncompatibleFieldChanges,
  assertRehomeTargetValid,
  setReconciliationAbort,
  runReconciliationAbort,
  __resetReconciliationAbortForTests,
} from "./workflows/workflow-reconciliation.js";
export type {
  SwitchReconciliation,
  SwitchContinuationRow,
  SwitchContinuationReconciliation,
  ColumnOccupancy,
  IncompatibleFieldChange,
  ReconciliationAbort,
  ReconciliationAbortContext,
} from "./workflows/workflow-reconciliation.js";
export {
  validateCustomFieldPatch,
  applyFieldDefaults,
  reconcileFieldsOnWorkflowChange,
  makeCustomFieldRejection,
  CustomFieldRejectionError,
  CUSTOM_FIELD_REJECTION_CODES,
} from "./tasks/task-fields.js";
export type {
  CustomFieldRejection,
  CustomFieldRejectionCode,
  CustomFieldPatchResult,
  FieldReconciliation,
} from "./tasks/task-fields.js";
export {
  validateSettingValuePatch,
  resolveEffectiveSettingValues,
  findOrphanedSettingValues,
  makeWorkflowSettingRejection,
  WorkflowSettingRejectionError,
  WORKFLOW_SETTING_REJECTION_CODES,
} from "./workflows/workflow-settings.js";
export type {
  WorkflowSettingRejection,
  WorkflowSettingRejectionCode,
  SettingValuePatchResult,
  OrphanedSettingValue,
} from "./workflows/workflow-settings.js";
export {
  readTransitionPending,
  writeTransitionPending,
  clearTransitionPending,
  reconcileHooksRemaining,
} from "./tasks/transition-pending.js";
export type {
  WorkflowDefinition,
  WorkflowDefinitionInput,
  WorkflowDefinitionUpdate,
  WorkflowDefinitionKind,
  WorkflowNodeLayout,
} from "./workflows/workflow-definition-types.js";
export {
  MAX_WORKFLOW_ICON_LENGTH,
  normalizeWorkflowIcon,
} from "./workflows/workflow-definition-types.js";
export {
  stepsToWorkflowIr,
  stepToFragmentIr,
  layoutForIr,
} from "./workflows/workflow-steps-to-ir.js";
export { DEPRECATED_BUILTIN_WORKFLOW_IDS } from "./types.js";
export {
  BUILTIN_WORKFLOWS,
  BUILTIN_WORKFLOW_ID_PREFIX,
  getBuiltinWorkflow,
  getRequiredPluginIdForBuiltinWorkflow,
  isBuiltinWorkflowId,
  isBuiltinWorkflowPluginGated,
  isBuiltinWorkflowDeprecated,
  DEFAULT_WORKFLOW_ID,
  resolveDefaultWorkflowIr,
} from "./workflows/builtin-workflows.js";
// RUFU-391: mirrored in the gate-safe barrel so `@fusion/core` resolves the shared default-workflow
// write predicate identically under the engine-core project (see index.ts for the design note).
export { validateProjectDefaultWorkflowRef } from "./task-store/workflow-ops.js";
export {
  COMPLETION_SUMMARY_NODE_ID,
  completionSummaryNode,
  isCompletionSummaryNode,
} from "./workflows/builtin-completion-summary-node.js";
/*
FNXC:GateBarrelResolutionPass 2026-11-29-20:31 (RUFU-588): the shared bounded fan-out lives in its own module,
not in the resolver file, so it needs its own export line in this curated barrel. See the note in the
resolver block above for why a missing value export here is a runtime TypeError and not a build failure.
*/
export { mapWithConcurrency } from "./workflows/map-with-concurrency.js";
export {
  resolveWorkflowIrForTask,
  resolveWorkflowIrForTaskWithProvenance,
  type ResolvedWorkflowIr,
  type WorkflowIrResolutionSource,
  resolveWorkflowIrById,
  resolveSeamPromptFromIr,
  resolvePlanningPromptFromIr,
  resolveTaskSeamPrompt,
  resolveTaskPlanningPrompt,
  /*
  FNXC:SweepSelectionBatching 2026-11-01-19:45 (RUFU-312 step 3):
  `prefetchWorkflowSelections` is now reached at RUNTIME from a gate-lane module: `scheduler.ts` batch-reads the
  workflow selections of its candidate set once per scheduling pass instead of once per card, and
  `scheduler-workflow-cutover.test.ts` is in the `engine-core` gate include list. A value export missing here
  fails as `prefetchWorkflowSelections is not a function` — the project-level alias swaps this barrel in for
  `@fusion/core`, and a type-only symbol would have been erased instead. The remaining symbols below complete
  the full barrel's resolver block so the two barrels keep the near-identity their header asks for.
  */
  /*
  FNXC:GateBarrelResolutionPass 2026-11-29-20:31 (RUFU-588):
  Same trap the block above records, one function later. RUFU-588's batched resolution pass is reached at
  RUNTIME by gate-lane modules (`merger.ts` resolves its worktree-conflict candidates through it, and
  `merger-merge-lifecycle.test.ts` / `merger-landed-files-capture.test.ts` are in the `engine-core` include
  list), so a value export missing here fails as `createWorkflowResolutionPass is not a function` inside 54
  otherwise-unrelated merge-lifecycle tests. `mapWithConcurrency` rides alongside it for the same reason:
  the bounded fan-out is reached from `project-engine.ts`'s merge-sweep classification, which the gate lane
  executes. Both are VALUE exports — a type-only symbol would have been erased and the failure would have
  arrived as a TypeError again rather than a compile error.
  */
  createWorkflowResolutionPass,
  type WorkflowResolutionPass,
  type WorkflowResolutionPassOptions,
  prefetchWorkflowSelections,
  prefetchWorkflowIrs,
  createCachedWorkflowIrReader,
  EpochedWorkflowIrCache,
  EpochedWorkflowSelectionCache,
  type WorkflowSelectionCache,
  type WorkflowSelectionReadTally,
  type WorkflowDefinitionReadTally,
  type WorkflowSelection,
  type WorkflowIrResolverStore,
} from "./workflows/workflow-ir-resolver.js";
export {
  resolveEffectiveSettings,
  resolveEffectiveSettingsDetailed,
  resolveEffectiveSettingsDetailedById,
  resolveEffectiveSettingsById,
  resolveOptionalReviewRevisionBudget,
  resolveEffectivePlannerOversightLevel,
  resolveEffectivePlannerHeartbeatPatrolEnabled,
  resolveEffectiveMemoryConsolidationEnabled,
  PLAN_REVIEW_MAX_REVISIONS_SETTING_ID,
  CODE_REVIEW_MAX_REVISIONS_SETTING_ID,
  PLAN_REVIEW_REPLAN_CAP_SETTING_ID,
  type WorkflowSettingsResolverStore,
  type EffectiveSettingsResult,
  type EffectiveSettingsTaskRef,
  type OptionalReviewRevisionBudget,
  type ResolveOptionalReviewRevisionBudgetInput,
} from "./workflows/workflow-settings-resolver.js";
/*
FNXC:ReviewSeverityGate 2026-08-10-17:33:
Keep in SYNC with the main barrel (index.ts) — the `engine-core` vitest project builds @fusion/core from
THIS file, so a gate export present only in index.ts resolves to `undefined` under engine-core alone.
*/
export {
  applyReviewSeverityGate,
  formatFindingsByPriority,
  formatResolvedFindings,
  isActionableReviewFinding,
  isBlockingFinding,
  isReviewBlockingSeverity,
  resolveReviewBlockingSeverity,
  CODE_REVIEW_BLOCKING_SEVERITY_SETTING_ID,
  DEFAULT_CODE_REVIEW_BLOCKING_SEVERITY,
  DEFAULT_PLAN_REVIEW_BLOCKING_SEVERITY,
  PLAN_REVIEW_BLOCKING_SEVERITY_SETTING_ID,
  REVIEW_BLOCKING_SEVERITIES,
  SEVERITY_PRIORITY_LABEL,
  type ResolveReviewBlockingSeverityInput,
  type ReviewBlockingSeverity,
  type ReviewSeverityGateInput,
  type ReviewSeverityGateResult,
} from "./workflows/review-severity-gate.js";
export {
  applyWorkflowSettingsOverlay,
  type WorkflowSettingsOverlayInput,
} from "./config/effective-settings-overlay.js";

// ── Engine wiring (set by @fusion/engine at module load) ────────────
export {
  setCreateFnAgent,
  getFnAgent,
  setCreateAiSessionFactory,
  getCreateAiSessionFactory,
  setCreateInteractiveAiSessionFactory,
  getCreateInteractiveAiSessionFactory,
  type AgentMessage,
} from "./ai/ai-engine-loader.js";
/*
FNXC:ForkedProductLine 2026-11-21-23:25 (RUFU-564):
Same placement upstream uses: the gate barrel carries the archive worktree-disposer DI seam (the engine
lane imports it to install its baseline disposer) and not the advisory liveness helpers, which stay on the
full barrel because only the archive write path consumes them.
*/
export {
  registerArchiveWorktreeDisposer,
  getArchiveWorktreeDisposer,
  registerArchiveWorkspaceWorktreeDisposer,
  getArchiveWorkspaceWorktreeDisposer,
  ArchiveWorkspaceDisposalError,
  ArchiveWorkspaceDisposalIncompleteError,
  ArchiveWorkspaceWorktreeDisposerMissingError,
  type ArchiveWorktreeDisposer,
  type ArchiveWorkspaceWorktreeDisposer,
  type WorkspaceDisposalPlanEntry,
  type ArchiveWorkspaceDisposalResult,
} from "./db/archive-worktree-disposer.js";
export {
  disposeTaskBeforeMove,
  disposeTaskBeforeReset,
  getTaskMoveDisposer,
  getTaskResetDisposer,
  registerTaskMoveDisposer,
  registerTaskResetDisposer,
  type TaskMoveDisposer,
  type TaskResetDisposer,
  type TaskMoveDisposalInput,
  type TaskMoveSource,
} from "./tasks/task-move-disposer.js";
export {
  __setResetPublicationFailureForTesting,
  resetTaskPublicationImpl,
} from "./task-store/reset-lifecycle.js";
// RUFU-204: the one shared task-id validator guarding every agent-log read against a path-shaped target.
// Mirrored per the maintenance rule above: `task-artifacts-ops.ts` is inside this bundle's closure via the
// TaskStore wiring (`store.ts`), and `@fusion/engine` agent-tools.ts calls the validator through the
// `import * as fusionCore from "@fusion/core"` namespace, so a gate-barrel omission would TypeError
// `fn_task_logs_read` for any lane that resolves @fusion/core through this file.
export { assertAgentLogTaskId } from "./task-store/task-artifacts-ops.js";
/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-09:58 (RUFU-1222 clause 6, code-review P0):
Mirrored from `index.ts` per the maintenance rule at the top of this file. This is NOT an optional barrel
symmetry: `execution/hold-release.ts` and `execution/wip-admission-park.ts` each import
`isWorkItemClaimProvenNonLive` by name from `@fusion/core`, and both sit inside the gate lane's transitive
production closure — `scheduler.ts` imports `runHoldReleaseSweep` from `hold-release.ts`, and
`hold-release.test.ts` is in the curated `engine-core` `include` list that this alias exists to serve. Under the
alias the named import binds to `undefined` rather than failing to resolve, and the predicate sits on a branch a
given gate case may never take: the module's own functions are already in the bundle (reached through
`task-store/workflow-workitems-ops-2.ts`, which `store.ts` wires) but unexported, so the break is invisible to
`tsc`, lint, build and every scoped suite — exactly the RUFU-453 / RUFU-204 / RUFU-871 class this file's header
documents.
Windows stay parameters, never constants here: core holds no lease policy, so the engine's
`workflows/claim-liveness.ts` remains the only place the numbers live.
*/
/*
FNXC:TaskContinuationSlotScope 2026-12-03-18:18 (RUFU-1315):
`index.ts` grew the two continuation-slot predicates and this file did not, so the engine-core merge-gate
project — which aliases `@fusion/core` to THIS file — bound the slot predicate to `undefined` at import
time. Only the barrel-parity family catches that shape, which is why they are mirrored here rather than
left as a full-barrel-only surface. The note sits ABOVE the statement: the parity scanner splits the export
list on commas, so a comment inside the braces is captured as part of a symbol name.
*/
export {
  workItemClaimProvenNonLiveSql,
  workItemClaimOccupancyKeepSql,
  isWorkItemClaimProvenNonLive,
  occupiesTaskContinuationSlot,
  defendsTaskContinuationSlot,
  resolveWorkItemClaimLapseWindows,
  workItemClaimReadExclusionError,
  parseWorkItemClaimReadExclusion,
  WORK_ITEM_CLAIM_READ_EXCLUSION_PREFIX,
} from "./task-store/work-item-claim-liveness.js";
export type {
  WorkItemClaimOccupancyRow,
  WorkItemClaimOccupancySqlColumns,
  ResolvedWorkItemClaimLapseWindows,
} from "./task-store/work-item-claim-liveness.js";
// RUFU-750: the one `## Dependencies` projection decision, shared by the store parser and the triage
// finalizer. The engine-core gate lane aliases `@fusion/core` to this file, so omitting it here would
// resolve the import to `undefined` in exactly the lane `pnpm test:gate` runs.
export { projectDependencyBindingsFromPromptText } from "./task-store/dependency-projection.js";
export type { DependencyProjection } from "./task-store/dependency-projection.js";
export {
  acquireWorktreePathReservation,
  withWorktreePathReservation,
  readWorktreePathReservation,
  resolveWorktreePathReservationDirectory,
  canonicalizeWorktreePath,
  type WorktreePathReservation,
  type WorktreePathReservationOptions,
} from "./tasks/worktree-path-reservation.js";
/*
FNXC:VerificationLeg 2026-12-18-19:33 (RUFU-1048):
Mirrored into the reduced gate barrel: the engine-core gate lane aliases @fusion/core to this file,
so a name missing here resolves to undefined in exactly the lane `pnpm test:gate` runs.
*/
export {
  VERIFICATION_LEG_DIRNAME,
  VERIFICATION_LEG_MAX_AGE_MS,
  canonicalizeVerificationLegPath,
  resolveVerificationLegContainerDir,
  isVerificationLegRecordLive,
  verificationLegRecordAgeMs,
  createVerificationLegRecord,
  lookupVerificationLegForPath,
  listVerificationLegRecords,
  listLiveVerificationLegsForPath,
  listLiveVerificationLegsForTask,
  writeVerificationLegRecord,
  removeVerificationLegRecord,
  type VerificationLegRecord,
  type VerificationLegLookup,
  type VerificationLegRecordWriteResult,
} from "./tasks/verification-leg-record.js";
export {
  setRunningAgentCountSource,
  getRunningAgentCountSource,
  deriveRunningAgentCounts,
  isRunningAgentTask,
  isFailedWipPark,
  type FailedWipParkShape,
  isWaitingAgentTask,
  countRunningAgentTasks,
  runningAgentTaskHoldReasons,
  type RunningAgentHoldReason,
  enrichRunningAgentTaskShape,
  enrichRunningAgentTaskShapeFromFlags,
  resolveColumnTerminalKind,
  type RunningAgentTaskShape,
  type ColumnTerminalKind,
  type RunningAgentCountSource,
  type RunningAgentCounts,
} from "./agents/live-agent-count.js";
export {
  isWorktreeCapacityHolder,
  type WorktreeCapacityTaskShape,
} from "./agents/worktree-capacity-holder.js";
export {
  setTaskCreatedHook,
  getTaskCreatedHook,
  type TaskCreatedHook,
} from "./tasks/task-creation-hooks.js";

// ── Prompt Overrides ─────────────────────────────────────────────────
export {
  PROMPT_KEY_CATALOG,
  resolvePrompt,
  resolveRolePrompts,
  hasRoleOverrides,
  getOverriddenKeys,
  clearOverrides,
  getPromptKeyMetadata,
  getPromptKeysForRole,
  isValidPromptKey,
  isValidPromptOverrideMap,
  assertValidPromptOverrideMap,
} from "./tasks/prompt-overrides.js";
export type {
  PromptKey,
  PromptKeyMetadata,
  PromptKeyCatalog,
  PromptOverrideEntry,
  PromptOverrideMap,
} from "./tasks/prompt-overrides.js";
export {
  ROLE_DEFAULT_PERMISSIONS,
  normalizePermissions,
  computeAccessState,
  isValidPermission,
} from "./agents/agent-permissions.js";
export {
  DEFAULT_AGENT_PERMISSION_POLICY_PRESET_ID,
  AGENT_PERMISSION_POLICY_CATEGORY_TOOL_EXAMPLES,
  AGENT_PERMISSION_POLICY_EXEMPT_TOOL_EXAMPLES,
  getBuiltInAgentPermissionPolicyPresets,
  resolveAgentPermissionPolicyPreset,
  normalizeAgentPermissionPolicyFromPreset,
  normalizeAgentPermissionPolicy,
  resolveEffectiveAgentPermissionPolicy,
  isAgentPermissionPolicyPresetId,
  isPolicyBroaderThanDefault,
} from "./agents/agent-permission-policy.js";
export type { BuiltInAgentPermissionPolicyPreset } from "./agents/agent-permission-policy.js";
export {
  validateColumnAgentBindings,
  ColumnAgentBindingError,
} from "./agents/column-agent-binding-validation.js";
export { AgentStore, AmbiguousAgentNameError, DEFAULT_AGENT_HEARTBEAT_INTERVAL_MS, formatCurrentTaskLine } from "./agents/agent-store.js";
export type { AgentStoreEvents } from "./agents/agent-store.js";
export {
  isImplementationTask,
  isExecutorRoleAgent,
  canAgentTakeImplementationTask,
  canAgentTakeImplementationTaskForExplicitRouting,
  canAgentTakeImplementationTaskForBacklogPickup,
  formatRoleMismatchReason,
  formatReviewRoleMismatchReason,
  isReviewOwnedTask,
  evaluateReviewTaskBind,
  evaluateWakeCapabilityBind,
  getAgentAssignmentPolicy,
  isAgentAutoAssignable,
  // FNXC:AgentCharter 2026-12-05-16:58 (RUFU-353): mirrored in BOTH barrels, not just `index.ts`. The
  // `engine-core` merge-gate vitest project aliases `@fusion/core` to the gate bundle, and
  // `agents/workflow-agent-router.ts` calls this predicate on every dispatch, so a gate-barrel omission
  // resolves to `undefined` in that lane and throws only once a suite reaches the role pool. Same
  // both-barrels pin rationale as `__tests__/agent-log-read-guard.test.ts:88-101`.
  isAgentAuditOnly,
  canAgentReceiveImplementationTasks,
  // FNXC:WorkflowAgentRouting 2026-08-10-08:35: the gate barrel must mirror index.ts for anything the routing
  // hot path calls. workflow-agent-router.ts calls all three of these on every dispatch; when the reduced
  // barrel omits one it resolves to `undefined` inside the gate bundle and throws only once a suite reaches it.
  hasWorkflowRoleCapability,
  isWorkflowPrincipalEligible,
  isBuiltinWorkflowRoleAgent,
  evaluateImplementationTaskBind,
  assertImplementationTaskBindAllowed,
  AgentTaskRoutingPolicyError,
} from "./agents/agent-role-policy.js";
export type { AgentAssignmentPolicy, ImplementationTaskBindContext, ImplementationTaskBindVerdict, WakeCapabilityBindContext, WakePurpose, WorkflowRoleCapabilityOptions } from "./agents/agent-role-policy.js";
export { ReflectionStore } from "./agents/reflection-store.js";
export type { ReflectionStoreEvents } from "./agents/reflection-store.js";
export { MessageStore } from "./stores/message-store.js";
export type { MessageStoreEvents } from "./stores/message-store.js";
export { ApprovalRequestStore } from "./agents/approval-request-store.js";
export {
  resolveAgentProvisioningPolicy,
  extractAgentProvisioningRequest,
} from "./agents/agent-provisioning-policy.js";
export {
  resolveSandboxProvisioningPolicy,
  extractSandboxProvisioningRequest,
} from "./sandbox/sandbox-provisioning-policy.js";
export { SECRET_ACCESS_POLICIES } from "./types.js";
export {
  SECRET_ACCESS_POLICY_FALLBACK,
  isSecretAccessPolicy,
  resolveSecretAccessPolicy,
} from "./secrets/secret-access-policy.js";
export type {
  AgentProvisioningTool,
  AgentProvisioningPolicyInput,
  AgentProvisioningPolicyDecision,
} from "./agents/agent-provisioning-policy.js";
export type {
  SandboxProvisioningPolicyInput,
  SandboxProvisioningPolicyDecision,
} from "./sandbox/sandbox-provisioning-policy.js";
export type {
  ResolveSecretAccessPolicyInput,
  ResolveSecretAccessPolicyDecision,
} from "./secrets/secret-access-policy.js";
export {
  TaskStore,
  SELF_DEFEATING_OPERATION_VERBS,
  detectSelfDefeatingDependency,
  detectDependencyCycle,
  SelfDefeatingDependencyError,
  DependencyCycleError,
  TaskDeletedError,
  /* FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313): typed delete refusals the intake-TTL sweep catches and defers. */
  TaskHasDependentsError,
  TaskHasLineageChildrenError,
  TombstonedTaskResurrectionError,
  MergeQueueTaskNotFoundError,
  MergeQueueInvalidColumnError,
  MergeQueueLeaseOwnershipError,
  InvalidMergeQueueLeaseDurationError,
  HandoffInvariantViolationError,
  TransitionRejectionError,
  type LegacyAutoMergeStampReconcileResult,
  type MoveTaskOptions,
} from "./store.js";
export {
  STOPWORDS,
  tokenize,
  computeContentFingerprint,
  findDuplicateMatches,
  type ContentFingerprintInput,
  type DuplicateCandidate,
  type DuplicateMatch,
  type DuplicateMatchInput,
} from "./duplicates/duplicate-detection.js";
export {
  extractIntentSignature,
  findNearDuplicates,
  type IntentSignature,
  type NearDuplicateInput,
  type NearDuplicateCandidate,
  type NearDuplicateMatch,
} from "./duplicates/near-duplicate.js";
export { getTaskDuplicateLineage } from "./duplicates/duplicate-lineage.js";
export {
  parseDuplicateMarkerFromSessionText,
  parseExplicitDuplicateMarker,
  resolveExplicitDuplicateMarker,
  isDuplicateRedirectOnlyPrompt,
  nonExecutableDuplicateRedirectReason,
  type ExplicitDuplicateMarker,
  type ExplicitDuplicateMarkerResolution,
  type ExplicitDuplicateMarkerSource,
} from "./duplicates/explicit-duplicate-marker.js";
export {
  parseNoOpCompletionMarker,
  acceptedTerminalPlanReviewClose,
  isTerminalPlanReviewCloseRow,
  latestPlanReviewRow,
  type NoOpCompletionMarker,
  type NoOpCompletionMarkerKind,
} from "./merge/no-op-completion-marker.js";
export {
  REMEDIATION_VERIFICATION_STEP_NAME,
  planRemediationPlacement,
  resolveTrailingVerificationStepIndex,
  type RemediationPlacementPlan,
} from "./tasks/remediation-step-placement.js";
export {
  formatRemediationStepName,
  isRemediationStep,
  hasPendingRemediationWork,
  hasPendingReviewRemediationWork,
  hasScheduledReviewRemediationWork,
  remediationWaveCount,
  hasOpenEquivalentRemediationStep,
  remediationDeclaredFiles,
} from "./tasks/remediation-steps.js";
export type { RemediationStepInput } from "./tasks/remediation-steps.js";
/*
FNXC:RemediationGrowth 2026-11-23-03:50 (RUFU-865 Step 3): mirrored with `index.ts` deliberately. The engine
imports through this gate barrel, and a name present only in `index.ts` produces no test failure there.
*/
export {
  boundRemediationHeadline,
  composeRemediationBody,
  composeRemediationTitle,
  containsRemediationTruncationNotice,
  MAX_REMEDIATION_BODY_CHARS,
  MAX_REMEDIATION_DETAIL_CHARS,
  MAX_REMEDIATION_HEADLINE_CHARS,
  remediationMarkerCount,
  remediationTruncationNotices,
  stripRemediationPrefixes,
} from "./tasks/remediation-composition.js";
export type {
  ComposeRemediationBodyInput,
  ComposeRemediationTitleInput,
  ComposedRemediationBody,
} from "./tasks/remediation-composition.js";
/*
FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516): mirrored into BOTH barrels exactly like
`hasPendingReviewRemediationWork` above. The engine-core gate project resolves `@fusion/core` through
THIS file, so a graph-failure guard that imports the new predicate from `@fusion/core` TypeErrors in
the merge gate lane if it is missing here while present in index.ts.
*/
/*
FNXC:StepRoleVocabulary 2026-11-18-14:53 (RUFU-659): mirrored into BOTH barrels — the engine-core gate
project resolves `@fusion/core` through THIS file, so an omission here TypeErrors the finalize guard in
the merge gate. Same named list as index.ts.
*/
export {
  isVerificationRoleStep,
  normalizeStepName,
  resolveStepRole,
  type StepRole,
} from "./tasks/step-role.js";
/*
FNXC:ReviewRevisionWait 2026-09-30-07:57 (RUFU-280 code-review remediation, P1): mirrored into BOTH barrels — `getInReviewStallReason` imports this predicate from `@fusion/core`, which the engine-core gate project resolves through THIS file, so an omission here TypeErrors the stall classifier in the merge gate.
FNXC:ReviewRevisionWaitHorizon 2026-11-05-18:05 (RUFU-447): `REVIEW_REVISION_PARK_DEFER_HORIZON_MS` joined the list with the predicate's broadened clause; the two barrels must carry the identical symbol set or the gate lane diverges from the default one.
*/
export { isAwaitingReviewRevision, findAwaitingReviewRevisionGate, AWAITING_REVIEW_REVISION_STALL_REASON, REVIEW_REVISION_PARK_DEFER_HORIZON_MS } from "./tasks/review-revision-wait.js";
export type { ReviewRevisionWaitSubject, ReviewRevisionWaitOptions } from "./tasks/review-revision-wait.js";
export type { AppendRemediationStepsOptions, AppendRemediationStepsResult } from "./task-store/remediation-step-ops.js";

export {
  openReviewerRunForTask,
  completeReviewerRunForTask,
  findLiveReviewerRunForTask,
  declineReviewerRunForLane,
  listReviewerRunsForTask,
  invalidateReviewerRunsForTask,
  listStrandedLiveReviewerRuns,
  countStrandedLiveReviewerRuns,
  countStrandedLiveReviewerRunsByTask,
  isEngineLossReviewerRun,
  isReviewerRunLeaseDefended,
  REVIEWER_RUN_ENGINE_LOSS_REASON_PREFIX,
  isOperatorEpochClosedReviewerRun,
  REVIEWER_RUN_OPERATOR_EPOCH_REASON_PREFIX,
  isBudgetRevivalReviewerRun,
  isEpochClosedReviewerRun,
  REVIEWER_RUN_BUDGET_REVIVAL_REASON_PREFIX,
  REVIEWER_RUN_LIVENESS_FLOOR_MS,
  REVIEWER_RUN_CHECKOUT_UNRECORDED_REASON_TOKEN,
  REVIEWER_RUN_CLOSE_REASONS,
  isReviewerCheckoutUnrecorded,
  deriveReviewerRunCloseReason,
  composeEngineLossReviewerRunCloseReason,
  /*
  FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916): mirrored into BOTH barrels exactly like the engine-loss
  siblings — the engine-core merge-gate project resolves `@fusion/core` through THIS reduced barrel, so an
  omission here binds `undefined` in the gate lane (recorded failure shapes in packages/engine/vitest.config.ts).
  */
  witnessNoUsableModelReviewerRunFailure,
  isNoUsableModelReviewerRun,
  REVIEWER_RUN_NO_USABLE_MODEL_REASON_PREFIX,
  NO_USABLE_MODEL_REVIEWER_WITNESS_DETAIL,
  NO_USABLE_MODEL_REPROBE_BASE_MS,
  NO_USABLE_MODEL_REPROBE_CEILING_MS,
  noUsableModelReprobeDelayMs,
} from "./task-store/reviewer-run-ledger.js";
export type { ReviewerRunRow, ReviewerRunStatus, ReviewerRunCloseReason } from "./task-store/reviewer-run-ledger.js";
/*
FNXC:PlanningConcurrencyCap 2026-12-12-14:31 (RUFU-1440/RUFU-1441):
Mirrored export so the gate bundle carries the same durable planning-session count as the full index.
*/
export { countRunningPlanningSessions, listRunningPlanningSessionTaskIds, PLANNING_SESSION_NODE_IDS } from "./task-store/planning-session-count.js";
export { evaluateNoCommitsNoOpFinalize, WORKTREE_CONTENT_UNPROVEN_REASON } from "./merge/no-commits-finalize-guard.js";
export type { NoCommitsNoOpFinalizeEvaluation, NoCommitsNoOpFinalizeEvidence, NoCommitsDeliveryUnproven } from "./merge/no-commits-finalize-guard.js";
/*
FNXC:ZeroCommitDeliveryProof 2026-09-27-02:55 (RUFU-274):
Mirrored from `index.ts` per this file's maintenance rule: RUFU-274's landing-proof predicate is reached
TRANSITIVELY by the gate — every merge-lane gate file imports `merger.ts` / `zero-commit-finalization-guard.ts`,
which call these emitters — so excluding it here reproduces the FN-7668 failure mode in the opposite direction:
the `engine-core` fork resolved `hasDurableLandingProof` to `undefined` and failed the zero-commit finalize
lane with a TypeError instead of a verdict.
*/
export { evaluateZeroCommitLandingProof, hasDurableLandingProof, classifyCommitFreeWorkspaceDelivery, COMMIT_FREE_DELIVERY_REASON_PREFIX, worktreeContentCounts, CLEAN_WORKTREE_CONTENT, describeUncommittedWorkRefusal, isUncommittedWorkHold, getUncommittedWorkHoldBlocker, CONTENT_UNVERIFIABLE_REFUSAL } from "./merge/zero-commit-landing-proof.js";
export type { WorktreeContentState, WorktreeContentClassification, LandingProof, LandingProofKind, DurableLandingProofVerdict, CommitFreeWorkspaceDeliveryRecord, ZeroCommitLandingProofInput, ZeroCommitLandingProofVerdict, LegitimateNoOpBasis, UncommittedWorkRefusalCode } from "./merge/zero-commit-landing-proof.js";
export { evaluateDefaultBranchLandingProof, describeDefaultBranchLandingRefusal, isFusionTaskBranchRefName, isPrInfoLandingVehicleOpen, LANDING_PROOF_UNPROVEN_ERROR_PREFIX, LANDING_PROOF_REFUSAL_CODES, LANDING_PROOF_DEFERRAL_REASONS } from "./merge/default-branch-landing-proof.js";
export { measureDefaultBranchLandingProofWithRunner, createArgvGitLandingRunner, LANDING_PROBE_GIT_TIMEOUT_MS, LANDING_PROBE_GIT_MAX_BUFFER } from "./merge/default-branch-landing-proof-probe.js";
export type { LandingProofGitRunner, DefaultBranchLandingProofProbeInput, DefaultBranchLandingProofObservation, ArgvGitLandingRunnerOptions } from "./merge/default-branch-landing-proof-probe.js";
export type { DefaultBranchLandingProofInput, DefaultBranchLandingProofVerdict, DefaultBranchProofKind, IntegrationAncestryOutcome, PatchEquivalenceOutcome, LandingProofRefusalCode, LandingProofDeferralReason } from "./merge/default-branch-landing-proof.js";
export { resolveTaskLandingPrVehicleOpen, type LandingPrVehicleReader } from "./merge/landing-pr-vehicle.js";
export {
  __getDeterministicGuardMutexSize,
  deterministicGuardLocks,
  runDeterministicDuplicateGuard,
  reconcileDeterministicDuplicate,
  __deterministicGuardLocksForTests,
  type DeterministicGuardOptions,
  type DeterministicGuardOutcome,
} from "./duplicates/duplicate-guard.js";
export type { TaskDependencyMutation } from "./store.js";
export type { ListTasksOptions } from "./task-store/reads.js";
/* FNXC:TaskLifecycleProjection 2026-11-13-00:37 (RUFU-583): mirrored from `index.ts` so the two
   barrels stay in parity (gate-barrel rule) — a symbol the projection routes import must resolve
   identically under the engine-core gate alias. */
export { deriveTaskLifecycle, withTaskLifecycle, withTaskLifecycleAll, readTaskLifecycle, TASK_LIFECYCLE_FIELD } from "./task-store/lifecycle-projection.js";
export type { TaskLifecycleState } from "./task-store/lifecycle-projection.js";
/* FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627): `ListTasksOptions.fields` is typed by a closed union
   owned by the projection site, and a type that is not exported cannot be named by a caller that wants a
   shared constant array, only written inline. Exported from BOTH barrels so they stay in parity. */
export type { TaskListReadField, TaskPresenceRow } from "./task-store/async/async-persistence.js";
/*
FNXC:TaskLogProjections 2026-11-20-22:05 (RUFU-636):
Mirrored from `index.ts` per this barrel's maintenance rule. `scripts/census-log-recent-sufficiency.mjs`
reaches the shipped sufficiency decision and the side-table read seam through core's barrel because that
barrel is the only entry point a repo-root script has; a census re-spelling the envelope pick, the
version rule, or the four ground-truth proofs beside the shipped ones would be a second authority over
the same rows. Neither module adds weight to this barrel's import closure: both are already reached
through `reads.ts`.
*/
export {
  /* FNXC:TaskLogProjections 2026-12-16-20:20 (RUFU-635): mirrored from index.ts per this barrel's
  maintenance rule — the marker constants must bind in the engine-core gate lane too. */
  SURFACING_PAUSED_TODO_MARKER,
  SURFACING_PAUSED_REVIEW_MARKER,
  SURFACING_IN_REVIEW_STALLED_MARKER,
  DONE_MARKER_ACTION,
  VERIFICATION_TEST_EXIT0_MARKER,
  VERIFICATION_BUILD_EXIT0_MARKER,
  VERIFICATION_BUFFER_OVERFLOW_MARKER,
  SURFACING_CODE_MAX_CHARS,
  parseTaskLogRecent,
  taskLogEnvelopeProves,
  withheldReasonsFor,
  withholdReasonForGatedRow,
  horizonFromServedWindows,
  taskLogHistoryReadBound,
  rawTaskLogHistoryStamps,
  LOG_RECENT_SCHEMA_VERSION,
  LOG_RECENT_SUFFICIENCY_READ_ROW_CAP,
} from "./task-store/task-log-projections.js";
export type {
  TaskLogRecentEnvelope,
  VerificationBufferFailureKind,
  TaskLogEnvelopeInsufficiency,
  TaskLogEnvelopeSufficiency,
  TaskLogSufficiencyWithholdReason,
  TaskLogSufficiencyFieldReason,
} from "./task-store/task-log-projections.js";
export {
  pickTaskLogEnvelope,
  readTaskLogEntriesBatch,
  readTaskLogMarkerSignals,
  readTaskLogRollups,
  taskLogProjectId,
} from "./task-store/task-log-entries.js";
export type {
  TaskLogMarkerSignalStatus,
  TaskLogMarkerSignals,
  TaskLogRollupRow,
} from "./task-store/task-log-entries.js";
export {
  findSameAgentDuplicates,
  computeParentIntentClaimId,
  computeCrossParentDiagnosticClaim,
  computeCrossParentDiagnosticClaimId,
  flagSameAgentDuplicate,
  flagTriageDuplicate,
  isTriageDuplicateKeepAcknowledged,
  type SameAgentDuplicateInput,
  type SameAgentDuplicateCandidate,
  type SameAgentDuplicateMatch,
} from "./duplicates/duplicate-intake.js";
/*
FNXC:DuplicateKeepReplan 2026-12-18-16:40 (RUFU-709):
Mirror of the index.ts export block — the reduced merge-gate barrel must surface the same pure
marker-clear contract, or the engine-core lane resolves the builders as runtime undefined.
*/
export {
  TRIAGE_MARKER_CLEARED_REPLAN_LOG_ACTION,
  DUPLICATE_REPLAN_EXHAUSTED_PREFIX,
  DUPLICATE_CLOSED_PREFIX,
  buildInactiveDuplicateClearFeedback,
  buildKeepDuplicateClearFeedback,
  buildDuplicateReplanExhaustedError,
  buildDuplicateClosedError,
  buildMarkerClearedReplanTaskPatch,
  buildMarkerExhaustedFailedTaskPatch,
  buildDuplicateClosedTaskPatch,
  isDuplicateClosedTask,
  buildDuplicateClosureAdmission,
  duplicateMarkerPlannerColumns,
  canonicalPointsBackAtTask,
  type DuplicateClosureRefusalCode,
  type DuplicateClosureAdmission,
  type DuplicateClosureCandidateRow,
} from "./duplicates/duplicate-marker-clear.js";
export { computeRetrySummary, RETRY_STORM_WARNING_RATIO } from "./tasks/retry-summary.js";
export { RetryStormError, serializeRetryStormError } from "./tasks/retry-storm-error.js";
export { aggregateAgentTokenUsage, aggregateTaskTokenTotalsByAgentLink } from "./agents/agent-token-usage.js";
export type { AgentTaskTokenTotals, AgentTokenUsageSummary, AgentTokenUsageWindowSummary } from "./agents/agent-token-usage.js";
export {
  emitUsageEvent,
  queryUsageEvents,
  countUsageEventsBy,
  categorizeToolName,
  USAGE_EVENT_META_MAX_BYTES,
} from "./tasks/usage-events.js";
export type {
  UsageEvent,
  UsageEventInput,
  UsageEventKind,
  UsageEventRangeQuery,
} from "./tasks/usage-events.js";
export {
  LLM_TOKEN_USAGE_EVENT_KIND,
  LLM_PROMPT_HEAD_EVENT_KIND,
  LLM_PROMPT_END_EVENT_KIND,
  LLM_TELEMETRY_EVENT_KINDS,
  LLM_TELEMETRY_LANES,
  LLM_TELEMETRY_WINDOW_MS,
  LLM_TELEMETRY_WINDOWS,
  LLM_TELEMETRY_META_BUDGET_BYTES,
  PROMPT_HEAD_SOURCES,
  PROMPT_HEAD_DIVERGENCE_BYTE_CAP,
  PROMPT_DIVERGENCE_STATUSES,
  PROMPT_OFFSET_BUCKETS,
  PROMPT_END_OUTCOMES,
  LlmTelemetryMetaTooLargeError,
  buildLlmTokenUsageMeta,
  buildLlmPromptHeadMeta,
  buildLlmPromptEndMeta,
  bucketDivergenceOffset,
  cacheReadShareOf,
  firstDivergenceOffset,
  hashPromptHead,
  heartbeatPromptTokenShareOf,
  isLlmTelemetryLane,
  isPromptHeadSource,
  lowerMedian,
  normalizePromptHeadBytes,
  promptHeadByteLength,
  promptTokensOf,
} from "./telemetry/llm-prompt-telemetry.js";
export type {
  LlmLaneAggregate,
  LlmLaneHeadStability,
  LlmLaneTokenSums,
  LlmPromptEndMeta,
  LlmPromptHeadMeta,
  LlmTelemetryLane,
  LlmTelemetryEventKind,
  LlmTelemetryGridCell,
  LlmTelemetryHeadEvent,
  LlmTelemetryReport,
  LlmTelemetryWindow,
  LlmTokenUsageMeta,
  PromptDivergenceStatus,
  PromptEndOutcome,
  PromptHeadSource,
  PromptOffsetBucket,
} from "./telemetry/llm-prompt-telemetry.js";
export {
  costFor,
  lookupPricing,
  parseLiteLLMPricing,
  MODEL_PRICING,
  LITELLM_PRICING_SOURCE_LABEL,
  LITELLM_PRICING_SOURCE_URL,
  pricingAsOf,
  PRICING_STALE_AFTER_MS,
} from "./ai/model-pricing.js";
export type {
  ModelPricing,
  ModelPricingOverrides,
  ModelRef,
  UsageForCost,
  CostResult,
} from "./ai/model-pricing.js";
export { aggregateTokenAnalytics } from "./board/token-analytics.js";
// RUFU-284: both core barrels stay in sync (see agent-log-read-guard.test.ts); the LLM-lane reader is
// the usage_events-only sibling of the token analytics above.
export { aggregateLlmLaneTelemetry, computeLlmLaneTelemetry } from "./board/lane-usage-analytics.js";
export type { LlmLaneTelemetryQuery } from "./board/lane-usage-analytics.js";
export type {
  TokenAnalytics,
  TokenAnalyticsQuery,
  TokenGroupBy,
  TokenGroupSummary,
  TokenTimeGranularity,
  TokenTimePoint,
  TokenTotals,
} from "./board/token-analytics.js";
export { aggregateToolAnalytics, countInterventions } from "./board/tool-analytics.js";
export type {
  ToolAnalytics,
  ToolAnalyticsQuery,
  ToolCategoryCount,
  InterventionBreakdown,
} from "./board/tool-analytics.js";
export { aggregateActivityAnalytics, aggregateMonitorMetrics } from "./board/activity-analytics.js";
export type {
  ActivityAnalytics,
  ActivityAnalyticsQuery,
  DailyActivity,
  MttrSummary,
  MonitorMetrics,
} from "./board/activity-analytics.js";
export { aggregateProductivityAnalytics, HUMAN_LINES_PER_HOUR } from "./board/productivity-analytics.js";
export type {
  ProductivityAnalytics,
  ProductivityAnalyticsQuery,
  LanguageCount,
  LocSummary,
  HoursSavedSummary,
} from "./board/productivity-analytics.js";
export { aggregatePluginActivations } from "./plugins/plugin-activation-analytics.js";
export type {
  PluginActivationAnalytics,
  PluginActivationAnalyticsQuery,
  PluginActivationPluginCount,
} from "./plugins/plugin-activation-analytics.js";
export { aggregateTeamAnalytics } from "./board/team-analytics.js";
export type {
  TeamAnalytics,
  TeamAnalyticsQuery,
  TeamAgentSummary,
  TeamMetricTotals,
} from "./board/team-analytics.js";
export { aggregateWorkflowAnalytics } from "./board/workflow-analytics.js";
export type {
  WorkflowAnalytics,
  WorkflowAnalyticsQuery,
  WorkflowSummary,
  WorkflowMetricTotals,
} from "./board/workflow-analytics.js";
export { aggregateGithubIssueAnalytics } from "./board/github-issue-analytics.js";
export type {
  GithubIssueAnalytics,
  GithubIssueAnalyticsQuery,
  GithubIssueDailyPoint,
  GithubIssueRepoBreakdown,
  GithubResolvedIssue,
} from "./board/github-issue-analytics.js";
export { aggregateSignalsAnalytics } from "./board/activity-analytics.js";
export type {
  SignalSourceCount,
  SignalSeverityCount,
  SignalsAnalytics,
  ActivityAnalyticsQuery as SignalsAnalyticsQuery,
} from "./board/activity-analytics.js";
export { composeLiveSnapshot } from "./board/command-center-live.js";
export type {
  LiveSnapshot,
  LiveSession,
  LiveRun,
  ColumnCount,
} from "./board/command-center-live.js";
export { mapAnalyticsToOtlp, OTEL_METRIC_PREFIX } from "./process/otel-metrics.js";
export type {
  OtelMappingInput,
  OtlpExportPayload,
  OtlpMetric,
  OtlpNumberDataPoint,
  OtlpAttribute,
} from "./process/otel-metrics.js";
export {
  STALLED_REVIEW_REENQUEUE_THRESHOLD,
  STALLED_REVIEW_INVALID_TRANSITION_THRESHOLD,
  STALLED_REVIEW_WINDOW_MS,
  STALLED_REVIEW_REENQUEUE_PATTERN,
  STALLED_REVIEW_INVALID_TRANSITION_PATTERN,
  detectStalledReview,
} from "./tasks/stalled-review-detector.js";
export type { StalledReviewSignal } from "./tasks/stalled-review-detector.js";
/*
FNXC:TaskIdIntegrityCanary 2026-10-18-22:31 (RUFU-333):
Gate-barrel mirror of `index.ts`, and load-bearing rather than cosmetic: the `engine-core` merge-gate
vitest project aliases `@fusion/core` to the bundle built from this file, so a symbol exported only from
`index.ts` is invisible to the gate suite. The sync task-ID integrity canary is guarded by gate-suite
files, so the failure class both arms throw, the not-measured sentinel, and the state union are exported
here too. Parity is pinned by `__tests__/task-id-integrity-measurement-failure.test.ts`.
*/
export {
  detectTaskIdIntegrityAnomalies,
  TASK_ID_INTEGRITY_NOT_MEASURED,
  TaskIdIntegrityMeasurementError,
} from "./tasks/task-id-integrity.js";
export {
  TASK_ID_TOKEN_RE,
  extractTaskIdTokens,
  hasTitleIdDrift,
  normalizeTitleForTaskId,
  removedTaskIdTokens,
} from "./tasks/task-title-id-drift.js";
export {
  BRANCH_CONFLICT_RECOVERY_EXHAUSTED_PAUSE_REASON,
  IN_REVIEW_STALL_DEADLOCK_PAUSE_REASON,
  MANUAL_RETRY_RESET_COUNTER_KEYS,
  MERGE_GATE_REROUTE_BUDGET_PAUSE_REASON,
  STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
  buildAutoPauseClearPatch,
  buildManualRetryResetPatch,
} from "./tasks/manual-retry-reset.js";
/* FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958): mirrored in BOTH barrels for the reason RUFU-547
states above - the engine writes this register and core's operator-reset patch clears it. */
export {
  GATE_RESEED_REGISTER_METADATA_KEY,
  GATE_RESEED_REARM_METADATA_KEY,
  MAX_PRE_MERGE_GATE_RESEED_ATTEMPTS,
  PRE_MERGE_GATE_RESEED_BUDGET_EXHAUSTED_PREFIX,
  PRE_MERGE_GATE_RESEED_BUDGET_WEDGE_REASON_KEY,
  countGateReseedStrikesInLog,
  gateReseedRegisterFloorPatch,
  gateReseedRegisterIncrementPatch,
  gateReseedRegisteredGateIds,
  gateReseedReArmPatch,
  isGateReseedBudgetExhausted,
  isPreMergeGateReseedBudgetExhaustedPark,
  preMergeGateReseedBudgetHistoryLine,
  preMergeGateReseedBudgetParkError,
  readGateReseedAttempts,
  readGateReseedReArmFloorMs,
  readGateReseedRegister,
  readGateReseedRegisterAttempts,
} from "./tasks/pre-merge-gate-reseed-budget.js";
export type {
  GateReseedGateRecord,
  GateReseedReArm,
  GateReseedRegister,
} from "./tasks/pre-merge-gate-reseed-budget.js";
export {
  RESTART_STAGE_FENCE_REASON,
  planTaskColumnRestart,
} from "./tasks/task-column-restart.js";
/*
FNXC:WorkflowDriftPark 2026-11-29-18:19 (RUFU-1252):
Mirrored from the main barrel on purpose: the gate lane builds `@fusion/core` from `index.gate.ts`, so an
export that exists only in the main barrel resolves to `undefined` here (the U3 `classifyReviewLease`
shape). The drift-park recovery owner runs in the engine's gate-covered lanes and must resolve its own
refusal contract, not re-derive it from prose.
*/
export {
  WORKFLOW_DRIFT_PARK_PREFIX,
  WORKFLOW_DRIFT_STALE_PIN_CLAUSE,
  WORKFLOW_DRIFT_PARK_MESSAGE,
  isWorkflowDriftParkError,
  workflowDriftPinFromRow,
  classifyWorkflowDriftPin,
  resolveWorkflowDriftGraph,
  workflowDriftRetryPinClear,
  type WorkflowDriftGraphStore,
  type WorkflowDriftPinClass,
  readWorkflowDriftParkClearEpisode,
  workflowDriftParkClearBudgetExhausted,
  buildWorkflowDriftParkClearPatch,
  MAX_WORKFLOW_DRIFT_PARK_CLEARS,
  WORKFLOW_DRIFT_PARK_CLEAR_METADATA_KEY,
  WORKFLOW_DRIFT_PARK_CLEAR_WINDOW_MS,
  type WorkflowDriftParkClearEpisode,
} from "./tasks/workflow-drift-park.js";
/*
FNXC:ReviewGatePark 2026-12-10-11:55 (RUFU-1405):
Mirrored from the main barrel on purpose: the gate lane builds `@fusion/core` from `index.gate.ts`, so an
export that exists only in the main barrel resolves to `undefined` here. The engine producer and the
core closure-discharge matcher must resolve the SAME literal.
*/
export {
  REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX,
  isReviewGateRemediationUnscheduledParkError,
} from "./tasks/review-gate-park.js";
/*
FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4):
Mirrored from the main barrel on purpose: the gate lane builds `@fusion/core` from `index.gate.ts`, so an
export that exists only in the main barrel resolves to `undefined` there (the U3 `classifyReviewLease`
shape that broke every defaultOn Plan Review run under engine-core).
*/
export {
  classifyApprovalDestroyingRetry,
  findApprovalDestroyingRetry,
  type ApprovalDestroyingRetry,
  type ApprovalDestroyingRetryClassification,
} from "./tasks/approval-destroying-retry.js";
/*
FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979): MIRRORED here for the same reason the block above
is — the engine-core lane reaches retry vocabulary transitively, and a classifier that exists only in the
main barrel resolves to `undefined` on the gate surface.
*/
export {
  classifyReviewEvidenceRetry,
  REVIEW_EVIDENCE_RETRY_PARK_HELD_CODE,
  type ReviewEvidenceRetryClassification,
  type ReviewEvidenceRetryHeld,
  type ReviewEvidenceRetryPreservedApproval,
} from "./tasks/approval-destroying-retry.js";
/*
FNXC:ApprovalDestroyingRetry 2026-11-14-02:10 (RUFU-599 Step 7):
The narration half of a refused Retry, exported beside the classifier that decides it, so every surface that
refuses can also record in the card's own History what it refused and from where it was asked.
*/
export {
  recordApprovalDestroyingRetryRefusal,
  formatApprovalDestroyingRetryRefusalLine,
  recordReviewEvidenceRetryRefusal,
  formatReviewEvidenceRetryRefusalLine,
  recordRetryRefusalNotice,
  formatRetryRefusalNoticeLine,
  type ApprovalDestroyingRetryRefusalSource,
  type RetryRefusalLogStore,
  type RetryRefusalNotice,
} from "./tasks/retry-refusal-log.js";
/*
FNXC:MergeRetryAdmission 2026-12-16-02:50 (RUFU-1102):
The merge-retry admission refusal vocabulary, exported beside the narration seam it rides on. Every Retry
surface answers its refusals from this one closed code set and records each refusal through it, so no
surface can invent its own refusal sentence for the same cause.
*/
export {
  mergeRetryAdmissionRefusalSentence,
  recordMergeRetryAdmissionRefusal,
  MERGE_RETRY_ADMISSION_REFUSAL_CODES,
  type MergeRetryAdmissionRefusalCode,
} from "./tasks/merge-retry-admission-refusal.js";
export {
  classifyStrandedGateRetry,
  buildStrandedGateRetryPatch,
} from "./tasks/stranded-gate-retry.js";
export type { StrandedGateRetryClassification } from "./tasks/stranded-gate-retry.js";
/*
FNXC:PlanningStrandedRetry 2026-11-10 (RUFU-575): MIRRORED here, not excluded. The gate lane reaches
planning-lane retry vocabulary transitively (hold-release, triage, notification), and the engine-core
gate files import @fusion/core through that closure — excluding a module the gate can reach transitively
is exactly the failure mode this file's maintenance note warns about.
*/
export {
  PLANNING_EXHAUSTION_ERROR_MARKERS,
  PLANNING_SPEC_TIMEOUT_ERROR_MARKERS,
  PLANNING_AUTHORING_EXHAUSTION_ERROR_MARKERS,
  PLANNING_SESSION_ENDED_BEFORE_COMPLETION_ERROR_MARKER,
  taskCarriesPlanningExhaustionEvidence,
  taskCarriesPlanningSpecTimeoutEvidence,
  hasDeadPlanningContinuation,
  readTaskPlanningContinuations,
  classifyPlanningStrandedRetry,
  buildPlanningStrandedRetryPatch,
  describePlanningStrandedRetryAdmission,
} from "./tasks/planning-stranded-retry.js";
/*
FNXC:DeadPlanContinuationRetry 2026-12-03-12:18 (RUFU-1255): MIRRORED name-for-name with `index.ts`, and the
family is registered in `__tests__/gate-barrel-run-audit-parity.test.ts` so a future one-sided addition
fails a test instead of binding `undefined` inside the engine-core gate — the RUFU-453 / RUFU-1222 shape.
The agent chat tool (`agent-tools.ts`) is gate-lane production code and imports the reader by name.
*/
export type {
  PlanningStrandedRetryClassification,
  PlanningStrandedRetryAdmission,
  PlanningStrandedRetryContinuation,
  PlanningContinuationReadStore,
  PlanningStrandedRetryPatch,
  PlanningStrandedRetryRefusal,
  PlanningStrandedRetryTask,
  PlanningExhaustionEvidenceTask,
} from "./tasks/planning-stranded-retry.js";
export {
  EXTERNAL_BLOCK_STATUS,
  EXTERNAL_BLOCK_PAUSE_REASON,
  isTaskExternallyBlocked,
  isOperatorClosureDisposition,
  isTaskParkedAgainstRediscovery,
  unpauseRefusedByOperatorClosure,
  OPERATOR_CLOSE_REQUIRED,
  OPERATOR_CLOSURE_MESSAGE,
  OPERATOR_CLOSURE_CLEAR_ACTION,
  buildOperatorClosurePatch,
  buildTaskExternalBlockPatch,
  buildTaskExternalBlockClearPatch,
  buildTaskExternalBlockReport,
  formatTaskExternalBlockReason,
} from "./tasks/task-external-block.js";
export type { TaskExternalBlock, TaskExternalBlockOrigin, TaskExternalBlockReport } from "./tasks/task-external-block.js";
/*
FNXC:LaneCapabilityReviewRefusal 2026-10-15-17:40 (RUFU-682):
The gate barrel must carry the decline contract the merge-gate file `review-lane-dispatch-sweep.test.ts` reaches
through `@fusion/core`: the sweep module now reads a refusal witness out of every attempt row it counts, so an
absent export surfaces as `reviewerRunLaneDeclineSignature is not a function` inside `engine-core` only
(the failure mode FN-8651 documented for a barrel that is narrower than its gate files). Measured cost is this
one already-loaded leaf — `agent-role-policy.ts` and `task-external-block.ts` are both in the gate closure today.
*/
export { LANE_CAPABILITY_DECLINE_CODE, LANE_CAPABILITY_DECLINE_REMEDY, REVIEW_CAPABILITY_DECLINE_CODE, REVIEW_CAPABILITY_DECLINE_REMEDY, REVIEWER_RUN_LANE_DECLINE_PREFIX, formatLaneCapabilityDeclineReason, formatReviewCapabilityDeclineReason, describeLaneCapabilityDecline, laneCapabilityDeclinePolicy, reviewerRunLaneDeclineReason, reviewerRunLaneDeclineSignature, buildLaneCapabilityFreezePatch, isLaneCapabilityDecline, hasLaneCapabilityFreeze } from "./tasks/lane-capability-decline.js";
export type { LaneCapabilityDeclineDescriptor } from "./tasks/lane-capability-decline.js";
/*
FNXC:ReviewerWakeCandidacy 2026-10-19-15:30 (RUFU-369):
The durable review-verdict / exclusion predicates moved out of `scheduling/review-dispatch-sweep.ts` into core so the
wake-time candidacy seam and the dispatch sweep answer from ONE state table. `review-lane-dispatch-sweep.test.ts` is a
merge-gate file, so the gate barrel must carry them — the same FN-8651 failure mode (an export the barrel does not
surface appears as `isCodeReviewExcluded is not a function` ONLY under `engine-core`) that the lane-capability leaf
above already documents. Measured cost: one already-loaded workflow leaf.

The barrel also lacked `CODE_REVIEW_GROUP_ID` itself, which had a subtler cost than a TypeError: the merge-gate file
`review-lane-dispatch-sweep.test.ts` builds its fixtures with `workflowStepId: CODE_REVIEW_GROUP_ID`, so under
`engine-core` that id resolved to `undefined` and every verdict assertion passed only because BOTH sides of the
comparison were `undefined`. Exporting `hasRecordedCodeReviewVerdict` from this barrel made the module-side constant
real while the fixture id stayed `undefined`, and 7 gate assertions went red — the accidental match, not the test, was
wrong. Admitting the constant makes the gate lane assert what the default lane already asserts.
*/
export { CODE_REVIEW_GROUP_ID } from "./workflows/builtin-code-review-group.js";
export { hasRecordedCodeReviewVerdict, carriesAuthoredReviewOutcome, hasCodeReviewWaiverCarrier, latestCodeReviewStepResult, isCodeReviewExcluded, hasNoCommitReviewExclusion } from "./workflows/review-verdict-state.js";
export type { WorkflowStepResultLike } from "./workflows/review-verdict-state.js";
export { emitBoundedRunAudit, submitRunAuditToSinkWriter } from "./run-audit/emit-bounded-run-audit.js";
/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:30 (RUFU-1057):
Pre-existing barrel parity gap found while verifying this card (introduced by RUFU-928/890ee4d896:
RunAuditSinkHost was added to index.ts only). The parity guard fails on base for exactly this row;
mirrored here so both barrels agree. One type-only line, no behavior change.
*/
export type { RunAuditSinkHost } from "./run-audit/emit-bounded-run-audit.js";
export type { RunAuditBufferedSubmitResult } from "./run-audit/emit-bounded-run-audit.js";
/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12 (RUFU-576):
Mirrored from index.ts. The engine seam imports `recordSinkHealthDegradation` from `@fusion/core` at module
scope, and this barrel is what the `engine-core` merge-gate project resolves; a one-sided addition would bind
that import to `undefined` inside the gate while tsc/lint/build stayed green (the RUFU-453 shape). Pinned by
gate-barrel-run-audit-parity.test.ts.
*/
export { recordSinkHealthDegradation, flushSinkHealthWindow, resetSinkHealthWindow, peekSinkHealthWindow } from "./run-audit/sink-health-window.js";
export type { SinkHealthLogger, SinkHealthSignal } from "./run-audit/sink-health-window.js";
/*
FNXC:RunAuditSink 2026-11-03-05:55 (RUFU-453):
The sink writer and its spill file are mirrored here because they are already inside the gate's import closure —
`store.ts` reaches both through `run-audit/sink-host.ts`, and every gate file touches `TaskStore` — so the export
lines add no module graph, only the parity the barrel rule asks for. The symbol whose absence here caused a silent
55-failure gate run is `submitRunAuditToSinkWriter`, which the engine seam imports at module scope: an import the
gate barrel cannot satisfy binds `undefined`, the seam's synchronous hand-off throws, and best-effort callers
swallow it, so 55 assertions in `merger-merge-lifecycle.test.ts` reported `recordRunAuditEvent` called 0 times with
nothing naming the cause. Pinned by `packages/core/src/__tests__/gate-barrel-run-audit-parity.test.ts`.
*/
export {
  createRunAuditSinkWriter,
  RUN_AUDIT_SINK_BATCH_MAX,
  RUN_AUDIT_SINK_FLUSH_WINDOW_MS,
  RUN_AUDIT_SINK_QUEUE_MAX,
  RUN_AUDIT_SINK_WRITE_BOUND_MS,
  // RUFU-969: the submit-time row shaper and its code-owned sentinels.
  shapeRunAuditSinkRow,
  RUN_AUDIT_UNATTRIBUTED_AGENT_ID,
  RUN_AUDIT_UNATTRIBUTED_RUN_ID,
  RUN_AUDIT_UNSPECIFIED_DOMAIN,
} from "./run-audit/audit-sink-writer.js";
export type { RunAuditSinkRow, RunAuditSinkStats, RunAuditSinkWriter, RunAuditSinkShaping, RunAuditSinkRejectionCode } from "./run-audit/audit-sink-writer.js";
export {
  createRunAuditDeadLetterSink,
  readRunAuditDeadLetter,
  readRunAuditDeadLetterEntries,
  replayRunAuditDeadLetter,
  runAuditDeadLetterPath,
  runAuditDeadLetterQuarantinePath,
  rewriteRunAuditDeadLetterFile,
  classifyRunAuditDeadLetterRow,
  RUN_AUDIT_DEAD_LETTER_FILENAME,
  RUN_AUDIT_DEAD_LETTER_MAX_BYTES,
  RUN_AUDIT_DEAD_LETTER_QUARANTINE_FILENAME,
  RUN_AUDIT_DEAD_LETTER_QUARANTINE_MAX_BYTES,
  RUN_AUDIT_DEAD_LETTER_REPLAY_ROW_MAX,
  RUN_AUDIT_DEAD_LETTER_DEGRADE_MAX,
} from "./run-audit/run-audit-dead-letter.js";
export type {
  RunAuditDeadLetterRow,
  RunAuditDeadLetterReadResult,
  RunAuditDeadLetterReplayResult,
  RunAuditDeadLetterEntry,
  RunAuditUninsertableCode,
} from "./run-audit/run-audit-dead-letter.js";
/*
FNXC:RunAuditRunIdCap 2026-11-24-19:06 (RUFU-881):
The run-id cap is a storage invariant, so its consumers sit on both sides of the package boundary: every core
insert chokepoint normalises through it, the read projection asserts against it, and the engine's maintenance
batch needs the probe cadence to pre-capture its due flag. Mirrored in both barrels for the reason RUFU-453
documented above - an import the gate barrel cannot satisfy binds `undefined` inside engine-core.
*/
export {
  normalizeRunAuditRunId,
  isRunAuditRunIdOverCap,
  RUN_AUDIT_RUN_ID_MAX_CHARS,
  RUN_AUDIT_RUN_ID_ABSENT_PLACEHOLDER,
  RUN_AUDIT_RUN_ID_PROBE_INTERVAL_MS,
  RUN_AUDIT_RUN_ID_PROBE_WINDOW_MS,
  RUN_AUDIT_RUN_ID_NEUTRALIZE_BATCH,
} from "./run-audit/run-id-cap.js";
export type { RunAuditRunIdNormalisation } from "./run-audit/run-id-cap.js";
export type {
  TaskColumnRestartEntryNode,
  TaskColumnRestartPlan,
  TaskColumnRestartRefusal,
  TaskColumnRestartScope,
} from "./tasks/task-column-restart.js";
export type {
  TaskIdIntegrityAnomaly,
  TaskIdIntegrityAnomalyKind,
  TaskIdIntegrityMeasurementFailure,
  TaskIdIntegrityReport,
  TaskIdIntegrityState,
} from "./tasks/task-id-integrity.js";
export {
  FUSION_TASK_LINEAGE_TRAILER_KEY,
  buildTaskLineageTrailer,
  classifyTaskCommitAssociationConfidence,
  generateTaskLineageId,
  normalizeTaskCommitAssociation,
  parseTaskLineageTrailer,
} from "./tasks/task-lineage.js";
export {
  createDistributedTaskIdAllocator,
  formatDistributedTaskId,
  resolveLocalNodeId,
  DistributedTaskIdError,
} from "./tasks/distributed-task-id.js";
export type { DistributedTaskIdAllocator } from "./tasks/distributed-task-id.js";
export {
  Database,
  createDatabase,
  toJson,
  toJsonNullable,
  fromJson,
  SCHEMA_VERSION,
  // FNXC:CoreTests 2026-06-25-16:30: test-only migrated-DB snapshot hook so
  // cross-package suites (dashboard route tests) can amortize db.init() cost.
  setInMemoryTemplateSnapshot,
} from "./db/db.js";
export {
  ProjectIdentityConflictError,
  ProjectIdentityMismatchError,
  readProjectIdentity,
  writeProjectIdentity,
  hasProjectIdentity,
  PROJECT_IDENTITY_FILENAME,
} from "./central/project-identity.js";
export { ProcessSupervisor, superviseSpawn, FUSION_RECYCLE_EXIT_CODE, FUSION_RECYCLE_RESTART_ENV, isRecycleReattachEnv } from "./process/process-supervisor.js";
/*
FNXC:NonInteractiveGit 2026-09-12-10:05 (RUFU-210):
Gate-barrel mirror of the `index.ts` export (see the maintenance rule above): engine code under
the engine-core gate bundle imports `applyNonInteractiveGitEnv` from `@fusion/core`, which aliases
to this entry point, so the floor must be exported here too — otherwise merger-lane gate tests
fail with "applyNonInteractiveGitEnv is not a function". The module is pure env-object shaping,
gate-safe by construction.
*/
export { NON_INTERACTIVE_GIT_ENV, applyNonInteractiveGitEnv } from "./git/non-interactive-git-env.js";
export type {
  SuperviseSpawnOptions,
  SupervisedChild,
  SupervisedExit,
} from "./process/process-supervisor.js";
export { DatabaseSync } from "./db/sqlite-adapter.js";
export type { Statement, VacuumResult } from "./db/db.js";
export type { ProjectIdentity } from "./central/project-identity.js";
export type { EnsureProjectForPathInput, EnsureProjectForPathResult } from "./central/central-core.js";
export { ArchiveDatabase } from "./db/archive-db.js";
// FNXC:SqliteFinalRemoval 2026-07-08: db-migrate.ts (legacy sqlite migration) is removed on the PostgreSQL branch; its exports are dropped from this gate barrel to match index.ts.
export { GlobalSettingsStore, resolveGlobalDir, resolveGlobalDirForHome } from "./config/global-settings.js";
export { ConfigurationRevisionStore, GLOBAL_CONFIGURATION_OWNER_ID } from "./config/configuration-revision-store.js";
export { configurationTargetKey, createConfigurationRevision, diffConfigurationSnapshots, appendConfigurationRevision, appendGlobalConfigurationRevision, listConfigurationRevisions, listConfigurationRevisionsPage, listGlobalConfigurationRevisions, getConfigurationRevision, getGlobalConfigurationRevision, rollbackConfiguration } from "./async-stores/async-configuration-revision-store.js";
export type { ConfigKind, ConfigChangedBy, ConfigurationOwnerScope, ConfigurationTarget, ConfigurationRevision } from "./types.js";
export { CONFIG_CHANGED_BY_SYSTEM, CONFIG_CHANGED_BY_API_VERIFIED_TOKEN, CONFIG_CHANGED_BY_API_UNVERIFIED, CONFIG_CHANGED_BY_API_VERIFIED_NODE_KEY } from "./types.js";
export { isValidSqliteDatabaseFile } from "./db/sqlite-validation.js";
export { DaemonTokenManager, DAEMON_TOKEN_PREFIX, DAEMON_TOKEN_HEX_LENGTH, isDaemonTokenFormat } from "./cli/daemon-token.js";
export {
  MasterKeyManager,
  MASTER_KEY_KEYCHAIN_SERVICE,
  MASTER_KEY_KEYCHAIN_ACCOUNT,
  MASTER_KEY_FILENAME,
  MasterKeyPermissionError,
  MasterKeyCorruptError,
} from "./secrets/master-key.js";
export {
  assertNotLinkedWorktreeOfExistingProject,
  assertProjectRootDir,
  LinkedWorktreeBootstrapRefusedError,
} from "./central/project-root-guard.js";
export { discoverPiExtensions, formatPiExtensionSource, getEnabledPiExtensionPaths, getFusionAgentDir, getFusionAgentSettingsPath, getLegacyPiAgentDir, getPiExtensionDiscoveryDirs, getProjectRootFromWorktree, reconcileClaudeCliPaths, reconcileDroidCliPaths, resolvePiExtensionProjectRoot, updatePiExtensionDisabledIds } from "./plugins/pi-extensions.js";
export type { PiExtensionEntry, PiExtensionSettings, PiExtensionSource } from "./plugins/pi-extensions.js";
export { canTransition, getValidTransitions, resolveDependencyOrder } from "./board/board.js";
export { computeBlockerFanoutMap, BLOCKER_ESCALATION_COLUMNS, isStaleBlockedByBlocker } from "./tasks/blocker-fanout.js";
export type { BlockerFanoutEntry, BlockerEscalation, ComputeBlockerFanoutOptions } from "./tasks/blocker-fanout.js";
export {
  computeCapacityRisk,
  DEFAULT_CAPACITY_RISK_TODO_THRESHOLD,
} from "./board/capacity.js";
export type { CapacityRiskSignal } from "./board/capacity.js";
export { getPrimaryPrInfo, taskHasManualOpenPullRequest } from "./tasks/task-helpers.js";
export {
  collectLandedMemberReviewAdvisories,
  getTaskMergeBlocker,
  isPreMergeStepsNotRunBlocker,
  isPreMergeStepsNotRunRefusal,
  isUnparsableStepPlanBlocker,
  UNPARSABLE_STEP_PLAN_BLOCKER,
  isStaleContentApprovalBlocker,
  PreMergeStepsNotRunError,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  STALE_CONTENT_APPROVAL_BLOCKER,
  getTaskHardMergeBlocker,
  getMergeConfirmedFinalizationBlocker,
  getUnfinishedStepTitles,
  hasNonTerminalSteps,
  REVIEW_ELIGIBLE_SENTINEL_COLUMN,
  MERGE_CONFIRMED_TRANSIENT_STATUSES,
  clearMergeConfirmedTransientStatus,
  getTaskCompletionBlocker,
  isTaskReadyForMerge,
  allowsAutoMergeProcessing,
  hasSharedBranchMemberAutoMergeHold,
  hasPreMergeRemediationAutoMergeHold,
  hasUserAutoMergeHold,
  isSharedBranchGroupMemberIntegration,
  isLiveSharedBranchGroupMemberIntegration,
  resolveEffectiveAutoMerge,
  resolveEffectiveGroupAutoMerge,
  resolveTaskMergeTarget,
  AWAITING_APPROVAL_PAUSE_REASON,
  isTaskBlockedOnApproval,
  type LandedMemberReviewAdvisory,
  type MergeTargetResolution,
  type MergeTargetResolverOptions,
} from "./merge/task-merge.js";
export { describeMergeContentShape } from "./merge/merge-content-descriptor.js";
export type { MergeContentDescriptor } from "./merge/merge-content-descriptor.js";
export {
  AUTOMATED_BYPASS_ACTORS,
  evaluatePreMergeAdmissionDecision,
  evaluatePreMergeApprovals,
  isAuditedOperatorBypass,
  findUnrunRequiredPreMergeStepIds,
  findGateEvidenceWipedRequiredStepIds,
  findOwedVerdictRequiredPreMergeGates,
  isVerdictLessSkippedOwedVerdictRow,
  countOwedVerdictRequiredGateAttempts,
  OWED_VERDICT_GATE_RERUN_ATTEMPT_LIMIT,
  requiresAuthoredReviewVerdict,
  requiresContentReviewProof,
  hasValidStaleReviewCallbackWaiver,
  evaluateGateRelease,
  resolveCollateralArchivedReviewGate,
  resolveUnprovenReviewApproval,
  evaluateWorkspaceCarrierVerdict,
  COLLATERAL_ARCHIVED_REVIEW_GATE_DIAGNOSTIC,
} from "./merge/pre-merge-approval.js";
/*
FNXC:ReviewWaiverVerdictParity 2026-11-30-04:04 (RUFU-872):
Mirrored from `index.ts` deliberately, not incidentally. `review-lane-dispatch-sweep.test.ts` is an
`engine-core` gate file, and that vitest project resolves `@fusion/core` to THIS barrel, so a value export the
gate bundle does not carry resolves as `undefined` at gate-bundle runtime while every package-scoped run and
the typecheck stay green. `hasValidStaleReviewCallbackWaiver` is consumed as a VALUE by the engine's waiver
parity resolver, which the same sweep calls.
*/
export type { StaleReviewCallbackWaiverReceipt } from "./merge/pre-merge-approval.js";
/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
The gate barrel mirrors the full barrel's witness family: the gate-bundle closure rebuilds from this
file, so an export missing here is invisible to every gate-lane consumer.
*/
export {
  GATE_EVIDENCE_WITNESS_METADATA_KEY,
  captureGateEvidencePriorSatisfied,
  buildGateEvidenceWipedSourceMetadata,
  readGateEvidenceWitness,
  hasWitnessedPriorSatisfaction,
} from "./workflows/gate-evidence-witness.js";
export type { GateEvidenceWitness, GateEvidenceWitnessPriorSatisfied } from "./workflows/gate-evidence-witness.js";
export { getPostMergeFinalizeBlocker, getRequiredPostMergeEvidenceBlocker, getRequiredPostMergeEvidenceDecision, planConfirmedMergeChecklistReconciliation } from "./merge/confirmed-merge-reconciliation.js";
export type { RequiredPostMergeEvidenceDecision } from "./merge/confirmed-merge-reconciliation.js";
export type { ConfirmedMergeChecklistReconciliation } from "./merge/confirmed-merge-reconciliation.js";
/*
FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450):
The engine-core gate project resolves `@fusion/core` through THIS reduced barrel, and both
`merge/auto-merge-finalization.ts` and `merge/post-merge-gate-reseed.ts` read the producer-surface
observation and the bounded refusal episode as VALUES. A value import that the gate barrel does not carry
resolves as undefined at gate-bundle runtime, so the family is re-exported here alongside the gate readers
it feeds.
*/
export { isPostMergeProducerUnreachable } from "./merge/post-merge-producer-surface.js";
export type { PostMergeProducerSurface, PostMergeProducerSurfaceObservation } from "./merge/post-merge-producer-surface.js";
export {
  POST_MERGE_EVIDENCE_REFUSAL_METADATA_KEY,
  POST_MERGE_EVIDENCE_REFUSAL_REFRESH_FLOOR_MS,
  postMergeEvidenceRefusalSignature,
  readPostMergeEvidenceRefusalEpisode,
  decidePostMergeEvidenceRefusal,
  postMergeEvidenceRefusalAgeMs,
  clearPostMergeEvidenceRefusalPatch,
} from "./merge/post-merge-evidence-refusal-episode.js";
export type { PostMergeEvidenceRefusalEpisode, PostMergeEvidenceRefusalObservation, PostMergeEvidenceRefusalDecision } from "./merge/post-merge-evidence-refusal-episode.js";
export type { PreMergeAdmissionDecision, PreMergeApproval, PreMergeApprovalState, GateReleaseDecision, GateReleaseReasonCode, GateReleaseContentInput, GateReleaseSubject, WorkspaceCarrierVerdict } from "./merge/pre-merge-approval.js";

export {
  MERGE_LANE_DECLINE_METADATA_KEY,
  clearedMergeLaneDeclinePatch,
  declineContradictsRecordedGreen,
  declineFromGateRelease,
  mergeLaneDeclineEpisodeId,
  mergeLaneDeclineLabelKey,
  mergeLaneDeclineRemedy,
  mergeLaneDeclineState,
  readMergeLaneDecline,
  withMergeLaneDecline,
} from "./merge/merge-lane-decline.js";
export { staleContentApprovalBlockerFor } from "./merge/task-merge.js";
export type { MergeLaneDecline, MergeLaneDeclineCode, MergeLaneDeclineRow } from "./merge/merge-lane-decline.js";
export {
  isBranchGroupMemberLanded,
  isBranchGroupComplete,
} from "./branch/branch-group-completion.js";
export type {
  PrEntity,
  PrEntityCreateInput,
  PrEntityUpdate,
  PrEntityState,
  PrEntitySourceType,
  PrReviewDecision,
  PrChecksRollup,
  PrReadinessCapability,
  PrReadinessCapabilityState,
  PrReadinessSnapshot,
  PrRequiredCheck,
  PrRequiredCheckState,
  PrThreadState,
  PrThreadOutcome,
} from "./types.js";
export {
  isPrEntityActive,
  isPrBacked,
  isPrEntityActionable,
  isPrEntityAutoMergeReady,
  isCurrentHeadReadinessReady,
  autoMergeGateReason,
  summarizePrThreadActivity,
  type PrThreadActivity,
} from "./merge/pr-entity.js";
export {
  findVitestProcessIds,
  findVitestProcessInventory,
  classifyVitestAttribution,
  type FindVitestProcessIdsOptions,
  type VitestProcessInventory,
  type VitestAttributionState,
  type VitestUnscopedReason,
} from "./process/vitest-processes.js";
export {
  VITEST_ATTRIBUTION_UNAVAILABLE_MUTATION_TYPE,
  VITEST_ATTRIBUTION_AUDIT_REFRESH_FLOOR_MS,
  recordVitestKillAttribution,
  resetVitestAttributionAuditWindows,
  type VitestAttributionAuditRecord,
  type VitestAttributionAuditOutcome,
  type VitestKillAuditSource,
} from "./process/vitest-attribution-audit.js";
export {
  FUSION_PROC_ROOT_ENV,
  PROC_CWD_DELETED_SUFFIX,
  isCwdAttributedTo,
  isProcTableAvailable,
  readProcessCwd,
  readProcessCwds,
  resolveProcRoot,
  type ProcessCwdTable,
  type ReadProcessCwdOptions,
} from "./process/proc-cwd.js";
export {
  classifyProviderError,
  countPriorStallDeadlockParks,
  countRecentIdenticalStallEntries,
  getLatestFailedPreMergeStepProgressAt,
  getInReviewStallReason,
  IN_REVIEW_STALL_DEADLOCK_LOG_PREFIX,
  IN_REVIEW_STALL_LOG_PREFIX,
  IN_REVIEW_STALL_TERMINAL_LOG_PREFIX,
  DEFAULT_STALE_MERGING_MIN_AGE_MS,
  /* FNXC:MergeLivenessStall 2026-12-15-23:55 (RUFU-1052): mirrored into the GATE barrel so a gate
     slice that resolves `@fusion/core` through index.gate.ts still sees the shared silence floor.
     A helper exported only from the main barrel is a TypeError at the first call there. */
  DEFAULT_MERGE_AGENT_LIVENESS_FLOOR_MS,
  DEFAULT_IN_REVIEW_STALL_DEADLOCK_THRESHOLD,
  resolveInReviewStallDeadlockThreshold,
  DEFAULT_MAX_AUTO_MERGE_RETRIES,
  resolveMaxAutoMergeRetries,
  DEFAULT_MAX_CONSECUTIVE_TOOL_FAILURE_RETRIES,
  DEFAULT_CONSECUTIVE_TOOL_FAILURE_RETRY_BACKOFF_MS,
  CONSECUTIVE_TOOL_FAILURE_RETRY_THRESHOLD,
  resolveMaxConsecutiveToolFailureRetries,
  resolveConsecutiveToolFailureRetryBackoffMs,
  resolveConsecutiveToolFailureThreshold,
  resolveExecutorEscalationTarget,
  resolveReviewConvergenceEscalationTarget,
  resolveReviewArbitrationTarget,
} from "./tasks/in-review-stall.js";
export type { ExecutorEscalationTarget, InReviewStallSignal, InReviewStallCode, ProviderErrorClassification } from "./tasks/in-review-stall.js";
/* FNXC:TaskStallReason 2026-09-01-15:35 (RUFU-174): canonical read-derived stall/hold reason. */
export {
  deriveTaskStallReason,
  HELD_HUMAN_REVIEW_STALL_REASON,
  /*
  FNXC:GateEvidenceWitness 2026-12-11-05:45 (RUFU-908):
  Mirrored into the GATE barrel for the reason RUFU-547 states for any shared name: a gate slice that
  could not import the builder would restate the sentence and drift from its canonical tail.
  */
  gateEvidenceWipedStallReason,
  readPlanAdmissionStallEpisode,
  planAdmissionStallWrite,
  clearPlanAdmissionStallPatch,
  PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS,
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-05:32 (RUFU-807 Step 3):
  The hold-release starvation pair, in the gate barrel beside its planning twin for the reason above: the
  engine's release sweep writes the episode and core resets clear it, so both lanes must resolve the same
  decider and the same two floors. HOLD_RELEASE_STARVED_STALL_REASON joins the sentence group because the
  dashboard and the stall ladder read the sentence off the derived reason, never restate it.
  */
  readHoldReleaseStarvationEpisode,
  holdReleaseStarvationWrite,
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-08:10 (RUFU-807 Step 4):
  The nomination predicate joins the barrel because a SECOND surface now speaks this state — the release
  refusal sentence in the engine — and it must decide to speak on exactly the measurement the board badge
  uses. Two copies of the threshold rule is how a card ends up wearing the badge while its refusal text
  still promises a run.
  */
  holdReleaseStarvationAgeMs,
  holdReleaseStarvationIsNominating,
  clearHoldReleaseStarvationPatch,
  HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS,
  HOLD_RELEASE_STARVATION_ESCALATION_FLOOR_MS,
  HOLD_RELEASE_STARVATION_NAME_AFTER_DEFERRALS,
  HOLD_RELEASE_STARVED_STALL_REASON,
  PLAN_ADMISSION_THROTTLED_STALL_REASON,
  PLAN_LANE_INELIGIBLE_STALL_REASON,
  PLAN_PREMISE_HELD_STALL_REASON,
  PLAN_SPEC_UNREADABLE_STALL_REASON,
  PLAN_RECOVERY_BACKOFF_STALL_REASON,
  PLAN_NO_ADMISSION_STALL_REASON,
  RECOVERABLE_WORK_STALL_REASON,
  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892): mirrored in the GATE barrel too, for the reason
  RUFU-547 states for any shared name. The badge authority and the engine's marker-clearing pass ask the
  same question — "does this queued marker name who must clear it?" — and a gate slice that could not
  import it would restate the receipt table and drift from the badge it is supposed to explain.
  */
  hasQueuedWaitReceipt,
  isStallStatusOwnedByWriter,
  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700): mirrored in the GATE barrel too, for the reason
  RUFU-547 states for any shared name: the engine's planning-admission sweep imports the park set and the
  stored-failure presence helper from here, and a gate slice that could not would restate the vocabulary
  and drift from the badge authority.
  */
  PLANNING_LANE_STALE_PARK_STATUSES,
  isPlanningLaneStaleParkStatus,
  carriesStoredFailure,
  type PlanningLaneStaleParkStatus,
  /*
  FNXC:WithheldAdmissionLiveness 2026-12-03-10:32 (RUFU-1203 Step 1):
  The single liveness decider for all three withheld-admission episodes, exported into the gate barrel for
  the reason RUFU-807 gives for its own pair: the engine's admission lanes WRITE these episodes and the
  alert authority in another package READS them, so both must resolve one freshness rule and one floor
  constant rather than each restating it.
  */
  liveWithheldAdmissionEpisode,
  WITHHELD_ADMISSION_LIVENESS_FLOOR_MS,
} from "./tasks/task-stall-reason.js";
export type { QueuedReceiptFacts } from "./tasks/task-stall-reason.js";
export type { TaskStallReason, TaskStallReasonCode, StallableTask, TaskStallReasonContext, PlanAdmissionStallObservation, HoldReleaseStarvationObservation, WithheldAdmissionEpisodeKind, LiveWithheldAdmissionEpisode } from "./tasks/task-stall-reason.js";
export {
  readWipAdmissionStallEpisode,
  wipAdmissionStallWrite,
  clearWipAdmissionStallPatch,
  wipAdmissionParkSignature,
  isWipAdmissionStallCode,
  wipAdmissionStallAgeMs,
  /*
  FNXC:CapacityAttribution 2026-11-24-16:20 (RUFU-1059): in BOTH barrels, which is the rule RUFU-547 states
  above for a shared name. `wipAdmissionCountsAreOwn` is asked by core's writer before it stores an occupancy and
  by the engine's publisher before it hands one over; a gate lane that could not import it would have to restate
  the ownership table, and a restated table is exactly how one seam ends up keeping counts another seam dropped.
  The specificity table and the code registry travel for the same reason - a reader must be able to ask the
  registry instead of re-typing it.
  */
  wipAdmissionCountsAreOwn,
  wipAdmissionEpisodeIsReadiness,
  WIP_ADMISSION_GATE_SPECIFICITY,
  WIP_ADMISSION_STALL_CODES,
  formatWipAdmissionStallWait,
  WIP_ADMISSION_STALL_REFRESH_FLOOR_MS,
  WIP_ADMISSION_STALL_ESCALATION_FLOOR_MS,
} from "./tasks/wip-admission-park.js";
export type { WipAdmissionStallObservation } from "./tasks/wip-admission-park.js";
/*
FNXC:MergeWindowPhase 2026-12-09-17:31 (RUFU-1392):
The merge-window phase episode's pure halves and the derivation, in BOTH barrels (this rule barrel and
the full barrel) for the reason RUFU-807 states for its own pair: the engine's authoring seam writes the
episode, the read side derives the phase from it, and the notification and dashboard lanes branch on the
code, so a helper missing from one barrel is invisible locally and TypeError-red in the CI merge gate.
*/
export {
  readMergeWindowPhase,
  mergeWindowPhaseWrite,
  clearMergeWindowPhasePatch,
  isMergeWindowPhaseCode,
  mergeWindowPhaseIsReapable,
  mergeWindowPhaseAgeMs,
  MERGE_WINDOW_PHASE_CODES,
  MERGE_WINDOW_REFRESH_FLOOR_MS,
  MERGE_WINDOW_AGE_ESCALATION_MS,
} from "./tasks/merge-window-phase.js";
export type { MergeWindowPhaseObservation } from "./tasks/merge-window-phase.js";
export {
  deriveMergeWindowPhase,
  MERGE_WINDOW_PHASE_SENTENCES,
  MERGE_PASS_RUNNING_STALL_REASON,
  MERGE_LAND_CLAIM_QUEUED_STALL_REASON,
  MERGE_COOLDOWN_HOLD_STALL_REASON,
  MERGE_TIP_REBUILDING_STALL_REASON,
  MERGE_PASS_ABANDONED_STALL_REASON,
} from "./tasks/task-stall-reason.js";
// FNXC:StallParkReleaseBound 2026-11-23-03:52 (RUFU-877):
// Mirror of the same block in index.ts, for the reason RUFU-807 states: the engine-core merge-gate vitest
// project resolves @fusion/core through the bundle built from THIS file, and self-healing.ts plus the
// stall-park release notice import these symbols inside the gate's transitive closure, so a barrel-only
// omission is invisible locally and TypeError-red in CI.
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
Same rule, same two barrels. `self-healing.ts` sits in the gate's transitive closure and now writes the
workspace-teardown stall register and announcement record, so an omission here would be invisible locally and
TypeError-red in the CI merge gate.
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
export type { TaskWorkspaceTeardownStallEpisode, TaskWorkspaceTeardownStallRegister, TaskWorkspaceTeardownNoticeRecord } from "./types/task/task-core.js";
export {
  WIP_ADMISSION_STALL_SENTENCES,
  WIP_ADMISSION_SCHEDULER_SEAM_STALL_REASON,
  WIP_ADMISSION_COLUMN_CAPACITY_STALL_REASON,
  WIP_ADMISSION_UNPROVEN_STALL_REASON,
  WIP_ADMISSION_DOWNSTREAM_FULL_STALL_REASON,
  WIP_ADMISSION_MOVE_REFUSED_STALL_REASON,
  WIP_ADMISSION_NO_TARGET_STALL_REASON,
  WIP_ADMISSION_AWAITING_PLANNING_STALL_REASON,
  WIP_ADMISSION_AWAITING_APPROVAL_STALL_REASON,
  WIP_ADMISSION_PLAN_PREMISE_STALL_REASON,
  WIP_ADMISSION_GATE_REFUSED_STALL_REASON,
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-16:40 (RUFU-1110 code-review P0):
  The readiness arms' canonical sentences and their unrecorded-arm fallback, mirrored from `index.ts` into the
  gate barrel. The engine's `wipAdmissionReadinessHistoryLine` renders its History line from this table, and the
  engine-core merge-gate vitest project resolves `@fusion/core` to the bundle built from THIS barrel
  (`scripts/build-engine-core-gate-bundle.mjs`). Omitting these two symbols here made that import `undefined` in
  the gate lane, so `WIP_ADMISSION_READINESS_STALL_SENTENCES[arm]` threw — a latent silent readiness refusal
  (the exact defect this card removes) that no curated gate test happened to cross. Parity with `index.ts` is the
  contract; a new sentence exported there must be added here in the same change.
  */
  WIP_ADMISSION_READINESS_STALL_SENTENCES,
  WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON,
} from "./tasks/task-stall-reason.js";

/*
FNXC:PlanningAdmissionStall 2026-09-25-17:48 (RUFU-273):
Planning-lane episode surface. `PLAN_ADMISSION_STALL_METADATA_KEY` is exported from both barrels for
the same reason RUFU-246's premise key is: the value is a runtime string shared by writers and readers
across package boundaries, so an inlined literal at a call site could drift silently.

The write-side helpers (`planAdmissionStallWrite`, `clearPlanAdmissionStallPatch`,
`PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS`) are exported for the same reason: triage and the reconciliation
sweep are separate writers of one key, and the refresh/firstAt/stallCount discipline must be decided in
one place or the two lanes will disagree about what a sustained stall looks like.
*/
/*
FNXC:DeterministicSpecRejection 2026-11-08-03:20 (RUFU-485):
The deterministic-spec-rejection episode joins this planning-lane group in BOTH barrels for the same
reason RUFU-273 states above: the triage writer and the self-healing owner are separate lanes reading
one key, and engine-core gate tests resolve `@fusion/core` to this file, so a key exported only from
the full barrel would be unreadable from exactly the lane that must honour the short-circuit.
*/
/*
FNXC:StrandedContinuationReclaim 2026-11-11-23:46 (RUFU-547):
The stranded-reclaim episode joins this group in BOTH barrels for the reason RUFU-273 states above, with an
extra sharp edge: the engine writes the key and the CORE operator-reset patch clears it, so a key exported
only from the full barrel would have the gate lane persist `undefined` as a literal property name while
`buildManualRetryResetPatch` nulls the real one — an operator Retry that silently never lifts the bound.
*/
export { PLAN_ADMISSION_STALL_METADATA_KEY, DETERMINISTIC_SPEC_REJECTION_METADATA_KEY, SPEC_SHAPE_REPAIR_METADATA_KEY, PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY, WIP_ADMISSION_STALL_METADATA_KEY, MERGE_WINDOW_PHASE_METADATA_KEY, BRANCH_CONFLICT_RECOVERY_EPISODE_METADATA_KEY, STRANDED_CONTINUATION_RECLAIM_METADATA_KEY, STALL_PARK_EPISODE_METADATA_KEY, /* FNXC:HoldReleaseArmedPriority 2026-11-21-05:32 (RUFU-807 Step 3): in BOTH barrels for the reason RUFU-547 states above - the engine writes this key and core's operator-reset patch clears it, so a gate lane that could not name it would persist `undefined` as a literal property while buildManualRetryResetPatch nulled the real one. */ HOLD_RELEASE_STARVATION_METADATA_KEY, MERGE_GATE_REROUTE_EPISODE_METADATA_KEY, MAX_MERGE_GATE_REROUTES_PER_WINDOW, MERGE_GATE_REROUTE_WINDOW_MS } from "./types.js";
export type { StrandedContinuationReclaimAnnouncement, StrandedContinuationReclaimEpisode } from "./types.js";
export type { TaskPlanAdmissionStallCode, TaskPlanAdmissionStallEpisode } from "./types.js";
export type { TaskHoldReleaseStarvationCode, TaskHoldReleaseStarvationEpisode } from "./types.js";
export type { TaskDeterministicSpecRejectionEpisode } from "./types.js";
/* FNXC:SpecShapeRepair 2026-12-16-17:55 (RUFU-752): named in BOTH barrels so a gate lane that resolves @fusion/core through the gate barrel still names the episode type. */
export type { TaskSpecShapeRepairEpisode } from "./types.js";
/* FNXC:PromptWriteOutputBudget 2026-11-30-07:40 (RUFU-1067): BOTH barrels, for the reason RUFU-547 states above - the engine writes this episode and core's operator-reset patch clears it, so a gate lane that could not name it would persist `undefined` as a literal property while buildManualRetryResetPatch nulled the real one. */
export type { TaskPromptWriteOutputBudgetEpisode } from "./types.js";
export type { TaskWipAdmissionStallCode, TaskWipAdmissionStallEpisode, TaskWipRefusalGate, TaskWipAdmissionReadinessReason, MergeWindowPhaseCode, MergeWindowPhaseProvenance, TaskMergeWindowPhaseEpisode } from "./types.js";
/*
FNXC:WipRefusalAttribution 2026-11-24-16:20 (RUFU-1059): the closed refusal-gate vocabulary in BOTH barrels.
A persisted `gate` is read back by core and written by the engine, so a lane that cannot name the members cannot
validate one, and an unvalidated gate id is a code the dashboard has no copy for.
*/
export { TASK_WIP_REFUSAL_GATES, isWipRefusalGate, TASK_WIP_ADMISSION_READINESS_REASONS, isTaskWipAdmissionReadinessReason, TASK_WIP_ADMISSION_REFUSAL_CLASSES, isTaskWipAdmissionRefusalClass, type TaskWipAdmissionRefusalClass } from "./types.js";
export type { TaskBranchConflictRecoveryEpisode } from "./types.js";
export {
  getStalePausedReviewSignal,
  DEFAULT_STALE_PAUSED_REVIEW_THRESHOLD_MS,
} from "./tasks/stale-paused-review.js";
export type { StalePausedReviewCode, StalePausedReviewSignal } from "./tasks/stale-paused-review.js";
export {
  getInReviewStalledSignal,
  DEFAULT_IN_REVIEW_STALLED_THRESHOLD_MS,
} from "./tasks/in-review-stalled.js";
export type { InReviewStalledCode, InReviewStalledSignal } from "./tasks/in-review-stalled.js";
export {
  getStalePausedTodoSignal,
  DEFAULT_STALE_PAUSED_TODO_THRESHOLD_MS,
} from "./tasks/stale-paused-todo.js";
export type { StalePausedTodoCode, StalePausedTodoSignal } from "./tasks/stale-paused-todo.js";
export {
  getTaskAgeStalenessSignal,
  DEFAULT_TASK_AGE_STALENESS_THRESHOLDS,
} from "./tasks/task-age-staleness.js";
export type {
  TaskAgeStalenessLevel,
  TaskAgeStalenessSignal,
  TaskAgeStalenessThresholds,
} from "./tasks/task-age-staleness.js";
export {
  isGhAvailable,
  isGhAuthenticated,
  resetGhAvailabilityCache,
  runGh,
  runGhAsync, 
  runGhJson, 
  runGhJsonAsync, 
  getGhErrorMessage, 
  classifyGhError,
  ensureGhAuth,
  parseRepoFromRemote,
  getCurrentRepo,
  getPushRepo,
  type GhError,
  type GhErrorClassificationContext,
  type GhErrorCode,
  type StructuredGhError,
} from "./cli/gh-cli.js";
export {
  parseRepoSlug,
  isValidRepoSlug,
  resolveTaskGithubTracking,
} from "./git/github-tracking.js";
export type { RepoSlug, ResolvedTaskGithubTracking } from "./git/github-tracking.js";
export { resolveTaskSessionAdvisorEnabled } from "./agents/session-advisor.js";
export type { ResolvedTaskSessionAdvisor } from "./agents/session-advisor.js";
export { AUTOMATION_PRESETS, AUTOMATION_SELECTABLE_TOOLS, MAX_RUN_HISTORY } from "./automation/automation.js";
export type { ScheduleType, ScheduledTask, ScheduledTaskCreateInput, ScheduledTaskUpdateInput, AutomationRunResult, AutomationStepType, AutomationStep, AutomationStepResult, AutomationSelectableTool } from "./automation/automation.js";
export { AutomationStore } from "./automation/automation-store.js";
export type { AutomationStoreEvents } from "./automation/automation-store.js";
export { runCommandAsync } from "./process/run-command.js";
export type { RunCommandOptions, RunCommandResult } from "./process/run-command.js";
export {
  EXPERIMENT_SESSION_STATUSES,
  EXPERIMENT_METRIC_DIRECTIONS,
  EXPERIMENT_RECORD_TYPES,
  EXPERIMENT_RUN_OUTCOMES,
  isRunRecord,
  isConfigRecord,
  isHookRecord,
  isFinalizeRecord,
} from "./eval/experiment-session-types.js";
export type {
  ExperimentSessionStatus,
  ExperimentMetricDirection,
  ExperimentMetricDefinition,
  ExperimentRecordType,
  ExperimentRunOutcome,
  ExperimentSecondaryMetric,
  ExperimentRunRecordPayload,
  ExperimentConfigRecordPayload,
  ExperimentHookRecordPayload,
  ExperimentFinalizeRecordPayload,
  ExperimentSessionRecord,
  ExperimentSession,
  ExperimentSessionCreateInput,
  ExperimentSessionUpdateInput,
  ExperimentSessionRecordAppendInput,
  ExperimentSessionListOptions,
  ExperimentSessionStoreEvents,
} from "./eval/experiment-session-types.js";
export { ExperimentSessionStore } from "./eval/experiment-session-store.js";
export {
  detectFnBinary,
  FN_NPM_PACKAGE,
  FN_INSTALL_NPM,
  FN_INSTALL_CURL,
  FN_NPX_INVOCATION,
} from "./cli/fn-binary.js";
export type { FnBinaryStatus, FnBinaryName } from "./cli/fn-binary.js";
export {
  validateNodeOverrideChange,
  type NodeOverrideValidationResult,
  type NodeOverrideBlockReason,
} from "./mesh/node-override-guard.js";
export {
  SANDBOX_BACKEND_NAMES,
  SANDBOX_FAILURE_MODES,
  validateDirectMergeCommitStrategy,
  validateGithubAuthMode,
  validateGithubRepoSlug,
  validateLocale,
  validateSandboxBackendName,
  validateSandboxFailureMode,
  validateSandboxPolicy,
  validateSandboxProjectSettings,
  validateMcpServerDefinition,
  validateMcpServerDefinitionDetailed,
  validateMcpServerDefinitions,
  validateMcpServerDefinitionsDetailed,
  validateMcpServersSettings,
  validateMcpServersSettingsDetailed,
  validateUnavailableNodePolicy,
} from "./config/settings-validation.js";
export type { McpValidationError, McpValidationResult } from "./config/settings-validation.js";

export { parseSandboxPromptOverride, resolveSandboxBackend } from "./sandbox/sandbox-prompt-override.js";

// ── Routine System ───────────────────────────────────────────────────
export {
  MAX_ROUTINE_RUN_HISTORY,
  isCronTrigger,
  isWebhookTrigger,
  isApiTrigger,
  isManualTrigger,
} from "./automation/routine.js";
export type {
  RoutineTriggerType,
  RoutineCronTrigger,
  RoutineWebhookTrigger,
  RoutineApiTrigger,
  RoutineManualTrigger,
  RoutineTrigger,
  RoutineCatchUpPolicy,
  RoutineExecutionPolicy,
  RoutineExecutionResult,
  Routine,
  RoutineCreateInput,
  RoutineUpdateInput,
} from "./automation/routine.js";
export { RoutineStore } from "./automation/routine-store.js";
export type { RoutineStoreEvents } from "./automation/routine-store.js";

// ── Notification Provider System ────────────────────────────────
export type { NotificationProvider } from "./notification/provider.js";
export { NotificationDispatcher } from "./notification/dispatcher.js";
export type {
  NotificationDispatcherConfig,
  NotificationResult,
} from "./notification/types.js";
export { NOTIFICATION_EVENTS } from "./types.js";

// ── Plugin System ─────────────────────────────────────────────────────
export type {
  PluginManifest,
  PluginSettingSchema,
  PluginSettingType,
  PluginOnLoad,
  PluginOnUnload,
  PluginOnSchemaInit,
  PluginOnTaskCreated,
  PluginOnTaskMoved,
  PluginOnTaskCompleted,
  PluginOnError,
  PluginToolDefinition,
  PluginToolResult,
  PluginRouteDefinition,
  PluginRouteMethod,
  PluginRouteResponse,
  PluginRouteResult,
  PluginUiSurface,
  PluginUiSlotDefinition,
  PluginUiContributionSurface,
  PluginUiContributionWhen,
  PluginUiActionDescriptor,
  SettingsProviderCardContribution,
  SettingsConfigSectionContribution,
  OnboardingProviderCardContribution,
  OnboardingSetupHelpContribution,
  OnboardingProviderRecommendationContribution,
  PostOnboardingRecommendationContribution,
  PluginUiContributionDefinition,
  PluginUiContributionInputDefinition,
  PluginDashboardViewDefinition,
  PluginRuntimeManifestMetadata,
  PluginRuntimeFactory,
  PluginRuntimeRegistration,
  CliProviderType,
  CliProviderActionMetadata,
  CliProviderProbeResult,
  CliProviderModelDiscoveryResult,
  CliProviderRuntimeRegistration,
  CliProviderContribution,
  PluginContext,
  CreateAiSessionOptions,
  AiSessionResult,
  CreateAiSessionFactory,
  CreateInteractiveAiSessionOptions,
  InteractiveAiSessionProgressEvent,
  InteractiveAiSessionEvent,
  InteractiveAiSession,
  CreateInteractiveAiSessionResult,
  CreateInteractiveAiSessionFactory,
  PluginLogger,
  PluginSkillContribution,
  PluginMcpServerContribution,
  PluginWorkflowStepContribution,
  PluginTraitContribution,
  PluginTraitHookDescriptor,
  PluginTraitFlags,
  PluginPromptSurface,
  PluginPromptContribution,
  PluginPromptContributions,
  ExecutorRuntimeTaskContext,
  ExecutorRuntimeEnvContribution,
  PluginExecutorRuntimeEnvHook,
  PluginSetupStatus,
  PluginSetupCheckResult,
  PluginSetupHooks,
  PluginSetupManifest,
  FusionPlugin,
  PluginState,
  PluginInstallation,
} from "./plugins/plugin-types.js";
export {
  validatePluginManifest,
  validatePluginTraitContribution,
  validateWorkflowExtensionContribution,
  PLUGIN_TRAIT_RESTRICTED_FLAGS,
  PLUGIN_TRAIT_ALLOWED_HOOK_POINTS,
  PLUGIN_TRAIT_SCHEMA_VERSION,
  normalizePluginUiContributionSurface,
  normalizePluginUiContributionDefinition,
} from "./plugins/plugin-types.js";
export type {
  WorkflowExtensionContribution,
  WorkflowExtensionMetadata,
  WorkflowExtensionBaseContribution,
  WorkflowColumnMetadataExtensionContribution,
  WorkflowMovePolicyExtensionContribution,
  WorkflowWorkEngineExtensionContribution,
  WorkflowNodeHandlerExtensionContribution,
  TaskVerdictProviderExtensionContribution,
  AutoMergeFactProviderExtensionContribution,
  WorkflowExtensionConfigField,
  WorkflowExtensionConfigSchema,
  WorkflowExtensionFallback,
  WorkflowExtensionKind,
  WorkflowMovePolicyDecision,
  WorkflowMovePolicyInput,
  WorkflowMovePolicyHandler,
  WorkflowWorkEngineDispatchResult,
  WorkflowWorkEngineInput,
  WorkflowWorkEngineHandler,
  WorkflowNodeExtensionResult,
  WorkflowNodeHandlerInput,
  WorkflowNodeExtensionHandler,
  TaskVerdictStatus,
  TaskVerdictProviderInput,
  TaskVerdictProviderResult,
  TaskVerdictProviderHandler,
  AutoMergeRoute,
  AutoMergeFactProviderInput,
  AutoMergeFactProviderResult,
  AutoMergeFactProviderHandler,
} from "./workflows/workflow-extension-types.js";
export {
  WORKFLOW_EXTENSION_SCHEMA_VERSION,
  workflowExtensionRegistryId,
} from "./workflows/workflow-extension-types.js";
export {
  WorkflowExtensionRegistry,
  WorkflowExtensionRegistrationError,
  getWorkflowExtensionRegistry,
  __resetWorkflowExtensionRegistryForTests,
} from "./workflows/workflow-extension-registry.js";
export type {
  WorkflowExtensionDefinition,
  WorkflowExtensionRegistrationReason,
} from "./workflows/workflow-extension-registry.js";
export {
  createBoardActionServices,
} from "./board/board-action-services.js";
export type {
  BoardActionServices,
  BoardActionTaskStore,
  MoveBoardTaskInput,
  UpdateBoardTaskInput,
} from "./board/board-action-services.js";
export { PluginStore } from "./stores/plugin-store.js";
export type { PluginStoreEvents, PluginRegistrationInput, PluginUpdateInput } from "./stores/plugin-store.js";
export { PluginLoader, resolvePluginEntryPath } from "./plugins/plugin-loader.js";
export { scanPluginSecurity } from "./plugins/plugin-security-scan.js";
export type { PluginSecurityScanResult, PluginSecurityFinding } from "./plugins/plugin-security-scan.js";
export type {
  PluginLoaderOptions,
  PluginLoadedEvent,
  PluginUnloadedEvent,
  PluginReloadedEvent,
  PluginErrorEvent,
} from "./plugins/plugin-loader.js";
export {
  BackupManager,
  createBackupManager,
  generateBackupFilename,
  generateCentralBackupFilename,
  currentBackupTimestamp,
  validateBackupSchedule,
  validateBackupRetention,
  validateBackupDir,
  runBackupCommand,
  syncBackupAutomation,
  syncBackupRoutine,
  planBackupRoutineSync,
  buildBackupScheduleStatus,
  BACKUP_SCHEDULE_NAME,
  resolveBackendConnectionString,
  resolveGlobalBackupRoot,
} from "./backup/backup.js";
export type { BackupInfo, BackupOptions, BackupFileInfo, BackupPairInfo, BackupRoutineSyncPlan, BackupScheduleStatus } from "./backup/backup.js";
export { GlobalRoutineStore } from "./automation/global-routine-store.js";
export { migrateBackupSettingsToGlobalOnce, planBackupSettingsMigration, resolveBackupSettingsMigrationConflict } from "./backup/backup-settings-migration.js";
export type { BackupSettingKey } from "./backup/backup-settings-migration.js";
export {
  registerEmbeddedRuntimeUrl,
  releaseEmbeddedRuntimeLease,
  invalidateEmbeddedRuntimeUrl,
  getActiveEmbeddedRuntimeUrl,
  clearActiveEmbeddedRuntimeUrl,
} from "./postgres/active-backend-registry.js";
export type { EmbeddedRuntimeLease } from "./postgres/active-backend-registry.js";
export {
  MemoryBackupManager,
  createMemoryBackupManager,
  runMemoryBackupCommand,
  validateMemoryBackupSchedule,
  MEMORY_BACKUP_SCHEDULE_NAME,
  syncMemoryBackupAutomation,
  syncMemoryBackupRoutine,
} from "./memory/memory-backup.js";
export type {
  MemoryBackupInfo,
  MemoryBackupOptions,
  TargetedBackupFile,
  RetentionScanRoots,
  UnmanagedMemoryCopyFinding,
  UnmanagedMemoryCopiesReport,
  SnapshotCoverageResult,
} from "./memory/memory-backup.js";
export {
  MEMORY_BACKUP_RETENTION_MAX_BYTES,
  MEMORY_BACKUP_MIN_FREE_BYTES,
  MEMORY_BACKUP_REFUSAL_TOKEN,
  MEMORY_BACKUP_PROJECTION_SAFETY_PERCENT,
  MemoryBackupCapacityRefusalError,
  estimateProjectedRetentionBytes,
  measureBackupFreeBytes,
  preflightMemoryBackupCapacity,
  isMemoryBackupCapacityRefusal,
} from "./memory/memory-backup-capacity.js";
export type { MemoryBackupCapacityReason, MemoryBackupCapacityVerdict } from "./memory/memory-backup-capacity.js";
export {
  exportSettings,
  importSettings,
  validateImportData,
  generateExportFilename,
  readExportFile,
  writeExportFile,
  SETTINGS_EXPORT_VERSION,
} from "./config/settings-export.js";
export type {
  SettingsExportData,
  ExportSettingsOptions,
  ImportSettingsOptions,
  ImportResult,
  WorkflowSettingsExportSection,
} from "./config/settings-export.js";

// ── AI Summarization ─────────────────────────────────────────────────────

export {
  summarizeTitle,
  summarizeMergeCommit,
  summarizeCommitBody,
  summarizeCommitSubject,
  sanitizeCommitSubject,
  deriveFallbackTaskTitle,
  deriveTaskLabelFromDescription,
  deriveTaskLabelDetails,
  isHeadingShapedTaskTitle,
  resolveTaskTitleWrite,
  describeTaskTitleRejection,
  describeCreateTaskTitleRejection,
  deriveCreateTaskTitleFloor,
  MAX_TASK_LABEL_LENGTH,
  DEFAULT_TASK_LABEL_MAX_LENGTH,
  checkRateLimit,
  getRateLimitResetTime,
  validateDescription,
  SUMMARIZE_SYSTEM_PROMPT,
  MERGE_COMMIT_SUMMARIZE_SYSTEM_PROMPT,
  COMMIT_BODY_SYSTEM_PROMPT,
  COMMIT_SUBJECT_SYSTEM_PROMPT,
  MAX_COMMIT_SUBJECT_LENGTH,
  DEFAULT_COMMIT_SUBJECT_TIMEOUT_MS,
  MAX_DESCRIPTION_LENGTH,
  MAX_TITLE_SUMMARIZE_INPUT_LENGTH,
  MIN_DESCRIPTION_LENGTH,
  MAX_TITLE_LENGTH,
  MAX_MERGE_COMMIT_SUMMARY_LENGTH,
  FALLBACK_TASK_TITLE,
  MAX_COMMIT_BODY_INPUT_LENGTH,
  MAX_COMMIT_BODY_LENGTH,
  DEFAULT_COMMIT_BODY_TIMEOUT_MS,
  MAX_REQUESTS_PER_HOUR,
  ValidationError,
  RateLimitError,
  AiServiceError,
  __resetSummarizeState,
} from "./ai/ai-summarize.js";
/*
FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): mirrored from index.ts — the engine-core vitest project
resolves `@fusion/core` through THIS barrel, so a gate-barrel omission TypeErrors in the merge gate while
lint, typecheck, and build all stay green. `file-scope-lease.test.ts` pins the same both-barrels rule.
*/
export {
  findDisallowedAgentTextChars,
  isAgentTextAllowed,
  formatAgentTextRejection,
  assertAgentTextAllowed,
  describeAgentTextAllowlist,
  formatAgentTextCodePoint,
  AgentTextCharsetError,
  AGENT_TEXT_REJECTION_MAX_ENUMERATED,
  AGENT_TEXT_GUARANTEED_SLOVAK_ROSTER,
  type AgentTextDisallowedChar,
} from "./agent-text-charset.js";
/*
FNXC:StoredTextCharset 2026-12-15-13:50 (RUFU-1098): the shared non-Latin classification exported
from BOTH barrels; the gate barrel is the one the engine-core vitest project and the merge gate
resolve through, so an omission here is a merge-gate TypeError, not a lint warning.
*/
export {
  NON_LATIN_LETTER,
  findNonLatinLetters,
  isNonLatinFree,
  nonLatinScriptName,
  formatNonLatinCodePoint,
  formatNonLatinRejection,
  MAX_REPORTED_NON_LATIN_FINDINGS,
  type NonLatinFinding,
} from "./text-integrity/non-latin-script.js";
export {
  STORED_TEXT_CHARSET_POLICY,
  StoredTextCharsetError,
  assertStoredTextAllowed,
  observeStoredText,
  classifyStoredSurface,
  resolveStoredTextOrigin,
  type StoredTextOrigin,
  type StoredTextMode,
  type StoredTextSurfacePolicy,
  type StoredTextGuardHost,
  type StoredTextMessageSink,
  type StoredTextClassification,
} from "./text-integrity/stored-text-charset.js";
export {
  censusStoredText,
  STORED_TEXT_CENSUS_ALLOWLIST,
  CENSUS_MAX_REPORTED_FINDINGS,
  type StoredTextCensusReaders,
  type StoredTextCensusFinding,
  type StoredTextCensusResult,
  type CensusAllowlistEntry,
  type CensusStoredTextOptions,
} from "./text-integrity/stored-text-census.js";
export {
  applyTestModeOverrides,
  isTestModeActive,
  resolveExecutionSettingsModel,
  resolveFastCheapSettingsModel,
  resolveFastCheapThinkingLevel,
  resolveExecutorFallbackModel,
  resolvePlanningFallbackModel,
  resolveValidatorFallbackModel,
  resolveSelectedWorkflowModelLane,
  resolveMergerFallbackModel,
  resolveMergerSettingsModel,
  resolveMergerPhaseThinkingLevel,
  resolvePlanningSettingsModel,
  resolveProjectDefaultModel,
  resolveTaskExecutionModel,
  resolveTaskMergerModel,
  resolveTaskPlanningModel,
  resolveTaskValidatorModel,
  resolveTitleSummarizerSettingsModel,
  resolveImportTranslateSettingsModel,
  resolveValidatorSettingsModel,
  TEST_MODE_RESOLVED,
  routeTaskExecutionModel,
  routeTaskPlanningModel,
  routeTaskValidatorModel,
} from "./ai/model-resolution.js";
export type { ResolvedModelSelection, RouterLaneOptions } from "./ai/model-resolution.js";
export {
  getPrimaryWorkflowRole,
  resolvePermanentAgentEffectiveModel,
  resolvePermanentAgentEffectiveThinkingLevel,
} from "./ai/agent-effective-model.js";
export type { PermanentAgentModelLike, PrimaryWorkflowRole } from "./ai/agent-effective-model.js";
/*
FNXC:OAuthAlarmEvidence 2026-11-12-22:47 (RUFU-498):
Mirrored from index.ts on purpose rather than excluded under the "gate never touches it"
clause: `merge-single-flight-invariant.test.ts` is an engine-core merge-gate file and imports
`../project-engine.js` directly, and project-engine.ts binds collectLaneReferencedProviderIds /
isProviderLaneReferenced at module scope for the OAuth expiry monitor's lane gate. An
unmirrored barrel binds those imports to `undefined` inside engine-core — the exact silent
failure `gate-barrel-run-audit-parity.test.ts` documents for RUFU-453. Cost is negligible:
this module's own imports (`./ai/anthropic-models.js`, `../provider-instance.js`) are already
in the gate barrel's graph.
*/
export {
  collectLaneReferencedProviderIds,
  expandProviderIdAliasClosure,
  isProviderLaneReferenced,
} from "./ai/lane-referenced-providers.js";
export type { LaneReferenceInput } from "./ai/lane-referenced-providers.js";
export {
  routeModel,
  routeModelAndEmit,
  isMechanicalRoutableContext,
} from "./ai/model-router.js";
export type {
  RouterLane,
  RouterReason,
  RouterPair,
  RouterTaskContext,
  RouteModelInput,
  RouterDecision,
  RouterEscalation,
  ModelGovernancePredicate,
} from "./ai/model-router.js";

// ── Memory Compaction ─────────────────────────────────────────────────

export {
  compactMemoryWithAi,
  COMPACT_MEMORY_SYSTEM_PROMPT,
  createAutoSummarizeAutomation,
  syncAutoSummarizeAutomation,
  AUTO_SUMMARIZE_SCHEDULE_NAME,
  DEFAULT_AUTO_SUMMARIZE_SCHEDULE,
  __resetCompactionState,
} from "./memory/memory-compaction.js";
// Note: AiServiceError is shared with ai-summarize.ts and re-exported from there

/*
FNXC:TaskQueueOrder 2026-09-17-12:07:
FN-509 replaced the whole priority export surface with the single queue-order contract. Nothing
here re-exports a level, a rank, or a fan-out weighting: an ordinary queue is arrival-ordered and
the only forward move is an explicit Boost.
*/
export {
  isTaskQueueBoost,
  normalizeTaskQueueBoost,
  resolveTaskColumnEntryAt,
  resolveEffectiveQueueBoost,
  compareQueueBoostSequence,
  compareTaskIdNumeric,
  compareTaskIdNumericDesc,
  compareTasksByAgeAndId,
  compareTasksByQueueOrder,
  sortTasksByQueueOrder,
  compareTasksByIntakeDisplayOrder,
  compareTasksByCompleteArrival,
  getCompleteArrivalTimestamp,
  sortTasksForDisplayColumn,
  resolveQueuePresence,
} from "./tasks/task-queue-order.js";
export type {
  TaskQueueBoost,
  TaskQueueSortable,
  ResolveEffectiveBoostOptions,
  DisplayColumnOrderOptions,
  QueuePresenceInput,
  QueuePresenceVerdict,
  QueueUnavailableReason,
} from "./tasks/task-queue-order.js";
/*
FNXC:BoardOrdering 2026-11-13-09:30:
RUFU-526's attention ladder is ONE classifier shared by the display comparator and the SQL tier
mirror. MIRRORED here because `tasks/task-queue-order.ts` above imports it directly: the gate's
`task-queue-acceptance.test.ts` reaches it transitively through that production module, and the
FN-7667 note at the top of this file warns that narrowing the barrel under a transitive consumer is
how 141/335 gate tests once failed. The module is pure over the loaded row, so it costs the gate
nothing.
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
the store mode, the HTTP route, and the planner, so no surface can fork the rule.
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

export { fileScopeLeaseBlocksCandidate, fileScopeLeaseScopeFingerprint, isAppendOnlyRegisterOnlyMatch, isAppendOnlyRegisterPath, isSharedBarrelExportPath, isSharedBarrelOnlyMatch, normalizeOverlapScopeForTask, taskHoldsUnmergedCheckout } from "./tasks/file-scope-lease.js";
/*
FNXC:MergeGateBarrel 2026-11-26-23:41 (RUFU-1038): this module was the gate barrel's one missing overlap
export, and engine production modules already value-import from it (`OVERLAP_DELIVERY_UNAVAILABLE_ERROR` in
`executor/overlap-resume-gate.ts` and `executor/graph-failure-pure.ts`), so under the `engine-core`
`resolve.alias` those imports had no binding to resolve to. Exporting the whole delivery-settling authority
(`overlapDeliverySnapshots` / `hasConcreteOverlapDelivery` / `overlapDeliveryIsSettled`) is what lets the
engine's resume seam DERIVE from core instead of re-reading `mergeDetails` itself, and it brings this barrel
back to the file's own maintenance rule (mirror `index.ts`) rather than widening it: the module imports only
`../types.js` (types) and `./tasks/file-scope-lease.js`, which this barrel already re-exports directly above,
so no new module enters the gate's import graph and FN-7667's wall-time concern is untouched.
*/
export { OVERLAP_DELIVERY_UNAVAILABLE_ERROR, hasConcreteOverlapDelivery, isRecoverableOverlapWaitFailure, overlapDeliveryIsSettled, overlapDeliverySnapshots, describeOverlapWaitUnmet, OVERLAP_TERMINAL_HOLDER_FACES, type OverlapWaitUnmetConjunct } from "./tasks/overlap-wait-release.js";
// FNXC:OverlapTerminalLane 2026-12-03-16:05 (RUFU-1232): one terminal-lane vocabulary for the release predicate and the execution gate; mirrored in BOTH core barrels because the engine-core gate project aliases @fusion/core to index.gate.ts.
export { TERMINAL_LANE_FALLBACK, isTerminalLaneColumn, resolveTerminalLaneColumns, type TerminalLaneContext } from "./tasks/overlap-terminal-lane.js";
export type { CheckoutEmptinessProofMap, CheckoutEmptinessVerdict, FileScopeLeaseClassification, FileScopeLeaseKind } from "./tasks/file-scope-lease.js";
/*
FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118): mirrored in BOTH core barrels (see index.ts) — the
engine-core gate project aliases @fusion/core to this barrel, so an omission here TypeErrors in the merge
gate. Append-only shared traffic: symbol lines only.
*/
export { evaluateSpeculativeLeaseRelease } from "./tasks/file-scope-lease.js";
export type { SpeculativeLeaseReleaseRefusalClause } from "./tasks/file-scope-lease.js";

// ── Mission Hierarchy Types ────────────────────────────────────────────

export {
  MISSION_STATUSES,
  MILESTONE_STATUSES,
  SLICE_STATUSES,
  FEATURE_STATUSES,
  INTERVIEW_STATES,
  AUTOPILOT_STATES,
  MISSION_EVENT_TYPES,
  SLICE_PLAN_STATES,
  FEATURE_LOOP_STATES,
  FEATURE_LOOP_REPAIR_TRANSITIONS,
  VALIDATOR_RUN_STATUSES,
  VALIDATION_DIAGNOSTICS_MAX_EVIDENCE_PER_ASSERTION,
  VALIDATION_DIAGNOSTICS_MAX_TEXT_BYTES,
  boundMissionEventReason,
  featureValidationRepairEligibility,
  normalizeMissionTransitionActorForEvent,
  selectNextSerialMissionSlice,
  normalizeValidationDiagnostics,
  renderValidationFailureDescription,
  renderValidationCause,
  MISSION_ASSERTION_STATUSES,
  MISSION_ASSERTION_TYPES,
  DEFAULT_MISSION_ASSERTION_TYPE,
  normalizeMissionAssertionType,
  MILESTONE_VALIDATION_STATES,
  MISSION_BLOCKER_DESCRIPTOR_SCHEMA_VERSION,
} from "./missions/mission-types.js";
export type {
  MissionStatus,
  MilestoneStatus,
  SliceStatus,
  FeatureStatus,
  InterviewState,
  AutopilotState,
  SlicePlanState,
  FeatureLoopState,
  MissionFeatureRepairGroundTruth,
  ValidatorRunStatus,
  ValidationAssertionVerdict,
  ValidationEvidenceReference,
  ValidationAssertionDiagnostic,
  ValidationDiagnostics,
  ValidationDiagnosticsInput,
  MissionEventType,
  MissionTransitionActorType,
  MissionTransitionActor,
  MissionUpdateOptions,
  MissionBlockerReason,
  MissionBlockerSource,
  MissionBlockerDescriptor,
  MissionBlockedDiagnostics,
  AutopilotStatus,
  Mission,
  MissionBranchStrategy,
  Milestone,
  Slice,
  MissionFeature,
  MissionEvent,
  MissionHealth,
  MissionCreateInput,
  MilestoneCreateInput,
  SliceCreateInput,
  FeatureCreateInput,
  MissionWithHierarchy,
  MilestoneWithSlices,
  SliceWithFeatures,
  MissionEventPayload,
  MissionDeletedPayload,
  MilestoneEventPayload,
  MilestoneDeletedPayload,
  SliceEventPayload,
  SliceDeletedPayload,
  SliceActivatedPayload,
  FeatureEventPayload,
  FeatureDeletedPayload,
  FeatureLinkedPayload,
  FixFeatureCreatedPayload,
  // Validator run types
  MissionValidatorRun,
  MissionAssertionFailureRecord,
  MissionFixFeatureLineage,
  MissionFeatureLoopSnapshot,
  // Contract assertion types
  MissionAssertionStatus,
  MissionAssertionType,
  MilestoneValidationState,
  MissionContractAssertion,
  FeatureAssertionLink,
  MilestoneValidationRollup,
  ContractAssertionCreateInput,
  ContractAssertionUpdateInput,
  AssertionCreatedPayload,
  AssertionUpdatedPayload,
  AssertionDeletedPayload,
  AssertionLinkedPayload,
  AssertionUnlinkedPayload,
  MilestoneValidationUpdatedPayload,
} from "./missions/mission-types.js";
export { normalizeMissionBlockerReason, createMissionBlockerDescriptor, isMissionBlockerDescriptor, sortMissionBlockerDescriptors, dedupeMissionBlockerDescriptors } from "./missions/mission-blockers.js";
export { MissionStore } from "./missions/mission-store.js";
export { MissionBlockedClearConflictError } from "./async-stores/async-mission-store.js";
export type { MissionStoreEvents, MissionSummary } from "./missions/mission-store.js";
export { ACTIVE_GOAL_LIMIT, ActiveGoalLimitExceededError } from "./goals/goal-types.js";
export type { Goal, GoalCreateInput, GoalListFilter, GoalStatus, GoalUpdateInput } from "./goals/goal-types.js";
export { GoalStore } from "./goals/goal-store.js";
export type { GoalStoreEvents } from "./goals/goal-store.js";
export type {
  GoalCitation,
  GoalCitationSurface,
  GoalCitationInput,
  GoalCitationFilter,
  GoalCitationMatch,
} from "./types.js";
export {
  extractGoalCitations,
  buildSnippet,
  collectCitedGoalIdsFromAudit,
  GOAL_ID_PATTERN,
  GOAL_CITATION_SNIPPET_MAX,
} from "./goals/goal-citation-extractor.js";

// ── Central Infrastructure (Multi-Project Support) ───────────────────────────

export { CentralCore } from "./central/central-core.js";
export type { CentralCoreEvents } from "./central/central-core.js";
export { CentralDatabase, createCentralDatabase, getDefaultCentralDbPath } from "./central/central-db.js";
export { NodeConnection } from "./mesh/node-connection.js";
export { NodeDiscovery } from "./mesh/node-discovery.js";
export { getAvailableMemoryBytes, getAvailableMemoryInfo, type AvailableMemoryReading } from "./process/available-memory.js";
// FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460): gate barrel parity with index.ts.
export {
  DASHBOARD_CHILD_EXIT_MUTATION_TYPE,
  DASHBOARD_CHILD_EXIT_RECORD_SCHEMA,
  DASHBOARD_CHILD_EXITS_DIR_NAME,
  buildDashboardChildExitRecord,
  childSelfSamplePath,
  dashboardChildExitsDir,
  drainPendingDashboardChildExits,
  listPendingChildExitRecordPaths,
  normalizeDashboardChildExitRecord,
  pendingChildExitRecordsDir,
  readChildSelfSampleFile,
  readPendingChildExitRecordFile,
  removePendingChildExitRecordFile,
  resolveChildHeapSample,
  writeChildSelfSample,
  writePendingChildExitRecord,
  type DashboardChildExitCause,
  type DashboardChildExitDrainDeps,
  type DashboardChildExitDrainResult,
  type DashboardChildExitMailbox,
  type DashboardChildExitRecord,
  type DashboardChildExitRecordAssembly,
  type DashboardChildHeapSample,
  type DashboardChildSampleRejection,
  type DashboardChildSelfSample,
} from "./process/dashboard-child-exit-record.js";
export {
  readHostMemoryProbe,
  parseOomKillCount,
  parseSwapFreeBytes,
  type HostMemoryProbeReading,
  type HostMemoryProbeDeps,
} from "./process/host-memory-probe.js";
export { collectSystemMetrics } from "./mesh/system-metrics.js";
export { getAppVersion, parseSemver } from "./i18n/app-version.js";
export { DockerClientService } from "./docker/docker-client.js";
export { MeshConfigGenerator } from "./mesh/mesh-config-generator.js";
export { DockerProvisioningService } from "./docker/docker-provisioning.js";
export type {
  ConnectionErrorType,
  ConnectionOptions,
  ConnectionResult,
  TestAndRegisterOptions,
  TestAndRegisterResult,
} from "./mesh/node-connection.js";
export type {
  CentralActivityLogEntry,
  GlobalConcurrencyState,
  IsolationMode,
  MeshDiscovery,
  MeshClusterSnapshot,
  MeshDegradedReadState,
  MeshSnapshotQuery,
  MeshSnapshotRecord,
  MeshSnapshotRecordInput,
  MeshWriteApplyResult,
  MeshWriteFailureResult,
  MeshWriteQueueEntry,
  MeshWriteQueueFilter,
  MeshWriteQueueInput,
  MeshWriteQueueStatus,
  MeshWriteReplaySummary,
  MigrationOptions,
  NodeConfig,
  NodeMeshState,
  NodeStatus,
  NodeVersionInfo,
  NodeVersionInfoInput,
  DockerNodeStatus,
  DockerNodeConfig,
  DockerNodeVolumeMount,
  DockerNodeContainerResourceConfig,
  DockerNodeHostConfig,
  DockerNodePersistenceConfig,
  DockerHostConfig,
  DockerResourceSizing,
  DockerVolumeMount,
  DockerExtraCli,
  DockerContextInfo,
  DockerConnectivityResult,
  DockerContainerInspectResult,
  DockerNodeImageConfig,
  DockerNodeResourceConfig,
  DockerProvisionInput,
  DockerProvisionResult,
  ManagedDockerNode,
  ManagedDockerNodeInput,
  ManagedDockerNodeUpdate,
  MeshConfigGeneratorInput,
  FullProvisioningInput,
  MeshConnectionConfig,
  MeshConfigResult,
  NodeDiscoveryEvent,
  DiscoveryConfig,
  DiscoveredNode,
  PeerInfo,
  PeerNode,
  PeerSyncRequest,
  PeerSyncResponse,
  PluginSyncResult,
  PluginSyncEntry,
  PluginSyncAction,
  ProjectHealth,
  ProjectNodePathMapping,
  ProviderAuthEntry,
  /** @deprecated Use RegisteredProject instead */
  ProjectInfo,
  SettingsSyncPayload,
  SettingsSyncState,
  SettingsSyncResult,
  SharedMeshStatePayload,
  SnapshotBase,
  SystemMetrics,
  ProjectStatus,
  RegisteredProject,
  SetupCompletionResult,
  SetupState,
  VersionCompatibilityResult,
  VersionCompatibilityStatus,
} from "./types.js";

// ── Migration and First-Run Experience ────────────────────────────────

export {
  FirstRunDetector,
  MigrationCoordinator,
  BackwardCompat,
  ProjectRequiredError,
} from "./central/migration.js";
export type {
  FirstRunState,
  DetectedProject,
  MigrationResult,
  ProjectSetupInput,
  ResolvedContext,
} from "./central/migration.js";

// ── Memory Insights ──────────────────────────────────────────────────────

export {
  MEMORY_WORKING_PATH,
  MEMORY_INSIGHTS_PATH,
  MEMORY_AUDIT_PATH,
  DEFAULT_INSIGHT_SCHEDULE,
  DEFAULT_MIN_INTERVAL_MS,
  MIN_INSIGHT_GROWTH_CHARS,
  INSIGHT_EXTRACTION_SCHEDULE_NAME,
  readWorkingMemory,
  readInsightsMemory,
  writeInsightsMemory,
  readMemoryAudit,
  writeMemoryAudit,
  buildInsightExtractionPrompt,
  parseInsightExtractionResponse,
  mergeInsights,
  shouldTriggerExtraction,
  getDefaultInsightsTemplate,
  createInsightExtractionAutomation,
  syncInsightExtractionAutomation,
  processInsightExtractionRun,
  processAndAuditInsightExtraction,
  generateMemoryAudit,
  renderMemoryAuditMarkdown,
} from "./memory/memory-insights.js";
export type {
  MemoryInsightCategory,
  MemoryInsight,
  InsightExtractionResult,
  MemoryAuditCheck,
  MemoryAuditReport,
  ProcessRunInput,
} from "./memory/memory-insights.js";

export {
  buildMemoryPreSteeringNudge,
  MEMORY_PRE_STEERING_MARKER,
  MAX_PRE_STEERING_FULL_BYTES,
  MAX_PRE_STEERING_INDEX_BYTES,
} from "./memory/memory-pre-steering.js";

export {
  getDefaultMemoryScaffold,
  ensureMemoryFile,
  ensureMemoryFileWithBackend,
  buildTriageMemoryInstructions,
  buildExecutionMemoryInstructions,
  buildReviewerMemoryInstructions,
  readProjectMemory,
  readProjectMemoryWithBackend,
  searchProjectMemory,
  getProjectMemory,
  buildProactiveMemoryCueBlock,
  resolveMemorySearchTopic,
  resolveMemoryInstructionContext,
  type MemoryInstructionContext,
} from "./memory/project-memory.js";

// ── Memory Backend ───────────────────────────────────────

export {
  FileMemoryBackend,
  ReadOnlyMemoryBackend,
  QmdMemoryBackend,
  MEMORY_WORKSPACE_PATH,
  MEMORY_LONG_TERM_FILENAME,
  MEMORY_DREAMS_FILENAME,
  QMD_INSTALL_COMMAND,
  QMD_REFRESH_INTERVAL_MS,
  memoryWorkspacePath,
  memoryLongTermPath,
  memoryDreamsPath,
  qmdMemoryCollectionName,
  buildQmdSearchArgs,
  buildQmdCollectionAddArgs,
  buildQmdRefreshCommands,
  refreshQmdProjectMemoryIndex,
  scheduleQmdProjectMemoryRefresh,
  shouldSkipBackgroundQmdRefresh,
  installQmd,
  ensureQmdInstalled,
  ensureQmdInstalledAndRefresh,
  scheduleQmdInstallAndRefresh,
  dailyMemoryPath,
  getDefaultLongTermMemoryScaffold,
  getDefaultDailyMemoryScaffold,
  getDefaultDreamsScaffold,
  ensureOpenClawMemoryFiles,
  listProjectMemoryFiles,
  readProjectMemoryFile,
  readProjectMemoryFileContent,
  writeProjectMemoryFile,
  listAgentMemoryFiles,
  readAgentMemoryFile,
  writeAgentMemoryFile,
  // FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346): mirror of index.ts - the published
  // line-window rule and its clamp announcement. The engine-core merge-gate project aliases @fusion/core
  // to the bundle built from THIS barrel, so a name added only to index.ts binds undefined there.
  DEFAULT_MEMORY_GET_LINES,
  MAX_MEMORY_GET_LINES,
  resolveMemoryWindow,
  formatMemoryWindowNotice,
  // FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): mirror of index.ts - the shared
  // bounded-excerpt helper. The engine-core merge-gate project aliases @fusion/core to the bundle
  // built from THIS barrel, so a name added only to index.ts binds undefined there.
  clampMemoryExcerpt,
  buildMemoryOmissionMarker,
  type BoundedMemoryExcerpt,
} from "./memory/memory-backend.js";

export {
  registerMemoryBackend,
  getMemoryBackend,
  listMemoryBackendTypes,
  resolveMemoryBackend,
  getMemoryBackendCapabilities,
  readMemory,
  writeMemory,
  memoryExists,
  captureMemory,
  MEMORY_BACKEND_SETTINGS_KEYS,
  DEFAULT_MEMORY_BACKEND,
  isQmdAvailable,
  hasProjectMemoryContent,
  // FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349): the ONE resolution of the stashVectorSearch
  // flag, so the memory test route and resolveMemoryBackend cannot drift about what "enabled" means.
  isStashVectorSearchEnabled,
} from "./memory/memory-backend.js";

/*
FNXC:MemoryQueryTerms 2026-11-19-04:55 (RUFU-1012): mirrored into the gate barrel, which is what the
engine-core merge-gate project aliases `@fusion/core` to. agent-tools.ts imports these at module
scope, so a symbol missing here binds to `undefined` inside the gate bundle — the exact silent
failure gate-barrel-run-audit-parity.test.ts documents for the run-audit family.
*/
export {
  MEMORY_QUERY_MIN_TERM_LENGTH,
  MEMORY_QUERY_TOKEN_BOUNDARY,
  MEMORY_SNIPPET_STRIDE_LINES,
  MEMORY_SNIPPET_WINDOW_LINES,
  countMemoryTermMatches,
  deriveMemoryQueryTerms,
  dropLineOverlappingMemoryHits,
} from "./memory/memory-query-terms.js";
export type { MemoryHitLineRange } from "./memory/memory-query-terms.js";

export {
  MemoryBackendError,
  type MemoryBackendErrorCode,
} from "./memory/memory-backend-error.js";

// FNXC:StashBackend 2026-08-13-16:35: (RUFU-068) expose the Stash backend.
export {
  StashMemoryBackend,
  DEFAULT_STASH_URL,
  // FNXC:RUFU121CoreExports 2026-08-18-19:53: RUFU-121 recall + delete-sync helpers.
  normalizeStashSearchQuery,
  queryStashEvents,
  deleteStashChatSession,
  // FNXC:RUFU125CoreExports 2026-08-19-06:07: RUFU-125 bulk archival delete-sync helpers.
  DEFAULT_STASH_BULK_MAX_PAGES,
  deleteStashChatSessions,
  bulkDeleteStashChatSessions,
  // FNXC:StashReadAuth 2026-11-12-19:41 (RUFU-994): the read-outcome reader plus the ONE baseUrl
  // derivation it is keyed by, so the memory routes can name a refusal without a container log.
  getStashReadOutcome,
  stashBaseUrlFromSettings,
  // FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008): the identity a project claims and the record of
  // what scoping cost it, so a memory surface can say "rows arrived and were dropped" instead of
  // looking identical to "nothing stored". One derivation is exported precisely so no consumer
  // recomputes an identity that the filter would then disagree with.
  getStashReadScope,
  stashProjectIdentityFor,
  reportStashReadScope,
  STASH_READ_SCOPE_MUTATION_TYPE,
  // FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349): the semantic lane's own verdict record —
  // closed reason set, bounded reader, so the memory test response can say whether semantic ran and
  // what it matched without anyone re-deriving the gate's decision a second time. Both barrels must
  // carry it: a value missing from the reduced gate barrel binds to undefined and comparisons pass.
  getStashVectorLaneState,
  STASH_VECTOR_LANE_REASONS,
} from "./memory/memory-backend-stash.js";
export type {
  StashEvent,
  StashHttpMethod,
  StashHttpClient,
  StashEventQueryFilters,
  StashChatSessionDeleteResult,
  // FNXC:RUFU125CoreExports 2026-08-19-06:07: RUFU-125 bulk delete-sync types.
  StashBulkChatSessionDeleteResult,
  StashBulkChatSessionSyncSummary,
  StashBulkDeleteStore,
  // FNXC:StashReadAuth 2026-11-12-19:41 (RUFU-994): closed read-outcome vocabulary.
  StashReadOutcome,
  StashReadOutcomeCode,
  StashReadEndpoint,
  // FNXC:StashReadScope 2026-11-19-13:41 (RUFU-1008): read-side identity and its closed drop class.
  StashProjectIdentity,
  StashReadScope,
  StashReadScopeOutcomeCode,
  // FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349): the semantic-lane record and its closed reason.
  StashVectorLaneState,
  StashVectorLaneReason,
} from "./memory/memory-backend-stash.js";

// FNXC:RUFU121StashSettingsInCore 2026-08-18-19:53: (RUFU-121) Stash settings/secret
// resolution moved from @fusion/engine into core (dashboard delete-sync consumer).
export {
  STASH_SECRET_KEY,
  STASH_SECRET_SCOPE,
  resolveStashMemorySettings,
} from "./memory/stash-settings.js";
export type {
  MemoryBackendSettings,
  StashSecretsReader,
} from "./memory/stash-settings.js";

export type {
  MemoryBackendCapabilities,
  MemoryFileInfo,
  MemoryGetOptions,
  MemoryGetResult,
  // FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346): mirror of index.ts's type list.
  MemoryWindowResolution,
  MemorySearchOptions,
  MemorySearchResult,
  // FNXC:MemoryTestInstrument 2026-12-14-22:45 (RUFU-1349): the two-lane search's pre-merge sizes, the
  // payload of the onSearchLaneCounts out-param. Both barrels carry it: a type missing from the reduced
  // gate barrel would bind to undefined at a consumer.
  MemorySearchLaneCounts,
  MemoryCaptureEvent,
  MemoryCaptureResult,
  MemoryCaptureEventType,
  // FNXC:RUFU121CoreExports 2026-08-18-19:53: RUFU-121 write() identity meta.
  MemoryWriteIdentity,
} from "./memory/memory-backend.js";

export {
  agentDailyMemoryPath,
  agentMemoryDreamsPath,
  agentMemoryLongTermPath,
  agentMemoryWorkspacePath,
  buildDreamProcessingPrompt,
  createMemoryDreamsAutomation,
  DEFAULT_MEMORY_DREAMS_SCHEDULE,
  ensureAgentMemoryFiles,
  extractDreamProcessorResult,
  MEMORY_DREAMS_SCHEDULE_NAME,
  processAgentMemoryDreams,
  processMemoryDreams,
  syncMemoryDreamsAutomation,
} from "./memory/memory-dreams.js";
export type { AgentDreamProcessorResult, DreamProcessorResult, DreamPromptExecutor } from "./memory/memory-dreams.js";

// ── Project Insights ──────────────────────────────────────────────────────

export { InsightLifecycleError, InsightStore, computeInsightFingerprint } from "./insights/insight-store.js";
export {
  classifyInsightRunError,
  executeInsightRunLifecycle,
  retryInsightRunLifecycle,
} from "./insights/insight-run-executor.js";
export type {
  InsightCategory,
  InsightStatus,
  InsightProvenance,
  Insight,
  InsightCreateInput,
  InsightUpdateInput,
  InsightUpsertInput,
  InsightListOptions,
  InsightRun,
  InsightRunStatus,
  InsightRunTrigger,
  InsightRunFailureClass,
  InsightRunLifecycle,
  InsightRunEventType,
  InsightRunEvent,
  InsightRunInputMetadata,
  InsightRunOutputMetadata,
  InsightRunCreateInput,
  InsightRunUpdateInput,
  InsightRunListOptions,
  InsightStoreEvents,
} from "./insights/insight-types.js";
export type {
  InsightRunAttemptContext,
  InsightRunAttemptResult,
  InsightRunExecutorErrorClassification,
  InsightRunExecutorOptions,
} from "./insights/insight-run-executor.js";

// ── Research System ───────────────────────────────────────────────────────

export { ResearchLifecycleError, ResearchStore } from "./research/research-store.js";
export {
  RESEARCH_RUN_STATUSES,
  RESEARCH_SOURCE_STATUSES,
  RESEARCH_EXPORT_FORMATS,
  RESEARCH_SOURCE_TYPES,
  RESEARCH_EVENT_TYPES,
  RESEARCH_ORCHESTRATION_PHASES,
  RESEARCH_ORCHESTRATION_STEP_STATUSES,
  RESEARCH_RUN_FAILURE_CLASSES,
  resolveResearchFindingId,
} from "./research/research-types.js";
export type {
  ResearchRunStatus,
  ResearchSourceStatus,
  ResearchExportFormat,
  ResearchSourceType,
  ResearchEventType,
  ResearchSource,
  ResearchEvent,
  ResearchFinding,
  ResearchResult,
  ResearchTokenUsage,
  ResearchRun,
  ResearchRunLifecycle,
  ResearchRunFailureClass,
  ResearchRunEvent,
  ResearchExport,
  ResearchRunCreateInput,
  ResearchRunUpdateInput,
  ResearchRunListOptions,
  ResearchStoreEvents,
  ResearchOrchestrationPhase,
  ResearchOrchestrationStepStatus,
  ResearchOrchestrationStepType,
  ResearchOrchestrationStep,
  ResearchOrchestrationEventType,
  ResearchOrchestrationEvent,
  ResearchProviderConfig,
  ResearchOrchestrationProvider,
  ResearchModelSettings,
  ResearchOrchestrationConfig,
  ResearchSynthesisRequest,
  ResearchSynthesisResult,
  ResearchCancellationState,
} from "./research/research-types.js";

export { isExperimentalFeatureEnabled, GRAPH_NATIVE_POST_MERGE_FLAG, CHAT_FOCUS_FLAG } from "./config/experimental-features.js";
export {
  POST_MERGE_VERIFICATION_GROUP_ID,
  postMergeOptionalGroupNode,
  postMergeVerificationOptionalGroupNode,
} from "./workflows/builtin-post-merge-group.js";
export type { PostMergeOptionalGroupSpec } from "./workflows/builtin-post-merge-group.js";
/*
FNXC:PostMergeEvidenceContract 2026-10-01-06:51 (RUFU-457):
Mirror of the full barrel's post-merge evidence surface (see index.ts). This belongs here rather than being
excluded the way the ten never-touched modules are, because the engine gate lane DOES reach this graph: the
gate lane aliases `@fusion/core` to this file, and `merge/auto-merge-finalization.ts` →
`merge/post-merge-evidence-contract.ts` and `executor/run-graph-custom-node.ts` both import these symbols
across the package boundary. Under the alias a missing named export is a link-time hole in every gate fork
that loads those modules.
*/
export {
  buildPostMergeVerificationPrompt,
  postMergeEvidenceKindOf,
  authoredPostMergeEvidenceKindOf,
  resolvePostMergeEvidenceKind,
  postMergeEvidenceDemandsCi,
  POST_MERGE_EVIDENCE_KINDS,
  describePostMergeEvidenceKinds,
  POST_MERGE_VERIFICATION_PROMPT,
  POST_MERGE_PUBLISH_TARGETS_RULES,
} from "./workflows/builtin-post-merge-group.js";
export type { PostMergeEvidenceKind } from "./workflows/builtin-post-merge-group.js";
/*
FNXC:PostMergeCiRepository 2026-10-11-00:37 (RUFU-375):
Gate-lane mirror of the CI-evidence repository rule, for the same reason the block above mirrors the evidence
kinds: the engine gate lane aliases `@fusion/core` to this file, and `executor/run-graph-custom-node.ts`
imports these symbols across the package boundary — a missing named export here is a link-time hole in every
gate fork that loads that module.
*/
export {
  POST_MERGE_CI_REPOSITORY_SETTING_KEY,
  POST_MERGE_CI_REPOSITORY_PLACEHOLDER,
  POST_MERGE_CI_REPOSITORY_NOT_RUN_REASON,
  POST_MERGE_CI_REPOSITORY_REFUSAL_PREFIX,
  resolvePostMergeCiRepository,
  resolvePostMergePublishTargetFacts,
  buildCiRepositoryNotRunOutput,
  substituteCiRepositoryVariable,
} from "./workflows/post-merge-ci-repository.js";
export type { PostMergeCiRepositoryResolution, PostMergeCiRepositorySettings, PostMergePublishTargetFacts } from "./workflows/post-merge-ci-repository.js";
export type { WorkflowNodeCiRepositoryConfig } from "./workflows/workflow-ir-types.js";
export {
  derivePostMergeEvidenceContract,
  parseDeclaredPostMergeEvidence,
  isPostMergeEvidenceUnreportable,
  normalizePostMergeReporterBaseUrl,
} from "./merge/post-merge-evidence-contract.js";
export type { PostMergeReporterEndpoint } from "./merge/post-merge-evidence-contract.js";
export type {
  PostMergeEvidenceProvider,
  PostMergeEvidenceSource,
  PostMergeEvidenceReason,
  PostMergeEvidenceContract,
  PostMergeRepoFacts,
  DeclaredPostMergeEvidence,
} from "./merge/post-merge-evidence-contract.js";
export { isResearchExperimentalEnabled, resolveResearchSettings } from "./research/research-settings.js";
export type { ResolvedResearchSettings } from "./research/research-settings.js";
export { isEvalsExperimentalEnabled, resolveEvalSettings } from "./eval/eval-settings.js";
export { isSandboxExperimentalEnabled } from "./sandbox/sandbox-settings.js";

export { TodoStore } from "./stores/todo-store.js";
export type { TodoStoreEvents } from "./stores/todo-store.js";
export { EvalLifecycleError, EvalStore } from "./eval/eval-store.js";
export { collectDeterministicSignals } from "./eval/eval-signal-collector.js";
export type { EvalRunContext } from "./eval/eval-signal-collector.js";
export type {
  EvalRun,
  EvalRunStatus,
  EvalRunTrigger,
  EvalRunWindow,
  EvalRunCounts,
  EvalRunEvent,
  EvalRunCreateInput,
  EvalRunUpdateInput,
  EvalRunListOptions,
  EvalTaskSnapshot,
  EvalTaskResult,
  EvalTaskResultCreateInput,
  EvalTaskResultUpdateInput,
  EvalTaskResultListOptions,
  EvalScoreBand,
  EvalScoreCategory,
  EvalCategoryScore,
  EvalEvidenceReference,
  TaskEvaluationEvidenceSource,
  TaskEvidenceEntryBase,
  TaskMetadataEvidence,
  CommitEvidence,
  WorkflowEvidence,
  ReviewEvidence,
  DocumentEvidence,
  TaskActivityEvidence,
  AgentLogEvidence,
  RunAuditEvidence,
  TaskEvaluationEvidenceBundle,
  EvalSignal,
  EvalFollowUpPolicyMode,
  EvalFollowUpSuggestionState,
  EvalFollowUpSuppressionReason,
  EvalFollowUpEvidenceReference,
  EvalFollowUpCreationRecommendation,
  EvalFollowUpSuggestion,
  EvalProvenance,
  EvalStoreEvents,
  DeterministicSignals,
  EvaluationEvidenceRef,
  FollowUpDraft,
  TaskEvaluation,
} from "./eval/eval-types.js";
export {
  EVAL_RUN_STATUSES,
  EVAL_RUN_TRIGGERS,
  EVAL_SCORE_CATEGORIES,
  EVAL_SCORE_BANDS,
  EVAL_SCORE_SCALE_MIN,
  EVAL_SCORE_SCALE_MAX,
  EVAL_FOLLOW_UP_POLICY_MODES,
  EVAL_FOLLOW_UP_SUGGESTION_STATES,
  EVAL_FOLLOW_UP_SUPPRESSION_REASONS,
  TASK_EVALUATION_EVIDENCE_SOURCE_ORDER,
  EVIDENCE_LIMITS,
  MAX_EVIDENCE_EXCERPT_LENGTH,
  EVIDENCE_EXCERPT_TRUNCATION_MARKER,
  normalizeEvalFollowUpText,
  buildEvalFollowUpSuggestionId,
} from "./eval/eval-types.js";
export {
  EVAL_CATEGORY_WEIGHTS,
  assertValidScore,
  clampScore,
  computeCategoryFinalScore,
  computeOverallScore,
  normalizeCategoryScore,
  resolveScoreBand,
} from "./eval/eval-scoring.js";
export {
  TASK_EVALUATION_SCHEDULE_NAME,
  DEFAULT_TASK_EVALUATION_SCHEDULE,
  TASK_EVALUATION_SCHEDULE_COMMAND,
  resolveTaskEvaluationSettings,
  createScheduledEvalBatchAutomation,
  syncScheduledEvalBatchAutomation,
  runScheduledEvalBatch,
} from "./eval/eval-automation.js";
export type {
  ResolvedTaskEvaluationSettings,
  EvalBatchWindow,
  CompletedTaskEvaluationContext,
  CompletedTaskEvaluator,
  EvalBatchTaskStore,
  RunScheduledEvalBatchParams,
  ScheduledEvalBatchResult,
} from "./eval/eval-automation.js";

// ── Agent Companies Types ──────────────────────────────────

export type {
  AgentCompaniesPackage,
  AgentCompaniesKind,
  AgentCompaniesSchema,
  AgentCompaniesFrontmatter,
  AgentCompaniesImportResult,
  CompanyManifest,
  TeamManifest,
  AgentManifest,
  ProjectManifest,
  TaskManifest,
  SkillManifest,
  SourceReference,
} from "./agents/agent-companies-types.js";

// ── Agent Companies Parser ────────────────────────────────

export {
  parseYamlFrontmatter,
  parseCompanyManifest,
  parseTeamManifest,
  parseAgentManifest,
  parseSingleAgentManifest,
  parseProjectManifest,
  parseTaskManifest,
  parseSkillManifest,
  parseCompanyDirectory,
  parseCompanyArchive,
  mapRoleToCapability,
  agentManifestToAgentCreateInput,
  prepareAgentCompaniesImport,
  convertAgentCompanies,
  AgentCompaniesParseError,
} from "./agents/agent-companies-parser.js";
export type {
  PreparedAgentCompaniesImportItem,
  PreparedAgentCompaniesImportResult,
} from "./agents/agent-companies-parser.js";

// ── Agent Companies Exporter ──────────────────────────────

export {
  slugify,
  agentToCompaniesManifest,
  generateCompanyMd,
  generateAgentMd,
  exportAgentsToDirectory,
} from "./agents/agent-companies-exporter.js";
export type {
  ExportOptions,
  ExportResult,
} from "./agents/agent-companies-exporter.js";

// ── Chat System ───────────────────────────────────────────

export type {
  ChatSessionStatus,
  ChatTag,
  ChatTagCreateInput,
  ChatTagUpdateInput,
  ChatMessageRole,
  ChatInFlightToolCall,
  ChatInFlightGenerationState,
  ChatSession,
  ChatSessionSummary,
  EnrichedChatSession,
  ChatMention,
  ChatAttachment,
  ChatMessage,
  ChatMessageCreateInput,
  ChatSessionCreateInput,
  ChatSessionUpdateInput,
  ChatMessagesFilter,
  ChatRoomStatus,
  RoomMemberRole,
  ChatRoom,
  ChatRoomMember,
  ChatRoomMessage,
  ChatRoomMessageWithMentions,
  ChatRoomCreateInput,
  ChatRoomUpdateInput,
  ChatRoomMessageCreateInput,
  ChatRoomMessagesFilter,
  ChatTokenUsageSourceKind,
  ChatTokenUsageRecord,
  ChatTokenUsageCreateInput,
} from "./chat/chat-types.js";
export { ChatStore } from "./chat/chat-store.js";
export type { ChatStoreEvents } from "./chat/chat-store.js";
/*
FNXC:ChatStaleSweepShared 2026-12-10-21:45 (RUFU-510):
Mirrored from `index.ts` per this file's maintenance rule: the engine's sweep delegates to the
shared core body, so the gate's transitive closure reaches this module and narrowing it out
would fail the bundle at import time.
*/
export {
  sweepStaleInFlightChatGenerations,
} from "./chat/reconcile-stale-in-flight-generations.js";
export type {
  StaleInFlightChatStoreLike,
  SweepStaleInFlightChatGenerationsDeps,
  SweepStaleInFlightChatGenerationsLog,
  SweepStaleInFlightChatGenerationsResult,
} from "./chat/reconcile-stale-in-flight-generations.js";
/*
FNXC:ChatSidebarLiveness 2026-09-24-05:55 (RUFU-220):
Mirrored from `index.ts` per this file's maintenance rule. This is NOT barrel growth the gate never
touches: `SelfHealingManager.reconcileStaleInFlightChatGenerations` now resolves a claim's
staleness reference through `chatInFlightReferenceMs`, so the gate's own transitive closure
reaches this module and narrowing it out would fail the bundle at import time.
*/
export {
  CHAT_IN_FLIGHT_GENERATION_STALE_MS,
  chatInFlightReferenceMs,
  classifyChatInFlightLiveness,
} from "./chat/chat-liveness.js";
export type { ChatInFlightLiveness, ChatLivenessInput, ChatLivenessResult } from "./chat/chat-liveness.js";
export {
  CLI_AGENT_STATES,
  CLI_TERMINATION_REASONS,
  CLI_SESSION_PURPOSES,
  isCliAgentState,
  isCliTerminationReason,
  isCliSessionPurpose,
} from "./cli/cli-session-types.js";
export type {
  CliAgentState,
  CliTerminationReason,
  CliSessionPurpose,
  CliAutonomyPosture,
  CliSession,
  CliSessionCreateInput,
  CliSessionUpdateInput,
} from "./cli/cli-session-types.js";
export { CliSessionStore } from "./cli/cli-session-store.js";
export type { CliSessionStoreEvents } from "./cli/cli-session-store.js";
export {
  choosePreferredStoredCredential,
  mergeStoredCredentialPreservingMetadata,
  extractClaudeCliStoredCredential,
  extractCodexCliStoredCredential,
  getClaudeCodeCredentialPaths,
  getCodexCliAuthPath,
  readStoredCredentialsFromAuthFile,
  shouldHydrateStoredCredential,
} from "./secrets/oauth-credential-interop.js";
export type { StoredAuthCredential } from "./secrets/oauth-credential-interop.js";

// ── Error helpers ─────────────────────────────────────────
export { getErrorMessage, describeErrorChain, summarizeErrorForOperator } from "./process/error-message.js";

// ── Secrets crypto ───────────────────────────────────────
export {
  createSecretCipher,
  SecretCryptoError,
  redactForLog,
} from "./secrets/secrets-crypto.js";
export type {
  MasterKeyProvider,
  EncryptedSecret,
} from "./secrets/secrets-crypto.js";
export {
  isSecretScope,
  SecretsStore,
  SecretsStoreError,
} from "./secrets/secrets-store.js";
export type {
  SecretScope,
  SecretRecord,
} from "./secrets/secrets-store.js";
export {
  wrapSecretsBundle,
  unwrapSecretsBundle,
  SecretsSyncError,
} from "./secrets/secrets-sync.js";
export type {
  WrappedSecretsBundle,
  SecretsSyncRecord,
} from "./secrets/secrets-sync.js";
export {
  RESERVED_SYNC_PASSPHRASE_KEY,
  getSyncPassphrase,
  setSyncPassphrase,
  clearSyncPassphrase,
  hasSyncPassphraseConfigured,
} from "./secrets/secrets-sync-passphrase.js";
export {
  suggestTaskPrefix,
  normalizeTaskPrefix,
  buildTaskIdPrefixCorpus,
  evaluateTaskPrefixCorpusCoherence,
  formatTaskIdPrefixCorpus,
  EMPTY_TASK_ID_PREFIX_CORPUS,
  type TaskIdPrefixCorpus,
  type TaskPrefixCorpusVerdict,
} from "./tasks/task-prefix.js";
export { TASK_ID_TOKEN_SOURCE, TASK_ID_TOKEN_PROSE_SOURCE, createTaskIdProseRegExp, isTaskIdToken, taskIdPrefixOf } from "./tasks/task-id-token.js";
/*
FNXC:WorkspaceWorktree 2026-08-20-02:45:
The engine-core gate barrel must expose the shared workspace worktree layout helpers because engine path resolution imports them at runtime.
*/
export {
  WORKSPACE_GROUP_MARKER_FILENAME,
  sanitizePathSegment,
  assertWorkspaceRepoRelPath,
  workspaceWorktreeGroupSegment,
  workspaceRepoSegment,
  LEGACY_WORKTREES_DIRNAME,
  resolveWorktreesDirLayout,
  resolveLegacyWorktreesDirLayout,
  resolveWorktreesDirCandidates,
  isStrictDescendantPath,
  resolveWorkspaceTaskWorktreeDir,
  resolveWorkspaceRepoWorktreePath,
  isLegacyWorkspaceWorktreeLayout,
  /*
  FNXC:WorkspaceTeardownPath 2026-11-27-19:02 (RUFU-537):
  Mirror of the `index.ts` entry: the gate build resolves core through this barrel, so the teardown-path
  classifier the engine's reclaim sweep consumes has to be named here too.
  */
  classifyWorkspaceWorktreeTeardownPath,
  /*
  FNXC:WorkspacePathMigration 2026-12-12-22:44 (RUFU-569):
  Mirror of the `index.ts` entry for the member-path decision the acquire trigger, refusal gate, evidence
  capture, and acquisition repair consume. An `index.ts`-only export would bind `undefined` in the
  engine-core gate lane and fail `pnpm test:gate` alone.
  */
  classifyWorkspaceMemberWorktreePath,
  /*
  FNXC:WorktreePathRebase 2026-12-16-06:27 (RUFU-538):
  Mirror of the `index.ts` entry for the superseded-registration predicate the acquire collision ladder
  consumes. A gate-barrel-only omission binds `undefined` in the engine-core gate lane.
  */
  classifySupersededWorktreeRegistration,
} from "./tasks/worktree-layout.js";
export type { WorkspaceWorktreeContext, WorkspaceWorktreeTeardownPathState, WorkspaceWorktreeTeardownPathFacts, WorkspaceWorktreeTeardownPathVerdict, WorkspaceMemberWorktreePathInput, WorkspaceMemberWorktreePathDecision, SupersededWorktreeRegistrationState, SupersededWorktreeRegistrationFacts } from "./tasks/worktree-layout.js";
export { buildTaskResetWorktreePlan, SINGULAR_RESET_WORKTREE_REPO_REL } from "./tasks/task-reset-targets.js";
export type { BuildTaskResetWorktreePlanOptions, TaskResetWorktreePlan, TaskResetWorktreeTarget } from "./tasks/task-reset-targets.js";
/*
FNXC:WorkflowStepResults 2026-07-19-01:00:
Keep this gate-safe barrel's workflow-step-results re-exports in SYNC with the main barrel (index.ts). The `engine-core` vitest project builds its @fusion/core from THIS file (scripts/build-engine-core-gate-bundle.mjs), so any lease/step-result export present in index.ts but missing here resolves to `undefined` ONLY under engine-core — which is exactly how U3's `classifyReviewLease` went missing and threw "classifyReviewLease is not a function" on every defaultOn Plan Review run in that project (caught by task-pipeline-smoke). When adding an export to the index.ts workflow-step-results block, add it here too.
*/
export {
  WORKFLOW_STEP_NOT_RUN_REASONS,
  isWorkflowStepNotRun,
  isRequiredGateOwedVerdictReason,
  REQUIRED_GATE_OWED_VERDICT_NOT_RUN_REASON,
  REVIEW_INPUT_PROOF_REASONS,
  REVIEW_INPUT_PROOF_REASON_UNREGISTERED,
  parseReviewInputProofReason,
  isReviewInputProofReason,
  hasReviewInputCaptureFailure,
  type ReviewInputProofReason,
  deriveStaleReviewCallbackAttemptId,
  type WorkflowStepNotRunReason,
  upsertWorkflowStepResult,
  normalizeWorkflowReviewFindings,
  isWorkflowReviewFindingSeverity,
  isWorkflowReviewFindingResolution,
  isOpenWorkflowReviewFinding,
  normalizeSupersededFindingIds,
  applySupersededFindingIds,
  applySupersededPriorAttemptFindingIds,
  archiveTerminalWorkflowStepFailures,
  archiveArbitratedWorkflowStepFailure,
  isArchivedRemediationCarrier,
  collectDisputedFindings,
  closeUnrebuttedDisputedFindings,
  MAX_WORKFLOW_REVIEW_FINDINGS,
  WORKFLOW_REVIEW_FINDING_SEVERITIES,
  WORKFLOW_REVIEW_FINDING_RESOLUTIONS,
  MAX_WORKFLOW_STEP_PRIOR_ATTEMPTS,
  PLAN_REVIEW_LEASE_STALENESS_MS,
  REMEDIATION_ATTEMPT_CLAIM_STALENESS_MS,
  classifyRemediationAttemptClaim,
  classifyReviewLease,
  makeReviewLeaseRecord,
  isTerminalStepResult,
  type ReviewLeaseDisposition,
  type RemediationAttemptClaimDisposition,
  type ArbitrationFailureFence,
} from "./workflows/workflow-step-results.js";
// FNXC:PlanningBoundaryHonesty 2026-11-24-23:45 (RUFU-792): mirror of index.ts — the planning-lane boundary
// contract and its unverified-baseline marker are read by planning (which refuses) and by Plan Review (which
// adjudicates), and the engine-core gate lane bundles from THIS barrel, so the export must exist in both.
export {
  PLAN_REVIEW_COMPLETENESS_POLICY,
  PLANNING_READ_ONLY_BOUNDARY_CONTRACT,
  UNVERIFIED_VERIFICATION_BASELINE_MARKER,
  formatPlanningWorkspaceBoundarySection,
} from "./agents/planning-review-policy.js";
/*
FNXC:GateBarrelSync 2026-07-19-01:10:
Cutover (IR-driven lifecycle) barrel sync — same failure class as the classifyReviewLease incident above, found again when U4's resolveWipBudgetColumns threw "is not a function" in the engine-core hold/release sweep and silently zeroed all scheduler releases (scheduler-workflow-cutover gate suite 10/28 red). RULE: every runtime export the cutover adds to index.ts MUST be mirrored here; the engine-core gate bundle builds @fusion/core from THIS barrel. This block mirrors the cutover's lifecycle modules (transition policy, lifecycle traits, capacity budget, IR pin/drift, review-level preset, legacy adoption, creation column).
*/
export { resolveCreationColumn } from "./workflows/workflow-ir.js";
export { resolveWipBudgetColumns } from "./workflows/workflow-capacity.js";
export { createWorkflowEventBus, getWorkflowEventBus, emitWorkflowLifecycleEvent, resetWorkflowEventBusForTesting } from "./workflow-events.js";
export type { WorkflowEventBus, WorkflowEventSubscriber, WorkflowEventSubscription } from "./workflow-events.js";
export { findWorkflowEventShapeViolations, isIdsOnlyWorkflowEvent, MAX_ID_VALUE_LENGTH, IMPLEMENTATION_EXITS } from "./types/workflow-events.js";
export type { ImplementationExit } from "./types/workflow-events.js";
export type { WorkflowLifecycleEvent, WorkflowLifecycleEventType, WorkflowLifecycleEventBase, TaskTransitionedEvent, NodeEnteredEvent, NodeCompletedEvent, RunSuspendedEvent, RunResumedEvent, WorkflowEventShapeViolation } from "./types/workflow-events.js";
export { columnsWithFlag, columnHasFlag, resolveReboundTarget, resolveContainedBackwardTarget, resolveCompleteColumn, resolveMergeOrchestrationColumn, resolveLifecycleColumns, resolveTaskLifecycleColumns, resolveReviewColumns, resolveTerminalColumns} from "./workflows/workflow-lifecycle-traits.js";
export type { LifecycleColumns } from "./workflows/workflow-lifecycle-traits.js";
export { resolveReviewLevelSteps, applyReviewLevelPreset } from "./tasks/review-level-preset.js";
export { LEGACY_STATUS_ADOPTION, resolveLegacyStatusAdoption, resolveReviewLevelBackfill, planLegacyAdoption, resolveOrphanedPendingStepResults, type LegacyAdoptionPlan, type LegacyAdoptionCandidate, type LegacyAdoptionAction, type LegacyAdoptionKind } from "./db/legacy-adoption.js";
export { hashWorkflowIr, computeWorkflowIrPin, detectWorkflowDrift, type WorkflowIrPin } from "./workflows/workflow-ir-resolver.js";
export { classifyLifecycleRole, classifyLifecycleDirection, evaluateForbiddenLifecyclePath, isSanctionedEngineBackwardMove, ENGINE_BACKWARD_MOVE_REASONS, LIFECYCLE_ROLE_RANK, type LifecycleRole, type LifecycleDirection, type ForbiddenLifecyclePath, type EngineBackwardMoveReason } from "./workflows/workflow-lifecycle-direction.js";
export { isReviewGateNode, clampReviewGateEntry, type ReviewGateEntryClamp } from "./workflows/workflow-review-gate-entry.js";
export { evaluateTransitionInvariants, evaluateMergeBlockerPostcondition, evaluateTerminalReentryPostcondition, evaluateLifecycleDirectionPostcondition, evaluateCapacityRejection, isWipColumn, isTerminalColumn, isCompleteColumn, isHoldColumn, isHoldToWipBoundary, type CapacityFacts } from "./workflows/workflow-transition-policy.js";
export { resolveProjectColumnsForRoles, resolveArchivedLanes, resolveDeclaredArchivedLanes, REVIEW_ROLES, TERMINAL_ROLES, LEGACY_COLUMN_IDS_BY_ROLE, type ProjectLaneVocabularyStore } from "./project-lane-vocabulary.js";
// FNXC:GateBarrelSync 2026-07-19-12:20: the stale-binary guard's single mirrored export follows the sync rule above (PR #2341 review); the warn line's class token is deliberately not a barrel export - a log marker is counted by grep, not imported.
export { assertBinaryNotOlderThanDatabase } from "./postgres/schema-applier.js";
export { promoteResearchFinding } from "./research/research-feature-promotion.js";
export type { ResearchFeaturePromotionInput } from "./research/research-feature-promotion.js";
export { ACTIVE_WORKFLOW_WORK_ITEM_STATES } from "./types.js";
export * from "./task-document-concurrency.js";

export {
  buildPerTurnMemoryRecallCue,
  deriveRecallKeywords,
  __resetPerTurnRecallDedupForTests,
  PER_TURN_RECALL_CUE_MAX_CHARS,
  PER_TURN_RECALL_LANE_T_SHARE_MAX_CHARS,
  // FNXC:MemoryTruncationNotice 2026-12-17-21:01 (RUFU-822): mirror of recall/index.ts - the cue's
  // omission-notice reserve and formatter. An export added but not listed in this barrel is
  // invisible to the engine-core merge-gate consumer.
  PER_TURN_RECALL_OMISSION_NOTICE_RESERVE_CHARS,
  formatPerTurnRecallOmissionNotice,
  PER_TURN_RECALL_SNIPPET_MAX_CHARS,
  PER_TURN_RECALL_TOPIC_MAX_CHARS,
  PER_TURN_RECALL_TOPK_DEFAULT,
  PER_TURN_RECALL_TOPK_MAX,
  PER_TURN_RECALL_TOPK_MIN,
  PER_TURN_RECALL_DEDUP_MAX_SESSIONS,
  PER_TURN_RECALL_DEDUP_MAX_SIGNATURES,
  RECALL_KEYWORD_MAX_QUERY_LENGTH,
  RECALL_KEYWORD_MAX_TERM_LENGTH,
  RECALL_KEYWORD_MAX_TERMS,
} from "./memory/recall/per-turn-recall.js";
export type { PerTurnRecallOptions } from "./memory/recall/per-turn-recall.js";

/* FNXC:HumanPlanApproval 2026-09-15-07:30: FN-408 remediation — arming the requirement neutralizes Fast so the card can actually be planned, reviewed and decided. */
/* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408 execution-entry fence, deliberately separate from the planning-dispatch approval hold. */
  // [upstream-merge addition]
export { TASK_LOG_READ_ONLY_SUFFIX, buildTaskLogReadOnlyMessage, buildTaskNotFoundMessage, isTaskLogWriteRefusal } from "./task-store/task-log-write-refusal.js";  // [upstream-merge addition]
  // [upstream-merge addition]
  // [upstream-merge addition]

export {
  appendTaskLifecycleEventInTransaction,
  latestTaskEnteredReviewAt,
} from "./task-store/lifecycle-outbox.js";
export type { TaskLifecycleEventInput, TaskEnteredReviewLifecyclePayload } from "./task-store/lifecycle-outbox.js";

/*
FNXC:ProviderThrottleIsTransient 2026-09-30-13:20 (RUFU-286):
Mirrored from index.ts — the engine gate files reach it transitively through
`agent-heartbeat-error-recovery.ts`, which now reads the throttle cooldown fields
(`throttleStreak`/`cooldownUntilAt`) from this shared browser-safe leaf.
*/
export {
  HEARTBEAT_ERROR_RECOVERY_METADATA_KEY,
  HEARTBEAT_ERROR_RETRY_EXHAUSTED_PAUSE_REASON,
  THROTTLE_BACKOFF_FLOOR_MS,
  THROTTLE_BACKOFF_CAP_MS,
  throttleBackoffMs,
  readHeartbeatRecoveryState,
  heartbeatThrottleCooldownRemainingMs,
  isHeartbeatThrottleCooldownActive,
  describeHeartbeatThrottle,
} from "./agents/heartbeat-recovery-state.js";
export type {
  HeartbeatErrorRecoveryMetadata,
  HeartbeatRecoveryAgentRecord,
  HeartbeatRecoveryState,
  HeartbeatThrottleDisplay,
} from "./agents/heartbeat-recovery-state.js";

/*
FNXC:ReportsHealth 2026-11-18-14:27 (RUFU-716):
Mirror of the `index.ts` block. The engine gate reaches this leaf transitively (the reports-health
classifier and the scheduler's fire-and-skip writer both consume it), so the gate barrel must export
the same names or a gate-side import fails to resolve.
*/
export {
  HEARTBEAT_TIMER_LIVENESS_METADATA_KEY,
  HEARTBEAT_TIMER_LIVENESS_RELIEF_REASONS,
  readHeartbeatTimerLiveness,
  heartbeatTimerFireAgeMs,
  describeHeartbeatDeliverySkip,
} from "./agents/heartbeat-timer-liveness.js";
export type {
  HeartbeatTimerLivenessMetadata,
  HeartbeatTimerLivenessAgentRecord,
  HeartbeatTimerLivenessState,
  HeartbeatTimerSkipReason,
  HeartbeatDeliverySkipDisplay,
} from "./agents/heartbeat-timer-liveness.js";

export { findWorkflowNodeInstance } from "./workflows/workflow-node-instance.js";

/*
FNXC:TempFsDiagnostics 2026-11-03-08:05 (RUFU-397):
Mirror of the `index.ts` export block, identical line-for-line. The gate's "modules the gate genuinely
never touches" exclusion clause deliberately does NOT apply here: `merger-ai.ts`,
`run-verification-tool.ts`, and `engine-singleton-lock.ts` import this helper and sit inside the
engine-core gate's transitive closure, so excluding it would resolve the symbol to `undefined` in
that lane only (the U3 `classifyReviewLease` / RUFU-204 `assertAgentLogTaskId` breakage class).
*/
export {
  classifyTempFs,
  annotateEnospcFailure,
  annotateEnospcError,
  tempFsClassSuffix,
  isEnospcFailureText,
  ENOSPC_TOKEN_PATTERN,
} from "./temp-fs-diagnostics.js";
export type {
  TempFsClass,
  TempFsVerdict,
  TempFsStatfsLike,
  TempFsDiagnosticDeps,
} from "./temp-fs-diagnostics.js";

/*
FNXC:RetentionCensus 2026-11-06-09:08 (RUFU-871): the gate barrel must re-export the host retention registry,
because `TaskExecutorState.registerExecutorRetentionSources` imports it from `@fusion/core` and this barrel is
what the `engine-core` merge-gate project aliases that specifier to. Omitting it produces
`registerHostRetentionSource is not a function` inside every gate test that constructs a TaskExecutor — the
bundle is built from this entrypoint alone, so an export missing here does not exist in the gate at all.
*/
export {
  HOST_RETENTION_ENTRY_OVERHEAD_BYTES,
  registerHostRetentionSource,
  listHostRetentionSources,
  hostRetentionRegistrySize,
  resetHostRetentionRegistryForTests,
} from "./retention-host-sources.js";
export type {
  HostRetentionSource,
  HostRetentionSourceDescriptor,
  HostRetentionSourceKind,
} from "./retention-host-sources.js";

/*
FNXC:ExecutionReArmCeiling 2026-11-14-16:20 (RUFU-1028):
Gate-barrel mirror of the `index.ts` export above. The `engine-core` gate project aliases `@fusion/core` to
this file, and the engine modules that now read the predicate (`reset-merge-state`, `run-implementation`,
`unpause-resume`, `resume-orphaned`) are reachable from gate tests — a symbol missing here is invisible to
typecheck and to scoped tests while the gate goes red.
*/
export {
  MERGE_DETAIL_EVIDENCE_KEYS,
  MERGE_DETAIL_RECOVERY_BOOKKEEPING_KEYS,
  classifyMergeDetailKey,
  mergeDetailsCarriesMergeEvidence,
} from "./tasks/merge-details-evidence.js";

/*
FNXC:PlatformHandoff 2026-12-10-15:40 (RUFU-227):
Gate-barrel mirror of the index.ts handoff-core export above. The engine-core merge-gate project
aliases @fusion/core to this file, and the engine lanes wired in RUFU-227 (task-creation tool
factory, planner tool, platform-handoff resolver) import these symbols through @fusion/core — a
barrel-only omission here is invisible to typecheck while the merge gate goes red.
*/
export {
  CROSS_NODE_REFUSAL,
  HANDOFF_AUDIT_EVENT,
  HANDOFF_AUDIT_FAILED_EVENT,
  TARGET_UNRESOLVABLE_REASON,
  DEFAULT_HANDOFF_AUDIT_AGENT_ID,
  isTaskTransferDisposition,
  handoffProposalClaimId,
  parseTransferredTo,
  parseHandoffFrom,
  withCentralRegistry,
  emitHandoffAudit,
  emitHandoffFailureAudit,
  buildTransferredDescription,
  transferTaskToProject,
  resolveHandoffStatuses,
} from "./handoff/task-transfer.js";
export type {
  HandoffFailureReason,
  TaskTransferDisposition,
  TaskTransferResponse,
  TaskHandoffStatusEntry,
  TaskTransferDeps,
  HandoffStatusContext,
} from "./handoff/task-transfer.js";

/*
FNXC:PlatformHandoff 2026-12-10-16:05 (RUFU-227):
Gate-barrel mirror of the platform-handoff service export above. The engine lanes wired in
RUFU-227 (task-creation tool factory, planner tool) and their gate-visible tests import these
symbols through @fusion/core; a barrel-only omission here is invisible to typecheck while the
merge gate goes red.
*/
export {
  PLATFORM_HANDOFF_PAUSE_REASON,
  installPlatformTargetResolver,
  getPlatformTargetResolver,
  __clearPlatformTargetResolverForTests,
  handOffTaskToPlatformProject,
} from "./handoff/platform-handoff.js";
export type {
  PlatformTargetResolver,
  PlatformHandoffRequest,
  PlatformHandoffResult,
} from "./handoff/platform-handoff.js";
/*
FNXC:EngineTests 2026-12-12-07:25 (RUFU-1162):
The engine-core gate project aliases @fusion/core to THIS file (via packages/core/.gate-bundle/core.mjs,
built from this barrel). RUFU-1430 (b77482a78f, on main 2026-12-11) added the planning-lifecycle lock
phrase vocabulary to index.ts and made engine production code (planning-handoff-recovery.ts,
concurrency.ts) consume it from "@fusion/core"; this barrel never carried the postgres value-export
block, so every gate fork resolved those names to undefined and 25 gate test files failed at import
time - a pre-existing divergence, measured on this base, fixed here because the merge gate is a hard
completion criterion. Mirrored per this file's maintenance rule (mirror ordinary index.ts changes);
value exports only - the gate barrel is runtime-only, type exports are erased before it is read.
*/
export {
  resolveBackend,
  resolveBackendWithOptions,
  looksLikePoolerUrl,
  poolerWarning,
  describeBackendForLog,
  DATABASE_URL_ENV,
  DATABASE_MIGRATION_URL_ENV,
  POOLER_PREPARED_STATEMENT_WARNING,
  /*
  FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
  Backend-key policy (BACKEND_ENV_KEYS / isBackendEnvKey / DOTENV_BACKEND_OPT_IN_ENV /
  isDotenvBackendOptIn / ignoredBackendEnvNotice) is re-exported from the root barrel so the CLI
  consumes it through the same static import surface as the resolver constants.
  */
  BACKEND_ENV_KEYS,
  isBackendEnvKey,
  DOTENV_BACKEND_OPT_IN_ENV,
  isDotenvBackendOptIn,
  ignoredBackendEnvNotice,
  createConnectionSet,
  createConnectionSetFromUrl,
  /*
  FNXC:ProjectIsolationGucContract 2026-11-23-05:51 (RUFU-930):
  The project-isolation session contract, reachable from the root barrel the same way `poolerWarning`
  is: both are connection facts whose absence produces a plausible empty answer rather than an error.
  `postgres-isolation-docs.test.ts` imports the two GUC constants from here to prove the operator
  documentation names what the code actually sets.
  */
  FUSION_PROJECT_ID_GUC,
  FUSION_PROJECT_BYPASS_GUC,
  PROJECT_ISOLATION_BINDING_PROBE_BUDGET_MS,
  probeProjectIsolationBinding,
  formatProjectIsolationBindingNotice,
  type ProjectIsolationBinding,
  type ProjectIsolationBindingHandle,
  type ProjectIsolationBindingState,
  verifyConnection,
  DatabaseConnectionError,
  redactUrlPassword,
  redactKeywordPassword,
  redactConnectionString,
  redactCredentialsFromMessage,
  REDACTED_PASSWORD_PLACEHOLDER,
  createAsyncDataLayer,
  recordRunAuditEvent,
  recordRunAuditEventWithinTransaction,
  checkPostgresHealth,
  detectSchemaDrift,
  healSchemaDrift,
  validateAndHealSchema,
  vacuumAnalyze,
  detectTaskIdIntegrityAnomaliesAsync,
  /*
  FNXC:TaskIdIntegrityCanary 2026-10-18-22:31 (RUFU-333):
  `TaskIdIntegrityMeasurementError` is no longer listed in this PostgreSQL block. The class moved to
  `tasks/task-id-integrity.ts` (its definition site) and is root-exported from there, so listing it here
  too would be a duplicate root export — a SyntaxError, not a shadow. `./postgres/index.ts` still names it,
  which is what preserves `@fusion/core/postgres` for RUFU-301's shipped callers.
  */
  /*
  FNXC:TaskIdIntegrityCanary 2026-09-26-02:10 (RUFU-301):
  The dashboard probe caller and the PostgreSQL health transport live in different
  packages but must agree on one budget: the transport's server-side statement cap
  is derived from the same constant the caller enforces as a client deadline. Root
  barrel exposure keeps that agreement importable instead of duplicated.
  */
  DEFAULT_HEALTH_PROBE_BUDGET_MS,
  HEALTH_SESSION_STATEMENT_SAFETY_MARGIN_MS,
  healthSessionStatementTimeoutMs,
  EXPECTED_PROJECT_COLUMNS,
  // FNXC:SqliteRemoval 2026-06-25-00:00:
  // SQLite migrator (U9) exports. The dual-read cutover harness (U10) has been
  // removed — it was a transitional operator tool that should not ship to end
  // users. The upgrade path is auto-migrate + keep the SQLite file as a backup.
  PgBackupManager,
  PROJECT_BACKUP_SCHEMAS,
  CENTRAL_BACKUP_SCHEMAS,
  migrateSqliteToPostgres,
  isSqliteMigrationComplete,
  getSqliteMigrationState,
  completeSqliteMigration,
  defaultMigrationSources,
  formatMigrationProgress,
  // FNXC:CentralProjectIdentity 2026-07-13-23:10:
  // Post-migration project-partition stamping, shared by the startup-factory
  // first-boot auto-migration and `fn db migrate` so migrated rows are re-keyed
  // to the central-registry project id on BOTH cutover paths.
  stampMigratedProjectRows,
  lookupRegisteredProjectIdByPath,
  rekeyFallbackProjectPartition,
  ProjectPartitionRekeyError,
  selectDegradedBindTarget,
  applySchemaBaseline,
  getAppliedMigrations,
  SCHEMA_BASELINE_VERSION,
  // FNXC:EngineTests 2026-12-12-07:30 (RUFU-1162): assertBinaryNotOlderThanDatabase is NOT re-listed
  // here - this barrel already exports it from ./postgres/schema-applier.js further above, and a
  // second root export of the same name is a SyntaxError, not a shadow.
  // FNXC:BackendFlip 2026-06-26-14:30:
  // Runtime startup factory (cutover milestone). Production construction sites
  // (engine, dashboard, CLI serve/dashboard, desktop) consult this to boot
  // against PostgreSQL. Post default-flip: embedded PG is the default when
  // DATABASE_URL is unset; obsolete SQLite opt-out settings fail explicitly.
  createTaskStoreForBackend,
  createCentralBackendLayer,
  shouldUsePostgresBackend,
  isEmbeddedPgRequested,
  isEmbeddedPgOptedOut,
  EMBEDDED_PG_ENV,
  NO_EMBEDDED_PG_ENV,
  TEST_MODE_ENV,
  TEST_DATABASE_URL_ENV,
  TEST_DATABASE_MIGRATION_URL_ENV,
  PlanningLifecycleLockTransportError,
  withPlanningLifecycleAdvisoryLock,
  PLANNING_LIFECYCLE_APPLICATION_NAME_PREFIX,
  PLANNING_LIFECYCLE_HOLDER_LABELS,
  PLANNING_LIFECYCLE_RELEASE_AGE_FLOOR_MS,
  PLANNING_LIFECYCLE_TEARDOWN_BUDGET_MS,
  PLANNING_LIFECYCLE_LOCK_TIMEOUT_PHASE_PHRASES,
  PLANNING_LIFECYCLE_LOCK_MILLISECOND_PHRASES,
  PLANNING_LIFECYCLE_LOCK_REFUSAL_PHRASES,
  PLANNING_LIFECYCLE_LOCK_TAILED_REFUSAL_PHRASE,
  planningLifecycleLockTimeoutMessage,
  planningLifecycleLockMillisecondMessage,
  planningLifecycleLockRefusalMessage,
  clearPlanningLifecycleUnprovenTeardown,
  diagnosePlanningLifecycleAdvisoryKey,
  getPlanningLifecycleLiveSessionPids,
  getPlanningLifecycleUnprovenTeardowns,
  isPlanningLifecycleSessionLive,
  listPlanningLifecycleHolderSessions,
  parsePlanningLifecycleApplicationName,
  planningLifecycleApplicationName,
  planningLifecycleLockKey,
  planningLifecycleLockTransportAvailability,
  OPERATOR_PLANNING_LIFECYCLE_LOCK_TIMEOUT_MS,
  registerPlanningLifecycleSession,
  releasePlanningLifecycleAdvisoryKey,
  resolvePlanningLifecycleHolderLabel,
  summarizeHolderRows,
  terminatePlanningLifecycleSession,
  unregisterPlanningLifecycleSession,
  withPlanningLifecycleAdvisoryLocks,
} from "./postgres/index.js";

/*
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
Both symbols are on the gate barrel deliberately: the RUFU-453 lesson is that a symbol absent from
`index.gate.ts` binds as `undefined` in the engine-core gate project and every caller that swallows the error
loses its row silently. These two are pure functions over their own arguments, so the gate graph needs no more
than the full barrel does.
*/
export {
  STORE_TRANSPORT_TOKENS,
  classifyStoreTransportFailure,
  isStoreTransportFailure,
  type StoreTransportFailureMatch,
  type StoreTransportSyscall,
  type StoreTransportToken,
} from "./postgres/transport-failure.js";
export {
  startEventLoopLagMonitor,
  readEventLoopLagSample,
  resetEventLoopLagMonitorForTests,
  observeStoreDropGap,
  type EventLoopLagSample,
  type EventLoopLagHistogram,
  type EventLoopLagMonitorOptions,
  type StoreDropGapObservation,
} from "./process/event-loop-lag.js";
export { DEFAULT_IDLE_TIMEOUT_LABEL_SECONDS } from "./postgres/transport-failure.js";

/*
FNXC:PostCommitReadHonesty 2026-12-18-04:55 (RUFU-1005):
Mirrored from the main barrel on purpose: the gate build resolves the core package through this
file, and the engine-core gate import closure reaches tool-store-errors.ts (which composes this
classifier), so an index.ts-only export would bind undefined inside the gate project. Measured by
static closure walk over the engine-core allow-list; decision recorded in the RUFU-1005 commit.
*/
export {
  classifyStoreQueryFailure,
  type StoreQueryFailureClass,
  type StoreQueryFailureClassification,
} from "./db/postgres-errors.js";
