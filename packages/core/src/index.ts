export { resolveTaskOutputLanguage, isTaskOutputLanguage } from "./ai/ai-output-language.js";
export type { TaskOutputLanguage, ResolvedTaskOutputLanguage } from "./ai/ai-output-language.js";
export { COLUMNS, DEFAULT_COLUMN, isColumn, normalizeColumnId, COLUMN_LABELS, COLUMN_DESCRIPTIONS, VALID_TRANSITIONS, DEFAULT_SETTINGS, DEFAULT_GLOBAL_SETTINGS, DEFAULT_PROJECT_SETTINGS, GLOBAL_SETTINGS_KEYS, PROJECT_SETTINGS_KEYS, isGlobalSettingsKey, isProjectSettingsKey, isMergeRequestContractShadowEnabled, resolvePersistAgentThinkingLog, THINKING_LEVELS, ANTHROPIC_AUTH_PREFERENCES, THEME_MODES, COLOR_THEMES, UI_STYLES, DEFAULT_UI_STYLE, isUiStyle, SUPPORTED_LOCALES, DEFAULT_LOCALE, isLocale, AGENT_PERMISSIONS, PERMANENT_AGENT_ACTION_CATEGORIES, AGENT_PERMISSION_POLICY_ACTION_CATEGORIES, AGENT_PROVISIONING_APPROVAL_MODES, SANDBOX_PROVISIONING_APPROVAL_MODES, AGENT_PERMISSION_POLICY_PRESET_IDS, LEGACY_AGENT_PERMISSION_POLICY_ACTION_CATEGORY_ALIASES, APPROVAL_REQUEST_STATUSES, APPROVAL_REQUEST_AUDIT_EVENT_TYPES, APPROVAL_REQUEST_PENDING_TTL_MS, APPROVAL_REQUEST_GRANT_TTL_MS, isApprovalRequestExpired, configureApprovalRequestTtls, getApprovalRequestGrantTtlMs, normalizeApprovalRequestActionCategory, isValidApprovalRequestTransition, AGENT_CONFIG_ACTOR_CORE_INTERNAL, AGENT_CONFIG_ACTOR_DASHBOARD, AGENT_CONFIG_ACTOR_ENGINE_HEARTBEAT, AGENT_CONFIG_ACTOR_ENGINE_RECOVERY, AGENT_CONFIG_ACTOR_SEED, AGENT_CONFIG_ACTOR_UNKNOWN, agentConfigActorForAgentTool, agentToConfigSnapshot, deriveAgentConfigSource, diffConfigSnapshots, isEphemeralAgent, hasAgentIdentity, CheckoutConflictError, DEFAULT_HEARTBEAT_PROCEDURE_PATH, getDefaultHeartbeatProcedurePath, EXECUTION_MODES, DEFAULT_EXECUTION_MODE, PLANNER_OVERSIGHT_LEVELS, DEFAULT_PLANNER_OVERSIGHT_LEVEL, WORKFLOW_WORK_ITEM_KINDS, WORKFLOW_WORK_ITEM_STATES, HIGH_FANOUT_BLOCKER_TODO_THRESHOLD, STALE_HIGH_FANOUT_BLOCKER_AGE_THRESHOLD_MS, REVIEW_ARTIFACTS_MODES, LIVE_DEMO_ARTIFACT_MIME_TYPE, isReviewArtifact, parseReviewArtifactsModeOverride, resolveReviewArtifactsMode, classifyReviewArtifactTask, isReviewArtifactGenerationEligible, DASHBOARD_USER_ID, normalizeMessageParticipant, ARTIFACT_NOTICE_METADATA_KEY, DASHBOARD_INBOX_CATEGORIES, TASK_RECOMMENDATION_NOTICE_KIND, classifyDashboardInboxMessage, isDashboardInboxCategory, validateMessageMetadata, resolveEphemeralTaskCreationPolicy, validateDockerNodeConfig, sanitizeDockerNodeConfigForResponse, normalizeMergeIntegrationWorktreeMode, DEFAULT_GITLAB_API_BASE_URL, DEFAULT_GITLAB_INSTANCE_URL, resolveGitlabConfig, resolveGitlabEnabled, normalizeMergeConflictStrategy, normalizeMergeStrategyOverlapBehavior, normalizePostMergeAuditMode, POST_MERGE_AUDIT_MODES, normalizeMergeAuditAutoRecovery, MERGE_AUDIT_AUTO_RECOVERY_MODES, normalizeMergerMode, MERGER_MODES, normalizeAutoRecovery, AUTO_RECOVERY_MODES, buildResearchDocumentKey, REPO_OVERRIDE_RE, SHARED_STATE_SNAPSHOT_VERSION, sanitizeCliAgentSettings, sanitizeCliAgentsSettings, normalizeChatSnippetName, normalizeChatSnippets, readChatSnippets, CHAT_SNIPPET_RESERVED_NAMES, CHAT_SNIPPET_MAX_ENTRIES, CHAT_SNIPPET_MAX_NAME_LENGTH, CHAT_SNIPPET_MAX_PROMPT_LENGTH, sanitizeMcpServers, CLI_AGENT_ADAPTER_IDS, CLI_AGENT_AUTONOMY_MODES, isMcpSecretRef, OVERSEER_INTERVENTION_MUTATION } from "./types.js";
export type { PatchnodeEntryKind, PatchnodeEntry, PatchnodeDay, PatchnodeFeed, PatchnodeQuery } from "./types/task/patchnode.js";
export type { OverlapWaitPhase, OverlapWaitDecision, OverlapWaitFreshness, OverlapWaitLandedPath, OverlapWaitDeliverySnapshot, OverlapWaitDeliveryProof, OverlapWaitReceipt, TaskOverlapWait, OverlapWaitClaim, OverlapWaitExecutionIdentity } from "./types/task/task-overlap-wait.js";
export { buildPatchnodeEntryId, buildPatchnodeEntryInput, buildPatchnodeSnapshotLabel, groupPatchnodeEntriesByDay, matchesPatchnodeQuery, PATCHNODE_DESCRIPTION_LABEL_LENGTH, toPatchnodeDay, toPatchnodeOccurrenceKey } from "./board/patchnode.js";
export { extractPatchnodeProductSummary, PATCHNODE_PRODUCT_SUMMARY_LENGTH } from "./board/patchnode-product-summary.js";
export type { VoiceInputSettings, ChatSnippet, Column, ColumnId, IssueInfo, IssueState, TaskSourceIssue, TaskGitLabTracking, TaskGitLabTrackedItem, GitLabTrackedItemKind, PrInfo, PrConflictState, PrConflictDiagnostics, PrCheckState, PrCheckStatus, PrStatus, BranchGroup, BranchGroupCreateInput, BranchGroupUpdate, BranchGroupPrState, Task, TaskReleaseGateVerdict, TaskPlanningFailureState, TaskPlanningFenceRequirement, HumanPlanApprovalState, HumanPlanApprovalDecision, HumanPlanApprovalDecisionKind, TaskTokenUsage, TaskTokenUsagePerModel, TaskAttachment, TaskComment, TaskCommentInput, TaskDocument, TaskDocumentRevision, TaskDocumentCreateInput, TaskDocumentWithTask, ArtifactType, Artifact, ArtifactCreateInput, ArtifactWithTask, TaskCreateInput, TaskSource, SourceType, TaskDetail, RetrySummary, InboxTask, TodoList, TodoItem, TodoListCreateInput, TodoListUpdateInput, TodoItemCreateInput, TodoItemUpdateInput, TodoListWithItems, AgentLogEntry, AgentLogType, AgentRole, AgentLogLane, TaskAgentLogLane, BoardConfig, DistributedTaskIdReserveInput, DistributedTaskIdReserveResult, DistributedTaskIdCommitInput, DistributedTaskIdCommitResult, DistributedTaskIdAbortInput, DistributedTaskIdAbortResult, DistributedTaskIdStateInput, DistributedTaskIdStateResult, AutostashOrphanRecord, AutostashOutcome, MergeDetails, MergeSessionPointer, UncommittedWorkHold, MergeResult, DeliveryUnprovenMarker, MergeIntegrationWorktreeMode, MergeConflictStrategy, CanonicalMergeConflictStrategy, MergeStrategyOverlapBehavior, PostMergeAuditMode, MergeAuditAutoRecoveryMode, MergerMode, MergerSettings, AutoRecoveryMode, AutoRecoveryFailureClass, AutoRecoverySettings, DirectMergeCommitStrategy, Settings, GlobalSettings, ProjectSettings, ReportMode, ReportActionType, ReportTarget, SecretsEnvConfig, WebSearchBackend, ResearchEnabledSources, ResearchGlobalDefaults, ResearchProjectLimits, ResearchProjectSettings, SandboxBackendName, SandboxFailureMode, SandboxPolicy, SandboxProjectSettings, EvalFollowUpPolicy, EvalProjectSettings, DashboardRecycleSettings, ResolvedEvalSettings, SettingsScope, DaemonTokenSettings, TaskStep, TaskStepReport, StepStatus, TaskLogEntry, RunMutationContext, ActivityLogEntry, ActivityEventType, ThinkingLevel, AnthropicAuthPreference, ThemeMode, ColorTheme, UiStyle, Locale, ExecutionMode, PlannerOversightLevel, ReviewArtifactsMode, ReviewArtifactTaskClassification, MergeQueueEntry, MergeQueueEnqueueOptions, MergeQueueAcquireOptions, MergeQueueReleaseOutcome, MergeRequestState, MergeRequestRecord, MergeRequestWorkflowProjectionOptions, CompletionHandoffMarker, WorkflowWorkItem, WorkflowWorkItemDueFilter, WorkflowWorkItemKind, WorkflowWorkItemState, WorkflowWorkItemTransitionPatch, WorkflowWorkItemUpsertInput, HandoffEvidence, HandoffToReviewOptions, UnavailableNodePolicy, OwningNodeHandoffPolicy, PlanningQuestion, PlanningSummary, PlanningResponse, PlanningQuestionType, ArchivedTaskEntry, BatchStatusRequest, BatchStatusResponse, BatchStatusEntry, BatchStatusResult, MergeProgressPhaseId, MergeProgressPhase, MergeProgressRebuild, MergeProgressTipBasis, MergeProgressTip, MergeProgressReviewInvalidation, MergeProgressLanding, MergeProgressAvailability, MergeProgressWindowBasis, TaskMergeProgress, MergeWindowPhaseCode, MergeWindowPhaseProvenance, TaskMergeWindowPhaseEpisode, GithubIssueAction, ModelPreset, WorkflowStep, WorkflowStepMode, WorkflowStepGateMode, WorkflowStepPhase, WorkflowReviewKind, WorkflowReviewFinding, WorkflowRepositoryReviewOutcome, WorkflowReviewFindingSeverity, WorkflowStepInput, WorkflowStepResult, WorkflowStepTemplate, Agent, OrgTreeNode, AgentState, AgentDetail, AgentCreateInput, AgentUpdateInput, AgentApiKey, AgentApiKeyCreateResult, AgentCapability, AgentPromptTemplate, AgentPromptsConfig, AgentPermission, PermanentAgentActionCategory, PermanentAgentSensitiveActionCategory, PermanentAgentGatingContext, AgentPermissionPolicy, AgentPermissionPolicyRules, AgentPermissionPolicyToolRules, AgentPermissionPolicyActionCategory, AgentProvisioningApprovalMode, SandboxProvisioningApprovalMode, LegacyAgentPermissionPolicyActionCategory, ApprovalRequestActionCategoryInput, ApprovalRequestActionCategory, AgentPermissionPolicyDisposition, AgentPermissionPolicyPresetId, ApprovalRequestStatus, ApprovalRequestAuditEventType, ApprovalRequestActorSnapshot, ApprovalRequestTargetAction, ApprovalRequestAuditEvent, ApprovalRequest, ApprovalRequestCreateInput, ApprovalRequestDecisionInput, ApprovalRequestCompletionInput, ApprovalRequestListInput, TaskAssignSource, AgentAccessState, AgentHeartbeatConfig, AgentBudgetConfig, AgentBudgetStatus, InstructionsBundleConfig, MessageResponseMode, AgentHeartbeatEvent, AgentHeartbeatRun, AgentHeartbeatRunStats, AgentHeartbeatRunStatsByStatus, AgentHeartbeatTerminatedDurations, BlockedStateSnapshot, HeartbeatInvocationSource, AgentTaskSession, AgentRating, AgentRatingSummary, AgentRatingInput, AgentConfigActor, AgentConfigMutationSurface, AgentConfigSnapshot, RevisionFieldDiff, AgentConfigRevision, AgentStats, ReflectionTrigger, ReflectionMetrics, AgentReflection, AgentPerformanceSummary, NtfyNotificationEvent, NotificationEvent, NotificationPayload, NotificationProviderConfig, CustomProvider, SteeringComment, DashboardInboxCategory, ParticipantType, MessageType, Message, MessageCreateInput, MessageFilter, MessageMetadata, MessageWakeDisposition, MessageWakeDispositionInput, ProposedTaskMetadata, EphemeralTaskCreationPolicy, MessageReplyReference, MailKind, MailReportSection, MailReport, Mailbox, CheckoutLease, CheckoutClaimPrecondition, TaskClaimRow, CentralClaimStore, AuditReadPartialMarker, AuditReadPartialResultListener, RunAuditDomain, RunAuditEvent, RunAuditEventInput, RunAuditEventFilter, AgentMemoryInclusionMode, HeartbeatPromptTemplate, HeartbeatScopeDisciplineMode, WorktrunkSettings, WorktrunkOnFailure, TaskBranchContext, CliAgentSettings, McpSecretRef, McpSensitiveValue, McpStdioTransport, McpSseTransport, McpStreamableHttpTransport, McpTransport, McpServerDefinition, McpServersSettings, GitlabConfigSettingsSource, ResolvedGitlabConfig, ResolveGitlabConfigInput, GitlabAuthTokenType, TaskHandoffPointer, PlanPremiseRejectionEpisode, TaskPlanAdmissionStallCode, TaskPlanAdmissionStallEpisode, TaskHoldReleaseStarvationCode, TaskHoldReleaseStarvationEpisode, TaskDeterministicSpecRejectionEpisode, TaskSpecShapeRepairEpisode, TaskPromptWriteOutputBudgetEpisode, TaskWipAdmissionStallCode, TaskWipAdmissionStallEpisode, TaskBranchConflictRecoveryEpisode, StrandedContinuationReclaimEpisode, StrandedContinuationReclaimAnnouncement, TaskWorkspaceTeardownStallEpisode, TaskWorkspaceTeardownStallRegister, TaskWorkspaceTeardownNoticeRecord, MergeGateRerouteEpisode, CustomProviderThinkingFormat, PlannerOversightStage, PlannerInterventionAction, PlannerInterventionOutcome, PlannerInterventionSourceLink, PlannerInterventionEntry, PlannerOversightSteeringEpisode, PlannerSteeringBudgetEntry, ExecutorOverseerSignalMemory, BackupSettingsMigrationCandidate, BackupSettingsMigrationConflict, TaskWipRefusalGate, TaskWipAdmissionReadinessReason, WorkItemClaimLapseWindows, WorkItemClaimOccupancyReadOptions } from "./types.js";
export type { NativeStructureRef, NativeStructureEmbed, NativeStructureOpenTarget, NativeStructurePreviewPayload, NativeStructureUnavailablePayload, NativeStructurePreviewResult, WorkspaceLandFailure } from "./types.js";
export type {
  SymbolLockStatus,
  SymbolLockIdentity,
  SymbolLockOwner,
  SymbolLockLease,
  SymbolLock,
  SymbolLockConflict,
  AcquireSymbolLocksResult,
  RenewSymbolLocksResult,
  ReleaseSymbolLocksResult,
  ReconcileStaleSymbolLocksResult,
} from "./tasks/symbol-lock-types.js";
export {
  resolveEngineNodeId,
  resolveEngineIncarnationId,
  resolveConfiguredNodeName,
  resolveLocalRegistryNodeId,
  resolveNodeRunMode,
  isProjectOwnedElsewhere,
  type RegistryNodeIdentity,
  type NodeRunMode,
} from "./engine-node-identity.js";
export { formatAgentTimestamp, AGENT_TIMESTAMP_UNKNOWN } from "./agent-timestamp.js";
export { isTerminalWorkspaceLeaseOwner } from "./tasks/workspace-lease-types.js";
export type { WorkspaceLeaseKind, WorkspaceLeaseStatus, WorkspaceLeaseOwner, WorkspaceLeaseHandle, WorkspaceLease, WorkspaceLeaseConflict, WorkspaceLeaseClaimOutcome, WorkspaceLeaseFenceOutcome, WorkspaceLandIntent, WorkspaceLandIntentResolution, WorkspaceLandIntentResolveOutcome, WorkspaceLeaseReclaimOutcome, AcquireWorkspaceLeaseResult } from "./tasks/workspace-lease-types.js";
export {
  normalizeSymbolLockKey,
  extractSymbolLockIdentity,
  symbolLocksConflict,
  /*
  FNXC:DatabaseEngineClaim 2026-11-24-11:13 (RUFU-1166):
  The durable symbol-lock lease is the product's existing cross-process, fenced, TTL'd claim primitive, and
  it is the only lease a launch surface may take on the database before engine lanes start. Exported here so
  `claimDatabaseEngineExecution` in @fusion/engine consumes the SAME store-owned lease the scheduler uses,
  rather than opening a second connection or growing a bespoke lease table (the anti-pattern that let a
  second `store:open` provenance row appear per extra engine owner).
  */
  acquireSymbolLocksAsync,
  renewSymbolLocksAsync,
  releaseSymbolLocksAsync,
  inspectSymbolLockConflictsAsync,
} from "./task-store/symbol-locks.js";
export {
  hasOwnDeclaredSymbols,
  normalizeDeclaredSymbols,
  extractDeclaredSymbolsFromPrompt,
  resolveCreateDeclaredSymbols,
  resolveTaskSymbolsFromSources,
  resolveTaskSymbolsForTask,
  type TaskSymbolResolution,
  type TaskSymbolResolutionSource,
} from "./tasks/task-symbol-resolution.js";
export {
  MISSION_LINEAGE_APPROVAL_REQUIRED,
  evaluateMissionLineageApproval,
  isMissionLineageApproved,
} from "./tasks/symbol-lock-lineage-approval.js";
export type {
  MissionLineageApprovalReason,
  MissionLineageApprovalResult,
  MissionLineageSnapshot,
} from "./tasks/symbol-lock-lineage-approval.js";
export { AGENT_VALID_TRANSITIONS, DUPLICATE_OF_METADATA_KEY, HANDOFF_FROM_METADATA_KEY, PLAN_PREMISE_REJECTION_METADATA_KEY, PLAN_ADMISSION_STALL_METADATA_KEY, HOLD_RELEASE_STARVATION_METADATA_KEY, DETERMINISTIC_SPEC_REJECTION_METADATA_KEY, SPEC_SHAPE_REPAIR_METADATA_KEY, PROMPT_WRITE_OUTPUT_BUDGET_METADATA_KEY, WIP_ADMISSION_STALL_METADATA_KEY, MERGE_WINDOW_PHASE_METADATA_KEY, BRANCH_CONFLICT_RECOVERY_EPISODE_METADATA_KEY, STRANDED_CONTINUATION_RECLAIM_METADATA_KEY, STALL_PARK_EPISODE_METADATA_KEY, PLANNER_OVERSIGHT_STEERING_METADATA_KEY, TRANSFERRED_TO_METADATA_KEY, EXECUTION_REARM_EPISODE_METADATA_KEY, MERGE_NO_PROGRESS_METADATA_KEY, UNCLAIMED_GRAPH_WORK_EPISODE_METADATA_KEY, MERGE_REARM_EPISODE_METADATA_KEY, MERGE_GATE_REROUTE_EPISODE_METADATA_KEY, MAX_MERGE_GATE_REROUTES_PER_WINDOW, MERGE_GATE_REROUTE_WINDOW_MS, WORKSPACE_TEARDOWN_STALL_METADATA_KEY, WORKSPACE_TEARDOWN_NOTICE_METADATA_KEY, REPORT_ATTACHMENT_SOURCE, assertNotWorkspaceTaskMerge, isWorkspaceTask, WorkspaceTaskMergeError, PLANNER_AGENT_ROLE, AGENT_LOG_LANES, agentLogRowCreditsForLane, agentLogRowCreditsTaskLane, agentLogLaneForAgentRole, TASK_WIP_REFUSAL_GATES, isWipRefusalGate, TASK_WIP_ADMISSION_READINESS_REASONS, isTaskWipAdmissionReadinessReason, TASK_WIP_ADMISSION_REFUSAL_CLASSES, isTaskWipAdmissionRefusalClass, type TaskWipAdmissionRefusalClass } from "./types.js";
export { WEDGE_RENOTIFY_COOLDOWN_MS, normalizeAgentRoles, MAX_TASK_MESSAGE_LENGTH } from "./types.js";
export { MAX_TASK_STEP_REPORTS, MAX_TASK_STEP_REPORT_SUMMARY_CHARS, appendTaskStepReport } from "./workflows/task-step-reports.js";
export {
  BUILTIN_WORKFLOW_AGENT_BUNDLE_CONFIG,
  BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULTS,
  BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULT_LIST,
} from "./agents/workflow-role-agent-defaults.js";
export type { BuiltinWorkflowRole, WorkflowRoleAgentDefault } from "./agents/workflow-role-agent-defaults.js";
export {
  BUILTIN_MEMORY_AGENT_DEFAULT,
  BUILTIN_MEMORY_AGENT_FALLBACK_NAME,
  BUILTIN_MEMORY_AGENT_NAME,
  BUILTIN_MEMORY_AGENT_PROVENANCE_KEY,
} from "./agents/memory-agent-defaults.js";
export type { MemoryAgentDefault } from "./agents/memory-agent-defaults.js";
export {
  BranchWriteProvenanceError,
  resolveEntryPointBranchAssignment,
  sanitizeBranchSegment,
  derivePerTaskBranchName,
  deriveAutoTaskBranchName,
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
export { resolveUpdateAutomationSettings } from "./config/update-automation.js";
export {
  EXTERNALLY_MANAGED_UPDATES_ENV,
  EXTERNALLY_MANAGED_UPDATE_MESSAGE,
  resolveUpdatesExternallyManaged,
} from "./config/update-management.js";
/*
FNXC:SchemaDriftRepair 2026-11-23-02:35 (RUFU-821): the drift verdict and the repair plan are one
authority consumed by the CLI, the dashboard update surfaces, and the store-boot guard, so they ship
from the same barrel the update-management declaration already ships from. `STALE_BINARY_SCHEMA_CLASS`
intentionally stays out of every barrel - see its own note in postgres/schema-applier.ts.
*/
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
/*
FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821): the embedded cluster's on-disk coordinates are the
read-only half of the embedded feature - no `embedded-postgres` import, so unlike the lifecycle this IS
barrel-safe. `fn db schema` needs them to report drift on an embedded install without starting one.
*/
export { readEmbeddedClusterTarget } from "./postgres/embedded-coordinates.js";
export type { EmbeddedClusterTarget } from "./postgres/embedded-coordinates.js";
export { resolveRequiredCheckNames } from "./config/required-checks.js";
export { buildOperatorLanguageDirective } from "./config/operator-language.js";
export { mergeIngestedCheckStates } from "./config/ingested-checks.js";
export type { IngestedCheckState, IngestedCheckStateValue, MergeablePrCheck } from "./config/ingested-checks.js";
export { detectImageMimeFromBytes } from "./i18n/image-mime.js";
export type { DetectedImageMime } from "./i18n/image-mime.js";
export {
  computeSkillId,
  getSkillSettingState,
  normalizeStoredSkillPath,
  parseSkillId,
  resolvePluginSkillEnabled,
} from "./config/skill-settings.js";
export type { SkillSettingState, SkillSettingsScope } from "./config/skill-settings.js";
export {
  resolvePluginRootFromEntryPath,
  resolvePluginSkillBodyPath,
} from "./plugins/plugin-skill-paths.js";
export type { PluginSkillBodyPath } from "./plugins/plugin-skill-paths.js";
export { redactSecrets } from "./secrets/redact-secrets.js";
/*
FNXC:BearerTokenSink 2026-11-23-11:10 (RUFU-687):
Exported from every core surface, including `index.gate.ts`. The gate build resolves through
`index.gate.ts`, so an export added only to `index.ts` fails the merge gate rather than the dev build.
See secrets/redact-bearer-token.ts for why this scrub is narrower than `redactSecrets`.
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
The premise contract leaves this barrel as ONE predicate and ONE rule sentence, not as a grammar that each
consumer re-derives. `findPlanPremisesContractViolation` is what the release door, the planner-facing
grammar detector, and the publication integrity gate all call, so no two of them can disagree about what a
`- {json}` bullet is; `PLAN_PREMISES_BULLETS_ONLY_RULE` is the same sentence an author reads and the
refusal that rejects it quotes. `index.gate.ts` must mirror both names — the engine's spec-validation lane
reaches them through the gate slice.
*/
export { PLAN_PREMISE_KINDS, PLAN_PREMISES_CONTRACT_REASONS, PLAN_PREMISES_BULLETS_ONLY_RULE, findPlanPremisesContractViolation, parsePlanPremises } from "./planner/plan-premises.js";
export type { PlanPremise, PlanPremiseKind, PlanPremisesContractReason, PlanPremisesParseResult } from "./planner/plan-premises.js";
/*
FNXC:ArtifactMarkerGrammar 2026-12-13-07:06 (RUFU-1057):
Mirrored in index.gate.ts for the RUFU-453 gate-barrel reason: the engine's dangling checker and
premise-shape gate import this shared marker definition from `@fusion/core`, and under the gate bundle
that import resolves through index.gate.ts. A name present only here binds `undefined` inside the gate
and nothing ordinary catches it.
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
The named-cause probe is core-owned so every lock-attempt surface and the read-only census classify a
spec the same way; `specLockBindings` and `readTaskPlanPrompt` travel with it because a census that
derives bindings or reads the spec by another route can disagree with the real approval attempt.
Mirrored verbatim in `index.gate.ts`, which is the barrel the engine-core merge gate aliases.
*/
export { classifyCanonicalPlan, probeSpecLockReadiness, SPEC_LOCK_EXPECTED_HEADINGS } from "./planner/spec-lock-probe.js";
export type { SpecLockClassificationContext, SpecLockDisposition, SpecLockLockableVerdict, SpecLockProbeInput, SpecLockRecoveryOwner, SpecLockUnavailableVerdict, SpecLockVerdict } from "./planner/spec-lock-probe.js";
export { specLockBindings } from "./store.js";
export { readTaskPlanPrompt } from "./task-store/patchnode-plan-source.js";
/*
FNXC:PromptSpecIntegrity 2026-11-11-07:05 (RUFU-536):
The one-generation-per-section report and its publication refusal are exported from the root barrel so
EVERY producer of a durable PROMPT.md asks the same detector — the store boundary, the specification
hygiene writer, and the plan-mirror tool cannot each carry their own idea of a duplicate.
*/
export { assertPromptDocumentPublishable, inspectPromptDocument, isDuplicatedPromptSectionError, isPromptDocumentUnpublishableError, DuplicatedPromptSectionError, PromptDocumentUnpublishableError } from "./tasks/prompt-document-integrity.js";
export type { PromptDocumentIntegrityReport, PromptIntegrityIssue, PromptIntegrityIssueKind } from "./tasks/prompt-document-integrity.js";
/*
FNXC:StepSingleSource 2026-11-11-07:05 (RUFU-536):
The prompt-replacement step merge lives beside the parser it merges, not in the store, so the graph's
wholesale-replace runner and the store's status-preserving merge are two named contracts over one
parser instead of two copies of the same loop.
*/
export { mergeReDerivedSteps } from "./tasks/step-rederivation.js";
export type { StepReDerivationResult } from "./tasks/step-rederivation.js";
export type { DriftAlignment, DriftFinding, DriftFindingCategory, DriftFindingKind, DriftReport } from "./planner/drift-report.js";
export type { PlanApprovalMode } from "./planner/plan-approval.js";
export { isActiveNearDuplicateColumn, isNearDuplicateCanonicalInactive } from "./duplicates/near-duplicate-canonical.js";
export { resolveNearDuplicateCanonicalFlags } from "./duplicates/near-duplicate-canonical-flags.js";
export type { NearDuplicateCanonicalState } from "./duplicates/near-duplicate-canonical.js";
export { formatGitLabTrackedItemRef, isGitLabTrackingStale } from "./git/gitlab-tracking.js";
export * from "./planner/planner-intervention.js";
export {
  emitOverseerObservation,
  emitOverseerSteering,
  emitOverseerRecoveryAttempt,
  emitOverseerRetry,
  emitOverseerConfirmation,
  emitOverseerEscalation,
} from "./planner/planner-overseer-events.js";
export type { OverseerEventInput } from "./planner/planner-overseer-events.js";
/*
FNXC:PlannerOversight 2026-07-13-22:40:
Session-advisor (OMP advisor parity) vocabulary + emission guard. Pure
types/policy for severity-routed notes before they reach steering inject.
*/
export * from "./planner/overseer-advice.js";
export * from "./planner/overseer-emission-guard.js";
export * from "./tasks/frontend-ux-policy.js";
export * from "./tasks/terminal-failure-auto-recovery.js";
export * from "./tasks/original-description-policy.js";
export * from "./tasks/spec-header-policy.js";
export * from "./planner/planning-plan-md.js";
export * from "./tasks/file-scope-classification.js";
/*
FNXC:HeartbeatIdleBackoff 2026-10-31-23:54 (RUFU-268):
The idle-backoff ladder is shared by the scheduler that defers an idle agent's ticks and by every
heartbeat-freshness reader that must widen that agent's grace window by no more than the step it is
actually sitting at. Exported from the root barrel for the engine and from `types.ts` for the browser
leaf, so both packages consume one function rather than re-deriving the arithmetic.
*/
export * from "./heartbeat-idle-backoff.js";
export { MAX_TASK_LIST_TEXT_CHARS, clampTaskListText, formatTaskListText } from "./tasks/task-list-format.js";
/* FNXC:TaskListNarrowingHonesty 2026-12-15-01:20 (RUFU-1338): the search surfaces' own narrowing hint. */
export { TASK_SEARCH_TRUNCATION_HINT } from "./tasks/task-list-format.js";
/*
FNXC:TaskOwnershipRead 2026-12-18-19:46 (RUFU-1096):
One derived owner answer for every agent-facing task read. Exported from BOTH barrels: the
engine-core merge-gate project resolves @fusion/core through the reduced gate barrel, so a
one-barrel-only export binds `undefined` there (the recorded failure shapes are the
reviewer.test.ts TypeError and missing-export "is not a function" failures).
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
Exported so all three non-pi fn_task_list copies execute one pure narrowing helper instead of each
inventing its own; the engine tests import it from this barrel, so it must live here and in index.gate.ts.
*/
export { applyTaskListNarrowing } from "./tasks/task-list-filter.js";
export type { TaskListNarrowingOptions, TaskListNarrowingResult } from "./tasks/task-list-filter.js";
export { TASK_BOARD_READ_CAVEAT } from "./agent-tool-descriptions.js";
export { collectTaskCommentEntries, renderTaskCommentSection, resolveAdvertisedCommentIds, MAX_COMMENT_LOOKUP_IDS } from "./tasks/task-comment-read.js";
export type { TaskCommentEntry } from "./tasks/task-comment-read.js";
/*
FNXC:CommentPlannerContext 2026-12-17-18:36 (RUFU-1105):
The strict operator-comment predicate is exported from BOTH barrels: the engine-core merge-gate vitest
project resolves @fusion/core through index.gate.ts, so a one-barrel export is a TypeError inside
triage.ts, not a typecheck failure.
*/
export { OPERATOR_COMMENT_AUTHOR, isOperatorCommentAuthor, describeOperatorCommentAuthor } from "./tasks/comment-author.js";
export type { OperatorCommentAuthorClass } from "./tasks/comment-author.js";
/*
FNXC:GateEvidenceRead 2026-12-01-19:40 (RUFU-606):
The canonical bounded gate/merge evidence projection, exported beside RUFU-259's comment renderer for the
same reason: the four `fn_task_show` registrations and the CLI `fn task show` must print ONE projection,
not four opinions. Named (not `export *`) so a surface cannot accidentally pick up a different helper of
the module; `packages/core/src/tasks/task-gate-evidence.ts` owns the wording and the merge-key sourcing.
*/
export { projectTaskGateEvidence, renderTaskGateEvidenceSection, MAX_GATE_EVIDENCE_LINES } from "./tasks/task-gate-evidence.js";
export type { TaskGateEvidence, TaskGateEvidenceMergeFacts, TaskGateEvidenceRow } from "./tasks/task-gate-evidence.js";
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
The engine-core merge-gate vitest project resolves `@fusion/core` through the REDUCED `index.gate.ts`
barrel, so every export the comment-delivery family gains must be mirrored on BOTH barrels — a
one-barrel-only export binds `undefined` in the gate project. The intent type and the planning-role
predicate travel with the delivery seam; the re-entry module is the durable second half (status
write + episode) the host applies inline and the bounded sweep repairs.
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
A `paused` durable owner idles every card assigned to it, and no read surface could say why — the
pause-reason vocabulary lived dashboard-only, so the CLI and the agent tools each printed the raw code
or nothing at all. The vocabulary leaf and the Node-side projection are exported once from here so all
five surfaces (CLI show/list, both Pi tools, the engine tool) project one shape.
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
FNXC:AgentLaneState 2026-11-28-06:29 (RUFU-1224): the lane verdict leaf, exported beside the pause-reason
leaf it derives from. See `agents/agent-lane-state.ts` for why downness is `isAgentStateStopped` alone.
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
FNXC:AssignedAgentLaneDown 2026-11-28-10:40 (RUFU-1224): the card-side half of the same feature. Exported
from every barrel because three packages consume it: the stall derivation and the claim guard live in core,
the sweep that authors the episode lives in engine, and the notice id / episode shape must be the SAME
symbols there that the derivation reads here. A symbol missing from `index.gate.ts` resolves under vitest and
vanishes in the gate build, so the three exports below are kept in lock-step by hand and by that file's note.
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
export { MOCK_PROVIDER_ID } from "./ai/mock-provider-constants.js";
export type { MockProviderId, MockSessionPurpose } from "./ai/mock-provider-constants.js";
export { ZAI_PROVIDER_ID } from "./ai/zai-provider.js";
export {
  GROK_API_BASE_URL,
  GROK_CLI_PROVIDER_ID,
  XAI_PROVIDER_ID,
  hydrateGrokApiKeyFromUserSettings,
  isGrokApiKeyFusionVisible,
  projectPiXaiModelsToGrokCli,
} from "./ai/grok-provider.js";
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
/* FNXC:TaskVerificationRequest 2026-07-30-00:00: FN-8296 makes the persisted verification read model available to dashboard task and Command Center surfaces without exporting a subprocess runner. */
export type { TaskVerificationRequest, TaskVerificationResultSummary, TaskVerificationStatus, TaskVerificationProfile, TaskRecommendation, TaskRecommendationCategory, TaskRecommendationListItem, TaskRecommendationListPage } from "./types.js";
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
  FUSION_RUNTIME_SELF_AWARENESS,
} from "./agents/agent-prompts.js";
export {
  parseWorkflowIr,
  serializeWorkflowIr,
  stripApprovalBypassFlags,
  resolveCreationColumn,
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
  WorkflowAgentRole,
} from "./workflows/workflow-ir-types.js";
export {
  DEFAULT_MAX_REWORK_CYCLES,
  MAX_REWORK_CYCLES_CAP,
  ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS,
  resolveMaxReworkCycles,
  resolveOptionalStepRevisionBudget,
  classifyWorkflowAgentNode,
  isWorkflowAgentNodeForRole,
  isWorkflowAgentRole,
  isWorkflowReviewerNode,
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
export { BUILTIN_CODING_IDEAS_WORKFLOW_IR } from "./workflows/builtin-coding-ideas-workflow-ir.js";
export { BUILTIN_CODING_IDEAS_V2_WORKFLOW_IR } from "./workflows/builtin-coding-ideas-v2-workflow-ir.js";
export { PLAN_REVIEW_GROUP_ID } from "./workflows/builtin-plan-review-group.js";
/* FNXC:ReviewLaneDispatch 2026-09-09 (STAS-205): the dispatch sweep must tell a deliberate no-code-review card (bucket E1) from one whose review is simply missing. */
export { CODE_REVIEW_GROUP_ID } from "./workflows/builtin-code-review-group.js";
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
// RUFU-369: the review STATE predicates shared by the review-dispatch sweep and the heartbeat wake seam.
export { hasRecordedCodeReviewVerdict, carriesAuthoredReviewOutcome, hasCodeReviewWaiverCarrier, latestCodeReviewStepResult, isCodeReviewExcluded, hasNoCommitReviewExclusion, type WorkflowStepResultLike } from "./workflows/review-verdict-state.js";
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
export { deriveRequiredPreMergeStepIds, resolveRequiredPreMergeStepIds, resolvePreMergeGateForTask, classifyWorkflowGateReadFailure } from "./merge/required-pre-merge-steps.js";
export type { ResolvedPreMergeGate, WorkflowGateReadFailure, WorkflowGateReadFailureReader, WorkflowGateReadFailureKind } from "./merge/required-pre-merge-steps.js";
export { resolveStepReopenPolicy } from "./workflows/workflow-step-reopen-policy.js";
/* FNXC:ReviewLaneRecommendations 2026-08-26-07:34: shared with the engine so a review-lane projection is screened by the same rule as the store boundary. */
export { normalizeTaskRecommendations, parseRecommendationSnapshot, RECOMMENDATION_ID_MAX_LENGTH, RECOMMENDATION_TITLE_MAX_LENGTH, RECOMMENDATION_DESCRIPTION_MAX_LENGTH, RECOMMENDATION_SNAPSHOT_MAX_ENTRIES, RECOMMENDATION_SNAPSHOT_MAX_BYTES } from "./tasks/recommendation-validation.js";
export type { RecommendationSnapshotEntry } from "./tasks/recommendation-validation.js";
export type { StepReopenPolicy } from "./workflows/workflow-step-reopen-policy.js";
export {
  classifyMergeSweepAdmission,
  DEFAULT_MERGE_SWEEP_QUIESCENCE_MS,
} from "./merge/merge-sweep-admission.js";
export type {
  MergeRegionPosition,
  MergeSweepAdmission,
  MergeSweepAdmissionInput,
  MergeSweepAdmissionReason,
} from "./merge/merge-sweep-admission.js";
export {
  classifyWorkflowNodeMergeRegion,
  isMergeRegionNode,
  MERGE_REGION_ENTRY_NODE_KINDS,
} from "./workflows/workflow-merge-region.js";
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
  DEFAULT_MAX_POST_REVIEW_FIXES,
  DEFAULT_PLANNING_TIMEOUT_MS,
  DEFAULT_PLAN_REVIEW_REPLAN_CAP,
  DEFAULT_WORKFLOW_STEP_TIMEOUT_MS,
  DEFAULT_WORKFLOW_REVIEW_STEP_TIMEOUT_MS,
  DEFAULT_PLANNER_OVERSEER_EXECUTOR_STUCK_AFTER_MS,
  PLANNER_HEARTBEAT_PATROL_ENABLED_SETTING_ID,
  MEMORY_CONSOLIDATION_ENABLED_SETTING_ID,
  renderTriagePolicyPlaceholders,
} from "./workflows/builtin-workflow-settings.js";
/*
FNXC:WorkflowStepTimeoutLane 2026-11-18-02:25 (RUFU-684): the one lane vocabulary the executor's budget
decision, the `task:workflow-step-timeout` audit row and scripts/workflow-step-timeout-census.mjs share.
Exported from the package barrel so an operator script reaches it through the same staged-dist seam every
other core helper uses instead of re-spelling the classification.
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
/* FNXC:WorkflowResolvedColumns 2026-07-30-15:05: column-ROLE predicates, reachable from every
   package (the dashboard-app helper set is not importable from engine/core/cli). */
export {
  isIntakeColumnRole,
  isPreImplementationColumnRole,
  isHoldColumnRole,
  isWipColumnRole,
  isReviewColumnRole,
  isCompleteColumnRole,
  isTerminalColumnRole,
  isArchivedColumnRole,
  LEGACY_COMPLETE_COLUMN_ID,
  /* FNXC:WorkflowResolvedColumns 2026-11-04-10:05 (RUFU-469): the WIP legacy floor is a shared floor, not a
     local detail — `resolveTaskWipColumns` falls back to it and the overlap-wait release face refuses on it. */
  LEGACY_WIP_COLUMN_ID,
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
  /* FNXC:StepNameIntegrity 2026-11-18-14:23 (RUFU-625): the name-shape rule is one predicate consumed by
     the parser, the persist seam, the replay append and the operator audit. A missing export here keeps
     lint and build green while a caller grows its own copy (the FN-8651 trap). */
  classifyStepName,
  isStepNamePersistable,
  describeStepNameViolation,
  StepNameValidationError,
  stepIntegrityDriftWarning,
  /* FNXC:StepNameIntegrity 2026-11-19-19:34 (RUFU-625): the delta-scoped write guard is one rule shared by
     every step-list persist surface; a missing barrel export means a caller grows its own copy. */
  auditStepListIntegrity,
  /* FNXC:StepNameIntegrity 2026-11-20-16:29 (RUFU-625): the stored-list drift inventory is what the operator
     audit counts, so it crosses the barrel with its delta-scoped sibling. */
  auditStoredStepListIntegrity,
  describeStepIntegrityViolations,
  hasStepDuplicateProvenance,
  /* FNXC:StepNameIntegrity 2026-11-20-23:46 (RUFU-625): the ONE duplicate rule (provenance-marked rows plus
     the code-owned remediation verification gate) is shared by the write guard and the operator audit; a
     barrel that carries only the provenance half is how a remediation wave started reading as corruption. */
  isStepDuplicateJustified,
  /*
  FNXC:StepNameIntegrity 2026-12-04-07:10 (RUFU-625, code review P0):
  `isStepDuplicateJustified` delegates to this predicate, and `scripts/audit-step-drift.mjs` calls it directly
  to bucket the code-owned remediation verification gate separately from provenance-marked rows. The script
  resolves `core` as `await import(packages/core/dist/index.js)` (scripts/lib/backend-db.mjs), and an ESM
  re-export must name the symbol literally — `store.ts` carrying it is not enough because the root barrel has
  no `export *` from `./store.js` or `./tasks/step-parsers.js`. Measured consequence of the missing name here:
  the FIRST card with a non-empty stored `steps` array threw
  `TypeError: core.isRemediationVerificationGateStep is not a function`, so the report-only audit printed no
  report and `--apply` repaired nothing — and only the empty-`steps` cards, the ones needing no audit,
  survived. Lint, typecheck and build cannot see a dynamic property read in a `.mjs` script.
  */
  isRemediationVerificationGateStep,
  /* FNXC:StepDependencyValidation 2026-10-01-15:36 (upstream FN-9435): the engine validates parsed steps through the barrel, so the guard and its error type must be exported from the root barrel, not only from index.gate. */
  validateStepDependencies,
  StepDependencyValidationError,
  resolveAuthoredStepHeadingOffset,
  /* FNXC:StepDependencyValidation 2026-11-11-08:26 (RUFU-545): the frame resolver is the single
     authored-heading offset rule; consumers reach it through the barrels, and a missing export here
     keeps lint/typecheck/build green while the gate goes red (the FN-8651 trap). */
  resolveStepHeadingLabelFrame,
  PROMPT_STEP_PARSER_ID,
  /* FNXC:PlanArtifactIntegrity 2026-11-13-01:05 (RUFU-693): the step-requirement predicates are shared
     facts between triage, the plan-write tool and the parse node; a missing export here keeps lint and
     build green while the engine falls back to a local copy (the FN-8651 trap). */
  promptDeclaresNoCommitsExpected,
  promptLacksRequiredImplementationSteps,
  __resetStepParserRegistryForTests,
} from "./tasks/step-parsers.js";
export type {
  StepParser,
  StepHeadingMatch,
  StepParseResult,
  ParsedStep,
  StepParserRegistrationReason,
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
  CapacityRejectionFacts,
  TransitionRejection,
  TransitionRejectionCode,
  TransitionResult,
  TransitionPending,
} from "./tasks/transition-types.js";
export {
  TRANSITION_REJECTION_CODES,
  makeCapacityRejection,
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
  workflowPlansInColumn,
  workflowDeclaresColumnModel,
} from "./workflows/workflow-transitions.js";
export type { ColumnAdjacency } from "./workflows/workflow-transitions.js";
// ── U8: pre-evaluated plugin gate verdicts (KTD-2) ───────────────────────────
export {
  findWorkflowColumn,
  resolveColumnPluginGates,
} from "./plugins/plugin-gate-verdict.js";
export type { PluginGateVerdict, ColumnPluginGate } from "./plugins/plugin-gate-verdict.js";
// ── U6: workflow capacity (WIP) resolution shared by store + sweep ───────────
export { resolveColumnCapacity, resolveWipBudgetColumns, DEFAULT_WORKFLOW_POOL_ID, resolveCapacityPoolId, resolveWorktreeCapacityLimit, resolveMaxConcurrentSetting, resolveMaxPlanningConcurrencySetting, resolveEffectiveConcurrency, DEFAULT_MAX_CONCURRENT, DEFAULT_MAX_PLANNING_CONCURRENCY, DEFAULT_MAX_WORKTREES } from "./workflows/workflow-capacity.js";
/* FNXC:NodePlanningCapacity 2026-12-12-21:50 (RUFU-1446): per-node planning-cap ladder resolver. */
export { resolveNodePlanningCap, type NodePlanningCapResolution, type NodePlanningCapSource, type NodePlanningCapNodeInput } from "./workflows/node-planning-cap.js";
// FNXC:EventDrivenDispatch 2026-09-18-00:40: FN-519 advisory dispatch-wake signal (not a work queue).
export { createDispatchWakeSignal, resolveDispatchWakeProjectKey } from "./dispatch-wake.js";
export type {
  DispatchWakeEvent,
  DispatchWakeListener,
  DispatchWakeReason,
  DispatchWakeSignal,
  DispatchWakeTransport,
  CreateDispatchWakeSignalOptions,
} from "./dispatch-wake.js";
export { createWorkflowEventBus, getWorkflowEventBus, emitWorkflowLifecycleEvent, resetWorkflowEventBusForTesting } from "./workflow-events.js";
export { IMPLEMENTATION_EXITS } from "./types/workflow-events.js";
export type { ImplementationExit } from "./types/workflow-events.js";
export type { WorkflowEventBus, WorkflowEventSubscriber, WorkflowEventSubscription } from "./workflow-events.js";
export { findWorkflowEventShapeViolations, isIdsOnlyWorkflowEvent, MAX_ID_VALUE_LENGTH } from "./types/workflow-events.js";
export type { WorkflowLifecycleEvent, WorkflowLifecycleEventType, WorkflowLifecycleEventBase, TaskTransitionedEvent, NodeEnteredEvent, NodeCompletedEvent, RunSuspendedEvent, RunResumedEvent, WorkflowEventShapeViolation } from "./types/workflow-events.js";
export { columnsWithFlag, columnHasFlag, resolveReboundTarget, resolveDependencyReplanTarget, resolveContainedBackwardTarget, resolveCompleteColumn, resolveMergeOrchestrationColumn, resolveLifecycleColumns, resolveTaskLifecycleColumns, declaresAnyLifecycleTrait, resolveArchiveTargetForTask, resolveReboundTargetForTask, resolveContainedBackwardTargetForTask, resolveReviewColumns, resolveTerminalColumns, resolveWipTargetForTask, toTaskMoveLanes, implementationColumns, resolveTaskImplementationColumns, resolveTaskCompleteColumns, resolveTaskWipColumns, LIFECYCLE_FALLBACK_IMPLEMENTATION_COLUMNS } from "./workflows/workflow-lifecycle-traits.js";
export type { LifecycleColumns, TaskMoveLanes } from "./workflows/workflow-lifecycle-traits.js";
export { TaskLaneCache, type TaskLaneCacheOptions } from "./task-lane-cache.js";
export { resolveReviewLevelSteps, applyReviewLevelPreset } from "./tasks/review-level-preset.js";
export { countLiveTasks } from "./task-store/async/async-persistence.js";
export { resolveProjectColumnsForRoles, resolveArchivedLanes, resolveDeclaredArchivedLanes, REVIEW_ROLES, TERMINAL_ROLES, LEGACY_COLUMN_IDS_BY_ROLE, type ProjectLaneVocabularyStore, type ProjectLaneResolutionOptions } from "./project-lane-vocabulary.js";
export {
  LEGACY_STATUS_ADOPTION,
  resolveLegacyStatusAdoption,
  resolveReviewLevelBackfill,
  type LegacyAdoptionKind,
  type LegacyAdoptionAction,
  type ReviewLevelBackfillDecision,
  planLegacyAdoption,
  resolveOrphanedPendingStepResults,
  type LegacyAdoptionPlan,
  type LegacyAdoptionCandidate,
} from "./db/legacy-adoption.js";
export type { ColumnCapacity } from "./workflows/workflow-capacity.js";
// ── U5: workflow lifecycle reconciliation (switch / edit / delete) ───────────
export {
  OccupiedColumnsError,
  WorkflowSwitchRehomeFailedError,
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
  DuplicateWorkflowSelectionError,
  resolveDuplicateTargetWorkflowId,
} from "./task-store/duplicate-workflow-selection.js";
export type {
  DuplicateWorkflowSelectionRejection,
  DuplicateWorkflowSelectionResolution,
} from "./task-store/duplicate-workflow-selection.js";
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
  isBuiltinWorkflowToggleEligible,
  toggleEligibleBuiltinWorkflowIds,
  defaultEnabledBuiltinWorkflowIds,
  effectiveEnabledBuiltinWorkflowIds,
  validateEnabledBuiltinWorkflowIds,
  resolveEffectiveDefaultWorkflowId,
  DEFAULT_WORKFLOW_ID,
  resolveDefaultWorkflowIr,
} from "./workflows/builtin-workflows.js";
/*
FNXC:DefaultWorkflowWriteValidation 2026-10-14-23:58 (RUFU-391):
The write-side default-workflow predicate is exported as a free function, NOT as a new public TaskStore
method: `store.setDefaultWorkflowId()` already routes through it, and a second public entry point would
just split the write surface the gate exists to protect. Inventory/drift guards count public store
methods, so keeping it a module export leaves that census unchanged.
*/
export { validateProjectDefaultWorkflowRef } from "./task-store/workflow-ops.js";
export {
  COMPLETION_SUMMARY_NODE_ID,
  completionSummaryNode,
  isCompletionSummaryNode,
} from "./workflows/builtin-completion-summary-node.js";
export {
  resolveWorkflowIrForTask,
  resolveWorkflowIrForTaskWithProvenance,
  /*
  FNXC:WorkflowSelectionMemo 2026-12-17-17:40 (RUFU-889):
  The memo's test seam and its published counters ride the barrel so an engine-lane read-shape test
  can pin the memo off and prove the pass-view bound independently, instead of crediting a result to
  whichever bound happened to answer. Both are observability/test surfaces; production lanes never
  call the setter.
  */
  setSelectionMemoTtlMsForTests,
  selectionMemoStats,
  selectionMemoTtlMs,
  type ResolvedWorkflowIr,
  type WorkflowIrResolutionSource,
  resolveWorkflowIrById,
  resolveSeamPromptFromIr,
  resolvePlanningPromptFromIr,
  resolveTaskSeamPrompt,
  resolveTaskPlanningPrompt,
  prefetchWorkflowSelections,
  prefetchWorkflowIrs,
  createCachedWorkflowIrReader,
  hashWorkflowIr,
  computeWorkflowIrPin,
  detectWorkflowDrift,
  type WorkflowIrPin,
  type WorkflowDriftReason,
  EpochedWorkflowIrCache,
  EpochedWorkflowSelectionCache,
  type WorkflowIrResolverStore,
  type WorkflowSelectionCache,
  type WorkflowSelectionReadTally,
  type WorkflowDefinitionReadTally,
  type WorkflowSelection,
  createWorkflowResolutionPass,
  type WorkflowResolutionPass,
  type WorkflowResolutionPassOptions,
} from "./workflows/workflow-ir-resolver.js";
/*
FNXC:BoundedFanout 2026-11-29-19:45 (RUFU-588): A shared bounded fan-out helper. Exported explicitly (no
wildcard flows here) so a caller in `@fusion/dashboard` cannot silently depend on a symbol this package
never meant to publish.
*/
export { mapWithConcurrency } from "./workflows/map-with-concurrency.js";
export {
  classifyLifecycleRole,
  classifyLifecycleDirection,
  evaluateForbiddenLifecyclePath,
  isSanctionedEngineBackwardMove,
  ENGINE_BACKWARD_MOVE_REASONS,
  LIFECYCLE_ROLE_RANK,
  type LifecycleRole,
  type LifecycleDirection,
  type ForbiddenLifecyclePath,
  type EngineBackwardMoveReason,
} from "./workflows/workflow-lifecycle-direction.js";
export { isReviewGateNode, clampReviewGateEntry, type ReviewGateEntryClamp } from "./workflows/workflow-review-gate-entry.js";
export {
  type TransitionColumnFacts,
  type CapacityFacts,
  type TransitionInvariantInput,
  type TransitionPolicyDecision,
  evaluateTransitionInvariants,
  evaluateMergeBlockerPostcondition,
  evaluateTerminalReentryPostcondition,
  evaluateLifecycleDirectionPostcondition,
  evaluateCapacityRejection,
  isWipColumn,
  isTerminalColumn,
  isCompleteColumn,
  isHoldColumn,
  isHoldToWipBoundary,
  isOperatorInitiatedMoveSource,
} from "./workflows/workflow-transition-policy.js";
/*
FNXC:CompleteColumnGateEvidence 2026-10-11-19:35 (RUFU-406): The complete-column gate-evidence seam is
exported for its tests and for the surfaces that name the silent gates; the refusal itself fires at the
shared move seam, so no caller re-implements it.
*/
export {
  classifyEmptyRequiredPreMergeSet,
  classifyPreMergeGateEvidence,
  CompleteColumnGateEvidenceRejectionError,
  describeCompleteColumnGateFindings,
  findLatestWorkflowStepResult,
  resolveCompleteColumnGateEvidence,
  type CompleteColumnEmptyReason,
  type CompleteColumnGateEvidence,
  type CompleteColumnGateEvidenceState,
  type CompleteColumnGateFinding,
  type CompleteColumnGateLane,
  type CompleteColumnGateTask,
} from "./workflows/complete-column-gate-evidence.js";
export {
  TASK_COMMENT_ORIGINS,
  OPERATOR_COMMENT_ORIGINS,
  isOperatorAuthenticatedCommentOrigin,
  resolveTaskCommentOrigin,
} from "./types/task/task-log.js";
export type { TaskCommentOrigin } from "./types/task/task-log.js";
/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
The outside-workflow closure vocabulary is exported for the move seam that authors it, the surfaces that
render its marker, and the tests that pin its fail-closed validation. Not mirrored into
`index.gate.ts`: the curated `engine-core` gate files reach the gate-evidence classifier transitively but
never this module directly, matching how its sibling `complete-column-gate-evidence` is already handled.
*/
export {
  CLOSURE_PROVED_VERDICTS,
  CLOSURE_REFUSAL_CODE_BY_VERDICT,
  CLOSURE_REFUSING_VERDICTS,
  describeOutsideWorkflowClosureRefusal,
  isOutsideWorkflowClosure,
  OUTSIDE_WORKFLOW_CLOSURE_KEY,
  OUTSIDE_WORKFLOW_CLOSURE_KINDS,
  readOutsideWorkflowClosure,
  refusingProofVerdicts,
  type ClosureLegVerdict,
  type OutsideWorkflowClosureActor,
  type OutsideWorkflowClosureActorKind,
  type OutsideWorkflowClosureAuthorization,
  type OutsideWorkflowClosureDeliveryEvidence,
  type OutsideWorkflowClosureDeliveryProof,
  type OutsideWorkflowClosureDeliveryTier,
  type OutsideWorkflowClosureKind,
  type OutsideWorkflowClosureLegProof,
  type OutsideWorkflowClosureRecord,
  type OutsideWorkflowClosureRefusalCode,
} from "./workflows/closure-disposition.js";
/*
FNXC:OutsideWorkflowClosure 2026-12-19-22:48 (RUFU-1279):
The pure three-tier delivery-proof ladder. Exported for the store seam that wires it into the closure
ladder and for the tests that pin the fail-closed table. Not mirrored into `index.gate.ts` — it carries
no outside-workflow closure family today and the engine lane needs none.
*/
export {
  closureMessageAttributesTask,
  evaluateOutsideWorkflowDeliveryProof,
  type ClosureDeliveryMissingFact,
  type ClosureDeliveryObservation,
  type ClosureDeliveryVerdict,
} from "./merge/closure-delivery-proof.js";
/*
FNXC:OutsideWorkflowClosure 2026-11-28-15:11 (RUFU-1144):
The checkout proof is exported for the store seam that runs its bounded git probe and for the tests
that pin the refusal precedence. Pure over observations: no reader of this module may skip the
ownership step and hand the classifier a `commitsAhead` measured at a leg that is not its own repo.
*/
export {
  classifyClosureLeg,
  evaluateOutsideWorkflowClosureProof,
  type ClosureLegObservation,
  type ClosureLegOwnership,
  type ClosureProofInput,
  type ClosureProofResult,
  type ClosureProofSurface,
  type ClosureUnresolvedMember,
} from "./merge/closure-worktree-proof.js";
/*
FNXC:OutsideWorkflowClosure 2026-11-30-08:12 (RUFU-1144):
The store seam is exported for the surfaces that carry a closure — the CLI verb, the dashboard route, and
the pi-extension tool. None of them may construct a record or forward the move option: the seam owns the
validation ladder, the checkout measurement, and the single write, so a surface that skipped it could
author a discharge the card never earned. The refusal shape is a returned discriminated union rather than
a thrown string precisely so every surface prints ONE deterministic sentence and writes ONE audit row.
*/
export {
  closeTaskOutsideWorkflowImpl,
  describeDeliveryEvidence,
  type CloseTaskOutsideWorkflowInput,
  type CloseTaskOutsideWorkflowResult,
} from "./task-store/closure-ops.js";
/*
FNXC:CompleteLaneBoundary 2026-11-08-13:36 (RUFU-349):
The authoring rule and its sentence are exported so the runtime boundary can repeat the SAME advice an
operator sees at save time. A refusal that names only the symptom ("not allowed here") sends the operator
to the board to redraw a graph that was never the problem; naming the rule points at the node to move.
*/
export {
  COMPLETE_COLUMN_POST_MERGE_RULE,
  POST_MERGE_COMPLETE_COLUMN_RULE_CODE,
  PostMergeCompleteColumnAuthoringError,
  assertPostMergeNodesNotInCompleteColumn,
  describePostMergeCompleteColumnViolations,
  findPostMergeNodesInCompleteColumn,
  type PostMergeCompleteColumnHit,
} from "./workflows/complete-column-post-merge-authoring.js";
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
export {
  decidePlannerRecovery,
  PLANNER_RECOVERY_MAX_ATTEMPTS,
  type PlannerRecoveryActionKind,
  type PlannerRecoveryWatchedStage,
  type PlannerRecoveryObservationSignal,
  type PlannerRecoverySourceLink,
  type PlannerRecoveryObservation,
  type PlannerRecoveryAttemptState,
  type PlannerRecoveryDecision,
  type DecidePlannerRecoveryInput,
} from "./planner/planner-recovery.js";
export {
  deriveSteeringReasonClass,
  deriveSteeringSignature,
  evaluatePlannerSteeringEpisode,
  applyPlannerSteeringDelivery,
  withPlannerSteeringNotice,
  asPlannerSteeringEpisode,
  PLANNER_STEERING_TRACKED_SIGNATURES,
  type PlannerSteeringEpisodeVerdict,
  type PlannerSteeringEpisodeBasis,
  type PlannerSteeringEpisodeEvaluation,
  type EvaluatePlannerSteeringEpisodeInput,
  type ApplyPlannerSteeringDeliveryInput,
} from "./planner/planner-steering-episode.js";
export {
  PLANNER_OVERSEER_STATES,
  derivePlannerOverseerState,
  type PlannerOverseerState,
  type PlannerOverseerRuntimeSnapshot,
  type DerivePlannerOverseerStateInput,
} from "./planner/planner-overseer-state.js";
export {
  classifyPlannerActionSideEffect,
  requiresPlannerConfirmation,
  type PlannerActionSideEffectClass,
  type PlannerConfirmationRequest,
  type ClassifyPlannerActionSideEffectInput,
} from "./planner/planner-confirmation.js";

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
  resolveResetDescription,
  resetTaskPublicationImpl,
} from "./task-store/reset-lifecycle.js";
export { writePromptFileAtomic, promptByteLength, isPromptWriteIntegrityError, PromptWriteIntegrityError, isPromptShrinkRejectedError, PromptShrinkRejectedError, isMaterialPromptShrink, largestPriorPromptBytes, assertNoAuthoritativePromptShrink, PROMPT_SHRINK_MIN_PRIOR_BYTES, PROMPT_SHRINK_MIN_RATIO } from "./task-store/prompt-file.js";
// RUFU-204: the one shared task-id validator guarding every agent-log read against a path-shaped target.
export { assertAgentLogTaskId } from "./task-store/task-artifacts-ops.js";
/*
FNXC:WorkItemClaimReadLiveness 2026-11-28-07:40 (RUFU-1222 clause 6):
ONE exported claim-lapse decision, consumed as SQL where the read is SQL and as a row predicate where the
consumer holds rows. Windows are parameters: core holds no lease policy, so the engine's
`workflows/claim-liveness.ts` stays the only place the numbers live.
*/
// FNXC:TaskContinuationSlotScope 2026-12-03-11:02 (RUFU-1315): one kind-and-state slot predicate for
// every consumer that asks whether a task already has a live continuation. It sits ABOVE the statement,
// not inside the braces: the barrel-parity scanner (`gate-barrel-run-audit-parity.test.ts`) splits the
// export list on commas and keeps each token verbatim, so a comment inside the braces becomes part of the
// captured symbol name and the two barrels can never compare equal.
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
// RUFU-750: the one `## Dependencies` projection decision, shared by the store parser and the triage finalizer.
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
The verification-leg record is the durable "this card has a process running here, under this pid"
object both the single-flight claim and every reclaim fence read. Exported from the FULL barrel and
the reduced gate barrel together — the two barrels have drifted before, and the engine-core gate lane
resolves @fusion/core through the gate barrel.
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
  ACTIVE_MERGE_PIPELINE_STATUSES,
  isActiveMergeStatus,
} from "./merge/active-merge-status.js";
/*
FNXC:ForkedProductLine 2026-11-21-23:25 (RUFU-564):
Upstream's two archive seams, re-adopted verbatim with the archived lifecycle role. The disposer pair is
the store-keyed DI seam core needs because it cannot import the engine's worktree backend; the liveness
module is the fail-closed durable-row check that an executor-less archive process can actually evaluate
(it has no in-session registry to consult).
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
  decideArchiveLiveness,
  resolveArchiveLivenessWipLanes,
  evaluateArchiveTaskLiveness,
  describeArchiveLiveness,
  TaskIsLiveError,
  LiveTaskWorktreeRemovalRefusedError,
  type ArchiveLivenessReason,
  type ArchiveLivenessVerdict,
} from "./tasks/task-archive-liveness.js";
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
// FNXC:AgentLogDetailSpill 2026-11-06-00:46 (RUFU-340): the out-of-line detail spill is storage, so every
// producer lane and every read surface shares these helpers rather than re-implementing a second copy of a
// rule that must agree across sinks (per-sink producer directories, one redaction, one resolver).
export {
  AGENT_LOG_DETAIL_SPILL_DIR,
  AGENT_LOG_SPILL_FAMILY_RUN,
  AGENT_LOG_SPILL_FAMILY_TASK,
  agentLogRunSpillDir,
  agentLogSpillBaseFromAgentsDir,
  agentLogSpillBaseFromTaskDir,
  agentLogSpillDigest,
  agentLogSpillPoolRoot,
  agentLogSpillReferrerLog,
  agentLogTaskProducerDir,
  agentLogTaskSpillDir,
  isAgentLogSpillBodyFileName,
  isAgentLogSpillPartialFileName,
  isAgentLogToolDetailType,
  listAgentLogSpillProducerDirs,
  resolveAgentLogDetailForRead,
  resolveAgentLogDetailsForRead,
  spillAgentLogDetail,
} from "./agents/agent-log-detail-spill.js";
// FNXC:AgentLogDetailSpill 2026-11-06-00:46 (RUFU-340): the run-log file name is part of the spill referrer
// algebra, so reclamation and the store must not hold two spellings of it.
export { agentRunLogFileName } from "./agents/agent-log-constants.js";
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
  isAgentAuditOnly,
  canAgentReceiveImplementationTasks,
  isWorkflowPrincipalEligible,
  hasWorkflowRoleCapability,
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
  PATCHNODE_RECONCILE_TTL_MS,
  SELF_DEFEATING_OPERATION_VERBS,
  detectSelfDefeatingDependency,
  detectDependencyCycle,
  SelfDefeatingDependencyError,
  SelfSpawnedDependencyError,
  detectSelfSpawnedDependency,
  DependencyCycleError,
  TaskDeletedError,
  // FNXC:TaskLookup404 2026-07-26-11:20: typed task-miss signal + guard so API
  // boundaries can return 404 instead of 500 for an unknown task id.
  TaskNotFoundError,
  isTaskNotFoundError,
  /*
  FNXC:IntakeHygiene 2026-12-07-20:38 (RUFU-313):
  Typed delete refusals exported so the engine's intake-TTL sweep can catch-and-defer the two
  shapes that prove the card still participates in the graph (dependents, lineage children)
  instead of matching error prose.
  */
  TaskHasDependentsError,
  TaskHasLineageChildrenError,
  TombstonedTaskResurrectionError,
  // FNXC:TombstonePurgeAudit 2026-09-23-21:28: typed refusal when the tombstone purge's
  // mandatory audit row cannot land, i.e. the row was preserved rather than removed.
  TombstonePurgeUnauditedError,
  MergeQueueTaskNotFoundError,
  MergeQueueInvalidColumnError,
  MergeQueueLeaseOwnershipError,
  InvalidMergeQueueLeaseDurationError,
  HandoffInvariantViolationError,
  TransitionRejectionError,
  type LegacyAutoMergeStampReconcileResult,
  // FNXC:VanishedTaskDetection 2026-09-23-21:28: the orphan re-import window, exported so the
  // engine-side vanished-artifact detector classifies against the same bound the sweep enforces.
  RECONCILE_ORPHAN_TASK_DIR_MAX_AGE_MS,
  type MoveTaskOptions,
  // FNXC:AssigneeTransferAtomicity 2026-09-21-20:36 (RUFU-260): typed ownership-transfer event.
  type TaskAssigneeChangedEvent,
} from "./store.js";
/*
FNXC:ForkedProductLine 2026-12-02-06:20 (RUFU-564):
Re-adopted with the rest of the archive write path. The claim this replaced said these three types
were "deliberately absent" because `archiveTaskImpl`/`archiveAllDoneImpl` "exist nowhere" on this
line. That was the fork's misreading of upstream's archive HARDENING (FN-9187) as an upstream removal
(commit d3204c1eeb, not an ancestor of origin/main), and it was already false when written down again
after the bulk methods landed. They are re-exported here because the operator surfaces that consume
the bulk sweep — the dashboard's "Archive all done" action and the CLI — must name the `{ archived,
skipped }` shape the store returns, and a caller that redeclares it drifts from the store silently.
Upstream exports the same three from this barrel (via `store.js`); this line declares them in
`task-store/task-artifacts-ops.js` with the implementations, so that is the module re-exported from.
*/
export type {
  ArchiveAllDoneResult,
  ArchiveAllDoneSkip,
  ArchiveAllDoneSkipReason,
} from "./task-store/task-artifacts-ops.js";
/*
FNXC:ForkedProductLine 2026-12-02-06:24 (RUFU-564):
`ArchiveSortMode` is the archived lane's own two orders (FN-509 deleted the board-wide selectable
sort but left History's navigation intact). It joins the barrel because `GET /tasks/archived` is the
lane's server-paginated read and its caller must validate the same closed pair the store accepts;
a second literal union in the dashboard would drift the moment a third order lands.
*/
export type { ArchiveSortMode } from "./async-stores/async-archive-db.js";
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
  type ExplicitDuplicateMarker,
  type ExplicitDuplicateMarkerResolution,
  type ExplicitDuplicateMarkerSource,
  isDuplicateRedirectOnlyPrompt,
  nonExecutableDuplicateRedirectReason,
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
FNXC:RemediationGrowth 2026-11-23-03:50 (RUFU-865 Step 3): the non-recursive remediation composition
vocabulary is exported from BOTH barrels. `index-exports.test.ts` only guards duplicate names, so a name
missing from the gate barrel fails silently as an engine import error rather than a red barrel test.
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
FNXC:ReviewRemediation 2026-11-18-01:26 (RUFU-516): the episode-provenanced sibling joined BOTH
barrels, because the engine guard sites and the gate lane must resolve one predicate. An omission
here is a TypeError in whichever lane imports it.
*/
/*
FNXC:StepRoleVocabulary 2026-11-18-14:53 (RUFU-659): the ONE step-role vocabulary, mirrored into BOTH
barrels — the engine-core gate project resolves `@fusion/core` through index.gate.ts, so an omission there
makes every zero-diff finalize lane TypeError. Same named list in both files.
*/
export {
  isVerificationRoleStep,
  normalizeStepName,
  resolveStepRole,
  type StepRole,
} from "./tasks/step-role.js";
/*
FNXC:ReviewRevisionWait 2026-09-29-14:12 (RUFU-280): the authored-REVISE-with-pending-remediation predicate, exported beside the remediation helpers it consumes so the narrow-vs-broad predicate pair stays adjacent.
FNXC:ReviewRevisionWaitHorizon 2026-11-05-18:05 (RUFU-447): the defer horizon is exported because it is the bound a reader needs to interpret the predicate's absence — without it, "this card stopped being deferred" is unanswerable. Same named list in BOTH barrels.
*/
export { isAwaitingReviewRevision, findAwaitingReviewRevisionGate, AWAITING_REVIEW_REVISION_STALL_REASON, REVIEW_REVISION_PARK_DEFER_HORIZON_MS } from "./tasks/review-revision-wait.js";
export type { ReviewRevisionWaitSubject, ReviewRevisionWaitOptions } from "./tasks/review-revision-wait.js";
export type { AppendRemediationStepsOptions, AppendRemediationStepsResult } from "./task-store/remediation-step-ops.js";
export { evaluateNoCommitsNoOpFinalize, WORKTREE_CONTENT_UNPROVEN_REASON } from "./merge/no-commits-finalize-guard.js";
/* FNXC:ZeroCommitLandingProof 2026-09-25-11:17 (RUFU-274): the shared durable landing-proof predicate every finalization lane must consult before reporting a zero-commit card done. */
export { evaluateZeroCommitLandingProof, hasDurableLandingProof, classifyCommitFreeWorkspaceDelivery, /* FNXC:ZeroCommitWorkspaceDelivery 2026-11-14-02:05 (RUFU-599): exported so the engine land lane's sentence and the core guard's match are pinned from one test; core cannot import engine, so the prefix is a declared twin, not a second implementation. */ COMMIT_FREE_DELIVERY_REASON_PREFIX, worktreeContentCounts, CLEAN_WORKTREE_CONTENT, describeUncommittedWorkRefusal, isUncommittedWorkHold, getUncommittedWorkHoldBlocker, CONTENT_UNVERIFIABLE_REFUSAL, isZeroCommitWorkspaceLandPark, isWorkspacePartialLandParkError, hasZeroCommitDeliveryAuthorization, /* FNXC:ZeroCommitEmptyInputContentProof 2026-11-03-19:15 (RUFU-384): the core-side mirror of the engine's empty-review-input marker is exported so the equality can be pinned from a package that sees both; `@fusion/core` cannot import `@fusion/engine`, so the mirror itself is unavoidable. */ CORE_EMPTY_REVIEW_INPUT_FINGERPRINT, /* FNXC:ZeroCommitEmptyInputContentProof 2026-11-03-18:50 (RUFU-384, code-review P0): the second core-side mirror of this change — the ONE `unavailable` diff reason the zero-commit waiver may read. Exported for the same reason as the marker above: the engine produces it inline in `probeReviewDiffFingerprint`, so the spelling can only be pinned from a package that sees both. */ CORE_MISSING_CHECKOUT_DIFF_REASON, WORKSPACE_PARTIAL_LAND_UNRECOVERABLE_PREFIX, WORKSPACE_PARTIAL_LAND_EVIDENCE_UNAVAILABLE_PREFIX } from "./merge/zero-commit-landing-proof.js";
export type { WorktreeContentState, WorktreeContentClassification, LandingProof, LandingProofKind, DurableLandingProofVerdict, CommitFreeWorkspaceDeliveryRecord, ZeroCommitLandingProofInput, ZeroCommitLandingProofVerdict, LegitimateNoOpBasis, UncommittedWorkRefusalCode } from "./merge/zero-commit-landing-proof.js";
export { evaluateDefaultBranchLandingProof, describeDefaultBranchLandingRefusal, isFusionTaskBranchRefName, isPrInfoLandingVehicleOpen, LANDING_PROOF_UNPROVEN_ERROR_PREFIX, LANDING_PROOF_REFUSAL_CODES, LANDING_PROOF_DEFERRAL_REASONS } from "./merge/default-branch-landing-proof.js";
export { measureDefaultBranchLandingProofWithRunner, createArgvGitLandingRunner, LANDING_PROBE_GIT_TIMEOUT_MS, LANDING_PROBE_GIT_MAX_BUFFER } from "./merge/default-branch-landing-proof-probe.js";
export type { LandingProofGitRunner, DefaultBranchLandingProofProbeInput, DefaultBranchLandingProofObservation, ArgvGitLandingRunnerOptions } from "./merge/default-branch-landing-proof-probe.js";
export type { DefaultBranchLandingProofInput, DefaultBranchLandingProofVerdict, DefaultBranchProofKind, IntegrationAncestryOutcome, PatchEquivalenceOutcome, LandingProofRefusalCode, LandingProofDeferralReason } from "./merge/default-branch-landing-proof.js";
export { resolveTaskLandingPrVehicleOpen, type LandingPrVehicleReader } from "./merge/landing-pr-vehicle.js";
export type { NoCommitsNoOpFinalizeEvaluation, NoCommitsNoOpFinalizeEvidence, NoCommitsDeliveryUnproven } from "./merge/no-commits-finalize-guard.js";
export { evaluateCompletedPromotionFailureProvenance, CLEAN_COMPLETION_MARKERS, MAX_LOG_SCAN } from "./merge/completed-promotion-failure-provenance.js";
export type { CompletedPromotionFailureProvenanceEvaluation } from "./merge/completed-promotion-failure-provenance.js";
export {
  buildStepLedgerReopenLog,
  evaluateStepLedgerSeal,
  STEP_LEDGER_REFUSAL_MARKER_PREFIX,
  STEP_LEDGER_REENTRY_MARKERS,
  STEP_LEDGER_REOPEN_MARKER_PREFIX,
} from "./task-store/step-ledger-seal.js";
export type { StepLedgerSealEvaluation } from "./task-store/step-ledger-seal.js";
export { evaluateSkipBypassTaint } from "./merge/skip-bypass-taint-guard.js";
export type { SkipBypassTaintEvaluation } from "./merge/skip-bypass-taint-guard.js";
/*
FNXC:PrMergeability 2026-10-12-03:20:
RUFU-471 exposes the PR mergeability classifier through the package root so the
`fn pr mergeability` CLI seam consumes the same authority the engine would, without
reaching into a deep path. Named exports (not `export *`) per the package convention.
*/
export {
  PR_MERGEABILITY_GH_FIELDS,
  PR_MERGEABILITY_GH_JSON_FIELDS,
  PrMergeabilityFetchError,
  isPrMergeabilityConflict,
  classifyPrMergeability,
  buildPrMergeabilityReport,
  formatPrMergeabilityReport,
  requireMergeabilityRepo,
  requireMergeabilityPrNumber,
  prMergeabilityViewArgs,
  prMergeabilityListArgs,
  normalizePrMergeabilityRecord,
  fetchPrMergeabilityRecords,
  mergeTreeHeadRefCandidates,
  mergeTreeBaseRefCandidates,
  parseMergeTreeOutput,
  createMergeTreeProbe,
} from "./merge/pr-mergeability.js";
export type { PrMergeabilityRecord, MergeTreeVerdict, MergeTreeProbeStatus, MergeTreeUnavailableReason, PrMergeabilityConflict, PrMergeabilityDisagreement, PrMergeabilityClassification, PrMergeabilityReport, GhJsonRunner, MergeTreeGitRunner } from "./merge/pr-mergeability.js";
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
/*
FNXC:OperatorWaiverSurface 2026-11-14-04:25 (RUFU-599 code-review sweep of the typecheck gate):
The waiver TARGET is a server verdict, not a client guess, and the surfaces that render it — the card's
Bypass/Waive affordance and the Retry refusal copy — have to name the same three kinds the store resolves,
or the board tells a friendlier story than the API does. `types.ts` already re-exported both names and
`Task["reviewBypass"]` has named the interface since RUFU-179, but the package entry listed neither, so a
dashboard source file that imported the kind union failed `tsc` while a test file in the same directory
silently did not. Exporting them here makes the rendered vocabulary and the deciding rules one surface.
*/
export type { ReviewBypassDecision, ReviewBypassDecline, ReviewBypassDeclineReason, ReviewBypassTarget, ReviewBypassTargetKind } from "./types.js";
// FNXC:VanishedTaskDetection 2026-09-23-21:28: presence shape (live / tombstone / archive).
export type { TaskIdPresence } from "./task-store/task-id-integrity.js";
/*
FNXC:VanishedTaskDetection 2026-09-24-00:12:
The vanished-work taxonomy lives in core as a pure module so the read authority (row presence) and
the verdict (which reason an orphan directory earns) cannot drift apart, and so the classifier is
unit-testable without a database. The engine sweep imports these five symbols and nothing else.
*/
export {
  classifyVanishedTaskDir,
  buildVanishedTaskNotice,
  buildVanishedTaskNoticeTitle,
  taskBranchRefFor,
  hasApprovedReviewGate,
  vanishedFindingRequiresOperatorNotice,
  type VanishedTaskGateRow,
  type VanishedTaskDirInput,
  type VanishedTaskDirReason,
  type VanishedTaskFinding,
  type VanishedTaskRowPresence,
  type VanishedTaskSalvage,
} from "./task-store/vanished-task-detection.js";
export type { ListTasksOptions } from "./task-store/reads.js";
/*
FNXC:TaskLifecycleProjection 2026-11-13-00:37 (RUFU-583):
The lifecycle projection is the read-side contract of `GET /api/tasks`, `GET /api/tasks/page`, and
`GET /api/tasks/:id`, so every consumer names the SAME derivation rather than re-deciding what a
missing `deletedAt` means. Exported from BOTH barrels so they stay in parity (gate-barrel rule).
*/
export { deriveTaskLifecycle, withTaskLifecycle, withTaskLifecycleAll, readTaskLifecycle, TASK_LIFECYCLE_FIELD } from "./task-store/lifecycle-projection.js";
export type { TaskLifecycleState } from "./task-store/lifecycle-projection.js";
/* FNXC:ListReadFieldDeclaration 2026-10-25-23:31 (RUFU-627): `ListTasksOptions.fields` is typed by a closed union
   owned by the projection site, and a type that is not exported cannot be named by a caller that wants a
   shared constant array, only written inline. Exported from BOTH barrels so they stay in parity. */
export type { TaskListReadField, TaskPresenceRow } from "./task-store/async/async-persistence.js";
/*
FNXC:TaskLogProjections 2026-11-20-22:05 (RUFU-636):
`scripts/census-log-recent-sufficiency.mjs` reaches the shipped sufficiency decision and the side-table
read seam through core's barrel, because that barrel is the only entry point a repo-root script has
(`@fusion/core` is not resolvable from `scripts/` — see `scripts/lib/backend-db.mjs`). A census that
re-spelled the envelope pick, the version rule, or the four ground-truth proofs beside the shipped ones
would be a second authority over the same rows, which is the drift this card exists to remove. Neither
module adds weight to either barrel's import closure: both are already reached through `reads.ts`.
*/
export {
  /*
  FNXC:TaskLogProjections 2026-12-16-20:20 (RUFU-635): the marker-text constants live in the projection
  module and are exported from BOTH barrels so the writer, the projection and every reader (engine sweeps,
  tests) cite ONE source. A re-spelled prefix in a sweep is a dedup key that silently diverges.
  */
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
  // FNXC:PostCommitReadHonesty 2026-12-18-04:55 (RUFU-1005): the tolerant post-commit read seam
  // and its Task carrier. CLI-side consumers only — the engine-core gate closure does not reach
  // them, so they are deliberately NOT mirrored into index.gate.ts (measured, not habitual).
  hydrateTaskLogEntriesTolerant,
  readTaskLogEntriesTolerant,
  attachTaskLogReadDegradation,
  readTaskLogReadDegradation,
} from "./task-store/task-log-entries.js";
export type {
  TaskLogMarkerSignalStatus,
  TaskLogMarkerSignals,
  TaskLogRollupRow,
  TaskLogReadDegradation,
  TaskLogReadResult,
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
The domain barrel's wildcard does NOT surface symbols onto `@fusion/core`, so the pure
marker-clear contract needs its own explicit export here AND in index.gate.ts (the reduced
merge-gate barrel): pnpm test:gate resolves @fusion/core through the gate barrel, and triage.ts /
self-healing.ts are in that lane, where an omission is a runtime undefined TypeError, not a type error.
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
export { aggregateAgentTokenUsage, aggregateTaskTokenTotalsByAgentLink, aggregateTaskTokenTotalsByAgentLinkAsync } from "./agents/agent-token-usage.js";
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
/*
 * FNXC:LaneTelemetry 2026-11-04-05:09:
 * The LLM-telemetry reader ships next to the token analytics it must NEVER be summed with: it reads
 * only `usage_events`, and its own test scans its imports to keep `tasks.token_usage` and
 * `chat_token_usage` out of it.
 */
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
export { aggregateGitlabIssueAnalytics } from "./board/gitlab-issue-analytics.js";
export type {
  GitlabIssueAnalytics,
  GitlabIssueAnalyticsQuery,
  GitlabIssueDailyPoint,
  GitlabIssueProjectBreakdown,
  GitlabResolvedIssue,
} from "./board/gitlab-issue-analytics.js";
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
export {
  detectTaskIdIntegrityAnomalies,
  /*
  FNXC:TaskIdIntegrityCanary 2026-10-18-22:31 (RUFU-333):
  The shared integrity vocabulary is exported from the module that DEFINES it, so every arm resolves
  one binding. `TaskIdIntegrityMeasurementError` is the failure class RUFU-301 shipped on the async
  PostgreSQL arm; it was root-exported from the postgres barrel, which left the sync arm importing
  nothing — a documented reason that arm stayed fail-open. The class now lives here and the
  `@fusion/core/postgres` path resolves it through a re-export, so the shipped import path is unchanged
  while both arms throw the SAME class object: each surface catches it by identity, so a second class of
  the same name would type-check and silently make every `instanceof` guard on the other arm's error false.
  `TASK_ID_INTEGRITY_NOT_MEASURED` is exported as a value because its OBJECT IDENTITY is the contract —
  consumers distinguish "never measured" from "measured and failed" by comparison, not by parsing prose.
  */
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
  REVIEW_STRANDING_PARK_PAUSE_REASON,
  STUCK_LOOP_EXHAUSTED_PAUSE_REASON,
  buildAutoPauseClearPatch,
  buildManualRetryResetPatch,
  buildManualRetryResetPatchIfCurrent,
} from "./tasks/manual-retry-reset.js";
/*
FNXC:GateReseedAbsoluteFloor 2026-12-05-23:57 (RUFU-958):
The durable absolute floor for the unrun-pre-merge-gate re-seed lane. Exported from BOTH core barrels for
the reason RUFU-547 states for `STRANDED_CONTINUATION_RECLAIM_METADATA_KEY`: the engine writes the register
and core's operator-reset patch clears it, so a gate lane that could not name the key would persist
`undefined` as a literal property while `buildManualRetryResetPatch` nulled the real one.
*/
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
The single owner-side home of the `Workflow drift park:` refusal class. Exported from BOTH barrels: the
`engine-core` gate project resolves `@fusion/core` through `index.gate.ts`, so an export that exists only
in the main barrel resolves to `undefined` there (the U3 `classifyReviewLease` shape), and the lanes that
need this class - the merger's recovery arm and the self-healing sweep - both run under that gate build.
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
export that exists only in the main barrel resolves to `undefined` here. The engine producer
(`executor/handle-graph-failure.ts`) and the core closure-discharge matcher must resolve the SAME
literal, and the engine lane is gate-covered.
*/
export {
  REVIEW_GATE_REMEDIATION_UNSCHEDULED_PARK_PREFIX,
  isReviewGateRemediationUnscheduledParkError,
} from "./tasks/review-gate-park.js";
/*
FNXC:ApprovalDestroyingRetry 2026-11-14-01:35 (RUFU-599 reproduction 4):
Exported from both barrels: the gate lane builds `@fusion/core` from `index.gate.ts`, and an export that only
exists in the main barrel resolves to `undefined` there (the U3 `classifyReviewLease` shape). The refusal is
reachable from any lane that restarts a stage, so it must resolve in both.
*/
export {
  classifyApprovalDestroyingRetry,
  findApprovalDestroyingRetry,
  type ApprovalDestroyingRetry,
  type ApprovalDestroyingRetryClassification,
} from "./tasks/approval-destroying-retry.js";
/*
FNXC:ReviewEvidenceRetry 2026-12-12-18:20 (RUFU-979): the evidence-bearing sibling classification the
four Retry surfaces ask after `findApprovalDestroyingRetry`, plus its refusal narration writer.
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
export type {
  StrandedGateRetryClassification,
  StrandedGateRetryRefusal,
  StrandedGateRetryTask,
} from "./tasks/stranded-gate-retry.js";
/*
FNXC:PlanningStrandedRetry 2026-11-10 (RUFU-575): the single owner of "is this planning-stranded card
retryable?" for all four Retry verbs, plus the row-only evidence predicate the wedge layer consumes.
Mirrors the stranded-gate-retry block above by design — same shape, same reason for existing.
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
export type {
  PlanningStrandedRetryClassification,
  PlanningStrandedRetryPatch,
  PlanningStrandedRetryRefusal,
  PlanningStrandedRetryTask,
  PlanningStrandedRetryAdmission,
  PlanningStrandedRetryContinuation,
  PlanningContinuationReadStore,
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
FNXC:OutsideWorkflowClosure 2026-12-01-15:38 (RUFU-1270):
The operator's chat instruction as a third outside-workflow carrier. Exported so a surface can ask "which of
this conversation's messages ordered the card closed" with the SAME predicate the store re-runs on its own
read — a surface that re-implemented the arms would be a second opinion about the door.
*/
export { readOperatorChatCarry, findOperatorChatCarryForAgent, proveOperatorChatCarry, numericIdTail, OPERATOR_CHAT_CARRY_MAX_AGE_MS, OPERATOR_CHAT_CARRY_SCAN_SESSIONS, OPERATOR_CHAT_CARRY_SCAN_TURNS, OPERATOR_CHAT_CLOSURE_VERB_STEMS, QUESTION_ANSWER_ECHO_PREFIX } from "./tasks/operator-chat-carry.js";
export type { OperatorChatCarryVerdict, OperatorChatCarryRefusal, OperatorChatCarryDiscovery } from "./tasks/operator-chat-carry.js";
export { LANE_CAPABILITY_DECLINE_CODE, LANE_CAPABILITY_DECLINE_REMEDY, REVIEW_CAPABILITY_DECLINE_CODE, REVIEW_CAPABILITY_DECLINE_REMEDY, REVIEWER_RUN_LANE_DECLINE_PREFIX, formatLaneCapabilityDeclineReason, formatReviewCapabilityDeclineReason, describeLaneCapabilityDecline, laneCapabilityDeclinePolicy, reviewerRunLaneDeclineReason, reviewerRunLaneDeclineSignature, buildLaneCapabilityFreezePatch, isLaneCapabilityDecline, hasLaneCapabilityFreeze } from "./tasks/lane-capability-decline.js";
export type { LaneCapabilityDeclineDescriptor } from "./tasks/lane-capability-decline.js";
export { emitBoundedRunAudit, submitRunAuditToSinkWriter } from "./run-audit/emit-bounded-run-audit.js";
export type { RunAuditSinkHost } from "./run-audit/emit-bounded-run-audit.js";
export type { RunAuditBufferedSubmitResult } from "./run-audit/emit-bounded-run-audit.js";
/*
FNXC:RunAuditSinkHealth 2026-12-12-23:12 (RUFU-576):
The windowed `audit sink degraded` aggregator. The engine seam imports `recordSinkHealthDegradation` from
`@fusion/core` by name, and the `engine-core` merge-gate project resolves that to `index.gate.ts`, so this
export is mirrored there too (gate-barrel-run-audit-parity.test.ts pins the family). The window's first
event reports immediately (RUFU-576 review fix); `flushSinkHealthWindow` is an explicit force-report
boundary that no production path calls today.
*/
export { recordSinkHealthDegradation, flushSinkHealthWindow, resetSinkHealthWindow, peekSinkHealthWindow } from "./run-audit/sink-health-window.js";
export type { SinkHealthLogger, SinkHealthSignal } from "./run-audit/sink-health-window.js";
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
/*
FNXC:BuildProvenance 2026-11-01-03:18 (RUFU-359):
`collectBuildProvenance` is exported alongside `reportBuildProvenance` on purpose: today only the two
operator-visible boot paths (`fn daemon`, `fn dashboard`) consume the verdict, and a future
`fusion doctor` must call the SAME measurement rather than re-derive staleness with its own grace
window or its own ownership rule. The two diverging would be the bug this card exists to remove.
*/
export {
  BUILD_PROVENANCE_GIT_TIMEOUT_MS,
  BUILD_STALE_GRACE_MS,
  FUSION_WORKSPACE_PACKAGE_NAME,
  collectBuildProvenance,
  evaluateBuildProvenance,
  formatBuildProvenanceWarning,
  reportBuildProvenance,
  resolveFusionWorkspaceRoot,
} from "./build-provenance.js";
export type {
  BuildProvenance,
  BuildProvenanceAuditSink,
  BuildProvenanceLogger,
  BuildProvenanceProbeOptions,
  BuildProvenanceVerdict,
} from "./build-provenance.js";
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
  // FNXC:CliBoardMutation 2026-07-09-00:00: exported so the CLI-level
  // lock-retry wrapper (packages/cli/src/lock-retry.ts, FN-7731) can classify
  // SQLite lock errors identically to the DB layer's own runWithLockRecovery,
  // instead of re-implementing (and risking drift in) the detection regex.
  isSqliteLockError,
} from "./db/db.js";
export {
  ProjectIdentityConflictError,
  ProjectIdentityMismatchError,
  readProjectIdentity,
  writeProjectIdentity,
  hasProjectIdentity,
  PROJECT_IDENTITY_FILENAME,
  readProjectIdentityAsync,
  writeProjectIdentityAsync,
} from "./central/project-identity.js";
export { ProcessSupervisor, superviseSpawn, releaseSupervisedChild, FUSION_RESTART_EXIT_CODE, FUSION_NON_RETRYABLE_EXIT_CODE, FUSION_RECYCLE_EXIT_CODE, FUSION_RECYCLE_RESTART_ENV, isRecycleReattachEnv } from "./process/process-supervisor.js";
/*
FNXC:BoundedShutdown 2026-11-23-06:05 (RUFU-928):
The bounded-shutdown trio is exported next to the process supervisor on purpose: the orchestrator is the
ceiling INSIDE a process and `ProcessSupervisor`/`terminateEntry` is the escalation OUTSIDE it, and the
invariant that makes shutdown honest is the ordering between the two (the supervisor's SIGKILL grace must
exceed the child's ceiling). All four launch shapes (dashboard engine mode, dashboard UI-only, serve,
daemon) and both supervisors consume these exports rather than each keeping its own teardown timer.
*/
export {
  createShutdownOrchestrator,
  type ShutdownOrchestrator,
  type ShutdownProbes,
  type ShutdownCensus,
  type ShutdownStepResult,
  type ShutdownCeilingRecord,
} from "./process/bounded-shutdown.js";
export {
  createShutdownJournal,
  readShutdownJournalTail,
  shutdownJournalPath,
  SHUTDOWN_JOURNAL_FILENAME,
  SHUTDOWN_JOURNAL_MAX_BYTES,
  SHUTDOWN_JOURNAL_MAX_LINES,
  SHUTDOWN_JOURNAL_TAIL_MAX_BYTES,
  type ShutdownJournal,
  type ShutdownJournalRow,
  type ShutdownJournalPhase,
  type ShutdownJournalStats,
  type ShutdownLaunchShape,
  type ShutdownCeilingReason,
  type ShutdownStepOutcome,
} from "./process/shutdown-journal.js";
export {
  resolveShutdownBudget,
  parseShutdownMs,
  SHUTDOWN_BUDGET_MS_DEFAULT,
  SHUTDOWN_STEP_BUDGET_MS_DEFAULT,
  SHUTDOWN_KILL_GRACE_MS_DEFAULT,
  SHUTDOWN_BUDGET_FLOOR_MS,
  SHUTDOWN_BUDGET_CEILING_MS,
  SHUTDOWN_KILL_GRACE_HEADROOM_MS,
  FUSION_SHUTDOWN_BUDGET_MS_ENV,
  FUSION_SHUTDOWN_KILL_GRACE_MS_ENV,
  type ShutdownBudget,
  type ShutdownBudgetSource,
} from "./process/shutdown-budget.js";
/*
FNXC:VerificationScopeUsage 2026-12-12-18:00 (RUFU-968):
The census read and the closed kind classifier are exported next to the supervision seam on
purpose: the dashboard metrics census consumes the registry through the core index only.
*/
export { listSupervisedProcesses, classifySupervisedCommand, type SupervisedProcessKind } from "./process/process-supervisor.js";
/*
FNXC:NonInteractiveGit 2026-09-11-22:40 (RUFU-210):
The shared non-interactive git floor exported next to `superviseSpawn` on purpose: both engine
env seams and the runtime plugins' agent-spawn seams import it from here, so every autonomous
lane applies the same constants (RUFU-216's droid/paperclip/openclaw lanes consume this export).
*/
export { NON_INTERACTIVE_GIT_ENV, applyNonInteractiveGitEnv } from "./git/non-interactive-git-env.js";
export { isPostgresUniqueError } from "./db/postgres-errors.js";
/*
FNXC:PostCommitReadHonesty 2026-12-18-04:55 (RUFU-1005):
The failure classifier is mirrored into `index.gate.ts` as well, by MEASUREMENT, not habit: a
static import-closure walk over the engine-core gate allow-list reaches
`packages/engine/src/tool-store-errors.ts` (e.g. triage-preflight.test.ts -> triage.ts ->
tool-store-errors.ts), and that file now composes this classifier, so a symbol exported from
`index.ts` only would bind `undefined` inside the engine-core gate project. The
`isPostgresUniqueError` no-mirror precedent does not apply: no gate file reaches that symbol.
*/
export {
  classifyStoreQueryFailure,
  type StoreQueryFailureClass,
  type StoreQueryFailureClassification,
} from "./db/postgres-errors.js";
export type {
  SuperviseSpawnOptions,
  SupervisedChild,
  SupervisedExit,
} from "./process/process-supervisor.js";
/*
FNXC:AgentCpuPriority 2026-11-08-17:31 (RUFU-901):
The agent-lane CPU-priority seam is exported next to the process supervisor it complements. It is NOT
threaded through `superviseSpawn`: agent lanes do not go through that seam at all — they launch on node-pty
(`CliSessionManager.spawn`), so a priority option on `superviseSpawn` would reach verification commands and
tunnels while every lane child stayed at inherited priority. Extending the single supervision seam would
have been the wrong single seam.
*/
export {
  AGENT_CPU_NICENESS_ENV,
  AGENT_CPU_NICENESS_MIN,
  AGENT_CPU_NICENESS_MAX,
  resolveAgentCpuNiceness,
  applyAgentCpuPriority,
} from "./process/cpu-priority.js";
export type {
  AgentCpuPriorityOutcome,
  AgentCpuPriorityReason,
  AgentCpuNicenessConfig,
  ApplyAgentCpuPriorityOptions,
} from "./process/cpu-priority.js";
export { DatabaseSync } from "./db/sqlite-adapter.js";
export type { Statement, VacuumResult } from "./db/db.js";
export type { ProjectIdentity } from "./central/project-identity.js";
export type { EnsureProjectForPathInput, EnsureProjectForPathResult } from "./central/central-core.js";
/*
FNXC:IsolationHonesty 2026-12-02-19:44 (RUFU-595):
The refusal sentence lives in core, beside the store field it describes, and NOT behind the engine barrel. The
sentence is pure — no store, logger, or `process.env` — while the HybridExecutor gate that decides the verdict
is an engine concern, so core owns the words and each lane keeps its own authority over the decision. This also
keeps `fn project add` from loading the entire engine graph to print one warning line: the CLI, the dashboard
route, and the engine manager all import the same copy from a package they already need.
*/
export {
  CHILD_PROCESS_ISOLATION_MODE,
  IN_PROCESS_ISOLATION_MODE,
  ISOLATION_REFUSAL_REASON,
  HYBRID_EXECUTOR_ENV_REMEDY,
  HYBRID_EXECUTOR_ENV_VAR,
  buildIsolationRefusalMessage,
  buildIsolationModeRequirementNotice,
  isolationModeLooksUnhonoredLocally,
  needsHonorBoundIsolationRuntime,
} from "./central/isolation-refusal.js";
export { ArchiveDatabase } from "./db/archive-db.js";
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
export {
  renameWorkspaceRoot,
  previewWorkspaceRename,
  collectRenameRefusals,
  resolveRenameContext,
  rebaseUnderRoot,
  describeRefusal,
  WorkspaceRenameRefusedError,
} from "./central/workspace-rename.js";
export type {
  WorkspaceRenameRefusalCode,
  WorkspaceRenameRefusal,
  RenameWorkspaceInput,
  WorkspaceRenameStoreHost,
  WorkspaceRenamePreview,
  WorkspaceRenameResult,
  AdmissibleRenameContext,
  WorkspaceRenameRefusalListResult,
} from "./central/workspace-rename.js";
/*
FNXC:StaleRootBootGuard 2026-12-17-14:15 (RUFU-590):
  The guard module is public because the CLI's project detection and the dashboard's rename
  route consume the SAME classifier and error type the boot leg throws with.
*/
export {
  WorkspaceRootRelocatedError,
  classifyProjectRootRelocation,
  lookupRegisteredProjectById,
  lookupRegisteredProjectPathById,
  resolveGuardLocalNodeId,
  assertProjectRootNotRelocated,
} from "./central/stale-root-guard.js";
export type { ProjectRootRelocationReason, ProjectRootRelocationVerdict } from "./central/stale-root-guard.js";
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
  /*
  FNXC:StepSyncDiagnostics 2026-12-15-10:40 (RUFU-577): the unparsable-plan refusal and its predicate
  ride the public export surface so the dashboard phrases the door's OWN sentence instead of matching a
  copied literal (the RefusalOwnership rule: one exported literal, consumed by name on both sides).
  */
  isUnparsableStepPlanBlocker,
  UNPARSABLE_STEP_PLAN_BLOCKER,
  isStaleContentApprovalBlocker,
  PreMergeStepsNotRunError,
  PRE_MERGE_STEPS_NOT_RUN_BLOCKER,
  STALE_CONTENT_APPROVAL_BLOCKER,
  PRE_MERGE_STEPS_FAILED_BLOCKER,
  buildPreMergeGateApprovalBlocker,
  parsePreMergeGateApprovalBlocker,
  parseEmbeddedPreMergeGateApprovalBlocker,
  isPreMergeGateFailedBlocker,
  hasFailedPreMergeWorkflowStepRow,
  namesVerdictLessFailedGate,
  getTaskHardMergeBlocker,
  getMergeConfirmedFinalizationBlocker,
  getUnfinishedStepTitles,
  hasNonTerminalSteps,
  REVIEW_ELIGIBLE_SENTINEL_COLUMN,
  MERGE_CONFIRMED_TRANSIENT_STATUSES,
  clearMergeConfirmedTransientStatus,
  getTaskCompletionBlocker,
  getLatestFailedPreMergeReviewStep,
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
  findPendingPreMergeStep,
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
  isVerdictLessFailedGateRow,
  findVerdictLessFailedRequiredGates,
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
The receipt type belongs with the predicate that verifies it. The review lane now asks the merge authority
whether a store-issued waiver closed a `code-review` gate, and the caller that assembles that question has to
name the receipt rows it read; until this export the type existed only inside `merge/` and a consumer had to
re-declare it, which is how a caller ends up matching a shape the store never writes.
*/
export type { StaleReviewCallbackWaiverReceipt } from "./merge/pre-merge-approval.js";
/*
FNXC:GateEvidenceWitness 2026-12-11-03:16 (RUFU-908):
The destruction witness is a core-owned value: the move seam writes it, the classifier family and the
engine lanes read it. Exported as a module family so the key, the builder, and the readers leave the
barrel together - a consumer reaching the raw key without the validated readers would re-derive the
malformed-payload contract and drift from it.
*/
export {
  GATE_EVIDENCE_WITNESS_METADATA_KEY,
  captureGateEvidencePriorSatisfied,
  buildGateEvidenceWipedSourceMetadata,
  readGateEvidenceWitness,
  hasWitnessedPriorSatisfaction,
} from "./workflows/gate-evidence-witness.js";
export type { GateEvidenceWitness, GateEvidenceWitnessPriorSatisfied } from "./workflows/gate-evidence-witness.js";
export { getPostMergeFinalizeBlocker, getRequiredPostMergeEvidenceBlocker, getRequiredPostMergeEvidenceDecision, getPostMergeEvidenceGateStatuses, isNotRunPostMergeEvidence, postMergeGateWaiverReason, resolveRequiredPostMergeGateIds, planConfirmedMergeChecklistReconciliation } from "./merge/confirmed-merge-reconciliation.js";
export type { ConfirmedMergeChecklistReconciliation, PostMergeEvidenceGateState, PostMergeEvidenceGateStatus, PostMergeEvidenceNotApplicableReason, PostMergeGateWaiverReason } from "./merge/confirmed-merge-reconciliation.js";
/*
FNXC:PostMergeProducerSurface 2026-11-02-18:16 (RUFU-450):
The observation the engine reports about a landed card's delivery surface, the pure rule over it, and the
bounded refusal episode (Half 1) are engine-consumed values, so they leave core's barrel alongside the gate
family the re-seed lane and the finalizer already import. Core stays pure: no git, no store method, no
sentence — `PostMergeProducerSurfaceObservation` is data the engine measured.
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
/*
FNXC:PostMergeEvidenceContract 2026-09-30-22:29 (RUFU-430):
The post-merge gate's evidence contract was hardcoded GitHub Actions and applied to every project, so a
board without a CI reporter could only ever answer it with an operator waiver. This is the fact the seam
consumes: which reporter a project has, derived from repo facts or an explicit declaration.
*/
/*
FNXC:PostMergeEvidenceContract 2026-10-01-06:36 (RUFU-457):
RUFU-457 adds the real reporters, so the endpoint surface is public too: the engine supplies provider-tagged
endpoint CANDIDATES (`PostMergeReporterEndpoint`) and `normalizePostMergeReporterBaseUrl` is the single
validator a reporter URL must pass — the same rules a GitLab instance URL passes, so a declared OneDev URL
and a configured GitLab instance URL cannot disagree about what a usable base URL is.
*/
export { derivePostMergeEvidenceContract, parseDeclaredPostMergeEvidence, isPostMergeEvidenceUnreportable, normalizePostMergeReporterBaseUrl, POST_MERGE_EVIDENCE_PROVIDERS } from "./merge/post-merge-evidence-contract.js";
export type { PostMergeReporterEndpoint } from "./merge/post-merge-evidence-contract.js";
/*
FNXC:PostMergeEvidenceRequirement 2026-09-30-22:51 (RUFU-430):
The evidence a post-merge gate demands is authored on the workflow node, so the kind helpers and the prompt
builder are public surface — the editor, the resolver, and any custom workflow author need the same one.
*/
/*
FNXC:PostMergeEvidenceContract 2026-10-01-06:36 (RUFU-457):
The engine's prompt-materialization seam needs three more things from this module: the untampered built-in
prompt text to byte-compare against, the authored-kind reader, and the provider-aware resolver. Exporting the
constant is deliberate — the substitution guard is "rewrite only if this is exactly the shipped text", which
is only expressible if the shipped text is importable.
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
The CI-evidence repository rule. Exported on both barrels (see index.gate.ts for why the gate lane needs it)
so the engine reads the rule across the package boundary rather than re-deriving it, and the dashboard can
name the setting and the not-run cause without duplicating either.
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
export type { PostMergeEvidenceProvider, PostMergeEvidenceSource, PostMergeEvidenceReason, PostMergeEvidenceContract, PostMergeRepoFacts, DeclaredPostMergeEvidence } from "./merge/post-merge-evidence-contract.js";
export type { PreMergeAdmissionDecision, PreMergeApproval, PreMergeApprovalState, GateReleaseDecision, GateReleaseReasonCode, GateReleaseContentInput, GateReleaseSubject, WorkspaceCarrierVerdict } from "./merge/pre-merge-approval.js";

/*
FNXC:MergeLaneDecline 2026-11-24-19:41 (RUFU-604):
The decline record is core-owned because both halves of the delivery pipeline read it: the engine lanes write
it at their refusal seams, and the dashboard/CLI surfaces render `code` directly. Exported as a family, not
piecemeal, so a surface cannot reach the prose without also reaching the code.
*/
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
/*
FNXC:PlanningAdmissionStall 2026-09-25-18:20 (RUFU-273):
The write-side helpers mirror into BOTH core barrels (here and `index.gate.ts`) because the engine's
throttle site and its reconciliation sweep are separate writers of one persisted key. One decider owns
the refresh/firstAt/stallCount discipline, so the two lanes cannot disagree about a sustained stall.
*/
export {
  deriveTaskStallReason,
  HELD_HUMAN_REVIEW_STALL_REASON,
  /*
  FNXC:GateEvidenceWitness 2026-12-11-05:45 (RUFU-908):
  The witnessed unrun-gate stall sentence is exported from BOTH barrels so every consumer that renders
  or compares it resolves ONE builder, never a restatement of the sentence and its canonical tail.
  */
  gateEvidenceWipedStallReason,
  readPlanAdmissionStallEpisode,
  planAdmissionStallWrite,
  clearPlanAdmissionStallPatch,
  PLAN_ADMISSION_STALL_REFRESH_FLOOR_MS,
  /*
  FNXC:HoldReleaseArmedPriority 2026-11-21-05:32 (RUFU-807 Step 3):
  The hold-release starvation episode's own pair, exported for the reason RUFU-273 gives for its twin: the
  engine's release sweep is the only writer and the core operator-reset patch is a clearer, so a key or
  helper missing from a barrel would have one lane persisting nothing while the other nulled a real key.
  */
  readHoldReleaseStarvationEpisode,
  holdReleaseStarvationWrite,
  holdReleaseStarvationAgeMs,
  holdReleaseStarvationIsNominating,
  clearHoldReleaseStarvationPatch,
  HOLD_RELEASE_STARVATION_REFRESH_FLOOR_MS,
  HOLD_RELEASE_STARVATION_ESCALATION_FLOOR_MS,
  HOLD_RELEASE_STARVATION_NAME_AFTER_DEFERRALS,
  HOLD_RELEASE_STARVED_STALL_REASON,
  /*
  FNXC:UnownedQueuedMarker 2026-11-26-19:48 (RUFU-892): the receipt predicate in BOTH barrels, which is
  RUFU-547's rule for a shared name. The core badge authority and the engine's reconciliation pass must
  answer "does this queued marker name who clears it?" identically, or the card gets a chip that the pass
  then refuses to repair; a gate lane that could not import it would have to restate the receipt table.
  */
  hasQueuedWaitReceipt,
  isStallStatusOwnedByWriter,
  /*
  FNXC:StaleParkPlanningStall 2026-12-17-14:07 (RUFU-700): the park classification and the stored-failure
  presence predicate, in BOTH barrels for RUFU-547's reason. The engine's reconciliation sweep computes
  `errorPresent` through the shared `carriesStoredFailure` helper and classifies park candidacy through the
  shared set, so a gate slice that could not import them would restate the vocabulary and drift from the
  badge authority it is supposed to explain.
  */
  PLANNING_LANE_STALE_PARK_STATUSES,
  isPlanningLaneStaleParkStatus,
  carriesStoredFailure,
  type PlanningLaneStaleParkStatus,
  /*
  FNXC:WithheldAdmissionLiveness 2026-12-03-10:32 (RUFU-1203 Step 1):
  The single liveness decider for all three withheld-admission episodes, exported because BOTH halves of
  RUFU-1203 consume it from DIFFERENT packages (the dashboard lane's notification service and the engine
  lane's stagnation sweep). A private helper would force each lane to restate the freshness rule, and the
  two halves disagreeing about whether the same episode is alive is the exact dishonesty the predicate
  exists to prevent.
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
  wipAdmissionCountsDisproveFullness,
  wipAdmissionStallAgeMs,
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
The merge-window phase episode's pure halves and the derivation, in BOTH barrels for the reason RUFU-807
states for its own pair: the engine's authoring seam writes the episode, the read side derives the phase
from it, and the notification and dashboard lanes branch on the code, so a helper missing from one barrel
is invisible locally and TypeError-red in the CI merge gate.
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
// The stall-park release episode's pure halves, in BOTH barrels. The engine's stall disposition writes the
// episode inside its fenced park statement, every guarded automatic release arm reads it through the same
// predicate, and core's operator-reset patch nulls it, so a helper missing from one barrel is invisible
// locally and TypeError-red in the CI merge gate, the failure RUFU-807 records for its own key.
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
The workspace-teardown register and announcement arithmetic, in BOTH barrels and for the reason RUFU-807
records: the engine's reclaim sweep writes these episodes, core's operator-reset patch nulls the same keys,
and the published project resolves `@fusion/core` through the bundle built from each barrel — a symbol
missing from one is invisible locally and TypeError-red in the CI merge gate.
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
  /*
  FNXC:WipAdmissionReadinessArm 2026-11-28-03:11 (RUFU-1110):
  The readiness arms' canonical sentences, exported beside the gate-level table they widen. The engine's
  History line renders from this table instead of authoring a second copy of the same eight conditions, so
  the card's History and its stall row cannot disagree about what the refusal said.
  */
  WIP_ADMISSION_READINESS_STALL_SENTENCES,
  WIP_ADMISSION_READINESS_UNRECORDED_STALL_REASON,
} from "./tasks/task-stall-reason.js";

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
  evaluateBoardHealth,
  renderBoardHealthReceipt,
  countWindowMoves,
  verdictRank,
  effectiveMovementFloor,
  MOVEMENT_FLOOR,
  REVIEW_QUEUE_FLOOR,
  BOARD_HEALTH_DEFAULT_WINDOW_MS,
  /* FNXC:BoardHealthSubjects 2026-12-15-00:58 (RUFU-1338): the subject cap travels with the read it caps. */
  BOARD_HEALTH_SUBJECT_CAP,
} from "./tasks/board-health.js";
export type {
  BoardHealthVerdict,
  BoardHealthFloorId,
  BoardHealthUnknownCode,
  BoardHealthSnapshot,
  BoardHealthFloorReport,
  BoardHealthAssessment,
  BoardHealthWindowRow,
} from "./tasks/board-health.js";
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
  isGhAvailableAsync,
  isGhAuthenticatedAsync,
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
  DEFAULT_GIT_CLI_STATUS_TIMEOUT_MS,
  GIT_INSTALL_URL,
  probeGitCliStatus,
  type GitCliStatus,
  type ProbeGitCliStatusOptions,
} from "./cli/git-cli-status.js";
export { resolveGitBinary, invalidateGitBinaryCache, isSpawnGitEnoent, wellKnownGitBinaryPaths } from "./cli/git-binary.js";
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
  resetFnBinaryDetectionCache,
  FN_NPM_PACKAGE,
  FN_INSTALL_NPM,
  FN_INSTALL_CURL,
  FN_NPX_INVOCATION,
} from "./cli/fn-binary.js";
export type { FnBinaryStatus, FnBinaryName } from "./cli/fn-binary.js";
export {
  validateNodeOverrideChange,
  resolveNodeOverrideLanes,
  type NodeOverrideValidationResult,
  type NodeOverrideBlockReason,
} from "./mesh/node-override-guard.js";
export {
  shouldInvalidateEffectiveRoute,
  type EffectiveRouteInvalidationDecision,
  type EffectiveRouteInvalidationInput,
} from "./mesh/effective-route-invalidation.js";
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
/*
FNXC:CustomProviderThinking 2026-08-21-10:19:
RUFU-143 re-exports the per-model thinking flags through the core barrel: the
`CustomProviderThinkingFormat` type rides the workflow-steps type export above, and the
`CUSTOM_PROVIDER_THINKING_FORMATS` runtime list (validator source of truth) rides the
export below. Keep in sync with pi-ai's `OpenAICompletionsCompat.thinkingFormat` union.
*/
export { NOTIFICATION_EVENTS, CUSTOM_PROVIDER_THINKING_FORMATS } from "./types.js";

// ── Plugin System ─────────────────────────────────────────────────────
export type {
  PluginManifest,
  PluginSettingSchema,
  PluginSettingType,
  PluginOnLoad,
  PluginOnUnload,
  PluginOnSchemaInit,
  PluginOnPostgresSchemaInit,
  PluginPostgresSchemaDefinition,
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
export {
  BUNDLED_PLUGIN_IDS,
  isBundledPluginId,
  ensureBundledPluginInstalled,
  ensureBundledDependencyGraphPluginInstalled,
  ensureBundledCursorRuntimePluginInstalled,
  ensureBundledGrokRuntimePluginInstalled,
} from "./plugins/bundled-plugin-install.js";
export type { BundledPluginId, EnsureBundledResult, BundledPluginDirResolver } from "./plugins/bundled-plugin-install.js";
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
export * from "./knowledge-graph/index.js";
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
  summarizeChatHandoff,
  truncateChatHandoffTranscript,
  CHAT_HANDOFF_SUMMARIZE_SYSTEM_PROMPT,
  MAX_CHAT_HANDOFF_INPUT_LENGTH,
  MAX_CHAT_HANDOFF_SUMMARY_LENGTH,
  CHAT_HANDOFF_TRUNCATION_MARKER,
} from "./ai/ai-summarize.js";
/*
FNXC:AgentTextCharset 2026-11-04-12:08 (RUFU-307): the shared agent-text allowlist surface. Exported from
BOTH barrels because the engine-core vitest project resolves `@fusion/core` through index.gate.ts, and the
published CLI extension reaches it through the `fusionCore` namespace import.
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
FNXC:StoredTextCharset 2026-12-15-13:50 (RUFU-1098): the shared non-Latin classification (one rule
file, three consumers: tracked-file sentinel, stored-text write guard, report-only census) exported
from BOTH barrels — the engine-core vitest project resolves @fusion/core through index.gate.ts and
an omission there TypeErrors in the merge gate while lint/typecheck/build stay green.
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
  hasConfiguredFallbackLane,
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
  resolvePhaseThinkingLevel,
  resolvePlanningSettingsModel,
  resolveProjectDefaultModel,
  resolveSettingsLaneThinkingLevel,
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
export type { ModelThinkingPhase, ResolvedModelSelection, RouterLaneOptions } from "./ai/model-resolution.js";
/*
FNXC:OAuthAlarmEvidence 2026-11-08-00:26 (RUFU-498):
The lane-referenced provider collector is exported for both alarm producers (dashboard
`/auth/status` route and engine OAuth expiry monitor) so neither can fork its own
"does any lane use this provider?" answer.
*/
export {
  collectLaneReferencedProviderIds,
  expandProviderIdAliasClosure,
  isProviderLaneReferenced,
} from "./ai/lane-referenced-providers.js";
export type { LaneReferenceInput } from "./ai/lane-referenced-providers.js";
export {
  getPrimaryWorkflowRole,
  resolvePermanentAgentEffectiveModel,
  resolvePermanentAgentEffectiveThinkingLevel,
} from "./ai/agent-effective-model.js";
export type { PermanentAgentModelLike, PrimaryWorkflowRole } from "./ai/agent-effective-model.js";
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
RUFU-526's attention ladder is ONE classifier shared by the display comparator, the SQL tier
expression's TypeScript mirror, and the dashboard, so a second ranking definition cannot exist. The
module is pure over the loaded row - no store, no engine import, no mutation - so it is browser-safe
and belongs in every barrel that already carries the queue order it ranks inside.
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

/* FNXC:TaskFollowUp 2026-09-17-16:20: typed refusals + the server-side lane resolver the HTTP route maps to status codes. */
export {
  FollowUpIneligibleError,
  evaluateFollowUpEligibilityForTask,
  isFollowUpIneligibleError,
  resolveFollowUpColumnFlagMap,
  resolveFollowUpColumnFlagMapById,
} from "./task-store/follow-up-ops.js";
export type { CreateFollowUpTaskOptions, FollowUpRefusalReason } from "./task-store/follow-up-ops.js";

/*
FNXC:QueueBoostService 2026-12-18-04:46 (RUFU-1089):
The shared boost service and the queue-standing resolver are the single authorities the engine tools
(`fn_task_boost`, `fn_task_queue_standing`) and the parity route call, so they join the shared
barrel next to the queue-order exports they consume. No surface may grow a second rank writer or a
second lane verdict beside them.
*/
export {
  applyQueueBoostAsAgent,
  evaluateBoostGate,
} from "./task-store/queue-boost-service.js";
export type {
  QueueBoostAuditOutcome,
  QueueBoostAttemptInput,
  QueueBoostAttemptResult,
  QueueBoostGateVerdict,
  QueueBoostPrincipal,
  QueueBoostPrincipalKind,
  QueueBoostRefusalReason,
} from "./task-store/queue-boost-service.js";
/* FNXC:TaskQueueBoostEncoding 2026-12-21-23:35: the engine sweep consumes the same closed repair projection as store-open; it is not a second audit contract. */
export { queueBoostEncodingRepairAuditMetadata } from "./task-store/async/async-queue-boost-shape.js";
export type {
  QueueBoostEncodingRepairOptions,
  QueueBoostEncodingRepairResult,
} from "./task-store/async/async-queue-boost-shape.js";
export { readQueueRank, resolveTaskQueueStanding } from "./tasks/task-queue-standing.js";
export type {
  QueueStandingBoostState,
  QueueStandingInertReason,
  QueueStandingLaneResult,
  QueueStandingRankResult,
  QueueStandingSlotHolder,
  QueueStandingStall,
  TaskQueueStanding,
} from "./tasks/task-queue-standing.js";

export { fileScopeLeaseBlocksCandidate, fileScopeLeaseScopeFingerprint, isAppendOnlyRegisterOnlyMatch, isAppendOnlyRegisterPath, isSharedBarrelExportPath, isSharedBarrelOnlyMatch, normalizeOverlapScopeForTask, taskHoldsUnmergedCheckout } from "./tasks/file-scope-lease.js";
/*
FNXC:OverlapReleaseClause 2026-12-13-07:22 (RUFU-1118): the speculative-release clause evaluator and its
closed clause union join the shared barrels so the engine-core gate project and every consumer resolve the
ONE predicate the dryRun pre-check and the mutation share. Append-only shared traffic: symbol lines only.
*/
export { evaluateSpeculativeLeaseRelease } from "./tasks/file-scope-lease.js";
export type { SpeculativeLeaseReleaseRefusalClause } from "./tasks/file-scope-lease.js";
export type { CheckoutEmptinessProofMap, CheckoutEmptinessVerdict, FileScopeLeaseClassification, FileScopeLeaseKind } from "./tasks/file-scope-lease.js";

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
  VALIDATION_INFLIGHT_STALE_MAX_AGE_MS,
  VALIDATION_DIAGNOSTICS_MAX_EVIDENCE_PER_ASSERTION,
  VALIDATION_DIAGNOSTICS_MAX_TEXT_BYTES,
  MISSION_EVENT_REASON_MAX_BYTES,
  MISSION_EVENT_METADATA_MAX_BYTES,
  boundMissionEventReason,
  featureValidationRepairEligibility,
  normalizeMissionTransitionActorForEvent,
  buildMissionStatusEventMetadata,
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
  MissionManualValidatorRunAdmission,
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
  ValidatorRunCompletionEffects,
  ValidatorRunCompletion,
  GeneratedFixFeatureOptions,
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
export { ValidatorRunOwnershipLostError } from "./missions/mission-types.js";
export type { MissionStoreEvents, MissionSummary } from "./missions/mission-store.js";
export { AsyncMissionStore, MissionRemediationStoppedError, MissionResumeConflictError, MissionBlockedClearConflictError, RepairGroundTruthStaleError, RepairNotEligibleError, RepairValidatorRunInFlightError, RepairAssertionsMissingError, TerminalTaskReconciliationError } from "./async-stores/async-mission-store.js";
export type { TerminalTaskReconciliationErrorCode } from "./async-stores/async-mission-store.js";
export { AsyncIdeationStore } from "./async-stores/async-ideation-store.js";
export { IDEATION_SESSION_STATUSES, IDEATION_CANDIDATE_ORIGINS } from "./ideation/ideation-types.js";
export type { IdeationSessionStatus, IdeationCandidateOrigin, IdeationSession, IdeationCandidate, IdeationSessionCreateInput, IdeationCandidateCreateInput, IdeationCandidateUpdateInput, IdeationConvergeInput, IdeationSessionWithCandidates } from "./ideation/ideation-types.js";
export { ACTIVE_GOAL_LIMIT, ActiveGoalLimitExceededError } from "./goals/goal-types.js";
export type { Goal, GoalCreateInput, GoalListFilter, GoalStatus, GoalUpdateInput } from "./goals/goal-types.js";
export { GoalStore } from "./goals/goal-store.js";
export type { GoalStoreEvents } from "./goals/goal-store.js";
export { AsyncGoalStore } from "./async-stores/async-goal-store.js";
export { AsyncNoteStore } from "./async-stores/async-note-store.js";
export { AsyncWhiteboardStore } from "./async-stores/async-whiteboard-store.js";
export * from "./whiteboards/whiteboard-types.js";
export {
  NOTE_CONTENT_MAX_LENGTH,
  NOTE_TITLE_MAX_LENGTH,
  NoteNotFoundError,
  NoteRevisionConflictError,
} from "./notes/note-types.js";
export type {
  ProjectNote,
  ProjectNoteSummary,
  ProjectNoteCreateInput,
  ProjectNoteUpdateInput,
} from "./notes/note-types.js";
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
/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268): the code-owned message bound and its
truncation seam for the durable per-project engine-start failure record.
*/
export {
  ENGINE_START_FAILURE_MESSAGE_MAX_LENGTH,
  truncateEngineStartFailureMessage,
} from "./central/engine-start-failure.js";
/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268): the shared vocabulary for the
durable per-project engine-start failure record, exported from its own module (NOT types.js) so the
engine write seam and the board read seam compile against one definition.
*/
export type {
  EngineStartFailureStage,
  EngineStartFailureRecord,
  EngineStartFailureInput,
} from "./central/engine-start-failure.js";
export { CentralDatabase, createCentralDatabase, getDefaultCentralDbPath } from "./central/central-db.js";
export { NodeConnection } from "./mesh/node-connection.js";
export { NodeDiscovery } from "./mesh/node-discovery.js";
export { getAvailableMemoryBytes, getAvailableMemoryInfo, type AvailableMemoryReading } from "./process/available-memory.js";
/*
FNXC:DashboardChildExitRecord 2026-12-08-18:13 (RUFU-460):
The durable dashboard child-exit record and its pending-file handoff, plus the bounded host-pressure
probe the record carries. Exported from the public barrel so the CLI supervisor (parent side) and the
dashboard server (drain side) reach one shared contract.
*/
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
export { getAppVersion, parseSemver, compareVersions, isVersionNewer, resolveUpdateTargetVersion } from "./i18n/app-version.js";
export type { UpdateChannel, UpdateDistTags } from "./i18n/app-version.js";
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
  // FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088): the shared wording for a page whose order is
  // not a relevance claim, so the engine's tool and this cue cannot describe the same page differently.
  stashPageOrderNote,
  resolveMemorySearchTopic,
  resolveMemoryInstructionContext,
  type MemoryInstructionContext,
  /*
  FNXC:StashWikiConsumer 2026-12-07-01:20: the curator-wiki recall lane and its renderer leave core as a
  pair. Splitting them across a boundary is what let the transport ship with no caller: a renderer that is
  not exported next to the lane is a hint, not a surface.
  */
  searchProjectMemoryWikiPages,
  formatStashWikiRecallBlock,
  type StashWikiRecallResult,
} from "./memory/project-memory.js";

/*
FNXC:MemoryBudget 2026-11-20-11:05 (RUFU-665):
The cold-tier filename and preamble live in an import-free leaf so the engine's maintenance writer and
every core read lane share ONE definition of the name. A second copy anywhere is how a retired note ends
up searchable in one lane and refused in another; see the module docstring.
*/
export {
  MEMORY_ARCHIVE_FILENAME_PREFIX,
  MEMORY_ARCHIVE_PREAMBLE,
  MEMORY_ARCHIVE_PREAMBLE_LINES,
  archiveMemoryFileName,
  isArchiveMemoryFileName,
} from "./memory/memory-archive-filename.js";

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
  // FNXC:MemoryIndexTruth 2026-11-24-21:16 (RUFU-927): the verification read the binding check issues.
  buildQmdCollectionShowArgs,
  /*
  FNXC:MemoryIndexTruth 2026-11-24-10:10 (RUFU-927): the READ-ONLY index status the operator route reports.
  Deliberately not `ensureQmdProjectMemoryCollection`: a page that reports must not create or re-register.
  */
  getQmdProjectMemoryIndexStatus,
  type QmdProjectMemoryIndexStatus,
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
  // FNXC:MemoryEmptyReason 2026-11-19-04:35 (RUFU-1012): the engine's fn_memory_search seam needs
  // to tell "there is no memory to read" apart from "nothing matched the words", so the honest
  // discriminator for the project file lane is exported rather than re-derived engine-side.
  hasProjectMemoryContent,
  // FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346): the published line-window rule and its
  // clamp announcement, exported so the engine's fn_memory_get lane adopts them instead of enforcing a
  // rival 40/200 window under a 120/400 description. Both barrels must carry them: a value missing
  // from the reduced gate barrel binds undefined at the engine-core merge-gate consumer.
  DEFAULT_MEMORY_GET_LINES,
  MAX_MEMORY_GET_LINES,
  resolveMemoryWindow,
  formatMemoryWindowNotice,
  // FNXC:MemoryExcerptMarker 2026-12-17-21:01 (RUFU-822): the shared bounded-excerpt helper, so
  // the engine's retrieval tools clamp through the ONE marker shape instead of a rival silent cut.
  clampMemoryExcerpt,
  buildMemoryOmissionMarker,
  type BoundedMemoryExcerpt,
} from "./memory/memory-backend.js";

/*
FNXC:MemoryQueryTerms 2026-11-19-04:35 (RUFU-1012):
The memory tokenizer, the word-level matcher and the window geometry constants are one source of
truth in @fusion/core so the agent lane, the project lane and lane-P recall cannot disagree about
what a word is. Static export only — the engine imports these, and @fusion/* imports must stay
statically analyzable.
*/
export {
  MEMORY_QUERY_TOKEN_BOUNDARY,
  MEMORY_QUERY_MIN_TERM_LENGTH,
  MEMORY_SNIPPET_WINDOW_LINES,
  MEMORY_SNIPPET_STRIDE_LINES,
  deriveMemoryQueryTerms,
  countMemoryTermMatches,
  dropLineOverlappingMemoryHits,
} from "./memory/memory-query-terms.js";
export type { MemoryHitLineRange } from "./memory/memory-query-terms.js";

export {
  registerMemoryBackend,
  getMemoryBackend,
  listMemoryBackendTypes,
  resolveMemoryBackend,
  // FNXC:StashMemoryIndex 2026-12-06-03:45: the Stash-narrowed resolution the derived file index publishes through.
  resolveStashMemoryBackend,
  getMemoryBackendCapabilities,
  readMemory,
  writeMemory,
  memoryExists,
  captureMemory,
  MEMORY_BACKEND_SETTINGS_KEYS,
  DEFAULT_MEMORY_BACKEND,
  isQmdAvailable,
  // FNXC:MemoryTestInstrument 2026-12-14-22:30 (RUFU-1349): the ONE resolution of the stashVectorSearch
  // flag, so the memory test route and resolveMemoryBackend cannot drift about what "enabled" means.
  isStashVectorSearchEnabled,
} from "./memory/memory-backend.js";

/*
FNXC:MemorySurfaceTruth 2026-11-18-02:05:
The dashboard's memory test and per-file save routes need these decisions from the same module the
core resolver reads, so the surface cannot re-derive a default backend of its own.

FNXC:MemoryIndexTruth 2026-11-24-21:16 (RUFU-927):
The project-lane verdict vocabulary joins it because BOTH consumers are outside @fusion/core: the engine's
`fn_memory_search`/`fn_memory_get` render the refusal to an agent, and the dashboard's memory status route
renders it to an operator. Either one re-deriving "is this index alive?" differently is the drift this
module already exists to prevent, and `index.gate.ts` carries no memory-surface-truth mirror — its
memory-surface gate is the memory-backend/memory-backend-stash pair only — so the barrel is a one-sided
grow by construction, not by omission.
*/
export {
  classifyQmdSearchFailure,
  describeMemoryProjectLaneVerdict,
  describeQmdIndexVerdict,
  evaluateQmdCollectionBinding,
  isQmdCollectionAlreadyExistsMessage,
  isQmdCollectionNotFoundMessage,
  parseQmdCollectionPath,
  sanitizeMemoryTruthDetail,
  MEMORY_PROJECT_LANE_CODES,
  QMD_INDEX_VERDICTS,
  QMD_SEARCH_FAILURE_CODES,
  describeMemoryFileWrite,
  resolveMemoryTestTarget,
  settingsForMemoryTestTarget,
  type MemoryBackendSettingsInput,
  type MemoryFileWriteTruth,
  type MemoryProjectLaneCode,
  type MemoryProjectLaneVerdict,
  type MemoryTestTarget,
  type QmdIndexVerdict,
  type QmdIndexVerdictContext,
  type QmdSearchFailureCode,
} from "./memory/memory-surface-truth.js";

export {
  MemoryBackendError,
  type MemoryBackendErrorCode,
} from "./memory/memory-backend-error.js";

// FNXC:StashBackend 2026-08-13-16:35: (RUFU-068) expose the Stash backend.
export {
  StashMemoryBackend,
  DEFAULT_STASH_URL,
  // FNXC:RUFU122ChunkedUpload 2026-08-19-04:30: verified per-POST event cap; the engine
  // transcript builder and the sink share this bound.
  STASH_EVENT_BATCH_CHUNK_SIZE,
  // FNXC:StashSessionClose 2026-12-05-16:25 (RUFU-1361): the close event type Stash reads
  // (its `session_service.CLOSE_EVENT_TYPE`) and the `client` identity every Fusion capture
  // stamps. The engine's task-capture seam imports both and must not spell either literal.
  STASH_SESSION_END_EVENT_TYPE,
  STASH_CAPTURE_CLIENT,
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
  // what it matched without anyone re-deriving the gate's decision a second time.
  getStashVectorLaneState,
  STASH_VECTOR_LANE_REASONS,
  // FNXC:StashMemoryIndex 2026-12-06-01:55: the derived file-index transport, exported so engine (which owns
  // the curator's section parser and may not be imported by core) can publish rows without restamping the
  // identity or guessing the batch ceiling.
  STASH_MEMORY_INDEX_EVENT_TYPE,
  STASH_MEMORY_INDEX_BATCH_LIMIT,
  // FNXC:StashWikiRead 2026-12-06-02:35: the curator-written wiki lane, so a search surface can start there
  // instead of in raw events and can state the page-body ceiling it applied.
  // FNXC:StashFolderScope 2026-12-06-03:20: the folder-scoped door (folder by external_key, its sessions,
  // then the intersection), with the pagination bound a caller must know it paid.
  STASH_FOLDER_SESSION_PAGE_LIMIT,
  STASH_FOLDER_SESSION_MAX_ROWS,
  STASH_WIKI_PAGE_CHAR_CAP,
  STASH_WIKI_DEFAULT_LIMIT,
  STASH_WIKI_MAX_LIMIT,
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
  // FNXC:StashMemoryIndex 2026-12-06-01:55: structural row + closed publish outcome for the file index.
  StashMemoryIndexSection,
  StashMemoryIndexPublishResult,
  // FNXC:StashWikiRead 2026-12-06-02:35: a wiki hit is deliberately its own type, never a MemorySearchResult:
  // wiki pages carry no path and no line numbers, and the file layer's path/line contract (RUFU-996) cannot
  // resolve them.
  StashFolderSearchResult,
  StashWikiPageHit,
  StashWikiSearchResult,
} from "./memory/memory-backend-stash.js";

// FNXC:RUFU121StashSettingsInCore 2026-08-18-19:53: (RUFU-121) Stash settings/secret
// resolution moved from @fusion/engine into core (dashboard delete-sync consumer).
export {
  STASH_SECRET_KEY,
  STASH_SECRET_SCOPE,
  resolveStashMemorySettings,
} from "./memory/stash-settings.js";

/*
FNXC:StashScopeDiscovery 2026-12-04-20:45:
The scope reader and the scope provisioner are exported as a pair with their vocabularies, because the
surface that shows them must be able to name every outcome the modules can produce — an `ambiguous` answer
rendered as "nothing found" is the failure this split exists to prevent. `decideStashScopeAdoption` is
exported once, from the module that owns the decision, so no consumer can import a second copy of it from
the provision side and let the two drift.
*/
export {
  decideStashScopeAdoption,
  discoverStashScopeUserId,
  parseStashWorkspaceRows,
} from "./memory/stash-scope-discovery.js";
export type {
  StashScopeDiscovery,
  StashScopeDiscoveryOutcome,
  StashWorkspaceCandidate,
} from "./memory/stash-scope-discovery.js";
export { provisionStashScope } from "./memory/stash-scope-provision.js";
export type {
  StashScopeProvisionOutcome,
  StashScopeProvisionResult,
} from "./memory/stash-scope-provision.js";
export type {
  MemoryBackendSettings,
  StashSecretsReader,
} from "./memory/stash-settings.js";

export type {
  MemoryBackendCapabilities,
  MemoryFileInfo,
  MemoryGetOptions,
  MemoryGetResult,
  // FNXC:MemoryWindowContract 2026-12-16-06:48 (RUFU-1346): the resolved window shape joins MemoryGetResult's optional report fields.
  MemoryWindowResolution,
  MemorySearchOptions,
  MemorySearchResult,
  // FNXC:MemoryTestInstrument 2026-12-14-22:45 (RUFU-1349): the two-lane search's pre-merge sizes, the
  // payload of the onSearchLaneCounts out-param.
  MemorySearchLaneCounts,
  // FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088): the honesty label rides on the result object,
  // so every renderer that prints a score (the engine's `fn_memory_search`, the proactive cue) must be
  // able to name the values without re-declaring them.
  MemoryRankingSource,
  MemoryCaptureEvent,
  MemoryCaptureResult,
  MemoryCaptureEventType,
  // FNXC:RUFU121CoreExports 2026-08-18-19:53: RUFU-121 write() identity meta.
  MemoryWriteIdentity,
} from "./memory/memory-backend.js";

/*
FNXC:StashResultHygiene 2026-11-21-12:56 (RUFU-1088):
Exported so the engine's renderer and the core producer are tested against ONE definition of a cleaned
page rather than two opinions of it — the failure this card exists for was the producer's page and the
caller's reading of it disagreeing with nothing going red.
*/
export {
  STASH_MAX_ROWS_PER_SESSION,
  STASH_PROSE_EVENT_TYPES,
  STASH_SINGLE_TOKEN_MAX_CHARS,
  classifyStashRow,
  hygieneStashItems,
  labelStashRanking,
  type StashHygieneItem,
  type StashRankedRow,
  type StashRowClass,
} from "./memory/stash-result-hygiene.js";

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
// FNXC:InsightStore 2026-06-28-10:10: export the PostgreSQL-backed AsyncInsightStore
// so the dashboard insights routes + run sweeper can type the run-execution store
// path as the `InsightStore | AsyncInsightStore` union (insight-run execution in PG mode).
export { AsyncInsightStore } from "./async-stores/async-insight-store.js";
export { AsyncCentralClaimStore } from "./async-stores/async-central-db.js";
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
// FNXC:ResearchStore 2026-06-28-11:30: export the PostgreSQL-backed AsyncResearchStore
// so the engine's ResearchOrchestrator/ResearchRunDispatcher can type their store as
// the `ResearchStore | AsyncResearchStore` union (research run execution in PG mode).
export { AsyncResearchStore } from "./async-stores/async-research-store.js";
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

export { isExperimentalFeatureEnabled, GRAPH_NATIVE_POST_MERGE_FLAG, CHAT_FOCUS_FLAG, WHITEBOARD_VIEW_FLAG } from "./config/experimental-features.js";
export {
  DEFAULT_MOBILE_NAV_PRIMARY_ITEMS,
  MAX_MOBILE_NAV_PRIMARY_ITEMS,
  MOBILE_NAV_SELECTABLE_ITEMS,
  MOBILE_NAV_SELECTABLE_ITEM_LABEL_KEYS,
  resolveMobileNavPrimaryItems,
  type MobileNavSelectableItem,
  type ResolvedMobileNavPrimaryItems,
} from "./board/mobile-nav-primary-items.js";
export {
  POST_MERGE_VERIFICATION_GROUP_ID,
  postMergeOptionalGroupNode,
  postMergeVerificationOptionalGroupNode,
} from "./workflows/builtin-post-merge-group.js";
export type { PostMergeOptionalGroupSpec } from "./workflows/builtin-post-merge-group.js";
export { isResearchExperimentalEnabled, resolveResearchSettings } from "./research/research-settings.js";
export type { ResolvedResearchSettings } from "./research/research-settings.js";
export { isEvalsExperimentalEnabled, resolveEvalSettings } from "./eval/eval-settings.js";
export { isSandboxExperimentalEnabled } from "./sandbox/sandbox-settings.js";

export { TodoStore } from "./stores/todo-store.js";
export type { TodoStoreEvents } from "./stores/todo-store.js";
export { EvalLifecycleError, EvalStore } from "./eval/eval-store.js";
export { AsyncEvalStore } from "./async-stores/async-eval-store.js";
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

// ── Organization portability ──────────────────────────────
export {
  ORG_BUNDLE_VERSION,
  assembleOrgBundle,
  materializeOrgBundle,
  scrubOrgBundleSecrets,
} from "./agents/org-bundle.js";
export type {
  OrgBundle,
  OrgBundleAgent,
  OrgBundleSkill,
  OrgBundleRoutine,
  OrgBundleStores,
  OrgBundleMaterializeOptions,
  OrgBundleMaterializeResult,
} from "./agents/org-bundle.js";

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
  ChatSessionLastMessage,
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
/* FNXC:ChatStaleSweepShared 2026-12-10-21:45 (RUFU-510): the shared engine-free stale in-flight sweep body. */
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
The shared generation-liveness classifier (floor constant + reference resolver + derivation).
Re-exported from the barrel so every Node-side consumer (engine sweep, dashboard server) reads the
same floor the dashboard sidebar renders; the browser reaches it through the `@fusion/core/chat-liveness`
subpath because the dashboard's root-barrel alias resolves to the types-only leaf.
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
  AGENT_LANE_SESSION_PURPOSES,
  isCliAgentState,
  isCliTerminationReason,
  isCliSessionPurpose,
  isAgentLaneSessionPurpose,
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
  computeStoredCredentialAccountFingerprint,
  extractClaudeCliStoredCredential,
  extractCodexCliStoredCredential,
  getClaudeCodeCredentialPaths,
  getCodexCliAuthPath,
  readStoredCredentialsFromAuthFile,
  shouldHydrateStoredCredential,
  isSameStoredCredentialMaterial,
  isStoredAuthCredential,
  mergeStoredCredentialPreservingMetadata,
} from "./secrets/oauth-credential-interop.js";
export type { StoredAuthCredential } from "./secrets/oauth-credential-interop.js";
export {
  ANTHROPIC_SUBSCRIPTION_PROVIDER_ID,
  DEFAULT_PROVIDER_INSTANCE_ID,
  PROVIDER_INSTANCE_ID_MAX_LENGTH,
  RESERVED_AUTH_STORAGE_KEYS,
  assertValidProviderId,
  assertValidProviderInstanceId,
  formatProviderInstanceKey,
  isDefaultProviderInstance,
  isReservedAuthStorageKey,
  isValidProviderId,
  isValidProviderInstanceId,
  parseProviderInstanceKey,
} from "./provider-instance.js";
export type { ProviderInstanceRef } from "./provider-instance.js";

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

// ── U1: PostgreSQL connection layer (backend resolution + connection pool) ──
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
  FNXC:TaskIdPrefixCorpusCoherence 2026-12-06-11:45 (RUFU-582):
  Project registration asks this before it persists a declared prefix, so the declaration and the
  integrity metric read ONE corpus rather than two different populations.
  */
  readTaskIdPrefixCorpus,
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
  assertBinaryNotOlderThanDatabase,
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
  /*
  FNXC:EngineStartDiagnostics 2026-12-18-16:40 (RUFU-1309):
  Barrel export so the engine's start-failure classifier keys on the typed lock-timeout
  identity instead of prose. Additive; the class and its 20 s ceiling are unchanged.
  */
  SchemaMutationLockTimeoutError,
  SCHEMA_MUTATION_LOCK_TIMEOUT_MS,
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
export type {
  PlanningLifecycleKeyDiagnosis,
  PlanningLifecycleDiagnosisReason,
  PlanningLifecycleLockDiagnosis,
  PlanningLifecycleLockFailureReason,
  PlanningLifecycleLockOptions,
  PlanningLifecycleReleaseGuards,
  PlanningLifecycleReleaseReport,
  PlanningLifecycleTerminateOutcome,
  PlanningLifecycleHolder,
  PlanningLifecycleHolderLabel,
  PlanningLifecycleHolderState,
  PlanningLifecycleLockInput,
  PlanningLifecycleTransportAvailability,
  PlanningLifecycleTeardownProof,
  PlanningLifecycleSessionInput,
  PlanningLifecycleLockAcquireOptions,
  PlanningLifecycleUnprovenTeardown,
  PostgresBackendIdentity,
  PlanningLifecycleLockTimeoutPhasePhrase,
  PlanningLifecycleLockRefusalPhrase,
  BackendMode,
  ResolvedBackend,
  ResolveBackendOptions,
  PostgresConnections,
  CreateConnectionOptions,
  AsyncDataLayer,
  CentralBackendLayerResult,
  DrizzleDb,
  DbTransaction,
  TransactionOptions,
  PostgresHealthSnapshot,
  PostgresHealthVerdict,
  HealthProbeMiss,
  HealthProbeMissReason,
  HealthProbeStage,
  SchemaDriftFinding,
  SchemaValidationReport,
  VacuumAnalyzeStats,
  VacuumAnalyzeResult,
  PgBackupOptions,
  PgBackupPair,
  PgDumpResult,
  SqliteMigrationSource,
  SqliteMigrationState,
  SchemaName,
  MigrationReport,
  MigrationProgressEvent,
  MigrationProgressPhase,
  TableMigrationResult,
  StampMigratedProjectRowsInput,
  StampMigratedProjectRowsResult,
  ProjectPartitionOwnership,
  ProjectPartitionRekeyReason,
  BackendBootResult,
  BootStage,
  CreateTaskStoreForBackendOptions,
  LoadedPluginSchemaContract,
} from "./postgres/index.js";

// FNXC:RuntimeSatelliteAsync 2026-06-24-13:30:
// Async monitor helpers exported for the dashboard monitor-store dual-path.
export {
  recordDeploymentAsync,
  resolveIncidentAsync,
  ingestIncidentSignalAsync,
  getOpenIncidentByGroupingKeyAsync,
  getIncidentAsync,
  // FNXC:Monitor 2026-06-28-10:10:
  // Storm-guard async helpers exported so the dashboard monitor-trait can run
  // the full create→link→release sequence in PG backend mode (no longer
  // early-returns "absorbed" when store.backendMode).
  countRecentAutoFixTasksAsync,
  claimIncidentForFixTaskAsync,
  attachFixTaskAsync,
  releaseIncidentFixTaskClaimAsync,
} from "./task-store/async/async-monitor.js";
export type { Deployment as AsyncDeployment, Incident as AsyncIncident } from "./task-store/async/async-monitor.js";
export {
  createIngestedCheckResolver,
  listGitHubCheckStatesAsync,
  pruneGitHubCheckStatesAsync,
  recordGitHubCheckStateAsync,
  GITHUB_CHECK_STATE_RETENTION_MS,
} from "./task-store/async/async-ci-checks.js";
export type { GitHubCheckState, GitHubCheckStateInput } from "./task-store/async/async-ci-checks.js";

// FNXC:RuntimeSatelliteCompletion 2026-06-24-23:40:
// Async AiSessionStore helpers exported for the dashboard AiSessionStore dual-path.
export {
  upsertAiSession,
  getAiSession,
  claimPlanningSessionTaskCreation,
  finalizePlanningSessionTaskCreation,
  reconcilePlanningSessionTaskCreation,
  releasePlanningSessionTaskCreation,
  advancePlanningSessionTaskCreationEpoch,
  listActiveAiSessions,
  listAllAiSessions,
  listRecoverableAiSessions,
  updateAiSessionStatus,
  updateAiSessionTitle,
  markDraftSummarized,
  updateDraft,
  pingAiSession,
  updateThinking as updateThinkingAsync,
  archiveAiSession,
  unarchiveAiSession,
  deleteAiSession,
  deleteAiSessionByIdAndType,
  recoverStaleAiSessions,
  cleanupOldAiSessions,
  cleanupStaleAiSessions,
} from "./async-stores/async-ai-session-store.js";
export type {
  AiSessionRow as AsyncAiSessionRow,
  AiSessionStatus as AsyncAiSessionStatus,
  AiSessionType as AsyncAiSessionType,
  AiSessionSummary as AsyncAiSessionSummary,
  AiSessionCleanupSummary as AsyncAiSessionCleanupSummary,
} from "./async-stores/async-ai-session-store.js";

// Re-export the drizzle-orm `sql` template tag so dashboard/engine consumers
// can build raw queries against the AsyncDataLayer without depending on
// drizzle-orm directly.
export { sql as drizzleSql, eq as drizzleEq } from "drizzle-orm";

// FNXC:PostgresSchema 2026-07-04-00:00:
// Re-export the PostgreSQL Drizzle schema namespace so plugin stores (which
// run in backend mode via ctx.taskStore.getAsyncLayer()) can build type-safe
// Drizzle queries against their own plugin-owned tables (materialized via the
// plugin schema-init hook) without a direct relative import into core's
// postgres internals. The shape definitions are harmless to expose: they only
// describe tables the AsyncDataLayer can already reach.
export { schema as postgresSchema } from "./postgres/index.js";
export {
  countKnowledgePagesInPostgres,
  queryKnowledgePagesInPostgres,
  upsertKnowledgePageInPostgres,
  type AsyncKnowledgePage,
  type AsyncKnowledgePageInput,
  type AsyncKnowledgeQueryOptions,
} from "./async-stores/async-knowledge.js";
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
  /* FNXC:StaleReviewCallbackWaiver 2026-10-01-15:36 (upstream FN-9429): the attempt identity behind a waiver receipt is derived in ONE place, shared by the store writer and self-healing. */
  deriveStaleReviewCallbackAttemptId,
  type ReviewLeaseDisposition,
  type RemediationAttemptClaimDisposition,
  type ArbitrationFailureFence,
} from "./workflows/workflow-step-results.js";
// FNXC:PlanningBoundaryHonesty 2026-11-24-23:45 (RUFU-792): the planning-lane boundary contract and its
// unverified-baseline marker are read by two lanes (planning refuses, Plan Review adjudicates), so the single
// declaration lives in planning-review-policy.ts and must be exported from BOTH barrels — the engine-core
// gate lane bundles from index.gate.ts and an unexported constant would surface only in the lane nobody checks.
export {
  PLAN_REVIEW_COMPLETENESS_POLICY,
  PLANNING_READ_ONLY_BOUNDARY_CONTRACT,
  UNVERIFIED_VERIFICATION_BASELINE_MARKER,
  formatPlanningWorkspaceBoundarySection,
} from "./agents/planning-review-policy.js";
// FNXC:SqliteRemoval 2026-07-14: Export async audit reader so engine tests can
// query run-audit events in backend mode (sync getRunAuditEvents returns [] in PG mode).
export { queryRunAuditEvents } from "./task-store/async/async-audit.js";
/*
FNXC:AuditRowCap 2026-12-08-19:26 (RUFU-460):
The row cap and its resolver are exported so the bounded-reader tests and any future consumer read the
SAME constant the SQL applies - a copied literal in a test would pin a number the product can change.
*/
export { AUDIT_READER_ROW_CAP, resolveAuditRowCap } from "./task-store/async/async-audit.js";
// FNXC:ReliabilityAggregate 2026-11-06-15:18 (RUFU-871): the Reliability headline's merge-attempt fold moved
// into PostgreSQL; the dashboard consumes these counts instead of hydrating up to 50k audit rows.
export { getMergeAttemptPhaseCounts, type MergeAttemptPhaseCount } from "./task-store/async/async-audit.js";

/*
FNXC:GitHubImportTranslate 2026-07-15-09:30:
Language detection is shared by the dashboard translate banner and the server-side auto-translate skip decision; exporting it from core keeps both surfaces on one heuristic.
*/
export {
  MIN_DETECTABLE_CHARS,
  detectContentLanguage,
  contentNeedsTranslation,
  localeDisplayName,
} from "./i18n/detect-content-language.js";
export type { LanguageFamily, DetectedContentLanguage } from "./i18n/detect-content-language.js";
export { promoteResearchFinding } from "./research/research-feature-promotion.js";
export type { ResearchFeaturePromotionInput } from "./research/research-feature-promotion.js";
export { getTotalAgentActiveMs, startPlanningSegment, finalizePlanningSegment } from "./tasks/task-timing.js";
export { createLogger, type Logger } from "./process/logger.js";
// FNXC:LogSeverityMarkers 2026-11-19-02:47 (RUFU-666): Shared emission gate for the NUL severity markers; the barrel re-export keeps existing `@fusion/core` importers working, while capture owners import the zero-dependency leaf via `@fusion/core/log-severity-markers`.
export { setLogLevelMarkerCapture, shouldEmitLogLevelMarkers } from "./process/log-severity-markers.js";
export { ACTIVE_WORKFLOW_WORK_ITEM_STATES } from "./types.js";
export * from "./task-document-concurrency.js";
/*
FNXC:BuildIdentity 2026-12-10-20:15:
Build-identity seam shared by three surfaces: the engine singleton holder publishes its process stamp,
the dashboard server reads its own stamp for /api/build-info, and tests pin the resolution order. The
barrel re-export keeps every consumer on the plain `@fusion/core` import.
*/
export * from "./build-info.js";
/*
FNXC:TaskDeleteAttribution 2026-07-26-14:30:
Delete-caller attribution vocabulary. Exported from core because three packages must agree on it:
the CLI/pi extension tags `agent-tool`, the engine tags `engine`, and the dashboard's browser client
and Express route share the `x-fusion-client` header spelling across the wire.
*/
export * from "./task-delete-attribution.js";
/*
FNXC:TaskDeleteNotice 2026-07-26-16:10:
Operator mailbox notice for non-operator deletes. Exported because the mailbox lives outside core:
the engine runtime owns the MessageStore and registers it against its TaskStore through this seam.
*/
export {
  NOTIFIED_TASK_DELETE_CALLER_KINDS,
  shouldNotifyOperatorOfDelete,
  registerTaskDeleteNoticeMailbox,
  getTaskDeleteNoticeMailbox,
  buildTaskDeleteNoticeContent,
  buildTaskDeleteNoticeIdempotencyKey,
  notifyOperatorOfNonOperatorDelete,
  type TaskDeleteNoticeMailbox,
  type TaskDeleteNoticeSnapshot,
} from "./task-delete-notice.js";
/*
FNXC:SessionIdentity 2026-07-26-12:10:
In-process principal channel between the engine (session spawner) and the bundled
@runfusion/fusion pi extension (tool surface). Exported from core because both sides
inline core, while the registry and prompt-invocation context live on globalThis so
bundling cannot fork either channel.
*/
export {
  registerFusionSessionIdentity,
  runWithFusionSessionIdentity,
  resolveFusionSessionPrincipal,
  __clearFusionSessionIdentityRegistryForTests,
  type FusionSessionIdentity,
  type FusionSessionPrincipal,
} from "./session-identity-registry.js";
export {
  TASK_EXECUTION_WITHHELD_TASK_CREATION_TOOLS,
  isTaskExecutionSessionPrincipal,
  taskExecutionTaskCreationRefusalText,
} from "./agents/task-execution-task-creation.js";

export { pruneTaskLifecycleEvents } from "./task-store/task-lifecycle-event-retention.js";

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
  FNXC:ReviewLaneDispatch 2026-12-17-12:30 (RUFU-916): the no-usable-model witness family is mirrored into BOTH
  barrels exactly like the engine-loss/lane-decline/epoch siblings — the engine-core merge-gate project resolves
  `@fusion/core` through the reduced barrel, so a one-barrel export binds `undefined` there.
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
The durable planning-session count is shared by the engine's continuation-admission cap and the
dashboard's executor-stats route, so it is exported from the one core surface both import.
*/
export { countRunningPlanningSessions, listRunningPlanningSessionTaskIds, PLANNING_SESSION_NODE_IDS } from "./task-store/planning-session-count.js";

export { buildConsumerId } from "./task-store/task-lifecycle-consumer-identity.js";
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
  The teardown-path classifier joins both core barrels by name, as its layout siblings do: the engine's
  reclaim sweep consumes it, and `index.gate.ts` is the gate-build surface that mirrors `index.ts` — a
  symbol present in one and absent from the other compiles in one build lane and fails in the other.
  */
  classifyWorkspaceWorktreeTeardownPath,
  /*
  FNXC:WorkspacePathMigration 2026-12-12-22:44 (RUFU-569):
  The member-path decision consumes the classifier above and supplies the measured facts it does not;
  the acquire trigger, the write-node refusal gate, the evidence capture, and the acquisition repair all
  read THIS one decision. Mirrored in both barrels per the RUFU-537 note above.
  */
  classifyWorkspaceMemberWorktreePath,
  /*
  FNXC:WorktreePathRebase 2026-12-16-06:27 (RUFU-538):
  The superseded-registration predicate joins both core barrels by name, as its layout siblings do: the
  acquire collision ladder consumes it, and `index.gate.ts` mirrors `index.ts` - a symbol present in one
  and absent from the other binds `undefined` in the engine-core gate lane.
  */
  classifySupersededWorktreeRegistration,
} from "./tasks/worktree-layout.js";
export type { WorkspaceWorktreeContext, WorkspaceWorktreeTeardownPathState, WorkspaceWorktreeTeardownPathFacts, WorkspaceWorktreeTeardownPathVerdict, WorkspaceMemberWorktreePathInput, WorkspaceMemberWorktreePathDecision, SupersededWorktreeRegistrationState, SupersededWorktreeRegistrationFacts } from "./tasks/worktree-layout.js";
export { buildTaskResetWorktreePlan, SINGULAR_RESET_WORKTREE_REPO_REL } from "./tasks/task-reset-targets.js";
export type { BuildTaskResetWorktreePlanOptions, TaskResetWorktreePlan, TaskResetWorktreeTarget } from "./tasks/task-reset-targets.js";
export type { AgentActivityEventType, AgentActivityAttribution, AgentActivityIdProvenance, AgentActivityIdCandidate, AgentActivityAttributionClaim, AgentActivityMetadataValueSpec, AgentActivityEvent, AgentActivityEventInput, AgentActivityQuery } from "./types/agents/agents.js";
export { AGENT_ACTIVITY_EVENT_TYPES, AGENT_ACTIVITY_ATTRIBUTIONS, AGENT_ACTIVITY_LANE_SENTINELS, AGENT_ACTIVITY_GENERATED_ID_PATTERNS, AGENT_ACTIVITY_HANDOFF_REASONS, AGENT_ACTIVITY_TOOL_NAMES, AGENT_ACTIVITY_WORKFLOW_STEP_IDS, AGENT_ACTIVITY_METADATA_SCHEMA, AGENT_ACTIVITY_METADATA_KEYS, isAgentActivityEventType } from "./types/agents/agents.js";
export { appendAgentActivityEvent, queryAgentActivityEvents, getMaxAgentActivitySeq, pruneAgentActivityEvents } from "./task-store/async/async-agent-activity.js";
export { makeAgentActivityEventId, resolveAgentActivityAttribution, agentIdExistsInRoster, formatAgentActivitySummary, sanitizeAgentActivityMetadata } from "./task-store/agent-activity-outbox.js";
export * from "./memory/recall/index.js";
export * from "./memory/recall-capture.js";
/*
 * FNXC:MemoryMcp 2026-08-11-00:19:
 * The dashboard aliases this barrel for browser code. Keep the pure descriptor here, while the
 * filesystem-dependent spawn factory remains available only at @fusion/core/mcp-builtin-servers.
 */
export * from "./config/mcp-builtin-descriptor.js";
export { resolveJiraConfig, resolveJiraEnabled, DEFAULT_JIRA_TOKEN_SECRET_KEY, DEFAULT_JIRA_BRANCH_NAME_TEMPLATE } from "./jira/jira-config.js";
export type { JiraConfigSettingsSource, ResolvedJiraConfig, ResolveJiraConfigInput, JiraTokenSecretScope } from "./jira/jira-config.js";
export * from "./cloud-link/index.js";

export { MOBILE_NAV_PRIMARY_SELECTABLE_ITEMS, MOBILE_NAV_PRIMARY_ITEM_NAVIGATION_ENTRY_IDS, resolveNavigationQuickAccessEntryIds, type MobileNavPrimarySelectableItem } from "./board/mobile-nav-primary-items.js";  // [upstream-merge addition]
  // [upstream-merge addition]
/* FNXC:HumanPlanApproval 2026-09-15-07:30: FN-408 remediation — arming the requirement neutralizes Fast so the card can actually be planned, reviewed and decided. */
/* FNXC:HumanPlanApproval 2026-09-15-06:24: FN-408 execution-entry fence, deliberately separate from the planning-dispatch approval hold. */
  // [upstream-merge addition]
export { TASK_LOG_READ_ONLY_SUFFIX, buildTaskLogReadOnlyMessage, buildTaskNotFoundMessage, buildTaskLogNotPersistedMessage, isTaskLogWriteRefusal } from "./task-store/task-log-write-refusal.js";  // [upstream-merge addition]
export { applyPauseAccounting, computePauseAccountingPatch } from "./tasks/task-pause-accounting.js";  // [upstream-merge addition]
  // [upstream-merge addition]
export { BUILTIN_WORKFLOW_MODEL_LANE_SETTINGS } from "./workflows/builtin-workflow-settings.js";  // [upstream-merge addition]
export type { PauseAccountingTask } from "./tasks/task-pause-accounting.js";  // [upstream-merge addition]
  // [upstream-merge addition]

export {
  appendTaskLifecycleEventInTransaction,
  latestTaskEnteredReviewAt,
} from "./task-store/lifecycle-outbox.js";
export type { TaskLifecycleEventInput, TaskEnteredReviewLifecyclePayload } from "./task-store/lifecycle-outbox.js";

export { OVERLAP_DELIVERY_UNAVAILABLE_ERROR, hasConcreteOverlapDelivery, isRecoverableOverlapWaitFailure, overlapDeliveryIsSettled, overlapDeliverySnapshots, describeOverlapWaitUnmet, OVERLAP_TERMINAL_HOLDER_FACES, type OverlapWaitUnmetConjunct } from "./tasks/overlap-wait-release.js";
// FNXC:OverlapTerminalLane 2026-12-03-16:05 (RUFU-1232): one terminal-lane vocabulary for the release predicate and the execution gate; mirrored in BOTH core barrels because the engine-core gate project aliases @fusion/core to index.gate.ts.
export { TERMINAL_LANE_FALLBACK, isTerminalLaneColumn, resolveTerminalLaneColumns, type TerminalLaneContext } from "./tasks/overlap-terminal-lane.js";

/*
FNXC:ExecutionReArmCeiling 2026-11-14-16:20 (RUFU-1028):
`mergeDetails` truthiness is not "a merge happened". Exported because four engine consumers (execute
preflight, the merge-bearing-lane return, and the two completed-work fast paths) must agree on one
classification rather than each re-deriving it.
*/
export {
  MERGE_DETAIL_EVIDENCE_KEYS,
  MERGE_DETAIL_RECOVERY_BOOKKEEPING_KEYS,
  classifyMergeDetailKey,
  mergeDetailsCarriesMergeEvidence,
} from "./tasks/merge-details-evidence.js";

/*
FNXC:EventDrivenDispatch 2026-09-18-00:40:
FN-519 — PostgreSQL LISTEN/NOTIFY transport for the advisory dispatch wake. Exported so the engine
runtime can own the listening session's lifecycle (and its disposal) without importing a deep path.
*/
export {
  DISPATCH_WAKE_CHANNEL,
  DISPATCH_WAKE_MAX_PAYLOAD_BYTES,
  decodeDispatchWakePayload,
  dispatchWakeTransportAvailability,
  encodeDispatchWakePayload,
  notifyDispatchWakeWithinTransaction,
  startDispatchWakeListener,
} from "./postgres/dispatch-wake.js";
export type {
  DispatchWakeListenClient,
  DispatchWakeListenerHandle,
  DispatchWakeTransportAvailability,
  DispatchWakeTransportTarget,
  StartDispatchWakeListenerOptions,
} from "./postgres/dispatch-wake.js";
export { classifyDispatchWakeReason, resolveDispatchWakeTaskId } from "./task-store/dispatch-wake.js";

/*
FNXC:ProviderThrottleIsTransient 2026-09-30-13:20 (RUFU-286):
Shared browser-safe reader for the durable-agent heartbeat recovery metadata
(throttle cooldown `throttleStreak`/`cooldownUntilAt`). Engine lanes write the row;
dashboard/fleet/`fn agent show` read it through this module so no surface forks
its own parse of `metadata.heartbeatErrorRecovery` (RUFU-247 single-projection rule).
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
Shared browser-safe reader for the "heartbeat timer fired, delivery was deliberately withheld" row.
The heartbeat scheduler writes it; the reports-health classifier, the dashboard health pill, and the
fleet verdict read it through this module, so no surface forks its own parse of
`metadata.heartbeatTimerLiveness` (same single-projection rule RUFU-286 applied to
`metadata.heartbeatErrorRecovery`).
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
FNXC:AgentWorkingDirectoryPolicy 2026-10-18-08:05:
RUFU-334 exports the agent working-directory policy from the barrel so every agent lane resolves one
authority over `FUSION_PROTECTED_CHECKOUTS`. The barrel is safe for this Node-only module: the dashboard's
browser bundle aliases `@fusion/core` to the types-only leaf (see packages/dashboard/vite.config.ts), so
the client never resolves this file, and the barrel already carries other `node:fs` readers such as
`session-identity-registry.ts`. The `@fusion/core/agent-cwd-policy` subpath is kept for narrow imports.
*/
export {
  FUSION_PROTECTED_CHECKOUTS_ENV,
  ProtectedCheckoutError,
  assertAgentCwdAllowed,
} from "./agent-cwd-policy.js";

/*
FNXC:TempFsDiagnostics 2026-11-03-08:05 (RUFU-397):
Publishes the tmpfs "bytes free, inodes exhausted" ENOSPC classifier. Mirrored byte-identically in
`index.gate.ts`: the `engine-core` merge-gate vitest project resolves this package through the bundle
built from that file, and `merger-ai.ts`, `run-verification-tool.ts`, and `engine-singleton-lock.ts`
all import these symbols inside the gate's transitive closure — a barrel-only omission here is
invisible locally and TypeError-red in the CI merge gate.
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
FNXC:RetentionCensus 2026-11-06-09:08 (RUFU-871): the host retention registry is exported through the index,
NOT as a subpath, on purpose. A subpath would need a matching alias in dashboard vite/vitest configs and in the
engine gate bundle (Vite aliases match by prefix, so the broad `@fusion/core` key rewrites `.../x` into
`index.ts/x`); the index import already resolves in every one of those graphs. The module imports nothing, so
widening the index with it cannot drag a Node-only dependency toward the browser bundle.
*/
export * from "./retention-host-sources.js";

/*
FNXC:PlatformHandoff 2026-12-10-15:40 (RUFU-227):
The cross-project handoff core lives in @fusion/core (relocated from
packages/dashboard/src/routes/task-transfer.ts, which is now a re-export shim) so the engine
factory, planner, and pi-extension lanes all reach the SINGLE copy implementation through the
shared package. Dashboard keeps re-exporting every previously-public name, so no consumer import
path breaks; the audit agentId attribution is a parameter defaulting to "dashboard-api" and GUI
run-audit rows stay byte-identical.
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
The platform-defect creation service and its target-store capability contract. Every wired
creation surface (engine factory, planner, pi extension) imports `handOffTaskToPlatformProject`
from @fusion/core and installs its resolver through the ambient install/read/reset seam; a lane
without an installed resolver refuses with a named code instead of booting a store per call.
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
FNXC:StoreTransportFailure 2026-12-02-20:07 (RUFU-1196):
The one store-transport classifier and the one event-loop lag witness, exported from the main barrel because
every engine lane needs them and a subpath would need a matching alias in the dashboard vite/vitest configs and
in the engine gate bundle (see the note above `retention-host-sources.js`). `transport-failure.ts` imports
nothing; `event-loop-lag.ts` imports only `node:perf_hooks`, the same class of dependency the barrel already
carries through `process/process-supervisor.js` and `process/cpu-priority.js`.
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
